# -*- coding: utf-8 -*-
"""quality.py — 代码规范检查：通用红线（所有代码任务都查）+ 任务自带的结构规则（重构任务当用例计分）。
全部是可程序化判定的检查，不掺杂主观打分。"""
import ast
import json
import os
import re
import subprocess

from sandbox import strip_java

LONG_METHOD = 60          # 单个方法超过这个行数算「过长」
DEEP_NESTING = 5          # 嵌套深度超过这个数算「过深」
HIGH_COMPLEXITY = 30      # 圈复杂度超过这个数算「过高」
DUP_MIN_LINES = 4         # 连续这么多行「结构相同」就算重复代码块


# ---------------------------------------------------------------- Python 结构度量

def _py_nesting(node, depth, best):
    for child in ast.iter_child_nodes(node):
        d = depth
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue                         # 嵌套函数 / 类自己单独度量
        if isinstance(child, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.Match)):
            d = depth + 1
        best[0] = max(best[0], d)
        _py_nesting(child, d, best)


def py_metrics(src):
    """返回 {"syntax_error", "methods": [{name,line,lines,code_lines,complexity,nesting}], "unused_imports"}。"""
    out = {"syntax_error": None, "methods": [], "unused_imports": []}
    try:
        tree = ast.parse(src)
    except SyntaxError as e:
        out["syntax_error"] = "第 %s 行: %s" % (e.lineno, e.msg)
        return out
    lines = src.splitlines()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            seg = lines[node.lineno - 1:node.end_lineno]
            c, best = 1, [0]
            for sub in ast.walk(node):
                if isinstance(sub, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.IfExp)):
                    c += 1
                elif isinstance(sub, ast.BoolOp):
                    c += len(sub.values) - 1
                elif isinstance(sub, ast.comprehension):
                    c += 1 + len(sub.ifs)
                elif isinstance(sub, ast.Match):
                    c += len(sub.cases)
            _py_nesting(node, 0, best)
            body = getattr(node, "body", [])
            doc = 0
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
                    and isinstance(body[0].value.value, str):
                doc = sum(1 for ln in lines[body[0].lineno - 1:body[0].end_lineno] if ln.strip())
            out["methods"].append({"name": node.name, "line": node.lineno, "lines": node.end_lineno - node.lineno + 1,
                                   # 有效代码行 = 非空行 − docstring 行；通用红线「方法过长」按它算（任务自带的规则仍按总行数 lines）
                                   "code_lines": max(1, sum(1 for ln in seg if ln.strip()) - doc),
                                   "complexity": c, "nesting": best[0]})
    used = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            used.add(node.id)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                bind = a.asname or a.name.split(".")[0]
                if bind not in used:
                    out["unused_imports"].append("import %s%s" % (a.name, " as " + a.asname if a.asname else ""))
        elif isinstance(node, ast.ImportFrom):
            for a in node.names:
                if a.name != "*":
                    bind = a.asname or a.name
                    if bind not in used:
                        out["unused_imports"].append("from %s import %s" % (node.module, a.name))
    return out


def _py_main_guard_ids(tree):
    """`if __name__ == "__main__":` 块里所有节点的 id——这里的 print 不算调试残留。"""
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.If):
            t = node.test
            ok = (isinstance(t, ast.Compare) and isinstance(t.left, ast.Name) and t.left.id == "__name__"
                  and len(t.ops) == 1 and isinstance(t.ops[0], ast.Equal))
            if ok:
                for sub in ast.walk(node):
                    ids.add(id(sub))
    return ids


def _py_generic_issues(tree, m):
    issues = []
    for u in m["unused_imports"]:
        issues.append("未使用的导入：" + u)
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler):
            if node.type is None:
                issues.append("裸 except（第 %s 行）" % node.lineno)
            elif all(isinstance(b, ast.Pass) for b in node.body):
                nm = ast.unparse(node.type)
                if nm in ("Exception", "BaseException"):
                    issues.append("吞掉异常：%s 后直接 pass（第 %s 行）" % (nm, node.lineno))
        elif isinstance(node, ast.Compare):
            if any(isinstance(c, ast.Constant) and c.value is None for c in node.comparators) and any(
                    isinstance(o, (ast.Eq, ast.NotEq)) for o in node.ops):
                issues.append("用 == / != 和 None 比较（第 %s 行）" % node.lineno)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            defaults = list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]
            if any(isinstance(d, (ast.List, ast.Dict, ast.Set, ast.ListComp, ast.DictComp, ast.SetComp)) for d in defaults):
                issues.append("可变对象当默认参数（%s，第 %s 行）" % (node.name, node.lineno))
    guard = _py_main_guard_ids(tree)
    printed = [n.lineno for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
               and n.func.id == "print" and id(n) not in guard]
    if printed:
        issues.append("函数里留了 print 调试输出（第 %s 行）" % "、".join(map(str, sorted(printed)[:5])))
    for f in m["methods"]:
        if f["lines"] > LONG_METHOD and f.get("code_lines", f["lines"]) > LONG_METHOD:
            issues.append("方法过长：%s 有 %d 行有效代码（上限 %d）" % (f["name"], f.get("code_lines", f["lines"]), LONG_METHOD))
        if f["nesting"] > DEEP_NESTING:
            issues.append("嵌套过深：%s 深度 %d（上限 %d）" % (f["name"], f["nesting"], DEEP_NESTING))
        if f["complexity"] > HIGH_COMPLEXITY:
            issues.append("圈复杂度过高：%s 为 %d（上限 %d）" % (f["name"], f["complexity"], HIGH_COMPLEXITY))
    return issues


# ---------------------------------------------------------------- 对外入口

def py_quality(src):
    """Python 源码的通用规范检查，返回 (metrics, issues)。有语法错误时 issues 只有一条。"""
    m = py_metrics(src)
    if m["syntax_error"]:
        return m, ["语法错误：" + m["syntax_error"]]
    return m, _py_generic_issues(ast.parse(src), m)


def java_quality(src, warnings, build_dir, ast_check_dir):
    """Java 源码的通用规范检查，返回 (metrics, issues)。"""
    m = java_metrics(src, build_dir, ast_check_dir)
    src_lines = src.splitlines()
    for f in m.get("methods") or []:          # 有效代码行 = 方法范围内非空行（Javadoc 在方法范围之外，本来就不算）
        f["code_lines"] = sum(1 for ln in src_lines[f["line"] - 1:f["line"] - 1 + f["lines"]] if ln.strip())
    return m, java_generic_issues(src, m, warnings)


# ---------------------------------------------------------------- Java 结构度量

def java_metrics(src, build_dir, ast_check_dir):
    """用 AstCheck（已编译的受信工具）解析：{"parse_error","methods","unused_imports"}。它只解析不执行被查代码。"""
    os.makedirs(ast_check_dir, exist_ok=True)
    p = os.path.join(ast_check_dir, "AstCheckInput.java")
    with open(p, "w", encoding="utf-8") as f:
        f.write(src)
    try:
        r = subprocess.run(["java", "-Xmx512m", "-cp", build_dir, "AstCheck", p], capture_output=True, timeout=120)
        return json.loads(r.stdout.decode("utf-8", "replace").strip().splitlines()[-1])
    except Exception as e:            # noqa —— 解析器自己出问题时不要拖垮评测，按「量不出来」处理
        return {"parse_error": "AstCheck 失败: %r" % e, "methods": [], "unused_imports": []}


def java_generic_issues(src, m, warnings):
    code = strip_java(src)
    issues = []
    for w in sorted(set(warnings)):
        issues.append("编译警告：" + w)
    for u in m.get("unused_imports") or []:
        issues.append("未使用的导入：" + u)
    if re.search(r"\}\s*catch\s*\([^)]*\)\s*\{\s*\}", code):
        issues.append("空的 catch 块（吞掉异常）")
    if re.search(r"\.printStackTrace\s*\(", code):
        issues.append("printStackTrace()（应交给调用方或记日志）")
    if re.search(r"\bSystem\.(out|err)\.print", code):
        issues.append("留了 System.out / System.err 输出")
    if "@SuppressWarnings" in code:
        issues.append("用 @SuppressWarnings 压警告")
    for f in m.get("methods") or []:
        if f["lines"] > LONG_METHOD and f.get("code_lines", f["lines"]) > LONG_METHOD:
            issues.append("方法过长：%s 有 %d 行有效代码（上限 %d）" % (f["name"], f.get("code_lines", f["lines"]), LONG_METHOD))
        if f["nesting"] > DEEP_NESTING:
            issues.append("嵌套过深：%s 深度 %d（上限 %d）" % (f["name"], f["nesting"], DEEP_NESTING))
        if f["complexity"] > HIGH_COMPLEXITY:
            issues.append("圈复杂度过高：%s 为 %d（上限 %d）" % (f["name"], f["complexity"], HIGH_COMPLEXITY))
    return issues


# ---------------------------------------------------------------- 重复代码块

def _docstring_lines(tree):
    rng = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            body = getattr(node, "body", [])
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
                rng.update(range(body[0].lineno, body[0].end_lineno + 1))
    return rng


_TRIVIAL = {"{", "}", "});", "});", "});", "else:", "try:", "finally:", "pass", "break", "continue", "else", "try",
            "return;", "return", "@override", "break;", "else {", "} else {", "}else{"}


def normalized_lines(src, lang):
    """去掉注释 / 文档串，数字和字符串字面量归一，压缩空白——只留「结构」。"""
    if lang == "python":
        try:
            tree = ast.parse(src)
        except SyntaxError:
            return []
        skip = _docstring_lines(tree)
        raw = src.splitlines()
    else:
        skip = set()
        raw = strip_java(src).splitlines()
    out = []
    for i, line in enumerate(raw, 1):
        if i in skip:
            continue
        if lang == "python":
            if line.lstrip().startswith("#"):
                continue
            s = line.split("#")[0]
        else:
            s = line
        s = re.sub(r'"(?:[^"\\]|\\.)*"', '""', s)
        s = re.sub(r"'(?:[^'\\]|\\.)*'", "''", s)
        s = re.sub(r"\b\d+(?:\.\d+)?\b", "0", s)
        s = " ".join(s.replace("\r", "").split())
        if not s or set(s) <= set("{}[]();,") or s in _TRIVIAL:
            continue
        out.append(s)
    return out


def dup_blocks(src, lang, min_len=DUP_MIN_LINES):
    """返回重复块信息 {"groups": n, "extra": m, "sample": "..."}：有 n 处结构相同的重复代码块，单块最多多出 m 份。"""
    norm = normalized_lines(src, lang)
    seen = {}
    for i in range(len(norm) - min_len + 1):
        seen.setdefault(tuple(norm[i:i + min_len]), []).append(i)
    groups = [v for v in seen.values() if len(v) > 1]
    if not groups:
        return {"groups": 0, "extra": 0, "sample": ""}
    starts = {}
    for v in groups:
        for i in v:
            starts[i] = starts.get(i, 0) + 1
    occ = sorted(starts)
    blocks = sum(1 for i in occ if (i - 1) not in starts)     # 相邻的起点合并成同一个块
    biggest = max(groups, key=lambda v: len(v))
    return {"groups": blocks, "extra": max(len(v) - 1 for v in groups),
            "sample": " ⏎ ".join(norm[biggest[0]:biggest[0] + min_len])}


# ---------------------------------------------------------------- 任务自带的结构规则（当用例计分）

def rule_cases(rules, lang, src, m):
    """把 task.json 的 rules 逐条变成用例结果。返回 [{"name": "test_rule_xxx", "cat": "rule", "ok", "err"}]。"""
    res = []
    # 「业务方法」= 排除构造方法、main、测试函数
    methods = [f for f in m.get("methods") or []
               if not f["name"].startswith(("test_", "__init__")) and f["name"] not in ("main", "<init>")]
    code = strip_java(src) if lang == "java" else src
    dup = dup_blocks(src, lang)

    def add(name, ok, err=""):
        res.append({"name": "test_rule_" + name, "cat": "rule", "ok": bool(ok), "err": None if ok else err})

    v = rules.get("max_method_lines")
    if v is not None and methods:
        bad = ["%s（%d 行）" % (f["name"], f["lines"]) for f in methods if f["lines"] > v]
        add("max_method_lines", not bad, "超过 %d 行的方法：%s" % (v, "、".join(bad)))
    v = rules.get("max_nesting")
    if v is not None and methods:
        bad = ["%s（深度 %d）" % (f["name"], f["nesting"]) for f in methods if f["nesting"] > v]
        add("max_nesting", not bad, "嵌套超过 %d 层的方法：%s" % (v, "、".join(bad)))
    v = rules.get("max_complexity")
    if v is not None and methods:
        bad = ["%s（%d）" % (f["name"], f["complexity"]) for f in methods if f["complexity"] > v]
        add("max_complexity", not bad, "圈复杂度超过 %d 的方法：%s" % (v, "、".join(bad)))
    if rules.get("no_dup_blocks"):
        add("no_dup_blocks", dup["groups"] == 0, "仍有 %d 处结构相同的重复代码块，例如：%s" % (dup["groups"], dup["sample"][:160]))
    for pat in rules.get("banned_patterns") or []:
        rx = re.compile(pat)
        mt = rx.search(code)
        add("banned_" + _slug(pat), not mt, "仍匹配到禁止的写法 /%s/：%s" % (pat, mt.group(0)[:80] if mt else ""))
    for lit in rules.get("must_not_contain") or []:
        hit = re.search(r"(?<![\w.])" + re.escape(lit) + r"(?![\w.])", code)
        add("no_literal_" + _slug(lit), not hit, "魔数 %s 仍在业务代码里出现，应提成有名字的常量" % lit)
    v = rules.get("min_methods")
    if v is not None:
        add("min_methods", len(methods) >= v, "业务方法只有 %d 个（不含 __init__ / main / test），要求至少 %d 个" % (len(methods), v))
    return res


def _slug(s):
    return re.sub(r"[^0-9A-Za-z]+", "_", s).strip("_")[:24] or "x"
