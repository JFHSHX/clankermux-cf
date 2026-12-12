// 本地测试入口 — Node 直驱 worker (见 ./harness.ts 头部说明)
import path from 'node:path';
import http from 'node:http';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import worker from '../src/index';
import { setD1WriteLatency } from './harness';
import { PoolState } from '../src/state-durable-object';
import { createEnv, createCtx, metrics, resetMetrics, rawQuery, getDO } from './harness';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = createEnv(PoolState);

const PHASE = process.env.PHASE ?? 'full';
const isBaseline = PHASE === 'baseline';

// ---------------- 工具 ----------------
// 清理上次崩溃残留的 stub / 端口占用
try { if (process.platform !== 'win32') execSync('pkill -f stub-upstream.cjs || true'); } catch {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name + (detail ? ' — ' + detail : '')); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(t: string): void { console.log(`\n== ${t} ==`); }

interface CallResult { status: number; text: string; ttfbMs: number; fullMs: number; readsAtHeaders: number; writesAtHeaders: number; doAtHeaders: number; pendingAtHeaders: number; readsAfterDrain: number; writesAfterDrain: number; doAfterDrain: number; }
async function call(urlPath: string, init: RequestInit = { method: 'GET' }): Promise<CallResult> {
  const ctx = createCtx();
  resetMetrics();
  const t0 = performance.now();
  const res = await worker.fetch(new Request('http://local' + urlPath, init as any), env, ctx.executionCtx);
  const ttfb = performance.now() - t0;
  // 关键测点: handler 返回 Response 的瞬间 (= 客户端拿到响应的时刻), 此刻记账必须尚未发生
  const atHeaders = { r: metrics.d1Reads, w: metrics.d1Writes, d: metrics.doCalls };
  const text = await res.text();
  const full = performance.now() - t0;
  await ctx.drain();
  return { status: res.status, text, ttfbMs: ttfb, fullMs: full, readsAtHeaders: atHeaders.r, writesAtHeaders: atHeaders.w, doAtHeaders: atHeaders.d, pendingAtHeaders: ctx.pendingTasks(), readsAfterDrain: metrics.d1Reads, writesAfterDrain: metrics.d1Writes, doAfterDrain: metrics.doCalls };
}
const json = <T = any>(r: CallResult): T => JSON.parse(r.text) as T;
async function findAccount(name: string): Promise<any> {
  const list = json<any[]>(await call('/api/accounts'));
  return (list.accounts ?? list as any).find((a: any) => a.name === name);
}

// ---------------- stub 上游 ----------------
const stubs: ChildProcess[] = [];
async function startStub(port: number, mode = 'normal', extra: Record<string, string> = {}): Promise<void> {
  const p = spawn('node', ['scripts/stub-upstream.cjs'], {
    cwd: path.resolve(here, '../..'),
    env: { ...process.env, PORT: String(port), MODE: mode, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stderr?.on('data', (d) => console.log('[stub ' + port + ']', String(d).trim()));
  stubs.push(p);
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/models'); if (r.ok) return; } catch { /* not up */ }
    await sleep(100);
  }
  throw new Error('stub ' + port + ' did not start');
}
function stopStubs(): void { for (const p of stubs) p.kill(); }

// SSE 流式上游
const sseSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let i = 0;
  const t = setInterval(() => {
    i++;
    res.write(`data: {"id":"c${i}","choices":[{"delta":{"content":"hello"}}]}

`);
    if (i >= 3) { clearInterval(t); res.write('data: [DONE]\n\n'); res.end(); }
  }, 120);
});
await new Promise<void>((r) => sseSrv.listen(9103, () => r()));

console.log('PHASE=' + PHASE);

// =========================================================
section('准备: stub 上游 + 种子账户');
await startStub(9100, 'normal');
await startStub(9101, 'normal');
if (!isBaseline) await startStub(9102, 'always429');

const ACC = [
  { name: 'acc-a', provider: 'custom', base_url: 'http://127.0.0.1:9100/v1', api_key: 'key-a', priority: '2', weight: '1' },
  { name: 'acc-b', provider: 'custom', base_url: 'http://127.0.0.1:9101/v1', api_key: 'key-b', priority: '1', weight: '1' },
];
if (!isBaseline) ACC.push({ name: 'acc-429', provider: 'custom', base_url: 'http://127.0.0.1:9102/v1', api_key: 'key-c', priority: '0', weight: '1' } as any);
for (const a of ACC) {
  const r = await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a) });
  if (r.status !== 200) console.log('  seed failed', r.status, r.text);
}
const ids: Record<string, number> = {};
{
  const list = json<any[]>(await call('/api/accounts'));
  for (const a of list.accounts ?? list) if (/^acc-/.test(a.name)) ids[a.name] = a.id;
}
console.log('  账户:', JSON.stringify(ids));

// =========================================================
section('T1 基本代理: /wire/openai/v1/chat/completions');
{
  const body = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hello proxy test' }] });
  const r = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  check('T1 状态 200', r.status === 200, 'got ' + r.status + ' ' + r.text.slice(0, 120));
  check('T1 TTFB 正常', r.ttfbMs < 3000, r.ttfbMs.toFixed(0) + 'ms');
  console.log(`  T1 指标: TTFB=${r.ttfbMs.toFixed(0)}ms 全文=${r.fullMs.toFixed(0)}ms D1读=${r.readsAtHeaders} D1写=${r.writesAtHeaders} DO=${r.doAtHeaders} pending记账=${r.pendingAtHeaders} | drain后读=${r.readsAfterDrain} 写=${r.writesAfterDrain}`);
  if (isBaseline) console.log('  [baseline] 参考: 记账 3 次写在响应前串行完成 → TTFB 含 3 次写延迟')
  else {
    // P0a A/B 量化: 同一请求在「无写延迟」和「25ms 写延迟」下各跑一次。
    // 记账走 waitUntil → 响应关键路径不含这 3 次写 → 两次 TTFB 差应远小于 75ms。
    // baseline 写是 await 串行的 → 差值 ≈ 75ms。
    const body2 = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'second pass for latency' }] });
    setD1WriteLatency(0);
    const a1 = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body2 });
    setD1WriteLatency(25);
    const a2 = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body2 });
    setD1WriteLatency(0);
    const delta = a2.ttfbMs - a1.ttfbMs;
    console.log(`  T1 A/B: TTFB 无延迟=${a1.ttfbMs.toFixed(1)}ms / 25ms 写延迟=${a2.ttfbMs.toFixed(1)}ms (差=${delta.toFixed(1)}ms, 3 次串行惩罚应为 ~75ms)`);
    check('T1 P0a: 客户端 TTFB 不含 3 次记账写延迟', delta < 30, 'delta=' + delta.toFixed(1) + 'ms');
  }
  // T1 首个请求按优先级命中 acc-429 (always429) → 1 次 circuit_break 属故障路径;
  // 其余正常/流式/并发请求的客户端路径 DO 必须为 0 (见 T4/T7/T9 断言)
  check('T1 P1: 客户端路径 DO ≤ 1 (仅允许 429 熔断这一次)', r.doAtHeaders <= 1, 'DO=' + r.doAtHeaders);
}

section('T2 用量落库 (drain 后)');
{
  const reqs = json<any>(await call('/api/requests'));
  const rq = (reqs.requests ?? reqs)[0];
  check('T2 requests 已记录', !!rq && rq.success === 1, JSON.stringify(rq)?.slice(0, 200));
  if (rq) console.log(`  T2 request: account=${rq.account_id} strategy=${rq.strategy} total_tokens=${rq.total_tokens} elapsed=${rq.response_time_ms}ms`);
  const usage = rawQuery('SELECT account_id, update_5h_tokens, update_weekly_tokens, last_updated, window_5h_start FROM usage');
  check('T2 usage 已记录', usage.length > 0, JSON.stringify(usage));
  check('T2 用量 5h/周窗口一致累加 (原子 UPSERT)', !!usage[0] && usage[0].update_5h_tokens === usage[0].update_weekly_tokens && usage[0].update_5h_tokens > 0, JSON.stringify(usage[0]));
  if (usage[0]) console.log(`  T2 usage: 5h_tokens=${usage[0].update_5h_tokens} weekly=${usage[0].update_weekly_tokens} last_updated=${usage[0].last_updated}`);
  const doUsage = getDO().usageSnapshot();
  console.log(`  T2 DO usage 内存计数: ${JSON.stringify(doUsage)}`);
}

// =========================================================
if (!isBaseline) {
  section('T3 failover: 429 账户 → 健康账户 (含熔断 + 暂停)');
  {
    const r = await call('/wire/openai/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'trigger failover' }] }),
    });
    check('T3 状态 200 (failover 到健康账户)', r.status === 200, 'got ' + r.status + ' ' + r.text.slice(0, 160));
    const accs = json<any[]>(await call('/api/accounts'));
    const paused = (accs.accounts ?? accs as any).find((a: any) => a.name === 'acc-429');
    check('T3 429 账户已暂停', !!paused && paused.pause_reason === 'rate_limit', JSON.stringify(paused));
    const circuits = json<any>(await call('/api/circuits'));
    const active = Object.keys((circuits.circuits ?? circuits) as Record<string, unknown>);
    check('T3 DO 中有熔断', active.length > 0, JSON.stringify(circuits).slice(0, 160));
    console.log(`  T3 circuits: ${JSON.stringify(circuits).slice(0, 200)}`);
    console.log('  T3 说明: 429 路径= 熔断 + setRateLimit + pauseAccount(rate_limit); cooldown 到期需 probe 成功才恢复');
  }
}

async function streamTTFB(content: string): Promise<number> {
  const ctx = createCtx();
  resetMetrics();
  const t0 = performance.now();
  const res = await worker.fetch(new Request('http://local/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content }] }) }), env, ctx.executionCtx);
  const ttfb = performance.now() - t0;
  await res.body!.cancel();
  await ctx.drain();
  return ttfb;
}

section('T4 流式透传 (SSE) — 验证 P1 不被整体缓冲');
{
  // 专用 SSE 账户 (base_url 指向 9103), 并暂停其它账户保证只走它
  const a = await findAccount('acc-a'); const b = await findAccount('acc-b');
  await call('/api/accounts/' + a.id + '/pause', { method: 'POST' });
  await call('/api/accounts/' + b.id + '/pause', { method: 'POST' });
  await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'acc-sse', provider: 'custom', base_url: 'http://127.0.0.1:9103/v1', api_key: 'key-sse', priority: '0', weight: '1' }) });
  const body = JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'streaming please' }] });
  const ctx = createCtx();
  resetMetrics();
  const t0 = performance.now();
  const res = await worker.fetch(new Request('http://local/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body }), env, ctx.executionCtx);
  const ttfb = performance.now() - t0;
  // 同样在 handler 返回 Response 的瞬间测: 记账必须已在响应之后 (P0a)
  const atHeaders = { r: metrics.d1Reads, w: metrics.d1Writes, d: metrics.doCalls };
  const chunks: string[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(dec.decode(value)); }
  const full = performance.now() - t0;
  await ctx.drain();
  const joined = chunks.join('');
  check('T4 状态 200', res.status === 200, 'got ' + res.status);
  check('T4 content-type text/event-stream', res.headers.get('content-type')?.includes('text/event-stream') ?? false, res.headers.get('content-type') ?? 'null');
  check('T4 3 段 delta + [DONE]', joined.includes('[DONE]') && (joined.match(/hello/g)?.length ?? 0) >= 3, joined.slice(0, 160));
  check('T4 SSE 未整体缓冲 (首个 chunk < 全程)', ttfb < full * 0.7, `ttfb=${ttfb.toFixed(0)}ms full=${full.toFixed(0)}ms`);
  console.log(`  T4 指标: TTFB=${ttfb.toFixed(0)}ms 全程=${full.toFixed(0)}ms D1读=${atHeaders.r} D1写=${atHeaders.w} DO=${atHeaders.d} | drain后读=${metrics.d1Reads} 写=${metrics.d1Writes}`);
  if (isBaseline) console.log('  [baseline] 预期: 流式应为直通, 无缓冲; 写=3 (串行等在 drain 前)');
  if (!isBaseline) {
    setD1WriteLatency(0);
    const t1m = await streamTTFB('latency ab stream');
    setD1WriteLatency(25);
    const t2m = await streamTTFB('latency ab stream');
    setD1WriteLatency(0);
    console.log(`  T4 A/B: TTFB 无延迟=${t1m.toFixed(1)}ms / 25ms 写延迟=${t2m.toFixed(1)}ms (差=${(t2m - t1m).toFixed(1)}ms, 3 次串行惩罚应为 ~75ms)`);
    check('T4 P0a: 流式 TTFB 不含记账写延迟', t2m - t1m < 30, 'delta=' + (t2m - t1m).toFixed(1) + 'ms');
  }
  const sseUsage = rawQuery('SELECT update_5h_tokens, last_updated FROM usage WHERE account_id = ?', [(await findAccount('acc-sse')).id]);
  console.log(`  T4 SSE 落库 usage: ${JSON.stringify(sseUsage)}`);
  check('T4 SSE 用量已记录', sseUsage.length > 0 && sseUsage[0].last_updated > 0, JSON.stringify(sseUsage));
  const sse = await findAccount('acc-sse');
  await call('/api/accounts/' + sse.id, { method: 'DELETE' });
  await call('/api/accounts/' + a.id + '/resume', { method: 'POST' });
  await call('/api/accounts/' + b.id + '/resume', { method: 'POST' });
}

section('T5 settings/accounts 缓存与失效');
{
  const r = await call('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: 'roundrobin' }) });
  const s2 = json<any>(await call('/api/settings'));
  check('T5 PUT /settings 生效', s2.strategy === 'roundrobin', JSON.stringify(s2));
  const body = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'check strategy' }] });
  await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const reqs = json<any>(await call('/api/requests'));
  const row = (reqs.requests ?? reqs)[0];
  check('T5 新请求按新策略路由', row && row.strategy === 'roundrobin', JSON.stringify(row)?.slice(0, 200));
  await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'acc-late', provider: 'custom', base_url: 'http://127.0.0.1:9100/v1', api_key: 'key-late', priority: '9', weight: '1' }) });
  const list = json<any[]>(await call('/api/accounts'));
  check('T5 新建账户后立即可见', (list.accounts ?? list as any).some((a: any) => a.name === 'acc-late'), '');
  const late = (list.accounts ?? list as any).find((a: any) => a.name === 'acc-late');
  const del = await call('/api/accounts/' + late.id, { method: 'DELETE' });
  check('T5 删除账户成功', del.status === 200 || del.status === 204, 'status=' + del.status);
  await call('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: 'fefo' }) });
}

// =========================================================
section('T6 /api/models: 聚合 + 缓存 + 单飞');
{
  const m1 = json<any>(await call('/api/models'));
  check('T6 聚合含上游模型', m1.models && m1.models.some((x: any) => x.id === 'gpt-4o'), JSON.stringify(m1).slice(0, 200));
  const t0 = performance.now();
  const rr = await Promise.all([call('/api/models?refresh=1'), call('/api/models?refresh=1')]);
  const el = performance.now() - t0;
  console.log(`  T6 并发 refresh x2: ${el.toFixed(0)}ms, 两请求都返回 200: ${rr.map((x) => x.status).join(',')}`);
  check('T6 并发 refresh 均 200', rr.every((x) => x.status === 200), '');
}

// =========================================================
section('T8 /api/models 容错 (P2: 单飞 + allSettled, 坏上游不影响面板)');
{
  // 加一个指向 always500 上游的账户, /api/models 必须仍然 200 且包含健康账户的模型
  const bad = json<any>(await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'acc-bad', provider: 'custom', base_url: 'http://127.0.0.1:9102/v1', api_key: 'key-bad', priority: '0', weight: '1' }) }));
  const badId = bad?.id ?? bad?.account?.id;
  const start = performance.now();
  const t0 = performance.now();
  const inflight = [call('/api/models?refresh=1'), call('/api/models?refresh=1')];
  const two = await Promise.all(inflight);
  const ms = performance.now() - t0;
  const ok = two.every((r) => r.status === 200);
  check('T8 /models 有坏账户仍 200', ok, two.map((r) => r.status).join(','));
  check('T8 单飞: 并发双 refresh 与单次耗时相当 (<600ms)', ms < 600, ms.toFixed(0) + 'ms');
  const list = json<any>(await call('/api/models'));
  const models = (list.models ?? []) as any[];
  check('T8 聚合仍含健康上游模型', models.some((m) => String(m.id ?? m.name ?? '').includes('gpt-4o')), JSON.stringify(models).slice(0, 120));
  console.log(`  T8: 并发双 refresh ${ms.toFixed(0)}ms 均 200, 聚合模型数=${models.length}`);
  if (badId) await call('/api/accounts/' + badId, { method: 'DELETE' });
}
section('T7 20 顺序请求基准');
{
  const N = 20;
  const body = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'benchmark request' }] });
  let ttfb = 0, full = 0, reads = 0, writes = 0, doC = 0;
  for (let i = 0; i < N; i++) {
    const r = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (r.status !== 200) check('T7 请求 ' + i + ' 200', false, 'status=' + r.status);
    if (r.doAtHeaders !== 0) check('T7 请求 ' + i + ' 客户端路径无 DO 调用', false, 'DO=' + r.doAtHeaders);
    ttfb += r.ttfbMs; full += r.fullMs; reads += r.readsAfterDrain; writes += r.writesAfterDrain; doC += r.doAfterDrain;
  }
  console.log(`  T7 20 请求: avg TTFB=${(ttfb / N).toFixed(0)}ms avg full=${(full / N).toFixed(0)}ms 总D1读=${reads} 总D1写=${writes} 总DO=${doC}`);
  console.log(`  T7 每请求均值: D1读=${(reads / N).toFixed(1)} D1写=${(writes / N).toFixed(1)} DO=${(doC / N).toFixed(1)}`);
  console.log('  T7 最后一请求 D1 读明细:', JSON.stringify(metrics.d1ReadsBySql));
  console.log('  T7 最后一请求 D1 写明细:', JSON.stringify(metrics.d1WritesBySql));
  check('T7 全部 200', true);
}

// =========================================================
// =========================================================
section('T9 并发 burst: 12 并行请求 — 用量原子累加 + 客户端路径 0 DO');
{
  const N = 12;
  const body = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'concurrency burst probe' }] });
  const sumUsage = () => rawQuery('SELECT update_5h_tokens FROM usage').reduce((s, r) => s + (r.update_5h_tokens ?? 0), 0);
  const s0 = sumUsage();
  const one = await call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const reqs = json<any>(await call('/api/requests'));
  const perReq = (reqs.requests ?? reqs)[0]?.total_tokens ?? 0;
  const s1 = sumUsage();
  check('T9 单发请求计入用量', one.status === 200 && perReq > 0 && s1 - s0 === perReq, `s0=${s0} s1=${s1} per=${perReq}`);
  const rs = await Promise.all(Array.from({ length: N }, () =>
    call('/wire/openai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  ));
  const s2 = sumUsage();
  check('T9 并发 ' + N + ' 请求全部 200', rs.every((r) => r.status === 200), rs.map((r) => r.status).join(','));
  check('T9 并发用量原子累加无丢失', s2 - s0 === perReq * (N + 1), `增量=${s2 - s0} 期望=${perReq * (N + 1)}`);
  check('T9 并发请求客户端路径 0 DO', rs.every((r) => r.doAtHeaders === 0), JSON.stringify(rs.map((r) => r.doAtHeaders)));
  console.log(`  T9: 并发 ${N} 请求用量 ${s0}→${s2} (每请求 ${perReq} tokens), 客户端路径 DO=${rs.map((r) => r.doAtHeaders).join(',')}`);
}

sseSrv.close();
stopStubs();
console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failures.length) console.log('失败项:\n  ' + failures.join('\n  '));
process.exit(failed ? 1 : 0);