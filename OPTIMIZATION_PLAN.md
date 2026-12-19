# ClankerMux 优化目标计划

> 状态: **计划阶段, 未实施** (2026-12-19 创建)。本文档把已探明的优化点整理成可执行的目标计划,
> 供后续按优先级逐项实施; 每项含现状、目标、改动方案与验收标准。当前代码仍为 108 passed / 0 failed。

## 目标

在不改变现有 API 行为的前提下, 提升安全性、降低热路径开销与持久化成本、改善面板体验, 并清理技术债。

## 优先级总览

| 级别 | 项目 |
| --- | --- |
| P0 安全 | 1. 管理认证常量化 + 移除 query token; 2. 移除 /api/__debug_fetch |
| P1 性能 | 3. key 查表 Map 化; 4. SSE 流式缓冲上限与 decoder 复用; 5. DO 落盘写放大控制 |
| P2 一致性 | 6. 账户预算窗口 token 口径对齐 (缓存是否计入) |
| P3 体验 | 7. 面板自动刷新 |
| P4 维护 | 8. 类型收窄; 9. 本地 wrangler dev 可用性 |
| 遗留 | 10. workers.dev 500; 11. /api/health 文档对齐; 12. cftoken 吊销 |

---

## P0 安全

### 1. 管理认证: 常量化比较 + 移除 query 传参

- **现状**: `src/api/index.ts:57` 管理接口认证用 `provided !== secret` 明文比较, 非定长/时序安全;
  且 `x-admin-token` 之外还接受 `?token=` 查询参数 — 密码会进入访问日志与 Referer。
- **目标**: 认证只认请求头; 比较用定长异或 (与 `/api/admin/import` 一致)。
- **方案**:
  1. 新增共享纯函数 `timingSafeEqualStr(a, b)` (长度不等直接 false, 逐字符异或累加), 放 `src/lib/api-keys.ts` 或独立 `src/lib/util.ts`;
  2. `api.use('*')` 中间件改为只读 `x-admin-token` 头, 去掉 `c.req.query('token')`, 用 `timingSafeEqualStr` 比较;
  3. `/api/admin/import` 的既有内联比较改用同一函数 (去重);
  4. 前端 `web/src/lib/api.ts` 本就用请求头, 无需改动; README 补充说明。
- **验收**: 本地测试新增断言: 密码正确 200 / 错误 401 / 长度不同也 401; `?token=密码` 不再放行 (401);
  回归 108 项全过 + typecheck。

### 2. 移除 /api/__debug_fetch

- **现状**: `src/index.ts:27` 有一个仅本地调试用的任意 URL 出站 fetch 端点 (SSRF 面), 无环境门禁。
- **目标**: 生产环境不暴露。
- **方案**: 直接删除该路由 (推荐); 或加 `env.DEBUG_FETCH_ENABLED === 'true'` 门禁 + 仅内网可用。
- **验收**: 路由 404; 回归无影响。

---

## P1 性能

### 3. 热路径 key 查表 Map 化

- **现状**: `src/index.ts` handleWire 对每个带 `cmk-` key 的请求调 `store.listKeys()`;
  缓存命中时仍 `map` 拷贝全量数组, 再线性 `find` (O(n))。
- **目标**: 查表 O(1), 命中路径零拷贝。
- **方案**:
  1. `src/lib/cache.ts` 的 keys 缓存改为 `{ list, byKey: Map<string, ApiKey> }` 结构, 同时维护明文 key 索引;
  2. 新增 `getKeyByValueCached(load, key)` 供热路径; `StateStore.findKeyByValue(key)` 封装;
  3. handleWire 改调 `findKeyByValue`; 管理列表仍返回浅拷贝数组;
  4. `resetAllCaches()` / `clearStale()` 同步清 keys 索引。
- **验收**: 现有 T41 key 模块测试全过 (白名单/RPM/配额/禁用/清零行为不变); 新增断言: 二次请求命中缓存不再产生 DO 调用。

### 4. SSE 流式缓冲: decoder 复用 + 上限截断

- **现状**: `src/proxy/proxy.ts` 流式分支每 chunk `new TextDecoder().decode(...)`, 且 `sseBuf += ...`
  无上限拼接完整 SSE 文本 — 长推理输出下内存与 CPU 放大。
- **目标**: 每流一个 decoder 实例; 旁路统计只保留尾部有限字节。
- **方案**:
  1. TransformStream 外创建一次 `TextDecoder` (stream: true), transform 内复用;
  2. `sseBuf` 超过上限 (如 32KB) 时丢弃前段, 保留尾部 (usage 一般在末块, 尾部足够);
  3. 不改变透传语义 (chunk 原样 enqueue)。
- **验收**: T 系列 SSE 记账测试 (含 include_usage 末块统计) 全过; 长流式用例内存占用下降。

### 5. DO 落盘写放大控制

- **现状**: `src/state-store-do.ts` 每 ≥250ms 且空闲即全量 `storage.put(BLOB_KEY)`;
  blob 含 accounts/usage/requests 环 (≤300 行)/counters — 高频请求下写放大明显 (免费版行写配额 ~17k/天)。
- **目标**: 减少单行体积与写次数, 同时保住「DO 被逐出最多丢 ~5s 记账」的不变量。
- **方案** (二选一或组合):
  1. 拉长内联落盘间隔 (250ms → 1s), alarm 5s 兜底不变 — 最简;
  2. 拆分持久化: 冷数据 (requests 环/旧 hourly 桶) 单独 key, 热路径只写增量 — 改动大, 谨慎。
- **验收**: T34/T37 落盘与 seq 测试全过; 压测下 storage.put 次数显著下降且无数据丢失窗口扩大。

---

## P2 一致性

### 6. 账户预算窗口 token 口径

- **现状**: 下游 key 计费已扣除缓存读取 (`billableTokens`), 但账户 `tokens5h/tokensTotal`
  仍按含缓存的 `total` 累加 — 缓存 token 会把账户预算「虚耗」。
- **目标**: 明确口径并统一 (若产品上刻意如此, 在 README 写明)。
- **方案**: 与用户确认语义。若改为「账户窗口也按非缓存计」, 则 `recordAccounting` 传
  `tokens5h/tokensTotal = billableTokens({total, cacheRead})`; 统计展示不变。
- **验收**: T41 相关记账断言更新; 文档写明口径。

---

## P3 体验

### 7. 面板自动刷新

- **现状**: `web/src/App.tsx` 各 tab 仅挂载时 `load()` 一次, 用量/状态陈旧。
- **方案**: 概览/用量 tab 加 10~15s 轮询 (或「最后更新 + 手动刷新」按钮), 切 tab 停轮询;
  避免与 3s TTL 缓存打架。
- **验收**: 打开面板 15s 内数据自动更新; 无请求风暴。

---

## P4 维护

### 8. 类型收窄

- **现状**: 22 处 `: any`、24 处 `as any`/@ts-ignore; `maskKeys` 返回 `any[]`。
- **方案**: 分批替换为 `ApiKey`/`Account`/`RecordRow` 等真实类型; 保留注释说明。
- **验收**: typecheck 通过, 行为不变。

### 9. 本地 wrangler dev 可用性

- **现状**: `wrangler dev --local` 因 `[[migrations]] deleted_classes=[PoolState]` 报错跑不起来;
  本地回归只能走 Node harness。
- **方案**: 把 PoolState 迁移声明移出常规 wrangler.toml (独立 wtest 配置), 或提供 `--var` 开关;
  让 `npm run preview` 可用于冒烟。
- **验收**: `wrangler dev --local` 能起; 冒烟通过。

---

## 遗留问题 (非优化项, 单独跟踪)

| # | 问题 | 说明 |
| --- | --- | --- |
| 10 | workers.dev 默认域全 500 | `clankermux-cf.jfhshxsta.workers.dev` 所有路径 500 Error 1101; 自定义域正常; tail 无 event, 疑边缘层/子域名问题 |
| 11 | /api/health 401 vs README | 有密码时 /api/health 需认证, README 称公开 — 对齐文档或放行 |
| 12 | cftoken 待吊销 | 曾用于本地部署的 Cloudflare token, 建议用户吊销后换新 |

---

## 实施顺序建议

1. **第一批 (P0)**: 1 + 2 — 安全收口, 改动小收益高;
2. **第二批 (P1)**: 3 → 4 → 5 — 热路径与成本;
3. **第三批**: 6 (需先确认口径) → 7 → 8 → 9;
4. 每批完成后跑 `npm run typecheck` + `npm run test:local` (当前 108 passed / 0 failed), 提交后部署需单独确认。
