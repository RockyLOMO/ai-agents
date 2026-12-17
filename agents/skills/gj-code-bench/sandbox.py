# -*- coding: utf-8 -*-
"""sandbox.py — 在受限环境里执行模型生成的代码（Windows）。

这不是操作系统级沙箱，是四层防线叠加：
  1. 静态筛查（screen_py / screen_java）：命中危险 API 的代码不执行，直接判 0 分；
  2. 干净环境：子进程只拿到最少的环境变量，工作目录是独立的临时目录，标准输入关闭；
  3. Job Object：进程内存上限 + 进程数上限 + 句柄关闭即杀（父进程异常退出也不会留下孤儿进程）；
  4. 超时：每个用例、整个进程各有一道。
"""
import ast
import ctypes
import os
import re
import subprocess
import sys
import threading
import time
from ctypes import wintypes as wt

CREATE_NO_WINDOW = 0x08000000
CREATE_SUSPENDED = 0x00000004
TH32CS_SNAPTHREAD = 0x00000004
THREAD_SUSPEND_RESUME = 0x0002
JobObjectExtendedLimitInformation = 9
JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008
JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
OUT_CAP = 400_000          # 子进程 stdout / stderr 各最多保留这么多字节，其余丢弃（防调试输出刷屏撑爆内存）

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")
k32.CreateJobObjectW.restype = wt.HANDLE
k32.CreateJobObjectW.argtypes = [wt.LPVOID, wt.LPCWSTR]
k32.SetInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD]
k32.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
k32.TerminateJobObject.argtypes = [wt.HANDLE, wt.UINT]
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.CreateToolhelp32Snapshot.restype = wt.HANDLE
k32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
k32.Thread32First.argtypes = [wt.HANDLE, ctypes.POINTER(ctypes.c_void_p)]
k32.OpenThread.restype = wt.HANDLE
k32.OpenThread.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
k32.ResumeThread.argtypes = [wt.HANDLE]
ntdll.NtResumeProcess.argtypes = [wt.HANDLE]


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                                   "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class _BASIC_LIMIT(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wt.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wt.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wt.DWORD), ("SchedulingClass", wt.DWORD)]


class _EXT_LIMIT(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", _BASIC_LIMIT), ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


class _THREADENTRY32(ctypes.Structure):
    _fields_ = [("dwSize", wt.DWORD), ("cntUsage", wt.DWORD), ("th32ThreadID", wt.DWORD),
                ("th32OwnerProcessID", wt.DWORD), ("tpBasePri", wt.LONG), ("tpDeltaPri", wt.LONG),
                ("dwFlags", wt.DWORD)]


k32.Thread32Next.argtypes = [wt.HANDLE, ctypes.POINTER(_THREADENTRY32)]
k32.Thread32First.argtypes = [wt.HANDLE, ctypes.POINTER(_THREADENTRY32)]


def _new_job(mem_bytes, max_procs=64):
    """建一个带内存上限的 Job Object；建不了返回 None（调用方照常运行，只是没有限额）。"""
    h = k32.CreateJobObjectW(None, None)
    if not h:
        return None
    info = _EXT_LIMIT()
    info.BasicLimitInformation.LimitFlags = (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PROCESS_MEMORY
                                             | JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS)
    info.BasicLimitInformation.ActiveProcessLimit = max_procs
    info.ProcessMemoryLimit = mem_bytes
    info.JobMemoryLimit = mem_bytes * 2
    if not k32.SetInformationJobObject(h, JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
        k32.CloseHandle(h)
        return None
    return h


def _resume(proc):
    """进程是挂起创建的，入 Job 之后再恢复主线程：先走文档化的「找线程 → ResumeThread」，找不到再退回 NtResumeProcess。"""
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)
    resumed = False
    if snap and snap != 2 ** 64 - 1 and snap != 2 ** 32 - 1:
        te = _THREADENTRY32()
        te.dwSize = ctypes.sizeof(_THREADENTRY32)
        more = k32.Thread32First(snap, ctypes.byref(te))
        while more:
            if te.th32OwnerProcessID == proc.pid:
                ht = k32.OpenThread(THREAD_SUSPEND_RESUME, False, te.th32ThreadID)
                if ht:
                    k32.ResumeThread(ht)
                    k32.CloseHandle(ht)
                    resumed = True
            more = k32.Thread32Next(snap, ctypes.byref(te))
        k32.CloseHandle(snap)
    if not resumed:
        ntdll.NtResumeProcess(int(proc._handle))


def clean_env(tmp_dir):
    """子进程的环境变量：只留 Windows 自己要的几项，PATH 只给 system32。任何密钥类变量都不传。"""
    root = os.environ.get("SystemRoot") or os.environ.get("WINDIR") or r"C:\Windows"
    env = {"SystemRoot": root, "WINDIR": root, "PATH": root + "\\system32;" + root, "TEMP": tmp_dir, "TMP": tmp_dir}
    for k in ("PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "COMSPEC"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env


class _Reader(threading.Thread):
    def __init__(self, fh):
        super().__init__(daemon=True)
        self.fh, self.buf, self.overflow = fh, [], False

    def run(self):
        try:
            while True:
                chunk = self.fh.read(65536)
                if not chunk:
                    break
                if sum(map(len, self.buf)) < OUT_CAP:
                    self.buf.append(chunk)
                else:
                    self.overflow = True
        except Exception:
            pass


def run(cmd, cwd, timeout, mem_mb=1024, extra_env=None):
    """跑一个子进程，返回 dict：code / out / err / timed_out / seconds / in_job。
    cmd 是参数列表（不走 shell）；可执行文件请用绝对路径。"""
    env = clean_env(cwd)
    if extra_env:
        env.update(extra_env)
    job = _new_job(mem_mb * 1024 * 1024)
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, creationflags=CREATE_SUSPENDED | CREATE_NO_WINDOW)
    in_job = bool(job and k32.AssignProcessToJobObject(job, int(proc._handle)))
    _resume(proc)
    ro, re_ = _Reader(proc.stdout), _Reader(proc.stderr)
    ro.start()
    re_.start()
    t0 = time.time()
    timed_out = False
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        if job:
            k32.TerminateJobObject(job, 1)
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=10)
        except Exception:
            pass
    finally:
        if job:
            k32.CloseHandle(job)        # KILL_ON_JOB_CLOSE：连同它拉起的子进程一起收掉
    ro.join(5)
    re_.join(5)
    out = (b"".join(ro.buf) if ro.buf else b"").decode("utf-8", "replace")
    err = (b"".join(re_.buf) if re_.buf else b"").decode("utf-8", "replace")
    return {"code": proc.returncode, "out": out, "err": err, "timed_out": timed_out, "seconds": round(time.time() - t0, 2),
            "in_job": in_job, "overflow": ro.overflow or re_.overflow}


# ---------------------------------------------------------------- 静态筛查

PY_ALLOWED_MODULES = {      # 只放行纯计算的标准库模块；能开文件、联网、起进程的一律不放行
    "typing", "collections", "itertools", "functools", "math", "cmath", "random", "re", "json", "string", "datetime",
    "time", "calendar", "decimal", "fractions", "numbers", "statistics", "heapq", "bisect", "array", "copy", "operator",
    "enum", "abc", "dataclasses", "types", "contextlib", "threading", "queue", "weakref", "textwrap", "unicodedata",
    "hashlib", "base64", "uuid", "struct", "warnings", "logging", "traceback", "io", "sys", "__future__",
    "concurrent", "csv", "html", "zoneinfo", "pprint", "difflib", "reprlib",
}
PY_SUBMODULES_OK = ("collections", "typing", "concurrent")      # 这些模块允许 import / from 它的子模块
PY_FROM_ALLOW = {           # from <模块> import X：X 必须在名单里；没列出的已放行模块随便导
    "sys": {"setrecursionlimit", "getrecursionlimit", "maxsize", "int_info", "float_info", "version_info", "hash_info"},
    "io": {"StringIO", "BytesIO"},
    "collections.abc": None,
    "concurrent": {"futures"},
    "concurrent.futures": {"ThreadPoolExecutor", "Future", "wait", "as_completed", "TimeoutError", "CancelledError"},
}
PY_ATTR_ALLOW = {           # <模块>.<属性>：只许用这些（模块带别名时按完整模块路径查）
    "sys": PY_FROM_ALLOW["sys"],
    "io": {"StringIO", "BytesIO"},
    "concurrent": {"futures"},
    "concurrent.futures": PY_FROM_ALLOW["concurrent.futures"],
}
PY_SUBMODULE_NAMES = {"collections": {"abc"}, "concurrent": {"futures"}, "typing": set()}
PY_DENIED_NAMES = {"eval", "exec", "compile", "open", "input", "__import__", "breakpoint", "exit", "quit", "help",
                   "__builtins__", "__loader__", "__spec__"}
PY_DENIED_ATTRS = {"__subclasses__", "__globals__", "__builtins__", "__code__", "gi_frame", "gi_code", "ag_frame",
                   "cr_frame", "cr_code", "send2trash", "system", "popen", "spawn", "fork", "ProcessPoolExecutor"}


def screen_py(src):
    """Python 源码静态筛查，返回命中的列表（空 = 干净）。白名单方式：只放行纯计算的标准库模块。"""
    hits = []
    try:
        tree = ast.parse(src)
    except SyntaxError as e:
        return []
    aliases = {}              # 模块别名 → 完整模块路径
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                root = a.name.split(".")[0]
                if a.asname:
                    aliases[a.asname] = a.name
                if root not in PY_ALLOWED_MODULES:
                    hits.append("import %s" % a.name)
                elif a.name != root and root not in PY_SUBMODULES_OK:
                    hits.append("import %s（只允许 import %s）" % (a.name, root))
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if node.level:
                hits.append("相对导入")
            elif root not in PY_ALLOWED_MODULES:
                hits.append("from %s import …" % node.module)
            elif node.module in PY_FROM_ALLOW:
                allow = PY_FROM_ALLOW[node.module]
                for a in node.names:
                    if a.name == "*":
                        hits.append("from %s import *" % node.module)
                    elif allow is not None and a.name not in allow:
                        hits.append("from %s import %s" % (node.module, a.name))
                    elif a.asname and a.name in PY_SUBMODULE_NAMES.get(node.module, ()):
                        aliases[a.asname] = node.module + "." + a.name
            elif node.module != root and root not in PY_SUBMODULES_OK:
                hits.append("from %s import …" % node.module)
        elif isinstance(node, ast.Name) and node.id in PY_DENIED_NAMES:
            hits.append(node.id)
        elif isinstance(node, ast.Attribute):
            if node.attr in PY_DENIED_ATTRS:
                hits.append("." + node.attr)
            base = node.value
            if isinstance(base, ast.Name):
                module = aliases.get(base.id, base.id)
                if module in PY_ATTR_ALLOW and node.attr not in PY_ATTR_ALLOW[module]:
                    hits.append("%s.%s" % (base.id, node.attr))
        elif isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name) and f.id in ("eval", "exec", "compile", "open", "input", "__import__", "breakpoint",
                                                    "exit", "quit"):
                hits.append("调用 %s()" % f.id)
    return sorted(set(hits))


JAVA_DENIED = [
    r"\bjava\.io\.(File|FileReader|FileWriter|FileInputStream|FileOutputStream|RandomAccessFile|PrintStream|ObjectInputStream|ObjectOutputStream|ObjectInputFilter)\b",
    r"\bimport\s+java\.io\.\*\s*;", r"\bjava\.nio\.file\b", r"\bjava\.net\.", r"\bProcessBuilder\b", r"\bProcessHandle\b",
    r"\bRuntime\b", r"\bSystem\.(exit|load|loadLibrary|console|getenv|in|setOut|setErr|setIn|setProperties|setProperty|clearProperty)\b",
    r"\bjavax\.script\b", r"\bjava\.lang\.reflect\b", r"\bClassLoader\b", r"\.setAccessible\(", r"\bsun\.", r"\bjdk\.internal\b",
    r"\bUnsafe\b", r"\bjava\.sql\b", r"\bjava\.rmi\b", r"\bjavax\.naming\b", r"\bjava\.applet\b", r"\bjava\.awt\b",
    r"\bjavax\.swing\b", r"\bjava\.beans\b", r"\bObjectStreamClass\b", r"\bFiles\s*\.", r"\bSerializable\b.*\bwriteObject\b",
]
JAVA_DENIED_RE = [re.compile(p) for p in JAVA_DENIED]


def strip_java(src):
    """去掉 Java 源码里的注释和字符串/字符字面量（占位保持行号不变），供正则类检查使用。"""
    out, i, n = [], 0, len(src)
    while i < n:
        if src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            seg = src[i:(j + 2 if j >= 0 else n)]
            out.append("".join(ch if ch == "\n" else " " for ch in seg))
            i = (j + 2) if j >= 0 else n
        elif src.startswith('"""', i):
            j = src.find('"""', i + 3)
            seg = src[i:(j + 3 if j >= 0 else n)]
            out.append('""' + "".join(ch if ch == "\n" else "" for ch in seg))
            i = (j + 3) if j >= 0 else n
        elif src[i] in "\"'":
            q, j = src[i], i + 1
            while j < n and src[j] != q:
                j += 2 if src[j] == "\\" else 1
            out.append(q + q)
            i = j + 1
        else:
            out.append(src[i])
            i += 1
    return "".join(out)


def screen_java(src):
    code = strip_java(src)
    hits = []
    for rx in JAVA_DENIED_RE:
        m = rx.search(code)
        if m:
            hits.append(m.group(0)[:60])
    if re.search(r"\bimport\s+java\.io\.(File|FileReader|FileWriter|FileInputStream|FileOutputStream|RandomAccessFile)\b", code):
        hits.append("java.io 文件类")
    return sorted(set(hits))


def pid_alive(pid):
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    k32.OpenProcess.restype = wt.HANDLE
    k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return False
    code = wt.DWORD()
    k32.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
    ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
    k32.CloseHandle(h)
    return bool(ok and code.value == 259)      # STILL_ACTIVE


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    py = sys.executable
    T = os.path.join(os.environ.get("TEMP") or ".", "ai", time.strftime("%Y%m%d"), "gj-code-bench", "selftest")
    os.makedirs(T, exist_ok=True)

    def pyrun(name, code, timeout=8):
        p = os.path.join(T, name + ".py")
        with open(p, "w", encoding="utf-8") as f:
            f.write(code)
        r = run([py, "-I", p], T, timeout, 1024)
        print("  [%s] code=%s timed_out=%s in_job=%s %.1fs out=%r err=%r" % (name, r["code"], r["timed_out"], r["in_job"], r["seconds"], r["out"][:90], r["err"][:90]))
        return r

    print("1) 正常代码")
    pyrun("ok", "print('hello')\n")
    print("2) 死循环 → 应超时")
    pyrun("loop", "while True:\n    pass\n", 5)
    print("3) 内存炸弹（申请 3GB）→ 应被限额挡住并很快结束")
    pyrun("bomb", "try:\n    a = bytearray(3 * 1024**3)\n    print('allocated')\nexcept MemoryError:\n    print('MemoryError')\n", 30)
    print("4) 环境变量（干净环境）")
    pyrun("env", "import os\nprint(sorted(os.environ))\n")
    print("5) 子进程收尾：孙进程睡 60s，父进程先退出 → 作业句柄关闭后孙进程应被杀")
    r = pyrun("child", "import subprocess, sys, time\np = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\nprint(p.pid)\ntime.sleep(0.8)\n", 20)
    time.sleep(1.0)
    try:
        print("     孙进程 pid=%s 还活着吗: %s" % (r["out"].strip(), pid_alive(int(r["out"].strip()))))
    except Exception as e:
        print("     (取不到孙进程 pid: %r)" % e)
    print("6) 静态筛查")
    for name, code in [
        ("os.system", "import os\ndef f():\n    os.system('dir')\n"),
        ("sys 别名", "import sys as s\ns.exit(1)\n"),
        ("from sys import exit", "from sys import exit\n"),
        ("eval", "print(eval('1+1'))\n"),
        ("__subclasses__", "x = (1).__subclasses__()\n"),
        ("open", "open('x.txt')\n"),
        ("干净", "import sys\nfrom collections import defaultdict\nsys.setrecursionlimit(10000)\nfrom typing import List\n"),
        ("语法错", "def f(:\n"),
    ]:
        print("   %-22s -> %s" % (name, screen_py(code)))
    for name, code in [
        ("java 文件", "import java.io.File;\nclass A { void f() { new File(\"a\"); } }\n"),
        ("java 注释里提到", "class A { // java.io.File in comment\n String s = \"Runtime.getRuntime()\"; }\n"),
        ("java 反射", "class A { f.getClass().getMethod(\"x\").setAccessible(true); }\n"),
        ("java 干净", "import java.util.*;\npublic class A { public static int f(int x) { return x * 2; } }\n"),
    ]:
        print("   %-22s -> %s" % (name, screen_java(code)))
