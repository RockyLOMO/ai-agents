// add_group_notes.mjs — 给 keys.json 加上 group_notes（组的备注），其余内容一字不动。不打印任何 key。
// 用法: node add_group_notes.mjs [a=rocky b=hxj …]（默认 a=rocky b=hxj c=mse d=zy）
import fs from 'node:fs';
const file = 'D:/home/.envKeys/relay-retry/keys.json';
const notes = Object.fromEntries((process.argv.length > 2 ? process.argv.slice(2) : ['a=rocky', 'b=hxj', 'c=mse', 'd=zy']).map(x => x.split('=')));
const raw = fs.readFileSync(file, 'utf8');
const bom = raw.charCodeAt(0) === 0xfeff, text = bom ? raw.slice(1) : raw;
const eol = text.includes('\r\n') ? '\r\n' : '\n';
const o = JSON.parse(text);
const out = {};
for (const [k, v] of Object.entries(o)) { out[k] = v; if (k === 'group_weights') out.group_notes = { ...(o.group_notes || {}), ...notes }; }
if (!('group_notes' in out)) out.group_notes = { ...(o.group_notes || {}), ...notes };
const nl = text.endsWith(eol) ? eol : '';
let body = JSON.stringify(out, null, 2).replace(/\n/g, eol) + nl;
if (bom) body = '\ufeff' + body;
const check = JSON.parse(bom ? body.slice(1) : body);   // 写之前自己先解析一遍，并核对 key 数组没变
if (JSON.stringify(check.keys) !== JSON.stringify(o.keys) || JSON.stringify(check.allow) !== JSON.stringify(o.allow) || JSON.stringify(check.group_weights) !== JSON.stringify(o.group_weights)) throw new Error('keys / allow / group_weights changed - abort');
const oldStyle = JSON.stringify(o, null, 2).replace(/\n/g, eol) + nl;   // 原文件本身是不是"2 空格缩进"的标准写法？不是的话只报告，不覆盖
fs.writeFileSync(file, body);
console.log(`written: ${file}`);
console.log(`  bom=${bom} eol=${eol === '\r\n' ? 'CRLF' : 'LF'} trailingNewline=${!!nl} reformatted=${oldStyle !== (bom ? '\ufeff' + oldStyle : oldStyle)} bytes ${Buffer.byteLength(raw)} -> ${Buffer.byteLength(body)}`);
console.log('  top-level keys: ' + Object.keys(check).join(', '));
console.log('  group_notes: ' + JSON.stringify(check.group_notes));
console.log('  keys: ' + check.keys.length + ' (' + check.keys.map(k => `${k.group}:…${String(k.key).slice(-4)}`).join(' ') + ')');
