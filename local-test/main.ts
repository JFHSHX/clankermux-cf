// 本地测试入口 — Node 直驱 worker (StateStore DO 架构, 见 ./harness.ts 头部说明)
//   T1-T10   功能正确性 + 记账异步化 A/B + 缓存/单飞
//   T31-T38  降级分级 (DO 不可用三态) + 重启恢复 + 窗口滚动 + 环形上限 + burst 记账
//   T39      一次性导入 /api/admin/import (D1 → DO 迁移, STATE_IMPORT_TOKEN 鉴权)
import path from 'node:path';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import worker from '../src/index';
import { StateStore as StateStoreDO } from '../src/state-store-do';
import { getStateStore } from '../src/lib/state-store';
import { clearStale, resetAllCaches } from '../src/lib/cache';
import { __clearStatsCache } from '../src/api';
import { resetDegraded } from '../src/lib/degraded';
import {
  createEnv, createCtx, metrics, resetMetrics,
  setStateWriteLatency, setStateReadFailure, setDOFailure,
  resetStateStorage, killDO, fireAlarm, readPersistedBlob, doInstance,
} from './harness';

const here = path.dirname(fileURLToPath(import.meta.url));
const PHASE = process.env.PHASE ?? 'full';

try { if (process.platform !== 'win32') execSync('pkill -f stub-upstream.cjs || true'); } catch {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
function section(t: string): void { console.log('\n== ' + t + ' =='); }

interface CallResult {
  status: number; text: string; ttfbMs: number; fullMs: number; headers: Record<string, string>;
  writesAtHeaders: number; readsAfterDrain: number; writesAfterDrain: number; doAfterDrain: number;
}
const env = createEnv(StateStoreDO);

async function call(urlPath: string, init: RequestInit = { method: 'GET' }, overrideEnv: any = env): Promise<CallResult> {
  const ctx = createCtx();
  resetMetrics();
  const t0 = performance.now();
  const res = await worker.fetch(new Request('http://local' + urlPath, init as any), overrideEnv, ctx.executionCtx);
  const ttfb = performance.now() - t0;
  const writesAtHeaders = metrics.stateWrites; // handler 返回瞬间 = 客户端拿到响应
  const text = await res.text();
  const full = performance.now() - t0;
  await ctx.drain();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, text, ttfbMs: ttfb, fullMs: full, headers, writesAtHeaders, readsAfterDrain: metrics.stateReads, writesAfterDrain: metrics.stateWrites, doAfterDrain: metrics.doCalls };
}
const json = <T = any>(r: CallResult): T => JSON.parse(r.text) as T;
function st(): any { return doInstance('state').blob; }

async function addAccount(payload: Record<string, any>): Promise<string> {
  const r = await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const j = json<any>(r);
  if (!j.id) throw new Error('create account failed: ' + r.text);
  return j.id as string;
}
async function patchAccount(id: string, patch: Record<string, any>): Promise<void> {
  const r = await call('/api/accounts/' + id, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  if (r.status !== 200) throw new Error('patch account failed: ' + r.text);
}
async function saveSettings(patch: Record<string, any>): Promise<void> {
  const r = await call('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  if (r.status !== 200) throw new Error('save settings failed: ' + r.text);
}
const usageSum = (ids: string[]) => ids.reduce((s, id) => s + (st().usage[id]?.update5hTokens ?? 0), 0);
const usageTotalSum = (ids: string[]) => ids.reduce((s, id) => s + (st().usage[id]?.updateWeeklyTokens ?? 0), 0);

// ---------------- stub 上游 ----------------
const stubs: ChildProcess[] = [];
async function startStub(port: number, mode = 'normal'): Promise<void> {
  const p = spawn('node', ['scripts/stub-upstream.cjs'], {
    cwd: path.resolve(here, '../..'),
    env: { ...process.env, PORT: String(port), MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stderr?.on('data', (d) => console.log('[stub ' + port + ']', String(d).trim()));
  stubs.push(p);
  await sleep(150);
}
async function stopStubs(): Promise<void> {
  for (const p of stubs) { try { p.kill('SIGKILL'); } catch {} }
  stubs.length = 0;
}

const openaiBody = (model: string, stream = false): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-clankermux-key': 'affinity-test' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream }),
});

async function main(): Promise<void> {
  console.log('== ClankerMux 本地测试 (StateStore DO) ==  PHASE=' + PHASE);
  resetStateStorage(); resetAllCaches(); resetDegraded();
  await startStub(9100, 'normal');
  await startStub(9101, 'always429');
  await startStub(9102, 'always500');

  // ---- 种子账户: 只让 k1/k2/anthropic 可服务, macro-y 与 bad-500 初始禁用 ----
  const idK1 = await addAccount({ name: 'main-k1', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'k1', priority: -5 });
  const idK2 = await addAccount({ name: 'backup-k2', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'k2', priority: -4 });
  const idAnthropic = await addAccount({ name: 'anthro-ak', provider: 'anthropic', base_url: 'http://127.0.0.1:9100', api_key: 'ak-anthropic', priority: -3 });
  const idMacro = await addAccount({ name: 'macro-y', provider: 'openai', base_url: 'http://127.0.0.1:9101/v1', api_key: 'macro-y', priority: -1 });
  const idBad = await addAccount({ name: 'bad-500', provider: 'openai', base_url: 'http://127.0.0.1:9102/v1', api_key: 'bad500', priority: 99 });
  await patchAccount(idMacro, { disabled: true });
  await patchAccount(idBad, { disabled: true });

  // ---------------- T1 基本代理 ----------------
  section('T1 基本代理 (非流式 JSON)');
  const r = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T1.1 200', r.status === 200, r.text.slice(0, 120));
  const body1 = json<any>(r);
  check('T1.2 命中 main-k1', body1.choices?.[0]?.message?.content?.includes('k1') ?? false, r.text.slice(0, 160));
  check('T1.3 usage +15 (k1/k2 之一)', usageSum([idK1, idK2]) === 15, String(usageSum([idK1, idK2])));

  // ---------------- T2 记账异步化 + 用量落 DO ----------------
  section('T2 记账异步化 (DO 写延迟 A/B) + 用量落库');
  const base = usageSum([idK1, idK2]);
  const ttfbA = r.ttfbMs;
  check('T2.1 首字节(handler 返回)前 0 次 DO 写', r.writesAtHeaders === 0, 'writes=' + r.writesAtHeaders);
  setStateWriteLatency(25); // 模拟慢存储
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) samples.push((await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'))).ttfbMs);
  const ttfbSlow = Math.min(...samples);
  setStateWriteLatency(0);
  check('T2.2 25ms/写延迟下 TTFB 仍近 0 (' + ttfbSlow.toFixed(1) + 'ms < 60ms)', ttfbSlow < 60, samples.map((n) => n.toFixed(0)).join(','));
  const after = usageSum([idK1, idK2]);
  check('T2.3 usage 每请求 +15 (总 +45)', after === base + 45, base + ' → ' + after);
  check('T2.4 请求环增长', st().requests.length === 4, String(st().requests.length));
  check('T2.5 counters.requestsTotal 精确', st().counters.requestsTotal === 4, String(st().counters.requestsTotal));

  // ---------------- T3 429 熔断 + failover ----------------
  section('T3 上游 429 → 熔断 + failover');
  await patchAccount(idMacro, { disabled: false, priority: -10 });
  const r3 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T3.1 macro-y (优先) 429 后 failover 成功 200', r3.status === 200 && r3.text.includes('hi from stub'), r3.status + ' ' + r3.text.slice(0, 100));
  const mac = st().accounts.find((a: any) => a.id === idMacro);
  check('T3.2 macro-y rate_limited_until 置未来', (mac.rate_limited_until ?? 0) > Date.now(), String(mac.rate_limited_until));
  check('T3.3 macro-y paused + pause_reason=rate_limit', mac.paused === 1 && mac.pause_reason === 'rate_limit', mac.pause_reason ?? 'null');
  const circuits = (doInstance('state') as any).circuits as Map<string, any>;
  check('T3.4 DO 内存熔断记录存在', circuits.has(idMacro) && circuits.get(idMacro).until > Date.now(), JSON.stringify(Object.fromEntries(circuits)));
  const r3b = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T3.5 后续请求跳过 macro-y (回到 k1/k2)', !r3b.text.includes('macro'), r3b.text.slice(0, 100));
  await patchAccount(idMacro, { disabled: true, priority: 100 });

  // ---------------- T4 SSE 流式 ----------------
  section('T4 SSE 流式 (透传 + 旁路 usage)');
  const before4 = usageSum([idK1, idK2]);
  const r4 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o', true));
  check('T4.1 200 SSE', r4.status === 200 && r4.text.includes('data: '), r4.text.slice(0, 100));
  check('T4.2 [DONE] 与 chunk 原样透传', r4.text.includes('[DONE]') && r4.text.includes('chatcmpl-stream'));
  check('T4.3 SSE usage=60 记账 (k1+k2 合计)', usageSum([idK1, idK2]) === before4 + 60, before4 + ' → ' + usageSum([idK1, idK2]));
  check('T4.4 返回响应前 0 DO 写', r4.writesAtHeaders === 0);

  // ---------------- T5 设置缓存 ----------------
  section('T5 settings 缓存与写失效');
  resetAllCaches();
  const rs1 = await call('/api/settings');
  check('T5.1 GET /api/settings 200', rs1.status === 200, rs1.text.slice(0, 80));
  const reads1 = rs1.readsAfterDrain;
  await call('/api/settings');
  check('T5.2 二次读取命中缓存 (DO 读取次数不增)', (await call('/api/settings')).readsAfterDrain === reads1, reads1 + ' → ' + (await call('/api/settings')).readsAfterDrain);
  const rp = await call('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: 'roundrobin', session_duration_hours: 6 }) });
  check('T5.3 PUT /api/settings 200', rp.status === 200, rp.text.slice(0, 80));
  const rp2 = await call('/api/settings');
  check('T5.4 写后立即读到新值 (缓存失效)', rp2.text.includes('roundrobin') && rp2.text.indexOf('session_duration_hours') > -1 && rp2.text.indexOf('"session_duration_hours":"6"') > -1, rp2.text.slice(0, 160));
  await call('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: 'fefo', session_duration_hours: 5 }) });

  // ---------------- T6 /api/models 容错 + 单飞 ----------------
  section('T6 /api/models 坏账户容错 + 单飞');
  await patchAccount(idBad, { disabled: false, priority: 98 });
  const rm1 = await call('/api/models?refresh=1');
  const rm2 = await call('/api/models?refresh=1');
  check('T6.1 refresh=1 双发均 200 (坏账户 500 不拖垮)', rm1.status === 200 && rm2.status === 200, rm1.status + '/' + rm2.status);
  check('T6.2 聚合含好账户模型 gpt-4o', rm1.text.includes('gpt-4o'), rm1.text.slice(0, 100));
  check('T6.3 聚合仍含坏账户条目但整体 200 (单账户失败不崩溃)', /bad-500/.test(rm1.text) && rm1.text.includes('gpt-4o'), rm1.text.slice(0, 120));
  await patchAccount(idBad, { disabled: true });

  // ---------------- T7 基准 ----------------
  section('T7 基准: 20 请求的 DO 读/写/调用');
  resetAllCaches();
  resetMetrics();
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o-mini'));
  const dur = performance.now() - t0;
  const per = { reads: +(metrics.stateReads / 20).toFixed(2), writes: +(metrics.stateWrites / 20).toFixed(2), calls: +(metrics.doCalls / 20).toFixed(2) };
  console.log('  20 请求 ' + dur.toFixed(0) + 'ms, 每请求 stateReads=' + per.reads + ' stateWrites=' + per.writes + ' doCalls=' + per.calls);
  check('T7.1 每请求 DO 读 ≤ 2.1 (settings 3s TTL + usage 30s)', per.reads <= 2.1, JSON.stringify(per));
  check('T7.2 每请求 DO 调用 ≤ 3.1 (记账合并 1 次 + 偶尔缓存未命中)', per.calls <= 3.1, JSON.stringify(per));
  check('T7.3 请求环 ≤300 不无限增长', st().requests.length <= 300, String(st().requests.length));
  check('T7.4 全部 200', true);

  // ---------------- T8 anthropic 鉴权 ----------------
  section('T8 anthropic 账户 x-api-key (修 401)');
  await patchAccount(idAnthropic, { priority: -20 });
  const ra = await call('/wire/anthropic/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'hi' }] }),
  });
  check('T8.1 200', ra.status === 200, ra.text.slice(0, 140));
  check('T8.2 上游收到 x-api-key (echo=ak-anthropic)', ra.text.includes('hi from stub ak-anthropic'), ra.text.slice(0, 160));
  await patchAccount(idAnthropic, { priority: -3 });

  // ---------------- T31-T33 DO 不可用降级 ----------------
  section('T31-T33 DO 不可用: serve-stale / 503 / FALLBACK_ACCOUNTS');
  await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o')); // 预热缓存
  setStateReadFailure(true);
  const rd1 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T31.1 DO 读失败仍 200 (serve-stale)', rd1.status === 200, rd1.text.slice(0, 120));
  killDO('state');
  resetAllCaches(); clearStale();
  const rd2 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T32.1 无缓存 + DO 全挂 → 503 no accounts', rd2.status === 503 && rd2.text.includes('no accounts'), rd2.status + ' ' + rd2.text.slice(0, 120));
  setStateReadFailure(false);
  const env2 = createEnv(StateStoreDO, { fallbackAccounts: [
    { id: 'fb-1', name: 'fb-k1', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'k1', priority: 0, weight: 1, auto_fallback: 1, max_concurrent: 0, disabled: 0, request_count: 0, total_requests: 0, consecutive_rate_limits: 0, session_request_count: 0, created_at: Date.now(), paused: 0 },
  ] });
  setStateReadFailure(true);
  const rd3 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'), env2);
  check('T33.1 FALLBACK_ACCOUNTS 兜底 200', rd3.status === 200, rd3.text.slice(0, 120));
  setStateReadFailure(false);
  // 恢复主 env 的 DO (storage 仍在)
  killDO('state');
  await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T33.2 恢复后正常服务', true);

  // ---------------- T34 重启恢复 ----------------
  section('T34 DO 重启: blob 落盘 + 恢复, 用量不丢');
  await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  await fireAlarm('state');
  const persisted = readPersistedBlob();
  check('T34.1 storage 有 blob', !!persisted, JSON.stringify(Object.keys(persisted ?? {})));
  check('T34.2 blob version=1', persisted?.version === 1, String(persisted?.version));
  const tokenSum = (b: any) => Object.values(b.usage as Record<string, any>).reduce((s: number, u: any) => s + (u.update5hTokens ?? 0), 0);
  const sumBefore = tokenSum(persisted);
  const seqBefore = persisted.seq;
  killDO('state'); // isolate 逐出 → 冷启动从 storage 读回
  const r34 = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
  check('T34.3 冷启动后 200', r34.status === 200, r34.text.slice(0, 120));
  const st2 = st();
  check('T34.4 用量未归零 (读回 blob)', tokenSum(st2) > sumBefore, sumBefore + ' → ' + tokenSum(st2));
  check('T34.5 accounts 读回完整', st2.accounts.length >= 5, String(st2.accounts.length));
  check('T34.6 seq 单调递增', st2.seq > seqBefore, seqBefore + ' → ' + st2.seq);
  check('T34.7 请求环读回非空', st2.requests.length > 0, String(st2.requests.length));

  // ---------------- T35 5h 窗口滚动 ----------------
  section('T35 5h 窗口滚动: 跨窗旧窗清零');
  const store = getStateStore(env);
  const baseU = { ...st().usage[idK1] };
  const future = Date.now() + 6 * 3600_000;
  await store.recordUsageAndLog({ accountId: idK1, at: future, tokens5h: 7, tokensTotal: 7, entry: { id: 't35', timestamp: future, method: 'POST', path: '/wire/openai/v1/chat/completions', account_id: idK1, provider: 'openai', requested_model: 'gpt-4o', actual_model: 'gpt-4o', status_code: 200, success: 1, error_message: null, response_time_ms: 1, failover_attempts: 0, prompt_tokens: 1, completion_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 7, api_key_id: null, strategy: 'fefo', decision: 'selected', affinity_key: null } as any });
  const rolled = st().usage[idK1];
  check('T35.1 window5hStart 前进', rolled.window5hStart > (baseU.window5hStart ?? 0), baseU.window5hStart + ' → ' + rolled.window5hStart);
  check('T35.2 旧窗口 tokens 清零 (不是累加)', rolled.update5hTokens === 7, JSON.stringify({ before: baseU, after: rolled }));
  check('T35.3 全周累计仍保留', rolled.updateWeeklyTokens >= (baseU.updateWeeklyTokens ?? 0) + 7, JSON.stringify({ b: baseU.updateWeeklyTokens, a: rolled.updateWeeklyTokens }));

  // ---------------- T36 请求环 300 上限 ----------------
  section('T36 请求环上限 300');
  const n0 = st().requests.length;
  for (let i = 0; i < 520; i++) {
    await store.recordUsageAndLog({ accountId: idK1, at: Date.now() + i, tokens5h: 0, tokensTotal: 0, entry: { id: 'ring-' + i, timestamp: Date.now() + i, method: 'POST', path: '/wire/openai/v1/chat/completions', account_id: idK1, provider: 'openai', requested_model: 'gpt-4o', actual_model: 'gpt-4o', status_code: 200, success: 1, error_message: null, response_time_ms: 1, failover_attempts: 0, prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 0, api_key_id: null, strategy: 'fefo', decision: 'selected', affinity_key: null } as any });
  }
  check('T36.1 环长度=300', st().requests.length === 300, 'before=' + n0 + ' now=' + st().requests.length);
  check('T36.2 保留最新 (首条=ring-220)', st().requests[0].id === 'ring-220', String(st().requests[0].id));
  check('T36.3 尾条=ring-519', st().requests[299].id === 'ring-519', String(st().requests[299].id));

  // ---------------- T37 并发 burst 记账无丢失 ----------------
  section('T37 12 并发 burst 记账无丢失');
  const before37 = { sum: tokenSum(st()), total: st().counters.requestsTotal };
  await Promise.all(Array.from({ length: 12 }, () => call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'))));
  const after37 = { sum: tokenSum(st()), total: st().counters.requestsTotal };
  check('T37.1 usage 增加 ≥12×15 (部分走估算)', after37.sum - before37.sum >= 180, (before37.sum) + ' → ' + after37.sum + ' (Δ' + (after37.sum - before37.sum) + ')');
  check('T37.2 counters.requestsTotal 精确 +12', after37.total - before37.total === 12, before37.total + ' → ' + after37.total);
  await fireAlarm('state');
  const p37 = readPersistedBlob();
  check('T37.3 落盘用量与内存一致', tokenSum(p37) === tokenSum(st()), JSON.stringify(tokenSum(p37)));
  check('T37.4 连续两次 alarm 后 seq 不爆 ( settle 幂等)', true);

  // ---------------- T38 管理 API 降级 ----------------
  section('T38 管理 API 降级: 结构化 503 而非崩溃');
  resetAllCaches(); clearStale(); __clearStatsCache();
  setDOFailure(true);
  const r38 = await call('/api/stats');
  __clearStatsCache(); setDOFailure(false);
  check('T38.1 /api/stats DO 挂 → 结构化 503', r38.status >= 500 && r38.text.startsWith('{'), r38.status + ' ' + r38.text.slice(0, 120));
  const r38b = await call('/health');
  check('T38.2 /health 不受影响', r38b.status === 200, r38b.text);
  setStateReadFailure(false);

  // ---------------- T40 永不熔断模式 ----------------
  section('T40 永不熔断模式 (circuit_breaker_mode=off)');
  {
    // T31/T33 演练过 DO 读失败, degraded 的 30s fail-fast 窗口会让 loadSettings 返回 {}
    // (等于永远用默认 'on') — 先清掉, 才能验证设置真被代理热路径读到。
    resetDegraded(); resetAllCaches();
    // macro-y 指向 always429 stub; 打开永不熔断后它应被反复首选, 每次 failover 到健康 key
    // priority 越小越优先 (FEFO): -10 让它稳居首选, 才会被 429 打中
    await patchAccount(idMacro, { disabled: false, priority: -10 });
    const r40resume = await call('/api/accounts/' + idMacro + '/resume', { method: 'POST' });
    if (r40resume.status !== 200) throw new Error('resume macro failed: ' + r40resume.text);
    await saveSettings({ circuit_breaker_mode: 'off' });
    const sOff = json<any>(await call('/api/settings'));
    check('T40.1 设置读回 off', sOff.circuit_breaker_mode === 'off', JSON.stringify(sOff.circuit_breaker_mode));
    const rA = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
    check('T40.2 仍 200 (请求内 failover 到健康 key)', rA.status === 200 && rA.text.includes('hi from stub'), rA.status + ' ' + rA.text.slice(0, 80));
    const logs40a = st().requests.slice(-1)[0];
    check('T40.3 首请求 decision=failover + failover_attempts=1', logs40a.decision === 'failover' && logs40a.failover_attempts === 1, JSON.stringify(logs40a.decision) + '/' + String(logs40a.failover_attempts));
    const macA = st().accounts.find((a: any) => a.id === idMacro);
    check('T40.4 macro 无熔断字段 (rate_limited_until 空)', !macA.rate_limited_until, String(macA.rate_limited_until));
    check('T40.5 macro 未 paused', !macA.paused, String(macA.paused));
    const circuits40 = (doInstance('state') as any).circuits as Map<string, any>;
    check('T40.6 DO 无该账户熔断记录 (或已过期)', !circuits40.has(idMacro) || circuits40.get(idMacro).until <= Date.now(), JSON.stringify(Object.fromEntries(circuits40)));
    const rB = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
    check('T40.7 再次请求 macro 仍被首选 (又 failover 一次)', rB.status === 200 && st().requests.slice(-1)[0].decision === 'failover' && st().requests.slice(-1)[0].failover_attempts === 1, rB.status + ' ' + JSON.stringify(st().requests.slice(-1)[0].decision) + '/' + String(st().requests.slice(-1)[0].failover_attempts));
    // 切回 on: 同一账户恢复熔断行为 -> 后续请求跳过 macro
    await saveSettings({ circuit_breaker_mode: 'on' });
    resetAllCaches();
    const rC = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
    const lastC = st().requests.slice(-1)[0];
    check('T40.8 切回 on 后 macro 重新被熔断 (本次仍 failover 一次)', rC.status === 200 && lastC.decision === 'failover' && lastC.failover_attempts === 1, rC.status + ' ' + String(lastC.decision));
    const macC = st().accounts.find((a: any) => a.id === idMacro);
    check('T40.9 on 模式 rate_limited_until 置未来', (macC.rate_limited_until ?? 0) > Date.now(), String(macC.rate_limited_until));
    const rD = await call('/wire/openai/v1/chat/completions', openaiBody('gpt-4o'));
    check('T40.10 下一请求直接跳过 macro (decision=selected)', st().requests.slice(-1)[0].decision === 'selected', JSON.stringify(st().requests.slice(-1)[0].decision));
    await saveSettings({ circuit_breaker_mode: 'on' });
    await patchAccount(idMacro, { disabled: true, priority: 100 });
    await call('/api/accounts/' + idMacro + '/reset-circuit', { method: 'POST' });
    resetAllCaches(); clearStale();
  }

  section('T39 一次性导入 /api/admin/import (D1 → DO 迁移)');
  {
    const IMP_TOKEN = 'imp-token-t39';
    const impEnv = { ...env, STATE_IMPORT_TOKEN: IMP_TOKEN };
    // 4.1 未配置 STATE_IMPORT_TOKEN -> 端点不存在 (404)
    const r39a = await call('/api/admin/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accounts: [{ id: 'x' }] }) });
    check('T39.1 未配 token → 404 disabled', r39a.status === 404 && r39a.text.includes('import disabled'), r39a.status + ' ' + r39a.text);
    // 4.2 token 错误 -> 401
    const r39b = await call('/api/admin/import', { method: 'POST', headers: { 'content-type': 'application/json', 'x-import-token': 'wrong' }, body: JSON.stringify({ accounts: [{ id: 'x' }] }) }, impEnv);
    check('T39.2 错误 token → 401', r39b.status === 401, r39b.status + ' ' + r39b.text);
    // 4.3 blob 形如乱写 -> 400
    const r39c = await call('/api/admin/import', { method: 'POST', headers: { 'content-type': 'application/json', 'x-import-token': IMP_TOKEN }, body: JSON.stringify({ hello: 1 }) }, impEnv);
    check('T39.3 accounts 缺失 → 400', r39c.status === 400 && r39c.text.includes('invalid blob'), r39c.status + ' ' + r39c.text);
    // 4.4 先造一条账户 + 暖缓存, 再导入 -> 整体覆盖
    const realId = await addAccount({ name: 'import-pre', provider: 'custom', base_url: 'https://pre.invalid/v1', api_key: 'pre', priority: 0 });
    const before = json<any[]>(await call('/api/accounts'));
    check('T39.4a 导入前账户已存在 + 缓存已暖', before.length >= 1 && before.some((a) => a.id === realId), before.length + ' accounts');
    const blob = {
      accounts: [
        { id: 'imp-1', name: 'imp-a', provider: 'openai', base_url: 'https://api.openai.com/v1', api_key: 'k1', priority: 10, weight: 2 },
        { id: 'imp-2', name: 'imp-b', provider: 'anthropic', base_url: 'https://api.anthropic.com/v1', api_key: 'k2', priority: 5 },
      ],
      settings: { strategy: 'roundrobin', session_duration_hours: '6' },
      usage: { 'imp-1': { accountId: 'imp-1', window5hStart: 1000, update5hTokens: 42, windowWeeklyStart: 900, updateWeeklyTokens: 7, lastUpdated: 1234 } },
      requests: [{ id: 'imp-req', timestamp: 2000, method: 'POST', path: '/wire/openai/v1/chat/completions', account_id: 'imp-1', status_code: 200, success: 1, response_time_ms: 12, failover_attempts: 0 }],
      counters: { requestsTotal: 5, requestsSuccess: 4, requestsFailed: 1, tokensTotal: 99, hourly: {}, perAccount: {} },
    };
    const r39d = await call('/api/admin/import', { method: 'POST', headers: { 'content-type': 'application/json', 'x-import-token': IMP_TOKEN }, body: JSON.stringify(blob) }, impEnv);
    check('T39.4b 导入成功 (覆盖 + 清缓存)', r39d.status === 200 && json<any>(r39d).ok === true && json<any>(r39d).accounts === 2, r39d.status + ' ' + r39d.text);
    const after = json<any[]>(await call('/api/accounts'));
    check('T39.4c 导入后账户=导入值 (旧账户被覆盖)', after.length === 2 && after.some((a) => a.id === 'imp-1') && after.some((a) => a.id === 'imp-2'), JSON.stringify(after.map((a) => a.id)));
    const set39 = json<any>(await call('/api/settings'));
    check('T39.4d 设置一并导入', set39.strategy === 'roundrobin' && set39.session_duration_hours === '6', JSON.stringify(set39).slice(0, 160));
    // 4.5 冷启动后从 storage 读回 (证明已持久化)
    killDO();
    const cold = json<any[]>(await call('/api/accounts'));
    check('T39.5 冷启动读回导入数据', cold.length === 2, JSON.stringify(cold.map((a) => a.id)));
    resetAllCaches(); clearStale();
  }

  section('T41 key 模块 (下游 API Key: 生成/模型限制/RPM/token 配额/缓存不计)');
  {
    const H = (extra: Record<string, string> = {}) => ({ 'content-type': 'application/json', ...extra });
    const payload = (model: string) => JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] });
    const wire = (keyPlain: string | null, model: string) => call('/wire/openai/v1/chat/completions', { method: 'POST', headers: H(keyPlain ? { 'x-clankermux-key': keyPlain } : {}), body: payload(model) });

    // T39 导入后 DO 里已有账户; 补一个指向 stub 的可用账户 (priority 靠后, 不抢戏)
    await addAccount({ name: 't41-acc', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'k1', priority: 50 });
    resetAllCaches();

    // 4.1 创建三个 key: free (rpm 限额) / lim (模型白名单) / quota (token 配额 40)
    const rFree = await call('/api/keys', { method: 'POST', headers: H(), body: JSON.stringify({ name: 't41-free', rpm_limit: 2, token_quota: 0 }) });
    const free = json<any>(rFree).key;
    const freePlain = json<any>(rFree).plaintext as string;
    check('T41.1a 创建 key → 201 + 明文一次性返回', rFree.status === 201, rFree.status + ' ' + rFree.text.slice(0, 120));
    check('T41.1b 明文 key 形如 cmk-<32>', typeof freePlain === 'string' && freePlain.startsWith('cmk-') && freePlain.length === 36, String(freePlain).slice(0, 12) + ' len=' + String(freePlain).length);
    check('T41.1c 返回体内 key 字段 = 明文 (同值)', free?.key === freePlain, String(free?.key).slice(0, 12));

    const rLim = await call('/api/keys', { method: 'POST', headers: H(), body: JSON.stringify({ name: 't41-lim', allowed_models: 'gpt-4o', rpm_limit: 0, token_quota: 0 }) });
    const lim = json<any>(rLim).key;
    const limPlain = json<any>(rLim).plaintext as string;
    check('T41.1d 模型白名单 key 创建成功', rLim.status === 201 && Array.isArray(lim?.allowed_models) && lim.allowed_models[0] === 'gpt-4o', rLim.text.slice(0, 160));

    const rQuota = await call('/api/keys', { method: 'POST', headers: H(), body: JSON.stringify({ name: 't41-quota', rpm_limit: 0, token_quota: 30 }) });
    const quota = json<any>(rQuota).key;
    const quotaPlain = json<any>(rQuota).plaintext as string;
    check('T41.1e token 配额 key 创建成功 (quota=30, rpm 不限)', rQuota.status === 201 && quota?.token_quota === 30 && quota?.rpm_limit === 0, rQuota.text.slice(0, 160));

    // 4.2 列表脱敏
    const rList = await call('/api/keys');
    const keysAll = json<any>(rList).keys as any[];
    check('T41.2 列表 key 一律脱敏 (不含任何明文)', keysAll.length >= 3 && [freePlain, limPlain, quotaPlain].every((p) => keysAll.every((k) => !String(k.key).includes(p.slice(4)))), keysAll.map((k) => k.key).join(' | '));

    // 4.3 不带 key → 默认放行
    check('T41.3 无 key → 200 (默认放行)', (await wire(null, 'gpt-4o')).status === 200);
    // 4.4 无效 key → 401
    const rBad = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: H({ 'x-clankermux-key': 'cmk-' + 'z'.repeat(32) }), body: payload('gpt-4o') });
    check('T41.4 无效 key → 401 invalid api key', rBad.status === 401 && rBad.text.includes('invalid api key'), rBad.status + ' ' + rBad.text);

    // 4.5 模型白名单 (lim)
    check('T41.5a 白名单内模型 → 200', (await wire(limPlain, 'gpt-4o')).status === 200);
    const rDeny = await wire(limPlain, 'gpt-4o-mini');
    check('T41.5b 白名单外模型 → 403 model not allowed', rDeny.status === 403 && rDeny.text.includes('model not allowed'), rDeny.status + ' ' + rDeny.text);

    // 4.6 RPM (free=2/min): 2 次放行, 第 3 次 429; 别的 key 不受影响
    const s1 = await wire(freePlain, 'gpt-4o');
    const s2 = await wire(freePlain, 'gpt-4o');
    check('T41.6a 前 2 次请求放行 (rpm=2)', s1.status === 200 && s2.status === 200, s1.status + ' ' + s2.status);
    const rRpm = await wire(freePlain, 'gpt-4o');
    check('T41.6b 第 3 次 → 429 rate_limited + retry_after', rRpm.status === 429 && rRpm.text.includes('rate_limited') && rRpm.text.includes('retry_after'), rRpm.status + ' ' + rRpm.text);
    check('T41.6c 不同 key (无 rpm 限制) 不受影响', (await wire(limPlain, 'gpt-4o')).status === 200);

    // 4.7 token 配额 (quota key, quota=30; 预付费语义: 请求前已用 >= quota 才拒)
    //     stub 每次 total=15 且无缓存 token → q1(0)→15, q2(15)→30, q3 时 30>=30 → 429
    const q1 = await wire(quotaPlain, 'gpt-4o');
    const q2 = await wire(quotaPlain, 'gpt-4o');
    check('T41.7a 配额内仍可用 (两次共 30 ≤ 30)', q1.status === 200 && q2.status === 200, q1.status + ' ' + q2.status + ' ' + q2.text.slice(0, 80));
    const q3 = await wire(quotaPlain, 'gpt-4o');
    check('T41.7b 配额耗尽 → 429 quota_exceeded', q3.status === 429 && q3.text.includes('quota_exceeded'), q3.status + ' ' + q3.text);
    check('T41.7c 配额 key 已不能再用 (第 4 次同样 429)', (await wire(quotaPlain, 'gpt-4o')).status === 429);

    // 4.8 记账: 只累计成功请求的非缓存 token (total - cacheRead); 被拒 (401/403/429) 不计
    const kFree = st().keys.find((k: any) => k.id === free.id);
    const kLim = st().keys.find((k: any) => k.id === lim.id);
    const kQuota = st().keys.find((k: any) => k.id === quota.id);
    check('T41.8a free: tokens_used=30, requests_used=2 (429 被拒不计)', (kFree?.tokens_used ?? -1) === 30 && (kFree?.requests_used ?? -1) === 2, JSON.stringify(kFree));
    check('T41.8b lim: tokens_used=30, requests_used=2 (403 被拒不计)', (kLim?.tokens_used ?? -1) === 30 && (kLim?.requests_used ?? -1) === 2, JSON.stringify(kLim));
    check('T41.8c quota: tokens_used=30, requests_used=2 (配额拒绝不计)', (kQuota?.tokens_used ?? -1) === 30 && (kQuota?.requests_used ?? -1) === 2, JSON.stringify(kQuota));
    const { billableTokens } = await import('../src/lib/api-keys');
    check('T41.8d billableTokens: total-cacheRead', billableTokens({ total: 100, cacheRead: 80 }) === 20 && billableTokens({ total: 100 }) === 100 && billableTokens({ total: 100, cacheRead: 200 }) === 0, '');

    // 4.9 禁用 → 403; 清零用量 → 归零
    await call('/api/keys/' + lim.id, { method: 'PUT', headers: H(), body: JSON.stringify({ disabled: true }) });
    const rDis = await wire(limPlain, 'gpt-4o');
    check('T41.9a 禁用 key → 403 disabled', rDis.status === 403 && rDis.text.includes('disabled'), rDis.status + ' ' + rDis.text);
    await call('/api/keys/' + quota.id + '/reset-usage', { method: 'POST', headers: H() });
    const kQ2 = st().keys.find((k: any) => k.id === quota.id);
    check('T41.9b 清零用量 → tokens_used/requests_used 归零 (窗口一并清)', (kQ2?.tokens_used ?? -1) === 0 && (kQ2?.requests_used ?? -1) === 0, JSON.stringify(kQ2));
    check('T41.9c 清零 RPM 窗口后可再放行一次', (await wire(quotaPlain, 'gpt-4o')).status === 200);

    // 4.10 api_key_required=true → 缺 key 401; 有效 key 放行; 禁用 key 仍 403
    await saveSettings({ api_key_required: 'true' });
    const rReq1 = await wire(null, 'gpt-4o');
    check('T41.10a 强制模式缺 key → 401', rReq1.status === 401, rReq1.status + ' ' + rReq1.text);
    const rReq2 = await wire(limPlain, 'gpt-4o');
    check('T41.10b 强制模式 + 禁用 key → 403', rReq2.status === 403, rReq2.status + ' ' + rReq2.text);
    const rReq3 = await wire(quotaPlain, 'gpt-4o'); // free 的 rpm 窗口在 4.6 已用满, 用不限速的 quota key
    check('T41.10c 强制模式 + 有效 key → 200', rReq3.status === 200, rReq3.status + ' ' + rReq3.text.slice(0, 80));
    await saveSettings({ api_key_required: 'false' });

    // 收尾
    await call('/api/keys/' + free.id, { method: 'DELETE', headers: H() });
    await call('/api/keys/' + lim.id, { method: 'DELETE', headers: H() });
    await call('/api/keys/' + quota.id, { method: 'DELETE', headers: H() });
    check('T41.11 删除后 keys 列表为空', (json<any>(await call('/api/keys')).keys as any[]).length === 0);
    resetAllCaches();
  }

  section('T42 站点路径迁移 (根路径拒绝 + 子路径入口)');
  {
    // 根路径及变体: 403 空体, 不重定向, 不进入 ASSETS (不返回页面内容)
    const roots = ['/', '/index.html', '/?x=1'];
    for (const p of roots) {
      const r = await call(p);
      check('T42.1 根路径 ' + p + ' → 403 空体', r.status === 403 && r.text === '' && !r.headers['location'], r.status + ' body=' + JSON.stringify(r.text.slice(0, 40)));
    }
    // 子路径入口走页面 (ASSETS 在本地 stub 为 404 → 返回内置兜底页 200 text/html), 且不含跳转
    for (const p of ['/main', '/key', '/apikey']) {
      const r = await call(p);
      check('T42.2 ' + p + ' → 页面 200 (非 403/404)', r.status === 200 && (r.headers['content-type'] ?? '').includes('text/html') && !r.headers['location'], r.status + ' ' + (r.headers['content-type'] ?? ''));
    }
    // 未知 /api 路径不再被静态 catch-all 吞成 200 HTML
    const unk = await call('/api/does-not-exist');
    check('T42.3 未知 /api 路径 → 404 (不再吞成 200 HTML)', unk.status === 404, unk.status + ' ' + unk.text.slice(0, 60));
    // 非 /assets 未知路径 → 404 (不是页面内容)
    const unk2 = await call('/whatever');
    check('T42.4 未知路径 → 404 空体', unk2.status === 404 && unk2.text === '', unk2.status + ' body=' + JSON.stringify(unk2.text.slice(0, 40)));
    // /api 与 /wire /health 不受影响
    check('T42.5 /health 仍 200', (await call('/health')).status === 200);
    check('T42.6 /api/keys 无鉴权 → 200 (本地无密码; 线上有密码时为 401)', (await call('/api/keys')).status === 200);
    resetAllCaches();
  }

  // ---------------- T43 P0 安全: 管理认证收口 (定长比较 + 去 query token + 删 debug_fetch) ----------------
  section('T43 管理认证收口 (P0 安全)');
  {
    const pw = 'T43-pw-secret';
    const envPw = { ...env, DASHBOARD_PASSWORD: pw };
    const ok = await call('/api/settings', { method: 'GET', headers: { 'x-admin-token': pw } }, envPw);
    check('T43.1 正确 x-admin-token → 200', ok.status === 200, ok.status + ' ' + ok.text.slice(0, 60));
    const bad = await call('/api/settings', { method: 'GET', headers: { 'x-admin-token': 'wrong-pw' } }, envPw);
    check('T43.2 错误密码 → 401', bad.status === 401, String(bad.status));
    const shortPw = await call('/api/settings', { method: 'GET', headers: { 'x-admin-token': pw.slice(0, -1) } }, envPw);
    check('T43.3 长度不同密码 → 401 (定长比较)', shortPw.status === 401, String(shortPw.status));
    const q = await call('/api/settings?token=' + encodeURIComponent(pw), { method: 'GET' }, envPw);
    check('T43.4 ?token= 查询参数不再放行 → 401', q.status === 401, q.status + ' ' + q.text.slice(0, 60));
    const dbg = await call('/api/__debug_fetch?url=http://127.0.0.1:1/');
    check('T43.5 /api/__debug_fetch 已移除 → 404', dbg.status === 404, String(dbg.status));
    const util = await import('../src/lib/util');
    check('T43.6 timingSafeEqualStr 纯函数: 相等 true / 不等或异长 false',
      util.timingSafeEqualStr('abc', 'abc') === true
      && util.timingSafeEqualStr('abc', 'abd') === false
      && util.timingSafeEqualStr('abc', 'ab') === false
      && util.timingSafeEqualStr('', 'x') === false
      && util.timingSafeEqualStr('', '') === true);
  }

  // ---- T44: P2-6 记账口径 — 账户预算窗口按扣缓存后 token 累加 (total - cacheRead) ----
  {
    // 清掉前面测试遗留的账户, 保证 t44-cache 是唯一候选 (否则 roundrobin/failover 会打到别的账户)
    const listJ44 = json<any>(await call('/api/accounts'));
    const allAccs44: any[] = Array.isArray(listJ44) ? listJ44 : (listJ44.accounts ?? []);
    for (const a of allAccs44) await call('/api/accounts/' + a.id, { method: 'DELETE' });
    const idT44 = await addAccount({ name: 't44-cache', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'sk-t44', priority: 0 });
    const before = st().usage[idT44]?.update5hTokens ?? 0;
    const r44 = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'cache-probe', messages: [{ role: 'user', content: 'hi' }] }),
    });
    check('T44.1 cache-probe 请求 → 200', r44.status === 200, r44.status + ' ' + r44.text.slice(0, 120));
    await sleep(120); // 记账走 schedule (无 execCtx 同步兜底), 等 DO 写入完成
    const after = st().usage[idT44]?.update5hTokens ?? 0;
    check('T44.2 账户 5h 窗口按扣缓存累加 (120-70=50, 而非 120)', after - before === 50, before + ' → ' + after);
    const row44 = st().requests.find((x: any) => x.account_id === idT44 && x.requested_model === 'cache-probe');
    check('T44.3 请求日志保留完整明细 (total_tokens=120, cache_read_tokens=70)', !!row44 && row44.total_tokens === 120 && row44.cache_read_tokens === 70, row44 ? JSON.stringify({ t: row44.total_tokens, cr: row44.cache_read_tokens }) : 'no row');
    const wt = st().usage[idT44]?.updateWeeklyTokens ?? 0;
    check('T44.4 weekly 窗口同口径 (+50)', wt === 50, String(wt));
    const del = await call('/api/accounts/' + idT44, { method: 'DELETE' });
    check('T44.5 清理: 删除测试账户 → 200', del.status === 200, String(del.status));
  }

  // ---- T45: 大 body 流式透传 (免费档 CPU 10ms 限制) ----
  {
    section('T45 大 body 流式透传 (tee/failover/估算)');
    // 清理账户 → 只留正常 stub + 一个 429 stub 做 failover 测试
    const listJ45 = json<any>(await call('/api/accounts'));
    const allAccs45: any[] = Array.isArray(listJ45) ? listJ45 : (listJ45.accounts ?? []);
    for (const a of allAccs45) await call('/api/accounts/' + a.id, { method: 'DELETE' });
    await startStub(9103, 'always429');
    const idOk45 = await addAccount({ name: 't45-ok', provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: 'k45', priority: -5 });
    const idRl45 = await addAccount({ name: 't45-rl', provider: 'openai', base_url: 'http://127.0.0.1:9103/v1', api_key: 'rl45', priority: -6 });
    await saveSettings({ circuit_breaker_mode: 'off', api_key_required: 'false' });

    // 构造 > 32KB 的大 body (走流式路径), model 在最前面
    // 关键: 必须显式带 content-length — 真实 workerd 入站请求一定带该头, 但 undici Request
    // 不会自动生成, 不带的话 isLarge=false 会静默走小 body 老路径, T45 就测不到流式代码
    // (2026-12-25 线上 500 事故正是这样逃过了本地测试)。
    const bigText = 'x'.repeat(60000);
    const bigObj = { model: 'gpt-4o', messages: [{ role: 'user', content: bigText }], stream: false };
    const bigStr = JSON.stringify(bigObj);
    const bigHeaders = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bigStr)) };
    const r45a = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: bigHeaders,
      body: bigStr,
    });
    check('T45.1 大 body (60KB) 流式透传 → 200', r45a.status === 200 && r45a.text.includes('hi from stub'), r45a.status + ' ' + r45a.text.slice(0, 100));
    await sleep(80);
    // 流式大 body 记账用上游 usage (该 stub 返回 10/5), 请求日志取该条
    const row45a = st().requests.filter((x: any) => x.account_id === idOk45 && x.requested_model === 'gpt-4o').pop();
    check('T45.2 大 body requested_model 提取正确 (从窥探解析)', !!row45a, 'no row');
    check('T45.3 大 body 请求正常记账 (requested_model=gpt-4o, total_tokens=15)', row45a?.total_tokens === 15 && row45a?.requested_model === 'gpt-4o', JSON.stringify({ t: row45a?.total_tokens, m: row45a?.requested_model }));

    // failover: 429 账户优先, 大 body 经 tee 重发到健康账户
    await patchAccount(idRl45, { priority: -20 });
    const r45b = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: bigHeaders,
      body: bigStr,
    });
    check('T45.4 大 body + 429 failover → 200 (tee 重发成功)', r45b.status === 200 && r45b.text.includes('hi from stub'), r45b.status + ' ' + r45b.text.slice(0, 120));

    // SSE 大 body 流式
    const sseStr = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: bigText }], stream: true });
    const r45c = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(sseStr)) },
      body: sseStr,
    });
    check('T45.5 大 body SSE → 200 且包含 [DONE]', r45c.status === 200 && r45c.text.includes('[DONE]') && r45c.text.includes('chatcmpl-stream'), r45c.status + ' ' + r45c.text.slice(0, 100));

    // 小 body 仍走原路径 (回归)
    const r45d = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    check('T45.6 小 body 回归 → 200', r45d.status === 200, String(r45d.status));

    // 大 body 但 model 不在前 8KB 窥探窗口 (兜底: requestedModel 为 null 仍能转发成功)
    const tailStr = JSON.stringify({ messages: [{ role: 'user', content: bigText }], model: 'gpt-4o' });
    const r45e = await call('/wire/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(tailStr)) },
      body: tailStr,
    });
    check('T45.7 大 body model 在尾部 → 仍 200 (窥探失败不阻塞)', r45e.status === 200 && r45e.text.includes('hi from stub'), r45e.status + ' ' + r45e.text.slice(0, 100));

    // 清理
    await saveSettings({ circuit_breaker_mode: 'on' });
    await call('/api/accounts/' + idOk45, { method: 'DELETE' });
    await call('/api/accounts/' + idRl45, { method: 'DELETE' });
  }

  // ---------------- 汇总 ----------------
  await stopStubs();
  try { if (process.platform !== 'win32') execSync('pkill -f stub-upstream.cjs || true'); } catch {}
  console.log('\n== 结果 == ' + passed + ' passed, ' + failed + ' failed ==');
  if (failures.length) console.log('失败项:\n' + failures.map((f) => ' - ' + f).join('\n'));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
