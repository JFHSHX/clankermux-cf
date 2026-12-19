// StateStore Durable Object — 全量状态单 blob 存储 (替代 D1, 2026-12-13 「去 D1 迁 DO」方案)
//
// 设计要点:
//   - 唯一 DO 实例 (name = 'state'), 唯一一行 blob:
//     {version, accounts[], settings{}, usage{}, requests(环形 ≤300), counters{...}}
//   - 内存热副本 + alarm(5s) 落盘 (storage 1 行写); 冷启动 blockConcurrencyWhile 读回 (1 行读)
//   - 请求热路径 0 DO 调用: worker 侧对 settings(3s)/accounts(5s)/usage(30s) 做 TTL 缓存
//   - 记账 1 个合并命令 (record): usage 增量 + 计数器 + 请求日志一次完成
//   - 429/超时处置 1 个命令 (penalize): 熔断 + 账户字段一起改
//   - 免费版 DO 配额 (SQLite 存储): 行读 ~1-3k/天, 行写 ~17k/天, DO 请求 <20k/天, 存储 <1MB
import type { Env } from './env.d';
import type { Account, ApiKey, UsageWindow } from './types';
import { RPM_WINDOW_MS } from './lib/api-keys';

export const BLOB_KEY = 'state';
export const BLOB_VERSION = 1;
const ALARM_MS = 5_000;
/** 内联落盘最小间隔: 突发请求下 ≤4 次写/秒, 兼顾实时性与 DO 写配额 */
// P1-5 (2026-12-19): 内联落盘间隔 250ms → 1s — 全量 blob put 写放大明显
// (免费版行写配额 ~17k/天), 高频请求下 4 写/秒太密; alarm 5s 兜底不变,
// 「DO 被逐出最多丢 ~1s 记账」; 配置类变更 (账户/key/设置) 例外 — 见 CONFIG_OPS,
// 它们在 handle 内立即落盘, 永不因防抖窗口丢失。
const INLINE_PERSIST_MS = 1_000;
/** 配置类 mutate op: handle 内立即落盘, 不走 1s 防抖 — 账户/key/设置等配置
 *  绝不能因 DO 逐出丢失 (T34.5/T40 回归根因); usage_add 等热路径 op 仍防抖。 */
const CONFIG_OPS = new Set([
  'set_setting', 'del_setting',
  'upsert_account', 'patch_account', 'delete_account',
  'clear_requests', 'prune_requests', 'reset_counters',
  'upsert_key', 'patch_key', 'delete_key', 'reset_key_usage',
]);
const REQUESTS_RING_MAX = 300;
const HOUR_BUCKET_KEEP = 48;

/** 请求日志行 — 与旧 D1 requests 表列名一致 (snake_case), 面板/迁移脚本零改动 */
export interface RequestRow {
  id: string;
  timestamp: number;
  method: string;
  path: string;
  account_id: string | null;
  provider: string | null;
  requested_model: string | null;
  actual_model: string | null;
  status_code: number;
  success: number;
  error_message: string | null;
  response_time_ms: number;
  failover_attempts: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  api_key_id: string | null;
  strategy: string;
  decision: string;
  affinity_key: string | null;
}

export interface HourBucket { requests: number; ok: number; tokens: number; ms: number }
export interface StateCounters {
  requestsTotal: number;
  requestsSuccess: number;
  requestsFailed: number;
  tokensTotal: number;
  /** key = Math.floor(ts / 3600_000) (UTC 小时) */
  hourly: Record<string, HourBucket>;
  /** accountId → {requests, tokens} 全量累计 (窗口统计由 hourly 汇总) */
  perAccount: Record<string, { requests: number; tokens: number }>;
}

export interface StateBlob {
  version: number;
  /** 单调递增版本号: 每次写入 +1, 用于排查/未来冲突合并 */
  seq: number;
  accounts: Account[];
  settings: Record<string, string>;
  usage: Record<string, UsageWindow>;
  requests: RequestRow[];
  counters: StateCounters;
  /** 下游 API Key (key 模块); 兼容旧 blob: load 时归一为 [] */
  keys: ApiKey[];
  /** keyId → RPM 滑动窗口时间戳 (仅保留最近 60s); 持久化以跨冷启动 */
  keyWindows: Record<string, number[]>;
}

export interface CircuitEntry { until: number; reason: string; status: number; probing: boolean; inFlight: number }

function emptyBlob(): StateBlob {
  return {
    version: BLOB_VERSION, seq: 0,
    accounts: [], settings: {}, usage: {}, requests: [],
    keys: [], keyWindows: {},
    counters: { requestsTotal: 0, requestsSuccess: 0, requestsFailed: 0, tokensTotal: 0, hourly: {}, perAccount: {} },
  };
}

function hourIndex(ts: number): number { return Math.floor(ts / 3600_000); }

// ---------- DO 侧内存态 (不进 blob: 熔断探测/并发槽是短命运行时状态) ----------
interface StorageLike {
  get<T>(key: string): Promise<T | null>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(t: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
interface StateLike { storage: StorageLike; blockConcurrencyWhile(fn: () => Promise<void>): Promise<void> }

export class StateStore {
  private blob: StateBlob = emptyBlob();
  private loaded = false;
  private dirty = false;
  private lastPersistAt = 0;
  private inflight = 0;
  private circuits = new Map<string, CircuitEntry>();
  private slots = new Map<string, number>();
  private env: Env;
  /** 最近一次 prune_requests 删除的行数 (mutate 响应带回) */
  private lastPruneCount = 0;

  /** blockConcurrencyWhile 的 promise (harness/test 可 await 加载完成) */
  private loadDone: Promise<void> = Promise.resolve();

  constructor(private state: StateLike, env: Env) {
    this.env = env;
    this.loadDone = this.state.blockConcurrencyWhile(() => this.load());
  }

  // ---------- 持久化 ----------
  private async load(): Promise<void> {
    if (this.loaded) return;
    let stored: StateBlob | null = null;
    try {
      stored = await this.state.storage.get<StateBlob>(BLOB_KEY);
    } catch (err) {
      // fail-closed: 读失败绝不退化成空 blob (否则后续 settle 的 persist 会把
      // accounts=[] 的空 blob 落盘, 直接覆盖真实数据 — T34 踩坑)。由 fetch()
      // 入口重试 load, 仍失败则 503 拒绝 mutate。
      this.loaded = false;
      console.error('[StateStore] load failed (fail-closed):', String((err as any)?.message || err));
      throw err;
    }
    if (!stored) {
      // 实例换名后的首启迁移 (env.STATE_LEGACY_NAME 指向旧实例)。
      // 背景: DO 实例带着 5s alarm 循环, 永不 idle 逐出, 也不会随新部署升级代码版本 —
      // 线上曾出现实例卡在旧版本 (state_get 不返回 keys / upsert_key 落到 unknown op),
      // 换实例名 + 首启拷数据即可无损切到新代码。
      const legacy = String((this.env as { STATE_LEGACY_NAME?: string })?.STATE_LEGACY_NAME ?? '').trim();
      if (legacy) {
        try {
          const ns = this.env?.STATE_STORE as any;
          const stub = ns?.get?.(ns?.idFromName?.(legacy));
          const s: any = stub ? await stub.state_get() : null;
          if (s && Array.isArray(s.accounts) && s.accounts.length > 0) {
            this.blob = {
              version: BLOB_VERSION, seq: Math.max(1, Number(s.seq) || 1),
              accounts: s.accounts, settings: s.settings ?? {},
              usage: s.usage ?? {}, requests: Array.isArray(s.requests) ? s.requests : [],
              keys: Array.isArray(s.keys) ? s.keys : [], keyWindows: s.keyWindows && typeof s.keyWindows === 'object' ? s.keyWindows : {},
              counters: s.counters ?? emptyBlob().counters,
            };
            await this.persist();
            console.log('[StateStore] migrated from legacy instance', legacy, '—', this.blob.accounts.length, 'accounts,', this.blob.keys.length, 'keys');
          }
        } catch (err) {
          console.error('[StateStore] legacy migration failed:', String((err as Error)?.message || err));
        }
      }
    }
    if (stored && stored.version === BLOB_VERSION) {
      this.blob = stored;
    } else if (stored) {
      // 版本不匹配: 保留旧数据外壳但结构按当前版本重建, 避免运行时报错
      this.blob = { ...emptyBlob(), accounts: stored.accounts ?? [], settings: stored.settings ?? {} };
    }
    // key 模块兼容: v1 blob 没有 keys/keyWindows 字段, 读出后归一 (不升 BLOB_VERSION,
    // 避免线上版本迁移分支把 accounts/settings 之外的数据丢掉)
    if (!Array.isArray(this.blob.keys)) this.blob.keys = [];
    if (!this.blob.keyWindows || typeof this.blob.keyWindows !== 'object') this.blob.keyWindows = {};
    // 首次部署 bootstrap: secret STATE_BOOTSTRAP (迁移脚本写入的 blob JSON)
    if (this.blob.seq === 0 && this.blob.accounts.length === 0 && this.env?.STATE_BOOTSTRAP) {
      try {
        const imported = JSON.parse(this.env.STATE_BOOTSTRAP) as StateBlob;
        if (imported && Array.isArray(imported.accounts)) {
          this.blob = {
            version: BLOB_VERSION, seq: 1,
            accounts: imported.accounts, settings: imported.settings ?? {},
            usage: imported.usage ?? {}, requests: imported.requests ?? [],
            keys: imported.keys ?? [], keyWindows: imported.keyWindows ?? {},
            counters: imported.counters ?? emptyBlob().counters,
          };
          console.log('[StateStore] imported bootstrap blob:', this.blob.accounts.length, 'accounts');
          await this.persist();
        }
      } catch (err) {
        console.error('[StateStore] STATE_BOOTSTRAP 解析失败, 以空状态启动:', String((err as any)?.message || err));
      }
    }
    this.loaded = true;
    // 持续 alarm 循环: 有变更就落盘, 无变更空转 (成本 = 1 次 DO 唤醒/5s)
    await this.state.storage.setAlarm(Date.now() + ALARM_MS);
  }

  private async persist(): Promise<void> {
    this.blob.seq += 1;
    await this.state.storage.put(BLOB_KEY, this.blob);
    this.dirty = false;
    this.lastPersistAt = Date.now();
  }

  /** 请求结束时调用: 空闲且有变更 -> 立即落盘 (把最坏丢失窗口从 5s 压到 ~1s) */
  private async settle(): Promise<void> {
    if (this.dirty && this.inflight === 0 && Date.now() - this.lastPersistAt > INLINE_PERSIST_MS) {
      await this.persist();
    }
  }

  async alarm(): Promise<void> {
    if (!this.loaded) await this.load();
    const now = Date.now();
    // 清理过期熔断 (不再写盘, 内存态)
    for (const [id, c] of this.circuits) if (c.until <= now) this.circuits.delete(id);
    // 清理 48h 前的分时桶 / 环形日志超长裁剪
    const minHour = hourIndex(now) - HOUR_BUCKET_KEEP;
    for (const k of Object.keys(this.blob.counters.hourly)) {
      if (Number(k) < minHour) delete this.blob.counters.hourly[k];
    }
    if (this.blob.requests.length > REQUESTS_RING_MAX) {
      this.blob.requests = this.blob.requests.slice(-REQUESTS_RING_MAX);
      this.dirty = true;
    }
    if (this.dirty) await this.persist();
    await this.state.storage.setAlarm(now + ALARM_MS);
  }

  // ---------- 用量窗口 ----------
  private addUsage(accountId: string, tokens5h: number, tokensTotal: number, at: number): void {
    const FIVE_H = 5 * 3600_000;
    const WEEK = 7 * 24 * 3600_000;
    let u = this.blob.usage[accountId];
    if (!u) {
      u = { accountId, window5hStart: null, update5hTokens: 0, windowWeeklyStart: null, updateWeeklyTokens: 0, lastUpdated: null };
      this.blob.usage[accountId] = u;
    }
    if (u.window5hStart == null || at - u.window5hStart >= FIVE_H) {
      u.window5hStart = at; u.update5hTokens = 0;
    }
    if (u.windowWeeklyStart == null || at - u.windowWeeklyStart >= WEEK) {
      u.windowWeeklyStart = at; u.updateWeeklyTokens = 0;
    }
    u.update5hTokens += tokens5h;
    u.updateWeeklyTokens += tokensTotal;
    u.lastUpdated = at;
  }

  private hour(at: number): HourBucket {
    const key = String(hourIndex(at));
    let b = this.blob.counters.hourly[key];
    if (!b) { b = { requests: 0, ok: 0, tokens: 0, ms: 0 }; this.blob.counters.hourly[key] = b; }
    return b;
  }

  // ---------- DO 入口 ----------
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/' && url.pathname !== '') {
      return new Response('not found', { status: 404 });
    }
    // fail-closed 闸门: 未成功加载 blob 前不响应任何命令 (防止空 blob 覆盖真实数据)
    if (!this.loaded) {
      try { await this.load(); } catch {
        return new Response(JSON.stringify({ error: 'state_store_load_failed' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
    }
    let body: any = {};
    try { body = await request.json(); } catch { /* 无 body */ }
    const cmd = String(body?.cmd ?? '');
    this.inflight++;
    try {
      const out = await this.handle(cmd, body);
      await this.settle();
      return new Response(JSON.stringify(out ?? {}), { headers: { 'content-type': 'application/json' } });
    } catch (err: any) {
      return new Response(JSON.stringify({ error: String(err?.message || err) }), { status: 500, headers: { 'content-type': 'application/json' } });
    } finally {
      this.inflight--;
      // 注意: handle 内 settle 时 inflight 仍 ≥1, 永远不落盘; 真正可靠的落盘点是
      // 这里 (inflight 归零后)。否则 5s 内的记账全靠 alarm, DO 被逐出即丢。
      void this.settle();
    }
  }

  private async handle(cmd: string, body: any): Promise<any> {
    switch (cmd) {
      case 'state_get':
        return { settings: this.blob.settings, accounts: this.blob.accounts, usage: this.blob.usage, requests: this.blob.requests, counters: this.blob.counters, keys: this.blob.keys, version: this.blob.version, seq: this.blob.seq };

      case 'mutate': {
        const ops = body.ops ?? [];
        for (const op of ops) this.applyOp(op);
        this.dirty = true;
        // P1-5b: 配置类 op 立即落盘 (绕过 settle 的 inflight===0 闸门 —
        // handle 内 settle 永远跳过, 见 fetch() finally 注释); 纯热路径 op 仍防抖。
        if (ops.some((op: any) => CONFIG_OPS.has(String(op?.op)))) await this.persist();
        // seq 语义 = 「下一次落盘的预告值」: 配置类分支刚已落盘, 此值比刚写入的大 1;
        // 当前全仓无消费者 — 勿当乐观锁/缓存失效凭据用 (评审 低-1)。
        return { ok: true, seq: this.blob.seq + 1, pruned: this.lastPruneCount };
      }

      // 合并记账: usage 增量 + 计数器 + 请求环形日志 (1 次 DO 调用)
      case 'record': {
        const at = Number(body.at ?? Date.now());
        const accountId = body.accountId ?? null;
        const tokens5h = Number(body.tokens5h ?? 0);
        const tokensTotal = Number(body.tokensTotal ?? 0);
        const entry = body.entry as RequestRow;
        for (const k of ['account_id','provider','requested_model','actual_model','error_message','api_key_id','affinity_key'] as const) entry[k] = entry[k] ?? null;
        if (tokens5h > 0) this.addUsage(accountId as string, tokens5h, tokensTotal, at);
        const accRow = this.blob.accounts.find((a) => a.id === accountId);
        if (accRow) {
          accRow.last_used = at;
          accRow.request_count = (accRow.request_count ?? 0) + 1;
          accRow.total_requests = (accRow.total_requests ?? 0) + 1;
        }
        const keyId = body.keyId ? String(body.keyId) : null;
        const keyTokens = Math.max(0, Number(body.keyTokens ?? 0));
        if (keyId) {
          const k = this.blob.keys.find((x) => x.id === keyId);
          if (k) {
            k.tokens_used = (k.tokens_used ?? 0) + keyTokens;
            k.requests_used = (k.requests_used ?? 0) + 1;
            k.last_used = at;
          }
        }
        if (entry) {
          this.blob.requests.push(entry);
          if (this.blob.requests.length > REQUESTS_RING_MAX) this.blob.requests.splice(0, this.blob.requests.length - REQUESTS_RING_MAX);
          this.blob.counters.requestsTotal++;
          if (entry.success === 1) this.blob.counters.requestsSuccess++; else this.blob.counters.requestsFailed++;
          this.blob.counters.tokensTotal += tokensTotal;
          const h = this.hour(entry.timestamp);
          h.requests++; h.ok += entry.success === 1 ? 1 : 0; h.tokens += tokensTotal; h.ms += entry.response_time_ms ?? 0;
          const pa = this.blob.counters.perAccount[String(accountId)] ?? { requests: 0, tokens: 0 };
          pa.requests++; pa.tokens += tokensTotal;
          this.blob.counters.perAccount[String(accountId)] = pa;
        }
        this.dirty = true;
        return { ok: true };
      }

      // 429/首字节超时处置: 熔断 + 账户字段一起改 (1 次 DO 调用)
      case 'penalize': {
        const accountId = String(body.accountId);
        const until = Number(body.until);
        this.circuits.set(accountId, { until, reason: String(body.reason ?? ''), status: Number(body.status ?? 0), probing: false, inFlight: 0 });
        this.slots.delete(accountId);
        const acc = this.blob.accounts.find((a) => a.id === accountId);
        if (acc) {
          acc.paused = 1;
          acc.pause_reason = 'rate_limit';
          acc.rate_limited_until = until;
          acc.rate_limited_reason = String(body.reason ?? '');
          acc.rate_limited_at = Date.now();
          acc.consecutive_rate_limits = Number(body.consecutive ?? 0);
        }
        this.dirty = true;
        return { ok: true };
      }

      // probe 成功: 清熔断 + 清账户冷却 (1 次 DO 调用)
      case 'recover': {
        const accountId = String(body.accountId);
        const c = this.circuits.get(accountId);
        if (c) { c.until = 0; c.probing = false; }
        this.circuits.delete(accountId);
        const acc = this.blob.accounts.find((a) => a.id === accountId);
        if (acc) {
          acc.rate_limited_until = null;
          acc.rate_limited_reason = null;
          acc.consecutive_rate_limits = 0;
          if (acc.pause_reason === 'rate_limit') { acc.paused = 0; acc.pause_reason = null; }
        }
        this.dirty = true;
        return { ok: true };
      }

      case 'circuit_break': {
        const accountId = String(body.accountId);
        this.circuits.set(accountId, { until: Number(body.until), reason: String(body.reason ?? ''), status: Number(body.status ?? 0), probing: false, inFlight: this.slots.get(accountId) ?? 0 });
        this.dirty = true;
        return { ok: true };
      }

      case 'try_probe': {
        const accountId = String(body.accountId);
        const cooldownUntil = Number(body.cooldownUntil ?? 0);
        const c = this.circuits.get(accountId);
        if (!c) return { allowed: true, reason: 'no circuit' };
        if (c.until > cooldownUntil) return { allowed: false, reason: 'still cooling' };
        if (c.probing) return { allowed: false, reason: 'probe in flight' };
        // 探测已超时 -> 允许下一个探测
        if (c.inFlight > 0 && cooldownUntil > 0) { /* 旧探测已由 alarm 清理 */ }
        c.probing = true;
        return { allowed: true, reason: 'probe granted' };
      }

      case 'probe_complete': {
        const accountId = String(body.accountId);
        const c = this.circuits.get(accountId);
        if (c) { c.probing = false; if (!body.recovered) c.until = 0; }
        return { ok: true };
      }

      case 'acquire_slot': {
        const accountId = String(body.accountId);
        const max = Number(body.maxConcurrent ?? 0);
        const n = this.slots.get(accountId) ?? 0;
        if (n >= max) return { allowed: false };
        this.slots.set(accountId, n + 1);
        return { allowed: true };
      }

      case 'release_slot': {
        const accountId = String(body.accountId);
        const n = this.slots.get(accountId) ?? 0;
        if (n <= 1) this.slots.delete(accountId); else this.slots.set(accountId, n - 1);
        return { ok: true };
      }

      // key 模块: RPM 滑动窗口 + token 配额原子准入 (一次 DO 调用; 失败即拒绝,
      // 不消耗配额 — 拒绝的请求不计入请求数/用量)
      case 'key_admit': {
        const id = String(body.id);
        const now = Number(body.now ?? Date.now());
        const k = this.blob.keys.find((x) => x.id === id);
        if (!k) return { ok: false, reason: 'key_not_found' };
        const rpmLimit = Number(k.rpm_limit ?? 0);
        const quota = Number(k.token_quota ?? 0);
        let win = this.blob.keyWindows[id] ?? [];
        win = win.filter((ts) => ts > now - RPM_WINDOW_MS);
        const used = win.length;
        if (rpmLimit > 0 && used >= rpmLimit) {
          this.blob.keyWindows[id] = win;
          const oldest = win.length > 0 ? Math.min(...win) : now;
          return { ok: false, reason: 'rate_limited', used, retryAfterMs: Math.max(1_000, oldest + RPM_WINDOW_MS - now) };
        }
        if (quota > 0 && (k.tokens_used ?? 0) >= quota) {
          return { ok: false, reason: 'quota_exceeded', tokensUsed: k.tokens_used ?? 0 };
        }
        win.push(now);
        this.blob.keyWindows[id] = win;
        return { ok: true, used: used + 1 };
      }
      case 'snapshot':
        return { circuits: Object.fromEntries(this.circuits), version: this.blob.version, seq: this.blob.seq };

      case 'reset_all':
        this.circuits.clear(); this.slots.clear();
        return { ok: true };

      case 'usage_snapshot':
        return { usage: this.blob.usage };

      case 'import_blob': {
        const imported = body.blob as StateBlob;
        if (imported && Array.isArray(imported.accounts)) {
          this.blob = {
            version: BLOB_VERSION, seq: 1,
            accounts: imported.accounts, settings: imported.settings ?? {},
            usage: imported.usage ?? {}, requests: imported.requests ?? [],
            counters: imported.counters ?? emptyBlob().counters,
            keys: imported.keys ?? [], keyWindows: imported.keyWindows ?? {},
          };
          await this.persist();
          return { ok: true, accounts: this.blob.accounts.length };
        }
        return { ok: false, error: 'invalid blob' };
      }

      default:
        return { error: 'unknown cmd: ' + cmd };
    }
  }

  // ---------- ops (mutate) ----------
  private applyOp(op: any): void {
    const accs = this.blob.accounts;
    switch (op?.op) {
      case 'set_setting': this.blob.settings[String(op.key)] = String(op.value); break;
      case 'del_setting': delete this.blob.settings[String(op.key)]; break;
      case 'upsert_account': {
        const a = op.account as Account;
        const i = accs.findIndex((x) => x.id === a.id);
        const full: Account = {
          id: a.id, name: a.name, provider: a.provider ?? 'custom', base_url: a.base_url ?? null,
          api_key: a.api_key ?? null, enc_key: a.enc_key ?? null, created_at: a.created_at ?? Date.now(),
          last_used: a.last_used ?? null, request_count: a.request_count ?? 0, total_requests: a.total_requests ?? 0,
          priority: a.priority ?? 0, weight: a.weight ?? 1, paused: a.paused ?? 0, pause_reason: a.pause_reason ?? null,
          rate_limited_until: a.rate_limited_until ?? null, rate_limited_reason: a.rate_limited_reason ?? null,
          rate_limited_at: a.rate_limited_at ?? null, consecutive_rate_limits: a.consecutive_rate_limits ?? 0,
          session_start: a.session_start ?? null, session_request_count: a.session_request_count ?? 0,
          auto_fallback: a.auto_fallback ?? 1, max_concurrent: a.max_concurrent ?? 0,
          model_mappings: a.model_mappings ?? null, custom_headers: a.custom_headers ?? null,
          notes: a.notes ?? null, disabled: a.disabled ?? 0,
        };
        if (i >= 0) accs[i] = full; else accs.push(full);
        break;
      }
      case 'patch_account': {
        const i = accs.findIndex((x) => x.id === op.id);
        if (i >= 0) Object.assign(accs[i], op.patch ?? {});
        break;
      }
      case 'delete_account': {
        const i = accs.findIndex((x) => x.id === op.id);
        if (i >= 0) accs.splice(i, 1);
        delete this.blob.usage[String(op.id)];
        delete this.blob.counters.perAccount[String(op.id)];
        break;
      }
      case 'clear_requests':
        this.blob.requests = [];
        break;
      case 'prune_requests': {
        const cutoff = Date.now() - Number(op.keepDays ?? 30) * 86400_000;
        const before = this.blob.requests.length;
        this.blob.requests = this.blob.requests.filter((r) => r.timestamp >= cutoff);
        this.blob.counters.hourly = Object.fromEntries(
          Object.entries(this.blob.counters.hourly).filter(([k]) => Number(k) >= hourIndex(cutoff)),
        );
        this.lastPruneCount = before - this.blob.requests.length;
      }
      case 'usage_add': {
        const accountId = String(op.accountId);
        const at = Number(op.at ?? Date.now());
        if (Number(op.tokens ?? 0) > 0) this.addUsage(accountId, Number(op.tokens5h ?? op.tokens ?? 0), Number(op.tokensTotal ?? op.tokens ?? 0), at);
        break;
      }
      case 'reset_counters':
        this.blob.counters = emptyBlob().counters;
        break;
      case 'upsert_key': {
        const k = op.key as ApiKey;
        const i = this.blob.keys.findIndex((x) => x.id === k.id);
        const fullKey: ApiKey = {
          id: k.id, key: k.key, name: k.name ?? '', created_at: k.created_at ?? Date.now(),
          disabled: k.disabled ?? 0, allowed_models: k.allowed_models ?? null,
          rpm_limit: Number(k.rpm_limit ?? 0), token_quota: Number(k.token_quota ?? 0),
          tokens_used: Number(k.tokens_used ?? 0), requests_used: Number(k.requests_used ?? 0),
          last_used: k.last_used ?? null, notes: k.notes ?? null,
        };
        if (i >= 0) this.blob.keys[i] = { ...this.blob.keys[i], ...fullKey };
        else this.blob.keys.push(fullKey);
        break;
      }
      case 'patch_key': {
        const i = this.blob.keys.findIndex((x) => x.id === op.id);
        if (i >= 0) Object.assign(this.blob.keys[i], op.patch ?? {});
        break;
      }
      case 'delete_key': {
        const i = this.blob.keys.findIndex((x) => x.id === op.id);
        if (i >= 0) this.blob.keys.splice(i, 1);
        delete this.blob.keyWindows[String(op.id)];
        break;
      }
      case 'reset_key_usage': {
        const i = this.blob.keys.findIndex((x) => x.id === op.id);
        if (i >= 0) { this.blob.keys[i].tokens_used = 0; this.blob.keys[i].requests_used = 0; }
        delete this.blob.keyWindows[String(op.id)];
        break;
      }
      default:
        console.error('[StateStore] unknown op', op?.op);
    }
  }
}
