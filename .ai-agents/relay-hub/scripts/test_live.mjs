// test_live.mjs — 用无头 Edge 经真实入口打开线上的查询页面（带口令），确认脚本刷新在"入口 + Basic Auth"这条路上也工作：
// 不整页重载、ajax 请求带着口令拿到 200、头部时间在走；2026-12-16h 起再看一眼"设置"对话框能打开、填的是线上的值（只读，不点保存）。只读。
// 口令从本地凭据文件读，不打印、不进命令行（写在 Edge 的起始网址里，进程内）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const t = path.join(os.tmpdir(), 'ai', 'relay-retry-proxy', 'dev').replace(/\\/g, '/'), edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const lines = fs.readFileSync('D:/home/.envKeys/relay-retry/recent-page-password.txt', 'utf8').split(/\r?\n/);
const user = (lines[2].match(/用户名：\s*(\S+)/) || [])[1], pass = (lines[3].match(/口令：\s*(\S+)/) || [])[1];
if (!user || !pass) throw new Error('credential file format changed');
const url = 'https://cloud.f-li.cn:6015/__relay_proxy_recent';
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
  await send('Page.navigate', { url: `https://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@cloud.f-li.cn:6015/__relay_proxy_recent` });
  for (let i = 0; i < 150 && !events.some(e => e.method === 'Page.loadEventFired'); i++) await sleep(200);
  await sleep(800);
  const s0 = await ev(`({ title: document.title, svg: !!document.querySelector('#pane svg'), on: (document.querySelector('#tabs a.on') || {}).getAttribute('href'), head: document.getElementById('head').textContent, err: document.getElementById('err').textContent, mark: (window.__mark = 2468), ri: window.__ri, gear: !!document.getElementById('gear'), dlg: !!document.getElementById('dlg'), night: ((document.getElementById('head').textContent.match(/夜间规则[^刷]*/) || [''])[0]) })`);
  check('L1 经入口带口令打开：是查询页面（2026-12-17g 起叫 relay-hub 中转看板），默认用量 tab，有走势图，没有报错', s0.title === 'relay-hub 中转看板' && s0.svg && s0.on === '?tab=usage' && s0.err === '', redact(JSON.stringify(s0)));
  check('L1b 页面改名和"设置"按钮（2026-12-16h）：页头右上角有「设置」按钮和对话框；页头写「每 N 秒自动刷新」（N = 配置里的刷新间隔，引导脚本里也带着它）；页头有「夜间规则」那一行', s0.gear && s0.dlg && Number.isInteger(s0.ri) && s0.ri >= 3 && s0.head.includes(`（每 ${s0.ri} 秒自动刷新）`) && /夜间规则(关|未到时段|生效中|全天)/.test(s0.night), `ri=${s0.ri} night=${s0.night}`);
  await sleep(11500);
  const s2 = await ev(`({ mark: window.__mark, head: document.getElementById('head').textContent, err: document.getElementById('err').textContent, ajax: performance.getEntriesByType('resource').filter(e => e.name.includes('ajax=1')).length, now: performance.now(), dcl: ((performance.getEntriesByType('navigation')[0]) || {}).domContentLoadedEventEnd || 0 })`);
  const navs = events.filter(e => e.method === 'Page.frameNavigated' && !e.params.frame.parentId && e.params.frame.url.indexOf('/__relay_proxy_recent') > 0).length;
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
  // L6（2026-12-16h）只读：点「设置」打开对话框 —— 页面脚本经入口带着口令 GET ?settings=1，把表填好。不点保存（线上不改任何东西）
  await ev(`document.getElementById('gear').click(); 1`);
  await sleep(1500);
  const s6 = await ev(`({ open: document.getElementById('dlg').open, refresh: document.getElementById('s_refresh').value, night: document.getElementById('s_night').checked, from: document.getElementById('s_from').value, to: document.getElementById('s_to').value, pick: document.getElementById('s_pick').value, hold: document.getElementById('s_hold').value, groups: Array.from(document.querySelectorAll('#s_groups input.gw')).map(function (i) { return i.getAttribute('data-g') + '=' + (i.value || '1'); }), routing: Object.keys(JSON.parse(document.getElementById('s_json').value)), msg: document.getElementById('s_msg').textContent, err: document.getElementById('err').textContent })`);
  const st6 = events.filter(e => e.method === 'Network.responseReceived' && e.params.response.url.indexOf('settings=1') > 0).map(e => e.params.response.status);
  check('L6 点「设置」：对话框打开，表单填的是线上的值（刷新间隔同 L1b；夜间规则是 HH:MM–HH:MM；每个分组一个权重输入框；组内策略 会话粘住 / 最小时长 + 时长；路由配置那块只有白名单里的项、不含 key_pick），settings=1 在入口上是 200，右上角没有报错', s6.open === true && s6.refresh === String(s0.ri) && /^\d\d:\d\d$/.test(s6.from) && /^\d\d:\d\d$/.test(s6.to) && typeof s6.night === 'boolean' && ['session-sticky', 'sticky'].includes(s6.pick) && /^\d+$/.test(s6.hold) && s6.groups.length >= 3 && s6.groups.every(g => /^[a-z]\w*=\d+$/.test(g)) && s6.routing.length >= 1 && s6.routing.every(k => ['fallbacks', 'fallback_error_pattern', 'fallback_cooldown_ms', 'fallback_probe_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'model_upstreams', 'model_providers', 'model_switch_policy', 'night_switch_grace_seconds', 'night_model', 'night_providers', 'routing_rules', 'model_capabilities', 'session_max', 'session_ttl_minutes', 'max_request_bytes', 'max_buffered_bytes', 'max_queued', 'queue_timeout_ms', 'upload_idle_timeout_ms', 'retry_budget_ms', 'max_attempts', 'retry_jitter', 'go_free'].includes(k)) && !s6.routing.includes('key_pick') && st6.length === 1 && st6[0] === 200 && s6.err === '', redact(JSON.stringify(s6)));
  console.log(`INFO  settings: night=${s6.night} ${s6.from}-${s6.to} pick=${s6.pick}/${s6.hold}s groups=${s6.groups.join(' ')} routing=${s6.routing.join(',')} msg=${s6.msg}`);
  await ev(`document.getElementById('dlg').close(); 1`);
  check('L7 关掉对话框（没有点保存）：线上什么都没变', (await ev(`document.getElementById('dlg').open`)) === false && (await ev(`document.getElementById('s_msg').textContent`)) === s6.msg, '');
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`${t}/live-recent-browser.png`, Buffer.from(shot.data, 'base64'));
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
