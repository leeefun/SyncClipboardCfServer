import { Bindings } from '../env';
import { isAuthConfigured, checkBasicAuth, drainRequestBody } from '../auth';
import { readSession, UiSession } from './session';
import type { Context, Next } from 'hono';

// Omit WWW-Authenticate so browsers render the web login page instead of a native Basic Auth prompt.
function uiUnauthorized(): Response {
  return Response.json({ error: 'unauthorized' }, { status: 401 });
}

export async function authenticateUi(
  env: Bindings,
  request: Request,
): Promise<UiSession | null> {
  const session = await readSession(env, request);
  if (session) return session;
  if (checkBasicAuth(env, request)) {
    return { username: env.USERNAME };
  }
  return null;
}

export async function uiAuthFailure(env: Bindings, request: Request): Promise<Response | null> {
  if (!isAuthConfigured(env)) {
    // Drain request body before returning early to avoid Workers stream-after-response errors.
    await drainRequestBody(request);
    return Response.json(
      { error: 'server_not_configured', detail: 'Set the USERNAME and PASSWORD secrets' },
      { status: 500 },
    );
  }
  const session = await authenticateUi(env, request);
  if (session) return null;
  await drainRequestBody(request);
  return uiUnauthorized();
}

export const uiAuthMiddleware = () =>
  async (c: Context<{ Bindings: Bindings }>, next: Next) => {
    const failure = await uiAuthFailure(c.env, c.req.raw);
    if (failure) return failure;
    await next();
  };
