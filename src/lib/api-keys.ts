// key 模块纯函数: 随机 key 生成 / 脱敏 / 模型白名单归一 / 计费用量 / RPM 滑动窗口
// 计费用量口径: total_tokens - cache_read_tokens (缓存读取不计费, 与用户要求一致);
// cache_creation_tokens (写缓存) 属于新增 token, 仍计入计费量。
const KEY_PREFIX = 'cmk-';
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 随机生成下游 API Key: cmk- + 32 位 base62 (crypto 随机源不可用时退化为 Math.random) */
export function generateApiKey(): string {
  const bytes = new Uint8Array(32);
  const c = (globalThis as any).crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += BASE62[bytes[i] % 62];
  return KEY_PREFIX + out;
}

/** 脱敏: cmk-1234abcd...wxyz (面板列表/日志一律用这个, 不暴露明文) */
export function maskKey(key: string): string {
  if (!key) return '';
  const k = String(key);
  if (k.length <= 12) return k.slice(0, 4) + '…';
  return k.slice(0, 10) + '…' + k.slice(-4);
}

export function isGeneratedKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && key.startsWith(KEY_PREFIX);
}

/** 允许模型归一: 数组 / 逗号或换行分隔字符串 → string[] | null (空/null = 不限制) */
export function normalizeAllowedModels(v: unknown): string[] | null {
  let list: string[] = [];
  if (Array.isArray(v)) list = v.map((x) => String(x).trim()).filter(Boolean);
  else if (typeof v === 'string') list = v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
}

/** 模型白名单判定: 无限制 → true; 带限制时仅白名单内放行 (未知模型名不放行) */
export function isModelAllowed(allowed: string[] | null | undefined, model: string | null | undefined): boolean {
  if (!allowed || allowed.length === 0) return true;
  if (!model) return false;
  const m = String(model).toLowerCase();
  return allowed.some((x) => String(x).toLowerCase() === m);
}

/** 计费用量: 总 token 扣掉缓存读取 (缓存不算) */
export function billableTokens(t: { total?: number | null; cacheRead?: number | null }): number {
  const total = Number(t?.total ?? 0);
  const cacheRead = Number(t?.cacheRead ?? 0);
  return Math.max(0, total - cacheRead);
}

export const RPM_WINDOW_MS = 60_000;

export interface RpmCheck { ok: boolean; used: number; retryAfterMs: number }

/** 滑动窗口 RPM 检查 (纯函数, 便于单测): window 为窗口内历史时间戳 */
export function checkRpm(window: number[], now: number, limit: number): RpmCheck {
  const cutoff = now - RPM_WINDOW_MS;
  const alive = window.filter((ts) => ts > cutoff);
  const used = alive.length;
  if (limit <= 0) return { ok: true, used, retryAfterMs: 0 };
  if (used < limit) return { ok: true, used, retryAfterMs: 0 };
  const oldest = alive.length > 0 ? Math.min(...alive) : now;
  return { ok: false, used, retryAfterMs: Math.max(0, oldest + RPM_WINDOW_MS - now) };
}