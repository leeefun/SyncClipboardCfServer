# SyncClipboardCfServer

> [English](README.en.md) | 中文

基于 Cloudflare Workers 的 TypeScript 实现的 [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) 官方服务器，与 SyncClipboard `v3.3.5` 客户端在协议层面兼容。

## 概览

SyncClipboardCfServer 用 Cloudflare 上的无服务器边缘部署替代了原来的 ASP.NET Core 服务器：

- **Worker + Hono（`src/index.ts`）**：HTTP Basic 认证、协议路径大小写不敏感的归一化、WebDAV 兼容、History API，以及后端 `/ui/api/*` 路由。
- **Cloudflare D1（`schema.sql`）**：存储 `HistoryRecords`、`Meta`（当前 Profile、清理游标、运行时保留策略覆盖）和 `Folders`。
- **Cloudflare R2（`src/storage.ts`）**：将 WebDAV 暂存上传存于 `file/` 下，将持久化历史数据块存于 `history/{Type}_{hash}/` 下。
- **Durable Object（`SyncClipboardHub`）**：单实例的 SignalR 兼容 Hub，支持 WebSocket（Hibernation API）、Server-Sent Events 和长轮询，并作为权威来源的、基于 IP 的认证失败限流。
- **Cron 触发器（`7,27,47 * * * *`）**：在 Cloudflare 免费套餐的预算内执行保留期到期、按最大条数裁剪、30 天硬删除以及孤儿 R2 目录清理。
- **Web UI（`web/` -> `public/ui/`）**：可选的单页应用，由 esbuild 打包，通过 Workers Static Assets 提供（`UI_ENABLED` 开关控制）。

## 上游兼容性（`SyncClipboard v3.3.5`）

- 通过 `/SyncClipboardHub`（`RemoteProfileChanged`、`RemoteHistoryChanged`）实现实时剪贴板与历史同步。
- WebDAV Profile 与暂存端点（`/SyncClipboard.json`、`/file/*`、`PROPFIND`、`MKCOL`）。
- 历史记录增删改查、分页查询（`POST /api/history/query`）、统计以及冲突解决（`PATCH /api/history/{type}/{hash}`）。
- `#578` 历史记录标签：三态标签语义（`null` 未知、`[]` 显式无标签、`string[]` 有标签）、NFC 归一化、`Tags` 与 `OnlyUntagged` 查询过滤。
- `#619` 历史记录标题：可空 `title`（最长 256 个字符，NFC 归一化）以及 `SearchTitles` 查询过滤。
- `#477` `/SyncClipboard.json` 上的 `syncedAt` 时间戳（`+00:00` UTC 偏移，为 null 时省略）。
- `#488` `GroupProfile` 归档路径校验（拒绝绝对路径、反斜杠、NUL 字节、Windows 盘符根目录以及 `.`/`..` 路径段）。
- `#413` `X-SyncClipboard-Transfer-Data-Hash` 的 SHA-256 校验以及 `422` ProblemDetails（`history_data_invalid`）。
- `GET /api/capabilities` 返回 `{"historySync":true,"historyTags":true,"historyTitle":true}`。

完整对照矩阵与针对 Cloudflare Workers 的有意适配详见 [docs/upstream-parity.md](docs/upstream-parity.md)。

## 快速部署（GitHub Actions）

1. Fork 本仓库。
2. 在 **Settings -> Secrets and variables -> Actions -> Secrets** 中配置：
   - `CLOUDFLARE_API_TOKEN`（权限：`Workers Scripts:Edit`、`D1:Edit`、`R2:Edit`、`Account Settings:Read`）
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME` 和 `PASSWORD`（可选；若省略，可用 `npx wrangler secret put USERNAME` 和 `npx wrangler secret put PASSWORD` 手动设置）
3. （可选）在 **Settings -> Secrets and variables -> Actions -> Variables** 下配置部署开关（见下表）。
4. 推送到 `master` 或触发 **Deploy** 工作流（`.github/workflows/deploy.yml`）。

该工作流会自动解析或创建 D1 数据库（`syncclipboard`）和 R2 桶（`syncclipboard`）、应用 `schema.sql`、执行幂等的列/数据迁移（`tools/migrate-d1.mjs --remote`）、部署 Worker、在已配置时同步 Basic 认证密钥，并运行只读冒烟检查。

## 手动部署

```bash
npm ci
npx wrangler d1 create syncclipboard
# 将返回的 database_id 填入本地的 wrangler.toml（不要提交个人 UUID）
npx wrangler r2 bucket create syncclipboard
npx wrangler d1 execute DB --remote --file=./schema.sql
node tools/migrate-d1.mjs --remote
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
npm run deploy
```

请使用高熵凭据（至少 8 个字符，不要使用 `admin`/`password` 之类的文档默认值）。若未设置 `USERNAME` 或 `PASSWORD`，服务器认证会以失败关闭方式返回 `500`。

## 本地开发

需要 **Node.js 22+**。

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

在另一个终端中，针对本地 Worker（`http://127.0.0.1:8787`）运行类型检查、lint 和集成测试：

```bash
npm run check
npm test
```

如果你在 `.dev.vars` 中修改了 `USERNAME` 或 `PASSWORD`，运行 `npm test` 时需传入 `SYNC_USER` 和 `SYNC_PASS`。

## 配置变量

运行时变量可在 GitHub Repository Variables（供 CI 使用）、`wrangler.toml` 的 `[vars]` 或 `.dev.vars`（本地开发）中设置。部署变量仅在 GitHub Actions 中生效。

| 变量 | 默认值 | 允许范围 / 取值 | 作用域 | 说明 |
|---|---|---|---|---|
| `UI_ENABLED` | `true` | `true`, `false` | 运行时 | 启用或禁用 `/ui/*` 与 `/ui/api/*`。为 `false` 时，UI 路由返回 `404`，且 `GET /` 不再重定向浏览器。 |
| `ENFORCE_STRONG_CREDENTIALS` | `false` | `true`, `false` | 运行时 | 为 `true` 时，对弱凭据或默认凭据（`< 8` 个字符或已知默认值）返回 `500` 拒绝，而非仅告警。 |
| `MAX_SAVED_HISTORY_COUNT` | `1000` | `0..1000000` | 运行时 | Cron 清理保留的活跃未保护历史记录最大条数（`0` 表示禁用按条数裁剪）。可在运行时通过 Web UI 设置覆盖。 |
| `HISTORY_RETENTION_MINUTES` | `0` | `0..5256000` | 运行时 | 基于时间年龄的保留窗口，单位为分钟（`0` 表示禁用按时间过期）。可在运行时通过 Web UI 设置覆盖。 |
| `MAX_REQUEST_BODY_BYTES` | `50331648` | `262144..67108864` | 运行时 | 内存中请求体的最大字节数（默认 48 MiB；允许 256 KiB 至 64 MiB），以维持在 128 MiB 的 Worker isolate 限制内。 |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000` | `60000..86400000` | 运行时 | 认证失败计数窗口，单位为毫秒（默认 15 分钟）。 |
| `AUTH_RATE_LIMIT_MAX_FAILURES` | `10` | `3..100` | 运行时 | 单个 IP 在窗口内返回 `429 Too Many Requests` 前的失败次数上限。 |
| `AUTH_RATE_LIMIT_BLOCK_MS` | `900000` | `60000..86400000` | 运行时 | 达到失败阈值后 IP 的封禁时长，单位为毫秒（默认 15 分钟）。 |
| `AUTH_RATE_LIMIT_BURST_WARN` | `50` | `10..10000` | 运行时 | 窗口内触发 `[security]` 告警日志的全局失败次数（不会全局阻断）。 |
| `D1_DATABASE_ID` | *(未设置)* | Cloudflare D1 UUID | 部署 | 将 CI 部署固定到指定的 D1 数据库 UUID，而不是按 `database_name` 解析。 |
| `D1_BOOTSTRAP` | `true` | `true`, `false` | 部署 | 控制当没有数据库匹配 `database_name` 时 CI 是否创建新的 D1 数据库。设为 `false` 可快速失败，避免创建空数据库。 |

## Web UI 预览

![桌面端历史列表](docs/images/theme-paper.png)
![记录详情视图](docs/images/detail.png)
![移动端历史列表](docs/images/list-mobile.png)

## 文档

- [docs/design.md](docs/design.md) — 架构、D1 schema、R2 生命周期、Durable Object Hub、Cron 清理以及 Cloudflare 免费套餐约束。
- [docs/protocol.md](docs/protocol.md) — 线路协议规范（Basic 认证、WebDAV、History API、SignalR、序列化与哈希）。
- [docs/upstream-parity.md](docs/upstream-parity.md) — 针对 `Jeric-X/SyncClipboard` `v3.3.5` 的对照矩阵以及针对 Workers 的有意适配。
- [docs/ui.md](docs/ui.md) — Web UI 后端 `/ui/api/*` 端点、Cookie 会话模型、CSRF 防御以及 `UI_ENABLED` 行为。
- [AGENTS.md](AGENTS.md) — 维护者与 Agent 的开发规则。
