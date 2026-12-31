// chat-tokens.mjs — token 估算（估算值，不是精确 tokenizer）、用量校准与上下文预算。
// 移植自 LlmTokenEstimator / LlmUsageCalibration / LlmContextBudget。纯函数 / 纯内存，无外部依赖、无 IO。

export const PER_MESSAGE_TOKENS = 8;
export const PROTOCOL_TOKENS = 64;
export const SATURATED = 2 ** 40; // 1L << 40，JS Number 在 2^53 内精确整数运算

const ceil = (v, unit) => Math.ceil(v / unit);
const saturate = v => (v < 0 || v > SATURATED ? SATURATED : v);
export const applySafety = tokens => (tokens >= SATURATED ? SATURATED : saturate(Math.ceil((tokens * 6) / 5)));
const isAsciiAlnum = code => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** 一段文本的 token 估算：ASCII 字母数字每 3 个 1、连续空白每 4 个 1、其余 ASCII 每个 1、非 ASCII 按 UTF-8 字节数（2/3/4）；不含消息开销和安全系数 */
export function estimateText(text) {
  if (!text || typeof text !== 'string') return 0;
  let tokens = 0, index = 0;
  const len = text.length;
  while (index < len) {
    const c = text.charCodeAt(index);
    if (c < 0x80) {
      if (isAsciiAlnum(c)) {
        const start = index;
        while (index < len && isAsciiAlnum(text.charCodeAt(index))) index++;
        tokens += ceil(index - start, 3);
      } else if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) {
        const start = index;
        while (index < len) {
          const w = text.charCodeAt(index);
          if (w >= 0x80 || !(w === 0x20 || (w >= 0x09 && w <= 0x0d))) break;
          index++;
        }
        tokens += ceil(index - start, 4);
      } else {
        tokens++;
        index++;
      }
    } else {
      const cp = text.codePointAt(index);
      tokens += cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      index += cp > 0xffff ? 2 : 1; // 按 code point 步进，不拆 surrogate pair
    }
    if (tokens >= SATURATED) return SATURATED;
  }
  return tokens;
}

export function estimateMessages(messages) {
  let total = 0;
  if (messages) {
    for (const m of messages) {
      total = saturate(total + PER_MESSAGE_TOKENS + estimateText(m.content));
      if (total >= SATURATED) return SATURATED;
    }
  }
  return applySafety(total);
}

/** 单独计价的一段内容（摘要、召回数据等）：按一条消息计，含安全系数 */
export const estimatePart = text => applySafety(saturate(PER_MESSAGE_TOKENS + estimateText(text)));

/** 整个请求：协议固定开销 64 + 系统提示 + 全部消息，再乘 1.20 向上取整 */
export function estimateRequest(systemPrompt, messages) {
  let total = PROTOCOL_TOKENS + estimateText(systemPrompt);
  if (messages) {
    for (const m of messages) {
      total = saturate(total + PER_MESSAGE_TOKENS + estimateText(m.content));
      if (total >= SATURATED) return SATURATED;
    }
  }
  return applySafety(total);
}

export const WINDOW_TOO_SMALL = 'CONTEXT_WINDOW_TOO_SMALL';
export const INPUT_TOO_LARGE = 'CONTEXT_INPUT_TOO_LARGE';

const windowOf = (provider, conf) => (provider.contextWindowTokens > 0 ? provider.contextWindowTokens : conf.unknownContextWindowTokens);
const outputReserve = (window, margin, provider, conf) => {
  const quarter = Math.max(256, Math.floor((window - margin) / 4));
  return Math.max(1, Math.min(Math.min(provider.maxTokens, conf.outputReserveTokens), quarter));
};
const inputBudgetOf = (window, margin, reserve, conf) => Math.min(conf.inputTokenBudget, window - margin - reserve);

export function unavailabilityReason(provider, conf) {
  const window = windowOf(provider, conf), margin = Math.max(conf.safetyMarginTokens, 0);
  if (margin >= window - 512) return WINDOW_TOO_SMALL;
  if (inputBudgetOf(window, margin, outputReserve(window, margin, provider, conf), conf) < 256) return INPUT_TOO_LARGE;
  return null;
}

export function computeBudget(provider, conf) {
  const window = windowOf(provider, conf), margin = Math.max(conf.safetyMarginTokens, 0);
  const reserve = outputReserve(window, margin, provider, conf), budget = inputBudgetOf(window, margin, reserve, conf);
  return {
    windowTokens: window,
    marginTokens: margin,
    outputReserveTokens: reserve,
    inputBudgetTokens: budget,
    triggerTokens: Math.floor((budget * conf.triggerPercent) / 100),
    targetTokens: Math.floor((budget * conf.targetPercent) / 100),
    summaryMaxTokens: Math.min(conf.summaryMaxTokens, Math.floor(budget / 4)),
  };
}

/** 压缩请求自己的预算：只算摘要模型的 W/R/M，不套普通聊天的 inputTokenBudget 成本上限 */
export function budgetForCompaction(provider, conf, summaryCap) {
  const window = windowOf(provider, conf), margin = Math.max(conf.safetyMarginTokens, 0);
  const reserve = outputReserve(window, margin, provider, conf);
  const summaryOutput = Math.max(1, Math.min(summaryCap, reserve));
  const input = window - margin - summaryOutput;
  return { windowTokens: window, marginTokens: margin, outputReserveTokens: summaryOutput, inputBudgetTokens: input, triggerTokens: input, targetTokens: input, summaryMaxTokens: summaryOutput };
}

/** 上下文超限重试：输入预算整体乘以系数，阈值跟着缩，摘要上限按新预算 1/4 收 */
export function scaleBudget(b, factor) {
  const budget = Math.floor(b.inputBudgetTokens * factor), base = Math.max(b.inputBudgetTokens, 1);
  return {
    windowTokens: b.windowTokens,
    marginTokens: b.marginTokens,
    outputReserveTokens: b.outputReserveTokens,
    inputBudgetTokens: budget,
    triggerTokens: Math.floor((budget * b.triggerTokens) / base),
    targetTokens: Math.floor((budget * b.targetTokens) / base),
    summaryMaxTokens: Math.min(b.summaryMaxTokens, Math.floor(budget / 4)),
  };
}

/** 用上游真实 usage 校准估算：按 key 记最近 32 个样本（actual/estimated 千分比），取 max(1, P95) 封顶 4.0；只在内存里 */
export class UsageCalibration {
  constructor() {
    this.samples = new Map();
    this.warned = new Set();
    this.onWarn = null;
  }

  record(key, estimated, actual) {
    if (!key || estimated <= 0 || actual <= 0 || actual > SATURATED) return;
    const ratio = Math.floor((actual * 1000) / estimated);
    let ring = this.samples.get(key);
    if (!ring) { ring = new Array(33).fill(0); this.samples.set(key, ring); }
    const total = ring[32] + 1;
    ring[32] = total;
    ring[(total - 1) % 32] = ratio;
  }

  factorMilli(key) {
    const ring = key ? this.samples.get(key) : null;
    if (!ring) return 1000;
    const size = Math.min(32, ring[32]);
    if (size === 0) return 1000;
    const sorted = ring.slice(0, size).sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(size * 0.95) - 1];
    if (p95 > 4000) {
      if (!this.warned.has(key)) {
        this.warned.add(key);
        try { this.onWarn?.(key, p95); } catch { /* 日志失败不影响校准 */ }
      }
      return 4000;
    }
    return Math.max(1000, p95);
  }

  sampleCount(key) {
    const ring = this.samples.get(key);
    return ring ? Math.min(32, ring[32]) : 0;
  }
}
