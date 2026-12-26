// core/provider-router.mjs — 把 ModelRouter 的决定（有序的逻辑模型 + 允许的 provider）展开成有序的 provider×wire model 目标，
// 并在"每次真正发送之前"复核夜间准入。只看配置、会话绑定和时刻：不解析凭据、不选 key、不请求网络。
//   levels()          → [{ model, ruleId, kinds, targets: [RouteTarget] }]，每层是一个逻辑模型，层内按 provider 顺序
//   checkAdmission()  → 这一次发送（含重试、探测、count_tokens、排队拿到槽位之后）此刻还能不能发往这个 provider
import { inScheduledWindow, inScheduledWindows, legacyWindow, scheduledWindowEnd, scheduledWindowsEnd, scheduledWindowStart, scheduledWindowsStart } from './model-router.mjs';

export class ProviderRouter {
  // registry = ModelRegistry；getSnapshot() = 此刻生效的那一份配置快照（硬约束热更新以后，旧请求手里的旧快照不能绕过夜间截止）
  constructor({ registry, getSnapshot, now = () => Date.now() }) { this.registry = registry; this.getSnapshot = getSnapshot; this.now = now; }
  _upstreamEnabled(p, s, now) {
    if (s?.upstreamWeights && Object.prototype.hasOwnProperty.call(s.upstreamWeights, p) && s.upstreamWeights[p] === 0) return false;
    const sc = s?.upstreamSchedules?.[p];
    if (sc && sc.enabled) {
      const wins = Array.isArray(sc.windows) ? sc.windows : [{ days: sc.days, from: sc.from, to: sc.to, window: sc.window || legacyWindow(sc.from, sc.to) }];
      if (!inScheduledWindows(wins, now)) return false;
    }
    return true;
  }
  // decision = RouteDecision；binding = 会话对"请求的模型"的绑定（可能 null）；wireHints = { [逻辑模型]: 上游那边的写法 }（强制模型记下的原文）
  // preferRegistry = 新会话 / 安全点：层内回到配置里的首选顺序（同模型故障转移后想切回首选 provider）；否则绑定的 provider 排最前
  levels(decision, { binding = null, preferRegistry = false, wireHints = {} } = {}) {
    const allowed = decision.allowedProviders, grace = decision.grace, out = [];
    const s = this.getSnapshot(), now = this.now();
    for (let idx = 0; idx < decision.orderedModels.length; idx++) {
      const model = decision.orderedModels[idx];
      const fb = idx > 0 ? (decision.fallbacks?.[idx - 1] || null) : null;
      const explicitProvider = decision.orderedTargets?.[idx]?.provider || fb?.provider || (idx === 0 ? (decision.intentProvider || '') : '');
      const targetEffort = decision.orderedTargets?.[idx]?.effort || fb?.effort || (idx === 0 ? (decision.intentEffort || '') : '');
      if (model === 'go-free') {
        if ((!allowed || allowed.includes('opencode')) && this._upstreamEnabled('opencode', s, now)) {
          out.push({ model: 'go-free', kind: 'pool', isGoFree: true, parentIntent: decision.intentModel, outerIndex: idx, ruleId: fb?.ruleId || '', kinds: fb?.kinds || ['any'], entry: 'fallback', targets: [] });
        }
        continue;
      }
      const allowFilter = p => (!allowed || allowed.includes(p) || (grace && p === grace.provider && model === grace.model)) && this._upstreamEnabled(p, s, now);
      let ids = explicitProvider ? [explicitProvider].filter(allowFilter) : this.registry.providersOf(model).filter(allowFilter);
      if (ids.length > 1 && s?.upstreamWeights) {
        const wOf = p => (Object.prototype.hasOwnProperty.call(s.upstreamWeights, p) ? s.upstreamWeights[p] : 1);
        ids = ids.map((p, i) => ({ p, i, w: wOf(p) })).sort((a, b) => (b.w - a.w) || (a.i - b.i)).map(x => x.p);
      }
      if (binding && binding.model === model && ids.includes(binding.providerId) && !preferRegistry) ids = [binding.providerId, ...ids.filter(p => p !== binding.providerId)];
      // 上游那边的写法：强制模型用记下的原文；客户端要的那个模型照客户端的原文（glm-5.4[1m] 这种）；其余的用各自的归一名字
      const targets = ids.map(p => this.registry.target(model, p, wireHints[model] || (model === decision.requested ? decision.requestedRaw : ''), !!explicitProvider)).filter(Boolean).map(t => ({ ...t, keyPoolRef: t.providerId, effort: targetEffort }));
      if (targets.length) out.push({ model, ruleId: model === decision.intentModel ? decision.intentRuleId : (fb?.ruleId || ''), kinds: model === decision.intentModel ? ['any'] : (fb?.kinds || ['any']), targets });
    }
    return out;
  }
  // 夜间硬准入 + 统一 schedule_switches 的 restrict_source 硬约束
  checkAdmission(target, grace = null, now = this.now()) {
    const s = this.getSnapshot(), night = s?.night;
    if (night?.on && inScheduledWindow(night.window, night.days, now) && !night.providers.includes(target.providerId)) {
      const start = scheduledWindowStart(night.window, night.days, now), until = start === null ? 0 : start + night.graceMs;
      const graceOk = grace && grace.trusted && grace.provider === target.providerId && grace.model === target.logicalModel && start !== null && grace.since > 0 && grace.since < start && now < until;
      if (!graceOk) return { ok: false, reason: 'night', until: this.windowEnd(now) };
    }
    for (const c of (s?.restrictConstraints || [])) {
      if (c.blockedProvider !== target.providerId || !inScheduledWindows(c.windows, now)) continue;
      const start = scheduledWindowsStart(c.windows, now), until = start === null ? 0 : start + c.graceMs;
      const graceOk = grace && grace.trusted && grace.provider === target.providerId && grace.model === target.logicalModel && start !== null && grace.since > 0 && grace.since < start && now < until;
      if (!graceOk) return { ok: false, reason: 'schedule', until: scheduledWindowsEnd(c.windows, now) };
    }
    return { ok: true };
  }
  // 这一夜（这个窗口的这一轮）什么时候结束；全天窗口没有尽头
  windowEnd(now = this.now()) { const n = this.getSnapshot()?.night; return scheduledWindowEnd(n?.window, n?.days, now); }
}
