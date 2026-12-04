import { drainRequestBody } from './auth';

// Default body cap (48 MiB) leaves headroom inside the 128 MiB Worker isolate shared by concurrent requests.
export const MAX_REQUEST_BODY_BYTES = 48 * 1024 * 1024;
export const MAX_REQUEST_BODY_BYTES_FLOOR = 256 * 1024;
export const MAX_REQUEST_BODY_BYTES_CEILING = 64 * 1024 * 1024;

// Combined per-request working-set cap (request body + decompressed Group zip) within the 128 MiB isolate limit.
export const ISOLATE_TRANSFER_BUDGET_BYTES = 96 * 1024 * 1024;

let overrideWarned = false;

// Invalid or out-of-range overrides fall back to the default rather than failing closed.
export function maxRequestBodyBytes(env: { MAX_REQUEST_BODY_BYTES?: string }): number {
  const raw = (env.MAX_REQUEST_BODY_BYTES ?? '').trim();
  if (raw === '') return MAX_REQUEST_BODY_BYTES;
  const parsed = Number(raw);
  if (
    Number.isInteger(parsed) &&
    parsed >= MAX_REQUEST_BODY_BYTES_FLOOR &&
    parsed <= MAX_REQUEST_BODY_BYTES_CEILING
  ) {
    return parsed;
  }
  if (!overrideWarned) {
    overrideWarned = true;
    console.warn(
      '[limits] MAX_REQUEST_BODY_BYTES 取值无效，已回落默认值：' +
        `raw='${raw}' 允许范围=${MAX_REQUEST_BODY_BYTES_FLOOR}..${MAX_REQUEST_BODY_BYTES_CEILING} ` +
        `默认=${MAX_REQUEST_BODY_BYTES}`,
    );
  }
  return MAX_REQUEST_BODY_BYTES;
}

const LOOPBACK_HOSTS: Record<string, true> = {
  '127.0.0.1': true,
  localhost: true,
  '[::1]': true,
  '::1': true,
};

export function isLoopbackHost(host: string): boolean {
  return Object.hasOwn(LOOPBACK_HOSTS, host.toLowerCase());
}

export function isLoopbackRequest(request: Request): boolean {
  return isLoopbackHost(new URL(request.url).hostname);
}

// Streams and enforces the byte cap even when Content-Length is absent (chunked/HTTP2).
// Returns null on overflow after draining (declared overflow) or canceling the stream (stream overflow).
export async function readBodyCapped(raw: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(raw.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limit) {
    await drainRequestBody(raw);
    return null;
  }
  const reader = raw.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  // Pre-allocate when a valid Content-Length is given to avoid doubling peak memory during concatenation.
  let buffer: Uint8Array | null = Number.isInteger(declared) && declared > 0 ? new Uint8Array(declared) : null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    if (buffer !== null && total + value.byteLength <= buffer.byteLength) {
      buffer.set(value, total);
    } else {
      if (buffer !== null) {
        chunks.push(buffer.subarray(0, total));
        buffer = null;
      }
      chunks.push(value);
    }
    total += value.byteLength;
  }
  if (buffer !== null) return total === buffer.byteLength ? buffer : buffer.slice(0, total);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function readBodyTextCapped(
  raw: Request,
  limit: number,
): Promise<string | null> {
  const bytes = await readBodyCapped(raw, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}
