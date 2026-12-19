// StateStore 客户端 — Worker 侧访问 DO 状态的唯一入口 (替代 lib/db.ts)
// 方法名与旧 Db 保持一致 (getAllSettings/listAccounts/setSetting/recordRequest...),
// 因此 index/proxy/api 的调用点几乎不用改; 区别在底层:
//   - 读: 一次 state_get (settings+accounts+usage 一体), 由 cache.ts TTL 缓存削峰
//   - 写: 一次合并命令 (record/penalize/recover), 不再一请求三次写
//   - 计数/环形日志在 DO 内完成, D1 行读/行写配额问题彻底消失
import type { Env } from '../env.d';
import type { Account, ApiKey, UsageWindow } from '../types';
import type { RequestRow } from '../state-store-do';
import { getSettingsCached, getAccountsCached, getUsageCached, getKeysCached, getKeyByValueCached } from './cache';

export interface DurableObjectStubLike { fetch(input: any, init?: any): Promise<Response> }

// 允许 undefined: 调用方 (proxy) 直接透传 meta.requestedModel 等可选字段,
// 落库前统一 ?? null 归一 — 这一步在 state-store-do.ts record 分支做。
export interface RecordEntry {
  id: string; timestamp: number; method: string; path: string;
  account_id: string | null | undefined; provider: string | null | undefined; requested_model: string | null | undefined;
  actual_model: string | null | undefined; status_code: number; success: number; error_message: string | null | undefined;
  response_time_ms: number; failover_attempts: number; api_key_id: string | null | undefined;
  strategy: string; decision: string; affinity_key: string | null | undefined;
  prompt_tokens: number; completion_tokens: number; cache_read_tokens: number;
  cache_creation_tokens: number; total_tokens: number;
}

export type Op =
  | { op: 'set_setting'; key: string; value: string }
  | { op: 'del_setting'; key: string }
  | { op: 'upsert_account'; account: Partial<Account> & { id: string; name: string } }
  | { op: 'patch_account'; id: string; patch: Partial<Account> }
  | { op: 'delete_account'; id: string }
  | { op: 'clear_requests' }
  | { op: 'prune_requests'; keepDays: number }
  | { op: 'reset_counters' };

/** DO 实例名: 默认 'state'; 可用 var STATE_DO_NAME 覆盖 (切新实例 = 切新代码版本) */
const stateDoName = (env: Env): string => String((env as { STATE_DO_NAME?: string })?.STATE_DO_NAME ?? '').trim() || 'state';

export class StateStore {
  private stub: DurableObjectStubLike;

  constructor(env: Env) {
    const id = (env.STATE_STORE as any).idFromName(stateDoName(env));
    this.stub = (env.STATE_STORE as any).get(id) as DurableObjectStubLike;
  }

  private async cmd<T = any>(body: Record<string, unknown>): Promise<T> {
    const res = await this.stub.fetch('https://do.invalid/', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const j = await res.json() as any;
    if (j && j.error && res.status !== 200) throw new Error(String(j.error));
    return j as T;
  }

  /**
   * 一次性导入完整 state blob (D1 → DO 迁移, 2026-12-13)。
   * /api/admin/import 鉴权通过后调用; DO 端 import_blob 会整体覆盖 blob 并持久化。
   */
  async importBlob(blob: {
    accounts: Account[];
    settings?: Record<string, string>;
    usage?: Record<string, UsageWindow>;
    requests?: RequestRow[];
    counters?: any;
  }): Promise<{ ok: boolean; accounts?: number; error?: string }> {
    return this.cmd({ cmd: 'import_blob', blob });
  }

  // ---------- 读 ----------
  async stateGet(): Promise<{
    settings: Record<string, string>; accounts: Account[]; usage: Record<string, UsageWindow>;
    requests: RequestRow[]; counters: any; keys: ApiKey[]; version: number; seq: number;
  }> {
    return this.cmd({ cmd: 'state_get' });
  }

  /** settings 全量读 (TTL 3s + serve-stale; DO 读失败不让代理 500) */
  async getAllSettings(): Promise<Record<string, string>> {
    return getSettingsCached(async () => (await this.stateGet()).settings);
  }

  async getSetting(key: string): Promise<string | null> {
    const s = await this.getAllSettings();
    return s[key] ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'set_setting', key, value }] });
  }

  /** 账户表读 (TTL 5s + serve-stale) */
  async listAccounts(includeDisabled = false): Promise<Account[]> {
    const all = await getAccountsCached(async () => (await this.stateGet()).accounts, 5_000, 'all');
    return includeDisabled ? all : all.filter((a) => !a.disabled);
  }

  /** 用量读: 一次 state_get 拿全池; TTL 30s (FEFO 有界偏差, 换取 DO 请求数 <20k/天) */
  async getUsageMany(ids: string[]): Promise<Map<string, UsageWindow>> {
    const key = 'usage:' + ids.slice().sort().join(',');
    const usage = await getUsageCached(key, async () => (await this.stateGet()).usage, 30_000);
    const out = new Map<string, UsageWindow>();
    for (const id of ids) {
      const u = usage[id];
      if (u) out.set(id, { ...u });
    }
    return out;
  }

  // ---------- 账户写 ----------
  async createAccount(a: Partial<Account> & { id: string; name: string }): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'upsert_account', account: a }] });
  }

  async updateAccount(id: string, patch: Partial<Account>): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'patch_account', id, patch }] });
  }

  async deleteAccount(id: string): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'delete_account', id }] });
  }

  async pauseAccount(id: string, reason: string): Promise<void> {
    await this.updateAccount(id, { paused: 1, pause_reason: reason } as Partial<Account>);
  }

  async resumeAccount(id: string): Promise<void> {
    await this.updateAccount(id, { paused: 0, pause_reason: null, rate_limited_until: null, consecutive_rate_limits: 0 } as Partial<Account>);
  }

  async setRateLimit(id: string, until: number | null, reason: string | null, consecutive: number): Promise<void> {
    await this.updateAccount(id, {
      rate_limited_until: until, rate_limited_reason: reason, consecutive_rate_limits: consecutive,
    } as Partial<Account>);
  }

  async setSessionStart(id: string, at: number): Promise<void> {
    await this.updateAccount(id, { session_start: at, session_request_count: 0 } as Partial<Account>);
  }

  /** 请求计数原子自增 (联系人上次使用时间/命中数) */
  async touchUsedIncr(id: string): Promise<void> {
    const st = await this.stateGet();
    const acc = st.accounts.find((a) => a.id === id);
    if (!acc) return;
    await this.updateAccount(id, { last_used: Date.now(), request_count: (acc.request_count ?? 0) + 1, total_requests: (acc.total_requests ?? 0) + 1 } as Partial<Account>);
  }

  /** 用量累加 (5h + 周双窗口; DO 内原子) */
  async addTokens(id: string, total: number, at: number): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'usage_add', accountId: id, tokens5h: total, tokensTotal: total, at }] });
  }

  // ---------- 日志 / 统计 ----------
  async recordRequest(entry: RecordEntry, key?: { keyId: string; keyTokens: number }): Promise<void> {
    await this.cmd({ cmd: 'record', accountId: entry.account_id, at: entry.timestamp, entry, tokens5h: 0, tokensTotal: 0, keyId: key?.keyId ?? null, keyTokens: key?.keyTokens ?? 0 });
  }

  /** 合并记账 (P0a): usage + 计数 + 日志一次 DO 调用, 客户端不等待 */
  async recordUsageAndLog(o: { accountId: string; at: number; tokens5h: number; tokensTotal: number; entry: RecordEntry; keyId?: string | null; keyTokens?: number }): Promise<void> {
    await this.cmd({ cmd: 'record', accountId: o.accountId, at: o.at, entry: o.entry, tokens5h: o.tokens5h, tokensTotal: o.tokensTotal, keyId: o.keyId ?? null, keyTokens: o.keyTokens ?? 0 });
  }

  // ---------- key 模块 (下游 API Key) ----------
  /** 全量 key (TTL 3s 缓存, 管理写入后 invalidateKeys; 含明文 key, 仅内部查表用) */
  async listKeys(): Promise<ApiKey[]> {
    return getKeysCached(async () => (await this.stateGet()).keys ?? []);
  }

  /** 热路径按明文 key 查表 (P1-3: O(1) Map 索引, 不走全量数组拷贝)。
   *  返回的是缓存内共享对象 — 调用方只读, 勿 mutate (评审 低-4)。 */
  async findKeyByValue(key: string): Promise<ApiKey | null> {
    return getKeyByValueCached(async () => (await this.stateGet()).keys ?? [], key);
  }

  async createKey(k: ApiKey): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'upsert_key', key: k }] });
  }

  async updateKey(id: string, patch: Partial<ApiKey>): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'patch_key', id, patch }] });
  }

  async deleteKey(id: string): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'delete_key', id }] });
  }

  async resetKeyUsage(id: string): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'reset_key_usage', id }] });
  }

  /** RPM/配额准入 (DO 内原子): ok=false 时 reason = rate_limited | quota_exceeded | key_not_found */
  async admitKey(id: string): Promise<{ ok: boolean; reason?: string; retryAfterMs?: number }> {
    return this.cmd({ cmd: 'key_admit', id, now: Date.now() });
  }

  async poolStats(fromTs?: number, total?: number): Promise<Record<string, unknown>> {
    const st = await this.stateGet();
    const from = fromTs ?? Date.now() - 3600_000;
    const inWindow = st.requests.filter((r) => r.timestamp >= from);
    const requests = inWindow.length;
    const ok = inWindow.filter((r) => r.success === 1).length;
    const avgMs = requests > 0 ? Math.round(inWindow.reduce((s, r) => s + (r.response_time_ms ?? 0), 0) / requests) : 0;
    const byAccountMap = new Map<string, { account_id: string; c: number; ok: number }>();
    for (const r of inWindow) {
      if (r.account_id == null) continue;
      const k = r.account_id;
      const cur = byAccountMap.get(k) ?? { account_id: k, c: 0, ok: 0 };
      cur.c++; cur.ok += r.success === 1 ? 1 : 0;
      byAccountMap.set(k, cur);
    }
    const byModelMap = new Map<string, number>();
    for (const r of inWindow) {
      const m = r.requested_model;
      if (!m) continue;
      byModelMap.set(m, (byModelMap.get(m) ?? 0) + 1);
    }
    return {
      total: total ?? st.counters.requestsTotal,
      window: { from, requests, ok, avgMs },
      byAccount: [...byAccountMap.values()],
      byModel: [...byModelMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([requested_model, c]) => ({ requested_model, c })),
    };
  }

  async countRequestsAll(): Promise<number> {
    return (await this.stateGet()).counters.requestsTotal;
  }

  async recentRequests(limit = 50): Promise<RequestRow[]> {
    const rows = (await this.stateGet()).requests;
    return rows.slice().reverse().slice(0, limit);
  }

  async clearRequests(): Promise<void> {
    await this.cmd({ cmd: 'mutate', ops: [{ op: 'clear_requests' }] });
  }

  async pruneRequests(keepDays = 30): Promise<number> {
    const r = await this.cmd<{ pruned?: number }>({ cmd: 'mutate', ops: [{ op: 'prune_requests', keepDays }] });
    return r.pruned ?? 0;
  }

  // ---------- 熔断 / 探测 / 并发 (DO 内存态) ----------
  async snapshotAll(): Promise<{ circuits: Record<string, any> }> {
    return this.cmd({ cmd: 'snapshot' });
  }

  /** 429/首字节超时: 熔断 + 账户字段一次改完 (替代旧 circuitBreak+setRateLimit+pauseAccount 三次写) */
  async penalize(o: { accountId: string; until: number; reason: string; status: number; consecutive: number }): Promise<void> {
    await this.cmd({ cmd: 'penalize', ...o });
  }

  async circuitBreak(accountId: string, until: number, reason: string, status: number): Promise<void> {
    await this.cmd({ cmd: 'circuit_break', accountId, until, reason, status });
  }

  async recover(accountId: string): Promise<void> {
    await this.cmd({ cmd: 'recover', accountId });
  }

  async tryProbe(accountId: string, cooldownUntil: number): Promise<{ allowed: boolean; reason: string }> {
    return this.cmd({ cmd: 'try_probe', accountId, cooldownUntil });
  }

  async probeComplete(accountId: string, recovered: boolean): Promise<void> {
    await this.cmd({ cmd: 'probe_complete', accountId, recovered });
  }

  async acquireSlot(accountId: string, maxConcurrent: number): Promise<boolean> {
    const r = await this.cmd<{ allowed: boolean }>({ cmd: 'acquire_slot', accountId, maxConcurrent });
    return r.allowed === true;
  }

  async releaseSlot(accountId: string): Promise<void> {
    await this.cmd({ cmd: 'release_slot', accountId });
  }

  async doResetAll(): Promise<void> {
    await this.cmd({ cmd: 'reset_all' });
  }

  /** 管理端 reset-all: 清熔断 + 恢复 rate_limit 暂停的账户 (替代旧 D1 循环) */
  async resetAll(): Promise<void> {
    await this.doResetAll();
    const accounts = await this.stateGet();
    for (const a of accounts.accounts) {
      if (a.pause_reason === 'rate_limit') await this.resumeAccount(a.id);
    }
  }
}

/** 便捷构造: 每个请求/处理器创建一个 (内部 stub 很轻, DO 实例由 runtime 缓存) */
export function getStateStore(env: Env): StateStore {
  return new StateStore(env);
}
