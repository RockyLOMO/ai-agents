#!/usr/bin/env node
// key-probe.mjs — 同步探测（主动，有小成本）：每一轮用每个 key 同时发一个最小请求，看同一时刻哪些 key 能用、哪些不能用，
// 以及有没有哪个 key 的表现跟别的明显不一样（= 可能不是同一个上游）。
// 直连中转本体，不经代理（经代理会被兜底掩盖 key 自己的状态）。输出只用"序号(末 4 位)"。
// 成本：每轮每个 key 一个最小请求（十几个 token）。默认 5 轮。
//
// 用法：
//   node key-probe.mjs [选项]
//     --keys <文件>      key 文件，默认 D:/home/.envKeys/relay-retry/keys.json；
//                        也可以给一个数组文件 [{key, group, label}]，用来临时带上别的 key
//     --model <模型>     默认 minimax-m4
//     --base <地址>      中转本体，默认 https://new-api.gaojihealth.cn
//     --rounds <轮数>    默认 5
//     --interval <秒>    每轮间隔，默认 20
//     --sequential       一个发完隔 0.4 秒再发下一个（默认同一时刻一起发）
//     --out <文件>       把每轮的原始结果存成 JSON（里面没有 key）
//     --from-json <文件> 不发请求，把以前 --out 存下的结果重新打印一遍
//
// 怎么读结果：
//   - 两个 key 每轮状态"一致率"接近随机（成功率一半时约 50%）= 它俩的状态对不上，被拒是按请求随机发生的。
//   - 某个 key 一直被拒而别的 key 有人成功（或反过来）= 它跟别的不像同一个上游。
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = { keys: 'D:/home/.envKeys/relay-retry/keys.json', model: 'minimax-m4', base: 'https://new-api.gaojihealth.cn', rounds: 5, interval: 20, sequential: false, out: '' };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--help' || a === '-h') { console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n')); process.exit(0); }
  else if (a === '--sequential') opt.sequential = true;
  else if (a in { '--keys': 1, '--model': 1, '--base': 1, '--rounds': 1, '--interval': 1, '--out': 1, '--from-json': 1 }) opt[a.slice(2).replace('-json', 'Json')] = args[++i];
  else { console.error('不认识的参数：' + a + '（--help 看用法）'); process.exit(2); }
}
const rounds = Math.max(1, Number(opt.rounds) || 5), interval = Math.max(1, Number(opt.interval) || 20);
let saved = null;
if (opt.fromJson) { try { saved = JSON.parse(fs.readFileSync(opt.fromJson, 'utf8')); } catch (e) { console.error('读不了 ' + opt.fromJson + '：' + e.message); process.exit(2); } }
const raw = saved ? { keys: [...new Set(saved.rounds.flatMap(r => r.r.map(x => x.idx)))].sort((a, b) => a - b).map(idx => ({ label: idx, key: 'replay' })) } : JSON.parse(fs.readFileSync(opt.keys, 'utf8'));
const arr = Array.isArray(raw) ? raw : raw.keys;
if (!Array.isArray(arr) || !arr.length) { console.error('key 文件里没有 keys'); process.exit(2); }
const keys = arr.map((k, i) => ({ idx: (k && k.label) || i + 1, key: typeof k === 'string' ? k : k.key, group: (k && k.group) || '' })).filter(k => k.key);
const U = new URL(opt.base);
const agent = new (U.protocol === 'https:' ? https : http).Agent({ keepAlive: true, maxSockets: 32 });
const bj = ms => new Date(ms + 8 * 3600e3).toISOString().slice(11, 19);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function probe(key) {
  const body = JSON.stringify({ model: opt.model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with exactly: ok' }] });
  return new Promise(resolve => {
    const mod = U.protocol === 'https:' ? https : http;
    const t0 = Date.now();
    const req = mod.request({
      hostname: U.hostname, port: U.port || 443, method: 'POST', path: '/v1/messages', agent,
      headers: { authorization: 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let msg = '';
        try { const j = JSON.parse(text); msg = res.statusCode === 200 ? '200 ' + j.model : String((j.error && j.error.message) || text); } catch { msg = text; }
        msg = msg.replace(/\s+/g, ' ').replace(/ \(request id: [^)]*\)/, '').slice(0, 70);
        const code = (/\((\d{4})\)/.exec(msg) || [])[1] || (/concurrent/i.test(msg) ? 'conc' : res.statusCode === 200 ? '' : 'other');
        resolve({ status: res.statusCode, code, ms: Date.now() - t0, msg });
      });
    });
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.on('error', e => resolve({ status: 0, code: 'ERR', ms: Date.now() - t0, msg: 'ERR ' + (e.code || e.message) }));
    req.end(body);
  });
}

const out = { model: opt.model, base: opt.base, interval, sequential: opt.sequential, started: new Date().toISOString(), rounds: [] };
const cell = x => (x.status === 200 ? '✓' : x.code !== 'other' && x.code !== 'ERR' ? '✗' : '~') + String(Math.min(99, Math.round(x.ms / 1000))).padStart(2);
const HEAD = '  时间     ' + keys.map(k => ('#' + k.idx).padEnd(4)).join('') + '   （✓=200  ✗=额度错误  ~=其它  数字=耗时秒）';
if (saved) {                                     // 重放以前存下的结果，不发请求
  out.rounds = saved.rounds; out.model = saved.model || opt.model;
  console.log(`重放 ${opt.fromJson}：${out.rounds.length} 轮，每轮 ${keys.length} 个 key（${saved.sequential ? '顺序发' : '同一时刻一起发'}）`);
  console.log(HEAD);
  out.rounds.forEach(row => console.log(`  ${bj(row.t)}  ` + row.r.map(cell).join(' ')));
} else {
console.log(`同步探测 ${opt.model}：${rounds} 轮，每轮 ${keys.length} 个 key（${opt.sequential ? '一个发完隔 0.4 秒再发下一个' : '同一时刻一起发'}），间隔 ${interval}s；开始 ${bj(Date.now())}`);
console.log(HEAD);
for (let r = 0; r < rounds; r++) {
  const at = Date.now();
  let res;
  if (opt.sequential) { res = []; for (const k of keys) { res.push(await probe(k.key)); await sleep(400); } }
  else res = await Promise.all(keys.map(k => probe(k.key)));
  out.rounds.push({ t: at, r: res.map((x, i) => ({ idx: keys[i].idx, group: keys[i].group, ...x })) });
  console.log(`  ${bj(at)}  ` + res.map(x => (x.status === 200 ? '✓' : x.code !== 'other' && x.code !== 'ERR' ? '✗' : '~') + String(Math.min(99, Math.round(x.ms / 1000))).padStart(2)).join(' ') + '   ' + res.filter(x => x.status !== 200).map(x => x.code).join(','));
  if (r < rounds - 1) await sleep(Math.max(0, at + interval * 1000 - Date.now()));
}
}
out.finished = new Date().toISOString();
if (opt.out) { fs.writeFileSync(opt.out, JSON.stringify(out, null, 1)); console.log('原始结果已存：' + opt.out); }

// ---- 汇总 ----
const R = out.rounds, n = keys.length;
const st = (row, i) => { const x = row.r[i]; return x.status === 200 ? 1 : (x.code !== 'other' && x.code !== 'ERR') ? 0 : -1; };
const okN = keys.map((k, i) => R.filter(row => st(row, i) === 1).length);
console.log(`\n【每个 key】${R.length} 轮里成功的次数`);
keys.forEach((k, i) => { const fl = R.filter(row => st(row, i) === 0).length; console.log(`  #${String(k.idx).padEnd(4)}  ${String(okN[i]).padStart(2)}/${R.length} 成功   被拒 ${String(fl).padStart(2)}`); });

console.log('\n【两个 key 每轮状态一致的比例】（成功率接近一半时，随机对上的概率也接近一半）');
const agree = [];
for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
  let same = 0, mix = 0;
  for (const row of R) { const a = st(row, i), b = st(row, j); if (a < 0 || b < 0) continue; a === b ? same++ : mix++; }
  const tot = same + mix;
  agree.push({ i, j, pct: tot ? 100 * same / tot : 0, mix, tot });
  console.log(`  #${keys[i].idx} / #${keys[j].idx}    一致 ${tot ? (100 * same / tot).toFixed(0).padStart(3) : '  -'}%   不一致 ${String(mix).padStart(2)}`);
}

// ---- 结论 ----
console.log('\n【结论】');
const odd = [], maybe = [];
keys.forEach((k, i) => {
  const mine = okN[i];
  const other = okN.filter((_, x) => x !== i).reduce((a, b) => a + b, 0), otherN = (n - 1) * R.length;
  const po = otherN ? other / otherN : 0;                       // 其它 key 的成功率
  if (mine > 0 && mine < R.length) return;                      // 时成时败的 key 不算异常
  const p = mine === 0 ? Math.pow(1 - po, R.length) : Math.pow(po, R.length);   // 如果它跟别的 key 一样，出现"全败 / 全成"的概率
  const text = `#${k.idx} ${mine === 0 ? '一直被拒' : '一直成功'}（${mine}/${R.length}），别的 key 有 ${(po * 100).toFixed(0)}% 能成功`;
  if (p < 0.01) odd.push(text); else if (p < 0.10) maybe.push(text);
});
if (odd.length) { console.log('  · 表现跟别的明显不一样的：'); odd.forEach(s => console.log('    - ' + s + '。它跟别的不像同一个上游（额度自己管自己）。')); }
if (maybe.length) { console.log('  · 疑似跟别的不同的（轮数少，还不确凿）：'); maybe.forEach(s => console.log('    - ' + s)); }
const allOk = okN.every(v => v === R.length), noneOk = okN.every(v => v === 0);
if (allOk) console.log('  · 所有 key 每次都成功：这段时间这个模型没问题，看不出谁跟谁同上游。');
else if (noneOk) console.log('  · 所有 key 每次都被拒：一起挂，换哪个 key 都没用。');
else if (!odd.length && !maybe.length && R.length >= 5) console.log('  · 每个 key 都是时成时败，彼此对不上：被拒是按请求随机发生的，跟用哪个 key 无关，分不出谁跟谁是不同的上游。');
else if (!odd.length && !maybe.length) console.log(`  · 只跑了 ${R.length} 轮，样本太少，先不下结论；要判断就把 --rounds 加到 16 以上。`);
const hi = agree.filter(a => a.tot >= Math.max(5, R.length - 1) && a.pct >= 95);
if (hi.length && !allOk && !noneOk) console.log('  · 几乎每轮都同成同败的组合（可能走同一个上游）：' + hi.map(a => `#${keys[a.i].idx}/#${keys[a.j].idx}`).join('、'));
console.log(`  · 轮数少时偶然性大，拿不准就把 --rounds 加到 20 以上再看。最小请求能通不代表大请求也能通。`);
