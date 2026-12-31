// chat-service.mjs — 对话接口（/api/llm/**）的业务逻辑：每个 chatId 一份独立上下文。
// 移植自 xiaofan LlmChatService + LlmChatTurnSession + LlmChatAttempt + LlmFailoverSession（仅对话用途）：
// - 同步校验/建会话/拿会话租约/发 meta → 立即返回可取消句柄，后续准备上下文与模型回答异步推进；
// - 每个候选模型轮到它时才按自己的预算准备上下文（必要时压缩、召回），切换模型时重新准备；
// - 向调用方推送过 thinking 或正文后不再切换/重试，避免拼出两个模型的回答；
// - 已输出前上游明确报上下文超限（CONTEXT_LIMIT）→ 同一模型按更小预算（×0.8）和更激进压缩重试一次；
// - 回答达到本地字数上限 → 截断、取消上游、本轮照常入库（finishReason=LOCAL_LIMIT, truncated=true）；
// - 取消（客户端断开）后不再回调、本轮消息不入库；完成先落库、再释放租约、最后发 done。

import { randomUUID } from 'node:crypto';
import { modelLabel } from './chat-config.mjs';
import { ContextManager, ContextPrepareError, calibrationKey, makeContextStatus } from './chat-context.mjs';
import { UsageCalibration } from './chat-tokens.mjs';
import { totalInputTokens } from './chat-upstream.mjs';

/** 流开始前就能确定的业务错误：映射为 HTTP 200 + { code: 2, msg }（与旧 hub InvalidException 一致） */
export class ChatInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChatInputError';
    this.isInvalid = true;
  }
}

export const errorMessageOf = error => {
  if (error && error.isInvalid) return error.message;
  if (error instanceof ContextPrepareError) return 'LLM 调用失败: ' + error.message;
  return 'LLM 调用失败: ' + (error && error.message != null ? error.message : String(error || 'Error'));
};

/** 依次尝试的候选模型：providerIndex 指定则只试它（不做失败切换）；否则 weight>0 的按权重随机首选、其余按顺序轮排 */
export function pickAttempts(models, providerIndex, modelOverride = '') {
  const list = Array.isArray(models) ? models : [];
  if (providerIndex !== undefined && providerIndex !== null) {
    if (!Number.isInteger(providerIndex) || providerIndex < 0 || providerIndex >= list.length) {
      throw new ChatInputError('providerIndex 越界: ' + providerIndex);
    }
    const p = list[providerIndex];
    if (!p || !p.model) throw new ChatInputError('所选 LLM 模型配置不完整');
    return [p];
  }
  const override = typeof modelOverride === 'string' ? modelOverride.trim() : '';
  if (override) {
    const found = list.find(m => m.model === override || (m.providerKey && m.providerKey === override));
    return [found || { ...(list[0] || {}), name: (list[0] && list[0].name) || 'relay', provider: (list[0] && list[0].provider) || 'relay', model: override }];
  }
  const candidates = list.filter(p => p && p.model && p.weight > 0);
  if (!candidates.length) return [];
  let total = 0;
  for (const c of candidates) total += c.weight;
  let r = Math.random() * total, firstIndex = 0;
  for (let i = 0; i < candidates.length; i++) {
    r -= candidates[i].weight;
    if (r < 0) { firstIndex = i; break; }
  }
  const ordered = [];
  for (let i = 0; i < candidates.length; i++) ordered.push(candidates[(firstIndex + i) % candidates.length]);
  return ordered;
}

export const chatTitle = content => {
  const singleLine = content.replace(/\s+/g, ' ').trim();
  return singleLine.length <= 40 ? singleLine : singleLine.slice(0, 40);
};

class Turn {
  constructor(service, lease, args, listener, settingsSnapshot, chatCfg, timeoutMs) {
    this.service = service;
    this.lease = lease;
    this.chatId = args.chatId;
    this.text = args.rawText;         // 入库和发给模型的用户文本保持调用方原样（与 Java 一致）
    this.thinking = args.thinking;    // true / false / null
    this.systemOverride = args.systemOverride || '';
    this.providers = args.providers;  // 本次请求按尝试顺序排好的模型快照
    this.settings = settingsSnapshot; // { enabled: context.enabled, recallEnabled, context, models }
    this.chatCfg = chatCfg;
    this.listener = listener;
    this.deadlineMs = performance.now() + timeoutMs;

    this.cancelled = false;
    this.finished = false;
    this.visibleOutput = false;
    this.truncated = false;
    this.upstreamFinished = false;
    this.contextRetried = false;
    this.answeredBy = null;
    this.answeredProvider = null;
    this.finishReason = null;
    this.usage = null;
    this.estimatedInput = 0;
    this.batchesReserved = 0;
    this.replyParts = [];
    this.replyLen = 0;

    this.failoverEpoch = 0;           // 上下文超限重试时递增，旧轮次循环看到后立刻退出
    this.currentCall = null;          // { cancel() } 当前进行中的模型调用（用于本地截断取消上游）
    this.currentCompaction = null;    // { cancel() } 当前进行中的压缩任务
    this.deadlineTimer = null;
    this.heartbeatTimer = null;
    this.lastStatus = null;
  }

  get done() { return this.finished || this.cancelled; }
  get cancelFlag() { return this.cancelled; }

  systemPromptFor(provider) {
    if (this.systemOverride && this.systemOverride.trim()) return this.systemOverride;
    if (provider.systemPrompt && provider.systemPrompt.trim()) return provider.systemPrompt;
    return this.chatCfg.systemPrompt || '';
  }

  start() {
    if (this.done) return;
    this.deadlineTimer = setTimeout(() => this.onTimeout(), Math.max(1, this.deadlineMs - performance.now()));
    void this.runFailover(0, 1.0, false, this.failoverEpoch);
  }

  async runFailover(fromIndex, scale, forceCompact, epoch) {
    const count = this.providers.length;
    const list = [];
    for (let i = 0; i < count; i++) list.push(this.providers[(fromIndex + i) % count]);
    let lastError = null;
    for (let i = 0; i < list.length; i++) {
      if (this.done || epoch !== this.failoverEpoch) return;
      const provider = list[i], name = modelLabel(provider);
      try {
        if (this.done) throw new ContextPrepareError('CANCELLED');
        this.progress(makeContextStatus(this.chatId, 'preparing', null, null, 0, 0, null));
        const prepared = await this.service.manager.prepare(this.contextRequest(), provider, scale, forceCompact);
        this.estimatedInput = prepared.estimatedTokens;
        if (this.done || epoch !== this.failoverEpoch) return;

        const result = await this.service.runModelStream({
          provider,
          systemPrompt: prepared.systemPrompt,
          history: prepared.messages,
          userText: this.text,
          thinking: this.thinking,
          maxTokens: prepared.budget.outputReserveTokens,
          timeoutMs: Math.max(1, Math.min(provider.timeoutMillis, this.remainingMs())),
          // 开着思考时正文要等思考结束才来，首正文超时放宽到 timeoutMillis（与 LlmProviderSupport.chatRequest 一致）
          firstTokenTimeoutMs: this.resolveDisableThinking(provider, this.thinking) ? provider.firstTokenTimeoutMillis : Math.max(provider.timeoutMillis, provider.firstTokenTimeoutMillis),
          signal: this.makeTurnSignal(),
          onRegister: handle => { if (this.done) handle.cancel(); else this.currentCall = handle; },
          callbacks: {
            onThinking: delta => {
              if (this.done) return;
              this.markAnswered(provider, name);
              this.visibleOutput = true;
              this.listener.onThinking?.(delta);
            },
            onText: delta => {
              if (this.done || delta == null) return;
              this.markAnswered(provider, name);
              this.visibleOutput = true;
              const maxChars = Math.max(this.chatCfg.maxReplyChars, 1);
              const allowed = maxChars - this.replyLen;
              if (delta.length >= allowed) {
                if (allowed > 0) {
                  const part = delta.slice(0, allowed);
                  this.replyParts.push(part);
                  this.replyLen += part.length;
                  this.listener.onDelta?.(part);
                }
                // 达到本地字数上限：截断并取消上游，本轮仍然算成功（truncated=true）
                this.truncated = true;
                this.cancelUpstream();
                this.complete();
                return;
              }
              this.replyParts.push(delta);
              this.replyLen += delta.length;
              this.listener.onDelta?.(delta);
            },
          },
        });
        if (this.done || epoch !== this.failoverEpoch) return;
        this.onModelComplete(result);
        return;
      } catch (err) {
        if (this.done || epoch !== this.failoverEpoch) return;
        if (this.retryOnContextLimit(provider, scale, err, epoch)) return; // 已接手重试，不再往上报、也不切别的模型
        lastError = err;
        if (this.visibleOutput) {
          this.fail(err);
          return;
        }
        const nextName = i + 1 < list.length ? modelLabel(list[i + 1]) : 'none';
        this.service.log(`LLM provider '${name}' failed before first token, switch to '${nextName}' kind=${(err && err.errorKind) || 'OTHER'}`);
      }
    }
    if (!this.done) this.fail(lastError || new ChatInputError('no llm provider available'));
  }

  resolveDisableThinking(provider, thinking) {
    return thinking == null ? !!provider.disableThinking : !thinking;
  }

  makeTurnSignal() {
    if (!this._turnAbort) this._turnAbort = new AbortController();
    return this._turnAbort.signal;
  }

  contextRequest() {
    if (!this._ctxReq) {
      this._ctxReq = {
        chatId: this.chatId,
        text: this.text,
        systemPromptFor: provider => this.systemPromptFor(provider),
        settings: this.settings,
        cancelFlag: () => this.cancelled,
        deadlineMs: this.deadlineMs,
        batchesAvailable: () => this.batchesReserved < this.settings.context.maxCompactBatches,
        takeBatch: () => {
          const limit = this.settings.context.maxCompactBatches;
          if (this.batchesReserved >= limit) return false;
          this.batchesReserved++;
          return true;
        },
        compactTimeoutMs: () => this.settings.context.compactTimeoutMillis,
        setCompactionJob: job => {
          this.currentCompaction = job;
          if (this.done) job.cancel();
        },
        progress: status => this.progress(status),
        maxHistoryMessages: this.chatCfg.maxHistoryMessages,
        maxHistoryChars: this.chatCfg.maxHistoryChars,
      };
    }
    return this._ctxReq;
  }

  markAnswered(provider, name) {
    this.answeredBy = name;
    this.answeredProvider = provider;
  }

  remainingMs() { return Math.max(1, this.deadlineMs - performance.now()); }

  progress(status) {
    this.lastStatus = status;
    if (this.done) return;
    if (status.phase === 'compacting') this.startHeartbeat();
    else this.stopHeartbeat();
    this.listener.onContext?.(status);
  }

  startHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.lastStatus && this.lastStatus.phase === 'compacting' && !this.done) {
        try { this.listener.onContext?.(this.lastStatus); } catch { /* ignore */ }
      }
    }, this.service.heartbeatMillis);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  stopTimers() {
    if (this.deadlineTimer) { clearTimeout(this.deadlineTimer); this.deadlineTimer = null; }
    this.stopHeartbeat();
  }

  cancel() {
    if (this.done) return;
    this.cancelled = true;
    this.finished = true;
    this.failoverEpoch++;
    this.stopTimers();
    this.service.release(this.lease);
    this.cancelUpstream();
    if (this._turnAbort) this._turnAbort.abort();
  }

  onTimeout() {
    if (this.done) return;
    this.finished = true;
    this.cancelled = true;
    this.failoverEpoch++;
    this.stopTimers();
    this.service.release(this.lease);
    this.cancelUpstream();
    if (this._turnAbort) this._turnAbort.abort();
    this.listener.onError?.(new ChatInputError('LLM 请求超时'));
  }

  fail(error) {
    if (this.done) return;
    this.finished = true;
    this.failoverEpoch++;
    this.stopTimers();
    this.service.release(this.lease);
    this.cancelUpstream();
    if (this._turnAbort) this._turnAbort.abort();
    this.listener.onError?.(error);
  }

  cancelUpstream() {
    const call = this.currentCall;
    this.currentCall = null;
    if (call) { try { call.cancel(); } catch { /* ignore */ } }
    const job = this.currentCompaction;
    this.currentCompaction = null;
    if (job && job.isDone && !job.isDone()) { try { job.cancel(); } catch { /* ignore */ } }
  }

  retryOnContextLimit(provider, attemptScale, error, epoch) {
    if (this.contextRetried || this.visibleOutput || this.done || (error && error.errorKind) !== 'CONTEXT_LIMIT') return false;
    this.contextRetried = true;
    this.failoverEpoch++;
    const nextEpoch = this.failoverEpoch;
    this.service.log(`LLM chat hit context limit, retrying with a smaller budget chatId=${this.chatId} model=${modelLabel(provider)}`);
    this.progress(makeContextStatus(this.chatId, 'preparing', null, null, 0, 0, 'CONTEXT_LIMIT_RETRY'));
    setImmediate(() => {
      if (this.done || nextEpoch !== this.failoverEpoch) return;
      const fromIndex = Math.max(0, this.providers.indexOf(provider));
      this.cancelUpstream();
      void this.runFailover(fromIndex, attemptScale * Turn.CONTEXT_LIMIT_RETRY_SCALE, true, nextEpoch);
    });
    void epoch;
    return true;
  }

  onModelComplete(result) {
    if (this.done) return;
    const fullText = result && result.text;
    if (this.replyLen === 0 && fullText) {
      const max = Math.max(this.chatCfg.maxReplyChars, 1);
      this.replyParts.push(fullText.slice(0, max));
      this.replyLen = Math.min(fullText.length, max);
      this.truncated = fullText.length > max;
    }
    if (result && result.usage) this.usage = result.usage;
    if (result && result.finishReason !== undefined) this.finishReason = result.finishReason;
    if (this.replyLen === 0) {
      this.fail(new ChatInputError('LLM 没有返回内容'));
      return;
    }
    this.complete();
  }

  complete() {
    if (this.done) return;
    this.finished = true;
    this.upstreamFinished = !this.truncated;
    this.stopTimers();
    this.recordUsage();
    const answer = this.replyParts.join('');
    let commit;
    try {
      commit = this.service.store.commitTurn(this.chatId, this.text, answer, this.answeredBy, Date.now());
    } catch (e) {
      this.service.release(this.lease);
      this.service.log('Failed to save llm chat reply chatId=' + this.chatId);
      this.listener.onError?.(e);
      return;
    }
    // 先落库、再释放租约、最后通知：调用方收到 done 之后马上发下一条时，既能读到这一轮，也不会被"正在回复中"挡住
    this.service.release(this.lease);
    const thinkingUsed = this.thinking != null ? this.thinking : this.answeredProvider == null || !this.answeredProvider.disableThinking;
    this.listener.onComplete?.({
      chatId: this.chatId,
      reply: answer,
      model: this.answeredBy,
      thinking: !!thinkingUsed,
      truncated: !!this.truncated,
      messageCount: commit.messageCount,
      finishReason: this.truncated ? 'LOCAL_LIMIT' : (this.finishReason == null ? 'STOP' : this.finishReason),
    });
  }

  recordUsage() {
    const reported = this.usage, provider = this.answeredProvider;
    if (!reported || !provider || this.estimatedInput <= 0 || this.cancelled) return;
    if (this.finishReason != null && this.finishReason !== 'STOP' && this.finishReason !== 'LENGTH') return;
    const key = calibrationKey(provider);
    const factor = Math.max(1000, this.service.calibration.factorMilli(key));
    this.service.calibration.record(key, Math.floor((this.estimatedInput * 1000) / factor), totalInputTokens(reported));
  }
}

Turn.heartbeatMillis = 5000;
Turn.CONTEXT_LIMIT_RETRY_SCALE = 0.8;

export class ChatService {
  constructor({ store, compactor, recall = null, callModel, settingsProvider, log = () => {} }) {
    this.store = store;
    this.compactor = compactor;
    this.recall = recall;
    this.callModel = callModel;
    this.settingsProvider = settingsProvider; // () => 当前生效的 chat 配置（含 context / models / 各项上限）
    this.log = log;
    this.leases = new Map();                   // chatId → lease（按对象身份原子释放，避免 ABA）
    this.calibration = new UsageCalibration();
    this.calibration.onWarn = (key, p95) => this.log(`LLM token estimate is far below actual usage, budget is reduced: key=${key} p95=${p95}`);
    this.manager = new ContextManager({ store, compactor, calibration: this.calibration, recall, log });
    this.heartbeatMillis = 5000;
    this.requestTimeoutOverrideMs = -1;        // 单测用
    this.activeTurnCount = 0;
  }

  /** 发起一轮流式对话：同步校验失败抛 ChatInputError；成功同步回调 onStart(chatId) 后异步推进 */
  stream({ chatId, text, thinking = null, providerIndex = null, model = '' , system = '' }, listener) {
    const chatCfg = this.settingsProvider();
    if (!chatCfg || !chatCfg.enabled) throw new ChatInputError('聊天服务未启用');
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) throw new ChatInputError('消息不能为空');
    if (content.length > Math.max(chatCfg.maxInputChars, 1)) {
      throw new ChatInputError('消息过长，最多 ' + chatCfg.maxInputChars + ' 字符');
    }
    const ordered = pickAttempts(chatCfg.models, providerIndex, model);
    if (!ordered.length) throw new ChatInputError('未配置可用的 LLM 模型');

    const requestedId = chatId == null ? '' : String(chatId).trim();
    const id = requestedId ? requestedId : randomUUID();
    const lease = this.acquire(id);
    if (!lease) throw new ChatInputError('会话正在回复中，请稍后再试: ' + id);

    try {
      let chat = this.store.findChat(id);
      if (!chat && requestedId) throw new ChatInputError('会话不存在: ' + id);
      if (!chat) chat = this.store.createChat(id, chatTitle(content), Date.now()); // 先落库：即使后面调用失败，发出去的 chatId 也一直有效

      const ctxConf = chatCfg.context;
      const settingsSnapshot = {
        enabled: ctxConf.enabled,                            // V1 开关（LlmContextSettings.enabled()）
        recallEnabled: ctxConf.enabled && ctxConf.recallEnabled,
        context: ctxConf,
        models: chatCfg.models,
      };
      const timeoutMs = this.requestTimeoutOverrideMs >= 0 ? this.requestTimeoutOverrideMs : ctxConf.requestTimeoutMillis;
      const turn = new Turn(this, lease, {
        chatId: id,
        rawText: typeof text === 'string' ? text : '',
        thinking: typeof thinking === 'boolean' ? thinking : null,
        systemOverride: typeof system === 'string' ? system : '',
        providers: ordered,
      }, listener, settingsSnapshot, chatCfg, timeoutMs);
      lease.turn = turn;
      this.activeTurnCount++;

      listener.onStart?.(id);
      setImmediate(() => turn.start());
      return { chatId: id, cancel: () => turn.cancel() };
    } catch (e) {
      this.release(lease);
      throw e;
    }
  }

  runModelStream({ provider, systemPrompt, history, userText, thinking, maxTokens, timeoutMs, firstTokenTimeoutMs, signal, onRegister, callbacks }) {
    // disableThinking 在 LlmProviderSupport.chatRequest 里规则为：thinking==null ? provider.disableThinking : !thinking
    const disableThinking = thinking == null ? !!provider.disableThinking : !thinking;
    const abort = new AbortController();
    const onOuterAbort = () => abort.abort();
    if (signal) {
      if (signal.aborted) abort.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const callPromise = this.callModel({
      provider,
      model: provider.model,
      systemPrompt,
      history,
      userText,
      maxTokens,
      timeoutMs,
      firstTokenTimeoutMs: Math.min(timeoutMs, Math.max(1, firstTokenTimeoutMs)),
      disableThinking,
      signal: abort.signal,
      onText: callbacks.onText,
      onThinking: callbacks.onThinking,
    });
    if (onRegister) {
      onRegister({
        cancel: () => { abort.abort(); },
      });
    }
    return callPromise.finally(() => {
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    });
  }

  listChats() { return this.store.listChats(200); }

  messages(chatId) {
    const id = chatId == null ? '' : String(chatId).trim();
    if (!this.store.findChat(id)) throw new ChatInputError('会话不存在: ' + id);
    return this.store.messages(id);
  }

  deleteChat(chatId) {
    const id = chatId == null ? '' : String(chatId).trim();
    const lease = this.acquire(id);
    if (!lease) throw new ChatInputError('CHAT_BUSY: 会话正在回复中，稍后再试: ' + id);
    try {
      if (!this.store.deleteChatData(id)) throw new ChatInputError('会话不存在: ' + id);
      this.recall?.forget(id);
    } finally {
      this.release(lease);
    }
  }

  cancelActiveTurn(chatId) {
    const lease = this.leases.get(chatId);
    if (lease && lease.turn) lease.turn.cancel();
  }

  activeCompactions() { return this.compactor ? this.compactor.activeCompactions() : 0; }

  acquire(chatId) {
    if (this.leases.has(chatId)) return null;
    const lease = { chatId, turn: null };
    this.leases.set(chatId, lease);
    return lease;
  }

  release(lease) {
    if (lease.turn) {
      lease.turn = null;
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
    }
    if (this.leases.get(lease.chatId) === lease) this.leases.delete(lease.chatId);
  }

  close() {
    for (const lease of [...this.leases.values()]) if (lease.turn) lease.turn.cancel();
    this.leases.clear();
  }
}
