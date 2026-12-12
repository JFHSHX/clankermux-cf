// 模块级 TTL 缓存 — 消除每请求重复的 D1 读 (settings / 账户表)。
//  - 读端: 命中直接返回, 未命中才查 D1; 命中率约等于请求频率。
//  - 写端: 管理 API 变更后立即 invalidate, 保证面板写入立即生效。
//  - 兜底: 即使漏了 invalidate, TTL 到期也会自愈 (秒级最终一致)。
export interface CacheEntry<T> { value: T; expiresAt: number }

const SETTINGS_TTL_MS = 3_000;
const ACCOUNTS_TTL_MS = 5_000;

let settingsEntry: CacheEntry<Record<string, string>> | null = null;
let accountsActiveEntry: CacheEntry<any[]> | null = null;
let accountsAllEntry: CacheEntry<any[]> | null = null;

export function invalidateSettings(): void { settingsEntry = null; }
export function invalidateAccounts(): void { accountsActiveEntry = null; accountsAllEntry = null; }

/** settings 全量读缓存 (worker 启动/首请求后 D1 读一次, 之后内存命中) */
export async function getSettingsCached(load: () => Promise<Record<string, string>>, ttl = SETTINGS_TTL_MS): Promise<Record<string, string>> {
  const now = Date.now();
  if (settingsEntry && settingsEntry.expiresAt > now) return settingsEntry.value;
  const value = await load();
  settingsEntry = { value, expiresAt: now + ttl };
  return value;
}

/** 账户表缓存 — 返回浅拷贝, 避免调用方改动污染缓存 */
export async function getAccountsCached(load: () => Promise<any[]>, ttl = ACCOUNTS_TTL_MS, key: 'active' | 'all' = 'active'): Promise<any[]> {
  const now = Date.now();
  const entry = key === 'active' ? accountsActiveEntry : accountsAllEntry;
  if (entry && entry.expiresAt > now) return entry.value.map((a) => ({ ...a }));
  const value = await load();
  if (key === 'active') accountsActiveEntry = { value, expiresAt: now + ttl };
  else accountsAllEntry = { value, expiresAt: now + ttl };
  return value.map((a) => ({ ...a }));
}

// 测试辅助
export function resetAllCaches(): void { settingsEntry = null; accountsActiveEntry = null; accountsAllEntry = null; }