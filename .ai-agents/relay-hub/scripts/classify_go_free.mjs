#!/usr/bin/env node
// Run on the relay host. The daemon owns the hourly timer, admission, proof cache and probe budget.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function classifyGoFree({ port = 6016, credentials, refresh = false, timeoutMs = 180000 }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const headers = { authorization: 'Basic ' + Buffer.from(credentials).toString('base64'), 'content-type': 'application/json' };
  const call = async (path, post = false) => {
    const res = await fetch('http://127.0.0.1:' + port + '/__relay_proxy_' + path, {
      headers, signal: deadline, redirect: 'error', ...(post ? { method: 'POST', body: '{}' } : {}),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + (res.status === 429 ? ' retry after ' + res.headers.get('retry-after') + 's' : ''));
    return res.json();
  };
  const read = async () => (await call('health')).routing.goFree;
  let gf = await read();
  if (!gf?.pools) throw new Error('Relay does not expose free pools');
  if (refresh) {
    if (!gf.enabled) throw new Error('Free pools are disabled');
    await call('recent?go_free_refresh=1', true);
    do {
      await sleep(500, undefined, { signal: deadline });
      gf = await read();
    } while (gf.refreshing);
    if (gf.lastErrorCode) throw new Error('Catalog refresh failed: ' + gf.lastErrorCode);
  }
  const { enabled, state, lastRefreshAt, nextRefreshAt, refreshMinutes, probeOnChange, probeUsed, probeLimit, pools, proxyModels, lastErrorCode } = gf;
  return { enabled, state, lastRefreshAt, nextRefreshAt, refreshMinutes, probeOnChange, probeUsed, probeLimit, pools, proxyModels, lastErrorCode };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.some(a => a !== '--refresh')) throw new Error('Usage: node classify_go_free.mjs [--refresh]');
    const port = Number(process.env.RELAY_PORT || 6016);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Invalid RELAY_PORT');
    const lines = readFileSync(process.env.RELAY_ADMIN_FILE || 'D:/home/.envKeys/relay-retry/recent-page-password.txt', 'utf8').split(/\r?\n/);
    const user = lines[2]?.match(/用户名：\s*(\S+)/)?.[1], pass = lines[3]?.match(/口令：\s*(\S+)/)?.[1];
    if (!user || !pass) throw new Error('Unexpected admin credential file format');
    const status = await classifyGoFree({ port, credentials: user + ':' + pass, refresh: args.includes('--refresh') });
    console.log(JSON.stringify(status, null, 2));
  } catch (err) {
    console.error(err.code || err.message);
    process.exitCode = 1;
  }
}
