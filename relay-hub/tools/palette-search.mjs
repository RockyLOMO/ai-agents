// palette-search.mjs — 给查询页面搜一套"写死"的 12 色。度量与 dataviz 技能的 validate_palette.js 一致（OKLab 欧氏距离 ×100，色盲用 Machado 2009 severity 1.0）。
// 目标：前 4 色（组 a–d，也是 24h 图表里的系列）两两在红绿色盲模拟下也分得开（≥ 8）、正常视觉 ≥ 20；在这前提下，12 色在正常视觉下两两尽量远。
// 用法: node palette-search.mjs [候选亮度,逗号分隔] [抽样多少个合格四元组]
const s2lin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const lin2s = c => { c = Math.max(0, Math.min(1, c)); return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; };
const hex2lin = h => [1, 3, 5].map(i => s2lin(parseInt(h.slice(i, i + 2), 16) / 255));
const lin2hex = rgb => '#' + rgb.map(lin2s).map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
const labOf = ([r, g, b]) => { const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024629 * r + 0.2817188376 * g + 0.6299787005 * b); return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s]; };
const MACHADO = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
};
const sim = (rgb, M) => M.map(row => Math.max(0, Math.min(1, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2])));
const d = (a, b) => 100 * Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function toLin(L, C, h) {
  const a = C * Math.cos(h * Math.PI / 180), b = C * Math.sin(h * Math.PI / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
}
const inGamut = rgb => rgb.every(x => x >= -0.0005 && x <= 1.0005);
function maxChroma(L, h) { let lo = 0, hi = 0.45; for (let n = 0; n < 40; n++) { const mid = (lo + hi) / 2; if (inGamut(toLin(L, mid, h))) lo = mid; else hi = mid; } return lo; }

const Ls = (process.argv[2] || '0.66,0.74,0.82,0.90').split(',').map(Number);
const SAMPLES = Number(process.argv[3] || 4000);
const MIN_C4 = 8, MIN_N4 = 20;                          // 前 4 色的硬条件
const cand = [];
for (let h = 0; h < 360; h += 10) for (const L of Ls) {
  if (h >= 50 && h <= 150 && L < 0.80) continue;        // 黄到绿的色相亮度低了发闷（土黄 / 橄榄），不要
  const cmax = Math.min(maxChroma(L, h), 0.21);
  for (const f of [1, 0.8]) {
    const C = cmax * f;
    if (C < 0.10) continue;
    const lin = toLin(L, C, h);
    if (!inGamut(lin)) continue;
    const hex = lin2hex(lin), rgb = hex2lin(hex), lab = labOf(rgb);
    cand.push({ h, L, C, vivid: f === 1, hex, lab, p: labOf(sim(rgb, MACHADO.protan)), dd: labOf(sim(rgb, MACHADO.deutan)), t: labOf(sim(rgb, MACHADO.tritan)), lin: rgb });
  }
}
const N = cand.length, dN = new Float64Array(N * N), dC = new Float64Array(N * N), dT = new Float64Array(N * N);
for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
  dN[i * N + j] = dN[j * N + i] = d(cand[i].lab, cand[j].lab);
  dC[i * N + j] = dC[j * N + i] = Math.min(d(cand[i].p, cand[j].p), d(cand[i].dd, cand[j].dd));
  dT[i * N + j] = dT[j * N + i] = d(cand[i].t, cand[j].t);
}
console.log(`候选 ${N} 个（亮度 ${Ls.join('/')}，色相每 10°，各取满色度与 80% 色度；黄绿色相不要低亮度）`);

// 第一步：组 a–d 这 4 色，全部四元组穷举，留下满足硬条件的（蓄水池抽样，最多 SAMPLES 个）
const vivid = cand.map((c, i) => c.vivid ? i : -1).filter(i => i >= 0), V = vivid.length;
let top = [], seen = 0, bestC = 0;
let t0 = Date.now();
let rng = 20261210;
const rand = () => (rng = (Math.imul(rng, 663608) + 1013904223) >>> 0) / 4294967296;
for (let a = 0; a < V; a++) for (let b = a + 1; b < V; b++) {
  const ia = vivid[a], ib = vivid[b], mC0 = dC[ia * N + ib], mN0 = dN[ia * N + ib];
  if (mC0 < MIN_C4 || mN0 < MIN_N4) continue;
  for (let c = b + 1; c < V; c++) {
    const ic = vivid[c];
    let mC = Math.min(mC0, dC[ia * N + ic], dC[ib * N + ic]);
    let mN = Math.min(mN0, dN[ia * N + ic], dN[ib * N + ic]);
    if (mC < MIN_C4 || mN < MIN_N4) continue;
    for (let e = c + 1; e < V; e++) {
      const ie = vivid[e];
      const q4 = Math.min(mC, dC[ia * N + ie], dC[ib * N + ie], dC[ic * N + ie]);
      if (q4 < MIN_C4) continue;
      const n4 = Math.min(mN, dN[ia * N + ie], dN[ib * N + ie], dN[ic * N + ie]);
      if (n4 < MIN_N4) continue;
      seen++; if (q4 > bestC) bestC = q4;
      if (top.length < SAMPLES) top.push({ mC: q4, mN: n4, q: [ia, ib, ic, ie] });
      else { const k = Math.floor(rand() * seen); if (k < SAMPLES) top[k] = { mC: q4, mN: n4, q: [ia, ib, ic, ie] }; }
    }
  }
}
console.log(`四元组穷举完成（${((Date.now() - t0) / 1000).toFixed(1)}s）：合格 ${seen} 个（色盲间距 ≥ ${MIN_C4}、正常 ≥ ${MIN_N4}；其中色盲间距最大 ${bestC.toFixed(1)}），抽 ${top.length} 个继续`);

// 第二步：在四元组后面补 8 色（贪心 + 逐位换优），12 色正常视觉两两最小间距越大越好；前 8 色的色盲间距作次要目标
function stats12(sel) {
  let m12 = 1e9, m8 = 1e9, mC8 = 1e9, sum = 0, n = 0;
  for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) { const x = dN[sel[i] * N + sel[j]]; m12 = Math.min(m12, x); sum += x; n++; if (j < 8) { m8 = Math.min(m8, x); mC8 = Math.min(mC8, dC[sel[i] * N + sel[j]]); } }
  return { m12, m8, mC8, mean: sum / n };
}
const obj12 = s => Math.min(s.m12, 22) * 1000 + Math.min(s.mC8, 9) * 60 + Math.min(s.m8, 20) * 10 + s.mean;
function grow(q) {
  const sel = q.slice();
  const inSel = new Set(sel);
  while (sel.length < 12) {
    let bi = -1, bs = -1;
    for (let i = 0; i < N; i++) {
      if (inSel.has(i)) continue;
      let mN = 1e9, mC = 1e9; for (const j of sel) { mN = Math.min(mN, dN[i * N + j]); mC = Math.min(mC, dC[i * N + j]); }
      const s = Math.min(mN, 24) * 100 + Math.min(mC, 10) + (mN >= 15 ? 3000 : 0);
      if (s > bs) { bs = s; bi = i; }
    }
    sel.push(bi); inSel.add(bi);
  }
  let cur = obj12(stats12(sel));
  for (let pass = 0; pass < 8; pass++) {
    let improved = false;
    for (let k = 4; k < 12; k++) for (let i = 0; i < N; i++) {
      if (inSel.has(i)) continue;
      const old = sel[k]; inSel.delete(old); sel[k] = i; const v = obj12(stats12(sel));
      if (v > cur + 1e-9) { cur = v; improved = true; inSel.add(i); } else { sel[k] = old; inSel.add(old); }
    }
    if (!improved) break;
  }
  return { sel, v: cur };
}
t0 = Date.now();
let win = null;
for (const t of top) {
  const g = grow(t.q);
  const key = g.v + Math.min(t.mC, 14) * 15;
  if (!win || key > win.key) win = { key, sel: g.sel, t, v: g.v };
}
console.log(`补全完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
const S = win.sel, names = 'abcdefghijkl';
console.log('\n结果（按 a→l 的顺序；四元组色盲间距 ' + win.t.mC.toFixed(1) + '，正常 ' + win.t.mN.toFixed(1) + '；12 色目标值 ' + win.v.toFixed(1) + '）：');
S.forEach((i, k) => { const c = cand[i]; let mn = 1e9, mc = 1e9, mt = 1e9; S.forEach((j, k2) => { if (j !== i) { mn = Math.min(mn, dN[i * N + j]); mc = Math.min(mc, dC[i * N + j]); mt = Math.min(mt, dT[i * N + j]); } }); console.log(`  ${names[k]} ${c.hex}  色相 ${String(c.h).padStart(3)}°  L ${c.L}  C ${c.C.toFixed(3)}  与其它 11 色的最小间距: 正常 ${mn.toFixed(1)}  红绿色盲 ${mc.toFixed(1)}  蓝黄色盲 ${mt.toFixed(1)}`); });
console.log('\n主盘：[' + S.map(i => `'${cand[i].hex}'`).join(', ') + ']');
function mat(idx, kind) { const r = []; for (const i of idx) { const row = []; for (const j of idx) row.push(i === j ? '   - ' : kind(i, j).toFixed(1).padStart(5)); r.push(row.join(' ')); } return r; }
for (const [label, n] of [['前 4 色（组 a–d，图表系列）', 4], ['前 8 色', 8]]) {
  const idx = S.slice(0, n);
  console.log(`\n${label} 正常视觉间距：`); mat(idx, (i, j) => dN[i * N + j]).forEach(l => console.log('  ' + l));
  console.log(`${label} 红绿色盲间距（protan/deutan 取小）：`); mat(idx, (i, j) => dC[i * N + j]).forEach(l => console.log('  ' + l));
}
const idx = S;
console.log('\n全部 12 色 正常视觉间距：'); mat(idx, (i, j) => dN[i * N + j]).forEach(l => console.log('  ' + l));
// 页面背景 #0b0d12 上的文字对比度
const relLum = lin => 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
const bg = relLum(hex2lin('#0b0d12')), card = relLum(hex2lin('#12151c'));
console.log('\n对比度（WCAG）：该色作文字，背景 #0b0d12 / #12151c：');
console.log('  ' + S.map((i, k) => `${names[k]} ${((relLum(cand[i].lin) + 0.05) / (bg + 0.05)).toFixed(1)}/${((relLum(cand[i].lin) + 0.05) / (card + 0.05)).toFixed(1)}`).join('   '));
