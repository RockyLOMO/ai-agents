// test_resources.mjs — 资源上限、重试预算、熔断期间不打上游（实施计划 §6 / §7；验收 R09 R10 R13 R14 R25）。新增于 2026-12-17。
// 全部是本地假上游 + 代理副本：不连真实服务、不调用任何生产 key。查的是：
//   A 请求体上限（声明了长度的直接 413、分块上传超限也 413、正好等于上限的照常）、上传中途断开、上传卡住（408）：都不留槽位 / Buffer；
//     超限的 413 客户端一定收得到，那条连接之后照常可用，被拒后不再发数据的连接过一会儿就断开；
//   B 排队：上游并发槽满了排队，队列有上限（满了立刻 503 + Retry-After）、排太久了 503，排队的请求客户端断开就撤掉；
//   C Buffer 预算：排队 / 在途的请求体都记账，超出预算 503 + Retry-After，不挤掉正在进行的请求，结束后计数回到 0；上传到一半被拒的那条连接之后照常可用
//     （同一条 keep-alive 连接上的下一个请求照常到达、照常应答），剩下的上传有多少丢多少、之后卡住过 upload_idle_timeout_ms 才断开；不压缩和边收边压边发两种收法各过一遍；
//   D 重试预算：总次数 ≤ max_attempts、总时长 ≤ retry_budget_ms（换 key 不重置）；流式应答已经开始后不重放；
//   E 整池额度耗尽 + 50 并发：冷却期间打到上游的请求数 = 0；回探同一时刻只放一个；不会出现强制请求风暴；
//   F 50 并发 × 5MiB、100 并发 × 5MiB（再加 100 × 6MiB 逼出预算拒绝、再来一波 50 × 5MiB 回环）：留住的 Buffer 不越预算、压力大时明确拒绝、结束后计数回到 0；
//     内存分三种量（2026-12-17e）：强制 GC 之后还活着的堆 / ArrayBuffer 不涨（真实泄漏）、不 GC 的 RSS 不随请求量线性增长（它跟着 GC 时机和分配器波动）、峰值在途的留存 ≤ 预算；
//   G 上游错误应答只读有界的 64 KiB；压缩过的错误体有界解开再分类，解不开的原编码透传；
//   H 并发槽生命周期（2026-12-17c C01 / C02）：SSE / 慢非流式响应没结束不提前放槽，abort / 断流 / 正常结束都恰好释放一次；
//   I 非 Anthropic 请求（GET /v1/models → forwardPlain）的并发槽所有权（2026-12-17d D01 / D02）：队列满 / 排队超时 / 排队时断开都没有占到槽位，不 release，
//     不扣别人的在途计数（inFlight 从不负数）；A 结束之前排队的不提前发给上游。
//   J 请求资源生命周期（2026-12-17e E03 / E04）：异步 gzip 期间客户端取消，不给压缩副本记账；上传还没结束时代理提前应答，剩下的请求体只排空、不记账；
//     结束后 inFlight / queued / buffered 都是 0。提前应答的时候客户端还在往这条 Connection: close 的连接里写（open() 的默认）：应答要完整送到
//     （不能被"回完就关连接"的复位弄丢，E04a / E04b；入口的 lingerClose），应答之后不再上传的连接在 upload_idle_timeout_ms 内断开（E04c）。
//   K 上游的错误原样透传时的请求体（2026-12-17f H01–H03）：上传还在进行、上游就回了错误、代理原样交回（passThrough，不是"读完错误体再分类"那条路）——
//     剩下的请求体只排空、不缓存、不记账；不因为它多出一次 Buffer 拒绝、把已经开始交回的错误应答掐断（H01）；Connection: close 的连接改成 keep-alive（H02）；
//     两种连接上错误应答都原样、完整地交回，上游只收到这 1 个请求，结束后计数归零（H03）。
// 用法：在 scripts 下执行 node test_resources.mjs（约 1 分钟，端口随机，临时目录在 %TEMP%\ai\<当天>\relay-resources 下；全过才自己清掉）。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_AUTH, adminConfig, call, freePort, gcHook, health, readBody, sandbox, serve, startProxy, waitUntil, FRESH, sid } from './lib/relay-test-kit.mjs';
import { createGoFreeFixture, publicFree, GF_A, GF_B, GF_V } from './lib/go-free-19b-kit.mjs';
import { testFreeResources } from './lib/go-free-19d.mjs';

const sb = sandbox('relay-resources', { entryName: 'proxy.mjs' });
const port = await freePort(), relay = 'http://127.0.0.1:' + port;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const MiB = 1024 * 1024, KiB = 1024, BUDGET = 512 * MiB;
const keysN = n => Array.from({ length: n }, (_, i) => ({ key: 'main-' + String(i + 1).padStart(4, '0'), group: 'a' }));
const ADMIN = { authorization: ADMIN_AUTH };

// ---- 假上游 ----
const mode = { reply: 'ok', status: 500, body: 'x', ct: 'application/json', gz429For: '', slowKey: '', holdMs: 0, split: 0 };
const hits = [], held = [];
let live = 0;                                              // 假上游此刻真正在处理（还没回完）的请求数，不含后台探测：I 段用来看"同一时刻真实在途不超过并发上限"
const mock = await serve(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  live++; res.on('close', () => { live--; });
  if (mode.reply === 'early-400') {                          // 2026-12-17e E04b：请求头一到就回 400、不等请求体（代理那头客户端还在上传）；请求体照读照丢
    hits.push({ auth: String(req.headers.authorization || ''), bytes: 0, gz: false });
    req.resume(); res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad request"}}'); return;
  }
  if (mode.reply === 'early') {                           // 2026-12-17f H01–H03：请求头一到就回上游的错误（mode.status + mode.body），不等请求体，代理原样透传；mode.split > 0 = 先发这么多字节、其余的等测试放行（held 里的 end()）
    hits.push({ auth: String(req.headers.authorization || ''), bytes: 0, gz: false });
    req.resume();
    res.writeHead(mode.status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(mode.body)) });
    res.write(mode.body.slice(0, mode.split || mode.body.length));
    if (mode.split) held.push({ auth: '', res, end: () => { if (!res.destroyed) res.end(mode.body.slice(mode.split)); }, destroy: () => { if (!res.destroyed) res.destroy(); } }); else res.end();
    return;
  }
  let text = '', gz = false;
  try { ({ text, gz } = await readBody(req)); } catch { return; }   // 代理那边超限 / 断开：这次上传作废
  const auth = String(req.headers.authorization || ''), m = mode;
  hits.push({ auth, bytes: Buffer.byteLength(text), gz });
  if (m.reply === 'hold') { held.push({ auth, end: () => { if (!res.destroyed) res.end('{"ok":true}'); }, destroy: () => { if (!res.destroyed) res.destroy(); } }); return; }
  if (m.reply === 'slow-json') {                                     // 非流式慢响应：响应头 + 前半段先到，body 等测试放行
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":');
    held.push({ auth, res, end: () => { if (!res.destroyed) res.end('true}'); }, destroy: () => { if (!res.destroyed) res.destroy(); } });
    return;
  }
  if (m.reply === 'sse-hold') {                                      // SSE：已发 header + message_start，暂不发 message_stop
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n');
    held.push({ auth, res, end: () => { if (!res.destroyed) res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'); }, destroy: () => { if (!res.destroyed) res.destroy(); } });
    return;
  }
  if (m.reply === 'echo') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ len: text.length, sha: sha(text) })); return; }
  if (m.reply === 'err') { res.writeHead(m.status, { 'content-type': m.ct, ...(m.gzip ? { 'content-encoding': 'gzip' } : {}) }); res.end(m.body); return; }
  if (m.reply === 'gz' && (m.gzFirst || (m.gz429For && auth.endsWith(m.gz429For)))) { m.gzFirst = false; res.writeHead(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); res.end(zlib.gzipSync(JSON.stringify({ error: { type: 'upstream_error', message: '[2056] Token Plan 用量上限' } }))); return; }   // gzFirst：只对这次测试里第一个到的请求回（挑哪把 key 是随机的，撞上的那把熔断、换另一把成功）
  if (m.reply === 'cut') {                                           // 流式应答走到一半上游断开
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}\n\n');
    setTimeout(() => res.destroy(), 60);
    return;
  }
  if (m.slowKey && auth.endsWith(m.slowKey)) await delay(m.holdMs);
  res.setHeader('content-type', 'application/json');
  res.end('{"ok":true}');
});
mock.server.keepAliveTimeout = 600000;   // 假上游不要 5 秒就把空闲连接关了：不然一个阶段留下的 keep-alive 连接正好被关、下一个阶段复用它时会偶发 ECONNRESET（真实上游没这么短的 idle 超时）

// ---- 起停 ----
const base = { upstream: mock.url, port, retry_waits_ms: [], key_pool_file: sb.write('main.json', { keys: keysN(2), allow: ['client'] }), log_file: path.join(sb.dir, 'proxy.log'), ...adminConfig() };
let proc;
const boot = async (extra = {}, keys = 2, args) => {   // args = 交给代理副本的 node 参数（F 段传 --expose-gc + gc-hook，F5 量内存用）
  await proc?.stop(); hits.length = 0; held.length = 0;
  Object.assign(mode, { reply: 'ok', status: 500, body: 'x', ct: 'application/json', gzip: false, gz429For: '', gzFirst: false, slowKey: '', holdMs: 0, split: 0 });
  sb.write('main.json', { keys: keysN(keys), allow: ['client'] });
  sb.write('relay-proxy.config.json', { ...base, ...extra });
  proc = await startProxy(sb.script, relay, args ? { args } : {});
};
const H = async () => (await health(relay)).resources;
const settled = r => r.inFlight === 0 && r.queued === 0 && r.buffered === 0;
const untilSettled = (ms = 8000) => waitUntil(async () => { const r = await H(); return settled(r) && r; }, { timeoutMs: ms, stepMs: 40 });
const msg = (model = 'glm-5.4') => JSON.stringify({ model, max_tokens: 16, messages: FRESH });
const size = bytes => { const h = msg(); return h.slice(0, -1) + ',"pad":"' + 'p'.repeat(Math.max(0, bytes - h.length - 9)) + '"}'; };   // 正好 bytes 字节的请求体
const recent = async () => (await (await fetch(relay + '/__dashboard?json=1', { headers: { ...ADMIN, connection: 'close' } })).json()).recent;
const resetCool = () => fetch(relay + '/__dashboard?reset=1', { method: 'POST', headers: { 'content-type': 'application/json', ...ADMIN }, body: '{}' });
const tag = (name, p) => { const q = p.then(x => x, e => { console.log('REQ-FAIL', name, e.cause?.code || e.cause?.message || e.name || e.message); throw e; }); q.catch(() => {}); return q; };   // 悬着的请求：失败时先打个招呼（不然是未处理的拒绝）
const wave = (n, raw) => Promise.all(Array.from({ length: n }, () => call(relay, null, { raw: raw ?? msg() })));
// 原样发一个 HTTP 请求到代理（可以不声明长度、分块写、中途断开）
const open = (headers = {}, path = '/v1/messages?beta=true', agent = false) => {   // 默认每次一条新连接（Connection: close），不和别的请求共用连接池
  const r = http.request({ host: '127.0.0.1', port, method: 'POST', path, agent, headers: { 'content-type': 'application/json', authorization: 'Bearer client', ...headers } });
  const s = { req: r, status: 0, headers: {}, chunks: [], err: '' };
  s.done = new Promise(resolve => {
    r.on('response', x => { s.status = x.statusCode; s.headers = x.headers; x.on('data', c => s.chunks.push(c)); x.on('end', () => resolve(s)); x.on('aborted', () => resolve(s)); x.on('error', () => resolve(s)); });
    r.on('error', e => { s.err = e.code || e.message; resolve(s); });
  });
  s.buf = () => Buffer.concat(s.chunks);
  s.text = () => s.buf().toString('utf8');
  return s;
};
const t = { n: 0 };
const ok = (cond, what) => { t.n++; assert.ok(cond, what); };
const eq = (a, b, what) => { t.n++; assert.deepStrictEqual(a, b, what); };
let failed = false;
try {
  // ================= A 请求体上限 =================
  console.log('=== A ===');
  await boot({ max_request_bytes: 300000, upload_idle_timeout_ms: 1200 });
  const a0 = await H();
  eq([a0.maxBuffered, a0.maxQueued], [BUDGET, 128], 'A0 默认预算：Buffer 512 MiB、每个上游的队列上限 128');
  const a2 = await call(relay, { model: 'glm-5.4', messages: FRESH, pad: 'p'.repeat(200000) });
  ok(a2.status === 200 && hits.length === 1, 'A2 没超上限的请求照常转发（200，上游收到 1 次）');
  const chunk = Buffer.alloc(64 * KiB, 112);
  const FULL413 = /request_too_large.*max_request_bytes \(300000 bytes\)"\}\}$/;   // 413 的应答体收全了才算
  const oversize = async agent => {                           // 一个超限的分块上传：写到出现应答为止（不声明长度）
    const x = open(undefined, undefined, agent);
    for (let i = 0; i < 12 && !x.status && !x.err; i++) { if (!x.req.write(chunk)) await Promise.race([delay(200), new Promise(res => x.req.once('drain', res))]); }
    x.req.end();
    await Promise.race([x.done, delay(4000)]);
    return x;
  };
  const agent1 = new http.Agent({ keepAlive: true, maxSockets: 1 });   // A1 这条连接专用；后面 A9 要看代理会不会把它断开
  const a1 = open({ 'content-length': '300001' }, undefined, agent1);
  a1.req.flushHeaders();                                    // 只发请求头：代理一看声明的长度就回 413，不等请求体
  await delay(400);
  a1.req.end(); await a1.done;
  const after1 = await untilSettled();
  eq([a1.status, JSON.parse(a1.text()).error.type, a1.headers.connection, hits.length, after1.rejected.tooLarge, settled(after1)], [413, 'request_too_large', 'keep-alive', 1, 1, true], 'A1 声明的长度超过上限（300001 > 300000）：不等上传、回 413（连接不关 —— 16h 是 Connection: close，客户端可能拿不到这个 413）；没打到上游；不留槽位 / Buffer');
  const a3 = await call(relay, null, { raw: size(300000) });
  ok(a3.status === 200 && hits.at(-1).bytes === 300000, 'A3 正好等于上限（300000 字节）的请求照常转发，上游收到完整的 300000 字节');
  const n4 = hits.length, a4 = await oversize();                       // 不声明长度 = 分块上传
  const after4 = await untilSettled();
  eq([a4.status, JSON.parse(a4.text()).error.type, hits.length - n4, after4.rejected.tooLarge, settled(after4)], [413, 'request_too_large', 0, 2, true], 'A4 不声明长度、分块上传：实际字节一超过上限就回 413，剩下的丢掉；没打到上游；不留槽位 / Buffer');
  const a4b = [];
  for (let i = 0; i < 8; i++) a4b.push(await oversize());     // 客户端一直在往这条连接上写：413 不能被"带着没读走的数据关连接"弄丢
  ok(a4b.every(x => x.status === 413 && FULL413.test(x.text()) && !x.err) && (await H()).rejected.tooLarge === 10, 'A4b 接着再来 8 个超限的分块上传：每个都完整拿到 413 的应答体（一个都没被连接复位弄丢）');
  const a5 = open();                                               // 上传到一半客户端断开（分块上传、不声明长度：读完再发的那条路）
  a5.req.write(chunk); a5.req.write(chunk);
  await delay(150);
  a5.req.destroy();
  await delay(300);
  ok(settled(await untilSettled()), 'A5 上传到一半客户端断开（还没超过上限）：不留槽位 / Buffer（在途、排队、留存的字节都回到 0）');
  const a5b = open({ 'content-length': '250000' });               // 同上，边收边压边发那条路（大请求边收边往上游发）
  a5b.req.write(chunk);
  await delay(150);
  a5b.req.destroy();
  await delay(400);
  ok(settled(await untilSettled()), 'A5b 边收边压边发的请求上传到一半客户端断开：不留槽位 / Buffer，也不留半截的上游发送');
  const a6 = open({ 'content-length': '300000' });                 // 上传卡住
  a6.req.write(chunk);
  const t6 = Date.now();
  await Promise.race([a6.done, delay(5000)]);
  a6.req.destroy();
  const after6 = await untilSettled(), d6 = Date.now() - t6;
  eq([a6.status, JSON.parse(a6.text()).error.type, d6 >= 1100, d6 < 4500, settled(after6)], [408, 'timeout_error', true, true, true], 'A6 上传没有进展超过 upload_idle_timeout_ms（1.2 秒）：408 + 说明；不留槽位 / Buffer');
  const agentA = new http.Agent({ keepAlive: true, maxSockets: 1 }), n8 = hits.length;   // 专门的一条 keep-alive 连接
  const a8a = await oversize(agentA), a8b = open({ 'content-length': String(Buffer.byteLength(msg())) }, undefined, agentA);
  a8b.req.end(msg()); await a8b.done;
  ok(a8a.status === 413 && FULL413.test(a8a.text()) && a8b.status === 200 && hits.length - n8 === 1 && hits.at(-1).bytes === Buffer.byteLength(msg()), 'A8 同一条 keep-alive 连接：前一个超限（413，客户端把剩下的也发完了）之后，后一个正常请求照常到达代理、照常转发（200）');
  agentA.destroy();
  const files = fs.readdirSync(sb.dir).filter(f => !/^(proxy\.mjs|proxy\.log|relay-proxy\.config\.json|main\.json|core|data)$/.test(f));   // data/ = 2026-12-29a 起 chat SQLite 目录，不是请求体临时文件
  const after7 = await untilSettled();
  eq(files, [], 'A7 整个过程代理没有写任何临时文件（请求体只放内存）');
  const after9 = await waitUntil(async () => { const r = await H(); return r.rejected.drainStall === 1 && settled(r) && r; }, { timeoutMs: 4000 });
  ok(!!after9 && after7.rejected.drainStall <= 1, 'A9 A1 那条 keep-alive 连接只发了请求头：拿到 413 之后 1.2 秒内没有再发数据，代理断开了它（不停留半截请求占着 socket）；计数回到 0');
  agent1.destroy();

  // ================= B 排队 =================
  console.log('=== B ===');
  await boot({ max_concurrent: 1, max_queued: 2, queue_timeout_ms: 1500 });
  mode.reply = 'hold';
  const q1 = tag('q1', call(relay, { model: 'glm-5.4', messages: FRESH }));
  await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
  const q2 = tag('q2', call(relay, { model: 'glm-5.4', messages: FRESH })), q3 = tag('q3', call(relay, { model: 'glm-5.4', messages: FRESH }));
  await waitUntil(async () => (await H()).queued === 2, { timeoutMs: 5000 });
  const q4 = await call(relay, { model: 'glm-5.4', messages: FRESH });
  ok(held.length === 1 && (await H()).inFlight === 1, 'B1 上游只有 1 个并发槽：第 1 个请求占着（上游收着它、先不应答），后面两个在排队');
  eq([q4.status, q4.json?.error?.type, Number(q4.headers.get('retry-after')) > 0, (await H()).rejected.queue, held.length], [503, 'overloaded_error', true, 1, 1], 'B2 队列已满（上限 2）：第 4 个请求立刻 503 overloaded_error + Retry-After，不排队、不打上游、不占用正在进行的请求');
  const [a2r, a3r] = await Promise.all([q2, q3]);
  ok(a2r.status === 503 && a3r.status === 503 && a2r.json?.error?.type === 'overloaded_error' && Number(a2r.headers.get('retry-after')) >= 1 && (await H()).rejected.queueTimeout === 2 && held.length === 1, 'B3 排队的两个等了 1.5 秒还没轮到：503 + Retry-After（上游那头一个都没多收）');
  eq([(await H()).queued, held.length], [0, 1], 'B3b 排队的两个都走了，队列空了；占着槽的那个还在上游手里');
  held.shift().end();
  eq([(await q1).status, settled(await untilSettled())], [200, true], 'B4 放行以后占着槽的那个请求正常应答；队列空了，计数回到 0');
  const p1 = tag('p1', call(relay, { model: 'glm-5.4', messages: FRESH }));
  await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
  const body1 = msg();
  const p2 = open({ 'content-length': String(Buffer.byteLength(body1)) }), p3 = open({ 'content-length': String(Buffer.byteLength(body1)) });
  p2.req.end(body1); p3.req.end(body1);
  await waitUntil(async () => (await H()).queued === 2, { timeoutMs: 5000 });
  p3.req.destroy();                                                  // 排队中的请求：客户端断开
  await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 5000 });
  ok(held.length === 1 && (await H()).inFlight === 1, 'B5 排队中的请求客户端断开：从队列里撤掉（2 → 1），槽位和上游那头不受影响');
  held.shift().end();
  await waitUntil(() => held.length === 1, { timeoutMs: 3000 });   // 占着的那个结束以后，排队剩下的那个接上槽位发往上游（假上游还是压着不应答）
  held.shift().end();
  const [b1, b2] = await Promise.all([p1, p2.done]);
  ok(b1.status === 200 && b2.status === 200 && settled(await untilSettled()), 'B6 剩下的两个都正常应答；计数回到 0');

  // ================= C Buffer 预算 =================
  console.log('=== C ===');
  // 两轮：不压缩（请求体读完再发）和边收边压边发（upstream_gzip_level ≥ 1 的大请求）。被预算拒绝的请求都是"上传到一半"被拒的，两种收法都要过一遍。
  // 被拒之后这条连接必须还能用：客户端会按 keep-alive 复用它发下一个请求，那个请求要照常到达代理、照常应答（不能停在"请求体读到一半"的连接上）。
  // 被拒之后客户端不再发了：过 upload_idle_timeout_ms 就断开（不留半截请求占着 socket）。专门开一条 keep-alive 连接：一个 agent 只许 1 个 socket，请求一定落在同一条连接上
  const ka = new http.Agent({ keepAlive: true, maxSockets: 1 }), UA = 'claude-cli/2.1.347 (external, cli)';
  const keep = (raw, timeoutMs = 8000) => new Promise(resolve => {
    const t = Date.now(), r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages?beta=true', agent: ka, headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'content-length': String(Buffer.byteLength(raw)), 'user-agent': UA } }, res => {
      const cs = []; res.on('data', c => cs.push(c)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(cs).toString('utf8'), headers: res.headers, ms: Date.now() - t }));
      res.on('aborted', () => resolve({ status: res.statusCode, aborted: true, ms: Date.now() - t }));
    });
    r.on('error', e => resolve({ err: e.code || e.message, ms: Date.now() - t }));
    r.setTimeout(timeoutMs, () => r.destroy(Object.assign(new Error('client-timeout'), { code: 'client-timeout' })));
    r.end(raw);
  });
  const within = (p, ms) => Promise.race([p.then(() => true, () => true), delay(ms).then(() => false)]);   // 在 ms 内完成 → true
  // 一条裸 TCP 连接（想发多少发多少、想停就停）：请求头已经写了一半，剩下的是 content-length / transfer-encoding 和请求体
  const rawSock = async () => {
    const s = net.connect({ host: '127.0.0.1', port }), o = { s, got: [], err: '', closed: false };
    s.on('data', c => o.got.push(c)); s.on('error', e => { o.err = e.code || e.message; });
    o.closedP = new Promise(res => s.once('close', () => { o.closed = true; res(true); }));
    await once(s, 'connect');
    s.write('POST /v1/messages?beta=true HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\nauthorization: Bearer client\r\nuser-agent: ' + UA + '\r\n');
    o.text = () => Buffer.concat(o.got).toString('utf8');
    return o;
  };
  const REJECTED = /overloaded \(budget\); retry later"\}\}/;   // 预算拒绝的 503 应答体（收全了才算）
  for (const [gz, name] of [[0, '不压缩'], [1, '边收边压边发']]) {
    await boot({ max_concurrent: 1, max_buffered_bytes: 1048576, max_request_bytes: 900000, upstream_gzip_level: gz, upload_idle_timeout_ms: 1000 });
    mode.reply = 'hold';
    const c1 = tag(`c1-${gz}`, call(relay, null, { raw: size(700000) }));
    await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
    const tc = Date.now(), c2 = await call(relay, null, { raw: size(700000) }), dc = Date.now() - tc;
    ok(held.length === 1 && c2.status === 503 && c2.json?.error?.type === 'overloaded_error' && Number(c2.headers.get('retry-after')) > 0 && dc < 3000 && (await H()).rejected.budget === 1, `C1（${name}）预算 1 MiB：第 1 个请求（700000 字节，在途、留着可重试的请求体）占着；第 2 个再放 700000 就超了 → 立刻 503 overloaded_error + Retry-After（${dc} 毫秒：它这时还在排队等并发槽，照样马上拒），没排进队列也没打到上游`);
    const c3 = tag(`c3-${gz}`, call(relay, null, { raw: size(300000) }));
    await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 5000 });
    const heldBytes = (await H()).buffered;
    ok(heldBytes > 990000 && heldBytes <= 1048576 && held.length === 1, `C2（${name}）排队的请求体也记账：此刻留住 ${heldBytes} 字节（700000 + 300000，带一点开销），不超过预算 1 MiB`);
    held.shift().end();                                     // 放行第 1 个：排队的那个接上槽位发往上游
    await waitUntil(() => held.length === 1, { timeoutMs: 3000 });
    held.shift().end();
    const [r1, r3] = await Promise.all([c1, c3]);
    ok(r1.status === 200 && r3.status === 200, `C3（${name}）放行以后两个请求都正常应答`);
    const cEnd = await untilSettled();
    ok(settled(cEnd) && cEnd.peakBuffered <= 1048576, `C4（${name}）结束后留存的字节回到 0；整个过程峰值 ${cEnd.peakBuffered} ≤ 预算`);
    // ---- 被拒之后，同一条 keep-alive 连接上的下一个请求 ----
    const h1 = tag(`c5h-${gz}`, call(relay, null, { raw: size(700000) }));
    await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
    const k1 = await keep(size(700000));
    ok(k1.status === 503 && /"overloaded_error"/.test(k1.text) && k1.ms < 3000, `C5（${name}）同一条 keep-alive 连接：第 1 个请求（700000 字节）被预算拒绝，拿到 503 overloaded_error（${k1.ms} 毫秒）`);
    const k2 = keep(msg());
    const k2in = await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000 });
    ok(!!k2in && held.length === 1, `C6（${name}）紧接着在这条连接上发第 2 个（小请求）：照常到达代理、排进队列（没有被一条停在"请求体读到一半"的连接吞掉）`);
    held.shift().end();
    await waitUntil(() => held.length === 1, { timeoutMs: 3000 });   // 第 1 个放行：排队的那个接上槽位
    held.shift().end();
    const r2 = await k2;
    ok(r2.status === 200 && r2.ms < 8000, `C7（${name}）第 2 个请求照常应答（200）`);
    const h3 = tag(`c8h-${gz}`, call(relay, null, { raw: size(700000) }));
    await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
    const k3 = keep(size(300000));
    const k3in = await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000 });
    ok(!!k3in, `C8（${name}）第 3 个（300000 字节，放得进预算）也照常到达代理、排进队列`);
    held.shift().end();
    await waitUntil(() => held.length === 1, { timeoutMs: 3000 });
    held.shift().end();
    eq([(await h1).status, (await k3).status, (await h3).status], [200, 200, 200], `C9（${name}）这三个都正常应答`);
    eq([(await H()).rejected.budget, settled(await untilSettled())], [2, true], `C10（${name}）这一轮一共拒绝了 2 个；结束后并发槽、队列、留存的字节全部放掉`);
    // ---- 被拒之后客户端不再发了：过了 upload_idle_timeout_ms（这里 1 秒）代理主动断开这条连接 ----
    const h4 = tag(`c11h-${gz}`, call(relay, null, { raw: size(700000) }));
    await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
    const k4 = await rawSock();
    k4.s.write('content-length: 700000\r\n\r\n' + size(700000).slice(0, 400000));   // 发到 40 万字节就停手（预算在第 35 万字节左右就用完了）
    const got4 = await waitUntil(() => REJECTED.test(k4.text()), { timeoutMs: 3000 });
    const t4 = Date.now(), closed4 = await within(k4.closedP, 5000), d4 = Date.now() - t4;
    ok(got4 && closed4 && d4 >= 700 && d4 < 4500 && (await H()).rejected.drainStall === 1, `C11（${name}）被拒之后剩下的请求体不再发了：${closed4 ? d4 + ' 毫秒后' : '没有'}断开这条连接（upload_idle_timeout_ms = 1 秒；不留半截请求占着 socket）`);
    ok((await H()).buffered === 700000 && held.length === 1, `C12（${name}）被拒的请求留住的字节在它拿到 503 的时候就已经放掉：此刻只剩占着槽的那个（700000 字节）`);
    k4.s.destroy();
    held.shift().end(); await h4;
    ok(settled(await untilSettled()), `C13（${name}）计数回到 0`);
    // ---- 被拒之后客户端接着发：剩下的（比单请求上限还多）有多少丢多少 —— 不存、不占预算、不算新的超限；发完之后这条连接照常可用 ----
    const h5 = tag(`c14h-${gz}`, call(relay, null, { raw: size(700000) }));
    await waitUntil(() => held.length === 1, { timeoutMs: 5000 });
    const k5 = await rawSock(), chunk5 = Buffer.alloc(64 * KiB, 112), piece5 = chunk5.length.toString(16) + '\r\n' + chunk5.toString('latin1') + '\r\n', small5 = msg();
    let sent5 = 0;
    const more5 = n => { for (let i = 0; i < n && !k5.closed; i++) { k5.s.write(piece5); sent5 += chunk5.length; } };
    k5.s.write('transfer-encoding: chunked\r\n\r\n');
    more5(11);                                              // 约 70 万字节：一定越过预算（第 35 万字节左右就被拒）
    const got5 = await waitUntil(() => REJECTED.test(k5.text()), { timeoutMs: 3000 });
    const before5 = sent5;
    more5(40); k5.s.write('0\r\n\r\n');                     // 被拒之后接着发（再发 2.5 MiB，比单请求上限 900000 字节还多），然后正常收尾
    const next5 = 'POST /v1/messages?beta=true HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\nauthorization: Bearer client\r\nuser-agent: ' + UA + '\r\ncontent-length: ' + Buffer.byteLength(small5) + '\r\n\r\n' + small5;
    held.shift().end(); await h5;                           // 占着槽的那个先放行，这条连接上的下一个请求才有槽
    k5.got.length = 0; k5.s.write(next5);                   // 紧跟着在同一条连接上发下一个请求
    const gotNext5 = await waitUntil(() => held.length === 1, { timeoutMs: 3000 });   // 到了上游（假上游压着先不应答）
    held.shift().end();
    const got2005 = await waitUntil(() => /^HTTP\/1\.1 200 OK\r\n/.test(k5.text()) && /"ok":true}/.test(k5.text()), { timeoutMs: 3000 }), r5 = await H();
    ok(got5 && gotNext5 && got2005 && !k5.closed && sent5 - before5 > 900000 && r5.rejected.tooLarge === 0 && r5.rejected.budget === 4, `C15（${name}）被拒之后客户端接着发：被拒之后又发了 ${((sent5 - before5) / KiB) | 0} KiB（比单请求上限 900000 字节还多），全部丢掉 —— 不存、不算新的超限请求；客户端发完之后，紧接着在同一条连接上发的下一个请求照常到达代理、照常转发（200）`);
    ok(r5.buffered === 0 && settled(await untilSettled()), `C16（${name}）丢掉的字节不占预算：占着槽的那个结束后留存的字节回到 0`);
    k5.s.destroy();
    ok(settled(await untilSettled()), `C17（${name}）计数回到 0`);
  }
  ka.destroy();

  // ================= D 重试预算 =================
  console.log('=== D ===');
  await boot({ retry_waits_ms: [300, 300, 300], retry_budget_ms: 700, max_attempts: 12, key_probes_per_level: 6 });
  const hRetry = await health(relay);
  eq([hRetry.retry.maxAttempts, hRetry.retry.budgetMs], [12, 700], 'D0 健康检查里能看到重试预算（max_attempts 12、retry_budget_ms 700）');
  Object.assign(mode, { reply: 'err', status: 403, body: '{"error":{"message":"concurrent limit reached, please retry later"}}' });
  const td = Date.now(), d1 = await call(relay, { model: 'glm-5.4', messages: FRESH }), dd = Date.now() - td;
  ok(d1.status === 429 && d1.json?.error?.type === 'rate_limit_error' && d1.headers.get('retry-after') === '15' && d1.headers.get('x-relay-proxy') === 'concurrent-limit-exhausted' && hits.length === 3 && dd >= 550 && dd < 2500, `D1 403 并发限流一直不放过：按退避序列重试，但总时长到 retry_budget_ms（700）就停 —— 打了上游 3 次（0 / 300 / 600 毫秒）、用时 ${dd} 毫秒；P1-03 起最终归一为 429 rate_limit_error（不再把原始 403 交回）`);
  await boot({ max_attempts: 4 }, 6);
  Object.assign(mode, { reply: 'err', status: 401, body: '{"error":{"message":"invalid key"}}' });
  const d2 = await call(relay, { model: 'glm-5.4', messages: FRESH });
  ok(d2.status === 401 && hits.length === 4 && new Set(hits.map(h => h.auth)).size === 4, 'D2 6 把 key 都回 401、max_attempts = 4：一个请求最多打 4 次（换了 4 把不同的 key），然后 401 交回');
  await boot({}, 20);
  Object.assign(mode, { reply: 'err', status: 401, body: '{"error":{"message":"invalid key"}}' });
  const d3 = await call(relay, { model: 'glm-5.4', messages: FRESH }), rec3 = await recent();
  ok(d3.status === 401 && hits.length === 12, 'D3 20 把 key 都回 401、默认 max_attempts = 12：一个请求总共打 12 次（换 key 不重置总次数）');
  eq([rec3[0].status, rec3[0].attempts, rec3[0].outcome], [401, 12, ''], 'D3b 最近记录：这条请求的状态码 401、尝试次数 = 12（结果一栏是空：非流式的失败应答按状态码记，不算流里的 error）');
  { const t = (await health(relay)).tele; eq([t.requests, t.attempts, t.amplification, t.failures, t.failedAttempts, t.switches], [1, 12, 12, { 'key-invalid': 12 }, 12, 1], 'D3c 遥测按"请求"和"尝试"分开数：这一条请求打了 12 次上游（放大倍数 12），12 次都是 key 无效，换过 1 次 key'); }
  mode.reply = 'cut';
  const nCut = hits.length, d4 = open({ 'content-length': String(Buffer.byteLength(msg())) });   // fetch 遇到半截应答直接抛错，这里用原始连接把收到的那一半留下来
  d4.req.end(msg());
  await d4.done;
  const rec4 = await recent();
  ok(d4.status === 200 && hits.length - nCut === 1 && /message_start/.test(d4.text()) && !/message_stop/.test(d4.text()) && rec4[0].status === 499 && rec4[0].outcome === 'incomplete' && (await health(relay)).tele.sse.incomplete === 1, 'D4 流式应答已经开始（200、发了一部分）之后上游断开：原样交给客户端，不重放（上游只收到 1 次）；记录为 499（流被中断）、结果 = 不完整，遥测的断流数 +1');
  const dEnd = await untilSettled();
  ok(settled(dEnd) && dEnd.endpoints.every(e => e.inFlight === 0 && e.queued === 0), 'D5 这些失败 / 重试之后并发槽、队列、Buffer 全部放掉');

  // ================= E 整池额度耗尽 + 50 并发 =================
  console.log('=== E ===');
  await boot({ fallback_cooldown_ms: 600000, fallback_probe_ms: 2500, key_probes_per_level: 6, fallback_error_pattern: '2056|Token Plan' }, 3);
  Object.assign(mode, { reply: 'err', status: 429, body: '[2056] Token Plan 用量上限' });
  const w1 = await wave(50);
  ok(w1.every(x => x.status === 429) && hits.length >= 3 && hits.length <= 150, `E1 3 把 key 都报额度用尽、50 个并发：都拿到 429；这一波打到上游 ${hits.length} 次（每个请求最多把 3 把 key 各试一次；先到的请求把 key 熔断之后，后到的请求直接把最近一次的 429 带回，不再打卡上游）`);
  { const fo = (await health(relay)).fallbackOpen['glm-5.4']; ok(fo && fo.skip.includes('glm-5.4') && !!fo.until, 'E1b 三把 key × glm-5.4 都在熔断里（健康检查的 fallbackOpen 里 glm-5.4 整级跳过、写着恢复时间）'); }
  const nE2 = hits.length, w2 = await wave(50);
  ok(w2.every(x => x.status === 429 && Number(x.headers.get('retry-after')) > 0) && hits.length === nE2, 'E2 紧接着再来 50 个：冷却期间打到上游的请求数 = 0，都直接拿到最近一次的 429 + Retry-After（没有强制请求风暴）');
  await delay(2700);                                                 // 过了回探间隔（2.5 秒）
  mode.reply = 'hold';
  const nE3 = hits.length;
  let done3 = 0;
  const w3p = Promise.all(Array.from({ length: 10 }, (_, i) => tag('e3-' + i, call(relay, { model: 'glm-5.4', messages: FRESH })).then(x => { done3++; return x; }, e => { done3++; throw e; })));
  await waitUntil(() => done3 >= 9, { timeoutMs: 5000 });
  ok(done3 === 9 && held.length === 1 && hits.length - nE3 === 1, 'E3 过了回探间隔再来 10 个并发：只放 1 个回去探（half-open：同一模型同一时刻只放一个），其余 9 个在它出结果之前不打卡上游');
  held.shift().end();
  const w3 = await w3p, s3 = w3.map(x => x.status);
  ok(s3.filter(s => s === 200).length === 1 && s3.filter(s => s === 429).length === 9 && hits.length - nE3 === 1, 'E3b 回探那一个成功（200）；另外 9 个是 429');
  mode.reply = 'ok';
  ok((await call(relay, { model: 'glm-5.4', messages: FRESH })).status === 200, 'E4 回探成功以后，下一个请求直接用恢复的那把 key（200）');
  ok(settled(await untilSettled()), 'E5 计数回到 0');

  // ================= F 50 / 100 并发 × 5MiB =================
  console.log('=== F ===');
  const gh = gcHook(sb.dir);                             // F 段的代理副本带 --expose-gc 和 gc-hook.cjs（夹具里）：F5 强制 GC 之后量活着的堆 / ArrayBuffer
  await boot({ max_concurrent: 0, upstream_gzip_level: 1 }, 2, gh.args);
  mode.reply = 'echo';
  const b5 = size(5 * MiB), s5 = sha(b5), rss0 = (await H()).rss, m0 = await gh.gc(relay);
  const f1 = await wave(50, b5), f1r = await untilSettled();
  ok(f1.every(x => x.status === 200 && x.json?.sha === s5 && x.json?.len === 5 * MiB) && f1r.peakBuffered <= BUDGET, `F1 50 并发 × 5 MiB：全部 200、上游收到的内容逐字节一致（sha 相同）；留住的 Buffer 峰值 ${f1r.peakBuffered} ≤ 预算 ${f1r.maxBuffered}；结束后计数回到 0`);
  const rss1 = (await H()).rss, m1 = await gh.gc(relay);
  // 100 并发 × 5 MiB、上游压着不应答：全部留在内存里（约 500 MiB）
  mode.reply = 'hold';
  let done2 = 0, got2 = 0;
  const f2p = Promise.all(Array.from({ length: 100 }, (_, i) => tag('f2-' + i, call(relay, null, { raw: b5 })).then(x => { done2++; return x; }, e => { done2++; throw e; })));
  await waitUntil(() => held.length + done2 >= 100, { timeoutMs: 30000, stepMs: 50 });
  const f2m = await H();
  got2 = held.length;
  for (const h of held.splice(0)) h.end();
  const f2 = await f2p, c = (list, s) => list.filter(x => x.status === s).length;
  ok(c(f2, 200) + c(f2, 503) === 100 && f2m.peakBuffered <= BUDGET && f2m.peakBuffered > 400 * MiB && f2m.buffered <= BUDGET, `F2 100 并发 × 5 MiB、上游压着不应答：每个请求要么 200 要么 503（没有挂死）；留住的 Buffer 峰值 ${f2m.peakBuffered} 没有越过预算（上游压着 ${got2} 个、立刻拒绝 ${c(f2, 503)} 个）`);
  ok(f2.filter(x => x.status === 503).every(x => x.json?.error?.type === 'overloaded_error' && Number(x.headers.get('retry-after')) > 0) && settled(await untilSettled(15000)), 'F2b 被拒绝的都是 503 overloaded_error + Retry-After；结束后计数回到 0');
  // 100 × 6 MiB 一定超预算（600 MiB > 512 MiB）：超出的明确拒绝，正在进行的照常完成
  const b6 = size(6 * MiB);
  let done3f = 0;
  mode.reply = 'hold';
  const f3p = Promise.all(Array.from({ length: 100 }, (_, i) => tag('f3-' + i, call(relay, null, { raw: b6 })).then(x => { done3f++; return x; }, e => { done3f++; throw e; })));
  await waitUntil(() => held.length + done3f >= 100, { timeoutMs: 30000, stepMs: 50 });
  const f3m = await H();
  for (const h of held.splice(0)) h.end();
  const f3 = await f3p;
  const rss3 = (await H()).rss, m3 = await gh.gc(relay);
  ok(c(f3, 503) > 0 && c(f3, 503) + c(f3, 200) === 100 && f3.filter(x => x.status === 503).every(x => x.json?.error?.type === 'overloaded_error') && f3m.peakBuffered <= BUDGET && f3m.rejected.budget >= c(f3, 503), `F3 100 并发 × 6 MiB（600 MiB > 预算 512 MiB）：超出的 ${c(f3, 503)} 个明确拒绝（503 overloaded），其余 ${c(f3, 200)} 个照常完成；峰值 ${f3m.peakBuffered} 仍不超过预算`);
  const f3e = await untilSettled(15000);
  ok(settled(f3e) && f3e.peakBuffered <= BUDGET, `F4 三波大请求（50 × 5、100 × 5、100 × 6 MiB，一共 1.7 GiB 的请求体）之后计数回到 0，整个过程峰值 ${f3e.peakBuffered} ≤ 预算`);
  // 再看内存（2026-12-17e 改了量法，把三件事分开）：
  //   ① 真实泄漏 —— 请求都结束以后还活着的对象 / Buffer：强制 GC 两遍以后量 heapUsed / arrayBuffers。它们只反映"还活着的"，和 GC 什么时候跑、分配器还不还内存给操作系统无关，
  //      所以在哪个平台上都是同一个结论（本机实测 17d 代码跑三轮共约 4.6 GiB 请求体：存活堆 9 → 10 MiB、ArrayBuffer 0.3 MiB 不变）；
  //   ② 临时对象 —— 请求在途时留着的那一份：F1 / F2 / F4 量过峰值 ≤ 预算；
  //   ③ GC 时机和分配器保留内存 —— 不强制 GC 的 RSS（健康检查里的 resources.rss）。实测它随 GC 时机在很大范围里波动（同一份代码同一轮负载，三波大请求之后 614–673 MiB、
  //      回环之后 298–335 MiB），所以它不能当"有没有泄漏"的判据；只拿它排除"随流量线性增长"：回环那一波和第一波是同一个负载（50 × 5 MiB），中间隔了约 1.5 GiB 的请求体。
  const M = n => (n / MiB).toFixed(1);
  mode.reply = 'echo';
  const f5 = await wave(50, b5), f5e = await untilSettled(15000);
  await delay(1500);
  const rss2 = (await H()).rss, m5 = await gh.gc(relay), slack = 32 * MiB;
  console.log(`F5 内存（MiB）：不 GC 的 RSS —— 起点 ${M(rss0)}、第一波之后 ${M(rss1)}、三波大请求之后 ${M(rss3)}、回环之后 ${M(rss2)}；强制 GC 之后还活着的 堆 / ArrayBuffer —— 起点 ${M(m0.heapUsed)} / ${M(m0.arrayBuffers)}，第一波之后 ${M(m1.heapUsed)} / ${M(m1.arrayBuffers)}，三波之后 ${M(m3.heapUsed)} / ${M(m3.arrayBuffers)}，回环之后 ${M(m5.heapUsed)} / ${M(m5.arrayBuffers)}`);
  ok(f5.every(x => x.status === 200 && x.json?.sha === s5) && settled(f5e), 'F5 紧接着又来一波 50 × 5 MiB 照常 200；结束后计数回到 0');
  ok([m1, m3, m5].every(m => m.arrayBuffers <= m0.arrayBuffers + slack && m.heapUsed <= m0.heapUsed + slack), `F5a 没有真实泄漏：第一波之后、三波大请求之后（约 1.7 GiB 的请求体）、回环之后各强制 GC 两遍，还活着的 ArrayBuffer / 堆 = ${[m1, m3, m5].map(m => M(m.arrayBuffers) + ' / ' + M(m.heapUsed)).join('、')} MiB，都不超过起点（${M(m0.arrayBuffers)} / ${M(m0.heapUsed)} MiB）+ 32 MiB（32 MiB = 6 个 5 MiB 的请求体：只要有一个请求体在请求结束以后还被留着就过不了）`);
  ok(rss2 <= Math.max(rss1, rss0) + BUDGET, `F5b 常驻内存不随请求量线性增长：回环那一波之后不强制 GC 的 RSS ${M(rss2)} MiB，没有比第一波之后（${M(rss1)} MiB）多出一个预算（512 MiB）—— 两波是同一个负载，中间隔了约 1.5 GiB 的请求体；三波大请求之后曾经到过 ${M(rss3)} MiB（临时对象 + 分配器留着的那部分，不是泄漏，见 F5a）`);
  // ================= G 上游错误应答：有界读取、压缩错误体 =================
  console.log('=== G ===');
  await boot({ fallback_error_pattern: '2056|Token Plan' });
  Object.assign(mode, { reply: 'err', status: 429, body: 'q'.repeat(300 * KiB) });
  const g1 = await call(relay, { model: 'glm-5.4', messages: FRESH });
  ok(g1.status === 429 && Buffer.byteLength(g1.text) === 65536, `G1 上游 429 的应答体有 300 KiB：代理只读有界的 64 KiB（交给客户端 ${Buffer.byteLength(g1.text)} 字节），不无限收`);
  Object.assign(mode, { reply: 'gz', gzFirst: true });   // 第一个请求（不管撞上哪把 key）收到压缩过的额度 429；同一个请求换另一把 key 成功
  const nG = hits.length, g2 = await call(relay, { model: 'glm-5.4', messages: FRESH }), rg = await recent();
  ok(g2.status === 200 && hits.length - nG === 2 && hits[nG].auth !== hits[nG + 1].auth, 'G2 上游 429 的错误体是 gzip 压缩过的：有界解开、认出是额度错误 → 这把 key × 这个模型熔断、同一个请求换下一把 key 成功');
  ok(/额度错误 2056/.test(rg[0].reason) && rg[0].switches >= 1, 'G2b 最近记录里写着「额度错误 2056」、换了 key');
  // 解压之后超过 64 KiB 的（像个小炸弹）：不硬解，原样带着原编码透传；不把它当额度错误、不熔断 key
  const bomb = zlib.gzipSync(Buffer.from('b'.repeat(1024 * 1024)));
  Object.assign(mode, { reply: 'err', status: 429, body: bomb, ct: 'text/plain', gzip: true });
  const nG3 = hits.length, g3 = open({ 'content-length': String(Buffer.byteLength(msg())) });
  g3.req.end(msg());
  await g3.done;
  ok(g3.status === 429 && g3.headers['content-encoding'] === 'gzip' && g3.buf().equals(bomb) && zlib.gunzipSync(g3.buf()).length === 1024 * 1024 && hits.length - nG3 === 1, 'G3 上游 429 的错误体 gzip 解开会有 1 MiB（超过 64 KiB 的上限）：不硬解，字节和 Content-Encoding 原样透传（客户端自己能解开）；只打了上游 1 次');
  mode.reply = 'ok';
  ok((await call(relay, { model: 'glm-5.4', messages: FRESH })).status === 200, 'G4 没认出来的 429 不熔断 key：下一次请求照常 200');
  ok(settled(await untilSettled()), 'G5 计数回到 0');

  // ================= H 并发槽生命周期（2026-12-17c P1-01；C01 / C02） =================
  console.log('=== H ===');
  const state = async () => (await fetch(relay + '/__dashboard?json=1', { headers: { ...ADMIN, connection: 'close' } })).json();
  const activeEmpty = async () => { const c = (await state()).concurrency; return [Object.keys(c.models).length, Object.keys(c.keys).length, Object.keys(c.upstreams).length]; };
  await boot({ max_concurrent: 1 });
  mode.reply = 'sse-hold';
  {                                                       // C01：SSE 已经回了 header / message_start、还没 message_stop：槽位不能提前放
    const bodyA = msg(), a = open({ 'content-length': String(Buffer.byteLength(bodyA)) });
    a.req.end(bodyA);
    ok(!!(await waitUntil(() => a.status === 200 && /message_start/.test(a.text()), { timeoutMs: 3000, stepMs: 20 })), 'C01 SSE 请求 A 已经在客户端收到 header / message_start，上游还压着 message_stop');
    const bp = call(relay, { model: 'glm-5.4', messages: FRESH }); bp.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 20 })), 'C01b A 的流还没结束时，第二个请求 B 在排队（queued = 1）');
    const h1 = await H();
    eq([hits.length, h1.inFlight, h1.queued], [1, 1, 1], 'C01c B 还没发给上游（mock 只收到 A 的 1 个请求）；inFlight = 1、queued = 1');
    mode.reply = 'ok';
    held.shift().end();
    const [b] = await Promise.all([bp, a.done]);
    ok(a.status === 200 && /message_stop/.test(a.text()) && b.status === 200 && hits.length === 2, 'C01d A 收到 message_stop / 结束后，B 才获准发往上游并正常 200（mock 共 2 个请求）');
    ok(settled(await untilSettled()) && (await activeEmpty()).every(n => n === 0), 'C01e 结束后 inFlight = 0、queued = 0、active 集合无残留');
  }
  {                                                       // C02a：SSE 客户端 abort
    mode.reply = 'sse-hold';
    const ac = new AbortController(), cp = fetch(relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'user-agent': 'claude-cli/2.1.347 (external, cli)' }, body: msg() });
    cp.catch(() => {});
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'C02 SSE 流已经在上游开始输出');
    const r = await cp, reader = r.body.getReader(), first = await reader.read();
    eq([r.status, /message_start/.test(Buffer.from(first.value).toString()), (await H()).inFlight], [200, true, 1], 'C02b 客户端收到 header / message_start，槽位仍被 A 持有（inFlight = 1）');
    const old = held.shift();
    ac.abort(); await reader.cancel().catch(() => {}); await cp.catch(() => {});
    old.destroy(); await delay(120);
    ok(settled(await untilSettled()) && (await activeEmpty()).every(n => n === 0), 'C02c 客户端 abort 后：上游连接断开，槽位释放，inFlight = 0、active 无残留');
    mode.reply = 'hold';                                  // 释放恰好一次：只剩 1 个槽 → 后面一个占槽、一个排队
    const d1 = tag('c02-d', call(relay, { model: 'glm-5.4', messages: FRESH }));
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'C02d abort 之后新请求 D 拿到唯一的槽位');
    const e1 = tag('c02-e', call(relay, { model: 'glm-5.4', messages: FRESH }));
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'C02e 另一个请求 E 在排队（说明槽位没有被重复释放）');
    eq([(await H()).inFlight, (await H()).queued, held.length], [1, 1, 1], 'C02f 槽位仍只有 1 个：inFlight = 1、queued = 1、上游手里 1 个');
    mode.reply = 'ok'; held.shift().end();
    await Promise.all([d1, e1]);
    ok(settled(await untilSettled()) && (await activeEmpty()).every(n => n === 0), 'C02g D / E 完成后计数和 active 全部归零');
  }
  {                                                       // C02b：SSE 上游中途断开
    mode.reply = 'sse-hold';
    const bodyF = msg(), f = open({ 'content-length': String(Buffer.byteLength(bodyF)) });
    f.req.end(bodyF);
    ok(!!(await waitUntil(() => held.length === 1 && /message_start/.test(f.text()), { timeoutMs: 3000, stepMs: 10 })), 'C02h SSE 上游开始输出后中途断开');
    held.shift().destroy();
    await Promise.race([f.done, delay(2000)]);
    await delay(80);
    ok(f.status === 200 && /message_start/.test(f.text()) && settled(await untilSettled()) && (await activeEmpty()).every(n => n === 0), 'C02i 上游流中途断开：槽位释放一次，计数和 active 归零，不重放');
  }
  {                                                       // C02c：非流式慢响应，响应头到了但 body 还没完，同样持槽
    mode.reply = 'slow-json';
    const n0 = hits.length, bodyS = msg(), s = open({ 'content-length': String(Buffer.byteLength(bodyS)) });
    s.req.end(bodyS);
    ok(!!(await waitUntil(() => held.length === 1 && s.status === 200, { timeoutMs: 3000, stepMs: 10 })), 'C02j 非流式慢响应：上游已回 200 响应头，body 还没发完');
    const sp = call(relay, { model: 'glm-5.4', messages: FRESH }); sp.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'C02k body 没结束前第二个请求 S2 仍在排队');
    const hs = await H();
    eq([hs.inFlight, hs.queued, hits.length - n0, s.status], [1, 1, 1, 200], 'C02l 非流式慢响应同样持槽：inFlight = 1、queued = 1，第二个请求还没发往上游');
    mode.reply = 'ok'; held.shift().end();
    const [s2] = await Promise.all([sp, s.done]);
    ok(s2.status === 200 && /true}/.test(s.text()) && hits.length === n0 + 2 && settled(await untilSettled()) && (await activeEmpty()).every(n => n === 0), 'C02m 慢响应结束后 S2 才发送；最终 inFlight / queued / active 归零');
  }
  // ================= I 非 Anthropic 请求的并发槽所有权（2026-12-17d T-01；D01 / D02） =================
  console.log('=== I ===');
  const plain = () => {                                      // 一个不是 Anthropic 格式的请求（GET /v1/models → forwardPlain），带着客户端自己的凭证原样发主站
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/v1/models', agent: false, headers: { authorization: 'Bearer client', 'user-agent': 'claude-cli/2.2.0 (external, cli)' } });
    const s = { req: r, status: 0, headers: {}, chunks: [], err: '' };
    s.done = new Promise(resolve => {
      r.on('response', x => { s.status = x.statusCode; s.headers = x.headers; x.on('data', c => s.chunks.push(c)); x.on('end', () => resolve(s)); x.on('aborted', () => resolve(s)); x.on('error', () => resolve(s)); });
      r.on('error', e => { s.err = e.code || e.message; resolve(s); });
    });
    s.text = () => Buffer.concat(s.chunks).toString('utf8');
    return s;
  };
  // 整个 I 段反复采样健康检查和假上游：在途 / 排队从来没出现负数，也没超过配置的上限 1；假上游同一时刻真正在处理的请求也不超过 1（不只看最后归零）
  const live0 = live, seen = { n: 0, min: Infinity, qmin: Infinity, inFlight: 0, queued: 0, live: 0 };
  let sampling = true;
  const sampler = (async () => { while (sampling) { try { const r = await H(); seen.n++; seen.min = Math.min(seen.min, r.inFlight); seen.qmin = Math.min(seen.qmin, r.queued); seen.inFlight = Math.max(seen.inFlight, r.inFlight); seen.queued = Math.max(seen.queued, r.queued); } catch { /* 代理重启的那一瞬间连不上 */ } seen.live = Math.max(seen.live, live - live0); await delay(8); } })();
  sampler.catch(() => {});
  {                                                       // D01：队列满被拒的 C 没有占到槽位，不能 release（不然会把排队中的 B 提前放进去）
    await boot({ max_concurrent: 1, max_queued: 1, queue_timeout_ms: 3000 });
    mode.reply = 'hold';
    const A = plain(); A.req.end();
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'D01 A（GET /v1/models）占着主站唯一的并发槽，上游压着不应答');
    const B = plain(), Bp = tag('d01-b', B.done); B.req.end(); Bp.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'D01b B（同样 GET /v1/models）排进队列（队列上限 1）');
    const C = plain(); C.req.end(); await C.done;
    const h1 = await H();
    eq([C.status, JSON.parse(C.text()).error?.type, Number(C.headers['retry-after']) > 0, h1.rejected.queue, hits.length, h1.inFlight, h1.queued], [503, 'overloaded_error', true, 1, 1, 1, 1], 'D01c C 发起时队列已满：立刻 503 overloaded_error + Retry-After，不排队、不打上游；A 还没结束 → 上游手里只有 A 这 1 个（B 还没发），inFlight = 1、queued = 1');
    mode.reply = 'ok'; held.shift().end();                  // 放行 A：B 这才拿到槽位发往上游
    const [a, b] = await Promise.all([A.done, Bp]);
    ok(a.status === 200 && b.status === 200 && hits.length === 2, 'D01d A 结束以后 B 才发给上游，两个都正常 200（上游一共收到 A、B 两个请求）');
    const end = await untilSettled();
    eq([settled(end), end.endpoints.every(e => e.inFlight === 0 && e.queued === 0), (await activeEmpty()).every(n => n === 0)], [true, true, true], 'D01e 结束后 inFlight / queued / buffered = 0（每个上游的端点计数也是 0），active 无残留');
  }
  {                                                       // D02a：排队的 B 等到排队超时（queue_timeout_ms = 300）
    await boot({ max_concurrent: 1, max_queued: 1, queue_timeout_ms: 300 });
    mode.reply = 'hold';
    const A = plain(); A.req.end();
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'D02a A 占着唯一的并发槽');
    const B = plain(); B.req.end(); await B.done;
    const h1 = await H();
    eq([B.status, JSON.parse(B.text()).error?.type, Number(B.headers['retry-after']) >= 1, hits.length, h1.inFlight, h1.queued, h1.rejected.queueTimeout], [503, 'overloaded_error', true, 1, 1, 0, 1], 'D02b 排队的 B 等了 300ms 没轮到：503 overloaded_error + Retry-After，上游没有多收到请求；A 还在途 —— 它的槽位没有被扣（inFlight 仍 = 1、queued = 0）');
    const C = plain(), Cp = tag('d02a-c', C.done); C.req.end(); Cp.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'D02c 超时之后新来的 C 照常排队（没有被提前放进上游：A 还占着槽）');
    const h2 = await H();
    eq([h2.inFlight, h2.queued, hits.length, held.length], [1, 1, 1, 1], 'D02d A 结束之前 C 没有发给上游（上游手里还是只有 A）；inFlight = 1、queued = 1');
    mode.reply = 'ok'; held.shift().end();
    const [a, c] = await Promise.all([A.done, Cp]);
    ok(a.status === 200 && c.status === 200 && hits.length === 2, 'D02e A 结束后 C 才发送并正常 200');
    const end = await untilSettled();
    ok(settled(end) && end.endpoints.every(e => e.inFlight === 0 && e.queued === 0) && (await activeEmpty()).every(n => n === 0), 'D02f 最终 inFlight / queued / buffered / active 全部归零');
  }
  {                                                       // D02b：排队的 B 客户端主动断开
    await boot({ max_concurrent: 1, max_queued: 1, queue_timeout_ms: 3000 });
    mode.reply = 'hold';
    const A = plain(); A.req.end();
    ok(!!(await waitUntil(() => held.length === 1, { timeoutMs: 3000, stepMs: 10 })), 'D02g A 占着唯一的并发槽');
    const B = plain(); B.req.end();
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'D02h B 排进队列');
    B.req.destroy(); await B.done;
    ok(!!(await waitUntil(async () => (await H()).queued === 0, { timeoutMs: 3000, stepMs: 10 })), 'D02i B 的客户端断开：B 从队列里撤掉');
    const h1 = await H();
    eq([B.status, hits.length, h1.inFlight, h1.queued], [0, 1, 1, 0], 'D02j 排队中的 B 客户端断开：没有应答、上游没有多收到请求；A 的槽位没被扣（inFlight 仍 = 1、queued = 0）');
    const C = plain(), Cp = tag('d02b-c', C.done); C.req.end(); Cp.catch(() => {});
    ok(!!(await waitUntil(async () => (await H()).queued === 1, { timeoutMs: 3000, stepMs: 10 })), 'D02k 随后新来的 C 照常排队（没有被提前放进上游）');
    const h2 = await H();
    eq([h2.inFlight, h2.queued, hits.length, held.length], [1, 1, 1, 1], 'D02l A 结束之前 C 没有发给上游；inFlight = 1、queued = 1');
    mode.reply = 'ok'; held.shift().end();
    const [a, c] = await Promise.all([A.done, Cp]);
    ok(a.status === 200 && c.status === 200 && hits.length === 2, 'D02m A 结束后 C 才发送并正常 200');
    const end = await untilSettled();
    ok(settled(end) && end.endpoints.every(e => e.inFlight === 0 && e.queued === 0) && (await activeEmpty()).every(n => n === 0), 'D02n 最终 inFlight / queued / buffered / active 全部归零');
  }
  sampling = false; await sampler;
  eq([seen.n >= 20, seen.min >= 0, seen.qmin >= 0, seen.inFlight, seen.queued, seen.live, live - live0], [true, true, true, 1, 1, 1, 0], `D02o D01 / D02 全程采了 ${seen.n} 次健康检查：inFlight / queued 从没出现负数，也没超过配置的上限 1；假上游同一时刻真正在处理的请求最多 1 个；全部结束后为 0`);
  // ================= J 请求资源生命周期（2026-12-17e T-02；E03 / E04） =================
  console.log('=== J ===');
  const hexPad = n => { const b = Buffer.allocUnsafe(Math.ceil(n / 2)); for (let i = 0; i < b.length; i += 65536) crypto.randomFillSync(b, i, Math.min(65536, b.length - i)); return b.toString('hex').slice(0, n); };   // 半可压缩的填充：gzip 后约 54%，48 MiB 压一遍约 1.7 秒（本机实测）
  const bigOf = mib => { const h = msg(); return Buffer.from(h.slice(0, -1) + ',"pad":"' + hexPad(mib * MiB - 200) + '"}'); };
  const J = name => !process.env.RELAY_J_CASES || process.env.RELAY_J_CASES.split(',').includes(name);   // 环境变量 RELAY_J_CASES=E03,E04a：只跑这几个用例（排查用）
  if (J('E03')) { // E03：异步 gzip 期间客户端取消 → 不再给压缩副本记账；并发槽 / Buffer 归零
    await boot({ upstream_stream: false, upstream_gzip_level: 6 });   // 不边收边发：请求体收完以后整份 gzip（异步）再发
    const body = bigOf(48), x = open({ 'content-length': String(body.length) });
    x.req.end(body);
    ok(!!(await waitUntil(async () => (await H()).buffered >= body.length, { timeoutMs: 15000, stepMs: 20 })), 'E03 代理已经收完 48 MiB 的请求体（都在记账里），正在异步 gzip');
    await delay(120);
    x.req.destroy();                                     // gzip 还在进行（本机约 1.7 秒）的时候客户端断开
    const end = (await untilSettled()) || (await H());            // 等不到归零就把当时的计数拿出来（下面的断言会失败，而不是抛 TypeError）
    eq([x.status, hits.length, settled(end), end.endpoints.every(e => e.inFlight === 0 && e.queued === 0)], [0, 0, true, true], 'E03b 上游没有收到这个请求（客户端断开时它还在压缩）；之后 inFlight / queued / buffered = 0（压缩副本没有在请求结束以后再记一笔没人放的账）');
  }
  if (J('E04a')) { // E04a：上传还在进行，代理就提前回了错误（这里：这个模型有专用上游、客户端凭证不在名单里 → 401）→ 剩下的请求体只排空、不记账
    const alt = sb.write('alt.token', 'alt-token-1');
    await boot({ model_upstreams: { alt: { base_url: mock.url, models: ['glm-5.4'], token_file: alt } } });
    const body = bigOf(8), x = open({ 'content-length': String(body.length), authorization: 'Bearer stranger', 'user-agent': UA });
    x.req.end(body); await x.done;
    const end = await untilSettled(), j4 = x.text();
    let type = ''; try { type = JSON.parse(j4).error?.type; } catch { type = 'not-json(' + j4.length + 'B)'; }   // 应答体不是完整 JSON 时把长度亮出来（断言照样失败），不抛 SyntaxError
    eq([x.status, type, x.err, hits.length, settled(end)], [401, 'authentication_error', '', 0, true], 'E04a 代理只收到开头的 256 字节就回了 401（没打到上游）；客户端把剩下的 8 MiB 发完以后 buffered = 0（提前应答之后的请求体只排空、不记账）');
  }
  if (J('E04b')) { // E04b：上传还在进行，上游就回了错误、代理原样交回 → 同样只排空、不记账
    await boot({});
    mode.reply = 'early-400';
    const body = bigOf(8), x = open({ 'content-length': String(body.length), 'user-agent': UA });
    x.req.end(body);
    await Promise.all([x.done, Promise.race([once(x.req, 'finish'), delay(8000)])]);   // 代理的应答到了，客户端也把请求体发完了
    const end = await untilSettled();
    eq([x.status, x.err, hits.length, settled(end)], [400, '', 1, true], 'E04b 上游在请求头一到就回 400、代理原样交回（此时客户端还在上传，上游只收到这 1 个请求的开头）；客户端发完以后 buffered = 0');
  }
  if (J('E04c')) { // E04c：提前应答到了以后客户端不再发了、也不关连接（半截请求挂在这条连接上）→ upload_idle_timeout_ms 内代理断开它，不留着。Node 的客户端读完应答自己就关了，这里用一条裸 TCP 连接装这个客户端
    const alt = sb.write('alt.token', 'alt-token-1');
    await boot({ model_upstreams: { alt: { base_url: mock.url, models: ['glm-5.4'], token_file: alt } }, upload_idle_timeout_ms: 1200 });
    const s = net.connect({ host: '127.0.0.1', port }), c = { got: [], closed: 0 };
    s.on('data', d => c.got.push(d)); s.on('error', () => {});
    s.on('close', () => { c.closed = Date.now(); });
    await once(s, 'connect');
    s.write('POST /v1/messages?beta=true HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ' + (msg().length + 4 * MiB) + '\r\nauthorization: Bearer stranger\r\nuser-agent: ' + UA + '\r\nconnection: close\r\n\r\n' + msg().slice(0, -1) + ',"pad":"');
    s.write(Buffer.alloc(256 * KiB, 112));                   // 只发开头 256 KiB，剩下的不发、也不关
    const text = () => Buffer.concat(c.got).toString('utf8'), t0c = Date.now();
    ok(await waitUntil(() => /^HTTP\/1\.1 401\b/.test(text()) && text().endsWith('0\r\n\r\n'), { timeoutMs: 5000, stepMs: 20 }), 'E04c 代理回了 401，应答完整到了客户端（分块的应答体收全）');
    const tRep = Date.now();
    ok(!!(await waitUntil(() => c.closed, { timeoutMs: 6000, stepMs: 50 })) && c.closed - tRep >= 1100 && c.closed - tRep < 5500, `E04c 应答到了以后 ${c.closed - tRep} ms 代理断开了这条不再上传的连接（upload_idle_timeout_ms = 1.2 秒）`);
    const end = await untilSettled();
    eq([/authentication_error/.test(text()), /^connection: keep-alive\r?$/im.test(text()), hits.length, settled(end), end.rejected.drainStall], [true, true, 0, true, 1], 'E04c 这条连接客户端要求回完即关（Connection: close），代理的应答是 keep-alive 的（不急着关：剩下的上传它自己会关，卡住不发的上面已经断开）；没打到上游；不留槽位 / Buffer；这次断开记成一次 drainStall');
  }
  // ================= K 上游的错误原样透传时的请求体（2026-12-17f H01–H03） =================
  console.log('=== K ===');
  // 上游在请求头一到就回错误、代理原样交回 —— passThrough 那条路（不是"读完错误体再分类"的 passError，E04b 走的是后者）。此时客户端还在上传 8 MiB：
  //   剩下的请求体只排空：不缓存、不记账（H02：记账停在应答开始时已经收到的那一点上；17e 是整份 8 MiB 都留着）；
  //   不因为剩下的请求体多出一次 Buffer 拒绝（H01：预算被别的在途请求占着的时候，17e 会把已经开始交回的错误应答掐断 —— 客户端只拿到前半段 + ECONNRESET）；
  //   这条连接是 Connection: close 的 → 应答改成 keep-alive（入口的 lingerClose，同 E04a）；错误应答原样、完整地交回，上游只收到这 1 个请求；结束后并发槽 / 队列 / Buffer 归零
  const K = name => !process.env.RELAY_K_CASES || process.env.RELAY_K_CASES.split(',').includes(name);   // 环境变量 RELAY_K_CASES=H01,H02：只跑这几个用例（排查用）
  const errJson = JSON.stringify({ error: { type: 'api_error', message: 'upstream failed ' + 'x'.repeat(60000) } });   // 60 KB 的错误应答：分两段发，第二段等测试放行（应答"已经开始、还没结束"的时候，剩下的请求体到了）
  const logFile = path.join(sb.dir, 'proxy.log'), logMark = () => { try { return fs.statSync(logFile).size; } catch { return 0; } };   // 这条用例开始之前日志已经有多长（字节）：只数它之后追加的部分 —— 前面各段（排队、Buffer 预算）本来就有"过载"的记录
  const overloadLines = async mark => { await delay(300); return fs.readFileSync(logFile).subarray(mark).toString('utf8').split(/\r?\n/).filter(l => l.includes('过载')).length; };   // 日志是异步落盘的：稍等再数
  const FIRST = 256 * KiB, finishOf = x => Promise.race([once(x.req, 'finish'), delay(10000)]);   // 客户端把请求体全部交出去的时刻
  if (K('H02')) { // H02：默认预算；客户端要求回完即关（Connection: close）。17e 基线：应答头是 Connection: close，记账涨到整份 8 MiB
    const mark = logMark();
    await boot({});
    Object.assign(mode, { reply: 'early', status: 500, body: errJson, split: errJson.length / 2 });
    const body = bigOf(8), x = open({ 'content-length': String(body.length), 'user-agent': UA });
    x.req.write(body.subarray(0, FIRST));                  // 先只发开头 256 KiB
    ok(!!(await waitUntil(() => x.status === 500 && x.chunks.length > 0, { timeoutMs: 8000, stepMs: 10 })), 'H02 上游在请求头一到就回 500，代理开始原样交回（客户端已经收到前半段；此时它只发了开头的 256 KiB）');
    const h1 = await H(), conn = x.headers.connection, heldNow = held.length;
    x.req.write(body.subarray(FIRST)); x.req.end();        // 把剩下的 7.75 MiB 发完（上游的应答还差后半段）
    await finishOf(x); await delay(300);
    const mid = await H();
    held.shift().end();                                   // 上游把后半段发完
    await x.done;
    const end = await untilSettled();
    eq([x.status, x.text() === errJson, x.err, hits.length, end.rejected.budget, settled(end), end.endpoints.every(e => e.inFlight === 0 && e.queued === 0)], [500, true, '', 1, 0, true, true], 'H02b 错误应答原样、完整地交回（60 KB 一个字节不少，客户端没有连接错误）；上游只收到这 1 个请求；没有多出 Buffer 拒绝；结束后并发槽 / 队列 / Buffer 归零');
    ok(mid.buffered <= FIRST, `H02c 错误应答开始以后，剩下的请求体只排空：不缓存、不记账 —— 记账停在 ${mid.buffered} 字节（应答开始时 ${h1.buffered}；不会超过客户端在那一刻之前发出去的 ${FIRST} 字节）`);
    eq([conn, heldNow], ['keep-alive', 1], 'H02d 客户端要求回完即关、而请求体还没收完：应答是 keep-alive 的（入口的 lingerClose，同 E04a）；上游的应答那时候还差后半段没发');
    eq(await overloadLines(mark), 0, 'H02e 这条用例里代理日志没有多出"过载（budget）"');
  }
  if (K('H01')) { // H01：预算被另一条在途请求占着（预算 16 MiB，A 的 12 MiB 请求体压在上游不应答）。17e 基线：剩下的请求体照旧记账 → 挤爆预算 → Buffer 拒绝 1 次，已经开始交回的 500 被掐断
    const mark = logMark();
    await boot({ max_request_bytes: 16 * MiB, max_buffered_bytes: 16 * MiB });
    mode.reply = 'hold';
    const aBody = bigOf(12), A = open({ 'content-length': String(aBody.length), 'user-agent': UA });
    A.req.end(aBody);
    ok(!!(await waitUntil(async () => held.length === 1 && (await H()).buffered >= 12 * MiB, { timeoutMs: 20000, stepMs: 20 })), 'H01 A 的 12 MiB 请求体收完了、压在上游不应答：16 MiB 的预算已经占着 12 MiB');
    Object.assign(mode, { reply: 'early', status: 500, body: errJson, split: errJson.length / 2 });
    const body = bigOf(8), x = open({ 'content-length': String(body.length), 'user-agent': UA });
    x.req.write(body.subarray(0, FIRST));
    ok(!!(await waitUntil(() => x.status === 500 && x.chunks.length > 0, { timeoutMs: 8000, stepMs: 10 })), 'H01b 上游对 B 请求头一到就回 500，代理开始原样交回（B 只发了开头的 256 KiB）');
    x.req.write(body.subarray(FIRST)); x.req.end();
    await finishOf(x); await delay(300);
    eq(held.length, 2, 'H01c B 把剩下的 7.75 MiB 发完了：上游的错误应答还差后半段（A 也还压着）');
    for (const h of held.splice(0)) h.end();               // 上游把 B 的后半段发完；A 也放行
    await Promise.all([A.done, x.done]);
    const end = await untilSettled();
    eq([x.status, x.text() === errJson, x.err, A.status, hits.length, end.rejected.budget, settled(end)], [500, true, '', 200, 2, 0, true], 'H01d B 的错误应答原样、完整地交回（没有被掐断，客户端没有连接错误）；A 照常 200；上游只收到这 2 个请求；剩下的请求体没有去挤预算：Buffer 拒绝 0 次；结束后归零');
    eq(await overloadLines(mark), 0, 'H01e 这条用例里代理日志没有多出"过载（budget）"');
  }
  if (K('H03')) { // H03：客户端一次把 8 MiB 全写出去（E04b 的发法），上游一上来就把整个错误应答发完。Connection: close（每次一条新连接）和 keep-alive 两种连接各来 6 次
    const mark = logMark();
    await boot({});
    Object.assign(mode, { reply: 'early', status: 502, body: errJson, split: 0 });
    const body = bigOf(8), rows = [];
    for (const agent of [false, ka]) for (let i = 0; i < 6; i++) {
      const x = open({ 'content-length': String(body.length), 'user-agent': UA }, '/v1/messages?beta=true', agent);
      x.req.end(body);
      await Promise.all([x.done, finishOf(x)]);
      rows.push([x.status, x.text() === errJson, x.err, x.headers.connection]);
      await untilSettled(4000);
    }
    eq(rows.filter(r => r[0] === 502 && r[1] && !r[2]).length, 12, 'H03 12 次都原样、完整地拿到了上游的 502 应答（60 KB），客户端没有连接错误');
    eq([[...new Set(rows.slice(0, 6).map(r => r[3]))], rows[6][3]], [['keep-alive'], 'keep-alive'], 'H03b 请求体没收完就应答：Connection: close 的连接，应答也是 keep-alive 的（入口的 lingerClose）；本来就是 keep-alive 的照旧');
    const end = await untilSettled();
    eq([hits.length, end.rejected.budget, settled(end), await overloadLines(mark)], [12, 0, true, 0], 'H03c 上游只收到这 12 个请求（每个一次，没有重试）；没有多出 Buffer 拒绝、没有"过载"日志；结束后并发槽 / 队列 / Buffer 归零');
  }
  // ================= L 上游 /v1/messages 的 413 → 400 prompt is too long 触发客户端自动压缩（2027-01-01a） =================
  // 与 A 段区分开：A 段是代理自己因 max_request_bytes 回 413（仍回 413 request_too_large 不变）；本段是上游回 413（如公司 new-api 前 Istio/Envoy 10 MiB 网关限制）。
  // Claude Code 实测（2.1.251 黑盒）：只有 400 + invalid_request_error + 精确 "prompt is too long: N tokens > M maximum" 会触发 Reactive Compact 压缩后自动重发。
  console.log('=== L 上游 413 转自动压缩 ===');
  const L = name => !process.env.RELAY_L_CASES || process.env.RELAY_L_CASES.split(',').includes(name);
  const PT_RE = /^prompt is too long: \d+ tokens > \d+ maximum$/;
  if (L('L1')) {
    await boot({});
    Object.assign(mode, { reply: 'err', status: 413, body: 'Payload Too Large', ct: 'text/plain' });
    const b = msg('kimi-k3.2-flash'), x = open({ 'content-length': String(Buffer.byteLength(b)) });
    x.req.end(b); await x.done;
    const end = await untilSettled(), r = (await recent())[0];
    let j = {}; try { j = JSON.parse(x.text()); } catch {}
    eq([x.status, x.err, /json/.test(String(x.headers['content-type'] || '')), x.headers['x-relay-proxy-upstream-status'], j.error?.type, j.error?.message],
      [400, '', true, '413', 'invalid_request_error', 'prompt is too long: 1048577 tokens > 1048576 maximum'], 'L1 上游对 kimi-k3.2-flash 回 413 Payload Too Large → 代理回 400 invalid_request_error，message 精确为 prompt is too long: 1048577 tokens > 1048576 maximum');
    ok(PT_RE.test(j.error?.message || '') && x.headers['x-relay-proxy'] && hits.length === 1, 'L1b message 满足 Claude Code 全匹配正则；只打上游 1 次（不换 key、不跨模型兜底、不盲目重发同样大的请求体）');
    eq([r?.status, r?.switches, /上游413/.test(r?.reason || ''), /Payload Too Large/.test(r?.err || '') && /413/.test(r?.err || '')], [400, 0, true, true], 'L1c 看板最近记录：status=400、switches=0、说明含「上游413」来源、报错弹窗写明上游 413 Payload Too Large 与转换原因');
    eq([end.inFlight, end.queued, end.buffered, end.endpoints.every(e => e.inFlight === 0 && e.queued === 0), (await activeEmpty()).every(n => n === 0)], [0, 0, 0, true, true], 'L1d 结束后并发槽 / 队列 / Buffer / active 全部归零');
  }
  if (L('L2')) {
    await boot({});
    const gzErr = zlib.gzipSync(Buffer.from(JSON.stringify({ error: { message: 'Payload Too Large' } })));
    Object.assign(mode, { reply: 'err', status: 413, body: gzErr, ct: 'application/json', gzip: true });
    const b = msg('glm-5.3-flash'), x = open({ 'content-length': String(Buffer.byteLength(b)) });
    x.req.end(b); await x.done;
    const end = await untilSettled();
    let j = {}; try { j = JSON.parse(x.text()); } catch {}
    eq([x.status, j.error?.message, hits.length, settled(end)], [400, 'prompt is too long: 1000001 tokens > 1000000 maximum', 1, true], 'L2 上游回 gzip 压缩的错误体 413 也能解开识别；窗口取本次目标模型（glm-5.3-flash = 1000000）→ N=1000001 / M=1000000');
  }
  if (L('L3')) {
    await boot({});
    Object.assign(mode, { reply: 'early', status: 413, body: 'Payload Too Large', split: 0 });
    const body = bigOf(8), x = open({ 'content-length': String(body.length), 'user-agent': UA });
    x.req.write(body.subarray(0, FIRST));                   // 只发 256 KiB，上游早回 413（边收边发场景，gz 未到 10 MiB 也可能因入口策略回 413）
    await x.done;
    x.req.write(body.subarray(FIRST)); x.req.end();          // 把剩下的上传发完（代理只排空、不记账）
    await Promise.race([once(x.req, 'finish'), delay(8000)]);
    const end = await untilSettled();
    let j = {}; try { j = JSON.parse(x.text()); } catch {}
    eq([x.status, x.err, x.headers.connection, PT_RE.test(j.error?.message || ''), hits.length, end.rejected.budget, settled(end), end.endpoints.every(e => e.inFlight === 0 && e.queued === 0), (await activeEmpty()).every(n => n === 0)],
      [400, '', 'keep-alive', true, 1, 0, true, true, true], 'L3 客户端还在上传时上游早回 413：完整拿到 400 触发压缩 JSON（不丢包不复位）、Connection: close 改 keep-alive、剩余上传只排空不占预算、资源归零');
  }
  if (L('L4')) {
    await boot({});
    Object.assign(mode, { reply: 'err', status: 413, body: 'Payload Too Large', ct: 'text/plain' });
    const cb = JSON.stringify({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }] });
    const c1 = open({ 'content-length': String(Buffer.byteLength(cb)) }, '/v1/messages/count_tokens?beta=true');
    c1.req.end(cb); await c1.done;
    eq([c1.status, c1.text(), hits.length], [413, 'Payload Too Large', 1], 'L4a 非 /v1/messages（count_tokens）上游 413 不转换，原样透传 413 与原文');
    Object.assign(mode, { reply: 'err', status: 400, body: '{"error":{"type":"invalid_request_error","message":"bad param"}}', ct: 'application/json' });
    const mb = msg('glm-5.4'), c2 = open({ 'content-length': String(Buffer.byteLength(mb)) });
    c2.req.end(mb); await c2.done;
    eq([c2.status, c2.text(), hits.length], [400, '{"error":{"type":"invalid_request_error","message":"bad param"}}', 2], 'L4b 上游普通 400（非 413）原样透传，不误改写成 prompt is too long');
    mode.reply = 'ok';
    eq([(await call(relay, { model: 'glm-5.4', messages: FRESH })).status, settled(await untilSettled())], [200, true], 'L4c 之后正常请求照常 200，槽位全部可用');
  }
  await testFreeResources(eq);
  // ================= 19b C-03 / C-04 / C-05 资源与撤权回归 =================
  console.log('=== 19b C-03 目录拒绝撤权 / C-04 取消无重放 / C-05 半开资源 ===');
  {
    const fx = await createGoFreeFixture('resources-c03');
    const K1 = 'go-key-0001', K2 = 'go-key-0002';
    const reset = () => { fx.behavior = null; fx.probeBehavior = null; fx.catalogByAuth = null; fx.catalogStatus = 200; fx.catalog = []; fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }, { key: K2, group: 'a', account: 'ws2' }] }); };
    try {
      fx.setClock('12:00:00', 19);
      // 双 key：key1 目录 401、key2 正常
      reset();
      fx.setCatalogByAuth({ ['Bearer ' + K1]: { status: 401, data: [] }, ['Bearer ' + K2]: { status: 200, data: [publicFree(GF_A)] } });
      await fx.boot({ waitEligible: 1 });
      const h401 = await fx.health();
      const probes401 = fx.probeHits.map(p => p.auth);
      fx.resetHits();
      const r401 = await fx.ask(GF_A);
      eq([h401.routing.goFree.eligibleCount, probes401.length > 0 && probes401.every(a => a === 'Bearer ' + K2), r401.status, fx.hits.length, fx.hits[0]?.auth], [1, true, 200, 1, 'Bearer ' + K2], '19b-C-03 key1 目录 401 立即撤权：仅 key2 探测与服务，key1 后续 0 次');
      // 双 key：key1 目录 403、key2 正常
      reset();
      fx.setCatalogByAuth({ ['Bearer ' + K1]: { status: 403, data: [] }, ['Bearer ' + K2]: { status: 200, data: [publicFree(GF_A)] } });
      await fx.boot({ waitEligible: 1 });
      const h403 = await fx.health();
      const probes403 = fx.probeHits.map(p => p.auth);
      fx.resetHits();
      const r403 = await fx.ask(GF_A);
      eq([h403.routing.goFree.eligibleCount, probes403.length > 0 && probes403.every(a => a === 'Bearer ' + K2), r403.status, fx.hits.length, fx.hits[0]?.auth], [1, true, 200, 1, 'Bearer ' + K2], '19b-C-03a key1 目录 403 立即撤权：仅 key2 可服务，key1 后续 0 次');

      // 双 key 全拒绝 → 503 且 0 业务/探针；有效目录恢复只恢复探测资格，新探针成功才可服务
      reset();
      fx.setCatalogByAuth({ ['Bearer ' + K1]: { status: 401, data: [] }, ['Bearer ' + K2]: { status: 403, data: [] } });
      await fx.boot({});
      await waitUntil(async () => { const g = (await fx.health()).routing?.goFree; return g && g.state === 'blocked' && !g.refreshing; }, { timeoutMs: 8000, stepMs: 50 });
      const hAll = await fx.health();
      fx.resetHits();
      const rVAll = await fx.ask(GF_V), rPAll = await fx.ask(GF_A);
      eq([hAll.routing.goFree.state, hAll.routing.goFree.eligibleCount, hAll.routing.goFree.leader, rVAll.status, rVAll.headers.get('x-relay-proxy-reject'), rPAll.status, rPAll.headers.get('x-relay-proxy-reject'), fx.hits.length, fx.probeHits.length],
        ['blocked', 0, null, 503, 'go-free-catalog', 503, 'go-free-catalog', 0, 0], '19b-C-03b 双 key 全拒绝：health=blocked、eligibleCount=0、无 leader；虚拟与点名 503 go-free-catalog，业务 / 探针 0 次');
      fx.setCatalogByAuth({ ['Bearer ' + K1]: { status: 200, data: [publicFree(GF_A)] }, ['Bearer ' + K2]: { status: 200, data: [publicFree(GF_A)] } });
      fx.probeBehavior = () => ({ status: 500, body: { error: { message: 'probe failed' } } });
      await fx.refresh();
      const hNoProbe = await fx.health();
      fx.resetHits();
      const rNoProbe = await fx.ask(GF_V);
      eq([hNoProbe.routing.goFree.eligibleCount, rNoProbe.status >= 400, fx.hits.length], [0, true, 0], '19b-C-03c 合法目录只恢复探测资格：新探针成功前不准入、0 发送');
      fx.setClock('12:02:00', 19); fx.probeBehavior = null;
      await fx.refresh(); await fx.waitEligible(1);
      fx.resetHits(); const rRec = await fx.ask(GF_A);
      eq([rRec.status, fx.hits.length], [200, 1], '19b-C-03d 重新探测成功后才恢复服务');

      // 排队期间的旧目标在撤权后不能复活（单 key，max_concurrent=1：B 占槽挂起，A 排队，撤权后放行槽位）
      reset();
      fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }] });
      fx.catalog = [publicFree(GF_A), publicFree(GF_B)];
      await fx.boot({ over: { model_upstreams: { opencode: { max_concurrent: 1 } } }, waitEligible: 2 });
      const heldB = [];
      fx.behavior = (hit, { res }) => { if (hit.model === GF_B) { heldB.push(res); return null; } return undefined; };
      fx.resetHits();
      const bReq = fx.ask(GF_B); bReq.catch(() => {});
      ok(!!await waitUntil(() => fx.hits.some(h => h.model === GF_B), { timeoutMs: 5000, stepMs: 10 }), '19b-C-03e 前置：B 占住唯一并发槽并挂起');
      const aReq = fx.ask(GF_A); aReq.catch(() => {});
      ok(!!await waitUntil(async () => (await fx.health()).resources.queued >= 1, { timeoutMs: 5000, stepMs: 10 }), '19b-C-03e 前置：A 在队列中等待槽位');
      fx.setCatalogByAuth({ ['Bearer ' + K1]: { status: 403, data: [] } });
      await fx.refresh();
      for (const res of heldB.splice(0)) { try { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); } catch { /* ignore */ } }
      const [rbQ, raQ] = await Promise.all([bReq, aReq]);
      eq([rbQ.status, fx.hits.filter(h => h.model === GF_A).length, raQ.status >= 400], [200, 0, true], '19b-C-03e 排队中的旧目标在撤权后不能复活：A 未发送且被拒，B 正常结束');
      fx.resetHits(); const rAfterRev = await fx.ask(GF_A);
      eq([rAfterRev.status >= 400, fx.hits.length], [true, 0], '19b-C-03f 撤权后该 key 后续 0 次发送');

      // 空表：立即撤销
      reset(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }] }); fx.catalog = [publicFree(GF_A)];
      await fx.boot({ waitEligible: 1 });
      fx.catalog = []; await fx.refresh();
      const hEmpty = await fx.health(); fx.resetHits();
      const rEmptyCF = await fx.ask(GF_A);
      eq([hEmpty.routing.goFree.eligibleCount, hEmpty.routing.goFree.state, rEmptyCF.status >= 400, fx.hits.length], [0, 'empty', true, 0], '19b-C-03g 合法认证空表立即移除：eligible=0、state=empty、点名本地拒绝 0 发送');

      // 临时 5xx：沿用仍有效旧记录
      reset(); fx.setKeys({ go: [{ key: K1, group: 'a', account: 'ws1' }] }); fx.catalog = [publicFree(GF_A)];
      await fx.boot({ waitEligible: 1 });
      fx.catalogStatus = 500; await fx.refresh();
      const h500 = await fx.health(); fx.resetHits();
      const r500 = await fx.ask(GF_A);
      eq([h500.routing.goFree.eligibleCount, r500.status, fx.hits.length, h500.routing.goFree.lastErrorCode], [1, 200, 1, 'catalog-500'], '19b-C-03h 临时 5xx 沿用仍有效旧记录：服务保留、lastErrorCode=catalog-500');

      // 热删 key：被删 key 不再使用，剩余 key 可用
      reset(); fx.catalog = [publicFree(GF_A)];
      await fx.boot({ waitEligible: 1 });
      fx.setKeys({ go: [{ key: K2, group: 'a', account: 'ws2' }] });
      const hotOk = await waitUntil(async () => { const h = await fx.health(); const u = h.upstreams?.find(x => x.name === 'opencode'); return u && u.keys?.length === 1; }, { timeoutMs: 7000, stepMs: 100 });
      fx.resetHits(); const rHot = await fx.ask(GF_A);
      eq([hotOk, rHot.status, fx.hits.length, fx.hits[0]?.auth], [true, 200, 1, 'Bearer ' + K2], '19b-C-03i 热删 key 后不选被删 key，剩余合格 key 可用');
    } finally { await fx.close(); }
  }
  {
    const fx = await createGoFreeFixture('resources-c04-c05');
    try {
      fx.setClock('12:00:00', 19);
      fx.catalog = [publicFree(GF_A), publicFree(GF_B)];
      await fx.boot({ waitEligible: 2 });
      const settledFx = async () => waitUntil(async () => { const r = (await fx.health()).resources; return r && r.inFlight === 0 && r.queued === 0 && r.buffered === 0; }, { timeoutMs: 5000, stepMs: 30 });
      // C-04：客户端取消（上游无响应）不重放，活动槽 / 队列 / 缓冲回基线
      const held = [];
      fx.behavior = (hit, { res }) => { if (hit.model === GF_A) { held.push(res); return null; } return undefined; };
      fx.resetHits();
      const ac = new AbortController();
      const reqCancel = fetch(fx.relay + '/v1/messages?beta=true', { method: 'POST', signal: ac.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sid() }, body: JSON.stringify({ model: GF_V, max_tokens: 128, messages: FRESH }) }).catch(() => null);
      await waitUntil(() => fx.hits.length === 1, { timeoutMs: 5000, stepMs: 20 });
      ac.abort(); await reqCancel; await delay(150);
      for (const r of held.splice(0)) { try { r.destroy(); } catch { /* ignore */ } }
      eq([fx.seq(), !!await settledFx()], [['go/' + GF_A], true], '19b-C-04r 客户端取消：只有 go/A 一次、不重放，活动槽 / 队列 / Buffer 回基线');
      // C-04：上传失败（请求体只发开头就断开）不产生重试、资源回基线
      fx.behavior = null; fx.resetHits();
      await new Promise(resolve => {
        const r = http.request({ host: '127.0.0.1', port: fx.port, path: '/v1/messages?beta=true', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'user-agent': 'claude-cli/2.1.347 (external, cli)' } }, () => resolve());
        r.on('error', () => resolve());
        r.write('{"model":"go-free","max_tokens":128,"messages":[');
        setTimeout(() => { try { r.destroy(); } catch { /* ignore */ } resolve(); }, 80);
      });
      await delay(200);
      eq([fx.hits.length, !!await settledFx()], [0, true], '19b-C-04s 上传中途客户端断开：0 个上游请求、不重试，资源回基线');
      fx.resetHits(); const afterCancel = await fx.ask(GF_B);
      eq([afterCancel.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-04t 取消 / 上传失败后新请求正常发送');

      // C-05：半开只放一个 + 资源无泄漏（成功 / 429 / 取消 三种释放）
      const c5Base = Date.parse('2026-12-19T12:00:00+08:00');
      const setC5 = ms => fs.writeFileSync(path.join(fx.sb.dir, 'now'), String(ms));
      let c5Ok = true, c5Settled = true;
      for (let r = 0; r < 3 && c5Ok; r++) {
        const tR = c5Base + r * 600000;
        setC5(tR);
        fx.resetHits(); fx.behavior = () => ({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } });
        const cool = await fx.ask(GF_A);
        if (cool.status !== 429) { c5Ok = false; break; }
        setC5(tR + 90000);
        fx.resetHits();
        let roundHits = 0, release = null;
        fx.behavior = (hit, { res }) => {
          roundHits++;
          if (roundHits === 1) return new Promise(resolve => { let done = false; const fin = v => { if (done) return; done = true; resolve(v); }; res.on('close', () => fin(null)); release = fin; });
          return {};
        };
        const ctrls = Array.from({ length: 20 }, () => new AbortController());
        let doneC = 0;
        const ps = ctrls.map(c => fetch(fx.relay + '/v1/messages?beta=true', { method: 'POST', signal: typeof AbortSignal.any === 'function' ? AbortSignal.any([c.signal, AbortSignal.timeout(15000)]) : c.signal, headers: { 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': sid() }, body: JSON.stringify({ model: GF_A, max_tokens: 128, messages: FRESH }) }).then(async rr => ({ status: rr.status })).catch(e => ({ status: 0, error: e.name })).then(x => { doneC++; return x; }));
        const arrived = await waitUntil(() => fx.hits.length === 1 && !!release, { timeoutMs: 5000, stepMs: 10 });
        const others = await waitUntil(() => doneC >= 19, { timeoutMs: 5000, stepMs: 10 });
        if (!(arrived && others && fx.hits.length === 1 && doneC === 19 && roundHits === 1)) { c5Ok = false; console.log('C-05 resource peak failed', r, { arrived, others, hits: fx.hits.length, doneC, roundHits }); }
        if (r === 0) release?.({});
        else if (r === 1) release?.({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '90' }, body: { error: { message: 'model rate limit' } } });
        else { for (const c of ctrls) c.abort(); release?.(null); }
        const rs = await Promise.all(ps);
        const sts = rs.map(x => x.status);
        if (r === 0 && (sts.filter(s => s === 200).length !== 1 || sts.filter(s => s === 429).length !== 19)) c5Ok = false;
        if (r === 1 && sts.filter(s => s === 429).length !== 20) c5Ok = false;
        if (r === 2 && (sts.filter(s => s === 0).length !== 1 || sts.filter(s => s === 429).length !== 19)) c5Ok = false;
        if (!await settledFx()) c5Settled = false;
      }
      fx.behavior = null; fx.resetHits();
      const c5After = await fx.ask(GF_B);
      eq([c5Ok, c5Settled, c5After.status, fx.seq()], [true, true, 200, ['go/' + GF_B]], '19b-C-05 半开成功 / 429 / 取消三种释放：放行前命中峰值 1、每次资源回基线、无令牌泄漏、之后可正常发送');
    } finally { await fx.close(); }
  }

  // ---- 19c-C-07：复用 socket 监听器清理（HTTP + 本地自签 TLS，Buffer + StreamBody，1000 次复用零增量） ----
  {
    const httpsMod = await import('node:https');
    const cryptoMod = await import('node:crypto');
    const { Readable } = await import('node:stream');
    const { Transport, StreamBody } = await import('../../../relay-hub/core/transport.mjs');
    const makeLocalCert = () => {
      const { privateKey, publicKey } = cryptoMod.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const derLen = n => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
      const tlv = (tag, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(b.length), b]); };
      const oid = s => { const a = s.split('.').map(Number), out = [a[0] * 40 + a[1]]; for (let i = 2; i < a.length; i++) { let v = a[i], tmp = [v & 0x7f]; while ((v >>= 7) > 0) tmp.push((v & 0x7f) | 0x80); out.push(...tmp.reverse()); } return tlv(0x06, Buffer.from(out)); };
      const intBuf = b => tlv(0x02, (b[0] & 0x80) ? Buffer.concat([Buffer.from([0]), b]) : b);
      const utctime = d => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
      const cn = tlv(0x30, tlv(0x31, tlv(0x30, oid('2.5.4.3'), tlv(0x0c, Buffer.from('127.0.0.1')))));
      const alg = tlv(0x30, oid('1.2.840.10045.4.3.2'));
      const spki = publicKey.export({ type: 'spki', format: 'der' });
      const sanExt = tlv(0x30, oid('2.5.29.17'), tlv(0x04, tlv(0x30, Buffer.from([0x87, 4, 127, 0, 0, 1]))));
      const bcExt = tlv(0x30, oid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), tlv(0x04, tlv(0x30, Buffer.from([0x01, 0x01, 0xff]))));
      const nowD = new Date(), laterD = new Date(nowD.getTime() + 86400e3 * 7);
      const tbs = tlv(0x30, tlv(0xa0, intBuf(Buffer.from([2]))), intBuf(cryptoMod.randomBytes(8)), alg, cn, tlv(0x30, utctime(nowD), utctime(laterD)), cn, spki, tlv(0xa3, tlv(0x30, bcExt, sanExt)));
      const sig = cryptoMod.sign('sha256', tbs, privateKey);
      const der = tlv(0x30, tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
      return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n' };
    };
    const warnings = [];
    const onWarn = w => { if (String(w?.name || w).includes('MaxListeners')) warnings.push(String(w)); };
    process.on('warning', onWarn);
    try {
      for (const proto of ['http', 'https']) {
        const srv = proto === 'https'
          ? (() => { const c = makeLocalCert(); const s = httpsMod.createServer({ key: c.key, cert: c.cert }, (req, res) => { req.resume(); res.end('ok'); }); s._cert = c.cert; return s; })()
          : http.createServer((req, res) => { req.resume(); res.end('ok'); });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const tr = new Transport({ gzip: { level: 0 }, limits: { maxRequestBytes: 1024 * 1024, maxBufferedBytes: 8 * 1024 * 1024, maxQueued: 16, queueTimeoutMs: 5000, uploadIdleTimeoutMs: 5000 } });
        const ep = tr.addEndpoint('local-' + proto, `${proto}://127.0.0.1:${srv.address().port}`, 1);
        if (proto === 'https') { ep.agent.destroy(); ep.agent = new httpsMod.Agent({ keepAlive: true, maxSockets: 1, ca: srv._cert }); }
        try {
          // Buffer 1000 次复用
          const socks = new Set(); let sock = null, baseC = 0, baseS = 0, maxDc = 0, maxDs = 0;
          for (let i = 0; i < 1000; i++) {
            const { req, res } = await tr.send(ep, { method: 'POST', path: '/buf', headers: {}, body: Buffer.from('{}') });
            sock = req.socket; socks.add(sock);
            for await (const _c of res) { /* drain */ }
            if (i === 0) { baseC = sock.listenerCount('connect'); baseS = sock.listenerCount('secureConnect'); }
            if ((i + 1) % 100 === 0) {
              maxDc = Math.max(maxDc, sock.listenerCount('connect') - baseC);
              maxDs = Math.max(maxDs, sock.listenerCount('secureConnect') - baseS);
            }
          }
          eq([socks.size, maxDc, maxDs], [1, 0, 0], `19c-C-07 ${proto} Buffer 复用 1000 次：connect/secureConnect 增量均为 0`);
          // StreamBody 20 次复用
          tr.update({ gzip: { level: 1, minBytes: 1 } });
          for (let i = 0; i < 20; i++) {
            const rStream = Readable.from([Buffer.from('{"a":1}')]);
            const sb = new StreamBody(rStream, tr);
            const { req, res } = await tr.send(ep, { method: 'POST', path: '/stream', headers: { 'content-type': 'application/json' }, clientHeaders: { 'content-type': 'application/json' }, body: sb });
            socks.add(req.socket);
            for await (const _c of res) { /* drain */ }
          }
          eq([sock.listenerCount('connect') - baseC, sock.listenerCount('secureConnect') - baseS], [0, 0], `19c-C-07 ${proto} StreamBody 复用后监听器增量仍为 0`);
        } finally { ep.agent.destroy(); await new Promise(r => srv.close(r)); }
      }
      eq(warnings.length, 0, '19c-C-07 整个 HTTP/TLS 复用测试无 MaxListenersExceededWarning');
    } finally { process.removeListener('warning', onWarn); }
  }
} catch (e) {
  failed = true; console.error('FAIL ' + ((e && e.stack) || e));
} finally {
  await proc?.stop(); await mock.close();
  if (failed) console.error('sandbox: ' + sb.dir); else sb.rm();
}
if (failed) process.exit(1);
console.log(`PASS ${t.n} checks（资源上限 / 重试预算 / 熔断期间不打上游 / 并发槽生命周期 / 请求资源生命周期 / 上游错误原样透传时的请求体）`);
