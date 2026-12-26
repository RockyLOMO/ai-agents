// core/go-free-pool.mjs — OpenCode Go 免费模型自动发现、受控探针、40/25/15/20 评分与 go-free 路由段构建。
// 边界：只依赖 Node 内置模块和 core/{config-store,model-router,provider-adapter}.mjs（单向无环，零第三方依赖）。
// 所有时间均为 UTC epoch 毫秒；UI 展示时由调用方转成北京时间。不保存密钥、账单、响应原文或提示词。
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic, isFreeAlias, GO_FREE_ALIAS, GO_FREE_DEFAULTS, GO_SUBSCRIPTION_FALLBACKS, validateGoFreeConfig } from './config-store.mjs';
import { canon, normalizeEfforts, validateSwitch, estimateContext, historyNeeds } from './model-router.mjs';
import { sseDecoder, classifyGoFailure, quotaMsg } from './provider-adapter.mjs';

export { GO_FREE_ALIAS, GO_FREE_DEFAULTS, GO_SUBSCRIPTION_FALLBACKS, validateGoFreeConfig };
export const GO_PROVIDER = 'opencode';
export const isRetiredModel = id => canon(id) === 'minimax-m4';
export const usesGoProxy = (cfg, model) => cfg?.proxy_models?.some(id => id.toLowerCase() === model) || false;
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
export const PROBE_SPACING_MS = 1000;
const TRANSIENT_PROBE_FAIL_RE = /^(?:go-model-429|go-account-429|go-model-503|delivery-unknown|timeout|transport-error)$/;
const unavailBucket = r => {
  const s = String(r || '');
  if (s === 'paid' || s === 'subscription-usage' || s === 'non-chat' || s === 'non-text-output') return 2;
  if (s === 'unverified' || s.startsWith('probe-failed:') || s === 'expired' || s === 'denied' || s === 'conflict' || s === 'region-blocked' || s.startsWith('training-') || s.startsWith('state-') || s === 'known-limit') return 0;
  return 1;
};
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
const NORMAL_FAST = Object.freeze({ kind: 'normal', requested: '', requestedRaw: '', strippedPrefix: false });
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const STATE_FILE_NAME = 'go-free-state.v1.json';

// 版本化官方免费证据表（§2.2 初始三项；每次刷新仍校验认证账号目录，不作为永久白名单）
export const OFFICIAL_FREE_EVIDENCE = Object.freeze({
  'subq-savant-1.4-free': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'limited-time free' }),
  'iceman-contributor-free': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'contributor free' }),
  'beam-contributor': Object.freeze({ source: 'https://opencode.ai/docs/console/go/', at: '2026-12-19', note: 'contributor free (limited regions)' }),
});
const OFFICIAL_FREE_IDS = new Set(Object.keys(OFFICIAL_FREE_EVIDENCE));

// 榜单优先级（§4.2）：SWE-bench Verified > LiveCodeBench > Aider，90 天内有效
const BENCH_PRIORITY = ['SWE-bench Verified', 'LiveCodeBench', 'Aider'];
const BENCH_MAX_AGE_MS = 90 * DAY_MS;

const CHAT_PROBE_BODY = {
  max_tokens: 32,
  stream: true,
  messages: [{ role: 'user', content: 'Reply with OK.' }],
};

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

// 受保护免费身份：knownFreeIds、pinned_ids、-free 后缀、本代有独立免费证据的目录 ID、冲突隔离 ID；
// denyIds 仅拦截未在静态路由注册的 ID（不误伤普通已注册模型）。
export function classifyGoRequest(raw, { knownFreeIds = null, catalogIds = null, protectedIds = null, collisionIds = null, pinnedIds = null, denyIds = null, staticKnown = () => false, isGoStatic = () => false } = {}) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { kind: 'normal', requested: '', requestedRaw: '' };
  const pm = PREFIX_RE.exec(trimmed);
  const hasPrefix = !!pm;
  const inner = hasPrefix ? pm[2].trim() : trimmed;
  const id = canon(inner);
  if (isFreeAlias(id)) {
    if (hasPrefix) return { kind: 'invalid', status: 400, code: 'go-free-invalid', message: 'go-free cannot use a provider prefix.' };
    return { kind: 'pool', requested: id, requestedRaw: trimmed };
  }
  const inSet = s => !!(s && s.has(id));
  const isProtected = inSet(knownFreeIds) || inSet(pinnedIds) || inSet(catalogIds) || inSet(protectedIds) || inSet(collisionIds) || /-free$/i.test(id) || OFFICIAL_FREE_IDS.has(id);
  if (inSet(collisionIds) || (isProtected && staticKnown(id))) {
    return { kind: 'collision', status: 403, code: 'go-free-collision', pinnedId: id, requested: id, requestedRaw: inner, message: `Model ${id} conflicts between static routing and Go free pool.` };
  }
  if (isProtected) return { kind: 'pinned', pinnedId: id, requested: id, requestedRaw: inner, hasPrefix };
  if (inSet(denyIds) && !staticKnown(id)) return { kind: 'pinned', pinnedId: id, requested: id, requestedRaw: inner, hasPrefix, deniedOnly: true };
  if (hasPrefix) {
    if (isGoStatic(id)) return { kind: 'normal', requested: id, requestedRaw: inner, strippedPrefix: true };
    return { kind: 'unknown-prefixed', status: 404, code: 'go-free-unknown', requested: id, requestedRaw: inner, message: `Unknown OpenCode Go model: ${id}` };
  }
  return { kind: 'normal', requested: id, requestedRaw: trimmed };
}

const PRICE_META_KEYS = new Set(['currency', 'unit', 'note', 'description', 'threshold', 'min_tokens', 'max_tokens']);
const TOP_PRICE_META_KEYS = new Set(['currency', 'unit', 'note', 'description']);
const KNOWN_PRICE_KEYS = new Set(['price', 'read', 'write', 'creation', 'cache_read', 'cache_write', 'input', 'output', 'tiers', 'cache', 'reasoning', 'text', 'image', 'audio', 'video']);
const isScalar = v => v === null || typeof v !== 'object';

function hasPositivePrice(val, depth = 0) {
  if (depth > 8 || val === null || val === undefined) return false;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0;
  if (Array.isArray(val)) return val.some(it => hasPositivePrice(it, depth + 1));
  if (isObj(val)) {
    for (const [k, v] of Object.entries(val)) {
      if (PRICE_META_KEYS.has(k) && isScalar(v)) continue;
      if (hasPositivePrice(v, depth + 1)) return true;
    }
  }
  return false;
}

// 只允许已知计价分支。每个显式容器都必须含有效金额，元数据本身不证明零价。
function inspectPricing(cost) {
  const inp = cost?.text?.input, out = cost?.text?.output;
  if (!isObj(cost) || !isObj(cost.text) || !isObj(inp) || !isObj(out) || !Object.hasOwn(inp, 'price') || !Object.hasOwn(out, 'price')) {
    return { ok: false, state: 'missing-price', reason: 'price-missing' };
  }
  const checkNode = (key, val, depth) => {
    if (depth > 7) return 'unverified-price';
    if (typeof val === 'number' && key !== 'tiers') {
      if (!Number.isFinite(val) || val < 0) return 'unverified-price';
      return val === 0 ? 'zero' : 'paid';
    }
    if (key === 'price') return 'unverified-price';
    if (key === 'tiers') {
      if (!Array.isArray(val) || !val.length) return 'unverified-price';
      let state = 'zero';
      for (const tier of val) {
        const r = isObj(tier) ? checkNode('tier', tier, depth + 1) : 'unverified-price';
        if (r === 'paid') return r;
        if (r !== 'zero') state = r;
      }
      return state;
    }
    if (!isObj(val)) return 'unverified-price';
    const meta = depth ? PRICE_META_KEYS : TOP_PRICE_META_KEYS;
    let state = '';
    for (const [k, v] of Object.entries(val)) {
      if (meta.has(k) && isScalar(v)) continue;
      const r = KNOWN_PRICE_KEYS.has(k) ? checkNode(k, v, depth + 1)
        : hasPositivePrice(v, depth + 1) ? 'paid' : 'unverified-price';
      if (r === 'paid') return r;
      if (!state || r !== 'zero') state = r;
    }
    return state || 'unverified-price';
  };
  const state = checkNode('cost', cost, 0);
  return { ok: state === 'zero', state, reason: state === 'zero' ? '' : state };
}

// 严格原生类型校验 go.monthly_usage：本期自动免费仅允许字段显式存在且为 null
function inspectMonthlyUsage(goObj) {
  if (!isObj(goObj) || !Object.prototype.hasOwnProperty.call(goObj, 'monthly_usage')) {
    return { ok: false, state: 'unverified-usage', reason: 'unverified-usage' };
  }
  const v = goObj.monthly_usage;
  if (v === null) return { ok: true, state: 'free-null', reason: '' };
  if (v === '∞' || v === Infinity || (typeof v === 'string' && v.trim().toLowerCase() === 'infinity')) {
    return { ok: false, state: 'infinity-unverified', reason: 'infinity-unverified' };
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return { ok: false, state: 'subscription', reason: 'subscription-usage' };
  }
  return { ok: false, state: 'unverified-usage', reason: 'unverified-usage' };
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

// 工具能力三态合并：任一显式 false 拒绝；全部未知 = unknown
function parseToolCapability(raw) {
  let seen = false, anyFalse = false, anyTrue = false;
  for (const v of [raw.capabilities?.tool_call, raw.capabilities?.tool_use, raw.capabilities?.tools, raw.tool_call, raw.tool_use]) {
    let b;
    if (typeof v === 'boolean') b = v;
    else if (isObj(v) && typeof v.supported === 'boolean') b = v.supported;
    else continue;
    seen = true; if (b === false) anyFalse = true; else anyTrue = true;
  }
  if (!seen) return 'unknown';
  return anyFalse ? false : anyTrue ? true : 'unknown';
}

// 视觉能力：显式声明优先（显式禁用优先），否则看 modalities.input 的已知图片格式
function parseVision(raw) {
  let explicit = null;
  for (const v of [raw.capabilities?.vision, raw.capabilities?.image]) {
    let b;
    if (typeof v === 'boolean') b = v;
    else if (isObj(v) && typeof v.supported === 'boolean') b = v.supported;
    else continue;
    if (b === false) explicit = false; else if (explicit !== false) explicit = true;
  }
  const rawIn = raw.modalities?.input;
  const inputs = Array.isArray(rawIn) ? rawIn.map(x => String(x).trim().toLowerCase()).filter(Boolean) : null;
  const knownMimes = ['image/png', 'image/jpeg', 'image/webp'];
  const specific = inputs ? [...new Set(inputs.filter(m => knownMimes.includes(m)))] : [];
  const hasGeneric = !!inputs && inputs.includes('image');
  if (explicit === false) return { vision: false, mimes: [] };
  if (explicit === true) return { vision: true, mimes: (inputs && !hasGeneric && specific.length) ? specific : null };
  if (hasGeneric) return { vision: true, mimes: null };
  if (specific.length) return { vision: true, mimes: specific };
  if (inputs) return { vision: false, mimes: [] };
  return { vision: 'unknown', mimes: null };
}

// 工具选择模式：保留端点来源；Responses 端点的 choice 只按已验证映射收窄到 auto/none
function parseToolChoices(raw) {
  const norm = v => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const cap = raw.capabilities?.tool_choice;
  if (cap !== undefined && cap !== null) return { choices: [...new Set(norm(cap))], source: 'capabilities.tool_choice' };
  if (raw.tool_choice !== undefined && raw.tool_choice !== null) return { choices: [...new Set(norm(raw.tool_choice))], source: 'tool_choice' };
  const resp = raw.api?.responses?.capabilities?.tools?.choice;
  if (resp !== undefined && resp !== null) {
    const mapped = norm(resp).filter(m => m === 'auto' || m === 'none');
    return { choices: [...new Set(mapped)], source: 'api.responses.capabilities.tools.choice' };
  }
  return { choices: null, source: '' };
}

export function normalizeModel(raw, { now = Date.now(), allowTraining = true, allowChatOnly = false, denySet = null, staticCollision = () => false, keyId = '' } = {}) {
  if (!isObj(raw)) return { ok: false, id: '', wireId: '', reason: 'invalid-entry' };
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const wireId = PREFIX_RE.exec(rawId)?.[2].trim() ?? rawId;
  if (!ID_RE.test(wireId)) return { ok: false, id: '', wireId, reason: 'invalid-id' };
  const id = wireId.toLowerCase();
  if (isFreeAlias(id)) return { ok: false, id, wireId, reason: 'reserved-alias' };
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
    freeEvidence: false,
    caps: null,
    metaSig: '',
  };
  // T-02：先提取价格、用量与免费证据（受保护身份），再判断 static-collision 与 deny；deny 只阻止调用，不消除受保护身份
  const price = inspectPricing(raw.cost);
  const usage = inspectMonthlyUsage(raw.go);
  base.priceState = price.ok ? (usage.ok ? price.state : usage.state) : price.state;
  const goTraining = raw.go?.training;
  base.training = goTraining === true ? true : goTraining === false ? false : 'unknown';
  base.zdr = raw.go?.zdr === true ? true : raw.go?.zdr === false ? false : null;
  base.limitedRegions = raw.go?.limited_regions === true || raw.limited_regions === true;
  // 保护身份与发送资格独立。即使首次见到时就缺价，也不能把该 ID 交给主站。
  const official = OFFICIAL_FREE_IDS.has(id) ? OFFICIAL_FREE_EVIDENCE[id] : null;
  const freeSuffix = id.endsWith('-free');
  const hasFlag = isObj(raw.go) && Object.hasOwn(raw.go, 'free');
  const freeFlag = hasFlag ? raw.go.free : undefined;
  base.protectedIdentity = !!official || freeSuffix || freeFlag === true;
  base.negativeEvidence = freeFlag === false || price.state === 'paid' || usage.state === 'subscription';
  if (base.protectedIdentity && price.ok && usage.ok && (!hasFlag || freeFlag === true)) {
    base.evidence = official ? { kind: 'official', source: official.source, at: official.at }
      : { kind: freeSuffix ? 'catalog-zero-free' : 'catalog-flag-free', source: 'go-catalog', at: utcDay(now) };
  }
  base.freeEvidence = !!base.evidence;
  if (base.protectedIdentity && staticCollision(id)) return { ...base, ok: false, reason: 'static-collision' };
  if (denySet && denySet.has(id)) return { ...base, ok: false, reason: 'denied' };
  if (freeFlag === false) return { ...base, ok: false, reason: 'explicit-not-free' };
  if (hasFlag && freeFlag !== true) return { ...base, ok: false, reason: 'unverified-free' };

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
  const toolCap = parseToolCapability(raw);
  if (toolCap === false && !allowChatOnly) return { ...base, ok: false, reason: 'no-tools' };
  base.chatOnly = toolCap === false;
  if (base.expiresAt && base.expiresAt <= now) return { ...base, ok: false, reason: 'expired' };
  if (raw.go?.region_available === false || raw.region_available === false) return { ...base, ok: false, reason: 'region-blocked' };
  if (!price.ok) return { ...base, ok: false, priceState: price.state, reason: price.reason };
  if (!usage.ok) return { ...base, ok: false, priceState: usage.state, reason: usage.reason };
  if (!base.evidence) return { ...base, ok: false, priceState: 'unverified-free', reason: 'no-free-evidence' };
  if (!isObj(raw.limit) || !isPosSafeInt(raw.limit.context) || !isPosSafeInt(raw.limit.output)) {
    return { ...base, ok: false, priceState: 'unverified', reason: 'unverified-limits' };
  }
  const inputLimit = isPosSafeInt(raw.limit.input) ? raw.limit.input : null;
  const visionInfo = parseVision(raw);
  const structuredOutput = raw.capabilities?.structured_output === true;
  const reasoning = raw.capabilities?.reasoning === true || raw.capabilities?.reasoning?.supported === true;
  const choiceInfo = parseToolChoices(raw);
  const countTokens = raw.capabilities?.count_tokens === true ? true : raw.capabilities?.count_tokens === false ? false : 'unknown';
  const caps = {
    context_window: raw.limit.context,
    max_output_tokens: raw.limit.output,
    input_limit: inputLimit,
    thinking: reasoning ? 'enabled' : 'unknown',
    vision: visionInfo.vision,
    image_input_mimes: visionInfo.mimes,
    tool_use: toolCap,
    parallel_tool_use: raw.capabilities?.parallel_tool_use === true ? true : raw.capabilities?.parallel_tool_use === false ? false : 'unknown',
    tool_reference: raw.capabilities?.tool_reference === true ? true : raw.capabilities?.tool_reference === false ? false : 'unknown',
    count_tokens: countTokens,
    history_compat_group: null,
    midloop_verified: false,
    mcp_tool_use_history: raw.capabilities?.mcp_tool_use_history === true ? true : raw.capabilities?.mcp_tool_use_history === false ? false : 'unknown',
    usage: 'anthropic',
    structured_output: structuredOutput,
    reasoning_supported: reasoning,
    tool_choices: choiceInfo.choices,
    tool_choices_source: choiceInfo.source,
    source: 'catalog',
    at: new Date(now).toISOString().slice(0, 10),
  };
  base.caps = caps;
  base.metaSig = JSON.stringify([
    wireId, type,
    caps.context_window, caps.max_output_tokens, caps.input_limit, caps.thinking, caps.vision, caps.image_input_mimes,
    caps.tool_use, caps.parallel_tool_use, caps.tool_reference, caps.count_tokens, caps.mcp_tool_use_history,
    caps.structured_output, caps.reasoning_supported, caps.tool_choices, caps.tool_choices_source,
    base.priceState, freeFlag, base.training, base.limitedRegions, base.expiresAt, base.evidence?.kind || '', 'go-catalog',
  ]);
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

// 从 OpenCode 目录提取全部 chat/text 模型（含付费、受限、免费）支持的思考档位，不影响免费证据与探针缓存签名。
export function extractCatalogEfforts(data) {
  const out = new Map();
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    if (!isObj(item) || typeof item.id !== 'string') continue;
    const rawId = item.id.trim();
    const wireId = PREFIX_RE.exec(rawId)?.[2].trim() ?? rawId;
    if (!ID_RE.test(wireId)) continue;
    const id = canon(wireId);
    if (!id || isFreeAlias(id)) continue;
    const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    if (type && type !== 'chat' && type !== 'text') continue;
    const effs = normalizeEfforts(item.capabilities?.reasoning?.effort);
    if (effs && !out.has(id)) out.set(id, effs);
  }
  return out;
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
  const toolVerified = !rec.chatOnly && (assumeToolVerified || !!(rec.probeOk && (!rec.probeExpiresAt || rec.probeExpiresAt > now)));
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

// 工具探针必须唯一 report_sum 且参数恰为 {"value":5}。纯聊天探针只接受完整、非空的文本响应。
export function createProbeStreamParser(startAt, now = () => Date.now(), chatOnly = false) {
  let msgStart = false, msgStop = false, stopReason = '', streamErr = '', ttftMs = 0;
  let textIndex = null, hasText = false;
  const toolBlocks = new Map(); // index -> { name, initInput, jsonParts, count }
  let totalToolStarts = 0;
  const dec = sseDecoder((ev, data) => {
    if (ev === 'ping' || ev === '' && !data) return;
    let j = null;
    try { j = data ? JSON.parse(data) : null; } catch { streamErr = 'bad-json'; return; }
    if (ev === 'error' || j?.type === 'error') { streamErr = 'sse-error'; return; }
    for (const usage of [j?.usage, j?.message?.usage]) {
      if (usage !== undefined && (!isObj(usage) || (usage.opencode !== undefined && !isObj(usage.opencode)) ||
          [usage.cost, usage.opencode?.cost, usage.opencode?.list_cost, usage.opencode?.allowance].some(v => v !== undefined && v !== 0))) {
        streamErr = 'billing-conflict';
        return;
      }
    }
    if (chatOnly) {
      if (ev !== j?.type || msgStop || (!msgStart && ev !== 'message_start') || (msgStart && ev === 'message_start')) {
        streamErr = 'bad-chat-stream';
        return;
      }
      if (ev === 'content_block_start') {
        if (textIndex !== null || !Number.isInteger(j.index) || j.content_block?.type !== 'text') { streamErr = 'bad-chat-block'; return; }
        textIndex = j.index;
        hasText ||= typeof j.content_block.text === 'string' && !!j.content_block.text.trim();
      } else if (ev === 'content_block_delta') {
        if (textIndex === null || j.index !== textIndex || j.delta?.type !== 'text_delta' || typeof j.delta.text !== 'string') { streamErr = 'bad-chat-block'; return; }
        hasText ||= !!j.delta.text.trim();
      } else if (ev === 'content_block_stop') {
        if (textIndex === null || j.index !== textIndex) streamErr = 'bad-chat-block';
        textIndex = null;
      } else if (ev === 'message_delta' && (textIndex !== null || !hasText)) {
        streamErr = 'bad-chat-stream';
      }
    }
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
      if (chatOnly) {
        if (stopReason !== 'end_turn' || textIndex !== null || !hasText) return { ok: false, reason: 'incomplete-chat', ttftMs };
        return { ok: true, reason: '', ttftMs: ttftMs || Math.max(0, now() - startAt) };
      }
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
    agentFor = () => undefined,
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
    this.agentFor = agentFor;
    this.getGoEndpoint = getGoEndpoint;
    this.getPool = getPool;
    this.getConfig = getConfig;
    this.isAdmitted = isAdmitted;
    this.stateDir = stateDir;
    this.stateFile = stateDir ? path.join(stateDir, STATE_FILE_NAME) : '';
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
    this.overflowStaticIds = new Set(); // 仅保存已注册的冲突 ID，历史满时其余未知 ID 统一拒绝
    this.persistedFreeIds = new Set();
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
    this.keyGenMap = new Map(); // keyId -> eligibility generation
    this.keyState = new Map(); // keyId -> { records: Map<id, rec>, unavailable: [], freeIds: Set, paidIds: Set, staticCollisionIds: Set, efforts: Map, catalogAt, gen }
    this.catalogEfforts = new Map(); // canon model id -> normalized effort array (from OpenCode catalog)
    this.collisionIds = new Set(); // static collisions + cross-key free/paid conflicts
    this.protectedEvidenceIds = new Set(); // current generation ids with independent free evidence
    this.lastCatalogOkAt = 0;
    this.health = new Map(); // scopeKey -> { coolUntil, consecFails, halfOpen, halfOpenOwner, coolGen, coolKind, samples: [{ at, ok, ttftMs }] }
    this.probeCache = new Map(); // `${keyId}|${id}` -> { ok, probeAt, expiresAt, metaSig, eligGen, reason }
    this.lastProbeTime = new Map(); // `${keyId}|${id}` -> ms
    this.lastToastKey = '';
    this.pendingAlert = null;
    this.overLimitAlert = false;
    this.catalogLimitHit = false;
    this.traces = [];
    this._pinnedCfgRef = null;
    this._pinnedSet = EMPTY_SET;
    this._denyCfgRef = null;
    this._denySet = EMPTY_SET;
    this.wsLimits = new Map(); // wsKey -> { kind: '429'|'403', untilMs, generation, reason, blockedAt, probing, probeOwner, reauthedKeys }
    this.wsGen = 0;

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
      chatOnly: new Map(),
      ranked: [],
      unavailable: [],
      leader: null,
      lastErrorCode,
      protectedIds: EMPTY_SET,
    });
  }

  _activeKeys() {
    const pool = this.getPool();
    if (!pool || !Array.isArray(pool.KEYS)) return [];
    const now = this.now();
    return pool.KEYS.filter(k => k && k.key && pool.groupWeight(k.group) > 0 && (typeof pool.isKeyActive !== 'function' || pool.isKeyActive(k, now)));
  }

  _keyGen(keyId) { return this.keyGenMap.get(keyId) || 0; }
  _bumpKeyGen(keyId) { const n = this._keyGen(keyId) + 1; this.keyGenMap.set(keyId, n); return n; }

  _healthKey(id, keyObj = null) {
    const ws = keyObj?.account || 'instance';
    return `${ws}|${id}`;
  }

  _getHealth(id, keyObj = null) {
    const k = this._healthKey(id, keyObj);
    let h = this.health.get(k);
    if (!h) this.health.set(k, h = { coolUntil: 0, consecFails: 0, halfOpen: false, halfOpenOwner: null, coolGen: 0, coolKind: '', samples: [] });
    if (h.halfOpenOwner === undefined) h.halfOpenOwner = null;
    if (h.coolGen === undefined) h.coolGen = 0;
    if (h.coolKind === undefined) h.coolKind = '';
    return h;
  }

  _syncUtcDay(now = this.now()) {
    const today = utcDay(now);
    if (today > this.probeDayUtc) {
      this.probeDayUtc = today;
      this.probeUsed = 0;
    }
  }

  _parseStateText(text) {
    const o = JSON.parse(text);
    if (!isObj(o) || o.version !== 1 || !Array.isArray(o.knownFreeIds) || typeof o.probeDayUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.probeDayUtc) || !Number.isInteger(o.probeUsed) || o.probeUsed < 0) {
      throw Error('invalid state schema');
    }
    if (o.knownFreeIds.length > KNOWN_IDS_MAX) throw Error('knownFreeIds exceeds limit');
    const ids = [];
    const seen = new Set();
    for (const raw of o.knownFreeIds) {
      if (typeof raw !== 'string' || !ID_RE.test(raw)) throw Error('invalid id in knownFreeIds');
      const id = raw.toLowerCase();
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    return { knownFreeIds: ids, probeDayUtc: o.probeDayUtc, probeUsed: o.probeUsed };
  }

  _loadState() {
    if (this.stateLoaded || !this.stateFile) return;
    this.stateLoaded = true;
    let text;
    try { text = fs.readFileSync(this.stateFile, 'utf8'); }
    catch (e) {
      if (e.code === 'ENOENT') { this.stateCorrupt = false; this.persistedFreeIds = new Set(); this._syncUtcDay(this.now()); return; }
      this.stateCorrupt = true;
      this.log(`go-free: 状态文件不可读，暂停新增探测与新增放行：${e.code || e.message}`);
      return;
    }
    try {
      const s = this._parseStateText(text);
      this.knownFreeIds = new Set(s.knownFreeIds);
      if (this.knownFreeIds.size === KNOWN_IDS_MAX) this.log('go-free: knownFreeIds 已满，暂停新增身份放行');
      this.persistedFreeIds = new Set(s.knownFreeIds);
      this.probeDayUtc = s.probeDayUtc;
      this.probeUsed = s.probeUsed;
      this._syncUtcDay(this.now());
      this.stateCorrupt = false;
    } catch (e) {
      this.stateCorrupt = true;
      this.log(`go-free: 状态文件损坏，暂停新增探测与新增放行：${e.code || e.message}`);
    }
  }

  // 切换状态根目录：先把原文件/内存状态迁移并验证成完整 v1，再切换；失败保持原目录
  setStateDir(dir) {
    if (!dir || dir === this.stateDir) return true;
    const newFile = path.join(dir, STATE_FILE_NAME);
    let srcText = null, destText = null;
    if (this.stateFile) {
      try { srcText = fs.readFileSync(this.stateFile, 'utf8'); }
      catch (e) { if (e.code !== 'ENOENT') { this.log(`go-free: 读取原状态文件失败，拒绝切换状态目录：${e.code || e.message}`); return false; } }
    }
    try { destText = fs.readFileSync(newFile, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') { this.log(`go-free: 读取新状态目录失败，拒绝切换：${e.code || e.message}`); return false; } }
    let src = null, dest = null;
    try { if (srcText !== null) src = this._parseStateText(srcText); }
    catch (e) { this.log(`go-free: 原状态文件 v1 校验失败，拒绝切换状态目录：${e.message}`); return false; }
    try { if (destText !== null) dest = this._parseStateText(destText); }
    catch (e) { this.log(`go-free: 新状态目录已有损坏的 v1 文件，拒绝覆盖：${e.message}`); return false; }
    if (src || dest || this.knownFreeIds.size) {
      const ids = new Set();
      for (const id of src?.knownFreeIds || []) ids.add(id);
      for (const id of dest?.knownFreeIds || []) ids.add(id);
      for (const id of this.knownFreeIds) ids.add(id);
      if (ids.size > KNOWN_IDS_MAX) { this.log('go-free: 迁移后 knownFreeIds 超过上限，拒绝切换状态目录'); return false; }
      const day = [src?.probeDayUtc, dest?.probeDayUtc, this.probeDayUtc].filter(Boolean).sort().at(-1);
      let used = 0;
      for (const s of [src, dest]) if (s && s.probeDayUtc === day && s.probeUsed > used) used = s.probeUsed;
      if (this.probeDayUtc === day && this.probeUsed > used) used = this.probeUsed;
      const out = JSON.stringify({ version: 1, knownFreeIds: [...ids], probeDayUtc: day, probeUsed: used }, null, 2) + '\n';
      try {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = newFile + '.tmp';
        fs.writeFileSync(tmp, out);
        fs.renameSync(tmp, newFile);
        this._parseStateText(fs.readFileSync(newFile, 'utf8'));
      } catch (e) { this.log(`go-free: 状态目录迁移失败，保留原目录：${e.code || e.message}`); return false; }
    }
    this.stateDir = dir;
    this.stateFile = newFile;
    this.stateLoaded = false;
    this._loadState();
    return true;
  }

  async _persistState() {
    if (!this.stateFile || !this.started || this.stateCorrupt) return false;
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return false;
    const ids = [...this.knownFreeIds];
    const payload = JSON.stringify({
      version: 1,
      knownFreeIds: ids,
      probeDayUtc: this.probeDayUtc,
      probeUsed: this.probeUsed,
    }, null, 2) + '\n';
    const file = this.stateFile;
    const write = async () => {
      const c = this.getConfig() || GO_FREE_DEFAULTS;
      if (!c.enabled) return false;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await writeFileAtomic(file, payload);
        if (this.stateFile === file) for (const id of ids) if (this.knownFreeIds.has(id)) this.persistedFreeIds.add(id);
        return true;
      } catch (e) {
        this.log(`go-free: 状态文件写入失败，继续拦截并稍后重试：${e.code || e.message}`);
        return false;
      }
    };
    const p = this.persistQueue.then(write, write);
    this.persistQueue = p.catch(() => false);
    return p;
  }

  async _flushPendingState() {
    if (!this.stateFile || this.stateCorrupt) return false;
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return false;
    let pending = false;
    for (const id of this.knownFreeIds) if (!this.persistedFreeIds.has(id)) { pending = true; break; }
    if (!pending) return true;
    return this._persistState();
  }

  _pinnedIdsSet(cfg) {
    const arr = cfg?.pinned_ids;
    if (this._pinnedCfgRef === arr) return this._pinnedSet;
    const s = Array.isArray(arr) && arr.length ? new Set(arr.map(x => String(x).toLowerCase())) : EMPTY_SET;
    this._pinnedCfgRef = arr;
    this._pinnedSet = s;
    return s;
  }

  _denyIdsSet(cfg) {
    const arr = cfg?.deny;
    if (this._denyCfgRef === arr) return this._denySet;
    const s = Array.isArray(arr) && arr.length ? new Set(arr.map(x => String(x).toLowerCase())) : EMPTY_SET;
    this._denyCfgRef = arr;
    this._denySet = s;
    return s;
  }

  _wsKey(keyObj = null, scope = 'workspace') {
    if (scope === 'global') return `${GO_PROVIDER}|__global__`;
    const acct = keyObj?.account ? String(keyObj.account).trim() : '';
    return `${GO_PROVIDER}|${acct || '__unidentified__'}`;
  }

  _pruneWsLimits(now = this.now()) {
    if (!this.wsLimits.size) return;
    const activeWs = new Set(this._activeKeys().map(k => this._wsKey(k, 'workspace')));
    for (const [k, e] of this.wsLimits) {
      if (e.kind === '429' && !e.probing && now >= e.untilMs && k !== `${GO_PROVIDER}|__global__` && !activeWs.has(k)) {
        this.wsLimits.delete(k);
      }
    }
  }

  _getActiveWsLimit(keyObj = null, now = this.now()) {
    if (!this.wsLimits.size) return null;
    const gKey = `${GO_PROVIDER}|__global__`;
    const aKey = this._wsKey(keyObj, 'workspace');
    const g = this.wsLimits.get(gKey) || null;
    const a = this.wsLimits.get(aKey) || null;
    const pick = (x, xKey, y, yKey) => {
      if (!x) return y ? { wsKey: yKey, entry: y } : null;
      if (!y) return { wsKey: xKey, entry: x };
      if (x.kind === '403' && y.kind !== '403') return { wsKey: xKey, entry: x };
      if (y.kind === '403' && x.kind !== '403') return { wsKey: yKey, entry: y };
      if (x.kind === '403' && y.kind === '403') return x.generation >= y.generation ? { wsKey: xKey, entry: x } : { wsKey: yKey, entry: y };
      // 两个范围同时到期时，所有工作区必须竞争同一全局令牌。
      if (x.probing || (now >= x.untilMs && now >= y.untilMs && !y.probing)) return { wsKey: xKey, entry: x };
      if (x.untilMs !== y.untilMs) return x.untilMs > y.untilMs ? { wsKey: xKey, entry: x } : { wsKey: yKey, entry: y };
      return x.probing ? { wsKey: xKey, entry: x } : { wsKey: yKey, entry: y };
    };
    return pick(g, gKey, a, aKey);
  }

  // 收头立即生效。正文只补充头中没有的限制或更广的范围，绝不重新起算。
  applyWorkspaceFailure(key, status, failure, now, applied = '') {
    const scope = failure.wideScope;
    if (!scope || scope === applied || applied === 'global') return applied;
    if (status === 429) this.recordWorkspaceLimit(key, { scope, waitMs: failure.coolMs, now });
    else if (status === 403) this.recordWorkspaceForbidden(key, { scope, now });
    return scope;
  }

  recordWorkspaceLimit(keyObj = null, { scope = 'workspace', waitMs = 60000, reason = 'go-account-429', now = this.now() } = {}) {
    this._pruneWsLimits(now);
    const dur = Math.max(1000, Number(waitMs) || 60000);
    const wsKey = this._wsKey(keyObj, scope);
    const cur = this.wsLimits.get(wsKey);
    if (cur && cur.kind === '403') return cur; // 绝不将 403 降级为 429
    const untilMs = Math.max(cur?.untilMs || 0, now + dur);
    const entry = { kind: '429', untilMs, generation: ++this.wsGen, reason, blockedAt: now, probing: false, probeOwner: null, reauthedKeys: null };
    this.wsLimits.set(wsKey, entry);
    return entry;
  }

  recordWorkspaceForbidden(keyObj = null, { scope = 'workspace', reason = 'go-account-403', now = this.now() } = {}) {
    const wsKey = this._wsKey(keyObj, scope);
    const gen = ++this.wsGen;
    const entry = { kind: '403', untilMs: Infinity, generation: gen, reason, blockedAt: now, probing: false, probeOwner: null, reauthedKeys: new Set() };
    this.wsLimits.set(wsKey, entry);
    const active = this._activeKeys();
    for (const k of active) {
      if (scope !== 'global' && this._wsKey(k, 'workspace') !== wsKey) continue;
      this._bumpKeyGen(k.id);
      const prefix = k.id + '|';
      for (const pkey of [...this.probeCache.keys()]) if (pkey.startsWith(prefix)) this.probeCache.delete(pkey);
      for (const pkey of [...this.lastProbeTime.keys()]) if (pkey.startsWith(prefix)) this.lastProbeTime.delete(pkey);
      this.manualProbeQueue = this.manualProbeQueue.filter(x => x.keyId !== k.id);
      this.keyState.delete(k.id);
    }
    this._recomputeEvidence();
    if (this.started) this._publishCurrent({ now, lastErrorCode: reason, fetchedAt: this.snapshot.fetchedAt });
    return entry;
  }

  peekWorkspaceLimit(keyObj = null, now = this.now(), { count = false } = {}) {
    const hit = this._getActiveWsLimit(keyObj, now);
    if (!hit) return { ok: true, token: null };
    const { wsKey, entry } = hit;
    if (entry.kind === '403') {
      return { ok: false, kind: '403', status: 403, code: 'go-free-workspace-forbidden', reason: 'go-free-workspace-forbidden', message: 'OpenCode Go workspace access is forbidden until re-authorized.', wsKey, wsGen: entry.generation };
    }
    if (now < entry.untilMs) {
      const waitMs = Math.max(1, entry.untilMs - now);
      return { ok: false, kind: '429', status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', waitMs, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), untilMs: entry.untilMs, message: 'OpenCode Go workspace is rate limited.', wsKey, wsGen: entry.generation };
    }
    if (count) {
      return { ok: false, kind: '429', status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', waitMs: 1000, retryAfterS: 1, untilMs: entry.untilMs, message: 'OpenCode Go workspace is awaiting recovery trial.', wsKey, wsGen: entry.generation };
    }
    if (entry.probing) {
      return { ok: false, kind: '429', status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', waitMs: 1000, retryAfterS: 1, untilMs: entry.untilMs, probing: true, message: 'OpenCode Go workspace recovery trial is in flight.', wsKey, wsGen: entry.generation };
    }
    return { ok: true, needsRecoveryTrial: true, wsKey, wsGen: entry.generation, token: null };
  }

  claimWorkspaceLimit(keyObj = null, now = this.now(), holder = null) {
    const hit = this._getActiveWsLimit(keyObj, now);
    if (!hit) return { ok: true, token: null, wsGen: 0 };
    const { wsKey, entry } = hit;
    if (entry.kind === '403') {
      return { ok: false, kind: '403', status: 403, code: 'go-free-workspace-forbidden', reason: 'go-free-workspace-forbidden', message: 'OpenCode Go workspace access is forbidden until re-authorized.', wsKey, wsGen: entry.generation };
    }
    if (now < entry.untilMs) {
      const waitMs = Math.max(1, entry.untilMs - now);
      return { ok: false, kind: '429', status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', waitMs, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), untilMs: entry.untilMs, message: 'OpenCode Go workspace is rate limited.', wsKey, wsGen: entry.generation };
    }
    if (holder && entry.probing && entry.probeOwner === holder && holder.wsGen === entry.generation) {
      return { ok: true, token: holder, wsGen: entry.generation };
    }
    if (entry.probing) {
      return { ok: false, kind: '429', status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', waitMs: 1000, retryAfterS: 1, untilMs: entry.untilMs, probing: true, message: 'OpenCode Go workspace recovery trial is in flight.', wsKey, wsGen: entry.generation };
    }
    const token = { wsKey, wsGen: entry.generation, released: false };
    entry.probing = true;
    entry.probeOwner = token;
    return { ok: true, token, wsGen: entry.generation };
  }

  releaseWorkspaceProbe(token) {
    if (!token || typeof token !== 'object') return;
    token.released = true;
    const entry = this.wsLimits.get(token.wsKey);
    if (entry && entry.probeOwner === token) { entry.probing = false; entry.probeOwner = null; }
  }

  recordWorkspaceSuccess(keyObj = null, { token = null, wsGen = undefined } = {}) {
    if (!token || token.released || token.wsGen !== wsGen) return;
    const entry = this.wsLimits.get(token.wsKey);
    if (entry?.kind === '429' && entry.probeOwner === token && entry.generation === wsGen) {
      this.wsLimits.delete(token.wsKey);
      token.released = true;
    }
  }

  chatRestriction(now = this.now()) {
    const keys = this._activeKeys();
    if (!keys.length || keys.every(k => this.keyBlocked.has(k.id)) || !this.lastCatalogOkAt || this.stateCorrupt)
      return { status: 503, code: 'go-free-catalog' };
    return this._aggregateWsReject(keys.filter(k => !this.keyBlocked.has(k.id)), now);
  }

  _aggregateWsReject(entries, now, { count = false } = {}) {
    if (!entries.length) return null;
    let has403 = false, minUntil = Infinity;
    for (const k of entries) {
      const w = this.peekWorkspaceLimit(k, now, { count });
      if (w.ok) return null;
      if (w.kind === '403') has403 = true;
      else if (w.kind === '429') minUntil = Math.min(minUntil, w.untilMs || (now + (w.waitMs || 1000)));
    }
    if (has403) return { status: 403, code: 'go-free-workspace-forbidden', reason: 'go-free-workspace-forbidden', message: 'OpenCode Go workspace access is forbidden until re-authorized.' };
    const waitMs = Number.isFinite(minUntil) ? Math.max(1000, minUntil - now) : 60000;
    return { status: 429, code: 'go-free-workspace-rate-limited', reason: 'go-free-workspace-rate-limited', retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), message: 'OpenCode Go workspace is rate limited.' };
  }

  classifyRequest(raw, preCanon = canon(raw)) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const pinnedIds = this._pinnedIdsSet(cfg);
    const denyIds = this._denyIdsSet(cfg);
    const protectedIds = this.snapshot.protectedIds || EMPTY_SET;
    if (preCanon && typeof raw === 'string' && raw.indexOf('/') < 0 && !isFreeAlias(preCanon) && !preCanon.endsWith('-free')) {
      if (
        (!this.knownFreeIds.size || !this.knownFreeIds.has(preCanon))
        && (!protectedIds.size || !protectedIds.has(preCanon))
        && (!this.collisionIds.size || !this.collisionIds.has(preCanon))
        && (!pinnedIds.size || !pinnedIds.has(preCanon))
        && (!denyIds.size || !denyIds.has(preCanon))
        && !OFFICIAL_FREE_IDS.has(preCanon)
      ) {
        if (this.knownFreeIds.size < KNOWN_IDS_MAX && !this.stateCorrupt) return NORMAL_FAST;
        if (!this.staticKnown(preCanon)) {
          return { kind: 'blocked', status: 503, code: this.stateCorrupt ? 'go-free-state-corrupt' : 'go-free-known-limit', requested: preCanon, requestedRaw: raw.trim(), message: 'OpenCode Go identity history is unavailable or full. Unknown models are blocked.' };
        }
        if (!this.overflowStaticIds.has(preCanon)) return NORMAL_FAST;
      }
    }
    return classifyGoRequest(raw, {
      knownFreeIds: this.knownFreeIds,
      catalogIds: this.overflowStaticIds,
      protectedIds,
      collisionIds: this.collisionIds,
      pinnedIds,
      denyIds,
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
    this.keyAccounts = new Map(this._activeKeys().map(k => [k.id, k.account]));
    this._loadState(); // 即使关闭也要读回已知免费身份，用于拦截曾识别的免费 ID
    if (cfg.enabled) {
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
    return JSON.stringify(this._activeKeys().map(k => [k.id, k.account]).sort());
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
      this.manualProbeQueue = [];
      this.keyState.clear();
      this.catalogEfforts.clear();
      this.probeCache.clear();
      this.collisionIds = new Set();
      this.protectedEvidenceIds = new Set();
      this.lastCatalogOkAt = 0;
      return;
    }
    if (this.started) {
      // 切换线路时同步撤销旧探测，目录获取失败也不能用直连结果给代理线路放行（反之亦然）。
      for (const [keyId, ks] of this.keyState) {
        for (const [id, rec] of ks.records) {
          if (!!rec.metaSig?.endsWith('|proxy') === usesGoProxy(nextCfg, id)) continue;
          ks.records.delete(id);
          this.probeCache.delete(keyId + '|' + id);
          this.lastProbeTime.delete(keyId + '|' + id);
          this.manualProbeQueue = this.manualProbeQueue.filter(x => x.id !== id);
        }
      }
      // 热加载新增 deny：立即撤候选、清探针缓存、移出待探任务（移除 deny 后须重新拉目录并重新探测）
      const denySet = this._denyIdsSet(nextCfg);
      if (denySet.size) {
        for (const [keyId, ks] of this.keyState) {
          for (const [id, rec] of [...ks.records]) {
            if (!denySet.has(id)) continue;
            ks.records.delete(id);
            ks.unavailable.push({ id: rec.id, wireId: rec.wireId, keyId, reason: 'denied', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps });
            this.probeCache.delete(`${keyId}|${id}`);
            this.lastProbeTime.delete(`${keyId}|${id}`);
          }
        }
        this.manualProbeQueue = this.manualProbeQueue.filter(x => !denySet.has(String(x.id || '').toLowerCase()));
      }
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
    const accounts = new Map(this._activeKeys().map(k => [k.id, k.account]));
    const activeIds = new Set(accounts.keys());
    for (const [id, account] of accounts) {
      if (this.keyAccounts?.has(id) && this.keyAccounts.get(id) !== account) activeIds.delete(id);
    }
    this.keyAccounts = accounts;
    for (const k of [...this.keyBlocked.keys()]) if (!activeIds.has(k)) this.keyBlocked.delete(k);
    for (const keyId of [...this.keyState.keys()]) if (!activeIds.has(keyId)) this.keyState.delete(keyId);
    for (const keyId of [...this.keyGenMap.keys()]) if (!activeIds.has(keyId)) this._bumpKeyGen(keyId);
    for (const pkey of [...this.probeCache.keys()]) { const keyId = pkey.slice(0, pkey.indexOf('|')); if (!activeIds.has(keyId)) this.probeCache.delete(pkey); }
    for (const pkey of [...this.lastProbeTime.keys()]) { const keyId = pkey.slice(0, pkey.indexOf('|')); if (!activeIds.has(keyId)) this.lastProbeTime.delete(pkey); }
    this.manualProbeQueue = this.manualProbeQueue.filter(x => activeIds.has(x.keyId));
    this._recomputeEvidence();
    if (this.started) this._publishCurrent({ now: this.now(), lastErrorCode: this.snapshot.lastErrorCode, fetchedAt: this.snapshot.fetchedAt });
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

  _republishFromExisting() {
    this._recomputeEvidence();
    this._publishCurrent({ now: this.now(), lastErrorCode: this.snapshot.lastErrorCode, fetchedAt: this.snapshot.fetchedAt || this.lastCatalogOkAt });
  }

  _computeState(ranked, byKeyModel, expiresAt, lastErrorCode, cfg, now) {
    if (!cfg?.enabled) return 'off';
    const go = this.getGoEndpoint();
    const active = this._activeKeys();
    if (!go || !active.length) return 'blocked';
    if (active.length && active.every(k => this.keyBlocked.has(k.id))) return 'blocked';
    if (this.stateCorrupt && !ranked.length) return 'blocked';
    if (this.lastCatalogOkAt === 0 && this.refreshBusy && !lastErrorCode) return 'loading';
    if (ranked.length > 0) return lastErrorCode ? 'stale' : 'ready';
    if (byKeyModel.size > 0 && this.refreshBusy) return 'loading';
    if (lastErrorCode && this.lastCatalogOkAt === 0) return 'blocked';
    return 'empty';
  }

  _usableUntil(rec, p, cfg) {
    let u = (rec.fetchedAt || 0) + (cfg.refresh_minutes + 15) * MIN;
    if (rec.expiresAt && rec.expiresAt < u) u = rec.expiresAt;
    if (p && p.ok && !cfg.probe_on_change) {
      const pu = (p.probeAt || 0) + PROBE_TTL_MS;
      if (pu < u) u = pu;
    }
    return u;
  }

  _effectiveCaps(rec, p) {
    if (!rec.caps) return rec.caps;
    if (p?.ok && p.chatOnly) return { ...rec.caps, tool_use: false, parallel_tool_use: false };
    if (p && p.ok && p.metaSig === rec.metaSig && rec.caps.tool_use === 'unknown') return { ...rec.caps, tool_use: true };
    return rec.caps;
  }

  _liveProbeRec(rec, now, cfg) {
    const keyGen = this._keyGen(rec.keyId);
    if (rec.eligGen !== undefined && rec.eligGen !== keyGen) return null;
    if (this.keyBlocked.has(rec.keyId)) return null;
    if (this.collisionIds.has(rec.id)) return null;
    if (this._denyIdsSet(cfg).has(rec.id)) return null;
    const ks = this.keyState.get(rec.keyId);
    const liveRec = ks?.records.get(rec.id);
    if (!liveRec || liveRec.metaSig !== rec.metaSig || (liveRec.eligGen !== undefined && liveRec.eligGen !== keyGen)) return null;
    const p = this.probeCache.get(`${rec.keyId}|${rec.id}`);
    if (!p || !p.ok || p.metaSig !== rec.metaSig || (p.eligGen !== undefined && p.eligGen !== keyGen)) return null;
    const usableUntil = this._usableUntil(rec, p, cfg);
    if (!(usableUntil > now)) return null;
    const caps = this._effectiveCaps(rec, p);
    return { ...rec, caps, chatOnly: !!p.chatOnly || rec.chatOnly, probeOk: true, probeAt: p.probeAt, probeExpiresAt: usableUntil, usableUntil };
  }

  _liveModelEntry(entry, now, cfg, activeMap) {
    const live = [];
    for (const rec of entry.keyEntries || []) {
      if (!activeMap.has(rec.keyId)) continue;
      const lr = this._liveProbeRec(rec, now, cfg);
      if (!lr) continue;
      const keyObj = activeMap.get(rec.keyId);
      const h = this._getHealth(lr.id, keyObj);
      lr.score = scoreCandidate(lr, h, cfg, this.getBenchmarks(), now);
      live.push(lr);
    }
    if (!live.length) return null;
    live.sort(compareRanked);
    const best = live[0];
    return { ...best, id: entry.id, caps: best.caps, keyEntries: live, eligibleKeyIds: live.map(e => e.keyId), score: best.score, training: best.training, zdr: best.zdr, limitedRegions: best.limitedRegions };
  }

  _liveRanked(now, cfg, activeMap = null, chat = false) {
    const map = activeMap || new Map(this._activeKeys().map(k => [k.id, k]));
    const out = [];
    const entries = chat ? [...this.snapshot.ranked, ...this.snapshot.chatOnly.values()] : this.snapshot.ranked;
    for (const entry of entries) {
      const live = this._liveModelEntry(entry, now, cfg, map);
      if (live) out.push(live);
    }
    out.sort(compareRanked);
    return out;
  }

  effortsFor(model) {
    const m = canon(model);
    if (m === GO_FREE_ALIAS) {
      const leader = this.snapshot?.ranked?.[0]?.id;
      return (leader && this.catalogEfforts.get(leader)) || null;
    }
    return this.catalogEfforts.get(m) || null;
  }

  _recomputeEvidence() {
    const activeIds = new Set(this._activeKeys().map(k => k.id));
    const free = new Set(), paid = new Set(), collisions = new Set(), efforts = new Map();
    for (const [keyId, ks] of this.keyState) {
      if (!activeIds.has(keyId) || this.keyBlocked.has(keyId)) continue;
      if (ks.gen !== this._keyGen(keyId)) continue;
      for (const id of ks.freeIds || []) free.add(id);
      for (const id of ks.paidIds || []) paid.add(id);
      for (const id of ks.staticCollisionIds || []) collisions.add(id);
      if (ks.efforts) for (const [id, list] of ks.efforts) if (!efforts.has(id)) efforts.set(id, list);
    }
    for (const id of free) if (paid.has(id)) collisions.add(id);
    // 另一个 key 提供了否定证据，旧的正向探针结果也不能在冲突解除后复用。
    if (collisions.size) {
      for (const km of this.probeCache.keys()) if (collisions.has(km.slice(km.lastIndexOf('|') + 1))) this.probeCache.delete(km);
      this.manualProbeQueue = this.manualProbeQueue.filter(x => !collisions.has(x.id));
    }
    this.protectedEvidenceIds = free;
    this.collisionIds = collisions;
    this.catalogEfforts = efforts;
  }

  _collectCurrent(cfg, now) {
    const activeMap = new Map(this._activeKeys().map(k => [k.id, k]));
    const byKeyModel = new Map();
    const codingIds = new Set();
    const unavailable = [];
    const denySet = new Set((cfg.deny || []).map(x => x.toLowerCase()));
    for (const [keyId, ks] of this.keyState) {
      if (!activeMap.has(keyId) || this.keyBlocked.has(keyId) || ks.gen !== this._keyGen(keyId)) continue;
      for (const rec of ks.records.values()) {
        if (denySet.has(rec.id) || (!cfg.allow_training && rec.training !== false)) {
          unavailable.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: denySet.has(rec.id) ? 'denied' : (rec.training === true ? 'training-disallowed' : 'training-unknown'), training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps });
          continue;
        }
        if (!this.persistedFreeIds.has(rec.id)) {
          unavailable.push({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: this.stateCorrupt ? 'state-corrupt' : 'state-write-failed', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps });
          continue;
        }
        if (this.collisionIds.has(rec.id)) continue;
        byKeyModel.set(`${keyId}|${rec.id}`, rec);
        if (!rec.chatOnly) codingIds.add(rec.id);
      }
      for (const u of ks.unavailable || []) unavailable.push(u);
    }
    for (const id of this.collisionIds) unavailable.push({ id, wireId: id, keyId: '', reason: 'conflict' });
    // 同一模型已有工具候选时复用其资格。其他 key 缺工具，不能借资格，也不为同 ID 另发聊天探针。
    for (const [km, rec] of byKeyModel) if (rec.chatOnly && codingIds.has(rec.id)) byKeyModel.delete(km);
    return { byKeyModel, unavailable };
  }

  _publishCurrent({ now = this.now(), lastErrorCode = undefined, fetchedAt = undefined } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const err = lastErrorCode !== undefined ? lastErrorCode : (this.snapshot?.lastErrorCode || '');
    const { byKeyModel, unavailable } = this._collectCurrent(cfg, now);
    const ft = fetchedAt !== undefined ? fetchedAt : (this.lastCatalogOkAt || this.snapshot?.fetchedAt || 0);
    this._publishMaps(byKeyModel, unavailable, ft, 0, err);
  }

  _publishMaps(byKeyModel, unavailable, fetchedAt, expiresAt, lastErrorCode = '') {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const now = this.now();
    const benchmarks = this.getBenchmarks();
    const activeMap = new Map(this._activeKeys().map(k => [k.id, k]));
    const activeIds = new Set(activeMap.keys());
    const byModel = new Map();
    const chatOnly = new Map();
    const ranked = [];
    const seenUnavail = new Set();
    const unavailList = [];
    const pushUnavail = u => {
      const k = `${u.keyId || ''}|${u.id}|${u.reason}`;
      if (!seenUnavail.has(k)) { seenUnavail.add(k); unavailList.push(u); }
    };
    for (const u of unavailable) pushUnavail(u);
    for (const id of this.collisionIds) pushUnavail({ id, wireId: id, keyId: '', reason: 'conflict' });
    const modelGroups = new Map();
    for (const rec of byKeyModel.values()) {
      if (!activeIds.has(rec.keyId) || this.keyBlocked.has(rec.keyId)) continue;
      if (rec.eligGen !== undefined && rec.eligGen !== this._keyGen(rec.keyId)) continue;
      if (!this.persistedFreeIds.has(rec.id)) continue;
      if (this.collisionIds.has(rec.id)) {
        pushUnavail({ id: rec.id, wireId: rec.wireId, keyId: rec.keyId, reason: 'conflict', training: rec.training, zdr: rec.zdr, limitedRegions: rec.limitedRegions, caps: rec.caps });
        continue;
      }
      const keyGen = this._keyGen(rec.keyId);
      const p = this.probeCache.get(`${rec.keyId}|${rec.id}`);
      const probeBase = !!(p && p.ok && p.metaSig === rec.metaSig && (p.eligGen === undefined || p.eligGen === keyGen));
      const usableUntil = probeBase ? this._usableUntil(rec, p, cfg) : 0;
      const verified = probeBase && usableUntil > now;
      const caps = probeBase ? this._effectiveCaps(rec, p) : rec.caps;
      const enriched = { ...rec, caps, chatOnly: !!p?.chatOnly || rec.chatOnly, probeOk: probeBase, probeAt: p?.probeAt || 0, probeExpiresAt: usableUntil, probeReason: p?.reason || '', usableUntil };
      const keyObj = activeMap.get(rec.keyId);
      const h = this._getHealth(rec.id, keyObj);
      const score = scoreCandidate(enriched, h, cfg, benchmarks, now);
      enriched.score = score;
      if (verified) {
        if (!modelGroups.has(rec.id)) modelGroups.set(rec.id, []);
        modelGroups.get(rec.id).push(enriched);
      } else {
        let reason;
        if (!p || !probeBase) reason = p && !p.ok ? `probe-failed:${p.reason}` : 'unverified';
        else reason = 'expired';
        pushUnavail({ id: enriched.id, wireId: enriched.wireId, keyId: enriched.keyId, reason, chatOnly: rec.chatOnly, training: enriched.training, zdr: enriched.zdr, limitedRegions: enriched.limitedRegions, caps: enriched.caps, score });
      }
    }
    for (const [id, recs] of modelGroups) {
      if (recs.some(r => !r.chatOnly)) {
        for (let i = recs.length - 1; i >= 0; i--) if (recs[i].chatOnly) recs.splice(i, 1);
      }
      recs.sort(compareRanked);
      const best = recs[0];
      const modelEntry = { ...best, id, keyEntries: recs, eligibleKeyIds: recs.map(r => r.keyId) };
      if (best.chatOnly) {
        chatOnly.set(id, modelEntry);
        continue;
      }
      byModel.set(id, modelEntry);
      ranked.push(modelEntry);
    }
    ranked.sort(compareRanked);
    unavailList.sort((a, b) => unavailBucket(a.reason) - unavailBucket(b.reason) || String(a.reason || '').localeCompare(String(b.reason || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    const prevLeader = this.snapshot.leader;
    const prevState = this.snapshot.state;
    const newLeader = ranked[0]?.id || null;
    const computedExpires = ranked.length ? Math.min(...ranked.map(m => m.usableUntil || Infinity)) : (expiresAt || 0);
    const protectedIds = (this.protectedEvidenceIds.size || this.collisionIds.size) ? new Set([...this.protectedEvidenceIds, ...this.collisionIds]) : EMPTY_SET;
    this.generation++;
    const state = this._computeState(ranked, byKeyModel, computedExpires, lastErrorCode, cfg, now);
    this.snapshot = Object.freeze({
      generation: this.generation,
      state,
      fetchedAt,
      expiresAt: Number.isFinite(computedExpires) ? computedExpires : 0,
      byKeyModel,
      byModel,
      chatOnly,
      ranked,
      unavailable: unavailList.slice(0, FREE_IDS_MAX),
      leader: newLeader,
      lastErrorCode,
      protectedIds,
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
    this._publishCurrent({ now: this.now(), lastErrorCode: this.snapshot.lastErrorCode });
  }

  _revokeKey(keyId, reason, { publish = true } = {}) {
    this.keyBlocked.set(keyId, reason);
    this._bumpKeyGen(keyId);
    const prefix = keyId + '|';
    for (const pkey of [...this.probeCache.keys()]) if (pkey.startsWith(prefix)) this.probeCache.delete(pkey);
    for (const pkey of [...this.lastProbeTime.keys()]) if (pkey.startsWith(prefix)) this.lastProbeTime.delete(pkey);
    this.manualProbeQueue = this.manualProbeQueue.filter(x => x.keyId !== keyId);
    this.keyState.delete(keyId);
    this._recomputeEvidence();
    if (publish && this.started) this._publishCurrent({ now: this.now(), lastErrorCode: reason, fetchedAt: this.snapshot.fetchedAt });
  }

  _processKeyCatalog(k, data, { now, cfg, denySet, genAt }) {
    const records = new Map();
    const unavailable = [];
    const freeIds = new Set();
    const paidIds = new Set();
    const staticCollisionIds = new Set();
    const seenInKey = new Map();
    const conflictedInKey = new Set();
    for (const item of data) {
      const nm = normalizeModel(item, { now, allowTraining: cfg.allow_training, allowChatOnly: true, denySet, staticCollision: this.staticKnown, keyId: k.id });
      // 线路变化只使该模型原有的探测结果失效。
      if (nm.ok && usesGoProxy(cfg, nm.id)) nm.metaSig += '|proxy';
      if (!nm.id) continue;
      // 先记下所有身份和否定证据，包括同 key 内相互矛盾的重复项。
      if (nm.freeEvidence) freeIds.add(nm.id);
      if (nm.negativeEvidence) paidIds.add(nm.id);
      if (nm.reason === 'static-collision') staticCollisionIds.add(nm.id);
      if (nm.protectedIdentity && !this.knownFreeIds.has(nm.id)) {
        if (this.knownFreeIds.size < KNOWN_IDS_MAX) {
          this.knownFreeIds.add(nm.id);
          if (this.knownFreeIds.size === KNOWN_IDS_MAX) this.log('go-free: knownFreeIds 已满，暂停新增身份放行');
        } else if (nm.reason === 'static-collision') {
          this.overflowStaticIds.add(nm.id);
        }
      }
      // 保留上游的身份与计费冲突证据，已下架模型不再进入候选、探测或页面诊断。
      if (isRetiredModel(nm.id)) continue;
      const prev = seenInKey.get(nm.id);
      if (prev) {
        if (prev.wireId !== nm.wireId || prev.metaSig !== nm.metaSig || prev.priceState !== nm.priceState || !!prev.freeEvidence !== !!nm.freeEvidence) {
          conflictedInKey.add(nm.id);
          seenInKey.delete(nm.id);
        }
        continue;
      }
      seenInKey.set(nm.id, nm);
    }
    for (const cid of conflictedInKey) {
      unavailable.push({ id: cid, wireId: cid, keyId: k.id, reason: 'metadata-conflict' });
      records.delete(cid);
    }
    for (const nm of seenInKey.values()) {
      if (conflictedInKey.has(nm.id)) continue;
      if (nm.protectedIdentity) {
        if (this.stateCorrupt) {
          unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'state-corrupt', training: nm.training, zdr: nm.zdr, limitedRegions: nm.limitedRegions, caps: nm.caps });
          continue;
        }
        if (!this.knownFreeIds.has(nm.id)) {
          unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: 'known-limit' });
          continue;
        }
      }
      if (nm.ok) {
        const rec = { ...nm, fetchedAt: now, eligGen: genAt };
        const pkey = `${k.id}|${nm.id}`;
        const oldP = this.probeCache.get(pkey);
        if (oldP && (oldP.metaSig !== nm.metaSig || oldP.eligGen !== genAt)) this.probeCache.delete(pkey);
        records.set(nm.id, rec);
      } else {
        unavailable.push({ id: nm.id, wireId: nm.wireId, keyId: k.id, reason: nm.reason, training: nm.training, zdr: nm.zdr, limitedRegions: nm.limitedRegions, caps: nm.caps });
      }
    }
    const efforts = extractCatalogEfforts(data);
    return { records, unavailable, freeIds, paidIds, staticCollisionIds, efforts, catalogAt: now, gen: genAt };
  }

  async _waitOpenCodeSpacing(signal) {
    if (!(this.probeSpacingMs > 0) || !this.lastProbeAt) return;
    const elapsed = this.now() - this.lastProbeAt;
    if (elapsed >= this.probeSpacingMs) return;
    const waitMs = this.probeSpacingMs - elapsed;
    if (this.transport?.sleep) await this.transport.sleep(waitMs, signal);
    else await new Promise(r => setTimeout(r, waitMs));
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
      const denySet = this._denyIdsSet(cfg);
      let anySuccess = false;
      let minRetryAfterMs = 0;
      for (const k of keys) {
        if (isStale()) return { ok: false, stale: true };
        await this._waitOpenCodeSpacing(ac.signal);
        if (isStale()) return { ok: false, stale: true };
        const genAt = this._keyGen(k.id);
        const wsGenAtStart = this.wsGen;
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
        if (res && !res.blocked) this.lastProbeAt = this.now();
        if (isStale()) return { ok: false, stale: true };
        if (this._keyGen(k.id) !== genAt) continue; // 期间被撤权 / key 变换：旧 GET 不能恢复资格
        if (!res || res.error || res.blocked) {
          lastErrorCode = res?.blocked ? 'admission-blocked' : (res?.error || 'network');
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          lastErrorCode = `catalog-${res.status}`;
          this._revokeKey(k.id, `catalog-${res.status}`, { publish: true });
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
        if (res.status !== 200) { lastErrorCode = `catalog-${res.status}`; continue; }
        const wsCur = this._getActiveWsLimit(k, this.now());
        if (wsCur && wsCur.entry.kind === '403' && wsGenAtStart < wsCur.entry.generation) {
          // 403 拒绝发生前发起的旧 GET 不能恢复资格
          continue;
        }
        const parsed = parseCatalog(res.text);
        if (!parsed.ok) { lastErrorCode = parsed.error; continue; }
        anySuccess = true;
        this.lastCatalogOkAt = now;
        const priorKnown = this.knownFreeIds.size;
        const processed = this._processKeyCatalog(k, parsed.data, { now, cfg, denySet, genAt });
        if (wsCur && wsCur.entry.kind === '403' && wsGenAtStart >= wsCur.entry.generation) {
          wsCur.entry.reauthedKeys ||= new Set();
          wsCur.entry.reauthedKeys.add(k.id);
          for (const rec of processed.records.values()) rec.reauthWsGen = wsCur.entry.generation;
        }
        this.keyBlocked.delete(k.id);
        const oldKs = this.keyState.get(k.id);
        let removedAny = false;
        if (oldKs) {
          for (const oldId of oldKs.records.keys()) {
            const oldRec = oldKs.records.get(oldId);
            const nextRec = processed.records.get(oldId);
            if (!nextRec || nextRec.metaSig !== oldRec.metaSig) {
              this.probeCache.delete(`${k.id}|${oldId}`);
              this.manualProbeQueue = this.manualProbeQueue.filter(x => !(x.keyId === k.id && x.id === oldId));
              removedAny = true;
            }
          }
        }
        this.keyState.set(k.id, processed);
        if (removedAny || processed.paidIds.size || processed.staticCollisionIds.size) {
          this._recomputeEvidence();
          this._publishCurrent({ now: this.now(), lastErrorCode: this.snapshot.lastErrorCode, fetchedAt: this.lastCatalogOkAt });
        }
        // 其余 key 的目录可能阻塞或被热关闭取消，已识别的身份先落盘。
        if (priorKnown !== this.knownFreeIds.size && k !== keys.at(-1)) await this._flushPendingState();
      }
      if (isStale()) return { ok: false, stale: true };
      // 新发现的免费 ID 必须串行原子落盘成功后才能发布
      const saved = await this._flushPendingState();
      if (isStale()) return { ok: false, stale: true };
      if (!saved) {
        // 预算写盘或失败的下一轮 GET 不能让本轮未落盘的候选复活，必须重新取得认证目录。
        for (const [keyId, ks] of this.keyState) {
          for (const [id, rec] of ks.records) {
            if (this.persistedFreeIds.has(id)) continue;
            ks.records.delete(id);
            ks.unavailable.push({ id, keyId, wireId: rec.wireId, reason: 'state-write-failed' });
          }
        }
      }
      this._recomputeEvidence();
      const now2 = this.now();
      if (anySuccess) {
        this.failCount = 0;
        nextDelayMs = Math.max(minRetryAfterMs, cfg.refresh_minutes * MIN);
      } else {
        this.failCount++;
        const backoffMin = RETRY_BACKOFF_MIN[Math.min(this.failCount - 1, RETRY_BACKOFF_MIN.length - 1)];
        nextDelayMs = Math.max(minRetryAfterMs, backoffMin * MIN);
      }
      this._publishCurrent({ now: now2, lastErrorCode: anySuccess ? '' : (lastErrorCode || 'refresh-failed'), fetchedAt: anySuccess ? now2 : (this.lastCatalogOkAt || this.snapshot.fetchedAt) });
      if (anySuccess) {
        // 按 key、模型、目录能力签名复用分类。撤权和签名变化已在目录发布前清除缓存。
        // 未发送的候选保留待办；已验证失败的只允许手动重试，避免每小时调用。
        if (cfg.probe_on_change) {
          const pending = [];
          for (const [km, rec] of this.snapshot.byKeyModel) {
            const p = this.probeCache.get(km);
            const staleProbe = !p || p.metaSig !== rec.metaSig || p.eligGen !== rec.eligGen;
            const retryFailed = !!p && !p.ok && (reason === 'manual'
              || (TRANSIENT_PROBE_FAIL_RE.test(p.reason || '') && (now2 - (p.probeAt || 0)) >= cfg.refresh_minutes * MIN));
            if (staleProbe || retryFailed) pending.push({ rec, prio: staleProbe ? 0 : 1 });
          }
          if (pending.length) {
            pending.sort((a, b) => a.prio - b.prio);
            await this.classifyChanges(pending.map(x => x.rec), myConfigEpoch, myKeyEpoch, ac.signal);
          }
        } else await this._runProbeRound(myConfigEpoch, myKeyEpoch, ac.signal);
        if (!isStale() && !this.stateCorrupt && this.probeUsed < cfg.probe_daily_limit) {
          const checkNow = this.now();
          let wsRetryMs = Infinity;
          for (const [km, rec] of this.snapshot.byKeyModel) {
            if (this.probeCache.has(km) || this.keyBlocked.has(rec.keyId)) continue;
            const keyObj = keys.find(k => k.id === rec.keyId);
            if (!keyObj) continue;
            const ws = this._getActiveWsLimit(keyObj, checkNow)?.entry;
            if (ws?.kind === '429' && ws.untilMs > checkNow) {
              wsRetryMs = Math.min(wsRetryMs, Math.max(2000, ws.untilMs - checkNow + 1000));
            }
          }
          if (Number.isFinite(wsRetryMs)) nextDelayMs = Math.min(nextDelayMs, wsRetryMs);
        }
        if (!isStale() && !saved) {
          const hasPending = [...this.knownFreeIds].some(id => !this.persistedFreeIds.has(id));
          if (hasPending) nextDelayMs = Math.min(nextDelayMs, MIN);
        }
      } else if (!saved) {
        nextDelayMs = Math.min(nextDelayMs, MIN);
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
      if (this.keyBlocked.has(k.id)) continue;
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

  _probeAllowed(rec, key, now) {
    if (this._usableUntil(rec, null, this.getConfig() || GO_FREE_DEFAULTS) <= now) return false;
    if (!key || this.keyBlocked.has(rec.keyId) || this.collisionIds.has(rec.id) || !this.persistedFreeIds.has(rec.id)) return false;
    if (this.keyState.get(rec.keyId)?.records.get(rec.id) !== rec || rec.eligGen !== this._keyGen(rec.keyId)) return false;
    const ws = this._getActiveWsLimit(key, now)?.entry;
    if (!ws) return true;
    if (ws.kind === '403') return ws.reauthedKeys.has(rec.keyId) && rec.reauthWsGen === ws.generation;
    return !ws.probing && now >= ws.untilMs;
  }

  async classifyChanges(records, configEpoch, keyEpoch, signal) {
    if (this.probeInFlight || this.stateCorrupt) return;
    this.probeInFlight = true;
    try {
      for (const rec of records) {
        if (signal?.aborted || this.stopped || configEpoch !== this.configEpoch || keyEpoch !== this.keyEpoch) break;
        await this._probeOne(rec, signal, configEpoch, keyEpoch);
        const proof = this.probeCache.get(rec.keyId + '|' + rec.id);
        // 工具响应完整但语义不合格时，另发一次纯文本测试。拒绝、计费异常和截断不重试。
        if (!rec.chatOnly && proof && !proof.ok && /^(wrong-stop-reason|wrong-tool-(count|name|value)|bad-tool-args)$/.test(proof.reason)) {
          await this._probeOne(rec, signal, configEpoch, keyEpoch, true);
        }
      }
      if (!signal?.aborted && configEpoch === this.configEpoch && keyEpoch === this.keyEpoch) this._recomputeScores();
    } finally {
      this.probeInFlight = false;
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
        if (this.keyBlocked.has(rec.keyId)) continue;
        if (rec.eligGen !== undefined && rec.eligGen !== this._keyGen(rec.keyId)) continue;
        const pre = scoreCandidate(rec, this._getHealth(rec.id), cfg, benchmarks, now, { assumeToolVerified: true, initialHealthPlaceholder: true });
        if (!modelEntries.has(rec.id)) modelEntries.set(rec.id, []);
        modelEntries.get(rec.id).push({ rec, pre });
      }
      const orderedModels = [...modelEntries.entries()].map(([id, list]) => {
        list.sort((a, b) => compareRanked({ ...a.rec, score: a.pre }, { ...b.rec, score: b.pre }));
        return { id, list, pre: list[0].pre };
      }).sort((a, b) => compareRanked({ id: a.id, caps: a.list[0].rec.caps, score: a.pre }, { id: b.id, caps: b.list[0].rec.caps, score: b.pre }));

      const keyMap = new Map(this._activeKeys().map(k => [k.id, k]));
      const allowed = rec => this._probeAllowed(rec, keyMap.get(rec.keyId), this.now());
      const probedThisRound = new Set();
      const maxProbes = 2 * cfg.probe_top + 1;
      let usedThisRound = 0, okDistinct = 0;

      // 优先处理显式点名排队的受控探针
      while (this.manualProbeQueue.length && usedThisRound < maxProbes && !isStale()) {
        const req = this.manualProbeQueue.shift();
        const km = `${req.keyId}|${req.id}`;
        const rec = byKM.get(km);
        if (!rec || probedThisRound.has(km) || !allowed(rec)) continue;
        probedThisRound.add(km);
        usedThisRound++;
        await this._probeOne(rec, signal, myConfigEpoch, myKeyEpoch);
      }

      if (cfg.probe_on_change) { if (!isStale()) this._recomputeScores(); return; }
      // 前 probe_top 个模型（失败时按预分补位，直至达到 probe_top 个可用或本轮上限）
      for (const m of orderedModels) {
        if (isStale() || okDistinct >= cfg.probe_top || usedThisRound >= maxProbes) break;
        const primaryRec = m.list.find(x => allowed(x.rec))?.rec;
        if (!primaryRec) continue;
        const km = `${primaryRec.keyId}|${primaryRec.id}`;
        const keyGen = this._keyGen(primaryRec.keyId);
        const existing = this.probeCache.get(km);
        if (existing && existing.ok && existing.metaSig === primaryRec.metaSig && (existing.eligGen === undefined || existing.eligGen === keyGen) && existing.expiresAt > this.now()) {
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
          if (!allowed(rec)) continue;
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

  async _probeOne(rec, signal, myConfigEpoch, myKeyEpoch, chatOnly = rec.chatOnly) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const go = this.getGoEndpoint();
    if (!cfg.enabled || !go || this.stateCorrupt) return false;
    const keyObj = this._activeKeys().find(k => k.id === rec.keyId);
    const valid = () => !this.stopped && !signal?.aborted && this.configEpoch === myConfigEpoch && this.keyEpoch === myKeyEpoch &&
      !this.stateCorrupt && this.getConfig()?.enabled && !this._denyIdsSet(cfg).has(rec.id) &&
      this.isAdmitted() && this._probeAllowed(rec, keyObj, this.now());
    if (!valid()) return false;
    const keyGen = this._keyGen(rec.keyId);
    // 无空槽或有排队用户时延后，不抢占用户流量
    if (Number.isFinite(go.limit) && (go.inFlight >= go.limit || go.queue.size > 0)) return false;

    const now0 = this.now();
    this._syncUtcDay(now0);
    if (this.probeUsed >= cfg.probe_daily_limit) return false;

    await this._waitOpenCodeSpacing(signal);
    if (!valid()) return false;
    // 先持久化预占。并发撤权、排队或压缩期间未发出的探针必须归还预算。
    this._syncUtcDay(this.now());
    if (this.probeUsed >= cfg.probe_daily_limit) return false;
    const reservedDay = this.probeDayUtc;
    this.probeUsed++;
    const persisted = await this._persistState();
    const km = rec.keyId + '|' + rec.id;
    let sent = false, recovery = null, failure = null;
    const preHealth = this._getHealth(rec.id, keyObj);
    const preCoolGen = preHealth.coolGen;
    const preWsGen = this.wsGen;
    const startAt = this.now();
    const body = Buffer.from(JSON.stringify({ model: rec.wireId, ...(chatOnly ? CHAT_PROBE_BODY : PROBE_BODY_TEMPLATE) }));
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    const absTimer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    absTimer.unref?.();
    let ttftTimer = setTimeout(() => ac.abort(), PROBE_TTFT_TIMEOUT_MS);
    ttftTimer.unref?.();
    let ok = false, reason = 'failed', ttftMs = 0, status = 0, errDetail = '';
    try {
      if (!persisted || !valid()) return false;
      const { res } = await this.transport.send(go, {
        agentFor: this.agentFor, logicalModel: rec.id, wireModel: rec.wireId,
        method: 'POST',
        path: '/v1/messages',
        headers: {
          authorization: 'Bearer ' + keyObj.key,
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-opencode-session': randomUUID(),
          'user-agent': `relay-hub/${this.build}`,
          'accept-encoding': 'identity',
        },
        clientHeaders: { 'content-type': 'application/json' },
        body,
        signal: ac.signal,
        admitted: () => {
          if (!valid() || (Number.isFinite(go.limit) && (go.inFlight >= go.limit || go.queue.size > 0))) return false;
          if (this._getActiveWsLimit(keyObj)?.entry.kind === '403') return true; // valid 已复核新目录与代次
          const claim = this.claimWorkspaceLimit(keyObj);
          recovery = claim.token;
          return claim.ok;
        },
        onCreated: () => {
          sent = true;
          this.lastProbeAt = this.now();
          this.lastProbeTime.set(km, this.lastProbeAt);
        },
      });
      status = res.statusCode;
      if (status !== 200) {
        const headers = res.headers, now = this.now();
        const head = classifyGoFailure({ status, headers, now, truncated: true });
        const applied = this.applyWorkspaceFailure(keyObj, status, head, now);
        const raw = await this.transport.readAll(res, { signal: ac.signal, truncate: false }); // 默认 ERR_MAX
        const dec = this.transport.decodeBody(headers, raw);
        const truncated = res.complete === false || (!dec.decoded && !/^(identity)?$/i.test(headers['content-encoding'] || ''));
        const bodyText = dec.body.toString('utf8');
        failure = classifyGoFailure({ status, headers, now, body: bodyText, truncated, consecFails: preHealth.consecFails });
        this.applyWorkspaceFailure(keyObj, status, failure, now, applied);
        reason = failure.reason;
        errDetail = truncated ? '' : quotaMsg(bodyText).slice(0, 120);
      } else {
        const parser = createProbeStreamParser(startAt, this.now, chatOnly);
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
      }
    } catch (e) {
      reason = ac.signal.aborted ? 'timeout' : 'transport-error';
    } finally {
      clearTimeout(absTimer);
      if (ttftTimer) clearTimeout(ttftTimer);
      signal?.removeEventListener('abort', onParentAbort);
      if (sent) this.lastProbeAt = this.now();
      if (!sent && this.probeDayUtc === reservedDay) {
        this.probeUsed = Math.max(0, this.probeUsed - 1);
        if (persisted) await this._persistState();
      }
      if (recovery) {
        if (ok && !signal?.aborted && !this.stopped && this.configEpoch === myConfigEpoch && this.keyEpoch === myKeyEpoch &&
            this.keyState.get(rec.keyId)?.records.get(rec.id) === rec && this.persistedFreeIds.has(rec.id) && !this.collisionIds.has(rec.id))
          this.recordWorkspaceSuccess(keyObj, { token: recovery, wsGen: recovery.wsGen });
        this.releaseWorkspaceProbe(recovery);
      }
    }
    // 旧探针 / 撤权 / 配置变化 / 元数据变化：结果作废，不得恢复资格
    const curCfgAfter = this.getConfig() || GO_FREE_DEFAULTS;
    if (this.stopped || this.configEpoch !== myConfigEpoch || this.keyEpoch !== myKeyEpoch || signal?.aborted || curCfgAfter.enabled !== true) return false;
    if (this._denyIdsSet(curCfgAfter).has(rec.id)) return false;
    if (this.keyBlocked.has(rec.keyId) || this._keyGen(rec.keyId) !== keyGen || this.stateCorrupt) return false;
    const nowKs = this.keyState.get(rec.keyId);
    const nowRec = nowKs?.records.get(rec.id);
    if (!sent || nowRec !== rec || !this.persistedFreeIds.has(rec.id) || this.collisionIds.has(rec.id)) return false;
    const failLog = () => this.log(`go-free: 探针失败 ${rec.id}（${chatOnly ? 'chat' : 'tools'}）HTTP ${status || 0} reason=${reason}${failure?.retryAfterMs ? ` retryAfter=${Math.ceil(failure.retryAfterMs / 1000)}s` : ''}${errDetail ? ` · ${errDetail}` : ''}`);
    if (failure?.kind === 'key-invalid') { failLog(); this.clearKeyEligibility(rec.keyId); return false; }
    if (failure?.revoke) { failLog(); this.revokeModel(rec.id, rec.keyId, failure.kind); return false; }
    const wsAfter = this._getActiveWsLimit(keyObj, this.now());
    if (ok && wsAfter && wsAfter.entry.kind === '403') {
      if (wsAfter.entry.generation <= preWsGen && nowRec.reauthWsGen === wsAfter.entry.generation) {
        this.wsLimits.delete(wsAfter.wsKey);
      } else {
        return false; // 期间产生了更新的 403，不得恢复
      }
    }
    if (ok && wsAfter?.entry.kind === '429') return false;
    if (failure?.healthSample) this.recordSample(rec.id, keyObj, false, 0, failure.coolMs, { kind: failure.kind === 'model-rate-limit' ? 'rate-limit' : 'transient' });
    else if (ok) this.recordSample(rec.id, keyObj, true, ttftMs, 0, { coolGen: preCoolGen });
    const endAt = this.now();
    const exp = rec.expiresAt ? Math.min(endAt + PROBE_TTL_MS, rec.expiresAt) : endAt + PROBE_TTL_MS;
    this.probeCache.set(km, { ok, chatOnly, probeAt: endAt, expiresAt: exp, metaSig: rec.metaSig, eligGen: keyGen, reason });
    if (ok) this.log(`go-free: 探针通过 ${rec.id}（${chatOnly ? 'chat' : 'tools'}）ttft=${ttftMs}ms`);
    else failLog();
    return ok;
  }

  peekCooling(id, keyObj = null, now = this.now()) {
    const h = this._getHealth(id, keyObj);
    if (h.coolUntil > now) return { ok: false, waitMs: Math.max(1, h.coolUntil - now), coolUntil: h.coolUntil };
    if (h.coolUntil > 0 && h.halfOpen) return { ok: false, waitMs: 1000, coolUntil: h.coolUntil, halfOpen: true };
    return { ok: true, halfOpen: false };
  }

  claimCooling(id, keyObj = null, now = this.now(), holder = null) {
    const h = this._getHealth(id, keyObj);
    if (holder && h.halfOpen && h.halfOpenOwner === holder && holder.coolGen === h.coolGen) return { ok: true, halfOpen: true, token: holder };
    if (h.coolUntil <= now) {
      if (h.coolUntil > 0 && h.halfOpen) return { ok: false, waitMs: 1000, coolUntil: h.coolUntil, halfOpen: true };
      if (h.coolUntil > 0) {
        const token = { model: id, keyId: keyObj?.id || '', keyObj, coolGen: h.coolGen, released: false };
        h.halfOpen = true; h.halfOpenOwner = token;
        return { ok: true, halfOpen: true, token };
      }
      return { ok: true, halfOpen: false, token: null };
    }
    return { ok: false, waitMs: Math.max(1, h.coolUntil - now), coolUntil: h.coolUntil };
  }

  releaseHalfOpen(id, keyObj = null, token = null) {
    if (token && typeof token === 'object') {
      token.released = true;
      const h = this._getHealth(id, keyObj || token.keyObj || null);
      if (h.halfOpenOwner === token) { h.halfOpen = false; h.halfOpenOwner = null; }
      return;
    }
    const h = this._getHealth(id, keyObj);
    h.halfOpen = false; h.halfOpenOwner = null;
  }

  recordSample(id, keyObj, ok, ttftMs = 0, coolMs = 0, opts = {}) {
    const now = this.now();
    const h = this._getHealth(id, keyObj);
    const token = opts.token || null;
    const gen = opts.coolGen !== undefined ? opts.coolGen : (token ? token.coolGen : undefined);
    if (ok) {
      if (gen === undefined || h.coolGen === gen) {
        h.consecFails = 0;
        h.coolUntil = 0;
        h.coolKind = '';
      }
      if (token && h.halfOpenOwner === token) { h.halfOpen = false; h.halfOpenOwner = null; }
      if (token) token.released = true;
      h.samples.push({ at: now, ok: true, ttftMs: Math.max(0, Number(ttftMs) || 0) });
    } else {
      h.consecFails++;
      const dur = coolMs > 0 ? coolMs : Math.min(MAX_COOL_MS, BASE_COOL_MS * (2 ** Math.max(0, h.consecFails - 1)));
      h.coolUntil = Math.max(h.coolUntil, now + dur);
      h.coolGen++;
      h.coolKind = opts.kind || 'transient';
      if (token) token.released = true;
      h.halfOpen = false; h.halfOpenOwner = null;
      h.samples.push({ at: now, ok: false, ttftMs: 0 });
    }
    if (h.samples.length > HEALTH_SAMPLES_MAX * 2) h.samples.splice(0, h.samples.length - HEALTH_SAMPLES_MAX * 2);
    this._recomputeScores();
  }

  revokeModel(id, keyId = '', reason = 'revoked') {
    for (const [kid, ks] of this.keyState) {
      if (keyId && kid !== keyId) continue;
      if (ks.records.delete(id)) {
        ks.unavailable.push({ id, wireId: id, keyId: kid, reason });
        this.probeCache.delete(`${kid}|${id}`);
      }
    }
    this._recomputeEvidence();
    this._publishCurrent({ now: this.now(), lastErrorCode: this.snapshot.lastErrorCode });
  }

  clearKeyEligibility(keyId) {
    this._revokeKey(keyId, 'key-401', { publish: true });
  }

  nestedFreeStatus(binding, ctx = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return { ok: false, reason: 'disabled' };
    if (!binding || !binding.model) return { ok: false, reason: 'missing' };
    const active = this._activeKeys();
    if (active.length && active.every(k => this.keyBlocked.has(k.id))) return { ok: false, reason: 'catalog', catalogBlocked: true };
    const now = this.now();
    if (this.collisionIds.has(binding.model) || this._denyIdsSet(cfg).has(binding.model)) return { ok: false, reason: 'conflict' };
    const entry = this.snapshot.byModel.get(binding.model);
    if (!entry) return { ok: false, reason: 'ineligible' };
    const activeMap = new Map(active.map(k => [k.id, k]));
    const live = this._liveModelEntry(entry, now, cfg, activeMap);
    if (!live) return { ok: false, reason: 'expired' };
    const unrestricted = live.keyEntries.filter(e => this.peekWorkspaceLimit(activeMap.get(e.keyId), now, { count: false }).ok);
    if (!unrestricted.length) return { ok: false, reason: 'workspace-restricted' };
    const compatible = this._compatibleEntries({ ...live, keyEntries: unrestricted }, binding.model, {
      history: ctx.history || null,
      policy: ctx.policy || 'aggressive',
      estimate: ctx.estimate === undefined ? 0 : ctx.estimate,
      maxTokens: ctx.maxTokens || 0,
      needs: ctx.needs || {},
      toolChoice: ctx.toolChoice || '',
      imageMimes: ctx.imageMimes || [],
      midLoop: !!ctx.midLoop,
      fromModel: binding.model,
      fromCaps: null,
      sameModelMid: true,
    });
    if (!compatible.length) {
      const hasKey = unrestricted.some(e => activeMap.has(e.keyId));
      return { ok: false, reason: hasKey ? 'incompatible' : 'no-key' };
    }
    return { ok: true, entry: live };
  }

  _compatibleEntries(live, modelId, compat) {
    if (!compat.history) return live.keyEntries;
    const out = [];
    for (const e of live.keyEntries) {
      const fromCaps = compat.fromCaps || e.caps;
      const v = validateSwitch({
        to: { logicalModel: modelId, providerId: GO_PROVIDER, caps: e.caps },
        from: { logicalModel: compat.fromModel || modelId, providerId: GO_PROVIDER, caps: fromCaps },
        policy: compat.policy, forced: false,
        midLoop: !!compat.midLoop && !(compat.sameModelMid && compat.fromModel === modelId),
        estimate: compat.estimate, maxTokens: compat.maxTokens, needs: compat.needs, toolChoice: compat.toolChoice,
        imageMimes: compat.imageMimes,
      });
      if (v.ok) out.push(e);
    }
    return out;
  }

  keyUsableForTarget(target, keyObj, now = this.now(), opts = {}) {
    if (!target || !target.isGoFree || !keyObj) return false;
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return false;
    if (this.keyBlocked.has(keyObj.id)) return false;
    if (!this.peekWorkspaceLimit(keyObj, now, { count: !!opts.count }).ok) return false;
    const rec = this.snapshot.byKeyModel.get(`${keyObj.id}|${target.logicalModel}`);
    if (!rec || (rec.chatOnly && target.chat !== true) || rec.eligGen !== this._keyGen(keyObj.id)) return false;
    const live = this._liveProbeRec(rec, now, cfg);
    if (!live || (live.chatOnly && !target.chat)) return false;
    if (opts.count && live.caps?.count_tokens !== true) return false;
    if (target.compat && target.compat.history) {
      const v = validateSwitch({
        to: { logicalModel: target.logicalModel, providerId: GO_PROVIDER, caps: live.caps },
        from: { logicalModel: target.compat.fromModel || target.logicalModel, providerId: GO_PROVIDER, caps: target.compat.fromCaps || live.caps },
        policy: target.compat.policy, forced: false,
        midLoop: !!target.compat.midLoop && !(target.compat.sameModelMid && target.compat.fromModel === target.logicalModel),
        estimate: target.compat.estimate, maxTokens: target.compat.maxTokens, needs: target.compat.needs, toolChoice: target.compat.toolChoice,
        imageMimes: target.compat.imageMimes,
      });
      if (!v.ok) return false;
    }
    return true;
  }

  admitAttempt(target, keyId, keyObj, now = this.now(), opts = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    if (!cfg.enabled) return { ok: false, reason: 'go-free-disabled', status: 503, code: 'go-free-disabled' };
    if (!target || !target.isGoFree) return { ok: true, token: null, wsToken: null, halfOpen: false };
    if (opts.pinnedId && target.logicalModel !== opts.pinnedId) return { ok: false, reason: 'go-free-pinned-mismatch', status: 403, code: 'go-free-pinned-mismatch' };
    const attempted = opts.attemptedFreeIds;
    if (attempted && attempted.has(target.logicalModel) && opts.allowAttempt !== true) return { ok: false, reason: 'go-free-already-attempted', status: 403, code: 'go-free-already-attempted' };
    if (this.collisionIds.has(target.logicalModel)) return { ok: false, reason: 'go-free-conflict', status: 403, code: 'go-free-conflict' };
    const denySet = this._denyIdsSet(cfg);
    if (denySet.has(target.logicalModel)) return { ok: false, reason: 'go-free-denied', status: 403, code: 'go-free-denied' };
    const active = this._activeKeys();
    if (!active.length) return { ok: false, reason: 'go-free-empty', status: 503, code: 'go-free-empty' };
    const resolvedKey = active.find(k => k.id === keyId);
    if (!resolvedKey || (keyObj && this._wsKey(keyObj) !== this._wsKey(resolvedKey))) return { ok: false, reason: 'go-free-revoked', status: 503, code: 'go-free-revoked' };
    const wsCheck = opts.count
      ? this.peekWorkspaceLimit(resolvedKey, now, { count: true })
      : this.claimWorkspaceLimit(resolvedKey, now, opts.wsHolder || null);
    if (!wsCheck.ok) {
      return { ok: false, reason: wsCheck.code, status: wsCheck.status, code: wsCheck.code, retryAfterS: wsCheck.retryAfterS, workspaceBlocked: true, message: wsCheck.message };
    }
    const wsToken = wsCheck.token || null;
    const wsGen = wsCheck.wsGen || 0;
    const fail = res => { if (wsToken && wsToken !== opts.wsHolder) this.releaseWorkspaceProbe(wsToken); return res; };
    if (active.every(k => this.keyBlocked.has(k.id))) return fail({ ok: false, reason: 'go-free-catalog', status: 503, code: 'go-free-catalog', catalogBlocked: true });
    if (this.lastCatalogOkAt === 0 && this.snapshot.fetchedAt === 0) return fail({ ok: false, reason: 'go-free-catalog', status: 503, code: 'go-free-catalog' });
    if (this.keyBlocked.has(keyId)) return fail({ ok: false, reason: 'go-free-revoked', status: 503, code: 'go-free-revoked' });
    const keyGen = this._keyGen(keyId);
    const rec = this.snapshot.byKeyModel.get(`${keyId}|${target.logicalModel}`);
    const liveRec = this.keyState.get(keyId)?.records.get(target.logicalModel);
    if (!rec || (rec.chatOnly && target.chat !== true) || !liveRec || liveRec.metaSig !== rec.metaSig || rec.eligGen !== keyGen || (liveRec.eligGen !== undefined && liveRec.eligGen !== keyGen)) {
      return fail({ ok: false, reason: 'go-free-revoked', status: 403, code: 'go-free-revoked' });
    }
    if (!cfg.allow_training && rec.training !== false) return fail({ ok: false, reason: 'go-free-training-disallowed', status: 403, code: 'go-free-training-disallowed' });
    const p = this.probeCache.get(`${keyId}|${target.logicalModel}`);
    if (!p || !p.ok || p.metaSig !== rec.metaSig || (p.eligGen !== undefined && p.eligGen !== keyGen)) return fail({ ok: false, reason: 'go-free-unverified', status: 503, code: 'go-free-unverified' });
    if (p.chatOnly && !target.chat) return fail({ ok: false, reason: 'go-free-revoked', status: 403, code: 'go-free-revoked' });
    if (opts.count && target.countKeys && target.countKeys.get(keyId)?.probe !== p) {
      return fail({ ok: false, reason: 'go-free-binding-unavailable', status: 503, code: 'go-free-binding-unavailable' });
    }
    const usableUntil = this._usableUntil(rec, p, cfg);
    if (now >= usableUntil) return fail({ ok: false, reason: 'go-free-expired', status: 503, code: 'go-free-expired' });
    const liveCaps = this._effectiveCaps(rec, p);
    if (opts.count && liveCaps?.count_tokens !== true) {
      return fail({ ok: false, reason: 'go-free-count-tokens', status: 501, code: 'count-tokens', message: `${target.logicalModel} count_tokens is not verified for this key.` });
    }
    const compat = target.compat;
    if (compat && compat.history) {
      const v = validateSwitch({
        to: { logicalModel: target.logicalModel, providerId: GO_PROVIDER, caps: liveCaps },
        from: { logicalModel: compat.fromModel || target.logicalModel, providerId: GO_PROVIDER, caps: compat.fromCaps || liveCaps },
        policy: compat.policy, forced: false,
        midLoop: !!compat.midLoop && !(compat.sameModelMid && compat.fromModel === target.logicalModel),
        estimate: compat.estimate, maxTokens: compat.maxTokens, needs: compat.needs, toolChoice: compat.toolChoice,
        imageMimes: compat.imageMimes,
      });
      if (!v.ok) return fail({ ok: false, reason: 'go-free-incompatible', status: 400, code: 'go-free-incompatible' });
    }
    const h = this._getHealth(target.logicalModel, resolvedKey);
    if (opts.count) {
      const peek = this.peekCooling(target.logicalModel, resolvedKey, now);
      if (!peek.ok) return fail({ ok: false, reason: 'go-free-cooling', status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil((peek.waitMs || 1000) / 1000)), halfOpen: false, coolGen: h.coolGen });
      return { ok: true, token: null, wsToken: null, wsGen, halfOpen: false, coolGen: h.coolGen };
    }
    const claim = this.claimCooling(target.logicalModel, resolvedKey, now, opts.holder || null);
    if (!claim.ok) return fail({ ok: false, reason: 'go-free-cooling', status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil((claim.waitMs || 1000) / 1000)), halfOpen: false, coolGen: h.coolGen });
    return { ok: true, token: claim.token, wsToken, wsGen, halfOpen: !!claim.halfOpen, coolGen: claim.token ? claim.token.coolGen : h.coolGen };
  }

  // 兼容旧调用：返回 '' 或拒绝原因
  checkFinalAdmission(target, keyId, now = this.now(), opts = {}) {
    const r = this.admitAttempt(target, keyId, opts.keyObj || null, now, { pinnedId: opts.pinnedId || '', attemptedFreeIds: opts.attemptedFreeIds || null, allowAttempt: !!opts.allowAttempt, count: false });
    return r.ok ? '' : r.reason;
  }

  buildFreeSegment({
    mode = 'pool',
    chat = false,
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
    forced = false,
  } = {}) {
    const cfg = this.getConfig() || GO_FREE_DEFAULTS;
    const snap = this.snapshot;
    const segmentId = count ? '' : `gf-${++this.segmentSeq}`;
    const result = {
      segmentId, mode, entry, generation: snap.generation, units: [], skipped: {}, cooling: [], reject: null,
      unverifiedExists: false, eligibleCount: 0, stop: false,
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
    const denySet = this._denyIdsSet(cfg);
    if (mode === 'pinned' && (denySet.has(pinnedId) || this.collisionIds.has(pinnedId))) {
      result.reject = { status: 403, code: this.collisionIds.has(pinnedId) ? 'go-free-collision' : 'go-free-forbidden', message: `Model ${pinnedId} is restricted.` };
      return result;
    }
    if (activeKeys.every(k => this.keyBlocked.has(k.id))) {
      result.stop = true;
      result.reject = { status: 503, code: 'go-free-catalog', message: 'OpenCode Go catalog authorization was rejected for all keys.' };
      return result;
    }
    const allWsReject = this._aggregateWsReject(activeKeys.filter(k => !this.keyBlocked.has(k.id)), now, { count });
    if (allWsReject) {
      result.stop = true;
      result.reject = allWsReject;
      return result;
    }
    if (snap.fetchedAt === 0 && this.lastCatalogOkAt === 0) {
      result.reject = { status: 503, code: 'go-free-catalog', message: 'OpenCode Go free catalog is unavailable or expired.' };
      return result;
    }
    // 计数与点名共用单目标准入。仅从未绑定的逻辑池可按当前排名选一次。
    const boundCount = count && mode === 'pool' && !!binding;
    if (boundCount) {
      if (!binding.trusted || binding.providerId !== GO_PROVIDER || !binding.model) {
        result.reject = { status: 503, code: 'go-free-binding-unavailable' };
        return result;
      }
      pinnedId = binding.model;
    }
    const midLoop = !count && !!history && !history.safe;
    const activeMap = new Map(activeKeys.map(k => [k.id, k]));
    const activeIds = new Set(activeMap.keys());
    const liveRanked = pinnedId ? null : this._liveRanked(now, cfg, activeMap, chat);
    const needs = history ? historyNeeds(history) : {};
    const imageMimes = history ? (history.imageMimes || []) : [];
    const estimate = history ? estimateContext(history, calib) : 0;
    const maxTokens = history ? (history.maxTokens || 0) : 0;
    const toolChoice = history ? (history.toolChoice || '') : '';
    const makeCompat = (modelId) => {
      const sameModelMid = midLoop && binding?.model === modelId;
      return {
        history: !!history, policy, estimate, maxTokens, needs, toolChoice, imageMimes,
        fromModel: binding?.model || modelId, fromCaps: fromCaps || null,
        midLoop: midLoop && !sameModelMid, sameModelMid,
      };
    };
    const coolingState = (modelId, entries) => {
      const okEntries = [], cooled = [];
      for (const e of entries) {
        const keyObj = activeMap.get(e.keyId);
        const h = this._getHealth(modelId, keyObj);
        const peek = this.peekCooling(modelId, keyObj, now);
        if (peek.ok) okEntries.push(e);
        else cooled.push({ id: modelId, keyId: e.keyId, coolUntil: h.coolUntil || now + 1000, coolKind: h.coolKind || '' });
      }
      return { okEntries, cooled };
    };
    const copyUnit = (u, i) => ({
      segmentId, innerIndex: i, actualId: u.actualId, wireModel: u.wireModel, providerId: GO_PROVIDER, adapterId: 'anthropic', keyPoolRef: GO_PROVIDER,
      caps: u.caps, eligibleKeyIds: new Set(u.eligibleKeyIds), generation: snap.generation, isGoFree: true, chat, halfOpen: false, halfOpenKeyObj: null, compat: u.compat,
    });

    if (count && !pinnedId) {
      const preferred = liveRanked.find(m => m.keyEntries.some(e => {
        const key = activeMap.get(e.keyId);
        return this.peekWorkspaceLimit(key, now, { count: true }).ok && this.peekCooling(m.id, key, now).ok;
      })) || liveRanked[0];
      if (!preferred) {
        result.reject = { status: 503, code: 'go-free-empty', message: 'No eligible OpenCode Go free model is available.' };
        return result;
      }
      pinnedId = preferred.id;
    }
    if (mode === 'pinned' || count) {
      if (denySet.has(pinnedId) || this.collisionIds.has(pinnedId)) {
        result.reject = { status: 403, code: this.collisionIds.has(pinnedId) ? 'go-free-collision' : 'go-free-forbidden', message: `Model ${pinnedId} is restricted.` };
        return result;
      }
      const entryModel = snap.byModel.get(pinnedId) || (chat && snap.chatOnly.get(pinnedId));
      const live = entryModel ? this._liveModelEntry(entryModel, now, cfg, activeMap) : null;
      if (!live) {
        const unavailForId = snap.unavailable.filter(u => u.id === pinnedId && (chat || !u.chatOnly));
        if (entryModel) {
          let timeExpired = false;
          for (const r of entryModel.keyEntries || []) {
            const p = this.probeCache.get(`${r.keyId}|${r.id}`);
            const ok = !!(p && p.ok && p.metaSig === r.metaSig && (p.eligGen === undefined || p.eligGen === this._keyGen(r.keyId)));
            if (ok && now >= this._usableUntil(r, p, cfg)) { timeExpired = true; break; }
          }
          result.reject = (timeExpired || unavailForId.some(u => u.reason === 'expired'))
            ? { status: 503, code: 'go-free-expired', message: `Model ${pinnedId} free qualification has expired.` }
            : { status: 403, code: 'go-free-key-unavailable', message: `No active eligible key for ${pinnedId}.` };
          return result;
        }
        const unavailable = unavailForId.find(u => ['known-limit', 'state-write-failed', 'state-corrupt', 'expired'].includes(u.reason));
        if (unavailable) {
          result.reject = { status: 503, code: 'go-free-' + unavailable.reason };
          return result;
        }
        const forbidden = unavailForId.find(u => ['price-missing', 'infinity-unverified', 'explicit-not-free', 'unverified-free', 'metadata-conflict', 'paid', 'subscription-usage', 'unverified-usage', 'unverified-price', 'price-invalid', 'region-blocked', 'native-only', 'training-disallowed', 'training-unknown', 'conflict', 'denied', 'model-forbidden', 'static-collision'].includes(u.reason));
        if (forbidden) {
          result.reject = { status: 403, code: forbidden.reason === 'static-collision' ? 'go-free-collision' : forbidden.reason, message: `Model ${pinnedId} is not eligible (${forbidden.reason}).` };
          return result;
        }
        const unverified = unavailForId.find(u => u.reason === 'unverified' || String(u.reason).startsWith('probe-failed'));
        if (unverified) {
          if (!count) this.enqueuePinnedProbe(pinnedId);
          result.reject = { status: 503, code: 'go-free-unverified', message: `Model ${pinnedId} is not yet probe-verified.` };
          return result;
        }
        result.reject = boundCount ? { status: 503, code: 'go-free-binding-unavailable' } : { status: 404, code: 'go-free-unknown', message: `Model ${pinnedId} is not available in the OpenCode Go free catalog.` };
        return result;
      }
      if (count) {
        // T-06：按每个 key 的真实 count_tokens === true 与工作区状态求交集，绝不借其他 key 的能力
        const countCapable = live.keyEntries.filter(e => e.caps?.count_tokens === true);
        if (!countCapable.length) {
          result.reject = { status: 501, code: 'count-tokens', message: `${pinnedId} count_tokens is not verified.` };
          return result;
        }
        const wsOk = countCapable.filter(e => this.peekWorkspaceLimit(activeMap.get(e.keyId), now, { count: true }).ok);
        if (!wsOk.length) {
          result.stop = true;
          result.reject = this._aggregateWsReject(countCapable.map(e => activeMap.get(e.keyId)), now, { count: true });
          return result;
        }
        const cool = coolingState(pinnedId, wsOk);
        if (!cool.okEntries.length) {
          const earliest = Math.min(...cool.cooled.map(c => c.coolUntil));
          const waitMs = Math.max(1, earliest - now);
          result.reject = { status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), message: `Model ${pinnedId} is cooling down.` };
          return result;
        }
        const best = cool.okEntries[0];
        const unit = copyUnit({ actualId: pinnedId, wireModel: best.wireId, caps: best.caps, eligibleKeyIds: cool.okEntries.map(e => e.keyId), compat: null }, 0);
        unit.countKeys = new Map(cool.okEntries.map(e => [e.keyId, { wireId: e.wireId, probe: this.probeCache.get(e.keyId + '|' + pinnedId) }]));
        result.units.push(unit);
        result.eligibleCount = 1;
        return result;
      }
      const wsOkEntries = live.keyEntries.filter(e => this.peekWorkspaceLimit(activeMap.get(e.keyId), now, { count: false }).ok);
      if (!wsOkEntries.length) {
        result.stop = true;
        result.reject = this._aggregateWsReject(live.keyEntries.map(e => activeMap.get(e.keyId)), now, { count: false });
        return result;
      }
      const compat = makeCompat(pinnedId);
      const compatible = this._compatibleEntries({ ...live, keyEntries: wsOkEntries }, pinnedId, compat);
      if (!compatible.length) {
        const probeCap = wsOkEntries[0].caps;
        const v = validateSwitch({
          to: { logicalModel: pinnedId, providerId: GO_PROVIDER, caps: probeCap },
          from: { logicalModel: compat.fromModel, providerId: GO_PROVIDER, caps: compat.fromCaps || probeCap },
          policy: compat.policy, forced: !!forced, midLoop: compat.midLoop, estimate: compat.estimate,
          maxTokens: compat.maxTokens, needs: compat.needs, toolChoice: compat.toolChoice, imageMimes: compat.imageMimes,
        });
        result.reject = {
          status: 400,
          code: 'go-free-incompatible',
          detail: v.code || '',
          message: v.reason ? `Model ${pinnedId} does not support this request (${v.code}: ${v.reason}).` : `Model ${pinnedId} does not support this request.`,
        };
        return result;
      }
      const cool = coolingState(pinnedId, compatible);
      if (!cool.okEntries.length) {
        const earliest = Math.min(...cool.cooled.map(c => c.coolUntil));
        const waitMs = Math.max(1, earliest - now);
        result.reject = { status: 429, code: 'go-free-cooling', retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)), message: `Model ${pinnedId} is cooling down.` };
        return result;
      }
      const best = cool.okEntries[0];
      result.units.push(copyUnit({
        actualId: pinnedId, wireModel: best.wireId, caps: best.caps, eligibleKeyIds: cool.okEntries.map(e => e.keyId), compat,
      }, 0));
      result.eligibleCount = 1;
      return result;
    }

    // pool 模式：go-free 直调或嵌套节点
    result.unverifiedExists = snap.unavailable.some(u => u.reason === 'unverified');
    if (midLoop && entry === 'direct' && (!binding || !binding.model || !binding.trusted)) {
      result.reject = { status: 400, code: 'history', message: 'Cannot switch mid-loop on go-free without a trusted previous model binding.' };
      return result;
    }
    let ordered = liveRanked;
    if (midLoop && binding?.model) {
      const idx = ordered.findIndex(m => m.id === binding.model);
      if (idx > 0) { const [bm] = ordered.splice(idx, 1); ordered.unshift(bm); }
    }
    let innerIndex = 0, incompatCount = 0;
    const wsBlockedKeys = [];
    for (const m of ordered) {
      if (attemptedFreeIds?.has(m.id)) { bumpSkip('attempted'); continue; }
      if (denySet.has(m.id) || this.collisionIds.has(m.id)) { bumpSkip('denied'); continue; }
      const compat = makeCompat(m.id);
      const present = m.keyEntries.filter(e => activeIds.has(e.keyId));
      if (!present.length) { bumpSkip('no-key'); continue; }
      const entries = present.filter(e => this.peekWorkspaceLimit(activeMap.get(e.keyId), now, { count: false }).ok);
      if (!entries.length) {
        for (const e of present) wsBlockedKeys.push(activeMap.get(e.keyId));
        bumpSkip('workspace-restricted');
        continue;
      }
      const compatible = history ? this._compatibleEntries({ ...m, keyEntries: entries }, m.id, compat) : entries;
      if (!compatible.length) {
        incompatCount++;
        // 记录最可能的拒绝原因
        const probeCap = entries[0].caps;
        const v = validateSwitch({
          to: { logicalModel: m.id, providerId: GO_PROVIDER, caps: probeCap },
          from: { logicalModel: compat.fromModel, providerId: GO_PROVIDER, caps: compat.fromCaps || probeCap },
          policy: compat.policy, forced: !!forced, midLoop: compat.midLoop, estimate: compat.estimate,
          maxTokens: compat.maxTokens, needs: compat.needs, toolChoice: compat.toolChoice, imageMimes: compat.imageMimes,
        });
        bumpSkip(v.code || 'incompatible');
        continue;
      }
      const cool = coolingState(m.id, compatible);
      if (!cool.okEntries.length) {
        for (const c of cool.cooled) result.cooling.push(c);
        bumpSkip('cooling');
        continue;
      }
      const best = cool.okEntries[0];
      result.units.push(copyUnit({
        actualId: m.id, wireModel: best.wireId, caps: best.caps, eligibleKeyIds: cool.okEntries.map(e => e.keyId), compat,
      }, innerIndex++));
    }
    result.eligibleCount = result.units.length;
    if (!result.units.length) {
      if (result.cooling.length) {
        const allRate = result.cooling.every(c => c.coolKind === 'rate-limit');
        const earliest = Math.min(...result.cooling.map(c => c.coolUntil));
        if (allRate) result.reject = { status: 429, code: 'go-free-rate-limited', retryAfterS: Math.max(1, Math.ceil((earliest - now) / 1000)), message: 'All eligible OpenCode Go free models are rate limited.' };
        else result.reject = { status: 503, code: 'go-free-exhausted', message: 'All eligible OpenCode Go free models are temporarily unavailable.' };
      } else if (incompatCount > 0) {
        const skipCodes = Object.keys(result.skipped).filter(k => !['attempted', 'denied', 'no-key', 'workspace-restricted', 'cooling'].includes(k));
        result.reject = {
          status: 400,
          code: 'go-free-incompatible',
          detail: skipCodes.join(','),
          message: skipCodes.length ? `No eligible OpenCode Go free model matches this request (${skipCodes.join(', ')}).` : 'No eligible OpenCode Go free model matches this request.',
        };
      } else if (wsBlockedKeys.length) {
        result.stop = true;
        result.reject = this._aggregateWsReject(wsBlockedKeys, now, { count: false });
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
    this._pruneWsLimits(now);
    let wsBlocked403 = 0, wsCooling429 = 0, wsMinLeftS = 0;
    const wsReasons = new Set();
    for (const e of this.wsLimits.values()) {
      if (e.kind === '403') { wsBlocked403++; wsReasons.add(e.reason || 'go-account-403'); }
      else if (e.kind === '429' && (now < e.untilMs || e.probing)) {
        wsCooling429++; wsReasons.add(e.reason || 'go-account-429');
        const left = e.untilMs > now ? Math.max(1, Math.ceil((e.untilMs - now) / 1000)) : 1;
        wsMinLeftS = wsMinLeftS ? Math.min(wsMinLeftS, left) : left;
      }
    }
    const chatEligible = cfg.enabled ? this._liveRanked(now, cfg, null, true) : [];
    const live = chatEligible.filter(m => !m.chatOnly);
    const state = cfg.enabled ? this._computeState(live, snap.byKeyModel, 0, snap.lastErrorCode, cfg, now) : 'off';
    const leader = live[0]?.id || null;
    const out = {
      enabled: !!cfg.enabled,
      allowTraining: !!cfg.allow_training,
      state,
      generation: snap.generation,
      lastRefreshAt: snap.fetchedAt ? new Date(snap.fetchedAt).toISOString() : null,
      expiresAt: snap.expiresAt ? new Date(snap.expiresAt).toISOString() : null,
      nextRefreshAt: this.nextRefreshAt ? new Date(this.nextRefreshAt).toISOString() : null,
      leader,
      eligibleCount: live.length,
      chatEligibleCount: chatEligible.length,
      pools: { 'go-free': live.map(m => m.id), 'go-free-chat': chatEligible.map(m => m.id) },
      proxyModels: [...(cfg.proxy_models || [])],
      refreshMinutes: cfg.refresh_minutes, probeOnChange: !!cfg.probe_on_change,
      discoveredCount: chatEligible.length + snap.unavailable.length,
      probeUsed: this.probeUsed,
      probeLimit: cfg.probe_daily_limit,
      lastErrorCode: snap.lastErrorCode || (this.stateCorrupt ? 'state-corrupt' : ''),
      refreshing: this.refreshBusy,
      subscriptionFallback: cfg.subscription_fallback || null,
      workspaceRestrictions: { count: wsBlocked403 + wsCooling429, blocked403: wsBlocked403, cooling429: wsCooling429, minLeftS: wsMinLeftS, reasons: [...wsReasons] },
      alert: this.pendingAlert,
    };
    if (detail) {
      const candidates = [
        ...[...live, ...chatEligible.filter(m => m.chatOnly)].slice(0, FREE_IDS_MAX).map((m, i) => {
          const keyObj = this._activeKeys().find(k => k.id === m.keyId);
          const h = this._getHealth(m.id, keyObj);
          return {
            rank: i + 1,
            id: m.id,
            available: true,
            chatOnly: !!m.chatOnly,
            score: m.score.display,
            scoreParts: { B: Number(m.score.B.toFixed(2)), F: Number(m.score.F.toFixed(2)), C: Number(m.score.C.toFixed(2)), H: Number(m.score.H.toFixed(2)) },
            tier: m.score.tier,
            tierSource: m.score.tierSource,
            context: m.caps?.context_window || 0,
            maxOutput: m.caps?.max_output_tokens || 0,
            vision: m.caps?.vision ?? 'unknown',
            reasoning: m.caps?.reasoning_supported === true,
            structuredOutput: m.caps?.structured_output === true,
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
        ...snap.unavailable.slice(0, Math.max(0, FREE_IDS_MAX - chatEligible.length)).map(u => ({
          rank: null,
          id: u.id,
          available: false,
          chatOnly: !!u.chatOnly,
          score: u.score ? u.score.display : '',
          scoreParts: u.score ? { B: Number(u.score.B.toFixed(2)), F: Number(u.score.F.toFixed(2)), C: Number(u.score.C.toFixed(2)), H: Number(u.score.H.toFixed(2)) } : null,
          tier: u.score ? u.score.tier : null,
          tierSource: u.score ? u.score.tierSource : '',
          context: u.caps?.context_window || 0,
          maxOutput: u.caps?.max_output_tokens || 0,
          vision: u.caps ? (u.caps.vision ?? 'unknown') : null,
          reasoning: u.caps ? (u.caps.reasoning_supported === true) : null,
          structuredOutput: u.caps ? (u.caps.structured_output === true) : null,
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
