import java.lang.reflect.Array;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 隐藏用例的断言辅助。Tests.java 继承本类，直接用 check / eq / raises。 */
public class Checks {
    protected Checks() {}

    /** 函数式接口：允许抛受检异常，配合 raises 使用。 */
    public interface Call {
        void call() throws Exception;
    }

    public static void check(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError(msg == null || msg.isEmpty() ? "断言失败" : msg);
        }
    }

    /** 严格相等：数字、字符串等要求类型和值都一致；集合按元素递归比较；BigDecimal 按数值比较（不看标度）。 */
    public static boolean same(Object actual, Object expected) {
        if (actual == expected) {
            return true;
        }
        if (actual == null || expected == null) {
            return false;
        }
        if (actual instanceof List && expected instanceof List) {
            List<?> a = (List<?>) actual;
            List<?> e = (List<?>) expected;
            if (a.size() != e.size()) {
                return false;
            }
            for (int i = 0; i < a.size(); i++) {
                if (!same(a.get(i), e.get(i))) {
                    return false;
                }
            }
            return true;
        }
        if (actual instanceof Set && expected instanceof Set) {
            Set<?> a = (Set<?>) actual;
            Set<?> e = (Set<?>) expected;
            if (a.size() != e.size()) {
                return false;
            }
            List<Object> rest = new ArrayList<>(e);
            for (Object x : a) {
                boolean hit = false;
                for (Object y : rest) {
                    if (same(x, y)) {
                        rest.remove(y);
                        hit = true;
                        break;
                    }
                }
                if (!hit) {
                    return false;
                }
            }
            return true;
        }
        if (actual instanceof Map && expected instanceof Map) {
            Map<?, ?> a = (Map<?, ?>) actual;
            Map<?, ?> e = (Map<?, ?>) expected;
            if (a.size() != e.size()) {
                return false;
            }
            for (Map.Entry<?, ?> en : a.entrySet()) {
                boolean hit = false;
                for (Map.Entry<?, ?> en2 : e.entrySet()) {
                    if (same(en.getKey(), en2.getKey()) && same(en.getValue(), en2.getValue())) {
                        hit = true;
                        break;
                    }
                }
                if (!hit) {
                    return false;
                }
            }
            return true;
        }
        if (actual instanceof BigDecimal && expected instanceof BigDecimal) {
            return ((BigDecimal) actual).compareTo((BigDecimal) expected) == 0;
        }
        if (actual.getClass().isArray() && expected.getClass().isArray()) {
            int n = Array.getLength(actual);
            if (n != Array.getLength(expected)) {
                return false;
            }
            for (int i = 0; i < n; i++) {
                if (!same(Array.get(actual, i), Array.get(expected, i))) {
                    return false;
                }
            }
            return true;
        }
        if (actual.getClass() != expected.getClass()) {
            return false;
        }
        return actual.equals(expected);
    }

    public static void eq(Object actual, Object expected, String msg) {
        if (!same(actual, expected)) {
            throw new AssertionError((msg == null || msg.isEmpty() ? "" : msg + "：") + "期望 " + show(expected) + "，实际 " + show(actual));
        }
    }

    public static String show(Object o) {
        if (o == null) {
            return "null";
        }
        String text = o.getClass().isArray() ? java.util.Arrays.deepToString(new Object[] {o}) .replaceFirst("^\\[\\[", "[").replaceFirst("\\]\\]$", "]") : String.valueOf(o);
        return text + "（" + o.getClass().getSimpleName() + (o instanceof BigDecimal ? "，标度 " + ((BigDecimal) o).scale() : "") + "）";
    }

    /** 断言 call() 抛出 type 或其子类，返回异常对象。 */
    public static Throwable raises(Class<? extends Throwable> type, Call call) {
        try {
            call.call();
        } catch (Throwable e) {
            if (type.isInstance(e)) {
                return e;
            }
            throw new AssertionError("期望抛 " + type.getSimpleName() + "，实际抛 " + e.getClass().getName() + ": " + e.getMessage(), e);
        }
        throw new AssertionError("期望抛 " + type.getSimpleName() + "，实际没有抛");
    }
}
