# Web UI Backend Specification

The optional Web UI is a TypeScript SPA in `web/` built to `public/ui/` by `node web/build.mjs` and served under `/ui/`. Its backend API lives under `/ui/api/*` (`src/ui/`) so protocol routes (`/api/*`) remain strictly separated.

## `UI_ENABLED` Switch (`src/uiEnabled.ts`)

- **Default**: `true` (any value other than case-insensitive `"false"` enables the UI).
- **Asset interception**: `wrangler.toml` sets `[assets] run_worker_first = ["/ui", "/ui/*"]` so requests hit the Worker before Cloudflare serves static assets.
- **When `UI_ENABLED=false`**:
  - `/ui` and `/ui/*` static asset requests return `404 text/plain` (`Not Found`).
  - `/ui/api` and `/ui/api/*` requests return `404 application/json` (`{"error":"not_found"}`).
  - `GET /` stops redirecting browser `text/html` requests to `/ui/` and returns `200 Server is running.`.
  - Protocol routes (`/api/*`, `/SyncClipboard.json`, `/file/*`, `/SyncClipboardHub`) are unaffected.

## Session Cookie and Authentication (`src/ui/session.ts`, `src/ui/guard.ts`)

Protected `/ui/api/*` endpoints accept either a signed session cookie (`sb_ui_session`) or HTTP Basic Auth. Unauthorized responses return `401 {"error":"unauthorized"}` **without** `WWW-Authenticate` so browsers do not pop up a native credential dialog. Unconfigured server credentials (`USERNAME`/`PASSWORD` unset) fail closed with `500 {"error":"server_not_configured",...}`.

Session cookie design:

- **Token format**: `<base64url(JSON payload)>.<base64url(HMAC-SHA256)>` (unpadded).
- **Key derivation**: HKDF-SHA256 from `env.PASSWORD` with salt `syncclipboard-cf-server` and info `ui-session-cookie-v1`. The derived key is cached by password value, so rotating `PASSWORD` immediately invalidates all existing sessions.
- **Payload**: `{"u": "<username>", "exp": <epochMs>}` with a 24-hour TTL (`SESSION_TTL_MS = 86400000`).
- **Verification**: Constant-time `crypto.subtle.verify` runs before JSON parsing. The payload's `u` must match `env.USERNAME` (rotating `USERNAME` also invalidates sessions).
- **Cookie attributes**: `Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`, plus `Secure` whenever the request arrives over HTTPS (URL scheme `https:`, `X-Forwarded-Proto: https`, or `CF-Visitor` scheme `https`).

## CSRF, Caching, and Rate Limiting (`src/index.ts`, `src/ui/routes.ts`)

- **CSRF / Origin defense**: For state-changing methods (`POST`, `PATCH`, `PUT`, `DELETE`) on `/ui/api/*`, requests with a mismatched `Origin` host or `Sec-Fetch-Site: cross-site` are rejected with `403 {"error":"cross_origin_rejected"}`.
- **Login rate limiting**: `POST /ui/api/login` (and `/ui/api/*` requests carrying an `Authorization` header) share the IP-based auth failure rate limiter (`429`). Failure counts reset only on successful login (`200` from `/ui/api/login`), preventing attackers from resetting counters via public endpoints.
- **Caching**: All `/ui/api/*` responses default to `Cache-Control: no-store` unless the handler sets its own header (e.g., `/ui/api/history/:type/:hash/data` sets `private, max-age=60`).

## Backend Endpoints (`/ui/api/*`)

### Public Endpoints (`src/ui/routes.ts`)

| Method & Path | Purpose |
|---|---|
| `POST /ui/api/login` | Validates `{ username, password }` JSON and sets `sb_ui_session` cookie (`200`, `400`, `401`, `413`, `429`, `500`). |
| `POST /ui/api/logout` | Clears `sb_ui_session` cookie (`Max-Age=0`). |
| `GET /ui/api/session` | Probes auth state; returns `200 { authenticated, username, version }` (never `401`). |

### History Data (`src/ui/routes/history-data.ts`)

| Method & Path | Purpose |
|---|---|
| `GET /ui/api/history` | Filtered, paginated history list for the SPA (supports folder, search, type, starred, trash, tag filters). |
| `GET /ui/api/history/:type/:hash` | Single history record details (including `folderId` and metadata). |
| `GET /ui/api/history/:type/:hash/data` | Streams R2 transfer data with HTTP `Range` support (`206` / `416`) and `private, max-age=60`. |

### History Mutations (`src/ui/routes/history-mutations.ts`)

| Method & Path | Purpose |
|---|---|
| `POST /ui/api/history` | Creates a new text record from the Web UI and updates current clipboard/history. |
| `POST /ui/api/upload` | Uploads a file/image/group from the Web UI into R2 and D1. |
| `PATCH /ui/api/history/:type/:hash` | Updates record flags/metadata (`starred`, `pinned`, `isDelete`, `tags`, `title`, `folderId`) via `applyHistoryUpdate`. |
| `POST /ui/api/history/batch-update` | Batch updates up to 100 records with a single consolidated `broadcastMany` call. |
| `POST /ui/api/history/batch-purge` | Permanently deletes soft-deleted records from D1 and batch-deletes their R2 directories. |
| `POST /ui/api/history/clear` | Clears all history (`scope=all`) or empties trash (`scope=trash`) via `clearAllHistory` / `purgeTrash`. |
| `POST /ui/api/history/batch-meta` | Batch fetches metadata for selected `(type, hash)` pairs. |

### Folders (`src/ui/routes/folders.ts`)

| Method & Path | Purpose |
|---|---|
| `POST /ui/api/folders` | Creates a folder (max 50 folders, max 30 characters, unique name). |
| `PATCH /ui/api/folders/:id` | Renames or reorders a folder. |
| `DELETE /ui/api/folders/:id` | Deletes a folder and resets its records' `FolderId` to `0`. |
| `POST /ui/api/history/batch-folder` | Assigns a batch of records to a folder (chunked by 40 to stay within D1 parameter limits). |

### Info and Realtime (`src/ui/routes/info.ts`)

| Method & Path | Purpose |
|---|---|
| `POST /ui/api/hub-ticket` | Issues a SignalR `connectionToken` so the SPA can open a WebSocket to `/SyncClipboardHub` without exposing Basic credentials to JS. |
| `GET /ui/api/statistics` | Returns record counts and total R2 history size. |
| `GET /ui/api/info` | Returns server version, available SignalR transports, cleanup status, and active retention settings. |
| `GET /ui/api/activity` | Returns aggregated clipboard activity metrics. |
| `GET /ui/api/overview` | Consolidated dashboard payload (statistics, folders, cleanup status, retention settings) minimizing D1 subrequests. |
| `GET /ui/api/poll` | Lightweight change-detection polling fallback for the SPA. |

### Maintenance (`src/ui/maintenance.ts`)

| Method & Path | Purpose |
|---|---|
| `GET /ui/api/integrity` | Diffs active D1 records against R2 `history/` object keys to detect missing blobs or orphan directories. |
| `PUT /ui/api/settings` | Updates or clears runtime `Meta` overrides (`settings:retentionMinutes`, `settings:maxSavedHistoryCount`). |
