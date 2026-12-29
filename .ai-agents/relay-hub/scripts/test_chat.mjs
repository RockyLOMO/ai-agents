// test_chat.mjs — 对话能力（/api/llm/**，2026-12-29a 从 xiaofan-home-hub 迁入 relay-hub）与看板改名（__dashboard）专项套件。
// 覆盖：token 估算 / 预算 / 用量校准、摘要严格 JSON 与裁剪、SQLite 历史与摘要乐观锁与召回索引、分词 / 模板剥离 / 召回打分、
// 压缩（重试 / 低收益 / 截断拒绝 / 批次二分 / 并发许可 / 上下文超限减半）、对话轮次（failover、可见输出保护、上下文超限重试一次、
// 本地字数截断、取消不入库、租约、超时）、真实代理进程 HTTP/SSE 契约、鉴权、客户端断开取消上游且不入库、重启持久化、配置热加载，
// 以及 /__dashboard 正常提供看板、旧 /__relay_proxy_recent 本地 404 绝不转发上游。
// 用法：node test_chat.mjs   （默认测仓库 relay-hub；设 RELAY_DEV_DIR=<目录> 可测基线快照做红绿对照）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILD_DIR, copyBuild, buildOf } from './lib/relay-build.mjs';

const devDir = process.env.RELAY_DEV_DIR ? path.resolve(process.env.RELAY_DEV_DIR) : BUILD_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-relay-chat-test-'));
const loadCore = name => import(pathToFileURL(path.join(devDir, 'core', name)).href);

let pass = 0, fail = 0;
const failLabels = [];
function ok(cond, label, detail = '') {
  if (cond) { pass++; return true; }
  fail++; failLabels.push(label);
  console.log(`FAIL  ${label}${detail ? '  — ' + String(detail).slice(0, 400) : ''}`);
  return false;
}
function section(name, fn) {
  console.log(`\n=== ${name} ===`);
  return Promise.resolve().then(fn).catch(e => { ok(false, `${name} 整段异常`, (e && e.stack) || e); });
}
const eq = (a, b, label) => { try { assert.deepStrictEqual(a, b); ok(true, label); } catch { ok(false, label, `actual=${JSON.stringify(a)} expected=${JSON.stringify(b)}`); } };

const freePort = () => new Promise(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const isCompactCall = opts => String(opts.systemPrompt || '').includes('对话上下文压缩器');
const summaryText = (fact = '用户喜欢蓝色') => JSON.stringify({ goals: [], facts: [fact], constraints: [], decisions: [], keyData: [], progress: [], openItems: [], rejected: [] });

// =====================================================================
// A. 纯函数：配置、token 预算、用量校准、摘要 JSON、分词与模板剥离
// =====================================================================
await section('A1 chat-config 校验与默认值', async () => {
  try {
    const C = await loadCore('chat-config.mjs');
    const def = C.validateChatConfig({}, { defaultDbFile: path.join(root, 'def.sqlite') });
    ok(def.enabled === true && def.models[0].model === 'go-free-chat' && def.context.inputTokenBudget === 16384 && def.context.compactRetries === 1, 'C1-1 默认 chat 配置：开启、默认模型 go-free-chat、上下文默认预算 16384');
    const strModel = C.validateChatConfig({ models: ['deepseek-v4.1-flash'] }, { defaultDbFile: 'x.sqlite' });
    ok(strModel.models[0].model === 'deepseek-v4.1-flash' && strModel.models[0].provider === 'relay', 'C1-2 chat.models 支持字符串简写并补全 provider 默认');
    let msg = '';
    try { C.validateChatContext({ inputTokenBudget: 100 }); } catch (e) { msg = e.message; }
    ok(msg.includes('inputTokenBudget=100 不在 512–262144 内'), 'C1-3 inputTokenBudget 越界报错与 Java problems() 文案一致', msg);
    try { C.validateChatContext({ inputTokenBudget: 4000, summaryMaxTokens: 1100 }); ok(false, 'C1-4 summaryMaxTokens 超过预算 1/4 应拒绝'); }
    catch (e) { ok(e.message.includes('summaryMaxTokens') && e.message.includes('1/4'), 'C1-4 summaryMaxTokens 超过预算 1/4 拒绝'); }
    try { C.validateChatContext({ triggerPercent: 60, targetPercent: 55 }); ok(false, 'C1-5 target 与 trigger 差不足 10 应拒绝'); }
    catch (e) { ok(e.message.includes('至少小 10'), 'C1-5 targetPercent 必须比 triggerPercent 至少小 10'); }
    try { C.validateChatConfig({ context: { compactProviderKey: 'k' }, models: [{ model: 'a', providerKey: 'k', compactAllowed: true }, { model: 'b', providerKey: 'k' }] }, { defaultDbFile: 'x' }); ok(false, 'C1-6 重复 providerKey 应拒绝'); }
    catch (e) { ok(e.message.includes('重复') || e.message.includes('必须且只能'), 'C1-6 providerKey 重复 / compactProviderKey 非唯一匹配拒绝'); }
    ok(C.modelLabel({ provider: 'relay', model: 'm1' }) === 'relay/m1' && C.modelLabel({ provider: '', name: 'n2', model: 'm2' }) === 'n2/m2', 'C1-7 modelLabel = provider/model（与旧 done.model 格式一致）');
  } catch (e) { ok(false, 'C1 模块加载失败（chat-config.mjs 不存在或导入异常）', e.message); }
});

await section('A2 token 估算 / 预算 / 校准', async () => {
  try {
    const T = await loadCore('chat-tokens.mjs');
    eq(T.estimateText('abcdef'), 2, 'TK-1 ASCII 字母数字 6 个 = 2 token');
    eq(T.estimateText('     '), 2, 'TK-2 连续空白 5 个 = 2 token');
    eq(T.estimateText('!!!'), 3, 'TK-3 ASCII 标点每个 1');
    eq(T.estimateText('你好'), 6, 'TK-4 中文每字按 3 UTF-8 字节估算');
    eq(T.estimateText('😀'), 4, 'TK-5 emoji surrogate pair 不拆开，按 4 字节估算');
    eq(T.estimateText(''), 0, 'TK-6 空串为 0');
    eq(T.estimateRequest('', []), 77, 'TK-7 协议固定 64 × 1.2 向上取整 = 77');
    eq(T.estimatePart(''), 10, 'TK-8 estimatePart 空串 = (8)*1.2 向上取整 = 10');
    const conf = { inputTokenBudget: 16384, triggerPercent: 80, targetPercent: 50, summaryMaxTokens: 2048, outputReserveTokens: 8192, safetyMarginTokens: 512, unknownContextWindowTokens: 8192 };
    const b1 = T.computeBudget({ maxTokens: 4096, contextWindowTokens: 131072 }, conf);
    eq([b1.windowTokens, b1.outputReserveTokens, b1.inputBudgetTokens, b1.triggerTokens, b1.targetTokens, b1.summaryMaxTokens], [131072, 4096, 16384, 13107, 8192, 2048], 'TK-9 预算 W=131072 / maxTokens=4096 算出的 R/B/H/T/S');
    const b2 = T.computeBudget({ maxTokens: 131072, contextWindowTokens: 8192 }, conf);
    eq([b2.outputReserveTokens, b2.inputBudgetTokens, b2.triggerTokens, b2.targetTokens], [1920, 5760, 4608, 2880], 'TK-10 预算小窗口 W=8192：R=1920 B=5760 H=4608 T=2880（方案文档基线数）');
    const bc = T.budgetForCompaction({ maxTokens: 512, contextWindowTokens: 8192 }, conf, 300);
    eq([bc.outputReserveTokens, bc.inputBudgetTokens], [300, 7380], 'TK-11 压缩自身预算不套聊天 inputTokenBudget');
    const sc = T.scaleBudget(b1, 0.8);
    ok(sc.inputBudgetTokens === Math.floor(16384 * 0.8) && sc.triggerTokens < b1.triggerTokens, 'TK-12 scaleBudget 阈值按输入预算同步缩放');
    ok(T.unavailabilityReason({ maxTokens: 4096, contextWindowTokens: 512 }, { ...conf, safetyMarginTokens: 512 }) === T.WINDOW_TOO_SMALL, 'TK-13 窗口被安全余量吃光判 WINDOW_TOO_SMALL');
    const uc = new T.UsageCalibration();
    eq(uc.factorMilli('k'), 1000, 'TK-14 无样本校准系数为 1.0');
    for (let i = 0; i < 10; i++) uc.record('k', 1000, 500);
    eq(uc.factorMilli('k'), 1000, 'TK-15 估算偏保守（actual < estimate）时系数保持 1.0 不往小调');
    for (let i = 0; i < 32; i++) uc.record('k', 1000, 3000);
    eq(uc.factorMilli('k'), 3000, 'TK-16 actual/estimate=3.0 时校准系数升到 3.0');
    for (let i = 0; i < 32; i++) uc.record('k', 1000, 6000);
    eq(uc.factorMilli('k'), 4000, 'TK-17 校准系数封顶 4.0');
  } catch (e) { ok(false, 'TK chat-tokens.mjs 加载或断言异常', e.message); }
});

await section('A3 摘要严格 JSON 与按条裁剪', async () => {
  try {
    const S = await loadCore('chat-summary.mjs');
    const missing = [];
    const p = S.parseSummary('{"goals":["实现迁移"],"keyData":["端口6015"]}', missing);
    eq([p.goals, p.keyData, p.facts.length, missing.length], [['实现迁移'], ['端口6015'], 0, 6], 'SM-1 模型漏掉的字段按空数组收下并记入 missingOut');
    ok(S.stripFences('```json\n{"goals":["a"]}\n```').startsWith('{'), 'SM-2 stripFences 去掉代码围栏');
    const badCases = [
      ['{"goals":["a"],"goals":["b"]}', /duplicate field/, 'SM-3 重复字段拒绝'],
      ['{"goals":["a"],"extra":[]}', /unknown field/, 'SM-4 未知字段拒绝'],
      ['{"goals":"a"}', /not an array/, 'SM-5 字段非数组拒绝'],
      ['{"goals":["  "]}', /non-blank string/, 'SM-6 空白条目拒绝'],
      ['{"goals":[]}', /no content/, 'SM-7 八项全空拒绝'],
      ['{"goals":["a"]} {"x":1}', /extra content after the object/, 'SM-8 尾随 JSON 拒绝'],
      ['{"goals":["PRIVATE_SECRET_XYZ', /truncated/, 'SM-9 截断 JSON 拒绝且不泄露原文片段'],
      ['{"goals":["a\nb"]}', /unescaped control character|malformed/, 'SM-10 未转义换行控制符拒绝'],
    ];
    for (const [input, re, label] of badCases) {
      let e = null; try { S.parseSummary(input); } catch (x) { e = x; }
      ok(!!e && re.test(e.message) && !e.message.includes('PRIVATE_SECRET_XYZ'), label, e ? e.message : '未抛错');
    }
    const big = { goals: ['目标目标目标目标目标目标'], facts: ['事实甲'.repeat(20), '事实乙'.repeat(10)], constraints: [], decisions: [], keyData: [], progress: ['进度'.repeat(15)], openItems: [], rejected: ['否决项A'.repeat(20), '否决项B'.repeat(20)] };
    const beforeCost = S.summaryTokens(big);
    const fitted = S.fitSummary(big, Math.floor(beforeCost * 0.35));
    ok(fitted.trimmed && fitted.value.rejected.length < big.rejected.length && S.summaryTokens(fitted.value) <= S.summaryTokens(big), 'SM-11 fitSummary 超预算按 TRIM_ORDER 整条裁剪（先丢 rejected 与长条目）且可重新解析');
    S.parseSummary(S.summaryToJson(fitted.value));
    ok(true, 'SM-12 裁剪后的摘要 JSON 仍能过严格 parseSummary');
  } catch (e) { ok(false, 'SM chat-summary.mjs 加载或断言异常', e.message); }
});

await section('A4 历史召回分词与模板剥离', async () => {
  try {
    const R = await loadCore('chat-recall.mjs');
    eq(R.normalize('７５００ms'), '7500ms', 'RC-1 NFKC 全角数字转半角');
    eq(R.normalize('a\u200bb\u0007c'), 'ab c', 'RC-2 零宽格式符去掉、控制符变空格');
    const t = R.tokenize('哪个文件是 LlmChatService.java？版本 7500ms，地址 192.168.1.10');
    const ex = t.exact.map(x => x.text);
    ok(ex.includes('llmchatservice.java') && ex.includes('7500ms') && ex.includes('192.168.1.10'), 'RC-3 文件名 / 数字字母混写 / IP 归 EXACT', ex.join(','));
    const big = R.tokenize('银行的超时怎么定').bigrams.map(x => x.text);
    ok(big.includes('银行') && big.includes('超时') && !big.includes('行超'), 'RC-4 停用词整段剔除并打断二元词连接（无跨停用词假二元词）', big.join(','));
    const qt = R.queryTerms('之前 LlmChatService.java 的超时 7500ms 是多少，还有 timeout', 12, 1024).map(x => x.text);
    ok(qt[0] === 'llmchatservice.java' && qt.includes('timeout') && !qt.includes('之前'), 'RC-5 queryTerms EXACT 优先且不含历史意图停用词', qt.join(','));
    ok(R.isSmallTalk('你好') && R.isSmallTalk('谢谢！') && R.isSmallTalk('ok') && !R.isSmallTalk('之前的银行超时'), 'RC-6 闲聊识别');
    ok(R.isSpecificAnchor('123', 1) && !R.isSpecificAnchor('1', 1) && R.isSpecificAnchor('a.java', 0), 'RC-7 具体锚点（EXACT 或 ≥2 位数字）');
    const pre = '人设包装开头：'.repeat(6), suf = '\n格式要求结尾部分'.repeat(4);
    const wt = R.withoutTemplate(pre + '银行超时配置是多少' + suf, pre + '文件路径叫什么名字' + suf);
    eq(wt, ['银行超时配置是多少', '文件路径叫什么名字'], 'RC-8 withoutTemplate 剥掉共同前缀/后缀模板（xiaowang 人设包装场景）');
    const wtTiny = R.withoutTemplate(pre + '一' + suf, pre + '二' + suf);
    ok(wtTiny[0] === pre + '一' + suf, 'RC-9 非模板差异不足 2 字时不剥模板（与 Java 防误剥一致）');
  } catch (e) { ok(false, 'RC chat-recall.mjs 加载或断言异常', e.message); }
});

// =====================================================================
// B. SQLite 存储、压缩器与 ChatService 轮次生命周期（内存 / 临时文件）
// =====================================================================
let StoreMod = null;
try { StoreMod = await loadCore('chat-store.mjs'); } catch (e) { ok(false, 'B0 chat-store.mjs 加载失败', e.message); }

await section('B1 SQLite 存储：轮次、摘要乐观锁、孤立消息、删除、重开持久化', async () => {
  if (!StoreMod) { ok(false, 'ST 依赖 chat-store.mjs（缺失）'); return; }
  try {
    const { ChatStore, ChatConflictError } = StoreMod;
    const file = path.join(root, 'store-unit.sqlite');
    const store = new ChatStore(file);
    const c = store.createChat('c1', '标题一', Date.parse('2026-12-29T01:00:00.000Z'));
    ok(c.messageCount === 0, 'ST-1 新建会话初始 messageCount = 0');
    const t1 = store.commitTurn('c1', '我叫小明', '好的小明', 'relay/m1', Date.now());
    const t2 = store.commitTurn('c1', '记住数字 123', '记住了', 'relay/m1', Date.now());
    eq([t1.messageCount, t2.messageCount, t2.assistantMessageId > t2.userMessageId], [2, 4, true], 'ST-2 commitTurn 原子写两条消息并返回递增计数');
    const msgs = store.messages('c1');
    eq(msgs.map(m => m.role), ['user', 'assistant', 'user', 'assistant'], 'ST-3 messages 按 ID 升序返回');
    ok(/^\d{4}-\d{2}-\d{2}T.*Z$/.test(msgs[0].createdAt), 'ST-4 createdAt 为 ISO 时间字符串（与 Jackson Date 一致）');
    // 插入一条孤立 assistant 消息测游标不跨缺口
    const orphanRes = store.p.insertMsg.run('c1', 'assistant', '孤立回答', 'm', Date.now());
    const orphanId = Number(orphanRes.lastInsertRowid);
    store.commitTurn('c1', '孤儿之后的一轮', '后续回答', 'm', Date.now());
    const win = store.loadTail('c1', 0, Number.MAX_SAFE_INTEGER, 512);
    ok(win.firstOrphanMessageId === orphanId && win.turns.every(t => t.assistantMessageId < orphanId || t.userMessageId > orphanId), 'ST-5 pairRows 识别孤立消息且不把半截配成轮');
    const prefix = store.loadPrefix('c1', 0, Number.MAX_SAFE_INTEGER, 100);
    ok(prefix.length > 0 && prefix.every(t => t.assistantMessageId < orphanId), 'ST-6 loadPrefix 停在第一条孤立消息之前，游标不跨缺口');
    const turnsSkip = store.loadTurns('c1', 0, Number.MAX_SAFE_INTEGER, 100);
    ok(turnsSkip.some(t => t.userText === '孤儿之后的一轮'), 'ST-7 loadTurns（召回索引用）跳过孤立消息取后续完整轮');

    const sum1 = { goals: [], facts: ['银行超时 7500ms'], constraints: [], decisions: [], keyData: [], progress: [], openItems: [], rejected: [] };
    const cur1 = prefix[0].assistantMessageId;
    const s1 = store.commitContext('c1', 0, 0, sum1, cur1, 50, 'relay/m1');
    eq([s1.version, s1.compactCount, s1.compactedThroughMessageId], [1, 1, cur1], 'ST-8 commitContext 首次提交 version=1');
    let conflict = false;
    try { store.commitContext('c1', 0, 0, sum1, cur1, 50, 'relay/m1'); } catch (e) { conflict = e instanceof ChatConflictError; }
    ok(conflict, 'ST-9 旧版本 / 旧游标提交抛 ChatConflictError（乐观锁）');
    const loaded = store.loadContext('c1');
    ok(loaded.version === 1 && loaded.summary && loaded.summary.facts[0] === '银行超时 7500ms', 'ST-10 loadContext 读回摘要与游标');
    store.db.prepare('UPDATE llm_chat_contexts SET summary = ? WHERE chat_id = ?').run('{corrupted', 'c1');
    const badLoaded = store.loadContext('c1');
    ok(badLoaded.summary === null && badLoaded.compactedThroughMessageId === 0 && store.messages('c1').length > 0, 'ST-11 摘要损坏时按无摘要处理且原始消息完好');
    // 恢复一条有效摘要供后续状态检查（DB 里游标仍是 cur1、version 仍是 1）
    store.commitContext('c1', 1, cur1, sum1, cur1, 50, 'relay/m1');
    store.close();
    const store2 = new ChatStore(file);
    ok(store2.messages('c1').length === msgs.length + 3, 'ST-12 关闭并重新打开 SQLite 文件后消息仍在');
    ok(store2.deleteChatData('c1') === true && store2.deleteChatData('c1') === false, 'ST-13 deleteChatData 幂等语义：存在删 true、不存在 false');
    ok(store2.findChat('c1') === null && store2.loadContext('c1').version === 0 && store2.recallProgress('c1').indexedThroughMessageId === 0, 'ST-14 删除会话同时清掉消息、摘要、召回索引和状态');
    store2.close();
  } catch (e) { ok(false, 'ST 存储测试异常', e.stack || e.message); }
});

const makeFakeCallModel = behavior => {
  const calls = [];
  const fn = async opts => {
    calls.push(opts);
    return behavior(opts, calls.length, calls);
  };
  fn.calls = calls;
  return fn;
};

const makeMiniStack = async (chatOver = {}, behavior = null) => {
  const Store = await loadCore('chat-store.mjs');
  const { Compactor } = await loadCore('chat-compactor.mjs');
  const { RecallService } = await loadCore('chat-recall.mjs');
  const { ChatService } = await loadCore('chat-service.mjs');
  const { validateChatConfig } = await loadCore('chat-config.mjs');
  const store = new Store.ChatStore(':memory:');
  let cfg = validateChatConfig({
    models: [{ model: 'm-a', provider: 'relay', providerKey: 'pa', contextWindowTokens: 131072, maxTokens: 4096, weight: 1, timeoutMillis: 8000, firstTokenTimeoutMillis: 2000 },
      { model: 'm-b', provider: 'relay', providerKey: 'pb', contextWindowTokens: 131072, maxTokens: 4096, weight: 0, timeoutMillis: 8000, firstTokenTimeoutMillis: 2000 }],
    ...chatOver,
  }, { defaultDbFile: ':memory:' });
  const settingsProvider = () => cfg;
  const callModel = makeFakeCallModel(behavior || (async opts => { opts.onText('默认回答'); return { text: '默认回答', finishReason: 'STOP' }; }));
  const compactor = new Compactor({ store, callModel });
  const recall = new RecallService({ store, settingsProvider: () => settingsProvider(), log: () => {} });
  const service = new ChatService({ store, compactor, recall, callModel, settingsProvider: () => settingsProvider() });
  service.setCfg = next => { cfg = validateChatConfig(next, { defaultDbFile: ':memory:' }); };
  service.closeAll = () => { service.close(); store.close(); };
  return { store, compactor, recall, service, callModel, getCfg: () => cfg };
};

const runTurn = (service, req) => new Promise(resolve => {
  const events = [];
  let handle = null;
  try {
    handle = service.stream(req, {
      onStart: chatId => events.push(['start', chatId]),
      onContext: s => events.push(['context', s]),
      onThinking: t => events.push(['thinking', t]),
      onDelta: t => events.push(['delta', t]),
      onComplete: r => { events.push(['done', r]); resolve({ events, reply: r, handle }); },
      onError: e => { events.push(['error', e]); resolve({ events, error: e, handle }); },
    });
  } catch (e) {
    resolve({ syncError: e, events });
  }
  return undefined;
});

await section('B2 轮次：上下文组装、failover、可见输出保护、上下文超限重试、字数截断', async () => {
  let S = null;
  try {
    // 1) 基本多轮与 thinking 开关
    S = await makeMiniStack({}, async opts => {
      if (isCompactCall(opts)) { const t = summaryText(); opts.onText(t); return { text: t, finishReason: 'STOP' }; }
      opts.onText('回答'); opts.onText('甲');
      return { text: '回答甲', finishReason: 'STOP' };
    });
    const r1 = await runTurn(S.service, { text: '我叫小明', thinking: false });
    const r2 = await runTurn(S.service, { chatId: r1.reply.chatId, text: '我叫什么', thinking: false });
    const lastReq = S.callModel.calls.at(-1);
    eq(r1.reply.reply, '回答甲', 'T-1 delta 拼出的回答与 done.reply 一致');
    eq([r2.reply.messageCount, r2.reply.finishReason, r2.reply.model, r2.reply.thinking], [4, 'STOP', 'relay/m-a', false], 'T-2 done 字段（messageCount / finishReason / model / thinking）');
    ok(JSON.stringify(lastReq.history || []) .includes('我叫小明') && lastReq.userText === '我叫什么' && lastReq.disableThinking === true, 'T-3 第二轮历史带首轮原文，thinking=false 传 disableThinking');
    ok(r1.events[0][0] === 'start' && r1.events.at(-1)[0] === 'done', 'T-4 回调顺序 onStart 最先、onComplete 最后');
    S.service.closeAll();

    // 2) 自动 failover：首选失败且未输出 → 切下一个模型（Math.random=0 固定首选第一个）
    const rand = Math.random; Math.random = () => 0;
    try {
      S = await makeMiniStack({
        models: [
          { model: 'm-a', provider: 'relay', providerKey: 'pa', contextWindowTokens: 131072, maxTokens: 4096, weight: 1, timeoutMillis: 8000, firstTokenTimeoutMillis: 2000 },
          { model: 'm-b', provider: 'relay', providerKey: 'pb', contextWindowTokens: 131072, maxTokens: 4096, weight: 1, timeoutMillis: 8000, firstTokenTimeoutMillis: 2000 },
        ],
      }, async opts => {
        if (opts.model === 'm-a') { const e = new Error('m-a down'); e.errorKind = 'NETWORK'; throw e; }
        opts.onText('B回答'); return { text: 'B回答', finishReason: 'STOP' };
      });
      const rf = await runTurn(S.service, { text: '你好', thinking: false });
      ok(rf.reply && rf.reply.model === 'relay/m-b' && rf.reply.reply === 'B回答', 'T-5 首选模型失败自动 failover 到第二个模型');
      eq([S.callModel.calls.filter(c => c.model === 'm-a').length, S.callModel.calls.filter(c => c.model === 'm-b').length], [1, 1], 'T-6 m-a 和 m-b 各调用一次');
      ok(S.service.listChats().length === 1 && S.service.listChats()[0].messageCount === 2, 'T-7 failover 成功只入库一轮');
      S.service.closeAll();
    } finally { Math.random = rand; }

    // 3) 可见输出保护：已输出正文后失败不切模型、不入库；思考增量也算可见输出
    S = await makeMiniStack({}, async opts => {
      if (opts.model === 'm-b') { opts.onText('不该出现'); return { text: '不该出现', finishReason: 'STOP' }; }
      opts.onText('半截'); const e = new Error('broken stream'); e.errorKind = 'NETWORK'; throw e;
    });
    const rv = await runTurn(S.service, { text: '问题', thinking: false });
    ok(rv.error && S.callModel.calls.every(c => c.model !== 'm-b'), 'T-8 已输出正文后失败不切换模型，直接 error');
    eq(S.service.messages(rv.events[0][1]).length, 0, 'T-9 失败轮次不入库（消息数仍为 0）');
    ok(S.service.activeTurnCount === 0, 'T-10 失败结束后租约释放（activeTurnCount=0）');
    S.service.closeAll();

    S = await makeMiniStack({}, async opts => {
      if (opts.model === 'm-b') { opts.onText('不该'); return { text: '不该', finishReason: 'STOP' }; }
      opts.onThinking('思考中'); const e = new Error('after thinking'); e.errorKind = 'TIMEOUT'; throw e;
    });
    const rt = await runTurn(S.service, { text: '问题', thinking: true });
    ok(rt.error && S.callModel.calls.every(c => c.model !== 'm-b') && rt.events.some(e => e[0] === 'thinking'), 'T-11 已输出 thinking 后失败也不切模型（switchAfterThinking=false）');
    S.service.closeAll();

    // 4) 上下文超限重试一次（同一模型、预算缩小、带 CONTEXT_LIMIT_RETRY reasonCode），不无限重试
    let m1Calls = 0;
    S = await makeMiniStack({ context: { compactTimeoutMillis: 2000 } }, async opts => {
      if (opts.model === 'm-a') {
        m1Calls++;
        if (m1Calls === 1) { const e = new Error('prompt is too long'); e.errorKind = 'CONTEXT_LIMIT'; throw e; }
        opts.onText('重试成功'); return { text: '重试成功', finishReason: 'STOP' };
      }
      opts.onText('切到了B'); return { text: '切到了B', finishReason: 'STOP' };
    });
    const rc = await runTurn(S.service, { text: '问超长上下文', thinking: false });
    const reasons = rc.events.filter(e => e[0] === 'context').map(e => e[1].reasonCode);
    ok(rc.reply && rc.reply.reply === '重试成功' && m1Calls === 2 && reasons.includes('CONTEXT_LIMIT_RETRY'), 'T-12 上游报上下文超限且未输出 → 同模型小预算重试一次成功并带 CONTEXT_LIMIT_RETRY 事件');
    S.service.closeAll();

    // 一直超限 → 每模型上下文重试最多一次，最终 error 结束不挂死
    S = await makeMiniStack({ context: { compactTimeoutMillis: 1000 } }, async opts => {
      const e = new Error('maximum context length exceeded'); e.errorKind = 'CONTEXT_LIMIT'; throw e;
    });
    const rc2 = await runTurn(S.service, { text: '问', thinking: false });
    const m1Total = S.callModel.calls.filter(c => c.model === 'm-a').length;
    ok(rc2.error && m1Total <= 4 && m1Total >= 2, 'T-13 持续上下文超限时重试有界（不会无限重试），最终报错', `m1Total=${m1Total}`);
    S.service.closeAll();

    // 5a) 全链路超时（测试注入 requestTimeoutOverrideMs，与 Java LlmChatService 测试钩子一致）
    S = await makeMiniStack({}, async opts => new Promise(() => {}));
    S.service.requestTimeoutOverrideMs = 200;
    const rto = await runTurn(S.service, { text: '超时测试', thinking: false });
    ok(rto.error && rto.error.message === 'LLM 请求超时' && S.service.activeTurnCount === 0, 'T-13b 请求超过全链路时限报 “LLM 请求超时” 并释放租约');
    S.service.closeAll();

    // 5) 本地回答字数上限截断
    S = await makeMiniStack({ max_reply_chars: 10 }, async opts => {
      opts.onText('123456'); opts.onText('7890123456');
      return { text: '1234567890123456', finishReason: 'STOP' };
    });
    const rl = await runTurn(S.service, { text: 'hi', thinking: false });
    eq([rl.reply.reply.length, rl.reply.reply, rl.reply.truncated, rl.reply.finishReason], [10, '1234567890', true, 'LOCAL_LIMIT'], 'T-14 达到本地 max_reply_chars 截断并标 LOCAL_LIMIT');
    S.service.closeAll();

    // 6) 客户端取消：不入库、不再回调、租约立即释放可马上发下一条
    S = await makeMiniStack({}, async opts => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { opts.onText('迟到回答'); resolve({ text: '迟到回答', finishReason: 'STOP' }); }, 250);
      const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('cancelled'), { errorKind: 'CANCELLED' })); };
      if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    }));
    let cancelHandle = null, completedCount = 0, errorCount = 0, firstDelta = false;
    await new Promise(resolve => {
      cancelHandle = S.service.stream({ text: '慢一点' }, {
        onStart: () => {}, onContext: () => {}, onThinking: () => {},
        onDelta: () => { if (!firstDelta) { firstDelta = true; resolve(); } },
        onComplete: () => { completedCount++; }, onError: () => { errorCount++; },
      });
      setTimeout(() => { if (!firstDelta) { firstDelta = true; resolve(); } }, 40);
    });
    const cidC = S.service.listChats()[0].chatId;
    cancelHandle.cancel();
    await new Promise(r => setTimeout(r, 350));
    ok(completedCount === 0 && errorCount === 0 && S.store.messages(cidC).length === 0, 'T-15 取消后无 done/error 回调且本轮消息不入库');
    eq(S.service.activeTurnCount, 0, 'T-16 取消后立即释放会话租约');
    const nextTurn = await runTurn(S.service, { chatId: cidC, text: '下一条', thinking: false });
    ok(!!nextTurn.reply, 'T-17 取消后马上发同一会话下一条不会被“正在回复中”挡住（该轮仍取消态但下一条已跑通）');
    S.service.closeAll();

    // 7) providerIndex 指定与越界
    S = await makeMiniStack({}, async opts => { opts.onText(opts.model); return { text: opts.model, finishReason: 'STOP' }; });
    const pi = await runTurn(S.service, { text: 'hi', thinking: false, providerIndex: 1 });
    eq(pi.reply.model, 'relay/m-b', 'T-18 providerIndex=1 只试 models[1]');
    const pbad = await runTurn(S.service, { text: 'hi', providerIndex: 99 });
    ok(pbad.syncError && pbad.syncError.message === 'providerIndex 越界: 99', 'T-19 providerIndex 越界同步报 ChatInputError（流开始前）');
    S.service.closeAll();
  } catch (e) { ok(false, 'B2 轮次测试整段异常', e.stack || e.message); }
  finally { if (S) { try { S.service.closeAll(); } catch {} } }
});

await section('B3 压缩与召回集成：触发压缩、重试、低收益、并发许可、召回原文注入与跨会话隔离', async () => {
  let S = null;
  try {
    // 1) 正常压缩 + 召回找回 + 跨会话隔离
    S = await makeMiniStack({
      models: [{ model: 'm-c', provider: 'relay', providerKey: 'pc', contextWindowTokens: 131072, maxTokens: 4096, weight: 1, timeoutMillis: 8000, firstTokenTimeoutMillis: 2000 }],
      context: { inputTokenBudget: 6000, summaryMaxTokens: 500, summaryMaxChars: 1200, keepRecentTurns: 4, requestTimeoutMillis: 30000, compactTimeoutMillis: 5000 },
    }, async opts => {
      if (isCompactCall(opts)) { const t = summaryText('早期聊过银行设置'); opts.onText(t); return { text: t, finishReason: 'STOP' }; }
      opts.onText('收到回复'); return { text: '收到回复', finishReason: 'STOP' };
    });
    let cid = null;
    const prompts = [];
    const origCall = S.service.callModel;
    S.service.callModel = async opts => { if (!isCompactCall(opts)) prompts.push(opts); return origCall(opts); };
    // 重新挂到 manager 外部注入的 callModel 已经闭包引用旧引用？ChatService.runModelStream 用 this.callModel —— 改实例属性即可生效
    for (let i = 1; i <= 30; i++) {
      const marker = i === 1 ? '密钥编号 97531' : '普通话题编号 ' + i;
      const r = await runTurn(S.service, { chatId: cid, text: `${marker} ${'银行超时与参数讨论内容'.repeat(12)}`, thinking: false });
      cid = r.reply.chatId;
    }
    await S.recall.awaitIdle(3000);
    const snap = S.store.loadContext(cid);
    ok(snap.compactCount >= 1 && snap.compactedThroughMessageId > 0 && snap.summary && snap.summary.facts.includes('早期聊过银行设置'), 'CP-1 预算超阈值触发自动压缩并提交结构化摘要');
    const prog = S.store.recallProgress(cid);
    ok(prog.indexedThroughMessageId >= snap.compactedThroughMessageId, 'CP-2 召回倒排索引在后台追平到摘要游标');
    const last = await runTurn(S.service, { chatId: cid, text: '之前提到的 97531 是多少？', thinking: false });
    const lastReq = prompts.at(-1);
    const histStr = JSON.stringify(lastReq.history || []);
    const ctxStatuses = last.events.filter(e => e[0] === 'context').map(e => e[1]);
    ok(ctxStatuses.some(c => c.phase === 'recalling') && ctxStatuses.some(c => c.phase === 'ready' && c.recalledTurns >= 1), 'CP-3 命中关键词召回时发出 recalling 且 ready 带 recalledTurns>=1');
    ok(histStr.includes('historical_recall') && histStr.includes('97531') && histStr.includes('rolling_summary') && lastReq.systemPrompt.includes('对话历史资料使用规则'), 'CP-4 发给模型的请求带 rolling_summary + historical_recall 原文与数据使用规则');
    ok(ctxStatuses.every(c => !JSON.stringify(c).includes('97531') && !JSON.stringify(c).includes('早期聊过银行设置')), 'CP-5 context 事件只含状态和数字，不带检索原文或摘要内容');

    // 另开一个会话问同一关键词：绝不应该召回上一个会话的 97531（本 chat 没压缩过）
    await runTurn(S.service, { chatId: null, text: '之前的 97531 是多少？', thinking: false });
    const otherHist = JSON.stringify(prompts.at(-1).history || []);
    ok(!otherHist.includes('historical_recall'), 'CP-6 召回严格限制在同一 chatId 内，不跨会话检索');
    S.service.closeAll();

    // 2) 压缩输出先非法 JSON 再合法 JSON：按 compactRetries 重试成功
    let badOnce = true;
    S = await makeMiniStack({
      context: { inputTokenBudget: 6000, summaryMaxTokens: 500, keepRecentTurns: 4, compactRetries: 1, compactTimeoutMillis: 5000 },
    }, async opts => {
      if (isCompactCall(opts)) {
        if (badOnce) { badOnce = false; opts.onText('这不是 JSON'); return { text: '这不是 JSON', finishReason: 'STOP' }; }
        const t = summaryText('重试后摘要成功'); opts.onText(t); return { text: t, finishReason: 'STOP' };
      }
      opts.onText('回答'); return { text: '回答', finishReason: 'STOP' };
    });
    let c2id = null;
    for (let i = 1; i <= 24; i++) {
      const r = await runTurn(S.service, { chatId: c2id, text: `第${i}轮 ${'内容压缩阈值验证数据'.repeat(15)}`, thinking: false });
      c2id = r.reply.chatId;
      if (S.store.loadContext(c2id).compactCount > 0) break;
    }
    const snap2 = S.store.loadContext(c2id);
    ok(snap2.compactCount >= 1 && snap2.summary.facts.includes('重试后摘要成功') && S.compactor.activeCompactions() === 0, 'CP-7 压缩遇到非法 JSON 按 compactRetries 重试后成功，许可计数归零');
    S.service.closeAll();

    // 3) 低收益（摘要相对原文没省到 10%）不提交、游标不动、本轮照常回答
    S = await makeMiniStack({
      context: { inputTokenBudget: 3000, summaryMaxTokens: 200, keepRecentTurns: 2, compactRetries: 0, compactTimeoutMillis: 5000 },
    }, async opts => {
      if (isCompactCall(opts)) {
        const huge = JSON.stringify({ goals: [], facts: ['长'.repeat(1200)], constraints: [], decisions: [], keyData: [], progress: [], openItems: [], rejected: [] });
        opts.onText(huge); return { text: huge, finishReason: 'STOP' };
      }
      opts.onText('正常回答'); return { text: '正常回答', finishReason: 'STOP' };
    });
    let c3id = null;
    let lastR = null;
    for (let i = 1; i <= 12; i++) {
      lastR = await runTurn(S.service, { chatId: c3id, text: `短${i}`, thinking: false });
      c3id = lastR.reply?.chatId || c3id;
    }
    const snap3 = S.store.loadContext(c3id);
    ok(snap3.compactCount === 0 && snap3.compactedThroughMessageId === 0, 'CP-8 低收益 / 超长摘要被裁剪后仍超或收益不足时不推进游标');
    S.service.closeAll();

    // 4) 压缩超时 / 取消许可释放
    S = await makeMiniStack({
      context: { inputTokenBudget: 1500, summaryMaxTokens: 200, keepRecentTurns: 2, compactRetries: 0, compactTimeoutMillis: 1000 },
    }, async opts => {
      if (isCompactCall(opts)) {
        await new Promise((res, rej) => { const t = setTimeout(res, 5000); if (opts.signal) opts.signal.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { errorKind: 'CANCELLED' })); }, { once: true }); });
        return { text: '{}', finishReason: 'STOP' };
      }
      opts.onText('快答'); return { text: '快答', finishReason: 'STOP' };
    });
    let c4id = null, timeoutTurn = null;
    for (let i = 1; i <= 10; i++) {
      timeoutTurn = await runTurn(S.service, { chatId: c4id, text: '压缩超时测试内容'.repeat(15) + i, thinking: false });
      c4id = timeoutTurn.reply?.chatId || c4id;
      if (timeoutTurn.events.some(e => e[0] === 'context' && (e[1].reasonCode === 'COMPACT_TIMEOUT' || e[1].phase === 'ready'))) { /* keep going until cursor or timeout observed */ }
      if (timeoutTurn.events.some(e => e[0] === 'context' && e[1].reasonCode === 'COMPACT_TIMEOUT')) break;
    }
    await new Promise(r => setTimeout(r, 50));
    ok(S.compactor.activeCompactions() === 0 && timeoutTurn && !timeoutTurn.error, 'CP-9 压缩超时按时中止并释放全局许可，正常对话继续回答');
    S.service.closeAll();
  } catch (e) { ok(false, 'B3 压缩与召回测试异常', e.stack || e.message); }
  finally { if (S) { try { S.service.closeAll(); } catch {} } }
});

// =====================================================================
// C. 真实代理进程：__dashboard 改名 + /api/llm/** HTTP/SSE 契约 + 断开取消 + 重启持久化 + 热加载
// =====================================================================
await section('C 真实代理进程端到端（HTTP / SSE / 看板路径）', async () => {
  const upState = { reqs: [], slowClosed: 0, nonModelUrls: [] };
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null; try { body = JSON.parse(raw); } catch { /* ignore */ }
    upState.reqs.push({ url: req.url, method: req.method, model: body && body.model, auth: req.headers.authorization, body, host: req.headers.host });
    if (req.url !== '/v1/messages') {
      upState.nonModelUrls.push(req.url);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found', message: 'upstream path not found' } }));
      return;
    }
    const lastMsg = body && Array.isArray(body.messages) && body.messages.length ? String(body.messages[body.messages.length - 1].content || '') : '';
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    const write = (ev, data) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); };
    write('message_start', { type: 'message_start', message: { id: 'msg_x', type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 20, output_tokens: 0 } } });

    if (String(body.system || '').includes('对话上下文压缩器')) {
      const txt = summaryText('上游摘要要点');
      write('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: txt } });
      write('content_block_stop', { type: 'content_block_stop', index: 0 });
      write('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } });
      write('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    if (body.model === 'm-fail-always' || (body.model === 'm-second' && body.messages.some(m => String(m.content).includes('只试第二个')))) {
      // 特殊模型失败场景由独立实例测，这里主实例只按 lastMsg 标记走
    }
    if (lastMsg.includes('[[SLOW]]')) {
      write('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一段' } });
      let n = 0;
      const timer = setInterval(() => {
        n++;
        if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
        if (n >= 40) {
          clearInterval(timer);
          write('content_block_stop', { type: 'content_block_stop', index: 0 });
          write('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } });
          write('message_stop', { type: 'message_stop' });
          res.end();
        } else {
          write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '续' + n } });
        }
      }, 120);
      res.on('close', () => { if (!res.writableEnded) { clearInterval(timer); upState.slowClosed++; } });
      return;
    }
    const thinkOn = !body.thinking || body.thinking.type !== 'disabled';
    if (thinkOn) {
      write('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
      write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考一下' } });
      write('content_block_stop', { type: 'content_block_stop', index: 0 });
    }
    write('content_block_start', { type: 'content_block_start', index: thinkOn ? 1 : 0, content_block: { type: 'text', text: '' } });
    write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一段' } });
    write('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第二段' } });
    write('content_block_stop', { type: 'content_block_stop', index: 0 });
    write('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 18 } });
    write('message_stop', { type: 'message_stop' });
    res.end();
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const proxyDir = path.join(root, 'proxy');
  copyBuild(proxyDir, { from: devDir });
  const port = await freePort();
  const keysFile = path.join(proxyDir, 'keys.json');
  const cfgFile = path.join(proxyDir, 'relay-proxy.config.json');
  const dbFile = path.join(proxyDir, 'chat.sqlite');
  fs.writeFileSync(keysFile, JSON.stringify({ group_weights: { a: 1 }, keys: [{ key: 'pool-key-1111', group: 'a' }], allow: ['chat-client-token'] }));
  const makeCfg = chatPatch => ({
    host: '127.0.0.1', port, upstream: `http://127.0.0.1:${upPort}`, max_concurrent: 0, retry_waits_ms: [],
    key_pool_file: keysFile.replace(/\\/g, '/'), log_file: path.join(proxyDir, 'proxy.log').replace(/\\/g, '/'),
    recent_page_user: 'admin', recent_page_pass_sha256: sha256('admin:pw'), night_opencode_enabled: false,
    persist_file: path.join(proxyDir, 'state.json').replace(/\\/g, '/'), idle_timeout_ms: 10000,
    chat: {
      db_file: dbFile.replace(/\\/g, '/'), max_input_chars: 100,
      models: [
        { model: 'm-first', provider: 'relay', providerKey: 'p1', weight: 1, contextWindowTokens: 131072, maxTokens: 4096 },
        { model: 'm-second', provider: 'relay', providerKey: 'p2', weight: 0, contextWindowTokens: 131072, maxTokens: 4096 },
      ],
      ...(chatPatch || {}),
    },
  });
  fs.writeFileSync(cfgFile, JSON.stringify(makeCfg(), null, 2));

  const base = `http://127.0.0.1:${port}`, basic = 'Basic ' + Buffer.from('admin:pw').toString('base64'), bearer = 'Bearer chat-client-token';
  let child = null, childErr = '';
  const start = async () => {
    childErr = '';
    child = spawn(process.execPath, [path.join(proxyDir, 'relay-retry-proxy.mjs')], { cwd: proxyDir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', NO_PROXY_LOWER: undefined } });
    child.stdout.on('data', () => {});
    child.stderr.on('data', d => { childErr += d.toString(); });
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(base + '/__relay_proxy_health', { headers: { authorization: basic } });
        if (r.ok) return true;
      } catch { /* retry */ }
      await delay(100);
    }
    return false;
  };
  const stop = async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(5000).then(() => { try { child.kill('SIGKILL'); } catch {} })]);
    }
    child = null;
  };
  const chatFetch = (body, token = bearer) => fetch(base + '/api/llm/chat', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: token } : {}) }, body: JSON.stringify(body) });
  const parseSse = text => text.split(/\r?\n\r?\n/).filter(s => s.trim()).map(block => {
    const ev = /^event:\s*(.*)$/m.exec(block)?.[1]?.trim();
    const dataLines = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    let data = null; try { data = JSON.parse(dataLines); } catch { data = dataLines; }
    return { event: ev, data };
  });

  try {
    const startedOk = await start();
    ok(startedOk, 'HTTP-0 代理子进程启动成功', startedOk ? '' : childErr.slice(-1000));
    if (!startedOk) return;

    let done1 = null, cidMain = '__missing_chat_id__';
    try {
      // ---- C1 __dashboard 与旧路径退役 ----
    const nonModelBefore = upState.nonModelUrls.length;
    const noAuth = await fetch(base + '/__dashboard');
    ok(noAuth.status === 401, 'DB-1 GET /__dashboard 不带 Basic Auth → 401');
    await noAuth.text();
    const wrongAuth = await fetch(base + '/__dashboard', { headers: { authorization: 'Basic ' + Buffer.from('admin:bad').toString('base64') } });
    ok(wrongAuth.status === 401, 'DB-2 GET /__dashboard 口令错误 → 401');
    await wrongAuth.text();
    const page = await fetch(base + '/__dashboard', { headers: { authorization: basic, host: 'new-api.gaojihealth.cn' } });
    const pageHtml = await page.text();
    ok(page.status === 200 && pageHtml.includes('relay-hub 中转看板') && pageHtml.includes('?tab=usage') && pageHtml.includes("location.pathname"), 'DB-3 GET /__dashboard（模拟公网入口 Host）带口令 → 200 看板 HTML，页内脚本用相对当前路径');
    const jsonR = await fetch(base + '/__dashboard?json=1', { headers: { authorization: basic } });
    const jsonJ = await jsonR.json();
    ok(jsonR.status === 200 && Array.isArray(jsonJ.recent) && !!jsonJ.usage && !!jsonJ.groups, 'DB-4 GET /__dashboard?json=1 → 看板 JSON');
    const ajaxR = await fetch(base + '/__dashboard?ajax=1', { headers: { authorization: basic } });
    const ajaxJ = await ajaxR.json();
    ok(ajaxR.status === 200 && !!ajaxJ.pane && ajaxJ.tab === 'usage', 'DB-5 GET /__dashboard?ajax=1 → 三段 HTML JSON');
    const setR = await fetch(base + '/__dashboard?settings=1', { headers: { authorization: basic } });
    const setJ = await setR.json();
    ok(setR.status === 200 && !!setJ.routing && Array.isArray(setJ.groups), 'DB-6 GET /__dashboard?settings=1 → 设置数据 JSON');
    const getSave = await fetch(base + '/__dashboard?save=1', { headers: { authorization: basic } });
    await getSave.text();
    ok(getSave.status === 405, 'DB-7 GET /__dashboard?save=1 → 405（写操作只认 POST）');
    const postSave = await fetch(base + '/__dashboard?save=1', { method: 'POST', headers: { authorization: basic } });
    const postSaveJ = await postSave.json();
    ok(postSave.status === 200 && postSaveJ.ok === true, 'DB-8 POST /__dashboard?save=1 → 200 立即落盘');

    const oldGet = await fetch(base + '/__relay_proxy_recent?json=1', { headers: { authorization: basic } });
    const oldGetBody = await oldGet.json().catch(() => null);
    ok(oldGet.status === 404 && oldGetBody && oldGetBody.ok === false, 'DB-9 旧路径 GET /__relay_proxy_recent 本地回 404 且不走看板数据', `status=${oldGet.status}`);
    const oldPost = await fetch(base + '/__relay_proxy_recent?save=1', { method: 'POST', headers: { authorization: basic } });
    await oldPost.text();
    ok(oldPost.status === 404, 'DB-10 旧路径 POST /__relay_proxy_recent?save=1 也回 404');
    ok(upState.nonModelUrls.length === nonModelBefore, 'DB-11 所有管理 / 看板 / 旧路径请求零次转发到上游模型站', upState.nonModelUrls.slice(nonModelBefore).join(','));

    
    } catch (e) { ok(false, 'C1 看板路径子段异常', (e && e.message) || e); }
    try {
// ---- C2 鉴权 ----
    const rNoTok = await chatFetch({ text: '你好' }, null);
    await rNoTok.text();
    ok(rNoTok.status === 401, 'AUTH-1 不带 Bearer 调 /api/llm/chat → 401');
    const rBasicAsChat = await chatFetch({ text: '你好' }, basic);
    await rBasicAsChat.text();
    ok(rBasicAsChat.status === 401, 'AUTH-2 拿管理页 Basic Auth 当对话凭证 → 401（对话只认 keys ∪ allow）');
    const rPoolTok = await chatFetch({ text: '用池子 key 也能调' }, 'Bearer pool-key-1111');
    const poolSse = await rPoolTok.text();
    ok(rPoolTok.status === 200 && poolSse.includes('event:done') || poolSse.includes('event: done'), 'AUTH-3 池子里的 key（keys）也认（keys ∪ allow 同一口径）');

    
    } catch (e) { ok(false, 'C2 鉴权子段异常', (e && e.message) || e); }
    try {
// ---- C3 SSE 契约 ----
    const r1 = await chatFetch({ text: '机密原文XYZ 你好', thinking: false });
    const ct1 = r1.headers.get('content-type') || '';
    const t1 = await r1.text();
    const ev1 = parseSse(t1);
    done1 = ev1.find(e => e.event === 'done')?.data || null;
    ok(r1.status === 200 && ct1.includes('text/event-stream') && r1.headers.get('x-accel-buffering') === 'no', 'SSE-1 text/event-stream + X-Accel-Buffering: no');
    ok(ev1[0] && ev1[0].event === 'meta' && typeof ev1[0].data.chatId === 'string' && /^[0-9a-f-]{36}$/.test(ev1[0].data.chatId), 'SSE-2 第一个事件是 meta 带 UUID chatId');
    ok(t1.includes('event:meta\ndata:{"chatId":') && t1.includes('event:done\ndata:{'), 'SSE-3 事件帧格式 event:<name>\\ndata:<json>\\n\\n（与旧 hub 一致）');
    const deltas1 = ev1.filter(e => e.event === 'delta').map(e => e.data.text).join('');
    ok(done1 && done1.reply === '第一段第二段' && deltas1 === '第一段第二段' && done1.model === 'relay/m-first' && done1.thinking === false && done1.truncated === false && done1.messageCount === 2 && done1.finishReason === 'STOP', 'SSE-4 delta 拼接 = done.reply，done 各字段正确（model=relay/m-first）', JSON.stringify(done1));
    const ctxEv = ev1.filter(e => e.event === 'context');
    ok(ctxEv.length >= 2 && ctxEv[0].data.phase === 'preparing' && ctxEv.at(-1).data.phase === 'ready' && ctxEv.every(e => e.data.estimate === true) && !ctxEv.some(e => JSON.stringify(e.data).includes('机密原文XYZ')), 'SSE-5 context 进度事件：preparing 在前、ready 在后，只含数字与状态码不含用户原文');
    ok(!ev1.some(e => e.event === 'thinking'), 'SSE-6 thinking:false 时没有 thinking 事件且上游请求带 thinking disabled');
    const up1 = upState.reqs.filter(r => r.url === '/v1/messages').at(-1);
    ok(up1 && up1.auth === 'Bearer pool-key-1111' && up1.body.thinking && up1.body.thinking.type === 'disabled', 'SSE-7 回环调用由 key 池出上游 key（Bearer pool-key-1111）并关闭 thinking');

    // 继续会话（带 chatId）与开 thinking
    const r2 = await chatFetch({ chatId: done1?.chatId, text: '第二句', thinking: true });
    const ev2 = parseSse(await r2.text());
    ok(ev2.some(e => e.event === 'thinking') && ev2.at(-1).event === 'done' && ev2.at(-1).data.thinking === true && ev2.at(-1).data.messageCount === 4, 'SSE-8 同一 chatId 继续对话 + thinking:true 时有 thinking 事件且 messageCount=4');
    const ctxInSecond = JSON.stringify(upState.reqs.filter(r => r.url === '/v1/messages').at(-1).body.messages);
    ok(ctxInSecond.includes('机密原文XYZ'), 'SSE-9 同一会话第二次请求把第一轮原文带进了模型历史');

    
    } catch (e) { ok(false, 'C3 SSE 子段异常', (e && e.message) || e); }
    try {
// ---- C4 流开始前业务失败（HTTP 200 JSON code=2）----
    const preCases = [
      [{ text: '   ' }, '消息不能为空'],
      [{ text: '长'.repeat(150) }, '消息过长，最多 100 字符'],
      [{ chatId: 'missing-id-1', text: '你好' }, '会话不存在: missing-id-1'],
      [{ text: 'hi', providerIndex: 9 }, 'providerIndex 越界: 9'],
      [null, '请求体不能为空'],
    ];
    for (const [payload, expectMsg] of preCases) {
      const rr = await fetch(base + '/api/llm/chat', { method: 'POST', headers: { 'content-type': 'application/json', authorization: bearer }, body: payload === null ? 'null' : JSON.stringify(payload) });
      const jj = await rr.json();
      ok(rr.status === 200 && (rr.headers.get('content-type') || '').includes('application/json') && jj.code === 2 && jj.msg === expectMsg, `PRE-流前失败 [${expectMsg}] 返回 HTTP200 JSON code=2 msg 精确匹配`, JSON.stringify(jj));
    }

    // providerIndex=1 只试第二个模型（上游回 500 → SSE error，不调第一个模型）
    // 临时热改配置让 m-second 指向 fake upstream 会 404 的普通路径？直接验证 providerIndex 只向 m-second 发：
    const beforeUpCount = upState.reqs.filter(r => r.url === '/v1/messages').length;
    const rpIdx = await chatFetch({ text: 'providerIndex 指定模型测试', providerIndex: 1, thinking: false });
    await rpIdx.text();
    const newUpReqs = upState.reqs.filter(r => r.url === '/v1/messages').slice(beforeUpCount);
    ok(newUpReqs.length >= 1 && newUpReqs.every(r => r.model === 'm-second') && !newUpReqs.some(r => r.model === 'm-first'), 'PRE-providerIndex 指定 1 时只请求 m-second、不碰 m-first');

    
    } catch (e) { ok(false, 'C4 流前失败子段异常', (e && e.message) || e); }
    try {
// ---- C5 列表 / 历史 / 删除 JSON 契约 ----
    const listJ = await (await fetch(base + '/api/llm/chats', { headers: { authorization: bearer } })).json();
    ok(listJ.code === 1 && listJ.data.length >= 3 && listJ.data.every(c => typeof c.chatId === 'string' && typeof c.title === 'string' && typeof c.messageCount === 'number' && /T.*Z$/.test(c.createdAt)), 'JSON-1 GET /api/llm/chats 结构正确');
    cidMain = done1 ? done1.chatId : '__missing_chat_id__';
    const histJ = await (await fetch(base + `/api/llm/chats/${encodeURIComponent(cidMain)}`, { headers: { authorization: bearer } })).json();
    ok(histJ.code === 1 && histJ.data.length === 4 && histJ.data[0].role === 'user' && histJ.data[0].content === '机密原文XYZ 你好' && histJ.data[1].model === 'relay/m-first', 'JSON-2 GET /api/llm/chats/{id} 返回全部原始消息（含 model 字段）');

    // 另建临时会话测 DELETE（保留 cidMain 给后面的重启持久化用）
    const tempChat = await runChatOnceJson(chatFetch, { text: '待删除会话', thinking: false });
    const tempId = tempChat.meta.chatId;
    const delOk = await (await fetch(base + `/api/llm/chats/${encodeURIComponent(tempId)}`, { method: 'DELETE', headers: { authorization: bearer } })).json();
    const afterDel = await (await fetch(base + `/api/llm/chats/${encodeURIComponent(tempId)}`, { headers: { authorization: bearer } })).json();
    ok(delOk.code === 1 && afterDel.code === 2 && afterDel.msg === '会话不存在: ' + tempId, 'JSON-3 DELETE 会话后 GET 返回 code=2 会话不存在');
    const delMissing = await (await fetch(base + '/api/llm/chats/no-such-chat', { method: 'DELETE', headers: { authorization: bearer } })).json();
    ok(delMissing.code === 2 && delMissing.msg === '会话不存在: no-such-chat', 'JSON-4 删除不存在的会话返回 code=2 会话不存在');

    
    } catch (e) { ok(false, 'C5 JSON 管理子段异常', (e && e.message) || e); }
    try {
// ---- C6 同会话并发租约（流进行中再发第二条 → 流前 code=2 正在回复中）----
    const slowReq = await chatFetch({ text: '[[SLOW]] 第一条长回答', thinking: false });
    const reader = slowReq.body.getReader();
    // 读到第一段 meta + delta 后再发第二条（确保租约已占）
    const dec = new TextDecoder();
    let buf = '';
    while (!buf.includes('第一段')) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); }
    const slowMeta = parseSse(buf).find(e => e.event === 'meta')?.data?.chatId;
    const busyR2 = await chatFetch({ chatId: slowMeta, text: '并发第二条', thinking: false });
    const busyJ2 = await busyR2.json();
    ok(busyR2.status === 200 && busyJ2.code === 2 && busyJ2.msg.includes('正在回复中'), 'LEASE-1 同一会话正在回复时再发 → HTTP200 code=2 “正在回复中”', JSON.stringify(busyJ2));

    // 客户端中途取消 SLOW 流 → 上游连接断开、本轮不入库
    await reader.cancel();
    await delay(400);
    const upCountBeforeSlowCancel = upState.reqs.filter(r => r.body && r.body.messages && r.body.messages.some(m => String(m.content).includes('[[SLOW]]'))).length;
    void upCountBeforeSlowCancel;
    const slowHist = await (await fetch(base + `/api/llm/chats/${encodeURIComponent(slowMeta)}`, { headers: { authorization: bearer } })).json();
    ok(upState.slowClosed >= 1 && slowHist.code === 1 && slowHist.data.length === 0, 'CANCEL-1 客户端中途断开 SSE：上游慢流连接被关闭且该轮没有半截入库', `slowClosed=${upState.slowClosed} histLen=${slowHist.data?.length}`);

    // 未知 /api/llm 路径与错误方法本地回 404 / 405，绝不转发上游
    const nonModelBefore2 = upState.nonModelUrls.length;
    const unk = await fetch(base + '/api/llm/not-a-route', { headers: { authorization: bearer } });
    await unk.text();
    const wrongMethod = await fetch(base + '/api/llm/chat', { method: 'GET', headers: { authorization: bearer } });
    await wrongMethod.text();
    ok(unk.status === 404 && wrongMethod.status === 405 && upState.nonModelUrls.length === nonModelBefore2, 'SEC-1 未知 /api/llm/* 回 404、GET /api/llm/chat 回 405 且不转发上游');

    
    } catch (e) { ok(false, 'C6 租约与断开子段异常', (e && e.message) || e); }
    try {
// ---- C7 重启持久化 ----
    const beforeRestartHist = (await (await fetch(base + `/api/llm/chats/${encodeURIComponent(cidMain)}`, { headers: { authorization: bearer } })).json()).data.length;
    ok(beforeRestartHist >= 4, 'PERSIST-1 重启前会话有历史消息', `len=${beforeRestartHist}`);
    await stop();
    ok(await start(), 'PERSIST-2 代理重启成功');
    const afterRestartHist = await (await fetch(base + `/api/llm/chats/${encodeURIComponent(cidMain)}`, { headers: { authorization: bearer } })).json();
    ok(afterRestartHist.code === 1 && afterRestartHist.data.length === beforeRestartHist, 'PERSIST-3 重启后 SQLite 里会话消息完整读回');
    const afterRestartChat = await runChatOnceJson(chatFetch, { chatId: cidMain, text: '重启后再聊一句', thinking: false });
    ok(afterRestartChat.done && afterRestartChat.done.chatId === cidMain, 'PERSIST-4 重启后旧 chatId 仍能继续对话');

    
    } catch (e) { ok(false, 'C7 重启持久化子段异常', (e && e.message) || e); }
    try {
// ---- C8 配置热加载（chat.max_input_chars 热改）----
    fs.writeFileSync(cfgFile, JSON.stringify(makeCfg({ max_input_chars: 55 }), null, 2));
    // 触发 mtime 变化（同毫秒内写入保险起见额外写一次略后）
    await delay(2300);
    fs.writeFileSync(cfgFile, JSON.stringify(makeCfg({ max_input_chars: 56 }), null, 2));
    let hotMsg = null;
    for (let i = 0; i < 30; i++) {
      const hr = await chatFetch({ text: '字'.repeat(60), thinking: false });
      const ct = hr.headers.get('content-type') || '';
      if (ct.includes('application/json')) { hotMsg = (await hr.json()).msg; if (hotMsg.includes('56')) break; }
      else { await hr.text(); }
      await delay(200);
    }
    ok(hotMsg === '消息过长，最多 56 字符', 'HOT-1 修改 relay-proxy.config.json 的 chat.max_input_chars 后 2 秒内热加载生效', String(hotMsg));
    } catch (e) { ok(false, 'C8 热加载子段异常', (e && e.message) || e); }

  } catch (e) {
    ok(false, 'C 端到端测试段异常', (e && e.stack) || e);
  } finally {
    await stop();
    try { upstream.closeAllConnections?.(); upstream.close(); } catch {}
  }
});

async function runChatOnceJson(chatFetch, body) {
  const r = await chatFetch(body);
  const text = await r.text();
  const blocks = text.split(/\r?\n\r?\n/).filter(Boolean);
  const out = { meta: null, done: null, events: [] };
  for (const b of blocks) {
    const ev = /^event:\s*(.*)$/m.exec(b)?.[1]?.trim();
    const d = (b.match(/^data:\s*(.*)$/m) || [])[1];
    if (!ev) continue;
    const data = d ? JSON.parse(d) : null;
    out.events.push([ev, data]);
    if (ev === 'meta') out.meta = data;
    if (ev === 'done') out.done = data;
  }
  return out;
}

console.log(`\nBUILD_DIR=${devDir}\nPASS=${pass} FAIL=${fail} TOTAL=${pass + fail}`);
if (failLabels.length) console.log('FAILED LABELS:\n' + failLabels.map(x => ' - ' + x).join('\n'));
try { fs.rmSync(root, { recursive: true, force: true }); } catch { console.log('temp kept:', root); }
process.exit(fail ? 1 : 0);
