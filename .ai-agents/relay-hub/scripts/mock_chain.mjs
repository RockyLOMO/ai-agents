// mock_chain.mjs — 模拟中转：POST /v1/messages 按"请求体 model × 请求携带的 key"返回；另含 403/429/SSE/并发 的回归端点
// 全局（对所有 key 生效）：
//   GET /__set?m4=down|up|other429        → minimax-m4（默认 down = 429 + 2056 Token Plan）
//   GET /__set?m3f=down|up                → MiniMax-M3.1-Flash（默认 up）
//   GET /__set?glm=down|up|other429       → glm-5.4（默认 up；down = 429 + [1308] 5 小时上限，带恢复时间）
//   GET /__set?kimi=down|up               → kimi-k3（默认 up）
//   GET /__set?glmreset=<YYYY-MM-DD HH:mm:ss>（URL 编码）
// 按 key：GET /__set?key=k1&mode=up|m4down|glmdown|invalid|banned|nomodel|limited|nom4cn|nom4en（没设置的 key 视为 up；nom4cn / nom4en = 只这个 key 对 minimax-m4 回 503，报文里带它的分组名）
//   m4down=minimax-m4 回 429+2056  glmdown=glm-5.4 回 429+[1308]  invalid=全部 401 Invalid token
//   banned=全部 403 用户已被封禁   banneden=全部 403 User has been banned（英文）   nomodel=glm-5.4 回 503 分组下无可用渠道   limited=全部 429 您已达到请求数限制
//   rate=全部 429 [1302] 您的账户已达到速率限制（这个 key 的账户级限流）
// GET /__set?noacc=<key>:<model>:<cn|en>            → 这个 key 请求这个模型时回 403「该令牌无权访问模型 X」/「This token has no access to model X」（令牌没开这个模型；别的模型照常；cn|en 换成 off = 取消）
// GET /__set?nogzip=1|0                      → 1 = 模拟"中转没解开 gzip"：收到 Content-Encoding: gzip 的请求体一律回 400 invalid JSON request body
// GET /__set?nochunked=1|early|0             → 1 = 模拟"中转不收分块上传"：读完请求体后对 Transfer-Encoding: chunked 的请求回 400 invalid JSON request body
//                                               early = 同样的 400，但请求体还没读完（收到第一块）就回
// GET /__set?drop=N                          → 下一个请求收到第 N 块请求体时把连接掐断（模拟上传途中对端复位）；只生效一次
// GET /__set?m4|glm|m3f|kimi=offcn|offen|offx → 这个模型对所有 key 回 503：offcn = 中文的「分组 X 下模型 … 无可用渠道」，offen = 英文的「No available channel for model … under group X」，offx = 别的 503
//                                               X 是这个 key 的中转分组名（见下），模拟「上游通道下线」
// GET /__set?rg=<key>:<group>               → 记下某个 key 的中转分组名（503 报文里用；不设就是 key 自己的名字）
// GET /__set?mlist=<key>:<a,b,c>            → 这个 key 的 /v1/models 只列出这几个模型，并且把它当成"令牌限定了模型范围"：代理来读分组的探测回 403（mlist=<key>: 取消）
// GET /__set?usage=<key>:<input>,<create>,<read>,<output>   → 这个 key 的应答里带这些 token 数（流式的在 message_start 和 message_delta 里、非流式的在 JSON 里；usage=<key>: 取消）
// GET /__set?ustart=zero|full               → 流式 message_start 里的 usage 是全 0（真实中转对 glm、MiniMax 就是这样，真实数字在最后的 message_delta 里）还是完整的（默认 full）
// GET /__set?usplit=1|0                     → 下一个流式应答的 message_delta 分两次发，正好从 usage 对象中间切开（测代理能把切开的两块拼起来）
// GET /__set?udelay=<ms>                    → 下一个流式应答在 content_block_delta 之后延迟 <ms> 毫秒再发 message_delta / 结束（测输出速率 tok/s，用一次清零）
// GET /__set?quota1=<model>                  → 这个模型接下来的第 1 个请求回 429 + 2056（测"流式发出去后被拒，换 key 用完整请求体重发"）
// GET /__state → { hits:[model…], keyHits:["model@key"…], keys:{…}, burstPeak, flakyHits,
//                 gz, plain, conns,              收到过几个 gzip 过的请求体、几个没压缩的、一共几条 TCP 连接（/__clear 会清零）
//                 dropped, abortedUp, rejectedEarly, open,   掐断过几次、请求体没收完连接就断了几次（多半是代理掐的）、提前回过几次 400、还没收完的请求数
//                 last:{ enc, wire, plain, model, hash, te, clen, firstMs, endMs, span, chunks } }
//                                                最近一个请求体：编码、线上的字节数、解开后的字节数、模型、解开后的 sha256、
//                                                上游看到的 Transfer-Encoding / Content-Length、第一块和最后一块各在请求开始后多久到、两者相差多久、几块
//   GET /__clear → 清空 hits / keyHits（以及 gz / plain / conns / dropped / abortedUp / rejectedEarly / quota1）
// /flaky /always403 /sse /burst → 回归端点
import http from 'node:http';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

// 代理带着 x-relay-proxy-probe 头来的请求（池子加载后读每个 key 的中转分组和模型清单）在这里直接回答，不进任何计数、不占 state.last：
// 别的测试套件按 hits / 连接数 / state.last 断言，探测混进去会出错。同一个连接上后来的正常请求照常计数。
const MODELS = ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.4', 'kimi-for-coding', 'Kimi-K2.6', 'kimi-k2.7', 'kimi-k3', 'minimax-m3', 'minimax-m3-highspeed', 'MiniMax-M3.1', 'MiniMax-M3.1-Flash'];
const keyOf = req => { const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '')); return m ? m[1].trim() : ''; };
const errJson = (res, status, code, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code, message, type: 'new_api_error' } })); };
const usageNow = (key, output) => { const t = state.usage[key] || [10, 0, 0, 5]; return { input_tokens: t[0], cache_creation_input_tokens: t[1], cache_read_input_tokens: t[2], output_tokens: output ? t[3] : 0 }; };

const state = { m4: 'down', m3f: 'up', glm: 'up', kimi: 'up', glmReset: '', keys: {}, hits: [], keyHits: [], keyHitMs: [], flakyHits: 0, always403Hits: 0, burstInFlight: 0, burstPeak: 0, nogzip: 0, gz: 0, plain: 0, conns: 0, last: null, nochunked: 0, drop: 0, dropped: 0, abortedUp: 0, rejectedEarly: 0, open: 0, quota1: {}, rg: {}, noacc: {}, mlist: {}, usage: {}, ustart: 'full', usplit: 0, udelay: 0 };
const canon = m => String(m || '').toLowerCase().replace(/\[[^\]]*\]$/, '');
const pad = n => String(n).padStart(2, '0');
const defaultReset = () => { const d = new Date(Date.now() + 2 * 3600e3 + 8 * 3600e3); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const err = (res, status, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: '', message, type: 'new_api_error' } })); };
const TOK = '已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056) (request id: mock2056)';
const RATE = '[1302] 您的账户已达到速率限制，请您控制请求频率 (request id: mock1302)';

const server = http.createServer((req, res) => {
  const url = req.url;
  if (url === '/__state') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(state)); }
  if (url === '/__clear') { state.hits = []; state.keyHits = []; state.keyHitMs = []; state.gz = 0; state.plain = 0; state.conns = 0; state.dropped = 0; state.abortedUp = 0; state.rejectedEarly = 0; state.drop = 0; state.quota1 = {}; res.writeHead(200); return res.end('ok'); }
  const sm = /^\/__set\?(m4|m3f|glm|kimi|nogzip|nochunked|drop)=(\w+)$/.exec(url);
  if (sm) { state[sm[1]] = sm[1] === 'drop' ? Number(sm[2]) : sm[2]; res.writeHead(200); return res.end('ok'); }
  const sg = /^\/__set\?rg=([\w-]+):([\w-]+)$/.exec(url);
  if (sg) { state.rg[sg[1]] = sg[2]; res.writeHead(200); return res.end('ok'); }
  const sq = /^\/__set\?quota1=([\w.-]+)$/.exec(url);
  if (sq) { state.quota1[sq[1]] = 1; res.writeHead(200); return res.end('ok'); }
  const sk = /^\/__set\?key=([\w-]+)&mode=(\w+)$/.exec(url);
  if (sk) { state.keys[sk[1]] = sk[2]; res.writeHead(200); return res.end('ok'); }
  const sn = /^\/__set\?noacc=([\w-]+):([\w.-]+):(cn|en|off)$/.exec(url);
  if (sn) { if (sn[3] === 'off') delete state.noacc[sn[1]]; else state.noacc[sn[1]] = { model: canon(sn[2]), lang: sn[3] }; res.writeHead(200); return res.end('ok'); }
  const ml = /^\/__set\?mlist=([\w-]+):([\w.,-]*)$/.exec(url);
  if (ml) { if (ml[2]) state.mlist[ml[1]] = ml[2].split(',').map(x => x.trim()).filter(Boolean); else delete state.mlist[ml[1]]; res.writeHead(200); return res.end('ok'); }
  const su = /^\/__set\?usage=([\w-]+):([\d,]*)$/.exec(url);
  if (su) { if (su[2]) state.usage[su[1]] = su[2].split(',').map(Number); else delete state.usage[su[1]]; res.writeHead(200); return res.end('ok'); }
  const su2 = /^\/__set\?(ustart|usplit|udelay)=(zero|full|\d+)$/.exec(url);
  if (su2) { state[su2[1]] = su2[1] === 'ustart' ? su2[2] : Number(su2[2]); res.writeHead(200); return res.end('ok'); }
  const sr = /^\/__set\?glmreset=(.+)$/.exec(url);
  if (sr) { state.glmReset = decodeURIComponent(sr[1]); res.writeHead(200); return res.end('ok'); }
  if (url === '/flaky') {
    state.flakyHits++;
    if (state.flakyHits <= 2) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again." } })); }
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, hit: state.flakyHits }));
  }
  if (url === '/always403') { state.always403Hits++; res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: "You've reached your concurrent request limit." } })); }
  if (url === '/sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0; const t = setInterval(() => { i++; res.write(`event: message\ndata: {"n":${i}}\n\n`); if (i >= 3) { clearInterval(t); res.end(); } }, 120);
    return;
  }
  if (url === '/burst') {
    state.burstInFlight++; state.burstPeak = Math.max(state.burstPeak, state.burstInFlight);
    setTimeout(() => { state.burstInFlight--; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); }, 400);
    return;
  }
  if (req.method === 'GET' && /^\/v1\/models(\?|$)/.test(url)) {   // 模型清单：默认 12 个；设了 mlist 的 key 只列它那几个
    const l = state.mlist[keyOf(req)] || MODELS;
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: l.map(id => ({ id, type: 'model', owned_by: 'mock' })) }));
  }
  const pk = !!req.headers['x-relay-proxy-probe'];      // 代理带着探测头来 POST（用一个不存在的模型名读中转分组）：不计数、不占 state.last（见文件头的说明）
  if (!pk && !req.socket.__counted) { req.socket.__counted = true; state.conns++; }   // 只数"代理发给上游的请求"用到的连接（测试脚本自己查 /__state 的连接不算）
  const chunks = [], t0 = Date.now(), te = String(req.headers['transfer-encoding'] || ''); let firstMs = -1, n = 0, closed = false;
  state.open++;
  const closedUp = () => { if (closed) return; closed = true; state.open--; if (!req.complete) state.abortedUp++; };   // 连接在请求体收完之前就断了（多半是代理那头掐的）
  req.on('close', closedUp); req.on('aborted', closedUp); req.socket.on('close', closedUp);   // 应答已经发完的请求，它自己的 close 不会再触发，只能靠 socket 的
  req.on('data', c => {
    if (firstMs < 0) firstMs = Date.now() - t0;
    chunks.push(c); n++;
    if (state.drop > 0 && n >= state.drop) { state.drop = 0; state.dropped++; closedUp(); res.destroy(); req.socket.destroy(); return; }   // 模拟"上传途中对端把连接掐了"
    if (String(state.nochunked) === 'early' && !req.__rej && /chunked/i.test(te)) {          // 模拟"中转不收分块上传，而且请求体还没读完就回 400"
      req.__rej = true; state.rejectedEarly++;
      err(res, 400, '无效的请求，invalid JSON request body (request id: mock-nochunked-early)');   // 之后的请求体照读照丢，连接等代理来掐
    }
  });
  req.on('end', () => {
    closedUp();
    if (req.__rej) return;                                     // 已经提前回过 400 了
    if (pk) {                                                  // 代理来读这个 key 的中转分组：503 的报文里带着分组名（rg 里记的，没记就是 key 自己的名字）；限定了模型范围的令牌是 403，读不到
      const key = keyOf(req), rg = state.rg[key] || key;
      return state.mlist[key] ? errJson(res, 403, '', `This token has no access to model no-such-model-probe (request id: mock403)`) : errJson(res, 503, 'model_not_found', `分组 ${rg} 下模型 no-such-model-probe 无可用渠道（distributor） (request id: mock503)`);
    }
    let raw = Buffer.concat(chunks); const enc = String(req.headers['content-encoding'] || '').toLowerCase(), wire = raw.length;   // 代理可能把请求体 gzip 了
    const endMs = Date.now() - t0;
    state.last = { enc, wire, te, clen: String(req.headers['content-length'] || ''), firstMs, endMs, span: firstMs < 0 ? 0 : endMs - firstMs, chunks: n };
    if (String(state.nochunked) === '1' && /chunked/i.test(te)) return err(res, 400, '无效的请求，invalid JSON request body (request id: mock-nochunked)');   // 模拟中转不收分块上传
    if (enc === 'gzip') {
      state.gz++;
      if (String(state.nogzip) === '1') return err(res, 400, '无效的请求，invalid JSON request body (request id: mock-nogzip)');   // 模拟中转没解开 gzip
      try { raw = zlib.gunzipSync(raw); } catch { return err(res, 400, 'invalid JSON request body (request id: mock-inflate)'); }
    } else state.plain++;
    let o = {}; try { o = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
    const model = canon(o.model);
    Object.assign(state.last, { plain: raw.length, model, hash: createHash('sha256').update(raw).digest('hex') });   // 解开之后的字节数、模型、sha256
    const km = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    const key = km ? km[1].trim() : '';
    const mode = state.keys[key] || 'up';
    state.hits.push(model);
    state.keyHits.push(`${model}@${key}`);
    if (state.quota1[model] > 0) { state.quota1[model]--; return err(res, 429, TOK); }        // 这个模型的第一次：报额度错误
    const slow = mode === 'slowm4down' && model === 'minimax-m4';     // 慢失败：模拟整条通道被限（十几秒后才回 429）
    const tHit = Date.now();
    const reply = () => state.keyHitMs.push(Date.now() - tHit);
    if (slow) { setTimeout(() => { reply(); if (!res.destroyed) err(res, 429, TOK); }, 9000); return; }   // 客户端中途断开后代理会掐断这条连接，此时不用再回
    reply();
    if (mode === 'invalid') return err(res, 401, 'Invalid token (request id: mock401)');
    if (mode === 'banned') return err(res, 403, '用户已被封禁 (request id: mock403)');
    if (mode === 'banneden') return err(res, 403, 'User has been banned (request id: mock403)');
    const na = state.noacc[key]; if (na && na.model === model) return err(res, 403, na.lang === 'cn' ? `该令牌无权访问模型 ${o.model}` : `This token has no access to model ${o.model}`);   // 令牌没开这个模型（只有英文的版本是 2026-12-11 在真实中转上见到的）
    if (mode === 'limited') return err(res, 429, '您已达到请求数限制：5分钟内最多请求3次 (request id: mock429)');
    if (mode === 'rate') return err(res, 429, '[1302] 您的账户已达到速率限制，请您控制请求频率 (request id: mock1302)');
    if (mode === 'nomodel' && model === 'glm-5.4') return err(res, 503, '分组 svip 下模型 glm-5.4 无可用渠道（distributor） (request id: mock503)');
    const off = { 'minimax-m4': state.m4, 'glm-5.4': state.glm, 'minimax-m3.1-flash': state.m3f, 'kimi-k3': state.kimi }[model], rg = state.rg[key] || key;   // 503：上游通道下线 / 这个分组没有这个模型
    if (model === 'minimax-m4' && /^nom4(cn|en)$/.test(mode)) return err(res, 503, mode === 'nom4cn' ? `分组 ${rg} 下模型 ${model} 无可用渠道（distributor） (request id: mock503)` : `No available channel for model ${model} under group ${rg} (distributor) (request id: mock503)`);   // 只这个 key（这个分组）没有 minimax-m4
    if (off === 'offcn') return err(res, 503, `分组 ${rg} 下模型 ${model} 无可用渠道（distributor） (request id: mock503)`);
    if (off === 'offen') return err(res, 503, `No available channel for model ${model} under group ${rg} (distributor) (request id: mock503)`);
    if (off === 'offx') return err(res, 503, `上游通道暂时不可用，请稍后重试 (request id: mock503x)`);
    if (mode === 'slowstream') {                    // 慢成功：立刻开始流式应答（200），5 秒后才结束（测"上游已经开始应答后客户端断开"）
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      const tm = setTimeout(() => { try { res.end(); } catch { /* ignore */ } }, 5000); res.on('close', () => clearTimeout(tm)); res.on('error', () => clearTimeout(tm)); return;
    }
    const m4Fail = model === 'minimax-m4' && (mode === 'm4down' || (state.m4 !== 'up' && mode !== 'm4up'));   // m4up = 全局都挂时唯独这个 key 能用 M4
    // K9c 按熔断到期先后断言回探顺序，避免本地多个 429 落在同一毫秒。
    if (m4Fail && state.m4 === 'other429' && mode !== 'm4up') return setTimeout(() => err(res, 429, RATE), 5);
    if (m4Fail) return err(res, 429, TOK);
    if (mode === 'glmdown' && model === 'glm-5.4') return err(res, 429, `[1308][已达到 5 小时使用上限，${state.glmReset || defaultReset()} 后可继续使用。如需超限额按量付费使用，可联系管理员开启超额按量付费。][mock1308]`);
    if (model === 'minimax-m3.1-flash' && state.m3f !== 'up') return err(res, 429, TOK);
    if (model === 'glm-5.4' && state.glm === 'err500') return err(res, 500, 'do request failed: Post "https://upstream/v1/messages": context deadline exceeded (Client.Timeout exceeded while awaiting headers) (request id: mock500)');
    if (model === 'glm-5.4' && state.glm !== 'up') return err(res, 429, state.glm === 'other429' ? RATE : `[1308][已达到 5 小时使用上限，${state.glmReset || defaultReset()} 后可继续使用。如需超限额按量付费使用，可联系管理员开启超额按量付费。][mock1308]`);
    if (model === 'kimi-k3' && state.kimi !== 'up') return err(res, 429, TOK);
    const sys0 = Array.isArray(o.system) ? (o.system[0] && o.system[0].text) : o.system;
    const echo = `hello from ${model}; tools=${(o.tools || []).length}; msgs=${(o.messages || []).length}; sys0=${sys0}; keys=${Object.keys(o).join(',')}`;
    const hasU = !!state.usage[key], uA = hasU ? usageNow(key, false) : { input_tokens: 10, output_tokens: 1 }, uB = hasU ? usageNow(key, true) : { output_tokens: 5 };   // 没设 usage 的 key 还是原来的样子：非流式不带 usage，流式只带一点假的
    if (o.stream === false) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, model, echo, ...(hasU ? { usage: uB } : {}) })); }
    const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    ev('message_start', { type: 'message_start', message: { id: 'msg_mock', model, usage: hasU && state.ustart === 'zero' ? { input_tokens: 0, output_tokens: 0 } : uA } });   // ustart=zero：像真实中转对 glm、MiniMax 那样，开头的 usage 全是 0，真实数字在最后的 message_delta 里
    ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: echo } });
    ev('content_block_stop', { type: 'content_block_stop', index: 0 });
    const delta = `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: uB })}\n\n`, stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    if (state.usplit > 0) {                         // 把 message_delta 从 usage 对象中间切开、隔 40 ms 分两次发（测代理能把切开的两块拼起来）
      state.usplit--;
      const cut = delta.indexOf('"output_tokens"');
      res.write(delta.slice(0, cut));
      setTimeout(() => { try { res.end(delta.slice(cut) + stop); } catch { /* ignore */ } }, 40);
      return;
    }
    if (state.udelay > 0) {                         // 在正文 delta 之后延迟一段再收尾（测代理统计的输出生成速率 tok/s）
      const ms = state.udelay; state.udelay = 0;
      setTimeout(() => { try { res.end(delta + stop); } catch { /* ignore */ } }, ms);
      return;
    }
    res.write(delta); res.write(stop);
    res.end();
  });
});
server.listen(Number(process.argv[2] || 4018), '127.0.0.1', () => console.log('mock chain upstream on', process.argv[2] || 4018));
