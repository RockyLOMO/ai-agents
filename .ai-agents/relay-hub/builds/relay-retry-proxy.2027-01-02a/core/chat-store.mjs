// chat-store.mjs — 对话历史的 SQLite 存储（node:sqlite 内置模块，零第三方依赖）。
// 移植自 LlmChatHistoryStore + LlmChatRecallStore：原始消息只增不删（除非删整个会话）、摘要乐观锁提交、
// keyset 分页读轮次、倒排索引与进度同事务写入；删除会话在一个事务里清掉全部 5 张表。
// 所有 SQL 都带 chat_id 过滤、全部参数绑定；单进程内 DatabaseSync 同步执行 + BEGIN IMMEDIATE 保证原子性。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { INDEX_VERSION, SUMMARY_FORMAT_VERSION } from './chat-config.mjs';
import { parseSummary, summaryToJson } from './chat-summary.mjs';
import { PER_MESSAGE_TOKENS, estimatePart, estimateText } from './chat-tokens.mjs';

const PAGE_SIZE = 64;
const ID_CHUNK = 200;
export const RECALL_INDEX_VERSION = INDEX_VERSION;

export class ChatConflictError extends Error {
  constructor(chatId) {
    super('llm chat context version conflict: ' + chatId);
    this.name = 'ChatConflictError';
  }
}

export const emptySnapshot = () => ({
  version: 0, compactedThroughMessageId: 0, compactCount: 0, summaryJson: null, summary: null, summaryTokens: 0, compactModel: null,
});

export const hasSummary = snapshot => !!(snapshot && snapshot.summary != null && snapshot.summaryJson);

const isoOf = ms => new Date(ms).toISOString();

/** 把按 ID 升序的消息配成整轮：只有 user 紧跟 assistant 才算一轮；firstOrphanMessageId = 第一条孤立消息 ID（0 = 无） */
export function pairRows(rows) {
  const turns = [];
  let orphan = 0;
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.role === 'user' && i + 1 < rows.length && rows[i + 1].role === 'assistant') {
      const answer = rows[i + 1];
      turns.push({ userMessageId: row.id, assistantMessageId: answer.id, userText: row.content, assistantText: answer.content });
      i += 2;
    } else {
      if (orphan === 0) orphan = row.id;
      i++;
    }
  }
  return { turns, firstOrphanMessageId: orphan };
}

export class ChatStore {
  constructor(dbFile) {
    this.dbFile = dbFile;
    this.closed = false;
    this._inTx = false;
    if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.initSchema();
    this.p = {
      chatRow: this.db.prepare('SELECT chat_id, title, message_count, created_at, updated_at FROM llm_chats WHERE chat_id = ?'),
      insertChat: this.db.prepare('INSERT INTO llm_chats (chat_id, title, message_count, created_at, updated_at) VALUES (?, ?, 0, ?, ?)'),
      listChats: this.db.prepare('SELECT chat_id, title, message_count, created_at, updated_at FROM llm_chats ORDER BY updated_at DESC LIMIT ?'),
      messages: this.db.prepare('SELECT role, content, model, created_at FROM llm_chat_messages WHERE chat_id = ? ORDER BY id ASC'),
      pageAsc: this.db.prepare('SELECT id, role, content FROM llm_chat_messages WHERE chat_id = ? AND id > ? AND id <= ? ORDER BY chat_id, id ASC LIMIT ?'),
      pageDesc: this.db.prepare('SELECT id, role, content FROM llm_chat_messages WHERE chat_id = ? AND id > ? AND id <= ? ORDER BY chat_id, id DESC LIMIT ?'),
      insertMsg: this.db.prepare('INSERT INTO llm_chat_messages (chat_id, role, content, model, created_at) VALUES (?, ?, ?, ?, ?)'),
      updateChatCount: this.db.prepare('UPDATE llm_chats SET message_count = ?, updated_at = ? WHERE chat_id = ?'),
      countMsgs: this.db.prepare('SELECT COUNT(*) AS c FROM llm_chat_messages WHERE chat_id = ? AND id <= ?'),
      ctxRow: this.db.prepare('SELECT * FROM llm_chat_contexts WHERE chat_id = ?'),
      ctxCursor: this.db.prepare('SELECT compacted_through_message_id FROM llm_chat_contexts WHERE chat_id = ?'),
      insertCtx: this.db.prepare('INSERT INTO llm_chat_contexts (chat_id, summary, compacted_through_message_id, compact_count, summary_tokens, compact_model, version, format_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      updateCtx: this.db.prepare('UPDATE llm_chat_contexts SET summary = ?, compacted_through_message_id = ?, compact_count = ?, summary_tokens = ?, compact_model = ?, version = version + 1, format_version = ?, updated_at = ? WHERE chat_id = ? AND version = ? AND compacted_through_message_id = ?'),
      delChat: this.db.prepare('DELETE FROM llm_chats WHERE chat_id = ?'),
      delMsgs: this.db.prepare('DELETE FROM llm_chat_messages WHERE chat_id = ?'),
      delCtx: this.db.prepare('DELETE FROM llm_chat_contexts WHERE chat_id = ?'),
      recallExistsChat: this.db.prepare('SELECT 1 AS x FROM llm_chats WHERE chat_id = ?'),
      recallProgress: this.db.prepare('SELECT indexed_through_message_id, index_version FROM llm_chat_recall_states WHERE chat_id = ?'),
      recallUpsertProgressUpd: this.db.prepare('UPDATE llm_chat_recall_states SET indexed_through_message_id = ?, index_version = ?, updated_at = ? WHERE chat_id = ?'),
      recallUpsertProgressIns: this.db.prepare('INSERT INTO llm_chat_recall_states (chat_id, indexed_through_message_id, index_version, updated_at) VALUES (?, ?, ?, ?)'),
      recallDelTerms: this.db.prepare('DELETE FROM llm_chat_recall_terms WHERE chat_id = ?'),
      recallDelRange: this.db.prepare('DELETE FROM llm_chat_recall_terms WHERE chat_id = ? AND turn_user_message_id >= ? AND turn_user_message_id <= ?'),
      recallInsTerm: this.db.prepare('INSERT INTO llm_chat_recall_terms (chat_id, term, turn_user_message_id, turn_assistant_message_id, field_mask, term_kind) VALUES (?, ?, ?, ?, ?, ?)'),
      recallFind: this.db.prepare('SELECT turn_user_message_id, turn_assistant_message_id, term_kind, field_mask FROM llm_chat_recall_terms WHERE chat_id = ? AND term = ? AND turn_user_message_id <= ? ORDER BY chat_id, term, turn_user_message_id DESC LIMIT ?'),
      delRecallState: this.db.prepare('DELETE FROM llm_chat_recall_states WHERE chat_id = ?'),
      statChats: this.db.prepare('SELECT COUNT(*) AS c FROM llm_chats'),
      statMsgs: this.db.prepare('SELECT COUNT(*) AS c FROM llm_chat_messages'),
    };
    this._inStmtCache = new Map();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS llm_chats (
        chat_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_llm_chats_updated ON llm_chats(updated_at DESC);
      CREATE TABLE IF NOT EXISTS llm_chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_llm_chat_msg_chat_id_id ON llm_chat_messages(chat_id, id);
      CREATE INDEX IF NOT EXISTS ix_llm_chat_msg_chat_id_id_desc ON llm_chat_messages(chat_id, id DESC);
      CREATE TABLE IF NOT EXISTS llm_chat_contexts (
        chat_id TEXT PRIMARY KEY,
        summary TEXT,
        compacted_through_message_id INTEGER NOT NULL DEFAULT 0,
        compact_count INTEGER NOT NULL DEFAULT 0,
        summary_tokens INTEGER NOT NULL DEFAULT 0,
        compact_model TEXT,
        version INTEGER NOT NULL DEFAULT 0,
        format_version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS llm_chat_recall_terms (
        chat_id TEXT NOT NULL,
        term TEXT NOT NULL,
        turn_user_message_id INTEGER NOT NULL,
        turn_assistant_message_id INTEGER NOT NULL,
        field_mask INTEGER NOT NULL,
        term_kind INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_llm_chat_recall_term ON llm_chat_recall_terms(chat_id, term, turn_user_message_id);
      CREATE INDEX IF NOT EXISTS ix_llm_chat_recall_turn ON llm_chat_recall_terms(chat_id, turn_user_message_id);
      CREATE TABLE IF NOT EXISTS llm_chat_recall_states (
        chat_id TEXT PRIMARY KEY,
        indexed_through_message_id INTEGER NOT NULL DEFAULT 0,
        index_version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  tx(fn) {
    if (this._inTx) return fn(); // 不嵌套开事务：内层直接在同一事务里执行
    this.db.exec('BEGIN IMMEDIATE');
    this._inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* 连接已坏时忽略 */ }
      throw e;
    } finally {
      this._inTx = false;
    }
  }

  // ==================== 会话与消息视图（对外接口用） ====================

  findChat(chatId) {
    if (!chatId) return null;
    const r = this.p.chatRow.get(chatId);
    return r ? { chatId: r.chat_id, title: r.title, messageCount: r.message_count, createdAtMs: r.created_at, updatedAtMs: r.updated_at } : null;
  }

  createChat(chatId, title, nowMs) {
    this.p.insertChat.run(chatId, title, nowMs, nowMs);
    return { chatId, title, messageCount: 0, createdAtMs: nowMs, updatedAtMs: nowMs };
  }

  listChats(limit = 200) {
    return this.p.listChats.all(Math.max(1, Math.min(200, limit))).map(r => ({
      chatId: r.chat_id, title: r.title, messageCount: r.message_count, createdAt: isoOf(r.created_at), updatedAt: isoOf(r.updated_at),
    }));
  }

  messages(chatId) {
    return this.p.messages.all(chatId).map(r => ({
      role: r.role, content: r.content, model: r.model ?? null, createdAt: isoOf(r.created_at),
    }));
  }

  // ==================== 上下文与轮次读取 ====================

  loadContext(chatId) {
    const row = this.p.ctxRow.get(chatId);
    if (!row) return emptySnapshot();
    let summary = null, json = row.summary ?? null;
    if (json && json.trim()) {
      try { summary = parseSummary(json); } catch { summary = null; json = null; } // 摘要坏了不当可信结果：按没有摘要处理，原始历史都在
    } else {
      json = null;
    }
    const cursor = summary == null ? 0 : (row.compacted_through_message_id || 0);
    return {
      version: row.version || 0,
      compactedThroughMessageId: cursor,
      compactCount: row.compact_count || 0,
      summaryJson: summary == null ? null : json,
      summary,
      summaryTokens: summary == null ? 0 : estimatePart(json),
      compactModel: row.compact_model ?? null,
    };
  }

  page(chatId, descending, afterId, throughId, limit) {
    const safeLimit = Math.max(1, Math.min(100000, Math.floor(limit)));
    const stmt = descending ? this.p.pageDesc : this.p.pageAsc;
    return stmt.all(chatId, afterId, throughId, safeLimit).map(r => ({ id: r.id, role: r.role, content: r.content }));
  }

  loadTail(chatId, afterMessageId, stopEstimate, maxTurns) {
    const rows = [];
    let estimate = 0, upper = Number.MAX_SAFE_INTEGER, reachedStart = false;
    const rowCap = Math.max(2, 2 * maxTurns);
    while (estimate < stopEstimate && rows.length < rowCap) {
      const part = this.page(chatId, true, afterMessageId, upper, Math.min(PAGE_SIZE, rowCap - rows.length));
      if (part.length === 0) { reachedStart = true; break; }
      rows.push(...part);
      for (const r of part) estimate += PER_MESSAGE_TOKENS + estimateText(r.content);
      if (part.length < PAGE_SIZE) { reachedStart = true; break; }
      upper = part[part.length - 1].id - 1;
    }
    rows.reverse();
    const truncated = !reachedStart;
    if (truncated && rows.length && rows[0].role === 'assistant') rows.shift();
    const w = pairRows(rows);
    return { turns: w.turns, firstOrphanMessageId: w.firstOrphanMessageId, truncated };
  }

  loadPrefix(chatId, afterMessageId, endAssistantId, maxTurns) {
    if (maxTurns <= 0) return [];
    const rows = [];
    let lower = afterMessageId;
    const rowCap = Math.max(2, 2 * maxTurns);
    while (rows.length < rowCap) {
      const part = this.page(chatId, false, lower, endAssistantId, Math.min(PAGE_SIZE, rowCap - rows.length));
      if (part.length === 0) break;
      rows.push(...part);
      if (part.length < PAGE_SIZE) break;
      lower = part[part.length - 1].id;
    }
    const w = pairRows(rows), turns = [];
    for (const turn of w.turns) {
      if (turns.length >= maxTurns || (w.firstOrphanMessageId > 0 && turn.assistantMessageId > w.firstOrphanMessageId)) break;
      turns.push(turn);
    }
    return turns;
  }

  loadTurns(chatId, afterMessageId, throughMessageId, maxTurns) {
    if (maxTurns <= 0) return [];
    const rows = [];
    let lower = afterMessageId;
    const rowCap = Math.max(2, 2 * maxTurns + 2);
    while (rows.length < rowCap) {
      const part = this.page(chatId, false, lower, throughMessageId, Math.min(PAGE_SIZE, rowCap - rows.length));
      if (part.length === 0) break;
      rows.push(...part);
      if (part.length < PAGE_SIZE) break;
      lower = part[part.length - 1].id;
    }
    const turns = pairRows(rows).turns;
    return turns.length > maxTurns ? turns.slice(0, maxTurns) : turns;
  }

  loadTurnsByIds(chatId, messageIds) {
    const ids = messageIds.map(Number);
    const rows = [];
    for (let start = 0; start < ids.length; start += ID_CHUNK) {
      const chunk = ids.slice(start, start + ID_CHUNK);
      if (!chunk.length) continue;
      let stmt = this._inStmtCache.get(chunk.length);
      if (!stmt) {
        stmt = this.db.prepare(`SELECT id, role, content FROM llm_chat_messages WHERE chat_id = ? AND id IN (${chunk.map(() => '?').join(',')}) ORDER BY id ASC`);
        this._inStmtCache.set(chunk.length, stmt);
      }
      for (const r of stmt.all(chatId, ...chunk)) rows.push({ id: r.id, role: r.role, content: r.content });
    }
    rows.sort((a, b) => a.id - b.id);
    return pairRows(rows).turns;
  }

  countTurns(chatId, throughMessageId) {
    const r = this.p.countMsgs.get(chatId, throughMessageId);
    return Math.floor(((r ? r.c : 0) + 1) / 2);
  }

  // ==================== 写 ====================

  commitTurn(chatId, userText, answer, model, nowMs = Date.now()) {
    return this.tx(() => {
      const chat = this.p.chatRow.get(chatId);
      if (!chat) throw new Error('llm chat not found: ' + chatId);
      const count = chat.message_count;
      const now = Date.now();
      const userId = Number(this.p.insertMsg.run(chatId, 'user', userText, null, nowMs).lastInsertRowid);
      const assistantId = Number(this.p.insertMsg.run(chatId, 'assistant', answer, model, now).lastInsertRowid);
      this.p.updateChatCount.run(count + 2, now, chatId);
      return { userMessageId: userId, assistantMessageId: assistantId, messageCount: count + 2 };
    });
  }

  commitContext(chatId, expectedVersion, expectedCursor, summary, newCursor, summaryTokens, model) {
    const json = summary == null ? null : summaryToJson(summary);
    if (summary == null && newCursor !== 0) throw new Error('empty summary requires cursor 0');
    return this.tx(() => {
      const row = this.p.ctxRow.get(chatId), now = Date.now();
      if (!row) {
        if (expectedVersion !== 0 || expectedCursor !== 0) throw new ChatConflictError(chatId);
        this.p.insertCtx.run(chatId, json, newCursor, 1, Math.floor(summaryTokens), model, 1, SUMMARY_FORMAT_VERSION, now);
        return { version: 1, compactedThroughMessageId: newCursor, compactCount: 1, summaryJson: json, summary, summaryTokens, compactModel: model };
      }
      if ((row.version || 0) !== expectedVersion || (row.compacted_through_message_id || 0) !== expectedCursor) throw new ChatConflictError(chatId);
      const count = (row.compact_count || 0) + 1;
      const changed = this.p.updateCtx.run(json, newCursor, count, Math.floor(summaryTokens), model, SUMMARY_FORMAT_VERSION, now, chatId, expectedVersion, expectedCursor).changes;
      if (changed !== 1) throw new ChatConflictError(chatId);
      return { version: expectedVersion + 1, compactedThroughMessageId: newCursor, compactCount: count, summaryJson: json, summary, summaryTokens, compactModel: model };
    });
  }

  /** 删除会话及其消息、摘要、召回索引、索引状态（同一事务）；会话不存在返回 false */
  deleteChatData(chatId) {
    return this.tx(() => {
      const changed = this.p.delChat.run(chatId).changes;
      if (changed === 0) return false;
      this.p.delMsgs.run(chatId);
      this.p.delCtx.run(chatId);
      this.p.recallDelTerms.run(chatId);
      this.p.delRecallState.run(chatId);
      return true;
    });
  }

  // ==================== 召回倒排索引 ====================

  recallProgress(chatId) {
    const r = this.p.recallProgress.get(chatId);
    return r ? { indexedThroughMessageId: r.indexed_through_message_id || 0, indexVersion: r.index_version ?? INDEX_VERSION } : { indexedThroughMessageId: 0, indexVersion: INDEX_VERSION };
  }

  /** rows = [{ term, userMessageId, assistantMessageId, fieldMask, kind }]，与 progress 同事务写入；幂等（先删本批范围再插） */
  indexBatch(chatId, turns, rows, throughMessageId) {
    const last = throughMessageId;
    return this.tx(() => {
      if (!this.p.recallExistsChat.get(chatId)) return false; // 会话已删：不复活索引
      const cursor = this.readCursor(chatId);
      if (cursor < last) return false;                        // 摘要不再覆盖到这里
      const state = this.recallProgress(chatId);
      const rebuild = state.indexVersion !== INDEX_VERSION;
      const indexedThrough = rebuild ? 0 : state.indexedThroughMessageId;
      if (indexedThrough >= last) return true;
      if (rebuild) this.p.recallDelTerms.run(chatId);
      if (!turns.length) { this.saveRecallProgress(chatId, last); return true; }
      const first = turns[0].userMessageId, lastTurn = turns[turns.length - 1].assistantMessageId;
      this.p.recallDelRange.run(chatId, first, lastTurn);
      const sorted = rows.slice().sort((a, b) => (a.term < b.term ? -1 : a.term > b.term ? 1 : a.userMessageId - b.userMessageId));
      for (const r of sorted) this.p.recallInsTerm.run(chatId, r.term, r.userMessageId, r.assistantMessageId, r.fieldMask, r.kind);
      this.saveRecallProgress(chatId, last);
      return true;
    });
  }

  findPostings(chatId, terms, throughMessageId, limitPerTerm, deadlineMs) {
    const groups = [];
    if (throughMessageId <= 0 || !terms.length) return { groups, complete: true };
    const limit = Math.max(1, Math.min(limitPerTerm, 1000));
    for (const term of terms) {
      if (performance.now() >= deadlineMs) return { groups, complete: false };
      const found = this.p.recallFind.all(chatId, term, throughMessageId, limit).map(r => ({
        turnUserMessageId: r.turn_user_message_id,
        turnAssistantMessageId: r.turn_assistant_message_id,
        kind: r.term_kind,
        fieldMask: r.field_mask,
      }));
      groups.push({ term, postings: found });
    }
    return { groups, complete: true };
  }

  resetRecall(chatId) {
    this.tx(() => {
      this.p.recallDelTerms.run(chatId);
      this.p.delRecallState.run(chatId);
    });
  }

  readCursor(chatId) {
    const r = this.p.ctxCursor.get(chatId);
    return r ? (r.compacted_through_message_id || 0) : 0;
  }

  saveRecallProgress(chatId, throughMessageId) {
    const now = Date.now();
    const changed = this.p.recallUpsertProgressUpd.run(throughMessageId, INDEX_VERSION, now, chatId).changes;
    if (changed === 0) this.p.recallUpsertProgressIns.run(chatId, throughMessageId, INDEX_VERSION, now);
  }

  stats() {
    try {
      const chats = this.p.statChats.get().c, messages = this.p.statMsgs.get().c;
      let bytes = 0;
      if (this.dbFile !== ':memory:') { try { bytes = fs.statSync(this.dbFile).size; } catch { /* ignore */ } }
      return { chats, messages, bytes };
    } catch {
      return { chats: 0, messages: 0, bytes: 0 };
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }
}
