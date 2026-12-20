// go-free-chat 与 go-free 的本地渠道回归。第三个独立的假上游只接收智谱请求。
import { isDeepStrictEqual as same } from 'node:util';
import { classifyGoFree } from '../classify_go_free.mjs';
import { ADMIN_AUTH, readBody, serve, sid, waitUntil, LOOP_OPEN } from './relay-test-kit.mjs';
import { createGoFreeFixture, publicFree, okSse, GF_A as A, GF_B as B, GF_V as CODING, GF_FLASH } from './go-free-19b-kit.mjs';

const CHAT = 'go-free-chat', FLASH = 'glm-4-flash';
const Z = 'zhipu/' + FLASH, GO = 'go/' + A, GO2 = 'go/' + B;
const model429 = { status: 429, headers: { 'x-ratelimit-scope': 'model', 'retry-after': '10' }, body: { error: { message: 'model rate limit' } } };
const tools = [{ name: 'Read', description: 'Read a file.', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];

export async function testFreeChat(t) {
  console.log('=== go-free-chat Go 优先、智谱 Flash 末位与编码路由隔离 ===');
  const fakeToken = 'mock-zhipu-0301';
  let f, gate;
  let concurrent = 0, peak = 0;
  const z = await serve(async (req, res) => {
    const { json } = await readBody(req);
    const authOk = req.headers.authorization === 'Bearer ' + fakeToken && !req.headers['x-api-key'] && !req.headers.cookie;
    f.hits.push({ site: 'zhipu', model: json?.model, url: req.url, method: req.method, authOk, body: json });
    peak = Math.max(peak, ++concurrent);
    res.once('close', () => { concurrent--; });
    if (gate) await gate.promise;
    if (json?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(okSse(FLASH, 'mock-flash'));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', role: 'assistant', type: 'message', model: FLASH, content: [{ type: 'text', text: 'ok' }] }));
    }
  });
  try {
    f = await createGoFreeFixture('relay-free-chat', { patchBuild: s => s.replaceAll('https://open.bigmodel.cn', z.url) });
    f.setClock('12:00:00');
    const token_file = f.write('zhipu.token', fakeToken);
    const key_pool_file = f.write('zhipu.json', { keys: [{ key: fakeToken, group: 'a' }] });
    const boot = async ({ enabled = true, configured = true, pool = false, empty = false, subscription = false } = {}) => {
      f.setCatalog(empty ? [] : [publicFree(A), publicFree(B)]);
      f.on(null);
      const zhipu = { base_url: z.url + '/api/anthropic', models: [FLASH], ...(pool ? { key_pool_file } : { token_file }) };
      const over = { model_upstreams: configured ? { zhipu } : {}, go_free: { enabled, subscription_fallback: subscription ? GF_FLASH : null } };
      await f.boot({ over, waitEligible: enabled && !empty ? 2 : null });
      if (enabled && empty) t.ok(await waitUntil(async () => f.catalogHits.length && !(await f.health()).routing.goFree.refreshing), 'chat 空目录已发布');
    };
    const seq = () => f.hits.map(h => h.site + '/' + h.model);
    const check = async (label, options, status, expected, model = CHAT) => {
      f.resetHits();
      const r = await f.ask(model, options);
      t.eq([r.status, seq(), f.hits.every(h => h.site === 'zhipu' ? h.authOk : h.site === 'go' && !h.api && h.auth === 'Bearer go-key-0001')],
        [status, expected, true], 'chat ' + label);
      return r;
    };

    await boot({ empty: true });
    // Hub 使用 JDK HttpClient、X-Api-Key、Anthropic Messages SSE，不携带 Claude CLI 会话。
    const input = { model: CHAT, stream: true, max_tokens: 512, thinking: { type: 'disabled' }, system: 'Mock assistant', messages: [{ role: 'user', content: 'hello' }] };
    const hub = () => fetch(f.relay + '/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(8000), body: JSON.stringify(input),
      headers: { 'user-agent': 'Java-http-client/21', 'x-api-key': 'client', cookie: 'session=fake', 'content-type': 'application/json; charset=utf-8', accept: 'text/event-stream' },
    });
    const sse = await hub();
    t.eq([sse.status, seq(), (await sse.text()) === okSse(FLASH, 'mock-flash')], [200, [Z], true], 'chat Hub SSE 逐字透传，仅智谱一次');
    const hit = f.hits[0];
    t.eq([hit.method, hit.url, hit.authOk, same(hit.body, { ...input, model: FLASH })],
      ['POST', '/api/anthropic/v1/messages', true, true], 'chat 只替换凭据与模型，客户端凭据及 Cookie 不出站');

    const session = sid();
    await check('非直调名称不得带 provider 前缀', {}, 400, [], 'opencode_go/' + CHAT);
    await check('未授权本地拒绝', { key: 'no-access' }, 401, []);
    await check('Go 空池时 Flash 计数不可用', { count: true }, 501, []);
    await check('Go 空池普通会话回退 Flash', { session }, 200, [Z]);
    await check('已绑定 Flash 不能计数', { session, count: true }, 501, []);
    await check('Go 空池时工具请求不得降至 Flash', { extra: { tools } }, 503, []);
    await check('未知工具结果不得降级到 Flash', { messages: [{ role: 'user', content: [{ type: 'web_search_tool_result', content: [] }] }] }, 503, []);
    await check('Go 空池时编码请求不得降至 Flash', { session }, 503, [], CODING);

    // 配置没有 max_concurrent。先挂住第一笔 Flash，等第二笔真的排队，然后放行。
    f.resetHits();
    peak = 0;
    gate = Promise.withResolvers();
    const first = f.ask(CHAT);
    let second;
    try {
      t.ok(await waitUntil(() => f.hits.length === 1), 'chat 第一笔 Flash 已到达');
      second = f.ask(CHAT);
      t.ok(await waitUntil(async () => (await f.health()).resources.queued === 1 || f.hits.length > 1), 'chat 第二笔已进入代理');
      t.eq([(await f.health()).resources.queued, seq(), peak], [1, [Z], 1], 'chat 智谱默认硬并发上限 1，第二笔排队');
    } finally {
      gate.resolve();
      gate = null;
    }
    t.eq([(await first).status, (await second).status, seq(), peak], [200, 200, [Z, Z], 1], 'chat 两笔串行成功');
    t.ok(await waitUntil(async () => { const r = (await f.health()).resources; return !r.inFlight && !r.queued && !r.buffered; }), 'chat 释放槽位与缓冲');

    await boot();
    const status = await classifyGoFree({ port: f.port, credentials: Buffer.from(ADMIN_AUTH.slice(6), 'base64').toString(), refresh: true });
    t.eq(status.pools, { 'go-free': [A,B], 'go-free-chat': [A,B,FLASH] }, 'chat 分类脚本复用线上资格并把智谱放在最后');
    const goSse = await hub();
    t.eq([goSse.status, seq(), (await goSse.text()) === okSse(A)], [200, [GO], true], 'chat Hub SSE 优先当前 Go 首选');
    const codingSession = sid();
    await check('普通聊天优先 Go', { session: codingSession }, 200, [GO]);
    await check('同会话编码请求走 Go', { session: codingSession }, 200, [GO], CODING);
    await check('聊天 Go 绑定计数跟随真实 ID', { session: codingSession, count: true }, 200, [GO]);
    await check('含工具的聊天请求走 Go', { session: codingSession, extra: { tools } }, 200, [GO]);
    t.ok(same(f.hits[0].body.tools, tools), 'chat 工具声明透传');
    await check('工具回合续接不跨入 Flash', { session: codingSession, messages: LOOP_OPEN, extra: { tools } }, 200, [GO]);

    for (const error of [model429, { status: 503, body: { error: { message: 'model busy' } } }]) {
      await boot({ pool: true, subscription: true });
      f.on(() => error);
      const s = sid();
      await check('明确模型级 ' + error.status + ' 耗尽 Go 才发智谱，不补套餐', { session: s }, 200, [GO, GO2, Z]);
      f.on(null);
      f.setNowMs(f.now + 310000);
      await check('Go 恢复后编码请求独立选择 Go', { session: s }, 200, [GO], CODING);
      await check('智谱绑定计数不能借 Go 能力', { session: s, count: true }, 501, []);
    }
    await boot();
    f.on(h => h.model === A ? model429 : undefined);
    const s = sid();
    await check('Go 次选 B 成功不再发智谱', { session: s }, 200, [GO, GO2]);
    f.setNowMs(f.now + 20000);
    await check('次选 B 绑定计数只发 B', { session: s, count: true }, 200, [GO2]);
    f.setCatalog([publicFree(A)]);
    await f.refresh();
    await check('Go 绑定下架后计数不得切到其他模型', { session: s, count: true }, 503, []);
    for (const status of [403, 429, 503]) {
      await boot();
      f.on(() => ({ status, headers: { 'x-error-scope': 'workspace' }, body: { error: { message: status === 403 ? 'workspace access denied' : 'workspace quota exhausted' } } }));
      await check('工作区 ' + status + ' 停链', {}, status, [GO]);
      if (status !== 503) await check('工作区 ' + status + ' 限制期间不得绕到 Flash', {}, status, []);
    }
    for (const model of [CHAT, CODING]) {
      await boot();
      f.on(() => model429);
      await check(model + ' 编码模型耗尽也不降至智谱', model === CHAT ? { extra: { tools } } : {}, 429, [GO, GO2], model);
    }
    await boot({ configured: false });
    await check('未配置智谱时只用已验证 Go', {}, 200, [GO]);
    await boot({ enabled: false });
    await check('关闭时生成本地拒绝', {}, 503, []);
    await check('关闭时计数本地拒绝', { count: true }, 503, []);
  } finally {
    gate?.resolve();
    await f?.close();
    await z.close();
  }
}
