# ClankerMux CF

部署在 Cloudflare Workers 上的多账户 LLM API 网关：统一管理上游 Key 池，提供 OpenAI / Anthropic 兼容代理、故障转移、熔断恢复、并发准入、用量统计和 Web 管理面板。

## 特性

- **多协议代理**：`/wire/openai/*`、`/wire/anthropic/*`，支持普通 JSON 与 SSE 流式响应。
- **负载均衡**：FEFO、least-busy、round-robin、session、priority；支持会话粘性和策略模拟。
- **高可用**：首字节超时、故障转移、429/529 熔断、单飞恢复探测、指数退避；也可一键切到「永不熔断模式」（只换 key，不隔离账户）。
- **并发控制**：按账户设置 `max_concurrent`，由分片 Durable Object 管理在途槽位。
- **低开销记账**：响应后通过 `waitUntil` 异步写日志；用量、计数、请求日志合并成 Durable Object 的一次 `record` 命令。用量按上游风格归一化：OpenAI 的 `prompt_tokens` 含 `cached_tokens`，扣缓存后 `total_tokens` 与上游返回一致，计费按扣缓存口径。
- **下游 API Key 模块**：随机生成 `cmk-` 前缀的下游 key，可限制可用模型、每分钟请求数（RPM）和 token 用量（缓存读取不计费；账户预算窗口 5h/weekly 同口径按扣缓存累计）。
- **管理面板**：账户、策略、模型、用量、请求日志、熔断状态和下游 API Key 集中管理。
- **日志维护**：可按设置关闭请求日志；支持导出、清理及每天 02:00 UTC 自动裁剪。

- **站点路径迁移（2026-12-19）**：根路径 `/` 与 `/index.html` 一律空体 403 拒绝（不返回页面、不重定向、不转发给 ASSETS）；管理面板只走 `/main`、`/key`、`/apikey` 三个子路径入口，`/assets/*` 照常提供构建产物；未知路径与未知 `/api/*` 返回 404（不再被静态 catch-all 吞成 200 HTML）。

## 架构

| 组件 | 用途 |
| --- | --- |
| Cloudflare Worker + Hono | 代理、管理 API、鉴权、策略调度 |
| Durable Object `StateStore` | 账户、设置、用量窗口、请求日志、计数、熔断、并发槽；单实例单 blob（替代 D1，见下方迁移说明） |
| DO 实例名 | 默认 `state`，可用 var `STATE_DO_NAME` 覆盖。注意：DO 实例带 5s alarm 循环，**永不 idle 逐出，也不会随新部署升级代码版本**；当实例卡在旧版本（新功能不生效）时，改用新实例名 + `STATE_LEGACY_NAME` 指向旧实例，首启自动拷一份 blob 过来（2026-12-13 线上实例卡版本的修复） |
| Workers Assets | 托管 Vite + React 管理面板（前端入口走 `/main`、`/key`、`/apikey`，资源走 `/assets/*`） |
| GitHub Actions | 类型检查、前端构建、Worker 部署 |

正常代理热路径 0 次 DO 调用：worker 侧对设置（3s）、账户（5s）、用量（30s）做 TTL 缓存 + serve-stale 兜底；只有熔断变更、停机恢复或并发准入时才访问 DO。

## 环境要求

- Node.js 20+
- npm
- Cloudflare 账户（仅部署时需要）
- Wrangler（项目已锁定开发依赖，无需全局安装）

## 本地运行

```bash
git clone https://github.com/<你的GitHub用户名>/clankermux-cf.git
cd clankermux-cf
npm ci

# 本地回归 (Node 直驱 worker 源码, 不依赖 workerd / D1 / DO)
npm run test:local

# 同时启动 Worker 与前端开发服务器
npm run dev
```

也可以先构建前端，再用单个 workerd 进程预览完整应用：

```bash
npm run build:web
npm run preview
```

`wtest.toml` 是不带前端 Assets 的本地验证配置，可用于仅验证 Worker 与 Durable Object：

```bash
npx wrangler dev --config wtest.toml --local
```

## 测试与检查

```bash
npm run typecheck       # TypeScript 类型检查
npm run test:local      # Node harness 回归，不依赖真实 workerd
npm run test:local:baseline
npm run build:web       # 构建管理面板
npx wrangler deploy --dry-run --outdir tmp-dry
```

本地回归覆盖代理主路径、SSE 记账、429/529 故障转移、熔断恢复、永不熔断模式、下游 API Key（生成/模型白名单/RPM/token 配额/缓存不计费）、用量窗口滚动、记账口径统一（扣缓存，账户窗口与 key 计费同口径）、请求环上限、并发记账、DO 落盘与重启恢复、DO 故障降级、站点路径迁移（根路径 403 / 子路径入口 / 未知 404）等场景。当前为 **119 passed / 0 failed**。

## 部署

### 1. 首次部署

```bash
npm run deploy
```

部署后首次请求会自动创建 Durable Object 空状态；在面板里添加上游账户即可开始使用。如果要把旧 D1 的数据搬过来，按下面的「D1 → Durable Object 迁移」执行。

### 2. 手动部署

```bash
npm run deploy
```

该命令等价于：

```bash
npm run build:web
npx wrangler deploy
```

部署后可在 Cloudflare Dashboard 的 **Workers 和 Pages → clankermux-cf → 域** 中绑定自定义域名。

### 3. GitHub Actions 自动部署

工作流：[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)。推送到 `main` 或在 Actions 页手动运行 `Deploy` 都会触发。

在 **Settings → Secrets and variables → Actions → Repository secrets** 添加：

| Secret | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token；建议使用 Edit Cloudflare Workers 模板，并确保对目标账户有 Workers + Durable Objects 权限 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID，可在 Dashboard 域名或账户首页找到 |

> **注意**：当前工作流没有声明 `environment`，因此必须添加到 **Repository secrets（仓库机密）**。只添加 Environment secrets（环境机密）不会注入此工作流。

CI 依次执行：

1. `npm ci`
2. `npx tsc --noEmit`
3. `npm run build:web`
4. `npx wrangler deploy`

缺少 Secrets 时不要修改代码来绕过；补齐仓库机密后选择 **Re-run failed jobs** 即可。

## 配置与鉴权

### 管理 API

在 Cloudflare Worker 的环境变量或 Secrets 中设置：

| 变量 | 说明 |
| --- | --- |
| `DASHBOARD_PASSWORD` | 可选。设置后，管理 API 和面板需要认证；留空则管理接口开放，不建议公网留空 |
| `DEFAULT_PROVIDER` | 可选，默认上游 provider |

认证时二选一：

```http
Authorization: Bearer <DASHBOARD_PASSWORD>
```

或：

```http
x-admin-token: <DASHBOARD_PASSWORD>
```

公开健康检查 `/health`、`/api/health` 不需要认证。代理端点与管理 API 的认证相互独立，上游请求头会按 provider 重新生成，不会把客户端的上游 Key 原样转发。

### 策略与日志

通过 `PUT /api/settings` 更新运行设置，例如：

```json
{
  "strategy": "fefo",
  "session_affinity_hours": 24,
  "first_byte_timeout_seconds": 60,
  "request_logging_enabled": true
}
```

`request_logging_enabled=false` 时停止记录新请求日志，但 token 用量窗口仍会继续累计。

### 永不熔断模式

`circuit_breaker_mode`（设置项，默认 `on`；也可用环境变量 `CIRCUIT_BREAKER_MODE`）控制熔断总开关：

- `on`：默认行为。429/529 与首字节超时会 `penalize` 该账户（写 `rate_limited_until` + DO 熔断记录），cooldown 内不再选中，到期后单飞探测恢复。
- `off`：**永不熔断**。代理不写 `paused` / `rate_limited_until` / DO 熔断记录，账户不会因上游拥塞被隔离；遇到 429/529/超时仍在同一请求内 failover 换下一个 key，记账与统计不变。适合 key 多、想全靠轮换硬扛上游限流的场景。

切换即时生效（沿用设置 3s TTL 缓存 + 写后失效）。手动暂停（面板「暂停」按钮）不受此开关影响，仍会尊重。注意：关闭熔断后，单个持续 429 的 key 会在每次请求中被优先尝试一次再换 key，上游往返略增。

### 下游 API Key（Key 模块）

给「用了你的网关的人」发的 key。与代理转发的池内上游 key 完全分开：池内 key 给上游用，这里管下游调用方。

- **随机生成**：面板「API Key」页创建，明文只在创建响应里出现一次（形如 `cmk-` + 32 位 base62），之后一律脱敏显示。
- **模型限制**：`allowed_models` 留空 = 不限制；填了则只放行列表内模型（白名单外返回 403 `model not allowed`）。
- **RPM 限制**：`rpm_limit` = 0 表示不限；>0 时按 60 秒滑动窗口限流，超了返回 429 `rate_limited` + `retry_after`（秒）。窗口时间戳存在 DO 里，重启不丢。
- **Token 用量**：`token_quota` = 0 表示不限；>0 时累计「非缓存」token（`total_tokens` 减去缓存读取部分，缓存写入照算），请求前已用量达到配额即返回 429 `quota_exceeded`。被拒（401/403/429）和失败的请求不计用量。账户预算窗口（5h/weekly）同样按扣缓存后口径累计。

调用时带上 key（两种都认）：

```bash
curl https://<你的域>/wire/openai/v1/chat/completions \
  -H "x-clankermux-key: cmk-xxxxxxxx" \
  # 或 -H "authorization: Bearer cmk-xxxxxxxx"
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}'
```

新增设置 `api_key_required`（默认 `false`）：`false` 时没带 key 一律放行（兼容旧客户端）；`true` 时缺 key 直接 401。管理接口（`/api/keys` 等）仍走 `x-admin-token`，与下游 key 无关。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/keys` | 列表（脱敏） |
| `POST` | `/api/keys` | 创建，返回 `{key, plaintext}` |
| `PUT` | `/api/keys/:id` | 改 `name` / `allowed_models` / `rpm_limit` / `token_quota` / `disabled` / `notes` |
| `DELETE` | `/api/keys/:id` | 删除 |
| `POST` | `/api/keys/:id/reset-usage` | 清零用量与 RPM 窗口 |


```bash
curl -X PUT https://<host>/api/settings -H "x-admin-token: $PASS" -H 'content-type: application/json' \
  -d '{"circuit_breaker_mode":"off"}'
```

## D1 → Durable Object 迁移（2026-12）

背景：D1 免费版每日行读配额在 2026-12-12 耗尽，`/wire` 出现 502。存储整体迁移到单个 Durable Object（name = `state`）：

- 单实例、单 blob：`accounts / settings / usage / requests(环形 300) / counters`；冷启动 `blockConcurrencyWhile` 读 1 行，alarm 5s + 内联节流（≤4 写/秒）落盘。
- worker 侧 TTL 缓存（设置 3s / 账户 5s / 用量 30s）+ serve-stale + `FALLBACK_ACCOUNTS` 兜底：DO 不可用时 `/wire` 仍能服务。
- 记账 1 个 `record`、处置 1 个 `penalize`，热路径 0 DO 调用；面板统计缓存 5 分钟，避免聚合查询打爆存储。

把旧 D1 数据搬过来（一次性，需要 Cloudflare API token，别把 token 写进仓库）：

```bash
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
export D1_DATABASE_ID=...
npm run migrate:d1            # dry-run：打印 accounts/settings/usage/requests 行数与 blob 大小
npm run migrate:d1 -- --apply # 写 local-test/state-bootstrap.json
```

已上线的 worker（DO 实例已被外部流量持续唤醒，不会 idle 逐出，`seq` 也已被记账写过 >0）不能用
`STATE_BOOTSTRAP` 冷启动导入 —— `load()` 的导入条件是 `seq === 0 && accounts 为空`。
改用一次性导入端点 `POST /api/admin/import`（独立鉴权，不碰面板密码）：

```bash
TOKEN=$(openssl rand -hex 24)
wrangler secret put STATE_IMPORT_TOKEN   # 粘贴 $TOKEN
npm run deploy                          # 导入端点只在配置了该 secret 时存在
curl -X POST https://<domain>/api/admin/import \
  -H 'content-type: application/json' -H "x-import-token: $TOKEN" \
  --data @local-test/state-bootstrap.json
wrangler secret delete STATE_IMPORT_TOKEN
```

`/api/admin/import` 行为：整体覆盖 DO blob（accounts/settings/usage/requests 环形 300 条/counters）
并立即落盘 + 清 worker 读缓存；未配置 token 返回 404，token 不符返回 401，blob 无 accounts 返回 400。
导入后 `wrangler tail` 里应看到 `/wire` 从 503 `no accounts configured` 变成上游响应。

> `state-bootstrap.json` 含明文上游 Key，导入后从工作区删除，不要提交。

## 使用示例

健康检查：

```bash
curl https://clankermux.example.com/health
```

OpenAI 兼容代理：

```bash
curl https://clankermux.example.com/wire/openai/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role":"user","content":"你好"}]
  }'
```

管理接口（设置密码后）：

```bash
curl https://clankermux.example.com/api/accounts \
  -H "x-admin-token: $DASHBOARD_PASSWORD"
```

## 站点路径与根路径访问策略

管理面板原通过根路径 `/` 访问，现迁到子路径入口（同一构建产物，无需改构建配置）：

| 路径 | 行为 |
| --- | --- |
| `/`、`/index.html`、`/?x=1` | 空体 **403**。不返页面、不 301/302、不转发给 ASSETS/上游，不产生后端应用日志 |
| `/main`、`/key`、`/apikey` | 面板页面入口（返回同一份 `index.html`） |
| `/assets/*` | 前端构建产物（JS/CSS） |
| 其他未知路径、未知 `/api/*` | 404 空体（未知 `/api/*` 不再被静态 catch-all 吞成 200 HTML） |
| `/api/*`、`/wire/*`、`/health` | 行为不变 |

配置层面：`wrangler.toml` 的 `[assets]` 必须设 `run_worker_first = true`（配 `html_handling = "none"`、`not_found_handling = "none"`），否则静态资产层会在 Worker 之前直接响应 `/index.html`（`/` 会 200 返回页面、`/index.html` 会 307 跳到 `/`），Worker 里的 403 根本不生效——2026-12-19 部署后线上复现过，加上该配置后 `/` 才稳定返回 403 空体。注意：Cloudflare 边缘仍然会先收到 TCP/HTTP 请求，所谓「不产生请求」只能做到「进入后端应用前拒绝」。

**「不产生请求」的层级说明**：Worker/边缘层只能做到「请求到达边缘后、在进入后端应用之前拒绝」（403 空体，应用日志无记录）；要网络层完全不产生请求，只能 DNS 不解析根域名、防火墙丢弃或停止监听 —— 但域名必须子路径可用，所以 DNS 不能停，根路径 403 已经是最干净的实现方式。若使用 Nginx/网关前置，用 `location = / { return 403; }`（空体）即可，同样不给后端日志。
## 主要 API

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health`、`GET /api/health` | 健康检查 |
| `GET/POST /api/accounts` | 账户列表、创建账户 |
| `PUT/DELETE /api/accounts/:id` | 更新、删除账户 |
| `POST /api/accounts/:id/test` | 测试上游账户 |
| `POST /api/accounts/:id/circuit/reset` | 清除单账户熔断 |
| `POST /api/accounts/:id/resume` | 恢复被暂停账户 |
| `GET/PUT /api/settings` | 读取、更新策略与运行设置 |
| `GET /api/models` | 聚合上游模型 |
| `POST /api/models/refresh` | 强制刷新模型缓存 |
| `GET /api/stats` | 请求统计 |
| `GET/DELETE /api/requests` | 查询、清空请求日志 |
| `GET /api/requests/export` | 导出请求日志 |
| `POST /api/strategy/simulate` | 模拟策略选择 |
| `GET /api/circuits` | 查看所有分片的熔断状态 |
| `GET` / `POST` `/api/keys` | 下游 API Key 列表 / 创建 |
| `PUT` / `DELETE` `/api/keys/:id` | 改 / 删下游 key |
| `POST` `/api/keys/:id/reset-usage` | 清空该 key 用量与限流窗口 |
| `POST /api/reset-all` | 清空用量与熔断状态 |
| `POST /api/logs/prune` | 手动裁剪旧日志 |
| `ALL /wire/openai/*` | OpenAI 兼容代理 |
| `ALL /wire/anthropic/*` | Anthropic 兼容代理 |

## 性能优化记录

以下数据来自本地 Node harness 与真实 workerd 冒烟验证，不是生产环境 SLA：

| 指标 | 优化前 | 当前 |
| --- | ---: | ---: |
| 每请求状态读（DO/缓存） | 6.0–7.0（D1） | 0.0（TTL 缓存） |
| 正常热路径每请求 DO 调用 | 2.0 | 0.0 |
| 25ms 状态写延迟对 TTFB 的影响 | +57～+80ms（D1） | 约 -2～-14ms（异步记账不进等待路径） |
| 本地回归 | 基线存在失败项 | 30 passed / 0 failed |

关键实现：

- JSON 响应只解析一次，SSE 用 `TransformStream` tee 透传，不为记账阻塞首 chunk。
- 记账通过 `execCtx.waitUntil` 移出客户端等待路径。
- 全池状态读合并为一次 `state_get`；账户、设置、用量使用短 TTL 缓存 + serve-stale 兜底。
- 用量写入合并进一次 `record` 命令：同一 5 小时窗口累加、跨窗口清零，避免并发丢失更新；落盘由 alarm(5s) + 内联防抖(≥1s 间隔) 双保险，配置类变更（账户/key/设置）立即落盘不受节流。
- 模型列表刷新使用 single-flight + `Promise.allSettled`，单个坏上游不会拖垮面板。

## 目录结构

```text
.
├── src/
│   ├── api/               # 管理 API、鉴权与账户加密
│   ├── lib/               # StateStore DO 客户端、缓存、降级兜底
│   ├── proxy/             # 上游转发、流式透传、故障转移、记账
│   ├── strategies/        # 负载均衡与可用性判断
│   ├── state-store-do.ts
│   └── index.ts           # Worker 入口
├── web/                   # React + Vite 管理面板
├── local-test/migrate-d1.mjs # 一次性 D1 → state blob 迁移脚本
├── local-test/            # Node 回归 harness 与 stub 上游
├── scripts/               # 本地辅助脚本
├── .github/workflows/     # 自动部署
├── wrangler.toml          # 部署配置
└── wtest.toml             # 本地 workerd 验证配置
```
