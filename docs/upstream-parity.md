# Upstream Parity Matrix

Target upstream baseline: `Jeric-X/SyncClipboard` **`v3.3.5`** (`Server.Core`, `Server`, `Shared`).

## Feature and Issue Parity

| Area / Issue | Upstream (`SyncClipboard v3.3.5`) | SyncClipboardCfServer | Status |
|---|---|---|---|
| `#578` History tags | 3-state `Tags` (`null` / `[]` / `string[]`), NFC/trim/dedup/sort, max 32 tags, max 64 chars, `Tags` & `OnlyUntagged` query filters, duplicate form field 400, 409 backfill | `src/historyTags.ts`, `src/db.ts`, `src/routes/history.ts`, `Tags=''` sentinel + `migration_legacy_tags_v1` | Parity |
| `#619` History title | Nullable `Title`, NFC/trim, max 256 chars, no line breaks/control chars, `SearchTitles` filter, 409 backfill, `WhenWritingNull` on update DTO | `src/historyTitles.ts`, `schema.sql` `Title TEXT DEFAULT NULL`, `src/db.ts`, `src/serialization.ts` | Parity |
| `#477` `syncedAt` | `ProfileDto.SyncedAt` stamped in UTC `+00:00` on `PUT /SyncClipboard.json`, omitted when null | `src/profileWrite.ts`, `src/routes/webdav.ts`, `src/serialization.ts` | Parity |
| `#488` `GroupProfile` path validation | Rejects zip traversal / invalid entry paths | `src/hash.ts` `assertSafeEntryName`: rejects leading `/`, `\`, NUL, `^[A-Za-z]:[\\/]`, `.`/`..` segments across all platforms | Parity (stricter cross-platform) |
| `#413` Transfer data integrity | `X-SyncClipboard-Transfer-Data-Hash` header & `ProfileDto.TransferDataHash`, `422` ProblemDetails (`history_data_invalid`) | `src/routes/history.ts`, `src/profileWrite.ts`, `src/profileHistory.ts` | Parity |
| `GET /api/capabilities` | Reports `{ historySync, historyTags, historyTitle }` | `src/index.ts` returns `{ "historySync": true, "historyTags": true, "historyTitle": true }` | Parity |
| WebDAV (`/SyncClipboard.json`, `/file/*`) | `GET/PUT /SyncClipboard.json`, `GET/HEAD/PUT/DELETE /file/*`, `PROPFIND`, `MKCOL` | `src/routes/webdav.ts`, `src/profileWrite.ts`, `src/storage.ts` | Parity (see adaptations) |
| History API (`/api/history*`) | `GET`, `POST`, `PATCH`, `POST /query`, `GET /statistics`, `GET /{id}/data`, `DELETE /clear` | `src/routes/history.ts`, `src/historyOps.ts`, `src/db.ts` | Parity (see adaptations) |
| Case-insensitive routes | ASP.NET Core `OrdinalIgnoreCase` literal routing | `src/pathCase.ts` normalizes literal positions 1..4 while preserving parameter case | Parity |
| SignalR `/SyncClipboardHub` | Negotiate v0/v1, WebSockets, SSE, LongPolling, `RemoteProfileChanged`, `RemoteHistoryChanged` | `src/hub.ts`, `src/durable/SyncClipboardHub.ts` (WS Hibernation API) | Parity |
| Cleanup (`HistoryCleaner`) | Retention expiration, max-count trim (protecting starred/pinned/tagged/titled), 30-day hard delete, orphan sweep | `src/cleanup.ts` via Cron `7,27,47 * * * *` with `protectTagged`/`protectTitled` (default `true`) | Parity (budgeted for CF Free) |

## Intentional Cloudflare Workers Adaptations

These differences are deliberate engineering choices for serverless security, D1/R2/isolate limits, or Web UI functionality:

1. **Fail-closed authentication**: Upstream defaults to `admin`/`admin` if credentials are not configured. SyncClipboardCfServer returns `500` when `USERNAME` or `PASSWORD` secrets are unset, warns on weak credentials (`< 8` chars or documented defaults), supports `ENFORCE_STRONG_CREDENTIALS=true` for hard failure, and adds IP-based `429` failure rate limiting in `SyncClipboardHub`.
2. **Request body and decompression caps**: Upstream allows unbounded Kestrel bodies (`int.MaxValue`). Workers isolates have a shared 128 MiB memory limit, so write endpoints enforce `MAX_REQUEST_BODY_BYTES` (default 48 MiB, configurable 256 KiB..64 MiB), `ISOLATE_TRANSFER_BUDGET_BYTES = 96 MiB`, inline `POST /api/history` text <= 1 MiB (D1 2 MB row limit), and `GroupProfile` zip caps (64 MiB total, 24 MiB/entry, 1000 entries, 100:1 ratio > 8 MiB).
3. **`Tags=''` 3-state sentinel in D1**: Upstream uses a nullable `Tags` column. D1 stores `Tags TEXT NOT NULL DEFAULT ''` where `''` maps to `null` (unknown), `'[]'` maps to `[]` (explicitly untagged), and `'["..."]'` maps to a tag array. Wire JSON is identical to upstream.
4. **D1 bind-parameter and `LIKE` guards**: Because D1 caps SQL queries at 100 bind parameters and 50-byte `LIKE` patterns, `POST /api/history/query` caps `Tags` filters at `MAX_QUERY_TAG_FILTERS = 80` and executes text/title search with `instr(lower(...), ?)` instead of `LIKE`.
5. **Soft delete preserves R2 blobs**: Upstream deletes transfer data immediately when `IsDeleted` becomes `true`. SyncClipboardCfServer retains R2 objects while soft-deleted so items can be restored from the Web UI trash, removing R2 blobs on 30-day hard delete, explicit purge, or clear-all.
6. **`PROPFIND` returns `207 Multi-Status` XML**: Upstream returns empty `200 OK`. Returning RFC 4918 `207` XML satisfies both the official client's `2xx` check and XML directory parsing when `PreciseDelete=true`.
7. **Duplicate zip entries and cross-platform path rejection**: On duplicate zip entry names, upstream throws `IOException` (`500`) via `FileMode.CreateNew`; SyncClipboardCfServer keeps the first entry. For `C:/...` and NUL bytes, SyncClipboardCfServer rejects them uniformly with `422`/`400` rather than relying on host OS filesystem behavior.
8. **Query date parsing**: Unparsable `Before`, `After`, or `ModifiedAfter` form values in `POST /api/history/query` are logged with `[HISTORY QUERY]` and ignored rather than returning `400`, preventing a single malformed timestamp from breaking incremental sync loops.
9. **Transfer data hash on legacy rows**: `GET /api/history/{profileId}/data` omits `X-SyncClipboard-Transfer-Data-Hash` for pre-migration records whose `TransferDataHash` column is `''` instead of reading the entire R2 object into Worker memory to lazily recompute SHA-256.
