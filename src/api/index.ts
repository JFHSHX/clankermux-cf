// 管理 API — 账户池 CRUD + 策略设置 + 用量 + 审计
import { Hono } from 'hono';
import type { Env } from '../env.d';
import { getStateStore } from '../lib/state-store';
import type { StateStore } from '../lib/state-store';
import { buildBalancer } from '../strategies';
import { Eligibility } from '../strategies/eligibility';
import { invalidateSettings, invalidateAccounts, invalidateKeys, resetAllCaches, clearStale } from '../lib/cache';
import { modelsUrlFor, modelsAuthFor } from '../proxy/proxy';
import type { Account, ApiKey } from '../types';
import { generateApiKey, maskKey, normalizeAllowedModels } from '../lib/api-keys';
import { timingSafeEqualStr } from '../lib/util';
import { crypto } from './_crypto';


type Bindings = { Bindings: Env };

export const api = new Hono<Bindings>();

// 统一错误出口: D1/上游异常返回 JSON (带原因) 而不是纯文本 500 —
// 面板能识别并展示, 排障时不用猜 (2026-12-12 事故: 面板只看到 "Internal Server Error")
api.onError((err, c) => {
  console.error('[api] handler error:', err);
  return c.json({ error: String((err as any)?.message || err), degraded: true }, 503);
});

// ---------- 一次性导入 (D1 → DO 迁移, 2026-12-13) ----------
// 独立鉴权: x-import-token 对 env.STATE_IMPORT_TOKEN (我们生成的 secret, 用完即删)。
// 不走 DASHBOARD_PASSWORD: 迁移脚本只掌握这个一次性 token, 不需要面板密码。
// 必须在下方 api.use('*') 认证中间件之前注册, 否则会被 x-admin-token 拦截。
api.post('/admin/import', async (c) => {
  const want = c.env.STATE_IMPORT_TOKEN;
  if (!want) return c.json({ error: 'import disabled' }, 404);
  const got = c.req.header('x-import-token') || '';
  if (!timingSafeEqualStr(got, want)) return c.json({ error: 'unauthorized' }, 401);

  const body = await c.req.json().catch(() => null) as any;
  const blob = body && body.blob ? body.blob : body;
  if (!blob || !Array.isArray(blob.accounts) || !blob.accounts.length) {
    return c.json({ error: 'invalid blob: accounts must be a non-empty array' }, 400);
  }
  const db = getStateStore(c.env);
  const out = await db.importBlob(blob);
  if (!out.ok) return c.json({ error: out.error ?? 'import failed' }, 400);
  // DO 覆盖后立即清读缓存, 否则面板/serve-stale 还会显示旧(空)快照
  resetAllCaches();
  clearStale();
  return c.json({ ok: true, accounts: out.accounts ?? blob.accounts.length });
});

// 简单认证: 若配置了 DASHBOARD_PASSWORD, 管理接口需要 x-admin-token。
// 只认请求头 (2026-12-19 安全收口: ?token= 查询参数会让密码进入访问日志/Referer, 已移除);
// 比较用定长异或, 防时序侧信道 (与 /api/admin/import 一致)。
api.use('*', async (c, next) => {
  const secret = c.env.DASHBOARD_PASSWORD;
  if (secret) {
    const provided = c.req.header('x-admin-token') || '';
    if (!timingSafeEqualStr(provided, secret)) return c.json({ error: 'unauthorized' }, 401);
  }
  await next();
});


// ---------- key 模块: 下游 API Key CRUD (注册在 x-admin-token 中间件之后 = 需要面板密码) ----------
function maskKeys(list: ApiKey[]): any[] {
  return list.map((k) => ({ ...k, key: maskKey(k.key) }));
}

api.get('/keys', async (c) => {
  const store = getStateStore(c.env);
  return c.json({ keys: maskKeys(await store.listKeys()) });
});

api.post('/keys', async (c) => {
  const body = await c.req.json().catch(() => null) as any;
  const name = String(body?.name ?? '').trim() || 'key';
  const allowed = normalizeAllowedModels(body?.allowed_models ?? body?.allowedModels);
  const k: ApiKey = {
    id: (crypto as any).randomUUID(),
    key: generateApiKey(),
    name,
    created_at: Date.now(),
    disabled: 0,
    allowed_models: allowed,
    rpm_limit: Math.max(0, Number(body?.rpm_limit ?? body?.rpmLimit ?? 0) || 0),
    token_quota: Math.max(0, Number(body?.token_quota ?? body?.tokenQuota ?? 0) || 0),
    tokens_used: 0,
    requests_used: 0,
    last_used: null,
    notes: body?.notes ? String(body.notes) : null,
  };
  const store = getStateStore(c.env);
  await store.createKey(k);
  invalidateKeys();
  // 明文 key 只在创建这一刻返回一次, 之后列表/日志只见到脱敏值
  return c.json({ key: k, plaintext: k.key }, 201);
});

api.put('/keys/:id', async (c) => {
  const body = await c.req.json().catch(() => null) as any;
  const patch: Partial<ApiKey> = {};
  if (body?.name !== undefined) patch.name = String(body.name).trim() || 'key';
  if (body?.allowed_models !== undefined || body?.allowedModels !== undefined) {
    patch.allowed_models = normalizeAllowedModels(body.allowed_models ?? body.allowedModels);
  }
  const rpm = body?.rpm_limit ?? body?.rpmLimit;
  if (rpm !== undefined) patch.rpm_limit = Math.max(0, Number(rpm) || 0);
  const quota = body?.token_quota ?? body?.tokenQuota;
  if (quota !== undefined) patch.token_quota = Math.max(0, Number(quota) || 0);
  if (body?.disabled !== undefined) patch.disabled = body.disabled ? 1 : 0;
  if (body?.notes !== undefined) patch.notes = body.notes ? String(body.notes) : null;
  if (Object.keys(patch).length === 0) return c.json({ error: 'empty patch' }, 400);
  const store = getStateStore(c.env);
  await store.updateKey(c.req.param('id'), patch);
  invalidateKeys();
  return c.json({ ok: true });
});

api.delete('/keys/:id', async (c) => {
  const store = getStateStore(c.env);
  await store.deleteKey(c.req.param('id'));
  invalidateKeys();
  return c.json({ ok: true });
});

api.post('/keys/:id/reset-usage', async (c) => {
  const store = getStateStore(c.env);
  await store.resetKeyUsage(c.req.param('id'));
  invalidateKeys();
  return c.json({ ok: true });
});

// ---------- 设置 / 轮换策略 ----------
const STRATEGY_DEFAULTS: Record<string, unknown> = {
  strategy: 'fefo',
  session_duration_hours: 5,
  fefo_budget_5h: 500_000,
  fefo_budget_weekly: 3_500_000,
  cooldown_429_seconds: 60,
  cooldown_529_seconds: 30,
  probe_backoff_seconds: 60,
  max_failover: 4,
  timeout_first_byte_seconds: 60,
  // 熔断总开关: 'on' = 默认行为 (429/529/首字节超时 -> 熔断 + 单飞探测);
  // 'off' = 永不熔断模式: 不写 paused/rate_limited_until, 账户永不因上游失败被隔离,
  // 仅保留请求内 failover 换 key + 记账。手动暂停 (面板) 不受此开关影响。
  circuit_breaker_mode: 'on',
  /** key 模块: 强制下游请求必须带有效 x-clankermux-key (默认 false = 带不带都放行) */
  api_key_required: 'false',
  burst_retry_enabled: 'true',
  openai_upstream: 'https://api.openai.com/v1',
  anthropic_upstream: 'https://api.anthropic.com',
};

api.get('/settings', async (c) => {
  const db = getStateStore(c.env);
  const stored = await db.getAllSettings();
  const merged = { ...STRATEGY_DEFAULTS, ...stored };
  return c.json(merged);
});

api.put('/settings', async (c) => {
  const db = getStateStore(c.env);
  const body = await c.req.json().catch(() => ({}));
  const keys = Object.keys(STRATEGY_DEFAULTS);
  for (const k of keys) {
    if (body[k] !== undefined) await db.setSetting(k, String(body[k]));
  }
  invalidateSettings(); // 热路径 settings 缓存失效 — 新策略下一请求即生效
  return c.json({ ok: true });
});

// ---------- 账户 ----------
api.get('/accounts', async (c) => {
  const db = getStateStore(c.env);
  const accounts = await db.listAccounts(true);
  // 附加利用率
  const el = new Eligibility(db);
  await el.warmUsage(accounts.filter((a) => !a.disabled));
  // 脱敏: 不返回 api_key / enc_key 明文
  const safe = accounts.map((a) => ({ ...a, api_key: a.api_key ? '••••••••' : null, enc_key: a.enc_key ? '••••••••' : null, utilization: Math.round(el.utilization(a, Date.now())) }));
  // 附加熔断快照
  let circuits: Record<string, any> = {};
  try { circuits = (await getStateStore(c.env).snapshotAll()).circuits ?? {}; } catch { /* DO 可能未就绪 */ }
  const enriched = safe.map((a) => ({ ...a, circuit: circuits[a.id] ?? null }));
  return c.json(enriched);
});

// 创建账户
api.post('/accounts', async (c) => {
  const db = getStateStore(c.env);
  const body = await c.req.json().catch(() => ({}));
  if (!body.name) return c.json({ error: 'name required' }, 400);
  const id = crypto.randomUUID();
  await db.createAccount({
    id,
    name: body.name,
    provider: body.provider ?? 'custom',
    base_url: body.base_url || null,
    api_key: body.api_key || null,
    priority: body.priority ?? 0,
    weight: body.weight ?? 1,
    auto_fallback: body.auto_fallback === false ? 0 : 1,
    max_concurrent: body.max_concurrent ?? 0,
    model_mappings: body.model_mappings ? JSON.stringify(body.model_mappings) : null,
    custom_headers: body.custom_headers ? JSON.stringify(body.custom_headers) : null,
    notes: body.notes || null,
  });
  invalidateAccounts();
  return c.json({ ok: true, id });
});

api.put('/accounts/:id', async (c) => {
  const db = getStateStore(c.env);
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const patch: Partial<Account> = {};
  if (body.name !== undefined) patch.name = body.name;
  if (body.provider !== undefined) patch.provider = body.provider;
  if (body.base_url !== undefined) patch.base_url = body.base_url;
  if (body.api_key !== undefined) patch.api_key = body.api_key;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (body.weight !== undefined) patch.weight = body.weight;
  if (body.auto_fallback !== undefined) patch.auto_fallback = body.auto_fallback ? 1 : 0;
  if (body.max_concurrent !== undefined) patch.max_concurrent = body.max_concurrent;
  if (body.model_mappings !== undefined) patch.model_mappings = body.model_mappings ? JSON.stringify(body.model_mappings) : null;
  if (body.custom_headers !== undefined) patch.custom_headers = body.custom_headers ? JSON.stringify(body.custom_headers) : null;
  if (body.notes !== undefined) patch.notes = body.notes;
  if (body.disabled !== undefined) patch.disabled = body.disabled ? 1 : 0;
  // paused / resume
  if (body.pause === true) patch.paused = 1;
  if (body.pause === false) {
    await db.resumeAccount(id);
    patch.paused = 0;
  }
  await db.updateAccount(id, patch);
  invalidateAccounts();
  return c.json({ ok: true });
});

api.delete('/accounts/:id', async (c) => {
  const db = getStateStore(c.env);
  await db.deleteAccount(c.req.param('id'));
  invalidateAccounts();
  return c.json({ ok: true });
});

api.post('/accounts/:id/pause', async (c) => {
  const db = getStateStore(c.env);
  await db.pauseAccount(c.req.param('id'), 'manual');
  invalidateAccounts();
  return c.json({ ok: true });
});

api.post('/accounts/:id/resume', async (c) => {
  const db = getStateStore(c.env);
  await db.resumeAccount(c.req.param('id'));
  invalidateAccounts();
  return c.json({ ok: true });
});

api.post('/accounts/:id/reset-circuit', async (c) => {
  const db = getStateStore(c.env);
  await db.resumeAccount(c.req.param('id'));
  invalidateAccounts();
  return c.json({ ok: true });
});

// ---------- 用量 / 统计 ----------
// 面板统计是 D1 读配额的最大消耗点 (4 个聚合查询扫 requests 表)。现:
//  - 响应缓存 5 分钟 (同一 hours 参数): 面板反复刷新不再打 D1
//  - total 计数单独 30 分钟缓存 (唯一全表扫描)
//  - 默认窗口从 1h 放宽到 24h (窗口内行数固定, 与窗口大小无关的成本是缓存命中率)
const STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const STATS_TOTAL_TTL_MS = 30 * 60 * 1000;
const statsCache = new Map<string, { value: Record<string, unknown>; expiresAt: number }>();
let statsTotalCache: { value: number; expiresAt: number } | null = null;

// 测试钩子: 清空面板统计缓存 (验证 DO 不可用时的降级路径)
export function __clearStatsCache(): void { statsCache.clear(); statsTotalCache = null; }

api.get('/stats', async (c) => {
  const db = getStateStore(c.env);
  const hours = Math.max(1, Math.min(24 * 30, parseInt(c.req.query('hours') || '24', 10) || 24));
  const now = Date.now();
  const cacheKey = `stats:${hours}`;
  const hit = statsCache.get(cacheKey);
  if (hit && hit.expiresAt > now) return c.json({ ...hit.value, cached: true });

  const from = now - hours * 3600 * 1000;
  if (!statsTotalCache || statsTotalCache.expiresAt <= now) {
    statsTotalCache = { value: await db.countRequestsAll(), expiresAt: now + STATS_TOTAL_TTL_MS };
  }
  const pool = await db.poolStats(from, statsTotalCache.value);
  // 附账户利用率
  const accounts = await db.listAccounts(false);
  const el = new Eligibility(db);
  await el.warmUsage(accounts);
  const utilization = accounts.map((a) => ({ id: a.id, name: a.name, utilization: Math.round(el.utilization(a, Date.now())), capacity: el.capacity ? el.capacity(a, Date.now()) : null }));
  const value = { ...pool, utilization, cached: false };
  statsCache.set(cacheKey, { value, expiresAt: now + STATS_CACHE_TTL_MS });
  return c.json(value);
});

api.get('/requests', async (c) => {
  const db = getStateStore(c.env);
  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 200);
  return c.json({ requests: await db.recentRequests(limit) });
});

api.delete('/requests', async (c) => {
  const db = getStateStore(c.env);
  await db.clearRequests();
  return c.json({ ok: true });
});

api.post('/requests/prune', async (c) => {
  const db = getStateStore(c.env);
  const body = await c.req.json().catch(() => ({}));
  const keepDays = Math.max(1, Math.min(365, parseInt(String(body.keepDays || '30'), 10)));
  const deleted = await db.pruneRequests(keepDays);
  return c.json({ ok: true, deleted, keepDays });
});

// ---------- 熔断状态 ----------
api.get('/circuits', async (c) => {
  const snap = await getStateStore(c.env).snapshotAll();
  return c.json(snap);
});

// ---------- 可用模型 ----------
// 聚合各账户上游 /models, 标注每个模型被哪些 key 支持。
// 结果缓存在 settings (TTL 10 分钟), ?refresh=1 或 POST /models/refresh 强制刷新。
const MODELS_CACHE_KEY = '***';
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
// 缓存结构版本号 — 变更字段结构时+1, 使旧格式缓存失效, 避免拿到缺 Context Length 的旧数据
const MODELS_CACHE_VERSION = 2;

// 上游未返回 context_length 时的内置兜底表 (常见模型), 依 key 子串匹配
// 顺序即优先级：越具体的规则放越前面
const KNOWN_CONTEXTS: [RegExp, number][] = [
  // ========== NVIDIA Nemotron 系列 (NIM API) ==========
  [/nemotron-3-ultra/i, 1000000], [/nemotron-3-super/i, 1000000], [/nemotron-3-ultra-550b/i, 1000000],
  [/nemotron-4-340b/i, 1000000], [/nemotron-4/i, 1000000],
  [/nemotron-3-nano/i, 131072], [/nemotron-3/i, 131072], [/nemotron/i, 131072],
  [/nemotron-ultra-253b/i, 1000000], [/nemotron-51b/i, 131072], [/nemotron-70b/i, 131072],

  // ========== DeepSeek ==========
  [/deepseek-v4/i, 200000], [/deepseek-v3/i, 200000], [/deepseek-coder/i, 16384], [/deepseek/i, 128000],

  // ========== OpenAI / GPT ==========
  [/gpt-4o/i, 128000], [/gpt-4-turbo/i, 128000], [/gpt-4/i, 8192], [/gpt-3\.5/i, 16385],
  [/o1/i, 200000], [/o3/i, 200000],
  [/gpt-oss/i, 131072],

  // ========== Anthropic Claude ==========
  [/claude-3-5/i, 200000], [/claude-3-7/i, 200000], [/claude-3-opus/i, 200000], [/claude/i, 100000],

  // ========== Google ==========
  [/gemini/i, 1000000],
  [/gemma-4/i, 131072], [/gemma-3/i, 131072], [/gemma-2/i, 8192], [/gemma/i, 8192],   // Gemma 4/3: 128k, Gemma 2/1: 8k
  [/codegemma/i, 8192], [/recurrentgemma/i, 8192], [/diffusiongemma/i, 8192],

  // ========== Meta / Llama 衍生 (须在 Google llama 通用规则之前，避免 codellama 被拦截) ==========
  [/codellama/i, 16384], [/llama-guard/i, 8192], [/muse-glimmer/i, 8192],

  // ========== Google Llama 系列 ==========
  [/llama-3\.2/i, 131072], [/llama-3\.1/i, 131072], [/llama3-/i, 131072], [/llama-3/i, 8192], [/llama-2/i, 4096], [/llama/i, 4096],

  // ========== Microsoft Phi ==========
  [/phi-3.*vision/i, 131072], [/phi-3\.5/i, 131072], [/phi-3/i, 4096], [/phi-4/i, 131072], [/phi/i, 4096],

  // ========== Mistral 系列 ==========
  [/mistral-large-2/i, 131072], [/mistral-large/i, 128000],
  [/codestral/i, 32768], [/mistral-nemo/i, 131072], [/mistral-7b/i, 32768], [/mistral/i, 32768],
  [/mixtral-8x22b/i, 65536], [/mixtral-8x7b/i, 32768], [/mixtral/i, 32768],

  // ========== Moonshot Kimi ==========
  [/kimi-k3/i, 200000], [/kimi-k2/i, 200000], [/kimi/i, 200000],

  // ========== 01.ai Yi ==========
  [/yi-large/i, 200000], [/yi-1\.5/i, 200000], [/yi/i, 200000],

  // ========== AI21 Jamba ==========
  [/jamba-1\.5/i, 262144], [/jamba/i, 262144],

  // ========== Writer Palmyra ==========
  [/palmyra.*32k/i, 32768], [/palmyra.*122b/i, 131072], [/palmyra/i, 32768],

  // ========== IBM Granite ==========
  [/granite-34b-code/i, 8192], [/granite-8b-code/i, 8192], [/granite-3\.0.*8b/i, 4096], [/granite-3\.0.*3b/i, 4096], [/granite/i, 4096],

  // ========== Databricks DBRX ==========
  [/dbrx/i, 32768],

  // ========== Qwen ==========
  [/qwen-2\.5/i, 131072], [/qwen-2/i, 32768], [/qwen/i, 131072],

  // ========== Z.ai GLM ==========
  [/glm-5/i, 131072], [/glm-4/i, 131072], [/glm/i, 128000],

  // ========== Zyphra Zamba ==========
  [/zamba2/i, 131072], [/zamba/i, 131072],

  // ========== 其它常见 ==========
  [/starcoder2/i, 16384], [/starcoder/i, 8192],
  [/sea-lion/i, 4096],
];

/** 解析单个上游 model 对象里的 context_length (OpenAI 风格 context_length / OpenRouter 风格同名字段) */
function contextOfModelEntry(m: any): number | undefined {
  if (m && typeof m === 'object') {
    const v = m?.context_length ?? m?.max_context_length ?? m?.max_context_tokens;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return undefined;
}

/** 对单个模型 ID 求 context length: 优先上游返回, 否则 KNOWN_CONTEXTS 兜底, 都没有则 null */
function resolveContextLength(id: string, perAccount: AccountModels[]): number | null {
  for (const pa of perAccount) {
    const v = pa.context?.[id];
    if (typeof v === 'number' && v > 0) return v;
  }
  for (const [re, l] of KNOWN_CONTEXTS) {
    if (re.test(id)) return l;
  }
  return null;
}

interface AccountModels {
  account: string; account_id: string; ok: boolean; error?: string;
  models: string[]; context: Record<string, number>; fetched_at: number;
}

async function fetchModelsForAccount(env: Env, acc: Account): Promise<AccountModels> {
  const base: AccountModels = {
    account: acc.name, account_id: acc.id, ok: false, models: [], context: {}, fetched_at: Date.now(),
  };
  if (!acc.base_url && acc.provider === 'custom') return { ...base, error: 'no base_url' };
  try {
    const url = modelsUrlFor(acc, env);
    const res = await fetch(url, {
      headers: { accept: 'application/json', ...modelsAuthFor(acc) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ...base, error: `upstream_${res.status}` };
    const j: any = await res.json();
    // OpenAI 兼容: {data:[{id}]}; Anthropic: {data:[{id}]}; 兜底: 字符串数组
    const entries = Array.isArray(j?.data)
      ? (j.data as any[])
      : Array.isArray(j?.models) ? j.models : [];
    const models: string[] = [];
    const context: Record<string, number> = {};
    for (const e of entries) {
      const id = typeof e === 'string' ? e : e?.id;
      if (!id) continue;
      models.push(id);
      const cl = contextOfModelEntry(e);
      if (cl) context[id] = cl;
    }
    return { ...base, ok: true, models: [...new Set(models)].sort(), context };
  } catch (e: any) {
    return { ...base, error: e?.name === 'TimeoutError' ? 'timeout' : String(e?.message ?? e) };
  }
}

// 单飞: 并发 refresh (含 ?refresh=1 连点) 只放行一次真实上游扇出, 其余复用同一 Promise
let modelsRefreshInflight: Promise<{ version: number; per_account: AccountModels[]; fetched_at: number }> | null = null;

async function refreshAllModels(env: Env, store: StateStore): Promise<{ version: number; per_account: AccountModels[]; fetched_at: number }> {
  if (modelsRefreshInflight) return modelsRefreshInflight;
  const run = async () => {
    const accounts = await store.listAccounts(false);
    const usable = accounts.filter((a: any) => a.api_key || a.enc_key);
    // allSettled: 单个上游拖 15s 超时不拖垮整个面板 (P2)
    const settled = await Promise.allSettled(usable.map((a) => fetchModelsForAccount(env, a)));
    const perAccount: AccountModels[] = settled.map((r, i) =>
      r.status === 'fulfilled'
        ? r.value
        : {
            account: usable[i].name, account_id: usable[i].id, ok: false, models: [], context: {},
            error: String((r as PromiseRejectedResult).reason ?? 'failed'), fetched_at: Date.now(),
          },
    );
    const result = { version: MODELS_CACHE_VERSION, per_account: perAccount, fetched_at: Date.now() };
    await store.setSetting(MODELS_CACHE_KEY, JSON.stringify(result));
    invalidateSettings();
    return result;
  };
  const p = run().finally(() => { modelsRefreshInflight = null; });
  modelsRefreshInflight = p;
  return p;
}

function aggregateModels(data: { version?: number; per_account: AccountModels[]; fetched_at: number }) {
  const byModel = new Map<string, string[]>();
  for (const pa of data.per_account) {
    for (const m of pa.models) {
      byModel.set(m, [...(byModel.get(m) ?? []), pa.account]);
    }
  }
  return {
    fetched_at: data.fetched_at,
    models: [...byModel.entries()]
      .sort((a, b) => (b[1].length - a[1].length) || a[0].localeCompare(b[0]))
      .map(([id, accounts]) => ({
        id,
        accounts,
        context_length: resolveContextLength(id, data.per_account),
      })),
    per_account: data.per_account.map((pa) => ({
      account: pa.account, ok: pa.ok, error: pa.error ?? null, count: pa.models.length,
    })),
  };
}

api.get('/models', async (c) => {
  const db = getStateStore(c.env);
  const refresh = c.req.query('refresh') === '1';
  let data: { version?: number; per_account: AccountModels[]; fetched_at: number } | null = null;
  if (!refresh) {
    const raw = await db.getSetting(MODELS_CACHE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.version === MODELS_CACHE_VERSION && Date.now() - parsed.fetched_at < MODELS_CACHE_TTL_MS) data = parsed;
      } catch { /* 缓存损坏 -> 刷新 */ }
    }
  }
  if (!data) data = await refreshAllModels(c.env, db);
  return c.json(aggregateModels(data));
});

api.post('/models/refresh', async (c) => {
  const db = getStateStore(c.env);
  const data = await refreshAllModels(c.env, db);
  return c.json(aggregateModels(data));
});

api.post('/reset-all', async (c) => {
  // 单次 DO resetAll: 熔断快照 + 计数器 + 自动恢复限流暂停账户
  await getStateStore(c.env).resetAll();
  return c.json({ ok: true });
});

// ---------- 轮换预览 ----------
api.post('/preview', async (c) => {
  const db = getStateStore(c.env);
  const body = await c.req.json().catch(() => ({}));
  const strategy = body.strategy ?? 'fefo';
  const durationHours = body.session_duration_hours ?? 5;
  const budget5h = body.fefo_budget_5h ? Number(body.fefo_budget_5h) : 500_000;
  const budgetWeekly = body.fefo_budget_weekly ? Number(body.fefo_budget_weekly) : 3_500_000;

  const accounts = await db.listAccounts(false);
  const el = new Eligibility(db, { budget5h, budgetWeekly });
  await el.warmUsage(accounts);
  const balancer = buildBalancer(strategy, durationHours);
  const meta = {
    path: '/wire/openai/v1/chat/completions',
    method: 'POST',
    requestedModel: body.model ?? null,
    affinityKey: body.affinityKey ?? null,
    header: new Headers(),
    body: '{}',
    strategy,
  } as any;
  const ranked = balancer.rank(accounts, meta, el);
  const ordered = ranked.map((a) => ({ id: a.id, name: a.name, priority: a.priority, utilization: Math.round(el.utilization(a, Date.now())) }));
  return c.json({ strategy, selected: ordered[0] ?? null, ranked: ordered });
});

// 健康检查
api.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));