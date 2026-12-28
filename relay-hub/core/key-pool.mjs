// core/key-pool.mjs — 一个 provider 的 key 池：分组权重（平滑加权轮询）、组内选 key（session-sticky / sticky）、熔断 / 回探、503 整级下线。
// 边界：只回答"这个模型现在能用哪把 key""这把 key 对这个模型失败/成功了该怎么记"。不认识时段、逻辑模型的兜底顺序、会话状态机，也不发 HTTP。
// 状态一律按稳定 ID 记（key 的哈希，不是数组下标）：key 池文件重新排序、增删都不丢冷却和绑定；被删掉的 key 立即不可选，
// 在途请求晚到的错误只会记到"同一把真实 key"头上。冷却按"key × 实际目标模型"记。
import crypto from 'node:crypto';
import { compileWindows, inScheduledWindows } from './model-router.mjs';

function compileKeySchedule(raw, where = 'schedule') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid ' + where);
  const enabled = raw.enabled !== false;
  const windows = raw.windows !== undefined
    ? compileWindows(raw.windows, where + '.windows')
    : compileWindows([{ days: raw.days, from: raw.from, to: raw.to }], where + '.windows');
  return { enabled, windows };
}
const serializeSchedule = sc => (sc ? { enabled: sc.enabled, windows: sc.windows.map(({ days, from, to }) => ({ days, from, to })) } : null);

export const NO_KEY = -1;                                   // 不由池子接管的请求（客户端自带凭证）的虚拟 key
export const LEVEL_DOWN_MS = 30 * 60e3;                     // 多个分组都回 503：整个模型按不可用处理这么久（只留给回探）
export const KEY_INVALID_MS = 60 * 60e3;                    // 401：key 无效 / 过期
export const KEY_BANNED_MS = 30 * 60e3;                     // 用户被封禁
export const KEY_NOMODEL_MS = 30 * 60e3;                    // 这个 key 的分组下没有这个模型
export const FB_RESET_CAP_MS = 30 * 60e3;                   // 报文里写了恢复时间也最多信这么久
const RESET_RE = /(20\d\d-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)\s*后/;
const DOWN_WINDOW_MS = 120e3, ERR_KEEP = 16384;
export const safeGroupName = s => (s && s.length <= 40 && !/^sk-/i.test(s) ? s : null);   // 分组名是从上游报文里截出来的一段文字：长得像 key（sk- 开头、太长）的不往页面上放
export const keyIdOf = secret => crypto.createHash('sha256').update('relay-key\0' + secret).digest('hex').slice(0, 16);   // 稳定 ID：同一个 key 永远是同一个（不含 key 明文，也不落盘）
export const keyTail = s => { const t = String(s ?? ''), i = t.lastIndexOf('('); return i >= 0 && t.endsWith(')') ? t.slice(i + 2, -1) : t; };   // "#1(…TOK4)" → "TOK4"
export const pairKey = (k, model) => `${k}|${model}`;    // "key × 模型"的冷却键（k = 池里的下标；NO_KEY = 客户端自带凭证）
const modelOf = pk => pk.slice(pk.indexOf('|') + 1);

// 响应体里写了恢复时间（"2026-12-08 20:17:03 后可继续使用"）就熔断到那时，但单次最长 30 分钟：
// 中转后面有多个 glm 通道，报文写 20:17 恢复、实际 18:47 就正常了（2026-12-08），按报文跳过几小时会误伤。
// 没写恢复时间、或时间不合理（已过去 / 超出 12 小时）就用默认冷却。
export function coolUntil(errBody, now, cooldownMs) {
  const m = RESET_RE.exec(errBody);
  if (m) {
    const t = Date.parse(`${m[1]}T${m[2]}+08:00`);          // 中转报文里的时间是北京时间
    if (Number.isFinite(t) && t > now + cooldownMs && t < now + 12 * 3600e3) return Math.min(t, now + FB_RESET_CAP_MS);
  }
  return now + cooldownMs;
}

export class KeyPool {
  // providerId = 这个池属于哪个 provider；isPrimary = 是不是主站；hot() = 此刻的熔断参数（热加载后自动用新的）；chainOf(源模型) = 有效兜底链（只给 fbOpenNow 画状态用）；
  // keyInfoOf(key) = 这把 key 在中转那边的分组 / 模型清单（只给页面用，可以不传）
  constructor({ providerId, isPrimary, now = () => Date.now(), log = () => {}, hot, chainOf = () => [], keyInfoOf = () => null, models = null }) {
    this.providerId = providerId; this.isPrimary = isPrimary; this.now = now; this.log = log; this.hot = hot; this.chainOf = chainOf; this.keyInfoOf = keyInfoOf;
    this.specModels = models;
    this.KEYS = []; this.ids = new Map(); this.GROUP_WEIGHTS = Object.create(null); this.GROUP_NOTES = Object.create(null);
    this.UPSTREAM_WEIGHT = 1; this.UPSTREAM_SCHEDULE = null; this.GROUP_SCHEDULES = new Map(); this.EXTRA_GROUP_WEIGHTS = new Map(); this.EXTRA_GROUP_NOTES = new Map(); this.KEY_WEIGHTS = new Map(); this.KEY_SCHEDULES = new Map();
    this.allow = []; this.disabled = [];
    this.keyCool = new Map(); this.pairCool = new Map(); this.pair503 = new Set(); this.quota = new Map(); this.hard = new Map();
    this.probeAt = new Map(); this.probing = new Set(); this.skipLogAt = new Map(); this.knownSources = new Set();
    this.level503 = new Map(); this.levelCool = new Map(); this.relayGroups = new Map(); this.relayGroupAt = new Map(); this.lastErr = new Map();
    this.hold = new Map(); this.cur = Object.create(null); this.gcur = Object.create(null); this.rr = new Map();
    this.loadedAt = 0;
  }
  // 读一份 key 池配置（keys.json 的内容；token_file 已由 ConfigStore.readPoolConfig 归一成同一种结构）。old = 上一个池：还存在的 key 的状态按稳定 ID 接过来
  load(o, old = null) {
    const arr = Array.isArray(o) ? o : (o.keys || []);
    this.KEYS = arr.map((x, i) => {
      const obj = x && typeof x === 'object';
      const k = obj ? x.key : x, w = obj ? Number(x.weight) : 0, g = obj ? String(x.group || '').trim() : '';
      const key = String(k || '').trim();
      const schedule = obj && x.schedule ? compileKeySchedule(x.schedule, `keys[${i}].schedule`) : null;
      return { upstream: this.providerId, id: keyIdOf(key), key, weight: Number.isFinite(w) && w > 0 ? w : 0, group: g || (this.isPrimary ? 'default' : 'a'), account: obj && x.account ? String(x.account).trim().slice(0, 60) : '', schedule,
        label: `#${i + 1}(…${key.slice(-4)})`, tag: `#${i + 1}(*${key.slice(-4)})`, quota: null };   // label / tag 只有序号和末 4 位；tag 是纯 ASCII，能放进响应头
    }).filter(x => x.key);
    this.ids = new Map(this.KEYS.map((k, i) => [k.id, i]));
    const gw = (!Array.isArray(o) && o.group_weights && typeof o.group_weights === 'object') ? o.group_weights : {};
    for (const [g, w] of Object.entries(gw)) { const n = Number(w); if (Number.isFinite(n) && n >= 0) this.GROUP_WEIGHTS[String(g).trim()] = n; }
    const gn = (!Array.isArray(o) && o.group_notes && typeof o.group_notes === 'object') ? o.group_notes : {};
    for (const [g, n] of Object.entries(gn)) if (typeof n === 'string' && n.trim()) this.GROUP_NOTES[String(g).trim()] = n.trim().slice(0, 20);   // 只收"非空字符串"，最多 20 个字
    this.allow = (Array.isArray(o) ? [] : (o.allow || [])).map(x => String(typeof x === 'string' ? x : (x && x.key) || '').trim()).filter(Boolean);
    const dis = !Array.isArray(o) && o.disabled_groups && typeof o.disabled_groups === 'object' ? o.disabled_groups : null;   // 停用的组：这里只记组名，给设置对话框列出来用
    this.disabled = dis ? Object.keys(dis).filter(g => typeof g === 'string' && g.trim() && !g.includes('/') && !g.includes('\0')) : [];
    for (const k of this.KEYS) {
      if (k.group.includes('/') || k.group.includes('\0')) throw Error('invalid group');
      if (!this.isPrimary && k.key.length < 5) throw Error('invalid credential');
    }
    if (!this.isPrimary && (!this.KEYS.length || this.KEYS.some(k => !/^[!-~]+$/.test(k.key)))) throw Error('empty upstream pool');
    this.loadedAt = this.now();
    return this.adopt(old);
  }
  // 把上一个池里还存在的 key 的状态按稳定 ID 接过来：冷却、限额证据、学到的中转分组、官方额度。模型层面的状态（回探节奏、整级下线、最近一次报错）原样保留。
  // 不接过来的：sticky 盯住的 key 和轮询的光标（cur / gcur / rr）—— 池子换了（权重、成员都可能变了）就从头分配，同 16h。被删掉的 key 的状态自然丢掉 = 立即不可选。
  adopt(old) {
    if (!old || old === this || !old.KEYS.length) return this;
    const ni = oi => { const id = old.KEYS[oi]?.id; return id !== undefined && this.ids.has(id) ? this.ids.get(id) : -1; };
    const remap = (map, out, parse) => { for (const [k, v] of map) { const { i, rest } = parse(k); const n = ni(i); if (n >= 0) out.set(pairKey(n, rest), v); } };
    for (const [i, t] of old.keyCool) { const n = ni(i); if (n >= 0) this.keyCool.set(n, t); }
    const split = k => ({ i: Number(k.slice(0, k.indexOf('|'))), rest: modelOf(k) });
    remap(old.pairCool, this.pairCool, split);
    for (const k of old.pair503) { const { i, rest } = split(k); const n = ni(i); if (n >= 0) this.pair503.add(pairKey(n, rest)); }
    for (const [i, q] of old.quota) { const n = ni(i); if (n >= 0) this.quota.set(n, q); }
    for (const [i, q] of old.KEYS.entries()) { const n = ni(i); if (n >= 0) { this.KEYS[n].quota = q.quota; if (old.relayGroups.has(i)) { this.relayGroups.set(n, old.relayGroups.get(i)); this.relayGroupAt.set(n, old.relayGroupAt.get(i) || 0); } } }
    for (const m of ['probeAt', 'skipLogAt', 'level503', 'levelCool', 'lastErr']) for (const [k, v] of old[m]) this[m].set(k, v);
    if (old.UPSTREAM_WEIGHT !== undefined) this.UPSTREAM_WEIGHT = old.UPSTREAM_WEIGHT;
    if (old.UPSTREAM_SCHEDULE !== undefined) this.UPSTREAM_SCHEDULE = old.UPSTREAM_SCHEDULE;
    if (old.GROUP_SCHEDULES) for (const [g, sc] of old.GROUP_SCHEDULES) this.GROUP_SCHEDULES.set(g, sc);
    if (old.EXTRA_GROUP_WEIGHTS) for (const [g, w] of old.EXTRA_GROUP_WEIGHTS) this.EXTRA_GROUP_WEIGHTS.set(g, w);
    if (old.EXTRA_GROUP_NOTES) for (const [g, n] of old.EXTRA_GROUP_NOTES) this.EXTRA_GROUP_NOTES.set(g, n);
    if (old.KEY_WEIGHTS) for (const [id, w] of old.KEY_WEIGHTS) this.KEY_WEIGHTS.set(id, w);
    if (old.KEY_SCHEDULES) for (const [id, sc] of old.KEY_SCHEDULES) this.KEY_SCHEDULES.set(id, sc);
    for (const s of old.knownSources) this.knownSources.add(s);
    return this;
  }
  indexOf(id) { const i = this.ids.get(id); return i === undefined ? -1 : i; }   // 不在当前池里（被删了 / 不认识的 ID）→ -1
  // 清状态：models 给了就只清这几个模型的（配置改动只影响它们），不给就全清（管理接口 ?reset=1）
  reset(models = null) {
    const all = !models || !models.length, keep = m => !all && !models.includes(m);
    for (const [k, t] of this.pairCool) if (!keep(modelOf(k))) this.pairCool.delete(k);
    for (const k of this.pair503) if (!keep(modelOf(k))) this.pair503.delete(k);
    for (const [i, q] of this.quota) if (all || models.includes(q.model) || q.all) this.quota.delete(i);
    if (all) { this.keyCool.clear(); this.quota.clear(); }
    for (const m of ['probeAt', 'level503', 'levelCool', 'lastErr']) for (const k of [...this[m].keys()]) if (!keep(modelOf(k))) this[m].delete(k);   // 这些键是"源模型|模型"或"模型"，取最后一段比
    for (const k of [...this.knownSources]) if (!keep(k)) this.knownSources.delete(k);
  }
  // ---- 三层资源控制：Upstream → Group → Key（权重 + 生效时间；0 或未在生效时段 = 等效权重 0）----
  setResourceControls({ upstreamWeight, upstreamSchedule, extraGroupWeights, extraGroupNotes, groupSchedules, keyWeights, keySchedules } = {}) {
    const w = Number(upstreamWeight);
    this.UPSTREAM_WEIGHT = upstreamWeight !== undefined && upstreamWeight !== null && Number.isFinite(w) && w >= 0 ? w : 1;
    try { this.UPSTREAM_SCHEDULE = upstreamSchedule ? compileKeySchedule(upstreamSchedule, `upstream_schedules.${this.providerId}`) : null; } catch { this.UPSTREAM_SCHEDULE = null; }
    const prefix = this.providerId + ':';
    const copyScoped = (src, target, mapper) => {
      target.clear();
      if (!src) return;
      const entries = src instanceof Map ? src.entries() : Object.entries(src);
      for (const [rawKey, rawVal] of entries) {
        if (!rawKey.startsWith(prefix)) continue;
        const local = rawKey.slice(prefix.length);
        try { const v = mapper(rawVal, rawKey); if (v !== undefined) target.set(local, v); } catch { /* ignore invalid entry; caller validates */ }
      }
    };
    copyScoped(extraGroupWeights, this.EXTRA_GROUP_WEIGHTS, v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : undefined; });
    copyScoped(extraGroupNotes, this.EXTRA_GROUP_NOTES, v => {
      if (typeof v !== 'string') return undefined;
      const t = v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 20);
      return t || undefined;
    });
    copyScoped(groupSchedules, this.GROUP_SCHEDULES, (v, k) => (v && typeof v === 'object' ? compileKeySchedule(v, `group_schedules.${k}`) : undefined));
    copyScoped(keyWeights, this.KEY_WEIGHTS, v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : undefined; });
    this.setKeySchedules(keySchedules);
  }
  setKeySchedules(mapOrObj) {
    this.KEY_SCHEDULES.clear();
    if (!mapOrObj) return;
    const prefix = this.providerId + ':';
    const entries = mapOrObj instanceof Map ? mapOrObj.entries() : Object.entries(mapOrObj);
    for (const [rawKey, rawVal] of entries) {
      if (!rawVal || typeof rawVal !== 'object') continue;
      let id = '';
      if (rawKey.startsWith(prefix)) id = rawKey.slice(prefix.length);
      else if (!rawKey.includes(':')) id = rawKey;
      else continue;
      try { this.KEY_SCHEDULES.set(id, compileKeySchedule(rawVal, `key_schedules.${rawKey}`)); } catch { /* ignore invalid entry; caller validates */ }
    }
  }
  isUpstreamActive(now = this.now()) {
    if (this.UPSTREAM_WEIGHT <= 0) return false;
    const sc = this.UPSTREAM_SCHEDULE;
    return !sc || !sc.enabled || inScheduledWindows(sc.windows, now);
  }
  groupScheduleOf(g) { return this.GROUP_SCHEDULES.get(g) || null; }
  isGroupActive(g, now = this.now()) {
    if (!this.isUpstreamActive(now)) return false;
    if (this.groupWeight(g) <= 0) return false;
    const sc = this.GROUP_SCHEDULES.get(g);
    return !sc || !sc.enabled || inScheduledWindows(sc.windows, now);
  }
  effectiveKeyWeight(k) {
    if (!k) return 0;
    return this.KEY_WEIGHTS.has(k.id) ? this.KEY_WEIGHTS.get(k.id) : k.weight;
  }
  keyScheduleOf(k) { return k ? (this.KEY_SCHEDULES.get(k.id) || k.schedule || null) : null; }
  isKeyActive(k, now = this.now()) {
    if (!k || !this.isGroupActive(k.group, now)) return false;
    if (this.KEY_WEIGHTS.has(k.id) && this.KEY_WEIGHTS.get(k.id) <= 0) return false;
    const sc = this.keyScheduleOf(k);
    if (!sc || !sc.enabled) return true;
    return inScheduledWindows(sc.windows, now);
  }
  // ---- 可用性 ----
  pairT(i, model) { return this.pairCool.get(pairKey(i, model)) || 0; }
  usable(i, model, now) { return i >= 0 && this.isKeyActive(this.KEYS[i], now) && now >= (this.keyCool.get(i) || 0) && now >= this.pairT(i, model); }   // i < 0 或未在生效时段 → 不可用
  // "级"的键（lv）：整级因 503 下线、回探节奏这些状态按"源模型|这一级的模型"记，和 16h 的 levelKey(src, level) 同义 ——
  // glm-5.4 作为 minimax-m4 的兜底那一级被 503 了，不影响直接请求 glm-5.4 的那一级（它自己再试一次、各自回探）
  level503Down(lv, now) { return now < (this.levelCool.get(lv) || 0); }
  groupWeight(g) {
    if (this.EXTRA_GROUP_WEIGHTS.has(g)) return this.EXTRA_GROUP_WEIGHTS.get(g);
    return Object.prototype.hasOwnProperty.call(this.GROUP_WEIGHTS, g) ? this.GROUP_WEIGHTS[g] : 1;
  }
  // 这个模型此刻可用的候选。不由池子接管的请求只有"客户端自己的 key"这一个（虚拟 key NO_KEY）
  // skip = 这个请求不再选的 key 的稳定 ID（发送前发现已经不可用 / 被删掉的，2026-12-17f）：给了就不在候选里。正常选 key、额度错误后的 key 轮换用的候选都从这里出
  candidates(model, pooled, now = this.now(), lv = model, skip = null, only = null) {
    if (this.level503Down(lv, now)) return [];           // 刚被多个 key 报了 503：只留给回探
    if (!pooled) return now >= this.pairT(NO_KEY, model) ? [NO_KEY] : [];
    const out = [];
    this.KEYS.forEach((k, i) => { if (!skip?.has(k.id) && (!only || only.has(k.id)) && this.groupWeight(k.group) > 0 && this.usable(i, model, now)) out.push(i); });
    return out;
  }
  // 全池都有"仍然有效的额度耗尽证据"（每把有效组内的 key 对这个模型都报过额度错误）：兜底规则的 match.failureKinds: ['exhausted'] 用它判断激活条件。
  // （2026-12-17b 起不再用来决定"时段分流的 GLM 要不要先回 Flash"：那份特例 peak-glm-exhausted 已停用，GLM 额度耗尽走普通的兜底链）
  modelExhausted(model, now = this.now()) {
    const active = this.KEYS.map((_, i) => i).filter(i => this.groupWeight(this.KEYS[i].group) > 0 && this.isKeyActive(this.KEYS[i], now));
    return active.length > 0 && active.every(i => { const q = this.quota.get(i); return !!q && q.until > now && (q.all || q.model === model); });
  }
  earliestCool(model, now = this.now()) {                                    // 全池都在熔断时最早恢复的时刻（给 Retry-After 用）
    let t = Infinity;
    this.KEYS.forEach((k, i) => { if (this.groupWeight(k.group) <= 0 || !this.isKeyActive(k, now)) return; const u = Math.max(this.keyCool.get(i) || 0, this.pairT(i, model)); if (u < t) t = u; });
    return t;
  }
  // ---- 选 key ----
  // 平滑加权轮询的一步：给每个候选加上权重，取当前权重最大者，再把它的当前权重减去总权重（效果：份额被均匀打散）
  smoothStep(state, items, weightOf) {
    let total = 0, best = items[0];
    for (const it of items) {
      state[it] = (state[it] || 0) + weightOf(it); total += weightOf(it);
      if (state[it] > state[best]) best = it;
    }
    state[best] -= total;
    return best;
  }
  // sticky（key_pick = sticky）：这个组盯住一个 key 连续用满 key_hold_seconds 才换下一个（候选里排在它后面的那个，到头绕回第一个），换的时候重新计时。
  // 盯住的那个 key 被熔断了就不在候选里，下一次选择马上换到别的 key。组间照旧按组权重轮询。带 weight 的 key 优先（不写 weight 的只在带 weight 的都不可用时才用）。
  // 会话不带 key：带会话的请求也走这里（2026-12-22a，见 choose）。"换"发生在用满之后来的第一条请求上：没人发请求就一直盯着它，健康检查的 leftS 是 0
  pickSticky(group, members, now) {
    const h = this.hold.get(group), holdMs = this.hot().KEY_HOLD_MS, K = this.KEYS;
    if (h && now - h.at < holdMs && members.includes(h.i)) return h.i;   // 还没用满、而且它这次可用 → 继续用它
    const weighted = members.filter(i => this.effectiveKeyWeight(K[i]) > 0), list = weighted.length ? weighted : members;
    const i = list[h ? (list.indexOf(h.i) + 1) % list.length : 0];       // h.i 不在 list 里（被熔断了）→ indexOf 是 -1 → 取第一个
    this.hold.set(group, { i, at: now, id: K[i].id });
    if (h) this.log(h.i === i ? `组 ${group}：key ${K[i].label} 只有它可用，继续用，重新计时 ${holdMs / 1000} 秒` : `组 ${group}：${members.includes(h.i) ? `key ${K[h.i].label} 用满 ${Math.round((now - h.at) / 1000)} 秒` : `key ${K[h.i].label} 不可用了`}，换到 ${K[i].label}，至少用 ${holdMs / 1000} 秒`);
    return i;
  }
  // 组内选一个：带 weight 的 key 之间平滑加权轮询，都没有 weight 就按顺序轮询（确定性，不再随机）。
  // session-sticky 的"盯住"在 choose() 里按会话绑定做（一个会话一直用它第一次用到的那把 key），组内这里只管给新会话分配。
  pickInGroup(members, now) {
    const K = this.KEYS;
    if (this.hot().KEY_PICK === 'sticky') return this.pickSticky(K[members[0]].group, members, now);
    if (members.length === 1) return members[0];
    const weighted = members.filter(i => this.effectiveKeyWeight(K[i]) > 0);
    if (!weighted.length) { const g = K[members[0]].group, n = this.rr.get(g) || 0; this.rr.set(g, n + 1); return members[n % members.length]; }
    return this.smoothStep(this.cur, weighted, i => this.effectiveKeyWeight(K[i]));
  }
  // 两级选择：先在"这个模型还有可用 key 的组"之间按组权重平滑加权轮询（如 a:b = 7:3），再在选中的组里选 key。
  // 某个组的 key 对这个模型都不可用时，这个组自动退出选择，流量全部落到其它组；恢复后按权重重新分回来。
  weightedPick(cands, now = this.now()) {
    const active = cands.filter(i => i === NO_KEY || this.groupWeight(this.KEYS[i].group) > 0);
    if (!active.length) return null;
    if (active.length === 1) return active[0] !== NO_KEY && this.hot().KEY_PICK === 'sticky' ? this.pickSticky(this.KEYS[active[0]].group, active, now) : active[0];   // 只剩一个可用时也走 sticky：盯住的 key 换了人要在日志里写明（客户端自带凭证的虚拟 key 不归池子管）
    const groups = new Map();
    for (const i of active) { const g = this.KEYS[i].group; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(i); }
    if (groups.size === 1) return this.pickInGroup(groups.values().next().value, now);
    const g = this.smoothStep(this.gcur, [...groups.keys()], n => this.groupWeight(n));
    return this.pickInGroup(groups.get(g), now);
  }
  // 单次并发限流临时换 key 用（2026-12-23a）：按组权重平滑加权轮询、组内按权重或顺序轮询，绝不读/改 sticky hold，也不打"不可用了"日志
  pickAlternate(cands, now = this.now()) {
    const active = cands.filter(i => i === NO_KEY || this.groupWeight(this.KEYS[i].group) > 0);
    if (!active.length) return null;
    if (active.length === 1) return active[0];
    const groups = new Map();
    for (const i of active) { const g = this.KEYS[i].group; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(i); }
    const g = groups.size === 1 ? groups.keys().next().value : this.smoothStep(this.gcur, [...groups.keys()], n => this.groupWeight(n));
    const members = groups.get(g), K = this.KEYS;
    if (members.length === 1) return members[0];
    const weighted = members.filter(i => this.effectiveKeyWeight(K[i]) > 0);
    if (!weighted.length) { const n = this.rr.get(g) || 0; this.rr.set(g, n + 1); return members[n % members.length]; }
    return this.smoothStep(this.cur, weighted, i => this.effectiveKeyWeight(K[i]));
  }
  // 给一个请求选 key。
  //   session-sticky：会话绑定的那把 key 还在候选里就用它（正常情况下固定 provider / 组 / key，不因为过了 300 秒就换）；否则按组权重分配一把新的。
  //   sticky（最小时长）：不认会话绑定 —— 这个策略下 key 是"组"盯着的，每条请求都走 组权重 → 组里此刻盯着的那把，用满 key_hold_seconds 才换（pickSticky）。
  //   2026-12-22a 修复：17a 起这里不看 KEY_PICK、会话绑定一律优先，而 Claude Code 的请求成功一次就有绑定，所以 sticky 的会话实际和 session-sticky 一样
  //   一直用它第一次那把 key，key_hold_seconds 到了也不换。会话绑定照常记（记录 / 页面 / 夜间恢复用它），只是 sticky 下不参与选 key
  choose(model, cands, binding, now = this.now()) {
    if (!cands.length) return null;
    if (binding && binding.keyId && this.hot().KEY_PICK !== 'sticky') { const i = this.ids.get(binding.keyId); if (i !== undefined && cands.includes(i)) return i; }
    return this.weightedPick(cands, now);
  }
  // 这一级所有 key 都在熔断（或整级因 503 下线）：隔了 PROBE_MS 就放一个请求回去探（half-open）。同一个模型同一时刻只放一个：成功（2xx）才解除，失败就接着熔断。
  // 回探挑冷却最早到期的那个 key（≈ 最久没试过的），这样每个回探窗口会轮到不同的 key。
  earliestKey(model, skip = null, only = null, now = this.now()) {                       // 冷却最早到期的那个 key（≈ 最久没试过的）：回探 / 回探后的 key 轮换用它，这样每个回探窗口会轮到不同的 key；skip 同 candidates（这个请求不再选的不挑，2026-12-17f）
    let best = null;
    this.KEYS.forEach((k, i) => { if (skip?.has(k.id) || (only && !only.has(k.id)) || this.groupWeight(k.group) <= 0 || !this.isKeyActive(k, now)) return; if (best === null || Math.max(this.keyCool.get(i) || 0, this.pairT(i, model)) < Math.max(this.keyCool.get(best) || 0, this.pairT(best, model))) best = i; });
    return best;
  }
  // skip：这个请求不再选的 key 不拿来回探（2026-12-17f）。池里的 key 都被它放弃过 → 不回探，而且不算一次回探（probing、回探节奏都不动）—— 回探留给别的请求
  tryProbe(model, pooled, now = this.now(), lv = model, skip = null, only = null) {  // 整级因 503 下线（levelCool）期间同样按这个节奏回探：那正是"下线后怎么恢复"的办法
    if (this.probing.has(model) || now - (this.probeAt.get(lv) || 0) < this.hot().PROBE_MS) return null;
    const i = pooled ? this.earliestKey(model, skip, only, now) : NO_KEY;
    if (i === null) return null;
    this.probing.add(model); this.probeAt.set(lv, now);
    return { i, tag: i >= 0 ? this.KEYS[i].label : '' };
  }
  probeDone(model) { this.probing.delete(model); }
  noteSkip(model, pooled, now = this.now(), lv = model) {
    if (now - (this.skipLogAt.get(lv) || 0) < 30000) return;
    this.skipLogAt.set(lv, now);
    const down = this.level503Down(lv, now), P = Math.round(this.hot().PROBE_MS / 1000);
    this.log(down ? `${model} 回 503，暂不请求，先跳过；每 ${P}s 放一个请求回去探` : `${model} 上${pooled ? '所有可用 key 都' : ''}在熔断中，先跳过；每 ${P}s 放一个请求回去探`);
  }
  // ---- 记结果 ----
  note503(model, who, need, now) {                        // 返回 true = 已经够数，按整个模型不可用处理
    let s = this.level503.get(model);
    if (!s || now - s.at > DOWN_WINDOW_MS) this.level503.set(model, s = { at: now, keys: new Set() });
    s.at = now; s.keys.add(who);
    return s.keys.size >= need;
  }
  // 上游对一个模型回 503。报文里带着中转的分组名 → 同一分组的 key 对同一个模型一起熔断；短时间内有 2 个不同的分组（报文里没有分组名就是 2 个不同的 key）
  // 都回 503、而链上还有下一级 → 按整个模型不可用处理（levelCool，只留给回探）。返回 down = 是否整级下线
  noteNoChannel(i, model, group, pooled, hasNext, until, now, lv = model) {
    if (group && pooled && this.isPrimary && i >= 0) { this.relayGroups.set(i, group); this.relayGroupAt.set(i, now); }   // 记住这个 key 在中转那边的分组
    const g = i >= 0 ? this.relayGroups.get(i) : undefined;
    if (pooled && i >= 0) this.KEYS.forEach((k, x) => { if (x === i || (group && g && this.relayGroups.get(x) === g)) { const pk = pairKey(x, model); this.pairCool.set(pk, until); this.pair503.add(pk); } });
    const down = this.note503(lv, (pooled && g) || `#${i}`, pooled ? 2 : 1, now) && hasNext;
    if (down) this.levelCool.set(lv, now + LEVEL_DOWN_MS);
    return down;
  }
  // 这个请求放弃某一级了：记下时间，免得循环顶部马上把它当成一次回探再打一遍
  noteLevelDone(model, now, lv = model) { this.probeAt.set(lv, now); }
  levelRecovered(model, lv = model) {                      // 这一级有请求成功了：解除整级冷却，也解除这一级因 503 被熔断的 key × 模型
    this.levelCool.delete(lv); this.level503.delete(lv);
    for (const pk of this.pair503) if (modelOf(pk) === model) { this.pair503.delete(pk); this.pairCool.delete(pk); }
  }
  // 回探成功：这个 key × 模型的冷却恢复可用，之后的请求直接用它。key 自身的冷却（401 无效 / 封禁 / 明确的额度耗尽）不因为一次成功就解除 —— 那些不是瞬时熔断
  probeSuccess(i, model, lv = model) {
    this.pairCool.delete(pairKey(i, model));
    this.levelRecovered(model, lv);
  }
  noteQuota(i, model, until, all = false) { this.quota.set(i, { model, until, all }); }   // "这把 key 现在没额度了"的证据（all = 是 key 自身的额度，对所有模型都算）
  clearQuota(i, model) { const q = this.quota.get(i); if (q && (q.all || q.model === model)) this.quota.delete(i); }
  rememberError(model, status, headers, body) {           // 全池熔断、这次请求一次都没打到上游时，把这个模型最近一次的上游报错原样带回（最多留 16 KB）
    try { if (status >= 400 && body) this.lastErr.set(model, { status, headers: { ...headers }, body: String(body).slice(0, ERR_KEEP), at: this.now() }); } catch { /* ignore */ }
  }
  // ---- 给页面 / 健康检查看的 ----
  relayGroupOf(k, i) {
    const info = k && this.isPrimary ? this.keyInfoOf(k.key) : null, learned = i >= 0 ? this.relayGroups.get(i) : '';
    const raw = (info && info.group && (!learned || info.at >= (this.relayGroupAt.get(i) || 0)) && info.group) || learned || '';   // 探测到的和 503 报文里学到的，哪个新用哪个
    return safeGroupName(raw);
  }
  keysOpenNow(now = this.now()) {
    return this.KEYS.map((k, i) => {
      const t = this.keyCool.get(i) || 0, info = this.isPrimary ? this.keyInfoOf(k.key) : null;   // relayGroup / models / infoAt：这个 key 在中转那边的分组、能用的模型清单、是什么时候问到的
      const sc = this.keyScheduleOf(k), wOver = this.KEY_WEIGHTS.has(k.id) ? this.KEY_WEIGHTS.get(k.id) : null;
      const effW = this.effectiveKeyWeight(k), activeNow = this.isKeyActive(k, now);
      const state = !this.isUpstreamActive(now) ? 'inactive (upstream)' : !this.isGroupActive(k.group, now) ? 'inactive (group)' : wOver === 0 ? 'paused (weight 0)' : !activeNow ? 'inactive (schedule)' : t > now ? `cooling ${Math.ceil((t - now) / 60e3)}min` : 'active';
      return { id: k.id, upstream: this.providerId, label: k.label, group: k.group, account: k.account || undefined, relayGroup: this.relayGroupOf(k, i), models: info ? info.models : this.specModels, infoAt: info ? new Date(info.at).toISOString() : null, weight: effW > 0 ? effW : 'unweighted', effectiveWeight: effW, weightOverride: wOver, scheduledActive: activeNow, schedule: serializeSchedule(sc), state };
    });
  }
  // 某个源模型此刻的走法：哪些级因为在熔断被跳过、实际在用哪个、最早什么时候恢复、哪些是因 503 整级不请求（健康检查的 fallbackOpen、页面模型状态用）
  fbOpenNow() {
    const now = this.now(), out = {}, pooled = this.KEYS.length > 0;
    for (const src of this.knownSources) {
      const chain = this.chainOf(src), skip = [], down = []; let until = 0, using = '';
      for (let L = 0; L <= chain.length; L++) {
        const model = L === 0 ? src : chain[L - 1];
        if (this.candidates(model, pooled, now, src + '|' + model).length) { if (!using) using = model; continue; }
        skip.push(model);
        const lc = this.levelCool.get(src + '|' + model) || 0;   // 整级因 503 被跳过（只留给回探）
        if (lc > now) { down.push(model); if (lc > until) until = lc; }
        if (pooled) this.KEYS.forEach((k, i) => { const t = Math.max(this.keyCool.get(i) || 0, this.pairT(i, model)); if (t > now && t > until) until = t; });
        else { const t = this.pairT(NO_KEY, model); if (t > now && t > until) until = t; }
      }
      if (skip.length) {
        const last = chain.length ? chain[chain.length - 1] : src;
        out[src] = { skip, using: using || `${last}（临时兜底，每 ${Math.round(this.hot().PROBE_MS / 1000)}s 回探）`, until: until ? new Date(until).toISOString() : null, down503: down };
      }
    }
    return out;
  }
  // sticky 策略下每个组此刻盯着的 key（健康检查用）：组名 → { key, since, leftS }（leftS = 离换下一个还有几秒；已经过了是 0，来下一条请求就换）
  holds(now = this.now()) {
    const holdMs = this.hot().KEY_HOLD_MS, K = this.KEYS;
    return Object.fromEntries([...this.hold].map(([g, h]) => [g, { key: K[h.i] ? K[h.i].tag : '', since: new Date(h.at).toISOString(), leftS: Math.max(0, Math.ceil((holdMs - (now - h.at)) / 1000)) }]));
  }
  setWeights(w) { for (const g of Object.keys(this.GROUP_WEIGHTS)) delete this.GROUP_WEIGHTS[g]; for (const [g, n] of Object.entries(w || {})) { const v = Number(n); if (Number.isFinite(v) && v >= 0) this.GROUP_WEIGHTS[String(g).trim()] = v; } }   // 改组间权重（设置对话框）：0 = 暂停该组（0% 流量）；没写 = 按 1 算。只换权重 —— 熔断、sticky 盯住的 key、连接池都不动
  setNotes(notes) {
    for (const g of Object.keys(this.GROUP_NOTES)) delete this.GROUP_NOTES[g];
    for (const [g, n] of Object.entries(notes || {})) {
      if (typeof n !== 'string') continue;
      const t = n.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 20);
      if (t) this.GROUP_NOTES[String(g).trim()] = t;
    }
  }
  groupNote(g) { return this.EXTRA_GROUP_NOTES.has(g) ? this.EXTRA_GROUP_NOTES.get(g) : (Object.prototype.hasOwnProperty.call(this.GROUP_NOTES, g) ? this.GROUP_NOTES[g] : ''); }
  groupsInfo(now = this.now()) {                                           // key 池里现在有哪些组：各几把 key、组间权重（null = 没配，按 1 算；0 = 暂停，0% 流量）、按权重占总流量多少
    const list = new Map();
    const putGroup = g => {
      if (!list.has(g)) {
        const w = this.EXTRA_GROUP_WEIGHTS.has(g) ? this.EXTRA_GROUP_WEIGHTS.get(g) : (Object.prototype.hasOwnProperty.call(this.GROUP_WEIGHTS, g) ? this.GROUP_WEIGHTS[g] : null);
        list.set(g, { group: g, weight: w, keys: 0, activeKeys: 0, scheduledOff: false, active: this.isGroupActive(g, now), note: this.groupNote(g) });
      }
      return list.get(g);
    };
    for (const g of Object.keys(this.GROUP_WEIGHTS)) putGroup(g);
    for (const g of this.EXTRA_GROUP_WEIGHTS.keys()) putGroup(g);
    for (const k of this.KEYS) {
      const row = putGroup(k.group);
      row.keys++;
      if (this.isKeyActive(k, now)) row.activeKeys++;
    }
    const eff = g => {
      if (!g.active || (g.keys > 0 && g.activeKeys === 0)) { g.scheduledOff = g.weight !== 0; return 0; }
      return g.weight === null ? 1 : g.weight;
    };
    const out = [...list.values()], total = out.reduce((n, g) => n + eff(g), 0);
    for (const g of out) g.share = total ? Math.round(1000 * eff(g) / total) / 10 : 0;
    return { list: out, disabled: this.disabled };
  }
}
