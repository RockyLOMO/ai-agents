// 设置对话框 / 夜间规则 / 页面刷新间隔 / 会话备注 / 页面改名（2026-12-16h）的套件。本地假上游（同一个假上游，/go/ 开头的算 OpenCode）、独立时钟（文件控制）、内存会话，
// 不连接任何真实服务。脚本副本里只换两处：把"哪个上游是 OpenCode Go"和官方额度的网址指到假上游（第 12 段要看官方额度的标签）。
// 覆盖：① 默认值、页面改名、"设置"按钮和对话框的骨架、JSON / 健康检查里的新字段；② 夜间规则（默认 23:00–08:59）：改发 OpenCode、模型换成 deepseek-v4.1-flash、
//       边界时刻、不在许可名单 / 不是 Anthropic 格式的请求回 503、OpenCode 挂了也不回 New API；③ 时段的几种写法（当天内、跨零点、全天）和开关，热加载；
//       ④ 夜间规则优先于会话分流和强制模型，时段过了原样恢复；⑤ 时段内不探测 key 清单；⑥ 没有 opencode 上游时规则不生效；⑦ 设置的保存和校验（白名单、写回配置文件、
//       注释项保留、非法值不写、选 key 的策略和时长、各分组的组间权重（写回 key 池文件）、命令行覆盖、model_upstreams 要重启、口令、请求体大小）；⑧ 刷新间隔跟代理走（无头 Edge）；⑨ 设置对话框（无头 Edge）；
//       ⑩ 会话备注的页面（无头 Edge）；⑪ 会话备注的接口和持久化；⑫ 官方额度的标签（更新中… / 更新失败）。
// 用法：在任务临时目录设置 RELAY_TEST_DIR，在 scripts 下执行 node test_settings.mjs（约 80 秒，端口随机）。全过才自己清掉临时目录。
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
import vm from 'node:vm';
import { copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法
import { createGoFreeFixture, publicFree, GF_A, GF_GLM, GF_V } from './lib/go-free-19b-kit.mjs';

const scratch = process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', 'relay-retry-proxy');   // 任务临时目录（没设 RELAY_TEST_DIR 就是 %TEMP%\ai\relay-retry-proxy）
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'settings-'));
const write = (f, v) => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };
const fwd = p => p.replace(/\\/g, '/');
const flash = 'deepseek-v4.1-flash', glm = 'glm-5.4', kimi = 'kimi-k3', m4 = 'minimax-m4', BUILD = '2026-12-25c', AGENT = 'claude-cli/2.1.347 (external, sdk-cli)';
const sha = s => createHash('sha256').update(s).digest('hex'), sid = uuid => sha(uuid.toLowerCase()).slice(0, 12);
const hits = [], probes = [], mode = { go: 'up', glm: 'up', usage: 'ok' };
const advertised = ['glm-5.4', 'kimi-k3'];
const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const site = req.url.startsWith('/go/') ? 'opencode' : 'new-api';
  if (req.headers['x-relay-proxy-probe']) {                // 代理的探测：问分组的小请求必须带 content-type: application/json（否则回 400），问模型清单的回 advertised
    if (req.method === 'GET' && /\/v1\/models$/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: advertised.map(id => ({ id })) })); return; }
    if (req.method === 'POST' && !/^application\/json/i.test(String(req.headers['content-type'] || ''))) { res.writeHead(400); res.end('{"error":{"message":"missing content-type"}}'); return; }
    probes.push({ site, uri: req.url });                   // 问分组的那一个记下来（⑤ 要看时段内有没有探测）
    res.end('{}'); return;
  }
  if (req.method === 'GET' && /\/v1\/usage$/.test(req.url)) {   // 官方额度（OpenCode Go）：正常回三个窗口，mode.usage = 'fail' 时回 500
    if (mode.usage === 'ok') {
      const meter = { percent: 10, resetsAt: new Date(Date.now() + 3600e3).toISOString(), status: 'ok' };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ usage: { rolling: meter, weekly: meter, monthly: meter } }));
    } else { res.writeHead(500); res.end('boom'); }
    return;
  }
  if (req.method === 'GET' && /\/inference\/go\/v1\/models$/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"object":"list","data":[]}'); return;
  }
  let body = {}; try { body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(Buffer.concat(chunks)) : Buffer.concat(chunks)); } catch { body = {}; }   // 不是 JSON 的请求体（OpenAI 格式的、GET）按空的算
  hits.push({ site, uri: req.url, method: req.method, model: body.model, auth: req.headers.authorization });
  if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
  if (site === 'opencode' ? mode.go === 'down' : body.model === glm && mode.glm === 'down') { res.writeHead(429); res.end('[1308] quota'); return; }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ model: body.model, usage: { input_tokens: 10, output_tokens: 2 } }));
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const free = http.createServer().listen(0, '127.0.0.1');
await once(free, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port, port = free.address().port, relay = 'http://127.0.0.1:' + port;
free.close();
// 脚本副本：只换两处（"哪个上游是 OpenCode Go" 和官方额度的网址），让它指向假上游。两处各在哪个文件里由 copyBuild 找：哪个文件里有这个字样就改哪个（入口和 core\ 里的模块都可能）
const SWAPS = [["d.url.origin === 'https://opencode.ai'", () => 'd.url.origin === ' + JSON.stringify(base)], ["'https://opencode.ai/inference/go/v1/usage'", () => JSON.stringify(base + '/go/v1/usage')]], seen = [0, 0];
const script = copyBuild(root, { entryName: 'proxy.mjs', patch: text => {
  let s = text;
  SWAPS.forEach(([a, b], i) => { const n = s.split(a).length - 1; seen[i] += n; if (n) s = s.replace(a, b); });   // 这两处在整个 build 里各只允许出现一次：出现两次的话说明有平行的实现，改了一处漏一处
  return s;
} });
assert.deepEqual(seen, [1, 1], '脚本里找不到（或者不止一处）要换的两处');
{ // 页面脚本先做一次语法检查（它是 String.raw 里的一段文字，node --check 查不到它；括号多一个少一个，整个页面的脚本都不会跑）
  const a = fs.readFileSync(script, 'utf8'), i = a.indexOf('const PAGE_JS = String.raw`<script>'), body = a.slice(i + 'const PAGE_JS = String.raw`'.length, a.indexOf('</script>`;', i)).replace(/^<script>/, '');
  let jsErr = '';
  try { new vm.Script(body, { filename: 'page.js' }); } catch (e) { jsErr = e.message + ' @ ' + (/page\.js:(\d+)/.exec(e.stack) || [])[0]; }
  assert.equal(jsErr, '', '页面脚本有语法错误：' + jsErr);
}
const pc = write('clock.cjs', "const fs=require('fs'); Date.now=()=>Number(fs.readFileSync(__dirname+'/now','utf8'))");   // 假时钟：now 文件里写的是毫秒时间戳
const clock = (day, hm) => Date.parse('2026-12-' + day + 'T' + hm + '+08:00');   // day '16' = 周三，'17' = 周四，'18' = 周五
const setTime = (day, hm) => write('now', String(clock(day, hm)));
const addTime = ms => write('now', String(Number(fs.readFileSync(path.join(root, 'now'), 'utf8')) + ms));   // 假时钟往前拨
const USER = 'tester', PW = 's3cret', ADMIN = { authorization: 'Basic ' + Buffer.from(USER + ':' + PW).toString('base64') };   // 管理口令：2026-12-17 起管理端点一律要（本机也一样），所以这一套从头就配着
const statePath = fwd(path.join(root, 'state', 'relay-proxy-state.json'));
const config = { _test_comment: '注释项：留着别动', upstream: base, port, host: '127.0.0.1', max_concurrent: 0, claude_session_routing: true, retry_waits_ms: [], fallback_error_pattern: '1308', fallback_cooldown_ms: 60000, fallback_probe_ms: 30000,
  fallbacks: { 'minimax-m4': [glm, kimi], 'kimi-k3': glm },
  key_pool_file: fwd(write('main.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] })),
  model_upstreams: { opencode: { base_url: base + '/go', models: [flash], token_file: fwd(write('go.token', 'alternate-1234')) } },
  recent_page_user: USER, recent_page_pass_sha256: sha(USER + ':' + PW) };
const cfgFile = path.join(root, 'relay-proxy.config.json'), poolFile = config.key_pool_file;
const handWrite = cfg => write('relay-proxy.config.json', cfg);   // 手改配置文件（不走设置接口）
handWrite(config);
let child;
const raw = (method, p, { headers = {}, body = '', port: p2 = port } = {}) => new Promise((res, rej) => {   // 原样发一个 HTTP 请求（能自己定 Host 头：模拟"经入口进来"的那种请求）
  const r = http.request({ host: '127.0.0.1', port: p2, method, path: p, headers: { ...ADMIN, ...headers } }, q => { const cs = []; q.on('data', c => cs.push(c)); q.on('end', () => res({ status: q.statusCode, body: Buffer.concat(cs).toString('utf8'), h: q.headers })); });
  r.on('error', rej); r.end(body);
});
const get = async p => (await raw('GET', p)).body;
const state = async () => JSON.parse(await get('/__relay_proxy_recent?json=1'));
const health = async () => JSON.parse(await get('/__relay_proxy_health'));
const html = tab => get('/__relay_proxy_recent?tab=' + tab);
const page = () => get('/__relay_proxy_recent');
const ajax = async tab => JSON.parse(await get('/__relay_proxy_recent?ajax=1&tab=' + tab));
const json = o => JSON.stringify(o);
const parse = r => { try { return { status: r.status, j: JSON.parse(r.body), body: r.body }; } catch { return { status: r.status, j: null, body: r.body }; } };
const getSettings = async (headers = {}) => parse(await raw('GET', '/__relay_proxy_recent?settings=1', { headers }));
const setPost = async (patch, headers = {}) => parse(await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json', ...headers }, body: typeof patch === 'string' ? patch : json(patch) }));
const notePost = async (session, note, headers = {}) => parse(await raw('POST', '/__relay_proxy_recent?note=1', { headers: { 'content-type': 'application/json', ...headers }, body: json(note === undefined ? { session } : { session, note }) }));
const forcePost = async (session, model) => parse(await raw('POST', '/__relay_proxy_recent?force=1', { headers: { 'content-type': 'application/json' }, body: json({ session, model }) }));
const cfgText = () => fs.readFileSync(cfgFile, 'utf8'), cfgObj = () => JSON.parse(cfgText());
const tmpLeft = () => fs.readdirSync(root).filter(f => /\.tmp$/.test(f));
const save = () => raw('POST', '/__relay_proxy_recent?save=1', { headers: { 'content-type': 'application/json' }, body: '{}' });   // 2026-12-17 起 ?save=1 只认 POST
const resetCool = () => raw('POST', '/__relay_proxy_recent?reset=1', { headers: { 'content-type': 'application/json' }, body: '{}' });   // 清空熔断：这一套的假时钟会在各段之间往回拨，之前留下的冷却（按时刻算）不会再自己到期；2026-12-17 起全在熔断时是直接回错、不再强制试
async function start(args = []) {
  child = spawn(process.execPath, ['--require', pc, script, ...args], { windowsHide: true, stdio: 'inherit' });
  for (let i = 0; i < 150; i++) { try { if ((await health()).build === BUILD) return; } catch { /* 还没起来 */ } await delay(40); }
  throw Error('proxy startup failed');
}
async function stop() { if (child?.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } }
async function restart(args) { await stop(); await start(args); }
async function waitOk(f, ms = 5000) { for (let t = 0; t < ms; t += 80) { if (await f().catch(() => false)) return true; await delay(80); } return false; }   // 等一个条件成立（热加载最多 2 秒）
const repool = async () => { write('main.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client', 'client2'] }); for (let i = 0; i < 60; i++) { if ((await health()).keyPool.allowCount === 2) return; await delay(100); } throw Error('pool reload timeout'); };
const remote = { host: 'relay.example' }, auth = pw => ({ authorization: 'Basic ' + Buffer.from(USER + ':' + pw).toString('base64') });
const fresh = [{ role: 'user', content: 'hello' }, { role: 'system', content: '# Environment' }];   // 真实 Claude Code 的第一条请求有两条消息：user、system；之后才出现 assistant
const old = [...fresh, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }];
async function call(id, model = flash, { count = false, agent = AGENT, key = 'client', messages = fresh, p = '' } = {}) {
  const n = hits.length;
  const res = await fetch(relay + '/v1/messages' + (count ? '/count_tokens' : '') + p + '?beta=true', { method: 'POST', headers: { 'user-agent': agent, 'content-type': 'application/json', authorization: 'Bearer ' + key, ...(id ? { 'x-claude-code-session-id': id } : {}) }, body: JSON.stringify({ model, messages, max_tokens: 16 }) });
  const text = await res.text(); await delay(30);
  return { status: res.status, h: res.headers, sent: hits.slice(n), text, j: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const lastRec = async () => (await state()).recent[0];
const sessionOf = (j, id) => j.sessions.find(s => s.id === sid(id));
const rowOf = (h, id) => { const m = new RegExp('<td class="nc" data-sid="' + sid(id) + '" data-note="([^"]*)">([\\s\\S]*?)</td><td>').exec(h); return m ? { note: m[1], inner: m[2] } : null; };
const nightRow = h => /<span class="sk">夜间规则<\/span><span class="sv">([\s\S]*?)<\/span><\/span>/.exec(h)?.[1] || '';
const esc10 = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + String(detail).split(PW).join('<pw>').slice(0, 700) + ')' : ''}`); };
const eq = (a, b) => json(a) === json(b);

try {
  setTime('16', '20:00');
  await start();
  await waitOk(async () => (await health()).keyPool.keys.some(k => k.models));

  console.log('=== 1 默认值；页面改名；"设置"按钮和对话框的骨架；JSON / 健康检查里的新字段 ===');
  const h0 = await health(), j0 = await state(), p0 = await page(), s0 = await html('sessions'), setPage0 = await html('settings'), a0 = await ajax('usage'), g0 = await getSettings();
  check('1a 健康检查：build 2026-12-17f；refreshS 默认 10；night 是默认的那一份（开着、23:00–08:59、此刻 20:00 不在时段内、模型 deepseek-v4.1-flash、upstream opencode；2026-12-17 起多了宽限 300 秒和跨模型策略 aggressive）；policy / sessions 上限 / 资源预算也在', h0.build === BUILD && h0.refreshS === 10 && eq(h0.night, { enabled: true, from: '23:00', to: '08:59', active: false, model: flash, upstream: 'opencode', graceSeconds: 300, policy: 'aggressive' }) && h0.policy === 'aggressive' && eq(h0.sessions, { max: 50, ttlMinutes: 4320, count: 0, overflow: 0 }) && h0.keyPool.pick === 'session-sticky', json([h0.build, h0.refreshS, h0.night, h0.sessions]));
  check('1b 整份 JSON：顶上有 refreshS = 10、night（同上）、notes（有备注的会话，现在是没有）', j0.build === BUILD && j0.refreshS === 10 && j0.night.enabled === true && j0.night.active === false && eq(j0.notes, {}), json([j0.refreshS, j0.night, j0.notes]));
  check('1c 页面改名：标题和页头都是「relay-hub 中转看板」，不再有「relay-retry-proxy 查询」；页头写「每 10 秒自动刷新」', /<title>relay-hub 中转看板<\/title>/.test(p0) && p0.includes('<h1>relay-hub 中转看板</h1>') && !p0.includes('relay-retry-proxy 查询') && p0.includes('（每 10 秒自动刷新）') && !p0.includes('每 5 秒自动刷新'), '');
  const ids = ['s_free', 's_refresh', 's_night', 's_from', 's_to', 's_route', 's_force', 's_idle', 's_pick', 's_policy', 's_hold', 's_conc_mode', 's_conc_boost', 's_conc_wait', 's_conc_overflow', 's_conc_idle', 's_fb_add', 's_fb_list', 's_groups', 's_json', 's_msg', 'dreset', 'dsave', 's_nm', 's_nstat'];
  check('1d 顶部精简实时区、分段快捷按钮与 5 个 tab（含「设置」tab）；?tab=settings 包含全部设置控件', p0.includes('<div class="rt-strip">') && p0.includes('id="up_tog"') && p0.includes('<div class="acts" role="group" aria-label="快捷操作">') && p0.includes('<a href="?tab=settings">设置</a>') && !p0.includes('id="gear"') && !p0.includes('<dialog id="dlg"') && ids.every(id => setPage0.includes(`id="${id}"`)) && setPage0.includes(`<option value="session-sticky">会话粘住</option><option value="sticky">最小时长</option>`) && !setPage0.includes(`<option value="random">`) && setPage0.includes('<select id="s_policy"><option value="aggressive">aggressive（尽量切）</option><option value="compatible">compatible</option><option value="strict">strict</option></select>') && setPage0.includes('<h4>New API 分组里的 key</h4>') && setPage0.includes('<h4>New API 各分组的负载<span class="dim">组间权重 · 按比例分担</span></h4>') && p0.includes(`window.__rb="${BUILD}";window.__ri=10</script>`), ids.filter(id => !setPage0.includes(`id="${id}"`)).join(','));
  check('1e 页头多了一行「夜间规则」：未到时段 · 23:00–08:59 · New API 的请求改发 deepseek-v4.1-flash', nightRow(p0) === '未到时段 · 23:00–08:59 · New API 的请求改发 <b>deepseek-v4.1-flash</b>', nightRow(p0));
  check('1f 官方额度的标签：页面里不再有「旧数据」；有「更新中…」用的样式', !p0.includes('旧数据') && p0.includes('em.upd{color:var(--dim)}'), '');
  check('1g ajax 的 JSON 带 refreshS = 10 和 notes', a0.refreshS === 10 && eq(a0.notes, {}) && a0.tab === 'usage' && typeof a0.head === 'string', json([a0.refreshS, a0.notes]));
  check('1h 「会话」tab：14 列（含「优先级」）；「会话 ID」表头的说明里讲了 ✎；小标题里提了备注和优先级', (s0.match(/<th[ >]/g) || []).length === 14 && s0.includes('>优先级</th>') && s0.includes('<th title="Claude CLI Session ID（x-claude-code-session-id）前 8 位') && s0.includes('· 倒数第二列可调并发优先级 · 最后一列可以强制模型 · 会话 ID 后面的 ✎ 可以写备注</span></h2>'), '');
  check('1i 设置页里"New API 分组里的 key"那一块：策略下拉框两项（会话粘住 / 最小时长）和时长输入框', setPage0.includes('<h4>New API 分组里的 key</h4><div class="fline"><label class="fld">组内选 key 的策略 <select id="s_pick">') && setPage0.includes('<label class="fld">最小时长 <input id="s_hold" type="number" min="1" max="86400" step="1"> 秒</label>'), '');
  check('1j GET ?settings=1：刷新 10、夜间规则默认、会话三项（分流开、强制开、空闲 10 分钟）、分组里选 key 的策略（会话粘住、300 秒；2026-12-17 起默认是 session-sticky）、并发限流（adaptive、90 秒、超发 2、溢出关、空闲 5 分钟）、跨模型策略 aggressive、restartNeeded 否、文件名；routing 只列配置里有的白名单项', g0.status === 200 && g0.j.refreshS === 10 && eq(g0.j.night, h0.night) && eq(g0.j.session, { routing: true, force: true, idleMinutes: 10 }) && eq(g0.j.pool, { pick: 'session-sticky', holdSeconds: 300 }) && eq(g0.j.concurrent, { mode: 'adaptive', queueTimeoutS: 90, boost: 2, overflowFallback: false, overflowIdleMinutes: 5 }) && g0.j.policy === 'aggressive' && eq(g0.j.groups, [{ group: 'a', weight: null, keys: 1, note: '', share: 100 }]) && g0.j.groupsHtml.includes('<input class="gw" data-g="a" type="number" min="0" max="1000" step="1" value="" placeholder="1"') && !g0.j.groupsHtml.includes('已停用') && g0.j.restartNeeded === false && g0.j.file === 'relay-proxy.config.json' && eq(Object.keys(g0.j.routing).sort(), ['fallback_cooldown_ms', 'fallback_error_pattern', 'fallback_probe_ms', 'fallbacks', 'model_upstreams', 'retry_waits_ms']) && eq(g0.j.routing.fallbacks, config.fallbacks) && eq(g0.j.routing.model_upstreams, config.model_upstreams) && eq(g0.j.cli, []), g0.body);
  check('1k routing 里没有口令的哈希、key 池 / 令牌文件的路径、上游地址、端口、注释项这些不该给页面的', ['recent_page_pass_sha256', 'recent_page_user', 'key_pool_file', 'upstream', 'port', 'host', '_test_comment', 'log_file'].every(k => !(k in g0.j.routing)) && !g0.body.includes('_test_comment') && !/pass_sha256|"upstream":"http/.test(g0.body), '');

  console.log('=== 2 夜间规则（默认 23:00–08:59）：改发 OpenCode；边界；不转发的几种；OpenCode 挂了也不回 New API ===');
  setTime('16', '22:59:59');
  const b1 = await call(null, glm);
  check('2a 22:59:59 还不在时段内：glm-5.4 照旧发 New API（用池子的 key），记录里没有夜间规则的标记', b1.status === 200 && b1.sent.length === 1 && b1.sent[0].site === 'new-api' && b1.sent[0].model === glm && b1.sent[0].auth === 'Bearer main-1234' && !(await lastRec()).night && b1.h.get('x-relay-proxy-upstream') === 'new-api', json(b1.sent));
  check('2a2 「调用」tab：「会话 ID」表头的说明里讲了备注（有记录以后才有表头）', (await html('recent')).includes('后面灰色的是这个会话的备注（在“会话”tab 的会话 ID 后面点 ✎ 写）">会话 ID</th>'), '');
  setTime('16', '23:00:00');
  const b2 = await call(null, glm), l2 = await lastRec(), h2 = await health(), r2 = await html('recent'), p2 = await page();
  check('2b 23:00:00 起生效：glm-5.4 的请求改发 OpenCode，请求体里的模型换成 deepseek-v4.1-flash（用 OpenCode 的 token）；响应头 x-relay-proxy-model / x-relay-proxy-upstream 写明', b2.status === 200 && b2.sent.length === 1 && b2.sent[0].site === 'opencode' && b2.sent[0].uri === '/go/v1/messages?beta=true' && b2.sent[0].model === flash && b2.sent[0].auth === 'Bearer alternate-1234' && b2.h.get('x-relay-proxy-model') === flash && b2.h.get('x-relay-proxy-upstream') === 'opencode', json(b2.sent));
  check('2c 最近记录：要的是 glm-5.4、实际发的是 deepseek-v4.1-flash、上游 opencode、night = 1（普通请求）；「调用」tab 的说明里写「glm-5.4 → deepseek-v4.1-flash（夜间规则）」', l2.night === 1 && l2.requested === glm && l2.model === flash && l2.upstream === 'opencode' && !l2.forced && r2.includes('glm-5.4 → deepseek-v4.1-flash（夜间规则）'), json(l2));
  check('2d 健康检查 / JSON / 页头都说"生效中"', h2.night.active === true && (await state()).night.active === true && nightRow(p2) === '<b>生效中</b> · 23:00–08:59 · New API 的请求改发 <b>deepseek-v4.1-flash</b>', nightRow(p2));
  const b3 = await call(null, glm, { count: true });
  check('2e count_tokens 也一样：发 OpenCode 的 /go/v1/messages/count_tokens，模型换成 deepseek-v4.1-flash', b3.status === 200 && b3.sent[0].site === 'opencode' && b3.sent[0].uri === '/go/v1/messages/count_tokens?beta=true' && b3.sent[0].model === flash, json(b3.sent));
  const b4 = await call(null, flash);
  check('2f 本来就走 OpenCode 的 Flash 不受影响：还是 Flash，记录里没有夜间规则的标记，也不加 x-relay-proxy-model 头', b4.status === 200 && b4.sent[0].site === 'opencode' && b4.sent[0].model === flash && (await lastRec()).night === 0 && b4.h.get('x-relay-proxy-model') === null, json(b4.sent));
  const b5 = await call(null, m4);
  check('2g minimax-m4（兜底链 glm-5.4 → kimi-k3）的请求也直接发 OpenCode：只发了一次，没有先去试 New API', b5.status === 200 && b5.sent.length === 1 && b5.sent[0].site === 'opencode' && b5.sent[0].model === flash, json(b5.sent));
  check('2h 从 23:00 到现在，New API 一次都没被调用', !b2.sent.concat(b3.sent, b4.sent, b5.sent).some(s => s.site === 'new-api'), '');
  setTime('17', '08:59:59');
  const b6 = await call(null, glm);
  check('2i 第二天 08:59:59 还在时段内（结尾那一分钟算在内）：改发 OpenCode', b6.sent[0].site === 'opencode' && b6.sent[0].model === flash && (await lastRec()).night === 1, json(b6.sent));
  setTime('17', '09:00:00');
  const b7 = await call(null, glm);
  check('2j 09:00:00 出了时段：glm-5.4 又发 New API，记录里没有标记', b7.sent[0].site === 'new-api' && b7.sent[0].model === glm && (await lastRec()).night === 0 && b7.h.get('x-relay-proxy-upstream') === 'new-api', json(b7.sent));
  setTime('16', '23:30');
  mode.go = 'down';
  const b8 = await call(null, glm), n8h = hits.length;
  check('2k OpenCode 回 429：错误原样交回客户端（429），只打了 OpenCode，没有回头去调 New API', b8.status === 429 && b8.sent.length >= 1 && b8.sent.every(s => s.site === 'opencode') && /1308/.test(b8.text) && (await lastRec()).night === 1, `status=${b8.status} sites=${b8.sent.map(s => s.site).join(',')} last=${hits[n8h - 1].site}`);
  mode.go = 'up'; addTime(61000);                           // OpenCode 那个 key 的冷却（60 秒）过去
  const before = hits.length;
  const s9a = await call(null, glm, { key: 'stranger' });
  const s9b = await raw('POST', '/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: 'Bearer client' }, body: json({ model: glm, messages: [{ role: 'user', content: 'hi' }] }) });
  const s9c = await raw('GET', '/v1/models', { headers: { authorization: 'Bearer client' } });
  const s9d = await raw('POST', '/v1/messages/count_tokens?beta=true', { headers: { 'content-type': 'application/json', authorization: 'Bearer stranger' }, body: json({ model: glm, messages: fresh }) });
  check('2l 时段内不转发：凭证不在许可名单里的 Anthropic 请求 → 503，说明里写了"夜间规则生效中（23:00–08:59）"', s9a.status === 503 && s9a.j?.error?.message === '夜间规则生效中（23:00–08:59）：这段时间不调用 New API，这个请求没能转发' && s9a.h.get('x-relay-proxy') === BUILD && s9d.status === 503, `status=${s9a.status} msg=${s9a.j?.error?.message} count=${s9d.status}`);
  check('2m 时段内不转发：不是 Anthropic 格式的请求（OpenAI 的 /v1/chat/completions、GET /v1/models）→ 503', s9b.status === 503 && s9c.status === 503 && /夜间规则生效中/.test(s9b.body), `chat=${s9b.status} models=${s9c.status} ${s9b.body.slice(0, 80)}`);
  check('2n 这四个请求都没有打到任何上游', hits.length === before, `hits +${hits.length - before}`);
  setTime('16', '12:00');
  const o1 = await call(null, glm, { key: 'stranger' }), n0 = hits.length;
  const o2 = await raw('POST', '/v1/chat/completions', { headers: { 'content-type': 'application/json', authorization: 'Bearer client' }, body: json({ model: glm, messages: [{ role: 'user', content: 'hi' }] }) });
  const o3 = await raw('GET', '/v1/models', { headers: { authorization: 'Bearer client' } });
  check('2o 不在时段内时这几种请求和以前一样：不在名单里的凭证原样透传给 New API', o1.status === 200 && o1.sent[0].site === 'new-api' && o1.sent[0].auth === 'Bearer stranger' && o1.sent[0].model === glm, json(o1.sent));
  check('2p 不在时段内时：OpenAI 格式的请求、GET /v1/models 照常转给 New API', o2.status === 200 && o3.status === 200 && hits.slice(n0).length === 2 && hits.slice(n0).every(s => s.site === 'new-api' && s.uri.startsWith('/v1/')), json(hits.slice(n0).map(s => s.uri)));

  console.log('=== 3 时段的几种写法和开关（在"设置"里改，马上生效，不用重启） ===');
  const r3a = await setPost({ night: { from: '12:00', to: '13:00' } }), h3a = await health();
  check('3a 改成当天内的 12:00–13:00：接口回 200、改了 night_opencode_from / night_opencode_to；健康检查和配置文件里都是新的时段', r3a.status === 200 && eq(r3a.j.changed, ['night_opencode_from', 'night_opencode_to']) && h3a.night.from === '12:00' && h3a.night.to === '13:00' && cfgObj().night_opencode_from === '12:00' && cfgObj().night_opencode_to === '13:00', r3a.body?.slice(0, 200));
  const at = async (day, hm) => { setTime(day, hm); await resetCool(); return (await call(null, glm)).sent[0].site; };
  const w1 = [await at('16', '11:59:59'), await at('16', '12:00:00'), await at('16', '12:30'), await at('16', '13:00:59'), await at('16', '13:01:00')];
  check('3b 11:59:59 发 New API；12:00:00、12:30、13:00:59 改发 OpenCode；13:01:00 又发 New API', eq(w1, ['new-api', 'opencode', 'opencode', 'opencode', 'new-api']), w1.join(','));
  await setPost({ night: { from: '05:00', to: '05:00' } });
  const w2 = [await at('16', '00:00'), await at('16', '14:00'), await at('16', '05:30')];
  check('3c 两头相同（05:00–05:00）= 全天；页头那一行写「全天」', eq(w2, ['opencode', 'opencode', 'opencode']) && nightRow(await page()).includes('生效中</b> · 全天 · New API 的请求改发'), w2.join(','));
  await setPost({ night: { from: '22:30', to: '05:15' } });
  const w3 = [await at('16', '22:29:59'), await at('16', '23:59'), await at('17', '05:15:59'), await at('17', '05:16:00')];
  check('3d 跨零点 22:30–05:15：22:29:59 发 New API；23:59、第二天 05:15:59 改发 OpenCode；05:16:00 又发 New API', eq(w3, ['new-api', 'opencode', 'opencode', 'new-api']), w3.join(','));
  const r3d = await setPost({ night: { enabled: false } }), p3d = await page();
  check('3e 关掉夜间规则：接口 200（改了 night_opencode_enabled）；健康检查 enabled = false、active = false；页头那一行只剩「关」；23:30 的 glm-5.4 又发 New API', r3d.status === 200 && eq(r3d.j.changed, ['night_opencode_enabled']) && cfgObj().night_opencode_enabled === false && (await health()).night.enabled === false && (await state()).night.active === false && nightRow(p3d) === '关' && (await at('16', '23:30')) === 'new-api' && (await lastRec()).night === 0, nightRow(p3d));
  await setPost({ night: { enabled: true } });
  check('3f 重新打开：23:30 又改发 OpenCode', (await at('16', '23:30')) === 'opencode' && (await health()).night.enabled === true, '');
  handWrite({ ...config, night_opencode_from: '25:00' });
  await delay(2600);
  const g3g = await getSettings();
  check('3g 手改配置文件把时段写坏（25:00）：热加载不采用这一份，内存里还是 22:30–05:15、开着；配置文件本身没被动', g3g.j.night.from === '22:30' && g3g.j.night.to === '05:15' && g3g.j.night.enabled === true && cfgObj().night_opencode_from === '25:00', json(g3g.j.night));
  await setPost({ night: { enabled: true, from: '23:00', to: '08:59' } });   // 回到默认时段（文件里写坏的那一项顺带改回来了）
  setTime('16', '20:00');

  console.log('=== 4 夜间规则优先于会话分流和强制模型；时段过了原样恢复 ===');
  setTime('16', '10:00');                                    // 周三 10:00 = 高峰窗口
  const U1 = randomUUID(), c1 = await call(U1, flash);
  check('4a 高峰窗口里的新会话按规则走 GLM（New API）', c1.sent[0].site === 'new-api' && c1.sent[0].model === glm, json(c1.sent));
  setTime('16', '23:30');
  const c2 = await call(U1, flash, { messages: old }), l4 = await lastRec(), r4 = await html('recent'), j4 = await state();
  check('4b 夜里这个会话的请求（它要的还是 Flash，按规则本该改走 GLM）不去 New API：直接发 OpenCode 的 Flash；记录里 night = 3；说明里写「deepseek-v4.1-flash（夜间规则：按会话分流本该走 glm-5.4，暂不生效）」；"会话"tab 里它此刻的上游是 OpenCode', c2.sent[0].site === 'opencode' && c2.sent[0].model === flash && c2.sent[0].auth === 'Bearer alternate-1234' && l4.night === 3 && l4.model === flash && r4.includes('deepseek-v4.1-flash（夜间规则：按会话分流本该走 glm-5.4，暂不生效）') && sessionOf(j4, U1).upstream === 'opencode', json([c2.sent[0], l4.night]));
  const c2c = await call(U1, flash, { messages: old, count: true });
  check('4b2 这个会话夜里的 count_tokens 也一样：发 OpenCode（带着 OpenCode 的 token），不是不带 key 就发出去', c2c.status === 200 && c2c.sent.length === 1 && c2c.sent[0].site === 'opencode' && c2c.sent[0].uri === '/go/v1/messages/count_tokens?beta=true' && c2c.sent[0].auth === 'Bearer alternate-1234', json(c2c.sent) + ' status=' + c2c.status);
  setTime('17', '15:00');                                    // 周四 15:00，还在高峰窗口里
  const c3 = await call(U1, flash, { messages: old });
  check('4c 出了时段：这个会话还绑在 GLM 上，请求又发 New API 的 glm-5.4（绑定没丢）', c3.sent[0].site === 'new-api' && c3.sent[0].model === glm && (await lastRec()).night === 0, json(c3.sent));
  const U2 = randomUUID(), U3 = randomUUID(), U4 = randomUUID();
  await call(U2); await call(U3); await call(U4);
  await forcePost(sid(U2), glm); await forcePost(sid(U3), flash); await forcePost(sid(U4), kimi);
  const c4s = [await call(U2), await call(U4), await call(U3)];
  check('4d 白天（周四下午）高峰里：这几个会话的请求还没有 assistant 回合（新会话 = 满足分流条件）→ 高峰规则（900）排在手动指定（800）前面：三个都发 New API 的 GLM（2026-12-17c 起）；强制记录都还在', c4s.every(c => c.sent[0].site === 'new-api' && c.sent[0].model === glm) && (await state()).sessions.filter(s => [U2, U3, U4].some(u => sid(u) === s.id)).every(s => s.force?.model), json(c4s.map(c => c.sent[0].site + ':' + c.sent[0].model)));
  const c4d = [await call(U2, flash, { messages: old }), await call(U4, flash, { messages: old }), await call(U3, flash, { messages: old })];
  check('4d2 同一个高峰里，带已经聊过一轮的历史、空闲不满 10 分钟（不满足分流条件）→ 手动指定仍生效：强制 glm-5.4 的发 New API，强制 kimi-k3 的发 New API，强制 DeepSeek 的发 OpenCode', c4d[0].sent[0].model === glm && c4d[1].sent[0].model === kimi && c4d[2].sent[0].site === 'opencode' && c4d.every(c => c.sent[0].site === (c === c4d[2] ? 'opencode' : 'new-api')), json(c4d.map(c => c.sent[0].site + ':' + c.sent[0].model)));
  setTime('17', '23:30');
  const f1 = await call(U2), l1 = await lastRec(), j5 = await state(), s5 = await html('sessions'), r5 = await html('recent');
  check('4e 夜里强制 glm-5.4 的会话也改发 OpenCode：记录里 night = 2、forced = true，"要的是"写强制的那个模型；说明里写「glm-5.4 → deepseek-v4.1-flash（夜间规则，强制暂不生效）」', f1.sent[0].site === 'opencode' && f1.sent[0].model === flash && l1.night === 2 && l1.forced === true && l1.requested === glm && r5.includes('glm-5.4 → deepseek-v4.1-flash（夜间规则，强制暂不生效）'), json(l1));
  check('4f 强制本身留着（设置没有被改掉）：JSON 里这个会话还强制着 glm-5.4，下拉框还是选中的样子', sessionOf(j5, U2).force?.model === glm && s5.includes(`<select class="fm on" data-sid="${sid(U2)}"`) && s5.includes('<option value="glm-5.4" selected>New API · glm-5.4</option>'), json(sessionOf(j5, U2)?.force));
  const g1 = await call(U4), g1r = await lastRec(), g2 = await call(U3), g2r = await lastRec();
  check('4g 夜里强制 kimi-k3 的同样改发 OpenCode（night = 2）；强制 DeepSeek 的本来就是 OpenCode（night = 0、forced = true）', g1.sent[0].site === 'opencode' && g1.sent[0].model === flash && g1r.night === 2 && g2.sent[0].site === 'opencode' && g2r.night === 0 && g2r.forced === true, json([g1r.night, g2r.night, g2r.forced]));
  setTime('18', '20:00');
  const f5 = [await call(U2), await call(U4)];
  check('4h 出了时段强制重新生效：U2 又发 New API 的 glm-5.4，U4 发 kimi-k3', f5[0].sent[0].model === glm && f5[1].sent[0].model === kimi && f5.every(c => c.sent[0].site === 'new-api'), '');
  await forcePost(sid(U2), ''); await forcePost(sid(U3), ''); await forcePost(sid(U4), '');

  console.log('=== 5 时段内不探测 key 清单（不调用主站） ===');
  await stop();
  probes.length = 0;
  setTime('16', '23:30');
  await start();
  await delay(900);
  const h5 = await health();
  check('5a 夜间（23:30）启动：900 毫秒内一次探测都没发，健康检查里 key 的模型清单是空的', probes.length === 0 && !h5.keyPool.keys.some(k => k.models), `probes=${probes.length}`);
  setTime('16', '09:01');
  await repool();                                            // 重载 key 池会触发一次探测
  const ok5 = await waitOk(async () => (await health()).keyPool.keys.some(k => k.models), 3000);
  check('5b 出了时段：池子一重载就探测，模型清单读回来了', ok5 && probes.length > 0, `probes=${probes.length}`);
  handWrite({ ...config, night_opencode_enabled: false });
  await stop();
  probes.length = 0;
  setTime('16', '23:30');
  await start();
  const ok5c = await waitOk(async () => (await health()).keyPool.keys.some(k => k.models), 2500);
  check('5c 夜间规则关着时，夜里照常探测', ok5c && probes.length > 0 && (await health()).night.enabled === false, `probes=${probes.length}`);
  handWrite(config);
  setTime('16', '20:00');
  await restart();

  console.log('=== 6 没有叫 opencode 的模型上游时，夜间规则不生效 ===');
  {
    const dir2 = path.join(root, 'noopp');
    fs.mkdirSync(dir2, { recursive: true });
    copyBuild(dir2, { from: root, srcEntry: 'proxy.mjs', entryName: 'proxy.mjs' });   // 连同 core\ 一起复制（和上面那份副本一样改过两处）
    write('noopp/clock.cjs', "Date.now=()=>Number(require('fs').readFileSync(" + json(fwd(path.join(root, 'now'))) + ",'utf8'))");
    write('noopp/main.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] });
    const c2 = { ...config, key_pool_file: fwd(path.join(dir2, 'main.json')) };
    delete c2.model_upstreams;
    const f2 = http.createServer().listen(0, '127.0.0.1'); await once(f2, 'listening'); const port2 = f2.address().port; f2.close();
    write('noopp/relay-proxy.config.json', { ...c2, port: port2 });
    const kid = spawn(process.execPath, ['--require', path.join(dir2, 'clock.cjs'), path.join(dir2, 'proxy.mjs')], { windowsHide: true, stdio: 'inherit' });
    try {
      const up = await waitOk(async () => { try { return (await raw('GET', '/__relay_proxy_health', { port: port2 })).status === 200; } catch { return false; } }, 6000);
      const hh = up ? JSON.parse((await raw('GET', '/__relay_proxy_health', { port: port2 })).body) : {}, n6 = hits.length;
      const g6 = JSON.parse((await raw('GET', '/__relay_proxy_recent?settings=1', { port: port2 })).body), p6 = (await raw('GET', '/__relay_proxy_recent', { port: port2 })).body;
      const x6 = await raw('POST', '/v1/messages?beta=true', { port: port2, headers: { 'content-type': 'application/json', authorization: 'Bearer client' }, body: json({ model: glm, messages: fresh }) });
      check('6a 没有 opencode 上游：健康检查和设置里 night.upstream 是空的、active 是 false；23:30 的 glm-5.4 照旧发 New API', up && hh.night?.upstream === '' && hh.night?.active === false && g6.night.upstream === '' && x6.status === 200 && hits.length === n6 + 1 && hits[n6].site === 'new-api', `up=${up} night=${json(hh.night)} status=${x6.status} site=${hits[n6]?.site}`);
      check('6b 这个实例的页面里没有「夜间规则」那一行；「设置」tab 和快捷操作照样在', !p6.includes('<span class="sk">夜间规则</span>') && p6.includes('href="?tab=settings"') && p6.includes('id="up_tog"'), '');
    } finally { if (kid.exitCode === null) { const e = once(kid, 'exit'); kid.kill(); await e; } }
  }

  console.log('=== 7 设置：保存、写回配置文件、校验 ===');
  const started7 = (await health()).started;
  const s7a = await setPost({ refreshS: 15 }), cf7 = cfgText();
  check('7a 刷新间隔改成 15：接口 200、changed 只有 recent_refresh_s、不用重启；ajax / 健康检查 / 页头 / 引导脚本都是 15', s7a.status === 200 && s7a.j.ok === true && eq(s7a.j.changed, ['recent_refresh_s']) && eq(s7a.j.restart, []) && (await ajax('usage')).refreshS === 15 && (await health()).refreshS === 15 && (await html('recent')).includes('（每 15 秒自动刷新）') && (await page()).includes('window.__ri=15</script>') && (await health()).started === started7, s7a.body?.slice(0, 160));
  check('7b 配置文件：两个空格缩进、结尾一个换行、没有 BOM、没有留下 .tmp；注释项 _test_comment 原样留着；原来的项一个没少；recent_refresh_s 加在最后', cf7 === JSON.stringify({ ...config, recent_refresh_s: 15 }, null, 2) + '\n' && tmpLeft().length === 0, cf7.slice(-60).replace(/\n/g, '⏎'));
  const s7c = await setPost({ session: { routing: false } }), p7c = await page();
  check('7c 关掉会话分流（热加载，不用重启）：健康检查里 enabled = false，页头没有「会话分流」那一行', s7c.status === 200 && (await health()).sessionRouting.enabled === false && !p7c.includes('<span class="sk">会话分流</span>') && nightRow(p7c).length > 0, '');
  setTime('16', '10:00');
  const n7 = randomUUID();
  check('7d 关掉以后高峰窗口里的新会话不再走 GLM（发 OpenCode 的 Flash）', (await call(n7)).sent[0].site === 'opencode', '');
  await setPost({ session: { routing: true } });
  const n8 = randomUUID();
  check('7e 再打开：健康检查 enabled = true，高峰窗口里的新会话又走 GLM', (await health()).sessionRouting.enabled === true && (await call(n8)).sent[0].site === 'new-api', '');
  setTime('16', '20:00');
  const s7f = await setPost({ session: { force: false, idleMinutes: 3 } });
  check('7f 关掉强制模型 + 空闲改成 3 分钟：健康检查 force = false、idleMinutes = 3；POST 强制 → 409', s7f.status === 200 && (await health()).sessionRouting.force === false && (await health()).sessionRouting.idleMinutes === 3 && (await forcePost(sid(n8), glm)).status === 409, '');
  await setPost({ session: { force: true } });
  const s7g = await setPost({ routing: { fallback_probe_ms: 30000, fallback_cooldown_ms: 45000 } });
  check('7g 路由配置（JSON 那一块）：改熔断周期 → 200；文件里写进了', s7g.status === 200 && eq(s7g.j.changed, ['fallback_cooldown_ms']) && cfgObj().fallback_cooldown_ms === 45000, s7g.body?.slice(0, 160));
  const s7g2 = await setPost({ routing: { fallback_cooldown_ms: null } });
  check('7h 路由配置里写 null = 删掉这一项、回到默认：文件里没有 fallback_cooldown_ms 了', s7g2.status === 200 && eq(s7g2.j.changed, ['fallback_cooldown_ms']) && !('fallback_cooldown_ms' in cfgObj()), s7g2.body?.slice(0, 160));
  // New API 分组里选 key 的策略和最小时长（表单上的两个控件）
  const s7i = await setPost({ pool: { pick: 'sticky', holdSeconds: 120 } }), h7i = await health();
  await call(null, glm);
  const h7i2 = await health(), st7 = h7i2.keyPool.sticky;
  check('7i 策略改成"最小时长"、时长 120 秒：接口 200（改了 key_pick、key_hold_seconds）；健康检查 pick = sticky、holdSeconds = 120；发过一个请求以后组 a 盯住了一个 key、剩余不超过 120 秒；日志里的热加载那一行带着这些值', s7i.status === 200 && eq(s7i.j.changed, ['key_pick', 'key_hold_seconds']) && h7i.keyPool.pick === 'sticky' && h7i.keyPool.holdSeconds === 120 && !!st7.a && st7.a.leftS <= 120 && st7.a.leftS > 100 && cfgObj().key_pick === 'sticky' && cfgObj().key_hold_seconds === 120, json([s7i.j.changed, h7i.keyPool.pick, h7i.keyPool.holdSeconds, st7]));
  const s7j = await setPost({ pool: { pick: 'random', holdSeconds: 300 } }), h7j = await health();
  check('7j 改回"随机"（2026-12-17 起停用）→ 400，说明里写着只能选 session-sticky / sticky；文件没动、还是 sticky', s7j.status === 400 && /random 已经停用/.test(s7j.j.error) && /session-sticky/.test(s7j.j.error) && cfgObj().key_pick === 'sticky' && h7j.keyPool.pick === 'sticky', s7j.body);
  const s7j2 = await setPost({ pool: { pick: 'session-sticky', holdSeconds: 300 } }), h7j2 = await health();
  check('7j2 改回"会话粘住"（默认）：pick = session-sticky、时长 300；没有组再盯着哪个 key（sticky 是空的）', s7j2.status === 200 && eq(s7j2.j.changed, ['key_pick', 'key_hold_seconds']) && h7j2.keyPool.pick === 'session-sticky' && eq(h7j2.keyPool.sticky, {}) && h7j2.keyPool.holdSeconds === 300 && cfgObj().key_pick === 'session-sticky', s7j2.body.slice(0, 500));
  const badPool = [await setPost({ pool: 'x' }), await setPost({ pool: { pick: 'bogus' } }), await setPost({ pool: { holdSeconds: 0 } }), await setPost({ pool: { holdSeconds: 90000 } }), await setPost({ pool: { holdSeconds: 1.5 } }), await setPost({ pool: { holdSeconds: 'abc' } })];
  check('7k 策略和时长的 6 种错误写法 → 都是 400，说明里点了哪一项', badPool.every(r => r.status === 400 && /pool/.test(r.j.error) && !/^\s*$/.test(r.j.error)), badPool.map(r => r.status + ' ' + r.j.error).join(' | '));
  const sc1 = await setPost({ concurrent: { mode: 'legacy', queueTimeoutS: 120 } }), hsc1 = await health(), cfgLeg = cfgObj();
  const scSm = await setPost({ concurrent: { mode: 'smooth', queueTimeoutS: 150 } }), hscSm = await health(), cfgSm = cfgObj();
  const sc2 = await setPost({ concurrent: { mode: 'adaptive', queueTimeoutS: 90, boost: 4 } }), hsc2 = await health(), cfgB4 = cfgObj();
  const scB0 = await setPost({ concurrent: { boost: 0 } }), hscB0 = await health();
  const scB2 = await setPost({ concurrent: { boost: 2 } }), hscB2 = await health();
  const badConc = [await setPost({ concurrent: 'x' }), await setPost({ concurrent: { mode: 'bogus' } }), await setPost({ concurrent: { queueTimeoutS: 0 } }), await setPost({ concurrent: { queueTimeoutS: 601 } }), await setPost({ concurrent: { queueTimeoutS: 1.5 } }), await setPost({ concurrent: { queueTimeoutS: 'x' } }), await setPost({ concurrent: { boost: -1 } }), await setPost({ concurrent: { boost: 17 } }), await setPost({ concurrent: { boost: 1.5 } }), await setPost({ concurrent: { boost: 'x' } }), await setPost({ routing: { concurrent_limit_mode: 'legacy' } }), await setPost({ routing: { adaptive_queue_timeout_s: 30 } }), await setPost({ routing: { adaptive_concurrency_boost: 3 } })];
  check('7k2 并发限流三种策略、排队上限与超发槽位热切换及校验：legacy/120s、smooth/150s、boost 4/0/2 均生效且落盘；非法写法及 routing 白名单外传入均回 400',
    sc1.status === 200 && eq(sc1.j.changed, ['concurrent_limit_mode', 'adaptive_queue_timeout_s']) && hsc1.concurrentMode === 'legacy' && hsc1.adaptiveQueueTimeoutS === 120 && cfgLeg.concurrent_limit_mode === 'legacy' && cfgLeg.adaptive_queue_timeout_s === 120
    && scSm.status === 200 && hscSm.concurrentMode === 'smooth' && hscSm.adaptiveQueueTimeoutS === 150 && cfgSm.concurrent_limit_mode === 'smooth' && cfgSm.adaptive_queue_timeout_s === 150
    && sc2.status === 200 && hsc2.concurrentMode === 'adaptive' && hsc2.adaptiveQueueTimeoutS === 90 && hsc2.adaptiveConcurrencyBoost === 4 && cfgB4.adaptive_concurrency_boost === 4
    && scB0.status === 200 && hscB0.adaptiveConcurrencyBoost === 0
    && scB2.status === 200 && hscB2.adaptiveConcurrencyBoost === 2
    && badConc.every(r => r.status === 400),
    json([sc1.j?.changed, hsc1.concurrentMode, hscSm.concurrentMode, hsc2.concurrentMode, hsc2.adaptiveConcurrencyBoost, hscB0.adaptiveConcurrencyBoost, hscB2.adaptiveConcurrencyBoost, badConc.map(r => r.status)]));
  const t7l = cfgText(), s7l = await setPost({ routing: { bogus_key: 1 } });
  check('7l 路由配置里不是白名单的项 → 400，说明里点了名；配置文件一个字节没动', s7l.status === 400 && /不认识这一项：bogus_key/.test(s7l.j.error) && cfgText() === t7l, s7l.body);
  const oc = config.model_upstreams.opencode, tok = oc.token_file;
  write('bad.json', 'not json');
  const bad = [
    ['fallbacks 写成数组', { fallbacks: ['a'] }, /fallbacks 要是一个对象/], ['fallbacks 的值是数字', { fallbacks: { 'kimi-k3': 5 } }, /fallbacks\.kimi-k3/],
    ['兜底链跨了上游（kimi-k3 → deepseek-v4.1-flash）', { fallbacks: { 'kimi-k3': flash } }, /兜底链跨了模型上游/], ['正则表达式写坏了', { fallback_error_pattern: '(' }, /不是合法的正则表达式/],
    ['retry_waits_ms 不是数组', { retry_waits_ms: 'x' }, /retry_waits_ms/],
    ['model_upstreams 写成数组', { model_upstreams: [] }, /model_upstreams 要是一个对象/], ['上游名字不合法', { model_upstreams: { 'New API': { base_url: base + '/go', models: [flash], token_file: tok } } }, /model_upstreams\.New API：名字/],
    ['上游缺 token_file', { model_upstreams: { opencode: { base_url: base + '/go', models: [flash] } } }, /要带 token_file/], ['上游没有 models', { model_upstreams: { opencode: { base_url: base + '/go', token_file: tok } } }, /models 至少要写一个/],
    ['base_url 不合法', { model_upstreams: { opencode: { base_url: 'ftp://x', models: [flash], token_file: tok } } }, /base_url 不合法/],
    ['令牌文件不存在', { model_upstreams: { opencode: { base_url: base + '/go', models: [flash], token_file: fwd(path.join(root, 'nope.token')) } } }, /读不了或者内容不合法/],
    ['key 池文件内容不是 JSON', { model_upstreams: { opencode: { base_url: base + '/go', models: [flash], key_pool_file: fwd(path.join(root, 'bad.json')) } } }, /读不了或者内容不合法/],
    ['模型归一以后重名', { model_upstreams: { opencode: { base_url: base + '/go', models: ['mimo-v2.6-flash', 'MIMO-V2.6-FLASH[1m]'], token_file: tok } } }, /重复了/],
    ['glm-5.4 被配到专用上游（会话分流要求它在主站）', { fallbacks: {}, model_upstreams: { opencode: { base_url: base + '/go', models: [flash, glm], token_file: tok } } }, /glm-5\.4 被配到了专用上游/],
  ];
  const res7 = [];
  for (const [, patch] of bad) res7.push(await setPost({ routing: patch }));
  const badTxt = await Promise.all([
    setPost({ refreshS: 2 }), setPost({ refreshS: 301 }), setPost({ refreshS: 'abc' }), setPost({ refreshS: 7.5 }), setPost({ night: { from: '24:00' } }), setPost({ night: { to: '8:59' } }), setPost({ night: { enabled: 'yes' } }),
    setPost({ night: 'on' }), setPost({ session: { routing: 'yes' } }), setPost({ session: { idleMinutes: -1 } }), setPost({ session: { idleMinutes: 2000 } }), setPost('[]'), setPost('"x"'),
    setPost({ concurrent: { overflowFallback: 'yes' } }), setPost({ concurrent: { overflowIdleMinutes: -1 } }), setPost({ concurrent: { overflowIdleMinutes: 1441 } }), setPost({ concurrent: { overflowIdleMinutes: 1.5 } }),
  ]);
  check('7m 路由配置的 14 种错误写法 → 都是 400，说明和预期一致（key_pick / key_hold_seconds 不在路由配置里，它们是表单上的控件）', res7.every((r, i) => r.status === 400 && bad[i][2].test(r.j.error)), res7.map((r, i) => r.status + ' ' + r.j.error).join(' | '));
  check('7n 表单各项的 13 种错误写法（间隔 2 / 301 / 文字 / 小数，时间 24:00 / 8:59，开关写文字，请求体不是对象…）→ 都是 400', badTxt.every(r => r.status === 400 && r.j.ok === false && r.j.error.length > 4), badTxt.map(r => r.status + ' ' + r.j.error).join(' | '));
  check('7o 这 34 次校验没通过，配置文件一个字节没动；内存里的设置也没变（刷新 15、分流开、强制开、会话粘住）', cfgText() === t7l && (await health()).refreshS === 15 && (await health()).sessionRouting.enabled === true && (await health()).sessionRouting.force === true && (await health()).keyPool.pick === 'session-sticky', '');
  const s7p = await setPost({}), s7p2 = await setPost({ refreshS: 15, pool: { pick: 'session-sticky', holdSeconds: 300 }, session: { routing: true, force: true } });
  check('7p 没有要改的（空对象、或者和现在一样的值）→ 200，changed 是空的，文件没动', s7p.status === 200 && eq(s7p.j.changed, []) && s7p2.status === 200 && eq(s7p2.j.changed, []) && cfgText() === t7l, s7p2.body?.slice(0, 80));
  const up2 = { ...oc, models: [flash, 'mimo-v2.6-flash'] }, s7q = await setPost({ routing: { model_upstreams: { opencode: up2 } } });
  const cfgAfterQ = cfgObj().model_upstreams.opencode;
  const m7 = await call(null, 'mimo-v2.6-flash');
  const up3 = { opencode: up2, extra: { base_url: base + '/extra', models: ['extra-m1'], token_file: tok } }, s7r = await setPost({ routing: { model_upstreams: up3 } });
  const m7e = await call(null, 'extra-m1');
  const s7t = await setPost({ routing: { model_upstreams: config.model_upstreams } });
  const m7afterDel = await call(null, 'mimo-v2.6-flash');
  const m7eAfterDel = await call(null, 'extra-m1');
  const h7s = await health();
  check('7q-7t 2026-12-24e 全部热加载：修改 model_upstreams（新增模型 + 新增上游 + 删除）无需重启（restart=[], restartNeeded=false），mimo-v2.6-flash / extra-m1 立即生效且删回后立即回退 new-api',
    s7q.status === 200 && eq(s7q.j.changed, ['model_upstreams']) && eq(s7q.j.restart, []) && s7q.j.settings.restartNeeded === false && eq(cfgAfterQ, up2)
    && m7.sent[0].site === 'opencode' && m7.sent[0].model === 'mimo-v2.6-flash' && m7.sent[0].uri === '/go/v1/messages?beta=true'
    && s7r.status === 200 && eq(s7r.j.restart, []) && m7e.sent[0].uri === '/extra/v1/messages?beta=true'
    && s7t.status === 200 && eq(s7t.j.restart, []) && s7t.j.settings.restartNeeded === false
    && m7afterDel.sent[0].site === 'new-api' && m7eAfterDel.sent[0].site === 'new-api' && h7s.started === started7,
    json([s7q.j.restart, m7.sent[0]?.site, m7e.sent[0]?.uri, m7afterDel.sent[0]?.site, m7eAfterDel.sent[0]?.site, h7s.started === started7]));
  // 口令（和看页面是同一套；2026-12-17 起本机直连也要、没配口令 = 管理端点关闭）
  const noAuth = { authorization: '' };
  const a7u = [(await getSettings(noAuth)).status, (await getSettings({ ...remote, ...noAuth })).status, (await getSettings({ ...remote, ...auth('wrong') })).status, (await getSettings({ ...remote, ...auth(PW) })).status,
    (await setPost({ refreshS: 12 }, noAuth)).status, (await setPost({ refreshS: 12 }, { ...remote, ...auth('wrong') })).status, (await setPost({ refreshS: 12 }, { ...remote, ...auth(PW) })).status,
    (await notePost('abcdef012345', 'x', noAuth)).status];
  check('7u 口令：本机直连不带口令 GET / POST 设置 → 401、经入口（Host 不是本机）不带口令 → 401、错口令 → 401、对口令（从哪来都行）→ 200（刷新间隔改成 12）；备注的 POST 不带口令 → 401', eq(a7u, [401, 401, 401, 200, 401, 401, 200, 401]) && (await health()).refreshS === 12, a7u.join(','));
  handWrite({ ...config, recent_page_user: '', recent_page_pass_sha256: '' });
  const off7 = await waitOk(async () => (await getSettings({ ...remote, ...auth(PW) })).status === 403, 5000);
  const x7 = (await call(null, glm)).status;
  check('7u2 配置里去掉口令（热加载）：管理端点整个关闭 —— 带对口令也是 403（health / 设置 / 页面 / 写操作都一样），转发不受影响', off7 && (await raw('GET', '/__relay_proxy_health')).status === 403 && (await raw('GET', '/__relay_proxy_recent')).status === 403 && (await setPost({ refreshS: 13 })).status === 403 && x7 === 200, '');
  handWrite(config);
  await waitOk(async () => (await getSettings({ ...remote, ...auth(PW) })).status === 200, 5000);
  const big = 'x'.repeat(70000);
  const a7v = [(await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'text/plain' }, body: '{}' })).status, (await setPost({ routing: { fallback_probe_ms: 5000 }, pad: 'x'.repeat(5000) })).status, (await setPost({ pad: big })).status, (await notePost(sid(n8), 'x'.repeat(5000))).status, (await raw('POST', '/__relay_proxy_recent?settings=1', { headers: { 'content-type': 'application/json' }, body: '{oops' })).status];
  check('7v 请求体不是 JSON → 415；设置里带 5000 字节的多余内容 → 照常（上限 64 KB）；超过 64 KB → 413；备注的请求体上限还是 4 KB → 413；JSON 写坏了 → 400', eq(a7v, [415, 200, 413, 413, 400]), a7v.join(','));
  await restart(['--key_hold_seconds=111', '--claude_session_routing=false', '--night_opencode_enabled=false']);
  const h7w = await health(), g7w = await getSettings(), s7w = await setPost({ pool: { holdSeconds: 120 } }), s7w2 = await setPost({ session: { routing: false } }), s7w3 = await setPost({ routing: { key_hold_seconds: 120 } }), s7w4 = await setPost({ routing: { key_pick: 'sticky' } }), t7w = cfgText();
  check('7w 命令行 --key_hold_seconds=111 --claude_session_routing=false --night_opencode_enabled=false：三样都生效（开关类的参数写 false 是真的 false）；settings.cli 列出被覆盖的项', h7w.keyPool.holdSeconds === 111 && h7w.sessionRouting.enabled === false && h7w.night.enabled === false && eq(g7w.j.cli, ['key_hold_seconds', 'claude_session_routing', 'night_opencode_enabled']) && g7w.j.session.routing === false && g7w.j.pool.holdSeconds === 111, json([h7w.keyPool.holdSeconds, h7w.sessionRouting.enabled, h7w.night.enabled, g7w.j.cli]));
  check('7x 被启动参数覆盖着的项页面上改不了：改最小时长 / 会话分流 → 400，说明里写了"被启动参数覆盖"；文件没动', s7w.status === 400 && /被启动参数覆盖/.test(s7w.j.error) && s7w2.status === 400 && /claude_session_routing/.test(s7w2.j.error) && cfgText() === t7w && cfgObj().key_hold_seconds === undefined, [s7w, s7w2].map(r => r.status + ' ' + r.body).join(' | '));
  check('7x2 key_pick / key_hold_seconds 不在"路由配置"的文本域里：从那里发过来 → 400"不认识这一项"（它们由表单上的两个控件管，免得文本域里那份把下拉框选的盖掉）', s7w3.status === 400 && /不认识这一项：key_hold_seconds/.test(s7w3.j.error) && s7w4.status === 400 && /不认识这一项：key_pick/.test(s7w4.j.error), s7w3.body + ' ' + s7w4.body);
  handWrite(config);
  await restart();

  console.log('=== 7y New API 各分组的负载（组间权重，写回 key 池文件） ===');
  const poolObj = { _comment: 'key 池', group_weights: { a: 1, b: 3 }, group_notes: { a: 'rocky', b: 'hxj' }, keys: [{ key: 'main-aaaa', group: 'a' }, { key: 'main-bbbb', group: 'b' }, { key: 'main-cccc', group: 'b' }, { key: 'main-eeee', group: 'c' }], allow: ['client'], disabled_groups: { d: { weight: 4, note: 'zy', keys: [{ key: 'main-dddd', group: 'd' }] } } };   // c 组没配权重（按 1 算）；d 组整个停用
  write('main.json', JSON.stringify(poolObj, null, 2) + '\n');               // 和线上的 keys.json 一个样子（2 个空格缩进 + 结尾换行）
  await restart();
  await waitOk(async () => (await health()).keyPool.keys.length === 4, 4000);
  const gy0 = await getSettings(), gList = gy0.j.groups, poolText = () => fs.readFileSync(poolFile, 'utf8');
  check('7ya GET ?settings=1 的 groups：三个组（a：权重 1、1 把 key、备注 rocky；b：权重 3、2 把 key；c：没配权重 null、1 把 key）和占比 20% / 60% / 20%；groupsHtml 里每一组一个权重输入框（没配权重的留空、提示 1）和"已停用的组：d"；整个响应里没有任何 key', eq(gList, [{ group: 'a', weight: 1, keys: 1, note: 'rocky', share: 20 }, { group: 'b', weight: 3, keys: 2, note: 'hxj', share: 60 }, { group: 'c', weight: null, keys: 1, note: '', share: 20 }]) && gy0.j.groupsHtml.includes('<input class="gw" data-g="a" type="number" min="0" max="1000" step="1" value="1" placeholder="1"') && gy0.j.groupsHtml.includes('<input class="gw" data-g="c" type="number" min="0" max="1000" step="1" value="" placeholder="1"') && gy0.j.groupsHtml.includes('已停用的组：d') && !/main-[a-z]{4}/.test(gy0.body), gy0.body.slice(0, 300));
  const groupOfKey = { 'main-aaaa': 'a', 'main-bbbb': 'b', 'main-cccc': 'b', 'main-eeee': 'c' };
  const spread = async n => { const c = { a: 0, b: 0, c: 0 }; for (let i = 0; i < n; i++) for (const h of (await call(null, glm)).sent) c[groupOfKey[h.auth.slice(7)]]++; return c; };
  const sp1 = await spread(40);
  check('7yb 按权重分流：a 1 : b 3 : c（没配，按 1）→ 发 40 个请求，a 8 个、b 24 个、c 8 个', eq(sp1, { a: 8, b: 24, c: 8 }), json(sp1));
  const t7y = cfgText(), gy2 = await setPost({ groups: { weights: { a: 2, b: null } } }), hgy = await health(), poolAfter = JSON.parse(poolText());
  check('7yc 把 a 改成 2、b 清掉（null = 恢复默认按 1 算）：接口 200、changed 是 group_weights.a / group_weights.b；健康检查里组权重 { a: 2 }；key 池文件里只有 group_weights 变了（key、allow、停用的组、注释、组备注原样），还是 2 个空格缩进 + 结尾换行；配置文件没动、没有留下 .tmp', gy2.status === 200 && eq(gy2.j.changed, ['group_weights.a', 'group_weights.b']) && eq(hgy.keyPool.groupWeights, { a: 2 }) && eq(poolAfter, { ...poolObj, group_weights: { a: 2 } }) && poolText() === JSON.stringify({ ...poolObj, group_weights: { a: 2 } }, null, 2) + '\n' && cfgText() === t7y && tmpLeft().length === 0, gy2.body.slice(0, 200));
  const sp2 = await spread(20);
  check('7yd 新的权重马上生效（不用等 2 秒一次的巡检、也不用重启）：a 2 : b 1 : c 1 → 20 个请求里 a 10、b 5、c 5', eq(sp2, { a: 10, b: 5, c: 5 }), json(sp2));
  const gy0b = await setPost({ groups: { weights: { b: 0 } } }), sp0b = await spread(12), gr0b = await html('groups');
  check('7y0 把 b 设为 0（暂停该组）：0% 流量（12 个请求里 b 0 个、a 8 / c 4）；分组页写明已暂停（权重 0）', gy0b.status === 200 && eq(gy0b.j.changed, ['group_weights.b']) && eq((await health()).keyPool.groupWeights, { a: 2, b: 0 }) && eq(sp0b, { a: 8, b: 0, c: 4 }) && gr0b.includes('已暂停（权重 0）'), json(sp0b));
  await setPost({ groups: { weights: { b: null } } });
  await setPost({ pool: { pick: 'sticky' } });
  await spread(12);                                       // 每个组都盯住了一个 key
  const st0 = (await health()).keyPool.sticky;
  await setPost({ groups: { weights: { c: 4 } } });
  await delay(2600);                                      // 跨过至少一轮巡检（2 秒一次）
  const hgy4 = await health(), st1 = hgy4.keyPool.sticky;
  check('7ye 改权重不清池子：三个组 sticky 盯住的 key 和开始盯的时间都没变（重新加载 key 池会清掉），巡检也没有重新加载；权重换成了 { a: 2, c: 4 }；"分组负载"tab 里 c 的权重是 4', eq(Object.keys(st0).sort(), ['a', 'b', 'c']) && Object.values(st0).every(s => s.key && s.since) && eq(st1, st0) && eq(hgy4.keyPool.groupWeights, { a: 2, c: 4 }) && (await html('groups')).includes('<td class="n">4</td>'), json([st0, st1]));
  const poolT = poolText();
  const badG = [await setPost({ groups: 'x' }), await setPost({ groups: { weights: 'x' } }), await setPost({ groups: { weights: { z: 1 } } }), await setPost({ groups: { weights: { d: 1 } } }), await setPost({ groups: { weights: { a: 1.5 } } }), await setPost({ groups: { weights: { a: -1 } } }), await setPost({ groups: { weights: { a: 1001 } } }), await setPost({ groups: { weights: { a: '3' } } })];
  check('7yf 8 种错误写法（不是对象、没有这个组、停用的组、小数 / 负数 / 超过 1000 / 文字）→ 都是 400；key 池文件没动', badG.every(r => r.status === 400) && /没有叫 z 的分组/.test(badG[2].j.error) && /停用/.test(badG[3].j.error) && poolText() === poolT, badG.map(r => r.status + ' ' + r.j?.error).join(' | '));
  const gy5 = await setPost({ groups: { weights: { b: null } } }), gy6 = await setPost({ groups: { weights: {} } });
  check('7yg 没有要改的（把本来就没配权重的组再"清掉"、或者空的 weights）→ 200，changed 是空的', gy5.status === 200 && eq(gy5.j.changed, []) && gy6.status === 200 && eq(gy6.j.changed, []), gy5.body.slice(0, 120));
  await restart();
  check('7yh 权重存在 key 池文件里：重启以后还是 { a: 2, c: 4 }', eq((await health()).keyPool.groupWeights, { a: 2, c: 4 }) && eq(JSON.parse(poolText()).group_weights, { a: 2, c: 4 }), '');
  await setPost({ pool: { pick: 'session-sticky' } });

  console.log('=== 8 刷新间隔跟代理走；⑨ 设置对话框；⑩ 会话备注的页面（无头 Edge） ===');
  const edge = process.env.RELAY_BROWSER || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p)), prof = path.join(root, 'edgeprof'), dbg = http.createServer().listen(0, '127.0.0.1');
  await once(dbg, 'listening'); const dport = dbg.address().port; dbg.close();
  const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=' + dport, '--user-data-dir=' + prof, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let ws, exceptions = 0, ajaxReqs = 0;
  try {
    let targets; for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + dport + '/json')).json(); if (targets.some(t => t.type === 'page')) break; } catch { /* 还没起来 */ } await delay(250); }
    ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise(r => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') exceptions++; if (m.method === 'Network.requestWillBeSent' && m.params.request.url.includes('ajax=1')) ajaxReqs++; if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw Error('页面里求值出错：' + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)); return r.result?.result?.value; };
    const key = async (k, code, vk) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
    const openDlg = async () => { await ev(`(function () { if (!document.querySelector('.set-page')) document.querySelector('#tabs a[href="?tab=settings"]').click(); return 1; })()`); await delay(800); };
    const dlgState = () => ev(`JSON.stringify({ open: !!document.querySelector('.set-page'), msg: document.getElementById('s_msg').textContent, cls: document.getElementById('s_msg').className, refresh: document.getElementById('s_refresh').value, night: document.getElementById('s_night').checked, from: document.getElementById('s_from').value, to: document.getElementById('s_to').value, pick: document.getElementById('s_pick').value, hold: document.getElementById('s_hold').value, err: document.getElementById('err').textContent })`);
    const saveDlg = async (setup) => { await ev(`(function () { ${setup} document.getElementById('dsave').click(); return 1; })()`); await delay(900); };
    await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
    await send('Network.setExtraHTTPHeaders', { headers: ADMIN });   // 2026-12-17 起页面本身也要口令：这个标签页发的每个请求都带 上

    // ---- 8 刷新间隔 ----
    await setPost({ refreshS: 3 });
    await send('Page.navigate', { url: relay + '/__relay_proxy_recent' }); await delay(400);
    const base8 = ajaxReqs; await delay(7600);
    const n8a = ajaxReqs - base8;
    check('8a 间隔设成 3 秒：页面打开后 8 秒里向 ?ajax=1 取了 2 ~ 3 次（页头引导脚本里带着间隔，第一次就按 3 秒）', n8a >= 2 && n8a <= 3, 'ajax=' + n8a);
    await setPost({ refreshS: 60 });
    await delay(4000);                                    // 最多再取一次（按 3 秒的间隔），取到 refreshS = 60 以后重新计时
    const at60 = ajaxReqs; await delay(9000);
    check('8b 在页面开着的时候把间隔改成 60 秒：之后 9 秒里一次都没再取（跟着 ajax 里的 refreshS 走，不用重新打开页面）；页头写「每 60 秒自动刷新」', ajaxReqs - at60 === 0 && (await ev(`document.getElementById('head').textContent`)).includes('每 60 秒自动刷新'), `ajax +${ajaxReqs - at60}`);
    check('8c 取失败时的提示里写的是当前的间隔（页面脚本里是 gap 变量）', (await page()).includes("' + gap + ' 秒后重试"), '');

    // ---- 9 设置对话框 ----
    await setPost({ refreshS: 10 });
    await send('Page.navigate', { url: relay + '/__relay_proxy_recent?tab=sessions' }); await delay(1500);
    await openDlg();
    const d9o = JSON.parse(await dlgState()), g9 = await getSettings(), d9x = await ev(`JSON.stringify({ nm: document.getElementById('s_nm').textContent, nstat: document.getElementById('s_nstat').textContent, route: document.getElementById('s_route').checked, force: document.getElementById('s_force').checked, idle: document.getElementById('s_idle').value, json: document.getElementById('s_json').value, modal: location.search === '?tab=settings' && !!document.querySelector('#tabs a[href="?tab=settings"].on'), gw: Array.from(document.querySelectorAll('#s_groups input.gw')).map(function (i) { return i.getAttribute('data-g') + '=' + i.value + '/' + i.placeholder; }), off: (document.getElementById('s_groups').textContent.match(/已停用的组：d/) || [''])[0] })`), d9y = JSON.parse(d9x);
    check('9a 点「设置」tab：切到 ?tab=settings（无整页刷新），表单里的值和代理里的一样；"各分组的负载"三个组各一个输入框和"已停用的组：d"；路由配置那一块是 settings.routing 的 JSON', d9o.open === true && d9y.modal === true && d9o.refresh === '10' && d9o.night === true && d9o.from === '23:00' && d9o.to === '08:59' && d9o.pick === 'session-sticky' && d9o.hold === '300' && d9y.route === true && d9y.force === true && d9y.idle === '10' && d9y.nm === flash && d9o.msg === '' && eq(JSON.parse(d9y.json), g9.j.routing) && eq(d9y.gw, ['a=2/1', 'c=4/1', 'b=/1']) && d9y.off === '已停用的组：d', d9x + ' ' + (await dlgState()));
    for (const width of [1366, 390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor: 1, mobile: width < 500 });
      const view = await ev(`(() => {
        const box = s => document.querySelector(s).getBoundingClientRect(), acts = box('.top .acts'), toggle = box('#s_free'), footer = box('.df');
        const bad = Array.from(document.querySelectorAll('#head,.rt-strip,.bar,.set-page,.ds,.grp,.df')).filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className + ':' + n.scrollWidth + '/' + n.clientWidth);
        return { right: innerWidth - acts.right, top: acts.top, visible: toggle.top >= 0 && toggle.bottom < innerHeight && footer.bottom <= innerHeight, fBot: Math.round(footer.bottom), docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, overflow: bad.length > 0, bad };
      })()`);
      check('19d-UI ' + width + ' 设置 tab、快捷按钮、开关和保存操作可见，无横向溢出',
        view.right >= 0 && view.right < 30 && view.top >= 0 && view.top < 16 && view.visible && !view.docOverflow && !view.overflow, json(view));
    }
    await send('Emulation.clearDeviceMetricsOverride');
    const prefs = await ev(`(() => {
      const form = document.querySelector('.set-page');
      const order = Array.from(form.querySelectorAll('h3')).map(h => h.textContent);
      const menu = form.querySelector('.set-nav');
      menu.querySelector('[data-section=set_api]').click();
      const pos = window.scrollY;
      menu.querySelector('[data-section=set_go]').click();
      document.getElementById('s_delta').click();
      const interval = document.getElementById('s_interval');
      interval.value='120'; interval.dispatchEvent(new Event('change', { bubbles: true }));
      const ids = document.getElementById('s_proxy_models');
      ids.value='beam-contributor, demo-free'; ids.dispatchEvent(new Event('change', { bubbles: true }));
      const config = JSON.parse(document.getElementById('s_json').value).go_free;
      document.getElementById('dreset').click();
      return { order, moved: pos >= window.scrollY, config: config, reset: interval.value };
    })()`);
    check('19d-UI 按功能跳转并同步目录周期与增量探测', eq(prefs.order, ['OpenCode','New API','通用','高级']) &&
      prefs.moved && eq(prefs.config.proxy_models, ['beam-contributor','demo-free']) && prefs.config.probe_on_change && prefs.config.refresh_minutes === 120 && prefs.reset === '60', json(prefs));
    const draft = await ev(`(() => {
      const field = document.getElementById('s_json'), toggle = document.getElementById('s_free');
      const data = JSON.parse(field.value);
      data.go_free = { enabled: true, probe_top: 2, deny: ['demo-free'] };
      field.value = JSON.stringify(data); field.dispatchEvent(new Event('input', { bubbles: true }));
      const active = toggle.checked;
      toggle.click(); const edited = JSON.parse(field.value);
      document.getElementById('dreset').click();
      return { active, edited, reset: toggle.checked };
    })()`);
    check('19d-UI 开关与高级 JSON 同步，保留原选项，还原撤销草稿',
      draft.active && !draft.reset && eq(draft.edited.go_free, { enabled: false, probe_top: 2, deny: ['demo-free'] }) && eq(draft.edited.fallbacks, g9.j.routing.fallbacks), '');
    await saveDlg(`document.getElementById('s_refresh').value = '20';`);
    const d9b = JSON.parse(await dlgState());
    check('9b 把间隔改成 20、点「保存」：底栏写「已保存：recent_refresh_s」（绿色）；代理那边是 20；对话框没关', d9b.msg === '已保存：recent_refresh_s' && d9b.cls === 'dmsg ok' && d9b.refresh === '20' && d9b.open === true && (await health()).refreshS === 20, json(d9b));
    await delay(3600);
    check('9c 保存后页面自己刷新了：页头写「每 20 秒自动刷新」', (await ev(`document.getElementById('head').textContent`)).includes('每 20 秒自动刷新'), '');
    await saveDlg(`document.getElementById('s_json').value = '{oops';`);
    const d9d = JSON.parse(await dlgState());
    check('9d 路由配置不是合法的 JSON：底栏红字「没有保存：路由配置不是合法的 JSON：…」（在页面里就拦下了，没有发给代理）', /没有保存：路由配置不是合法的 JSON/.test(d9d.msg) && d9d.cls === 'dmsg bad' && cfgObj().recent_refresh_s === 20, json(d9d));
    await saveDlg(`document.getElementById('s_json').value = JSON.stringify({ bogus_key: 1 });`);
    const d9e = JSON.parse(await dlgState());
    check('9e 代理那边校验没过（不认识的项）：底栏红字，写的是代理给的说明；对话框还开着', d9e.msg.startsWith('没有保存：路由配置里不认识这一项：bogus_key') && d9e.cls === 'dmsg bad' && d9e.open === true, json(d9e));
    await ev(`(function () { document.getElementById('s_refresh').value = '99'; document.getElementById('dreset').click(); return 1; })()`); await delay(300);
    const d9f = await ev(`JSON.stringify({ refresh: document.getElementById('s_refresh').value, json: document.getElementById('s_json').value.slice(0, 12), msg: document.getElementById('s_msg').textContent })`);
    check('9f 点「还原」：表单回到代理里现在的设置（间隔 20、路由配置那一块也是）', d9f.includes('"refresh":"20"') && d9f.includes('"json":"{\\n  \\"fallbac') && d9f.includes('已还原'), d9f);
    await saveDlg(`document.getElementById('s_night').checked = false; document.getElementById('s_from').value = '22:00';`);
    const h9g = await health(), d9g = JSON.parse(await dlgState());
    check('9g 取掉夜间规则的开关、把开始时间改成 22:00、保存：代理里 enabled = false、from = 22:00（马上生效）；对话框里"现在…"那一行空了；页头那一行变成「关」', h9g.night.enabled === false && h9g.night.from === '22:00' && d9g.open === true && (await ev(`document.getElementById('s_nstat').textContent + '|' + document.getElementById('head').textContent.includes('夜间规则关')`)) === '|true', json(h9g.night));
    await saveDlg(`document.getElementById('s_night').checked = true; document.getElementById('s_from').value = '23:00'; document.getElementById('s_pick').value = 'sticky'; document.getElementById('s_hold').value = '60';`);
    const h9h = await health(), d9h = JSON.parse(await dlgState());
    check('9h 重新打开夜间规则（时段回到 23:00–08:59），策略选"最小时长"、时长 60 秒，保存：代理里 night 开着、pick = sticky、holdSeconds = 60', h9h.night.enabled === true && h9h.night.from === '23:00' && h9h.keyPool.pick === 'sticky' && h9h.keyPool.holdSeconds === 60 && d9h.msg === '已保存：night_opencode_enabled、night_opencode_from、key_pick、key_hold_seconds', d9h.msg);
    await saveDlg(`document.querySelector('#s_groups input.gw[data-g="a"]').value = '7';`);
    const h9h2 = await health(), d9h2 = JSON.parse(await dlgState()), pool9 = JSON.parse(fs.readFileSync(poolFile, 'utf8'));
    check('9h2 把 a 组的权重改成 7、保存：代理里组权重 { a: 7, c: 4 }，key 池文件里也是；底栏写「已保存：group_weights.a」；输入框跟着变成 7、占比 58.3%', eq(h9h2.keyPool.groupWeights, { a: 7, c: 4 }) && eq(pool9.group_weights, { a: 7, c: 4 }) && d9h2.msg === '已保存：group_weights.a' && (await ev(`document.querySelector('#s_groups input.gw[data-g="a"]').value + '|' + (document.getElementById('s_groups').textContent.match(/58\\.3%/) || [''])[0]`)) === '7|58.3%', d9h2.msg);
    await saveDlg(`document.querySelector('#s_groups input.gw[data-g="c"]').value = '0';`);
    const h9h3 = await health(), d9h3 = JSON.parse(await dlgState()), pool9b = JSON.parse(fs.readFileSync(poolFile, 'utf8'));
    check('9h3 在对话框把 c 组权重改成 0、保存：group_weights.c = 0（暂停），输入框仍是 0 且显示 0% · 暂停', eq(h9h3.keyPool.groupWeights, { a: 7, c: 0 }) && eq(pool9b.group_weights, { a: 7, c: 0 }) && d9h3.msg === '已保存：group_weights.c' && (await ev(`document.querySelector('#s_groups input.gw[data-g="c"]').value + '|' + document.getElementById('s_groups').textContent.includes('0% · 暂停')`)) === '0|true', d9h3.msg);
    await ev(`(function () { var m = document.getElementById('s_conc_mode'); m.value = 'smooth'; m.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    const disSm = await ev(`document.getElementById('s_conc_wait').disabled`), disSmB = await ev(`document.getElementById('s_conc_boost').disabled`);
    await saveDlg(``);
    const h9h4s = await health();
    await ev(`(function () { var m = document.getElementById('s_conc_mode'); m.value = 'legacy'; m.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    const disLeg = await ev(`document.getElementById('s_conc_wait').disabled`), disLegB = await ev(`document.getElementById('s_conc_boost').disabled`);
    await saveDlg(``);
    const h9h4a = await health();
    await ev(`(function () { var m = document.getElementById('s_conc_mode'); m.value = 'adaptive'; m.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
    const disAd = await ev(`document.getElementById('s_conc_wait').disabled`), disAdB = await ev(`document.getElementById('s_conc_boost').disabled`);
    await saveDlg(`document.getElementById('s_conc_boost').value = '3';`);
    const h9h4b = await health();
    await saveDlg(`document.getElementById('s_conc_boost').value = '2';`);
    const h9h4c = await health();
    check('9h4 对话框切换三种限流策略与超发槽位：smooth 禁超发、留排队上限；legacy 全禁；adaptive 全开并支持热改超发 3→2',
      disSm === false && disSmB === true && h9h4s.concurrentMode === 'smooth'
      && disLeg === true && disLegB === true && h9h4a.concurrentMode === 'legacy'
      && disAd === false && disAdB === false && h9h4b.concurrentMode === 'adaptive' && h9h4b.adaptiveConcurrencyBoost === 3 && h9h4c.adaptiveConcurrencyBoost === 2,
      json([disSm, disSmB, h9h4s.concurrentMode, disLeg, disLegB, h9h4a.concurrentMode, disAd, disAdB, h9h4b.concurrentMode, h9h4b.adaptiveConcurrencyBoost, h9h4c.adaptiveConcurrencyBoost]));
    // 9h5 2026-12-24e：并发触顶溢出兜底控件 + 模型兜底可视化编辑器（与高级 JSON 双向同步 + 保存热生效 + 还原）
    const ovUi = await ev(`(() => {
      var ov = document.getElementById('s_conc_overflow'), idle = document.getElementById('s_conc_idle');
      var initDis = idle.disabled;
      ov.checked = true; ov.dispatchEvent(new Event('change', { bubbles: true }));
      var onDis = idle.disabled;
      idle.value = '7';
      document.getElementById('s_fb_add').click();
      var rows = document.querySelectorAll('#s_fb_list .fbr');
      var lastRow = rows[rows.length - 1];
      lastRow.querySelector('.fb-src').value = 'kimi-k3.2-flash';
      lastRow.querySelector('.fb-dst').value = 'glm-5.4';
      lastRow.querySelector('.fb-dst').dispatchEvent(new Event('input', { bubbles: true }));
      var synced = JSON.parse(document.getElementById('s_json').value).fallbacks;
      return { initDis: initDis, onDis: onDis, synced: synced, rowCount: rows.length };
    })()`);
    await saveDlg(``);
    const h9h5 = await health();
    const delSynced = await ev(`(() => {
      var rows = document.querySelectorAll('#s_fb_list .fbr');
      rows[rows.length - 1].querySelector('.fb-del').click();
      return JSON.parse(document.getElementById('s_json').value).fallbacks;
    })()`);
    await saveDlg(`document.getElementById('s_conc_overflow').checked = false; document.getElementById('s_conc_overflow').dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('s_conc_idle').value = '5';`);
    const h9h5r = await health();
    check('9h5 对话框「并发触顶溢出兜底」与可视化「模型兜底」：未勾禁空闲框，勾选启用；增删兜底规则实时同步高级 JSON 并热加载保存生效，还原恢复',
      ovUi.initDis === true && ovUi.onDis === false && eq(ovUi.synced['kimi-k3.2-flash'], [glm])
      && h9h5.concurrentOverflowFallback === true && h9h5.concurrentOverflowIdleMinutes === 7 && eq(h9h5.fallbacks['kimi-k3.2-flash'], [glm])
      && !('kimi-k3.2-flash' in delSynced) && h9h5r.concurrentOverflowFallback === false && h9h5r.concurrentOverflowIdleMinutes === 5 && !('kimi-k3.2-flash' in h9h5r.fallbacks),
      json([ovUi, h9h5.concurrentOverflowFallback, h9h5.concurrentOverflowIdleMinutes, h9h5r.concurrentOverflowFallback]));
    await setPost({ groups: { weights: { a: 2, c: 4 } } });
    // 9i：展开「上游详情」抽屉并确认刷新后保持展开；切回「会话」tab 并确认页头夜间规则同步
    await ev(`document.getElementById('up_tog').click(); 1`);
    await delay(2600);
    const drKept = await ev(`JSON.stringify({ expanded: document.getElementById('up_tog').getAttribute('aria-expanded'), open: !document.getElementById('up_drawer').hidden, head: document.getElementById('head').textContent })`);
    const d9j = JSON.parse(drKept);
    check('9i 上游详情抽屉可展开且刷新后保持打开；页头夜间规则回到「未到时段 · 23:00–08:59 …」', d9j.expanded === 'true' && d9j.open === true && d9j.head.includes('未到时段 · 23:00–08:59'), drKept.slice(0, 300));
    await ev(`document.querySelector('#tabs a[href="?tab=sessions"]').click(); 1`); await delay(600);
    await setPost({ pool: { pick: 'session-sticky', holdSeconds: 300 } });

    // ---- 10 会话备注（页面） ----
    await setPost({ refreshS: 3 });
    await send('Page.navigate', { url: relay + '/__relay_proxy_recent?tab=sessions' }); await delay(400);
    const N1 = randomUUID(), N2 = randomUUID();
    await call(N1); await call(N2); await delay(3600);      // 等页面刷新出这两行
    const cellN = u => `td.nc[data-sid="${sid(u)}"]`;
    await ev(`document.querySelector('${cellN(N1)} button.nb').click(); 1`); await delay(200);
    const n10a = await ev(`(function () { var i = document.querySelector('${cellN(N1)} input.ni'); return JSON.stringify({ has: !!i, value: i ? i.value : '', focus: document.activeElement === i, ml: i ? i.maxLength : 0 }); })()`);
    check('10a 点会话摘要后面的 ✎：那一格变成输入框（空的、拿到焦点、最多 40 个字符）', n10a.includes('"has":true') && n10a.includes('"value":""') && n10a.includes('"focus":true') && n10a.includes('"ml":40'), n10a);
    const note10 = '生产机 <b>& "引号"';
    await ev(`(function () { var i = document.querySelector('${cellN(N1)} input.ni'); i.value = ${json(note10)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1; })()`); await delay(1000);
    const n10b = await ev(`(function () { var c = document.querySelector('${cellN(N1)}'), t = c.querySelector('.snt'); return JSON.stringify({ note: c.getAttribute('data-note'), text: t ? t.textContent : null, title: t ? t.getAttribute('title') : null, input: !!c.querySelector('input'), rawTag: c.innerHTML.includes('<b>&'), err: document.getElementById('err').textContent, btn: c.querySelector('button.nb').getAttribute('title') }); })()`);
    const j10 = await state();
    check('10b 输入备注、回车：代理里存上了（JSON 的 sessions[].note、顶上的 notes）；页面刷新后那一格显示备注（文字原样，HTML 转义了），✎ 的提示变成"编辑备注"；右上角没有报错', JSON.parse(n10b).note === note10 && JSON.parse(n10b).text === note10 && JSON.parse(n10b).title === '备注：' + note10 && JSON.parse(n10b).input === false && JSON.parse(n10b).rawTag === false && JSON.parse(n10b).err === '' && JSON.parse(n10b).btn === '编辑备注' && sessionOf(j10, N1).note === note10 && j10.notes[sid(N1)] === note10, n10b);
    const n1Uid = N1.toLowerCase();
    check('10c 「调用」tab 的会话 ID 一栏显示前 8 位（带 data-copy 全量 UUID）并跟着显示备注（鼠标停上去是全文）', (await html('recent')).includes(`<code class="sid" data-copy="${n1Uid}" title="Claude CLI Session ID：${n1Uid}（点击复制完整 UUID；摘要 ${sid(N1)}）">${n1Uid.slice(0, 8)}</code><span class="sn" title="备注：${esc10(note10)}">${esc10(note10)}</span>`), '');
    await ev(`document.querySelector('${cellN(N1)} button.nb').click(); 1`); await delay(150);
    const n10d = await ev(`(function () { var i = document.querySelector('${cellN(N1)} input.ni'); var v = i ? i.value : null; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); var c = document.querySelector('${cellN(N1)}'); return JSON.stringify({ pre: v, input: !!c.querySelector('input'), text: (c.querySelector('.snt') || {}).textContent }); })()`);
    check('10d 再点 ✎：输入框里是现有的备注；按 Esc 还原成原来的样子（备注还在，没有重新取数）', JSON.parse(n10d).pre === note10 && JSON.parse(n10d).input === false && JSON.parse(n10d).text === note10, n10d);
    await ev(`document.querySelector('${cellN(N2)} button.nb').click(); 1`); await delay(150);
    await call(N1);                                        // 有一条新记录：数据变了，下一轮刷新本来会换 pane
    await delay(4500);                                     // 间隔 3 秒：至少跨过一轮
    const n10e = await ev(`(function () { var i = document.querySelector('${cellN(N2)} input.ni'); return JSON.stringify({ input: !!i, focus: document.activeElement === i }); })()`);
    check('10e 正在写备注（输入框有焦点）时页面刷新不换 pane（写了一半的内容不会丢）；代理那边其实已经有新记录了', n10e.includes('"input":true') && n10e.includes('"focus":true') && sessionOf(await state(), N1).calls === 2, n10e);
    await ev(`document.activeElement.blur(); 1`); await delay(4500);
    check('10f 失焦以后下一轮刷新把 pane 换成新的（输入框收起了）', (await ev(`!!document.querySelector('${cellN(N2)} input.ni')`)) === false, '');
    await ev(`document.querySelector('${cellN(N2)} button.nb').click(); 1`); await delay(150);
    await ev(`(function () { var i = document.querySelector('${cellN(N2)} input.ni'); i.value = 'x'.repeat(45); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1; })()`); await delay(900);
    const n10g = await ev(`(function () { var c = document.querySelector('${cellN(N2)}'), i = c.querySelector('input'); return JSON.stringify({ input: !!i, len: i ? i.value.length : 0, note: c.getAttribute('data-note'), err: document.getElementById('err').textContent }); })()`);
    check('10g 保存没成功（脚本硬塞进去 45 个字符，超过 40）：输入框还在、写的内容留着，右上角写「备注没存上（…最长 40 个字符）」', n10g.includes('"input":true') && n10g.includes('"len":45') && n10g.includes('"note":""') && n10g.includes('备注最长 40 个字符'), n10g);
    await ev(`(function () { var i = document.querySelector('${cellN(N2)} input.ni'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1; })()`);
    check('10h 整个过程（取数、设置、备注）页面脚本没有抛异常', exceptions === 0, 'exceptions=' + exceptions);
    await ev(`(function () { var s = document.querySelector('select.sp[data-sid="${sid(N1)}"]'); s.focus(); s.value = '1'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`); await delay(1000);
    const n10i = await ev(`(function () { var s = document.querySelector('select.sp[data-sid="${sid(N1)}"]'), c = document.querySelector('${cellN(N1)} code.sid'); return JSON.stringify({ cls: s ? s.className : '', val: s ? s.value : '', copy: c ? c.getAttribute('data-copy') : '', txt: c ? c.textContent : '', err: document.getElementById('err').textContent }); })()`);
    const o10i = JSON.parse(n10i);
    check('10i 浏览器内切换「优先级」下拉框为优先：POST ?priority=1 生效并高亮 .sp.hi，且 code.sid 展示前 8 位、data-copy 为完整 36 位 UUID', o10i.cls === 'sp hi' && o10i.val === '1' && o10i.copy === N1.toLowerCase() && o10i.txt === N1.toLowerCase().slice(0, 8) && o10i.err === '' && sessionOf(await state(), N1).priority === 1 && exceptions === 0, n10i);
    await ev(`(function () { var s = document.querySelector('select.sp[data-sid="${sid(N1)}"]'); s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`); await delay(600);
  } finally {
    try { ws?.close(); browser.kill(); } catch { /* 已经走了 */ }
    await delay(600);
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* 无妨 */ }
  }

  console.log('=== 11 会话备注：接口、持久化 ===');
  const A = randomUUID(), B = randomUUID(), C = randomUUID();
  for (const s of [A, B, C]) await call(s);
  const n11 = [await notePost('zzz', 'x'), await notePost('ABCDEF0123456', 'x'), await notePost(sid(A), 5), await notePost(sid(A)), await notePost(sid(C), 'y'.repeat(41)), await notePost(sid(C), 'z'.repeat(40))];
  check('11a 格式检查：会话摘要不是 12 位十六进制 → 400；note 不是文字 / 没带 → 400；超过 40 个字符 → 400；正好 40 个字符 → 200', eq(n11.map(r => r.status), [400, 400, 400, 400, 400, 200]) && sessionOf(await state(), C).note === 'z'.repeat(40), n11.map(r => r.status + ' ' + (r.j?.error || '')).join(' | '));
  const n11b = [await notePost(sid(randomUUID()), 'x'), await notePost(sid(C), '')];
  check('11b 给一个没见过的会话写备注 → 404「没有这个会话」；删除是 200', n11b[0].status === 404 && n11b[1].status === 200 && n11b[1].j.note === '' && !sessionOf(await state(), C).note, n11b.map(r => r.status).join(','));
  const n11c = await notePost(sid(randomUUID()), '');
  check('11c 删除一个本来就没有备注（会话也没见过）→ 200，什么都不做（别人的备注不受影响）', n11c.status === 200 && n11c.j.note === '' && (await state()).notes[sid(C)] === undefined, n11c.body);
  const n11d = await notePost(sid(A), '  甲\n\n乙   丙\t丁 \u0001');
  check('11d 备注里的换行、连续空白、控制字符压成一个空格，两头去掉空白', n11d.status === 200 && n11d.j.note === '甲 乙 丙 丁' && sessionOf(await state(), A).note === '甲 乙 丙 丁', n11d.body);
  const raw11 = '<img src=x onerror=alert(1)>&"\'';
  const n11e = await notePost(sid(A), raw11), h11 = await html('sessions'), row11 = rowOf(h11, A), h11r = await html('recent');
  check('11e 备注里的 HTML 原样显示（页面里是转义过的，不会当成标签执行）；JSON 里是原文', n11e.status === 200 && row11.note === '&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;' && row11.inner.includes('&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;</span>') && !h11.includes('<img src=x') && !h11r.includes('<img src=x') && sessionOf(await state(), A).note === raw11, row11.note);
  await notePost(sid(A), 'A 的备注'); await notePost(sid(B), 'B 的备注');
  const j11f = await state(), h11f = await html('sessions'), a11 = await ajax('sessions'), a11u = await ajax('usage');
  check('11f 两个会话有备注：整份 JSON（sessions[].note + notes）、「会话」tab（data-note + 显示 + ✎ 的提示是"编辑备注"）都有', sessionOf(j11f, A).note === 'A 的备注' && sessionOf(j11f, B).note === 'B 的备注' && j11f.notes[sid(A)] === 'A 的备注' && j11f.notes[sid(B)] === 'B 的备注' && rowOf(h11f, A).note === 'A 的备注' && rowOf(h11f, A).inner.includes('<span class="snt" title="备注：A 的备注">A 的备注</span><button type="button" class="nb" title="编辑备注"') && !('note' in sessionOf(j11f, C)), '');
  check('11g ajax（会话 tab / 用量 tab）里也带着 notes；没备注的会话记录里没有 note 这一项（和以前的结构一样）', eq(a11.notes, j11f.notes) && eq(a11u.notes, j11f.notes) && !('note' in sessionOf(j11f, C)), json(a11.notes));
  const c11h = await call(C);                           // 用 C（A 得留在最久没活动的位置上，下一段要它先被淘汰）
  check('11h 备注只是显示，不参与任何选路：C 的下一条请求照旧发 OpenCode 的 Flash', c11h.sent[0].site === 'opencode' && c11h.sent[0].model === flash, '');
  // 持久化 + 会话被淘汰以后备注还在
  handWrite({ ...config, persist_file: statePath, session_max: 3, recent_page_count: 3 });   // 会话上限 = session_max（2026-12-17 起）；recent_page_count 只管"最近调用"
  check('11i 打开落盘、会话上限 3 个（session_max，热加载）：多出来的会话马上淘汰，剩下最近的 A、B、C', await waitOk(async () => (await health()).persist?.file === path.resolve(statePath) && (await health()).sessions?.max === 3 && (await health()).recent.max === 3 && eq((await state()).sessions.map(s => s.id), [sid(C), sid(B), sid(A)]), 5000), json([(await health()).persist, (await state()).sessions.map(s => s.id)]));
  const D = randomUUID();
  await call(D);                                          // 上限 3 个：A 是最久没活动的，被淘汰
  const j11j = await state(), h11j = await html('sessions');
  await save();
  const f11j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  check('11j D 进来以后 A 被淘汰（会话列表、页面的"会话"tab 里都没有它了），它的备注还留着：存到状态文件里的 notes 里 A 和 B 的都在', !sessionOf(j11j, A) && !h11j.includes(`data-sid="${sid(A)}"`) && f11j.notes.some(n => n[0] === sid(A) && n[1] === 'A 的备注') && f11j.notes.some(n => n[0] === sid(B) && n[1] === 'B 的备注'), json(f11j.notes));
  check('11k 给一个已经被淘汰、但还有备注的会话删备注 → 200；删掉以后它不在会话列表里，再想写新的 → 404', (await notePost(sid(A), '')).status === 200 && (await notePost(sid(A), '新')).status === 404, '');
  await call(A);                                          // A 的下一条请求来了：又回到列表里（最久的 B 被淘汰，B 的备注留着）
  const j11l = await state(), c11l = (await notePost(sid(A), 'A 的备注')).status, h11l = await html('sessions');
  check('11l A 又回到列表里（B 被淘汰）；给 A 写备注又是 200；「会话」tab 里 A 那一行带着备注', !!sessionOf(j11l, A) && !sessionOf(j11l, B) && eq(j11l.sessions.map(s => s.id), [sid(A), sid(D), sid(C)]) && c11l === 200 && rowOf(h11l, A)?.note === 'A 的备注', json(j11l.sessions.map(s => s.id)));
  await save();
  const f11 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  check('11m 落盘：状态文件里有 notes（[会话摘要, 文字, 时刻]）：A 和 B 的都在（B 已经不在会话列表里了）；文件里没有 key 明文', Array.isArray(f11.notes) && f11.notes.some(n => Array.isArray(n) && n[0] === sid(A) && n[1] === 'A 的备注' && n[2] > 0) && f11.notes.some(n => n[0] === sid(B) && n[1] === 'B 的备注') && !/main-1234|alternate-1234/.test(fs.readFileSync(statePath, 'utf8')), json(f11.notes));
  const t11 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  t11.notes.push(['notahex', '坏摘要', 1], [sid(B) + '0', '多一位', 1], ['123456789abc', '   ', 1], ['abcdef012345', 123, 1], 'nope', null, ['fedcba654321', '合法的新备注', 'x']);
  fs.writeFileSync(statePath, json(t11));
  await restart();
  const j11n = await state(), h11n = await html('sessions');
  await save();
  const f11n = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const got11 = f11n.notes.map(n => n[0]);
  check('11n 存盘 → 重启：备注读回来了（A 在会话列表里、带着备注）；状态文件被手改坏的那几项（摘要不对、空文字、文字不是字符串、不是数组…）只丢那一项，合法的照样收下', sessionOf(j11n, A).note === 'A 的备注' && rowOf(h11n, A)?.note === 'A 的备注' && [sid(A), sid(B), 'fedcba654321'].every(id => got11.includes(id)) && ['notahex', sid(B) + '0', '123456789abc', 'abcdef012345'].every(id => !got11.includes(id)) && f11n.notes.length === t11.notes.filter(n => Array.isArray(n) && /^[\da-f]{12}$/.test(String(n[0])) && typeof n[1] === 'string' && n[1].trim()).length && f11n.notes.find(n => n[0] === 'fedcba654321')[2] === 0, json(f11n.notes));
  check('11o 重启以后的页面和 JSON 里没有 key 明文', !/main-1234|alternate-1234/.test(await page()) && !/main-1234|alternate-1234/.test(JSON.stringify(j11n)), '');

  console.log('=== 12 官方额度的标签（脚本副本把 opencode.ai 指到假上游） ===');
  mode.usage = 'ok';
  const q12 = async () => { const h = await page(); return h.match(/<span class="qlabel">官方剩余额度<\/span>(.*?)<span class="qmeters">/)?.[1]; };
  const at12 = clock('16', '20:00:00');
  setTime('16', '20:00:00'); await delay(300);
  await page(); await delay(200);                          // 重启后第一次打开页面：顺手去查一次额度，等它查完
  const t12a = await q12();
  check('12a 刚查到（不到 75 秒）：没有标签', t12a === '' && (await state()).goQuota?.stale === false, JSON.stringify(t12a));
  addTime(80000);
  const t12b = await q12();
  check('12b 数据超过 75 秒（页面刚打开、正在重新查）：标签是「更新中…」（灰色），不再是「旧数据」', t12b === '<em class="upd">更新中…</em>', JSON.stringify(t12b));
  await delay(150);
  check('12c 查完了：标签没有了（数据是刚查到的）', (await q12()) === '' && (await state()).goQuota.at === at12 + 80000, JSON.stringify(await q12()));
  mode.usage = 'fail';
  addTime(80000);
  check('12d 这次没查成：先显示「更新中…」（正在查）', (await q12()) === '<em class="upd">更新中…</em>', JSON.stringify(await q12()));
  await delay(150);
  const t12e = await q12(), j12 = await state();
  check('12e 查失败了：标签是「更新失败，显示上次数据」（红色）；数字还是上一次查到的那一份；JSON 里 goQuota.stale = true', t12e === '<em class="err">更新失败，显示上次数据</em>' && j12.goQuota.stale === true && j12.goQuota.at === at12 + 80000 && j12.goQuota.meters.rolling.remaining === 90, json([t12e, j12.goQuota.stale, j12.goQuota.at - at12]));
  mode.usage = 'ok';
  addTime(80000);
  await q12(); await delay(200);                          // 这一次请求顺手去查（查成以前标签还是"更新失败"），等它查完再看
  check('12f 下一次查成了：回到没有标签', (await q12()) === '' && (await state()).goQuota.stale === false, JSON.stringify(await q12()));

  console.log('=== 13 19b C-08 设置页保存 go_free 热开关与状态保护 ===');
  {
    const fx = await createGoFreeFixture('settings-c08');
    try {
      fx.setClock('12:00:00', 19);
      const nsId = 'synthetic-nonsuffix';
      const nsItem = { ...publicFree(nsId), go: { monthly_usage: null, training: false, zdr: false, free: true } };
      fx.catalog = [nsItem, publicFree(GF_A)];
      await fx.boot({ waitEligible: 2 });
      const sf = path.join(path.dirname(fx.persistFile), 'go-free-' + fx.port, 'go-free-state.v1.json');
      const beforeTxt = fs.readFileSync(sf, 'utf8'), beforeM = fs.statSync(sf).mtimeMs;
      const s0 = (await fx.manage('settings=1')).json;
      check('13a 设置数据含 go_free 配置且无 key 明文', s0?.routing?.go_free?.enabled === true && s0.routing.go_free.pinned_ids.includes('beam-contributor') && !/go-key-0001|main-1111/.test(JSON.stringify(s0)), json(s0?.routing?.go_free));
      const gfOff = { ...s0.routing.go_free, enabled: false };
      const pOff = await fx.manage('settings=1', { post: true, body: { routing: { go_free: gfOff } } });
      const offOk = await waitOk(async () => (await fx.health()).routing?.goFree?.enabled === false, 6000);
      fx.resetHits();
      const rRefresh = await fx.refresh({ force: true });
      const rV = await fx.ask(GF_V), rP = await fx.ask(nsId), rG = await fx.ask(GF_GLM);
      await delay(200);
      check('13b 设置页关 go_free 热生效：不改状态文件/不发现/不探测，V 与受保护无后缀 503，普通 GLM 200',
        pOff.status === 200 && pOff.json?.ok === true && pOff.json?.changed?.includes('go_free') && pOff.json?.settings?.routing?.go_free?.enabled === false && offOk && rRefresh.status === 409 && rV.status === 503 && rP.status === 503 && rG.status === 200 && fx.catalogHits.length === 0 && fx.probeHits.length === 0 && fx.seq().join(',') === 'main/' + GF_GLM && fs.readFileSync(sf, 'utf8') === beforeTxt && fs.statSync(sf).mtimeMs === beforeM,
        json([pOff.status, pOff.json?.changed, offOk, rRefresh.status, rV.status, rP.status, rG.status, fx.catalogHits.length, fx.probeHits.length]));
      const cfgFileFx = path.join(fx.dir, 'relay-proxy.config.json');
      const pBad = await fx.manage('settings=1', { post: true, body: { routing: { go_free: { ...gfOff, pinned_ids: ['go-free'] } } } });
      check('13c 非法 go_free 保存 400：配置文件不动、内存仍关闭',
        pBad.status === 400 && /go-free/.test(String(pBad.json?.error || '')) && (await fx.health()).routing.goFree.enabled === false && JSON.parse(fs.readFileSync(cfgFileFx, 'utf8')).go_free.enabled === false,
        json([pBad.status, pBad.json?.error]));
      const pOn = await fx.manage('settings=1', { post: true, body: { routing: { go_free: { ...gfOff, enabled: true } } } });
      const onOk = await waitOk(async () => (await fx.health()).routing?.goFree?.enabled === true, 6000);
      await fx.waitEligible(2, 12000);
      fx.resetHits();
      const rV2 = await fx.ask(GF_V);
      check('13d 设置页重新开启：热生效、自动刷新并恢复候选，V 200 只发一次 go/A',
        pOn.status === 200 && pOn.json?.ok === true && onOk && rV2.status === 200 && fx.hits.length === 1 && fx.hits[0].site === 'go' && fx.hits[0].model === GF_A,
        json([pOn.status, pOn.json?.changed, onOk, rV2.status, fx.hits.map(h => h.site + '/' + h.model)]));
      const pCapOk = await fx.manage('settings=1', { post: true, body: { routing: { model_capabilities: { 'kimi-k3.2-flash@new-api': { efforts: ['low', 'high', 'max'] } } } } });
      const pCapBad = await fx.manage('settings=1', { post: true, body: { routing: { model_capabilities: { 'kimi-k3.2-flash@new-api': { efforts: ['low', 'turbo'] } } } } });
      check('13e 设置页 model_capabilities.efforts 校验：合法 200 且归一透出，非法 400 且保留原值',
        pCapOk.status === 200 && json(pCapOk.json?.settings?.routing?.model_capabilities?.['kimi-k3.2-flash@new-api']?.efforts) === '["low","high","max"]'
        && pCapBad.status === 400 && /efforts/.test(String(pCapBad.json?.error || ''))
        && json((await fx.manage('settings=1')).json?.routing?.model_capabilities?.['kimi-k3.2-flash@new-api']?.efforts) === '["low","high","max"]',
        json([pCapOk.status, pCapBad.status, pCapBad.json?.error]));
    } finally { await fx.close(); }
  }
} catch (e) { fail++; console.log('FAIL  exception: ' + (e && e.stack || e)); }
finally { await stop(); mock.close(); mock.closeAllConnections(); }
console.log(`PASS ${pass} checks（设置 / 夜间规则 / 备注 / 刷新间隔）${fail ? `，FAIL ${fail}` : ''}`);
if (!fail) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留着也无妨 */ } } else console.log('kept: ' + root);
process.exit(fail ? 1 : 0);
