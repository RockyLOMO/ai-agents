// guardtest.mjs — 本机沙箱试跑 gen_switch.mjs 生成的切换脚本（含 Stop / 换文件 / Start，和线上同一种跑法：powershell.exe 5.1 -File）。
// 全是假的：上游是本文件的假上游，key / 口令都是假的；沙箱里的 Install-RelayProxyTask.ps1 是替身，只管本沙箱目录那一个 node 进程（按入口文件的完整路径匹配命令行）。
// 五种情形：0 备份缺失 -> 停之前中止（线上进程不动）；1 正常切到新 build；2 新 build 起不来 -> 同一份脚本里自动回滚到旧 build；
//          3 起来的还是旧 build -> 自动回滚；4 切换成功以后用手动回滚脚本回到旧 build（先不带 -Confirm，再真的回滚）。
//          5 切换前等「在途归零」（2026-12-22）：5A 只剩已经在途的请求 -> 等它做完；5B 等的过程中又有新请求进来 -> 第一条新请求出现 5 秒后就不等了（各占一个沙箱）。
// 2026-12-18 发布 17f 之前写的，第一次跑就抓到回滚里的一个 PowerShell 坑（逗号比 + 先算，@('a', 'b' + $tag) 不是一对）。
// 用法（Bash 工具，带 NO_PROXY=127.0.0.1,localhost）：
//   node guardtest.mjs <scripts 目录> <开发母本目录> <旧 build 单文件快照> <输出根目录> [只跑的情形号] [手动回滚脚本的路径]
//   手动回滚脚本不给就用 builds\deploy-2026-12-17f\rollback-to-16h.ps1（情形 4 用；里面写死的线上路径会被换成沙箱路径）。
// 例（2026-12-18 发布 17f 时实际用的）：
//   node guardtest.mjs <仓库>/.ai-agents/relay-hub/scripts <仓库>/relay-hub <仓库>/.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-16h.mjs T:/TEMP/ai/<日期>/guardtest
//   （旧 build 换成当时线上那一版的单文件快照；情形 2 / 3 / 4 各要 30 ~ 45 秒，五种的全部跑完约 3 分钟）
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { genSwitch } from './gen_switch.mjs';

const [scriptsDir, devDir, oldFile, outRoot, only, rbArg] = process.argv.slice(2);
if (!scriptsDir || !devDir || !oldFile || !outRoot) throw new Error('usage: node guardtest.mjs <scripts dir> <dev dir> <old snapshot> <out root> [case] [rollback script]');
const rbScript = rbArg ? path.resolve(rbArg) : path.join(path.resolve(scriptsDir), '..', 'builds', 'deploy-2026-12-17f', 'rollback-to-16h.ps1');
const here = path.dirname(fileURLToPath(import.meta.url));
const lib = await import(pathToFileURL(path.join(path.resolve(scriptsDir), 'lib', 'relay-build.mjs')).href);
const read = f => fs.readFileSync(f, 'utf8');
const template = read(path.join(scriptsDir, 'deploy-switch.tpl.ps1')), pre = read(path.join(here, 'switch-pre.tpl.ps1')), guard = read(path.join(here, 'switch-guard.tpl.ps1'));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex'), sha16 = f => sha256(fs.readFileSync(f)).slice(0, 16).toUpperCase();
const WANT = lib.buildOf(devDir), OLD = '2026-12-16h', WANT_CORE = lib.buildFiles(devDir).filter(f => f.startsWith('core/')).length;
const OLD_HASH = sha16(oldFile), NEW_HASH = sha16(path.join(devDir, lib.ENTRY));
if (!/^[0-9A-F]{16}$/.test(OLD_HASH)) throw new Error('bad old hash');

const FAKE_INSTALL = `param([Parameter(Mandatory = $false)][ValidateSet("Add", "Query", "Start", "Stop", "Restart", "Delete")][string]$Action = "Add")
# SANDBOX STAND-IN (switch-guard test only). Manages the node process of THIS sandbox directory only: matched by the full path of its entry file in the command line.
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSCommandPath
$Entry = Join-Path $Root "relay-retry-proxy.mjs"
function Get-SandboxProcs { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Entry) } }
function Stop-Sandbox { Get-SandboxProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300; Get-SandboxProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
switch ($Action) {
  "Stop" { Stop-Sandbox; Write-Host "stopped: sandbox proxy" }
  "Start" { Start-Process -FilePath $env:RELAY_TEST_NODE -ArgumentList ('"{0}"' -f $Entry) -WorkingDirectory $Root -WindowStyle Hidden; Start-Sleep -Seconds 3; Write-Host "started: sandbox proxy" }
  default { Write-Host "sandbox stand-in: only Start / Stop" }
}
`;

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  (' + detail + ')' : ''}`); };

fs.mkdirSync(outRoot, { recursive: true });
for (const k of Object.keys(process.env)) if (/proxy/i.test(k)) delete process.env[k];
const mock = http.createServer(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  let body = ''; for await (const c of req) body += c;   // drain（顺带留下请求体：情形 5 按 model 里的 hold-<毫秒> 决定这条 SSE 拖多久）
  const hold = /"model"\s*:\s*"hold-(\d+)"/.exec(body), wait = hold ? Math.min(60000, Number(hold[1])) : 120;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
  setTimeout(() => { res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 40 } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`); res.end(); }, wait);   // hold-N：先回 message_start，拖满 N 毫秒才结束（这段时间它算在途）
}).listen(0, '127.0.0.1');
await new Promise(r => mock.on('listening', r));
const mockBase = 'http://127.0.0.1:' + mock.address().port;
const PORT = 47614;
await new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(PORT, '127.0.0.1', () => s.close(res)); });
const AUTH = 'Basic ' + Buffer.from('tester:s3cret').toString('base64');
const ps = args => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { encoding: 'utf8', windowsHide: true, timeout: 240000, env: { ...process.env, RELAY_TEST_NODE: process.execPath } });
const health = async (auth = true) => { try { const r = await fetch(`http://127.0.0.1:${PORT}/__relay_proxy_health`, { headers: auth ? { authorization: AUTH } : {}, signal: AbortSignal.timeout(3000) }); const t = await r.text(); try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, json: null, text: t }; } } catch (e) { return { status: 0, json: null, text: String(e) }; } };
async function waitBuild(build, tries = 100) { for (let i = 0; i < tries; i++) { const h = await health(true); if (h.json && h.json.build === build) return h.json; await delay(150); } return null; }
// 代理刚重启过的时候，连接池里那条 keep-alive 连接已经死了：POST 在它上面会 ECONNRESET（GET undici 会自己换连接重试）。这是测试程序自己的连接，
// 不是被测对象的问题，所以网络错误等 300 ms 再试一次。
async function call(model) { let r, err; for (let i = 0; i < 2 && !r; i++) { try { r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer client', 'x-api-key': 'client', 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'x-claude-code-session-id': 'sandbox-session-0001' }, body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }); } catch (e) { err = e; await delay(300); } } if (!r) { console.log('CALL ERROR ' + model + ': ' + err + (err.cause ? ' cause=' + (err.cause.code || err.cause.message) : '')); return 0; } await r.text(); await delay(60); return r.status; }

function mkSandbox(name) {
  const root = fs.mkdtempSync(path.join(outRoot, name + '-')), d = path.join(root, 'relay'), kd = path.join(root, 'keys'), bk = path.join(root, 'backup');
  for (const x of [d, kd, bk]) fs.mkdirSync(x);
  fs.copyFileSync(oldFile, path.join(d, 'relay-retry-proxy.mjs'));
  fs.writeFileSync(path.join(d, 'Install-RelayProxyTask.ps1'), FAKE_INSTALL.replace(/\n/g, '\r\n'));
  fs.writeFileSync(path.join(kd, 'recent-page-password.txt'), 'sandbox recent page password (fake)\nline 2\nline 3\n# s3cret\n');
  fs.writeFileSync(path.join(kd, 'keys.json'), JSON.stringify({ keys: [{ key: 'main-1234', group: 'a' }, { key: 'alt-5678', group: 'b' }], allow: ['client'], group_weights: { a: 70, b: 30 }, group_notes: {} }));
  fs.writeFileSync(path.join(root, 'go.token'), 'alternate-1234');
  const fwd = p => p.replace(/\\/g, '/');
  fs.writeFileSync(path.join(d, 'relay-proxy.config.json'), JSON.stringify({ upstream: mockBase, port: PORT, host: '127.0.0.1', max_concurrent: 0, retry_waits_ms: [], log_file: fwd(path.join(root, 'proxy.log')),
    fallbacks: { 'minimax-m4': ['glm-5.4', 'kimi-k3'], 'kimi-k3': ['glm-5.4'], 'MiniMax-M3.1-Flash': 'glm-5.3-flash' }, fallback_error_pattern: '2056|Token Plan|使用上限|公平使用', fallback_cooldown_ms: 300000, fallback_probe_ms: 30000,
    recent_page_count: 30, recent_page_user: 'tester', recent_page_pass_sha256: sha256('tester:s3cret'), key_pool_file: fwd(path.join(kd, 'keys.json')), key_probes_per_level: 6, key_probe_budget_ms: 8000, key_pick: 'sticky', key_hold_seconds: 300,
    model_upstreams: { opencode: { base_url: mockBase + '/go', models: ['deepseek-v4.1-flash'], token_file: fwd(path.join(root, 'go.token')) } }, claude_session_routing: true, claude_session_idle_minutes: 15, persist_file: fwd(path.join(d, 'state', 'relay-proxy-state.json')), persist_interval_s: 1800 }));
  const install = path.join(d, 'Install-RelayProxyTask.ps1'), sw = path.join(root, 'switch.ps1');
  return { root, d, kd, bk, install, sw, state: fwd(path.join(d, 'state', 'relay-proxy-state.json')), cfg: path.join(d, 'relay-proxy.config.json') };
}
function stage(sbx, mode) {   // mode: 'new' = 暂存新 build（入口 + core.new + manifest）；'broken' = 同上但 core 里一个模块加载即抛错（清单同步改，CheckStage 照样通过）；'legacy-old' = 只暂存旧单文件
  const d = sbx.d;
  if (mode === 'legacy-old') { fs.copyFileSync(oldFile, path.join(d, 'relay-retry-proxy.mjs.new')); return sha16(oldFile); }
  for (const rel of lib.buildFiles(devDir)) { const dst = rel === lib.ENTRY ? path.join(d, lib.ENTRY + '.new') : path.join(d, rel.replace(/^core\//, 'core.new/')); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(devDir, rel), dst); }
  const mf = lib.manifestDoc(devDir);
  if (mode === 'broken') { const f = path.join(d, 'core.new', 'transport.mjs'); fs.appendFileSync(f, '\nthrow new Error(\'sandbox: simulated startup failure\');\n'); const e = mf.files.find(x => x.file === 'core/transport.mjs'), b = fs.readFileSync(f); e.bytes = b.length; e.sha256 = sha256(b).toUpperCase(); }
  fs.writeFileSync(path.join(d, 'manifest.new.json'), JSON.stringify(mf));
  return sha16(path.join(d, 'relay-retry-proxy.mjs.new'));
}
const exists = f => fs.existsSync(f), fileSha = f => exists(f) ? sha16(f) : 'MISSING';
const liveProcs = () => { const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'sbtest\\\\c\\d-[\\w-]+\\\\relay\\\\relay-retry-proxy\\.mjs' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' }); return out.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s)); };

const made = [];
const endCase = s => { if (!s.stopped) { ps(['-File', s.install, '-Action', 'Stop']); s.stopped = true; } };
async function startLive(sbx) {
  const a = ps(['-File', sbx.install, '-Action', 'Start']);
  const h = await waitBuild(OLD);
  check('老 build（16h）经替身安装脚本起在沙箱端口上', a.status === 0 && !!h, `status=${a.status} build=${h ? h.build : 'none'} ${(a.stderr || '').slice(0, 120)}`);
  return h;
}
function genScript(sbx, sh) {
  const text = genSwitch({ template, pre, guard, sh, bk: sbx.bk, wantBuild: WANT, oldBuild: OLD, oldHash: OLD_HASH, d: sbx.d, kd: sbx.kd, port: String(PORT) });
  fs.writeFileSync(sbx.sw, text, 'utf8');
  const parse = ps(['-NoProfile', '-Command', `$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${sbx.sw.replace(/'/g, "''")}', [ref]$t, [ref]$e); "parseErrors=$(@($e).Count)"`]);
  check('生成的脚本能被 PowerShell 解析（0 个语法错误）', /parseErrors=0/.test(parse.stdout), parse.stdout.trim());
}
function reportRun(r) {
  const out = r.stdout + r.stderr;
  const pick = re => (out.match(re) || [''])[0];
  console.log(out.split(/\r?\n/).filter(l => /^(SYNC|LIVE_BEFORE|QUIET|SAVE_BEFORE_STOP|SEED|STATE_BACKUP|PRECHECK|STOP:|MOVED|START:|switch took|LIVE_AFTER|LOCAL_PAGE|GUARD|RB-|ROLLBACK|SWITCH_END)/.test(l)).map(l => '    ' + l.slice(0, 260)).join('\n'));
  if (!/SWITCH_END/.test(out)) console.log(out.split(/\r?\n/).slice(-12).map(l => '    ! ' + l.slice(0, 220)).join('\n'));   // 没有结束标记：把最后几行原样打出来（多半是报错）
  return { out, code: r.status, pick };
}
function genAndRun(sbx, sh) { genScript(sbx, sh); return reportRun(ps(['-File', sbx.sw])); }
// 情形 5B 要在脚本运行的中途从外面发请求：非阻塞地起 powershell.exe（跑法同 ps：5.1、-File），收齐输出再 resolve
const psAsync = args => new Promise((resolve, reject) => {
  const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, env: { ...process.env, RELAY_TEST_NODE: process.execPath } });
  let stdout = '', stderr = ''; c.stdout.setEncoding('utf8'); c.stderr.setEncoding('utf8');
  c.stdout.on('data', d => { stdout += d; }); c.stderr.on('data', d => { stderr += d; });
  c.on('error', reject); c.on('close', status => resolve({ status, stdout, stderr }));
});

try {
  if (!only || only === '0') {
    console.log('=== 情形 0：备份缺失 -> 停之前中止（线上进程不动）');
    const s = mkSandbox('c0'); made.push(s);
    const h0 = await startLive(s);
    fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs'));   // 故意不放配置的备份
    const r = genAndRun(s, stage(s, 'new'));
    check('0a 预检指出配置备份缺失并以 SWITCH_END aborted 结束', /PRECHECK liveBuild=2026-12-16h liveHash=3098FC571539B415 problems=backup missing: relay-proxy\.config\.json/.test(r.out) && /SWITCH_END aborted/.test(r.out), r.pick(/PRECHECK[^\r\n]*/));
    check('0b 没有 Stop / 换文件 / Start', !/STOP:|MOVED|START:/.test(r.out) && r.code === 0);
    const h1 = await waitBuild(OLD);
    check('0c 老 build 还在跑（同一个进程）、暂存文件原样留着', !!h0 && !!h1 && h0.pid === h1.pid && exists(path.join(s.d, 'relay-retry-proxy.mjs.new')) && exists(path.join(s.d, 'core.new')) && fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === OLD_HASH, `pid ${h0 && h0.pid} -> ${h1 && h1.pid}`);
    endCase(made[made.length - 1]);
  }

  if (!only || only === '1') {
    console.log('=== 情形 1：正常切到新 build');
    const s = mkSandbox('c1'); made.push(s);
    await startLive(s);
    const st = [await call('glm-5.4'), await call('glm-5.4'), await call('minimax-m4')];
    const cfg0 = fs.readFileSync(s.cfg), st0 = fs.readFileSync(path.join(s.d, 'relay-proxy.config.json'), 'utf8');
    fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs')); fs.copyFileSync(s.cfg, path.join(s.bk, 'relay-proxy.config.json'));
    const sh = stage(s, 'new');
    const r = genAndRun(s, sh);
    check('1a SYNC / LIVE_BEFORE / PRECHECK / STATE_BACKUP / SAVE 都在', new RegExp(`SYNC script=${sh} ok=True build=${WANT} core=${WANT_CORE} staged_config_new=False`).test(r.out) && /LIVE_BEFORE build=2026-12-16h/.test(r.out) && /PRECHECK .*problems=none/.test(r.out) && /STATE_BACKUP .*bytes=\d+/.test(r.out) && /SAVE_BEFORE_STOP http=200 \{/.test(r.out), r.pick(/SYNC[^\r\n]*/) + ' | ' + r.pick(/SAVE_BEFORE_STOP[^\r\n]{0,120}/));
    check('1b MOVED：线上入口 = 暂存哈希、core 已就位', new RegExp(`MOVED staging script left: False coreLeft: False  live hash=${sh} liveCore=True`).test(r.out), r.pick(/MOVED[^\r\n]*/));
    check('1c LIVE_AFTER / GUARD / 结束标记', new RegExp(`LIVE_AFTER build=${WANT} `).test(r.out) && /LOCAL_PAGE 200 /.test(r.out) && new RegExp(`GUARD polls=0 build=${WANT} .*problems=none`).test(r.out) && new RegExp(`GUARD ok: ${WANT} is up`).test(r.out) && /SWITCH_END ok/.test(r.out) && !/RB-|ROLLBACK/.test(r.out), r.pick(/GUARD polls[^\r\n]{0,200}/));
    const h = await waitBuild(WANT), noauth = await health(false);
    check('1d 新 build 带口令能读健康检查、不带口令 401；旧状态读回（loadedBuild=16h、recent.count=3）', !!h && noauth.status === 401 && h.persist && h.persist.loadedBuild === OLD && h.recent && h.recent.count === 3 && !(h.inFlight < 0) && !(h.queued < 0), h ? `loadedBuild=${h.persist && h.persist.loadedBuild} recent=${h.recent && h.recent.count} noauth=${noauth.status}` : 'no health');
    check(`1e 目录：入口 = 新 build、core ${WANT_CORE} 个、manifest 在、.old = 旧 build、暂存文件没有剩下`, fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === NEW_HASH && fs.readdirSync(path.join(s.d, 'core')).filter(f => f.endsWith('.mjs')).length === WANT_CORE && exists(path.join(s.d, 'manifest.json')) && fileSha(path.join(s.d, 'relay-retry-proxy.mjs.old')) === OLD_HASH && !exists(path.join(s.d, 'relay-retry-proxy.mjs.new')) && !exists(path.join(s.d, 'core.new')) && !exists(path.join(s.d, 'manifest.new.json')));
    const v1 = exists(path.join(s.bk, 'relay-proxy-state.v1.json')) ? JSON.parse(read(path.join(s.bk, 'relay-proxy-state.v1.json'))) : null;
    check('1f 备份里的状态副本是旧 build 写的那份（v1、build 16h）', !!v1 && v1.v === 1 && v1.build === OLD && Array.isArray(v1.recent) && v1.recent.length === 3, v1 ? `v=${v1.v} build=${v1.build} recent=${v1.recent.length}` : 'missing');
    check('1g 切换没有碰配置文件', fs.readFileSync(s.cfg).equals(cfg0) && st0.length > 0);
    const after = await call('glm-5.4');
    check('1h 切换以后请求照常（经新 build 200）', after === 200, 'status=' + after + ' (before: ' + st.join(',') + ')');
    const t = +r.pick(/switch took ~(\d+) s/).replace(/\D/g, '');
    check('1i 入口不可用的那一段（Stop → Start → 3 秒稳定）不超过 15 秒', t > 0 && t <= 15, 'took ~' + t + ' s');
    endCase(made[made.length - 1]);
  }

  if (!only || only === '2') {
    console.log('=== 情形 2：新 build 起不来 -> 同一份脚本里自动回滚');
    const s = mkSandbox('c2'); made.push(s);
    const h0 = await startLive(s);
    await call('glm-5.4'); await call('glm-5.4'); await call('minimax-m4');
    fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs')); fs.copyFileSync(s.cfg, path.join(s.bk, 'relay-proxy.config.json'));
    const sh = stage(s, 'broken');
    const r = genAndRun(s, sh);
    check('2a 新 build 起不来：GUARD 等满 10 次都是 unreachable，然后回滚', new RegExp(`MOVED .*live hash=${sh}`).test(r.out) && /LIVE_AFTER build=\? /.test(r.out) && /GUARD polls=10 build=unreachable .*problems=health build=unreachable; health is not JSON/.test(r.out) && /GUARD FAILED -> rolling back to 2026-12-16h/.test(r.out) && /RB-STOP:/.test(r.out) && /RB-START:/.test(r.out), r.pick(/GUARD polls[^\r\n]{0,160}/));
    check('2b 旧 build 回来了：ROLLBACK build=16h、SWITCH_END rolledback', /ROLLBACK build=2026-12-16h polls=0 /.test(r.out) && /SWITCH_END rolledback/.test(r.out) && !/SWITCH_END ok|SWITCH_END rollback-failed/.test(r.out), r.pick(/ROLLBACK[^\r\n]{0,200}/));
    const h = await waitBuild(OLD);
    check('2c 状态读回的还是切换前那份（loadedBuild=16h、recent.count=3、进程是新的）', !!h0 && !!h && h.pid !== h0.pid && h.persist && h.persist.loadedBuild === OLD && h.recent && h.recent.count === 3, h ? `pid ${h0 && h0.pid} -> ${h.pid} loadedBuild=${h.persist && h.persist.loadedBuild} recent=${h.recent && h.recent.count}` : 'no health');
    check('2d 目录回到切换前：入口 = 旧 build、没有 core / manifest / .old / 暂存文件；失败的文件留作 *.failed', fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === OLD_HASH && !exists(path.join(s.d, 'core')) && !exists(path.join(s.d, 'manifest.json')) && !exists(path.join(s.d, 'relay-retry-proxy.mjs.old')) && !exists(path.join(s.d, 'relay-retry-proxy.mjs.new')) && !exists(path.join(s.d, 'core.new')) && !exists(path.join(s.d, 'manifest.new.json')) && fileSha(path.join(s.d, 'relay-retry-proxy.mjs.failed')) === sh && exists(path.join(s.d, 'core.failed')) && exists(path.join(s.d, 'manifest.failed.json')), `entry=${fileSha(path.join(s.d, 'relay-retry-proxy.mjs'))} failed=${fileSha(path.join(s.d, 'relay-retry-proxy.mjs.failed'))}`);
    check('2e 配置回到备份那份；状态文件 = 备份的 v1 副本（逐字节相同）', fs.readFileSync(s.cfg).equals(fs.readFileSync(path.join(s.bk, 'relay-proxy.config.json'))) && fs.readFileSync(s.state).equals(fs.readFileSync(path.join(s.bk, 'relay-proxy-state.v1.json'))) && JSON.parse(read(s.state)).v === 1);
    const after = await call('glm-5.4');
    check('2f 回滚以后请求照常（经旧 build 200）', after === 200, 'status=' + after);
    endCase(made[made.length - 1]);
  }

  if (!only || only === '3') {
    console.log('=== 情形 3：起来的不是预期的新 build -> 自动回滚');
    const s = mkSandbox('c3'); made.push(s);
    const h0 = await startLive(s);
    await call('glm-5.4');
    fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs')); fs.copyFileSync(s.cfg, path.join(s.bk, 'relay-proxy.config.json'));
    const sh = stage(s, 'legacy-old');
    const r = genAndRun(s, sh);
    check(`3a 起来的是 16h（不是 ${WANT}）：等满 10 次，问题写的是 health build=2026-12-16h，然后回滚`, /LIVE_AFTER build=2026-12-16h /.test(r.out) && /GUARD polls=10 build=2026-12-16h .*problems=health build=2026-12-16h/.test(r.out) && /GUARD FAILED -> rolling back/.test(r.out), r.pick(/GUARD polls[^\r\n]{0,200}/));
    check('3b ROLLBACK build=16h、SWITCH_END rolledback', /ROLLBACK build=2026-12-16h polls=0 /.test(r.out) && /SWITCH_END rolledback/.test(r.out), r.pick(/ROLLBACK[^\r\n]{0,160}/));
    const h = await waitBuild(OLD);
    check('3c 目录回到切换前（入口 = 旧 build，.old 已让位，没有留下的暂存 / core 文件），状态读回', fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === OLD_HASH && !exists(path.join(s.d, 'relay-retry-proxy.mjs.old')) && !exists(path.join(s.d, 'core')) && !exists(path.join(s.d, 'core.new')) && fileSha(path.join(s.d, 'relay-retry-proxy.mjs.failed')) === OLD_HASH && !!h && h.pid !== h0.pid && h.persist && h.persist.loadedBuild === OLD && fs.readFileSync(s.state).equals(fs.readFileSync(path.join(s.bk, 'relay-proxy-state.v1.json'))), `entry=${fileSha(path.join(s.d, 'relay-retry-proxy.mjs'))}`);
    endCase(made[made.length - 1]);
  }

  if (!only || only === '4') {
    console.log('=== 情形 4：切换成功以后，用手动回滚脚本回到旧 build（先不带 -Confirm 看一眼，再真的回滚）');
    const s = mkSandbox('c4'); made.push(s);
    await startLive(s);
    await call('glm-5.4'); await call('glm-5.4'); await call('minimax-m4');
    fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs')); fs.copyFileSync(s.cfg, path.join(s.bk, 'relay-proxy.config.json'));
    const r = genAndRun(s, stage(s, 'new'));
    check('4a 前置：先正常切到新 build', /SWITCH_END ok/.test(r.out));
    await health(true);                                   // 先用一次 GET 换掉连接池里那条已经死掉的 keep-alive 连接（POST 不会自动重试）
    await call('glm-5.4');
    const saved = await fetch(`http://127.0.0.1:${PORT}/__relay_proxy_recent?save=1`, { method: 'POST', headers: { authorization: AUTH } }).then(x => x.json()).catch(() => null);
    const disk = JSON.parse(read(s.state));
    check('4b 新 build 已经把自己的状态写盘（v2）', !!saved && saved.ok === true && disk.v === 2 && disk.build === WANT, saved ? `save ok bytes=${saved.bytes} v=${disk.v} build=${disk.build}` : 'save failed');
    // 沙箱里备份目录和 relay 目录是并列的（线上它在 D:\relay-dashboard 下面），所以 $bk 直接给绝对路径
    const rbText0 = read(rbScript).replace(/\r?\n/g, '\r\n').split('D:\\relay-dashboard').join(s.d).split('D:\\home\\.envKeys\\relay-retry').join(s.kd).split('backup-20261218-pre17f').join('backup');
    const rbText = rbText0.split('$bk = "$d\\backup"').join("$bk = '" + s.bk + "'");
    if (rbText.includes('D:\\relay-dashboard') || rbText.includes('D:\\home\\.envKeys')) throw new Error('sandbox rollback script still names the live folder');
    const rbFile = path.join(s.bk, 'rollback-to-16h.ps1');
    fs.writeFileSync(rbFile, rbText, 'utf8');
    const cfgBefore = fs.readFileSync(s.cfg), before = await waitBuild(WANT);
    const dry = ps(['-File', rbFile]);
    const still = await waitBuild(WANT);
    check('4c 不带 -Confirm：只说不做（DRY RUN），新 build 还在跑（同一个进程）', /DRY RUN: would Stop/.test(dry.stdout) && !/RB-STOP|RB-START|ROLLBACK build/.test(dry.stdout) && !!before && !!still && before.pid === still.pid && fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === NEW_HASH, (dry.stdout.match(/DRY RUN[^\r\n]*/) || ['no DRY RUN line'])[0].slice(0, 120));
    const go = ps(['-File', rbFile, '-Confirm']);
    const out = go.stdout + go.stderr;
    console.log(out.split(/\r?\n/).filter(l => /^(TIME|RB-|ROLLBACK)/.test(l)).map(l => '    ' + l.slice(0, 230)).join('\n'));
    check('4d 带 -Confirm：Stop → 换回 → Start，ROLLBACK build=16h', /RB-STOP:/.test(out) && /RB-START:/.test(out) && /ROLLBACK build=2026-12-16h polls=0 /.test(out) && !/ROLLBACK FAILED|ROLLBACK ERROR|ABORTED/.test(out), (out.match(/ROLLBACK build[^\r\n]{0,120}/) || ['no ROLLBACK line'])[0]);
    check('4e 再跑一次：没有可做的（旧 build 已经在线上）', /nothing to do: 2026-12-16h is already live/.test((ps(['-File', rbFile, '-Confirm'])).stdout));
    const h = await waitBuild(OLD);
    const aside = path.join(s.bk, 'rolled-back');
    const asideFiles = exists(aside) ? fs.readdirSync(aside) : [];
    const v2kept = fs.readdirSync(s.bk).filter(f => /^state\.v2-before-rollback-.*\.json$/.test(f));
    check('4f 目录：入口 = 旧 build，没有 core / manifest / .old；新 build 的入口 / core / manifest 在备份目录的 rolled-back 里', fileSha(path.join(s.d, 'relay-retry-proxy.mjs')) === OLD_HASH && !exists(path.join(s.d, 'core')) && !exists(path.join(s.d, 'manifest.json')) && !exists(path.join(s.d, 'relay-retry-proxy.mjs.old')) && asideFiles.filter(f => /^relay-retry-proxy\.\d{8}-\d{6}\.mjs$/.test(f) && fileSha(path.join(aside, f)) === NEW_HASH).length === 1 && asideFiles.filter(f => /^core\.\d{8}-\d{6}$/.test(f) && fs.existsSync(path.join(aside, f, 'key-pool.mjs'))).length === 1 && asideFiles.filter(f => /^manifest\.\d{8}-\d{6}\.json$/.test(f)).length === 1, `aside=${asideFiles.join(',')}`);
    check('4g 状态文件回到切换时的 v1 副本（逐字节相同），新 build 写的那份留着（v2）；配置没动', fs.readFileSync(s.state).equals(fs.readFileSync(path.join(s.bk, 'relay-proxy-state.v1.json'))) && JSON.parse(read(s.state)).v === 1 && v2kept.length === 1 && JSON.parse(read(path.join(s.bk, v2kept[0]))).v === 2 && fs.readFileSync(s.cfg).equals(cfgBefore), `kept=${v2kept.join(',')}`);
    const st = await call('glm-5.4');
    check('4h 旧 build 读回切换前的状态，请求照常', !!h && h.pid !== before.pid && h.persist && h.persist.loadedBuild === OLD && h.recent && h.recent.count === 3 && st === 200, h ? `call=${st} ` +  `recent=${h.recent && h.recent.count} loadedBuild=${h.persist && h.persist.loadedBuild}` : 'no health');
    endCase(made[made.length - 1]);
  }

  if (!only || only === '5') {
    console.log('=== 情形 5：切换前等「在途归零」（2026-12-22）—— 5A 只剩已经在途的请求：等它做完；5B 等的过程中又有新请求进来：第一条新请求出现 5 秒后就不等了');
    const bk = s => { fs.copyFileSync(path.join(s.d, 'relay-retry-proxy.mjs'), path.join(s.bk, 'relay-retry-proxy.mjs')); fs.copyFileSync(s.cfg, path.join(s.bk, 'relay-proxy.config.json')); };
    const polls = r => Number((r.out.match(/QUIET waitedPolls=(\d+) inFlight=(\d+)/) || [])[1]), left = r => (r.out.match(/QUIET waitedPolls=\d+ inFlight=(\d+)/) || [])[1];
    {   // 5A：等待开始时在途的那条请求（hold-12000）做完之前没有新请求 -> 等到它做完（没有等到上限、没有「switching anyway」）
      const s = mkSandbox('c5a'); made.push(s);
      await startLive(s);
      await call('glm-5.4'); await call('glm-5.4');
      bk(s);
      genScript(s, stage(s, 'new'));
      // 这里必须用 psAsync：spawnSync 会把本进程的事件循环卡住，假上游那个「拖 N 毫秒再结束」的定时器就永远到不了点，在途的请求做不完。
      // 在途的这条要明显长于 5 秒的宽限：要是「新请求」被误判了，5 秒多就会带着它去切（waitedPolls 约 10、inFlight=1），和「等它做完」区分得开
      const held = call('hold-12000').catch(() => 0); await delay(500);
      const r = reportRun(await psAsync(['-File', s.sw]));
      check('5a 只有一条 12 秒的在途请求、之后没有新请求：等到它做完再切（waitedPolls 14 ~ 26，结束时 inFlight=0），没有 switching anyway', /SWITCH_END ok/.test(r.out) && polls(r) >= 14 && polls(r) <= 26 && left(r) === '0' && !(/switching anyway|clients still sending/.test(r.out)), r.pick(/QUIET[^\r\n]{0,140}/));
      check('5b LIVE_BEFORE 的 inFlight 是全部上游加起来那一个（= 1，等的那条），不是第一个上游的', /LIVE_BEFORE build=2026-12-16h inFlight=1(?: |$)/.test(r.out), r.pick(/LIVE_BEFORE[^\r\n]{0,90}/));
      const heldStatus = await held;
      check('5c 那条在途的请求在切换之前做完了（200），切换以后是新 build 在跑、请求照常（200）', heldStatus === 200 && !!await waitBuild(WANT) && await call('glm-5.4') === 200, 'held=' + heldStatus);
      endCase(made[made.length - 1]);
    }
    {   // 5B：等一条 60 秒的在途请求时，外面又来了两条新请求 -> 第一条新请求出现 5 秒后就不等了，照切（客户端会重试被打断的那条）
      const s = mkSandbox('c5b'); made.push(s);
      await startLive(s);
      await call('glm-5.4');
      bk(s);
      genScript(s, stage(s, 'new'));
      const held = call('hold-60000').catch(() => 0); await delay(500);
      const t0 = Date.now(), run = psAsync(['-File', s.sw]);
      await delay(1500); const a1 = await call('glm-5.4'); await delay(600); const a2 = await call('glm-5.4');
      const r = reportRun(await run); const took = (Date.now() - t0) / 1000;
      check('5d 等一条 60 秒的在途请求时又有新请求进来：第一条新请求出现 5 秒后就不等了（waitedPolls 6 ~ 20），写明 clients still sending、没有等到上限；切换成功', a1 === 200 && a2 === 200 && /SWITCH_END ok/.test(r.out) && polls(r) >= 6 && polls(r) <= 20 && left(r) === '1' && /clients still sending/.test(r.out) && !(/still busy after/.test(r.out)), r.pick(/QUIET[^\r\n]{0,170}/) + ` | script took ${took}s`);
      const heldStatus = await held;
      check('5e 那条 60 秒的请求被切换打断（不是 200），新 build 起来以后请求照常（200）', heldStatus !== 200 && await call('glm-5.4') === 200, 'held=' + heldStatus);
      endCase(made[made.length - 1]);
    }
  }
} catch (e) { fail++; console.log('HARNESS ERROR: ' + ((e && e.stack) || e) + (e && e.cause ? ' cause=' + (e.cause.code || e.cause.message || e.cause) : '')); } finally {
  for (const s of made) endCase(s);
  await delay(600);
  const left = liveProcs();
  check('收尾：沙箱的 node 进程都没有剩下', left.length === 0, left.join(','));
  mock.close();
  console.log(`=== guardtest ${fail === 0 && pass > 0 ? 'ALL PASS' : 'FAILED'} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 && pass > 0 ? 0 : 1);
}
