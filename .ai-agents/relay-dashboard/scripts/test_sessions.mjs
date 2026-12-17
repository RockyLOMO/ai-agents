// 本地假上游、独立时钟和内存会话，不连接真实服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { copyBuild } from './lib/relay-build.mjs';   // 复制代理 build（入口 + core\）：各套共用的一份方法

const root = fs.mkdtempSync(path.join(process.env.RELAY_TEST_DIR || os.tmpdir(), 'sessions-'));
const write = (f,v) => { const p = path.join(root,f); fs.writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)); return p; };
const flash = 'deepseek-v4.1-flash', glm = 'glm-5.4', hits = [];
const mock = http.createServer(async (req,res) => {
  if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const buf = Buffer.concat(chunks), body = JSON.parse(req.headers['content-encoding'] ? gunzipSync(buf) : buf);
  hits.push({ model: body.model, uri: req.url, auth: req.headers.authorization, api: req.headers['x-api-key'], body });
  if (body.hold) { held=res; return; }
  if ((body.deny || (body.partial && req.headers.authorization!=='Bearer main-1234')) && body.model===glm) { res.writeHead(429); res.end('[1308] quota'); return; }
  if (body.force429) { res.writeHead(429); res.end('rate-limited'); return; }
  if(body.sample) {
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({usage:{input_tokens:body.sample-100,cache_read_input_tokens:100,output_tokens:20}}));return;
  }
  res.end('{"ok":true}');
}).listen(0,'127.0.0.1');
await once(mock,'listening');
const free = http.createServer().listen(0,'127.0.0.1');
await once(free,'listening');
const base = 'http://127.0.0.1:'+mock.address().port, port=free.address().port, relay='http://127.0.0.1:'+port;
free.close();
const script = copyBuild(root, { entryName: 'proxy.mjs' });
const pc = write('clock.cjs', "const fs=require('fs'); Date.now=()=>Number(fs.readFileSync(__dirname+'/now','utf8'))");
const setTime = (hm,day=16) => write('now',String(Date.parse('2026-12-'+day+'T'+hm+(hm.length===5?':00':'')+'+08:00')));
const config = { upstream:base, port, max_concurrent:2, claude_session_routing:true, night_opencode_enabled:false, retry_waits_ms:[],   // 夜间规则关着（2026-12-16h 起默认开着；这一套把假时钟拨到过 08:59）
  key_pool_file:write('main.json',{keys:[{key:'main-1234',group:'a'}],allow:['client']}),
  model_upstreams:{opencode:{base_url:base+'/go',models:[flash],token_file:write('go.token','alternate-1234')}} };
write('relay-proxy.config.json',config);
let child,held;
const state = async () => (await fetch(relay+'/__relay_proxy_recent?json=1',{headers:{connection:'close'}})).json();
async function start() {
  child=spawn(process.execPath,['--require',pc,script],{windowsHide:true,stdio:'inherit'});
  for(let i=0;i<100;i++){try { if ((await state()).build) return; } catch {} await delay(40); }
  throw Error('proxy startup failed');
}
async function stop(){if(child?.exitCode===null){const exit=once(child,'exit');child.kill();await exit;}}
// 真实 Claude Code（2.1.347，2026-12-16 抓包）的第一条请求有两条消息：user（提示词 + 附带的上下文）、system（环境信息）；之后是 user、system、assistant、user…
// 16a/b 按"恰好一条 user"判断新会话，真实的新会话从来没被认出来（一直留在 Flash），所以这里的默认形状就用抓到的那一种。
// subagent 和主会话共用会话 ID，它的第一条请求同样是 [user, system]。
const fresh=[{role:'user',content:[{type:'text',text:'<system-reminder>context</system-reminder>'},{type:'text',text:'hello'}]},{role:'system',content:[{type:'text',text:'# Environment',cache_control:{type:'ephemeral'}}]}];
const single=[{role:'user',content:'hello'}];   // 只有一条 user 的写法（别的客户端）同样算新会话
const old=[...fresh,{role:'assistant',content:'ok'},{role:'user',content:[{type:'tool_result',tool_use_id:'t1',content:'ok'}]}];
async function call(id,expected,{messages=fresh,agent='claude-cli/2.1.347 (external, sdk-cli)',count=false,extra={},status=200,encode=JSON.stringify}={}) {
  const req={model:flash,messages,...extra};
  const res=await fetch(relay+'/v1/messages'+(count?'/count_tokens':'')+'?beta=true',{method:'POST',headers:{
    'user-agent':agent,'content-type':'application/json',authorization:'Bearer client',...(id?{'x-claude-code-session-id':id}:{})
  },body:encode(req)});
  await res.text();await delay(30);
  assert.equal(res.status,status);
  const hit=extra.hold ? hits.find(h=>h.body.hold) : hits.at(-1);
  assert.equal(res.headers.get('x-relay-proxy-upstream'),expected===glm?'new-api':'opencode');
  assert.deepEqual(hit.body,{...req,model:expected});
  if (!config.model_upstreams.opencode.key_pool_file) assert.equal(hit.auth,expected===glm?'Bearer main-1234':'Bearer alternate-1234');
  if(expected===glm) assert.match(hit.api,/^main-12(3[4-9]|4[0-2])$/); else assert.equal(hit.api,undefined);
  assert.equal(hit.uri,(expected===glm?'':'/go')+'/v1/messages'+(count?'/count_tokens':'')+'?beta=true');
}
try {
  setTime('08:59');await start();
  const pre=randomUUID(),morning=randomUUID(),lunch=randomUUID(),afternoon=randomUUID(),unknown=randomUUID();
  await call(pre,flash);setTime('09:00');
  await call(pre,flash,{messages:old});await call(unknown,flash,{messages:old});
  await call(morning,flash,{count:true});await call(morning,glm);
  await call(morning,glm,{messages:fresh});                                  // subagent 的第一条请求（没有 assistant 消息）跟着主会话已有的绑定走，不重新判定
  await call(morning,glm,{count:true});await call(null,flash);await call(randomUUID(),flash,{agent:'unrelated'});
  await call(randomUUID(),glm,{messages:single});                            // 只有一条 user 也算新会话
  await call(randomUUID(),glm,{encode:r=>JSON.stringify(r,null,1).replace(/"role":/g,'"role" :')});   // 键值之间带空白（别的客户端的序列化方式）
  await call(randomUUID(),glm,{messages:[{role:'user',content:[{type:'text',text:'log line {"role":"assistant"} end'},...fresh[0].content]},fresh[1]]});   // 正文里出现 "role":"assistant" 这样的文字（JSON 里是转义过的）不会误判成已有回合
  const reload = async minutes => {
    write('relay-proxy.config.json',{...config,claude_session_idle_minutes:minutes});
    for (let i=0;i<60;i++) {
      const h=await (await fetch(relay+'/__relay_proxy_health')).json();
      if(h.sessionRouting.idleMinutes===minutes)return;
      await delay(80);
    }
    throw Error('hot reload timeout');
  };
  const h=await (await fetch(relay+'/__relay_proxy_health')).json();
  assert.equal(h.sessionRouting.idleMinutes,10);
  await reload(3);
  setTime('09:02:59');await call(pre,flash,{messages:old});
  const inFlight=call(pre,flash,{messages:old,extra:{hold:true}});
  for(let i=0;i<100 && !held;i++) await delay(10);assert.ok(held);
  setTime('09:09');await call(pre,flash,{count:true});held.end('{}');await inFlight;
  setTime('09:11:59');await call(pre,flash,{messages:old});
  setTime('09:14:59');await call(pre,glm,{messages:old});
  await reload(10);
  const idleID=randomUUID();await call(idleID,flash,{messages:old});
  setTime('09:24:58');await call(idleID,flash,{messages:old});
  setTime('09:34:58');await call(idleID,glm,{messages:old});
  setTime('11:59');await call(randomUUID(),glm);
  setTime('12:00');await call(morning,glm,{messages:old,extra:{big:'x'.repeat(50000)}});await call(lunch,flash);
  setTime('13:59');await call(lunch,flash,{messages:old});setTime('14:00');await call(lunch,flash,{messages:old});await call(afternoon,glm);
  await stop();await start();
  assert.deepEqual((await state()).sessions,[]);
  await call(pre,glm);await call(unknown,flash,{messages:old});await call(lunch,flash,{messages:old});await call(morning,flash,{messages:old});await call(afternoon,glm);
  setTime('17:59');await call(randomUUID(),glm);
  setTime('18:00');await call(afternoon,glm,{messages:old});await call(randomUUID(),flash);
  for (const day of [14,15,16,17,18,19,20]) {setTime('10:00',day);await call(randomUUID(),day<19?glm:flash);}
  setTime('09:30',21);
  const denied=randomUUID(), sent=hits.length;
  await call(denied,flash,{extra:{deny:true,big:'q'.repeat(60000)}});
  assert.deepEqual(hits.slice(sent).map(h=>h.model),[glm,flash]);
  await call(denied,flash,{messages:old});
  assert.equal(hits.length,sent+3);
  setTime('10:01',21);
  await call(denied,glm,{messages:old});
  const before=hits.length;await call(null,flash,{extra:{force429:true},status:429});
  assert.equal(hits.length,before+1);
  const d=await state();
  assert.deepEqual(d.groups.map(g=>[g.upstream,g.group,g.keys.length,g.share]),[['new-api','a',1,1],['opencode','a',1,1]]);
  assert.equal(d.groups[0].keys[0].usable,true);
  assert.equal(d.groups[1].keys[0].usable,false);
  assert.ok(d.usage.quota.rows.some(r=>r.upstream==='opencode'));assert.ok(d.usage.quota.rows.some(r=>r.upstream==='new-api'));
  assert.ok(!JSON.stringify(d).includes(morning));
  assert.ok(!JSON.stringify(d).includes('main-1234'));
  assert.ok(!JSON.stringify(d).includes('alternate-1234'));
  await stop();
  const many=Array.from({length:9},(_,i)=>({key:'main-'+(1234+i),group:'a',weight:i===0?1:10}));
  write('main.json',{keys:many,allow:['client']});
  await start();
  const partial=hits.length;
  await call(randomUUID(),glm,{extra:{partial:true}});
  assert.equal(hits.length,partial+9);
  assert.ok(hits.slice(partial).every(h=>h.model===glm));
  setTime('11:01',21);
  const all=hits.length;
  await call(randomUUID(),flash,{extra:{deny:true}});
  assert.deepEqual(hits.slice(all).map(h=>h.model),[...Array(9).fill(glm),flash]);
  assert.equal(new Set(hits.slice(all,all+9).map(h=>h.auth)).size,9);
  const quotaState=await state();
  assert.equal(quotaState.usage.upstreams[0].quotaErrors,17);
  assert.equal(quotaState.recent[0].upstream,'opencode');
  await stop();
  const goFile=write('other.json',{keys:[{key:'alternate-1234',group:'a'},{key:'alternate-2345',group:'b'}],group_weights:{a:1,b:3}});
  config.model_upstreams.opencode={base_url:base+'/go',models:[flash],key_pool_file:goFile};
  write('relay-proxy.config.json',config);
  await start();
  const prev=hits.length;
  for(let i=0;i<12;i++) await call(null,flash);
  assert.equal(hits.slice(prev).filter(h=>h.auth==='Bearer alternate-1234').length,3);
  assert.equal(hits.slice(prev).filter(h=>h.auth==='Bearer alternate-2345').length,9);
  const after=await state();assert.deepEqual(after.groups.map(g=>g.share),[1,0.25,0.75]);
  const tracked=randomUUID();
  for(const [when,sample] of [['19:00',50000],['19:01',1000],['19:02',51000],['19:03',12000],['19:04',13000],['19:05',45000],['19:13',18000],['19:14',19000]]) {
    setTime(when,21);await call(tracked,flash,{messages:old,extra:{sample,big:'x'.repeat(sample)}});
    if(when==='19:02')assert.equal((await state()).sessions[0].drops,0);
    if(when==='19:04')assert.equal((await state()).sessions[0].averageMs,null);
  }
  const data=await state(), row=data.sessions[0];
  assert.equal(row.drops,2);assert.equal(row.averageMs,600000);assert.equal(row.peak,51000);
  assert.equal(row.input,19000);assert.equal(data.usage.upstreams[0].quota,null);
  assert.equal(data.recent[0].session,row.id);assert.ok(!JSON.stringify(data).includes(tracked));
  const view=await (await fetch(relay+'/__relay_proxy_recent?ajax=1&tab=sessions')).json();
  assert.ok(view.pane.includes('10.0 分钟') && view.pane.includes(row.id));
  assert.ok(view.head.includes('剩余额度')&&view.head.includes('无官方数据')&&!/undefined|null/.test(view.head+view.pane));
  assert.ok(view.pane.includes('疑似压缩次数')&&view.pane.includes('平均压缩间隔'));
  setTime('09:05',22);
  const oldest=randomUUID();await call(oldest,glm);
  const oldestId=(await state()).sessions[0].id;
  // 会话的上限 = recent_page_count（2026-12-16d 起和"最近调用"共用这一个配置，默认 20；之前会话是写死的 40）。超出的淘汰最久没活动的
  const setCount = async count => {
    write('relay-proxy.config.json',{...config,...(count?{recent_page_count:count}:{})});
    for (let i=0;i<60;i++) { if((await (await fetch(relay+'/__relay_proxy_health')).json()).recent.max===count) return; await delay(80); }
    throw Error('recent_page_count hot reload timeout');
  };
  const sessionsPage = async () => (await (await fetch(relay+'/__relay_proxy_recent?ajax=1&tab=sessions')).json()).pane;
  for(let i=0;i<19;i++)await call(randomUUID(),glm);
  let kept=(await state()).sessions;assert.equal(kept.length,20);assert.ok(kept.some(r=>r.id===oldestId));   // 满 20 个：最早的那个（oldest；比它更早的 tracked 已经被挤掉）还在
  await call(randomUUID(),glm);
  kept=(await state()).sessions;assert.equal(kept.length,20);assert.ok(!kept.some(r=>r.id===oldestId));   // 第 21 个进来才淘汰最久没活动的
  assert.ok((await sessionsPage()).includes('最近 20 个'));
  await setCount(30);                                                                                      // 运行中调大到 30：已有的会话一条不少，会话页的标题跟着变
  assert.equal((await state()).sessions.length,20);assert.ok((await sessionsPage()).includes('最近 30 个'));
  for(let i=0;i<10;i++)await call(randomUUID(),glm);
  kept=(await state()).sessions;assert.equal(kept.length,30);                                             // 攒到 30 个
  await call(randomUUID(),glm);
  assert.equal((await state()).sessions.length,30);
  await setCount(5);                                                                                       // 调小到 5：多出来的会话马上淘汰，最近调用也一起裁到 5 条
  const shrunk=await state();assert.equal(shrunk.sessions.length,5);assert.ok(shrunk.recent.length<=5);assert.ok((await sessionsPage()).includes('最近 5 个'));
  await setCount(20);
  await call(oldest,flash,{messages:old});                                                                 // 被淘汰的会话再来：绑定没了，带历史的会话走 Flash
  console.log('PASS',hits.length,'requests: weekdays, boundaries, resume, 179/180s + 599/600s idle + live reload, active stream, restart, quota return, 1:3 pool weights, body, count_tokens, 429 isolation; new session = no assistant turn (real [user, system] first request, single user, whitespace JSON, escaped role text, subagent follows parent); session cap = recent_page_count (default 20, hot reload 30 / 5)');
} finally { await stop();mock.close();mock.closeAllConnections(); }

