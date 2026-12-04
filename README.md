# SyncClipboardCfServer

> [English](README.en.md) | 中文

基于 Cloudflare Workers 的 TypeScript 实现的 [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) 官方服务端，与 SyncClipboard `v3.3.5` 客户端在协议层面兼容。用 TypeScript 重写、运行在 Cloudflare 边缘网络，依赖 D1 数据库、R2 对象存储与 Durable Objects；官方客户端无需任何修改，将服务器地址指向部署好的 Worker 即可使用实时剪贴板同步、历史记录查询与跨设备历史同步。

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## 概览

SyncClipboardCfServer 用 Cloudflare 上的无服务器边缘部署替代了原来的 ASP.NET Core 服务器：

- **Worker + Hono（`src/index.ts`）**：HTTP Basic 认证、协议路径大小写不敏感的归一化、WebDAV 兼容、History API，以及后端 `/ui/api/*` 路由。
- **Cloudflare D1（`schema.sql`）**：存储 `HistoryRecords`、`Meta`（当前 Profile、清理游标、运行时保留策略覆盖）和 `Folders`。
- **Cloudflare R2（`src/storage.ts`）**：将 WebDAV 暂存上传存于 `file/` 下，将持久化历史数据块存于 `history/{Type}_{hash}/` 下。
- **Durable Object（`SyncClipboardHub`）**：单实例的 SignalR 兼容 Hub，支持 WebSocket（Hibernation API）、Server-Sent Events 和长轮询，并作为权威来源的、基于 IP 的认证失败限流。
- **Cron 触发器（`7,27,47 * * * *`）**：在 Cloudflare 免费套餐的预算内执行保留期到期、按最大条数裁剪、30 天硬删除以及孤儿 R2 目录清理。
- **Web UI（`web/` -> `public/ui/`）**：可选的单页应用，由 esbuild 打包，通过 Workers Static Assets 提供（`UI_ENABLED` 开关控制）。

## 架构

```mermaid
flowchart LR
    C1["官方客户端 A"] -->|HTTP Basic| W
    C2["官方客户端 B"] -->|HTTP Basic| W
    C3["WebDAV 客户端"] -->|HTTP Basic| W
    B["浏览器"] -->|会话 Cookie 或 Basic| W
    B -.静态资源.-> AS["Cloudflare 静态资源<br/>public/**"]

    subgraph W["Cloudflare Worker（Hono）"]
        AUTH[鉴权中间件]
        DAV["WebDAV 端点<br/>SyncClipboard.json / file/*"]
        API["官方 API<br/>/api/time /api/version /api/history/*"]
        NEG["SignalR negotiate"]
        UI["Web 界面 API<br/>/ui/api/*"]
    end

    W --> D1[("D1<br/>历史记录与当前 Profile")]
    W --> R2[("R2<br/>file/ 暂存 + history/ 持久数据文件")]
    NEG --> DO["Durable Object<br/>SyncClipboardHub"]
    C1 <-->|WebSocket| DO
    C2 <-->|WebSocket| DO
    DAV -.广播.-> DO
    API -.广播.-> DO
    UI -.广播.-> DO
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C1
    DO -.RemoteProfileChanged / RemoteHistoryChanged.-> C2
```

- **Workers（Hono）**：处理 HTTP 路由、鉴权与文件流。
- **D1（SQLite）**：存储历史记录元数据、当前剪贴板状态（Profile）以及系统配置。
- **R2**：存储剪贴板附件数据。`file/` 作为暂存区，`history/` 存放持久化文件。
- **Durable Objects**：作为 SignalR Hub 维持 WebSocket 长连接，处理心跳并向所有在线客户端广播数据变更通知。
- **静态资源（Assets）**：托管 Web 历史管理界面，请求经 Worker 按 `UI_ENABLED` 判定后提供服务。

## 协议与功能差异

SyncClipboard 官方客户端支持三类服务端，能力不同：

| 能力 | 官方 C# 服务端 | 本项目（Cloudflare Workers） | WebDAV 存储 | S3 兼容存储 |
|---|---|---|---|---|
| 同步机制 | SignalR WebSocket 实时长连接 | SignalR WebSocket 实时长连接（Durable Objects） | 定时轮询 | 定时轮询 |
| 历史记录面板 | 支持 | 支持 | 不支持 | 不支持 |
| 历史记录跨设备同步 | 支持 | 支持 | 不支持 | 不支持 |
| 部署与运维要求 | 需要自备 VPS / Docker / 进程守护 | Cloudflare 无服务器部署，按量计费，个人用量通常在免费额度内 | 依赖现有 WebDAV 服务 | 依赖现有 S3 服务 |

本项目复刻了官方服务端的全部接口，包括 WebDAV 端点、SignalR Hub 与 `/api/history/*` 历史记录接口；并在此之上新增了内置的 Web 历史管理界面。部署完成后，在电脑或手机浏览器打开 Worker 地址，根路径会自动跳转至 Web 界面，使用与客户端相同的用户名和密码登录。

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

## 已知限制（会影响使用的行为差异）

协议接口与官方服务端逐条对齐；下表只列**普通使用中可能碰到的不同**（每条的技术依据与登记见 `docs/protocol.md` §10）：

| 方面 | 官方服务端 | 本项目（cfserver） | 影响与对策 |
| --- | --- | --- | --- |
| 删除后能否找回 | 移到回收站时**数据文件一并删除**，图片/文件删了就找不回来 | 数据文件跟着记录保留，回收站里可**连数据一起恢复**；30 天后才真正清理 | 好处是能恢复；代价是最多占 30 天存储。想立刻腾空间点「彻底删除 / 清空回收站」 |
| 单次上传大小 | 不限制 | 默认上限 **48 MiB**（可调到 64 MiB），超过返回 413 | 客户端默认单文件 20 MB，不受影响；确实要同步更大文件时调 `MAX_REQUEST_BODY_BYTES`（免费 cf 的限制） |
| 文件夹与大文本 | 不限制：压缩包全量解压，文本多长都收 | 压缩包：解压后总量 64 MiB、条目 1000 个、**单个条目 24 MiB**、膨胀比 100:1；单条内联文本 1 MiB | 超过上限时同步失败（返回 422 / 400）。官方客户端默认 20 MB 以内基本碰不到（免费 cf 的限制） |
| 历史清理节奏 | 过期记录每 10 分钟处理一次；回收站与孤儿文件每 12 小时一次 | 每 20 分钟跑一轮（三类一起做），单轮有资源预算，积压多时分多轮完成 | 调小保留期后记录不会立刻消失，最多等一轮（20 分钟）+ 若干轮；期间这些记录仍算活跃（免费 cf 的限制） |
| 访问不存在的地址 | 直接 404，不计入风控 | 未带凭据时返回 401，并**计入失败次数** | 同一 IP 15 分钟内失败 10 次会临时封锁 15 分钟（到期自动恢复）；正常使用不受影响 |
| 数据迁移 | 历史存在本机 `history.db` 文件里 | 历史存在 Cloudflare D1（两者表结构不同） | **不能直接把 `history.db` 导入**；换服务端后让客户端重新同步历史即可 |
| 第三方工具造的畸形压缩包 | 重复条目、`a` 与 `a/` 冲突、越界路径都在解压落盘时报错；`.`/`..` 这类路径按操作系统归一化后**接受** | 连续斜杠与重复条目按文件系统语义**只算一次**（首见优先）；`.`/`..`、反斜杠、盘符一律拒绝 | 官方客户端生成的压缩包不含这些形态；第三方工具的畸形包**可能同步失败**（越界形态），也可能被收下并算成"归一后的那一份"（连续斜杠/重复条目） |

## 快速部署（GitHub Actions）

1. Fork 本仓库。
2. 在 **Settings -> Secrets and variables -> Actions -> Secrets** 中配置：
   - `CLOUDFLARE_API_TOKEN`（权限：`Account Settings:Read`、`Workers Scripts:Edit`、`D1:Edit`、`R2:Edit`）
   - `CLOUDFLARE_ACCOUNT_ID`
   - `USERNAME` 和 `PASSWORD`（可选；若省略，可用 `npx wrangler secret put USERNAME` 和 `npx wrangler secret put PASSWORD` 手动设置）
3. （可选）在 **Settings -> Secrets and variables -> Actions -> Variables** 下配置部署开关（见[配置变量](#配置变量)）。
4. 推送到 `master` 或触发 **Deploy** 工作流（`.github/workflows/deploy.yml`）。

该工作流会自动解析或创建 D1 数据库（`syncclipboard`）和 R2 桶（`syncclipboard`）、应用 `schema.sql`、执行幂等的列/数据迁移（`tools/migrate-d1.mjs --remote`）、部署 Worker、在已配置时同步 Basic 认证密钥，并运行只读冒烟检查。

- **无需手填 `database_id`**：仓库里的 `database_id` 是占位值，部署时由 CI 在 runner 内按库名注入真实 id、不回写仓库，因此 `Sync fork` 同步上游不会破坏部署。
- **钉住 / 禁止自动建库**：想固定到某个库（保护已有数据）设 `D1_DATABASE_ID`；想禁止 CI 自动建库（缺库时报错而非建一个空库）设 `D1_BOOTSTRAP=false`。
- **PR 与部署解耦**：PR 触发「Quality」（typecheck + lint + 全部测试）；合并后只有真正影响部署产物的文件变化才触发「Deploy」，部署完成后 run 的 Summary 里会给出服务器地址。

## 手动部署（Wrangler CLI）

需要你先自行在 Cloudflare 建好 D1 数据库与 R2 桶，并把真实 `database_id` 填入 `wrangler.toml`。

1. **克隆并安装依赖**：

   ```bash
   git clone https://github.com/leeefun/SyncClipboardCfServer.git
   cd SyncClipboardCfServer
   npm ci
   ```

2. **登录 Cloudflare**：

   ```bash
   npx wrangler login
   ```

   浏览器会打开授权页；无图形界面的终端（如 SSH）可设置 `export CLOUDFLARE_API_TOKEN="你的Token"` 免交互。

3. **创建 D1 数据库与 R2 桶**：

   ```bash
   npx wrangler d1 create syncclipboard
   npx wrangler r2 bucket create syncclipboard
   ```

   将输出的 `database_id` 填入 `wrangler.toml` 的 `[[d1_databases]]` 配置块（不要提交个人 UUID）：

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "syncclipboard"
   database_id = "在这里粘贴你的 database_id"
   ```

4. **初始化线上 D1 表结构**（幂等）：

   ```bash
   npx wrangler d1 execute DB --remote --file=./schema.sql
   ```

   升级已有库时再跑迁移脚本补齐新增列（见下文「升级、迁移与数据备份」）：
   ```bash
   node tools/migrate-d1.mjs --remote
   ```

5. **设置访问凭据**：

   ```bash
   npx wrangler secret put USERNAME
   npx wrangler secret put PASSWORD
   ```

6. **部署**：

   ```bash
   npm run deploy
   ```

请使用高熵凭据（至少 8 个字符，不要使用 `admin`/`password` 之类的文档默认值）。若未设置 `USERNAME` 或 `PASSWORD`，服务器认证会以失败关闭方式返回 `500`。

### 域名绑定与网络访问

Cloudflare 默认分配的 `*.workers.dev` 域名在部分运营商网络下存在 DNS 污染或连接不稳。若官方客户端连接频繁超时，建议绑定自定义域名：

1. 在 Cloudflare 控制台准备一个托管在此账号下的域名。
2. 进入 Worker 详情页 →「Settings」→「Domains & Routes」→「Add」→「Custom Domain」。
3. 绑定一个二级域名（例如 `clip.yourdomain.com`）。
4. 在客户端与浏览器中将请求地址改为该自定义域名。

### 升级、迁移与数据备份

- **命令行部署升级**：拉取最新代码，执行 `npm ci && npm run deploy`。已有库新增列（如 `TransferDataHash`、`Title`）必须跑 `node tools/migrate-d1.mjs --remote`（幂等，可重复执行；`--local` 修本地库）。`schema.sql` 的 `CREATE TABLE IF NOT EXISTS` 只对新库生效，**老库加列必须跑迁移脚本**，否则新代码的写库会因缺列失败。
- **GitHub Actions 部署升级**：在 Fork 仓库点「Sync fork」同步上游，推送到 `master` 后自动触发重新部署（CI 已内置迁移步骤）。
- **数据备份**：历史保存在 D1，可用官方命令导出本地 SQL 备份：

  ```bash
  npx wrangler d1 export DB --remote --output=./backup.sql
  ```

## 客户端支持与配置

- **客户端**：前往官方发布页下载 [SyncClipboard Releases](https://github.com/Jeric-X/SyncClipboard/releases)（支持 Windows WinUI3/WPF、Android、macOS 等）。客户端无需修改，指向 Worker 地址即可。
- **版本伪装**：`/api/version` 固定返回 `3.3.0-beta1`（与上游基准一致），避免客户端版本检查拦截。标签（`#578`）、标题（`#619`）等 3.3.x 新特性需使用支持对应能力的客户端版本。

在各设备打开 SyncClipboard 客户端，进入设置添加账号：

| 配置项 | 填写内容与示例 |
| --- | --- |
| **类型** | 必须选择 **`SyncClipboard`**（勿选 WebDAV，WebDAV 走轮询，无法使用实时推送与历史面板） |
| **服务器地址** | 你的 Worker 地址，例如 `https://clip.yourdomain.com`（必须带 `https://`，末尾不要加斜杠或多余子路径） |
| **用户名** | 对应设置的 `USERNAME` 凭据 |
| **密码** | 对应设置的 `PASSWORD` 凭据 |

保存后客户端状态指示灯应变为就绪。服务端采用单空间设计（与官方服务端一致），配置相同地址与凭据的设备共享同一套剪贴板与历史；多用户独立使用需分别部署不同的 Worker 实例。

## 本地开发

需要 **Node.js 22+**（本地用 Miniflare 模拟 Cloudflare 运行时）。

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 execute DB --local --file=./schema.sql
npm run dev
```

启动前会自动构建 Web 界面。改 Web 界面源码（`web/`，TypeScript）时，另开一个终端运行 `npm run dev:web` 监听并重建到 `public/ui/`，刷新浏览器即可看到变化（界面结构见 [docs/ui.md](docs/ui.md)）。

在另一个终端中，针对本地 Worker（`http://127.0.0.1:8787`）运行类型检查、lint 和集成测试：

```bash
npm run check
npm test
```

如果你在 `.dev.vars` 中修改了 `USERNAME` 或 `PASSWORD`，运行 `npm test` 时需传入 `SYNC_USER` 和 `SYNC_PASS`。写库测试默认只允许指向本机（`test/support/target-guard.ts`），远端验证需显式设置 `ALLOW_REMOTE_TARGET=1`。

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

`MAX_SAVED_HISTORY_COUNT` 与 `HISTORY_RETENTION_MINUTES` 除在此设置外，也可在 Web 界面「维护面板」中在线修改：写入 D1 的 `Meta` 表并立即生效，无需重新部署；在界面中清空即恢复使用这里的变量值。四个 `AUTH_RATE_LIMIT_*` 属防暴力破解参数，通常保持默认即可（范围校验见 `src/rateLimit.ts` 的 `AUTH_RATE_LIMIT_RANGES`）。

## 容量与免费额度

下面只列当前仍会影响部署选择的结论。Cloudflare Free：每日 10 万次请求、CPU 为平均预算、isolate 内存 128 MiB。

### 请求量与免费额度

- 免费计划每日 10 万次请求。官方客户端后台常驻时每 10 秒一次探活，每次含 `PROPFIND /` 与 `GET /api/version` 两个请求，单客户端约 **17,280 次/天**，⇒ 约 **5.8 台**常驻客户端即触顶（`error 1027`）。
- 界面侧每次页面加载还会产生数十个静态资源请求（`run_worker_first` 让其同样经过 Worker），频繁刷新会明显加快消耗。

### Web 界面连接消耗

- **前台且 WebSocket 正常**：维持一条常驻长连接，轮询降级为 60 秒一次看门狗检查（约 1,440 次/天）；心跳走 Durable Objects，不计入 Worker 请求。
- **后台（标签页隐藏）**：前台 WebSocket 主动断开，改为 30 秒一次低频轮询（约 2,900 次/天）。

### 上传大小与并发内存

- 写端点对请求体拦截保护，默认上限 **48 MiB**，最大可放宽至 **64 MiB**；超出返回 413。
- 每个 isolate 内存 128 MiB 由并发请求共享；R2 无法原地重命名，上传需读入内存算哈希再落盘，限制在 48~64 MiB 是为预留内存、避免并发写入 OOM 导致其他请求 503。
- **不要因为部署在 Free 上就调小它**：48 MiB 是内存维度的结论（Free 与 Paid 内存同为 128 MiB）；Free 的 10 ms CPU 是平均预算且平台有 rollover CPU time（偶发越界不报错，持续越界才以 `error 1102` 终止）。调到 `2 MiB` 只会拒掉本可成功的同步。
- **大文本**：复制超过 10,240 字符的长文本时，服务端自动转存为数据流文件，客户端可完整同步全文。
- **文件夹（Group）压缩包**：解压总量 64 MiB、条目上限 1,000、单条目上限 24 MiB、解压膨胀比上限 100:1（详见「已知限制」）。
- **不要设置 `[limits] subrequests`**：Free 不能放宽额度，反而可能钳低到 Cloudflare 服务的子请求额度（清理按 800 次预算）；确需 `[limits]` 时只加 `cpu_ms`。

### 历史记录清理机制

后台 Cron Trigger 每 20 分钟执行一轮（`7,27,47 * * * *`），单批最多处理 500 条，单轮按行字节预算（256 KiB/阶段）收敛。**默认只按条数上限（1000 条，收藏/置顶/收藏夹内记录豁免）回收**；保留期默认 `0` = 不限制，需按时间清理要显式设置 `HISTORY_RETENTION_MINUTES`。软删记录连同数据进回收站，最长 30 天后硬删。一次性同步数千条历史或临时大幅缩短保留期时，超期记录不会立刻消失，需等待数轮清理（每轮 20 分钟）逐步回收，期间仍属活跃。积压大时建议升级 Workers Paid 或放宽 `[triggers]` 的 Cron 间隔；被平台终止的本轮在轮首已写心跳，因此部署信息里可见，只是会慢收敛。

## 安全机制

服务端存放剪贴板明文与附件，包含以下防护：

- **认证失败限速**：按**来源 IP** 计数，15 分钟内失败达 10 次封锁该 IP 15 分钟（返回 `429`）。**不按用户名封锁**——否则攻击者知道用户名换 IP 猜就能把所有人锁死；这类情况由全局失败量告警观察。未带凭据访问未知路径同样计入（协议端点一律要求认证）。
- **请求来源检查**：Web 界面写接口（`/ui/api/*`）校验 `Origin` 与 `Sec-Fetch-Site`，拦截跨站伪造请求。
- **传输加密**：非本地地址的明文 HTTP 自动 `301` 重定向至 HTTPS，响应头含 HSTS。
- **弱口令防护**：常见默认密码或长度 < 8 时于控制台告警；开启 `ENFORCE_STRONG_CREDENTIALS=true` 后命中弱密码的所有通道直接返回 `500`。
- **静态资源安全头**：声明 CSP、禁止 MIME 嗅探（`nosniff`）、禁止页面嵌套（`X-Frame-Options: DENY`）。

## 日志与排障

### 实时日志与历史查询

1. **实时日志流（CLI）**：

   ```bash
   npx wrangler tail
   ```

   可加过滤：只看报错 `npx wrangler tail --status error`；按关键字 `npx wrangler tail --search '[cleanup]'`。

2. **控制台历史日志**：Cloudflare 控制台 →「Workers & Pages」→ 当前 Worker →「Observability」，可按时间区间与状态筛选过去 7 天的调用与异常日志。

### 常见日志标识

- `[cleanup]`：后台清理任务运行信息（每阶段条数、批次、子请求消耗）。
- `[DO] broadcast`：SignalR Hub 处理状态变更与广播记录。
- `[security]`：弱口令警告或认证失败突发告警。
- `[HISTORY ...]`：历史上传被拒的具体原因（缺哈希、非法字符路径等）。
- `[HISTORY QUERY]`：查询中被忽略的过滤条件（时间字段解析失败时该条件失效，见 `docs/protocol.md` §10）。

### 常见问题排查

- **客户端连接失败、指示灯红色**：检查地址是否以 `https://` 开头；检查网络能否直连 `workers.dev`（有阻断则换自定义域名）；检查用户名/密码是否与 Cloudflare Secret 一致。
- **429 Too Many Requests**：触发防暴力破解限速（15 分钟内失败超过 10 次，封锁该 IP 15 分钟，只按 IP 不按用户名）；检查是否有设备用旧密码反复重试，封锁期结束自动解除。
- **503，内容 `d1_quota_exceeded`**：D1 免费计划每日读取行数超限，平台拒绝读请求直到 **UTC 0 点（北京时间 8 点）** 自动恢复，响应 `Retry-After` 为剩余秒数；可升级付费立即恢复。可在控制台「Storage & Databases → D1 → 你的库 → Metrics」看当天读行数。
- **413**：上传体积超过当前 `MAX_REQUEST_BODY_BYTES`（默认 48 MiB）。
- **历史清理有延迟**：清理每 20 分钟一轮、单批 500 条，删除量大或调小保留期时需等待数轮逐步回收。

## Web UI 预览

记录流与详情面板（桌面）、移动端列表、登录与错误提示：

![桌面端历史列表](docs/images/theme-paper.png)
![记录详情视图](docs/images/detail.png)
![移动端历史列表](docs/images/list-mobile.png)
![登录页与错误提示](docs/images/login-error.png)

**三套主题**（侧栏调色盘 / 快捷键 `t` / 登录页底部圆点切换并记忆），另有默认风格，均支持浅色/深色/跟随系统：

| 海岸暮色 | 暖纸田园 | 网点俱乐部 |
| :---: | :---: | :---: |
| ![海岸暮色：深蓝夜空与橙色落日](docs/images/theme-coast.png) | ![暖纸田园：米黄纸与层叠山丘](docs/images/theme-paper.png) | ![网点俱乐部：双色粗线波普](docs/images/theme-pop.png) |

## 项目结构

```
src/
├── index.ts            Worker 入口，路由装配、鉴权中间件与 Cron 调度
├── auth.ts             HTTP Basic 鉴权处理与常量时间防时序攻击比较
├── hash.ts             Text、File、Image、Group 数据的哈希计算（逐字节对齐官方实现）
├── profile.ts          剪贴板 Profile 的共享原语（校验、持久化、错误类型）
├── profileWrite.ts     PUT /SyncClipboard.json 写编排
├── profileHistory.ts   POST /api/history 写编排
├── db.ts               D1 数据库访问层与乐观并发控制
├── storage.ts          R2 对象存储读写、暂存区维护与孤儿文件回收
├── cleanup.ts          保留期裁剪、条数限制与孤儿清理后台任务
├── routes/             WebDAV 与官方 history 相关业务路由
├── ui/                 Web 界面服务端接口与会话管理
└── durable/            SignalR Hub（WebSocket 连接维持、心跳与广播）
web/                    Web 界面源码（TypeScript，esbuild 打包；见 docs/ui.md）
public/                 静态资源：robots.txt + _headers；public/ui/ 是 web/ 的构建产物（不进仓库）
schema.sql              D1 数据库建表与初始元数据语句
wrangler.toml           Cloudflare Worker 配置文件与绑定声明
test/                   测试套件（协议回归、UI、部署/迁移契约）
```

## 文档

- [docs/design.md](docs/design.md) — 架构、D1 schema、R2 生命周期、Durable Object Hub、Cron 清理以及 Cloudflare 免费套餐约束。
- [docs/protocol.md](docs/protocol.md) — 线路协议规范（Basic 认证、WebDAV、History API、SignalR、序列化与哈希）。
- [docs/upstream-parity.md](docs/upstream-parity.md) — 针对 `Jeric-X/SyncClipboard` `v3.3.5` 的对照矩阵以及针对 Workers 的有意适配。
- [docs/ui.md](docs/ui.md) — Web UI 后端 `/ui/api/*` 端点、Cookie 会话模型、CSRF 防御以及 `UI_ENABLED` 行为。
- [AGENTS.md](AGENTS.md) — 维护者与 Agent 的开发规则。

## 许可证

[MIT LICENSE](LICENSE)。

本项目是 SyncClipboard 服务端协议的独立重实现，其中协议行为、哈希算法与数据格式定义移植自 [SyncClipboard](https://github.com/Jeric-X/SyncClipboard)（Copyright © 2022 JericX，MIT 许可），原始版权声明已在 [LICENSE](LICENSE) 中保留。

## 致谢

- [SyncClipboard](https://github.com/Jeric-X/SyncClipboard) —— 客户端与服务端协议定义
- [clipserver](https://github.com/ting1e/clipserver) —— 同类服务端的参考实现与 Web 历史界面灵感来源
- [Hono](https://hono.dev/) —— 轻量 Workers Web 框架
- [fflate](https://github.com/101arrowz/fflate) —— 纯 JS zip 流式解压（Workers 内存安全兼容）
- [Microsoft ASP.NET Core SignalR](https://github.com/dotnet/aspnetcore) —— 实时推送协议规范与测试套件通信基准
- [Lucide Icons](https://lucide.dev/) —— Web 管理界面的内嵌极简 SVG 矢量图标
