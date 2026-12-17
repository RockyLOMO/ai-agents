// 组内选 key 的 sticky 策略（2026-12-16e）：本地假上游 + 代理副本，不连接真实服务。隔离双池、全部使用假凭据。
// 查的是：默认还是 random（组内两个 key 都会用到）；key_pick = "sticky" 后一个组盯住一个 key 用满 key_hold_seconds 才换下一个（到头绕回）、没用满不换；
// 组间照旧按组权重；盯住的 key 被限流（403）→ 同一个请求换别的 key，之后的请求也马上跟着换（不等满），它恢复后下一轮才轮回到它；
// 带 weight 的都不可用时才用备用的（不写 weight 的），恢复后换回去；别的上游的池子同样生效；热加载 random ↔ sticky；key_pick / key_hold_seconds 写错时整份配置不生效；健康检查里的 pick / holdSeconds / sticky。
// 用法：在 scripts 下执行 node test_sticky.mjs（临时目录默认建在 %TEMP%\ai\<当天>\relay-sticky 下，可用环境变量 RELAY_TEST_DIR 改；约 25 秒）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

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
const baseCfg = { upstream: base, port, host: '127.0.0.1', max_concurrent: 0, night_opencode_enabled: false, retry_waits_ms: [20], fallback_cooldown_ms: COOL, key_pool_file: keysFile,   // 夜间规则关着（2026-12-16h 起默认开着）
  model_upstreams: { opencode: { base_url: base + '/go', models: [flash], key_pool_file: goKeys } }, log_file: path.join(dir, 'proxy.log') };
const cfgFile = path.join(dir, 'relay-proxy.config.json');
fs.copyFileSync('D:/projs/ai-agents/relay-dashboard/relay-retry-proxy.mjs', path.join(dir, 'relay-retry-proxy.mjs'));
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
const reload = async cfg => { write(cfgFile, cfg); assert.ok(await until(async () => (await health()).keyPool.pick === (cfg.key_pick ?? 'random') && (await health()).keyPool.holdSeconds === (cfg.key_hold_seconds ?? 300)), 'hot reload timeout'); await delay(150); };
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
  // ---- 1. 默认（不写 key_pick）还是 random：组内两个 key 都会用到 ----
  await start(baseCfg);
  const h0 = (await health()).keyPool;
  eq([h0.pick, h0.holdSeconds, h0.sticky], ['random', 300, {}], '1a 默认 random、保持时长默认 300 秒、没有盯住的 key');
  eq(uniq(await keysOf(40)), [K(1), K(2), K(3), K(4)], '1b 默认时组内随机：40 条请求里 4 个 key 都用到了');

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

  // ---- 6. 热加载：sticky → random → sticky；写错的值整份不生效 ----
  await reload({ ...baseCfg });
  eq(uniq(await keysOf(40)), [K(1), K(2), K(3), K(4)], '6a 热加载回 random：组内又随机了（4 个 key 都用到）');
  write(cfgFile, { ...baseCfg, key_pick: 'foo' });
  await delay(400); await delay(1500);
  eq([(await health()).keyPool.pick, logText().includes('配置热加载失败，沿用旧配置：invalid key_pick')], ['random', true], '6b key_pick 写错：热加载失败、沿用旧配置，日志写明原因');
  write(cfgFile, { ...baseCfg, key_pick: 'sticky', key_hold_seconds: 0 });
  await delay(400); await delay(1500);
  eq([(await health()).keyPool.pick, logText().includes('配置热加载失败，沿用旧配置：invalid key_hold_seconds')], ['random', true], '6c key_hold_seconds 写错：同上');
  await reload({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: 60 });
  const st6 = (await health()).keyPool;                    // 盯住谁的状态不随策略切换丢：random 那段时间没动它，改回 sticky 时上次盯着的还没用满（按新的 60 秒算）→ 接着盯 #1 / #4
  eq([st6.pick, st6.holdSeconds, [st6.sticky.a.key, st6.sticky.b.key], uniq(await keysOf(6))], ['sticky', 60, [K(1), K(4)], [K(1), K(4)]], '6d 改对了：又是 sticky（60 秒），接着盯切到 random 之前的 #1 / #4（那段状态不随策略切换丢）');
  await stop(); await start({ ...baseCfg, key_pick: 'sticky', key_hold_seconds: 300 });
  eq([(await health()).keyPool.pick, (await health()).keyPool.holdSeconds, uniq(await keysOf(6))], ['sticky', 300, [K(1), K(3)]], '6e 启动时就配 sticky 300 秒（线上要发的样子）：同样生效，重启后从头盯 #1 / #3');
  console.log(`PASS ${n} checks（sticky key 策略）`);
} catch (e) {
  console.error('FAIL ' + (e && e.message ? e.message.split('\n').slice(0, 14).join('\n') : e));
  process.exitCode = 1;
} finally { await stop(); mock.close(); mock.closeAllConnections(); }
if (!process.exitCode) fs.rmSync(dir, { recursive: true, force: true });   // 全过才清；没过时留着目录看日志
