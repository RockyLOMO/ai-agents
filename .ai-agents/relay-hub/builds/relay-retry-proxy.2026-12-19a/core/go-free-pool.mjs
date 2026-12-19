// core/go-free-pool.mjs — OpenCode Go 免费模型自动发现、受控探针、40/25/15/20 评分与 go-free 路由段构建。
// 边界：只依赖 Node 内置模块和 core/{config-store,model-router,provider-adapter}.mjs（单向无环，零第三方依赖）。
// 所有时间均为 UTC epoch 毫秒；UI 展示时由调用方转成北京时间。不保存密钥、账单、响应原文或提示词。
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic, GO_FREE_ALIAS, GO_FREE_DEFAULTS, GO_SUBSCRIPTION_FALLBACKS, validateGoFreeConfig } from './config-store.mjs';
import { canon, validateSwitch, estimateContext, historyNeeds } from './model-router.mjs';
import { sseDecoder } from './provider-adapter.mjs';

export { GO_FREE_ALIAS, GO_FREE_DEFAULTS, GO_SUBSCRIPTION_FALLBACKS, validateGoFreeConfig };
export const GO_PROVIDER = 'opencode';
export const TRUSTED_GO_ORIGIN = 'https://opencode.ai';
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
export const CATALOG_MAX_BYTES = 2 * 1024 * 1024;
export const CATALOG_MAX_ITEMS = 2048;
export const FREE_IDS_MAX = 128;
export const KNOWN_IDS_MAX = 4096;
export const PROBE_MAX_BYTES = 128 * 1024;
export const PROBE_TIMEOUT_MS = 20000;
export const PROBE_TTFT_TIMEOUT_MS = 12000;
export const PROBE_TTL_MS = 24 * 3600e3;
export const PROBE_SPACING_MS = 2000;
export const MANUAL_REFRESH_COOLDOWN_MS = 60000;
export const HEALTH_WINDOW_MS = 24 * 3600e3;
export const HEALTH_SAMPLES_MAX = 8;
const RETRY_BACKOFF_MIN = [1, 5, 15];
const MIN = 60e3;
const DAY_MS = 86400e3;
const MAX_COOL_MS = 300e3;
const BASE_COOL_MS = 15e3;
const PREFIX_RE = /^(opencode_go|opencode-go)\/(.+)$/i;
const EMPTY_SET = new Set();
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

// 版本化官方免费证据表（§2.2 初始三项；每次刷新仍校验认证账号目录，不作为永久白名单）
export const OFFICIAL_FREE_EVIDENCE = Object.freeze({
  'subq-savant-1.4-free': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'limited-time free' }),
  'iceman-contributor-free': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'contributor free' }),
  'beam-contributor': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'contributor free (limited regions)' }),
});

// 榜单优先级（§4.2）：SWE-bench Verified > LiveCodeBench > Aider，90 天内有效
const BENCH_PRIORITY = ['SWE-bench Verified', 'LiveCodeBench', 'Aider'];
const BENCH_MAX_AGE_MS = 90 * DAY_MS;

const PROBE_BODY_TEMPLATE = {
  max_tokens: 256,
  stream: true,
  messages: [{ role: 'user', content: 'Compute JS [2,3].reduce((a,b)=>a+b,0). Call report_sum once with the result. No prose.' }],
  tools: [{
    name: 'report_sum',
    description: 'Report sum',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'integer' } },
      required: ['value'],
      additionalProperties: false,
    },
  }],
  tool_choice: { type: 'auto' },
};

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isPosSafeInt = v => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

export function isTrustedGoBaseUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl || ''));
    return u.origin === TRUSTED_GO_ORIGIN && u.pathname.startsWith('/inference/go/') && !u.username && !u.password && !u.search && !u.hash;
  } catch { return false; }
}

export function classifyGoRequest(raw, { knownFreeIds = null, catalogIds = null, pinnedIds = null, staticKnown = () => false, isGoStatic = () => false } = {}) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { kind: 'normal', requested: '', requestedRaw: '' };
  const pm = PREFIX_RE.exec(trimmed);
  const hasPrefix = !!pm;
  const inner = hasPrefix ? pm[2].trim() : trimmed;
  const id = canon(inner);
  if (id === GO_FREE_ALIAS) {
    if (hasPrefix) return { kind: 'invalid', status: 400, code: 'go-free-invalid', message: 'go-free cannot use a provider prefix.' };
    return { kind: 'pool', requested: GO_FREE_ALIAS, requestedRaw: trimmed };
  }
  const inSet = s => !!(s && s.has(id));
  const isKnownFree = inSet(catalogIds) || inSet(pinnedIds) || inSet(knownFreeIds) || /-free$/i.test(id);
  if (isKnownFree) {
    if (staticKnown(id)) return { kind: 'collision', status: 403, code: 'go-free-collision', pinnedId: id, requested: id, requestedRaw: inner, message: `Model ${id} conflicts between static routing and Go free pool.` };
    return { kind: 'pinned', pinnedId: id, requested: id, requestedRaw: inner, hasPrefix };
  }
  if (hasPrefix) {
    if (isGoStatic(id)) return { kind: 'normal', requested: id, requestedRaw: inner, strippedPrefix: true };
    return { kind: 'unknown-prefixed', status: 404, code: 'go-free-unknown', requested: id, requestedRaw: inner, message: `Unknown OpenCode Go model: ${id}` };
  }
  return { kind: 'normal', requested: id, requestedRaw: trimmed };
}

// 检查 cost 下所有适用分支：text.input/output 必须为有限数字 0；其他已提供价格字段不能为正或不明类型
function inspectPricing(cost) {
  if (!isObj(cost) || !isObj(cost.text)) return { ok: false, state: 'missing-price', reason: 'price-missing' };
  const inp = cost.text.input, out = cost.text.output;
  if (!isObj(inp) || !isObj(out) || typeof inp.price !== 'number' || typeof out.price !== 'number' || !Number.isFinite(inp.price) || !Number.isFinite(out.price)) {
    return { ok: false, state: 'missing-price', reason: 'price-missing' };
  }
  if (inp.price < 0 || out.price < 0) return { ok: false, state: 'invalid-price', reason: 'price-invalid' };
  if (inp.price > 0 || out.price > 0) return { ok: false, state: 'paid', reason: 'paid' };
  const checkNode = (val, depth = 0) => {
    if (val === undefined || val === null) return { ok: true };
    if (depth > 4) return { ok: false, reason: 'price-branch-unknown' };
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) return { ok: false, reason: 'price-invalid' };
      return val === 0 ? { ok: true } : { ok: false, reason: 'paid' };
    }
    if (Array.isArray(val)) {
      for (const it of val) { const r = checkNode(it, depth + 1); if (!r.ok) return r; }
      return { ok: true };
    }
    if (isObj(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (k === 'currency' || k === 'unit' || k === 'note' || k === 'description' || k === 'threshold' || k === 'max_tokens' || k === 'min_tokens') continue;
        if (k === 'price' || k === 'read' || k === 'write' || k === 'creation' || k === 'cache_read' || k === 'cache_write' || k === 'input' || k === 'output' || k === 'tiers' || k === 'cache' || k === 'reasoning' || k === 'text') {
          const r = checkNode(v, depth + 1); if (!r.ok) return r;
        } else if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          return { ok: false, reason: 'paid' };
        }
      }
      return { ok: true };
    }
    return { ok: false, reason: 'price-branch-unknown' };
  };
  for (const [k, v] of Object.entries(cost)) {
    if (k === 'currency' || k === 'unit') continue;
    if (k === 'text') {
      for (const [tk, tv] of Object.entries(v)) {
        if (tk === 'input' || tk === 'output') {
          for (const [pk, pv] of Object.entries(tv)) {
            if (pk === 'price' || pk === 'currency' || pk === 'unit' || pk === 'note') continue;
            const r = checkNode(pv, 1); if (!r.ok) return { ok: false, state: r.reason === 'paid' ? 'paid' : 'unverified-price', reason: r.reason };
          }
        } else {
          const r = checkNode(tv, 1); if (!r.ok) return { ok: false, state: r.reason === 'paid' ? 'paid' : 'unverified-price', reason: r.reason };
        }
      }
    } else if (k === 'cache' || k === 'tiers' || k === 'reasoning' || k === 'image' || k === 'audio' || k === 'video') {
      const r = checkNode(v, 1); if (!r.ok) return { ok: false, state: r.reason === 'paid' ? 'paid' : 'unverified-price', reason: r.reason };
    }
  }
  return { ok: true, state: 'zero', reason: '' };
}

function parseExpiry(raw) {
  const candidates = [raw.expires_at, raw.expiresAt, raw.free_until, raw.go?.expires_at, raw.go?.free_until].filter(Boolean);
  let earliest = Infinity;
  for (const c of candidates) {
    const t = typeof c === 'number' ? c : Date.parse(String(c));
    if (Number.isFinite(t) && t > 0 && t < earliest) earliest = t;
  }
  return Number.isFinite(earliest) ? earliest : 0;
}

export function normalizeModel(raw, { now = Date.now(), allowTraining = true, denySet = null, staticCollision = () => false, keyId = '' } = {}) {
  if (!isObj(raw)) return { ok: false, id: '', wireId: '', reason: 'invalid-entry' };
  const wireId = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(wireId)) return { ok: false, id: wireId.toLowerCase(), wireId, reason: 'invalid-id' };
  const id = wireId.toLowerCase();
  if (id === GO_FREE_ALIAS) return { ok: false, id, wireId, reason: 'reserved-alias' };
  const base = {
    id,
    wireId,
    keyId,
    fetchedAt: now,
    expiresAt: parseExpiry(raw),
    priceState: 'unknown',
    training: 'unknown',
    zdr: null,
    limitedRegions: false,
    evidence: null,
    caps: null,
    metaSig: '',
  };
  if (denySet && denySet.has(id)) return { ...base, ok: false, reason: 'denied' };
  if (staticCollision(id)) return { ...base, ok: false, reason: 'static-collision' };
  if (raw.enabled === false || raw.disabled === true || raw.deprecated === true || raw.status === 'disabled' || raw.status === 'retired') {
    return { ...base, ok: false, reason: 'disabled' };
  }
  if (raw.native_only === true || raw.opencode_only === true || raw.go?.native_only === true || raw.go?.opencode_only === true || raw.go?.client === 'opencode-only') {
    return { ...base, ok: false, reason: 'native-only' };
  }
  const type = typeof raw.type === 'string' ? raw.type.toLowerCase() : '';
  if (!type) return { ...base, ok: false, priceState: 'unverified', reason: 'unverified-type' };
  if (type !== 'chat' && type !== 'text') return { ...base, ok: false, reason: 'non-chat' };
  const modalitiesOut = Array.isArray(raw.modalities?.output) ? raw.modalities.output.map(x => String(x).toLowerCase()) : null;
  if (modalitiesOut && modalitiesOut.length && !modalitiesOut.includes('text')) return { ...base, ok: false, reason: 'non-text-output' };
  const toolCap = raw.capabilities?.tool_call ?? raw.capabilities?.tool_use ?? raw.tool_call ?? raw.tool_use;
  if (toolCap === false || (isObj(toolCap) && toolCap.supported === false)) return { ...base, ok: false, reason: 'no-tools' };
  if (base.expiresAt && base.expiresAt <= now) return { ...base, ok: false, reason: 'expired' };
  const monthlyUsage = raw.go && Object.prototype.hasOwnProperty.call(raw.go, 'monthly_usage') ? raw.go.monthly_usage : undefined;
  const price = inspectPricing(raw.cost);
  base.priceState = price.state;
  const goTraining = raw.go?.training;
  base.training = goTraining === true ? true : goTraining === false ? false : 'unknown';
  base.zdr = raw.go?.zdr === true ? true : raw.go?.zdr === false ? false : null;
  base.limitedRegions = raw.go?.limited_regions === true || raw.limited_regions === true;
  if (raw.go?.region_available === false || raw.region_available === false) return { ...base, ok: false, reason: 'region-blocked' };
  if (monthlyUsage === '∞' || monthlyUsage === 'infinity' || monthlyUsage === Infinity) {
    return { ...base, ok: false, priceState: 'infinity-unverified', reason: 'infinity-unverified' };
  }
  if (!price.ok) return { ...base, ok: false, reason: price.reason };
  if (typeof monthlyUsage === 'number' && Number.isFinite(monthlyUsage) && monthlyUsage > 0) {
    return { ...base, ok: false, priceState: 'subscription', reason: 'subscription-usage' };
  }
  const official = OFFICIAL_FREE_EVIDENCE[id] || null;
  const freeSuffix = /-free$/i.test(id);
  const catalogFree = monthlyUsage === null && freeSuffix;
  if (official) base.evidence = { kind: 'official', source: official.source, at: official.at };
  else if (catalogFree) base.evidence = { kind: 'catalog-zero-free', source: 'go-catalog', at: new Date(now).toISOString().slice(0, 10) };
  else if (raw.go?.free === true && monthlyUsage === null) base.evidence = { kind: 'catalog-flag-free', source: 'go-catalog', at: new Date(now).toISOString().slice(0, 10) };
  else return { ...base, ok: false, priceState: 'unverified-free', reason: 'no-free-evidence' };
  if (!isObj(raw.limit) || !isPosSafeInt(raw.limit.context) || !isPosSafeInt(raw.limit.output)) {
    return { ...base, ok: false, priceState: 'unverified', reason: 'unverified-limits' };
  }
  const inputLimit = isPosSafeInt(raw.limit.input) ? raw.limit.input : null;
  const modalitiesIn = Array.isArray(raw.modalities?.input) ? raw.modalities.input.map(x => String(x).toLowerCase()) : null;
  const vision = raw.capabilities?.vision === true || raw.capabilities?.image === true || (modalitiesIn ? modalitiesIn.includes('image') : 'unknown');
  const structuredOutput = raw.capabilities?.structured_output === true;
  const reasoning = raw.capabilities?.reasoning === true || raw.capabilities?.reasoning?.supported === true;
  const toolChoices = Array.isArray(raw.capabilities?.tool_choice) ? raw.capabilities.tool_choice.map(x => String(x))
    : Array.isArray(raw.tool_choice) ? raw.tool_choice.map(x => String(x)) : null;
  const countTokens = raw.capabilities?.count_tokens === true ? true : raw.capabilities?.count_tokens === false ? false : 'unknown';
  const caps = {
    context_window: raw.limit.context,
    max_output_tokens: raw.limit.output,
    input_limit: inputLimit,
    thinking: reasoning ? 'enabled' : 'unknown',
    vision: vision === true ? true : vision === false ? false : 'unknown',
    tool_use: toolCap === true || (isObj(toolCap) && toolCap.supported === true) ? true : 'unknown',
    parallel_tool_use: raw.capabilities?.parallel_tool_use === true ? true : raw.capabilities?.parallel_tool_use === false ? false : 'unknown',
    tool_reference: raw.capabilities?.tool_reference === true ? true : raw.capabilities?.tool_reference === false ? false : 'unknown',
    count_tokens: countTokens,
    history_compat_group: null,
    midloop_verified: false,
    mcp_tool_use_history: raw.capabilities?.mcp_tool_use_history === true ? true : raw.capabilities?.mcp_tool_use_history === false ? false : 'unknown',
    usage: 'anthropic',
    structured_output: structuredOutput,
    reasoning_supported: reasoning,
    tool_choices: toolChoices,
    source: 'catalog',
    at: new Date(now).toISOString().slice(0, 10),
  };
  base.caps = caps;
  base.metaSig = JSON.stringify([wireId, type, caps.context_window, caps.max_output_tokens, caps.input_limit, base.priceState, base.training, base.limitedRegions, base.expiresAt, base.evidence?.kind, structuredOutput, reasoning, toolCap === true ? 1 : toolCap === false ? 0 : -1]);
  if (!allowTraining && base.training !== false) {
    return { ...base, ok: false, reason: base.training === true ? 'training-disallowed' : 'training-unknown' };
  }
  return { ...base, ok: true, reason: '' };
}

export function parseCatalog(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return { ok: false, error: 'bad-json', data: [] }; }
  if (!isObj(obj) || obj.object !== 'list' || !Array.isArray(obj.data)) return { ok: false, error: 'bad-schema', data: [] };
  if (obj.data.length > CATALOG_MAX_ITEMS) return { ok: false, error: 'too-many-items', data: [] };
  return { ok: true, error: '', data: obj.data };
}

export function pickBenchmarkTier(id, benchmarks, now = Date.now()) {
  if (!benchmarks || !Array.isArray(benchmarks)) return null;
  for (const benchName of BENCH_PRIORITY) {
    let best = null;
    for (const row of benchmarks) {
      if (!row || String(row.id || '').toLowerCase() !== id) continue;
      if (row.benchmark !== benchName) continue;
      const t = typeof row.date === 'number' ? row.date : Date.parse(String(row.date || ''));
      if (!Number.isFinite(t) || now - t > BENCH_MAX_AGE_MS || t > now + DAY_MS) continue;
      if (typeof row.score !== 'number' || !Number.isFinite(row.score) || row.score < 0 || row.score > 100) continue;
      if (!best || t > best.at) best = { score: row.score, source: `${benchName} (${row.url || 'local'})`, at: t };
    }
    if (best) return best;
  }
  return null;
}

export function scoreCandidate(rec, health, config = GO_FREE_DEFAULTS, benchmarks = null, now = Date.now(), { assumeToolVerified = false, initialHealthPlaceholder = false } = {}) {
  const id = rec.id;
  let tier = 50, tierSource = 'unrated';
  if (config?.tiers) {
    const exact = Object.prototype.hasOwnProperty.call(config.tiers, rec.wireId) ? config.tiers[rec.wireId]
      : Object.prototype.hasOwnProperty.call(config.tiers, id) ? config.tiers[id]
        : Object.entries(config.tiers).find(([k]) => k.toLowerCase() === id)?.[1];
    if (typeof exact === 'number' && Number.isInteger(exact)) { tier = exact; tierSource = 'config'; }
  }
  if (tierSource === 'unrated') {
    const b = pickBenchmarkTier(id, benchmarks, now);
    if (b) { tier = b.score; tierSource = b.source; }
  }
  const B = 0.4 * tier;
  const toolVerified = assumeToolVerified || !!(rec.probeOk && (!rec.probeExpiresAt || rec.probeExpiresAt > now));
  const F = (toolVerified ? 15 : 0) + (rec.caps?.structured_output ? 5 : 0) + (rec.caps?.reasoning_supported ? 5 : 0);
  const ctx = rec.caps?.context_window || 0;
  const C = ctx > 0 ? 15 * clamp(Math.log2(ctx / 32768) / 7, 0, 1) : 0;
  let H = 10, sampleCount = 0, successCount = 0, medianTtftMs = 6500;
  if (!initialHealthPlaceholder) {
    const cutoff = now - HEALTH_WINDOW_MS;
    const samples = (health?.samples || []).filter(s => s && s.at >= cutoff && s.at <= now + 5000).slice(-HEALTH_SAMPLES_MAX);
    sampleCount = samples.length;
    successCount = samples.filter(s => s.ok).length;
    const ttfts = samples.filter(s => s.ok && Number.isFinite(s.ttftMs) && s.ttftMs >= 0).map(s => s.ttftMs).sort((a, b) => a - b);
    if (ttfts.length) {
      const mid = Math.floor(ttfts.length / 2);
      medianTtftMs = ttfts.length % 2 === 1 ? ttfts[mid] : (ttfts[mid - 1] + ttfts[mid]) / 2;
    }
    H = 12 * (successCount + 1) / (sampleCount + 2) + 8 * clamp((12000 - medianTtftMs) / 11000, 0, 1);
  }
  const total = B + F + C + H;
  return {
    total,
    display: total.toFixed(2),
    B,
    F,
    C,
    H,
    tier,
    tierSource,
    sampleCount,
    successCount,
    medianTtftMs,
  };
}

export function compareRanked(a, b) {
  if (b.score.total !== a.score.total) return b.score.total - a.score.total;
  if (b.score.B !== a.score.B) return b.score.B - a.score.B;
  if (b.score.F !== a.score.F) return b.score.F - a.score.F;
  const ctxA = a.caps?.context_window || 0, ctxB = b.caps?.context_window || 0;
  if (ctxB !== ctxA) return ctxB - ctxA;
  return a.id.localeCompare(b.id);
}

// 严格解析探针 SSE 响应：必须 HTTP 200、合法 message_start、唯一 report_sum、参数恰为 {"value":5}、stop_reason=tool_use、message_stop
export function createProbeStreamParser(startAt, now = () => Date.now()) {
  let msgStart = false, msgStop = false, stopReason = '', streamErr = '', ttftMs = 0;
  const toolBlocks = new Map(); // index -> { name, initInput, jsonParts, count }
  let totalToolStarts = 0;
  const dec = sseDecoder((ev, data) => {
    if (ev === 'ping' || ev === '' && !data) return;
    let j = null;
    try { j = data ? JSON.parse(data) : null; } catch { streamErr = 'bad-json'; return; }
    if (ev === 'error' || j?.type === 'error') { streamErr = 'sse-error'; return; }
    if (ev === 'message_start') {
      if (j?.type === 'message_start' && isObj(j.message)) msgStart = true;
      return;
    }
    if (ev === 'content_block_start') {
      const idx = j?.index;
      const cb = j?.content_block;
      if (isObj(cb) && cb.type === 'tool_use') {
        totalToolStarts++;
        if (cb.name && !ttftMs) ttftMs = Math.max(0, now() - startAt);
        const init = cb.input && isObj(cb.input) && Object.keys(cb.input).length > 0 ? cb.input : null;
        toolBlocks.set(idx, { name: String(cb.name || ''), initInput: init, jsonParts: [] });
      }
      return;
    }
    if (ev === 'content_block_delta') {
      const d = j?.delta;
      if (!d) return;
      if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        if (!ttftMs && d.partial_json.trim()) ttftMs = Math.max(0, now() - startAt);
        const blk = toolBlocks.get(j.index);
        if (blk) blk.jsonParts.push(d.partial_json);
      } else if (d.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0) {
        if (!ttftMs) ttftMs = Math.max(0, now() - startAt);
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking.length > 0) {
        if (!ttftMs) ttftMs = Math.max(0, now() - startAt);
      }
      return;
    }
    if (ev === 'message_delta') {
      if (j?.delta?.stop_reason) stopReason = String(j.delta.stop_reason);
      return;
    }
    if (ev === 'message_stop') {
      msgStop = true;
    }
  });
  return {
    push: chunk => dec(chunk),
    finish: () => {
      dec.end();
      if (streamErr) return { ok: false, reason: streamErr, ttftMs };
      if (!msgStart) return { ok: false, reason: 'missing-message-start', ttftMs };
      if (!msgStop) return { ok: false, reason: 'missing-message-stop', ttftMs };
      if (stopReason !== 'tool_use') return { ok: false, reason: 'wrong-stop-reason', ttftMs };
      if (totalToolStarts !== 1 || toolBlocks.size !== 1) return { ok: false, reason: 'wrong-tool-count', ttftMs };
      const blk = toolBlocks.values().next().value;
      if (blk.name !== 'report_sum') return { ok: false, reason: 'wrong-tool-name', ttftMs };
      let parsed = null;
      const joined = blk.jsonParts.join('').trim();
      if (joined) {
        try { parsed = JSON.parse(joined); } catch { return { ok: false, reason: 'bad-tool-args', ttftMs }; }
        if (blk.initInput && isObj(parsed)) parsed = { ...blk.initInput, ...parsed };
      } else if (blk.initInput) {
        parsed = blk.initInput;
      }
      if (!isObj(parsed)) return { ok: false, reason: 'bad-tool-args', ttftMs };
      const keys = Object.keys(parsed);
      if (keys.length !== 1 || keys[0] !== 'value' || parsed.value !== 5 || !Number.isInteger(parsed.value)) {
        return { ok: false, reason: 'wrong-tool-value', ttftMs };
      }
      return { ok: true, reason: '', ttftMs: ttftMs || Math.max(0, now() - startAt) };
    },
    hasTtft: () => ttftMs > 0,
  };
}

export class GoFreePool {
  constructor({
    transport,
    getGoEndpoint = () => null,
    getPool = () => null,
    getConfig = () => GO_FREE_DEFAULTS,
    isAdmitted = () => true,
    stateDir = '',
    now = () => Date.now(),
    log = () => {},
    build = 'dev',
    staticKnown = () => false,
    isGoStatic = () => false,
    getBenchmarks = () => null,
    probeSpacingMs = PROBE_SPACING_MS,
  } = {}) {
    this.transport = transport;
    this.getGoEndpoint = getGoEndpoint;
    this.getPool = getPool;
    this.getConfig = getConfig;
    this.isAdmitted = isAdmitted;
    this.stateDir = stateDir;
    this.stateFile = stateDir ? path.join(stateDir, 'go-free-state.v1.json') : '';
    this.now = now;
    this.log = log;
    this.build = build;
    this.staticKnown = staticKnown;
    this.isGoStatic = isGoStatic;
    this.getBenchmarks = getBenchmarks;
    this.probeSpacingMs = probeSpacingMs;

    this.started = false;
    this.stopped = false;
    this.configEpoch = 0;
    this.keyEpoch = 0;
    this.generation = 0;
    this.segmentSeq = 0;
    this.lastKeySig = '';
    this.lastConfigSig = '';

    this.stateLoaded = false;
    this.stateCorrupt = false;
    this.knownFreeIds = new Set();
    this.probeDayUtc = utcDay(this.now());
    this.probeUsed = 0;
    this.persistQueue = Promise.resolve();

    this.refreshTimer = null;
    this.refreshBusy = false;
    this.refreshPending = false;
    this.refreshAbort = null;
    this.failCount = 0;
    this.nextRefreshAt = 0;
    this.lastManualAt = 0;
    this.catalogCooldownUntil = 0;
    this.lastProbeAt = 0;
    this.probeInFlight = false;
    this.manualProbeQueue = []; // [{ keyId, id }]
    this.keyBlocked = new Map(); // keyId -> reason
    this.quarantined = new Set(); // conflicted IDs
    this.health = new Map(); // scopeKey -> { coolUntil, consecFails, halfOpen, samples: [{ at, ok, ttftMs }] }
    this.probeCache = new Map(); // `${keyId}|${id}` -> { ok, probeAt, expiresAt, metaSig, reason }
    this.lastProbeTime = new Map(); // `${keyId}|${id}` -> ms
    this.lastToastKey = '';
    this.pendingAlert = null;
    this.overLimitAlert = false;
    this.catalogLimitHit = false;
    this.traces = [];
    this._pinnedCfgRef = null;
    this._pinnedSet = EMPTY_SET;
    this._catalogSnapRef = null;
    this._catalogIds = EMPTY_SET;

    this.snapshot = this._emptySnapshot('off');
  }

  _emptySnapshot(state = 'off', lastErrorCode = '') {
    return Object.freeze({
      generation: this.generation,
      state,
      fetchedAt: 0,
      expiresAt: 0,
      byKeyModel: new Map(),
      byModel: new Map(),
      ranked: [],
      unavailable: [],
      leader: null,
      lastErrorCode,
    });
  }

  _activeKeys() {
    const pool = this.getPool();
    if (!pool || !Array.isArray(pool.KEYS)) return [];
    return pool.KEYS.filter(k => k && k.key && pool.groupWeight(k.group) > 0);
  }

  _healthKey(id, keyObj = null) {
    const ws = keyObj?.account || 'instance';
    return `${ws}|${id}`;
  }

  _getHealth(id, keyObj = null) {
    const k = this._healthKey(id, keyObj);
    let h = this.health.get(k);
    if (!h) this.health.set(k, h = { coolUntil: 0, consecFails: 0, halfOpen: false, samples: [] });
    return h;
  }

  _syncUtcDay(now = this.now()) {
    const today = utcDay(now);
    if (today > this.probeDayUtc) {
      this.probeDayUtc = today;
      this.probeUsed = 0;
    }
    // 时钟回拨保护：today < this.probeDayUtc 时不清零
  }

  _loadState() {
    if (this.stateLoaded || !this.stateFile) return;
    this.stateLoaded = true;
    try {
      const text = fs.readFileSync(this.stateFile, 'utf8');
      const o = JSON.parse(text);
      if (!isObj(o) || o.version !== 1 || !Array.isArray(o.knownFreeIds) || typeof o.probeDayUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.probeDayUtc) || !Number.isInteger(o.probeUsed) || o.probeUsed < 0) {
        throw Error('invalid state schema');
      }
      if (o.knownFreeIds.length > KNOWN_IDS_MAX) throw Error('knownFreeIds exceeds limit');
      for (const id of o.knownFreeIds) {
        if (typeof id !== 'string' || !ID_RE.test(id)) throw Error('invalid id in knownFreeIds');
        this.knownFreeIds.add(id.toLowerCase());
      }
      this.probeDayUtc = o.probeDayUtc;
      this.probeUsed = o.probeUsed;
      this._syncUtcDay(this.now());
      this.stateCorrupt = false;
    } catch (e) {
      if (e.code === 'ENOENT') {
        this.stateCorrupt = false;
        this._syncUtcDay(this.now());
        return;
      }
      this.stateCorrupt = true;
      this.log(`go-free: 状态文件损坏，暂停新增探测与新增放行：${e.code || e.message}`);
    }
  }

  async _persistState() {
    if (!this.stateFile || !this.started) return false;
    const payload = JSON.stringify({
      version: 1,
      knownFreeIds: [...this.knownFreeIds],
      probeDayUtc: this.probeDayUtc,
      probeUsed: this.probeUsed,
    }, null, 2) + '\n';
    const write = async () => {
      try {
        await fs.promises.mkdir(path.dirname(this.stateFile), { recursive: true });
        await writeFileAtomic(this.stateFile, payload);
        return true;
      } catch (e) {
        this.stateCorrupt = true;
        this.log(`go-free: 状态文件写入失败，暂停新增探测与新增放行：${e.code || e.message}`);
        return false;
      }
    };
    const p = this.persistQueue.then(write, write);
    this.persistQueue = p.catch(() => false);
    return p;
  }

  _catalogIdsSet() {
    if (this._catalogSnapRef === this.snapshot) return this._catalogIds;
    const snap = this.snapshot;
    let s = EMPTY_SET;
    if (snap.byModel.size > 0 || snap.unavailable.length > 0) {
      s = new Set();
      for (const id of snap.byModel.keys()) s.add(id);
      for (const u of snap.unavailable) if (u.id) s.add(u.id);
    }
    this._catalogSnapRef = snap;
    this._catalogIds = s;
    return s;
  }

  _pinnedIdsSet(cfg) {
    const arr = cfg?.pinned_ids;
    if (this._pinnedCfgRef === arr) return this._pinnedSet;
    const s = Array.isArray(arr) && arr.length ? new Set(arr.map(x => String(x).toLowerCase())) : EMPTY_SET;
    this._pinnedCfgRef = arr;
    this._pinnedSet = s;
    return s;
  }

  classifyRequest(raw, preCanon = '') {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const catalogIds = this._catalogIdsSet();
    const pinnedIds = this._pinnedIdsSet(cfg);
    if (preCanon) {
      const str = String(raw ?? '');
      if (str.indexOf('/') < 0 && preCanon !== GO_FREE_ALIAS && !catalogIds.has(preCanon) && !pinnedIds.has(preCanon) && !this.knownFreeIds.has(preCanon) && !preCanon.endsWith('-free')) {
        return { kind: 'normal', requested: preCanon, requestedRaw: str.trim() };
      }
    }
    return classifyGoRequest(raw, {
      knownFreeIds: this.knownFreeIds,
      catalogIds,
      pinnedIds,
      staticKnown: this.staticKnown,
      isGoStatic: this.isGoStatic,
    });
  }

  start() {
    if (this.stopped) return;
    this.started = true;
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    this.lastConfigSig = JSON.stringify(cfg);
    this.lastKeySig = this._keySig();
    if (cfg.enabled) {
      this._loadState();
      this._scheduleRefresh(0);
    } else {
      this.snapshot = this._emptySnapshot('off');
    }
  }

  stop() {
    this.stopped = true;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    if (this.refreshAbort) { try { this.refreshAbort.abort(); } catch { /* ignore */ } this.refreshAbort = null; }
  }

  _keySig() {
    return this._activeKeys().map(k => k.id).sort().join(',');
  }

  onConfigChange(nextCfg) {
    const sig = JSON.stringify(nextCfg || GO_FREE_DEFAULTS);
    if (sig === this.lastConfigSig) return;
    this.lastConfigSig = sig;
    this.configEpoch++;
    if (this.refreshAbort) { try { this.refreshAbort.abort(); } catch { /* ignore */ } this.refreshAbort = null; }
    if (!nextCfg?.enabled) {
      if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
      this.generation++;
      this.snapshot = this._emptySnapshot('off');
      this.nextRefreshAt = 0;
      return;
    }
    if (this.started) {
      this._loadState();
      this._republishFromExisting(nextCfg);
      this._scheduleRefresh(0);
    }
  }

  onKeysChange() {
    const sig = this._keySig();
    if (sig === this.lastKeySig) return;
    this.lastKeySig = sig;
    this.keyEpoch++;
    if (this.refreshAbort) { try { this.refreshAbort.abort(); } catch { /* ignore */ } this.refreshAbort = null; }
    const activeIds = new Set(this._activeKeys().map(k => k.id));
    for (const k of [...this.keyBlocked.keys()]) if (!activeIds.has(k)) this.keyBlocked.delete(k);
    // 立即撤销已经不存在或权重为 0 的 key 的资格
    if (this.snapshot.byKeyModel.size) {
      const nextByKeyModel = new Map();
      for (const [km, rec] of this.snapshot.byKeyModel) if (activeIds.has(rec.keyId)) nextByKeyModel.set(km, rec);
      this._publishMaps(nextByKeyModel, this.snapshot.unavailable, this.snapshot.fetchedAt, this.snapshot.expiresAt, this.snapshot.lastErrorCode);
    }
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (this.started && cfg.enabled) this._scheduleRefresh(0);
  }

  _scheduleRefresh(delayMs) {
    if (this.stopped || !this.started) return;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    const ms = Math.max(0, Math.round(delayMs));
    this.nextRefreshAt = this.now() + ms;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refreshCatalog({ reason: 'timer' }).catch(() => {});
    }, ms);
    this.refreshTimer.unref?.();
  }

  requestManualRefresh() {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const go = this.getGoEndpoint();
    if (!cfg.enabled || !go || !this._activeKeys().length) {
      return { ok: false, status: 409, error: 'go-free is disabled or no active OpenCode Go keys' };
    }
    const now = this.now();
    if (this.refreshBusy) {
      this.refreshPending = true;
      return { ok: true, status: 202, accepted: true, coalesced: true, generation: this.generation };
    }
    if (this.catalogCooldownUntil > now) {
      return { ok: false, status: 429, retryAfterS: Math.max(1, Math.ceil((this.catalogCooldownUntil - now) / 1000)), error: 'upstream catalog cooldown active' };
    }
    if (this.lastManualAt && now - this.lastManualAt < MANUAL_REFRESH_COOLDOWN_MS) {
      return { ok: false, status: 429, retryAfterS: Math.max(1, Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - (now - this.lastManualAt)) / 1000)), error: 'manual refresh cooldown (60s)' };
    }
    this.lastManualAt = now;
    void this.refreshCatalog({ reason: 'manual' }).catch(() => {});
    return { ok: true, status: 202, accepted: true, coalesced: false, generation: this.generation };
  }

  _republishFromExisting(cfg = this.getConfig() || GO_FREE_DEFAULTS) {
    const denySet = new Set((cfg.deny || []).map(x => x.toLowerCase()));
    const nextByKM = new Map();
    const extraUnavail = [];
    for (const [km, rec] of this.snapshot.byKeyModel) {
      if (denySet.has(rec.id)) { extraUnavail.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: 'denied', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps }); continue; }
      if (!cfg.allow_training && rec.training !== false) { extraUnavail.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: rec.training === true ? 'training-disallowed' : 'training-unknown', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps }); continue; }
      nextByKM.set(km, rec);
    }
    this._publishMaps(nextByKM, [...this.snapshot.unavailable, ...extraUnavail], this.snapshot.fetchedAt, this.snapshot.expiresAt, this.snapshot.lastErrorCode);
  }

  _computeState(ranked, byKeyModel, expiresAt, lastErrorCode, cfg, now) {
    if (!cfg?.enabled) return 'off';
    const go = this.getGoEndpoint();
    if (!go || !this._activeKeys().length) return 'blocked';
    if (this.stateCorrupt && !ranked.length) return 'blocked';
    if (this.snapshot.fetchedAt === 0 && this.refreshBusy && !lastErrorCode) return 'loading';
    if (expiresAt > 0 && now > expiresAt) return 'blocked';
    if (this.keyBlocked.size > 0 && this._activeKeys().every(k => this.keyBlocked.has(k.id))) return 'blocked';
    if (ranked.length > 0) return lastErrorCode ? 'stale' : 'ready';
    if (byKeyModel.size > 0 && this.refreshBusy) return 'loading';
    if (lastErrorCode && this.snapshot.fetchedAt === 0) return 'blocked';
    return 'empty';
  }

  _publishMaps(byKeyModel, unavailable, fetchedAt, expiresAt, lastErrorCode = '') {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const now = this.now();
    const benchmarks = this.getBenchmarks();
    const byModel = new Map();
    const ranked = [];
    const seenUnavail = new Set();
    const unavailList = [];
    for (const u of unavailable) {
      const k = `${u.keyId || ''}|${u.id}|${u.reason}`;
      if (!seenUnavail.has(k)) { seenUnavail.add(k); unavailList.push(u); }
    }
    const modelGroups = new Map();
    for (const rec of byKeyModel.values()) {
      if (this.quarantined.has(rec.id)) {
        unavailList.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: 'conflict', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps });
        continue;
      }
      if (!modelGroups.has(rec.id)) modelGroups.set(rec.id, []);
      modelGroups.get(rec.id).push(rec);
    }
    for (const [id, recs] of modelGroups) {
      const verified = [];
      for (const rec of recs) {
        const keyObj = this._activeKeys().find(k => k.id === rec.keyId);
        const h = this._getHealth(id, keyObj);
        const p = this.probeCache.get(`${rec.keyId}|${id}`);
        const probeOk = !!(p && p.ok && p.metaSig === rec.metaSig && (!p.expiresAt || p.expiresAt > now));
        const enriched = { ...rec, probeOk, probeAt: p?.probeAt || 0, probeExpiresAt: p?.expiresAt || 0, probeReason: p?.reason || '' };
        const score = scoreCandidate(enriched, h, cfg, benchmarks, now);
        enriched.score = score;
        if (probeOk) verified.push(enriched);
        else {
          unavailList.push({
            id: enriched.id,
            wireId: enriched.wireId,
            keyId: enriched.keyId,
            reason: p && !p.ok ? `probe-failed:${p.reason}` : 'unverified',
            training: enriched.training,
            zdr: enriched.zdr,
            limitedRegions: enriched.limitedRegions,
            caps: enriched.caps,
            score,
          });
        }
      }
      if (verified.length) {
        verified.sort(compareRanked);
        const best = verified[0];
        const modelEntry = {
          ...best,
          keyEntries: verified,
          eligibleKeyIds: verified.map(v => v.keyId),
        };
        byModel.set(id, modelEntry);
        ranked.push(modelEntry);
      }
    }
    ranked.sort(compareRanked);
    unavailList.sort((a, b) => String(a.reason || '').localeCompare(String(b.reason || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    const prevLeader = this.snapshot.leader;
    const prevState = this.snapshot.state;
    const newLeader = ranked[0]?.id || null;
    this.generation++;
    const state = this._computeState(ranked, byKeyModel, expiresAt, lastErrorCode, cfg, now);
    this.snapshot = Object.freeze({
      generation: this.generation,
      state,
      fetchedAt,
      expiresAt,
      byKeyModel,
      byModel,
      ranked,
      unavailable: unavailList.slice(0, FREE_IDS_MAX),
      leader: newLeader,
      lastErrorCode,
    });
    if (prevLeader !== newLeader || (prevState !== state && (state === 'empty' || (prevState === 'empty' && state === 'ready')))) {
      const toastKey = `${state}:${newLeader || ''}`;
      if (toastKey !== this.lastToastKey) {
        this.lastToastKey = toastKey;
        this.pendingAlert = { at: now, state, prevLeader, leader: newLeader, message: state === 'empty' ? 'Go 免费模型池为空' : prevState === 'empty' ? `Go 免费模型池已恢复，首选 ${newLeader}` : `Go 免费首选变更为 ${newLeader || '无'}` };
      }
    }
  }

  _recomputeScores() {
    if (!this.snapshot.byKeyModel.size) return;
    this._publishMaps(this.snapshot.byKeyModel, this.snapshot.unavailable, this.snapshot.fetchedAt, this.snapshot.expiresAt, this.snapshot.lastErrorCode);
  }

  async refreshCatalog({ reason = 'timer' } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled || this.stopped) return { ok: false, reason: 'disabled' };
    if (this.refreshBusy) { this.refreshPending = true; return { ok: true, coalesced: true }; }
    const go = this.getGoEndpoint();
    const keys = this._activeKeys();
    if (!go || !keys.length) {
      this.snapshot = this._emptySnapshot('blocked', 'no-go-endpoint');
      return { ok: false, reason: 'no-go-endpoint' };
    }
    this.refreshBusy = true;
    const myConfigEpoch = this.configEpoch;
    const myKeyEpoch = this.keyEpoch;
    const ac = new AbortController();
    this.refreshAbort = ac;
    const isStale = () => this.stopped || this.configEpoch !== myConfigEpoch || this.keyEpoch !== myKeyEpoch || ac.signal.aborted;
    let nextDelayMs = cfg.refresh_minutes * MIN;
    let lastErrorCode = '';
    try {
      const denySet = new Set((cfg.deny || []).map(x => x.toLowerCase()));
      const nextByKM = new Map();
      const unavailable = [];
      const seenFreeAcrossKeys = new Map(); // id -> Set('free'|'paid')
      const freeIdSet = new Set();
      let anySuccess = false;
      let earliestExpiry = Infinity;
      let minRetryAfterMs = 0;

      for (const k of keys) {
        if (isStale()) return { ok: false, stale: true };
        const now = this.now();
        const url = go.url.origin + '/inference/go/v1/models';
        const res = await this.transport.requestSmall(go, {
          method: 'GET',
          path: url,
          headers: { authorization: 'Bearer ' + k.key, 'accept-encoding': 'identity', 'user-agent': `relay-hub/${this.build}` },
          timeoutMs: 5000,
          signal: ac.signal,
          admitted: () => this.isAdmitted(),
          maxBytes: CATALOG_MAX_BYTES,
          truncate: false,
          detailed: true,
        });
        if (isStale()) return { ok: false, stale: true };
        if (!res || res.error || res.blocked) {
          lastErrorCode = res?.blocked ? 'admission-blocked' : (res?.error || 'network');
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          this.keyBlocked.set(k.id, `catalog-${res.status}`);
          lastErrorCode = `catalog-${res.status}`;
          continue;
        }
        if (res.status === 429) {
          const ra = res.headers?.['retry-after'];
          let raMs = 60000;
          if (ra) {
            if (/^\d+$/.test(String(ra).trim())) raMs = Math.max(1000, Number(ra) * 1000);
            else { const t = Date.parse(String(ra)); if (Number.isFinite(t)) raMs = Math.max(1000, t - this.now()); }
          }
          minRetryAfterMs = Math.max(minRetryAfterMs, raMs);
          this.catalogCooldownUntil = Math.max(this.catalogCooldownUntil, this.now() + raMs);
          lastErrorCode = 'catalog-429';
          continue;
        }
        if (res.status !== 200) {
          lastErrorCode = `catalog-${res.status}`;
          continue;
        }
        const parsed = parseCatalog(res.text);
        if (!parsed.ok) {
          lastErrorCode = parsed.error;
          continue;
        }
        anySuccess = true;
        this.keyBlocked.delete(k.id);
        // Key内去重及元数据冲突隔离
        const seenInKey = new Map();
        const conflictedInKey = new Set();
        for (const item of parsed.data) {
          const nm = normalizeModel(item, { now, allowTraining: cfg.allow_training, denySet, staticCollision: this.staticKnown, keyId: k.id });
          if (!nm.id) continue;
          const prev = seenInKey.get(nm.id);
          if (prev) {
            if (prev.wireId !== nm.wireId || prev.metaSig !== nm.metaSig || prev.priceState !== nm.priceState) {
              conflictedInKey.add(nm.id);
              seenInKey.delete(nm.id);
            }
            continue;
          }
          seenInKey.set(nm.id, nm);
        }
        for (const cid of conflictedInKey) unavailable.push({ id: cid, wireId: cid, keyId: k.id, reason: 'metadata-conflict' });
        for (const nm of seenInKey.values()) {
          if (nm.priceState === 'paid' || nm.priceState === 'subscription') {
            const s = seenFreeAcrossKeys.get(nm.id) || new Set(); s.add('paid'); seenFreeAcrossKeys.set(nm.id, s);
            unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: nm.reason, training: nm.training, zdr: nm.zdr, limitedRegions: nm.limitedRegions });
            continue;
          }
          if (nm.ok) {
            const s = seenFreeAcrossKeys.get(nm.id) || new Set(); s.add('free'); seenFreeAcrossKeys.set(nm.id, s);
            if (!freeIdSet.has(nm.id) && freeIdSet.size >= FREE_IDS_MAX) {
              if (!this.overLimitAlert) { this.overLimitAlert = true; this.log(`go-free: 免费模型超过 ${FREE_IDS_MAX} 个上限，停止发布新增项`); }
              unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'over-limit' });
              continue;
            }
            // 新免费 ID 先持久化再发布（stateCorrupt 或超 4096 上限时拒绝新增）
            if (!this.knownFreeIds.has(nm.id)) {
              if (this.stateCorrupt) {
                unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'state-corrupt' });
                continue;
              }
              if (this.knownFreeIds.size >= KNOWN_IDS_MAX) {
                unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'known-limit' });
                continue;
              }
              this.knownFreeIds.add(nm.id);
              const saved = await this._persistState();
              if (!saved || isStale()) {
                unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'state-write-failed' });
                continue;
              }
            }
            freeIdSet.add(nm.id);
            if (nm.expiresAt && nm.expiresAt < earliestExpiry) earliestExpiry = nm.expiresAt;
            // 若元数据变化，使旧探针失效
            const pkey = `${k.id}|${nm.id}`;
            const oldP = this.probeCache.get(pkey);
            if (oldP && oldP.metaSig !== nm.metaSig) this.probeCache.delete(pkey);
            nextByKM.set(pkey, nm);
          } else {
            unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: nm.reason, training: nm.training, zdr: nm.zdr, limitedRegions: nm.limitedRegions, caps: nm.caps });
          }
        }
      }

      if (isStale()) return { ok: false, stale: true };
      // 跨 key 免费/付费证据冲突：隔离冲突项
      for (const [id, evs] of seenFreeAcrossKeys) {
        if (evs.has('free') && evs.has('paid')) {
          this.quarantined.add(id);
          for (const [km, rec] of [...nextByKM]) if (rec.id === id) nextByKM.delete(km);
          unavailable.push({ id, wireId: id, keyId: '', reason: 'conflict' });
        }
      }

      const now = this.now();
      if (anySuccess) {
        this.failCount = 0;
        const graceExp = now + (cfg.refresh_minutes + 15) * MIN;
        const expiresAt = Number.isFinite(earliestExpiry) ? Math.min(graceExp, earliestExpiry) : graceExp;
        // 第一阶段：同步发布撤销结果
        this._publishMaps(nextByKM, unavailable, now, expiresAt, '');
        // 第二阶段：异步探测候选
        await this._runProbeRound(myConfigEpoch, myKeyEpoch, ac.signal);
        nextDelayMs = Math.max(minRetryAfterMs, cfg.refresh_minutes * MIN);
      } else {
        this.failCount++;
        const backoffMin = RETRY_BACKOFF_MIN[Math.min(this.failCount - 1, RETRY_BACKOFF_MIN.length - 1)];
        nextDelayMs = Math.max(minRetryAfterMs, backoffMin * MIN);
        const keepExp = this.snapshot.expiresAt;
        if (this.snapshot.fetchedAt > 0 && now <= keepExp) {
          this._publishMaps(this.snapshot.byKeyModel, this.snapshot.unavailable, this.snapshot.fetchedAt, keepExp, lastErrorCode || 'refresh-failed');
        } else {
          this._publishMaps(new Map(), this.snapshot.unavailable, this.snapshot.fetchedAt, keepExp, lastErrorCode || 'refresh-failed');
        }
      }
      return { ok: anySuccess, generation: this.generation, reason, lastErrorCode };
    } finally {
      if (this.refreshAbort === ac) this.refreshAbort = null;
      this.refreshBusy = false;
      if (this.refreshPending && !this.stopped) {
        this.refreshPending = false;
        this._scheduleRefresh(0);
      } else if (!this.stopped && (this.getConfig() || GO_FREE_DEFAULTS).enabled) {
        this._scheduleRefresh(nextDelayMs);
      }
    }
  }

  enqueuePinnedProbe(id, keyId = '') {
    const keys = keyId ? this._activeKeys().filter(k => k.id === keyId) : this._activeKeys();
    for (const k of keys) {
      const km = `${k.id}|${id}`;
      if (!this.snapshot.byKeyModel.has(km)) continue;
      if (!this.manualProbeQueue.some(x => x.keyId === k.id && x.id === id)) {
        this.manualProbeQueue.push({ keyId: k.id, id });
      }
    }
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (this.started && cfg.enabled && !this.probeInFlight && !this.refreshBusy) {
      void this._runProbeRound(this.configEpoch, this.keyEpoch, null).catch(() => {});
    }
  }

  async _runProbeRound(myConfigEpoch, myKeyEpoch, signal) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled || this.stopped || this.stateCorrupt || cfg.probe_daily_limit <= 0) return;
    if (this.probeInFlight) return;
    this.probeInFlight = true;
    const isStale = () => this.stopped || this.configEpoch !== myConfigEpoch || this.keyEpoch !== myKeyEpoch || signal?.aborted || !(this.getConfig()?.enabled);
    try {
      const now = this.now();
      const benchmarks = this.getBenchmarks();
      const byKM = this.snapshot.byKeyModel;
      if (!byKM.size) return;

      // 组织按模型预评分（H=10 占位，假定工具通过）
      const modelEntries = new Map();
      for (const rec of byKM.values()) {
        const pre = scoreCandidate(rec, this._getHealth(rec.id), cfg, benchmarks, now, { assumeToolVerified: true, initialHealthPlaceholder: true });
        if (!modelEntries.has(rec.id)) modelEntries.set(rec.id, []);
        modelEntries.get(rec.id).push({ rec, pre });
      }
      const orderedModels = [...modelEntries.entries()].map(([id, list]) => {
        list.sort((a, b) => compareRanked({ ...a.rec, score: a.pre }, { ...b.rec, score: b.pre }));
        return { id, list, pre: list[0].pre };
      }).sort((a, b) => compareRanked({ id: a.id, caps: a.list[0].rec.caps, score: a.pre }, { id: b.id, caps: b.list[0].rec.caps, score: b.pre }));

      const probedThisRound = new Set();
      const maxProbes = 2 * cfg.probe_top + 1;
      let usedThisRound = 0, okDistinct = 0;

      // 优先处理显式点名排队的受控探针
      while (this.manualProbeQueue.length && usedThisRound < maxProbes && !isStale()) {
        const req = this.manualProbeQueue.shift();
        const km = `${req.keyId}|${req.id}`;
        const rec = byKM.get(km);
        if (!rec || probedThisRound.has(km)) continue;
        probedThisRound.add(km);
        usedThisRound++;
        await this._probeOne(rec, signal, myConfigEpoch, myKeyEpoch);
      }

      // 前 probe_top 个模型（失败时按预分补位，直至达到 probe_top 个可用或本轮上限）
      for (const m of orderedModels) {
        if (isStale() || okDistinct >= cfg.probe_top || usedThisRound >= maxProbes) break;
        const primaryRec = m.list[0].rec;
        const km = `${primaryRec.keyId}|${primaryRec.id}`;
        const existing = this.probeCache.get(km);
        if (existing && existing.ok && existing.metaSig === primaryRec.metaSig && existing.expiresAt > this.now()) {
          okDistinct++;
          continue;
        }
        if (probedThisRound.has(km)) continue;
        probedThisRound.add(km);
        usedThisRound++;
        const ok = await this._probeOne(primaryRec, signal, myConfigEpoch, myKeyEpoch);
        if (ok) okDistinct++;
      }

      // 轮转位：池外余项（以及多 key 附加资格）选 1 个，先未探，后按最久未探、ID 升序
      if (!isStale() && usedThisRound < maxProbes) {
        const rest = [];
        for (const rec of byKM.values()) {
          const km = `${rec.keyId}|${rec.id}`;
          if (probedThisRound.has(km)) continue;
          const p = this.probeCache.get(km);
          if (p && p.ok && p.metaSig === rec.metaSig && p.expiresAt > this.now() + 2 * 3600e3) continue;
          rest.push(rec);
        }
        rest.sort((a, b) => {
          const ta = this.lastProbeTime.get(`${a.keyId}|${a.id}`) || 0;
          const tb = this.lastProbeTime.get(`${b.keyId}|${b.id}`) || 0;
          if (ta !== tb) return ta - tb;
          return a.id.localeCompare(b.id) || a.keyId.localeCompare(b.keyId);
        });
        if (rest.length) {
          const r = rest[0];
          probedThisRound.add(`${r.keyId}|${r.id}`);
          await this._probeOne(r, signal, myConfigEpoch, myKeyEpoch);
        }
      }
      if (!isStale()) this._recomputeScores();
    } finally {
      this.probeInFlight = false;
    }
  }

  async _probeOne(rec, signal, myConfigEpoch, myKeyEpoch) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const go = this.getGoEndpoint();
    if (!cfg.enabled || !go || this.stateCorrupt) return false;
    const keyObj = this._activeKeys().find(k => k.id === rec.keyId);
    if (!keyObj) return false;
    if (!this.isAdmitted()) return false;
    // 无空槽或有排队用户时延后，不抢占用户流量
    if (Number.isFinite(go.limit) && (go.inFlight >= go.limit || go.queue.size > 0)) return false;

    const now0 = this.now();
    this._syncUtcDay(now0);
    if (this.probeUsed >= cfg.probe_daily_limit) return false;

    // 探针间隔（真实间隔仅在非测试加速模式下或统一尊重 probeSpacingMs）
    const sinceLast = this.lastProbeAt ? now0 - this.lastProbeAt : Infinity;
    if (this.probeSpacingMs > 0 && sinceLast < this.probeSpacingMs) {
      await this.transport.sleep(this.probeSpacingMs - sinceLast, signal);
    }
    if (this.stopped || this.configEpoch !== myConfigEpoch || this.keyEpoch !== myKeyEpoch || signal?.aborted) return false;
    if (!this.isAdmitted()) return false;

    // 原子预占预算（发送前落盘计数，失败也记账）
    this._syncUtcDay(this.now());
    if (this.probeUsed >= cfg.probe_daily_limit) return false;
    this.probeUsed++;
    this.lastProbeAt = this.now();
    const km = `${rec.keyId}|${rec.id}`;
    this.lastProbeTime.set(km, this.lastProbeAt);
    await this._persistState();

    const startAt = this.now();
    const body = Buffer.from(JSON.stringify({ model: rec.wireId, ...PROBE_BODY_TEMPLATE }));
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    const absTimer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    absTimer.unref?.();
    let ttftTimer = setTimeout(() => ac.abort(), PROBE_TTFT_TIMEOUT_MS);
    ttftTimer.unref?.();
    let ok = false, reason = 'failed', ttftMs = 0;
    try {
      const { req, res } = await this.transport.send(go, {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          authorization: 'Bearer ' + keyObj.key,
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'user-agent': `relay-hub/${this.build}`,
          'accept-encoding': 'identity',
        },
        clientHeaders: { 'content-type': 'application/json' },
        body,
        signal: ac.signal,
        admitted: () => this.isAdmitted() && (this.getConfig()?.enabled === true),
      });
      if (res.statusCode !== 200) {
        res.resume();
        reason = `http-${res.statusCode}`;
        if (res.statusCode === 429 || res.statusCode >= 500) this.recordSample(rec.id, keyObj, false, 0, res.statusCode === 429 ? 60000 : 15000);
        try { req.destroy(); } catch { /* ignore */ }
      } else {
        const parser = createProbeStreamParser(startAt, this.now);
        let bytes = 0;
        await new Promise((resolve, reject) => {
          res.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > PROBE_MAX_BYTES) { reason = 'too-large'; res.destroy(); return reject(Error('too-large')); }
            parser.push(chunk);
            if (ttftTimer && parser.hasTtft()) { clearTimeout(ttftTimer); ttftTimer = null; }
          });
          res.on('end', resolve);
          res.on('error', reject);
          res.on('aborted', () => reject(Error('aborted')));
        });
        const out = parser.finish();
        ok = out.ok;
        reason = out.reason;
        ttftMs = out.ttftMs;
        if (ok) this.recordSample(rec.id, keyObj, true, ttftMs, 0);
      }
    } catch (e) {
      reason = ac.signal.aborted ? 'timeout' : (e?.code || e?.message || 'error');
    } finally {
      clearTimeout(absTimer);
      if (ttftTimer) clearTimeout(ttftTimer);
      signal?.removeEventListener('abort', onParentAbort);
    }
    const endAt = this.now();
    const exp = rec.expiresAt ? Math.min(endAt + PROBE_TTL_MS, rec.expiresAt) : endAt + PROBE_TTL_MS;
    this.probeCache.set(km, { ok, probeAt: endAt, expiresAt: exp, metaSig: rec.metaSig, reason });
    return ok;
  }

  recordSample(id, keyObj, ok, ttftMs = 0, coolMs = 0) {
    const now = this.now();
    const h = this._getHealth(id, keyObj);
    h.halfOpen = false;
    if (ok) {
      h.consecFails = 0;
      h.coolUntil = 0;
      h.samples.push({ at: now, ok: true, ttftMs: Math.max(0, Number(ttftMs) || 0) });
    } else {
      h.consecFails++;
      const dur = coolMs > 0 ? coolMs : Math.min(MAX_COOL_MS, BASE_COOL_MS * (2 ** Math.max(0, h.consecFails - 1)));
      h.coolUntil = Math.max(h.coolUntil, now + dur);
      h.samples.push({ at: now, ok: false, ttftMs: 0 });
    }
    if (h.samples.length > HEALTH_SAMPLES_MAX * 2) h.samples.splice(0, h.samples.length - HEALTH_SAMPLES_MAX * 2);
    this._recomputeScores();
  }

  revokeModel(id, keyId = '', reason = 'revoked') {
    const nextByKM = new Map();
    const extraUnavail = [];
    for (const [km, rec] of this.snapshot.byKeyModel) {
      if (rec.id === id && (!keyId || rec.keyId === keyId)) {
        this.probeCache.delete(km);
        extraUnavail.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason, training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions });
        continue;
      }
      nextByKM.set(km, rec);
    }
    this._publishMaps(nextByKM, [...this.snapshot.unavailable, ...extraUnavail], this.snapshot.fetchedAt, this.snapshot.expiresAt, this.snapshot.lastErrorCode);
  }

  clearKeyEligibility(keyId) {
    this.keyBlocked.set(keyId, 'key-401');
    const nextByKM = new Map();
    const extraUnavail = [];
    for (const [km, rec] of this.snapshot.byKeyModel) {
      if (rec.keyId === keyId) {
        this.probeCache.delete(km);
        extraUnavail.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: 'key-401' });
        continue;
      }
      nextByKM.set(km, rec);
    }
    this._publishMaps(nextByKM, [...this.snapshot.unavailable, ...extraUnavail], this.snapshot.fetchedAt, this.snapshot.expiresAt, this.snapshot.lastErrorCode);
  }

  tryAcquireHalfOpen(id, keyObj = null, now = this.now()) {
    const h = this._getHealth(id, keyObj);
    if (h.coolUntil <= now) return { ok: true, halfOpen: false };
    return { ok: false, halfOpen: false, coolUntil: h.coolUntil };
  }

  claimCooling(id, keyObj = null, now = this.now()) {
    const h = this._getHealth(id, keyObj);
    if (h.coolUntil <= now) {
      if (h.coolUntil > 0 && h.halfOpen) return { ok: false, waitMs: 1000 };
      if (h.coolUntil > 0 && !h.halfOpen) {
        h.halfOpen = true;
        return { ok: true, halfOpen: true };
      }
      return { ok: true, halfOpen: false };
    }
    return { ok: false, waitMs: h.coolUntil - now, coolUntil: h.coolUntil };
  }

  releaseHalfOpen(id, keyObj = null) {
    const h = this._getHealth(id, keyObj);
    h.halfOpen = false;
  }

  // 检查某模型对当前请求的硬准入和冷却（不修改状态）
  nestedFreeStatus(binding, now = this.now()) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (!binding || !binding.model) return { ok: false, reason: 'missing' };
    const snap = this.snapshot;
    if (snap.expiresAt > 0 && now > snap.expiresAt) return { ok: false, reason: 'expired' };
    const entry = snap.byModel.get(binding.model);
    if (!entry) return { ok: false, reason: 'ineligible' };
    const activeIds = new Set(this._activeKeys().map(k => k.id));
    if (!entry.eligibleKeyIds.some(kid => activeIds.has(kid))) return { ok: false, reason: 'no-key' };
    return { ok: true, entry };
  }

  checkFinalAdmission(target, keyId, now = this.now(), { pinnedId = '', directFree = false, attemptedFreeIds = null } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return 'go-free-disabled';
    if (!target || !target.isGoFree) return '';
    if (pinnedId && target.logicalModel !== pinnedId) return 'go-free-pinned-mismatch';
    if (attemptedFreeIds && attemptedFreeIds.has(target.logicalModel)) return 'go-free-already-attempted';
    const snap = this.snapshot;
    if (snap.expiresAt > 0 && now > snap.expiresAt) return 'go-free-expired';
    if (this.quarantined.has(target.logicalModel)) return 'go-free-conflict';
    const denySet = new Set((cfg.deny || []).map(x => x.toLowerCase()));
    if (denySet.has(target.logicalModel)) return 'go-free-denied';
    const rec = snap.byKeyModel.get(`${keyId}|${target.logicalModel}`);
    if (!rec) return 'go-free-revoked';
    if (!cfg.allow_training && rec.training !== false) return 'go-free-training-disallowed';
    if (rec.expiresAt && now > rec.expiresAt) return 'go-free-expired';
    const p = this.probeCache.get(`${keyId}|${target.logicalModel}`);
    if (!p || !p.ok || p.metaSig !== rec.metaSig || (p.expiresAt && now > p.expiresAt)) return 'go-free-unverified';
    return '';
  }

  buildFreeSegment({
    mode = 'pool',
    pinnedId = '',
    entry = 'direct',
    history = null,
    calib = null,
    policy = 'aggressive',
    binding = null,
    fromCaps = null,
    attemptedFreeIds = null,
    now = this.now(),
    count = false,
  } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const snap = this.snapshot;
    const segmentId = `gf-${++this.segmentSeq}`;
    const result = {
      segmentId,
      mode,
      entry,
      generation: snap.generation,
      units: [],
      skipped: {},
      cooling: [],
      reject: null,
      unverifiedExists: false,
      eligibleCount: 0,
    };
    const bumpSkip = r => { result.skipped[r] = (result.skipped[r] || 0) + 1; };

    if (!cfg.enabled) {
      result.reject = { status: 503, code: 'go-free-disabled', message: 'OpenCode Go free pool is disabled.' };
      return result;
    }
    const go = this.getGoEndpoint();
    const activeKeys = this._activeKeys();
    if (!go || !activeKeys.length) {
      result.reject = { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go key is available.' };
      return result;
    }
    const activeIds = new Set(activeKeys.map(k => k.id));
    if (snap.fetchedAt === 0 || (snap.expiresAt > 0 && now > snap.expiresAt)) {
      result.reject = { status: 503, code: 'go-free-catalog', message: 'OpenCode Go free catalog is unavailable or expired.' };
      return result;
    }

    const denySet = new Set((cfg.deny || []).map(x => x.toLowerCase()));
    const midLoop = !count && !!history && !history.safe;

    if (mode === 'pinned') {
      if (denySet.has(pinnedId) || this.quarantined.has(pinnedId)) {
        result.reject = { status: 403, code: 'go-free-forbidden', message: `Model ${pinnedId} is restricted.` };
        return result;
      }
      const unavailForId = snap.unavailable.filter(u => u.id === pinnedId);
      const entryModel = snap.byModel.get(pinnedId);
      if (!entryModel) {
        const forbidden = unavailForId.find(u => ['paid', 'subscription-usage', 'region-blocked', 'native-only', 'training-disallowed', 'training-unknown', 'conflict', 'denied', 'model-forbidden'].includes(u.reason));
        if (forbidden) {
          result.reject = { status: 403, code: forbidden.reason, message: `Model ${pinnedId} is not eligible (${forbidden.reason}).` };
          return result;
        }
        const unverified = unavailForId.find(u => u.reason === 'unverified' || String(u.reason).startsWith('probe-failed'));
        if (unverified) {
          this.enqueuePinnedProbe(pinnedId);
          result.reject = { status: 503, code: 'go-free-unverified', message: `Model ${pinnedId} is not yet probe-verified.` };
          return result;
        }
        result.reject = { status: 404, code: 'go-free-unknown', message: `Model ${pinnedId} is not available in the OpenCode Go free catalog.` };
        return result;
      }
      const keyIds = entryModel.eligibleKeyIds.filter(kid => activeIds.has(kid));
      if (!keyIds.length) {
        result.reject = { status: 403, code: 'go-free-key-unavailable', message: `No active eligible key for ${pinnedId}.` };
        return result;
      }
      if (count && entryModel.caps?.count_tokens !== true) {
        result.reject = { status: 501, code: 'count-tokens', message: `${pinnedId} count_tokens is not verified.` };
        return result;
      }
      const keyObj = activeKeys.find(k => k.id === keyIds[0]);
      const hState = this._getHealth(pinnedId, keyObj);
      if (hState.coolUntil > now || (hState.coolUntil > 0 && hState.halfOpen)) {
        const waitMs = hState.coolUntil > now ? hState.coolUntil - now : 1000;
        result.reject = { status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), message: `Model ${pinnedId} is cooling down.` };
        return result;
      }
      if (!count && history) {
        const est = estimateContext(history, calib);
        const v = validateSwitch({
          to: { logicalModel: pinnedId, providerId: GO_PROVIDER, caps: entryModel.caps },
          from: { logicalModel: pinnedId, providerId: GO_PROVIDER, caps: entryModel.caps },
          policy,
          forced: false,
          midLoop: false,
          estimate: est,
          maxTokens: history.maxTokens || 0,
          needs: historyNeeds(history),
          toolChoice: history.toolChoice || '',
        });
        if (!v.ok) {
          result.reject = { status: 400, code: v.code, message: v.reason };
          return result;
        }
      }
      result.units.push({
        segmentId,
        innerIndex: 0,
        actualId: pinnedId,
        wireModel: entryModel.wireId,
        providerId: GO_PROVIDER,
        adapterId: 'anthropic',
        keyPoolRef: GO_PROVIDER,
        caps: entryModel.caps,
        eligibleKeyIds: new Set(keyIds),
        generation: snap.generation,
        isGoFree: true,
        halfOpen: false,
        halfOpenKeyObj: null,
      });
      result.eligibleCount = 1;
      return result;
    }

    // pool 模式：go-free 直调或嵌套节点
    result.unverifiedExists = snap.unavailable.some(u => u.reason === 'unverified');
    if (midLoop && entry === 'direct' && (!binding || !binding.model || !binding.trusted)) {
      result.reject = { status: 400, code: 'history', message: 'Cannot switch mid-loop on go-free without a trusted previous model binding.' };
      return result;
    }
    let ordered = [...snap.ranked];
    // 工具循环未结束：优先保持原有效绑定模型
    if (midLoop && binding?.model) {
      const idx = ordered.findIndex(m => m.id === binding.model);
      if (idx > 0) { const [bm] = ordered.splice(idx, 1); ordered.unshift(bm); }
    }
    // count_tokens：只读一次绑定模型或首选，不切换、不写绑定
    if (count) {
      const pick = (binding?.model && ordered.find(m => m.id === binding.model)) || ordered[0];
      if (!pick) {
        result.reject = { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' };
        return result;
      }
      if (pick.caps?.count_tokens !== true) {
        result.reject = { status: 501, code: 'count-tokens', message: `${pick.id} count_tokens is not verified.` };
        return result;
      }
      const keyIds = pick.eligibleKeyIds.filter(kid => activeIds.has(kid));
      if (!keyIds.length) {
        result.reject = { status: 503, code: 'go-free-empty', message: 'No active eligible key is available.' };
        return result;
      }
      result.units.push({
        segmentId,
        innerIndex: 0,
        actualId: pick.id,
        wireModel: pick.wireId,
        providerId: GO_PROVIDER,
        adapterId: 'anthropic',
        keyPoolRef: GO_PROVIDER,
        caps: pick.caps,
        eligibleKeyIds: new Set(keyIds),
        generation: snap.generation,
        isGoFree: true,
        halfOpen: false,
      });
      result.eligibleCount = 1;
      return result;
    }

    let innerIndex = 0;
    let incompatCount = 0;
    for (const m of ordered) {
      if (attemptedFreeIds?.has(m.id)) { bumpSkip('attempted'); continue; }
      if (denySet.has(m.id) || this.quarantined.has(m.id)) { bumpSkip('denied'); continue; }
      const keyIds = m.eligibleKeyIds.filter(kid => activeIds.has(kid));
      if (!keyIds.length) { bumpSkip('no-key'); continue; }
      if (history) {
        const est = estimateContext(history, calib);
        const sameModelMid = midLoop && binding?.model === m.id;
        const fromModel = binding?.model || m.id;
        const srcCaps = sameModelMid ? m.caps : (fromCaps || m.caps);
        const v = validateSwitch({
          to: { logicalModel: m.id, providerId: GO_PROVIDER, caps: m.caps },
          from: { logicalModel: fromModel, providerId: GO_PROVIDER, caps: srcCaps },
          policy,
          forced: false,
          midLoop: midLoop && !sameModelMid,
          estimate: est,
          maxTokens: history.maxTokens || 0,
          needs: historyNeeds(history),
          toolChoice: history.toolChoice || '',
        });
        if (!v.ok) { incompatCount++; bumpSkip(v.code || 'incompatible'); continue; }
      }
      const keyObj = activeKeys.find(k => k.id === keyIds[0]);
      const hState = this._getHealth(m.id, keyObj);
      if (hState.coolUntil > now || (hState.coolUntil > 0 && hState.halfOpen)) {
        result.cooling.push({ id: m.id, coolUntil: hState.coolUntil > now ? hState.coolUntil : now + 1000 });
        bumpSkip('cooling');
        continue;
      }
      result.units.push({
        segmentId,
        innerIndex: innerIndex++,
        actualId: m.id,
        wireModel: m.wireId,
        providerId: GO_PROVIDER,
        adapterId: 'anthropic',
        keyPoolRef: GO_PROVIDER,
        caps: m.caps,
        eligibleKeyIds: new Set(keyIds),
        generation: snap.generation,
        isGoFree: true,
        halfOpen: false,
      });
    }
    result.eligibleCount = result.units.length;
    if (!result.units.length) {
      if (result.cooling.length) {
        const earliest = Math.min(...result.cooling.map(c => c.coolUntil));
        result.reject = { status: 429, code: 'go-free-rate-limited', retryAfterS: Math.max(1, Math.ceil((earliest - now) / 1000)), message: 'All eligible OpenCode Go free models are cooling down.' };
      } else if (incompatCount > 0) {
        result.reject = { status: 400, code: 'go-free-incompatible', message: 'No eligible OpenCode Go free model matches this request.' };
      } else {
        result.reject = { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' };
      }
    }
    return result;
  }

  recordTrace(trace) {
    this.traces.push(trace);
    if (this.traces.length > 50) this.traces.splice(0, this.traces.length - 50);
  }

  consumeAlert() {
    const a = this.pendingAlert;
    this.pendingAlert = null;
    return a;
  }

  summary({ detail = false } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const snap = this.snapshot;
    const now = this.now();
    this._syncUtcDay(now);
    const out = {
      enabled: !!cfg.enabled,
      allowTraining: !!cfg.allow_training,
      state: cfg.enabled ? snap.state : 'off',
      generation: snap.generation,
      lastRefreshAt: snap.fetchedAt ? new Date(snap.fetchedAt).toISOString() : null,
      expiresAt: snap.expiresAt ? new Date(snap.expiresAt).toISOString() : null,
      nextRefreshAt: this.nextRefreshAt ? new Date(this.nextRefreshAt).toISOString() : null,
      leader: snap.leader || null,
      eligibleCount: snap.ranked.length,
      discoveredCount: snap.ranked.length + snap.unavailable.length,
      probeUsed: this.probeUsed,
      probeLimit: cfg.probe_daily_limit,
      lastErrorCode: snap.lastErrorCode || (this.stateCorrupt ? 'state-corrupt' : ''),
      refreshing: this.refreshBusy,
      subscriptionFallback: cfg.subscription_fallback || null,
      alert: this.pendingAlert,
    };
    if (detail) {
      const candidates = [
        ...snap.ranked.slice(0, FREE_IDS_MAX).map((m, i) => {
          const keyObj = this._activeKeys().find(k => k.id === m.keyId);
          const h = this._getHealth(m.id, keyObj);
          return {
            rank: i + 1,
            id: m.id,
            available: true,
            score: m.score.display,
            scoreParts: { B: Number(m.score.B.toFixed(2)), F: Number(m.score.F.toFixed(2)), C: Number(m.score.C.toFixed(2)), H: Number(m.score.H.toFixed(2)) },
            tier: m.score.tier,
            tierSource: m.score.tierSource,
            context: m.caps?.context_window || 0,
            probeAt: m.probeAt ? new Date(m.probeAt).toISOString() : null,
            medianTtftMs: Math.round(m.score.medianTtftMs),
            samples: m.score.sampleCount,
            training: m.training,
            zdr: m.zdr,
            limitedRegions: m.limitedRegions,
            coolLeftS: Math.max(0, Math.ceil((h.coolUntil - now) / 1000)),
            reason: '',
          };
        }),
        ...snap.unavailable.slice(0, Math.max(0, FREE_IDS_MAX - snap.ranked.length)).map(u => ({
          rank: null,
          id: u.id,
          available: false,
          score: u.score ? u.score.display : '',
          scoreParts: u.score ? { B: Number(u.score.B.toFixed(2)), F: Number(u.score.F.toFixed(2)), C: Number(u.score.C.toFixed(2)), H: Number(u.score.H.toFixed(2)) } : null,
          tier: u.score ? u.score.tier : null,
          tierSource: u.score ? u.score.tierSource : '',
          context: u.caps?.context_window || 0,
          probeAt: null,
          medianTtftMs: null,
          samples: 0,
          training: u.training ?? 'unknown',
          zdr: u.zdr ?? null,
          limitedRegions: !!u.limitedRegions,
          coolLeftS: 0,
          reason: u.reason || 'unavailable',
        })),
      ];
      out.candidates = candidates;
      out.traces = [...this.traces].reverse().slice(0, 20);
    }
    return out;
  }
}
