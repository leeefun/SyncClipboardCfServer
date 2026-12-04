# SyncClipboardCfServer

> 中文 | [English](README.en.md)

[SyncClipboard](https://github.com/Jeric-X/SyncClipboard) 官方服务端的 Cloudflare Workers TypeScript 实现，协议层面完整兼容 SyncClipboard `v3.3.5` 客户端。运行于 Cloudflare 边缘网络（Workers + D1 + R2 + Durable Objects），无需修改官方客户端，将服务器地址指向部署好的 Worker 即可使用实时剪贴板同步、跨设备历史同步与内置 Web 管理界面。

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## 功能与协议兼容（`SyncClipboard v3.3.5`）

| 能力 | 官方 C# 服务端 | 本项目（Cloudflare Workers） | WebDAV | S3 |
| --- | --- | --- | --- | --- |
| 同步方式 | SignalR 实时长连接 | SignalR 实时长连接（Durable Objects） | 定时轮询 | 定时轮询 |
| 历史记录与跨设备同步 | 支持 | 支持 | 不支持 | 不支持 |
| 内置 Web 管理界面 | 不支持 | 支持（`UI_ENABLED` 可关闭） | 不支持 | 不支持 |
| 部署运维 | 自备 VPS / Docker | 无服务器部署，个人用量通常在免费额度内 | 依赖外部服务 | 依赖外部服务 |

已完整对齐上游 `v3.3.5` 协议能力（详见 [docs/upstream-parity.md](docs/upstream-parity.md)）：

- **实时推送**：`/SyncClipboardHub` 支持 WebSocket（含 `skipNegotiation` 直连）、SSE 与长轮询，支持 `0x1E` 批量帧拆分，广播 `RemoteProfileChanged` 与 `RemoteHistoryChanged`。
- **WebDAV 与 Profile**：`/SyncClipboard.json`（含 `#477` `syncedAt` UTC `+00:00` 时间戳）、`/file/*`、`PROPFIND`、`MKCOL`。
- **历史记录全链路**：增删改查、分页与条件查询（`POST /api/history/query`）、统计、清空、冲突回填与 `Content-Length` 下载进度。
- **标签与标题（`#578` / `#619`）**：三态标签（`null` 未知、`[]` 显式清空、`string[]` 有标签）、可空 `title`（最长 256 字符、NFC 归一化）、`Tags` / `OnlyUntagged` / `SearchTitles` 查询过滤，以及 `GET /api/capabilities` 能力声明。
- **数据完整性与安全（`#413` / `#488`）**：`X-SyncClipboard-Transfer-Data-Hash` 落盘前 SHA-256 校验（异常返回 `422` ProblemDetails），拒绝 `GroupProfile` 压缩包中的绝对路径、`.`/`..`、反斜杠、盘符与 NUL 字节。

## 架构

```mermaid
flowchart LR
    C1["官方客户端 A"] -->|HTTP Basic| W
    C2["官方客户端 B"] -->|HTTP Basic| W
    C3["WebDAV 客户端"] -->|HTTP Basic| W
    B["浏览器"] -->|会话 Cookie / Basic| W
    B -.静态资源.-> AS["Workers Static Assets<br/>public/**"]

    subgraph W["Cloudflare Worker (Hono)"]
        AUTH["鉴权与限流"]
        DAV["WebDAV<br/>SyncClipboard.json / file/*"]
        API["官方 API<br/>/api/version /api/time /api/capabilities /api/history/*"]
        NEG["SignalR negotiate"]
        UI["Web UI API<br/>/ui/api/*"]
    end

    W --> D1[("D1 (SQLite)<br/>HistoryRecords / Meta / Folders")]
    W --> R2[("R2<br/>file/ 暂存 + history/ 持久化")]
    NEG --> DO["Durable Object<br/>SyncClipboardHub"]
    C1 <-->|WebSocket / SSE / LP| DO
    C2 <-->|WebSocket / SSE / LP| DO
    DAV -.广播.-> DO
    API -.广播.-> DO
    UI -.广播.-> DO
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C1
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C2
```

- **Worker + Hono（`src/index.ts`）**：HTTP Basic 鉴权、协议路径大小写归一、WebDAV、History API 与 `/ui/api/*`。
- **D1（`schema.sql`）**：存储 `HistoryRecords`、`Meta`（当前 Profile、清理游标、在线保留期覆盖）与 `Folders`。
- **R2（`src/storage.ts`）**：`file/` 存放暂存文件，`history/{Type}_{hash}/` 存放持久化历史附件。
- **Durable Object（`SyncClipboardHub`）**：单实例 SignalR Hub（WebSocket Hibernation API、SSE、长轮询）与按来源 IP 的认证失败限流。
- **Cron 触发器（`7,27,47 * * * *`）**：每 20 分钟执行保留期过期、条数裁剪、30 天硬删与孤儿 R2 目录回收。
- **Web UI（`web/` -> `public/ui/`）**：由 esbuild 打包，经 Workers Static Assets 提供，可通过 `UI_ENABLED` 关闭。

## 快速部署

### 方式一：GitHub Actions 自动部署（推荐）

1. Fork 本仓库。
2. 在 **Settings -> Secrets and variables -> Actions -> Secrets** 添加：
   - `CLOUDFLARE_API_TOKEN`（权限：`Account Settings:Read`、`Workers Scripts:Edit`、`D1:Edit`、`R2:Edit`）
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME`、`PASSWORD`（可选；若不配，部署后可用 `wrangler secret put` 手动设置）
3. 如需调整默认开关，在 **Actions -> Variables** 配置（见[配置变量](#配置变量)）。
4. 推送到 `master` 或手动运行 **Deploy** 工作流（`.github/workflows/deploy.yml`）。

工作流会自动创建或解析名为 `syncclipboard` 的 D1 数据库与 R2 桶、执行幂等建表与列迁移（`tools/migrate-d1.mjs --remote`）、部署 Worker 并做冒烟检查。仓库里的 `database_id` 仅为占位值，CI 运行时按库名注入且不回写仓库，后续 `Sync fork` 升级不会冲突；如需固定已有库可设 `D1_DATABASE_ID`，禁止自动建库可设 `D1_BOOTSTRAP=false`。

### 方式二：Wrangler CLI 手动部署

```bash
git clone https://github.com/leeefun/SyncClipboardCfServer.git
cd SyncClipboardCfServer
npm ci
npx wrangler login
npx wrangler d1 create syncclipboard
npx wrangler r2 bucket create syncclipboard
```

将输出的 `database_id` 填入 `wrangler.toml` 的 `[[d1_databases]]`（勿提交个人 UUID），然后初始化库、配置凭据并部署：

```bash
npx wrangler d1 execute DB --remote --file=./schema.sql
node tools/migrate-d1.mjs --remote   # 升级既有库时必跑，幂等
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
npm run deploy
```

> 请使用至少 8 位的高熵凭据；未配置 `USERNAME` 或 `PASSWORD` 时，认证默认失败关闭（返回 `500`）。

### 自定义域名、升级与备份

- **自定义域名**：若 `*.workers.dev` 在当前网络不稳定，可在 Cloudflare 控制台进入 Worker → **Settings -> Domains & Routes -> Add -> Custom Domain** 绑定自有二级域名（如 `clip.example.com`）。
- **版本升级**：GitHub Actions 用户直接 `Sync fork` 并触发部署即可；CLI 用户拉取代码后执行 `npm ci && node tools/migrate-d1.mjs --remote && npm run deploy`。`schema.sql` 仅对新库建表，**已有库升级新增列必须执行迁移脚本**。
- **数据备份**：`npx wrangler d1 export DB --remote --output=./backup.sql`。

## 客户端配置

从 [SyncClipboard Releases](https://github.com/Jeric-X/SyncClipboard/releases) 安装官方客户端，在设置中添加账号：

| 配置项 | 填写说明 |
| --- | --- |
| **类型** | 选 **`SyncClipboard`**（勿选 WebDAV，否则无实时推送与历史同步） |
| **服务器地址** | Worker 地址，如 `https://clip.example.com`（须带 `https://`，末尾不加斜杠） |
| **用户名 / 密码** | 与 Cloudflare Secrets 中的 `USERNAME` / `PASSWORD` 一致 |

服务端为单空间设计（与官方一致），相同凭据的设备共享同一剪贴板与历史；多用户隔离需部署独立 Worker。`/api/version` 按 `wrangler.toml` 返回 `3.3.0-beta1`，新特性由客户端通过 `GET /api/capabilities` 自动协商。

## Web UI 预览

浏览器访问 Worker 根路径会自动跳转至 `/ui/`，使用与客户端相同的用户名和密码登录。支持默认风格与三套主题（侧栏调色盘或快捷键 `t` 切换），均适配浅色、深色与跟随系统：

| 桌面列表（暖纸田园） | 记录详情 | 移动端列表 | 登录与错误提示 |
| :---: | :---: | :---: | :---: |
| ![桌面端历史列表](docs/images/theme-paper.png) | ![记录详情视图](docs/images/detail.png) | ![移动端历史列表](docs/images/list-mobile.png) | ![登录页与错误提示](docs/images/login-error.png) |

| 海岸暮色 | 暖纸田园 | 网点俱乐部 |
| :---: | :---: | :---: |
| ![海岸暮色](docs/images/theme-coast.png) | ![暖纸田园](docs/images/theme-paper.png) | ![网点俱乐部](docs/images/theme-pop.png) |

## 配置变量

运行时变量可在 GitHub Actions Variables、`wrangler.toml` `[vars]` 或本地 `.dev.vars` 中设置；部署变量仅用于 GitHub Actions。

| 变量 | 默认值 | 允许范围 / 取值 | 作用域 | 说明 |
| --- | --- | --- | --- | --- |
| `UI_ENABLED` | `true` | `true`, `false` | 运行时 | 启停 `/ui/*` 与 `/ui/api/*`。为 `false` 时 UI 返回 `404`，`GET /` 强制要求 Basic 认证且不跳转。 |
| `ENFORCE_STRONG_CREDENTIALS` | `false` | `true`, `false` | 运行时 | 为 `true` 时，弱凭据（`< 8` 位或常见默认值）直接返回 `500` 拒绝，而非仅打印告警。 |
| `MAX_SAVED_HISTORY_COUNT` | `1000` | `0..1000000` | 运行时 | 活跃未保护历史记录最大保留条数（`0` 为不限），可在 Web UI 维护面板在线覆盖。 |
| `HISTORY_RETENTION_MINUTES` | `0` | `0..5256000` | 运行时 | 按时间过期的保留窗口，单位分钟（`0` 为不限），可在 Web UI 维护面板在线覆盖。 |
| `MAX_REQUEST_BODY_BYTES` | `50331648` | `262144..67108864` | 运行时 | 单次请求体内存上限（默认 48 MiB，范围 256 KiB–64 MiB），用于守住 Worker 128 MiB 内存边界。 |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000` | `60000..86400000` | 运行时 | 认证失败统计窗口，单位毫秒（默认 15 分钟）。 |
| `AUTH_RATE_LIMIT_MAX_FAILURES` | `10` | `3..100` | 运行时 | 单 IP 在窗口内触发 `429` 封禁前的失败次数上限。 |
| `AUTH_RATE_LIMIT_BLOCK_MS` | `900000` | `60000..86400000` | 运行时 | 触发限流后的单 IP 封禁时长，单位毫秒（默认 15 分钟）。 |
| `AUTH_RATE_LIMIT_BURST_WARN` | `50` | `10..10000` | 运行时 | 窗口内全局失败次数超过该值时记录 `[security]` 告警日志（不全局阻断）。 |
| `D1_DATABASE_ID` | *(未设置)* | Cloudflare D1 UUID | 部署 | 将 CI 绑定到指定 D1 UUID，而非按 `database_name` 查找。 |
| `D1_BOOTSTRAP` | `true` | `true`, `false` | 部署 | 找不到同名 D1 库时是否由 CI 自动新建；设为 `false` 可快速失败。 |

`MAX_SAVED_HISTORY_COUNT` 与 `HISTORY_RETENTION_MINUTES` 在 Web UI 维护面板修改后会写入 D1 `Meta` 表立即生效，清空即回退至环境变量。

## 与官方服务端的差异、容量与安全

### 行为差异与平台限制

完整技术登记见 [docs/upstream-parity.md](docs/upstream-parity.md)，日常使用需注意以下差异：

| 方面 | 官方 C# 服务端 | 本项目（Cloudflare Workers） | 说明与建议 |
| --- | --- | --- | --- |
| 回收站恢复 | 软删时一并删除数据文件，无法恢复附件 | 软删保留 R2 数据文件，30 天内可连附件恢复 | 需立即释放空间可在 Web UI 点击彻底删除或清空回收站 |
| 单次上传与文本上限 | 无硬限制 | 请求体默认 48 MiB（最高 64 MiB，超限 413）；内联文本上限 1 MiB | 超 10,240 字符的文本自动转存 R2 文件流；勿为省 CPU 调小上传上限 |
| 文件夹压缩包（Group） | 全量解压无硬限；`v3.3.5` 起拒绝 `.`/`..` | 解压总量 ≤ 64 MiB、条目 ≤ 1,000、单条目 ≤ 24 MiB、膨胀比 ≤ 100:1；重复条目首见优先 | 官方客户端正常压缩包不会触发；防 zip 炸弹 OOM |
| 清理节奏 | 过期每 10 分钟；回收站与孤儿每 12 小时 | 每 20 分钟一轮（单批 500 条，256 KiB/阶段预算） | 调小保留期或大批量删除需等待数轮逐步收敛 |
| 数据迁移 | 本地 `history.db` | Cloudflare D1（表结构不同） | 不支持直接导入 `history.db`，换服后由客户端重新同步 |

### Cloudflare 免费额度要点

- **请求配额**：Free 计划每日 10 万次请求。单台常驻官方客户端每 10 秒探活（`PROPFIND /` + `GET /api/version`）约消耗 **17,280 次/天**（约 5.8 台常驻客户端触顶 `error 1027`）。Web UI 前台走 WebSocket 心跳（不计 Worker 请求，60 秒低频看门狗约 1,440 次/天），后台标签页切 30 秒轮询（约 2,900 次/天）。
- **内存与子请求**：Worker isolate 内存上限 128 MiB（Free 与 Paid 相同），48–64 MiB 上传上限用于给并发哈希计算留余量；请勿在 `wrangler.toml` 手动设置 `[limits] subrequests`，以免把内部清理所需的子请求额度钳低。
- **清理保护**：默认按 1,000 条上限裁剪；**收藏、置顶、收藏夹内、带标签与带标题**的记录默认受保护豁免（`HISTORY_RETENTION_MINUTES` 默认 `0`，需按时间清理请显式配置）。

### 内置安全防护

- **防暴力破解**：按**来源 IP** 限流（默认 15 分钟内失败 10 次封禁该 IP 15 分钟，返回 `429`），不按用户名封锁，避免被恶意换 IP 锁死账号；未带凭据访问未知路径同样计入。
- **传输与会话安全**：非本地明文 HTTP 自动 `301` 跳转 HTTPS 并带 HSTS；Basic 认证采用恒定时间字节比较；`/ui/api/*` 写操作校验 `Origin`、`Sec-Fetch-Site` 与 `SameSite=Strict` 会话 Cookie；静态资源配置 CSP、`nosniff` 与 `X-Frame-Options: DENY`。

## 本地开发与排障

需要 **Node.js 22+**（本地由 Miniflare 模拟 D1 / R2 / Durable Objects）：

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

修改 `web/` 前端源码时，另开终端运行 `npm run dev:web` 监听构建到 `public/ui/`。运行静态检查与全量测试（需保持本地 Worker 在 `127.0.0.1:8787` 运行）：

```bash
npm run check   # tsc (后端 + web/) + eslint
npm test        # 29 个测试套件（默认仅允许指向本机，远端需 ALLOW_REMOTE_TARGET=1）
```

### 日志与常见报错

实时看日志：`npx wrangler tail`（可加 `--status error` 或 `--search '[cleanup]'`），或在 Cloudflare 控制台 **Workers & Pages -> Observability** 查询近 7 天日志。常见前缀：`[cleanup]`（定时清理）、`[DO] broadcast`（SignalR 广播）、`[security]`（弱口令/突发失败告警）、`[HISTORY ...]`（上传校验拒绝或被忽略的查询条件）。

- **客户端红灯连不上**：核对 `https://` 前缀、凭据是否与 Secrets 一致，以及当前网络能否直连 `workers.dev`（被阻断请绑自定义域名）。
- **429 Too Many Requests**：同 IP 15 分钟内认证失败达 10 次，排查旧密码设备后等待封禁自动解除。
- **503 `d1_quota_exceeded`**：D1 免费每日读行数超限，UTC 00:00（北京时间 08:00）自动恢复，响应头 `Retry-After` 为剩余秒数。
- **413 Payload Too Large**：单次上传超过 `MAX_REQUEST_BODY_BYTES`（默认 48 MiB）。

## 项目结构与文档

```text
src/
├── index.ts            Worker 入口、鉴权与限流中间件、路由装配、Cron 调度
├── auth.ts             HTTP Basic 鉴权与恒定时间比较
├── rateLimit.ts        按来源 IP 的认证失败限流
├── requestLimits.ts    请求体大小限制与安全排空
├── pathCase.ts         协议路径字面段大小写归一
├── hash.ts             Text / File / Image / Group 哈希与安全路径校验
├── historyTags.ts      历史标签 NFC 归一化与 Unicode 校验
├── historyTitles.ts    历史标题 NFC 归一化与长度/字符校验
├── profile.ts          Profile 校验与错误原语
├── profileWrite.ts     PUT /SyncClipboard.json 编排（含 syncedAt）
├── profileHistory.ts   POST /api/history 编排与 R2 落盘前校验
├── db.ts               D1 访问层、instr 搜索、json_each 标签过滤与并发控制
├── storage.ts          R2 暂存与历史附件读写
├── cleanup.ts          Cron 保留期裁剪、条数限制与孤儿回收
├── routes/             WebDAV 与官方 /api/history/* 路由
├── ui/                 Web UI 后端 /ui/api/* 与 Cookie 会话管理
└── durable/            SignalR Hub（WebSocket / SSE / 长轮询与 0x1E 帧解析）
web/                    Web 界面 TypeScript 源码（esbuild 打包至 public/ui/）
tools/migrate-d1.mjs    线上/本地 D1 幂等列迁移与历史标签迁移脚本
schema.sql              D1 建表与索引定义
wrangler.toml           Cloudflare Worker 配置与绑定声明
test/                   29 个单元测试与实时 Worker E2E 测试套件
```

进一步阅读：

- [docs/design.md](docs/design.md) — 存储模型、R2 生命周期、Durable Object Hub、Cron 清理与免费额度约束
- [docs/protocol.md](docs/protocol.md) — HTTP / WebDAV / History API / SignalR 线协议与哈希细节
- [docs/upstream-parity.md](docs/upstream-parity.md) — `SyncClipboard v3.3.5` 逐项对齐矩阵与有意适配
- [docs/ui.md](docs/ui.md) — Web UI 后端 `/ui/api/*` 接口与会话模型
- [AGENTS.md](AGENTS.md) — 维护者与 Agent 工程规范

## 许可证与致谢

本项目采用 [MIT License](LICENSE)。协议行为、哈希算法与数据格式移植自 [SyncClipboard](https://github.com/Jeric-X/SyncClipboard)（Copyright © 2022 JericX，MIT 许可），原始版权声明保留在 [LICENSE](LICENSE) 中。

感谢 [SyncClipboard](https://github.com/Jeric-X/SyncClipboard)、[clipserver](https://github.com/ting1e/clipserver)、[Hono](https://hono.dev/)、[fflate](https://github.com/101arrowz/fflate)、[ASP.NET Core SignalR](https://github.com/dotnet/aspnetcore) 与 [Lucide Icons](https://lucide.dev/)。
