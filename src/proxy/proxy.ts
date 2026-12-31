// 代理引擎 — 转发请求到上游账户, 负载均衡 + 故障转移 + 429 熔断
import type { Account, RequestMeta, RouteDecision } from '../types';
import type { Env } from '../env.d';
import type { StateStore } from '../lib/state-store';
import { Eligibility } from '../strategies/eligibility';
import type { LoadBalancer } from '../types';
import { invalidateAccounts } from '../lib/cache';
import { loadAccounts } from '../lib/degraded';
import { billableTokens } from '../lib/api-keys';

export interface ProxyOptions {
  /** 响应返回后仍可执行的上下文 — 落库等非关键工作放这里, 客户端不再等待 */
  execCtx?: ExecutionContextLike | null;
  /** 调用方已缓存的账户列表; 未提供则 proxy 内部走 TTL 缓存 */
  accounts?: Account[];
  /** 已解析的首字节超时 (ms); 未提供则 proxy 内部读一次 settings */
  firstByteTimeoutMs?: number;
  /** 已解析的请求体 (避免二次 JSON.parse) */
  parsedBody?: unknown;
  /**
   * 熔断总开关 (默认 true)。false = 永不熔断模式: 跳过 penalize / recover /
   * 单飞探测等一切熔断状态写入, 账户永不因上游 429/529/首字节超时被隔离,
   * 仅在本次请求内 failover 换 key。
   */
  circuitBreaker?: boolean;
}

export interface ExecutionContextLike {
  waitUntil: (promise: Promise<unknown>) => void;
}

export interface ProxyResult {
  response: Response;
  decision?: RouteDecision;
  upstreamMs?: number;
}

// 上游路径映射: wire 挂载点 / 提供商
const UPSTREAM_PATHS: Record<string, { provider: string; getUrl: () => string }> = {
  '/wire/openai': {
    provider: 'custom',
    getUrl: () => '', // 动态填充
  },
  '/wire/anthropic': {
    provider: 'anthropic',
    getUrl: () => '',
  },
};

const MAX_FAILOVER = 4;
const CLIENT_ABORT_MSG = 'clankermux: client aborted stream';
// 首字节超时默认值 (秒): 上游在该时间内未返回响应头 -> 视为该 key 卡死, 熔断并换 key。
// 解析优先级: 管理面板设置 (DB settings) > 环境变量 TIMEOUT_FIRST_BYTE_SECONDS > 默认 60。
// 一旦响应头到达 (流式开始), 不再受此限制。
const DEFAULT_FIRST_BYTE_TIMEOUT_S = 60;
// 超时熔断冷却: 卡死的 key 短暂隔离, 让同请求立即换 key, 也避免下个请求继续排队等它
const FIRST_BYTE_COOLDOWN_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MSG = 'clankermux: upstream first-byte timeout';

// 超时阈值 (秒) 解析: 管理面板设置 (DB settings) > 环境变量 > 默认 60。
// settings 键 timeout_first_byte_seconds 由「轮换策略」面板读写。
function firstByteTimeoutMs(env: Env, stored: unknown): number {
  const n = Number(stored ?? env.TIMEOUT_FIRST_BYTE_SECONDS);
  return Number.isFinite(n) && n > 0 ? n * 1000 : DEFAULT_FIRST_BYTE_TIMEOUT_S * 1000;
}

/**
 * 带首字节超时的 fetch。signal 在 Promise 返回 (响应头到达) 后立即解绑,
 * 之后的流式 body 读取不受 timer 影响 — 满足"60s 没响应就换 key"且不误杀长流。
 * 超时抛出 name=TimeoutError 的异常, 由调用方识别处理。
 */
async function fetchWithFirstByteTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(UPSTREAM_TIMEOUT_MSG), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err: any) {
    if (ctrl.signal.aborted) {
      const e = new Error(`no response in ${Math.round(timeoutMs / 1000)}s`);
      e.name = 'TimeoutError';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer); // 响应头已到, 解除超时约束 (body 流继续读不会被 abort)
  }
}

// 转发的安全头白名单 — 剥离 hop-by-hop 头 + Cloudflare 内部头。
// 关键: workerd 会给入站请求加 cdn-loop/via/cf-* 头, 若原样转发到出站 fetch,
// Cloudflare 环路检测会直接丢连接 (表现为 "Network connection lost")
const HOP_BY_HOP = new Set([
  'host', 'content-length', 'connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  // Expect: 100-continue — 上游不响应 100 时 workerd 会挂起并丢连接 (实测根因)
  'expect',
  'x-clankermux-key-id',
  // Cloudflare 内部 / 环路检测头 — 绝不能转发
  'cdn-loop', 'via', 'cf-ray', 'cf-connecting-ip', 'cf-ipcountry', 'cf-visitor',
  'cf-templated-route', 'cf-mitigated', 'cf-warp-tag-id', 'real-ip',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip',
]);
function forwardHeaders(from: Headers): Headers {
  const out = new Headers();
  from.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) return;
    if (lk.startsWith('cf-')) return; // 兜底: 所有 cf-* 都不转发
    out.set(k, v);
  });
  if (!out.has('accept')) out.set('accept', 'application/json');
  return out;
}

/**
 * 解析请求要发送的上游 URL (针对目标账户的解密 key 已注入 header)
 */
function buildUpstreamUrl(acc: Account, meta: RequestMeta, env: Env): string {
  const path = meta.path;
  // 账户可用性: 自定义 base_url 优先
  const base =
    acc.base_url ||
    (acc.provider === 'anthropic'
      ? env.UPSTREAM_ANTHROPIC ?? 'https://api.anthropic.com'
      : env.UPSTREAM_OPENAI ?? 'https://api.openai.com/v1');

  // 处理 /wire/openai/... 前缀
  let rel = path;
  if (rel.startsWith('/wire/openai')) rel = rel.slice('/wire/openai'.length) || '/v1/chat/completions';
  else if (rel.startsWith('/wire/anthropic')) rel = rel.slice('/wire/anthropic'.length) || '/v1/messages';

  // 拼接。若 base 已含版本前缀 (如 https://xxx/v1) 而 rel 又以同一前缀开头,
  // 去重, 避免 /v1/v1/chat/completions 这类 404。
  return composeUpstreamUrl(base, rel);
}

/** base + rel 拼接, 带 /vN 版本前缀去重 (供 /api/models 等复用) */
export function composeUpstreamUrl(base: string, rel: string): string {
  const baseTrimmed = base.replace(/\/+$/, '');
  const vm = baseTrimmed.match(/\/v\d+$/);
  if (vm && (rel === vm[0] || rel.startsWith(vm[0] + '/'))) {
    rel = rel.slice(vm[0].length) || '/';
  }
  return `${baseTrimmed}${rel}`;
}

/** 账户上游的模型列表 URL (openai 兼容: /models; anthropic: /v1/models) */
export function modelsUrlFor(acc: Account, env: Env): string {
  const base =
    acc.base_url ||
    (acc.provider === 'anthropic'
      ? env.UPSTREAM_ANTHROPIC ?? 'https://api.anthropic.com'
      : env.UPSTREAM_OPENAI ?? 'https://api.openai.com/v1');
  const baseTrimmed = base.replace(/\/+$/, '');
  const hasVersion = /\/v\d+$/.test(baseTrimmed);
  return hasVersion ? `${baseTrimmed}/models` : `${baseTrimmed}/v1/models`;
}

/** 账户模型列表请求的鉴权头 */
export function modelsAuthFor(acc: Account): Record<string, string> {
  const key = acc.api_key ?? '';
  if (acc.provider === 'anthropic') {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  }
  return { authorization: `Bearer ${key}` };
}

// 提取请求体 token 数 (仅流式/非流式 JSON 简单估算)
function estimateTokens(body?: string): { input: number; output: number; cacheRead: number; cacheCreation: number } {
  if (!body) return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { input: Math.ceil(body.length / 4), output: 0, cacheRead: 0, cacheCreation: 0 };
  }
  return estimateTokensFromParsed(parsed);
}

/** 已解析请求体的估算入口 (调用方只解析一次, 这里直接复用 — P2) */
function estimateTokensFromParsed(parsed: unknown): { input: number; output: number; cacheRead: number; cacheCreation: number } {
  const out = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  try {
    const p = parsed as Record<string, any>;
    const messages = Array.isArray(p?.messages) ? p.messages : [];
    // 粗略: 每 token 约 4 字符
    let chars = 0;
    for (const m of messages) {
      if (typeof m?.content === 'string') chars += m.content.length;
      else if (Array.isArray(m?.content)) {
        for (const c of m.content) {
          if (typeof c?.text === 'string') chars += c.text.length;
        }
      }
    }
    const sys = Array.isArray(p?.system)
      ? p.system.map((s: any) => typeof s === 'string' ? s : s?.text ?? '').join('')
      : typeof p?.system === 'string' ? p.system : '';
    chars += sys.length;
    out.input = Math.ceil(chars / 4);
  } catch {
    /* 结构异常: 按整个请求体长度兜底 */
    try { out.input = Math.ceil(JSON.stringify(parsed).length / 4); } catch { /* 序列化也失败则不估 */ }
  }
  return out;
}

/**
 * 主代理入口。返回最终 Response (可能经过 failover)。
 */
export async function proxyRequest(
  env: Env, store: StateStore, meta: RequestMeta, balancer: LoadBalancer, eligibility: Eligibility,
  opts: ProxyOptions = {},
): Promise<ProxyResult> {
  const started = Date.now();
  // 熔断总开关: 默认开; 传 false (设置 circuit_breaker_mode=off) 即「永不熔断模式」
  const circuitBreaker = opts?.circuitBreaker !== false;
  // 超时阈值只解析一次 (P1: 移出 failover 循环)。
  // 2026-12-12 复盘: 这里曾每请求未缓存地读一次 settings (1 行读/请求),
  // D1 读配额紧张时它把故障放大到每个请求都 500 — 现在只用调用方已解析好的值。
  const fbtFallback = opts?.firstByteTimeoutMs ?? firstByteTimeoutMs(env, undefined);
  // 账户列表走 TTL 缓存 (默认 5s) + serve-stale + env.FALLBACK_ACCOUNTS 兜底:
  // 高频请求下 D1 读降为 ~0; D1 读配额耗尽时用 last-good/secret 继续服务而不是 500
  const allAccounts = opts?.accounts ?? (await loadAccounts(env, store));
  if (allAccounts.length === 0) {
    return finalize(store, meta, null, {
      status: 503, success: false, error: 'no accounts configured', ms: Date.now() - started,
      strategy: meta.strategy, decision: 'no_accounts', failover: 0, actualModel: meta.requestedModel,
      provider: null,
    });
  }
  // 用量基线: DO 内全池 usage (state_get, worker 侧 TTL 30s 缓存) — FEFO 看到准实数,
  // 且正常请求客户端路径上 0 次 DO 调用。读失败不阻塞代理: 降级为空用量 (unknown 桶)。
  try {
    await eligibility.warmUsage(allAccounts);
  } catch (err) {
    console.error('[usage] warmUsage 失败, 以空用量继续 (降级):', String((err as any)?.message || err));
  }

  // 选出候选 (按优先级)
  const ranked = balancer.rank(allAccounts, meta, eligibility);
  if (ranked.length === 0) {
    return finalize(store, meta, null, {
      status: 503, success: false, error: 'all accounts unavailable (paused or circuit-broken)', ms: Date.now() - started,
      strategy: meta.strategy, decision: 'unavailable', failover: 0, actualModel: meta.requestedModel, provider: null,
    });
  }

  // 故障转移循环: 按候选依次尝试
  let lastErr = '';
  let failover = 0;
  // 大 body 流式透传: meta.body 为空且带 bodyStream 时, 用 tee 支持 failover 重发
  // 第一次尝试直接用原流; 余下候选分支 (MAX_FAILOVER) 预先 tee 好, 每次失败换下一条。
  const usesStream = (meta.method !== 'GET' && meta.method !== 'HEAD') && !!meta.bodyStream && !meta.body;
  const streamAttempts: ReadableStream<Uint8Array>[] = [];
  let streamBodyUsable = usesStream;
  if (usesStream) {
    try {
      let cur: ReadableStream<Uint8Array> = meta.bodyStream as ReadableStream<Uint8Array>;
      const maxAttempts = Math.min(ranked.length, MAX_FAILOVER + 1);
      for (let k = 0; k < maxAttempts; k++) {
        if (k === maxAttempts - 1) { streamAttempts.push(cur); break; }
        const [a, b] = cur.tee();
        streamAttempts.push(a);
        cur = b;
      }
    } catch (err) {
      // 防御: bodyStream 已被锁/不可 tee (正常不会走到 — index.ts 只 tee 一次并交出 forward 分支)。
      // 绝不能让 tee 异常变成未捕获 500 (2026-12-25 事故: 二次 tee → TypeError → 所有大 body 秒级 500)。
      // 退回首个已分出的分支继续尝试 (无 failover 重发能力, 但本次请求能转发)。
      console.error('[proxy] bodyStream tee failed, falling back to first branch:', String((err as any)?.message || err));
      if (streamAttempts.length === 0) {
        if (meta.bodyStream) streamAttempts.push(meta.bodyStream);
        streamBodyUsable = streamAttempts.length > 0;
      }
    }
  }
  let streamAttemptIdx = 0;
  let decision: RouteDecision = {
    strategy: meta.strategy, decision: 'selected', selectedAccountId: ranked[0].id,
    candidatesCount: ranked.length, failoverReason: null, affinityKey: meta.affinityKey ?? null,
  };

  for (let i = 0; i < ranked.length && i <= MAX_FAILOVER; i++) {
    const acc = ranked[i];
    if (i > 0) {
      decision = {
        ...decision, decision: 'failover', selectedAccountId: acc.id,
        failoverReason: `fallback from ${ranked[i - 1].name} (${lastErr})`, failover,
      };
    }

    // 并发准入 (DO 内存态)
    if (acc.max_concurrent > 0) {
      const ok = await store.acquireSlot(acc.id, acc.max_concurrent);
      if (!ok) {
        lastErr = 'concurrency limit';
        failover++;
        continue;
      }
    }

    // 单飞探测: 若该账户熔断期刚过, 只允许一个探测请求
    // (永不熔断模式下不写熔断态, 也就不存在「刚过熔断期」, 直接跳过)
    if (circuitBreaker && acc.rate_limited_until && acc.rate_limited_until <= Date.now()) {
      const probe = await store.tryProbe(acc.id, acc.rate_limited_until);
      if (!probe.allowed) {
        if (acc.max_concurrent > 0) await store.releaseSlot(acc.id);
        lastErr = 'single-flight probe in progress';
        failover++;
        continue;
      }
    }

    // 构造转发请求 — 只保留安全的端到端头, 剥离 host/content-length/连接类头,
    // 避免 workerd fetch 因重复/不匹配的 content-length 丢连接
    const url = buildUpstreamUrl(acc, meta, env);
    const upstreamHeaders = forwardHeaders(meta.header);
    // 客户端带来的鉴权头一律剥掉, 换成池内账户凭据。anthropic 账户历史上因
    // 硬编码 Bearer 头而必然 401 — 这里按 provider 分别注入 (修复 correctness bug)
    upstreamHeaders.delete('authorization');
    upstreamHeaders.delete('x-api-key');
    upstreamHeaders.delete('anthropic-version');
    if (acc.provider === 'anthropic') {
      upstreamHeaders.set('x-api-key', acc.api_key ?? '');
      upstreamHeaders.set('anthropic-version', '2023-06-01');
    } else {
      upstreamHeaders.set('authorization', `Bearer ${acc.api_key}`);
    }
    const streamBody = streamBodyUsable
      ? streamAttempts[Math.min(streamAttemptIdx, streamAttempts.length - 1)]
      : undefined;
    if (streamBodyUsable) streamAttemptIdx++;
    const init: RequestInit = {
      method: meta.method,
      headers: upstreamHeaders,
      body: meta.method === 'GET' || meta.method === 'HEAD'
        ? undefined
        : (usesStream ? streamBody : meta.body),
      redirect: 'follow',
      ...(usesStream ? { duplex: 'half' } as any : {}),
    };

    let upstreamRes: Response;
    let occurred = 0;
    try {
      const t1 = Date.now();
      upstreamRes = await fetchWithFirstByteTimeout(url, init, opts?.firstByteTimeoutMs ?? fbtFallback);
      occurred = Date.now() - t1;
    } catch (err: any) {
      const isTimeout = err?.name === 'TimeoutError';
      console.error(`[proxy] fetch to ${url} ${isTimeout ? 'timed out' : 'failed'} for account ${acc.id}: ${err?.message ?? 'unknown'}`);
      if (isTimeout) {
        // 上游卡死: 熔断该账户并 failover 换 key。cooldown 按连续超时次数指数退避
        // (60s, 120s, 240s ... cap 30min), 避免死 key 每个 cooldown 窗口都被反复探测。
        const consecutive = (acc.consecutive_rate_limits ?? 0) + 1;
        const cooldownMs = Math.min(FIRST_BYTE_COOLDOWN_MS * Math.pow(2, consecutive - 1), 30 * 60_000);
        const until = Date.now() + cooldownMs;
        // 永不熔断模式: 不写任何熔断/冷却字段, 只保留本次 failover 换 key
        if (circuitBreaker) try {
          // 单次 DO 命令完成 熔断 + 账户冷却字段 (旧版 3 次 D1 写)
          await store.penalize({ accountId: acc.id, until, reason: 'first_byte_timeout', status: 0, consecutive });
          invalidateAccounts(); // 账户状态变了, 立即使 TTL 缓存失效 (否则 5s 内仍会选到坏 key)
        } catch (err) {
          // 熔断状态写库失败不影响本次 failover (D1 写配额/限流时同样不能 500)
          console.error('[proxy] 首字节超时处置写库失败:', String((err as any)?.message || err));
        }
      }
      lastErr = isTimeout ? `timeout: ${err.message}` : `network error: ${err?.message ?? 'unknown'}`;
      if (acc.max_concurrent > 0) await store.releaseSlot(acc.id);
      failover++;
      continue;
    }

    // 成功 (2xx) — 完成 relay 并记录用量
    if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
      if (acc.max_concurrent > 0) await store.releaseSlot(acc.id);
      // 单飞探测成功 -> 清熔断 + 清账户冷却 (1 次 DO 命令)
      // 永不熔断模式下从未写过熔断态, 无需恢复
      if (circuitBreaker && acc.rate_limited_until) {
        await store.probeComplete(acc.id, true);
        if (acc.rate_limited_until <= Date.now()) {
          try {
            await store.recover(acc.id);
            invalidateAccounts();
          } catch (err) {
            console.error('[proxy] 恢复账户熔断状态写库失败:', String((err as any)?.message || err));
          }
        }
      }
      const final = await relay(env, store, acc, meta, upstreamRes, decision, started, occurred, opts);
      return { ...final, decision };
    }

    // 失败: 429 (限流/熔断) | 5xx (服务端)
    const isRL = upstreamRes.status === 429 || upstreamRes.status === 529;
    lastErr = `upstream_${upstreamRes.status}`;
    if (acc.max_concurrent > 0) await store.releaseSlot(acc.id);

    // 429: 熔断该账户 (cooldown + 单飞探测) — 一次 DO 命令完成
    // 永不熔断模式下跳过: 仍 failover 换 key, 但账户不被隔离
    if (isRL && circuitBreaker) {
      const retryAfter = parseRetryAfter(upstreamRes, isRL);
      const reason = upstreamRes.status === 429 ? 'upstream_429' : 'upstream_529';
      const until = Date.now() + retryAfter;
      try {
        await store.penalize({ accountId: acc.id, until, reason, status: upstreamRes.status, consecutive: (acc.consecutive_rate_limits ?? 0) + 1 });
        invalidateAccounts(); // 同上: 池内成员变化立即对热路径可见
      } catch (err) {
        // 同上: 处置写库失败不改变本轮 failover 结果
        console.error('[proxy] 429 处置写库失败:', String((err as any)?.message || err));
      }
    }

    // 读取错误 body (用于 failover 记录)
    try { lastErr = `upstream_${upstreamRes.status}: ` + (await upstreamRes.text()).slice(0, 200); } catch {}
    failover++;

    // 若还剩可用候选, 继续下一轮; 否则返回最后一个错误状态
    if (i === ranked.length - 1 || failover >= MAX_FAILOVER) {
      const resp = new Response(lastErr, { status: 502, headers: { 'content-type': 'text/plain' } });
      // 记录失败请求 (写失败只丢日志, 不影响返回给客户端的状态)
      try { await store.recordRequest({
        id: crypto.randomUUID(), timestamp: started, method: meta.method, path: meta.path,
        account_id: acc.id, provider: acc.provider, requested_model: meta.requestedModel,
        actual_model: meta.requestedModel, status_code: resp.status, success: 0,
        error_message: lastErr, response_time_ms: Date.now() - started,
        failover_attempts: failover, api_key_id: meta.keyId ?? null,
        strategy: meta.strategy, decision: 'failed', affinity_key: meta.affinityKey ?? null,
        prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 0,
      }); } catch (err) { console.error('[proxy] 失败请求日志写库失败:', String((err as any)?.message || err)); }
      await eligibility.resetSession?.call(eligibility, acc, Date.now()); // 清理粘性避免 pin 到坏账户
      return { response: resp, decision: { ...decision, decision: 'failed' } };
    }
  }

  // 理论不可达, 兜底
  return finalize(store, meta, null, {
    status: 502, success: false, error: lastErr || 'failover exhausted', ms: Date.now() - started,
    strategy: meta.strategy, decision: 'failed', failover, actualModel: meta.requestedModel, provider: null,
  });
}

/**
 * 转发成功响应 / 流到客户端, 并记录 token 用量。
 *
 * 为保持 LLM 流式响应不被缓冲:
 *  - JSON: 读完整 body (很小) 后立即重建响应;
 *  - SSE: 用 TransformStream tee — 字节原样透传给客户端, 统计只做旁路观察,
 *    首段到达即可转发, 不因记账拖慢 TTFB。
 *
 * 记账 (addTokens/touchUsed/recordRequest) 全部挪到响应之后: 通过 opts.execCtx.waitUntil
 * 异步执行, 客户端不再等待这 3 次 D1 写 (P0a)。usage 用一条原子 UPSERT 累加
 * (同窗口相加/滚动开窗), 不经过 DO — 客户端等待路径上 0 次 DO 调用 (P1)。
 */
async function relay(
  env: Env, store: StateStore, acc: Account, meta: RequestMeta,
  upstreamRes: Response, decision: RouteDecision, started: number, upstreamMs: number,
  opts: ProxyOptions = {},
): Promise<ProxyResult> {
  // 用量来源 1: 上游响应头 (部分提供商提供 x-usage-* 头)
  const usageFromHeaders = parseUsageFromHeaders(upstreamRes.headers);
  const contentType = upstreamRes.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json') && !contentType.includes('event-stream');

  // 后台记账调度器: 有 execCtx (waitUntil) 就走响应后异步; 否则退回同步执行 (本地测试兜底)
  const schedule = (p: Promise<unknown>) => {
    if (opts.execCtx?.waitUntil) opts.execCtx.waitUntil(p);
    else void p.catch(() => {});
  };
  // 用量三源合并: 响应体 usage > 响应头 > 请求体估算
  const pick = (a?: number, b?: number, c?: number) => a ?? b ?? c ?? 0;
  const estimate = () => {
    if (opts.parsedBody !== undefined) return estimateTokensFromParsed(opts.parsedBody);
    if (meta.body) return estimateTokens(meta.body);
    // 流式大 body: 无整包 string, 用已知字节数粗略估算 (chars ≈ bytes)
    if (meta.bodyLength !== undefined) return { input: Math.ceil(meta.bodyLength / 4), output: 0, cacheRead: 0, cacheCreation: 0 };
    return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  };

  /** 只记账一次 (JSON 解析完成 / 流式 flush 各触发一次, done 标记防重入) */
  let done = false;
  const record = (fromBody: { input?: number; output?: number; cacheRead?: number; cacheCreation?: number } = {}) => {
    if (done) return;
    done = true;
    const est = estimate();
    const tokens = {
      input: pick(fromBody.input, usageFromHeaders.input, est.input),
      output: pick(fromBody.output, usageFromHeaders.output, 0),
      cacheRead: pick(fromBody.cacheRead, usageFromHeaders.cacheRead, 0),
      cacheCreation: pick(fromBody.cacheCreation, usageFromHeaders.cacheCreation, 0),
    };
    const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheCreation;
    schedule(recordAccounting(env, store, acc, meta, decision, started, upstreamRes.status, tokens, total));
  };

  // ---- 分支 1: 非流式 JSON — 读完 body 精确统计 (body 本身很小) ----
  if (isJson) {
    let bufferedBody: string | null = null;
    try {
      bufferedBody = await upstreamRes.text();
      const j = JSON.parse(bufferedBody);
      const u = j?.usage ?? j?.usage_metadata ?? j?.[0]?.usage; // OpenAI / Anthropic
      if (u) {
        record(normalizeUsage(u));
      } else record();
    } catch {
      if (bufferedBody === null) bufferedBody = ''; // body 读失败仍要给出可转发的响应
      record();
    }
    const outHeaders = new Headers(upstreamRes.headers);
    outHeaders.delete('set-cookie');
    outHeaders.delete('content-encoding');
    outHeaders.delete('content-length');
    return {
      response: new Response(bufferedBody, { status: upstreamRes.status, headers: outHeaders }),
      upstreamMs, decision,
    };
  }

  // ---- 分支 2: 流式 — tee 透传, 旁路累计 SSE 尾部 usage ----
  const upstreamBody = upstreamRes.body;
  if (!upstreamBody) {
    record();
    const outHeaders = new Headers(upstreamRes.headers);
    outHeaders.delete('set-cookie');
    return { response: new Response(null, { status: upstreamRes.status, headers: outHeaders }), upstreamMs, decision };
  }

  let sseBuf = '';
  let sseDone = false;
  // P1-4 (2026-12-19): 每流复用一个 TextDecoder — 原实现每 chunk new 一个,
  // 跨 chunk 边界的多字节字符会乱码; sseBuf 只保留尾部 (usage 在末块),
  // 上限 32KB, 防长流式输出无界拼接放大内存。
  const sseDecoder = new TextDecoder();
  const SSE_BUF_MAX = 32 * 1024;
  const tee = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk); // 原样透传, 零缓冲延迟
      try {
        sseBuf += sseDecoder.decode(chunk, { stream: true });
        if (sseBuf.length > SSE_BUF_MAX) sseBuf = sseBuf.slice(-SSE_BUF_MAX);
      } catch { /* decode 失败不影响转发 */ }
    },
    async flush() {
      if (sseDone) return;
      sseDone = true;
      try { sseBuf += sseDecoder.decode(); } catch { /* 收尾 flush 失败忽略 */ }
      // SSE 尾部 usage: OpenAI stream_options.include_usage / Anthropic 末块
      let from: { input?: number; output?: number; cacheRead?: number; cacheCreation?: number } = {};
      try {
        for (const line of sseBuf.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          const u = JSON.parse(payload)?.usage;
          if (u) {
            const n = normalizeUsage(u);
            from = {
              input: n.input ?? from.input,
              output: n.output ?? from.output,
              cacheRead: n.cacheRead ?? from.cacheRead,
              cacheCreation: n.cacheCreation ?? from.cacheCreation,
            };
          }
        }
      } catch { /* 解析失败回退估算 */ }
      record(from);
    },
  });

  const outHeaders = new Headers(upstreamRes.headers);
  outHeaders.delete('set-cookie');
  return {
    response: new Response(upstreamBody.pipeThrough(tee), { status: upstreamRes.status, headers: outHeaders }),
    upstreamMs, decision,
  };
}

/**
 * 响应后的记账: usage 一条原子 UPSERT (同窗口累加/滚动开窗, 并发无丢失更新);
 * 请求计数原子自增; 请求日志落库。全部不在客户端等待路径上。
 */
async function recordAccounting(
  env: Env, store: StateStore, acc: Account, meta: RequestMeta, decision: RouteDecision,
  started: number, status: number,
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number }, total: number,
): Promise<void> {
  const now = Date.now();
  try {
    // P2-6: 统一记账口径 — 账户预算窗口 (5h/weekly) 与下游 key 计费一样,
    // 按「扣缓存后」token 累加 (total - cacheRead; 缓存写入仍计费)。
    // 请求日志保留完整明细 (cache_read_tokens 等原样), 统计展示不受影响。
    const billable = billableTokens({ total, cacheRead: tokens.cacheRead });
    // 合并记账 (P0a): usage 增量 + 计数器 + 请求日志, 一次 DO 调用;
    // 跑在 waitUntil 里, 客户端不等这 1 次 DO 往返 (DO alarm 5s 内批量落盘)
    await store.recordUsageAndLog({
      accountId: acc.id, at: now, tokens5h: billable, tokensTotal: billable,
      keyId: meta.keyId ?? null, keyTokens: billable,
      entry: {
        id: crypto.randomUUID(), timestamp: started, method: meta.method, path: meta.path,
        account_id: acc.id, provider: acc.provider, requested_model: meta.requestedModel,
        actual_model: meta.requestedModel, status_code: status, success: 1,
        error_message: null, response_time_ms: now - started,
        // 之前这里硬编码 0: 成功路径也要记录真实 failover 次数, 否则日志/统计看不到「429 换 key 后成功」
        failover_attempts: decision.failover ?? 0,
        prompt_tokens: tokens.input, completion_tokens: tokens.output,
        cache_read_tokens: tokens.cacheRead, cache_creation_tokens: tokens.cacheCreation,
        total_tokens: total, api_key_id: meta.keyId ?? null,
        strategy: meta.strategy, decision: decision.decision, affinity_key: meta.affinityKey ?? null,
      },
    });
  } catch (err) {
    // 记账失败只丢日志: 响应已经返回, 客户端不受影响
    console.error('[usage] recordUsageAndLog failed', err);
  }
}


/** 归一化上游 usage。P2-6b: OpenAI 的 prompt_tokens 已含 cached_tokens, 减去缓存部分避免双算;
 *  Anthropic 的 input_tokens 本就不含缓存读取, 不减。归一化后 total = input+output+cacheRead+cacheCreation
 *  与上游 total_tokens 一致; billable = total - cacheRead 即真实扣缓存量 (账户窗口与 key 计费同口径)。 */
function normalizeUsage(u: any): { input?: number; output?: number; cacheRead?: number; cacheCreation?: number } {
  const openaiCached = u?.prompt_tokens_details?.cached_tokens;
  const rawInput = u?.prompt_tokens ?? u?.input_tokens;
  const input = typeof rawInput === 'number' && typeof openaiCached === 'number' ? Math.max(0, rawInput - openaiCached) : rawInput;
  return {
    input,
    output: u?.completion_tokens ?? u?.output_tokens,
    cacheRead: openaiCached ?? u?.cache_read_input_tokens,
    cacheCreation: u?.cache_creation_input_tokens,
  };
}

// 从响应头提取用量 (避免缓冲流)
const USAGE_HEADER = /x[-_]?usage|anthropic[-_]usage|cf[-_]?usage/i;
function parseUsageFromHeaders(headers: Headers): {
  input?: number; output?: number; cacheRead?: number; cacheCreation?: number; actualModel?: string;
} {
  const out: Record<string, number | string> = {};
  headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (lk.includes('prompt_tokens') || lk.includes('input_tokens')) out.input = parseInt(v, 10) || 0;
    else if (lk.includes('completion_tokens') || lk.includes('output_tokens')) out.output = parseInt(v, 10) || 0;
    else if (lk.includes('cached_tokens')) out.cacheRead = parseInt(v, 10) || 0;
    else if (lk.includes('cache_creation')) out.cacheCreation = parseInt(v, 10) || 0;
  });
  return out as any;
}

function parseRetryAfter(res: Response, isRL: boolean): number {
  const ra = res.headers.get('retry-after');
  if (ra) {
    const secs = parseInt(ra, 10);
    if (!Number.isNaN(secs)) return Math.min(secs * 1000, 60 * 60 * 1000); // cap 1h
    const d = new Date(ra).getTime();
    if (!Number.isNaN(d)) return Math.min(Math.max(0, d - Date.now()), 60 * 60 * 1000);
  }
  // 默认: 429 60s, 529 30s
  return isRL ? 60_000 : 30_000;
}

async function finalize(
  store: StateStore, meta: RequestMeta, acc: Account | null, o: {
    status: number; success: boolean; error: string; ms: number; strategy: string; decision: string;
    failover: number; actualModel?: string | null; provider?: string | null;
  },
): Promise<ProxyResult> {
  try {
    await store.recordRequest({
      id: crypto.randomUUID(), timestamp: Date.now() - o.ms, method: meta.method, path: meta.path,
      account_id: acc?.id ?? null, provider: acc?.provider ?? o.provider ?? null,
      requested_model: meta.requestedModel, actual_model: o.actualModel ?? meta.requestedModel,
      status_code: o.status, success: o.success ? 1 : 0, error_message: o.error,
      response_time_ms: o.ms, failover_attempts: o.failover,
      api_key_id: meta.keyId ?? null, strategy: o.strategy, decision: o.decision,
      affinity_key: meta.affinityKey ?? null,
      prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 0,
    });
  } catch (err) {
    console.error('[proxy] finalize 记录请求日志失败:', String((err as any)?.message || err));
  }
  const resp = new Response(JSON.stringify({ error: o.error }), {
    status: o.status, headers: { 'content-type': 'application/json' },
  });
  return { response: resp };
}

export { buildUpstreamUrl, estimateTokens, firstByteTimeoutMs };
