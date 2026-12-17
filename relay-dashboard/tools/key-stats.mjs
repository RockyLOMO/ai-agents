#!/usr/bin/env node
// key-stats.mjs — relay-retry-proxy 的 key 统计（被动，零成本）：只读代理日志，不发任何请求。
// 回答两个问题：① 某个模型在同一时刻，哪些 key 能用、哪些不能用；② 哪些 key 像是走同一个上游。
// 日志里本来就只有"序号(末 4 位)"，本脚本的输出也一样，不读 keys.json。
//
// 用法：
//   node key-stats.mjs [选项] [日志路径]
//     --model <模型>     看哪个模型，默认 minimax-m4
//     --since <起点>     默认 6h；可写 90m / 6h / 2d，或北京时间 2026-12-09T11:00:00
//     --bucket <分钟>    时间线每格多少分钟，默认 5
//     --rows             另外打印逐格的"每个 key 成败"表
//     --pairs            另外打印"同一个请求里 A 被拒 → 换 B 成功"的明细
//   日志路径省略时：本机有 AnZhi-PC 上那份日志就直接读（含轮转出来的 .old），
//   否则从标准输入读，例如  ssh AnZhi-PC "type <日志>" | node key-stats.mjs
//
// 怎么读结果：
//   - "同一请求 A✗→B✓" = 同一个请求体几秒内换个 key 就成功了，说明那一瞬间两个 key 的状态不一样。
//   - 如果任意两个 key 之间都出现过这种事，说明被拒是按请求随机发生的，跟用哪个 key 无关。
//   - "全挂 / 全好 / 抖动" 按整个池子算：全挂 = 这段时间每个 key 的每次尝试都被拒。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = { model: 'minimax-m4', since: '6h', bucket: 5, rows: false, pairs: false };
let file = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--model') opt.model = args[++i];
  else if (a === '--since') opt.since = args[++i];
  else if (a === '--bucket') opt.bucket = Math.max(1, Number(args[++i]) || 5);
  else if (a === '--rows') opt.rows = true;
  else if (a === '--pairs') opt.pairs = true;
  else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n')); process.exit(0); }
  else file = a;
}
const MODEL = String(opt.model).toLowerCase();
const BJ = 8 * 3600e3;
const bj = ms => new Date(ms + BJ).toISOString().slice(5, 19).replace('T', ' ');
const hm = ms => new Date(ms + BJ).toISOString().slice(11, 19);
function sinceAgo(s) {
  const m = /^(\d+)([smhd])$/.exec(s);
  if (m) return Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]];
  if (/^\d{4}-\d\d-\d\d([ T]\d\d:\d\d(:\d\d)?)?$/.test(s)) s = s.replace(' ', 'T') + '+08:00';   // 没带时区就按北京时间
  const t = Date.parse(s);
  if (!Number.isFinite(t)) { console.error('--since 看不懂："' + s + '"，可以写 6h、90m 或 2026-12-09T11:00:00'); process.exit(2); }
  return Date.now() - t;
}
const since = Date.now() - sinceAgo(opt.since);

// ---- 读日志 ----
let text = '';
if (file) {
  text = fs.readFileSync(file, 'utf8');
} else {
  const local = ['C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/relay-proxy.log', path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay-proxy.log')];
  const hit = local.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  if (hit) {
    const old = hit + '.old';
    text = (fs.existsSync(old) ? fs.readFileSync(old, 'utf8') + '\n' : '') + fs.readFileSync(hit, 'utf8');
    file = hit + (fs.existsSync(old) ? ' (+.old)' : '');
  } else text = fs.readFileSync(0, 'utf8');          // 标准输入
}

// ---- 解析成事件 ----
const KL = '#(\\d+)\\(…\\w+\\)';
const ev = [];
for (const l of text.split(/\r?\n/)) {
  if (l.length < 30 || !/^20\d\d-/.test(l)) continue;
  const t = Date.parse(l.slice(0, 24)), m = l.slice(25);
  if (t < since) continue;
  let x;
  if ((x = new RegExp(`^key 轮换 ${KL} → ${KL}：(\\S+) 报额度错误`).exec(m))) { if (x[3].toLowerCase() === MODEL) ev.push({ type: 'ROT', t, from: +x[1], to: +x[2] }); }
  else if ((x = new RegExp(`^fallback (\\S+) 报额度错误（key ${KL}`).exec(m))) { if (x[1].toLowerCase() === MODEL) ev.push({ type: 'FB', t, k: +x[2] }); }
  else if ((x = new RegExp(`^回探 (\\S+)：用 key ${KL}试一次`).exec(m))) { if (x[1].toLowerCase() === MODEL) ev.push({ type: 'PROBE', t, k: +x[2] }); }
  else if ((x = new RegExp(`^key 切换 ${KL}：上游 (\\d+)`).exec(m))) ev.push({ type: 'KEYCUT', t, k: +x[1] });
  else if ((x = /^(\d{3}) (\S+) (\S+) (\d+)ms \[模型 ([^\]]+)\](?: \[key #(\d+)\(…\w+\)\])?/.exec(m))) {
    const [src, via] = x[5].split('→');
    if (src.toLowerCase() === MODEL && !via && x[6]) ev.push({ type: 'RESP', t, st: +x[1], ms: +x[4], k: +x[6], start: t - +x[4] });
  }
}
ev.sort((a, b) => a.t - b.t || (a.type === 'PROBE' ? -1 : b.type === 'PROBE' ? 1 : 0));
const okEv = ev.filter(e => e.type === 'RESP' && e.st === 200);
const failEv = ev.filter(e => e.type === 'ROT').map(e => ({ t: e.t, k: e.from })).concat(ev.filter(e => e.type === 'FB').map(e => ({ t: e.t, k: e.k })));
const keys = [...new Set(okEv.map(e => e.k).concat(failEv.map(e => e.k)))].sort((a, b) => a - b);
console.log(`模型 ${MODEL}，${bj(since)} 起（北京时间）${file ? '，日志 ' + file : '，日志来自标准输入'}`);
console.log(`成功 ${okEv.length} 次，额度错误 ${failEv.length} 次${ev.some(e => e.type === 'RESP' && e.st !== 200) ? '，另有 ' + ev.filter(e => e.type === 'RESP' && e.st !== 200).map(e => e.st).join('/') + ' 状态 ' + ev.filter(e => e.type === 'RESP' && e.st !== 200).length + ' 次' : ''}`);
if (!keys.length) { console.log('这段时间没有这个模型的记录。'); process.exit(0); }

// ---- 1. 每个 key ----
console.log('\n【每个 key】');
for (const k of keys) {
  const ok = okEv.filter(e => e.k === k), fl = failEv.filter(e => e.k === k);
  console.log(`  #${k}  成功 ${String(ok.length).padStart(4)}  被拒 ${String(fl.length).padStart(4)}  最近一次成功 ${ok.length ? hm(ok.at(-1).t) : '   -  '}  最近一次被拒 ${fl.length ? hm(fl.at(-1).t) : '   -  '}`);
}
console.log('  （注意：key 被拒后代理会 5 分钟不用它请求这个模型，所以"被拒"的次数天然偏少；成功率不能直接比。）');

// ---- 2. 整个池子的阶段 ----
const SIZE = opt.bucket * 60000;
const buckets = new Map();
for (const e of okEv) { const b = Math.floor(e.t / SIZE) * SIZE; const s = buckets.get(b) || { ok: 0, fail: 0, per: new Map(), keys: new Set() }; s.ok++; s.keys.add(e.k); const p = s.per.get(e.k) || { o: 0, f: 0 }; p.o++; s.per.set(e.k, p); buckets.set(b, s); }
for (const e of failEv) { const b = Math.floor(e.t / SIZE) * SIZE; const s = buckets.get(b) || { ok: 0, fail: 0, per: new Map(), keys: new Set() }; s.fail++; s.keys.add(e.k); const p = s.per.get(e.k) || { o: 0, f: 0 }; p.f++; s.per.set(e.k, p); buckets.set(b, s); }
const label = s => s.ok === 0 && s.fail >= 3 ? '全挂' : s.fail === 0 && s.ok >= 3 ? '全好' : s.ok && s.fail ? '抖动' : '';
const runs = [];
for (const [b, s] of [...buckets].sort((a, b) => a[0] - b[0])) {
  const lb = label(s);
  const last = runs.at(-1);
  if (lb && last && last.label === lb && b - last.end === SIZE) { last.end = b; last.ok += s.ok; last.fail += s.fail; s.keys.forEach(k => last.keys.add(k)); }
  else if (lb) runs.push({ label: lb, start: b, end: b, ok: s.ok, fail: s.fail, keys: new Set(s.keys) });
}
console.log(`\n【整个池子的阶段】（每格 ${opt.bucket} 分钟；全挂 = 每次尝试都被拒，全好 = 没有被拒，抖动 = 两者都有）`);
const obsAll = okEv.map(e => ({ t: e.t, k: e.k })).concat(failEv);
for (const r of runs) r.pool = new Set(obsAll.filter(e => e.t >= r.start - 30 * 60000 && e.t <= r.end + SIZE + 30 * 60000).map(e => e.k)).size;   // 那段时间池里有几个 key 在被用到
for (const r of runs) {
  const mins = (r.end - r.start) / 60000 + opt.bucket;
  if (mins < opt.bucket * 2 && r.label === '抖动') continue;                // 太短的抖动不逐条列
  console.log(`  ${hm(r.start)}–${hm(r.end + SIZE)}  ${r.label}  ${String(mins).padStart(4)} 分钟   成功 ${String(r.ok).padStart(4)}  被拒 ${String(r.fail).padStart(4)}  涉及 ${r.keys.size} 个 key`);
}
if (opt.rows) {
  console.log(`\n【逐格明细】（O=只有成功 X=只有被拒 %=都有 .=没观测）`);
  console.log('  时间        ' + keys.map(k => String(k).padEnd(3)).join(''));
  for (const [b, s] of [...buckets].sort((a, b) => a[0] - b[0])) console.log(`  ${hm(b)}   ` + keys.map(k => { const p = s.per.get(k); return !p ? '.' : p.o && p.f ? '%' : p.o ? 'O' : 'X'; }).join('  '));
}

// ---- 3. 同一个请求里的先后尝试（A 被拒 → 换 B）----
const chains = []; let open = [];
const take = k => open.filter(c => c.pending === k).sort((a, b) => b.tlast - a.tlast)[0];
for (const e of ev) {
  if (e.type === 'PROBE') open.push({ seq: [{ k: e.k, r: '?', t: e.t }], t0: e.t, tlast: e.t, pending: e.k });
  else if (e.type === 'ROT') {
    const c = take(e.from);
    if (c) { c.seq.at(-1).r = 'F'; c.tlast = e.t; c.pending = e.to; c.seq.push({ k: e.to, r: '?', t: e.t }); }
    else open.push({ seq: [{ k: e.from, r: 'F', t: e.t }, { k: e.to, r: '?', t: e.t }], t0: e.t, tlast: e.t, pending: e.to });
  } else if (e.type === 'FB') {
    const c = take(e.k);
    if (c) { c.seq.at(-1).r = 'F'; c.tlast = e.t; c.closed = true; chains.push(c); }
    else chains.push({ seq: [{ k: e.k, r: 'F', t: e.t }], t0: e.t, tlast: e.t, closed: true });
  } else if (e.type === 'RESP') {
    const c = open.filter(c => c.pending === e.k && c.t0 >= e.start - 1500 && c.tlast <= e.t).sort((a, b) => b.t0 - a.t0)[0];
    if (c) { c.seq.at(-1).r = e.st === 200 ? 'O' : 'X'; c.tlast = e.t; c.closed = true; chains.push(c); }
  } else if (e.type === 'KEYCUT') { const c = take(e.k); if (c) { c.seq.at(-1).r = 'X'; c.tlast = e.t; c.closed = true; chains.push(c); } }
  open = open.filter(c => !c.closed && e.t - c.tlast < 600000);
}
const mixed = chains.filter(c => c.seq.some(s => s.r === 'F') && c.seq.at(-1).r === 'O');
const allfail = chains.filter(c => c.seq.length > 1 && c.seq.every(s => s.r === 'F'));
const mixedN = new Map(), coFail = new Map();
for (const c of mixed) { const ok = c.seq.at(-1).k; for (const s of c.seq.slice(0, -1)) if (s.r === 'F') { const id = s.k < ok ? `${s.k}-${ok}` : `${ok}-${s.k}`; mixedN.set(id, (mixedN.get(id) || 0) + 1); } }
for (const c of allfail) { const s = [...new Set(c.seq.filter(s => s.r === 'F').map(s => s.k))].sort((a, b) => a - b); for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) coFail.set(`${s[i]}-${s[j]}`, (coFail.get(`${s[i]}-${s[j]}`) || 0) + 1); }
console.log(`\n【同一个请求里的先后尝试】中途被拒 ${chains.filter(c => c.seq.some(s => s.r === 'F')).length} 个请求：换 key 后成功 ${mixed.length} 个，换到最后都被拒 ${allfail.length} 个`);
console.log('  同一请求"A✗→B✓"（两 key 那一瞬状态不同）的次数，行和列是 key：');
console.log('         ' + keys.map(k => String(k).padStart(5)).join(''));
for (const a of keys) console.log(`    #${String(a).padEnd(3)} ` + keys.map(b => a === b ? '    ·' : String(mixedN.get(a < b ? `${a}-${b}` : `${b}-${a}`) || 0).padStart(5)).join(''));
console.log('  同一请求里"A✗ 且 B✗"（一起被拒）的次数：');
console.log('         ' + keys.map(k => String(k).padStart(5)).join(''));
for (const a of keys) console.log(`    #${String(a).padEnd(3)} ` + keys.map(b => a === b ? '    ·' : String(coFail.get(a < b ? `${a}-${b}` : `${b}-${a}`) || 0).padStart(5)).join(''));
if (opt.pairs) { console.log('\n  "A✗→B✓" 明细（最近 40 条）：'); for (const c of mixed.slice(-40)) console.log(`    ${bj(c.t0)}  ` + c.seq.map(s => `#${s.k}${s.r === 'F' ? '✗' : s.r === 'O' ? '✓' : s.r}`).join(' → ')); }
// 一分钟内：A 有一次被拒，同时 B 有一次请求（按发起时刻算）成功 —— 不一定是同一个请求，但落在同一分钟里
const nearN = new Map();
const oksSorted = okEv.map(e => ({ t: e.start, k: e.k })).sort((a, b) => a.t - b.t);
for (const f of [...failEv].sort((a, b) => a.t - b.t)) for (const o of oksSorted) {
  const d = o.t - f.t; if (d > 60000) break;
  if (d < -60000 || o.k === f.k) continue;
  const id = f.k < o.k ? `${f.k}-${o.k}` : `${o.k}-${f.k}`;
  nearN.set(id, (nearN.get(id) || 0) + 1);
}
console.log('\n【两个 key 状态不同的证据】同一请求内换 key 成功 / 一分钟内一拒一成：');
for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) { const id = `${keys[i]}-${keys[j]}`; console.log(`  #${keys[i]} / #${keys[j]}    ${String(mixedN.get(id) || 0).padStart(4)} / ${String(nearN.get(id) || 0).padStart(4)}`); }

// ---- 4. 结论（按规则给，便于一眼看懂）----
console.log('\n【结论】');
const total = k => okEv.filter(e => e.k === k).length + failEv.filter(e => e.k === k).length;
const big = keys.filter(k => total(k) >= 10);                                   // 样本太少的 key 不参与下结论
const differ = (a, b) => (mixedN.get(`${a}-${b}`) || 0) + (nearN.get(`${a}-${b}`) || 0);
const disc = new Map();                                                         // 两个 key 在同一格里都有观测、且至少一个被拒过 = 真正能分辨它俩的样本量（都成功的格子分辨不了）
for (const s of buckets.values()) {
  const ks = [...s.per.keys()].sort((a, b) => a - b);
  for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) if (s.per.get(ks[i]).f || s.per.get(ks[j]).f) disc.set(`${ks[i]}-${ks[j]}`, (disc.get(`${ks[i]}-${ks[j]}`) || 0) + 1);
}
const neverDiff = [], tooFew = [];
for (let i = 0; i < big.length; i++) for (let j = i + 1; j < big.length; j++) { const id = `${big[i]}-${big[j]}`; if (differ(big[i], big[j])) continue; const d = disc.get(id) || 0; ((d >= 12 ? neverDiff : tooFew)).push(`#${big[i]}/#${big[j]}${d >= 12 ? `（能分辨的样本 ${d} 格）` : ''}`); }
const downs = runs.filter(r => r.label === '全挂' && r.keys.size >= 2).sort((a, b) => (b.end - b.start) - (a.end - a.start));
const allDown = downs.filter(r => r.keys.size >= r.pool);
const span = allDown.reduce((a, r) => a + (r.end - r.start) / 60000 + opt.bucket, 0);
const gaveUp = ev.filter(e => e.type === 'FB').length;
if (allDown.length) console.log(`  · 有 ${allDown.length} 段"所有 key 一起被拒"的时段，合计约 ${Math.round(span)} 分钟${downs[0] ? `，最长的一段 ${hm(downs[0].start)}–${hm(downs[0].end + SIZE)}` : ''}。这种时候换哪个 key 都没用。`);
if (failEv.length < 30) {
  const fk = [...new Set(failEv.map(e => e.k))];
  console.log(`  · 额度错误一共只有 ${failEv.length} 次（${fk.length ? '只出现在 #' + fk.join('、#') + ' 上' : '没有出现在任何 key 上'}），样本太少，判断不了谁跟谁同一个上游。`);
} else if (big.length >= 3 && !neverDiff.length) console.log(`  · #${big.join('、#')} 两两之间都出现过"一分钟内一个被拒、另一个成功"${tooFew.length ? `（${tooFew.join('、')} 除外，日志里样本太少）` : ''}。说明被拒是按请求随机发生的，跟用哪个 key 无关：从行为上分不出谁跟谁是不同的上游。`);
else if (neverDiff.length) console.log(`  · 日志里没见过状态不同的组合：${neverDiff.join('、')}。它们可能走同一个上游，也可能只是样本少——跑 key-probe.mjs --rounds 16 同步探测能确认。其余组合都出现过一分钟内一拒一成。`);
else console.log('  · 样本太少，暂时下不了结论。');
console.log(`  · 请求级：这段时间有 ${gaveUp} 个请求在 ${MODEL} 上换过 key 后仍然被拒、转给了下一个模型。`);
console.log('  · 想彻底确认，看中转后台的渠道配置最快：哪些渠道带这个模型、各自绑了哪些分组。');
