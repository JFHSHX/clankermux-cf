// 通用工具函数

/**
 * 定长字符串比较 (逐字符异或累加, 防时序侧信道)。
 * 长度不同直接 false (与 /api/admin/import 原内联实现语义一致)。
 * 用于 DASHBOARD_PASSWORD / STATE_IMPORT_TOKEN 等秘密比较。
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
