// test_live.mjs — 用无头 Edge 经真实入口打开线上的查询页面（带口令），确认脚本刷新在"入口 + Basic Auth"这条路上也工作：
// 不整页重载、ajax 请求带着口令拿到 200、头部时间在走；2026-12-16h 起再看一眼"设置"对话框能打开、填的是线上的值（只读，不点保存）。只读。
// 口令从本地凭据文件读，不打印、不进命令行（写在 Edge 的起始网址里，进程内）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const t = path.join(os.tmpdir(), 'ai', 'relay-retry-proxy', 'dev').replace(/\\/g, '/'), shotDir = path.join(os.tmpdir(), 'ai', 'relay-retry-proxy', 'live-shots').replace(/\\/g, '/'), edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
fs.mkdirSync(shotDir, { recursive: true });
const lines = fs.readFileSync('D:/home/.envKeys/relay-retry/recent-page-password.txt', 'utf8').split(/\r?\n/);
const user = (lines[2].match(/用户名：\s*(\S+)/) || [])[1], pass = (lines[3].match(/口令：\s*(\S+)/) || [])[1];
if (!user || !pass) throw new Error('credential file format changed');
const url = 'https://rh.1gh.net/__dashboard';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass_n = 0, fail_n = 0;
const check = (label, ok, detail = '') => { if (ok) pass_n++; else fail_n++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + detail + ')' : ''}`); };
const redact = s => String(s).split(pass).join('<pw>');
let browser, cdp;
try {
  const prof = `${t}/edge-live-profile`; try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* ignore */ }
  browser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--remote-debugging-port=9334', `--user-data-dir=${prof}`, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) { try { const list = await (await fetch('http://127.0.0.1:9334/json/list')).json(); wsUrl = ((list.find(x => x.type === 'page' && x.url === 'about:blank') || list.find(x => x.type === 'page') || {}).webSocketDebuggerUrl) || null; } catch { /* retry */ } if (!wsUrl) await sleep(200); }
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
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); (m.error ? p.rej(new Error(m.error.message)) : p.res(m.result)); } else if (m.method) events.push(m); });
  const ev = async expression => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('page script error: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text)); return r.result.value; };
  cdp = { send };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Page.navigate', { url: `https://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@rh.1gh.net/__dashboard` });
  for (let i = 0; i < 150 && !events.some(e => e.method === 'Page.loadEventFired'); i++) await sleep(200);
  await sleep(800);
  const s0 = await ev(`({ title: document.title, svg: !!document.querySelector('#pane svg'), on: (document.querySelector('#tabs a.on') || {}).getAttribute('href'), tabs: document.querySelectorAll('#tabs a[href^="?tab="]').length, rt: !!document.querySelector('.rt-strip'), upTog: !!document.getElementById('up_tog'), acts: ['bref','brst','bsav'].every(function(id){ return !!document.getElementById(id); }), head: document.getElementById('head').textContent, err: document.getElementById('err').textContent, mark: (window.__mark = 2468), ri: window.__ri, night: ((document.getElementById('head').textContent.match(/夜间规则[^上]*/) || [''])[0]) })`);
  check('L1 经入口带口令打开：是查询页面（relay-hub 中转看板），默认用量 tab，有走势图，没有报错', s0.title === 'relay-hub 中转看板' && s0.svg && s0.on === '?tab=usage' && s0.err === '', redact(JSON.stringify(s0)));
  check('L1b 精简顶部实时区、右上分段快捷操作与 5 个 tab（含设置 tab）', s0.rt && s0.upTog && s0.acts && s0.tabs === 5 && Number.isInteger(s0.ri) && s0.ri >= 3 && s0.head.includes(`（每 ${s0.ri} 秒自动刷新）`) && /夜间规则(关|未到时段|生效中|全天)/.test(s0.night), `ri=${s0.ri} tabs=${s0.tabs} rt=${s0.rt} night=${s0.night}`);
  fs.writeFileSync(`${shotDir}/live-usage.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await ev(`document.getElementById('up_tog').click(); 1`); await sleep(200);
  fs.writeFileSync(`${shotDir}/live-drawer.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await ev(`document.getElementById('up_tog').click(); 1`); await sleep(100);
  await sleep(11500);
  const s2 = await ev(`({ mark: window.__mark, head: document.getElementById('head').textContent, err: document.getElementById('err').textContent, ajax: performance.getEntriesByType('resource').filter(e => e.name.includes('ajax=1')).length, now: performance.now(), dcl: ((performance.getEntriesByType('navigation')[0]) || {}).domContentLoadedEventEnd || 0 })`);
  const navs = events.filter(e => e.method === 'Page.frameNavigated' && !e.params.frame.parentId && e.params.frame.url.indexOf('/__dashboard') > 0).length;
  // 页面脚本在页面加载完（DOMContentLoaded）前后开始计时，之后每隔一个间隔取一次、首屏不取（首屏是服务端拼好的）：到 s2 这一刻取的次数 = floor(离加载完的时长 / 间隔)。
  // 离下一个整间隔不到 0.4 秒时，定时器稍微早一点 / 晚一点都会差一次，这时多一次也算对（间隔是"设置"里能改的，不能按某一个固定秒数写死）
  const gapMs = s0.ri * 1000, pos = (s2.now - s2.dcl) / gapMs, wantAjax = Math.floor(pos), nearEdge = pos - wantAjax > 1 - 400 / gapMs;   // nearEdge（别叫 edge：外面那个 edge 是浏览器程序的路径，重名会让后面的 spawn 报"初始化前不能访问"）
  check(`L2 11 秒后页面没有整页重载（只导航过 1 次，window 变量还在），ajax 取了 ${wantAjax}${nearEdge ? ' 或 ' + (wantAjax + 1) : ''} 次（间隔 ${s0.ri} 秒），头部"刷新于"时间在走，没有报错`, s2.mark === 2468 && navs <= 1 && (s2.ajax === wantAjax || (nearEdge && s2.ajax === wantAjax + 1)) && s2.head !== s0.head && s2.err === '', `mark=${s2.mark} navs=${navs} ajax=${s2.ajax} sinceLoad=${Math.round(s2.now - s2.dcl)}ms err=${redact(s2.err)}`);
  const resp = events.filter(e => e.method === 'Network.responseReceived' && e.params.response.url.indexOf('ajax=1') > 0).map(e => e.params.response.status);
  check('L3 ajax 请求在入口上拿到的是 200（浏览器自动带上了口令）', resp.length >= 1 && resp.every(x => x === 200), `statuses=${resp.join(',')}`);
  await ev(`document.querySelector('#tabs a[href="?tab=recent"]').click()`);
  await sleep(2500);
  const s3 = await ev(`({ search: location.search, rows: document.querySelectorAll('#pane tr.r').length, on: document.querySelector('#tabs a.on').getAttribute('href'), mark: window.__mark, errs: document.getElementById('err').textContent })`);
  check('L4 切到"最近 N 条"tab（不跳页）：有记录、选中态跟上', s3.search === '?tab=recent' && s3.rows >= 1 && s3.on === '?tab=recent' && s3.mark === 2468 && s3.errs === '', `rows=${s3.rows} search=${s3.search}`);
  // L6（2026-12-24f）只读：点「设置」tab —— 页面脚本切到 ?tab=settings 并 GET ?settings=1 填表，不点保存
  await ev(`document.querySelector('#tabs a[href="?tab=settings"]').click(); 1`);
  // 轮询等设置页表单和 ?settings=1 的值填好（原固定 sleep(1500) 在高 RTT 入口上来不及；只改等待方式与已改名控件的取值，校验口径不变）
  for (let i = 0; i < 75; i++) { const ready = await ev(`!!(document.getElementById('s_conc_overflow') && document.getElementById('s_json') && document.getElementById('s_json').value && document.getElementById('s_msg') && document.getElementById('s_msg').textContent !== '正在加载设置…')`); if (ready) break; await sleep(200); }
  await sleep(200);
  const gs = JSON.parse(await (await fetch(url + '?settings=1', { headers: { authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64') } })).text());
  const s6 = await ev(`({ search: location.search, on: (document.querySelector('#tabs a.on') || {}).getAttribute('href'), page: !!document.querySelector('.set-page'), mark: window.__mark, refresh: document.getElementById('s_refresh').value, pick: document.getElementById('s_pick').value, hold: document.getElementById('s_hold').value, ov: document.getElementById('s_conc_overflow').checked, ovIdle: document.getElementById('s_conc_idle').value, resTextLen: (document.getElementById('s_resources') || { textContent: '' }).textContent.trim().length, swExists: !!document.getElementById('s_sw_list'), routing: Object.keys(JSON.parse(document.getElementById('s_json').value)), msg: document.getElementById('s_msg').textContent, err: document.getElementById('err').textContent })`);
  const st6 = events.filter(e => e.method === 'Network.responseReceived' && e.params.response.url.indexOf('settings=1') > 0).map(e => e.params.response.status);
  check('L6 点「设置」tab：无整页重载切到 ?tab=settings，表单填的是线上的值（间隔、选 key 策略/时长、触顶溢出开关、权重资源与时段规则编辑区、白名单路由配置），settings=1 返回 200',
    s6.search === '?tab=settings' && s6.on === '?tab=settings' && s6.page && s6.mark === 2468 && s6.refresh === String(gs.refreshS) && s6.refresh === String(s0.ri) && s6.pick === gs.pool.pick && s6.hold === String(gs.pool.holdSeconds) && typeof s6.ov === 'boolean' && s6.ov === gs.concurrent.overflowFallback && s6.ovIdle === String(gs.concurrent.overflowIdleMinutes) && s6.resTextLen > 0 && s6.swExists && s6.routing.length >= 1 && s6.routing.every(k => ['fallbacks', 'fallback_error_pattern', 'fallback_cooldown_ms', 'fallback_probe_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'model_upstreams', 'model_providers', 'model_switch_policy', 'night_switch_grace_seconds', 'night_model', 'night_providers', 'routing_rules', 'model_capabilities', 'session_max', 'session_ttl_minutes', 'max_request_bytes', 'max_buffered_bytes', 'max_queued', 'queue_timeout_ms', 'upload_idle_timeout_ms', 'retry_budget_ms', 'max_attempts', 'retry_jitter', 'go_free'].includes(k)) && !s6.routing.includes('key_pick') && st6.length === 1 && st6[0] === 200 && s6.err === '', redact(JSON.stringify(s6)));
  console.log(`INFO  settings: refresh=${s6.refresh} pick=${s6.pick}/${s6.hold}s ov=${s6.ov}/${s6.ovIdle}m resLen=${s6.resTextLen} routing=${s6.routing.join(',')} msg=${s6.msg}`);
  fs.writeFileSync(`${shotDir}/live-settings.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  await ev(`document.querySelector('#tabs a[href="?tab=sessions"]').click(); 1`);
  for (let i = 0; i < 50; i++) { const ready = await ev(`document.querySelectorAll('#pane table.ts tr.sr').length > 0`); if (ready) break; await sleep(200); }
  const s7 = await ev(`(() => { const rows = Array.from(document.querySelectorAll('#pane table.ts tr.sr')); const heights = rows.slice(0, 8).map(r => Math.round(r.getBoundingClientRect().height)); const aligned = rows.slice(0, 8).every(r => { const a = r.querySelector('select.fm'), b = r.querySelector('select.fe'), c = r.querySelector('select.ff'), d = r.querySelector('select.fi'); if (!a || !b || !c || !d) return false; return Math.abs(a.getBoundingClientRect().top - b.getBoundingClientRect().top) <= 2 && Math.abs(b.getBoundingClientRect().top - c.getBoundingClientRect().top) <= 2 && Math.abs(c.getBoundingClientRect().top - d.getBoundingClientRect().top) <= 2; }); const w = document.querySelector('#pane .wrap'); return { count: rows.length, heights, maxH: Math.max(0, ...heights), aligned, docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, tblOverflow: w ? w.scrollWidth > w.clientWidth + 1 : false }; })()`);
  check('L7 「会话」tab 桌面端单行排版（行高 ≤ 38px 且强制模型/思考/兜底/切换时机四下拉同行对齐）', s7.count >= 1 && s7.maxH <= 38 && s7.aligned && !s7.docOverflow, JSON.stringify(s7));
  fs.writeFileSync(`${shotDir}/live-sessions.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  // 手机视口截图（390×844）检查精简排版与零横向溢出
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  fs.writeFileSync(`${shotDir}/live-mobile-sessions.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const mobS = await ev(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`);
  await ev(`document.querySelector('#tabs a[href="?tab=usage"]').click(); 1`);
  await sleep(1500);
  fs.writeFileSync(`${shotDir}/live-mobile-usage.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const mobU = await ev(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`);
  await send('Emulation.clearDeviceMetricsOverride');
  console.log(`INFO  mobileOverflowOK sessions=${mobS} usage=${mobU} shots=${shotDir}`);
  const ex = events.filter(e => e.method === 'Runtime.exceptionThrown').length;
  check('L5 页面脚本没有抛异常', ex === 0, `exceptions=${ex}`);
} catch (e) {
  check('测试脚本自己跑完了', false, redact((e && e.stack || String(e))).slice(0, 500));
} finally {
  try { if (cdp) await cdp.send('Browser.close'); } catch { /* ignore */ }
  try { if (browser && browser.exitCode === null) browser.kill(); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(`${t}/edge-live-profile`, { recursive: true, force: true }); } catch { /* ignore */ }   // 这个临时浏览器配置里存着这次用的口令，用完就删
  console.log(`PASS=${pass_n} FAIL=${fail_n}`);
  process.exit(fail_n ? 1 : 0);
}
