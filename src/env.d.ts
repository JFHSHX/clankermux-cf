// Worker 运行时环境类型定义 (bindings)
import type { DurableObjectNamespace, ExecutionContext } from '@cloudflare/workers-types';

export type Env = {
  /** 全量状态 DO (账户/设置/用量/日志/计数) — 替代 D1 (2026-12-13 迁移) */
  STATE_STORE: DurableObjectNamespace;
  /** DO 实例名 (默认 'state')。换名 = 换实例: 用于「实例卡在旧代码版本」时切到新代码 */
  STATE_DO_NAME?: string;
  /** 旧 DO 实例名: 新实例首启且存储为空时, 从它拷一份 blob 过来 (一次性迁移) */
  STATE_LEGACY_NAME?: string;
  ASSETS: Fetcher;
  // 可选配置 (vars / secrets)
  DASHBOARD_PASSWORD?: string;
  DEFAULT_PROVIDER?: string;
  UPSTREAM_OPENAI?: string;
  UPSTREAM_ANTHROPIC?: string;
  // ---- 默认轮换策略 ----
  STRATEGY?: string;
  /** 熔断总开关: 'on' (默认) | 'off' = 永不熔断模式。运行时可由设置 circuit_breaker_mode 覆盖 */
  CIRCUIT_BREAKER_MODE?: string;          // fefo | roundrobin | weighted | session
  LB_SESSION_DURATION_HOURS?: string;
  // ---- 首字节超时 (秒): 上游超过该时间未返回响应头则换 key 重试, 默认 60 ----
  TIMEOUT_FIRST_BYTE_SECONDS?: string;
  // ---- 降级兜底账户 (JSON 数组 of Account) ----
  // DO 读不可用且无 last-good 缓存时, /wire 用它继续服务。
  // 用 `wrangler secret put FALLBACK_ACCOUNTS` 注入; 内容与 accounts 行同构的子集。
  FALLBACK_ACCOUNTS?: string;
  // ---- 部署 bootstrap (一次性) ----
  // 迁移脚本生成的 state blob JSON (<5KB): DO 冷启动且存储为空时导入, 之后删除该 secret。
  STATE_BOOTSTRAP?: string;
  // ---- 一次性导入 token (D1 → DO 迁移) ----
  // POST /api/admin/import 的独立鉴权: 迁移脚本只掌握这个一次性 secret,
  // 不碰面板密码。导入完成后删除该 secret, 端点随之失效 (404)。
  STATE_IMPORT_TOKEN?: string;
};

export type RouteContext = {
  env: Env;
  executionCtx: ExecutionContext;
};

// Durable Object 绑定接口
export interface DurableObjectStub {
  fetch(input: RequestInfo | string, init?: RequestInit): Promise<Response>;
  id: DurableObjectId;
  name?: string;
}
