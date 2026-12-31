// core/config-store.mjs — 配置的统一入口：默认值（只有这一份）、命令行覆盖、类型 / 范围校验、旧写法归一（key_pick = random → session-sticky）、
// 文件读取与热加载状态、原子写。启动、热加载、设置页保存三处都走同一个 validateConfig —— 合法的配置三处结果一致，非法的整份拒绝、内存里保留旧快照。
// 边界：不选路、不认识模型规则（规则由 model-router 编译）、不读 key 池文件（readPoolConfig 只负责"读出来并归一"）。
import fs from 'node:fs';
import path from 'node:path';

// 默认值。没写在配置文件里的项一律按这里算（设置页保存时"要写的正好是默认值"就不往文件里写）。
export const DEFAULTS = Object.freeze({
  recent_refresh_s: 10,                                          // 查询页面自动刷新间隔（秒）
  night_opencode_enabled: true, night_opencode_from: '23:00', night_opencode_to: '08:59', night_opencode_days: Object.freeze([1, 2, 3, 4, 5, 6, 0]),   // 夜间规则的开关、周几和时段（to 那一分钟算在内；归一后是 09:00 不含）
  upstream_weights: Object.freeze({}),                           // 上游权重：{ "<provider>": 0..1000 }（0 = 暂停整个上游，留空 = 1）
  upstream_schedules: Object.freeze({}),                         // 上游生效时间：{ "<provider>": { enabled, days, from, to } }
  extra_group_weights: Object.freeze({}),                        // 非 keys.json 上游的组权重：{ "<provider>:<group>": 0..1000 }
  extra_group_notes: Object.freeze({}),                          // 非 keys.json 上游的组备注：{ "<provider>:<group>": "最多20字" }
  group_schedules: Object.freeze({}),                            // 分组生效时间：{ "<provider>:<group>": { enabled, days, from, to } }
  key_weights: Object.freeze({}),                                // 单把 key 权重覆盖：{ "<provider>:<16位hex>": 0..1000 }
  key_schedules: Object.freeze({}),                              // 按 key（provider:keyId）限定的生效时间（周几 + HH:MM-HH:MM）；未生效等效权重 0
  schedule_switches: Object.freeze([]),                          // 通用按时段切模型规则（周几 + HH:MM-HH:MM + 源模型 + 目标模型 + 思考级别 + 切换策略）
  // 夜间宽限（0 ~ 600 秒）= 夜间规则 night-limit / night-switch 的 switch.forceAfterSeconds；夜间改用的模型。routing_rules 里显式改了那两条规则的 forceAfterSeconds 时以规则为准（见入口 compile）
  night_switch_grace_seconds: 300, night_model: 'deepseek-v4.1-flash',
  // claude_session_idle_minutes = 高峰规则 weekday-peak 的 switch.idleMinutes（既有 Flash 会话空闲满这么多分钟、而且到了安全点才迁到 GLM）；routing_rules 里显式改了同样以规则为准
  claude_session_routing: false, claude_session_force: true, claude_session_idle_minutes: 10,
  key_pick: 'session-sticky', key_hold_seconds: 300,             // 组内选 key 的策略；sticky 的保持时长
  concurrent_limit_mode: 'adaptive', adaptive_queue_timeout_s: 90, adaptive_concurrency_boost: 2,   // 2026-12-24a：New API 并发限流模式（adaptive=压榨公平动态并发 / smooth=稳态少错 23c / legacy=传统换 key 退避）；单次排队上限（秒）；压榨超发槽位（0–16）
  concurrent_overflow_fallback: false, concurrent_overflow_idle_minutes: 5,   // 2026-12-24e：动态并发触顶时新对话/空闲旧对话直接溢出走兜底（默认关，按需开启）；旧对话空闲阈值（分钟，默认 5）
  concurrent_overflow_force_fallback: true, concurrent_overflow_wait_s: 10,    // 超额强制切换兜底（默认开）：未强制会话等待满秒数且无更低优先级会话占槽时强制切兜底（含热会话与工具循环）
  session_max: 50, session_ttl_minutes: 4320, recent_page_count: 40, // 路由里的会话最多留多少个（2026-12-24c 起默认 50）、多久没活动算过期（默认 4320 分钟 = 3 天）；最近调用记录默认 40 条（与 session_max 无关）
  model_switch_policy: 'aggressive',                             // strict / compatible / aggressive
  max_request_bytes: 64 * 1024 * 1024, max_buffered_bytes: 512 * 1024 * 1024,   // 单个请求体上限；全局留住的 Buffer 预算（请求体、改写副本、gzip 副本都算）
  max_queued: 128, queue_timeout_ms: 120000, upload_idle_timeout_ms: 120000,   // 每个上游的排队上限、排队超时、上传无进展超时（只管上传阶段，不管 SSE）
  retry_budget_ms: 120000, max_attempts: 12, retry_jitter: 0,    // 代理内部重试：从第一次尝试算起的总时长、总次数、退避的随机抖动比例
  persist_interval_s: 300,                                       // 有变化时最多隔多少秒写一次状态文件
});
export const GO_FREE_ALIAS = 'go-free';
export const GO_CHAT_ALIAS = 'go-free-chat';
export const isFreeAlias = id => id === GO_FREE_ALIAS || id === GO_CHAT_ALIAS;
export const GO_SUBSCRIPTION_FALLBACKS = Object.freeze(['deepseek-v4.1-flash', 'glm-5.3-flash']);
export const GO_FREE_DEFAULTS = Object.freeze({
  enabled: false,
  allow_training: true,
  refresh_minutes: 60,
  probe_on_change: false,
  probe_top: 3,
  probe_daily_limit: 24,
  tiers: Object.freeze({}),
  deny: Object.freeze([]),
  proxy_models: Object.freeze([]),
  pinned_ids: Object.freeze(['beam-contributor']),
  subscription_fallback: null,
});
const GO_FREE_KEYS = new Set(Object.keys(GO_FREE_DEFAULTS));
const GO_FREE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SCHEDULE_DAYS_ORDER = Object.freeze([1, 2, 3, 4, 5, 6, 0]);
const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SCHEDULE_KEY_REF_RE = /^[a-z0-9_-]+:[0-9a-f]{16}$/i;
const SCHEDULE_PROVIDER_RE = /^[a-z0-9_-]+$/i;
const SCHEDULE_GROUP_REF_RE = /^[a-z0-9_-]+:[^/\0]+$/i;
const SCHEDULE_RULE_ID_RE = /^[\w-]{1,40}$/;
const SCHEDULE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
function validateDaysArray(raw, label) {
  if (raw === undefined || raw === null) return [...SCHEDULE_DAYS_ORDER];
  if (!Array.isArray(raw) || !raw.length) throw Error(`invalid ${label}（至少选一天，0–6，0 = 周日）`);
  const set = new Set();
  for (const x of raw) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 6) throw Error(`invalid ${label}（元素必须是 0–6 的整数，0 = 周日）`);
    set.add(x);
  }
  return SCHEDULE_DAYS_ORDER.filter(d => set.has(d));
}
function validateWeightMap(raw, keyRe, label, keyHint) {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw Error(`invalid ${label}（必须是一个 JSON 对象）`);
  const entries = Object.entries(raw);
  if (entries.length > 256) throw Error(`invalid ${label}（最多 256 项）`);
  const out = {};
  for (const [k, v] of entries) {
    if (!keyRe.test(k)) throw Error(`invalid ${label}.${k}（键格式必须是 ${keyHint}）`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1000) throw Error(`invalid ${label}.${k}（必须是 0–1000 的整数）`);
    out[k] = v;
  }
  return out;
}
function validateWindowsList(raw, label) {
  const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : null);
  if (!arr || !arr.length || arr.length > 16) throw Error(`invalid ${label}（必须包含 1–16 个时间段）`);
  return arr.map((w, i) => {
    if (!isObj(w)) throw Error(`invalid ${label}[${i}]（必须是对象）`);
    const days = validateDaysArray(w.days, `${label}[${i}].days`);
    const from = String(w.from ?? '').trim(), to = String(w.to ?? '').trim();
    if (!SCHEDULE_TIME_RE.test(from) || !SCHEDULE_TIME_RE.test(to)) throw Error(`invalid ${label}[${i}].from/to（必须写成 HH:MM）`);
    return { days, from, to };
  });
}
function validateScheduleMap(raw, keyRe, label, keyHint) {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw Error(`invalid ${label}（必须是一个 JSON 对象）`);
  const entries = Object.entries(raw);
  if (entries.length > 256) throw Error(`invalid ${label}（最多 256 项）`);
  const out = {};
  for (const [k, v] of entries) {
    if (!keyRe.test(k)) throw Error(`invalid ${label}.${k}（键格式必须是 ${keyHint}）`);
    if (!isObj(v)) throw Error(`invalid ${label}.${k}（必须是对象）`);
    const enabled = v.enabled === undefined ? true : v.enabled;
    if (typeof enabled !== 'boolean') throw Error(`invalid ${label}.${k}.enabled（必须是布尔值）`);
    const windows = v.windows !== undefined ? validateWindowsList(v.windows, `${label}.${k}.windows`) : validateWindowsList([{ days: v.days, from: v.from, to: v.to }], `${label}.${k}.windows`);
    out[k] = { enabled, windows };
  }
  return out;
}
export const validateUpstreamWeights = raw => validateWeightMap(raw, SCHEDULE_PROVIDER_RE, 'upstream_weights', 'provider');
export const validateUpstreamSchedules = raw => validateScheduleMap(raw, SCHEDULE_PROVIDER_RE, 'upstream_schedules', 'provider');
export const validateExtraGroupWeights = raw => validateWeightMap(raw, SCHEDULE_GROUP_REF_RE, 'extra_group_weights', 'provider:group');
export function validateExtraGroupNotes(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) throw Error('invalid extra_group_notes（必须是一个 JSON 对象）');
  const entries = Object.entries(raw);
  if (entries.length > 256) throw Error('invalid extra_group_notes（最多 256 项）');
  const out = {};
  for (const [k, v] of entries) {
    if (!SCHEDULE_GROUP_REF_RE.test(k)) throw Error(`invalid extra_group_notes.${k}（键格式必须是 provider:group）`);
    if (typeof v !== 'string') throw Error(`invalid extra_group_notes.${k}（必须是字符串）`);
    const cleaned = v.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (cleaned.length > 20) throw Error(`invalid extra_group_notes.${k}（最多 20 个字）`);
    if (cleaned) out[k] = cleaned;
  }
  return out;
}
export const validateGroupSchedules = raw => validateScheduleMap(raw, SCHEDULE_GROUP_REF_RE, 'group_schedules', 'provider:group');
export const validateKeyWeights = raw => validateWeightMap(raw, SCHEDULE_KEY_REF_RE, 'key_weights', 'provider:16位hex');
export const validateKeySchedules = raw => validateScheduleMap(raw, SCHEDULE_KEY_REF_RE, 'key_schedules', 'provider:16位hex');
export function validateScheduleSwitches(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Error('invalid schedule_switches（必须是数组）');
  if (raw.length > 64) throw Error('invalid schedule_switches（最多 64 条）');
  const out = [], seen = new Set();
  const normName = s => String(s).trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i], where = `schedule_switches[${i}]`;
    if (!isObj(it)) throw Error(`invalid ${where}（必须是对象）`);
    const id = it.id === undefined || it.id === null || String(it.id).trim() === '' ? `sw-${i + 1}` : String(it.id).trim();
    if (!SCHEDULE_RULE_ID_RE.test(id)) throw Error(`invalid ${where}.id（字母、数字、_、-，最长 40 个字符）`);
    if (seen.has(id)) throw Error(`invalid ${where}.id（重复 ID：${id}）`);
    seen.add(id);
    const enabled = it.enabled === undefined ? true : it.enabled;
    if (typeof enabled !== 'boolean') throw Error(`invalid ${where}.enabled（必须是布尔值）`);
    const fromProvider = it.from_provider === undefined || it.from_provider === null ? '' : String(it.from_provider).trim();
    if (fromProvider && !SCHEDULE_PROVIDER_RE.test(fromProvider)) throw Error(`invalid ${where}.from_provider（非法上游名）`);
    const toProvider = it.to_provider === undefined || it.to_provider === null ? '' : String(it.to_provider).trim();
    if (toProvider && !SCHEDULE_PROVIDER_RE.test(toProvider)) throw Error(`invalid ${where}.to_provider（非法上游名）`);
    const restrictSource = it.restrict_source === undefined || it.restrict_source === null ? false : it.restrict_source;
    if (typeof restrictSource !== 'boolean') throw Error(`invalid ${where}.restrict_source（必须是布尔值）`);
    const fromRaw = Array.isArray(it.from_models) ? it.from_models : (typeof it.from_models === 'string' ? it.from_models.split(/[,，\s]+/) : null);
    if (!fromRaw) throw Error(`invalid ${where}.from_models（必须是模型名数组或逗号分隔字符串）`);
    const fromModels = [], seenFm = new Set();
    for (const x of fromRaw) {
      const s = String(x ?? '').trim();
      if (!s) continue;
      if (s !== '*' && (s.length > 120 || /[\s"\\\x00-\x1f\x7f]/.test(s))) throw Error(`invalid ${where}.from_models（非法模型名：${s}）`);
      const k = normName(s);
      if (isFreeAlias(k)) throw Error(`invalid ${where}.from_models（不能包含保留别名 ${k}）`);
      if (!seenFm.has(k)) { seenFm.add(k); fromModels.push(s); }
    }
    if (!fromModels.length) throw Error(`invalid ${where}.from_models（至少填一个源模型或 *）`);
    const toModel = String(it.to_model ?? '').trim();
    if (!toModel || toModel.length > 120 || /[\s"\\\x00-\x1f\x7f]/.test(toModel)) throw Error(`invalid ${where}.to_model（必须是合法模型名）`);
    if (isFreeAlias(normName(toModel))) throw Error(`invalid ${where}.to_model（不能是保留别名 ${toModel}）`);
    const effortRaw = it.effort === undefined || it.effort === null ? '' : String(it.effort).trim().toLowerCase();
    if (effortRaw && !SCHEDULE_EFFORTS.includes(effortRaw)) throw Error(`invalid ${where}.effort（只能是空或 ${SCHEDULE_EFFORTS.join(' / ')}）`);
    const windows = it.windows !== undefined ? validateWindowsList(it.windows, `${where}.windows`) : validateWindowsList([{ days: it.days, from: it.from, to: it.to }], `${where}.windows`);
    const switchMode = it.switch_mode === undefined || it.switch_mode === null ? 'grace' : String(it.switch_mode).trim();
    if (!['safe', 'grace', 'immediate'].includes(switchMode)) throw Error(`invalid ${where}.switch_mode（只能是 safe / grace / immediate）`);
    const idleMin = it.idle_minutes === undefined || it.idle_minutes === null ? 0 : Number(it.idle_minutes);
    if (!Number.isInteger(idleMin) || idleMin < 0 || idleMin > 1440) throw Error(`invalid ${where}.idle_minutes（必须是 0–1440 的整数）`);
    const maxWait = it.max_wait_seconds === undefined || it.max_wait_seconds === null ? 300 : Number(it.max_wait_seconds);
    if (!Number.isInteger(maxWait) || maxWait < 0 || maxWait > 3600) throw Error(`invalid ${where}.max_wait_seconds（必须是 0–3600 的整数）`);
    out.push({ id, enabled, from_provider: fromProvider, from_models: fromModels, to_provider: toProvider, to_model: toModel, effort: effortRaw, restrict_source: restrictSource, windows, switch_mode: switchMode, idle_minutes: idleMin, max_wait_seconds: maxWait });
  }
  return out;
}
export function validateGoFreeConfig(raw) {
  const cloneDefault = () => ({
    enabled: false,
    allow_training: true,
    refresh_minutes: 60,
    probe_on_change: false,
    probe_top: 3,
    probe_daily_limit: 24,
    tiers: {},
    deny: [],
    proxy_models: [],
    pinned_ids: [...GO_FREE_DEFAULTS.pinned_ids],
    subscription_fallback: null,
  });
  if (raw === undefined || raw === null) return cloneDefault();
  if (!isObj(raw)) throw Error('invalid go_free（必须是一个 JSON 对象）');
  for (const k of Object.keys(raw)) if (!GO_FREE_KEYS.has(k)) throw Error('invalid go_free.' + k + '（不认识的字段）');
  const out = cloneDefault();
  const bool = (k, dflt) => { if (raw[k] === undefined || raw[k] === null) out[k] = dflt; else if (typeof raw[k] !== 'boolean') throw Error('invalid go_free.' + k + '（必须是布尔值）'); else out[k] = raw[k]; };
  const int = (k, dflt, min, max) => {
    if (raw[k] === undefined || raw[k] === null) { out[k] = dflt; return; }
    if (typeof raw[k] !== 'number' || !Number.isInteger(raw[k]) || raw[k] < min || raw[k] > max) throw Error(`invalid go_free.${k}（必须是 ${min}–${max} 的整数）`);
    out[k] = raw[k];
  };
  bool('enabled', false);
  bool('allow_training', true);
  bool('probe_on_change', false);
  int('refresh_minutes', 60, 15, 720);
  int('probe_top', 3, 1, 10);
  int('probe_daily_limit', 24, 0, 100);
  if (raw.tiers !== undefined && raw.tiers !== null) {
    if (!isObj(raw.tiers)) throw Error('invalid go_free.tiers（必须是对象）');
    const entries = Object.entries(raw.tiers);
    if (entries.length > 128) throw Error('invalid go_free.tiers（最多 128 项）');
    const seen = new Set();
    for (const [id, v] of entries) {
      if (!GO_FREE_ID_RE.test(id)) throw Error('invalid go_free.tiers.' + id + '（ID 格式非法）');
      const lc = id.toLowerCase();
      if (isFreeAlias(lc)) throw Error('invalid go_free.tiers.' + id + '（不能配置保留别名 go-free）');
      if (seen.has(lc)) throw Error('invalid go_free.tiers.' + id + '（归一后重名）');
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) throw Error('invalid go_free.tiers.' + id + '（必须是 0–100 的整数）');
      seen.add(lc); out.tiers[id] = v;
    }
  }
  const idArray = (k, dflt) => {
    if (raw[k] === undefined || raw[k] === null) { out[k] = [...dflt]; return; }
    if (!Array.isArray(raw[k])) throw Error('invalid go_free.' + k + '（必须是数组）');
    if (raw[k].length > 128) throw Error('invalid go_free.' + k + '（最多 128 项）');
    const seen = new Set(), arr = [];
    for (let i = 0; i < raw[k].length; i++) {
      const id = raw[k][i];
      if (typeof id !== 'string' || !GO_FREE_ID_RE.test(id)) throw Error(`invalid go_free.${k}[${i}]（必须是 1–120 字符合法 ID）`);
      const lc = id.toLowerCase();
      if (isFreeAlias(lc)) throw Error(`invalid go_free.${k}[${i}]（不能包含保留别名 go-free）`);
      if (seen.has(lc)) throw Error(`invalid go_free.${k}[${i}]（重复或大小写冲突 ID：${id}）`);
      seen.add(lc); arr.push(id);
    }
    out[k] = arr;
  };
  idArray('deny', []);
  idArray('proxy_models', []);
  idArray('pinned_ids', GO_FREE_DEFAULTS.pinned_ids);
  if (raw.subscription_fallback === undefined || raw.subscription_fallback === null) out.subscription_fallback = null;
  else if (typeof raw.subscription_fallback !== 'string' || !GO_SUBSCRIPTION_FALLBACKS.includes(raw.subscription_fallback)) {
    throw Error('invalid go_free.subscription_fallback（只能是 null 或 ' + GO_SUBSCRIPTION_FALLBACKS.join(' / ') + '）');
  } else out.subscription_fallback = raw.subscription_fallback;
  return out;
}
// 命令行里写 --xxx=false 是真的 false（其它项按字符串处理）
export const BOOL_KEYS = new Set(['upstream_stream', 'claude_session_force', 'claude_session_routing', 'night_opencode_enabled', 'concurrent_overflow_fallback', 'concurrent_overflow_force_fallback']);
const NUM_KEYS = new Set(['port', 'max_concurrent', 'fallback_cooldown_ms', 'night_switch_grace_seconds', 'session_max', 'session_ttl_minutes', 'max_request_bytes', 'max_buffered_bytes', 'max_queued', 'queue_timeout_ms', 'upload_idle_timeout_ms', 'retry_budget_ms', 'max_attempts', 'retry_jitter', 'recent_page_count', 'persist_interval_s', 'recent_refresh_s', 'key_hold_seconds', 'adaptive_queue_timeout_s', 'adaptive_concurrency_boost', 'concurrent_overflow_idle_minutes', 'concurrent_overflow_wait_s', 'claude_session_idle_minutes', 'final_retry_after_s', 'idle_timeout_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'fallback_probe_ms', 'upstream_gzip_level', 'upstream_gzip_min_bytes']);
// 能热加载的配置项（改完保存 2 秒内生效，不用重启）。2026-12-24e 起所有设置项（含 model_upstreams / model_providers / idle_timeout_ms / max_concurrent / upstream）都支持热加载；仅 port / host / log_file 仍是启动时读取。
export const HOT_KEYS = ['claude_session_idle_minutes', 'fallbacks', 'primary_models', 'fallback_error_pattern', 'fallback_cooldown_ms', 'retry_waits_ms', 'key_probes_per_level', 'key_probe_budget_ms', 'key_error_pattern', 'key_pool_file', 'fallback_probe_ms', 'recent_page_count', 'recent_page_user', 'recent_page_pass_sha256', 'upstream_gzip_level', 'upstream_gzip_min_bytes', 'upstream_stream', 'persist_file', 'persist_interval_s', 'key_pick', 'key_hold_seconds', 'concurrent_limit_mode', 'adaptive_queue_timeout_s', 'adaptive_concurrency_boost', 'concurrent_overflow_fallback', 'concurrent_overflow_idle_minutes', 'concurrent_overflow_force_fallback', 'concurrent_overflow_wait_s', 'claude_session_force', 'claude_session_routing', 'recent_refresh_s', 'night_opencode_enabled', 'night_opencode_from', 'night_opencode_to', 'night_opencode_days', 'upstream_weights', 'upstream_schedules', 'extra_group_weights', 'extra_group_notes', 'group_schedules', 'key_weights', 'key_schedules', 'schedule_switches',
  // 2026-12-17 起
  'model_switch_policy', 'night_switch_grace_seconds', 'night_model', 'night_providers', 'session_max', 'session_ttl_minutes', 'max_request_bytes', 'max_buffered_bytes', 'max_queued', 'queue_timeout_ms', 'upload_idle_timeout_ms', 'retry_budget_ms', 'max_attempts', 'retry_jitter', 'final_retry_after_s', 'routing_rules', 'model_capabilities', 'fallback_force', 'go_free',
  // 2026-12-24e 起：全部设置热加载
  'model_upstreams', 'model_providers', 'idle_timeout_ms', 'max_concurrent', 'upstream',
  // 2026-12-29a：/api/llm/** 对话能力（模型候选、上下文预算/压缩/召回参数、存储路径）
  'chat'];
const KNOWN = new Set([...Object.keys(DEFAULTS), ...BOOL_KEYS, ...NUM_KEYS, ...HOT_KEYS, 'host', 'upstream', 'log_file', 'model_upstreams', 'model_providers']);   // model_upstreams / model_providers 是启动时读取的结构性配置，由入口的 checkModelUpstreams 查
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
export const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// 命令行参数 → 覆盖项（不改 cfg）。格式 --key=value；key 里的 - 当 _；--retry-waits 是 --retry_waits_ms 的简写
export function parseCli(argv) {
  const cli = {};
  for (const a of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    if (!m) continue;
    const k = m[1].replace(/-/g, '_'), key = k === 'retry_waits' ? 'retry_waits_ms' : k, v = m[2];
    cli[key] = BOOL_KEYS.has(key) ? !(v === 'false' || v === '0' || v === 'off') : NUM_KEYS.has(key) ? Number(v)
      : key === 'retry_waits_ms' ? v.split(',').map(Number)
      : key === 'fallback_force' || key === 'night_providers' ? v.split(',').map(x => x.trim()).filter(Boolean)
      : key === 'fallbacks' ? Object.fromEntries(v.split(',').map(p => { const [k2, ...ts] = p.split(':'); return [k2, ts.length > 1 ? ts : ts[0]]; }))   // a:b,c:d1:d2（多级链）
      : key === 'chat' ? JSON.parse(v)
      : v;
  }
  return cli;
}

// 一整份配置能不能用（c = 配置文件的内容 + 命令行覆盖）。返回归一以后的配置（键名不变，值已是正确的类型；另带几个编译好的正则），
// 不合法就抛错（错误文字给页面和日志看）。只检查、不动任何全局状态。
export function validateConfig(c) {
  if (!isObj(c)) throw Error('配置文件里不是一个 JSON 对象');
  const n = {}, warnings = [];
  for (const k of Object.keys(c)) if (!KNOWN.has(k)) warnings.push('配置里有一项不认识，已忽略：' + k);
  const bool = (k, dflt, what) => { if (c[k] === undefined || c[k] === null) n[k] = dflt; else if (typeof c[k] !== 'boolean') throw Error('invalid ' + k + (what ? '（' + what + '）' : '')); else n[k] = c[k]; };
  const int = (k, dflt, min, max, what) => {
    if (c[k] === undefined || c[k] === null) { n[k] = dflt; return; }
    const v = Number(c[k]);
    if (!Number.isInteger(v) || v < min || v > max) throw Error('invalid ' + k + (what ? '（' + what + '）' : ''));
    n[k] = v;
  };
  const regex = (k, dflt) => {
    if (c[k] === undefined || c[k] === null || c[k] === '') { n[k] = dflt; return; }
    if (typeof c[k] !== 'string') throw Error('invalid ' + k + '（要是一个正则表达式字符串）');
    n[k] = c[k];
  };
  // ---- 会话分流 / 强制模型 ----
  int('claude_session_idle_minutes', DEFAULTS.claude_session_idle_minutes, 0, 1440, '要是 0 或者一个正数（分钟）');
  bool('claude_session_routing', DEFAULTS.claude_session_routing); bool('claude_session_force', DEFAULTS.claude_session_force);
  // ---- 组内选 key 的策略：session-sticky（默认）= 一个会话盯住第一次用到的那把 key；sticky = 一个组盯住一把 key 用满 key_hold_seconds 才换（会话不固定 key，2026-12-22a 起带会话的请求也一样）；
  //      random 已停用，按 session-sticky 处理并提示一次 ----
  const pick = c.key_pick === undefined || c.key_pick === null ? DEFAULTS.key_pick : String(c.key_pick).trim();
  if (pick === 'random') { warnings.push('key_pick = random 已停用（2026-12-17 起），按 session-sticky 处理；从配置里去掉这一项就不会再提示'); n.key_pick = 'session-sticky'; }
  else if (pick === 'session-sticky' || pick === 'sticky') n.key_pick = pick;
  else throw Error('invalid key_pick（只能是 session-sticky 或 sticky）');
  int('key_hold_seconds', DEFAULTS.key_hold_seconds, 1, 86400);
  const concMode = c.concurrent_limit_mode === undefined || c.concurrent_limit_mode === null ? DEFAULTS.concurrent_limit_mode : String(c.concurrent_limit_mode).trim();
  if (!['adaptive', 'smooth', 'legacy'].includes(concMode)) throw Error('invalid concurrent_limit_mode（只能是 adaptive、smooth 或 legacy）');
  n.concurrent_limit_mode = concMode;
  int('adaptive_queue_timeout_s', DEFAULTS.adaptive_queue_timeout_s, 1, 600, '要是 1 ~ 600 之间的整数（秒）');
  int('adaptive_concurrency_boost', DEFAULTS.adaptive_concurrency_boost, 0, 16, '要是 0 ~ 16 之间的整数');
  bool('concurrent_overflow_fallback', DEFAULTS.concurrent_overflow_fallback);
  int('concurrent_overflow_idle_minutes', DEFAULTS.concurrent_overflow_idle_minutes, 0, 1440, '要是 0 ~ 1440 之间的整数（分钟）');
  bool('concurrent_overflow_force_fallback', DEFAULTS.concurrent_overflow_force_fallback);
  int('concurrent_overflow_wait_s', DEFAULTS.concurrent_overflow_wait_s, 0, 600, '要是 0 ~ 600 之间的整数（秒）');
  int('max_concurrent', 3, 0, 100000, '要是 0 ~ 100000 之间的整数（0 = 不限制）');
  if (c.upstream === undefined || c.upstream === null) n.upstream = '';
  else {
    const upStr = typeof c.upstream === 'string' ? c.upstream.trim() : '';
    let u = null;
    try { u = upStr ? new URL(upStr) : null; } catch { u = null; }
    if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) throw Error('invalid upstream（要 http / https 的地址，不带账号、口令、查询参数）');
    n.upstream = upStr;
  }
  int('session_max', DEFAULTS.session_max, 1, 100000); int('session_ttl_minutes', DEFAULTS.session_ttl_minutes, 1, 43200);
  const policy = c.model_switch_policy === undefined || c.model_switch_policy === null ? DEFAULTS.model_switch_policy : String(c.model_switch_policy).trim();
  if (!['strict', 'compatible', 'aggressive'].includes(policy)) throw Error('invalid model_switch_policy（只能是 strict / compatible / aggressive）');
  n.model_switch_policy = policy;
  // ---- 夜间规则 ----
  const fromS = String(c.night_opencode_from ?? DEFAULTS.night_opencode_from).trim(), toS = String(c.night_opencode_to ?? DEFAULTS.night_opencode_to).trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(fromS) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(toS)) throw Error('invalid night_opencode_from / night_opencode_to（要写成 HH:MM）');
  n.night_opencode_from = fromS; n.night_opencode_to = toS;
  n.night_opencode_days = validateDaysArray(c.night_opencode_days, 'night_opencode_days');
  bool('night_opencode_enabled', DEFAULTS.night_opencode_enabled);
  n.upstream_weights = validateUpstreamWeights(c.upstream_weights);
  n.upstream_schedules = validateUpstreamSchedules(c.upstream_schedules);
  n.extra_group_weights = validateExtraGroupWeights(c.extra_group_weights);
  n.extra_group_notes = validateExtraGroupNotes(c.extra_group_notes);
  n.group_schedules = validateGroupSchedules(c.group_schedules);
  n.key_weights = validateKeyWeights(c.key_weights);
  n.key_schedules = validateKeySchedules(c.key_schedules);
  n.schedule_switches = validateScheduleSwitches(c.schedule_switches);
  int('night_switch_grace_seconds', DEFAULTS.night_switch_grace_seconds, 0, 600);
  const nightModel = String(c.night_model ?? DEFAULTS.night_model).trim();
  if (!nightModel || /[\s"\\\x00-\x1f\x7f]/.test(nightModel) || nightModel.length > 120) throw Error('invalid night_model（要是一个模型名）');
  if (isFreeAlias(nightModel.toLowerCase().replace(/\[[^\]]*\]$/, ''))) throw Error('invalid night_model（不能把 go-free 作为夜间模型）');
  n.night_model = nightModel;
  const providers = c.night_providers === undefined || c.night_providers === null ? ['opencode'] : c.night_providers;
  if (!Array.isArray(providers) || !providers.length || providers.some(p => typeof p !== 'string' || !/^[a-z0-9_-]+$/i.test(p))) throw Error('invalid night_providers（要是由 provider 名组成的非空数组，如 ["opencode"]）');
  n.night_providers = [...new Set(providers.map(p => p.trim()))];
  // ---- 资源保护 ----
  int('max_request_bytes', DEFAULTS.max_request_bytes, 1024, 1024 * 1024 * 1024);
  int('max_buffered_bytes', DEFAULTS.max_buffered_bytes, 1024 * 1024, 8 * 1024 * 1024 * 1024);
  if (n.max_buffered_bytes < n.max_request_bytes) throw Error('invalid max_buffered_bytes（不能小于 max_request_bytes）');
  int('max_queued', DEFAULTS.max_queued, 0, 100000); int('queue_timeout_ms', DEFAULTS.queue_timeout_ms, 1, 3600000); int('upload_idle_timeout_ms', DEFAULTS.upload_idle_timeout_ms, 1, 3600000);
  int('retry_budget_ms', DEFAULTS.retry_budget_ms, 0, 3600000); int('max_attempts', DEFAULTS.max_attempts, 1, 100);
  { const v = c.retry_jitter === undefined || c.retry_jitter === null ? DEFAULTS.retry_jitter : Number(c.retry_jitter); if (!Number.isFinite(v) || v < 0 || v > 0.5) throw Error('invalid retry_jitter（0 ~ 0.5）'); n.retry_jitter = v; }
  int('final_retry_after_s', 15, 1, 3600); int('idle_timeout_ms', 600000, 1000, 86400000);
  // ---- 重试与熔断的参数 ----
  const waits = c.retry_waits_ms;
  if (waits !== undefined && waits !== null && !(Array.isArray(waits) && waits.every(x => Number.isFinite(Number(x)) && Number(x) >= 0))) throw Error('invalid retry_waits_ms（要是由非负的毫秒数组成的数组；空数组 = 不在本地退避重试）');
  n.retry_waits_ms = waits === undefined || waits === null ? [3000, 6000, 12000, 24000, 30000] : waits.map(Number);
  int('key_probes_per_level', 6, 1, 100); int('key_probe_budget_ms', 8000, 0, 3600000); int('fallback_probe_ms', 30000, 1, 3600000); int('fallback_cooldown_ms', 300000, 1, 86400000);
  int('upstream_gzip_level', 6, 0, 9); int('upstream_gzip_min_bytes', 2048, 0, 1024 * 1024 * 1024);
  bool('upstream_stream', true);
  regex('fallback_error_pattern', '2056|Token Plan|使用上限|公平使用');
  regex('key_error_pattern', 'invalid token|无效的令牌|令牌已过期|令牌额度|用户额度|预付费额度|已被封禁|请求数限制|速率限制|rate.?limit|无权访问|无权使用|无可用渠道|token (?:has been |is )?expired|insufficient (?:token|user|pre-?paid) quota|(?:has been |is )banned|no permission|access denied|no available channel|model_not_found|no access to model');
  try { n.FB_PATTERN = new RegExp(n.fallback_error_pattern); } catch (e) { throw Error('invalid fallback_error_pattern（不是合法的正则表达式：' + e.message + '）'); }
  try { n.KEY_PATTERN = new RegExp(n.key_error_pattern, 'i'); } catch (e) { throw Error('invalid key_error_pattern（不是合法的正则表达式：' + e.message + '）'); }
  // ---- 兜底链：{ "模型": "下一个" | ["下一个", …] }，键归一成小写、值统一成数组。每个模型的那一项是有序、有限的"直接候选"：名字非空、不指向自己、归一后不重复。
  //      不顺着链往下拼别的模型的链，所以 glm-5.4 → kimi-k3 和 kimi-k3 → glm-5.4 可以同时写（双向兜底）；一次请求里每个模型最多走一遍（不会 A → B → A）由 ModelRouter / 入口保证
  //      （2026-12-17b 以前这里把双向写成当成"成环"拒掉）
  const fb = c.fallbacks;
  if (fb !== undefined && fb !== null && !isObj(fb)) throw Error('fallbacks 要是一个对象：{ "模型[@上游]": ["兜底模型[@上游][#思考]", …] }');
  const fbName = s => String(s).trim().toLowerCase().replace(/\[[^\]]*\]$/, '');   // 和 model-router 的 canon 是同一个写法（这里不 import 它：config-store 不认识模型规则）
  const parseRef = (s, where, allowEffort = false) => {
    let t = String(s).trim(), effort = '';
    const hash = t.lastIndexOf('#');
    if (hash >= 0) {
      if (!allowEffort) throw Error(`invalid ${where}（源模型不能带 #思考 后缀）`);
      effort = t.slice(hash + 1).trim().toLowerCase();
      t = t.slice(0, hash).trim();
      if (!SCHEDULE_EFFORTS.includes(effort)) throw Error(`invalid ${where}（#思考 只能是 ${SCHEDULE_EFFORTS.join(' / ')}）`);
    }
    const at = t.lastIndexOf('@');
    if (at >= 0) {
      const left = t.slice(0, at).trim(), right = t.slice(at + 1).trim();
      if (!left || !right || !SCHEDULE_PROVIDER_RE.test(right)) throw Error(`invalid ${where}（上游引用格式要写成 模型@上游，且上游名只能含字母/数字/_/-）`);
      return { raw: `${left}@${right}${effort ? '#' + effort : ''}`, model: fbName(left), provider: right, effort, key: `${fbName(left)}@${right}` };
    }
    if (!t) throw Error(`invalid ${where}（模型名不能为空）`);
    return { raw: `${t}${effort ? '#' + effort : ''}`, model: fbName(t), provider: '', effort, key: fbName(t) };
  };
  n.fallbacks = {};
  for (const [k, v] of Object.entries(fb || {})) {
    const chain = Array.isArray(v) ? v : [v];
    if (!chain.every(x => typeof x === 'string' && x.trim())) throw Error('invalid fallbacks.' + k + '（要是一个模型名，或者由模型名组成的数组）');
    const src = parseRef(k, 'fallbacks.' + k, false), seen = new Set(), outChain = [];
    if (chain.some(x => fbName(parseRef(x, 'fallbacks.' + k, true).model.replace(/^(opencode_go|opencode-go)\//i, '')) === GO_CHAT_ALIAS)) throw Error('invalid fallbacks.' + k + '（go-free-chat 只允许直接调用）');
    if (src.model === GO_CHAT_ALIAS) throw Error('invalid fallbacks.' + k + '（go-free-chat 只允许直接调用）');
    if (src.provider && isFreeAlias(src.model)) throw Error('invalid fallbacks.' + k + '（' + src.model + ' 不能带 @上游 后缀）');
    for (const x of chain) {
      const ref = parseRef(x, 'fallbacks.' + k, true);
      if ((ref.provider || ref.effort) && isFreeAlias(ref.model)) throw Error('invalid fallbacks.' + k + '（' + ref.model + ' 不能带 @上游 或 #思考 后缀）');
      if (/^(opencode_go|opencode-go)\//i.test(ref.raw) && fbName(ref.raw.replace(/^(opencode_go|opencode-go)\//i, '')) === GO_FREE_ALIAS) throw Error('invalid fallbacks.' + k + '（go-free 不能带 provider 前缀）');
      if (ref.key === src.key) throw Error('invalid fallbacks.' + k + '（兜底链不能指向自己）');
      if (seen.has(ref.key)) throw Error('invalid fallbacks.' + k + '（兜底模型 ' + ref.key + ' 重复了）');
      seen.add(ref.key);
      outChain.push(ref.raw);
    }
    n.fallbacks[src.key] = outChain;
  }
  n.fallback_force = c.fallback_force === undefined || c.fallback_force === null ? [] : (Array.isArray(c.fallback_force) ? c.fallback_force : [c.fallback_force]).map(x => String(x).trim().toLowerCase());
  if (n.fallback_force.some(x => !x || isFreeAlias(x))) throw Error('invalid fallback_force');
  n.go_free = validateGoFreeConfig(c.go_free);
  if (c.primary_models !== undefined && c.primary_models !== null) {
    if (!Array.isArray(c.primary_models)) throw Error('invalid primary_models（要是由模型名组成的数组）');
    const seenPm = new Set(), pm = [];
    for (let i = 0; i < c.primary_models.length; i++) {
      const raw = c.primary_models[i];
      if (typeof raw !== 'string') throw Error(`invalid primary_models[${i}]（要是模型名字符串）`);
      const s = raw.trim();
      if (!s || s.length > 120 || /[\s"\\\x00-\x1f\x7f]/.test(s)) throw Error(`invalid primary_models[${i}]（模型名不合法）`);
      const key = fbName(s);
      if (!seenPm.has(key)) { seenPm.add(key); pm.push(s); }
    }
    n.primary_models = pm;
  } else {
    n.primary_models = [];
  }
  // ---- 查询页面 / 落盘 ----
  int('recent_refresh_s', DEFAULTS.recent_refresh_s, 3, 300, '3 ~ 300 的整数');
  { const v = Number(c.recent_page_count ?? DEFAULTS.recent_page_count); if (!Number.isFinite(v) || v <= 0) throw Error('invalid recent_page_count'); n.recent_page_count = Math.min(Math.floor(v), 500); }
  n.recent_page_user = String(c.recent_page_user ?? '').trim(); n.recent_page_pass_sha256 = String(c.recent_page_pass_sha256 ?? '').trim().toLowerCase();
  if (n.recent_page_pass_sha256 && !/^[0-9a-f]{64}$/.test(n.recent_page_pass_sha256)) throw Error('invalid recent_page_pass_sha256（要是 sha256("用户名:口令") 的 64 位十六进制）');
  n.persist_file = typeof c.persist_file === 'string' && c.persist_file.trim() ? path.resolve(c.persist_file.trim()) : '';
  { const s = Math.floor(Number(c.persist_interval_s ?? DEFAULTS.persist_interval_s)); n.persist_interval_s = Number.isFinite(s) && s >= 2 ? Math.min(s, 3600) : DEFAULTS.persist_interval_s; }
  n.key_pool_file = c.key_pool_file === undefined || c.key_pool_file === null ? '' : String(c.key_pool_file);
  // ---- 结构性的几项（model_upstreams / model_providers / routing_rules / model_capabilities）在这里只查"像不像"，和 provider / 规则有关的语义在入口编译规则时查 ----
  if (c.model_upstreams !== undefined && c.model_upstreams !== null && !isObj(c.model_upstreams)) throw Error('model_upstreams 要是一个对象：{ "opencode": { … } }');
  n.model_upstreams = isObj(c.model_upstreams) ? c.model_upstreams : {};
  if (c.model_providers !== undefined && c.model_providers !== null && !isObj(c.model_providers)) throw Error('invalid model_providers（要是一个对象：{ "模型": ["provider", …] }）');
  n.model_providers = isObj(c.model_providers) ? c.model_providers : {};
  if (c.routing_rules !== undefined && c.routing_rules !== null && !Array.isArray(c.routing_rules)) throw Error('invalid routing_rules（要是一个数组）');
  n.routing_rules = c.routing_rules === undefined || c.routing_rules === null ? [] : c.routing_rules;   // 语义由入口 compileRules 查（这里只管传下去）
  if (c.model_capabilities !== undefined && c.model_capabilities !== null && !isObj(c.model_capabilities)) throw Error('invalid model_capabilities（要是一个对象：{ "模型@provider": { … } }）');
  n.model_capabilities = c.model_capabilities === undefined || c.model_capabilities === null ? {} : c.model_capabilities;
  n.warnings = warnings;
  return n;
}

// 读 key 池 / 令牌文件并归一成同一种结构。token_file（一行令牌）→ 只有一把 key 的池；key_pool_file → JSON 原样
export function readPoolConfig(spec) {
  const file = spec.key_pool_file || spec.token_file;
  if (!file) return {};
  const text = fs.readFileSync(file, 'utf8').trim();
  return spec.key_pool_file ? JSON.parse(text) : { group_weights: { a: 1 }, keys: [{ key: text, group: 'a', weight: 1 }] };
}

// 配置文件的热加载状态机。"文件存在但校验失败"要一直如实报告，不能因为修改时间没再变就说"已经生效"。
//   load()  启动：读 + 校验，不合法直接抛（起不来）
//   poll()  每 2 秒：修改时间变了才读；合法 → apply(归一后的配置) 换上新快照；不合法 → 内存里保留旧快照、记下原因，直到文件再变
export class ConfigStore {
  constructor({ file, cli = {}, log = () => {} }) {
    this.file = file; this.cli = cli; this.log = log; this.state = 'ok'; this.error = ''; this.mtime = 0; this.reloads = 0;
    try { this.mtime = fs.statSync(file).mtimeMs; } catch { /* 配置文件暂时读不到：保持旧配置 */ }
  }
  read() {                                                  // 文件内容 + 命令行覆盖（覆盖着的项热加载后照样生效）
    const c = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!isObj(c)) throw Error('配置文件里不是一个 JSON 对象');
    for (const k of HOT_KEYS) if (hasOwn(this.cli, k)) c[k] = this.cli[k];   // 命令行覆盖着的项：热加载以后照样生效，页面也改不了
    return c;
  }
  load() {                                                // 启动：读出配置（含命令行覆盖）。能不能用由调用方编译时判断，不合法直接抛（起不来）
    const c = this.read();
    this.state = 'ok'; this.error = '';
    return c;
  }
  poll(apply) {                                           // 每 2 秒：文件变了就把"读出来的配置（含命令行覆盖）"交给 apply 编译并换上；返回 true = 内存里的配置就是文件里最新的一份
    let m;
    try { m = fs.statSync(this.file).mtimeMs; } catch { return this.state !== 'invalid'; }
    if (m === this.mtime) return this.state !== 'invalid';
    this.mtime = m;
    try { apply(this.read()); this.state = 'ok'; this.error = ''; this.reloads++; }
    catch (e) { this.state = 'invalid'; this.error = e instanceof SyntaxError ? 'JSON 写坏了：' + e.message : e.message; this.log(`配置热加载失败，沿用旧配置：${this.error}`); return false; }
    return true;
  }
  status() { return { file: path.basename(this.file), state: this.state, error: this.error, reloads: this.reloads }; }
}

// 整份替换一个 JSON 文件（配置文件、key 池文件、状态文件）：先写同目录下的 .tmp，再改名（同一块盘，改名一步到位，任何时刻文件都是完整的一份）。
// 同一个文件的写串行排队，不同文件互不等待；别 programs 正占着文件就稍等再试，最多 3 秒。临时文件名以 .syncthing. 开头，同步盘不会把它同步出去。
const chains = new Map();                                    // 文件 → 上一次写的 Promise（同一个文件排队，不同文件互不等待）
export function writeFileAtomic(file, text) {
  const write = async () => {
    const tmp = path.join(path.dirname(file), '.syncthing.' + path.basename(file) + '.tmp');
    fs.writeFileSync(tmp, text);
    for (let i = 0; ; i++) {
      try { await fs.promises.rename(tmp, file); return; } catch (e) {
        if (i >= 30) { try { fs.promises.unlink(tmp); } catch { /* 留着的 .tmp 也无害 */ } throw Error(path.basename(file) + ' 正被别的程序占用，写不进去（原文件没有动）'); }
        await new Promise(r => setTimeout(r, 100));
      }
    }
  };
  const next = (chains.get(file) || Promise.resolve()).then(write, write);
  chains.set(file, next.catch(() => {}));
  return next;
}
