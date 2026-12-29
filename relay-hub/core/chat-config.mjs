// chat-config.mjs — /api/llm/** 对话能力的配置默认值与校验（移植自 xiaofan-home-hub 的 LlmChatContextConfig / LlmContextSettings / LlmProviderConfig）。
// 边界：纯函数，不读写文件、不碰全局状态、不发网络请求；非法配置抛 Error（信息只含键名、取值范围和标识，不含密钥或聊天正文）。
import path from 'node:path';

export const SUMMARY_FORMAT_VERSION = 1;
export const INDEX_VERSION = 1;

// 与 Java LlmChatContextConfig 字段名、默认值一一对应（camelCase），方便把既有 llmChatContext JSON 原样搬过来。
export const CHAT_CONTEXT_DEFAULTS = Object.freeze({
  enabled: true,                    // V1 开关：false = 按条数/字数截断的旧窗口（仍受硬预算约束），不删除已存摘要
  inputTokenBudget: 16384,          // 单次输入的成本软上限（不是模型窗口）
  triggerPercent: 80,               // 估算输入达到预算的这个比例触发压缩
  targetPercent: 50,                // 压缩后的目标占用百分比
  summaryMaxTokens: 2048,           // 摘要估算 token 上限（有效值不超过输入预算 1/4）
  summaryMaxChars: 12000,           // 摘要字符上限（Unicode code point）
  keepRecentTurns: 4,               // 压缩时保留为原文的最近轮次
  outputReserveTokens: 8192,        // 给回答（含 thinking）预留的输出 token 上限
  safetyMarginTokens: 512,          // 距模型窗口顶部的安全余量
  unknownContextWindowTokens: 8192, // 模型没配 contextWindowTokens 时的保守估值
  compactTimeoutMillis: 30000,      // 单次压缩（含重试、分批）总时限
  compactRetries: 1,                // 压缩瞬时失败/格式不合规的重试次数（0–1）
  maxCompactBatches: 3,             // 每个请求的压缩批次总数上限
  compactMaxConcurrent: 2,          // 同时进行的压缩数上限（拿不到直接降级，不排队）
  compactProviderKey: '',           // 专用摘要模型 providerKey；空 = 用当前聊天模型
  recallEnabled: true,              // V2 召回开关（依赖 context.enabled）
  recallMaxTokens: 2048,            // 召回估算 token 上限，按剩余预算收缩
  recallMaxTurns: 4,                // 一次最多召回几个完整轮次
  recallMaxQueryTerms: 12,          // 最多提取多少个检索词
  recallCandidateLimit: 80,         // 每个检索词最多取多少个候选轮次
  recallTimeoutMillis: 250,         // 召回（查库 + 打分）总时限，超时跳过
  indexBatchTurns: 50,              // 单次增量补索引的轮次数
  indexMaxTermsPerTurn: 256,        // 每轮最多写多少个索引词
  indexMaxQueryChars: 1024,         // 只取当前消息前多少个 code point 做检索
  requestTimeoutMillis: 240000,     // 一个 Chat 请求的全链路时限
});

export const CHAT_DEFAULTS = Object.freeze({
  enabled: true,                    // /api/llm/** 服务开关
  systemPrompt: '',                 // 默认系统提示（模型自己配了 systemPrompt 的用模型的）
  maxInputChars: 4000,
  maxReplyChars: 4000,
  maxHistoryMessages: 20,           // 仅 context.enabled=false 时用
  maxHistoryChars: 12000,           // 仅 context.enabled=false 时用
  model: Object.freeze({
    name: 'relay',
    provider: 'relay',              // done.model = provider/model，与旧 hub 的 "relay/go-free-chat" 一致
    providerKey: '',
    model: 'go-free-chat',
    weight: 1,
    maxTokens: 4096,
    contextWindowTokens: 131072,    // 0 = 未知（按 unknownContextWindowTokens 保守估）
    timeoutMillis: 120000,          // 单次模型调用整体时限（受请求剩余时间约束）
    firstTokenTimeoutMillis: 30000, // 关思考时的首正文超时；开思考放宽到 timeoutMillis
    disableThinking: false,
    systemPrompt: '',
    compactAllowed: false,
  }),
});

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const trimStr = v => (typeof v === 'string' ? v.trim() : '');

function contextProblems(c) {
  const problems = [];
  const range = (k, v, min, max) => { if (!Number.isInteger(v) || v < min || v > max) problems.push(`${k}=${v} 不在 ${min}–${max} 内`); };
  range('inputTokenBudget', c.inputTokenBudget, 512, 262144);
  range('triggerPercent', c.triggerPercent, 55, 95);
  range('targetPercent', c.targetPercent, 20, 70);
  if (problems.length === 0 && c.targetPercent > c.triggerPercent - 10) {
    problems.push(`targetPercent=${c.targetPercent} 必须比 triggerPercent=${c.triggerPercent} 至少小 10`);
  }
  range('summaryMaxTokens', c.summaryMaxTokens, 128, 8192);
  if (Number.isInteger(c.summaryMaxTokens) && Number.isInteger(c.inputTokenBudget) && c.summaryMaxTokens >= 128 && c.summaryMaxTokens > Math.floor(c.inputTokenBudget / 4)) {
    problems.push(`summaryMaxTokens=${c.summaryMaxTokens} 不能超过 inputTokenBudget 的 1/4（${Math.floor(c.inputTokenBudget / 4)}）`);
  }
  range('summaryMaxChars', c.summaryMaxChars, 512, 48000);
  range('keepRecentTurns', c.keepRecentTurns, 1, 20);
  range('outputReserveTokens', c.outputReserveTokens, 256, 65536);
  range('safetyMarginTokens', c.safetyMarginTokens, 128, 8192);
  range('unknownContextWindowTokens', c.unknownContextWindowTokens, 2048, 32768);
  range('compactTimeoutMillis', c.compactTimeoutMillis, 1000, 60000);
  range('compactRetries', c.compactRetries, 0, 1);
  range('maxCompactBatches', c.maxCompactBatches, 1, 5);
  range('compactMaxConcurrent', c.compactMaxConcurrent, 1, 8);
  range('recallMaxTokens', c.recallMaxTokens, 0, 8192);
  range('recallMaxTurns', c.recallMaxTurns, 1, 8);
  range('recallMaxQueryTerms', c.recallMaxQueryTerms, 1, 24);
  range('recallCandidateLimit', c.recallCandidateLimit, 10, 200);
  range('recallTimeoutMillis', c.recallTimeoutMillis, 50, 2000);
  range('indexBatchTurns', c.indexBatchTurns, 10, 200);
  range('indexMaxTermsPerTurn', c.indexMaxTermsPerTurn, 32, 512);
  range('indexMaxQueryChars', c.indexMaxQueryChars, 128, 4000);
  range('requestTimeoutMillis', c.requestTimeoutMillis, 30000, 270000);
  if (c.enabled !== undefined && typeof c.enabled !== 'boolean') problems.push('enabled 要是 true 或 false');
  if (c.recallEnabled !== undefined && typeof c.recallEnabled !== 'boolean') problems.push('recallEnabled 要是 true 或 false');
  return problems;
}

export function validateChatContext(raw) {
  const src = raw === undefined || raw === null ? {} : raw;
  if (!isObj(src)) throw Error('chat.context 要是一个 JSON 对象');
  for (const k of Object.keys(src)) if (!Object.hasOwn(CHAT_CONTEXT_DEFAULTS, k)) throw Error('chat.context 里不认识这一项：' + k);
  const out = {};
  for (const [k, d] of Object.entries(CHAT_CONTEXT_DEFAULTS)) {
    if (src[k] === undefined || src[k] === null) { out[k] = d; continue; }
    if (typeof d === 'boolean') {
      if (typeof src[k] !== 'boolean') throw Error(`chat.context.${k}=${src[k]} 要是 true 或 false`);
      out[k] = src[k];
    } else if (typeof d === 'number') {
      out[k] = src[k]; // 原样交给 contextProblems 报出 Java 一致的范围错误（含非整数）
    } else {
      out[k] = typeof src[k] === 'string' ? src[k].trim() : src[k];
    }
  }
  const problems = contextProblems(out);
  if (problems.length) throw Error('chat.context 配置无效：' + problems.join('；'));
  return out;
}

function modelEntryFrom(raw, index) {
  const item = typeof raw === 'string' ? { model: raw } : raw;
  if (!isObj(item)) throw Error(`chat.models[${index}] 要是模型名字符串或配置对象`);
  const d = CHAT_DEFAULTS.model;
  const provider = item.provider !== undefined ? trimStr(item.provider) : d.provider;
  const name = item.name !== undefined ? trimStr(item.name) : (provider || d.name);
  const m = {
    name: name || d.name,
    provider: provider || d.provider,
    providerKey: item.providerKey !== undefined ? trimStr(item.providerKey) : d.providerKey,
    model: item.model !== undefined ? trimStr(item.model) : d.model,
    weight: item.weight !== undefined ? item.weight : d.weight,
    maxTokens: item.maxTokens !== undefined ? item.maxTokens : d.maxTokens,
    contextWindowTokens: item.contextWindowTokens !== undefined ? item.contextWindowTokens : d.contextWindowTokens,
    timeoutMillis: item.timeoutMillis !== undefined ? item.timeoutMillis : d.timeoutMillis,
    firstTokenTimeoutMillis: item.firstTokenTimeoutMillis !== undefined ? item.firstTokenTimeoutMillis : d.firstTokenTimeoutMillis,
    disableThinking: item.disableThinking !== undefined ? item.disableThinking : d.disableThinking,
    systemPrompt: item.systemPrompt !== undefined ? (typeof item.systemPrompt === 'string' ? item.systemPrompt : '') : d.systemPrompt,
    compactAllowed: item.compactAllowed !== undefined ? item.compactAllowed : d.compactAllowed,
  };
  const problems = [];
  if (!m.model || m.model.length > 200 || /[\s"\\\x00-\x1f\x7f]/.test(m.model)) problems.push(`chat.models[${index}].model 要是合法的模型名`);
  if (!m.name) problems.push(`chat.models[${index}].name 不能为空`);
  const win = m.contextWindowTokens;
  if (!Number.isInteger(win) || (win !== 0 && (win < 2048 || win > 2097152))) problems.push(`chat.models[${index}].contextWindowTokens=${win} 必须是 0 或 2048–2097152`);
  if (!Number.isInteger(m.maxTokens) || m.maxTokens < 1) problems.push(`chat.models[${index}].maxTokens=${m.maxTokens} 必须大于 0`);
  if (!Number.isInteger(m.weight) || m.weight < 0 || m.weight > 1000) problems.push(`chat.models[${index}].weight=${m.weight} 必须是 0–1000 的整数`);
  if (!Number.isInteger(m.timeoutMillis) || m.timeoutMillis < 1000 || m.timeoutMillis > 600000) problems.push(`chat.models[${index}].timeoutMillis=${m.timeoutMillis} 必须是 1000–600000 的整数`);
  if (!Number.isInteger(m.firstTokenTimeoutMillis) || m.firstTokenTimeoutMillis < 1000 || m.firstTokenTimeoutMillis > 600000) problems.push(`chat.models[${index}].firstTokenTimeoutMillis=${m.firstTokenTimeoutMillis} 必须是 1000–600000 的整数`);
  if (typeof m.disableThinking !== 'boolean') problems.push(`chat.models[${index}].disableThinking 要是 true 或 false`);
  if (typeof m.compactAllowed !== 'boolean') problems.push(`chat.models[${index}].compactAllowed 要是 true 或 false`);
  if (problems.length) throw Error(problems.join('；'));
  return m;
}

/** 校验并归一顶层 chat 配置。defaultDbFile = 未配 chat.db_file 时的落盘路径（必填字符串） */
export function validateChatConfig(raw, { defaultDbFile } = {}) {
  const src = raw === undefined || raw === null ? {} : raw;
  if (!isObj(src)) throw Error('chat 要是一个 JSON 对象');
  const enabled = src.enabled === undefined || src.enabled === null ? CHAT_DEFAULTS.enabled : src.enabled;
  if (typeof enabled !== 'boolean') throw Error('invalid chat.enabled（要是 true 或 false）');
  const context = validateChatContext(src.context);

  let modelsRaw = src.models;
  if (modelsRaw === undefined || modelsRaw === null) modelsRaw = [CHAT_DEFAULTS.model];
  if (!Array.isArray(modelsRaw) || modelsRaw.length > 32) throw Error('chat.models 要是 1–32 个模型组成的数组');
  const models = modelsRaw.map((m, i) => modelEntryFrom(m, i));

  const keys = new Set(), problems = [];
  for (let i = 0; i < models.length; i++) {
    const key = models[i].providerKey;
    if (key && keys.has(key)) problems.push(`chat.models[${i}].providerKey '${key}' 重复`);
    if (key) keys.add(key);
  }
  if (context.compactProviderKey && models.filter(m => m.providerKey === context.compactProviderKey).length !== 1) {
    problems.push(`chat.context.compactProviderKey '${context.compactProviderKey}' 必须且只能匹配一个模型的 providerKey`);
  }
  if (problems.length) throw Error('chat 配置无效：' + problems.join('；'));

  const int = (k, dflt, min, max) => {
    if (src[k] === undefined || src[k] === null) return dflt;
    const v = src[k];
    if (!Number.isInteger(v) || v < min || v > max) throw Error(`invalid chat.${k}（必须是 ${min}–${max} 的整数）`);
    return v;
  };
  if (src.system_prompt !== undefined && src.system_prompt !== null && typeof src.system_prompt !== 'string') throw Error('chat.system_prompt 要是字符串');
  const dbFile = typeof src.db_file === 'string' && src.db_file.trim() ? path.resolve(src.db_file.trim()) : defaultDbFile;
  if (!dbFile || typeof dbFile !== 'string') throw Error('chat.db_file 必须是一个文件路径（且能算出默认路径）');
  return {
    enabled,
    dbFile,
    systemPrompt: src.system_prompt ?? CHAT_DEFAULTS.systemPrompt,
    maxInputChars: int('max_input_chars', CHAT_DEFAULTS.maxInputChars, 1, 32000),
    maxReplyChars: int('max_reply_chars', CHAT_DEFAULTS.maxReplyChars, 1, 32000),
    maxHistoryMessages: int('max_history_messages', CHAT_DEFAULTS.maxHistoryMessages, 0, 200),
    maxHistoryChars: int('max_history_chars', CHAT_DEFAULTS.maxHistoryChars, 0, 200000),
    models,
    context,
  };
}

export const effectiveProviderKey = p => trimStr(p && p.providerKey);
export const modelDisplayName = p => trimStr(p && p.provider) || trimStr(p && p.name) || 'relay';
export const modelLabel = p => `${modelDisplayName(p)}/${p.model}`;
