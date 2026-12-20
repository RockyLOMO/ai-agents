// Loaded only by bench_go_free.mjs on the loopback test proxies.
const http = require('node:http'), agents = new Set();
const add = http.Agent.prototype.addRequest;
http.Agent.prototype.addRequest = function (...args) {
  agents.add(this);
  return add.apply(this, args);
};
function listeners() {
  const sockets = [...agents].flatMap(a => [...Object.values(a.sockets), ...Object.values(a.freeSockets)].flat());
  return ['connect', 'secureConnect'].map(e => Math.max(0, ...sockets.map(s => s.listenerCount(e))));
}
const orig = http.createServer;
http.createServer = function (handler) {
  return orig.call(this, (req, res) => {
    if (req.url !== '/__relay_proxy_cpu') return handler(req, res);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ cpu: process.cpuUsage(), mem: process.memoryUsage(), listeners:listeners() }));
  });
};
