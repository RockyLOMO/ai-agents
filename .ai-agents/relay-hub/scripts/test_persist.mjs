// 落盘（2026-12-16d；2026-12-17 按新结构改写断言）：本地假上游 + 代理副本 + 独立时钟，不连接真实服务。
// 查的是：没配 persist_file 时和以前一样（只在内存、重启清零）；配了以后最近记录、144 个 10 分钟格、token、速率、兜底、额度限制、会话的绑定和统计
// 重启后原样读回（时段分到 GLM 的会话还在 GLM 上、次数接着数）；有变化才写、定时保存按间隔来（默认 300 秒）；?save=1 是 POST、要带管理口令（不分本机 / 入口）；
// 退出前保存；文件里没有 key 明文；坏文件 / 残缺文件 / 过了 24 小时的文件；端口被占的多余实例不覆盖文件；运行中热加载打开 / 关闭 / 换文件；
// 状态文件是旧版本的页面 JSON 时（第一次从没有落盘的版本换过来）把它转成统计：最近记录、用量照搬；会话只有统计（页面 JSON 里没有绑定），
//   先按 12 位的会话摘要放回来，等这个会话下一条请求来了换成完整的键、按各自的最近记录补上绑定，统计接着数；
// 16h 写的状态文件（v = 1，会话的绑定只有"在不在 GLM 上"）照样读，下一次保存写成 v = 2。
// 2026-12-17 起状态文件 v = 2：会话那一项 = [键, { last, bindings: [[请求的模型, 绑到的模型, provider, key 末 4 位, 组, 绑定时刻, 规则, 想回去的模型]], night }, 统计, 强制]。
// 时钟是"起点可以拨、之后照真实速度走"的假时钟：高峰窗口由起点决定（都拨在周三上午），耗时不至于全是 0。
// 用法：在 scripts 下执行 node test_persist.mjs（临时目录默认建在 %TEMP%\ai\<当天>\relay-persist 下，可用环境变量 RELAY_TEST_DIR 改；通过后自己清掉，约 1 分钟）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { copyBuild, buildOf } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）、读版本号：各套共用的一份方法
import { createGoFreeFixture, publicFree, GF_A, GF_B, GF_C, GF_GLM, GF_KIMI, GF_V } from './lib/go-free-19b-kit.mjs';
import { waitUntil } from './lib/relay-test-kit.mjs';

const BUILD = buildOf();
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const scratch = path.join(process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', stamp(), 'relay-persist'));
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'run-'));
const write = (f, v) => { const p = path.join(root, f); fs.writeFileSync(p + '.tmp', typeof v === 'string' ? v : JSON.stringify(v)); fs.renameSync(p + '.tmp', p); return p; };   // 先写 .tmp 再改名：代理不会读到写了一半的配置 / 时钟
const flash = 'deepseek-v4.1-flash', glm = 'glm-5.4', m4 = 'minimax-m4', hits = [];
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const mock = http.createServer(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks); let body = {}; try { body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(buf) : buf); } catch { /* ignore */ }
  hits.push({ go: req.url.startsWith('/go/'), model: body.model });
  if (body.fail) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { type: 'api_error', message: 'upstream exploded, token sk-abcdefghijklmnopqrstuvwxyz please retry' } })); }
  if (body.quota && body.model === m4) { res.writeHead(429, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: '[2056] Token Plan 用量上限' } })); }
  const [input, create, read, output] = body.sample || [10, 0, 0, 5];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const usage = { input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read, output_tokens: 1 };
  ev('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } });
  setTimeout(() => { ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { ...usage, output_tokens: output } }); ev('message_stop', { type: 'message_stop' }); res.end(); }, 120);   // 生成耗时 ≥ 50ms：这一条会记输出速率
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const free = http.createServer().listen(0, '127.0.0.1'); await once(free, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port, port = free.address().port, relay = 'http://127.0.0.1:' + port;
free.close();
for (const d of ['p', 'p2']) copyBuild(path.join(root, d), { entryName: 'proxy.mjs' });
const pool = write('main.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] });
const goToken = write('go.token', 'alternate-1234');
const clock = write('clock.cjs', "const fs=require('fs'); const real=Date.now.bind(Date), base=Number(fs.readFileSync(__dirname+'/now','utf8')), t0=real(); Date.now=()=>base+Math.floor(real()-t0);");
const quitter = write('quit.cjs', "setTimeout(() => process.exit(0), 3500)");   // 模拟"正常退出"：Windows 上 child.kill() 收不到信号，只能这样走到 exit 钩子
const setTime = hms => write('now', String(Date.parse('2026-12-16T' + hms + '+08:00')));   // 代理启动时读一次：此刻是周三几点的北京时间
const STATE = path.join(root, 'state', 'd', 'state.json'), STATE2 = path.join(root, 'state', 'other.json');
const setConfig = (extra = {}, dir = 'p') => write(dir + '/relay-proxy.config.json', { upstream: base, port, max_concurrent: 0, claude_session_routing: true, night_opencode_enabled: false, retry_waits_ms: [], fallbacks: { [m4]: [glm] }, key_pool_file: pool,   // 夜间规则关着（2026-12-16h 起默认开着）
  model_upstreams: { opencode: { base_url: base + '/go', models: [flash], token_file: goToken } }, recent_page_user: 'tester', recent_page_pass_sha256: sha256('tester:s3cret'), log_file: path.join(root, dir, 'proxy.log'), ...extra });
let child, n = 0;
const eq = (a, b, what) => { n++; assert.deepEqual(a, b, what); };
const ok = (v, what) => { n++; assert.ok(v, what); };
const ADMIN = 'Basic ' + Buffer.from('tester:s3cret').toString('base64');   // 管理口令：2026-12-17 起管理端点一律要（没有"本机直连不用口令"）
const get = (p, headers = {}) => fetch(relay + p, { headers: { connection: 'close', authorization: ADMIN, ...headers } });
const health = async () => (await get('/__relay_proxy_health')).json();
const state = async () => (await get('/__dashboard?json=1')).json();
const save = () => fetch(relay + '/__dashboard?save=1', { method: 'POST', headers: { authorization: ADMIN, 'content-type': 'application/json' }, body: '{}' });   // 2026-12-17 起 ?save=1 只认 POST（GET 回 405、不写盘）
const rawReq = (method, p, headers = {}) => new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, x => { x.setEncoding('utf8'); let b = ''; x.on('data', c => { b += c; }); x.on('end', () => res({ status: x.statusCode, body: b })); }); r.on('error', rej); r.end(); });   // fetch 不让改 Host 头，冒充"经入口进来"要用这个
const rawGet = (p, headers) => rawReq('GET', p, headers);
const logText = (dir = 'p') => { try { return fs.readFileSync(path.join(root, dir, 'proxy.log'), 'utf8'); } catch { return ''; } };
const saved = (f = STATE) => JSON.parse(fs.readFileSync(f, 'utf8'));
const binds = s => s[1].bindings.map(b => [b[0], b[1], b[2], b[6], b[7]]);   // 状态文件里一个会话的绑定 → [请求的模型, 绑到的模型, provider, 规则, 想回去的模型]（key 的末 4 位、组、时刻另外查）
async function start(pre = [], dir = 'p') {
  fs.rmSync(path.join(root, dir, 'proxy.log'), { force: true });
  child = spawn(process.execPath, ['--require', clock, ...pre.flatMap(p => ['--require', p]), path.join(root, dir, 'proxy.mjs')], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; i < 150; i++) { try { if ((await health()).ok) return; } catch { /* retry */ } await delay(40); }
  throw Error('proxy startup failed');
}
async function stop() { if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; } await delay(150); }
async function until(fn, ms = 4500) { const end = Date.now() + ms; for (;;) { try { if (fn()) return true; } catch { /* retry */ } if (Date.now() > end) return false; await delay(100); } }
// 真实 Claude Code（2.1.347）的第一条请求是两条消息 user + system；带历史的后面有 assistant。
// old = 上一轮已结束、最后一条是用户的新输入（安全点）；工具循环中（最后一条是 tool_result）的请求不会跨模型，那部分在 test_sessions.mjs 里
const fresh = [{ role: 'user', content: 'hello' }, { role: 'system', content: 'env' }], old = [...fresh, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }], one = [{ role: 'user', content: 'x' }];
async function call({ id, messages = fresh, model = flash, extra = {}, want = model, status = 200, what = '' } = {}) {
  hits.length = 0;
  const res = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.347 (external, sdk-cli)', 'content-type': 'application/json', authorization: 'Bearer client', ...(id ? { 'x-claude-code-session-id': id } : {}) }, body: JSON.stringify({ model, max_tokens: 16, messages, ...extra }) });
  await res.text(); await delay(40);
  eq([res.status, res.headers.get('x-relay-proxy-upstream'), hits.at(-1)?.model], [status, want === glm ? 'new-api' : 'opencode', want], what + ` 调用 ${what ? what + ' ' : ''}→ 状态码、上游、实际应答的模型`);
}
const core = u => ({ total: u.total, failed: u.failed, cost: u.cost, series: u.series, buckets: u.buckets, tokens: u.tokens, tps: u.tps, tpsOut: u.tpsOut, tpsMs: u.tpsMs, quota: u.quota, models: u.models.map(({ state, ...m }) => m) });   // 用量里落盘的那部分（models[].state 是此刻的熔断状态，不落盘）
const glmRow = j => j.usage.models.find(x => x.model === glm);
const A = randomUUID(), B = randomUUID(), digest = id => sha256(id.toLowerCase()), A12 = digest(A).slice(0, 12), B12 = digest(B).slice(0, 12);
const auth = { host: 'relay.example', 'content-type': 'application/json', authorization: ADMIN };
const ON = { persist_file: STATE, persist_interval_s: 5 };
const T0 = Date.parse('2026-12-16T10:00:00+08:00');
let before;
try {
  // ---- 1. 没配 persist_file：和以前一样 ----
  setConfig(); setTime('10:00:00'); await start();
  eq((await health()).persist, null, '1a health.persist 没开时是 null');
  const page0 = await (await get('/__dashboard')).text();
  ok(page0.includes('近 24h 数据 <b>仅内存</b>') && page0.includes('只放内存，重启清零') && !page0.includes('已落盘'), '1b 没开时页面还是「仅内存」「只放内存，重启清零」');
  ok((await (await get('/__dashboard?tab=sessions')).text()).includes('· 重启清空 · 倒数第二列可调并发优先级 · 最后一列可以强制模型 · 会话 ID 后面的 ✎ 可以写备注</span></h2>'), '1b2 没开时会话页的标题还是「重启清空」');
  eq((await state()).persist, null, '1c JSON.persist 没开时是 null');
  const s0 = await save(); eq([s0.status, (await s0.json()).why], [409, 'off'], '1d 没开时 POST ?save=1 回 409 off');
  const noAuth = await fetch(relay + '/__relay_proxy_health');
  eq([noAuth.status, typeof noAuth.headers.get('www-authenticate')], [401, 'string'], '1d2 不带口令：管理端点回 401（带 WWW-Authenticate），本机直连也一样');
  await call({ id: A, extra: { sample: [100, 20, 2000, 50] }, want: glm });        // 高峰期（周三 10:00）的新会话 → GLM
  await call({ id: B, messages: old });                                           // 已有绑定（Flash）、空闲不到 10 分钟的会话 → 还是 Flash
  ok(!fs.existsSync(STATE), '1e 没开时不写任何文件');
  await stop(); setTime('10:00:00'); await start();
  const j0 = await state();
  eq([j0.usage.total, j0.recent.length, j0.sessions.length], [0, 0, 0], '1f 没开时重启清零');
  await call({ id: A, messages: old, what: '1g' });                               // 绑定也没了：有历史的不算新会话 → Flash
  await stop();

  // ---- 2. 配了 persist_file（间隔 5 秒）----
  setConfig(ON); setTime('10:00:00'); await start();
  eq((await health()).persist, { file: STATE, intervalS: 5, savedAt: null, savedBuild: '', bytes: 0, saves: 0, schema: 2, loadedAt: null, loadedBuild: '', dirty: false, error: '' }, '2a health.persist：文件、间隔 5 秒、还没存过也没读过；schema = 2');
  const page1 = await (await get('/__dashboard')).text();
  ok(page1.includes('近 24h 数据 <b>已落盘</b>') && page1.includes('落盘保存，重启不丢') && page1.includes(STATE) && !page1.includes('仅内存'), '2b 开了以后页面写「已落盘」「落盘保存，重启不丢」，悬停能看到文件');
  const pageS = await (await get('/__dashboard?tab=sessions')).text();
  ok(pageS.includes('· 重启不丢 · 倒数第二列可调并发优先级 · 最后一列可以强制模型 · 会话 ID 后面的 ✎ 可以写备注</span></h2>') && !pageS.includes('重启清空'), '2b2 会话页的标题也改成「重启不丢」');
  ok(!fs.existsSync(STATE) && !fs.existsSync(path.dirname(STATE)), '2c 目录还没建、文件还没有');
  await call({ id: A, extra: { sample: [100, 20, 2000, 50] }, want: glm });
  ok(await until(() => fs.existsSync(STATE) && saved().recent.length === 1), '2d 第 1 条记录之后 1 秒多就自动存了盘（目录顺手建好）');
  const f1 = fs.readFileSync(STATE, 'utf8');
  ok(!fs.existsSync(STATE + '.tmp'), '2e 存完不留 .tmp');
  await call({ id: B, messages: old });
  await delay(1500);
  eq(fs.readFileSync(STATE, 'utf8'), f1, '2f 离上次保存还不够间隔（5 秒）：不重复写盘');
  await call({ id: A, messages: old, extra: { sample: [50, 0, 3000, 80] }, want: glm });
  await call({ extra: { quota: true }, model: m4, want: glm });                    // minimax-m4 报额度错误 → 兜底到 glm-5.4
  await call({ messages: one, extra: { fail: true }, status: 500 });
  ok(await until(() => saved().recent.length === 5, 6500), '2g 够了间隔把攒下的 5 条记录一起存了');
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });
  const s1 = await save(), r1 = await s1.json();
  eq([s1.status, s1.headers.get('x-relay-proxy'), r1.ok, path.resolve(r1.file)], [200, BUILD, true, STATE], '2h POST ?save=1：200、带 build 头、ok、文件对');
  ok(Number.isInteger(r1.bytes) && r1.bytes > 500 && r1.ms < 250 && r1.saves >= 2 && saved().recent.length === 6, `2i POST ?save=1 立刻写盘：${r1.bytes} 字节、用时 ${r1.ms} ms`);
  const j1 = await state();
  eq([j1.persist.dirty, j1.persist.savedAt, j1.persist.bytes, j1.persist.saves], [false, new Date(saved().savedAt).toISOString(), r1.bytes, r1.saves], '2k JSON.persist：刚存过、不脏');
  const file2 = fs.readFileSync(STATE, 'utf8');
  const g2j = await rawGet('/__dashboard?save=1', auth);
  eq([g2j.status, /要用 POST/.test(g2j.body), fs.readFileSync(STATE, 'utf8') === file2], [405, true, true], '2j 旧的"本机直连 GET ?save=1"不再写盘：带对口令也回 405，文件没动');
  const p2j = await rawReq('POST', '/__dashboard?save=1', { host: 'relay.example', 'content-type': 'application/json' });
  eq([p2j.status, /需要用户名和口令/.test(p2j.body), fs.readFileSync(STATE, 'utf8') === file2], [401, true, true], '2j2 不带口令的 POST：401，不写盘');
  const p2k = await rawReq('POST', '/__dashboard?save=1', auth);
  eq([p2k.status, JSON.parse(p2k.body).ok, JSON.parse(p2k.body).saves], [200, true, r1.saves + 1], '2j3 带口令的 POST 就能存：Host 是入口的域名也一样（口令对了不分从哪来）');
  const st = saved(), raw = fs.readFileSync(STATE, 'utf8');
  eq([st.v, st.build, st.recent.length, st.sessions.length], [2, BUILD, 6, 2], '2l 状态文件：v = 2、build、6 条最近记录、2 个会话');
  ok(!/main-1234|alternate-1234|Bearer client|sk-abcdefghijklmnopqrstuvwxyz/.test(raw) && raw.includes('sk-***'), '2m 状态文件里没有 key 明文（报错原文里的也脱敏了）');
  ok(st.recent.every(r => r.key === '' || /^#\d+\(\*\w{4}\)$/.test(r.key)), '2n 最近记录的 key 只有"序号(末 4 位)"');
  const sa = st.sessions.find(s => s[0] === digest(A)), sb = st.sessions.find(s => s[0] === digest(B));
  eq([st.sessions.map(x => x[0]), binds(sa), binds(sb), sb[1].last >= T0, sa[1].last > sb[1].last, sa[2].calls, sa[2].id, sa[2].upstream, sb[2].calls, sa[2].pending, 'active' in sa[1], sa[3], 'night' in sa[1]],
    [[digest(B), digest(A)], [[flash, glm, 'new-api', 'weekday-peak', '']], [[flash, flash, 'opencode', 'requested-model', '']], true, true, 3, A12, 'new-api', 1, null, false, null, false],
    '2o 状态文件里的会话（v2，2026-12-17c 起恢复记录作为绑定的可选第 9 项、不再有 night 字段）：按最久没活动 → 最近排（B、A）；A 对 Flash 的请求绑在 GLM / new-api 上（规则 weekday-peak），B 绑在 Flash / opencode 上；统计各 3 次 / 1 次；不带在途计数、没有强制');
  eq([sa[1].bindings[0].length, typeof sa[1].bindings[0][3], sa[1].bindings[0][3].length, sa[1].bindings[0][5] >= T0, sb[1].bindings[0][3].length], [8, 'string', 4, true, 4], '2o2 绑定那一项 8 个元素；key 只有末 4 位，绑定时刻是北京时间今天');
  ok(raw.includes(digest(A)) && raw.includes(digest(B)) && sa[0] === digest(A) && sb[0] === digest(B) && sa[2].cliId === A.toLowerCase() && sb[2].cliId === B.toLowerCase(), '2o3 会话的键仍是 ID 的 sha256，原始 UUID 仅保存在展示字段 cliId 里');
  before = j1;
  ok(before.recent.length === 6 && before.recent.every(r => Number.isInteger(r.pre) && Number.isInteger(r.rty) && Number.isInteger(r.uph) && Number.isInteger(r.cw) && r.pre >= 0 && r.rty >= 0 && r.uph >= 0 && r.cw >= 0 && r.pre + r.rty + r.uph === r.ttfb), `2p2 最近记录带首字节三段 pre/rty/uph 与并发排队 cw：非负整数、三段和恒等于 ttfb（2027-01-02a）${JSON.stringify(before.recent.map(r => [r.pre, r.rty, r.uph, r.ttfb]))}`);
  ok(before.usage.total === 5 && before.usage.failed === 1 && before.usage.quota.total === 2 && glmRow(before).fallbacks === 1 && glmRow(before).tokens.read === 7000 && glmRow(before).tps > 0 && before.recent.every(r => r.ms > 0), `2p 重启前的数：${before.usage.total} 次成功、失败 ${before.usage.failed}、额度限制 ${before.usage.quota.total} 次（这一条 429 被当成 key 自身限额，同一个 key 试了两回）、兜底 ${glmRow(before).fallbacks} 次、缓存读 ${glmRow(before).tokens.read}`);

  // 重启（直接杀进程，走不到退出钩子；靠的是定时保存和 POST ?save=1）
  setTime('10:06:00'); await stop(); const fileBefore = fs.readFileSync(STATE, 'utf8'); await start();
  eq(fs.readFileSync(STATE, 'utf8'), fileBefore, '2q 重启本身不改文件');
  const h2 = await health();
  eq([h2.persist.loadedBuild, !!h2.persist.loadedAt, h2.persist.savedAt, h2.persist.dirty, h2.persist.file, h2.persist.schema], [BUILD, true, new Date(saved().savedAt).toISOString(), false, STATE, 2], '2r 重启后 health.persist：读回了、是这一版存的、没脏、schema 2');
  ok(await until(() => logText().includes('已读取落盘数据') && logText().includes('最近记录 6 条、会话 2 个')), '2s 日志里有「已读取落盘数据 … 最近记录 6 条、会话 2 个」');
  const after = await state();
  eq(core(after.usage), core(before.usage), '2t 重启后用量、144 个格、token、速率、兜底、额度限制和重启前一字不差');
  eq(after.recent, before.recent, '2u 最近记录原样回来（顺序、字段）');
  ok(after.recent.every(r => Number.isInteger(r.uph) && r.pre + r.rty + r.uph === r.ttfb), '2u2 重启读回后首字节三段字段仍是整数且满足 pre + rty + uph = ttfb（recentOf 未丢字段）');
  eq(after.sessions, before.sessions, '2v 会话统计原样回来（顺序也一样）');
  await call({ id: B, messages: old });                                           // B：上次活动 10:00，离现在不到 10 分钟 → 还是 Flash
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });   // A：绑定还在 → 还是 GLM
  await call({ extra: { quota: true }, model: m4, want: glm });                    // 冷却过了：再兜底一次
  await call({ messages: one, extra: { fail: true }, status: 500 });
  const j2 = await state(), g1 = glmRow(before), g2 = glmRow(j2), sess = id => j2.sessions.find(s => s.id === id);
  eq([j2.usage.total, j2.usage.failed, j2.usage.quota.total, j2.recent.length, g2.fallbacks, g2.tokens.read, g2.tpsOut], [before.usage.total + 3, before.usage.failed + 1, before.usage.quota.total + 2, before.recent.length + 4, g1.fallbacks + 1, g1.tokens.read + 2000, g1.tpsOut + 55], '2w 接着以前的数往上加（次数、失败、额度限制、兜底、token、输出速率的分子）');
  eq(j2.recent.slice(4), before.recent, '2x 以前的记录还在后面');
  eq([sess(A12)?.calls, sess(B12)?.calls, sess(A12)?.upstream, sess(B12)?.upstream], [4, 2, 'new-api', 'opencode'], '2y 会话的次数接着数（A 3 → 4、B 1 → 2）');
  await save();
  await stop();

  // ---- 3. 文件是 50 小时前存的：格子出了 24 小时窗口，最近记录和会话绑定留着 ----
  const stale = saved(); stale.use.tick = stale.use.tick.map(h => h ? h - 300 : 0); write('state/d/state.json', stale);   // 每个格子往前挪 300 个桶（50 小时）
  setTime('10:07:00'); await start();
  const j3 = await state();
  eq([j3.usage.total, j3.usage.failed, j3.usage.quota.total, j3.usage.buckets.filter(b => b.n || b.failed).length, j3.recent.length, j3.sessions.length], [0, 0, 0, 0, stale.recent.length, 2], '3a 过了 24 小时的格子不计；最近记录和会话不按时间丢');
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });
  await stop();

  // ---- 4. 残缺 / 不合法的文件：哪项不合法丢哪项（每一圈写成 [槽位, 次数, 槺位, 次数, …]；槽位 = 桶序号 % 144）----
  const at = Date.parse('2026-12-16T10:08:00+08:00'), cur = Math.floor((at - new Date(at).getTimezoneOffset() * 60e3) / 600e3);   // 和代理里 useIndexOf 同一个算法：此刻是第几个 10 分钟
  const s = i => (cur - 143 + i) % 144;                                             // 窗口里第 i 格（0 = 最早、143 = 现在这个桶）放在哪个槽位
  const tick = new Array(144); for (let i = 0; i < 144; i++) tick[s(i)] = cur - 143 + i;   // 每个槽位里写的是"它现在是哪个桶"
  const suspected = { id: A12, calls: 2, at: at - 1000, model: glm, upstream: 'new-api', input: 15000, bytes: 30000, peak: 40000, pending: { at: at - 500, before: 40000, after: 15000, bytes: 30000 } };   // A：上一轮疑似压缩，正等下一轮验证
  const C = randomUUID(), C12 = digest(C).slice(0, 12);
  const bindA = [flash, glm, 'new-api', '', '', at - 60000, 'weekday-peak', ''];
  const statC = { id: C12, calls: 7, at: at - 3000, model: flash, upstream: 'opencode', input: 500, bytes: 900, peak: 900, drops: 0, lastDrop: null, averageMs: null, pending: null };
  write('state/d/state.json', { v: 2, build: '2099-01-01z', savedAt: at, recent: [{ model: glm, upstream: 'new-api', at, status: 200, ms: 5, extra: 'x', key: 'sk-abcdefghijklmnopqrstuvwxyz1234', tokens: 'x', tps: 'fast', via: 7 }, 'junk', { model: glm }],
    sessions: [[digest(A), { last: at - 1000, bindings: [bindA], night: null }, suspected], ['x', { last: at, bindings: [bindA] }, null], [digest(B), null, { calls: 0 }], [B12, null, null], [B12, null, { id: A12, calls: 3 }],
      [digest(C), { last: at - 3000, bindings: 'x', night: 'x' }, statC], [digest(B), { last: at, bindings: [[flash, 5, {}, [], 0, 0, 0, 0], [7]], night: null }, null]],
    use: { tick, fail: [s(5), 2, s(7), 1], upstream: { 'new-api': [s(143), 7], 'opencode': [s(143), 4, s(0), 1], 'new-api/b': [s(143), 3, 999, 1] }, group: { 'new-api/a': [s(143), 6, s(142), 1], 'new-api/b': [999, 1], 'new-api/c': [s(143), 0] },
      model: { 'glm-5.4': [s(3), 1, s(143), 6], 'junk': [s(1), 1, 2] }, fb: { 'glm-5.4': [999, 1] },
      tok: { 'glm-5.4': [[s(143), 100], [s(143), 20, s(1), 3], [s(143), 40], [s(143), 10], [s(143), 10], [s(143), 500]], 'kimi-k3': [[s(143), 1], [], [], [], [], []] },
      quota: [{ upstream: 'new-api', group: 'new-api/a', key: '#1(*1234)', relayGroup: 'x', model: m4, last: 1, codes: { '2056': [s(143), 2, s(142), 1], '限额 1302': [s(143), 1] }, msgs: [{ at: at - 1000, code: '2056', msg: 'boom sk-abcdefghijklmnopqrstuvwxyz' }] },
              { group: 'new-api/a', key: '#9(*9999)', model: 'kimi-k3', codes: { '额度': [500, 1] } }, { group: 'new-api/a', key: '#8(*8888)', model: 'kimi-k3', codes: { '额度': [s(143), 1] }, msgs: 'x' }] } });
  setTime('10:08:00'); await start();
  const j4 = await state(), g4 = glmRow(j4);
  eq([j4.usage.total, j4.usage.failed, j4.usage.series.map(x => [x.group, x.calls, x.peak]), j4.usage.upstreams.map(u => [u.name, u.calls])], [7, 3, [['new-api/a', 7, 6]], [['new-api', 7], ['opencode', 5]]], '4a 用量：合法的格子读回（7 次、单格峰值 6、失败 3 次），有一项不合法的整条不要');
  eq([g4.calls, g4.fallbacks, g4.tokens, g4.tps, g4.tpsOut, g4.tpsMs, j4.usage.models.map(m => m.model)], [7, 0, { read: 100, create: 23, input: 40, output: 10 }, 20, 10, 500, ['glm-5.4']], '4b 模型、token、输出速率（10 token ÷ 500 ms = 20 tok/s）；兜底那条槽位不合法 → 兜底 0');
  eq([j4.usage.tokens, j4.usage.tps], [{ read: 101, create: 23, input: 40, output: 10 }, 20], '4c 顶层 token 合计含只有 token 没有调用次数的模型');
  eq(j4.usage.quota.rows.map(r => [r.key, r.model, r.relayGroup, r.calls, r.codes, r.slots.length, r.msgs]), [['#1(*1234)', m4, 'x', 4, { '2056': 3, '限额 1302': 1 }, 3, [{ at: at - 1000, code: '2056', msg: 'boom sk-***' }]], ['#8(*8888)', 'kimi-k3', '', 1, { '额度': 1 }, 1, []]], '4d 额度限制：两种错误合在一项里；槽位全不合法的那项不要；msgs 不是数组当没有；报错原文里的 key 也脱敏');
  eq([j4.recent.length, j4.sessions.length, j4.sessions.map(x => x.id)], [1, 2, [C12, A12]], '4e 最近记录只留字段像样的那一条（字符串、"模型"不对的都丢了）；会话：键不像摘要的丢、12 位的键必须带着同一个会话的统计、绑定读不出来又没有统计的丢；绑定那一项不合法、统计合法的只丢绑定（统计留着）');
  eq(j4.recent[0], { session: '', upstream: 'new-api', requested: '', forced: false, night: 0, at, ms: 5, model: glm, via: '', key: 'sk-***', group: '', relayGroup: '', status: 200, switches: 0, reason: '', err: '', kb: 0, gz: 0, read: 0, ttfb: 0, tokens: null, tps: null, gen: 0, outcome: '', attempts: 0 }, '4e2 读回来的那条记录：类型不对的字段按"没有"算，多出来的不要，像 key 的串脱敏');
  eq(j4.sessions.find(x => x.id === A12), { ...suspected, peak: 40000, drops: 0, lastDrop: null, averageMs: null }, '4e3 会话统计读回（等下一轮验证的疑似压缩也在），缺的字段补成"没有"');
  eq(j4.sessions.find(x => x.id === C12), statC, '4e4 绑定读不出来、统计合法的会话：统计照收（没有绑定 = 这个会话按"还没绑定"处理）');
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });
  const a4 = (await state()).sessions.find(x => x.id === A12);
  eq([a4.calls, a4.drops, a4.lastDrop, a4.firstDropAt, a4.peak, a4.pending], [3, 1, { at: at - 500, before: 40000, after: 15000 }, at - 500, 40000, null], '4f A 的绑定（GLM）和统计（2 次）都读回了：这次走 GLM，次数 2 → 3；上一轮留下的疑似压缩由这一轮确认成 1 次压缩');
  await save();
  const f4 = saved(), fc4 = f4.sessions.find(x => x[0] === digest(C));
  eq([f4.v, f4.build, f4.recent.length, f4.sessions.length, f4.sessions.map(x => x[0]), binds(f4.sessions.find(x => x[0] === digest(A))), fc4[1].bindings], [2, BUILD, 2, 2, [digest(C), digest(A)], [[flash, glm, 'new-api', 'weekday-peak', '']], []], '4g 保存后文件又是完整的一份（v2；没有绑定的会话只存统计，绑定那一项是空数组）');
  await stop();

  // ---- 4h. 16h 写的状态文件（v = 1：会话的绑定只有"在不在 GLM 上"）照样读：读回以后下一次保存写成 v = 2 ----
  const t1 = Date.parse('2026-12-16T10:08:30+08:00');
  write('state/d/state.json', { v: 1, build: '2026-12-16h', savedAt: t1, models: ['glm-5.4[1m]'], notes: [[C12, '旧版本的备注', t1]],
    recent: [{ session: A12, upstream: 'new-api', requested: flash, forced: false, night: 0, at: t1 - 1000, ms: 5, model: glm, via: '', key: '#1(…1234)', group: 'a', relayGroup: '', status: 200, switches: 0, reason: '时段分流', err: '', kb: 80, gz: 0, read: 0, ttfb: 0, tokens: null, tps: null, gen: 0 }],
    sessions: [[digest(A), { glm: true, last: t1 - 2000 }, { ...suspected, id: A12, calls: 5, at: t1 - 2000, pending: null }], [digest(C), { glm: false, last: t1 - 500 }, { ...statC, at: t1 - 500 }]],
    use: { tick, fail: [s(143), 1], upstream: { 'new-api': [s(143), 3] }, group: { 'new-api/a': [s(143), 3] }, model: { 'glm-5.4': [s(143), 3] }, fb: {}, tok: { 'glm-5.4': [[], [s(143), 20], [], [], [s(143), 40], [s(143), 500]] },
      quota: [{ upstream: 'new-api', group: 'new-api/a', key: '#1(*1234)', relayGroup: '', model: glm, last: t1 - 3000, codes: { '1308': [s(143), 2] }, msgs: [] }] } });
  setTime('10:08:30'); await start();
  const j1f = await state();
  eq([j1f.usage.total, j1f.usage.failed, j1f.usage.quota.total, j1f.recent.length, j1f.sessions.map(x => [x.id, x.calls, x.note]), (await health()).persist.schema], [3, 1, 2, 1, [[C12, 7, '旧版本的备注'], [A12, 5, undefined]], 2], '4h v1 的文件照样读回：用量、额度限制、最近记录、会话的统计和备注都在');
  ok(logText().includes('v=1，16h 的状态文件'), '4h2 日志里写明是 16h 的状态文件');
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });   // 16h 里"绑在 GLM 上"→ 这里绑在 GLM / new-api 上
  await call({ id: C, messages: old });                                              // 16h 里"不在 GLM 上" → 绑在 Flash 上，provider 是配置里发 Flash 的那个（opencode）
  ok(await until(() => saved().v === 2 && saved().recent.length === 3, 6500), '4h3 读回之后到了保存间隔就按 v = 2 重写');
  const f1v = saved(), fa = f1v.sessions.find(x => x[0] === digest(A)), fc = f1v.sessions.find(x => x[0] === digest(C));
  eq([f1v.v, f1v.sessions.map(x => x[0]), binds(fa), binds(fc), fa[2].calls, fc[2].calls, Array.isArray(f1v.notes[0])], [2, [digest(A), digest(C)], [[flash, glm, 'new-api', 'weekday-peak', '']], [[flash, flash, 'opencode', 'requested-model', '']], 6, 8, true], '4h4 重写出来的 v2 文件：两个会话各带一项绑定，统计接着数，备注还在');
  await stop();

  // ---- 5. 坏文件 ----
  for (const [text, why] of [['{{{ not json', 'in JSON at position'], ['{"v":1,"use":"x"}', '不像状态文件（v=1）'], ['{"v":2,"use":"x"}', '不像状态文件（v=2）'], ['{"v":3,"use":{"tick":[]}}', '不像状态文件（v=3）']]) {   // v = 3 = 将来的版本：不猜它的格式
    fs.rmSync(STATE + '.bad', { force: true }); fs.writeFileSync(STATE, text);
    setTime('10:09:00'); await start();
    eq([(await state()).usage.total, (await health()).ok], [0, true], `5 坏文件 ${text}：照样启动，从空开始`);
    ok(await until(() => { const t = logText(), i = t.indexOf('落盘文件不能用，从空开始（坏文件另存为 .bad）：'); return i >= 0 && t.slice(i).includes(why); }) && fs.readFileSync(STATE + '.bad', 'utf8') === text && !fs.existsSync(STATE), `5 坏文件 ${text}：另存成 .bad，日志写明原因（${why}）`);
    await stop();
  }
  await start();
  await call({ messages: one });
  const s5 = await save();
  eq([(await s5.json()).ok, saved().v, saved().recent.length, fs.existsSync(STATE + '.bad')], [true, 2, 1, true], '5d 之后的 POST ?save=1 重新写出一份好的 v2（.bad 留着）');
  await stop();

  // ---- 6. 正常退出前保存（exit 钩子）：间隔 10 秒，3.5 秒里的定时保存轮不到，只能是退出时存的 ----
  fs.rmSync(STATE, { force: true }); setConfig({ persist_file: STATE, persist_interval_s: 10 }); setTime('10:10:00'); await start([quitter]);
  await call({ messages: one });
  ok((await (await save()).json()).ok, '6a 先 POST ?save=1 存一次');
  await call({ messages: one, extra: { sample: [7, 0, 0, 3] } });
  eq(saved().recent.length, 1, '6b 第 2 条记录之后离上次保存还不到 10 秒：定时保存不写');
  eq((await once(child, 'exit'))[0], 0, '6c 进程自己退出');              // quitter 在启动 3.5 秒后 process.exit(0)
  await delay(150);
  eq([saved().recent.length, saved().build], [2, BUILD], '6d 退出前把第 2 条记录也存了');
  ok(logText().includes('统计已落盘（退出）'), '6e 退出时那行日志也写下来了');
  setConfig(ON); await start();
  eq((await state()).recent.length, 2, '6f 再启动：两条都在');
  await call({ id: A, messages: old, what: '6g' });                                // 这份文件是空着起步存的，A 没有绑定：有历史的不算新会话，照常走 Flash
  await save();
  const bytes1 = fs.readFileSync(STATE), mtime1 = fs.statSync(STATE).mtimeMs;
  setConfig({ persist_file: STATE }, 'p2');                                       // p2：同一个端口、同一个状态文件
  const dup = spawn(process.execPath, ['--require', clock, path.join(root, 'p2', 'proxy.mjs')], { windowsHide: true, stdio: 'ignore' });
  eq((await once(dup, 'exit'))[0], 0, '7a 端口被占的多余实例自己退出');
  await delay(400);
  eq([fs.readFileSync(STATE).equals(bytes1), fs.statSync(STATE).mtimeMs === mtime1], [true, true], '7b 多余实例不碰状态文件');
  ok(await until(() => logText('p2').includes('已被占用')), '7c 多余实例的日志写明端口被占');
  await stop();

  // ---- 8. 运行中热加载：打开 → 关闭 → 换文件 ----
  setConfig(); setTime('10:20:00'); await start();                                 // 关着启动：文件里有 3 条记录也不读
  eq((await state()).usage.total, 0, '8a 关着启动时不读文件');
  await call({ messages: one });
  setConfig({ persist_file: STATE, persist_interval_s: 2 });                       // 运行中打开
  ok(await until(() => fs.existsSync(STATE) && saved().recent.length === 1) && logText().includes('persist='), '8b 运行中打开：几秒内就把手里的数据写了过去');
  eq(((h) => [h.intervalS, h.loadedAt])((await health()).persist), [2, null], '8c health 里看到已打开（这次启动没读过文件）');
  await call({ messages: one });
  ok(await until(() => saved().recent.length === 2), '8d 之后照间隔保存');
  const quiet = fs.readFileSync(STATE, 'utf8'), quietAt = fs.statSync(STATE).mtimeMs;
  await delay(2600);                                                               // 过了一个保存间隔，可是这中间没有新记录
  eq([fs.readFileSync(STATE, 'utf8') === quiet, fs.statSync(STATE).mtimeMs === quietAt, (await health()).persist.dirty], [true, true, false], '8d2 没有变化不写盘（dirty 才写）');
  setConfig();                                                                     // 运行中关闭
  await delay(2600);
  eq((await health()).persist, null, '8e health 里看到已关闭');
  await call({ messages: one }); await delay(1500);
  eq(saved().recent.length, 2, '8f 关掉以后不再写（文件停在关闭那一刻）');
  setConfig({ persist_file: STATE2, persist_interval_s: 0 });                      // 换一个文件；间隔写得不合法
  ok(await until(() => fs.existsSync(STATE2) && saved(STATE2).recent.length === 3), '8g 换文件：几秒内写到新文件');
  eq([saved().recent.length, (await health()).persist.intervalS], [2, 300], '8h 旧文件不动；persist_interval_s = 0 按默认 300 秒算（16h 是 60）');
  setConfig({ persist_file: STATE2, persist_interval_s: 5000 }); await delay(2600);
  eq((await health()).persist.intervalS, 3600, '8i persist_interval_s = 5000 按 3600 秒算');
  await stop(); setConfig({ persist_file: STATE2 }); setTime('10:21:00'); await start();
  eq([(await state()).recent.length, (await health()).persist.intervalS], [3, 300], '8j 重启后从新文件读回；间隔是默认的 300 秒');
  await stop();

  // ---- 9. 状态文件是旧版本的页面 JSON（第一次从没有落盘的版本换过来：切换脚本把旧实例的 ?json=1 原样存成了状态文件）----
  const nz = u => u.buckets.filter(b => b.n || b.failed), rowsOf = u => u.quota.rows.map(r => [r.key, r.model, r.relayGroup, r.calls, r.codes, r.slots]);
  fs.rmSync(STATE, { force: true }); write('state/d/state.json', before);          // 第 2 节重启前的那份 JSON：里面没有 v，是页面 JSON 的样子
  setConfig(ON); setTime('10:30:00'); await start();
  const j9 = await state(), b9 = j9.usage, b0 = before.usage;
  eq(j9.recent, before.recent, '9a 最近记录原样回来（页面 JSON 里新的在前，这里转回旧的在前）');
  eq([b9.total, b9.failed, b9.cost, b9.series.map(x => [x.group, x.calls, x.peak]), b9.upstreams.map(x => [x.name, x.calls])], [b0.total, b0.failed, b0.cost, b0.series.map(x => [x.group, x.calls, x.peak]), b0.upstreams.map(x => [x.name, x.calls])], '9b 按组、按上游的次数和峰值、失败次数都对得上');
  eq(b9.models.map(x => [x.model, x.calls, x.peak, x.fallbacks, x.tokens]), b0.models.map(x => [x.model, x.calls, x.peak, x.fallbacks, x.tokens]), '9c 按模型：次数、峰值、兜底、token 合计都对得上');
  eq(nz(b9).map(b => [b.at, b.n, b.failed, b.g, b.m, b.fb, b.tps]), nz(b0).map(b => [b.at, b.n, b.failed, b.g, b.m, b.fb, b.tps]), '9d 有数据的每一格逐格一样（次数、失败、各组 / 各模型 / 兜底、这一格的输出速率）');
  eq([b9.tokens, rowsOf(b9), b9.quota.total, b9.tps > 0 && b9.tpsOut > 0 && b9.tpsMs > 0], [b0.tokens, rowsOf(b0), b0.quota.total, true], '9e token 合计、额度限制（每个 key × 模型的次数、错误种类、每一格几次）对得上；速率的加权总数是按调用次数摊回去的，只看有没有');
  eq([j9.sessions.length, b9.models.length, b0.models.length], [before.sessions.length, b0.models.length, b0.models.length], '9f 会话的个数也回来了（页面 JSON 里只有每个会话的统计）');
  eq(j9.sessions, before.sessions, '9f2 会话统计逐格一样（顺序还是新的在前）；绑定页面 JSON 里没有，是按各自的最近记录补的（A 最后一条是会话分流到 glm-5.4 上的 → 绑 GLM；B → 绑 Flash）');
  ok(await until(() => fs.existsSync(STATE) && saved().v === 2 && saved().recent.length === 6), '9g 导入后 1 秒多就用状态格式（v2）把文件重写了一遍');
  const h9 = (await health()).persist;
  eq([h9.loadedBuild, h9.loadedAt !== null, h9.saves >= 1, h9.dirty], [BUILD, true, true, false], '9h health.persist：读回了、已经按状态格式存过盘');
  ok(await until(() => logText().includes('状态文件是旧版本的页面 JSON') && logText().includes('已转成统计：最近记录 6 条') && logText().includes('会话 2 个（统计原样回来；绑定按各自的最近记录补，其中 1 个在 GLM 上）')), '9i 日志里写明是从页面 JSON 转过来的、会话的统计和补出来的绑定');
  const pre9 = saved().sessions;
  eq([pre9.map(x => x[0]), pre9.map(binds), pre9.map(x => x[1].last)], [[B12, A12], [[[flash, flash, 'opencode', 'requested-model', '']], [[flash, glm, 'new-api', 'weekday-peak', '']]], [before.sessions[1].at, before.sessions[0].at]], '9i2 导入后写出的状态文件：两个会话都按 12 位的键存着（最久没活动的在前），补出来的绑定（B → Flash / opencode，A → GLM / new-api）和最后活动时间（= 统计里的）都在');
  await call({ id: A, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });   // A 的绑定补回来了：下一条请求照旧走 GLM；统计接着数，键换成完整的 64 位
  const j9s = await state(), rowA = j9s.sessions[0];
  eq([j9s.sessions.length, rowA.id, rowA.calls, rowA.upstream, j9s.sessions[1].id, j9s.sessions[1].calls], [2, A12, 4, 'new-api', B12, 1], '9j A 的下一条请求：还是 GLM，次数 3 → 4，还是同一行（会话摘要不变）；B 没来过，原样');
  await save();
  const st9 = saved(), sb9 = st9.sessions[0];
  eq([st9.sessions.length, st9.sessions.map(x => x[0]), binds(sb9), st9.sessions[1][1].bindings[0][1]], [2, [B12, digest(A)], [[flash, flash, 'opencode', 'requested-model', '']], glm], '9k 状态文件：A 已经换成完整的键、带着绑定（GLM）；B 还是 12 位的键、绑定（Flash）和统计都在');
  await stop(); setTime('10:31:00'); await start();
  const j9b = await state();
  eq([j9b.recent.slice(1), nz(j9b.usage).length, j9b.usage.total, j9b.sessions], [before.recent, nz(b0).length + 1, b0.total + 1, j9s.sessions], '9l 再重启一次：就是普通的状态文件了，数据都在（12 位键的会话也照样读回；最近记录多了 9j 那一条、用量多 1 次 = 多一格）');
  await call({ id: B, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });   // B 补的是 Flash、最后活动是 10:00：现在是高峰、空闲满 10 分钟，而且这段历史在安全点 → 照规则转 GLM
  const rowB = (await state()).sessions.find(s => s.id === B12);
  eq([rowB?.calls, rowB?.upstream], [2, 'new-api'], '9m B 的下一条请求来了：认出是同一个会话，统计接着数（1 → 2）；空闲满 10 分钟 + 安全点，照规则转 GLM');
  await save();
  eq(saved().sessions.map(x => [x[0], binds(x)]).sort((p, q) => p[0] < q[0] ? -1 : 1), [[digest(A), [[flash, glm, 'new-api', 'weekday-peak', '']]], [digest(B), [[flash, glm, 'new-api', 'weekday-peak', '']]]].sort((p, q) => p[0] < q[0] ? -1 : 1), '9n 这时两个会话在文件里都是完整的键、都绑在 GLM 上');

  // ---- 10. 补绑定的另外两种情况（第 9 节只覆盖了"最后一条记在 glm-5.4 上"）：说明里写着"GLM 全池限额，回到 Flash"的也算绑在 GLM 上；查不到记录的按 Flash 算 ----
  const X = randomUUID(), Y = randomUUID(), Z = randomUUID(), idOf = id => digest(id).slice(0, 12), t10 = Date.parse('2026-12-16T10:40:00+08:00');
  const st10 = (id, calls, at) => ({ id, calls, peak: 50000, drops: 0, lastDrop: null, averageMs: null, pending: null, at, model: flash, upstream: 'opencode', input: 50000, bytes: 90000 });
  const rec10 = (session, model, reason, at) => ({ session, upstream: model === glm ? 'new-api' : 'opencode', requested: flash, at, ms: 5, model, via: '', key: '', group: '', relayGroup: '', status: 200, switches: 0, reason, err: '', kb: 80, gz: 0, read: 0, ttfb: 0, tokens: null, tps: null, gen: 0 });
  fs.rmSync(STATE, { force: true }); write('state/d/state.json', { build: '2026-12-16b', started: new Date(t10 - 3600e3).toISOString(), now: t10, inFlight: 0, queued: 0, recentMax: 30, concurrency: { models: {}, keys: {}, upstreams: {} }, groups: [], colors: {}, palettes: {}, persist: null,
    usage: { hours: 24, step_min: 10, price: 0.01, total: 0, cost: 0, failed: 0, series: [], models: [], buckets: [], quota: { total: 0, rows: [] }, tokens: null, tps: null, tpsOut: 0, tpsMs: 0 },
    recent: [rec10(idOf(Z), flash, '', t10 - 1000), rec10(idOf(X), flash, 'GLM 全池限额，回到 Flash', t10 - 2000)], sessions: [st10(idOf(Z), 5, t10 - 1000), st10(idOf(X), 3, t10 - 4000), st10(idOf(Y), 9, t10 - 5000)] });   // 页面 JSON 里新的在前（最后活动由近到远）
  await stop(); setConfig(ON); setTime('10:40:00'); await start();                   // 周三 10:40 = 高峰窗口
  ok(await until(() => fs.existsSync(STATE) && saved().v === 2), '10a 导入后 1 秒多就用状态格式（v2）把文件重写了一遍');
  const f10 = saved().sessions, b10 = Object.fromEntries(f10.map(x => [x[0], binds(x)[0]?.[1]]));
  eq([f10.map(x => x[0]), b10], [[idOf(Y), idOf(X), idOf(Z)], { [idOf(Y)]: flash, [idOf(X)]: glm, [idOf(Z)]: flash }], '10a2 补出来的绑定：X 最后一条的说明是"GLM 全池限额，回到 Flash" → GLM；Z 是普通的 Flash → Flash；Y 查不到记录 → Flash（键都是 12 位的，顺序 = 最后活动由早到晚）');
  ok(logText().includes('会话 3 个（统计原样回来；绑定按各自的最近记录补，其中 1 个在 GLM 上）'), '10b 日志');
  await call({ id: X, messages: old, extra: { sample: [100, 20, 2000, 50] }, want: glm });
  await call({ id: Y, messages: fresh });                                              // Y 的这条长得像新会话（没有 assistant 回合），但它有统计、有补出来的绑定，不是新会话 → 不按新会话的规矩去 GLM，照 Flash 走
  await call({ id: Z, messages: old });                                                // Z 的历史在安全点，但空闲不到 10 分钟 → 还是 Flash
  const j10 = await state(), by = Object.fromEntries(j10.sessions.map(s => [s.id, [s.calls, s.upstream]]));
  eq([by[idOf(X)], by[idOf(Y)], by[idOf(Z)]], [[4, 'new-api'], [10, 'opencode'], [6, 'opencode']], '10c 下一条请求各走各的：X 还在 GLM 上；Y、Z 在 Flash 上（高峰期的新会话才去 GLM，这两个不是新的；既有 Flash 会话要空闲满 10 分钟才迁）；次数都接着数');
  await save();
  eq(saved().sessions.map(x => x[0]).sort(), [digest(X), digest(Y), digest(Z)].sort(), '10d 来过请求的会话都换成了完整的键');

  // ---- 10e. 24d cliId 与 priority 落盘重启保留 + 旧状态无 cliId/priority 兼容回退 12 位摘要 ----
  const prRes = await fetch(relay + '/__dashboard?priority=1', { method: 'POST', headers: { authorization: ADMIN, 'content-type': 'application/json' }, body: JSON.stringify({ session: idOf(X), priority: 1 }) });
  eq(prRes.status, 200, '10e 设置 X 优先级为 1');
  await save();
  const st10e = saved();
  const oldSt = st10e.sessions.find(s => s[0] === digest(Y));
  if (oldSt) { delete oldSt[1].priority; if (oldSt[2]) delete oldSt[2].cliId; }
  const oldRec = st10e.recent.find(r => r.session === idOf(Y));
  if (oldRec) delete oldRec.cliId;
  fs.writeFileSync(STATE, JSON.stringify(st10e));
  await stop(); setTime('10:42:00'); await start();
  const j10f = await state();
  const sx = j10f.sessions.find(s => s.id === idOf(X)), sy = j10f.sessions.find(s => s.id === idOf(Y));
  const rx = j10f.recent.find(r => r.session === idOf(X));
  const hs10f = await (await get('/__dashboard?tab=sessions')).text();
  eq([sx?.priority, sx?.cliId, rx?.cliId, sy?.priority, sy?.cliId], [1, X.toLowerCase(), X.toLowerCase(), undefined, undefined], '10f 重启后 X 的 priority=1 和 cliId（会话+最近记录）保留，旧会话 Y 无 cliId/priority 兼容读回');
  ok(hs10f.includes(`data-copy="${X.toLowerCase()}"`) && hs10f.includes(`>${X.toLowerCase().slice(0, 8)}</code>`) && hs10f.includes(`<code class="sid" title="会话摘要 ${idOf(Y)}`), '10g 页面上 X 展示 8 位 UUID+data-copy，无 cliId 的 Y 退回 12 位摘要');

  // ================= 19b C-08：关闭热重载 / 同端口重启 / 不同端口 / 损坏 v1 / 写失败重试 / UTC 跨日 =================
  console.log('=== 19b C-08 免费身份状态保护 ===');
  {
    const fx = await createGoFreeFixture('persist-c08');
    const nsId = 'synthetic-nonsuffix';
    const nsItem = { ...publicFree(nsId), go: { monthly_usage: null, training: false, zdr: false, free: true } };
    const stateDir = path.join(path.dirname(fx.persistFile), 'go-free-' + fx.port);
    const stateFile = path.join(stateDir, 'go-free-state.v1.json');
    try {
      fx.setClock('12:00:00', 19);
      fx.catalog = [nsItem, publicFree(GF_A)];
      await fx.boot({ waitEligible: 2 });
      const st0 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      eq([st0.version, st0.knownFreeIds.includes(nsId), Array.isArray(st0.knownFreeIds)], [1, true, true], '19b-C-08 状态文件 v1 记录已知免费 ID（含无后缀 synthetic-nonsuffix）');
      // 热关闭：不发现/不探测/不写盘，身份保护不丢，普通请求照常，外层链跳过关闭节点
      const beforeMtime = fs.statSync(stateFile).mtimeMs, beforeContent = fs.readFileSync(stateFile, 'utf8');
      fx.writeConfig({ go_free: { enabled: false } });
      const offOk = !!(await waitUntil(async () => (await fx.health()).routing?.goFree?.enabled === false, { timeoutMs: 6000, stepMs: 80 }));
      fx.resetHits();
      const rOff = await fx.refresh({ force: true });
      const rVoff = await fx.ask(GF_V), rPoff = await fx.ask(nsId), rGoff = await fx.ask(GF_GLM);
      await delay(300);
      eq([offOk, rOff.status, rVoff.status, rPoff.status, rGoff.status, fx.catalogHits.length, fx.probeHits.length, fx.hits.map(h => h.model), fs.readFileSync(stateFile, 'utf8') === beforeContent, fs.statSync(stateFile).mtimeMs === beforeMtime],
        [true, 409, 503, 503, 200, 0, 0, [GF_GLM], true, true], '19b-C-08a 热关闭：禁止发现/探针/写盘，V 与受保护无后缀 ID 503，普通 GLM 正常');
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 429, body: { error: { message: '[1308] quota exhausted' } } } : undefined);
      fx.resetHits();
      const rChainOff = await fx.ask(GF_GLM, { session: randomUUID() });
      eq([rChainOff.status, fx.seq()], [200, ['main/' + GF_GLM, 'main/' + GF_KIMI]], '19b-C-08b 关闭时外层链跳过免费节点，Kimi 正常兜底');
      fx.behavior = null;
      await fx.boot({ over: { go_free: { enabled: false } } });
      fx.resetHits();
      const rRestartV = await fx.ask(GF_V), rRestartP = await fx.ask(nsId), rRestartG = await fx.ask(GF_GLM);
      eq([rRestartV.status, rRestartP.status, rRestartG.status, fx.catalogHits.length, fx.probeHits.length, fx.seq()], [503, 503, 200, 0, 0, ['main/' + GF_GLM]], '19b-C-08c 同端口关闭重启：曾识别无后缀免费 ID 仍 503，普通 GLM 正常，0 发现/探针');
      // 不同端口首次启动：共享同一状态根目录，但端口不同不互读
      const fx2 = await createGoFreeFixture('persist-c08-other');
      try {
        fx2.setClock('12:00:00', 19);
        await fx2.boot({ over: { persist_file: fx.persistFile, go_free: { enabled: false } } });
        fx2.resetHits();
        const rOtherP = await fx2.ask(nsId), rOtherG = await fx2.ask(GF_GLM);
        eq([rOtherP.status, rOtherG.status, fx2.catalogHits.length, fx2.probeHits.length, fx2.seq()], [200, 200, 0, 0, ['main/' + nsId, 'main/' + GF_GLM]], '19b-C-08d 不同端口首次启动不互读别的端口状态：无后缀 ID 未被当作受保护身份（透传主站），0 发现/0 探针');
      } finally { await fx2.close(); }
      // 关闭且无历史文件：不新建状态目录/文件
      const fx3 = await createGoFreeFixture('persist-c08-new');
      try {
        fx3.setClock('12:00:00', 19);
        await fx3.boot({ over: { go_free: { enabled: false } } });
        await delay(300);
        const dir3 = path.join(path.dirname(fx3.persistFile), 'go-free-' + fx3.port);
        eq([fs.existsSync(dir3), fx3.catalogHits.length, fx3.probeHits.length], [false, 0, 0], '19b-C-08e 关闭且无历史文件：不新建状态目录/文件、不探测');
      } finally { await fx3.close(); }
      // 损坏 v1
      const fx4 = await createGoFreeFixture('persist-c08-corrupt');
      try {
        fx4.setClock('12:00:00', 19);
        const sd4 = path.join(path.dirname(fx4.persistFile), 'go-free-' + fx4.port), sf4 = path.join(sd4, 'go-free-state.v1.json');
        fs.mkdirSync(sd4, { recursive: true }); fs.writeFileSync(sf4, '{bad v1');
        fx4.catalog = [publicFree(GF_A)];
        await fx4.boot({ waitEligible: null });
        await waitUntil(async () => { const g = (await fx4.health()).routing?.goFree; return g && !g.refreshing && g.state === 'blocked'; }, { timeoutMs: 8000, stepMs: 50 });
        fx4.resetHits();
        const rMystery = await fx4.ask('mystery-model'), rG4 = await fx4.ask(GF_GLM), h4 = await fx4.health();
        eq([rMystery.status, rMystery.headers.get('x-relay-proxy-reject'), rG4.status, fx4.hits.map(h => h.model), fx4.probeHits.length, h4.routing.goFree.eligibleCount, h4.routing.goFree.lastErrorCode, fs.readFileSync(sf4, 'utf8')],
          [503, 'go-free-state-corrupt', 200, [GF_GLM], 0, 0, 'state-corrupt', '{bad v1'], '19b-C-08f 损坏 v1：明确告警、禁探针/禁新增放行、未知无后缀模型 503、已注册普通模型可用、不覆盖损坏文件');
        fs.writeFileSync(sf4, JSON.stringify({ version: 1, knownFreeIds: [nsId], probeDayUtc: '2026-12-19', probeUsed: 2 }) + '\n');
        await fx4.boot({ over: { go_free: { enabled: false } } });
        fx4.resetHits();
        const rRestored = await fx4.ask(nsId);
        eq([rRestored.status, fx4.hits.length], [503, 0], '19b-C-08g 恢复已验证备份并重启：受保护无后缀 ID 重新被拦截');
      } finally { await fx4.close(); }
      // 原子写失败再成功：失败不发布，重试落盘后才准入
      const fx5 = await createGoFreeFixture('persist-c08-writefail');
      try {
        fx5.setClock('12:00:00', 19);
        const sd5 = path.join(path.dirname(fx5.persistFile), 'go-free-' + fx5.port), sf5 = path.join(sd5, 'go-free-state.v1.json'), tmpBlocker = path.join(sd5, '.syncthing.go-free-state.v1.json.tmp');
        fs.mkdirSync(tmpBlocker, { recursive: true });
        fx5.catalog = [nsItem];
        await fx5.boot({ waitEligible: null });
        await waitUntil(async () => { const g = (await fx5.health()).routing?.goFree; return g && !g.refreshing; }, { timeoutMs: 8000, stepMs: 50 });
        fx5.resetHits();
        const rFailPin = await fx5.ask(nsId), hFail = await fx5.health();
        eq([hFail.routing.goFree.eligibleCount, rFailPin.status >= 400, fx5.hits.length, fx5.probeHits.length, fs.existsSync(sf5)], [0, true, 0, 0, false], '19b-C-08h 状态原子写失败：新 ID 不发布、准入 0、不探测/不发送、未落盘');
        fs.rmSync(tmpBlocker, { recursive: true, force: true });
        await fx5.refresh(); await fx5.waitEligible(1);
        fx5.resetHits();
        const rOkPin = await fx5.ask(nsId);
        const st5 = JSON.parse(fs.readFileSync(sf5, 'utf8'));
        eq([rOkPin.status, fx5.seq(), st5.knownFreeIds.includes(nsId)], [200, ['go/' + nsId], true], '19b-C-08i 写失败后下轮重试落盘成功才发布准入：synthetic-nonsuffix 200 且状态文件包含');
      } finally { await fx5.close(); }
      // UTC 跨日预算
      const fx6 = await createGoFreeFixture('persist-c08-utc');
      try {
        fx6.setClock('12:00:00', 19);
        fx6.catalog = [publicFree(GF_A), publicFree(GF_B), publicFree(GF_C)];
        await fx6.boot({ over: { go_free: { probe_top: 2, probe_daily_limit: 2 } }, waitEligible: 2 });
        const h61 = await fx6.health(), probes1 = fx6.probeHits.length;
        await fx6.refresh();
        const h62 = await fx6.health(), probes2 = fx6.probeHits.length;
        eq([h61.routing.goFree.probeUsed, probes1, h62.routing.goFree.probeUsed, probes2], [2, 2, 2, 2], '19b-C-08j 同一 UTC 日探针日预算 2：已用 2 后刷新不再探测');
        fx6.setClock('08:00:00', 20);
        await fx6.refresh();
        const h63 = await fx6.health(), probes3 = fx6.probeHits.length;
        eq([h63.routing.goFree.probeUsed, probes3 > probes2, h63.routing.goFree.eligibleCount >= 3], [1, true, true], '19b-C-08k UTC 跨日后日预算重置：新一天可再探测（已用 1 次）并恢复候选');
      } finally { await fx6.close(); }
    } finally { await fx.close(); }
  }
  // 19d-C-02 第一次见到就缺价的无后缀 ID：写失败仍保护，重试后同端口关闭重启仍保护。
  {
    const fx = await createGoFreeFixture('19d-identity-persist');
    try {
      fx.setClock('12:00:00');
      const id = 'first-no-price', item = publicFree(id);
      item.go.free = true;
      delete item.cost;
      const dir = path.join(path.dirname(fx.persistFile), 'go-free-' + fx.port);
      const file = path.join(dir, 'go-free-state.v1.json');
      const blocker = path.join(dir, '.syncthing.go-free-state.v1.json.tmp');
      fs.mkdirSync(blocker, { recursive: true });
      const healthy = 'valid-after-write';
      fx.setCatalog([item, { ...publicFree(healthy), go: { free: true, monthly_usage: null } }]);
      await fx.boot();
      const settled = async () => waitUntil(async () => fx.catalogHits.length > 0 && !(await fx.health()).routing.goFree.refreshing);
      eq([!!await settled(), (await fx.ask(id)).status, fx.seq(), fx.probeHits.length, fs.existsSync(file)], [true, 403, [], 0, false], '19d-C-02 缺价并且写失败，仍本地拦截');
      fs.rmdirSync(blocker);
      fx.catalogStatus = 500;
      await fx.refresh();
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const retry = await fx.ask(healthy);
      eq([state.version, state.knownFreeIds, retry.status, retry.headers.get('x-relay-proxy-reject'), fx.probeHits.length],
        [1, [id, healthy], 503, 'go-free-state-write-failed', 0], '19d-C-02 重试保存缺价身份，目录失败时仍不能复用旧资格');
      fx.catalogStatus = 200;
      fx.setClock('12:02:00');
      await fx.refresh();
      eq([fx.probeHits.map(p => p.model), (await fx.ask(healthy)).status, fx.seq()], [[healthy], 200, ['go/' + healthy]], '19d-C-02 新目录新探针恢复资格');
      await fx.boot({ over: { go_free: { enabled: false } } });
      eq([(await fx.ask(id)).status, fx.seq(), fx.probeHits.length, fx.catalogHits.length], [503, [], 0, 0], '19d-C-02 关闭重启仍保护从未取得调用资格的 ID');
      await fx.stop();
      const ids = Array.from({ length: 4096 }, (_, i) => 'known-' + i);
      fs.writeFileSync(file, JSON.stringify({ ...state, knownFreeIds: ids }));
      fx.setCatalog([{ ...publicFree(id), go: { free: true, monthly_usage: null } }]);
      await fx.boot();
      eq([!!await settled(), (await fx.ask(id)).status, fx.seq(), fx.probeHits.length,
        JSON.parse(fs.readFileSync(file, 'utf8')).knownFreeIds.join() === ids.join()], [true, 503, [], 0, true], '19d-C-02 历史满 4096，拒绝新增且不驱逐旧身份');
      await fx.boot({ over: { go_free: { enabled: false } } });
      eq([(await fx.ask(id)).status, (await fx.ask(GF_GLM)).status, fx.seq()], [503, 200, ['main/' + GF_GLM]], '19d-C-02 超限关闭重启保护未知身份，静态普通模型仍服务');
    } finally { await fx.close(); }
  }
} catch (e) {
  console.error('FAIL ' + (e && e.message ? e.message.split('\n').slice(0, 14).join('\n') : e));
  process.exitCode = 1;
} finally {
  await stop(); mock.close(); mock.closeAllConnections();
  if (!process.exitCode) fs.rmSync(root, { recursive: true, force: true });   // 全过才清；没过时留着目录方便看日志和状态文件
}
console.log(`PASS ${n} checks（build ${BUILD}）`);
