// core/model-router.mjs — 逻辑模型层：能力注册表（ModelRegistry）、统一路由规则（RouteRule 三阶段）、
// 请求历史检查（安全点 / 历史对目标模型的要求）和跨模型校验（validateSwitch）。
// 边界：只产出"约束 / 意图 / 有序的逻辑模型候选"，不选 Key、不发 HTTP、不读文件、不认识看板，也不 import 入口。
// 时间一律按北京时间（UTC+8）算，不依赖机器时区；时钟由调用方传入（now）。
// 一条规则分三步落地，分别在别的模块里做：这里产出意图，ProviderRouter 把逻辑模型展开成 provider×wire model，
// KeyPool 在每个目标里选 key，入口的 handle 负责发送。新增"什么时段、哪些会话、用哪个模型"的规则只改配置；
// 只有新的匹配字段 / 动作类型才要在本文件加一个小 handler（MATCHERS / ACTIONS）。

const MIN = 60e3, DAY = 864e5, BJ = 8 * 3600e3;
export const ALL_DAYS = Object.freeze([1, 2, 3, 4, 5, 6, 0]);              // 周一 … 周日（JS getUTCDay：0 = 周日 … 6 = 周六）
export function normalizeDays(raw, where = 'days') {
  if (raw === undefined || raw === null) return [...ALL_DAYS];
  if (!Array.isArray(raw) || !raw.length) throw Error(where + '：至少要选一天（0–6，0 = 周日）');
  const set = new Set();
  for (const x of raw) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 0 || n > 6) throw Error(where + '：weekday / days 要是 0–6 的整数（0 = 周日）');
    set.add(n);
  }
  return ALL_DAYS.filter(d => set.has(d));
}

// ---- 模型名与时间 ----
// 模型名归一：小写、去掉 [1m] 之类后缀。选路、统计、规则都用归一名字；写进请求体用原文（上游那边的写法区分大小写、后缀有意义）。
export const canon = m => String(m ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
export function parseModelRef(raw) {
  let s = String(raw ?? '').trim(), effort = '';
  const hash = s.lastIndexOf('#');
  if (hash > 0 && hash < s.length - 1) {
    effort = s.slice(hash + 1).trim().toLowerCase();
    s = s.slice(0, hash).trim();
  }
  const at = s.lastIndexOf('@');
  if (at > 0 && at < s.length - 1) {
    const left = s.slice(0, at).trim(), right = s.slice(at + 1).trim();
    return { model: canon(left), rawModel: left, provider: right, effort };
  }
  return { model: canon(s), rawModel: s, provider: '', effort };
}
export const formatModelRef = (model, provider = '', effort = '') => `${String(model ?? '')}${provider ? '@' + provider : ''}${effort ? '#' + effort : ''}`;
export const FORCE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];   // 会话强制思考级别（output_config.effort）允许的值（2026-12-25c 扩至 5 档，含 xhigh）
export function normalizeEfforts(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  for (const x of list) {
    if (typeof x !== 'string') continue;
    const v = x.trim().toLowerCase();
    if (FORCE_EFFORTS.includes(v)) seen.add(v);
  }
  return seen.size ? FORCE_EFFORTS.filter(v => seen.has(v)) : null;
}
export function mapEffort(effort, supported = FORCE_EFFORTS) {
  const e = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  const idx = FORCE_EFFORTS.indexOf(e);
  if (idx < 0) return '';
  const list = Array.isArray(supported) && supported.length ? supported : FORCE_EFFORTS;
  if (list.includes(e)) return e;
  let best = '', bestDist = Infinity, bestIdx = -1;
  for (const cand of list) {
    const ci = FORCE_EFFORTS.indexOf(cand);
    if (ci < 0) continue;
    const d = Math.abs(ci - idx);
    if (d < bestDist || (d === bestDist && ci > bestIdx)) {
      best = cand; bestDist = d; bestIdx = ci;
    }
  }
  return best;
}
// "HH:MM" → 当天第几分钟；写得不合法是 NaN
export const dayMinute = s => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s ?? '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
export const bjMinute = now => { const d = new Date(now + BJ); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
export const bjWeekday = now => new Date(now + BJ).getUTCDay();            // 0 = 周日 … 6 = 周六
const bjDayStart = now => Math.floor((now + BJ) / DAY) * DAY - BJ;          // 这一天（北京时间）0 点的时间戳
// 时间窗 { from, to }：分钟数，左闭右开 [from, to)；from === to = 全天；from > to = 跨零点。
// 旧配置的 to 是"含整分钟"的写法（08:59 = 到 08:59:59），由 legacyWindow 归一成 09:00（不含）。
export function legacyWindow(fromS, toS) {
  const from = dayMinute(fromS), to = dayMinute(toS);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw Error('invalid time window（要写成 HH:MM）');
  return { from, to: from === to ? from : (to + 1) % 1440 };
}
export function inWindow(w, now) {
  if (!w) return false;
  if (w.from === w.to) return true;                      // 全天
  const m = bjMinute(now);
  return w.from < w.to ? m >= w.from && m < w.to : m >= w.from || m < w.to;
}
// 带周几的时间窗（北京时间 UTC+8，跨零点时前半段按今天周几、后半段按前一天周几判）
export function inScheduledWindow(w, days, now) {
  if (!w) return false;
  if (!Array.isArray(days) || !days.length) return inWindow(w, now);
  const m = bjMinute(now), wd = bjWeekday(now), prevWd = (wd + 6) % 7;
  if (w.from === w.to) return days.includes(wd);
  return w.from < w.to ? days.includes(wd) && m >= w.from && m < w.to : (m >= w.from && days.includes(wd)) || (m < w.to && days.includes(prevWd));
}
// 此刻这个窗口"这一轮"是从什么时候开始的（宽限从这里算）；全天窗口没有起点，返回 null
export function windowStart(w, now) {
  if (!w || w.from === w.to) return null;
  return bjMinute(now) >= w.from ? bjDayStart(now) + w.from * MIN : bjDayStart(now) - DAY + w.from * MIN;
}
export function scheduledWindowStart(w, days, now) {
  if (!inScheduledWindow(w, days, now) || w.from === w.to) return null;
  return windowStart(w, now);
}
// 此刻在窗口里 → 这一轮什么时候结束；不在 → 下一轮什么时候开始
export function windowEnd(w, now) {
  if (!w || w.from === w.to) return Infinity;
  const m = bjMinute(now), day = bjDayStart(now);
  if (w.from < w.to) return m < w.to ? day + w.to * MIN : day + DAY + w.from * MIN;   // m >= to：这一轮已经过去，下一轮到次日 from
  return m >= w.from ? day + DAY + w.to * MIN : day + w.to * MIN;
}
export function scheduledWindowEnd(w, days, now) {
  if (!w) return now;
  if (!Array.isArray(days) || !days.length) return windowEnd(w, now);
  const day = bjDayStart(now), wd = bjWeekday(now), m = bjMinute(now);
  if (w.from === w.to) {
    if (days.length >= 7) return Infinity;
    const active = days.includes(wd);
    for (let k = 1; k <= 7; k++) if (days.includes((wd + k) % 7) !== active) return day + k * DAY;
    return Infinity;
  }
  if (inScheduledWindow(w, days, now)) return windowEnd(w, now);
  if (days.includes(wd) && m < w.from) return day + w.from * MIN;
  for (let k = 1; k <= 7; k++) if (days.includes((wd + k) % 7)) return day + k * DAY + w.from * MIN;
  return windowEnd(w, now);
}
// 多时间段：接受数组 [{ days?, from, to }, ...] 或单对象 { days?, from, to }，归一成带预编译 window 的数组（1..16 段）
export function compileWindows(raw, where = 'windows') {
  const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : null);
  if (!arr || !arr.length || arr.length > 16) throw Error(where + '：时间段必须是 1–16 段的非空数组');
  return arr.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error(`${where}[${i}]：时间段必须是对象`);
    const from = String(item.from ?? '').trim(), to = String(item.to ?? '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(from) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(to)) throw Error(`${where}[${i}]：from/to 必须写成 HH:MM`);
    const days = normalizeDays(item.days, `${where}[${i}].days`);
    return { days, from, to, window: legacyWindow(from, to) };
  });
}
export function inScheduledWindows(windows, now) {
  return Array.isArray(windows) && windows.some(w => inScheduledWindow(w.window || legacyWindow(w.from, w.to), w.days, now));
}
export function scheduledWindowsStart(windows, now) {
  if (!Array.isArray(windows)) return null;
  let best = null;
  for (const w of windows) {
    const win = w.window || legacyWindow(w.from, w.to);
    if (!inScheduledWindow(win, w.days, now)) continue;
    const st = scheduledWindowStart(win, w.days, now);
    if (st !== null && (best === null || st < best)) best = st;
  }
  return best;
}
export function scheduledWindowsEnd(windows, now) {
  if (!Array.isArray(windows) || !windows.length) return now;
  let activeMax = 0, anyActive = false, nextMin = Infinity;
  for (const w of windows) {
    const win = w.window || legacyWindow(w.from, w.to);
    const e = scheduledWindowEnd(win, w.days, now);
    if (inScheduledWindow(win, w.days, now)) { anyActive = true; if (e > activeMax) activeMax = e; }
    else if (e < nextMin) nextMin = e;
  }
  return anyActive ? activeMax : (Number.isFinite(nextMin) ? nextMin : now);
}
// 规则里写的时间窗：{ from: "23:00", toExclusive: "09:00" }，或沿用旧写法 { from: "23:00", to: "08:59" }（to 那一分钟算在内）；两种只能写一种。
// 内置规则传进来的已经是归一好的分钟数（{ from: 1380, to: 540 }），原样接受
export function ruleWindow(o, where) {
  const bad = () => Error(where + '：时间窗要写成 { "from": "HH:MM", "toExclusive": "HH:MM" }（或 { "from", "to" }，to 那一分钟算在内）');
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad();
  const minOk = n => Number.isInteger(n) && n >= 0 && n <= 1439;
  if (minOk(o.from) && minOk(o.to)) return { from: o.from, to: o.from === o.to ? o.from : o.to };
  if (minOk(o.from) && minOk(o.toExclusive)) return { from: o.from, to: o.toExclusive };
  const from = dayMinute(o.from);
  if (!Number.isFinite(from)) throw bad();
  if ((o.toExclusive === undefined) === (o.to === undefined)) throw bad();
  const end = dayMinute(o.toExclusive ?? o.to);
  if (!Number.isFinite(end)) throw bad();
  return { from, to: o.toExclusive === undefined ? (end + 1) % 1440 : end };
}

// ---- 迁移策略（2026-12-17b）----
// 一条"想把会话挪到别的模型 / 上游"的规则，对一个会话此刻该怎么切。纯函数：时钟、会话状态都由调用方传入，不发请求、不起定时器。
// 规则的 switch：{ mode, idleMinutes, forceAfterSeconds }
//   mode              prefer-safe = 尽量切（安全点才迁，不绕过任何门槛）；force = 到了强制截止就切（只越过"等安全点 / 工具循环没验证过"两道门槛，见 validateSwitch）
//   idleMinutes       整数 0 ~ 1440，默认 0。只管"已有绑定的会话"：不在途、距最后一次请求结束满这么多分钟才算可以迁（等于即满足）；新会话不等。
//                     注意是空闲时间（最后一次请求结束到现在），不是会话创建时间、也不是累计运行时间
//   forceAfterSeconds 整数 0 ~ 600 或 null，默认 null（永不强制）。从这条规则的时间窗"这一轮"的开始算（windowStart），同一条规则所有会话共用一个截止，
//                     不随请求重置；0 = 规则一生效就强制。只能写在带时间窗、mode = force 的规则上（别的规则写 null）
// 入口：hasBinding = 会话对"请求的模型"已有绑定；active = 在途请求数；lastCompleted = 最后一次请求结束的时刻；win = 规则的时间窗
// 返回 { idleMs, idleOk, idleMinutes, deadline, forcedByDeadline }：idleMs = 空闲了多久（在途 / 还没完成过请求 = null，不算空闲）；idleOk = 已有绑定的会话此刻能不能主动迁；
//      deadline = 强制截止（没有 = 0）；forcedByDeadline = mode = force 且已经到了截止
export function evaluateSwitchPolicy(rule, { now, hasBinding, active = 0, lastCompleted = 0, win = null, days = null, windows = null }) {
  const sw = rule?.switch || {}, idleMinutes = sw.idleMinutes ?? 0;
  const idleMs = !hasBinding || active > 0 || !lastCompleted ? null : Math.max(0, now - lastCompleted);
  const start = windows ? scheduledWindowsStart(windows, now) : (win ? scheduledWindowStart(win, days, now) : null);
  const deadline = typeof sw.forceAfterSeconds === 'number' && start !== null ? start + sw.forceAfterSeconds * 1000 : 0;
  return { idleMs, idleOk: !hasBinding || (idleMs !== null && idleMs >= idleMinutes * MIN), idleMinutes, deadline, forcedByDeadline: sw.mode === 'force' && deadline > 0 && now >= deadline };
}

// ---- 能力注册表 ----
// 每个"实际模型 × provider"一条。context_window / max_output_tokens 是数字才算"已知"；不掌握的字段一律 'unknown'
// （不拿客户端的声明顶替，也不把所有模型想成一样）。每条带 source / at / url：'docs' = 官方文档、'probe' = 用小请求实测、
// 'production' = 线上一直在用的行为、'unknown' = 没有依据。网关（中转 / OpenCode）前面的模型未必和官方文档一致，
// 所以这些数字只用于跨模型时的硬校验（未知 = 不允许跨模型）；实测结果和改法见 .ai-agents/relay-hub/模型能力核验.md，以 config 的 model_capabilities 为准。
const DOC = (url, extra) => ({ source: 'docs', at: '2026-12-17', url, ...extra });
const A = over => ({ thinking: 'unknown', efforts: null, vision: 'unknown', tool_use: 'unknown', parallel_tool_use: 'unknown', tool_reference: 'unknown', count_tokens: 'unknown', history_compat_group: null, midloop_verified: false, mcp_tool_use_history: 'unknown', usage: 'anthropic', ...over });
export const UNKNOWN = Object.freeze(A({ context_window: 'unknown', max_output_tokens: 'unknown', usage: 'unknown', source: 'unknown', at: '' }));
// 线上实际在用的模型。初始值来自官方文档（2026-12-17 查），没有依据的留 unknown。
export const CAPABILITIES = {
  'deepseek-v4.1-flash': { opencode: A(DOC('https://api-docs.deepseek.com/quick_start/pricing', { context_window: 1000000, max_output_tokens: 393216, thinking: 'enabled', vision: true, tool_use: true })) },
  'glm-5.4': { 'new-api': A(DOC('https://docs.bigmodel.cn/cn/guide/models/glm-5.4', { context_window: 1048576, max_output_tokens: 131072, thinking: 'forced', vision: true, tool_use: true })) },
  'glm-5.3-flash': { 'new-api': A(DOC('https://docs.z.ai/guides/vlm/glm-5.3-flash', { context_window: 1000000, max_output_tokens: 131072, thinking: 'forced', vision: true, tool_use: true })) },
  // usage = input-includes-cache：这个 provider × 模型的 input_tokens 把缓存读也算了进去（线上实测：真实中转对 kimi-k3 的流，input_tokens 报得和 cache_read_input_tokens 一样大；
  // 16h 及以前对的所有模型按"相等"猜，2026-12-17 起只对有这个依据的条目这样归一，别的按 Anthropic 的口径。别的模型也见到了就在 model_capabilities 里标上）
  'kimi-k3': { 'new-api': A(DOC('https://platform.moonshot.ai/docs/api/models-overview', { context_window: 1048576, max_output_tokens: 1048576, thinking: 'forced', vision: true, tool_use: true, usage: 'input-includes-cache' })) },
  'kimi-k3.2-flash': { 'new-api': A(DOC('https://platform.moonshot.ai/docs/api/models-overview', { context_window: 1048576, max_output_tokens: 1048576, thinking: 'forced', vision: true, tool_use: true })) },
  'minimax-m3.1-flash': { 'new-api': A(DOC('https://platform.minimax.io/docs/guides/text-generation', { context_window: 1000000, max_output_tokens: 524288, thinking: 'forced', vision: true, tool_use: true })) },
};
export const CAP_FIELDS = ['wire_model', 'context_window', 'max_output_tokens', 'thinking', 'efforts', 'vision', 'tool_use', 'parallel_tool_use', 'tool_reference', 'count_tokens', 'history_compat_group', 'midloop_verified', 'mcp_tool_use_history', 'usage', 'source', 'at'];
// 配置里的 model_capabilities：{ "模型@provider": { 字段: 值 }, … }（也接受 { "模型": { "provider": { … } } }）→ 归一成前一种
export function capOverrides(c) {
  const normCap = (label, obj) => {
    if (obj.efforts === undefined || obj.efforts === null) return obj;
    if (!Array.isArray(obj.efforts) || !obj.efforts.length || obj.efforts.some(x => typeof x !== 'string' || !FORCE_EFFORTS.includes(x.trim().toLowerCase()))) {
      throw Error('model_capabilities.' + label + '.efforts 只能是 low / medium / high / xhigh / max 组成的非空数组');
    }
    return { ...obj, efforts: normalizeEfforts(obj.efforts) };
  };
  const out = new Map();
  for (const [k, v] of Object.entries(c && typeof c === 'object' && !Array.isArray(c) ? c : {})) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('model_capabilities.' + k + ' 要是一个对象');
    const at = k.indexOf('@');
    if (at < 0) for (const [p, o] of Object.entries(v)) { if (!o || typeof o !== 'object' || Array.isArray(o)) throw Error('model_capabilities.' + k + '.' + p + ' 要是一个对象'); const key = canon(k) + '@' + p.trim(); out.set(key, normCap(key, o)); }
    else { const key = canon(k.slice(0, at)) + '@' + k.slice(at + 1).trim(); out.set(key, normCap(key, v)); }
  }
  return out;
}
export class ModelRegistry {
  // primaryId = 主站（New API）的 provider 名；upstreams = model_upstreams（各专用上游）；modelProviders = 可选的 { 模型: [有序 provider] }
  constructor({ primaryId, upstreams = {}, modelProviders = {}, overrides = new Map() }) {
    this.primaryId = primaryId;
    this.providers = new Map([[primaryId, { id: primaryId, primary: true }]]);
    for (const [name, spec] of Object.entries(upstreams)) this.providers.set(name, { id: name, spec });
    const owners = new Map();                             // 模型 → 配了它的专用上游（按配置顺序）
    for (const [name, spec] of Object.entries(upstreams)) for (const id of spec.models || []) { const m = canon(id); if (!owners.has(m)) owners.set(m, []); owners.get(m).push(name); }
    this.byModel = new Map();
    for (const [m, list] of owners) this.byModel.set(m, modelProviders[m] || list);
    for (const [m, list] of Object.entries(modelProviders)) if (!this.byModel.has(canon(m))) this.byModel.set(canon(m), list);
    this.overrides = overrides;
  }
  hasProvider(id) { return this.providers.has(id); }
  // 这个逻辑模型可以发往哪些 provider（有序）。没配专用上游的模型发主站
  providersOf(model) { return this.byModel.get(canon(model)) || [this.primaryId]; }
  dedicated(model) { return this.byModel.has(canon(model)); }
  known(model) { return Object.hasOwn(CAPABILITIES, canon(model)) || this.byModel.has(canon(model)); }
  caps(model, providerId) {
    const m = canon(model), base = CAPABILITIES[m]?.[providerId] || UNKNOWN, o = this.overrides.get(m + '@' + providerId) || {};
    const out = { ...UNKNOWN, ...base };
    for (const k of CAP_FIELDS) if (o[k] !== undefined) out[k] = o[k];
    return out;
  }
  // 一个可以发往上游的目标：逻辑模型 + provider + 上游那边的写法（wire）。专用上游按它配置里的原文；主站上"客户端要的那个模型"照客户端的原文写
  // （glm-5.4[1m] 这种后缀是客户端这边的窗口标记，原样带回上游），别的模型（兜底链上的）用自己的归一名字
  target(model, providerId, requestedRaw = '', explicit = false) {
    const m = canon(model), p = this.providers.get(providerId);
    if (!m || !p) return null;
    const spec = p.spec || {}, wm = spec.wire_models || {};
    const wire = wm[m] || (requestedRaw && canon(requestedRaw) === m ? requestedRaw : p.primary ? m : (spec.models || []).find(x => canon(x) === m)) || (explicit ? m : '');
    return wire ? { logicalModel: m, providerId, wireModel: String(wire), adapterId: spec.adapter_id || 'anthropic', caps: this.caps(m, providerId) } : null;
  }
}

// ---- 请求历史检查 ----
// 遍历真实的 messages / content blocks（不是在字节里扫 "role" 字符串），只看结构，不存内容。
// 安全点 = 最后一轮已经结束、最后一条是用户的新输入：没有消息；新会话（没有 assistant 回合，也没有 tool_use / tool_result）；或最后一条是 user、里面没有 tool_result（末端 user 带 tool_result = 还在工具循环里）。
// messages 里 role = system 的那几条（Claude Code 第一条请求的环境信息）不算历史。
// 其它情况（最后一条是 assistant、user 里还有 tool_result、结构认不出来）一律按不安全处理。activeCount = 0、空闲多久都只是辅助条件，不能当安全点。
export function inspectHistory(o) {
  const h = { ok: false, turns: 0, safe: false, why: '', toolUse: 0, toolResult: 0, openToolUse: 0, thinking: 0, signed: 0, redacted: 0, images: 0, imageMimes: [], documents: 0, toolRef: 0, mcp: 0, bytes: 0, maxTokens: 0, thinkingOff: false, tools: 0, toolChoice: '' };
  const noteImage = b => {
    h.images++;
    const mt = b && b.source && typeof b.source.media_type === 'string' ? b.source.media_type.trim().toLowerCase() : '';
    if (!h.imageMimes.includes(mt)) h.imageMimes.push(mt);
  };
  if (!o || typeof o !== 'object' || !Array.isArray(o.messages)) { h.why = '请求体不是 Anthropic Messages 格式'; return h; }
  h.ok = true;
  h.maxTokens = Number.isFinite(o.max_tokens) ? o.max_tokens : 0;
  h.thinkingOff = !!o.thinking && o.thinking.type === 'disabled';
  h.tools = Array.isArray(o.tools) ? o.tools.length : 0;
  h.toolChoice = typeof o.tool_choice === 'string' ? o.tool_choice : (o.tool_choice && typeof o.tool_choice === 'object' && typeof o.tool_choice.type === 'string' ? o.tool_choice.type : '');
  const size = s => Buffer.byteLength(typeof s === 'string' ? s : JSON.stringify(s ?? ''));
  let bytes = size(o.system ?? '') + size(o.tools ?? []);
  const ids = new Map();                                  // tool_use id → 是否已经有 tool_result
  let last = null;                                       // 最后一条"算历史"的消息（role = system 的那几条不算：Claude Code 把环境信息放在 messages 里）
  for (const m of o.messages) {
    if (m && m.role === 'system') continue;
    if (!m || typeof m !== 'object' || typeof m.role !== 'string') return fail(h, 'messages 里有认不出来的项');
    last = m;
    if (m.role === 'assistant') h.turns++;
    const c = m.content;
    if (typeof c === 'string') { bytes += Buffer.byteLength(c); continue; }
    if (!Array.isArray(c)) return fail(h, 'content 认不出来');
    for (const b of c) {
      if (!b || typeof b !== 'object') return fail(h, 'content block 认不出来');
      if (b.type === 'text') bytes += Buffer.byteLength(b.text || '');
      else if (b.type === 'tool_use') { h.toolUse++; ids.set(b.id, false); bytes += size(b.input || {}); }
      else if (b.type === 'tool_result') {
        h.toolResult++; if (ids.has(b.tool_use_id)) ids.set(b.tool_use_id, true);
        const cc = b.content;
        if (typeof cc === 'string') bytes += Buffer.byteLength(cc);
        else if (Array.isArray(cc)) for (const x of cc) { if (x && x.type === 'image') noteImage(x); else if (x && x.type === 'text') bytes += Buffer.byteLength(x.text || ''); else bytes += size(x); }
      }
      else if (b.type === 'image') noteImage(b);
      else if (b.type === 'thinking') { h.thinking++; bytes += Buffer.byteLength(b.thinking || ''); if (b.signature) { h.signed++; bytes += Buffer.byteLength(b.signature); } }
      else if (b.type === 'redacted_thinking') { h.redacted++; bytes += Buffer.byteLength(b.data || ''); }
      else if (b.type === 'document') { h.documents++; bytes += size(b); }
      else if (b.type === 'tool_reference' || b.type === 'mcp_tool_use' || b.type === 'mcp_tool_result') { h.toolRef++; if (b.type !== 'tool_reference') h.mcp++; bytes += size(b); }
      else bytes += size(b);
    }
  }
  h.bytes = bytes;
  for (const done of ids.values()) if (!done) h.openToolUse++;
  const lastBlocks = Array.isArray(last?.content) ? last.content : [];
  if (!o.messages.length || !last) { h.safe = true; h.why = '没有历史'; }
  else if (h.turns === 0 && h.toolUse === 0 && h.toolResult === 0) { h.safe = true; h.why = '还没有 assistant 回合'; }   // 新会话：模型还没说过话，没有需要接上的东西
  else if (last.role === 'user' && (typeof last.content === 'string' || !lastBlocks.some(b => b && b.type === 'tool_result'))) { h.safe = true; h.why = '上一轮已结束，最后一条是用户的新输入'; }
  else if (h.openToolUse) h.why = '还有没回结果的 tool_use';
  else h.why = '最后一条还带着 tool_result（工具循环中）';
  return h;
}
const fail = (h, why) => { h.ok = false; h.safe = false; h.why = why; return h; };
// 历史对目标模型的硬要求（跨模型时逐项核对目标的能力）
export function historyNeeds(h) {
  return { vision: h.images > 0, tools: h.toolUse > 0 || h.tools > 0, mcpToolUse: h.mcp > 0 || h.toolRef > 0, thinkingOff: h.thinkingOff, signed: h.signed > 0 };
}
// 上下文的保守估算（token）：同一个会话上一次成功请求"输入 token ÷ 请求体字节"的比例最准（历史差不多是同一份）；没有就用默认比例
// （混合中英文约 3 字节一个 token，这里按 2.5 算 = 往多估 20%）。图片按一张 1600 算（Anthropic 口径里最大的图约 1536）。
export function estimateContext(h, calib) {
  if (!h || !h.ok) return null;
  const ratio = calib && calib.input > 0 && calib.bytes > 0 ? calib.input / calib.bytes : 0.4;
  return Math.ceil(h.bytes * ratio * 1.1) + h.images * 1600;
}

// ---- 跨模型校验 ----
export const POLICIES = ['strict', 'compatible', 'aggressive'];
// 硬限制（任何模式都过不去，强制截止也过不去）：目标能力未知、超上下文 / 输出、缺视觉 / 工具、mcp_tool_use 历史目标不认、thinking 关不掉。
// 工具循环中（midLoop）另算：strict 一律不跨；其余要"验证过"——目标和来源同属一个已验证的 history_compat_group，
// 或 aggressive 且目标实测能接住别的模型留下的工具循环（midloop_verified）。没验证过的适配默认不开：宁可回明确的错误，也不把可能不兼容的历史送上去。
// forced（2026-12-17b）：命中的是 force 规则、而且已经过了它的强制截止（见 evaluateSwitchPolicy）—— 只越过"等安全点 / 没验证过"这两道门槛，
// 上面的硬限制照旧。只有夜间这类"原上游已经不准发"的规则用得到它；普通的时段分流、强制模型、兜底都不带 forced。
export function validateSwitch(o) {
  const c = o.to.caps, name = o.to.logicalModel + '@' + o.to.providerId, known = n => Number.isFinite(n) && n > 0;
  const no = (code, reason) => ({ ok: false, code, reason });
  if (!known(c.context_window) || !known(c.max_output_tokens)) return no('unknown', name + ' 的上下文 / 输出上限没有依据');
  if (o.estimate === null) return no('history', '无法估算这段历史的上下文大小');
  const estimate = o.estimate || 0, maxTokens = o.maxTokens || 0;
  if (known(c.input_limit) && estimate > c.input_limit) return no('input', `这段历史约 ${estimate} token，超过 ${name} 的输入上限 ${c.input_limit}`);
  if (estimate + maxTokens > c.context_window) return no('context', `这段历史约 ${estimate} token，加上要生成的 ${maxTokens}，超过 ${name} 的上下文 ${c.context_window}`);
  if (maxTokens > c.max_output_tokens) return no('output', `请求的 max_tokens=${maxTokens} 超过 ${name} 的输出上限 ${c.max_output_tokens}`);
  const need = o.needs || {};
  if (need.vision && c.vision !== true) return no('vision', name + ' 能不能看图没有依据');
  if (need.vision && Array.isArray(c.image_input_mimes) && Array.isArray(o.imageMimes) && o.imageMimes.some(m => !c.image_input_mimes.includes(m))) return no('vision', name + ' 不支持请求中的图片格式');
  if (need.tools && c.tool_use !== true) return no('tools', name + ' 支不支持工具调用没有依据');
  const tc = o.toolChoice || need.toolChoice;
  if (tc && Array.isArray(c.tool_choices) && !c.tool_choices.includes(tc)) return no('tool-choice', `${name} 不支持 tool_choice=${tc}`);
  if (need.mcpToolUse && c.mcp_tool_use_history !== true) return no('tool-reference', '历史里有 mcp_tool_use / tool_reference 块，' + name + ' 认不认没有依据');
  if (need.thinkingOff && c.thinking === 'forced') return no('thinking', '请求里关了 thinking，而 ' + name + ' 的 thinking 关不掉');
  if (o.midLoop && !o.forced) {
    if (o.policy === 'strict') return no('strict', '当前是 strict 模式：工具循环不跨模型');
    const same = !!c.history_compat_group && c.history_compat_group === o.from?.caps?.history_compat_group;
    if (!same && !(o.policy === 'aggressive' && c.midloop_verified === true)) return no('history', `工具循环还没结束，而 ${o.from ? o.from.logicalModel + ' → ' : ''}${o.to.logicalModel} 的中途切换没有验证过`);
  }
  return { ok: true };
}

// ---- 统一路由规则 ----
// RouteRule = { id, enabled, priority, phase, match, action, switch }。phase 只有 constraint / intent / fallback；priority 大的先，同级保持配置顺序。
// match 的字段之间是 AND、字段里的值是 OR；failureKinds 只在 fallback 阶段有意义。时间一律北京时间、左闭右开、可跨零点。
export const PHASES = ['constraint', 'intent', 'fallback'];
export const FLASH = 'deepseek-v4.1-flash', GLM = 'glm-5.4';
export const STATES = ['no-session', 'new', 'established', 'bound', 'safe-point', 'mid-loop', 'idle', 'idle-safe', 'peak-bound', 'peak-return', 'night-migrated', 'unknown-history'];
const HISTORY_STATES = ['new', 'established', 'safe-point', 'mid-loop', 'idle-safe'];
export const MATCHERS = {
  logicalModels: (v, ctx) => v.includes(ctx.requested) || (!!ctx.binding && v.includes(ctx.binding.model)),
  requestedAliases: (v, ctx) => v.includes(String(ctx.requestedRaw || '')),
  originalProviderIds: (v, ctx) => !!ctx.binding && v.includes(ctx.binding.providerId),
  weekday: (v, ctx) => v.includes(ctx.weekday),
  timeWindows: (v, ctx) => v.some(w => inWindow(w, ctx.now)),
  scheduledWindows: (v, ctx) => inScheduledWindows(v, ctx.now),
  sourceProviders: (v, ctx) => v.includes(ctx.sourceProvider),
  sessionState: (v, ctx) => v.some(s => ctx.states.has(s)),
  forcePresent: (v, ctx) => v === !!ctx.force,
  idleMinutes: (v, ctx) => ctx.idleMinutes !== null && ctx.idleMinutes >= v.min && ctx.idleMinutes <= v.max,
  failureKinds: (v, ctx) => !ctx.failureKinds || v.includes('any') || [...ctx.failureKinds].some(k => v.includes(k)),
};
const ACTIONS = ['restrictProviders', 'preferModel', 'keepBinding', 'useForcedModel', 'useRequestedModel', 'appendFallback'];
const list = (v, what) => { const a = (Array.isArray(v) ? v : [v]).map(x => typeof x === 'string' ? x.trim() : x); if (!a.length || a.some(x => x === '' || x === null || x === undefined)) throw Error(what + ' 不能是空的，也不能有空白项'); return a; };

// 内置规则（实施计划 3.5.2 + 2026-12-17 收口计划 §3.1）。旧字段（night_opencode_*、claude_session_*、fallbacks、model_upstreams）只在这里编译一次；
// 配置里的 routing_rules 按 id 归并覆盖（不能删除，requested-model 不能停用），也可以加新 id 的规则。
// 优先级（同一个阶段里大的先）：1000 夜间强制切换上游 → 900 高峰期模型分流 → 800 手动指定 → 700 已有会话绑定 → 0 原始请求模型。
// 以后加"什么时段、哪些会话、用哪个模型、等多久再强制"的规则只改配置（priority + match + switch），不改这里的代码。
export function builtinRules(c, { nightWindow, nightDays = ALL_DAYS, nightProviders, nightModel, grace, scheduleSwitches = [], allProviders = [] }) {
  const g = grace ?? c.night_switch_grace_seconds ?? 300, on = c.night_opencode_enabled !== false && nightProviders.length > 0, routingOn = !!c.claude_session_routing;
  const daysN = normalizeDays(nightDays, 'night_opencode_days');
  const nightSwitch = { mode: 'force', idleMinutes: 0, forceAfterSeconds: g };   // 夜间两条规则共用同一个截止（compile 保证只有这一个值）
  const hasSchedules = Array.isArray(scheduleSwitches) && scheduleSwitches.length > 0;
  const schedRules = [];
  if (hasSchedules) {
    for (const item of scheduleSwitches) {
      const wins = compileWindows(item.windows || [{ days: item.days, from: item.from, to: item.to }], 'schedule_switches.' + item.id);
      const graceSec = item.switch_mode === 'safe' ? null : item.switch_mode === 'immediate' ? 0 : (item.max_wait_seconds ?? 300);
      if (item.restrict_source && item.from_provider) {
        const allowIds = (allProviders.length ? allProviders : ['opencode']).filter(p => p !== item.from_provider);
        if (allowIds.length) {
          schedRules.push({
            id: 'sched-limit-' + item.id,
            phase: 'constraint',
            priority: 950,
            enabled: item.enabled !== false,
            match: { scheduledWindows: wins },
            action: { type: 'restrictProviders', providerIds: allowIds },
            switch: { mode: 'force', idleMinutes: 0, forceAfterSeconds: graceSec ?? 0 },
          });
        }
      }
      schedRules.push({
        id: 'sched-' + item.id,
        phase: 'intent',
        priority: 900,
        enabled: item.enabled !== false,
        isScheduleSwitch: true,
        restrictSource: !!item.restrict_source,
        match: {
          ...(item.from_models.includes('*') ? {} : { logicalModels: item.from_models.map(canon) }),
          ...(item.from_provider ? { sourceProviders: [item.from_provider] } : {}),
          scheduledWindows: wins,
        },
        action: {
          type: 'preferModel',
          model: canon(item.to_model),
          ...(item.to_provider ? { provider: item.to_provider } : {}),
          ...(item.effort ? { effort: item.effort } : {}),
        },
        switch: {
          mode: item.switch_mode === 'safe' ? 'prefer-safe' : 'force',
          idleMinutes: item.switch_mode === 'immediate' ? 0 : (item.idle_minutes ?? 0),
          forceAfterSeconds: graceSec,
        },
      });
    }
  }
  return [
    { id: 'night-limit', phase: 'constraint', priority: 1000, enabled: on, match: { weekday: [...daysN], timeWindows: [nightWindow] }, action: { type: 'restrictProviders', providerIds: nightProviders }, switch: { ...nightSwitch } },
    { id: 'night-switch', phase: 'intent', priority: 1000, enabled: on, match: { weekday: [...daysN], timeWindows: [nightWindow] }, action: { type: 'preferModel', model: nightModel, whenUnavailable: true }, switch: { ...nightSwitch } },
    ...schedRules,
    // 高峰期（工作日 09:00–12:00、14:00–18:00）把 DeepSeek Flash 会话分到 GLM-5.4。配置了通用 schedule_switches 时自动让位停用
    { id: 'weekday-peak', phase: 'intent', priority: 900, enabled: routingOn && !hasSchedules, match: { logicalModels: [FLASH], weekday: [1, 2, 3, 4, 5], timeWindows: [{ from: 9 * 60, to: 12 * 60 }, { from: 14 * 60, to: 18 * 60 }], sessionState: ['new', 'idle-safe', 'peak-return'] }, action: { type: 'preferModel', model: GLM }, switch: { mode: 'prefer-safe', idleMinutes: c.claude_session_idle_minutes ?? 10, forceAfterSeconds: null } },
    { id: 'manual-force', phase: 'intent', priority: 800, enabled: c.claude_session_force !== false, match: { forcePresent: true }, action: { type: 'useForcedModel' }, switch: {} },
    { id: 'existing-binding', phase: 'intent', priority: 700, enabled: true, match: { sessionState: ['bound'] }, action: { type: 'keepBinding' }, switch: {} },
    { id: 'requested-model', phase: 'intent', priority: 0, enabled: true, match: {}, action: { type: 'useRequestedModel' }, switch: {} },
    { id: 'same-model-failover', phase: 'fallback', priority: 900, enabled: true, match: {}, action: { type: 'appendFallback', sameModel: true }, switch: {} },
    // peak-glm-exhausted：2026-12-17b 起停用。它让"被时段分流到 GLM 的会话在 GLM 全池额度耗尽时退回 Flash"；现在分流的 GLM 和直接请求的 GLM 走同一条兜底链（fallbacks 里给 glm-5.4 写的），
    // 不再偷偷退回 DeepSeek。规则留在表里只是为了老配置里按 id 写的 routing_rules 覆盖照样能编译（enabled 不写就是停用）
    { id: 'peak-glm-exhausted', phase: 'fallback', priority: 800, enabled: false, match: { logicalModels: [GLM], sessionState: ['peak-bound'], failureKinds: ['exhausted'] }, action: { type: 'appendFallback', models: [FLASH] }, switch: {} },
    { id: 'configured-model-chain', phase: 'fallback', priority: 700, enabled: true, match: { failureKinds: ['any'] }, action: { type: 'appendFallback', chain: true }, switch: {} },
  ];
}
// 归并 + 校验一整份规则 → { constraint, intent, fallback }（各按 priority 降序、同级保持配置顺序）。任何一处不合法都抛错，调用方保留旧快照。
export function compileRules(builtins, overrides, registry) {
  const rules = builtins.map(r => ({ ...r, match: { ...r.match }, action: { ...r.action }, switch: { ...r.switch } })), seen = new Set();
  for (const o of Array.isArray(overrides) ? overrides : []) {
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.id !== 'string' || !/^[\w-]{1,40}$/.test(o.id)) throw Error('routing_rules 里每一条都要带 id（字母、数字、_、-，最长 40 个字符）');
    if (seen.has(o.id)) throw Error('routing_rules 里 id 重复了：' + o.id);
    seen.add(o.id);
    if (o.match !== undefined && (!o.match || typeof o.match !== 'object' || Array.isArray(o.match))) throw Error('routing_rules.' + o.id + '：match 要是一个对象');
    if (o.action !== undefined && (!o.action || typeof o.action !== 'object' || Array.isArray(o.action))) throw Error('routing_rules.' + o.id + '：action 要是一个对象');
    if (o.switch !== undefined && (!o.switch || typeof o.switch !== 'object' || Array.isArray(o.switch))) throw Error('routing_rules.' + o.id + '：switch 要是一个对象');
    const base = rules.find(r => r.id === o.id);
    const r = base ? { ...base, match: { ...base.match }, action: { ...base.action }, switch: { ...base.switch }, isScheduleSwitch: !!base.isScheduleSwitch, restrictSource: !!base.restrictSource }
      : { id: o.id, phase: o.phase, priority: o.priority ?? 0, enabled: o.enabled ?? true, isScheduleSwitch: !!o.isScheduleSwitch, restrictSource: !!o.restrictSource, match: {}, action: {}, switch: { mode: 'prefer-safe' } };
    for (const k of ['priority', 'enabled']) if (o[k] !== undefined) r[k] = o[k];
    if (o.phase !== undefined) r.phase = o.phase;
    Object.assign(r.match, o.match || {}); Object.assign(r.action, o.action || {}); Object.assign(r.switch, o.switch || {});
    if (base) rules[rules.indexOf(base)] = r; else rules.push(r);
  }
  const out = { constraint: [], intent: [], fallback: [] };
  for (const r of rules) {
    const where = 'routing_rules.' + r.id, a = r.action;
    if (r.id === 'requested-model' && r.enabled === false) throw Error(where + '：默认规则不能停用');
    if (!PHASES.includes(r.phase)) throw Error(where + '：phase 只能是 constraint / intent / fallback');
    if (!Number.isFinite(r.priority)) throw Error(where + '：priority 要是一个数');
    if (typeof r.enabled !== 'boolean') throw Error(where + '：enabled 要是 true 或 false');
    if (!r.enabled) { out[r.phase].push({ ...r, match: { ...r.match }, action: a, switch: { mode: 'prefer-safe', idleMinutes: 0, forceAfterSeconds: null, ...r.switch } }); continue; }   // 停用的规则只列出来（页面 / 健康检查要显示它停着），不参与评估，也不深究内容（比如夜间 provider 一个都没配时的空名单）
    if (!ACTIONS.includes(a?.type)) throw Error(where + '：action.type 只能是 ' + ACTIONS.join(' / '));
    const m = {};
    for (const [k, v] of Object.entries(r.match)) {
      if (!MATCHERS[k]) throw Error(where + '：不认识匹配字段 ' + k + '（只能用 ' + Object.keys(MATCHERS).join('、') + '）');
      if (k === 'timeWindows') m[k] = (Array.isArray(v) ? v : [v]).map(w => ruleWindow(w, where));
      else if (k === 'scheduledWindows') m[k] = compileWindows(v, where + '.scheduledWindows');
      else if (k === 'sourceProviders') { m[k] = list(v, where + '.sourceProviders'); if (m[k].some(x => typeof x !== 'string')) throw Error(where + '：sourceProviders 要是由上游名组成的数组'); }
      else if (k === 'weekday') { m[k] = list(v, where + '.weekday').map(Number); if (m[k].some(n => !Number.isInteger(n) || n < 0 || n > 6)) throw Error(where + '：weekday 要是 0 ~ 6（0 = 周日）'); }
      else if (k === 'sessionState') { m[k] = list(v, where + '.sessionState'); if (m[k].some(s => !STATES.includes(s))) throw Error(where + '：sessionState 只能是 ' + STATES.join('、')); }
      else if (k === 'idleMinutes') { if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error(where + '：idleMinutes 要写成 { "min": 10 } 或 { "max": 30 }'); m[k] = { min: v.min ?? 0, max: v.max ?? Infinity }; }
      else if (k === 'forcePresent') { if (typeof v !== 'boolean') throw Error(where + '：forcePresent 要是 true / false'); m[k] = v; }
      else { m[k] = list(v, where + '.' + k); if (m[k].some(x => typeof x !== 'string')) throw Error(where + '：' + k + ' 要是由名字组成的数组'); m[k] = m[k].map(x => k === 'logicalModels' ? canon(x) : x); }
    }
    const models = (a.models === undefined ? [] : list(a.models, where + '.action.models')).map(canon);
    if (models.includes('go-free-chat') || (m.logicalModels || []).includes('go-free-chat') || canon(a.model || '') === 'go-free-chat')
      throw Error(where + '：go-free-chat 只允许直接调用');
    if (models.includes('go-free')) {
      if (r.phase !== 'fallback' || a.type !== 'appendFallback') throw Error(where + '：go-free 只能出现在 fallback 阶段的 appendFallback.models 里');
      if (a.chain || a.sameModel) throw Error(where + '：appendFallback 包含 go-free 时不能同时写 chain 或 sameModel');
      if (models.filter(x => x === 'go-free').length > 1) throw Error(where + '：action.models 里 go-free 重复了');
    }
    if ((m.logicalModels || []).includes('go-free')) throw Error(where + '：match.logicalModels 不能包含 go-free');
    if (a.model !== undefined && canon(a.model) === 'go-free') throw Error(where + '：action.model 不能是 go-free');
    if (a.providerIds !== undefined) { a.providerIds = list(a.providerIds, where + '.action.providerIds'); for (const p of a.providerIds) if (!registry.hasProvider(p)) throw Error(where + '：没有叫 ' + p + ' 的 provider'); }
    for (const x of [...models, ...(a.model !== undefined ? [canon(a.model)] : [])]) {
      if (x === 'go-free') continue;
      if (!registry.known(x)) throw Error(where + '：不认识模型 ' + x + '（能力注册表和 provider 配置里都没有它）');
    }
    if (a.type === 'preferModel' && !a.model) throw Error(where + '：preferModel 要带 model');
    if (a.provider !== undefined && a.provider !== null && a.provider !== '') {
      const pv = String(a.provider).trim();
      if (!registry.hasProvider(pv)) throw Error(where + '：没有叫 ' + pv + ' 的 provider');
      a.provider = pv;
    } else if (a.provider === '' || a.provider === null) delete a.provider;
    if (a.effort !== undefined && a.effort !== null && a.effort !== '') {
      const ef = typeof a.effort === 'string' ? a.effort.trim().toLowerCase() : '';
      if (!FORCE_EFFORTS.includes(ef)) throw Error(where + '：action.effort 只能是 ' + FORCE_EFFORTS.join(' / '));
      a.effort = ef;
    } else if (a.effort === '' || a.effort === null) delete a.effort;
    if (a.type === 'restrictProviders' && !(a.providerIds || []).length) throw Error(where + '：restrictProviders 的 providerIds 不能是空的');
    if (a.type === 'appendFallback' && !(a.chain || a.sameModel || models.length)) throw Error(where + '：appendFallback 要带 models（或 chain / sameModel）');
    if (a.chain !== undefined && a.chain !== true) throw Error(where + '：chain 只能写 true');
    if (a.whenUnavailable !== undefined && typeof a.whenUnavailable !== 'boolean') throw Error(where + '：whenUnavailable 要是 true / false');
    // ---- switch 归一成 { mode, idleMinutes?, forceAfterSeconds }（含义见 evaluateSwitchPolicy；旧写法 graceSeconds 就是 forceAfterSeconds）----
    const sw = r.switch, timed = (m.timeWindows || []).length > 0 || (m.scheduledWindows || []).length > 0, nightRule = r.id === 'night-limit' || r.id === 'night-switch';
    const legacy = sw.forceAfterSeconds === undefined && sw.graceSeconds !== undefined;
    const forceAfter = legacy ? sw.graceSeconds : sw.forceAfterSeconds, mode = sw.mode ?? 'prefer-safe';
    const maxForce = nightRule ? 600 : 3600;
    if (sw.mode !== undefined && !['prefer-safe', 'force'].includes(sw.mode)) throw Error(where + '：switch.mode 只能是 prefer-safe / force');
    if (sw.idleMinutes !== undefined && !(Number.isInteger(sw.idleMinutes) && sw.idleMinutes >= 0 && sw.idleMinutes <= 1440)) throw Error(where + '：switch.idleMinutes 要是 0 ~ 1440 之间的整数（分钟）');
    if (forceAfter !== undefined && forceAfter !== null && !(Number.isInteger(forceAfter) && forceAfter >= 0 && forceAfter <= maxForce)) throw Error(where + (legacy ? `：switch.graceSeconds 要是 0 ~ ${maxForce} 之间的整数（就是 forceAfterSeconds），或者 null` : `：switch.forceAfterSeconds 要是 0 ~ ${maxForce} 之间的整数，或者 null（不强制）`));
    if (forceAfter !== undefined && forceAfter !== null && (!timed || mode !== 'force')) throw Error(where + '：switch.forceAfterSeconds 只能写在带时间窗、switch.mode = force 的规则上（截止从时间窗开始算，不从会话开始算）；别的规则不写，或者写 null');
    if (nightRule && (!timed || mode !== 'force' || forceAfter === null || forceAfter === undefined)) throw Error(where + '：夜间规则要带时间窗、switch.mode = force，switch.forceAfterSeconds 是 0 ~ 600 之间的数（夜间必须有一个硬截止，不接受 null）');
    const switchN = { mode, idleMinutes: sw.idleMinutes ?? 0, forceAfterSeconds: forceAfter === undefined ? null : forceAfter };
    out[r.phase].push({ ...r, match: m, action: a, switch: switchN });
  }
  for (const ph of PHASES) out[ph].sort((x, y) => y.priority - x.priority);
  return out;
}

// ---- 夜间硬约束（2026-12-17e）----
// 夜间两条规则是成对的：night-limit（约束：这段时间只允许发往哪些 provider）和 night-switch（意图：到了截止就改发夜间模型）。硬约束只有一份 ——
// 时间窗、允许的 provider、强制截止都只从编译后的 night-limit 规则里读。规则评估（ModelRouter.evaluate）和发送前的准入复核
//（ProviderRouter.checkAdmission）用的是这一份，不存在"规则里改了时间窗 / provider、准入还按旧字段"的情况。
// overrides = 配置里 routing_rules 那几条按 id 的覆盖。夜间规则只接受改这几样（别的写法会让"规则评估"和"发送前准入"对不上，整份拒绝）：
//   enabled；match.timeWindows（只能有一个）；night-limit 的 action.providerIds / type、night-switch 的 action.model / whenUnavailable / type；switch 的截止和 mode
// fallback = 夜间规则没启用时给页面显示的那一份（按旧字段 night_opencode_* / night_providers / night_model 算的）
export function nightConstraint(rules, overrides, fallback) {
  const bad = why => Error('routing_rules：夜间规则' + why);
  for (const o of Array.isArray(overrides) ? overrides : []) {
    if (!o || (o.id !== 'night-limit' && o.id !== 'night-switch')) continue;
    const limit = o.id === 'night-limit';
    for (const k of Object.keys(o)) if (!['id', 'enabled', 'match', 'action', 'switch'].includes(k)) throw bad(o.id + ' 的 ' + k + ' 不能改（夜间规则只能改 enabled、match.timeWindows、action、switch）');
    for (const k of Object.keys(o.match || {})) if (k !== 'timeWindows' && k !== 'weekday') throw bad('只能按时间窗和周几匹配（' + o.id + '.match 里不能写 ' + k + '）');
    for (const [k, v] of Object.entries(o.action || {})) {
      const want = limit ? 'restrictProviders' : 'preferModel';
      if (k === 'type' ? v !== want : !(limit ? ['providerIds'] : ['model', 'whenUnavailable']).includes(k)) throw bad(o.id + ' 的 action.' + k + (k === 'type' ? ' 只能是 ' + want : ' 不能写（只认 ' + (limit ? 'providerIds' : 'model / whenUnavailable') + '）'));
    }
    for (const k of Object.keys(o.switch || {})) if (!['forceAfterSeconds', 'graceSeconds', 'mode'].includes(k)) throw bad(o.id + ' 的 switch.' + k + ' 不能写（夜间规则的截止只有 forceAfterSeconds）');
  }
  for (const ph of PHASES) for (const r of rules[ph]) if ((r.id === 'night-limit' || r.id === 'night-switch') && r.phase !== (r.id === 'night-limit' ? 'constraint' : 'intent')) throw bad(r.id + ' 的 phase 不能改');
  const limit = rules.constraint.find(r => r.id === 'night-limit'), sw = rules.intent.find(r => r.id === 'night-switch');
  if (!limit?.enabled) return { ...fallback, days: fallback.days ? normalizeDays(fallback.days) : [...ALL_DAYS], on: false };
  if (limit.match.timeWindows.length !== 1) throw bad('只能有一个时间窗');
  const w = limit.match.timeWindows[0], days = limit.match.weekday ? normalizeDays(limit.match.weekday) : [...ALL_DAYS];
  if (sw?.enabled) {
    if (sw.match.timeWindows.length !== 1 || sw.match.timeWindows[0].from !== w.from || sw.match.timeWindows[0].to !== w.to) throw bad(' night-limit 和 night-switch 的时间窗要写成一样');
    const swDays = sw.match.weekday ? normalizeDays(sw.match.weekday) : [...ALL_DAYS];
    if (JSON.stringify(swDays) !== JSON.stringify(days)) throw bad(' night-limit 和 night-switch 的周几要写成一样');
  }
  const g = limit.switch.forceAfterSeconds, hm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');   // hm = 给页面显示的时段（to 那一分钟算在内，同旧字段的写法）
  return { on: true, window: w, days, providers: [...limit.action.providerIds], model: sw?.action.model || fallback.model, graceMs: g * 1000, forceAfterSeconds: g, hm: [hm(w.from), hm((w.to + 1439) % 1440)] };
}

export class ModelRouter {
  // registry = ModelRegistry；setSnapshot 换上编译好的规则和策略（热加载后整份替换，进行中的请求继续用它开始时那一份）
  constructor({ registry }) { this.registry = registry; this.snapshot = null; }
  setSnapshot(snap) { this.snapshot = snap; }
  nightActive(now, snap = this.snapshot) { return !!snap?.night?.on && inScheduledWindow(snap.night.window, snap.night.days, now); }

  // ctx = { now, requested, requestedRaw, session（SessionStore 里的记录；没有就 null）, hasSession, force, count, noHistory,
  //         modelExhausted(model, now), loadHistory(): Promise<解析后的请求体|null> }
  // 返回 RouteDecision。只有需要看历史时（要跨模型、判断是不是安全点 / 新会话）才调用 loadHistory 解析请求体，普通同模型请求不解析。
  async resolveIntent(ctx) {
    let d = this.evaluate(ctx, null);
    if (d.needHistory && !ctx.noHistory) { const o = await ctx.loadHistory(); if (o) d = this.evaluate(ctx, inspectHistory(o)); else d = this.evaluate(ctx, inspectHistory(null)); }   // 读不出请求体：按"认不出历史"评估（不能证明是安全点，就不跨模型）
    // 不是夜间硬规则的跨模型意图（时段分流、手动强制、别的 preferModel 规则）是"尽量切"：这段历史过不了跨模型的硬校验（工具循环中且没验证过、
    // 上下文 / 输出超限…）就退回原来的绑定 / 请求的模型，等下一个安全点再切，不报错。夜间规则不在这里让步（该拒的由 handle 按策略回 400）
    const waits = why => why === 'history' || why === 'strict';   // 值得等安全点的原因只有这两种；别的（目标能力没有依据、超上下文 / 输出、缺视觉 / 工具…）等也没用，不在这里让步 —— 由 handle 按策略回明确的 400
    if (d.crossModel && d.history && !d.nightApplied && !d.forcedByDeadline && !d.forceImmediate && !this.switchOk(ctx, d) && waits(this.switchWhy)) {
      const ruleId = d.intentRuleId, reason = this.switchWhy;
      d = this.evaluate({ ...ctx, skip: ruleId }, d.history);
      d.deferred = { ruleId, reason };
    }
    d.needHistory = false;
    return d;
  }
  // 这次跨模型按策略和能力能不能做（和 handle 发送前的 crossCheck 是同一个函数）。结果里的原因留在 this.switchWhy
  resolveGoIntent(ctx) {
    const snap = this.snapshot, now = ctx.now;
    let allowed = null, deadline = 0;
    const constraintRuleIds = [];
    const base = { ...ctx, now, binding: null, force: null, weekday: bjWeekday(now), states: new Set(ctx.hasSession ? ['safe-point'] : ['no-session']), idleMinutes: null, idleMs: null, active: 0, lastCompleted: 0, failureKinds: null };
    for (const r of snap.rules.constraint) {
      if (!r.enabled || !this.matches(r, base)) continue;
      constraintRuleIds.push(r.id);
      const ids = r.action.providerIds, start = windowStart(r.match.timeWindows?.[0], now);
      allowed = allowed ? allowed.filter(p => ids.includes(p)) : [...ids];
      if (r.switch.forceAfterSeconds > 0 && start !== null) deadline = deadline ? Math.min(deadline, start + r.switch.forceAfterSeconds * 1000) : start + r.switch.forceAfterSeconds * 1000;
    }
    const providerAllowed = !allowed || allowed.includes(ctx.providerId || 'opencode');
    return {
      generation: snap.generation,
      matchedRuleIds: [...constraintRuleIds],
      constraintRuleIds,
      intentRuleId: ctx.mode === 'pool' ? 'go-free-direct' : 'go-free-pinned',
      reason: '',
      requested: ctx.requested,
      requestedRaw: ctx.requestedRaw || '',
      policy: snap.policy,
      intentModel: ctx.mode === 'pool' ? ctx.requested : ctx.pinnedId,
      currentModel: ctx.binding?.model || ctx.requested,
      fromModel: ctx.binding?.model || ctx.requested,
      orderedModels: [],
      fallbacks: [],
      allowedProviders: allowed,
      providerAllowed,
      grace: null,
      pendingSwitch: null,
      deadline,
      night: 0,
      nightApplied: false,
      nightKept: false,
      forced: '',
      recordRequested: ctx.requested,
      crossModel: false,
      restore: false,
      restorePending: false,
      restoreTarget: null,
      nightRestore: null,
      needHistory: false,
      history: ctx.history || null,
      midLoop: !!(ctx.history && !ctx.history.safe),
      intentSwitchMode: 'prefer-safe',
      forcedByDeadline: false,
      switchPolicy: null,
      goMode: ctx.mode,
      pinnedId: ctx.pinnedId || '',
    };
  }
  switchOk(ctx, d) {
    const reg = this.registry, h = d.history, s = ctx.hasSession ? ctx.session : null, bound = s?.bindings.get(canon(ctx.requested)) || null;
    if (d.intentModel === 'go-free') {
      if (!ctx.count && h && !h.safe && !d.forceImmediate) {
        this.switchWhy = this.snapshot.policy === 'strict' ? 'strict' : 'history';
        return false;
      }
      this.switchWhy = '';
      return true;
    }
    const prov = m => (bound && bound.model === m ? bound.providerId : reg.providersOf(m)[0]), toProv = d.intentProvider || prov(d.intentModel), fromProv = prov(d.fromModel), count = !!ctx.count;
    const needs = count ? {} : { ...historyNeeds(h) };   // 会话强制了思考级别时发送前会把 thinking 改成 adaptive（disabled 不再成立），别再用"请求里关了 thinking"拦跨模型
    if ((ctx.force && FORCE_EFFORTS.includes(ctx.force.effort)) || (d.intentEffort && FORCE_EFFORTS.includes(d.intentEffort))) needs.thinkingOff = false;
    const v = validateSwitch({ to: { logicalModel: d.intentModel, providerId: toProv, caps: reg.caps(d.intentModel, toProv) },
      from: { logicalModel: d.fromModel, providerId: fromProv, caps: reg.caps(d.fromModel, fromProv) }, policy: this.snapshot.policy, forced: !!(d.forcedByDeadline || d.forceImmediate),
      midLoop: !count && !!h && !h.safe, estimate: count ? 0 : estimateContext(h, s?.stats) || 0, maxTokens: count ? 0 : h.maxTokens, needs, toolChoice: count ? '' : (h?.toolChoice || ''), imageMimes: count ? [] : (h?.imageMimes || []) });
    this.switchWhy = v.ok ? '' : v.code;
    return v.ok;
  }
  evaluate(ctx, h) {
    const snap = this.snapshot, now = ctx.now, reg = this.registry, force = ctx.force || null;
    const d = { generation: snap.generation, matchedRuleIds: [], constraintRuleIds: [], intentRuleId: '', reason: '', requested: ctx.requested, requestedRaw: ctx.requestedRaw || '', policy: snap.policy,
      intentModel: ctx.requested, intentProvider: '', intentEffort: '', currentModel: ctx.requested, orderedModels: [], orderedTargets: [], fallbacks: [], allowedProviders: null, grace: null, pendingSwitch: null, deadline: 0,
      night: 0, nightApplied: false, nightKept: false, forced: force ? force.model : '', recordRequested: ctx.requested, crossModel: false, restore: false,
      restorePending: false, restoreTarget: null, nightRestore: null,
      needHistory: false, history: h || null, midLoop: false, intentSwitchMode: 'prefer-safe', forcedByDeadline: false, switchPolicy: null, forceFallbackDisabled: false, forceHasConfiguredChain: false, forceImmediate: false };
    const s = ctx.hasSession ? ctx.session : null;
    const bindingOf = m => (s && m ? s.bindings.get(canon(m)) : null) || null;
    const actualBinding = bindingOf(ctx.requested);        // 这个 requested 最后一次已确认的实际应答绑定（模型 / provider）；fromModel 与历史来源只认它
    let binding = actualBinding;                           // 参与规则匹配 / 意图的绑定；夜间结束后在安全点可临时换成恢复目标（只影响意图，不改历史来源）
    const isNestedFreeActual = actualBinding?.via === 'go-free';
    const outerParent = isNestedFreeActual ? (actualBinding.parentIntent || ctx.requested) : '';
    const outerHasGoFree = () => {
      if (!isNestedFreeActual) return false;
      if (force && canon(force.model) === 'go-free') return true;
      if ((snap.fallbacks[outerParent] || []).some(m => canon(m) === 'go-free')) return true;
      for (const r of snap.rules.fallback) {
        if (!r.enabled || r.action?.type !== 'appendFallback') continue;
        const ms = r.action.models || [];
        if (!ms.some(m => canon(m) === 'go-free')) continue;
        if (!r.match.logicalModels || r.match.logicalModels.includes(canon(outerParent))) return true;
      }
      return false;
    };
    if (isNestedFreeActual && !ctx.count && !h) d.needHistory = true;
    const idleMs = s && !s.active && s.lastCompleted ? Math.max(0, now - s.lastCompleted) : null, idleMin = idleMs === null ? null : Math.floor(idleMs / MIN);   // 空闲 = 最后一次请求结束到现在（在途的不算）。够不够按每条规则自己的 switch.idleMinutes 算，见 matches
    const night = this.nightActive(now);
    const st = new Set();
    if (!ctx.hasSession) st.add('no-session');
    if (actualBinding) st.add('bound');
    const hist = (state, rule) => {                                 // 一个和"历史"有关的会话状态此刻是否可能出现（可能才需要解析请求体去看）
      if (state === 'new') return ctx.hasSession && !binding;
      if (state === 'established') return ctx.hasSession && !!binding;
      if (state === 'idle-safe') return !!binding && idleMs !== null && idleMs >= (rule?.switch?.idleMinutes ?? 0) * MIN;
      if (state === 'peak-return') return !!binding?.want && binding.by === 'weekday-peak';
      return state === 'safe-point' || state === 'mid-loop';
    };
    if (h?.ok) st.add(h.turns > 0 ? 'established' : 'new');
    if (actualBinding?.by === 'weekday-peak' && actualBinding.want && actualBinding.want !== actualBinding.model) st.add('peak-return');   // 时段分流想要的模型全池限额、暂时由兜底模型在答：到安全点就回去
    // 夜间迁移过的会话：窗口结束后只在正常安全点尝试恢复原来的意图；工具循环中继续实际绑定，恢复目标不当作历史来源
    const restoreRec = !night && actualBinding?.restore ? actualBinding.restore : null;
    let restoreEligible = false;
    if (restoreRec) {
      d.restorePending = true;
      if (!h) d.needHistory = true;
      else if (h.safe) {
        restoreEligible = true; d.restore = true;
        d.restoreTarget = { model: restoreRec.model, providerId: restoreRec.providerId, keyTail: restoreRec.keyTail || '', group: restoreRec.group || '', since: restoreRec.since || 0, by: restoreRec.by || '', want: restoreRec.want || '', trusted: !!restoreRec.trusted, confirmed: !!restoreRec.confirmed };
        binding = { forModel: ctx.requested, model: restoreRec.model, providerId: restoreRec.providerId, keyId: '', keyTail: restoreRec.keyTail || '', group: restoreRec.group || '', since: restoreRec.since || 0, by: restoreRec.by || '', want: restoreRec.want || '', trusted: false, lastOk: 0, gen: 0 };
      } else st.add('night-migrated');
    }
    const isOverflowBound = actualBinding?.by === 'concurrent-overflow' && !!actualBinding.want;
    const overflowIdleMs = snap.concOverflowIdleMs ?? 5 * MIN;
    const overflowIdleOk = isOverflowBound && !ctx.count && idleMs !== null && idleMs >= overflowIdleMs;
    const overflowOriginBusy = overflowIdleOk && !(s?.priority > 0) && typeof ctx.modelAtCeiling === 'function' && !!ctx.modelAtCeiling(actualBinding.want, now);
    const overflowNeedHistory = overflowIdleOk && !overflowOriginBusy;
    if (overflowNeedHistory && !h) d.needHistory = true;
    const overflowReturn = overflowNeedHistory && !!h && h.safe;
    if (overflowReturn && !restoreEligible) binding = null;
    if (h) st.add(h.safe ? 'safe-point' : 'mid-loop'); else st.add('unknown-history');
    d.currentModel = actualBinding ? actualBinding.model : ctx.requested;
    const sourceProvider = binding ? binding.providerId : (reg.providersOf(ctx.requested)[0] || reg.primaryId);
    const base = { ...ctx, now, binding, sourceProvider, force, weekday: bjWeekday(now), states: st, idleMinutes: idleMin, idleMs, active: s?.active || 0, lastCompleted: s?.lastCompleted || 0, failureKinds: null };

    // ---- constraint：全部评估，允许的 provider 取交集，最早的硬截止生效 ----
    let allowed = null, deadline = 0;
    const others = r => { const m = { ...r.match }; delete m.sessionState; return this.matches({ match: m }, base); };   // 只看和"历史 / 状态"无关的那些字段
    for (const r of snap.rules.constraint) {
      if (!r.enabled || !others(r)) continue;
      if (!h && (r.match.sessionState || []).some(x => hist(x, r))) { d.needHistory = true; continue; }   // 等读完历史再评估这条
      if (!this.matches(r, base)) continue;
      d.matchedRuleIds.push(r.id); d.constraintRuleIds.push(r.id);
      const ids = r.action.providerIds, start = r.match.scheduledWindows ? scheduledWindowsStart(r.match.scheduledWindows, now) : windowStart(r.match.timeWindows?.[0], now);
      allowed = allowed ? allowed.filter(p => ids.includes(p)) : [...ids];
      if (r.switch.forceAfterSeconds > 0 && start !== null) deadline = deadline ? Math.min(deadline, start + r.switch.forceAfterSeconds * 1000) : start + r.switch.forceAfterSeconds * 1000;
    }
    d.allowedProviders = allowed; d.deadline = deadline;

    // 已确认经免费段应答的会话，计数只读该目标。失效也保留来源，绝不按未知模型走普通上游。
    if (isNestedFreeActual && ctx.count) {
      d.intentRuleId = 'existing-binding';
      d.fromModel = d.intentModel = actualBinding.model;
      d.providerAllowed = !allowed || allowed.includes('opencode');
      d.nestedFreeCount = { binding: actualBinding, parentIntent: outerParent, actualId: actualBinding.model,
        valid: !!(actualBinding.trusted && actualBinding.parentIntent && actualBinding.model &&
          actualBinding.providerId === 'opencode' && outerHasGoFree()) };
      return d;
    }

    // ---- intent：取最高优先级的那条有效意图。"和约束配套的"规则（夜间 night-switch / whenUnavailable）排在最前面，优先级也必须最高 ----
    const rules = snap.rules.intent, linked = r => r.id === 'night-switch' || !!r.action.whenUnavailable, skip = id => !!ctx.skip && ctx.skip === id;   // ctx.skip = 这条"尽量切"的规则这次让步了（见 resolveIntent）
    let schedPending = null;
    const back = isOverflowBound ? overflowReturn : (!!binding?.want && binding.want === ctx.requested);   // 这个会话现在是兜底模型在答（限额 / 故障 / 并发溢出），到了策略允许的时机让出意图、回到原模型
    if (isNestedFreeActual && h && !h.safe && !ctx.count && !force?.immediate) {
      const stillInOuter = outerHasGoFree();
      const nf = stillInOuter && typeof ctx.nestedFreeStatus === 'function' ? ctx.nestedFreeStatus(actualBinding, { history: h, policy: snap.policy, estimate: h ? estimateContext(h, s?.stats) || 0 : 0, maxTokens: h?.maxTokens || 0, needs: h ? historyNeeds(h) : {}, toolChoice: h?.toolChoice || '', imageMimes: h?.imageMimes || [], midLoop: false }) : null;
      if (stillInOuter && nf?.ok) {
        d.intentRuleId = 'existing-binding';
        d.intentModel = actualBinding.model;
        d.fromModel = actualBinding.model;
        d.currentModel = actualBinding.model;
        d.crossModel = false;
        d.midLoop = true;
        d.nestedFreeBinding = { binding: actualBinding, entry: nf.entry, parentIntent: outerParent };
        d.matchedRuleIds.push('existing-binding');
        d.orderedModels = [];
        return d;
      }
      d.nestedFreeRevoked = { binding: actualBinding, parentIntent: outerParent, reason: stillInOuter ? (nf?.reason || 'ineligible') : 'removed-from-chain', stillInOuter, catalogBlocked: !!nf?.catalogBlocked };
    }
    const solve = (skipLinked, from = 0) => {
      for (let i = from; i < rules.length; i++) {
        const r = rules[i];
        if (!r.enabled || (skipLinked && linked(r)) || skip(r.id)) continue;
        if (ctx.count && !linked(r) && r.action.type === 'preferModel') continue;   // count_tokens 只跟随已有的绑定和强制模型，不替会话发起"尽量切"（夜间硬规则、强制照常）
        if (!h && (r.match.sessionState || []).some(x => hist(x, r))) { d.needHistory = true; continue; }   // 等读完历史再评估这条
        if (!this.matches(r, base)) continue;
        const a = r.action;
        if (a.type === 'preferModel') {
          const target = canon(a.model), targetProv = a.provider || '', effort = a.effort || '';
          if (r.isScheduleSwitch || (r.switch?.mode === 'force' && !linked(r))) {
            const onTarget = actualBinding && actualBinding.model === target && (!targetProv || actualBinding.providerId === targetProv);
            if (!actualBinding || onTarget) return { ruleId: r.id, model: target, provider: targetProv, rule: r, effort };
            const pol = evaluateSwitchPolicy(r, { now, hasBinding: true, active: s?.active || 0, lastCompleted: s?.lastCompleted || 0, win: r.match.timeWindows?.[0], days: r.match.weekday, windows: r.match.scheduledWindows });
            const isImmediate = r.switch.mode === 'force' && r.switch.forceAfterSeconds === 0;
            if (pol.forcedByDeadline || isImmediate) {
              return { ruleId: r.id, model: target, provider: targetProv, rule: r, effort, forcedByDeadline: true, deadline: pol.deadline, switchPolicy: { ruleId: r.id, priority: r.priority, idleMinutes: pol.idleMinutes, deadline: pol.deadline, forcedByDeadline: true } };
            }
            if (!h) { d.needHistory = true; continue; }
            if (h.safe && pol.idleOk) return { ruleId: r.id, model: target, provider: targetProv, rule: r, effort };
            if (!schedPending && pol.deadline > 0) schedPending = { target, reason: r.id, deadline: pol.deadline };
            if (r.restrictSource && pol.deadline > 0 && actualBinding && !d.grace) d.grace = { model: actualBinding.model, provider: actualBinding.providerId, until: pol.deadline, ruleId: r.id };
            continue;
          }
          return { ruleId: r.id, model: target, provider: targetProv, rule: r, effort };
        }
        if (a.type === 'keepBinding') {
          if (!binding) continue;
          if (isOverflowBound && overflowNeedHistory && !h) { d.needHistory = true; }
          else if (back || (isNestedFreeActual && (!h || h.safe))) {
            if (!h) { d.needHistory = true; }
            else if (h.safe) continue;
          }
          if (isNestedFreeActual && !h) continue;
          const next = solve(skipLinked, i + 1);           // 不阻挡迁移：后面还有匹配的 preferModel（日间分流的迁移条件成立）就让出意图
          if (next && next.rule.action.type === 'preferModel') continue;
          return { ruleId: r.id, model: binding.model, rule: r };
        }
        if (a.type === 'useForcedModel') {
          if (force) {
            return { ruleId: r.id, model: canon(force.model), rule: r };
          }
          continue;
        }
        return { ruleId: r.id, model: ctx.requested, rule: r };
      }
      return null;
    };
    const day = solve(true) || { ruleId: 'requested-model', model: ctx.requested, rule: rules.find(r => r.id === 'requested-model') || {} };   // 原 force / 日间意图
    let it = null;
    for (let i = 0; i < rules.length && !it; i++) {
      const r = rules[i];
      if (!linked(r) || !r.enabled || !others(r) || skip(r.id)) continue;
      if (!h && (r.match.sessionState || []).some(x => hist(x, r))) { d.needHistory = true; continue; }
      if (!this.matches(r, base)) continue;
      const model = canon(r.action.model);
      const dayProvs = day.model === 'go-free' ? (reg.hasProvider('opencode') ? ['opencode'] : []) : reg.providersOf(day.model);
      if (r.action.whenUnavailable && dayProvs.some(p => !allowed || allowed.includes(p))) { it = { ...day, kept: r.id }; break; }   // 名单里就有能发原意图那个模型的 provider：不用换模型
      // 宽限：同一 requested 在窗口开始前就被 2xx 确认过绑在一个不在名单里的 provider 上 → 到截止为止接着用这个实际绑定完成当前这一轮，但每个请求都再看一眼是不是安全点
      const g = allowed && actualBinding && !allowed.includes(actualBinding.providerId) ? actualBinding : null;
      // 截止到了、或者这个会话本来就没有宽限（新会话；绑定不是在窗口开始前确认的）→ 不再等：按这条规则改发，工具循环中也不等（forcedByDeadline）
      const pol = evaluateSwitchPolicy(r, { now, hasBinding: !!g, active: s?.active || 0, lastCompleted: s?.lastCompleted || 0, win: r.match.timeWindows?.[0] }), until = pol.deadline, start = until > 0 ? until - r.switch.forceAfterSeconds * 1000 : 0;
      if (g && until > 0 && now < until && g.trusted && g.since > 0 && g.since < start) {
        if (!h) d.needHistory = true;
        if (!h || !h.safe) { it = { ruleId: 'existing-binding', model: g.model, rule: rules.find(x => x.id === 'existing-binding') || day.rule, pendingRule: r, deadline: until }; d.grace = { model: g.model, provider: g.providerId, until, ruleId: r.id }; break; }
      }
      it = { ruleId: r.id, model, rule: r };
    }
    it ||= day;
    d.intentRuleId = it.ruleId; d.intentModel = it.model; d.intentProvider = it.provider || ''; d.intentEffort = it.effort || ''; d.intentSwitchMode = it.rule?.switch?.mode || 'prefer-safe';
    if (it.ruleId === 'manual-force' && force?.immediate === true) {
      d.forceImmediate = true;
      d.intentSwitchMode = 'force';
    }
    if (d.intentModel === 'go-free') d.providerAllowed = !allowed || allowed.includes('opencode');
    if (it.kept) d.nightKept = true;
    if (it.pendingRule) { d.pendingSwitch = { target: canon(it.pendingRule.action.model), reason: it.pendingRule.id, deadline: it.deadline }; d.reason = '夜间宽限'; }
    else if (schedPending && !linked(it.rule)) { d.pendingSwitch = schedPending; if (!d.reason) d.reason = '时段切换等待安全点'; }
    d.matchedRuleIds.push(...new Set([...d.constraintRuleIds, it.pendingRule?.id, ...(it.kept ? [it.kept] : []), it.ruleId].filter(Boolean)));
    if (!it.kept && !it.pendingRule && linked(it.rule)) {  // 夜间规则实际把请求改到了别的模型 / provider。记录里：1 普通；2 这个会话强制了别的模型；3 这个会话按规则该走 GLM
      d.nightApplied = true;
      d.night = force ? 2 : day.ruleId === 'weekday-peak' || actualBinding?.by === 'weekday-peak' ? 3 : 1;
      d.recordRequested = force ? force.model : ctx.requested;
      d.reason = force ? '夜间规则，强制暂不生效' : d.night === 3 ? '夜间规则，时段分流暂不生效' : '夜间规则';
      if (it.ruleId === 'night-switch' && !actualBinding) d.nightRestore = { model: day.model, providerId: reg.providersOf(day.model)[0] || '', by: day.ruleId, want: '' };   // 夜间新建会话：按白天意图记下恢复目标（不伪造已确认绑定 / key / trusted）
      if (it.rule.switch.mode === 'force') {              // 意图来自 force 规则、而且已经不在宽限里：工具循环中也不等（handle 发送前的 crossCheck 带 forced）。switchPolicy 给入口 / 准入 / telemetry 共用
        const pol = evaluateSwitchPolicy(it.rule, { now, hasBinding: !!actualBinding, active: s?.active || 0, lastCompleted: s?.lastCompleted || 0, win: it.rule.match.timeWindows?.[0], days: it.rule.match.weekday });
        d.forcedByDeadline = true; d.switchPolicy = { ruleId: it.rule.id, priority: it.rule.priority, idleMinutes: pol.idleMinutes, deadline: pol.deadline, forcedByDeadline: true };
        if (h && !h.safe) d.reason = '夜间规则，强制切换';
      }
    } else if (it.forcedByDeadline) {
      d.forcedByDeadline = true; d.intentSwitchMode = 'force'; d.switchPolicy = it.switchPolicy;
      if (!d.reason) d.reason = it.rule?.switch?.forceAfterSeconds === 0 ? '时段强制切换' : '时段切换（超时强切）';
    } else if (d.restore && d.restoreTarget && d.intentModel === d.restoreTarget.model) d.reason = '夜间结束，恢复原来的模型';
    else if (!d.nightApplied && overflowReturn && d.intentModel === actualBinding.want && !d.reason) d.reason = '并发恢复，切回原模型';
    else if (!d.nightApplied && d.forceImmediate && d.intentModel !== d.currentModel && h && !h.safe && !d.reason) d.reason = '强制立即切换';
    else if (!restoreEligible && it.rule?.isScheduleSwitch && !d.reason && d.intentModel !== d.currentModel) d.reason = '时段切换';
    else if (!restoreEligible && it.ruleId === 'weekday-peak' && !force && actualBinding?.by !== 'weekday-peak') d.reason = '时段分流';
    d.fromModel = d.currentModel;                            // 这段历史是哪个模型生成的：始终是当前 requested 最后一次已确认的实际应答模型
    d.crossModel = d.intentModel !== d.fromModel;
    d.midLoop = !!h && !h.safe;
    if (d.crossModel && !h) d.needHistory = true;
    if ((it.ruleId === 'weekday-peak' || bindingOf(ctx.requested)?.by === 'weekday-peak') && !force) st.add('peak-bound');   // 这个会话的 GLM 是时段分流给的（不是手动 / 请求指定）
    d.orderedModels = [d.intentModel];
    d.orderedTargets = [{ model: d.intentModel, provider: d.intentProvider, effort: d.intentEffort }];

    // ---- fallback：只在分类失败 / 候选耗尽时由 handle 激活；这里先按顺序列出来、去重，也不能扩大 constraint ----
    // 兜底规则里的 logicalModels 说的是"哪个模型失败了" = 这次的意图模型（时段分流把 Flash 会话派给了 GLM，会失败的也是 GLM），不是客户端请求的那个
    const noForceFb = it.ruleId === 'manual-force' && force?.fallback === false;
    if (noForceFb) d.forceFallbackDisabled = true;
    const intentProv = (actualBinding && actualBinding.model === d.intentModel) ? actualBinding.providerId : (reg.providersOf(d.intentModel)[0] || reg.primaryId);
    const seenRefs = new Set([d.intentModel, `${d.intentModel}@${intentProv}`]);
    const intentBase = { ...base, requested: d.intentModel, failureKinds: null };
    const activeSchedRules = snap.rules.intent.filter(sr => sr.enabled && sr.isScheduleSwitch && sr.action?.type === 'preferModel' && inScheduledWindows(sr.match.scheduledWindows, now));
    const remapFallbackBySchedule = (m, fp, fe) => {
      let curM = m, curP = fp, curE = fe;
      const visited = new Set(), matched = [];
      for (let hop = 0; hop < 4; hop++) {
        const effP = curP || (reg.providersOf(curM)[0] || reg.primaryId);
        const hopKey = `${curM}@${effP}`;
        if (visited.has(hopKey)) break;
        visited.add(hopKey);
        const hit = activeSchedRules.find(sr =>
          (!sr.match.logicalModels || sr.match.logicalModels.includes(curM))
          && (!sr.match.sourceProviders || sr.match.sourceProviders.includes(effP))
        );
        if (!hit) break;
        const nextM = canon(hit.action.model);
        if (!nextM) break;
        const nextP = hit.action.provider || '';
        const nextE = curE || hit.action.effort || '';
        const nextEffP = nextP || (reg.providersOf(nextM)[0] || reg.primaryId);
        if (nextM === curM && nextEffP === effP) break;
        curM = nextM; curP = nextP; curE = nextE;
        matched.push(hit.id);
      }
      return { model: curM, provider: curP, effort: curE, matched };
    };
    for (const r of snap.rules.fallback) {
      if (!r.enabled || !this.matches(r, intentBase)) continue;
      const a = r.action;
      if (a.sameModel) { d.matchedRuleIds.push(r.id); continue; }   // 同模型换 key / 换 provider 由 ProviderRouter 展开，这里不列模型
      const srcMap = (it.ruleId === 'manual-force' ? snap.chains : snap.fallbacks) || {};
      const ms = a.chain ? (srcMap[d.intentModel + '@' + intentProv] || srcMap[d.intentModel] || []) : a.models || [];
      // peak-glm-exhausted：这里只把 Flash 列为候选；要不要真的退到它由入口在放弃 GLM 那一刻决定（这一次请求里 GLM 报了额度错误、或者全池本来就有仍然有效的限额证据）
      for (const entry of ms) {
        const ref = parseModelRef(entry), m = ref.model, fp = ref.provider, fe = ref.effort || '';
        if (!m) continue;
        if (m === 'go-free') {
          if (d.orderedModels.includes('go-free')) continue;
          if (!reg.hasProvider('opencode')) continue;
          if (allowed && !allowed.includes('opencode')) continue;
          if (noForceFb) { d.forceHasConfiguredChain = true; continue; }
          d.orderedModels.push('go-free'); d.orderedTargets.push({ model: 'go-free', provider: 'opencode', effort: '' });
          d.fallbacks.push({ model: 'go-free', provider: 'opencode', effort: '', kind: 'pool', ruleId: r.id, kinds: r.match.failureKinds || ['any'] });
          d.matchedRuleIds.push(r.id);
          continue;
        }
        const remapped = remapFallbackBySchedule(m, fp, fe);
        const fm = remapped.model, fprov = remapped.provider, feff = remapped.effort;
        if (fprov && !reg.hasProvider(fprov)) continue;
        const refKey = fprov ? `${fm}@${fprov}` : fm;
        if (refKey === (fprov ? `${d.intentModel}@${intentProv}` : d.intentModel) || seenRefs.has(refKey)) continue;
        if (fprov) {
          if (allowed && !allowed.includes(fprov) && !(d.grace && fprov === d.grace.provider && fm === d.grace.model)) continue;
        } else if (allowed && !reg.providersOf(fm).some(p => allowed.includes(p) || (d.grace && p === d.grace.provider && fm === d.grace.model))) continue;
        if (noForceFb) { d.forceHasConfiguredChain = true; continue; }
        seenRefs.add(refKey);
        d.orderedModels.push(fm);
        d.orderedTargets.push({ model: fm, provider: fprov, effort: feff });
        d.fallbacks.push({ model: fm, provider: fprov, effort: feff, ruleId: r.id, kinds: r.match.failureKinds || ['any'] });   // kinds = 这一层候选只在什么失败之后才用（规则的 match.failureKinds；没写 = 任何失败），入口放弃上一层时核对
        d.matchedRuleIds.push(r.id);
        for (const sid of remapped.matched) if (!d.matchedRuleIds.includes(sid)) d.matchedRuleIds.push(sid);
      }
    }
    return d;
  }
  matches(rule, ctx) {
    // idle / idle-safe：空闲够不够按这条规则自己的 switch.idleMinutes 算（同一个会话对不同规则可以有不一样的空闲门槛），所以不预先放在 ctx.states 里
    const st = ctx.states;
    if ((rule.match.sessionState || []).some(s => s === 'idle' || s === 'idle-safe')) {
      const p = evaluateSwitchPolicy(rule, { now: ctx.now, hasBinding: !!ctx.binding, active: ctx.active ?? 0, lastCompleted: ctx.lastCompleted || 0 });
      st.delete('idle'); st.delete('idle-safe');
      if (p.idleMs !== null && p.idleMs >= p.idleMinutes * MIN) { st.add('idle'); if (ctx.binding) st.add('idle-safe'); }
    }
    const hasWin = Array.isArray(rule.match.timeWindows) && rule.match.timeWindows.length > 0;
    const hasWd = Array.isArray(rule.match.weekday) && rule.match.weekday.length > 0;
    if (hasWin && hasWd && !rule.match.timeWindows.some(w => inScheduledWindow(w, rule.match.weekday, ctx.now))) return false;
    for (const [k, v] of Object.entries(rule.match)) {
      if (hasWin && hasWd && (k === 'timeWindows' || k === 'weekday')) continue;
      if (!MATCHERS[k](v, ctx)) return false;
    }
    return true;
  }
}
