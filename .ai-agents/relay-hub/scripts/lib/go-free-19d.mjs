// 19d 回归。仅使用独立代理副本、假时钟、本地假上游。断言中只输出匿名序号和路径，不输出历史、凭据或会话快照。
import { isDeepStrictEqual as same } from 'node:util';
import { sid, waitUntil, LOOP_OPEN, LOOP_DONE } from './relay-test-kit.mjs';
import { ENTRY } from './relay-build.mjs';
import { createGoFreeFixture, publicFree, GF_A as A, GF_B as B, GF_GLM as G, GF_V as V, GF_KIMI as K } from './go-free-19b-kit.mjs';

const key = (n, account = 'ws1') => ({ key: 'go-key-000' + n, account, group: 'a' });
const auth = n => 'Bearer ' + key(n).key;
const quota = { status: 429, body: { error: { message: '[1308] quota exhausted' } } };
const model429 = { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } };
const blocked = (status, scope = 'workspace') => ({
  status, headers: { 'x-error-scope': scope, 'retry-after': '90' },
  body: { error: { message: status === 403 ? 'workspace access denied' : 'workspace quota exhausted' } },
});
const countPath = '/inference/go/anthropic/v1/messages/count_tokens?beta=true';

// 只在代理副本的管理响应上附加内部状态，避免为了测试增加生产接口。探针定时器保留真实计时语义。
function instrument(source, rel) {
  if (rel === 'core/go-free-pool.mjs') return source.replace(/(async _probeOne\([^\n]+\) \{)/, `$1
    const timers = this.testTimers ??= new Set();
    const setTimeout = (...args) => { const t = globalThis.setTimeout(...args); timers.add(t); return t; };
    const clearTimeout = t => { timers.delete(t); globalThis.clearTimeout(t); };`);
  if (rel === ENTRY) return source.replace('    goFree };', `test19d: {
      sessions: store.snapshot(), queue: goFreePool.manualProbeQueue, busy: goFreePool.probeInFlight,
      pending: goFreePool.refreshPending, last: goFreePool.lastProbeAt, times: [...goFreePool.lastProbeTime],
      health: [...goFreePool.health], cache: [...goFreePool.probeCache], timers: goFreePool.testTimers?.size,
    }, goFree };`);
  return source;
}
async function scenario(name, run) {
  const f = await createGoFreeFixture('relay-19d-' + name, { patchBuild: instrument });
  try {
    f.setClock('12:00:00');
    f.setCatalog([publicFree(A), publicFree(B)]);
    await run(f);
    if (f.proc?.out.some(s => s.includes('MaxListenersExceededWarning'))) throw Error('19d-' + name + ' listener warning');
  } finally { await f.close(); }
}
async function settled(f) {
  return !!await waitUntil(async () => {
    const h = await f.health(), r = h.resources;
    return f.catalogHits.length && !h.routing.goFree.refreshing && !h.routing.test19d.busy &&
      h.routing.test19d.timers === 0 && !r.inFlight && !r.queued && !r.buffered;
  }, { timeoutMs: 5000, stepMs: 10 });
}
async function snapshot(f) {
  const { routing, tele } = await f.state();
  if (!routing.test19d || !tele.goFree) throw Error('19d snapshot unavailable');
  return { ...routing.test19d, free: routing.goFree, stats: tele.goFree };
}
async function bind(f, eq, failA = true) {
  const session = sid();
  f.on(h => h.model === G ? quota : failA && h.model === A ? model429 : undefined);
  eq([(await f.ask(G, { session })).status, f.seq()], [200, ['main/' + G, ...(failA ? ['go/' + A] : []), 'go/' + B]], '19d-C-01 GLM 进入免费段并确认 B');
  f.on(null);
  f.resetHits();
  return session;
}
async function reload(f, over) {
  const before = (await f.health()).config.reloads;
  f.writeConfig(over);
  if (!await waitUntil(async () => (await f.health()).config.reloads > before)) throw Error('19d hot reload timeout');
}

export async function testNestedCount(eq) {
  console.log('=== 19d-C-01 嵌套计数路径、能力与撤权 ===');
  for (const [mode, status] of [['ok', 200], ['unsupported', 501], ['catalog403', 503], ['empty', 503], ['ws429', 429]]) {
    await scenario(mode, async f => {
      f.setCatalog([publicFree(A), publicFree(B, { countTokens: mode !== 'unsupported' })]);
      await f.boot({ waitEligible: 2 });
      const session = await bind(f, eq);
      if (mode === 'catalog403' || mode === 'empty') {
        if (mode === 'empty') f.setCatalog([]); else f.catalogStatus = 403;
        await f.refresh();
      } else if (mode === 'ws429') {
        f.on(() => blocked(429));
        eq((await f.ask(B)).status, 429, '19d-C-01 同工作区先触发 429');
      }
      f.on(() => ({ body: { input_tokens: 37 } }));
      f.resetHits();
      f.setNowMs(f.now + 100);
      const before = await snapshot(f);
      const opts = { session, messages: LOOP_OPEN };
      const r = await f.ask(G, { ...opts, count: true });
      eq([r.status, f.seq(), same(before, await snapshot(f))], [status, status === 200 ? ['go/' + B] : [], true], '19d-C-01 ' + mode + ' 计数只读且不落主站');
      const reason = r.headers.get('x-relay-proxy-reject');
      if (mode === 'ok') {
        const h = f.hits[0];
        eq([h.url, h.body.model, h.body.messages.length, same(h.body.messages, LOOP_OPEN), r.json?.input_tokens],
          [countPath, B, 4, true, 37], '19d-C-01 查询参数、wire ID、四条历史、计数结果透传');
        f.resetHits();
        const fresh = await f.ask(G, { session, count: true, extra: { messages: undefined } });
        eq([fresh.status, f.seq()], [200, ['go/' + B]], '19d-C-01 无历史计数仍跟随 B');
        f.resetHits();
        const unauthorized = await f.ask(G, { session, key: 'other', count: true });
        eq([unauthorized.status, f.seq()], [401, []], '19d-C-01 未获 Go 授权时本地拒绝');
      }
      if (mode === 'unsupported') eq(reason, 'count-tokens', '19d-C-01 无计数能力');
      if (mode === 'catalog403') eq(reason, 'go-free-catalog', '19d-C-01 目录撤权');
      if (mode === 'ws429') eq([reason, r.headers.get('retry-after')], ['go-free-workspace-rate-limited', '90'], '19d-C-01 剩余秒数向上取整');
      f.on(null);
      f.resetHits();
      const cont = await f.ask(G, opts);
      const allowed = status === 200 || status === 501;
      eq([cont.status === 200, f.seq()], [allowed, allowed ? ['go/' + B] : []], '19d-C-01 ' + mode + ' 后续工具回合');
      if (allowed) {
        f.resetHits();
        f.setClock('12:10:00');
        eq([(await f.ask(G, { session, messages: LOOP_DONE })).status, (await f.ask(G, { session, count: true })).status, f.seq()],
          [200, 200, ['main/' + G, 'main/' + G]], '19d-C-01 安全点生成回 GLM 后计数跟随新绑定');
      }
    });
  }
  await scenario('count-keys', async f => {
    f.setKeys({ go: [key(1), key(2)] });
    f.setCatalogByAuth(a => ({ data: [publicFree(B, { countTokens: a === auth(2) })] }));
    await f.boot({ waitEligible: 1 });
    const session = await bind(f, eq, false);
    for (const model of [G, B, V]) {
      f.resetHits();
      const r = await f.ask(model, { session, count: true });
      eq([r.status, f.seq(), f.hits[0]?.auth === auth(2)], [200, ['go/' + B], true], '19d-C-01 ' + model + ' 只能选择支持计数的 key2');
    }
    f.on((_, { res }) => { res.destroy(); return null; });
    f.resetHits();
    eq([(await f.ask(G, { session, count: true })).status, f.seq()], [502, ['go/' + B]], '19d-C-01 计数断连后不补发');
    for (const status of [500, 429, 401]) {
      f.resetHits();
      f.on(() => status === 429 ? model429 : { status, body: { error: { message: 'invalid api key' } } });
      const r = await f.ask(G, { session, count: true });
      eq([r.status, f.seq()], [status, ['go/' + B]], '19d-C-01 计数上游 ' + status + ' 不补发');
    }
  });
}

export async function testCountBindings(eq) {
  console.log('=== 19d-C-01 请求隔离、父链变更、重启与夜间截止 ===');
  await scenario('sessions', async f => {
    await f.boot({ waitEligible: 2 });
    const session = await bind(f, eq);
    f.setClock('12:10:00');
    await f.ask(V, { session });
    await f.ask(B, { session });
    for (const [model, target] of [[V, A], [B, B], [G, B]]) {
      f.resetHits();
      const r = await f.ask(model, { session, count: true });
      eq([r.status, f.seq()], [200, ['go/' + target]], '19d-C-01 同会话请求隔离 ' + model);
    }
    const check = async (reason, label) => {
      f.resetHits();
      const r = await f.ask(G, { session, count: true });
      eq([r.status, r.headers.get('x-relay-proxy-reject'), f.seq()], [503, reason, []], '19d-C-01 ' + label);
    };
    await reload(f, { fallbacks: { [G]: [K] } });
    await check('go-free-binding-unavailable', '父链移除');
    await reload(f, { go_free: { enabled: false } });
    await check('go-free-disabled', '热关闭');
    eq((await f.manage('save=1', { post: true })).status, 200, '19d-C-01 保存会话');
    await f.boot({ waitEligible: 2 });
    await check('go-free-binding-unavailable', '同端口重启未重新确认');
  });
  for (const permit of [false, true]) await scenario('night', async f => {
    f.setClock('22:59:59');
    await f.boot({ waitEligible: 2, over: { night_opencode_enabled: true, ...(permit ? {} : { night_providers: ['new-api'], night_model: G }) } });
    const session = await bind(f, eq);
    f.setClock('23:05:00');
    const r = await f.ask(G, { session, count: true, messages: LOOP_OPEN });
    eq([r.status, f.seq()], permit ? [200, ['go/' + B]] : [503, []], '19d-C-01 夜间截止按当前渠道约束计数');
  });
  await scenario('direct', async f => {
    await f.boot({ waitEligible: 2 });
    const session = sid();
    eq([(await f.ask(V, { session })).status, f.seq()], [200, ['go/' + A]], '19d-C-01 直接 V 绑定 A');
    f.resetHits();
    f.setCatalog([publicFree(B)]);
    await f.refresh();
    eq([(await f.ask(V, { session, count: true })).status, f.seq()], [503, []], '19d-C-01 绑定的 A 下架后计数不得换到 B');
    eq([(await f.ask(V, { count: true })).status, f.seq()], [200, ['go/' + B]], '19d-C-01 未绑定的 V 可使用 B');
  });
}

async function queuedCount(eq) {
  await scenario('queued-count', async f => {
    f.setCatalog([publicFree(B)]);
    await f.boot({ waitEligible: 1, over: { model_upstreams: { opencode: { max_concurrent: 1 } } } });
    const session = await bind(f, eq, false);
    const gate = Promise.withResolvers();
    f.on(() => gate.promise);
    const first = f.ask(B);
    let count;
    try {
      eq(!!await waitUntil(() => f.hits.length), true, '19d-C-01 B 占槽');
      count = f.ask(G, { session, count: true, messages: LOOP_OPEN });
      eq(!!await waitUntil(async () => (await f.health()).resources.queued === 1), true, '19d-C-01 计数已排队');
      f.catalogStatus = 403;
      await f.refresh();
    } finally { gate.resolve(); }
    eq([(await first).status, (await count).status, f.seq(), await settled(f)], [200, 503, ['go/' + B], true], '19d-C-01 排队后撤权，计数未送出，资源归零');
  });
}

async function probeRestrictions(eq) {
  for (const status of [403, 429]) {
    for (const mode of ['same', 'other', 'global']) await scenario('probe-' + status + mode, async f => {
      f.setKeys({ go: [key(1), key(2, mode === 'same' ? 'ws1' : 'ws2')] });
      f.setCatalogByAuth(a => ({ data: [publicFree(a === auth(1) ? A : B)] }));
      f.probeBehavior = h => h.model === A ? blocked(status, mode === 'global' ? 'global' : 'workspace') : undefined;
      await f.boot();
      const label = '19d-C-04 探针 ' + status + ' ' + mode;
      eq(await settled(f), true, label + ' 结束并释放定时器');
      const other = mode === 'other';
      const g = (await f.health()).routing.goFree;
      eq([f.probeHits.map(h => h.model), g.probeUsed, g.workspaceRestrictions.count], [other ? [A, B] : [A], other ? 2 : 1, 1], label + ' 未发送的探针不扣预算');
      const r = await f.ask(V);
      eq([r.status, f.seq(), f.hits.every(h => h.auth === auth(2))], other ? [200, ['go/' + B], true] : [status, [], true], label + ' 同范围停链、独立工作区可用');
      if (!other) {
        if (status === 429) eq(r.headers.get('retry-after'), '90', label + ' 等待时间');
        eq([(await f.ask(B, { count: true })).status, f.seq(), f.probeHits.length], [status, [], 1], label + ' 同范围计数同样禁止');
      }
    });
  }
  await scenario('probe-headers', async f => {
    // 先让 A 通过，再挂住 B 的错误正文；只凭限流头就必须拦下同工作区 A。
    let response;
    f.probeBehavior = (h, { res }) => {
      if (h.model !== B) return;
      response = res;
      res.writeHead(429, { 'x-ratelimit-scope': 'workspace', 'retry-after': new Date(f.now + 90000).toUTCString(), 'content-type': 'application/json' });
      res.flushHeaders();
      return null;
    };
    await f.boot();
    try {
      eq(!!await waitUntil(async () => response && (await f.health()).routing.goFree.workspaceRestrictions.count, { timeoutMs: 2000 }), true, '19d-C-04 明确范围头立即生效');
      const r = await f.ask(A);
      eq([r.status, r.headers.get('retry-after'), f.seq()], [429, '90', []], '19d-C-04 HTTP 日期按假时钟计算');
      f.setNowMs(f.now + 5000);
    } finally { response?.end('{broken'); }
    eq(await settled(f), true, '19d-C-04 错误体损坏后释放探针资源');
    eq([(await f.ask(A)).headers.get('retry-after'), f.seq()], ['85', []], '19d-C-04 损坏错误体不会重置或丢失限制');
  });
  await scenario('stale-get', async f => {
    await f.boot({ waitEligible: 2 });
    f.resetHits();
    const gate = Promise.withResolvers();
    f.setCatalogByAuth(() => gate.promise);
    const refresh = f.refresh();
    try {
      eq(!!await waitUntil(() => f.catalogHits.length), true, '19d-C-04 旧 GET 已发出');
      f.on(() => blocked(403));
      eq([(await f.ask(A)).status, f.seq()], [403, ['go/' + A]], '19d-C-04 业务拒绝立即停链');
      f.on(null);
    } finally { gate.resolve(); }
    await refresh;
    f.resetHits();
    eq([(await f.ask(B)).status, f.seq(), f.probeHits.length], [403, [], 0], '19d-C-04 旧 GET 不解封');
    f.setCatalogByAuth(null);
    f.setNowMs(f.now + 61000);
    await f.refresh();
    eq([f.probeHits.map(h => h.model), (await f.ask(B)).status, f.seq()], [[A, B], 200, ['go/' + B]], '19d-C-04 新目录与新探针恢复资格');
  });
}

async function singleFlight(eq) {
  await scenario('ws-recovery', async f => {
    // A 已验证，B 探针限流。每轮刚到期让 B 抢到恢复令牌并挂住，再竞争 20 笔 A 生成。
    f.probeBehavior = h => h.model === B ? blocked(429) : undefined;
    await f.boot({ over: { go_free: { probe_daily_limit: 24 } } });
    eq(await settled(f), true, '19d-C-04 初始探针结束');
    eq(f.probeHits.map(h => h.model), [A, B], '19d-C-04 恢复前 A 已验证，B 探针触发限流');
    for (let i = 1; i <= 20; i++) {
      const label = '19d-C-04 共享恢复令牌 #' + i;
      const t0 = f.now;
      f.resetHits();
      for (const [ms, retry] of [[0, '90'], [89999, '1']]) {
        f.setNowMs(t0 + ms);
        const r = await f.ask(A);
        eq([r.status, r.headers.get('retry-after'), f.hits.length], [429, retry, 0], label + ' +' + ms + 'ms');
      }
      f.setNowMs(t0 + 90000);
      eq([(await f.ask(A, { count: true })).status, f.hits.length], [429, 0], label + ' 计数不抢令牌');
      const gate = Promise.withResolvers();
      f.probeBehavior = () => gate.promise;
      const refresh = f.refresh();
      try {
        eq(!!await waitUntil(() => f.probeHits.length, { stepMs: 10, timeoutMs: 3000 }), true, label + ' 探针已到达');
        const results = await Promise.all(Array.from({ length: 20 }, () => f.ask(A)));
        eq([results.filter(r => r.status === 429).length, f.hits.length, f.probeHits.map(h => h.model)], [20, 0, [B]], label + ' 挂起期间只有一笔探针');
      } finally {
        gate.resolve(i === 20 ? undefined : blocked(429));
        await refresh;
      }
      eq([await settled(f), (await f.health()).routing.goFree.probeUsed], [true, 2 + i], label + ' 释放槽与定时器，只扣一个预算');
    }
    eq([(await f.ask(A)).status, f.seq()], [200, ['go/' + A]], '19d-C-04 末轮恢复后正常服务');
  });
}

async function readOnlyCount(eq) {
  await scenario('readonly', async f => {
    f.probeBehavior = h => h.model === A ? { status: 500 } : undefined;
    await f.boot({ waitEligible: 1, over: { go_free: { probe_daily_limit: 3 } } });
    eq(await settled(f), true, '19d-C-06 初始探针已结束');
    f.resetHits();
    f.setNowMs(f.now + 61000);
    const before = await snapshot(f);
    eq([before.free.probeUsed, before.free.probeLimit, before.queue.length], [2, 3, 0], '19d-C-06 预算余一');
    for (const n of [1, 20]) {
      const results = await Promise.all(Array.from({ length: n }, () => f.ask(A, { count: true })));
      eq(results.filter(r => r.status === 503 && r.headers.get('x-relay-proxy-reject') === 'go-free-unverified').length, n, '19d-C-06 未验证计数拒绝 × ' + n);
      for (const stage of ['返回', '排空']) {
        if (stage === '排空') eq(!!await waitUntil(async () => !(await f.health()).routing.test19d.busy), true, '19d-C-06 队列已空');
        eq([same(before, await snapshot(f)), f.hits.length, f.probeHits.length, f.catalogHits.length], [true, 0, 0, 0], '19d-C-06 ' + stage + '时队列、预算、冷却、缓存、统计、会话和刷新不变 × ' + n);
      }
    }
    eq((await f.ask(A)).status, 503, '19d-C-06 点名生成本次仍不可用');
    eq(!!await waitUntil(async () => f.probeHits.length && !(await f.health()).routing.test19d.busy), true, '19d-C-06 点名生成触发探针');
    await f.ask(A);
    const end = await snapshot(f);
    eq([end.free.probeUsed, f.probeHits.map(h => h.model), f.hits.length, end.timers], [3, [A], 0, 0], '19d-C-06 每日上限内只探一次');
  });
}

export async function testFreeResources(eq) {
  console.log('=== 19d-C-01/C-04/C-06 撤权、工作区限制、计数只读 ===');
  await queuedCount(eq);
  await probeRestrictions(eq);
  await singleFlight(eq);
  await readOnlyCount(eq);
}
