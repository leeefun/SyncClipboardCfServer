# SyncClipboardCfServer

> English | [中文](README.md)

Cloudflare Workers TypeScript implementation of the [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) official server, wire-compatible with SyncClipboard `v3.3.5` clients.

## Overview

SyncClipboardCfServer replaces the ASP.NET Core server with a serverless edge deployment on Cloudflare:

- **Worker + Hono (`src/index.ts`)**: HTTP Basic Auth, case-insensitive protocol path normalization, WebDAV compatibility, History API, and backend `/ui/api/*` routes.
- **Cloudflare D1 (`schema.sql`)**: Stores `HistoryRecords`, `Meta` (current profile, cleanup cursors, runtime retention overrides), and `Folders`.
- **Cloudflare R2 (`src/storage.ts`)**: Stores WebDAV staging uploads under `file/` and persistent history blobs under `history/{Type}_{hash}/`.
- **Durable Object (`SyncClipboardHub`)**: Single-instance SignalR-compatible hub supporting WebSockets (Hibernation API), Server-Sent Events, and Long Polling, plus authoritative IP-based auth failure rate limiting.
- **Cron Trigger (`7,27,47 * * * *`)**: Runs retention expiration, max-count trimming, 30-day hard deletion, and orphan R2 directory cleanup within Cloudflare Free plan budgets.
- **Web UI (`web/` -> `public/ui/`)**: Optional single-page application bundled with esbuild and served via Workers Static Assets (`UI_ENABLED` switch).

## Upstream Compatibility (`SyncClipboard v3.3.5`)

- Real-time clipboard and history sync via `/SyncClipboardHub` (`RemoteProfileChanged`, `RemoteHistoryChanged`).
- WebDAV profile and staging endpoints (`/SyncClipboard.json`, `/file/*`, `PROPFIND`, `MKCOL`).
- History CRUD, paginated query (`POST /api/history/query`), statistics, and conflict resolution (`PATCH /api/history/{type}/{hash}`).
- `#578` History tags: 3-state tag semantics (`null` unknown, `[]` explicitly untagged, `string[]` tagged), NFC normalization, `Tags` and `OnlyUntagged` query filters.
- `#619` History titles: nullable `title` (up to 256 characters, NFC normalized) and `SearchTitles` query filter.
- `#477` `syncedAt` timestamp on `/SyncClipboard.json` (`+00:00` UTC offset, omitted when null).
- `#488` `GroupProfile` archive path validation (rejects absolute paths, backslashes, NUL bytes, Windows drive roots, and `.`/`..` segments).
- `#413` `X-SyncClipboard-Transfer-Data-Hash` SHA-256 verification and `422` ProblemDetails (`history_data_invalid`).
- `GET /api/capabilities` reporting `{"historySync":true,"historyTags":true,"historyTitle":true}`.

See [docs/upstream-parity.md](docs/upstream-parity.md) for the full parity matrix and intentional Cloudflare Workers adaptations.

## Quick Deployment (GitHub Actions)

1. Fork this repository.
2. In **Settings -> Secrets and variables -> Actions -> Secrets**, configure:
   - `CLOUDFLARE_API_TOKEN` (permissions: `Workers Scripts:Edit`, `D1:Edit`, `R2:Edit`, `Account Settings:Read`)
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME` and `PASSWORD` (optional; if omitted, set them manually with `npx wrangler secret put USERNAME` and `npx wrangler secret put PASSWORD`)
3. Optionally configure deployment switches under **Settings -> Secrets and variables -> Actions -> Variables** (see the table below).
4. Push to `master` or trigger the **Deploy** workflow (`.github/workflows/deploy.yml`).

The workflow automatically resolves or creates the D1 database (`syncclipboard`) and R2 bucket (`syncclipboard`), applies `schema.sql`, runs idempotent column/data migrations (`tools/migrate-d1.mjs --remote`), deploys the Worker, syncs Basic Auth secrets if configured, and runs a read-only smoke check.

## Manual Deployment

```bash
npm ci
npx wrangler d1 create syncclipboard
# Put the returned database_id into wrangler.toml locally (do not commit personal UUIDs)
npx wrangler r2 bucket create syncclipboard
npx wrangler d1 execute DB --remote --file=./schema.sql
node tools/migrate-d1.mjs --remote
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
npm run deploy
```

Use high-entropy credentials (at least 8 characters, not documented defaults like `admin`/`password`). Server authentication fails closed (`500`) if `USERNAME` or `PASSWORD` is unset.

## Local Development

Requires **Node.js 22+**.

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

In a second terminal, run typecheck, lint, and integration tests against the local Worker (`http://127.0.0.1:8787`):

```bash
npm run check
npm test
```

If you changed `USERNAME` or `PASSWORD` in `.dev.vars`, pass `SYNC_USER` and `SYNC_PASS` when running `npm test`.

## Configuration Variables

Runtime variables can be set in GitHub Repository Variables (for CI), `wrangler.toml` `[vars]`, or `.dev.vars` (local dev). Deployment variables apply only in GitHub Actions.

| Variable | Default | Allowed Range / Values | Scope | Description |
|---|---|---|---|---|
| `UI_ENABLED` | `true` | `true`, `false` | Runtime | Enables or disables `/ui/*` and `/ui/api/*`. When `false`, UI routes return `404` and `GET /` does not redirect browsers. |
| `ENFORCE_STRONG_CREDENTIALS` | `false` | `true`, `false` | Runtime | When `true`, rejects weak or default credentials (`< 8` chars or known defaults) with `500` instead of warning only. |
| `MAX_SAVED_HISTORY_COUNT` | `1000` | `0..1000000` | Runtime | Maximum active unprotected history records kept by Cron cleanup (`0` disables count-based trimming). Overridable at runtime via Web UI settings. |
| `HISTORY_RETENTION_MINUTES` | `0` | `0..5256000` | Runtime | Age-based retention window in minutes (`0` disables time-based expiration). Overridable at runtime via Web UI settings. |
| `MAX_REQUEST_BODY_BYTES` | `50331648` | `262144..67108864` | Runtime | Maximum in-memory request body size in bytes (default 48 MiB; allowed 256 KiB to 64 MiB) to stay within the 128 MiB Worker isolate limit. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000` | `60000..86400000` | Runtime | Auth failure counting window in milliseconds (default 15 minutes). |
| `AUTH_RATE_LIMIT_MAX_FAILURES` | `10` | `3..100` | Runtime | Failures per IP within the window before returning `429 Too Many Requests`. |
| `AUTH_RATE_LIMIT_BLOCK_MS` | `900000` | `60000..86400000` | Runtime | IP block duration in milliseconds after hitting the failure threshold (default 15 minutes). |
| `AUTH_RATE_LIMIT_BURST_WARN` | `50` | `10..10000` | Runtime | Global failure count within the window that triggers a `[security]` warning log (never blocks globally). |
| `D1_DATABASE_ID` | *(unset)* | Cloudflare D1 UUID | Deploy | Pins CI deployment to a specific D1 database UUID instead of resolving by `database_name`. |
| `D1_BOOTSTRAP` | `true` | `true`, `false` | Deploy | Controls whether CI creates a new D1 database when none matches `database_name`. Set `false` to fail fast instead of creating an empty database. |

## Web UI Preview

![Desktop history list](docs/images/theme-paper.png)
![Record detail view](docs/images/detail.png)
![Mobile history list](docs/images/list-mobile.png)

## Documentation

- [docs/design.md](docs/design.md) — Architecture, D1 schema, R2 lifecycle, Durable Object hub, Cron cleanup, and Cloudflare Free plan constraints.
- [docs/protocol.md](docs/protocol.md) — Wire protocol specification (Basic Auth, WebDAV, History API, SignalR, serialization, and hashes).
- [docs/upstream-parity.md](docs/upstream-parity.md) — Parity matrix against `Jeric-X/SyncClipboard` `v3.3.5` and intentional Workers adaptations.
- [docs/ui.md](docs/ui.md) — Web UI backend `/ui/api/*` endpoints, cookie session model, CSRF defenses, and `UI_ENABLED` behavior.
- [AGENTS.md](AGENTS.md) — Maintainer and agent development rules.
