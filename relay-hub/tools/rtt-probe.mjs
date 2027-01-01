#!/usr/bin/env node
// rtt-probe.mjs — relay-hub 各入口线路 RTT 测量工具（零第三方依赖，Node 18+，只读无副作用）。
// 默认对比公网主入口 https://rh.1gh.net 与备用隧道入口 http://127.0.0.1:666，打 /__relay_proxy_health（带 Basic Auth，回小 JSON）。
// 同时给出：本机到入口的 TCP connect RTT（区分「到入口的网络握手」与「穿过整条隧道的 HTTP 往返」）、复用 keep-alive 的 HTTP 往返统计、新建连接的首请求耗时、实际用到的不同 socket 数（验证 keep-alive 是否复用成功）。
// 口令默认读 D:\home\.envKeys\relay-retry\recent-page-password.txt（含「用户名：」「口令：」两行），用 --pass-file 换路径或 --no-auth 不带口令；任何输出与错误信息都不打印口令。
//
// 用法（在 relay-hub 目录或任意目录执行均可）：
//   node tools/rtt-probe.mjs
//   node tools/rtt-probe.mjs --urls https://rh.1gh.net,http://127.0.0.1:666 --count 40 --cold 5
//   node tools/rtt-probe.mjs --path /__dashboard?ping=1 --count 20 --json      # 注意：--path 默认打只读接口，请勿改成写接口
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const o = {
    urls: ['https://rh.1gh.net', 'http://127.0.0.1:666'],
    path: '/__relay_proxy_health',
    count: 40, warmup: 1, interval: 25, cold: 5, timeout: 10000,
    passFile: 'D:\\home\\.envKeys\\relay-retry\\recent-page-password.txt',
    noAuth: false, insecure: false, json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error(a + ' 缺参数值'); return argv[++i]; };
    if (a === '--urls') o.urls = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--path') o.path = next();
    else if (a === '--count') o.count = Number(next());
    else if (a === '--warmup') o.warmup = Number(next());
    else if (a === '--interval') o.interval = Number(next());
    else if (a === '--cold') o.cold = Number(next());
    else if (a === '--timeout') o.timeout = Number(next());
    else if (a === '--pass-file') o.passFile = next();
    else if (a === '--no-auth') o.noAuth = true;
    else if (a === '--insecure') o.insecure = true;
    else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') { console.log('用法: node rtt-probe.mjs [--urls url1,url2] [--path /__relay_proxy_health] [--count 40] [--warmup 1] [--interval 25] [--cold 5] [--timeout 10000] [--pass-file <file>] [--no-auth] [--insecure] [--json]'); process.exit(0); }
    else throw new Error('不认识的参数: ' + a);
  }
  if (!o.urls.length) throw new Error('--urls 不能为空');
  if (!o.path.startsWith('/')) throw new Error('--path 要以 / 开头（请把域名部分放 --urls 里，如 --urls https://rh.1gh.net --path /__relay_proxy_health）');
  for (const k of ['count', 'warmup', 'interval', 'cold', 'timeout']) if (!Number.isFinite(o[k]) || o[k] < (k === 'count' ? 1 : 0)) throw new Error('--' + k + ' 数值不合法');
  return o;
}

function readAuth(o) {
  if (o.noAuth) return null;
  const lines = fs.readFileSync(o.passFile, 'utf8').split(/\r?\n/);
  let user = '', pass = '';
  for (const l of lines) {
    const m = l.match(/^\s*([^：:]+?)\s*[：:]\s*(\S+)\s*$/);
    if (!m) continue;
    const key = m[1].trim();   // 必须精确等于「用户名」/「口令」：凭据文件后面还有「在 AnZhi-PC 本机打开不用口令：…」行，用 includes 会把密码覆盖掉
    if (key === '用户名') user = m[2];
    else if (key === '口令' || key === '密码') pass = m[2];
  }
  if (!user || !pass) throw new Error('口令文件格式不对（找不到「用户名：」「口令：」行）: ' + o.passFile);
  return 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round1 = x => Math.round(x * 10) / 10;

function stats(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b), n = s.length;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const q = p => s[Math.min(n - 1, Math.floor(n * p))];
  return { n, mean: round1(mean), sd: round1(sd), min: round1(s[0]), p50: round1(q(0.5)), p90: round1(q(0.9)), p95: round1(q(0.95)), max: round1(s[n - 1]) };
}

function tcpConnectOnce(host, port, timeoutMs) {
  return new Promise(resolve => {
    const t0 = performance.now();
    let done = false;
    const fin = err => { if (done) return; done = true; try { s.destroy(); } catch { /* ignore */ } resolve(err ? null : performance.now() - t0); };
    const s = net.connect({ host, port });
    s.setTimeout(timeoutMs, () => fin('timeout'));
    s.once('connect', () => fin(null));
    s.once('error', () => fin('error'));
  });
}

function httpOnce(mod, u, fullPath, headers, agent, timeoutMs, rejectUnauthorized, sockets, statusMap) {
  return new Promise(resolve => {
    const t0 = performance.now();
    const req = mod.request({
      hostname: u.hostname, port: u.port || undefined, path: fullPath, method: 'GET', headers, agent,
      ...(mod === https ? { rejectUnauthorized, servername: net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname } : {}),
      timeout: timeoutMs,
    }, res => {
      if (res.socket) sockets.add(res.socket);
      const code = res.statusCode || 0;
      statusMap[code] = (statusMap[code] || 0) + 1;
      res.resume();
      res.on('end', () => resolve({ ms: performance.now() - t0, status: code, build: String(res.headers['x-relay-proxy'] || '') }));
      res.on('error', () => resolve({ ms: performance.now() - t0, status: code }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ ms: null, status: 0 }));
    req.end();
  });
}

function hostPortOf(u) { return u.hostname.replace(/^\[|\]$/g, '') + ':' + (u.port || (u.protocol === 'https:' ? 443 : 80)); }

export async function measure(o) {
  const auth = readAuth(o), headers = auth ? { authorization: auth, connection: 'keep-alive' } : {};
  const targets = o.urls.map(raw => {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http/https URL: ' + raw);
    return { raw, u, mod: u.protocol === 'https:' ? https : http, basePath: u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '') };
  });
  for (const t of targets) t.fullPath = t.basePath + o.path;

  // 1) TCP connect 到入口 socket 对端的延迟（每线 5 次，并发各线互不干扰地测自己的）
  const tcpRuns = await Promise.all(targets.map(async t => {
    const host = t.u.hostname.replace(/^\[|\]$/g, ''), port = Number(t.u.port) || (t.u.protocol === 'https:' ? 443 : 80), arr = [];
    for (let i = 0; i < 5; i++) { const ms = await tcpConnectOnce(host, port, o.timeout); if (ms !== null) arr.push(ms); }
    t.tcpStats = stats(arr);
    return t.tcpStats;
  }));
  void tcpRuns;

  // 2) 复用 keep-alive 的 HTTP RTT：热身 warmup 次（记录第一次冷请求），正式 count 次；多目标交错（正逆序交替减少偏差）
  for (const t of targets) {
    t.agent = new t.mod.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 60000 });
    t.sockets = new Set(); t.statusMap = {}; t.samples = []; t.firstColdMs = null; t.build = '';
  }
  for (let w = 0; w < o.warmup; w++) {
    for (const t of targets) {
      const r = await httpOnce(t.mod, t.u, t.fullPath, headers, t.agent, o.timeout, !o.insecure, t.sockets, t.statusMap);
      if (t.firstColdMs === null && r.ms !== null) t.firstColdMs = r.ms;
      if (r.build) t.build = r.build;
      await sleep(o.interval);
    }
  }
  for (let round = 0; round < o.count; round++) {
    const order = round % 2 === 0 ? targets : [...targets].reverse();
    for (const t of order) {
      const r = await httpOnce(t.mod, t.u, t.fullPath, headers, t.agent, o.timeout, !o.insecure, t.sockets, t.statusMap);
      if (r.ms !== null) t.samples.push(r.ms);
      if (r.build) t.build = r.build;
      await sleep(o.interval);
    }
  }
  for (const t of targets) t.agent.destroy();

  // 3) 新建连接（不复用 socket）的首包总耗时
  for (const t of targets) {
    t.coldSamples = []; t.coldStatusMap = {};
    for (let i = 0; i < o.cold; i++) {
      const cHeaders = { ...headers, connection: 'close' };
      const r = await httpOnce(t.mod, t.u, t.fullPath, cHeaders, false, o.timeout, !o.insecure, new Set(), t.coldStatusMap);
      if (r.ms !== null) t.coldSamples.push(r.ms);
      await sleep(o.interval);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    options: { urls: o.urls, path: o.path, count: o.count, warmup: o.warmup, interval: o.interval, cold: o.cold, timeout: o.timeout, auth: !o.noAuth, insecure: o.insecure },
    results: targets.map(t => ({
      url: t.raw, endpoint: hostPortOf(t.u), protocol: t.u.protocol, path: t.fullPath, build: t.build || null,
      tcpConnect: t.tcpStats, firstColdHttpMs: t.firstColdMs === null ? null : round1(t.firstColdMs),
      keepAliveHttpRtt: stats(t.samples), distinctSockets: t.sockets.size, statusCounts: t.statusMap,
      coldHttpRtt: stats(t.coldSamples), coldStatusCounts: t.coldStatusMap,
    })),
  };
}

function fmtStats(s, unit = 'ms') { return s ? `${s.mean}${unit}（P50 ${s.p50} / P95 ${s.p95}）` : '无成功样本'; }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error('参数错误：' + e.message); process.exit(2); }
  let out;
  try { out = await measure(o); } catch (e) { console.error('测量失败：' + e.message); process.exit(1); }
  if (o.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    console.log(`测量时间 ${out.generatedAt}  路径 ${o.path}  复用请求 ${o.count} 次/线（热身 ${o.warmup}）  新建连接 ${o.cold} 次/线  鉴权 ${o.noAuth ? '关' : '开'}`);
    for (const r of out.results) {
      console.log(`- ${r.url}  [build ${r.build || '-'}]`);
      console.log(`    TCP connect: ${fmtStats(r.tcpConnect)}`);
      console.log(`    复用 HTTP RTT: ${fmtStats(r.keepAliveHttpRtt)}  min=${r.keepAliveHttpRtt?.min ?? '-'} max=${r.keepAliveHttpRtt?.max ?? '-'} sd=${r.keepAliveHttpRtt?.sd ?? '-'}ms  sockets=${r.distinctSockets}  HTTP状态=${JSON.stringify(r.statusCounts)}`);
      console.log(`    新建连接: 首次 ${r.firstColdHttpMs ?? '-'}ms，均值 ${r.coldHttpRtt ? r.coldHttpRtt.mean + 'ms' : '-'}（HTTP ${JSON.stringify(r.coldStatusCounts)}）`);
    }
    console.log('\nMarkdown 表（可直接贴文档）：');
    console.log('| 入口 | TCP connect | 复用 HTTP RTT 均值 / P50 / P95 | 范围（min ~ max） | 标准差 | 新建连接均值 | 状态码 |');
    console.log('|---|---|---|---|---|---|---|');
    for (const r of out.results) {
      const k = r.keepAliveHttpRtt, c = r.coldHttpRtt;
      const st = Object.entries(r.statusCounts).map(([code, n]) => `${code}×${n}`).join(',') || '失败';
      console.log(`| \`${r.url}\` | ${r.tcpConnect ? r.tcpConnect.mean + ' ms' : '-'} | ${k ? `${k.mean} / ${k.p50} / ${k.p95} ms` : '-'} | ${k ? `${k.min} ~ ${k.max} ms` : '-'} | ${k ? k.sd + ' ms' : '-'} | ${c ? c.mean + ' ms' : '-'} | ${st} |`);
    }
  }
}
