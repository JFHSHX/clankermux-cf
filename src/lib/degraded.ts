// 降级路径 — D1 读不可用 (读配额耗尽/限流) 时保证 /wire 仍能服务。
// 分层 (从轻到重):
//   1) TTL 缓存命中          — 正常路径, 不碰 D1
//   2) serve-stale           — cache.ts: 读失败返回上一次成功值
//   3) fail-fast 短路        — 连续失败后 30s 内不再打 D1 (避免给已耗尽配额添堵)
//   4) env 兜底              — settings 用内置默认值 / 账户用 FALLBACK_ACCOUNTS secret
// 触发过 2/3/4 层只影响 UI 数据的实时性与记账, 不影响代理转发本身。
import type { Env } from '../env.d';
import type { Account } from '../types';
import { getSettingsCached, getAccountsCached } from './cache';

const FAILFAST_MS = 30_000;
let settingsFailFastUntil = 0;
let accountsFailFastUntil = 0;
let lastDegradedLogAt = 0;

function logDegrade(what: string, err: unknown): void {
  const now = Date.now();
  if (now - lastDegradedLogAt > 30_000) {
    lastDegradedLogAt = now;
    console.error(`[degraded] ${what} 读失败且无缓存, 走降级路径:`, String((err as any)?.message || err));
  }
}

/** settings: 读失败返回 {} — 调用方用 env.STRATEGY / 内置默认值继续 */
export async function loadSettings(
  env: Env,
  db: { getAllSettings(): Promise<Record<string, string>> },
): Promise<Record<string, string>> {
  const now = Date.now();
  if (now < settingsFailFastUntil) return {};
  try {
    return await getSettingsCached(() => db.getAllSettings());
  } catch (err) {
    settingsFailFastUntil = now + FAILFAST_MS;
    logDegrade('settings', err);
    return {};
  }
}

function parseEnvAccounts(env: Env): Account[] {
  const raw = env.FALLBACK_ACCOUNTS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as Account[];
  } catch { /* secret 格式错误时忽略 */ }
  return [];
}

/** 账户: 读失败回退 env.FALLBACK_ACCOUNTS (secret, JSON 数组); 都没有则空数组 -> 503 */
export async function loadAccounts(
  env: Env,
  db: { listAccounts(includeDisabled?: boolean): Promise<Account[]> },
): Promise<Account[]> {
  const now = Date.now();
  if (now < accountsFailFastUntil) {
    const fb = parseEnvAccounts(env);
    if (fb.length > 0) return fb;
  }
  try {
    return await getAccountsCached(() => db.listAccounts(false));
  } catch (err) {
    accountsFailFastUntil = now + FAILFAST_MS;
    logDegrade('accounts', err);
    const fb = parseEnvAccounts(env);
    if (fb.length > 0) console.error(`[degraded] 使用 FALLBACK_ACCOUNTS (${fb.length} 个账户) 继续服务`);
    return fb;
  }
}

/** 复位 fail-fast (测试/排查辅助) */
export function resetDegraded(): void {
  settingsFailFastUntil = 0;
  accountsFailFastUntil = 0;
  lastDegradedLogAt = 0;
}
