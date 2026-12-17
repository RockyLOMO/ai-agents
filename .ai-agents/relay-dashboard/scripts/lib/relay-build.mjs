// relay-build.mjs — 一份 build 有哪些文件、怎么复制。测试、镜像、部署检查脚本共用这一份，不在各处维护模块清单。
// 规则只有一条：build = 入口 relay-retry-proxy.mjs + core\ 目录下的全部 *.mjs（按文件名排序）。入口通过相对路径 import ./core/*.mjs，
// 所以复制时必须连同 core\ 一起、保持相对位置；只复制入口的脚本会让代理起不来。旧的单文件 build（2026-12-16h 及更早）没有 core\，照样适用。
// 和 lib\relay-build.ps1 是同一个规则（PowerShell 套件用那一份）；两边的清单由 test_routing_core.mjs 的 R20 / R22 核对。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const ENTRY = 'relay-retry-proxy.mjs';
export const BUILD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'relay-dashboard');   // 开发母本所在的目录（仓库里的 relay-dashboard\）：lib → scripts → relay-dashboard → .ai-agents → 仓库根
export const BUILD_RE = /^const BUILD = '([^']+)';/m;            // 入口里的版本号（页面换版重载、测试断言都认它）

// 这一份 build 的文件清单（相对路径）：入口在前，core\*.mjs 在后
export function buildFiles(dir = BUILD_DIR) {
  const out = [], core = path.join(dir, 'core');
  if (fs.existsSync(core)) for (const f of fs.readdirSync(core).sort()) if (f.endsWith('.mjs')) out.push('core/' + f);
  return [ENTRY, ...out];
}

// 版本号：从入口文件里读
export function buildOf(from = BUILD_DIR) {
  const m = BUILD_RE.exec(fs.readFileSync(path.join(from, ENTRY), 'utf8'));
  if (!m) throw Error('入口里找不到 const BUILD：' + path.join(from, ENTRY));
  return m[1];
}

// 复制一份 build 到 toDir：入口存成 entryName（测试副本常改名叫 proxy.mjs），core\ 原样放到 toDir\core\。
// from 里已经是一份副本、入口改过名的话用 srcEntry 指明它的名字；patch(text, relPath) 可以改写每个文件的内容（测试把上游网址、时钟指到假上游）。返回入口的完整路径
export function copyBuild(toDir, { from = BUILD_DIR, entryName = ENTRY, srcEntry = ENTRY, patch } = {}) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const rel of buildFiles(from)) {
    const src = path.join(from, rel === ENTRY ? srcEntry : rel), dst = path.join(toDir, rel === ENTRY ? entryName : rel);
    let text = fs.readFileSync(src, 'utf8');
    if (patch) text = patch(text, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, text);
  }
  return path.join(toDir, entryName);
}

// 这一份 build 的清单和哈希：[{ file, bytes, sha256 }]（发布前核对"入口和 core 是同一个版本"用；入口的哈希就是这一版的 build 哈希）
export function buildManifest(dir = BUILD_DIR) {
  return buildFiles(dir).map(file => {
    const buf = fs.readFileSync(path.join(dir, file));
    return { file, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex').toUpperCase() };
  });
}
// 清单文件 manifest.json 的内容：{ build, files: [...] }（部署模板核对暂存的新版本用这一种；入口的 sha256 就是这一版的 build 哈希）
export function manifestDoc(dir = BUILD_DIR) { return { build: buildOf(dir), files: buildManifest(dir) }; }
// 核对一份复制出来的 build 和清单一致（每个文件都在、哈希相同；core\ 里没有清单以外的文件）。返回第一条不符的说明，null = 一致
export function verifyBuild(dir, manifest) {
  const have = buildFiles(dir), want = manifest.map(m => m.file);
  if (have.length !== want.length || have.some((f, i) => f !== want[i])) return `文件清单不一致：有 ${have.join(', ')}，应为 ${want.join(', ')}`;
  for (const m of manifest) {
    const buf = fs.readFileSync(path.join(dir, m.file));
    if (buf.length !== m.bytes || createHash('sha256').update(buf).digest('hex').toUpperCase() !== m.sha256) return m.file + ' 的内容 和清单不一致';
  }
  return null;
}

// 命令行：node relay-build.mjs list|build|manifest|manifestdoc [目录]（给别的脚本 / 人工核对用）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2), dir = arg ? path.resolve(arg) : BUILD_DIR;
  if (cmd === 'list') console.log(buildFiles(dir).join('\n'));
  else if (cmd === 'build') console.log(buildOf(dir));
  else if (cmd === 'manifest') console.log(JSON.stringify(buildManifest(dir), null, 1));
  else if (cmd === 'manifestdoc') console.log(JSON.stringify(manifestDoc(dir), null, 1));
  else { console.error('用法：node relay-build.mjs list|build|manifest|manifestdoc [build 目录]'); process.exitCode = 2; }
}
