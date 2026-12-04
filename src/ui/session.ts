import type { CookieOptions } from 'hono/utils/cookie';
import { parse as parseCookieHeader, serialize as serializeCookie } from 'hono/utils/cookie';
import { decodeBase64Url, encodeBase64Url } from 'hono/utils/encode';
import { Bindings } from '../env';
import { isAuthConfigured } from '../auth';

export const SESSION_COOKIE = 'sb_ui_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const HKDF_SALT = 'syncclipboard-cf-server';
const HKDF_INFO = 'ui-session-cookie-v1';

export interface UiSession {
  username: string;
}

interface SessionPayload {
  u: string;
  exp: number;
}

// Keyed by password value so secret rotation invalidates existing sessions immediately in warm isolates.
let cachedPassword: string | null = null;
let cachedKey: Promise<CryptoKey> | null = null;

function sessionKey(env: Bindings): Promise<CryptoKey> {
  if (cachedKey !== null && cachedPassword === env.PASSWORD) return cachedKey;
  cachedPassword = env.PASSWORD;
  cachedKey = deriveKey(env.PASSWORD);
  return cachedKey;
}

async function deriveKey(password: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(HKDF_SALT),
      info: new TextEncoder().encode(HKDF_INFO),
    },
    material,
    256,
  );
  return crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

// Unguarded signing primitive exported for security tests to forge tokens using the exact production pipeline.
export async function signSessionToken(
  password: string,
  payload: SessionPayload,
): Promise<string> {
  return signPayload(await deriveKey(password), payload);
}

function encodeTokenPart(bytes: ArrayBufferLike): string {
  return encodeBase64Url(bytes).replace(/=+$/, '');
}

function decodeTokenPart(text: string): Uint8Array | null {
  try {
    return decodeBase64Url(text);
  } catch {
    return null;
  }
}

async function signPayload(key: CryptoKey, payload: SessionPayload): Promise<string> {
  const encoded = encodeTokenPart(new TextEncoder().encode(JSON.stringify(payload)).buffer);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encoded));
  return `${encoded}.${encodeTokenPart(signature)}`;
}

// Detect HTTPS at the client edge (including reverse proxies/tunnels via X-Forwarded-Proto and CF-Visitor).
export function isHttpsRequest(request: Request): boolean {
  if (new URL(request.url).protocol === 'https:') return true;
  if ((request.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim().toLowerCase() === 'https') return true;
  return /"scheme"\s*:\s*"https"/.test(request.headers.get('cf-visitor') ?? '');
}

function cookieOptions(request: Request, maxAgeSeconds: number): CookieOptions {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'Strict',
    secure: isHttpsRequest(request),
    maxAge: maxAgeSeconds,
  };
}

export async function issueSession(
  env: Bindings,
  request: Request,
  username: string,
): Promise<string> {
  const payload: SessionPayload = { u: username, exp: Date.now() + SESSION_TTL_MS };
  const token = await signPayload(await sessionKey(env), payload);
  return serializeCookie(
    SESSION_COOKIE,
    token,
    cookieOptions(request, Math.floor(SESSION_TTL_MS / 1000)),
  );
}

export function clearSession(request: Request): string {
  return serializeCookie(SESSION_COOKIE, '', cookieOptions(request, 0));
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  return parseCookieHeader(header, name)[name] ?? null;
}

// Fail closed when credentials are unconfigured; verify HMAC in constant time before decoding payload JSON.
export async function readSession(env: Bindings, request: Request): Promise<UiSession | null> {
  if (!isAuthConfigured(env)) return null;
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;

  const encoded = token.slice(0, dot);
  const signature = decodeTokenPart(token.slice(dot + 1));
  if (!signature) return null;

  const valid = await crypto.subtle.verify(
    'HMAC',
    await sessionKey(env),
    signature,
    new TextEncoder().encode(encoded),
  );
  if (!valid) return null;

  const raw = decodeTokenPart(encoded);
  if (!raw) return null;
  let payload: SessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw)) as SessionPayload;
  } catch {
    return null;
  }
  if (typeof payload?.u !== 'string' || typeof payload?.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return null;
  }
  if (payload.exp <= Date.now()) return null;
  // Bind token to current USERNAME so username rotation also invalidates prior sessions.
  if (payload.u !== env.USERNAME) return null;
  return { username: payload.u };
}
