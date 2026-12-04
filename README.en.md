# SyncClipboardCfServer

> English | [中文](README.md)

A TypeScript implementation of the [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) official server on Cloudflare Workers, wire-compatible with SyncClipboard `v3.3.5` clients. It runs on Cloudflare's edge network with D1, R2, and Durable Objects; official clients need no changes — just point them at the deployed Worker to get real-time clipboard sync, history browsing, and cross-device history sync.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## Overview

SyncClipboardCfServer replaces the original ASP.NET Core server with a serverless edge deployment on Cloudflare:

- **Worker + Hono (`src/index.ts`)**: HTTP Basic Auth, case-insensitive protocol path normalization, WebDAV compatibility, History API, and backend `/ui/api/*` routes.
- **Cloudflare D1 (`schema.sql`)**: Stores `HistoryRecords`, `Meta` (current profile, cleanup cursors, runtime retention overrides), and `Folders`.
- **Cloudflare R2 (`src/storage.ts`)**: Stores WebDAV staging uploads under `file/` and persistent history blobs under `history/{Type}_{hash}/`.
- **Durable Object (`SyncClipboardHub`)**: Single-instance SignalR-compatible hub supporting WebSockets (Hibernation API), Server-Sent Events, and Long Polling, plus authoritative IP-based auth failure rate limiting.
- **Cron Trigger (`7,27,47 * * * *`)**: Runs retention expiration, max-count trimming, 30-day hard deletion, and orphan R2 directory cleanup within Cloudflare Free plan budgets.
- **Web UI (`web/` -> `public/ui/`)**: Optional single-page application bundled with esbuild and served via Workers Static Assets (`UI_ENABLED` switch).

## Architecture

```mermaid
flowchart LR
    C1["Official client A"] -->|HTTP Basic| W
    C2["Official client B"] -->|HTTP Basic| W
    C3["WebDAV client"] -->|HTTP Basic| W
    B["Browser"] -->|session cookie or Basic| W
    B -.static assets.-> AS["Cloudflare Static Assets<br/>public/**"]

    subgraph W["Cloudflare Worker (Hono)"]
        AUTH[Auth middleware]
        DAV["WebDAV endpoints<br/>SyncClipboard.json / file/*"]
        API["Official API<br/>/api/time /api/version /api/history/*"]
        NEG["SignalR negotiate"]
        UI["Web UI API<br/>/ui/api/*"]
    end

    W --> D1[("D1<br/>history + current profile")]
    W --> R2[("R2<br/>file/ staging + history/ persisted blobs")]
    NEG --> DO["Durable Object<br/>SyncClipboardHub"]
    C1 <-->|WebSocket| DO
    C2 <-->|WebSocket| DO
    DAV -.broadcast.-> DO
    API -.broadcast.-> DO
    UI -.broadcast.-> DO
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C1
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C2
```

- **Workers (Hono)**: HTTP routing, authentication, and file streaming.
- **D1 (SQLite)**: History metadata, current clipboard profile, and runtime config.
- **R2**: Clipboard attachment data. `file/` is the staging area; `history/` holds persisted blobs.
- **Durable Objects**: The SignalR hub that maintains WebSocket connections, handles heartbeats, and broadcasts change notifications to all connected clients.
- **Static Assets**: Serves the Web history UI; requests pass through the Worker first, gated by `UI_ENABLED`.

## Protocol and Feature Differences

SyncClipboard's official clients support three kinds of server backends with different capabilities:

| Capability | Official C# server | This project (Cloudflare Workers) | WebDAV storage | S3-compatible storage |
|---|---|---|---|---|
| Sync mechanism | SignalR WebSocket real-time long connection | SignalR WebSocket real-time long connection (Durable Objects) | Periodic polling | Periodic polling |
| History panel | Supported | Supported | Not supported | Not supported |
| Cross-device history sync | Supported | Supported | Not supported | Not supported |
| Deployment & ops | Self-hosted VPS / Docker / process supervision | Serverless Cloudflare deployment, usage-based, personal use usually within free tier | Depends on existing WebDAV service | Depends on existing S3 service |

This project reproduces all official server endpoints — WebDAV endpoints, the SignalR hub, and `/api/history/*` — and adds a built-in Web history UI. After deployment, open the Worker URL in a desktop or mobile browser; the root path redirects to the Web UI, where you log in with the same username and password as your clients.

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

## Known Limitations (Behavioral Differences)

Protocol endpoints are aligned with the official server item by item; the table below lists only **differences you may hit in normal use** (technical rationale and registration per `docs/protocol.md` §10):

| Area | Official server | This project (cfserver) | Impact / workaround |
| --- | --- | --- | --- |
| Recover after delete | Moving to trash **deletes data files too** — deleted images/files are unrecoverable | Data files stay with the record; you can **restore record and data** from trash; actually purged after 30 days | Benefit: recoverable; cost: up to 30 days of extra storage. Use "delete permanently / empty trash" to reclaim space immediately |
| Single upload size | Unlimited | Default cap **48 MiB** (up to 64 MiB), returns 413 beyond | Client default is 20 MB per file, unaffected; raise `MAX_REQUEST_BODY_BYTES` when you truly need larger (a Free-tier cf limit) |
| Folders and large text | Unlimited: full zip extraction, any text length | Zip: 64 MiB total after extraction, 1000 entries, **24 MiB per entry**, 100:1 expansion ratio; a single inline text is 1 MiB | Sync fails (422 / 400) beyond limits. Official clients at ≤20 MB rarely hit these (Free-tier cf limits) |
| Cleanup cadence | Expired records every 10 min; trash and orphans every 12 h | One round every 20 min (all three kinds together), per-round budget, backlog drains over multiple rounds | Lowering retention does not delete immediately — wait up to one round (20 min) + several rounds; those records still count as active meanwhile (Free-tier cf limit) |
| Accessing nonexistent paths | Straight 404, not counted | Returns 401 without credentials and **counts as a failure** | Same IP failing 10 times in 15 min gets a temporary 15-min block (auto-recovers); normal use is unaffected |
| Data migration | History lives in local `history.db` | History lives in Cloudflare D1 (schemas differ) | **Cannot import `history.db` directly**; after switching servers, let clients re-sync history |
| Malformed zips from third-party tools | Duplicate entries, `a` vs `a/` conflicts, out-of-bounds paths fail at extraction; `.`/`..` are normalized by the OS and **accepted** | Consecutive slashes and duplicate entries are **counted once** (first seen wins); `.`/`..`, backslashes, and drive letters are rejected | Official clients never generate these shapes; third-party malformed zips **may fail** (out-of-bounds) or be accepted as "the normalized one" (consecutive slashes / duplicate entries) |

## Quick Deployment (GitHub Actions)

1. Fork this repository.
2. In **Settings -> Secrets and variables -> Actions -> Secrets**, configure:
   - `CLOUDFLARE_API_TOKEN` (permissions: `Account Settings:Read`, `Workers Scripts:Edit`, `D1:Edit`, `R2:Edit`)
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME` and `PASSWORD` (optional; if omitted, set them manually with `npx wrangler secret put USERNAME` and `npx wrangler secret put PASSWORD`)
3. Optionally configure deployment switches under **Settings -> Secrets and variables -> Actions -> Variables** (see [Configuration Variables](#configuration-variables)).
4. Push to `master` or trigger the **Deploy** workflow (`.github/workflows/deploy.yml`).

The workflow automatically resolves or creates the D1 database (`syncclipboard`) and R2 bucket (`syncclipboard`), applies `schema.sql`, runs idempotent column/data migrations (`tools/migrate-d1.mjs --remote`), deploys the Worker, syncs Basic Auth secrets if configured, and runs a read-only smoke check.

- **No manual `database_id`**: the repo's `database_id` is a placeholder; CI injects the real id by database name on the runner and never writes it back, so `Sync fork` to pull upstream changes won't break deployment.
- **Pin / disable auto-create**: set `D1_DATABASE_ID` to pin a specific database (protect existing data); set `D1_BOOTSTRAP=false` to forbid auto-creating a database (fail fast instead of creating an empty one).
- **PRs decoupled from deploys**: PRs run "Quality" (typecheck + lint + all tests); after merge, only changes that affect the deploy artifact trigger "Deploy", and the run Summary gives you the server address.

## Manual Deployment (Wrangler CLI)

You create the D1 database and R2 bucket yourself and put the real `database_id` into `wrangler.toml`.

1. **Clone and install dependencies**:

   ```bash
   git clone https://github.com/leeefun/SyncClipboardCfServer.git
   cd SyncClipboardCfServer
   npm ci
   ```

2. **Log in to Cloudflare**:

   ```bash
   npx wrangler login
   ```

   A browser opens for authorization; on a headless terminal (e.g. SSH) set `export CLOUDFLARE_API_TOKEN="your-token"` to skip interaction.

3. **Create the D1 database and R2 bucket**:

   ```bash
   npx wrangler d1 create syncclipboard
   npx wrangler r2 bucket create syncclipboard
   ```

   Put the printed `database_id` into the `[[d1_databases]]` block of `wrangler.toml` (do not commit personal UUIDs):

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "syncclipboard"
   database_id = "paste-your-database_id-here"
   ```

4. **Initialize the remote D1 schema** (idempotent):

   ```bash
   npx wrangler d1 execute DB --remote --file=./schema.sql
   ```

   When upgrading an existing database, also run the migration script to add new columns (see "Upgrade, Migration, and Backup"):
   ```bash
   node tools/migrate-d1.mjs --remote
   ```

5. **Set access credentials**:

   ```bash
   npx wrangler secret put USERNAME
   npx wrangler secret put PASSWORD
   ```

6. **Deploy**:

   ```bash
   npm run deploy
   ```

Use high-entropy credentials (at least 8 characters, not documented defaults like `admin`/`password`). Server authentication fails closed (`500`) if `USERNAME` or `PASSWORD` is unset.

### Domain Binding and Network Access

The default `*.workers.dev` domain can suffer DNS pollution or unstable connections on some networks. If the official client times out frequently, bind a custom domain:

1. Have a domain hosted under this Cloudflare account.
2. Worker details → "Settings" → "Domains & Routes" → "Add" → "Custom Domain".
3. Bind a subdomain (e.g. `clip.yourdomain.com`).
4. Point clients and the browser at that custom domain.

### Upgrade, Migration, and Backup

- **CLI upgrade**: pull the latest code and run `npm ci && npm run deploy`. New columns on an existing database (e.g. `TransferDataHash`, `Title`) require `node tools/migrate-d1.mjs --remote` (idempotent, repeatable; `--local` fixes a local DB). `schema.sql`'s `CREATE TABLE IF NOT EXISTS` only affects new databases — **adding columns to an old DB requires the migration script**, otherwise new writes fail on missing columns.
- **GitHub Actions upgrade**: click "Sync fork" in your fork, push to `master`, and re-deployment triggers automatically (CI includes the migration step).
- **Backup**: history lives in D1; export a local SQL backup:

  ```bash
  npx wrangler d1 export DB --remote --output=./backup.sql
  ```

## Client Support and Configuration

- **Client**: download from [SyncClipboard Releases](https://github.com/Jeric-X/SyncClipboard/releases) (Windows WinUI3/WPF, Android, macOS, etc.). No client changes needed — just point it at the Worker URL.
- **Version masking**: `/api/version` returns `3.3.0-beta1` (matching the upstream baseline) to pass client version checks. New 3.3.x features such as tags (`#578`) and titles (`#619`) require a client version that supports them.

On each device, open the SyncClipboard client and add an account:

| Field | Value / example |
| --- | --- |
| **Type** | Must be **`SyncClipboard`** (not WebDAV — WebDAV polls and cannot use real-time push or the history panel) |
| **Server URL** | Your Worker URL, e.g. `https://clip.yourdomain.com` (must start with `https://`, no trailing slash or extra sub-path) |
| **Username** | Your `USERNAME` credential |
| **Password** | Your `PASSWORD` credential |

After saving, the client status light should turn ready. The server is single-space (like the official server): devices with the same URL and credentials share one clipboard and history. Multi-user isolation requires separate Worker deployments.

## Local Development

Requires **Node.js 22+** (local dev uses Miniflare to emulate the Cloudflare runtime).

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

The Web UI is built automatically before startup. When editing Web UI source (`web/`, TypeScript), run `npm run dev:web` in another terminal to rebuild into `public/ui/` on change and refresh the browser (UI structure in [docs/ui.md](docs/ui.md)).

In a second terminal, run typecheck, lint, and integration tests against the local Worker (`http://127.0.0.1:8787`):

```bash
npm run check
npm test
```

If you changed `USERNAME` or `PASSWORD` in `.dev.vars`, pass `SYNC_USER` and `SYNC_PASS` when running `npm test`. DB-writing tests only target localhost by default (`test/support/target-guard.ts`); remote verification needs `ALLOW_REMOTE_TARGET=1`.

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

`MAX_SAVED_HISTORY_COUNT` and `HISTORY_RETENTION_MINUTES` can also be changed online from the Web UI "maintenance panel": values are written to D1 `Meta` and take effect immediately without redeploy; clearing them reverts to these variables. The four `AUTH_RATE_LIMIT_*` knobs are anti-bruteforce parameters and usually keep their defaults (range checks in `AUTH_RATE_LIMIT_RANGES` in `src/rateLimit.ts`).

## Capacity and Free-Tier Limits

Only conclusions that still affect deployment choices are listed. Cloudflare Free: 100k requests/day, CPU is an average budget, 128 MiB isolate memory.

### Request Volume and Free Quota

- Free plan: 100k requests/day. A running official client probes every 10 s, each probe carrying `PROPFIND /` and `GET /api/version` — about **17,280 requests/day per client** — so about **5.8 always-on clients** hit the cap (`error 1027`).
- Each UI page load also issues dozens of static-asset requests (`run_worker_first` routes them through the Worker too), so frequent refreshes consume quota noticeably faster.

### Web UI Connection Cost

- **Foreground with WebSocket**: one long-lived connection, polling degrades to a 60 s watchdog (about 1,440 requests/day); heartbeats go over Durable Objects and don't count as Worker requests.
- **Background (hidden tab)**: the foreground WebSocket disconnects and switches to 30 s low-frequency polling (about 2,900 requests/day).

### Upload Size and Concurrency Memory

- Write endpoints cap the request body at **48 MiB** by default, raisable to **64 MiB**; beyond returns 413.
- Each isolate's 128 MiB is shared by concurrent requests; R2 cannot rename in place, so uploads are read into memory to hash and then written — the 48–64 MiB cap reserves memory to avoid OOM-triggered 503s for other requests.
- **Do not shrink it just because you're on Free**: 48 MiB is a memory-dimension conclusion (Free and Paid both 128 MiB); Free's 10 ms CPU is an average budget and the platform has rollover CPU time (occasional overruns don't error; only sustained overruns terminate with `error 1102`). Dropping to `2 MiB` only rejects syncs that would otherwise succeed.
- **Large text**: copying text longer than 10,240 characters is auto-persisted as a stream file, so the full text syncs.
- **Folder (Group) zip**: 64 MiB total after extraction, 1,000 entries, 24 MiB per entry, 100:1 expansion ratio (see "Known Limitations").
- **Do not set `[limits] subrequests`**: Free cannot raise the quota and it may clamp the 1,000-per-call subrequest budget to Cloudflare services (cleanup assumes 800); if you truly need `[limits]`, add only `cpu_ms`.

### History Cleanup Mechanism

The Cron Trigger runs one round every 20 minutes (`7,27,47 * * * *`), up to 500 records per batch, converging on a row-byte budget (256 KiB per phase) per round. **By default only the count cap (1000 records, exempting starred/pinned/folder items) trims history**; retention defaults to `0` = unlimited — set `HISTORY_RETENTION_MINUTES` for time-based cleanup. Soft-deleted records and data go to trash and are hard-deleted after at most 30 days. If you sync thousands of records at once or sharply shorten retention, expired records don't vanish immediately — several cleanup rounds (20 min each) reclaim them gradually while they still count as active. For heavy backlog, upgrade to Workers Paid or widen the `[triggers]` Cron interval; a round terminated by the platform has already recorded a heartbeat at round start, so it is visible in deployment info — it just converges slowly.

## Security

The server stores clipboard plaintext and attachments, guarded by:

- **Auth failure rate limiting**: counted by **source IP**, 10 failures within 15 minutes block that IP for 15 minutes (`429`). **Not blocked by username** — otherwise an attacker who knows your username could lock everyone out by cycling IPs; that case is observed via the global failure warning. Unauthenticated access to unknown paths also counts (protocol endpoints always require auth).
- **Request origin checks**: Web UI write endpoints (`/ui/api/*`) validate `Origin` and `Sec-Fetch-Site` to block cross-site forgery.
- **Transport encryption**: plaintext HTTP to a non-local address is `301`-redirected to HTTPS, with HSTS in response headers.
- **Weak-password protection**: common default passwords or length < 8 log a console warning; with `ENFORCE_STRONG_CREDENTIALS=true`, all channels return `500` on weak credentials.
- **Static-asset security headers**: CSP, `nosniff` (no MIME sniffing), and `X-Frame-Options: DENY` (no page embedding).

## Logging and Troubleshooting

### Live Logs and Historical Queries

1. **Live log stream (CLI)**:

   ```bash
   npx wrangler tail
   ```

   Filter: errors only `npx wrangler tail --status error`; keyword `npx wrangler tail --search '[cleanup]'`.

2. **Console historical logs**: Cloudflare dashboard → "Workers & Pages" → your Worker → "Observability", filter calls and exceptions from the past 7 days by time range and status.

### Common Log Tags

- `[cleanup]`: background cleanup run info (per-phase counts, batches, subrequest usage).
- `[DO] broadcast`: SignalR hub state-change handling and broadcast records.
- `[security]`: weak-password warnings or auth-failure burst alerts.
- `[HISTORY ...]`: reasons a history upload was rejected (missing hash, illegal path characters, etc.).
- `[HISTORY QUERY]`: query filters that were ignored (a filter is dropped when its time field can't be parsed; see `docs/protocol.md` §10).

### Common Issues

- **Client won't connect, red status light**: check the URL starts with `https://`; check the network can reach `workers.dev` directly (use a custom domain if blocked); check username/password match the Cloudflare Secrets.
- **429 Too Many Requests**: anti-bruteforce rate limit hit (10 failures in 15 min blocks the IP for 15 min, IP-only not username); check for a device retrying an old password; the block auto-expires.
- **503 with `d1_quota_exceeded`**: D1 free daily read-row quota exceeded; the platform rejects read requests until **UTC 00:00 (08:00 Beijing)** when it auto-recovers, and `Retry-After` gives the remaining seconds; upgrade to paid to recover immediately. Check today's read rows in the dashboard under "Storage & Databases → D1 → your DB → Metrics".
- **413**: upload exceeds the current `MAX_REQUEST_BODY_BYTES` (default 48 MiB).
- **History cleanup lags**: cleanup runs every 20 min, up to 500 records per batch; large deletions or reduced retention take several rounds to reclaim.

## Web UI Preview

Record feed and detail panel (desktop), mobile list, login and error prompt:

![Desktop history list](docs/images/theme-paper.png)
![Record detail view](docs/images/detail.png)
![Mobile history list](docs/images/list-mobile.png)
![Login page and error prompt](docs/images/login-error.png)

**Three themes** (sidebar palette / shortcut `t` / login-page dots; remembered per browser), plus a default style, all with light/dark/follow-system:

| Coast · Dusk | Paper · Pastoral | Pop · Club |
| :---: | :---: | :---: |
| ![Coast Dusk: deep-blue night sky and orange sunset](docs/images/theme-coast.png) | ![Paper Pastoral: cream paper and layered hills](docs/images/theme-paper.png) | ![Pop Club: two-tone bold-line pop](docs/images/theme-pop.png) |

## Project Structure

```
src/
├── index.ts            Worker entry: route wiring, auth middleware, and Cron scheduling
├── auth.ts             HTTP Basic auth and constant-time comparison (timing-attack resistant)
├── hash.ts             Text/File/Image/Group hashing (byte-for-byte aligned with the official impl)
├── profile.ts          Shared clipboard profile primitives (validation, persistence, error types)
├── profileWrite.ts     PUT /SyncClipboard.json write orchestration
├── profileHistory.ts   POST /api/history write orchestration
├── db.ts               D1 access layer with optimistic concurrency control
├── storage.ts          R2 read/write, staging maintenance, and orphan reclaim
├── cleanup.ts          Retention trimming, count limits, and orphan cleanup background jobs
├── routes/             WebDAV and official history business routes
├── ui/                 Web UI server endpoints and session management
└── durable/            SignalR hub (WebSocket keepalive, heartbeats, broadcasts)
web/                    Web UI source (TypeScript, esbuild-bundled; see docs/ui.md)
public/                 Static assets: robots.txt + _headers; public/ui/ is web/'s build output (not committed)
schema.sql              D1 schema and initial metadata statements
wrangler.toml           Cloudflare Worker config and binding declarations
test/                   Test suites (protocol regression, UI, deploy/migration contracts)
```

## Documentation

- [docs/design.md](docs/design.md) — Architecture, D1 schema, R2 lifecycle, Durable Object hub, Cron cleanup, and Cloudflare Free plan constraints.
- [docs/protocol.md](docs/protocol.md) — Wire protocol specification (Basic Auth, WebDAV, History API, SignalR, serialization, and hashes).
- [docs/upstream-parity.md](docs/upstream-parity.md) — Parity matrix against `Jeric-X/SyncClipboard` `v3.3.5` and intentional Workers adaptations.
- [docs/ui.md](docs/ui.md) — Web UI backend `/ui/api/*` endpoints, cookie session model, CSRF defenses, and `UI_ENABLED` behavior.
- [AGENTS.md](AGENTS.md) — Maintainer and agent development rules.

## License

[MIT LICENSE](LICENSE).

This project is an independent reimplementation of the SyncClipboard server protocol; its protocol behavior, hashing algorithms, and data formats are ported from [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) (Copyright © 2022 JericX, MIT license). The original copyright notice is retained in [LICENSE](LICENSE).

## Acknowledgments

- [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) — client and server protocol definitions
- [clipserver](https://github.com/ting1e/clipserver) — reference implementation and Web history UI inspiration
- [Hono](https://hono.dev/) — lightweight Workers web framework
- [fflate](https://github.com/101arrowz/fflate) — pure-JS streaming zip (Workers memory-safe)
- [Microsoft ASP.NET Core SignalR](https://github.com/dotnet/aspnetcore) — real-time push protocol spec and test-suite baseline
- [Lucide Icons](https://lucide.dev/) — embedded minimal SVG icons for the Web UI
