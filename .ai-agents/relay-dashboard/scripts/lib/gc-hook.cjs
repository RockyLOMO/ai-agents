// gc-hook.cjs — 只在测试里用（代理副本用 node --expose-gc --require gc-hook.cjs 启动，见 relay-test-kit.mjs 的 gcHook）：给代理副本多加一个端点
//   GET /__relay_proxy_gc → 强制 GC 两遍，回 process.memoryUsage()（rss / heapTotal / heapUsed / external / arrayBuffers）
// 用来把"真实泄漏（请求结束以后还活着的对象 / Buffer）"和"GC 还没跑、分配器留着没还给操作系统的内存（RSS 不回落）"分开量：
// 强制 GC 之后 heapUsed / arrayBuffers 只反映还活着的，和 GC 什么时候跑、分配器还不还内存无关。
// 产品代码里没有这个端点：不带 --require 启动就根本没有它。
const http = require('http'), orig = http.createServer;
http.createServer = function (handler) {
  return orig.call(this, (req, res) => {
    if (req.url !== '/__relay_proxy_gc') return handler(req, res);
    if (typeof global.gc !== 'function') { res.writeHead(500); return res.end('{"error":"no --expose-gc"}'); }
    global.gc(); global.gc();
    const m = process.memoryUsage();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(m));
  });
};
