// newkey_probe.mjs — 入池前直连中转验证一把新 key（不经代理）。key 从文件读（文件里只有这一行），输出里只出现末 4 位。
// 用法: node newkey_probe.mjs <key 文件>
import fs from 'node:fs';
const key = fs.readFileSync(process.argv[2], 'utf8').trim(), tail = key.slice(-4);
const base = 'https://new-api.gaojihealth.cn';
const H = { authorization: 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
const red = s => String(s).split(key).join('<key>').replace(/request id: \w+/g, 'request id: …');
const short = (s, n = 150) => red(s).replace(/\s+/g, ' ').slice(0, n);
async function call(method, path, body, secs = 60) {
  const t0 = Date.now();
  try {
    const r = await fetch(base + path, { method, headers: H, body, signal: AbortSignal.timeout(secs * 1000) });
    return { status: r.status, text: await r.text(), ms: Date.now() - t0 };
  } catch (e) { return { status: 0, text: 'ERR ' + (e.cause?.code || e.message), ms: Date.now() - t0 }; }
}
console.log(`key #new(…${tail})`);
const m = await call('GET', '/v1/models');
let ids = [];
try { ids = JSON.parse(m.text).data.map(x => x.id); } catch { /* below */ }
console.log(`MODELS status=${m.status} n=${ids.length} ms=${m.ms}: ${ids.join(', ')}`);
if (m.status !== 200) console.log('  body: ' + short(m.text));
const NEED = ['minimax-m4', 'glm-5.4', 'glm-5.3-flash', 'MiniMax-M3.1-Flash', 'kimi-k3'];
console.log('  清单里有没有: ' + NEED.map(x => `${x}=${ids.some(i => i.toLowerCase() === x.toLowerCase()) ? '有' : '没有'}`).join('  '));
for (const model of NEED) {
  const r = await call('POST', '/v1/messages', JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with exactly: ok' }] }));
  console.log(`CALL ${model.padEnd(17)} status=${r.status} ms=${r.ms}  ${short(r.text, 170)}`);
}
const g = await call('POST', '/v1/messages', JSON.stringify({ model: 'no-such-model-probe', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }));
const gm = /分组\s*(\S+?)\s*下模型|under\s+group\s+(\S+)/.exec(g.text);
console.log(`GROUP status=${g.status} relayGroup=${gm ? (gm[1] || gm[2]) : '?'}  ${short(g.text, 170)}`);
