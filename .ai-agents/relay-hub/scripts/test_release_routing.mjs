// test_release_routing.mjs — 2026-12-17c 收口计划的 Mock 验收矩阵 M01–M34（docs/2026-12-17-relay-core-routing-release-plan.md §8）。
// 全部是本地假上游（new-api 主站、opencode）+ 假时钟 + 假 key：不连真实服务、不调用任何生产 key、不消耗真实额度。
// 查的是真正发到上游的请求（provider、wire model、请求体、次数、顺序）、状态码、会话绑定和统计，不只看 200。
//   A 模型路由与兜底（M01–M11）   B 高峰期分流（M12–M20）   C 优先级与夜间（M21–M30）   D 并发 / 断开 / 未验证 / 状态与管理端（M31–M34）
//   E 2026-12-17c 最小发布回归（C03 / C05–C08 / C10 / C12–C14）   F 2026-12-17d 上线阻断项回归（D03 / D04 有效应答才确认绑定；D05 / D06 真实尝试次数与预算）
//   G 2026-12-17e 最小发布回归（E01 / E02 统一路由硬约束；E05 / E06 key 池热加载一致性；E07 统一最终发送准入；E08–E10 有效应答才算回探成功）
//   H 2026-12-17f 最小修复回归（H04–H06：这个请求不再选的 key —— half-open 回探、额度错误后的 key 轮换都遵守，别的请求照常回探）
// 真实模型的能力、真实 Claude Code 的昼夜切换不在这里（R18 等按计划暂缓，由用户上线后在日常使用里验证）；这里通过只说明路由和协议结构转发是对的。
// 用法：在 scripts 下执行 node test_release_routing.mjs（约 1 分钟；端口随机，临时目录在 %TEMP%\ai\<当天>\relay-release-routing 下，全过才自己清掉）。
//       环境变量 RELAY_MATRIX_ONLY=AC 只跑某几段（排查用；每一段都从重新启动代理副本开始，互不依赖）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, randomFillSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_AUTH, ADMIN_USER, adminConfig, basicAuth, call, fakeClock, freePort, health, readBody, sandbox, serve, sid, startProxy, waitUntil, tally, FRESH, SINGLE, LOOP_OPEN, LOOP_DONE, text } from './lib/relay-test-kit.mjs';
import { createGoFreeFixture, catalogItem, publicFree, GF_Q, GF_V, GF_A, GF_B, GF_GLM, GF_KIMI, GF_FLASH, GF_M4 } from './lib/go-free-19b-kit.mjs';

const sb = sandbox('relay-release-routing');
const clock = fakeClock(sb.write), nowFile = path.join(sb.dir, 'now');
let nowMs = 0;
const T = tally(); const { ok, eq } = T;
const FLASH = 'deepseek-v4.1-flash', GLM = 'glm-5.4', KIMI = 'kimi-k3', M4 = 'minimax-m4', M31 = 'minimax-m3.1-flash', G53 = 'glm-5.3-flash';
const sha256 = id => createHash('sha256').update(String(id).toLowerCase()).digest('hex');
const sha12 = id => sha256(id).slice(0, 12);
const ADMIN = { authorization: ADMIN_AUTH };
const CHAINS = { [GLM]: [KIMI], [KIMI]: [GLM], [M31]: [G53] };   // 生产有效配置（计划 §6.1）：glm ↔ kimi 双向、M3.1 Flash → GLM-5.3 Flash，没有 minimax-m4
const KEYS = [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'a' }, { key: 'main-3333', group: 'b' }];

// ---- 假上游 ----
// acts[provider|模型] = 这类请求的回法：'ok'（默认）| '429'（额度 2056）| '429rate'（非额度 429）| '400' | '403auth'（真鉴权 403）| '500' | '403c'（并发限流）| 'hold' | 'sse-hold'；
// 写成数组 = 每来一个请求用一项（用完最后一项保持）
const acts = {}, hits = { 'new-api': [], opencode: [] }, probes = { 'new-api': [], opencode: [] }, held = [];
const ERR = { 429: [429, '{"error":{"message":"[2056] Token Plan 用量上限"}}'], '429rate': [429, '{"error":{"message":"Too many requests, slow down"}}'], 400: [400, '{"error":{"message":"bad request"}}'],
  '401': [401, '{"error":{"message":"invalid token"}}'], 503: [503, '{"error":{"message":"no available channel"}}'],
  '403auth': [403, '{"error":{"message":"Forbidden"}}'], 500: [500, '{"error":{"message":"internal"}}'], '403c': [403, '{"error":{"message":"You have reached your concurrent request limit"}}'], '411stream': [411, '{"error":{"message":"length required"}}'] };
const SSE_HEAD = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const SSE_TAIL = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const SSE_ODD = {                                          // 2026-12-17d D04：几种"不算有效起始应答"的流式开头。第二项 = 发完这一段就停住、等测试把连接掐断；false = 发完就正常 end
  'sse-ev-cut': ['event: message_start\n', true],                       // 只有 event 行：没有 data，也没有空行
  'sse-badjson': ['event: message_start\ndata: {"type":"message_start","message":\n\n', false],            // 事件是完整的（空行结束），但 data 不是合法 JSON
  'sse-noblank-cut': ['event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n', true],    // JSON 合法，但没有空行结束就断线
  'sse-noblank-end': ['event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n', false],   // JSON 合法，没有空行结束、HTTP 正常 end
  'sse-start-cut': [SSE_HEAD, true],                                   // 完整有效的 message_start 之后断流
};
const cutEntry = (name, h, res) => ({ name, h, res, cut: () => { if (!res.destroyed) res.destroy(); }, end: () => { if (!res.destroyed) res.destroy(); } });
const actOf = key => { const a = acts[key]; return Array.isArray(a) ? (a.length > 1 ? a.shift() : a[0]) : a || 'ok'; };   // 取一个回法（没设 = ok）
const bearer = req => String(req.headers.authorization || '').replace(/^Bearer /, '');
const makeMock = name => serve(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) {
    probes[name].push(req.url); req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.method === 'GET' ? '{"data":[]}' : '{}'); return;
  }
  if (req.method !== 'POST') {                           // 非 Anthropic 格式（forwardPlain）：可控制回法、也记进 hits 供计数
    req.resume();
    hits[name].push({ at: Date.now(), path: req.url, model: '(plain)', method: req.method, auth: req.headers.authorization });
    const what = actOf(name + '|plain');
    if (ERR[what]) { res.writeHead(ERR[what][0], { 'content-type': 'application/json' }); res.end(ERR[what][1]); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return;
  }
  if (acts[name + '|early']) {                           // 2026-12-17e：请求头一到就回 400、不等请求体（上传还在进行中代理就拿到了上游的错误；请求体照读照丢）
    hits[name].push({ at: Date.now(), path: req.url, model: '(early)', auth: req.headers.authorization });
    req.resume(); res.writeHead(400, { 'content-type': 'application/json' }); res.end(ERR[400][1]); return;
  }
  let r; try { r = await readBody(req); } catch { return; }
  const body = r.json || {}, h = { at: Date.now(), path: req.url, model: body.model, messages: body.messages, maxTokens: body.max_tokens, system: body.system, tools: body.tools, body, auth: req.headers.authorization, session: req.headers['x-claude-code-session-id'] };
  hits[name].push(h);
  const kAct = name + '|' + body.model + '|' + bearer(req), mAct = name + '|' + body.model;   // 按指名的 key 写的回法优先（2026-12-17e），其次是按模型的
  const what = actOf(acts[kAct] !== undefined ? kAct : mAct);
  if (ERR[what]) { res.writeHead(ERR[what][0], { 'content-type': 'application/json' }); res.end(ERR[what][1]); return; }
  if (what === 'partial429') {                           // 错误应答读到一半上游断开 → readAll 抛 upstream-aborted
    res.writeHead(429, { 'content-type': 'application/json', 'content-length': '100' });
    res.write('{"error":{"message":"[2056]');
    setTimeout(() => { try { res.destroy(); } catch { /* ignore */ } }, 20);
    return;
  }
  if (what === 'trunc-hold') {                           // 非流式（2026-12-17d D03）：200 响应头 + 半截 JSON 就停住（Content-Length 比实际发的大），等测试把连接掐断
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' });
    res.write('{"ok":tr');
    held.push(cutEntry(name, h, res)); return;
  }
  if (SSE_ODD[what]) {                                   // 流式的几种"不算有效 message_start"的开头（2026-12-17d D04）
    const [piece, cut] = SSE_ODD[what];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (cut) { res.write(piece); held.push(cutEntry(name, h, res)); } else res.end(piece);
    return;
  }
  if (what === 'sse') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(SSE_HEAD + SSE_TAIL); return; }
  if (what === 'hold') { held.push({ name, h, res, end: () => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); } }, fail: (status, body) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); } } }); return; }   // fail = 放行时回一个错误（2026-12-17e）
  if (what === 'sse-hold') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(SSE_HEAD); held.push({ name, h, res, end: () => { if (!res.destroyed) res.end(SSE_TAIL); } }); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, model: body.model, usage: { input_tokens: 10, output_tokens: 2 } }));
});
const MAIN = await makeMock('new-api'), OPEN = await makeMock('opencode');
const port = await freePort(), relay = 'http://127.0.0.1:' + port;
const mainKeys = sb.write('main.json', { keys: KEYS, allow: ['client'] });
const baseCfg = {
  upstream: MAIN.url, port, max_concurrent: 0, retry_waits_ms: [], night_opencode_enabled: false, claude_session_routing: true,
  key_pool_file: mainKeys, log_file: sb.dir + '/proxy.log', ...adminConfig(),
  model_upstreams: { opencode: { base_url: OPEN.url + '/go', models: [FLASH], token_file: sb.write('go.token', 'alt-1234') } },
};
let proc = null, cfg = null;
const clearRuns = () => { for (const k of Object.keys(hits)) { hits[k].length = 0; probes[k].length = 0; } for (const k of Object.keys(acts)) delete acts[k]; held.length = 0; };
const boot = async (extra = {}, ready) => {              // ready = 自己判"起好了"（默认等健康检查 ok；没配管理口令的那次启动健康检查是 403）
  await proc?.stop();
  clearRuns();
  cfg = { ...baseCfg, ...extra };
  sb.write('relay-proxy.config.json', cfg);
  proc = await startProxy(sb.script, relay, { args: clock.args, ready });
};
const settle = async pred => waitUntil(async () => pred(await health(relay)), { timeoutMs: 9000, stepMs: 100 });   // 等热加载落定（时钟是假的，这里的超时走真实时间）
const reconfig = async patch => {
  const before = (await H()).config.reloads;
  cfg = { ...cfg, ...patch };
  sb.write('relay-proxy.config.json', cfg);
  if (!(await settle(h => h.config.reloads > before && h.config.state === 'ok'))) throw Error('hot reload failed: ' + JSON.stringify((await H()).config));
};
// 写一份不合法的配置：必须被拒绝（状态 invalid、错误文字对得上、内存里还是原来那一份），然后把原来的配置写回去
const reconfigBad = async (patch, re, what) => {
  const was = cfg, before = (await H()).config.reloads, good = (await H()).fallbacks;
  sb.write('relay-proxy.config.json', { ...cfg, ...patch });
  if (!(await settle(h => h.config.state === 'invalid'))) throw Error('config should be rejected: ' + JSON.stringify((await H()).config));
  const h = await H();
  ok(re.test(h.config.error), what + '：错误文字说清楚了原因');
  eq([h.config.reloads, h.fallbacks], [before, good], what + '：被拒的配置没有半生效（reloads 不加，内存里还是原来那份兜底链）');
  sb.write('relay-proxy.config.json', was);
  if (!(await settle(x => x.config.state === 'ok' && x.config.reloads > before))) throw Error('restore failed: ' + JSON.stringify((await H()).config));
};
const setT = async (hm, day = 17) => { await delay(40); nowMs = Number(clock.set(hm, day)); };   // 让上一条应答的收尾（记 lastCompleted）先落定再拨表
const bump = ms => { nowMs += ms; fs.writeFileSync(nowFile, String(nowMs)); };                  // 在退避 / 排队这些真实等待里把假时钟往前拨
const H = () => health(relay);
const state = async () => (await fetch(relay + '/__relay_proxy_recent?json=1', { headers: { ...ADMIN, connection: 'close' } })).json();
const post = (p, body) => fetch(relay + p, { method: 'POST', headers: { 'content-type': 'application/json', ...ADMIN, connection: 'close' }, body: JSON.stringify(body) });
const recent = async () => (await state()).recent;
const row = async id => (await state()).sessions.find(s => s.id === sha12(id));
const reset = async () => { const r = await post('/__relay_proxy_recent?reset=1', {}); if (r.status !== 200) throw Error('reset failed ' + r.status); };
const req = (model, messages = FRESH, extra = {}) => ({ model, max_tokens: 256, messages, ...extra });
const up = r => r.headers.get('x-relay-proxy-upstream'), viaHeader = r => r.headers.get('x-relay-proxy-model');
const total = name => hits[name].length, since = (name, n) => hits[name].slice(n).map(h => h.model);   // since = 第 n 个请求之后主站 / opencode 收到的模型顺序
const seq = (name, n) => hits[name].slice(n).map(h => h.auth.replace(/^Bearer /, '') + ':' + h.model);   // 同上，连用的是哪把 key 一起写（断言失败时一眼看得出顺序）
const clearAct = model => { delete acts['new-api|' + model]; delete acts['opencode|' + model]; };
const TOOL_STEP = [...LOOP_OPEN, { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_02', name: 'Read', input: { file_path: 'b.txt' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_02', content: 'next' }] }];   // 工具循环又走了一步（仍然是最后一条带 tool_result）
const noNewApi = async (n, what) => eq(total('new-api'), n, what);

const ONLY = (process.env.RELAY_MATRIX_ONLY || 'ABCDEFGH').toUpperCase().split('');   // 只跑哪几段（排查用）；默认全跑
let failed = false;
try {
  // ================= A 模型路由与兜底（M01–M11） =================
  console.log('=== A ===');
  if (ONLY.includes('A')) {
  await setT('12:30:00');                                  // 周四午休：不是高峰、不是夜间
  await boot({ fallbacks: CHAINS });
  { const h = await H(), pk = h.routing.rules.find(r => r.id === 'weekday-peak'), ns = h.routing.rules.find(r => r.id === 'night-switch');
    eq([h.ok, h.build, h.fallbacks, Object.keys(h.routing.chains).sort(), Object.entries(CHAINS).map(([k, v]) => [k, h.routing.chains[k]])], [true, '2026-12-23c', CHAINS, [M31, KIMI, GLM, G53].sort(), Object.entries(CHAINS).map(([k, v]) => [k, v])], 'M01 双向兜底（glm-5.4 → kimi-k3、kimi-k3 → glm-5.4）+ M3.1 Flash → GLM-5.3 Flash 的配置加载成功；没有 minimax-m4 的兜底链（routing.chains 另列了链成员 glm-5.3-flash 自己那一条 = 空，给手动强制推导用）');
    eq(h.routing.rules.filter(r => r.phase === 'intent').map(r => [r.id, r.priority]), [['night-switch', 1000], ['weekday-peak', 900], ['manual-force', 800], ['existing-binding', 700], ['requested-model', 0]], 'M01b 规则表（健康检查 routing.rules）：夜间 1000、高峰分流 900、手动指定 800、已有绑定 700、原始模型 0');
    eq([pk.enabled, pk.switch, ns.switch, h.routing.rules.find(r => r.id === 'peak-glm-exhausted')?.enabled], [true, { mode: 'prefer-safe', idleMinutes: 10, forceAfterSeconds: null }, { mode: 'force', idleMinutes: 0, forceAfterSeconds: 300 }, false], 'M01c 高峰规则 prefer-safe / 10 分钟 / 不强制；夜间规则 force / 300 秒；peak-glm-exhausted（GLM 限额退回 Flash）停用'); }
  await reconfig({ fallbacks: { ...CHAINS, [M31]: [G53, M4] } });
  eq((await H()).fallbacks[M31], [G53, M4], 'M01d 兜底链热加载：改了就生效');
  await reconfigBad({ fallbacks: { ...CHAINS, [GLM]: [KIMI, GLM] } }, /不能指向自己/, 'M01e 兜底链指向自己');
  await reconfigBad({ fallbacks: { ...CHAINS, [GLM]: [KIMI, 'Kimi-K3'] } }, /重复/, 'M01f 兜底链里归一后重复的候选');
  await reconfig({ fallbacks: CHAINS });
  { const s = sid(); const r = await call(relay, req(M4), { session: s });
    eq([r.status, up(r), viaHeader(r), since('new-api', 0)], [200, 'new-api', null, [M4]], 'M02 MiniMax M4 正常请求：直接发主站的 M4（配置里没有它的兜底链）');
    acts['new-api|' + M4] = '429';
    const n0 = total('new-api');
    const r2 = await call(relay, req(M4), { session: sid() });
    eq([r2.status, up(r2), since('new-api', n0), since('new-api', n0).filter(m => m === GLM || m === KIMI).length], [429, 'new-api', [M4, M4, M4], 0], 'M02b M4 额度耗尽：三把 key 各试一次（换 key 保留）后把 429 交回；GLM / Kimi 一次都没调（旧兜底链已删）');
    eq(new Set(hits['new-api'].slice(n0).map(h => h.auth)).size, 3, 'M02c M4 额度耗尽时三把 key 轮着试了（不是一把 key 打三次）'); }
  clearAct(M4); await reset();
  { acts['new-api|' + GLM] = ['429', 'ok'];
    const n0 = total('new-api');
    const r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'new-api', null, [GLM, GLM]], 'M03 GLM 第一把 key 报额度错误：换一把 key 成功，仍由 GLM 应答');
    eq((await recent())[0].switches, 1, 'M03b 记录里换 key 1 次'); }
  clearAct(GLM); await reset();
  { acts['new-api|' + GLM] = '429';
    const s = sid(), n0 = total('new-api');
    const r = await call(relay, req(GLM), { session: s });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'new-api', KIMI, [GLM, GLM, GLM, KIMI]], 'M04 GLM 所有 key 都报额度错误 → 兜底 Kimi 成功（GLM → Kimi，每个模型只走一遍）');
    eq([hits['new-api'].at(-1).model, (await row(s))?.model, (await recent())[0].via], [KIMI, KIMI, KIMI], 'M04b 同一个会话记的是实际应答的模型 kimi（会话统计、最近记录都记在 kimi 上）');
    const r2 = await call(relay, req(GLM, LOOP_DONE), { session: s });
    eq([r2.status, viaHeader(r2), since('new-api', n0).slice(4)], [200, KIMI, [KIMI]], 'M04c 同一会话的下一条请求（GLM 还在熔断里）：继续由 Kimi 应答，没有回头乱打 GLM'); }
  clearAct(GLM); await reset();
  await reconfig({ retry_waits_ms: [100, 200] });          // 并发限流的本地退避：100ms、200ms（真实时间）
  { acts['new-api|' + KIMI] = ['403c', 'ok'];
    const n0 = total('new-api');
    const r = await call(relay, req(KIMI), { session: sid() });
    const got = hits['new-api'].slice(n0);
    eq([r.status, viaHeader(r), got.map(h => h.model), (await H()).keyPool.keys.every(k => k.state === 'active'), (await recent())[0].reason], [200, null, [KIMI, KIMI], true, '并发限流'], 'M05 Kimi 第一次 403 并发限流 → 本地退避后重试成功：只有 Kimi（GLM 0 次）；key 没有被熔断（并发限流不算额度耗尽）');
    ok(got[1].at - got[0].at >= 95, `M05b 退避了 100ms 才重试（两次相隔 ${got[1].at - got[0].at}ms）`);
    eq([(await recent())[0].attempts, (await H()).keyPool.keys.every(k => k.state === 'active')], [2, true], 'M05c 记录里 attempts = 2；之后 key 仍然全部可用（没有长时间熔断）');
  }
  clearAct(KIMI);
  { acts['new-api|' + KIMI] = '403c';
    const n0 = total('new-api');
    const r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, viaHeader(r), up(r), since('new-api', n0)], [200, GLM, 'new-api', [KIMI, KIMI, KIMI, GLM]], 'M06 Kimi 持续 403 并发限流：退避 100ms、200ms 都重试失败（共 3 次）→ 本地重试耗尽后换 GLM，GLM 成功；客户端拿到 200（不是 403 / 429）');
    eq([(await recent())[0].status, (await recent())[0].reason], [200, '并发限流'], 'M06b 最近记录：200，说明里写并发限流（看得出是并发限流后退到 GLM 的）'); }
  clearAct(KIMI); await reset();
  // M07：总预算较短时提前把机会让给下一层（预算按假时钟算：退避是真实等待，这里在等待里拨表）
  await reconfig({ retry_waits_ms: [500, 1000, 2000], retry_budget_ms: 13000 });
  { acts['new-api|' + KIMI] = '403c';
    const n0 = total('new-api');
    const p = call(relay, req(KIMI), { session: sid() }); p.catch(() => {});
    ok(!!(await waitUntil(() => total('new-api') === n0 + 1, { timeoutMs: 3000, stepMs: 5 })), 'M07 第一次 403 并发限流已到');
    // 等代理真的决定退避并写进日志（"重试第 1 次，休眠 500ms"）以后再拨表：不然拨表可能抢在它的决策前面，变成"一次都不退避"
    ok(!!(await waitUntil(() => fs.readFileSync(sb.dir + '/proxy.log', 'utf8').includes('403-concurrent POST /v1/messages?beta=true → 重试第 1 次，休眠 500ms'), { timeoutMs: 3000, stepMs: 5 })), 'M07a 代理决定本地退避 500ms');
    bump(4000);                                            // 退避的这段时间里（按代理的时钟）已经过去 4 秒
    const r = await p;
    eq([r.status, viaHeader(r), since('new-api', n0)], [200, GLM, [KIMI, KIMI, GLM]], 'M07b 剩余预算 13s − 4s，再退避 1000ms 就挤掉留给下一层的 10s → 不再等，直接换 GLM（Kimi 只试了 2 次）');
    eq((await recent())[0].reason, '并发限流', 'M07c 最近记录的说明'); }
  clearAct(KIMI); await reset();
  await reconfig({ retry_waits_ms: [500, 1000], retry_budget_ms: 10000 });
  { acts['new-api|' + KIMI] = '403c';
    const n0 = total('new-api'), t = Date.now();
    const r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, viaHeader(r), since('new-api', n0), Date.now() - t < 400], [200, GLM, [KIMI, GLM], true], 'M07d 预算只有 10s（正好是留给下一层的量）：第一次 403 后一次也不退避，立刻换 GLM'); }
  clearAct(KIMI); await reset();
  await reconfig({ retry_waits_ms: [] });
  { acts['new-api|' + KIMI] = '429';
    const n0 = total('new-api');
    const r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, viaHeader(r), since('new-api', n0)], [200, GLM, [KIMI, KIMI, KIMI, GLM]], 'M08 Kimi 额度耗尽：先换同一模型的 key（三把各一次），再兜底到 GLM'); }
  clearAct(KIMI); await reset();
  { acts['new-api|' + GLM] = '429'; acts['new-api|' + KIMI] = '429';
    const n0 = total('new-api');
    const r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, up(r), since('new-api', n0)], [429, 'new-api', [GLM, GLM, GLM, KIMI, KIMI, KIMI]], 'M09 从 GLM 起、GLM 和 Kimi 都额度耗尽：GLM 三次 → Kimi 三次 → 有界错误（最后一个上游报错 429）；没有 GLM → Kimi → GLM 的来回');
    }
  await reset();
  { acts['new-api|' + GLM] = '429'; acts['new-api|' + KIMI] = '429';
    const n0 = total('new-api');
    const r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, up(r), since('new-api', n0)], [429, 'new-api', [KIMI, KIMI, KIMI, GLM, GLM, GLM]], 'M09b 从 Kimi 起、两个模型都额度耗尽：Kimi 三次 → GLM 三次 → 429；同样没有绕回 Kimi'); }
  clearAct(GLM); clearAct(KIMI); await reset();
  { acts['new-api|' + M31] = '429';
    const n0 = total('new-api');
    const r = await call(relay, req(M31), { session: sid() });
    eq([r.status, viaHeader(r), since('new-api', n0)], [200, G53, [M31, M31, M31, G53]], 'M10 MiniMax M3.1 Flash 额度耗尽 → 兜底 GLM-5.3 Flash 成功；没有 Kimi / M4 / GLM-5.4');
    eq(hits['new-api'].slice(n0).at(-1).model, G53, 'M10b 发到主站的 wire model 是 glm-5.3-flash'); }
  clearAct(M31); await reset();
  for (const [what, status, name] of [['403auth', 403, '真鉴权 403'], ['400', 400, '普通 400'], ['429rate', 429, '非额度 429']]) {
    acts['new-api|' + GLM] = what;
    const n0 = total('new-api');
    const r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [status, 'new-api', null, [GLM]], `M11 GLM 回${name}：原样交回客户端（${status}），只打了这一次，不盲目跨到 Kimi`);
  }
  clearAct(GLM); await reset(); }

  // ================= B 高峰期分流（M12–M20） =================
  console.log('=== B ===');
  if (ONLY.includes('B')) {
  await boot({ fallbacks: CHAINS });
  await setT('10:00:00', 14);
  eq([up(await call(relay, req(FLASH), { session: sid() })), hits['new-api'].at(-1).model], ['new-api', GLM], 'M12 周一 10:00 高峰：新的 Flash 会话 → GLM-5.4（主站）');
  await setT('15:00:00', 18);
  eq([up(await call(relay, req(FLASH), { session: sid() })), hits['new-api'].at(-1).model], ['new-api', GLM], 'M12b 周五 15:00 高峰：新的 Flash 会话 → GLM');
  await setT('10:00:00', 19);
  eq([up(await call(relay, req(FLASH), { session: sid() })), hits.opencode.at(-1).model], ['opencode', FLASH], 'M12c 周六 10:00（同一时刻、不是工作日）：留在 Flash → OpenCode');
  await setT('15:00:00', 20);
  eq(up(await call(relay, req(FLASH), { session: sid() })), 'opencode', 'M12d 周日 15:00：留在 Flash → OpenCode');
  let bi = 0;
  for (const [hm, want] of [['08:59:59', 'opencode'], ['09:00:00', 'new-api'], ['11:59:59', 'new-api'], ['12:00:00', 'opencode'], ['13:59:59', 'opencode'], ['14:00:00', 'new-api'], ['17:59:59', 'new-api'], ['18:00:00', 'opencode']]) {
    await setT(hm, 17);
    const r = await call(relay, req(FLASH), { session: sid() });
    eq(up(r), want, `M13 高峰边界 ${hm}（左闭右开）→ ${want === 'new-api' ? 'GLM' : 'Flash'}`);
    bi++;
  }
  eq(bi, 8, 'M13b 八个边界时刻都测到了');
  await setT('13:59:59');
  const a = sid(), b = sid();
  eq([up(await call(relay, req(FLASH), { session: a })), up(await call(relay, req(FLASH), { session: b }))], ['opencode', 'opencode'], 'M14 午休末尾两个新 Flash 会话都留在 OpenCode（13:59:59 绑定）');
  await setT('14:09:58');                                  // 空闲 599 秒（已经在高峰窗里）
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: a });
    eq([r.status, up(r), since('new-api', n0)], [200, 'opencode', []], 'M14b 已有 Flash 会话空闲 599 秒、在安全点：不切，还是 Flash → OpenCode（主站一个请求都没收到）'); }
  await setT('14:09:59');                                  // 空闲正好 600 秒
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: b });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), hits['new-api'].at(-1).messages, hits['new-api'].at(-1).maxTokens], [200, 'new-api', GLM, [GLM], LOOP_DONE, 256], 'M14c 已有 Flash 会话空闲 600 秒整、在安全点：在下一条请求里迁到 GLM（同一个会话；请求体只有 model 换了，历史原样继承）');
    eq((await row(b))?.id, sha12(b), 'M14d 会话 ID 没变（继承原有会话）'); }
  await setT('13:59:59');
  const c = sid(), d = sid(), i = sid(), j = sid();
  for (const s of [c, d, i, j]) eq(up(await call(relay, req(FLASH), { session: s })), 'opencode', `午休末尾绑定 Flash → OpenCode（${s.slice(0, 8)}）`);
  await setT('14:10:00');
  acts['opencode|' + FLASH] = ['hold', 'ok'];
  const p1 = call(relay, req(FLASH, LOOP_OPEN), { session: c }); p1.catch(() => {});   // 工具循环中 → 让步留在 Flash（空闲满了也不切）
  ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'M15 会话 c 的一个请求在途（上游压着不应答）');
  await setT('15:10:00');                                  // 整整 60 分钟以后（还在高峰窗里），那个请求还在途
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: c });
    eq([r.status, up(r), since('new-api', n0)], [200, 'opencode', []], 'M15b 在途（active > 0）的 Flash 会话，哪怕持续运行 60 分钟：不主动切（空闲时间是在途就不算）；主站没有新请求'); }
  acts['opencode|' + FLASH] = 'ok'; held.shift().end();
  eq((await p1).status, 200, 'M15c 压着的那个请求照常完成');
  await setT('14:20:00');
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_OPEN), { session: d });
    eq([r.status, up(r), since('new-api', n0), (await row(d))?.deferred], [200, 'opencode', [], { rule: 'weekday-peak', reason: 'history', at: nowMs }], 'M16 已有 Flash 会话空闲满了、但最后一条是 tool_result（工具循环没结束）：继续 Flash，不因空闲误判安全点（会话列表里：分流等安全点：history）'); }
  await setT('14:21:00');
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: d });
    eq([r.status, up(r), since('new-api', n0), (await row(d))?.deferred], [200, 'opencode', [], undefined], 'M16b 这一轮结束了（安全点），可上一条请求 14:20 才完成、才空闲 1 分钟：空闲满 10 分钟和安全点要同时成立 → 还不迁；"分流等安全点"的标记已清掉'); }
  await setT('14:31:00');                                  // 14:21 那条（还是 Flash）完成以后满 10 分钟：空闲从最后一次请求结束算
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: d });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'new-api', GLM, [GLM]], 'M16c 空闲也满 10 分钟了、又在安全点：这时才迁到 GLM'); }
  await setT('17:50:00');
  const e = sid();
  { const r = await call(relay, req(FLASH), { session: e });
    eq([r.status, up(r), viaHeader(r)], [200, 'new-api', GLM], 'M17 17:50（高峰末尾）新 Flash 会话 → GLM'); }
  await setT('18:10:00');
  { const nOpen = hits.opencode.length, n0 = total('new-api');
    const r = await call(relay, req(FLASH, LOOP_DONE), { session: e });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), hits.opencode.length], [200, 'new-api', GLM, [GLM], nOpen], 'M17b 高峰结束（18:10）以后再请求：继续用 GLM（绑定保持，不切回 Flash、不让缓存失效）'); }
  await setT('10:00:00');
  { acts['new-api|' + GLM] = '429';
    const f = sid(), nOpen = hits.opencode.length, n0 = total('new-api');
    const r = await call(relay, req(FLASH), { session: f });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), hits.opencode.length], [200, 'new-api', KIMI, [GLM, GLM, GLM, KIMI], nOpen], 'M18 高峰期 GLM 全池额度耗尽：GLM → Kimi；Flash / OpenCode = 0（不再走"退回 DeepSeek"的特殊逻辑）');
    { const fr = (await recent())[0], fs2 = await row(f);
      eq([fs2?.model, fs2?.upstream, fr.model, fr.via, fr.requested, fr.upstream, fr.forced, /额度错误 2056/.test(fr.reason)], [KIMI, 'new-api', GLM, KIMI, FLASH, 'new-api', false, true], 'M18b 会话记在实际应答的 kimi 上；最近记录：请求的是 Flash、规则想要的（model）是 glm-5.4、实际答话的（via）是 kimi-k3、不是手动强制，说明里写额度错误'); }
    eq(((await row(f))?.calls), 1, 'M18c 这个会话记了 1 次调用（统计只记在实际应答的那一个请求上）');
    acts['new-api|' + GLM] = 'ok';
    await setT('10:06:00');                                // GLM 的熔断（300 秒）过了
    const r2 = await call(relay, req(FLASH, LOOP_DONE), { session: f });
    eq([r2.status, up(r2), viaHeader(r2), since('new-api', n0).slice(4)], [200, 'new-api', GLM, [GLM]], 'M18d GLM 恢复以后到了安全点：回到 GLM（时段分流想要的模型），不在工具循环里来回换');
    eq((await row(f))?.model, GLM, 'M18e 会话记的实际模型回到 glm'); }
  await reset();
  { const nG = total('new-api'), nO = hits.opencode.length;
    eq(up(await call(relay, req(FLASH), { session: sid(), agent: 'curl/8.5.0' })), 'opencode', 'M19 不是 Claude Code 的客户端（UA 不是 claude-cli）：不当作新 Flash 会话分流，留在 Flash → OpenCode');
    eq(up(await call(relay, req(FLASH))), 'opencode', 'M19b 没有合法会话 ID：不分流');
    const first = sid();
    { const n1 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: first });
      eq([up(r), viaHeader(r), since('new-api', n1)], ['opencode', null, []], 'M19c 第一次见到、但请求里已经有 assistant 回合的会话：不冒充新会话，保持原路由'); }
    eq([total('new-api'), hits.opencode.length], [nG, nO + 3], 'M19d 以上三种情况主站都没有新请求');
    const x4 = sid(), cc = await call(relay, req(FLASH), { session: x4, count: true });
    eq([cc.status, up(cc), hits.opencode.at(-1).path, (await state()).sessions.some(s => s.id === sha12(x4))], [200, 'opencode', '/go/v1/messages/count_tokens?beta=true', false], 'M19e count_tokens（高峰、新会话）：不替会话发起分流，走 Flash → OpenCode 的 count_tokens；不新建会话');
    eq([up(await call(relay, req(FLASH), { session: x4 })), since('new-api', nG)], ['new-api', [GLM]], 'M19f 计数之后第一条正式请求：会话还是新的 → 这时才分流到 GLM'); }
  await setT('13:59:00');
  const g = sid(), h20 = sid();
  for (const s of [g, h20]) eq(up(await call(relay, req(FLASH), { session: s })), 'opencode', `M20 午休末尾绑定 Flash（${s.slice(0, 8)}）`);
  await reconfig({ routing_rules: [{ id: 'weekday-peak', switch: { idleMinutes: 2 } }] });
  { const h = await H(); eq([h.routing.rules.find(r => r.id === 'weekday-peak').switch, h.sessionRouting.idleMinutes], [{ mode: 'prefer-safe', idleMinutes: 2, forceAfterSeconds: null }, 2], 'M20b 规则里把空闲门槛改成 2 分钟：健康检查里规则和有效值都是 2'); }
  await setT('14:00:59');
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: g });
    eq([up(r), since('new-api', n0)], ['opencode', []], 'M20c 门槛 2 分钟：空闲 119 秒 → 不迁'); }
  await setT('14:01:00');
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: h20 });
    eq([up(r), viaHeader(r), since('new-api', n0)], ['new-api', GLM, [GLM]], 'M20d 门槛 2 分钟：空闲 120 秒整 → 迁到 GLM（精确按规则阈值，不读旧的 10 分钟）'); }
  await reconfig({ routing_rules: [{ id: 'weekday-peak', switch: { idleMinutes: 0 } }] });
  await setT('14:05:00');
  { const n0 = total('new-api');
    { const r = await call(relay, req(FLASH, LOOP_DONE), { session: i });
      eq([r.status, up(r), viaHeader(r)], [200, 'new-api', GLM], 'M20e 门槛 0 分钟：不要求等待，安全点上直接迁'); }
    const r = await call(relay, req(FLASH, LOOP_OPEN), { session: j });
    eq([up(r), since('new-api', n0).filter(m => m === GLM).length, (await row(j))?.deferred?.reason], ['opencode', 1, 'history'], 'M20f 门槛 0 分钟、但还在工具循环里：仍然等安全点（0 只是不要求空闲，不是绕过安全点）'); }
  await reconfig({ routing_rules: [], claude_session_idle_minutes: 20 });
  eq((await H()).sessionRouting.idleMinutes, 20, 'M20g 旧字段 claude_session_idle_minutes = 20（没有规则覆盖时）：有效值跟着是 20');
  await reconfig({ claude_session_idle_minutes: 10 }); }

  // ================= C 优先级与夜间（M21–M30） =================
  console.log('=== C ===');
  if (ONLY.includes('C')) {
  // M21：人为把"夜间"窗和高峰窗叠在一起（周四 10:00–10:59 算夜间）
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, night_opencode_from: '10:00', night_opencode_to: '10:59' });
  await setT('13:00:00', 16);                              // 周三午休：先把几个会话绑好
  const P = sid(), Q = sid();
  eq(up(await call(relay, req(FLASH), { session: P })), 'opencode', 'M21 会话 P 绑在 Flash → OpenCode');
  eq([up(await call(relay, req(KIMI), { session: P })), up(await call(relay, req(GLM), { session: Q }))], ['new-api', 'new-api'], 'M21b 会话 P 再请求 kimi、会话 Q 请求 glm：都绑在主站');
  eq((await post('/__relay_proxy_recent?force=1', { session: sha12(P), model: KIMI })).status, 200, 'M21c 给 P 指定强制模型 kimi');
  await setT('10:30:00', 17);                              // 周四 10:30：既在"夜间"窗里、也在高峰窗里
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: P });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), (await row(P))?.force?.model], [200, 'opencode', null, [], KIMI], 'M21d 夜间 + 高峰 + 手动指定叠在一起：夜间最高 —— P 这条请求走夜间模型 flash → OpenCode；高峰分流、强制 kimi 都暂不生效（强制没有丢）');
    const n1 = total('new-api'), r2 = await call(relay, req(GLM, LOOP_OPEN), { session: Q });
    eq([r2.status, up(r2), viaHeader(r2), since('new-api', n1), (await recent())[0].reason], [200, 'opencode', FLASH, [], '夜间规则，强制切换'], 'M21e 绑在主站 GLM 的 Q（过了截止、还在工具循环里）：同样被夜间规则强制迁到 flash → OpenCode，主站一个请求都不发'); }
  await setT('11:30:00', 17);                              // 夜间窗（人为的）结束，只剩高峰窗
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: P });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'new-api', GLM, [GLM]], 'M21f 只剩高峰（P 空闲早满、在安全点）：高峰分流排在手动指定前面 → GLM（不是 kimi）'); }
  await setT('12:30:00', 17);                              // 午休：高峰规则不匹配
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_DONE), { session: P });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'new-api', KIMI, [KIMI]], 'M21g 高峰规则不匹配时：手动指定照常生效 → kimi'); }
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_DONE), { session: Q });
    eq([r.status, up(r), since('new-api', n0)], [200, 'new-api', [GLM]], 'M21h 夜间结束、Q 到了安全点：恢复原来的绑定（主站 GLM）'); }
  // M22–M30：默认夜间窗 23:00–08:59
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true });
  { const h = await H(); eq([h.night.enabled, h.night.graceSeconds, h.night.from, h.night.to], [true, 300, '23:00', '08:59'], 'M22 夜间规则：默认 23:00–08:59、宽限 300 秒'); }
  await setT('22:59:59');
  const s1 = sid(), s2 = sid(), s3 = sid(), s4 = sid(), s5 = sid(), s6 = sid(), k1 = sid();
  eq([up(await call(relay, req(GLM), { session: s1 })), up(await call(relay, req(GLM), { session: s2 })), up(await call(relay, req(GLM), { session: s3 })), up(await call(relay, req(GLM), { session: s4 })), up(await call(relay, req(GLM), { session: s5 })), up(await call(relay, req(GLM), { session: s6 })), up(await call(relay, req(KIMI), { session: k1 }))].every(x => x === 'new-api'), true, 'M22b 22:59:59（还差 1 秒进夜间）：几个老会话在主站绑定成功（GLM ×6、Kimi ×1）');
  { const r = await call(relay, req(GLM), { session: sid() }); eq([r.status, up(r)], [200, 'new-api'], 'M22c 22:59:59 新会话要 glm：还是平常的日间规则 → 主站'); }
  await setT('23:00:00');
  { const n0 = total('new-api'), r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'M23 23:00:00 夜间新会话（要 glm）：立即改发 flash → OpenCode，不等宽限'); }
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
    eq([r.status, up(r), since('new-api', n0), (await recent())[0].reason, (await row(s1))?.pendingSwitch], [200, 'new-api', [GLM], '夜间宽限', { target: FLASH, deadline: '2026-12-17T15:05:00.000Z' }], 'M22d 23:00:00 老会话 s1 在工具循环里：宽限内继续主站完成这一轮；待切换的截止 = 23:05:00（北京时间）'); }
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_DONE), { session: s2 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'M23b 老会话 s2 到了安全点：宽限不用等，立即迁到 flash → OpenCode'); }
  await setT('23:04:59');
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
    eq([r.status, up(r), since('new-api', n0), (await row(s1))?.pendingSwitch?.deadline], [200, 'new-api', [GLM], '2026-12-17T15:05:00.000Z'], 'M22e 23:04:59（截止前 1 秒）：s1 还在工具循环里 → 仍走主站；截止时刻没有因为这条请求往后挪'); }
  await setT('23:05:00');
  { const caps = (await H()).routing.capabilities.find(c => c.model === FLASH && c.provider === 'opencode'), n0 = total('new-api'), nO = hits.opencode.length;
    const r = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
    const sent = hits.opencode.slice(nO);
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), (await recent())[0].reason], [200, 'opencode', FLASH, [], '夜间规则，强制切换'], 'M22f / M24 23:05:00 整（宽限到期）：s1 还在工具循环里 → 强制改发 flash → OpenCode（200），主站一个请求都不发');
    eq([caps.midloop_verified, caps.history_compat_group], [false, null], 'M24b 这不是靠伪造能力标记放行的：deepseek-v4.1-flash@opencode 的 midloop_verified 仍是 false、没有兼容组（能力表没被改动）');
    eq([sent.length, sent[0].model, sent[0].messages, sent[0].maxTokens, sent[0].tools], [1, FLASH, LOOP_OPEN, 256, undefined], 'M24c 发到 OpenCode 的只有这一个请求：只换了 model；messages 原样（toolu_01 的 tool_use / tool_result、顺序都在），max_tokens 不变，没有删改或伪造历史'); }
  // M25：截止时主站的 SSE 正在输出 → 正常结束；客户端下一步工具调用只走 OpenCode
  await setT('23:04:50');
  acts['new-api|' + GLM] = 'sse-hold';
  { const n0 = total('new-api'), sp = call(relay, req(GLM, LOOP_OPEN), { session: s4 }); sp.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1 && held[0].name === 'new-api', { timeoutMs: 3000, stepMs: 10 })), 'M25 23:04:50 老会话 s4 的流式请求已在主站开始应答（宽限内）');
    await setT('23:05:30');
    held.shift().end();
    const r = await sp; delete acts['new-api|' + GLM];
    eq([r.status, /"type":"message_stop"/.test(r.text), (await recent())[0].outcome, total('new-api') - n0], [200, true, 'complete', 1], 'M25b 时钟过了 23:05 才结束的在途 SSE：照常走完（200、完整、complete），没有被打断，也没有重放（主站只收到那一个请求）');
    const n1 = total('new-api'), nO = hits.opencode.length, r2 = await call(relay, req(GLM, TOOL_STEP), { session: s4 });
    eq([r2.status, up(r2), viaHeader(r2), since('new-api', n1), hits.opencode.length - nO, hits.opencode.at(-1).messages], [200, 'opencode', FLASH, [], 1, TOOL_STEP], 'M25c 客户端带着这一轮的工具结果再发下一步：只走 OpenCode（New API = 0 新请求），请求体原样'); }
  // M26：截止后别的入口也不打 New API
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, retry_waits_ms: [800] });
  await setT('22:59:00');
  const b1 = sid(), b2 = sid(), b3 = sid();
  eq([up(await call(relay, req(GLM), { session: b1 })), up(await call(relay, req(GLM), { session: b2 })), up(await call(relay, req(GLM), { session: b3 }))].every(x => x === 'new-api'), true, 'M26 22:59:00 三个老会话在主站绑定');
  await setT('23:04:59');
  { const n0 = total('new-api');
    acts['new-api|' + GLM] = '403c';
    const p = call(relay, req(GLM, LOOP_OPEN), { session: b1 }); p.catch(() => {});
    ok(!!(await waitUntil(() => total('new-api') === n0 + 1, { timeoutMs: 3000, stepMs: 10 })), 'M26b 23:04:59 宽限内 b1 的请求打到主站一次，拿到 403 并发限流，进入 800ms 退避');
    await setT('23:05:01');
    const r = await p; delete acts['new-api|' + GLM];
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, [GLM]], 'M26c 退避结束时已经过了截止：不再打主站，按当前时刻重算意图改发 flash → OpenCode（主站只有截止前那一次）'); }
  { const n0 = total('new-api'), nP = probes['new-api'].length;
    const cc = await call(relay, req(GLM, LOOP_OPEN), { session: b1, count: true });
    eq([cc.status, up(cc), hits.opencode.at(-1).path, since('new-api', n0)], [200, 'opencode', '/go/v1/messages/count_tokens?beta=true', []], 'M26d 截止后的 count_tokens：走 OpenCode，不打主站');
    const np = await fetch(relay + '/v1/models', { headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)', connection: 'close' } });
    eq([np.status, total('new-api')], [503, n0], 'M26e 截止后不是 Anthropic 格式的请求：回 503 + 夜间说明，不转发主站');
    sb.write('main.json', { keys: [...KEYS, { key: 'main-7777', group: 'a' }], allow: ['client'] });
    await delay(3200);
    eq([probes['new-api'].length, total('new-api')], [nP, n0], 'M26f 夜间池子里加了一把新 key：后台探测（问 key 的分组 / 清单）也没有打主站');
    sb.write('main.json', { keys: KEYS, allow: ['client'] }); }   // 池子文件改回三把 key（下一次启动代理副本时生效），后面各段的 key 数不变
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, max_concurrent: 1 });
  await setT('22:59:00');
  const q1 = sid(), q2 = sid();
  eq([up(await call(relay, req(GLM), { session: q1 })), up(await call(relay, req(GLM), { session: q2 }))], ['new-api', 'new-api'], 'M26g（主站只有 1 个并发槽）两个老会话绑定');
  await setT('23:04:45');
  { const n0 = total('new-api');
    acts['new-api|' + GLM] = 'hold';
    const r1 = call(relay, req(GLM, LOOP_OPEN), { session: q1 }); r1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'M26h 23:04:45 q1 的请求占住了主站唯一的并发槽');
    await setT('23:04:50');
    const r2 = call(relay, req(GLM, LOOP_OPEN), { session: q2 }); r2.catch(() => {});
    ok(!!(await settle(h => h.resources.queued === 1)), 'M26i 23:04:50 q2 的请求还在宽限里，排进队列');
    await setT('23:05:01');
    held.shift().end(); acts['new-api|' + GLM] = 'ok';
    const [x1, x2] = await Promise.all([r1, r2]);
    eq([x1.status, up(x1), x2.status, up(x2), viaHeader(x2), total('new-api') - n0], [200, 'new-api', 200, 'opencode', FLASH, 1], 'M26j 23:05:01 放行：占槽的那个（截止前就发了）照常 200；排队的那个拿到槽位后复核不通过 → 改发 OpenCode（主站没有新增请求）'); }
  // M27：夜间 OpenCode 持续失败 / 额度耗尽 → 明确失败，不逃回 New API
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true });
  await setT('23:10:00');
  { const n0 = total('new-api'), nO = hits.opencode.length;
    acts['opencode|' + FLASH] = '429';
    const r1 = await call(relay, req(GLM), { session: sid() });
    acts['opencode|' + FLASH] = '500';
    const r2 = await call(relay, req(GLM), { session: sid() });
    delete acts['opencode|' + FLASH];
    eq([r1.status, r2.status, total('new-api') - n0, hits.opencode.slice(nO).every(h => h.model === FLASH)], [429, 500, 0, true], 'M27 夜间 OpenCode 回 429（额度用尽）/ 500：把明确的错误交回客户端（429 / 500），绝不逃回 New API（主站 0 个请求）');
    const h = await H(); ok(h.keyPool.keys.every(k => k.state === 'active'), 'M27b New API 的 key 没有因为夜间目标失败而被熔断'); }
  // M28：强制截止的目标已知硬能力不足 → 明确拒绝，不删历史、不打 New API
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true });
  await setT('22:59:00');
  const w = sid();
  eq(up(await call(relay, req(GLM), { session: w })), 'new-api', 'M28 老会话 w 在主站绑定');
  await reconfig({ model_capabilities: { [FLASH + '@opencode']: { context_window: 10000 } } });
  await setT('23:05:01');
  { const n0 = total('new-api'), nO = hits.opencode.length, r = await call(relay, req(GLM, LOOP_DONE, { system: 'x'.repeat(500000) }), { session: w });
    eq([r.status, r.headers.get('x-relay-proxy-reject'), /夜间规则生效中/.test(r.text), total('new-api') - n0, hits.opencode.length - nO], [400, 'context', true, 0, 0], 'M28b 截止后老会话 w 的新请求：夜间目标的上下文放不下这段历史（已知硬能力不足）→ 400 + x-relay-proxy-reject: context，说明里写着夜间规则生效中；既不打 New API，也不往 OpenCode 发'); }
  await reconfig({ model_capabilities: {} });
  // M29：强制截止可以配置
  eq((await post('/__relay_proxy_recent?settings=1', { night: { graceSeconds: 30 } })).status, 200, 'M29 设置接口保存夜间宽限 30 秒');
  { const h = await H(), ns = h.routing.rules.filter(r => r.id === 'night-limit' || r.id === 'night-switch');
    eq([h.night.graceSeconds, ns.map(r => r.switch.forceAfterSeconds)], [30, [30, 30]], 'M29b 健康检查：宽限 30 秒，夜间两条规则的 forceAfterSeconds 都是 30'); }
  await setT('22:59:00');
  const g30 = sid(), g0 = sid();
  eq([up(await call(relay, req(GLM), { session: g30 })), up(await call(relay, req(GLM), { session: g0 }))], ['new-api', 'new-api'], 'M29c 窗口开始前（22:59:00）：两个老会话 g30、g0 都在主站绑定');
  await setT('23:00:29');
  eq(up(await call(relay, req(GLM, LOOP_OPEN), { session: g30 })), 'new-api', 'M29d 23:00:29（30 秒截止前 1 秒）：还在宽限里');
  await setT('23:00:30');
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_OPEN), { session: g30 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'M29e 23:00:30 整（30 秒的截止到了）：g30 还在工具循环里也迁到 OpenCode（主站 0 个新请求）'); }
  await setT('22:59:30');
  eq((await post('/__relay_proxy_recent?settings=1', { night: { graceSeconds: 0 } })).status, 200, 'M29f 设置接口把宽限改成 0');
  { const h = await H(); eq([h.night.graceSeconds, h.routing.rules.find(r => r.id === 'night-switch').switch.forceAfterSeconds], [0, 0], 'M29g 宽限 0：规则生效即强制'); }
  { const n0 = total('new-api');
    await setT('23:00:00');
    const r = await call(relay, req(GLM, LOOP_OPEN), { session: g0 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'M29h 宽限 0 时 23:00:00 老会话在工具循环里：立即强制改发（主站 0 个新请求）'); }
  await reconfig({ routing_rules: [{ id: 'night-limit', switch: { forceAfterSeconds: 45 } }] });
  { const h = await H(); eq([h.night.graceSeconds, h.routing.rules.filter(r => r.id === 'night-limit' || r.id === 'night-switch').map(r => r.switch.forceAfterSeconds)], [45, [45, 45]], 'M29i routing_rules 里只改 night-limit 一条的 forceAfterSeconds = 45：两条夜间规则都用它（只有一个有效截止）'); }
  await reconfigBad({ routing_rules: [{ id: 'night-limit', switch: { forceAfterSeconds: 60 } }, { id: 'night-switch', switch: { forceAfterSeconds: 30 } }] }, /写得不一样/, 'M29j 夜间两条规则的截止写得不一样');
  await reconfigBad({ routing_rules: [{ id: 'night-switch', switch: { forceAfterSeconds: null } }] }, /硬截止/, 'M29k 夜间规则写 null（永不强制）');
  await reconfigBad({ routing_rules: [{ id: 'weekday-peak', switch: { forceAfterSeconds: 60 } }] }, /mode = force/, 'M29l 高峰规则（prefer-safe）写强制截止');
  await reconfigBad({ routing_rules: [{ id: 'night-switch', switch: { mode: 'prefer-safe' } }] }, /mode = force/, 'M29m 把夜间规则改成 prefer-safe');
  eq((await H()).night.graceSeconds, 45, 'M29n 一连串被拒的配置之后，生效的还是 45 秒（没有半生效）');
  await reconfig({ routing_rules: [], night_switch_grace_seconds: 300 });
  // M30：夜间结束，原绑定是 GLM 或 Kimi 的会话在安全点恢复；工具循环中不反向切
  await setT('22:59:00');
  const g1 = sid(), k2 = sid();
  eq([up(await call(relay, req(GLM), { session: g1 })), up(await call(relay, req(KIMI), { session: k2 }))], ['new-api', 'new-api'], 'M30 夜里之前：g1 绑主站 GLM、k2 绑主站 Kimi');
  await setT('23:06:00');
  eq([up(await call(relay, req(GLM, LOOP_DONE), { session: g1 })), up(await call(relay, req(KIMI, LOOP_DONE), { session: k2 }))], ['opencode', 'opencode'], 'M30b 夜间：两个会话都迁到 flash → OpenCode');
  await setT('09:00:00', 18);
  eq([up(await call(relay, req(GLM, LOOP_OPEN), { session: g1 })), up(await call(relay, req(KIMI, LOOP_OPEN), { session: k2 }))], ['opencode', 'opencode'], 'M30c 次日 09:00 夜间结束，两个会话还在工具循环里：留在 OpenCode（不在循环里反向切）');
  await setT('09:00:10', 18);
  { const n0 = total('new-api');
    const r1 = await call(relay, req(GLM, LOOP_DONE), { session: g1 }), r2 = await call(relay, req(KIMI, LOOP_DONE), { session: k2 });
    eq([r1.status, up(r1), viaHeader(r1), r2.status, up(r2), viaHeader(r2), since('new-api', n0), (await recent())[1].reason], [200, 'new-api', null, 200, 'new-api', null, [GLM, KIMI], '夜间结束，恢复原来的模型'], 'M30d 到了安全点：各自恢复夜间之前的绑定（g1 → 主站 GLM，k2 → 主站 Kimi），说明"夜间结束，恢复原来的模型"'); } }

  // ================= D 并发 / 断开 / 未验证 / 状态与管理端（M31–M34） =================
  console.log('=== D ===');
  if (ONLY.includes('D')) {
  await boot({ fallbacks: CHAINS });
  await setT('13:59:59');
  const X = sid(), Y = sid();
  eq([up(await call(relay, req(FLASH), { session: X })), up(await call(relay, req(FLASH), { session: Y }))], ['opencode', 'opencode'], 'M31 两个 Flash 会话 X、Y 绑在 OpenCode');
  await setT('14:30:00');
  acts['opencode|' + FLASH] = 'hold';
  { const r1 = call(relay, req(FLASH, LOOP_OPEN), { session: X }); r1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'M31b 14:30（高峰）会话 X 的一个请求（工具循环中）留在 OpenCode 并被压着');
    eq((await post('/__relay_proxy_recent?force=1', { session: sha12(X), model: GLM })).status, 200, 'M31c 给 X 强制 GLM');
    await reconfig({ recent_refresh_s: 7 });
    { const h = await H(); eq([h.config.state, h.refreshS], ['ok', 7], 'M31d 中间做一次无关的热加载：整份生效，没有半生效的状态'); }
    await setT('14:30:05');
    acts['opencode|' + FLASH] = 'ok';
    held.shift().end();
    eq((await r1).status, 200, 'M31e 先压着的那个请求完成（它开始时的绑定是旧的）');
    await setT('14:30:10');
    const r2 = await call(relay, req(FLASH, LOOP_DONE), { session: X });
    eq([r2.status, up(r2), hits['new-api'].at(-1).model], [200, 'new-api', GLM], 'M31f X 到了安全点：按强制切到 GLM（主站）并确认新绑定');
    eq((await post('/__relay_proxy_recent?force=1', { session: sha12(X), model: '' })).status, 200, 'M31g 取消 X 的强制：后面只看绑定');
    await setT('12:45:00');
    eq([up(await call(relay, req(FLASH, LOOP_DONE), { session: X })), viaHeader(await call(relay, req(FLASH, LOOP_DONE), { session: X }))], ['new-api', GLM], 'M31h 午休时 X 仍然走主站 GLM（绑定没被别的请求盖回去）');
    eq(up(await call(relay, req(FLASH, LOOP_DONE), { session: Y })), 'opencode', 'M31i 另一个会话 Y 没受影响（午休，仍绑在 OpenCode）');
    await reconfig({ recent_refresh_s: 10 }); }
  { acts['new-api|' + GLM] = ['429', 'ok'];
    const n0 = total('new-api');
    eq((await call(relay, req(GLM), { session: sid() })).status, 200, 'M31j 让一把 key 在 GLM 上进入熔断（第一把 key 额度错误、第二把成功）');
    const got = hits['new-api'].slice(n0), hot = got[0].auth;   // hot = 在 glm-5.4 上报了额度错误的那把 key（熔断按"key × 模型"记，假时钟不走 → 一直有效）
    eq([got.length, got[1].auth !== hot], [2, true], 'M31k 确实换过 key');
    delete acts['new-api|' + GLM];
    eq((await H()).refreshS === 10, true, 'M31l 改之前刷新间隔是 10 秒（基线）');
    await reconfig({ recent_refresh_s: 9 });
    const n1 = total('new-api'), statuses = [];
    for (let i = 0; i < KEYS.length; i++) statuses.push((await call(relay, req(GLM), { session: sid() })).status);   // 三条无会话的 GLM 请求：没有 session 粘着的 key，按组权重 / 组内轮询把三把 key 各选一遍
    const keysUsed = hits['new-api'].slice(n1).map(h => h.auth), h9 = await H();
    eq([statuses, h9.refreshS, keysUsed.length, new Set(keysUsed).size, keysUsed.includes(hot)], [[200, 200, 200], 9, 3, KEYS.length - 1, false], 'M31m 无关的热加载（刷新间隔改成 9 秒，整份生效）没有把熔断清掉：三笔 GLM 请求都 200，只在剩下两把可用的 key 上轮（两把都用到了），报过额度错误的那把 key 一次都没被选（还在 key × 模型的熔断里）'); }
  clearAct(GLM); await reset();
  // M32：客户端断开、SSE 已输出、排队取消
  await boot({ fallbacks: CHAINS, retry_waits_ms: [3000] });
  await setT('12:30:00');
  { acts['new-api|' + KIMI] = '403c';
    const n0 = total('new-api'), ac = new AbortController();
    const p = fetch(relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sid() }, body: JSON.stringify(req(KIMI)) });
    p.catch(() => {});
    ok(!!(await waitUntil(() => total('new-api') === n0 + 1, { timeoutMs: 3000, stepMs: 10 })), 'M32 Kimi 的请求拿到 403 并发限流，代理进入 3 秒退避');
    ac.abort(); await p.catch(() => {});
    await delay(3400);
    eq(total('new-api') - n0, 1, 'M32b 客户端在退避里断开了：没有再发第二次（重试在客户端断开后停止）');
    { const h = await H(); eq([h.inFlight, h.queued], [0, 0], 'M32c 并发槽和队列都放干净了'); } }
  clearAct(KIMI);
  { acts['new-api|' + GLM] = 'sse-hold';
    const n0 = total('new-api'), ac = new AbortController(), s = sid();
    const p = fetch(relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': s }, body: JSON.stringify(req(GLM)) });
    p.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'M32d GLM 的流式应答已经开始输出');
    ac.abort(); await p.catch(() => {});
    await delay(150); held.shift().end(); await delay(300);
    delete acts['new-api|' + GLM];
    eq([total('new-api') - n0, ((await state()).recent)[0].status], [1, 499], 'M32e SSE 已经输出后客户端断开：不重放（主站只收到 1 个请求），这条记成 499');
    eq((await call(relay, req(GLM), { session: s })).status, 200, 'M32f 之后同一会话的请求照常'); }
  await boot({ fallbacks: CHAINS, max_concurrent: 1 });
  await setT('12:30:00');
  { acts['new-api|' + GLM] = 'hold';
    const n0 = total('new-api');
    const r1 = call(relay, req(GLM), { session: sid() }); r1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'M32g 一个请求占住主站唯一的并发槽');
    const ac = new AbortController(), s2 = sid();
    const p = fetch(relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': s2 }, body: JSON.stringify(req(GLM)) });
    p.catch(() => {});
    ok(!!(await settle(h => h.resources.queued === 1)), 'M32h 第二个请求在排队');
    ac.abort(); await p.catch(() => {});
    ok(!!(await settle(h => h.resources.queued === 0)), 'M32i 排队的请求被客户端取消：从队列里撤掉');
    held.shift().end(); acts['new-api|' + GLM] = 'ok';
    eq([(await r1).status, total('new-api') - n0], [200, 1], 'M32j 被取消的那个请求没有发给上游（主站只收到占槽的那一个）'); }
  // M33：普通跨模型历史没验证过 → 仍然拒绝 / 延后（夜间的例外不会全局放开）
  await boot({ fallbacks: CHAINS, model_switch_policy: 'strict' });
  await setT('12:30:00');
  { const z = sid(), nk = total('new-api');
    eq(up(await call(relay, req(GLM), { session: z })), 'new-api', 'M33 会话 z 先绑在主站 GLM');
    acts['new-api|' + GLM] = '429';
    const r = await call(relay, req(GLM, LOOP_OPEN), { session: z });
    const got = seq('new-api', nk);                         // 第 1 个 = z 绑定时的那次成功，其余 = 这次请求在 GLM 上换 key 的尝试
    eq([r.status, up(r), viaHeader(r), got.length, new Set(got.slice(1)).size, got.every(x => x.endsWith(':' + GLM))], [429, 'new-api', null, 1 + KEYS.length, KEYS.length, true], 'M33b strict + 工具循环中：GLM 额度耗尽后不许切到没验证过的 Kimi → Kimi 一次都没调（也没有被当成"回探"打一遍；每把 key 只试一次），把 GLM 的 429 交回'); }
  await boot({ fallbacks: CHAINS, model_switch_policy: 'compatible' });
  await setT('13:59:59');
  { const s = sid(), nk = total('new-api');
    eq(up(await call(relay, req(FLASH), { session: s })), 'opencode', 'M33c 会话绑在 Flash → OpenCode（compatible）');
    await setT('14:20:00');
    const r = await call(relay, req(FLASH, LOOP_OPEN), { session: s });
    eq([r.status, up(r), viaHeader(r), since('new-api', nk), (await row(s))?.deferred?.reason], [200, 'opencode', null, [], 'history'], 'M33d 高峰、空闲满了、但工具循环没结束：compatible 下没验证过的 Flash → GLM 照旧不切（等安全点）'); }
  // M34：新版状态保存 / 重启、管理端认证
  await boot({ fallbacks: CHAINS, persist_file: sb.dir + '/state.json' });
  await setT('17:50:00');
  { const ps = sid(), pk = sid();
    eq([up(await call(relay, req(FLASH), { session: ps })), up(await call(relay, req(KIMI), { session: pk }))], ['new-api', 'new-api'], 'M34 高峰末尾：ps 分流到 GLM、pk 绑在 Kimi');
    eq((await post('/__relay_proxy_recent?save=1', {})).status, 200, 'M34b 立刻存一份（POST ?save=1）');
    const raw = fs.readFileSync(path.join(sb.dir, 'state.json'), 'utf8'), o = JSON.parse(raw);
    ok(raw.length > 100 && !raw.includes('main-1111') && !raw.includes('main-2222') && !raw.includes('alt-1234'), 'M34c 状态文件里有内容，但没有 key 明文');
    eq(o.v, 2, 'M34d 状态文件是 v2');
    await proc.stop(); proc = await startProxy(sb.script, relay, { args: clock.args });
    { const h = await H(), st = await state();
      eq([h.ok, h.build, st.sessions.filter(s => [sha12(ps), sha12(pk)].includes(s.id)).map(s => [s.id, s.model]).sort()], [true, '2026-12-23c', [[sha12(pk), KIMI], [sha12(ps), GLM]].sort()], 'M34e 重启以后：版本 2026-12-23c，两个会话和它们的统计 / 实际模型都读回来了'); }
    await setT('18:20:00');
    eq([(await call(relay, req(FLASH, LOOP_DONE), { session: ps })).headers.get('x-relay-proxy-upstream'), (await call(relay, req(KIMI), { session: pk })).headers.get('x-relay-proxy-upstream')], ['new-api', 'new-api'], 'M34f 重启后两个会话的绑定仍然有效（ps 继续 GLM、pk 继续 Kimi）');
    const plain = p => fetch(relay + p, { headers: { connection: 'close' } }), wrong = p => fetch(relay + p, { headers: { authorization: basicAuth(ADMIN_USER, 'nope'), connection: 'close' } });
    eq([(await plain('/__relay_proxy_health')).status, (await plain('/__relay_proxy_recent')).status, (await wrong('/__relay_proxy_health')).status, (await fetch(relay + '/__relay_proxy_recent?save=1', { headers: { ...ADMIN, connection: 'close' } })).status, (await post('/__relay_proxy_recent?force=1', { session: 'abcdef012345', model: GLM, pad: 'x'.repeat(9000) })).status], [401, 401, 401, 405, 413], 'M34g 管理端点：不带口令 / 口令错 = 401；带着口令用 GET ?save=1 = 405（改变状态只认 POST）；请求体太大 = 413');
    ok(!/main-1111|main-2222|main-3333|alt-1234/.test(JSON.stringify(await state())), 'M34h 页面 JSON 里没有 key 明文');
    ok((await call(relay, req(GLM), { session: sid() })).status === 200, 'M34i 管理端点要口令不影响转发'); }
  await boot({ fallbacks: CHAINS, recent_page_user: '', recent_page_pass_sha256: '' }, async () => (await fetch(relay + '/__relay_proxy_health', { headers: { connection: 'close' } })).status === 403);
  { const r = await fetch(relay + '/__relay_proxy_health', { headers: { connection: 'close' } });
    eq([r.status, (await call(relay, req(GLM), { session: sid() })).status], [403, 200], 'M34j 没配口令：管理端点关闭（403），转发照常'); }
  }   // D 段结束

  // ================= E 2026-12-17c 最小发布回归（C03 / C05–C08 / C10 / C12–C14） =================
  console.log('=== E ===');
  if (ONLY.includes('E')) {
  // C08：Flash→GLM 的实际绑定按 requested 取夜间宽限
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true });
  await setT('15:00:00', 17);
  const s08 = sid();
  { const r = await call(relay, req(FLASH), { session: s08 });
    eq([r.status, up(r), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C08 15:00 高峰新 Flash 会话 → GLM@new-api（绑定键是 Flash、实际模型 GLM）'); }
  await setT('23:00:00', 17);
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_OPEN), { session: s08 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), (await recent())[0].reason], [200, 'new-api', GLM, [GLM], '夜间宽限'], 'C08b 23:00:00 Flash→GLM 的实际绑定在宽限内：继续 GLM@new-api（不是拿目标模型 GLM 去找绑定的旧 bug）'); }
  await setT('23:04:59', 17);
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_OPEN), { session: s08 });
    eq([r.status, up(r), since('new-api', n0)], [200, 'new-api', [GLM]], 'C08c 23:04:59（截止前 1 秒）仍在宽限内，继续 GLM@new-api'); }
  await setT('23:05:00', 17);
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_OPEN), { session: s08 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0), hits.opencode.at(-1)?.model], [200, 'opencode', null, [], FLASH], 'C08d 23:05:00 整不再有宽限：工具循环中强制迁到 flash@opencode，主站 0 个新请求'); }

  // C03：合格 Anthropic 请求的完整 body 准备跨 23:05：不新发 New API，重算后改发 OpenCode
  // （2026-12-18 核对过实际路径：这个会话空闲早满 10 分钟、请求又要从 Flash 改到 GLM —— 跨模型的决定必须先看完整历史，所以代理读完开头后先等完整请求体，
  //  这时既没占并发槽也没发上游；请求体发完已经过了截止 → 候选阶段按最新时刻复核准入不通过 → 重算。真正"已经占到并发槽、等请求体发完 + 异步 gzip 之后、
  //  创建 request 之前被 admitted 拒绝"的那一条在 F 段 D06 里单独测）
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, upstream_gzip_level: 1, upstream_gzip_min_bytes: 100, retry_budget_ms: 600000 });
  await setT('15:00:00', 17);
  const s03 = sid();
  { const r = await call(relay, req(FLASH), { session: s03 });
    eq([r.status, up(r), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C03 准备：高峰新 Flash 会话绑在 GLM@new-api（绑定键 Flash、实际 GLM）'); }
  await setT('22:59:50', 17);                             // 日间不在高峰/夜间：意图 = 实际绑定 GLM，请求原文 FLASH（跨模型 → 先等完整请求体再看历史）
  const nApi3 = total('new-api'), nOpen3 = hits.opencode.length;
  const body03 = Buffer.from(JSON.stringify(req(FLASH, FRESH, { pad: 'p'.repeat(4000) })));
  const res03 = await new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages?beta=true', agent: false,
      headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'x-claude-code-session-id': s03, 'content-length': String(body03.length) } }, res => {
      const cs = []; res.on('data', c => cs.push(c));
      const fin = () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(cs).toString('utf8') });
      res.on('end', fin); res.on('aborted', fin);
    });
    rq.on('error', reject);
    rq.write(body03.subarray(0, 300));                    // 先给 300 字节（够读 model），停在这里：代理在等完整请求体（还没占并发槽、没发上游）
    (async () => {
      await delay(150);
      await setT('23:05:01', 17);                         // 请求体发完之前跨过 23:05 截止
      rq.end(body03.subarray(300));
    })().catch(reject);
  });
  { const h03 = hits.opencode.slice(nOpen3), last = h03.at(-1);
    eq([res03.status, res03.headers['x-relay-proxy-upstream'], h03.map(h => h.model), total('new-api') - nApi3], [200, 'opencode', [FLASH], 0], 'C03b 请求体准备（等客户端发完）跨过 23:05 截止：按最新时刻复核夜间准入不通过 → 不发 New API（0 个新请求），重算意图后改发 flash@opencode');
    eq([last?.messages, last?.body?.pad?.length], [FRESH, 4000], 'C03c 改发 OpenCode 时原始请求体 / 消息 / 工具结构原样保留'); }

  // C05：非 Anthropic 请求排队 / 退避跨 23:00 → 503 + Retry-After，主站无新增
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, max_concurrent: 1, retry_waits_ms: [800] });
  await setT('22:59:50', 17);
  acts['new-api|' + GLM] = 'hold';
  const hold05 = call(relay, req(GLM), { session: sid() }); hold05.catch(() => {});
  ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'C05 22:59:50 一个主站请求占住唯一的并发槽');
  await setT('22:59:55', 17);
  const plain05 = fetch(relay + '/v1/models', { headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)', connection: 'close' } });
  plain05.catch(() => {});
  ok(!!(await waitUntil(async () => { try { return (await state()).queued === 1; } catch { return false; } }, { timeoutMs: 3000, stepMs: 10 })), 'C05b 非 Anthropic 请求在 22:59:55 排队（此刻还没跨 23:00）');
  const nQ05 = total('new-api');
  await setT('23:00:01', 17);
  held.shift().end();
  const [h05, p05] = await Promise.all([hold05, plain05]), p05t = await p05.text();
  eq([h05.status, p05.status, /夜间规则/.test(p05t), Number(p05.headers.get('retry-after')) > 0, total('new-api') - nQ05], [200, 503, true, true, 0], 'C05c 放行后：截止前占槽的在途请求照常 200；排队的非 Anthropic 请求被夜间规则拒绝 503 + Retry-After，主站无新增');
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true, retry_waits_ms: [800] });
  await setT('22:59:58', 17);
  acts['new-api|plain'] = '403c';
  const nB05 = total('new-api');
  const bp05 = fetch(relay + '/v1/models', { headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)', connection: 'close' } });
  ok(!!(await waitUntil(() => total('new-api') === nB05 + 1, { timeoutMs: 3000, stepMs: 10 })), 'C05d 22:59:58 非 Anthropic 请求打到主站一次，拿到 403 并发限流进入 800ms 退避');
  await setT('23:00:01', 17);
  const br05 = await bp05, bt05 = await br05.text();
  eq([br05.status, /夜间规则/.test(bt05), Number(br05.headers.get('retry-after')) > 0, total('new-api') - nB05], [503, true, true, 1], 'C05e 退避结束时已过 23:00：不再重试，按夜间规则回 503 + Retry-After，主站只有截止前那一次');

  // C06：并发 403 最终 429，不泄漏原始 403
  await boot({ fallbacks: CHAINS, night_opencode_enabled: false, max_attempts: 1, retry_waits_ms: [100] });
  await setT('12:30:00', 17);
  acts['new-api|' + KIMI] = '403c';
  { const n0 = total('new-api'), r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, r.json?.error?.type, r.headers.get('x-relay-proxy'), since('new-api', n0)], [429, 'rate_limit_error', 'concurrent-limit-exhausted', [KIMI]], 'C06 持续 Kimi 403 并发 + max_attempts=1：最终 429 rate_limit_error（原 403 不泄漏），没有打到 GLM'); }
  clearAct(KIMI);
  await boot({ fallbacks: {}, night_opencode_enabled: false, retry_waits_ms: [100, 100], retry_budget_ms: 150, final_retry_after_s: 17 });
  await setT('12:30:00', 17);
  acts['new-api|' + GLM] = '403c';
  { const n0 = total('new-api');
    const p = call(relay, req(GLM), { session: sid() }); p.catch(() => {});
    ok(!!(await waitUntil(() => total('new-api') === n0 + 1, { timeoutMs: 3000, stepMs: 5 })), 'C06b GLM 第一次 403 并发限流');
    ok(!!(await waitUntil(() => fs.readFileSync(sb.dir + '/proxy.log', 'utf8').includes('403-concurrent POST /v1/messages?beta=true → 重试第 1 次，休眠 100ms'), { timeoutMs: 3000, stepMs: 5 })), 'C06c 代理进入本地退避');
    bump(200);
    const r = await p;
    eq([r.status, r.json?.error?.type, r.headers.get('retry-after'), r.headers.get('x-relay-proxy'), total('new-api') - n0, /Forbidden|concurrent request/.test(r.text)], [429, 'rate_limit_error', '17', 'concurrent-limit-exhausted', 1, false], 'C06d 总预算在退避中耗尽：最终 429 + final_retry_after_s / 标记，不再重试、不泄漏原始 403');
  }
  clearAct(GLM);

  // C07：并发 403 + 兜底不兼容 / 后续异常 / 历史错误 → 429；真正鉴权 403 不改
  await boot({ fallbacks: CHAINS, night_opencode_enabled: false, retry_waits_ms: [] });
  await setT('12:30:00', 17);
  acts['new-api|' + KIMI] = '403c';
  { const n0 = total('new-api'), r = await call(relay, req(KIMI, LOOP_OPEN), { session: sid() });
    eq([r.status, r.json?.error?.type, since('new-api', n0), hits['new-api'].slice(n0).filter(h => h.model === GLM).length], [429, 'rate_limit_error', [KIMI], 0], 'C07 并发 403 + 兜底模型跨工具循环不兼容（安全校验拒绝）：不切 GLM，最终 429，不泄漏 403'); }
  clearAct(KIMI);
  { acts['new-api|' + KIMI] = '403c'; acts['new-api|' + GLM] = 'partial429';
    const n0 = total('new-api'), r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, r.json?.error?.type, r.headers.get('x-relay-proxy'), since('new-api', n0)], [429, 'rate_limit_error', 'concurrent-limit-exhausted', [KIMI, GLM]], 'C07b 并发 403 后下一候选的错误应答中途断开（upstream-aborted 使用 lastErr）：按最后一次有效错误归一为 429，不泄漏 403 / 不误报 502'); }
  clearAct(KIMI); clearAct(GLM);
  { acts['new-api|' + GLM] = '403auth';
    const n0 = total('new-api'), r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, r.json?.error?.message, since('new-api', n0)], [403, 'Forbidden', [GLM]], 'C07c 普通 403 鉴权原样交回 403（不被归一成 429）；不跨模型'); }
  clearAct(GLM);
  await boot({ fallbacks: {}, night_opencode_enabled: false, max_attempts: 4, retry_waits_ms: [], fallback_cooldown_ms: 10, fallback_probe_ms: 60000 });
  await setT('12:30:00', 17);
  { acts['new-api|' + KIMI] = '429';
    const rQuota = await call(relay, req(KIMI), { session: sid() });
    ok(rQuota.status === 429 && hits['new-api'].filter(h => h.model === KIMI).length === KEYS.length, 'C07d 先让 KIMI 三把 key 各报一次额度错误（留下 probeAt）');
    bump(20);                                            // 超过 10ms 额度冷却、远小于 60000ms 回探间隔：key 恢复可用，但回探仍被压住
    acts['new-api|' + KIMI] = '403c';
    const nC = total('new-api'), rConc = await call(relay, req(KIMI), { session: sid() });
    eq([rConc.status, rConc.json?.error?.type, total('new-api') - nC], [429, 'rate_limit_error', 1], 'C07e KIMI 403 并发：并发错误写进最近错误缓存');
    acts['new-api|' + GLM] = '401';
    const rAuth = await call(relay, req(GLM), { session: sid() });
    ok([401, 429].includes(rAuth.status) && hits['new-api'].filter(h => h.model === GLM).length >= 3, 'C07f 用 GLM 401 把三把 key 全部熔断（不覆盖 KIMI 的最近错误）');
    const nR = total('new-api'), rRem = await call(relay, req(KIMI), { session: sid() });
    eq([rRem.status, rRem.json?.error?.type, rRem.headers.get('x-relay-proxy'), total('new-api') - nR], [429, 'rate_limit_error', 'concurrent-limit-exhausted', 0], 'C07g 全部 key 熔断、命中缓存的最近错误（并发 403）：缓存报错透传归一为 429，不泄漏 403、0 个新上游请求');
  }
  clearAct(KIMI); clearAct(GLM); await reset();

  // C10：夜间新建 GLM / Kimi / Flash 会话；白天安全点按各自目标恢复（Flash 不误恢复）
  await boot({ fallbacks: CHAINS, night_opencode_enabled: true });
  await setT('02:00:00', 19);                             // 周六凌晨（次日 09:00 也不在高峰窗）
  const ng10 = sid(), nk10 = sid(), nf10 = sid();
  { const n0 = total('new-api');
    const r1 = await call(relay, req(GLM), { session: ng10 }), r2 = await call(relay, req(KIMI), { session: nk10 }), r3 = await call(relay, req(FLASH), { session: nf10 });
    eq([r1.status, up(r1), viaHeader(r1), r2.status, up(r2), viaHeader(r2), r3.status, up(r3), total('new-api') - n0], [200, 'opencode', FLASH, 200, 'opencode', FLASH, 200, 'opencode', 0], 'C10 02:00 夜间新建：GLM / Kimi 会话都改发 flash@opencode；原 Flash 会话留在 flash@opencode；主站 0 请求'); }
  await setT('09:00:10', 19);
  { const n0 = total('new-api'), nO = hits.opencode.length;
    const r1 = await call(relay, req(GLM, LOOP_DONE), { session: ng10 });
    const r2 = await call(relay, req(KIMI, LOOP_DONE), { session: nk10 });
    const r3 = await call(relay, req(FLASH, LOOP_DONE), { session: nf10 });
    const recs = await recent(), why = id => recs.find(r => r.session === sha12(id))?.reason;
    eq([r1.status, up(r1), r2.status, up(r2), r3.status, up(r3), since('new-api', n0), hits.opencode.slice(nO).map(h => h.model), why(ng10), why(nk10), (await row(ng10))?.model, (await row(nf10))?.model],
      [200, 'new-api', 200, 'new-api', 200, 'opencode', [GLM, KIMI], [FLASH], '夜间结束，恢复原来的模型', '夜间结束，恢复原来的模型', GLM, FLASH],
      'C10b 09:00 后安全点：夜间新建 GLM / Kimi 会话分别恢复到 GLM / Kimi（主站，说明"夜间结束，恢复原来的模型"）；原 Flash 会话仍走 flash@opencode，不因夜间规则恢复成别的模型'); }

  // C12 / C13 / C14：恢复失败保持实际绑定与目标；count_tokens 只读；当前版 save / restart 后仍可恢复；成功才确认
  const c12File = sb.dir + '/c12-state.json', E12 = { fallbacks: {}, night_opencode_enabled: true, persist_file: c12File };
  const save12 = async () => { const r = await post('/__relay_proxy_recent?save=1', {}); if (r.status !== 200) throw Error('save failed ' + r.status); return JSON.parse(fs.readFileSync(c12File, 'utf8')); };
  const bind12 = o => { const s = o.sessions.find(x => x[0] === sha256(rg12)); return s && s[1] && Array.isArray(s[1].bindings) ? s[1].bindings.find(b => b[0] === GLM) : null; };
  await boot(E12);
  await setT('22:59:00', 17);
  const rg12 = sid();
  { const r = await call(relay, req(GLM), { session: rg12 });
    eq([r.status, up(r), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C12 准备：22:59 老会话绑在主站 GLM'); }
  await setT('23:06:00', 17);
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_DONE), { session: rg12 });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'C12b 23:06 夜间迁到 flash@opencode（绑定仍按 requested=GLM 记）'); }
  const b12a = bind12(await save12());
  eq([b12a?.[1], b12a?.[2], b12a?.[6], b12a?.[8]?.[0], b12a?.[8]?.[1], b12a?.[8]?.[7], b12a?.[8]?.[8]], [FLASH, 'opencode', 'night-switch', GLM, 'new-api', 1, 1], 'C12c 状态文件：实际绑定 flash@opencode，迁移前 GLM 恢复目标完整保留（当前版格式）');
  await setT('09:00:10', 19);
  await boot(E12);                                        // 重启：从状态文件读回当前版绑定与恢复目标
  { const h = await H(), b = bind12(await save12());
    eq([h.ok, h.build, h.persist?.loadedBuild, b?.[1], b?.[2], b?.[8]?.[0], b?.[8]?.[1]], [true, '2026-12-23c', '2026-12-23c', FLASH, 'opencode', GLM, 'new-api'], 'C14 当前版 save / restart 后恢复目标仍在（实际绑定仍是 flash@opencode、目标 glm@new-api）'); }
  { const stBefore = await save12(), n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_DONE), { session: rg12, count: true });
    const stAfter = await save12();
    eq([r.status, up(r), hits['new-api'].at(-1)?.path, hits['new-api'].slice(n0).map(h => h.model), JSON.stringify(bind12(stAfter)), JSON.stringify(bind12(stBefore))],
      [200, 'new-api', '/v1/messages/count_tokens?beta=true', [GLM], JSON.stringify(bind12(stBefore)), JSON.stringify(bind12(stBefore))],
      'C13 count_tokens 按恢复目标 GLM 只读计数：路径正确，实际绑定 / gen / 恢复记录一点不变'); }
  for (const [what, status] of [['429', 429], ['503', 503], ['400', 400]]) {
    await reset();
    acts['new-api|' + GLM] = what;
    const r = await call(relay, req(GLM, LOOP_DONE), { session: rg12 }), b = bind12(await save12());
    ok(r.status === status && b?.[1] === FLASH && b?.[2] === 'opencode' && b?.[8]?.[0] === GLM && b?.[8]?.[1] === 'new-api', `C12d 恢复目标回 ${status} 且无成功兜底：客户端 ${r.status}，实际绑定仍是 flash@opencode、恢复目标 glm@new-api 不变`);
  }
  clearAct(GLM); await reset();
  { const before = bind12(await save12()), r = await call(relay, req(GLM, LOOP_DONE), { session: rg12 }), b = bind12(await save12());
    eq([before?.[1], before?.[2], before?.[8]?.[0], r.status, up(r), viaHeader(r), b?.[1], b?.[2], b?.[8]], [FLASH, 'opencode', GLM, 200, 'new-api', null, GLM, 'new-api', undefined], 'C12e 目标恢复可用后安全点成功：实际绑定更新为 GLM@new-api、恢复目标清掉；成功前仍是 flash@opencode + 目标 glm'); }

  }   // E 段结束

  // ================= F 2026-12-17d 上线阻断项回归（T-02 D03 / D04；T-03 D05 / D06） =================
  console.log('=== F ===');
  if (ONLY.includes('F')) {
  const FD = { fallbacks: CHAINS, night_opencode_enabled: true };
  const saveF = async file => { const r = await post('/__relay_proxy_recent?save=1', {}); if (r.status !== 200) throw Error('save failed ' + r.status); return JSON.parse(fs.readFileSync(file, 'utf8')); };   // 存一份并把状态文件读回来（看真实绑定 / 恢复目标，不只看客户端的状态码）
  const bindOf = (o, id) => { const s = o.sessions.find(x => x[0] === sha256(id)); return s && s[1] && Array.isArray(s[1].bindings) ? s[1].bindings.find(b => b[0] === GLM) : null; };   // 这个会话对 GLM 的绑定：[请求的模型, 实际模型, provider, 尾号, 组, since, by, want?, 恢复目标?]
  const rawPost = (body, session) => {                     // 原始连接发一条 /v1/messages（上游中途断开时 fetch 直接抛错；这里把收到的部分留下来）。ended = 客户端这头是正常收完的
    const data = JSON.stringify(body), r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages?beta=true', agent: false, headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'x-claude-code-session-id': session, 'content-length': String(Buffer.byteLength(data)) } });
    const s = { req: r, status: 0, headers: {}, chunks: [], err: '', ended: false };
    s.done = new Promise(resolve => {
      r.on('response', x => { s.status = x.statusCode; s.headers = x.headers; x.on('data', c => s.chunks.push(c)); x.on('end', () => { s.ended = true; resolve(s); }); x.on('aborted', () => resolve(s)); x.on('error', () => resolve(s)); });
      r.on('error', e => { s.err = e.code || e.message; resolve(s); });
    });
    s.text = () => Buffer.concat(s.chunks).toString('utf8');
    r.end(data);
    return s;
  };
  const crossDeadline = async (session, hm, day, { model = FLASH, expectSlot = false } = {}) => {   // 一条 Anthropic 请求（大 body）分两段上传（同 C03）：先发 300 字节 → 拨表跨过截止 → 发剩下的。expectSlot = 这条请求应该已经占到并发槽、停在"等客户端发完请求体"（等到 inFlight ≥ 1 再拨表）；返回值里的 gotSlot = 有没有等到
    const body = Buffer.from(JSON.stringify(req(model, FRESH, { pad: 'p'.repeat(4000) }))), r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages?beta=true', agent: false, headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'x-claude-code-session-id': session, 'content-length': String(body.length) } });
    let gotSlot = false;
    const out = await new Promise((resolve, reject) => {
      r.on('response', x => { const cs = []; x.on('data', c => cs.push(c)); const fin = () => resolve({ status: x.statusCode, headers: x.headers, text: Buffer.concat(cs).toString('utf8') }); x.on('end', fin); x.on('aborted', fin); });
      r.on('error', reject);
      r.write(body.subarray(0, 300));
      (async () => {
        gotSlot = !!(await waitUntil(async () => { try { return (await H()).resources.inFlight >= 1; } catch { return false; } }, { timeoutMs: expectSlot ? 3000 : 150, stepMs: 10 }));
        await setT(hm, day);
        r.end(body.subarray(300));
      })().catch(reject);
    });
    return { ...out, gotSlot };
  };

  // D03（T-02）：恢复目标回 200 响应头 + 半截 JSON 就断流 → 不确认；之后完整成功才确认
  { const file = sb.dir + '/d03-state.json';
    await boot({ ...FD, fallbacks: {}, persist_file: file });
    await setT('22:59:00', 17);
    const d3 = sid();
    eq(up(await call(relay, req(GLM), { session: d3 })), 'new-api', 'D03 22:59 会话 d3 绑在主站 GLM');
    await setT('23:06:00', 17);
    eq(up(await call(relay, req(GLM, LOOP_OPEN), { session: d3 })), 'opencode', 'D03b 23:06 迁到 flash@opencode（记下恢复目标 GLM）');
    let b = bindOf(await saveF(file), d3);
    eq([b?.[1], b?.[2], b?.[8]?.[0], b?.[8]?.[1]], [FLASH, 'opencode', GLM, 'new-api'], 'D03c 状态文件：实际绑定 flash@opencode + 恢复目标 glm@new-api');
    await setT('09:00:10', 19);
    const n0 = total('new-api'), nO = hits.opencode.length;
    acts['new-api|' + GLM] = 'trunc-hold';
    const R = rawPost(req(GLM, LOOP_DONE), d3); R.done.catch(() => {});
    ok(!!(await waitUntil(() => R.status === 200 && /"ok":tr/.test(R.text()), { timeoutMs: 3000, stepMs: 10 })), 'D03d 次日 09:00:10 安全点恢复：客户端已经收到主站的 200 响应头和半截 JSON（Content-Length 比实际大，上游还没发完）');
    b = bindOf(await saveF(file), d3);
    eq([b?.[1], b?.[2], b?.[8]?.[0], b?.[8]?.[1]], [FLASH, 'opencode', GLM, 'new-api'], 'D03e 只收到 200 响应头、body 还没结束：实际绑定和恢复目标都不变（仍是 flash@opencode + 目标 glm）');
    held.shift().cut();                                     // 上游断流
    await Promise.race([R.done, delay(3000)]); await delay(80);
    b = bindOf(await saveF(file), d3);
    eq([R.ended, b?.[1], b?.[2], b?.[8]?.[0], b?.[8]?.[1], total('new-api') - n0, hits.opencode.length - nO], [false, FLASH, 'opencode', GLM, 'new-api', 1, 0], 'D03f 断流之后：客户端这头没有正常收完；实际绑定、恢复目标原样保留（没有被半截应答改掉），也没有重放（主站只有那 1 次、OpenCode 0 次）');
    delete acts['new-api|' + GLM];
    const r = await call(relay, req(GLM, LOOP_DONE), { session: d3 });
    b = bindOf(await saveF(file), d3);
    eq([r.status, up(r), viaHeader(r), b?.[1], b?.[2], b?.[8]], [200, 'new-api', null, GLM, 'new-api', undefined], 'D03g 之后主站完整成功：这才确认 —— 实际绑定 glm@new-api，恢复目标清掉');
  }

  // D04（T-02）：流式恢复目标，只有"完整（空行结束）+ data 合法 + type = message_start + message 是对象"的事件才确认；每个用例一个独立的迁移会话
  { const file = sb.dir + '/d04-state.json';
    await boot({ ...FD, fallbacks: {}, persist_file: file });
    await setT('22:59:00', 17);
    const NOBLANK = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n';
    const cases = [                                        // [假上游的回法, 客户端应收到的片段, 要不要由测试掐断连接, 这一段是什么]
      ['sse-ev-cut', 'event: message_start\n', true, '只有 event 行：没有 data，也没有空行'],
      ['sse-badjson', 'event: message_start\ndata: {"type":"message_start","message":\n\n', false, '事件是完整的（空行结束），但 data 不是合法 JSON'],
      ['sse-noblank-cut', NOBLANK, true, 'JSON 合法，但没有空行结束就断线'],
      ['sse-noblank-end', NOBLANK, false, 'JSON 合法，没有空行结束、HTTP 正常 end'],
    ];
    const s4 = { start: sid(), full: sid() }; for (const [a] of cases) s4[a] = sid();
    const ids = Object.values(s4);
    eq((await Promise.all(ids.map(id => call(relay, req(GLM), { session: id })))).map(x => up(x)), ids.map(() => 'new-api'), 'D04 22:59 六个独立会话各自绑在主站 GLM');
    await setT('23:06:00', 17);
    eq((await Promise.all(ids.map(id => call(relay, req(GLM, LOOP_OPEN), { session: id })))).map(x => up(x)), ids.map(() => 'opencode'), 'D04b 23:06 六个会话各自迁到 flash@opencode');
    const o4 = await saveF(file);
    eq(ids.map(id => { const b = bindOf(o4, id); return [b?.[1], b?.[2], b?.[8]?.[0], b?.[8]?.[1]]; }), ids.map(() => [FLASH, 'opencode', GLM, 'new-api']), 'D04c 六个会话都带着自己的恢复目标 glm@new-api（按会话隔离）');
    await setT('09:00:10', 19);
    for (const [act, frag, cut, why] of cases) {
      const n0 = total('new-api'), nO = hits.opencode.length;
      acts['new-api|' + GLM] = act;
      const R = rawPost(req(GLM, LOOP_DONE), s4[act]); R.done.catch(() => {});
      ok(!!(await waitUntil(() => R.status === 200 && R.text().includes(frag), { timeoutMs: 3000, stepMs: 10 })), `D04d（${act}）客户端收到了上游发的这一段`);
      if (cut) held.shift().cut();                           // 这一段之后由测试把上游连接掐断
      await Promise.race([R.done, delay(3000)]); await delay(80);
      const b = bindOf(await saveF(file), s4[act]);
      eq([b?.[1], b?.[2], b?.[8]?.[0], total('new-api') - n0, hits.opencode.length - nO], [FLASH, 'opencode', GLM, 1, 0], `D04e（${act}：${why}）不算有效的 message_start：不确认绑定、不清恢复目标（仍是 flash@opencode + 目标 glm），也不重放（主站只有这 1 次、OpenCode 0 次）`);
    }
    { const n0 = total('new-api'), nO = hits.opencode.length;
      acts['new-api|' + GLM] = 'sse-start-cut';
      const R = rawPost(req(GLM, LOOP_DONE), s4.start); R.done.catch(() => {});
      ok(!!(await waitUntil(() => R.status === 200 && R.text().includes(SSE_HEAD), { timeoutMs: 3000, stepMs: 10 })), 'D04f（完整有效的 message_start 之后断流）客户端收到了完整的 message_start 事件');
      const b1 = bindOf(await saveF(file), s4.start);
      eq([b1?.[1], b1?.[2], b1?.[8]], [GLM, 'new-api', undefined], 'D04g 完整（空行结束）+ data 合法的 message_start：立刻确认（不用等 message_stop）—— 实际绑定 glm@new-api，恢复目标清掉');
      held.shift().cut();                                   // message_start 之后上游断流
      await Promise.race([R.done, delay(3000)]); await delay(80);
      const b2 = bindOf(await saveF(file), s4.start), rec = (await recent()).find(r => r.session === sha12(s4.start));
      eq([R.ended, b2?.[1], total('new-api') - n0, hits.opencode.length - nO, rec?.outcome], [false, GLM, 1, 0, 'incomplete'], 'D04h 之后上游断流：已经确认的不回滚、不重放（主站只有这 1 次、OpenCode 0 次），结果记成 incomplete');
    }
    { acts['new-api|' + GLM] = 'sse';
      const r = await call(relay, req(GLM, LOOP_DONE), { session: s4.full }), b = bindOf(await saveF(file), s4.full);
      eq([r.status, up(r), viaHeader(r), b?.[1], b?.[2], b?.[8], (await recent())[0].outcome], [200, 'new-api', null, GLM, 'new-api', undefined, 'complete'], 'D04i 有效 message_start 一直走到 message_stop：恢复成功（glm@new-api、目标清掉），结果 complete');
    }
  }

  // D05（T-03）：排队跨过 23:00 → 本地准入拒绝不占真实尝试次数；预算够就必须把这次机会用在合法的夜间目标上，预算不够就明确拒绝
  const D05 = { fallbacks: CHAINS, night_opencode_enabled: true, max_attempts: 1, retry_budget_ms: 600000, max_concurrent: 1 };
  for (const [hm, within] of [['23:00:01', true], ['23:10:00', false]]) {
    await boot(D05);
    await setT('22:59:58', 17);
    const a = sid(), b = sid();
    acts['new-api|' + GLM] = 'hold';
    const ra = call(relay, req(GLM), { session: a }); ra.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), `D05 22:59:58 A 占住主站唯一的并发槽（时钟拨到 ${hm} 的那一场）`);
    const n0 = total('new-api'), nO = hits.opencode.length;
    const rb = call(relay, req(GLM, TOOL_STEP), { session: b }); rb.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), `D05b B（新的 GLM 会话，工具循环中）排进队列（时钟拨到 ${hm} 的那一场）`);
    await setT(hm, 17);
    held.shift().end();
    const [xa, xb] = await Promise.all([ra, rb]);
    const sent = hits.opencode.slice(nO), res5 = (await H()).resources;
    if (within) {
      const rec = (await recent()).find(r => r.session === sha12(b));
      eq([xa.status, xb.status, up(xb), viaHeader(xb), since('new-api', n0), sent.map(h => h.model)], [200, 200, 'opencode', FLASH, [], [FLASH]], 'D05c 23:00:01 放行：A（截止前就发了）照常 200；B 拿到槽位时已过 23:00 → 不发主站（New API 新增 0），按当前时刻重算，只发了 1 次 flash@opencode 且 200 —— max_attempts = 1 的那一次没有被"本地被拒"吃掉');
      eq([sent[0].messages, sent[0].session, rec?.attempts, res5.inFlight, res5.queued, res5.buffered], [TOOL_STEP, b, 1, 0, 0, 0], 'D05d 发到 OpenCode 的请求原样（messages 里的 toolu_01 / toolu_02 和顺序都在、会话 ID 没变）；记录里 attempts = 1；结束后并发槽 / 队列 / Buffer 全部归零');
    } else {
      eq([xa.status, xb.status, xb.json?.error?.type, Number(xb.headers.get('retry-after')) > 0, since('new-api', n0), sent.length], [200, 503, 'api_error', true, [], 0], 'D05e 同样的输入、只是时钟跳到 23:10:00（从 B 进来到拿到槽位已超过 retry_budget_ms = 600 秒）：预算用完就明确回 503 + Retry-After，主站、OpenCode 都没有新增请求');
      eq([res5.inFlight, res5.queued, res5.buffered], [0, 0, 0], 'D05f 这一场结束后并发槽 / 队列 / Buffer 全部归零');
    }
  }

  // D06（T-03）：本地未发送不扣次数；真实发送累计不超过上限；下一层保底 ≥ 1 次 + ≥ 10 秒
  { await boot({ ...FD, upstream_gzip_level: 1, upstream_gzip_min_bytes: 100, retry_budget_ms: 600000, max_attempts: 1 });   // a：C03 的"请求体准备跨过截止"再叠上 max_attempts = 1（跨模型的决定要等完整请求体 → 候选阶段按最新时刻复核被拒 → 重算）
    await setT('15:00:00', 17);
    const s6 = sid();
    eq([up(await call(relay, req(FLASH), { session: s6 })), hits['new-api'].at(-1)?.model], ['new-api', GLM], 'D06a 准备：高峰把新 Flash 会话分到 GLM@new-api（绑定键 Flash、实际 GLM）');
    await setT('22:59:50', 17);
    const n0 = total('new-api'), nO = hits.opencode.length, o1 = await crossDeadline(s6, '23:05:01', 17);
    eq([o1.status, o1.headers['x-relay-proxy-upstream'], since('new-api', n0), hits.opencode.slice(nO).map(h => h.model), (await recent()).find(r => r.session === sha12(s6))?.attempts], [200, 'opencode', [], [FLASH], 1], 'D06b C03 的场景 + max_attempts = 1：请求体发完之前跨过截止，候选阶段复核准入不通过 → 这次的本地拒绝不占那唯一的一次（New API 新增 0），重算后发了 flash@opencode（200，attempts = 1）');
  }
  { await boot({ ...FD, upstream_gzip_level: 1, upstream_gzip_min_bytes: 100, retry_budget_ms: 600000, max_attempts: 2 });   // b：真正走到"最后一次异步准备之后、创建 request 之前"的 admitted 拒绝
    await setT('22:59:40', 17);
    const s7 = sid();
    eq(up(await call(relay, req(GLM), { session: s7 })), 'new-api', 'D06b2 准备：会话 s7 先在主站绑定 GLM（新会话的第一条请求要先看历史，不会边收边发）');
    acts['new-api|' + GLM] = ['411stream', 'ok'];            // 主站拒收一次分块上传 → 这 10 分钟里这条上游改成"收完再发"：请求已经占到并发槽，要等客户端发完请求体（再加异步 gzip）才创建 request
    const p7 = await crossDeadline(s7, '22:59:41', 17, { model: GLM });   // 也分两段发：请求体没发完时代理已经在边收边发（分块上传），主站才收得到"分块"这一次
    eq([p7.status, p7.headers['x-relay-proxy-upstream'], hits['new-api'].length], [200, 'new-api', 3], 'D06b3 主站拒收分块上传（411）以后，同一个请求改成收完再发成功（主站一共收到：绑定 1 次 + 分块 1 次 + 收完再发 1 次）');
    await reconfig({ max_attempts: 1 });                    // 再把 max_attempts 热加载成 1：下面跨截止的这一条只有一次机会
    await setT('22:59:50', 17);
    const n0 = total('new-api'), nO = hits.opencode.length, o2 = await crossDeadline(s7, '23:05:01', 17, { model: GLM, expectSlot: true });
    eq([o2.gotSlot, o2.status, o2.headers['x-relay-proxy-upstream'], since('new-api', n0), hits.opencode.slice(nO).map(h => [h.model, h.messages]), (await recent()).find(r => r.session === sha12(s7))?.attempts], [true, 200, 'opencode', [], [[FLASH, FRESH]], 1], 'D06b4 已经占到并发槽、请求体发完 + 异步 gzip 之后、真正创建 request 之前被 admitted 拒绝（max_attempts = 1）：这次本地拒绝不占那唯一的一次（New API 新增 0），重算后发了 flash@opencode（200，请求体原样，attempts = 1）');
    delete acts['new-api|' + GLM];
  }
  await boot({ fallbacks: CHAINS, max_attempts: 1, retry_waits_ms: [100] });
  await setT('12:30:00');
  { acts['new-api|' + KIMI] = '403c'; const n0 = total('new-api'), r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, r.json?.error?.type, r.headers.get('x-relay-proxy'), since('new-api', n0)], [429, 'rate_limit_error', 'concurrent-limit-exhausted', [KIMI]], 'D06c 真实首发就撞上 403 并发、max_attempts = 1：唯一的尝试已经用掉 → 不再退避、不去打下一层，归一成 429（上游只有这 1 个请求）'); }
  clearAct(KIMI); await reset();
  { acts['new-api|' + GLM] = '429'; const n0 = total('new-api'), r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, since('new-api', n0), (await recent())[0].attempts], [429, [GLM], 1], 'D06d 真实首发是额度错误、max_attempts = 1：换 key 也得再发一次，没预算了 → 不再发，把真实的 429 交回（GLM 只打了 1 次、Kimi 0 次、attempts = 1）'); }
  clearAct(GLM); await reset();
  { acts['new-api|' + GLM] = '403auth'; const n0 = total('new-api'), r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, since('new-api', n0)], [403, [GLM]], 'D06e 真正的 403 鉴权：原样 403，只打了这 1 次'); }
  clearAct(GLM); await reset();
  for (const [max, budget, want, what] of [
    [3, 60000, [KIMI, KIMI, GLM], 'D06f max_attempts = 3、后面有兼容的下一层：第 1 次 403 并发后还剩 2 次 → 退避一次再试本层；第 2 次还撞上、只剩 1 次 → 直接让给下一层，GLM 用第 3 次成功（下一层保住了 ≥ 1 次）'],
    [3, 10000, [KIMI, GLM], 'D06g 同样 max_attempts = 3，但总预算只有 10 秒（正好是留给下一层的量）：一次也不退避，立刻换 GLM（下一层保住 ≥ 10 秒）'],
    [2, 120000, [KIMI, GLM], 'D06h max_attempts = 2：第 1 次之后只剩 1 次，留给下一层，不在本层退避'],
  ]) {
    await boot({ fallbacks: CHAINS, max_attempts: max, retry_waits_ms: [100], retry_budget_ms: budget });
    await setT('12:30:00');
    acts['new-api|' + KIMI] = '403c';
    const n0 = total('new-api'), r = await call(relay, req(KIMI), { session: sid() });
    eq([r.status, viaHeader(r), since('new-api', n0), (await recent())[0].attempts], [200, GLM, want, want.length], what);
  }
  }   // F 段结束
  // G / H 段共用的三样（2026-12-17f 把它们从 G 段里挪到外面，H 段也用）
  const DAY = { fallbacks: CHAINS };                    // 白天用的配置（baseCfg 里夜间规则是关着的）
  const res0 = async () => { const r = (await H()).resources; return [r.inFlight, r.queued, r.buffered]; };                     // 并发槽 / 队列 / Buffer：都应该是 0
  const keysOf = n => Array.from({ length: n }, (_, i) => ({ key: 'main-' + String(i + 1).repeat(4), group: 'a' }));            // n 把 key 放在同一个组：组内按顺序轮询，第 i 个请求用第 (i mod n + 1) 把
  // ================= G 2026-12-17e 最小发布回归（E01 / E02 统一路由硬约束；E05 / E06 key 池热加载一致性；E07 统一最终发送准入；E08–E10 有效应答才算回探成功） =================
  console.log('=== G ===');
  if (ONLY.includes('G')) {
  const G = name => !process.env.RELAY_G_CASES || process.env.RELAY_G_CASES.split(',').includes(name);   // 环境变量 RELAY_G_CASES=E05a,E07：只跑这几个用例（排查用；每个用例自己起一份代理副本，互不依赖）
  const plainGet = () => fetch(relay + '/v1/models', { headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)', connection: 'close' } });   // 不是 Anthropic 格式的请求（forwardPlain）
  const hexPad = n => { const b = Buffer.allocUnsafe(Math.ceil(n / 2)); for (let i = 0; i < b.length; i += 65536) randomFillSync(b, i, Math.min(65536, b.length - i)); return b.toString('hex').slice(0, n); };   // 半可压缩的填充：gzip 后约 54%，48 MiB 压一遍约 1.7 秒（本机实测）
  const bigBody = (mib, model) => Buffer.from(JSON.stringify(req(model, FRESH, { pad: hexPad(mib * 1048576 - 200) })));
  const post = (data, session, auth = 'Bearer client') => {   // 原始连接发一条 /v1/messages（上游中途断开时 fetch 会抛错，这里把收到的部分留下来）；auth 不是许可名单里的 = 客户端自带凭证（不走池子）
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages?beta=true', agent: false, headers: { 'content-type': 'application/json', authorization: auth, 'user-agent': 'claude-cli/2.1.347 (external, cli)', ...(session ? { 'x-claude-code-session-id': session } : {}), 'content-length': String(data.length) } });
    const s = { status: 0, chunks: [], err: '' };
    s.done = new Promise(resolve => {
      r.on('response', x => { s.status = x.statusCode; x.on('data', c => s.chunks.push(c)); x.on('end', () => resolve(s)); x.on('aborted', () => resolve(s)); x.on('error', () => resolve(s)); });
      r.on('error', e => { s.err = e.code || e.message; resolve(s); });
    });
    s.text = () => Buffer.concat(s.chunks).toString('utf8');
    r.end(data);
    return s;
  };

  // E01（T-01）：routing_rules 把夜间时间窗覆盖成 22:30–07:00（旧字段还是 23:00–08:59）之后，规则评估和发送前准入用的是同一个窗口；排队跨过截止 → New API 新增 0
  if (G('E01')) { const WIN = [{ from: '22:30', toExclusive: '07:00' }];
    await boot({ ...DAY, fallbacks: {}, night_opencode_enabled: true, max_concurrent: 1, routing_rules: [{ id: 'night-limit', match: { timeWindows: WIN } }, { id: 'night-switch', match: { timeWindows: WIN } }] });
    await setT('22:29:50', 17);
    const s1 = sid(), s2 = sid();
    eq((await Promise.all([call(relay, req(GLM), { session: s1 }), call(relay, req(GLM), { session: s2 })])).map(x => up(x)), ['new-api', 'new-api'], 'E01 22:29:50（规则窗口开始之前）两个会话各自绑在主站 GLM');
    await setT('22:34:50', 17);
    acts['new-api|' + GLM] = 'sse-hold';
    const nA = total('new-api'), A = call(relay, req(GLM, LOOP_OPEN), { session: s2 }); A.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'E01b 22:34:50（宽限里）会话 s2 的流式应答已经在主站开始，占着唯一的并发槽');
    delete acts['new-api|' + GLM];
    await setT('22:34:55', 17);
    const B = call(relay, req(GLM, TOOL_STEP), { session: s1 }); B.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'E01c 22:34:55 会话 s1 的请求排在 s2 的后面（截止 22:35:00 之前拿不到槽）');
    await setT('22:35:10', 17);                          // 过了规则里的截止（22:30 + 300 秒）；按旧字段算的窗口要到 23:00 才开始
    held.shift().end();
    const [xa, xb] = await Promise.all([A, B]);
    eq([xa.status, xb.status, up(xb), viaHeader(xb), since('new-api', nA)], [200, 200, 'opencode', FLASH, [GLM]], 'E01d s2 的流是截止前开始的：自然走完 200（不打断）；s1 拿到槽时已过截止 → New API 新增 0（主站此后一条都没多收），改发 flash@opencode');
    const nP = total('new-api'), p = await plainGet();
    eq([p.status, (await p.json())?.error?.type, total('new-api') - nP], [503, 'api_error', 0], 'E01e 同一时刻不是 Anthropic 格式的请求（GET /v1/models）：按规则窗口回夜间 503，不发主站');
    const g = (await H()).night;
    eq([g.enabled, g.from, g.to, g.active, g.graceSeconds], [true, '22:30', '06:59', true, 300], 'E01f 健康检查 / 设置里的夜间时段跟着规则走：22:30–06:59（旧字段 night_opencode_from/to 还是 23:00–08:59）');
    eq(await res0(), [0, 0, 0], 'E01g 结束后并发槽 / 队列 / Buffer 归零');
  }

  // E02（T-01）：夜间开着、night_providers 写成不存在的 provider = 非法配置：热加载保留上一份有效配置（夜间规则不静默失效）；冷启动也起不来
  if (G('E02')) { await boot({ ...DAY, night_opencode_enabled: true });
    await setT('23:10:00', 17);
    await reconfigBad({ night_providers: ['opencode-typo'] }, /night_providers/, 'E02 23:10 夜间规则开着，night_providers 热加载成不存在的 provider');
    const n0 = total('new-api'), r = await call(relay, req(GLM), { session: sid() });
    eq([r.status, up(r), viaHeader(r), since('new-api', n0)], [200, 'opencode', FLASH, []], 'E02b 被拒的那份配置没有半生效：23:10 的 GLM 请求照常按夜间规则改发 flash@opencode，New API 新增 0');
    await reconfig({ night_opencode_enabled: false, night_providers: ['opencode-typo'] });
    eq([(await H()).night.enabled, (await H()).config.state], [false, 'ok'], 'E02c 夜间规则明确关着的时候，名单里写了不存在的名字不拦（夜间本来就不生效，谈不上被静默解除）；之后想在设置里把夜间规则打开，会被同一条检查拦住');
    cfg = { ...DAY, night_opencode_enabled: true };
    await proc?.stop(); proc = null;
    sb.write('relay-proxy.config.json', { ...cfg, night_providers: ['opencode-typo'] });
    let started = false;
    try { proc = await startProxy(sb.script, relay, { args: clock.args, ready: async () => { await delay(1500); return !!((await health(relay).catch(() => null))?.ok); } }); started = true; } catch { /* 起不来才对 */ }
    eq(started, false, 'E02d 配置文件里就是这份写错的名单：代理起不来（不会带着"夜间规则已失效"的状态去转发请求）');
  }

  // E05a（T-03）：排队期间这把 key 被停用（挪进 disabled_groups）→ 拿到槽以后不再用它发，重新选一把；本地重选不占真实尝试次数
  if (G('E05a')) { const ks = keysOf(3);
    sb.write(mainKeys, { keys: ks, allow: ['client'] });
    await boot({ ...DAY, fallbacks: {}, max_concurrent: 1 });
    await setT('12:30:00');
    acts['new-api|' + GLM] = 'hold';
    const b = sid(), R1 = call(relay, req(GLM), { session: sid() }); R1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'E05a R1 占着主站唯一的并发槽');
    eq(held[0].h.auth, 'Bearer main-1111', 'E05a0 R1 用的是 main-1111');
    const R2 = call(relay, req(GLM), { session: b }); R2.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'E05a2 R2 排进队列（按顺序轮到 main-2222）');
    sb.write(mainKeys, { keys: [ks[0], ks[2]], allow: ['client'], disabled_groups: { off: { keys: [ks[1]] } } });   // main-2222 停用：挪出 keys
    ok(!!(await settle(h => h.keyPool.keys.length === 2)), 'E05a3 R2 还在排队的时候 key 池热加载了：现在只有 2 把 key');
    delete acts['new-api|' + GLM];
    const n1 = total('new-api');
    held.shift().end();
    const [x1, x2] = await Promise.all([R1, R2]);
    eq([x1.status, x2.status, x2.headers.get('x-relay-proxy-key'), seq('new-api', n1), (await recent()).find(r => r.session === sha12(b))?.attempts], [200, 200, '#1(*1111)', ['main-1111:glm-5.4'], 1], 'E05a4 R1 结束以后 R2 才发：没有用已经停用的 main-2222（上游收不到它），重新选了 main-1111；R2 只真正发了 1 次（本地重选不算尝试）');
    eq(await res0(), [0, 0, 0], 'E05a5 结束后并发槽 / 队列 / Buffer 归零');
  }

  // E05b（T-03）：排队期间 key 池重新加载过（实例换了），前面那条请求晚到的 401 要记到当前池里同一把 key 上；排队的 R3 不再用这把 key 发
  if (G('E05b')) { const ks = keysOf(2);
    sb.write(mainKeys, { keys: ks, allow: ['client'] });
    await boot({ ...DAY, fallbacks: {}, max_concurrent: 1 });
    await setT('12:30:00');
    acts['new-api|' + GLM] = 'hold';
    const R1 = call(relay, req(GLM), { session: sid() }); R1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'E05b R1（main-1111）占着唯一的并发槽，上游压着');
    sb.write(mainKeys, { keys: ks, allow: ['client'], group_notes: { a: 'reloaded' } });   // 同一批 key 重新写一遍：修改时间变了 → 重新加载（新的池实例）
    ok(!!(await settle(h => h.keyPool.groupNotes.a === 'reloaded')), 'E05b2 key 池重新加载了（实例换了，key 还是那两把）');
    delete acts['new-api|' + GLM]; acts['new-api|' + GLM + '|main-1111'] = '401';
    const R3 = call(relay, req(GLM), { session: sid() }); R3.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'E05b3 重新加载之后到达的 R3 在新池上选 key、排队（轮到的还是 main-1111）');
    const n1 = total('new-api');
    held.shift().fail(401, ERR[401][1]);                 // R1 的上游应答：main-1111 无效（401）
    const [x1, x3] = await Promise.all([R1, R3]);
    eq([x1.status, x3.status, seq('new-api', n1)], [200, 200, ['main-2222:glm-5.4', 'main-2222:glm-5.4']], 'E05b4 R1 的 401 记到了当前池里的 main-1111 上：R1 换 main-2222 重发成功；排在后面的 R3 拿到槽时不再用 main-1111（上游在这次 401 之后没再收到它），直接用 main-2222');
    eq((await H()).keyPool.keys.map(k => k.state), ['cooling 60min', 'active'], 'E05b5 健康检查：当前池里 main-1111 已熔断 60 分钟（401），main-2222 可用');
    eq(await res0(), [0, 0, 0], 'E05b6 结束后并发槽 / 队列 / Buffer 归零');
  }

  // E06（T-03）：请求在途期间 key 池热加载（下标全变），随后它拿到额度错误 → 熔断要记到当前池里同一把 key 上；盯着这把 key 的会话接下来换别的 key
  if (G('E06')) { const ks = keysOf(3);
    sb.write(mainKeys, { keys: ks, allow: ['client'] });
    await boot({ ...DAY, fallbacks: {}, key_probes_per_level: 1 });   // 这一条请求在 GLM 上只试一把 key：额度错误之后不再换 key 重发
    await setT('12:30:00');
    const s = sid(), r0 = await call(relay, req(GLM), { session: s });
    eq([r0.status, r0.headers.get('x-relay-proxy-key')], [200, '#1(*1111)'], 'E06 会话 s 的第一条请求成功：session-sticky 盯住 main-1111');
    acts['new-api|' + GLM] = 'hold';
    const R1 = call(relay, req(GLM, LOOP_OPEN), { session: s }); R1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'E06b 会话 s 的第二条请求还盯着 main-1111，在上游压着（在途）');
    sb.write(mainKeys, { keys: [...ks].reverse(), allow: ['client'], group_notes: { a: 'reordered' } });   // 3 把 key 反序：main-1111 从第 1 个变成第 3 个
    ok(!!(await settle(h => h.keyPool.groupNotes.a === 'reordered' && h.keyPool.keys[0].label.includes('3333'))), 'E06c 请求在途的时候 key 池热加载：同一批 key、下标全变了');
    delete acts['new-api|' + GLM];
    const n1 = total('new-api');
    held.shift().fail(429, ERR[429][1]);                 // 上游对 main-1111 回额度错误（2056）
    const x1 = await R1, k1111 = (await state()).groups.flatMap(g => g.keys).find(k => k.label.includes('1111'));
    eq([x1.status, k1111?.label.slice(0, 3), k1111?.usable, k1111?.state], [429, '#3(', false, '暂不用于 glm-5.4（5 分钟）'], 'E06d R1 拿到 429（key_probes_per_level = 1，不换 key 重发）；额度错误记到了当前池里的 main-1111（现在排第 3 个）上：这 5 分钟不用于 glm-5.4');
    const r2 = await call(relay, req(GLM), { session: s });
    eq([r2.status, r2.headers.get('x-relay-proxy-key'), seq('new-api', n1)], [200, '#1(*3333)', ['main-3333:glm-5.4']], 'E06e 会话 s 的第三条请求：盯着的 main-1111 已经熔断，换到 main-3333（上游没再收到 main-1111）');
    eq(await res0(), [0, 0, 0], 'E06f 结束后并发槽 / 队列 / Buffer 归零');
  }

  // E07（T-04）：重发之前的异步 gzip 期间总预算用完 → 创建 request 之前的最终准入不再放行：零新增上游请求
  if (G('E07')) { sb.write(mainKeys, { keys: KEYS, allow: ['client'] });
    await boot({ ...DAY, retry_budget_ms: 600000 });
    await setT('12:30:00');
    const s7 = sid();
    eq(up(await call(relay, req(GLM), { session: s7 })), 'new-api', 'E07 准备：会话 s7 绑在主站 GLM');
    acts['new-api|' + GLM] = ['411stream', 'ok'];        // 第一次（边收边发的分块上传）主站不收 → 同一个请求改用整份重发（异步 gzip 之后才创建 request）
    const n0 = total('new-api'), R = call(relay, null, { raw: bigBody(48, GLM), session: s7 }); R.catch(() => {});
    ok(!!(await waitUntil(() => total('new-api') === n0 + 1, { timeoutMs: 20000, stepMs: 20 })), 'E07b 主站收到了边收边发的那一次（回 411）');
    await delay(150);
    bump(601000);                                        // 此刻代理正在异步 gzip 这 48 MiB（本机约 1.7 秒）：把假时钟拨过 retry_budget_ms
    const r7 = await R;
    eq([r7.status, r7.json?.error?.type, Number(r7.headers.get('retry-after')) > 0, since('new-api', n0), total('opencode'), await res0()], [503, 'api_error', true, [GLM], 0, [0, 0, 0]], 'E07c gzip 结束、创建 request 之前复核总预算：已用完 → 不发（主站只多收到被拒的那 1 次，OpenCode 0 次），回 503 + Retry-After；并发槽 / 队列 / Buffer 归零');
  }

  // E08–E10（T-05）：回探只有拿到有效应答才算成功 —— HTTP 500（E08）、不完整的 message_start（E09）都不算；完整的 JSON、完整的 SSE、有效 message_start 之后断流（E10）都算
  if (G('E08')) { await boot({ ...DAY, fallbacks: {}, fallback_probe_ms: 30000 });
    await setT('12:30:00');
    const usableTails = async () => (await state()).groups.filter(g => g.upstream === 'new-api').flatMap(g => g.keys).filter(k => k.usable).map(k => k.label.slice(4, -1));   // 此刻主站还能用于 glm-5.4 的 key（尾号；label 形如 "#1(…1111)"）
    for (const [tag, what, good, why] of [['E08', 500, false, 'HTTP 500'], ['E09', 'sse-ev-cut', false, '只有 event 行'], ['E09', 'sse-badjson', false, 'data 不是合法 JSON'], ['E09', 'sse-noblank-cut', false, 'JSON 合法、没有空行就断线'], ['E09', 'sse-noblank-end', false, 'JSON 合法、没有空行、HTTP 正常 end'], ['E10', 'ok', true, '完整的 JSON 200'], ['E10', 'sse', true, '完整的 SSE'], ['E10', 'sse-start-cut', true, '有效 message_start 之后断流']]) {
      await reset(); acts['new-api|' + GLM] = '429';
      const n0 = total('new-api'), r0 = await call(relay, req(GLM), { session: sid() });   // 3 把 key × glm 各报一次额度错误 → 全部熔断
      bump(31000);                                       // 过了回探间隔（30 秒）
      acts['new-api|' + GLM] = what;
      const P = post(Buffer.from(JSON.stringify(req(GLM))), what === 'ok' ? '' : sid()); P.done.catch(() => {});   // 「完整的 JSON 200」这一种不带会话 ID：回探成功和这个请求有没有会话绑定无关
      await Promise.race([P.done, delay(4000)]);
      const odd = SSE_ODD[what];
      if (odd && odd[1]) { ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 2000, stepMs: 10 })), `${tag}（${why}）假上游把这一段发出去了`); held.shift().cut(); await Promise.race([P.done, delay(2000)]); await delay(100); }
      const n1 = total('new-api'), open = (await usableTails()).join(), fo = (await H()).fallbackOpen[GLM];
      delete acts['new-api|' + GLM];
      const next = await call(relay, req(GLM), { session: sid() });
      eq([r0.status, n1 - n0, P.status, open, good ? fo === undefined : fo?.skip.includes(GLM), next.status, total('new-api') - n1, good ? next.headers.get('x-relay-proxy-key') : ''],
        [429, 4, what === 500 ? 500 : 200, good ? '1111' : '', true, good ? 200 : 429, good ? 1 : 0, good ? '#1(*1111)' : ''],
        `${tag}（${why}）：先把 3 把 key × glm 都打成额度错误（429）；过了回探间隔放一个请求回去探，上游${good ? '给了有效应答 → 回探成功：那把 key（1111）恢复，下一条请求直接用它、200' : '没有给有效应答 → 不算成功：3 把 key 仍在熔断，下一条请求 429、不打上游'}`);
    }
    eq(await res0(), [0, 0, 0], 'E08–E10 结束后并发槽 / 队列 / Buffer 归零');
  }
  // E08b–E10b（T-05）：客户端自带凭证的请求（凭证不在许可名单里 → 不走池子）也会回探，走同一条规则。整级冷却也是在这个确认点解除的 —— 它不能只对走池子的请求做
  // （2026-12-18 第一轮全量回归里 test_chain 的 D7 / D8 抓到过一次只对走池子的请求做的实现）。RELAY_G_CASES=E08b 可以只跑这一块
  if (G('E08b')) {
    await boot({ ...DAY, fallback_probe_ms: 30000 });      // 带兜底链（GLM → Kimi）才有回探
    await setT('12:30:00');
    for (const [tag, what, good, why] of [['E08b', 500, false, 'HTTP 500'], ['E09b', 'sse-noblank-end', false, 'JSON 合法、没有空行、HTTP 正常 end'], ['E10b', 'ok', true, '完整的 JSON 200']]) {
      await reset(); acts['new-api|' + GLM] = '429'; acts['new-api|' + KIMI] = '429';
      const n0 = total('new-api'), a = post(Buffer.from(JSON.stringify(req(GLM))), undefined, 'Bearer own-token'); await a.done;   // 自带凭证：GLM、兜底的 Kimi 各报一次额度错误 → 这一格熔断
      bump(31000);                                         // 过了回探间隔（30 秒）
      acts['new-api|' + GLM] = what;
      const P = post(Buffer.from(JSON.stringify(req(GLM))), undefined, 'Bearer own-token'); await Promise.race([P.done, delay(4000)]);   // 这一条是回探
      const n1 = total('new-api');
      const c = post(Buffer.from(JSON.stringify(req(GLM))), undefined, 'Bearer own-token'); await Promise.race([c.done, delay(4000)]);   // 下一条：GLM 没恢复的话，这一条不碰 GLM，而是去探同样过了回探间隔的兜底 Kimi（上游照旧回 429）
      delete acts['new-api|' + GLM]; delete acts['new-api|' + KIMI];
      eq([a.status, n1 - n0, P.status, c.status, since('new-api', n1)], [429, 3, what === 500 ? 500 : 200, good ? 200 : 429, [good ? GLM : KIMI]],
        `${tag}（自带凭证，${why}）：GLM 和兜底的 Kimi 各被额度错误拒一次（429 交回）；过了回探间隔放一个自带凭证的请求回去探 GLM，上游${good ? '给了有效应答 → 回探成功：整级冷却解除，下一条请求直接打 GLM（上游收到的是 glm-5.4）、200' : '没有给有效应答 → 不算成功：GLM 这一格仍在熔断，下一条请求不碰 GLM（上游只收到对 Kimi 的回探）、429'}`);
    }
    eq(await res0(), [0, 0, 0], 'E08b–E10b 结束后并发槽 / 队列 / Buffer 归零');
  }
  }   // G 段结束
  // ================= H 2026-12-17f 最小修复回归（H04–H06：这个请求不再选的 key —— half-open 回探、额度错误后的 key 轮换都遵守；别的请求照常回探） =================
  console.log('=== H ===');
  if (ONLY.includes('H')) {
  const HC = name => !process.env.RELAY_H_CASES || process.env.RELAY_H_CASES.split(',').includes(name);   // 环境变量 RELAY_H_CASES=H04,H05：只跑这几个用例（排查用；每个用例自己起一份代理副本，互不依赖）
  // shunned = 这个请求在发送前发现"已经不可用 / 被删掉"的 key（按稳定 ID）：这个请求里不再选它。17e 只在"正常选 key"那一处过滤；回探（tryProbe 挑冷却最早到期的 key）和
  // 额度错误后的 key 轮换没有过滤 —— 同一个请求刚说过"不再用它发送"，转头又拿它回探 / 重发。这三条用的都是真实发到上游的请求（用的是哪把 key）来查

  // H04：池里只有一把 key。R 排队期间别的请求把这把 key 熔断了 → R 不再用它：不拿它发，也不拿它回探（17e 基线：R 自己拿这把它刚放弃的 key 回探了一次）。
  // R 没有能回探的 key 就不占回探的名额：紧接着来的 Y（没放弃过 key）同一时刻就能回探、恢复
  if (HC('H04')) { sb.write(mainKeys, { keys: keysOf(1), allow: ['client'] });
    await boot({ ...DAY, fallbacks: { [KIMI]: [GLM] }, max_concurrent: 1 });
    await setT('12:30:00');
    acts['new-api|' + KIMI] = '429';
    acts['new-api|' + GLM + '|main-1111'] = ['hold', '429'];   // Z 的那一次：压着；之后用 main-1111 发 glm 的请求：额度错误
    const Z = call(relay, req(KIMI), { session: sid() }); Z.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'H04 Z（请求 Kimi，额度错误后兜底到 GLM）正用池里唯一的那把 key main-1111 发 GLM，压在上游、占着唯一的并发槽');
    const R = call(relay, req(GLM), { session: sid() }); R.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'H04b R 到达：此刻 main-1111 还可用，R 选了它、排在 Z 的后面');
    const n1 = total('new-api');
    held.shift().fail(503, ERR[503][1]);                   // Z 的 GLM 这一级回 503：main-1111 × glm-5.4 熔断 5 分钟
    const z = await Z;
    eq([z.status, since('new-api', n1)], [503, []], 'H04c Z：GLM 这一级只有这一把 key，503 交回；这个请求到此为止（上游在它之后没有新请求）');
    const r = await R;
    eq([r.status, since('new-api', n1)], [503, []], 'H04d R 拿到槽时 main-1111 已经熔断 → 这个请求不再用它：不拿它发、也不拿它回探；池里没有别的 key → 不回探，把最近一次的上游报错（Z 的 503）带回。上游在 Z 之后没有再收到 R 的请求');
    acts['new-api|' + GLM + '|main-1111'] = 'ok';
    const y = await call(relay, req(GLM), { session: sid() });
    eq([y.status, since('new-api', n1), (await H()).keyPool.keys[0].state], [200, [GLM], 'active'], 'H04e 紧接着来的 Y（没有放弃过 key）：R 没有占掉回探的名额 —— Y 同一时刻就能用 main-1111 回探，上游给 200 → 回探成功，main-1111 恢复可用');
    eq(await res0(), [0, 0, 0], 'H04f 结束后并发槽 / 队列 / Buffer 归零');
  }

  // H05：池里有三把 key。2222 / 3333 早已因 401 熔断（60 分钟），R 排队期间 main-1111 也（额度错误）熔断了 → R 不再用它。整层都在熔断、到了回探间隔 →
  // 用"没被这个请求放弃的 key 里冷却最早到期的那把"（2222）回探。17e 基线：R 拿它刚放弃的 main-1111 回探
  if (HC('H05')) { const ks = [{ key: 'main-2222', group: 'a' }, { key: 'main-3333', group: 'a' }, { key: 'main-1111', group: 'a' }];
    sb.write(mainKeys, { keys: ks, allow: ['client'] });
    await boot({ ...DAY, fallbacks: { [KIMI]: [GLM] }, max_concurrent: 1 });
    await setT('12:30:00');
    acts['new-api|' + GLM + '|main-2222'] = '401'; acts['new-api|' + GLM + '|main-3333'] = '401';   // 组内按顺序轮询：第一个请求先拿到 2222、第二个先拿到 3333，都是 401（换到 1111 成功）
    const z0 = await call(relay, req(GLM), { session: sid() }), z1 = await call(relay, req(GLM), { session: sid() });
    eq([z0.status, z1.status, seq('new-api', 0), (await H()).keyPool.keys.map(k => k.state)], [200, 200, ['main-2222:glm-5.4', 'main-1111:glm-5.4', 'main-3333:glm-5.4', 'main-1111:glm-5.4'], ['cooling 60min', 'cooling 60min', 'active']], 'H05 准备：2222 / 3333 各被 401 熔断 60 分钟，两个请求都换到 main-1111 成功；现在只有 main-1111 可用');
    acts['new-api|' + GLM + '|main-2222'] = '429'; acts['new-api|' + KIMI] = '429';
    acts['new-api|' + GLM + '|main-1111'] = ['hold', '429'];   // Z 的那一次：压着；之后用 main-1111 发 glm 的请求：额度错误
    const Z = call(relay, req(KIMI), { session: sid() }); Z.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'H05b Z（请求 Kimi，额度错误后兜底到 GLM）正用 main-1111 发 GLM，压在上游、占着唯一的并发槽');
    const R = call(relay, req(GLM), { session: sid() }); R.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'H05c R 到达：此刻 main-1111 还可用，R 选了它、排在 Z 的后面');
    const n1 = total('new-api');
    held.shift().fail(429, ERR[429][1]);                    // Z 的 GLM 这一级报额度错误：main-1111 × glm-5.4 熔断 5 分钟（Z 没有别的 key 可换，429 交回、不回探）
    const z = await Z;
    eq([z.status, since('new-api', n1)], [429, []], 'H05d Z：GLM 这一级没有别的 key 可换，429 交回；这个请求到此为止（上游在它之后没有新请求）');
    const r = await R;
    eq([r.status, seq('new-api', n1)], [429, ['main-2222:glm-5.4']], 'H05e R 拿到槽时 main-1111 已经熔断 → 这个请求不再用它；整层都在熔断、到了回探间隔 → 用没被它放弃的 key 里冷却最早到期的 main-2222 回探（额度错误，429 交回）。上游在 Z 之后收到的回探请求用的是 2222，没有 R 用 1111 发的');
    eq(await res0(), [0, 0, 0], 'H05f 结束后并发槽 / 队列 / Buffer 归零');
  }

  // H06：额度错误之后的 key 轮换也不选这个请求已经放弃的 key —— 哪怕此刻它又可用了（这里：请求在途的时候清空了熔断）
  if (HC('H06')) { const ks = keysOf(2);
    sb.write(mainKeys, { keys: ks, allow: ['client'] });
    await boot({ ...DAY, fallbacks: {}, max_concurrent: 1 });
    await setT('12:30:00');
    acts['new-api|' + GLM] = 'hold';
    const R1 = call(relay, req(GLM), { session: sid() }); R1.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'H06 R1（main-1111）占着主站唯一的并发槽，上游压着');
    sb.write(mainKeys, { keys: ks, allow: ['client'], group_notes: { a: 'reloaded' } });   // 同一批 key 重新写一遍：新的池实例，组内轮询从头来
    ok(!!(await settle(h => h.keyPool.groupNotes.a === 'reloaded')), 'H06b key 池重新加载了（实例换了，key 还是那两把）');
    const rSid = sid(), R = call(relay, req(GLM), { session: rSid }); R.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'H06c R 到达：轮询从头来，又选到 main-1111，排在 R1 的后面');
    held.shift().fail(429, ERR[429][1]);                   // R1 的 main-1111 报额度错误 → main-1111 × glm-5.4 熔断 5 分钟
    ok(!!(await waitUntil(() => held.length === 1 && held[0].h.auth === 'Bearer main-2222', { timeoutMs: 3000, stepMs: 10 })), 'H06d R 先拿到槽：不再用已经熔断的 main-1111，换 main-2222 发出（上游压着）；R1 排在它后面，等着换 key 重发');
    const n2 = total('new-api');                           // 从这里起上游收到的请求：R 的那一枚已经发出去了（上面的 main-2222），接下来只该有 R / R1 换 key 之后的重发
    await reset();                                         // 清空熔断：main-1111 又可用了
    eq((await H()).keyPool.keys.map(k => k.state), ['active', 'active'], 'H06e 清空熔断之后两把 key 都可用');
    delete acts['new-api|' + GLM];
    held.shift().fail(429, ERR[429][1]);                   // R 的 main-2222 也报额度错误 → 这个请求要换 key
    const [x1, x] = await Promise.all([R1, R]), after = hits['new-api'].slice(n2);
    eq([x.status, x1.status, after.map(h => h.auth.replace(/^Bearer /, '')), after.filter(h => h.session === rSid).length], [429, 200, ['main-1111'], 0], 'H06f R 换 key 的时候不选它已经放弃过的 main-1111（哪怕清空熔断之后它又可用了）；池里没有别的可换 → 429 交回，上游没有再收到 R 用 main-1111 发的请求。这之后上游多收到的那个请求是 R1 重发的（它没放弃过 main-1111；它的 main-2222 刚被 R 的额度错误熔断，所以换回 1111）、200');
    eq(await res0(), [0, 0, 0], 'H06g 结束后并发槽 / 队列 / Buffer 归零');
  }
  }   // H 段结束
  // ================= 19b C-01：混合目录 / 前缀重写 / 静态冲突 / 跨 key 改价 =================
  console.log('=== 19b C-01 混合目录身份与分类 ===');
  {
    const fx = await createGoFreeFixture('release-c01');
    try {
      fx.setClock('12:00:00', 19);
      const mixed = [
        catalogItem(GF_GLM, { price: 1 }), catalogItem(GF_KIMI, { price: 1 }), catalogItem(GF_M4, { price: 1 }),
        publicFree(GF_Q), publicFree('beam-contributor'), publicFree('iceman-contributor-free'), catalogItem('plain-zero'),
      ];
      fx.setCatalog(mixed);
      await fx.boot({ waitEligible: 3 });
      // 前缀 Flash（目录里已移除 Flash）：普通正文与 gzip 正文各发一次，上游正文不许带前缀
      for (const [tag, extra] of [['普通正文', {}], ['gzip 正文', { pad: 'x'.repeat(6000) }]]) {
        fx.resetHits();
        const r = await fx.ask('opencode_go/' + GF_FLASH, { extra });
        eq([r.status, fx.seq(), fx.hits[0]?.body?.model], [200, ['go/' + GF_FLASH], GF_FLASH], `19b-C-01 ${tag}：带前缀 Flash 发一次且上游正文用真实 wire ID`);
      }
      fx.resetHits();
      const rUnk = await fx.ask('opencode_go/no-such-model');
      eq([rUnk.status, fx.hits.length], [404, 0], '19b-C-01b 未知 Go 前缀目标 404 且 0 发送');
      fx.resetHits();
      const rPreV = await fx.ask('opencode_go/' + GF_V);
      eq([rPreV.status, fx.hits.length], [400, 0], '19b-C-01c 带前缀 go-free 400 且 0 发送');
      for (const [id, expectSeq] of [[GF_GLM, ['main/' + GF_GLM]], [GF_KIMI, ['main/' + GF_KIMI]], [GF_FLASH, ['go/' + GF_FLASH]], [GF_M4, ['main/' + GF_M4]]]) {
        fx.resetHits();
        const r = await fx.ask(id);
        eq([r.status, fx.seq()], [200, expectSeq], `19b-C-01d 混合目录下普通模型 ${id} 仍按原分类路由`);
      }
      const stateFile = path.join(path.dirname(fx.persistFile), 'go-free-' + fx.port, 'go-free-state.v1.json');
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      eq([[GF_GLM, GF_KIMI, GF_FLASH, GF_M4, 'plain-zero'].some(id => st.knownFreeIds.includes(id)), [GF_Q, 'beam-contributor', 'iceman-contributor-free'].every(id => st.knownFreeIds.includes(id))], [false, true], '19b-C-01e 状态历史只记免费证据 ID，付费/零价无证据模型不污染');

      // 静态真实免费冲突：把 alpha-free 配进静态 model_upstreams，目录里又有免费证据 → 仅隔离 alpha-free
      fx.setCatalog([...mixed, publicFree(GF_A)]);
      fx.catalogByAuth = null;
      await fx.boot({ over: { model_upstreams: { opencode: { models: [GF_FLASH, GF_A] } } }, waitEligible: 3 });
      fx.resetHits();
      const rCol = await fx.ask(GF_A);
      eq([rCol.status, rCol.headers.get('x-relay-proxy-reject'), fx.hits.length], [403, 'go-free-collision', 0], '19b-C-01f 静态真实免费冲突只拒绝对应 ID（403 go-free-collision、0 发送）');
      for (const [id, expectSeq] of [[GF_GLM, ['main/' + GF_GLM]], [GF_KIMI, ['main/' + GF_KIMI]], [GF_FLASH, ['go/' + GF_FLASH]], [GF_M4, ['main/' + GF_M4]]]) {
        fx.resetHits();
        const r = await fx.ask(id);
        eq([r.status, fx.seq()], [200, expectSeq], `19b-C-01g 静态冲突下普通模型 ${id} 仍可通`);
      }

      // 跨 key 改价：key1 目录 alpha 免费，key2 目录 alpha 付费 → 冲突只隔离 alpha，不污染普通模型
      fx.setKeys({ go: [{ key: 'go-key-0001', group: 'a', account: 'ws1' }, { key: 'go-key-0002', group: 'a', account: 'ws2' }] });
      fx.setCatalogByAuth({
        'Bearer go-key-0001': { status: 200, data: [publicFree(GF_A), publicFree(GF_B), catalogItem(GF_GLM, { price: 1 }), catalogItem(GF_KIMI, { price: 1 })] },
        'Bearer go-key-0002': { status: 200, data: [catalogItem(GF_A, { price: 1 }), publicFree(GF_B), catalogItem(GF_GLM, { price: 1 }), catalogItem(GF_KIMI, { price: 1 })] },
      });
      await fx.boot({ over: { model_upstreams: { opencode: { models: [GF_FLASH] } } }, waitEligible: 1 });
      fx.resetHits();
      const rPrice = await fx.ask(GF_A);
      eq([rPrice.status, rPrice.headers.get('x-relay-proxy-reject'), fx.hits.length], [403, 'go-free-collision', 0], '19b-C-01h 跨 key 免费/收费证据矛盾：对应 ID 被隔离，0 发送');
      fx.resetHits();
      const rOkB = await fx.ask(GF_B);
      eq([rOkB.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-01i 跨 key 改价冲突只隔离 alpha，未冲突免费 B 仍可用');
      fx.resetHits();
      const rOkG = await fx.ask(GF_GLM);
      eq([rOkG.status, fx.seq()], [200, ['main/' + GF_GLM]], '19b-C-01j 跨 key 改价后普通 GLM 仍走主站');
    } finally { await fx.close(); }
  }
  // ================= 19b C-04：发送边界 / 重放判断（连接前失败、写后断连、超时、SSE、取消、非流半截） =================
  console.log('=== 19b C-04 发送边界与不可重放 ===');
  {
    const settled = async fx => waitUntil(async () => { const r = (await fx.health()).resources; return r && r.inFlight === 0 && r.queued === 0 && r.buffered === 0; }, { timeoutMs: 5000, stepMs: 30 });
    // 连接前失败：测试副本内只在 alpha-free 创建真实 socket 之前注入"确证未接通"的失败
    const preFailPatch = (text, rel) => {
      if (rel !== 'core/transport.mjs') return text;
      const needle = "  async send(ep, o, tr = null) {\n    const headers = o.headers, signal = o.signal, admitted = typeof o.admitted === 'function' ? o.admitted : null;";
      if (!text.includes(needle)) return text;
      const inject = needle + `
    if (tr && Buffer.isBuffer(o.body) && typeof o.onCreated === 'function') {
      let mid = ''; try { const j = JSON.parse(o.body.toString('utf8')); mid = j && j.model || ''; } catch { /* 非 JSON */ }
      if (mid === 'alpha-free') {
        const st = { created: true, connected: false, wrote: false, responseReceived: false };
        o.onCreated({ destroy() {} }, st);
        throw new TransportError('ECONNREFUSED', 'connect ECONNREFUSED (injected guaranteed-not-connected)', { sendState: st });
      }
    }`;
      return text.replace(needle, inject);
    };
    const fx = await createGoFreeFixture('release-c04', { patchBuild: preFailPatch });
    try {
      fx.setClock('12:00:00', 19);
      fx.setCatalog([publicFree(GF_A), publicFree(GF_B)]);
      await fx.boot({ waitEligible: 2 });
      fx.resetHits();
      const rpc = await fx.ask(GF_V);
      eq([rpc.status, fx.seq(), !!await settled(fx)], [200, ['go/' + GF_B], true], '19b-C-04 连接前失败（确证未接通）：直调 V 按序改试下一个免费 ID B 并成功一次，资源回基线');
      fx.setClock('12:00:20', 19);
      fx.resetHits();
      const rPcPin = await fx.ask(GF_A);
      eq([rPcPin.status, fx.seq(), !!await settled(fx)], [502, [], true], '19b-C-04b 连接前失败：点名 A 不跨 ID、不转外层，502 且 0 个实际上游命中');
      fx.setClock('12:00:40', 19);
      fx.resetHits();
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 429, body: { error: { message: '[1308] quota exhausted' } } } : undefined);
      const rPcNest = await fx.ask(GF_GLM, { session: sid() });
      eq([rPcNest.status, fx.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_B]], '19b-C-04c 连接前失败：嵌套段 GLM 耗尽后可改试下一个免费 ID B，不借外层 Kimi');
      eq(!!await settled(fx), true, '19b-C-04d 连接前失败嵌套结束后资源回基线');
    } finally { await fx.close(); }

    const fx2 = await createGoFreeFixture('release-c04b');
    try {
      fx2.setClock('12:00:00', 19);
      fx2.setCatalog([publicFree(GF_A), publicFree(GF_B)]);
      await fx2.boot({ waitEligible: 2 });
      // 写后断连：直调 / 点名 / 嵌套
      const dropAfterBody = (hit, { req }) => { if (hit.model === GF_A) { req.socket.destroy(); return null; } };
      fx2.behavior = dropAfterBody; fx2.resetHits();
      const d1 = await fx2.ask(GF_V);
      eq([d1.status, fx2.seq()], [502, ['go/' + GF_A]], '19b-C-04e 写后断连：直调 V 只有 go/A 一次、本地 502，不重放 B/Kimi');
      fx2.resetHits();
      const d2 = await fx2.ask(GF_A);
      eq([d2.status, fx2.seq()], [502, ['go/' + GF_A]], '19b-C-04f 写后断连：点名 A 只发一次、502');
      fx2.resetHits();
      fx2.behavior = (hit, c) => { if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } }; return dropAfterBody(hit, c); };
      const d3 = await fx2.ask(GF_GLM, { session: sid() });
      eq([d3.status, fx2.seq()], [502, ['main/' + GF_GLM, 'go/' + GF_A]], '19b-C-04g 写后断连：嵌套 GLM 耗尽 → A 断连后本地 502，不再转 B / 外层 Kimi');
      eq(!!await settled(fx2), true, '19b-C-04h 写后断连结束后活动槽 / 队列 / 缓冲回基线');

      // 上游空闲超时（上传完成但长时间无响应）：直调 + 点名
      await fx2.boot({ over: { idle_timeout_ms: 1000 }, waitEligible: 2 });
      fx2.behavior = (hit, { res }) => { if (hit.model === GF_A) { fx2.held.push({ kind: 'biz', res }); return null; } };
      fx2.resetHits();
      const t1 = await fx2.ask(GF_V);
      eq([t1.status, fx2.seq()], [502, ['go/' + GF_A]], '19b-C-04i 上传后超时（无响应）：直调 V 只有 go/A 一次、502，不重放');
      fx2.resetHits();
      const t2 = await fx2.ask(GF_A);
      eq([t2.status, fx2.seq()], [502, ['go/' + GF_A]], '19b-C-04j 上传后超时：点名 A 只发一次、502');
      for (const h of fx2.held.splice(0)) { try { h.res.destroy(); } catch { /* ignore */ } }
      eq(!!await settled(fx2), true, '19b-C-04k 超时结束后资源回基线');

      // SSE 开始后断连：不重放
      await fx2.boot({ waitEligible: 2 });
      fx2.behavior = hit => (hit.model === GF_A ? { rawSseAbort: true } : undefined);
      fx2.resetHits();
      await fx2.ask(GF_V, { extra: { stream: true } }).catch(() => null);
      await delay(150);
      eq(fx2.seq(), ['go/' + GF_A], '19b-C-04l SSE 开始后断连：不进入通用重试 / 不转 B，只有 go/A 一次');
      eq(!!await settled(fx2), true, '19b-C-04m SSE 断连后资源回基线');

      // 非流半截：上游发 200 头 + 半截 JSON 后断开，不重放
      fx2.behavior = (hit, { res }) => { if (hit.model === GF_A) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"id":"half"'); setTimeout(() => res.destroy(), 20); return null; } };
      fx2.resetHits();
      await fx2.ask(GF_V).catch(() => null);
      await delay(120);
      eq(fx2.seq(), ['go/' + GF_A], '19b-C-04n 非流半截断流：不进入通用重试，只有 go/A 一次');
      eq(!!await settled(fx2), true, '19b-C-04o 非流半截后资源回基线');

      // 客户端取消：上游挂住时客户端断开，不重放，资源回基线，随后点 B 正常
      fx2.behavior = (hit, { res }) => { if (hit.model === GF_A) { fx2.held.push({ kind: 'biz', res }); return null; } };
      fx2.resetHits();
      const ac = new AbortController();
      const cancelReq = fetch(fx2.relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client' }, body: JSON.stringify({ model: GF_V, max_tokens: 128, messages: FRESH }) }).catch(() => null);
      await waitUntil(() => fx2.hits.length === 1, { timeoutMs: 5000, stepMs: 20 });
      ac.abort();
      await cancelReq;
      await delay(150);
      for (const h of fx2.held.splice(0)) { try { h.res.destroy(); } catch { /* ignore */ } }
      eq([fx2.seq(), !!await settled(fx2)], [['go/' + GF_A], true], '19b-C-04p 客户端取消：只有 go/A 一次、不重放，活动槽 / 队列 / 缓冲回基线');
      fx2.behavior = null;
      fx2.resetHits();
      const after = await fx2.ask(GF_B);
      eq([after.status, fx2.seq()], [200, ['go/' + GF_B]], '19b-C-04q 取消之后新请求可正常发送 B');
    } finally { await fx2.close(); }
  }
  // ================= 19c C-03：delivery-unknown（500/502/模糊503/504/截断错误体）与明确 model busy 503 =================
  console.log('=== 19c C-03 delivery-unknown 禁止重放 ===');
  {
    const settled = async fx => waitUntil(async () => { const r = (await fx.health()).resources; return r && r.inFlight === 0 && r.queued === 0 && r.buffered === 0; }, { timeoutMs: 5000, stepMs: 30 });
    const fx3 = await createGoFreeFixture('release-19c-c03');
    try {
      fx3.setClock('12:00:00', 19);
      fx3.setCatalog([publicFree(GF_A), publicFree(GF_B)]);
      await fx3.boot({ waitEligible: 2 });
      const quotaGlm = { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
      const ambigCases = [
        ['500', () => ({ status: 500, body: { error: { message: 'internal server error' } } }), 500],
        ['502', () => ({ status: 502, body: { error: { message: 'bad gateway' } } }), 502],
        ['503-ambig', () => ({ status: 503, body: { error: { message: 'service temporarily unavailable, please retry' } } }), 503],
        ['504', () => ({ status: 504, body: { error: { message: 'upstream timed out after request was sent' } } }), 504],
        ['503-trunc', (_, { res }) => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model busy', pad: 'x'.repeat(70 * 1024) } }));
          return null;
        }, 502],
      ];
      let caseIdx = 0;
      for (const [label, mkResp, expStatus] of ambigCases) {
        const hh = String(12 + Math.floor((caseIdx * 6) / 60)).padStart(2, '0');
        const mm = String((caseIdx * 6) % 60).padStart(2, '0');
        caseIdx++;
        // 每轮推进 6 分钟，越过上一轮 GLM 触发的 5 分钟熔断冷却
        fx3.setClock(`${hh}:${mm}:00`, 19);
        // 直调 V
        fx3.behavior = (hit, ctx) => (hit.model === GF_A ? mkResp(hit, ctx) : undefined);
        fx3.resetHits();
        const rv = await fx3.ask(GF_V);
        eq([rv.status, fx3.seq()], [expStatus, ['go/' + GF_A]], `19c-C-03 直调 V 收到 ${label}：立即终止，仅 go/A 一次`);
        // 点名 A
        fx3.resetHits();
        const rp = await fx3.ask(GF_A);
        eq([rp.status, fx3.seq()], [expStatus, ['go/' + GF_A]], `19c-C-03 点名 A 收到 ${label}：立即终止，仅 go/A 一次`);
        // 嵌套 GLM 耗尽 → A
        fx3.behavior = (hit, ctx) => {
          if (hit.model === GF_GLM) return quotaGlm;
          if (hit.model === GF_A) return mkResp(hit, ctx);
          return undefined;
        };
        fx3.resetHits();
        const rn = await fx3.ask(GF_GLM, { session: sid() });
        eq([rn.status, fx3.seq()], [expStatus, ['main/' + GF_GLM, 'go/' + GF_A]], `19c-C-03 嵌套 GLM→A 收到 ${label}：立即终止，不转 B/Kimi`);
        eq(!!await settled(fx3), true, `19c-C-03 ${label} 结束后资源回基线`);
      }
      // 正例：明确的 model busy 503（完整错误体、无冲突头）仍可切到 B
      fx3.setClock('12:40:00', 19);
      fx3.behavior = (hit) => {
        if (hit.model === GF_GLM) return quotaGlm;
        if (hit.model === GF_A) return { status: 503, body: { error: { message: 'model busy' } } };
        return undefined;
      };
      fx3.resetHits();
      const rPos = await fx3.ask(GF_GLM, { session: sid() });
      eq([rPos.status, fx3.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B]], '19c-C-03 正例：明确 model busy 503 仍可切换至 B 并成功');
      eq(!!await settled(fx3), true, '19c-C-03 正例结束后资源回基线');
    } finally { await fx3.close(); }
  }
  // 19d-C-05 每个场景独立启动，避免工作区停用、半开与模型撤权影响下一个断言。
  console.log('=== 19d C-05 模型级重试与整链停止 ===');
  {
    const quota = { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
    const modelScope = { 'x-error-scope': 'model' };
    const denied = { ...modelScope, 'x-ratelimit-scope': 'workspace', 'retry-after': '90' };
    const errors = [
      ['busy', 503, { message: 'model busy' }, {}, 'next'],
      ['mixed503', 503, { code: 'model_busy', message: 'workspace quota exhausted' }],
      ['unknown429', 429, { message: 'Too many requests. Please retry the model later.' }, {}, 'limit'],
      ['mixed403', 403, { message: 'workspace access denied' }, modelScope, 'forbidden'],
      ['policy', 429, { message: 'model blocked by policy' }],
      ['endpoint', 404, { message: 'endpoint not found' }],
      ['retired', 404, { message: 'model not found' }, {}, 'revoke'],
      ['region', 403, { message: 'region not available' }, modelScope, 'revoke'],
      ['scope', 429, { code: 'model_rate_limit' }, denied, 'limit'],
      ['policy-wide', 429, { message: 'model blocked by policy' }, denied, 'limit'],
      ['html', 503, '<html>model busy</html>', { 'content-type': 'text/html' }],
      ['truncated', 429, { message: 'model rate limit', pad: 'x'.repeat(70 * 1024) }, denied, 'limit'],
      ['timeout', 504, { code: 'model_busy' }],
    ];
    for (const [label, status, error, headers = {}, action] of errors) {
      for (const request of [GF_V, GF_A, GF_GLM]) {
        const fx = await createGoFreeFixture('release-19d-c05');
        try {
          fx.setClock('12:00:00', 19);
          fx.setCatalog([publicFree(GF_A), publicFree(GF_B)]);
          await fx.boot({ waitEligible: 2 });
          fx.resetHits();
          const reply = { status, headers, body: typeof error === 'string' ? error : { error } };
          fx.on(hit => hit.model === GF_GLM ? quota : hit.model === GF_A ? reply : undefined);
          const response = await fx.ask(request);
          const prefix = request === GF_GLM ? ['main/' + GF_GLM, 'go/' + GF_A] : ['go/' + GF_A];
          const retry = request !== GF_A && (action === 'next' || action === 'revoke');
          const scenario = '19d-C-05 ' + request + ' / ' + label;
          eq([response.status, fx.seq()], [retry ? 200 : label === 'truncated' ? 502 : status, retry ? [...prefix, 'go/' + GF_B] : prefix], scenario + ' 渠道与终点');
          // 只有明确模型权限或退役才撤销 A 的缓存并触发一次刷新及重新探测。拒绝后独立检查工作区门禁。
          if (action === 'revoke') {
            ok(await waitUntil(async () => fx.catalogHits.length && !(await fx.health()).routing.goFree.refreshing), scenario + ' 撤模刷新完成');
          }
          eq([fx.catalogHits.length, fx.probeHits.map(h => h.model)], action === 'revoke' ? [1, [GF_A]] : [0, []], scenario + ' 撤模刷新次数与重新探测对象');
          if (action === 'limit' || action === 'forbidden' || label === 'policy' || label === 'endpoint') {
            fx.resetHits();
            fx.on(null);
            const next = await fx.ask(label === 'endpoint' ? GF_A : GF_B);
            const expected = action === 'limit' ? [429, [], headers['retry-after'] || '60'] : action === 'forbidden' ? [403, [], null]
              : [200, ['go/' + (label === 'endpoint' ? GF_A : GF_B)], null];
            eq([next.status, fx.seq(), next.headers.get('retry-after')], expected, scenario + ' 后续请求的权限与等待时间');
          }
        } finally { await fx.close(); }
      }
    }
  }
  // ================= 19b C-10：同一真实 ID 整条请求最多一次 401 换 key =================
  console.log('=== 19b C-10 401 换 key 上限 ===');
  {
    const fx = await createGoFreeFixture('release-c10');
    const K1 = 'go-key-0001', K2 = 'go-key-0002', K3 = 'go-key-0003';
    const resetFx = () => { fx.behavior = null; fx.probeBehavior = null; fx.catalogByAuth = null; fx.catalogStatus = 200; fx.catalog = [publicFree(GF_A), publicFree(GF_B)]; };
    try {
      fx.setClock('12:00:00', 19);
      // 1 把 key：401 只发一次；count_tokens 永远至多一次
      resetFx(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }] });
      await fx.boot({ waitEligible: 1 });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const r1 = await fx.ask(GF_A);
      eq([r1.status, fx.hits.length, new Set(fx.hits.map(h => h.auth)).size], [401, 1, 1], '19b-C-10 一把 key 的 401：只发一次，无替补不换');
      resetFx(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      await fx.boot({ waitEligible: 1 });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const rc = await fx.ask(GF_A, { count: true });
      eq([rc.status, fx.hits.length], [401, 1], '19b-C-10b count_tokens 即使有多把 key 也至多发送一次');

      // 2 把 key：替补成功即停
      resetFx(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      await fx.boot({ waitEligible: 1 });
      let seenFirst = '';
      fx.behavior = (hit) => { if (!seenFirst) { seenFirst = hit.auth; return { status: 401, body: { error: { message: 'invalid api key' } } }; } return undefined; };
      fx.resetHits(); const r2 = await fx.ask(GF_A);
      eq([r2.status, fx.hits.length, new Set(fx.hits.map(h => h.auth)).size], [200, 2, 2], '19b-C-10c 两把 key：首次 401 换另一把成功即停（同 ID 两次、key 不同）');

      // 2 把 key：替补再 401 立即终止（不换第三把，不转外层）
      resetFx(); await fx.boot({ waitEligible: 1 });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const r2b = await fx.ask(GF_V);
      eq([r2b.status, fx.hits.length, new Set(fx.hits.map(h => h.auth)).size], [401, 2, 2], '19b-C-10d 两把 key 均 401：直调 V 同 ID 最多两次、第二次 401 返回 401');

      // 3 把 key：全 401 仍只两次；替补成功只两次
      resetFx(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }, { key: K3, group: 'a', account: 'ws3' }] });
      await fx.boot({ waitEligible: 1 });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const r3 = await fx.ask(GF_A);
      eq([r3.status, fx.hits.length, new Set(fx.hits.map(h => h.auth)).size], [401, 2, 2], '19b-C-10e 三把 key 全 401：同 ID 仍最多两次、不试第三把');
      resetFx(); await fx.boot({ waitEligible: 1 });
      let seen3 = '';
      fx.behavior = (hit) => { if (!seen3) { seen3 = hit.auth; return { status: 401, body: { error: { message: 'invalid api key' } } }; } return undefined; };
      fx.resetHits(); const r3b = await fx.ask(GF_V);
      eq([r3b.status, fx.hits.length, new Set(fx.hits.map(h => h.auth)).size], [200, 2, 2], '19b-C-10f 三把 key：同 ID 第二次成功即停，不使用第三把');

      // 嵌套：GLM 耗尽 → 免费 A 首次 401 → 换 key 成功；不再去 Kimi
      resetFx(); await fx.boot({ waitEligible: 1 });
      let seenN = '';
      fx.behavior = (hit) => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A) { if (!seenN) { seenN = hit.auth; return { status: 401, body: { error: { message: 'invalid api key' } } }; } }
        return undefined;
      };
      fx.resetHits(); const rn = await fx.ask(GF_GLM, { session: sid() });
      const aHitsN = fx.hits.filter(h => h.model === GF_A);
      eq([rn.status, fx.seq(), new Set(aHitsN.map(h => h.auth)).size], [200, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_A], 2], '19b-C-10g 嵌套：免费 A 401 换 key 成功即停，不再转 Kimi');
      // 嵌套：两把 key 都 401 立即 401，不转 Kimi
      resetFx(); await fx.boot({ waitEligible: 1 });
      fx.behavior = (hit) => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        return { status: 401, body: { error: { message: 'invalid api key' } } };
      };
      fx.resetHits(); const rn2 = await fx.ask(GF_GLM, { session: sid() });
      eq([rn2.status, fx.seq()], [401, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_A]], '19b-C-10h 嵌套：第二次 401 立即返回 401，不转 B / Kimi / 套餐');

      // 替补不合格（另一把 key 探针失败）：不发送替补，只发一次后 401
      resetFx();
      fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      fx.probeBehavior = ph => (ph.auth === 'Bearer ' + K2 ? { status: 500, body: { error: { message: 'probe failed' } } } : undefined);
      await fx.boot({ waitEligible: 1 });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const rBadAlt = await fx.ask(GF_A);
      eq([rBadAlt.status, fx.hits.length, fx.hits[0]?.auth], [401, 1, 'Bearer ' + K1], '19b-C-10i 替补 key 未通过探针资格：不发送，只发一次 401');

      // max_attempts=1：首次 401 后不再换替补
      resetFx(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      await fx.boot({ waitEligible: 1, over: { max_attempts: 1 } });
      fx.behavior = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
      fx.resetHits(); const rMax = await fx.ask(GF_A);
      eq([rMax.status, fx.hits.length], [401, 1], '19b-C-10j max_attempts=1：401 后没有剩余尝试预算，只发一次');

      // 替补排队时撤权：A 首次 401（延迟响应占住唯一并发槽）→ B 排队 → A 401 释放槽让 B 占住并挂起 → A 替补请求排队
      // 排队期间该替补 key 目录 403 撤权 → 放行 B 后 A 不再发送替补、返回 401
      resetFx();
      fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      await fx.boot({ waitEligible: 1, over: { model_upstreams: { opencode: { max_concurrent: 1 } } } });
      await fx.refresh(); // 第二轮探针补齐第二个 key × B 的资格（时钟前进后可再次手动刷新）
      fx.setClock('12:02:00', 19);
      const heldB = [];
      let firstAuthA = '', altKey = '';
      fx.behavior = async (hit, { res }) => {
        if (hit.model === GF_A) {
          if (!firstAuthA) { firstAuthA = hit.auth; await delay(300); return { status: 401, body: { error: { message: 'invalid api key' } } }; }
          return { status: 500, body: { error: { message: 'unexpected second A send' } } }; // 第二次 A 不应发生；万一发生立刻暴露
        }
        if (hit.model === GF_B) { heldB.push(res); return null; }
        return undefined;
      };
      fx.resetHits();
      const aReq = fx.ask(GF_A); aReq.catch(() => {});
      ok(!!await waitUntil(() => fx.hits.some(h => h.model === GF_A), { timeoutMs: 5000, stepMs: 10 }), '19b-C-10k 前置：A 首次请求已发到上游');
      const bReq = fx.ask(GF_B); bReq.catch(() => {});
      ok(!!await waitUntil(() => heldB.length === 1, { timeoutMs: 5000, stepMs: 10 }), '19b-C-10k 前置：B 已占住唯一的 opencode 并发槽（挂起响应）');
      ok(!!await waitUntil(async () => (await fx.health()).resources.queued >= 1, { timeoutMs: 5000, stepMs: 10 }), '19b-C-10k 前置：A 的替补请求正在排队');
      altKey = firstAuthA === 'Bearer ' + K1 ? 'Bearer ' + K2 : 'Bearer ' + K1;
      fx.setCatalogByAuth({ [altKey]: { status: 403, data: [] }, [firstAuthA]: { status: 200, data: [publicFree(GF_A), publicFree(GF_B)] } });
      await fx.refresh();
      const queuedWhileHeld = (await fx.health()).resources.queued >= 1;
      for (const r of heldB.splice(0)) { try { r.writeHead(200, { 'content-type': 'application/json' }); r.end('{"ok":true}'); } catch { /* ignore */ } }
      const [ra, rb] = await Promise.all([aReq, bReq]);
      eq([queuedWhileHeld, ra.status, fx.hits.filter(h => h.model === GF_A).length, rb.status], [true, 401, 1, 200], '19b-C-10k 替补排队期间被撤权：A 不再发送（仅首次 401 一次）、返回 401；B 正常结束');
    } finally { await fx.close(); }
  }
  await proc?.stop(); proc = null;
} catch (e) {
  failed = true; console.error('FAIL ' + ((e && e.stack) || e));
} finally {
  // 收尾：压着没回的假上游应答先放掉（不然代理副本和假上游之间还连着，关不掉），代理副本停掉，假上游最多等 3 秒
  for (const x of held) { try { x.end(); } catch { /* 已经断了 */ } }
  await proc?.stop();
  for (const m of [MAIN, OPEN]) m.server.closeAllConnections?.();
  await Promise.race([Promise.all([MAIN.close(), OPEN.close()]), delay(3000)]);
  if (failed) console.error('sandbox: ' + sb.dir); else sb.rm();
}
if (failed) process.exit(1);
console.log(`PASS ${T.n} checks（收口矩阵 M01–M34 + 17c E 段 + 17d F 段 + 17e G 段 + 17f H 段：模型路由 / 双向兜底 / 并发退避 / 高峰分流 / 夜间强制与截止 / 优先级 / 状态与管理端 / 有效应答才确认绑定 / 真实尝试次数 / 统一硬约束 / key 池热加载 / 统一最终准入 / 有效应答才回探成功 / 放弃过的 key 不再选）`);
