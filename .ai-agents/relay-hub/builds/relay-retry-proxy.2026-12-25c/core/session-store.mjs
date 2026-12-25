// core/session-store.mjs — 路由用的会话状态：每个 x-claude-code-session-id 的哈希一条，只存元数据（不存原始 ID、不存历史、不存 key）。
// 记的东西：活跃 / 最后完成的时刻、每个逻辑模型一项的绑定（session + 逻辑模型 → 模型 / provider / key，互不串）、强制模型、
// 待执行的切换（pendingSwitch）、夜间迁移时保存的白天恢复目标（绑定的可选字段 restore，按 requested 隔离）、页面用的统计和备注。
// 边界：只管状态和上限（session_max / TTL / 淘汰），不决定"该绑到哪"（ModelRouter 决定、入口在 2xx 之后调用 confirm 写入）。
// 路由 Map 和看板的"最近调用"是两回事：这里的上限是 session_max，和 recent_page_count 无关。

const NOTE_MAX = 300, NOTE_LEN = 40;
export const noteText = v => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NOTE_LEN) : '';   // 备注的文字：控制字符、连续的空白压成一个空格，两头去掉空白，超长截掉
const KEY64 = /^[\da-f]{64}$/, KEY12 = /^[\da-f]{12}$/;

export class SessionStore {
  constructor({ now = () => Date.now(), max = 10000, ttlMs = 4320 * 60e3, primaryId = 'new-api' } = {}) {
    this.now = now; this.max = max; this.ttlMs = ttlMs; this.primaryId = primaryId;
    this.map = new Map();                                 // 键 = 会话 ID 的 sha256 → 记录；顺序 = 最久没活动 → 最近
    this.notes = new Map();                               // 12 位会话摘要 → { text, at }
    this.overflow = 0;                                    // 因为"在途的会话已经占满上限"而没建成的会话数（有界过载）
    this.evicted = 0;
  }
  setLimits({ max, ttlMs } = {}) { if (max) this.max = max; if (ttlMs) this.ttlMs = ttlMs; }
  peek(key) { return (key && this.map.get(key)) || null; }
  byShort(id) {                                           // 按页面上的 12 位会话摘要找 → [键, 记录]；没有就是 [null, null]
    if (!KEY12.test(String(id || ''))) return [null, null];
    if (this.map.has(id)) return [id, this.map.get(id)];
    for (const [k, e] of this.map) if (k.length === 64 && k.startsWith(id)) return [k, e];
    return [null, null];
  }
  adopt(key) {                                            // 这个会话是旧版本的页面 JSON 转来的（只有前 12 位）→ 换成完整的键
    const short = key.slice(0, 12);
    if (this.map.has(key) || !this.map.has(short)) return;
    const entry = this.map.get(short);
    this.map.delete(short); this.map.set(key, entry);
  }
  evictable(e, allowForced = false) { return !e.active && (allowForced || (!e.force && !(e.priority > 0))); }
  priorityOf(key) {
    if (!key) return 0;
    const e = this.map.get(key) || (KEY64.test(key) ? this.map.get(key.slice(0, 12)) : null);
    return e && (e.priority === 1 || e.priority === -1) ? e.priority : 0;
  }
  setPriority(key, prio) {
    const e = this.ensure(key);
    if (!e) return false;
    const p = prio > 0 ? 1 : prio < 0 ? -1 : 0;
    if (p) e.priority = p; else delete e.priority;
    return true;
  }
  evict(keep, allowForced = false) {                      // 淘汰最久没活动的（map 里的顺序就是它）；在途的不能淘汰，强制了模型的排在最后
    for (const [id, e] of this.map) if (id !== keep && this.evictable(e, allowForced)) { this.map.delete(id); this.evicted++; return true; }
    return false;
  }
  // 取或建一条记录。满了先淘汰最久没活动、未强制、不在途的；淘汰不了（全在途）就返回 null —— 调用方回"过载"错误，不无限增长
  ensure(key, now = this.now()) {
    if (!key) return null;
    this.adopt(key);
    let e = this.map.get(key);
    if (e) return e;
    while (this.map.size >= this.max) if (!this.evict(null) && !this.evict(null, true)) { this.overflow++; return null; }
    e = this.map.get(key.slice(0, 12));                   // 旧版本页面 JSON 转来的（只有前 12 位）：拿来接着用，换成完整的键
    if (e) this.map.delete(key.slice(0, 12)); else e = { key, last: now, lastCompleted: 0, active: 0, bindings: new Map(), stats: null, switches: 0 };
    e.key = key;
    this.map.set(key, e);
    return e;
  }
  // 一次 /v1/messages 开始 / 结束。count_tokens 不走这两个（只 peek：不刷新活跃时间、不占迁移状态）
  begin(key, now = this.now()) {
    const e = this.ensure(key, now);
    if (!e) return null;
    e.active++; e.last = now;
    this.map.delete(key); this.map.set(key, e);
    return e;
  }
  end(key, at = this.now()) {
    const e = this.peek(key);
    if (!e) return;
    e.active = Math.max(0, e.active - 1);
    e.last = at; e.lastCompleted = at;
    this.map.delete(key); this.map.set(key, e);
  }
  binding(key, model) { const e = this.peek(key); return (e && e.bindings.get(model)) || null; }
  // 2xx 应答（或 SSE 确认有效响应）之后确认绑定。generation / CAS：并发请求各记下开始时的代数，旧请求的应答不能盖掉中间已经变了的绑定。
  // nightTarget：夜间新建会话第一次由 night-switch 接管时，评估算出的白天恢复目标（只存目标，不伪造已确认绑定 / key / trusted）。
  // b.clearRestore：恢复目标成功确认或更高优先级白天意图成功替代时清掉该 requested 的恢复记录；失败 / 兜底接管时保留。
  confirm(key, forModel, b, gen = 0, now = this.now(), nightTarget = null) {
    const e = this.ensure(key, now);
    if (!e) return false;
    const cur = e.bindings.get(forModel);
    if ((cur?.gen || 0) !== gen) return false;
    const same = cur && cur.model === b.model && cur.providerId === b.providerId;
    // want = 规则想要的模型（时段分流想要 GLM，但 GLM 全池限额、这次由兜底的 Flash 应答了）：之后到了安全点再回到它（见 ModelRouter 的 peak-return）
    const next = { model: b.model, providerId: b.providerId, keyId: b.keyId || '', keyTail: b.keyTail || '', group: b.group || '', since: same ? cur.since : now, by: b.by, want: b.want && b.want !== b.model ? b.want : '', trusted: true, lastOk: now, gen: gen + 1 };
    if (b.via) next.via = String(b.via);
    if (b.parentIntent) next.parentIntent = String(b.parentIntent);
    if (b.by === 'night-switch') {
      if (cur?.restore) next.restore = { ...cur.restore };
      else if (cur && !same) next.restore = { model: cur.model, providerId: cur.providerId, keyTail: cur.keyTail || '', group: cur.group || '', since: cur.since || 0, by: cur.by || '', want: cur.want || '', trusted: !!cur.trusted, confirmed: true };
      else if (!cur && nightTarget && typeof nightTarget.model === 'string' && nightTarget.model && typeof nightTarget.providerId === 'string' && nightTarget.providerId) next.restore = { model: nightTarget.model, providerId: nightTarget.providerId, keyTail: '', group: '', since: 0, by: String(nightTarget.by || ''), want: typeof nightTarget.want === 'string' ? nightTarget.want : '', trusted: false, confirmed: false };
    } else if (!b.clearRestore && cur?.restore) next.restore = { ...cur.restore };
    e.bindings.set(forModel, next);
    return true;
  }
  forceOf(key, on = true) { const e = key && this.map.get(key); return on && e && e.force ? e.force : null; }
  setForce(key, force) { const e = this.ensure(key); if (e) { if (force) e.force = force; else delete e.force; } return !!e; }
  sweep(now = this.now()) {                               // 每 60 秒一次：过期的、超出上限的淘汰（在途的不动，强制的最后）
    let n = 0;
    for (const [id, e] of this.map) if (!e.active && !e.force && now - e.last > this.ttlMs) { this.map.delete(id); n++; }
    while (this.map.size > this.max) if (!this.evict(null) && !this.evict(null, true)) break;
    return n;                                             // 备注不跟着会话淘汰（会话回来还能显示），它自己的上限是 NOTE_MAX
  }
  // ---- 会话备注（页面上的 12 位会话摘要 → 文字）。和会话记录分开放：会话被淘汰了备注还留着；跟着落盘 ----
  setNote(id, text) {                                     // text 空字符串 = 删除
    if (text) {
      if (this.notes.size >= NOTE_MAX && !this.notes.has(id)) this.notes.delete(this.notes.keys().next().value);
      this.notes.delete(id); this.notes.set(id, { text, at: this.now() });   // 删了再放：刚写过的排在最后（淘汰的是最早写的）
    } else this.notes.delete(id);
  }
  // ---- 落盘：[键, { last, bindings }, 统计, 强制]。绑定里只有模型 / provider / key 的末 4 位，没有 key 本身；有夜间恢复目标时在绑定项末尾加第 9 项；在途计数不存 ----
  snapshot(now = this.now()) {
    return [...this.map].map(([id, e]) => [id, { last: e.lastCompleted || e.last || 0,
      ...(e.priority === 1 || e.priority === -1 ? { priority: e.priority } : {}),
      bindings: [...e.bindings].map(([forModel, b]) => {
        const a = [forModel, b.model, b.providerId, b.keyTail || '', b.group || '', b.since || 0, b.by || '', b.want || ''];
        const ext = (b.via || b.parentIntent) ? { ...(b.via ? { via: b.via } : {}), ...(b.parentIntent ? { parentIntent: b.parentIntent } : {}) } : null;
        if (b.restore) a.push([b.restore.model, b.restore.providerId, b.restore.keyTail || '', b.restore.group || '', b.restore.since || 0, b.restore.by || '', b.restore.want || '', b.restore.trusted ? 1 : 0, b.restore.confirmed ? 1 : 0]);
        else if (ext) a.push(null);
        if (ext) a.push(ext);
        return a;
      }) },
      e.stats || null, e.force ? { model: e.force.model, as: e.force.as, ...(e.force.effort ? { effort: e.force.effort } : {}), ...(e.force.fallback === false ? { fallback: false } : {}), ...(e.force.immediate === true ? { immediate: true } : {}), at: e.force.at } : null]);
  }
  restore(list, { statsOf, forceOk, providerOf } = {}) {  // 读回一份（16h 的 v1 或本版的 v2）。statsOf = 统计那一段的校验函数、providerOf = 逻辑模型 → 首选 provider（入口提供）；不合法的项只丢那一项
    let n = 0;
    const bind = (a, forModel) => {
      if (!Array.isArray(a) || a.length < 2 || typeof a[1] !== 'string' || typeof a[2] !== 'string') return null;
      const b = { forModel, model: a[1], providerId: a[2], keyTail: String(a[3] || '').slice(0, 8), group: String(a[4] || '').slice(0, 16), since: Number(a[5]) || 0, by: String(a[6] || ''), want: typeof a[7] === 'string' ? a[7] : '', trusted: false, gen: 0 };
      const r = Array.isArray(a[8]) ? a[8] : null;
      if (r && r.length >= 2 && typeof r[0] === 'string' && r[0] && typeof r[1] === 'string' && r[1]) b.restore = { model: r[0], providerId: r[1], keyTail: String(r[2] || '').slice(0, 8), group: String(r[3] || '').slice(0, 16), since: Number(r[4]) || 0, by: String(r[5] || ''), want: typeof r[6] === 'string' ? r[6] : '', trusted: r[7] === 1 || r[7] === true, confirmed: r[8] === 1 || r[8] === true };
      const ext = a[9] && typeof a[9] === 'object' && !Array.isArray(a[9]) ? a[9] : null;
      if (ext) {
        if (typeof ext.via === 'string' && ext.via) b.via = ext.via.slice(0, 60);
        if (typeof ext.parentIntent === 'string' && ext.parentIntent) b.parentIntent = ext.parentIntent.slice(0, 120);
      }
      return b;
    };
    for (const s of Array.isArray(list) ? list : []) {
      if (!Array.isArray(s) || this.map.size >= this.max) continue;
      const key = String(s[0]), stats = statsOf ? statsOf(s[2]) : s[2] || null;
      if (KEY12.test(key) ? !stats || stats.id !== key : !KEY64.test(key)) continue;   // 12 位的键必须就是统计里的会话摘要
      const old = s[1] && typeof s[1] === 'object' && !Array.isArray(s[1]) ? s[1] : null;
      const entry = { key, last: old && Number.isFinite(old.last) ? old.last : 0, lastCompleted: old && Number.isFinite(old.last) ? old.last : 0, active: 0, bindings: new Map(), stats, switches: 0 };
      if (old && (old.priority === 1 || old.priority === -1)) entry.priority = old.priority;
      if (old && Array.isArray(old.bindings)) for (const a of old.bindings) { const b = bind(a, String(a[0])); if (b) entry.bindings.set(b.forModel, b); }
      else if (old && 'glm' in old) {                     // 16h 的状态文件：绑定只有一个"是不是在 GLM 上"的标记（只对 Flash 的请求有意义）
        entry.bindings.set('deepseek-v4.1-flash', { forModel: 'deepseek-v4.1-flash', model: old.glm === true ? 'glm-5.4' : 'deepseek-v4.1-flash', providerId: old.glm === true ? this.primaryId : (providerOf ? providerOf('deepseek-v4.1-flash') : '') || this.primaryId, keyTail: '', group: '', since: entry.last, by: old.glm === true ? 'weekday-peak' : 'requested-model', trusted: false, gen: 0 });
      }
      if (!entry.bindings.size && !stats) continue;       // 两样都没有（存盘那一刻刚进来、还没应答的会话）：不用留
      const f = s[3] && typeof s[3] === 'object' ? s[3] : null;
      const force = forceOk ? forceOk(f) : null;          // 只核对"像个模型名"，不核对可选清单（刚启动时清单还不全）
      if (force) entry.force = force;
      this.map.set(key, entry);
      if (stats) n++;
    }
    return n;
  }
}
