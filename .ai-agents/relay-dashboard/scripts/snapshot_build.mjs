// snapshot_build.mjs — 把一份 build（入口 + core\*.mjs）连同 SHA256 清单存成 builds\relay-retry-proxy.<build>\（发布前核对、回滚用）。
// 用法（在 scripts 下）: node snapshot_build.mjs [源目录（默认开发母本 relay-dashboard\）] [builds 目录（默认 .ai-agents/relay-dashboard/builds\）]
// 已经有一份内容相同的快照就跳过；内容不同（或者上次只写了一半）就整份重写。写完再按清单核对一遍。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_DIR, buildFiles, buildOf, copyBuild, manifestDoc, verifyBuild } from './lib/relay-build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = process.argv[2] ? path.resolve(process.argv[2]) : BUILD_DIR;
const buildsDir = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(here, '..', 'builds');
const build = buildOf(src);
const dir = path.join(buildsDir, 'relay-retry-proxy.' + build);
const same = fs.existsSync(dir) && verifyBuild(dir, manifestDoc(src).files) === null;
if (same) { console.log(`已经存在，内容一致：${dir}（${buildFiles(src).length} 个文件）`); process.exit(0); }
if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
copyBuild(dir, { from: src });
const doc = manifestDoc(dir);
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(doc, null, 1) + '\n');
const bad = verifyBuild(dir, doc.files);
if (bad) throw Error('快照核对失败：' + bad);
console.log(`已保存：${dir}  build=${doc.build}  文件 ${doc.files.length} 个  入口 sha256 前 16 位 ${doc.files[0].sha256.slice(0, 16)}`);
