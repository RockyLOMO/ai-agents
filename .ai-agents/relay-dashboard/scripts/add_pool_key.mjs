// add_pool_key.mjs — 往 keys.json 的 keys 末尾追加一把 key（从文件读，不打印 key）；它的组还没有权重时给上权重，给了备注且这个组还没有备注时写上备注。
// 其余内容一字不动：原有的 key 一条不改、allow 不改、已有组的权重和备注不改。写之前先解析一遍核对这些。
// 用法: node add_pool_key.mjs <key 文件> <组> [组权重，默认 4] [备注，最长 20 个字]
// 例子: node add_pool_key.mjs %TEMP%\ai\20261214\relay-newkey\key.txt e 4 czc
//       （key 文件用 extract_key.mjs 从汇总文档里取，或者自己把 key 写进一个临时文件；不要把 key 放在命令行里。用完删掉。）
// 入池前先验证：见 新key与key池.md（newkey_probe.mjs，直连中转）。
import fs from 'node:fs';
const [keyFile = '', group = '', weight = '4', note = ''] = process.argv.slice(2);
if (!keyFile || !group) throw new Error('usage: add_pool_key.mjs <key 文件> <组> [组权重] [备注]');
const key = fs.readFileSync(keyFile, 'utf8').trim(), tail = key.slice(-4);
if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(key)) throw new Error('key 文件里不像一把 key');
if (!/^[A-Za-z]\w{0,9}$/.test(group)) throw new Error(`组名不对：${group}`);
const w = Math.floor(Number(weight));
if (!(w >= 1)) throw new Error(`组权重不对：${weight}`);
if (note.length > 20) throw new Error('备注最长 20 个字');
const file = process.env.RELAY_KEYS_FILE || 'D:/home/.envKeys/relay-retry/keys.json';   // 环境变量 RELAY_KEYS_FILE 只用来在副本上试跑
const raw = fs.readFileSync(file, 'utf8');
const bom = raw.charCodeAt(0) === 0xfeff, text = bom ? raw.slice(1) : raw;
const eol = text.includes('\r\n') ? '\r\n' : '\n';
const o = JSON.parse(text);
const at = o.keys.findIndex(k => k.key === key);
if (at >= 0) throw new Error(`这把 key（…${tail}）已经在池里了：#${at + 1}，组 ${o.keys[at].group}`);
if (o.allow && o.allow.includes(key)) throw new Error(`这把 key（…${tail}）已经在 allow 里`);
const n0 = o.keys.length, keys0 = JSON.stringify(o.keys), allow0 = JSON.stringify(o.allow), weights0 = { ...o.group_weights }, notes0 = { ...(o.group_notes || {}) };
const std = JSON.stringify(o, null, 2).replace(/\n/g, eol) + (text.endsWith(eol) ? eol : '');   // 原文件是不是"2 空格缩进"的标准写法
const tailNl = text.endsWith(eol) ? eol : '';
o.group_weights = o.group_weights || {};
const newWeight = o.group_weights[group] === undefined;            // 组已经有权重（组里已有 key）时不改
if (newWeight) o.group_weights[group] = w;
let newNote = false;
if (note) { o.group_notes = o.group_notes || {}; if (o.group_notes[group] === undefined) { o.group_notes[group] = note; newNote = true; } }
o.keys.push({ key, group });
let body = JSON.stringify(o, null, 2).replace(/\n/g, eol) + tailNl;
if (bom) body = '\ufeff' + body;
const c = JSON.parse(bom ? body.slice(1) : body);                  // 写之前自己先解析一遍，并核对只有该动的动了
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (c.keys.length !== n0 + 1 || !same(c.keys.slice(0, n0), JSON.parse(keys0)) || c.keys[n0].key !== key || c.keys[n0].group !== group) throw new Error('keys 不对 - 中止');
if (!same(c.allow, JSON.parse(allow0))) throw new Error('allow 变了 - 中止');
for (const [g, v] of Object.entries(weights0)) if (c.group_weights[g] !== v) throw new Error(`组 ${g} 的权重变了 - 中止`);
for (const [g, v] of Object.entries(notes0)) if (!c.group_notes || c.group_notes[g] !== v) throw new Error(`组 ${g} 的备注变了 - 中止`);
fs.writeFileSync(file, body);
const tails = c.keys.map(k => `${k.group}:…${String(k.key).slice(-4)}`).join(' ');
console.log(`written: ${file}`);
console.log(`  新 key = #${c.keys.length}（组 ${group}，…${tail}）${newWeight ? `；组 ${group} 的权重设为 ${w}` : `；组 ${group} 已有权重 ${c.group_weights[group]}，没改`}${note ? (newNote ? `；组 ${group} 的备注设为 ${note}` : `；组 ${group} 已有备注「${c.group_notes[group]}」，没改`) : ''}`);
console.log(`  bom=${bom} eol=${eol === '\r\n' ? 'CRLF' : 'LF'} trailingNewline=${!!tailNl} reformatted=${raw !== (bom ? '\ufeff' + std : std)} bytes ${Buffer.byteLength(raw)} -> ${Buffer.byteLength(body)}`);
console.log(`  top-level keys: ${Object.keys(c).join(', ')}`);
console.log(`  group_weights: ${JSON.stringify(c.group_weights)}`);
console.log(`  group_notes: ${JSON.stringify(c.group_notes || {})}`);
console.log(`  keys: ${c.keys.length} (${tails})  allow: ${c.allow.length}`);
