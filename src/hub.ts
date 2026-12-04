import { Bindings } from './env';
import { INT32_MIN, INT32_MAX } from './types';

const HUB_INSTANCE = 'hub';
export const HUB_PATH = '/SyncClipboardHub';
export const REGISTER_TOKEN_PATH = '/register-token';
const MAX_NEGOTIATE_VERSION = 1;
const NEGOTIATE_MIN_VERSION = 0;

// Match ASP.NET Core SignalR's transport advertisement order and transferFormats.
const WS_TRANSFER_FORMATS = ['Text', 'Binary'];
const SSE_TRANSFER_FORMATS = ['Text'];
const LP_TRANSFER_FORMATS = ['Text', 'Binary'];

export const AVAILABLE_TRANSPORTS = [
  { transport: 'WebSockets', transferFormats: WS_TRANSFER_FORMATS },
  { transport: 'ServerSentEvents', transferFormats: SSE_TRANSFER_FORMATS },
  { transport: 'LongPolling', transferFormats: LP_TRANSFER_FORMATS },
];

export function hubStub(env: Bindings): DurableObjectStub {
  return env.HUB.get(env.HUB.idFromName(HUB_INSTANCE));
}

export function broadcast(
  env: Bindings,
  target: 'RemoteProfileChanged' | 'RemoteHistoryChanged',
  payload: unknown,
): Promise<void> {
  return broadcastMany(env, target, [payload]);
}

// Coalesce batch broadcasts into one DO subrequest; failures never fail the primary write.
export async function broadcastMany(
  env: Bindings,
  target: 'RemoteProfileChanged' | 'RemoteHistoryChanged',
  payloads: unknown[],
): Promise<void> {
  if (payloads.length === 0) return;
  try {
    await hubStub(env).fetch('https://hub/broadcast', {
      method: 'POST',
      body: JSON.stringify({ target, payloads }),
    });
  } catch {
    // Best-effort notification.
  }
}

export function forwardToHub(env: Bindings, request: Request): Promise<Response> {
  return hubStub(env).fetch(request);
}

// ASP.NET Core SignalR negotiate semantics: version errors still return HTTP 200 with { error }.
export async function negotiateResponse(env: Bindings, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawVersion = url.searchParams.get('negotiateVersion');

  const parsed = negotiateClientVersion(rawVersion);
  if (typeof parsed === 'string') {
    return Response.json({ error: parsed });
  }
  const clientVersion = parsed;

  const connectionToken = await issueConnectionToken(env);

  const body: Record<string, unknown> = {
    negotiateVersion: clientVersion,
    connectionId: connectionToken,
  };
  if (clientVersion > 0) {
    body.connectionToken = connectionToken;
  }
  body.availableTransports = AVAILABLE_TRANSPORTS;
  return Response.json(body);
}

// Mirrors .NET int.TryParse: out-of-range Int32 is "invalid", while negative Int32 is "unsupported".
function negotiateClientVersion(raw: string | null): number | string {
  if (raw === null) return 0;
  const trimmed = raw.trim();
  if (/^[+-]?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= INT32_MIN && n <= INT32_MAX) {
      if (n < NEGOTIATE_MIN_VERSION) {
        return `The client requested version '${n}', but the server does not support this version.`;
      }
      return Math.min(n, MAX_NEGOTIATE_VERSION);
    }
  }
  return `The client requested an invalid protocol version '${raw}'`;
}

export async function issueConnectionToken(env: Bindings): Promise<string> {
  const token = randomToken();
  await registerConnectionToken(env, token);
  return token;
}

async function registerConnectionToken(env: Bindings, token: string): Promise<void> {
  const res = await hubStub(env).fetch(`https://hub${REGISTER_TOKEN_PATH}`, {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error(`hub register-token failed: ${res.status}`);
}

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
