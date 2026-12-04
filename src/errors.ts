import type { Context } from 'hono';

const QUOTA_PATTERN = /(exceeded D1|D1'?s free tier|free tier daily row|daily row (read|written|write) limit)/i;

export function isD1QuotaError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    const message = (cur as { message?: unknown }).message;
    if (typeof message === 'string' && QUOTA_PATTERN.test(message)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

// D1 free-tier daily row limits reset at midnight UTC.
export function secondsUntilUtcMidnight(now = Date.now()): number {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
}

export function quotaExceededResponse(now = Date.now()): Response {
  return Response.json(
    {
      error: 'd1_quota_exceeded',
      detail: '今天的 Cloudflare D1 免费读取额度已用完，服务暂时读不了数据；UTC 0 点（北京时间早上 8 点）自动恢复。',
    },
    { status: 503, headers: { 'retry-after': String(secondsUntilUtcMidnight(now)), 'cache-control': 'no-store' } },
  );
}

export function handleAppError(err: unknown, c: Context): Response {
  if (isD1QuotaError(err)) {
    console.warn('[quota] D1 daily row limit exceeded:', c.req.method, new URL(c.req.url).pathname);
    return quotaExceededResponse();
  }
  console.error('[error]', c.req.method, new URL(c.req.url).pathname, err instanceof Error ? err.message : String(err));
  return c.text('Internal Server Error', 500);
}
