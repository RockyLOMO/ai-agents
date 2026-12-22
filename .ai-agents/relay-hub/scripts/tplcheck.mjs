// tplcheck.mjs — 两个部署模板（deploy-switch.tpl.ps1、deploy-rehearsal.tpl.ps1）在 Windows PowerShell 5.1 里经 stdin（-Command -，和真实部署一样的喂法）对本机代理副本实跑一遍：
// 切换模板整份（只去掉 Stop / 换文件 / Start 三步），彩排模板取 PERSIST / FORCE / NIGHT+SETTINGS+NOTE 几段。改了模板、或者母本的输出行（HEALTH / LIVE_AFTER / PERSIST 的格式）之后跑。
// 不连任何真实服务：上游是本文件的假上游，key / 口令都是假的。
// 用法：**从 Bash 工具里跑**（在 scripts 下 `node tplcheck.mjs`；别从 PowerShell 工具跑：pwsh 7 起的 powershell.exe 5.1 继承了 PSModulePath，Get-FileHash 找不到，
//       切换模板的 SYNC script= 是空的、脚本中止，会有一批假 FAIL——2026-12-16 踩过）。Git Bash 里再带 NO_PROXY=127.0.0.1,localhost。
// 临时目录：%TEMP%\ai\<当天>\relay-tplcheck（全过才清）。2026-12-17a：多文件 build（入口 + core.new\ + manifest.new.json 暂存并核对哈希）+ 管理端点统一口令（POST 写操作）；N1 – N4 是"夜里跑彩排"那一路（彩排副本不关夜间规则、不发 New API）。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ENTRY, buildFiles, buildOf, copyBuild, manifestDoc } from './lib/relay-build.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));   // 本脚本所在的目录：两个模板在这里
const repo = path.resolve(scripts, '..', '..', '..');   // 仓库根（本脚本在 .ai-agents/relay-hub/scripts）
const devDir = process.env.RELAY_DEV_DIR || path.join(repo, 'relay-hub');   // 开发母本目录：入口 + core/（多文件 build）
const old16b = path.join(repo, '.ai-agents', 'relay-hub', 'builds', 'relay-retry-proxy.2026-12-16b.mjs');   // 16b：单文件、不会存盘（试 SEED）
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const scratch = path.join(os.tmpdir(), 'ai', stamp(), 'relay-tplcheck'); fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'run-'));
const sha16 = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16).toUpperCase(), sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + detail + ')' : ''}`); };
const BUILD = buildOf(devDir), flash = 'deepseek-v4.1-flash';   // 新版本（母本）；老版本用 builds 里的 16b
const AUTH = 'Basic ' + Buffer.from('tester:s3cret').toString('base64'), adminGet = (port, p) => fetch(`http://127.0.0.1:${port}${p}`, { headers: { authorization: AUTH } });
function stageNew(toDir) {   // 像发布时那样暂存新版本：入口 *.mjs.new、core.new\*.mjs、manifest.new.json
  fs.mkdirSync(toDir, { recursive: true });
  for (const rel of buildFiles(devDir)) {
    const dst = rel === ENTRY ? path.join(toDir, ENTRY + '.new') : path.join(toDir, rel.replace(/^core\//, 'core.new/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(devDir, rel), dst);
  }
  fs.writeFileSync(path.join(toDir, 'manifest.new.json'), JSON.stringify(manifestDoc(devDir)));
}
function activateStaged(toDir) {   // 换文件那几步（切换模板里被滤掉的部分）：入口 + core\
  fs.copyFileSync(path.join(toDir, ENTRY + '.new'), path.join(toDir, ENTRY));
  if (fs.existsSync(path.join(toDir, 'core.new'))) { fs.rmSync(path.join(toDir, 'core'), { recursive: true, force: true }); fs.cpSync(path.join(toDir, 'core.new'), path.join(toDir, 'core'), { recursive: true }); }
}

let probes = 0;                                            // 带 x-relay-proxy-probe 头的请求数（代理在读 key 的中转分组和模型清单）；夜里（规则生效）必须是 0
const mock = http.createServer(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { probes++; req.resume(); res.end('{}'); return; }
  let body = ''; for await (const c of req) body += c;   // drain（顺带留下请求体：Q 段按 model 里的 hold-<毫秒> 决定这条 SSE 拖多久）
  const hold = /"model"\s*:\s*"hold-(\d+)"/.exec(body), wait = hold ? Math.min(150000, Number(hold[1])) : 120;   // Q3 要一条长于 1 分钟上限的请求（90 秒）
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
  setTimeout(() => { res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 40 } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`); res.end(); }, wait);   // 流式、生成 ≥ 50ms：记输出速率
}).listen(0, '127.0.0.1');
await new Promise(r => mock.on('listening', r));
const base = 'http://127.0.0.1:' + mock.address().port;

async function ps51(text) {                                // 和真实部署一样：脚本从 stdin 喂给 powershell.exe 5.1 的 -Command -
  return new Promise((res, rej) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], { windowsHide: true });
    let out = ''; p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.on('error', rej); p.on('exit', code => res({ code, out }));
    p.stdin.write(text.split('__SH__').join(sha16(path.join(root, 'relay-retry-proxy.mjs.new')))); p.stdin.end();   // 全局替换（模板里 __SH__ 出现两次）
  });
}
let child;
async function start(dir, port) {
  fs.rmSync(path.join(dir, 'proxy.log'), { force: true });
  child = spawn(process.execPath, [path.join(dir, 'relay-retry-proxy.mjs')], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; i < 120; i++) { if (child.exitCode !== null) throw Error(`proxy exited ${child.exitCode}`); try { return await (await adminGet(port, '/__relay_proxy_health')).json(); } catch { await delay(100); } }
  throw Error('startup failed');
}
const stop = async () => { if (child && child.exitCode === null && child.signalCode === null) { const gone = new Promise(r => child.once('exit', r)); child.kill(); await Promise.race([gone, delay(4000)]); } await delay(200); };
async function call(port, model = 'glm-5.4') { const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer client', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }); await r.text(); await delay(40); return r.status; }
const killByName = async re => {   // 和彩排模板同一个办法：按命令行找到并强杀
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match '${re}' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' });
  for (const id of out.split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s))) { try { process.kill(Number(id)); } catch { /* gone */ } }
  await delay(400);
};

try {
  // ---- 切换模板：整份脚本，只去掉 Stop / 换文件 / Start 三步（本机没有那个计划任务）；线上目录换成临时目录、端口换成 47613 ----
  const kd = path.join(scratch, 'keys'); fs.mkdirSync(kd, { recursive: true });   // 假装的口令目录（口令是假的）
  fs.writeFileSync(path.join(kd, 'recent-page-password.txt'), 'relay-dashboard recent page password (fake for tplcheck)\nline 2\nline 3\n# s3cret\n');
  fs.writeFileSync(path.join(kd, 'keys.json'), JSON.stringify({ keys: [{ key: 'main-1234', group: 'a' }], group_notes: {} }));
  const switchText = fs.readFileSync(path.join(scripts, 'deploy-switch.tpl.ps1'), 'utf8').split(/\r?\n/).filter(l => !/Install-RelayProxyTask|Move-Item|switch took/.test(l)).join('\n')
    .replace(/6016/g, '47613').replace('D:\\relay-dashboard', root).replace('D:\\home\\.envKeys\\relay-retry', kd);
  if (switchText.includes('D:\\relay-dashboard') || switchText.includes('D:\\home\\.envKeys') || switchText.includes('6016')) throw Error('switch text still points at the live folder or port');
  const STATE = path.join(root, 'state', 'relay-proxy-state.json').replace(/\\/g, '/');
  fs.copyFileSync(old16b, path.join(root, 'relay-retry-proxy.mjs'));   // 线上那一版（16b 及更早不会存盘，所以拿它试 SEED）
  stageNew(root);   // 暂存新版本：入口 .new + core.new\ + manifest.new.json（和发布时一样）
  const pool = path.join(root, 'main.json'); fs.writeFileSync(pool, JSON.stringify({ keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] }));
  fs.writeFileSync(path.join(root, 'relay-proxy.config.json'), JSON.stringify({ upstream: base, port: 47613, max_concurrent: 0, key_pool_file: pool, log_file: path.join(root, 'proxy.log'), persist_file: STATE, recent_page_user: 'tester', recent_page_pass_sha256: sha256('tester:s3cret') }));
  fs.rmSync(STATE, { force: true });
  await start(root, 47613);
  await call(47613); await call(47613, 'minimax-m4');
  const a = await ps51(switchText), la = a.out.split(/\r?\n/);
  console.log('--- switch template against the old build (16b):\n' + la.filter(l => /^(SYNC|LIVE_BEFORE|QUIET|SAVE_BEFORE_STOP|SEED|LIVE_AFTER|LOCAL_PAGE|DONE|FILE NOT)/.test(l)).map(l => l.slice(0, 230)).join('\n'));
  const seed = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : null;
  check('A1 老版本在跑：save=1 回的是网页 → 走 SEED', a.code === 0 && /FILE NOT IN SYNC|ABORT|Exception|Error/.test(a.out) === false && /SAVE_BEFORE_STOP http=200 n\/a \(this build cannot save\)/.test(a.out) && /SEED old build cannot save: its page JSON was written to the state file as a seed \(\d+ bytes\) -> /.test(a.out) && /SEED skipped/.test(a.out) === false);
  check('A2 种子文件 = 老版本本机的 ?json=1', !!seed && seed.build === '2026-12-16b' && !('v' in seed) && Array.isArray(seed.recent) && seed.recent.length === 2, seed ? `build=${seed.build} recent=${seed.recent.length}` : 'missing');
  await stop();
  activateStaged(root);   // 换文件：入口 + core\
  const h1 = await start(root, 47613);
  check(`A3 新版本（${BUILD}）启动：认出种子并读回（loadedBuild = 16b）`, h1.build === BUILD && h1.persist?.loadedBuild === '2026-12-16b' && h1.persist?.file === path.join(root, 'state', 'relay-proxy-state.json') && h1.recent?.count === 2 && h1.usage?.calls === 2, `loadedBuild=${h1.persist?.loadedBuild} recent=${h1.recent?.count} calls=${h1.usage?.calls}`);
  await call(47613); await delay(1500);
  const f1 = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  check(`A4 下一秒重写成正式的状态文件（build = ${BUILD}，v2）`, f1.v === 2 && f1.build === BUILD && f1.recent.length === 3, `v=${f1.v} build=${f1.build} recent=${f1.recent.length}`);
  const b = await ps51(switchText);
  console.log('--- switch template against the new build:\n' + b.out.split(/\r?\n/).filter(l => /^(SYNC|LIVE_BEFORE|QUIET|SAVE_BEFORE_STOP|SEED|LIVE_AFTER|LOCAL_PAGE|DONE|FILE NOT)/.test(l)).map(l => l.slice(0, 700)).join('\n'));
  const m = /\nSAVE_BEFORE_STOP http=200 (\{[^\r\n]*\})/.exec(b.out);
  check('B1 新版本在跑：save=1 回 JSON（ok、文件、字节数），不走 SEED', b.code === 0 && !!m && JSON.parse(m[1]).ok === true && path.resolve(JSON.parse(m[1]).file) === path.resolve(STATE) && JSON.parse(m[1]).bytes > 500 && !/SEED old build/.test(b.out), m ? m[1].slice(0, 160) : 'no SAVE line');
  check('B2 LIVE_AFTER 那行带 persist、recent、keyPick / sticky（没配 key_pick → session-sticky，保持时长默认 300 秒；session-sticky 时 sticky 是 {}）', new RegExp(`LIVE_AFTER build=${BUILD} .*persist=\\{"file":.*"saves":\\d+.*"loadedBuild":"2026-12-16b".*"dirty":false,"error":""\\} recent="recent":\\{"max":20,"count":3\\} keyPick=session-sticky/300s sticky=\\{\\}`).test(b.out) && /SEED/.test(b.out) === false);
  check('B2b LIVE_AFTER 那行带 night / refreshS / policy（2026-12-17a）：没配叫 opencode 的模型上游 → 不生效（enabled=false、active=false、upstream 是空的）；宽限 300 秒、策略 aggressive；刷新间隔默认 10', new RegExp(`LIVE_AFTER build=${BUILD} .* night="night":\\{"enabled":false,"from":"23:00","to":"08:59","active":false,"model":"deepseek-v4.1-flash","upstream":"","graceSeconds":300,"policy":"aggressive"\\} refreshS=10 policy=aggressive`).test(b.out), (b.out.match(/ night=[^\r\n]*/) || ['no night='])[0].slice(0, 200));
  await stop();

  // 16e：配置热加载成 sticky（保持 300 秒）后再跑一遍切换模板 → LIVE_AFTER 的 keyPick=sticky/300s，sticky 里是 a 组此刻盯住的 key
  const cfgFile = path.join(root, 'relay-proxy.config.json'), cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  await start(root, 47613);                          // 上面 B 段结束时已经停了：先按原配置（random）再起来
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, key_pick: 'sticky', key_hold_seconds: 300 }));
  await delay(3500); const key = await (await adminGet(47613, '/__relay_proxy_health')).json();
  check('D0 热加载后健康检查：keyPool.pick=sticky、holdSeconds=300', key.keyPool?.pick === 'sticky' && key.keyPool?.holdSeconds === 300, `pick=${key.keyPool?.pick} hold=${key.keyPool?.holdSeconds}`);
  await call(47613);
  const d = await ps51(switchText);
  console.log('--- switch template with key_pick=sticky:\n' + d.out.split(/\r?\n/).filter(l => /^(LIVE_AFTER)/.test(l)).map(l => l.slice(0, 400)).join('\n'));
  check(`D1 LIVE_AFTER：keyPick=sticky/300s，sticky={组:{key,since,leftS}}（只有组 a 盯住的那个 key 的标签，不含 key 本身）`, d.code === 0 && new RegExp(`LIVE_AFTER build=${BUILD} .*keyPick=sticky/300s sticky=\\{"a":\\{"key":"#\\d+\\(\\*[0-9A-Za-z]{4}\\)","since":"\\d{4}-\\d\\d-\\d\\dT[^"]+","leftS":\\d+\\}\\}`).test(d.out) && !d.out.includes('main-1234'), (d.out.match(/keyPick=\S+/) || ['?'])[0] + ' ' + (d.out.match(/sticky=\{.*\}/) || ['?'])[0].slice(0, 120));

  // ---- Q（2026-12-22）：切换模板等「在途归零」的两条路。假上游对 model 是 hold-<毫秒> 的请求：立刻回 message_start，拖满那么多毫秒才结束（这段时间它算在途）。
  // 等待开始时在途的那条请求做完之前没有新请求 → 等它做完；等待中又有请求开始 → 第一条这样的请求出现 5 秒后就不等了（线上一直有会话在跑，等不到空闲）。
  const send = model => fetch(`http://127.0.0.1:47613/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer client', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).then(r => r.text()).then(() => 200, () => 0);
  const quietLine = out => (out.match(/QUIET waitedPolls=(\d+) inFlight=(\d+)((?: \([^)\s]*\))?)[^\r\n]*/) || []).slice(1);   // 轮询数、全部上游的在途数、括号里每个上游的数
  const holdA = send('hold-9000'); await delay(500);
  const qa = await ps51(switchText);
  console.log('--- switch template, Q1 (only a request that was already in flight):\n' + qa.out.split(/\r?\n/).filter(l => /^(LIVE_BEFORE|QUIET)/.test(l)).map(l => '    ' + l.slice(0, 260)).join('\n'));
  const [pollsA, numA, perA] = quietLine(qa.out);
  check('Q1 等待开始时只有一条在途的请求（9 秒）、之后没有新请求：等到它做完才往下走（waitedPolls 9 ~ 20，结束时 inFlight=0），没有 switching anyway', qa.code === 0 && pollsA >= 9 && pollsA <= 20 && numA === '0' && perA === ' (new-api:0)' && !/switching anyway|clients still sending/.test(qa.out), `waitedPolls=${pollsA} inFlight=${numA}${perA}`);
  check('Q1b LIVE_BEFORE 的 inFlight 是全部上游加起来那一个，后面括号里是每个上游自己的数（以前取的是 JSON 里第一个，也就是第一个上游的）', /LIVE_BEFORE build=[^\r\n]*? inFlight=1 \([^)\s]*:[^)\s]*\)/.test(qa.out), (qa.out.match(/LIVE_BEFORE[^\r\n]*/) || ['no LIVE_BEFORE line'])[0].slice(0, 90));
  check('Q1c 那条在途的请求做完了（200）', await holdA === 200);
  const arrivals = [1500, 3000].map(ms => new Promise(r => setTimeout(() => send('glm-5.4').then(r), ms)));   // 模板开始后约 1 秒、2.5 秒各来一条新请求
  const holdB = send('hold-12000'); await delay(500);
  const qbT = Date.now(), qb = await ps51(switchText), qbMs = Date.now() - qbT;
  const arrivalStatus = await Promise.all(arrivals);
  console.log('--- switch template, Q2 (new requests keep arriving while waiting):\n' + qb.out.split(/\r?\n/).filter(l => /^(LIVE_BEFORE|QUIET)/.test(l)).map(l => '    ' + l.slice(0, 300)).join('\n'));
  const [pollsB, numB, perB] = quietLine(qb.out);
  check('Q2 等待开始时有一条在途的长请求（12 秒）、等待中又有两条新请求进来：第一条新请求出现 5 秒后就不等了（waitedPolls 6 ~ 18，整份模板不超过 15 秒），写明 clients still sending、没有等到上限；那条长请求还在途', qb.code === 0 && pollsB >= 6 && pollsB <= 18 && qbMs < 15000 && numB === '1' && perB === ' (new-api:1)' && /clients still sending/.test(qb.out) && !/still busy after/.test(qb.out), `waitedPolls=${pollsB} inFlight=${numB}${perB} templateTook=${qbMs}ms`);
  check('Q2b 那两条新请求自己都做完了（200）', arrivalStatus.length === 2 && arrivalStatus.every(s => s === 200), 'status=' + arrivalStatus.join(','));
  await holdB;   // 等 Q2 那条 12 秒的做完，Q3 开始时在途的只有它自己的那一条
  // Q3：上限。等待开始时只有一条比上限还长的在途请求（90 秒）、之后没有新请求 -> 最多等 1 分钟就不等了（按墙上的钟算，不是按轮询次数）
  const holdC = send('hold-90000'); await delay(500);
  const qcT = Date.now(), qc = await ps51(switchText), qcMs = Date.now() - qcT;
  console.log('--- switch template, Q3 (one request already in flight for longer than the cap, no new requests):\n' + qc.out.split(/\r?\n/).filter(l => /^(LIVE_BEFORE|QUIET)/.test(l)).map(l => '    ' + l.slice(0, 300)).join('\n'));
  const [pollsC, numC, perC] = quietLine(qc.out);
  check('Q3 等待开始时只有一条 90 秒的在途请求、没有新请求：最多等 1 分钟就不等了（模板从 QUIET 前到结束 58 ~ 72 秒），写明 still busy after 1 min、没有 clients still sending；那条长请求还在途', qc.code === 0 && qcMs >= 58000 && qcMs < 72000 && numC === '1' && perC === ' (new-api:1)' && /still busy after 1 min/.test(qc.out) && !/clients still sending|after 8 min/.test(qc.out), `waitedPolls=${pollsC} inFlight=${numC}${perC} templateTook=${qcMs}ms`);
  await stop();

  // ---- 彩排模板的几段：PERSIST（存盘 → 强杀 → 重启 → 核对）、FORCE、NIGHT / SETTINGS / NOTE（目录名必须是 rehearsal，模板按命令行找进程）----
  const rh = path.join(root, 'rehearsal'), node = process.execPath;
  const all = fs.readFileSync(path.join(scripts, 'deploy-rehearsal.tpl.ps1'), 'utf8').split(/\r?\n/);
  copyBuild(rh, { from: devDir });
  const rhCfgFile = path.join(rh, 'relay-proxy.config.json');
  fs.writeFileSync(rhCfgFile, JSON.stringify({ upstream: base, port: 6026, max_concurrent: 0, key_pool_file: pool, log_file: path.join(rh, 'test.log'), recent_page_user: 'tester', recent_page_pass_sha256: sha256('tester:s3cret'), persist_file: path.join(rh, 'state.json'),
    night_opencode_enabled: false,                      // 和线上彩排一样：彩排副本先把夜间规则关掉（下面几段要往"New API"发真请求），最后一段再经设置接口打开
    model_upstreams: { opencode: { base_url: base + '/go', models: [flash], token_file: path.join(root, 'go.token') } } }));   // 一个叫 opencode 的模型上游：夜间规则改发的目的地
  fs.writeFileSync(path.join(root, 'go.token'), 'alternate-1234');
  await start(rh, 6026);
  for (let i = 0; i < 3; i++) await call(6026);
  await fetch('http://127.0.0.1:6026/v1/messages', { method: 'POST', headers: { authorization: 'Bearer client', 'content-type': 'application/json', 'user-agent': 'claude-cli/2.1.347 (external, sdk-cli)', 'x-claude-code-session-id': '11111111-2222-3333-4444-555555555555' }, body: JSON.stringify({ model: 'glm-5.4', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).then(r => r.text());   // 第 4 条带会话 ID：会话 tab 里才有行、有下拉框
  await delay(200);
  fs.writeFileSync(path.join(rh, 'page.json'), await (await adminGet(6026, '/__relay_proxy_recent?json=1')).text());   // 模板里更早那一步取的那份
  const i0 = all.findIndex(l => l.startsWith('# PERSIST (2026-12-16d')), i1 = all.findIndex(l => l.includes('"PERSIST recent before='));
  const block = all.slice(i0, i1 + 1);
  const pre = `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$rh = '${rh}'; $node = '${node}'; $u = 'tester'; $pw = 's3cret'\n$o2 = [IO.File]::ReadAllText("$rh\\page.json", [Text.Encoding]::UTF8) | ConvertFrom-Json\n`;
  const c = await ps51(pre + block.join('\n') + '\n');
  console.log('--- rehearsal template PERSIST block:\n' + c.out.split(/\r?\n/).filter(l => /^PERSIST/.test(l)).map(l => l.slice(0, 330)).join('\n'));
  const hline = all.find(l => l.startsWith('"HEALTH build="'));
  const e = await ps51(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$h = (& curl.exe -s --noproxy "*" -m 5 -u "tester:s3cret" http://127.0.0.1:6026/__relay_proxy_health) -join ''\n` + hline + '\n');
  console.log('--- rehearsal template HEALTH line:\n' + e.out.split(/\r?\n/).filter(l => /^HEALTH/.test(l)).map(l => l.slice(0, 500)).join('\n'));
  check(`C0 彩排模板的 HEALTH 行带 keyPick / sticky / night / refreshS（这个彩排实例没配 key_pick → session-sticky/300s；session-sticky 时 sticky 是 {}；夜间规则在彩排副本里是关着的；night 带宽限 300 秒、策略 aggressive）`, e.code === 0 && new RegExp(`^HEALTH build=${BUILD} .*keyPick=session-sticky/300s sticky=\\{\\} night="night":\\{"enabled":false,"from":"23:00","to":"08:59","active":false,"model":"${flash.replace(/\./g, '\\.')}","upstream":"opencode","graceSeconds":300,"policy":"aggressive"\\} refreshS=10`).test(e.out), (e.out.split(/\r?\n/).find(l => l.startsWith('HEALTH')) || 'no HEALTH line').slice(0, 260));
  // 彩排模板里 FORCE 那几行（2026-12-16f）：强制模型的接口只拿"不是 JSON"（415）和"没有这个会话"（404）去碰，会话 tab 里有下拉框和可选项
  const k0 = all.findIndex(l => l.startsWith('# FORCE (2026-12-16f')), k1 = all.findIndex(l => l.startsWith('"FORCE plain='));
  const g = await ps51(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$rh = '${rh}'; $u = 'tester'; $pw = 's3cret'\n` + all.slice(k0, k1 + 1).join('\n') + '\n');
  console.log('--- rehearsal template FORCE block:\n' + g.out.split(/\r?\n/).filter(l => /^FORCE/.test(l)).map(l => l.slice(0, 200)).join('\n'));
  check('E1 彩排模板的 FORCE 行：不是 JSON 的请求体 → 415，没有这个会话 → 404（"ok":false），会话 tab 有 1 个下拉框、可选项不止一个', g.code === 0 && /FORCE plain=415 unknown=\{"ok":false[^\r\n]*\}\|404 selects=1 options=(\d+)/.test(g.out) && Number(/options=(\d+)/.exec(g.out)[1]) > 1, (g.out.split(/\r?\n/).find(l => l.startsWith('FORCE')) || 'no FORCE line').slice(0, 160));
  check('C1 存盘：ok、文件在、不留 .tmp', c.code === 0 && /PERSIST save=\{"ok":true,.*\} file=\d+ bytes tmpLeft=False/.test(c.out));
  check(`C2 强杀后重启：健康检查里的 persist 读回了这一次存的那份（build = ${BUILD}）`, new RegExp(`PERSIST after_restart build=${BUILD} persist=\\{"file":.*"loadedAt":"\\d{4}-`).test(c.out));
  check('C3 前后记录和调用数一致', /PERSIST recent before=4 after=4 usage\.total before=4 after=4 sameRecords=True/.test(c.out) && /jsonPersist=\{"file":.*"dirty":false,"error":""\}/.test(c.out));
  // 彩排模板里 NIGHT / SETTINGS / NOTE 那一段（2026-12-16h）：接着用 PERSIST 那一段重启以后的实例（线上也是这样：那一段跑完才停）。
  // 模板里的 $tok 在线上是 keys.json 的第一把 key（只放进请求头、不打印）；这里给假 key。$c 是彩排副本的配置（模板只拿它的口令哈希去查有没有漏出来）
  const i2 = all.findIndex(l => l.startsWith('# NIGHT / SETTINGS / NOTE (2026-12-16h')), i3 = all.findIndex(l => l.startsWith('"NOTE unknown='));
  if (i2 < 0 || i3 < i2) throw Error('rehearsal template: NIGHT / SETTINGS / NOTE block not found');
  const killLine = all.findIndex((l, i) => i > i3 && l.startsWith('Get-CimInstance Win32_Process')), rmLine = all.findIndex(l => l.startsWith('Remove-Item $rh'));
  check('F0 模板的顺序对：NIGHT / SETTINGS / NOTE 那一段跑的时候彩排实例还开着（PERSIST 那一段之后不再先停一次），这一段跑完才停进程、再删目录', !all.slice(i1 + 1, i2).some(l => l.startsWith('Get-CimInstance')) && killLine === i3 + 1 && rmLine === i3 + 3, `kill=${killLine} (NOTE=${i3}) rm=${rmLine}`);
  const cfgText0 = fs.readFileSync(rhCfgFile, 'utf8');
  const reqLine = all.find(l => l.startsWith('[IO.File]::WriteAllText("$rh\\req.json"'));   // 模板里更早那一步写的请求体文件（NIGHT 那一行要用；这里只跑后面几段，所以替它先写上）
  if (!reqLine) throw Error('rehearsal template: req.json line not found');
  const f = await ps51(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$rh = '${rh}'; $tok = 'main-1234'; $u = 'tester'; $pw = 's3cret'\n` + reqLine + '\n$c = Get-Content "$rh\\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json\n' + all.slice(i2, i3 + 1).join('\n') + '\n');
  const fl = f.out.split(/\r?\n/).filter(l => /^(SETTINGS|NIGHT|NOTE)/.test(l)).map(l => l.replace(/\{"ok":true,"changed":.*\}\|200/, '{"ok":true,"changed":…,"settings":{…}}|200'));
  console.log('--- rehearsal template NIGHT / SETTINGS / NOTE block:\n' + fl.map(l => l.slice(0, 620)).join('\n'));
  check('F1 设置接口的只读一份（彩排实例上夜间规则关着）：十二个字段都在；值和配置对得上；没有 key 明文、没有口令的哈希、没有 key 池文件的路径', f.code === 0 && new RegExp(`SETTINGS fields=refreshS,night,session,pool,groups,groupsHtml,routing,restartNeeded,file,cli,policy,config refreshS=10 night=\\{"enabled":false,"from":"23:00","to":"08:59","active":false,"model":"${flash.replace(/\./g, '\\.')}","upstream":"opencode","graceSeconds":300,"policy":"aggressive"\\} session=\\{"routing":false,"force":true,"idleMinutes":10\\} pool=\\{"pick":"session-sticky","holdSeconds":300\\} groups=a:/1 routingKeys=model_upstreams restartNeeded=False cli=0 groupsHtmlRows=1 keyLeak=False hashLeak=False poolPathLeak=False`).test(f.out), (fl.find(l => l.startsWith('SETTINGS ')) || 'no SETTINGS line').slice(0, 300));
  check('F2 一定通不过校验的保存（刷新间隔 2 秒）→ 400 + 说明；彩排副本的配置文件一个字节没动', /SETTINGS_BAD \{"ok":false,"error":"[^"]*"\}\|400 fileUnchanged=True/.test(f.out), (fl.find(l => l.startsWith('SETTINGS_BAD')) || 'no SETTINGS_BAD line').slice(0, 200));
  check('F3 合法的保存（刷新间隔 12 秒 + 夜间规则打开、时段是"现在前后各 10 分钟"）→ 200、changed 是这四项；彩排副本的配置文件被改写、不留 .tmp；健康检查里 refreshS=12、night.enabled=true、active=true；页面标题 / 设置按钮 / 对话框都在、没有「旧数据」', new RegExp(`SETTINGS_OK \\{"ok":true,"changed":\\["recent_refresh_s","night_opencode_enabled","night_opencode_from","night_opencode_to"\\],"restart":\\[\\],"settings":\\{.*\\}\\}\\|200 fileChanged=True tmpLeft=False health="night":\\{"enabled":true,"from":"\\d\\d:\\d\\d","to":"\\d\\d:\\d\\d","active":true,"model":"${flash.replace(/\./g, '\\.')}","upstream":"opencode","graceSeconds":300,"policy":"aggressive"\\} refreshS=12 title=True gear=True dialog=True oldLabel=False`).test(f.out), (fl.find(l => l.startsWith('SETTINGS_OK')) || 'no SETTINGS_OK line').slice(0, 330));
  check('F4 夜间规则打开以后：本来要发 New API 的 glm-5.4 请求改发了 opencode 的 deepseek-v4.1-flash（200）；不在许可名单里的凭证 → 503；GET /v1/models（不是 Anthropic 格式）→ 503', /NIGHT glm status=200 upstream=opencode model=deepseek-v4\.1-flash key=#\d\(\*[0-9A-Za-z]{4}\)/.test(f.out) && /NIGHT stranger=503 models=503/.test(f.out), (fl.filter(l => l.startsWith('NIGHT')).join(' | ') || 'no NIGHT lines').slice(0, 200));
  check('F5 备注：给一个不存在的会话写 → 404（"ok":false）', /NOTE unknown=\{"ok":false,"error":"[^"]*"\}\|404/.test(f.out), (fl.find(l => l.startsWith('NOTE ')) || 'no NOTE line').slice(0, 160));
  const cfgText1 = fs.existsSync(rhCfgFile) ? fs.readFileSync(rhCfgFile, 'utf8') : '', cfg1 = (() => { try { return JSON.parse(cfgText1); } catch { return null; } })();
  const hm = t => String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  check('F6 彩排副本的配置文件：保存以后是两个空格缩进、结尾一个换行的 JSON（和手工维护的一样），原有的一项没少（端口、key 池、落盘、口令、模型上游都在），多了刷新间隔和夜间的三项', !!cfg1 && cfgText1 === JSON.stringify(cfg1, null, 2) + '\n' && Object.keys(JSON.parse(cfgText0)).every(k => k in cfg1) && cfg1.port === 6026 && cfg1.recent_page_user === 'tester' && !!cfg1.model_upstreams?.opencode?.token_file && cfg1.recent_refresh_s === 12 && cfg1.night_opencode_enabled === true && /^\d\d:\d\d$/.test(cfg1.night_opencode_from) && /^\d\d:\d\d$/.test(cfg1.night_opencode_to) && cfg1.night_opencode_from !== undefined && (cfg1.night_opencode_from === hm(new Date(Date.now() - 10 * 60e3)) || cfg1.night_opencode_from === hm(new Date(Date.now() - 11 * 60e3))) && (cfg1.night_opencode_to === hm(new Date(Date.now() + 10 * 60e3)) || cfg1.night_opencode_to === hm(new Date(Date.now() + 9 * 60e3))) && !fs.readdirSync(rh).some(x => /\.tmp$/.test(x)), cfg1 ? `keys=${Object.keys(cfg1).length} refreshS=${cfg1.recent_refresh_s} night=${cfg1.night_opencode_enabled} ${cfg1.night_opencode_from}-${cfg1.night_opencode_to}` : 'config unreadable: ' + cfgText1.slice(0, 80));
  const hn2 = await (await adminGet(6026, '/__relay_proxy_health')).json();
  check('F7 这一刻彩排实例里真的是：刷新间隔 12、夜间规则开着且在时段内（模型 deepseek-v4.1-flash、上游 opencode、宽限 300 秒、策略 aggressive）', hn2.refreshS === 12 && hn2.night?.enabled === true && hn2.night?.active === true && hn2.night?.model === flash && hn2.night?.upstream === 'opencode' && hn2.night?.graceSeconds === 300 && hn2.night?.policy === 'aggressive' && hn2.policy === 'aggressive', `refreshS=${hn2.refreshS} night=${JSON.stringify(hn2.night)}`);
  // ---- 夜里跑彩排的样子（2026-12-16h）。彩排模板前面有一段按线上配置算"此刻夜间规则生不生效"（$nightNow）：白天把彩排副本的规则关掉（上面那些段才能往 New API 发真请求），
  // 夜里不关 —— 和切换以后的线上一样，连 key 探测都不发 New API。用户的要求是"这个时间段不允许调用 new-api"，所以这一段单独查：
  // N1 = 那几行的算法（假的 Get-Date + 几份配置，PS 5.1 里实跑）；N2 = 副本一开始就开着规则时重启：没有探测发到上游、清单是空的；N3 = 最后那一段在夜里照样成立
  const q0 = all.findIndex(l => l.startsWith('$nOn = ')), q1 = all.findIndex(l => l.startsWith('if (-not $nightNow) { $c | Add-Member -NotePropertyName night_opencode_enabled'));
  if (q0 < 0 || q1 < q0) throw Error('rehearsal template: the $nightNow lines were not found');
  const qlines = all.slice(q0, q1 + 1).filter(l => !/^\s*#/.test(l)).join('\n');
  const nightCases = [['{}', '23:00', 1], ['{}', '22:59', 0], ['{}', '08:59', 1], ['{}', '09:00', 0], ['{}', '00:30', 1], ['{}', '12:00', 0], ['{}', '23:59', 1], ['{}', '00:00', 1],
    ['{"night_opencode_enabled":false}', '23:30', 0], ['{"night_opencode_enabled":true,"night_opencode_from":"08:00","night_opencode_to":"09:00"}', '08:30', 1], ['{"night_opencode_enabled":true,"night_opencode_from":"08:00","night_opencode_to":"09:00"}', '09:01', 0],
    ['{"night_opencode_from":"06:00","night_opencode_to":"06:00"}', '15:00', 1], ['{"night_opencode_from":"22:30","night_opencode_to":"05:59"}', '05:59', 1], ['{"night_opencode_from":"22:30","night_opencode_to":"05:59"}', '06:00', 0], ['{"night_opencode_from":"22:30","night_opencode_to":"05:59"}', '22:30', 1]];
  const q = await ps51(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\nfunction Get-Date { [datetime]$global:fakeNow }\n$global:cases = @(${nightCases.map(([c, t]) => `@('${c}','2026-12-16T${t}:00')`).join(',')})\nforeach ($k in $global:cases) { $global:fakeNow = $k[1]; $c = $k[0] | ConvertFrom-Json\n` + qlines + `\n"$($k[1].Substring(11, 5))|$nightNow|$(if ($c.PSObject.Properties['night_opencode_enabled'] -and $c.night_opencode_enabled -eq $false) { 'pinned' } else { 'kept' })" }\n\n`);   // 末尾要空一行：经 stdin（-Command -）喂进去的多行块，收尾的 } 后面没有空行就不执行、也不报错
  const qGot = q.out.split(/\r?\n/).filter(l => /^\d\d:\d\d\|(True|False)\|(pinned|kept)/.test(l)).map(l => l.trim());   // 生效 → kept（副本不关它：没写的还是没写、写着 true 的还是 true）；不生效 → pinned（副本关掉）
  const qOk = q.code === 0 && qGot.length === nightCases.length && nightCases.every(([c, t, want], i) => qGot[i] === `${t}|${want ? 'True' : 'False'}|${want ? 'kept' : 'pinned'}`);
  check('N1 彩排模板里"此刻夜间规则生不生效"那几行：按线上配置的开关和时段算（没写 = 开、23:00-08:59；含结尾那一分钟；from > to 跨零点；两头相同 = 全天；配置里关着 = 不生效）。生效时彩排副本不关它，不生效时关掉', qOk, qOk ? `${nightCases.length} 个时刻都对` : `got ${qGot.join('  ')} | code=${q.code} ${q.out.split(/\r?\n/).filter(l => /error|Exception/i.test(l)).slice(0, 2).join(' ').slice(0, 200)}`);
  const probes0 = probes;
  await stop();
  fs.writeFileSync(rhCfgFile, JSON.stringify({ ...JSON.parse(cfgText0), night_opencode_enabled: true, night_opencode_from: hm(new Date(Date.now() - 20 * 60e3)), night_opencode_to: hm(new Date(Date.now() + 20 * 60e3)) }));   // 像夜里的彩排副本：规则开着（时段覆盖此刻，和模板末尾那段要存的"前后各 10 分钟"不是同一组字样）
  const hn0 = await start(rh, 6026);
  await delay(2500);
  const pj = await (await adminGet(6026, '/__relay_proxy_recent?json=1')).json();
  const keyList = pj.groups.flatMap(g => g.keys || []).filter(k => k.upstream !== 'opencode');   // 只看发往主站的那一站的 key（OpenCode 那一站同组同 key 另列一条，它的模型清单是配置里写的、不是探测来的）
  check('N2 规则开着（在时段内）重启：没有任何 key 探测发到上游（白天那几次启动是有的，计数器数得到）、健康检查 night.active=true、页面里每个 key 的模型清单是空的', hn0.night?.enabled === true && hn0.night?.active === true && probes - probes0 === 0 && probes0 >= 2 && keyList.length === 1 && keyList.every(k => !(k.models || []).length && !k.infoAt), `probes before=${probes0} after restart=${probes} active=${hn0.night?.active} keys=${keyList.length} models=${keyList.map(k => (k.models || []).length).join(',')} infoAt=${keyList.map(k => !!k.infoAt).join(',')}`);
  const f2 = await ps51(`[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$rh = '${rh}'; $tok = 'main-1234'; $u = 'tester'; $pw = 's3cret'\n` + reqLine + '\n$c = Get-Content "$rh\\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json\n' + all.slice(i2, i3 + 1).join('\n') + '\n');
  const f2l = f2.out.split(/\r?\n/).filter(l => /^(SETTINGS|NIGHT|NOTE)/.test(l)).map(l => l.replace(/\{"ok":true,"changed":.*\}\|200/, '{"ok":true,"changed":…,"settings":{…}}|200'));
  console.log('--- rehearsal template NIGHT / SETTINGS / NOTE block, the night path (rule ON from the start):\n' + f2l.map(l => l.slice(0, 620)).join('\n'));
  check('N3 夜里跑彩排时这最后一段照样成立：只读一份里 night.enabled=true、active=true；通不过的保存 → 400、文件没动；合法的保存 → 200、changed 是刷新间隔和时段两头（开关本来就是开的，不在里面）；glm 请求改发 opencode、陌生凭证 503、/v1/models 503；备注 404', f2.code === 0 && /SETTINGS fields=[^\r\n]*night=\{"enabled":true,"from":"\d\d:\d\d","to":"\d\d:\d\d","active":true/.test(f2.out) && /SETTINGS_BAD \{"ok":false,"error":"[^"]*"\}\|400 fileUnchanged=True/.test(f2.out) && new RegExp(`SETTINGS_OK \\{"ok":true,"changed":\\["recent_refresh_s","night_opencode_from","night_opencode_to"\\],"restart":\\[\\],"settings":\\{.*\\}\\}\\|200 fileChanged=True tmpLeft=False health="night":\\{"enabled":true,"from":"\\d\\d:\\d\\d","to":"\\d\\d:\\d\\d","active":true,.*\\} refreshS=12 title=True gear=True dialog=True oldLabel=False`).test(f2.out) && /NIGHT glm status=200 upstream=opencode model=deepseek-v4\.1-flash key=#\d\(\*[0-9A-Za-z]{4}\)/.test(f2.out) && /NIGHT stranger=503 models=503/.test(f2.out) && /NOTE unknown=\{"ok":false,"error":"[^"]*"\}\|404/.test(f2.out), f2l.filter(l => l.startsWith('SETTINGS_OK')).join(' ').slice(0, 330));
  check('N4 那一段跑完以后探测还是 0 次（时段内每 5 分钟的补探也直接返回）', probes - probes0 === 0, `probes=${probes} before=${probes0}`);
  await killByName('rehearsal\\\\relay-retry-proxy\\.mjs');
} catch (e) { fail++; console.log('FAIL  exception: ' + (e && e.stack || e)); }
finally { await stop(); mock.close(); mock.closeAllConnections(); try { await killByName('relay-tplcheck'); } catch { /* ignore */ } }
console.log(`PASS=${pass} FAIL=${fail}`);
if (!fail) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 留着也无妨 */ } } else console.log('kept: ' + root);
process.exit(fail ? 1 : 0);
