# SyncClipboardCfServer

> [中文](README.md) | English

A TypeScript implementation of the [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) official server on Cloudflare Workers, wire-compatible with SyncClipboard `v3.3.5` clients. Running on Cloudflare's edge network (Workers + D1 + R2 + Durable Objects), it works with unmodified official clients for real-time clipboard sync, cross-device history sync, and an optional built-in Web UI.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## Features and Protocol Compatibility (`SyncClipboard v3.3.5`)

| Capability | Official C# Server | This Project (Cloudflare Workers) | WebDAV | S3 |
| --- | --- | --- | --- | --- |
| Sync transport | SignalR real-time push | SignalR real-time push (Durable Objects) | Polling | Polling |
| History & cross-device sync | Supported | Supported | No | No |
| Built-in Web UI | No | Supported (`UI_ENABLED` toggle) | No | No |
| Hosting & ops | Self-hosted VPS / Docker | Serverless; personal use fits Free tier | External server | External service |

Full parity with upstream `v3.3.5` (see [docs/upstream-parity.md](docs/upstream-parity.md)):

- **Real-time push**: `/SyncClipboardHub` supports WebSockets (including `skipNegotiation` direct upgrades), SSE, and Long Polling with `0x1E` batched-frame parsing, broadcasting `RemoteProfileChanged` and `RemoteHistoryChanged`.
- **WebDAV & Profile**: `/SyncClipboard.json` (with `#477` `syncedAt` `+00:00` UTC timestamp), `/file/*`, `PROPFIND`, and `MKCOL`.
- **History API**: Full CRUD, paginated/filtered queries (`POST /api/history/query`), statistics, clear, stale-conflict metadata backfill, and `Content-Length` download progress.
- **Tags & Titles (`#578` / `#619`)**: 3-state tags (`null` unknown, `[]` explicitly cleared, `string[]` tagged), nullable `title` (up to 256 runes, NFC normalized), `Tags` / `OnlyUntagged` / `SearchTitles` filters, and `GET /api/capabilities`.
- **Integrity & Safety (`#413` / `#488`)**: Pre-write SHA-256 verification of `X-SyncClipboard-Transfer-Data-Hash` (`422` ProblemDetails on mismatch) and strict `GroupProfile` zip path validation rejecting absolute paths, `.`/`..`, backslashes, drive roots, and NUL bytes.

## Architecture

```mermaid
flowchart LR
    C1["Official Client A"] -->|HTTP Basic| W
    C2["Official Client B"] -->|HTTP Basic| W
    C3["WebDAV Client"] -->|HTTP Basic| W
    B["Browser"] -->|Session Cookie / Basic| W
    B -.Static Assets.-> AS["Workers Static Assets<br/>public/**"]

    subgraph W["Cloudflare Worker (Hono)"]
        AUTH["Auth & Rate Limit"]
        DAV["WebDAV<br/>SyncClipboard.json / file/*"]
        API["Official API<br/>/api/version /api/time /api/capabilities /api/history/*"]
        NEG["SignalR negotiate"]
        UI["Web UI API<br/>/ui/api/*"]
    end

    W --> D1[("D1 (SQLite)<br/>HistoryRecords / Meta / Folders")]
    W --> R2[("R2<br/>file/ staging + history/ blobs")]
    NEG --> DO["Durable Object<br/>SyncClipboardHub"]
    C1 <-->|WebSocket / SSE / LP| DO
    C2 <-->|WebSocket / SSE / LP| DO
    DAV -.Broadcast.-> DO
    API -.Broadcast.-> DO
    UI -.Broadcast.-> DO
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C1
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C2
```

- **Worker + Hono (`src/index.ts`)**: HTTP Basic Auth, case-insensitive protocol path normalization, WebDAV, History API, and `/ui/api/*`.
- **D1 (`schema.sql`)**: Stores `HistoryRecords`, `Meta` (current profile, cleanup cursors, runtime retention overrides), and `Folders`.
- **R2 (`src/storage.ts`)**: Stores staging uploads under `file/` and persistent history blobs under `history/{Type}_{hash}/`.
- **Durable Object (`SyncClipboardHub`)**: Single-instance SignalR hub (WebSocket Hibernation API, SSE, Long Polling) and authoritative per-IP auth rate limiter.
- **Cron Trigger (`7,27,47 * * * *`)**: Runs every 20 minutes for retention expiry, max-count trimming, 30-day hard deletion, and orphan R2 cleanup.
- **Web UI (`web/` -> `public/ui/`)**: Bundled with esbuild and served through Workers Static Assets (`UI_ENABLED` switch).

## Quick Deployment

### Option 1: GitHub Actions (Recommended)

1. Fork this repository.
2. Add the following in **Settings -> Secrets and variables -> Actions -> Secrets**:
   - `CLOUDFLARE_API_TOKEN` (`Account Settings:Read`, `Workers Scripts:Edit`, `D1:Edit`, `R2:Edit`)
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME`, `PASSWORD` (optional; if omitted, set them later via `wrangler secret put`)
3. Optionally set deployment/runtime switches in **Actions -> Variables** (see [Configuration Variables](#configuration-variables)).
4. Push to `master` or manually trigger the **Deploy** workflow (`.github/workflows/deploy.yml`).

The workflow automatically resolves or creates the `syncclipboard` D1 database and R2 bucket, applies `schema.sql`, runs idempotent migrations (`tools/migrate-d1.mjs --remote`), deploys the Worker, and executes a smoke check. Because `database_id` in `wrangler.toml` is a placeholder injected at runtime without writing back to Git, `Sync fork` upgrades stay conflict-free. Set `D1_DATABASE_ID` to pin an existing database, or `D1_BOOTSTRAP=false` to forbid auto-creation.

### Option 2: Manual Deployment (Wrangler CLI)

```bash
git clone https://github.com/leeefun/SyncClipboardCfServer.git
cd SyncClipboardCfServer
npm ci
npx wrangler login
npx wrangler d1 create syncclipboard
npx wrangler r2 bucket create syncclipboard
```

Paste the printed `database_id` into `[[d1_databases]]` in `wrangler.toml` (do not commit personal UUIDs), then initialize, configure secrets, and deploy:

```bash
npx wrangler d1 execute DB --remote --file=./schema.sql
node tools/migrate-d1.mjs --remote   # required when upgrading an existing DB (idempotent)
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
npm run deploy
```

> Use high-entropy credentials (>= 8 characters). Authentication fails closed (`500`) if `USERNAME` or `PASSWORD` is unset.

### Custom Domain, Upgrades, and Backups

- **Custom Domain**: If `*.workers.dev` is unstable on your network, bind a custom subdomain in Cloudflare Dashboard -> Worker -> **Settings -> Domains & Routes -> Add -> Custom Domain** (e.g. `clip.example.com`).
- **Upgrades**: GitHub Actions users simply `Sync fork` and redeploy; CLI users run `npm ci && node tools/migrate-d1.mjs --remote && npm run deploy`. `schema.sql` only creates missing tables — **existing databases must run `migrate-d1.mjs`** to add new columns.
- **Backup**: `npx wrangler d1 export DB --remote --output=./backup.sql`.

## Client Setup

Install the official client from [SyncClipboard Releases](https://github.com/Jeric-X/SyncClipboard/releases) and add an account:

| Field | Value |
| --- | --- |
| **Type** | **`SyncClipboard`** (do not pick WebDAV — WebDAV polls and lacks push & history sync) |
| **Server URL** | Your Worker URL, e.g. `https://clip.example.com` (must start with `https://`, no trailing slash) |
| **Username / Password** | Matches your `USERNAME` and `PASSWORD` Cloudflare Secrets |

The server is single-space (matching upstream): devices sharing the same URL and credentials share one clipboard and history; deploy separate Workers for multi-user isolation. `/api/version` returns `3.3.0-beta1` from `wrangler.toml`, and `v3.3.x` capabilities are negotiated via `GET /api/capabilities`.

## Web UI Preview

Opening the Worker root URL in a browser redirects to `/ui/`, using the same credentials as your clients. Supports a default style plus three built-in themes (palette button or `t` shortcut), each with light, dark, and system modes:

| Desktop Feed (Paper) | Record Detail | Mobile Feed | Login & Error State |
| :---: | :---: | :---: | :---: |
| ![Desktop history list](docs/images/theme-paper.png) | ![Record detail view](docs/images/detail.png) | ![Mobile history list](docs/images/list-mobile.png) | ![Login page and error prompt](docs/images/login-error.png) |

| Coast Dusk | Paper Pastoral | Pop Club |
| :---: | :---: | :---: |
| ![Coast Dusk](docs/images/theme-coast.png) | ![Paper Pastoral](docs/images/theme-paper.png) | ![Pop Club](docs/images/theme-pop.png) |

## Configuration Variables

Runtime variables can be set via GitHub Actions Variables, `wrangler.toml` `[vars]`, or `.dev.vars` (local dev). Deployment variables apply only in GitHub Actions.

| Variable | Default | Allowed Range / Values | Scope | Description |
| --- | --- | --- | --- | --- |
| `UI_ENABLED` | `true` | `true`, `false` | Runtime | Enables or disables `/ui/*` and `/ui/api/*`. When `false`, UI routes return `404` and `GET /` requires Basic Auth without redirecting. |
| `ENFORCE_STRONG_CREDENTIALS` | `false` | `true`, `false` | Runtime | When `true`, rejects weak/default credentials (`< 8` chars or known defaults) with `500` instead of logging a warning only. |
| `MAX_SAVED_HISTORY_COUNT` | `1000` | `0..1000000` | Runtime | Max active unprotected history records kept by Cron cleanup (`0` disables count trimming). Overridable online in Web UI. |
| `HISTORY_RETENTION_MINUTES` | `0` | `0..5256000` | Runtime | Age-based retention window in minutes (`0` disables time expiry). Overridable online in Web UI. |
| `MAX_REQUEST_BODY_BYTES` | `50331648` | `262144..67108864` | Runtime | Max in-memory request body size in bytes (default 48 MiB; range 256 KiB–64 MiB) to stay within the 128 MiB Worker isolate limit. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000` | `60000..86400000` | Runtime | Auth failure counting window in milliseconds (default 15 minutes). |
| `AUTH_RATE_LIMIT_MAX_FAILURES` | `10` | `3..100` | Runtime | Failures per IP within the window before returning `429 Too Many Requests`. |
| `AUTH_RATE_LIMIT_BLOCK_MS` | `900000` | `60000..86400000` | Runtime | Per-IP block duration in milliseconds after exceeding the failure threshold (default 15 minutes). |
| `AUTH_RATE_LIMIT_BURST_WARN` | `50` | `10..10000` | Runtime | Global failure count within the window that logs a `[security]` warning (never blocks globally). |
| `D1_DATABASE_ID` | *(unset)* | Cloudflare D1 UUID | Deploy | Pins CI deployment to a specific D1 UUID instead of looking up by `database_name`. |
| `D1_BOOTSTRAP` | `true` | `true`, `false` | Deploy | Whether CI auto-creates a D1 database if none matches `database_name`; set `false` to fail fast. |

Changes to `MAX_SAVED_HISTORY_COUNT` and `HISTORY_RETENTION_MINUTES` in the Web UI maintenance panel persist to D1 `Meta` and take effect immediately; clearing them reverts to these variables.

## Differences, Capacity, and Security

### Behavioral Differences and Platform Limits

Full technical details live in [docs/upstream-parity.md](docs/upstream-parity.md). Key differences to know in daily use:

| Area | Official C# Server | This Project (Cloudflare Workers) | Notes |
| --- | --- | --- | --- |
| Trash recovery | Soft-delete immediately removes attachment files | Retains R2 blobs for 30 days so records and attachments can be restored | Use "Delete permanently / Empty trash" in Web UI to reclaim space immediately |
| Upload & text caps | Unbounded | Default body cap 48 MiB (up to 64 MiB; `413` above); inline text cap 1 MiB | Texts > 10,240 chars auto-spill to R2 stream; do not shrink body cap on Free tier |
| Group zip archives | Unbounded extraction; `.`/`..` rejected since `v3.3.5` | Extracted total <= 64 MiB, <= 1,000 entries, <= 24 MiB/entry, <= 100:1 ratio; duplicate entries first-wins | Prevents zip-bomb OOM; normal official-client archives are unaffected |
| Cleanup cadence | Expiry every 10 min; trash/orphans every 12 h | Every 20 min (500 rows/batch, 256 KiB/phase budget) | Large backlogs or shortened retention drain over several rounds |
| Data migration | Local `history.db` | Cloudflare D1 (different schema) | Cannot import `history.db` directly; let clients re-sync after switching servers |

### Cloudflare Free-Tier Notes

- **Daily request quota**: Free plan allows 100k requests/day. Each always-on official client probes every 10 s (`PROPFIND /` + `GET /api/version`, ~**17,280 req/day**), so ~5.8 always-on clients reach the daily cap (`error 1027`). The Web UI uses WebSockets in foreground (Durable Object heartbeats do not count as Worker requests; 60 s watchdog ~1,440 req/day) and 30 s polling in background (~2,900 req/day).
- **Memory & subrequests**: Worker isolate memory is 128 MiB on both Free and Paid plans; the 48–64 MiB cap reserves headroom for concurrent hashing. Do not set `[limits] subrequests` in `wrangler.toml`, as it can clamp the subrequest budget needed by Cron cleanup.
- **Cleanup protection**: Count trimming (default 1,000) automatically exempts **starred, pinned, folder, tagged, and titled** records (`HISTORY_RETENTION_MINUTES` defaults to `0`).

### Built-in Security

- **Rate limiting**: Counted strictly by **source IP** (default 10 failures in 15 min -> 15 min `429` block), never by username, preventing IP-cycling lockout attacks. Unauthenticated requests to unknown paths also count.
- **Transport & session protection**: Non-local HTTP redirects (`301`) to HTTPS with HSTS; Basic Auth uses constant-time comparison; mutating `/ui/api/*` endpoints enforce `Origin`, `Sec-Fetch-Site`, and `SameSite=Strict` session cookies; static assets emit CSP, `nosniff`, and `X-Frame-Options: DENY`.

## Local Development and Troubleshooting

Requires **Node.js 22+** (Miniflare emulates D1, R2, and Durable Objects locally):

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

When editing `web/`, run `npm run dev:web` in another terminal to rebuild into `public/ui/`. With the local Worker running on `127.0.0.1:8787`, run checks and tests:

```bash
npm run check   # tsc (backend + web/) + eslint
npm test        # 29 test suites (localhost-only by default; set ALLOW_REMOTE_TARGET=1 for remote)
```

### Logs and Common Errors

Stream live logs with `npx wrangler tail` (add `--status error` or `--search '[cleanup]'`), or inspect 7-day logs in Cloudflare Dashboard -> **Workers & Pages -> Observability**. Log prefixes: `[cleanup]`, `[DO] broadcast`, `[security]`, `[HISTORY ...]`, `[HISTORY QUERY]`.

- **Client red indicator / connection failure**: Check `https://` prefix, verify Secrets match credentials, and bind a custom domain if `workers.dev` is blocked on your network.
- **429 Too Many Requests**: Source IP hit 10 auth failures in 15 min; check for a device retrying stale credentials and wait for automatic expiry.
- **503 `d1_quota_exceeded`**: D1 Free daily row-read limit reached; resets at UTC 00:00 (`Retry-After` gives remaining seconds).
- **413 Payload Too Large**: Upload exceeds `MAX_REQUEST_BODY_BYTES` (default 48 MiB).

## Project Structure and Documentation

```text
src/
├── index.ts            Worker entrypoint, auth/rate-limit middleware, routing, Cron scheduler
├── auth.ts             HTTP Basic Auth and constant-time credential comparison
├── rateLimit.ts        Per-IP auth failure rate limiting
├── requestLimits.ts    Request body size enforcement and safe body draining
├── pathCase.ts         Case-insensitive protocol literal path normalization
├── hash.ts             Text / File / Image / Group hashing and zip path safety checks
├── historyTags.ts      History tag NFC normalization and Unicode rune validation
├── historyTitles.ts    History title NFC normalization and length/char validation
├── profile.ts          Shared profile validation and error primitives
├── profileWrite.ts     PUT /SyncClipboard.json orchestration (including syncedAt)
├── profileHistory.ts   POST /api/history orchestration and pre-write R2 verification
├── db.ts               D1 access layer, instr search, json_each tag filter, optimistic concurrency
├── storage.ts          R2 staging and persistent history blob storage
├── cleanup.ts          Cron retention expiry, max-count trimming, and orphan R2 reclaim
├── routes/             WebDAV and official /api/history/* HTTP routes
├── ui/                 Web UI backend /ui/api/* endpoints and cookie sessions
└── durable/            SignalR Hub (WebSocket / SSE / Long Polling and 0x1E frame parser)
web/                    Web UI TypeScript source (esbuild output to public/ui/)
tools/migrate-d1.mjs    Idempotent D1 column and legacy-tag migration script
schema.sql              D1 tables and indexes
wrangler.toml           Cloudflare Worker configuration and bindings
test/                   29 unit and live-Worker E2E test suites
```

Further documentation:

- [docs/design.md](docs/design.md) — Storage model, R2 lifecycle, Durable Object hub, Cron cleanup, and Free-tier constraints
- [docs/protocol.md](docs/protocol.md) — Wire protocol for Basic Auth, WebDAV, History API, SignalR, and hashing
- [docs/upstream-parity.md](docs/upstream-parity.md) — `SyncClipboard v3.3.5` parity matrix and intentional adaptations
- [docs/ui.md](docs/ui.md) — Web UI backend `/ui/api/*` endpoints and session model
- [AGENTS.md](AGENTS.md) — Maintainer and agent engineering guidelines

## License and Acknowledgments

Licensed under the [MIT License](LICENSE). Protocol behavior, hashing algorithms, and data formats are ported from [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) (Copyright © 2022 JericX, MIT License); the original copyright notice is preserved in [LICENSE](LICENSE).

Thanks to [SyncClipboard](https://github.com/Jeric-X/SyncClipboard), [clipserver](https://github.com/ting1e/clipserver), [Hono](https://hono.dev/), [fflate](https://github.com/101arrowz/fflate), [ASP.NET Core SignalR](https://github.com/dotnet/aspnetcore), and [Lucide Icons](https://lucide.dev/).
