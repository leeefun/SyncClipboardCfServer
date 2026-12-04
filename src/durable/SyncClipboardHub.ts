// SignalR-compatible Durable Object Hub supporting WebSockets (Hibernation API), SSE, and LongPolling.
// WebSockets MUST use state.acceptWebSocket() (never server.accept() + addEventListener) so idle
// connections hibernate instead of incurring continuous DO duration billing.
import {
  parseClientMessages,
  handshakeResponse,
  handshakeRejection,
  handshakeErrorResponse,
  invocationMessage,
  closeMessage,
  pingMessage,
} from './signalr';
import {
  checkBasicAuth,
  unauthorized,
  tooManyRequests,
  isAuthConfigured,
  drainRequestBody,
} from '../auth';
import { REGISTER_TOKEN_PATH } from '../hub';
import { maxRequestBodyBytes, readBodyTextCapped } from '../requestLimits';
import {
  AUTH_RATE_LIMIT_PATH,
  AUTH_RATE_LIMIT_PERSIST_EVERY_FAILURES,
  AUTH_RATE_LIMIT_STORAGE_KEY,
  applyAuthFailure,
  authLimitKeys,
  authLimitRetryAfterSeconds,
  authRateLimitConfig,
  isAuthLimitBlocked,
  pruneAuthLimits,
} from '../rateLimit';
import type { AuthLimitState } from '../rateLimit';
import { Bindings } from '../env';

const BROADCAST_PATH = '/broadcast';
const HEARTBEAT_INTERVAL_MS = 15_000;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const IDLE_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 25_000;
const TOKEN_PREFIX = 'tok:';
const AUTH_RATE_LIMIT_PERSIST_MIN_INTERVAL_MS = 15_000;

// persistedAt is stored alongside limits so write-throttling survives DO hibernation.
interface PersistedAuthLimits {
  persistedAt: number;
  limits: Record<string, AuthLimitState>;
}

function isAuthLimitState(value: unknown): value is AuthLimitState {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as { windowStart?: unknown; count?: unknown; blockedUntil?: unknown };
  return typeof s.windowStart === 'number' && typeof s.count === 'number' && typeof s.blockedUntil === 'number';
}

// Accepts both { persistedAt, limits } and flat Record<string, AuthLimitState> snapshots.
function readPersistedAuthLimits(raw: unknown): PersistedAuthLimits | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const v = raw as { persistedAt?: unknown; limits?: unknown };
  if (typeof v.persistedAt === 'number' && typeof v.limits === 'object' && v.limits !== null) {
    return { persistedAt: v.persistedAt, limits: pickAuthLimitStates(v.limits as Record<string, unknown>) };
  }
  const legacy = pickAuthLimitStates(v as Record<string, unknown>);
  if (Object.keys(legacy).length === 0) return null;
  return { persistedAt: 0, limits: legacy };
}

function pickAuthLimitStates(source: Record<string, unknown>): Record<string, AuthLimitState> {
  const limits: Record<string, AuthLimitState> = {};
  for (const [key, value] of Object.entries(source)) {
    if (isAuthLimitState(value)) limits[key] = value;
  }
  return limits;
}

// Per-connection long-poll queue bounds (queuedBytes counts UTF-16 code units as a conservative size proxy).
export const MAX_QUEUED_MESSAGES = 64;
export const MAX_QUEUED_BYTES = 1_000_000;

const POLL_HEADERS: Record<string, string> = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-cache, no-store',
};

interface LongPollClient {
  id: string;
  queue: string[];
  queuedBytes: number;
  pending: ((response: Response) => void) | null;
  pollSeq: number;
  lastSeen: number;
  closed: boolean;
}

interface SseClient {
  id: string;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  lastSeen: number;
  closed: boolean;
}

type ClientReply =
  | { kind: 'none' }
  | { kind: 'send'; text: string }
  | { kind: 'close' }
  | { kind: 'reject'; text: string };

function readAuthLimitOp(body: unknown): 'report' | 'snapshot' | 'clear' | null {
  if (typeof body !== 'object' || body === null || !('op' in body)) return null;
  const op = body.op;
  return op === 'report' || op === 'snapshot' || op === 'clear' ? op : null;
}

function readAuthLimitKeys(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('keys' in body)) return [];
  const raw = body.keys;
  if (!Array.isArray(raw)) return [];
  return raw.filter((key): key is string => typeof key === 'string' && key !== '').slice(0, 8);
}

export class SyncClipboardHub {
  // WebSocket connections live in platform-managed state.getWebSockets() with lastSeen in attachments.
  private sseClients = new Map<string, SseClient>();
  private lpClients = new Map<string, LongPollClient>();
  private state: DurableObjectState;
  private env: Bindings;
  private authLimits = new Map<string, AuthLimitState>();
  private authLimitsLoaded: Promise<void> | null = null;
  private authFailuresSincePersist = 0;
  private authLimitsPersistedAt = 0;
  private authLimitsPersistedBlocks = new Map<string, number>();
  private burstWindowStart = 0;
  private burstCount = 0;

  constructor(state: DurableObjectState, env: Bindings) {
    this.state = state;
    this.env = env;
  }

  // Lazy-load persisted rate-limit state on first auth check so routine wakeups (keepalive/broadcast) skip storage reads.
  private loadAuthLimitsOnce(): Promise<void> {
    this.authLimitsLoaded ??= (async () => {
      try {
        const raw: unknown = await this.state.storage.get(AUTH_RATE_LIMIT_STORAGE_KEY);
        const saved = readPersistedAuthLimits(raw);
        if (saved === null) {
          if (raw !== undefined && raw !== null) {
            console.warn('[hub] unrecognized authRateLimits snapshot shape; starting empty');
          }
          return;
        }
        this.authLimits = new Map(Object.entries(saved.limits));
        this.authLimitsPersistedAt = saved.persistedAt;
        for (const [key, limit] of this.authLimits) {
          if (limit.blockedUntil > 0) this.authLimitsPersistedBlocks.set(key, limit.blockedUntil);
        }
      } catch {
        // Fall back to empty in-memory table on storage read failure.
      }
    })();
    return this.authLimitsLoaded;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === AUTH_RATE_LIMIT_PATH && request.method === 'POST') {
      return this.handleAuthRateLimit(request);
    }

    if (url.pathname === BROADCAST_PATH && request.method === 'POST') {
      const { target, payload, payloads } = (await request.json()) as {
        target: string;
        payload?: unknown;
        payloads?: unknown[];
      };
      const batch = Array.isArray(payloads) ? payloads : [payload];
      console.log(`[DO] broadcast ${target} x${batch.length}, clients=${this.transportBreakdown()}`);
      for (const item of batch) this.broadcast(target, item);
      return new Response(null, { status: 200 });
    }

    if (url.pathname === REGISTER_TOKEN_PATH && request.method === 'POST') {
      const { token } = (await request.json()) as { token?: string };
      if (typeof token !== 'string' || token === '') {
        return new Response('token is required', { status: 400 });
      }
      await this.registerToken(token);
      return new Response(null, { status: 200 });
    }

    if (!isAuthConfigured(this.env)) {
      await drainRequestBody(request);
      return new Response(
        'Server authentication is not configured: set the USERNAME and PASSWORD secrets',
        { status: 500 },
      );
    }
    const denied = await this.connectionAuthFailure(url, request);
    if (denied !== null) {
      await drainRequestBody(request);
      return denied;
    }

    // Allow direct skipNegotiation WebSocket upgrades without ?id= once authenticated.
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return this.handleWebSocket(request);
    }

    // Require connection ID only after auth so unauthenticated requests still return 401.
    if ((url.searchParams.get('id') ?? '') === '') {
      await drainRequestBody(request);
      return new Response('Connection ID required', { status: 400 });
    }

    switch (request.method) {
      case 'GET':
        if ((request.headers.get('Accept') ?? '').includes('text/event-stream')) {
          return this.handleSseConnect(url);
        }
        return this.handleLongPoll(url);
      case 'POST':
        return this.handleClientMessage(url, request);
      case 'DELETE':
        return this.handleLongPollClose(url);
      default:
        await drainRequestBody(request);
        return new Response('Method Not Allowed', { status: 405 });
    }
  }

  private handleWebSocket(_request: Request): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    // Attachments must be re-serialized on every update to persist across hibernation.
    server.serializeAttachment({ lastSeen: Date.now() });
    void this.scheduleHeartbeat();
    console.log(`[hub] connect transport=ws clients=${this.transportBreakdown()}`);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    ws.serializeAttachment({ lastSeen: Date.now() });
    const text = typeof message === 'string' ? message : '';
    for (const reply of this.repliesToClientMessages(text)) {
      if (reply.kind === 'none') continue;
      try {
        ws.send(reply.kind === 'close' ? closeMessage() : reply.text);
        if (reply.kind !== 'send') {
          ws.close();
          return;
        }
      } catch {
        try {
          ws.close();
        } catch {
          // Already closed.
        }
        return;
      }
    }
  }

  // Must reciprocate ws.close(code, reason) on compatibility_date < 2026-04-07 to avoid client 1006 errors.
  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    void this.scheduleHeartbeat();
    console.log(`[hub] disconnect transport=ws reason=close clients=${this.transportBreakdown()}`);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    void this.scheduleHeartbeat();
    try {
      ws.close();
    } catch {
      // Already closed.
    }
    console.log(`[hub] disconnect transport=ws reason=error clients=${this.transportBreakdown()}`);
  }

  private handleSseConnect(url: URL): Response {
    const id = url.searchParams.get('id') ?? '';
    this.closeSseClient(id);

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const sse: SseClient = { id, writer, lastSeen: Date.now(), closed: false };
    this.sseClients.set(id, sse);
    void this.scheduleHeartbeat();
    console.log(`[hub] connect transport=sse clients=${this.transportBreakdown()}`);

    // Flush headers immediately so buffering proxies do not stall EventSource open.
    void this.writeSseRaw(sse, ': connected\n\n');

    return new Response(readable, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        'x-accel-buffering': 'no',
      },
    });
  }

  private async writeSseRaw(sse: SseClient, text: string): Promise<void> {
    if (sse.closed) return;
    try {
      await sse.writer.write(new TextEncoder().encode(text));
    } catch {
      this.closeSseClient(sse.id);
    }
  }

  private closeSseClient(id: string): void {
    const sse = this.sseClients.get(id);
    if (!sse) return;
    sse.closed = true;
    this.sseClients.delete(id);
    console.log(`[hub] disconnect transport=sse clients=${this.transportBreakdown()}`);
    try {
      void sse.writer.close();
    } catch {
      // Already closed.
    }
    void this.scheduleHeartbeat();
  }

  private async handleLongPoll(url: URL): Promise<Response> {
    const id = url.searchParams.get('id') ?? '';
    let lp = this.lpClients.get(id);
    if (!lp) {
      lp = { id, queue: [], queuedBytes: 0, pending: null, pollSeq: 0, lastSeen: Date.now(), closed: false };
      this.lpClients.set(id, lp);
      void this.scheduleHeartbeat();
      console.log(`[hub] connect transport=lp clients=${this.transportBreakdown()}`);
      return new Response(null, { status: 200, headers: POLL_HEADERS });
    }
    lp.lastSeen = Date.now();
    if (lp.closed) {
      return new Response(null, { status: 204 });
    }
    const queued = lp.queue.join('');
    if (queued !== '') {
      lp.queue = [];
      lp.queuedBytes = 0;
      return new Response(queued, { status: 200, headers: POLL_HEADERS });
    }
    return this.waitForClientMessage(lp);
  }

  private waitForClientMessage(lp: LongPollClient): Promise<Response> {
    if (lp.pending) {
      this.settlePoll(lp, new Response(null, { status: 200, headers: POLL_HEADERS }));
    }
    const seq = ++lp.pollSeq;
    const { promise, resolve } = Promise.withResolvers<Response>();
    lp.pending = resolve;
    setTimeout(() => {
      if (lp.pollSeq === seq && lp.pending === resolve) {
        lp.pending = null;
        resolve(new Response(null, { status: 200, headers: POLL_HEADERS }));
      }
    }, POLL_TIMEOUT_MS);
    return promise;
  }

  private settlePoll(lp: LongPollClient, response: Response): void {
    const resolve = lp.pending;
    if (!resolve) return;
    lp.pollSeq++;
    lp.pending = null;
    resolve(response);
  }

  private async handleClientMessage(url: URL, request: Request): Promise<Response> {
    const id = url.searchParams.get('id') ?? '';
    let lp = this.lpClients.get(id);
    if (!lp && !this.sseClients.has(id)) {
      lp = { id, queue: [], queuedBytes: 0, pending: null, pollSeq: 0, lastSeen: Date.now(), closed: false };
      this.lpClients.set(id, lp);
      void this.scheduleHeartbeat();
      console.log(`[hub] connect transport=lp clients=${this.transportBreakdown()}`);
    }
    if (lp) lp.lastSeen = Date.now();
    const sse = this.sseClients.get(id);
    if (sse) sse.lastSeen = Date.now();

    const body = await readBodyTextCapped(request, maxRequestBodyBytes(this.env));
    if (body === null) return new Response('Payload Too Large', { status: 413 });
    for (const reply of this.repliesToClientMessages(body)) {
      if (reply.kind === 'close' || reply.kind === 'reject') {
        if (reply.kind === 'reject') this.deliverTo(id, reply.text);
        this.closeSseClient(id);
        if (lp) {
          lp.closed = true;
          this.settlePoll(lp, new Response(null, { status: 204 }));
        }
        return new Response(null, { status: 200 });
      }
      if (reply.kind === 'send') {
        this.deliverTo(id, reply.text);
      }
    }
    return new Response(null, { status: 200 });
  }

  private handleLongPollClose(url: URL): Response {
    const id = url.searchParams.get('id') ?? '';
    const lp = this.lpClients.get(id);
    if (lp) {
      lp.closed = true;
      this.settlePoll(lp, new Response(null, { status: 204 }));
      this.lpClients.delete(id);
      void this.scheduleHeartbeat();
      console.log(`[hub] disconnect transport=lp reason=delete clients=${this.transportBreakdown()}`);
    }
    const sse = this.sseClients.get(id);
    if (sse) this.closeSseClient(id);
    return new Response(null, { status: 200 });
  }

  private repliesToClientMessages(text: string): ClientReply[] {
    return parseClientMessages(text).map((msg): ClientReply => {
      switch (msg.kind) {
        case 'handshake': {
          const reason = handshakeRejection(msg.protocol, msg.version);
          return reason === null
            ? { kind: 'send', text: handshakeResponse() }
            : { kind: 'reject', text: handshakeErrorResponse(reason) };
        }
        case 'close':
          return { kind: 'close' };
        case 'ping':
        case 'unknown':
        case 'invocation':
          return { kind: 'none' };
      }
    });
  }

  private deliverTo(id: string, message: string): void {
    const sse = this.sseClients.get(id);
    if (sse) {
      void this.writeSseRaw(sse, `data: ${message}\n\n`);
      return;
    }
    const lp = this.lpClients.get(id);
    if (lp && !lp.closed) {
      if (lp.pending) {
        this.settlePoll(lp, new Response(message, { status: 200, headers: POLL_HEADERS }));
      } else {
        lp.queue.push(message);
        lp.queuedBytes += message.length;
        if (lp.queue.length > MAX_QUEUED_MESSAGES || lp.queuedBytes > MAX_QUEUED_BYTES) {
          console.log(
            `[hub] queue overflow, closing client id=${lp.id} messages=${lp.queue.length} bytes=${lp.queuedBytes}`,
          );
          lp.closed = true;
          lp.queue = [];
          lp.queuedBytes = 0;
          this.settlePoll(lp, new Response(null, { status: 204 }));
          void this.scheduleHeartbeat();
        }
      }
    }
  }

  private async handleAuthRateLimit(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response('invalid JSON body', { status: 400 });
    }
    const op = readAuthLimitOp(body);
    const keys = readAuthLimitKeys(body);
    if (op === null || keys.length === 0) {
      return new Response('op must be report|snapshot|clear and keys a non-empty string array', {
        status: 400,
      });
    }
    await this.loadAuthLimitsOnce();
    const now = Date.now();
    const limitConfig = authRateLimitConfig(this.env);
    if (op === 'report') {
      this.countBurst(now, limitConfig.windowMs);
      for (const key of keys) {
        this.authLimits.set(key, applyAuthFailure(this.authLimits.get(key), now, limitConfig));
      }
      pruneAuthLimits(this.authLimits, now, limitConfig);
      this.persistAuthLimits(now);
    } else if (op === 'clear') {
      let cleared = false;
      for (const key of keys) {
        if (this.authLimits.delete(key)) cleared = true;
      }
      // Force-persist clears so stale counters do not resurrect after hibernation.
      if (cleared) this.persistAuthLimits(now, true);
    }
    const blocks: Record<string, number> = {};
    for (const key of keys) {
      const state = this.authLimits.get(key);
      if (state !== undefined && isAuthLimitBlocked(state, now)) blocks[key] = state.blockedUntil;
    }
    return Response.json({ blocks, burst: this.burstCount });
  }

  private countBurst(now: number, windowMs: number): void {
    if (now - this.burstWindowStart >= windowMs) {
      this.burstWindowStart = now;
      this.burstCount = 0;
    }
    this.burstCount++;
  }

  // Persist on block start/extension, forced clear, or throttled interval/count; DO output gate ensures durability.
  private persistAuthLimits(now: number, force = false): void {
    this.authFailuresSincePersist++;
    if (!force && !this.authLimitsChanged(now)) return;
    this.authFailuresSincePersist = 0;
    this.authLimitsPersistedAt = now;
    const limits: Record<string, AuthLimitState> = {};
    this.authLimitsPersistedBlocks.clear();
    for (const [key, state] of this.authLimits) {
      limits[key] = state;
      if (state.blockedUntil > 0) this.authLimitsPersistedBlocks.set(key, state.blockedUntil);
    }
    const snapshot: PersistedAuthLimits = { persistedAt: now, limits };
    void this.state.storage.put(AUTH_RATE_LIMIT_STORAGE_KEY, snapshot).catch(() => {
      // In-memory state remains active even if storage write fails.
    });
  }

  private authLimitsChanged(now: number): boolean {
    for (const [key, state] of this.authLimits) {
      if (
        state.blockedUntil > now &&
        state.blockedUntil > (this.authLimitsPersistedBlocks.get(key) ?? 0)
      ) {
        return true;
      }
    }
    return (
      this.authFailuresSincePersist >= AUTH_RATE_LIMIT_PERSIST_EVERY_FAILURES ||
      now - this.authLimitsPersistedAt >= AUTH_RATE_LIMIT_PERSIST_MIN_INTERVAL_MS
    );
  }

  async alarm(): Promise<void> {
    this.sendPings();
    this.closeIdleClients();
    this.rearmHeartbeatInAlarm();
  }

  // Skip getAlarm() inside alarm(): platform guarantees getAlarm() is null while alarm() runs.
  private rearmHeartbeatInAlarm(): void {
    if (this.clientCount() === 0) return;
    void this.state.storage.setAlarm(Date.now() + HEARTBEAT_INTERVAL_MS);
  }

  private clientCount(): number {
    return this.state.getWebSockets().length + this.sseClients.size + this.lpClients.size;
  }

  // Log transport counts only; never log SSE/LP connection IDs (they are secret connectionTokens).
  private transportBreakdown(): string {
    return `ws:${this.state.getWebSockets().length} sse:${this.sseClients.size} lp:${this.lpClients.size}`;
  }

  // Check platform alarm rather than an in-memory flag (which hibernation clears) to avoid pushing back pending alarms.
  private async scheduleHeartbeat(): Promise<void> {
    if (this.clientCount() === 0) return;
    let currentAlarm: number | null;
    try {
      currentAlarm = await this.state.storage.getAlarm();
    } catch {
      currentAlarm = null;
    }
    if (currentAlarm !== null) return;
    void this.state.storage.setAlarm(Date.now() + HEARTBEAT_INTERVAL_MS);
  }

  // Do not refresh WS lastSeen here; only inbound client keepalives refresh it so half-open TCP times out.
  private sendPings(): void {
    const ping = pingMessage();
    for (const ws of this.state.getWebSockets()) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(ping);
        }
      } catch {
        try {
          ws.close();
        } catch {
          // Already closed.
        }
      }
    }
    for (const sse of this.sseClients.values()) {
      void this.writeSseRaw(sse, `data: ${ping}\n\n`);
    }
    for (const lp of this.lpClients.values()) {
      this.deliverTo(lp.id, ping);
    }
  }

  private closeIdleClients(): void {
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as { lastSeen?: number } | null;
      const last = attachment?.lastSeen ?? 0;
      if (now - last > IDLE_TIMEOUT_MS) {
        try {
          ws.close(1000, 'idle timeout');
        } catch {
          // Already closed.
        }
      }
    }
    for (const [id, sse] of this.sseClients) {
      if (now - sse.lastSeen > IDLE_TIMEOUT_MS) {
        this.closeSseClient(id);
      }
    }
    for (const [id, lp] of this.lpClients) {
      if (now - lp.lastSeen > IDLE_TIMEOUT_MS) {
        lp.closed = true;
        this.settlePoll(lp, new Response(null, { status: 204 }));
        this.lpClients.delete(id);
        console.log(`[hub] disconnect transport=lp reason=idle clients=${this.transportBreakdown()}`);
      }
    }
  }

  private async registerToken(token: string): Promise<void> {
    const now = Date.now();
    try {
      const existing = await this.state.storage.list<number>({ prefix: TOKEN_PREFIX });
      for (const [key, expiry] of existing) {
        if (typeof expiry !== 'number' || expiry <= now) {
          await this.state.storage.delete(key);
        }
      }
    } catch {
      // Best-effort pruning of expired tokens.
    }
    await this.state.storage.put(TOKEN_PREFIX + token, now + TOKEN_TTL_MS);
  }

  private async connectionAuthFailure(url: URL, request: Request): Promise<Response | null> {
    const token = url.searchParams.get('id');
    if (token) {
      try {
        const expiry = await this.state.storage.get<number>(TOKEN_PREFIX + token);
        if (typeof expiry === 'number' && expiry > Date.now()) return null;
      } catch {
        // Treat storage error as unauthorized.
      }
    }
    await this.loadAuthLimitsOnce();
    const now = Date.now();
    const keys = authLimitKeys(request);
    for (const key of keys) {
      const state = this.authLimits.get(key);
      if (state !== undefined && isAuthLimitBlocked(state, now)) {
        return tooManyRequests(authLimitRetryAfterSeconds(state, now));
      }
    }
    if (checkBasicAuth(this.env, request)) {
      let cleared = false;
      for (const key of keys) {
        if (this.authLimits.delete(key)) cleared = true;
      }
      if (cleared) this.persistAuthLimits(now, true);
      return null;
    }
    for (const key of keys) {
      this.authLimits.set(
        key,
        applyAuthFailure(this.authLimits.get(key), now, authRateLimitConfig(this.env)),
      );
    }
    pruneAuthLimits(this.authLimits, now, authRateLimitConfig(this.env));
    this.persistAuthLimits(now);
    return unauthorized();
  }

  private broadcast(target: string, payload: unknown): void {
    let message: string;
    try {
      message = invocationMessage(target, [payload]);
    } catch {
      return;
    }
    for (const ws of this.state.getWebSockets()) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(message);
        }
      } catch {
        try {
          ws.close();
        } catch {
          // Already closed.
        }
      }
    }
    for (const sse of this.sseClients.values()) {
      void this.writeSseRaw(sse, `data: ${message}\n\n`);
    }
    for (const lp of this.lpClients.values()) {
      this.deliverTo(lp.id, message);
    }
  }
}
