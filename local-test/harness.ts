// 本地测试 harness — Node 直驱 Cloudflare Worker 源码 (D1/DO 全 JS 替身)
//
// 「去 D1 迁 DO」后 (2026-12-13):
//   - env.DB (JsD1/sql.js) 彻底移除 → 无 D1 绑定
//   - env.STATE_STORE 绑定这里实现的 JsStateNamespace: 真跑打包进来的
//     src/state-store-do.ts 的 StateStore 类 (内存 storage + 手动 alarm)
//   - 计量: stateReads (storage.get), stateWrites (storage.put), doCalls (DO fetch)
//   - killDO(name) 模拟 isolate 被逐出 → 下次 get() 冷启动, blob 从 storage 读回
//   - fireAlarm(name) 手动触发 DO alarm() (生产由 runtime 每 5s 唤醒)
//   - setStateReadFailure(on) 模拟 DO/storage 不可用 (复现 2026-12-12 事故形态)
import path from 'node:path';
import fs from 'node:fs';

// ---------------- 计量 ----------------
export interface Metrics {
  stateReads: number; stateWrites: number; doCalls: number;
  stateReadsFailures: number;
}
export const metrics: Metrics = { stateReads: 0, stateWrites: 0, doCalls: 0, stateReadsFailures: 0 };
export function resetMetrics(): void {
  metrics.stateReads = 0; metrics.stateWrites = 0; metrics.doCalls = 0; metrics.stateReadsFailures = 0;
}
let STATE_WRITE_LATENCY_MS = Number(process.env.STATE_WRITE_LATENCY_MS ?? 0);
let STATE_READ_FAILURE = false;
let DO_FAILURE = false; // 模拟 DO RPC 不可用 (worker→DO 请求直接失败)
export function setStateWriteLatency(ms: number): void { STATE_WRITE_LATENCY_MS = Math.max(0, ms); }
export function setStateReadFailure(on: boolean): void { STATE_READ_FAILURE = on; }
export function setDOFailure(on: boolean): void { DO_FAILURE = on; }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- DO storage 替身 (按 DO 名隔离, 跨实例"持久") ----------------
const backing = new Map<string, Map<string, any>>();
const instances = new Map<string, any>();
const loads = new Map<string, Promise<void>>();
/** 手动触发的 alarm 目标时刻 (不自动定时: 测试按需 fireAlarm) */
const alarms = new Map<string, number>();

function storeFor(name: string): Map<string, any> {
  let m = backing.get(name);
  if (!m) { m = new Map(); backing.set(name, m); }
  return m;
}

export class JsStateNamespace {
  constructor(private Ctor: any) {}
  idFromName(name: string): any { return { name }; }
  get(id: { name?: string } | string): any {
    const name = typeof id === 'string' ? id : (id?.name ?? 'state');
    let inst = instances.get(name);
    if (!inst) {
      const ns = this;
      const Ctor = ns.Ctor;
      const stateLike = {
        storage: {
          async get<T>(key: string): Promise<T | null> {
            if (STATE_READ_FAILURE) { metrics.stateReadsFailures++; throw new Error('simulated storage failure (' + name + '/' + key + ')'); }
            metrics.stateReads++;
            return (storeFor(name).get(key) ?? null) as T | null;
          },
          async put(key: string, value: unknown): Promise<void> {
            if (STATE_WRITE_LATENCY_MS > 0) await sleep(STATE_WRITE_LATENCY_MS);
            metrics.stateWrites++;
            storeFor(name).set(key, JSON.parse(JSON.stringify(value)));
          },
          async setAlarm(t: number): Promise<void> { alarms.set(name, t); },
          async deleteAlarm(): Promise<void> { alarms.delete(name); },
        },
        blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); },
      };
      inst = new Ctor(stateLike, globalThis.__TEST_ENV__ ?? {});
      instances.set(name, inst);
      // blockConcurrencyWhile 是异步的: 记录 load promise, 让首个 stub.fetch 等它
      // (真 runtime 保证 DO 首请求前 blockConcurrencyWhile 已完成)
      const loadP = ((inst.loadDone as Promise<void>) ?? Promise.resolve());
      // 附一个 no-op catch: loadDone 只在此处被创建, 若无人 await 就会变成
      // unhandledRejection (Node 直接 FATAL)。真正错误仍由 stub.fetch await 后抛给调用方。
      loadP.catch(() => {});
      loads.set(name, loadP);
    }
    const load = loads.get(name)!;
    return {
      name,
      fetch: async (url: string, init?: any) => {
        if (DO_FAILURE) { metrics.doCalls++; throw new Error('simulated DO failure (' + name + ')'); }
        await load;
        return inst.fetch(new Request(String(url), init));
      },
    };
  }
}

/** 逐出 DO 实例 (模拟 isolate 关闭/休眠), storage 保留 */
export function killDO(name = 'state'): void { instances.delete(name); loads.delete(name); }

/** 手动触发一次 alarm (生产每 5s 由 runtime 调用) */
export async function fireAlarm(name = 'state'): Promise<void> {
  const inst = instances.get(name);
  if (!inst) throw new Error('DO not alive: ' + name);
  await inst.alarm();
}

/** 直连 DO 实例 (绕过 stub.fetch 的计量, 用于断言/操作内部状态) */
export function doInstance(name = 'state'): any {
  const inst = instances.get(name);
  if (!inst) throw new Error('DO not alive: ' + name);
  return inst;
}

/** 当前 alarm 目标时刻 */
export function alarmAt(name = 'state'): number | undefined { return alarms.get(name); }

/** 清空全部 DO storage 与实例 (测试间隔离) */
export function resetStateStorage(): void {
  backing.clear(); instances.clear(); alarms.clear(); loads.clear();
}

/** 直读 storage 里的 blob (不经过内存副本, 验证真实持久化) */
export function readPersistedBlob(name = 'state'): any {
  return storeFor(name).get('state') ?? null;
}

// ---------------- ExecutionContext ----------------
export interface TestCtx {
  executionCtx: { waitUntil: (p: Promise<any>) => void };
  pendingTasks(): number;
  drain(): Promise<void>;
}
export function createCtx(): TestCtx {
  const tasks: Promise<any>[] = [];
  return {
    executionCtx: { waitUntil: (p: Promise<any>) => { tasks.push(Promise.resolve(p)); } },
    pendingTasks: () => tasks.length,
    drain: async () => {
      for (let i = 0; i < tasks.length; i++) await tasks[i];
    },
  };
}

// ---------------- env ----------------
export interface EnvOpts {
  fallbackAccounts?: any[];
  stateBootstrap?: string;
}
export function createEnv(StateStoreCtor: any, opts: EnvOpts = {}): any {
  const env: any = {
    STATE_STORE: new JsStateNamespace(StateStoreCtor),
    ASSETS: { fetch: () => new Response('not found', { status: 404 }) },
    STRATEGY: 'fefo',
    TIMEOUT_FIRST_BYTE_SECONDS: '2',
  };
  if (opts.fallbackAccounts) env.FALLBACK_ACCOUNTS = JSON.stringify(opts.fallbackAccounts);
  if (opts.stateBootstrap) env.STATE_BOOTSTRAP = opts.stateBootstrap;
  globalThis.__TEST_ENV__ = env;
  return env;
}

// ---------------- 约定: worker 的 default export 是 Hono app ----------------
// fetch(request, env, executionCtx) 为调用入口 (main.ts 里统一走 worker.fetch)
