// ClankerMux Worker — 单入口
// 路由:
//   /wire/openai/*        OpenAI 兼容代理 (chat completions, responses, models)
//   /wire/anthropic/*     Anthropic 代理
//   /api/*                管理 API (账户池 / 策略 / 用量)
//   /                     前端仪表盘 (静态资源, 由 build 产物提供)
import { Hono } from 'hono';
import type { Env } from './env.d';
import { getStateStore } from './lib/state-store';
import { buildBalancer } from './strategies';
import { Eligibility } from './strategies/eligibility';
import { proxyRequest } from './proxy/proxy';
import { api } from './api';
import { loadSettings, loadAccounts } from './lib/degraded';
import { firstByteTimeoutMs } from './proxy/proxy';
import { isModelAllowed } from './lib/api-keys';
import type { RequestMeta, LoadBalancingStrategy } from './types';

type Bindings = { Bindings: Env };

const app = new Hono<Bindings>();

// ---------- 挂载管理 API ----------
app.route('/api', api);

// ---------- 代理入口 ----------
app.all('/wire/openai/*', handleWire('openai'));
app.all('/wire/anthropic/*', handleWire('anthropic'));
app.all('/wire/*', (c) => c.json({ error: 'unknown wire mount' }, 404));

// ---------- 健康 ----------
app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));

// ---------- 站点路径迁移 (根路径拒绝; 前端只走 /main /key /apikey) ----------
// 根路径 / 及其常见变体一律 403 空体拒绝, 不返回页面、不重定向、不转发给 ASSETS 或上游。
// 注意: 「不产生请求」在 HTTP 层做不到 (Cloudflare 边缘已收到连接才到 Worker),
// 只能是「不进入后端应用」; 真正让网络层无请求需要 DNS 不解析/防火墙丢弃/停监听 (见部署文档)。
app.all('/', (c) => new Response(null, { status: 403 }));
app.all('/index.html', (c) => new Response(null, { status: 403 }));

// 子路径页面入口: 直接把页面 HTML 返回 (同一构建产物, 资源仍走 /assets/*)
// 用 ASSETS.fetch 指定 /index.html — 不依赖 Worker 读到文件系统外的东西。
function pageEntry(appPath: string) {
  return async (c: any) => {
    const url = new URL(c.req.url);
    url.pathname = '/index.html';
    const resp = await c.env.ASSETS.fetch(new Request(url.toString(), c.req));
    if (resp.status !== 404) return resp;
    return new Response('<html><body><h1>ClankerMux</h1><p>未构建前端. 请先运行 <code>npm run build:web</code>.</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
}
app.get('/main', pageEntry('/main'));
app.get('/key', pageEntry('/key'));
app.get('/apikey', pageEntry('/apikey'));

// ---------- 前端静态资源 ----------
// 若资产存在则由 ASSETS 提供; 否则返回内置提示页。
// 仅放行 /assets/* (前端构建产物), 其余未知路径 404 — 避免 /api/usage 这类
// 未注册路由被前端 fallback 的 200 HTML 吞掉 (之前返回「未构建前端」页)。
app.get('*', async (c) => {
  const pn = new URL(c.req.url).pathname;
  if (!pn.startsWith('/assets/')) return new Response(null, { status: 404 });
  try {
    const resp = await c.env.ASSETS.fetch(c.req.raw);
    if (resp.status !== 404) return resp;
  } catch {
    // ASSETS 未就绪
  }
  return new Response(
    '<html><body style="font-family:system-ui;display:grid;place-items:center;height:100vh">' +
      '<div style="text-align:center"><h1>ClankerMux Worker</h1>' +
      '<p>未构建前端. 请先运行 <code>npm run build:web</code> 或部署完整产物.</p>' +
      '<p>代理端点: <code>/wire/openai/v1/chat/completions</code></p>' +
      '<p>管理 API: <code>/api</code></p></div></div></body></html>',
    { status: 200, headers: { 'content-type': 'text/html' } },
  );
});

// 策略实例缓存: FefoStrategy 的 lastPickedAt、round-robin 游标、会话粘性
// 都是实例态, 必须跨请求复用 (同一 isolate 内), 否则突发轮换/粘性永不生效。
const balancerCache = new Map<string, ReturnType<typeof buildBalancer>>();
function getBalancer(strategy: LoadBalancingStrategy, sessionHours: number) {
  const key = `${strategy}:${sessionHours}`;
  let b = balancerCache.get(key);
  if (!b) { b = buildBalancer(strategy, sessionHours); balancerCache.set(key, b); }
  return b;
}

// ---- 大 body 流式透传支持 (免费档 CPU 10ms 限制, 见 1102 排查) ----
// 小 body 全量读入; 超过阈值走流式, 只窥探 model 字段与总字节数。
const STREAM_BODY_THRESHOLD = 32 * 1024;
const MODEL_PEEK_BYTES = 8 * 1024;

/**
 * 从可读流里窥探前 maxBytes 字节并尽力解析出 model 字段 (JSON.parse 失败/截断返回 undefined),
 * 同时返回剩余的可转发分支 (forward)。
 *
 * 关键 (2026-12-25 事故修复): 对传入的流只 tee 一次 — 窥探用 probeBranch, 转发用 forwardBranch。
 * 旧实现 tee 后丢弃另一分支、仍让调用方对「原 stream」再 tee: ReadableStream.tee() 会锁住原流,
 * 第二次 tee 在规范下必然抛 TypeError (Invalid state: ReadableStream is locked), 线上表现为
 * 所有 >32KB 的 chat 请求秒级 500 (小请求不走流式路径所以正常)。绝不能对同一个流二次 tee。
 * 截断 JSON 的 model 通常在最前面 ({"model":"..."}), 用正则兜底也能取到。
 */
async function peekJsonFromStream(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
): Promise<{ parsed: unknown; forward?: ReadableStream<Uint8Array> }> {
  if (!stream) return { parsed: undefined };
  const [probeBranch, forwardBranch] = stream.tee();
  const reader = probeBranch.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        n += value.byteLength;
        if (n >= maxBytes) break;
      }
    }
  } catch {
    /* 窥探失败不影响转发 */
  } finally {
    // fire-and-forget: 不 await cancel — undici (Node 本地测试) 在另一分支未消费时
    // cancel() 可能永不 resolve, await 会让请求挂死；workerd 下 cancel 立即返回, 行为等价。
    try { void reader.cancel().catch(() => {}); } catch { /* ignore */ }
  }
  if (chunks.length === 0) return { parsed: undefined, forward: forwardBranch };
  const buf = new Uint8Array(Math.min(n, maxBytes));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.length - off);
    if (take <= 0) break;
    buf.set(c.subarray(0, take), off);
    off += take;
  }
  const text = new TextDecoder().decode(buf);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 截断/非 JSON: 轻量正则取 model 字段 (截断 JSON 用字符串扫描, 不做 JSON.parse)
    const m = text.match(/"model"\s*:\s*"([^"]+)"/);
    parsed = m ? { model: m[1] } : undefined;
  }
  return { parsed, forward: forwardBranch };
}

// 代理处理器工厂
function handleWire(provider: 'openai' | 'anthropic') {
  // Hono 只会传 (c, next); executionCtx 从 c.executionCtx 取 (fetch(req, env, execCtx) 时可用)
  return async (c: any) => {
    const env: Env = c.env;
    const req: Request = c.req.raw;
    const store = getStateStore(env);

    // 读取轮换策略设置 (TTL 缓存 3s + serve-stale; DO 读不可用时降级为内置默认值,
    // 不让状态存储故障把代理整体打死 — 2026-12-12 事故复盘, 同套降级策略沿用)
    const settings = await loadSettings(env, store);
    const strategy = (settings.strategy ?? env.STRATEGY ?? 'fefo') as LoadBalancingStrategy;
    const sessionHours = Number(settings.session_duration_hours ?? 5);
    const budget5h = Number(settings.fefo_budget_5h ?? 500_000);
    const budgetWeekly = Number(settings.fefo_budget_weekly ?? 3_500_000);

    // 必须用 getBalancer (实例缓存): 轮询游标 / FEFO lastPickedAt / 会话粘性
    // 都是实例态, 每请求新建实例会重置状态 -> 轮换永不生效, 永远选第一个 key。
    const balancer = getBalancer(strategy, sessionHours);
    // 熔断总开关 (永不熔断模式): 默认开; 设置页 / CIRCUIT_BREAKER_MODE 可关。
    // 关掉后代理不写 paused/rate_limited_until, 账户永不因上游失败被隔离。
    const authBearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

    const circuitBreaker = (settings.circuit_breaker_mode ?? env.CIRCUIT_BREAKER_MODE ?? 'on') !== 'off';
    const eligibility = new Eligibility(store, { budget5h, budgetWeekly, circuitBreaker });

    // 组装请求元数据 — 小 body (≤ STREAM_BODY_THRESHOLD) 全量读入并解析一次 (兼容旧行为);
    // 大 body (长上下文 chat ~数百KB) 走流式透传: 只窥探前 N KB 提取 model, 不整包 stringify/parse,
    // 避免 workerd 里 req.text()+JSON.parse 的 CPU 超过免费档 10ms 上限 (Error 1102)。
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const cl = Number(req.headers.get('content-length') ?? NaN);
    const isLarge = hasBody && Number.isFinite(cl) && cl > STREAM_BODY_THRESHOLD;
    let body = '';
    let bodyStream: ReadableStream<Uint8Array> | null = null;
    let bodyLength: number | undefined;
    let parsed: unknown;
    if (hasBody && isLarge) {
      // 只 tee 一次 (2026-12-25 事故): 窥探 + 转发共用一次 tee 的两个分支,
      // 原始 req.body 被 tee 锁住后不可再次 tee (会抛 TypeError → 500)。
      const peek = await peekJsonFromStream(req.body, MODEL_PEEK_BYTES);
      parsed = peek.parsed;
      bodyStream = peek.forward ?? null;
      bodyLength = Number.isFinite(cl) ? cl : undefined;
    } else if (hasBody) {
      body = await req.text();
      bodyLength = body.length;
      try { parsed = JSON.parse(body); } catch { /* 非 JSON 或空 */ }
    }
    const requestedModel =
      ((parsed as any)?.model || (parsed as any)?.model_id || (parsed as any)?.modelID || null) as string | null;

    // ---------- key 模块: 下游 API Key 强制 ----------
    // 凭据入口: x-clankermux-key (兼容 Authorization: Bearer cmk-... — 生成 key 的固定前缀,
    // 不会误吃其他鉴权头)。命中 key 才校验: 模型白名单 / RPM / token 配额 (缓存 token 不计)。
    // 只认「生成的」key (cmk- 前缀): 旧行为里 x-clankermux-key 也用作亲和键,
    // 直接放行任意字符串 (T1-T7 的 openaiBody 就带 'affinity-test'), 否则老请求全 401。
    const rawHeader = req.headers.get('x-clankermux-key');
    const keyRaw = (rawHeader && rawHeader.startsWith('cmk-') ? rawHeader : null)
      ?? (authBearer?.startsWith('cmk-') ? authBearer : null);
    let keyId: string | null = null;
    const required = (settings.api_key_required ?? 'false') !== 'false';
    if (keyRaw || required) {
      const hit = keyRaw ? await store.findKeyByValue(keyRaw) : null;
      if (!hit) {
        return new Response(JSON.stringify({ error: 'invalid api key' }), {
          status: 401, headers: { 'content-type': 'application/json' },
        });
      }
      if (hit.disabled) {
        return new Response(JSON.stringify({ error: 'api key disabled' }), {
          status: 403, headers: { 'content-type': 'application/json' },
        });
      }
      if (!isModelAllowed(hit.allowed_models, requestedModel)) {
        return new Response(JSON.stringify({
          error: 'model not allowed',
          allowed: hit.allowed_models ?? [],
          requested: requestedModel,
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      // 有限额才打 DO (无限制 = 零额外成本)
      if ((hit.rpm_limit ?? 0) > 0 || (hit.token_quota ?? 0) > 0) {
        const admitted = await store.admitKey(hit.id);
        if (!admitted.ok) {
          const status = admitted.reason === 'quota_exceeded' ? 429 : 429;
          return new Response(JSON.stringify({
            error: admitted.reason,
            retry_after: Math.ceil((admitted.retryAfterMs ?? 60_000) / 1000),
          }), { status, headers: { 'content-type': 'application/json', 'retry-after': String(Math.ceil((admitted.retryAfterMs ?? 60_000) / 1000)) } });
        }
      }
      keyId = hit.id;
    }

    // affinity key: 来源 proxy key / 项目
    const sourceApiKey = keyRaw ?? req.headers.get('x-clankermux-key') ?? null;

    const meta: RequestMeta = {
      path: new URL(req.url).pathname,
      method: req.method,
      requestedModel,
      sourceApiKey,
      keyId,
      header: req.headers,
      body,
      bodyStream,
      bodyLength,
      strategy,
      affinityKey: sourceApiKey,
    };

    const result = await proxyRequest(env, store, meta, balancer, eligibility, {
      execCtx: c.executionCtx ?? null,
      parsedBody: parsed,
      firstByteTimeoutMs: firstByteTimeoutMs(env, settings.timeout_first_byte_seconds),
      circuitBreaker,
    });
    return result.response;
  };
}

export default app;

// StateStore DO 导出 (wrangler 需要)
export { StateStore } from './state-store-do';

// Scheduled handler: 每天凌晨自动清理请求日志 (环形缓冲之外的兜底)
export async function scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
  if (event.cron === '0 2 * * *') {  // 每天凌晨 2:00 UTC
    const store = getStateStore(env);
    try {
      const deleted = await store.pruneRequests(30);
      console.log(`[Scheduled] Pruned ${deleted} request logs older than 30 days`);
    } catch (err) {
      console.error('[Scheduled] Prune failed:', err);
    }
  }
}
