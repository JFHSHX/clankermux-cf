import worker from '../src/index';
import { StateStore as StateStoreDO } from '../src/state-store-do';
import { createEnv, createCtx, resetStateStorage, killDO, readPersistedBlob, setStateReadFailure, resetMetrics, metrics, doInstance } from './harness';
import { resetAllCaches, clearStale } from '../src/lib/cache';
import { resetDegraded } from '../src/lib/degraded';

const env = createEnv(StateStoreDO);
const call = async (p: string, init: any = { method: 'GET' }) => {
  const ctx = createCtx(); resetMetrics();
  const r = await worker.fetch(new Request('http://local' + p, init as any), env, ctx.executionCtx);
  const t = await r.text(); await ctx.drain();
  return { status: r.status, t };
};
const dump = (tag: string) => {
  const b = readPersistedBlob();
  console.log(tag, 'storage: accounts=' + (b ? b.accounts.length : 'none') + ' seq=' + (b?.seq) + ' requests=' + (b?.requests.length ?? 'n/a'));
  try { const i = doInstance('state'); console.log(tag, 'memory : accounts=' + i.blob.accounts.length + ' seq=' + i.blob.seq + ' req=' + i.blob.requests.length + ' loaded=' + i.loaded); } catch (e) { console.log(tag, 'memory : no instance'); }
};

async function main() {
  resetStateStorage(); resetAllCaches(); resetDegraded();
  const mk = (n: string, key: string, prio: number) => ({ name: n, provider: 'openai', base_url: 'http://127.0.0.1:9100/v1', api_key: key, priority: prio });
  const a1 = await call('/api/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mk('main-k1', 'k1', -5)) });
  const idK1 = JSON.parse(a1.t).id;
  const body = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }) };
  const r1 = await call('/wire/openai/v1/chat/completions', body);
  console.log('r1', r1.status, r1.t.slice(0, 60));
  dump('after r1');
  setStateReadFailure(true);
  const r2 = await call('/wire/openai/v1/chat/completions', body);
  console.log('r2 (read failure)', r2.status, r2.t.slice(0, 60));
  dump('after r2');
  killDO('state');
  const r3 = await call('/wire/openai/v1/chat/completions', body);
  console.log('r3 (killed + failure)', r3.status, r3.t.slice(0, 60));
  dump('after r3 (kill)');
  setStateReadFailure(false);
  const r4 = await call('/wire/openai/v1/chat/completions', body);
  console.log('r4 (restored)', r4.status, r4.t.slice(0, 60));
  dump('after r4');
  killDO('state');
  const r5 = await call('/wire/openai/v1/chat/completions', body);
  console.log('r5 (kill again)', r5.status, r5.t.slice(0, 60));
  dump('after r5 (kill again)');
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
