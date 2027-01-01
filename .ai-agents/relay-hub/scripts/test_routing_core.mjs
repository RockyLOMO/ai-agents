// test_routing_core.mjs — 核心模块的单测（不起代理，直接 import core/*.mjs）+ 结构 / 构建清单检查。
// 覆盖实施计划 §3 的八个模块与 §10 的验收：R20（构建清单 / 复制 / 校验、旧 16h 单文件 build 能独立启动）、R22（模块边界与依赖）、R27（代码结构：核心模块不含模型 / 时段策略，入口没有写死的供应商分支）、
// 以及各模块的纯函数行为：ModelRouter（历史检查、跨模型校验、规则编译与优先级、夜间宽限 / 恢复）、ProviderRouter（候选展开、夜间准入）、
// KeyPool（稳定 ID、冷却迁移、选择、回探、额度证据）、SessionStore（上限 / 淘汰 / CAS / 夜间迁移）、Telemetry（Float64 大数、稀疏快照、读回）、
// ProviderAdapter（请求体、认证头、分类、usage、SSE 解码）、ConfigStore（校验 / 命令行 / 热加载 / 原子写）、Transport（过滤头、预算、并发槽、有界读）。
// 用法：node test_routing_core.mjs（几秒钟；临时目录在 %TEMP%\ai\<当天>\relay-core-unit 下，全过才清掉）。不连任何真实服务、不调用任何生产 key。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PassThrough, Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ADMIN_AUTH, adminConfig, call, freePort, health, readBody, sandbox, serve, startProxy, tally, FRESH, LOOP_OPEN, LOOP_DONE, IMAGE, THINKING, text } from './lib/relay-test-kit.mjs';
import { BUILD_DIR, ENTRY, buildFiles, buildOf, buildManifest, verifyBuild, copyBuild } from './lib/relay-build.mjs';
import * as MR from '../../../relay-hub/core/model-router.mjs';
import * as PR from '../../../relay-hub/core/provider-router.mjs';
import * as KP from '../../../relay-hub/core/key-pool.mjs';
import * as SS from '../../../relay-hub/core/session-store.mjs';
import * as TE from '../../../relay-hub/core/telemetry.mjs';
import * as PA from '../../../relay-hub/core/provider-adapter.mjs';
import * as CS from '../../../relay-hub/core/config-store.mjs';
import * as GF from '../../../relay-hub/core/go-free-pool.mjs';
import * as TR from '../../../relay-hub/core/transport.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const CORE = ["chat-compactor.mjs","chat-config.mjs","chat-context.mjs","chat-http.mjs","chat-recall.mjs","chat-service.mjs","chat-store.mjs","chat-summary.mjs","chat-tokens.mjs","chat-upstream.mjs","config-store.mjs","go-free-pool.mjs","key-pool.mjs","model-router.mjs","provider-adapter.mjs","provider-router.mjs","session-store.mjs","telemetry.mjs","transport.mjs"];
const FLASH = MR.FLASH, GLM = MR.GLM;
const T = tally(); let N = 0;
const ok = (c, what) => { N++; T.ok(!!c, what); };
const eq = (a, b, what) => { N++; T.eq(a, b, what); };
const throws = (fn, re, what) => { N++; let e = null; try { fn(); } catch (x) { e = x; } assert.ok(e, what + '（应当抛错）'); if (re) assert.match(String(e.message), re, what); };
const at = (hm, day = 17) => Date.parse(`2026-12-${String(day).padStart(2, '0')}T${hm}+08:00`);   // 北京时间
const bodyOf = (messages, extra = {}) => ({ model: GLM, max_tokens: 256, messages, ...extra });
const sseText = (...evs) => evs.map(([ev, data]) => `event: ${ev}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
const hot = (over = {}) => ({ KEY_PICK: 'session-sticky', KEY_HOLD_MS: 300000, PROBE_MS: 30000, KEY_PROBES: 6, KEY_PROBE_BUDGET_MS: 8000, FB_COOLDOWN_MS: 300000, ...over });

const sb = sandbox('relay-core-unit');
let failed = false;
try {
  // ================= A ModelRouter：时间窗 / 历史 / 跨模型校验 / 能力注册表 =================
  console.log('=== A model-router 纯函数 ===');
  eq(MR.canon(' GLM-5.4[1m] '), GLM, 'A1 canon：大小写、空白、[1m] 后缀都归一');
  eq(MR.canon(null), '', 'A1b canon(null) = 空串');
  eq(MR.dayMinute('23:00'), 1380, 'A2 dayMinute');
  ok(Number.isNaN(MR.dayMinute('24:00')), 'A2b 非法时间 = NaN');
  const NW = MR.legacyWindow('23:00', '08:59');
  eq(NW, { from: 1380, to: 540 }, 'A3 legacyWindow："到 08:59" 归一成不含 09:00');
  ok(MR.inWindow(NW, at('23:00:00')) && MR.inWindow(NW, at('08:59:59')) && !MR.inWindow(NW, at('09:00:00')) && !MR.inWindow(NW, at('22:59:59')), 'A4 夜间窗左闭右开：23:00 和 08:59:59 在窗里，09:00:00 和 22:59:59 不在');
  eq(MR.windowStart(NW, at('23:00:01')), at('23:00:00'), 'A5 23:00:01 时本轮窗口从当天 23:00 开始');
  eq(MR.windowStart(NW, at('08:00:00', 18)), at('23:00:00'), 'A5b 次日 08:00 时本轮窗口从前一天 23:00 开始');
  eq(MR.windowEnd(NW, at('08:59:59', 18)), at('09:00:00', 18), 'A6 次日 08:59:59 时窗口在 09:00 结束');
  eq(MR.windowEnd(NW, at('23:00:01')), at('09:00:00', 18), 'A6b 23:00:01 时窗口在次日 09:00 结束');
  eq(MR.windowEnd({ from: 540, to: 720 }, at('13:00:00')), at('09:00:00', 18), 'A6c 非跨零点窗口过了之后：windowEnd = 次日 from');
  eq(MR.windowEnd({ from: 540, to: 720 }, at('08:00:00')), at('12:00:00'), 'A6c2 非跨零点窗口开始之前：windowEnd = 当天 to');
  eq(MR.windowEnd({ from: 100, to: 100 }, at('12:00:00')), Infinity, 'A6d 全天窗口没有尽头');
  eq(MR.windowStart({ from: 100, to: 100 }, at('12:00:00')), null, 'A6e 全天窗口没有起点');
  eq(MR.ruleWindow({ from: '09:00', toExclusive: '12:00' }), { from: 540, to: 720 }, 'A7 ruleWindow toExclusive');
  eq(MR.ruleWindow({ from: '23:00', to: '08:59' }), NW, 'A7b ruleWindow 旧写法 to 含整分钟');
  eq(MR.ruleWindow({ from: 1380, to: 540 }), NW, 'A7c ruleWindow 已归一的数字原样接受');
  throws(() => MR.ruleWindow({ from: '23:00', to: '08:00', toExclusive: '09:00' }), /时间窗要写成/, 'A7d to 和 toExclusive 不能同时写');
  throws(() => MR.ruleWindow({ from: '25:00', to: '08:00' }), /时间窗要写成/, 'A7e 时刻写错要抛错');

  // ---- inspectHistory ----
  let h = MR.inspectHistory(null);
  ok(!h.ok && !h.safe, 'A10 inspectHistory(null)：ok=false、不安全');
  h = MR.inspectHistory({ messages: [] });
  ok(h.ok && h.safe && h.why === '没有历史', 'A11 空 messages：安全点（没有历史）');
  h = MR.inspectHistory(bodyOf(FRESH));
  ok(h.ok && h.safe && h.turns === 0 && h.toolUse === 0, 'A12 新会话（只有 user + role=system 的环境信息，没有 assistant 回合）：安全点；system 消息不算历史');
  eq(h.maxTokens, 256, 'A12b max_tokens 记进 h.maxTokens');
  const openH = MR.inspectHistory(bodyOf(LOOP_OPEN));
  ok(openH.ok && !openH.safe && openH.turns === 1 && openH.toolUse === 1 && openH.toolResult === 1 && openH.openToolUse === 0, 'A13 工具循环中：最后一条带 tool_result → 不是安全点（每个 tool_use 都已有结果）');
  const doneH = MR.inspectHistory(bodyOf(LOOP_DONE));
  ok(doneH.ok && doneH.safe && doneH.turns === 2, 'A14 工具循环结束后用户又发了一句：安全点');
  h = MR.inspectHistory(bodyOf([...FRESH, { role: 'assistant', content: [text('你好')] }]));
  ok(!h.safe && /最后一条还/.test(h.why), 'A15 最后一条是 assistant：不安全');
  h = MR.inspectHistory(bodyOf([...FRESH, { role: 'assistant', content: [LOOP_OPEN[2].content[0]] }]));
  ok(!h.safe && h.openToolUse === 1 && /tool_use/.test(h.why), 'A16 有 tool_use 还没有结果：openToolUse = 1，不安全');
  const rich = [
    { role: 'user', content: [text('看图'), IMAGE, { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, IMAGE] }, THINKING, { type: 'redacted_thinking', data: 'xx' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { a: 1 } }, { type: 'mcp_tool_use', id: 'm1', name: 'x', input: {} }, { type: 'mcp_tool_result', tool_use_id: 'm1', content: 'ok' }, { type: 'tool_reference', name: 'y' }, { type: 'document', source: { data: 'zz' } }] },
    { role: 'user', content: 'plain string' },
  ];
  const rh = MR.inspectHistory(bodyOf(rich, { max_tokens: 1000, thinking: { type: 'disabled' }, tools: [{ name: 'Read' }] }));
  ok(rh.ok && rh.images === 2, `A17 图片计数：内容块里 1 张 + tool_result 里 1 张 = 2（${rh.images}）`);
  ok(rh.thinking === 1 && rh.signed === 1 && rh.redacted === 1, 'A17b thinking / signed / redacted_thinking 都数到');
  ok(rh.mcp === 2 && rh.toolRef === 3 && rh.documents === 1, 'A17c mcp_tool_use + mcp_tool_result = 2；toolRef 数的是全部 mcp 块 + tool_reference = 3；document = 1');
  ok(rh.thinkingOff && rh.tools === 1 && rh.maxTokens === 1000, 'A17d thinking.type=disabled、tools 个数、max_tokens 都记下');
  ok(rh.safe, 'A17e 最后一条是普通的 user 字符串：安全点');
  eq(MR.historyNeeds(rh), { vision: true, tools: true, mcpToolUse: true, thinkingOff: true, signed: true }, 'A18 historyNeeds：图片 / 工具 / mcp / 关 thinking / 签名推理都要核对目标能力');
  eq(MR.historyNeeds(openH), { vision: false, tools: true, mcpToolUse: false, thinkingOff: false, signed: false }, 'A18b 只有工具调用时只要求 tools');
  ok(!MR.inspectHistory({ messages: [{ role: 'user', content: 42 }] }).ok, 'A19 content 既不是字符串也不是数组：ok=false（认不出来按不安全）');
  ok(!MR.inspectHistory({ messages: [{ nope: 1 }] }).ok, 'A19b 不认识的 message：ok=false');
  eq(MR.estimateContext(null), null, 'A20 estimateContext(null) = null');
  eq(MR.estimateContext({ ok: true, bytes: 2500, images: 0 }), Math.ceil(2500 * 0.4 * 1.1), 'A21 默认按 0.4 token/字节再往多估 10%');
  eq(MR.estimateContext({ ok: true, bytes: 1000, images: 1 }, { input: 1000, bytes: 5000 }), Math.ceil(1000 * 0.2 * 1.1) + 1600, 'A21b 有校准（上一次输入 token ÷ 字节）就用校准，图片另按 1600/张');

  // ---- validateSwitch ----
  const caps = over => ({ ...MR.UNKNOWN, context_window: 100000, max_output_tokens: 32000, vision: true, tool_use: true, thinking: 'enabled', ...over });
  const vs = (to, o = {}) => MR.validateSwitch({ to: { logicalModel: 'glm-5.4', providerId: 'new-api', caps: to }, from: { logicalModel: FLASH, providerId: 'opencode', caps: caps() }, policy: 'aggressive', midLoop: false, estimate: 0, maxTokens: 100, needs: {}, ...o });
  ok(vs(caps()).ok, 'A22 能力齐全、上下文够、非工具循环：允许');
  eq(vs(caps({ context_window: 'unknown' })).code, 'unknown', 'A23 上下文未知 → unknown（不拿客户端声明顶替）');
  eq(vs(caps({ max_output_tokens: 'unknown' })).code, 'unknown', 'A23b 输出上限未知 → unknown');
  eq(vs(caps(), { estimate: 90000, maxTokens: 20000 }).code, 'context', 'A24 估算 + max_tokens 超过上下文 → context');
  eq(vs(caps(), { maxTokens: 32001 }).code, 'output', 'A25 max_tokens 超过输出上限 → output');
  eq(vs(caps({ vision: 'unknown' }), { needs: { vision: true } }).code, 'vision', 'A26 历史有图片、目标视觉未知 → vision');
  ok(vs(caps({ vision: true }), { needs: { vision: true } }).ok, 'A26b 目标视觉 = true：放行');
  eq(vs(caps({ tool_use: 'unknown' }), { needs: { tools: true } }).code, 'tools', 'A27 历史有工具、目标 tool_use 未知 → tools');
  eq(vs(caps({ mcp_tool_use_history: 'unknown' }), { needs: { mcpToolUse: true } }).code, 'tool-reference', 'A28 历史有 mcp_tool_use、目标未标 mcp_tool_use_history → tool-reference');
  ok(vs(caps({ mcp_tool_use_history: true }), { needs: { mcpToolUse: true } }).ok, 'A28b 标了 mcp_tool_use_history = true：放行');
  eq(vs(caps({ thinking: 'forced' }), { needs: { thinkingOff: true } }).code, 'thinking', 'A29 请求关了 thinking、目标 thinking 强制开 → thinking');
  eq(vs(caps(), { midLoop: true, policy: 'strict' }).code, 'strict', 'A30 strict + 工具循环中：一律不跨模型');
  eq(vs(caps(), { midLoop: true, policy: 'compatible' }).code, 'history', 'A31 compatible + 工具循环中、没有验证过 → history');
  ok(vs(caps({ history_compat_group: 'g1' }), { midLoop: true, policy: 'compatible', from: { logicalModel: FLASH, providerId: 'opencode', caps: caps({ history_compat_group: 'g1' }) } }).ok, 'A32 compatible + 两边同一个 history_compat_group：允许');
  eq(vs(caps({ history_compat_group: 'g2' }), { midLoop: true, policy: 'compatible', from: { logicalModel: FLASH, providerId: 'opencode', caps: caps({ history_compat_group: 'g1' }) } }).code, 'history', 'A32b 兼容组不同 → history');
  ok(vs(caps({ midloop_verified: true }), { midLoop: true, policy: 'aggressive' }).ok, 'A33 aggressive + 目标 midloop_verified：工具循环中允许（未验证过的适配默认不开）');
  ok(vs({ ...MR.UNKNOWN, context_window: 100000, max_output_tokens: 32000, vision: true, tool_use: true, thinking: 'enabled' }).ok, 'A34 其余字段缺省（unknown）但历史用不到的项不拦');
  // forced（2026-12-17c）：夜间强制截止 —— 只越过"等安全点 / 工具循环没验证过"，硬限制照旧
  ok(vs(caps(), { midLoop: true, policy: 'strict', forced: true }).ok, 'A34b forced + strict + 工具循环中：允许（夜间原上游已经不准发）');
  ok(vs(caps(), { midLoop: true, policy: 'compatible', forced: true }).ok, 'A34c forced + compatible + 没验证过：允许');
  eq(vs(caps({ context_window: 'unknown' }), { midLoop: true, forced: true }).code, 'unknown', 'A34d forced 不解除硬限制：目标能力未知照样拒');
  eq(vs(caps({ vision: 'unknown' }), { needs: { vision: true }, midLoop: true, forced: true }).code, 'vision', 'A34e forced 不解除硬限制：缺视觉照样拒');
  eq(vs(caps(), { estimate: 90000, maxTokens: 20000, midLoop: true, forced: true }).code, 'context', 'A34f forced 不解除硬限制：超上下文照样拒');
  eq(vs(caps(), { midLoop: true, policy: 'strict', forced: false }).code, 'strict', 'A34g 没有 forced 时 strict 照旧拒');

  // ---- ModelRegistry / capOverrides ----
  const ups = { opencode: { base_url: 'http://127.0.0.1:1/go', models: [FLASH] }, commandcode: { base_url: 'http://127.0.0.1:1', models: [FLASH], wire_models: { [FLASH]: 'flash-cc-wire' } } };
  const ov = MR.capOverrides({ 'GLM-5.4@new-api': { vision: 'unknown', context_window: 10000 }, 'deepseek-v4.1-flash': { opencode: { max_output_tokens: 1234 } } });
  eq([...ov.keys()].sort(), ['deepseek-v4.1-flash@opencode', 'glm-5.4@new-api'], 'A35 capOverrides：key 归一成"模型@provider"；也接受 { 模型: { provider: {…} } }');
  throws(() => MR.capOverrides({ x: [] }), /要是一个对象/, 'A35b capOverrides 遇到不是对象的项抛错');
  const reg = new MR.ModelRegistry({ primaryId: 'new-api', upstreams: ups, modelProviders: { [FLASH]: ['opencode', 'commandcode'] }, overrides: ov });
  eq(reg.providersOf('minimax-m4'), ['new-api'], 'A36 没配专用上游的模型发主站');
  eq(reg.providersOf(FLASH), ['opencode', 'commandcode'], 'A36b model_providers 决定顺序');
  ok(reg.dedicated(FLASH) && !reg.dedicated('minimax-m4'), 'A36c dedicated：配了 provider 的模型才算专用');
  ok(!reg.known('minimax-m4') && reg.known('minimax-m3.1-flash') && reg.known(FLASH) && !reg.known('no-such-model'), 'A37 known：能力表或专用上游里有的才算认识');
  eq([reg.caps(GLM, 'new-api').vision, reg.caps(GLM, 'new-api').context_window, reg.caps(GLM, 'new-api').source], ['unknown', 10000, 'docs'], 'A38 覆盖项盖在文档值上（仍保留来源）');
  eq(reg.caps(FLASH, 'opencode').max_output_tokens, 1234, 'A38b 覆盖按"模型@provider"分别生效');
  eq([reg.caps('no-such-model', 'new-api').context_window, reg.caps('no-such-model', 'new-api').usage], ['unknown', 'unknown'], 'A38c 不认识的模型：caps 全是 unknown');
  eq(reg.caps(FLASH, 'opencode').history_compat_group, null, 'A38d history_compat_group 没证据时是 null（不默认同组）');
  eq(reg.caps(FLASH, 'opencode').midloop_verified, false, 'A38e midloop_verified 默认 false（未验证过的适配默认不开）');
  eq(reg.target(GLM, 'new-api', 'glm-5.4[1m]'), { logicalModel: GLM, providerId: 'new-api', wireModel: 'glm-5.4[1m]', adapterId: 'anthropic', caps: reg.caps(GLM, 'new-api') }, 'A39 主站上的客户端原文（glm-5.4[1m]）原样回到 wireModel');
  eq([reg.target(FLASH, 'commandcode').wireModel, reg.target(FLASH, 'commandcode').adapterId], ['flash-cc-wire', 'anthropic'], 'A39b 专用上游用自己的 wire_models / 默认 anthropic 适配器');
  eq(reg.target('minimax-m4', 'new-api').wireModel, 'minimax-m4', 'A39c 兜底模型用归一名字');
  eq(reg.target(GLM, 'nope'), null, 'A39d 不认识的 provider：target 返回 null');
  // ================= B compileRules + ModelRouter 规则评估 =================
  console.log('=== B compileRules / ModelRouter ===');
  const N0 = CS.validateConfig({ claude_session_routing: true });
  const rulesOf = (n = N0, overrides = []) => MR.compileRules(MR.builtinRules(n, { nightWindow: NW, nightProviders: ['opencode'], nightModel: FLASH }), overrides, reg);
  const r0 = rulesOf();
  eq(r0.constraint.map(r => r.id), ['night-limit'], 'B1 内置规则：constraint 只有 night-limit');
  eq(r0.intent.map(r => r.id), ['night-switch', 'weekday-peak', 'manual-force', 'existing-binding', 'requested-model'], 'B2 intent 按优先级降序：night-switch > weekday-peak > manual-force > existing-binding > requested-model');
  eq(r0.intent.map(r => [r.id, r.priority]), [['night-switch', 1000], ['weekday-peak', 900], ['manual-force', 800], ['existing-binding', 700], ['requested-model', 0]], 'B2a 默认优先级（2026-12-17c）：夜间 1000、高峰分流 900、手动指定 800、已有绑定 700、原始模型 0');
  eq(r0.fallback.map(r => r.id), ['same-model-failover', 'peak-glm-exhausted', 'configured-model-chain'], 'B3 fallback 按优先级降序');
  eq(r0.fallback.map(r => [r.id, r.enabled]), [['same-model-failover', true], ['peak-glm-exhausted', false], ['configured-model-chain', true]], 'B3a peak-glm-exhausted（GLM 限额退回 Flash 的特殊兜底）默认停用，只列出来不参与评估');
  eq([r0.intent.find(r => r.id === 'night-switch').switch, r0.constraint[0].switch], [{ mode: 'force', idleMinutes: 0, forceAfterSeconds: 300 }, { mode: 'force', idleMinutes: 0, forceAfterSeconds: 300 }], 'B3b 夜间两条规则的 switch 相同：mode = force、forceAfterSeconds = 300（夜里到了截止即使还在工具循环里也强制切换）');
  eq(r0.intent.find(r => r.id === 'weekday-peak').switch, { mode: 'prefer-safe', idleMinutes: 10, forceAfterSeconds: null }, 'B3c 高峰分流：prefer-safe、已有会话空闲满 10 分钟才迁（来自 claude_session_idle_minutes）、没有强制截止');
  eq(r0.constraint[0].action.providerIds, ['opencode'], 'B4 night-limit 的允许名单来自 nightProviders');
  eq([r0.constraint[0].switch.forceAfterSeconds, r0.constraint[0].switch.graceSeconds], [300, undefined], 'B4b night-limit 的强制截止（switch.forceAfterSeconds）来自 night_switch_grace_seconds；旧字段 graceSeconds 不再保留');
  eq(r0.constraint[0].match.timeWindows[0], NW, 'B4c 旧字段 night_opencode_from/to 只编译一次成分钟窗口');
  // nightConstraint（2026-12-17e）：夜间硬约束只从编译后的 night-limit 规则里读 —— 规则评估（ModelRouter）和发送前准入（ProviderRouter.checkAdmission）用的是同一份
  const NW2 = { from: 22 * 60 + 30, to: 7 * 60 }, FB0 = { window: NW, providers: ['opencode'], model: FLASH, graceMs: 300000, forceAfterSeconds: 300, hm: ['23:00', '08:59'] };
  const nightOf = (overrides = []) => MR.nightConstraint(rulesOf(N0, overrides), overrides, FB0);
  eq(nightOf(), { ...FB0, on: true }, 'B4d nightConstraint 默认：开着，时间窗 / provider / 模型 / 宽限都来自编译后的夜间规则');
  eq(nightOf([{ id: 'night-limit', match: { timeWindows: [{ from: '22:30', toExclusive: '07:00' }] } }, { id: 'night-switch', match: { timeWindows: [{ from: '22:30', toExclusive: '07:00' }] } }]),
    { ...FB0, on: true, window: NW2, hm: ['22:30', '06:59'] }, 'B4e routing_rules 覆盖了夜间时间窗：硬约束跟着规则走（旧字段的窗口不再参与准入）');
  eq(nightOf([{ id: 'night-limit', switch: { forceAfterSeconds: 45 } }]), { ...FB0, on: true, graceMs: 45000, forceAfterSeconds: 45 }, 'B4f 强制截止只认 night-limit 编译后的值');
  eq(nightOf([{ id: 'night-limit', enabled: false }]), { ...FB0, on: false }, 'B4g night-limit 被停用：硬约束关着（设置页要显示的值还是旧字段那份）');
  for (const [o, re, what] of [
    [[{ id: 'night-switch', match: { timeWindows: [{ from: '22:30', toExclusive: '07:00' }] } }], /时间窗要写成一样/, 'B4h 两条夜间规则的时间窗不一样'],
    [[{ id: 'night-limit', match: { timeWindows: [{ from: '22:30', toExclusive: '07:00' }, { from: '12:00', toExclusive: '13:00' }] } }], /只能有一个时间窗/, 'B4i 夜间规则写了两个时间窗'],
    [[{ id: 'night-limit', match: { weekday: [1, 2, 3] } }], /只能按时间窗匹配/, 'B4j 夜间规则按星期匹配（发送前的准入复核不看这个条件，两边会对不上）'],
    [[{ id: 'night-limit', priority: 1500 }], /不能改/, 'B4k 改夜间规则的 priority'],
    [[{ id: 'night-limit', action: { type: 'preferModel', model: GLM } }], /action/, 'B4l 把 night-limit 的动作改成别的'],
    [[{ id: 'night-switch', action: { providerIds: ['opencode'] } }], /action/, 'B4m night-switch 里写 providerIds'],
    [[{ id: 'night-limit', phase: 'intent' }], /phase 不能改/, 'B4n 改夜间规则的 phase'],
  ]) throws(() => nightOf(o), re, what);
  const rOff = rulesOf(CS.validateConfig({}));
  eq([rOff.intent.find(r => r.id === 'weekday-peak').enabled, rOff.intent.find(r => r.id === 'night-switch').enabled], [false, true], 'B5 claude_session_routing 默认关 → weekday-peak 停用（仍列出来）；夜间规则默认开');
  const rOv = rulesOf(N0, [{ id: 'weekday-peak', priority: 1500 }, { id: 'night-switch', enabled: false }, { id: 'flash-chain', phase: 'fallback', priority: 600, match: { logicalModels: [FLASH] }, action: { type: 'appendFallback', models: ['minimax-m3.1-flash'] } }]);
  eq(rOv.intent.map(r => r.id), ['weekday-peak', 'night-switch', 'manual-force', 'existing-binding', 'requested-model'], 'B6 routing_rules 按 id 归并覆盖 priority 后重新排序');
  eq(rOv.intent.find(r => r.id === 'night-switch').enabled, false, 'B6b 覆盖 enabled = false 的规则只列出来不参与评估');
  ok(rOv.fallback.some(r => r.id === 'flash-chain' && r.priority === 600), 'B6c 新 id 的规则（flash-chain）追加进规则表');
  eq(rOv.intent.find(r => r.id === 'weekday-peak').action, r0.intent.find(r => r.id === 'weekday-peak').action, 'B6d 只覆盖给出的字段：没写的 match / action 保留内置的');
  const ruleErrs = [
    [[{ phase: 'intent' }], /每一条都要带 id/, 'B7 没有 id'],
    [[{ id: 'a', phase: 'intent', action: { type: 'useRequestedModel' } }, { id: 'a', phase: 'intent', action: { type: 'useRequestedModel' } }], /id 重复/, 'B7b id 重复'],
    [[{ id: 'a', phase: 'nope', action: { type: 'useRequestedModel' } }], /phase 只能是/, 'B7c phase 不对'],
    [[{ id: 'a', phase: 'intent', priority: 'x' }], /priority 要是一个数/, 'B7d priority 不是数'],
    [[{ id: 'a', phase: 'intent', enabled: 'yes' }], /enabled 要是 true 或 false/, 'B7e enabled 不是布尔'],
    [[{ id: 'requested-model', enabled: false }], /默认规则不能停用/, 'B7f requested-model 不能停用'],
    [[{ id: 'a', phase: 'intent', action: { type: 'fly' } }], /action\.type 只能是/, 'B7g 不认识的 action.type'],
    [[{ id: 'a', phase: 'intent', action: { type: 'useRequestedModel' }, match: { color: 'red' } }], /不认识匹配字段/, 'B7h 不认识的 match 字段'],
    [[{ id: 'a', phase: 'intent', action: { type: 'useRequestedModel' }, match: { timeWindows: [{ from: 'xx', to: '09:00' }] } }], /时间窗要写成/, 'B7i 时间窗写法非法'],
    [[{ id: 'a', phase: 'intent', action: { type: 'useRequestedModel' }, match: { weekday: [7] } }], /weekday 要是 0 ~ 6/, 'B7j weekday 超范围'],
    [[{ id: 'a', phase: 'intent', action: { type: 'useRequestedModel' }, match: { sessionState: ['bogus'] } }], /sessionState 只能是/, 'B7k 不认识的 sessionState'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel' } }], /preferModel 要带 model/, 'B7l preferModel 没给模型'],
    [[{ id: 'a', phase: 'constraint', action: { type: 'restrictProviders', providerIds: [] } }], /providerIds 不能是空的/, 'B7m restrictProviders 空名单'],
    [[{ id: 'a', phase: 'fallback', action: { type: 'appendFallback' } }], /appendFallback 要带/, 'B7n appendFallback 没有模型'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: 'no-such-model' } }], /不认识模型/, 'B7o 规则里的模型要认识'],
    [[{ id: 'a', phase: 'constraint', action: { type: 'restrictProviders', providerIds: ['nope'] } }], /没有叫 nope 的 provider/, 'B7p 规则里的 provider 要存在'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM }, switch: { graceSeconds: 601 } }], /graceSeconds 要是 0 ~ 600/, 'B7q 宽限超范围'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM }, switch: { mode: 'x' } }], /switch\.mode 只能是/, 'B7r switch.mode 不对'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM }, switch: { idleMinutes: 1441 } }], /idleMinutes 要是 0 ~ 1440/, 'B7t switch.idleMinutes 超范围'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM }, switch: { idleMinutes: 1.5 } }], /idleMinutes 要是 0 ~ 1440/, 'B7t2 switch.idleMinutes 不是整数'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM }, switch: { forceAfterSeconds: 30 } }], /forceAfterSeconds 只能写在带时间窗/, 'B7u 没有时间窗的规则不能有强制截止（截止只能从时间窗开始算）'],
    [[{ id: 'a', phase: 'intent', match: { timeWindows: [{ from: '10:00', toExclusive: '11:00' }] }, action: { type: 'preferModel', model: GLM }, switch: { forceAfterSeconds: 30 } }], /switch\.mode = force/, 'B7v prefer-safe 的规则不能有强制截止'],
    [[{ id: 'a', phase: 'intent', match: { timeWindows: [{ from: '10:00', toExclusive: '11:00' }] }, action: { type: 'preferModel', model: GLM }, switch: { mode: 'force', forceAfterSeconds: 601 } }], /forceAfterSeconds 要是 0 ~ 600/, 'B7w 强制截止超范围'],
    [[{ id: 'night-switch', switch: { forceAfterSeconds: null } }], /夜间必须有一个硬截止/, 'B7x 夜间规则不接受"永不强制"'],
    [[{ id: 'night-switch', switch: { mode: 'prefer-safe' } }], /switch\.mode = force/, 'B7y 夜间规则必须保持 force'],
    [[{ id: 'night-switch', switch: { forceAfterSeconds: '300' } }], /forceAfterSeconds 要是 0 ~ 600/, 'B7z 强制截止要是整数'],
    [[{ id: 'a', phase: 'intent', action: { type: 'preferModel', model: GLM, whenUnavailable: 'yes' } }], /whenUnavailable 要是 true \/ false/, 'B7s whenUnavailable 不是布尔'],
  ];
  for (const [ovs, re, what] of ruleErrs) throws(() => rulesOf(N0, ovs), re, what);

  // MATCHERS 直接核对
  ok(MR.MATCHERS.logicalModels([FLASH], { requested: GLM, binding: { model: FLASH } }) && !MR.MATCHERS.logicalModels([FLASH], { requested: GLM, binding: null }), 'B8 logicalModels 匹配请求的模型或绑定的模型');
  ok(MR.MATCHERS.requestedAliases(['glm-5.4[1m]'], { requestedRaw: 'glm-5.4[1m]' }), 'B8b requestedAliases 看客户端原文');
  ok(MR.MATCHERS.originalProviderIds(['opencode'], { binding: { providerId: 'opencode' } }), 'B8c originalProviderIds 看绑定来源');
  ok(MR.MATCHERS.weekday([4], { weekday: 4 }) && !MR.MATCHERS.weekday([1, 2], { weekday: 4 }), 'B8d weekday');
  ok(MR.MATCHERS.sessionState(['idle-safe'], { states: new Set(['idle-safe']) }), 'B8e sessionState');
  ok(MR.MATCHERS.forcePresent(true, { force: { model: GLM } }) && !MR.MATCHERS.forcePresent(true, { force: null }) && MR.MATCHERS.forcePresent(false, { force: null }), 'B8f forcePresent');
  ok(MR.MATCHERS.idleMinutes({ min: 5, max: 15 }, { idleMinutes: 10 }) && !MR.MATCHERS.idleMinutes({ min: 5, max: 15 }, { idleMinutes: 20 }) && !MR.MATCHERS.idleMinutes({ min: 5, max: 15 }, { idleMinutes: null }), 'B8g idleMinutes（null = 不在途的不知道，不匹配）');
  ok(MR.MATCHERS.failureKinds(['any'], { failureKinds: null }) && MR.MATCHERS.failureKinds(['concurrent'], { failureKinds: new Set(['concurrent']) }) && !MR.MATCHERS.failureKinds(['quota'], { failureKinds: new Set(['concurrent']) }), 'B8h failureKinds');

  // ---- ModelRouter.evaluate / resolveIntent ----
  const mkSnap = ({ policy = 'aggressive', overrides = [], fallbacks = {}, night = {} } = {}) => ({ generation: 1, policy, idleMinutes: 10, rules: rulesOf(N0, overrides), fallbacks, chains: fallbacks,
    night: { on: true, window: NW, providers: ['opencode'], model: FLASH, graceMs: 300000, hm: ['23:00', '08:59'], ...night } });
  const router = new MR.ModelRouter({ registry: reg });
  const resolveOn = async (rt, { now, requested = GLM, requestedRaw, session = null, hasSession = false, force = null, count = false, body = null, snap = mkSnap() }) => {
    rt.setSnapshot(snap);
    return rt.resolveIntent({ now, requested, requestedRaw: requestedRaw ?? requested, session, hasSession, force, count, loadHistory: async () => body });
  };
  const resolve = c => resolveOn(router, c);
  const mkSession = (now, bindings = {}, extra = {}) => ({ key: 'a'.repeat(64), last: now, lastCompleted: now - 20 * 60e3, active: 0, bindings: new Map(Object.entries(bindings)), stats: null, switches: 0, ...extra });
  const mkB = (model, providerId, extra = {}) => ({ model, providerId, keyId: '', keyTail: '', group: '', since: 0, by: 'requested-model', want: '', trusted: true, lastOk: 0, gen: 1, ...extra });

  let d = await resolve({ now: at('12:30:00') });
  eq([d.intentModel, d.intentRuleId, d.crossModel, d.allowedProviders, d.night, d.nightApplied, d.orderedModels], [GLM, 'requested-model', false, null, 0, false, [GLM]], 'B10 白天午休：没有会话的 glm 请求按请求的模型走主站，不跨模型');
  d = await resolve({ now: at('10:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('10:00:00')), body: bodyOf(FRESH) });
  eq([d.intentModel, d.intentRuleId, d.crossModel, d.fromModel, d.deferred], [GLM, 'weekday-peak', true, FLASH, undefined], 'B11 工作日 10:00 新会话要 flash：时段分流到 glm（跨模型），安全点直接过');
  const KIMI = 'kimi-k3';
  d = await resolve({ now: at('10:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('10:00:00')), body: bodyOf(FRESH), force: { model: KIMI, as: KIMI, at: at('09:00:00') } });
  eq([d.intentModel, d.intentRuleId, d.forced], [GLM, 'weekday-peak', KIMI], 'B12 高峰期新会话：高峰分流（900）排在手动指定（800）前面 → glm（记录里仍记着这个会话强制的是 kimi，强制没有丢）');
  d = await resolve({ now: at('13:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('13:00:00')), body: bodyOf(FRESH), force: { model: KIMI, as: KIMI, at: at('12:00:00') } });
  eq([d.intentModel, d.intentRuleId, d.forced], [KIMI, 'manual-force', KIMI], 'B12b 午休（不在高峰窗里）：高峰规则不匹配，手动指定照常生效 → kimi（manual-force）');
  d = await resolve({ now: at('10:00:00'), requested: KIMI, hasSession: true, session: mkSession(at('10:00:00')), body: bodyOf(FRESH), force: { model: FLASH, as: FLASH, at: at('09:00:00') } });
  eq([d.intentModel, d.intentRuleId], [FLASH, 'manual-force'], 'B12c 高峰期请求的是 kimi（不是 Flash 会话）：高峰规则不匹配，手动指定 flash 照常生效');
  const boundFlash = mkSession(at('14:06:00'), { [FLASH]: mkB(FLASH, 'opencode') });
  d = await resolve({ now: at('14:06:00'), requested: FLASH, hasSession: true, session: boundFlash, body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.intentRuleId, d.crossModel, d.deferred, d.midLoop], [FLASH, 'existing-binding', false, { ruleId: 'weekday-peak', reason: 'history' }, true], 'B13 工具循环中想时段分流到 glm、没验证过：这次退回原绑定 flash，等安全点（deferred.reason = history）');
  d = await resolve({ now: at('14:06:00'), requested: FLASH, hasSession: true, session: boundFlash, body: bodyOf(LOOP_OPEN), snap: mkSnap({ policy: 'strict' }) });
  eq([d.intentModel, d.deferred], [FLASH, { ruleId: 'weekday-peak', reason: 'strict' }], 'B14 strict：工具循环中一律不跨模型，等安全点（reason = strict）');
  d = await resolve({ now: at('14:06:00'), requested: FLASH, hasSession: true, session: boundFlash, body: bodyOf(LOOP_DONE), snap: mkSnap({ policy: 'strict' }) });
  eq([d.intentModel, d.intentRuleId, d.crossModel, d.deferred], [GLM, 'weekday-peak', true, undefined], 'B15 strict + 安全点：允许切到 glm');
  d = await resolve({ now: at('10:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('10:00:00')), body: bodyOf(FRESH), count: true });
  eq([d.intentModel, d.intentRuleId], [FLASH, 'requested-model'], 'B16 count_tokens 不替会话发起"尽量切"（weekday-peak 跳过）');
  // 夜间
  d = await resolve({ now: at('23:00:00'), hasSession: false, body: bodyOf(FRESH) });
  eq([d.intentModel, d.intentRuleId, d.allowedProviders, d.nightApplied, d.night, d.reason, d.fromModel, d.crossModel, d.orderedModels], [FLASH, 'night-switch', ['opencode'], true, 1, '夜间规则', GLM, true, [FLASH]], 'B17 夜间 23:00 新会话要 glm：限制只允许 opencode，改发夜间模型 flash（nightApplied，fromModel = 原本的意图 glm）');
  d = await resolve({ now: at('23:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('23:00:00')), body: bodyOf(FRESH) });
  eq([d.nightKept, d.nightApplied, d.intentModel, d.intentRuleId], [true, false, FLASH, 'requested-model'], 'B18 夜间要的就是夜间模型且名单里有能发它的 provider：whenUnavailable 保留原意图（nightKept），不算"夜间改发"');
  const startN = at('23:00:00');
  const boundGlm = mkSession(at('23:00:01'), { [GLM]: mkB(GLM, 'new-api', { since: startN - 1000 }) });
  d = await resolve({ now: at('23:00:01'), hasSession: true, session: boundGlm, body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.intentRuleId, d.grace, d.pendingSwitch, d.reason, d.nightApplied, d.crossModel], [GLM, 'existing-binding', { model: GLM, provider: 'new-api', until: startN + 300000, ruleId: 'night-switch' }, { target: FLASH, reason: 'night-switch', deadline: startN + 300000 }, '夜间宽限', false, false], 'B19 窗口开始前绑在主站 glm 的老会话、工具循环中：宽限内继续主站（d.grace + pendingSwitch.deadline）');
  d = await resolve({ now: at('23:00:01'), hasSession: true, session: boundGlm, body: bodyOf(LOOP_DONE) });
  eq([d.intentModel, d.nightApplied, d.grace, d.pendingSwitch], [FLASH, true, null, null], 'B20 老会话到了安全点：宽限不用等，立即按夜间规则改发 flash');
  d = await resolve({ now: at('23:05:00'), hasSession: true, session: boundGlm, body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.nightApplied, d.grace, d.reason, d.forcedByDeadline], [FLASH, true, null, '夜间规则，强制切换', true], 'B21 23:05:00 整（宽限到期）：不再宽限，按夜间规则改发 flash —— 工具循环中也不等（forcedByDeadline：handle 发送前的 crossCheck 只越过"等安全点 / 没验证过"两道门槛）');
  eq(d.switchPolicy, { ruleId: 'night-switch', priority: 1000, idleMinutes: 0, deadline: startN + 300000, forcedByDeadline: true }, 'B21b switchPolicy：哪条规则、优先级、空闲门槛、截止时刻（= 窗口开始 + 300 秒，同一个窗口里不随请求重置）');
  d = await resolve({ now: at('23:05:00'), hasSession: true, session: boundGlm, body: bodyOf(LOOP_OPEN), snap: mkSnap({ policy: 'strict' }) });
  eq([d.intentModel, d.forcedByDeadline], [FLASH, true], 'B21c strict 模式下到了截止同样强制：夜间原上游已经不准发，不留"等安全点"的余地');
  d = await resolve({ now: at('23:04:59.999'), hasSession: true, session: boundGlm, body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.grace && d.grace.until], [GLM, startN + 300000], 'B22 23:04:59.999 还在宽限里');
  d = await resolve({ now: at('23:00:01'), hasSession: true, session: mkSession(at('23:00:01'), { [GLM]: mkB(GLM, 'new-api', { since: startN }) }), body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.grace], [FLASH, null], 'B23 绑定不是在窗口开始前确认的（since = 23:00:00）：不享受宽限');
  d = await resolve({ now: at('23:00:01'), hasSession: true, session: mkSession(at('23:00:01'), { [GLM]: mkB(GLM, 'new-api', { since: startN - 1000, trusted: false }) }), body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.grace], [FLASH, null], 'B24 不可信的绑定（trusted = false）：不享受宽限');
  d = await resolve({ now: at('23:00:30'), hasSession: true, session: mkSession(at('23:00:30')), body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.nightApplied, d.grace, d.pendingSwitch, d.forcedByDeadline], [FLASH, true, null, null, true], 'B24b 夜里才来的会话（没有窗口开始前的绑定）在工具循环中：没有宽限，立即按夜间规则改发 flash（新会话不宽限）');
  d = await resolve({ now: at('10:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('10:00:00')), body: bodyOf(FRESH) });
  eq([d.intentRuleId, d.forcedByDeadline, d.switchPolicy], ['weekday-peak', false, null], 'B24c 普通的时段分流不带 forced：工具循环中的让步照旧（夜间例外不会全局放开）');
  d = await resolve({ now: at('23:00:00'), hasSession: false, body: bodyOf(FRESH), snap: mkSnap({ fallbacks: { [GLM]: [FLASH], [FLASH]: ['minimax-m4'] } }) });
  eq(d.orderedModels, [FLASH], 'B25 兜底链不能放宽夜间白名单：flash 的兜底 minimax-m4（只配了主站）夜间不进候选');
  d = await resolve({ now: at('12:30:00'), requested: 'minimax-m4', body: bodyOf(FRESH), snap: mkSnap({ fallbacks: { 'minimax-m4': [GLM, 'kimi-k3'] } }) });
  eq(d.orderedModels, ['minimax-m4', GLM, 'kimi-k3'], 'B26 白天按配置的兜底链列出候选（去重、顺序不变）');
  eq(d.fallbacks.map(f => [f.model, f.ruleId, f.kinds]), [[GLM, 'configured-model-chain', ['any']], ['kimi-k3', 'configured-model-chain', ['any']]], 'B26b 兜底候选标明来自哪条规则');
  // 夜间结束恢复原来的模型
  const nightRestore = { model: GLM, providerId: 'new-api', keyTail: '', group: '', since: at('22:00:00'), by: 'requested-model', want: '', trusted: true, confirmed: true };
  const nightMig = mkSession(at('09:00:10', 18), { [GLM]: mkB(FLASH, 'opencode', { by: 'night-switch', since: startN, gen: 2, restore: nightRestore }) });
  d = await resolve({ now: at('09:00:10', 18), hasSession: true, session: nightMig, body: bodyOf(LOOP_DONE) });
  eq([d.restore, d.restorePending, d.reason, d.intentModel, d.intentRuleId, d.crossModel, d.currentModel, d.fromModel, d.restoreTarget?.model], [true, true, '夜间结束，恢复原来的模型', GLM, 'existing-binding', true, FLASH, FLASH, GLM], 'B27 夜间迁到 flash 的会话：窗口结束后的第一个安全点按恢复目标恢复 glm，实际来源 / fromModel 仍是最后一次确认的 FLASH，说明"夜间结束，恢复原来的模型"');
  d = await resolve({ now: at('09:00:10', 18), hasSession: true, session: nightMig, body: bodyOf(LOOP_OPEN) });
  eq([d.restore, d.restorePending, d.intentModel, d.intentRuleId, d.crossModel, d.fromModel], [false, true, FLASH, 'existing-binding', false, FLASH], 'B28 夜里迁走的会话早上还在工具循环中：留在 flash（不在循环里反向切回主站），恢复记录保留');
  {                                                       // C13：count_tokens 只读当前意图，不改持久状态；多 requested 恢复目标隔离
    const before = JSON.stringify([...nightMig.bindings].map(([k, b]) => [k, b]));
    d = await resolve({ now: at('09:00:10', 18), hasSession: true, session: nightMig, body: bodyOf(LOOP_DONE), count: true });
    eq([d.restore, d.restorePending, d.intentModel, d.intentRuleId, d.fromModel, d.crossModel], [true, true, GLM, 'existing-binding', FLASH, true], 'C13 count_tokens 在夜间结束后只读意图：按恢复目标 glm 计数，来源仍标为实际 FLASH，不借用 forcedByDeadline');
    eq(JSON.stringify([...nightMig.bindings].map(([k, b]) => [k, b])), before, 'C13b count_tokens 不修改实际绑定 / gen / 恢复目标');
    const multi = mkSession(at('09:00:10', 18), {
      [GLM]: mkB(FLASH, 'opencode', { by: 'night-switch', since: startN, gen: 2, restore: nightRestore }),
      [KIMI]: mkB(FLASH, 'opencode', { by: 'night-switch', since: startN, gen: 2, restore: { ...nightRestore, model: KIMI } }),
    });
    const dg = await resolve({ now: at('09:00:10', 18), requested: GLM, hasSession: true, session: multi, body: bodyOf(LOOP_DONE) });
    const dk = await resolve({ now: at('09:00:10', 18), requested: KIMI, hasSession: true, session: multi, body: bodyOf(LOOP_DONE) });
    eq([dg.intentModel, dg.fromModel, dg.restoreTarget?.model, dk.intentModel, dk.fromModel, dk.restoreTarget?.model], [GLM, FLASH, GLM, KIMI, FLASH, KIMI], 'C13c 同 Session 多个 requested 各自的恢复目标与来源互不串');
  }
  // ---- 2026-12-17c：迁移策略 evaluateSwitchPolicy、按规则的空闲门槛、双向兜底不循环 ----
  const PEAK = mkSnap().rules.intent.find(r => r.id === 'weekday-peak'), NIGHT = mkSnap().rules.intent.find(r => r.id === 'night-switch'), PW = PEAK.match.timeWindows[0];
  const pol = (rule, hm, extra = {}) => MR.evaluateSwitchPolicy(rule, { now: at('10:00:00'), hasBinding: true, active: 0, lastCompleted: at(hm), win: PW, ...extra });   // 现在 10:00，最后一次请求结束在 hm
  let p1 = pol(PEAK, '09:59:00');
  eq([p1.idleMs, p1.idleOk, p1.idleMinutes, p1.deadline, p1.forcedByDeadline], [60000, false, 10, 0, false], 'B30 evaluateSwitchPolicy：高峰规则 idleMinutes = 10，空闲 60 秒不够；没有强制截止');
  p1 = pol(PEAK, '09:50:00');
  eq([p1.idleMs, p1.idleOk], [600000, true], 'B30b 空闲等于阈值即满足（600 秒）');
  p1 = pol(PEAK, '09:49:59.001');
  eq([p1.idleMs, p1.idleOk], [600999, true], 'B30c 600.999 秒够');
  p1 = pol(PEAK, '09:50:00.001');
  eq([p1.idleMs, p1.idleOk], [599999, false], 'B30d 599.999 秒不够（按毫秒比，不取整）');
  p1 = pol(PEAK, '08:00:00', { active: 1 });
  eq([p1.idleMs, p1.idleOk], [null, false], 'B30e 在途（active > 0）的会话不算空闲：持续运行再久也不主动迁');
  p1 = pol(PEAK, '10:00:00', { hasBinding: false, lastCompleted: 0 });
  eq([p1.idleMs, p1.idleOk], [null, true], 'B30f 没有绑定（新会话）：不看空闲，idleOk = true');
  p1 = MR.evaluateSwitchPolicy(NIGHT, { now: at('23:04:59.999'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN + 300000, false], 'B31 夜间规则的截止 = 窗口开始 + 300 秒；截止前 1ms 还没到');
  p1 = MR.evaluateSwitchPolicy(NIGHT, { now: at('23:05:00'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN + 300000, true], 'B31b 23:05:00 整：到了截止');
  p1 = MR.evaluateSwitchPolicy(NIGHT, { now: at('23:02:00'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN + 300000, false], 'B31c 同一个窗口里截止不随请求重置（23:02 看到的截止和 23:04:59 一样）');
  p1 = MR.evaluateSwitchPolicy(NIGHT, { now: at('08:00:00', 18), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN + 300000, true], 'B31d 跨零点：次日 08:00 的截止还是前一晚 23:05');
  p1 = MR.evaluateSwitchPolicy({ ...NIGHT, switch: { ...NIGHT.switch, forceAfterSeconds: 0 } }, { now: at('23:00:00'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN, true], 'B31e forceAfterSeconds = 0：规则一生效（23:00:00）就强制');
  p1 = MR.evaluateSwitchPolicy({ ...NIGHT, switch: { ...NIGHT.switch, forceAfterSeconds: 30 } }, { now: at('23:00:29.999'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq([p1.deadline, p1.forcedByDeadline], [startN + 30000, false], 'B31f 自定义 30 秒：23:00:29.999 还没到');
  p1 = MR.evaluateSwitchPolicy({ ...NIGHT, switch: { ...NIGHT.switch, forceAfterSeconds: 30 } }, { now: at('23:00:30'), hasBinding: true, active: 0, lastCompleted: 0, win: NW });
  eq(p1.forcedByDeadline, true, 'B31g 自定义 30 秒：23:00:30 整强制');
  p1 = MR.evaluateSwitchPolicy(PEAK, { now: at('10:00:00'), hasBinding: true, active: 0, lastCompleted: 0, win: PW });
  eq([p1.deadline, p1.forcedByDeadline], [0, false], 'B31h 高峰规则 forceAfterSeconds = null：永不强制');
  // 空闲门槛按规则自己的 switch.idleMinutes（M20）：覆盖成 2 分钟 → 119 秒不迁、120 秒迁；覆盖成 0 → 不要求等待，但仍然要是安全点
  const boundAt = (idleMs, snap) => ({ now: at('10:00:00'), requested: FLASH, hasSession: true, session: mkSession(at('10:00:00'), { [FLASH]: mkB(FLASH, 'opencode', { since: at('08:00:00') }) }, { lastCompleted: at('10:00:00') - idleMs }), body: bodyOf(LOOP_DONE), snap });
  const snap2 = mkSnap({ overrides: [{ id: 'weekday-peak', switch: { idleMinutes: 2 } }] }), snap0 = mkSnap({ overrides: [{ id: 'weekday-peak', switch: { idleMinutes: 0 } }] });
  d = await resolve(boundAt(119000, snap2));
  eq([d.intentModel, d.intentRuleId], [FLASH, 'existing-binding'], 'B32 门槛改成 2 分钟：既有 Flash 会话空闲 119 秒、在安全点 → 不迁');
  d = await resolve(boundAt(120000, snap2));
  eq([d.intentModel, d.intentRuleId, d.crossModel], [GLM, 'weekday-peak', true], 'B32b 门槛改成 2 分钟：空闲 120 秒整、在安全点 → 迁到 glm');
  d = await resolve(boundAt(1000, snap0));
  eq([d.intentModel, d.intentRuleId], [GLM, 'weekday-peak'], 'B32c 门槛改成 0：空闲 1 秒、在安全点 → 迁到 glm');
  d = await resolve({ ...boundAt(3600000, snap0), body: bodyOf(LOOP_OPEN) });
  eq([d.intentModel, d.intentRuleId, d.deferred?.reason], [FLASH, 'existing-binding', 'history'], 'B32d 门槛改成 0、但还在工具循环里：仍然等安全点（0 只是不要求等待，不是绕过安全点）');
  d = await resolve(boundAt(120000, mkSnap()));
  eq([d.intentModel, d.intentRuleId], [FLASH, 'existing-binding'], 'B32e 默认门槛 10 分钟没被别的规则的覆盖带动：空闲 120 秒不迁（每个规则各算各的）');
  // 双向兜底（M09 的路由部分）：glm → kimi、kimi → glm 可以同时配；一次请求的候选里每个模型最多出现一次，不会 A → B → A
  const both = mkSnap({ fallbacks: { [GLM]: [KIMI], [KIMI]: [GLM] } });
  d = await resolve({ now: at('12:30:00'), requested: GLM, body: bodyOf(FRESH), snap: both });
  eq([d.orderedModels, d.fallbacks.map(f => [f.model, f.kinds])], [[GLM, KIMI], [[KIMI, ['any']]]], 'B33 双向配置下请求 glm：候选 glm → kimi，只有两个');
  d = await resolve({ now: at('12:30:00'), requested: KIMI, body: bodyOf(FRESH), snap: both });
  eq(d.orderedModels, [KIMI, GLM], 'B33b 双向配置下请求 kimi：候选 kimi → glm（不顺着链再拼回 kimi）');
  d = await resolve({ now: at('12:30:00'), requested: 'minimax-m4', body: bodyOf(FRESH), snap: mkSnap({ fallbacks: { 'minimax-m4': [GLM, FLASH, KIMI, GLM], [FLASH]: [KIMI] } }) });
  eq(d.orderedModels, ['minimax-m4', GLM, FLASH, KIMI], 'B33c 链里出现过的模型不重复进候选（glm 写了两次只算一次）');
  d = await resolve({ now: at('12:30:00'), requested: GLM, body: bodyOf(FRESH), snap: mkSnap() });
  eq(d.orderedModels, [GLM], 'B33d 没配兜底链的模型（如去掉旧链的 minimax-m4、或这里的 glm）只有自己一层');
  // ================= C ProviderRouter =================
  console.log('=== C ProviderRouter ===');
  let prNow = at('12:00:00');
  let snapN = { night: { on: false, window: NW, providers: ['opencode'], graceMs: 300000 } };
  const pr = new PR.ProviderRouter({ registry: reg, getSnapshot: () => snapN, now: () => prNow });
  const dec = (over = {}) => ({ orderedModels: [GLM], intentModel: GLM, requested: GLM, requestedRaw: GLM, allowedProviders: null, grace: null, fallbacks: [], intentRuleId: 'requested-model', ...over });
  let lv = pr.levels(dec());
  eq(lv.map(l => [l.model, l.ruleId, l.kinds]), [[GLM, 'requested-model', ['any']]], 'C1 白天：glm 一层，候选是主站');
  eq(lv[0].targets.map(t => [t.providerId, t.wireModel, t.adapterId, t.keyPoolRef]), [['new-api', GLM, 'anthropic', 'new-api']], 'C1b target：wireModel = 归一名字，默认 anthropic 适配器');
  eq(pr.levels(dec({ allowedProviders: ['opencode'] })), [], 'C2 夜间白名单只允许 opencode：glm 没有候选（不漏回主站）');
  eq(pr.levels(dec({ allowedProviders: ['opencode'], grace: { model: GLM, provider: 'new-api' } }))[0].targets.map(t => t.providerId), ['new-api'], 'C2b 宽限里的那个绑定（glm@new-api）仍可发');
  const fdec = dec({ orderedModels: [FLASH], intentModel: FLASH, requested: FLASH, requestedRaw: FLASH });
  eq(pr.levels(fdec)[0].targets.map(t => t.providerId), ['opencode', 'commandcode'], 'C3 flash 两个 provider：按配置顺序');
  eq(pr.levels(fdec, { binding: { model: FLASH, providerId: 'commandcode' } })[0].targets.map(t => t.providerId), ['commandcode', 'opencode'], 'C3b 已有绑定：绑定的 provider 排最前');
  eq(pr.levels(fdec, { binding: { model: FLASH, providerId: 'commandcode' }, preferRegistry: true })[0].targets.map(t => t.providerId), ['opencode', 'commandcode'], 'C3c 新会话 / 安全点（preferRegistry）：回到配置里的首选顺序');
  eq(pr.levels(dec({ requestedRaw: 'glm-5.4[1m]' }), { wireHints: { [GLM]: 'glm-5.4[1m]' } })[0].targets[0].wireModel, 'glm-5.4[1m]', 'C4 wireHints：强制模型记下的上游写法优先');
  eq(pr.levels(dec({ orderedModels: [GLM, 'minimax-m4'], fallbacks: [{ model: 'minimax-m4', ruleId: 'configured-model-chain', kinds: ['any'] }] })).map(l => [l.model, l.ruleId]), [[GLM, 'requested-model'], ['minimax-m4', 'configured-model-chain']], 'C5 兜底层标明来自哪条规则');

  const adm = (providerId, logicalModel, grace = null) => pr.checkAdmission({ providerId, logicalModel }, grace, prNow);
  eq(adm('new-api', GLM), { ok: true }, 'C6 白天（夜间规则关）：主站放行');
  snapN = { night: { on: true, window: NW, providers: ['opencode'], graceMs: 300000 } };
  prNow = at('23:00:00');
  eq(adm('opencode', FLASH), { ok: true }, 'C7 夜间：白名单里的 provider 放行');
  eq(adm('new-api', GLM), { ok: false, reason: 'night', until: at('09:00:00', 18) }, 'C7b 夜间：主站不准入，until = 窗口结束');
  prNow = at('23:00:01');
  const good = { provider: 'new-api', model: GLM, since: at('22:59:59'), trusted: true };
  eq(adm('new-api', GLM, good), { ok: true }, 'C8 宽限：可信、窗口开始前确认过、模型 / provider 都对 → 放行主站');
  ok(!adm('new-api', GLM, { ...good, trusted: false }).ok, 'C8b trusted = false → 不准入');
  ok(!adm('new-api', GLM, { ...good, model: FLASH }).ok, 'C8c 宽限只对绑定的那个模型有效');
  ok(!adm('new-api', GLM, { ...good, provider: 'other' }).ok, 'C8d provider 不对 → 不准入');
  ok(!adm('new-api', GLM, { ...good, since: at('23:00:00') }).ok, 'C8e since 不早于窗口开始 → 不准入');
  ok(!adm('new-api', GLM, { ...good, since: 0 }).ok, 'C8f 没有 since → 不准入');
  prNow = at('23:04:59.999');
  eq(adm('new-api', GLM, good), { ok: true }, 'C9 宽限到期前 1ms 还放行');
  prNow = at('23:05:00');
  eq(adm('new-api', GLM, good).ok, false, 'C9b 23:05:00 整宽限到期：不再放行');
  prNow = at('23:00:01');
  eq(pr.windowEnd(), at('09:00:00', 18), 'C10 windowEnd：这一轮窗口到次日 09:00 结束');
  prNow = at('09:00:00', 18);
  eq(adm('new-api', GLM), { ok: true }, 'C11 次日 09:00 夜间结束：主站恢复');

  // ================= D KeyPool =================
  console.log('=== D KeyPool ===');
  let nowK = 1_000_000, hotNow = hot();
  const mkPool = (isPrimary = true, o = {}) => new KP.KeyPool({ providerId: isPrimary ? 'new-api' : 'opencode', isPrimary, now: () => nowK, log: () => {}, hot: () => hotNow, chainOf: o.chainOf || (() => []), keyInfoOf: o.keyInfoOf || (() => null), models: o.models || null });
  eq(KP.keyIdOf('main-1234'), KP.keyIdOf('main-1234'), 'D1 稳定 ID：同一把 key 永远是同一个 ID');
  ok(/^[0-9a-f]{16}$/.test(KP.keyIdOf('main-1234')) && KP.keyIdOf('main-1234') !== KP.keyIdOf('main-5678'), 'D1b 稳定 ID 是 16 位十六进制（key 的哈希，不含明文），不同 key 不同');
  eq([KP.keyTail('#1(…1234)'), KP.keyTail('plain')], ['1234', 'plain'], 'D1c keyTail 取末 4 位');
  eq([KP.safeGroupName('huyi'), KP.safeGroupName('sk-abcdef'), KP.safeGroupName('a'.repeat(41))], ['huyi', null, null], 'D1d 中转分组名过滤：太长或像 key 的（sk- 开头）不往页面放');
  let pool = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'b' }], group_weights: { a: 2, b: 1 }, group_notes: { a: '主' }, allow: ['client'] });
  eq(pool.KEYS.map(k => [k.label, k.tag, k.group, k.id]), [['#1(…1111)', '#1(*1111)', 'a', KP.keyIdOf('main-1111')], ['#2(…2222)', '#2(*2222)', 'b', KP.keyIdOf('main-2222')]], 'D2 load：label / tag 只有序号和末 4 位，稳定 ID 跟着 key');
  eq([{ ...pool.GROUP_WEIGHTS }, pool.allow, { ...pool.GROUP_NOTES }], [{ a: 2, b: 1 }, ['client'], { a: '主' }], 'D2b 组权重 / 许可名单 / 组备注读进池子');
  const picks = []; for (let i = 0; i < 6; i++) picks.push(pool.weightedPick([0, 1], nowK));
  eq([picks.filter(i => i === 0).length, picks.filter(i => i === 1).length], [4, 2], 'D3 组权重 a:b = 2:1：6 次里 a 4 次、b 2 次（平滑加权轮询）');
  eq(pool.choose(GLM, [0, 1], { keyId: pool.KEYS[1].id }, nowK), 1, 'D3b session-sticky：会话绑定的那把 key 还在候选里就用它');
  ok([0, 1].includes(pool.choose(GLM, [0, 1], { keyId: KP.keyIdOf('other-key') }, nowK)), 'D3c 绑定的 key 不在候选里：按组权重重新分一把');
  const pRr = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-3333', group: 'a' }] });
  eq([pRr.weightedPick([0, 1], nowK), pRr.weightedPick([0, 1], nowK), pRr.weightedPick([0, 1], nowK)], [0, 1, 0], 'D3d 没配权重的组内：按顺序轮询（确定性）');
  hotNow = hot({ KEY_PICK: 'sticky' });
  const pSt = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-3333', group: 'a' }] });
  eq(pSt.choose(GLM, [0, 1], null, nowK), 0, 'D4 sticky：一个组盯住一把 key（第一次选第一把）');
  eq(pSt.choose(GLM, [0, 1], null, nowK + 1000), 0, 'D4b 没到 key_hold_seconds 继续用它');
  eq(pSt.holds(nowK + 1000), { a: { key: '#1(*1111)', since: new Date(nowK).toISOString(), leftS: 299 } }, 'D4c holds：页面能看到盯住的 key 和剩余秒数');
  eq(pSt.choose(GLM, [0, 1], null, nowK + 300000), 1, 'D4d 用满 key_hold_seconds 换下一把');
  // 2026-12-22c：sticky 下不认会话绑定。17a 起 choose() 不看 KEY_PICK、只要会话绑定的 key 还在候选里就先返回它 —— Claude Code 的请求都带绑定，
  // 所以 sticky 的会话和 session-sticky 一样一直用它第一次那把 key，key_hold_seconds 到了也不换（先在这份修复之前的代码上跑出 FAIL）
  const pSb = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-3333', group: 'a' }] }), sid = pSb.KEYS[0].id;
  eq([pSb.choose(GLM, [0, 1], null, nowK), pSb.choose(GLM, [0, 1], { keyId: sid }, nowK + 1000), pSb.choose(GLM, [0, 1], { keyId: sid }, nowK + 300000), pSb.choose(GLM, [0, 1], { keyId: sid }, nowK + 600000)],
    [0, 0, 1, 0], 'D4e sticky + 会话绑定：没到 key_hold_seconds 还是组盯着的那把，用满就换下一把、再用满绕回 —— 会话绑定不把 key 钉死');
  eq(pSb.holds(nowK + 600000).a.key, '#1(*1111)', 'D4f 换过两轮以后组 a 又盯回 #1（每次换都重新计时）');
  // 2026-12-23a：并发限流临时换 key 用 pickAlternate，sticky 下绝不改 hold、也不打"不可用了"日志
  {
    const logsAlt = [];
    const pAlt = new KP.KeyPool({ providerId: 'new-api', isPrimary: true, now: () => nowK, log: m => logsAlt.push(m), hot: () => hot({ KEY_PICK: 'sticky' }) })
      .load({ group_weights: { a: 2, b: 1 }, keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'a' }, { key: 'main-3333', group: 'b' }] });
    pAlt.choose(GLM, [0, 1, 2], null, nowK);
    const holdBefore = JSON.stringify(pAlt.holds(nowK));
    const altSeq = [pAlt.pickAlternate([1, 2], nowK), pAlt.pickAlternate([1], nowK), pAlt.pickAlternate([0, 1], nowK)];
    eq([altSeq.every(i => i >= 0 && i <= 2), JSON.stringify(pAlt.holds(nowK)), logsAlt.some(m => m.includes('不可用了'))], [true, holdBefore, false], 'D4g pickAlternate（2026-12-23a）：sticky 下跨组/同组临时换 key 不改 hold、不刷“不可用了”日志');
  }
  hotNow = hot();
  // adopt：重排 / 增删 key 按稳定 ID 保留状态
  nowK = 5_000_000;
  pool = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'b' }] });
  const idA = KP.keyIdOf('main-1111'), idB = KP.keyIdOf('main-2222'), idC = KP.keyIdOf('main-3333');
  pool.keyCool.set(0, nowK + 600000); pool.pairCool.set(KP.pairKey(0, GLM), nowK + 300000); pool.noteQuota(0, GLM, nowK + 100000, false);
  pool.pair503.add(KP.pairKey(0, GLM)); pool.relayGroups.set(0, 'huyi'); pool.relayGroupAt.set(0, 7); pool.knownSources.add(GLM);
  const pool2 = mkPool(true).load({ keys: [{ key: 'main-3333', group: 'a' }, { key: 'main-2222', group: 'b' }, { key: 'main-1111', group: 'a' }] }, pool);
  eq(pool2.KEYS.map(k => k.id), [idC, idB, idA], 'D5 池子重排后 KEYS 按新顺序，indexOf 按稳定 ID 找新位置');
  eq(pool2.indexOf(idA), 2, 'D5b indexOf(稳定 ID)');
  eq([pool2.keyCool.get(2), pool2.pairT(2, GLM), pool2.quota.get(2) && pool2.quota.get(2).model, pool2.relayGroups.get(2), pool2.pair503.has(KP.pairKey(2, GLM))], [nowK + 600000, nowK + 300000, GLM, 'huyi', true], 'D5c adopt：冷却 / 额度证据 / 503 记录 / 学到的分组按稳定 ID 跟着那把 key 走');
  eq([pool2.keyCool.has(0), pool2.keyCool.has(1), pool2.quota.has(1)], [false, false, false], 'D5d 新 key / 别的 key 不沾别人的状态');
  ok(pool2.knownSources.has(GLM), 'D5e knownSources 也接过来');
  const pool3 = mkPool(true).load({ keys: [{ key: 'main-2222', group: 'b' }] }, pool2);
  eq([pool3.KEYS.map(k => k.key), pool3.keyCool.size, pool3.pairCool.size, pool3.quota.size], [['main-2222'], 0, 0, 0], 'D6 被删的 key 立即不在池里，它的状态自然丢掉');
  eq(pool2.indexOf(KP.keyIdOf('no-such-key')), -1, 'D6b indexOf 不认识的 ID = -1');
  pool2.reset([GLM]);
  eq([pool2.pairCool.size, pool2.quota.has(2), pool2.keyCool.has(2), pool2.pair503.size], [0, false, true, 0], 'D7 reset(models)：只清这个模型的 pairCool / quota / pair503，key 自身的冷却保留');
  pool2.reset();
  eq([pool2.keyCool.size, pool2.quota.size], [0, 0], 'D7b reset() 全清');
  // 可用性 / 回探
  nowK = 1_000_000;
  const p5 = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'b' }] });
  eq([p5.candidates(GLM, true, nowK), p5.candidates(GLM, false, nowK)], [[0, 1], [KP.NO_KEY]], 'D8 候选：池子接管的请求按可用 key，客户端自带凭证走虚拟 key NO_KEY');
  p5.pairCool.set(KP.pairKey(KP.NO_KEY, GLM), nowK + 1000);
  eq(p5.candidates(GLM, false, nowK), [], 'D8b 虚拟 key 的那一格冷却中 → 没有候选');
  p5.keyCool.set(0, nowK + 5000);
  eq([p5.candidates(GLM, true, nowK), p5.usable(0, GLM, nowK), p5.usable(1, GLM, nowK), p5.usable(0, GLM, nowK + 5000)], [[1], false, true, true], 'D8c 一把 key 冷却 → 只剩另一把；到点恢复');
  p5.noteLevelDone(GLM, nowK, 'src|' + GLM);
  eq(p5.tryProbe(GLM, true, nowK, 'src|' + GLM), null, 'D9 noteLevelDone 之后 30 秒内不重复回探');
  const probe1 = p5.tryProbe(GLM, true, nowK + 30000, 'src|' + GLM);
  eq([probe1 && probe1.i, probe1 && probe1.tag], [1, '#2(…2222)'], 'D9b 到了回探间隔：放一个 half-open 探测，挑冷却最早到期的 key（tag 是 label 写法）');
  eq(p5.tryProbe(GLM, true, nowK + 31000, 'src|' + GLM), null, 'D9c 同一个模型同一时刻只放一个探测（probing）');
  p5.probeDone(GLM);
  eq(p5.tryProbe(GLM, true, nowK + 31000, 'src|' + GLM), null, 'D9d 探测结束后 probeAt 还在：不到下一个间隔不再放');
  p5.pairCool.set(KP.pairKey(1, GLM), nowK + 999999); p5.levelCool.set('src|' + GLM, nowK + 999999); p5.level503.set('src|' + GLM, { at: nowK, keys: new Set(['x']) });
  p5.probeSuccess(1, GLM, 'src|' + GLM);
  eq([p5.pairT(1, GLM), p5.levelCool.has('src|' + GLM), p5.level503.has('src|' + GLM), p5.keyCool.has(0)], [0, false, false, true], 'D9e probeSuccess：解除这一对 key×模型和整级 503；key 自身的冷却（401 / 封禁 / 明确额度）不跟着解除');
  const p6 = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'b' }] });
  eq(p6.noteNoChannel(0, GLM, 'g1', true, true, nowK + 300000, nowK, 'src|' + GLM), false, 'D10 一个分组回 503：还不算整级下线');
  eq(p6.noteNoChannel(1, GLM, 'g2', true, true, nowK + 300000, nowK, 'src|' + GLM), true, 'D10b 两个不同分组都回 503、链上还有下一级 → 整个模型按下线处理');
  eq([p6.level503Down('src|' + GLM, nowK), p6.candidates(GLM, true, nowK, 'src|' + GLM), p6.level503Down('src|' + GLM, nowK + 30 * 60e3)], [true, [], false], 'D10c 下线期间没有候选，LEVEL_DOWN_MS 之后恢复');
  const p7 = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'b' }] });
  p7.noteQuota(0, GLM, nowK + 1000, false);
  eq(p7.modelExhausted(GLM, nowK), false, 'D11 只有一把 key 报了额度错误：不算全池耗尽');
  p7.noteQuota(1, GLM, nowK + 1000, true);
  eq([p7.modelExhausted(GLM, nowK), p7.modelExhausted(GLM, nowK + 1001)], [true, false], 'D11b 所有 key 都有仍然有效的额度证据 → 全池耗尽；证据过期就不算');
  p7.noteQuota(0, GLM, nowK + 5000, false);
  p7.clearQuota(1, GLM);
  eq(p7.modelExhausted(GLM, nowK + 2000), false, 'D11c clearQuota 清掉一条证据 → 不再算全池耗尽');
  const t0 = at('23:00:00');
  eq(KP.coolUntil('no reset here', t0, 300000), t0 + 300000, 'D12 coolUntil：没写恢复时间 → 默认冷却');
  eq(KP.coolUntil('"2026-12-17 23:45:00 后可继续使用"', t0, 300000), t0 + 30 * 60e3, 'D12b 报文里的恢复时间（45 分钟后）最多信 30 分钟');
  eq(KP.coolUntil('"2026-12-17 23:03:00 后可继续使用"', t0, 300000), t0 + 300000, 'D12c 恢复时间比默认冷却还早 → 用默认冷却');
  eq(KP.coolUntil('2026-12-18 23:45:00 后可继续使用', t0, 60000), t0 + 60000, 'D12d 超过 12 小时的恢复时间不合理 → 用默认冷却');
  nowK = 1_000_000;
  const p8 = mkPool(true, { keyInfoOf: k => k === 'main-1111' ? { group: 'huyi', models: [GLM], at: nowK } : null }).load({ keys: [{ key: 'main-1111', group: 'a', account: 'acc' }], allow: ['client'] });
  p8.keyCool.set(0, nowK + 5 * 60e3);
  const ks = p8.keysOpenNow(nowK);
  eq([ks[0].upstream, ks[0].relayGroup, ks[0].state, ks[0].group, ks[0].account], ['new-api', 'huyi', 'cooling 5min', 'a', 'acc'], 'D13 keysOpenNow：冷却状态 cooling Nmin、探到的中转分组、账号');
  p8.knownSources.add(GLM);
  const fb = p8.fbOpenNow();
  ok(fb[GLM] && fb[GLM].using.includes('临时兜底') && fb[GLM].skip[0] === GLM && fb[GLM].until === new Date(nowK + 5 * 60e3).toISOString() && fb[GLM].down503.length === 0, 'D13b fbOpenNow：源模型这一级在熔断 → 跳过并记下最早恢复时间');
  const p9 = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }] });
  eq(p9.fbOpenNow(), {}, 'D13c 没有已知源模型 / 没有跳过的级：fbOpenNow 是空的');
  // shunned（2026-12-17f）：一个请求不再选的 key（发送前发现已经不可用 / 被删掉的，按稳定 ID 记）。正常选 key 的候选、key 轮换用的候选、half-open 回探挑的 key 都不带它们；
  // 这个请求没有能回探的 key 时不占回探的名额（probing / probeAt 都不动）—— 别的请求照常回探
  nowK = 1_000_000;
  const pS = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'a' }, { key: 'main-3333', group: 'a' }] });
  const shun = new Set([pS.KEYS[0].id]), allOf = () => new Set(pS.KEYS.map(k => k.id));
  eq([pS.candidates(GLM, true, nowK), pS.candidates(GLM, true, nowK, GLM, shun), pS.candidates(GLM, false, nowK, GLM, shun)], [[0, 1, 2], [1, 2], [KP.NO_KEY]], 'D14 candidates(…, skip)：这个请求不再选的 key 不在候选里；客户端自带凭证的虚拟 key 不受影响');
  const picksS = new Set(); for (let i = 0; i < 9; i++) picksS.add(pS.weightedPick(pS.candidates(GLM, true, nowK, GLM, shun), nowK));
  ok(picksS.size === 2 && picksS.has(1) && picksS.has(2) && [1, 2].includes(pS.choose(GLM, pS.candidates(GLM, true, nowK, GLM, shun), { keyId: pS.KEYS[0].id }, nowK)), 'D14b 拿这些候选轮换 / 选择：9 次只会落在 2222 / 3333 上；会话绑定的正好是被放弃的那把 → 不用它，在剩下的里面分一把');
  for (const i of [0, 1, 2]) pS.pairCool.set(KP.pairKey(i, GLM), nowK + (i + 1) * 60000);   // 三把都熔断：1111 最早到期、3333 最晚
  eq([pS.earliestKey(GLM), pS.earliestKey(GLM, shun), pS.earliestKey(GLM, allOf())], [0, 1, null], 'D14c earliestKey(…, skip)：回探 / 回探后的 key 轮换挑冷却最早到期的那把，跳过这个请求不再选的；全都被跳过 → null');
  const prS = pS.tryProbe(GLM, true, nowK, 'src|' + GLM, shun);
  eq([prS && prS.i, pS.probing.has(GLM), pS.probeAt.get('src|' + GLM)], [1, true, nowK], 'D14d tryProbe(…, skip)：half-open 回探用的是没被这个请求放弃的 key 里冷却最早到期的那把（2222），不是 1111');
  pS.probeDone(GLM);
  eq([pS.tryProbe(GLM, true, nowK + 30000, 'src|' + GLM, allOf()), pS.probing.has(GLM), pS.probeAt.get('src|' + GLM)], [null, false, nowK], 'D14e 这个请求能回探的 key 都被它自己放弃过 → 不回探；也不占回探的名额：probing 里没留东西、回探节奏没被它重置');
  const prO = pS.tryProbe(GLM, true, nowK + 30000, 'src|' + GLM);
  eq([prO && prO.i, prO && prO.tag], [0, '#1(…1111)'], 'D14f 紧接着的另一个请求（没放弃过 key）照常回探：同一时刻就能探 1111');
  // 权重 0（2026-12-17g）：组权重显式设成 0 = 暂停该组（0% 流量，不选、不回探、不算在全池耗尽里）；没写 = 默认按 1 算（groupsInfo 返回 weight: null）
  nowK = 1_000_000;
  const pW0 = mkPool(true).load({ keys: [{ key: 'main-1111', group: 'a' }, { key: 'main-2222', group: 'd' }, { key: 'main-3333', group: 'c' }], group_weights: { a: 2, d: 0 }, group_notes: { d: 'zy' } });
  eq([pW0.GROUP_WEIGHTS.d, pW0.groupWeight('a'), pW0.groupWeight('d'), pW0.groupWeight('c')], [0, 2, 0, 1], 'D15 load 保留显式 0 权重：groupWeight 区分 0（暂停）与未写（按 1 算）');
  eq(pW0.candidates(GLM, true, nowK), [0, 2], 'D15b 权重为 0 的组（d）不在候选中，也不被 weightedPick 选中');
  eq(pW0.weightedPick([1], nowK), null, 'D15c weightedPick 只剩权重 0 的组时返回 null');
  pW0.pairCool.set(KP.pairKey(0, GLM), nowK + 10000); pW0.pairCool.set(KP.pairKey(2, GLM), nowK + 20000);
  eq(pW0.earliestKey(GLM), 0, 'D15d earliestKey（回探）跳过权重 0 的组（d 的 2222 没冷却也不挑它）');
  pW0.noteQuota(0, GLM, nowK + 10000, false); pW0.noteQuota(2, GLM, nowK + 10000, false);
  eq([pW0.modelExhausted(GLM, nowK), pW0.groupsInfo().list], [true, [{ group: 'a', weight: 2, keys: 1, note: '', share: 66.7 }, { group: 'd', weight: 0, keys: 1, note: 'zy', share: 0 }, { group: 'c', weight: null, keys: 1, note: '', share: 33.3 }]], 'D15e modelExhausted 不被权重 0 的组拖住；groupsInfo 里 d 权重 0 / 0%、未配权重 c 为 null / 33.3%');
  // ================= E SessionStore =================
  console.log('=== E SessionStore ===');
  let stNow = 1_000_000;
  const k1 = 'a'.repeat(64), k2 = 'b'.repeat(64), k3 = 'c'.repeat(64), k4 = 'd'.repeat(64), k5 = 'e'.repeat(64), k6 = 'f'.repeat(64);
  const store = new SS.SessionStore({ now: () => stNow, max: 3, ttlMs: 60_000, primaryId: 'new-api' });
  ok(store.ensure(k1) && store.ensure(k2) && store.ensure(k3), 'E1 ensure 建记录，最多 max 条');
  const e4 = store.ensure(k4);
  eq([e4 && e4.key, store.map.has(k1), store.map.has(k2), store.map.size], [k4, false, true, 3], 'E1b 满了先淘汰最久没活动的（k1），新记录建成');
  store.begin(k2);
  const e5 = store.ensure(k5);
  eq([e5 && e5.key, store.map.has(k2), store.map.has(k3), store.map.has(k4)], [k5, true, false, true], 'E2 在途（active）的会话不淘汰：先淘汰 k3，k4 留着');
  store.setForce(k4, { model: GLM, as: GLM, at: stNow });
  const e6 = store.ensure(k6);
  eq([e6 && e6.key, store.map.has(k5), store.map.has(k4), store.map.has(k2)], [k6, false, true, true], 'E2b 强制了模型的会话排在最后淘汰：active（k2）和 force（k4）都不动，先淘汰 k5');
  const s2 = new SS.SessionStore({ now: () => stNow, max: 2, primaryId: 'new-api' });
  s2.begin(k1); s2.begin(k2);
  const o2 = s2.ensure(k3);
  eq([o2, s2.overflow, s2.map.size], [null, 1, 2], 'E3 所有会话都在途（active）：不淘汰，返回 null（有界过载），overflow++');
  const s2b = new SS.SessionStore({ now: () => stNow, max: 2, primaryId: 'new-api' });
  s2b.begin(k1); s2b.setForce(k2, { model: GLM, as: GLM, at: stNow });
  const e3b = s2b.ensure(k3);
  eq([e3b && e3b.key, s2b.map.has(k1), s2b.map.has(k2)], [k3, true, false], 'E3b 没有别的可淘汰时才动强制了的会话（它不在途 → 被淘汰），在途的留着');
  // begin / end / sweep
  stNow = 1_000_000;
  const s3 = new SS.SessionStore({ now: () => stNow, max: 10, ttlMs: 60000, primaryId: 'new-api' });
  const b1 = s3.begin(k1);
  eq([b1.active, s3.peek(k1).last], [1, stNow], 'E4 begin：active +1、刷新活跃时间');
  s3.end(k1, stNow + 1000);
  eq([s3.peek(k1).active, s3.peek(k1).lastCompleted], [0, stNow + 1000], 'E4b end：active -1、记 lastCompleted');
  stNow += 120000;
  s3.setNote(k1.slice(0, 12), '备注');
  s3.begin(k2);
  stNow += 120000;
  s3.setForce(k3, { model: GLM, as: GLM, at: stNow });
  stNow += 120000;
  const swept = s3.sweep(stNow);
  eq([swept, s3.peek(k1) === null, s3.peek(k2) !== null, s3.peek(k3) !== null], [1, true, true, true], 'E5 sweep：过期的（且不在途、没强制）被清掉；在途 / 强制的留着');
  ok(s3.notes.has(k1.slice(0, 12)), 'E5b 备注不跟着会话淘汰（会话回来还能显示）');
  // confirm：generation / CAS
  const s4 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  eq(s4.confirm(k1, GLM, { model: GLM, providerId: 'new-api', keyId: 'id1', keyTail: '1234', group: 'a', by: 'requested-model' }, 0, 1000), true, 'E6 confirm(gen 0)：新绑定写进去');
  let bb = s4.binding(k1, GLM);
  eq([bb.model, bb.providerId, bb.since, bb.trusted, bb.gen], [GLM, 'new-api', 1000, true, 1], 'E6b 绑定字段：model / provider / since / trusted / gen = 1');
  eq(s4.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 0, 2000), false, 'E7 旧 generation（0）的应答晚到：不覆盖新绑定');
  eq(s4.binding(k1, GLM).model, GLM, 'E7b 绑定还是原来的');
  eq(s4.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model' }, 1, 3000), true, 'E7c 带对的 generation（1）：更新成功');
  bb = s4.binding(k1, GLM);
  eq([bb.gen, bb.since], [2, 1000], 'E7d 同 model / provider 再确认：since 保持第一次的时间，gen 递增');
  eq([s4.confirm(k1, GLM, { model: GLM, providerId: 'new-api', keyId: 'k2', keyTail: '5678', by: 'requested-model' }, 2, 4000), s4.binding(k1, GLM).since], [true, 1000], 'E7e 换 key 但同 model / provider：since 仍保留第一次确认的时间');
  s4.confirm(k1, FLASH, { model: FLASH, providerId: 'opencode', by: 'requested-model' }, 0, 5000);
  eq([s4.binding(k1, GLM).model, s4.binding(k1, FLASH).model, s4.binding(k1, 'kimi-k3')], [GLM, FLASH, null], 'E8 同一会话不同逻辑模型各绑各的（互不覆盖）；没绑定的返回 null');
  // 夜间恢复目标（绑定可选字段 restore；按 requested 隔离）
  const s5 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s5.confirm(k1, GLM, { model: GLM, providerId: 'new-api', keyTail: '1234', group: 'a', by: 'requested-model', want: KIMI }, 0, 1000);
  eq(s5.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 2000), true, 'E9 夜间迁移（night-switch）确认到 flash');
  const b5 = s5.binding(k1, GLM), nm = b5.restore;
  eq(nm && [nm.model, nm.providerId, nm.keyTail, nm.group, nm.by, nm.want, nm.trusted, nm.confirmed], [GLM, 'new-api', '1234', 'a', 'requested-model', KIMI, true, true], 'E9b 迁移前已有真实绑定时：恢复目标完整保留迁移前 binding（含 by / want / key / trusted）');
  eq([b5.model, b5.providerId, b5.by], [FLASH, 'opencode', 'night-switch'], 'E9c 实际绑定是夜间迁移后的 flash@opencode，恢复目标只存在可选字段里');
  eq(s5.confirm(k1, GLM, { model: KIMI, providerId: 'new-api', by: 'existing-binding', want: GLM }, 2, 3000), true, 'E10 恢复目标失败、兜底模型成功接管：确认实际应答模型');
  const b5f = s5.binding(k1, GLM);
  eq([b5f.model, b5f.restore?.model, b5f.gen], [KIMI, GLM, 3], 'E10b 兜底成功时记录实际应答模型（kimi），恢复目标保留到安全点重评');
  eq(s5.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model', clearRestore: true }, 3, 5000), true, 'E10c 恢复目标成功确认（clearRestore）');
  eq([s5.binding(k1, GLM).model, s5.binding(k1, GLM).gen, s5.binding(k1, GLM).trusted, s5.binding(k1, GLM).restore], [GLM, 4, true, undefined], 'E10d 恢复提交走 confirm：绑定回到 glm，gen 单调 +1，trusted，恢复记录清掉');
  eq(s5.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model' }, 3, 6000), false, 'E10e 旧 generation（3）晚到：不能覆盖新绑定');
  const s6 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  eq(s6.confirm(k2, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 0, 2000, { model: GLM, providerId: 'new-api', by: 'requested-model' }), true, 'E11 夜间新建非 Flash 会话（没有 cur）：由 night-switch 的白天意图建立恢复目标');
  const b6 = s6.binding(k2, GLM), nm6 = b6.restore;
  eq([nm6 && nm6.model, nm6 && nm6.providerId, nm6 && nm6.keyTail, nm6 && nm6.group, nm6 && nm6.trusted, nm6 && nm6.confirmed], [GLM, 'new-api', '', '', false, false], 'E11b 合成目标不伪造已确认绑定 / Key / trusted（confirmed = false）');
  eq(s6.confirm(k2, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model', clearRestore: true }, 1, 3000), true, 'E11c 白天目标确认后清掉恢复记录');
  eq(s6.binding(k2, GLM).restore, undefined, 'E11d 已清掉');
  const s6b = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s6b.confirm(k3, GLM, { model: GLM, providerId: 'new-api', by: 'night-switch' }, 0, 1000);
  eq(s6b.binding(k3, GLM).restore, undefined, 'E11e 原本就在主站 / 没有发生模型变化的 night-switch 确认不产生恢复记录');
  // C13d：CAS 旧响应不能覆盖新绑定 / 不能复活或清错恢复记录；C13e：多 requested 隔离；C14：当前版 snapshot/restore 保留恢复记录
  const s13 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s13.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model' }, 0, 1000);
  s13.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 2000);
  eq(s13.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model', clearRestore: true }, 2, 3000), true, 'C13d 新 generation 的恢复确认成功');
  eq([s13.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 4000), s13.binding(k1, GLM).model, s13.binding(k1, GLM).gen, s13.binding(k1, GLM).restore], [false, GLM, 3, undefined], 'C13d2 旧 generation 的夜间确认晚到：CAS 拒绝，不覆盖新绑定、不复活恢复记录');
  const s13m = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s13m.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model' }, 0, 1000);
  s13m.confirm(k1, KIMI, { model: KIMI, providerId: 'new-api', by: 'requested-model' }, 0, 1000);
  s13m.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 2000);
  s13m.confirm(k1, KIMI, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 2000);
  s13m.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model', clearRestore: true }, 2, 3000);
  eq([s13m.binding(k1, GLM).restore, s13m.binding(k1, KIMI).restore?.model, s13m.binding(k1, KIMI).gen], [undefined, KIMI, 2], 'C13e 同 Session 多 requested：清掉 GLM 的恢复记录不影响 KIMI 自己的（各自隔离、gen 独立）');
  const s14 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s14.confirm(k1, GLM, { model: GLM, providerId: 'new-api', keyTail: '1234', group: 'a', by: 'requested-model' }, 0, 1000);
  s14.confirm(k1, GLM, { model: FLASH, providerId: 'opencode', by: 'night-switch' }, 1, 2000);
  const snap14 = s14.snapshot(2500);
  eq(snap14[0][1].bindings[0].length, 9, 'C14 当前新版状态文件：有恢复目标时绑定项带第 9 项（旧格式迁移不要求）');
  const s14r = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s14r.restore(snap14, { statsOf: null, providerOf: () => 'new-api' });
  const b14 = s14r.binding(k1, GLM), r14 = b14?.restore;
  eq([b14?.model, b14?.providerId, b14?.trusted, b14?.gen, r14?.model, r14?.providerId, r14?.keyTail, r14?.group, r14?.by, r14?.trusted, r14?.confirmed], [FLASH, 'opencode', false, 0, GLM, 'new-api', '1234', 'a', 'requested-model', true, true], 'C14b 保存 / 重启读回后恢复标记仍在（实际绑定 + 恢复目标字段完整）');
  eq([s14r.confirm(k1, GLM, { model: GLM, providerId: 'new-api', by: 'requested-model', clearRestore: true }, 0, 3000), s14r.binding(k1, GLM).model, s14r.binding(k1, GLM).restore], [true, GLM, undefined], 'C14c 读回后目标成功确认：绑定更新、恢复记录清掉');
  // byShort / adopt
  const s7 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s7.ensure(k1);
  eq(s7.byShort(k1.slice(0, 12))[0], k1, 'E12 byShort：按 12 位摘要找完整键');
  s7.map.delete(k1); s7.map.set(k1.slice(0, 12), { key: k1.slice(0, 12), last: 0, bindings: new Map() });
  s7.adopt(k1);
  ok(s7.map.has(k1) && !s7.map.has(k1.slice(0, 12)), 'E12b adopt：旧版 12 位键换成完整键（从页面 JSON 转来的）');
  // snapshot / restore
  const s8 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s8.confirm(k1, GLM, { model: GLM, providerId: 'new-api', keyId: 'id1', keyTail: '1234', group: 'a', by: 'requested-model', want: FLASH }, 0, 1000);
  s8.setForce(k1, { model: GLM, as: 'glm-5.4[1m]', at: 1500 });
  const snap8 = s8.snapshot(2000);
  eq(snap8.length, 1, 'E13 snapshot：每个会话一条');
  eq(snap8[0][1].bindings[0].slice(0, 4), [GLM, GLM, 'new-api', '1234'], 'E13b 绑定只存模型 / provider / key 末 4 位（没有 key 本身）');
  ok(!JSON.stringify(snap8).includes('keyId'), 'E13c 快照不含 keyId（更不含 key 明文）');
  const s9 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s9.restore(snap8, { statsOf: null, forceOk: f => f && typeof f.model === 'string' ? { model: f.model, as: String(f.as || ''), at: Number(f.at) || 0 } : null, providerOf: () => 'new-api' });
  const b9 = s9.binding(k1, GLM);
  eq([b9 && b9.model, b9 && b9.providerId, b9 && b9.keyTail, b9 && b9.group, b9 && b9.by, b9 && b9.want, b9 && b9.trusted, b9 && b9.gen], [GLM, 'new-api', '1234', 'a', 'requested-model', FLASH, false, 0], 'E14 restore：绑定读回；读回的绑定是 untrusted / gen 0（重启后夜间不享宽限）');
  eq(s9.forceOf(k1), { model: GLM, as: 'glm-5.4[1m]', at: 1500 }, 'E14b 强制记录读回');
  const s10 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s10.restore([['1'.repeat(64), { last: 1000, glm: true }, null, null]], { statsOf: null, providerOf: () => 'opencode' });
  const lb = s10.binding('1'.repeat(64), FLASH);
  eq(lb && [lb.model, lb.providerId, lb.by, lb.trusted], [GLM, 'new-api', 'weekday-peak', false], 'E15 16h 旧状态里的 glm 标记：读成 flash → glm@new-api 的绑定（by weekday-peak），不当作可信绑定');
  const s11 = new SS.SessionStore({ now: () => stNow, primaryId: 'new-api' });
  s11.restore([[k1, { last: 1, bindings: [['bad']] }], ['not-a-key', {}], [k2, { last: 2, bindings: [[GLM, GLM, 'new-api']] }]], { statsOf: null });
  ok(s11.map.has(k2) && !s11.map.has('not-a-key') && !s11.map.has(k1), 'E16 restore：不合法的项只丢那一项（缺字段的绑定丢掉、不像会话的键跳过）');

  // ================= F Telemetry =================
  console.log('=== F Telemetry ===');
  const big = 3_000_000_000;
  const dA = TE.dense([0, 5, 3, 9]);
  eq([dA.reduce((a, v) => a + v, 0), dA[0], dA[3], TE.dense([143, 2])[143]], [14, 5, 9, 2], 'F1 dense：稀疏对（槽位, 值）还原成 144 格数组');
  ok(TE.dense([0, 5, 144, 1]) === null && TE.dense([0, 5, 1]) === null && TE.dense([0, 0]) === null && TE.dense([0, -1]) === null, 'F1b dense：槽位越界 / 长度奇数 / 非正数 → null（整份不要）');
  const bigA = TE.dense([0, big], true);
  ok(bigA instanceof Float64Array && bigA[0] === big, 'F2 dense(big)：Float64Array 存得下 30 亿（超过 Int32）');
  ok(TE.dense([0, big]) === null, 'F2b 普通计数槽还是 Int32：超过 0x7fffffff 拒绝');
  eq(TE.sparse(bigA), [0, big], 'F2c sparse 回写：30 亿原样');
  const S1 = at('12:00:00');
  const redactor = PA.makeRedactor([{ key: 'main-secret-1234', label: '#1(…1234)' }]);
  const tel = new TE.Telemetry({ now: () => S1, primaryName: 'new-api', redact: redactor });
  tel.recentMax = 2;
  const rec = (over = {}) => ({ session: 'abcdef123456', upstream: 'new-api', requested: GLM, model: GLM, via: '', key: '#1(…1234)', group: 'a', status: 200, served: 200, t0: S1, at: S1, ms: 10, kb: 1, gz: 0, read: 0, ttfb: 0, tokens: { read: 1, create: 2, input: 3, output: big }, gen: 100, outcome: 'complete', attempts: 1, switches: 0, reason: '', err: '', ...over });
  tel.noteRequest(rec());
  tel.noteRequest(rec({ tokens: { read: 0, create: 0, input: 5, output: 0 }, gen: 0 }));
  tel.noteRequest(rec({ served: 503, status: 503 }));
  eq(tel.RECENT.length, 2, 'F3 noteRequest：最近记录只留 recentMax 条');
  { // 2027-01-02a F3z：首字节分段字段（pre / rty / uph / cw）的 recentOf 白名单与归一
    const okSeg = tel.recentOf(rec({ pre: 100.4, rty: 20, uph: 50, cw: 15, ttfb: 170 }));
    eq([okSeg.pre, okSeg.rty, okSeg.uph, okSeg.cw], [100, 20, 50, 15], 'F3z1 recentOf：合法的 pre / rty / uph / cw 保留（小数取整）');
    const negSeg = tel.recentOf(rec({ pre: -3, rty: -1, uph: -10, cw: -2 }));
    eq([negSeg.pre, negSeg.rty, negSeg.uph, negSeg.cw], [0, 0, 0, 0], 'F3z2 recentOf：负分段归成 0');
    const badSeg = tel.recentOf(rec({ pre: '100', rty: null, uph: 'x' }));
    eq(['pre' in badSeg, 'rty' in badSeg, 'uph' in badSeg, 'cw' in badSeg], [false, false, false, false], 'F3z3 recentOf：非数字分段不补字段（缺省的 cw 也不补）');
    const oldSeg = tel.recentOf(rec());
    eq(['pre' in oldSeg, 'rty' in oldSeg, 'uph' in oldSeg, 'cw' in oldSeg], [false, false, false, false], 'F3z4 recentOf：旧格式记录原样形状，不多加空字段');
  }
  const tpool = mkPool(true).load({ keys: [{ key: 'main-1234', group: 'a' }], group_weights: { a: 1 }, allow: ['client'] });
  const ctx = { primary: tpool, fbOpen: () => ({}), chainOrder: () => [], providers: [{ name: 'new-api', inFlight: 0, queued: 0, maxConcurrent: null, pool: tpool }] };
  {
    const bill = new TE.Telemetry({ now: () => S1 });
    bill.noteRequest(rec());
    bill.noteRequest(rec({ upstream: 'opencode', billing: 'subscription' }), 0.0000153);
    bill.noteRequest(rec({ upstream: 'opencode', billing: 'free', via: 'demo-free' }), 8);
    bill.noteRequest(rec({ upstream: 'zhipu', billing: 'free', via: 'glm-4-flash' }));
    bill.noteRequest(rec({ upstream: 'opencode' }));
    bill.noteRequest(rec({ upstream: 'opencode', served: 503 }), 12);
    const restored = new TE.Telemetry({ now: () => S1 });
    restored.restore(bill.snapshot(S1));
    for (const t of [bill, restored]) {
      const v = t.usageData(S1, ctx);
      eq([v.total, v.cost, v.unpriced, v.failed, v.models.find(x=>x.model===GLM)?.cost, v.series.find(x=>x.group==='opencode/a')?.cost],
        [5, 0.0100153, 1, 1, 0.0100153, 0.0000153], '19e 混合计费与持久化，免费、未报价、失败分开');
      const later = S1 + 86400000;
      t.noteRequest(rec({ t0: later, upstream: 'opencode', billing: 'free' }));
      eq([t.usageData(later, ctx).cost,t.usageData(later, ctx).unpriced], [0,0], '19e 跨日槽位清理');
    }
    const pc = CS.validateGoFreeConfig({ proxy_models: ['Beam-Contributor'] });
    ok(GF.usesGoProxy(pc, 'beam-contributor') && !GF.usesGoProxy(pc, 'other-free'), '19e 代理按模型精确匹配');
    assert.throws(() => CS.validateGoFreeConfig({ proxy_models: ['go-free'] }));
  }
  const u = tel.usageData(S1, ctx);
  eq(u.tokens, { read: 1, create: 2, input: 8, output: big }, 'F4 usageData：token 合计按四项相加，output 30 亿不溢出（Float64 环）');
  eq(u.series.map(s => [s.group, s.calls]), [['a', 2]], 'F4b 按组的调用数（只算 2xx 开始应答的）');
  eq([u.failed, u.byProviderModel], [1, [{ provider: 'new-api', model: GLM, calls: 2, cost: 0.02, unpriced: 0 }]], 'F4c 没成功的调用记在 failed；归属是"实际应答的 provider × 模型"');
  eq(u.models.map(m => [m.model, m.calls, m.tokens.output]), [[GLM, 2, big]], 'F4d 模型合计与 token 一致');
  {
    const tReal = new TE.Telemetry({ now: () => S1, primaryName: 'new-api' });
    tReal.noteRequest(rec({ ms: 500, gen: 200, tokens: { read: 0, create: 0, input: 10, output: 100 } }));
    const uReal = tReal.usageData(S1, ctx);
    eq([uReal.tps, uReal.tpsOut, uReal.tpsMs, uReal.models[0].tps, uReal.models[0].tpsMs], [200, 100, 500, 200, 500], 'F4e usageData 速率按端到端总耗时 rec.ms 计算（实际速率，而非 rec.gen）');
  }
  tel.noteAttempt({ attempts: 2, failures: { concurrent: 1, 'model-quota': 1 }, switched: true, outcome: 'complete', afterSwitch: true, cacheHit: true });
  tel.noteAttempt({ attempts: 1, failures: {}, outcome: 'incomplete' });
  tel.noteAttempt({ attempts: 1, failures: { timeout: 1 }, outcome: 'error' });
  const v = tel.view();
  eq([v.requests, v.attempts, v.amplification, v.switches, v.failures, v.sse, v.afterSwitch, v.protocolErrors, v.failedAttempts], [3, 4, 1.33, 1, { concurrent: 1, 'model-quota': 1, timeout: 1 }, { complete: 1, incomplete: 1, error: 1 }, { hits: 1, total: 1, rate: 100 }, 0, 3], 'F5 noteAttempt / view：attempt 与 request 分开计数、放大率、失败分类、SSE 结果、切换后缓存命中');
  tel.recordQuota({ k: tpool.KEYS[0], model: GLM, kind: 'quota', body: '{"error":{"message":"[2056] 额度用尽"}}', idx: 0, relayGroupOf: () => 'huyi', now: S1 });
  tel.recordQuota({ k: tpool.KEYS[0], model: GLM, kind: 'key', body: '{"error":{"message":"rate limit"}}', idx: 0, relayGroupOf: () => 'huyi', now: S1 });
  const u2 = tel.usageData(S1, ctx);
  eq([u2.quota.total, u2.quota.rows.length, u2.quota.rows[0].group, u2.quota.rows[0].key, u2.quota.rows[0].model, u2.quota.rows[0].relayGroup, { ...u2.quota.rows[0].codes }], [2, 1, 'a', '#1(*1234)', GLM, 'huyi', { 2056: 1, 限额: 1 }], 'F5b recordQuota：按"组 × key × 模型"归并，额度类记错误码、key 自身限额记"限额"');
  const snapT = { recent: tel.RECENT, ...tel.snapshot(S1) };   // 入口保存时就是这样拼的：最近记录 + tele.snapshot()
  const tel2 = new TE.Telemetry({ now: () => S1, primaryName: 'new-api' });
  const info = tel2.restore(snapT);
  eq([info.recent, info.quota, tel2.RECENT.length], [2, 1, 2], 'F6 restore：最近记录和额度行读回');
  const u3 = tel2.usageData(S1, ctx);
  eq([u3.tokens, u3.series.map(s => s.calls), u3.quota.total, tel2.view()], [u.tokens, [2], 2, v], 'F6b restore 后 24 小时用量、token（30 亿）、额度、累计指标都和存盘前一致');
  const tel3 = new TE.Telemetry({ now: () => S1, primaryName: 'new-api' });
  const i3 = tel3.restore({ recent: [{ bad: true }], use: { tick: [1, 2], fail: 'x', upstream: { k: [0, 'x'] } }, metrics: { attempts: -1, requests: 'x', failures: { ok: 1, bad: -2 } } });
  eq([tel3.RECENT.length, tel3.view().attempts, tel3.view().requests, tel3.view().failedAttempts, i3.slots], [0, 0, 0, 1, 0], 'F7 restore 容错：坏记录 / 坏槽 / 越界指标都忽略，只收认得的非负值');
  const telR = new TE.Telemetry({ now: () => S1, primaryName: 'new-api', redact: redactor });
  const rc = telR.recentOf({ model: GLM, upstream: 'new-api', at: 5, status: 200, ms: 3, key: 'main-secret-1234', err: 'sk-1234567890abcdef leaked', reason: 'x'.repeat(100), outcome: 'weird', extra: 'nope', session: 'abcdef1234567890' });
  eq([rc.key, rc.err, rc.reason.length, rc.outcome, rc.extra, rc.session], ['#1(…1234)', 'sk-*** leaked', 60, '', undefined, 'abcdef123456'], 'F8 recentOf：只取认识的字段、脱敏、截断，不认识的 outcome → 空串');
  eq([telR.recentOf(null), telR.recentOf({ model: 'x' })], [null, null], 'F8b 不像一条记录的项 → null');
  { const rE = telR.recentOf({ model: GLM, upstream: 'new-api', at: 5, status: 200, ms: 3, effort: 'low', effortForced: true }); eq([rE.effort, rE.effortForced], ['low', true], 'F8c recentOf 认合法的思考级别标签（2026-12-22e）'); }
  { const rX = telR.recentOf({ model: GLM, upstream: 'new-api', at: 5, status: 200, ms: 3, effort: 'xhigh', effortForced: true }); eq([rX.effort, rX.effortForced], ['xhigh', true], 'F8e recentOf 认 xhigh 思考级别标签（2026-12-25c）'); }
  { const rB = telR.recentOf({ model: GLM, upstream: 'new-api', at: 5, status: 200, ms: 3, effort: 'turbo', effortForced: true }); eq(['effort' in rB, 'effortForced' in rB], [false, false], 'F8d recentOf 丢弃非法思考级别（不带 effortForced 孤儿字段）'); }
  const s0 = tel.slot(S1), sNext = tel.slot(S1 + 600e3), sBack = tel.slot(S1 + 144 * 600e3);
  eq([sNext, sBack, tel.useByModel.get(GLM)[sBack]], [(s0 + 1) % TE.USE_N, s0, 0], 'F9 slot：换到新的 10 分钟桶时同一槽位清零（144 个桶绕一圈后回到同一格）');
  // ================= G ProviderAdapter =================
  console.log('=== G ProviderAdapter ===');
  eq(PA.bodyModel(Buffer.from('{"model":"glm-5.4[1m]","messages":[]}'), MR.canon), [GLM, 'glm-5.4[1m]'], 'G1 bodyModel：只读开头 256 字节拿到归一名字和原文');
  eq(PA.bodyModel(Buffer.from('{"max_tokens":1,"model":"DeepSeek-V4.1-Flash"}'), MR.canon), [FLASH, 'DeepSeek-V4.1-Flash'], 'G1b model 不在开头：退回整份 JSON 解析');
  eq(PA.bodyModel(Buffer.from('not json'), MR.canon), ['', ''], 'G1c 不是 JSON → 空');
  eq(PA.swapModel(Buffer.from('{"model":"glm-5.4","messages":[1]}'), 'glm-5.4[1m]').toString(), '{"model":"glm-5.4[1m]","messages":[1]}', 'G2 swapModel：开头快路径只换 model 那一段值，其余字节不动');
  eq(JSON.parse(PA.swapModel(Buffer.from('{"x":1,"model":"a"}'), 'b').toString()).model, 'b', 'G2b model 不在开头：解析整份再换');
  eq([PA.parseRequest(Buffer.from('{"model":"x"}')), PA.parseRequest(Buffer.from('[1]')), PA.parseRequest(Buffer.from('nope'))], [{ model: 'x' }, null, null], 'G3 parseRequest：对象；数组 / 坏 JSON → null');
  const hdr = { 'x-api-key': 'ck', cookie: 'a=b', 'proxy-authorization': 'x', authorization: 'Bearer client', 'content-type': 'application/json' };
  PA.authHeaders('anthropic', false, hdr, 'up-key');
  eq([hdr.authorization, hdr['x-api-key'], hdr.cookie, hdr['proxy-authorization'], hdr['content-type']], ['Bearer up-key', undefined, undefined, undefined, 'application/json'], 'G4 专用上游：删掉客户端的 x-api-key / cookie / proxy-authorization，改 Bearer 池子里的 key');
  throws(() => PA.authHeaders('anthropic', false, {}, null), /missing upstream credential/, 'G4b 专用上游没给 key → 抛错');
  const hdr2 = { 'x-api-key': 'client', authorization: 'Bearer client' };
  PA.authHeaders('anthropic', true, hdr2, 'pool-key');
  eq([hdr2.authorization, hdr2['x-api-key']], ['Bearer pool-key', 'pool-key'], 'G4c 主站用池子里的 key：两种认证头都换掉');
  const hdr3 = { 'x-api-key': 'client', authorization: 'Bearer client' };
  PA.authHeaders('anthropic', true, hdr3, null);
  eq([hdr3.authorization, hdr3['x-api-key']], ['Bearer client', 'client'], 'G4d 主站不带池子 key：客户端的凭证原样保留');
  const red = PA.makeRedactor([{ key: 'main-secret-1234', label: '#1(…1234)' }]);
  eq([red('key main-secret-1234 here'), red('sk-1234567890abcdef'), red('oc_abcdefgh1234')], ['key #1(…1234) here', 'sk-***', 'oc_***'], 'G5 makeRedactor：认识的 key 换成"序号(末 4 位)"，其它像 key 的串脱成 sk-*** / oc_***');
  const KR = /invalid token|无效的令牌|令牌已过期|令牌额度|用户额度|预付费额度|已被封禁|请求数限制|速率限制|rate.?limit|无权访问|无权使用|无可用渠道|token (?:has been |is )?expired|insufficient (?:token|user|pre-?paid) quota|(?:has been |is )banned|no permission|access denied|no available channel|model_not_found|no access to model/i;
  const FR = /2056|Token Plan|使用上限|公平使用/;
  const cls = (status, body, over = {}) => PA.classifyError({ status, body, pooled: true, primary: true, fbOn: true, now: 1000, cooldownMs: 300000, coolUntil: () => 424242, patterns: { KEY: KR, FB: FR }, ...over });
  eq(cls(403, '{"error":{"message":"concurrent limit reached"}}').kind, 'concurrent', 'G6 403 并发限流 → concurrent（走本地退避重试）');
  let c = cls(403, '{"error":{"type":"<nil>","message":"Concurrency limit triggered: Potential API key leakage or unauthorized service distribution has been detected. Access is currently restricted. To appeal or resolve this issue, please contact code@***.ai. (request id: 202612241526362892642218268d9d6v7IiT0xr)"}}');
  eq([c.kind, c.reason, c.scope, c.until, c.quotaRecord], ['concurrent', '并发限流', null, 0, null], 'G6a1 403 Concurrency limit triggered（kimi-k3.2-flash 线上原文）→ concurrent：不冷却 key、不记额度');
  eq(cls(403, '{"error":{"message":"当前并发数已达上限，请稍后重试"}}').kind, 'concurrent', 'G6a2 403 中文并发数限流 → concurrent');
  eq(cls(403, '{"error":{"message":"Access is currently restricted. To appeal or resolve this issue, please contact code@***.ai."}}').kind, 'pass', 'G6a3 对照：无并发关键词的 403 限制文案 → pass（不误判为并发重试）');
  c = cls(403, '{"error":{"message":"用户已被封禁"}}');
  eq([c.kind, c.scope, c.until, c.quotaRecord], ['key', 'key', 1000 + PA.KEY_BANNED_MS, null], 'G6b 403 封禁 → key 冷却 30 分钟');
  c = cls(403, '{"error":{"message":"该令牌无权访问模型 minimax-m4"}}');
  eq([c.kind, c.keyOnly, c.scope, c.until], ['key', true, 'key-model', 1000 + PA.KEY_NOMODEL_MS], 'G6c 403 令牌没开这个模型 → 只熔断 key×模型 30 分钟（keyOnly）');
  c = cls(403, '{"error":{"message":"令牌额度已用尽"}}');
  eq([c.kind, c.scope, c.until, c.quotaRecord], ['key', 'key', 424242, 'key'], 'G6d 403 令牌额度 → key 冷却（按报文恢复时间 / 默认），记额度');
  c = cls(401, '{"error":{"message":"invalid token"}}');
  eq([c.kind, c.scope, c.until], ['key-invalid', 'key', 1000 + PA.KEY_INVALID_MS], 'G6e 401（池子 key）→ key 无效 60 分钟');
  eq(cls(401, 'nope', { pooled: false }).kind, 'pass', 'G6f 401（客户端自带凭证）→ 原样交回（不归池子管）');
  c = cls(503, '{"error":{"message":"分组 huyi 下模型 minimax-m4 无可用渠道"}}');
  eq([c.kind, c.group, c.nomodel, c.until], ['no-channel', 'huyi', true, 1000 + PA.KEY_NOMODEL_MS], 'G7 503 分组下没有渠道 → no-channel，认出分组名和"没有渠道"');
  c = cls(503, 'no available channel');
  eq([c.kind, c.nomodel, c.until], ['no-channel', true, 1000 + PA.KEY_NOMODEL_MS], 'G7b 503 英文 no available channel → 同上');
  eq([cls(503, 'upstream unavailable').kind, cls(503, 'upstream unavailable').until, cls(503, 'x', { fbOn: false }).kind], ['no-channel', 1000 + 300000, 'pass'], 'G7c 其它 503（fbOn）按默认冷却时长；fbOn = false 的 503 原样交回');
  c = cls(429, '{"error":{"message":"rate limit reached"}}');
  eq([c.kind, c.scope, c.quotaRecord], ['key-limit', 'key', 'key'], 'G8 429 主站报文命中 key 限额 → key-limit（换 key）');
  eq(cls(429, '{"error":{"message":"whatever"}}', { primary: false }).kind, 'key-limit', 'G8b 专用上游的 429 一律 key-limit');
  c = cls(429, '{"error":{"message":"[2056] Token Plan 用量上限"}}');
  eq([c.kind, c.scope, c.code, c.reason, c.quotaRecord], ['model-quota', 'key-model', '2056', '额度错误 2056', 'quota'], 'G8c 429 命中额度模式（2056）→ model-quota：熔断 key×模型并记下错误码');
  eq(cls(429, '{"error":{"message":"quota exceeded"}}').kind, 'pass', 'G8d 429 没配额度的报文 → 原样交回');
  eq(cls(429, '{"error":{"message":"quota exceeded"}}', { peakGlm: true }).kind, 'model-quota', 'G8e 时段分流到 GLM 的会话：GLM 上的额度类 429 → model-quota');
  eq(cls(400, 'bad').kind, 'pass', 'G8f 400 → pass');
  eq(cls(413, 'Payload Too Large').kind, 'pass', 'G8g 413 在 classifyError 里维持 pass（不冷却 key、不记额度；由入口单独转自动压缩）');
  // 2027-01-01a：上游 /v1/messages 的 413（如公司 new-api 前面 Istio/Envoy 10 MiB 请求体上限）→ 触发 Claude Code 自动压缩的 400 prompt is too long
  const p413 = typeof PA.promptTooLongFor413 === 'function' ? PA.promptTooLongFor413 : () => null;
  const r413a = p413({ context_window: 1048576 });
  eq(r413a, { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1048577 tokens > 1048576 maximum' } } }, 'G13a promptTooLongFor413：已知窗口 1048576 → HTTP 400 invalid_request_error，message 精确为 prompt is too long: 1048577 tokens > 1048576 maximum');
  ok(/^prompt is too long: \d+ tokens > \d+ maximum$/.test(r413a?.body?.error?.message || ''), 'G13b message 满足 Claude Code 精确全匹配 ^prompt is too long: \\d+ tokens > \\d+ maximum$（不带 request_too_large 前缀、不带后缀）');
  eq(p413({ context_window: 1000000 })?.body?.error?.message, 'prompt is too long: 1000001 tokens > 1000000 maximum', 'G13c 窗口 1000000（glm-5.3-flash 等）→ 1000001 > 1000000');
  eq([p413(null), p413(undefined), p413({}), p413({ context_window: 'unknown' }), p413({ context_window: 0 }), p413({ context_window: -1 }), p413({ context_window: '999' })].map(x => x?.body?.error?.message), Array(7).fill('prompt is too long: 200001 tokens > 200000 maximum'), 'G13d 窗口缺失 / unknown / 非正数 / 字符串一律回退默认 200000（N = 200001）');
  eq([PA.bodyEffort(Buffer.from(JSON.stringify({ model: 'glm-5.4', messages: [{ role: 'user', content: 'x' }], thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, stream: true }))), PA.bodyEffort(Buffer.from('{"output_config":{"format":{"type":"json_schema"},"effort":"max"}}')), PA.bodyEffort(Buffer.from('{"output_config":{"effort":"xhigh"}}')), PA.bodyEffort(Buffer.from('{"output_config":{"effort":"turbo"}}')), PA.bodyEffort(Buffer.from('{"model":"glm-5.4"}')), PA.bodyEffort(Buffer.from('{"other":{"effort":"high"}}')), PA.bodyEffort(null)], ['low', 'max', 'xhigh', '', '', '', ''], 'G12 bodyEffort（2026-12-25c）：只读 output_config.effort 五档（含 xhigh），无 output_config / 非法值 / 别的字段里的 effort 一律空串');
  // 2026-12-22c：429 并发数限流（kimi-k3.2-flash "concurrent request limit"）→ concurrent（换 key / 退避重试），不走 key-limit / model-quota / pass
  const KC = "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again. (request id: 202612220924576234016968268d9d6zarYzxGN)";
  c = cls(429, JSON.stringify({ error: { message: KC, type: 'rate_limit_error' } }));
  eq([c.kind, c.reason, c.scope, c.until, c.quotaRecord, c.quotaEvidence, c.rotate], ['concurrent', '并发限流（429）', null, 0, null, false, false], 'G10 429 concurrent request limit（kimi 限流原文）→ concurrent：不冷却 key、不记额度');
  eq(cls(429, 'rate limit: too many concurrent requests').kind, 'concurrent', 'G10b 429 同时带 rate limit 字样和并发限流字样 → 按并发限流处理（优先于 key-limit）');
  eq(cls(429, '当前并发数已达上限，请稍后重试').kind, 'concurrent', 'G10c 429 中文并发数限流 → concurrent');
  c = cls(429, '{"error":{"type":"<nil>","message":"Concurrency limit triggered: Potential API key leakage or unauthorized service distribution has been detected. Access is currently restricted."}}');
  eq([c.kind, c.reason], ['concurrent', '并发限流（429）'], 'G10c2 429 Concurrency limit triggered → concurrent（429）');
  eq(cls(429, KC, { primary: false }).kind, 'key-limit', 'G10d 非主站（专用上游）的 429 维持原样 key-limit（新分支只管主站）');
  eq(cls(429, KC, { fbOn: false }).kind, 'pass', 'G10e fbOn = false 的 429 不接管（照旧透传）');
  eq(cls(429, '[1308] Token Plan 使用上限').kind, 'model-quota', 'G10f 429 额度 1308 不因为限流分支改变 → 仍是 model-quota');
  {   // applyEffort：写 output_config.effort、保留 output_config 其它键、thinking 统一成 adaptive
    const b1 = Buffer.from(JSON.stringify({ model: 'glm-5.4', max_tokens: 100, thinking: { type: 'disabled' }, output_config: { format: { type: 'json_schema' }, effort: 'high' }, messages: [{ role: 'user', content: 'hi' }] }));
    const o1 = JSON.parse(PA.applyEffort(b1, 'low').toString('utf8'));
    eq([o1.model, o1.max_tokens, o1.thinking.type, o1.output_config.effort, o1.output_config.format.type, o1.messages[0].content], ['glm-5.4', 100, 'adaptive', 'low', 'json_schema', 'hi'], 'G11 applyEffort：disabled 改 adaptive，effort 覆盖旧值，output_config.format 和 messages 原样保留');
    const o2 = JSON.parse(PA.applyEffort(Buffer.from(JSON.stringify({ model: 'kimi-k3.2-flash', thinking: { type: 'enabled', budget_tokens: 1024 } })), 'max').toString('utf8'));
    eq([o2.thinking.type, 'budget_tokens' in o2.thinking, o2.output_config.effort], ['adaptive', false, 'max'], 'G11b applyEffort：enabled + budget_tokens 改成纯 adaptive（不与 effort 抢控制）');
    const o3 = JSON.parse(PA.applyEffort(Buffer.from(JSON.stringify({ model: 'glm-5.4', thinking: { type: 'adaptive', display: 'omitted' } })), 'medium').toString('utf8'));
    eq(o3.thinking, { type: 'adaptive', display: 'omitted' }, 'G11c applyEffort：已是 adaptive 的 thinking 原样保留');
    const o4 = JSON.parse(PA.applyEffort(Buffer.from(JSON.stringify({ model: 'MiniMax-M3.1-Flash', thinking: { type: 'disabled' } })), 'xhigh').toString('utf8'));
    eq([o4.thinking.type, o4.output_config.effort], ['adaptive', 'xhigh'], 'G11d applyEffort：支持写 xhigh');
  }
  {   // 2026-12-25c：FORCE_EFFORTS / normalizeEfforts / mapEffort / capOverrides.efforts / extractCatalogEfforts
    eq(MR.FORCE_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max'], 'G13a FORCE_EFFORTS 含五档（含 xhigh）');
    eq([MR.normalizeEfforts(['MAX', 'low', 'none', 'minimal', 'low', 'high']), MR.normalizeEfforts(['none', 'minimal']), MR.normalizeEfforts([]) , MR.normalizeEfforts('low')], [['low', 'high', 'max'], null, null, null], 'G13b normalizeEfforts：去重、大小写归一、过滤 none/minimal、保持五档顺序');
    eq([MR.mapEffort('xhigh', ['low', 'high', 'max']), MR.mapEffort('medium', ['low', 'high', 'max']), MR.mapEffort('xhigh', ['low', 'medium', 'high']), MR.mapEffort('low', ['high', 'max']), MR.mapEffort('high', ['low', 'high', 'max']), MR.mapEffort('turbo', ['low', 'high', 'max']), MR.mapEffort('', ['low', 'high', 'max'])], ['max', 'high', 'high', 'high', 'high', '', ''], 'G13c mapEffort：就近映射且等距向上取整');
    const ov = MR.capOverrides({ 'kimi-k3.2-flash@new-api': { efforts: ['MAX', 'LOW', 'high'] }, 'glm-5.4': { 'new-api': { efforts: ['low', 'medium'] } } });
    const regE = new MR.ModelRegistry({ primaryId: 'new-api', overrides: ov });
    eq([regE.caps('kimi-k3.2-flash', 'new-api').efforts, regE.caps('glm-5.4', 'new-api').efforts, regE.caps('glm-5.3-flash', 'new-api').efforts], [['low', 'high', 'max'], ['low', 'medium'], null], 'G13d capOverrides 接受两种写法的 efforts 并归一，未覆盖为 null');
    throws(() => MR.capOverrides({ 'glm-5.4@new-api': { efforts: [] } }), /efforts/, 'G13e capOverrides 拒绝空 efforts');
    throws(() => MR.capOverrides({ 'glm-5.4@new-api': { efforts: ['low', 'turbo'] } }), /efforts/, 'G13f capOverrides 拒绝非法 efforts');
    const catEff = GF.extractCatalogEfforts([
      { id: 'opencode_go/kimi-k3.2-flash', type: 'chat', capabilities: { reasoning: { supported: true, effort: ['max', 'low', 'high'] } } },
      { id: 'deepseek-v4.1-flash', type: 'chat', capabilities: { reasoning: { supported: true, effort: ['none', 'low', 'high', 'max'] } } },
      { id: 'MiniMax-M3.1-Flash', type: 'chat', capabilities: { reasoning: { supported: true, effort: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } } },
      { id: 'iceman-contributor-free', type: 'chat', capabilities: { reasoning: { supported: true } } },
      { id: 'jev-1.16', type: 'decision', capabilities: { reasoning: { supported: true, effort: ['low'] } } },
      { id: 'text-embedding-3-small', type: 'embedding', capabilities: { reasoning: { supported: true, effort: ['low'] } } },
    ]);
    eq([...catEff.entries()], [['kimi-k3.2-flash', ['low', 'high', 'max']], ['deepseek-v4.1-flash', ['low', 'high', 'max']], ['minimax-m3.1-flash', ['low', 'medium', 'high', 'xhigh', 'max']]], 'G13g extractCatalogEfforts：提取付费/免费 chat 模型思考档位、跳过 decision/embedding 与无 effort 数组项、过滤 none/minimal');
  }
  eq(PA.quotaMsg(JSON.stringify({ error: { message: '  hello   world  ' } })), 'hello world', 'G9 quotaMsg：取 error.message、压空白');
  eq(PA.quotaMsg('sk-1234567890abcdef bad'), 'sk-*** bad', 'G9b quotaMsg 脱敏');
  eq([PA.quotaMsg(''), PA.quotaMsg('x'.repeat(1000)).length], ['（上游未返回错误信息）', 400], 'G9c 空报文 / 超长截断 400');
  let utNow = 5000;
  const ut = new PA.UsageTracker(() => utNow);
  ut.push(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":4,"output_tokens":1}}}\n\n'));
  eq(ut.tok, [10, 0, 4, 1], 'G10 UsageTracker：message_start 里的 usage 取到 [input, create, read, output]');
  utNow = 6000;
  ut.push(Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n'));
  eq(ut.firstTokAt, 6000, 'G10b 第一个 content_block_delta 到达的时刻记成 firstTokAt');
  ut.push(Buffer.from('event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":12,"output_tokens":7}}\n\n'));
  eq(ut.tok, [12, 0, 4, 7], 'G10c message_delta 的 usage 按字段取最大值（累计量只增不减）');
  const ut2 = new PA.UsageTracker(() => 1);
  const uj = 'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":13,"cache_creation_input_tokens":2,"output_tokens":9}}\n\n';
  ut2.push(Buffer.from(uj.slice(0, 60))); ut2.push(Buffer.from(uj.slice(60)));
  eq(ut2.tok, [13, 2, 0, 9], 'G10d usage 对象被切在两个 chunk 里：留到下一块拼上再解析');
  eq(PA.normalizeUsage(undefined, [10, 2, 4, 7]), { read: 4, create: 2, input: 10, output: 7 }, 'G11 normalizeUsage：input 是没走缓存那部分，create 是这次写进缓存的，read 是缓存读，output 原样');
  eq(PA.normalizeUsage({ usage: 'input-includes-cache' }, [40, 0, 40, 7]), { read: 40, create: 0, input: 0, output: 7 }, 'G11b 有依据的 input-includes-cache（kimi-k3）：input == read 时按 0 算');
  eq(PA.normalizeUsage(undefined, [40, 0, 40, 7]), { read: 40, create: 0, input: 40, output: 7 }, 'G11c 别的模型不拿"两个数相等"猜');
  eq(PA.normalizeUsage(undefined, null), null, 'G11d 没有 usage → null');
  const evs = [];
  const decA = PA.sseDecoder((type, data) => evs.push([type, data]));
  const stream = sseText(['message_start', { type: 'message_start', message: { usage: { input_tokens: 12 } } }], ['content_block_delta', { type: 'content_block_delta', delta: { text: '你好，世界' } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }], ['message_stop', { type: 'message_stop' }]);
  const rawS = Buffer.from(stream.replace(/\n/g, '\r\n'), 'utf8');
  const cut = rawS.indexOf(Buffer.from('你', 'utf8')) + 1;
  decA(rawS.subarray(0, cut)); decA(rawS.subarray(cut, cut + 17)); decA(rawS.subarray(cut + 17)); decA.end();
  eq(evs.map(e => e[0]), ['message_start', 'content_block_delta', 'message_delta', 'message_stop'], 'G12 sseDecoder：CRLF、跨 chunk、UTF-8 切在多字节中间 → 四个事件各解码一次');
  eq([JSON.parse(evs[1][1]).delta.text, JSON.parse(evs[2][1]).usage.output_tokens], ['你好，世界', 3], 'G12b 跨块的 UTF-8 拼回正确的汉字，data 是完整 JSON');
  const evs2 = [];
  const decB = PA.sseDecoder((t, d) => evs2.push([t, d]));
  decB(Buffer.from('event: x\ndata: line1\ndata: line2\n\n')); decB.end();
  eq(evs2, [['x', 'line1\nline2']], 'G12c 多行 data 用换行拼起来（同 SSE 规范）');
  const so = PA.streamOutcome();
  const decC = PA.sseDecoder(so.event);
  decC(Buffer.from(sseText(['message_start', { type: 'message_start', message: { usage: { input_tokens: 1 } } }], ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }], ['message_stop', { type: 'message_stop' }])));
  decC.end();
  eq([so.complete, so.stopReason, so.usageSeen, so.error, so.events], [true, 'end_turn', true, '', 3], 'G13 streamOutcome：走到 message_stop → complete，拿到 stop_reason 和 usageSeen');
  const so2 = PA.streamOutcome(); so2.event('message_start', '{}');
  const so3 = PA.streamOutcome(); so3.event('error', JSON.stringify({ type: 'error', error: { message: 'overloaded' } }));
  eq([so2.complete, so2.error, so2.events, so3.complete, so3.error], [false, '', 1, false, 'overloaded'], 'G13b 没有 message_stop（断流）→ 不完整；error 事件 → 记下错误原文');

  // ================= H ConfigStore =================
  console.log('=== H ConfigStore ===');
  const def = CS.validateConfig({});
  eq([def.model_switch_policy, def.key_pick, def.night_opencode_enabled, def.night_switch_grace_seconds, def.session_max, def.session_ttl_minutes, def.recent_page_count], ['aggressive', 'session-sticky', true, 300, 50, 4320, 40], 'H1 默认值：策略 aggressive、key_pick session-sticky、夜间开 300s 宽限、会话 50（24c 起，此前 100）/ 4320 分钟（3 天）、调用记录 40');
  eq([def.concurrent_limit_mode, def.adaptive_queue_timeout_s, def.adaptive_concurrency_boost], ['adaptive', 90, 2], 'H1c 并发限流默认值：concurrent_limit_mode = adaptive、adaptive_queue_timeout_s = 90、adaptive_concurrency_boost = 2');
  eq([def.max_request_bytes, def.max_buffered_bytes, def.max_queued, def.queue_timeout_ms, def.upload_idle_timeout_ms, def.retry_budget_ms, def.max_attempts, def.persist_interval_s], [64 * 1024 * 1024, 512 * 1024 * 1024, 128, 120000, 120000, 120000, 12, 300], 'H1b 资源 / 重试默认值：64MiB / 512MiB / 128 / 120s / 120s / 120s / 12 次 / 300s');
  const rnd = CS.validateConfig({ key_pick: 'random' });
  ok(rnd.key_pick === 'session-sticky' && rnd.warnings.some(w => /random/.test(w)), 'H2 key_pick = random：迁移成 session-sticky 并告警一次');
  ok(CS.validateConfig({ key_pick: 'sticky' }).key_pick === 'sticky' && !CS.validateConfig({}).warnings.length, 'H2b sticky 仍可配置；默认配置没有告警');
  const rrules = CS.validateConfig({ routing_rules: [{ id: 'x', phase: 'intent', priority: 1, action: { type: 'useRequestedModel' } }], model_capabilities: { 'glm-5.4@new-api': { vision: 'unknown' } } });
  eq([rrules.routing_rules.length, rrules.model_capabilities['glm-5.4@new-api'].vision], [1, 'unknown'], 'H3 routing_rules / model_capabilities 原样带进归一后的配置（不再被丢掉）');
  ok(CS.validateConfig({ unknown_key: 1 }).warnings.some(w => /不认识/.test(w) && /unknown_key/.test(w)), 'H3b 不认识的配置项告警并忽略');
  const cfgErrs = [
    [{ model_switch_policy: 'yolo' }, /model_switch_policy/, 'H4 非法 model_switch_policy'],
    [{ night_switch_grace_seconds: 601 }, /night_switch_grace_seconds/, 'H4a 宽限 > 600'],
    [{ night_switch_grace_seconds: -1 }, /night_switch_grace_seconds/, 'H4b 宽限 < 0'],
    [{ night_providers: [] }, /night_providers/, 'H4c 空夜间 provider 名单'],
    [{ night_providers: 'opencode' }, /night_providers/, 'H4d night_providers 不是数组'],
    [{ night_opencode_from: '25:00' }, /night_opencode_from/, 'H4e 时间格式错'],
    [{ night_model: 'a b' }, /night_model/, 'H4f night_model 带空白'],
    [{ max_request_bytes: 100 }, /max_request_bytes/, 'H4g max_request_bytes 太小'],
    [{ max_request_bytes: 2 * 1024 * 1024, max_buffered_bytes: 1024 * 1024 }, /max_buffered_bytes/, 'H4h 缓冲预算比单请求上限还小'],
    [{ max_attempts: 0 }, /max_attempts/, 'H4i max_attempts 至少 1'],
    [{ retry_jitter: 0.9 }, /retry_jitter/, 'H4j retry_jitter 超范围'],
    [{ retry_waits_ms: [-1] }, /retry_waits_ms/, 'H4k 退避毫秒数不能为负'],
    [{ routing_rules: {} }, /routing_rules/, 'H4l routing_rules 不是数组'],
    [{ model_capabilities: [] }, /model_capabilities/, 'H4m model_capabilities 不是对象'],
    [{ fallbacks: { a: ['b', 'a'] } }, /不能指向自己/, 'H4n 兜底链不能指向自己'],
    [{ fallbacks: { a: ['b', 'B'] } }, /重复/, 'H4n2 兜底链里归一后重复的候选（b 和 B）拒绝'],
    [{ fallbacks: { 'GLM-5.4[1m]': ['glm-5.4'] } }, /不能指向自己/, 'H4n3 带后缀的键归一后和候选同名 = 指向自己'],
    [{ fallback_error_pattern: '(' }, /fallback_error_pattern/, 'H4o 非法正则'],
    [{ recent_page_pass_sha256: 'abc' }, /recent_page_pass_sha256/, 'H4p 口令哈希不是 64 位十六进制'],
    [{ night_opencode_enabled: 'yes' }, /night_opencode_enabled/, 'H4q 布尔项写成了字符串'],
    [{ concurrent_limit_mode: 'bogus' }, /concurrent_limit_mode/, 'H4r 非法 concurrent_limit_mode'],
    [{ adaptive_queue_timeout_s: 0 }, /adaptive_queue_timeout_s/, 'H4s adaptive_queue_timeout_s < 1'],
    [{ adaptive_queue_timeout_s: 601 }, /adaptive_queue_timeout_s/, 'H4t adaptive_queue_timeout_s > 600'],
    [{ adaptive_queue_timeout_s: 1.5 }, /adaptive_queue_timeout_s/, 'H4u adaptive_queue_timeout_s 非整数'],
    [{ adaptive_concurrency_boost: -1 }, /adaptive_concurrency_boost/, 'H4w adaptive_concurrency_boost < 0'],
    [{ adaptive_concurrency_boost: 17 }, /adaptive_concurrency_boost/, 'H4x adaptive_concurrency_boost > 16'],
    [{ adaptive_concurrency_boost: 1.5 }, /adaptive_concurrency_boost/, 'H4y adaptive_concurrency_boost 非整数'],
  ];
  for (const [cc, re, what] of cfgErrs) throws(() => CS.validateConfig(cc), re, what);
  eq([CS.validateConfig({ concurrent_limit_mode: 'legacy', adaptive_queue_timeout_s: 30 }).concurrent_limit_mode, CS.validateConfig({ concurrent_limit_mode: 'smooth', adaptive_queue_timeout_s: 60 }).concurrent_limit_mode, CS.validateConfig({ concurrent_limit_mode: 'adaptive', adaptive_queue_timeout_s: 30 }).adaptive_queue_timeout_s, CS.validateConfig({ adaptive_concurrency_boost: 0 }).adaptive_concurrency_boost, CS.validateConfig({ adaptive_concurrency_boost: 16 }).adaptive_concurrency_boost], ['legacy', 'smooth', 30, 0, 16], 'H4v concurrent_limit_mode = legacy/smooth/adaptive、adaptive_queue_timeout_s 与 adaptive_concurrency_boost（0/16）校验通过');
  eq(CS.validateConfig({ primary_models: ['kimi-k3.2-flash', 'Kimi-K3.2-Flash', ' glm-5.4 ', 'MiniMax-M3.1-Flash'] }).primary_models, ['kimi-k3.2-flash', 'glm-5.4', 'MiniMax-M3.1-Flash'], 'H4z primary_models 按归一去重保留首次大小写');
  throws(() => CS.validateConfig({ primary_models: 'glm-5.4' }), /primary_models/, 'H4z2 非数组 primary_models 拒绝');
  throws(() => CS.validateConfig({ primary_models: ['bad model'] }), /primary_models/, 'H4z3 含空白 primary_models 拒绝');
  const k32Cap = MR.CAPABILITIES['kimi-k3.2-flash']?.['new-api'];
  const k32Sw = MR.validateSwitch({
    to: { logicalModel: 'kimi-k3.2-flash', providerId: 'new-api', caps: k32Cap },
    from: { logicalModel: GLM, providerId: 'new-api', caps: MR.CAPABILITIES[GLM]['new-api'] },
    policy: 'aggressive', forced: false, midLoop: false, estimate: 100000, maxTokens: 4096, needs: { tools: true },
  });
  eq([k32Cap?.context_window, k32Cap?.max_output_tokens, k32Cap?.thinking, k32Cap?.vision, k32Cap?.tool_use, k32Sw.ok], [1048576, 1048576, 'forced', true, true, true], 'A_k32 CAPABILITIES 含 kimi-k3.2-flash 且安全点从 glm-5.4 切回通过硬校验');
  const fb2 = CS.validateConfig({ fallbacks: { 'GLM-5.4': 'kimi-k3', 'kimi-k3': ['glm-5.4'], 'MiniMax-M3.1-Flash': ['glm-5.3-flash'] } });
  eq([fb2.fallbacks['glm-5.4'], fb2.fallbacks['kimi-k3'], fb2.fallbacks['minimax-m3.1-flash'], fb2.warnings.length], [['kimi-k3'], ['glm-5.4'], ['glm-5.3-flash'], 0], 'H4n4 双向兜底（glm-5.4 ↔ kimi-k3）合法：2026-12-17c 起不再当成环；值保留上游那边的写法');
  eq(Object.keys(CS.validateConfig({ fallbacks: {} }).fallbacks), [], 'H4n5 fallbacks 里不写 minimax-m4 = 它没有兜底链（模型本身照常能请求、照常换 key）');
  eq(CS.validateConfig({ persist_interval_s: 1 }).persist_interval_s, 300, 'H5 persist_interval_s = 1（小于 2）→ 用默认 300');
  eq(CS.parseCli(['--port=123', '--retry-waits=10,20', '--night-opencode-enabled=false', '--fallbacks=a:b,c:d1:d2', '--night_providers=opencode,commandcode']), { port: 123, retry_waits_ms: [10, 20], night_opencode_enabled: false, fallbacks: { a: 'b', c: ['d1', 'd2'] }, night_providers: ['opencode', 'commandcode'] }, 'H6 parseCli：--key=value，- 当 _，--retry-waits 简写，布尔 false，列表');
  const tmp = path.join(sb.dir, 'cfg'); fs.mkdirSync(tmp, { recursive: true });
  const cfgFile = path.join(tmp, 'relay-proxy.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ recent_refresh_s: 5, night_opencode_enabled: true, port: 4019 }));
  const cstore = new CS.ConfigStore({ file: cfgFile, cli: CS.parseCli(['--night_opencode_enabled=false', '--port=9999']), log: () => {} });
  eq([cstore.load().recent_refresh_s, cstore.state], [5, 'ok'], 'H7 ConfigStore.load：读出配置文件');
  const rd = cstore.read();
  eq([rd.night_opencode_enabled, rd.port], [false, 4019], 'H7b 命令行覆盖只作用于 HOT_KEYS（night_opencode_enabled 被覆盖；port 是启动项不改）');
  const applied = []; let badNext = false;
  const apply = cc => { if (badNext) throw Error('bad config'); applied.push(cc.recent_refresh_s); };
  eq([cstore.poll(apply), applied.length], [true, 0], 'H8 poll：文件没变 → 不调用 apply');
  const touch = ms => fs.utimesSync(cfgFile, new Date(ms), new Date(ms));
  fs.writeFileSync(cfgFile, JSON.stringify({ recent_refresh_s: 7 })); touch(Date.now() + 5000);
  eq([cstore.poll(apply), applied, cstore.reloads, cstore.state], [true, [7], 1, 'ok'], 'H8b 文件改了且合法 → apply 新配置，reloads++');
  badNext = true;
  fs.writeFileSync(cfgFile, JSON.stringify({ recent_refresh_s: 8 })); touch(Date.now() + 10000);
  eq([cstore.poll(apply), cstore.state, /bad config/.test(cstore.error), cstore.reloads], [false, 'invalid', true, 1], 'H8c apply 抛错 → 状态 invalid、记下原因、沿用旧快照（reloads 不加）');
  eq([cstore.poll(apply), cstore.state, applied.length], [false, 'invalid', 1], 'H8d 文件没再改之前一直如实报告 invalid（不会因为 mtime 没变就谎报生效）');
  badNext = false;
  fs.writeFileSync(cfgFile, '{oops'); touch(Date.now() + 15000);
  cstore.poll(apply);
  ok(cstore.state === 'invalid' && /JSON 写坏了/.test(cstore.error), 'H8e 文件写坏成非法 JSON → JSON 写坏了 + 原因，还是 invalid');
  fs.writeFileSync(cfgFile, JSON.stringify({ recent_refresh_s: 9 })); touch(Date.now() + 20000);
  eq([cstore.poll(apply), applied, cstore.state, cstore.error], [true, [7, 9], 'ok', ''], 'H8f 改回合法 → 再次生效，状态恢复 ok');
  const af = path.join(tmp, 'atomic.txt');
  await CS.writeFileAtomic(af, 'one');
  ok(fs.readFileSync(af, 'utf8') === 'one' && !fs.readdirSync(tmp).some(f => f.startsWith('.syncthing.')), 'H9 writeFileAtomic：写入目标文件且没有留下 .tmp 临时文件');
  await Promise.all([CS.writeFileAtomic(af, 'aaa'), CS.writeFileAtomic(af, 'bbb')]);
  eq(fs.readFileSync(af, 'utf8'), 'bbb', 'H9b 同一个文件的写串行排队（后写的一步到位）');
  const tokFile = sb.write('cfg/tok.txt', 'alt-1234\n');
  eq(CS.readPoolConfig({ token_file: tokFile }), { group_weights: { a: 1 }, keys: [{ key: 'alt-1234', group: 'a', weight: 1 }] }, 'H10 readPoolConfig：token_file（一行令牌）→ 只有一把 key 的池');
  const kpFile = sb.write('cfg/keys.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] });
  eq([CS.readPoolConfig({ key_pool_file: kpFile }), CS.readPoolConfig({})], [{ keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] }, {}], 'H10b key_pool_file → JSON 原样读；都没配 → 空对象');

  // ================= I Transport =================
  console.log('=== I Transport ===');
  const epInf = TR.makeEndpoint('big', 'http://127.0.0.1:1', 0), ep100 = TR.makeEndpoint('h100', 'http://127.0.0.1:1', 100), ep3 = TR.makeEndpoint('h3', 'http://127.0.0.1:1', 3);
  eq([epInf.sockets, ep100.sockets, ep3.sockets, ep3.limit], [Infinity, 100, 64, 3], 'I1 连接池上限跟着并发槽走：槽位不设上限 → 不设上限；100 槽 → 100 条；小槽位至少 64');
  throws(() => TR.makeEndpoint('bad', 'ftp://127.0.0.1/x', 0), /invalid upstream/, 'I1b 非法协议抛错');
  throws(() => TR.makeEndpoint('bad', 'http://u:p@127.0.0.1/x', 0), /invalid upstream/, 'I1c 上游网址不能带用户名口令');
  const tr = new TR.Transport({ now: () => 1_000_000, limits: { maxRequestBytes: 5, maxBufferedBytes: 100, maxQueued: 2, queueTimeoutMs: 40, uploadIdleTimeoutMs: 40 }, gzip: { level: 6, minBytes: 10 } });
  eq(tr.filterHeaders({ 'content-type': 'text/plain', 'content-length': '5', 'transfer-encoding': 'chunked', connection: 'keep-alive', 'content-encoding': 'gzip', 'x-a': '1' }, false), { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'x-a': '1' }, 'I2 filterHeaders：去掉 hop-by-hop 和 length；没解开压缩就保留 content-encoding');
  eq(tr.filterHeaders({ 'content-encoding': 'gzip', 'x-a': '1' }, true), { 'x-a': '1' }, 'I2b 真的解开过才去掉 content-encoding');
  eq(tr.filterRequestHeaders({ host: 'x', 'accept-encoding': 'gzip', 'content-length': '5', 'x-api-key': 'k', authorization: 'Bearer z', 'content-type': 'application/json' }), { 'x-api-key': 'k', authorization: 'Bearer z', 'content-type': 'application/json' }, 'I2c filterRequestHeaders：去掉 Host / accept-encoding（要 identity）/ content-length，认证头保留');
  const gzBody = zlib.gzipSync(Buffer.from('{"a":"hello world"}'));
  const d1 = tr.decodeBody({ 'content-encoding': 'gzip' }, gzBody), d2 = tr.decodeBody({ 'content-encoding': 'gzip' }, Buffer.from('notgzip')), d3 = tr.decodeBody({}, Buffer.from('plain'));
  eq([d1.decoded, d1.body.toString(), d2.decoded, d2.body.toString(), d3.decoded], [true, '{"a":"hello world"}', false, 'notgzip', false], 'I3 decodeBody：有界解压 gzip 错误体；解不开按原样保留');
  const budget = tr.budget();
  eq([budget.add(60), budget.add(50), tr.buffered, tr.rejected.budget, budget.held], [true, false, 60, 1, 60], 'I4 Buffer 预算：放不下就拒绝并计数，放进的记账');
  budget.release(); budget.release();
  eq([tr.buffered, budget.held], [0, 0], 'I4b release 幂等：一次归零');
  eq([budget.add(60), tr.buffered, tr.rejected.budget, budget.held], [false, 0, 1, 0], 'I4c 2026-12-17e：预算关掉（请求已经结束）以后不再记账 —— add 返回 false、全局计数不变、不算一次预算拒绝');
  const bigJson = Buffer.from(JSON.stringify({ msg: '0123456789abcdefghij'.repeat(50) }));
  const gzRes = await tr.gzipFor({ gzipUntil: 0 }, { 'content-type': 'application/json' }, bigJson);
  ok(gzRes.gz && zlib.gunzipSync(gzRes.body).toString() === bigJson.toString(), 'I5 gzipFor：JSON ≥ 阈值且压完更小 → 压缩，解开是原文');
  const g1 = await tr.gzipFor({ gzipUntil: 0 }, { 'content-type': 'application/json' }, Buffer.from('{"a":1}'));
  const g2 = await tr.gzipFor({ gzipUntil: 0 }, { 'content-type': 'text/plain' }, Buffer.from('{"msg":"0123456789abcdefghij"}'));
  const g3 = await tr.gzipFor({ gzipUntil: 0 }, { 'content-type': 'application/json', 'content-encoding': 'gzip' }, Buffer.from('{"msg":"0123456789abcdefghij"}'));
  eq([g1.gz, g2.gz, g3.gz], [false, false, false], 'I5b 太小的 / 不是 JSON 的 / 客户端已经压缩过的：不压');
  const trQ = new TR.Transport({ limits: { maxRequestBytes: 100, maxBufferedBytes: 1000, maxQueued: 2, queueTimeoutMs: 40, uploadIdleTimeoutMs: 40 } });
  const epQ = trQ.addEndpoint('q', 'http://127.0.0.1:1', 1);
  eq(await trQ.acquire(epQ, new AbortController().signal), true, 'I6 acquire：有空槽立即拿到');
  const ac1 = new AbortController(), ac2 = new AbortController();
  const qp2 = trQ.acquire(epQ, ac1.signal), qp3 = trQ.acquire(epQ, ac2.signal);
  eq([trQ.queued, epQ.queue.size], [2, 2], 'I6b 满了 → FIFO 排队（queued = 2）');
  let qf = null; try { await trQ.acquire(epQ, new AbortController().signal); } catch (e) { qf = e; }
  eq([qf && qf.code, trQ.rejected.queue], ['queue-full', 1], 'I6c 队列到上限（maxQueued = 2）→ queue-full 拒绝并计数');
  trQ.release(epQ);
  eq([await qp2, trQ.queued, trQ.inFlight], [true, 1, 1], 'I6d release：槽位直接交给队首（FIFO），queued -1');
  ac2.abort();
  let ab = null; try { await qp3; } catch (e) { ab = e; }
  eq([ab && ab.code, trQ.queued], ['aborted', 0], 'I6e 排队时客户端中止 → 从队列撤掉并拒绝（aborted）');
  trQ.release(epQ);
  eq([trQ.inFlight, trQ.queued], [0, 0], 'I6f 槽位全部释放，计数归零');
  const trT = new TR.Transport({ limits: { maxRequestBytes: 100, maxBufferedBytes: 1000, maxQueued: 5, queueTimeoutMs: 20, uploadIdleTimeoutMs: 100 } });
  const epT = trT.addEndpoint('t', 'http://127.0.0.1:1', 1);
  await trT.acquire(epT, new AbortController().signal);
  let qt = null; try { await trT.acquire(epT, new AbortController().signal); } catch (e) { qt = e; }
  eq([qt && qt.code, trT.rejected.queueTimeout, trT.queued], ['queue-timeout', 1, 0], 'I7 排队超时（queue_timeout_ms）→ queue-timeout 拒绝并计数');
  trT.release(epT);
  const ps = new PassThrough();
  const pa = tr.readAll(ps, { maxBytes: 10, truncate: true });
  ps.write(Buffer.from('hello world!!'));
  eq([(await pa).toString(), ps.destroyed], ['hello worl', true], 'I8 readAll(truncate)：超过上限收满就结算并掐掉连接（先结算再 destroy）');
  const ps2 = new PassThrough();
  const pb = tr.readAll(ps2, { maxBytes: 5, truncate: false }).then(() => null, e => e);
  ps2.write(Buffer.from('123456789'));
  const eb = await pb;
  eq(eb && eb.code, 'upstream-too-large', 'I8b readAll(不 truncate) 超上限：按失败处理（upstream-too-large）');
  const ps3 = new PassThrough(), acR = new AbortController();
  const pc = tr.readAll(ps3, { signal: acR.signal }).then(() => null, e => e);
  acR.abort();
  const ec = await pc;
  eq([ec && ec.code, ps3.destroyed], ['aborted', true], 'I8c readAll：signal 中止 → aborted，连接销毁');
  const ps4 = new PassThrough();
  const pd = tr.readAll(ps4, { maxBytes: 100 });
  ps4.end(Buffer.from('abcdef'));
  eq((await pd).toString(), 'abcdef', 'I8d readAll：正常读完');
  const psr = new PassThrough();
  const rp = tr.readRequest(psr);
  psr.end(Buffer.from('abc'));
  eq((await rp).toString(), 'abc', 'I9 readRequest：读完客户端请求体');
  const rpl = new PassThrough();
  const elp = tr.readRequest(rpl).then(() => null, e => e);
  rpl.end(Buffer.from('123456'));
  const el = await elp;
  eq([el && el.code, tr.rejected.tooLarge], ['too-large', 1], 'I9b readRequest 超过 max_request_bytes → too-large 并计数');
  const rpi = new PassThrough(), keepAlive = setTimeout(() => {}, 300);   // 上传超时的计时器是 unref 的：测试里要有个 ref 着的计时器撑着事件循环
  const ei = await tr.readRequest(rpi).then(() => null, e => e);
  clearTimeout(keepAlive);
  eq(ei && ei.code, 'upload-idle', 'I9c readRequest：上传无进展超时 → upload-idle');
  const trB = new TR.Transport({ limits: { maxRequestBytes: 100, maxBufferedBytes: 4, maxQueued: 1, queueTimeoutMs: 40, uploadIdleTimeoutMs: 100 } });
  const bb2 = trB.budget(), psb = new PassThrough();
  const eb2p = trB.readRequest(psb, bb2).then(() => null, e => e);
  psb.end(Buffer.from('12345'));
  const eb2 = await eb2p;
  eq([eb2 && eb2.code, trB.rejected.budget], ['budget', 1], 'I9d 缓冲预算不够 → budget（503）拒绝并计数');
  let hitsS = 0;
  const srv = await serve((req, res) => { hitsS++; req.resume(); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok:' + req.url); });
  const trS = new TR.Transport({ limits: { maxRequestBytes: 100, maxBufferedBytes: 1000, maxQueued: 1, queueTimeoutMs: 40, uploadIdleTimeoutMs: 100 } });
  const epS = trS.addEndpoint('s', srv.url + '/base', 0);
  const blocked = await trS.requestSmall(epS, { method: 'GET', path: '/x', admitted: () => false });
  eq([blocked, hitsS], [{ blocked: true }, 0], 'I10 requestSmall：admitted() 说不行 → { blocked: true }，一个字节都不发');
  const got = await trS.requestSmall(epS, { method: 'GET', path: '/x' });
  eq([got.status, got.text, hitsS], [200, 'ok:/base/x', 1], 'I10b requestSmall：走连接池读一个小应答');
  const acS = new AbortController(); acS.abort();
  eq([await trS.requestSmall(epS, { method: 'GET', path: '/x', signal: acS.signal }), await trS.sleep(5), await trS.sleep(1000, acS.signal)], [null, true, false], 'I10c 已中止的 signal → requestSmall 返回 null；sleep 可中止（已中止 → false）');
  {                                                       // C04：send(admitted) 在 gzip / StreamBody / StreamBody.full 降级之后的最后一步同步检查，拒绝时不创建 request
    let hitsC4 = 0;
    const srvC4 = await serve((req, res) => { hitsC4++; req.resume(); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
    const trC4 = new TR.Transport({ limits: { maxRequestBytes: 1e6, maxBufferedBytes: 1e7, maxQueued: 1, queueTimeoutMs: 40, uploadIdleTimeoutMs: 200 }, gzip: { level: 6, minBytes: 1 } });
    const epC4 = trC4.addEndpoint('c4', srvC4.url, 0);
    const jsonC4 = Buffer.from(JSON.stringify({ pad: 'abcdefghij'.repeat(2000) }));
    let admittedCalls = 0;
    const eGz = await trC4.send(epC4, { method: 'POST', path: '/gzip', headers: { 'content-type': 'application/json' }, clientHeaders: { 'content-type': 'application/json' }, body: jsonC4, admitted: () => { admittedCalls++; return false; } }).then(() => null, e => e);
    eq([eGz instanceof TR.TransportError, eGz?.code, admittedCalls, hitsC4, trC4.gzCache.has(jsonC4)], [true, 'admission-denied', 1, 0, true], 'C04 gzip 路径：先等异步 gzip 完成（缓存里已有）才调用 admitted；返回假 → admission-denied，一个请求都没发');
    const mkSB = async text => { const ps = new PassThrough(), sb = new TR.StreamBody(ps, trC4, null); ps.write(Buffer.from(text)); ps.end(); await new Promise(r => setTimeout(r, 20)); return sb; };
    const sbStream = await mkSB(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }));
    const eSb = await trC4.send(epC4, { method: 'POST', path: '/stream', headers: { 'content-type': 'application/json' }, clientHeaders: { 'content-type': 'application/json' }, body: sbStream, admitted: () => false }).then(() => null, e => e);
    eq([eSb instanceof TR.TransportError, eSb?.code, hitsC4, sbStream.tap], [true, 'admission-denied', 0, null], 'C04b StreamBody 流式发送：创建 request 前同步 admitted 拒绝 → admission-denied，没开始 tap / 没发送');
    epC4.streamUntil = Date.now() + 60000;                // 让 send 走 StreamBody.full 降级（先收完整 body 再发）
    const sbFull = await mkSB(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hello' }] }));
    const eFull = await trC4.send(epC4, { method: 'POST', path: '/full', headers: { 'content-type': 'application/json' }, clientHeaders: { 'content-type': 'application/json' }, body: sbFull, admitted: () => false }).then(() => null, e => e);
    eq([eFull instanceof TR.TransportError, eFull?.code, hitsC4, !!sbFull.buf], [true, 'admission-denied', 0, true], 'C04c StreamBody.full 降级：完整 body 准备完成后 admitted 拒绝 → admission-denied，无发送');
    epC4.streamUntil = 0; admittedCalls = 0;
    const okSend = await trC4.send(epC4, { method: 'POST', path: '/ok', headers: { 'content-type': 'application/json' }, clientHeaders: { 'content-type': 'application/json' }, body: jsonC4, admitted: () => { admittedCalls++; return true; } });
    const okBody = await trC4.readAll(okSend.res); okSend.req.destroy();
    eq([okBody.toString(), admittedCalls, hitsC4], ['ok', 1, 1], 'C04d admitted 返回真：照常创建并发送请求');
    await srvC4.close();
  }
  // ---- I2 动态并发控制（AdaptiveConcurrency，2026-12-23a）----
  {
    let fakeT = 1_000_000;
    const adLogs = [];
    const ad = new TR.AdaptiveConcurrency({ now: () => fakeT, log: m => adLogs.push(m), baseProbeMs: 20000, maxProbeMs: 120000, idleResetMs: 300000, unlockLimit: 4, maxLimit: 8 });
    const K = 'new-api|kimi-k3.2-flash';
    // 1) 未限流快路径：不限并发，归零即删出 gates
    const g0 = await ad.acquire(K, null);
    eq([g0.queued, g0.probedUp, ad.isEngaged(K), ad.inFlightOf(K), ad.gates.size], [false, false, false, 1, 1], 'AC1 未限流时直接放行（limit=Infinity）');
    ad.release(K);
    eq([ad.inFlightOf(K), ad.gates.size], [0, 0], 'AC2 未限流归零后自动清理 gate（零稳态残留）');
    // 2) 冷启动 8 并发撞限流：6 个失败后收紧到 2，不提前放行排队者
    for (let i = 0; i < 8; i++) await ad.acquire(K, null, { priorityT0: fakeT + i });
    ad.releaseOnLimit(K); // 首撞：8 → 7（limit=7），后续到达请求进入排队
    let woke = false;
    const qLate = ad.acquire(K, null, { priorityT0: fakeT + 100 }).then(r => { woke = true; return r; });
    for (let i = 0; i < 5; i++) ad.releaseOnLimit(K);
    await new Promise(r => setTimeout(r, 10));
    eq([ad.limitOf(K), ad.inFlightOf(K), woke, ad.snapshot(fakeT)[0]?.queued], [2, 2, false, 1], 'AC3 冷启动 8 并发连报 6 次限流：上限精准收紧到 2，不提前唤醒排队者');
    // 3) EAF 优先级：较早 t0 的重试请求插到较晚新人前面
    const order = [];
    const qEarly = ad.acquire(K, null, { priorityT0: fakeT - 500 }).then(() => order.push('early'));
    const qLate2 = ad.acquire(K, null, { priorityT0: fakeT + 200 }).then(() => order.push('late2'));
    qLate.then(() => order.push('late1'));
    ad.release(K); ad.release(K);
    await Promise.all([qEarly, qLate]);
    ad.release(K);
    await qLate2;
    eq(order, ['early', 'late1', 'late2'], 'AC4 EAF 排队：t0 更早的重试请求优先于新到达请求');
    ad.release(K);
    // 4) AIMD 上探失败：翻倍退避探测间隔并退回 prevLimit
    fakeT += 21000;
    ad.markConfirmed(K); ad.release(K, { confirmed: true });
    ad.markConfirmed(K); ad.release(K, { confirmed: true });
    // 上述 2 次 2xx 后 successSince=2 >= max(2,2)，距 lastLimitAt >= 20s → 第 3 路触发上探 2→3
    const p1 = await ad.acquire(K, null), p2 = await ad.acquire(K, null), p3 = await ad.acquire(K, null);
    eq([p1.probedUp, p2.probedUp, p3.probedUp, ad.limitOf(K)], [false, false, true, 3], 'AC5 满 20s 且连续成功 ≥ 2 次后小步上探 2 → 3');
    ad.releaseOnLimit(K);
    eq([ad.limitOf(K), ad.snapshot(fakeT)[0]?.probeIntervalS], [2, 40], 'AC6 上探撞限流：退回 2 并把上探间隔翻倍（20s → 40s）');
    ad.release(K); ad.release(K);
    // 4b) 2026-12-23b：先结束的普通请求清掉 probingUp 后，上探请求自身撞限流（probedUp: true）仍必须翻倍退避
    {
      const K2 = 'new-api|probe-test';
      await ad.acquire(K2, null); await ad.acquire(K2, null); await ad.acquire(K2, null);
      ad.releaseOnLimit(K2); ad.release(K2); ad.release(K2); // limit = 2
      fakeT += 21000;
      ad.markConfirmed(K2); ad.release(K2, { confirmed: true });
      ad.markConfirmed(K2); ad.release(K2, { confirmed: true });
      await ad.acquire(K2, null); await ad.acquire(K2, null); const b3 = await ad.acquire(K2, null);
      ad.release(K2); // 模拟普通请求先结束，inFlight 降到 prevLimit(2) 清掉 s.probingUp
      ad.releaseOnLimit(K2, { probedUp: b3.probedUp });
      eq([b3.probedUp, ad.limitOf(K2) <= 2, ad.snapshot(fakeT).find(x => x.key === K2)?.probeIntervalS], [true, true, 40], 'AC6b 普通请求先结束清掉 probingUp 后，上探请求撞限流仍翻倍退避间隔（20s → 40s）');
      ad.release(K2);
      ad.gates.delete(K2);
    }
    // 5) AIMD 上探真并发确认：重置探测间隔为 20s，达 unlockLimit=4 后自动解除
    fakeT += 41000;
    ad.markConfirmed(K); ad.release(K, { confirmed: true });
    ad.markConfirmed(K); ad.release(K, { confirmed: true });
    const u1 = await ad.acquire(K, null), u2 = await ad.acquire(K, null), u3 = await ad.acquire(K, null);
    ad.markConfirmed(K, { probedUp: u1.probedUp }); ad.markConfirmed(K, { probedUp: u2.probedUp }); ad.markConfirmed(K, { probedUp: u3.probedUp });
    eq([ad.limitOf(K), ad.snapshot(fakeT)[0]?.probeIntervalS, ad.snapshot(fakeT)[0]?.totalProbeOk], [3, 20, 1], 'AC7 上探 3 路同时拿到 2xx（confirmed > prevLimit）：维持 3 且间隔重置 20s');
    ad.release(K, { confirmed: true }); ad.release(K, { confirmed: true }); ad.release(K, { confirmed: true });
    // 5b) 2026-12-23b：上探确认更新 lastChangeAt 后，1s 内即使凑够 successSince 也不能立刻连探 3→4
    {
      const K3 = 'new-api|probe-cooldown';
      await ad.acquire(K3, null); await ad.acquire(K3, null); await ad.acquire(K3, null);
      ad.releaseOnLimit(K3); ad.release(K3); ad.release(K3); // limit = 2
      fakeT += 21000;
      ad.markConfirmed(K3); ad.release(K3, { confirmed: true });
      ad.markConfirmed(K3); ad.release(K3, { confirmed: true });
      const c1 = await ad.acquire(K3, null), c2 = await ad.acquire(K3, null), c3 = await ad.acquire(K3, null);
      ad.markConfirmed(K3, { probedUp: c1.probedUp }); ad.markConfirmed(K3, { probedUp: c2.probedUp }); ad.markConfirmed(K3, { probedUp: c3.probedUp });
      ad.release(K3, { confirmed: true }); ad.release(K3, { confirmed: true }); ad.release(K3, { confirmed: true });
      fakeT += 1000; // 距 lastLimitAt 已 22s，但距 lastChangeAt 仅 1s
      for (let i = 0; i < 3; i++) { ad.markConfirmed(K3); ad.release(K3, { confirmed: true }); }
      await ad.acquire(K3, null); await ad.acquire(K3, null); await ad.acquire(K3, null);
      const q4 = await ad.acquire(K3, null, { timeoutMs: 25 }).catch(e => e.code);
      eq([ad.limitOf(K3), q4], [3, 'adaptive-timeout'], 'AC7b 上探确认后 1s 内不连探（必须等满 probeIntervalMs 自 lastChangeAt 起）');
      ad.release(K3); ad.release(K3); ad.release(K3);
      ad.gates.delete(K3);
    }
    fakeT += 21000;
    for (let i = 0; i < 3; i++) { ad.markConfirmed(K); ad.release(K, { confirmed: true }); }
    const v1 = await ad.acquire(K, null), v2 = await ad.acquire(K, null), v3 = await ad.acquire(K, null), v4 = await ad.acquire(K, null);
    ad.markConfirmed(K, { probedUp: v1.probedUp }); ad.markConfirmed(K, { probedUp: v2.probedUp }); ad.markConfirmed(K, { probedUp: v3.probedUp }); ad.markConfirmed(K, { probedUp: v4.probedUp });
    eq([ad.isEngaged(K), ad.limitOf(K)], [false, Infinity], 'AC8 上探至 unlockLimit（4）并真并发确认后自动解除上限');
    for (let i = 0; i < 4; i++) ad.release(K, { confirmed: true });
    // 6) 空闲 idleResetMs 后自动解除 + 外部限流共享 pace 门控 + reset + cancel
    await ad.acquire(K, null); ad.releaseOnLimit(K);
    eq(ad.limitOf(K), 1, 'AC9a 单路限流收紧到 1');
    fakeT += 300000;
    eq([ad.snapshot(fakeT).length, ad.isEngaged(K)], [0, false], 'AC9b 连续 300s 无限流自动解除上限');
    await ad.acquire(K, null); ad.releaseOnLimit(K); // 重新进入限流 limit=1，让 pw 真实排队
    await ad.acquire(K, null);
    const pw = ad.acquire(K, null);
    const pr = ad.releaseOnLimit(K, { engage: true, paceWaits: [30, 60] });
    eq([pr.otherInFlight, pr.paced, pr.paceMs], [0, true, 30], 'AC10 在途归零且队列非空：触发共享 pace 门控（30ms）防 0ms 乒乓');
    await pw; ad.release(K);
    // 取消和超时清理零泄漏
    await ad.acquire(K, null);
    const ac = new AbortController();
    const qa = ad.acquire(K, ac.signal, { timeoutMs: 5000 }).catch(e => e.code);
    ac.abort();
    eq(await qa, 'aborted', 'AC11a 排队中被 abort 立即拒绝且清理 waiter');
    const qtErr = await ad.acquire(K, null, { timeoutMs: 30, retryAfterS: 5 }).catch(e => e);
    eq([qtErr.code, qtErr.retryAfter], ['adaptive-timeout', 5], 'AC11b 排队超时抛 adaptive-timeout 且 retryAfter 为短值 5（非 timeoutMs 换算）');
    const qtLong = await ad.acquire(K, null, { timeoutMs: 25, retryAfterS: 4 }).catch(e => e);
    eq([qtLong.code, qtLong.retryAfter <= 5 && qtLong.retryAfter >= 1], ['adaptive-timeout', true], 'AC11c adaptive-timeout 绝不返回长 Retry-After（<=5s，防 Claude CLI 停机）');
    const qr = ad.acquire(K, null, { timeoutMs: 5000 });
    eq(ad.reset(), 1, 'AC12a reset 解除 1 个限流 gate');
    await qr; ad.release(K); ad.release(K);
    eq(ad.gates.size, 0, 'AC12b 结束后 gate 零残留');
    // 7) 2026-12-23c：长流独占 limit=1 时 probeTimer 定时上探（不等第一路结束）
    {
      const adT = new TR.AdaptiveConcurrency({ baseProbeMs: 60, maxProbeMs: 240, idleResetMs: 300000, unlockLimit: 8, maxLimit: 8 });
      const KT = 'p|long-stream';
      await adT.acquire(KT, null, { session: 's1' });
      adT.releaseOnLimit(KT, { session: 's1' }); // limit = 1
      const first = await adT.acquire(KT, null, { session: 's1' });
      adT.markConfirmed(KT, { probedUp: first.probedUp }); // 模拟长流已拿到 200 但不 release
      let w2At = 0;
      const t0p = Date.now();
      const second = adT.acquire(KT, null, { session: 's2', timeoutMs: 1000 }).then(r => { w2At = Date.now() - t0p; return r; });
      const r2 = await second;
      eq([r2.queued, r2.probedUp, adT.limitOf(KT), w2At < 400], [true, true, 2, true], 'AC13 长流独占 limit=1 且已 200 时，probeTimer 定时触发上探 1→2 并唤醒排队者');
      adT.release(KT, { confirmed: true, session: 's1' });
      adT.release(KT, { session: 's2' });
      adT.gates.delete(KT);
    }
    // 8) 2026-12-23c：按会话公平排队 + 排队超时重试保位信用
    {
      let ft = 5_000_000;
      const adF = new TR.AdaptiveConcurrency({ now: () => ft, baseProbeMs: 20000, maxProbeMs: 60000, fairPenaltyCapMs: 60000, fairHalfLifeMs: 120000, retryCreditTtlMs: 30000 });
      const KF = 'p|fair-model';
      await adF.acquire(KF, null, { session: 'boot' });
      adF.releaseOnLimit(KF, { session: 'boot' }); // limit = 1
      const holdA = await adF.acquire(KF, null, { session: 'sessA', priorityT0: ft });
      const qOrder1 = [];
      const qA2 = adF.acquire(KF, null, { session: 'sessA', priorityT0: ft + 1 }).then(() => qOrder1.push('A2'));
      const qB1 = adF.acquire(KF, null, { session: 'sessB', priorityT0: ft + 2 }).then(() => qOrder1.push('B1'));
      adF.markConfirmed(KF, { probedUp: holdA.probedUp });
      adF.release(KF, { confirmed: true, session: 'sessA', durationMs: 100 });
      await Promise.all([qB1]);
      adF.release(KF, { session: 'sessB' });
      await qA2;
      adF.release(KF, { session: 'sessA' });
      eq(qOrder1, ['B1', 'A2'], 'AC14a 低忙时/空闲会话优先于刚占完槽的重会话');
      const KF2 = 'p|fair-active';
      await adF.acquire(KF2, null); await adF.acquire(KF2, null); await adF.acquire(KF2, null);
      adF.releaseOnLimit(KF2); adF.release(KF2); adF.release(KF2); // limit = 2
      await adF.acquire(KF2, null, { session: 'A', priorityT0: ft });
      await adF.acquire(KF2, null, { session: 'C', priorityT0: ft + 1 });
      const qOrder2 = [];
      const qa2 = adF.acquire(KF2, null, { session: 'A', priorityT0: ft + 2 }).then(() => qOrder2.push('A2'));
      const qb = adF.acquire(KF2, null, { session: 'B', priorityT0: ft + 100 }).then(() => qOrder2.push('B'));
      adF.release(KF2, { session: 'C' });
      await qb;
      adF.release(KF2, { session: 'B' });
      await qa2;
      adF.release(KF2, { session: 'A' }); adF.release(KF2, { session: 'A' });
      eq(qOrder2, ['B', 'A2'], 'AC14b 已有在途槽的会话排队时，后到的空闲会话优先放行');
      const KF3 = 'p|fair-starve';
      await adF.acquire(KF3, null, { session: 's' }); adF.releaseOnLimit(KF3, { session: 's' }); // limit=1
      const hH = await adF.acquire(KF3, null, { session: 'heavy', priorityT0: ft });
      adF.markConfirmed(KF3, { probedUp: hH.probedUp });
      adF.release(KF3, { confirmed: true, session: 'heavy', durationMs: 200000 }); // penalty 封顶 60s
      await adF.acquire(KF3, null, { session: 'blocker', priorityT0: ft });
      const qOrder3 = [];
      const qOldHeavy = adF.acquire(KF3, null, { session: 'heavy', priorityT0: ft - 90000 }).then(() => qOrder3.push('heavy'));
      const qNewLight = adF.acquire(KF3, null, { session: 'light', priorityT0: ft }).then(() => qOrder3.push('light'));
      adF.release(KF3, { session: 'blocker' });
      await qOldHeavy; adF.release(KF3, { session: 'heavy' });
      await qNewLight; adF.release(KF3, { session: 'light' });
      eq(qOrder3, ['heavy', 'light'], 'AC14c 忙时惩罚有上限（60s），久等会话不会被新会话永久饿死');
      const KF4 = 'p|fair-credit';
      await adF.acquire(KF4, null); adF.releaseOnLimit(KF4); // limit=1
      await adF.acquire(KF4, null, { session: 'holder' });
      const timed = await adF.acquire(KF4, null, { session: 'vip', priorityT0: ft - 5000, timeoutMs: 25, retryAfterS: 3 }).catch(e => e);
      const qOrder4 = [];
      const qLate = adF.acquire(KF4, null, { session: 'newcomer', priorityT0: ft }).then(() => qOrder4.push('newcomer'));
      const qVip = adF.acquire(KF4, null, { session: 'vip', priorityT0: ft + 500 }).then(() => qOrder4.push('vip'));
      adF.release(KF4, { session: 'holder' });
      await qVip; adF.release(KF4, { session: 'vip' });
      await qLate; adF.release(KF4, { session: 'newcomer' });
      eq([timed.code, timed.retryAfter, qOrder4], ['adaptive-timeout', 3, ['vip', 'newcomer']], 'AC14d 排队超时后重连恢复原 t0 信用，排在新到达会话前面');
      adF.gates.delete(KF); adF.gates.delete(KF2); adF.gates.delete(KF3); adF.gates.delete(KF4);
    }
    // 9) 2026-12-24a：smooth 模式改为 23c 稳态公平排队（15s/60s/300s、boost=0、fair=true、timerProbe=true、无毛刺保护与自动回弹）与切回 adaptive（压榨）
    {
      let ft = 8_000_000;
      const adS = new TR.AdaptiveConcurrency({ now: () => ft, baseProbeMs: 60, maxProbeMs: 240, idleResetMs: 120000, unlockLimit: 8, maxLimit: 8 });
      adS.setMode('smooth');
      eq([adS.baseProbeMs, adS.maxProbeMs, adS.idleResetMs, adS.boost, adS.fair, adS.timerProbe, adS.spikeGuard, adS.autoRecover], [15000, 60000, 300000, 0, true, true, false, false], 'AC15a setMode(smooth)：23c 稳态参数（15s/60s/300s、boost=0、fair=true、timerProbe=true、spikeGuard=false、autoRecover=false）');
      const KS = 'p|smooth-model';
      await adS.acquire(KS, null, { session: 'boot' }); adS.releaseOnLimit(KS, { session: 'boot' }); // limit = 1
      const hA = await adS.acquire(KS, null, { session: 'heavy', priorityT0: ft });
      adS.markConfirmed(KS, { probedUp: hA.probedUp });
      adS.release(KS, { confirmed: true, session: 'heavy', durationMs: 200000 });
      await adS.acquire(KS, null, { session: 'blocker', priorityT0: ft });
      const oS = [];
      const qHeavy = adS.acquire(KS, null, { session: 'heavy', priorityT0: ft + 1 }).then(() => oS.push('heavy'));
      const qLight = adS.acquire(KS, null, { session: 'light', priorityT0: ft + 2 }).then(() => oS.push('light'));
      adS.release(KS, { session: 'blocker' });
      await qLight; adS.release(KS, { session: 'light' });
      await qHeavy; adS.release(KS, { session: 'heavy' });
      eq(oS, ['light', 'heavy'], 'AC15b smooth 模式保留 23c 按会话公平排队（空闲轻会话先于重会话）');
      const longS = await adS.acquire(KS, null, { session: 's1' });
      adS.markConfirmed(KS, { probedUp: longS.probedUp });
      adS.release(KS, { confirmed: true, session: 's1' });
      const adST = new TR.AdaptiveConcurrency({ baseProbeMs: 15000, maxProbeMs: 60000, idleResetMs: 300000, unlockLimit: 8, maxLimit: 8 });
      adST.setMode('smooth');
      const KST = 'p|smooth-long';
      await adST.acquire(KST, null, { session: 's1' }); adST.releaseOnLimit(KST, { session: 's1' });
      const longST = await adST.acquire(KST, null, { session: 's1' });
      adST.markConfirmed(KST, { probedUp: longST.probedUp });
      adST._getOrCreate(KST).probeIntervalMs = 60;
      const rLong = await adST.acquire(KST, null, { session: 's2', timeoutMs: 1000 });
      eq([rLong.queued, rLong.probedUp, adST.limitOf(KST)], [true, true, 2], 'AC15c smooth 模式保留 23c 长流定时上探（probeTimer 触发 1→2）');
      adST.release(KST, { confirmed: true, session: 's1' });
      adST.release(KST, { session: 's2' });
      adST.gates.delete(KST);
      adS.setMode('adaptive', { boost: 2 });
      eq([adS.baseProbeMs, adS.maxProbeMs, adS.idleResetMs, adS.boost, adS.fair, adS.timerProbe, adS.spikeGuard, adS.autoRecover], [60, 240, 120000, 2, true, true, true, true], 'AC15d setMode(adaptive, { boost: 2 }) 恢复压榨模式参数');
      adS.gates.delete(KS);
    }
    // 10) 2026-12-24a：压榨并发（基准+超发、超发节流不降基准、500ms 合并、证实即拉升、毛刺保护、自动回弹、低重试禁用超发、热切换）
    {
      let ft = 9_000_000;
      const adB = new TR.AdaptiveConcurrency({ now: () => ft, baseProbeMs: 8000, maxProbeMs: 30000, idleResetMs: 120000, unlockLimit: 32, maxLimit: 64 });
      adB.setMode('adaptive', { boost: 2 });
      const KB = 'new-api|squeeze';
      // AC16a: 超发槽撞 403 不压低基准 + 500ms 合并节流 + 基准槽仍 0ms 放行
      await adB.acquire(KB, null); adB.releaseOnLimit(KB); // limit = 1, boost = 2, eff = 3
      eq([adB.limitOf(KB), adB.effectiveLimitOf(KB)], [1, 3], 'AC16a0 探测基准=1、超发=2 时放行上限=3');
      ft += 1600;
      const b1 = await adB.acquire(KB, null), b2 = await adB.acquire(KB, null), b3 = await adB.acquire(KB, null);
      const bl1 = adB.releaseOnLimit(KB, { boosted: b2.boosted });
      ft += 100;
      const bl2 = adB.releaseOnLimit(KB, { boosted: b3.boosted });
      adB.release(KB);
      const b4 = await adB.acquire(KB, null);
      eq([b1.boosted, b2.boosted, b3.boosted, adB.limitOf(KB), bl1.boostPaced, bl1.paceMs, bl2.paceMs, b4.queued, b4.boosted],
        [false, true, true, 1, true, 800, 800, false, false],
        'AC16a 超发槽撞 403 不压低基准、500ms 内合并节流为 800ms，且基准槽仍 0ms 放行');
      // AC16b: 超发证实真并发 2xx 立即拉升基准并清掉超发节流、唤醒排队者
      ft += 2000;
      const pSlot = await adB.acquire(KB, null); // boosted slot after boostPauseUntil elapsed
      const qPromo = adB.acquire(KB, null, { timeoutMs: 5000 }); // waits? Wait: eff=3 so b4+pSlot=2 < 3 -> enters directly; fill 3rd first
      const qPromoDone = await qPromo;
      adB.markConfirmed(KB, { boosted: b4.boosted });
      adB.markConfirmed(KB, { boosted: pSlot.boosted });
      const snapB = adB.snapshot(ft).find(x => x.key === KB);
      eq([pSlot.boosted, qPromoDone.queued, adB.limitOf(KB), snapB?.boostPausedMs, snapB?.effectiveLimit],
        [true, false, 2, 0, 4],
        'AC16b 超发 2xx 确认（confirmed=2 > limit=1）立即拉升基准 1→2、放行上限 3→4 并清空超发节流');
      adB.release(KB, { confirmed: true }); adB.release(KB, { confirmed: true }); adB.release(KB);
      // AC16c: 毛刺保护 spikeGuard（稳态基准=2 扛住 1 次 403，10s 内第 2 次才降 2→1）
      await adB.acquire(KB, null); await adB.acquire(KB, null);
      const sp1 = adB.releaseOnLimit(KB);
      ft += 3000;
      await adB.acquire(KB, null);
      const sp2 = adB.releaseOnLimit(KB);
      eq([sp1.spikeGuarded, sp1.paced, sp1.paceMs, sp1.limit, sp2.spikeGuarded, sp2.limit],
        [true, true, 500, 2, false, 1],
        'AC16c spikeGuard：稳态基准=2 扛住首次 403（暂停 0.5s 保基准），10s 内第 2 次才降为 1');
      adB.release(KB);
      // AC16d: 低并发自动回弹（0 排队下连续成功满 baseProbeMs 自动向 peakConfirmed=2 回弹）
      ft += 8500;
      adB.markConfirmed(KB); adB.release(KB, { confirmed: true });
      adB.markConfirmed(KB); adB.release(KB, { confirmed: true });
      eq([adB.limitOf(KB), adB.effectiveLimitOf(KB)], [2, 4], 'AC16d autoRecover：连续成功满 8s（0 排队）后基准自动回弹 1→2');
      // AC16e: allowBoost: false 只等基准槽、不抢超发槽
      const KH = 'new-api|safe-only';
      await adB.acquire(KH, null); adB.releaseOnLimit(KH); // limit=1, eff=3
      ft += 10000;
      await adB.acquire(KH, null); // holds baseline
      let safeDone = false;
      const qSafe = adB.acquire(KH, null, { allowBoost: false, timeoutMs: 2000 }).then(r => { safeDone = true; return r; });
      await new Promise(r => setTimeout(r, 10));
      const queuedWhileBoostFree = !safeDone;
      adB.release(KH);
      const rSafe = await qSafe;
      eq([queuedWhileBoostFree, rSafe.queued, rSafe.boosted], [true, true, false], 'AC16e allowBoost=false 跳过超发槽，只等安全基准槽');
      adB.release(KH);
      // AC16f: 热切 smooth 清零超发与定时器；热切回 adaptive(+3) 立即按新超发上限唤醒排队者
      adB.setMode('smooth');
      const smBoost = adB.boost;
      await adB.acquire(KH, null);
      const qs = [
        adB.acquire(KH, null, { timeoutMs: 2000 }),
        adB.acquire(KH, null, { timeoutMs: 2000 }),
        adB.acquire(KH, null, { timeoutMs: 2000 }),
      ];
      adB.setMode('adaptive', { boost: 3 });
      const rs = await Promise.all(qs);
      eq([smBoost, adB.inFlightOf(KH), rs.every(r => r.boosted === true)], [0, 4, true], 'AC16f 热切 smooth 清零 boost，切回 adaptive(+3) 立即唤醒 3 个超发排队请求');
      adB.reset();
    }
    // 11) 2026-12-24b：小体超发保队头、双态超发封顶与节流、boosted && otherInFlight < limit 回归修复、饱和态单人大体保护、wouldQueue()
    {
      let ft = 10_000_000;
      const adL = new TR.AdaptiveConcurrency({ now: () => ft, baseProbeMs: 8000, maxProbeMs: 30000, idleResetMs: 120000, unlockLimit: 32, maxLimit: 64 });
      adL.setMode('adaptive', { boost: 2 });
      // AC17a: _popBoostWaiter 跳过公平队头并优先选最小 bodyBytes；基准 release 仍先唤醒公平队头
      const KL1 = 'new-api|boost-small';
      await adL.acquire(KL1, null, { session: 'boot' }); adL.releaseOnLimit(KL1, { session: 'boot' }); // limit=1
      ft += 1000;
      await adL.acquire(KL1, null, { session: 'hold' });
      const bTmp = await adL.acquire(KL1, null, { session: 'bt' });
      adL.releaseOnLimit(KL1, { boosted: bTmp.boosted, session: 'bt' }); // other=1 >= 1 -> boostPauseUntil = ft + 800
      const order17a = [];
      const qHead = adL.acquire(KL1, null, { session: 'sHead', priorityT0: ft + 1, bodyBytes: 1_200_000, timeoutMs: 5000 }).then(r => { order17a.push(['head', r.boosted]); return r; });
      const qMed = adL.acquire(KL1, null, { session: 'sMed', priorityT0: ft + 2, bodyBytes: 600_000, timeoutMs: 5000 }).then(r => { order17a.push(['med', r.boosted]); return r; });
      const qSmall = adL.acquire(KL1, null, { session: 'sSmall', priorityT0: ft + 3, bodyBytes: 200_000, timeoutMs: 5000 }).then(r => { order17a.push(['small', r.boosted]); return r; });
      ft += 900;
      adL._getOrCreate(KL1).boostPauseUntil = 0;
      adL._drain(KL1, adL._getOrCreate(KL1), ft);
      const rSmall = await qSmall;
      const rMed = await qMed;
      // 此时队里只剩 head；在超发暂停期内释放两个超发槽和 hold（inFlight 3→0 < 1），基准槽释放应以 boosted=false 唤醒 head
      adL._getOrCreate(KL1).boostPauseUntil = ft + 5000;
      adL.release(KL1, { session: 'sSmall' });
      adL.release(KL1, { session: 'sMed' });
      adL.release(KL1, { session: 'hold' });
      const rHead = await qHead;
      eq([order17a, rSmall.boosted, rMed.boosted, rHead.boosted],
        [[['small', true], ['med', true], ['head', false]], true, true, false],
        'AC17a _popBoostWaiter 跳过公平队头并优先选最小 bodyBytes，基准槽释放时仍先唤醒队头');
      adL.release(KL1, { session: 'sHead' });
      adL._clearBoostTimer(adL._getOrCreate(KL1));
      adL.gates.delete(KL1);

      // AC17b: 双态超发封顶与节流（饿态 limit=1: 0.8s/1.5s/2.5s + full boost；饱和态 limit=2, confirmed=2, fails>=1: 封顶 limit+1=3 + 2s/4s/6s）
      const KL2 = 'new-api|two-regime';
      await adL.acquire(KL2, null); adL.releaseOnLimit(KL2); // limit=1, eff=3
      ft += 1000;
      await adL.acquire(KL2, null);
      const hb1 = await adL.acquire(KL2, null); const hbl1 = adL.releaseOnLimit(KL2, { boosted: hb1.boosted });
      ft += 1000;
      const hb2 = await adL.acquire(KL2, null); const hbl2 = adL.releaseOnLimit(KL2, { boosted: hb2.boosted });
      ft += 1800;
      const hb3 = await adL.acquire(KL2, null); const hbl3 = adL.releaseOnLimit(KL2, { boosted: hb3.boosted });
      ft += 2800;
      const hb4 = await adL.acquire(KL2, null); const hbl4 = adL.releaseOnLimit(KL2, { boosted: hb4.boosted });
      // 拉升到 limit=2 且 confirmed=2（先释放前面 hb1–hb4 共用的基准占位）
      adL.release(KL2);
      ft += 4500;
      const g2 = adL._getOrCreate(KL2);
      g2.boostConsecFails = 0; g2.lastBoostLimitAt = 0; g2.boostPauseUntil = 0;
      const s2a = await adL.acquire(KL2, null);
      adL.markConfirmed(KL2, { probedUp: s2a.probedUp }); // confirmed=1
      const s2b = await adL.acquire(KL2, null);
      adL.markConfirmed(KL2, { boosted: s2b.boosted }); // confirmed=2 > limit=1 -> limit=2, boostConsecFails=0
      const sb1 = await adL.acquire(KL2, null);
      const sbl1 = adL.releaseOnLimit(KL2, { boosted: sb1.boosted }); // saturated fail #1 -> 2000ms
      const satCapAfter1 = adL._boostMaxInFlight(g2);
      ft += 2500;
      const sb2 = await adL.acquire(KL2, null); const sbl2 = adL.releaseOnLimit(KL2, { boosted: sb2.boosted }); // #2 -> 4000ms
      ft += 4500;
      const sb3 = await adL.acquire(KL2, null); const sbl3 = adL.releaseOnLimit(KL2, { boosted: sb3.boosted }); // #3 -> 6000ms
      eq([[hbl1.paceMs, hbl2.paceMs, hbl3.paceMs, hbl4.paceMs], [sbl1.paceMs, sbl2.paceMs, sbl3.paceMs], satCapAfter1, adL.effectiveLimitOf(KL2)],
        [[800, 1500, 2500, 4000], [2000, 4000, 6000], 3, 4],
        'AC17b 双态节流与封顶：饿态 0.8/1.5/2.5/4s；饱和态（limit=2, confirmed=2, fails≥1）封顶 limit+1=3（effectiveLimit 仍为 4）且节流 2/4/6s');
      adL.release(KL2, { confirmed: true }); adL.release(KL2, { confirmed: true });
      adL.gates.delete(KL2);

      // AC17c: releaseOnLimit 在 boosted=true 但 otherInFlight < limit 时回落 Case B（spikeGuarded=true, paceMs=500），不再误入 boostPaced
      const KL3 = 'new-api|boost-fallthrough';
      await adL.acquire(KL3, null); adL.releaseOnLimit(KL3); // limit=1
      ft += 1000;
      const c3a = await adL.acquire(KL3, null); adL.markConfirmed(KL3);
      const c3b = await adL.acquire(KL3, null); adL.markConfirmed(KL3); // limit=2, confirmed=2, peakConfirmed=2
      adL.release(KL3, { confirmed: true }); // inFlight=1, confirmed=1
      // 此时只有 c3a 在途，但一个曾经 boosted 的请求迟到了 403 -> otherInFlight=0? 再补 1 路让 otherInFlight=1 < limit=2
      const c3c = await adL.acquire(KL3, null); // inFlight=2 (c3a, c3c)
      const fl3 = adL.releaseOnLimit(KL3, { boosted: true }); // otherInFlight=1 < limit=2!
      eq([fl3.otherInFlight, fl3.limit, fl3.boostPaced, fl3.spikeGuarded, fl3.paceMs],
        [1, 2, false, true, 500],
        'AC17c boosted=true 但 otherInFlight(1) < limit(2) 时回落 spikeGuard（boostPaced=false, spikeGuarded=true, paceMs=500）');
      void c3b; void c3c;
      adL.release(KL3, { confirmed: true });
      adL.gates.delete(KL3);

      // AC17d: 饱和态单人大请求（>512 KiB）不被 Fast Path 2 或 _drain 踢去超发，基准释放时立刻以 boosted=false 放行
      const KL4 = 'new-api|sat-large';
      await adL.acquire(KL4, null); adL.releaseOnLimit(KL4); // limit=1
      ft += 1000;
      const l4a = await adL.acquire(KL4, null); adL.markConfirmed(KL4);
      const l4b = await adL.acquire(KL4, null); adL.markConfirmed(KL4); // limit=2, confirmed=2
      const l4p = await adL.acquire(KL4, null);
      adL.releaseOnLimit(KL4, { boosted: l4p.boosted }); // boostConsecFails=1 -> saturated
      ft += 3000;
      adL._getOrCreate(KL4).boostPauseUntil = 0;
      const wqLarge = adL.wouldQueue(KL4, { allowBoost: true, bodyBytes: 1_200_000 });
      const wqSmall = adL.wouldQueue(KL4, { allowBoost: true, bodyBytes: 200_000 });
      let largeEntered = false;
      const qLarge = adL.acquire(KL4, null, { bodyBytes: 1_200_000, timeoutMs: 2000 }).then(r => { largeEntered = true; return r; });
      await new Promise(r => setTimeout(r, 10));
      const stayedQueued = !largeEntered;
      adL._drain(KL4, adL._getOrCreate(KL4), ft);
      await new Promise(r => setTimeout(r, 10));
      const stillQueuedAfterDrain = !largeEntered;
      adL.release(KL4, { confirmed: true });
      const rLarge = await qLarge;
      eq([wqLarge, wqSmall, stayedQueued, stillQueuedAfterDrain, rLarge.queued, rLarge.boosted],
        [true, false, true, true, true, false],
        'AC17d 饱和态下 >512 KiB 单人大请求不被超发踢出（wouldQueue=true、drain 仍留在队头），释放基准槽立即以 boosted=false 放行');
      void l4a; void l4b;
      adL.release(KL4, { confirmed: true }); adL.release(KL4);
      adL.gates.delete(KL4);

      // AC17e: wouldQueue() 在未限流、基准空闲、饿态超发空闲时均返回 false，满槽排队或节流时返回 true
      const KL5 = 'new-api|would-queue';
      const wqUn = adL.wouldQueue(KL5);
      await adL.acquire(KL5, null); adL.releaseOnLimit(KL5); // limit=1, eff=3
      ft += 1000;
      const wqBase = adL.wouldQueue(KL5);
      await adL.acquire(KL5, null); // inFlight=1 == limit
      const wqHungryBoost = adL.wouldQueue(KL5, { allowBoost: true, bodyBytes: 1_500_000 });
      const wqNoBoost = adL.wouldQueue(KL5, { allowBoost: false });
      const bp5 = await adL.acquire(KL5, null);
      adL.releaseOnLimit(KL5, { boosted: bp5.boosted }); // boostPauseUntil active
      const wqPaused = adL.wouldQueue(KL5, { allowBoost: true });
      eq([wqUn, wqBase, wqHungryBoost, wqNoBoost, wqPaused],
        [false, false, false, true, true],
        'AC17e wouldQueue() 精确匹配 acquire 快路径与排队条件');
      adL.reset();

      // S_prio: SessionStore priorityOf / setPriority / 淘汰保护 / snapshot & restore（含旧状态兼容）
      const ssP = new SS.SessionStore({ now: () => ft, max: 2, ttlMs: 60000 });
      const kHi = 'a'.repeat(64), kNorm = 'b'.repeat(64), kNew = 'c'.repeat(64), kLeg = 'd'.repeat(12);
      ssP.ensure(kHi, ft); ssP.stats = null; ssP.setPriority(kHi, 1);
      ssP.ensure(kNorm, ft + 1);
      eq([ssP.priorityOf(kHi), ssP.priorityOf(kNorm), ssP.priorityOf(kHi.slice(0, 12) + '0'.repeat(52))], [1, 0, 0], 'S_prio1 priorityOf 默认 0，设 1 生效');
      ssP.ensure(kNew, ft + 2);
      eq([ssP.peek(kHi) !== null, ssP.peek(kNorm), ssP.peek(kNew) !== null], [true, null, true], 'S_prio2 淘汰时优先会话受保护（先淘汰普通会话）');
      ssP.peek(kHi).stats = { id: kHi.slice(0, 12), calls: 1 };
      ssP.peek(kNew).stats = { id: kNew.slice(0, 12), calls: 1 };
      ssP.setPriority(kNew, -1);
      const snapP = ssP.snapshot(ft);
      const ssR = new SS.SessionStore({ now: () => ft, max: 5, ttlMs: 60000 });
      ssR.restore([...snapP, [kLeg, { last: ft, bindings: [] }, { id: kLeg, calls: 2 }, null]]);
      eq([ssR.priorityOf(kHi), ssR.priorityOf(kNew), ssR.priorityOf(kLeg)], [1, -1, 0], 'S_prio3 snapshot/restore 往返保留 priority 1/-1，旧条目兼容默认为 0');
      ssP.setPriority(kHi, 0);
      eq(ssP.priorityOf(kHi), 0, 'S_prio4 设为 0 清除 priority');

      // AC18a: 基准槽优先级 1 > 0 > -1（同优先级仍按公平顺序）
      const prioMap = new Map([['hi', 1], ['lo', -1]]);
      const adP = new TR.AdaptiveConcurrency({ now: () => ft, boost: 0, fair: true, timerProbe: false, priorityOf: s => prioMap.get(s) || 0 });
      const KP = 'new-api|prio-base';
      await adP.acquire(KP, null, { session: 'seed' }); adP.releaseOnLimit(KP);
      const holdP = await adP.acquire(KP, null, { session: 'holder' });
      const ordP = [];
      const wLo = adP.acquire(KP, null, { session: 'lo' }).then(r => { ordP.push('lo'); return r; });
      ft += 5;
      const wN1 = adP.acquire(KP, null, { session: 'n1' }).then(r => { ordP.push('n1'); return r; });
      ft += 5;
      const wHi = adP.acquire(KP, null, { session: 'hi' }).then(r => { ordP.push('hi'); return r; });
      adP.release(KP, { session: 'holder', enteredAt: holdP.enteredAt });
      const r1P = await wHi; adP.release(KP, { session: 'hi', enteredAt: r1P.enteredAt });
      const r2P = await wN1; adP.release(KP, { session: 'n1', enteredAt: r2P.enteredAt });
      const r3P = await wLo; adP.release(KP, { session: 'lo', enteredAt: r3P.enteredAt });
      eq(ordP, ['hi', 'n1', 'lo'], 'AC18a 基准槽严格按优先级 1 > 0 > -1 放行（后到的优先会话插队到早到的普通/低优前面）');

      // AC18b: 排队中动态调整 priorityOf，下次 drain 立即生效
      const prioLive = new Map();
      const adP2 = new TR.AdaptiveConcurrency({ now: () => ft, boost: 0, fair: true, timerProbe: false, priorityOf: s => prioLive.get(s) || 0 });
      const KP2 = 'new-api|prio-live';
      await adP2.acquire(KP2, null, { session: 'seed' }); adP2.releaseOnLimit(KP2);
      const holdP2 = await adP2.acquire(KP2, null, { session: 'holder' });
      const ordP2 = [];
      const qA = adP2.acquire(KP2, null, { session: 'A' }).then(r => { ordP2.push('A'); return r; });
      ft += 10;
      const qB = adP2.acquire(KP2, null, { session: 'B' }).then(r => { ordP2.push('B'); return r; });
      prioLive.set('B', 1); // B 已经在排队中，动态升为优先
      adP2.release(KP2, { session: 'holder', enteredAt: holdP2.enteredAt });
      const rBP = await qB; adP2.release(KP2, { session: 'B', enteredAt: rBP.enteredAt });
      const rAP = await qA; adP2.release(KP2, { session: 'A', enteredAt: rAP.enteredAt });
      eq(ordP2, ['B', 'A'], 'AC18b 已在排队中的请求被动态调为优先后，下一次释放立即优先放行');

      // AC18c: 超发槽不让低优先级请求偷走高优先级（可超发）队头的槽；但饱和态队头 >512KiB 不能超发时，允许小请求继续探针
      const prioB = new Map([['hiL', 1], ['loS', -1], ['nS', 0]]);
      const adP3 = new TR.AdaptiveConcurrency({ now: () => ft, boost: 1, fair: true, timerProbe: false, priorityOf: s => prioB.get(s) || 0 });
      const KP3 = 'new-api|prio-boost';
      await adP3.acquire(KP3, null, { session: 'seed' }); adP3.releaseOnLimit(KP3); // limit=1, eff=2
      const h3 = await adP3.acquire(KP3, null, { session: 'h3' });
      const s3 = adP3.gates.get(KP3); s3.boostPauseUntil = ft + 5000;
      const ordP3 = [];
      const qHiB = adP3.acquire(KP3, null, { session: 'hiL', bodyBytes: 300000 }).then(r => { ordP3.push('hiL'); return r; });
      const wqLoBlocked = adP3.wouldQueue(KP3, { allowBoost: true, bodyBytes: 1000, session: 'loS' });
      const qLoB = adP3.acquire(KP3, null, { session: 'loS', bodyBytes: 1000 }).then(r => { ordP3.push('loS'); return r; });
      s3.boostPauseUntil = ft;
      adP3._drain(KP3, s3, ft);
      const rHiB = await qHiB;
      eq([wqLoBlocked, ordP3[0], rHiB.boosted], [true, 'hiL', true], 'AC18c1 队头是可超发的优先请求时，低优小请求既不能 fast-path 也不能 drain 偷走超发槽');
      adP3.release(KP3, { session: 'hiL', enteredAt: rHiB.enteredAt });
      const rLoB = await qLoB;
      adP3.release(KP3, { session: 'loS', enteredAt: rLoB.enteredAt });
      adP3.release(KP3, { session: 'h3', enteredAt: h3.enteredAt });
      // 饱和态下优先队头 >512KiB（不可超发）→ 允许小请求先走超发探针
      s3.limit = 2; s3.confirmed = 2; s3.boostConsecFails = 1; s3.boostPauseUntil = ft + 5000;
      const h4a = await adP3.acquire(KP3, null, { session: 'a' });
      const h4b = await adP3.acquire(KP3, null, { session: 'b' });
      const qBigHi = adP3.acquire(KP3, null, { session: 'hiL', bodyBytes: 900000 });
      const qSmallN = adP3.acquire(KP3, null, { session: 'nS', bodyBytes: 1000 });
      s3.boostPauseUntil = ft; adP3._drain(KP3, s3, ft);
      const rSmallN = await qSmallN;
      eq([rSmallN.boosted, rSmallN.queued], [true, true], 'AC18c2 饱和态下优先队头 >512KiB 不可超发时，小请求仍能拿超发探针槽');
      adP3.release(KP3, { session: 'nS', enteredAt: rSmallN.enteredAt });
      adP3.release(KP3, { session: 'a', enteredAt: h4a.enteredAt });
      const rBigHi = await qBigHi;
      adP3.release(KP3, { session: 'hiL', enteredAt: rBigHi.enteredAt });
      adP3.release(KP3, { session: 'b', enteredAt: h4b.enteredAt });
      adP3.reset();

      // AC18d: Telemetry.recentOf 保留合法 UUID cliId 并丢弃非法值
      const telP = new TE.Telemetry({ now: () => ft, redact: x => x });
      const validUuid = '12345678-ABCD-1234-ABCD-1234567890AB';
      const rGood = telP.recentOf({ model: 'glm-5.4', upstream: 'new-api', at: ft, status: 200, ms: 100, cliId: validUuid });
      const rBad = telP.recentOf({ model: 'glm-5.4', upstream: 'new-api', at: ft, status: 200, ms: 100, cliId: 'not-a-uuid' });
      eq([rGood.cliId, 'cliId' in rBad], [validUuid.toLowerCase(), false], 'AC18d Telemetry.recentOf 保留合法 UUID（转小写）并丢弃非法 cliId');

      // ---- 12) 2026-12-24e：validateConfig 新项 + AdaptiveConcurrency shouldOverflow/isAtCeiling/noteOverflow + force.fallback=false + Policy A ----
      {
        const vcDef = CS.validateConfig({});
        eq([vcDef.concurrent_overflow_fallback, vcDef.concurrent_overflow_idle_minutes, vcDef.max_concurrent, vcDef.upstream],
          [false, 5, 3, ''], 'VC24e1 新配置项默认值（overflow=false, idle=5, max_concurrent=3, upstream=""）');
        const vcOn = CS.validateConfig({ concurrent_overflow_fallback: true, concurrent_overflow_idle_minutes: 0, max_concurrent: 0, upstream: 'https://example.com' });
        eq([vcOn.concurrent_overflow_fallback, vcOn.concurrent_overflow_idle_minutes, vcOn.max_concurrent, vcOn.upstream],
          [true, 0, 0, 'https://example.com'], 'VC24e2 新配置项合法覆盖');
        let badVc = 0;
        for (const bad of [{ concurrent_overflow_fallback: 'yes' }, { concurrent_overflow_idle_minutes: -1 }, { concurrent_overflow_idle_minutes: 1441 }, { max_concurrent: -1 }, { upstream: 'ftp://example.com' }, { upstream: 'https://u:p@example.com' }]) {
          try { CS.validateConfig(bad); } catch { badVc++; }
        }
        eq(badVc, 6, 'VC24e3 非法新配置项全部拒绝');
      }
      {
        let ovT = 100000;
        const adO = new TR.AdaptiveConcurrency({ now: () => ovT, baseProbeMs: 8000, maxProbeMs: 30000, idleResetMs: 120000, unlockLimit: 32, maxLimit: 64 });
        adO.setMode('adaptive', { boost: 2 });
        const KO = 'new-api|kimi-ov';
        eq([adO.isAtCeiling(KO), adO.shouldOverflow(KO)], [false, false], 'OV1 未限流时既不触顶也不溢出');
        await adO.acquire(KO, null); adO.releaseOnLimit(KO); // limit=1
        ovT += 1000;
        eq([adO.isAtCeiling(KO), adO.shouldOverflow(KO)], [false, false], 'OV2 limit=1 但基准槽空闲：不触顶不溢出');
        const h1 = await adO.acquire(KO, null);
        // 基准满但无超发节流：允许 1 路探针（shouldOverflow=false）
        eq([adO.isAtCeiling(KO), adO.shouldOverflow(KO, { allowBoost: true })], [true, false], 'OV3 基准满且未节流：允许 1 路超发探针不溢出');
        const p1 = await adO.acquire(KO, null);
        // 已占 1 路超发探针（inFlight=2 >= limit+1）：后续新请求溢出
        eq([adO.shouldOverflow(KO, { allowBoost: true }), adO.shouldOverflow(KO, { allowBoost: false })], [true, true], 'OV4 已占 1 路探针（inFlight=limit+1）：直接溢出');
        adO.releaseOnLimit(KO, { boosted: p1.boosted }); // boostPauseUntil active
        eq(adO.shouldOverflow(KO, { allowBoost: true }), true, 'OV5 超发节流期：直接溢出不入队');
        adO.noteOverflow(KO);
        eq(adO.snapshot(ovT).find(x => x.key === KO)?.totalOverflow, 1, 'OV6 noteOverflow 累计进 snapshot().totalOverflow');
        // 排队非空直接溢出
        const wq = adO.acquire(KO, null, { allowBoost: false });
        ovT += 10000; // boostPause expired, but queue non-empty
        eq(adO.shouldOverflow(KO, { allowBoost: true }), true, 'OV7 队列非空时即使节流结束也直接溢出');
        adO.release(KO);
        await wq; adO.release(KO);
        // idleResetMs 过后恢复未限流
        ovT += 130000;
        eq([adO.isAtCeiling(KO), adO.shouldOverflow(KO)], [false, false], 'OV8 闲置超过 idleResetMs 后恢复不触顶不溢出');
        void h1;
        // smooth 模式（boost=0）：未到上探窗口直接溢出，到上探窗口放 1 个探针
        adO.setMode('smooth');
        const KS = 'new-api|kimi-ov-sm';
        await adO.acquire(KS, null); adO.releaseOnLimit(KS); // limit=1, lastLimitAt=ovT
        const hs = await adO.acquire(KS, null); adO.markConfirmed(KS);
        ovT += 1000;
        eq(adO.shouldOverflow(KS), true, 'OV9 smooth 模式未到上探间隔：触顶溢出');
        ovT += 20000;
        eq(adO.shouldOverflow(KS), false, 'OV10 smooth 模式已到上探间隔且 confirmed>=limit：放行上探不溢出');
        adO.release(KS, { confirmed: true });
        void hs;
      }
      {
        // ModelRouter: force.fallback=false & Policy A (concurrent-overflow)
        const mrO = new MR.ModelRouter({ registry: reg });
        const snapO = mkSnap({ fallbacks: { [KIMI]: [GLM] }, concOverflowIdleMs: 5 * 60e3 });
        mrO.setSnapshot(snapO);
        const nowO = at('10:00:00');
        const safeBody = { messages: [{ role: 'user', content: 'hi' }] };
        const midBody = { messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }] };
        const dNoFb = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkSession(nowO), force: { model: KIMI, as: KIMI, fallback: false, at: nowO }, count: false, loadHistory: async () => safeBody });
        const dWithFb = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkSession(nowO), force: { model: KIMI, as: KIMI, at: nowO }, count: false, loadHistory: async () => safeBody });
        eq([dNoFb.forceFallbackDisabled, dNoFb.forceHasConfiguredChain, dNoFb.orderedModels, dNoFb.matchedRuleIds.includes('same-model-failover'), dWithFb.forceFallbackDisabled, dWithFb.orderedModels],
          [true, true, [KIMI], true, false, [KIMI, GLM]],
          'MR_FB1 force.fallback=false 移除跨模型兜底但保留 same-model-failover，并标记 forceHasConfiguredChain');
        const mkOvSess = lastCompleted => {
          const e = mkSession(lastCompleted, {}, { lastCompleted });
          e.bindings.set(KIMI, { forModel: KIMI, model: GLM, providerId: 'new-api', keyTail: '', group: '', since: lastCompleted, by: 'concurrent-overflow', want: KIMI, trusted: true, lastOk: lastCompleted, gen: 1 });
          return e;
        };
        const dStayHot = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 60e3), modelAtCeiling: () => false, loadHistory: async () => safeBody });
        const dStayBusy = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 6 * 60e3), modelAtCeiling: () => true, loadHistory: async () => safeBody });
        const dStayMid = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 6 * 60e3), modelAtCeiling: () => false, loadHistory: async () => midBody });
        const dBack = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 6 * 60e3), modelAtCeiling: () => false, loadHistory: async () => safeBody });
        const dForceStay = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 60e3), force: { model: KIMI, as: KIMI, at: nowO }, modelAtCeiling: () => false, loadHistory: async () => safeBody });
        const dForceBack = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 6 * 60e3), force: { model: KIMI, as: KIMI, at: nowO }, modelAtCeiling: () => false, loadHistory: async () => safeBody });
        const dForceNoFbNow = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 60e3), force: { model: KIMI, as: KIMI, fallback: false, at: nowO }, modelAtCeiling: () => false, loadHistory: async () => safeBody });
        const dCountStay = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkOvSess(nowO - 6 * 60e3), count: true, modelAtCeiling: () => false, loadHistory: async () => safeBody });
        eq([dStayHot.intentModel, dStayBusy.intentModel, dStayMid.intentModel, dBack.intentModel, dBack.reason, dForceStay.intentModel, dForceBack.intentModel, dForceNoFbNow.intentModel, dCountStay.intentModel],
          [GLM, GLM, GLM, KIMI, '并发恢复，切回原模型', KIMI, KIMI, KIMI, GLM],
          'MR_OV1 策略 A：未满 5m / 原模型触顶 / 工具循环中均稳在兜底；满 5m 且未触顶且安全点切回原模型；强制同模型立即回原模型（不再被旧溢出绑定压制）；count_tokens 保持绑定');
        const hiOvSess = mkOvSess(nowO - 6 * 60e3); hiOvSess.priority = 1;
        const dHiBusyBack = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: hiOvSess, modelAtCeiling: () => true, loadHistory: async () => safeBody });
        eq([dHiBusyBack.intentModel, dHiBusyBack.reason], [KIMI, '并发恢复，切回原模型'],
          'MR_OV2 高优会话（priority=1）溢出绑定满 5m 后，即使原模型触顶也在安全点切回原模型');
        const glmSess = mkSession(nowO, {}, { lastCompleted: nowO });
        glmSess.bindings.set(GLM, { forModel: GLM, model: GLM, providerId: 'new-api', keyTail: '', group: '', since: nowO, by: 'requested-model', want: '', trusted: true, lastOk: nowO, gen: 1 });
        const dDefMid = await mrO.resolveIntent({ now: nowO, requested: GLM, requestedRaw: GLM, hasSession: true, session: glmSess, force: { model: KIMI, as: KIMI, at: nowO }, loadHistory: async () => midBody });
        const dImmMid = await mrO.resolveIntent({ now: nowO, requested: GLM, requestedRaw: GLM, hasSession: true, session: glmSess, force: { model: KIMI, as: KIMI, immediate: true, at: nowO }, loadHistory: async () => midBody });
        eq([dDefMid.intentModel, dDefMid.deferred?.ruleId, dDefMid.forceImmediate, dImmMid.intentModel, dImmMid.deferred, dImmMid.forceImmediate, dImmMid.intentSwitchMode, dImmMid.reason],
          [GLM, 'manual-force', false, KIMI, undefined, true, 'force', '强制立即切换'],
          'MR_IMM1 工具循环中：安全点强制让步留在 GLM；immediate=true 立即切换至 KIMI');
        const dImmHard = await mrO.resolveIntent({ now: nowO, requested: KIMI, requestedRaw: KIMI, hasSession: true, session: mkSession(nowO), force: { model: GLM, as: GLM, immediate: true, at: nowO }, loadHistory: async () => ({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 999999 }) });
        eq([dImmHard.intentModel, dImmHard.forceImmediate, mrO.switchOk({ hasSession: true, session: mkSession(nowO), requested: KIMI, force: { model: GLM, as: GLM, immediate: true, at: nowO } }, dImmHard), mrO.switchWhy],
          [GLM, true, false, 'context'],
          'MR_IMM2 immediate=true 仍受上下文/输出上限硬校验拦截');
        const seenKeys = [];
        const pMap2 = new Map([['p-1', -1], ['p0', 0], ['p1', 1], ['p2', 2]]);
        const adP4 = new TR.AdaptiveConcurrency({ now: () => ft, boost: 0, fair: true, timerProbe: false, priorityOf: (s, k) => { seenKeys.push(k); return pMap2.get(s) || 0; } });
        const KP4 = 'new-api|' + KIMI;
        await adP4.acquire(KP4, null, { session: 'seed' }); adP4.releaseOnLimit(KP4);
        const hP4 = await adP4.acquire(KP4, null, { session: 'holder' });
        const ordP4 = [];
        const qp = ['p-1', 'p0', 'p1', 'p2'].map(id => adP4.acquire(KP4, null, { session: id }).then(r => { ordP4.push(id); return r; }));
        let relP4 = hP4;
        for (let i = 0; i < 4; i++) {
          adP4.release(KP4, { session: 'holder', enteredAt: relP4.enteredAt });
          await new Promise(r => setImmediate(r));
          relP4 = { enteredAt: ft };
        }
        await Promise.all(qp);
        eq([ordP4, seenKeys.every(k => k === KP4)], [['p2', 'p1', 'p0', 'p-1'], true], 'AC_PRIO2 AdaptiveConcurrency 传递 scopeKey 并严格按 2 > 1 > 0 > -1 放行');
        const ssImm = new SS.SessionStore({ now: () => nowO });
        ssImm.setForce('a'.repeat(64), { model: KIMI, as: KIMI, immediate: true, at: nowO });
        ssImm.setForce('b'.repeat(64), { model: KIMI, as: KIMI, at: nowO });
        const snapImm = ssImm.snapshot(nowO);
        eq([snapImm.find(x => x[0] === 'a'.repeat(64))[3].immediate, 'immediate' in snapImm.find(x => x[0] === 'b'.repeat(64))[3]], [true, false], 'SS_IMM SessionStore.snapshot 仅在 immediate=true 时落盘该字段');
      }
    }
    // 防止上一测试未释放确认计数
    void adLogs;
  }
  await srv.close();
  // ================= J 静态结构 / 构建清单 / 旧单文件 build =================
  console.log('=== J 结构 / 构建 / 旧 build ===');
  const coreDir = path.join(BUILD_DIR, 'core');
  eq(fs.readdirSync(coreDir).filter(f => f.endsWith('.mjs')).sort(), CORE, 'J1 core\\ 下就是这九个模块（实施计划 §3）');
  eq(buildFiles(), [ENTRY, ...CORE.map(c => 'core/' + c)], 'J2 构建清单 = 入口 + core\\*.mjs（按文件名排序）');
  const buildIdEntry = /^const BUILD = '([^']+)';/m.exec(fs.readFileSync(path.join(BUILD_DIR, ENTRY), 'utf8'))[1];
  eq([buildOf(), buildIdEntry], [buildOf(), buildOf()], 'J2b buildOf 从入口读出当前版本号（与入口 const BUILD 一致）');
  const importRe = /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const badSpecs = [], coreDeps = [];
  for (const f of CORE) {
    const text = fs.readFileSync(path.join(coreDir, f), 'utf8');
    for (const m of text.matchAll(importRe)) {
      const spec = m[1] || m[2];
      if (spec.startsWith('./') && CORE.includes(spec.slice(2))) coreDeps.push(f + ' → ' + spec.slice(2));
      else if (!spec.startsWith('node:')) badSpecs.push(f + ' → ' + spec);
    }
    ok(!/\brequire\s*\(/.test(text), `J3 ${f} 不含 require()（原生 ESM）`);
  }
  eq(badSpecs, [], 'J3b 全部 core 模块只 import node: 内置模块和 core 里的兄弟模块（没有第三方依赖、没有反向依赖入口）');
eq(coreDeps, ["chat-compactor.mjs → chat-tokens.mjs","chat-compactor.mjs → chat-summary.mjs","chat-compactor.mjs → chat-store.mjs","chat-compactor.mjs → chat-config.mjs","chat-context.mjs → chat-config.mjs","chat-context.mjs → chat-tokens.mjs","chat-http.mjs → chat-service.mjs","chat-recall.mjs → chat-config.mjs","chat-service.mjs → chat-config.mjs","chat-service.mjs → chat-context.mjs","chat-service.mjs → chat-tokens.mjs","chat-service.mjs → chat-upstream.mjs","chat-store.mjs → chat-config.mjs","chat-store.mjs → chat-summary.mjs","chat-store.mjs → chat-tokens.mjs","chat-summary.mjs → chat-tokens.mjs","go-free-pool.mjs → config-store.mjs","go-free-pool.mjs → model-router.mjs","go-free-pool.mjs → provider-adapter.mjs","key-pool.mjs → model-router.mjs","provider-router.mjs → model-router.mjs"], 'J3c core 之间的依赖为单向无环 DAG（含 chat-* 模块间依赖）');
  const entryText = fs.readFileSync(path.join(BUILD_DIR, ENTRY), 'utf8');
    const lib_entryRel = 'relay-retry-proxy.mjs';
{
  const seen = new Set([lib_entryRel]), queue = [lib_entryRel], edgesOf = (rel, txt) => [...txt.matchAll(importRe)].map(m => m[1] || m[2]).filter(s => s && s.startsWith('./')).map(s => { const baseDir = path.posix.dirname(rel); return path.posix.normalize(path.posix.join(baseDir, s)); });
  while (queue.length) { const rel = queue.shift(), fp = path.join(BUILD_DIR, rel); if (!fs.existsSync(fp)) continue; for (const next of edgesOf(rel, fs.readFileSync(fp, 'utf8'))) if (CORE.map(c => 'core/' + c).includes(next) && !seen.has(next)) { seen.add(next); queue.push(next); } }
  eq(CORE.filter(f => !seen.has('core/' + f)), [], 'J4 入口静态 import 闭包覆盖全部 core 模块（没有没被入口引用的孤儿模块）');
}
  const strip = l => l.replace(/\s+\/\/.*$/, '');
  const codeLines = f => fs.readFileSync(f, 'utf8').split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')); }).map(([i, l]) => [i, strip(l)]);
  for (const f of ['transport.mjs', 'key-pool.mjs']) {
    const hits = codeLines(path.join(coreDir, f)).filter(([, l]) => /night|weekday|glm-5\.4|deepseek|opencode|commandcode|new-api/i.test(l));
    eq(hits.map(([i, l]) => f + ':' + i + ': ' + l.trim().slice(0, 80)), [], `J5 ${f} 的代码里没有模型 / 时段策略 / 供应商名字（Transport 不选路，KeyPool 不认识时段）`);
  }
  ok(!/commandcode/i.test(entryText) && !/api\.deepseek\.com/i.test(entryText), 'J5b 入口没有写死 Command Code / DeepSeek 官方 API（第三个 provider 只靠配置注册）');
  const hFrom = entryText.indexOf('async function handle(clientReq');
  const hTo = entryText.indexOf('// 路由 / 池子自己出了意外');
  const handleCode = entryText.slice(hFrom, hTo).split(/\r?\n/).filter(l => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')); }).map(strip);
  ok(hFrom > 0 && hTo > hFrom, 'J6 入口里有 handle（到"路由 / 池子自己出了意外"之前）');
  ok(!/'glm-5\.4'|\bcommandcode\b|'opencode'/i.test(handleCode.join('\n')), 'J6b handle 里没有写死的模型名 / provider 名特例（路由都交给规则和注册表）');
  ok(!/\bhandle\s*\(/.test(handleCode.slice(1).join('\n')), 'J6c handle 不递归调用自己');
  const man = buildManifest();
  eq(man.map(m => m.file), buildFiles(), 'J7 buildManifest：每个文件一条（入口在前，core 在后）');
  ok(man.every(m => m.bytes > 0 && /^[0-9A-F]{64}$/.test(m.sha256)), 'J7b 每条有字节数和 SHA256（大写十六进制）');
  const cp = path.join(sb.dir, 'buildcopy');
  const cpEntry = copyBuild(cp);
  ok(fs.existsSync(cpEntry) && path.basename(cpEntry) === ENTRY && fs.existsSync(path.join(cp, 'core', 'model-router.mjs')), 'J8 copyBuild：入口 + core\\ 原样一起复制');
  eq(verifyBuild(cp, man), null, 'J8b verifyBuild：刚复制出来的 build 和母本清单完全一致（入口 + 全部 core 文件同版本）');
  fs.appendFileSync(path.join(cp, 'core', 'model-router.mjs'), '\n');
  ok(/内容/.test(verifyBuild(cp, man) || ''), 'J8c verifyBuild：任意一个 core 文件被改过 → 报内容和清单不一致');
  copyBuild(cp);
  fs.unlinkSync(path.join(cp, 'core', 'key-pool.mjs'));
  ok(/文件清单不一致/.test(verifyBuild(cp, man) || ''), 'J8d verifyBuild：少了一个 core 文件 → 报文件清单不一致（旧入口 + 新 core 混搭会被拦住）');
  copyBuild(cp);
  fs.writeFileSync(path.join(cp, 'core', 'extra.mjs'), 'export {};');
  ok(/文件清单不一致/.test(verifyBuild(cp, man) || ''), 'J8e verifyBuild：core 里多出清单以外的文件 → 同样是清单不一致');
  const cpRename = path.join(sb.dir, 'buildrename');
  const rn = copyBuild(cpRename, { entryName: 'proxy.mjs' });
  ok(path.basename(rn) === 'proxy.mjs' && fs.existsSync(path.join(cpRename, 'core', 'transport.mjs')), 'J8f copyBuild 可以改入口文件名（测试副本 proxy.mjs），core\\ 仍按相对位置放好');
  const ps1 = path.join(HERE, 'lib', 'relay-build.ps1');
  let psList = '';
  try { psList = execFileSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', `. '${ps1.replace(/'/g, "''")}'; (Get-RelayBuildFiles) -join ','`], { encoding: 'utf8', windowsHide: true }).trim(); } catch (e) { psList = 'ERR: ' + e.message; }
  eq(psList.split(',').map(s => s.replace(/\\/g, '/').trim()), buildFiles(), 'J9 lib\\relay-build.ps1 和 lib\\relay-build.mjs 的构建文件清单一致');
  const b16 = path.join(ROOT, '.ai-agents', 'relay-hub', 'builds', 'relay-retry-proxy.2026-12-16h.mjs');
  ok(fs.existsSync(b16), 'J10 仓库里留着 16h 的单文件 build（回滚用）');
  const h16Hits = [];
  const M16 = await serve(async (req, res) => {
    if (req.headers['x-relay-proxy-probe']) { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.method === 'GET' ? '{"data":[]}' : '{}'); return; }
    let r; try { r = await readBody(req); } catch { return; }
    h16Hits.push({ model: r.json && r.json.model, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"usage":{"input_tokens":5,"output_tokens":2}}');
  });
  const d16 = path.join(sb.dir, 'b16');
  const f16 = copyBuild(d16, { from: path.dirname(b16), srcEntry: path.basename(b16), entryName: ENTRY });
  eq([fs.existsSync(path.join(d16, 'core')), buildOf(d16)], [false, '2026-12-16h'], 'J10b 16h 是单文件 build（没有 core\\），buildOf = 2026-12-16h');
  const p16 = await freePort(), relay16 = 'http://127.0.0.1:' + p16;
  fs.writeFileSync(path.join(d16, 'relay-proxy.config.json'), JSON.stringify({ host: '127.0.0.1', port: p16, upstream: M16.url, max_concurrent: 0, key_pool_file: sb.write('k16.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] }), night_opencode_enabled: false, retry_waits_ms: [], ...adminConfig() }));
  let proc16 = null;
  try {
    proc16 = await startProxy(f16, relay16);
    const h16 = await health(relay16);
    eq([h16.ok, h16.build], [true, '2026-12-16h'], 'J11 旧单文件 build（16h）照原样能独立启动，健康检查正常、版本号是 2026-12-16h');
    const r16 = await call(relay16, { model: GLM, max_tokens: 256, messages: FRESH }, { key: 'client' });
    eq([r16.status, h16Hits.length >= 1, h16Hits.at(-1) && h16Hits.at(-1).model], [200, true, GLM], 'J11b 旧 build 经同一个测试夹具（kit）转发一条请求：200，上游收到 glm-5.4');
  } finally { await proc16?.stop(); await M16.close(); }
  // 2026-12-17g 回归：probeKeys 的 POST /v1/messages 探测请求必须带 content-type: application/json（17a 拆分时漏掉，上游回 400「未指定模型名称」）
  const probeReqs = [];
  const MP = await serve(async (req, res) => {
    if (req.headers['x-relay-proxy-probe']) {
      await readBody(req).catch(() => null);
      probeReqs.push({ method: req.method, path: req.url, ct: req.headers['content-type'] || '' });
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: GLM }] })); return; }
      if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '未指定模型名称，模型名称不能为空' } }));
        return;
      }
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '分组 relay-a 下模型 no-such-model-probe 无可用渠道' } }));
      return;
    }
    req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  const d17 = path.join(sb.dir, 'b17probe');
  const f17 = copyBuild(d17);
  const p17 = await freePort(), relay17 = 'http://127.0.0.1:' + p17;
  fs.writeFileSync(path.join(d17, 'relay-proxy.config.json'), JSON.stringify({ host: '127.0.0.1', port: p17, upstream: MP.url, max_concurrent: 0, key_pool_file: sb.write('k17.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] }), night_opencode_enabled: false, retry_waits_ms: [], ...adminConfig() }));
  let proc17 = null;
  try {
    proc17 = await startProxy(f17, relay17);
    let rg = '';
    for (let i = 0; i < 60; i++) {
      const h17 = await health(relay17);
      rg = h17.keyPool?.keys?.[0]?.relayGroup || '';
      if (rg && h17.keyPool?.keys?.[0]?.models?.length) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const postProbe = probeReqs.find(r => r.method === 'POST');
    eq([!!postProbe, postProbe && postProbe.ct, rg], [true, 'application/json', 'relay-a'], 'J12 probeKeys：POST /v1/messages 探测带 content-type: application/json，从 503 报文正确学到中转分组 relay-a（17g 回归）');
  } finally { await proc17?.stop(); await MP.close(); }
  // 2026-12-19a：SessionStore 第 10 项 { via, parentIntent } 与嵌套 go-free 规则编译/虚拟节点
  {
    const KIMI = 'kimi-k3';
    const ss10 = new SS.SessionStore({ primaryId: 'new-api' });
    const k1 = 'a'.repeat(64);
    ss10.confirm(k1, 'glm-5.4', { model: 'bravo-free', providerId: 'opencode', by: 'existing-binding', want: 'glm-5.4', via: 'go-free', parentIntent: 'glm-5.4' }, 0, 1000);
    const snap10 = ss10.snapshot(2000);
    const bArr = snap10[0][1].bindings[0];
    eq([bArr.length, bArr[8], bArr[9]], [10, null, { via: 'go-free', parentIntent: 'glm-5.4' }], 'E12 snapshot 无 restore 时第 9 项补 null、第 10 项写 { via, parentIntent }');
    const ss10b = new SS.SessionStore({ primaryId: 'new-api' });
    ss10b.restore(snap10);
    const rb = ss10b.binding(k1, 'glm-5.4');
    eq([rb.model, rb.providerId, rb.via, rb.parentIntent], ['bravo-free', 'opencode', 'go-free', 'glm-5.4'], 'E12b restore 正确读回第 10 项 via/parentIntent');
    const ss10c = new SS.SessionStore({ primaryId: 'new-api' });
    ss10c.restore([[k1, { last: 1000, bindings: [['glm-5.4', 'kimi-k3', 'new-api', '1234', 'a', 1000, 'existing-binding', '']] }, null, null]]);
    const rc = ss10c.binding(k1, 'glm-5.4');
    eq([rc.model, rc.via, rc.parentIntent], ['kimi-k3', undefined, undefined], 'E12c 8 项旧数组向后兼容');
  }
  {
    const KIMI = 'kimi-k3';
    const regGF = new MR.ModelRegistry({ primaryId: 'new-api', upstreams: { opencode: { base_url: 'https://opencode.ai/inference/go/anthropic', models: [FLASH] } } });
    const rulesGF = MR.compileRules(MR.builtinRules({ night_opencode_enabled: false, claude_session_routing: false }, { nightWindow: { from: 1380, to: 540 }, nightProviders: ['opencode'], nightModel: FLASH, grace: 300 }), [
      { id: 'glm-quota-free', phase: 'fallback', priority: 750, match: { logicalModels: [GLM], failureKinds: ['exhausted'] }, action: { type: 'appendFallback', models: ['go-free'] } },
    ], regGF);
    const mrGF = new MR.ModelRouter({ registry: regGF });
    mrGF.setSnapshot({ generation: 1, policy: 'aggressive', rules: rulesGF, fallbacks: { [GLM]: ['go-free', KIMI] }, chains: { [GLM]: ['go-free', KIMI] }, night: { on: false } });
    const dGF = mrGF.evaluate({ now: Date.parse('2026-12-19T12:00:00Z'), requested: GLM, requestedRaw: GLM, hasSession: false, session: null, force: null, count: false }, MR.inspectHistory({ messages: FRESH }));
    eq(dGF.orderedModels, [GLM, 'go-free', KIMI], 'B29 ModelRouter 重复 go-free 去重保留最高优先级槽位');
    const prGF = new PR.ProviderRouter({ registry: regGF, getSnapshot: () => mrGF.snapshot });
    const lvGF = prGF.levels(dGF);
    const poolLv = lvGF.find(l => l.isGoFree);
    eq([!!poolLv, poolLv?.kind, poolLv?.targets.length, poolLv?.ruleId, poolLv?.kinds], [true, 'pool', 0, 'glm-quota-free', ['exhausted']], 'C15 ProviderRouter 输出虚拟 pool 节点（targets 为空、不造 wireModel）');
  }
  // ================= 19b C-01 / C-02 / C-06 / C-09 单元回归 =================
  console.log('=== 19b C-01/C-02/C-06/C-09 核心单元 ===');
  {
    const KIMI19 = 'kimi-k3', GO_A19 = 'alpha-free', GO_B19 = 'bravo-free', GO_Q19 = 'subq-savant-1.4-free';
    const t19 = at('12:00:00', 19);
    const item = (id, { price = 0, caps = null, modalities = null, api = null, go = null, limit = null, expiresAt = null } = {}) => {
      const o = { id, type: 'chat', limit: { context: 4194304, output: 131072, ...(limit || {}) }, cost: { text: { input: { price }, output: { price } } }, go: { monthly_usage: price ? 10 : null, training: false, zdr: true, ...(go || {}) }, capabilities: { tool_call: true, reasoning: { supported: true }, structured_output: true, ...(caps || {}) } };
      if (modalities) o.modalities = modalities;
      if (api) o.api = api;
      if (expiresAt !== null) o.expires_at = expiresAt;
      return o;
    };
    const cfg19 = () => ({ ...CS.GO_FREE_DEFAULTS, enabled: true, allow_training: true, probe_top: 4, probe_daily_limit: 100, refresh_minutes: 15, tiers: {}, deny: [], pinned_ids: [] });
    const probeSse19 = (() => {
      const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`;
      return ev('message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } })
        + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'report_sum', id: 't', input: {} } })
        + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"value":5}' } })
        + ev('content_block_stop', { type: 'content_block_stop', index: 0 })
        + ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })
        + ev('message_stop', { type: 'message_stop' });
    })();
    const fakeTransport = (getCatalog) => ({
      async requestSmall(go, opts) {
        const key = String(opts.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const r = getCatalog(key) || {};
        if (r.error) return { error: r.error };
        return { status: r.status ?? 200, text: JSON.stringify({ object: 'list', data: r.data || [] }), headers: r.headers || {} };
      },
      async send(go, o) { const req = { destroy() {} }; assert.ok(o.admitted()); o.onCreated?.(req); const res = Readable.from([Buffer.from(probeSse19)]); res.statusCode = 200; return { req, res }; },
      async sleep() { return true; },
    });
    const makePool19 = ({ keys, cfgRef, nowRef, transport, stateDir }) => {
      const p = new GF.GoFreePool({
        transport, getGoEndpoint: () => ({ url: new URL('https://opencode.ai') }),
        getPool: () => ({ KEYS: keys, groupWeight: () => 1 }), getConfig: () => cfgRef.cfg,
        isAdmitted: () => true, stateDir, now: () => nowRef.now, log: () => {}, build: 'unit-19b', probeSpacingMs: 0,
      });
      p.started = true;
      return p;
    };

    // ---- C-01 目录诊断 / 身份 / 分类 ----
    const staticKnown19 = id => id === GLM || id === KIMI19 || id === FLASH;
    const isGoStatic19 = id => id === FLASH;
    const clsBase = { knownFreeIds: new Set(), pinnedIds: new Set(['beam-contributor']), protectedIds: new Set([GO_A19]), collisionIds: new Set(), staticKnown: staticKnown19, isGoStatic: isGoStatic19 };
    eq(GF.classifyGoRequest('opencode_go/' + FLASH, clsBase), { kind: 'normal', requested: FLASH, requestedRaw: FLASH, strippedPrefix: true }, '19b-C-01 带前缀静态 Flash 归普通路由并剥离前缀');
    eq(GF.classifyGoRequest('opencode_go/no-such-model', clsBase).status, 404, '19b-C-01a 未知 Go 前缀目标 404');
    eq(GF.classifyGoRequest('opencode_go/go-free', clsBase).status, 400, '19b-C-01b 带前缀 go-free 400');
    eq(GF.classifyGoRequest(GLM, clsBase).kind, 'normal', '19b-C-01c 普通 GLM 不受保护集合影响');
    const colCls = GF.classifyGoRequest(GO_A19, { ...clsBase, staticKnown: id => id === GO_A19 || id === GLM });
    eq([colCls.kind, colCls.status, colCls.code], ['collision', 403, 'go-free-collision'], '19b-C-01d 受保护免费 ID 与静态定义重名 → 403 go-free-collision');
    eq(GF.classifyGoRequest(GLM, { ...clsBase, staticKnown: id => id === GO_A19 || id === GLM }).kind, 'normal', '19b-C-01e 冲突只隔离对应 ID，普通模型继续路由');
    const pC1 = makePool19({ keys: [{ key: 'k1', id: 'k1', group: 'a', account: 'ws1' }, { key: 'k2', id: 'k2', group: 'a', account: 'ws2' }], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } });
    pC1.keyState.set('k1', { gen: 0, freeIds: new Set([GO_A19, GO_B19]), paidIds: new Set([GO_A19]), staticCollisionIds: new Set() });
    pC1.keyState.set('k2', { gen: 0, freeIds: new Set(), paidIds: new Set(), staticCollisionIds: new Set() });
    pC1._recomputeEvidence();
    eq([pC1.collisionIds.has(GO_A19), pC1.collisionIds.has(GO_B19), pC1.protectedEvidenceIds.has(GO_B19)], [true, false, true], '19b-C-01f 跨 key 免费/收费证据冲突只隔离该 ID');
    eq(GF.classifyGoRequest(GO_B19, { protectedIds: pC1.protectedEvidenceIds, collisionIds: pC1.collisionIds, staticKnown: staticKnown19 }).kind, 'pinned', '19b-C-01g 未冲突的免费证据 ID 受保护');
    eq(GF.classifyGoRequest(GO_A19, { protectedIds: pC1.protectedEvidenceIds, collisionIds: pC1.collisionIds, staticKnown: staticKnown19 }).kind, 'collision', '19b-C-01h 冲突 ID 进入分类即拒绝');
    const pC1b = makePool19({ keys: [{ key: 'k1', id: 'k1', group: 'a', account: 'ws1' }], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } });
    const mixed = pC1b._processKeyCatalog({ key: 'k1', id: 'k1' }, [item(GLM, { price: 1 }), item(KIMI19, { price: 1 }), item(FLASH, { price: 1 }), item('minimax-m4', { price: 1 }), item('plain-zero', { price: 0 }), item(GO_A19)], { now: t19, cfg: pC1b.getConfig(), denySet: new Set(), genAt: 0 });
    ok(!mixed.unavailable.some(u=>u.id==='minimax-m4') && !mixed.records.has('minimax-m4'), '19f 移除已下架模型，包括付费目录诊断');
    eq([...pC1b.knownFreeIds], [GO_A19], '19b-C-01i 混合目录只把真正免费证据 ID 写入已知保护索引，付费/零价无证据不污染历史');
    eq([GF.normalizeModel(item('plain-zero'), { now: t19 }).freeEvidence, GF.normalizeModel(item(GLM, { price: 1 }), { now: t19 }).freeEvidence], [false, false], '19b-C-01j 零价无证据与付费项不进入免费索引');

    {
      const cfgRef = { cfg: cfg19() }, k = { id: 'k1', key: 'k1', group: 'a' };
      const pool = makePool19({ keys: [k], cfgRef, nowRef: { now: t19 } });
      pool._scheduleRefresh = () => {};
      const load = () => pool._processKeyCatalog(k, [item(GO_A19), item(GO_B19)], { now: t19, cfg: cfgRef.cfg, denySet: new Set(), genAt: 0 });
      const initial = load();
      pool.keyState.set(k.id, initial);
      for (const [id, rec] of initial.records) pool.probeCache.set(k.id + '|' + id, { ok: true, metaSig: rec.metaSig });
      const a = initial.records.get(GO_A19).metaSig, b = initial.records.get(GO_B19).metaSig;
      cfgRef.cfg = { ...cfgRef.cfg, proxy_models: [GO_A19] };
      pool.onConfigChange(cfgRef.cfg);
      eq([[...initial.records.keys()], [...pool.probeCache.keys()]], [[GO_B19], ['k1|' + GO_B19]], '19e 代理线路切换立即撤销该 ID，刷新前不放行');
      const after = load();
      eq([after.records.get(GO_A19).metaSig === a, after.records.get(GO_B19).metaSig === b], [false, true], '19e 只重新分类代理发生变化的模型');
    }
    // ---- C-02 能力证据 / 探针 / 兼容校验 ----
    const rawNoTool = item(GO_A19); rawNoTool.capabilities.tools = { supported: true }; rawNoTool.capabilities.tool_call = false;
    eq(GF.normalizeModel(rawNoTool, { now: t19 }).reason, 'no-tools', '19b-C-02 显式 tool_call=false 压过 tools.supported=true，拒绝探测与发送');
    const rawTools = item(GO_A19); delete rawTools.capabilities.tool_call; rawTools.capabilities.tools = { supported: true };
    eq(GF.normalizeModel(rawTools, { now: t19 }).caps.tool_use, true, '19b-C-02a capabilities.tools.supported=true 归一为工具可用');
    const rawUnknown = item(GO_A19); delete rawUnknown.capabilities.tool_call;
    const nmUnknown = GF.normalizeModel(rawUnknown, { now: t19 });
    eq([nmUnknown.ok, nmUnknown.caps.tool_use], [true, 'unknown'], '19b-C-02b 没有工具声明时保持 unknown，等待同 key 探针补证');
    eq(makePool19({ keys: [], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } })._effectiveCaps({ caps: { ...nmUnknown.caps }, metaSig: nmUnknown.metaSig }, { ok: true, metaSig: nmUnknown.metaSig }).tool_use, true, '19b-C-02c 同 key 同签名有效探针可补基础工具能力');
    eq(makePool19({ keys: [], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } })._effectiveCaps({ caps: { ...nmUnknown.caps }, metaSig: nmUnknown.metaSig }, null).tool_use, 'unknown', '19b-C-02d 无成功探针时工具能力仍未知');
    eq(makePool19({ keys: [], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } })._effectiveCaps({ caps: { ...nmUnknown.caps, tool_use: false }, metaSig: nmUnknown.metaSig }, { ok: true, metaSig: nmUnknown.metaSig }).tool_use, false, '19b-C-02e 探针不能覆盖显式 false');
    const nmMod = GF.normalizeModel(item(GO_Q19, { modalities: { input: ['text', 'image/png', 'image/jpeg', 'image/webp', 'application/pdf'], output: ['text'] }, api: { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } } }), { now: t19 });
    eq([nmMod.ok, nmMod.caps.vision, nmMod.caps.image_input_mimes, nmMod.caps.tool_choices, nmMod.caps.tool_choices_source], [true, true, ['image/png', 'image/jpeg', 'image/webp'], ['auto', 'none'], 'api.responses.capabilities.tools.choice'], '19b-C-02f modalities 图片格式与 Responses choice 归一保留来源');
    const nmText = GF.normalizeModel(item(GO_Q19, { modalities: { input: ['text', 'application/pdf'], output: ['text'] } }), { now: t19 });
    eq([nmText.caps.vision, nmText.caps.image_input_mimes], [false, []], '19b-C-02g 仅 text/pdf 不构成视觉证据');
    const nmExplicitNo = GF.normalizeModel(item(GO_Q19, { caps: { vision: false }, modalities: { input: ['text', 'image/png'], output: ['text'] } }), { now: t19 });
    eq([nmExplicitNo.caps.vision, nmExplicitNo.caps.image_input_mimes], [false, []], '19b-C-02h 显式禁用视觉优先于 modalities');
    const swBase = { from: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmMod.caps }, policy: 'aggressive', forced: false, midLoop: false, estimate: 10, maxTokens: 128, needs: {}, toolChoice: '', imageMimes: [] };
    eq(MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmMod.caps }, needs: { vision: true }, imageMimes: ['image/png'] }).ok, true, '19b-C-02i 已声明 PNG 接受 PNG 图片请求');
    eq(MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmMod.caps }, needs: { vision: true }, imageMimes: ['image/gif'] }).code, 'vision', '19b-C-02j 未声明图片格式按实际请求拒绝');
    eq(MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmText.caps }, needs: { vision: true }, imageMimes: ['image/png'] }).code, 'vision', '19b-C-02k 仅 text 模型拒绝图片请求');
    eq([MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmMod.caps }, toolChoice: 'auto' }).ok, MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmMod.caps }, toolChoice: 'any' }).code], [true, 'tool-choice'], '19b-C-02l auto/none 声明不扩展成 any/指定工具');
    eq(MR.validateSwitch({ ...swBase, to: { logicalModel: GO_Q19, providerId: 'opencode', caps: nmUnknown.caps }, needs: { tools: true } }).code, 'tools', '19b-C-02m 未补证工具能力前工具请求被拒');
    const sigBases = [nmMod.metaSig, nmText.metaSig, nmUnknown.metaSig];
    eq(new Set(sigBases).size, 3, '19b-C-02n 图片能力 / 工具能力 / 元数据变化都纳入 metaSig');
    const pC2 = makePool19({ keys: [{ key: 'k1', id: 'k1', group: 'a', account: 'ws1' }], cfgRef: { cfg: cfg19() }, nowRef: { now: t19 } });
    pC2.probeCache.set('k1|' + GO_Q19, { ok: true, probeAt: t19, expiresAt: t19 + 24 * 3600e3, metaSig: nmMod.metaSig, eligGen: 0 });
    const nmMod2 = GF.normalizeModel(item(GO_Q19, { modalities: { input: ['text', 'image/png'], output: ['text'] }, api: { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } } }), { now: t19 });
    pC2._processKeyCatalog({ key: 'k1', id: 'k1' }, [{ ...item(GO_Q19, { modalities: { input: ['text', 'image/png'], output: ['text'] }, api: { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } } }) }], { now: t19, cfg: pC2.getConfig(), denySet: new Set(), genAt: 0 });
    eq([nmMod2.metaSig !== nmMod.metaSig, pC2.probeCache.has('k1|' + GO_Q19)], [true, false], '19b-C-02o 元数据签名变化立即撤销旧探针');
    const liveCompat = { id: GO_A19, keyEntries: [
      { id: GO_A19, wireId: GO_A19, keyId: 'k1', caps: nmMod.caps, metaSig: 'a', training: false, probeAt: t19, probeOk: true, usableUntil: t19 + 3600e3 },
      { id: GO_A19, wireId: GO_A19, keyId: 'k2', caps: nmUnknown.caps, metaSig: 'b', training: false, probeAt: t19, probeOk: true, usableUntil: t19 + 3600e3 },
    ] };
    const compatC2 = { history: { ok: true, safe: true }, policy: 'aggressive', estimate: 10, maxTokens: 128, needs: { tools: true }, toolChoice: '', imageMimes: [], midLoop: false, fromModel: GO_A19, fromCaps: null };
    const compC2 = pC2._compatibleEntries(liveCompat, GO_A19, compatC2);
    eq(compC2.map(e => e.keyId), ['k1'], '19b-C-02p 按 key×ID 筛选兼容集合：工具请求只投给声明/补证可用的 key');
    const compImg = pC2._compatibleEntries(liveCompat, GO_A19, { ...compatC2, needs: { vision: true }, imageMimes: ['image/png'] });
    eq(compImg.map(e => e.keyId), ['k1'], '19b-C-02q 同模型不同 key 的视觉/格式能力独立筛选');

    // ---- C-06 每 key 每模型独立到期 ----
    const cfgRef6 = { cfg: { ...cfg19(), refresh_minutes: 15 } };
    const nowRef6 = { now: t19 };
    const keys6 = [{ key: 'ok1', id: 'k1', group: 'a', account: 'ws1' }];
    const cat6 = { data: [item(GO_A19, { expiresAt: new Date(t19 + 5 * 60000).toISOString() }), item(GO_B19)] };
    const p6 = makePool19({ keys: keys6, cfgRef: cfgRef6, nowRef: nowRef6, transport: fakeTransport(() => cat6), stateDir: fs.mkdtempSync(path.join(sb.dir, 'gf19b-')) });
    try {
      await p6.refreshCatalog({ reason: 'unit' });
      eq([p6.snapshot.byKeyModel.size, p6.snapshot.ranked.length], [2, 2], '19b-C-06 初始目录两模型均探针就绪');
      eq(p6._liveRanked(t19 + 5 * 60000 - 1, cfgRef6.cfg).map(m => m.id), [GO_A19, GO_B19], '19b-C-06a 截止前 1ms A 仍有效');
      eq(p6._liveRanked(t19 + 5 * 60000, cfgRef6.cfg).map(m => m.id), [GO_B19], '19b-C-06b 等于截止时刻 A 被剔除，B 不受连累');
      eq(p6._liveRanked(t19 + 5 * 60000 + 1, cfgRef6.cfg).map(m => m.id), [GO_B19], '19b-C-06c 截止后 1ms B 仍可用');
      eq(p6.buildFreeSegment({ mode: 'pool', now: t19 + 6 * 60000 }).units.map(u => u.actualId), [GO_B19], '19b-C-06d 12:06 直调 V 只选未过期的 B');
      eq(p6.buildFreeSegment({ mode: 'pinned', pinnedId: GO_B19, now: t19 + 6 * 60000 }).units.map(u => u.actualId), [GO_B19], '19b-C-06e 12:06 点名 B 可用');
      const pinExp = p6.buildFreeSegment({ mode: 'pinned', pinnedId: GO_A19, now: t19 + 6 * 60000 });
      eq([pinExp.units.length, pinExp.reject?.status, pinExp.reject?.code], [0, 503, 'go-free-expired'], '19b-C-06f 12:06 点名已过期 A 本地拒绝 go-free-expired');
      const recCat = { id: 'cat-bound-free', wireId: 'cat-bound-free', keyId: 'k1', eligGen: p6._keyGen('k1'), metaSig: 'm-cat', caps: nmMod.caps, fetchedAt: t19, expiresAt: 0 };
      p6.keyState.get('k1').records.set(recCat.id, recCat);
      p6.probeCache.set('k1|cat-bound-free', { ok: true, probeAt: t19, expiresAt: t19 + 24 * 3600e3, metaSig: 'm-cat', eligGen: p6._keyGen('k1') });
      eq(p6._usableUntil(recCat, p6.probeCache.get('k1|cat-bound-free'), { ...cfgRef6.cfg, refresh_minutes: 15 }), t19 + 30 * 60000, '19b-C-06g catalogUntil = fetchedAt + (refresh_minutes+15)min');
      eq([!!p6._liveProbeRec(recCat, t19 + 30 * 60000 - 1, { ...cfgRef6.cfg, refresh_minutes: 15 }), p6._liveProbeRec(recCat, t19 + 30 * 60000, { ...cfgRef6.cfg, refresh_minutes: 15 }), p6._liveProbeRec(recCat, t19 + 30 * 60000 + 1, { ...cfgRef6.cfg, refresh_minutes: 15 })], [true, null, null], '19b-C-06h 目录时间到点即失效（前 1ms 有效、等于/后 1ms 无效）');
      const recExp = { ...recCat, id: 'exp-bound-free', metaSig: 'm-exp', expiresAt: t19 + 5 * 60000 };
      p6.keyState.get('k1').records.set(recExp.id, recExp);
      p6.probeCache.set('k1|exp-bound-free', { ok: true, probeAt: t19, expiresAt: t19 + 24 * 3600e3, metaSig: 'm-exp', eligGen: p6._keyGen('k1') });
      eq(p6._usableUntil(recExp, p6.probeCache.get('k1|exp-bound-free'), { ...cfgRef6.cfg, refresh_minutes: 720 }), t19 + 5 * 60000, '19b-C-06i expiresAt 约束优先于目录时间');
      const recProbe = { ...recCat, id: 'probe-bound-free', metaSig: 'm-pr' };
      p6.keyState.get('k1').records.set(recProbe.id, recProbe);
      const probeOldAt = t19 - (24 * 3600e3 - 10 * 60000);
      p6.probeCache.set('k1|probe-bound-free', { ok: true, probeAt: probeOldAt, expiresAt: probeOldAt + 24 * 3600e3, metaSig: 'm-pr', eligGen: p6._keyGen('k1') });
      const cfgPr = { ...cfgRef6.cfg, refresh_minutes: 720 };
      eq(p6._usableUntil(recProbe, p6.probeCache.get('k1|probe-bound-free'), cfgPr), t19 + 10 * 60000, '19b-C-06j usableUntil 取 catalogUntil / expiresAt / probeAt+24h 三者最小值');
      eq([!!p6._liveProbeRec(recProbe, t19 + 10 * 60000 - 1, cfgPr), p6._liveProbeRec(recProbe, t19 + 10 * 60000, cfgPr), p6._liveProbeRec(recProbe, t19 + 10 * 60000 + 1, cfgPr)], [true, null, null], '19b-C-06k 探针时间到点即失效（前 1ms 有效、等于/后 1ms 无效）');
      const recUnprobed = { ...recCat, id: 'unprobed-free', metaSig: 'm-un' };
      eq(p6._liveProbeRec(recUnprobed, t19, cfgPr), null, '19b-C-06l 缺成功探针的记录不准入');
    } finally { p6.stop(); }
    const cfgRefM = { cfg: { ...cfg19(), refresh_minutes: 15 } };
    const nowRefM = { now: t19 };
    const keysM = [{ key: 'mk1', id: 'k1', group: 'a', account: 'ws1' }, { key: 'mk2', id: 'k2', group: 'a', account: 'ws2' }];
    let catM = { mk1: { status: 200, data: [item(GO_A19)] }, mk2: { status: 200, data: [item(GO_A19)] } };
    const pM = makePool19({ keys: keysM, cfgRef: cfgRefM, nowRef: nowRefM, transport: fakeTransport(k => catM[k]), stateDir: fs.mkdtempSync(path.join(sb.dir, 'gf19b-')) });
    try {
      await pM.refreshCatalog({ reason: 'unit' });
      eq(pM._liveRanked(t19, cfgRefM.cfg).map(m => m.keyEntries.map(e => e.keyId)), [['k1', 'k2']], '19b-C-06m 初始两 key 都就绪');
      nowRefM.now = t19 + 10 * 60000;
      catM = { mk1: { status: 500, data: [] }, mk2: { status: 200, data: [item(GO_A19)] } };
      await pM.refreshCatalog({ reason: 'unit' });
      eq(pM.snapshot.byModel.get(GO_A19).keyEntries.map(e => [e.keyId, e.fetchedAt]), [['k1', t19], ['k2', nowRefM.now]], '19b-C-06n key1 失败不续期、key2 新目录只更新自己的 fetchedAt');
      eq(pM._liveRanked(t19 + 30 * 60000 - 1, cfgRefM.cfg)[0]?.keyEntries.map(e => e.keyId), ['k1', 'k2'], '19b-C-06o 12:29:59.999 两 key 均有效');
      eq(pM._liveRanked(t19 + 30 * 60000, cfgRefM.cfg)[0]?.keyEntries.map(e => e.keyId), ['k2'], '19b-C-06p 12:30:00 key1 到期被剔除，key2 新目录不延长旧资格');
      const now30 = t19 + 30 * 60000; nowRefM.now = now30;
      const kObj1 = keysM[0], kObj2 = keysM[1];
      const targetM = { isGoFree: true, logicalModel: GO_A19, wireModel: GO_A19, providerId: 'opencode', compat: null };
      const admK1 = pM.admitAttempt(targetM, 'k1', kObj1, now30);
      const admK2 = pM.admitAttempt(targetM, 'k2', kObj2, now30);
      eq([admK1.ok, admK1.reason, admK2.ok], [false, 'go-free-expired', true], '19b-C-06q 最终准入与读取一致：过期 key1 拒绝、有效 key2 放行');
      const summ30 = pM.summary();
      eq([summ30.eligibleCount, summ30.leader], [1, GO_A19], '19b-C-06r 12:30 leader/eligibleCount 只按有效 key2 计');
      eq([pM.nestedFreeStatus({ model: GO_A19, providerId: 'opencode', via: 'go-free' }, { history: null }).ok, pM.buildFreeSegment({ mode: 'pool', now: now30 }).units.map(u => u.actualId)], [true, [GO_A19]], '19b-C-06s 嵌套续接与直调仍一致可用 B/A');
      eq([pM.buildFreeSegment({ mode: 'pinned', pinnedId: GO_A19, now: now30 }).units.map(u => u.actualId)], [[GO_A19]], '19b-C-06t 12:30 点名仍成功（key2）');
      nowRefM.now = t19 + 40 * 60000;
      eq(pM._liveRanked(nowRefM.now, cfgRefM.cfg), [], '19b-C-06u 12:40 key2 也到期，全部过期后 0 候选');
      const summ40 = pM.summary();
      eq([summ40.eligibleCount, summ40.leader, summ40.state], [0, null, 'empty'], '19b-C-06v 全部过期后 summary eligibleCount=0、无 leader');
      eq(pM.buildFreeSegment({ mode: 'pool', now: nowRefM.now }).units.length, 0, '19b-C-06w 全部过期后直调 V 0 个可发目标');
      eq(pM.admitAttempt(targetM, 'k2', kObj2, nowRefM.now).reason, 'go-free-expired', '19b-C-06x 全部过期后最终准入拒绝 key2');
    } finally { pM.stop(); }

    // ---- C-09 Retry-After / 全池最早恢复时间解析 ----
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '5' }, body: '{}', now: t19 }).coolMs, 5000, '19b-C-09 模型级 429 解析 Retry-After 秒数');
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model' }, body: '{}', now: t19 }).coolMs, 60000, '19b-C-09a 缺失 Retry-After 回退 60 秒');
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '0.2' }, body: '{}', now: t19 }).coolMs, 1000, '19b-C-09b 解析结果至少 1 秒');
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': new Date(t19 + 120000).toUTCString() }, body: '{}', now: t19 }).coolMs, 120000, '19b-C-09c 支持 HTTP 日期');
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '5', 'x-ratelimit-reset': new Date(t19 + 90000).toUTCString() }, body: '{}', now: t19 }).coolMs, 90000, '19b-C-09d 同项多个有效重置约束取较晚者');
    const acc9 = PA.classifyGoFailure({ status: 429, headers: { 'retry-after': '5' }, body: JSON.stringify({ error: { message: 'workspace monthly quota exceeded' } }), now: t19 });
    eq([acc9.kind, acc9.stopChain, acc9.healthSample], ['account-rate-limit', true, false], '19b-C-09e 账号级 429 立即停链，不进入模型级冷却聚合');
    const mix9 = PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '5' }, body: JSON.stringify({ error: { message: 'model rate limit' } }), now: t19 });
    eq([mix9.kind, mix9.healthSample, mix9.coolMs], ['model-rate-limit', true, 5000], '19b-C-09f 模型级 429 作为全池最早恢复候选');

    // ---- 19c-C-01: 严格定价与 monthly_usage 类型校验 ----
    const baseItem19c = (id, over = {}) => ({
      id, type: 'chat', limit: { context: 100000, output: 8192 },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      go: { monthly_usage: null, training: false, zdr: true },
      capabilities: { tool_call: true, reasoning: { supported: true }, structured_output: true },
      ...over,
    });
    eq(GF.normalizeModel(baseItem19c('ok-zero-null-free'), { now: t19 }).ok, true, '19c-C-01a 零价 + monthly_usage:null 正例通过');
    const nestedPaid = baseItem19c('alpha-free', { cost: { text: { input: { price: 0, cache: { read: { short: { price: 0.05 } } } }, output: { price: 0 } } } });
    eq([GF.normalizeModel(nestedPaid, { now: t19 }).ok, GF.normalizeModel(nestedPaid, { now: t19 }).reason], [false, 'paid'], '19c-C-01b 嵌套缓存正价拒绝（paid）');
    const tierPaid = baseItem19c('tier-free', { cost: { text: { input: { price: 0 }, output: { price: 0 } }, tiers: [{ threshold: 128000, input: { price: 0.1 } }] } });
    eq([GF.normalizeModel(tierPaid, { now: t19 }).ok, GF.normalizeModel(tierPaid, { now: t19 }).reason], [false, 'paid'], '19c-C-01c 阶梯正价拒绝（paid）');
    const tierMetaOk = baseItem19c('tier-zero-free', { cost: { text: { input: { price: 0 }, output: { price: 0 } }, tiers: [{ threshold: 128000, min_tokens: 1, max_tokens: 200000, input: { price: 0 }, output: { price: 0 } }] } });
    eq(GF.normalizeModel(tierMetaOk, { now: t19 }).ok, true, '19c-C-01d 白名单元数据正数 threshold/min_tokens/max_tokens 不误判为收费');
    const unknownObj = baseItem19c('unk-obj-free', { cost: { text: { input: { price: 0 }, output: { price: 0 } }, custom_fee: { foo: 'bar' } } });
    eq([GF.normalizeModel(unknownObj, { now: t19 }).ok, GF.normalizeModel(unknownObj, { now: t19 }).reason], [false, 'unverified-price'], '19c-C-01e 未知嵌套对象保守拒绝');
    const nullLeaf = baseItem19c('null-leaf-free', { cost: { text: { input: { price: 0 }, output: { price: 0 } }, cache: { read: null } } });
    eq([GF.normalizeModel(nullLeaf, { now: t19 }).ok, GF.normalizeModel(nullLeaf, { now: t19 }).reason], [false, 'unverified-price'], '19c-C-01f 金额叶子 null 保守拒绝');
    for (const [tagU, mu, exp] of [['number', 10, 'subscription-usage'], ['object', { go: 10 }, 'unverified-usage'], ['string', '10', 'unverified-usage'], ['zero', 0, 'unverified-usage'], ['neg', -1, 'unverified-usage'], ['bool', false, 'unverified-usage'], ['array', [], 'unverified-usage'], ['missing', undefined, 'unverified-usage']]) {
      const go = mu === undefined ? { training: false, zdr: true } : { monthly_usage: mu, training: false, zdr: true };
      const rU = GF.normalizeModel(baseItem19c('subq-savant-1.4-free', { go }), { now: t19 });
      eq([rU.ok, rU.reason], [false, exp], `19c-C-01g monthly_usage=${tagU} 拒绝（${exp}）`);
    }
    // T-02：免费证据在 deny 之前提取，普通模型不因 deny 误伤
    const deniedFree = GF.normalizeModel(baseItem19c('demo-nosuffix', { go: { monthly_usage: null, training: false, free: true } }), { now: t19, denySet: new Set(['demo-nosuffix']) });
    eq([deniedFree.ok, deniedFree.freeEvidence, deniedFree.reason], [false, true, 'denied'], '19c-C-02a 有免费证据但被 deny 的无后缀 ID 保留 freeEvidence 供保护');
    const deniedOrdinary = GF.classifyGoRequest('glm-5.4', { denyIds: new Set(['glm-5.4']), staticKnown: id => id === 'glm-5.4' });
    eq(deniedOrdinary.kind, 'normal', '19c-C-02b 已注册普通模型不受 go_free.deny 误伤');
    const deniedUnknown = GF.classifyGoRequest('demo-nosuffix', { denyIds: new Set(['demo-nosuffix']), staticKnown: () => false });
    eq([deniedUnknown.kind, deniedUnknown.deniedOnly], ['pinned', true], '19c-C-02c 未注册且在 deny 内的 ID 冷启动拦截');

    // ---- 19c-C-03/04: classifyGoFailure 范围冲突与送达不明 ----
    const c4a = PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'workspace', 'retry-after': '90' }, body: JSON.stringify({ error: { code: 'model_rate_limit', message: 'workspace quota exceeded' } }), now: t19 });
    eq([c4a.kind, c4a.stopChain, c4a.wideScope], ['account-rate-limit', true, 'workspace'], '19c-C-04a x-ratelimit-scope=workspace 覆盖 model_rate_limit');
    const c4b = PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model', 'x-error-scope': 'workspace', 'retry-after': '90' }, body: JSON.stringify({ error: { code: 'model_rate_limit', message: 'limit' } }), now: t19 });
    eq([c4b.kind, c4b.stopChain, c4b.evidenceSource], ['account-rate-limit', true, 'header-conflict'], '19c-C-04b 双头冲突取更严（workspace 优先于 model）');
    const c4c = PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'workspace', 'x-error-scope': 'model', 'retry-after': '90' }, body: JSON.stringify({ error: { code: 'model_rate_limit', message: 'limit' } }), now: t19 });
    eq([c4c.kind, c4c.stopChain, c4c.evidenceSource], ['account-rate-limit', true, 'header-conflict'], '19c-C-04c 反转双头仍取更严');
    const c4d = PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'global', 'retry-after': '30' }, body: '{}', now: t19 });
    eq([c4d.kind, c4d.wideScope], ['account-rate-limit', 'global'], '19c-C-04d global 范围映射 wideScope=global');
    const c4e = PA.classifyGoFailure({ status: 403, headers: { 'x-error-scope': 'workspace', 'x-ratelimit-scope': 'model' }, body: JSON.stringify({ error: { message: 'model forbidden' } }), now: t19 });
    eq([c4e.kind, c4e.stopChain], ['account-forbidden', true], '19c-C-04e 403 双头冲突取更严（account-forbidden）');
    const c4f = PA.classifyGoFailure({ status: 429, body: JSON.stringify({ error: { code: 'model_rate_limit', message: 'per model limit' } }), now: t19 });
    eq([c4f.kind, c4f.stopChain], ['model-rate-limit', false], '19c-C-04f 无头但明确 model_rate_limit 且无宽范围文本 → model-rate-limit');
    const c4g = PA.classifyGoFailure({ status: 429, body: JSON.stringify({ error: { code: 'model_rate_limit', message: 'monthly quota exceeded' } }), now: t19 });
    eq([c4g.kind, c4g.stopChain], ['account-rate-limit', true], '19c-C-04g 正文含 monthly quota 覆盖 model_rate_limit');
    for (const st of [500, 502, 504]) {
      const rDu = PA.classifyGoFailure({ status: st, body: '{"error":{"message":"upstream error"}}', now: t19 });
      eq([rDu.kind, rDu.stopChain, rDu.healthSample], ['delivery-unknown', true, false], `19c-C-03a ${st} 默认 delivery-unknown 停链不计健康`);
    }
    eq(PA.classifyGoFailure({ status: 503, body: '<html>bad gateway</html>', now: t19 }).kind, 'delivery-unknown', '19c-C-03b HTML 503 → delivery-unknown');
    eq(PA.classifyGoFailure({ status: 503, body: '{"error":{"message":"service temporarily unavailable"}}', now: t19 }).kind, 'delivery-unknown', '19c-C-03c 模糊 503 → delivery-unknown');
    eq(PA.classifyGoFailure({ status: 503, body: '{"error":{"code":"model_busy","message":"busy"}}', now: t19 }).kind, 'model-transient', '19c-C-03d 精确 model_busy 503 允许逻辑池切换');
    eq(PA.classifyGoFailure({ status: 503, body: '{"error":{"message":"model busy"}}', now: t19 }).kind, 'model-transient', '19c-C-03e 独立消息 model busy 允许逻辑池切换');
    eq(PA.classifyGoFailure({ status: 429, headers: { 'x-ratelimit-scope': 'model' }, body: '{"error":{"message":"model rate limit"}}', now: t19, truncated: true }).kind, 'delivery-unknown', '19c-C-03f 截断错误体强制 delivery-unknown');

    // 19d-C-05 分类允许重试与是否收紧权限是独立结论。
    const classify19d = (status, error, headers = {}, truncated = false) => PA.classifyGoFailure({
      status, headers, body: typeof error === 'string' ? error : JSON.stringify({ error }), truncated, now: t19,
    });
    const model19d = { 'x-error-scope': 'model' };
    const global19d = { ...model19d, 'x-ratelimit-scope': 'global', 'retry-after': '90' };
    for (const [label, r, kind, ws = '', cool = 0] of [
      ['模型码与工作区配额冲突', classify19d(503, { code: 'model_busy', message: 'workspace quota exhausted' }), 'delivery-unknown'],
      ['模型码与账号类型冲突', classify19d(503, { type: 'account_limit', code: 'model_busy' }), 'delivery-unknown'],
      ['模型码与全局范围冲突', classify19d(503, { type: 'model_busy', scope: 'global' }), 'delivery-unknown'],
      ['模型码与送达不明冲突', classify19d(503, { code: 'model_busy', message: 'gateway timeout' }), 'delivery-unknown'],
      ['模糊 429', classify19d(429, 'Too many requests. Please retry the model later.'), 'account-rate-limit', 'workspace', 60000],
      ['零秒至少等一秒', classify19d(429, 'slow down', { 'retry-after': '0' }), 'account-rate-limit', 'workspace', 1000],
      ['已到期 HTTP 日期至少等一秒', classify19d(429, 'slow down', { 'retry-after': new Date(t19 - 5000).toUTCString() }), 'account-rate-limit', 'workspace', 1000],
      ['未核验限流码', classify19d(429, { code: 'model_limit' }), 'account-rate-limit', 'workspace', 60000],
      ['模型头与工作区拒绝冲突', classify19d(403, { message: 'workspace access denied' }, model19d), 'account-forbidden', 'workspace'],
      ['模型头与账号码冲突', classify19d(403, { code: 'account_disabled' }, model19d), 'account-forbidden', 'workspace'],
      ['全局头与模型头冲突', classify19d(429, { code: 'model_rate_limit' }, global19d), 'account-rate-limit', 'global', 90000],
      ['全局错误字段', classify19d(429, { type: 'model_rate_limit', scope: 'global' }, model19d), 'account-rate-limit', 'global', 60000],
      ['政策拒绝', classify19d(429, 'model blocked by policy', model19d), 'terminal-client'],
      ['政策码与模型码冲突', classify19d(503, { type: 'content_policy_violation', code: 'model_busy' }), 'terminal-client'],
      ['政策拒绝仍记明确全局限流', classify19d(429, 'model blocked by policy', global19d), 'terminal-client', 'global', 90000],
      ['政策拒绝仍记明确全局撤权', classify19d(403, 'safety', global19d), 'terminal-client', 'global'],
      ['截断不重试仍记明确全局限流', classify19d(429, 'model rate limit', global19d, true), 'delivery-unknown', 'global', 90000],
      ['截断不重试仍记明确全局撤权', classify19d(403, '', global19d, true), 'delivery-unknown', 'global'],
      ['端点不存在', classify19d(404, 'endpoint not found', model19d), 'terminal-client'],
      ['普通路由不存在', classify19d(404, { code: 'model_not_found', message: 'route not found' }), 'terminal-client'],
      ['空白 404', classify19d(404, ''), 'terminal-client'],
      ['含糊 401', classify19d(401, 'unauthorized'), 'terminal-client'],
      ['HTML', classify19d(503, '<html>model busy</html>'), 'delivery-unknown'],
      ['HTML 不允许模型头触发重试', classify19d(429, '<p>model rate limit</p>', model19d), 'account-rate-limit', 'workspace', 60000],
      ['请求回显', classify19d(429, { request: { message: 'model rate limit', type: 'model_rate_limit' } }), 'account-rate-limit', 'workspace', 60000],
      ['非标字段类型', classify19d(503, { code: ['model_busy'], message: { value: 'model busy' } }), 'delivery-unknown'],
      ['504 不重放', classify19d(504, { code: 'model_busy' }), 'delivery-unknown'],
    ]) eq([r.kind, r.stopChain, r.retryModel, r.retryKey, r.healthSample, r.revoke, r.wideScope, r.coolMs],
      [kind, true, false, false, false, false, ws, cool], '19d-C-05 停链 ' + label);
    for (const [r, kind, revoke, sample] of [
      [classify19d(404, { code: 'model_not_found' }), 'model-retired', true, false],
      [classify19d(404, 'model not found'), 'model-retired', true, false],
      [classify19d(403, 'region not available', model19d), 'model-forbidden', true, false],
      [classify19d(429, { type: 'model_rate_limit' }), 'model-rate-limit', false, true],
      [classify19d(429, 'model rate limit exceeded'), 'model-rate-limit', false, true],
      [classify19d(503, 'model busy'), 'model-transient', false, true],
    ]) eq([r.kind, r.stopChain, r.retryModel, r.retryKey, r.revoke, r.healthSample, r.wideScope],
      [kind, false, true, false, revoke, sample, ''], '19d-C-05 可恢复 ' + kind);
    const key19d = classify19d(401, { code: 'invalid_api_key' }, { 'x-error-scope': 'key' });
    eq([key19d.kind, key19d.retryKey, key19d.retryModel, key19d.revoke], ['key-invalid', true, false, true], '19d-C-05 明确无效凭证只允许换 key');
    const ocOverload = classify19d(429, { type: 'rate_limit_error', message: 'The inference service is overloaded. Please try again later.' }, { 'retry-after': '7' });
    eq([ocOverload.kind, ocOverload.stopChain, ocOverload.retryModel, ocOverload.healthSample, ocOverload.wideScope, ocOverload.coolMs, ocOverload.reason],
      ['model-rate-limit', false, true, true, '', 7000, 'go-model-429'], '24g OpenCode 429 inference service overloaded 归模型级限流');
    const ocOverloadWs = classify19d(429, { type: 'rate_limit_error', message: 'The inference service is overloaded. Please try again later.' }, { 'x-ratelimit-scope': 'workspace', 'retry-after': '7' });
    eq([ocOverloadWs.kind, ocOverloadWs.stopChain, ocOverloadWs.wideScope, ocOverloadWs.coolMs],
      ['account-rate-limit', true, 'workspace', 7000], '24g workspace 头仍覆盖 inference service overloaded');
  }
} catch (e) {
  failed = true;
  console.error('FAIL ' + ((e && e.stack) || e));
} finally {
  if (failed) console.error('sandbox: ' + sb.dir); else sb.rm();
}
if (failed) process.exit(1);
console.log(`PASS ${N} checks（核心模块单测 + 结构 / 构建清单 / 16h 旧 build）`);
