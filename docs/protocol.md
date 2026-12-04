# Wire Protocol Specification

SyncClipboardCfServer implements the `Jeric-X/SyncClipboard` `v3.3.5` HTTP, WebDAV, History, and SignalR wire protocol.

## 1. Authentication and Transport Security

- **HTTP Basic Auth (`src/auth.ts`)**: Required on all protocol endpoints (`/`, `/api/*`, `/SyncClipboard.json`, `/file/*`, `/SyncClipboardHub/negotiate`, and `/SyncClipboardHub` when no registered `connectionToken` is supplied).
  - Scheme matching is case-insensitive (`basic`).
  - Base64 payload is decoded as UTF-8 and split on the first `:`.
  - Both username and password are verified in constant time without short-circuiting.
  - Missing or invalid credentials return `401 Unauthorized` with `WWW-Authenticate: Basic realm="SyncClipboard"`.
  - **Fail-closed**: If `USERNAME` or `PASSWORD` secrets are unset, all authenticated endpoints return `500`. If `ENFORCE_STRONG_CREDENTIALS=true` and credentials are weak (`< 8` chars or known defaults), endpoints return `500` (otherwise a single `[security]` warning is logged and `GET /api/version` adds `x-credential-warning: weak`).
  - **Rate limiting**: Exceeding `AUTH_RATE_LIMIT_MAX_FAILURES` per IP within `AUTH_RATE_LIMIT_WINDOW_MS` returns `429 Too Many Requests` with `Retry-After` and `WWW-Authenticate` before credential comparison.
- **HTTPS / HSTS (`src/index.ts`)**: Non-loopback requests with `x-forwarded-proto: http` receive `301` to `https://`. HTTPS requests include `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
- **Body size cap (`src/requestLimits.ts`)**: Write endpoints enforce `MAX_REQUEST_BODY_BYTES` (default 48 MiB, allowed 256 KiB..64 MiB) at both `Content-Length` pre-check and streaming read (`413 Payload Too Large`).

## 2. Case-Insensitive Protocol Path Normalization (`src/pathCase.ts`)

Because ASP.NET Core matches literal route segments case-insensitively while Hono is case-sensitive, `src/index.ts` normalizes protocol literal segments before routing:

| Segment Index (1-based) | Normalized Canonical Literals |
|---|---|
| 1 | `api`, `file`, `SyncClipboard.json`, `SyncClipboardHub` |
| 2 | `version`, `time`, `history`, `negotiate`, `capabilities` |
| 3 (under `/api/history`) | `statistics`, `query`, `clear` |
| 4 (under `/api/history`) | `data` |

Parameter segments (`/file/{fileName}`, `/api/history/{profileId}`, `/api/history/{type}/{hash}`) and `/ui/*` preserve their original case. Trailing slashes are tolerated via Hono `strict: false` and `normalizePath`.

## 3. Core Metadata Endpoints

- `GET /api/version` — Returns `200 text/plain` containing `env.VERSION` (unquoted string, e.g., `3.3.0-beta1`).
- `GET /api/time` — Returns `200 application/json` containing a JSON-quoted UTC ISO-8601 timestamp string.
- `GET /api/capabilities` — Returns `200 application/json`:
  ```json
  {"historySync":true,"historyTags":true,"historyTitle":true}
  ```

## 4. WebDAV Compatibility (`src/routes/webdav.ts`)

- `GET /` — Browser requests (`Accept: text/html`) redirect `302` to `/ui/` when `UI_ENABLED != "false"`; all other callers receive `200 text/plain` (`Server is running.`).
- `PROPFIND /` and `PROPFIND /file` — Return RFC 4918 `207 Multi-Status` XML listing `/` or `/file/` and staged objects in R2.
- `MKCOL /file` — Returns `200` with empty body.
- `GET /SyncClipboard.json` — Returns the current `ProfileDto` JSON:
  - Normal stored profile: returns stored JSON with `syncedAt` omitted if `null`.
  - Missing or corrupt stored profile: returns empty `TextProfile` (`type: "Text"`, `hash: SHA256("")`, `text: ""`, `hasData: false`, `dataName: null`, `size: 0`).
  - Stored literal `null`: returns empty `ProfileDto` (`type: "Text"`, `hash: ""`, `text: ""`, `hasData: false`, `dataName: null`; `size` omitted).
- `PUT /SyncClipboard.json` — Uploads/activates a `ProfileDto`:
  - Rejects `hash` containing `/` or `\` (`400`), or `transferDataHash` when `hasData` is `false` (`400`).
  - If an active (non-deleted) record matches `(dto.type, dto.hash)`, updates `lastModified`, `lastAccessed`, increments `version`, stamps `syncedAt` (`+00:00` UTC), saves current profile, and broadcasts `RemoteHistoryChanged` + `RemoteProfileChanged`.
  - Otherwise, creates or resurrects a record. `File` with `dataName` ending in `.jpg`, `.jpeg`, `.gif`, `.bmp`, or `.png` is promoted to `Image`.
  - When `hasData: true`, reads staged `file/{basename(dataName)}` from R2 (`404` if missing, `413` if actual size exceeds `MAX_REQUEST_BODY_BYTES`), verifies `transferDataHash` if declared, validates content hash (and zip entries for `Group`), persists to `history/{Type}_{hash}/`, and deletes the staged object.
  - When `hasData: false`, only `Text` is valid and its inline text hash must match `dto.hash` if non-empty (`400` otherwise).
  - Stamps `syncedAt` in UTC `+00:00` format, updates `Meta`, and broadcasts `RemoteHistoryChanged` and `RemoteProfileChanged`.
- `GET/HEAD /file/{fileName}` — Searches `HistoryRecords` by `TransferDataFile` basename ordered by `LastAccessed DESC` and streams the first existing R2 object (`404` if none; `400` if `fileName` contains `/`, `\`, or exceeds 512 UTF-8 bytes).
- `PUT /file/{fileName}` — Streams upload to R2 staging `file/{fileName}` (`400` if name contains `/`, `\`, NUL `\0`, or > 512 UTF-8 bytes; `413` if `Content-Length` exceeds limit).
- `DELETE /file` — Clears `file/` staging prefix (best-effort, returns `200`).
- `DELETE /file/{fileName}` — Deletes single staged object (`200`).

## 5. History API (`src/routes/history.ts`)

### `GET /api/history/statistics`

Returns `200 application/json`:
`{ totalCount, starredCount, deletedCount, activeCount, totalFileSizeMB }`.

### `GET /api/history/{profileId}`

`profileId` format is `{Type}-{Hash}`. Invalid format returns `400`; missing record returns `404`; found record returns `HistoryRecordDto` JSON (`200`).

### `GET /api/history/{profileId}/data`

- Invalid `profileId` or record without `transferDataFile` returns `404`.
- Record with invalid hash or missing R2 object returns `422` ProblemDetails:
  ```json
  {"status":422,"title":"History transfer data is invalid","code":"history_data_invalid","detail":"Stored transfer data is invalid and cannot be regenerated."}
  ```
- On success, streams `application/octet-stream` with `Content-Disposition` (ASCII fallback + RFC 5987 UTF-8 `filename*`) and `X-SyncClipboard-Transfer-Data-Hash` (uppercase 64-hex SHA-256) when stored.

### `POST /api/history`

- Requires `Content-Type: multipart/form-data` (other media types return `415 Unsupported Media Type`).
- Optional header `X-SyncClipboard-Transfer-Data-Hash`: must be a single 64-hex SHA-256 string (`400` if empty, duplicated, malformed, or present without a `data` part; `422` if it does not match uploaded bytes).
- Form fields (case-insensitive): `hash` (required, no `/` or `\`), `type` (required: `Text`, `File`, `Image`, `Group`), `text` (inline <= 1 MiB), `size`, `createTime`, `lastModified`, `lastAccessed`, `starred`, `pinned`, `tags`, `title`, `version`, `isDeleted`, and optional `data` file part.
- **`tags` form field**: Must appear at most once as a JSON string array (`400` `'Provide a single JSON array field.'` on duplicate fields). Normalized via NFC, trimmed, deduplicated, sorted lexicographically; max 32 tags, each 1..64 code points, no line breaks or control chars.
- **`title` form field**: Optional string; normalized via NFC, trimmed; max 256 code points, no line breaks or control chars (`400` on violation).
- Existing record behavior: restores soft-deleted records (validating uploaded `data` or existing R2 data), applies updates if `restoring || shouldUpdate(...)`, or backfills missing `tags`/`title` when `null`. Broadcasts `RemoteHistoryChanged` on mutation and returns `200` `HistoryRecordDto` JSON.

### `POST /api/history/query`

- Accepts `multipart/form-data` and `application/x-www-form-urlencoded`.
- Returns up to `50` (`PAGE_SIZE`) `HistoryRecordDto` items ordered by `CreateTime DESC, ID DESC` (or `LastAccessed DESC, ID DESC` when `SortByLastAccessed=true`).
- Filter fields: `Page` (int32, clamped `< 1` -> `1`), `Before`, `After`, `ModifiedAfter` (unparsable dates are logged and ignored; `After >= Before` -> `400`), `Types` (bitmask integer or comma-separated `Text,File,Image,Group,FileAndGroup,All`), `SearchText`, `SearchTitles` (bool), `Starred` (bool), `SortByLastAccessed` (bool), `Tags` (single JSON string array field, max 80 entries), `OnlyUntagged` (bool; cannot be combined with non-empty `Tags` -> `400`).

### `PATCH /api/history/{type}/{hash}`

- Accepts JSON `HistoryRecordUpdateDto` (`tags`, `title`, `starred`, `pinned`, `isDelete`, `version`, `lastModified`, `lastAccessed`).
- Conflict resolution (`shouldUpdate`):
  - If `|newLastModified - oldLastModified| <= 5 minutes` (`HISTORY_UPDATE_THRESHOLD_MS`): accepts when `newVersion >= oldVersion`.
  - Otherwise: accepts when `newLastModified >= oldLastModified`.
- Optimistic locking via `UPDATE ... WHERE ID=? AND Version=?`.
- **Success (`200`)**: Updates record, broadcasts `RemoteHistoryChanged`, and returns `HistoryRecordUpdateDto` JSON of the updated server entity.
- **Conflict (`409`) and metadata backfill**: Returns `409` with `HistoryRecordUpdateDto` JSON of the server entity. If the server record currently has `tags === null` or `title === null` and the rejected request includes non-empty `tags` or `title`, the server backfills the missing metadata via `updateEntityIfVersion` and broadcasts `RemoteHistoryChanged` while still returning `409`.

### `DELETE /api/history/clear`

Deletes all `HistoryRecords` rows in D1 and batch-deletes their R2 working directories. Returns `200 {"deleted": <count>}`.

## 6. JSON Serialization and `WhenWritingNull` Asymmetry (`src/serialization.ts`)

| DTO | Always Emitted (including `null`) | Omitted When `null` / `undefined` |
|---|---|---|
| `HistoryRecordDto` (`GET`, `POST`, `query`, SignalR `RemoteHistoryChanged`) | `tags`, `title`, `hash`, `text`, `type` (string), `createTime`, `lastModified`, `lastAccessed`, `starred`, `pinned`, `size`, `hasData`, `version`, `isDeleted` | *(none)* |
| `HistoryRecordUpdateDto` (`PATCH` `200` and `409` responses) | `starred`, `pinned`, `isDelete`, `version`, `lastModified`, `lastAccessed` | `tags`, `title` |
| `ProfileDto` (`GET /SyncClipboard.json`, SignalR `RemoteProfileChanged`) | `type` (string), `hash`, `text`, `hasData`, `dataName` | `transferDataHash`, `size`, `syncedAt` |

## 7. SignalR Hub (`/SyncClipboardHub`)

- `POST /SyncClipboardHub/negotiate` — Basic Auth runs before HTTP method check (unauthenticated non-POST returns `401`, authenticated non-POST returns `405`). Parses `negotiateVersion` (default `0`, clamped to max `1`; negative or invalid values return HTTP `200` with `{"error":"..."}` matching ASP.NET Core). Issues a random 32-hex `connectionToken` registered in the DO (10-minute TTL) and returns `availableTransports`: `WebSockets` (`Text`, `Binary`), `ServerSentEvents` (`Text`), `LongPolling` (`Text`, `Binary`).
- `/SyncClipboardHub` — Authenticated via `?id=<connectionToken>` or HTTP Basic Auth. Speaks SignalR JSON protocol with `\x1e` record separator. Server broadcasts `RemoteProfileChanged` (`[ProfileDto]`) and `RemoteHistoryChanged` (`[HistoryRecordDto]`).

## 8. Profile Hashing (`src/hash.ts`)

- **Text**: `SHA256_UPPER_HEX(UTF8(text))`.
- **File / Image**: `contentHash = SHA256_UPPER_HEX(bytes)`, `hash = SHA256_UPPER_HEX(UTF8("{fileName}|{contentHash}"))`.
- **Group (zip)**: Entries (explicit dirs + implicit parent dirs + files) are sorted by UTF-8 byte order of normalized entry name (`//` collapsed to `/`). Each directory emits `D|{name}\0` and each file emits `F|{name}|{length}|{contentHashUpper}\0`; final hash is `SHA256_UPPER_HEX` of the concatenated bytes. Zip validation rejects entries with leading `/`, `\`, NUL, Windows drive roots (`^[A-Za-z]:[\\/]`), or `.`/`..` segments, and enforces decompression caps (`64 MiB` total, `24 MiB`/entry, `1000` entries, `100:1` ratio above `8 MiB`, dynamic budget `ISOLATE_TRANSFER_BUDGET_BYTES = 96 MiB`).
