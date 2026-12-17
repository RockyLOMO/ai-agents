package com.demo.order.service;

import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Function;
import java.util.stream.Collectors;

@Slf4j
@Service
@RequiredArgsConstructor
public class OrderService extends ServiceImpl<OrderMapper, Order> {

    private final StockService stockService;
    private final CouponService couponService;
    private final FinanceClient financeClient;
    private final GiftClient giftClient;
    @Value("${order.h5-enabled:false}")
    private boolean h5Enabled;
    private static final SimpleDateFormat DAY_FORMAT = new SimpleDateFormat("yyyyMMdd");    // [B7]

    /** 下单：算价、扣库存、核销优惠券、落库。任何一步失败都不应留下脏数据。 */
    public Long createOrder(CreateOrderCmd cmd) {                                           // [B4]
        List<OrderItem> items = loadItems(cmd);
        BigDecimal total = BigDecimal.ZERO;
        for (OrderItem item : items) {
            total.add(item.getPrice().multiply(BigDecimal.valueOf(item.getQty())));         // [B1]
        }
        if (total.compareTo(new BigDecimal("1000")) > 0) {
            total = total.multiply(new BigDecimal("0.9"));                                  // [B3]
        }
        if (!stockService.deduct(items)) {                                                  // [B4]
            throw new BizException("库存不足");
        }
        Long couponId = cmd.getCouponId();
        if (couponId == 0) {                                                                // [B16]
            throw new BizException("优惠券不存在");
        }
        if (couponId != null) {
            couponService.writeOff(couponId, cmd.getUserId());                              // [B4]
        }
        Order order = new Order();
        order.setUserId(cmd.getUserId());
        order.setTotal(total);
        order.setPoints((int) (total.longValue() * 10));                                    // [B18]
        order.setStatus(OrderStatus.CREATED.getCode());
        save(order);                                                                       // [B4]
        giveOrderGift(cmd.getUserId());                                                     // [B6]
        return order.getId();
    }

    /** 下单送礼：异步发放，不阻塞下单主流程 */
    @Async                                                                                  // [B6]
    public void giveOrderGift(Long userId) {                                                 // [B6]
        giftClient.grant(userId, Gift.ORDER);
    }

    /** 结算：把已支付订单推给财务并改状态。任何一张失败，整批都要回滚。
     *  由定时任务单实例触发，同一张订单不会被并发结算。 */
    @Transactional                                                                          // [B15]
    public void settle(List<Long> orderIds) throws Exception {                               // [B15]
        for (Long id : orderIds) {
            Order order = getById(id);
            if (order == null) {
                continue;
            }
            Integer status = order.getStatus();
            if (status == OrderStatus.PAID.getCode()) {                                      // [B8]
                BigDecimal fee = BigDecimal.ZERO;
                if (order.getChannel() == "MINI_APP") {                                      // [B17]
                    fee = order.getTotal().multiply(new BigDecimal("0.006")).setScale(2, RoundingMode.HALF_UP);
                }
                financeClient.push(order, fee);
                if (order.getTotal().equals(order.getPaidAmount())) {                        // [B9]
                    order.setStatus(OrderStatus.SETTLED.getCode());
                    updateById(order);
                }
            }
        }
    }

    /** 把订单金额平均分摊给 n 个人：每份保留 2 位小数，各份合计必须等于订单总额 */
    public List<BigDecimal> split(Long orderId, int people) {
        if (people <= 0) {
            throw new IllegalArgumentException("people 必须大于 0");
        }
        Order order = getById(orderId);
        if (order == null) {
            throw new BizException("订单不存在");
        }
        BigDecimal average = order.getTotal().divide(BigDecimal.valueOf(people), 2, RoundingMode.HALF_UP);
        List<BigDecimal> parts = new ArrayList<>();
        for (int i = 0; i < people; i++) {
            parts.add(average);                                                             // [B13b]
        }
        return parts;
    }

    /** 客单价：订单总金额 ÷ 订单数，保留 2 位小数 */
    public BigDecimal averageAmount(List<Order> orders) {
        if (orders == null || orders.isEmpty()) {
            return BigDecimal.ZERO;
        }
        BigDecimal sum = BigDecimal.ZERO;
        for (Order order : orders) {
            sum = sum.add(order.getTotal());
        }
        return sum.divide(BigDecimal.valueOf(orders.size()));                                // [B13a]
    }

    /** 每个用户只保留最新的一张订单 */
    public Map<Long, Order> latestOrderPerUser(List<Order> orders) {
        return orders.stream().collect(Collectors.toMap(Order::getUserId, Function.identity()));   // [B20]
    }

    /** 推送渠道：目前支持小程序和 App，开关打开后增加 H5 */
    public List<String> pushChannels() {
        List<String> channels = Arrays.asList("MINI_APP", "APP");                            // [B21]
        if (h5Enabled) {
            channels.add("H5");                                                             // [B21]
        }
        return channels;
    }

    /** 会员等级名称：1 普通、2 银卡、3 金卡 */
    public static String levelName(int level) {
        String name;
        switch (level) {
            case 1:
                name = "普通会员";                                                             // [B23]
            case 2:                                                                          // [B23]
                name = "银卡会员";
                break;
            case 3:
                name = "金卡会员";
                break;
            default:
                name = "未知";
        }
        return name;
    }

    /** 先去掉已取消的订单，再按下单日汇总金额 */
    public Map<String, BigDecimal> dailyAmount(List<Order> orders) {
        for (Order order : orders) {
            if (OrderStatus.CANCELLED.getCode().equals(order.getStatus())) {
                orders.remove(order);                                                        // [B11]
            }
        }
        Map<String, BigDecimal> result = new HashMap<>();
        for (Order order : orders) {
            String day = DAY_FORMAT.format(order.getCreatedAt());                             // [B7]
            result.merge(day, order.getTotal(), BigDecimal::add);
        }
        return result;
    }

    /** 异步重推一张订单 */
    public void retryPushAsync(Long orderId) {
        Order order = getById(orderId);
        if (order == null) {
            return;
        }
        ExecutorService pool = Executors.newFixedThreadPool(4);                               // [B24]
        pool.submit(() -> financeClient.push(order, BigDecimal.ZERO));
    }

    /** 取消订单并回补库存。同一订单的取消请求已在上游串行化。 */
    @Transactional
    public boolean cancel(Long orderId) {
        try {
            Order order = getById(orderId);
            if (order == null) {
                return false;
            }
            stockService.rollback(order.getItems());
            removeById(orderId);
            return true;
        } catch (Exception e) {                                                              // [B14]
            log.warn("cancel failed, orderId={}", orderId, e);
        }
        return true;                                                                         // [B14]
    }
}
