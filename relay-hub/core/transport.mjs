// core/transport.mjs — 网络这一层：每个上游一条连接池 + 并发槽（FIFO 排队，有上限、有超时）、请求体 gzip 与"边收边压边发"、
// 有界读取、小请求、以及全局的 Buffer 预算。
// 边界：只执行"已经定好的这一次发送"（endpoint、请求头、请求体都是调用方给定的），不选模型、不选 provider、不选 key、不改请求体。
// 预算：所有留住的 Buffer 都记账（收着的请求体、改写 model 的副本、gzip 副本、排队和上传中的请求），超过 max_buffered_bytes 就拒绝（503），
// 不拿 Node 的 heapUsed 顶替。请求结束（应答流结束或连接断开）时一次放掉，释放是幂等的。
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export class TransportError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}
export const CLIENT_ABORTED = new TransportError('client-aborted', 'client aborted during upload');
export const NET_RETRYABLE = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND']);
export const ERR_MAX = 65536;                              // 上游错误响应最多收这么多（统计日志只用其中的有限长摘要）
const HOP = ['transfer-encoding', 'connection', 'keep-alive', 'content-length', 'proxy-connection', 'te', 'trailer', 'upgrade'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 发送尝试的客观状态（用于判断是否"确证未接通"）：只认 socket 是否真正连通（TCP connect），不靠错误码或 bytesWritten 猜；
// 复用已连接 socket 时不挂监听器，新建连接只挂一次性 connect，且任意结束路径幂等清理，杜绝监听器累积。
const NOOP_CLEANUP = () => {};
function newSendState() { return { created: false, connected: false, wrote: false, responseReceived: false, cleanup: null }; }
function attachSendState(req, state) {
  req._relaySendState = state;
  if (req.socket && req.socket.connecting === false) {
    state.connected = true;
    state.cleanup = NOOP_CLEANUP;
    return NOOP_CLEANUP;
  }
  let cleaned = false, boundSock = null, boundReqEnd = false;
  const onConnect = () => { state.connected = true; cleanup(); };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    req.removeListener('socket', onSock);
    if (boundReqEnd) {
      boundReqEnd = false;
      req.removeListener('response', cleanup);
      req.removeListener('error', cleanup);
      req.removeListener('close', cleanup);
      req.removeListener('abort', cleanup);
    }
    if (boundSock) {
      boundSock.removeListener('connect', onConnect);
      boundSock = null;
    }
  };
  const onSock = sock => {
    if (cleaned || !sock) return;
    if (sock.connecting === false) { state.connected = true; cleaned = true; return; }
    if (boundSock === sock) return;
    if (boundSock) boundSock.removeListener('connect', onConnect);
    boundSock = sock;
    sock.once('connect', onConnect);
    if (!boundReqEnd) {
      boundReqEnd = true;
      req.once('response', cleanup);
      req.once('error', cleanup);
      req.once('close', cleanup);
      req.once('abort', cleanup);
    }
  };
  state.cleanup = cleanup;
  if (req.socket) onSock(req.socket);
  else req.once('socket', onSock);
  return cleanup;
}
function failWithState(e, state) {
  if (e && typeof e === 'object' && !e.sendState) e.sendState = state;
  return e;
}
// 请求还没收完就回绝了（超过单请求上限 → 413、Buffer 预算不够 → 503、上传卡住 → 408）：剩下的请求体不存、只丢，这条连接保持干净。
// ① 不能把读取停在半截、又留着连接：那样这条连接看着还在，客户端会按 keep-alive 复用它，可下一个请求一个字节都没人读，永远等不到应答
//    （2026-12-17 test_resources C2）。② 也不能回完就去关连接：客户端还在往这条连接上写，带没读走的数据关连接是对端复位，它手里那个
//    413 / 503 可能就丢了（同日实测：16h 的 413 + Connection: close、读停在半截时，120 次分块上传里有 2 次客户端只拿到连接错误）。
// ③ 也不能丢到某个字节数就停下来不读：客户端会把剩下的全塞进两边的内核缓冲，以为这个请求发完了，接着复用这条连接，下一个请求就永远
//    没人读（同日实测 keep-alive 客户端 40 次里每隔一次丢一个）。所以剩下的有多少丢多少，只认时间：被拒之后 upload_idle_timeout_ms 内
//    没有新数据就断开这条连接（drainStall，记进健康检查）。不占内存（不存）、不占并发槽和 Buffer 预算
function drainRest(req, t) {
  const sock = req.socket;
  if (!sock || sock.destroyed) return;                     // 连接已经没了
  let timer = null, stopped = false;
  const stop = () => { if (stopped) return; stopped = true; clearTimeout(timer); t.rejected.drainStall++; req.destroy(); };
  const clear = () => { stopped = true; clearTimeout(timer); };   // 请求体收完了，或客户端断开了：没什么可等的了
  const arm = () => { stopped = false; clearTimeout(timer); timer = setTimeout(stop, t.limits.uploadIdleTimeoutMs); timer.unref?.(); };
  req.on('data', arm);
  req.once('end', clear);
  sock.once('close', clear);                               // 客户端断开时 req 不一定马上发 close（应答已结束、请求体没读完的时候实测要等 destroy 才发），socket 的 close 才可靠
  arm();
}

export function makeEndpoint(name, base, maxConcurrent) {
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('invalid upstream: ' + name);
  const t = url.protocol === 'https:' ? https : http, limit = Number(maxConcurrent) > 0 ? Number(maxConcurrent) : Infinity;
  // 到上游的连接池：keep-alive，一条连接用完放回池里给下一个请求复用。最多同时开几条连接跟着这个上游的并发槽上限走（至少 64；槽位不设上限就不设上限）：
  // 连接数比槽位少的话，多出来的请求会在 Node 的连接池里干等 —— 既不算排队、不走排队超时、监控里也看不见（2026-12-17 实测：max_concurrent=0、
  // 100 并发时有 36 个这么卡住）。
  // 实测 AnZhi-PC（2026-12-10）：新建一条连接（TCP + TLS 握手）205 ms，复用只要 76 ms；上游那一侧闲置 105 秒以上也不会主动断开。
  const sockets = Number.isFinite(limit) ? Math.max(64, limit) : Infinity;
  return { name, url, transport: t, limit, inFlight: 0, queue: new Set(), gzipUntil: 0, streamUntil: 0,
    prefix: url.pathname.replace(/\/+$/, ''), agent: new t.Agent({ keepAlive: true, maxSockets: sockets }), sockets };
}

export class Transport {
  // limits / gzip / idleMs 都能热加载（update 换新的）；now 由调用方注入（测试用假时钟）
  constructor({ now = () => Date.now(), log = () => {}, limits, gzip, idleMs = 600000 } = {}) {
    this.now = now; this.log = log; this.idleMs = idleMs; this.limits = limits; this.gzip = gzip;
    this.endpoints = new Map(); this.inFlight = 0; this.queued = 0; this.buffered = 0; this.peak = 0; this.rejected = { budget: 0, queue: 0, tooLarge: 0, queueTimeout: 0, drainStall: 0 };
    this.gzCache = new WeakMap();
  }
  update({ limits, gzip, idleMs } = {}) { if (limits) this.limits = limits; if (gzip) this.gzip = gzip; if (idleMs) this.idleMs = idleMs; }
  addEndpoint(name, base, maxConcurrent) { const ep = makeEndpoint(name, base, maxConcurrent); this.endpoints.set(name, ep); return ep; }
  removeEndpoint(name) {
    const ep = this.endpoints.get(name);
    if (!ep) return null;
    this.endpoints.delete(name); ep.retired = true;
    if (ep.inFlight === 0 && ep.queue.size === 0) { try { ep.agent.destroy(); } catch { /* ignore */ } }
    return ep;
  }
  updateEndpointLimit(ep, maxConcurrent) {
    if (!ep) return;
    const limit = Number(maxConcurrent) > 0 ? Number(maxConcurrent) : Infinity;
    const sockets = Number.isFinite(limit) ? Math.max(64, limit) : Infinity;
    ep.limit = limit; ep.sockets = sockets; ep.agent.maxSockets = sockets;
    while (ep.inFlight < ep.limit && ep.queue.size > 0) {
      const next = ep.queue.values().next().value;
      ep.queue.delete(next); this.queued--; ep.inFlight++; this.inFlight++; next();
    }
  }
  replaceEndpoint(name, base, maxConcurrent) {
    this.removeEndpoint(name);
    return this.addEndpoint(name, base, maxConcurrent);
  }
  endpoint(name) { return this.endpoints.get(name) || null; }
  stats() { return { inFlight: this.inFlight, queued: this.queued, buffered: this.buffered, peakBuffered: this.peak, maxBuffered: this.limits.maxBufferedBytes, maxQueued: this.limits.maxQueued, rejected: { ...this.rejected }, endpoints: [...this.endpoints.values()].map(e => ({ name: e.name, inFlight: e.inFlight, queued: e.queue.size, maxConcurrent: Number.isFinite(e.limit) ? e.limit : null, sockets: Number.isFinite(e.sockets) ? e.sockets : null })) }; }
  // ---- Buffer 预算 ----
  budget() {                                              // 一个请求的记账单：add 放不下返回 false；release 把这个请求放过的全部放掉（幂等）
    const t = this; let held = 0, closed = false;         // 2026-12-17e：release 之后（请求已经结束）这份记账单就关了，之后的 add 一律返回 false、不再记 —— 不然晚到一步的（异步 gzip 的压缩副本、提前应答之后还在收的请求体）记上去的账再没人放
    return { get held() { return held; }, add(n) { if (closed) return false; if (t.buffered + n > t.limits.maxBufferedBytes) { t.rejected.budget++; return false; } t.buffered += n; held += n; if (t.buffered > t.peak) t.peak = t.buffered; return true; },
      release() { t.buffered -= held; held = 0; closed = true; } };
  }
  // ---- 并发槽：最多 limit 个请求同时打这个上游，其余 FIFO 排队 ----
  acquire(ep, signal) {
    if (ep.inFlight < ep.limit) { ep.inFlight++; this.inFlight++; return Promise.resolve(true); }
    if (this.limits.maxQueued && ep.queue.size >= this.limits.maxQueued) { this.rejected.queue++; return Promise.reject(new TransportError('queue-full', 'upstream queue is full', { retryAfter: 1 })); }
    return new Promise((resolve, reject) => {
      let settled = false, timer = null;
      const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', cancel); fn(v); };
      const enter = () => done(resolve, true);
      const cancel = () => { if (ep.queue.delete(enter)) { this.queued--; done(reject, new TransportError('aborted', 'client aborted while queued')); } };
      ep.queue.add(enter); this.queued++;
      signal.addEventListener('abort', cancel, { once: true });
      if (this.limits.queueTimeoutMs) timer = setTimeout(() => { if (ep.queue.delete(enter)) { this.queued--; this.rejected.queueTimeout++; done(reject, new TransportError('queue-timeout', 'queued too long for an upstream slot', { retryAfter: Math.ceil(this.limits.queueTimeoutMs / 1000) })); } }, this.limits.queueTimeoutMs);
      if (signal.aborted) cancel();                       // 等的过程中客户端断了：从队列里撤掉
    });
  }
  release(ep) {
    if (ep.inFlight <= ep.limit && ep.queue.size > 0) {
      const next = ep.queue.values().next().value;
      ep.queue.delete(next); this.queued--; next();
      return;
    }
    ep.inFlight--; this.inFlight--;
    if (ep.retired && ep.inFlight === 0 && ep.queue.size === 0) { try { ep.agent.destroy(); } catch { /* ignore */ } }
  }
  // ---- 读完客户端的请求体（不边收边发的那种）：单请求上限、上传无进展超时、Buffer 预算 ----
  readRequest(req, budget = null) {
    const L = this.limits;
    return new Promise((resolve, reject) => {
      const cs = []; let size = 0, done = false, timer = null;
      const fin = (fn, v) => { if (done) return undefined; done = true; clearTimeout(timer); return fn(v); };
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => { fin(reject, new TransportError('upload-idle', 'request upload stalled')); if (done) drainRest(req, this); }, L.uploadIdleTimeoutMs); timer.unref?.(); };
      req.on('data', c => {
        if (done) return;
        size += c.length;
        if (size > L.maxRequestBytes) { this.rejected.tooLarge++; fin(reject, new TransportError('too-large', 'request body too large')); return drainRest(req, this); }   // 413：剩下的上传丢掉，连接留给下一个请求
        if (budget && !budget.add(c.length)) { fin(reject, new TransportError('budget', 'buffer budget exceeded', { status: 503 })); return drainRest(req, this); }   // 应答是 keep-alive 的 503：剩下的上传丢掉，连接留给下一个请求
        cs.push(c); arm();
      });
      req.on('end', () => fin(resolve, cs.length === 1 ? cs[0] : Buffer.concat(cs, size)));
      req.on('error', e => fin(reject, e));
      req.on('aborted', () => fin(reject, new TransportError('aborted', 'client aborted during upload')));
      arm();
    });
  }
  drain(req) { drainRest(req, this); }                      // 还没开始读就回绝了（声明的长度已经超过单请求上限）：剩下的上传一样丢掉（见 drainRest）
  // 读完上游的一个应答（错误响应、小请求）。有上限：truncate = 超过上限就收下已有的并掐掉连接（错误响应只用来分类 / 带回）；
  // 不 truncate 时超上限按失败处理。上传到一半就被应答打断、或读的过程中出错，都按失败处理 —— 不把半截 JSON 当完整应答。
  readAll(s, { signal = null, maxBytes = ERR_MAX, truncate = true } = {}) {
    return new Promise((resolve, reject) => {
      const cs = []; let size = 0, done = false;
      const fin = (fn, v) => { if (done) return undefined; done = true; signal?.removeEventListener('abort', abort); return fn(v); };
      const abort = () => { if (done) return; fin(reject, new TransportError('aborted', 'aborted while reading upstream response')); try { s.destroy(); } catch { /* ignore */ } };   // 先结算再 destroy：destroy 会同步触发 'aborted' / 'error'，反过来的话结算成的是后面那个（截断也会被当成断流）
      s.on('data', c => {
        if (done) return;
        if (size + c.length > maxBytes) {                // 超过上限：收下凑满上限的那一段就掐掉连接
          const part = c.subarray(0, Math.max(0, maxBytes - size));
          cs.push(part); size += part.length;
          fin(truncate ? resolve : reject, truncate ? Buffer.concat(cs, size) : new TransportError('upstream-too-large', 'upstream response too large'));
          try { s.destroy(); } catch { /* ignore */ }   // 先结算再 destroy（见 abort）
          return;
        }
        size += c.length; cs.push(c);
      });
      s.on('end', () => fin(resolve, Buffer.concat(cs, size)));
      s.on('error', e => fin(reject, e));
      s.on('aborted', () => fin(reject, new TransportError('upstream-aborted', 'upstream response aborted')));
      if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
    });
  }
  // 上游应答里压缩过的错误体（我们向上游要的是 identity，但万一）：有界解开再分类。解不开就原样带着原来的编码交回
  decodeBody(headers, body) {
    const enc = String(headers['content-encoding'] || '').toLowerCase();
    if (!enc || !/gzip|deflate|br/.test(enc)) return { body, decoded: false };
    try {
      const out = /gzip/.test(enc) ? zlib.gunzipSync(body, { maxOutputLength: ERR_MAX }) : /deflate/.test(enc) ? zlib.inflateSync(body, { maxOutputLength: ERR_MAX }) : zlib.brotliDecompressSync(body, { maxOutputLength: ERR_MAX });
      return { body: out.subarray(0, ERR_MAX), decoded: true };
    } catch { return { body, decoded: false }; }
  }
  // 转发应答头：去掉 hop-by-hop 的和长度（请求体的分块方式由这里重新决定）。content-encoding 只有真的解开过才去掉，原样透传的字节必须保留它
  filterHeaders(h, decoded = false) {
    const out = {};
    for (const [k, v] of Object.entries(h)) {
      if (HOP.includes(k) || (decoded && k === 'content-encoding')) continue;
      out[k] = v;
    }
    return out;
  }
  // 给上游的请求头：去掉 hop-by-hop 的、Host（由连接自己定）、客户端的 accept-encoding（要 identity：403 的报文可读 + SSE 直通）
  filterRequestHeaders(h) {
    const out = {};
    for (const [k, v] of Object.entries(h)) if (!HOP.includes(k) && k !== 'host' && k !== 'accept-encoding') out[k] = v;
    return out;
  }
  canStream(ep) { const n = this.now(); return n >= ep.streamUntil && n >= ep.gzipUntil; }
  // 发给上游的请求体 gzip：zlib 在 libuv 的线程池里压（不占事件循环）；同一个请求体（同一个 Buffer，换 key / 换模型重发时还是它）只压一次。
  // 只压 JSON、达到 upstream_gzip_min_bytes 的请求体；客户端自己已经压缩过的不动；上游不收（见 handle）时 10 分钟内不再压。
  gzipFor(ep, clientHeaders, body) {
    const g = this.gzip;
    if (!g.level || body.length < Math.max(1, g.minBytes) || this.now() < ep.gzipUntil || !/json/i.test(String(clientHeaders['content-type'] || '')) || clientHeaders['content-encoding']) return Promise.resolve({ body, gz: false });
    let p = this.gzCache.get(body);
    if (!p) {
      p = new Promise((res, rej) => zlib.gzip(body, { level: g.level }, (e, out) => (e ? rej(e) : res(out.length < body.length ? { body: out, gz: true } : { body, gz: false }))))
        .catch(() => ({ body, gz: false }));             // 压缩出错就按不压缩发，不影响请求
      this.gzCache.set(body, p);
    }
    return p;
  }
  // 发出去。o = { method, path, headers（给上游的，已含认证）, clientHeaders（客户端原始的，gzip 判断用）, body（Buffer 或 StreamBody）, signal, admitted }；tr = 这次调用的记录（可以不传）。
  // admitted = 可选的最后一道同步准入检查（统一最终准入，2026-12-17e）：在所有异步准备完成之后、真正创建上游 request 之前调用，每个 await 之后都来一遍。
  //   返回空字符串 / true = 可以发；返回非空字符串 = 拒绝的原因（抛 admission-denied，e.reason 带着它）；返回 false = 拒绝（老写法，原因记 admission）。不建 socket / request、不记任何账。
  //   这一步之前客户端已经取消的，抛 client-aborted。
  // 返回 { req, res }。只负责发送和连接，不做任何选路。
  async send(ep, o, tr = null) {
    const headers = o.headers, signal = o.signal, admitted = typeof o.admitted === 'function' ? o.admitted : null;
    let body = o.body;
    const options = { hostname: ep.url.hostname, port: ep.url.port || undefined, agent: ep.agent, method: o.method, path: ep.prefix + o.path, headers, signal };
    const check = () => {                                  // 同步：之后直到 request() 不能再有 await
      if (signal?.aborted) throw CLIENT_ABORTED;           // 等待（排队之后的请求体、异步 gzip）的这段时间里客户端断开了：不发了，也不给压缩副本记账
      if (o.agentFor) options.agent = o.agentFor(ep, o.logicalModel, o.wireModel) || ep.agent;
      const r = admitted ? admitted() : '', why = typeof r === 'string' ? r : r ? '' : 'admission';
      if (why) throw new TransportError('admission-denied', 'upstream admission denied before send', { status: 503, reason: why });
    };
    if (body instanceof StreamBody && (body.buf || !this.canStream(ep))) body = await body.full();   // 已经整份拿在手里的（改过 model / 等客户端发完过）按整份发
    if (body instanceof StreamBody) {                     // 请求体还在从客户端收：边收边压边发（分块上传，不带 Content-Length）
      check();
      headers['content-encoding'] = 'gzip';
      if (tr) { tr.bytes = body.len; tr.stream = 1; }
      return body.send(ep, options, tr, { onCreated: o.onCreated });
    }
    const z = await this.gzipFor(ep, o.clientHeaders || headers, body);   // 上行只有约 8 Mbps：大的请求体先 gzip 再发，上传时间只有原来的几分之一
    check();
    if (z.gz && tr?.budget) { if (!tr.budget.add(z.body.length)) throw new TransportError('budget', 'buffer budget exceeded', { status: 503 }); tr.gzHeld = z.body.length; }
    if (body.length) { headers['content-length'] = z.body.length; if (z.gz) headers['content-encoding'] = 'gzip'; }
    if (tr) { tr.bytes = body.length; tr.gzBytes = z.gz ? z.body.length : 0; }
    return new Promise((resolve, reject) => {
      const state = newSendState();
      let req, cleanup = NOOP_CLEANUP;
      try { req = ep.transport.request(options, res => { state.responseReceived = true; cleanup(); resolve({ req, res }); }); }
      catch (e) { reject(failWithState(e, state)); return; }
      state.created = true; cleanup = attachSendState(req, state);
      if (tr) { const tUp = Date.now(); if (!tr.firstUpAt) tr.firstUpAt = tUp; tr.lastUpAt = tUp; }   // 2027-01-02a：首次/末次真实创建上游请求的时刻（首字节三段分解用）
      try { if (typeof o.onCreated === 'function') o.onCreated(req, state); }
      catch (e) { cleanup(); try { req.destroy(); } catch { /* ignore */ } reject(failWithState(e, state)); return; }
      req.gzipped = z.gz;
      req.setTimeout(this.idleMs, () => { cleanup(); req.destroy(new Error('upstream idle timeout')); });   // 上游 socket 空闲超时：防挂死请求永久占用并发槽（长 SSE 只要一直有数据就不受影响）
      req.on('error', e => { cleanup(); reject(failWithState(e, state)); });
      if (z.body.length) { state.wrote = true; req.write(z.body); }
      req.end();
    });
  }
  // 一个小请求（问 key 在中转那边的分组 / 模型清单、OpenCode 的额度）：复用连接池、有超时、有界读、可以取消；发送前再问一次 admitted()（夜间硬准入等）。
  // 回 { status, text }；连不上 / 超时 / 被取消回 null；admitted() 说不行回 { blocked: true }（一个字节都没发）
  requestSmall(ep, { method = 'GET', path, headers = {}, body = null, timeoutMs = 15000, signal = null, admitted = null, maxBytes = ERR_MAX, truncate = true, detailed = false } = {}) {
    return new Promise(resolve => {
      if (signal?.aborted || (admitted && !admitted())) return resolve(admitted && !signal?.aborted ? { blocked: true } : detailed ? { error: 'aborted' } : null);
      let done = false, req = null;
      const fail = code => end(detailed ? { error: code || 'network' } : null);
      const end = v => { if (!done) { done = true; signal?.removeEventListener('abort', cancel); clearTimeout(timer); resolve(v); } };
      const cancel = () => { if (!done) { try { req?.destroy(); } catch { /* ignore */ } fail('aborted'); } };
      const timer = setTimeout(() => { try { req?.destroy(new Error('timeout')); } catch { /* ignore */ } fail('timeout'); }, timeoutMs);
      timer.unref?.();
      try {
        const target = /^https?:\/\//.test(path) ? new URL(path) : null;   // path 可以写完整的网址（必须还是这个 endpoint 自己的 host），也可以写相对于 base_url 的路径
        req = ep.transport.request({ hostname: ep.url.hostname, port: ep.url.port || undefined, method, path: target && target.origin === ep.url.origin ? target.pathname + target.search : ep.prefix + path, agent: ep.agent, headers: body ? { ...headers, 'content-length': Buffer.byteLength(body) } : headers }, res => {
          this.readAll(res, { maxBytes, truncate }).then(b => end({ status: res.statusCode, text: b.toString('utf8'), headers: res.headers }), e => fail(e?.code || 'read-error'));
        });
        req.on('error', e => fail(e?.code || 'network'));
        if (signal) signal.addEventListener('abort', cancel, { once: true });
        req.end(body);
      } catch (e) { fail(e?.code || 'request-error'); }
    });
  }
  sleep(ms, signal = null) {                              // 可中止的等待（退避、403 重试）
    return new Promise(resolve => {
      if (signal?.aborted) return resolve(false);
      const t = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve(true); }, ms);
      const cancel = () => { clearTimeout(t); resolve(false); };
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
}

// ---- 边收边压边发 ----
// 以前是"收完客户端的请求体 → 压缩 → 再发给上游"，两程串着走（AnZhi-PC 上实测收 2 MB 要半秒、6 MB 要两秒多，这段时间白白加在首字节上）。
// 现在第一次发的时候不等收完：收到多少就压多少、发多少（不带 Content-Length 的分块上传，中转实测收，2026-12-10），收和传同时进行。
// 请求体仍然整份留在内存里：换 key / 换模型重发时用的是完整的 Buffer。上游哪天不收分块上传了（见 handle），同一个请求改回"收完再发"重发。
export class StreamBody {
  // onFail(e)：请求体收完之前出了问题（预算不够 / 超限 / 卡住）时告诉调用方 —— 它可能正在排队、退避、往上游发，不会再回来拿请求体；没有人接手的话就只让 head() / full() 抛这个错
  constructor(req, t, budget = null, onFail = null) {
    this.req = req; this.t = t; this.budget = budget; this.onFail = onFail; this.cs = []; this.len = 0; this.tap = null; this.buf = null; this.over = false; this.paused = false; this.headDone = false; this.error = null;
    let head, done;
    this.headP = new Promise((res, rej) => { head = res; this.rejectHead = rej; });
    this.done = new Promise(res => { done = res; });
    const fin = ok => {                                   // 客户端的请求体收完了（ok）或者中途断了（!ok）
      clearTimeout(this.timer);
      if (this.over) return;
      this.over = true;
      const tap = this.tap; this.tap = null;
      if (this.paused) { this.paused = false; req.resume(); }
      if (req.trace) { req.trace.readMs = Date.now() - req.trace.t0; req.trace.bytes = this.len; }
      if (!this.headDone) { this.headDone = true; head(this.headOf()); }
      if (tap) { if (ok) tap.fin(); else tap.abort(); }
      done();
    };
    const arm = () => { clearTimeout(this.timer); if (t.limits.uploadIdleTimeoutMs && !this.over) { this.timer = setTimeout(() => { this.fail(new TransportError('upload-idle', 'request upload stalled')); }, t.limits.uploadIdleTimeoutMs); this.timer.unref?.(); } };
    req.on('data', c => {
      if (this.over) return;
      this.len += c.length;
      if (this.len > t.limits.maxRequestBytes) { t.rejected.tooLarge++; return this.fail(new TransportError('too-large', 'request body too large')); }
      if (this.budget && !this.budget.add(c.length)) return this.fail(new TransportError('budget', 'buffer budget exceeded', { status: 503 }));
      this.cs.push(c);
      if (!this.headDone && this.len >= 256) { this.headDone = true; head(this.headOf()); }
      if (this.tap) {
        let ok = true;
        try { ok = this.tap.put(c); } catch { ok = true; }                           // 水龙头那边自己出错会走它的失败处理，这里不再喂就是了
        if (ok === false && !this.paused) { this.paused = true; req.pause(); }      // 上游收得慢：让客户端也慢下来（内存里不留两份）
      }
      arm();
    });
    req.on('end', () => fin(true));
    req.on('error', () => fin(false));
    req.on('close', () => fin(false));
    arm();
  }
  fail(e) {                                               // 超过上限 / 预算 / 上传卡住：不再存了（剩下的上传丢掉，见 drainRest），等着的几个 Promise 都以这个错结束
    if (this.over && this.error) return;
    this.error = e; this.over = true;
    clearTimeout(this.timer);
    this.tap = null;
    this.paused = false; try { this.req.resume(); } catch { /* ignore */ } drainRest(this.req, this.t);   // 413 / 503 / 408 都一样：剩下的上传丢掉，连接留给下一个请求（见 drainRest）
    if (!this.headDone) { this.headDone = true; this.rejectHead(e); }
    this.rejectFull = e;
    this.doneResolvers?.forEach(r => r());
    if (this.onFail) { try { this.onFail(e); } catch { /* ignore */ } }
  }
  headOf() { return this.cs.length === 1 ? this.cs[0].subarray(0, 256) : Buffer.concat(this.cs, Math.min(this.len, 256)); }
  discard() {                                              // 代理已经提前应答了（请求体还没收完；2026-12-17e）：剩下的上传有多少丢多少、一块都不留（见 drainRest）；还等着完整请求体的几个等待以 client-aborted 结束
    if (this.over) return;
    this.over = true; this.cs = []; this.buf = null; clearTimeout(this.timer);
    this.untap();                                          // 之后的块不再喂给上游；被暂停的客户端放行
    if (!this.headDone) { this.headDone = true; this.rejectHead(CLIENT_ABORTED); }
    this.rejectFull = CLIENT_ABORTED;
    this.doneResolvers?.forEach(r => r());
    drainRest(this.req, this.t);
  }
  head() { return this.headP; }                           // 开头的 256 字节（读 model 用）；请求体更短就是整份
  untap() {                                               // 摘掉水龙头（之后的块只留在内存里）；被暂停的客户端放行
    this.tap = null;
    if (!this.error && this.paused) { this.paused = false; this.req.resume(); }
  }
  flow() { if (!this.error && this.paused) { this.paused = false; this.req.resume(); } }
  async full() {                                          // 完整的请求体：客户端还没发完就等它发完（重发 / 改 model 用）
    this.untap();
    if (!this.over) await Promise.race([this.done, new Promise(r => { (this.doneResolvers ||= []).push(r); })]);   // 正常收完走 done；中途超限 / 卡住走 fail() 那边
    if (this.error) throw this.error;
    if (!this.buf) {
      this.buf = this.cs.length === 1 ? this.cs[0] : Buffer.concat(this.cs, this.len);
      this.cs = [];
    }
    return this.buf;
  }
  send(ep, options, tr, hooks = {}) {
    const t = this, level = this.t.gzip.level;
    return new Promise((resolve, reject) => {
      let settled = false, fed = false, out = 0, endOk;
      const state = newSendState();
      const ended = new Promise(r => { endOk = r; });     // 请求体已经全部交给上游（req.end 已调用）
      const gz = zlib.createGzip({ level, writableHighWaterMark: 1 << 20 });   // 输入侧攒到 1 MB 没压完才算"上游收得慢"（默认 16 KB 比一块请求体还小，会一块一停）
      let req, cleanup = NOOP_CLEANUP;
      try {
        req = ep.transport.request(options, async res => {
          if (settled) return;
          state.responseReceived = true;
          cleanup();
          if (!fed) {
            if (res.statusCode >= 300 && !t.over) {
              // 上游在客户端发完之前就回了错：不再往上发；这条上游连接带着半截请求体不能复用，应答被读完之后就掐掉。
              // 错误应答不用等：调用方读完它再决定换 key / 换模型，到那时才需要完整请求体（full() 会等客户端发完）
              t.untap();
              const kill = () => { gz.destroy(); req.destroy(); };   // 客户端那边的应答流读完（或断了）之后 'end' / 'close' 都会来，两个都挂上保险
              res.on('end', kill); res.on('close', kill); res.on('error', kill);
            } else {
              await ended; if (settled) return;            // 成功的应答不该早于请求体发完；真遇到了就等发完再交出去（这条连接之后才能干净地复用）
            }
          }
          t.untap();
          if (tr) { tr.bytes = t.len; tr.gzBytes = out; tr.stream = 1; }
          req.streamed = true;
          resolve({ req, res });
        });
      } catch (e) { settled = true; try { gz.destroy(); } catch { /* ignore */ } reject(failWithState(e, state)); return; }
      state.created = true; cleanup = attachSendState(req, state);
      if (tr) { const tUp = Date.now(); if (!tr.firstUpAt) tr.firstUpAt = tUp; tr.lastUpAt = tUp; }   // 2027-01-02a：同 Transport.send 整份发送处
      const fail = e => { if (settled) return; settled = true; cleanup(); t.untap(); gz.destroy(); req.destroy(); reject(failWithState(e, state)); };
      try { if (typeof hooks.onCreated === 'function') hooks.onCreated(req, state); }
      catch (e) { fail(e); return; }
      gz.on('data', c => { out += c.length; state.wrote = true; if (!req.destroyed && !req.write(c)) { gz.pause(); req.once('drain', () => gz.resume()); } });
      gz.on('end', () => { fed = true; endOk(); if (!req.destroyed) req.end(); });
      gz.on('drain', () => t.flow());
      gz.on('error', fail);                               // 压缩流出错：这次发送作废，调用方按网络错误重发
      req.on('error', fail);                              // 连不上 / 对端复位 / 空闲超时（应答开始之后的错由调用方的 res 'error' 处理）
      req.setTimeout(t.t.idleMs, () => { cleanup(); req.destroy(new Error('upstream idle timeout')); });
      if (t.over && t.error) return fail(t.error);
      for (const c of t.cs) gz.write(c);                  // 已经到手的块先压了发出去（它们本来就在内存里，不看背压）
      if (t.over) gz.end(); else t.tap = { put: c => gz.write(c), fin: () => gz.end(), abort: () => fail(CLIENT_ABORTED) };
    });
  }
}
// ---- 动态并发控制（压榨基准+超发 / 小体超发保队头 / 稳态公平排队 23c / 重试保位，2026-12-24b）----
// 没撞过并发限流的模型 limit === Infinity，归零即删出 gates（零稳态开销）；
// 压榨模式（adaptive）：把探测到的基准上限 limit 与实际放行上限 effectiveLimit = limit + boost 拆开；
//   · 饿态/恢复期（!(limit >= 2 && confirmed >= limit && boostConsecFails >= 1)）：允许 full boost，超发节流 0.8s→1.5s→2.5s→4s（500ms 内合并）；
//   · 饱和态（limit >= 2 && confirmed >= limit && boostConsecFails >= 1）：超发并发封顶 1 个探针，节流 2s→4s→6s；
//   · 超发挑队跳过公平队头并优先选最小请求体（bodyBytes），避免大请求反复被踢去上传必败 403；单人大请求在饱和态也不踢去超发；
//   · 超发槽位撞 403（且 otherInFlight >= limit）不压低基准、仅短节流，基准槽仍 0ms 放行；otherInFlight < limit 时回落基准保护/缩容；
//   · 超发拿到真并发 2xx（confirmed > limit）立刻拉升基准并清掉超发节流；
//   · 稳态基准槽抗单次毛刺（10s 内第 2 次才降 1，暂停 spikePauseMs=500ms）；连续成功满 baseProbeMs 自动向 peakConfirmed 回弹；
// 稳态模式（smooth = 23c）：boost=0、fair=true、timerProbe=true、15s/60s/300s、无毛刺保护与自动回弹；
// 排队超时返回短 Retry-After（默认 ≤5s），并保留会话原排队 t0 信用供重连保位，避免客户端停下。
export class AdaptiveConcurrency {
  constructor({ now = () => Date.now(), log = () => {}, baseProbeMs = 8000, maxProbeMs = 30000, idleResetMs = 120000, unlockLimit = 32, maxLimit = 64, fairPenaltyCapMs = 60000, fairHalfLifeMs = 120000, retryCreditTtlMs = 30000, fair = true, timerProbe = true, boost = 0, boostPacesMs = [800, 1500, 2500, 4000], boostSatPacesMs = [2000, 4000, 6000], boostLargeBytes = 512 * 1024, spikePauseMs = 500, boostCoalesceMs = 500, spikeGuard = false, spikeWindowMs = 10000, autoRecover = false, priorityOf = null } = {}) {
    this.now = now; this.log = log;
    this.priorityOf = typeof priorityOf === 'function' ? priorityOf : null;
    this._defaultBaseProbeMs = baseProbeMs; this._defaultMaxProbeMs = maxProbeMs; this._defaultIdleResetMs = idleResetMs;
    this._defaultBoost = Math.max(0, Math.min(16, Number(boost) || 0));
    this.baseProbeMs = baseProbeMs; this.maxProbeMs = maxProbeMs; this.idleResetMs = idleResetMs;
    this.unlockLimit = unlockLimit; this.maxLimit = maxLimit;
    this.fairPenaltyCapMs = fairPenaltyCapMs; this.fairHalfLifeMs = fairHalfLifeMs; this.retryCreditTtlMs = retryCreditTtlMs;
    this.fair = !!fair; this.timerProbe = !!timerProbe;
    this.mode = 'adaptive';
    this.boost = this._defaultBoost;
    this.boostPacesMs = Array.isArray(boostPacesMs) && boostPacesMs.length ? boostPacesMs : [800, 1500, 2500, 4000];
    this.boostSatPacesMs = Array.isArray(boostSatPacesMs) && boostSatPacesMs.length ? boostSatPacesMs : [2000, 4000, 6000];
    this.boostLargeBytes = Math.max(0, Number(boostLargeBytes) || 512 * 1024);
    this.spikePauseMs = Math.max(20, Number(spikePauseMs) || 500);
    this.boostCoalesceMs = Math.max(0, Number(boostCoalesceMs) || 500);
    this.spikeGuard = !!spikeGuard;
    this.spikeWindowMs = Math.max(0, Number(spikeWindowMs) || 10000);
    this.autoRecover = !!autoRecover;
    this.gates = new Map();
  }
  setMode(mode, { boost } = {}) {
    const now = this.now();
    if (mode === 'smooth') {
      this.mode = 'smooth'; this.boost = 0; this.fair = true; this.timerProbe = true; this.spikeGuard = false; this.autoRecover = false;
      this.baseProbeMs = 15000; this.maxProbeMs = 60000; this.idleResetMs = 300000;
      for (const [key, s] of this.gates) {
        this._clearBoostTimer(s);
        s.boostPauseUntil = 0; s.boostConsecFails = 0; s.lastBoostLimitAt = 0;
        s.spikeCount = 0; s.spikeAt = 0;
        if (s.probeIntervalMs < this.baseProbeMs) s.probeIntervalMs = this.baseProbeMs;
        if (s.queue.length > 0 && s.inFlight >= s.limit) this._scheduleProbe(key, s, now);
      }
      return;
    }
    this.mode = 'adaptive';
    this.boost = Number.isInteger(boost) && boost >= 0 ? Math.min(16, boost) : this._defaultBoost;
    this.fair = true; this.timerProbe = true; this.spikeGuard = true; this.autoRecover = true;
    this.baseProbeMs = this._defaultBaseProbeMs; this.maxProbeMs = this._defaultMaxProbeMs; this.idleResetMs = this._defaultIdleResetMs;
    for (const [key, s] of this.gates) {
      if (s.probeIntervalMs > this.maxProbeMs) s.probeIntervalMs = this.maxProbeMs;
      if (this.boost > 0) this._clearProbeTimer(s);
      this._drain(key, s, now);
    }
  }
  _getOrCreate(key) {
    let s = this.gates.get(key);
    if (!s) {
      s = {
        limit: Infinity, inFlight: 0, confirmed: 0, queue: [],
        lastLimitAt: 0, lastChangeAt: 0, lastLogAt: 0, successSince: 0, engagedAt: 0,
        probeIntervalMs: this.baseProbeMs, probingUp: false, prevLimit: Infinity,
        consecZeroFails: 0, pauseUntil: 0, resumeTimer: null, probeTimer: null,
        boostPauseUntil: 0, boostResumeTimer: null, boostConsecFails: 0, lastBoostLimitAt: 0,
        spikeCount: 0, spikeAt: 0,
        sessionActive: new Map(), sessionBusy: new Map(), sessionRetryT0: new Map(),
        peakInFlight: 0, peakConfirmed: 0, totalLimited: 0, totalQueued: 0, totalProbesUp: 0, totalProbeOk: 0,
        totalBoosted: 0, totalBoostLimited: 0, totalOverflow: 0,
      };
      this.gates.set(key, s);
    }
    return s;
  }
  _effectiveLimit(s) { return s.limit < Infinity ? Math.min(this.maxLimit, s.limit + this.boost) : Infinity; }
  _isSaturated(s) { return s.limit < Infinity && s.limit >= 2 && s.confirmed >= s.limit && s.boostConsecFails >= 1; }
  _boostMaxInFlight(s) {
    const eff = this._effectiveLimit(s);
    if (!(this.boost > 0) || s.limit === Infinity) return eff;
    return this._isSaturated(s) ? Math.min(eff, s.limit + 1) : eff;
  }
  _waiterBytes(w) {
    const raw = typeof w.getBytes === 'function' ? Number(w.getBytes()) : Number(w.bodyBytes);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }
  _waiterPriority(w, key = '') {
    if (typeof this.priorityOf === 'function' && w.session) {
      const p = this.priorityOf(w.session, key);
      if (Number.isFinite(p)) return Math.max(-4, Math.min(4, Math.trunc(p)));
    }
    const p = Number(w.priority);
    return Number.isFinite(p) ? Math.max(-4, Math.min(4, Math.trunc(p))) : 0;
  }
  _lowerInFlightCount(key, s, myPrio) {
    if (s.inFlight <= 0) return 0;
    let tracked = 0, lower = 0;
    for (const [sid, cnt] of s.sessionActive) {
      if (!(cnt > 0)) continue;
      tracked += cnt;
      const p = this._waiterPriority({ session: sid, priority: 0 }, key);
      if (p < myPrio) lower += cnt;
    }
    const anon = Math.max(0, s.inFlight - tracked);
    if (anon > 0 && 0 < myPrio) lower += anon;
    return lower;
  }
  _canOverflowWaiter(key, s, w, now) {
    if (!w.overflowEnabled) return false;
    if (now < w.overflowAt) return false;
    const myPrio = this._waiterPriority(w, key);
    if (myPrio >= 2) return false;   // 强制模型（优先级 >= 2）永不因超额强切
    return this._lowerInFlightCount(key, s, myPrio) === 0;
  }
  _drainOverflowWaiters(key, s, now) {
    if (!s.queue.length) return;
    for (let i = s.queue.length - 1; i >= 0; i--) {
      const w = s.queue[i];
      if (!this._canOverflowWaiter(key, s, w, now)) continue;
      s.queue.splice(i, 1);
      w.overflow(now);
    }
    if (s.queue.length === 0) {
      if (s.resumeTimer) { clearTimeout(s.resumeTimer); s.resumeTimer = null; s.pauseUntil = 0; }
      this._clearProbeTimer(s);
      this._clearBoostTimer(s);
    }
  }
  isEngaged(key) { const s = this.gates.get(key); return !!(s && s.limit < Infinity); }
  inFlightOf(key) { const s = this.gates.get(key); return s ? s.inFlight : 0; }
  limitOf(key) { const s = this.gates.get(key); return s ? s.limit : Infinity; }
  effectiveLimitOf(key) { const s = this.gates.get(key); return s ? this._effectiveLimit(s) : Infinity; }
  noteOverflow(key) { const s = this.gates.get(key); if (s) s.totalOverflow++; }
  isAtCeiling(key, now = this.now()) {
    const s = this.gates.get(key);
    if (!s || s.limit === Infinity) return false;
    if (s.queue.length === 0 && s.lastLimitAt > 0 && now - s.lastLimitAt >= this.idleResetMs) return false;
    return s.inFlight >= s.limit || now < s.pauseUntil;
  }
  shouldOverflow(key, { allowBoost = true, bodyBytes = 0, session = '', priority = 0 } = {}) {
    const s = this.gates.get(key);
    if (!s || s.limit === Infinity) return false;
    const now = this.now();
    if (s.queue.length === 0 && s.lastLimitAt > 0 && now - s.lastLimitAt >= this.idleResetMs) return false;
    if (s.inFlight < s.limit && now >= s.pauseUntil) return false;
    if (s.queue.length > 0) return true;
    if (this.boost > 0) {
      const reqBytes = Number(bodyBytes) > 0 ? Number(bodyBytes) : 0;
      const myPrio = this._waiterPriority({ session, priority }, key);
      const sat = this._isSaturated(s);
      const higherQueued = s.queue.some(w => this._waiterPriority(w, key) > myPrio && w.allowBoost && !(sat && this._waiterBytes(w) > this.boostLargeBytes));
      if (allowBoost && s.inFlight < s.limit + 1 && now >= s.pauseUntil && now >= s.boostPauseUntil && !(sat && reqBytes > this.boostLargeBytes) && !higherQueued) return false;
      return true;
    }
    if (s.inFlight >= s.limit && now >= s.pauseUntil && !s.probingUp && s.limit < this.maxLimit
        && now - Math.max(s.lastLimitAt, s.lastChangeAt) >= s.probeIntervalMs
        && (s.successSince >= Math.max(2, s.limit) || (this.timerProbe && s.confirmed >= s.limit && s.confirmed > 0))) return false;
    return true;
  }
  wouldQueue(key, { allowBoost = true, bodyBytes = 0, session = '', priority = 0 } = {}) {
    const s = this.gates.get(key);
    if (!s || s.limit === Infinity) return false;
    const now = this.now();
    if (s.queue.length === 0 && s.lastLimitAt > 0 && now - s.lastLimitAt >= this.idleResetMs) return false;
    if (s.inFlight < s.limit && now >= s.pauseUntil) return false;
    const reqBytes = Number(bodyBytes) > 0 ? Number(bodyBytes) : 0;
    const myPrio = this._waiterPriority({ session, priority }, key);
    const sat = this._isSaturated(s);
    const higherQueued = s.queue.some(w => this._waiterPriority(w, key) > myPrio && w.allowBoost && !(sat && this._waiterBytes(w) > this.boostLargeBytes));
    if (allowBoost && this.boost > 0 && s.inFlight < this._boostMaxInFlight(s) && now >= s.pauseUntil && now >= s.boostPauseUntil && !(sat && reqBytes > this.boostLargeBytes) && !higherQueued) return false;
    if (this.boost === 0 && s.inFlight >= s.limit && now >= s.pauseUntil && this._canProbeUp(s, now)) return false;
    return true;
  }
  _clearProbeTimer(s) {
    if (s.probeTimer) { clearTimeout(s.probeTimer); s.probeTimer = null; }
  }
  _clearBoostTimer(s) {
    if (s.boostResumeTimer) { clearTimeout(s.boostResumeTimer); s.boostResumeTimer = null; }
  }
  _scheduleBoostResume(key, s, now) {
    this._clearBoostTimer(s);
    if (!(this.boost > 0) || s.limit === Infinity || s.boostPauseUntil <= now || s.queue.length === 0 || this._boostWaiterIndex(key, s, now) < 0) return;
    const waitMs = Math.max(10, s.boostPauseUntil - now);
    s.boostResumeTimer = setTimeout(() => {
      s.boostResumeTimer = null;
      const t = this.now();
      if (t >= s.boostPauseUntil) s.boostPauseUntil = 0;
      this._drain(key, s, t);
      this._cleanup(key, s);
    }, waitMs);
    s.boostResumeTimer.unref?.();
  }
  _incSession(s, sid) {
    if (!sid) return;
    s.sessionActive.set(sid, (s.sessionActive.get(sid) || 0) + 1);
  }
  _decSession(s, sid) {
    if (!sid) return;
    const n = (s.sessionActive.get(sid) || 0) - 1;
    if (n <= 0) s.sessionActive.delete(sid);
    else s.sessionActive.set(sid, n);
  }
  _decayedBusy(s, sid, now) {
    if (!sid) return 0;
    const rec = s.sessionBusy.get(sid);
    if (!rec) return 0;
    const elapsed = Math.max(0, now - rec.at);
    if (elapsed > this.fairHalfLifeMs * 4) { s.sessionBusy.delete(sid); return 0; }
    return rec.ms * Math.pow(0.5, elapsed / this.fairHalfLifeMs);
  }
  _recordSessionBusy(s, sid, durationMs, now) {
    if (!sid || !(durationMs > 0)) return;
    const cur = this._decayedBusy(s, sid, now);
    s.sessionBusy.set(sid, { ms: Math.min(this.fairPenaltyCapMs * 4, cur + durationMs), at: now });
    if (s.sessionBusy.size > 256) {
      for (const [k, rec] of s.sessionBusy) if (now - rec.at > this.fairHalfLifeMs * 4) s.sessionBusy.delete(k);
    }
  }
  _consumeRetryT0(s, sid, now) {
    if (!sid) return 0;
    const rec = s.sessionRetryT0.get(sid);
    if (!rec) return 0;
    s.sessionRetryT0.delete(sid);
    return rec.expiresAt > now ? rec.t0 : 0;
  }
  _saveRetryT0(s, sid, origT0, now) {
    if (!sid || !(origT0 > 0)) return;
    s.sessionRetryT0.set(sid, { t0: origT0, expiresAt: now + this.retryCreditTtlMs });
    if (s.sessionRetryT0.size > 256) {
      for (const [k, rec] of s.sessionRetryT0) if (rec.expiresAt <= now) s.sessionRetryT0.delete(k);
    }
  }
  _fairHeadIndex(key, s, now) {
    if (!s.queue.length) return -1;
    let bestIdx = -1, bestPrio = -Infinity, bestActive = Infinity, bestEffT0 = Infinity;
    for (let i = 0; i < s.queue.length; i++) {
      const w = s.queue[i];
      const prio = this._waiterPriority(w, key);
      const active = this.fair && w.session ? (s.sessionActive.get(w.session) || 0) : 0;
      const busy = this.fair && w.session ? this._decayedBusy(s, w.session, now) : 0;
      const effT0 = this.fair ? w.t0 + Math.min(this.fairPenaltyCapMs, busy * 0.5) : w.t0;
      if (prio > bestPrio || (prio === bestPrio && (active < bestActive || (active === bestActive && effT0 < bestEffT0)))) {
        bestIdx = i; bestPrio = prio; bestActive = active; bestEffT0 = effT0;
      }
    }
    return bestIdx;
  }
  _popFairWaiter(key, s, now, requireBoost = false) {
    if (!s.queue.length) return null;
    if (!requireBoost) {
      const idx = this._fairHeadIndex(key, s, now);
      return idx >= 0 ? s.queue.splice(idx, 1)[0] : null;
    }
    let bestIdx = -1, bestPrio = -Infinity, bestActive = Infinity, bestEffT0 = Infinity;
    for (let i = 0; i < s.queue.length; i++) {
      const w = s.queue[i];
      if (!w.allowBoost) continue;
      const prio = this._waiterPriority(w, key);
      const active = this.fair && w.session ? (s.sessionActive.get(w.session) || 0) : 0;
      const busy = this.fair && w.session ? this._decayedBusy(s, w.session, now) : 0;
      const effT0 = this.fair ? w.t0 + Math.min(this.fairPenaltyCapMs, busy * 0.5) : w.t0;
      if (prio > bestPrio || (prio === bestPrio && (active < bestActive || (active === bestActive && effT0 < bestEffT0)))) {
        bestIdx = i; bestPrio = prio; bestActive = active; bestEffT0 = effT0;
      }
    }
    return bestIdx >= 0 ? s.queue.splice(bestIdx, 1)[0] : null;
  }
  _boostWaiterIndex(key, s, now) {
    if (!s.queue.length) return -1;
    const headIdx = this._fairHeadIndex(key, s, now);
    const sat = this._isSaturated(s);
    const head = headIdx >= 0 ? s.queue[headIdx] : null;
    const headPrio = head ? this._waiterPriority(head, key) : -Infinity;
    const headCanBoost = !!(head && head.allowBoost && !(sat && this._waiterBytes(head) > this.boostLargeBytes));
    let bestIdx = -1, bestPrio = -Infinity, bestBytes = Infinity, bestT0 = -Infinity;
    for (let i = 0; i < s.queue.length; i++) {
      if (i === headIdx) continue;
      const w = s.queue[i];
      if (!w.allowBoost) continue;
      const prio = this._waiterPriority(w, key);
      if (headCanBoost && prio < headPrio) continue;
      const bytes = this._waiterBytes(w);
      if (prio > bestPrio || (prio === bestPrio && (bytes < bestBytes || (bytes === bestBytes && w.t0 > bestT0)))) {
        bestIdx = i; bestPrio = prio; bestBytes = bytes; bestT0 = w.t0;
      }
    }
    if (bestIdx >= 0) return bestIdx;
    return headCanBoost ? headIdx : -1;
  }
  _popBoostWaiter(key, s, now) {
    const idx = this._boostWaiterIndex(key, s, now);
    return idx >= 0 ? s.queue.splice(idx, 1)[0] : null;
  }
  _maybeDisengage(key, s, now) {
    if (s.limit < Infinity && s.queue.length === 0 && s.lastLimitAt > 0 && now - s.lastLimitAt >= this.idleResetMs) {
      s.limit = Infinity; s.probingUp = false; s.probeIntervalMs = this.baseProbeMs; s.consecZeroFails = 0; s.pauseUntil = 0;
      s.engagedAt = 0; s.boostPauseUntil = 0; s.boostConsecFails = 0; s.lastBoostLimitAt = 0; s.spikeCount = 0; s.spikeAt = 0;
      if (s.resumeTimer) { clearTimeout(s.resumeTimer); s.resumeTimer = null; }
      this._clearProbeTimer(s);
      this._clearBoostTimer(s);
      this.log(`动态并发 [${key}] 连续 ${Math.round(this.idleResetMs / 1000)}s 无限流，自动解除并发上限`);
    }
  }
  _probeEligible(s) {
    return s.successSince >= Math.max(2, s.limit) || (this.timerProbe && s.queue.length > 0 && s.confirmed >= s.limit && s.confirmed > 0);
  }
  _canProbeUp(s, now) {
    if (s.limit >= this.maxLimit || s.probingUp || now < s.pauseUntil) return false;
    if (now - Math.max(s.lastLimitAt, s.lastChangeAt) < s.probeIntervalMs) return false;
    return this._probeEligible(s);
  }
  _scheduleProbe(key, s, now) {
    this._clearProbeTimer(s);
    if (!this.timerProbe) return;
    if (s.limit >= this.maxLimit || s.probingUp || s.queue.length === 0 || s.inFlight < s.limit || now < s.pauseUntil) return;
    if (!this._probeEligible(s)) return;
    const waitMs = Math.max(10, Math.max(s.lastLimitAt, s.lastChangeAt) + s.probeIntervalMs - now);
    s.probeTimer = setTimeout(() => {
      s.probeTimer = null;
      const t = this.now();
      if (s.queue.length > 0 && s.inFlight >= s.limit) {
        this._drain(key, s, t);
        if (s.queue.length > 0) this._scheduleProbe(key, s, t);
      }
      this._cleanup(key, s);
    }, waitMs);
    s.probeTimer.unref?.();
  }
  _startProbeUp(key, s, now) {
    this._clearProbeTimer(s);
    s.prevLimit = s.limit;
    const step = s.limit >= 12 ? 2 : 1;
    s.limit = Math.min(this.maxLimit, s.limit + step);
    s.probingUp = true; s.successSince = 0; s.lastChangeAt = now; s.totalProbesUp++;
    this.log(`动态并发 [${key}] 连续成功，试探提升并发上限 ${s.prevLimit} → ${s.limit}`);
  }
  _drain(key, s, now) {
    if (now < s.pauseUntil) return;
    if (this.boost === 0 && s.queue.length > 0 && s.inFlight >= s.limit && this._canProbeUp(s, now)) this._startProbeUp(key, s, now);
    while (s.inFlight < s.limit && s.queue.length > 0) {
      const waiter = this._popFairWaiter(key, s, now, false);
      if (!waiter) break;
      s.inFlight++;
      this._incSession(s, waiter.session);
      if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
      const probedForThis = s.probingUp && s.inFlight > s.prevLimit;
      waiter.enter(probedForThis, false, now);
    }
    const boostMax = this._boostMaxInFlight(s);
    if (this.boost > 0 && s.limit < Infinity && now >= s.boostPauseUntil) {
      while (s.inFlight < boostMax && s.queue.length > 0) {
        const waiter = this._popBoostWaiter(key, s, now);
        if (!waiter) break;
        s.inFlight++; s.totalBoosted++;
        this._incSession(s, waiter.session);
        if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
        waiter.enter(false, true, now);
      }
    }
    this._drainOverflowWaiters(key, s, now);
    if (s.queue.length > 0) {
      if (this.boost > 0 && s.limit < Infinity) {
        this._clearProbeTimer(s);
        if (s.boostPauseUntil > now && this._boostWaiterIndex(key, s, now) >= 0) this._scheduleBoostResume(key, s, now);
      } else {
        this._scheduleProbe(key, s, now);
      }
    } else {
      this._clearProbeTimer(s);
      this._clearBoostTimer(s);
    }
  }
  _cleanup(key, s) {
    if (s.limit === Infinity && s.inFlight === 0 && s.queue.length === 0 && !s.resumeTimer && !s.probeTimer && !s.boostResumeTimer) this.gates.delete(key);
  }
  acquire(key, signal, { maxQueued = 128, timeoutMs = 120000, priorityT0 = 0, session = '', priority = 0, retryAfterS = 5, allowBoost = true, bodyBytes = 0, getBytes = null, overflowWaitMs = null } = {}) {
    const now = this.now(), s = this._getOrCreate(key);
    this._maybeDisengage(key, s, now);
    if (s.queue.length > 0 && now >= s.pauseUntil) this._drain(key, s, now);
    if (s.limit === Infinity || (s.inFlight < s.limit && now >= s.pauseUntil)) {
      s.inFlight++;
      this._incSession(s, session);
      if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
      return Promise.resolve({ waitedMs: 0, queued: false, probedUp: false, boosted: false, enteredAt: now });
    }
    const reqBytesRaw = typeof getBytes === 'function' ? Number(getBytes()) : Number(bodyBytes);
    const reqBytes = Number.isFinite(reqBytesRaw) && reqBytesRaw > 0 ? reqBytesRaw : 0;
    const myPrio = this._waiterPriority({ session, priority }, key);
    const sat = this._isSaturated(s);
    const higherQueued = s.queue.some(w => this._waiterPriority(w, key) > myPrio && w.allowBoost && !(sat && this._waiterBytes(w) > this.boostLargeBytes));
    if (allowBoost && this.boost > 0 && s.limit < Infinity && s.inFlight < this._boostMaxInFlight(s) && now >= s.pauseUntil && now >= s.boostPauseUntil && !(sat && reqBytes > this.boostLargeBytes) && !higherQueued) {
      s.inFlight++; s.totalBoosted++;
      this._incSession(s, session);
      if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
      return Promise.resolve({ waitedMs: 0, queued: false, probedUp: false, boosted: true, enteredAt: now });
    }
    if (this.boost === 0 && s.limit < Infinity && s.inFlight >= s.limit && now >= s.pauseUntil && this._canProbeUp(s, now)) {
      this._startProbeUp(key, s, now);
      s.inFlight++;
      this._incSession(s, session);
      if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
      return Promise.resolve({ waitedMs: 0, queued: false, probedUp: true, boosted: false, enteredAt: now });
    }
    const overflowEnabled = Number.isFinite(overflowWaitMs) && overflowWaitMs >= 0;
    if (overflowEnabled && overflowWaitMs === 0 && myPrio < 2 && this._lowerInFlightCount(key, s, myPrio) === 0) {
      this._cleanup(key, s);
      return Promise.resolve({ waitedMs: 0, queued: false, probedUp: false, boosted: false, overflowed: true, enteredAt: now });
    }
    if (signal?.aborted) { this._cleanup(key, s); return Promise.reject(new TransportError('aborted', 'client aborted while queued')); }
    if (timeoutMs <= 0) { this._cleanup(key, s); return Promise.reject(new TransportError('adaptive-budget', 'retry budget exhausted before adaptive queue')); }
    if (maxQueued && s.queue.length >= maxQueued) { this._cleanup(key, s); return Promise.reject(new TransportError('queue-full', 'adaptive model queue is full', { retryAfter: 2 })); }
    const creditT0 = this.fair && session ? this._consumeRetryT0(s, session, now) : 0;
    const baseT0 = priorityT0 || now;
    const enqueuedAt = now, t0 = creditT0 ? Math.min(baseT0, creditT0) : baseT0;
    const safeRetryAfter = Math.max(1, Math.min(30, Math.round(retryAfterS || 5)));
    s.totalQueued++;
    return new Promise((resolve, reject) => {
      let settled = false, timer = null, overflowTimer = null;
      const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(overflowTimer); signal?.removeEventListener('abort', waiter.cancel); fn(v); };
      const removeWaiter = () => {
        const idx = s.queue.indexOf(waiter);
        if (idx < 0) return false;
        s.queue.splice(idx, 1);
        if (s.queue.length === 0) {
          if (s.resumeTimer) { clearTimeout(s.resumeTimer); s.resumeTimer = null; s.pauseUntil = 0; }
          this._clearProbeTimer(s);
          this._clearBoostTimer(s);
        }
        this._cleanup(key, s);
        return true;
      };
      const waiter = {
        t0,
        session,
        priority: Number(priority) || 0,
        allowBoost: !!allowBoost,
        bodyBytes: Number(bodyBytes) > 0 ? Number(bodyBytes) : 0,
        getBytes: typeof getBytes === 'function' ? getBytes : null,
        overflowEnabled,
        overflowAt: overflowEnabled ? now + overflowWaitMs : Infinity,
        overflow: (at = this.now()) => done(resolve, { waitedMs: Math.max(0, at - enqueuedAt), queued: true, probedUp: false, boosted: false, overflowed: true, enteredAt: at }),
        enter: (probedUp, boosted = false, enteredAt = this.now()) => done(resolve, { waitedMs: Math.max(0, enteredAt - enqueuedAt), queued: true, probedUp: !!probedUp, boosted: !!boosted, enteredAt }),
        cancel: () => { if (removeWaiter()) done(reject, new TransportError('aborted', 'client aborted while queued')); },
      };
      let at = s.queue.length;
      while (at > 0 && s.queue[at - 1].t0 > t0) at--;
      s.queue.splice(at, 0, waiter);
      if (this.boost > 0 && s.limit < Infinity && s.boostPauseUntil > now && this._boostWaiterIndex(key, s, now) >= 0) this._scheduleBoostResume(key, s, now);
      else if (this.boost === 0) this._scheduleProbe(key, s, now);
      if (signal) signal.addEventListener('abort', waiter.cancel, { once: true });
      timer = setTimeout(() => {
        if (removeWaiter()) {
          if (this.fair && session) this._saveRetryT0(s, session, t0, this.now());
          done(reject, new TransportError('adaptive-timeout', 'queued too long for adaptive concurrency slot', { retryAfter: safeRetryAfter }));
        }
      }, timeoutMs);
      timer.unref?.();
      const scheduleOverflowTimer = delayMs => {
        clearTimeout(overflowTimer);
        overflowTimer = setTimeout(() => {
          overflowTimer = null;
          if (settled) return;
          const t = this.now();
          if (t < waiter.overflowAt) { scheduleOverflowTimer(Math.max(1, waiter.overflowAt - t)); return; }
          if (this._canOverflowWaiter(key, s, waiter, t) && removeWaiter()) waiter.overflow(t);
        }, Math.max(0, delayMs));
        overflowTimer.unref?.();
      };
      if (overflowEnabled && overflowWaitMs <= timeoutMs) scheduleOverflowTimer(overflowWaitMs);
      if (signal?.aborted) waiter.cancel();
    });
  }
  markConfirmed(key, { probedUp = false, boosted = false } = {}) {
    void boosted;
    const s = this.gates.get(key);
    if (!s) return;
    const now = this.now();
    s.confirmed++;
    if (s.confirmed > s.peakConfirmed) s.peakConfirmed = s.confirmed;
    s.consecZeroFails = 0;
    s.successSince++;
    if (s.pauseUntil) {
      s.pauseUntil = 0;
      if (s.resumeTimer) { clearTimeout(s.resumeTimer); s.resumeTimer = null; }
    }
    if (s.limit < Infinity && !s.probingUp && s.confirmed > s.limit) {
      const prev = s.limit;
      s.limit = Math.min(this.maxLimit, s.confirmed);
      s.probeIntervalMs = this.baseProbeMs; s.boostConsecFails = 0; s.boostPauseUntil = 0;
      this._clearBoostTimer(s); s.spikeCount = 0; s.spikeAt = 0;
      s.lastChangeAt = now; s.successSince = 0; s.totalProbeOk++;
      this.log(`动态并发 [${key}] 超发证实：同时在途 ${s.confirmed} 路 200，基准上限 ${prev} → ${s.limit}`);
      if (s.limit >= this.unlockLimit) {
        s.limit = Infinity; s.engagedAt = 0; s.lastChangeAt = now;
        this.log(`动态并发 [${key}] 上限已探至 ${this.unlockLimit} 且无限流，自动解除并发上限`);
      }
      this._drain(key, s, now);
      return;
    }
    if (s.probingUp) {
      if (s.confirmed > s.prevLimit) {
        s.probingUp = false; s.probeIntervalMs = this.baseProbeMs; s.totalProbeOk++; s.lastChangeAt = now;
        this.log(`动态并发 [${key}] 上探确认：同时在途 ${s.confirmed} 路 200，上限维持 ${s.limit}`);
        if (s.limit >= this.unlockLimit) {
          s.limit = Infinity; s.engagedAt = 0; s.lastChangeAt = now;
          this.log(`动态并发 [${key}] 上限已探至 ${this.unlockLimit} 且无限流，自动解除并发上限`);
          this._drain(key, s, now);
          return;
        }
      } else if (probedUp && s.inFlight <= s.prevLimit) {
        s.probingUp = false;
      }
    }
    if (this.autoRecover && s.limit < Infinity && s.peakConfirmed > s.limit && s.successSince >= Math.max(2, s.limit) && now - Math.max(s.lastLimitAt, s.lastChangeAt) >= this.baseProbeMs) {
      const prev = s.limit;
      s.limit = Math.min(s.peakConfirmed, s.limit + 1);
      s.successSince = 0; s.lastChangeAt = now; s.spikeCount = 0; s.spikeAt = 0;
      this.log(`动态并发 [${key}] 连续成功无并发限流，基准上限回弹 ${prev} → ${s.limit}（已证实峰值 ${s.peakConfirmed}）`);
      this._drain(key, s, now);
      return;
    }
    if (s.queue.length > 0 && s.inFlight >= s.limit && this.boost === 0) {
      if (this._canProbeUp(s, now)) this._drain(key, s, now);
      else this._scheduleProbe(key, s, now);
    }
  }
  release(key, { confirmed = false, session = '', durationMs = 0 } = {}) {
    const s = this.gates.get(key);
    if (!s) return;
    const now = this.now();
    s.inFlight = Math.max(0, s.inFlight - 1);
    this._decSession(s, session);
    if (s.inFlight === 0) s.sessionActive.clear();
    if (confirmed) {
      s.confirmed = Math.max(0, s.confirmed - 1);
      if (session && durationMs > 0) this._recordSessionBusy(s, session, durationMs, now);
    }
    if (s.probingUp && s.inFlight <= s.prevLimit && s.confirmed <= s.prevLimit) s.probingUp = false;
    this._drain(key, s, now);
    this._cleanup(key, s);
  }
  releaseOnLimit(key, { engage = true, paceWaits = null, probedUp = false, boosted = false, session = '' } = {}) {
    const s = this.gates.get(key);
    if (!s) return { otherInFlight: 0, limit: Infinity, effectiveLimit: Infinity, paced: false, boostPaced: false, spikeGuarded: false, paceMs: 0 };
    const now = this.now();
    s.inFlight = Math.max(0, s.inFlight - 1);
    this._decSession(s, session);
    if (s.inFlight === 0) s.sessionActive.clear();
    const otherInFlight = s.inFlight;
    if (engage) {
      const wasProbing = s.probingUp || !!probedUp;
      if ((boosted || this.boost > 0) && s.limit < Infinity && otherInFlight >= s.limit && !wasProbing) {
        if (s.lastBoostLimitAt && now - s.lastBoostLimitAt >= this.maxProbeMs) s.boostConsecFails = 0;
        if (!s.lastBoostLimitAt || now - s.lastBoostLimitAt >= this.boostCoalesceMs) {
          s.boostConsecFails++;
          s.lastBoostLimitAt = now;
        } else if (s.boostConsecFails === 0) {
          s.boostConsecFails = 1;
        }
        const paces = (s.confirmed >= s.limit && s.limit >= 2) ? this.boostSatPacesMs : this.boostPacesMs;
        const boostPaceMs = Math.max(20, Math.round(paces[Math.min(s.boostConsecFails - 1, paces.length - 1)]));
        s.boostPauseUntil = Math.max(s.boostPauseUntil, now + boostPaceMs);
        s.lastLimitAt = now; s.totalLimited++; s.totalBoostLimited++;
        if (now - s.lastLogAt >= 10000) {
          s.lastLogAt = now;
          this.log(`动态并发 [${key}] 超发槽位触发限流，维持基准 ${s.limit}（放行 ${this._effectiveLimit(s)}，在途 ${otherInFlight}，排队 ${s.queue.length}，超发暂歇 ${(boostPaceMs / 1000).toFixed(1)}s）`);
        }
        this._drain(key, s, now);
        this._cleanup(key, s);
        return { otherInFlight, limit: s.limit, effectiveLimit: this._effectiveLimit(s), paced: false, boostPaced: true, spikeGuarded: false, paceMs: boostPaceMs };
      }
      const coldStart = s.limit === Infinity;
      const inColdWindow = !coldStart && s.engagedAt > 0 && s.peakConfirmed < s.limit && (now - s.engagedAt < 3000);
      const canSpikeGuard = this.spikeGuard && !coldStart && !inColdWindow && !wasProbing && s.limit > 1;
      if (canSpikeGuard && !(s.spikeAt > 0 && now - s.spikeAt <= this.spikeWindowMs)) {
        s.spikeAt = now; s.spikeCount = 1; s.lastLimitAt = now; s.totalLimited++;
        if (this.boost > 0) s.boostPauseUntil = Math.max(s.boostPauseUntil, now + this.boostPacesMs[0]);
        const paceMs = otherInFlight === 0 ? Math.max(20, Math.round(Array.isArray(paceWaits) && paceWaits.length ? paceWaits[0] : 1000)) : this.spikePauseMs;
        s.pauseUntil = Math.max(s.pauseUntil, now + paceMs);
        if (s.resumeTimer) clearTimeout(s.resumeTimer);
        s.resumeTimer = setTimeout(() => {
          s.resumeTimer = null; s.pauseUntil = 0;
          const t = this.now();
          this._drain(key, s, t);
          if (s.queue.length > 0 && this.boost === 0) this._scheduleProbe(key, s, t);
          this._cleanup(key, s);
        }, paceMs);
        s.resumeTimer.unref?.();
        if (now - s.lastLogAt >= 10000) {
          s.lastLogAt = now;
          this.log(`动态并发 [${key}] 偶发并发限流，暂保基准 ${s.limit}（在途 ${otherInFlight}，暂停 ${(paceMs / 1000).toFixed(1)}s 后复试）`);
        }
        return { otherInFlight, limit: s.limit, effectiveLimit: this._effectiveLimit(s), paced: true, boostPaced: false, spikeGuarded: true, paceMs };
      }
      s.probingUp = false;
      this._clearProbeTimer(s);
      s.spikeCount = 0; s.spikeAt = 0;
      if (coldStart) s.engagedAt = now;
      if (wasProbing) s.probeIntervalMs = Math.min(this.maxProbeMs, s.probeIntervalMs * 2);
      const target = canSpikeGuard
        ? (otherInFlight > 0 ? Math.max(1, Math.min(s.limit - 1, otherInFlight)) : Math.max(1, s.limit - 1))
        : (wasProbing && s.prevLimit < Infinity ? Math.max(1, Math.min(s.prevLimit, otherInFlight)) : Math.max(1, otherInFlight));
      const oldLimit = s.limit;
      s.limit = Math.min(s.limit, target);
      s.lastLimitAt = now; s.lastChangeAt = now; s.successSince = 0; s.totalLimited++;
      if (this.boost > 0) s.boostPauseUntil = Math.max(s.boostPauseUntil, now + this.boostPacesMs[0]);
      if (s.limit !== oldLimit || now - s.lastLogAt >= 10000) {
        s.lastLogAt = now;
        const effStr = this.boost > 0 ? `，放行 ${this._effectiveLimit(s)}` : '';
        this.log(`动态并发 [${key}] 触发并发限流，上限 ${oldLimit === Infinity ? '不限' : oldLimit} → ${s.limit}${effStr}（在途 ${otherInFlight}，排队 ${s.queue.length}，下次上探间隔 ${Math.round(s.probeIntervalMs / 1000)}s）`);
      }
    }
    if (engage && otherInFlight === 0 && s.queue.length > 0) {
      s.consecZeroFails++;
      const seq = Array.isArray(paceWaits) && paceWaits.length ? paceWaits : [1000, 2000, 3000];
      const paceMs = Math.max(20, Math.round(seq[Math.min(s.consecZeroFails - 1, seq.length - 1)]));
      s.pauseUntil = now + paceMs;
      if (s.resumeTimer) clearTimeout(s.resumeTimer);
      s.resumeTimer = setTimeout(() => {
        s.resumeTimer = null; s.pauseUntil = 0;
        const t = this.now();
        this._drain(key, s, t);
        if (s.queue.length > 0 && this.boost === 0) this._scheduleProbe(key, s, t);
        this._cleanup(key, s);
      }, paceMs);
      s.resumeTimer.unref?.();
      return { otherInFlight, limit: s.limit, effectiveLimit: this._effectiveLimit(s), paced: true, boostPaced: false, spikeGuarded: false, paceMs };
    }
    this._drain(key, s, now);
    this._cleanup(key, s);
    return { otherInFlight, limit: s.limit, effectiveLimit: this._effectiveLimit(s), paced: false, boostPaced: false, spikeGuarded: false, paceMs: 0 };
  }
  reset() {
    let cleared = 0;
    const now = this.now();
    for (const [key, s] of [...this.gates]) {
      if (s.limit < Infinity) cleared++;
      if (s.resumeTimer) { clearTimeout(s.resumeTimer); s.resumeTimer = null; }
      this._clearProbeTimer(s);
      this._clearBoostTimer(s);
      s.limit = Infinity; s.engagedAt = 0; s.probingUp = false; s.probeIntervalMs = this.baseProbeMs;
      s.consecZeroFails = 0; s.pauseUntil = 0; s.lastLimitAt = 0; s.successSince = 0;
      s.boostPauseUntil = 0; s.boostConsecFails = 0; s.lastBoostLimitAt = 0; s.spikeCount = 0; s.spikeAt = 0;
      s.sessionBusy.clear(); s.sessionRetryT0.clear();
      this._drain(key, s, now);
      this._cleanup(key, s);
    }
    return cleared;
  }
  snapshot(now = this.now()) {
    const out = [];
    for (const [key, s] of [...this.gates]) {
      this._maybeDisengage(key, s, now);
      if (s.limit < Infinity || s.queue.length > 0) {
        const sep = key.indexOf('|');
        out.push({
          key, provider: sep >= 0 ? key.slice(0, sep) : '', model: sep >= 0 ? key.slice(sep + 1) : key,
          limit: s.limit < Infinity ? s.limit : null,
          effectiveLimit: s.limit < Infinity ? this._effectiveLimit(s) : null,
          boost: this.boost,
          inFlight: s.inFlight, confirmed: s.confirmed, queued: s.queue.length,
          probeIntervalS: Math.round(s.probeIntervalMs / 1000), probingUp: s.probingUp,
          pausedMs: s.pauseUntil > now ? s.pauseUntil - now : 0,
          boostPausedMs: s.boostPauseUntil > now ? s.boostPauseUntil - now : 0,
          peakConfirmed: s.peakConfirmed, totalLimited: s.totalLimited, totalQueued: s.totalQueued,
          totalProbesUp: s.totalProbesUp, totalProbeOk: s.totalProbeOk,
          totalBoosted: s.totalBoosted, totalBoostLimited: s.totalBoostLimited, totalOverflow: s.totalOverflow,
        });
      }
      this._cleanup(key, s);
    }
    return out;
  }
}
export { sleep };
