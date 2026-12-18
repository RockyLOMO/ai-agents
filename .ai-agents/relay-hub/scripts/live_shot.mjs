// live_shot.mjs — 用无头 Edge 给线上的查询页面截一张图（口令从凭据文件读，经网址里的 userinfo 带上；不打印口令）。
// 用法: node live_shot.mjs <tab> <宽> <高> <输出 png>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const [tab = '', w = '1400', h = '900', out = ''] = process.argv.slice(2);
const lines = fs.readFileSync('D:/home/.envKeys/relay-retry/recent-page-password.txt', 'utf8').split(/\r?\n/);
const user = (lines[2].match(/用户名：\s*(\S+)/) || [])[1], pass = (lines[3].match(/口令：\s*(\S+)/) || [])[1];
if (!user || !pass || !out) throw new Error('usage / credential file format');
const url = `https://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@cloud.f-li.cn:6015/__relay_proxy_recent${tab ? '?tab=' + tab : ''}`;
const profile = path.join(os.tmpdir(), 'ai', 'relay-retry-proxy', 'dev', 'edge-cdp-profile-live');
const r = spawnSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${profile}`, `--screenshot=${out}`, `--window-size=${w},${h}`, '--virtual-time-budget=6000', url], { encoding: 'utf8', timeout: 60000 });
console.log('edge exit=' + r.status + ' file=' + out + ' bytes=' + (fs.existsSync(out) ? fs.statSync(out).size : 0));
