// chat-recall.mjs — 历史召回（V2）：确定性分词（EXACT / WORD / CJK_BIGRAM）、后台增量倒排索引、请求内检索与打分挑选。
// 移植自 LlmChatRecallTokenizer + LlmChatRecallService。只搜当前 chatId 已压缩且已建索引的完整轮次；
// 不调用 LLM 改写 query、不做 embedding；只填剩余预算，不触发压缩、不挤掉最近原文；任何异常/超时直接跳过，不影响正常对话。
import { INDEX_VERSION } from './chat-config.mjs';

const EXACT = 0, WORD = 1, CJK_BIGRAM = 2;
export { EXACT, WORD, CJK_BIGRAM };

const EXACT_MAX_LENGTH = 128;
const MAX_CJK_STOPWORD = 3;

const STOPWORDS = [
  '的', '了', '是', '在', '和', '这个', '那个', '可以', '一下', '之前', '上次', '前面', '当时', '原来', '继续', '请问',
  '最早', '记得', '再说',
  '怎么', '怎样', '什么', '如何', '是否', '一个', '一些', '就是', '还有', '或者', '还是', '但是', '然后', '如果', '因为',
  '所以', '现在', '已经', '可能', '应该', '需要', '希望', '我们', '你们', '他们', '自己', '时候', '知道', '告诉', '帮我',
  '麻烦', '好的', '是的',
  '呢', '吗', '啊', '呀', '吧', '嘛', '哦', '嗯', '我', '你', '他', '她', '它', '也', '都', '就', '还', '又', '再', '这', '那',
  '很', '太', '把', '被', '给', '让', '个',
  'the', 'a', 'an', 'is', 'of', 'to', 'and', 'for', 'it', 'this', 'that', 'please', 'previous', 'earlier',
  'be', 'are', 'was', 'were', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'will', 'on', 'in', 'with', 'about',
  'i', 'me', 'my', 'we', 'us', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'they', 'them', 'their', 'its',
  'what', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'which',
  'am', 'been', 'being', 'have', 'has', 'had', 'don', 'doesn', 'didn', 'won', 'wouldn', 'shouldn', 'couldn', 'isn', 'aren',
  'wasn', 'weren', 'haven', 'hasn', 'hadn', 'let', 'lets',
  'at', 'by', 'from', 'or', 'but', 'so', 'if', 'then', 'than', 'as', 'until', 'while', 'because', 'although', 'though',
  'without', 'into', 'onto', 'over', 'under', 'out', 'off', 'up', 'down', 'again',
  'too', 'very', 'just', 'also', 'there', 'here', 'always', 'never', 'often', 'sometimes', 'usually', 'really', 'quite',
  'maybe', 'perhaps', 'still', 'already', 'yet', 'even', 'only',
  'all', 'any', 'some', 'such', 'much', 'many', 'lot', 'lots', 'few', 'little', 'more', 'most', 'other', 'another', 'own',
  'same', 'every', 'each', 'both', 'several',
  'yes', 'yeah', 'yep', 'nope', 'ok', 'okay', 'thanks', 'thank', 'thx', 'hey', 'hi', 'hello', 'bye', 'sorry', 'oh', 'wow', 'haha',
];

const INTENT_WORDS = ['之前', '上次', '最早', '原来', '前面', '记得', '当时', '再说', 'previous', 'earlier'];
const CJK_STOPWORDS = new Set(), WORD_STOPWORDS = new Set();
for (const w of STOPWORDS) {
  if (w.charCodeAt(0) < 0x80) WORD_STOPWORDS.add(w);
  else CJK_STOPWORDS.add(w);
}

const FILLER_RE = /^(?:好|谢|嗯|哈|呵|啊|哦|呀|嘿|嗨|再|见|不|客|气|没|关|系|问|题|继|续|行|你|ok|okay|hi|hello|hey|thanks|thankyou|bye)+$/;
const ALNUM_RUN_RE = /[a-z0-9]+/g;
const COMPOUND_RE = /[a-z0-9]+(?:[./\\_:@#=+~]{1,3}[a-z0-9]+)*/g;
const GLUE_RE = /[./\\_:@#=+~]/;
const MIXED_ALNUM_RE = /^(?=.*[0-9])(?=.*[a-z])[a-z0-9]+$/;
const DIGITS_RE = /^[0-9]+$/;
const CONTROL_RE = /^[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]$/u;
const CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]$/u;
const WS_OR_SPACE_RE = /^\s$/u;

export const isCjk = cp => CJK_RE.test(String.fromCodePoint(cp));
const isIsoControl = cp => (cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
const isVariationSelector = cp => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);

function isSeparator(cp) {
  if (WS_OR_SPACE_RE.test(String.fromCodePoint(cp))) return true;
  return (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xffef);
}

/** NFKC + 小写；控制字符当空格；零宽格式符、私有区、未分配码点、代理项、变体选择符去掉 */
export function normalize(text) {
  if (!text || typeof text !== 'string') return '';
  const normalized = text.normalize('NFKC').toLowerCase();
  let out = '';
  for (let i = 0; i < normalized.length;) {
    const cp = normalized.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    const ch = String.fromCodePoint(cp);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || isIsoControl(cp)) out += ' ';
    else if (isVariationSelector(cp) || CONTROL_RE.test(ch)) { /* 去掉 */ } else out += ch;
  }
  return out;
}

function cjkStopwordLength(codePoints, index, length) {
  for (let size = Math.min(MAX_CJK_STOPWORD, length - index); size >= 1; size--) {
    let w = '';
    for (let k = index; k < index + size; k++) w += String.fromCodePoint(codePoints[k]);
    if (CJK_STOPWORDS.has(w)) return size;
  }
  return 0;
}

function dedupPush(set, list, text, kind) {
  const key = kind + '\u0000' + text;
  if (set.has(key)) return;
  set.add(key);
  list.push({ text, kind });
}

function addBigrams(run, bigrams, bigramSet, ordered, orderedSet) {
  const cps = Array.from(run, ch => ch.codePointAt(0));
  const length = cps.length;
  let previous = -1, index = 0;
  while (index < length) {
    const stopword = cjkStopwordLength(cps, index, length);
    if (stopword > 0) { index += stopword; previous = -1; continue; }
    if (previous >= 0) {
      const text = String.fromCodePoint(previous) + String.fromCodePoint(cps[index]);
      dedupPush(bigramSet, bigrams, text, CJK_BIGRAM);
      dedupPush(orderedSet, ordered, text, CJK_BIGRAM);
    }
    previous = cps[index];
    index++;
  }
}

function addSymbols(segment, exact, exactSet, words, wordSet, ordered, orderedSet) {
  let candidate = null;
  for (const m of segment.matchAll(COMPOUND_RE)) {
    if (candidate === null || m[0].length > candidate.length) candidate = m[0];
  }
  if (candidate !== null && candidate.length >= 2 && candidate.length <= EXACT_MAX_LENGTH && (GLUE_RE.test(candidate) || MIXED_ALNUM_RE.test(candidate))) {
    dedupPush(exactSet, exact, candidate, EXACT);
    dedupPush(orderedSet, ordered, candidate, EXACT);
  }
  for (const m of segment.matchAll(ALNUM_RUN_RE)) {
    const word = m[0], digits = DIGITS_RE.test(word);
    if ((digits || word.length >= 2) && !WORD_STOPWORDS.has(word)) {
      dedupPush(wordSet, words, word, WORD);
      dedupPush(orderedSet, ordered, word, WORD);
    }
  }
}

/** 分词结果：exact / words / bigrams 各类按出现顺序去重；ordered 按文本出现顺序（EXACT 和 WORD 同形不同类时各自保留） */
export function tokenize(text, maxCodePoints = Number.MAX_SAFE_INTEGER) {
  let normalized = normalize(text);
  const empty = { exact: [], words: [], bigrams: [], ordered: [] };
  if (!normalized) return empty;
  if (maxCodePoints < Number.MAX_SAFE_INTEGER && Array.from(normalized).length > maxCodePoints) {
    normalized = Array.from(normalized).slice(0, maxCodePoints).join('');
  }
  const exact = [], words = [], bigrams = [], ordered = [];
  const exactSet = new Set(), wordSet = new Set(), bigramSet = new Set(), orderedSet = new Set();
  let index = 0;
  const length = normalized.length;
  while (index < length) {
    const cp = normalized.codePointAt(index);
    const step = cp > 0xffff ? 2 : 1;
    if (isSeparator(cp)) {
      index += step;
    } else if (isCjk(cp)) {
      const start = index;
      while (index < length) {
        const c2 = normalized.codePointAt(index);
        if (!isCjk(c2)) break;
        index += c2 > 0xffff ? 2 : 1;
      }
      addBigrams(normalized.slice(start, index), bigrams, bigramSet, ordered, orderedSet);
    } else {
      const start = index;
      while (index < length) {
        const c2 = normalized.codePointAt(index);
        if (isSeparator(c2) || isCjk(c2)) break;
        index += c2 > 0xffff ? 2 : 1;
      }
      addSymbols(normalized.slice(start, index), exact, exactSet, words, wordSet, ordered, orderedSet);
    }
  }
  return { exact, words, bigrams, ordered };
}

export function queryTerms(textOrTokens, maxTerms, maxCodePoints = Number.MAX_SAFE_INTEGER) {
  const tokens = typeof textOrTokens === 'string' ? tokenize(textOrTokens, maxCodePoints) : textOrTokens;
  const seen = new Set(), terms = [];
  for (const group of [tokens.exact, tokens.words, tokens.bigrams]) {
    for (const term of group) {
      if (seen.has(term.text)) continue;
      seen.add(term.text);
      terms.push(term);
      if (terms.length >= Math.max(1, maxTerms)) return terms;
    }
  }
  return terms;
}

/** 一轮的索引词：先两边 EXACT（最多 64 个），再非 EXACT 到 maxTerms；同词合并 fieldMask、kind 取小值 */
export function indexTerms(userText, assistantText, maxTerms) {
  const merged = new Map();
  const collect = (terms, bit) => {
    for (const t of terms) {
      const cur = merged.get(t.text);
      if (!cur) merged.set(t.text, { kind: t.kind, fieldMask: bit });
      else { cur.kind = Math.min(cur.kind, t.kind); cur.fieldMask |= bit; }
    }
  };
  collect(tokenize(userText).ordered, 1);
  collect(tokenize(assistantText).ordered, 2);
  const postings = [], limit = Math.max(1, maxTerms);
  for (const [text, v] of merged) {
    if (postings.length >= 64) break;
    if (v.kind === EXACT) postings.push({ term: text, kind: EXACT, fieldMask: v.fieldMask });
  }
  if (postings.length < limit) {
    for (const [text, v] of merged) {
      if (v.kind !== EXACT) {
        postings.push({ term: text, kind: v.kind, fieldMask: v.fieldMask });
        if (postings.length >= limit) break;
      }
    }
  }
  return postings;
}

export function canonical(text) {
  const normalized = normalize(text);
  const cps = Array.from(normalized, ch => ch.codePointAt(0));
  let out = '', index = 0;
  while (index < cps.length) {
    const cp = cps[index];
    if (isCjk(cp)) {
      const start = index;
      while (index < cps.length && isCjk(cps[index])) index++;
      const run = cps.slice(start, index);
      let i = 0;
      while (i < run.length) {
        const sw = cjkStopwordLength(run, i, run.length);
        if (sw > 0) i += sw;
        else { out += String.fromCodePoint(run[i]); i++; }
      }
    } else {
      if ((cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39)) out += String.fromCodePoint(cp);
      index++;
    }
  }
  return out;
}

export function isSmallTalk(text) {
  const c = canonical(text);
  return c === '' || FILLER_RE.test(c);
}

export function hasHistoryIntent(text) {
  const n = normalize(text);
  return INTENT_WORDS.some(w => n.includes(w));
}

export function isSpecificAnchor(termOrText, kindArg) {
  const isTerm = typeof termOrText === 'object' && termOrText !== null;
  const text = isTerm ? termOrText.text : termOrText;
  const kind = isTerm ? termOrText.kind : kindArg;
  if (kind === EXACT) return true;
  return kind === WORD && DIGITS_RE.test(text) && text.length >= 2;
}

export function mentions(bigramOrder, matched) {
  let total = 0, run = 0, last = null;
  const weight = r => (r === 0 ? 0 : r >= 3 ? 2 : 1);
  const joins = (a, b) => { const ca = Array.from(a), cb = Array.from(b); return ca[ca.length - 1] === cb[0]; };
  for (const term of bigramOrder) {
    if (matched.has(term.text)) {
      if (run > 0 && joins(last, term.text)) run++;
      else { total += weight(run); run = 1; }
      last = term.text;
    } else if (run > 0) {
      total += weight(run); run = 0;
    }
  }
  return total + weight(run);
}

const TEMPLATE_MIN_CHARS = 24;
const isTemplate = (length, shorter) => length >= TEMPLATE_MIN_CHARS && length * 5 >= shorter;
const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff;

/** 模板剥离：与 Java withoutTemplate 一致按 UTF-16 code unit 比对并保护代理对 → [检索文本, 上一条去模板部分或 null] */
export function withoutTemplate(text, previous) {
  if (previous == null || previous === '') return [text, null];
  const limit = Math.min(text.length, previous.length);
  let prefix = 0;
  while (prefix < limit && text.charCodeAt(prefix) === previous.charCodeAt(prefix)) prefix++;
  if (prefix > 0 && prefix < limit && isHighSurrogate(text.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (suffix < limit - prefix && text.charCodeAt(text.length - 1 - suffix) === previous.charCodeAt(previous.length - 1 - suffix)) suffix++;
  if (suffix > 0 && suffix < limit - prefix && isLowSurrogate(text.charCodeAt(text.length - suffix))) suffix--;
  const start = isTemplate(prefix, limit) ? prefix : 0;
  const end = isTemplate(suffix, limit - prefix) ? suffix : 0;
  if ((start === 0 && end === 0) || text.length - start - end < 2) return [text, previous];
  return [text.slice(start, text.length - end), previous.slice(start, previous.length - end)];
}

export function scoreGroups(groups, bigramOrder, indexedTurns, limitPerTerm) {
  const common = Math.min(limitPerTerm, Math.max(4, Math.floor((indexedTurns + 5) / 6)));
  const scored = new Map();
  for (const group of groups) {
    const postings = group.postings;
    if (!postings.length) continue;
    const kind = postings[0].kind;
    if (!isSpecificAnchor(group.term, kind) && postings.length >= common) continue;
    const weight = kind === EXACT ? 5 : kind === WORD ? 3 : 1;
    for (const p of postings) {
      let s = scored.get(p.turnUserMessageId);
      if (!s) {
        s = { userMessageId: p.turnUserMessageId, assistantMessageId: p.turnAssistantMessageId, score: 0, distinct: 0, strong: false, bigrams: null, mentions: 0, turn: null };
        scored.set(p.turnUserMessageId, s);
      }
      s.score += (p.fieldMask & 1) !== 0 ? weight * 1.5 : weight;
      s.distinct++;
      if (kind === CJK_BIGRAM) { if (!s.bigrams) s.bigrams = new Set(); s.bigrams.add(group.term); }
      else s.strong = true;
    }
  }
  for (const [k, s] of scored) {
    s.score += Math.min(2, 0.25 * s.distinct);
    s.mentions = s.bigrams ? mentions(bigramOrder, s.bigrams) : 0;
    if (!((s.strong && s.score >= 3) || (s.mentions >= 2 && s.score >= 2))) scored.delete(k);
  }
  return scored;
}

const MAX_BATCHES_PER_CHAT = 10;
const MAX_BATCHES_PER_RUN = 40;

export class RecallService {
  constructor({ store, settingsProvider, log = () => {} }) {
    this.store = store;
    this.settingsProvider = settingsProvider; // () => ({ enabled, recallEnabled, context })
    this.log = log;
    this.indexed = new Map();
    this.turnTotals = new Map();
    this.queued = new Set();
    this.running = false;
    this.exhausted = false;
    this.suspendIndexing = false;
    this._idleWaiters = [];
  }

  forget(chatId) {
    this.indexed.delete(chatId);
    this.turnTotals.delete(chatId);
    this.queued.delete(chatId);
  }

  maintainAsync(chatId, compactedThroughMessageId, conf) {
    if (compactedThroughMessageId <= 0 || this.suspendIndexing || !conf.enabled || !conf.recallEnabled) return;
    const done = this.indexed.get(chatId);
    if (done !== undefined && done >= compactedThroughMessageId) return;
    this.queued.add(chatId);
    this.startDrain();
  }

  startDrain() {
    if (this.running) return;
    this.running = true;
    this.exhausted = false;
    setImmediate(() => {
      this.drain().catch(e => {
        this.log('LLM chat recall indexing error: ' + (e && e.message));
      }).finally(() => {
        this.running = false;
        this.notifyIdle();
        if (!this.exhausted && this.queued.size > 0) this.startDrain();
      });
    });
  }

  async drain() {
    let batches = 0;
    while (batches < MAX_BATCHES_PER_RUN) {
      const it = this.queued.values().next();
      if (it.done) break;
      const chatId = it.value;
      this.queued.delete(chatId);
      batches += this.catchUp(chatId);
      if (this.queued.has(chatId)) this.exhausted = true;
      await new Promise(r => setImmediate(r)); // 让出事件循环，不卡代理转发
    }
  }

  catchUp(chatId) {
    let batches = 0, behind = true;
    try {
      const settings = this.settingsProvider();
      const conf = settings && settings.context ? settings.context : settings;
      if (!conf || !conf.enabled || !conf.recallEnabled) {
        this.indexed.delete(chatId);
        return 0;
      }
      while (batches < MAX_BATCHES_PER_CHAT) {
        const cursor = this.store.loadContext(chatId).compactedThroughMessageId;
        let progress = this.store.recallProgress(chatId);
        if (cursor < progress.indexedThroughMessageId || progress.indexVersion !== INDEX_VERSION) {
          this.store.resetRecall(chatId);
          progress = { indexedThroughMessageId: 0, indexVersion: INDEX_VERSION };
        }
        if (cursor <= 0 || progress.indexedThroughMessageId >= cursor) {
          this.indexed.set(chatId, cursor);
          behind = false;
          break;
        }
        const turns = this.store.loadTurns(chatId, progress.indexedThroughMessageId, cursor, conf.indexBatchTurns);
        const through = turns.length === 0 ? cursor : turns[turns.length - 1].assistantMessageId;
        const rows = [];
        for (const turn of turns) {
          for (const p of indexTerms(turn.userText, turn.assistantText, conf.indexMaxTermsPerTurn)) {
            rows.push({ term: p.term, userMessageId: turn.userMessageId, assistantMessageId: turn.assistantMessageId, fieldMask: p.fieldMask, kind: p.kind });
          }
        }
        if (!this.store.indexBatch(chatId, turns, rows, through)) {
          this.indexed.delete(chatId);
          behind = false;
          break;
        }
        batches++;
      }
    } catch (e) {
      this.indexed.delete(chatId);
      behind = false;
      this.log(`LLM chat recall indexing skipped chatId=${chatId} batches=${batches} error=${e && e.name}`);
    }
    if (behind) this.queued.add(chatId);
    return batches;
  }

  notifyIdle() {
    if (this.running || this.queued.size) return;
    const waiters = this._idleWaiters.splice(0);
    for (const w of waiters) w();
  }

  awaitIdle(timeoutMs = 2000) {
    if (!this.running && this.queued.size === 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this._idleWaiters.push(() => { clearTimeout(timer); resolve(true); });
    });
  }

  indexedTurns(chatId, through) {
    const cached = this.turnTotals.get(chatId);
    if (cached && cached[0] === through) return cached[1];
    const count = this.store.countTurns(chatId, through);
    this.turnTotals.set(chatId, [through, count]);
    return count;
  }

  recall(chatId, text, lastUserTurn, snapshot, budget, baseEstimate, conf, onSearching, cost) {
    const NONE = { turns: [], reason: null };
    if (!conf.enabled || !conf.recallEnabled) return NONE;
    const cursor = snapshot.compactedThroughMessageId;
    const allowance = Math.min(Math.min(conf.recallMaxTokens, Math.floor(budget.inputBudgetTokens / 8)), budget.inputBudgetTokens - 1 - baseEstimate);
    const query = withoutTemplate(text, lastUserTurn ? lastUserTurn.userText : null);
    if (cursor <= 0 || allowance <= 0 || isSmallTalk(query[0])) return NONE;
    const tokens = tokenize(query[0], conf.indexMaxQueryChars);
    let terms = queryTerms(tokens, conf.recallMaxQueryTerms);
    if (!terms.length && query[1] != null && hasHistoryIntent(query[0])) {
      terms = queryTerms(query[1], conf.recallMaxQueryTerms, conf.indexMaxQueryChars);
    }
    if (!terms.length) return NONE;

    const deadline = performance.now() + conf.recallTimeoutMillis;
    let found, turns, candidates = [], progress;
    try {
      const done = this.indexed.get(chatId);
      progress = done !== undefined && done >= cursor ? { indexedThroughMessageId: done, indexVersion: INDEX_VERSION } : this.store.recallProgress(chatId);
      if (progress.indexVersion !== INDEX_VERSION) return NONE;
      const through = Math.min(cursor, progress.indexedThroughMessageId);
      if (through <= 0) return NONE;
      onSearching?.();
      found = this.store.findPostings(chatId, terms.map(t => t.text), through, conf.recallCandidateLimit, deadline);
      if (!found.complete) return { turns: [], reason: 'RECALL_TIMEOUT' };
      const scored = scoreGroups(found.groups, tokens.bigrams, this.indexedTurns(chatId, through), conf.recallCandidateLimit);
      if (scored.size === 0) return NONE;
      const rankedCandidates = [...scored.values()].sort((a, b) => b.score - a.score || b.userMessageId - a.userMessageId);
      candidates = rankedCandidates.length > conf.recallCandidateLimit ? rankedCandidates.slice(0, conf.recallCandidateLimit) : rankedCandidates;
      const ids = [];
      for (const c of candidates) ids.push(c.userMessageId, c.assistantMessageId);
      turns = this.store.loadTurnsByIds(chatId, ids);
    } catch (e) {
      this.log(`LLM chat recall skipped chatId=${chatId} error=${e && e.name}`);
      return { turns: [], reason: 'RECALL_UNAVAILABLE' };
    }

    const phrase = canonical(query[0]), phraseLen = Array.from(phrase).length;
    const byId = new Map(turns.map(t => [t.userMessageId, t]));
    const ranked = [];
    for (const c of candidates) {
      const turn = byId.get(c.userMessageId);
      if (!turn || turn.assistantMessageId > cursor) continue;
      c.turn = turn;
      if (phraseLen >= 4 && canonical(turn.userText + '\n' + turn.assistantText).includes(phrase)) c.score += 4;
      ranked.push(c);
    }
    ranked.sort((a, b) => b.score - a.score || b.userMessageId - a.userMessageId);

    const selected = [], seenText = new Set();
    let skippedForBudget = false;
    try {
      for (const c of ranked) {
        const canon = canonical(c.turn.userText + '\n' + c.turn.assistantText);
        if (seenText.has(canon)) continue;
        seenText.add(canon);
        if (selected.length >= conf.recallMaxTurns) break;
        const trial = selected.concat([c.turn]);
        if (cost(trial) - baseEstimate > allowance) { skippedForBudget = true; continue; }
        selected.push(c.turn);
      }
    } catch (e) {
      this.log(`LLM chat recall skipped while sizing chatId=${chatId} error=${e && e.name}`);
      return { turns: [], reason: 'RECALL_UNAVAILABLE' };
    }
    if (!selected.length) return skippedForBudget ? { turns: [], reason: 'RECALL_SKIPPED_BUDGET' } : NONE;
    selected.sort((a, b) => a.userMessageId - b.userMessageId);
    const reason = progress.indexedThroughMessageId < cursor ? 'RECALL_PARTIAL' : null;
    return { turns: selected, reason };
  }
}
