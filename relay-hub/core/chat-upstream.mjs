// chat-upstream.mjs — 经 relay-hub 自身的 /v1/messages 发起 Anthropic 流式调用。
// 对话服务跑在 relay-hub 进程里，上游调用直接走本机回环 HTTP 到 relay-hub 自己的 /v1/messages：
// 免费池（go-free-chat）、key 池、选路、兜底链、并发整形、遥测全部复用代理自身的 handle，不另写一套 provider 路由。
// 移植了 xiaofan 的 AnthropicSseParser 与 LlmErrorClassifier 语义：只有 message_stop（或 [DONE]）才算正常结束，EOF 提前断流算 NETWORK；
// usage 在 message_start / message_delta 按字段取大合并；上下文超限只认明确的 type/code/文案。

import http from 'node:http';

export class LlmCallError extends Error {
  constructor(message, { kind = 'OTHER', status = 0, type = null, code = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LlmCallError';
    this.errorKind = kind;
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

const CONTEXT_PATTERNS = [
  'context_length_exceeded', 'context window limit', 'maximum context length',
  'context window exceeded', 'exceeds the context window', 'prompt is too long', 'input length and max_tokens exceed context limit',
];
const RATE_LIMIT_TYPES = ['rate_limit', 'insufficient_quota', 'overloaded', 'quota'];
const AUTH_TYPES = ['authentication', 'invalid_api_key', 'permission', 'unauthorized'];
const hasAny = (text, arr) => arr.some(p => text.includes(p));

export function isContextLimit(type, code, message) {
  const structured = `${type || ''} ${code || ''}`.toLowerCase();
  if (hasAny(structured, CONTEXT_PATTERNS)) return true;
  return typeof message === 'string' && hasAny(message.toLowerCase(), CONTEXT_PATTERNS);
}

export function classifyHttpError(statusCode, type, code, message) {
  if (isContextLimit(type, code, message)) return 'CONTEXT_LIMIT';
  if (statusCode != null) {
    if (statusCode === 429) return 'RATE_LIMIT';
    if (statusCode === 401 || statusCode === 403) return 'AUTH';
    if (statusCode === 408 || statusCode === 504 || statusCode === 524) return 'TIMEOUT';
  }
  const structured = `${type || ''} ${code || ''}`.toLowerCase();
  if (hasAny(structured, RATE_LIMIT_TYPES)) return 'RATE_LIMIT';
  if (hasAny(structured, AUTH_TYPES)) return 'AUTH';
  return 'OTHER';
}

const strField = (obj, key) => {
  if (!obj || typeof obj !== 'object') return null;
  const v = obj[key];
  if (v === undefined || v === null) return null;
  const s = typeof v === 'string' ? v : String(v);
  return s.trim() === '' ? null : s;
};

export function parseErrorBody(body) {
  if (!body || !String(body).trim()) return { message: null, type: null, code: null };
  try {
    const root = JSON.parse(body);
    const err = root && typeof root.error === 'object' && root.error !== null ? root.error : root;
    return { message: strField(err, 'message'), type: strField(err, 'type'), code: err && typeof err === 'object' ? (err.code == null ? null : String(err.code)) : null };
  } catch {
    const flat = String(body).replace(/\r/g, ' ').replace(/\n/g, ' ').trim();
    return { message: flat.slice(0, 300), type: null, code: null };
  }
}

function errorMessageFromPayload(payload) {
  try {
    const node = JSON.parse(payload);
    const msg = strField(node && node.error, 'message');
    return msg || strField(node, 'message') || payload;
  } catch {
    return payload;
  }
}

/** Anthropic Messages SSE 解析器（逐行喂入；message_stop 正常结束；EOF 未到 message_stop 抛断流错误） */
export class AnthropicSseParser {
  constructor({ onText, onThinking, onUsage, onFinishReason, onComplete, onError }) {
    this.h = { onText, onThinking, onUsage, onFinishReason, onComplete, onError };
    this.data = [];
    this.fullText = '';
    this.event = '';
    this.completed = false;
    this.failed = false;
    this.usageSent = false;
    this.finishSent = false;
    this.stopReason = null;
    this.inputTokens = -1;
    this.outputTokens = -1;
    this.cachedInputTokens = null;
    this.usage = null;
    this.finishReason = null;
  }

  acceptLine(line) {
    if (this.completed || this.failed) return;
    if (line == null || line === '') { this.dispatch(); return; }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) { this.event = line.slice(6).trim(); return; }
    if (line.startsWith('data:')) this.data.push(line.slice(5).trim());
  }

  completeIfNeeded() {
    if (this.completed || this.failed) return;
    if (this.data.length) {
      this.dispatch();
      if (this.completed || this.failed) return;
    }
    this.fail(new LlmCallError('llm stream closed before message_stop', { kind: 'NETWORK' }));
  }

  dispatch() {
    const currentEvent = this.event || '', payload = this.data.join('\n');
    this.event = ''; this.data = [];
    if (!payload.trim() && !currentEvent) return;
    if (currentEvent === 'ping') return;
    if (payload === '[DONE]') { this.complete(); return; }
    if (currentEvent === 'error') {
      let node = null;
      try { node = payload.trim() ? JSON.parse(payload) : null; } catch { /* 按无结构处理 */ }
      const err = node && typeof node.error === 'object' && node.error !== null ? node.error : null;
      const type = strField(err, 'type') || strField(node, 'type'), code = err ? (err.code == null ? null : String(err.code)) : null;
      const message = errorMessageFromPayload(payload);
      this.fail(new LlmCallError(message, { kind: classifyHttpError(null, type, code, message), type, code }));
      return;
    }
    let node = null;
    if (payload.trim()) {
      try { node = JSON.parse(payload); } catch (e) {
        this.fail(new LlmCallError('llm sse parse error: malformed', { kind: 'OTHER', cause: e }));
        return;
      }
    }
    // 回调放在 JSON 解析的 try 之外：调用方 onText 主动抛错（如摘要超长截停）时原样向上抛，不被当成 SSE 解析错误包装
    const type = (currentEvent && currentEvent.trim()) ? currentEvent : strField(node, 'type');
    if (type === 'content_block_delta') {
      const d = node && node.delta;
      const dt = strField(d, 'type');
      if (dt === 'text_delta') {
        const t = strField(d, 'text');
        if (t) { this.fullText += t; this.h.onText?.(t); }
      } else if (dt === 'thinking_delta') {
        const th = d && d.thinking != null ? String(d.thinking) : '';
        if (th) this.h.onThinking?.(th);
      }
      return;
    }
    if (type === 'message_start' && node) { this.mergeUsage(node.message && node.message.usage); return; }
    if (type === 'message_delta' && node) {
      const reason = node.delta && node.delta.stop_reason;
      if (reason != null) this.stopReason = reason;
      this.mergeUsage(node.usage);
      return;
    }
    if (type === 'message_stop') this.complete();
  }

  mergeUsage(usage) {
    if (!usage || typeof usage !== 'object') return;
    if (usage.input_tokens !== undefined && usage.input_tokens !== null) this.inputTokens = Math.max(this.inputTokens, Number(usage.input_tokens) || 0);
    if (usage.output_tokens !== undefined && usage.output_tokens !== null) this.outputTokens = Math.max(this.outputTokens, Number(usage.output_tokens) || 0);
    if (usage.cache_read_input_tokens !== undefined && usage.cache_read_input_tokens !== null) {
      this.cachedInputTokens = Math.max(this.cachedInputTokens == null ? 0 : this.cachedInputTokens, Number(usage.cache_read_input_tokens) || 0);
    }
  }

  complete() {
    if (this.completed || this.failed) return;
    this.completed = true;
    this.emitUsage();
    this.emitFinish();
    this.h.onComplete?.(this.fullText);
  }

  fail(err) {
    if (this.completed || this.failed) return;
    this.failed = true;
    this.h.onError?.(err);
  }

  emitUsage() {
    if (!this.usageSent && (this.inputTokens >= 0 || this.outputTokens >= 0)) {
      this.usageSent = true;
      this.usage = { inputTokens: Math.max(this.inputTokens, 0), outputTokens: Math.max(this.outputTokens, 0), cachedInputTokens: this.cachedInputTokens };
      this.h.onUsage?.(this.usage);
    }
  }

  emitFinish() {
    if (!this.finishSent) {
      this.finishSent = true;
      const r = this.stopReason == null || this.stopReason === 'end_turn' || this.stopReason === 'stop_sequence'
        ? 'STOP' : this.stopReason === 'max_tokens' ? 'LENGTH' : 'UNKNOWN';
      this.finishReason = r;
      this.h.onFinishReason?.(r);
    }
  }
}

export function totalInputTokens(usage) {
  if (!usage) return 0;
  return usage.cachedInputTokens == null ? usage.inputTokens : usage.inputTokens + Math.max(0, usage.cachedInputTokens);
}

/** 请求体与 xiaofan AnthropicCompatibleLlmClient.requestBody 完全一致：model / max_tokens / stream / thinking(disabled) / system / messages */
export function buildAnthropicRequestBody({ model, systemPrompt, history = [], userText, maxTokens, disableThinking }) {
  const root = {
    model: String(model || '').trim(),
    max_tokens: Math.max(1, Math.floor(maxTokens || 1)),
    stream: true,
  };
  if (disableThinking) root.thinking = { type: 'disabled' };
  if (systemPrompt && String(systemPrompt).trim()) root.system = String(systemPrompt).trim();
  root.messages = history.map(m => ({ role: m.role, content: m.content == null ? '' : m.content }));
  root.messages.push({ role: 'user', content: userText == null ? '' : userText });
  return JSON.stringify(root);
}

/**
 * 创建经本机 relay-hub /v1/messages 调用上游的 callModel。
 * getApiKey() 每次调用时从 key 池取一个当前凭证（池子热加载换 key 后自动跟着换），不写死、不记日志。
 * 返回的 callModel(opts) → Promise<{ text, finishReason, usage }>；opts.signal abort 或超时或解析失败时 reject LlmCallError。
 */
export function createModelCaller({ port, host = '127.0.0.1', getApiKey, agent = null, path = '/v1/messages' }) {
  return function callModel(opts) {
    const {
      model: rawModel, systemPrompt, history = [], userText, maxTokens, disableThinking,
      timeoutMs = 120000, firstTokenTimeoutMs = 30000, signal = null, onText, onThinking,
    } = opts;
    const model = rawModel || opts.provider?.model;
    return new Promise((resolve, reject) => {
      let apiKey = '';
      try { apiKey = typeof getApiKey === 'function' ? getApiKey() : ''; } catch { apiKey = ''; }
      if (!apiKey) {
        reject(new LlmCallError('relay-hub 没有可用于内部模型调用的凭证（key 池为空）', { kind: 'AUTH' }));
        return;
      }
      if (!model || !String(model).trim()) {
        reject(new LlmCallError('empty llm model', { kind: 'OTHER' }));
        return;
      }
      const body = buildAnthropicRequestBody({ model, systemPrompt, history, userText, maxTokens, disableThinking });
      let settled = false, cancelled = false, req = null, res = null, firstText = false;
      let firstTimer = null, overallTimer = null;
      const textParts = [];
      let usage = null, finishReason = null;

      const cleanup = () => {
        if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
        if (overallTimer) { clearTimeout(overallTimer); overallTimer = null; }
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const abortIo = () => {
        try { req?.destroy(); } catch { /* ignore */ }
        try { res?.destroy(); } catch { /* ignore */ }
      };
      const cancelSilently = () => {
        if (settled) return;
        settled = true;
        cancelled = true;
        cleanup();
        abortIo();
        reject(new LlmCallError('llm call cancelled', { kind: 'CANCELLED' }));
      };
      function onAbort() { cancelSilently(); }

      const fail = err => {
        if (settled) return;
        settled = true;
        cleanup();
        abortIo();
        reject(err instanceof LlmCallError ? err : new LlmCallError(err?.message || 'llm call failed', { kind: err?.errorKind || 'OTHER', cause: err }));
      };

      if (signal && signal.aborted) { cancelSilently(); return; }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const parser = new AnthropicSseParser({
        onText: t => {
          firstText = true;
          if (settled) return;
          if (onText) onText(t); // 调用方在这里抛错（如摘要超长）→ 直接中断上游并 reject 该错误
          textParts.push(t);
        },
        onThinking: t => { if (!settled && onThinking) onThinking(t); },
        onUsage: u => { usage = u; },
        onFinishReason: r => { finishReason = r; },
        onComplete: fullText => {
          if (settled) return;
          settled = true;
          cleanup();
          try { res?.resume(); } catch { /* ignore */ }
          resolve({ text: fullText || textParts.join(''), finishReason, usage });
        },
        onError: err => fail(err),
      });

      const effectiveTimeoutMs = Math.max(1000, Math.floor(timeoutMs));
      overallTimer = setTimeout(() => {
        fail(new LlmCallError('llm timeout', { kind: 'TIMEOUT' }));
      }, effectiveTimeoutMs);
      if (firstTokenTimeoutMs > 0) {
        firstTimer = setTimeout(() => {
          if (!firstText && !settled) fail(new LlmCallError('llm first token timeout', { kind: 'TIMEOUT' }));
        }, Math.min(effectiveTimeoutMs, Math.max(1, Math.floor(firstTokenTimeoutMs))));
      }

      let reqError = null;
      try {
        req = http.request({
          host, port, method: 'POST', path, agent: agent || undefined,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            accept: 'text/event-stream',
            'x-api-key': apiKey,
            'content-length': Buffer.byteLength(body),
          },
        }, r => {
          res = r;
          if (settled || cancelled) { r.resume(); return; }
          if (r.statusCode < 200 || r.statusCode >= 300) {
            const chunks = [];
            let size = 0;
            r.setEncoding('utf8');
            r.on('data', c => { if (size < 1024 * 1024) { chunks.push(c); size += c.length; } });
            r.on('end', () => {
              if (settled) return;
              const parsed = parseErrorBody(chunks.join(''));
              const msg = parsed.message || ('HTTP ' + r.statusCode);
              fail(new LlmCallError(msg, { kind: classifyHttpError(r.statusCode, parsed.type, parsed.code, msg), status: r.statusCode, type: parsed.type, code: parsed.code }));
            });
            r.on('error', e => { if (!settled) fail(new LlmCallError(e.message || 'http error body read failed', { kind: 'NETWORK', cause: e })); });
            return;
          }
          r.setEncoding('utf8');
          let buf = '';
          const pumpLines = final => {
            let idx;
            while (!settled && (idx = buf.indexOf('\n')) >= 0) {
              let line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              if (line.endsWith('\r')) line = line.slice(0, -1);
              try { parser.acceptLine(line); } catch (e) { fail(e); return; }
            }
            if (settled) return;
            if (final && buf.length) {
              const last = buf; buf = '';
              try { parser.acceptLine(last.endsWith('\r') ? last.slice(0, -1) : last); } catch (e) { fail(e); return; }
            }
            if (parser.completed || parser.failed) {
              if (parser.failed) return; // parser.onError 已经走 fail
              try { r.resume(); } catch { /* ignore */ }
              return;
            }
          };
          r.on('data', chunk => {
            if (settled) return;
            buf += chunk;
            try { pumpLines(false); } catch (e) { fail(e); }
          });
          r.on('end', () => {
            if (settled || cancelled) return;
            try {
              pumpLines(true);
              if (!settled) parser.completeIfNeeded(); // 没到 message_stop → onError(NETWORK)
            } catch (e) { fail(e); }
          });
          r.on('error', e => {
            if (settled || cancelled) return;
            if (!parser.completed && !parser.failed) fail(new LlmCallError(e.message || 'stream aborted', { kind: 'NETWORK', cause: e }));
          });
        });
        req.on('error', e => {
          if (settled || cancelled) return;
          // 还没收到响应头时的连接/超时错误：Node socket 超时不设（用我们自己的 overallTimer），连接层错误归 NETWORK
          if (e.name === 'TimeoutError') fail(new LlmCallError('llm timeout', { kind: 'TIMEOUT', cause: e }));
          else fail(new LlmCallError(e.message || 'llm connect failed', { kind: 'NETWORK', cause: e }));
          reqError = e;
        });
        req.end(body);
      } catch (e) {
        fail(new LlmCallError(e.message || 'llm request build failed', { kind: 'OTHER', cause: e }));
      }
      void reqError;
    });
  };
}
