// 本地假上游、独立时钟和内存会话，不连接真实服务。
// 2026-12-17 起的语义（实施计划 5.2 / 5.4）：跨模型只在安全点做（上一轮已经结束、最后一条是用户的新输入）；工具循环中一律不跨（没验证过的适配不开）。
// 空闲时长只是"既有 Flash 会话要不要迁到 GLM"的辅助条件，不再是理由（禁止只因空闲 10 分钟跨模型）；被 GLM 全池限额挤到兜底模型的会话到了安全点自己回 GLM（2026-12-17b 起：不再特殊退回 Flash，按配置里的普通兜底链走 glm-5.4 → kimi-k3，Flash 一次都不发）；
// 路由里的会话上限是 session_max（默认 100，2026-12-22c 起）、过期看 session_ttl_minutes，不再跟"最近调用"的 recent_page_count 走。
// 2026-12-17b：夜间 1000 > 高峰分流 900 > 手动 800 > 已有绑定 700；空闲阈值是 weekday-peak 规则自己的 switch.idleMinutes（旧配置 claude_session_idle_minutes 编译进去）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { FRESH, LOOP_OPEN, ADMIN_AUTH, adminConfig, fakeClock, freePort, health, readBody, sandbox, serve, withAdminAuth } from './lib/relay-test-kit.mjs';   // 共用夹具
import { createGoFreeFixture, publicFree, GF_A, GF_B, GF_V, GF_GLM, GF_KIMI } from './lib/go-free-19b-kit.mjs';
import { testCountBindings } from './lib/go-free-19d.mjs';
withAdminAuth();                                            // 这一套里零散的 fetch(...)：管理路径自动带上口令（2026-12-17 起管理端点一律要口令）

const sb = sandbox('relay-sessions', { entryName: 'proxy.mjs' });
const flash = 'deepseek-v4.1-flash', glm = 'glm-5.4', kimi = 'kimi-k3', hits = [];
const mock = await serve(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  const { json: body } = await readBody(req);
  hits.push({ model: body.model, uri: req.url, auth: req.headers.authorization, api: req.headers['x-api-key'], body });
  if (body.hold) { held = res; return; }
  if ((body.deny || (body.partial && req.headers.authorization !== 'Bearer main-1234')) && body.model === glm) { res.writeHead(429); res.end('[1308] quota'); return; }
  if (body.force429) { res.writeHead(429); res.end('rate-limited'); return; }
  if (body.sample) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ usage: { input_tokens: body.sample - 100, cache_read_input_tokens: 100, output_tokens: 20 } })); return;
  }
  res.end('{"ok":true}');
});
const port = await freePort(), relay = 'http://127.0.0.1:' + port;
const clock = fakeClock(sb.write), setTime = clock.set;
const config = { upstream: mock.url, port, max_concurrent: 2, claude_session_routing: true, night_opencode_enabled: false, retry_waits_ms: [], fallback_error_pattern: '1308', fallbacks: { 'glm-5.4': [kimi] },   // GLM 的额度错误算兜底错误、GLM → Kimi 一条普通兜底链（2026-12-17b：高峰分流的 GLM 额度耗尽不再特殊退回 Flash）   // 夜间规则关着（2026-12-16h 起默认开着；这一套把假时钟拨到过 08:59）
  key_pool_file: sb.write('main.json', { keys: [{ key: 'main-1234', group: 'a' }], allow: ['client'] }),
  model_upstreams: { opencode: { base_url: mock.url + '/go', models: [flash], token_file: sb.write('go.token', 'alternate-1234') } }, ...adminConfig() };
sb.write('relay-proxy.config.json', config);
let child, held, failed = false, poolSize = 1;                // poolSize = 主站 key 池里现在有几把 key（兜底到 Kimi 时用哪把由池子按权重选，只断言它在池子里）
const state = async () => (await fetch(relay + '/__relay_proxy_recent?json=1', { headers: { connection: 'close' } })).json();
async function start() {
  child = spawn(process.execPath, [...clock.args, sb.script], { windowsHide: true, stdio: 'inherit' });
  for (let i = 0; i < 100; i++) { try { if ((await state()).build) return; } catch { /* 还没起来 */ } await delay(40); }
  throw Error('proxy startup failed');
}
async function stop() { if (child?.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; } }
// 真实 Claude Code（2.1.347，2026-12-16 抓包）的第一条请求有两条消息：user（提示词 + 附带的上下文）、system（环境信息）；之后是 user、system、assistant、user…
// 新会话 = 还没有 assistant 回合。subagent 和主会话共用会话 ID，它的第一条请求同样是 [user, system]。
const fresh = FRESH, single = [{ role: 'user', content: 'hello' }];   // 只有一条 user 的写法（别的客户端）同样算新会话
const old = [...fresh, { role: 'assistant', content: 'ok' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }];   // 工具循环中：最后一条是 tool_result
const done = [...old, { role: 'assistant', content: 'done' }, { role: 'user', content: 'next question' }];                                              // 安全点：这一轮已经结束，最后一条是用户的新输入
const sha12 = id => createHash('sha256').update(id).digest('hex').slice(0, 12);
async function call(id, expected, { messages = fresh, agent = 'claude-cli/2.1.347 (external, sdk-cli)', count = false, extra = {}, status = 200, encode = JSON.stringify } = {}) {
  const onMain = expected !== flash;                   // glm-5.4 / kimi-k3 走主站（New API 的 key 池）；Flash 走 OpenCode
  const req = { model: flash, messages, ...extra };
  const res = await fetch(relay + '/v1/messages' + (count ? '/count_tokens' : '') + '?beta=true', { method: 'POST', headers: {
    'user-agent': agent, 'content-type': 'application/json', authorization: 'Bearer client', ...(id ? { 'x-claude-code-session-id': id } : {})
  }, body: encode(req) });
  const text = await res.text(); await delay(30);
  assert.equal(res.status, status, 'HTTP ' + res.status + ' ' + text.slice(0, 300) + ' | 最近的上游请求 ' + JSON.stringify(hits.slice(-3).map(h => [h.uri, h.auth, Object.assign({}, h.body, { messages: h.body.messages.length + ' 条消息，最后一条 ' + h.body.messages.at(-1).role })])));
  const hit = extra.hold ? hits.find(h => h.body.hold) : hits.at(-1);
  assert.equal(res.headers.get('x-relay-proxy-upstream'), onMain ? 'new-api' : 'opencode');
  assert.deepEqual(hit.body, { ...req, model: expected });
  if (!config.model_upstreams.opencode.key_pool_file) { if (onMain && poolSize > 1) assert.match(hit.auth, /^Bearer main-(123[4-9]|124[0-2])$/, '上游收到的凭证（9 把 key 的池子里的任意一把）：' + hit.auth); else assert.equal(hit.auth, onMain ? 'Bearer main-1234' : 'Bearer alternate-1234', '上游收到的凭证：' + JSON.stringify(hits.slice(-3))); }
  if (onMain) assert.match(hit.api, /^main-12(3[4-9]|4[0-2])$/); else assert.equal(hit.api, undefined);
  assert.equal(hit.uri, (onMain ? '' : '/go') + '/v1/messages' + (count ? '/count_tokens' : '') + '?beta=true');
}
try {
  setTime('08:59'); await start();
  const pre = randomUUID(), morning = randomUUID(), lunch = randomUUID(), afternoon = randomUUID(), unknown = randomUUID();
  await call(pre, flash); setTime('09:00');
  await call(pre, flash, { messages: old }); await call(unknown, flash, { messages: old });
  await call(morning, flash, { count: true }); await call(morning, glm);
  await call(morning, glm, { messages: fresh });                                  // subagent 的第一条请求（没有 assistant 消息）跟着主会话已有的绑定走，不重新判定
  await call(morning, glm, { count: true }); await call(null, flash); await call(randomUUID(), flash, { agent: 'unrelated' });
  await call(randomUUID(), glm, { messages: single });                            // 只有一条 user 也算新会话
  await call(randomUUID(), glm, { encode: r => JSON.stringify(r, null, 1).replace(/"role":/g, '"role" :') });   // 键值之间带空白（别的客户端的序列化方式）
  await call(randomUUID(), glm, { messages: [{ role: 'user', content: [{ type: 'text', text: 'log line {"role":"assistant"} end' }, ...fresh[0].content] }, fresh[1]] });   // 正文里出现 "role":"assistant" 这样的文字（JSON 里是转义过的）不会误判成已有回合
  const cnt = randomUUID(); await call(cnt, flash, { count: true });
  assert.ok(!(await state()).sessions.some(s => s.id === sha12(cnt)), 'count_tokens 只读已有的会话：不新建');
  const reload = async minutes => {
    sb.write('relay-proxy.config.json', { ...config, claude_session_idle_minutes: minutes });
    for (let i = 0; i < 60; i++) { if ((await health(relay)).sessionRouting.idleMinutes === minutes) return; await delay(80); }
    throw Error('hot reload timeout');
  };
  const h = await health(relay);
  assert.equal(h.sessionRouting.idleMinutes, 10);
  await reload(3);
  setTime('09:02:59'); await call(pre, flash, { messages: old }); await call(unknown, flash, { messages: done });   // 空闲不到 3 分钟：工具循环中、安全点都不迁
  const inFlight = call(pre, flash, { messages: old, extra: { hold: true } });
  for (let i = 0; i < 100 && !held; i++) await delay(10); assert.ok(held);
  setTime('09:09'); await call(pre, flash, { count: true }); held.end('{}'); await inFlight;     // 在途时 count_tokens：跟着已有绑定走
  setTime('09:10'); await call(pre, flash, { count: true });
  setTime('09:12:00'); await call(pre, glm, { messages: done });                // 离上一次完成（09:09）满 3 分钟 → 迁：count_tokens 不刷新活跃时间（刷新了的话这时才空闲 2 分钟）
  setTime('09:14:59'); await call(unknown, flash, { messages: old });           // 空闲 12 分钟但工具循环还没结束：不迁（空闲不是理由），说明里写"分流等安全点"
  let row = (await state()).sessions.find(s => s.id === sha12(unknown));
  assert.deepEqual([row.deferred.rule, row.deferred.reason], ['weekday-peak', 'history'], '会话列表里看得到：想分流、在等安全点');
  assert.equal((await state()).recent[0].reason, '分流等安全点：history');
  setTime('09:27'); await call(unknown, glm, { messages: done });                // 同一个会话，这一轮结束了（又空闲了 12 分钟）→ 迁
  assert.equal((await state()).sessions.find(s => s.id === sha12(unknown)).deferred, undefined, '切过去以后"等安全点"的标记清掉');
  await reload(10);
  const idleID = randomUUID(); await call(idleID, flash, { messages: old });
  setTime('09:36:58'); await call(idleID, flash, { messages: old });
  setTime('09:46:58'); await call(idleID, flash, { messages: old });              // 空闲 20 分钟、工具循环中：还是 Flash
  setTime('09:57'); await call(idleID, glm, { messages: done });                   // 这一轮结束（又空闲 10 分钟）才迁
  setTime('11:59'); await call(randomUUID(), glm);
  setTime('12:00'); await call(morning, glm, { messages: old, extra: { big: 'x'.repeat(50000) } }); await call(lunch, flash);
  setTime('13:59'); await call(lunch, flash, { messages: old }); setTime('14:00'); await call(lunch, flash, { messages: old }); await call(afternoon, glm);
  await stop(); await start();
  assert.deepEqual((await state()).sessions, []);
  await call(pre, glm); await call(unknown, flash, { messages: old }); await call(lunch, flash, { messages: old }); await call(morning, flash, { messages: old }); await call(afternoon, glm);
  setTime('17:59'); await call(randomUUID(), glm);
  setTime('18:00'); await call(afternoon, glm, { messages: old }); await call(randomUUID(), flash);
  for (const day of [14, 15, 16, 17, 18, 19, 20]) { setTime('10:00', day); await call(randomUUID(), day < 19 ? glm : flash); }
  setTime('09:30', 21);
  const denied = randomUUID(), sent = hits.length;
  await call(denied, kimi, { extra: { deny: true, big: 'q'.repeat(60000) } });      // 高峰里的新会话 → 分流到 GLM；GLM 回额度错误：同一个 key 池试完了按普通兜底链走 Kimi（2026-12-17b：不再退回 Flash）
  assert.deepEqual(hits.slice(sent).map(h => h.model), [glm, kimi]);
  assert.deepEqual(hits.slice(sent).map(h => h.uri), ['/v1/messages?beta=true', '/v1/messages?beta=true'], '两次都发主站（Kimi 也在 New API 的 key 池上）');
  { const st0 = await state(), s0 = st0.sessions.find(s => s.id === sha12(denied));
    assert.deepEqual([s0.model, s0.upstream, st0.recent[0].model, st0.recent[0].via, st0.recent[0].upstream, st0.recent[0].requested], [kimi, 'new-api', glm, kimi, 'new-api', flash], 'Kimi 接管：会话记实际应答的 Kimi（同一个会话 ID，统计接着记）；最近记录 model = 规则想要的 GLM、via = 实际答话的 Kimi'); }
  await call(denied, kimi, { messages: old });                                     // 工具循环中的这一条由正在答话的 Kimi 接着答（不在工具循环里换模型，也不去试还在限额里的 GLM）
  assert.equal(hits.length, sent + 3);
  setTime('10:01', 21);
  await call(denied, kimi, { messages: old });                                     // 空闲 30 分钟也不在工具循环中回 GLM
  assert.equal(hits.length, sent + 4);
  await call(denied, glm, { messages: done });                                     // 到了安全点：回到时段分流想要的 GLM（限额已过）
  assert.equal(hits.length, sent + 5);
  {
    const sRow = (await state()).sessions.find(s => s.id === sha12(denied)), last = (await state()).recent[0];
    assert.deepEqual([sRow.model, sRow.upstream, last.model, last.upstream, last.requested], [glm, 'new-api', glm, 'new-api', flash], '接管期间记的是实际应答的模型 / 上游，回到 GLM 以后绑定跟着更新');
  }
  const before = hits.length; await call(null, flash, { extra: { force429: true }, status: 429 });
  assert.equal(hits.length, before + 1);
  const d = await state();
  assert.deepEqual(d.groups.map(g => [g.upstream, g.group, g.keys.length, g.share]), [['new-api', 'a', 1, 1], ['opencode', 'a', 1, 1]]);
  assert.equal(d.groups[0].keys[0].usable, true);
  assert.equal(d.groups[1].keys[0].usable, false);
  assert.ok(d.usage.quota.rows.some(r => r.upstream === 'opencode')); assert.ok(d.usage.quota.rows.some(r => r.upstream === 'new-api'));
  assert.ok(d.sessions.every(s => /^[0-9a-f]{12}$/.test(s.id)) && !JSON.stringify(d.groups).includes(morning) && d.sessions.some(s => s.cliId === morning.toLowerCase()));
  assert.ok(!JSON.stringify(d).includes('main-1234'));
  assert.ok(!JSON.stringify(d).includes('alternate-1234'));
  await stop();
  const many = Array.from({ length: 9 }, (_, i) => ({ key: 'main-' + (1234 + i), group: 'a', weight: i === 0 ? 1 : 10 }));
  sb.write('main.json', { keys: many, allow: ['client'] }); poolSize = many.length;
  await start();
  const partial = hits.length;
  await call(randomUUID(), glm, { extra: { partial: true } });
  assert.equal(hits.length, partial + 9);
  assert.ok(hits.slice(partial).every(h => h.model === glm));
  setTime('11:01', 21);
  const all = hits.length;
  await call(randomUUID(), kimi, { extra: { deny: true } });                        // 高峰里的新会话：GLM 在 9 把 key 上都回额度错误 → 同模型 key 池试完，再按兜底链走 Kimi
  assert.deepEqual(hits.slice(all).map(h => h.model), [...Array(9).fill(glm), kimi]);
  assert.equal(new Set(hits.slice(all, all + 9).map(h => h.auth)).size, 9);
  assert.ok(!hits.slice(all).some(h => h.model === flash), "Flash 一次都不发（2026-12-17b 起没有特殊回退）");
  const quotaState = await state();
  assert.equal(quotaState.usage.upstreams[0].quotaErrors, 17);
  assert.deepEqual([quotaState.recent[0].upstream, quotaState.recent[0].model, quotaState.recent[0].via, quotaState.recent[0].requested], ['new-api', glm, kimi, flash], '最近记录：请求的是 Flash、按分流规则该用 GLM、实际是 Kimi 在 New API 上答的话');
  await stop();
  const goFile = sb.write('other.json', { keys: [{ key: 'alternate-1234', group: 'a' }, { key: 'alternate-2345', group: 'b' }], group_weights: { a: 1, b: 3 } });
  config.model_upstreams.opencode = { base_url: mock.url + '/go', models: [flash], key_pool_file: goFile };
  sb.write('relay-proxy.config.json', config);
  await start();
  const prev = hits.length;
  for (let i = 0; i < 12; i++) await call(null, flash);
  assert.equal(hits.slice(prev).filter(h => h.auth === 'Bearer alternate-1234').length, 3);
  assert.equal(hits.slice(prev).filter(h => h.auth === 'Bearer alternate-2345').length, 9);
  const after = await state(); assert.deepEqual(after.groups.map(g => g.share), [1, 0.25, 0.75]);
  const tracked = randomUUID();
  for (const [when, sample] of [['19:00', 50000], ['19:01', 1000], ['19:02', 51000], ['19:03', 12000], ['19:04', 13000], ['19:05', 45000], ['19:13', 18000], ['19:14', 19000]]) {
    setTime(when, 21); await call(tracked, flash, { messages: old, extra: { sample, big: 'x'.repeat(sample) } });
    if (when === '19:02') assert.equal((await state()).sessions[0].drops, 0);
    if (when === '19:04') assert.equal((await state()).sessions[0].averageMs, null);
  }
  const data = await state(), row0 = data.sessions[0];
  assert.equal(row0.drops, 2); assert.equal(row0.averageMs, 600000); assert.equal(row0.peak, 51000);
  assert.equal(row0.input, 19000); assert.equal(data.usage.upstreams[0].quota, null);
  assert.equal(data.recent[0].session, row0.id); assert.equal(data.recent[0].cliId, tracked.toLowerCase()); assert.equal(row0.cliId, tracked.toLowerCase());
  const view = await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=sessions')).json();
  assert.ok(view.pane.includes('10.0 分钟') && view.pane.includes(row0.id));
  assert.ok(view.head.includes('剩余额度') && view.head.includes('无官方数据') && !/undefined|null/.test(view.head + view.pane));
  assert.ok(view.pane.includes('疑似压缩次数') && view.pane.includes('平均压缩间隔'));

  // ---- 会话上限 = session_max（默认 100）、过期 = session_ttl_minutes（默认 3 天）：和"最近调用"的 recent_page_count 无关（计划 R12）----
  setTime('09:05', 22);
  const oldest = randomUUID(); await call(oldest, glm);
  const oldestId = (await state()).sessions[0].id;
  const ids = async () => (await state()).sessions.map(s => s.id);
  const sessionsPage = async () => (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=sessions')).json()).pane;
  const setCfg = async patch => {                        // 改配置文件、等热加载生效（上限 / 过期 / 最近条数都按新值报出来了才算）
    sb.write('relay-proxy.config.json', { ...config, ...patch });
    const want = { max: patch.session_max ?? 50, ttl: patch.session_ttl_minutes ?? 4320, recent: patch.recent_page_count ?? 40 };
    for (let i = 0; i < 75; i++) { const x = await health(relay); if (x.sessions.max === want.max && x.sessions.ttlMinutes === want.ttl && x.recent.max === want.recent) return x; await delay(80); }
    throw Error('hot reload timeout ' + JSON.stringify(patch));
  };
  assert.deepEqual([await ids().then(a => a.length), (await health(relay)).sessions.max, (await health(relay)).sessions.ttlMinutes], [2, 50, 4320], '默认：上限 50、3 天过期（16h 里上限跟着 recent_page_count = 20）');
  await setCfg({ session_max: 30 });
  for (let i = 0; i < 40; i++) await call(randomUUID(), glm);                       // 攒到超过 30 个
  let kept = await ids();
  assert.deepEqual([kept.length, kept.includes(oldestId)], [30, false], '满 30 个：最久没活动的（oldest）先被淘汰');
  assert.ok((await sessionsPage()).includes('共 30 个（上限 30'));
  const keptForce = randomUUID(), f12 = sha12(keptForce);                           // 强制了模型的会话不被上限淘汰
  await call(keptForce, glm);
  const fr = await fetch(relay + '/__relay_proxy_recent?force=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: f12, model: glm }) });
  assert.equal(fr.status, 200, await fr.text());
  for (let i = 0; i < 40; i++) await call(randomUUID(), glm);
  kept = await ids();
  assert.deepEqual([kept.length, kept.includes(f12), (await state()).sessions.find(s => s.id === f12).force.model], [30, true, glm], '上限 30 不变；强制了模型的那个还在');
  await setCfg({ session_max: 5 });                                                  // 调小到 5：多出来的马上淘汰，强制了模型的留着
  kept = await ids();
  assert.deepEqual([kept.length, kept.includes(f12)], [5, true]);
  assert.ok((await sessionsPage()).includes('共 5 个（上限 5'));
  await setCfg({ session_max: 5, recent_page_count: 3 });                            // "最近调用"只留 3 条：会话还是 5 个（两件事分开了）
  const split = await state();
  assert.deepEqual([split.sessions.length, split.recent.length <= 3], [5, true], 'recent_page_count 不再影响会话上限');
  setTime('09:07', 22);
  const freshA = randomUUID(), freshB = randomUUID(); await call(freshA, glm); await call(freshB, glm);
  await setCfg({ session_ttl_minutes: 1 });                                          // 过期时间调成 1 分钟：热加载时立刻扫一遍，09:05 及之前的都过期
  assert.deepEqual(await ids(), [sha12(freshB), sha12(freshA), f12], '过期的淘汰了（新的在前），强制了模型的不过期');
  assert.ok((await sessionsPage()).includes('共 3 个（上限 50'), '上限恢复成默认 50 以后标题跟着变');
  await call(oldest, flash, { messages: old });                                      // 被淘汰的会话再来：绑定没了，带历史的请求不算新会话（工具循环中也不会被切走）→ 走 Flash
  await call(oldest, flash, { messages: done });                                     // 到了安全点也不切：没有绑定的会话只在"新会话"时才分到 GLM
  await testCountBindings(assert.deepEqual);
  // ================= 19b C-03 / C-06 / C-07：每模型过期、撤权续接、会话绑定隔离 =================
  console.log('=== 19b C-03/C-06/C-07 会话与过期 ===');
  {
    const fx = await createGoFreeFixture('sessions-19b');
    const writeNow = ms => fs.writeFileSync(path.join(fx.sb.dir, 'now'), String(ms));
    const baseT = Date.parse('2026-12-19T12:00:00+08:00');
    const withExp = (id, iso) => ({ ...publicFree(id), expires_at: iso });
    try {
      fx.setClock('12:00:00', 19);
      fx.catalog = [withExp(GF_A, new Date(baseT + 5 * 60000).toISOString()), withExp(GF_B, new Date(baseT + 7 * 60000).toISOString())];
      await fx.boot({ waitEligible: 2 });
      writeNow(baseT + 6 * 60000);
      const h6 = await fx.health();
      assert.deepEqual([h6.routing.goFree.eligibleCount, h6.routing.goFree.leader], [1, GF_B], '19b-C-06 12:05 A 到期后 12:06 leader=B、eligibleCount=1');
      fx.resetHits(); const rb6 = await fx.ask(GF_B);
      assert.deepEqual([rb6.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-06a 12:06 点名 B 仍可直调');
      fx.resetHits(); const ra6 = await fx.ask(GF_A);
      assert.deepEqual([ra6.status >= 400, fx.hits.length], [true, 0], '19b-C-06b 12:06 点名已过期 A 本地拒绝、0 发送');
      fx.resetHits(); const rv6 = await fx.ask(GF_V);
      assert.deepEqual([rv6.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-06c 12:06 直调 V 只选 B');
      // 嵌套绑定到 B 后，工具循环续接仍走 B
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 429, body: { error: { message: '[1308] quota exhausted' } } } : undefined);
      const s6 = randomUUID();
      fx.resetHits(); const rbnd = await fx.ask(GF_GLM, { session: s6 });
      assert.deepEqual([rbnd.status, fx.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_B]], '19b-C-06d 嵌套 GLM 耗尽后绑定 B');
      fx.behavior = null; fx.resetHits();
      const rcont = await fx.ask(GF_GLM, { session: s6, messages: LOOP_OPEN });
      assert.deepEqual([rcont.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-06e 工具循环中续接仍获准的 B（12:06 未过期）');
      // 12:07 B 也到期：全部过期后 0 命中
      writeNow(baseT + 7 * 60000);
      const h7 = await fx.health();
      assert.deepEqual([h7.routing.goFree.eligibleCount, h7.routing.goFree.leader], [0, null], '19b-C-06f 12:07 B 到期后 eligibleCount=0、无 leader');
      fx.resetHits(); const rv7 = await fx.ask(GF_V), rp7 = await fx.ask(GF_B), rc7 = await fx.ask(GF_GLM, { session: s6, messages: LOOP_OPEN });
      assert.deepEqual([rv7.status >= 400, rp7.status >= 400, rc7.status >= 400, fx.hits.length], [true, true, true, 0], '19b-C-06g 全部过期后直调 / 点名 / 会话续接均本地拒绝、0 命中');

      // C-03：嵌套会话绑定遇到目录 403 撤权：续接本地 503 go-free-catalog，0 命中
      fx.catalog = [publicFree(GF_B)];
      fx.behavior = hit => (hit.model === GF_GLM ? { status: 429, body: { error: { message: '[1308] quota exhausted' } } } : undefined);
      await fx.boot({ waitEligible: 1 });
      const s3 = randomUUID();
      fx.resetHits(); const bind3 = await fx.ask(GF_GLM, { session: s3 });
      assert.deepEqual([bind3.status, fx.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_B]], '19b-C-03 前置：会话嵌套绑定 B');
      fx.catalogStatus = 403; await fx.refresh();
      fx.behavior = null; fx.resetHits();
      const rev3 = await fx.ask(GF_GLM, { session: s3, messages: LOOP_OPEN });
      assert.deepEqual([rev3.status, rev3.headers.get('x-relay-proxy-reject'), fx.hits.length], [503, 'go-free-catalog', 0], '19b-C-03a 目录 403 撤权后会话续接 503 go-free-catalog、0 发送（旧绑定不复活）');

      // C-07：同会话三个 requested（GLM / Kimi / go-free 直调）状态隔离
      fx.catalogStatus = 200; fx.catalog = [publicFree(GF_A), publicFree(GF_B)];
      await fx.boot({ waitEligible: 2 });
      fx.behavior = hit => {
        if (hit.model === GF_GLM) return { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
        if (hit.model === GF_A) return { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } };
        return undefined;
      };
      const s7 = randomUUID();
      fx.resetHits(); const r7g = await fx.ask(GF_GLM, { session: s7 });
      assert.deepEqual([r7g.status, fx.seq()], [200, ['main/' + GF_GLM, 'go/' + GF_A, 'go/' + GF_B]], '19b-C-07 前置：GLM requested 绑定到免费 B');
      fx.behavior = null; fx.resetHits(); const r7k = await fx.ask(GF_KIMI, { session: s7 });
      assert.deepEqual([r7k.status, fx.seq()], [200, ['main/' + GF_KIMI]], '19b-C-07a 同一会话 Kimi requested 独立绑到主站 Kimi');
      writeNow(baseT + 7 * 60000 + 30000);                          // 越过 A 的 10 秒模型冷却，直调 V 应选回当前 leader A
      fx.resetHits(); const r7v = await fx.ask(GF_V, { session: s7 });
      assert.deepEqual([r7v.status, fx.seq()], [200, ['go/' + GF_A]], '19b-C-07b 同一会话 go-free 直调不受 GLM/Kimi 绑定影响');
      fx.resetHits(); const r7k2 = await fx.ask(GF_KIMI, { session: s7, messages: LOOP_OPEN });
      assert.deepEqual([r7k2.status, fx.seq()], [200, ['main/' + GF_KIMI]], '19b-C-07c Kimi 工具循环续接自己的主站绑定');
      fx.resetHits(); const r7g2 = await fx.ask(GF_GLM, { session: s7, messages: LOOP_OPEN });
      assert.deepEqual([r7g2.status, fx.seq()], [200, ['go/' + GF_B]], '19b-C-07d GLM 工具循环续接自己的免费绑定 B（三个 requested 状态互相隔离）');
    } finally { await fx.close(); }
  }
  // ---- 2026-12-22e：调用 tab 和会话 tab 的模型名右边显示思考级别（纯展示：客户端 effort 与网关强制 effort） ----
  {
    const eSid = randomUUID(), e12 = sha12(eSid);
    const rawMsg = async extra => {
      const r = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.347 (external, sdk-cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': eSid }, body: JSON.stringify({ model: glm, messages: fresh, max_tokens: 16, ...extra }) });
      assert.equal(r.status, 200, 'rawMsg HTTP ' + r.status); await r.text(); await delay(30);
    };
    const trRow = (pane, cls, sidText) => (pane.match(cls) || []).find(h => h.includes(sidText)) || '';
    await rawMsg({ output_config: { effort: 'max' } });
    const j1 = await state(), rec1 = j1.recent.find(r => r.session === e12), ses1 = j1.sessions.find(s => s.id === e12);
    const rPane = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=recent')).json()).pane, sPane = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=sessions')).json()).pane;
    const myR = trRow(rPane, /<tr class="r"[\s\S]*?<\/tr>/g, e12), myS = trRow(sPane, /<tr class="sr[ "][\s\S]*?<\/tr>/g, 'data-sid="' + e12 + '"');
    assert.equal(rec1.cliId, eSid.toLowerCase()); assert.equal(ses1.cliId, eSid.toLowerCase());
    assert.ok(myR.includes(`data-copy="${eSid.toLowerCase()}"`) && myR.includes(`>${eSid.toLowerCase().slice(0, 8)}</code>`), '调用 tab 展示前 8 位 UUID 并带 data-copy：' + myR.slice(0, 400));
    assert.ok(myS.includes(`data-copy="${eSid.toLowerCase()}"`) && myS.includes(`>${eSid.toLowerCase().slice(0, 8)}</code>`), '会话 tab 展示前 8 位 UUID 并带 data-copy：' + myS.slice(0, 400));
    assert.equal(rec1.effort, 'max'); assert.ok(!('effortForced' in rec1)); assert.equal(ses1.effort, 'max');
    assert.ok(myR.includes('<span class="ef" title="本次请求的思考级别（output_config.effort）">max</span>') && myR.indexOf('class="mn"') < myR.indexOf('class="ef"'), '调用 tab 模型名右边有客户端思考 max 标签（非高亮）：' + myR.slice(0, 400));
    assert.ok(myS.includes('<span class="ef" title="最近一次请求的思考级别（客户端 output_config.effort）">max</span>'), '会话 tab 模型名右边有思考 max 标签：' + myS.slice(0, 400));
    // 设会话强制思考 low（模型不动）：还没发新请求，会话 tab 模型右边立刻变成高亮的强制 low
    const j0 = await state(), curAs = j0.sessions.find(s => s.id === e12).model;
    const fp = await fetch(relay + '/__relay_proxy_recent?force=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: e12, model: curAs, effort: 'low' }) });
    assert.equal(fp.status, 200);
    const sPane2 = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=sessions')).json()).pane, myS2 = trRow(sPane2, /<tr class="sr[ "][\s\S]*?<\/tr>/g, 'data-sid="' + e12 + '"');
    assert.ok(myS2.includes('<span class="ef on" title="会话强制思考级别">low</span>'), '强制后会话 tab 立即显示高亮 low：' + myS2.slice(0, 400));
    // 客户端发 max + disabled，被网关强制改成 low + adaptive 发上游；调用 tab 记 low 且高亮
    await rawMsg({ output_config: { effort: 'max' }, thinking: { type: 'disabled' } });
    assert.equal(hits.at(-1).body.output_config.effort, 'low'); assert.equal(hits.at(-1).body.thinking.type, 'adaptive');
    const j2 = await state(), rPane2 = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=recent')).json()).pane, myR2 = trRow(rPane2, /<tr class="r"[\s\S]*?<\/tr>/g, e12);
    assert.ok(j2.recent[0].effort === 'low' && j2.recent[0].effortForced === true && myR2.includes('<span class="ef on" title="会话强制思考级别">low</span>'), '调用 tab 强制后显示高亮 low：' + myR2.slice(0, 400));
    // 无 output_config 的请求：不显示标签、JSON 不带 effort 键
    const eNo = randomUUID();
    const rNo = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.347 (external, sdk-cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': eNo }, body: JSON.stringify({ model: glm, messages: fresh, max_tokens: 16 }) });
    assert.equal(rNo.status, 200); await rNo.text(); await delay(30);
    const j3 = await state();
    assert.ok(!('effort' in j3.recent[0]) && !('effort' in j3.sessions.find(s => s.id === sha12(eNo))), '请求里没有 effort 时不生成空标签 / 空字段');
    // 2026-12-25c：未强制客户端发 xhigh（cloudcli ultracode）：原样透传、recent 与 sessions 均记录并渲染非高亮 xhigh 标签
    const eXh = randomUUID(), eXh12 = sha12(eXh);
    const rXh = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.347 (external, sdk-cli)', 'content-type': 'application/json', authorization: 'Bearer client', 'x-claude-code-session-id': eXh }, body: JSON.stringify({ model: glm, messages: fresh, max_tokens: 16, output_config: { effort: 'xhigh' } }) });
    assert.equal(rXh.status, 200); await rXh.text(); await delay(30);
    assert.equal(hits.at(-1).body.output_config.effort, 'xhigh');
    const jXh = await state(), recXh = jXh.recent.find(r => r.session === eXh12), sesXh = jXh.sessions.find(s => s.id === eXh12);
    const rPaneXh = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=recent')).json()).pane, sPaneXh = (await (await fetch(relay + '/__relay_proxy_recent?ajax=1&tab=sessions')).json()).pane;
    const myRXh = trRow(rPaneXh, /<tr class="r"[\s\S]*?<\/tr>/g, eXh12), mySXh = trRow(sPaneXh, /<tr class="sr[ "][\s\S]*?<\/tr>/g, 'data-sid="' + eXh12 + '"');
    assert.equal(recXh.effort, 'xhigh'); assert.ok(!('effortForced' in recXh)); assert.equal(sesXh.effort, 'xhigh');
    assert.ok(myRXh.includes('<span class="ef" title="本次请求的思考级别（output_config.effort）">xhigh</span>'), '调用 tab 渲染 xhigh 标签：' + myRXh.slice(0, 400));
    assert.ok(mySXh.includes('<span class="ef" title="最近一次请求的思考级别（客户端 output_config.effort）">xhigh</span>'), '会话 tab 渲染 xhigh 标签：' + mySXh.slice(0, 400));
    await fetch(relay + '/__relay_proxy_recent?force=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: e12, model: '' }) });
  }
  console.log('PASS', hits.length, 'requests: weekdays, boundaries, resume, 179/180s + 599/600s idle + live reload, active stream, restart, quota in peak: GLM → Kimi by the ordinary chain (no Flash retreat, 2026-12-17b; Kimi takeover recorded on the same session) + return to GLM at the next safe point, 1:3 pool weights, body, count_tokens, 429 isolation; new session = no assistant turn (real [user, system] first request, single user, whitespace JSON, escaped role text, subagent follows parent); cross-model only at a safe point (idle alone never switches; deferred switch visible in the session list); session cap = session_max (default 10000) + session_ttl_minutes, forced sessions never evicted, decoupled from recent_page_count');
} catch (e) { failed = true; throw e; }                                    // 没过时留着目录看日志
finally { await stop(); await mock.close(); if (failed) console.error('sandbox: ' + sb.dir); else sb.rm(); }
