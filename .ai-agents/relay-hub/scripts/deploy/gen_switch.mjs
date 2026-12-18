// gen_switch.mjs — 生成某一次发布实际执行的切换脚本 = deploy-switch.tpl.ps1 原文（填好 __SH__）+ 两段追加：
//   1）pre-block（switch-pre.tpl.ps1）：插在 Stop 之前 —— 变量定义、SAVE_BEFORE_STOP 之后立刻留一份旧 build 状态文件的副本（v1）、
//      停之前复核线上还是交接过来的那个 build / 入口哈希、备份都在；不对就 SWITCH_END aborted，什么都不停。
//   2）guard（switch-guard.tpl.ps1）：接在 DONE 之后 —— 等新 build 起来并核对（健康检查的 build、JSON、计数不为负、管理页 200、
//      线上入口 = 暂存哈希、core 8 个文件、暂存文件没剩下）；不对就在同一份脚本里回滚到旧 build（Stop → 失败的文件留作 *.failed →
//      旧入口 / core 回位 → 原配置和状态副本回位 → Start），最后打 SWITCH_END ok | rolledback | rollback-failed。
// 模板本身一个字不改。两个 .tpl.ps1 和模板一样：只有 ASCII、一行一条语句、多行块后面空一行。
// 用法：node gen_switch.mjs <scripts 目录（deploy-switch.tpl.ps1 所在）> <输出文件> <参数 JSON 文件>
//   参数：{ sh, bk, wantBuild, oldBuild, oldHash, d?, kd?, port? } —— d / kd / port 只给本机沙箱试跑用（把线上目录、口令目录、6016 换掉）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const LIVE_D = 'D:\\relay-dashboard', LIVE_KD = 'D:\\home\\.envKeys\\relay-retry', LIVE_PORT = '6016';

export function genSwitch({ template, pre, guard, sh, bk, wantBuild, oldBuild, oldHash, d, kd, port }) {
  for (const [k, v] of Object.entries({ sh, bk, wantBuild, oldBuild, oldHash })) {
    if (typeof v !== 'string' || !v.length) throw new Error('gen_switch: missing ' + k);
    if (/[^\x00-\x7F]/.test(v) || /'/.test(v)) throw new Error('gen_switch: ' + k + ' must be ASCII without a single quote');
  }
  const fill = t => t.split('__SH__').join(sh).split('__BK__').join(bk).split('__WANT__').join(wantBuild).split('__OLDHASH__').join(oldHash).split('__OLD__').join(oldBuild);
  const lines = t => fill(t).replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const tpl = lines(template), preL = lines(pre), guardL = lines(guard);
  const at = tpl.findIndex(l => l.startsWith('$sw = [Diagnostics.Stopwatch]::StartNew()'));
  if (tpl.length < 20 || at < 0 || tpl[tpl.length - 1] !== '"DONE"') throw new Error('gen_switch: template anchors not found (Stopwatch line / final "DONE")');
  if (tpl.filter(l => l.startsWith('$sw = [Diagnostics.Stopwatch]')).length !== 1) throw new Error('gen_switch: Stopwatch anchor not unique');
  let out = [...tpl.slice(0, at), ...preL, ...tpl.slice(at), ...guardL].join('\n') + '\n';
  const left = out.match(/__(?:SH|BK|WANT|OLD|OLDHASH)__/);   // 只查自己的记号（模板里 curl -w 的 __STATUS__ 是它自己的分隔符）
  if (left) throw new Error('gen_switch: unfilled token left: ' + left[0]);
  if (/[^\x00-\x7F]/.test(out)) throw new Error('gen_switch: output must be ASCII');
  if (d || kd || port) {   // sandbox run: point everything at the sandbox and make sure nothing still names the live folder / port
    out = out.split(LIVE_D).join(d).split(LIVE_KD).join(kd).split(LIVE_PORT).join(port);
    for (const live of [LIVE_D, LIVE_KD, LIVE_PORT, 'D:\\relay-dashboard', 'D:\\home\\.envKeys']) if (out.includes(live)) throw new Error('gen_switch: output still names the live folder or port: ' + live);
  }
  return out.replace(/\n/g, '\r\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [scriptsDir, outFile, paramFile] = process.argv.slice(2);
  if (!scriptsDir || !outFile || !paramFile) throw new Error('usage: node gen_switch.mjs <scripts dir> <out file> <params json>');
  const read = f => fs.readFileSync(f, 'utf8');
  const params = JSON.parse(read(paramFile));
  const text = genSwitch({ template: read(path.join(scriptsDir, 'deploy-switch.tpl.ps1')), pre: read(path.join(here, 'switch-pre.tpl.ps1')), guard: read(path.join(here, 'switch-guard.tpl.ps1')), ...params });
  fs.writeFileSync(outFile, text, 'utf8');
  console.log('written ' + outFile + ' (' + Buffer.byteLength(text) + ' bytes, ' + text.split('\r\n').length + ' lines)');
}
