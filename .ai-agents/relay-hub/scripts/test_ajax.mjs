// test_ajax.mjs — 用无头 Edge（DevTools 协议）实测查询页面的脚本刷新。全部是本地实例（不碰线上）：
//   8420（127.0.0.1）跑主要场景；8421 / 8423 绑在 127.0.0.2 上、要口令（Host 不是 127.0.0.1，代理就按"经入口"处理），
//   用来测两种真实的口令路径：网址里带口令打开、弹框里输口令打开（CDP 代答弹框）。2026-12-17 起主实例也要口令（管理端点一律 Basic Auth，本机直连不豁免）：
//   浏览器那一侧用 CDP 的 Network.setExtraHTTPHeaders 带上；J0 先测不带口令 / 带错口令 → 401。mock 上游 4018 共用。
// 检查：不再整页刷新、数据变了才换内容、切 tab 不跳页、悬停读数在刷新后不丢、取失败的提示和恢复、401 的处理、后台不取、换版（build 变了）自动整页重载、
//       图下面"额度限制"那一块（key × 模型列出近 24 小时的额度错误；它的高度算进图的高度上限）。
// 用法: node test_ajax.mjs（要和 PowerShell 套件错开：共用 %TEMP%\ai\relay-retry-proxy\dev 和 4018 / 8420 端口）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法
import { createGoFreeFixture, publicFree, GF_A, GF_B, GF_GLM, GF_KIMI } from './lib/go-free-19b-kit.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), t = path.join(os.tmpdir(), 'ai', 'relay-retry-proxy', 'dev').replace(/\\/g, '/'), mock = path.join(here, 'mock_chain.mjs').replace(/\\/g, '/');   // t = 工作目录（%TEMP%\ai\relay-retry-proxy\dev）；mock_chain.mjs 和本脚本在同一个目录
fs.mkdirSync(t, { recursive: true });
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const base = 'http://127.0.0.1:8420', url = base + '/__relay_proxy_recent', A1 = 'http://127.0.0.2:8421/__relay_proxy_recent', A2 = 'http://127.0.0.2:8423/__relay_proxy_recent';
const USER = 'tester', PW = 's3cret', ADMIN = 'Basic ' + Buffer.from(`${USER}:${PW}`).toString('base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + String(detail).split(PW).join('<pw>') + ')' : ''}`); };
const killAll = () => { try { execFileSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain|ai\\\\relay-retry-proxy' -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { stdio: 'ignore' }); } catch { /* ignore */ } };   // 保险起见把本脚本自己的进程排除在外

killAll();
for (const f of ['now.txt', 'page.hdr', 'page.out']) { try { fs.unlinkSync(`${t}/${f}`); } catch { /* ignore */ } }
copyBuild(t);
const cfgOf = (port, host, auth) => ({ upstream: 'http://127.0.0.1:4018', port, host, max_concurrent: 0, retry_waits_ms: [300, 600], fallbacks: { 'minimax-m4': ['glm-5.4', 'kimi-k3'] }, fallback_error_pattern: '2056|Token Plan|使用上限|公平使用', fallback_cooldown_ms: 6000, fallback_probe_ms: 3000, key_pool_file: `${t}/keys.json`, key_probes_per_level: 6, recent_page_count: 20, recent_refresh_s: 5, ...(auth ? { recent_page_user: USER, recent_page_pass_sha256: createHash('sha256').update(`${USER}:${PW}`).digest('hex') } : {}) });   // recent_refresh_s = 5：这一套的节奏按"每 5 秒取一次"定的（好多处 sleep(6500)）；2026-12-16h 起默认是 10 秒，不写回 5 的话对不上
fs.writeFileSync(`${t}/relay-proxy.config.json`, JSON.stringify(cfgOf(8420, '127.0.0.1', true)));   // 主实例也配上口令（2026-12-17）
for (const [dir, port] of [['auth1', 8421], ['auth2', 8423]]) { fs.mkdirSync(`${t}/${dir}`, { recursive: true }); copyBuild(`${t}/${dir}`); fs.writeFileSync(`${t}/${dir}/relay-proxy.config.json`, JSON.stringify(cfgOf(port, '127.0.0.2', true))); }
fs.writeFileSync(`${t}/keys.json`, '{"group_weights":{"a":2,"b":4,"c":4},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"}],"allow":["client-ok"]}');
const procs = [];
const spawnNode = args => { const p = spawn('node', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); p.stderr.on('data', d => { p.err = String(p.err || '') + d; }); procs.push(p); return p; };   // 留着 stderr：子进程起不来时能看到原因（只留最后 2000 个字符，见 J14）
const mockProc = spawnNode([mock, '4018']);
spawnNode([`${t}/auth1/relay-retry-proxy.mjs`]); spawnNode([`${t}/auth2/relay-retry-proxy.mjs`]);
let proxy;
const startProxy = () => { proxy = spawnNode([`${t}/relay-retry-proxy.mjs`]); return proxy; };
const stopProxy = () => { if (proxy && proxy.exitCode === null) { try { process.kill(proxy.pid); } catch { /* ignore */ } } };
const call = async (model = 'glm-5.4') => { const r = await fetch(base + '/v1/messages?beta=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client-ok', 'x-api-key': 'client-ok' }, body: JSON.stringify({ model, stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }), signal: AbortSignal.timeout(30000) }); await r.arrayBuffer(); return r.status; };
const healthy = async (b = base) => { for (let i = 0; i < 40; i++) { try { const r = await fetch(b + '/__relay_proxy_health', { headers: { authorization: ADMIN }, signal: AbortSignal.timeout(2000) }); if (r.ok) { try { return (await r.json()).build; } catch { return 'up'; } } } catch { /* retry */ } await sleep(250); } throw new Error('proxy did not come up: ' + b); };   // 要口令的实例不回答健康检查（Host 不是 127.0.0.1，请求被转给上游了），能连上就算起来

let browser, cdp;
try {
  await sleep(800);
  startProxy();
  const build = await healthy(), buildAuth = await healthy('http://127.0.0.2:8421');
  const prof = `${t}/edge-cdp-profile`; try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* ignore */ }
  browser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--remote-debugging-port=9333', `--user-data-dir=${prof}`, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) { try { const list = await (await fetch('http://127.0.0.1:9333/json/list')).json(); wsUrl = ((list.find(x => x.type === 'page' && x.url === 'about:blank') || list.find(x => x.type === 'page') || {}).webSocketDebuggerUrl) || null; } catch { /* retry */ } if (!wsUrl) await sleep(200); }
  if (!wsUrl) throw new Error('edge devtools endpoint not reachable');
  const ws = new WebSocket(wsUrl), pending = new Map(), events = [];
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let seq = 0;
  const send = (method, params = {}) => new Promise((res, rej) => {
    if (ws.readyState !== WebSocket.OPEN) return rej(new Error('CDP disconnected: ' + method));
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('close', () => {
    // Edge 可能在返回 Browser.close 的确认前退出。
    for (const p of pending.values()) p.rej(new Error('CDP disconnected'));
    pending.clear();
  });
  ws.addEventListener('message', ev2 => { const m = JSON.parse(ev2.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); (m.error ? p.rej(new Error(m.error.message)) : p.res(m.result)); } else if (m.method) events.push(m); });
  const ev = async expression => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('page script error: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text)); return r.result.value; };
  const navsAll = () => events.filter(e => e.method === 'Page.frameNavigated' && !e.params.frame.parentId && e.params.frame.url.includes('__relay_proxy_recent')).length;
  const ajaxStatuses = from => events.slice(from).filter(e => e.method === 'Network.responseReceived' && e.params.response.url.includes('ajax=1')).map(e => e.params.response.status);
  const ajaxCount = () => ev(`performance.getEntriesByType('resource').filter(e => e.name.includes('ajax=1')).length`);
  const errors = () => events.filter(e => e.method === 'Runtime.exceptionThrown').map(e => (e.params.exceptionDetails.exception || {}).description || e.params.exceptionDetails.text);
  const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${t}/ajax-${name}.png`, Buffer.from(r.data, 'base64')); };
  let myNavs = 0, extraNavs = 0;
  const navigate = async u => { myNavs++; await send('Page.navigate', { url: u }); };
  const waitPage = async c => { for (let i = 0; i < 100; i++) { try { if (await ev(`document.readyState === 'complete' && !!document.getElementById('head') && location.href.includes('${c}')`)) return true; } catch { /* context changing */ } await sleep(200); } return false; };   // 等新页面加载完（网址里含有 c），别把旧页面当成加载好了
  const headNow = () => ev(`document.getElementById('head').textContent`);
  const errNow = () => ev(`document.getElementById('err').textContent`);
  cdp = { send };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  const authHeaders = on => send('Network.setExtraHTTPHeaders', { headers: on ? { authorization: ADMIN } : {} });
  await authHeaders(true);                               // 这个标签页发的每个请求都带管理口令

  console.log('=== J0 管理端点的口令（2026-12-17：本机直连也要，没配口令 = 关闭）===');
  const r0a = await fetch(url, { signal: AbortSignal.timeout(5000) }), r0b = await fetch(url, { headers: { authorization: 'Basic ' + Buffer.from(`${USER}:wrong`).toString('base64') }, signal: AbortSignal.timeout(5000) }), r0c = await fetch(url, { headers: { authorization: ADMIN }, signal: AbortSignal.timeout(5000) });
  check('J0a 本机直连不带口令打开页面 → 401 + WWW-Authenticate（Basic）；错口令 → 401；对口令 → 200 的 HTML', r0a.status === 401 && /Basic/.test(r0a.headers.get('www-authenticate') || '') && r0b.status === 401 && r0c.status === 200 && /text\/html/.test(r0c.headers.get('content-type') || ''), `${r0a.status} ${r0a.headers.get('www-authenticate')} | ${r0b.status} | ${r0c.status} ${r0c.headers.get('content-type')}`);
  const r0d = await fetch(base + '/__relay_proxy_no_such_path?x=1', { headers: { authorization: ADMIN }, signal: AbortSignal.timeout(5000) });
  check('J0b 不认识的管理路径（/__relay_proxy*）→ 404，绝不转给上游（带上口令也一样）', r0d.status === 404 && /没有这个管理路径/.test(await r0d.text()), String(r0d.status));

  console.log('=== J1 首屏 ===');
  await navigate(url);
  check('J1a 页面打得开', await waitPage('127.0.0.1:8420'), '');
  await sleep(600);
  const n0 = navsAll();
  const s0 = await ev(`({ title: document.title, svg: !!document.querySelector('#pane svg'), on: (document.querySelector('#tabs a.on') || {}).getAttribute('href'), head: document.getElementById('head').textContent, hasScript: !!document.querySelector('script'), meta5: !!document.querySelector('meta[http-equiv="refresh"][content="5"]'), paneId: !!document.getElementById('pane'), mark: (window.__mark = 4321) })`);
  check('J1b 首屏：默认用量 tab，有走势图、有一段脚本、没有 5 秒的 meta refresh', s0.svg && s0.on === '?tab=usage' && s0.hasScript && !s0.meta5 && s0.paneId, JSON.stringify(s0));
  await shot('usage');

  console.log('=== J2 等过两个刷新周期：页面没有整页重载，头部时间在走 ===');
  const paneBefore = await ev(`document.getElementById('pane').innerHTML`);
  await sleep(11500);
  const s2 = await ev(`({ mark: window.__mark, head: document.getElementById('head').textContent, navType: performance.getEntriesByType('navigation')[0].type })`);
  check('J2a 11 秒后 window 里的变量还在、没有新的导航（没有整页刷新，所以不会白屏）', s2.mark === 4321 && navsAll() === n0 && s2.navType === 'navigate', `mark=${s2.mark} navs=${navsAll()}/${n0} type=${s2.navType}`);
  check('J2b 头部的"刷新于"时间变了（脚本在取数据），没有报错', s0.head !== s2.head && (await errNow()) === '', `${s0.head} → ${s2.head}`);
  check('J2c 这段时间没有新调用：pane 的内容一字未动（数据没变就不重画，不闪）', (await ev(`document.getElementById('pane').innerHTML`)) === paneBefore, '');
  const ajaxReqs = await ajaxCount();
  check('J2d 11 秒里向 ?ajax=1 取了 2 次（每 5 秒一次）', ajaxReqs === 2, `ajax requests=${ajaxReqs}`);

  console.log('=== J3 有新调用后，下一次刷新就把内容换上 ===');
  const st = await call('glm-5.4');
  await sleep(6500);
  const s3 = await ev(`({ sum: document.querySelector('#pane tr.sum').textContent, lines: document.querySelectorAll('#pane path.ln:not(.part)').length, mark: window.__mark })`);
  check('J3a 发了 1 个调用后 ≤ 6.5 秒：图例合计变成 1、两张图（按组、按模型）各多了一条线；页面仍然没有重载', st === 200 && /合计1/.test(s3.sum.replace(/\s/g, '')) && s3.lines === 2 && s3.mark === 4321 && navsAll() === n0, `status=${st} sum=${s3.sum.replace(/\s/g, '')} lines=${s3.lines}`);

  console.log('=== J4 切 tab：不跳页 ===');
  await ev(`document.querySelector('#tabs a[href="?tab=recent"]').click()`);
  await sleep(900);
  const s4 = await ev(`({ search: location.search, rows: document.querySelectorAll('#pane tr.r').length, on: document.querySelector('#tabs a.on').getAttribute('href'), svg: !!document.querySelector('#pane svg'), loading: document.getElementById('pane').classList.contains('loading'), mark: window.__mark })`);
  check('J4a 点"最近 20 条"：网址变成 ?tab=recent，pane 是记录表（1 行），选中态跟着走，没有走势图；window 变量还在、没有导航', s4.search === '?tab=recent' && s4.rows === 1 && s4.on === '?tab=recent' && !s4.svg && !s4.loading && s4.mark === 4321 && navsAll() === n0, JSON.stringify(s4));
  await shot('recent');
  await ev(`history.back()`);
  await sleep(900);
  const s4b = await ev(`({ search: location.search, svg: !!document.querySelector('#pane svg'), on: document.querySelector('#tabs a.on').getAttribute('href'), mark: window.__mark })`);
  check('J4b 浏览器后退：回到用量 tab（网址不带参数），仍然没有导航', s4b.search === '' && s4b.svg && s4b.on === '?tab=usage' && s4b.mark === 4321 && navsAll() === n0, JSON.stringify(s4b));
  await ev(`document.querySelector('#tabs a[href="?tab=groups"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))`);
  await sleep(300);
  check('J4c 按住 Ctrl 点 tab：不拦截（交给浏览器按普通链接处理），当前页面的网址不变', (await ev(`location.search`)) === '', `search=${await ev(`location.search`)}`);

  console.log('=== J5 鼠标停在走势图某一格上：读数出来；刷新换了内容后读数不丢；移开就消失 ===');
  const pt = await ev(`(() => { const g = document.querySelectorAll('#pane svg g.x')[142]; const r = g.querySelector('rect').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await sleep(200);
  const hovState = () => ev(`(() => { const c = document.querySelectorAll('#pane svg g.x'); const g = c[142]; return { hov: g.classList.contains('hov'), n: document.querySelectorAll('#pane svg g.x.hov').length, op: getComputedStyle(g.querySelector('.ro')).opacity, hit: getComputedStyle(g.querySelector('.hit')).fill, txt: g.querySelector('.ro').textContent }; })()`);
  const h1 = await hovState();
  check('J5a 鼠标移到倒数第 2 格：这一格高亮、读数可见', h1.n === 1 && h1.op === '1' && /合计/.test(h1.txt), JSON.stringify(h1));
  await call('glm-5.4'); await call('glm-5.4');           // 造一次数据变化，pane 一定会被换掉
  await sleep(6500);
  const h2 = await hovState();
  const sumNow = await ev(`document.querySelector('#pane tr.sum').textContent.replace(/\\s/g, '')`);
  check('J5b 鼠标没动，期间又来了 2 个调用、pane 被换成新内容（合计变成 3；合计行的文字末尾多一个 0 = 并发一栏的合计）：同一格仍然高亮、读数仍然可见', sumNow === '合计3$0.03100%0' && h2.n === 1 && h2.op === '1' && h2.hov, `sum=${sumNow} ${JSON.stringify(h2)}`);
  await shot('usage-hover');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
  await sleep(200);
  check('J5c 鼠标移出图表：高亮和读数消失', (await ev(`document.querySelectorAll('#pane svg g.x.hov').length`)) === 0, '');
  const pt2 = await ev(`(() => { const g = document.querySelectorAll('#pane svg g.x')[286]; g.scrollIntoView({ block: 'center' }); const r = g.querySelector('rect').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);   // 下面那张"按模型"的图的同一格
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt2.x, y: pt2.y });
  await sleep(200);
  const h3 = await ev(`(() => { const c = document.querySelectorAll('#pane svg g.x'); const g = c[286]; return { n: document.querySelectorAll('#pane svg g.x.hov').length, op: getComputedStyle(g.querySelector('.ro')).opacity, txt: g.querySelector('.ro').textContent }; })()`);
  check('J5d 下面那张"按模型"的图也能悬停：同一格高亮，读数里是各模型的次数', h3.n === 1 && h3.op === '1' && /合计/.test(h3.txt) && /glm-5\.4/.test(h3.txt), JSON.stringify(h3));
  await call('glm-5.4'); await sleep(6500);           // 再换一次内容，看第二张图的悬停读数还在不在
  const h4 = await ev(`(() => { const c = document.querySelectorAll('#pane svg g.x'); const g = c[286]; return { n: document.querySelectorAll('#pane svg g.x.hov').length, op: getComputedStyle(g.querySelector('.ro')).opacity }; })()`);
  check('J5e 第二张图：刷新换了内容后读数不丢', h4.n === 1 && h4.op === '1', JSON.stringify(h4));
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });

  console.log('=== J13 排版（11c）：两张图并排、各自的图例在图下面；窗口变矮时图跟着变矮、整页不滚动；窗口变窄时上下排 ===');
  const lay = () => ev("(function () { var p = document.getElementById('pane'), ss = Array.prototype.slice.call(p.querySelectorAll('section.u')), q = p.querySelector('.q'); function r(e) { var b = e.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) }; } return { n: ss.length, s: ss.map(function (s) { return { svg: r(s.querySelector('svg')), ut: r(s.querySelector('table.ut')) }; }), cols: ss.length ? getComputedStyle(ss[0]).gridTemplateColumns : '', lh: p.style.getPropertyValue('--lh'), qh: p.style.getPropertyValue('--qh'), q: q ? q.offsetHeight : 0, vw: innerWidth, vh: innerHeight, sh: document.documentElement.scrollHeight, ve: ss.length ? getComputedStyle(ss[0].querySelector('path.ln') || ss[0]).vectorEffect : '' }; })()");
  const L0 = await lay(), lh0 = Number.parseInt(L0.lh, 10) || 0, qh0 = Number.parseInt(L0.qh, 10) || 0, utMax = Math.max(...L0.s.map(s => s.ut.h));
  const centered = L => L.s.every(s => s.ut.y >= s.svg.y + s.svg.h && s.ut.y - (s.svg.y + s.svg.h) <= 4 && Math.abs(s.ut.x + s.ut.w / 2 - (s.svg.x + s.svg.w / 2)) <= 2);
  check('J13a 1400 宽：两张图左右并排（顶边对齐、一样宽、左图在右图左边）；各自的图例紧挨在图的下面、和图左右居中对齐', L0.n === 2 && L0.s[0].svg.x < L0.s[1].svg.x && L0.s[0].svg.x + L0.s[0].svg.w <= L0.s[1].svg.x && Math.abs(L0.s[0].svg.y - L0.s[1].svg.y) <= 1 && Math.abs(L0.s[0].svg.w - L0.s[1].svg.w) <= 1 && centered(L0), JSON.stringify(L0.s));
  check('J13b 脚本把两张图例里较高一张的高度写进了 --lh、把图下面"额度限制"那一块的高度写进了 --qh（样式按它们限制图的高度）；图里的线不随缩放变粗（non-scaling-stroke）', lh0 === utMax && lh0 > 0 && qh0 === L0.q && qh0 > 0 && L0.ve === 'non-scaling-stroke', `--lh=${L0.lh} legends=${L0.s.map(s => s.ut.h).join('/')} --qh=${L0.qh} block=${L0.q} vectorEffect=${L0.ve}`);
  check('J13c 整页不用滚动：页面高度 ≤ 窗口高度', L0.sh <= L0.vh, `scrollHeight=${L0.sh} innerHeight=${L0.vh}`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 460, deviceScaleFactor: 0, mobile: false });
  await sleep(400);
  const L1 = await lay(), exp460 = Math.max(200, 460 - 160 - lh0 - qh0);   // 图的高度上限；最小 200px
  check('J13d 窗口只有 460 高：图按比例变矮（高度 = 460 − 160 − 图例高度 − 额度限制那一块的高度，最小 200px，宽 = 高 × 2.2759，在各自的半边里居中），图例还在图下面；图已经缩到最小时整页只多出放不下的那一截（≤ 200 − 那个上限）', L1.vh === 460 && L1.n === 2 && L1.s.every(s => Math.abs(s.svg.h - exp460) <= 2 && Math.abs(s.svg.w - s.svg.h * 2.2759) <= 2) && centered(L1) && L1.s[0].svg.h < L0.s[0].svg.h && L1.sh <= Math.max(460, 160 + lh0 + qh0 + 202), `scrollHeight=${L1.sh} svgH=${L1.s[0].svg.h} cap=${exp460} svgs=${JSON.stringify(L1.s.map(s => s.svg))}`);
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 0, mobile: false });
  await sleep(400);
  const L2 = await lay();
  check('J13e 窗口只有 900 宽：两张图改成上下排（各占整行、一样宽、上下相接），图例还是在各自的图下面', L2.vw === 900 && L2.n === 2 && L2.s[1].svg.y >= L2.s[0].ut.y + L2.s[0].ut.h && Math.abs(L2.s[0].svg.x - L2.s[1].svg.x) <= 1 && Math.abs(L2.s[0].svg.w - L2.s[1].svg.w) <= 1 && centered(L2), `cols=${L2.cols} svgs=${JSON.stringify(L2.s.map(s => s.svg))}`);
  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(400);
  const L3 = await lay();
  check('J13f 恢复原窗口大小：回到并排、原来的尺寸；整个过程页面没有重载', L3.vw === L0.vw && L3.vh === L0.vh && L3.s[0].svg.x < L3.s[1].svg.x && Math.abs(L3.s[0].svg.w - L0.s[0].svg.w) <= 1 && Math.abs(L3.s[0].svg.h - L0.s[0].svg.h) <= 1 && L3.sh <= L3.vh && navsAll() === n0, `vw=${L3.vw} vh=${L3.vh} svg=${JSON.stringify(L3.s[0].svg)}`);

  console.log('=== J15 额度限制（两张图的下面，2026-12-12）：有额度错误就按 key × 模型列出来；这一块的高度写进 --qh，图给它让地方，整页还是不用滚动 ===');
  const qBefore = await ev(`document.querySelectorAll('#pane .qi').length`);
  await call('minimax-m4');                                     // mock 里 minimax-m4 一直报 2056：4 个 key 各试一次（每次上游报错都记），最后由 glm-5.4 回答
  await sleep(6500);
  const s15 = await ev(`(function () { var p = document.getElementById('pane'), q = p.querySelector('.q'), is = Array.prototype.slice.call(p.querySelectorAll('.qi')); return { n: is.length, qh: p.style.getPropertyValue('--qh'), lh: p.style.getPropertyValue('--lh'), h: q ? q.offsetHeight : 0, head: q ? q.querySelector('h3').textContent : '', items: is.map(function (e) { return e.textContent; }), keys: is.map(function (e) { var k = e.querySelector('.k'); return k ? k.textContent : ''; }), cols: getComputedStyle(p.querySelector('.ql')).gridTemplateColumns.split(' ').length, bars: p.querySelectorAll('#pane .qi .qs rect').length }; })()`);
  check('J15a 之前没有项；发了一个 minimax-m4 请求后：4 项，各是一个不同的 key × minimax-m4 · 2056 ×1 · 最近一次的时刻（4 根小条都在当前小时）；小标题里写"共 4 次"', qBefore === 0 && s15.n === 4 && new Set(s15.keys).size === 4 && s15.items.every(t => /minimax-m42056 ×1\d\d:\d\d$/.test(t)) && s15.bars === 4 && /共 4 次/.test(s15.head), JSON.stringify(s15));
  check('J15b 这一块变高了多少，脚本就把多少写进 --qh（= 它的 offsetHeight）：1400 宽时一排放得下 2 项，4 项占 2 行（2 × 19 + 1 = 39px，替掉了空着时的那一行 18px）→ 比空着时高 21px；图例的 --lh 不受影响', s15.qh === s15.h + 'px' && s15.cols === 2 && qh0 === 42 && s15.h - qh0 === 21 && s15.lh === L0.lh, `before=${qh0} now=${s15.h} --qh=${s15.qh} cols=${s15.cols} --lh=${s15.lh}/${L0.lh}`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 520, deviceScaleFactor: 0, mobile: false });
  await sleep(400);
  const L15 = await lay(), lh15 = Number.parseInt(L15.lh, 10), qh15 = Number.parseInt(L15.qh, 10);
  check('J15c 窗口只有 520 高：图的高度上限 = 520 − 160 − 图例 − 额度限制（不小于 200px；图给这一块让出了地方，比 J13 那时矮），整页不用滚动', L15.vh === 520 && L15.n === 2 && L15.s.every(s => Math.abs(s.svg.h - Math.max(200, 520 - 160 - lh15 - qh15)) <= 2 && Math.abs(s.svg.w - s.svg.h * 2.2759) <= 2) && centered(L15) && L15.s[0].svg.h < L3.s[0].svg.h && L15.sh <= 520, `scrollHeight=${L15.sh} svgH=${L15.s[0].svg.h} cap=${Math.max(200, 520 - 160 - lh15 - qh15)} lh=${lh15} qh=${qh15}`);
  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(400);
  const qPt = await ev(`(() => { const q = document.querySelector('#pane .qi'); const r = q.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2, rg: (q.querySelector('.qrg') || {}).textContent }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: qPt.x, y: qPt.y });
  await sleep(150);
  const qp1 = await ev(`(() => { const p = document.getElementById('qpop'), r = p.getBoundingClientRect(); return { hidden: p.hidden, pin: p.classList.contains('pin'), txt: p.textContent, top: r.top, bot: r.bottom, sh: document.documentElement.scrollHeight, vh: innerHeight }; })()`);
  await shot('quota-hover');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: qPt.x, y: qPt.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: qPt.x, y: qPt.y, button: 'left', clickCount: 1 });
  await sleep(120);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
  await sleep(300);
  const qp2 = await ev(`(() => { const p = document.getElementById('qpop'); return { hidden: p.hidden, pin: p.classList.contains('pin'), hasClose: !!p.querySelector('.qpx'), txt: p.textContent }; })()`);
  await shot('quota-pin');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(120);
  const qp3 = await ev(`document.getElementById('qpop').hidden`);
  check('J15d 额度限制带中转分组并支持悬停预览 / 点击固定弹出报错对话框：悬停出现（含 Token Plan 原文、点击固定提示、在视口内不撑高页面），点击固定后鼠标移开不消失且带 × 关闭按钮，按 Esc 关闭', /^k[1-4]$/.test(qPt.rg) && !qp1.hidden && !qp1.pin && /Token Plan 用量上限/.test(qp1.txt) && /点击固定/.test(qp1.txt) && qp1.top >= 0 && qp1.bot <= qp1.vh && qp1.sh <= qp1.vh && !qp2.hidden && qp2.pin && qp2.hasClose && /Token Plan 用量上限/.test(qp2.txt) && qp3 === true, JSON.stringify({ rg: qPt.rg, hover: qp1, pin: qp2, escClosed: qp3 }));

  console.log('=== J16 "按模型"的图例带"并发"一列（2026-12-16d 起，页头"实时并发"挪过来的）、"计费 tokens"一列（2026-12-16c 起由"非缓存读 / 缓存读"两列并成：输入 = 非缓存读 + 缓存读，再加输出）和"速率"：数字来自上游应答里的 usage ===');
  const s16 = await ev(`(function () { var ts = document.querySelectorAll('#pane table.ut'), t2 = ts[1], rows = t2 ? Array.prototype.slice.call(t2.querySelectorAll('tr')) : [], pick = function (r) { return Array.prototype.slice.call(r.children, 2).map(function (e) { return e.textContent; }); }, row = rows.filter(function (r) { return r.children.length > 1 && r.children[1].textContent.indexOf('glm-5.4') === 0; })[0]; return { heads: t2 ? Array.prototype.map.call(t2.querySelectorAll('th'), function (e) { return e.textContent; }) : [], cells: row ? pick(row) : [], sum: rows.length ? pick(rows[rows.length - 1]) : [], tip: row ? row.children[7].getAttribute('title') : '', sh: document.documentElement.scrollHeight, vh: innerHeight, w: t2 ? t2.offsetWidth : 0 }; })()`);
  check('J16a 表头依次是 调用次数、≈费用、占比、并发（此刻在途的请求数；这时没有在途的，留空，合计 0）、其中兜底、计费 tokens、速率、峰值 / 10 分钟；glm-5.4 这一行是 5 次（J3、J5 两个、J5e、J15 兜底过来的）、$0.05、100%、兜底 1、计费 tokens 75（= 输入 50 + 输出 25，悬停有四项明细）、速率空（前 5 次无延迟），合计行同样是 75；图例变窄了、整页不用滚动', s16.heads.join('|') === '|模型|调用次数|≈费用|占比|并发|其中兜底|计费 tokens|速率|峰值 / 10 分钟' && s16.cells.slice(0, 7).join('|') === '5|$0.05|100%||1|75|' && s16.sum.slice(0, 7).join('|') === '5|$0.05|100%|0||75|' && s16.tip === '近 24 小时共 75 = 输入 50（非缓存读 50 = 输入 50 + 写缓存 0；缓存读 0）+ 输出 25' && s16.sh <= s16.vh, JSON.stringify(s16));

  console.log('=== J17 "最近 N 条"tab 带中转分组 + 计费 tokens + 请求大小 + 速率，图表 tab "按模型"图例也带速率（2026-12-14c，16c 改列）：1400 宽下无水平溢出 ===');
  await ev(`document.querySelector('#tabs a[href="?tab=recent"]').click()`);
  await sleep(900);
  const s17 = await ev(`(function () { var t = document.querySelector('#pane table'), w = document.querySelector('#pane .wrap'), hs = t ? Array.prototype.map.call(t.querySelectorAll('th'), function (e) { return e.textContent; }) : [], r0 = t ? t.querySelector('tr.r') : null, cs = r0 ? Array.prototype.map.call(r0.children, function (e) { return e.textContent; }) : [], rg = r0 ? r0.querySelector('td .rgc') : null, sid = r0 ? r0.querySelector('code.sid') : null; return { hs: hs, cs: cs, rgTip: rg ? rg.getAttribute('title') : '', grp: r0 && r0.children[5] ? r0.children[5].innerHTML : '', sid: sid ? sid.textContent : '', tokTip: r0 && r0.children[7] ? r0.children[7].getAttribute('title') : '', tokHtml: r0 && r0.children[7] ? r0.children[7].innerHTML : '', sizeTip: hs.length > 8 ? t.querySelectorAll('th')[8].getAttribute('title') : '', sw: w ? w.scrollWidth : 0, cw: w ? w.clientWidth : 0, rows: t ? t.querySelectorAll('tr.r').length : 0, all: t ? Array.prototype.map.call(t.querySelectorAll('tr.r'), function (e) { return e.children[0].textContent + ' ' + e.children[3].textContent + ' ' + e.children[4].textContent + ' ' + e.children[6].textContent; }) : [], tables: document.querySelectorAll('#pane table').length }; })()`);
  check('J17a 切到"最近 20 条"：13 列表头依次是 时间/会话摘要/上游/模型/key/组 - 中转分组/结果/计费 tokens/请求大小/首字节/耗时/速率/说明（2026-12-16d 加"会话摘要"、把"中转分组""组"并成一格，16e 调成这个顺序）；第 1 行会话摘要（这个套件的调用不带会话 ID → 无）、模型紧跟上游、组徽章后面"-"接中转分组（带模型清单提示）、计费 tokens 格子是 15 · 非缓存读 10 · 缓存读 0 · 出 5（总数 + 灰色的三部分，悬停有合计明细），"请求大小"的表头说明写明只是传输量、不参与计费；1400 宽下表格没有横向溢出', s17.hs.join('|') === '时间|会话摘要|上游|模型|key|组 - 中转分组|结果|计费 tokens|请求大小|首字节|耗时|速率|说明' && s17.rows === 5 && s17.cs[1] === '无' && s17.cs[2] === "New API" && /●minimax-m4→●glm-5\.4$/.test(s17.cs[3]) && /^#\d+\(\*k[1-4]\)$/.test(s17.cs[4]) && /^[a-z]-k[1-4]$/.test(s17.cs[5]) && /^<span class="g" style="background:#[0-9a-f]{6}"[^>]*>[a-z]<\/span><span class="sep">-<\/span><span class="rgc" title="中转分组 k[1-4] · 12 个模型/.test(s17.grp) && /中转分组 k[1-4] · 12 个模型/.test(s17.rgTip) && s17.cs[7] === '15 · 非缓存读 10 · 缓存读 0 · 出 5' && s17.tokHtml === '15<span class="dim"> · 非缓存读 10 · 缓存读 0 · 出 5</span>' && s17.tokTip === '共 15 = 输入 10（非缓存读 10 = 输入 10 + 写缓存 0；缓存读 0）+ 输出 5' && /只是传输量，不是 token，不参与计费$/.test(s17.sizeTip) && s17.sw <= s17.cw, JSON.stringify(s17));
  await fetch('http://127.0.0.1:4018/__set?udelay=220');
  await call('glm-5.4');
  await sleep(6500);
  const s17b = await ev(`(function () { var t = document.querySelector('#pane table'), w = document.querySelector('#pane .wrap'), r0 = t ? t.querySelector('tr.r') : null, c = r0 ? r0.children[11] : null; return { tpsText: c ? c.textContent : '', tpsTip: c ? c.getAttribute('title') : '', sw: w ? w.scrollWidth : 0, cw: w ? w.clientWidth : 0 }; })()`);
  await shot('recent-detail');
  await ev(`history.back()`);
  await sleep(900);
  const s17u = await ev(`(function () { var ts = document.querySelectorAll('#pane table.ut'), t2 = ts[1], rows = t2 ? Array.prototype.slice.call(t2.querySelectorAll('tr')) : [], row = rows.filter(function (r) { return r.children.length > 1 && r.children[1].textContent.indexOf('glm-5.4') === 0; })[0], sum = rows[rows.length - 1], svgs = Array.prototype.map.call(document.querySelectorAll('#pane .u svg'), function (e) { return Math.round(e.getBoundingClientRect().width); }); return { mTps: row ? row.children[8].textContent : '', mTip: row ? row.children[8].getAttribute('title') : '', sTps: sum ? sum.children[8].textContent : '', sh: document.documentElement.scrollHeight, vh: innerHeight, svgs: svgs }; })()`);
  check('J17b 带 220ms 生成延迟的流式调用后："最近 20 条"速率列显示 "<数> tok/s"（含生成耗时悬停，无溢出）；回到图表 tab "按模型"图例和合计行的速率列同样显示 "<数> tok/s"（含近 24 小时流式输出悬停），两张图依然等宽且整页不滚动', /^\d+(\.\d)? tok\/s$/.test(s17b.tpsText) && /输出 5 token ÷ .*生成耗时.*tok\/s$/.test(s17b.tpsTip) && s17b.sw <= s17b.cw && s17u.mTps === s17b.tpsText && s17u.sTps === s17b.tpsText && /流式输出 5 token/.test(s17u.mTip) && s17u.svgs.length === 2 && Math.abs(s17u.svgs[0] - s17u.svgs[1]) <= 1 && s17u.sh <= s17u.vh, JSON.stringify({ recent: s17b, usage: s17u }));
  await shot('usage-tps');
  await fetch('http://127.0.0.1:4018/__set?glm=err500');
  const st500 = await call('glm-5.4');
  await fetch('http://127.0.0.1:4018/__set?glm=up');
  await ev(`document.querySelector('#tabs a[href="?tab=recent"]').click()`);
  await sleep(900);
  const r5Pt = await ev(`(() => { const tr = document.querySelector('#pane tr.r[data-q]'); if (!tr) return null; const r = tr.getBoundingClientRect(); return { x: r.x + 80, y: r.y + r.height / 2, txt: tr.textContent }; })()`);
  if (r5Pt) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r5Pt.x, y: r5Pt.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r5Pt.x, y: r5Pt.y, button: 'left', clickCount: 1 });
    await sleep(150);
  }
  const r5Pop = await ev(`(() => { const p = document.getElementById('qpop'); return { hidden: p.hidden, pin: p.classList.contains('pin'), txt: p.textContent, hasClose: !!p.querySelector('.qpx') }; })()`);
  await shot('recent-500-pop');
  await ev(`const b = document.querySelector('#qpop .qpx'); if (b) b.click();`);
  await sleep(100);
  const r5Closed = await ev(`document.getElementById('qpop').hidden`);
  await ev(`history.back()`);
  await sleep(900);
  check('J17c "最近 20 条"里 500 错误行点击弹出报错对话框：带错误 ▾ 与点击看报错提示，点击整行后弹出固定对话框显示 Client.Timeout 原文和 × 关闭按钮，点 × 关闭', st500 === 500 && !!r5Pt && /错误 ▾/.test(r5Pt.txt) && /点击看报错/.test(r5Pt.txt) && !r5Pop.hidden && r5Pop.pin && r5Pop.hasClose && /Client\.Timeout exceeded while awaiting headers/.test(r5Pop.txt) && r5Closed === true, JSON.stringify({ st500, r5Pt, r5Pop, r5Closed }));

  console.log('=== J6 取数据失败（代理停了）：右上角提示、旧内容留着；代理回来后自动恢复 ===');
  const paneKept = await ev(`document.querySelector('#pane tr.sum').textContent`);
  stopProxy();
  await sleep(11500);
  const s6 = await ev(`({ err: document.getElementById('err').textContent, sum: document.querySelector('#pane tr.sum').textContent, mark: window.__mark })`);
  check('J6a 代理停了 11 秒：出现"刷新失败"提示，pane 里还是原来的内容，页面没有重载', /刷新失败/.test(s6.err) && s6.sum === paneKept && s6.mark === 4321 && navsAll() === n0, `err=${s6.err} mark=${s6.mark}`);
  startProxy(); await healthy();
  await sleep(6500);
  const s6b = await ev(`({ err: document.getElementById('err').textContent, head: document.getElementById('head').textContent, mark: window.__mark })`);
  check('J6b 代理回来后：提示消失、头部时间继续走', s6b.err === '' && s6b.head !== s2.head && s6b.mark === 4321, `err=${s6b.err} head=${s6b.head}`);

  console.log('=== J9 取数据拿到 401（口令换了）：提示里带"重新打开页面"的链接；恢复后提示消失 ===');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*ajax=1*', requestStage: 'Request' }] });   // 拦下 ajax 请求，一律回 401，模拟口令失效
  const pauser = ev3 => { const m = JSON.parse(ev3.data); if (m.method === 'Fetch.requestPaused') send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 401, responseHeaders: [{ name: 'WWW-Authenticate', value: 'Basic realm="relay-retry-proxy"' }] }).catch(() => {}); };
  ws.addEventListener('message', pauser);
  await sleep(6500);
  const s9 = await ev(`({ err: document.getElementById('err').textContent, link: !!document.querySelector('#err a'), href: (document.querySelector('#err a') || {}).getAttribute('href'), pane: !!document.querySelector('#pane svg'), mark: window.__mark })`);
  check('J9a ajax 回 401：提示"口令不对或已经换过"并带一个"重新打开页面"的链接（指向当前网址）；旧内容还在；页面没有重载', /口令不对/.test(s9.err) && /重新打开页面/.test(s9.err) && s9.link && s9.href === url && s9.pane && s9.mark === 4321 && navsAll() === n0, JSON.stringify(s9));
  await send('Fetch.disable');
  ws.removeEventListener('message', pauser);
  await sleep(6500);
  check('J9b 不再回 401 后提示自动消失', (await errNow()) === '', `err=${await errNow()}`);

  await authHeaders(false);                               // J12 / J11 测的是浏览器自己的两种口令路径：先把额外请求头里的口令拿掉
  console.log('=== J12 网址里自带口令打开（http://用户:口令@…/，8421 那个实例要口令）：页面打得开，之后的自动刷新也拿得到数据 ===');
  let evFrom = events.length;
  await navigate(`http://${USER}:${PW}@127.0.0.2:8421/__relay_proxy_recent`);
  const opened12 = await waitPage('127.0.0.2:8421');
  const href12 = String(await ev('location.href')).replace(`:${PW}@`, ':<pw>@');
  const user12 = await ev(`String(typeof location.username) + ':' + location.username`);
  const h12a = await headNow();
  await sleep(6500);
  const st12 = ajaxStatuses(evFrom), err12 = await errNow(), h12b = await headNow();
  check('J12a 页面打开；6.5 秒后自动取过数据且都是 200、头部时间在走、没有报错、没有重载（取 1 次是正常的每 5 秒一次；无头浏览器偶尔在页面刚打开时派发一次 visibilitychange，脚本会立刻多取一次，也算对）', opened12 && st12.length >= 1 && st12.every(x => x === 200) && h12b !== h12a && err12 === '' && navsAll() === myNavs, `opened=${opened12} at=${href12} location.username=${user12} ajaxStatuses=${st12.join(',')} err=${err12} navs=${navsAll()}/${myNavs}`);

  console.log('=== J11 弹框里输口令打开（CDP 代答一次口令框，8423 那个实例要口令）：之后的自动刷新浏览器自己带口令 ===');
  let authAsked = 0;
  const authHandler = ev3 => {
    const m = JSON.parse(ev3.data);
    if (m.method === 'Fetch.authRequired') { authAsked++; send('Fetch.continueWithAuth', { requestId: m.params.requestId, authChallengeResponse: { response: 'ProvideCredentials', username: USER, password: PW } }).catch(() => {}); }
    else if (m.method === 'Fetch.requestPaused') send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {});
  };
  ws.addEventListener('message', authHandler);
  await send('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: 'http://127.0.0.2:8423/*' }] });
  evFrom = events.length;
  await navigate(A2);
  const opened11 = await waitPage('127.0.0.2:8423');
  await send('Fetch.disable');
  ws.removeEventListener('message', authHandler);
  const h11a = await headNow();
  await sleep(6500);
  const st11 = ajaxStatuses(evFrom).filter(x => true), err11 = await errNow(), h11b = await headNow();
  check('J11a 页面打开（中途真的被要求过口令，代答了 ' + authAsked + ' 次）；之后的 ajax 请求是 200（浏览器自动带上了口令）、头部时间在走、没有报错、没有重载', opened11 && authAsked >= 1 && st11.length >= 1 && st11.every(x => x === 200) && h11b !== h11a && err11 === '' && navsAll() === myNavs, `opened=${opened11} authAsked=${authAsked} ajaxStatuses=${st11.join(',')} err=${err11} navs=${navsAll()}/${myNavs}`);

  console.log('=== J14 代理换版（build 变了）：页面下一次取数时自己整页重载一次，之后不再反复 ===');   // 放在 J7 前面：J7 把标签页冻过之后无头浏览器里它一直是 hidden，新载入的页面按设计不取数，没法测换版
  await authHeaders(true);                                      // 回主实例：它的管理端点也要口令
  await navigate(url);                                           // J11 / J12 停在了要口令的实例上，先回主实例
  check('J14a 回到主实例的页面，记下当时的 build', await waitPage('127.0.0.1:8420') && (await ev(`String(window.__rb)`)) === build, `__rb=${await ev(`String(window.__rb)`).catch(() => '?')} build=${build}`);
  await ev(`window.__mark14 = 55`);
  stopProxy();
  const pFile = `${t}/relay-retry-proxy.mjs`, pSrc = fs.readFileSync(pFile, 'utf8'), patched = pSrc.replace(`const BUILD = '${build}';`, `const BUILD = '${build}-j14';`);
  if (patched === pSrc) throw new Error('patch BUILD failed');
  fs.writeFileSync(pFile, patched);
  startProxy();
  let build14 = null;
  for (let i = 0; i < 3 && !build14; i++) {        // 刚改完文件就起进程，这台 Windows 上偶尔起不来（进程直接退出，日志里什么都没有；2026-12-12 见过一次）：进程退了就再起，最多 3 次；进程还在却不回答才是真有问题
    try { build14 = await healthy(); } catch (e) { if (proxy.exitCode === null || i === 2) throw new Error(`${e.message} (node exit=${proxy.exitCode} stderr=${String(proxy.err || '').slice(-2000)})`); startProxy(); }
  }
  let reloaded = false;
  for (let i = 0; i < 40 && !reloaded; i++) { await sleep(500); reloaded = await ev(`String(window.__rb) === '${build}-j14' && String(window.__mark14) === 'undefined'`).catch(() => false); }   // 求值撞上重载瞬间会失败，下一轮再试
  extraNavs = reloaded ? 1 : 0;
  check('J14b 换成新 build 后 ≤ 20 秒：页面在下一次取数时自己整页重载（载入时写的 window.__mark14 没了），新页面记的 build 是新的', build14 === `${build}-j14` && reloaded && (await waitPage('127.0.0.1:8420')), `build14=${build14} reloaded=${reloaded}`);
  await shot('after-reload');
  await ev(`window.__mark14b = 77`); const h14a = await headNow();
  await sleep(6500);
  const s14 = await ev(`({ mark: window.__mark14b, head: document.getElementById('head').textContent })`);
  check('J14c 重载后页面正常工作、不再重载（build 已经对上）：头部时间继续走，新写的变量还在', s14.mark === 77 && s14.head !== h14a && navsAll() === myNavs + extraNavs, `mark=${s14.mark} head=${s14.head} navs=${navsAll()}/${myNavs}`);

  console.log('=== J7 页面被浏览器冻结（切到后台、省电）时不取数据，变成可见时立刻取一次 ===');
  const n1 = await ajaxCount();
  const frozen = await send('Page.setWebLifecycleState', { state: 'frozen' }).then(() => true, () => false);
  if (frozen) {
    await sleep(6500);
    const n2 = await ajaxCount();
    check('J7a 页面被浏览器冻结的 6.5 秒里没有取数据（最多 1 个在途的）', n2 - n1 <= 1, `before=${n1} frozen=${n2}`);
    await send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    await sleep(1500);
    const n2b = await ajaxCount(), hid = await ev(`document.visibilityState`);
    // 解冻后无头浏览器仍把这个页面当"在后台"（hidden）：这时脚本按设计不取。把 hidden 改成 false 并派发 visibilitychange，模拟用户切回这个标签页。
    await ev(`Object.defineProperty(document, 'hidden', { get: function () { return false; }, configurable: true }); document.dispatchEvent(new Event('visibilitychange'));`);
    await sleep(1200);
    const n3 = await ajaxCount();
    check('J7b 页面在后台（hidden）时不取；变成可见的那一刻立刻取一次', hid === 'hidden' && n2b === n2 && n3 - n2b >= 1, `frozen=${n2} afterResume=${n2b} visibility=${hid} afterVisible=${n3}`);
  } else console.log('SKIP  J7a 这个版本的浏览器不支持冻结页面，跳过');

  console.log('=== J8 整个过程里页面脚本没有抛过异常，也没有发生过我没主动做的导航 ===');
  check('J8a 没有 Runtime.exceptionThrown', errors().length === 0, errors().join(' | ').slice(0, 300));
  check('J8b 导航次数 = 我主动的 4 次（首屏、J12、J11、J14）+ J14 换版引起的 1 次自动重载，自动刷新和切 tab 都没有整页跳转', navsAll() === myNavs + extraNavs && myNavs === 4 && extraNavs === 1, `navs=${navsAll()} mine=${myNavs} extra=${extraNavs}`);

  console.log('=== 19b C-07 查询页 ajax：免费段路径/计费/耗尽兜底 ===');
  {
    const fx = await createGoFreeFixture('ajax-c07');
    try {
      fx.setClock('12:00:00', 19);
      fx.catalog = [publicFree(GF_A), publicFree(GF_B)];
      await fx.boot({ waitEligible: 2 });
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      fx.resetHits();
      const r1 = await fx.ask(GF_GLM, { session: randomUUID() });
      const st1 = await fx.state(), rec1 = st1.recent[0], g1 = st1.tele.goFree;
      check('C-07a 免费段成功：GLM→A429→B200 即停，json 路径/计费/尝试次数/遥测只结算一次',
        r1.status === 200 && JSON.stringify(fx.seq()) === JSON.stringify(['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B]) && rec1.routePath === `${GF_GLM} → go-free → ${GF_A} → ${GF_B}` && rec1.viaNode === 'go-free' && rec1.billing === 'free' && rec1.attempts === 3 && rec1.via === GF_B && g1.entered === 1 && g1.succeeded === 1 && g1.exhausted === 0,
        JSON.stringify([r1.status, fx.seq(), rec1.routePath, rec1.billing, rec1.attempts, g1]));
      const a1 = await fx.manage('ajax=1&tab=recent'), p1 = String(a1.json?.pane || '');
      check('C-07b 调用 tab ajax：有 GLM→bravo-free 兜底行、无 Kimi、无 key 明文', a1.status === 200 && p1.includes(GF_GLM) && p1.includes('→') && p1.includes(GF_B) && p1.includes('go-model-429') && p1.includes('兜底') && !p1.includes(GF_KIMI) && !/go-key-0001|main-1111/.test(JSON.stringify(a1.json)),
        a1.status);
      const u1 = await fx.manage('ajax=1&tab=usage'), h1 = String(u1.json?.head || '');
      const f1 = { status: u1.status, ready: h1.includes('data-gf-state="ready"'), leader: h1.includes('data-gf-leader="alpha-free"'), avail: h1.includes('可用 <b>2/2</b>'), cool: h1.includes('冷却 10s'), noKey: !/go-key-0001|main-1111/.test(h1) };
      check('C-07c 用量 tab ajax 页头：Go 免费模型 ready、首选 alpha-free、可用 2/2、A 显示模型冷却', f1.status === 200 && f1.ready && f1.leader && f1.avail && f1.cool && f1.noKey,
        JSON.stringify(f1) + ' ' + h1.slice(Math.max(0, h1.indexOf('gfp') - 60), h1.indexOf('gfp') + 420));

      // A/B 都耗尽 → 外层 Kimi 接班：账单不再是 free，路径含 Kimi，免费段只结算 exhausted 一次
      fx.setNowMs(Date.parse('2026-12-19T12:10:00+08:00'));
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A || hit.model === GF_B) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '30' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      fx.resetHits();
      const r2 = await fx.ask(GF_GLM, { session: randomUUID() });
      const st2 = await fx.state(), rec2 = st2.recent[0], g2 = st2.tele.goFree;
      check('C-07d 免费段耗尽转 Kimi：有序路径 GLM→A→B→Kimi，计费非 free，succeeded 不增、exhausted 只加 1',
        r2.status === 200 && JSON.stringify(fx.seq()) === JSON.stringify(['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B, 'main/' + GF_KIMI]) && String(rec2.routePath || '').includes(GF_KIMI) && rec2.billing !== 'free' && rec2.attempts === 4 && g2.succeeded === g1.succeeded && g2.exhausted === g1.exhausted + 1 && g2.entered === g1.entered + 1,
        JSON.stringify([r2.status, fx.seq(), rec2.routePath, rec2.billing, rec2.attempts, g2]));
      const a2 = await fx.manage('ajax=1&tab=recent'), p2 = String(a2.json?.pane || '');
      check('C-07e 耗尽转 Kimi 后调用 tab ajax：行里有 Kimi、仍为兜底标记、无 key 明文', a2.status === 200 && p2.includes(GF_KIMI) && p2.includes('兜底') && !/go-key-0001|main-1111/.test(JSON.stringify(a2.json)), a2.status);
    } finally { await fx.close(); }
  }
  console.log(`build=${build} buildAuth=${buildAuth}`);
} catch (e) {
  check('测试脚本自己跑完了', false, ((e && e.stack) || String(e)).slice(0, 600));
} finally {
  try { if (cdp) await cdp.send('Browser.close'); } catch { /* ignore */ }
  try { if (browser && browser.exitCode === null) browser.kill(); } catch { /* ignore */ }
  for (const p of procs) { try { if (p.exitCode === null) process.kill(p.pid); } catch { /* ignore */ } }
  await sleep(500);
  killAll();
  console.log(`PASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}
