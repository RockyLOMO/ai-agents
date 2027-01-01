// core/telemetry.mjs — 统计：最近记录、近 24 小时的 144 个 10 分钟格（按上游 / 组 / 模型、兜底、token、输出速率）、额度限制、
// attempt / 请求两个层面的计数，以及这些的快照和读回。
// 边界：只订阅入口显式告诉它的结果（noteRequest / noteAttempt / recordQuota），不参与路由，不依赖 HTML；统计出任何问题都不能影响转发。
// 归属一律是"实际应答的 provider × 模型"（记录里的 upstream + model / via），不从页面反推。不保存 key 明文、请求体、原始会话 ID。
const USE_STEP = 600e3, USE_N = 144, USE_PRICE = 0.01, OWN = '(own)';   // 10 分钟一个点 × 144 = 24 小时；New API 每次 0.01 美元；OWN = 不经池子、用客户端自带凭证成功的那一类（JSON 里不能拿空字符串当名字）
export const OTHER = '(other)';                           // 一天里用到的模型太多时，剩下的并成"其他"
export const TOK_KEYS = ['read', 'create', 'input', 'output'];
export const QUOTA_MAX = 400, QUOTA_KINDS = 8, QUOTA_MSGS = 1;   // 最多记多少个 key × 模型、每个组合最多多少种错误、每个组合留最新 1 条报错原文
export const STATE_V = 2;                                 // 状态文件的版本：2 = 本版（token 用 Float64、会话带绑定、多一项 metrics）；16h 写的 1 照样读
export const TOK_RING_N = 6;
const canon = m => String(m ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const num = v => Number.isFinite(v) ? v : 0, may = v => Number.isFinite(v) ? v : null, txt = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
const stateName = k => typeof k === 'string' && k.length > 0 && k.length <= 80 && k !== '__proto__';   // 能当 Map 键用的名字（组名、上游名、模型名、错误种类）
const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const useZone = ms => new Date(ms).getTimezoneOffset() * 60e3;                          // 本地时间和 UTC 差多少毫秒
const useIndexOf = at => Math.floor((at - useZone(at)) / USE_STEP);                      // 本地时间的"第几个 10 分钟"
const useStartOf = h => { const ms = h * USE_STEP; return ms + useZone(ms + useZone(ms)); };   // 桶序号 → 这一刻的时间戳（时区偏移取两遍，夏令时切换的那一小时也准）
const emptyMetrics = () => ({ attempts: 0, requests: 0, failures: Object.create(null), sseComplete: 0, sseIncomplete: 0, sseError: 0, protocolErrors: 0, afterSwitchHits: 0, afterSwitchTotal: 0, switches: 0, goFree: { entered: 0, succeeded: 0, exhausted: 0, subscriptionUsed: 0 } });
const ring = Ctor => Array.from({ length: TOK_RING_N }, () => new Ctor(USE_N));
// 每一圈只记非 0 的格子，写成 [槽位, 值, 槽位, 值, …]
const sparse = a => { const o = []; for (let i = 0; i < USE_N; i++) if (a[i]) o.push(i, a[i]); return o; };
const sparseMap = m => Object.fromEntries([...m].map(([k, a]) => [k, sparse(a)]));
// [槽位, 值, …] → 一圈；有一项不合法就整个不要（返回 null）。big = token 那几圈可以是超过 Int32 的整数
export function dense(v, big = false) {
  if (!Array.isArray(v) || v.length % 2) return null;
  const a = big ? new Float64Array(USE_N) : new Int32Array(USE_N), top = big ? Number.MAX_SAFE_INTEGER : 0x7fffffff;
  for (let i = 0; i < v.length; i += 2) { const s = v[i], n = v[i + 1]; if (!Number.isInteger(s) || s < 0 || s >= USE_N || !Number.isInteger(n) || n <= 0 || n > top) return null; a[s] = n; }
  return a;
}

export class Telemetry {
  // redact = 脱敏函数（从文件读回来的文字也再过一遍，防的是文件被手工改过）
  constructor({ now = () => Date.now(), redact = s => String(s ?? ''), primaryName = 'new-api' } = {}) {
    this.now = now; this.redact = redact; this.primaryName = primaryName;
    this.RECENT = []; this.recentMax = 40; this.dirty = false; this.touched = false;   // touched = 这一次启动以来记过东西（不清零）：刚打开落盘时手里有没有要写的新文件
    this.useTick = new Int32Array(USE_N);                 // 每个槽位现在是哪个桶（本地时间，1970 年以来的第几个 10 分钟）；0 = 空的
    this.useFail = new Int32Array(USE_N);                 // 没成功的调用（上游没给出 2xx），不计入任何组
    this.useByUpstream = new Map(); this.useBy = new Map();   // 组名 → Int32Array(USE_N)（主上游的组不带前缀，其余是"上游/组"）
    this.useByModel = new Map(); this.useFbModel = new Map(); // 实际应答的模型名 → 次数；其中是别的模型兜底过来的次数
    this.useByPM = new Map();                              // "provider|模型" → Int32Array(USE_N)：实际应答的 provider × 模型
    this.useTok = new Map();                              // 模型名 → [read, create, input, output, tpsOut, tpsMs]，Float64Array(USE_N)（整数在安全范围内准确；后两项只累测到流式生成耗时 ≥ 50ms 的调用）
    // New API 由已有次数换算。其他上游按组和 provider × 模型保存纳美元、已报价次数（含免费）。
    this.prices = new Map();
    this.useQuota = new Map();                            // "组␀key 标签␀模型" → { group, key, relayGroup, model, last, codes: Map(错误 → 每个槽位的次数), msgs }
    this.metrics = emptyMetrics();                        // 累计的几个数（跟着落盘）
  }
  markDirty() { this.dirty = this.touched = true; }
  slot(at) {                                              // 这一时刻对应的槽位；换到新的桶时把那一格的所有圈清零
    const h = useIndexOf(at), s = h % USE_N;
    if (this.useTick[s] !== h) {
      this.useTick[s] = h; this.useFail[s] = 0;
      for (const a of this.useByUpstream.values()) a[s] = 0;
      for (const a of this.useBy.values()) a[s] = 0;
      for (const a of this.useByModel.values()) a[s] = 0;
      for (const a of this.useFbModel.values()) a[s] = 0;
      for (const a of this.useByPM.values()) a[s] = 0;
      for (const [cost, known] of this.prices.values()) cost[s] = known[s] = 0;
      for (const a of this.useTok.values()) for (let j = 0; j < TOK_RING_N; j++) a[j][s] = 0;
      for (const r of this.useQuota.values()) for (const a of r.codes.values()) a[s] = 0;
    }
    return s;
  }
  bump(m, name, s) { (m.get(name) || m.set(name, new Int32Array(USE_N)).get(name))[s]++; }
  // ---- 一次请求结束：入口把拼好的记录交过来（rec 的字段就是页面"最近 N 条"的那些）----
  noteRequest(rec, listCost) {
    try {
      this.RECENT.push(rec);
      if (this.RECENT.length > this.recentMax) this.RECENT.splice(0, this.RECENT.length - this.recentMax);
      this.dirty = this.touched = true;
      // 近 24 小时用量：上游用 2xx 开始应答了才算一次，记在应答的那个组、请求开始的那个 10 分钟。开始应答后客户端才断开的也算（上游那边已经在算了）。
      const ok = rec.served >= 200 && rec.served < 300, s = ok ? this.slot(rec.t0) : -1;
      if (!ok) { this.useFail[this.slot(rec.t0)]++; return; }
      const model = canon(rec.via || rec.model), name = rec.upstream === this.primaryName ? (rec.group || OWN) : rec.upstream + '/' + (rec.group || OWN);
      this.bump(this.useByUpstream, rec.upstream, s); this.bump(this.useBy, name, s);
      this.bump(this.useByModel, model, s); if (rec.via) this.bump(this.useFbModel, model, s);
      const pm = rec.upstream + '|' + model;
      this.bump(this.useByPM, pm, s);
      const primary = rec.upstream === this.primaryName;
      const dollars = primary ? USE_PRICE : rec.billing === 'free' ? 0 : rec.upstream === 'opencode' ? listCost : null;
      const nano = isNum(dollars) && dollars >= 0 ? Math.round(dollars * 1e9) : NaN;
      rec.cost = Number.isSafeInteger(nano) ? nano / 1e9 : null;
      if (!primary && rec.cost !== null) {
        for (const key of ['g:' + name, 'p:' + pm]) {
          let price = this.prices.get(key);
          if (!price) this.prices.set(key, price = [new Float64Array(USE_N), new Int32Array(USE_N)]);
          price[0][s] += nano; price[1][s]++;
        }
      }
      if (rec.tokens) this.noteTokens(model, rec.tokens, s, rec.ms);
    } catch { /* ignore */ }
  }
  // tok = 归一后的四项；ms = 端到端总耗时(ms，含排队/限流重试/上传与首字节等待)，≥ 50ms 才计入模型平均实际速率
  noteTokens(model, tok, s, ms) {
    const a = this.useTok.get(model) || this.useTok.set(model, ring(Float64Array)).get(model);
    a[0][s] += tok.read; a[1][s] += tok.create; a[2][s] += tok.input; a[3][s] += tok.output;
    if (ms >= 50 && tok.output > 0) { a[4][s] += tok.output; a[5][s] += ms; }
  }
  // ---- attempt 层面的汇总：一次请求结束时，入口把这次请求里每一次真正发往上游的尝试的结果汇总交过来（只累加，不保留逐条历史）----
  //   attempts = 一共发了几次（含换 key / 换模型 / 退避重试）；failures = { 失败分类: 次数 }；switched = 有没有换过 key / 模型；
  //   outcome = 'complete'（走到 message_stop / 应答完整结束）| 'incomplete'（断流、缺 message_stop）| 'error'（上游在流里回了 error）| ''（非流式失败 / 没应答）；
  //   afterSwitch / cacheHit = 这是不是某个会话跨模型切换后的第一条请求、它的输入有没有命中缓存
  noteAttempt(a) {
    try {
      const m = this.metrics;
      m.requests++;
      m.attempts += Math.max(0, Math.floor(a.attempts) || 0);
      if (a.switched) m.switches++;
      for (const [k, n] of Object.entries(a.failures || {})) { const key = String(k).slice(0, 24); m.failures[key] = (m.failures[key] || 0) + (Number(n) || 0); }
      if (a.protocolError) m.protocolErrors++;
      if (a.outcome === 'complete') m.sseComplete++; else if (a.outcome === 'incomplete') m.sseIncomplete++; else if (a.outcome === 'error') m.sseError++;
      if (a.afterSwitch) { m.afterSwitchTotal++; if (a.cacheHit) m.afterSwitchHits++; }
      if (a.goFreeEntered) {
        m.goFree ||= { entered: 0, succeeded: 0, exhausted: 0, subscriptionUsed: 0 };
        m.goFree.entered++;
        if (a.goFreeSucceeded) m.goFree.succeeded++;
        if (a.goFreeExhausted) m.goFree.exhausted++;
        if (a.goFreeSubscription) m.goFree.subscriptionUsed++;
      }
      this.dirty = this.touched = true;
    } catch { /* ignore */ }
  }
  view() {                                                // 给健康检查 / 页面 JSON 用的只读视图
    const m = this.metrics, f = m.failures;
    const totalFail = Object.values(f).reduce((x, y) => x + y, 0);
    return { attempts: m.attempts, requests: m.requests, amplification: m.requests ? Math.round(m.attempts * 100 / m.requests) / 100 : 0, failures: Object.fromEntries(Object.entries(f).sort((a, b) => b[1] - a[1]).slice(0, 12)),
      protocolErrors: m.protocolErrors, switches: m.switches, sse: { complete: m.sseComplete, incomplete: m.sseIncomplete, error: m.sseError }, failedAttempts: totalFail,
      afterSwitch: m.afterSwitchTotal ? { hits: m.afterSwitchHits, total: m.afterSwitchTotal, rate: Math.round(m.afterSwitchHits * 1000 / m.afterSwitchTotal) / 10 } : null,
      goFree: m.goFree ? { ...m.goFree } : { entered: 0, succeeded: 0, exhausted: 0, subscriptionUsed: 0 } };
  }
  // ---- 额度限制（近 24 小时）：哪个组 / key / 模型被上游以"额度 / 限额"拒过。和用量共用同一圈槽位，重启清零 ----
  // 只记代理认出来的两种：额度类 429 和这个 key 自身的额度 / 频率限额（kind = 'quota' / 'key'）。503、403 并发限流、401 不算。每次上游报错算一次。
  recordQuota({ relayGroupOf, k, model, kind, body, idx = -1, now = this.now() }) {
    try {
      const ec = /\[(\d{4})\]| \((\d{4})\)/.exec(body), code = ec ? ec[1] || ec[2] : '', scope = k ? k.upstream : this.primaryName;
      const gname = k ? (k.upstream === this.primaryName ? k.group : k.upstream + '/' + k.group) : '';   // 组名：主上游的不带前缀，其余是"上游/组"
      const id = `${gname}\u0000${k ? k.tag : ''}\u0000${canon(model)}`;
      const rg = k ? (relayGroupOf(k, idx) || '') : '';
      let r = this.useQuota.get(id);
      if (!r) { if (this.useQuota.size >= QUOTA_MAX) return; const [group, key, m] = id.split('\u0000'); this.useQuota.set(id, r = { upstream: scope, group, key, relayGroup: rg, model: m, last: now, codes: new Map(), msgs: [] }); }
      else if (rg) r.relayGroup = rg;
      const what = kind === 'key' ? (code ? `限额 ${code}` : '限额') : code || '额度';
      let a = r.codes.get(what);
      if (!a) { if (r.codes.size >= QUOTA_KINDS) return; r.codes.set(what, a = new Int32Array(USE_N)); }
      r.last = now; a[this.slot(now)]++;
      r.msgs.unshift({ at: now, code: what, msg: this.msg(body) });
      if (r.msgs.length > QUOTA_MSGS) r.msgs.length = QUOTA_MSGS;
      this.dirty = this.touched = true;
    } catch { /* ignore */ }
  }
  // 从上游错误响应体里提取可读报错原文，限长并脱敏
  msg(body) {
    let s = '';
    try { const o = JSON.parse(body); s = String((o && ((o.error && o.error.message) || o.message)) || ''); } catch { /* 非 JSON 用原文 */ }
    if (!s) s = String(body ?? '');
    return this.redact(s.replace(/\s+/g, ' ').trim()).slice(0, 400) || '（上游未返回错误信息）';
  }
  // ---- 页面"近 24 小时用量"的数据。ctx = { primary: 主站的池, fbOpen(): 各源模型的跳过 / 下线状态, chainOrder(): 模型的固定顺序, providers: [{ name, inFlight, queued, maxConcurrent, pool }] } ----
  usageData(now, ctx) {
    const { useTick, useFail, useBy, useByModel, useFbModel, useTok } = this;
    const primary = ctx.primary, GROUP_WEIGHTS = primary.GROUP_WEIGHTS, GROUP_NOTES = primary.GROUP_NOTES, KEYS = primary.KEYS;
    const cur = useIndexOf(now), buckets = [], mCalls = new Map();
    const slot = i => { const h = cur - USE_N + 1 + i, s = h % USE_N; return useTick[s] === h ? s : -1; };   // 这一格对应的槽位；-1 = 这个桶已经不在窗口里
    for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0) for (const [name, a] of useByModel) if (a[s]) mCalls.set(name, (mCalls.get(name) || 0) + a[s]); }
    const order = ctx.chainOrder();                        // 用量图的模型顺序；其余的按调用次数
    const all = [...mCalls.keys()].sort((a, b) => { const x = order.indexOf(a), y = order.indexOf(b); return (x < 0) !== (y < 0) ? (x < 0 ? 1 : -1) : x >= 0 ? x - y : mCalls.get(b) - mCalls.get(a); });
    const keep = new Set(all.length > 8 ? all.slice(0, 7) : all);   // 一天里用到 8 个以上的模型：前 7 个各画一条线，其余并成"其他"
    const fold = m => (keep.has(m) ? m : OTHER);
    for (let i = 0; i < USE_N; i++) {
      const s = slot(i), g = Object.create(null), m = Object.create(null), fb = Object.create(null), tps = Object.create(null);
      if (s >= 0) {
        for (const [name, a] of useBy) if (a[s]) g[name] = a[s];
        for (const [name, a] of useByModel) if (a[s]) { const k = fold(name); m[k] = (m[k] || 0) + a[s]; }
        for (const [name, a] of useFbModel) if (a[s]) { const k = fold(name); fb[k] = (fb[k] || 0) + a[s]; }
        const tOut = Object.create(null), tMs = Object.create(null);
        for (const [name, a] of useTok) if (a[5][s] > 0 && a[4][s] > 0) { const k = fold(name); tOut[k] = (tOut[k] || 0) + a[4][s]; tMs[k] = (tMs[k] || 0) + a[5][s]; }
        for (const k in tMs) tps[k] = Math.round(tOut[k] * 10000 / tMs[k]) / 10;
      }
      buckets.push({ at: useStartOf(cur - USE_N + 1 + i), n: Object.values(g).reduce((x, y) => x + y, 0), failed: s >= 0 ? useFail[s] : 0, g, m, fb, tps });
    }
    const calls = new Map(), peak = new Map();
    for (const b of buckets) for (const [name, v] of Object.entries(b.g)) { calls.set(name, (calls.get(name) || 0) + v); peak.set(name, Math.max(peak.get(name) || 0, v)); }
    const names = [...new Set([...Object.keys(GROUP_WEIGHTS), ...calls.keys()])].filter(g => g !== OWN && calls.has(g));   // 先按配置里的顺序，再按第一次出现的顺序
    if (calls.has(OWN)) names.push(OWN);
    const series = names.map(g => ({ group: g, calls: calls.get(g), peak: peak.get(g), note: g === OWN ? '' : GROUP_NOTES[g] || '' })), total = series.reduce((a, s) => a + s.calls, 0);
    const mTot = new Map(), mPeak = new Map(), mFb = new Map();
    for (const b of buckets) for (const [name, v] of Object.entries(b.m)) { mTot.set(name, (mTot.get(name) || 0) + v); mPeak.set(name, Math.max(mPeak.get(name) || 0, v)); mFb.set(name, (mFb.get(name) || 0) + (b.fb[name] || 0)); }
    // provider × 实际应答的模型（归属是实际应答的那个，不从页面反推）
    const byProviderModel = [...this.useByPM].map(([k, a]) => { let n = 0; for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0) n += a[s] || 0; } const at = k.indexOf('|'); return { provider: k.slice(0, at), model: k.slice(at + 1), calls: n }; }).filter(x => x.calls).sort((a, b) => b.calls - a.calls || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
    // 旧快照只补算能确定来源的 New API 次数，未报价与免费分别处理。
    const charged = new Map();
    const amount = (key, n, primary) => {
      if (primary) return [n * (USE_PRICE * 1e9), n];
      const pair = this.prices.get(key);
      let nano = 0, known = 0;
      if (pair) for (let i = 0; i < USE_N; i++) {
        const s = slot(i);
        if (s >= 0) { nano += pair[0][s]; known += pair[1][s]; }
      }
      return [nano, known];
    };
    const add = (key, [nano, known]) => {
      const a = charged.get(key) || [0, 0];
      a[0] += nano; a[1] += known; charged.set(key, a);
    };
    const money = (calls, [nano, known] = [0, 0]) => ({ cost: nano / 1e9, unpriced: Math.max(0, calls - known) });
    for (const row of series) {
      const a = amount('g:' + row.group, row.calls, !row.group.includes('/'));
      Object.assign(row, money(row.calls, a));
      add('total', a);
    }
    for (const row of byProviderModel) {
      const a = amount('p:' + row.provider + '|' + row.model, row.calls, row.provider === this.primaryName);
      Object.assign(row, money(row.calls, a));
      add('m:' + fold(row.model), a);
      add('u:' + row.provider, a);
    }
    const st503 = new Set(), stSkip = new Set();          // 模型当前的状态：因 503 整级不请求 / 因熔断被跳过（来自 fallbackOpen）
    for (const o of Object.values(ctx.fbOpen())) { for (const m of o.down503 || []) st503.add(canon(m)); for (const m of o.skip) stSkip.add(canon(m)); }
    const seen = new Set(), models = [];                  // 线的顺序：和 all 一致（兜底链上的在前），"其他"一定排最后
    for (const m of all) { const k = fold(m); if (mTot.has(k) && !seen.has(k)) { seen.add(k); models.push(k); } }
    // token 用量与流式输出速率（窗口内各模型的合计）："其他模型"那条线是并进去的几个模型的合计
    const tokBy = new Map(), tpsBy = new Map(), tokens = { read: 0, create: 0, input: 0, output: 0 };
    let tpsOut = 0, tpsMs = 0;
    for (const [name, a] of useTok) {
      const t = { read: 0, create: 0, input: 0, output: 0 }; let any = false, o = 0, ms = 0;
      for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0) { for (let j = 0; j < 4; j++) { const x = a[j][s]; if (x) { any = true; t[TOK_KEYS[j]] += x; } } if (a[5][s] > 0 && a[4][s] > 0) { o += a[4][s]; ms += a[5][s]; } } }
      if (any) { tokBy.set(name, t); for (const k of TOK_KEYS) tokens[k] += t[k]; }
      if (ms > 0) { tpsBy.set(name, { out: o, ms }); tpsOut += o; tpsMs += ms; }
    }
    const tokOf = m => {                                  // 某条线（一个模型，或并起来的"其他模型"）的 token 合计；没有数据的是 null（升级前的调用、流没走完的）
      if (tokBy.has(m)) return tokBy.get(m);
      if (m !== OTHER) return null;
      const t = { read: 0, create: 0, input: 0, output: 0 }; let any = false;
      for (const [name, p] of tokBy) if (fold(name) === OTHER) { any = true; for (const k in t) t[k] += p[k]; }
      return any ? t : null;
    };
    const tpsOf = m => {                                  // 某条线的流式加权平均输出速率（总输出 token ÷ 总流式生成耗时）
      let o = 0, ms = 0;
      if (tpsBy.has(m)) ({ out: o, ms } = tpsBy.get(m));
      else if (m === OTHER) { for (const [name, p] of tpsBy) if (fold(name) === OTHER) { o += p.out; ms += p.ms; } }
      return { tps: ms > 0 ? Math.round(o * 10000 / ms) / 10 : null, tpsOut: o, tpsMs: ms };
    };
    const mSeries = models.map(m => ({ model: m, calls: mTot.get(m), ...money(mTot.get(m), charged.get('m:' + m)), peak: mPeak.get(m), fallbacks: mFb.get(m) || 0, tokens: tokOf(m), ...tpsOf(m), state: m !== OTHER && st503.has(m) ? '503 暂不请求' : m !== OTHER && stSkip.has(m) ? '熔断中' : '' }));
    const tps = tpsMs > 0 ? Math.round(tpsOut * 10000 / tpsMs) / 10 : null;
    // 额度限制：一个"组 × key × 模型"一项（它的几种错误合在一起），窗口里一次都没有的组合不列；顺序 = 组（配置里的顺序，客户端自带凭证排最后）→ key 序号 → 模型（同上面）
    const gNames = Object.keys(GROUP_WEIGHTS), winStart = useStartOf(cur - USE_N + 1);
    const gRank = g => (g ? gNames.indexOf(g) + 1 || gNames.length + 1 : 1e9), kRank = k => Number(/^#(\d+)/.exec(k)?.[1]) || 1e9, mRank = m => (order.includes(m) ? order.indexOf(m) : order.length);   // 组：配置里有权重的前（按配置顺序），其余在后，自带凭证（组名是空串）最后；key 按序号
    const tail = s => { const t = String(s ?? ''), i = t.lastIndexOf('('); return i >= 0 && t.endsWith(')') ? t.slice(i + 2, -1) : t; };
    const qRgByTail = new Map(KEYS.map((k, i) => [tail(k.label), primary.relayGroupOf(k, i) || '']));   // 报错时还没探到分组的条目，探到后自动补齐
    const qRows = [];
    for (const { upstream, group, key, relayGroup, model, last, codes, msgs } of this.useQuota.values()) {
      const rg = relayGroup || (key && upstream === this.primaryName ? qRgByTail.get(tail(key)) || '' : '');
      const row = { upstream, group, key, relayGroup: rg, model, calls: 0, last, codes: Object.create(null), slots: [], msgs: msgs.filter(m => m.at >= winStart) };   // slots = 窗口里有过的每一格：[这一格的起点, 次数]；msgs = 窗口内最近几条报错原文
      for (const [what, a] of codes) {
        let n = 0;
        for (let i = 0; i < USE_N; i++) { const s = slot(i); if (s >= 0 && a[s]) { n += a[s]; row.slots.push([useStartOf(cur - USE_N + 1 + i), a[s]]); } }
        if (n) { row.calls += n; row.codes[what] = n; }
      }
      if (row.calls) { row.slots.sort((x, y) => x[0] - y[0]); qRows.push(row); }
    }
    qRows.sort((a, b) => gRank(a.group) - gRank(b.group) || a.group.localeCompare(b.group) || kRank(a.key) - kRank(b.key) || mRank(a.model) - mRank(b.model) || a.model.localeCompare(b.model));
    const quota = { total: qRows.reduce((x, r) => x + r.calls, 0), rows: qRows };
    const providers = ctx.providers.map(d => {
      let calls = 0;
      const values = this.useByUpstream.get(d.name);
      if (values) for (let i = 0; i < USE_N; i++) calls += values[slot(i)] || 0;
      return { name: d.name, calls, ...money(calls, charged.get('u:' + d.name)), inFlight: d.inFlight, queued: d.queued, maxConcurrent: Number.isFinite(d.maxConcurrent) ? d.maxConcurrent : null,
        quotaErrors: qRows.reduce((n, row) => n + (row.upstream === d.name ? row.calls : 0), 0),
        quota: d.pool.KEYS.some(k => k.quota) ? d.pool.KEYS.map(k => k.quota || null) : null };
    });
    return { upstreams: providers, hours: 24, step_min: USE_STEP / 60e3, price: USE_PRICE, total, ...money(total, charged.get('total')), failed: buckets.reduce((a, b) => a + b.failed, 0), series, models: mSeries, buckets, quota, tokens, tps, tpsOut, tpsMs, byProviderModel };
  }
  // ---- 快照 / 读回 ----
  // 文件里只有查询页面上看得到的东西：最近记录（key 只有"序号(末 4 位)"，报错原文记的时候已经脱敏）、144 个 10 分钟格的各项计数、额度限制、几个累计的数。
  // 会话 / 备注 / 见过的模型名由入口拼进来（它们在 SessionStore 里）。读回来的时候每一项单独检查，不合法的只丢那一项。
  snapshot(now = this.now()) {
    return { use: { tick: Array.from(this.useTick), fail: sparse(this.useFail), upstream: sparseMap(this.useByUpstream), group: sparseMap(this.useBy), model: sparseMap(this.useByModel), fb: sparseMap(this.useFbModel), pm: sparseMap(this.useByPM),
      prices: Object.fromEntries([...this.prices].map(([k, a]) => [k, a.map(sparse)])),
      tok: Object.fromEntries([...this.useTok].map(([k, a]) => [k, a.map(sparse)])),
      quota: [...this.useQuota.values()].map(r => ({ ...r, codes: Object.fromEntries([...r.codes].map(([w, a]) => [w, sparse(a)])) })) },
      metrics: { ...this.metrics, failures: { ...this.metrics.failures } } };
  }
  recentOf = r => {                                        // 文件里的一条最近记录 → 内存里的记录：只认页面用得到的那些字段，一个字段一个字段地取（类型不对的按"没有"算，多出来的不要）；不像一条记录的返回 null
    if (!(r && typeof r === 'object' && typeof r.model === 'string' && typeof r.upstream === 'string' && isNum(r.at) && isNum(r.status) && isNum(r.ms))) return null;
    const t = r.tokens && typeof r.tokens === 'object' ? r.tokens : null, de = s => this.redact(txt(s, 2000));
    const rec = { session: txt(r.session, 12), upstream: txt(r.upstream, 60), requested: txt(r.requested, 60), forced: r.forced === true, night: r.night === 1 || r.night === 2 || r.night === 3 ? r.night : 0, at: r.at, ms: r.ms, model: txt(r.model, 60), via: txt(r.via, 60), key: de(r.key).slice(0, 16), group: txt(r.group, 16), relayGroup: txt(r.relayGroup, 16),
      status: r.status, switches: num(r.switches), reason: de(r.reason).slice(0, 60), err: de(r.err), kb: num(r.kb), gz: num(r.gz), read: num(r.read), ttfb: num(r.ttfb),
      tokens: t && (t.read || t.create || t.input || t.output) ? { read: num(t.read), create: num(t.create), input: num(t.input), output: num(t.output) } : null, tps: may(r.tps), gen: num(r.gen),
      outcome: ['complete', 'incomplete', 'error'].includes(r.outcome) ? r.outcome : '', attempts: num(r.attempts) };
    if (isNum(r.pre)) rec.pre = Math.max(0, Math.round(r.pre));   // 2027-01-02a：首字节三段分解与并发排队（旧记录没有就不补，保持 4e2 旧格式形状）
    if (isNum(r.rty)) rec.rty = Math.max(0, Math.round(r.rty));
    if (isNum(r.uph)) rec.uph = Math.max(0, Math.round(r.uph));
    if (isNum(r.cw)) rec.cw = Math.max(0, Math.round(r.cw));
    if (typeof r.routePath === 'string' && r.routePath) rec.routePath = de(r.routePath).slice(0, 160);
    if (typeof r.cliId === 'string' && UUID_RE.test(r.cliId)) rec.cliId = r.cliId.toLowerCase();
    if (typeof r.viaNode === 'string' && r.viaNode) rec.viaNode = txt(r.viaNode, 40);
    if (r.cost === null || (isNum(r.cost) && r.cost >= 0)) rec.cost = r.cost;
    if (['free', 'subscription', 'unknown'].includes(r.billing)) rec.billing = r.billing;
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(r.effort)) { rec.effort = r.effort; if (r.effortForced === true) rec.effortForced = true; }   // 2026-12-25c：五档思考级别标签跟着落盘读回（非法值不要）
    Object.defineProperties(rec, { served: { value: isNum(r.served) ? r.served : (r.status >= 200 && r.status < 300 ? r.status : 0), enumerable: false }, t0: { value: isNum(r.t0) ? r.t0 : r.at, enumerable: false } });   // 和内存里的记录一样：这两个只有统计内部用，不进页面 / 文件
    return rec;
  };
  quotaMsgs = a => (Array.isArray(a) ? a : []).filter(m => m && isNum(m.at) && typeof m.msg === 'string' && typeof m.code === 'string').slice(0, QUOTA_MSGS).map(m => ({ at: m.at, code: txt(m.code, 60), msg: this.redact(m.msg).slice(0, 400) }));
  restore(o) {                                             // 本版（v2）的状态文件 → 内存。返回读回了多少
    const info = { recent: 0, slots: 0, quota: 0 };
    if (Array.isArray(o.recent)) for (const r of o.recent) { const x = this.recentOf(r); if (x) this.RECENT.push(x); }
    if (this.RECENT.length > this.recentMax) this.RECENT.splice(0, this.RECENT.length - this.recentMax);
    info.recent = this.RECENT.length;
    const u = o.use;
    if (u && Array.isArray(u.tick) && u.tick.length === USE_N && u.tick.every(h => Number.isInteger(h))) {
      const put = (map, obj) => { for (const [k, v] of Object.entries(obj && typeof obj === 'object' ? obj : {})) { if (!stateName(k) || map.has(k)) continue; const a = dense(v); if (a) map.set(k, a); } };
      for (let i = 0; i < USE_N; i++) this.useTick[i] = u.tick[i];
      this.useFail.set(dense(u.fail) || new Int32Array(USE_N));
      put(this.useByUpstream, u.upstream); put(this.useBy, u.group); put(this.useByModel, u.model); put(this.useFbModel, u.fb); put(this.useByPM, u.pm);
      for (const [k, pair] of Object.entries(u.prices || {})) {
        if (!/^[gp]:/.test(k) || k.length > 256 || !Array.isArray(pair) || pair.length !== 2) continue;
        const cost = dense(pair[0], true), known = dense(pair[1]);
        if (cost && known) this.prices.set(k, [cost, known]);
      }
      for (const [k, arr] of Object.entries(u.tok && typeof u.tok === 'object' ? u.tok : {})) { if (!stateName(k) || this.useTok.has(k) || !Array.isArray(arr) || arr.length !== TOK_RING_N) continue; const a = arr.map(v => dense(v, true)); if (a.every(Boolean)) this.useTok.set(k, a); }
      for (const h of this.useTick) if (h) info.slots++;
    }
    if (u && Array.isArray(u.quota)) for (const r of u.quota) {
      if (!r || typeof r.group !== 'string' || typeof r.key !== 'string' || typeof r.model !== 'string' || !r.model || this.useQuota.size >= QUOTA_MAX) continue;
      const codes = new Map();
      for (const [w, v] of Object.entries(r.codes && typeof r.codes === 'object' ? r.codes : {})) { if (!stateName(w) || codes.size >= QUOTA_KINDS) continue; const a = dense(v); if (a) codes.set(w, a); }
      if (!codes.size) continue;
      this.useQuota.set(`${r.group}\u0000${r.key}\u0000${r.model}`, { upstream: typeof r.upstream === 'string' && r.upstream ? r.upstream : this.primaryName, group: r.group, key: r.key, relayGroup: typeof r.relayGroup === 'string' ? r.relayGroup : '', model: r.model, last: isNum(r.last) ? r.last : 0, codes, msgs: this.quotaMsgs(r.msgs) });
      info.quota++;
    }
    if (o.metrics && typeof o.metrics === 'object') {      // 累计的几个数：只收认得的、是非负整数的
      const m = o.metrics;
      for (const k of ['attempts', 'requests', 'sseComplete', 'sseIncomplete', 'sseError', 'protocolErrors', 'afterSwitchHits', 'afterSwitchTotal', 'switches']) if (Number.isInteger(m[k]) && m[k] >= 0) this.metrics[k] = m[k];
      if (m.failures && typeof m.failures === 'object') for (const [k, v] of Object.entries(m.failures).slice(0, 24)) if (stateName(k) && Number.isInteger(v) && v >= 0) this.metrics.failures[k] = v;
      if (m.goFree && typeof m.goFree === 'object') {
        this.metrics.goFree ||= { entered: 0, succeeded: 0, exhausted: 0, subscriptionUsed: 0 };
        for (const k of ['entered', 'succeeded', 'exhausted', 'subscriptionUsed']) if (Number.isInteger(m.goFree[k]) && m.goFree[k] >= 0) this.metrics.goFree[k] = m.goFree[k];
      }
    }
    return info;
  }
  // 16h 以前、还没有状态文件时留下的查询页面 JSON（?json=1）→ 内存。切换脚本停旧实例前把它的这份 JSON 原样存成状态文件，这里认出来转过去。
  // 逐格的数和最近记录是准的；只有合计的数（每个模型的 token、每种错误在每一格里各几次）只能按合理的样子摊回各格。会话由入口按统计补。
  importPage(o, { sessionMax = 10000 } = {}) {
    const info = { recent: 0, slots: 0, quota: 0 }, u = o.usage && typeof o.usage === 'object' ? o.usage : {}, first = useIndexOf(this.now()) - USE_N + 1, last = new Map();   // last = 每个模型最后一次有调用的槽位
    const round = v => Math.max(0, Math.round(Number(v) || 0));
    if (Array.isArray(o.recent)) for (let i = o.recent.length - 1; i >= 0; i--) { const x = this.recentOf(o.recent[i]); if (x) this.RECENT.push(x); }   // 页面 JSON 里新的在前，这里要旧的在前
    if (this.RECENT.length > this.recentMax) this.RECENT.splice(0, this.RECENT.length - this.recentMax);
    info.recent = this.RECENT.length;
    const add = (map, k, s, n) => { if (!stateName(k) || !(n > 0)) return; let a = map.get(k); if (!a) map.set(k, a = new Int32Array(USE_N)); a[s] += round(n); };
    for (const b of Array.isArray(u.buckets) ? u.buckets : []) {
      if (!(b && typeof b === 'object' && isNum(b.at))) continue;
      const h = useIndexOf(b.at), s = h % USE_N;
      if (h < first || this.useTick[s]) continue;         // 已经出了 24 小时窗口的不要；同一个槽位只收一次
      this.useTick[s] = h; this.useFail[s] = round(b.failed); info.slots++;
      const g = b.g && typeof b.g === 'object' ? b.g : {}, m = b.m && typeof b.m === 'object' ? b.m : {};
      for (const [k, n] of Object.entries(g)) { add(this.useBy, k, s, n); add(this.useByUpstream, k.includes('/') ? k.slice(0, k.indexOf('/')) : this.primaryName, s, n); }   // 组名：主上游的不带前缀，其余是"上游/组"
      for (const [k, n] of Object.entries(m)) { add(this.useByModel, k, s, n); if (n > 0 && stateName(k)) last.set(k, s); }
      for (const [k, n] of Object.entries(b.fb && typeof b.fb === 'object' ? b.fb : {})) add(this.useFbModel, k, s, n);
      for (const [k, v] of Object.entries(b.tps && typeof b.tps === 'object' ? b.tps : {})) {   // 每格的速率：页面 JSON 只有平均值（tok/s，一位小数）→ 还原成"输出 token 数 ÷ 耗时"，耗时按这一格的调用次数算权重
        if (!(v > 0) || !stateName(k)) continue;
        const ms = Math.min(1e6, round(m[k]) * 1e4), a = this.useTok.get(k) || this.useTok.set(k, ring(Float64Array)).get(k);   // v = 每秒多少 token = 输出 × 1000 ÷ 耗时(ms)
        a[4][s] = Math.round(v * ms / 1000); a[5][s] = ms;
      }
    }
    for (const x of Array.isArray(u.models) ? u.models : []) {   // 每个模型的 token 合计（页面 JSON 只有 24 小时的总数）：记在它最后一次有调用的那一格
      const s = x && last.get(x.model), tk = x && x.tokens;
      if (!(s >= 0) || !tk || typeof tk !== 'object') continue;
      const a = this.useTok.get(x.model) || this.useTok.set(x.model, ring(Float64Array)).get(x.model);
      TOK_KEYS.forEach((k, i) => { a[i][s] = round(tk[k]); });
    }
    for (const r of u.quota && typeof u.quota === 'object' && Array.isArray(u.quota.rows) ? u.quota.rows : []) {
      if (!r || typeof r.group !== 'string' || typeof r.key !== 'string' || typeof r.model !== 'string' || !r.model || this.useQuota.size >= QUOTA_MAX || !r.codes || typeof r.codes !== 'object') continue;
      const left = new Map(Object.entries(r.codes).map(([w, n]) => [w, round(n)]).filter(([w, n]) => stateName(w) && n > 0)), codes = new Map();   // 每种错误还有几次没安放
      for (const [at, cnt] of Array.isArray(r.slots) ? r.slots : []) {   // 页面 JSON 只给了每一格几次（几种错误合在一起）→ 按顺序往还剩次数的错误里记
        let n = isNum(at) && cnt > 0 ? round(cnt) : 0;
        const h = useIndexOf(at);
        if (!n || h < first) continue;
        const s = h % USE_N;
        for (const [w, rest] of left) { const take = Math.min(n, rest); if (take > 0) { (codes.get(w) || codes.set(w, new Int32Array(USE_N)).get(w))[s] += take; left.set(w, rest - take); n -= take; } if (!n) break; }
      }
      if (!codes.size) continue;
      this.useQuota.set(`${r.group}\u0000${r.key}\u0000${r.model}`, { upstream: typeof r.upstream === 'string' && r.upstream ? r.upstream : this.primaryName, group: r.group, key: r.key, relayGroup: typeof r.relayGroup === 'string' ? r.relayGroup : '', model: r.model, last: isNum(r.last) ? r.last : 0, codes, msgs: this.quotaMsgs(r.msgs) });
      info.quota++;
    }
    return info;
  }
}
export { sparse, sparseMap, useIndexOf, useZone, USE_N, USE_STEP };
