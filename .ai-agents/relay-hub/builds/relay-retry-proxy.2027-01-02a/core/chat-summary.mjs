// chat-summary.mjs — 滚动摘要（formatVersion = 1）的严格 JSON 解析、序列化与超预算按条裁剪。
// 移植自 LlmChatSummary：未知字段 / 重复字段 / 尾随内容 / 非字符串项 / 空白项 / 八项全空一律拒绝；
// 模型没写的字段按空数组收下（2026-12-11 线上 glm-5.3-flash 会漏字段）。错误信息只含固定类别和位置，不回显摘要原文。

import { estimatePart } from './chat-tokens.mjs';

export const SUMMARY_FIELDS = Object.freeze(['goals', 'facts', 'constraints', 'decisions', 'keyData', 'progress', 'openItems', 'rejected']);
// 超预算时先丢哪个字段的条目（SUMMARY_FIELDS 下标）：被否决的、进度、待办、决策、目标、约束、事实、关键数据
const TRIM_ORDER = Object.freeze([7, 5, 6, 3, 0, 2, 1, 4]);

/** 最小递归下降 JSON 解析器：检测重复键、尾随 token、未转义控制符、EOF 截断，并给出 line/column（不带原文） */
function parseStrict(text) {
  let pos = 0, line = 1, col = 1;
  const err = kind => { const e = new Error(kind); e.jsonProblem = kind; e.line = line; e.col = col; throw e; };
  const step = () => { const ch = text[pos++]; if (ch === '\n') { line++; col = 1; } else col++; return ch; };
  const peek = () => text[pos];
  const ws = () => { while (pos < text.length) { const c = text.charCodeAt(pos); if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) step(); else break; } };

  function parseValue(depth) {
    if (depth > 64) err('too deep');
    ws();
    if (pos >= text.length) err('truncated');
    const c = peek();
    if (c === '{') {
      step(); ws();
      const out = Object.create(null);
      if (peek() === '}') { step(); return out; }
      for (;;) {
        ws();
        if (pos >= text.length) err('truncated');
        if (peek() !== '"') err('malformed');
        const key = parseString();
        ws();
        if (peek() !== ':') { if (pos >= text.length) err('truncated'); err('malformed'); }
        step();
        const val = parseValue(depth + 1);
        if (Object.hasOwn(out, key)) err('duplicate field');
        out[key] = val;
        ws();
        if (pos >= text.length) err('truncated');
        if (peek() === ',') { step(); continue; }
        if (peek() === '}') { step(); return out; }
        err('malformed');
      }
    }
    if (c === '[') {
      step(); ws();
      const arr = [];
      if (peek() === ']') { step(); return arr; }
      for (;;) {
        arr.push(parseValue(depth + 1));
        ws();
        if (pos >= text.length) err('truncated');
        if (peek() === ',') { step(); continue; }
        if (peek() === ']') { step(); return arr; }
        err('malformed');
      }
    }
    if (c === '"') return parseString();
    if (text.startsWith('true', pos)) { for (let i = 0; i < 4; i++) step(); return true; }
    if (text.startsWith('false', pos)) { for (let i = 0; i < 5; i++) step(); return false; }
    if (text.startsWith('null', pos)) { for (let i = 0; i < 4; i++) step(); return null; }
    if (c === '-' || (c >= '0' && c <= '9')) {
      const start = pos;
      if (peek() === '-') step();
      while (pos < text.length && text[pos] >= '0' && text[pos] <= '9') step();
      if (pos < text.length && text[pos] === '.') { step(); while (pos < text.length && text[pos] >= '0' && text[pos] <= '9') step(); }
      if (pos < text.length && (text[pos] === 'e' || text[pos] === 'E')) { step(); if (text[pos] === '+' || text[pos] === '-') step(); while (pos < text.length && text[pos] >= '0' && text[pos] <= '9') step(); }
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text.slice(start, pos))) err('malformed');
      return Number(text.slice(start, pos));
    }
    err('malformed');
  }

  function parseString() {
    step(); // 跳过起始引号
    let s = '';
    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (code === 0x22) { step(); return s; }
      if (code < 0x20) err('unescaped control character');
      if (code === 0x5c) {
        step();
        if (pos >= text.length) err('truncated');
        const esc = step();
        if (esc === '"' || esc === '\\' || esc === '/') s += esc;
        else if (esc === 'b') s += '\b';
        else if (esc === 'f') s += '\f';
        else if (esc === 'n') s += '\n';
        else if (esc === 'r') s += '\r';
        else if (esc === 't') s += '\t';
        else if (esc === 'u') {
          let hex = '';
          for (let i = 0; i < 4; i++) {
            if (pos >= text.length) err('truncated');
            const h = text[pos];
            if (!/[0-9a-fA-F]/.test(h)) err('malformed');
            hex += h; step();
          }
          s += String.fromCharCode(parseInt(hex, 16));
        } else err('malformed');
      } else {
        s += text[pos]; step();
      }
    }
    err('truncated');
  }

  ws();
  if (pos >= text.length) err('truncated');
  const root = parseValue(0);
  ws();
  if (pos < text.length) err('extra content after the object');
  return root;
}

/** 解析压缩模型输出；missingOut 不为 null 时收集被补成空数组的字段名。不合规抛 Error（中文/英文固定类别，无原文） */
export function parseSummary(json, missingOut = null) {
  if (typeof json !== 'string' || json.trim() === '') throw new Error('empty summary');
  let root;
  try {
    root = parseStrict(json);
  } catch (e) {
    const kind = e && e.jsonProblem ? e.jsonProblem : 'malformed';
    const at = e && e.line ? ` at line ${e.line} column ${e.col}` : '';
    throw new Error(`summary is not valid json: ${kind}${at}`);
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('summary is not a JSON object');
  const names = Object.keys(root);
  let present = 0;
  for (const name of SUMMARY_FIELDS) if (Object.hasOwn(root, name)) present++;
  if (present !== names.length) throw new Error(`summary has ${names.length - present} unknown field(s)`);

  const fields = [];
  let items = 0;
  for (const name of SUMMARY_FIELDS) {
    const arr = root[name];
    if (arr === undefined) {
      missingOut?.push(name);
      fields.push([]);
      continue;
    }
    if (!Array.isArray(arr)) throw new Error('summary field is not an array: ' + name);
    const values = [];
    for (const item of arr) {
      if (typeof item !== 'string' || item.trim() === '') throw new Error('summary item is not a non-blank string: ' + name);
      values.push(item);
    }
    items += values.length;
    fields.push(values);
  }
  if (items === 0) throw new Error('summary has no content');
  return summaryFromFields(fields);
}

export function summaryFromFields(lists) {
  const s = {};
  for (let i = 0; i < SUMMARY_FIELDS.length; i++) s[SUMMARY_FIELDS[i]] = lists[i].slice();
  return s;
}

export const summaryToJson = summary => {
  const ordered = {};
  for (const f of SUMMARY_FIELDS) ordered[f] = summary[f] || [];
  return JSON.stringify(ordered, null, 2);
};

export const summaryCodePoints = summary => {
  let total = 0;
  for (const f of SUMMARY_FIELDS) for (const item of summary[f] || []) total += Array.from(item).length;
  return total;
};

export const summaryTokens = summary => estimatePart(summaryToJson(summary));

/** 超预算时整条丢、不截字符串：先丢最不要紧的字段、同字段长的先丢（一样长取靠后的）；两轮 keep=1 / keep=0 */
export function fitSummary(summary, cap, cost = summaryTokens) {
  if (cost(summary) <= cap) return { value: summary, trimmed: false };
  const lists = SUMMARY_FIELDS.map(f => (summary[f] || []).slice());
  let items = lists.reduce((n, l) => n + l.length, 0);
  let candidate = summaryFromFields(lists);
  for (const keep of [1, 0]) {
    for (const field of TRIM_ORDER) {
      const values = lists[field];
      while (values.length > keep && items > 1) {
        values.splice(longestIndex(values), 1);
        items--;
        candidate = summaryFromFields(lists);
        if (cost(candidate) <= cap) return { value: candidate, trimmed: true };
      }
    }
  }
  return { value: candidate, trimmed: true };
}

function longestIndex(values) {
  let index = 0;
  for (let i = 1; i < values.length; i++) {
    if (Array.from(values[i]).length >= Array.from(values[index]).length) index = i;
  }
  return index;
}

/** 模型有时用 Markdown 代码围栏把 JSON 包起来；只去掉这一层包裹 */
export function stripFences(text) {
  if (!text || typeof text !== 'string') return '';
  let trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    const firstBreak = trimmed.indexOf('\n');
    if (firstBreak > 0) trimmed = trimmed.slice(firstBreak + 1).trim();
    if (trimmed.endsWith('```')) trimmed = trimmed.slice(0, trimmed.length - 3).trim();
  }
  return trimmed;
}
