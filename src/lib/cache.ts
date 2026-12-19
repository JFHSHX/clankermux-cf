// 模块级 TTL 缓存 — 消除每请求重复的 D1 读 (settings / 账户表 / 用量表)。
//  - 读端: 命中直接返回, 未命中才查 D1。
//  - 写端: 管理 API 变更后立即 invalidate, 保证面板写入立即生效。
//  - 兜底 1 (TTL): 即使漏了 invalidate, TTL 到期也会自愈 (秒级最终一致)。
//  - 兜底 2 (serve-stale): D1 读失败 (读配额耗尽/限流) 时返回上一次成功值,
//    不让代理整体 500 — 2026-12-12 线上事故 (D1 免费版每日行读配额耗尽) 后新增。
export interface CacheEntry<T> { value: T; expiresAt: number }

const SETTINGS_TTL_MS = 3_000;
const ACCOUNTS_TTL_MS = 5_000;
const USAGE_TTL_MS = 10_000;

let settingsEntry: CacheEntry<Record<string, string>> | null = null;
let accountsActiveEntry: CacheEntry<any[]> | null = null;
let accountsAllEntry: CacheEntry<any[]> | null = null;
// 永不过期的「最后一次成功值」: D1 读失败时用它继续服务 (分级降级的第一层)
let lastGoodSettings: Record<string, string> | null = null;
let lastGoodAccountsActive: any[] | null = null;
let lastGoodAccountsAll: any[] | null = null;

let lastStaleLogAt = 0;
function logStale(what: string, err: unknown): void {
  const now = Date.now();
  if (now - lastStaleLogAt > 10_000) {
    lastStaleLogAt = now;
    console.error(`[cache] D1 读失败 (${what}), 使用 last-good 缓存继续服务:`, String((err as any)?.message || err));
  }
}

const KEYS_TTL_MS = 3_000;
// keys 缓存同时维护明文 key → ApiKey 的 Map 索引 (P1-3, 2026-12-19):
// 热路径按 key 查表 O(1) 且零拷贝; 管理列表仍返回浅拷贝数组。
let keysEntry: CacheEntry<{ list: any[]; byKey: Map<string, any> }> | null = null;
let lastGoodKeys: { list: any[]; byKey: Map<string, any> } | null = null;

function indexKeys(list: any[]): { list: any[]; byKey: Map<string, any> } {
  const byKey = new Map<string, any>();
  for (const k of list) if (k && typeof k.key === 'string') byKey.set(k.key, k);
  return { list, byKey };
}

export function invalidateKeys(): void { keysEntry = null; }

/** keys 全量读缓存 (3s TTL + serve-stale) */
export async function getKeysCached(load: () => Promise<any[]>, ttl = KEYS_TTL_MS): Promise<any[]> {
  const now = Date.now();
  if (keysEntry && keysEntry.expiresAt > now) return keysEntry.value.list.map((k) => ({ ...k }));
  try {
    const value = await load();
    const indexed = indexKeys(value);
    keysEntry = { value: indexed, expiresAt: now + ttl };
    lastGoodKeys = indexed;
    return value.map((k) => ({ ...k }));
  } catch (err) {
    if (lastGoodKeys) { logStale('keys', err); return lastGoodKeys.list.map((k) => ({ ...k })); }
    throw err;
  }
}

/** 热路径 (P1-3): 按明文 key 查 ApiKey — 命中缓存直接返回索引对象 (只读), 不拷贝全量数组 */
export async function getKeyByValueCached(load: () => Promise<any[]>, key: string, ttl = KEYS_TTL_MS): Promise<any | null> {
  const now = Date.now();
  if (keysEntry && keysEntry.expiresAt > now) return keysEntry.value.byKey.get(key) ?? null;
  try {
    const value = await load();
    const indexed = indexKeys(value);
    keysEntry = { value: indexed, expiresAt: now + ttl };
    lastGoodKeys = indexed;
    return indexed.byKey.get(key) ?? null;
  } catch (err) {
    if (lastGoodKeys) { logStale('keys', err); return lastGoodKeys.byKey.get(key) ?? null; }
    throw err;
  }
}

export function invalidateSettings(): void { settingsEntry = null; }
export function invalidateAccounts(): void { accountsActiveEntry = null; accountsAllEntry = null; }

/** settings 全量读缓存 (worker 启动/首请求后 D1 读一次, 之后内存命中) */
export async function getSettingsCached(load: () => Promise<Record<string, string>>, ttl = SETTINGS_TTL_MS): Promise<Record<string, string>> {
  const now = Date.now();
  if (settingsEntry && settingsEntry.expiresAt > now) return settingsEntry.value;
  try {
    const value = await load();
    settingsEntry = { value, expiresAt: now + ttl };
    lastGoodSettings = value;
    return value;
  } catch (err) {
    if (lastGoodSettings) { logStale('settings', err); return lastGoodSettings; }
    throw err;
  }
}

/** 账户表缓存 — 返回浅拷贝, 避免调用方改动污染缓存 */
export async function getAccountsCached(load: () => Promise<any[]>, ttl = ACCOUNTS_TTL_MS, key: 'active' | 'all' = 'active'): Promise<any[]> {
  const now = Date.now();
  const entry = key === 'active' ? accountsActiveEntry : accountsAllEntry;
  if (entry && entry.expiresAt > now) return entry.value.map((a) => ({ ...a }));
  try {
    const value = await load();
    if (key === 'active') { accountsActiveEntry = { value, expiresAt: now + ttl }; lastGoodAccountsActive = value; }
    else { accountsAllEntry = { value, expiresAt: now + ttl }; lastGoodAccountsAll = value; }
    return value.map((a) => ({ ...a }));
  } catch (err) {
    const good = key === 'active' ? lastGoodAccountsActive : lastGoodAccountsAll;
    if (good) { logStale('accounts', err); return good.map((a) => ({ ...a })); }
    throw err;
  }
}

// 用量读缓存: warmUsage 每请求一次 IN 查询 (~N 行读)。高频请求下按账户集合聚合,
// 窗口内复用同一批基线 (FEFO 有界偏差), 读配额紧张时显著降低行读消耗。
const usageEntries = new Map<string, CacheEntry<any>>();
export async function getUsageCached<T>(key: string, load: () => Promise<T>, ttl = USAGE_TTL_MS): Promise<T> {
  const now = Date.now();
  const hit = usageEntries.get(key);
  if (hit && hit.expiresAt > now) return hit.value;
  try {
    const value = await load();
    usageEntries.set(key, { value, expiresAt: now + ttl });
    return value;
  } catch (err) {
    if (hit) { logStale('usage', err); return hit.value; }
    throw err;
  }
}

// 测试辅助 (保留 last-good: 降级路径的最后一层)
export function resetAllCaches(): void { settingsEntry = null; accountsActiveEntry = null; accountsAllEntry = null; keysEntry = null; usageEntries.clear(); }
/** 测试/排查辅助: 清除 last-good, 模拟「冷启动 + 无任何缓存」的最坏情况 */
export function clearStale(): void { lastGoodSettings = null; lastGoodAccountsActive = null; lastGoodAccountsAll = null; lastGoodKeys = null; }
