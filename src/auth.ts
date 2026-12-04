import { Bindings } from './env';
import { checkAuthRateLimit, noteAuthFailure, noteAuthSuccess } from './rateLimit';
import type { WaitUntil } from './rateLimit';

const AUTH_HEADER = 'Authorization';
const WWW_AUTHENTICATE = 'Basic realm="SyncClipboard"';

const WEAK_CREDENTIAL_VALUES: Record<string, true> = {
  admin: true,
  password: true,
  your_password: true,
  your_username: true,
  changeme: true,
  syncclipboard: true,
};
const MIN_CREDENTIAL_LENGTH = 8;

interface BasicCredentials {
  user: string;
  pass: string;
}

// Decodes Basic credentials as UTF-8 (matching upstream .NET) rather than atob's Latin-1 output.
function parseBasicCredentials(request: Request): BasicCredentials | null {
  const header = request.headers.get(AUTH_HEADER);
  if (!header) return null;

  const space = header.indexOf(' ');
  if (space < 0) return null;
  if (header.slice(0, space).toLowerCase() !== 'basic') return null;

  const encoded = header.slice(space + 1).trim();
  let decoded: string;
  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    decoded = new TextDecoder('utf-8').decode(bytes);
  } catch {
    return null;
  }

  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  return { user: decoded.slice(0, sep), pass: decoded.slice(sep + 1) };
}

export function checkBasicAuth(env: Bindings, request: Request): boolean {
  const credentials = parseBasicCredentials(request);
  return credentials !== null && verifyCredentials(env, credentials.user, credentials.pass);
}

// Always compares both username and password without short-circuiting to avoid timing side-channels.
export function verifyCredentials(env: Bindings, user: string, pass: string): boolean {
  if (!isAuthConfigured(env)) return false;
  if (env.ENFORCE_STRONG_CREDENTIALS === 'true' && hasWeakCredentials(env)) return false;
  const userOk = safeEqual(user, env.USERNAME);
  const passOk = safeEqual(pass, env.PASSWORD);
  return userOk && passOk;
}

function safeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

// Fails closed when credentials are unset (no upstream admin/admin fallback).
export function isAuthConfigured(env: Bindings): boolean {
  return (
    typeof env.USERNAME === 'string' && env.USERNAME !== '' &&
    typeof env.PASSWORD === 'string' && env.PASSWORD !== ''
  );
}

export function hasWeakCredentials(env: Bindings): boolean {
  if (!isAuthConfigured(env)) return false;
  const user = env.USERNAME.toLowerCase();
  const pass = env.PASSWORD.toLowerCase();
  return (
    user.length < MIN_CREDENTIAL_LENGTH ||
    pass.length < MIN_CREDENTIAL_LENGTH ||
    Object.hasOwn(WEAK_CREDENTIAL_VALUES, user) ||
    Object.hasOwn(WEAK_CREDENTIAL_VALUES, pass)
  );
}

let weakCredentialWarned = false;

export function warnWeakCredentials(env: Bindings): boolean {
  const weak = hasWeakCredentials(env);
  if (weak && !weakCredentialWarned) {
    weakCredentialWarned = true;
    console.warn(
      '[security] weak credentials: USERNAME/PASSWORD is a documented default or shorter than ' +
        `${MIN_CREDENTIAL_LENGTH} characters. Rotate now (wrangler secret put PASSWORD) — ` +
        'these values are guessable and grant full access to clipboard history.',
    );
  }
  return weak;
}

export function authFailure(env: Bindings, request: Request, ctx?: WaitUntil): Response | null {
  if (!isAuthConfigured(env)) {
    return new Response(
      'Server authentication is not configured: set the USERNAME and PASSWORD secrets',
      { status: 500 },
    );
  }
  if (warnWeakCredentials(env) && env.ENFORCE_STRONG_CREDENTIALS === 'true') {
    return new Response(
      'Server credentials are too weak: rotate USERNAME/PASSWORD to high-entropy values (at least ' +
        `${MIN_CREDENTIAL_LENGTH} characters, not the documented defaults)`,
      { status: 500 },
    );
  }
  const credentials = parseBasicCredentials(request);
  // Rate-limit check runs before credential verification so blocked callers get 429 without timing feedback.
  const verdict = checkAuthRateLimit(env, request, ctx);
  if (verdict !== null) return tooManyRequests(verdict.retryAfterSeconds);
  if (credentials === null || !verifyCredentials(env, credentials.user, credentials.pass)) {
    noteAuthFailure(env, request, ctx);
    return unauthorized();
  }
  noteAuthSuccess(env, request, ctx);
  return null;
}

export function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response('Too Many Requests', {
    status: 429,
    headers: {
      'Retry-After': String(retryAfterSeconds),
      'WWW-Authenticate': WWW_AUTHENTICATE,
    },
  });
}

export function unauthorized(): Response {
  return new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': WWW_AUTHENTICATE },
  });
}

// Workers requires unconsumed request bodies to be drained before returning early responses
// to avoid breaking subsequent requests on the same connection.
export async function drainRequestBody(request: Request): Promise<void> {
  const body = request.body;
  if (!body) return;
  try {
    await body.pipeTo(new WritableStream());
  } catch {
    // Already consumed or unreadable.
  }
}
