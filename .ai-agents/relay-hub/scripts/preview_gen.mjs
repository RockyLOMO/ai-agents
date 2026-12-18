// preview_gen.mjs — 给预览用的代理实例（时钟可拨）灌一份像工作日的样例流量，然后用来看页面排版。全是假 key、本地 mock 上游。
// 用法: node preview_gen.mjs <预览目录>
import fs from 'node:fs';
const dir = process.argv[2].replace(/\\/g, '/');
const base = 'http://127.0.0.1:8421', mock = 'http://127.0.0.1:4019';
const set = async q => (await fetch(`${mock}/__set?${q}`)).text();
const AUTH = 'Basic ' + Buffer.from('preview:preview-pass').toString('base64');   // 预览实例的管理口令（preview_setup.ps1 里是同一组假口令）
const setNow = ms => fs.writeFileSync(`${dir}/now.txt`, String(Math.round(ms)));
const KEYS = ['TOK4', 'alCx', 'BGS1', 'pF5a', '9J4D', 'xiX7', 'qIzH', '95GL', 'p4AJ'].map(t => `sk-preview-00000000-${t}`);
const setAll = mode => Promise.all(KEYS.map(k => set(`key=${k}&mode=${mode}`)));
let sent = 0;
const unit = 'The quick brown fox jumps over the lazy dog. 中文内容占一半，用来模拟真实的对话上下文。';
async function call(model, ms) {
  const ac = ms ? new AbortController() : null, t = ms ? setTimeout(() => ac.abort(), ms) : null;
  const pad = unit.repeat(Math.floor(Math.random() * 3500)).slice(0, Math.floor(Math.random() * 9 ** 6) % 320000);   // 请求体大小随机（0 ~ 300 KB 上下），页面上"大小 → gzip 后"两列才看得出效果
  try {
    const r = await fetch(`${base}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client-ok', 'x-api-key': 'client-ok' }, body: JSON.stringify({ model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi ' + pad }] }), signal: ac ? ac.signal : undefined });
    await r.arrayBuffer(); sent++; return r.status;
  } catch { return 0; } finally { if (t) clearTimeout(t); }
}
async function batch(list, width = 6) { for (let i = 0; i < list.length; i += width) await Promise.all(list.slice(i, i + width).map(x => call(x))); }

// 时间轴：以"今天 16:23"为现在，走势图是 144 个 10 分钟格（最后一格 16:20 进行中）
const now = new Date(); const hourMs = 3600e3, stepMs = 10 * 60e3;
const cur = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 16, 0, 0).getTime();
const perHour = [142, 96, 38, 14, 5, 2, 1, 0, 0, 0, 0, 1, 3, 9, 27, 71, 104, 138, 131, 46, 24, 96, 151, 37];   // 昨天 17 点 → 今天 16 点（最后一小时进行中）
const hours = []; for (let h = 17; h < 24; h++) hours.push(`y${h}`); for (let h = 0; h <= 16; h++) hours.push(`t${h}`);
await set('m4=up'); await set('glm=up'); await set('kimi=up'); await setAll('up');
for (let i = 0; i < hours.length; i++) {
  const n = perHour[i], hourStart = cur - (23 - i) * hourMs, last = i === hours.length - 1, steps = last ? 3 : 6;   // 最后一小时只到 16:20
  const plan = [];
  for (let k = 0; k < n; k++) { const r = Math.random(); plan.push(r < 0.14 ? 'glm-5.4' : r < 0.165 ? 'MiniMax-M3.1-Flash' : 'minimax-m4'); }
  // 把这一小时的量摊到各个 10 分钟格：每格一个随机的权重（上班后渐渐忙、午后回落的形状）
  const shape = [0.55, 0.8, 1.05, 1.25, 1.2, 1.15].slice(0, steps), w = shape.map(s => s * (0.75 + 0.5 * Math.random())), sum = w.reduce((a, b) => a + b, 0);
  let done = 0;
  for (let s = 0; s < steps; s++) {
    const end = s === steps - 1 ? n : Math.min(n, done + Math.round(n * w[s] / sum)), part = plan.slice(done, end); done = end;
    setNow(hourStart + s * stepMs + 3 * 60e3);
    // 某几个整点里有一段 M4 被限（额度错误 → 兜底到 glm）；个别整点有一格整条链都不通
    const m4DownFrom = [2, 17, 19, 22].includes(i) ? 3 : -1;
    if (s === m4DownFrom) await set('m4=down');
    if ([11, 21].includes(i) && s === 2) { await set('m4=down'); await set('glm=down'); await batch([['minimax-m4'], ['minimax-m4'], ['glm-5.4'], ['minimax-m4']]); await set('m4=up'); await set('glm=up'); }
    await batch(part);
    if (s === steps - 1 && m4DownFrom > 0) await set('m4=up');
  }
  const u = await (await fetch(`${base}/__relay_proxy_recent?json=1`, { headers: { authorization: AUTH } })).json();
  console.log(`${hours[i]}  n=${n}  累计 ${u.usage.total} 次，没成功 ${u.usage.failed}`);
}
// 最后 20 多条：正常 / 兜底 / 错误 / 中断 都有，收尾时留几个 key 处于"暂不用于 minimax-m4"
setNow(cur + 23 * 60e3);
await batch([['minimax-m4'], ['minimax-m4'], ['glm-5.4'], ['minimax-m4'], ['minimax-m4'], ['kimi-k3']]);
await set('m4=down'); await batch([['minimax-m4'], ['minimax-m4'], ['minimax-m4']]);
await set('glm=down'); await set('kimi=down'); await batch([['minimax-m4'], ['minimax-m4']]); await set('glm=up'); await set('kimi=up');
await batch([['minimax-m4'], ['minimax-m4']]);
await setAll('slowstream'); await call('minimax-m4', 400); await setAll('up');
await set('m4=up'); await batch([['minimax-m4'], ['minimax-m4'], ['glm-5.4'], ['minimax-m4'], ['minimax-m4'], ['minimax-m4'], ['MiniMax-M3.1-Flash'], ['minimax-m4']]);
await set('m4=down'); await batch([['minimax-m4'], ['minimax-m4']]);
const u = await (await fetch(`${base}/__relay_proxy_recent?json=1`, { headers: { authorization: AUTH } })).json();
console.log(`完成：共发 ${sent} 个请求；24h 用量 ${u.usage.total} 次 ≈ $${u.usage.cost.toFixed(2)}，没成功 ${u.usage.failed}；格数 ${u.usage.buckets.length}，单组峰值 ${Math.max(...u.usage.series.map(s => s.peak))}；最近 ${u.recent.length} 条`);
