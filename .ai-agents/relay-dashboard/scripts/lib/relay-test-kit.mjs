// relay-test-kit.mjs — 各套测试共用的夹具。全部是本地实例 + 假凭据：不连真实服务，不调用任何生产 key。
// 这里只放"每套都要重写一遍"的那几样：临时目录、假上游、起停代理副本、等它就绪、代理进程里的假时钟、管理端点的 Basic Auth、
// 常见的请求体 / SSE 事件。各套自己的场景（上游怎么回错、断言什么）还是写在各套里。
//   管理端点（health、recent、json / ajax / settings、force、note、save、reset）2026-12-17 起一律要 Basic Auth，没有"本机直连不用口令"：
//   代理配置里写 adminConfig()，请求带 ADMIN_AUTH；老套件里零散的 fetch(...) 用 withAdminAuth() 统一补上口令（调用处自己写了 authorization 的不动）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { copyBuild } from './relay-build.mjs';       // 复制代理 build（入口 + core\）：各套共用的一份方法

// ---- 管理口令 ----
export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
export const ADMIN_USER = 'admin', ADMIN_PASS = 'kit-pass-2026';
export const ADMIN_AUTH = 'Basic ' + Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64');
export const basicAuth = (user, pass) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
// 代理配置里和管理口令有关的两项：用户名、sha256("用户名:口令")
export const adminConfig = (user = ADMIN_USER, pass = ADMIN_PASS) => ({ recent_page_user: user, recent_page_pass_sha256: sha256(`${user}:${pass}`) });
// 让这个套件里原来的 fetch(...) 自动带上管理口令。只管网址里有 /__relay_proxy 的请求；调用处自己写了 authorization 的不动（测错口令 / 不带口令的用例）。
// 返回撤掉它的函数
export function withAdminAuth(auth = ADMIN_AUTH) {
  const raw = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const h = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const has = h instanceof Headers ? h.has('authorization') : Array.isArray(h) ? h.some(([k]) => k.toLowerCase() === 'authorization') : !!(h && Object.keys(h).some(k => k.toLowerCase() === 'authorization'));
    if (!/__relay_proxy/.test(url) || has) return raw(input, init);
    return raw(input, { ...init, headers: h instanceof Headers ? Object.fromEntries([...h].concat([['authorization', auth]])) : { ...h, authorization: auth } });
  };
  return () => { globalThis.fetch = raw; };
}

// ---- 量内存用：强制 GC（2026-12-17e）----
// 代理副本多一个 /__relay_proxy_gc：强制 GC 两遍之后回 process.memoryUsage()（实现见 lib\gc-hook.cjs，只在测试里用 --require 加载，产品代码里没有这个端点）。
// args 交给 startProxy 的 args；gc(relay) 取一次数
export const gcHook = dir => {
  const file = path.join(dir, 'gc-hook.cjs');
  fs.copyFileSync(new URL('./gc-hook.cjs', import.meta.url), file);
  return { args: ['--expose-gc', '--require', file], gc: async relay => (await fetch(relay + '/__relay_proxy_gc', { headers: { connection: 'close' } })).json() };
};

// ---- 临时目录 ----
// %TEMP%\ai\<当天 YYYYMMDD>\<名字>\run-xxxxxx（环境变量 RELAY_TEST_DIR 可以把"当天"那一层换成别的目录）
export function tempRoot(name) {
  const d = new Date(), day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const root = path.join(process.env.RELAY_TEST_DIR || path.join(os.tmpdir(), 'ai', day), name);
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'run-'));
}
// 目录里的 write(file, data)：对象先 JSON 序列化；先写 .tmp 再改名，代理不会读到写了一半的配置。返回完整路径
export const writer = dir => {
  const write = (file, data) => {
    const p = path.isAbsolute(file) ? file : path.join(dir, file), text = typeof data === 'string' ? data : JSON.stringify(data);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p + '.tmp', text); fs.renameSync(p + '.tmp', p);
    return p;
  };
  return write;
};
// 一个空目录 + 一份代理 build 的副本（入口默认存成 proxy.mjs）+ write。patch(text, relPath) 同 copyBuild
export function sandbox(name, { entryName = 'proxy.mjs', patch } = {}) {
  const dir = tempRoot(name), write = writer(dir), script = copyBuild(dir, { entryName, patch });
  return { dir, write, script, rm: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// ---- 假上游 ----
// 在 127.0.0.1 的随机端口上起一个 http 服务 → { server, port, url, close }
export async function serve(handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port, url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
export async function freePort() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; s.close(); return p; }
// 假上游读完一个请求体：代理对大请求是 gzip 着发的，这里解开 → { raw, gz, text, json }（不是 JSON 的 json = null）
export async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks), gz = /gzip/i.test(String(req.headers['content-encoding'] || ''));
  const text = (gz ? zlib.gunzipSync(raw) : raw).toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
  return { raw, gz, text, json };
}
// 代理启动后在后台问每个 key 的分组 / 模型清单（请求头 x-relay-proxy-probe）：假上游一律回 {}
export const isProbe = req => !!req.headers['x-relay-proxy-probe'];
export const answerProbe = res => { res.end('{}'); };

// ---- 起停代理副本 ----
// 反复调用 fn，直到它返回真值（中途抛错当作"还没好"）；超时返回 false。定时器走真实时间，和代理进程里的假时钟无关
export async function waitUntil(fn, { timeoutMs = 8000, stepMs = 50 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* 还没好 */ }
    if (Date.now() > end) return false;
    await delay(stepMs);
  }
}
export const health = async (relay, auth = ADMIN_AUTH) => (await fetch(relay + '/__relay_proxy_health', { headers: { authorization: auth, connection: 'close' } })).json();
// 起一份代理副本：node [...args] script。out = 收集它的 stdout / stderr（排错用）。ready(relay) 默认等健康检查通过
export async function startProxy(script, relay, { args = [], ready, timeoutMs = 10000, stdio } = {}) {
  const out = [];
  const child = spawn(process.execPath, [...args, script], { windowsHide: true, stdio: stdio || ['ignore', 'pipe', 'pipe'] });
  if (!stdio) { child.stdout.on('data', d => out.push(String(d))); child.stderr.on('data', d => out.push(String(d))); }
  const proc = { child, out, exitCode: () => child.exitCode, text: () => out.join('').slice(-4000) };
  proc.stop = async () => { if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; } };
  const ok = ready ? await waitUntil(ready, { timeoutMs }) : !!(await waitUntil(async () => (await health(relay)).ok, { timeoutMs }));
  if (!ok) { const why = proc.text(); await proc.stop(); throw Error('proxy startup failed' + (why ? ':\n' + why : '')); }
  return proc;
}

// ---- 代理进程里的假时钟 ----
// 代理副本用 --require clock.cjs 启动：把 Date.now 换成"读 now 文件"，定时器（热加载、落盘、回探）照旧走真实时间。
// 文件正在改写 / 读出来是空的：沿用上一次读到的值；没有这个文件 = 真实时间（PowerShell 套件追加的那一段也是这个口径）。
// 套件这边用 set('23:04:59', 17) 拨时间（北京时间，固定 UTC+8，默认 2026-12-17 星期四）
export const fakeClock = write => {
  const file = write('clock.cjs', "const fs = require('fs'), real = Date.now.bind(Date); let last = 0;\nDate.now = () => { try { const v = Number(fs.readFileSync(__dirname + '/now', 'utf8')); if (v > 0) return (last = v); } catch { /* 文件正在改写：沿用上一次的 */ } return last || real(); };\n");
  const nowFile = path.join(path.dirname(file), 'now');   // 直接覆盖写、不走"先写 .tmp 再改名"：Windows 上目标文件正被代理读着的时候改名会 EPERM
  const set = (hm, day = 17, month = 12) => { const v = String(Date.parse(`2026-${month}-${String(day).padStart(2, '0')}T${hm}${hm.length === 5 ? ':00' : ''}+08:00`)); fs.writeFileSync(nowFile, v); return v; };
  return { file, args: ['--require', file], set };
};

// ---- 发请求 ----
// 以 Claude Code 的样子发一条 /v1/messages（count = count_tokens）。key = 客户端出示的凭证（默认 keys 文件 allow 里的 'client'）。
// 返回 { status, text, headers, json }；响应头 x-relay-proxy-upstream / x-relay-proxy-key / x-relay-proxy-model 说明这条请求最后是怎么发的
export async function call(relay, body, { session = '', agent = 'claude-cli/2.1.347 (external, cli)', key = 'client', count = false, headers = {}, raw } = {}) {
  const res = await fetch(relay + '/v1/messages' + (count ? '/count_tokens' : '') + '?beta=true', { method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'user-agent': agent, 'content-type': 'application/json', authorization: 'Bearer ' + key, ...(session ? { 'x-claude-code-session-id': session } : {}), ...headers }, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers, json: /^\s*\{/.test(text) && /json/.test(res.headers.get('content-type') || '') ? JSON.parse(text) : null };
}
export const sid = () => crypto.randomUUID();

// ---- SSE ----
// 一段 SSE 文本：参数是 [事件名, data]（data 是对象就序列化）
export const sse = (...events) => events.map(([ev, data]) => `event: ${ev}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
// 一条正常走完的流式应答：message_start（带输入用量）→ 一个文本块 → message_delta（带输出用量、stop_reason）→ message_stop
export const SSE_DONE = ({ input = 10, read = 0, output = 5, text = 'hi' } = {}) => sse(
  ['message_start', { type: 'message_start', message: { usage: { input_tokens: input, cache_read_input_tokens: read, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: output } }],
  ['message_stop', { type: 'message_stop' }]);

// ---- 请求体（Anthropic Messages 格式）----
export const text = t => ({ type: 'text', text: t });
// 真实 Claude Code 的第一条请求有两条消息：user（提示词 + 附带的上下文）、system（环境信息）；没有 assistant 回合 = 新会话（安全点）
export const FRESH = [{ role: 'user', content: [text('<system-reminder>context</system-reminder>'), text('hello')] }, { role: 'system', content: [{ ...text('# Environment'), cache_control: { type: 'ephemeral' } }] }];
export const SINGLE = [{ role: 'user', content: 'hello' }];               // 只有一条 user 的写法（别的客户端）
export const TOOL_USE = { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: 'a.txt' } };
export const TOOL_RESULT = { type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' };
// 工具循环进行中：最后一条是 tool_result（这一轮 assistant 的 tool_use 还没有后续）= 不是安全点
export const LOOP_OPEN = [...FRESH, { role: 'assistant', content: [TOOL_USE] }, { role: 'user', content: [TOOL_RESULT] }];
// 工具循环已经结束：tool_use / tool_result 之后 assistant 答完、用户又发了一句新的 = 安全点
export const LOOP_DONE = [...LOOP_OPEN, { role: 'assistant', content: [text('done')] }, { role: 'user', content: [text('next question')] }];
// 带签名推理块的历史（换模型时这一段能不能带过去要看目标的能力）
export const THINKING = { type: 'thinking', signature: 'sig-abc', thinking: 'let me think' };
export const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

// ---- 计数 ----
// 老套件的写法：n++ 一条算一个检查。eq / ok 断言失败时抛错（套件外面统一接住打印 FAIL）
export function tally() {
  const t = { n: 0 };
  t.ok = (cond, what) => { t.n++; assert.ok(cond, what); };
  t.eq = (a, b, what) => { t.n++; assert.deepStrictEqual(a, b, what); };
  return t;
}
