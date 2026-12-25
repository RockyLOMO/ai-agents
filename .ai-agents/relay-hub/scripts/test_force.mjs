// 强制模型（2026-12-16f）的套件。本地假上游、独立时钟（文件控制，想让它是高峰就是高峰）、内存会话，不连接任何真实服务。
// 覆盖：没强制时和以前一样；POST ?force=1 的格式检查；强制 glm-5.4 / DeepSeek（OpenCode）/ kimi-k3 各自走原本的路由，count_tokens 跟着；
//       强制和时段分流的次序（2026-12-17b：夜间 1000 > 高峰分流 900 > 手动 800 —— 会话满足分流条件时高峰排在手动前面，否则手动照常）；强制 glm-5.4 的兜底是 kimi-k3（按链成员推导），没强制的直连 glm-5.4 仍然不兜底；取消；
//       模型名按上游那边的原文写（MiniMax-M3.1-Flash 的大小写、glm-5.4[1m] 的后缀）；落盘 + 重启 + 口令 + 状态文件被改坏；
//       被强制的会话不被上限淘汰；开关 claude_session_force；页面脚本（无头 Edge：下拉框操作期间不换 pane、选了就 POST 并刷新）。
// 2026-12-17 起的语义（实施计划 5.2 / 5.4）：强制也是一次跨模型 —— 要过硬限制（目标模型的能力有依据、上下文 / 输出不超限、
//       不在工具循环中），过不了回明确的 400、请求不发；取消强制 / 关掉开关以后"跟着规则走"= 延续现在给这个会话答话的模型（不再跳回强制之前的模型）。
//       2026-12-17b 起的次序（收口计划 §3.1）：夜间 1000 > 高峰分流 900 > 手动 800 > 已有绑定 700。高峰规则只在会话满足它的条件时（新会话、空闲满 switch.idleMinutes、被兜底模型临时接管）才排在手动前面；手动指定不丢，其余时候照常生效。
//       管理端点一律要口令（本机也一样）、?save=1 只认 POST、清熔断用 POST ?reset=1（重载 key 池不再清）、会话上限是 session_max。
// 用法：在任务临时目录设置 RELAY_TEST_DIR，在 scripts 下执行 node test_force.mjs（约 25 秒，端口随机）。全过才自己清掉临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法

const scratch = process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', 'relay-retry-proxy');   // 任务临时目录（没设 RELAY_TEST_DIR 就是 %TEMP%\ai\relay-retry-proxy）
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'force-'));
const write = (f, v) => { const p = path.join(root, f); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };
const flash = 'deepseek-v4.1-flash', glm = 'glm-5.4', kimi = 'kimi-k3', m4 = 'minimax-m4', AGENT = 'claude-cli/2.1.347 (external, sdk-cli)';
const sha = s => createHash('sha256').update(s).digest('hex'), sid = uuid => sha(uuid.toLowerCase()).slice(0, 12), keyOf = uuid => sha(uuid.toLowerCase());
const USER = 'tester', PW = 's3cret', ADMIN = { authorization: 'Basic ' + Buffer.from(USER + ':' + PW).toString('base64') };   // 管理口令：2026-12-17 起管理端点一律要（本机也一样）
const hits = [], mode = { glm: 'up', kimi: 'up', go: 'up' };
const conc = { model: '', status: 429, times: 0, calls: 0, failAuths: null, stepMs: 0, body: '', retryAfter: '' };   // 2026-12-22c 第 14 段：按模型 / key 注入 HTTP 429 并发限流
const cap = { model: '', limit: 0, holdMs: 0, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 };   // 2026-12-23a 第 15 段：模拟上游严格并发上限与短暂全拒
const CONC_BODY = JSON.stringify({ error: { message: "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again. (request id: test-conc-0001)", type: 'rate_limit_error' } });   // 各模型在中转那头此刻的状态：up / down（429 + 1308 额度错误）；minimax-m4 一直是 down
const advertised = ['minimax-m4', 'glm-5.4', 'kimi-k3', 'MiniMax-M3.1-Flash'];   // 代理探测 key 清单（GET /v1/models）时中转报出来的模型，大小写原样
const mock = http.createServer(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) {                     // 代理的探测：问分组的小请求回 {}，问模型清单的回 advertised
    req.resume();
    if (req.method === 'GET' && /\/v1\/models$/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: advertised.map(id => ({ id })) })); return; }
    const rg = req.headers.authorization === 'Bearer main-1234' ? 'rgA' : 'rgB';   // 第 14 段：让两把池子 key 在中转那边属于不同的中转分组（22d 跨组换 key 测试要用）
    res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `分组 ${rg} 下模型 no-such-model-probe 无可用渠道` } })); return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = {}; try { body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(Buffer.concat(chunks)) : Buffer.concat(chunks)); } catch { body = {}; }   // 页面会顺手去问官方额度（GET、没有请求体）：不是 JSON 的请求体按空的算
  const site = req.url.startsWith('/go/') ? 'opencode' : 'new-api';
  if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
  hits.push({ site, uri: req.url, model: body.model, auth: req.headers.authorization, sid: req.headers['x-claude-code-session-id'] || '', effort: body.output_config?.effort || '', thinkingType: body.thinking?.type || '', budgetTokens: body.thinking?.budget_tokens ?? null, fmt: body.output_config?.format?.type || '', beta: String(req.headers['anthropic-beta'] || '') });
  if (conc.model && body.model === conc.model && (conc.failAuths === null || conc.failAuths.includes(req.headers.authorization)) && conc.calls < conc.times) {
    conc.calls++;
    if (conc.stepMs) { try { write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + conc.stepMs)); } catch { /* ignore */ } }
    res.writeHead(conc.status || 429, { 'content-type': 'application/json', ...(conc.retryAfter ? { 'retry-after': conc.retryAfter } : {}) });
    res.end(conc.body || CONC_BODY); return;
  }
  if (cap.model && body.model === cap.model) {
    if (Date.now() < cap.rejectAllUntil) {
      res.writeHead(403, { 'content-type': 'application/json' }); res.end(CONC_BODY); return;
    }
    if (cap.limit > 0 && cap.active >= cap.limit) {
      res.writeHead(403, { 'content-type': 'application/json' }); res.end(CONC_BODY); return;
    }
    cap.active++;
    if (cap.active > cap.peak) cap.peak = cap.active;
    try {
      if (cap.stepMs > 0) { try { write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + cap.stepMs)); } catch { /* ignore */ } }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      if (cap.holdMs > 0) await delay(cap.holdMs);
      res.end(JSON.stringify({ model: body.model, usage: { input_tokens: 10, output_tokens: 2 } }));
    } finally { cap.active--; }
    return;
  }
  if (site === 'opencode' ? mode.go === 'down' : (body.model === glm || body.model === glm + '[1m]') ? mode.glm === 'down' : body.model === kimi ? mode.kimi === 'down' : body.model === m4) {
    res.writeHead(429); res.end('[1308] quota'); return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ model: body.model, usage: { input_tokens: 10, output_tokens: 2 } }));
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const free = http.createServer().listen(0, '127.0.0.1');
await once(free, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port, port = free.address().port, relay = 'http://127.0.0.1:' + port;
free.close();
const script = copyBuild(root, { entryName: 'proxy.mjs' });
const pc = write('clock.cjs', "const fs=require('fs'); Date.now=()=>Number(fs.readFileSync(__dirname+'/now','utf8'))");   // 假时钟：now 文件里写的是毫秒时间戳
const clock = hm => Date.parse('2026-12-16T' + hm + ':00+08:00'), NOW = clock('20:00');
const setTime = hm => write('now', String(clock(hm)));   // 2026-12-16 是周三
setTime('20:00');                                                                              // 先放在非高峰：这时没有会话会被规则切到 GLM
const statePath = path.join(root, 'state', 'relay-proxy-state.json').replace(/\\/g, '/');
const config = { upstream: base, port, host: '127.0.0.1', max_concurrent: 0, claude_session_routing: true, night_opencode_enabled: false, retry_waits_ms: [], fallback_error_pattern: '1308', fallback_cooldown_ms: 60000, fallback_probe_ms: 30000,   // 夜间规则关着（2026-12-16h 起默认开着；这一套不看它，见 test_settings.mjs）
  fallbacks: { 'minimax-m4': [glm, kimi], 'kimi-k3': glm, 'kimi-k2.6': glm },   // glm-5.4 自己没写链：强制 glm-5.4 时的兜底 kimi-k3 是从 minimax-m4 那条链里推导出来的
  // kimi-k2.6：key 清单里没有、只作为链的起点出现 = 代理只知道它的归一名字（第 8 段 8g 用）
  key_pool_file: write('main.json', { keys: [{ key: 'main-1234', group: 'a' }, { key: 'main-5678', group: 'a' }], allow: ['client'] }),
  model_upstreams: { opencode: { base_url: base + '/go', models: [flash], token_file: write('go.token', 'alternate-1234') } },
  recent_page_user: USER, recent_page_pass_sha256: sha(USER + ':' + PW), log_file: path.join(root, 'proxy.log') };   // 管理口令（2026-12-17 起不配 = 管理端点关闭，第 9 段 9e 专门测）
write('relay-proxy.config.json', config);
let child;
const get = async (p, headers = {}) => (await fetch(relay + p, { headers: { connection: 'close', ...ADMIN, ...headers } })).text();
const state = async () => JSON.parse(await get('/__relay_proxy_recent?json=1'));
const health = async () => JSON.parse(await get('/__relay_proxy_health'));
const getSettings = async () => JSON.parse((await raw('GET', '/__relay_proxy_recent?settings=1', { headers: ADMIN })).body);
const html = tab => get('/__relay_proxy_recent?tab=' + tab);
async function start() {
  child = spawn(process.execPath, ['--require', pc, script], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await state()).build) return; } catch { /* 还没起来 */ } await delay(40); }
  throw Error('proxy startup failed');
}
async function stop() { if (child?.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } }
async function restart() { await stop(); await start(); }
const repool = async () => {                            // 重载 key 池：文件内容变一下，代理 2 秒内重新加载，等到 allow 多了一个为止（2026-12-17 起熔断按稳定 ID 保留，不再顺带清）
  write('main.json', { keys: [{ key: 'main-1234', group: 'a' }, { key: 'main-5678', group: 'a' }], allow: ['client', 'client2'] });
  for (let i = 0; i < 100; i++) { if ((await health()).keyPool.allowCount === 2) return; await delay(100); }
  throw Error('pool reload timeout');
};
const resetCool = () => raw('POST', '/__relay_proxy_recent?reset=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: '{}' });   // 清空熔断（2026-12-17 起只认 POST + 口令；假时钟不走，熔断不会自己到期）
const save = () => raw('POST', '/__relay_proxy_recent?save=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: '{}' });
async function reload(patch, ok) {                       // 改配置并等它热加载（按一个能观察到的结果等）
  write('relay-proxy.config.json', { ...config, ...patch });
  for (let i = 0; i < 100; i++) { if (await ok()) return; await delay(100); }
  throw Error('hot reload timeout: ' + JSON.stringify(Object.keys(patch)));
}
// 原样发一个 HTTP 请求（能自己定 Host 头：模拟"经入口进来"的那种请求）
const raw = (method, p, { headers = {}, body = '' } = {}) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, q => { const cs = []; q.on('data', c => cs.push(c)); q.on('end', () => res({ status: q.statusCode, body: Buffer.concat(cs).toString('utf8') })); });
  r.on('error', rej); r.end(body);
});
const json = o => JSON.stringify(o);
const post = (session, model, headers = {}, effort = null, fallback = undefined, immediate = undefined) => raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN, ...headers }, body: json({ session, model, ...(effort === null ? {} : { effort }), ...(fallback === undefined ? {} : { fallback }), ...(immediate === undefined ? {} : { immediate }) }) });   // 默认带管理口令；要测不带 / 带错的在 headers 里自己给 authorization
const postPrio = (session, priority) => raw('POST', '/__relay_proxy_recent?priority=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ session, priority }) });
const remote = { host: 'relay.example' }, auth = pw => ({ authorization: 'Basic ' + Buffer.from(USER + ':' + pw).toString('base64') });
// 真实 Claude Code 的第一条请求有两条消息：user、system；之后才出现 assistant
const fresh = [{ role: 'user', content: 'hello' }, { role: 'system', content: '# Environment' }];
const est = [...fresh, { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] }, { role: 'user', content: 'and now' }];   // 已经聊过一轮：上一轮已结束、最后一条是用户的新输入（安全点，不是新会话）
async function call(id, model = flash, { count = false, agent = AGENT, msgs = fresh, extra = {} } = {}) {
  const n = hits.length;
  const res = await fetch(relay + '/v1/messages' + (count ? '/count_tokens' : '') + '?beta=true', { method: 'POST', headers: { 'user-agent': agent, 'content-type': 'application/json', authorization: 'Bearer client', ...(id ? { 'x-claude-code-session-id': id } : {}) }, body: JSON.stringify({ model, messages: msgs, max_tokens: 16, ...extra }) });
  const text = await res.text(); await delay(30);
  return { status: res.status, h: res.headers, body: text, sent: hits.slice(n) };
}
let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + String(detail).split(PW).join('<pw>') + ')' : ''}`); };
const sessionOf = (j, id) => j.sessions.find(s => s.id === sid(id));
const lastOf = (j, id) => j.recent.find(r => r.session === sid(id));
const models = c => json(c.sent.map(h => h.model));

try {
  await start();
  for (let i = 0; i < 100 && !(await health()).keyPool.keys.some(k => k.models); i++) await delay(50);   // 等 key 清单探测回来（池子加载后 20 毫秒开始问）
  const S1 = randomUUID(), S2 = randomUUID(), S3 = randomUUID();
  const j0 = await state(), fm = j0.forceModels;

  console.log('=== 1 没强制时：和以前一样；JSON 和「会话」tab 里有强制模型这一套 ===');
  const c0 = await call(S1);
  check('1a 没强制：Flash 请求照旧走 OpenCode', c0.status === 200 && c0.sent.length === 1 && c0.sent[0].site === 'opencode' && c0.sent[0].model === flash && c0.sent[0].auth === 'Bearer alternate-1234', json(c0.sent));
  const j1 = await state(), h0 = await health();
  check('1b JSON：这个会话没有 force；forceModels 依次含 DeepSeek → OpenCode、glm-5.4 → New API（兜底 kimi-k3，按 minimax-m4 那条链推导）、MiniMax-M3.1-Flash、kimi-k3 → New API（兜底 glm-5.4）、不再提供 minimax-m4', !!sessionOf(j1, S1) && !sessionOf(j1, S1).force && Array.isArray(fm) && fm[0].model === flash && fm[0].via === 'opencode' && fm[0].chain.length === 0 && fm[1].model === glm && fm[1].via === 'new-api' && json(fm[1].chain) === json([kimi]) && fm[2].model === 'minimax-m3.1-flash' && fm[3].model === kimi && json(fm[3].chain) === json([glm]) && !fm.some(x => x.model === m4), json(fm.slice(0, 4)));
  check('1c 其余请求的兜底链没变：健康检查里的 fallbacks 还是配置里写的那三条', Object.keys(h0.fallbacks).sort().join(',') === 'kimi-k2.6,kimi-k3,minimax-m4' && h0.sessionRouting.forced === 0 && h0.sessionRouting.force === true, json(h0.fallbacks));
  const h1 = await html('sessions');
  check('1d 「会话」tab：14 列，倒数第二列「优先级」、最后一列「强制模型」（带说明），每行一个下拉框、默认「跟随规则」+ 可选的模型；表下面有一段"强制后各走哪里"', (h1.match(/<th[ >]/g) || []).length === 14 && h1.includes('>优先级</th>') && h1.includes('<th title="给这个会话指定模型（2026-12-16f）') && h1.includes('>强制模型</th>') && h1.includes(`<select class="sp" data-sid="${sid(S1)}"`) && h1.includes(`<select class="fm" data-sid="${sid(S1)}"`) && h1.includes('<option value="">跟随规则</option>') && h1.includes('<option value="glm-5.4">New API · glm-5.4</option>') && h1.includes('<option value="deepseek-v4.1-flash">OpenCode · deepseek-v4.1-flash</option>') && h1.includes('<details class="fr"><summary>') && h1.includes('<b>glm-5.4</b> → New API，兜底 kimi-k3') && h1.includes('<b>deepseek-v4.1-flash</b> → OpenCode；'));
  check('1e 「会话」tab 的下拉框按上游那边的原文列（MiniMax-M3.1-Flash 不是小写的归一名字），JSON 里这项的 model 是归一名字、as 是原文', h1.includes('<option value="MiniMax-M3.1-Flash">New API · MiniMax-M3.1-Flash</option>') && !h1.includes('<option value="minimax-m3.1-flash">') && fm.some(x => x.as === 'MiniMax-M3.1-Flash' && x.model === 'minimax-m3.1-flash' && x.via === 'new-api') && fm.every(x => typeof x.as === 'string' && x.as.length > 0), json(fm));
  check('1f 「调用」tab 的说明一栏里没有"强制"字样', !/<td class="d">[^<]*强制/.test(await html('recent')));

  console.log('=== 2 POST ?force=1 的格式检查 ===');
  check('2a 不带口令的 POST → 401（2026-12-17 起本机也一样），不会生效', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json' }, body: json({ session: sid(S1), model: glm }) })).status === 401 && !sessionOf(await state(), S1).force);
  check('2a2 请求体不是 JSON（content-type 是 text/plain）→ 415', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'text/plain', ...ADMIN }, body: json({ session: sid(S1), model: glm }) })).status === 415);
  check('2b 不是 JSON 的请求体 → 400', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: 'nope' })).status === 400);
  check('2c 没有这个会话 → 404；session 给成 UUID（不是 12 位摘要）→ 400', (await post('abcdef012345', glm)).status === 404 && (await post(S1, glm)).status === 400);
  check('2d 缺 model → 400；模型不在可选范围 → 400', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ session: sid(S1) }) })).status === 400 && (await post(sid(S1), 'no-such-model')).status === 400);
  check('2e 请求体太大 → 413', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ session: sid(S1), model: glm, pad: 'x'.repeat(5000) }) })).status === 413);
  check('2f 以上都没有生效', !sessionOf(await state(), S1).force && (await health()).sessionRouting.forced === 0);

  console.log('=== 3 强制 glm-5.4：走 New API 的 key 池，count_tokens 跟着，页面上处处对得上 ===');
  const p3 = await post(sid(S1), glm), b3 = JSON.parse(p3.body);
  check('3a POST → 200 {ok, session, model, at}', p3.status === 200 && b3.ok === true && b3.session === sid(S1) && b3.model === glm && b3.at === NOW, p3.body);
  const c3 = await call(S1), t3 = await call(S1, flash, { count: true });
  check('3b 之后这个会话的 Flash 请求改用 glm-5.4 发到 New API（用的是池里的 key）；响应头写明 x-relay-proxy-model: glm-5.4、上游 new-api', c3.status === 200 && c3.sent.length === 1 && c3.sent[0].site === 'new-api' && c3.sent[0].model === glm && /^Bearer main-(1234|5678)$/.test(c3.sent[0].auth) && c3.h.get('x-relay-proxy-model') === glm && c3.h.get('x-relay-proxy-upstream') === 'new-api', json(c3.sent) + ' ' + c3.h.get('x-relay-proxy-model'));
  check('3c count_tokens 也改用 glm-5.4 发到 New API', t3.status === 200 && t3.sent.length === 1 && t3.sent[0].site === 'new-api' && t3.sent[0].model === glm && /count_tokens/.test(t3.sent[0].uri), json(t3.sent));
  const j3 = await state(), row3 = lastOf(j3, S1);
  check('3d JSON：sessions[].force = { model: glm-5.4, as: glm-5.4, at }；最近记录 requested = Flash、model = glm-5.4、forced = true', json(sessionOf(j3, S1).force) === json({ model: glm, as: glm, at: b3.at }) && row3.requested === flash && row3.model === glm && row3.via === '' && row3.forced === true, json(sessionOf(j3, S1).force) + ' ' + json(row3 && [row3.requested, row3.model, row3.via, row3.forced]));
  const r3 = await html('recent'), s3 = await html('sessions'), hd3 = await html('usage'), h3 = await health();
  check('3e 「调用」tab 的说明写「deepseek-v4.1-flash → glm-5.4（强制）」；「会话」tab 的下拉框变成选中 glm-5.4（高亮，带"自 … 起强制"的提示）；页头会话分流那行多出「强制 1」；健康检查 sessionRouting.forced = 1', r3.includes('deepseek-v4.1-flash → glm-5.4（强制）') && s3.includes(`<select class="fm on" data-sid="${sid(S1)}"`) && s3.includes('<option value="glm-5.4" selected>New API · glm-5.4</option>') && /title="自 [^"]{8,30} 起强制/.test(s3) && hd3.includes('强制 <b>1</b>') && h3.sessionRouting.forced === 1);

  console.log('=== 4 强制和时段分流谁先（2026-12-17b：夜间 1000 > 高峰分流 900 > 手动 800；高峰规则只在会话满足它的条件时才排到手动前面。把时钟拨到周三 15:00 的高峰） ===');
  setTime('15:00');
  const c4 = await call(S2);
  check('4a 高峰里的新会话按规则走 GLM（没强制）', c4.status === 200 && c4.sent.length === 1 && c4.sent[0].model === glm && c4.sent[0].site === 'new-api', json(c4.sent));
  const p4 = JSON.parse((await post(sid(S2), flash)).body), c4b = await call(S2), c4c = await call(S1), j4 = await state();
  check('4b 高峰里把这个会话强制成 DeepSeek：它的请求满足分流条件（历史里还没有 assistant 回合 = 新会话）→ 高峰规则（900）排在手动（800）前面，照样走 New API 的 GLM，一次都不发 OpenCode；强制没有丢（JSON 里还在）；强制成 glm-5.4 的那个（S1）不受高峰影响', p4.ok && c4b.status === 200 && c4b.sent.length === 1 && c4b.sent[0].site === 'new-api' && c4b.sent[0].model === glm && json(sessionOf(j4, S2).force) === json({ model: flash, as: flash, at: p4.at }) && c4c.sent[0].model === glm, json(c4b.sent) + ' ' + models(c4c));
  const c4d = await call(S2, flash, { msgs: est }), row4 = lastOf(await state(), S2);
  check('4c 同一个高峰里，这个会话的请求带着已经聊过一轮的历史、空闲不满 10 分钟（不满足分流条件）→ 手动指定继续有效：改走 OpenCode 的 Flash；最近记录 model = Flash、forced = true', c4d.status === 200 && c4d.sent.length === 1 && c4d.sent[0].site === 'opencode' && c4d.sent[0].model === flash && row4.model === flash && row4.forced === true, json(c4d.sent) + ' ' + json([row4.model, row4.forced]));
  setTime('16:05');                                         // 还在高峰里（14:00–18:00）；上一条请求是 15:00 结束的 → 空闲 65 分钟，满了 switch.idleMinutes（默认 10）
  const c4e = await call(S2, flash, { msgs: est });
  check('4d 高峰里空闲满 10 分钟后的下一个请求在安全点 → 分流条件又成立，高峰规则排在手动前面：回 New API 的 GLM；强制记录还在', c4e.status === 200 && c4e.sent.length === 1 && c4e.sent[0].site === 'new-api' && c4e.sent[0].model === glm && sessionOf(await state(), S2).force?.model === flash, json(c4e.sent));
  setTime('18:30');                                         // 高峰（14:00–18:00）已过
  const c4f = await call(S2, flash, { msgs: est });
  check('4e 出了高峰、没有分流规则跟它抢 → 手动指定照常生效：OpenCode 的 Flash', c4f.status === 200 && c4f.sent.length === 1 && c4f.sent[0].site === 'opencode' && c4f.sent[0].model === flash, json(c4f.sent));
  setTime('20:00');
  console.log('=== 5 强制 DeepSeek → OpenCode：用的是 OpenCode 自己的令牌 ===');
  const p5 = await post(sid(S3), flash);
  check('5a 会话还没发过请求（没有统计）→ 404，不能强制', p5.status === 404, p5.body);
  const c5 = await call(S3, m4);                          // 先来一条：minimax-m4 在中转那头是 down，按规则兜底到 glm-5.4
  const p5b = JSON.parse((await post(sid(S3), flash)).body), c5b = await call(S3, m4);
  check('5b 强制成 DeepSeek 后，这个会话请求 minimax-m4 也改发 OpenCode 的 Flash（OpenCode 的令牌），不走 minimax-m4 → glm-5.4 那条链', models(c5) === json([m4, m4, glm]) && p5b.ok && c5b.status === 200 && c5b.sent.length === 1 && c5b.sent[0].site === 'opencode' && c5b.sent[0].uri === '/go/v1/messages?beta=true' && c5b.sent[0].model === flash && c5b.sent[0].auth === 'Bearer alternate-1234' && c5b.h.get('x-relay-proxy-model') === flash, models(c5) + ' ' + json(c5b.sent));

  console.log('=== 6 取消强制：回到规则 ===');
  const p6 = JSON.parse((await post(sid(S2), '')).body), c6 = await call(S2), p6b = JSON.parse((await post(sid(S3), '')).body), c6b = await call(S3), j6 = await state();
  check('6a model 传空字符串 = 取消 → 200、model 为空；之后按规则走 = 延续现在给这个会话答话的模型（2026-12-17：S2 在非高峰是强制成的 Flash 在答，取消后还是 Flash，不跳回高峰时分流到的 GLM；要回 GLM 由时段分流在安全点迁）；S3 也回到 Flash / OpenCode；JSON 和下拉框都回到没有强制', p6.ok && p6.model === '' && c6.sent[0].site === 'opencode' && c6.sent[0].model === flash && p6b.ok && c6b.sent[0].site === 'opencode' && c6b.sent[0].model === flash && !sessionOf(j6, S2).force && !sessionOf(j6, S3).force && (await html('sessions')).includes(`<select class="fm" data-sid="${sid(S2)}"`), models(c6) + ' ' + models(c6b));
  check('6b 别的会话的强制还在（S1 = glm-5.4）', sessionOf(j6, S1).force.model === glm);

  console.log('=== 7 强制后的兜底链：配置里写了的照用，没写的按链成员推导；没强化的请求不受影响 ===');
  const p7 = JSON.parse((await post(sid(S3), kimi)).body);
  mode.kimi = 'down';
  const c7 = await call(S3);
  mode.kimi = 'up';
  check('7a 强制成 kimi-k3：kimi-k3 不可用时（池里两个 key 各试一次）兜底到 glm-5.4（配置里 kimi-k3 → glm-5.4 那条链，照用）', p7.ok && c7.status === 200 && c7.sent.filter(h => h.model === kimi).length >= 2 && c7.sent.filter(h => h.model === kimi).length <= 3 && json(c7.sent.map(h => h.model).filter(m => m !== kimi)) === json([glm]) && c7.sent.every(h => h.site === 'new-api'), models(c7));
  mode.glm = 'down';
  const c7b = await call(S1);
  const glmTries = c7b.sent.filter(h => h.model === glm).length;
  check('7b 强制成 glm-5.4、New API 的 glm-5.4 回额度错误（池里两个 key 各试一次）→ 同一个请求改用 kimi-k3 成功：客户端 200，响应头 x-relay-proxy-model 写实际应答的 kimi-k3', c7b.status === 200 && glmTries >= 2 && glmTries <= 3 && json(c7b.sent.map(h => h.model).filter(m => m !== glm)) === json([kimi]) && c7b.sent.every(h => h.site === 'new-api') && c7b.h.get('x-relay-proxy-model') === kimi, models(c7b) + ' ' + c7b.h.get('x-relay-proxy-model'));
  const j7 = await state(), row7 = lastOf(j7, S1);
  check('7c 最近记录：requested = Flash、model = glm-5.4、via = kimi-k3、forced = true；「调用」tab 的说明写「deepseek-v4.1-flash → glm-5.4（强制）」', row7.model === glm && row7.via === kimi && row7.forced === true && row7.requested === flash && (await html('recent')).includes('deepseek-v4.1-flash → glm-5.4（强制）'), json([row7.model, row7.via, row7.forced, row7.requested]));
  check('7d glm-5.4 的 key 都在熔断中（回探也要等 30 秒）→ 下一个请求直接用 kimi-k3', (await call(S1)).status === 200 && models(await call(S1)) === json([kimi]));
  const c7c = await call(null, glm);                      // 没有会话（也就没有强制）直接请求 glm-5.4
  check('7e 没强制的直连 glm-5.4：glm-5.4 不可用就是不可用，不兜底到 kimi-k3（配置里没给它写链）；两把 key 都还在熔断里（回探要等 30 秒）→ 直接回最近一次的上游报错 429 + Retry-After，一次都不打到上游（2026-12-17 起不再强制拿熔断中的 key 试）', c7c.status === 429 && c7c.sent.length === 0 && Number(c7c.h.get('retry-after')) > 0, c7c.status + ' ' + models(c7c) + ' retry-after=' + c7c.h.get('retry-after'));
  mode.glm = 'up'; mode.go = 'down';
  await post(sid(S3), flash);                              // S3 重新强制成 DeepSeek
  const c7d = await call(S3, m4);
  mode.go = 'up';
  check('7f 强制成 DeepSeek 时 OpenCode 回额度错误：原样交回客户端（429），不会拿 New API 的模型来兜', c7d.status === 429 && c7d.sent.length === 1 && c7d.sent[0].site === 'opencode', c7d.status + ' ' + models(c7d));

  console.log('=== 8 模型名按上游那边的原文写（大小写、[1m] 这类后缀），可选清单也按原文列 ===');
  await post(sid(S3), '');                                 // S3 先不强制
  await repool();                                          // 重载 key 池（allow 多一个）。第 7 段把 glm-5.4 的 key、OpenCode 的 key 都熔断了，假时钟不走、60 秒不会到期：
  check('8p 重载 key 池不再顺带清熔断（2026-12-17）：glm-5.4 还在熔断里；POST ?reset=1 才清', ((await call(null, glm)).sent.length === 0) && (await resetCool()).status === 200 && (await call(null, glm)).status === 200);
  await resetCool();
  const fm8 = (await state()).forceModels, of8 = as => fm8.find(x => x.as === as);
  check('8a 可选清单：key 清单探测回来的写法原样列（MiniMax-M3.1-Flash：归一名字在 model 里，走 New API），不是小写的归一名字；只作为链的起点出现的 kimi-k2.6 只有归一名字这一种写法', of8('MiniMax-M3.1-Flash')?.model === 'minimax-m3.1-flash' && of8('MiniMax-M3.1-Flash')?.via === 'new-api' && !of8('minimax-m3.1-flash') && !of8('Kimi-K2.6') && of8('kimi-k2.6')?.model === 'kimi-k2.6', json(fm8));
  const c8 = await call(null, 'glm-5.4[1m]');              // 没有会话、直接请求 glm-5.4[1m]：代理记下这种写法
  const fm8b = (await state()).forceModels, s8 = await html('sessions'), leg8 = (s8.match(/<details class="fr">[\s\S]*?<\/details>/) || [''])[0], at8 = as => fm8b.findIndex(x => x.as === as);
  check('8b 请求体里见过的写法也进清单：glm-5.4 和 glm-5.4[1m] 各算一项（归一名字相同、挨着排，不带后缀的在前）；下拉框按原文列；「强制后各走哪里」里每个归一名字只写一行、写排在前面那种写法', c8.status === 200 && c8.sent[0].model === 'glm-5.4[1m]' && at8('glm-5.4') >= 0 && at8('glm-5.4[1m]') === at8('glm-5.4') + 1 && s8.includes('<option value="MiniMax-M3.1-Flash">New API · MiniMax-M3.1-Flash</option>') && s8.includes('<option value="glm-5.4[1m]">New API · glm-5.4[1m]</option>') && /共 \d+ 个模型、\d+ 种写法可选/.test(leg8) && (leg8.match(/<b>/g) || []).length === new Set(fm8b.map(x => x.model)).size, json(fm8b.map(x => x.as)) + ' ' + models(c8));
  const p8c = JSON.parse((await post(sid(S3), 'MiniMax-M3.1-Flash')).body), c8c = await call(S3), s8c = await html('sessions');
  check('8c 强制成清单里的原文：请求体里写的就是这个原文（不会写成小写），选路按归一名字走 New API，响应头 x-relay-proxy-model 写归一名字；JSON 里 force = { model: 归一名字, as: 原文, at }；下拉框选中的是原文', p8c.ok && p8c.model === 'minimax-m3.1-flash' && p8c.as === 'MiniMax-M3.1-Flash' && c8c.status === 200 && models(c8c) === json(['MiniMax-M3.1-Flash']) && c8c.sent[0].site === 'new-api' && c8c.h.get('x-relay-proxy-model') === 'minimax-m3.1-flash' && json(sessionOf(await state(), S3).force) === json({ model: 'minimax-m3.1-flash', as: 'MiniMax-M3.1-Flash', at: p8c.at }) && s8c.includes('<option value="MiniMax-M3.1-Flash" selected>New API · MiniMax-M3.1-Flash</option>'), p8c.body + ' ' + models(c8c) + ' ' + c8c.h.get('x-relay-proxy-model'));
  const p8d = JSON.parse((await post(sid(S3), 'minimax-m3.1-flash')).body), c8d = await call(S3);
  check('8d POST 里手写归一名字（小写）也认：按清单里这个归一名字的写法发（MiniMax-M3.1-Flash）', p8d.ok && p8d.model === 'minimax-m3.1-flash' && p8d.as === 'MiniMax-M3.1-Flash' && models(c8d) === json(['MiniMax-M3.1-Flash']), p8d.body + ' ' + models(c8d));
  const p8e = JSON.parse((await post(sid(S3), 'glm-5.4[1m]')).body), c8e = await call(S3), c8f = await call(S3, 'glm-5.4[1m]'), c8g = await call(S3, glm);
  check('8e 强制成 glm-5.4[1m]：请求体写 glm-5.4[1m] —— 客户端要的是 Flash 或不带后缀的 glm-5.4 都改写成它（响应头 x-relay-proxy-model 写归一名字 glm-5.4），要的本来就是 glm-5.4[1m] 就不动请求体', p8e.ok && p8e.model === glm && p8e.as === 'glm-5.4[1m]' && models(c8e) === json(['glm-5.4[1m]']) && c8e.h.get('x-relay-proxy-model') === glm && models(c8f) === json(['glm-5.4[1m]']) && c8f.h.get('x-relay-proxy-model') === null && models(c8g) === json(['glm-5.4[1m]']) && c8g.h.get('x-relay-proxy-model') === glm, json([p8e, c8e.h.get('x-relay-proxy-model'), c8f.h.get('x-relay-proxy-model'), c8g.h.get('x-relay-proxy-model')]) + ' ' + models(c8e) + ' ' + models(c8f) + ' ' + models(c8g));
  mode.glm = 'down';
  const c8h = await call(S3);
  mode.glm = 'up';
  const glmTries8 = c8h.sent.filter(h => h.model === 'glm-5.4[1m]').length;
  check('8f 强制成 glm-5.4[1m]、New API 的 glm-5.4 回额度错误（池里两个 key 各试一次）→ 兜底链按归一名字认（glm-5.4 → kimi-k3）：同一个请求改用 kimi-k3 成功', c8h.status === 200 && glmTries8 >= 2 && glmTries8 <= 3 && json(c8h.sent.map(h => h.model).filter(m => m !== 'glm-5.4[1m]')) === json([kimi]) && c8h.sent.every(h => h.site === 'new-api') && c8h.h.get('x-relay-proxy-model') === kimi, models(c8h) + ' ' + c8h.h.get('x-relay-proxy-model'));
  await post(sid(S3), '');
  const G = randomUUID(); await call(G);
  const p8g = JSON.parse((await post(sid(G), 'kimi-k2.6')).body);   // kimi-k2.6 这时只知道归一名字：只作为链的起点出现，key 清单里没有、请求体里也没见过别的写法
  const c8i = await call(null, 'Kimi-K2.6');                        // 后来有客户端用 Kimi-K2.6 这个写法请求了一次
  const j8 = await state(), c8j = await call(G), s8g = await html('sessions');
  check('8g 设置的时候只知道归一名字、后来清单里有了上游的写法 → 强制记录不用重设：JSON 里的 as、下拉框都换成清单里的写法（Kimi-K2.6）', p8g.ok && p8g.model === 'kimi-k2.6' && p8g.as === 'kimi-k2.6' && c8i.status === 200 && json(sessionOf(j8, G).force) === json({ model: 'kimi-k2.6', as: 'Kimi-K2.6', at: p8g.at }) && s8g.includes('<select class="fm on" data-sid="' + sid(G) + '"') && s8g.includes('<option value="Kimi-K2.6" selected>New API · Kimi-K2.6</option>'), p8g.body + ' ' + json(sessionOf(j8, G).force));
  check('8g2 但 kimi-k2.6 的能力（上下文 / 输出上限）没有依据 → 这次跨模型（Flash → kimi-k2.6）不做：回 400、带 x-relay-proxy-reject: unknown，说明里写着去 model_capabilities 补依据；请求没发（2026-12-17：目标能力未知不许跨模型，强制也不例外）', c8j.status === 400 && c8j.h.get('x-relay-proxy-reject') === 'unknown' && c8j.sent.length === 0, c8j.status + ' ' + c8j.h.get('x-relay-proxy-reject') + ' ' + models(c8j));
  await post(sid(G), '');

  console.log('=== 9 落盘、重启、口令、状态文件被改坏 ===');
  await post(sid(S3), flash);                               // S3 强制成 DeepSeek（不在任何一条兜底链上的模型）；S1 仍然是 glm-5.4（在链上）
  const p9 = JSON.parse((await post(sid(S2), 'glm-5.4[1m]')).body);   // S2 强制成 glm-5.4[1m]：这种写法 key 清单里没有、只在请求体里见过（第 8 段）
  await reload({ persist_file: statePath }, async () => !!(await state()).persist);
  const sv = await save();                                // 2026-12-17 起 ?save=1 只认 POST、要带口令
  const file = JSON.parse(fs.readFileSync(statePath, 'utf8')), sS1 = file.sessions.find(s => s[0] === keyOf(S1)), sS3 = file.sessions.find(s => s[0] === keyOf(S3)), sS2 = file.sessions.find(s => s[0] === keyOf(S2));
  check('9a 状态文件里会话多出第四项：强制的写 { model, as, at }、没强制的是 null；另有一项 models = 请求体里见过的模型名原文', sv.status === 200 && p9.ok && !!sS1 && json(sS1[3]) === json({ model: glm, as: glm, at: b3.at }) && !!sS3 && sS3[3]?.as === flash && sS3[3]?.model === flash && !!sS2 && json(sS2[3]) === json({ model: glm, as: 'glm-5.4[1m]', at: p9.at }) && file.sessions.filter(s => s[3]).length === 3 && file.sessions.some(s => s[3] === null) && Array.isArray(file.models) && ['glm-5.4[1m]', 'Kimi-K2.6'].every(m => file.models.includes(m)) && file.models.length <= 200, sv.body.slice(0, 80) + ' ' + json(file.sessions.map(s => s[3])) + ' ' + json(file.models));
  const f16 = JSON.parse(fs.readFileSync(statePath, 'utf8')); delete f16.models; fs.writeFileSync(statePath, json(f16));   // 先按 16f 写的状态文件来（那一版不存见过的写法）
  await restart();
  const j9 = await state(), c9 = await call(S1), c9b = await call(S3, m4), s9 = await html('sessions'), c9m = await call(S2);
  check('9b 重启后读回：S1 还强制在 glm-5.4 上，请求照旧走 New API 的 glm-5.4', sessionOf(j9, S1)?.force?.model === glm && c9.sent[0].model === glm && c9.sent[0].site === 'new-api', models(c9));
  check('9c 强制成 DeepSeek（不在任何一条兜底链上）的 S3 重启后也还在：请求 minimax-m4 照旧改发 OpenCode 的 Flash', sessionOf(j9, S3)?.force?.model === flash && c9b.status === 200 && c9b.sent.length === 1 && c9b.sent[0].site === 'opencode' && c9b.sent[0].model === flash, json(sessionOf(j9, S3)?.force) + ' ' + models(c9b));
  check('9d 强制成 glm-5.4[1m] 的 S2：状态文件是 16f 写的（没存见过的写法），重启后 key 清单里也没有这种写法 → 强制记录里的写法照样算数：JSON 里的 as、下拉框、请求体都还是 glm-5.4[1m]（不会换成 glm-5.4）', sessionOf(j9, S2)?.force?.as === 'glm-5.4[1m]' && s9.includes('<option value="glm-5.4[1m]" selected>New API · glm-5.4[1m]</option>') && models(c9m) === json(['glm-5.4[1m]']) && c9m.sent[0].site === 'new-api', json(sessionOf(j9, S2)?.force) + ' ' + models(c9m));
  check('9e 口令：本机直连不带口令 POST → 401、经入口（Host 不是本机）不带口令 → 401、错口令 → 401、对口令（从哪来都行）→ 200（取消成功）', (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json' }, body: json({ session: sid(S1), model: '' }) })).status === 401 && (await post(sid(S1), '', { ...remote, ...auth('') })).status === 401 && (await post(sid(S1), '', { ...remote, ...auth('wrong') })).status === 401 && (await post(sid(S1), '', { ...remote, ...auth(PW) })).status === 200 && !sessionOf(await state(), S1).force);
  await reload({ persist_file: statePath, recent_page_user: '', recent_page_pass_sha256: '' }, async () => (await raw('GET', '/__relay_proxy_health', { headers: ADMIN })).status === 403);
  check('9e2 配置里去掉口令 = 管理端点整个关闭：health / 页面 / JSON / 写操作一律 403（带不带口令都一样），日志里提示一次；转发不受影响；把口令配回去就恢复', (await raw('GET', '/__relay_proxy_health', { headers: ADMIN })).status === 403 && (await raw('GET', '/__relay_proxy_recent', { headers: ADMIN })).status === 403 && (await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ session: sid(S3), model: '' }) })).status === 403 && (await call(S3)).status === 200 && !/管理端点没有配置口令[\s\S]*管理端点没有配置口令/.test(fs.readFileSync(path.join(root, 'proxy.log'), 'utf8').split('启动').at(-1)));
  await reload({ persist_file: statePath }, async () => (await raw('GET', '/__relay_proxy_health', { headers: ADMIN })).status === 200);
  await call(null, 'glm-5.4[1m]');                          // 这个实例里有客户端直接请求了一次 glm-5.4[1m]（记下这种写法）
  await post(sid(S2), '');                                  // 取消 S2 的强制：现在没有会话强制着这种写法
  await save();
  const f9 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  await restart();
  const s9b = await html('sessions');
  check('9f 见过的写法跟着落盘：存盘 → 重启，下拉框里还有 glm-5.4[1m]（靠状态文件的 models；没有会话强制着它、重启后也没有新的请求）', !sessionOf(await state(), S2).force && f9.models.includes('glm-5.4[1m]') && s9b.includes('<option value="glm-5.4[1m]">New API · glm-5.4[1m]</option>'), json(f9.models));
  const tamper = async model => {                           // 手改状态文件：把 S3 强制成的模型换成 model，然后重启（S3 此刻强制在 DeepSeek 上）
    await save();
    const t = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    t.sessions.find(s => s[0] === keyOf(S3))[3] = { model, at: 1 };
    fs.writeFileSync(statePath, json(t));
    await restart();
  };
  await tamper('no such model');
  check('9g 状态文件被手改坏（模型名不像模型名：里面有空白）→ 读回时丢掉这一项，会话本身和统计还在，请求回到规则', !sessionOf(await state(), S3).force && sessionOf(await state(), S3).calls > 0 && (await call(S3)).sent[0].site === 'opencode', json(sessionOf(await state(), S3)?.force));
  await post(sid(S3), flash); await tamper('no-such-model');
  const j9f = await state(), h9f = await html('sessions'), c9f = await call(S3);
  check('9h 模型已经不在可选范围、但名字规规矩矩 → 照样读回来（刚启动时可选清单本来就不全：池子还没探测完）：下拉框里标「已不在可选范围」；请求按强制的模型发不出去 —— 这个模型的能力没有依据，跨模型回 400（x-relay-proxy-reject: unknown，2026-12-17）；选回「跟随规则」能取消', sessionOf(j9f, S3)?.force?.model === 'no-such-model' && h9f.includes('<option value="no-such-model" selected>New API · no-such-model（已不在可选范围）</option>') && c9f.status === 400 && c9f.h.get('x-relay-proxy-reject') === 'unknown' && c9f.sent.length === 0 && (await post(sid(S3), '')).status === 200 && !sessionOf(await state(), S3).force, json(sessionOf(j9f, S3)?.force) + ' ' + c9f.status + ' ' + models(c9f));

  console.log('=== 10 被强制的会话不被上限淘汰 ===');
  await stop();
  fs.rmSync(path.dirname(statePath), { recursive: true, force: true });
  write('relay-proxy.config.json', { ...config, session_max: 3, recent_page_count: 3 });   // 从干净的状态重来：不带落盘，会话上限 3 个（2026-12-17 起是 session_max；recent_page_count 只管"最近调用"）
  await start();
  const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID(), E = randomUUID();
  for (const s of [A, B, C]) await call(s);
  await post(sid(A), glm);
  await call(D);
  const ids9 = json((await state()).sessions.map(s => s.id));
  check('10a 上限 3 个（session_max）：A 被强制（最久没活动）、进来 D 之后淘汰的是 B（没强制的最久那个），A 还在；"最近调用"只留 3 条不影响会话上限', ids9 === json([sid(D), sid(C), sid(A)]), ids9);
  await post(sid(C), glm); await post(sid(D), glm);
  await call(E);
  const ids9b = json((await state()).sessions.map(s => s.id));
  check('10b 全是强制的：再来一个就淘汰其中最久的（A），不会卡住新会话', ids9b === json([sid(E), sid(D), sid(C)]), ids9b);

  console.log('=== 11 开关 claude_session_force ===');
  await post(sid(E), glm);                                // E 也强制上（glm-5.4）
  await reload({ claude_session_force: false }, async () => (await health()).sessionRouting.force === false);
  const c10 = await call(E), p10 = await post(sid(E), glm), s10 = await html('sessions'), j10 = await state();
  check('11a 关掉：强制的记录留着但不生效（E 的请求回到规则 → OpenCode Flash），POST → 409，下拉框是禁用的', c10.sent[0].site === 'opencode' && p10.status === 409 && /强制模型在配置里关着/.test(p10.body) && s10.includes(`<select class="fm on" data-sid="${sid(E)}" aria-label="强制模型" disabled`) && sessionOf(j10, E).force.model === glm, p10.status + ' ' + p10.body);
  await reload({ claude_session_force: true }, async () => (await health()).sessionRouting.force === true);
  check('11b 重新打开：不用再设一遍，E 的请求又走 glm-5.4', (await call(E)).sent[0].model === glm);

  console.log('=== 12 页面脚本（无头 Edge）：下拉框操作期间不换 pane；选了就 POST 并刷新 ===');
  {
    const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', prof = path.join(root, 'edgeprof'), dbg = http.createServer().listen(0, '127.0.0.1');
    await once(dbg, 'listening'); const dport = dbg.address().port; dbg.close();
    const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=' + dport, '--user-data-dir=' + prof, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    let ws, exceptions = 0;
    try {
      let targets; for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + dport + '/json')).json(); if (targets.some(t => t.type === 'page')) break; } catch { /* 还没起来 */ } await delay(250); }
      ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
      await new Promise(r => ws.addEventListener('open', r));
      let id = 0; const pending = new Map();
      ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') exceptions++; if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
      const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
      const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
      const pick = `select.fm[data-sid="X"]`;
      await send('Page.enable'); await send('Runtime.enable');
      await send('Network.enable'); await send('Network.setExtraHTTPHeaders', { headers: ADMIN });   // 2026-12-17 起页面本身也要口令：这个标签页发的每个请求都带 上
      const U = randomUUID();
      await call(U);
      await send('Page.navigate', { url: relay + '/__relay_proxy_recent?tab=sessions' }); await delay(1500);
      const f11 = await ev(`(function () { var s = document.querySelector('${pick.replace('X', sid(U))}'); if (!s) return 'no-select'; s.focus(); window.__sel = s; return s.value + '|' + document.activeElement.tagName; })()`);
      check('12a 「会话」tab 里新会话那一行的下拉框能获得焦点', f11 === '|SELECT', f11);
      await call(U);                                       // 来一条新记录：数据变了，下一轮刷新本来会换 pane
      await delay(6200);
      check('12b 下拉框正被操作（有焦点）的这几秒里 pane 没被换掉（打开的下拉框不会关）；代理那边其实已经有 2 条记录了', (await ev(`document.querySelector('${pick.replace('X', sid(U))}') === window.__sel`)) === true && sessionOf(await state(), U).calls === 2);
      await ev(`document.activeElement.blur()`);
      await delay(5600);
      check('12c 失焦以后下一轮刷新把 pane 换成新的', (await ev(`document.querySelector('${pick.replace('X', sid(U))}') === window.__sel`)) === false);
      const pick11 = `(function () { var s = document.querySelector('${pick.replace('X', sid(U))}'); if (!s) return 'missing'; s.focus(); s.value = 'glm-5.4'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`;
      check('12d 在下拉框里选 glm-5.4（触发 change）', (await ev(pick11)) === 'ok');
      await delay(1200);
      const g11 = await ev(`(function () { var s = document.querySelector('${pick.replace('X', sid(U))}'); return s ? s.className + '|' + s.value + '|' + s.disabled + '|' + document.getElementById('err').textContent : 'missing'; })()`);
      check('12e 页面 POST 成功后自己刷新，下拉框是"选中 glm-5.4"的样子（高亮），右上角没有报错', g11 === 'fm on|glm-5.4|false|', g11);
      check('12f 代理那边真的强制了：下一条请求走 New API 的 glm-5.4', (await call(U)).sent[0].model === glm);
      const pickFe = `select.fe[data-sid="${sid(U)}"]`;
      const feSet = await ev(`(function () { var s = document.querySelector('${pickFe}'); if (!s) return 'missing'; s.focus(); s.value = 'low'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`);
      await delay(1200);
      const g11fe = await ev(`(function () { var s = document.querySelector('${pickFe}'); return s ? s.className + '|' + s.value + '|' + s.disabled + '|' + document.getElementById('err').textContent : 'missing'; })()`);
      const cFe = await call(U);
      check('12f2 选思考级别 low（模型已是 glm-5.4）：POST 把模型和思考一起带上 → .fe 高亮选中 low，下一条上游请求体带 output_config.effort=low', feSet === 'ok' && g11fe === 'fe on|low|false|' && sessionOf(await state(), U).force.effort === 'low' && cFe.sent[0].effort === 'low' && cFe.h.get('x-relay-proxy-effort') === 'low', g11fe + ' ' + models(cFe));
      await ev(`(function () { var s = document.querySelector('select.fm[data-sid="${sid(U)}"]'); s.focus(); s.value = 'kimi-k3'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await delay(1200);
      const feKeep = await ev(`(function () { var a = document.querySelector('select.fm[data-sid="${sid(U)}"]'), b = document.querySelector('${pickFe}'); return a.value + '|' + b.value; })()`);
      check('12f3 换强制模型为 kimi-k3 时思考级别保持 low 不丢', feKeep === 'kimi-k3|low' && sessionOf(await state(), U).force.effort === 'low', feKeep);
      await ev(`(function () { var s = document.querySelector('${pick.replace('X', sid(U))}'); s.focus(); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await delay(1200);
      const g11b = await ev(`(function () { var s = document.querySelector('${pick.replace('X', sid(U))}'); return s.className + '|' + s.value; })()`);
      const g11c = await ev(`(function () { var s = document.querySelector('${pickFe}'); return s.className + '|' + s.value; })()`);
      check('12g 选回「跟随规则」：取消了（模型和思考两个下拉框都不再高亮、思考也回到跟随）；之后按规则走 = 延续现在答话的模型', g11b === 'fm|' && g11c === 'fe|' && !sessionOf(await state(), U).force && (await call(U)).sent[0].site === 'new-api', g11b + ' / ' + g11c);
      check('12h 整个过程页面脚本没有抛异常', exceptions === 0, 'exceptions=' + exceptions);
    } finally {
      try { ws?.close(); browser.kill(); } catch { /* 已经走了 */ }
      await delay(600);
      try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* 无妨 */ }
    }
  }

  console.log('=== 13 强制思考级别（2026-12-22c）：API 白名单、上游请求体改写、跨模型 thinking 硬校验、落盘读回 ===');
  await resetCool();
  await reload({ claude_session_force: true, retry_waits_ms: [], persist_file: statePath }, async () => !!(await state()).persist && (await health()).sessionRouting.force === true);
  const EF = randomUUID(); await call(EF);
  const pE1 = JSON.parse((await post(sid(EF), glm, {}, 'low')).body), sE1 = await html('sessions'), jE1 = await state();
  check('13a 设模型 + effort=low：200、JSON force 带 effort，「会话」tab 为 14 列（含「优先级」），多一个思考下拉框（.fe 选中 low 高亮、.fm 照旧选中 glm-5.4，两者各 N 个）', pE1.ok && pE1.effort === 'low' && sessionOf(jE1, EF).force.effort === 'low' && (sE1.match(/<th[ >]/g) || []).length === 14 && sE1.includes('>优先级</th>') && sE1.includes(`<select class="fe on" data-sid="${sid(EF)}"`) && sE1.includes('<option value="low" selected>思考 low</option>') && (sE1.match(/<select class="fe(?: on)?" data-sid="/g) || []).length === jE1.sessions.length && (sE1.match(/<select class="fm(?: on)?" data-sid="/g) || []).length === jE1.sessions.length, pE1.ok + ' ' + json(sessionOf(jE1, EF).force));
  const badEff1 = await post(sid(EF), glm, {}, 'turbo'), badEff2 = await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ session: sid(EF), model: glm, effort: 123 }) }), badEff4 = await post(sid(EF), 'no-such-model-xyz', {}, 'low');
  check('13b 非法 effort（turbo / 数字 123）/ 模型不在清单里 → 全 400，原来的强制记录一个字不变', [badEff1, badEff2, badEff4].every(r => r.status === 400) && sessionOf(await state(), EF).force.effort === 'low' && sessionOf(await state(), EF).force.model === glm, [badEff1.status, badEff2.status, badEff4.status].join(','));
  const cancB = JSON.parse((await post(sid(EF), '', {}, 'max')).body);
  check('13b2 model 传空 = 取消强制：哪怕客户端把当前思考值 max 一起发上来，也是整体取消（200、force 清掉、响应不带 effort）', cancB.ok && cancB.model === '' && !('effort' in cancB) && !sessionOf(await state(), EF).force, json(cancB));
  await post(sid(EF), glm, {}, 'low');
  const pE2 = JSON.parse((await post(sid(EF), glm, {}, 'HIGH')).body), pE3 = JSON.parse((await post(sid(EF), glm)).body), fE3 = sessionOf(await state(), EF).force;
  check('13c effort 大小写不敏感（HIGH → high）；POST 不带 effort 字段 = 跟随（清掉 effort，JSON 里不出现空的 effort 键）', pE2.ok && pE2.effort === 'high' && pE3.ok && !('effort' in fE3), json([pE2, fE3]));
  await post(sid(EF), glm, {}, 'max');
  const EF2 = randomUUID();
  const cE1 = await call(EF2, glm, { extra: { thinking: { type: 'disabled' }, output_config: { format: { type: 'json_schema' } } } });   // 先不设强制：同模型原样透传 disabled
  await post(sid(EF2), glm, {}, 'low');
  const cE2 = await call(EF2, glm, { extra: { thinking: { type: 'disabled' }, output_config: { format: { type: 'json_schema' }, effort: 'high' } } });   // 第一次发（本来会走流式快路径）也必须改写
  const cE3 = await call(EF2, glm, { extra: { thinking: { type: 'enabled', budget_tokens: 1024 } } });
  const cE4 = await call(EF2, glm, { count: true });
  check('13d 没强制时 output_config / thinking 原样不动（响应头也不带 x-relay-proxy-effort）', cE1.status === 200 && cE1.sent[0].thinkingType === 'disabled' && cE1.h.get('x-relay-proxy-effort') === null, json([cE1.sent[0].thinkingType]));
  check('13e 强制 effort=low：上游收到 output_config.effort=low（覆盖客户端自己的 high）、thinking 从 disabled 改成 adaptive、output_config.format 保留、anthropic-beta 带 effort、响应头 x-relay-proxy-effort=low', cE2.status === 200 && cE2.sent.length === 1 && cE2.sent[0].effort === 'low' && cE2.sent[0].thinkingType === 'adaptive' && cE2.sent[0].fmt === 'json_schema' && cE2.sent[0].beta.includes('effort-') && cE2.h.get('x-relay-proxy-effort') === 'low', json([cE2.status, cE2.sent[0], cE2.h.get('x-relay-proxy-effort')]));
  check('13f 客户端发 enabled + budget_tokens=1024：强制思考级别时统一改成纯 adaptive + effort（避免 budget 和 effort 抢控制）', cE3.sent[0].thinkingType === 'adaptive' && cE3.sent[0].budgetTokens === null && cE3.sent[0].effort === 'low', json(cE3.sent[0]));
  check('13g count_tokens 不改请求体里的思考字段（只改 /v1/messages）', cE4.status === 200 && cE4.sent[0].effort === '', json(cE4.sent[0]));

  const EF3 = randomUUID();
  await call(EF3, flash);                                  // EF3 先在 Flash / OpenCode 上答过一次
  await post(sid(EF3), glm);                               // 只强制模型 glm-5.4、不强制思考：客户端关了 thinking → 跨模型硬校验照旧拦 400 thinking
  const cX0 = await call(EF3, flash, { msgs: est, extra: { thinking: { type: 'disabled' } } });
  await post(sid(EF3), glm, {}, 'medium');                 // 同样跨模型 + 强制 effort=medium：thinking 要改成 adaptive，不再拿 thinkingOff 拦
  const cX1 = await call(EF3, flash, { msgs: est, extra: { thinking: { type: 'disabled' } } });
  check('13h 对照：跨模型强制 glm-5.4 但思考跟随，客户端 thinking:disabled 仍被「glm-5.4 的 thinking 关不掉」硬校验拦 400（原有保护没削弱）', cX0.status === 400 && cX0.h.get('x-relay-proxy-reject') === 'thinking' && cX0.sent.length === 0, cX0.status + ' ' + cX0.h.get('x-relay-proxy-reject'));
  check('13i 跨模型强制 glm-5.4 + effort=medium：thinking:disabled 不再误拦，实际发往 glm-5.4 的请求已改成 adaptive + medium', cX1.status === 200 && cX1.sent.length === 1 && cX1.sent[0].model === glm && cX1.sent[0].thinkingType === 'adaptive' && cX1.sent[0].effort === 'medium', cX1.status + ' ' + json(cX1.sent));

  await save(); await restart();
  const jE4 = await state(), cE5 = await call(EF2, glm, { extra: { thinking: { type: 'disabled' } } });
  check('13j 存盘 → 重启：强制思考级别（medium / low）跟着 force 一起读回并继续生效', sessionOf(jE4, EF2).force?.effort === 'low' && sessionOf(jE4, EF3).force?.effort === 'medium' && cE5.sent[0].effort === 'low' && cE5.sent[0].thinkingType === 'adaptive', json(sessionOf(jE4, EF2).force));
  await save();
  const tE = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  tE.sessions.find(s => s[0] === keyOf(EF2))[3].effort = 'bogus-effort';
  fs.writeFileSync(statePath, json(tE)); await restart();
  const fEBad = sessionOf(await state(), EF2).force;
  check('13k 状态文件被改坏（effort 写成不认识的值）：读回时只丢掉 effort，强制模型本身保住，思考跟随客户端', fEBad?.model === glm && !('effort' in fEBad), json(fEBad));
  await post(sid(EF), ''); await post(sid(EF2), ''); await post(sid(EF3), '');

  console.log('=== 14 429 并发数限流自动重试（2026-12-22c，kimi "concurrent request limit"）：自动重试不能丢、不切模型兜底、不熔断 key、不记额度 ===');
  const offConc = () => { conc.model = ''; conc.status = 429; conc.times = 0; conc.calls = 0; conc.failAuths = null; conc.stepMs = 0; conc.body = ''; conc.retryAfter = ''; };
  await reload({ retry_waits_ms: [20, 40], max_attempts: 12, key_pick: 'session-sticky' }, async () => (await health()).retry.maxAttempts === 12 && json((await getSettings()).routing.retry_waits_ms) === '[20,40]');
  await resetCool();
  const S429a = randomUUID();
  Object.assign(conc, { model: kimi, times: 1, calls: 0, failAuths: null, stepMs: 0 });
  const hQ0 = await health();
  const cQ1 = await call(S429a, kimi), callsQ1 = conc.calls;
  offConc();
  const hQ1 = await health(), qCallsAfter1 = hQ1.quota.calls, qCallsBefore1 = hQ0.quota.calls;
  check('14a 第一把 key 回 kimi 的 concurrent request limit 429 → 代理不交给客户端、立刻换另一把 key 重试成功（两把 key 各发 1 次，全是 kimi 模型，没切 glm 兜底）', cQ1.status === 200 && callsQ1 === 1 && cQ1.sent.length === 2 && cQ1.sent.every(h => h.model === kimi) && cQ1.sent[0].auth !== cQ1.sent[1].auth, cQ1.status + ' ' + json(cQ1.sent.map(h => [h.model, h.auth])));
  check('14b 429 并发限流不熔断 key（两把 key 仍是 active）、不记进「额度限制」（该模型的额度限制次数没变）、最近记录最终记 200 成功', hQ1.keyPool.keys.filter(k => k.upstream === 'new-api').every(k => k.state === 'active') && qCallsAfter1 === qCallsBefore1 && lastOf(await state(), S429a)?.status === 200, json([hQ1.keyPool.keys.map(k => k.state), qCallsBefore1, qCallsAfter1]));

  // 14c：两把 key 连着都回 429 并发限流，且假时钟不动（concSkip 不自然过期）→ 走退避休眠后仍继续重试，最后 200，不丢
  const S429c = randomUUID();
  Object.assign(conc, { model: kimi, times: 2, calls: 0, failAuths: null, stepMs: 0 });
  const cQ2 = await call(S429c, kimi);
  offConc();
  check('14c 两把 key 连续报 429 并发限流 → 退避后接着重试第 3 次成功（客户端 200，3 次尝试全在 kimi 上，没丢也没切兜底）', cQ2.status === 200 && cQ2.sent.length === 3 && cQ2.sent[0].auth !== cQ2.sent[1].auth && cQ2.sent.every(h => h.model === kimi), cQ2.status + ' ' + json(cQ2.sent.map(h => [h.model, h.auth])));

  // 14d：上游一直 429 并发限流 → 重试次数 max_attempts 用完才交回 429 + Retry-After（绝不切成 glm-5.4）
  await reload({ max_attempts: 5, retry_waits_ms: [20] }, async () => (await health()).retry.maxAttempts === 5);
  const S429d = randomUUID();
  Object.assign(conc, { model: kimi, times: 999, calls: 0, failAuths: null, stepMs: 0, retryAfter: '2' });
  const cQ3 = await call(S429d, kimi);
  offConc();
  check('14d 持续 429 并发限流：严格按 max_attempts（5 次）自动重试、一次都没打去兜底 glm-5.4；次数用完后回 429 原文 + Retry-After（交客户端原生 429 重试，不丢成连接断开 / 403）', cQ3.status === 429 && cQ3.sent.length === 5 && cQ3.sent.every(h => h.model === kimi) && cQ3.h.get('retry-after') === '2' && /concurrent request limit/.test(cQ3.body), cQ3.status + ' sends=' + cQ3.sent.length + ' ra=' + cQ3.h.get('retry-after'));

  // 14f/14g/14h（2026-12-22d）：上游用 HTTP 403 回同一句并发限流（线上 18:40 实见：老 403 分支只睡 WAITS 不换组，75 秒后回 429）
  await reload({ retry_waits_ms: [1000, 2000], max_attempts: 12, key_pick: 'sticky' }, async () => (await health()).retry.maxAttempts === 12 && json((await getSettings()).routing.retry_waits_ms) === '[1000,2000]' && (await health()).keyPool.pick === 'sticky');
  await resetCool();
  // 确认池里两把 key 的中转分组分别读到了 rgA / rgB（启动时探测回来的）
  for (let i = 0; i < 60; i++) { const ks = (await health()).keyPool.keys.filter(k => k.upstream === 'new-api'); if (ks.some(k => k.relayGroup === 'rgA') && ks.some(k => k.relayGroup === 'rgB')) break; await delay(100); }
  const rgsInit = (await health()).keyPool.keys.filter(k => k.upstream === 'new-api').map(k => k.relayGroup).sort().join(',');
  check('14f0 测试池两把 key 的中转分组已从探测读回（rgA / rgB）', rgsInit === 'rgA,rgB', rgsInit);

  // 14f：第一把 403 并发 → 立即跨中转分组换到另一把 key 200；retry_waits_ms 设为 1000ms 以证明根本没睡退避、没切 glm 兜底（即便有 glm 兜底链也不切）
  const S403a = randomUUID();
  Object.assign(conc, { model: kimi, status: 403, times: 1, calls: 0, failAuths: null, stepMs: 0 });
  const t403 = Date.now(), cQ5 = await call(S403a, kimi), ms403 = Date.now() - t403, callsQ5 = conc.calls;
  offConc();
  check('14f 403 并发限流：不等退避立即换另一个中转分组的 key 重试成功（200，两次都打在 kimi，没睡 1000ms 退避、没切 glm 兜底）', cQ5.status === 200 && callsQ5 === 1 && cQ5.sent.length === 2 && cQ5.sent.every(h => h.model === kimi) && cQ5.sent[0].auth !== cQ5.sent[1].auth && ms403 < 900 && cQ5.h.get('x-relay-proxy-model') === null, `status=${cQ5.status} ms=${ms403} ` + json(cQ5.sent.map(h => h.auth)));

  // 14g：两个组都各 403 一次（假时钟不走）→ 跨组没得换后落到原 403 退避（WAITS[0]=1000ms）睡完继续重试，第 3 次 200，绝不把 403 给客户端
  await reload({ key_pick: 'session-sticky', retry_waits_ms: [300] }, async () => (await health()).keyPool.pick === 'session-sticky' && json((await getSettings()).routing.retry_waits_ms) === '[300]');
  await resetCool();
  const S403b = randomUUID();
  Object.assign(conc, { model: kimi, status: 403, times: 2, calls: 0, failAuths: null, stepMs: 0 });
  const cQ6 = await call(S403b, kimi);
  offConc();
  check('14g 403 并发跨组都试过仍限流 → 落回原退避后接着重试成功（200，第 3 次成功，两次限流打在不同 key 上）', cQ6.status === 200 && cQ6.sent.length === 3 && cQ6.sent[0].auth !== cQ6.sent[1].auth && cQ6.sent.every(h => h.model === kimi), cQ6.status + ' ' + models(cQ6));

  // 14h：403 并发一直不放过（max_attempts = 3、小退避）→ 无论重试后成功还是预算耗尽，客户端绝收不到原始 403（要么 200 兜底成功，要么 429 concurrent-limit-exhausted）
  await reload({ max_attempts: 3, retry_waits_ms: [50] }, async () => (await health()).retry.maxAttempts === 3 && json((await getSettings()).routing.retry_waits_ms) === '[50]');
  Object.assign(conc, { model: kimi, status: 403, times: 999, calls: 0, failAuths: null, stepMs: 0 });
  const cQ7 = await call(randomUUID(), kimi, { msgs: est });   // est = 安全点历史（可以跨模型），或者预算耗尽归一成 429
  offConc();
  const okShape = cQ7.status === 200 || (cQ7.status === 429 && (cQ7.h.get('x-relay-proxy') === 'concurrent-limit-exhausted' || cQ7.h.get('x-relay-proxy') === '2026-12-25c'));
  check('14h 持续 403 并发限流：客户端绝不收到原始 403（200 成功兜底 或 429 限流归一），且不泄漏 403 原文到 HTTP 状态', okShape && cQ7.status !== 403, `status=${cQ7.status} x-relay-proxy=${cQ7.h.get('x-relay-proxy')} sends=${cQ7.sent.length}`);

  // 14i/14j（2026-12-24i）：kimi-k3.2-flash 线上 403 "Concurrency limit triggered: ..." 也必须识别为并发限流并走重试 / 归一 429
  const CONC_CY_BODY = JSON.stringify({ error: { type: '<nil>', message: 'Concurrency limit triggered: Potential API key leakage or unauthorized service distribution has been detected. Access is currently restricted. To appeal or resolve this issue, please contact code@***.ai. (request id: 202612241526362892642218268d9d6v7IiT0xr)' } });
  await reload({ retry_waits_ms: [1000, 2000], max_attempts: 12, key_pick: 'sticky' }, async () => (await health()).retry.maxAttempts === 12 && json((await getSettings()).routing.retry_waits_ms) === '[1000,2000]' && (await health()).keyPool.pick === 'sticky');
  await resetCool();
  const S403cyA = randomUUID();
  Object.assign(conc, { model: kimi, status: 403, times: 1, calls: 0, failAuths: null, stepMs: 0, body: CONC_CY_BODY });
  const t403cy = Date.now(), cQ8 = await call(S403cyA, kimi), ms403cy = Date.now() - t403cy, callsQ8 = conc.calls;
  offConc();
  check('14i 403 Concurrency limit triggered：不等退避立即换另一个中转分组的 key 重试成功（200，两次都打在 kimi，没睡 1000ms 退避、没切 glm 兜底）', cQ8.status === 200 && callsQ8 === 1 && cQ8.sent.length === 2 && cQ8.sent.every(h => h.model === kimi) && cQ8.sent[0].auth !== cQ8.sent[1].auth && ms403cy < 900 && cQ8.h.get('x-relay-proxy-model') === null, `status=${cQ8.status} ms=${ms403cy} ` + json(cQ8.sent.map(h => h.auth)));

  await reload({ max_attempts: 3, retry_waits_ms: [50] }, async () => (await health()).retry.maxAttempts === 3 && json((await getSettings()).routing.retry_waits_ms) === '[50]');
  Object.assign(conc, { model: kimi, status: 403, times: 999, calls: 0, failAuths: null, stepMs: 0, body: CONC_CY_BODY });
  const cQ9 = await call(randomUUID(), kimi, { msgs: est });
  offConc();
  const okShapeCy = cQ9.status === 200 || (cQ9.status === 429 && (cQ9.h.get('x-relay-proxy') === 'concurrent-limit-exhausted' || cQ9.h.get('x-relay-proxy') === '2026-12-25c'));
  check('14j 持续 403 Concurrency limit triggered：客户端绝不收到原始 403（200 成功兜底 或 429 限流归一）', okShapeCy && cQ9.status !== 403, `status=${cQ9.status} x-relay-proxy=${cQ9.h.get('x-relay-proxy')} sends=${cQ9.sent.length}`);

  // 14e：对照 —— 普通 429 额度错误（[1308] quota）照旧走 model-quota 换 key / 切兜底 glm-5.4（没被新的并发分支抢走）
  mode.kimi = 'down';
  const cQ4 = await call(randomUUID(), kimi);
  mode.kimi = 'up';
  await resetCool();
  await reload({ max_attempts: 12, retry_waits_ms: [] }, async () => (await health()).retry.maxAttempts === 12);
  check('14e 对照：429 [1308] 额度错误照旧按原规则切兜底 glm-5.4（model-quota 行为没变）', cQ4.status === 200 && cQ4.sent.some(h => h.model === kimi) && cQ4.sent.some(h => h.model === glm), models(cQ4));

  console.log('=== 15 动态并发控制 AIMD + EAF（2026-12-23a）：冷启动雪崩收敛、上探扩并发、外部限流共享退避、sticky 不抖动、max_attempts 不白睡 ===');
  const offCap = () => { cap.model = ''; cap.limit = 0; cap.holdMs = 0; cap.active = 0; cap.peak = 0; cap.rejectAllUntil = 0; };
  await reload({ key_pick: 'sticky', max_attempts: 12, retry_waits_ms: [150, 200, 300] }, async () => (await health()).keyPool.pick === 'sticky' && (await health()).retry.maxAttempts === 12);
  await resetCool();
  const logPath = path.join(root, 'proxy.log'), logOff15a = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
  const h15a = hits.length;
  Object.assign(cap, { model: kimi, limit: 2, holdMs: 250, active: 0, peak: 0, rejectAllUntil: 0 });
  const wave15a = await Promise.all(Array.from({ length: 6 }, () => call(randomUUID(), kimi)));
  const hits15a = hits.length - h15a, peak15a = cap.peak;
  offCap();
  const log15a = fs.existsSync(logPath) ? fs.readFileSync(logPath).subarray(logOff15a).toString('utf8') : '';
  const ad15a = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  check('15a 6 并发打向 cap=2 的 kimi（sticky + 双中转组）：全部 200、动态并发精准收敛到 limit=2、上游峰值=2、无大量 retries、sticky 无“不可用了”刷屏',
    wave15a.every(r => r.status === 200) && ad15a?.limit === 2 && peak15a === 2 && hits15a <= 18 && !log15a.includes('不可用了'),
    `statuses=${wave15a.map(r => r.status).join(',')} limit=${ad15a?.limit} peak=${peak15a} hits=${hits15a} unavailableLog=${log15a.includes('不可用了')}`);

  // 15b：上游扩容 cap 2→4，假时钟前进超过 20s → 自动上探提升并发上限到 ≥ 3 且真并发 ≥ 3
  write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + 25000));
  Object.assign(cap, { model: kimi, limit: 4, holdMs: 250, active: 0, peak: 0, rejectAllUntil: 0 });
  const wave15b = await Promise.all(Array.from({ length: 4 }, () => call(randomUUID(), kimi)));
  const peak15b = cap.peak;
  offCap();
  const ad15b = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  check('15b 上游扩容 cap 2→4 且满 20s：动态并发自动上探到 ≥3 且实际并发峰值 ≥3，全部 200',
    wave15b.every(r => r.status === 200) && (ad15b?.limit || 0) >= 3 && peak15b >= 3,
    `statuses=${wave15b.map(r => r.status).join(',')} limit=${ad15b?.limit} peak=${peak15b} probesOk=${ad15b?.totalProbeOk}`);

  // 15c：模拟外部同事占满通道（前 250ms 全部回 403 并发）→ 共享 pace 门控平滑重试，全部 200 且不疯狂乒乓
  await resetCool();
  const h15c = hits.length;
  Object.assign(cap, { model: kimi, limit: 0, holdMs: 50, active: 0, peak: 0, rejectAllUntil: Date.now() + 250 });
  const wave15c = await Promise.all(Array.from({ length: 3 }, () => call(randomUUID(), kimi)));
  const hits15c = hits.length - h15c;
  offCap();
  check('15c 外部占满通道（前 250ms 全拒 403）：3 并发共享退避后全部 200，无疯狂乒乓风暴',
    wave15c.every(r => r.status === 200) && hits15c <= 18,
    `statuses=${wave15c.map(r => r.status).join(',')} hits=${hits15c}`);

  // 15d：修复 sends === maxAttempts 时仍白睡退避再报 429 的 bug
  await resetCool();
  await reload({ max_attempts: 2, retry_waits_ms: [2000], key_pick: 'sticky' }, async () => (await health()).retry.maxAttempts === 2 && json((await getSettings()).routing.retry_waits_ms) === '[2000]');
  const loopOpen = [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }];
  Object.assign(conc, { model: kimi, status: 403, times: 999, calls: 0, failAuths: null, stepMs: 0 });
  const t15d = Date.now(), c15d = await call(randomUUID(), kimi, { msgs: loopOpen }), ms15d = Date.now() - t15d;
  offConc();
  check('15d 403 并发在 max_attempts=2 耗尽且无可用兜底时立刻返回 429（不再白睡 2000ms）',
    c15d.status === 429 && c15d.sent.length === 2 && ms15d < 1500,
    `status=${c15d.status} sends=${c15d.sent.length} ms=${ms15d}`);

  // 15e：POST ?reset=1 一并清空动态并发限流
  const adBeforeReset = ((await health()).adaptiveConcurrency || []).length;
  await resetCool();
  const adAfterReset = ((await health()).adaptiveConcurrency || []).length;
  check('15e POST ?reset=1 清空动态并发限流状态', adBeforeReset >= 1 && adAfterReset === 0, `before=${adBeforeReset} after=${adAfterReset}`);

  // 15f：adaptive-timeout 返回短 Retry-After (<=5s, 绝非 120s)，且最近记录展示池子 key 与说明
  await resetCool();
  await reload({ adaptive_queue_timeout_s: 1, max_attempts: 12, retry_waits_ms: [150, 200], key_pick: 'sticky' }, async () => (await health()).adaptiveQueueTimeoutS === 1);
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 1400, active: 0, peak: 0, rejectAllUntil: 0 });
  const r15f1 = call(randomUUID(), kimi);
  await delay(60);
  const r15f2 = await call(randomUUID(), kimi);
  const r15fDone = await r15f1;
  offCap();
  const rec15f = (await state()).recent.find(r => r.status === 429 && r.reason === '动态并发排队超时');
  const ra15f = Number(r15f2.h.get('retry-after') || '0');
  check('15f 排队超时（1s）：回 429 + 短 Retry-After（1–5s）+ concurrent-limit-exhausted，且最近记录显示池子 key 而非客户端自带',
    r15fDone.status === 200 && r15f2.status === 429 && ra15f >= 1 && ra15f <= 5 && r15f2.h.get('x-relay-proxy') === 'concurrent-limit-exhausted' && !!rec15f && /^#\d+\(/.test(rec15f.key || '') && /Retry-After/.test(rec15f.err || ''),
    `statuses=${r15fDone.status},${r15f2.status} retryAfter=${ra15f} xrp=${r15f2.h.get('x-relay-proxy')} key=${rec15f?.key} err=${rec15f?.err}`);

  // 15g：会话公平排队 E2E —— 重会话 A 跑完一轮后与空闲会话 B 同时排队，B 先于 A 拿到上游槽位
  await resetCool();
  await reload({ adaptive_queue_timeout_s: 10, max_attempts: 12, retry_waits_ms: [150, 200], key_pick: 'sticky' }, async () => (await health()).adaptiveQueueTimeoutS === 10);
  const sHeavy = randomUUID(), sLight = randomUUID(), sBlock = randomUUID();
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 120, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  // 先并发触发 limit=1 进入动态并发限流态（保持 gate 与 sessionBusy）
  await Promise.all([call(randomUUID(), kimi), call(randomUUID(), kimi)]);
  cap.stepMs = 500;
  await call(sHeavy, kimi); // 限流态内推进假时钟 500ms，真实记录 A 的忙时（penalty = 250ms；保持 < 800ms 让 boostPauseUntil 未过期）
  cap.stepMs = 0; cap.holdMs = 300;
  const h15gStart = hits.length;
  const pBlock = call(sBlock, kimi);
  await delay(40);
  const pA2 = call(sHeavy, kimi);
  await delay(40);
  const pB1 = call(sLight, kimi);
  const [gBlk, gA2, gB1] = await Promise.all([pBlock, pA2, pB1]);
  offCap();
  const order15g = hits.slice(h15gStart).map(h => h.sid).filter(x => x === sHeavy || x === sLight);
  check('15g 会话公平排队 E2E：重会话 A 先排队、轻会话 B 后排队，B 仍先于 A 获得槽位且全部 200',
    gBlk.status === 200 && gA2.status === 200 && gB1.status === 200 && order15g.indexOf(sLight) >= 0 && order15g.indexOf(sLight) < order15g.indexOf(sHeavy),
    `order=${order15g.map(x => x === sHeavy ? 'A' : 'B').join(',')} statuses=${gBlk.status},${gA2.status},${gB1.status}`);

  // 15h：设置接口在 legacy → smooth（23c 稳态）→ adaptive（24a 压榨）间热切换
  const swLeg = await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ concurrent: { mode: 'legacy', queueTimeoutS: 90 } }) });
  const hLeg = await health();
  Object.assign(conc, { model: kimi, status: 403, times: 2, calls: 0, failAuths: null, stepMs: 0 });
  const c15h = await call(randomUUID(), kimi);
  offConc();
  const adLeg = ((await health()).adaptiveConcurrency || []).length;
  const swSm = await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ concurrent: { mode: 'smooth', queueTimeoutS: 90 } }) });
  const hSm = await health();
  Object.assign(conc, { model: kimi, status: 403, times: 2, calls: 0, failAuths: null, stepMs: 0 });
  const c15hs = await call(randomUUID(), kimi);
  offConc();
  const adSm = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  const swAd = await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ concurrent: { mode: 'adaptive', queueTimeoutS: 90, boost: 2 } }) });
  const hAd = await health();
  const swB3 = await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ concurrent: { boost: 3 } }) });
  const hB3 = await health();
  await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...ADMIN }, body: json({ concurrent: { boost: 2 } }) });
  check('15h 设置热切换 legacy → smooth(23c) → adaptive(24a)：legacy 清空动态并发并走 22e 退避；smooth 启用 15s/boost=0 公平排队；adaptive 恢复 boost=2 且支持热改 boost=3',
    swLeg.status === 200 && hLeg.concurrentMode === 'legacy' && (hLeg.adaptiveConcurrency || []).length === 0 && c15h.status === 200 && c15h.sent.length === 3 && adLeg === 0
    && swSm.status === 200 && hSm.concurrentMode === 'smooth' && c15hs.status === 200 && adSm?.probeIntervalS === 15 && adSm?.boost === 0
    && swAd.status === 200 && hAd.concurrentMode === 'adaptive' && hAd.adaptiveConcurrencyBoost === 2
    && swB3.status === 200 && hB3.adaptiveConcurrencyBoost === 3,
    `leg=${swLeg.status}/${hLeg.concurrentMode}/${c15h.status}/${c15h.sent.length}/ad=${adLeg} sm=${swSm.status}/${hSm.concurrentMode}/${c15hs.status}/iv=${adSm?.probeIntervalS}/b=${adSm?.boost} ad=${swAd.status}/${hAd.concurrentMode}/b=${hAd.adaptiveConcurrencyBoost}/b3=${hB3.adaptiveConcurrencyBoost}`);

  // 15i：24a 压榨并发 E2E —— detected=1 后上游扩到 cap=3，只前进 2s（远小于 15s/8s 定时上探），凭超发槽立即放行 3 路 200 并把基准拉升到 >=2
  await resetCool();
  await reload({ adaptive_queue_timeout_s: 10, adaptive_concurrency_boost: 2, max_attempts: 12, retry_waits_ms: [150, 200], key_pick: 'sticky' }, async () => (await health()).adaptiveConcurrencyBoost === 2 && (await health()).concurrentMode === 'adaptive');
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 200, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  await Promise.all([call(randomUUID(), kimi), call(randomUUID(), kimi)]);
  const ad15i0 = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + 2000));
  Object.assign(cap, { model: kimi, limit: 3, holdMs: 250, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  const wave15i = await Promise.all([call(randomUUID(), kimi), call(randomUUID(), kimi), call(randomUUID(), kimi)]);
  const peak15i = cap.peak;
  offCap();
  const ad15i1 = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  check('15i 压榨并发 E2E：基准=1 后上游扩到 cap=3，仅过 2s（远小于 8s/15s）凭超发槽全部 200、峰值≥2 且基准自动拉升≥2',
    ad15i0?.limit === 1 && wave15i.every(r => r.status === 200) && peak15i >= 2 && (ad15i1?.limit || 0) >= 2,
    `initLimit=${ad15i0?.limit} statuses=${wave15i.map(r => r.status).join(',')} peak=${peak15i} finalLimit=${ad15i1?.limit}`);

  // 15j：24b 惰性 nextCandidate() —— 预算与次数充足时 403 并发重试不提前校验兜底模型（不刷“跨模型校验没有通过”日志）
  await resetCool();
  await reload({ adaptive_queue_timeout_s: 10, adaptive_concurrency_boost: 2, max_attempts: 12, retry_waits_ms: [150, 200], key_pick: 'sticky' }, async () => (await health()).retry.maxAttempts === 12 && (await health()).concurrentMode === 'adaptive');
  const logOff15j = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
  Object.assign(conc, { model: kimi, status: 403, times: 2, calls: 0, failAuths: null, stepMs: 0 });
  const c15j = await call(randomUUID(), kimi, { msgs: loopOpen });
  offConc();
  const log15j = fs.existsSync(logPath) ? fs.readFileSync(logPath).subarray(logOff15j).toString('utf8') : '';
  check('15j 惰性 nextCandidate()：预算与次数充足时 2 次 403 并发重试后成功 200，且日志不含“跨模型校验没有通过”刷屏',
    c15j.status === 200 && c15j.sent.length === 3 && !log15j.includes('跨模型校验没有通过'),
    `status=${c15j.status} sends=${c15j.sent.length} crossLog=${log15j.includes('跨模型校验没有通过')}`);

  // 15k：24c primary_models —— 热加载配置后 forceModels 里 new-api 只列配置的 4 个模型，opencode 不受影响，直连其他模型照常透传
  await reload({ primary_models: ['kimi-k3.2-flash', glm, 'MiniMax-M3.1-Flash', 'glm-5.3-flash'] }, async () => {
    const na = ((await state()).forceModels || []).filter(m => m.via === 'new-api').map(m => m.model).sort();
    return na.join(',') === 'glm-5.3-flash,glm-5.4,kimi-k3.2-flash,minimax-m3.1-flash';
  });
  const fm15k = (await state()).forceModels || [];
  const na15k = fm15k.filter(m => m.via === 'new-api').map(m => m.model).sort();
  const oc15k = fm15k.filter(m => m.via === 'opencode').map(m => m.model);
  const pass15k = await call(randomUUID(), kimi);
  await reload({ primary_models: [] }, async () => ((await state()).forceModels || []).some(m => m.model === kimi));
  check('15k primary_models 精简清单：new-api 只列配置的 4 个模型（不含 kimi-k3/kimi-k2.6/minimax-m4），opencode 保留，直连其他模型照常 200 透传',
    na15k.join(',') === 'glm-5.3-flash,glm-5.4,kimi-k3.2-flash,minimax-m3.1-flash' && oc15k.includes(flash) && pass15k.status === 200,
    `newApi=${na15k.join(',')} opencode=${oc15k.join(',')} directStatus=${pass15k.status}`);

  // 15l：24d 会话优先级 + Claude CLI Session ID 展示（data-copy 全量 UUID，前 8 位展示；POST ?priority=1 校验与排队插队）
  const prioPost = (session, priority, headers = {}) => raw('POST', '/__relay_proxy_recent?priority=1', { headers: { 'content-type': 'application/json', ...ADMIN, ...headers }, body: json({ session, priority }) });
  const P_NORM = randomUUID(), P_HIGH = randomUUID(), P_HOLD = randomUUID();
  await call(P_NORM, kimi); await call(P_HIGH, kimi); await call(P_HOLD, kimi);
  const pBadAuth = await raw('POST', '/__relay_proxy_recent?priority=1', { headers: { 'content-type': 'application/json' }, body: json({ session: sid(P_HIGH), priority: 1 }) });
  const pBadType = await raw('POST', '/__relay_proxy_recent?priority=1', { headers: { 'content-type': 'text/plain', ...ADMIN }, body: '{}' });
  const pBadId = await prioPost('zzz', 1);
  const pBadVal = await prioPost(sid(P_HIGH), 2);
  const pNotFound = await prioPost('abcdef012345', 1);
  await reload({ claude_session_force: false }, async () => (await health()).sessionRouting.force === false);
  const pSetHi = await prioPost(sid(P_HIGH), 1);
  await reload({ claude_session_force: true }, async () => (await health()).sessionRouting.force === true);
  // 用 cap=1 + boost=0 验证优先级插队：先让 P_HOLD 占住唯一槽，再 P_NORM 入队，再 P_HIGH 入队
  await resetCool();
  await reload({ concurrent_limit_mode: 'smooth', adaptive_concurrency_boost: 0, adaptive_queue_timeout_s: 10, max_attempts: 12, retry_waits_ms: [100] }, async () => (await health()).concurrentMode === 'smooth');
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 250, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  await Promise.all([call(P_HOLD, kimi), call(P_NORM, kimi)]); // 触发限流收敛到 limit=1
  const finishOrder = [];
  const pH = call(P_HOLD, kimi).then(r => { finishOrder.push('hold'); return r; });
  await delay(30);
  const pN = call(P_NORM, kimi).then(r => { finishOrder.push('norm'); return r; });
  await delay(30);
  const pHi = call(P_HIGH, kimi).then(r => { finishOrder.push('high'); return r; });
  await Promise.all([pH, pN, pHi]);
  offCap();
  const j15l = await state(), s15l = await html('sessions'), r15l = await html('recent');
  const pReset = await prioPost(sid(P_HIGH), 0);
  const s15lAfter = await html('sessions');
  const hiUid = P_HIGH.toLowerCase();
  check('15l 会话优先级 & Claude CLI Session ID：校验(401/415/400/400/404)、force关闭仍可设(200)、cap=1 时优先会话插队先于普通会话、cliId 全量存盘并渲染 8 位+data-copy、归零恢复普通高亮',
    pBadAuth.status === 401 && pBadType.status === 415 && pBadId.status === 400 && pBadVal.status === 400 && pNotFound.status === 404 &&
    pSetHi.status === 200 && pReset.status === 200 &&
    finishOrder.indexOf('high') >= 0 && finishOrder.indexOf('norm') >= 0 && finishOrder.indexOf('high') < finishOrder.indexOf('norm') &&
    sessionOf(j15l, P_HIGH)?.cliId === hiUid && sessionOf(j15l, P_HIGH)?.priority === 1 &&
    lastOf(j15l, P_HIGH)?.cliId === hiUid &&
    s15l.includes(`<code class="sid" data-copy="${hiUid}"`) && s15l.includes(`>${hiUid.slice(0, 8)}</code>`) &&
    s15l.includes(`<select class="sp hi" data-sid="${sid(P_HIGH)}"`) &&
    r15l.includes(`<code class="sid" data-copy="${hiUid}"`) && r15l.includes('<span class="spb hi"') &&
    s15lAfter.includes(`<select class="sp" data-sid="${sid(P_HIGH)}"`),
    `codes=${[pBadAuth, pBadType, pBadId, pBadVal, pNotFound, pSetHi, pReset].map(r => r.status).join(',')} order=${finishOrder.join('->')} cliId=${sessionOf(j15l, P_HIGH)?.cliId}`);

  console.log('=== 16 2026-12-24e：强制模型兜底开关（默认允许，关则直接报错）+ 动态并发触顶溢出兜底（新/冷会话走兜底，热会话留原模型，策略 A 空闲回切） ===');
  const FB_S1 = randomUUID(), FB_S2 = randomUUID();
  await call(FB_S1, kimi); await call(FB_S2, kimi);
  const badFb = await post(sid(FB_S1), kimi, {}, null, 'nope');
  const fDef = JSON.parse((await post(sid(FB_S1), kimi)).body);
  const fOff = JSON.parse((await post(sid(FB_S1), kimi, {}, null, false)).body);
  const fOn = JSON.parse((await post(sid(FB_S2), kimi, {}, null, true)).body);
  const j16a = await state(), s16a = await html('sessions');
  check('16a POST ?force=1 fallback 校验与默认：非法→400；省略/true 默认允许（JSON 不写 fallback 键）；false 落入 force.fallback=false；会话 tab 仍 14 列且含 .ff 下拉',
    badFb.status === 400 && fDef.ok && !('fallback' in fDef) && fOff.ok && fOff.fallback === false && fOn.ok && !('fallback' in fOn)
    && sessionOf(j16a, FB_S1).force.fallback === false && !('fallback' in sessionOf(j16a, FB_S2).force)
    && (s16a.match(/<th[ >]/g) || []).length === 14
    && s16a.includes(`<select class="ff off" data-sid="${sid(FB_S1)}"`) && s16a.includes('<option value="0" selected>不兜底</option>'),
    json([badFb.status, fDef, fOff, sessionOf(j16a, FB_S1).force, sessionOf(j16a, FB_S2).force]));
  // 持久化 + 损坏修复
  await reload({ persist_file: statePath }, async () => (await health()).persist?.file === path.resolve(statePath));
  await save(); await restart();
  const f16r = sessionOf(await state(), FB_S1)?.force;
  await save();
  const t16 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  t16.sessions.find(s => s[0] === keyOf(FB_S1))[3].fallback = 'bad';
  fs.writeFileSync(statePath, json(t16)); await restart();
  const f16bad = sessionOf(await state(), FB_S1)?.force;
  check('16b fallback=false 持久化读回保留；状态文件被改坏时仅丢掉非法 fallback 恢复默认允许',
    f16r?.fallback === false && f16bad?.model === kimi && !('fallback' in f16bad), json([f16r, f16bad]));
  await post(sid(FB_S1), kimi, {}, null, false);
  // 额度耗尽时：fallback=false 直接报错不切 glm；fallback=true 切 glm
  await resetCool();
  mode.kimi = 'down';
  const c16qOff = await call(FB_S1, kimi, { msgs: est });
  await resetCool();
  const c16qOn = await call(FB_S2, kimi, { msgs: est });
  mode.kimi = 'up';
  await resetCool();
  check('16c 额度耗尽：强制且不兜底(FB_S1)直接报 429 且一次不打 glm-5.4；强制且允许兜底(FB_S2)切 glm-5.4 成功 200',
    c16qOff.status === 429 && c16qOff.sent.every(h => h.model === kimi) && !c16qOff.sent.some(h => h.model === glm)
    && c16qOn.status === 200 && c16qOn.sent.some(h => h.model === glm),
    `off=${c16qOff.status}/${models(c16qOff)} on=${c16qOn.status}/${models(c16qOn)}`);
  await post(sid(FB_S1), ''); await post(sid(FB_S2), '');

  // 16d-16g 并发触顶溢出兜底 E2E（开启 concurrent_overflow_fallback=true, idle=5m, smooth 模式 cap=1 确定性验证）
  await reload({ concurrent_limit_mode: 'smooth', adaptive_concurrency_boost: 0, concurrent_overflow_fallback: true, concurrent_overflow_idle_minutes: 5, adaptive_queue_timeout_s: 10, max_attempts: 12, retry_waits_ms: [80], key_pick: 'sticky' },
    async () => (await health()).concurrentOverflowFallback === true && (await health()).concurrentOverflowIdleMinutes === 5 && (await health()).concurrentMode === 'smooth');
  await resetCool();
  setTime('20:00');
  const S_hot = randomUUID(), S_hot2 = randomUUID(), S_cold = randomUUID(), S_coldMid = randomUUID(), S_new = randomUUID(), S_fNo = randomUUID(), S_fYes = randomUUID(), S_hi = randomUUID();
  await call(S_hot, kimi); await call(S_hot2, kimi); await call(S_cold, kimi); await call(S_coldMid, kimi); await call(S_fNo, kimi); await call(S_fYes, kimi); await call(S_hi, kimi);
  await post(sid(S_fNo), kimi, {}, null, false);
  await post(sid(S_fYes), kimi, {}, null, true);
  await postPrio(sid(S_hi), 1);
  // 推进时钟 6 分钟：S_cold / S_coldMid / S_fNo / S_fYes / S_hi 都超过 5m；再让 S_hot / S_hot2 刚完成变为热会话（idle < 5m）
  write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + 6 * 60e3));
  await call(S_hot, kimi); await call(S_hot2, kimi);
  // 触发 cap=1 限流态（S_hot 已有绑定且热，不会在触发阶段溢出到 glm-5.4）
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 120, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  await Promise.all([call(S_hot, kimi), call(S_hot, kimi)]);
  // 占住唯一 kimi 槽（hold 650ms）
  const h16Start = hits.length;
  cap.holdMs = 650;
  const pHold16 = call(S_hot, kimi);
  await delay(40);
  const [cNew, cCold, cMid, cFNo, cFYes, cHi, cHot2] = await Promise.all([
    call(S_new, kimi, { msgs: fresh }),
    call(S_cold, kimi, { msgs: est }),
    call(S_coldMid, kimi, { msgs: loopOpen }),
    call(S_fNo, kimi, { msgs: est }),
    call(S_fYes, kimi, { msgs: est }),
    call(S_hi, kimi, { msgs: est }),
    call(S_hot2, kimi, { msgs: est }),
  ]);
  await pHold16;
  offCap();
  const hitsOf16 = id => hits.slice(h16Start).filter(h => h.sid === id);
  check('16d 并发触顶溢出：新对话(S_new)与冷安全点普通对话(S_cold)直走 glm-5.4；强制(哪怕已冷>=5m)/高优(S_hi)/热会话(S_hot2)/冷 midLoop 全部留 kimi',
    cNew.status === 200 && cNew.h.get('x-relay-proxy-model') === glm
    && cCold.status === 200 && cCold.h.get('x-relay-proxy-model') === glm
    && cFYes.status === 200 && hitsOf16(S_fYes).length > 0 && hitsOf16(S_fYes).every(h => h.model === kimi)
    && cFNo.status === 200 && hitsOf16(S_fNo).length > 0 && hitsOf16(S_fNo).every(h => h.model === kimi)
    && cHi.status === 200 && hitsOf16(S_hi).length > 0 && hitsOf16(S_hi).every(h => h.model === kimi)
    && cHot2.status === 200 && hitsOf16(S_hot2).length > 0 && hitsOf16(S_hot2).every(h => h.model === kimi)
    && cMid.status === 200 && hitsOf16(S_coldMid).length > 0 && hitsOf16(S_coldMid).every(h => h.model === kimi),
    json({ new: [cNew.status, cNew.h.get('x-relay-proxy-model')], cold: [cCold.status, cCold.h.get('x-relay-proxy-model')], fYes: [cFYes.status, hitsOf16(S_fYes).map(h => h.model)], fNo: [cFNo.status, hitsOf16(S_fNo).map(h => h.model)], hi: [cHi.status, hitsOf16(S_hi).map(h => h.model)], hot2: [cHot2.status, hitsOf16(S_hot2).map(h => h.model)], mid: [cMid.status, hitsOf16(S_coldMid).map(h => h.model)] }));
  const ad16 = ((await health()).adaptiveConcurrency || []).find(a => a.model === kimi);
  check('16f 溢出不熔断原模型且计数入 snapshot().totalOverflow',
    (ad16?.totalOverflow || 0) >= 2 && (await health()).keyPool.keys.filter(k => k.upstream === 'new-api').every(k => k.state === 'active'),
    `overflow=${ad16?.totalOverflow}`);
  // 16g 策略 A：S_new 溢出到 glm-5.4 后，10s 内再发仍稳在 glm-5.4；推进 6m 且 kimi 未触顶（idleReset 过后）再发安全点切回 kimi
  write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + 10e3));
  const cStay16 = await call(S_new, kimi, { msgs: est });
  write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + 6 * 60e3));
  const cBack16 = await call(S_new, kimi, { msgs: est });
  check('16g 策略 A 回切：S_new 溢出后 10s 仍稳在 glm-5.4（护缓存）；空闲满 5m 且 kimi 未触顶时在安全点切回 kimi',
    cStay16.status === 200 && cStay16.sent.every(h => h.model === glm)
    && cBack16.status === 200 && cBack16.sent.every(h => h.model === kimi),
    `stay=${models(cStay16)} back=${models(cBack16)}`);
  await post(sid(S_fNo), ''); await post(sid(S_fYes), ''); await postPrio(sid(S_hi), 0);

  // 16h 排队优先级：优先+强制(2) > 普通+强制(1) > 普通未强制(0)
  const S_norm = randomUUID(), S_fP0 = randomUUID(), S_fP1 = randomUUID();
  await call(S_norm, kimi); await call(S_fP0, kimi); await call(S_fP1, kimi);
  await post(sid(S_fP0), kimi);
  await post(sid(S_fP1), kimi); await postPrio(sid(S_fP1), 1);
  await resetCool();
  Object.assign(cap, { model: kimi, limit: 1, holdMs: 120, stepMs: 0, active: 0, peak: 0, rejectAllUntil: 0 });
  await Promise.all([call(S_hot, kimi), call(S_hot, kimi)]);
  const h16hStart = hits.length;
  cap.holdMs = 350;
  const pHold16h = call(S_hot, kimi);
  await delay(40);
  cap.holdMs = 150;
  const pNorm = call(S_norm, kimi, { msgs: est });
  await delay(25);
  const pFP0 = call(S_fP0, kimi, { msgs: est });
  await delay(25);
  const pFP1 = call(S_fP1, kimi, { msgs: est });
  await Promise.all([pHold16h, pNorm, pFP0, pFP1]);
  offCap();
  const order16h = [];
  for (const h of hits.slice(h16hStart)) {
    if (h.model === kimi && h.sid !== S_hot && !order16h.includes(h.sid)) order16h.push(h.sid);
  }
  check('16h 排队提权：优先+强制(S_fP1=2) > 普通+强制(S_fP0=1) > 普通未强制(S_norm=0)',
    json(order16h) === json([S_fP1, S_fP0, S_norm]),
    json(order16h.map(x => x === S_fP1 ? 'fP1' : x === S_fP0 ? 'fP0' : 'norm')));
  await post(sid(S_fP0), ''); await post(sid(S_fP1), ''); await postPrio(sid(S_fP1), 0);

  // 16i immediate 校验、UI .fi、持久化损坏修复、工具循环中立即切换 E2E
  const S_imm = randomUUID();
  await call(S_imm, glm, { msgs: est });
  const badImm = await post(sid(S_imm), kimi, {}, null, true, 'yes');
  const immOff = JSON.parse((await post(sid(S_imm), kimi, {}, null, true, false)).body);
  const cDefMid = await call(S_imm, glm, { msgs: loopOpen });
  const immOn = JSON.parse((await post(sid(S_imm), kimi, {}, null, true, true)).body);
  const j16i = await state(), s16i = await html('sessions');
  const cImmMid = await call(S_imm, glm, { msgs: loopOpen });
  await reload({ persist_file: statePath }, async () => (await health()).persist?.file === path.resolve(statePath));
  await save(); await restart();
  const f16ir = sessionOf(await state(), S_imm)?.force;
  await save();
  const t16i = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  t16i.sessions.find(s => s[0] === keyOf(S_imm))[3].immediate = 'bad';
  fs.writeFileSync(statePath, json(t16i)); await restart();
  const f16ibad = sessionOf(await state(), S_imm)?.force;
  check('16i immediate 校验/UI(.fi)/持久化/工具循环立即切换：非法→400；安全点切留在 glm；立即切下一条直接命中 kimi 并可落盘恢复',
    badImm.status === 400 && immOff.ok && !('immediate' in immOff) && immOn.ok && immOn.immediate === true
    && sessionOf(j16i, S_imm).force.immediate === true && (s16i.match(/<th[ >]/g) || []).length === 14
    && s16i.includes(`<select class="fi on" data-sid="${sid(S_imm)}"`) && s16i.includes('<option value="1" selected>立即切</option>')
    && cDefMid.status === 200 && cDefMid.sent.every(h => h.model === glm)
    && cImmMid.status === 200 && cImmMid.h.get('x-relay-proxy-model') === kimi && cImmMid.sent.every(h => h.model === kimi)
    && f16ir?.immediate === true && f16ibad?.model === kimi && !('immediate' in f16ibad),
    json({ bad: badImm.status, def: models(cDefMid), imm: models(cImmMid), r: f16ir, corrupt: f16ibad }));
  await post(sid(S_imm), '');

  await reload({ concurrent_overflow_fallback: false, concurrent_overflow_idle_minutes: 5 }, async () => (await health()).concurrentOverflowFallback === false);

  console.log('=== 17 2026-12-25c：5 档思考级别（含 xhigh）、按模型限制、兜底映射与会话页下拉联动 ===');
  await resetCool();
  const E17 = randomUUID();
  const c17u = await call(E17, glm, { msgs: est, extra: { output_config: { effort: 'xhigh' } } });
  const j17u = await state();
  check('17a 未强制客户端直发 xhigh（cloudcli ultracode）：原样透传、recent 与 sessions 均记 xhigh（无 effortForced）',
    c17u.status === 200 && c17u.sent[0].effort === 'xhigh' && c17u.h.get('x-relay-proxy-effort') === null
    && lastOf(j17u, E17)?.effort === 'xhigh' && !('effortForced' in (lastOf(j17u, E17) || {}))
    && sessionOf(j17u, E17)?.effort === 'xhigh',
    json({ sent: c17u.sent[0], rec: lastOf(j17u, E17), ses: sessionOf(j17u, E17)?.effort }));

  const p17x = JSON.parse((await post(sid(E17), glm, {}, 'XHIGH')).body);
  const c17f = await call(E17, glm, { msgs: est, extra: { thinking: { type: 'disabled' }, output_config: { effort: 'low' } } });
  await reload({ persist_file: statePath }, async () => (await health()).persist?.file === path.resolve(statePath));
  await save(); await restart();
  const f17r = sessionOf(await state(), E17)?.force;
  check('17b POST ?force=1 强制 XHIGH→xhigh：发送 xhigh + adaptive + x-relay-proxy-effort=xhigh，且落盘重启保留',
    p17x.ok && p17x.effort === 'xhigh' && c17f.status === 200 && c17f.sent[0].effort === 'xhigh'
    && c17f.sent[0].thinkingType === 'adaptive' && c17f.h.get('x-relay-proxy-effort') === 'xhigh'
    && f17r?.effort === 'xhigh',
    json({ p17x, sent: c17f.sent[0], hdr: c17f.h.get('x-relay-proxy-effort'), restored: f17r }));

  // 通过 model_capabilities 模拟 deepseek-v4.1-flash / kimi-k3 为 3 档，glm-5.4 兜底 5 档
  const capPatch = {
    'deepseek-v4.1-flash@opencode': { efforts: ['low', 'high', 'max'] },
    'kimi-k3@new-api': { efforts: ['low', 'high', 'max'] },
  };
  await reload({ model_capabilities: capPatch, persist_file: statePath }, async () => {
    const fms = (await state()).forceModels || [];
    const ds = fms.find(m => m.model === flash), kk = fms.find(m => m.model === kimi), gg = fms.find(m => m.model === glm);
    return json(ds?.efforts) === '["low","high","max"]' && json(kk?.efforts) === '["low","high","max"]' && json(gg?.efforts) === '["low","medium","high","xhigh","max"]';
  });
  await post(sid(E17), flash, {}, 'high');
  const b17x = await post(sid(E17), flash, {}, 'xhigh');
  const b17m = await post(sid(E17), flash, {}, 'medium');
  const s17Html = await html('sessions');
  const row17 = (s17Html.match(/<tr class="sr[ "][\s\S]*?<\/tr>/g) || []).find(r => r.includes(`data-sid="${sid(E17)}"`)) || '';
  const feOpts17 = [...row17.matchAll(/<select class="fe[\s\S]*?<\/select>/g)].map(m => [...m[0].matchAll(/<option value="([^"]*)"/g)].map(o => o[1]))[0] || [];
  check('17c model_capabilities 按模型限制：deepseek 3 档拒 xhigh/medium（400 不改原 high），glm-5.4 兜底 5 档；会话 tab 渲染 data-efmap 且该行 .fe 仅 3 档',
    b17x.status === 400 && b17m.status === 400 && sessionOf(await state(), E17)?.force?.effort === 'high'
    && s17Html.includes('data-efmap=') && json(feOpts17) === '["","low","high","max"]',
    json({ b17x: b17x.status, b17m: b17m.status, force: sessionOf(await state(), E17)?.force, feOpts17 }));

  // 强制 glm-5.4 + xhigh，glm 触发 1308 额度兜底切 kimi-k3（3 档）→ 实际发送映射为 max
  await post(sid(E17), glm, {}, 'xhigh');
  await resetCool();
  mode.glm = 'down';
  const c17fb = await call(E17, glm, { msgs: est });
  mode.glm = 'up';
  await resetCool();
  const kimiHit17 = c17fb.sent.find(h => h.model === kimi);
  check('17d 强制 glm-5.4 + xhigh 兜底切 kimi-k3（3 档）：上游 kimi-k3 收到映射后的 max 且 x-relay-proxy-effort=max',
    c17fb.status === 200 && !!kimiHit17 && kimiHit17.effort === 'max' && c17fb.h.get('x-relay-proxy-effort') === 'max'
    && lastOf(await state(), E17)?.effort === 'max' && lastOf(await state(), E17)?.effortForced === true,
    json({ sent: c17fb.sent.map(h => [h.model, h.effort]), hdr: c17fb.h.get('x-relay-proxy-effort'), rec: lastOf(await state(), E17) }));

  // 无头 Edge 联动：glm-5.4 + xhigh → 切 deepseek-v4.1-flash 自动缩为 3 档并映射 max；glm-5.4 + medium → 切 deepseek 映射 high；切回 glm-5.4 恢复 5 档保留 high
  {
    const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', prof = path.join(root, 'edgeprof17'), dbg = http.createServer().listen(0, '127.0.0.1');
    await once(dbg, 'listening'); const dport = dbg.address().port; dbg.close();
    const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=' + dport, '--user-data-dir=' + prof, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    let ws, exceptions = 0;
    try {
      let targets; for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + dport + '/json')).json(); if (targets.some(t => t.type === 'page')) break; } catch { /* 还没起来 */ } await delay(250); }
      ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
      await new Promise(r => ws.addEventListener('open', r));
      let id = 0; const pending = new Map();
      ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') exceptions++; if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
      const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
      const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
      await send('Page.enable'); await send('Runtime.enable');
      await send('Network.enable'); await send('Network.setExtraHTTPHeaders', { headers: ADMIN });
      await send('Page.navigate', { url: relay + '/__relay_proxy_recent?tab=sessions' }); await delay(1500);
      const readSel = () => ev(`(function(){ var fm=document.querySelector('select.fm[data-sid="${sid(E17)}"]'), fe=document.querySelector('select.fe[data-sid="${sid(E17)}"]'); return { fm: fm.value, fe: fe.value, opts: Array.from(fe.options).map(function(o){ return o.value; }), err: document.getElementById('err').textContent }; })()`);
      const st0 = await readSel();
      await ev(`(function(){ var s=document.querySelector('select.fm[data-sid="${sid(E17)}"]'); s.focus(); s.value='${flash}'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
      await delay(1200);
      const st1 = await readSel();
      const force1 = sessionOf(await state(), E17)?.force;
      await post(sid(E17), glm, {}, 'medium');
      await ev(`location.reload()`); await delay(1500);
      await ev(`(function(){ var s=document.querySelector('select.fm[data-sid="${sid(E17)}"]'); s.focus(); s.value='${flash}'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
      await delay(1200);
      const st2 = await readSel();
      await ev(`(function(){ var s=document.querySelector('select.fm[data-sid="${sid(E17)}"]'); s.focus(); s.value='${glm}'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
      await delay(1200);
      const st3 = await readSel();
      check('17e 浏览器联动：glm+xhigh→deepseek 缩 3 档映射 max 并持久化；glm+medium→deepseek 映射 high；切回 glm 恢复 5 档保留 high（0 JS 异常）',
        exceptions === 0 && st0.fm === glm && st0.fe === 'xhigh' && json(st0.opts) === '["","low","medium","high","xhigh","max"]'
        && st1.fm === flash && st1.fe === 'max' && json(st1.opts) === '["","low","high","max"]' && force1?.effort === 'max' && !st1.err
        && st2.fm === flash && st2.fe === 'high' && json(st2.opts) === '["","low","high","max"]' && !st2.err
        && st3.fm === glm && st3.fe === 'high' && json(st3.opts) === '["","low","medium","high","xhigh","max"]' && !st3.err,
        json({ exceptions, st0, st1, force1, st2, st3 }));
    } finally {
      try { ws?.close(); browser.kill(); } catch { /* 已经走了 */ }
      await delay(600);
      try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* 无妨 */ }
    }
  }
  await post(sid(E17), '');
  await reload({ model_capabilities: {}, persist_file: statePath }, async () => {
    const ds = ((await state()).forceModels || []).find(m => m.model === flash);
    return json(ds?.efforts) === '["low","medium","high","xhigh","max"]';
  });
} catch (e) { fail++; console.log('FAIL  exception: ' + (e && e.stack || e)); }
finally { await stop(); mock.close(); mock.closeAllConnections(); }
console.log(`PASS ${pass} checks（强制模型）${fail ? `，FAIL ${fail}` : ''}`);
if (!fail) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留着也无妨 */ } } else console.log('kept: ' + root);
process.exit(fail ? 1 : 0);
