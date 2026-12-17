/** 采购方案：每个供应商有起订量和供货上限，求恰好凑够需求量时的最低总成本。方法签名不能改；Javadoc 就是规格。 */
public class PurchasePlan {

    /**
     * 从 n 个供应商手里恰好买 demand 件商品：第 i 家单价 price[i]，要么不买，要么买的数量 q 满足 lo[i] ≤ q ≤ hi[i]。
     * 返回最低总成本；任何方案都无法恰好凑出 demand 件时返回 -1。
     * 取值范围：1 ≤ n ≤ 200，0 ≤ price[i] ≤ 10^6，0 ≤ lo[i] ≤ hi[i] ≤ 5000（lo、hi 可能大于 demand），1 ≤ demand ≤ 5000。
     * 复杂度要求：O(n × demand) 或 O(n × demand × log demand) 以内。
     */
    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        throw new UnsupportedOperationException("TODO");
    }
}
