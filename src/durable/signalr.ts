// Server-side SignalR JSON protocol subset (frames terminated by ASCII RS 0x1E).

export const SIGNALR_PING = 6;
export const SIGNALR_CLOSE = 7;
export const SIGNALR_INVOCATION = 1;
export const RECORD_SEPARATOR = '\x1e';

export interface ParsedClientMessage {
  kind: 'handshake' | 'ping' | 'close' | 'invocation' | 'unknown';
  target?: string;
  arguments?: unknown[];
  protocol?: string;
  version?: number;
}

export function parseClientMessages(text: string): ParsedClientMessage[] {
  const parts = text.split(RECORD_SEPARATOR).filter((part) => part.trim() !== '');
  return parts.map((part) => parseClientMessage(part));
}

export function parseClientMessage(text: string): ParsedClientMessage {
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text.replace(/\x1e+$/g, ''));
    if (typeof parsed !== 'object' || parsed === null) return { kind: 'unknown' };
    msg = parsed as Record<string, unknown>;
  } catch {
    return { kind: 'unknown' };
  }
  if (typeof msg.protocol === 'string') {
    return {
      kind: 'handshake',
      protocol: msg.protocol,
      version: typeof msg.version === 'number' ? msg.version : undefined,
    };
  }
  switch (msg.type) {
    case SIGNALR_PING:
      return { kind: 'ping' };
    case SIGNALR_CLOSE:
      return { kind: 'close' };
    case SIGNALR_INVOCATION:
      return { kind: 'invocation', target: msg.target as string, arguments: msg.arguments as unknown[] };
    default:
      return { kind: 'unknown' };
  }
}

export function handshakeResponse(): string {
  return '{}' + RECORD_SEPARATOR;
}

export const SUPPORTED_PROTOCOL = 'json';

// Accept any integer version >= 1 (e.g. @microsoft/signalr v8 sends 2; older clients send 1).
export function handshakeRejection(protocol: string | undefined, version: number | undefined): string | null {
  if (protocol === undefined || protocol.toLowerCase() !== SUPPORTED_PROTOCOL) {
    return `Requested protocol '${protocol ?? ''}' is not available.`;
  }
  if (version === undefined || !Number.isInteger(version) || version < 1) {
    return `The server does not support version ${version ?? 0} of the '${protocol}' protocol.`;
  }
  return null;
}

export function handshakeErrorResponse(reason: string): string {
  return JSON.stringify({ error: reason }) + RECORD_SEPARATOR;
}

export function invocationMessage(target: string, args: unknown[]): string {
  return JSON.stringify({ type: SIGNALR_INVOCATION, target, arguments: args }) + RECORD_SEPARATOR;
}

export function closeMessage(): string {
  return JSON.stringify({ type: SIGNALR_CLOSE }) + RECORD_SEPARATOR;
}

export function pingMessage(): string {
  return JSON.stringify({ type: SIGNALR_PING }) + RECORD_SEPARATOR;
}
