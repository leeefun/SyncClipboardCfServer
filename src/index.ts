// Worker entry point. Named exports must remain functions, ExportedHandler, or Durable Object classes
// to satisfy Cloudflare's module format; keep constants in other modules without re-exporting them here.
import { Hono } from 'hono';
import { Bindings } from './env';
import { authFailure, drainRequestBody, tooManyRequests, warnWeakCredentials } from './auth';
import { checkAuthRateLimit, noteAuthFailure, noteAuthSuccess } from './rateLimit';
import { createWebdavRoutes } from './routes/webdav';
import { createHistoryRoutes } from './routes/history';
import { createUiRoutes } from './ui/routes';
import { notFoundPage } from './ui/notFound';
import { forwardToHub, negotiateResponse, HUB_PATH } from './hub';
import { SyncClipboardHub } from './durable/SyncClipboardHub';
import { runCleanup } from './cleanup';
import { maxRequestBodyBytes, isLoopbackHost } from './requestLimits';
import { normalizeProtocolPath } from './pathCase';
import { isUiEnabled, uiDisabledResponse } from './uiEnabled';
import { handleAppError } from './errors';
import { serverCapabilitiesToJson } from './serialization';

function stripDefaultPort(host: string, proto: string): string {
  const suffix = proto === 'http' ? ':80' : ':443';
  const lower = host.toLowerCase();
  return lower.endsWith(suffix) ? lower.slice(0, -suffix.length) : lower;
}

// Hono strict:false routes trailing slashes to the same handler; normalize before literal path checks.
function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function hostWithoutPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end < 0 ? host : host.slice(0, end + 1);
  }
  const colon = host.indexOf(':');
  return colon < 0 ? host : host.slice(0, colon);
}

// Tolerate trailing slashes to match ASP.NET routing (clients append '/' via AdjustDirectoryUrl).
const app = new Hono<{ Bindings: Bindings }>({ strict: false });

// Upgrade non-loopback HTTP to HTTPS and attach HSTS on HTTPS responses.
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const proto = (c.req.header('x-forwarded-proto') ?? '').toLowerCase();
  if (proto === 'http' && !isLoopbackHost(hostWithoutPort(url.host).toLowerCase())) {
    await drainRequestBody(c.req.raw);
    url.protocol = 'https:';
    return Response.redirect(url.toString(), 301);
  }
  await next();
  if (proto === 'https' || c.req.header('cf-ray') !== undefined) {
    c.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  }
});

// Reject oversized bodies early via Content-Length; streaming routes also enforce actual size downstream.
app.use('*', async (c, next) => {
  const path = normalizePath(c.req.path);
  const limited =
    (c.req.method === 'PUT' && (path === '/SyncClipboard.json' || path.startsWith('/file/'))) ||
    (c.req.method === 'POST' && (path === '/api/history' || path === '/api/history/query' || path === '/ui/api/login')) ||
    (c.req.method === 'PATCH' && path.startsWith('/api/history/'));
  if (!limited) return next();
  const declared = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxRequestBodyBytes(c.env)) {
    await drainRequestBody(c.req.raw);
    return new Response('Payload Too Large', { status: 413 });
  }
  await next();
});

// Defense-in-depth CSRF origin check and auth rate limiting for /ui/api/*.
app.use('/ui/api/*', async (c, next) => {
  const method = c.req.method;
  if (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE') {
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      const requestHost = c.req.header('host') ?? new URL(c.req.url).host;
      const requestProto = (c.req.header('x-forwarded-proto') ?? 'https').toLowerCase();
      let allowed = false;
      try {
        const parsed = new URL(origin);
        const originProto = parsed.protocol.replace(':', '');
        allowed =
          parsed.host.toLowerCase() === requestHost.toLowerCase() ||
          (stripDefaultPort(parsed.host, originProto) === stripDefaultPort(requestHost, requestProto) &&
            hostWithoutPort(parsed.host).toLowerCase() === hostWithoutPort(requestHost).toLowerCase());
      } catch {
        allowed = false;
      }
      if (!allowed) {
        await drainRequestBody(c.req.raw);
        return Response.json({ error: 'cross_origin_rejected' }, { status: 403 });
      }
    }
    if ((c.req.header('sec-fetch-site') ?? '').toLowerCase() === 'cross-site') {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'cross_origin_rejected' }, { status: 403 });
    }
  }

  const isLogin = method === 'POST' && normalizePath(c.req.path) === '/ui/api/login';
  if (!isLogin && c.req.header('authorization') === undefined) return next();
  const verdict = checkAuthRateLimit(c.env, c.req.raw, c.executionCtx);
  if (verdict !== null) {
    await drainRequestBody(c.req.raw);
    return tooManyRequests(verdict.retryAfterSeconds);
  }
  await next();
  if (c.res.status === 401) {
    noteAuthFailure(c.env, c.req.raw, c.executionCtx);
  } else if (isLogin && c.res.ok) {
    // Only clear failure counters on actual login success; unauthenticated 200 endpoints must not reset rate limits.
    noteAuthSuccess(c.env, c.req.raw, c.executionCtx);
  }
});

// Global Basic Auth for protocol routes; /ui/api/* uses its own session/Basic guard, and browser GET / redirects to /ui/.
app.use('*', async (c, next) => {
  const isBrowserRootNavigation =
    isUiEnabled(c.env) &&
    c.req.method === 'GET' &&
    c.req.path === '/' &&
    (c.req.header('accept') ?? '').includes('text/html');
  if (c.req.path.startsWith('/ui/') || isBrowserRootNavigation) return next();
  const denied = authFailure(c.env, c.req.raw, c.executionCtx);
  if (denied) {
    await drainRequestBody(c.req.raw);
    return denied;
  }
  await next();
});

app.onError((err, c) => handleAppError(err, c));

app.route('/', createWebdavRoutes());
app.route('/', createHistoryRoutes());
app.route('/', createUiRoutes());

// Upstream returns raw string (text/plain) for /api/version and JSON-quoted ISO DateTimeOffset for /api/time.
app.get('/api/version', (c) => {
  const res = c.text(c.env.VERSION);
  if (warnWeakCredentials(c.env)) res.headers.set('x-credential-warning', 'weak');
  return res;
});
app.get('/api/time', (c) => c.json(new Date().toISOString()));
app.get('/api/capabilities', () =>
  new Response(
    serverCapabilitiesToJson({ historySync: true, historyTags: true, historyTitle: true }),
    { headers: { 'content-type': 'application/json; charset=utf-8' } },
  ),
);

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    // Normalize case of literal protocol path segments to match case-insensitive ASP.NET Core routing.
    const normalizedPath = normalizeProtocolPath(new URL(request.url).pathname);
    if (normalizedPath !== null) {
      const rewritten = new URL(request.url);
      rewritten.pathname = normalizedPath;
      request = new Request(rewritten, request);
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const isUiApi = path.startsWith('/ui/api/') || path === '/ui/api';
    const isUiAsset = path === '/ui' || path.startsWith('/ui/');

    if (isUiAsset && !isUiApi) {
      if (!isUiEnabled(env)) {
        await drainRequestBody(request);
        return uiDisabledResponse(false);
      }
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
      return notFoundPage();
    }

    if (isUiApi && !isUiEnabled(env)) {
      await drainRequestBody(request);
      return uiDisabledResponse(true);
    }

    const hubPath = normalizePath(url.pathname);

    if (hubPath === `${HUB_PATH}/negotiate`) {
      // Authenticate before checking method so unauthenticated non-POST still returns 401 with WWW-Authenticate.
      const denied = authFailure(env, request, ctx);
      if (denied) {
        await drainRequestBody(request);
        return denied;
      }
      if (request.method !== 'POST') {
        await drainRequestBody(request);
        return new Response('Method Not Allowed', { status: 405 });
      }
      try {
        return await negotiateResponse(env, request);
      } catch {
        return new Response('Hub unavailable', { status: 503 });
      }
    }

    if (hubPath === HUB_PATH) {
      // Hub traffic bypasses Hono; enforce Content-Length pre-check here and capped body reads inside the DO.
      const declared = Number(request.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > maxRequestBodyBytes(env)) {
        await drainRequestBody(request);
        return new Response('Payload Too Large', { status: 413 });
      }
      return forwardToHub(env, request);
    }

    return app.fetch(request, env, ctx);
  },

  async scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runCleanup(env)
        .then((r) => {
          console.log(`[cleanup] expired=${r.expired} trimmed=${r.trimmed} hardDeleted=${r.hardDeleted} orphans=${r.orphans} batches=${r.batches}`);
        })
        .catch((err: unknown) => {
          console.error('[cleanup] fatal', err);
        }),
    );
  },
};

export { SyncClipboardHub };
