export interface Bindings {
  DB: D1Database;
  R2: R2Bucket;
  HUB: DurableObjectNamespace;
  // Static assets binding; /ui and /ui/* hit the Worker first so UI_ENABLED can gate access.
  ASSETS: Fetcher;
  VERSION: string;
  MAX_SAVED_HISTORY_COUNT: string;
  HISTORY_RETENTION_MINUTES: string;
  USERNAME: string;
  PASSWORD: string;
  // When 'true', weak/default credentials fail closed with 500 instead of warning only.
  ENFORCE_STRONG_CREDENTIALS?: string;
  // Only explicit 'false' disables the Web UI.
  UI_ENABLED?: string;
  MAX_REQUEST_BODY_BYTES?: string;
  AUTH_RATE_LIMIT_WINDOW_MS?: string;
  AUTH_RATE_LIMIT_MAX_FAILURES?: string;
  AUTH_RATE_LIMIT_BLOCK_MS?: string;
  AUTH_RATE_LIMIT_BURST_WARN?: string;
}
