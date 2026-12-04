import { Hono } from 'hono';
import { Bindings } from '../env';
import { isAuthConfigured, verifyCredentials, drainRequestBody } from '../auth';
import { issueSession, clearSession } from './session';
import { uiAuthMiddleware, authenticateUi } from './guard';
import { maxRequestBodyBytes, readBodyCapped } from '../requestLimits';
import { notFoundPage } from './notFound';
import { createUiMaintenanceRoutes } from './maintenance';
import { createHistoryDataRoutes } from './routes/history-data';
import { createFolderRoutes } from './routes/folders';
import { createHistoryMutationRoutes } from './routes/history-mutations';
import { createInfoRoutes } from './routes/info';

export interface UiCredentials {
  username: string;
  password: string;
}

export type ReadCredentialsResult =
  | { kind: 'ok'; credentials: UiCredentials }
  | { kind: 'too_large' }
  | { kind: 'invalid' };

export async function readCredentials(raw: Request, limit: number): Promise<ReadCredentialsResult> {
  try {
    const body = await readBodyCapped(raw, limit);
    if (body === null) return { kind: 'too_large' };
    const parsed = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    if (typeof parsed?.username !== 'string' || typeof parsed.password !== 'string') {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', credentials: { username: parsed.username, password: parsed.password } };
  } catch {
    return { kind: 'invalid' };
  }
}

export function createUiRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  // Default /ui/api/* responses to no-store unless an endpoint explicitly sets cache-control (e.g. media downloads).
  app.use('/ui/api/*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
  });

  app.post('/ui/api/login', async (c) => {
    if (!isAuthConfigured(c.env)) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'server_not_configured' }, { status: 500 });
    }
    const read = await readCredentials(c.req.raw, maxRequestBodyBytes(c.env));
    if (read.kind === 'too_large') {
      return new Response('Payload Too Large', { status: 413 });
    }
    if (read.kind === 'invalid') {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const credentials = read.credentials;
    if (!verifyCredentials(c.env, credentials.username, credentials.password)) {
      return Response.json({ error: 'invalid_credentials' }, { status: 401 });
    }
    return Response.json(
      { authenticated: true, username: credentials.username },
      { headers: { 'set-cookie': await issueSession(c.env, c.req.raw, credentials.username) } },
    );
  });

  app.post('/ui/api/logout', async (c) => {
    await drainRequestBody(c.req.raw);
    return Response.json(
      { authenticated: false },
      { headers: { 'set-cookie': clearSession(c.req.raw) } },
    );
  });

  // Unauthenticated session probe: returns 200 with authenticated:false so the UI can route to login without error handling.
  app.get('/ui/api/session', async (c) => {
    await drainRequestBody(c.req.raw);
    const session = await authenticateUi(c.env, c.req.raw);
    return Response.json({
      authenticated: session !== null,
      username: session?.username ?? null,
      version: c.env.VERSION,
    });
  });

  const guarded = new Hono<{ Bindings: Bindings }>({ strict: false });
  // Scope auth middleware strictly to /ui/api/* so unmatched /ui/* page paths fall through to the HTML 404 page.
  guarded.use('/ui/api/*', uiAuthMiddleware());

  guarded.route('/', createHistoryDataRoutes());
  guarded.route('/', createHistoryMutationRoutes());
  guarded.route('/', createFolderRoutes());
  guarded.route('/', createInfoRoutes());
  guarded.route('/', createUiMaintenanceRoutes());

  app.route('/', guarded);

  app.all('/ui/api/*', async (c) => {
    await drainRequestBody(c.req.raw);
    return Response.json({ error: 'not_found' }, { status: 404 });
  });
  app.all('/ui/*', () => notFoundPage());
  app.get('/ui', (c) => c.redirect('/ui/', 302));

  return app;
}
