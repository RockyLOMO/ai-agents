// test_go_free.mjs — OpenCode Go 免费模型发现、评分、go-free 直调、点名锁定、嵌套兜底与管理接口回归（A-01～A-30）。
// 全部本地假上游 + 假时钟 + 假 key；通过 RELAY_TEST_FROM 可指向历史快照（如 2026-12-17g）跑基线复现。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ADMIN_AUTH, adminConfig, call, fakeClock, freePort, health, readBody,
  serve, sid, startProxy, tally, tempRoot, writer, waitUntil, isProbe, answerProbe,
  FRESH, LOOP_OPEN, LOOP_DONE, IMAGE, TOOL_USE, TOOL_RESULT, SSE_DONE,
} from './lib/relay-test-kit.mjs';
import { BUILD_DIR, ENTRY, copyBuild } from './lib/relay-build.mjs';
import { runGoChatCandidates } from './lib/go-chat-candidates.mjs';
import { testFreeChat } from './lib/go-free-chat-tests.mjs';

function makeSandbox(name, { from = BUILD_DIR, entryName = 'proxy.mjs', patch } = {}) {
  const dir = tempRoot(name), write = writer(dir), script = copyBuild(dir, { from, entryName, patch });
  return { dir, write, script, rm: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FROM = process.env.RELAY_TEST_FROM ? path.resolve(process.env.RELAY_TEST_FROM) : BUILD_DIR;
const IS_CORE_UNIT = !process.env.RELAY_TEST_FROM;
const { ok, eq, n: _unused } = (() => { const t = tally(); return t; })();
const t = tally();

const GO_A = 'alpha-free', GO_B = 'bravo-free', GO_C = 'charlie-free', GO_D = 'delta-free';
const GLM = 'glm-5.4', KIMI = 'kimi-k3', FLASH = 'deepseek-v4.1-flash';

function makeCatalogItem(id, {
  type = 'chat',
  inPrice = 0,
  outPrice = 0,
  cacheReadPrice = 0,
  monthlyUsage = null,
  training = false,
  zdr = true,
  limitedRegions = false,
  context = 4194304,
  output = 131072,
  input = 4000000,
  vision = true,
  toolCall = true,
  structured = true,
  reasoning = true,
  countTokens = true,
  mcp = true,
  toolChoices = ['auto', 'none'],
  expiresAt = null,
  nativeOnly = false,
} = {}) {
  const item = {
    id,
    type,
    cost: { text: { input: { price: inPrice }, output: { price: outPrice } }, cache: { read: cacheReadPrice, write: 0 } },
    limit: { context, output, ...(input ? { input } : {}) },
    capabilities: {
      vision,
      tool_call: toolCall,
      structured_output: structured,
      reasoning: { supported: reasoning },
      count_tokens: countTokens,
      mcp_tool_use_history: mcp,
      tool_choice: toolChoices,
    },
    go: { monthly_usage: monthlyUsage, training, zdr, limited_regions: limitedRegions },
  };
  if (expiresAt) item.expires_at = expiresAt;
  if (nativeOnly) item.go.native_only = true;
  return item;
}

function makeProbeSse({ value = 5, name = 'report_sum', stopReason = 'tool_use', split = false, omitStop = false, textOnly = false, extraTool = false } = {}) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  if (textOnly) {
    return ev('message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } })
      + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '5' } })
      + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
      + (omitStop ? '' : ev('message_stop', { type: 'message_stop' }));
  }
  const arg = JSON.stringify({ value });
  let s = ev('message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } });
  s += ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name, input: {} } });
  if (split) {
    const mid = Math.ceil(arg.length / 2);
    s += ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: arg.slice(0, mid) } });
    s += ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: arg.slice(mid) } });
  } else {
    s += ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: arg } });
  }
  s += ev('content_block_stop', { type: 'content_block_stop', index: 0 });
  if (extraTool) {
    s += ev('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu2', name, input: { value } } });
    s += ev('content_block_stop', { type: 'content_block_stop', index: 1 });
  }
  s += ev('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } });
  if (!omitStop) s += ev('message_stop', { type: 'message_stop' });
  return s;
}

const isProbeReq = json => !!(json && Array.isArray(json.tools) && json.tools.some(x => x?.name === 'report_sum'));

function patchToMock(mockBase) {
  return (text, rel) => {
    if (rel === ENTRY) {
      let s = text;
      s = s.replace("d.url.origin === 'https://opencode.ai'", 'd.url.origin === ' + JSON.stringify(mockBase));
      s = s.replace("'https://opencode.ai/inference/go/v1/usage'", JSON.stringify(mockBase + '/inference/go/v1/usage'));
      return s;
    }
    if (rel === 'core/go-free-pool.mjs') {
      return text.replace("export const TRUSTED_GO_ORIGIN = 'https://opencode.ai';", `export const TRUSTED_GO_ORIGIN = ${JSON.stringify(mockBase)};`)
        .replace('probeSpacingMs = PROBE_SPACING_MS', 'probeSpacingMs = 0');
    }
    return text;
  };
}

// ---------- 纯单测（仅对新版本运行，覆盖 §3/§4/§5 核心合同） ----------
if (IS_CORE_UNIT) {
  console.log('=== U 单元测试：配置 / 分类 / 规范化 / 探针 SSE / 评分 / 失败分类 ===');
  const CS = await import('file://' + path.join(BUILD_DIR, 'core', 'config-store.mjs').replace(/\\/g, '/'));
  const GF = await import('file://' + path.join(BUILD_DIR, 'core', 'go-free-pool.mjs').replace(/\\/g, '/'));
  const PA = await import('file://' + path.join(BUILD_DIR, 'core', 'provider-adapter.mjs').replace(/\\/g, '/'));

  // A-03 配置校验负例
  t.eq(CS.validateGoFreeConfig(undefined).enabled, false, 'U1 缺省 go_free 为关闭');
  assert.throws(() => CS.validateGoFreeConfig({ enabled: 'yes' }), /go_free\.enabled/);
  assert.throws(() => CS.validateGoFreeConfig({ probe_top: 0 }), /go_free\.probe_top/);
  assert.throws(() => CS.validateGoFreeConfig({ refresh_minutes: 10 }), /go_free\.refresh_minutes/);
  assert.throws(() => CS.validateGoFreeConfig({ unknown_key: 1 }), /go_free\.unknown_key/);
  assert.throws(() => CS.validateGoFreeConfig({ deny: ['a', 'A'] }), /go_free\.deny/);
  assert.throws(() => CS.validateGoFreeConfig({ subscription_fallback: 'glm-5.4' }), /go_free\.subscription_fallback/);
  t.eq(CS.validateConfig({ fallbacks: { 'go-free': ['MiniMax-M3.1-Flash'] } }).fallbacks['go-free'][0], 'MiniMax-M3.1-Flash', '24h 允许 go-free 作为 fallbacks 起点');
  assert.throws(() => CS.validateConfig({ fallbacks: { 'go-free-chat': ['MiniMax-M3.1-Flash'] } }), /go-free-chat/);
  assert.throws(() => CS.validateConfig({ night_model: 'go-free' }), /night_model/);
  assert.throws(() => CS.validateConfig({ fallback_force: ['go-free'] }), /fallback_force/);
  assert.throws(() => CS.validateConfig({ fallbacks: { 'glm-5.4': ['opencode_go/go-free'] } }), /go-free/);
  t.ok(CS.validateConfig({ fallbacks: { 'glm-5.4': ['go-free', 'kimi-k3'] } }).fallbacks['glm-5.4'][0] === 'go-free', 'U2 允许 fallbacks 目标包含精确 go-free');

  // A-02 名称分类
  const cls = (raw, extra = {}) => GF.classifyGoRequest(raw, { pinnedIds: new Set(['beam-contributor']), knownFreeIds: new Set(['legacy-free']), staticKnown: id => id === GLM || id === KIMI, isGoStatic: id => id === FLASH, ...extra });
  t.eq(cls('go-free').kind, 'pool', 'U3 go-free 进 pool');
  t.eq(cls('GO-FREE[1m]').kind, 'pool', 'U3b GO-FREE[1m] 归一进 pool');
  t.eq(cls('go-free-extra').kind, 'normal', 'U3c go-free-extra 不进池');
  t.eq(cls('free').kind, 'normal', 'U3d free 不是别名');
  t.eq(cls('free-go').kind, 'normal', 'U3e free-go 不是别名');
  t.eq(cls('opencode_go/go-free').status, 400, 'U3f 带前缀 go-free 400');
  t.eq(cls('opencode-go/go-free').status, 400, 'U3g opencode-go/go-free 400');
  t.eq(cls('opencode_go/subq-savant-1.4-free'), { kind: 'pinned', pinnedId: 'subq-savant-1.4-free', requested: 'subq-savant-1.4-free', requestedRaw: 'subq-savant-1.4-free', hasPrefix: true }, 'U3h 前缀剥离保留真实 ID');
  t.eq(cls('beam-contributor').kind, 'pinned', 'U3i 无后缀 pinned_ids 进 pinned');
  t.eq(cls('opencode_go/deepseek-v4.1-flash').kind, 'normal', 'U3j 普通 Go 静态 ID 保持 normal');
  t.eq(cls('opencode_go/not-exists-model').status, 404, 'U3k 未知带前缀模型 404');

  // A-04 目录规范化
  const now = Date.parse('2026-12-19T12:00:00Z');
  t.ok(GF.normalizeModel(makeCatalogItem('subq-savant-1.4-free', { training: false }), { now }).ok, 'U4 subq 合法');
  t.ok(GF.normalizeModel(makeCatalogItem('iceman-contributor-free', { training: true }), { now, allowTraining: true }).ok, 'U4b iceman 训练开启允许');
  t.eq(GF.normalizeModel(makeCatalogItem('iceman-contributor-free', { training: true }), { now, allowTraining: false }).reason, 'training-disallowed', 'U4c 训练关闭排除');
  t.ok(GF.normalizeModel(makeCatalogItem('beam-contributor', { training: true, limitedRegions: true }), { now, allowTraining: true }).ok, 'U4d beam 官方免费允许核对地区');
  t.eq(GF.normalizeModel(makeCatalogItem('glm-5.3-flash', { inPrice: 0.1, outPrice: 0.2 }), { now }).reason, 'paid', 'U4e 付费模型拒绝');
  t.eq(GF.normalizeModel(makeCatalogItem('fake-free', { inPrice: 0.01, outPrice: 0 }), { now }).reason, 'paid', 'U4f 仅名字带 free 但有正价拒绝');
  t.eq(GF.normalizeModel(makeCatalogItem('inf-free', { monthlyUsage: '∞' }), { now }).reason, 'infinity-unverified', 'U4g ∞ 标记待核查');
  t.eq(GF.normalizeModel(makeCatalogItem('embed-free', { type: 'embedding' }), { now }).reason, 'non-chat', 'U4h 非 chat 排除');
  t.eq(GF.normalizeModel({ id: 'no-price-free', type: 'chat', limit: { context: 1000, output: 100 }, go: { monthly_usage: null } }, { now }).reason, 'price-missing', 'U4i 缺价格拒绝');
  t.eq(GF.normalizeModel(makeCatalogItem('cache-paid-free', { cacheReadPrice: 0.01 }), { now }).reason, 'paid', 'U4j 缓存收费拒绝');

  // 19d-C-03 金额叶子不能当容器处理，显式否定优先于后缀、官方表和评分。
  for (const [label, branch] of [
    ['empty', {}], ['empty-array', []], ['metadata-only', { threshold: 100 }],
    ['empty-tiers', { tiers: [] }], ['blank-tier', { tiers: [{ threshold: 5 }] }],
    ['unknown', { read: { other: 0 } }], ['deep', { read: { cache: { read: { cache: { read: 0 } } } } }],
    ...[null, -1, false, '0', {}, [], [0], { price: 0 }, Infinity].map((price, i) => ['leaf-' + i, { read: { price } }]),
  ]) {
    const item = makeCatalogItem(GO_A);
    item.cost.text.input.cache = branch;
    const nm = GF.normalizeModel(item, { now });
    t.eq([nm.ok, nm.reason], [false, 'unverified-price'], '19d-C-03 非法价格 ' + label);
  }
  {
    const item = makeCatalogItem(GO_A);
    item.cost.text.input.cache = { read: 0, write: { price: 0 } };
    item.cost.tiers = [{ threshold: 50000, input: { price: 0 }, output: { price: 0 } }];
    t.ok(GF.normalizeModel(item, { now }).ok, '19d-C-03 合法缓存简写、阶梯零价、缺可选 free');
    for (const [id, flag, reason, protectedId] of [
      ['beam-contributor', false, 'explicit-not-free', true], [GO_A, false, 'explicit-not-free', true],
      [GO_A, 'false', 'unverified-free', true], ['demo-plain', false, 'explicit-not-free', false],
      ['demo-plain', 'true', 'unverified-free', false],
    ]) {
      item.id = id;
      item.go.free = flag;
      const nm = GF.normalizeModel(item, { now });
      t.eq([nm.ok, nm.reason, nm.protectedIdentity], [false, reason, protectedId], '19d-C-03 标记 ' + id + ' ' + JSON.stringify(flag));
    }
    item.go.free = true;
    for (const id of ['opencode_go/opencode-go/demo', 'opencode_go/go-free', 'bad/id']) {
      const nm = GF.normalizeModel({ ...item, id }, { now });
      t.eq([nm.ok, !!nm.protectedIdentity], [false, false], '19d-C-02 无效 ID 或保留字不加入历史 ' + id);
    }
  }

  // A-09 探针 SSE 解析
  const parseSse = (txt) => { const p = GF.createProbeStreamParser(1000, () => 1250); p.push(Buffer.from(txt)); return p.finish(); };
  t.eq(parseSse(makeProbeSse({ value: 5, split: true })).ok, true, 'U5 分片合法 SSE 通过');
  t.eq(parseSse(makeProbeSse({ textOnly: true })).reason, 'wrong-stop-reason', 'U5b 纯文本 200 失败');
  t.eq(parseSse(makeProbeSse({ value: 6 })).reason, 'wrong-tool-value', 'U5c 错误参数失败');
  t.eq(parseSse(makeProbeSse({ name: 'other' })).reason, 'wrong-tool-name', 'U5d 错误工具名失败');
  t.eq(parseSse(makeProbeSse({ extraTool: true })).reason, 'wrong-tool-count', 'U5e 重复工具失败');
  t.eq(parseSse(makeProbeSse({ omitStop: true })).reason, 'missing-message-stop', 'U5f 缺 message_stop 失败');

  for (const allowance of [0, 1]) {
    const bill = JSON.stringify({ type: 'message_delta', usage: { cost: 0, opencode: { list_cost: 0, allowance } } });
    t.eq(parseSse('event: message_delta\ndata: ' + bill + '\n\n' + makeProbeSse({ value: 5 })).ok, allowance === 0, '19d-A32 探针核对实际用量 ' + allowance);
  }

  // A-10 §4.2 算例精确复算
  const sampleRec = (id, tier, ctx) => ({ id, wireId: id, probeOk: true, probeExpiresAt: now + 3600e3, caps: { context_window: ctx, structured_output: true, reasoning_supported: true } });
  const eightOk = { samples: Array.from({ length: 8 }, (_, i) => ({ at: now - i * 1000, ok: true, ttftMs: 1000 })) };
  const sA = GF.scoreCandidate(sampleRec(GO_A, 90, 4194304), eightOk, { tiers: { [GO_A]: 90, [GO_B]: 80, [GO_C]: 70 } }, null, now);
  const sB = GF.scoreCandidate(sampleRec(GO_B, 80, 4194304), eightOk, { tiers: { [GO_A]: 90, [GO_B]: 80, [GO_C]: 70 } }, null, now);
  const sC = GF.scoreCandidate(sampleRec(GO_C, 70, 4194304), eightOk, { tiers: { [GO_A]: 90, [GO_B]: 80, [GO_C]: 70 } }, null, now);
  t.eq([sA.display, sB.display, sC.display], ['94.80', '90.80', '86.80'], 'U6 §4.2 算例 A/B/C = 94.80 / 90.80 / 86.80');
  const sUnrated = GF.scoreCandidate(sampleRec('unrated-free', 50, 32768), { samples: [] }, { tiers: {} }, [{ id: 'unrated-free', benchmark: 'SWE-bench Verified', date: '2025-01-01', score: 99 }], now);
  t.eq([sUnrated.tier, sUnrated.tierSource, sUnrated.C], [50, 'unrated', 0], 'U6b 过期榜单回落中性 50');

  // 失败分类
  t.eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: '{"error":{"message":"model rate limit"}}', now }).kind, 'model-rate-limit', 'U7 模型级 429');
  t.eq(PA.classifyGoFailure({ status: 429, body: '{"error":{"message":"monthly account quota exceeded"}}', now }).stopChain, true, 'U7b 账号级 429 停链');
  t.eq(PA.classifyGoFailure({ status: 429, body: 'too many requests', now }).stopChain, true, 'U7c 未识别 429 停链');
  t.eq(PA.classifyGoFailure({ status: 403, headers: { 'x-ratelimit-scope': 'model' }, body: 'region not available', now }).kind, 'model-forbidden', 'U7d 模型级地区 403');
  t.eq(PA.classifyGoFailure({ status: 403, body: 'forbidden', now }).stopChain, true, 'U7e 不明 403 停链');
  t.eq(PA.classifyGoFailure({ status: 404, body: 'model not found', now }).kind, 'model-retired', 'U7f 404 退役');
  t.eq(PA.classifyGoFailure({ status: 503, body: 'overloaded', now, consecFails: 0 }).coolMs, 15000, 'U7g 503 初始冷却 15s');
  t.eq(PA.classifyGoFailure({ status: 503, body: 'overloaded', now, consecFails: 10 }).coolMs, 300000, 'U7h 503 冷却封顶 300s');
  t.eq(PA.classifyGoFailure({ status: 400, body: 'bad request', now }).healthSample, false, 'U7i 400 不计模型健康');
}

// ---------- 端到端 Mock 场景 ----------
const mockState = {
  catalog: [],
  catalogStatus: 200,
  catalogDelayMs: 0,
  catalogByAuth: null, // 可选：按 Authorization 自定义每个 key 的目录回法 { auth: { status, data } }
  usage: { stale: false, remaining: 50, limited: false },
  goBehavior: {}, // model -> (info, res, req) => { status, headers, body, sse } | null（null = 自己写应答/挂起/断开）
  mainBehavior: {}, // model -> (info, res, req) => { status, headers, body, sse } | null
  bizHits: [],
  probeHits: [],
  catalogHits: [],
};

function resetMock() {
  mockState.catalog = [
    makeCatalogItem(GO_A, { training: true }),
    makeCatalogItem(GO_B, { training: false }),
    makeCatalogItem(GO_C, { training: true }),
    makeCatalogItem(GO_D, { training: true }),
  ];
  mockState.catalogStatus = 200;
  mockState.catalogDelayMs = 0;
  mockState.catalogByAuth = null;
  mockState.usage = { stale: false, remaining: 50, limited: false };
  mockState.goBehavior = {};
  mockState.mainBehavior = {};
  mockState.bizHits = [];
  mockState.probeHits = [];
  mockState.catalogHits = [];
}

const mock = await serve(async (req, res) => {
  if (isProbe(req)) return answerProbe(res);
  if (req.method === 'GET' && req.url === '/inference/go/v1/models') {
    mockState.catalogHits.push({ auth: req.headers.authorization, url: req.url, at: Date.now() });
    const auth = String(req.headers.authorization || '');
    const per = mockState.catalogByAuth && mockState.catalogByAuth[auth];
    if (mockState.catalogDelayMs) await delay(mockState.catalogDelayMs);
    const cat = per && per.data !== undefined ? per.data : mockState.catalog;
    const st = per && per.status ? per.status : mockState.catalogStatus;
    res.writeHead(st, { 'content-type': 'application/json' });
    if (typeof cat === 'string') return res.end(cat);
    return res.end(JSON.stringify({ object: 'list', data: cat }));
  }
  if (req.method === 'GET' && req.url === '/inference/go/v1/usage') {
    const pct = 100 - mockState.usage.remaining;
    const meter = { percent: pct, resetsAt: new Date(Date.now() + 3600e3).toISOString(), status: mockState.usage.limited ? 'rate-limited' : 'ok' };
    res.writeHead(mockState.usage.stale ? 500 : 200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ usage: { rolling: meter, weekly: meter, monthly: meter } }));
  }
  const b = await readBody(req).catch(() => ({ json: null }));
  const isGo = req.url.startsWith('/inference/go/anthropic/');
  const model = b.json?.model || '';
  if (isGo && isProbeReq(b.json)) {
    mockState.probeHits.push({ model, auth: req.headers.authorization, at: Date.now() });
    const fn = mockState.goBehavior['probe:' + model];
    const sse = fn ? fn() : makeProbeSse({ value: 5, split: true });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(sse);
  }
  const hit = { site: isGo ? 'opencode' : 'new-api', model, url: req.url, auth: req.headers.authorization, at: Date.now(), body: b.json };
  mockState.bizHits.push(hit);
  const table = isGo ? mockState.goBehavior : mockState.mainBehavior;
  const handler = table[model] || table['*'];
  if (handler) {
    const r = await handler(hit, res, req);
    if (r === null) return;
    if (r?.rawSseAbort) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n`);
      await delay(20);
      res.destroy();
      return;
    }
    res.writeHead(r.status || 200, { 'content-type': r.sse ? 'text/event-stream' : 'application/json', ...(r.headers || {}) });
    return res.end(r.sse || (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? { id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model, usage: { input_tokens: 10, output_tokens: 5 } })));
  }
  if (b.json?.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(SSE_DONE({ input: 10, output: 5, text: 'from ' + model }));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from ' + model }], model, usage: { input_tokens: 10, output_tokens: 5 } }));
});

const sb = makeSandbox('go-free', { from: FROM, patch: patchToMock(mock.url) });
const clock = fakeClock(sb.write);
clock.set('12:00:00', 19); // 周六中午，避开高峰和夜间
const port = await freePort();
const relay = 'http://127.0.0.1:' + port;
const mainKeysFile = sb.write('keys.json', { group_weights: { a: 1 }, keys: [{ key: 'main-1111', group: 'a' }], allow: ['client'] });
const goKeysFile = sb.write('go-keys.json', { keys: [{ key: 'oc_go_key_1111', group: 'a', weight: 1, account: 'ws1' }] });
const persistFile = path.join(sb.dir, 'state.json');

const baseCfg = {
  host: '127.0.0.1',
  port,
  upstream: mock.url,
  max_concurrent: 0,
  retry_waits_ms: [],
  night_opencode_enabled: false,
  claude_session_routing: false,
  key_pool_file: mainKeysFile,
  persist_file: persistFile,
  model_upstreams: {
    opencode: {
      base_url: mock.url + '/inference/go/anthropic',
      models: [FLASH],
      key_pool_file: goKeysFile,
    },
  },
  fallback_error_pattern: '1308|2056|Token Plan|使用上限|公平使用',
  fallbacks: { [GLM]: ['go-free', KIMI], [KIMI]: [GLM] },
  go_free: {
    enabled: true,
    allow_training: true,
    refresh_minutes: 360,
    probe_top: 4,
    probe_daily_limit: 24,
    tiers: { [GO_A]: 90, [GO_B]: 80, [GO_C]: 70, [GO_D]: 60 },
    deny: [],
    pinned_ids: ['beam-contributor'],
    subscription_fallback: null,
  },
  ...adminConfig(),
};
const GO_FREE = 'go-free';
baseCfg.fallbacks = { [GLM]: ['go-free', KIMI], [KIMI]: [GLM] };

async function boot(cfgOver = {}) {
  const c = { ...baseCfg, ...cfgOver };
  sb.write('relay-proxy.config.json', c);
  return startProxy(sb.script, relay, { args: clock.args });
}
const bizSeq = () => mockState.bizHits.map(h => `${h.site}:${h.model}`);

async function waitReady(minEligible = 3) {
  const okReady = await waitUntil(async () => {
    const h = await health(relay);
    return h.routing?.goFree?.eligibleCount >= minEligible;
  }, { timeoutMs: 8000 });
  assert.ok(okReady, 'go-free pool should become ready');
}

try {
  // ===== A-01: 关闭功能时 go-free 和点名返回 503，普通 GLM 走原路径 =====
  console.log('=== A-01 关闭功能 ===');
  resetMock();
  let proc = await boot({ go_free: { ...baseCfg.go_free, enabled: false } });
  try {
    const rFree = await call(relay, { model: 'go-free', max_tokens: 128, messages: FRESH });
    const rPin = await call(relay, { model: GO_B, max_tokens: 128, messages: FRESH });
    const rGlm = await call(relay, { model: GLM, max_tokens: 128, messages: FRESH });
    t.eq([rFree.status, rPin.status, rGlm.status, mockState.catalogHits.length, mockState.probeHits.length, bizSeq()],
      [503, 503, 200, 0, 0, ['new-api:glm-5.4']], 'A-01 关闭时 go-free/点名 503 且后台 0 次，GLM 走主站');
  } finally { await proc.stop(); }

  // ===== A-02, A-13, A-14, A-15, A-17, A-18, A-20, A-22, A-23, A-24, A-25, A-26, A-27, A-28, A-29, A-30 =====
  console.log('=== A-02/13/14/15/17/18/20/22/23/25~30 端到端 ===');
  resetMock();
  proc = await boot();
  try {
    await waitReady(4);
    const h0 = await health(relay);
    t.eq([h0.routing.goFree.state, h0.routing.goFree.leader, h0.routing.goFree.eligibleCount], ['ready', GO_A, 4], 'A-10/11 四个免费候选就绪且首选 alpha-free');

    // A-13: A 429 -> B 503 -> C 200
    mockState.bizHits = [];
    mockState.goBehavior = {
      [GO_A]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } }),
      [GO_B]: () => ({ status: 503, body: { error: { message: 'model busy' } } }),
    };
    const r13 = await call(relay, { model: 'go-free', max_tokens: 128, messages: FRESH });
    t.eq([r13.status, bizSeq()], [200, [`opencode:${GO_A}`, `opencode:${GO_B}`, `opencode:${GO_C}`]], 'A-13 go-free 顺序 A→B→C');

    // A-14: 点名 B 失败绝不切其他模型（先等健康重置或用新模型名）
    mockState.bizHits = [];
    const r14 = await call(relay, { model: 'opencode_go/' + GO_B, max_tokens: 128, messages: FRESH });
    t.eq([r14.status, mockState.bizHits.length], [429, 0], 'A-14 点名冷却中的 B 直接回 429，不切 A/C/D');

    // 重置健康状态 via restart? 直接测未冷却的 D 点名失败
    mockState.bizHits = [];
    mockState.goBehavior = {
      [GO_D]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '30' }, body: { error: { message: 'model rate limit' } } }),
    };
    const r14b = await call(relay, { model: 'opencode-go/' + GO_D, max_tokens: 128, messages: FRESH });
    t.eq([r14b.status, bizSeq()], [429, [`opencode:${GO_D}`]], 'A-14b 点名 D 只发一次 D 并透传 429');

    // A-02 相似名/前缀别名
    mockState.bizHits = [];
    const rBadPrefix = await call(relay, { model: 'opencode_go/go-free', max_tokens: 128, messages: FRESH });
    t.eq([rBadPrefix.status, mockState.bizHits.length], [400, 0], 'A-02 opencode_go/go-free 400');

    // A-17 count_tokens
    mockState.bizHits = [];
    const rCnt = await call(relay, { model: 'go-free', messages: FRESH }, { count: true });
    t.eq([rCnt.status, mockState.bizHits.length, mockState.bizHits[0]?.site], [200, 1, 'opencode'], 'A-17 count_tokens 仅发一次');

    // A-23 管理刷新接口
    const refBad = await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'text/plain' }, body: '{}' });
    t.eq(refBad.status, 415, 'A-23a 非 JSON 415');
    const refBodyBad = await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: '{"x":1}' });
    t.eq(refBodyBad.status, 400, 'A-23b 非空对象 400');
    const refOk = await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: '{}' });
    t.eq(refOk.status, 202, 'A-23c 手动刷新 202');
    const refSoon = await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: '{}' });
    t.ok(refSoon.status === 202 || refSoon.status === 429, 'A-23d 立即重复刷新合并(202)或冷却(429)');

    // ===== A-25 / A-26 嵌套兜底：方案 B [go-free, kimi-k3] =====
    // 推进假时钟越过 A/B/C/D 的冷却
    clock.set('12:05:00', 19);
    mockState.bizHits = [];
    mockState.mainBehavior = {};
    mockState.goBehavior = {};
    const r25ok = await call(relay, { model: GLM, max_tokens: 128, messages: FRESH }, { session: sid() });
    t.eq([r25ok.status, bizSeq()], [200, ['new-api:glm-5.4']], 'A-25 GLM 200 时不进入免费池');

    mockState.bizHits = [];
    mockState.mainBehavior = { [GLM]: () => ({ status: 400, body: { error: { message: 'bad param' } } }) };
    const r25bad = await call(relay, { model: GLM, max_tokens: 128, messages: FRESH }, { session: sid() });
    t.eq([r25bad.status, bizSeq()], [400, ['new-api:glm-5.4']], 'A-25b GLM 400 不进入免费池');

    mockState.bizHits = [];
    mockState.mainBehavior = { [GLM]: () => ({ status: 429, body: '[1308] quota exhausted' }) };
    mockState.goBehavior = {
      [GO_A]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
    };
    const sNest = sid();
    const r26b = await call(relay, { model: GLM, max_tokens: 128, messages: FRESH }, { session: sNest });
    t.eq([r26b.status, bizSeq()], [200, ['new-api:glm-5.4', `opencode:${GO_A}`, `opencode:${GO_B}`]], 'A-26 GLM 耗尽 → A 429 → B 200');

    // A-26 全部免费模型限流 → 回到外层 Kimi
    clock.set('12:06:00', 19);
    mockState.bizHits = [];
    mockState.goBehavior = {
      [GO_A]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_B]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_C]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_D]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
    };
    const r26all = await call(relay, { model: GLM, max_tokens: 128, messages: FRESH }, { session: sid() });
    t.eq([r26all.status, bizSeq()], [200, ['new-api:glm-5.4', `opencode:${GO_A}`, `opencode:${GO_B}`, `opencode:${GO_C}`, `opencode:${GO_D}`, 'new-api:kimi-k3']], 'A-26b GLM→A→B→C→D→Kimi');

    // A-26 SSE 开始后断流不重放
    clock.set('12:07:00', 19);
    mockState.bizHits = [];
    mockState.goBehavior = { [GO_A]: () => ({ rawSseAbort: true }) };
    const r26sse = await call(relay, { model: GLM, max_tokens: 128, stream: true, messages: FRESH }, { session: sid() }).catch(() => ({ status: 0 }));
    t.eq(bizSeq(), ['new-api:glm-5.4', `opencode:${GO_A}`], 'A-26c SSE 断流不重放');

    // A-30 recent?json=1 含 routing.goFree.candidates 与 routePath
    const jRes = await fetch(relay + '/__relay_proxy_recent?json=1', { headers: { authorization: ADMIN_AUTH } }).then(r => r.json());
    t.ok(Array.isArray(jRes.routing?.goFree?.candidates) && jRes.routing.goFree.candidates.length >= 4, 'A-30 recent?json=1 含 candidates');
  } finally { await proc.stop(); }

  // ===== A-22: 套餐末级配置但 B-02 未验证时拒发 balance-unverified =====
  console.log('=== A-22 套餐末级 B-02 门禁 ===');
  resetMock();
  clock.set('13:00:00', 19);
  proc = await boot({ go_free: { ...baseCfg.go_free, subscription_fallback: FLASH } });
  try {
    await waitReady(4);
    mockState.bizHits = [];
    mockState.goBehavior = {
      [GO_A]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_B]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_C]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
      [GO_D]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } }),
    };
    const rSub = await call(relay, { model: 'go-free', max_tokens: 128, messages: FRESH });
    t.ok(!bizSeq().includes(`opencode:${FLASH}`), 'A-22 B-02 未核验前绝不触发套餐末级');
  } finally { await proc.stop(); }

  // ===== A-05/06/07/08/12/15/16/18/19/20/21/24/27/28/29 专项覆盖 =====
  console.log('=== A-05/06 开关热更新、大目录 (>64KiB)、空目录撤销 ===');
  resetMock();
  clock.set('14:00:00', 19);
  const padDesc = 'x'.repeat(20000);
  mockState.catalog = [
    { ...makeCatalogItem(GO_A, { training: true }), description: padDesc },
    { ...makeCatalogItem(GO_B, { training: false }), description: padDesc },
    { ...makeCatalogItem(GO_C, { training: true }), description: padDesc },
    { ...makeCatalogItem(GO_D, { training: true }), description: padDesc },
  ]; // > 80 KiB valid JSON
  proc = await boot();
  try {
    await waitReady(4);
    const hBig = await health(relay);
    t.eq(hBig.routing.goFree.eligibleCount, 4, 'A-06a 超过 64KiB 的合法目录加载成功');

    // 热更新关闭 allow_training → A/C/D 立即退出，仅剩 B
    sb.write('relay-proxy.config.json', { ...baseCfg, go_free: { ...baseCfg.go_free, allow_training: false } });
    const okTrainOff = await waitUntil(async () => {
      const h = await health(relay);
      return h.routing.goFree.eligibleCount === 1 && h.routing.goFree.leader === GO_B;
    }, { timeoutMs: 8000 });
    t.ok(okTrainOff, 'A-05 allow_training=false 立即撤销训练型候选，仅剩 bravo-free');

    // 空目录立即撤销
    mockState.catalog = [];
    await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: '{}' });
    const okEmpty = await waitUntil(async () => {
      const h = await health(relay);
      return h.routing.goFree.eligibleCount === 0 && h.routing.goFree.state === 'empty';
    }, { timeoutMs: 8000 });
    t.ok(okEmpty, 'A-06b 有效空数组立即清空候选并切为 empty');

    // A-20 空池返回 503 go-free-empty
    const rEmpty = await call(relay, { model: 'go-free', max_tokens: 128, messages: FRESH });
    t.eq([rEmpty.status, rEmpty.headers.get('x-relay-proxy-reject')], [503, 'go-free-empty'], 'A-20a 空池返回 503 go-free-empty');
  } finally { await proc.stop(); }

  console.log('=== A-12 单飞行半开恢复 ===');
  resetMock();
  clock.set('15:00:00', 19);
  proc = await boot();
  try {
    await waitReady(4);
    mockState.bizHits = [];
    mockState.goBehavior = {
      [GO_A]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } }),
    };
    const rCool = await call(relay, { model: GO_A, max_tokens: 128, messages: FRESH });
    t.eq(rCool.status, 429, 'A-12a A 返回 429 Retry-After=90');
    // 89.999s 时点名 A 必须 0 次发送
    const tBase = Date.parse('2026-12-19T15:00:00+08:00');
    fs.writeFileSync(path.join(sb.dir, 'now'), String(tBase + 89999));
    mockState.bizHits = [];
    const rBefore = await call(relay, { model: GO_A, max_tokens: 128, messages: FRESH });
    t.eq([rBefore.status, mockState.bizHits.length], [429, 0], 'A-12b 冷却到期前 1ms 为 0 次发送');
    // 90s 时 20 个并发点名 A：挂住首个半开响应，其余 19 个完成准入判定（必须全部被拒），放行前后真实命中数 / 半开峰值均为 1
    fs.writeFileSync(path.join(sb.dir, 'now'), String(tBase + 90000));
    mockState.bizHits = [];
    let halfHits = 0, releaseHalf = null;
    mockState.goBehavior = {
      [GO_A]: (hit, res) => {
        halfHits++;
        if (halfHits === 1) return new Promise(resolve => {
          let done = false;
          const fin = v => { if (done) return; done = true; resolve(v); };
          res.on('close', () => fin(null));
          releaseHalf = fin;
        });
        return {};
      },
    };
    let doneC = 0;
    const concPs = Array.from({ length: 20 }, () => call(relay, { model: GO_A, max_tokens: 128, messages: FRESH }).then(r => { doneC++; return r; }));
    const halfArrived = await waitUntil(() => mockState.bizHits.length === 1 && !!releaseHalf, { timeoutMs: 5000 });
    const othersDone = await waitUntil(() => doneC >= 19, { timeoutMs: 5000 });
    const beforeReleaseHits = mockState.bizHits.length;
    if (releaseHalf) releaseHalf({});
    const conc = await Promise.all(concPs);
    t.eq([halfArrived, othersDone, beforeReleaseHits, conc.filter(r => r.status === 200).length, conc.filter(r => r.status === 429).length],
      [true, true, 1, 1, 19], 'A-12c 20 并发点名半开：放行前真实命中 1、其余 19 个 429，仅首个成功');
    mockState.bizHits = []; mockState.goBehavior = {};
    const afterHalf = await call(relay, { model: GO_A, max_tokens: 128, messages: FRESH });
    t.eq([afterHalf.status, mockState.bizHits.length], [200, 1], 'A-12d 半开成功后新请求可正常发送');
  } finally { await proc.stop(); }

  console.log('=== A-15/16/18/29 历史兼容、工具循环隔离、401/工作区 429 边界与嵌套持久化 ===');
  resetMock();
  clock.set('16:00:00', 19);
  mockState.catalog = [
    makeCatalogItem(GO_A, { training: true, context: 1000, output: 100, vision: false }),
    makeCatalogItem(GO_B, { training: false, context: 4194304, output: 131072, vision: true }),
  ];
  proc = await boot();
  try {
    await waitReady(2);
    // A-15 图片不兼容跳过 A 直发 B；点名 A 报 400
    mockState.bizHits = [];
    const imgMsg = [{ role: 'user', content: [{ type: 'text', text: 'see' }, IMAGE] }];
    const rImgPool = await call(relay, { model: 'go-free', max_tokens: 64, messages: imgMsg });
    t.eq([rImgPool.status, bizSeq()], [200, [`opencode:${GO_B}`]], 'A-15a 图片请求跳过无视觉 A，直接发 B');
    mockState.bizHits = [];
    const rImgPin = await call(relay, { model: GO_A, max_tokens: 64, messages: imgMsg });
    t.eq([rImgPin.status, mockState.bizHits.length], [400, 0], 'A-15b 点名无视觉 A 报 400 且 0 发送');

    // A-18 工作区 429 立即终止，不切 B
    mockState.bizHits = [];
    mockState.goBehavior = { [GO_B]: () => ({ status: 429, body: { error: { message: 'workspace monthly quota exceeded' } } }) };
    const rWs = await call(relay, { model: 'go-free', max_tokens: 64, messages: imgMsg });
    t.eq([rWs.status, mockState.bizHits.length], [429, 1], 'A-18 工作区 429 立即停链');

    // A-16 直调 go-free 未结束工具循环无绑定 → 400 history（推进假时钟越过 A-18 触发的 60s 工作区限流）
    clock.set('16:02:00', 19);
    mockState.bizHits = [];
    mockState.goBehavior = {};
    const rNoBind = await call(relay, { model: 'go-free', max_tokens: 64, messages: LOOP_OPEN }, { session: sid() });
    t.eq([rNoBind.status, rNoBind.headers.get('x-relay-proxy-reject'), mockState.bizHits.length], [400, 'history', 0], 'A-16 无可信绑定工具循环回 400 history');

    // A-29 嵌套 GLM → go-free → B，工具循环中继续 B@opencode，不回 GLM/A
    mockState.bizHits = [];
    const s29 = sid();
    mockState.mainBehavior = { [GLM]: () => ({ status: 429, body: '[1308] quota exhausted' }) };
    const r29a = await call(relay, { model: GLM, max_tokens: 64, messages: imgMsg }, { session: s29 });
    t.eq([r29a.status, bizSeq()], [200, ['new-api:glm-5.4', `opencode:${GO_B}`]], 'A-29a 嵌套 GLM 耗尽后绑定 B@opencode');
    mockState.bizHits = [];
    mockState.mainBehavior = {};
    const r29b = await call(relay, { model: GLM, max_tokens: 64, messages: LOOP_OPEN }, { session: s29 });
    t.eq([r29b.status, bizSeq()], [200, [`opencode:${GO_B}`]], 'A-29b 工具循环中直接续接 B@opencode（0 次 GLM）');
    mockState.bizHits = [];
    clock.set('16:10:00', 19); // 越过 GLM 在 r29a 中被触发的 5 分钟熔断冷却
    const r29c = await call(relay, { model: GLM, max_tokens: 64, messages: LOOP_DONE }, { session: s29 });
    t.eq([r29c.status, bizSeq()], [200, ['new-api:glm-5.4']], 'A-29c 安全点回到 GLM');
  } finally { await proc.stop(); }

  console.log('=== A-24 看板 XSS 转义 & A-27 条件规则 ===');
  resetMock();
  clock.set('17:00:00', 19);
  proc = await boot({
    fallbacks: { [GLM]: [KIMI], [KIMI]: [GLM] },
    routing_rules: [{
      id: 'glm-quota-free', phase: 'fallback', priority: 750,
      match: { logicalModels: [GLM], failureKinds: ['exhausted'] },
      action: { type: 'appendFallback', models: ['go-free'] },
    }],
  });
  try {
    await waitReady(4);
    mockState.bizHits = [];
    mockState.mainBehavior = { [GLM]: () => ({ status: 503, body: { error: { message: 'no channel' } } }) };
    const r27no = await call(relay, { model: GLM, max_tokens: 64, messages: FRESH }, { session: sid() });
    t.ok(!mockState.bizHits.some(h => h.site === 'opencode'), 'A-27a 非额度失败不触发 exhausted 条件 go-free');

    // A-27a cooled GLM key0 for 30m (KEY_NOMODEL_MS); advance past cooldown before testing A-27b.
    clock.set('17:31:00', 19);
    mockState.bizHits = [];
    mockState.mainBehavior = { [GLM]: () => ({ status: 429, body: '[1308] quota exhausted' }) };
    const r27yes = await call(relay, { model: GLM, max_tokens: 64, messages: FRESH }, { session: sid() });
    t.eq([r27yes.status, bizSeq()], [200, ['new-api:glm-5.4', `opencode:${GO_A}`]], 'A-27b 额度耗尽触发条件 go-free');

    const html = await fetch(relay + '/__relay_proxy_recent', { headers: { authorization: ADMIN_AUTH } }).then(r => r.text());
    t.ok(html.includes('Go 免费模型') && !html.includes('<script>alert('), 'A-24 看板含 Go 免费模型折叠区且无脚本注入');
  } finally { await proc.stop(); }

  // ===== 19b-A：19a 复现脚本 19 项断言（A-01～A-19，保留原编号） =====
  console.log('=== 19b-A-01～19 复现断言 ===');
  const A19 = 'alpha-free', B19 = 'bravo-free', G19 = 'glm-5.4', K19 = 'kimi-k3', F19 = 'deepseek-v4.1-flash', M19 = 'minimax-m4', Q19 = 'subq-savant-1.4-free', V19 = 'go-free';
  const row19 = (id, price = 0) => ({ id, type: 'chat', limit: { context: 4194304, output: 131072 }, cost: { text: { input: { price, cache: { read: 0 } }, output: { price } } }, go: { monthly_usage: price ? { go: 10 } : null, training: id !== Q19, zdr: false }, capabilities: { tool_call: true, reasoning: { supported: true }, structured_output: true, count_tokens: true } });
  const public19 = id => { const m = row19(id); delete m.capabilities.tool_call; m.capabilities.tools = { supported: true }; m.modalities = { input: id === Q19 ? ['text', 'image/png', 'image/jpeg', 'image/webp', 'application/pdf'] : ['text'], output: ['text'] }; m.api = { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } }; return m; };
  const persist19 = path.join(sb.dir, 'p19b', 'state.json');
  let proc19 = null;
  const ask19 = (model, extra = {}) => call(relay, { model, max_tokens: 128, messages: FRESH, ...extra }, { session: sid() });
  const run19 = async (model, extra = {}) => { mockState.bizHits = []; const r = await ask19(model, extra); return [r.status, mockState.bizHits.map(h => (h.site === 'opencode' ? 'go/' : 'main/') + h.model)]; };
  const manage19 = (q, post = false) => fetch(relay + '/__relay_proxy_recent?' + q, { method: post ? 'POST' : 'GET', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: post ? '{}' : undefined }).then(r => r.json());
  async function refresh19() {
    const gen = (await health(relay)).routing.goFree.generation;
    const r = await fetch(relay + '/__relay_proxy_recent?go_free_refresh=1', { method: 'POST', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: '{}' });
    if (r.status !== 202) throw Error('refresh19 status ' + r.status);
    if (!await waitUntil(async () => { const h = (await health(relay)).routing.goFree; return h.generation > gen && !h.refreshing; }, { timeoutMs: 12000 })) throw Error('refresh19 timeout');
  }
  async function boot19b(rows, n, { enabled = true, keyCount = 1, opencode = {}, go = {}, cfgOver = {} } = {}) {
    if (proc19) { await proc19.stop(); proc19 = null; }
    resetMock();
    clock.set('12:00:00', 19);
    mockState.catalog = rows;
    const key_pool_file = sb.write('main19b.json', { keys: [{ key: 'mock-main-1111', group: 'a' }], allow: ['client'] });
    const goKeys = sb.write('go19b.json', { keys: Array.from({ length: keyCount }, (_, i) => ({ key: 'fake-open-key-000' + i, group: 'a', account: 'ws1' })) });
    const cfg = {
      ...baseCfg, ...cfgOver,
      key_pool_file, persist_file: persist19,
      model_upstreams: { opencode: { base_url: mock.url + '/inference/go/anthropic', models: [F19], key_pool_file: goKeys, ...opencode } },
      fallback_error_pattern: '1308|2056',
      fallbacks: { [G19]: [V19, K19], [K19]: [G19] },
      go_free: { ...baseCfg.go_free, enabled, allow_training: true, probe_top: 4, probe_daily_limit: 100, tiers: { [A19]: 91, [B19]: 71, [Q19]: 99 }, ...go },
    };
    sb.write('relay-proxy.config.json', cfg);
    proc19 = await startProxy(sb.script, relay, { args: clock.args });
    if (enabled && n > 0) {
      const ready = await waitUntil(async () => { const h = (await health(relay)).routing.goFree; return h.eligibleCount >= n && !h.refreshing; }, { timeoutMs: 12000 });
      if (!ready) throw Error('19b 目录未就绪 ' + JSON.stringify((await health(relay)).routing.goFree));
    }
  }
  const limit19 = seconds => () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': String(seconds) }, body: { error: { message: 'model rate limit' } } });
  try {
    await boot19b([...[G19, K19, F19, M19].map(x => row19(x, 1)), ...[Q19, 'beam-contributor', 'iceman-contributor-free'].map(public19)], 3);
    for (const [label, id] of [['A-01', G19], ['A-02', K19], ['A-03', F19], ['A-04', M19]]) {
      t.eq(await run19(id), [200, [(id === F19 ? 'go/' : 'main/') + id]], `19b-${label} 普通路由 ${id} 保持原分类`);
    }
    t.eq(await run19(V19), [200, ['go/' + Q19]], '19b-A-05 对照，V 普通文本 go/Q');
    const tools19 = [{ name: 'add', description: 'math', input_schema: { type: 'object', properties: {} } }];
    t.eq(await run19(V19, { tools: tools19 }), [200, ['go/' + Q19]], '19b-A-06 V 带 add 工具 go/Q');
    t.eq(await run19(Q19, { tools: tools19 }), [200, ['go/' + Q19]], '19b-A-07 Q 带 add 工具 go/Q');
    t.eq(await run19(Q19, { messages: [{ role: 'user', content: [IMAGE] }] }), [200, ['go/' + Q19]], '19b-A-08 Q 发送图片 go/Q');

    mockState.catalogStatus = 403; await refresh19();
    let [c9, s9] = await run19(V19); t.eq([c9 >= 400, s9], [true, []], '19b-A-09 目录 403 后 V 本地拒绝，业务 0 次');
    let [c10, s10] = await run19(Q19); t.eq([c10 >= 400, s10], [true, []], '19b-A-10 目录 403 后点名 Q 本地拒绝，业务 0 次');

    await boot19b([{ ...row19(A19), expires_at: '2026-12-19T04:05:00Z' }, row19(B19)], 2);
    clock.set('12:06:00', 19);
    t.eq(await run19(B19), [200, ['go/' + B19]], '19b-A-11 A 到期后 B 仍可点名');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: (hit, res, req) => { req.socket.destroy(); return null; } };
    const a12 = await run19(V19);
    t.eq([a12[1], a12[0]], [['go/' + A19], 502], '19b-A-12 上游收完正文即断开：只有 go/A 一次，不重放');

    await boot19b([row19(A19), row19(B19)], 2, { opencode: { max_concurrent: 1 } });
    mockState.goBehavior = { [A19]: async () => { await delay(300); return limit19(90)(); } };
    mockState.bizHits = [];
    const first13 = ask19(A19);
    await waitUntil(() => mockState.bizHits.length === 1, { timeoutMs: 5000 });
    const second13 = ask19(A19);
    await Promise.all([first13, second13]);
    t.eq(mockState.bizHits.map(h => (h.site === 'opencode' ? 'go/' : 'main/') + h.model), ['go/' + A19], '19b-A-13 排队期间进入冷却：两个请求合计只发一次 go/A');

    await boot19b([row19(B19)], 1);
    const before14 = await manage19('json=1');
    const bEnt = before14.tele?.goFree?.entered || 0, bSucc = before14.tele?.goFree?.succeeded || 0, bExh = before14.tele?.goFree?.exhausted || 0;
    mockState.mainBehavior = { [G19]: () => ({ status: 429, body: { error: { message: '[1308] quota exhausted' } } }) };
    mockState.goBehavior = { [B19]: limit19(90) };
    const r14 = await run19(G19);
    t.eq(r14, [200, ['main/' + G19, 'go/' + B19, 'main/' + K19]], '19b-A-14 GLM 配额耗尽 → B 模型级 429 → 外层 Kimi 成功');
    const log14 = await manage19('json=1'), rec14 = log14.recent[0];
    t.eq(rec14.cost, 0.01, '19e 外层 Kimi 命中 New API 仅计一次');
    t.eq([rec14.billing === 'free', rec14.routePath?.includes(K19), rec14.via, log14.tele.goFree.entered - bEnt, log14.tele.goFree.succeeded - bSucc, log14.tele.goFree.exhausted - bExh], [false, true, K19, 1, 0, 1], '19b-A-15 Kimi 成功不记免费：billing 非 free、路径含 Kimi、实际 via=Kimi、池计数增量 entered=1 succeeded=0 exhausted=1');

    const ns19 = 'synthetic-nonsuffix';
    await boot19b([{ ...row19(ns19), go: { monthly_usage: null, training: false, free: true } }], 1);
    t.eq(await run19(ns19), [200, ['go/' + ns19]], '19b-A-16 显式免费、零价无后缀 ID 可直用');
    await boot19b([], 0, { enabled: false });
    t.eq(await run19(ns19), [503, []], '19b-A-17 关闭重启后仍保护曾识别的无后缀免费 ID：503，业务 0 次');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: limit19(5), [B19]: limit19(90) };
    const rate18 = await ask19(V19);
    t.eq([rate18.status, rate18.headers.get('retry-after')], [429, '5'], '19b-A-18 全候选限流取最早恢复时间 5 秒');

    await boot19b([row19(A19)], 1, { keyCount: 3 });
    await refresh19();
    t.ok(mockState.probeHits.length >= 3, '19b-A-19 前置：三把模拟 key 均已探测');
    mockState.goBehavior = { [A19]: () => ({ status: 401, body: { error: { message: 'invalid api key' } } }) };
    t.eq(await run19(A19), [401, ['go/' + A19, 'go/' + A19]], '19b-A-19 三把 key 均 401 时同真实 ID 最多两次发送，第二次 401 返回 401');
  } finally { if (proc19) { await proc19.stop(); proc19 = null; } }

  // ===== 19b-C-05：冷却到期半开只放一个；队列 / 半开各 20 轮（0 越权发送、0 重放、0 资源泄漏） =====
  console.log('=== 19b-C-05 半开与队列 20 轮 ===');
  try {
    const c05Base = Date.parse('2026-12-19T12:00:00+08:00');
    const setC05Now = ms => fs.writeFileSync(path.join(sb.dir, 'now'), String(ms));
    // 队列场景：并发槽 1，首个在途后限流 90s，第二个排队；排队期间冷却生效 → 只发一次
    await boot19b([row19(A19)], 1, { opencode: { max_concurrent: 1 } });
    let queueRoundsOk = true, queueTotalHits = 0;
    for (let r = 0; r < 20 && queueRoundsOk; r++) {
      setC05Now(c05Base + r * 600000);
      mockState.bizHits = [];
      mockState.goBehavior = { [A19]: async () => { await delay(100); return limit19(90)(); } };
      const first = ask19(A19), second = ask19(A19);
      const [ra, rb] = await Promise.all([first, second]);
      const hs = mockState.bizHits.filter(h => h.site === 'opencode' && h.model === A19).length;
      queueTotalHits += hs;
      if (ra.status !== 429 || rb.status !== 429 || hs !== 1 || mockState.bizHits.length !== 1) {
        queueRoundsOk = false; console.log('C-05 queue round failed', r, ra.status, rb.status, hs, mockState.bizHits.map(h => h.model));
      }
    }
    const qSettled = await waitUntil(async () => { const rs = (await health(relay)).resources; return rs && rs.inFlight === 0 && rs.queued === 0 && rs.buffered === 0; }, { timeoutMs: 4000 });
    t.eq([queueRoundsOk, queueTotalHits, !!qSettled], [true, 20, true], '19b-C-05 队列场景 20 轮：每轮只发 1 次、排队请求全部 429、资源回基线');

    // 半开场景：并发槽足够，20 个并发点名同时到达准入检查；挂住首个，其余 19 个完成准入判定；放行前真实命中与半开峰值均为 1
    await boot19b([row19(A19)], 1);
    const askHalf = async ctrl => fetch(relay + '/v1/messages?beta=true', {
      method: 'POST', signal: typeof AbortSignal.any === 'function' ? AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]) : ctrl.signal,
      headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sid() },
      body: JSON.stringify({ model: A19, max_tokens: 128, messages: FRESH }),
    }).then(async rr => ({ status: rr.status, text: await rr.text() })).catch(e => ({ status: 0, error: e.name }));
    let halfRoundsOk = true, halfLeakFree = true;
    for (let r = 0; r < 20 && halfRoundsOk; r++) {
      const tR = c05Base + r * 600000;
      setC05Now(tR);
      mockState.bizHits = [];
      mockState.goBehavior = { [A19]: limit19(90) };
      const rc = await ask19(A19);
      if (rc.status !== 429) { halfRoundsOk = false; console.log('C-05 cool failed', r, rc.status); break; }
      setC05Now(tR + 90000); // 精确到期
      mockState.bizHits = [];
      let roundHits = 0, releaseFirst = null;
      mockState.goBehavior = {
        [A19]: (hit, res) => {
          roundHits++;
          if (roundHits === 1) return new Promise(resolve => {
            let done = false;
            const fin = v => { if (done) return; done = true; resolve(v); };
            res.on('close', () => fin(null));
            releaseFirst = fin;
          });
          return {}; // 不该出现第二次命中；出现则直接回 200 让断言暴露
        },
      };
      const ctrls = Array.from({ length: 20 }, () => new AbortController());
      let doneCount = 0;
      const ps = ctrls.map(c => askHalf(c).then(x => { doneCount++; return x; }));
      const arrived = await waitUntil(() => mockState.bizHits.length >= 1 && !!releaseFirst, { timeoutMs: 5000 });
      const others = await waitUntil(() => doneCount >= 19, { timeoutMs: 5000 });
      const beforeRelease = mockState.bizHits.length;
      const peakOk = arrived && others && beforeRelease === 1 && doneCount === 19 && roundHits === 1;
      if (!peakOk) { halfRoundsOk = false; console.log('C-05 peak failed', r, { arrived, others, beforeRelease, doneCount, roundHits }); }
      const mode = r % 3; // 0 成功 / 1 429 / 2 取消
      if (mode === 0) releaseFirst?.({});
      else if (mode === 1) releaseFirst?.(limit19(90)());
      else { for (const c of ctrls) c.abort(); releaseFirst?.(null); }
      const rs = await Promise.all(ps);
      const statuses = rs.map(x => x.status);
      const hitsAfterRelease = mockState.bizHits.length;
      if (mode === 0) {
        if (statuses.filter(s => s === 200).length !== 1 || statuses.filter(s => s === 429).length !== 19 || hitsAfterRelease !== 1) {
          halfRoundsOk = false; console.log('C-05 success mode failed', r, statuses, hitsAfterRelease);
        }
        mockState.goBehavior = {};
        mockState.bizHits = [];
        const nxt = await ask19(A19);
        if (nxt.status !== 200 || mockState.bizHits.length !== 1) { halfRoundsOk = false; console.log('C-05 after success failed', r, nxt.status, mockState.bizHits.length); }
      } else if (mode === 1) {
        if (statuses.filter(s => s === 429).length !== 20 || hitsAfterRelease !== 1) {
          halfRoundsOk = false; console.log('C-05 429 mode failed', r, statuses, hitsAfterRelease);
        }
        mockState.goBehavior = {};
        mockState.bizHits = [];
        const nxt = await ask19(A19);
        if (nxt.status !== 429 || mockState.bizHits.length !== 0) { halfRoundsOk = false; console.log('C-05 after 429 failed', r, nxt.status, mockState.bizHits.length); }
      } else {
        if (statuses.filter(s => s === 429).length !== 19 || statuses.filter(s => s === 0).length !== 1 || hitsAfterRelease !== 1) {
          halfRoundsOk = false; console.log('C-05 cancel mode failed', r, statuses, hitsAfterRelease);
        }
        mockState.goBehavior = {};
        mockState.bizHits = [];
        const nxt = await ask19(A19);
        if (nxt.status !== 200 || mockState.bizHits.length !== 1) { halfRoundsOk = false; console.log('C-05 after cancel failed', r, nxt.status, mockState.bizHits.length); }
      }
      const setRes = await waitUntil(async () => { const res = (await health(relay)).resources; return res && res.inFlight === 0 && res.queued === 0 && res.buffered === 0; }, { timeoutMs: 3000 });
      if (!setRes) halfLeakFree = false;
    }
    t.eq([halfRoundsOk, halfLeakFree], [true, true], '19b-C-05 半开场景 20 轮：放行前 1 次真实命中 / 峰值 1；成功恢复、429 重新冷却、取消释放令牌，0 泄漏');
  } finally { if (proc19) { await proc19.stop(); proc19 = null; } }

  // ===== 19b-C-09：全池 429 最早恢复时间（返回次序、历史冷却、HTTP 日期 / 缺省、账号级 / 混合 / 预算） =====
  console.log('=== 19b-C-09 全池 429 最早恢复时间 ===');
  try {
    const c09Base = Date.parse('2026-12-19T12:00:00+08:00');
    const set09Now = ms => fs.writeFileSync(path.join(sb.dir, 'now'), String(ms));
    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: limit19(90), [B19]: limit19(5) };
    const swap09 = await ask19(V19);
    t.eq([swap09.status, swap09.headers.get('retry-after'), mockState.bizHits.length], [429, '5', 2], '19b-C-09 交换返回次序（A 90s / B 5s）仍返回最早 5 秒');
    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: limit19(5), [B19]: limit19(90) };
    const ord09 = await ask19(V19);
    t.eq([ord09.status, ord09.headers.get('retry-after')], [429, '5'], '19b-C-09a A 5s / B 90s 首次即返回 5 秒');
    set09Now(c09Base + 5000);
    mockState.bizHits = []; mockState.goBehavior = {};
    const after09 = await ask19(V19);
    t.eq([after09.status, mockState.bizHits.map(h => (h.site === 'opencode' ? 'go/' : 'main/') + h.model)], [200, ['go/' + A19]], '19b-C-09b 5 秒后按新时钟重算：A 恢复可用');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: limit19(5) };
    const pin09 = await ask19(A19);
    t.eq([pin09.status, pin09.headers.get('retry-after')], [429, '5'], '19b-C-09c 前置：点名 A 限流 5 秒');
    mockState.bizHits = []; mockState.goBehavior = { [B19]: limit19(90) };
    const hist09 = await ask19(V19);
    t.eq([hist09.status, hist09.headers.get('retry-after'), mockState.bizHits.map(h => h.model)], [429, '5', [B19]], '19b-C-09d 历史冷却 A(5s) 与本次 B(90s) 合并取最早 5 秒，不沿用最后错误头');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = {
      [A19]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': new Date(c09Base + 45000).toUTCString() }, body: { error: { message: 'model rate limit' } } }),
      [B19]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model' }, body: { error: { message: 'model rate limit' } } }),
    };
    const date09 = await ask19(V19);
    t.eq([date09.status, date09.headers.get('retry-after')], [429, '45'], '19b-C-09e HTTP 日期 + 缺省缺失头：有效日期 45 秒优先，缺失头回退 60 秒');
    await boot19b([row19(A19)], 1);
    mockState.goBehavior = { [A19]: () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model' }, body: { error: { message: 'model rate limit' } } }) };
    const miss09 = await ask19(A19);
    t.eq([miss09.status, miss09.headers.get('retry-after')], [429, '60'], '19b-C-09f 缺失 Retry-After 回退 60 秒');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: () => ({ status: 429, headers: { 'retry-after': '5' }, body: { error: { message: 'workspace monthly quota exceeded' } } }) };
    const acc09 = await ask19(V19);
    t.eq([acc09.status, acc09.headers.get('retry-after'), mockState.bizHits.map(h => h.model)], [429, '5', [A19]], '19b-C-09g 账号级 429 立即停链：不尝试 B、不伪造全池最早时间');

    await boot19b([row19(A19), row19(B19)], 2);
    mockState.goBehavior = { [A19]: limit19(5), [B19]: () => ({ status: 400, body: { error: { message: 'bad request' } } }) };
    const mix09 = await ask19(V19);
    t.eq([mix09.status, mockState.bizHits.map(h => h.model)], [400, [A19, B19]], '19b-C-09h 混合失败（A 429 + B 400）不冒充全池 429，交回 400');

    await boot19b([row19(A19), row19(B19)], 2, { cfgOver: { max_attempts: 1 } });
    mockState.goBehavior = { [A19]: limit19(5), [B19]: limit19(90) };
    const bud09 = await ask19(V19);
    t.eq([bud09.status, bud09.headers.get('x-relay-proxy-reject'), bud09.headers.get('retry-after'), mockState.bizHits.map(h => h.model)], [503, 'go-free-exhausted', '15', [A19]], '19b-C-09i 尝试预算用尽不伪造全池 429：503 go-free-exhausted，只发 A');

    console.log('=== 19b-C-10 401 换 key（go_free 补充） ===');
    await boot19b([row19(A19)], 1, { keyCount: 2 });
    let seen10 = '';
    mockState.goBehavior = { [A19]: hit => { if (!seen10) { seen10 = hit.auth; return { status: 401, body: { error: { message: 'invalid api key' } } }; } return {}; } };
    mockState.bizHits = [];
    const r10 = await ask19(A19);
    t.eq([r10.status, mockState.bizHits.length, new Set(mockState.bizHits.map(h => h.auth)).size, mockState.bizHits.every(h => h.model === A19)], [200, 2, 2, true], '19b-C-10a 两把 key：首次 401 换另一把成功即停，同 ID 两次且 key 不同');
    await boot19b([row19(A19)], 1, { keyCount: 2 });
    mockState.goBehavior = { [A19]: () => ({ status: 401, body: { error: { message: 'invalid api key' } } }) };
    mockState.bizHits = [];
    const r10c = await call(relay, { model: A19, messages: FRESH }, { count: true });
    t.eq([r10c.status, mockState.bizHits.length], [401, 1], '19b-C-10b count_tokens 即使有多把 key 也至多发送一次');
  } finally { if (proc19) { await proc19.stop(); proc19 = null; } }

  // ===== 19c C-01～C-08 端到端回归 =====
  console.log('=== 19c C-01～C-08 端到端回归 ===');
  const { createGoFreeFixture, catalogItem: ci19c, publicFree: pf19c, GF_A: A19c, GF_B: B19c, GF_V: V19c, GF_GLM: G19c, GF_KIMI: K19c, GF_FLASH: F19c, GF_Q: Q19c } = await import('./lib/go-free-19b-kit.mjs');
  const quota19c = { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
  const rate19c = (sec = 60) => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': String(sec) }, body: { error: { message: 'model rate limit' } } });
  const ws429 = (sec = 90) => ({ status: 429, headers: { 'x-ratelimit-scope': 'workspace', 'retry-after': String(sec) }, body: { error: { code: 'model_rate_limit', message: 'workspace quota exceeded' } } });
  const ws403 = () => ({ status: 403, headers: { 'x-error-scope': 'workspace' }, body: { error: { message: 'workspace access denied' } } });

  // C-01: 目录由免费变为收费时挂住旧探针/队列，放行后 0 新命中；恢复免费需新探通过
  {
    const fx = await createGoFreeFixture('19c-c01');
    try {
      fx.setClock('12:00:00', 19);
      const paidA = pf19c(A19c); paidA.cost.text.input.cache = { read: { short: { price: 0.05 } } };
      const k1 = 'go-k-c01-1', k2 = 'go-k-c01-2';
      fx.setKeys({ go: [{ key: k1, group: 'a', account: 'ws1' }, { key: k2, group: 'a', account: 'ws2' }] });
      fx.setCatalogByAuth({ ['Bearer ' + k1]: { status: 200, data: [pf19c(A19c), pf19c(B19c)] }, ['Bearer ' + k2]: { status: 200, data: [paidA, pf19c(B19c)] } });
      await fx.boot({ waitEligible: 1 });
      await fx.refresh();
      fx.resetHits();
      const rConflict = await fx.ask(V19c);
      t.eq([rConflict.status, fx.seq(), fx.probeHits.some(h => h.model === A19c)], [200, ['go/' + B19c], false], '19c-C-01 跨 key 收费冲突隔离 A，只发 B');
      // 恢复免费前先切回单 key；免费 -> 收费，旧资格撤除且恢复免费后重新探测
      fx.setKeys({ go: [{ key: k1, group: 'a', account: 'ws1' }] });
      fx.setCatalogByAuth(null);
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ waitEligible: 2 });
      fx.probeHits.length = 0;
      fx.setCatalog([paidA, pf19c(B19c)]);
      fx.setClock('12:02:00', 19);
      await fx.refresh();
      fx.resetHits();
      const rPaid = await fx.ask(V19c);
      t.eq([rPaid.status, fx.seq(), fx.probeHits.some(h => h.model === A19c)], [200, ['go/' + B19c], false], '19c-C-01b A 切为嵌套正价后立即移出且不探 A');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      fx.setClock('12:04:00', 19);
      await fx.refresh();
      t.ok(fx.probeHits.some(h => h.model === A19c), '19c-C-01c A 恢复免费后重新发起探针');
    } finally { await fx.close(); }
  }

  const M19c = 'minimax-m3.1-flash';  // 使用仍在内置能力表中的 MiniMax 模型
  // C-02: 无后缀免费 ID 首次发现即 deny + 冷启动/热加载/取消 deny/普通模型不受误伤
  {
    const fx = await createGoFreeFixture('19c-c02');
    try {
      const id = 'demo-nosuffix';
      fx.setClock('12:00:00', 19);
      fx.setCatalog([ci19c(id, { go: { free: true, monthly_usage: null, training: false } }), pf19c(B19c)]);
      await fx.boot({ over: { go_free: { deny: [id, G19c, K19c, F19c, M19c] } }, waitEligible: 1 });
      for (const reqId of [id, 'opencode_go/' + id, 'opencode-go/' + id]) {
        fx.resetHits();
        const r = await fx.ask(reqId);
        t.eq([r.status, r.headers.get('x-relay-proxy-reject'), fx.seq()], [403, 'go-free-forbidden', []], `19c-C-02 ${reqId} 本地 403 拦截 0 发送`);
      }
      for (const ord of [G19c, K19c, F19c, M19c]) {
        fx.resetHits();
        const ro = await fx.ask(ord);
        t.eq([ro.status, fx.seq()], [200, [(ord === F19c ? 'go/' : 'main/') + ord]], `19c-C-02 普通模型 ${ord} 不因 go_free.deny 被误伤`);
      }
      // 移除 deny -> 必须重新拉目录并探测后才可用
      fx.writeConfig({ go_free: { deny: [] } });
      await delay(2500);
      await waitUntil(async () => (await fx.health()).routing?.goFree?.eligibleCount >= 2, { timeoutMs: 10000 });
      fx.resetHits();
      const rAllow = await fx.ask(id);
      t.eq([rAllow.status, fx.seq()], [200, ['go/' + id]], '19c-C-02 移除 deny 后经新目录/探针才恢复');
      // 热加 deny -> 立即撤销
      fx.writeConfig({ go_free: { deny: [id] } });
      const okDeny = await waitUntil(async () => { const r = await fx.ask(id); return r.status === 403; }, { timeoutMs: 6000 });
      t.ok(okDeny, '19c-C-02 热加载新增 deny 立即拦截');
      // 重启后保持拦截
      await fx.boot({ over: { go_free: { deny: [id] } }, waitEligible: 1 });
      fx.resetHits();
      const rRestart = await fx.ask(id);
      t.eq([rRestart.status, fx.seq()], [403, []], '19c-C-02 重启后仍拦截');
    } finally { await fx.close(); }
  }

  // C-04: 范围冲突、宽范围 429/403 停链且不触发 Kimi 或套餐
  {
    const fx = await createGoFreeFixture('19c-c04');
    try {
      fx.setClock('12:00:00', 19);
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ waitEligible: 2 });
      fx.on(h => h.model === G19c ? quota19c : h.model === A19c ? ws429(90) : undefined);
      fx.resetHits();
      const r1 = await fx.ask(G19c);
      t.eq([r1.status, r1.headers.get('retry-after'), fx.seq()], [429, '90', ['main/' + G19c, 'go/' + A19c]], '19c-C-04 workspace 头覆盖 model_rate_limit，不转 B/Kimi');
    } finally { await fx.close(); }
  }

  // C-05: 工作区 429/403 跨请求生效、90s 边界、单飞恢复 20 并发、ws2 独立可用、403 后旧 GET 不得恢复
  {
    const fx = await createGoFreeFixture('19c-c05');
    try {
      const k1 = 'go-ws1-a', k2 = 'go-ws1-b', k3 = 'go-ws2-a';
      fx.setKeys({ go: [{ key: k1, group: 'a', account: 'ws1' }, { key: k2, group: 'a', account: 'ws1' }] });
      fx.setClock('12:00:00', 19);
      const t0 = fx.now;
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ waitEligible: 2 });
      fx.on(h => h.model === A19c ? ws429(90) : undefined);
      const rFirst = await fx.ask(V19c);
      t.eq([rFirst.status, fx.seq()], [429, ['go/' + A19c]], '19c-C-05a 工作区 429 首次停链');
      fx.resetHits();
      const rB0 = await fx.ask(B19c);
      t.eq([rB0.status, fx.seq()], [429, []], '19c-C-05b 0ms 同工作区点名 B 本地 429');
      fx.setNowMs(t0 + 89999);
      fx.resetHits();
      const rB89 = await fx.ask(B19c);
      t.eq([rB89.status, fx.seq()], [429, []], '19c-C-05c 89999ms 同工作区点名 B 仍本地 429');
      // 90000ms 到期：挂住首个恢复请求，20 个并发仅放 1 个，连续 20 轮零泄漏
      let wsRoundsOk = true, wsLeakFree = true;
      let curT = t0;
      for (let round = 0; round < 20; round++) {
        curT += 90000;
        fx.setNowMs(curT);
        fx.resetHits();
        let relWs = null;
        fx.on(() => new Promise(resolve => { relWs = resolve; }));
        const ps = Array.from({ length: 20 }, () => fx.ask(B19c));
        const gotOne = await waitUntil(() => fx.hits.length === 1 && !!relWs, { timeoutMs: 5000, stepMs: 10 });
        await delay(50);
        if (!gotOne || fx.hits.length !== 1) wsRoundsOk = false;
        // 前 19 轮保持 429 重计时以继续验证下一轮单飞，第 20 轮返回 200 清除
        const modeOk = round === 19;
        relWs(modeOk ? {} : ws429(90));
        const rs = await Promise.all(ps);
        const c200 = rs.filter(x => x.status === 200).length;
        const c429 = rs.filter(x => x.status === 429).length;
        if (modeOk ? (c200 !== 1 || c429 !== 19) : (c200 !== 0 || c429 !== 20)) wsRoundsOk = false;
        const settledWs = await waitUntil(async () => { const r = (await fx.health()).resources; return r && r.inFlight === 0 && r.queued === 0 && r.buffered === 0; }, { timeoutMs: 3000, stepMs: 20 });
        if (!settledWs) wsLeakFree = false;
      }
      t.eq([wsRoundsOk, wsLeakFree], [true, true], '19c-C-05d/e 90000ms 到期 20 并发单飞恢复 × 20 轮：每轮放行前最多 1 次命中，0 泄漏');
      // 工作区 403：在途旧目录 GET 不得恢复权限，仅 403 后发起的新目录 + 新探针才恢复
      fx.on(h => h.model === A19c ? ws403() : undefined);
      fx.catalogDelayMs = 400;
      const staleRefreshP = fx.manage('go_free_refresh=1', { post: true }).catch(() => null);
      await waitUntil(() => fx.catalogHits.length > 0, { timeoutMs: 5000, stepMs: 10 });
      fx.resetHits();
      const r403 = await fx.ask(V19c);
      t.eq([r403.status, fx.seq()], [403, ['go/' + A19c]], '19c-C-05f 工作区 403 停链');
      await staleRefreshP;
      await delay(500);
      fx.catalogDelayMs = 0;
      fx.on(null);
      fx.resetHits();
      const r403b = await fx.ask(B19c);
      t.eq([r403b.status, fx.seq()], [403, []], '19c-C-05g 403 前发起的旧目录完成后仍 0 发送，未重新认证前本地 403');
      fx.setNowMs(curT + 120000);
      await fx.refresh();
      await waitUntil(async () => (await fx.health()).routing?.goFree?.eligibleCount >= 2, { timeoutMs: 10000 });
      fx.resetHits();
      const r403ok = await fx.ask(B19c);
      t.eq([r403ok.status, fx.seq()], [200, ['go/' + B19c]], '19c-C-05h 403 后经新目录 + 新探针恢复');
      // 独立工作区 ws2：k1(ws1) 提供 A/B、k3(ws2) 提供 B；点名 A 必命中 ws1 触发 429，随后 B 走独立 ws2 成功
      fx.setKeys({ go: [{ key: k1, group: 'a', account: 'ws1' }, { key: k3, group: 'a', account: 'ws2' }] });
      fx.setCatalogByAuth({
        ['Bearer ' + k1]: { status: 200, data: [pf19c(A19c), pf19c(B19c)] },
        ['Bearer ' + k3]: { status: 200, data: [pf19c(B19c)] },
      });
      await fx.boot({ waitEligible: 2 });
      await fx.refresh();
      fx.on(h => h.auth === 'Bearer ' + k1 ? ws429(90) : undefined);
      fx.resetHits();
      const rWs1Hit = await fx.ask(A19c);
      t.eq([rWs1Hit.status, fx.hits.map(h => h.auth)], [429, ['Bearer ' + k1]], '19c-C-05i-pre ws1 命中 429');
      fx.resetHits();
      const rWs2 = await fx.ask(B19c);
      t.eq([rWs2.status, fx.hits.map(h => h.auth)], [200, ['Bearer ' + k3]], '19c-C-05i 独立 ws2 在 ws1 429 时仍可服务');
    } finally { await fx.close(); }
  }

  // C-06: 按 key 严格校验 count_tokens（含反转 key 顺序、显式 false、无能力 501 不跨 ID、生成健康隔离）
  {
    const fx = await createGoFreeFixture('19c-c06');
    try {
      const k1 = 'go-cnt-ok', k2 = 'go-cnt-no';
      fx.setKeys({ go: [{ key: k2, group: 'a', account: 'ws2' }, { key: k1, group: 'a', account: 'ws1' }] });
      fx.setCatalogByAuth({
        ['Bearer ' + k2]: { status: 200, data: [pf19c(A19c, { countTokens: false })] },
        ['Bearer ' + k1]: { status: 200, data: [pf19c(A19c, { countTokens: true })] },
      });
      // 显式 count_tokens: false
      fx.catalogByAuth['Bearer ' + k2].data[0].capabilities.count_tokens = false;
      fx.setClock('12:00:00', 19);
      await fx.boot({ waitEligible: 1 });
      await fx.refresh();
      fx.resetHits();
      for (let i = 0; i < 6; i++) {
        const rc = await fx.ask(A19c, { count: true });
        if (rc.status !== 200) throw Error('expected 200 count got ' + rc.status);
      }
      t.eq([fx.hits.length, fx.hits.filter(h => h.auth === 'Bearer ' + k2).length], [6, 0], '19c-C-06a 反转 key 顺序且 k2 显式 false：计数 6 次全走 k1');
      // 首选 A 无 count_tokens、次选 B 有 count_tokens -> 无绑定 V 计数必须固定首选 A 并返回 501，严禁跨 ID 搜索 B
      fx.setCatalogByAuth({
        ['Bearer ' + k2]: { status: 200, data: [pf19c(A19c, { countTokens: false }), pf19c(B19c, { countTokens: true })] },
        ['Bearer ' + k1]: { status: 200, data: [pf19c(A19c, { countTokens: false }), pf19c(B19c, { countTokens: true })] },
      });
      fx.setClock('12:02:00', 19);
      await fx.refresh();
      fx.resetHits();
      const r501 = await fx.ask(V19c, { count: true });
      t.eq([r501.status, r501.headers.get('x-relay-proxy-reject'), fx.hits.length], [501, 'count-tokens', 0], '19c-C-06b 首选 A 未声明 count_tokens 时不跨 ID 搜索 B，返回 501 且 0 发送');
      // 计数 429/504 不影响生成健康与首选
      fx.setCatalogByAuth(null);
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ waitEligible: 2 });
      fx.on(h => h.url.includes('count_tokens') ? rate19c(60) : undefined);
      fx.resetHits();
      const rc429 = await fx.ask(V19c, { count: true });
      t.eq([rc429.status, fx.seq()], [429, ['go/' + A19c]], '19c-C-06c 计数模型级 429 只发一次');
      fx.resetHits();
      const rg = await fx.ask(V19c);
      t.eq([rg.status, fx.seq()], [200, ['go/' + A19c]], '19c-C-06d 计数 429 后生成仍首选 A');
      fx.on(h => h.url.includes('count_tokens') ? { status: 504, body: { error: { message: 'gateway timeout' } } } : undefined);
      fx.resetHits();
      const rc504 = await fx.ask(V19c, { count: true });
      t.eq([rc504.status, fx.seq()], [504, ['go/' + A19c]], '19c-C-06e 计数 504 只发一次');
      fx.resetHits();
      const rg2 = await fx.ask(V19c);
      t.eq([rg2.status, fx.seq()], [200, ['go/' + A19c]], '19c-C-06f 计数 504 后生成仍首选 A');
    } finally { await fx.close(); }
  }

  // C-08: 独立状态文件初值 0/0 与 2/0，嵌套失败增量均为 entered+1 succeeded+0 exhausted+1
  {
    for (const [label, seed] of [['0-0', { s: 0, e: 0 }], ['2-0', { s: 2, e: 0 }]]) {
      const fx = await createGoFreeFixture('19c-c08-' + label);
      try {
        fx.setClock('12:00:00', 19);
        fx.setCatalog([pf19c(B19c)]);
        await fx.boot({ waitEligible: 1 });
        for (let i = 0; i < seed.s; i++) {
          const rs = await fx.ask(V19c);
          if (rs.status !== 200) throw Error('seed ok failed');
        }
        await fx.manage('save=1', { post: true });
        await fx.boot({ waitEligible: 1 });
        const before = await fx.tele();
        t.eq([before.goFree.succeeded, before.goFree.exhausted], [seed.s, seed.e], `19c-C-08 ${label} 重启后初值恢复`);
        fx.on(h => h.model === G19c ? quota19c : h.model === B19c ? rate19c(90) : undefined);
        fx.resetHits();
        const r = await fx.ask(G19c);
        const after = await fx.tele();
        t.eq([r.status, fx.seq(), after.goFree.entered - before.goFree.entered, after.goFree.succeeded - before.goFree.succeeded, after.goFree.exhausted - before.goFree.exhausted],
          [200, ['main/' + G19c, 'go/' + B19c, 'main/' + K19c], 1, 0, 1], `19c-C-08 ${label} 增量 entered=1 succeeded=0 exhausted=1`);
      } finally { await fx.close(); }
    }
  }

  // 19d-C-02 保护身份先于价格证明。普通目录成员仍保留各自的普通渠道。
  {
    const fx = await createGoFreeFixture('19d-identity');
    try {
      fx.setClock('12:00:00');
      const id = 'demo-nosuffix', bad = 'bad-usage';
      const missing = ci19c('OPENCODE_GO/' + id.toUpperCase(), { go: { free: true } });
      delete missing.cost;
      const mixed = [G19c, K19c, F19c, M19c].map((name, i) => ci19c(name, { price: i % 2, go: { free: i % 2 ? false : 'true' } }));
      fx.setCatalog([missing, ci19c(bad, { go: { free: true, monthly_usage: { go: 10 } } }), ...mixed, pf19c(B19c)]);
      await fx.boot({ waitEligible: 1 });
      t.ok(/^[a-f0-9-]{36}$/.test(fx.probeHits[0]?.probeSession), '19d-A32 探针使用独立的 Go 会话头');
      for (const [name, reason] of [[id, 'price-missing'], ['opencode-go/' + id.toUpperCase(), 'price-missing'], ['OPENCODE_GO/' + bad, 'unverified-usage']]) {
        for (const count of [false, true]) {
          const r = await fx.ask(name, { count });
          t.eq([r.status, r.headers.get('x-relay-proxy-reject'), fx.seq(), fx.probeHits.map(p => p.model)], [403, reason, [], [B19c]], '19d-C-02 首次见到 ' + name + ' count=' + count);
        }
      }
      for (const { id: ord } of mixed) {
        fx.resetHits();
        t.eq([(await fx.ask(ord)).status, fx.seq()], [200, [(ord === F19c ? 'go/' : 'main/') + ord]], '19d-C-02 普通目录成员 ' + ord);
      }
      fx.resetHits();
      fx.setCatalog([ci19c(id, { go: { free: true } }), { ...missing, id: G19c }, pf19c(B19c)]);
      await fx.refresh();
      t.eq([(await fx.ask(G19c)).status, fx.seq(), fx.probeHits.map(p => p.model)], [403, [], [id]], '19d-C-02 缺价且静态冲突只隔离该 ID');
      t.eq([(await fx.ask(id)).status, fx.seq()], [200, ['go/' + id]], '19d-C-02 恢复零价与 null 用量后仅发 Go');
      fx.resetHits();
      fx.setClock('12:02:00');
      fx.setCatalog([ci19c(id, { price: 1 }), pf19c(B19c)]);
      await fx.refresh();
      t.eq([(await fx.ask(id)).status, fx.seq(), fx.probeHits.length], [403, [], 0], '19d-C-02 热改价且撤免费标记，仍拒绝回落主站');
    } finally { await fx.close(); }
  }

  // 19d-C-03 已排队的 A 也要按新目录复核。B 始终可服务。
  {
    const fx = await createGoFreeFixture('19d-eligibility');
    const badPrice = pf19c(A19c), denied = pf19c(A19c);
    badPrice.cost.text.input.cache = { read: { price: {} } };
    denied.go.free = false;
    const hold = Promise.withResolvers();
    try {
      fx.setClock('12:00:00');
      for (const item of [denied, badPrice]) {
        fx.setCatalog([item, pf19c(B19c)]);
        await fx.boot({ waitEligible: 1 });
        t.eq([(await fx.ask(A19c)).status, (await fx.ask(V19c)).status, fx.seq(), fx.probeHits.map(p => p.model)],
          [403, 200, ['go/' + B19c], [B19c]], '19d-C-03 仅探测并发送 B，拒绝 ' + (item === denied ? 'free=false' : '空对象金额'));
      }
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ over: { model_upstreams: { opencode: { max_concurrent: 1 } } }, waitEligible: 2 });
      fx.resetHits();
      fx.on(h => h.model === B19c ? hold.promise : undefined);
      const first = fx.ask(B19c);
      t.ok(await waitUntil(() => fx.hits.length === 1), '19d-C-03 B 占槽');
      const queued = fx.ask(A19c);
      t.ok(await waitUntil(async () => (await fx.health()).resources.queued === 1), '19d-C-03 A 已排队');
      fx.setCatalog([badPrice, pf19c(B19c)]);
      await fx.refresh();
      hold.resolve();
      t.eq([(await first).status, (await queued).status >= 400, fx.seq(), fx.probeHits.length], [200, true, ['go/' + B19c], 0], '19d-C-03 排队后价格失效不得发送');
      fx.setClock('12:02:00');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.refresh();
      t.eq([fx.probeHits.map(p => p.model), (await fx.ask(A19c)).status], [[A19c], 200], '19d-C-03 恢复必须重新探测 A');

      const go = ['go-k-19d-1', 'go-k-19d-2'].map((key, i) => ({ key, account: 'ws' + i, group: 'a' }));
      fx.setKeys({ go });
      await fx.boot({ waitEligible: 2 });
      fx.resetHits();
      fx.setCatalogByAuth({ ['Bearer ' + go[1].key]: { data: [denied, pf19c(B19c)] } });
      await fx.refresh();
      t.eq([(await fx.ask(A19c)).status, (await fx.ask(V19c)).status, fx.seq(), fx.probeHits.some(p => p.model === A19c)], [403, 200, ['go/' + B19c], false], '19d-C-03 跨 key 显式否定冲突隔离 A');
      fx.setClock('12:04:00');
      fx.setCatalogByAuth(null);
      await fx.refresh();
      t.ok(fx.probeHits.some(p => p.model === A19c), '19d-C-03 跨 key 冲突解除后不能复用旧探针');
    } finally { hold.resolve(); await fx.close(); }
  }

  {
    const fx = await createGoFreeFixture('19d-stale-probe');
    const hold = Promise.withResolvers();
    try {
      fx.setClock('12:00:00');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      fx.probeBehavior = p => p.model === A19c ? { status: 400 } : undefined;
      await fx.boot({ waitEligible: 1 });
      fx.resetHits();
      fx.probeBehavior = p => p.model === A19c ? hold.promise : undefined;
      t.eq((await fx.ask(A19c)).status, 503, '19d-C-03 未通过探针的 A 暂停服务');
      t.ok(await waitUntil(() => fx.probeHits.length === 1), '19d-C-03 挂起 A 的点名探针');
      fx.setCatalog([ci19c(A19c, { go: { free: false } }), pf19c(B19c)]);
      await fx.refresh();
      const gen = (await fx.health()).routing.goFree.generation;
      hold.resolve();
      t.ok(await waitUntil(async () => (await fx.health()).routing.goFree.generation > gen), '19d-C-03 等待旧探针返回并重新发布');
      t.eq([(await fx.ask(A19c)).status, fx.seq(), fx.probeHits.map(p => p.model)], [403, [], [A19c]], '19d-C-03 旧探针不得恢复资格或新增发送');
      fx.resetHits();
      fx.setClock('12:02:00');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.refresh();
      t.eq([fx.probeHits.map(p => p.model), (await fx.ask(A19c)).status], [[A19c], 200], '19d-C-03 旧探针返回后仍需新目录新探针');
    } finally { hold.resolve(); await fx.close(); }
  }

  {
    const fx = await createGoFreeFixture('24d-force-go-free');
    try {
      fx.setClock('12:00:00');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ waitEligible: 1 });
      const st0 = await fx.state();
      const gfFm = (st0.forceModels || []).find(m => m.model === 'go-free');
      t.eq(gfFm, { model: 'go-free', as: 'go-free', via: 'opencode', chain: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, '24d-force-go-free forceModels 含 OpenCode go-free');

      // 会话 1：先走 glm-5.4，强制 go-free → 安全点切进免费池（billing=free、forced=true、via=A19c），工具循环续接 A19c，取消强制后回 glm-5.4
      const s1 = sid();
      fx.resetHits();
      t.eq([(await fx.ask(G19c, { session: s1 })).status, fx.seq()], [200, ['main/' + G19c]], '24d-force-go-free s1 初始走 glm-5.4');
      await delay(30);
      const sHtml0 = await (await fetch(fx.relay + '/__relay_proxy_recent?tab=sessions', { headers: { authorization: ADMIN_AUTH } })).text();
      t.ok(sHtml0.includes('<option value="go-free">OpenCode · go-free</option>'), '24d-force-go-free 会话 tab 下拉框含 OpenCode · go-free');
      const id1 = (await fx.state()).sessions.find(s => s.cliId === s1.toLowerCase())?.id;
      const fp1 = await fx.manage('force=1', { post: true, body: { session: id1, model: 'go-free' } });
      t.eq([fp1.status, fp1.json?.model], [200, 'go-free'], '24d-force-go-free POST ?force=1 go-free → 200');
      fx.resetHits();
      const r1 = await fx.ask(G19c, { session: s1, messages: LOOP_DONE });
      await delay(30);
      const rec1 = (await fx.recent())[0];
      t.eq([r1.status, fx.seq(), rec1?.billing, rec1?.forced, rec1?.via], [200, ['go/' + A19c], 'free', true, A19c], '24d-force-go-free 安全点切进 go-free 池（billing=free、forced=true、via=A19c）');
      fx.resetHits();
      t.eq([(await fx.ask(G19c, { session: s1, messages: LOOP_OPEN })).status, fx.seq()], [200, ['go/' + A19c]], '24d-force-go-free 已绑免费池工具循环续接 A19c');
      await fx.manage('force=1', { post: true, body: { session: id1, model: '' } });
      fx.resetHits();
      t.eq([(await fx.ask(G19c, { session: s1, messages: LOOP_DONE })).status, fx.seq()], [200, ['main/' + G19c]], '24d-force-go-free 取消强制后安全点回到 glm-5.4');

      // 会话 2：先走 glm-5.4，强制 go-free 后遇到未结束工具循环 → 退让留 glm-5.4（200 无 400），下一安全点切进 A19c
      const s2 = sid();
      fx.resetHits();
      t.eq((await fx.ask(G19c, { session: s2 })).status, 200, '24d-force-go-free s2 初始走 glm-5.4');
      await delay(30);
      const id2 = (await fx.state()).sessions.find(s => s.cliId === s2.toLowerCase())?.id;
      await fx.manage('force=1', { post: true, body: { session: id2, model: 'go-free' } });
      fx.resetHits();
      t.eq([(await fx.ask(G19c, { session: s2, messages: LOOP_OPEN })).status, fx.seq()], [200, ['main/' + G19c]], '24d-force-go-free 工具循环中强制 go-free 退让等安全点（200 不报 400）');
      fx.resetHits();
      t.eq([(await fx.ask(G19c, { session: s2, messages: LOOP_DONE })).status, fx.seq()], [200, ['go/' + A19c]], '24d-force-go-free s2 到安全点后切进 A19c');
    } finally { await fx.close(); }
  }

  {
    const fx = await createGoFreeFixture('24h-caps-and-fallback');
    try {
      fx.setClock('12:00:00');
      fx.setCatalog([pf19c(A19c), pf19c(B19c)]);
      await fx.boot({ over: { fallbacks: { [GLM]: [KIMI] } }, waitEligible: 2 });
      const gf = (await fx.state()).routing?.goFree;
      const candA = gf?.candidates?.find(c => c.id === A19c);
      t.eq([candA?.vision, candA?.reasoning, typeof candA?.structuredOutput, (candA?.maxOutput || 0) > 0],
        [false, true, 'boolean', true], '24h candidates 透出 vision / reasoning / structuredOutput / maxOutput');
      const dash = await (await fetch(fx.relay + '/__relay_proxy_recent', { headers: { authorization: ADMIN_AUTH } })).text();
      t.ok(dash.includes('<span class="gfc">纯文本</span>') && dash.includes('<span class="gfc">思考</span>'), '24h 看板能力列渲染 纯文本 / 思考 标签');

      const imgMsg = [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }];
      fx.resetHits();
      const rNoFb = await fx.ask(V19c, { messages: imgMsg });
      await delay(30);
      const recNoFb = (await fx.recent())[0];
      t.eq([rNoFb.status, rNoFb.headers.get('x-relay-proxy-reject'), recNoFb?.reason], [400, 'go-free-incompatible', 'go-free-incompatible (vision)'], '24h 无兜底时带图请求返回 400 并透传 (vision) 子原因');
      t.ok((rNoFb.json?.error?.message || '').includes('vision'), '24h 400 响应正文含 vision');

      await fx.boot({ over: { fallbacks: { 'go-free': ['MiniMax-M3.1-Flash'], [GLM]: [KIMI] } }, waitEligible: 2 });
      fx.resetHits();
      const rImgFb = await fx.ask(V19c, { messages: imgMsg });
      await delay(30);
      const recImgFb = (await fx.recent())[0];
      t.eq([rImgFb.status, fx.seq(), recImgFb?.billing || ''], [200, ['main/MiniMax-M3.1-Flash'], ''], '24h go-free 带图不兼容时自动兜底 MiniMax-M3.1-Flash（非免费计费）');
      t.ok((recImgFb?.reason || '').includes('vision'), '24h 兜底记录保留 (vision) 触发原因');

      fx.on(h => h.site === 'go' ? { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } } : undefined);
      fx.resetHits();
      const r429Fb = await fx.ask(V19c);
      t.eq([r429Fb.status, fx.seq()], [200, ['go/' + A19c, 'go/' + B19c, 'main/MiniMax-M3.1-Flash']], '24h go-free 候选全 429 时继续兜底 MiniMax-M3.1-Flash');
      fx.on(null);
    } finally { await fx.close(); }
  }

  {
    const fx = await createGoFreeFixture('25c-opencode-efforts');
    try {
      fx.setClock('12:00:00');
      const paidItem = (id, effort) => ({
        id, type: 'chat',
        cost: { text: { input: { price: 0.3 }, output: { price: 1.2 } } },
        limit: { context: 1048576, output: 131072 },
        capabilities: { tools: { supported: true }, reasoning: { supported: true, ...(effort ? { effort } : {}) } },
        go: { monthly_usage: { go: 15 }, training: false, zdr: true },
      });
      const freeLeader = { ...pf19c(A19c), capabilities: { ...pf19c(A19c).capabilities, reasoning: { supported: true, effort: ['low', 'high', 'max'] } } };
      fx.setCatalog([
        freeLeader,
        paidItem('deepseek-v4.1-flash', ['low', 'high', 'max']),
        paidItem('kimi-k3.2-flash', ['low', 'high', 'max']),
        paidItem('glm-5.4', ['low', 'high', 'max']),
        paidItem('minimax-m3.1-flash', ['low', 'medium', 'high', 'xhigh', 'max']),
      ]);
      await fx.boot({ over: { primary_models: ['kimi-k3.2-flash', 'glm-5.4', 'MiniMax-M3.1-Flash', 'glm-5.3-flash'], fallbacks: { [GLM]: [K19c] } }, waitEligible: 1 });
      const fmMap = Object.fromEntries(((await fx.state()).forceModels || []).map(m => [m.as, m.efforts]));
      t.eq(fmMap['deepseek-v4.1-flash'], ['low', 'high', 'max'], '25c deepseek-v4.1-flash 按 OpenCode 目录 3 档');
      t.eq(fmMap['kimi-k3.2-flash'], ['low', 'high', 'max'], '25c new-api kimi-k3.2-flash 按 OpenCode 同名模型 3 档');
      t.eq(fmMap['glm-5.4'], ['low', 'high', 'max'], '25c new-api glm-5.4 按 OpenCode 同名模型 3 档');
      t.eq(fmMap['MiniMax-M3.1-Flash'], ['low', 'medium', 'high', 'xhigh', 'max'], '25c new-api MiniMax-M3.1-Flash 按 OpenCode 目录 5 档');
      t.eq(fmMap['glm-5.3-flash'], ['low', 'medium', 'high', 'xhigh', 'max'], '25c OpenCode 未返回的模型兜底 5 档');
      t.eq(fmMap['go-free'], ['low', 'high', 'max'], '25c go-free 跟随当前首选 leader 的思考档位');

      const s1 = sid();
      await fx.ask(G19c, { session: s1 });
      await delay(30);
      const id1 = (await fx.state()).sessions.find(s => s.cliId === s1.toLowerCase())?.id;
      const rKBadX = await fx.manage('force=1', { post: true, body: { session: id1, model: 'kimi-k3.2-flash', effort: 'xhigh' } });
      const rKBadM = await fx.manage('force=1', { post: true, body: { session: id1, model: 'kimi-k3.2-flash', effort: 'medium' } });
      const rKOk = await fx.manage('force=1', { post: true, body: { session: id1, model: 'kimi-k3.2-flash', effort: 'high' } });
      const rMOk = await fx.manage('force=1', { post: true, body: { session: id1, model: 'MiniMax-M3.1-Flash', effort: 'xhigh' } });
      t.eq([rKBadX.status, rKBadM.status, rKOk.status, rMOk.status], [400, 400, 200, 200], '25c POST ?force=1 按 OpenCode 档位校验 kimi 3 档 / minimax 5 档');

      // model_capabilities.efforts 覆盖 OpenCode 目录
      await fx.boot({ over: { primary_models: ['kimi-k3.2-flash', 'glm-5.4'], model_capabilities: { 'kimi-k3.2-flash@new-api': { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } } }, waitEligible: 1 });
      await fx.ask(G19c, { session: s1 });
      await delay(30);
      const id2 = (await fx.state()).sessions.find(s => s.cliId === s1.toLowerCase())?.id;
      const rOverride = await fx.manage('force=1', { post: true, body: { session: id2, model: 'kimi-k3.2-flash', effort: 'xhigh' } });
      t.eq([rOverride.status, rOverride.json?.effort], [200, 'xhigh'], '25c model_capabilities.efforts 覆盖 OpenCode 3 档允许 xhigh');

      // go-free 首选未声明 reasoning.effort 时兜底 5 档
      fx.setCatalog([pf19c(A19c), paidItem('kimi-k3.2-flash', ['low', 'high', 'max'])]);
      await fx.boot({ over: { primary_models: ['kimi-k3.2-flash'] }, waitEligible: 1 });
      const fmNoEff = Object.fromEntries(((await fx.state()).forceModels || []).map(m => [m.as, m.efforts]));
      t.eq(fmNoEff['go-free'], ['low', 'medium', 'high', 'xhigh', 'max'], '25c go-free 首选省略 reasoning.effort 时兜底 5 档');

      // go_free.enabled=false 时看板懒加载 refreshGoEfforts
      fx.setCatalog([
        paidItem('deepseek-v4.1-flash', ['low', 'high', 'max']),
        paidItem('kimi-k3.2-flash', ['low', 'high', 'max']),
        paidItem('minimax-m3.1-flash', ['low', 'medium', 'high', 'xhigh', 'max']),
      ]);
      await fx.boot({ over: { go_free: { enabled: false }, primary_models: ['kimi-k3.2-flash', 'MiniMax-M3.1-Flash', 'glm-5.3-flash'] } });
      fx.resetHits();
      await fx.state();
      t.ok(await waitUntil(async () => {
        const map = Object.fromEntries(((await fx.state()).forceModels || []).map(m => [m.as, m.efforts]));
        return JSON.stringify(map['kimi-k3.2-flash']) === '["low","high","max"]' && JSON.stringify(map['deepseek-v4.1-flash']) === '["low","high","max"]';
      }, { timeoutMs: 6000 }), '25c go_free 关闭时 ?json=1 懒加载 OpenCode 目录并填充 3 档');
      const lazyMap = Object.fromEntries(((await fx.state()).forceModels || []).map(m => [m.as, m.efforts]));
      t.eq([lazyMap['MiniMax-M3.1-Flash'], lazyMap['glm-5.3-flash'], fx.catalogHits.length], [['low', 'medium', 'high', 'xhigh', 'max'], ['low', 'medium', 'high', 'xhigh', 'max'], 1], '25c 懒加载只请求 1 次目录且未返回模型兜底 5 档');
    } finally { await fx.close(); }
  }

  await runGoChatCandidates(t);
  await testFreeChat(t);
  console.log(`PASS=${t.n} FAIL=0`);
} finally {
  await mock.close();
  sb.rm();
}
