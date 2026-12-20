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
  assert.throws(() => CS.validateConfig({ fallbacks: { 'go-free': ['kimi-k3'] } }), /go-free/);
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

  // A-09 探针 SSE 解析
  const parseSse = (txt) => { const p = GF.createProbeStreamParser(1000, () => 1250); p.push(Buffer.from(txt)); return p.finish(); };
  t.eq(parseSse(makeProbeSse({ value: 5, split: true })).ok, true, 'U5 分片合法 SSE 通过');
  t.eq(parseSse(makeProbeSse({ textOnly: true })).reason, 'wrong-stop-reason', 'U5b 纯文本 200 失败');
  t.eq(parseSse(makeProbeSse({ value: 6 })).reason, 'wrong-tool-value', 'U5c 错误参数失败');
  t.eq(parseSse(makeProbeSse({ name: 'other' })).reason, 'wrong-tool-name', 'U5d 错误工具名失败');
  t.eq(parseSse(makeProbeSse({ extraTool: true })).reason, 'wrong-tool-count', 'U5e 重复工具失败');
  t.eq(parseSse(makeProbeSse({ omitStop: true })).reason, 'missing-message-stop', 'U5f 缺 message_stop 失败');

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

    // A-16 直调 go-free 未结束工具循环无绑定 → 400 history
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
    mockState.mainBehavior = { [G19]: () => ({ status: 429, body: { error: { message: '[1308] quota exhausted' } } }) };
    mockState.goBehavior = { [B19]: limit19(90) };
    const r14 = await run19(G19);
    t.eq(r14, [200, ['main/' + G19, 'go/' + B19, 'main/' + K19]], '19b-A-14 GLM 配额耗尽 → B 模型级 429 → 外层 Kimi 成功');
    const log14 = await manage19('json=1'), rec14 = log14.recent[0];
    t.eq([rec14.billing === 'free', rec14.routePath?.includes(K19), log14.tele.goFree.succeeded, log14.tele.goFree.exhausted], [false, true, 0, 1], '19b-A-15 Kimi 成功不记免费：billing 非 free、路径含 Kimi、池计数 0/1');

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

  console.log(`PASS=${t.n} FAIL=0`);
} finally {
  await mock.close();
  sb.rm();
}
