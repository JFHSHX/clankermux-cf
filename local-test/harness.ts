// 本地测试 harness — workerd 在 Android proot 下无法启动 (tcmalloc 需要 1GB 对齐 mmap,
// 48-bit 地址空间假设在 proot/Android 不成立), 因此不依赖 wrangler/miniflare:
//   - 直接以 Node 驱动打包后的 worker 源码 (真实代码路径, 与线上同一份代码)
//   - D1 用 sql.js (真实 SQLite 语义 + schema/migrations)
//   - DO 用内存实现 (同 key 串行, 与 Cloudflare 保证一致)
//   - ExecutionContext 收集 waitUntil 任务, 便于 drain 后校验异步落库结果
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const SQL = await initSqlJs();

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(path.resolve(here, '../../schema/migrations/0001_initial.sql'), 'utf8');

// ---------------- 指标 (每次代理请求的 D1/DO 开销) ----------------
export interface Metrics {
  d1Reads: number; d1Writes: number; doCalls: number;
  d1ReadsBySql: Record<string, number>;
  d1WritesBySql: Record<string, number>;
}
export const metrics: Metrics = { d1Reads: 0, d1Writes: 0, doCalls: 0, d1ReadsBySql: {}, d1WritesBySql: {} };
export function resetMetrics(): void {
  metrics.d1Reads = 0; metrics.d1Writes = 0; metrics.doCalls = 0;
  metrics.d1ReadsBySql = {}; metrics.d1WritesBySql = {};
}
// 模拟 D1 写延迟 (环境变量 D1_WRITE_LATENCY_MS; 默认 0 = 不模拟)
let D1_WRITE_LATENCY_MS = Number(process.env.D1_WRITE_LATENCY_MS ?? 0);
// 运行时切换 D1 写延迟 (测试用它做 A/B: 开延迟 vs 不开延迟, 看客户端 TTFB 是否被记账拖住)
export function setD1WriteLatency(ms: number): void { D1_WRITE_LATENCY_MS = Math.max(0, ms); }
function bump(map: Record<string, number>, sql: string): void {
  const key = sql.replace(/\s+/g, ' ').trim().slice(0, 60);
  map[key] = (map[key] ?? 0) + 1;
}

// ---------------- D1 (sql.js) ----------------
class JsStmt {
  constructor(private db: any, private sql: string, private params: any[] = []) {}
  bind(...p: any[]) { return new JsStmt(this.db, this.sql, p); }
  private rows(): any[] {
    const st = this.db.prepare(this.sql);
    try {
      st.bind(this.params);
      const out: any[] = [];
      while (st.step()) out.push(st.getAsObject());
      return out;
    } finally { st.free(); }
  }
  private exec(): void {
    const st = this.db.prepare(this.sql);
    try { st.bind(this.params); st.step(); } finally { st.free(); }
  }
  async all<T = any>(): Promise<{ results: T[] }> { metrics.d1Reads++; bump(metrics.d1ReadsBySql, this.sql); return { results: this.rows() as T[] }; }
  async first<T = any>(): Promise<T | null> { metrics.d1Reads++; bump(metrics.d1ReadsBySql, this.sql); return (this.rows()[0] ?? null) as T | null; }
  async run(): Promise<{ success: boolean; meta: { changes: number } }> {
    metrics.d1Writes++; bump(metrics.d1WritesBySql, this.sql);
    // D1 写延迟模拟 (默认 0; 设 D1_WRITE_LATENCY_MS=25 可把记账是否在关键路径上量化)
    if (D1_WRITE_LATENCY_MS > 0) await new Promise((r) => setTimeout(r, D1_WRITE_LATENCY_MS));
    this.exec();
    return { success: true, meta: { changes: this.db.getRowsModified() } };
  }
}

export class JsD1 {
  constructor(private db: any) {}
  prepare(sql: string): JsStmt { return new JsStmt(this.db, sql); }
  async batch(stmts: any[]): Promise<any[]> { return stmts.map((s: any) => (s.all ? s.all() : s.run())); }
}

// ---------------- Durable Object (内存) ----------------
class JsDOStorage {
  map = new Map<string, any>();
  alarms: number[] = [];
  async get<T = any>(key: string): Promise<T | null> { return (this.map.get(key) ?? null) as T | null; }
  async put(key: string, v: any): Promise<void> { this.map.set(key, v); }
  async setAlarm(t: number): Promise<void> { this.alarms.push(t); }
  async deleteAlarm(): Promise<void> { this.alarms.length = 0; }
  async list(): Promise<Map<string, any>> { return this.map; }
}
class JsDOState {
  storage = new JsDOStorage();
  constructor(public id: string) {}
  blockConcurrencyWhile(fn: () => Promise<void>): Promise<void> { return fn(); }
}
function toRequest(input: any, init?: any): Request {
  if (input instanceof Request) return input;
  return new Request(String(input), init);
}

export class JsDONamespace {
  instances = new Map<string, any>();
  constructor(private makePool: (state: JsDOState, env: any) => any) {}
  idFromName(name: string): any { return { name, toString: () => name }; }
  get(id: any): any {
    const key = String(id?.name ?? id);
    if (!this.instances.has(key)) this.instances.set(key, this.makePool(new JsDOState(key), globalThis.__TEST_ENV__));
    const inst = this.instances.get(key);
    return { id, fetch: (input: any, init?: any) => { metrics.doCalls++; if (process.env.TRACE_DO) console.log('[DO-TRACE]', key, String(init?.body ?? '').slice(0, 120)); return inst.fetch(toRequest(input, init)); } };
  }
  /** 测试专用: 手动触发 DO alarm (usage 落库 / 熔断清理) */
  async fireAlarms(): Promise<void> { for (const inst of this.instances.values()) await inst.alarm(); }
  /** 测试专用: 读 DO 内部 usage 计数 */
  usageSnapshot(): Record<string, any> { return Object.fromEntries(this.instances.get('pool')?.usage ?? new Map()); }
}

// ---------------- ExecutionContext ----------------
export interface TestCtx {
  executionCtx: any;
  tasks: { p: Promise<any>; pending: boolean }[];
  /** handler 返回时仍未完成的 waitUntil 任务数 (P0a: 客户端不等待这些任务) */
  pendingTasks(): number;
  drain(): Promise<void>;
}
export function createCtx(): TestCtx {
  const tasks: { p: Promise<any>; pending: boolean }[] = [];
  const executionCtx = {
    waitUntil: (p: any) => {
      const t = { p: null as any, pending: true };
      t.p = Promise.resolve(p).then(
        (v) => { t.pending = false; return v; },
        (e) => { t.pending = false; console.error('[waitUntil error]', e); },
      );
      tasks.push(t);
    },
    passThroughOnException: () => {},
  };
  return {
    executionCtx, tasks,
    pendingTasks: () => tasks.filter((t) => t.pending).length,
    drain: async () => { await Promise.all(tasks.map((t) => t.p)); },
  };
}

// ---------------- Env ----------------
// ---------------- 调试辅助 --------------
export function rawQuery(sql: string, params: any[] = []): any[] {
  const env: any = globalThis.__TEST_ENV__;
  const st = env._sqlDb.prepare(sql);
  try { st.bind(params); const out: any[] = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); }
}
export function getDO(): any { return globalThis.__TEST_ENV__?.POOL_STATE; }

export function createEnv(PoolCtor: any): any {
  const db = new SQL.Database();
  db.exec(migrationSql);
  const env: any = {
    DB: new JsD1(db),
    POOL_STATE: new JsDONamespace((state: JsDOState, e: any) => new PoolCtor(state, e)),
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    STRATEGY: 'fefo',
    TIMEOUT_FIRST_BYTE_SECONDS: '2',
    DASHBOARD_PASSWORD: undefined,
  };
  globalThis.__TEST_ENV__ = env;
  (env as any)._sqlDb = db;
  return env;
}