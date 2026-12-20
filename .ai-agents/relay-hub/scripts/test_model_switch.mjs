// test_model_switch.mjs — 跨模型切换的整条链路（实施计划 §5；验收 R03 R04 R05 R06 R07 R08，以及 R21 的整条链路部分、R25 的探针 / count_tokens / SSE 部分）。
// 全部是本地假上游（三个：new-api 主站、opencode、commandcode = 第三个 Anthropic mock provider，模拟以后的 Command Code）+ 假时钟 + 内存会话：
// 不连真实服务、不调用任何生产 key。查的是：
//   A 夜间硬规则（R05 R06）：22:59:59 之前绑定的老会话在宽限内还能用 New API 完成当前这一轮；新会话 23:00 立刻改到夜间模型；
//     23:05:00 截止后一律不再打 New API（工具循环中 → 400，安全点 → 正常改发），已在途的 SSE 不断、自然结束；
//     次日 08:59:59 仍是夜间、09:00:00 解除；夜间迁走的会话到了安全点恢复原来的绑定（工具循环中不反向切）；恢复后强制模型还在；
//     后台探测（key 信息）：白天问主站，夜间停了（池子夜间换新 key 也不问）；
//   B 截止后别的入口也不打 New API：重试（403 并发退避）跨过截止、排队跨过截止、count_tokens、不是 Anthropic 格式的请求；
//   C 三种模式（strict / compatible / aggressive）下未完成 / 已完成的工具循环（R04）：没验证过的适配默认不开（退回原模型、等安全点），
//     配了 history_compat_group 或 aggressive + midloop_verified 才允许中途切；切过去的请求体逐字段原样（工具 ID / 结果顺序都在）；
//   D 硬校验（R08）：上下文 / 输出超限、图片（vision）、mcp_tool_use / tool_reference → 明确 400 + x-relay-proxy-reject，不打上游、不熔断 key；
//     以及 R07：空闲不是安全点、同一会话不同逻辑模型各绑各的、旧请求晚到不覆盖新绑定（generation / CAS）；
//   E 第三个 provider 只靠配置（R21）：注册模型 / wire ID / 独立 key 池 / Authorization: Bearer / 独立冷却与统计；
//     先同模型（opencode → commandcode）再跨模型（→ 自定义规则指定的 minimax-m3.1-flash@new-api）（R03）；没配置的 provider 收不到请求；
//     夜间没显式允许时 commandcode 调用数 = 0，加进 night_providers 之后才能同模型兜底。
// 用法：在 scripts 下执行 node test_model_switch.mjs（约 1 分钟，端口随机，临时目录在 %TEMP%\ai\<当天>\relay-model-switch 下；全过才自己清掉）。
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_AUTH, adminConfig, call, fakeClock, freePort, health, readBody, sandbox, serve, sid, startProxy, waitUntil, tally, FRESH, LOOP_OPEN, LOOP_DONE, IMAGE, text } from './lib/relay-test-kit.mjs';
import { createGoFreeFixture, publicFree, GF_A, GF_B, GF_Q, GF_V, GF_GLM, GF_KIMI, GF_FLASH } from './lib/go-free-19b-kit.mjs';
import { testNestedCount } from './lib/go-free-19d.mjs';

const sb = sandbox('relay-model-switch');
const clock = fakeClock(sb.write);
clock.set('22:55:00', 17);   // 启动前先写一份假时钟（22:55 = 还没进夜间）：第一次 boot 时如果 now 文件还不存在，代理会读真实时间，在 23:00–08:59 真跑就会把启动当成夜间、不发后台探测（A0 会随机挂）
const T = tally(); const { ok, eq } = T;
const FLASH = 'deepseek-v4.1-flash', GLM = 'glm-5.4', M31 = 'minimax-m3.1-flash', CC_WIRE = 'flash-cc-wire';
const sha12 = id => createHash('sha256').update(String(id).toLowerCase()).digest('hex').slice(0, 12);
const ADMIN = { authorization: ADMIN_AUTH };

// ---- 假上游 ----
// acts[provider|模型] = 下一次这类请求的回法：'ok'（默认）| '429'（额度 | 2056）| '429rate'（速率限制）| '401' | '503' | '403c'（并发限流）| 'hold' | 'sse-hold'
const acts = {}, hits = { 'new-api': [], opencode: [], commandcode: [] }, probes = { 'new-api': [], opencode: [], commandcode: [] }, held = [];
const fail429 = JSON.stringify({ error: { message: '[2056] Token Plan 用量上限' } });
const SSE_HEAD = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const SSE_TAIL = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const makeMock = name => serve(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) {
    probes[name].push(req.url); req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.method === 'GET' ? '{"data":[]}' : '{}'); return;
  }
  if (req.method !== 'POST') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
  let r; try { r = await readBody(req); } catch { return; }
  const body = r.json || {}, h = { at: Date.now(), path: req.url, model: body.model, auth: req.headers.authorization, api: req.headers['x-api-key'], body };
  hits[name].push(h);
  const what = acts[name + '|' + body.model] || 'ok';
  if (what === '429' || what === '429rate' || what === '401' || what === '503' || what === '403c') {
    const s = { 429: [429, fail429], '429rate': [429, '{"error":{"message":"rate limit reached"}}'], 401: [401, '{"error":{"message":"invalid token"}}'], 503: [503, 'no available channel'], '403c': [403, '{"error":{"message":"concurrent limit reached, please retry later"}}'] }[what];
    res.writeHead(s[0], { 'content-type': 'application/json' }); res.end(s[1]); return;
  }
  if (what === 'hold') { held.push({ name, h, res, end: () => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); } } }); return; }
  if (what === 'sse-hold') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(SSE_HEAD); held.push({ name, h, res, end: () => { if (!res.destroyed) res.end(SSE_TAIL); } }); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, model: body.model, usage: { input_tokens: 10, output_tokens: 2 } }));
});
const MAIN = await makeMock('new-api'), OPEN = await makeMock('opencode'), CC = await makeMock('commandcode');
const port = await freePort(), relay = 'http://127.0.0.1:' + port;
const MAIN_KEYS = [{ key: 'main-1234', group: 'a' }, { key: 'main-5678', group: 'a' }];
const mainKeys = sb.write('main.json', { keys: MAIN_KEYS, allow: ['client'] });
const baseCfg = {
  upstream: MAIN.url, port, max_concurrent: 0, retry_waits_ms: [], night_opencode_enabled: false, claude_session_routing: true,
  key_pool_file: mainKeys, log_file: sb.dir + '/proxy.log', ...adminConfig(),
  model_upstreams: {
    opencode: { base_url: OPEN.url + '/go', models: [FLASH], token_file: sb.write('go.token', 'alt-1234') },
    commandcode: { base_url: CC.url, models: [FLASH], wire_models: { [FLASH]: CC_WIRE }, key_pool_file: sb.write('cc.json', { keys: [{ key: 'cc-9999', group: 'z' }], allow: ['client'] }) },
  },
  model_providers: { [FLASH]: ['opencode', 'commandcode'] },
};
let proc = null, cfg = null;
const clearRuns = () => { for (const k of Object.keys(hits)) { hits[k].length = 0; probes[k].length = 0; } for (const k of Object.keys(acts)) delete acts[k]; held.length = 0; };
const boot = async (extra = {}) => {
  await proc?.stop();
  clearRuns();
  cfg = { ...baseCfg, ...extra };
  sb.write('relay-proxy.config.json', cfg);
  proc = await startProxy(sb.script, relay, { args: clock.args });
};
const reconfig = async patch => {
  const before = (await health(relay)).config.reloads;
  cfg = { ...cfg, ...patch };
  sb.write('relay-proxy.config.json', cfg);
  const done = await waitUntil(async () => { const h = await health(relay); return h.config.reloads > before && !h.config.error; }, { timeoutMs: 9000, stepMs: 100 });
  if (!done) throw Error('hot reload failed: ' + JSON.stringify((await health(relay)).config));
};
const setT = async (hm, day = 17) => { await delay(40); clock.set(hm, day); };   // 让上一条应答的收尾（记 lastCompleted）先落定再拨表
const H = () => health(relay);
const state = async () => (await fetch(relay + '/__relay_proxy_recent?json=1', { headers: { ...ADMIN, connection: 'close' } })).json();
const post = (path, body) => fetch(relay + path, { method: 'POST', headers: { 'content-type': 'application/json', ...ADMIN, connection: 'close' }, body: JSON.stringify(body) });
const recent = async () => (await state()).recent;
const row = async id => (await state()).sessions.find(s => s.id === sha12(id));
const req = (model, messages = FRESH, extra = {}) => ({ model, max_tokens: 256, messages, ...extra });
const total = name => hits[name].length;
const sinceNewApi = n0 => total('new-api') - n0;
const all = () => Object.fromEntries(Object.entries(hits).map(([k, v]) => [k, v.length]));
const NO_NEW_API = async what => ok(hits['new-api'].length === snapNewApi, `截止后不打 New API：${what}（New API 请求数还是 ${snapNewApi}）`);
let snapNewApi = 0;

let failed = false;
try {
  // ================= A 夜间硬规则：宽限 / 硬截止 / 跨截止的在途 SSE / 解除 / 恢复 / 探测 =================
  console.log('=== A ===');
  await boot({ night_opencode_enabled: true });
  await setT('22:55:00');
  ok(!!(await waitUntil(() => probes['new-api'].length > 0, { timeoutMs: 6000 })), 'A0 白天启动：代理在后台问主站每个 key 的分组 / 模型清单（探测请求打到了主站）');
  const s1 = sid(), s2 = sid(), s4 = sid(), s6 = sid();
  eq((await call(relay, req(GLM), { session: s4 })).status, 200, 'A1 22:55 老会话 s4 请求 glm → 主站 200（宽限的前提：窗口开始前就被 2xx 确认绑在主站上）');
  await setT('22:59:59');
  eq((await call(relay, req(GLM), { session: s1 })).status, 200, 'A2 22:59:59 老会话 s1 最后一次在主站成功（还差 1 秒才进夜间）');
  eq((await call(relay, req(GLM), { session: s6 })).status, 200, 'A3 老会话 s6 也在窗口开始前绑在主站');
  eq(hits['new-api'].slice(-3).map(h => h.model), [GLM, GLM, GLM], 'A3b 这三条都是打给主站的 glm');
  snapNewApi = total('new-api');
  // 23:00:00 新会话：立即改到夜间模型（flash → opencode），不碰主站
  await setT('23:00:00');
  const a4 = await call(relay, req(GLM), { session: s2 });
  eq([a4.status, a4.headers.get('x-relay-proxy-upstream'), a4.headers.get('x-relay-proxy-model'), hits.opencode.at(-1)?.model], [200, 'opencode', FLASH, FLASH], 'A4 23:00:00 夜间新会话（要 glm）：立即改发夜间模型 flash → opencode');
  await NO_NEW_API('23:00 新会话');
  // 23:00:01 老会话在工具循环中：宽限内继续用主站完成这一轮（记录里写着"夜间宽限"）
  await setT('23:00:01');
  const a5 = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
  eq([a5.status, a5.headers.get('x-relay-proxy-upstream'), (await recent())[0].reason], [200, 'new-api', '夜间宽限'], 'A5 23:00:01 老会话 s1 在工具循环中：宽限内继续用主站完成当前这一轮（说明：夜间宽限）');
  // 23:04:59 还在宽限里：还能用主站
  await setT('23:04:59');
  eq((await call(relay, req(GLM, LOOP_OPEN), { session: s1 })).headers.get('x-relay-proxy-upstream'), 'new-api', 'A6 23:04:59（截止前 1 秒）老会话 s1 在工具循环中：仍走主站');
  // 23:04:50 老会话 s4 在工具循环中的流式应答（跨过 23:05:00 截止）：已经开始的 SSE 不断，自然结束
  await setT('23:04:50');
  acts['new-api|' + GLM] = 'sse-hold';
  const a7p = call(relay, req(GLM, LOOP_OPEN), { session: s4 }); a7p.catch(() => {});
  ok(!!(await waitUntil(() => held.length === 1 && held[0].name === 'new-api', { timeoutMs: 4000 })), 'A7 23:04:50 老会话 s4 的流式请求已在主站开始应答（宽限内）');
  await setT('23:05:30');
  held.shift().end();
  const a7 = await a7p;
  delete acts['new-api|' + GLM];
  eq([a7.status, /"type":"message_stop"/.test(a7.text), (await recent())[0].outcome], [200, true, 'complete'], 'A8 时钟过了 23:05:00 之后才结束的在途 SSE：照常走完（200、完整、结果 complete），没有被掐断');
  snapNewApi = total('new-api');
  // 23:05:00 硬截止：老会话还在工具循环里 → 不再等安全点，强制改发夜间模型（2026-12-17b；17a 是回 400）：请求体原样、New API 一个请求都不发；安全点 → 照常改发
  await setT('23:05:01');
  const nApi9 = total('new-api'), nOpen9 = hits.opencode.length;
  const a9 = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
  eq([a9.status, a9.headers.get('x-relay-proxy-reject'), a9.headers.get('x-relay-proxy-upstream'), a9.headers.get('x-relay-proxy-model'), (await recent())[0].reason], [200, null, 'opencode', FLASH, '夜间规则，强制切换'], 'A9 23:05:01 宽限过了，老会话 s1 还在工具循环里：不再等安全点，强制改发 flash → opencode（200；说明：夜间规则，强制切换。2026-12-17b 以前是回 400）');
  eq([hits.opencode.at(-1)?.model, hits.opencode.at(-1)?.body?.messages, hits.opencode.length - nOpen9], [FLASH, LOOP_OPEN, 1], 'A9b 强制切换过去的那一个请求：model 换成 flash，messages 原样（tool_use / tool_result 的 ID 和顺序都在，没有删改历史），只发了这一个');
  await NO_NEW_API('23:05 工具循环中的老会话');
  const a10 = await call(relay, req(GLM), { session: sid() });
  eq([a10.status, a10.headers.get('x-relay-proxy-upstream'), hits.opencode.at(-1)?.model], [200, 'opencode', FLASH], 'A10 23:05:01 夜间新会话（安全点、没有历史）：正常改发 flash → opencode');
  await NO_NEW_API('23:05 夜间新会话');
  // 老会话 s6 在安全点：夜间规则允许切到 flash（不用等宽限结束）
  await setT('23:06:00');
  const a11 = await call(relay, req(GLM, LOOP_DONE), { session: s6 });
  eq([a11.status, a11.headers.get('x-relay-proxy-upstream'), (await recent())[0].reason], [200, 'opencode', '夜间规则'], 'A11 23:06:00 老会话 s6 在安全点（上一轮已结束）：夜间规则把它迁到 flash → opencode（说明：夜间规则）');
  await NO_NEW_API('23:06 老会话安全点迁移');
  const a12 = await call(relay, req(GLM, LOOP_OPEN), { session: s6 });
  eq([a12.status, a12.headers.get('x-relay-proxy-upstream')], [200, 'opencode'], 'A12 迁到 flash 的会话还在工具循环中：留在 flash@opencode（不在循环里反向切）');
  // 夜间：池子里加了新 key 也不问主站（后台探测停了）
  const probeNight = probes['new-api'].length;
  sb.write('main.json', { keys: [...MAIN_KEYS, { key: 'main-7777', group: 'a' }], allow: ['client'] });
  await delay(3200);
  eq(probes['new-api'].length, probeNight, 'A13 夜间池子里新增了一把 key：代理没有去问主站它的分组 / 模型清单（后台探测受夜间硬准入约束）');
  // 次日 08:59:59 仍是夜间；09:00:00 解除
  await setT('08:59:59', 18);
  const a14 = await call(relay, req(GLM), { session: sid() });
  eq([a14.headers.get('x-relay-proxy-upstream'), hits.opencode.at(-1)?.model], ['opencode', FLASH], 'A14 次日 08:59:59：还在夜间窗口里，新会话仍然改发 flash@opencode');
  await NO_NEW_API('次日 08:59:59');
  await setT('09:00:00', 18);
  const nApi15 = total('new-api');
  const a15 = await call(relay, req(GLM, LOOP_OPEN), { session: s1 });
  eq([a15.status, a15.headers.get('x-relay-proxy-upstream'), hits.opencode.at(-1)?.model, total('new-api')], [200, 'opencode', FLASH, nApi15], 'A15 次日 09:00:00：夜间结束；s1 昨晚 23:05 被强制迁到了 flash，现在还在工具循环中 → 留在 flash@opencode（不在循环里反向切回主站）');
  const a15b = await call(relay, req(GLM, LOOP_DONE), { session: s1 });
  eq([a15b.status, a15b.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model, (await recent())[0].reason], [200, 'new-api', GLM, '夜间结束，恢复原来的模型'], 'A15b s1 到了安全点：恢复夜间之前的绑定（主站 glm）');
  // 恢复原来的意图：s6 夜间迁到 flash 了 → 工具循环中保持 flash，到安全点才恢复主站 glm
  await setT('09:00:10');
  eq((await call(relay, req(GLM, LOOP_OPEN), { session: s6 })).headers.get('x-relay-proxy-upstream'), 'opencode', 'A16 09:00:10 夜间迁走的会话 s6 还在工具循环中：保持 flash@opencode（不在循环里反向切回主站）');
  const a17 = await call(relay, req(GLM, LOOP_DONE), { session: s6 });
  eq([a17.status, a17.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model, (await recent())[0].reason], [200, 'new-api', GLM, '夜间结束，恢复原来的模型'], 'A17 09:00:11 s6 到了安全点：恢复夜间之前的绑定（主站 glm），说明：夜间结束，恢复原来的模型');
  // 白天：池子再加新 key → 代理又去问主站了
  const probeDay = probes['new-api'].length;
  sb.write('main.json', { keys: [...MAIN_KEYS, { key: 'main-7777', group: 'a' }, { key: 'main-8888', group: 'a' }], allow: ['client'] });
  ok(!!(await waitUntil(() => probes['new-api'].length > probeDay, { timeoutMs: 6000, stepMs: 100 })), 'A18 白天池子里又加了一把 key：代理恢复去主站问它的分组 / 模型清单');

  // ================= B 截止后别的入口也不打 New API =================
  console.log('=== B ===');
  await setT('22:59:00');
  await boot({ night_opencode_enabled: true, retry_waits_ms: [1000], max_concurrent: 1 });   // 主站一个并发槽，403 并发退避 1 秒
  const b1 = sid(), b2 = sid();
  eq((await call(relay, req(GLM), { session: b1 })).status, 200, 'B0 22:59:00 老会话 b1 在主站绑定成功（后面宽限里的请求都靠它）');
  eq((await call(relay, req(GLM), { session: b2 })).status, 200, 'B0b 另一个老会话 b2 也在窗口开始前绑在主站（排队那一段用它：b1 在 B2 里已经被迁到夜间模型）');
  snapNewApi = total('new-api');
  // 重试跨过截止：23:04:59 主站回 403 并发限流 → 代理退避 1 秒 → 这 1 秒里时钟过了 23:05:00 → 重试前复核夜间准入 → 不再打主站，改发夜间模型
  await setT('23:04:59');
  acts['new-api|' + GLM] = '403c';
  const bp = call(relay, req(GLM, LOOP_OPEN), { session: b1 }); bp.catch(() => {});
  ok(!!(await waitUntil(() => hits['new-api'].length === snapNewApi + 1, { timeoutMs: 3000, stepMs: 20 })), 'B1 23:04:59 宽限内老会话的请求打到主站一次，拿到 403 并发限流，进入 1 秒退避');
  await setT('23:05:01');
  const br = await bp;
  delete acts['new-api|' + GLM];
  eq([br.status, br.headers.get('x-relay-proxy-upstream'), br.headers.get('x-relay-proxy-model'), hits['new-api'].length], [200, 'opencode', FLASH, snapNewApi + 1], 'B2 退避结束时已经过了 23:05:00：重试前复核夜间准入不通过 → 不再打主站（只打了截止前那一次），按当前时刻重算意图改发 flash → opencode（200；2026-12-17b 以前是回 503）');
  eq([hits.opencode.at(-1)?.model, hits.opencode.at(-1)?.body?.messages], [FLASH, LOOP_OPEN], 'B2b 跨截止改发的请求体：只有 model 换了，messages 原样');
  // 排队跨过截止：23:04:45 占着主站唯一的并发槽不放；23:04:50 第二个请求排队；23:05:01 放行 → 拿到槽位后复核夜间准入 → 不发给主站，改发夜间模型
  await setT('23:04:45');
  acts['new-api|' + GLM] = 'hold';
  const bq1 = call(relay, req(GLM, LOOP_OPEN), { session: b2 }); bq1.catch(() => {});
  ok(!!(await waitUntil(() => held.length === 1 && held[0].name === 'new-api', { timeoutMs: 3000 })), 'B3 23:04:45 老会话 b2 的请求占住了主站唯一的并发槽（上游压着不应答）');
  const queuedNew = total('new-api');
  await setT('23:04:50');
  const bq2 = call(relay, req(GLM, LOOP_OPEN), { session: b2 }); bq2.catch(() => {});
  ok(!!(await waitUntil(async () => (await H()).resources.queued === 1, { timeoutMs: 3000, stepMs: 20 })), 'B4 23:04:50 第二个请求还在宽限里，排进主站并发槽的队列（queued = 1）');
  await setT('23:05:01');
  held.shift().end();
  const [br1, br2] = await Promise.all([bq1, bq2]);
  delete acts['new-api|' + GLM];
  eq([br1.status, br2.status, br2.headers.get('x-relay-proxy-upstream'), br2.headers.get('x-relay-proxy-model'), total('new-api')], [200, 200, 'opencode', FLASH, queuedNew], 'B5 23:05:01 放行占槽的请求（它在截止前就发了，照常 200）；排队那个拿到槽位后复核夜间准入不通过 → 不再发给主站（主站请求数没涨），重算意图改发 flash → opencode（2026-12-17b 以前是回 503）');
  // count_tokens：夜间走夜间 provider，不打主站
  await setT('23:05:10');
  snapNewApi = total('new-api');
  const bc = await call(relay, req(GLM, LOOP_OPEN), { session: b1, count: true });
  eq([bc.status, hits.opencode.at(-1)?.path, hits.opencode.at(-1)?.model], [200, '/go/v1/messages/count_tokens?beta=true', FLASH], 'B6 23:05:10 count_tokens（要 glm）：跟着夜间规则改发 flash → opencode 的 /count_tokens，不打主站');
  await NO_NEW_API('count_tokens');
  // 不是 Anthropic 格式的请求：夜间一律不转发（不旁路发主站）
  const bnp = await fetch(relay + '/v1/models', { headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)', connection: 'close' } });
  const bnpt = await bnp.text();
  eq([bnp.status, /夜间规则/.test(bnpt)], [503, true], 'B7 夜间：不是 Anthropic 格式的请求（GET /v1/models）回 503 + 夜间规则说明，不转发');
  await NO_NEW_API('非 Anthropic 请求');
  // 强制模型的恢复：老会话 b1 在截止后强制定向 glm → 夜间照样不生效（不打主站）；09:00 之后强制还在，照常强制 glm
  await post('/__relay_proxy_recent?force=1', { session: sha12(b1), model: GLM });
  eq((await row(b1))?.force?.model, GLM, 'B8 给老会话 b1 设置了强制模型 glm-5.4');
  await setT('23:06:00');
  const bf = await call(relay, req(GLM, LOOP_DONE), { session: b1 });
  eq([bf.status, bf.headers.get('x-relay-proxy-upstream')], [200, 'opencode'], 'B9 强制了 glm 的老会话在夜间（安全点）：强制暂不生效，照样走夜间模型 flash@opencode');
  await NO_NEW_API('夜间强制 glm');
  await setT('09:01:00', 18);
  const bf2 = await call(relay, req(GLM, LOOP_DONE), { session: b1 });
  eq([bf2.status, bf2.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model, (await row(b1))?.force?.model], [200, 'new-api', GLM, GLM], 'B10 次日 09:01 夜间结束：强制模型 glm 还保留着，照常强制走主站的 glm');

  // ================= C 三种模式 / 工具循环 / 硬校验（R04 R08）跟 R07 的绑定隔离 =================
  console.log('=== C ===');
  await setT('12:05:00');
  await boot({});   // 白天（周四 12:05 午休不是高峰），夜间关，默认 aggressive
  const bindFlash = async (id, at = '12:05:00') => { await setT(at); const r = await call(relay, req(FLASH), { session: id }); eq([r.status, r.headers.get('x-relay-proxy-upstream')], [200, 'opencode'], `绑定 flash → opencode（${id.slice(0, 8)}）`); };
  const ids = { strict: sid(), compat: sid(), aggr: sid(), compatG: sid(), strictG: sid(), aggrV: sid(), aggrMis: sid(), safeStrict: sid(), iso: sid(), vis: sid(), mcp: sid(), cas: sid(), out: sid() };
  for (const id of Object.values(ids)) await bindFlash(id);
  const nApi0 = total('new-api');
  const forcedSession = async () => {   // 新会话先绑定 flash@opencode 再强制到 glm：下一条请求才是"跨模型"（要过硬校验；一旦 2xx 确认就已在 glm 上，同模型不再校验）
    const id = sid();
    const b = await call(relay, req(FLASH), { session: id });
    if (b.status !== 200 || b.headers.get('x-relay-proxy-upstream') !== 'opencode') throw Error('forcedSession: 绑定 flash 失败 ' + b.status);
    const f = await post('/__relay_proxy_recent?force=1', { session: sha12(id), model: GLM });
    if (f.status !== 200) throw Error('forcedSession: 设置强制失败 ' + f.status);
    return id;
  };
  const mid = async (id, policy, caps) => {   // 一个"空闲够了、在工具循环中"的 flash 会话发请求：返回 { r, row }
    await reconfig({ model_switch_policy: policy, model_capabilities: caps || {} });
    const r = await call(relay, req(FLASH, LOOP_OPEN), { session: id });
    return { r, row: await row(id) };
  };
  await setT('14:06:00');
  let x = await mid(ids.strict, 'strict');
  eq([x.r.status, x.r.headers.get('x-relay-proxy-upstream'), x.row?.deferred?.rule, x.row?.deferred?.reason], [200, 'opencode', 'weekday-peak', 'strict'], 'C1 strict：会话空闲够了、想时段分流到 glm，但这一轮工具循环还没结束 → strict 一律不跨模型，退回原绑定 flash@opencode，等安全点（deferred.reason = strict）');
  eq(hits['new-api'].length, nApi0, 'C1b 不兼容的历史没有送给 glm（主站请求数没涨）');
  x = await mid(ids.compat, 'compatible');
  eq([x.r.headers.get('x-relay-proxy-upstream'), x.row?.deferred?.reason], ['opencode', 'history'], 'C2 compatible：flash → glm 没验证过（没有 history_compat_group）→ 工具循环中不切，等安全点（history）');
  x = await mid(ids.aggr, 'aggressive');
  eq([x.r.headers.get('x-relay-proxy-upstream'), x.row?.deferred?.reason], ['opencode', 'history'], 'C3 aggressive：目标没标 midloop_verified、也不在同一兼容组 → 没验证过的适配默认不开，等安全点（history）');
  eq(hits['new-api'].length, nApi0, 'C3b 三种模式都没把没验证过的历史送上去');
  const G1 = { 'deepseek-v4.1-flash@opencode': { history_compat_group: 'g1' }, 'glm-5.4@new-api': { history_compat_group: 'g1' } };
  x = await mid(ids.compatG, 'compatible', G1);
  eq([x.r.status, x.r.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C4 compatible + 两边同一个 history_compat_group：工具循环中允许切到 glm（主站）');
  eq(hits['new-api'].at(-1)?.body?.messages, LOOP_OPEN, 'C4b 切过去以后请求体原样：工具调用 ID、工具结果、消息顺序一个不差');
  x = await mid(ids.strictG, 'strict', G1);
  eq([x.r.headers.get('x-relay-proxy-upstream'), x.row?.deferred?.reason], ['opencode', 'strict'], 'C5 strict 即使在同一个兼容组：工具循环中也不跨模型');
  x = await mid(ids.aggrV, 'aggressive', { 'glm-5.4@new-api': { midloop_verified: true } });
  eq([x.r.status, x.r.headers.get('x-relay-proxy-upstream')], [200, 'new-api'], 'C6 aggressive + 目标标了 midloop_verified：工具循环中允许切到 glm');
  eq(hits['new-api'].at(-1)?.body?.messages, LOOP_OPEN, 'C6b 请求体原样（工具 ID / 结果顺序完整）');
  x = await mid(ids.aggrMis, 'aggressive', { 'deepseek-v4.1-flash@opencode': { history_compat_group: 'g1' }, 'glm-5.4@new-api': { history_compat_group: 'g2' } });
  eq([x.r.headers.get('x-relay-proxy-upstream'), x.row?.deferred?.reason], ['opencode', 'history'], 'C7 兼容组不一样（g1 ≠ g2）且没标 midloop_verified：不切，等安全点');
  // 安全点（工具循环已结束）：三种模式都允许切 —— 这里用 strict 最严的验证
  await reconfig({ model_switch_policy: 'strict', model_capabilities: {} });
  await setT('14:11:00');
  const safe = await call(relay, req(FLASH, LOOP_DONE), { session: ids.safeStrict });
  eq([safe.status, safe.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C8 strict 模式下到了安全点（这一轮已结束、最后一条是用户新输入）：允许切到 glm');
  eq(hits['new-api'].at(-1)?.body?.messages, LOOP_DONE, 'C8b 切过去的请求体原样');
  await reconfig({ model_switch_policy: 'aggressive', model_capabilities: {} });

  // R07：同一个会话里不同逻辑模型各绑各的（互不串）
  await setT('12:30:00');
  const isoBase = total('new-api');
  eq((await call(relay, req(GLM), { session: ids.iso })).headers.get('x-relay-proxy-upstream'), 'new-api', 'C9 同一会话先请求 glm → 主站（glm 的绑定）');
  eq((await call(relay, req(FLASH), { session: ids.iso })).headers.get('x-relay-proxy-upstream'), 'opencode', 'C10 同一会话再请求 flash（午休，不分流）→ opencode（flash 的绑定，不影响 glm 的）');
  eq((await call(relay, req(GLM), { session: ids.iso })).headers.get('x-relay-proxy-upstream'), 'new-api', 'C11 再请求 glm：跟着 glm 自己的绑定走主站');
  eq([total('new-api') - isoBase, hits.opencode.length], [2, hits.opencode.length], 'C11b 两个逻辑模型的绑定互不覆盖');

  // R08 硬校验：强制 glm 的 flash 会话（安全点、工具循环都看）
  await reconfig({ model_capabilities: {} });
  const fr = await post('/__relay_proxy_recent?force=1', { session: sha12(ids.out), model: GLM });
  ok(fr.status === 200, 'C12 给 flash 会话设置强制模型 glm-5.4（跨模型：从 flash@opencode 到 glm@new-api）');
  const before = total('new-api');
  // 上下文：glm 的上下文上限临时改成 10000，带 500 KB 的历史（估算 ≈ 1.8 万 token）→ 超限
  await reconfig({ model_capabilities: { 'glm-5.4@new-api': { context_window: 10000 } } });
  const cctx = await call(relay, req(FLASH, LOOP_DONE, { system: 'x'.repeat(500000) }), { session: ids.out });
  eq([cctx.status, cctx.headers.get('x-relay-proxy-reject'), /超过/.test(cctx.text), total('new-api') - before], [400, 'context', true, 0], 'C13 上下文超限（历史估算 1.8 万 token > 上限 1 万）：400 + x-relay-proxy-reject: context，请求没发出去');
  await reconfig({ model_capabilities: {} });
  const cctx2 = await call(relay, req(FLASH, LOOP_DONE, { system: 'x'.repeat(500000) }), { session: ids.out });
  eq([cctx2.status, cctx2.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.body?.system?.length], [200, 'new-api', 500000], 'C14 换回真实上限（1,048,576）：同一份 500 KB 历史正常切到 glm，请求体里 system 一字不少（没丢消息）');
  // 输出上限：max_tokens 超过目标 max_output_tokens
  const out2 = await forcedSession();
  await reconfig({ model_capabilities: { 'glm-5.4@new-api': { max_output_tokens: 1000 } } });
  const nOut = total('new-api');
  const cout = await call(relay, req(FLASH, FRESH, { max_tokens: 150000 }), { session: out2 });
  eq([cout.status, cout.headers.get('x-relay-proxy-reject'), total('new-api') - nOut], [400, 'output', 0], 'C15 max_tokens=150000 超过目标的输出上限（临时改成 1000）：400 + output，不发');
  await reconfig({ model_capabilities: {} });
  // 图片：目标视觉能力未知 → 拒绝；有依据（默认 true）→ 放行
  const VISION = [{ role: 'user', content: [text('看看这张图'), IMAGE] }, { role: 'assistant', content: [text('看到了')] }, { role: 'user', content: [text('再说说')] }];
  await reconfig({ model_capabilities: { 'glm-5.4@new-api': { vision: 'unknown' } } });
  const nVis = total('new-api');
  const cvis = await call(relay, req(FLASH, VISION), { session: out2 });
  eq([cvis.status, cvis.headers.get('x-relay-proxy-reject'), total('new-api') - nVis], [400, 'vision', 0], 'C16 历史里有图片、目标的视觉能力未知：400 + vision，不盲目发送');
  await reconfig({ model_capabilities: {} });
  const cvis2 = await call(relay, req(FLASH, VISION), { session: out2 });
  eq([cvis2.status, cvis2.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.body?.messages?.[0]?.content?.[1]?.type], [200, 'new-api', 'image'], 'C17 目标视觉能力有依据（文档：支持）：带图片的历史正常切过去，图片块原样');
  // mcp_tool_use / tool_reference：目标默认未知 → 拒绝；标了 mcp_tool_use_history = true → 放行
  const MCP = [{ role: 'user', content: [text('hi')] }, { role: 'assistant', content: [{ type: 'mcp_tool_use', id: 'm1', name: 'x', input: {} }] }, { role: 'user', content: [{ type: 'mcp_tool_result', tool_use_id: 'm1', content: 'ok' }] }, { role: 'assistant', content: [text('done')] }, { role: 'user', content: [text('next')] }];
  const out3 = await forcedSession();
  const nMcp = total('new-api');
  const cmcp = await call(relay, req(FLASH, MCP), { session: out3 });
  eq([cmcp.status, cmcp.headers.get('x-relay-proxy-reject'), total('new-api') - nMcp], [400, 'tool-reference', 0], 'C18 历史里有 mcp_tool_use 块、目标认不认没有依据：400 + tool-reference');
  await reconfig({ model_capabilities: { 'glm-5.4@new-api': { mcp_tool_use_history: true } } });
  const cmcp2 = await call(relay, req(FLASH, MCP), { session: out3 });
  eq([cmcp2.status, cmcp2.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.body?.messages], [200, 'new-api', MCP], 'C19 标了 mcp_tool_use_history = true：放行，历史原样（mcp 块都在）');
  await reconfig({ model_capabilities: {} });
  // 这些 400 都没熔断 key
  { const h = await H(); ok(h.keyPool.keys.every(k => k.state === 'active') && h.upstreams.every(u => u.keys.every(k => k.state === 'active')), 'C20 一连串 400（校验拒绝）之后：三把 key 一个都没进熔断（健康检查里全是 active）'); }
  // 强制还在（没被失败清掉）
  eq((await row(ids.out))?.force?.model, GLM, 'C21 校验失败之后强制模型 glm 还在');

  // R07：旧 generation 不覆盖新绑定（并发请求，后完成的旧请求不能把新绑定盖回去）
  // （ids.cas 已在 12:05 绑到 flash@opencode；下面在 14:30 高峰窗里：R1 工具循环中退让留在 flash（压着），接着强制 glm 让 R2 在安全点切到 glm 并确认新绑定（取消强制，后面只看绑定），R1 后到）
  await setT('14:30:00');
  acts['opencode|' + FLASH] = 'hold';
  const r1 = call(relay, req(FLASH, LOOP_OPEN), { session: ids.cas }); r1.catch(() => {});
  ok(!!(await waitUntil(() => held.length === 1 && held[0].name === 'opencode', { timeoutMs: 3000 })), 'C22 14:30（高峰）：会话 cas 的一个请求（工具循环中）退让留在 flash → 发到 opencode 并压着不应答');
  await post('/__relay_proxy_recent?force=1', { session: sha12(ids.cas), model: GLM });
  await setT('14:30:05');
  const r2 = await call(relay, req(FLASH, LOOP_DONE), { session: ids.cas });
  eq([r2.status, r2.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C23 同一个会话（r1 还压着）接着来了一个安全点的请求（强制到 glm）：切到 glm（主站）并确认了新的绑定');
  await post('/__relay_proxy_recent?force=1', { session: sha12(ids.cas), model: '' });   // 取消强制：后面只看绑定
  delete acts['opencode|' + FLASH];
  held.shift().end();
  eq([(await r1).status, (await r1).headers.get('x-relay-proxy-upstream')], [200, 'opencode'], 'C24 先前压着的那个 flash 请求最后才完成（200，opencode）');
  await setT('12:45:00');   // 午休：不分流；要是绑定还停在 flash 就会走 opencode，是 glm 就会走主站
  const after = await call(relay, req(FLASH, LOOP_DONE), { session: ids.cas });
  eq([after.status, after.headers.get('x-relay-proxy-upstream'), after.headers.get('x-relay-proxy-model')], [200, 'new-api', GLM], 'C25 午休时再问这个会话（要 flash）：跟着 C23 确认的绑定走主站 glm —— 后完成的旧请求没有把新绑定覆盖回去（generation / CAS）');

  // ================= D 第三个 provider 只靠配置（R21 R03） =================
  console.log('=== D ===');
  await setT('12:30:00');   // 午休（不是高峰）：新会话要 flash 就留在 flash，不会被时段分流到 glm
  await boot({ routing_rules: [{ id: 'flash-chain', phase: 'fallback', priority: 600, match: { logicalModels: [FLASH] }, action: { type: 'appendFallback', models: [M31] } }] });
  { const h = await H(); eq(h.upstreams.map(u => u.name).sort(), ['commandcode', 'new-api', 'opencode'], 'D1 只靠配置就多出第三个 provider（commandcode）：健康检查里三个上游都在');
    ok(h.routing.capabilities.some(c => c.model === FLASH && c.provider === 'commandcode'), 'D1b 能力注册表里注册了 flash@commandcode');
    ok(h.routing.rules.some(r => r.id === 'flash-chain' && r.phase === 'fallback'), 'D1c 自定义兜底规则 flash-chain（只写在配置的 routing_rules 里）编译进了规则表'); }
  const d1 = await call(relay, req(FLASH), { session: sid() });
  eq([d1.status, d1.headers.get('x-relay-proxy-upstream'), hits.opencode.length, total('commandcode'), total('new-api')], [200, 'opencode', 1, 0, 0], 'D2 flash 请求按 model_providers 的顺序先发 opencode（主站一把都没收到）');
  acts['opencode|' + FLASH] = '429';
  const d2 = await call(relay, req(FLASH), { session: sid() });
  eq([d2.status, d2.headers.get('x-relay-proxy-upstream'), d2.headers.get('x-relay-proxy-model')], [200, 'commandcode', FLASH], 'D3 opencode 报额度用尽：先同模型兜底 → 换到第二个 provider commandcode（不发别的模型）');
  eq([hits.commandcode[0].model, hits.commandcode[0].auth, hits.commandcode[0].api], [CC_WIRE, 'Bearer cc-9999', undefined], 'D3b commandcode 收到的 wire model 是它自己配置的 flash-cc-wire、认证是它自己 key 池的 Bearer cc-9999（不是主站或 opencode 的 key）');
  eq(total('new-api'), 0, 'D3c 同模型兜底期间没有跨到别的模型（主站仍是 0）');
  { const h = await H(), up = Object.fromEntries(h.upstreams.map(u => [u.name, u]));
    ok(up.opencode.keys.every(k => /^cooling/.test(k.state)) && up.commandcode.keys.every(k => k.state === 'active'), 'D4 冷却独立：opencode 的 key 在熔断里，commandcode 的 key 照常可用');
    ok((up.commandcode.calls || 0) >= 1 && (up.opencode.calls || 0) >= 1, `D4b 独立统计：commandcode 记到了自己的调用数（${up.commandcode.calls}）`); }
  // 两条同模型的路都堵上 → 跨模型到自定义规则指定的 minimax-m3.1-flash（主站）
  acts['commandcode|' + CC_WIRE] = '429';
  const d3 = await call(relay, req(FLASH), { session: sid() });
  eq([d3.status, d3.headers.get('x-relay-proxy-upstream'), d3.headers.get('x-relay-proxy-model'), hits['new-api'].at(-1)?.model], [200, 'new-api', M31, M31], 'D5 opencode、commandcode 都报额度用尽：再跨模型 → 自定义规则里的 minimax-m3.1-flash（只配了主站）');
  ok(hits['new-api'].every(h => h.model === M31), 'D5b 没配置 flash 的 provider（主站）从来没收到过 flash / flash-cc-wire 的请求');
  // 夜间：没显式允许 commandcode 时，夜间调用数 = 0；加进 night_providers 之后能同模型兜底
  await setT('23:10:00');
  await boot({ night_opencode_enabled: true, routing_rules: [{ id: 'flash-chain', phase: 'fallback', priority: 600, match: { logicalModels: [FLASH] }, action: { type: 'appendFallback', models: [M31] } }] });
  acts['opencode|' + FLASH] = '429';
  const d4 = await call(relay, req(FLASH), { session: sid() });
  eq([d4.status, total('commandcode'), total('new-api')], [429, 0, 0], 'D6 夜间（night_providers 默认只有 opencode）：opencode 报额度用尽 → commandcode 没被显式允许、夜间调用数 = 0；跨模型的 minimax-m3.1-flash 也不在夜间白名单里 → 把 opencode 的 429 交回');
  await reconfig({ night_providers: ['opencode', 'commandcode'] });
  const d5 = await call(relay, req(FLASH), { session: sid() });
  eq([d5.status, d5.headers.get('x-relay-proxy-upstream'), hits.opencode.length, total('commandcode'), total('new-api')], [200, 'commandcode', 2, 1, 0], 'D7 把 commandcode 加进 night_providers（热加载）之后：先按回探放一次 opencode（仍 429）→ 夜间同模型兜底到 commandcode；仍不打主站');

  // ================= E SSE 跨 chunk 解码不变字节（R25） =================
  // （放在最后：上一次 boot 后另起一个白天实例）假上游把一段带中文、多行 data、CRLF 的 SSE 拆成几块、在 UTF-8 多字节中间切开
  console.log('=== E ===');
  await setT('10:00:00');
  await boot({});
  const pieces = [
    'event: message_start\r\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4,"output_tokens":1}}}\r\n\r\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好',
    '，世界"}}\r\n\r\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\r\n\r\n',
    'event: message_stop\ndata: {"type":"message_stop"}\r\n\r\n'];
  const raw = Buffer.from(pieces.join(''), 'utf8'), cut = Buffer.byteLength(pieces[0]) + Buffer.byteLength(pieces[1]) + 1;   // 切点落在"你"的 UTF-8 三字节中间
  const sseMock = await serve(async (req, res) => {
    if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
    await readBody(req).catch(() => {});
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(raw.subarray(0, cut)); await delay(40); res.write(raw.subarray(cut, cut + 7)); await delay(40); res.end(raw.subarray(cut + 7));
  });
  await proc.stop();
  sb.write('relay-proxy.config.json', { ...cfg, upstream: sseMock.url, night_opencode_enabled: false });   // 主站指向 SSE 假上游；不走缓存（新端口 → 新快照）
  proc = await startProxy(sb.script, relay, { args: clock.args });
  const es = await call(relay, req(GLM), { session: sid() });
  eq([es.status, Buffer.from(es.text, 'utf8').equals(raw)], [200, true], 'E1 主站把 SSE 拆成几块、切在中文的 UTF-8 多字节中间、带 CRLF 和多行 data：转发给客户端的字节和上游发的一模一样');
  { const r = (await recent())[0]; ok(r.outcome === 'complete' && r.tokens && r.tokens.output === 7 && r.tokens.read === 4, `E2 统计只看了这一份流一次：结果 complete，token 归一正确（output 7、read 4；收到的 ${JSON.stringify(r.tokens)}）`); }
  await sseMock.close();
  await proc.stop(); proc = null;

  // ================= F 2026-12-17c：宽限不跨 requested 借用；恢复来源 / 工具循环等待 / 能力不足拒绝 =================
  console.log('=== F ===');
  await setT('22:59:50');
  await boot({ night_opencode_enabled: true, retry_waits_ms: [] });
  const s9 = sid(), s11 = sid();
  eq((await call(relay, req(GLM), { session: s9 })).headers.get('x-relay-proxy-upstream'), 'new-api', 'F1 22:59:50 会话 s9 请求 glm：窗口前确认绑定在 glm@new-api');
  eq((await call(relay, req(GLM), { session: s11 })).headers.get('x-relay-proxy-upstream'), 'new-api', 'F1b 22:59:50 会话 s11 也在窗口前绑定 glm@new-api（后面测夜间迁移与恢复）');
  await setT('23:00:01');
  snapNewApi = total('new-api');
  { const r = await call(relay, req(GLM, LOOP_OPEN), { session: s9 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), (await recent())[0].reason], [200, 'new-api', '夜间宽限'], 'C09 23:00:01 s9 请求 glm（工具循环中）：自己的 GLM 绑定在窗口前，宽限内继续 glm@new-api'); }
  // s9 同一会话强制到 GLM 后改请求 FLASH（工具循环中，FLASH 自己从没绑定过）：不能拿同一会话里 GLM 的绑定借用宽限
  await post('/__relay_proxy_recent?force=1', { session: sha12(s9), model: GLM });
  { const n0 = total('new-api'), r = await call(relay, req(FLASH, LOOP_OPEN), { session: s9 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), r.headers.get('x-relay-proxy-model'), sinceNewApi(n0), hits.opencode.at(-1)?.model, (await recent())[0].reason], [200, 'opencode', null, 0, FLASH, '夜间规则，强制切换'], 'C09b 同 Session 的 FLASH 请求不得借用 GLM 绑定的宽限：FLASH 没有窗口前绑定 → 立即走 flash@opencode（工具循环中按夜间规则强制切换），主站 0 新请求'); }
  await post('/__relay_proxy_recent?force=1', { session: sha12(s9), model: '' });
  // 安全点立即切：窗口前绑定在 GLM 的老会话到了安全点，夜间规则不等宽限，立即改发 flash@opencode
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_DONE), { session: s9 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), r.headers.get('x-relay-proxy-model'), sinceNewApi(n0), (await recent())[0].reason], [200, 'opencode', FLASH, 0, '夜间规则'], 'C09c 安全点立即切：s9 的 GLM 请求到了安全点 → flash@opencode（不等宽限、主站 0 新请求）'); }
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_OPEN), { session: sid() });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), sinceNewApi(n0)], [200, 'opencode', 0], 'C09d 新会话立即切：23:00 以后全新会话（工具循环形状）也没有宽限，直接 flash@opencode'); }

  // C11：夜间旧绑定迁移到 flash@opencode；次日 09:00 工具循环等待、安全点恢复；真实来源为 Flash，目标能力不足明确拒绝
  await setT('23:06:00');
  { const n0 = total('new-api'), r = await call(relay, req(GLM, LOOP_OPEN), { session: s11 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), r.headers.get('x-relay-proxy-model'), sinceNewApi(n0), hits.opencode.at(-1)?.model], [200, 'opencode', FLASH, 0, FLASH], 'C11 23:06 旧绑定会话 s11 在工具循环中跨过截止：强制改发 flash@opencode（主站 0 新请求）'); }
  await setT('09:00:10', 18);
  snapNewApi = total('new-api');
  { const r = await call(relay, req(GLM, LOOP_OPEN), { session: s11 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), r.headers.get('x-relay-proxy-model'), hits.opencode.at(-1)?.model, total('new-api')], [200, 'opencode', FLASH, FLASH, snapNewApi], 'C11b 次日 09:00:10 工具循环中：恢复目标还没到安全点 → 继续实际绑定 flash@opencode，不回主站'); }
  // 目标能力不足：GLM 输出上限临时改成 1000，max_tokens=5000 的安全点恢复必须被硬校验明确拒绝（如果误把来源当 GLM 而当成同模型跳过校验就会发出去）
  await reconfig({ model_capabilities: { 'glm-5.4@new-api': { max_output_tokens: 1000 } } });
  { const nApi = total('new-api'), nOpen = hits.opencode.length, r = await call(relay, req(GLM, LOOP_DONE, { max_tokens: 5000 }), { session: s11 });
    eq([r.status, r.headers.get('x-relay-proxy-reject'), /输出上限/.test(r.text), total('new-api') - nApi, hits.opencode.length - nOpen], [400, 'output', true, 0, 0], 'C11c 安全点恢复目标硬件能力不足（GLM max_output_tokens=1000 < max_tokens=5000）：明确 400 拒绝（x-relay-proxy-reject: output），没发主站也没发 opencode（来源是 Flash，不能假装同模型跳过校验）'); }
  await reconfig({ model_capabilities: {} });
  await setT('09:00:11', 18);
  { const r = await call(relay, req(GLM, LOOP_DONE), { session: s11 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model, (await recent())[0].reason], [200, 'new-api', GLM, '夜间结束，恢复原来的模型'], 'C11d 拒绝没有消耗恢复目标；能力恢复后安全点请求正常恢复 glm@new-api（说明：夜间结束，恢复原来的模型）'); }
  await setT('09:00:12', 18);
  { const r = await call(relay, req(GLM, LOOP_OPEN), { session: s11 });
    eq([r.status, r.headers.get('x-relay-proxy-upstream'), hits['new-api'].at(-1)?.model], [200, 'new-api', GLM], 'C11e 恢复成功后实际绑定已是 glm@new-api：后续请求留在主站 glm'); }
  await proc.stop(); proc = null;
  await testNestedCount(eq);
  // ================= 19b C-02：目录能力证据 / 探针 / 每 key 兼容集合 / 不兼容 400 / 未验证计数 501 =================
  console.log('=== 19b C-02 能力证据与兼容集合 ===');
  {
    const fx = await createGoFreeFixture('model-c02');
    const K1 = 'go-key-0001', K2 = 'go-key-0002';
    const makeItem = (id, { tools = true, image = 'none', count = true } = {}) => {
      const o = { id, type: 'chat', limit: { context: 4194304, output: 131072 }, cost: { text: { input: { price: 0 }, output: { price: 0 } } }, go: { monthly_usage: null, training: false, zdr: true },
        capabilities: { reasoning: { supported: true }, structured_output: true }, modalities: { input: image === 'png' ? ['text', 'image/png'] : ['text'], output: ['text'] } };
      if (count) o.capabilities.count_tokens = true;
      if (tools === true) o.capabilities.tools = { supported: true };
      else if (tools === false) o.capabilities.tool_call = false;
      return o;
    };
    const resetFx = () => { fx.behavior = null; fx.probeBehavior = null; fx.catalogByAuth = null; fx.catalogStatus = 200; fx.catalog = []; };
    try {
      fx.setClock('12:00:00', 19);
      resetFx();
      fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] });
      fx.setCatalogByAuth({
        ['Bearer ' + K1]: { status: 200, data: [makeItem(GF_A), makeItem(GF_B)] },
        ['Bearer ' + K2]: { status: 200, data: [makeItem(GF_A, { image: 'png' }), makeItem(GF_B)] },
      });
      await fx.boot({ waitEligible: 2 });
      fx.resetHits();
      const imgOk = await fx.ask(GF_V, { messages: [{ role: 'user', content: [IMAGE] }] });
      eq([imgOk.status, fx.seq(), fx.hits[0]?.auth], [200, ['go/' + GF_A], 'Bearer ' + K2], '19b-C-02 同模型两 key 能力不同：PNG 图片只投给声明 image/png 的 key2');
      fx.resetHits();
      const imgBad = await fx.ask(GF_A, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] }] });
      eq([imgBad.status, imgBad.headers.get('x-relay-proxy-reject'), fx.hits.length], [400, 'go-free-incompatible', 0], '19b-C-02a 所有 key 都不兼容 JPEG 图片：400 go-free-incompatible、0 发送');
      fx.resetHits();
      const toolOk = await fx.ask(GF_V, { extra: { tools: [{ name: 'add', description: 'math', input_schema: { type: 'object', properties: {} } }] } });
      eq([toolOk.status, fx.seq()], [200, ['go/' + GF_A]], '19b-C-02b 纯文本 / 工具请求仍投给兼容的 A');

      // 显式 false：key2 该模型被排除且不探测、不发送；key1 正常
      resetFx();
      fx.setCatalogByAuth({
        ['Bearer ' + K1]: { status: 200, data: [publicFree(GF_A)] },
        ['Bearer ' + K2]: { status: 200, data: [publicFree(GF_A, { tool: false })] },
      });
      await fx.boot({ waitEligible: 1 });
      const probeAuthsFalse = fx.probeHits.map(p => p.auth);
      fx.resetHits();
      const rFalse = await fx.ask(GF_V, { extra: { tools: [{ name: 'add', description: 'math', input_schema: { type: 'object', properties: {} } }] } });
      eq([probeAuthsFalse.includes('Bearer ' + K2), rFalse.status, fx.hits.length, fx.hits[0]?.auth], [false, 200, 1, 'Bearer ' + K1], '19b-C-02c 显式 tools false：不探测不发送；工具请求只用合格 key1');

      // 未知工具能力：同 key 有效探针补证；另一个 key 探针失败不得借光
      resetFx();
      fx.probeBehavior = ph => (ph.auth === 'Bearer ' + K2 ? { status: 500, body: { error: { message: 'probe failed' } } } : undefined);
      fx.setCatalogByAuth({
        ['Bearer ' + K1]: { status: 200, data: [makeItem(GF_A, { tools: 'unknown' })] },
        ['Bearer ' + K2]: { status: 200, data: [makeItem(GF_A, { tools: 'unknown' })] },
      });
      await fx.boot({ waitEligible: 1 });
      const unknownProbeAuths = new Set(fx.probeHits.filter(p => p.model === GF_A).map(p => p.auth));
      fx.resetHits();
      const rUnknown = await fx.ask(GF_A, { extra: { tools: [{ name: 'add', description: 'math', input_schema: { type: 'object', properties: {} } }] } });
      eq([[K1, K2].every(k => unknownProbeAuths.has('Bearer ' + k)), rUnknown.status, fx.hits.length, fx.hits[0]?.auth], [true, 200, 1, 'Bearer ' + K1], '19b-C-02d 工具能力未知：key1 探针补证可发；key2 探针失败不得由 key1 成功放行');

      // 元数据变化使旧探针失效：新签名探针失败时旧证明不得继续放行
      resetFx();
      fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }] });
      fx.setCatalog([makeItem(GF_A, { tools: 'unknown', image: 'none' })]);
      await fx.boot({ waitEligible: 1 });
      const probesBefore = fx.probeHits.length;
      fx.probeBehavior = () => ({ status: 500, body: { error: { message: 'probe failed' } } });
      fx.setCatalog([makeItem(GF_A, { tools: 'unknown', image: 'png' })]);
      await fx.refresh();
      const hMeta = await fx.health();
      const probeIncreased = fx.probeHits.length > probesBefore;
      fx.resetHits();
      const rMeta = await fx.ask(GF_A, { messages: [{ role: 'user', content: [IMAGE] }] });
      eq([hMeta.routing.goFree.eligibleCount, probeIncreased, rMeta.status >= 400, fx.hits.length], [0, true, true, 0], '19b-C-02e 目录元数据签名变化撤旧探针：新探针失败前不准入、0 发送');

      // 未验证 count_tokens：501
      resetFx();
      fx.setCatalog([makeItem(GF_A, { count: false })]);
      await fx.boot({ waitEligible: 1 });
      fx.resetHits();
      const rCount = await fx.ask(GF_A, { count: true });
      eq([rCount.status, rCount.headers.get('x-relay-proxy-reject'), fx.hits.length], [501, 'count-tokens', 0], '19b-C-02f 未验证 count_tokens 能力：501 count-tokens、0 发送');
    } finally { await fx.close(); }
  }
  // ================= 19b C-07：混合目录下免费段结算、路径、绑定与总预算 =================
  console.log('=== 19b C-07 嵌套免费段结算与绑定 ===');
  {
    const fx = await createGoFreeFixture('model-c07');
    const resetFx = () => { fx.behavior = null; fx.probeBehavior = null; fx.catalogByAuth = null; fx.catalogStatus = 200; fx.catalog = [publicFree(GF_A), publicFree(GF_B)]; };
    const teleGF = async () => (await fx.state()).tele.goFree;
    try {
      fx.setClock('12:00:00', 19);
      resetFx(); await fx.boot({ waitEligible: 2 });
      fx.resetHits();
      const rOk = await fx.ask(GF_GLM);
      eq([rOk.status, fx.seq()], [200, ['main/' + GF_GLM]], '19b-C-07 GLM 正常成功：不进免费池，仅 main/GLM');
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 400, body: { error: { message: 'bad request' } } } : undefined);
      fx.resetHits();
      const r400 = await fx.ask(GF_GLM);
      eq([r400.status, fx.seq()], [400, ['main/' + GF_GLM]], '19b-C-07a GLM 400：不进免费池，原样交回 400');

      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      const tBefore = await teleGF();
      fx.resetHits();
      const sC7 = sid();
      const rAB = await fx.ask(GF_GLM, { session: sC7 });
      const stAB = await fx.state(), recAB = stAB.recent[0], tAfter = stAB.tele.goFree;
      eq([rAB.status, fx.seq(), recAB.billing, recAB.routePath?.includes(GF_KIMI)], [200, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B], 'free', false], '19b-C-07b GLM 配额耗尽 → A 429 → B 成功即停：路径只到 B，不发 Kimi，最终计费 free');
      eq([tAfter.succeeded - tBefore.succeeded, tAfter.exhausted - tBefore.exhausted, tAfter.entered - tBefore.entered], [1, 0, 1], '19b-C-07c B 成功：免费段只结算一次 succeeded=1、exhausted=0');
      fx.behavior = null;
      fx.resetHits();
      const rCont = await fx.ask(GF_GLM, { session: sC7, messages: LOOP_OPEN });
      eq([rCont.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-07d 工具循环中只续接已确认的免费绑定 B（不回 GLM / A）');
      fx.setClock('12:10:00', 19);
      fx.resetHits();
      const rBack = await fx.ask(GF_GLM, { session: sC7, messages: LOOP_DONE });
      eq([rBack.status, fx.seq()], [200, ['main/' + GF_GLM]], '19b-C-07e 下一安全点回到父意图 GLM（绑定确认后可回切）');

      resetFx(); await fx.boot({ waitEligible: 2 });
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A || hit.model === GF_B) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      const tK0 = await teleGF();
      fx.resetHits();
      const rK = await fx.ask(GF_GLM, { session: sid() });
      const stK = await fx.state(), recK = stK.recent[0], tK1 = stK.tele.goFree;
      eq([rK.status, fx.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B, 'main/' + GF_KIMI]], '19b-C-07f 混合目录 GLM 耗尽 → A/B 均 429 → 外层 Kimi 成功');
      eq([recK.billing === 'free', recK.routePath?.includes(GF_KIMI), tK1.succeeded - tK0.succeeded, tK1.exhausted - tK0.exhausted, tK1.entered - tK0.entered], [false, true, 0, 1, 1], '19b-C-07g Kimi 成功：billing 非 free、路径含 Kimi、免费段结算 exhausted=1 / succeeded=0 仅一次');

      resetFx();
      await fx.boot({ over: { fallbacks: { [GF_GLM]: [GF_V] } }, waitEligible: 2 });
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A || hit.model === GF_B) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      fx.resetHits();
      const rNoK = await fx.ask(GF_GLM, { session: sid() });
      eq([rNoK.status, rNoK.headers.get('x-relay-proxy-reject'), fx.seq()], [429, 'go-free-rate-limited', ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B]], '19b-C-07h 无 Kimi 外层后继：不造 Kimi，A/B 全 429 交回全池 429');

      resetFx();
      await fx.boot({ over: { fallbacks: { [GF_GLM]: [GF_KIMI] }, routing_rules: [{ id: 'glm-free-concurrent', phase: 'fallback', priority: 750, match: { logicalModels: [GF_GLM], failureKinds: ['concurrent'] }, action: { type: 'appendFallback', models: [GF_V] } }] }, waitEligible: 2 });
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 429, body: { error: { message: '[1308] quota exhausted' } } } : undefined);
      fx.resetHits();
      const rCond = await fx.ask(GF_GLM, { session: sid() });
      eq([rCond.status, fx.seq()], [200, ['main/' + GF_GLM, 'main/' + GF_KIMI]], '19b-C-07i 父条件不匹配（仅 concurrent 追加 go-free）：GLM 额度耗尽直接走原 Kimi，不进免费池');

      resetFx();
      await fx.boot({ over: { max_attempts: 2 }, waitEligible: 2 });
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      fx.resetHits();
      const rBud = await fx.ask(GF_GLM, { session: sid() });
      eq([rBud.status, fx.seq()], [503, ['main/' + GF_GLM, 'go/' + GF_A]], '19b-C-07j 总尝试预算 max_attempts=2 跨外层与免费段共用：GLM + A 两次后不再发 B / Kimi');
    } finally { await fx.close(); }
  }
} catch (e) {
  failed = true; console.error('FAIL ' + ((e && e.stack) || e));
} finally {
  await proc?.stop(); await MAIN.close(); await OPEN.close(); await CC.close();
  if (failed) console.error('sandbox: ' + sb.dir); else sb.rm();
}
if (failed) process.exit(1);
console.log(`PASS ${T.n} checks（跨模型切换：夜间硬规则 / 宽限 / 截止后不打主站 / 三种模式 / 硬校验 / 绑定隔离 / 第三个 provider / SSE）`);
