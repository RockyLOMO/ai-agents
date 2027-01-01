// test_latency_dash.mjs — 看板「浏览器延迟」平均 RTT 与首字节三段 / 客户端上行网速（2027-01-02a）聚焦套件。
// 独立本地假上游 + 代理副本（入口 + core\）+ 冻结假时钟（按文件值读 Date.now，测试显式拨）+ 独立无头 Edge（CDP），不连任何真实服务。
// 覆盖：① ?ping=1 契约（200 / JSON / 11 字节 / no-store / build 头；错口令 401、POST 404、save+ping 405；多次 ping 不产生调用、不碰上游）；
//       ② 确定性假时钟拨出的首字节三段（chunked 收完再发路径 pre=120 / rty=0 / uph=250 / ttfb=370，以及带 Content-Length 的 StreamBody 边收边发路径也打点且三段和 = ttfb）；
//       ③ 「调用」页 .chain-sum 汇总与首字节格悬停文案、表格列数不变（14 列）；④ 无头 Edge 首屏自动测、手动刷新重测且 head 重绘后回填、SPA 切 tab 保留、1366/390/320 pill 可见且无横向溢出、零脚本异常。
// 用法：在 scripts 下执行 node test_latency_dash.mjs（临时目录默认 %TEMP%\ai\<当天>\relay-latency-dash，可用 RELAY_TEST_DIR 覆盖；全过自清理，约 20 秒）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { copyBuild, buildOf } from './lib/relay-build.mjs';

const BUILD = buildOf();
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const scratch = process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', stamp(), 'relay-latency-dash');
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'run-'));
const write = (f, v) => { const p = path.join(root, f); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };

const mode = { upClockMs: 0 };
const hits = [];
const clock = () => Number(fs.readFileSync(path.join(root, 'now'), 'utf8'));
const setNow = v => write('now', String(v));
const addTime = ms => setNow(clock() + ms);

const mock = http.createServer(async (req, res) => {
  const cs = []; for await (const c of req) cs.push(c);
  if (req.headers['x-relay-proxy-probe']) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.method === 'GET' ? '{"data":[{"id":"glm-5.4"}]}' : '{}'); return; }
  let body = {}; try { body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(Buffer.concat(cs)) : Buffer.concat(cs)); } catch { body = {}; }
  hits.push({ url: req.url, model: body.model, method: req.method });
  if (mode.upClockMs > 0) { const ms = mode.upClockMs; mode.upClockMs = 0; addTime(ms); }   // 把假时钟按模拟的上游首字节等待推进一次
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'msg_ld', type: 'message', role: 'assistant', model: body.model || 'glm-5.4', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } }));
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port;

const free = http.createServer().listen(0, '127.0.0.1'); await once(free, 'listening');
const port = free.address().port, relay = 'http://127.0.0.1:' + port; free.close();

const script = copyBuild(root, { entryName: 'proxy.mjs' });
// 页面脚本语法预检（String.raw 内嵌脚本 node --check 查不到）
{
  const a = fs.readFileSync(script, 'utf8'), i = a.indexOf('const PAGE_JS = String.raw`<script>');
  const body = a.slice(i + 'const PAGE_JS = String.raw`'.length, a.indexOf('</script>`;', i)).replace(/^<script>/, '');
  new vm.Script(body, { filename: 'page.js' });
}

const pc = write('clock.cjs', "const fs=require('fs'); Date.now=()=>Number(fs.readFileSync(__dirname+'/now','utf8'))");
const T0 = Date.parse('2026-12-16T20:00:00+08:00');   // 周三 20:00（非夜间、非高峰）
setNow(T0);
const USER = 'tester', PW = 'ld-secret-pw', ADMIN = { authorization: 'Basic ' + Buffer.from(USER + ':' + PW).toString('base64') };
const AGENT = 'claude-cli/2.1.347 (external, sdk-cli)', glm = 'glm-5.4';
const poolFile = write('pool.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] });
write('relay-proxy.config.json', {
  upstream: base, port, host: '127.0.0.1', max_concurrent: 0,
  claude_session_routing: false, night_opencode_enabled: false, retry_waits_ms: [],
  key_pool_file: poolFile, recent_page_count: 40, recent_refresh_s: 10,
  recent_page_user: USER, recent_page_pass_sha256: createHash('sha256').update(USER + ':' + PW).digest('hex'),
  log_file: path.join(root, 'proxy.log'),
});

let child = null, pass = 0, fail = 0;
const check = (label, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + String(detail).split(PW).join('<pw>').slice(0, 700) + ')' : ''}`); };
const raw = (method, p, { headers = {}, body = '' } = {}) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...ADMIN, ...headers } }, q => { const cs = []; q.on('data', c => cs.push(c)); q.on('end', () => res({ status: q.statusCode, body: Buffer.concat(cs).toString('utf8'), h: q.headers })); });
  r.on('error', rej); r.end(body);
});
const state = async () => JSON.parse((await raw('GET', '/__dashboard?json=1')).body);
const health = async () => JSON.parse((await raw('GET', '/__relay_proxy_health')).body);

async function start() {
  child = spawn(process.execPath, ['--require', pc, script], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 150; i++) { try { if ((await health()).build === BUILD) return; } catch { /* 未就绪 */ } await delay(50); }
  throw Error('proxy startup failed');
}
async function stop() { if (child && child.exitCode === null) { const ex = once(child, 'exit'); child.kill(); await ex; } }

let edgeBrowser = null, ws14 = null;
try {
  await start();
  console.log('=== 1 ?ping=1 轻量延迟探针 ===');
  const p1 = await raw('GET', '/__dashboard?ping=1'), p2 = await raw('GET', '/__dashboard?tab=recent&ping=1');
  check('LD01 GET ?ping=1（带管理口令）：200、application/json、no-store、x-relay-proxy=当前 build、正文恰为 11 字节 {"ok":true}',
    p1.status === 200 && String(p1.h['content-type']).includes('application/json') && p1.h['cache-control'] === 'no-store' && p1.h['x-relay-proxy'] === BUILD && p1.body === '{"ok":true}' && Buffer.byteLength(p1.body) === 11 && p2.status === 200 && p2.body === '{"ok":true}',
    `status=${p1.status} ct=${p1.h['content-type']} body=${p1.body.slice(0, 60)}`);

  const pNo = await raw('GET', '/__dashboard?ping=1', { headers: { authorization: 'Basic ' + Buffer.from(USER + ':wrong-pw').toString('base64') } });
  const pPost = await raw('POST', '/__dashboard?ping=1', { headers: { 'content-type': 'application/json' }, body: '{}' });
  const pSave = await raw('GET', '/__dashboard?save=1&ping=1');
  check('LD02 ping 不放宽安全边界：错口令 401、POST ?ping=1 → 404、GET ?save=1&ping=1 仍回 405（不误触发写盘）',
    pNo.status === 401 && pPost.status === 404 && pSave.status === 405, `noAuth=${pNo.status} post=${pPost.status} savePing=${pSave.status}`);

  const sB = await state(), hB = hits.length;
  for (let i = 0; i < 5; i++) await raw('GET', '/__dashboard?ping=1');
  const sA = await state();
  check('LD03 ping 不制造调用记录、不发上游、不改 usage：recent / usage.total / 假上游 hits 全不变',
    sB.recent.length === sA.recent.length && sB.usage.total === sA.usage.total && hits.length === hB, `recent ${sB.recent.length}->${sA.recent.length} hits +${hits.length - hB}`);

  console.log('=== 2 首字节三段与客户端上行网速（假时钟精确拨时） ===');
  // 路径 A：不带 Content-Length（chunked，streamable=false → 整份收完再发）→ readMs 由上传控制
  const bodyA = JSON.stringify({ model: glm, max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(3800) }] });
  const half = Math.floor(bodyA.length / 2), nA = hits.length;
  setNow(T0);
  const resA = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages?beta=true', method: 'POST', headers: { 'user-agent': AGENT, 'content-type': 'application/json', authorization: 'Bearer client' } }, res => {
      const cs = []; res.on('data', c => cs.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(cs).toString('utf8') }));
    });
    r.on('error', reject);
    r.write(bodyA.slice(0, half));
    setTimeout(() => { addTime(120); setTimeout(() => { mode.upClockMs = 250; r.end(bodyA.slice(half)); }, 30); }, 70);
  });
  await delay(80);
  const stA = await state(), rA = stA.recent[0] || {};
  check('LD04 整份发送路径：上传拨 120ms、上游拨 250ms → pre=120、rty=0、uph=250、ttfb=370、read=120、cw=0（只发 1 次上游）',
    resA.status === 200 && hits.length - nA === 1 && rA.pre === 120 && rA.rty === 0 && rA.uph === 250 && rA.ttfb === 370 && rA.read === 120 && rA.cw === 0,
    `http=${resA.status} hits=${hits.length - nA} rec=${JSON.stringify({ pre: rA.pre, rty: rA.rty, uph: rA.uph, ttfb: rA.ttfb, read: rA.read, cw: rA.cw, kb: rA.kb })}`);
  check('LD05 recent 记录分段字段为非负整数且满足 pre + rty + uph = ttfb', stA.recent.length >= 1 && stA.recent.every(r => Number.isInteger(r.pre) && Number.isInteger(r.rty) && Number.isInteger(r.uph) && Number.isInteger(r.cw) && r.pre >= 0 && r.rty >= 0 && r.uph >= 0 && r.cw >= 0 && r.pre + r.rty + r.uph === r.ttfb), JSON.stringify(stA.recent.map(r => [r.pre, r.rty, r.uph, r.ttfb])));

  const hRecent = (await raw('GET', '/__dashboard?tab=recent')).body, trHtml = (hRecent.split('<tr class="r"')[1] || '').split('</tr>')[0], thPart = (hRecent.split('<table class="tr">')[1] || '').split('</tr>')[0];
  const mUp = rA.kb * 8.192 / rA.read, expUp = (mUp >= 100 ? String(Math.round(mUp)) : mUp >= 10 ? mUp.toFixed(1) : mUp.toFixed(2)) + ' Mbps';
  const sumPart = (hRecent.split('class="chain-sum"')[1] || '').split('</div>')[0];
  check('LD06 「调用」页（仅 1 条样本）汇总均值精确 = 该条分段，首字节格悬停含三段与上传网速，表格仍 14 列（th/td 均 14）',
    sumPart.includes('首字节均值 <b>370ms</b>') && sumPart.includes('发前 <b>120ms</b>') && sumPart.includes('重试/换key <b>0ms</b>') && sumPart.includes('上游应答 <b>250ms</b>') && sumPart.includes('中转排队+重试均值 <b>0ms</b>') && sumPart.includes(`客户端上行 <b>${expUp}</b>（1 次加权）`)
    && trHtml.includes('首字节 0.37s') && trHtml.includes('发前 120ms') && trHtml.includes('上游应答 250ms') && trHtml.includes('客户端上传 120ms') && trHtml.includes(expUp)
    && (trHtml.match(/<td/g) || []).length === 14 && (thPart.match(/<th/g) || []).length === 14,
    `th=${(thPart.match(/<th/g) || []).length} td=${(trHtml.match(/<td/g) || []).length} sum=${sumPart.slice(0, 220)}`);

  // 路径 B：带 Content-Length ≥ 2KB（StreamBody 边收边压边发路径）→ transport.mjs StreamBody.send 也要打点
  const bodyB = JSON.stringify({ model: glm, max_tokens: 16, messages: [{ role: 'user', content: 'y'.repeat(6000) }] });
  const resB = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': AGENT, 'content-type': 'application/json', authorization: 'Bearer client' }, body: bodyB });
  await resB.text(); await delay(80);
  // 上一条没有拨时钟，ttfb 会是 0；补一条由假上游拨 +90ms 的 StreamBody 请求，确保 uph > 0
  mode.upClockMs = 90;
  const resC = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': AGENT, 'content-type': 'application/json', authorization: 'Bearer client' }, body: bodyB });
  await resC.text(); await delay(80);
  const stB = await state(), rB = stB.recent[0] || {};
  check('LD07 StreamBody 边收边发路径（含客户端未收完就并发上传）也带分段：uph ≈ 90ms、三段非负且 pre + rty + uph = ttfb',
    resC.status === 200 && rB.ttfb >= 80 && rB.uph >= 60 && rB.uph <= 130 && rB.pre + rB.rty + rB.uph === rB.ttfb && rB.pre >= 0 && rB.rty >= 0, JSON.stringify({ pre: rB.pre, rty: rB.rty, uph: rB.uph, ttfb: rB.ttfb, kb: rB.kb, gz: rB.gz }));

  console.log('=== 3 无头 Edge 页头「浏览器延迟」端到端 ===');
  const edge = process.env.RELAY_BROWSER || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));
  assert.ok(edge, '本机应有 Edge 或 Chrome 可执行文件');
  const prof = path.join(root, 'edgeprof'), dbg = http.createServer().listen(0, '127.0.0.1');
  await once(dbg, 'listening'); const dport = dbg.address().port; dbg.close();
  edgeBrowser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--remote-debugging-port=' + dport, '--user-data-dir=' + prof, '--window-size=1400,760', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let targets = null;
  for (let i = 0; i < 80 && !targets; i++) { try { const l = await (await fetch('http://127.0.0.1:' + dport + '/json')).json(); if (l.some(t => t.type === 'page')) targets = l; } catch { /* 等浏览器起来 */ } if (!targets) await delay(200); }
  ws14 = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws14.addEventListener('open', res); ws14.addEventListener('error', rej); });
  let seq = 0, exCount = 0, pingReqs = 0, ajaxReqs = 0; const pending = new Map();
  ws14.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') exCount++;
    if (m.method === 'Network.requestWillBeSent') {
      if (m.params.request.url.includes('ping=1')) pingReqs++;
      if (m.params.request.url.includes('ajax=1')) ajaxReqs++;
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise(r => { const i = ++seq; pending.set(i, r); ws14.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw Error('页面求值异常: ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)); return r.result?.result?.value; };
  const waitFor = async (f, ms = 8000) => { for (let t = 0; t < ms; t += 100) { try { if (await f()) return true; } catch { /* retry */ } await delay(100); } return false; };
  const rttState = () => ev(`(() => { const b = document.getElementById('rttv'), p = document.getElementById('rttpill'); return { txt: b ? b.textContent : '', disp: p ? getComputedStyle(p).display : 'none', title: p ? p.title : '', search: location.search }; })()`);

  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: ADMIN });

  const p0 = pingReqs;
  await send('Page.navigate', { url: relay + '/__dashboard?tab=recent' });
  const okFirst = await waitFor(async () => /^\d+ ms$/.test((await rttState()).txt));
  const s1 = await rttState();
  check('LD08 首屏自动测出「浏览器延迟」：显示 N ms、CDP 见到 ≥4 次 ?ping=1 请求、pill 可见且 title 写明 3 次样本与 Claude CLI 参考',
    okFirst && /^\d+ ms$/.test(s1.txt) && pingReqs - p0 >= 4 && s1.disp !== 'none' && s1.title.includes('本次样本') && s1.title.includes('Claude CLI'), JSON.stringify({ ...s1, pings: pingReqs - p0 }));

  const p1cnt = pingReqs, a0 = ajaxReqs;
  await ev(`(function () { var e = document.getElementById('rttv'); if (e) e.textContent = 'STALE_TEST'; var b = document.getElementById('bref'); if (b) b.click(); return 1; })()`);
  const okRefresh = await waitFor(async () => /^\d+ ms$/.test((await rttState()).txt) && pingReqs >= p1cnt + 4);
  const s2 = await rttState();
  check('LD09 手动点「刷新」：重新测一轮（≥4 次新 ping、触发 ?ajax=1 刷新数据），head 重绘后 pill 不卡「…」也不留旧 DOM 文本',
    okRefresh && /^\d+ ms$/.test(s2.txt) && pingReqs >= p1cnt + 4 && ajaxReqs > a0, JSON.stringify({ ...s2, newPings: pingReqs - p1cnt, ajax: ajaxReqs - a0 }));

  await ev(`(function () { var a = document.querySelector('#tabs a[href="?tab=usage"]'); if (a) a.click(); return 1; })()`);
  await waitFor(async () => (await rttState()).search === '?tab=usage', 5000);
  await delay(600);
  await ev(`(function () { var a = document.querySelector('#tabs a[href="?tab=recent"]'); if (a) a.click(); return 1; })()`);
  await waitFor(async () => (await rttState()).search === '?tab=recent', 5000);
  await waitFor(async () => /^\d+ ms$/.test((await rttState()).txt), 5000);
  const s3 = await ev(`(() => { const t = document.getElementById('rttv'), cs = document.querySelector('.chain-sum'), row = document.querySelector('table.tr tr.r'); return { rtt: t ? t.textContent : '', sum: cs ? cs.textContent : '', sumVis: cs ? cs.getBoundingClientRect().height > 0 : false, tip: row ? Array.from(row.querySelectorAll('td')).some(td => (td.getAttribute('title') || '').includes('上游应答')) : false }; })()`);
  check('LD10 SPA 往返切 tab（用量 → 调用）后 RTT 数值仍在，「调用」tab 实时 DOM 中 .chain-sum 可见且行悬停带分段',
    /^\d+ ms$/.test(s3.rtt) && s3.sumVis && s3.sum.includes('首字节均值') && s3.tip, JSON.stringify(s3));

  const views = [];
  for (const w of [1366, 390, 320]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: 760, deviceScaleFactor: 1, mobile: w < 500 });
    await delay(150);
    views.push(await ev(`(() => { const p = document.getElementById('rttpill'), cs = document.querySelector('.chain-sum'), hd = document.getElementById('head'); return { w: ${w}, pillShown: !!p && getComputedStyle(p).display !== 'none' && p.getBoundingClientRect().width > 0, docOk: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, headOk: !hd || hd.scrollWidth <= hd.clientWidth + 1, csOk: !cs || cs.scrollWidth <= cs.clientWidth + 1 }; })()`));
  }
  await send('Emulation.clearDeviceMetricsOverride');
  check('LD11 1366 / 390 / 320 三档宽度下「浏览器延迟」pill 均可见，document、#head、.chain-sum 均无横向溢出', views.every(v => v.pillShown && v.docOk && v.headOk && v.csOk), JSON.stringify(views));
  check('LD12 全程页面脚本零未捕获异常（Runtime.exceptionThrown = 0）', exCount === 0, `exceptions=${exCount}`);
} catch (e) {
  fail++;
  console.log('FAIL  exception: ' + ((e && e.stack) || e));
} finally {
  try { ws14?.close(); edgeBrowser?.kill(); } catch { /* ignore */ }
  await stop();
  mock.close(); mock.closeAllConnections();
}

console.log(`PASS ${pass} checks（看板链路延迟与首字节分解，build ${BUILD}）${fail ? `，FAIL ${fail}` : ''}`);
if (!fail) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录留着也无妨 */ } } else console.log('kept: ' + root);
process.exit(fail ? 1 : 0);
