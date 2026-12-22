// 组内选 key 的策略（2026-12-16e；2026-12-17 起默认是 session-sticky、random 停用）：本地假上游 + 代理副本，不连接真实服务。隔离双池、全部使用假凭据。
// 查的是：默认是 session-sticky —— 不带会话的请求在组内按顺序轮询（组内两个 key 都会用到），带会话的请求一直用它第一次用到的那把 key（第 7 节）；旧写法 random 迁移成 session-sticky 并提示；
// key_pick = "sticky" 后一个组盯住一个 key 用满 key_hold_seconds 才换下一个（到头绕回）、没用满不换；
// 组间照旧按组权重；盯住的 key 被限流（403）→ 同一个请求换别的 key，之后的请求也马上跟着换（不等满），它恢复后下一轮才轮回到它；
// 带 weight 的都不可用时才用备用的（不写 weight 的），恢复后换回去；别的上游的池子同样生效；热加载 random ↔ sticky；key_pick / key_hold_seconds 写错时整份配置不生效；健康检查里的 pick / holdSeconds / sticky。
// 用法：在 scripts 下执行 node test_sticky.mjs（临时目录默认建在 %TEMP%\ai\<当天>\relay-sticky 下，可用环境变量 RELAY_TEST_DIR 改；约 28 秒）。
// 第 8 节（2026-12-22a）：最小时长（sticky）下带会话的请求不被会话绑定钉住，到点照换；OpenCode 的池子同样；热加载回 session-sticky 后会话接着用它最后成功的那把。
// RELAY_TEST_FROM=<历史快照目录> = 在那一版上跑（第 8 节在 2026-12-19f 及更早的版本上 FAIL，用来证明这条回归查得出那个回归）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { BUILD_DIR, copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法
import { adminConfig, withAdminAuth } from './lib/relay-test-kit.mjs';   // 共用夹具：管理端点的口令（2026-12-17 起一律要，本机也不例外）
withAdminAuth();                                          // 这一套里原来零散的 fetch(...)：管理路径自动带上口令
const FROM = process.env.RELAY_TEST_FROM ? path.resolve(process.env.RELAY_TEST_FROM) : BUILD_DIR;   // RELAY_TEST_FROM 指向历史快照（如 builds\relay-retry-proxy.2026-12-19f）= 在那一版上跑（新回归先在上一版上跑出 FAIL）

const scratch = path.join(process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; })(), 'relay-sticky'));
fs.mkdirSync(scratch, { recursive: true });
const dir = fs.mkdtempSync(path.join(scratch, 'run-'));
const hits = [], limited = new Set();                    // hits = 假上游收到的每一次尝试；limited = 这一刻被"限流"的 key（回 403 请求数限制）
const mock = http.createServer(async (req, res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  for await (const c of req) { /* 读完请求体 */ }
  const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
  hits.push({ key, go: req.url.startsWith('/go/') });
  if (limited.has(key)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('请求数限制'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
}).listen(0, '127.0.0.1');
await once(mock, 'listening');
const free = http.createServer().listen(0, '127.0.0.1');
await once(free, 'listening');
const base = 'http://127.0.0.1:' + mock.address().port, port = free.address().port, relay = 'http://127.0.0.1:' + port;
free.close();
const write = (file, data) => { const target = path.isAbsolute(file) ? file : path.join(dir, file); fs.writeFileSync(target + '.tmp', typeof data === 'string' ? data : JSON.stringify(data)); fs.renameSync(target + '.tmp', target); return target; };   // 先写 .tmp 再改名：代理不会读到写了一半的配置
const keysFile = write('keys.json', { group_weights: { a: 1, b: 1 }, keys: [{ key: 'main-0001', group: 'a' }, { key: 'main-0002', group: 'a' }, { key: 'main-0003', group: 'b' }, { key: 'main-0004', group: 'b' }], allow: ['client'] });
const goKeys = write('go-keys.json', { keys: [{ key: 'go-0001', group: 'a' }, { key: 'go-0002', group: 'a' }] });
const flash = 'deepseek-v4.1-flash', HOLD = 2, COOL = 1500;
const baseCfg = { upstream: base, port, host: '127.0.0.1', max_concurrent: 0, night_opencode_enabled: false, retry_waits_ms: [20], fallback_cooldown_ms: COOL, key_pool_file: keysFile, ...adminConfig(),   // 夜间规则关着（2026-12-16h 起默认开着）
  model_upstreams: { opencode: { base_url: base + '/go', models: [flash], key_pool_file: goKeys } }, log_file: path.join(dir, 'proxy.log') };
const cfgFile = path.join(dir, 'relay-proxy.config.json');
copyBuild(dir, { from: FROM });
let child, n = 0;
const eq = (a, b, what) => { n++; assert.deepEqual(a, b, what); };
const health = async () => (await fetch(relay + '/__relay_proxy_health', { headers: { connection: 'close' } })).json();
const logText = () => { try { return fs.readFileSync(baseCfg.log_file, 'utf8'); } catch { return ''; } };
async function start(cfg) {
  write(cfgFile, cfg);
  child = spawn(process.execPath, [path.join(dir, 'relay-retry-proxy.mjs')], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; i < 150; i++) { try { if ((await health()).ok) return; } catch { /* 还没起来 */ } await delay(40); }
  throw Error('proxy startup failed');
}
async function stop() { if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; } }
async function until(fn, ms = 6000) { const end = Date.now() + ms; for (;;) { try { if (await fn()) return true; } catch { /* 重试 */ } if (Date.now() > end) return false; await delay(60); } }
const reload = async cfg => { write(cfgFile, cfg); assert.ok(await until(async () => (await health()).keyPool.pick === (cfg.key_pick === 'random' ? 'session-sticky' : cfg.key_pick ?? 'session-sticky') && (await health()).keyPool.holdSeconds === (cfg.key_hold_seconds ?? 300)), 'hot reload timeout'); await delay(150); };
// 发一条请求，返回用的哪个 key（响应头 x-relay-proxy-key："#1(*0001)" 这种）
async function send(model = 'glm-5.4') {
  const res = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'x-api-key': 'client' }, body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }) });
  await res.text();
  return res.headers.get('x-relay-proxy-key');
}
const keysOf = async (count, model) => { const out = []; for (let i = 0; i < count; i++) out.push(await send(model)); return out; };
const uniq = a => [...new Set(a)].sort();
const K = n => `#${n}(*000${n})`, K5 = '#5(*0009)';   // 响应头 x-relay-proxy-key 的样子：序号 + key 的末 4 位
try {
  // ---- 1. 默认（不写 key_pick）是 session-sticky：不带会话的请求在组内按顺序轮询，组内两个 key 都会用到 ----
  await start(baseCfg);
  const h0 = (await health()).keyPool;
  eq([h0.pick, h0.holdSeconds, h0.sticky], ['session-sticky', 300, {}], '1a 默认 session-sticky（2026-12-17 起）、保持时长默认 300 秒、没有盯住的 key');
  eq(uniq(await keysOf(40)), [K(1), K(2), K(3), K(4)], '1b 默认时组内轮询：40 条请求里 4 个 key 都用到了');
  await stop(); await start({ ...baseCfg, key_pick: 'random' });   // 旧写法：迁移成 session-sticky，日志里提示一次
  await until(() => logText().includes('key_pick = random 已停用'), 1500);
  const hr = (await health()).keyPool;
  eq([hr.pick, logText().includes('key_pick = random 已停用')], ['session-sticky', true], '1c 旧写法 key_pick = random：按 session-sticky 处理，启动时提示一次');

  // ---- 2. sticky：一个组盯住一个 key 用满 2 秒才换 ----
  await reload({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: HOLD });
  hits.length = 0;
  const t0 = Date.now(), first = await keysOf(8);
  eq([uniq(first), first.slice(0, 4)], [[K(1), K(3)], [K(1), K(3), K(1), K(3)]], '2a 前 8 条：a 组一直在 #1、b 组一直在 #3（组间照旧按权重轮询，1:1 交替）');
  eq(hits.length, 8, '2a2 每条请求只打了一次上游');
  const h1 = (await health()).keyPool;
  eq([h1.pick, h1.holdSeconds, Object.keys(h1.sticky).sort(), h1.sticky.a.key, h1.sticky.b.key, h1.sticky.a.leftS >= 1 && h1.sticky.a.leftS <= HOLD, Date.now() - Date.parse(h1.sticky.a.since) < 1500], ['sticky', HOLD, ['a', 'b'], K(1), K(3), true, true], '2b 健康检查：pick = sticky、2 秒、a 盯着 #1、b 盯着 #3，离换还有 1~2 秒，开始时间就是刚才');
  eq(uniq(await keysOf(4)), [K(1), K(3)], '2c 还没用满：再来 4 条还是 #1 / #3');
  await delay(Math.max(0, t0 + HOLD * 1000 + 150 - Date.now()));
  const second = await keysOf(4);
  eq([uniq(second), second.slice(0, 2)], [[K(2), K(4)], [K(2), K(4)]], '2d 用满 2 秒后：a 组换到 #2、b 组换到 #4（候选里排在后面的那个），换的时候重新计时');
  eq(uniq(await keysOf(4)), [K(2), K(4)], '2e 新的两个也没用满：不换');
  await delay(Math.max(0, t0 + 2 * HOLD * 1000 + 350 - Date.now()));
  const third = await keysOf(4);
  eq([uniq(third), third[0]], [[K(1), K(3)], K(1)], '2f 再用满一轮：到头绕回 #1 / #3');
  okLog('组 a：key #1(…0001) 用满', '2g 换 key 时日志里写明是哪个组、用满了几秒、换到了谁');
  function okLog(needle, what) { n++; assert.ok(logText().includes(needle), what + '（日志里没有「' + needle + '」）'); }

  // ---- 3. 盯住的 key 被限流：同一个请求换别的 key 重发，之后的请求马上跟着换（不等满） ----
  const held = (await health()).keyPool.sticky, bIdx = Number(/^#(\d)/.exec(held.b.key)[1]), bNum = bIdx === 3 ? 4 : 3, aIdx = Number(/^#(\d)/.exec(held.a.key)[1]), aNum = aIdx === 1 ? 2 : 1;   // bIdx / aIdx = 此刻盯着的，bNum / aNum = 同组另一个
  const heldB = async () => (await health()).keyPool.sticky.b.key;
  limited.add(`main-000${bIdx}`);                         // b 组此刻盯着的那个被限流
  hits.length = 0;
  const lim = [];                                         // 一直发到 b 组又轮到一次：它那条请求打 #bIdx 被回 403 → 同一个请求换别的 key 重发，客户端看到的还是 200
  for (let i = 0; i < 12 && await heldB() !== K(bNum); i++) lim.push(await send());
  eq([await heldB(), lim.every(Boolean), lim.includes(K(bIdx)), hits.filter(h => h.key === `main-000${bIdx}`).length], [K(bNum), true, false, 1], `3a #${bIdx} 被限流：打它的那一次是 403，同一个请求换别的 key 重发（每条都 200，没有一条是 #${bIdx} 应答的）；b 组随即改盯 #${bNum}`);
  n++; assert.ok(logText().includes(`组 b：key #${bIdx}(…000${bIdx}) 不可用了，换到 #${bNum}(…000${bNum})`), '3a2 日志里写明：哪个组、哪个 key 不可用了、换到了谁');
  const after = await keysOf(6);
  eq([uniq(after.filter(k => k !== K(aIdx))), after.includes(K(bIdx))], [[K(bNum)], false], `3b 之后的请求：b 组马上都用 #${bNum}（不等 #${bIdx} 用满），#${bIdx} 熔断期间一次没再用`);
  limited.delete(`main-000${bIdx}`);                      // 熔断时间过了、这个 key 也恢复正常了
  const t3b = Date.parse((await health()).keyPool.sticky.b.since);   // b 组改盯 #bNum 的那一刻（熔断也是那一刻开始的）
  await delay(Math.max(0, t3b + Math.max(HOLD * 1000, COOL) + 250 - Date.now()));   // #bNum 的 2 秒用满了，#bIdx 的熔断（1.5 秒）也过了
  eq(uniq(await keysOf(4)), [K(aNum), K(bIdx)], `3c 各自用满一轮：b 组轮回到恢复了的 #${bIdx}；a 组的 #${aIdx} 也到了时间换成 #${aNum}`);

  // ---- 4. 备用的 key：带 weight 的都不可用时才用，恢复后换回去 ----
  limited.clear();
  write(keysFile, { group_weights: { a: 1, b: 1 }, keys: [{ key: 'main-0001', group: 'a', weight: 1 }, { key: 'main-0002', group: 'a', weight: 1 }, { key: 'main-0003', group: 'b', weight: 1 }, { key: 'main-0004', group: 'b', weight: 1 }, { key: 'main-0009', group: 'a' }], allow: ['client'] });   // #5 = 不写 weight 的备用 key
  assert.ok(await until(async () => (await health()).keyPool.keys.length === 5)); await delay(200);   // 池子换了，盯住的 key 从头来
  eq(uniq(await keysOf(6)), [K(1), K(3)], '4a 重载 key 池后 a 组还是先盯 #1（带 weight 的优先，备用的 #5 不参与轮换）');
  limited.add('main-0001'); limited.add('main-0002');
  const heldA = async () => (await health()).keyPool.sticky.a.key;
  let r4 = null;                                         // 一直发到 a 组的一条请求成功：#1、#2 各被 403 一次后由备用的 #5 应答（重发时组会重新按权重选，可能先落到 b 组）
  for (let i = 0; i < 12 && await heldA() !== K5; i++) r4 = await send();
  eq([r4, await heldA()], [K5, K5], '4b a 组带 weight 的 #1、#2 都被限流 → 换到备用的 #5，a 组改盯 #5');
  eq(uniq(await keysOf(4)), [K(3), K5], '4c 接着用 #5');
  limited.clear();
  const t4b = Date.parse((await health()).keyPool.sticky.a.since);
  await delay(Math.max(0, t4b + Math.max(HOLD * 1000, COOL) + 250 - Date.now()));  // #5 的 2 秒用满了，#1、#2 的熔断（1.5 秒）也过了
  eq(uniq(await keysOf(4)), [K(1), K(4)], '4d #1、#2 恢复且 #5 用满 → 换回带 weight 的 #1（b 组的 #3 也到了时间，换成 #4）');

  // ---- 5. 别的上游的池子同样生效 ----
  eq(uniq(await keysOf(3, flash)), [K(1)], '5a OpenCode 那个池子（一个组两个 key）也盯住第一个');

  // ---- 6. 热加载：sticky → 默认（session-sticky）→ sticky；写错的值整份不生效 ----
  await reload({ ...baseCfg });
  eq(uniq(await keysOf(40)), [K(1), K(2), K(3), K(4)], '6a 热加载回默认（session-sticky）：不带会话的请求组内轮询（4 个 key 都用到）');
  write(cfgFile, { ...baseCfg, key_pick: 'foo' });
  await delay(400); await delay(1500);
  eq([(await health()).keyPool.pick, logText().includes('配置热加载失败，沿用旧配置：invalid key_pick')], ['session-sticky', true], '6b key_pick 写错：热加载失败、沿用旧配置，日志写明原因');
  write(cfgFile, { ...baseCfg, key_pick: 'sticky', key_hold_seconds: 0 });
  await delay(400); await delay(1500);
  eq([(await health()).keyPool.pick, logText().includes('配置热加载失败，沿用旧配置：invalid key_hold_seconds')], ['session-sticky', true], '6c key_hold_seconds 写错：同上');
  await reload({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: 60 });
  const st6 = (await health()).keyPool;                    // 盯住谁的状态不随策略切换丢：默认策略那段时间没动它，改回 sticky 时上次盯着的还没用满（按新的 60 秒算）→ 接着盯 #1 / #4
  eq([st6.pick, st6.holdSeconds, [st6.sticky.a.key, st6.sticky.b.key], uniq(await keysOf(6))], ['sticky', 60, [K(1), K(4)], [K(1), K(4)]], '6d 改对了：又是 sticky（60 秒），接着盯切到 random 之前的 #1 / #4（那段状态不随策略切换丢）');
  await stop(); await start({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: 300 });
  eq([(await health()).keyPool.pick, (await health()).keyPool.holdSeconds, uniq(await keysOf(6))], ['sticky', 300, [K(1), K(3)]], '6e 启动时就配 sticky 300 秒：同样生效，重启后从头盯 #1 / #3');

  // ---- 7. session-sticky（默认策略）：带会话的 Claude Code 请求一直用它第一次用到的那把 key；不同会话按组权重分配；那把 key 被限流就换一把并一直用新的（计划 R01 / R02） ----
  await stop(); await start(baseCfg);
  limited.clear();
  const sendS = async (session, model = 'glm-5.4') => {
    const res = await fetch(relay + '/v1/messages?beta=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer client', 'x-api-key': 'client', 'user-agent': 'claude-cli/2.1.347 (external, cli)', 'x-claude-code-session-id': session }, body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }) });
    await res.text();
    return res.headers.get('x-relay-proxy-key');
  };
  const N = 40, sess = Array.from({ length: N }, (_, i) => `0000000${i}`.slice(-8) + '-0000-4000-8000-00000000000' + i % 10), firstKey = [];
  for (const s of sess) firstKey.push(await sendS(s));
  const groups = k => (k === K(1) || k === K(2) || k === K5 ? 'a' : 'b'), share = g => Math.round(firstKey.filter(k => groups(k) === g).length * 100 / N);
  eq([share('a'), share('b')], [50, 50], `7a ${N} 个新会话按组权重 1:1 分配：a 组 ${share('a')}%、b 组 ${share('b')}%（设定 50% ± 10）`);
  eq([uniq(firstKey), firstKey.includes(K5)], [[K(1), K(2), K(3), K(4)], false], '7b 组内带 weight 的四把 key 都分到了会话；不写 weight 的备用 key 不参与分配');
  const seen = new Map();
  for (const s of sess) { const ks = new Set(); for (let i = 0; i < 10; i++) ks.add(await sendS(s)); seen.set(s, ks); }
  eq([...seen.values()].filter(ks => ks.size === 1).length, N, '7c 每个会话再发 10 条（共 400 条）：每个会话 100% 用同一把 key');
  eq([...seen].every(([s, ks]) => ks.has(firstKey[sess.indexOf(s)])), true, '7d 这 10 条用的就是各自第一次那把 key（过了 300 秒的保持时长也不换）');
  const victim = firstKey.find(k => k !== K5), vIdx = Number(/^#(\d)/.exec(victim)[1]), vs = sess[firstKey.indexOf(victim)];
  limited.add(`main-000${vIdx}`);
  const moved = [];
  for (let i = 0; i < 6; i++) moved.push(await sendS(vs));
  limited.delete(`main-000${vIdx}`);
  eq([moved[0] !== victim, new Set(moved).size, moved.includes(victim)], [true, 1, false], `7e 会话绑着的 #${vIdx} 被限流：那条请求换 key 后照样成功，之后 5 条都用换到的那把（${moved[0]}），不再回头`);
  const untouched = sess.filter(s => firstKey[sess.indexOf(s)] !== victim).slice(0, 8), others = [];
  for (const s of untouched) others.push(await sendS(s));   // 没绑在被限流那把 key 上的会话
  eq(others.every((k, i) => k === firstKey[sess.indexOf(untouched[i])]), true, '7f 别的会话（没绑在那把 key 上的）不受影响：还是各自原来那把 key');

  // ---- 8. 最小时长（sticky）+ 会话：会话绑定不把 key 钉死（2026-12-22a；17a 起的回归是 sticky 下带会话的请求也一直用它第一次那把 key，key_hold_seconds 到了也不换） ----
  await stop(); await start({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: HOLD });
  limited.clear();
  const s8 = '11111111-0000-4000-8000-000000000001', t8 = Date.now(), k8 = [];
  for (let i = 0; i < 4; i++) k8.push(await sendS(s8));   // 同一个会话连发 4 条
  eq(k8, [K(1), K(3), K(1), K(3)], '8a sticky 下带会话的请求和第 2 节不带会话的一样：每条请求先按组权重挑组（a / b 交替），用那个组此刻盯着的那把 key（不认会话绑定）');
  await delay(Math.max(0, t8 + HOLD * 1000 + 250 - Date.now()));
  const k8b = [];
  for (let i = 0; i < 4; i++) k8b.push(await sendS(s8));
  eq(k8b, [K(2), K(4), K(2), K(4)], '8b 用满 key_hold_seconds：同一个会话接下来的请求就换到各组的下一把（#2 / #4）');
  const st8 = (await health()).keyPool;
  eq([st8.pick, st8.holdSeconds, st8.sticky.a.key, st8.sticky.b.key], ['sticky', HOLD, K(2), K(4)], '8c 健康检查：pick = sticky，a 组改盯 #2、b 组改盯 #4');
  okLog('组 a：key #1(…0001) 用满', '8d 换 key 时日志里写明是哪个组、用满了几秒、换到了谁');
  const tf0 = Date.now(), f8 = [];
  for (let i = 0; i < 2; i++) f8.push(await sendS(s8, flash));   // OpenCode 那个池子（一个组两个 key）同样不认会话绑定
  await delay(Math.max(0, tf0 + HOLD * 1000 + 250 - Date.now()));
  f8.push(await sendS(s8, flash));
  eq(f8, [K(1), K(1), K(2)], '8e 别的上游的池子同样生效：同一个会话的 Flash 请求先都用 #1，用满 2 秒换成 #2');
  await reload({ ...baseCfg });                                 // 热加载回 session-sticky：会话绑定重新作数
  const k8c = [];
  for (let i = 0; i < 10; i++) k8c.push(await sendS(s8));
  eq([uniq(k8c), k8c[0] === k8b[3]], [[k8b[3]], true], '8f 热加载回会话粘住：这个会话接着用它最后一次成功的那把（#4），之后 10 条都是它');
  console.log(`PASS ${n} checks（sticky / session-sticky key 策略）`);
} catch (e) {
  console.error('FAIL ' + (e && e.message ? e.message.split('\n').slice(0, 14).join('\n') : e));
  process.exitCode = 1;
} finally { await stop(); mock.close(); mock.closeAllConnections(); }
if (!process.exitCode) fs.rmSync(dir, { recursive: true, force: true });   // 全过才清；没过时留着目录看日志
