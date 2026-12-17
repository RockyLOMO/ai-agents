# -*- coding: utf-8 -*-
"""review.py — 代码审查题的判分。题面给一段带行号的代码，模型输出 JSON 数组：
  [{"line": 行号, "code": "出问题的那一行代码原文", "issue": "问题说明", "fix": "怎么改"}]

一项回答要算「找到了某个缺陷」，需要同时满足：
  ① 说对了：issue / fix 里出现该缺陷关键词表（keys）里的任意一个；
  ② 定位对了，证据强度从高到低：code 与缺陷所在行的代码原文（去空白后）完全一致 3 分 > line 与缺陷行完全一致 2 分 >
     line 落在缺陷行 ±tol 以内 1 分（同一个缺陷可以有多个「报在这里也算对」的备选行）。
一项回答只能认领一个缺陷；证据强的先认领；一个缺陷只被认领一次。
之后剩下的回答项：指向已被认领缺陷的算重复上报，哪个缺陷都对不上的算误报。

得分是 F1：2 × 找到的缺陷数 ÷ (缺陷总数 + 回答项数)。漏报拉低它，误报和重复上报也拉低它。"""
import json
import re


def parse_findings(text):
    """从模型输出里取 JSON 数组；取不到返回 None。"""
    if not text:
        return None
    blocks = re.findall(r"```[ \t]*[A-Za-z0-9_+-]*[ \t]*\r?\n(.*?)```", text, re.S)
    cands = [b for b in blocks] + [text]
    for c in cands:
        s = c.strip()
        i, j = s.find("["), s.rfind("]")
        if i < 0 or j <= i:
            continue
        try:
            arr = json.loads(s[i:j + 1])
        except Exception:
            try:        # 容忍尾逗号之类的小毛病
                arr = json.loads(re.sub(r",\s*([\]}])", r"\1", s[i:j + 1]))
            except Exception:
                continue
        if isinstance(arr, list):
            return [x for x in arr if isinstance(x, dict)]
    return None


def _norm(s):
    return re.sub(r"\s+", "", s or "")


def _int(v):
    m = re.search(r"\d+", str(v if v is not None else ""))
    return int(m.group(0)) if m else None


def score(task, text):
    src_lines = task["code"].splitlines()
    bugs = task["bugs"]
    tol = int(task.get("line_tol", 1))
    found = parse_findings(text)
    out = {"n_bugs": len(bugs), "tp": 0, "fp": 0, "dup": 0, "missed": [], "score": 0.0, "n_findings": 0}
    if found is None:
        out["err"] = "输出不是合法的 JSON 数组"
        return out
    out["n_findings"] = len(found)
    if not bugs:
        return out
    cands = []                                  # (回答项, 缺陷, 证据强度)
    for fi, f in enumerate(found):
        issue = (str(f.get("issue", "")) + " " + str(f.get("fix", ""))).lower()
        ln = _int(f.get("line"))
        cq = _norm(str(f.get("code", "")))
        for bi, b in enumerate(bugs):
            keys = [k.lower() for k in b.get("keys") or []]
            if keys and not any(k in issue for k in keys):
                continue
            locs = [b["line"]] + list(b.get("also") or [])
            if len(cq) >= 6 and any(cq == _norm(src_lines[x - 1]) for x in locs):
                strength = 3
            elif ln is not None and any(ln == x for x in locs):
                strength = 2
            elif ln is not None and any(abs(ln - x) <= tol for x in locs):
                strength = 1
            else:
                continue
            cands.append((fi, bi, strength))
    cands.sort(key=lambda c: (-c[2], c[0], c[1]))
    hit, taken = {}, set()
    for fi, bi, _ in cands:
        if bi in hit or fi in taken:
            continue
        hit[bi] = fi
        taken.add(fi)
    points_to = {}
    for fi, bi, _ in cands:
        points_to.setdefault(fi, set()).add(bi)
    for fi in range(len(found)):
        if fi in taken:
            continue
        if points_to.get(fi):
            out["dup"] += 1
        else:
            out["fp"] += 1
    out["tp"] = len(hit)
    out["missed"] = [bugs[i].get("id", str(i + 1)) for i in range(len(bugs)) if i not in hit]
    out["score"] = round(2 * len(hit) / (len(bugs) + len(found)), 4)
    return out


def perfect_answer(task):
    """由缺陷表自动生成的满分答案（校准用）。"""
    lines = task["code"].splitlines()
    ans = []
    for b in task["bugs"]:
        keys = b.get("keys") or []
        ans.append({"line": b["line"], "code": lines[b["line"] - 1].strip(),
                    "issue": "缺陷：" + b.get("desc", "") + " " + keys[0] if keys else "缺陷", "fix": "按正确语义修改"})
    return ans


def shotgun_answer(task):
    """把每一行都报一遍、但什么都没说清的答案（校准用，必须 0 分）。"""
    return [{"line": i + 1, "code": ln.strip(), "issue": "这里有问题", "fix": "改一下"}
            for i, ln in enumerate(task["code"].splitlines())]


def audit(task, text):
    """给出人看的对照表：每个缺陷被哪一项回答认领、哪些回答是误报 / 重复（出题后核对关键词表用）。"""
    src_lines = task["code"].splitlines()
    r = score(task, text)
    found = parse_findings(text) or []
    return r, found
