# ClankerMux CF

[![Deploy](https://github.com/JFHSHX/clankermux-cf/actions/workflows/deploy.yml/badge.svg)](https://github.com/JFHSHX/clankermux-cf/actions/workflows/deploy.yml)

部署在 Cloudflare Workers 上的多账户 LLM API 网关：统一管理上游 Key 池，提供 OpenAI / Anthropic 兼容代理、故障转移、熔断恢复、并发准入、用量统计和 Web 管理面板。

当前部署：**[https://jfhshx.us.kg/](https://jfhshx.us.kg/)**

## 特性

- **多协议代理**：`/wire/openai/*`、`/wire/anthropic/*`，支持普通 JSON 与 SSE 流式响应。
- **负载均衡**：FEFO、least-busy、round-robin、session、priority；支持会话粘性和策略模拟。
- **高可用**：首字节超时、故障转移、429/529 熔断、单飞恢复探测、指数退避。
- **并发控制**：按账户设置 `max_concurrent`，由分片 Durable Object 管理在途槽位。
- **低开销记账**：响应后通过 `waitUntil` 异步写日志；token 用量使用一条原子 D1 UPSERT 累加。
- **管理面板**：账户、策略、模型、用量、请求日志和熔断状态集中管理。
- **日志维护**：可按设置关闭请求日志；支持导出、清理及每天 02:00 UTC 自动裁剪。

## 架构

| 组件 | 用途 |
| --- | --- |
| Cloudflare Worker + Hono | 代理、管理 API、鉴权、策略调度 |
| D1 | 账户、设置、用量窗口、请求日志 |
| Durable Object `PoolState` | 熔断、单飞探测、并发槽；按 accountId 哈希到 16 个分片 |
| Workers Assets | 托管 Vite + React 管理面板 |
| GitHub Actions | 类型检查、前端构建、Worker 部署、D1 远程迁移 |

正常代理热路径不调用 Durable Object；只有熔断、恢复探测或启用并发限制时才访问对应账户的分片。

## 环境要求

- Node.js 20+
- npm
- Cloudflare 账户（仅部署时需要）
- Wrangler（项目已锁定开发依赖，无需全局安装）

## 本地运行

```bash
git clone https://github.com/JFHSHX/clankermux-cf.git
cd clankermux-cf
npm ci

# 初始化本地 D1
npx wrangler d1 migrations apply clankermux --local

# 同时启动 Worker 与前端开发服务器
npm run dev
```

也可以先构建前端，再用单个 workerd 进程预览完整应用：

```bash
npm run build:web
npm run preview
```

`wtest.toml` 是不带前端 Assets 的本地验证配置，可用于仅验证 Worker、D1 和 Durable Object：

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

本地回归覆盖基本代理、异步记账、429 故障转移、SSE 首 chunk 透传、缓存失效、模型单飞、并发用量原子累加等场景。当前为 **30 passed / 0 failed**。

## 部署

### 1. 准备 D1

`wrangler.toml` 已包含本项目的 `database_name` 和 `database_id`。如果你在其他 Cloudflare 账户部署，请创建自己的数据库并替换这两个值：

```bash
npx wrangler login
npx wrangler d1 create clankermux
npx wrangler d1 migrations apply clankermux --remote
```

### 2. 手动部署

```bash
npm run deploy
```

该命令等价于：

```bash
npm run build:web
npx wrangler deploy
```

首次部署或数据库结构有更新时，再执行：

```bash
npx wrangler d1 migrations apply clankermux --remote
```

部署后可在 Cloudflare Dashboard 的 **Workers 和 Pages → clankermux-cf → 域** 中绑定自定义域名。

### 3. GitHub Actions 自动部署

工作流：[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)。推送到 `main` 或在 Actions 页手动运行 `Deploy` 都会触发。

在 **Settings → Secrets and variables → Actions → Repository secrets** 添加：

| Secret | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token；建议使用 Edit Cloudflare Workers 模板，并确保对目标账户有 D1 编辑权限 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID，可在 Dashboard 域名或账户首页找到 |

> **注意**：当前工作流没有声明 `environment`，因此必须添加到 **Repository secrets（仓库机密）**。只添加 Environment secrets（环境机密）不会注入此工作流。

CI 依次执行：

1. `npm ci`
2. `npx tsc --noEmit`
3. `npm run build:web`
4. `npx wrangler deploy`
5. `npx wrangler d1 migrations apply clankermux --remote`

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

## 使用示例

健康检查：

```bash
curl https://jfhshx.us.kg/health
```

OpenAI 兼容代理：

```bash
curl https://jfhshx.us.kg/wire/openai/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role":"user","content":"你好"}]
  }'
```

管理接口（设置密码后）：

```bash
curl https://jfhshx.us.kg/api/accounts \
  -H "x-admin-token: $DASHBOARD_PASSWORD"
```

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
| `POST /api/reset-all` | 清空用量与熔断状态 |
| `POST /api/logs/prune` | 手动裁剪旧日志 |
| `ALL /wire/openai/*` | OpenAI 兼容代理 |
| `ALL /wire/anthropic/*` | Anthropic 兼容代理 |

## 性能优化记录

以下数据来自本地 Node harness 与真实 workerd 冒烟验证，不是生产环境 SLA：

| 指标 | 优化前 | 当前 |
| --- | ---: | ---: |
| 每请求 D1 读 | 6.0–7.0 | 2.1 |
| 正常热路径每请求 DO 调用 | 2.0 | 0.0 |
| 25ms D1 写延迟对 TTFB 的影响 | +57～+80ms | 约 -2～-14ms（噪声范围内） |
| 本地回归 | 基线存在失败项 | 30 passed / 0 failed |

关键实现：

- JSON 响应只解析一次，SSE 用 `TransformStream` tee 透传，不为记账阻塞首 chunk。
- 记账通过 `execCtx.waitUntil` 移出客户端等待路径。
- 全池用量用一次 `IN` 查询批量读取；账户和设置使用短 TTL 缓存。
- 用量写入使用原子 UPSERT，同一 5 小时窗口累加、跨窗口重置，避免并发丢失更新。
- DO 按 accountId 稳定哈希为 `pool-a`～`pool-p` 共 16 个分片，消除全池单实例串行点。
- 模型列表刷新使用 single-flight + `Promise.allSettled`，单个坏上游不会拖垮面板。

## 目录结构

```text
.
├── src/
│   ├── api/               # 管理 API、鉴权与账户加密
│   ├── lib/               # D1、缓存、Durable Object 客户端
│   ├── proxy/             # 上游转发、流式透传、故障转移、记账
│   ├── strategies/        # 负载均衡与可用性判断
│   ├── state-durable-object.ts
│   └── index.ts           # Worker 入口
├── web/                   # React + Vite 管理面板
├── schema/migrations/     # D1 迁移
├── local-test/            # Node 回归 harness 与 stub 上游
├── scripts/               # 本地辅助脚本
├── .github/workflows/     # 自动部署
├── wrangler.toml          # 部署配置
└── wtest.toml             # 本地 workerd 验证配置
```
