// mirror_local.mjs — 在本地搭一个"和线上同形"的环境，把上线后要跑的两个检查脚本对它完整跑一遍（2026-12-17a 起）：
//   verify_page.mjs 全套经一个改写 Host 的小转发访问 —— 模拟 frp 入口：代理看到的不是本机直连，管理端点统一口令（401、GET save=1 的 405）都测得到；
//   test_live.mjs 的副本（8 项，带 live 标记时）—— 无头 Edge 经这个"入口"打开页面。两个脚本都只改开头两行（口令、网址），其余一字不动。
// 线上池子的样子照搬、内容全是假的：10 把假 key 分在 a(5) / b(2) / c(1) / d(1) / e(1)，另有 opencode 和 zhipu（假令牌）；
// 口令（假的）、落盘、会话分流、兜底链都照线上的配置。先打一轮请求（几个会话、几种模型、一条额度报错、一个强制模型、两条备注），等探测和官方额度回来，再跑检查。
// 改了 verify_page.mjs / test_live.mjs 的断言、或者换了母本，先在这里跑一遍 —— 不然脚本自己的错要到线上切换完才发现（2026-12-16h：test_live 里一个变量重名就是这么查出来的）。
// 用法（在 scripts 下）: node mirror_local.mjs <dev 母本目录> <工作目录> <off|default|pending|active> [persist] [live] [shots]   （母本目录 = 入口 + core\）
//   off      夜间规则关着（页头那一行 = 关）
//   default  配置里不写夜间的三项（代理用默认值：开着、23:00–08:59；此刻在不在时段里看时钟）
//   pending  开着、时段 03:00–03:59（页头 = 未到时段）
//   active   开着、时段 00:00–23:59（页头 = 生效中；发 New API 的请求都改发 OpenCode；不探测主站）
//   persist  配置里带 persist_file（落盘打开，对上 verify_page 里"落盘"那条的"已开"分支）
//   live     跑完 verify 以后再跑一份 test_live.mjs 的副本（只读；用了固定的调试端口 9334，别和套件同时跑）
//   shots    用无头 Edge 截几张图（用量页、设置对话框、会话 tab、调用 tab、分组页，桌面 1400×900 和手机 390×760）→ <工作目录>\shots\<变体>-*.png
// 结果：<工作目录>\mirror.out 是完整的输出；屏幕上只打 FAIL / INFO 行和每条 PASS 的开头。
// 注意：Git Bash 之类的环境里有 HTTP_PROXY 时 curl 连 http://127.0.0.1 也交给代理 —— 跑的时候要带 NO_PROXY=127.0.0.1,localhost（PowerShell 工具里一般没有这个变量）。
// 四个变体各跑一遍最稳：2026-12-17a 四种都是 46 项 ALL PASS；带 live 时再跑 test_live.mjs（8 项，合计 55 PASS）。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawnSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ENTRY, copyBuild } from './lib/relay-build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));   // verify_page.mjs / test_live.mjs 和本脚本在同一个目录
const [,, master, root, variant = 'off', ...flags] = process.argv;
if (!master || !root) throw Error('usage: node mirror_local.mjs <dev 母本> <工作目录> <off|default|pending|active> [persist] [live] [shots]');
if (!['off', 'default', 'pending', 'active'].includes(variant)) throw Error('变体只能是 off / default / pending / active');
fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root, { recursive: true });
const fwd = p => p.replace(/\\/g, '/');
const sha = s => createHash('sha256').update(s).digest('hex');
const flash = 'deepseek-v4.1-flash';
const USER = 'mirror', PW = 'mirror-pass';
const write = (f, v) => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n'); return p; };

// ---- 假上游：New API 和 OpenCode 同一个服务（OpenCode 的网址多一段 /inference/go/anthropic 前缀） ----
const RG = new Map();                                        // 假 key → 它在"中转"那边的分组名（代理来问分组时回 503，报文里带着）
const ADVERTISED = ['glm-5.4', 'kimi-k3', 'minimax-m4', 'deepseek-v4.1-flash', 'MiniMax-M3.1-Flash'];
const keyOf = req => { const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '')); return m ? m[1].trim() : ''; };
const SHAPES = [[900, 0, 225000, 214], [2281, 0, 224128, 1416], [1200, 36000, 180000, 830]];
const mock = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const key = keyOf(req);
  if (req.method === 'GET' && /\/v1\/usage$/.test(req.url)) {   // OpenCode Go 的官方额度：三个窗口
    const meter = { percent: 12.5, resetsAt: new Date(Date.now() + 3600e3).toISOString(), status: 'ok' };
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ usage: { rolling: meter, weekly: meter, monthly: meter } }));
  }
  if (req.headers['x-relay-proxy-probe']) {                    // 代理的探测：问分组的小请求必须带 content-type: application/json（否则回 400），带对了回 503（报文里带分组名），问模型清单的回清单
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: ADVERTISED.map(id => ({ id, object: 'model' })) })); }
    if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 400, message: '未指定模型名称，模型名称不能为空' } })); }
    res.writeHead(503, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 503, message: '分组 ' + (RG.get(key) || 'default') + ' 下模型 no-such-model-probe 无可用渠道 (request id: mockprobe)', type: 'new_api_error' } }));
  }
  if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
  let body = {}; try { body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(Buffer.concat(chunks)) : Buffer.concat(chunks)); } catch { body = {}; }
  if (String(req.headers['x-sample']).startsWith('fail')) {    // 额度报错（线上 fallback_error_pattern 里的 2056）
    res.writeHead(429, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 2056, message: '已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056) (request id: mock2056)', type: 'new_api_error' } }));
  }
  const [input, create, read, output] = SHAPES[Number(req.headers['x-sample'] || 0) % SHAPES.length];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const usage = { input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read, output_tokens: 1 };
  ev('message_start', { type: 'message_start', message: { id: 'msg_s', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } });
  await delay(120);                                           // 流式、生成 ≥ 50ms：代理会记输出速率
  ev('content_block_stop', { type: 'content_block_stop', index: 0 });
  ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { ...usage, output_tokens: output } });
  ev('message_stop', { type: 'message_stop' });
  res.end();
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port;
const freePort = async () => { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; s.close(); return p; };
const port = await freePort(), relay = 'http://127.0.0.1:' + port, stubPort = await freePort(), stub = 'http://127.0.0.1:' + stubPort;

// ---- 入口：只改 Host（代理据此判断"不是本机直连"） ----
const gate = http.createServer((req, res) => {
  const p = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: 'cloud.f-li.cn:6015' } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(p);
}).listen(stubPort, '127.0.0.1');
await once(gate, 'listening');

// ---- 脚本副本（只把"哪个上游是 OpenCode Go"和官方额度的网址指到假上游）和配置 ----
const masterDir = fs.statSync(master).isDirectory() ? master : path.dirname(master);   // 母本目录（入口 + core\）
const script = copyBuild(root, { from: masterDir, patch: (s, rel) => {   // 整份 build 复制过来（入口 + core\），只改入口里两处 OpenCode 网址
  if (rel !== ENTRY) return s;
  for (const [a, b] of [["d.url.origin === 'https://opencode.ai'", 'd.url.origin === ' + JSON.stringify(base)], ["'https://opencode.ai/inference/go/v1/usage'", JSON.stringify(base + '/inference/go/v1/usage')]]) {
    if (s.split(a).length - 1 !== 1) throw Error('母本里找不到（或者不止一处）：' + a);
    s = s.replace(a, () => b);
  }
  return s;
} });
const groups = { a: 5, b: 2, c: 1, d: 1, e: 1 }, notes = { a: 'rocky', b: 'hxj', c: 'mse', d: 'zy', e: 'czc' }, keys = [];
for (const [g, n] of Object.entries(groups)) for (let i = 1; i <= n; i++) { const k = `fake-${g}${i}-k0${String(keys.length + 1).padStart(2, '0')}`; keys.push({ key: k, group: g }); RG.set(k, `relay-${g}`); }   // 末 4 位各不相同（页面按末 4 位给 key 配色）
const poolFile = write('keys.json', { _comment: '本地镜像：全是假 key', group_weights: { a: 2, b: 4, c: 4, d: 0, e: 4 }, group_notes: notes, keys, allow: ['client'] });
const cfg = {
  _comment: '本地镜像用的配置（口令、网址、文件路径都是假的）', upstream: base, port, host: '127.0.0.1', max_concurrent: 0, retry_waits_ms: [], final_retry_after_s: 15, idle_timeout_ms: 600000,
  log_file: fwd(path.join(root, 'proxy.log')),
  fallbacks: { 'glm-5.4': ['kimi-k3'], 'kimi-k3': ['glm-5.4'], 'MiniMax-M3.1-Flash': 'glm-5.3-flash' },
  fallback_error_pattern: '2056|Token Plan|使用上限|公平使用', fallback_cooldown_ms: 300000, fallback_probe_ms: 30000,
  recent_page_count: 30, recent_page_user: USER, recent_page_pass_sha256: sha(USER + ':' + PW),
  key_pool_file: poolFile, key_probes_per_level: 6, key_probe_budget_ms: 8000, key_pick: 'sticky', key_hold_seconds: 300,
  model_upstreams: {
    opencode: { base_url: base + '/inference/go/anthropic', models: [flash], token_file: write('opencode.token', 'fake-opencode-token-0000') },
    zhipu: { base_url: base + '/api/anthropic', models: ['glm-4-flash'], max_concurrent: 1, token_file: write('zhipu.token', 'fake-zhipu-token-9900') },
  },
  claude_session_routing: true, claude_session_idle_minutes: 10,
};
if (variant === 'off') cfg.night_opencode_enabled = false;
else if (variant === 'pending') Object.assign(cfg, { night_opencode_from: '03:00', night_opencode_to: '03:59' });
else if (variant === 'active') Object.assign(cfg, { night_opencode_from: '00:00', night_opencode_to: '23:59' });
if (flags.includes('persist')) Object.assign(cfg, { persist_file: fwd(path.join(root, 'state', 'relay-proxy-state.json')), persist_interval_s: 1800 });
const cfgFile = write('relay-proxy.config.json', cfg);

// ---- 起代理、打请求 ----
const child = spawn(process.execPath, [script], { windowsHide: true, stdio: 'ignore' });
const AUTH = 'Basic ' + Buffer.from(USER + ':' + PW).toString('base64');   // 管理端点统一口令（2026-12-17a）：health / json / POST 都要带
const pageAuth = 'http://' + encodeURIComponent(USER) + ':' + encodeURIComponent(PW) + '@127.0.0.1:' + port;
const health = async () => (await fetch(relay + '/__relay_proxy_health', { headers: { authorization: AUTH } })).json();
const json = async () => (await fetch(relay + '/__relay_proxy_recent?json=1', { headers: { authorization: AUTH } })).json();
const post = (p, body) => fetch(relay + '/__relay_proxy_recent' + p, { method: 'POST', headers: { authorization: AUTH, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sid = uuid => sha(uuid.toLowerCase()).slice(0, 12);
let out = '', prep = '';
try {
  let ok = false;
  for (let i = 0; i < 150 && !ok; i++) { try { ok = !!(await health()).build; } catch { /* 还没起来 */ } if (!ok) await delay(60); }
  if (!ok) throw Error('代理没起来');
  prep += 'health: build=' + (await health()).build + ' night=' + JSON.stringify((await health()).night) + '\n';
  const sess = Array.from({ length: 5 }, () => randomUUID());
  const models = ['glm-5.4', flash, 'kimi-k3', 'minimax-m4'];
  for (let i = 0; i < 14; i++) {
    const r = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sess[i % 5], 'x-sample': String(i % 3) }, body: JSON.stringify({ model: models[i % 4], max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'x'.repeat(40000) + i }] }) });
    await r.text();
  }
  const bad = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sess[4], 'x-sample': 'fail' }, body: JSON.stringify({ model: 'glm-5.4', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'x'.repeat(30000) }] }) });
  prep += 'quota-error request: ' + bad.status + '\n'; await bad.text();
  const f = await post('?force=1', { session: sid(sess[1]), model: 'kimi-k3' });
  const n1 = await post('?note=1', { session: sid(sess[0]), note: '看 & 试 <b>"引号"</b> 的备注' });
  const n2 = await post('?note=1', { session: sid(sess[2]), note: 'czc：kimi 那条会话，晚上看' });
  prep += `force=${f.status} note1=${n1.status} note2=${n2.status}\n`;
  let j = null;
  for (let i = 0; i < 120; i++) {                                   // 等：不在生效时段 = 9 把 key 都问到了分组和清单；官方额度回来了
    j = await json();
    const ks = j.groups.filter(g => g.upstream === 'new-api').flatMap(g => g.keys);
    if (ks.every(k => j.night.active || (k.relayGroup && k.models)) && j.goQuota && j.goQuota.stale === false) break;
    await delay(250);
  }
  const ks = j.groups.filter(g => g.upstream === 'new-api').flatMap(g => g.keys);
  prep += `keys probed=${ks.filter(k => k.relayGroup && k.models).length}/${ks.length} goQuota=${JSON.stringify(j.goQuota && j.goQuota.stale)} sessions=${(await json()).sessions.length} recent=${j.recent.length} night=${JSON.stringify(j.night)}\n`;

  // ---- verify_page.mjs：改两行（口令、网址）以后对入口跑 ----
  const src = fs.readFileSync(path.join(here, 'verify_page.mjs'), 'utf8');
  const a = src.indexOf('const lines = fs.readFileSync('), b = src.indexOf('const CRLF2 =');
  if (a < 0 || b < 0) throw Error('verify_page.mjs 头部变了，改写点找不到');
  const patched = src.slice(0, a) + `const user = '${USER}', pass = '${PW}';\nconst base = '${stub}/__relay_proxy_recent';\n` + src.slice(b);
  if (/envKeys|cloud\.f-li\.cn:6015\/__relay_proxy_recent'/.test(patched)) throw Error('改写后仍然带着线上入口或口令文件');
  const file = path.join(root, 'verify_page_copy.mjs');
  fs.writeFileSync(file, patched);
  const pages = path.join(root, 'pages'); fs.mkdirSync(pages, { recursive: true });
  // 入口（gate）跑在本进程里：不能用 spawnSync（它会把事件循环卡住，入口就转不动了），用异步的 spawn 等它结束
  const run = args => new Promise(res => { const p = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }); let so = '', se = ''; p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8'); p.stdout.on('data', d => so += d); p.stderr.on('data', d => se += d); p.on('close', code => res({ code, so, se })); });
  const r = await run([file, '', fwd(pages)]);
  out = r.so + (r.se ? '\n[stderr] ' + r.se : '') + (r.code ? `\n[exit ${r.code}]` : '');
  if (flags.includes('live')) {                                       // test_live.mjs 的副本：只读；经"入口"用无头 Edge 打开页面（要等套件跑完再带这个标记跑：它用固定的调试端口 9334）
    const src2 = fs.readFileSync(path.join(here, 'test_live.mjs'), 'utf8');
    const a2 = src2.indexOf('const lines = fs.readFileSync('), b2 = src2.indexOf('const url = ');
    if (a2 < 0 || b2 < 0) throw Error('test_live.mjs 头部变了，改写点找不到');
    const viaGate = 'http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:' + stubPort + '/';
    const p2 = src2.slice(0, a2) + `const user = '${USER}', pass = '${PW}';\n` + src2.slice(b2).replace("const url = 'https://cloud.f-li.cn:6015/__relay_proxy_recent';", `const url = '${stub}/__relay_proxy_recent';`).replace('https://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@cloud.f-li.cn:6015/', () => viaGate);
    if (/envKeys|cloud\.f-li\.cn/.test(p2)) throw Error('test_live 副本里还有线上入口或口令文件');
    const file2 = path.join(root, 'test_live_copy.mjs'); fs.writeFileSync(file2, p2);
    const r2 = await run([file2]);
    out += '\n--- test_live.mjs（镜像）---\n' + r2.so + (r2.se ? '\n[stderr] ' + r2.se : '') + (r2.code ? `\n[exit ${r2.code}]` : '');
  }
  if (flags.includes('shots')) {                                    // 无头 Edge 截图（直接开代理：网址里带口令 user:pass@）
    const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', prof = path.join(root, 'edgeprof'), dbg = http.createServer().listen(0, '127.0.0.1');
    await once(dbg, 'listening'); const dport = dbg.address().port; dbg.close();
    const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=' + dport, '--user-data-dir=' + prof, '--window-size=1400,900', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    const shotDir = path.join(root, 'shots'); fs.mkdirSync(shotDir, { recursive: true });
    try {
      let targets; for (let i = 0; i < 80; i++) { try { targets = await (await fetch('http://127.0.0.1:' + dport + '/json')).json(); if (targets.some(t => t.type === 'page')) break; } catch { /* 还没起来 */ } await delay(250); }
      const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
      await new Promise(ok2 => ws.addEventListener('open', ok2));
      let id = 0, exceptions = 0; const pending = new Map();
      ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') exceptions++; if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
      const send = (method, params = {}) => new Promise(ok2 => { const i = ++id; pending.set(i, ok2); ws.send(JSON.stringify({ id: i, method, params })); });
      const ev = async expr => { const x = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (x.result?.exceptionDetails) throw Error('页面里求值出错：' + JSON.stringify(x.result.exceptionDetails.exception?.description || x.result.exceptionDetails.text)); return x.result?.result?.value; };
      const shot = async name => { const x = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shotDir, `${variant}-${name}.png`), Buffer.from(x.result.data, 'base64')); };
      await send('Page.enable'); await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent' }); await delay(2000); await shot('usage');
      await ev(`document.getElementById('gear').click(); 1`); await delay(1200); await shot('dialog');
      await ev(`(function () { var els = document.querySelectorAll('#dlg, #dlg .db, #dlg .dcard'); for (var i = 0; i < els.length; i++) els[i].scrollTop = els[i].scrollHeight; return 1; })()`); await delay(400); await shot('dialog-bottom');
      await ev(`document.getElementById('dgx').click(); 1`); await delay(400);
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent?tab=sessions' }); await delay(2000); await shot('sessions');
      await ev(`(function () { var b = document.querySelector('#pane button.nb'); if (b) b.click(); return 1; })()`); await delay(500); await shot('sessions-note-edit');
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent?tab=recent' }); await delay(2000); await shot('recent');
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent?tab=groups' }); await delay(2000); await shot('groups');
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });   // 手机排版（≤ 720 px）：tab 栏可横向滑动、设置按钮固定在右边
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent' }); await delay(2000); await shot('usage-mobile');
      await ev(`document.getElementById('gear').click(); 1`); await delay(1200); await shot('dialog-mobile');
      await ev(`(function () { var els = document.querySelectorAll('#dlg, #dlg .db, #dlg .dcard'); for (var i = 0; i < els.length; i++) els[i].scrollTop = els[i].scrollHeight; return 1; })()`); await delay(400); await shot('dialog-mobile-bottom');
      await ev(`document.getElementById('dgx').click(); 1`); await delay(300);
      await send('Page.navigate', { url: pageAuth + '/__relay_proxy_recent?tab=sessions' }); await delay(2000); await shot('sessions-mobile');
      await send('Emulation.clearDeviceMetricsOverride');
      out += `\nshots: exceptions=${exceptions} -> ${shotDir}`;
    } catch (e) { out += '\nshots exception: ' + (e && e.stack || e); }
    finally { browser.kill(); }
  }
} catch (e) { out += (out ? '\n' : '') + 'exception: ' + (e && e.stack || e); }
finally { child.kill(); mock.close(); mock.closeAllConnections(); gate.close(); gate.closeAllConnections(); }

const L = out.split(/\r?\n/), passN = L.filter(l => /^PASS/.test(l)).length, failN = L.filter(l => /^FAIL/.test(l)).length;
const outFile = path.join(root, 'mirror.out');
fs.writeFileSync(outFile, prep + out);
console.log(`=== mirror ${variant} ${flags.join(' ') || '-'}: ${passN} PASS, ${failN} FAIL  ${L.filter(l => /^(ALL PASS|FAILED)/.test(l)).join(' ')}  ${/exception:/.test(out) ? 'EXCEPTION' : ''}   (${outFile})`);
for (const l of L) if (/^FAIL|^INFO|exception|stderr|Error|shots|exit /.test(l)) console.log(l.length > 420 ? l.slice(0, 420) + ' …' : l);
console.log('--- PASS ---');
for (const l of L) if (/^PASS/.test(l)) console.log(l.length > 118 ? l.slice(0, 118) + ' …' : l);
process.exit(0);
