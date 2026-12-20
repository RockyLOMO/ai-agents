// A-31 19d recheck: 6 scenarios, 1927-byte JSON, 1000 warmup, concurrency 16, 5000 reqs/round, 3 rounds.
// Scenarios 1/2/3 interleaved in orders [1,2,3], [2,3,1], [3,1,2]. Compare per-metric medians of 3 rounds.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { adminConfig, freePort, ADMIN_AUTH, tempRoot } from './lib/relay-test-kit.mjs';
import { ENTRY, copyBuild } from './lib/relay-build.mjs';

const SCRIPTS = import.meta.dirname;
const BUILDS = path.resolve(SCRIPTS, '../builds');
const LIVE_DIR = path.resolve(SCRIPTS, '../../../relay-hub');
const GC_HOOK = path.join(SCRIPTS, 'lib', 'gc-hook.cjs');
const CPU_HOOK = path.join(SCRIPTS, 'lib', 'cpu-hook.cjs');
const WORK = tempRoot('relay-go-free-bench');
const OUT_JSON = path.join(WORK, 'results.json');

const GO_A = 'alpha-free', GO_B = 'bravo-free', GLM = 'glm-5.4', KIMI = 'kimi-k3', FLASH = 'deepseek-v4.1-flash', M4 = 'minimax-m4';
const WARMUP = Number(process.env.A31_WARMUP || 1000), CONC = Number(process.env.A31_CONC || 16), REQS = Number(process.env.A31_REQS || 5000), ROUNDS = Number(process.env.A31_ROUNDS || 3);

const padStr = 'x'.repeat(1850);
const BODY_GLM = Buffer.from(JSON.stringify({ model: GLM, max_tokens: 64, messages: [{ role: 'user', content: padStr }] }));
const BODY_FREE = Buffer.from(JSON.stringify({ model: 'go-free', max_tokens: 64, messages: [{ role: 'user', content: padStr }] }));
console.log(`node=${process.version} payload bytes: glm=${BODY_GLM.length} free=${BODY_FREE.length} warmup=${WARMUP} conc=${CONC} reqs=${REQS} rounds=${ROUNDS}`);

const publicFree = id => ({
  id, type: 'chat', limit: { context: 4194304, output: 131072 },
  cost: { text: { input: { price: 0 }, output: { price: 0 } } },
  go: { monthly_usage: null, training: false, zdr: false },
  capabilities: { tools: { supported: true }, reasoning: { supported: true }, structured_output: true, tool_choice: ['auto', 'none'], count_tokens: true },
  modalities: { input: ['text'], output: ['text'] },
  api: { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } },
});
const paid = id => ({
  id, type: 'chat', limit: { context: 4194304, output: 131072 },
  cost: { text: { input: { price: 1 }, output: { price: 1 } } },
  go: { monthly_usage: { go: 10 }, training: false, zdr: false },
  capabilities: { tools: { supported: true }, reasoning: { supported: true }, structured_output: true },
  modalities: { input: ['text'], output: ['text'] },
});
const MIXED_CATALOG = [paid(GLM), paid(KIMI), paid(FLASH), paid(M4), publicFree(GO_A), publicFree(GO_B)];

function makeProbeSse() {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  return ev('message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } })
    + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'report_sum', input: {} } })
    + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"value":5}' } })
    + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
    + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })
    + ev('message_stop', { type: 'message_stop' });
}

const OK_JSON = Buffer.from(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: GLM, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } }));
const QUOTA_429 = Buffer.from(JSON.stringify({ error: { message: '[1308] quota exhausted' } }));
const RATE_429 = Buffer.from(JSON.stringify({ error: { message: 'model rate limit' } }));
const CATALOG_JSON = Buffer.from(JSON.stringify({ object: 'list', data: MIXED_CATALOG }));
const PROBE_SSE = Buffer.from(makeProbeSse());
const MODEL_RE = /"model"\s*:\s*"([^"]+)"/;

async function createMock() {
  const counters = { catalog: 0, probe: 0, main: 0, go: 0, mainModels: {}, goModels: {}, goA429: 0, goB200: 0, goA200: 0 };
  let mode = 'ok';
  const reset = () => { counters.catalog = 0; counters.probe = 0; counters.main = 0; counters.go = 0; counters.mainModels = {}; counters.goModels = {}; counters.goA429 = 0; counters.goB200 = 0; counters.goA200 = 0; };
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'GET' && url === '/inference/go/v1/models') {
      counters.catalog++; req.resume();
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(CATALOG_JSON); return;
    }
    if (req.method === 'GET' && url.startsWith('/inference/go/v1/usage')) {
      req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"usage":{}}'); return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = MODEL_RE.exec(raw), model = m ? m[1] : '';
      const isGo = url.startsWith('/inference/go/');
      if (isGo && raw.includes('report_sum')) {
        counters.probe++;
        res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(PROBE_SSE); return;
      }
      if (isGo) {
        counters.go++; counters.goModels[model] = (counters.goModels[model] || 0) + 1;
        if (mode === 's6' && model === GO_A) {
          counters.goA429++;
          res.writeHead(429, { 'content-type': 'application/json', 'x-ratelimit-scope': 'model', 'retry-after': '1' }); res.end(RATE_429); return;
        }
        if (model === GO_A) counters.goA200++; else if (model === GO_B) counters.goB200++;
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(OK_JSON); return;
      }
      counters.main++; counters.mainModels[model] = (counters.mainModels[model] || 0) + 1;
      if ((mode === 'glm429' || mode === 's6') && model === GLM) {
        res.writeHead(429, { 'content-type': 'application/json' }); res.end(QUOTA_429); return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(OK_JSON);
    });
  });
  server.keepAliveTimeout = 60000;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    counters,
    setMode: v => { mode = v; },
    resetCounters: reset,
    snapshot: () => JSON.parse(JSON.stringify(counters)),
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }),
  };
}

function patchToMock(mockBase) {
  return (text, rel) => {
    if (rel === ENTRY || rel === 'core/go-free-pool.mjs') return text.replaceAll('https://opencode.ai', mockBase).replace('probeSpacingMs = PROBE_SPACING_MS', 'probeSpacingMs = 0');
    return text;
  };
}

async function httpGetJson(url, headers = {}) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return r.json();
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
const median = arr => { const s = [...arr].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

function sendOne(agent, port, payload) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent,
      headers: { 'content-type': 'application/json', 'content-length': payload.length, 'authorization': 'Bearer client-key', 'anthropic-version': '2023-06-01' },
    }, res => {
      res.resume();
      res.on('end', () => {
        const dt = Number(process.hrtime.bigint() - t0) / 1e6;
        if (res.statusCode !== 200) reject(new Error(`status ${res.statusCode}`));
        else resolve(dt);
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function runBatch(agent, port, payload, total, conc) {
  const lats = new Float64Array(total);
  let idx = 0;
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (true) { const i = idx++; if (i >= total) break; lats[i] = await sendOne(agent, port, payload); }
  }));
  const elapsedS = Number(process.hrtime.bigint() - t0) / 1e9;
  lats.sort();
  return { lats, elapsedS, rps: total / elapsedS };
}

async function startProxyInstance(sc, mock) {
  const dir = fs.mkdtempSync(path.join(WORK, sc.id + '-'));
  const script = copyBuild(dir, { from: sc.from, entryName: 'proxy.mjs', patch: patchToMock(mock.url) });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const keyFile = path.join(dir, 'keys.json');
  fs.writeFileSync(keyFile, JSON.stringify({ keys: Array.from({ length: sc.mainKeys || 1 }, (_, i) => ({ key: 'main-key-' + String(i + 1).padStart(4, '0'), group: 'a' })), allow: ['client-key'] }));
  const ocTok = path.join(dir, 'oc.tok');
  fs.writeFileSync(ocTok, 'oc-token-1234');
  const cfg = {
    host: '127.0.0.1', port, upstream: mock.url, max_concurrent: 0, key_pool_file: keyFile,
    night_opencode_enabled: false, claude_session_routing: false, retry_waits_ms: [],
    key_probes_per_level: 1, key_probe_budget_ms: 0,
    fallback_cooldown_ms: sc.fbCooldown ?? 300000,
    model_upstreams: { opencode: { base_url: mock.url + '/inference/go/anthropic', token_file: ocTok, models: [FLASH] } },
    fallbacks: sc.fallbacks, fallback_error_pattern: '1308|2056',
    ...(sc.goFree ? { go_free: sc.goFree } : {}), ...adminConfig(),
  };
  fs.writeFileSync(path.join(dir, 'relay-proxy.config.json'), JSON.stringify(cfg, null, 2));
  const proc = spawn(process.execPath, ['--expose-gc', '--require', GC_HOOK, '--require', CPU_HOOK, script], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; if (d.includes('Warning')) console.error(String(d)); });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { const h = await httpGetJson(base + '/__relay_proxy_health', { authorization: ADMIN_AUTH }); if (h?.build) { ready = true; break; } } catch { /* retry */ }
      await delay(100);
    }
    if (!ready) throw new Error('proxy did not start: ' + stderr.slice(-400));
    if (sc.waitReady) {
      let ok = false;
      for (let i = 0; i < 120; i++) {
        const h = await httpGetJson(base + '/__relay_proxy_health', { authorization: ADMIN_AUTH });
        const gf = h.routing?.goFree;
        if (gf && !gf.refreshing && gf.eligibleCount >= 2 && gf.leader === GO_A) { ok = true; break; }
        await delay(100);
      }
      if (!ok) throw new Error('go-free not ready: ' + JSON.stringify((await httpGetJson(base + '/__relay_proxy_health', { authorization: ADMIN_AUTH })).routing?.goFree));
      await delay(100);
    }
    return { sc, port, base, proc, stderr: () => stderr, agent: new http.Agent({ keepAlive: true, maxSockets: CONC }), rounds: [] };
  } catch (err) {
    if (proc.exitCode === null) proc.kill();
    throw err;
  }
}

async function measureRound(inst, mock, roundIdx, payload) {
  await httpGetJson(inst.base + '/__relay_proxy_gc');
  mock.resetCounters();
  const s0 = await httpGetJson(inst.base + '/__relay_proxy_cpu');
  const res = await runBatch(inst.agent, inst.port, payload, REQS, CONC);
  const s1 = await httpGetJson(inst.base + '/__relay_proxy_cpu');
  const g1 = await httpGetJson(inst.base + '/__relay_proxy_gc');
  const ctr = mock.snapshot();
  const p50 = pct(res.lats, 50), p95 = pct(res.lats, 95), p99 = pct(res.lats, 99);
  const cpuUs = ((s1.cpu.user - s0.cpu.user) + (s1.cpu.system - s0.cpu.system)) / REQS;
  const heapMiB = g1.heapUsed / (1024 * 1024);
  const round = { listeners: s1.listeners, round: roundIdx, p50, p95, p99, rps: res.rps, cpuUsPerReq: cpuUs, heapMiB, syncCatalog: ctr.catalog, syncProbe: ctr.probe, counters: ctr };
  inst.rounds.push(round);
  console.log(`  [r${roundIdx}] ${inst.sc.id.padEnd(17)} p50=${p50.toFixed(2)} p95=${p95.toFixed(2)} p99=${p99.toFixed(2)}ms rps=${res.rps.toFixed(0)} cpu=${cpuUs.toFixed(1)}us heap=${heapMiB.toFixed(2)}MiB sync=${ctr.catalog}/${ctr.probe} main=${ctr.main} go=${ctr.go} goA=${ctr.goModels[GO_A] || 0} goB=${ctr.goModels[GO_B] || 0} mainGLM=${ctr.mainModels[GLM] || 0}`);
  return round;
}

function validateRound(sc, round) {
  const c = round.counters, m = c.mainModels, g = c.goModels;
  if (sc.validate === 'normal-main') {
    if (c.main !== REQS || c.go !== 0 || (m[GLM] || 0) !== REQS) throw new Error(`${sc.id} r${round.round}: want main GLM=${REQS}, got ${JSON.stringify({ main: c.main, go: c.go, mainModels: m, goModels: g })}`);
  } else if (sc.validate === 'direct-free') {
    if (c.go !== REQS || c.main !== 0 || (g[GO_A] || 0) !== REQS || c.goB200 !== 0) throw new Error(`${sc.id} r${round.round}: want direct A=${REQS}, got ${JSON.stringify({ main: c.main, go: c.go, mainModels: m, goModels: g })}`);
  } else if (sc.validate === 'nest-ok') {
    if (c.main !== REQS || (m[GLM] || 0) !== REQS || (g[GO_A] || 0) !== REQS || (g[GO_B] || 0) !== 0 || (m[KIMI] || 0) !== 0) throw new Error(`${sc.id} r${round.round}: want GLM->A each req, got ${JSON.stringify({ main: c.main, go: c.go, mainModels: m, goModels: g })}`);
  } else if (sc.validate === 'nest-429') {
    const a = g[GO_A] || 0, b = g[GO_B] || 0;
    if ((m[GLM] || 0) !== REQS) throw new Error(`${sc.id} r${round.round}: want GLM=${REQS}, got ${JSON.stringify({ main: c.main, mainModels: m, goModels: g })}`);
    if (b !== REQS) throw new Error(`${sc.id} r${round.round}: want B=${REQS}, got ${JSON.stringify({ mainModels: m, goModels: g })}`);
    if (a <= 0) throw new Error(`${sc.id} r${round.round}: no A probe/full-path sample, got ${JSON.stringify({ mainModels: m, goModels: g })}`);
    if (c.main !== REQS || (m[KIMI] || 0) !== 0 || (g[GO_A] || 0) + (g[GO_B] || 0) !== c.go) throw new Error(`${sc.id} r${round.round}: unexpected extra hit, got ${JSON.stringify({ main: c.main, go: c.go, mainModels: m, goModels: g })}`);
    round.fullPathSamples = a;
    round.coolingHitSamples = REQS - a;
  }
  if (round.syncCatalog !== 0 || round.syncProbe !== 0) throw new Error(`${sc.id} r${round.round}: sync hits cat=${round.syncCatalog} probe=${round.syncProbe}`);
}

function finalize(sc, rounds) {
  const pick = k => rounds.map(r => r[k]);
  const totalSyncCat = rounds.reduce((s, r) => s + r.syncCatalog, 0), totalSyncProbe = rounds.reduce((s, r) => s + r.syncProbe, 0);
  const out = {
    id: sc.id, label: sc.label, warmup: sc.warmupEachRound ? WARMUP * rounds.length : WARMUP,
    rounds: rounds.map(r => ({ listeners:r.listeners, round: r.round, p50: r.p50, p95: r.p95, p99: r.p99, rps: r.rps, cpuUsPerReq: r.cpuUsPerReq, heapMiB: r.heapMiB, syncCatalog: r.syncCatalog, syncProbe: r.syncProbe, ...(r.fullPathSamples !== undefined ? { fullPathSamples: r.fullPathSamples, coolingHitSamples: r.coolingHitSamples } : {}) })),
    p50: median(pick('p50')), p95: median(pick('p95')), p99: median(pick('p99')),
    rps: median(pick('rps')), cpuUsPerReq: median(pick('cpuUsPerReq')), heapMiB: median(pick('heapMiB')),
    syncCatalog: totalSyncCat, syncProbe: totalSyncProbe,
  };
  if (sc.validate === 'nest-429') {
    out.fullPathSamples = rounds.reduce((s, r) => s + r.fullPathSamples, 0);
    out.coolingHitSamples = rounds.reduce((s, r) => s + r.coolingHitSamples, 0);
  }
  return out;
}

const stopInst = async inst => { inst.agent.destroy(); if (inst.proc.exitCode === null) inst.proc.kill(); await delay(150); };

const goFreeOn = { enabled: true, allow_training: true, refresh_minutes: 60, probe_on_change: true, probe_top: 4, probe_daily_limit: 100, tiers: { [GO_A]: 91, [GO_B]: 71 }, deny: [], pinned_ids: [], subscription_fallback: null };
const coreScenarios = [
  { id: '1-17g-base', label: '17g baseline (GLM 200)', from: path.join(BUILDS, 'relay-retry-proxy.2026-12-17g'), fallbacks: { [GLM]: [KIMI] }, validate: 'normal-main' },
  { id: '2-19d-off', label: '19d go_free off (GLM 200)', from: LIVE_DIR, fallbacks: { [GLM]: [KIMI] }, goFree: { ...goFreeOn, enabled: false }, validate: 'normal-main' },
  { id: '3-19d-on-unused', label: '19d mixed catalog on, ordinary GLM unused by free pool (GLM 200)', from: LIVE_DIR, fallbacks: { [GLM]: [KIMI] }, goFree: goFreeOn, waitReady: true, validate: 'normal-main' },
];
const extraScenarios = [
  { id: '4-19d-direct', label: '19d direct go-free -> A (200)', from: LIVE_DIR, fallbacks: { [GLM]: [KIMI] }, goFree: goFreeOn, waitReady: true, useFree: true, mode: 'ok', validate: 'direct-free' },
  { id: '5-19d-nest-ok', label: '19d GLM quota 429 -> free A (200)', from: LIVE_DIR, fallbacks: { [GLM]: ['go-free', KIMI] }, goFree: goFreeOn, waitReady: true, mode: 'glm429', fbCooldown: 1, mainKeys: 16, validate: 'nest-ok' },
  { id: '6-19d-nest-429', label: '19d GLM quota 429 -> A model 429 -> B (200)', from: LIVE_DIR, fallbacks: { [GLM]: ['go-free', KIMI] }, goFree: goFreeOn, waitReady: true, mode: 's6', fbCooldown: 1, mainKeys: 16, validate: 'nest-429', perRoundFresh: true, warmupEachRound: true },
];

const results = [];
const mock = await createMock();
try {
  console.log('=== Interleaved core scenarios 1/2/3 (orders 123, 231, 312) ===');
  const insts = [];
  try {
    for (const sc of coreScenarios) insts.push(await startProxyInstance(sc, mock));
    mock.setMode('ok');
    for (const inst of insts) {
      inst.sc.roundTag = 'warm';
      await runBatch(inst.agent, inst.port, BODY_GLM, WARMUP, Math.min(CONC, 8));
    }
    const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1]];
    for (let r = 0; r < ROUNDS; r++) {
      for (const idx of orders[r % 3]) {
        const inst = insts[idx];
        const round = await measureRound(inst, mock, r, BODY_GLM);
        validateRound(inst.sc, round);
      }
    }
    for (const inst of insts) results.push(finalize(inst.sc, inst.rounds));
  } finally { for (const inst of insts) await stopInst(inst); }

  console.log('=== Extra scenarios 4/5/6 ===');
  for (const sc of extraScenarios) {
    const rounds = [];
    if (!sc.perRoundFresh) {
      const inst = await startProxyInstance(sc, mock);
      try {
        mock.setMode(sc.mode);
        const payload = sc.useFree ? BODY_FREE : BODY_GLM;
        await runBatch(inst.agent, inst.port, payload, WARMUP, Math.min(CONC, 8));
        if (sc.fbCooldown) await delay(20);
        for (let r = 0; r < ROUNDS; r++) {
          const round = await measureRound(inst, mock, r, payload);
          validateRound(sc, round);
        }
        results.push(finalize(sc, inst.rounds));
      } finally { await stopInst(inst); }
    } else {
      // scenario 6: fresh proxy + 1000 warmup + cooling expiry before EVERY measurement; no session header
      for (let r = 0; r < ROUNDS; r++) {
        const inst = await startProxyInstance({ ...sc, roundTag: 'r' + r }, mock);
        try {
          mock.setMode(sc.mode);
          await runBatch(inst.agent, inst.port, BODY_GLM, WARMUP, Math.min(CONC, 8));
          await delay(1200);                       // retry-after=1s cooling from warmup expires -> isolated cooling state
          const round = await measureRound(inst, mock, r, BODY_GLM);
          validateRound(sc, round);
          rounds.push(round);
        } finally { await stopInst(inst); }
      }
      results.push(finalize(sc, rounds));
    }
  }
} finally {
  await mock.close();
}

const base = results[0];
console.log('\n=== SUMMARY (per-metric medians of 3 rounds) vs 17g baseline ===');
for (const r of results) {
  const dp95 = r.p95 - base.p95, dp95Pct = (dp95 / base.p95) * 100;
  const dcpuPct = ((r.cpuUsPerReq - base.cpuUsPerReq) / base.cpuUsPerReq) * 100;
  const dheap = r.heapMiB - base.heapMiB;
  console.log(`${r.id.padEnd(17)} p50=${r.p50.toFixed(2)} p95=${r.p95.toFixed(2)}(${dp95 >= 0 ? '+' : ''}${dp95.toFixed(2)}ms/${dp95Pct >= 0 ? '+' : ''}${dp95Pct.toFixed(1)}%) p99=${r.p99.toFixed(2)} rps=${r.rps.toFixed(0)} cpu=${r.cpuUsPerReq.toFixed(1)}(${dcpuPct >= 0 ? '+' : ''}${dcpuPct.toFixed(1)}%) heap=${r.heapMiB.toFixed(2)}(${dheap >= 0 ? '+' : ''}${dheap.toFixed(2)}) sync=${r.syncCatalog}/${r.syncProbe}${r.fullPathSamples !== undefined ? ` full=${r.fullPathSamples} coolingHit=${r.coolingHitSamples}` : ''}`);
}
let bad = 0;
for (const r of results) if (r.syncCatalog !== 0 || r.syncProbe !== 0) { console.log(`FAIL ${r.id}: sync ${r.syncCatalog}/${r.syncProbe}`); bad++; }
for (const r of [results[1], results[2]]) {
  const p95Limit = Math.max(1.0, base.p95 * 0.05);
  const cpuOk = (r.cpuUsPerReq - base.cpuUsPerReq) / base.cpuUsPerReq <= 0.05;
  const p95Ok = (r.p95 - base.p95) <= p95Limit;
  const heapOk = (r.heapMiB - base.heapMiB) <= 8.0;
  const syncOk = r.syncCatalog === 0 && r.syncProbe === 0;
  console.log(`CHECK ${r.id}: p95Ok=${p95Ok} (limit=+${p95Limit.toFixed(2)}ms) cpuOk=${cpuOk} heapOk=${heapOk} syncOk=${syncOk}`);
  if (!p95Ok || !cpuOk || !heapOk || !syncOk) bad++;
}
fs.writeFileSync(OUT_JSON, JSON.stringify({ node: process.version, mode: 'interleaved-median', warmup: WARMUP, conc: CONC, reqs: REQS, rounds: ROUNDS, payloadBytes: { glm: BODY_GLM.length, free: BODY_FREE.length }, results }, null, 2));
console.log('results -> ' + OUT_JSON);
process.exit(bad ? 1 : 0);
