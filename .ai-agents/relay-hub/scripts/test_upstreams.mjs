// 隔离双上游，全部使用假凭据，不依赖生产配置或外网。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法
import { withAdminAuth, adminConfig } from './lib/relay-test-kit.mjs';
withAdminAuth();                                    // 2026-12-17 起管理端点（状态 JSON、页面）一律要口令：这一套里的 fetch 自动带上

const dir = fs.mkdtempSync(path.join(process.env.RELAY_TEST_DIR || os.tmpdir(), 'dual-'));
const flash = 'deepseek-v4.1-flash', requests = [], held = [];
async function listen(fn) {
  const server = http.createServer(fn).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
const mock = name => listen(async (req,res) => {
  const buffers = [];
  for await (const c of req) buffers.push(c);
  if (req.headers['x-relay-proxy-probe']) return res.end('{}');
  const raw = Buffer.concat(buffers), gz = !!req.headers['content-encoding'];
  const data = JSON.parse(gz ? zlib.gunzipSync(raw) : raw);
  requests.push({name, url:req.url, headers:req.headers, model:data.model, gz});
  if (data.hold) return held.push(res);
  if (data.retry && requests.at(-2)?.model !== flash) { res.writeHead(403); return res.end('concurrent'); }
  if (data.fail) { res.writeHead(503); return res.end('down'); }
  if (data.reject && gz) { res.writeHead(400); return res.end('json request body'); }
  if (data.priced === 'sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const usage = { cost: 0, opencode: { list_cost: 0.0000153, allowance: 0.00000918 } };
    res.write('event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { usage } }) + '\n\n');
    res.write('event: message_delta\ndata: {"type":"message_delta","usa');
    return res.end('ge":' + JSON.stringify(usage) + '}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  }
  if (data.priced === 'json') return res.end(JSON.stringify({ usage: { cost: 0, opencode: { list_cost: 0.004 } }, content: [{ usage: { opencode: { list_cost: 99 } } }] }));
  res.end('{"ok":true}');
});
const main = await mock('main'), go = await mock('go'), free = await listen();
const url = s => 'http://127.0.0.1:' + s.address().port;
const base = url(free), port = free.address().port;
free.close();
const write = (file, data) => {
  const target = path.join(dir,file);
  fs.writeFileSync(target, typeof data === 'string' ? data : JSON.stringify(data));
  return target;
};
write('relay-proxy.config.json',{ upstream:url(main), port, max_concurrent:2, night_opencode_enabled:false, retry_waits_ms:[20],   // 夜间规则关着（2026-12-16h 起默认开着；开着的话夜里会把发 New API 的请求改发 OpenCode）
  key_pool_file:write('keys.json',{keys:[{key:'company-1234',group:'a'}],allow:['client']}),
  model_upstreams:{opencode:{base_url:url(go)+'/inference/go/anthropic/',models:[flash],token_file:write('mock.token','go-secret')}}, ...adminConfig() });   // 管理口令：没配的话管理端点整个关着（2026-12-17）
const script = copyBuild(dir, { entryName: 'proxy.mjs' });
const child = spawn(process.execPath,[script],{windowsHide:true});
const page = '/__relay_proxy_recent';
const state = async () => (await fetch(base+page+'?json=1')).json();
const wait = async f => { for(let i=0;i<150;i++) { if(await f()) return; await delay(25); } throw Error('timeout'); };
const send = async (body, suffix='', key='client', signal) => {
  const r = await fetch(base+'/v1/messages'+suffix+'?beta=true',{method:'POST',headers:{
    'content-type':'application/json','x-api-key':key,authorization:'Bearer '+key,'x-claude-code-session-id':'test-session'
  },body:JSON.stringify(body),signal});
  await r.text(); return r.status;
};
try {
  await wait(()=>state().catch(()=>false));
  assert.equal(await send({model:flash},'','stranger'),401);
  assert.equal(requests.length,0);
  const big = 'text'.repeat(40000);
  assert.equal(await send({model:flash,retry:true,big}),200);
  assert.equal(requests.length,2);
  for(const r of requests) {
    assert.equal(r.name,'go');assert.equal(r.url,'/inference/go/anthropic/v1/messages?beta=true');
    assert.equal(r.headers.authorization,'Bearer go-secret');assert.equal(r.headers['x-api-key'],undefined);
    assert.equal(r.headers['x-claude-code-session-id'],'test-session');assert.ok(r.gz);
  }
  assert.equal(await send({big,model:flash,fail:true}),503);
  assert.equal(requests.length,3);
  // 2026-12-17：上游 503 之后 OpenCode 池里唯一的 key 在熔断中，下一个请求不再"强制拿它试一次"（16h 会）：一次都不打到上游，
  // 直接回最近一次的上游报错（原样的正文）+ Retry-After，隔 30 秒才放一个请求回去探（half-open）。清掉熔断，接着测下面的几项
  const cool = await fetch(base+'/v1/messages/count_tokens?beta=true',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer client','x-claude-code-session-id':'test-session'},body:JSON.stringify({model:flash})});
  assert.equal(cool.status,503); assert.equal(await cool.text(),'down');
  assert.ok(Number(cool.headers.get('retry-after'))>0,'retry-after');
  assert.equal(requests.length,3);
  assert.equal((await fetch(base+page+'?reset=1',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,200);
  assert.equal(await send({model:flash},'/count_tokens'),200);
  assert.equal(requests.at(-1).url,'/inference/go/anthropic/v1/messages/count_tokens?beta=true');
  assert.equal(await send({model:flash,reject:true,big}),200);
  assert.equal(requests.at(-1).gz,false);
  assert.equal(await send({model:'glm-5.4',big}),200);
  assert.equal(requests.at(-1).name,'main');assert.ok(requests.at(-1).gz);
  assert.equal(requests.at(-1).headers.authorization,'Bearer company-1234');
  const ac = new AbortController();
  const a = send({model:flash,hold:true},'','client',ac.signal).catch(e=>e.name);
  await wait(()=>held.length===1);
  const b = send({model:'glm-5.4',hold:true,big});
  await wait(()=>held.length===2);
  const d = await state();
  assert.deepEqual(d.concurrency.models,{[flash]:1,'glm-5.4':1});
  assert.deepEqual(d.concurrency.keys,{'#1(*1234)':1,'opencode/#1(*cret)':1});
  assert.deepEqual(d.concurrency.upstreams,{'new-api':1,opencode:1});
  assert.deepEqual(d.usage.upstreams.map(x=>x.calls),[1,2]);
  const html = await (await fetch(base+page+'?tab=recent')).text();
  for(const s of ['官方剩余额度','限额错误','<th>上游</th>','OpenCode','New API']) assert.ok(html.includes(s),s);
  assert.doesNotMatch(html+JSON.stringify(d),/company-1234|go-secret/);
  // 2026-12-16d：页头的"实时并发"一行挪进了用量页两张图例的"并发"一栏（按模型 = 在途请求数；按组 = 正在用的 key × 在途数；合计 = 全部）
  const usage = await (await fetch(base+page)).text(), tables = [...usage.matchAll(/<table class="ut">[\s\S]*?<\/table>/g)].map(m => m[0]);
  const cells = t => [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(m => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1].replace(/<[^>]+>/g, ''))).filter(r => r.length);   // 每一行的格子（纯文字），表头那行不要
  assert.ok(!html.includes('实时并发') && !html.includes('<span class="sk">会话分流</span>') && html.includes('class="rt-pill rt-night" title="夜间规则') && html.includes('<span class="sk">夜间规则</span><span class="sv">关</span>') && tables.length === 2);   // 这个测试没开 会话分流：实时区夜间规则胶囊显示"关"
  assert.ok(tables[1].includes('<th class="n" title="当前并发：此刻正在发往上游的请求数，记在实际应答的模型上；排队、退避和后台探测不计">并发</th><th class="n">其中兜底</th>'));
  assert.ok(tables[0].includes('<th class="n">占比</th><th title="当前并发：这个组里正在用的 key 和各自的在途请求数（× 后面的数）；排队、退避和后台探测不计">并发</th><th class="n">峰值 / 10 分钟</th>'));
  assert.deepEqual(cells(tables[0]).map(r => r.slice(1, 6)), [['opencode/a', '2', '未报价', '66.7%', '#1(…cret)×1'], ['a', '1', '$0.01', '33.3%', '#1(…1234)×1'], ['合计', '3', '$0.01*', '100%', '2']]);   // 行的顺序 = 第一次出现的顺序（先成功的是 OpenCode 上的 Flash）
  assert.match(tables[0], /<td class="lv"><span class="lk"><span class="k" style="border-color:#[0-9a-f]{6};color:#[0-9a-f]{6}">#1\(…1234\)<\/span><span class="kn" title="当前并发">×1<\/span><\/span><\/td>/);   // key 标签（key 池里的固定颜色）+ 它的在途数，一对不拆开
  assert.deepEqual(cells(tables[1]).map(r => [r[1].replace(/(熔断中|503 暂不请求)$/, ''), r[4], r[5]]), [['deepseek-v4.1-flash', '66.7%', '1'], ['glm-5.4', '33.3%', '1'], ['合计', '100%', '2']]);   // 模型名后面可能跟着当前状态的标记（熔断中），去掉再比
  ac.abort();assert.equal(await a,'AbortError');
  await wait(()=>held[0].destroyed);
  held[1].end('{}');assert.equal(await b,200);
  await wait(async()=>!(await state()).inFlight);
  assert.deepEqual((await state()).concurrency,{keys:{},models:{},upstreams:{}});
  const idle = [...(await (await fetch(base+page)).text()).matchAll(/<table class="ut">[\s\S]*?<\/table>/g)].map(m => cells(m[0]));
  assert.deepEqual([idle[0].map(r => r[5]), idle[1].map(r => r[5])], [['', '', '0'], ['', '', '0']]);   // 没有在途请求：各行留空，两张表的合计都是 0
  assert.equal(await send({model:flash,priced:'sse'}),200);
  assert.equal(await send({model:flash,priced:'json'}),200);
  const bill = (await state()).usage;
  assert.deepEqual([bill.cost, bill.unpriced], [0.0240153, 2]);
  for (const row of [bill.models.find(r=>r.model===flash),bill.series.find(r=>r.group==='opencode/a'),bill.upstreams[1],bill.byProviderModel.find(r=>r.provider==='opencode')]) {
    assert.deepEqual([row.cost,row.unpriced],[0.0040153,2]);
  }
  const billHtml = await (await fetch(base+page)).text(), moneyCells = [...billHtml.matchAll(/<td class="n">(\$[^<]*)<\/td>/g)].map(m => m[1]);   // 2026-12-22c：金额保留 2 位小数 —— OpenCode 0.0040153 舍成 $0.00*、合计 0.0240153 舍成 $0.02*；New API 上面已走完 2 次成功（1 次初始 + held[1]）= $0.02
  assert.deepEqual(moneyCells, ['$0.00*', '$0.02', '$0.02*', '$0.00*', '$0.02', '$0.02*']);
  for (const session of ['', 'caller-session']) {
    const response = await fetch(base + '/v1/messages', {method:'POST', headers:{
      authorization:'Bearer client', 'content-type':'application/json', ...(session && {'x-opencode-session':session})
    },body: JSON.stringify({model:flash})});
    assert.equal(response.status,200); await response.text();
    const id = requests.at(-1).headers['x-opencode-session'];
    if (session) assert.equal(id,session);
    else assert.match(id,/^[0-9a-f-]{36}$/);
  }
  assert.ok(requests.filter(r=>r.name==='main').every(r=>!r.headers['x-opencode-session']));

  // 2026-12-25a：上游连通性监测（POST ?upstream_check=1、被动即时告警、实时区红色提醒、恢复清除、夜间跳过 new-api）
  const unauthChk = await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json', authorization: '' }, body: '{}' });
  assert.equal(unauthChk.status, 401);
  assert.equal((await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":1}' })).status, 400);
  const chkOk = await (await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.equal(chkOk.ok, true);
  assert.ok(chkOk.upstreams.every(u => u.state === 'ok' && u.ok === true && Number.isInteger(u.rttMs)));
  assert.ok(!(await (await fetch(base + page)).text()).includes('data-up-down='));
  const healthOk = await (await fetch(base + '/__relay_proxy_health')).json();
  assert.ok(Array.isArray(healthOk.upstreamHealth) && healthOk.upstreamHealth.some(u => u.name === 'new-api' && u.state === 'ok'));

  // 模拟 main 上游不可达（停掉监听）→ 立即探测变 down，实时条出现红色告警胶囊；夜间开启时跳过 new-api 探测
  const mainPort = main.address().port;
  main.closeAllConnections();
  await new Promise(r => main.close(r));
  const chkDown = await (await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  const mainDown = chkDown.upstreams.find(u => u.name === 'new-api');
  assert.equal(mainDown.state, 'down');
  assert.equal(mainDown.code, 'ECONNREFUSED');
  assert.ok(mainDown.hint.length > 0);
  const downHtml = await (await fetch(base + page)).text();
  assert.ok(downHtml.includes('class="rt-pill rt-up-err" data-up-down="new-api"'));
  assert.ok(downHtml.includes('New API 不可达'));
  assert.ok(downHtml.includes('ECONNREFUSED'));

  // 恢复 main 上游后再次探测 → 恢复 ok 且红色告警胶囊消失
  const main2 = http.createServer(async (req, res) => { req.resume(); res.end('{"ok":true}'); }).listen(mainPort, '127.0.0.1');
  await once(main2, 'listening');
  try {
    const chkRec = await (await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(chkRec.upstreams.find(u => u.name === 'new-api').state, 'ok');
    assert.ok(!(await (await fetch(base + page)).text()).includes('data-up-down='));
    // 夜间全天窗口下，POST ?upstream_check=1 必须跳过 new-api（即便停掉也不会发起 TCP 连接把状态改回 down）
    main2.closeAllConnections();
    await new Promise(r => main2.close(r));
    write('relay-proxy.config.json', { upstream: 'http://127.0.0.1:' + mainPort, port, max_concurrent: 2, night_opencode_enabled: true, night_opencode_from: '00:00', night_opencode_to: '00:00', retry_waits_ms: [20],
      key_pool_file: path.join(dir, 'keys.json'),
      model_upstreams: { opencode: { base_url: url(go) + '/inference/go/anthropic/', models: [flash], token_file: path.join(dir, 'mock.token') } }, ...adminConfig() });
    await wait(async () => (await (await fetch(base + '/__relay_proxy_health')).json()).night.active === true);
    const chkNight = await (await fetch(base + page + '?upstream_check=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    assert.equal(chkNight.upstreams.find(u => u.name === 'new-api').state, 'ok');
    assert.equal(chkNight.upstreams.find(u => u.name === 'opencode').state, 'ok');
  } finally {
    try { main2.close(); main2.closeAllConnections(); } catch { /* already closed */ }
  }
  console.log("PASS dual upstream, auth, stream, replay, isolation, live counters, cancel, UI, upstreamHealth alert + night skip; cooling key = remembered error + Retry-After with zero upstream hits (no forced probe)");
} finally {
  child.kill(); main.close();go.close();main.closeAllConnections();go.closeAllConnections();
}
