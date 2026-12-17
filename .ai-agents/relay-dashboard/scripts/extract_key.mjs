// extract_key.mjs — 把汇总文档（D:\projs\ai-agents\relay-dashboard\private\relay-retry-key-pool.md）里已经记着的一把 key 按"末 4 位"取出来，写进一个临时文件，交给 newkey_probe.mjs 等脚本用。
// 这样复测一把给过的 key 时，key 不用再经过聊天或命令行。不打印 key（只打印长度和末 4 位）。
// 用法: node extract_key.mjs <末4位> <输出文件> [期望长度] [期望开头（sk- 之后的前几个字符，用来和用户发来的对一下）]
// 例子: node extract_key.mjs o0DB %TEMP%\ai\20261214\relay-newkey\key.txt 51 xbpa0w
import fs from 'node:fs';
const [tail = '', out = '', wantLen = '', wantHead = ''] = process.argv.slice(2);
if (!tail || !out) throw new Error('usage: extract_key.mjs <末4位> <输出文件> [期望长度] [期望开头]');
const doc = fs.readFileSync('D:/home/docs/relay-retry-key-pool.md', 'utf8');
const found = [...new Set(doc.match(new RegExp(`sk-[A-Za-z0-9]*${tail}(?![A-Za-z0-9])`, 'g')) || [])];
if (found.length !== 1) throw new Error(`expected exactly 1 key ending with …${tail} in the doc, found ${found.length}`);
const key = found[0];
if (wantLen && key.length !== Number(wantLen)) throw new Error(`length ${key.length} != expected ${wantLen}`);
if (wantHead && !key.startsWith('sk-' + wantHead)) throw new Error('prefix mismatch');
fs.writeFileSync(out, key);
console.log(`extracted: len=${key.length} tail=…${key.slice(-4)} -> ${out}`);
