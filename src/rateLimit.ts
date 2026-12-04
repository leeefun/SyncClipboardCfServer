import { Bindings } from './env';
import { isLoopbackRequest } from './requestLimits';
import { hubStub } from './hub';

export const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_RATE_LIMIT_MAX_FAILURES = 10;
export const AUTH_RATE_LIMIT_BLOCK_MS = 15 * 60 * 1000;
export const AUTH_RATE_LIMIT_BURST_WARN = 50;

export interface AuthRateLimitConfig {
  windowMs: number;
  maxFailures: number;
  blockMs: number;
  burstWarn: number;
}

export const DEFAULT_AUTH_RATE_LIMIT_CONFIG: AuthRateLimitConfig = {
  windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
  maxFailures: AUTH_RATE_LIMIT_MAX_FAILURES,
  blockMs: AUTH_RATE_LIMIT_BLOCK_MS,
  burstWarn: AUTH_RATE_LIMIT_BURST_WARN,
};

export const AUTH_RATE_LIMIT_RANGES: Record<keyof AuthRateLimitConfig, { min: number; max: number }> = {
  windowMs: { min: 60_000, max: 24 * 60 * 60 * 1000 },
  maxFailures: { min: 3, max: 100 },
  blockMs: { min: 60_000, max: 24 * 60 * 60 * 1000 },
  burstWarn: { min: 10, max: 10_000 },
};

// Validates each override independently so one invalid field falls back without discarding others.
export function authRateLimitConfig(env: {
  AUTH_RATE_LIMIT_WINDOW_MS?: string;
  AUTH_RATE_LIMIT_MAX_FAILURES?: string;
  AUTH_RATE_LIMIT_BLOCK_MS?: string;
  AUTH_RATE_LIMIT_BURST_WARN?: string;
}): AuthRateLimitConfig {
  const read = (key: keyof AuthRateLimitConfig, raw: string | undefined): number => {
    const value = (raw ?? '').trim();
    if (value === '') return DEFAULT_AUTH_RATE_LIMIT_CONFIG[key];
    const parsed = Number(value);
    const { min, max } = AUTH_RATE_LIMIT_RANGES[key];
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
    warnRateLimitOverrideOnce(`${key}=${value}`, `${min}..${max}`);
    return DEFAULT_AUTH_RATE_LIMIT_CONFIG[key];
  };
  return {
    windowMs: read('windowMs', env.AUTH_RATE_LIMIT_WINDOW_MS),
    maxFailures: read('maxFailures', env.AUTH_RATE_LIMIT_MAX_FAILURES),
    blockMs: read('blockMs', env.AUTH_RATE_LIMIT_BLOCK_MS),
    burstWarn: read('burstWarn', env.AUTH_RATE_LIMIT_BURST_WARN),
  };
}

let rateLimitOverrideWarned = false;
function warnRateLimitOverrideOnce(got: string, range: string): void {
  if (rateLimitOverrideWarned) return;
  rateLimitOverrideWarned = true;
  console.warn(`[security] 限速参数取值无效，已回落默认值：${got}（允许范围 ${range}）`);
}

// Internal Durable Object path and storage key for cross-isolate auth failure tracking.
export const AUTH_RATE_LIMIT_PATH = '/auth-rate-limit';
export const AUTH_RATE_LIMIT_STORAGE_KEY = 'authRateLimits';
export const AUTH_RATE_LIMIT_PERSIST_EVERY_FAILURES = 20;
const SNAPSHOT_INTERVAL_MS = 5_000;
const MAX_TRACKED_KEYS = 4096;
const PRUNE_THRESHOLD = 256;

export interface AuthLimitState {
  windowStart: number;
  count: number;
  blockedUntil: number;
}

export interface AuthRateLimitVerdict {
  retryAfterSeconds: number;
}

export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

export function applyAuthFailure(
  state: AuthLimitState | undefined,
  now: number,
  config: AuthRateLimitConfig = DEFAULT_AUTH_RATE_LIMIT_CONFIG,
): AuthLimitState {
  const sameWindow = state !== undefined && now - state.windowStart < config.windowMs;
  const count = (sameWindow ? state.count : 0) + 1;
  const blockedUntil =
    count >= config.maxFailures ? now + config.blockMs : (state?.blockedUntil ?? 0);
  return { windowStart: sameWindow ? state.windowStart : now, count, blockedUntil };
}

export function isAuthLimitBlocked(state: AuthLimitState | undefined, now: number): boolean {
  return state !== undefined && state.blockedUntil > now;
}

export function authLimitRetryAfterSeconds(state: AuthLimitState, now: number): number {
  return Math.max(1, Math.ceil((state.blockedUntil - now) / 1000));
}

export function pruneAuthLimits(
  limits: Map<string, AuthLimitState>,
  now: number,
  config: AuthRateLimitConfig = DEFAULT_AUTH_RATE_LIMIT_CONFIG,
): void {
  if (limits.size <= PRUNE_THRESHOLD) return;
  for (const [key, state] of limits) {
    if (!isAuthLimitBlocked(state, now) && now - state.windowStart >= config.windowMs) {
      limits.delete(key);
    }
  }
  if (limits.size <= MAX_TRACKED_KEYS) return;
  const byAge = [...limits.entries()].sort((a, b) => a[1].windowStart - b[1].windowStart);
  for (let i = 0; i < byAge.length && limits.size > MAX_TRACKED_KEYS; i++) {
    limits.delete(byAge[i]![0]);
  }
}

interface IsolateLimitCache {
  limits: Map<string, AuthLimitState>;
  lastFailureAt: number;
  lastSnapshotAt: number;
  lastBurstWarnAt: number;
}

const cache: IsolateLimitCache = {
  limits: new Map(),
  lastFailureAt: 0,
  lastSnapshotAt: 0,
  lastBurstWarnAt: 0,
};

export function authLimitIpKey(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip');
  return `ip:${ip !== null && ip !== '' ? ip : 'unknown'}`;
}

// Rate-limit only attributed non-loopback requests so missing cf-connecting-ip headers never share a bucket.
export function authLimitKeys(request: Request): string[] {
  if (isLoopbackRequest(request)) return [];
  return request.headers.get('cf-connecting-ip') ? [authLimitIpKey(request)] : [];
}

// Synchronous isolate-cache check; refreshes the DO snapshot asynchronously only while hot.
export function checkAuthRateLimit(
  env: Bindings,
  request: Request,
  ctx?: WaitUntil,
): AuthRateLimitVerdict | null {
  const now = Date.now();
  const keys = authLimitKeys(request);
  for (const key of keys) {
    const state = cache.limits.get(key);
    if (isAuthLimitBlocked(state, now)) {
      return { retryAfterSeconds: authLimitRetryAfterSeconds(state!, now) };
    }
  }
  const hot =
    cache.lastFailureAt > 0 && now - cache.lastFailureAt < authRateLimitConfig(env).windowMs;
  if (ctx && hot && now - cache.lastSnapshotAt >= SNAPSHOT_INTERVAL_MS) {
    cache.lastSnapshotAt = now;
    ctx.waitUntil(syncWithHub(env, 'snapshot', keys, now));
  }
  return null;
}

export function noteAuthFailure(env: Bindings, request: Request, ctx?: WaitUntil): void {
  const now = Date.now();
  const keys = authLimitKeys(request);
  const config = authRateLimitConfig(env);
  cache.lastFailureAt = now;
  for (const key of keys) {
    cache.limits.set(key, applyAuthFailure(cache.limits.get(key), now, config));
  }
  pruneAuthLimits(cache.limits, now, config);
  if (ctx) ctx.waitUntil(syncWithHub(env, 'report', keys, now));
}

// Only notifies the DO when a local failure entry existed, keeping normal authenticated traffic zero-I/O.
export function noteAuthSuccess(env: Bindings, request: Request, ctx?: WaitUntil): void {
  const cleared: string[] = [];
  for (const key of authLimitKeys(request)) {
    if (cache.limits.delete(key)) cleared.push(key);
  }
  if (cleared.length > 0 && ctx) ctx.waitUntil(callHub(env, 'clear', cleared));
}

interface AuthLimitHubResult {
  blocks: Record<string, number>;
  burst: number;
}

function readBlocks(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || !('blocks' in value)) return {};
  const raw = value.blocks;
  if (typeof raw !== 'object' || raw === null) return {};
  const blocks: Record<string, number> = {};
  for (const [key, until] of Object.entries(raw)) {
    if (typeof until === 'number' && Number.isFinite(until)) blocks[key] = until;
  }
  return blocks;
}

function readBurst(value: unknown): number {
  if (typeof value !== 'object' || value === null || !('burst' in value)) return 0;
  const burst = value.burst;
  return typeof burst === 'number' && Number.isFinite(burst) ? burst : 0;
}

// Degrades silently to isolate-local tracking if the DO is unreachable.
async function callHub(
  env: Bindings,
  op: 'report' | 'snapshot' | 'clear',
  keys: string[],
): Promise<AuthLimitHubResult | null> {
  try {
    const res = await hubStub(env).fetch(`https://hub${AUTH_RATE_LIMIT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, keys }),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return { blocks: readBlocks(data), burst: readBurst(data) };
  } catch {
    return null;
  }
}

function mergeBlocks(
  blocks: Record<string, number>,
  now: number,
  config: AuthRateLimitConfig,
): void {
  for (const [key, blockedUntil] of Object.entries(blocks)) {
    if (blockedUntil <= now) continue;
    const prev = cache.limits.get(key);
    cache.limits.set(key, {
      windowStart: prev?.windowStart ?? now,
      count: prev?.count ?? config.maxFailures,
      blockedUntil: Math.max(prev?.blockedUntil ?? 0, blockedUntil),
    });
  }
  pruneAuthLimits(cache.limits, now, config);
}

function warnOnBurst(burst: number, now: number, config: AuthRateLimitConfig): void {
  if (burst < config.burstWarn) return;
  if (now - cache.lastBurstWarnAt < config.windowMs) return;
  cache.lastBurstWarnAt = now;
  console.warn('[security] credential guessing burst', {
    failuresInWindow: burst,
    windowMs: config.windowMs,
  });
}

async function syncWithHub(
  env: Bindings,
  op: 'report' | 'snapshot',
  keys: string[],
  now: number,
): Promise<void> {
  const result = await callHub(env, op, keys);
  if (result === null) return;
  const config = authRateLimitConfig(env);
  mergeBlocks(result.blocks, now, config);
  warnOnBurst(result.burst, now, config);
}
