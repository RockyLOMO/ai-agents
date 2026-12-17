import com.sun.source.tree.BinaryTree;
import com.sun.source.tree.CaseTree;
import com.sun.source.tree.CatchTree;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ConditionalExpressionTree;
import com.sun.source.tree.DoWhileLoopTree;
import com.sun.source.tree.EnhancedForLoopTree;
import com.sun.source.tree.ForLoopTree;
import com.sun.source.tree.IdentifierTree;
import com.sun.source.tree.IfTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.LineMap;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.SynchronizedTree;
import com.sun.source.tree.SwitchExpressionTree;
import com.sun.source.tree.SwitchTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.TryTree;
import com.sun.source.tree.WhileLoopTree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.Trees;

import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Java 源码结构度量（质量检查用）：每个方法的行数、圈复杂度、最大嵌套深度，以及没用到的 import。
 * 运行参数：&lt;源文件&gt;，输出一行 JSON。只解析、不编译、不执行被检查的代码。
 */
public class AstCheck {
    static class MethodInfo {
        String name;
        int line, lines, complexity, nesting;
    }

    public static void main(String[] args) throws Exception {
        File file = new File(args[0]);
        String src = new String(java.nio.file.Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
        List<MethodInfo> methods = new ArrayList<>();
        List<String> unused = new ArrayList<>();
        String parseError = null;
        try (StandardJavaFileManager fm = compiler.getStandardFileManager(diags, null, StandardCharsets.UTF_8)) {
            JavacTask task = (JavacTask) compiler.getTask(null, fm, diags, Arrays.asList("-proc:none", "-XDdev"), null,
                    fm.getJavaFileObjects(file));
            Iterable<? extends CompilationUnitTree> units = task.parse();
            for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
                if (d.getKind() == Diagnostic.Kind.ERROR) {
                    parseError = String.valueOf(d.getMessage(null));
                }
            }
            CompilationUnitTree cu = units.iterator().next();
            SourcePositions sp = Trees.instance(task).getSourcePositions();
            LineMap lm = cu.getLineMap();
            new TreePathScanner<Void, Void>() {
                @Override
                public Void visitMethod(MethodTree mt, Void v) {
                    MethodInfo info = new MethodInfo();
                    // 构造方法统一记作 <init>（javac 里它的名字就是类名），方便上层把它排除在「业务方法」之外
                    info.name = mt.getReturnType() == null ? "<init>" : mt.getName().toString();
                    long s = sp.getStartPosition(cu, mt);
                    long e = sp.getEndPosition(cu, mt);
                    info.line = s >= 0 ? (int) lm.getLineNumber(s) : 1;
                    info.lines = (s >= 0 && e >= 0) ? (int) lm.getLineNumber(e) - info.line + 1 : braceLines(src, s);
                    int[] c = {0};
                    int[] nest = {0};
                    new TreePathScanner<Void, Integer>() {
                        private void enter(Integer d) {
                            // 记一个分支 + 一层嵌套（只扫子节点；scan 自己会无限递归）
                            c[0]++;
                            nest[0] = Math.max(nest[0], d);
                        }

                        @Override
                        public Void visitIf(IfTree t, Integer d) {
                            enter(d);
                            Void r = scan(t.getCondition(), d);
                            scan(t.getThenStatement(), d + 1);
                            if (t.getElseStatement() != null) {
                                scan(t.getElseStatement(), t.getElseStatement() instanceof IfTree ? d : d + 1);
                            }
                            return r;
                        }

                        @Override
                        public Void visitForLoop(ForLoopTree t, Integer d) {
                            enter(d);
                            scan(t.getInitializer(), d);
                            scan(t.getCondition(), d);
                            scan(t.getUpdate(), d);
                            return scan(t.getStatement(), d + 1);
                        }

                        @Override
                        public Void visitEnhancedForLoop(EnhancedForLoopTree t, Integer d) {
                            enter(d);
                            scan(t.getVariable(), d);
                            scan(t.getExpression(), d);
                            return scan(t.getStatement(), d + 1);
                        }

                        @Override
                        public Void visitWhileLoop(WhileLoopTree t, Integer d) {
                            enter(d);
                            scan(t.getCondition(), d);
                            return scan(t.getStatement(), d + 1);
                        }

                        @Override
                        public Void visitDoWhileLoop(DoWhileLoopTree t, Integer d) {
                            enter(d);
                            scan(t.getStatement(), d + 1);
                            return scan(t.getCondition(), d);
                        }

                        @Override
                        public Void visitTry(TryTree t, Integer d) {
                            enter(d);
                            scan(t.getResources(), d);
                            scan(t.getBlock(), d + 1);
                            return scan(t.getCatches(), d + 1);
                        }

                        @Override
                        public Void visitSynchronized(SynchronizedTree t, Integer d) {
                            enter(d);
                            scan(t.getExpression(), d);
                            return scan(t.getBlock(), d + 1);
                        }

                        @Override
                        public Void visitSwitch(SwitchTree t, Integer d) {
                            enter(d);
                            scan(t.getExpression(), d);
                            return scan(t.getCases(), d + 1);
                        }

                        @Override
                        public Void visitSwitchExpression(SwitchExpressionTree t, Integer d) {
                            enter(d);
                            scan(t.getExpression(), d);
                            return scan(t.getCases(), d + 1);
                        }

                        @Override
                        public Void visitCase(CaseTree t, Integer d) {
                            c[0] += Math.max(1, t.getLabels().size());
                            return super.visitCase(t, d + 1);
                        }

                        @Override
                        public Void visitCatch(CatchTree t, Integer d) {
                            c[0]++;
                            return super.visitCatch(t, d);
                        }

                        @Override
                        public Void visitConditionalExpression(ConditionalExpressionTree t, Integer d) {
                            c[0]++;
                            return super.visitConditionalExpression(t, d);
                        }

                        @Override
                        public Void visitBinary(BinaryTree t, Integer d) {
                            if (t.getKind() == Tree.Kind.CONDITIONAL_AND || t.getKind() == Tree.Kind.CONDITIONAL_OR) {
                                c[0]++;
                            }
                            return super.visitBinary(t, d);
                        }

                        @Override
                        public Void visitClass(ClassTree t, Integer d) {
                            return null;        // 内部类 / 匿名类的方法由外层扫描器单独统计
                        }
                    }.scan(new TreePath(getCurrentPath(), mt.getBody()), 1);
                    info.complexity = 1 + c[0];
                    info.nesting = nest[0];
                    methods.add(info);
                    return super.visitMethod(mt, v);
                }
            }.scan(cu, null);
            Set<String> idents = new HashSet<>();
            new TreePathScanner<Void, Void>() {
                @Override
                public Void visitIdentifier(IdentifierTree t, Void v) {
                    idents.add(t.getName().toString());
                    return super.visitIdentifier(t, v);
                }
            }.scan(cu, null);
            for (ImportTree im : cu.getImports()) {
                if (im.isStatic()) {
                    if (im.getQualifiedIdentifier() instanceof MemberSelectTree) {
                        String n = ((MemberSelectTree) im.getQualifiedIdentifier()).getIdentifier().toString();
                        if (!"*".equals(n) && !idents.contains(n)) {
                            unused.add(im.toString().trim());
                        }
                    }
                } else {
                    String q = im.getQualifiedIdentifier().toString();
                    if (!q.endsWith(".*")) {
                        String n = q.substring(q.lastIndexOf('.') + 1);
                        if (!idents.contains(n)) {
                            unused.add(im.toString().trim());
                        }
                    }
                }
            }
        }
        StringBuilder sb = new StringBuilder("{\"parse_error\":");
        sb.append(parseError == null ? "null" : "\"" + esc(parseError) + "\"").append(",\"methods\":[");
        boolean first = true;
        for (MethodInfo m : methods) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append("{\"name\":\"").append(esc(m.name)).append("\",\"line\":").append(m.line).append(",\"lines\":")
                    .append(m.lines).append(",\"complexity\":").append(m.complexity).append(",\"nesting\":").append(m.nesting).append('}');
        }
        sb.append("],\"unused_imports\":[");
        first = true;
        for (String u : unused) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append('"').append(esc(u)).append('"');
        }
        sb.append("]}");
        System.out.println(sb);
    }

    /** 拿不到结束位置时的兜底：从方法起始位置按花括号配对数行数（跳过字符串和注释里的括号）。 */
    static int braceLines(String src, long start) {
        if (start < 0) {
            return 1;
        }
        int i = (int) start, depth = 0, opened = -1;
        while (i < src.length()) {
            char c = src.charAt(i);
            if (src.startsWith("//", i)) {
                i = src.indexOf('\n', i);
                if (i < 0) {
                    break;
                }
            } else if (src.startsWith("/*", i)) {
                i = src.indexOf("*/", i + 2);
                if (i < 0) {
                    break;
                }
                i += 2;
            } else if (c == '"' || c == '\'') {
                i++;
                while (i < src.length() && src.charAt(i) != c) {
                    i += src.charAt(i) == '\\' ? 2 : 1;
                }
                i++;
            } else {
                if (c == '{') {
                    if (depth == 0) {
                        opened = i;
                    }
                    depth++;
                } else if (c == '}') {
                    depth--;
                    if (depth == 0 && opened >= 0) {
                        String body = src.substring((int) start, i + 1);
                        return body.split("\n", -1).length;
                    }
                }
                i++;
            }
        }
        return 1;
    }

    static String esc(String s) {
        StringBuilder b = new StringBuilder();
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') {
                b.append('\\').append(c);
            } else if (c == '\n') {
                b.append("\\n");
            } else if (c < 0x20) {
                b.append(String.format("\\u%04x", (int) c));
            } else {
                b.append(c);
            }
        }
        return b.toString();
    }
}
