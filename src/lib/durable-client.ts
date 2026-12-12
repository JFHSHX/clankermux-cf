// Durable Object 客户端 — Worker 侧包装
// 分片 (P1): per-account 命令 (熔断/探测/并发槽) 按 accountId 哈希落到固定 16 个
// 分片实例 pool-a..pool-p, 不同分片互不串行; 聚合命令对 16 个分片并行扇出。
// 用量记账不经过 DO: 由 lib/db.ts addTokens 在响应后一条原子 UPSERT 完成。
import type { Env } from '../env.d';
import type { Account } from '../types';

export const POOL_SHARD_COUNT = 16;
const SHARD_CHARS = 'abcdefghijklmnop'; // POOL_SHARD_COUNT 个后缀
const SHARD_NAMES = Array.from({ length: POOL_SHARD_COUNT }, (_, i) => `pool-${SHARD_CHARS[i]}`);

/** accountId → 分片实例名 (稳定哈希: 同一账户永远落同一分片, 进程重启后不变) */
export function shardNameFor(accountId: string): string {
  let h = 2166136261;
  for (let i = 0; i < accountId.length; i++) {
    h ^= accountId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pool-${SHARD_CHARS[(h >>> 0) % POOL_SHARD_COUNT]}`;
}

async function sendNamed(env: Env, name: string, body: Record<string, unknown>): Promise<any> {
  const id = env.POOL_STATE.idFromName(name);
  const s = env.POOL_STATE.get(id) as unknown as DurableObjectStub;
  const res = await s.fetch('https://do.invalid/', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return res.json();
}

/** per-account 命令 — 落到该账户所属分片 */
function send(env: Env, accountId: string, body: Record<string, unknown>): Promise<any> {
  return sendNamed(env, shardNameFor(accountId), body);
}

/** 熔断状态快照 — 16 分片并行聚合 */
export async function snapshotAll(env: Env): Promise<Record<string, any>> {
  const parts = await Promise.all(
    SHARD_NAMES.map((name) => sendNamed(env, name, { cmd: 'snapshot' }).catch(() => null)),
  );
  const circuits: Record<string, any> = {};
  for (const p of parts) if (p?.circuits) Object.assign(circuits, p.circuits);
  return { circuits };
}

// 触发一个账户的熔断
export async function circuitBreak(
  env: Env, accountId: string, until: number, reason: string, status: number,
): Promise<void> {
  await send(env, accountId, { cmd: 'circuit_break', accountId, until, reason, status });
}

// 尝试获取单飞探测许可 (熔断恢复探测)
export async function tryProbe(
  env: Env, accountId: string, cooldownUntil: number,
): Promise<{ allowed: boolean; reason: string }> {
  return send(env, accountId, { cmd: 'try_probe', accountId, cooldownUntil });
}

export async function probeComplete(
  env: Env, accountId: string, recovered: boolean,
): Promise<void> {
  await send(env, accountId, { cmd: 'probe_complete', accountId, recovered });
}

// 并发槽
export async function acquireSlot(env: Env, accountId: string, maxConcurrent: number): Promise<boolean> {
  const r = await send(env, accountId, { cmd: 'acquire_slot', accountId, maxConcurrent });
  return r.allowed === true;
}

export async function releaseSlot(env: Env, accountId: string): Promise<void> {
  await send(env, accountId, { cmd: 'release_slot', accountId });
}

/** 清空全部分片的熔断/探测/并发槽状态 (管理端 reset-all) */
export async function doResetAll(env: Env): Promise<void> {
  await Promise.all(SHARD_NAMES.map((name) => sendNamed(env, name, { cmd: 'reset_all' }).catch(() => {})));
}

// 从 DO 加载各账户熔断状态, 合并进数据库账户行, 供策略使用
export async function attachCircuitState(
  env: Env, accounts: Account[],
): Promise<Account[]> {
  const snap = await snapshotAll(env);
  const circuits = snap?.circuits ?? {};
  for (const acc of accounts) {
    const c = circuits[acc.id];
    if (c && c.until) {
      acc.rate_limited_until = c.until;
      acc.rate_limited_reason = c.reason;
    }
  }
  return accounts;
}