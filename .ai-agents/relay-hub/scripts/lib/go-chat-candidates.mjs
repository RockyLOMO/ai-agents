// go-free-chat：独立状态目录与内存假上游，共用实际的目录、探针预算和发送前准入。
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { tempRoot, FRESH } from './relay-test-kit.mjs';
import { publicFree, okSse, probeSse } from './go-free-19b-kit.mjs';
import { GoFreePool, GO_FREE_DEFAULTS, createProbeStreamParser } from '../../../../relay-hub/core/go-free-pool.mjs';
import { inspectHistory } from '../../../../relay-hub/core/model-router.mjs';

export async function runGoChatCandidates(t) {
  const chat = 'text-only-free', code = 'coding-free';
  const parse = (s, chatOnly = true) => {
    const p = createProbeStreamParser(0, () => 1, chatOnly);
    for (let i = 0; i < s.length; i += 7) p.push(Buffer.from(s.slice(i, i + 7)));
    return p.finish();
  };
  t.ok(parse(okSse(chat)).ok, 'chat 分片纯文本 SSE 通过');
  t.eq(parse(okSse(chat), false).ok, false, 'chat 纯文本响应不得证明工具能力');
  for (const [label, s] of [
    ['空白', okSse(chat, ' ')], ['缺 message_stop', okSse(chat).split('event: message_stop')[0]],
    ['工具', probeSse()], ['截断', okSse(chat).replace('end_turn', 'max_tokens')],
    ['正价', okSse(chat).replace('"input_tokens":10', '"input_tokens":10,"cost":1')],
    ['用量异常', okSse(chat).replace('"output_tokens":3', '"opencode":{"allowance":"0"}')],
    ['单价异常', okSse(chat).replace('"output_tokens":3', '"opencode":{"list_cost":null}')],
  ]) t.eq(parse(s).ok, false, 'chat 探针拒绝 ' + label);

  let now = Date.UTC(2026, 11, 20, 4);
  const stateDir = tempRoot('go-chat-candidates');
  const key = { id: 'k', key: 'local-test', group: 'a', account: 'ws' };
  const cfg = { ...GO_FREE_DEFAULTS, enabled: true, probe_top: 4, probe_daily_limit: 3, tiers: { [chat]: 100, [code]: 10 } };
  const text = publicFree(chat, { tool: false });
  const paid = publicFree('paid-free', { tool: false });
  paid.cost.text.input.price = 1;
  const denied = publicFree('denied-free', { tool: false });
  denied.go.free = false;
  const charged = publicFree('charged-free', { tool: false });
  let data = [text, publicFree(code), paid, denied, charged];
  const probes = [];
  const pool = new GoFreePool({
    getGoEndpoint: () => ({ url: new URL('https://mock.invalid') }), getPool: () => ({ KEYS: [key], groupWeight: () => 1 }),
    getConfig: () => cfg, stateDir, now: () => now, probeSpacingMs: 0,
    transport: {
      async requestSmall() { return { status: 200, text: JSON.stringify({ object: 'list', data }) }; },
      async send(go, opts) {
        if (!opts.admitted()) throw Error('unexpected probe rejection');
        opts.onCreated();
        const body = JSON.parse(opts.body);
        probes.push([body.model, !!body.tools, !!body.tool_choice, body.messages.length]);
        const s = body.tools && body.model !== 'weak-free' ? probeSse() : body.model === charged.id
          ? okSse(body.model).replace('"output_tokens":3', '"opencode":{"list_cost":1}') : okSse(body.model);
        return { res: Object.assign(Readable.from([Buffer.from(s)]), { statusCode: 200 }) };
      },
    },
  });
  const plan = opts => pool.buildFreeSegment(opts);
  const ids = opts => plan(opts).units.map(u => u.actualId);
  const binding = { model: chat, providerId: 'opencode', trusted: true };
  try {
    pool.started = true;
    await pool.refreshCatalog();
    t.eq(probes.sort(), [[chat, false, false, 1], [code, true, true, 1], [charged.id, false, false, 1]].sort(), 'chat 两类共用单次探针，付费、显式否定不探测');
    const summary = pool.summary({ detail: true });
    t.eq([summary.eligibleCount, summary.chatEligibleCount, summary.probeUsed, summary.candidates.find(c => c.id === chat)?.chatOnly],
      [1, 2, 3, true], 'chat 计费冲突无资格，统计独立且探针共用预算');
    t.eq(ids({}), [code], 'chat 纯聊天模型不得进入编码池');
    t.eq(ids({ chat: true }), [chat, code], 'chat 按分数复用已验证编码模型，不重复探测');
    const history = inspectHistory({ messages: FRESH, tools: [{ name: 'add', input_schema: { type: 'object' } }] });
    t.eq(ids({ chat: true, history }), [code], 'chat 有工具需求时只选工具能力已验证的模型');
    t.eq(ids({ chat: true, count: true, binding }), [chat], 'chat 绑定计数固定原模型');
    t.eq(ids({ count: true, binding }), [], 'chat 编码计数不能冒用纯聊天资格');
    const unit = plan({ chat: true }).units[0];
    const target = { ...unit, logicalModel: unit.actualId };
    const admit = t => pool.admitAttempt(t, key.id, key, now, { count: true });
    t.eq([admit(target).ok, admit({ ...target, chat: false }).ok], [true, false], 'chat 最终准入阻止纯聊天资格用于编码');
    data = [text, publicFree(code), publicFree('later-free', { tool: false })];
    await pool.refreshCatalog();
    t.eq([probes.length, ids({ chat: true })], [3, [chat, code]], 'chat 同日预算已满不再发，仍复用有效探针');
    data = [publicFree(code)];
    await pool.refreshCatalog();
    t.eq([admit(target).ok, ids({ chat: true, count: true, binding })], [false, []], 'chat 撤权拒绝旧排队目标，绑定计数不切换');
    Object.assign(cfg, { probe_on_change: true, probe_daily_limit: 20, refresh_minutes: 60 });
    now += 26 * 3600e3;
    await pool.refreshCatalog();
    t.eq([probes.length, ids({})], [3, [code]], 'delta 跨天目录无变化不探测');
    data.push(publicFree('weak-free'), text, charged);
    await pool.refreshCatalog();
    t.eq(probes.slice(3).map(p => p.slice(0, 2)), [['weak-free', true], ['weak-free', false], [chat, false], [charged.id, false]], 'delta 只探新增，工具语义失败单独验证聊天');
    t.eq([ids({}), ids({chat:true}).sort()], [[code], [code, chat, 'weak-free'].sort()], 'delta 能聊天的弱工具模型不入编码池');
    data.reverse();
    now += 3600e3;
    await pool.refreshCatalog();
    t.eq(probes.length, 7, 'delta 重排与失败项不触发自动重试');
    data = [publicFree(code, {tool:false}), paid];
    await pool.refreshCatalog();
    t.eq([probes.length, ids({}),ids({chat:true})], [8, [], [code]], 'delta 下架、改价和工具能力变更');
  } finally {
    pool.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  await testGoProbeHardening(t);
}

async function testGoProbeHardening(t) {
  const SPACING = 40;
  // (a) Single-threaded >= spacing after catalog GET completion and after probe completion
  {
    let now = Date.UTC(2026, 11, 24, 8, 0, 0);
    const stateDir = tempRoot('go-probe-spacing');
    const key = { id: 'k', key: 'local-test', group: 'a', account: 'ws' };
    const cfg = { ...GO_FREE_DEFAULTS, enabled: true, probe_on_change: true, probe_daily_limit: 20, refresh_minutes: 60 };
    const events = [];
    let inflight = 0, peak = 0;
    const sleeps = [];
    const pool = new GoFreePool({
      getGoEndpoint: () => ({ url: new URL('https://mock.invalid') }),
      getPool: () => ({ KEYS: [key], groupWeight: () => 1 }),
      getConfig: () => cfg,
      stateDir,
      now: () => now,
      probeSpacingMs: SPACING,
      transport: {
        async sleep(ms) { sleeps.push(ms); now += ms; },
        async requestSmall() {
          peak = Math.max(peak, ++inflight);
          events.push({ kind: 'cat-start', at: now });
          now += 15;
          events.push({ kind: 'cat-end', at: now });
          inflight--;
          return { status: 200, text: JSON.stringify({ object: 'list', data: [publicFree('m-a-free'), publicFree('m-b-free')] }) };
        },
        async send(_go, opts) {
          if (!opts.admitted()) throw Error('unexpected probe rejection');
          opts.onCreated();
          const body = JSON.parse(opts.body);
          peak = Math.max(peak, ++inflight);
          events.push({ kind: 'probe-start', model: body.model, at: now });
          now += 30;
          events.push({ kind: 'probe-end', model: body.model, at: now });
          inflight--;
          return { res: Object.assign(Readable.from([Buffer.from(probeSse())]), { statusCode: 200 }) };
        },
      },
    });
    try {
      pool.started = true;
      await pool.refreshCatalog();
      t.eq(peak, 1, '24g 探针与目录严格单线程串行');
      const catEnd = events.find(e => e.kind === 'cat-end').at;
      const p1Start = events.find(e => e.kind === 'probe-start' && e.model === 'm-a-free').at;
      const p1End = events.find(e => e.kind === 'probe-end' && e.model === 'm-a-free').at;
      const p2Start = events.find(e => e.kind === 'probe-start' && e.model === 'm-b-free').at;
      t.ok(p1Start - catEnd >= SPACING, `24g 目录结束后至少间隔 ${SPACING}ms 才发首个探针 (${p1Start - catEnd})`);
      t.ok(p2Start - p1End >= SPACING, `24g 首个探针完成后至少间隔 ${SPACING}ms 才发下一个 (${p2Start - p1End})`);
      t.eq(sleeps, [SPACING, SPACING], '24g 目录后与探针完成后各 sleep 一次');
    } finally {
      pool.stop();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (b) OpenCode overload 429 isolation + candidate table sorting (free candidates before non-chat/paid)
  {
    let now = Date.UTC(2026, 11, 24, 8, 10, 0);
    const stateDir = tempRoot('go-probe-overload');
    const key = { id: 'k', key: 'local-test', group: 'a', account: 'ws' };
    const cfg = { ...GO_FREE_DEFAULTS, enabled: true, probe_on_change: true, probe_daily_limit: 20, refresh_minutes: 60 };
    const logs = [];
    const nonChat = { ...publicFree('aa-embed'), type: 'embedding' };
    const paid = publicFree('aa-paid');
    paid.cost.text.input.price = 1;
    const data = [nonChat, paid, publicFree('iceman-like-free'), publicFree('beam-like-free')];
    const pool = new GoFreePool({
      getGoEndpoint: () => ({ url: new URL('https://mock.invalid') }),
      getPool: () => ({ KEYS: [key], groupWeight: () => 1 }),
      getConfig: () => cfg,
      stateDir,
      now: () => now,
      log: m => logs.push(m),
      probeSpacingMs: 0,
      transport: {
        async requestSmall() { return { status: 200, text: JSON.stringify({ object: 'list', data }) }; },
        async readAll(res) { return res._raw || Buffer.alloc(0); },
        decodeBody(_h, b) { return { body: b, decoded: true }; },
        async send(_go, opts) {
          if (!opts.admitted()) throw Error('unexpected probe rejection');
          opts.onCreated();
          const body = JSON.parse(opts.body);
          if (body.model === 'iceman-like-free') {
            return {
              res: {
                statusCode: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '7' },
                complete: true,
                _raw: Buffer.from(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'The inference service is overloaded. Please try again later.' } })),
              },
            };
          }
          return { res: Object.assign(Readable.from([Buffer.from(probeSse())]), { statusCode: 200 }) };
        },
      },
    });
    try {
      pool.started = true;
      await pool.refreshCatalog();
      const s = pool.summary({ detail: true });
      t.eq([s.eligibleCount, s.pools['go-free'], s.workspaceRestrictions.count], [1, ['beam-like-free'], 0], '24g iceman 过载 429 不锁工作区，beam 正常入池');
      t.eq(s.candidates.slice(0, 4).map(c => c.id), ['beam-like-free', 'iceman-like-free', 'aa-embed', 'aa-paid'], '24g 免费候选（可用与失败）排在 non-chat/paid 前面');
      t.eq(s.candidates[1].reason, 'probe-failed:go-model-429', '24g iceman 标记为 go-model-429');
      t.ok(logs.some(l => l.includes('探针失败 iceman-like-free') && l.includes('HTTP 429') && l.includes('overloaded')), '24g 探针失败输出脱敏诊断日志');
      t.ok(logs.some(l => l.includes('探针通过 beam-like-free')), '24g 探针通过输出日志');
    } finally {
      pool.stop();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }

  // (c) Unverified-first ordering + workspace 429 short follow-up + (d) transient vs permanent hourly retry
  {
    let now = Date.UTC(2026, 11, 24, 8, 20, 0);
    const stateDir = tempRoot('go-probe-followup');
    const key = { id: 'k', key: 'local-test', group: 'a', account: 'ws' };
    const cfg = { ...GO_FREE_DEFAULTS, enabled: true, probe_on_change: true, probe_daily_limit: 20, refresh_minutes: 60 };
    const data = [publicFree('m-unrec-free'), publicFree('m-beam-free'), publicFree('m-perm-free')];
    const probeSeq = [];
    let unrecMode = 'ws429';
    let permMode = '400';
    const pool = new GoFreePool({
      getGoEndpoint: () => ({ url: new URL('https://mock.invalid') }),
      getPool: () => ({ KEYS: [key], groupWeight: () => 1 }),
      getConfig: () => cfg,
      stateDir,
      now: () => now,
      probeSpacingMs: 0,
      transport: {
        async requestSmall() { return { status: 200, text: JSON.stringify({ object: 'list', data }) }; },
        async readAll(res) { return res._raw || Buffer.alloc(0); },
        decodeBody(_h, b) { return { body: b, decoded: true }; },
        async send(_go, opts) {
          if (!opts.admitted()) throw Error('unexpected probe rejection');
          opts.onCreated();
          const body = JSON.parse(opts.body);
          probeSeq.push(body.model);
          if (body.model === 'm-unrec-free' && unrecMode === 'ws429') {
            return { res: { statusCode: 429, headers: { 'retry-after': '5' }, complete: true, _raw: Buffer.from('too many requests') } };
          }
          if (body.model === 'm-perm-free' && permMode === '400') {
            return { res: { statusCode: 400, headers: { 'content-type': 'application/json' }, complete: true, _raw: Buffer.from('{"error":{"message":"bad request"}}') } };
          }
          return { res: Object.assign(Readable.from([Buffer.from(probeSse())]), { statusCode: 200 }) };
        },
      },
    });
    try {
      pool.started = true;
      await pool.refreshCatalog();
      t.eq(probeSeq, ['m-unrec-free'], '24g 未识别 429 触发工作区冷却跳过剩余候选');
      const followDelay = pool.nextRefreshAt - now;
      t.ok(followDelay > 0 && followDelay <= 10000, `24g 有 unverified 且处工作区 429 时缩短下次刷新间隔 (${followDelay}ms)`);

      // Advance past 5s workspace cooldown -> timer refresh probes ONLY unverified (m-beam-free, m-perm-free), NOT failed m-unrec-free
      probeSeq.length = 0;
      now += 6500;
      await pool.refreshCatalog({ reason: 'timer' });
      t.eq(probeSeq, ['m-beam-free', 'm-perm-free'], '24g 短补探仅探未验证模型，不重探刚失败的 m-unrec-free');
      t.eq(pool.summary().pools['go-free'], ['m-beam-free'], '24g m-beam-free 成功入池');

      // Manual refresh with a new unverified model at the end of catalog probes unverified FIRST, then failed items
      data.splice(0, data.length, publicFree('m-beam-free'), publicFree('m-perm-free'), publicFree('m-unrec-free'), publicFree('m-new-free'));
      probeSeq.length = 0;
      await pool.refreshCatalog({ reason: 'manual' });
      t.eq(probeSeq, ['m-new-free', 'm-perm-free', 'm-unrec-free'], '24g 手动刷新优先探 unverified 的 m-new-free，随后重探已失败项');

      // After 60 minutes, timer refresh retries transient go-account-429 (m-unrec-free) but NOT permanent go-client-400 (m-perm-free)
      unrecMode = 'ok';
      probeSeq.length = 0;
      now += 60 * 60e3;
      await pool.refreshCatalog({ reason: 'timer' });
      t.eq(probeSeq, ['m-unrec-free'], '24g 满 refresh_minutes 定时重试瞬时 429，不自动重试永久 400');
      t.eq(pool.summary().pools['go-free'].sort(), ['m-beam-free', 'm-new-free', 'm-unrec-free'], '24g m-unrec-free 恢复后入池');
    } finally {
      pool.stop();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
}
