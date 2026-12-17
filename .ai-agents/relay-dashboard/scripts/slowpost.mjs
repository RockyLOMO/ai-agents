// slowpost.mjs — 测试用客户端：把一个 /v1/messages 请求分两段发给代理（中间停一会儿），或者发完第一段就断开，或者自己用分块编码发。
// 用法: node slowpost.mjs <端口> <请求体总字节数> <第一段字节数> <停顿毫秒|abort> [chunked] [凭证] [路径] [sse]
// 输出一行 JSON: { status, ttfb, total, sent, headers, body }
import net from 'node:net';
import { performance } from 'node:perf_hooks';

const [portS, totalS, firstS, mode, enc = '', auth = 'client-ok', path = '/v1/messages?beta=true', sse = ''] = process.argv.slice(2);
const port = Number(portS), total = Number(totalS), first = Number(firstS), abort = mode === 'abort', pause = abort ? 150 : Number(mode);
const unit = 'The quick brown fox jumps over the lazy dog. 中文内容占一半，用来模拟真实的对话上下文。';
let s = ''; while (Buffer.byteLength(s) < total) s += unit;
const headB = Buffer.from(`{"model":"glm-5.4","max_tokens":16,"stream":${sse === 'sse'},"messages":[{"role":"user","content":"`), tailB = Buffer.from('"}]}');
const body = Buffer.concat([headB, Buffer.from(s).subarray(0, total - headB.length - tailB.length), tailB]);
const lines = [`POST ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', `Authorization: Bearer ${auth}`, `x-api-key: ${auth}`, 'content-type: application/json', 'accept: */*'];
if (enc === 'chunked') lines.push('transfer-encoding: chunked'); else lines.push(`content-length: ${body.length}`);
const wrap = buf => (enc === 'chunked' ? Buffer.from(`${buf.length.toString(16)}\r\n${buf.toString('latin1')}\r\n`, 'latin1') : buf);   // 用 latin1 逐字节原样发
const t0 = performance.now();
const out = o => { console.log(JSON.stringify({ ttfb: Math.round(o.ttfb || 0), total: Math.round(performance.now() - t0), ...o })); process.exit(0); };
const sock = net.connect(port, '127.0.0.1', () => {
  sock.write(lines.join('\r\n') + '\r\n\r\n');
  sock.write(wrap(body.subarray(0, first)));                         // 第一段（开头：带 model）
  if (abort) { setTimeout(() => { sock.destroy(); out({ status: 0, aborted: true, sent: first }); }, pause); return; }
  setTimeout(() => { sock.write(wrap(body.subarray(first))); if (enc === 'chunked') sock.write('0\r\n\r\n'); }, pause);   // 停一会儿再发剩下的
});
let got = [], firstAt = 0;
sock.on('data', c => { if (!firstAt) firstAt = performance.now() - t0; got.push(c); });
const dechunk = buf => {                 // 应答可能是分块的：按块长拼回正文
  let o = Buffer.alloc(0);
  for (let i = 0; i < buf.length;) { const j = buf.indexOf('\r\n', i); if (j < 0) break; const n = parseInt(buf.subarray(i, j).toString('latin1'), 16); if (!(n > 0)) break; o = Buffer.concat([o, buf.subarray(j + 2, j + 2 + n)]); i = j + 2 + n + 2; }
  return o.toString('utf8');
};
sock.on('end', () => {
  const text = Buffer.concat(got).toString('utf8'), cut = Buffer.concat(got).indexOf('\r\n\r\n') + 4, raw = Buffer.concat(got).subarray(cut), te = /^transfer-encoding:\s*chunked/im.test(text);
  out({ status: Number((/^HTTP\/1\.[01] (\d{3})/.exec(text) || [])[1] || 0), sent: body.length, headers: text.split('\r\n\r\n')[0].split('\r\n').filter(l => /x-relay-proxy|content-type|transfer-encoding/i.test(l)), body: (te ? dechunk(raw) : raw.toString('utf8')).slice(0, 2000) });
});
sock.on('error', e => out({ status: -1, error: e.code }));
setTimeout(() => out({ status: -2, error: 'timeout' }), 30000);
