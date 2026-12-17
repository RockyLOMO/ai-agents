import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Java 任务执行器。运行参数：&lt;普通用例超时毫秒&gt; &lt;性能用例超时毫秒&gt; &lt;结果 json 路径&gt;。
 * 约定：Tests 是隐藏用例类，用例是名字以 test_ 开头的 static 方法，类别取名字第二段：
 * test_basic_* / test_edge_* / test_perf_*。每个用例在守护线程里跑，超时判失败；结果写 json 文件，最后 System.exit。
 */
public class TestRunner {
    public static void main(String[] args) throws Exception {
        long basicMs = Long.parseLong(args[0]);
        long perfMs = Long.parseLong(args[1]);
        File out = new File(args[2]);
        List<Method> methods = new ArrayList<>();
        Class<?> testsClass = Class.forName("Tests");      // 每个任务一份，随模型代码一起编译
        for (Method m : testsClass.getDeclaredMethods()) {
            if (Modifier.isStatic(m.getModifiers()) && m.getName().startsWith("test_") && m.getParameterCount() == 0) {
                methods.add(m);
            }
        }
        methods.sort(Comparator.comparingInt((Method m) -> cat(m.getName())).thenComparing(Method::getName));
        StringBuilder sb = new StringBuilder("{\"import_error\":null,\"tests\":[");
        boolean first = true;
        for (Method m : methods) {
            final String name = m.getName();
            final String cat = catName(name);
            final Throwable[] err = new Throwable[1];
            Thread t = new Thread(() -> {
                try {
                    m.setAccessible(true);
                    m.invoke(null);
                } catch (Throwable e) {
                    err[0] = (e instanceof InvocationTargetException && e.getCause() != null) ? e.getCause() : e;
                }
            }, name);
            t.setDaemon(true);
            long t0 = System.nanoTime();
            t.start();
            t.join("perf".equals(cat) ? perfMs : basicMs);
            boolean alive = t.isAlive();
            boolean ok = !alive && err[0] == null;
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append("{\"name\":\"").append(esc(name)).append("\",\"cat\":\"").append(cat).append("\",\"ok\":")
                    .append(ok).append(",\"sec\":").append(String.format(java.util.Locale.ROOT, "%.2f", (System.nanoTime() - t0) / 1e9)).append('}');
            if (alive) {
                sb.insert(sb.length() - 1, ",\"timeout\":true,\"err\":\"" + esc("超时（上限 " + ("perf".equals(cat) ? perfMs : basicMs) + "ms）") + "\"");
            } else if (err[0] != null) {
                String where = err[0].getStackTrace().length > 0 ? " @ " + err[0].getStackTrace()[0] : "";
                sb.insert(sb.length() - 1, ",\"err\":\"" + esc(err[0].getClass().getName() + ": " + err[0].getMessage() + where) + "\"");
            }
        }
        sb.append("]}");
        try (FileOutputStream fos = new FileOutputStream(out)) {
            fos.write(sb.toString().getBytes(StandardCharsets.UTF_8));
        }
        System.exit(0);        // 超时用例留下的守护线程、solution 自己起的线程都一并结束
    }

    static int cat(String name) {
        String[] p = name.split("_");
        return p.length > 2 && "edge".equals(p[1]) ? 1 : p.length > 2 && "perf".equals(p[1]) ? 2 : 0;
    }

    static String catName(String name) {
        String[] p = name.split("_");
        return p.length > 2 && "edge".equals(p[1]) ? "edge" : p.length > 2 && "perf".equals(p[1]) ? "perf" : "basic";
    }

    static String esc(String s) {
        if (s == null) {
            return "";
        }
        StringBuilder b = new StringBuilder();
        for (char c : s.substring(0, Math.min(s.length(), 700)).toCharArray()) {
            if (c == '"' || c == '\\') {
                b.append('\\').append(c);
            } else if (c == '\n') {
                b.append("\\n");
            } else if (c == '\r') {
                b.append("\\r");
            } else if (c == '\t') {
                b.append("\\t");
            } else if (c < 0x20) {
                b.append(String.format("\\u%04x", (int) c));
            } else {
                b.append(c);
            }
        }
        return b.toString();
    }
}
