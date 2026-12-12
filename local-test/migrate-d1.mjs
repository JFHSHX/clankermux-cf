#!/usr/bin/env node
// 一次性迁移: D1 -> DO state blob (2026-12-13 「去 D1 迁 DO」)
// 用法: 见 README「D1 → DO 迁移」一节。dry-run 默认; --apply 落盘并给部署提示。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const DB_ID = process.env.D1_DATABASE_ID;
const APPLY = process.argv.includes("--apply");
const RING_MAX = 300;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "state-bootstrap.json");

function die(msg) { console.error("[migrate] " + msg); process.exit(1); }
if (!ACCOUNT_ID || !API_TOKEN || !DB_ID) die("missing env: CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / D1_DATABASE_ID");

async function d1(sql) {
  const url = "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT_ID + "/d1/database/" + DB_ID + "/query";
  let res; try { res = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer " + API_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  }); } catch (e) { die("network: " + String(e && e.message || e)); }
  const j = await res.json();
  if (!j.success) die("D1 query failed: " + JSON.stringify(j.errors));
  return j.result[0].results;
}

const num = (v, dflt) => (v === null || v === undefined ? dflt : Number(v));
const str = (v, dflt) => (v === null || v === undefined ? dflt : String(v));

// 1. accounts: 字段名一致, 仅补默认值
const accounts = (await d1("SELECT * FROM accounts")).map((r) => ({
  id: r.id, name: r.name, provider: r.provider,
  base_url: str(r.base_url), api_key: str(r.api_key), enc_key: str(r.enc_key),
  created_at: num(r.created_at), last_used: num(r.last_used, null),
  request_count: num(r.request_count), total_requests: num(r.total_requests),
  priority: num(r.priority), weight: Number(r.weight === null || r.weight === undefined ? 1 : r.weight),
  paused: num(r.paused), pause_reason: str(r.pause_reason),
  rate_limited_until: num(r.rate_limited_until, null),
  rate_limited_reason: str(r.rate_limited_reason),
  rate_limited_at: num(r.rate_limited_at, null),
  consecutive_rate_limits: num(r.consecutive_rate_limits),
  session_start: num(r.session_start, null),
  session_request_count: num(r.session_request_count),
  auto_fallback: num(r.auto_fallback, 1), max_concurrent: num(r.max_concurrent),
  model_mappings: str(r.model_mappings), custom_headers: str(r.custom_headers),
  notes: str(r.notes), disabled: num(r.disabled),
}));

// 2. settings -> 键值表
const settings = {};
for (const r of await d1("SELECT key, value FROM settings")) settings[r.key] = String(r.value);

// 3. usage -> UsageWindow (window_5h_start -> window5hStart 等)
const usage = {};
for (const r of await d1("SELECT * FROM usage")) {
  usage[r.account_id] = {
    accountId: r.account_id,
    window5hStart: num(r.window_5h_start, null),
    update5hTokens: num(r.update_5h_tokens),
    windowWeeklyStart: num(r.window_weekly_start, null),
    updateWeeklyTokens: num(r.update_weekly_tokens),
    lastUpdated: num(r.last_updated, null),
  };
}

// 4. requests: 只带最近 300 条 (DO 环形上限), 时间倒序取
const reqs = (await d1("SELECT * FROM requests ORDER BY timestamp DESC LIMIT " + RING_MAX))
  .map((r) => ({
    id: String(r.id), timestamp: num(r.timestamp),
    method: String(r.method === null || r.method === undefined ? "" : r.method),
    path: String(r.path === null || r.path === undefined ? "" : r.path),
    account_id: str(r.account_id), provider: str(r.provider),
    requested_model: str(r.requested_model), actual_model: str(r.actual_model),
    status_code: num(r.status_code), success: num(r.success),
    error_message: str(r.error_message), response_time_ms: num(r.response_time_ms),
    failover_attempts: num(r.failover_attempts),
    prompt_tokens: num(r.prompt_tokens), completion_tokens: num(r.completion_tokens),
    cache_read_tokens: num(r.cache_read_tokens), cache_creation_tokens: num(r.cache_creation_tokens),
    total_tokens: num(r.total_tokens), api_key_id: str(r.api_key_id),
    strategy: str(r.strategy), decision: str(r.decision), affinity_key: str(r.affinity_key),
  }))
  .sort((a, b) => a.timestamp - b.timestamp);

// 5. counters: 只从迁移的 requests 段重建 (历史全量不回填)
const counters = {
  requestsTotal: reqs.length, requestsSuccess: 0, requestsFailed: 0,
  tokensTotal: 0, hourly: {}, perAccount: {},
};
for (const r of reqs) {
  if (r.success) counters.requestsSuccess++; else counters.requestsFailed++;
  counters.tokensTotal += r.total_tokens;
  const h = String(Math.floor(r.timestamp / 3600_000));
  const b = counters.hourly[h] || { requests: 0, ok: 0, tokens: 0, ms: 0 };
  b.requests++; if (r.success) b.ok++; b.tokens += r.total_tokens; b.ms += r.response_time_ms;
  counters.hourly[h] = b;
  if (r.account_id) {
    const pa = counters.perAccount[r.account_id] || { requests: 0, tokens: 0 };
    pa.requests++; pa.tokens += r.total_tokens;
    counters.perAccount[r.account_id] = pa;
  }
}

const blob = { version: 1, seq: 1, accounts, settings, usage, requests: reqs, counters };
const json = JSON.stringify(blob);

console.log("[migrate] accounts=" + accounts.length + " settings=" + Object.keys(settings).length +
  " usage=" + Object.keys(usage).length + " requests=" + reqs.length);
console.log("[migrate] blob size: " + json.length + " chars");
if (json.length > 5120) console.warn("[migrate] WARN: over 5KB Worker secret limit; trim requests");

if (APPLY) {
  fs.writeFileSync(OUT, json);
  console.log("[migrate] wrote " + OUT);
  console.log("[migrate] next steps (已上线 worker 用一次性导入端点):");
  console.log("  TOKEN=$(openssl rand -hex 24)");
  console.log("  printf %s "$TOKEN" | CLOUDFLARE_API_TOKEN=... npx wrangler secret put STATE_IMPORT_TOKEN");
  console.log("  npm run deploy");
  console.log("  curl -X POST https://<domain>/api/admin/import -H 'content-type: application/json' -H "x-import-token: $TOKEN" --data @" + path.relative(process.cwd(), OUT));
  console.log("  CLOUDFLARE_API_TOKEN=... npx wrangler secret delete STATE_IMPORT_TOKEN   # delete right after import");
} else {
  console.log("[migrate] dry-run; pass --apply to write the file");
}
