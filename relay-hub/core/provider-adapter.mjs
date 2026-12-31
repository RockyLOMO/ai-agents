// core/provider-adapter.mjs — Anthropic Messages 协议这一层的通用实现（所有 provider 共用一份）：
//   ① 请求体开头的 model（快路径：只看前 256 字节；改 model 只换那一个值的字节）、惰性的整份解析；
//   ② 上游认证头（主站原样转发客户端凭证或换成池里的 key；专用上游只用自己的 token，不透传客户端的密钥和 Cookie）；
//   ③ 上游应答的分类 classifyError：一次失败是"并发限流 / key 自身问题 / key 无效 / 无渠道 / 额度耗尽 / 原样透传"，只产出结论、不改任何状态；
//   ④ usage 的读取与归一（流式 message_start / message_delta、非流式 JSON 末尾）、SSE 事件解码（只服务统计，原字节照常透传）；
//   ⑤ 日志和页面用的脱敏。
// 边界：不选模型、不选 key、不发 HTTP、不记熔断（那是 KeyPool 的事）。只有实测到的协议差异才在 ADAPTERS 里加一个小 hook。
import { StringDecoder } from 'node:string_decoder';

// ---- 请求体 ----
// 请求体开头的 model（Claude Code 的请求体第一个键就是它）。只看前 256 字节，不必解析几 MB 的 JSON；
// 括号里是值的原文（可能带转义），值的起点 = 匹配文本长度 - 值的长度 - 1（匹配文本 = 前缀 + 值 + 结尾的引号）。
export const MODEL_HEAD = /^\{\s*"model"\s*:\s*"((?:[^"\\]|\\.)*)"/;
// 请求体开头的 model → [归一后的名字, 原文]。原文 = 上游那边的写法（大小写、[1m] 这类后缀都原样）：中转的模型名区分大小写
export function bodyModel(body, canon) {
  const m = MODEL_HEAD.exec(body.subarray(0, 256).toString('utf8'));
  if (m && !m[1].includes('\\')) return [canon(m[1]), m[1]];
  try { const raw = String(JSON.parse(body.toString('utf8')).model ?? ''); return [canon(raw), raw]; } catch { return ['', '']; }
}
export function swapModel(body, model) {
  const m = MODEL_HEAD.exec(body.subarray(0, 256).toString('utf8'));
  if (m) {                                            // model 在开头：只把这一个值在字节上换掉。比 JSON.parse + stringify 快 20~30 倍
    const at = m[0].length - m[1].length - 1;         // （实测 AnZhi-PC：5 MB 从 38 ms 降到 1.6 ms），期间也不会占住事件循环、拖慢别人的流式响应
    return Buffer.concat([body.subarray(0, at), Buffer.from(model), body.subarray(at + m[1].length)]);
  }
  const o = JSON.parse(body.toString('utf8'));       // model 不在开头（少见）：退回解析整个请求体
  o.model = model;
  return Buffer.from(JSON.stringify(o));
}
// 会话强制思考级别（2026-12-22c）：整份解析后写 output_config.effort（保留 output_config 里别的键，比如 format）；
// thinking 不是 adaptive 时统一改成 { type: 'adaptive' }（disabled 在 kimi-k3.2-flash 上直接 400；enabled + budget_tokens 会跟 effort 抢控制）。
// 只在会话设了强制思考级别时才调用，调用方按 (wireModel, effort) 缓存结果。
export function applyEffort(body, effort) {
  const o = JSON.parse(body.toString('utf8'));
  o.output_config = { ...(o.output_config && typeof o.output_config === 'object' && !Array.isArray(o.output_config) ? o.output_config : {}), effort };
  if (!o.thinking || typeof o.thinking !== 'object' || Array.isArray(o.thinking) || o.thinking.type !== 'adaptive') o.thinking = { type: 'adaptive' };
  return Buffer.from(JSON.stringify(o));
}
// 只读完整请求体里的 output_config.effort（2026-12-22e，给「调用」tab / 会话统计展示用，不改请求体）：
// Buffer.lastIndexOf 原生定位 "output_config"（不 JSON.parse 几 MB 的请求体、不生成大字符串），只看键名后 512 字节；找不到或不是五档之一（low / medium / high / xhigh / max）返回空串。
export function bodyEffort(body) {
  if (!Buffer.isBuffer(body) || !body.length) return '';
  const at = body.lastIndexOf('"output_config"');
  if (at < 0) return '';
  const m = /"effort"\s*:\s*"(low|medium|high|xhigh|max)"/.exec(body.subarray(at, Math.min(body.length, at + 512)).toString('utf8'));
  return m ? m[1] : '';
}
// 整份解析（只在要跨模型 / 判断安全点 / model 不在开头时才调用；普通同模型请求不解析）
export function parseRequest(body) {
  try { const o = JSON.parse(body.toString('utf8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}
// 认证头。headers = 已经过滤掉 hop-by-hop 的客户端请求头（会被修改）；key = 池子里选出来的 key（null = 原样转发客户端的凭证，只有主站可以）
export function authHeaders(adapterId, isPrimary, headers, key) {
  if (!isPrimary) {
    delete headers['x-api-key']; delete headers.cookie; delete headers['proxy-authorization'];   // 专用上游的 Anthropic 接口使用 Bearer。禁止透传客户端密钥和 Cookie
    if (!key) throw Error('missing upstream credential');
    headers.authorization = 'Bearer ' + key;
  } else if (key) { headers.authorization = 'Bearer ' + key; headers['x-api-key'] = key; }
  return headers;
}

// ---- 脱敏 ----
const SK_RE = /sk-[A-Za-z0-9_-]{12,}/g, OC_RE = /\boc_[A-Za-z0-9_-]{8,}/g;   // 长得像 key 的串：中转的 sk-… 和 OpenCode 的 oc_…（日志、页面、状态文件里都不能出现）
// 做一个脱敏函数：先认池子里真实的 key 值（换成"序号(末 4 位)"的标签），再兜住长得像 key 的串（sk-… / oc_…）。
export function makeRedactor(secrets = []) {           // secrets = [{ key, label }]，池子重新加载后重做一次
  const known = secrets.filter(s => s && s.key && s.key.length >= 8).sort((a, b) => b.key.length - a.key.length);
  return text => {
    let s = String(text ?? '');
    for (const k of known) if (s.includes(k.key)) s = s.split(k.key).join(k.label);
    return s.replace(SK_RE, 'sk-***').replace(OC_RE, 'oc_***');
  };
}
const redactDefault = makeRedactor([]);
export const redact = (text, redactor = redactDefault) => redactor(text);

// ---- 错误分类 ----
// 中转自己的提示语跟着请求的语言走：同一件事 2026-12-11 既有中文「分组 huyi 下模型 minimax-m4 无可用渠道」也有英文
// 「No available channel for model … under group …」，所以中英文都要认。最后那个 no access to model = 令牌没开这个模型
// （2026-12-11 直连一个只开了几个模型的令牌时见到的，只有英文的）；只是这个 key × 这个模型的事。
export const RE = {
  // 2026-12-24i：403 并发限流同时认 concurrent / concurrency（如 kimi-k3.2-flash 的 "Concurrency limit triggered: ..."）及中文并发限流文案
  concurrent: /concurren(?:t|cy)|并发.{0,8}(?:限制|超限|上限|过多|已满)|并发数/iu,
  // 2026-12-22c：HTTP 429 里的"并发数限流"（如 kimi-k3.2-flash 的 "You've reached your concurrent request limit..."）。
  // 只认并发相关的词，不认 rate limit / 2056 / 1308（那些仍走 key-limit / model-quota）
  concLimit: /concurren(?:t|cy)\s+(?:[a-z]+\s+){0,2}limit|max[_\s-]?concurren(?:t|cy)|too\s+many\s+concurrent|并发.{0,8}(?:限制|超限|上限|过多|已满)|并发数/iu,
  keyOnly: /无可用渠道|无权访问|无权使用|no access to model|no available channel/,
  banned: /封禁|banned/,
  nomodel: /model_not_found|无可用渠道|no available channel/i,
  group: /分组\s*(\S+?)\s*下模型|under\s+group\s+(\S+)/i,
  quota: /额度|quota|请求数限制|rate.?limit|速率限制|频率/i,   // KEY_PATTERN 命中的报文里，哪些是"这个 key 的额度 / 频率限额"（令牌无效、被封、没权限、没渠道不算额度限制）
  code: /\[(\d{4})\]| \((\d{4})\)/,
  peakGlm: /1308|quota|限额|额度|rate.?limit/i,           // 时段分流到 GLM 的会话：GLM 上的额度类 429（2026-12-17b 起入口不再传 peakGlm —— "退回 Flash"特例已停用，额度类错误只看 fallback_error_pattern；这个开关留在 RE 里给分类测试用）
  streamReject: /json|请求体|request body|media type|length required|chunked/i,
  gzipReject: /json|请求体|request body|media type/i,
};
export function parseRetryAfterMs(headers = {}, body = '', now = Date.now()) {
  let ms = 0;
  const ra = headers?.['retry-after'];
  if (ra !== undefined && ra !== null && String(ra).trim() !== '') {
    const s = String(ra).trim();
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const delay = Number(s) * 1000;
      if (Number.isFinite(delay)) ms = Math.max(1000, Math.round(delay));
    } else {
      const t = Date.parse(s);
      if (Number.isFinite(t)) ms = Math.max(1000, t - now);
    }
  }
  const resetHdr = headers?.['x-ratelimit-reset'] || headers?.['anthropic-ratelimit-requests-reset'];
  if (resetHdr !== undefined && resetHdr !== null && String(resetHdr).trim() !== '') {
    const s = String(resetHdr).trim();
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const num = Number(s);
      const t = num > 1e12 ? num : num > 1e9 ? num * 1000 : now + num * 1000;
      ms = Math.max(ms, Math.round(t - now));
    } else {
      const t = Date.parse(s);
      if (Number.isFinite(t)) ms = Math.max(ms, t - now);
    }
  }
  if (body) {
    const text = typeof body === 'string' ? body : String(body);
    try {
      const j = JSON.parse(text);
      const raBody = j?.error?.retry_after ?? j?.retry_after;
      if (Number.isFinite(raBody) && raBody > 0) ms = Math.max(ms, Math.round(raBody * 1000));
      const rst = j?.error?.resets_at ?? j?.resets_at ?? j?.error?.reset_at ?? j?.reset_at;
      if (typeof rst === 'string') { const t = Date.parse(rst); if (Number.isFinite(t)) ms = Math.max(ms, t - now); }
      else if (Number.isFinite(rst) && rst > 1e9) ms = Math.max(ms, Math.round((rst > 1e12 ? rst : rst * 1000) - now));
    } catch { /* non-JSON body */ }
  }
  return ms > 0 ? Math.max(1000, ms) : 0;
}
const GO_ACCOUNT_RE = /\b(account|workspace|organization|org|global|tenant|team|subscription|monthly|weekly|rolling|balance|billing|spending|credit|quota)\b|账号|工作区|余额|月度|周度|套餐|配额/i;
const GO_MODEL_429_RE = /^(?:(?:per[- ]?)?model[-_ ](?:busy|overloaded|capacity|rate[-_ ]?limit(?:ed)?|throttl(?:ed|ing)|limit)(?: exceeded)?|rate limit exceeded for (?:this )?model|(?:the )?inference service is (?:temporarily )?overloaded(?:\.\s*please try again later)?|模型(?:级)?(?:繁忙|过载|限流))[.!。]?$/i;
const GO_MODEL_403_RE = /^(?:model (?:access denied|forbidden|restricted|disabled|(?:is )?(?:unavailable|not available)(?: in .+)?|permission denied)|no access to (?:this )?model|模型(?:无权访问|不可用|受限))[.!。]?$/i;
const GO_MODEL_404_RE = /^(?:model(?: [a-z0-9_.:/-]+)? (?:not found|(?:has been |is )?retired|does not exist)|模型(?:不存在|已退役))[.!。]?$/i;
const GO_CREDENTIAL_RE = /^(?:(?:invalid|expired|revoked) (?:api[- ]?)?(?:key|token|credential)s?|(?:api[- ]?)?(?:key|token|credential)s? (?:is |has been )?(?:invalid|expired|revoked))[.!]?$/i;
const GO_POLICY_RE = /\b(safety|polic(?:y|ies)|moderation|content[- ]?filter(?:ed)?)\b|合规|安全策略|内容审核/i;
const GO_WIDE_SCOPES = new Set(['workspace', 'account', 'organization', 'org', 'global', 'tenant', 'team', 'user', 'billing']);
const GO_MODEL_SCOPES = new Set(['model', 'per-model', 'per_model']);
const GO_EXACT_503_CODES = new Set(['model_busy', 'model_overloaded', 'model_capacity']);
const GO_EXACT_503_MSG_RE = /^(?:model busy|overloaded|model overloaded|model_busy|model_overloaded|model_capacity)\.?$/i;
const GO_DELIVERY_UNKNOWN_HINT_RE = /\b(timed?\s*out|timeout|after request|bad gateway|gateway|upstream closed|generated|partial)\b/i;
const GO_ENDPOINT_RE = /\b(endpoint|route|path|url)\b/i;

// 只认错误信封中的字符串字段。禁止把回显的请求、HTML、数组或对象拼成模型重试许可。
function goErrorFields(text, headers) {
  const codes = [], messages = [], scopes = [];
  const add = (list, value) => { if (typeof value === 'string' && value.trim()) list.push(value.trim().toLowerCase()); };
  const html = /text\/html/i.test(headers?.['content-type']) || /<\s*(?:!doctype|[a-z][\w-]*(?:\s|>))/i.test(text);
  if (html) return { codes, messages, scopes, invalid: true };
  try {
    const j = JSON.parse(text);
    for (const part of [j?.error, j]) {
      add(codes, part?.code);
      add(codes, part?.type);
      add(messages, part?.message);
      add(scopes, part?.scope);
    }
    add(messages, j?.error);
  } catch {
    if (/^\s*[{\["]/.test(text)) return { codes, messages, scopes, invalid: true };
    add(messages, text);
  }
  return { codes, messages, scopes, invalid: false };
}

export function classifyGoFailure({ status, headers = {}, body = '', now = Date.now(), consecFails = 0, truncated = false } = {}) {
  // 收头时可用 truncated=true 预判宽范围限制。截断 / 政策拒绝一律停链，仍保留可信头上的限制。
  const headerScopes = [headers?.['x-ratelimit-scope'], headers?.['x-error-scope']]
    .flatMap(s => String(s ?? '').toLowerCase().split(',')).map(s => s.trim()).filter(Boolean);
  const wideHeader = headerScopes.some(s => GO_WIDE_SCOPES.has(s));
  const modelHeader = headerScopes.some(s => GO_MODEL_SCOPES.has(s));
  const text = truncated ? '' : String(body ?? '');
  const raMs = status === 429 || status === 503 ? parseRetryAfterMs(headers, text, now) : 0;
  const waitMs = status === 429 ? raMs || 60000 : 0;
  const result = { kind: 'terminal-client', scope: 'request', wideScope: '', evidenceSource: 'status-default', retryModel: false, retryKey: false,
    stopChain: true, healthSample: false, revoke: false, coolMs: 0, retryAfterMs: 0, reason: `go-client-${status}` };
  if (wideHeader && (status === 429 || status === 403)) {
    result.wideScope = headerScopes.includes('global') ? 'global' : 'workspace';
    result.coolMs = result.retryAfterMs = waitMs;
  }
  if (truncated) return { ...result, kind: 'delivery-unknown', reason: 'delivery-unknown', evidenceSource: 'truncated' };

  const { codes, messages, scopes, invalid } = goErrorFields(text, headers);
  const signals = [...codes, ...messages].map(s => s.replaceAll('_', ' '));
  if (signals.some(s => GO_POLICY_RE.test(s))) return { ...result, evidenceSource: 'body-policy', reason: `go-policy-${status}` };
  const allScopes = [...headerScopes, ...scopes];
  const wide = allScopes.some(s => GO_WIDE_SCOPES.has(s)) || signals.some(s => GO_ACCOUNT_RE.test(s));
  const model = allScopes.some(s => GO_MODEL_SCOPES.has(s));
  const unknown = allScopes.some(s => !GO_WIDE_SCOPES.has(s) && !GO_MODEL_SCOPES.has(s) && !(status === 401 && (s === 'key' || s === 'credential')));
  const ambiguous = invalid || signals.some(s => GO_DELIVERY_UNKNOWN_HINT_RE.test(s) || GO_ENDPOINT_RE.test(s));
  const allowModel = !wide && !unknown && !ambiguous;
  const evidenceSource = wideHeader ? (modelHeader ? 'header-conflict' : 'header-wide') : wide ? 'body-account'
    : unknown ? 'scope-unknown' : modelHeader ? 'header-model' : 'body-model';
  const retry = { ...result, scope: 'model', evidenceSource, stopChain: false, retryModel: true };

  if (status === 401 && !wide && !unknown && !model && !ambiguous && signals.some(s => GO_CREDENTIAL_RE.test(s))) {
    return { ...result, kind: 'key-invalid', scope: 'key', evidenceSource: 'body-key', retryKey: true, stopChain: false, revoke: true, coolMs: KEY_INVALID_MS, reason: 'go-key-invalid' };
  }
  if (status === 404 && allowModel && signals.some(s => GO_MODEL_404_RE.test(s))) {
    return { ...retry, kind: 'model-retired', revoke: true, reason: 'go-model-404' };
  }
  if (status === 403) {
    const identity = signals.some(s => /\b(client|user[- ]?agent|invalid api key|authentication error)\b/i.test(s));
    if (allowModel && !identity && (model || signals.some(s => GO_MODEL_403_RE.test(s)))) {
      return { ...retry, kind: 'model-forbidden', revoke: true, reason: 'go-model-403' };
    }
    if (!wide && ambiguous) return result;
    return { ...result, kind: 'account-forbidden', scope: 'account', wideScope: allScopes.includes('global') ? 'global' : 'workspace',
      evidenceSource: wide || unknown ? evidenceSource : 'status-default', reason: 'go-account-403' };
  }
  if (status === 429) {
    const modelCode = codes.some(s => s === 'model_rate_limit' || GO_EXACT_503_CODES.has(s));
    if (allowModel && (model || modelCode || messages.some(s => GO_MODEL_429_RE.test(s)))) {
      return { ...retry, kind: 'model-rate-limit', healthSample: true, coolMs: waitMs, retryAfterMs: waitMs, reason: 'go-model-429' };
    }
    return { ...result, kind: 'account-rate-limit', scope: 'account', wideScope: allScopes.includes('global') ? 'global' : 'workspace',
      evidenceSource: wide || unknown ? evidenceSource : 'status-default', coolMs: waitMs, retryAfterMs: waitMs, reason: 'go-account-429' };
  }
  if (status === 503 && allowModel) {
    const exactCode = codes.some(s => GO_EXACT_503_CODES.has(s));
    if (exactCode || messages.some(s => GO_EXACT_503_MSG_RE.test(s))) {
      const expCoolMs = Math.min(300000, 15000 * (2 ** Math.max(0, consecFails)));
      return { ...retry, kind: 'model-transient', evidenceSource: exactCode ? 'body-model-code' : 'body-model-msg', healthSample: true,
        coolMs: Math.max(raMs, expCoolMs), retryAfterMs: raMs || expCoolMs, reason: 'go-model-503' };
    }
  }
  if (status >= 500) return { ...result, kind: 'delivery-unknown', reason: 'delivery-unknown', evidenceSource: wide || unknown ? evidenceSource : 'status-default' };
  return result;
}
export const KEY_INVALID_MS = 60 * 60e3, KEY_BANNED_MS = 30 * 60e3, KEY_NOMODEL_MS = 30 * 60e3;
// 一次上游应答 → 结论。o = { status, body（已读完的报错原文，字符串）, pooled（是不是池子出的 key）, primary（是不是主站）, fbOn（这个请求能不能兜底 / 换 key）,
//        peakGlm（时段分流到 GLM 的请求；2026-12-17b 起入口不再传）, patterns: { KEY, FB }（两份配置的正则）, now, cooldownMs, coolUntil(body, now) }
// 返回 AttemptResult：kind ∈ concurrent / key / key-invalid / no-channel / key-limit / model-quota / pass；
//   scope = 这次失败该记在谁头上（key / key-model）；until = 冷却到期；quotaRecord = 要不要记进"额度限制"（'key' / 'quota'）；reason = 最近记录里的说明
export function classifyError(o) {
  const { status, body = '', pooled = false, primary = true, fbOn = false, now = o.now ?? Date.now() } = o, KEY = o.patterns?.KEY, FB = o.patterns?.FB;
  const r = { kind: 'pass', status, scope: null, until: 0, keyOnly: false, quotaRecord: null, quotaEvidence: false, reason: '', code: '', rotate: false };
  if (status === 403 && RE.concurrent.test(body)) return { ...r, kind: 'concurrent', reason: '并发限流' };
  if (status === 403 && pooled && KEY.test(body)) {       // 这个 key 自身的问题（被封禁 / 额度用尽 / 分组下没有这个模型 / 令牌没开这个模型…）：熔断它，同一个请求换下一个 key 重发
    const keyOnly = RE.keyOnly.test(body), quota = RE.quota.test(body);   // keyOnly = 只是"这个 key × 这个模型"不行（别的模型还能用它），其余的是这个 key 对所有模型都先不用
    return { ...r, kind: 'key', keyOnly, scope: keyOnly ? 'key-model' : 'key', until: RE.banned.test(body) ? now + KEY_BANNED_MS : keyOnly ? now + KEY_NOMODEL_MS : Math.max(o.coolUntil(body, now), now + o.cooldownMs),
      quotaRecord: quota ? 'key' : null, quotaEvidence: !keyOnly && quota, reason: 'key 不可用（403）' };
  }
  if (status === 401 && pooled) return { ...r, kind: 'key-invalid', scope: 'key', until: now + KEY_INVALID_MS, reason: 'key 无效（401）' };   // 401 = key 无效 / 过期：这个 key 对所有模型都不用了
  if (status === 503 && fbOn) {                            // 中转对这个模型回 503：多半是"某个分组下模型没有可用渠道"，也可能是别的 503。不看报文是中文还是英文，503 一律按"这个模型这次没应答"处理
    const gm = RE.group.exec(body), nomodel = RE.nomodel.test(body);
    return { ...r, kind: 'no-channel', nomodel, group: gm ? (gm[1] || gm[2]) : '', until: now + (nomodel ? KEY_NOMODEL_MS : o.cooldownMs), reason: nomodel ? '模型无可用渠道（503）' : '上游 503' };
  }
  if (status === 429 && fbOn) {
    if (primary && RE.concLimit.test(body)) return { ...r, kind: 'concurrent', reason: '并发限流（429）' };   // 2026-12-22c：429 并发数限流 → 跟并发限流一样重试（入口对 429 先换 key 再退避，不熔断、不记额度、不换模型兜底）
    if (pooled && (KEY.test(body) || !primary)) return { ...r, kind: 'key-limit', scope: 'key', until: Math.max(o.coolUntil(body, now), now + o.cooldownMs), quotaRecord: !primary || RE.quota.test(body) ? 'key' : null, quotaEvidence: true, reason: 'key 自身限额（429）' };   // 中转侧对这个 key / 用户的频率或额度限制：换 key 就能解决，不算"模型的额度用尽"
    if (FB.test(body) || (o.peakGlm && RE.peakGlm.test(body))) {   // 额度类错误：熔断"这个 key × 这个模型"，同一个请求先换一个 key 试，不行再换模型（429 表示请求未被处理，重发没有副作用）
      const ec = RE.code.exec(body);
      return { ...r, kind: 'model-quota', scope: 'key-model', until: o.coolUntil(body, now), quotaRecord: 'quota', reason: '额度错误' + (ec ? ' ' + (ec[1] || ec[2]) : ''), code: ec ? (ec[1] || ec[2]) : '' };
    }
  }
  return r;                                                // 其余（真鉴权 403、非额度 429、400、别的 5xx…）原样交回客户端
}
// 上游 413（如中转入口网关 Istio/Envoy 默认 10 MiB 请求体上限，正文常是纯文本 "Payload Too Large"）→ 触发客户端自动压缩的错误应答。
// 2027-01-01 用本机 Claude Code 2.1.251 黑盒实测：
//   · HTTP 413 原样交回（不论 type/message）→ CC 显示 "Request too large (max 32MB)…" 直接结束，不自动压缩；
//   · type = 'request_too_large'（400 或带 request_too_large 前缀）→ 不触发压缩（只原体重试 1 次，同样大的请求体还会再撞 413）；
//   · 只有 HTTP 400 + type='invalid_request_error' + message 精确匹配 ^prompt is too long: \d+ tokens > \d+ maximum$ 才走 Reactive Compact：
//     CC 先调摘要压缩、再用压缩后的会话自动重发；若压完仍超限，CC 自身只再试这一轮就收口报错（不会死循环）。
// M 取本次目标模型的已知 context_window（未知回退 200000），N 取 M + 1（刚好超限即可触发压缩；N 虚高过大反而误导 CC 判断压缩收益）。
// 本代理的 /api/llm 回环（chat-upstream.mjs isContextLimit）也认 message 里的 "prompt is too long" → 归 CONTEXT_LIMIT 缩预算重试一次，行为同样受益。
export function promptTooLongFor413(caps = null) {
  const cw = caps && caps.context_window, limit = Number.isFinite(cw) && cw > 0 ? Math.floor(cw) : 200000;
  return { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${limit + 1} tokens > ${limit} maximum` } } };
}
// 从上游错误响应体里提取可读报错原文，限长并脱敏
export function quotaMsg(body, redactor = redactDefault) {
  let s = '';
  try { const o = JSON.parse(body); s = String((o && ((o.error && o.error.message) || o.message)) || ''); } catch { /* 非 JSON 用原文 */ }
  if (!s) s = String(body ?? '');
  return redactor(s.replace(/\s+/g, ' ').trim()).slice(0, 400) || '（上游未返回错误信息）';
}
export const logError = (body, redactor = redactDefault) => redactor(String(body).replace(/\s+/g, ' ').slice(0, 110));

// ---- usage ----
// 响应流里的 token 用量：流式的有两个带 usage 的事件（开头的 message_start、最后的 message_delta），非流式的在 JSON 末尾。
// 真实中转（2026-12-14 实测）：glm-5.4、MiniMax 的 message_start 里全是 0，真实数字在 message_delta 里；kimi-k3 的 message_start 里就有输入的数字。
// 所以每个字段取"这次响应里出现过的最大值"（usage 是累计量，只会不变或变大）。
// 每块只做一次 indexOf，没有 "usage" 的块什么都不做、不分配；usage 后面是个只含 ASCII 的小对象，按 latin1 取出来、数花括号找到结尾再 JSON.parse；
// 对象正好被切在两块里时（uPart）留到下一块拼上再解析。只取 4 个数，放在 tok = [input, create, read, output]。
function parseUsage(s, b) {                                // s[b] 是 "{"：返回 { end: 对象结尾的下标（不含）, u: 解析出来的对象 }；不完整返回 null，解析不了 u 是 null
  let depth = 0, q = false;
  for (let p = b; p < s.length; p++) {
    const ch = s.charCodeAt(p);
    if (q) { if (ch === 92) p++; else if (ch === 34) q = false; }
    else if (ch === 34) q = true;
    else if (ch === 123) depth++;
    else if (ch === 125 && --depth === 0) { let u = null; try { u = JSON.parse(s.slice(b, p + 1)); } catch { /* ignore */ } return { end: p + 1, u }; }
  }
  return null;
}
const USAGE_FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];
export class UsageTracker {
  constructor(now = () => Date.now()) { this.now = now; this.tok = null; this.uPart = ''; this.firstTokAt = 0; }
  keep(u) {
    if (!u || typeof u !== 'object') return;
    const t = this.tok || (this.tok = [0, 0, 0, 0]);
    for (let i = 0; i < 4; i++) { const v = u[USAGE_FIELDS[i]]; if (Number.isFinite(v) && v > t[i]) t[i] = v; }
  }
  push(c) {                                                // 一块响应（2xx 的 /v1/messages）；解析出任何问题都不影响转发
    try {
      if (!this.firstTokAt && c.indexOf('"content_block_delta"') >= 0) this.firstTokAt = this.now();   // 第一个内容块到达时刻：算输出生成速率的起点（扣掉上传与 prefill）
      if (this.uPart) { const s = this.uPart + c.toString('latin1', 0, 2048), r = parseUsage(s, 0); this.uPart = r ? '' : s; if (r) this.keep(r.u); }
      for (let i = c.indexOf('"usage"'); i >= 0; i = c.indexOf('"usage"', i + 7)) {
        const s = c.toString('latin1', i, Math.min(c.length, i + 4096)), b = s.indexOf('{', 7);
        if (b < 0) continue;
        const r = parseUsage(s, b);
        if (!r) { this.uPart = s.slice(b); break; }      // 被切在两块里：留到下一块
        this.keep(r.u); i += r.end;
      }
    } catch { /* ignore */ }
  }
}
// 归一成四项 { read, create, input, output }。口径：cache_read_input_tokens = 从缓存读的；cache_creation_input_tokens = 这一次写进缓存的（也算没走缓存的输入）；
// input_tokens = 没走缓存的部分（Anthropic 的定义；2026-12-14 实测 glm、kimi、MiniMax 都是这样，流式非流式一致）。
// 例外只有一种、而且要有依据：kimi-k3 流式、整段命中时报成 input_tokens = cache_read_input_tokens（其实是总数，没走缓存的是 0）——
// 能力注册表里 usage = 'input-includes-cache' 的才按 0 算，别的模型不拿"两个数恰好相等"去猜。
export function normalizeUsage(caps, t) {
  if (!t) return null;
  const cached = t[1] + t[2], heur = caps?.usage === 'input-includes-cache', uncached = heur && cached > 0 && t[0] === cached ? 0 : t[0];
  return { read: t[2], create: t[1], input: uncached, output: t[3] };
}

// ---- SSE 事件解码（只给统计用：区分"完整结束 / 上游 error / 断流"，取 stop_reason；转发的字节一个都不动）----
// 处理 event / data 多行、CRLF、跨 chunk、UTF-8 被切在多字节中间的情况。只对 message_delta / message_stop / error 三种事件解析 data。
export function sseDecoder(onEvent) {
  const dec = new StringDecoder('utf8');
  let buf = '', ev = '', data = [];
  const line = l => {
    if (l.endsWith('\r')) l = l.slice(0, -1);
    if (!l) { if (data.length || ev) onEvent(ev, data.join('\n')); ev = ''; data = []; return; }
    if (l.startsWith('event:')) ev = l.slice(6).trim();
    else if (l.startsWith('data:')) data.push(l.slice(5).replace(/^ /, ''));
  };
  const push = chunk => {
    buf += dec.write(chunk);
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
  };
  push.end = () => { const rest = buf + dec.end(); if (rest) line(rest.replace(/\n$/, '')); buf = ''; if (data.length || ev) { onEvent(ev, data.join('\n')); ev = ''; data = []; } };
  return push;
}
// 一次响应的结果（流式和非流式是同一份契约）：complete = 正常走到 message_stop（非流式 = 应答完整结束）；error = 上游在流里回了 error 事件；都没有 = 不完整 / 断流
export function streamOutcome(onUsage) {
  const o = { complete: false, error: '', stopReason: '', events: 0, usageSeen: false };
  o.event = (type, data) => {
    o.events++;
    if (type === 'message_stop') o.complete = true;
    else if (type === 'error') { try { const j = JSON.parse(data); o.error = String((j && j.error && j.error.message) || (j && j.message) || data).slice(0, 200); } catch { o.error = data.slice(0, 200); } }
    else if (type === 'message_delta') { try { const j = JSON.parse(data); if (j?.delta?.stop_reason) o.stopReason = String(j.delta.stop_reason); if (j?.usage) { o.usageSeen = true; onUsage?.(j.usage); } } catch { /* ignore */ } }
    else if (type === 'message_start') { try { const u = JSON.parse(data)?.message?.usage; if (u) { o.usageSeen = true; onUsage?.(u); } } catch { /* ignore */ } }
  };
  return o;
}

// ---- 适配器登记处 ----
// 本期所有 provider 都是 Anthropic Messages 格式，共用上面这一份。provider 配置里的 adapter_id 指到这里；只有效果上实测不同的地方才加 hook（比如错误报文格式、usage 格式）。
const ANTHROPIC = { id: 'anthropic', classifyError, authHeaders, normalizeUsage };
const ADAPTERS = { anthropic: ANTHROPIC };
export function getAdapter(id = 'anthropic') {
  const a = ADAPTERS[id];
  if (!a) throw Error('不认识的 adapter_id：' + id + '（现在只有 anthropic）');
  return a;
}
export const ADAPTER_IDS = Object.keys(ADAPTERS);
