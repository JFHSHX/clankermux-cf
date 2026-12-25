// 核心领域类型

export type ProviderName = 'openai' | 'anthropic' | 'openrouter' | 'custom';

export interface Account {
  id: string;
  name: string;
  provider: ProviderName;
  base_url?: string | null;
  api_key?: string | null;
  enc_key?: string | null;
  created_at: number;
  last_used?: number | null;
  request_count: number;
  total_requests: number;
  priority: number;
  weight: number;
  paused: number;
  pause_reason?: string | null;
  rate_limited_until?: number | null;
  rate_limited_reason?: string | null;
  rate_limited_at?: number | null;
  consecutive_rate_limits: number;
  session_start?: number | null;
  session_request_count: number;
  auto_fallback: number;
  max_concurrent: number;
  model_mappings?: string | null;
  custom_headers?: string | null;
  notes?: string | null;
  disabled: number;
}

// 下游 API Key (key 模块): 随机生成, 可限制可用模型 / 每分钟请求数 / token 用量 (缓存不计)
export interface ApiKey {
  id: string;
  /** 随机凭据 (形如 cmk-<32 位 base62>); 列表接口一律脱敏, 只在创建时返回一次明文 */
  key: string;
  name: string;
  created_at: number;
  disabled: number;
  /** 允许使用的模型白名单; null = 不限制 */
  allowed_models: string[] | null;
  /** 每分钟请求数上限 (滑动窗口); 0 = 不限 */
  rpm_limit: number;
  /** token 用量上限 (不含缓存读取 token); 0 = 不限 */
  token_quota: number;
  /** 累计计费用量 (不含缓存读取) */
  tokens_used: number;
  /** 累计成功请求数 */
  requests_used: number;
  last_used: number | null;
  notes: string | null;
}

// 转发请求的元数据
export interface RequestMeta {
  path: string;
  method: string;
  requestedModel?: string | null;
  project?: string | null;
  affinityKey?: string | null;
  sourceApiKey?: string | null; // 下游 proxy key
  /** 下游 API Key 命中后的 key id (日志/记账用; 不落原始明文) */
  keyId?: string | null;
  header: Headers;
  body: string;
  /** 请求体字节流 (大 body 流式透传; 未设置 body 时使用) */
  bodyStream?: ReadableStream<Uint8Array> | null;
  /** 请求体字节数 (无整包 string 时估算用) */
  bodyLength?: number;
  strategy: LoadBalancingStrategy;
}

export type LoadBalancingStrategy = 'fefo' | 'roundrobin' | 'weighted' | 'session';

export interface RouteDecision {
  strategy: string;
  decision: string;
  selectedAccountId: string | null;
  candidatesCount: number;
  failoverReason: string | null;
  affinityKey: string | null;
  failover?: number;
}

// 账户有效性快照 (传入策略)
export interface AccountEligibility {
  /** 是否可用 (未暂停 / 未熔断 / 窗口未耗尽) */
  available(acc: Account, now: number): boolean;
  /** 当前有效利用率 0-100 (FEFO/least-used 依据) */
  utilization(acc: Account, now: number): number;
  /** 账户容量信息 (FEFO 桶) — 可空实现 */
  capacity?(acc: Account, now: number): AccountCapacity;
  /** 记录一次命中 (策略内部可维护 recency 惩罚) */
  onSelected?(acc: Account, now: number): void;
  /** 会话重置 (session 策略) */
  resetSession?(acc: Account, now: number): void;
  /** 记录 429 熔断 (由代理在收到 429 时回调) */
  onRateLimited?(acc: Account, until: number, reason: string): void;
}

export interface AccountCapacity {
  bucket: 'harvest' | 'unknown' | 'near_limit';
  /** 最近重置截止 (harvest 排序) */
  resetDeadline: number;
  /** 剩余可用 token 比例 0-1 */
  headroom: number;
  /** 是否接近上限 */
  nearLimit: boolean;
}

// 策略接口
export interface LoadBalancer {
  readonly name: string;
  /** 返回按优先顺序排列的候选账户 (第一个为主候选)。agents: 可用账户快照 */
  rank(
    accounts: Account[],
    meta: RequestMeta,
    eligibility: AccountEligibility,
    now?: number,
  ): Account[];
}

// 用量窗口 (FEFO 利用率来源)
export interface UsageWindow {
  accountId: string;
  window5hStart: number | null;
  update5hTokens: number;
  windowWeeklyStart: number | null;
  updateWeeklyTokens: number;
  lastUpdated: number | null;
}

export const ANTHROPIC_SESSION_DURATION_DEFAULT_HOURS = 5;
export const RATE_LIMIT_REASONS = {
  UPSTREAM_429: 'upstream_429',
  UPSTREAM_529: 'upstream_529',
  EXHAUSTION: 'exhaustion',
} as const;

export const PROVIDER_NAMES: Record<ProviderName, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  custom: 'OpenAI-compatible',
};

export const DEFAULT_UPSTREAM: Record<ProviderName, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai/api/v1',
  custom: '',
};
