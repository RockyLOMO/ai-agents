// palette-check.mjs — 复核代理脚本里写死的配色（PALETTE / GROUP_COLORS / MODEL_COLORS），改了颜色就跑一遍。
// 度量与 dataviz 技能的 validate_palette.js 一致：色差 = OKLab 欧氏距离 ×100；色盲用 Machado 2009 severity 1.0 的 protan / deutan 模拟，取小的那个。
// 用法: node palette-check.mjs <relay-retry-proxy.mjs> [keys.json]
//   不通过时退出码 1。门槛：12 色两两 ≥ 15；组 a–d 两两 ≥ 20 且色盲 ≥ 8；模型两两 ≥ 15。
import fs from 'node:fs';

const src = fs.readFileSync(process.argv[2], 'utf8');
function grab(name) {                                   // 取 "const NAME = <字面量>;" 这一行的字面量（数组或对象都行）
  const head = 'const ' + name + ' = ', line = src.split(/\r?\n/).find(l => l.startsWith(head));
  if (!line) throw new Error(name + ' not found in ' + process.argv[2]);
  return new Function('return (' + line.slice(head.length, line.indexOf(';', head.length)) + ')')();
}
const s2lin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const labOf = ([r, g, b]) => { const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024629 * r + 0.2817188376 * g + 0.6299787005 * b); return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s]; };
const MACHADO = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
};
const sim = (rgb, M) => M.map(row => Math.max(0, Math.min(1, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2])));
const d = (a, b) => 100 * Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const info = h => { const rgb = [1, 3, 5].map(i => s2lin(parseInt(h.slice(i, i + 2), 16) / 255)); return { h, rgb, lab: labOf(rgb), p: labOf(sim(rgb, MACHADO.protan)), dd: labOf(sim(rgb, MACHADO.deutan)) }; };
const dN = (a, b) => d(a.lab, b.lab), dC = (a, b) => Math.min(d(a.p, b.p), d(a.dd, b.dd));
let bad = 0;
function report(title, entries, minN, minC) {           // entries = [[名字, 颜色], ...]；两两都比
  const list = entries.map(([, h]) => info(h));
  let wN = null, wC = null;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const n = dN(list[i], list[j]), c = dC(list[i], list[j]), pair = `${entries[i][0]} ${entries[i][1]} ↔ ${entries[j][0]} ${entries[j][1]}`;
    if (!wN || n < wN.n) wN = { n, pair };
    if (!wC || c < wC.c) wC = { c, pair };
  }
  const okN = wN.n >= minN, okC = !minC || wC.c >= minC;
  if (!okN || !okC) bad++;
  console.log(`${okN && okC ? 'PASS' : 'FAIL'}  ${title}（${list.length} 色）：最相近的一对 正常视觉 ΔE=${wN.n.toFixed(1)}（要求 ≥ ${minN}）${wN.pair}；红绿色盲 ΔE=${wC.c.toFixed(1)}${minC ? `（要求 ≥ ${minC}）` : ''} ${wC.pair}`);
}
const pal = grab('PALETTE'), grp = grab('GROUP_COLORS'), mod = grab('MODEL_COLORS'), names = Object.keys(grp);
console.log('写死的配色：');
console.log('  主盘（key 按哈希取；组 a–l 按顺序取）：' + pal.join(' '));
console.log('  模型：' + Object.entries(mod).map(([m, h]) => `${m} ${h}`).join('，'));
report('主盘 12 色', pal.map((h, i) => [`[${i}]`, h]), 15, 0);
report('组 a–d（24h 图表里的系列）', names.slice(0, 4).map(n => [n, grp[n]]), 20, 8);
report('组 a–h', names.slice(0, 8).map(n => [n, grp[n]]), 15, 6);
report('常用模型', Object.entries(mod), 15, 6);
if (JSON.stringify(names.map(n => grp[n])) !== JSON.stringify(pal.slice(0, names.length))) { bad++; console.log('FAIL  组配色不是按顺序取的主盘（改其中一处时另一处也要改）'); }
const bg = [0x0b / 255, 0x0d / 255, 0x12 / 255].map(s2lin), lum = rgb => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2], lb = lum(bg);
const cr = pal.map(h => (lum(info(h).rgb) + 0.05) / (lb + 0.05));
console.log(`主盘作文字色时与页面底色 #0b0d12 的对比度：最低 ${Math.min(...cr).toFixed(1)}:1（WCAG AA 正文要求 ≥ 4.5）${Math.min(...cr) < 4.5 ? (bad++, '  FAIL') : ''}`);
if (process.argv[3]) {                                  // 给了 key 池文件：按脚本里的算法算出每个 key 分到的颜色（只打印"序号(末 4 位)"，不打印 key）
  const pool = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), keys = pool.keys || [];
  const hashOf = s => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };
  const used = new Set(), out = keys.map((k, i) => {
    const tail = String(k.key).slice(-4); let s = hashOf(tail) % pal.length;
    for (let n = 0; n < pal.length && used.has(s); n++) s = (s + 1) % pal.length;
    used.add(s); return `#${i + 1}(…${tail}) 组 ${k.group} ${pal[s]}`;
  });
  console.log(`当前 ${keys.length} 个 key 分到的颜色（互不相同: ${used.size === keys.length}${used.size !== keys.length ? (bad++, '  FAIL') : ''}）：`);
  console.log('  ' + out.join('\n  '));
}
console.log(bad ? `共 ${bad} 项不通过` : '全部通过');
process.exit(bad ? 1 : 0);
