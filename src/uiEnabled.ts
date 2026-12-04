import type { Bindings } from './env';

// Only explicit 'false' disables the UI; missing or unrecognized values keep it enabled.
export function isUiEnabled(env: Bindings): boolean {
  return (env.UI_ENABLED ?? '').trim().toLowerCase() !== 'false';
}

export function uiDisabledResponse(isApi: boolean): Response {
  return isApi
    ? Response.json({ error: 'not_found' }, { status: 404 })
    : new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain;charset=UTF-8' } });
}
