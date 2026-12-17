# -*- coding: utf-8 -*-
"""gen_review.py — 审查题生成器：从「带缺陷标记的代码草稿」生成给模型看的代码和判分用的缺陷表。

用法:
  python gen_review.py <草稿文件> <任务目录> <keys.json>

草稿约定：缺陷所在行的行尾写标记 `// [B1]`（Java）或 `# [B1]`（Python）。同一个标记可以出现在多行：
第一处是缺陷主行（line），其余是「报在这一行也算定位对」的备选行（also）。
keys.json：{"B1": {"id": "...", "desc": "...", "keys": ["关键词", "..."]}, ...}
产出：任务目录下 code.java / code.py（去掉标记）和 bugs.json。行号由脚本按最终代码计算，避免手数出错。"""
import io
import json
import os
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
draft, out_dir, keys_path = sys.argv[1], sys.argv[2], sys.argv[3]
keys = json.load(io.open(keys_path, encoding="utf-8"))
lines = io.open(draft, encoding="utf-8").read().replace("\r\n", "\n").split("\n")
while lines and not lines[-1].strip():
    lines.pop()
MARK_RE = re.compile(r"\s*(?://|#)\s*\[(B\d+[a-z]?)\]\s*$")
out, where = [], {}
for i, line in enumerate(lines, 1):
    m = MARK_RE.search(line)
    if m:
        where.setdefault(m.group(1), []).append(i)
        line = line[:m.start()].rstrip()
    elif re.search(r"\[B\d+[a-z]?\]", line):
        raise SystemExit("第 %d 行的标记格式不对，应写成行尾的 // [B1] 或 # [B1]：%s" % (i, line.strip()))
    out.append(line)
ext = "java" if draft.endswith(".java") else "py"
io.open(os.path.join(out_dir, "code." + ext), "w", encoding="utf-8", newline="\n").write("\n".join(out) + "\n")
bugs, used = [], set()
for tag in sorted(where, key=lambda t: (int(re.sub(r"\D", "", t)), t)):
    if tag not in keys:
        raise SystemExit("草稿里有标记 %s，但 keys.json 没有它的说明" % tag)
    ln = where[tag]
    bugs.append({"id": keys[tag].get("id", tag), "line": ln[0], "also": ln[1:], "desc": keys[tag]["desc"],
                 "keys": keys[tag]["keys"]})
    used.add(tag)
missing = [t for t in keys if t not in where]
io.open(os.path.join(out_dir, "bugs.json"), "w", encoding="utf-8", newline="\n").write(
    json.dumps(bugs, ensure_ascii=False, indent=2) + "\n")
print("%s：%d 行代码，%d 处缺陷 → %s" % (os.path.basename(out_dir), len(out), len(bugs), os.path.join(out_dir, "bugs.json")))
for b in bugs:
    print("  %-28s 主行 %3d%s  %s" % (b["id"], b["line"], ("（备选 %s）" % b["also"]) if b["also"] else "",
                                   out[b["line"] - 1].strip()[:70]))
if missing:
    print("  注意：keys.json 里有但草稿里没标的：%s" % missing)
# 行距自检：主行两两之间至少隔 2 行，避免 ±1 行的容差串到相邻缺陷上
prim = sorted(b["line"] for b in bugs)
close = [(a, b) for a, b in zip(prim, prim[1:]) if b - a < 3]
if close:
    print("  注意：以下缺陷的主行相距不到 3 行，定位容差 ±1 行时可能串：%s" % close)
