# AGENTS.md

Concise engineering contract for maintainers and automated agents working on `SyncClipboardCfServer`.

## Toolchain and Verification

- **Runtime**: Node.js 22+ (`@types/node` 22, Wrangler v4, Vitest v2).
- **Static checks**: Run `npm run check` (`tsc --noEmit && tsc --noEmit -p web && eslint test/manual`) and `bash -n tools/ci/*.sh` after any code or CI script change.
- **Integration test suite**: Tests run against a live local Worker backed by Miniflare D1/R2/DO.
  ```bash
  npx wrangler d1 execute DB --local --file=./schema.sql
  npx wrangler dev --local --test-scheduled --port 8787 --ip 127.0.0.1
  # In another shell:
  npx vitest run --no-file-parallelism
  ```
  Always pass `--no-file-parallelism` (`npm test` sets this) because test files share one local D1/R2/DO state.
- **Docs invariant check**: `npx vitest run test/docs.test.ts` runs standalone without `wrangler dev` and guards config parity and D1 migration parity.

## D1 Schema and Migration Parity

- `schema.sql` (`CREATE TABLE IF NOT EXISTS`) does not add columns to existing production databases. Every new column on `HistoryRecords` MUST have a matching entry in `tools/migrate-d1.mjs` (`MIGRATIONS`).
- The `ALTER TABLE <Table> ADD COLUMN <def>` DDL in `tools/migrate-d1.mjs` must match the exact column definition in `schema.sql` character-for-character (enforced by `test/docs.test.ts`).
- Any `NOT NULL` column added via `ALTER TABLE` must include a `DEFAULT` clause (SQLite rejects `ADD COLUMN ... NOT NULL` without `DEFAULT`).
- In `.github/workflows/deploy.yml`, `Apply D1 schema (idempotent)` and `Migrate D1 (idempotent)` must target binding `DB` (`npx wrangler d1 execute DB --remote`) and run strictly before `Deploy Worker`.

## Single-Source Configuration Rules

- Adding, removing, or renaming a runtime switch requires updating all four locations in lockstep (enforced by `test/docs.test.ts`):
  1. `.dev.vars.example`
  2. `.github/workflows/deploy.yml` (`Resolve deploy switches` + `Deploy Worker` `vars:`) and `tools/ci/resolve-switches.sh`
  3. `wrangler.toml` `[vars]` (when a default lives in config)
  4. `README.md` configuration table
- **README table guard**: `test/docs.test.ts` extracts every row matching ``| `ALL_CAPS` |`` from `README.md` and asserts exact set equality with `deploy.yml` `vars:` plus `D1_DATABASE_ID` and `D1_BOOTSTRAP`. Never place other `ALL_CAPS` backticked names (such as secrets) in the first column of any table in `README.md`.
- `VERSION` in `wrangler.toml` tracks the upstream SyncClipboard `Directory.Build.props` version string (`3.3.0-beta1`), not `package.json`. Do not auto-sync it with `package.json`.

## Cloudflare Workers and Protocol Invariants

- **Worker entrypoint exports (`src/index.ts`)**: Export only `default` (`ExportedHandler`) and Durable Object classes (`SyncClipboardHub`). Re-exporting constants from `src/index.ts` breaks the Workers runtime module loader.
- **Request body draining**: Always call `drainRequestBody(request)` before returning early responses (`301`, `401`, `403`, `413`, `415`, `429`, `500`) on requests that may carry a body; returning before consuming the stream causes workerd to fail subsequent requests on the isolate with `503`.
- **Protocol path normalization (`src/pathCase.ts`)**: ASP.NET Core matches literal route segments case-insensitively while Hono is case-sensitive. When adding a new protocol endpoint with new literal path segments, register them in `src/pathCase.ts` (verified by `test/protocol.test.ts`). Never normalize parameter segments (`{fileName}`, `{profileId}`) or `/ui/*`.
- **D1 query limits**: Keep bound parameters well below D1's 100-parameter limit (query tag filters are capped at 80) and avoid `LIKE` patterns exceeding 50 bytes (history search uses `instr(lower(...), ?)`).
- **WebSocket Hibernation**: `SyncClipboardHub` must use `state.acceptWebSocket` and class handler methods (`webSocketMessage`, `webSocketClose`, `webSocketError`). Do not mix standard `server.accept()` / `addEventListener`, which disables hibernation and incurs continuous duration billing.

## Frontend and Asset Boundaries

- `web/` is the TypeScript SPA built into `public/ui/` by `node web/build.mjs` (configured under `[build]` in `wrangler.toml`). Do not break `/ui/` static asset serving or `/ui/api/*` contracts when modifying backend routes.
- Never add `public/index.html`. Root `/` is reserved for WebDAV `PROPFIND` and browser-only `302` redirect to `/ui/`.
- Keep `wrangler.toml` `[assets] run_worker_first = ["/ui", "/ui/*"]` in sync with `src/index.ts` so `UI_ENABLED=false` intercepts static assets before edge serving.
