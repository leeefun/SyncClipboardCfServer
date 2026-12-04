# Architecture and Storage Design

## Component Topology

```
SyncClipboard Client / Browser
  |
  +--> Cloudflare Worker (src/index.ts, Hono strict:false)
        |-- /api/*, /SyncClipboard.json, /file/*  --> D1 (DB) + R2 (R2) + DO broadcast
        |-- /SyncClipboardHub(/negotiate)         --> Durable Object (SyncClipboardHub)
        |-- /ui/api/*                             --> Cookie/Basic guard + D1/R2/DO
        |-- /ui/*                                 --> Workers Static Assets (ASSETS)
        |-- Cron (7,27,47 * * * *)                --> runCleanup (D1 + R2 + DO)
```

All HTTP traffic passes through `src/index.ts`, which normalizes protocol literal path casing (`src/pathCase.ts`), enforces `UI_ENABLED` before asset/API dispatch, redirects non-loopback plain HTTP to HTTPS with HSTS, enforces `Content-Length` pre-checks (`MAX_REQUEST_BODY_BYTES`), applies CSRF/origin checks on `/ui/api/*` mutations, and runs Basic Auth on protocol routes.

## D1 Database Schema (`schema.sql`)

### `HistoryRecords`

Stores clipboard history records keyed logically by `(UserId, Type, Hash)` (single-user constant `UserId = 'default_user'`).

Key columns and storage conventions:

- **`Tags` (`TEXT NOT NULL DEFAULT ''`) — 3-state sentinel**:
  - `''` (empty string) represents `null` ("tags unknown / not provided by an older client").
  - `'[]'` represents an explicit empty tag array (`[]`, "known to be untagged").
  - `'["a","b"]'` represents a normalized, deduplicated, sorted JSON string array (max 32 tags, max 64 code points each, NFC normalized).
  - `tools/migrate-d1.mjs` includes a one-time idempotent data migration (`migration_legacy_tags_v1` in `Meta`) that converts pre-tag legacy `'[]'` rows to `''` so older records remain eligible for `#578` tag backfill.
- **`Title` (`TEXT DEFAULT NULL`)**: Nullable UTF-8 title (max 256 code points, NFC normalized, no line breaks or control characters).
- **`TransferDataFile` / `TransferDataHash`**: Filename and uppercase 64-hex SHA-256 of the persisted transfer blob in R2.
- **`FolderId` (`INTEGER NOT NULL DEFAULT 0`)**: UI folder assignment (`0` = unfiled).
- **`Version`, `CreateTime`, `LastAccessed`, `LastModified`**: Epoch milliseconds (`INTEGER`) and optimistic-locking `Version`.

Indexes:

- `ux_h_user_type_hash(UserId, Type, Hash)` — unique constraint preventing duplicate records under concurrent writes.
- `idx_h_user_type_lhash(UserId, LOWER(Hash), Type)` — case-insensitive hash lookup (`getByTypeAndHash`).
- `idx_h_user_list(UserId, IsDeleted, Pinned, CreateTime)` — default Web UI listing order.
- `idx_h_user_create`, `idx_h_user_access`, `idx_h_user_modify` — range and sort queries.
- `idx_h_user_stared_create`, `idx_h_user_stared_type_create` — starred filters.

### `Meta`

Key-value table (`Key TEXT PRIMARY KEY, Value TEXT NOT NULL`) used for:

- Current clipboard profile JSON (`current_profile`).
- Cleanup observability (`cleanup:lastRunAt`, `cleanup:lastCompletedAt`, `cleanup:lastError`) and per-phase cursors (`cleanup:cursor:retention`, `cleanup:cursor:trim`, `cleanup:cursor:hardDelete`, `cleanup:cursor:orphans`).
- Runtime retention overrides (`settings:retentionMinutes`, `settings:maxSavedHistoryCount`) editable via `PUT /ui/api/settings`. Deleting a key falls back to env/defaults (writing `0` explicitly disables that phase).
- One-time migration markers (`migration_legacy_tags_v1`).

### `Folders`

UI-only organization table (`Id`, `UserId`, `Name`, `SortOrder`, `CreateTime`) with unique index `ux_folders_user_name(UserId, Name)`. Limits: `FOLDERS_MAX = 50`, `FOLDER_NAME_MAX_CHARS = 30`.

## D1 Quota, Parameter, and Search Constraints

- **Daily Free-Plan Quotas**: Cloudflare D1 Free tier allows 5,000,000 row reads/day and 100,000 row writes/day, resetting at UTC midnight. `src/errors.ts` catches D1 quota errors across the error cause chain and returns `503 Service Unavailable` with `{"error":"d1_quota_exceeded",...}`, `Cache-Control: no-store`, and `Retry-After` set to seconds until next UTC 00:00.
- **Bind-Parameter Limit (100 params)**: D1 enforces a maximum of 100 SQL bind parameters per prepared statement. `POST /api/history/query` caps `Tags` filters at `MAX_QUERY_TAG_FILTERS = 80` so the combined query (user, tags, types, dates, search, limit, offset) stays under 100. Folder batch updates chunk IDs by `FOLDER_SET_CHUNK = 40`.
- **Search and `LIKE` 50-Byte Limit**: Cloudflare D1 rejects `LIKE` patterns longer than 50 bytes (`MAX_LIKE_PATTERN_BYTES = 50`, `MAX_SEARCH_BYTES = 48` in `src/serialization.ts`). `HistoryDb.queryList` avoids `LIKE` altogether and uses `instr(lower(Text), ?)` (and `instr(lower(Title), ?)` when `SearchTitles=true`) with ASCII case-folding (`toAsciiLower`) and NFC normalization for title queries.
- **Row Size Limit (2 MB)**: D1 caps single rows at 2 MB. `POST /api/history` rejects inline `text` exceeding 1 MiB (`1048576` bytes); larger text payloads are stored as R2 transfer data.

## R2 Blob Lifecycle (`src/storage.ts`)

- **Key layout**:
  - Staging area (WebDAV `PUT /file/{name}`): `file/{dataName}`
  - Persistent history data: `history/{Type}_{hash}/{fileName}`
- **Filename cap**: `MAX_FILE_NAME_BYTES = 512` (UTF-8) prevents hitting R2's 1024-byte object key limit.
- **Write ordering**: Uploads write the R2 object first, then insert/update D1. `PUT /SyncClipboard.json` moves staged blobs from `file/` to `history/` and deletes the temp object after persistence.
- **Soft delete vs. hard delete**: Soft-deleting a record (`IsDeleted = 1`) keeps its R2 working directory intact so users can restore items from the Web UI trash. R2 blobs are deleted only on hard delete (30-day Cron expiry, `batch-purge`, `purgeTrash`, or `clearAll`).
- **Safe deletion ordering**: `clearAllHistory` and `purgeTrash` (`src/historyOps.ts`) delete D1 rows first (`DELETE ... RETURNING Type, Hash`), then batch-delete only those exact working directories in R2 (`R2_DELETE_BATCH = 1000`). This avoids wiping concurrently uploaded records; any R2 failure is logged and swept later by orphan cleanup.
- **Orphan grace period**: `listHistoryObjectsByDir` skips objects uploaded within `ORPHAN_GRACE_MS` (10 minutes) so in-flight uploads (R2 put completed, D1 insert pending) are never mistakenly deleted as orphans.

## Durable Object `SyncClipboardHub` (`src/durable/SyncClipboardHub.ts`)

A single named Durable Object instance (`idFromName('hub')`) serves two roles:

1. **SignalR-Compatible Realtime Hub**:
   - **WebSockets** (preferred): Uses the Workers WebSocket Hibernation API (`state.acceptWebSocket` + `webSocketMessage` / `webSocketClose` / `webSocketError`) so idle connections hibernate without incurring continuous DO duration billing.
   - **Server-Sent Events (SSE)** and **Long Polling** (`POLL_TIMEOUT_MS = 25s`): Fallback transports for proxies that strip WebSocket upgrades. Note that active SSE/LP connections cannot hibernate while open.
   - **Lifecycle**: 15s keepalive ping, 60s idle timeout, 10-minute `connectionToken` TTL, and batch broadcast endpoint (`/broadcast`) via `broadcastMany` (1 DO subrequest per batch instead of 1 per record).
2. **Authoritative Auth Failure Rate Limiter (`/auth-rate-limit`)**:
   - Worker isolates keep an O(1) in-memory cache (`src/rateLimit.ts`) so valid authenticated requests incur zero DO or D1 I/O.
   - Failures are keyed by `ip:<cf-connecting-ip>` (loopback and missing-header requests are exempt) and asynchronously reported via `ctx.waitUntil`.
   - DO persists state under `authRateLimits` immediately on block/clear and throttles pure failure-count writes (every 20 failures or >= 15s) to survive hibernation without excessive storage writes.
   - Global failure bursts above `AUTH_RATE_LIMIT_BURST_WARN` emit a `[security]` warning log without blocking legitimate IPs.

## Cron Cleanup (`src/cleanup.ts`)

Scheduled at `7,27,47 * * * *` (every 20 minutes). Each invocation executes four isolated phases in dependency order and never throws uncaught errors:

1. **`retention`**: Soft-deletes unprotected active records whose `LastModified` and `LastAccessed` are older than `HISTORY_RETENTION_MINUTES` (skipped when `0`).
2. **`trim`**: Soft-deletes the oldest unprotected active records above `MAX_SAVED_HISTORY_COUNT` (skipped when `0`).
3. **`hardDelete`**: Permanently deletes soft-deleted records with `LastModified` older than 30 days (`DELETED_RETENTION_DAYS = 30`) and batch-deletes their R2 directories.
4. **`orphans`**: Lists `history/` in R2 (respecting the 10-minute grace window), diffs against active/soft-deleted working directories in D1, and batch-deletes unreferenced keys.

**Auto-delete protection**: `retention` and `trim` never soft-delete records that are starred (`Stared != 0`), pinned (`Pinned != 0`), filed in a folder (`FolderId != 0`), or protected by `protectTagged` (default `true`, env `PROTECT_TAGGED_RECORDS`) and `protectTitled` (default `true`, env `PROTECT_TITLED_RECORDS`).

**Resource budgets (Cloudflare Free plan safe)**:

- **Subrequests**: `SUBREQUEST_BUDGET = 800` (20% headroom below the 1,000/Cron Free limit), with per-phase reserves (`retention: 16`, `trim: 16`, `hardDelete: 16`, `orphans: 24`, plus `1` for round-end `Meta` write) so an earlier phase cannot starve later phases.
- **CPU / Row-byte cap**: `SOFT_DELETE_ROW_BYTES_PER_ROUND = 256 KiB` per soft-delete phase (pre-scanned via `length(Text)`) keeps JSON deserialization and broadcast construction within the 10 ms average CPU budget.
- **Batch caps**: `500` rows/batch for soft delete, `1000` rows/batch for hard delete, max `20` batches/phase. Unfinished work resumes on the next Cron tick using `Meta` cursors.
