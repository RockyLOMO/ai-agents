// go-free-19b-kit.mjs — 19b 复查回归用的本地假上游 + 假时钟 + 独立代理副本夹具（只含假 key / 本地端口，不连真实服务）。
// 提供按 key 定制的目录响应、可控探针、可控业务响应（可挂起 / 断开 / 延迟）和管理端点操作，供 19b C-01～C-10 各套件复用。
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ADMIN_AUTH, adminConfig, call, fakeClock, freePort, readBody, serve, sid, startProxy, waitUntil, FRESH, sse,
} from './relay-test-kit.mjs';
import { ENTRY } from './relay-build.mjs';

export const GF_A = 'alpha-free', GF_B = 'bravo-free', GF_C = 'charlie-free', GF_D = 'delta-free';
export const GF_GLM = 'glm-5.4', GF_KIMI = 'kimi-k3', GF_FLASH = 'deepseek-v4.1-flash', GF_M4 = 'minimax-m4';
export const GF_Q = 'subq-savant-1.4-free', GF_V = 'go-free';

export function probeSse({ value = 5, name = 'report_sum', stopReason = 'tool_use', textOnly = false } = {}) {
  if (textOnly) {
    return sse(
      ['message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }],
      ['message_stop', { type: 'message_stop' }]);
  }
  return sse(
    ['message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name, id: 't', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ value }) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }]);
}

export const okSse = (model = 'm', text = 'ok') => sse(
  ['message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', model, usage: { input_tokens: 10, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }],
  ['message_stop', { type: 'message_stop' }]);

export function catalogItem(id, {
  price = 0, training = false, monthlyUsage = null, zdr = true, limit = null, caps = null, modalities = null, api = null, go = null, expiresAt = null,
} = {}) {
  const o = {
    id, type: 'chat',
    limit: { context: 4194304, output: 131072, ...(limit || {}) },
    cost: { text: { input: { price }, output: { price } } },
    go: { monthly_usage: monthlyUsage, training, zdr, ...(go || {}) },
    capabilities: { tool_call: true, reasoning: { supported: true }, structured_output: true, ...(caps || {}) },
  };
  if (modalities) o.modalities = modalities;
  if (api) o.api = api;
  if (expiresAt !== null) o.expires_at = expiresAt;
  return o;
}

export const publicFree = (id, { context = 4194304, output = 131072, image = false, tool = true, training = false, countTokens = true } = {}) => {
  const o = {
    id, type: 'chat', limit: { context, output },
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    go: { monthly_usage: null, training, zdr: false },
    capabilities: tool ? { tools: { supported: true }, reasoning: { supported: true }, structured_output: true, tool_choice: ['auto', 'none'], ...(countTokens ? { count_tokens: true } : {}) } : { tools: { supported: false }, reasoning: { supported: true }, structured_output: true, ...(countTokens ? { count_tokens: true } : {}) },
    modalities: { input: image ? ['text', 'image/png', 'image/jpeg', 'image/webp'] : ['text'], output: ['text'] },
    api: { responses: { capabilities: { tools: { choice: ['auto', 'none'] } } } },
  };
  return o;
};

const isProbeBody = b => !!(b && b.stream === true && ((!b.tools && b.messages?.[0]?.content === 'Reply with OK.') ||
  (Array.isArray(b.tools) && b.tools.length === 1 && b.tools[0]?.name === 'report_sum')));

export async function createGoFreeFixture(name = 'go-free-19b', { patchBuild = null } = {}) {
  const fx = { hits: [], probeHits: [], catalogHits: [], held: [], catalogStatus: 200, catalog: [], catalogByAuth: null, catalogDelayMs: 0,
    probeBehavior: null, behavior: null, defaultBehavior: null, proc: null, now: 0 };
  const upstream = await serve(async (req, res) => {
    if (req.headers['x-relay-proxy-probe']) { req.resume(); res.end('{}'); return; }
    if (req.method === 'GET' && req.url === '/inference/go/v1/models') {
      const auth = String(req.headers.authorization || '');
      fx.catalogHits.push({ auth, at: Date.now() });
      if (fx.catalogDelayMs) await delay(fx.catalogDelayMs);
      const per = fx.catalogByAuth && (typeof fx.catalogByAuth === 'function' ? await fx.catalogByAuth(auth) : fx.catalogByAuth[auth]);
      const status = per && per.status !== undefined ? per.status : fx.catalogStatus;
      const data = per && per.data !== undefined ? per.data : fx.catalog;
      if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(per?.body ?? { error: { message: 'catalog error' } })); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(typeof data === 'string' ? data : JSON.stringify({ object: 'list', data }));
      return;
    }
    if (req.method === 'GET' && req.url === '/inference/go/v1/usage') {
      const meter = { percent: 50, resetsAt: new Date(Date.now() + 3600e3).toISOString(), status: 'ok' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ usage: { rolling: meter, weekly: meter, monthly: meter } }));
      return;
    }
    let parsed;
    try { parsed = await readBody(req); } catch { return; }
    const body = parsed.json || {};
    const isGo = req.url.startsWith('/inference/go/anthropic/');
    const model = String(body.model || '');
    const auth = String(req.headers.authorization || '');
    if (isGo && isProbeBody(body)) {
      const ph = { auth, model, body, probeSession: req.headers['x-opencode-session'], url: req.url, at: Date.now() };
      fx.probeHits.push(ph);
      if (!fx.probeBehavior) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(body.tools ? probeSse() : okSse(model));
        return;
      }
      const r = await fx.probeBehavior(ph, { req, res });
      if (r === null) return;
      const status = r?.status ?? 200;
      if (r?.hang) { fx.held.push({ kind: 'probe', res, ...(r.release ? r : {}) }); return; }
      res.writeHead(status, { 'content-type': status === 200 ? 'text/event-stream' : 'application/json', ...r?.headers });
      res.end(status === 200 ? (r?.sse ?? (body.tools ? probeSse() : okSse(model))) : JSON.stringify(r?.body ?? { error: { message: 'probe failed' } }));
      return;
    }
    const hit = { site: isGo ? 'go' : 'main', model, auth, api: String(req.headers['x-api-key'] || ''), url: req.url, body, at: Date.now() };
    fx.hits.push(hit);
    const fn = fx.behavior || fx.defaultBehavior;
    if (fn) {
      const r = await fn(hit, { req, res, body, auth });
      if (r === null) return;
      if (r?.rawSseAbort) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n');
        await delay(20);
        res.destroy();
        return;
      }
      const rr = r || {};
      const status = rr.status ?? 200;
      const hdr = { 'content-type': rr.sse ? 'text/event-stream' : 'application/json', ...(rr.headers || {}) };
      res.writeHead(status, hdr);
      if (rr.sse !== undefined) res.end(rr.sse);
      else if (typeof rr.body === 'string') res.end(rr.body);
      else res.end(JSON.stringify(rr.body ?? { id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model, usage: { input_tokens: 10, output_tokens: 5 } }));
      return;
    }
    if (body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(okSse(model)); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model, usage: { input_tokens: 10, output_tokens: 5 } }));
  });
  fx.upstream = upstream;
  fx.patch = (text, rel) => {
    let s = text;
    if (rel === ENTRY || rel === 'core/go-free-pool.mjs') s = s.replaceAll('https://opencode.ai', upstream.url);
    if (rel === 'core/go-free-pool.mjs') s = s.replace('probeSpacingMs = PROBE_SPACING_MS', 'probeSpacingMs = 0');
    if (patchBuild) s = patchBuild(s, rel) ?? s;
    return s;
  };
  const { sandbox } = await import('./relay-test-kit.mjs');
  fx.sb = sandbox(name, { patch: fx.patch });
  fx.dir = fx.sb.dir;
  fx.write = fx.sb.write;
  fx.script = fx.sb.script;
  fx.port = await freePort();
  fx.relay = 'http://127.0.0.1:' + fx.port;
  fx.clock = fakeClock(fx.write);
  fx.setClock = (hm, day = 19) => { const v = fx.clock.set(hm, day); fx.now = Number(v); return v; };
  fx.setNowMs = ms => { fx.now = Number(ms); fs.writeFileSync(path.join(fx.sb.dir, 'now'), String(ms)); return fx.now; };
  fx.mainKeysFile = fx.write('main.json', { keys: [{ key: 'main-1111', group: 'a' }], allow: ['client'] });
  fx.goKeysFile = fx.write('go.json', { keys: [{ key: 'go-key-0001', group: 'a', account: 'ws1' }] });
  fx.persistFile = path.join(fx.sb.dir, 'state', 'state.json');
  const baseGoFree = { enabled: true, allow_training: true, probe_top: 4, probe_daily_limit: 100, refresh_minutes: 360, tiers: { [GF_A]: 91, [GF_B]: 71, [GF_C]: 61, [GF_D]: 51, [GF_Q]: 99 }, deny: [], pinned_ids: ['beam-contributor'], subscription_fallback: null };
  fx.defaults = () => ({
    host: '127.0.0.1', port: fx.port, upstream: upstream.url, max_concurrent: 0,
    night_opencode_enabled: false, claude_session_routing: false, retry_waits_ms: [10, 20],
    key_pool_file: fx.mainKeysFile, persist_file: fx.persistFile,
    model_upstreams: { opencode: { base_url: upstream.url + '/inference/go/anthropic', models: [GF_FLASH], key_pool_file: fx.goKeysFile, max_concurrent: 0 } },
    fallback_error_pattern: '1308|2056', fallbacks: { [GF_GLM]: [GF_V, GF_KIMI], [GF_KIMI]: [GF_GLM] },
    go_free: { ...baseGoFree, tiers: { ...baseGoFree.tiers } },
    ...adminConfig(),
  });
  fx.setKeys = ({ main, go } = {}) => {
    if (main) fx.mainKeysFile = fx.write('main.json', { keys: main, allow: ['client'] });
    if (go) fx.goKeysFile = fx.write('go.json', { keys: go });
  };
  fx.writeConfig = (over = {}) => {
    const base = fx.defaults();
    const cfg = { ...base, ...over, model_upstreams: { ...base.model_upstreams, ...(over.model_upstreams || {}) }, go_free: { ...base.go_free, ...(over.go_free || {}) } };
    if (over.model_upstreams?.opencode) cfg.model_upstreams.opencode = { ...base.model_upstreams.opencode, ...over.model_upstreams.opencode };
    fx.config = cfg;
    fx.write('relay-proxy.config.json', cfg);
    return cfg;
  };
  fx.boot = async ({ over = {}, waitEligible = null, ready = null } = {}) => {
    await fx.stop();
    fx.hits.length = 0; fx.probeHits.length = 0; fx.catalogHits.length = 0; fx.held.length = 0;
    fx.writeConfig(over);
    fx.proc = await startProxy(fx.script, fx.relay, { args: fx.clock.args, ready });
    if (waitEligible !== null) await fx.waitEligible(waitEligible);
    return fx.proc;
  };
  fx.stop = async () => { if (fx.proc) { const p = fx.proc; fx.proc = null; await p.stop(); } };
  fx.waitEligible = async (n = 1, timeoutMs = 12000) => {
    const ok = await waitUntil(async () => { const h = await fx.health(); const gf = h.routing?.goFree; return gf && gf.eligibleCount >= n && !gf.refreshing; }, { timeoutMs });
    if (!ok) throw Error('go-free 19b fixture not ready: ' + JSON.stringify((await fx.health()).routing?.goFree));
  };
  fx.health = async () => (await fetch(fx.relay + '/__relay_proxy_health', { headers: { authorization: ADMIN_AUTH, connection: 'close' } })).json();
  fx.manage = (q, { post = false, body } = {}) => fetch(fx.relay + '/__relay_proxy_recent?' + q, { method: post ? 'POST' : 'GET', headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' }, body: post ? JSON.stringify(body ?? {}) : undefined }).then(async r => ({ status: r.status, json: await r.json().catch(() => null), text: '' }));
  fx.state = async () => (await fetch(fx.relay + '/__relay_proxy_recent?json=1', { headers: { authorization: ADMIN_AUTH, connection: 'close' } })).json();
  fx.recent = async () => (await fx.state()).recent;
  fx.tele = async () => (await fx.state()).tele;
  fx.refresh = async ({ force = false } = {}) => {
    const before = (await fx.health()).routing?.goFree?.generation ?? 0;
    const r = await fx.manage('go_free_refresh=1', { post: true });
    if (!force && r.status !== 202) throw Error('manual refresh status ' + r.status + ' ' + JSON.stringify(r.json));
    if (r.status !== 202) return r;
    const ok = await waitUntil(async () => { const gf = (await fx.health()).routing?.goFree; return gf && gf.generation > before && !gf.refreshing; }, { timeoutMs: 12000 });
    if (!ok) throw Error('manual refresh timeout');
    return r;
  };
  fx.ask = async (model, { messages = FRESH, session = sid(), count = false, extra = {}, key = 'client', raw, headers = {}, maxTokens = 128 } = {}) => {
    const body = raw ? undefined : { model, max_tokens: maxTokens, messages, ...extra };
    const res = await call(fx.relay, body, { session, count, key, headers, raw });
    res.hits = fx.hits.map(h => (h.site === 'go' ? 'go/' : 'main/') + h.model);
    return res;
  };
  fx.resetHits = () => { fx.hits.length = 0; fx.probeHits.length = 0; fx.catalogHits.length = 0; };
  fx.seq = () => fx.hits.map(h => (h.site === 'go' ? 'go/' : 'main/') + h.model);
  fx.setCatalog = v => { fx.catalog = v; };
  fx.setCatalogByAuth = v => { fx.catalogByAuth = v; };
  fx.on = fn => { fx.behavior = fn; };
  fx.close = async () => { await fx.stop(); try { await upstream.close(); } catch { /* ignore */ } try { fx.sb.rm(); } catch { /* ignore */ } };
  return fx;
}
