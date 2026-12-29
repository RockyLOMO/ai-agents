// chat-http.mjs — /api/llm/** 的 HTTP 入口：Bearer 凭证鉴权、SSE 事件流、RestResult JSON 包装、客户端断开取消上游。
// 与 xiaofan-home-hub LlmChatController 的对外契约保持一致：
//   POST /api/llm/chat          → text/event-stream（event:<name>\ndata:<json>\n\n）：meta → context* → thinking* → delta* → done | error；
//                                 流开始前的参数/会话失败返回普通 HTTP 200 JSON { code: 2, msg, data: null }；
//   GET  /api/llm/chats         → { code: 1, msg: null, data: [{ chatId, title, messageCount, createdAt, updatedAt }] }（最多 200 条）
//   GET  /api/llm/chats/{id}    → { code: 1, msg: null, data: [{ role, content, model, createdAt }] }；不存在时 code=2 msg="会话不存在: <id>"
//   DELETE /api/llm/chats/{id}  → { code: 1, msg: null, data: null }；忙时 code=2 msg="CHAT_BUSY: ..."
// 所有 /api/llm 路径都在本进程内应答（含 404 / 405 / 401），绝不转给上游模型站。
import { ChatInputError, errorMessageOf } from './chat-service.mjs';

const restOk = data => ({ code: 1, msg: null, data: data === undefined ? null : data });
const restFail = msg => ({ code: 2, msg: String(msg || ''), data: null });

export function createChatHttpHandler({ service, isAuthorized, build, log = () => {}, maxBodyBytes = 256 * 1024 }) {
  function replyJson(res, status, body, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'x-relay-proxy': build,
      ...extraHeaders,
    });
    res.end(payload);
  }

  function readJson(req, res) {
    return new Promise(resolve => {
      const chunks = [];
      let size = 0, done = false;
      const finish = out => { if (done) return; done = true; resolve(out); };
      req.on('data', c => {
        if (done) return;
        size += c.length;
        if (size > maxBodyBytes) {
          chunks.length = 0;
          req.resume(); // 继续排空上传，让客户端能读到响应
          finish({ tooLarge: true });
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        if (size > maxBodyBytes) { finish({ tooLarge: true }); return; }
        const text = Buffer.concat(chunks).toString('utf8');
        try { finish({ value: text.trim() ? JSON.parse(text) : null }); }
        catch { finish({ badJson: true }); }
      });
      req.on('error', () => finish({ badJson: true }));
      req.on('aborted', () => finish({ aborted: true }));
    });
  }

  async function handleChat(req, res) {
    let started = false, ended = false, streamHandle = null, cancelBeforeHandle = false;

    const writeRaw = chunk => {
      if (ended || res.writableEnded || res.destroyed) return false;
      try { res.write(chunk); return true; } catch { return false; }
    };
    const writeEvent = (name, data) => writeRaw(`event:${name}\ndata:${JSON.stringify(data)}\n\n`);
    const cancelTurn = () => {
      if (streamHandle) streamHandle.cancel();
      else {
        cancelBeforeHandle = true;
        if (currentChatId) service.cancelActiveTurn(currentChatId);
      }
    };
    let currentChatId = null;
    const endSse = () => {
      if (ended) return;
      ended = true;
      if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
    };

    // 客户端中途断开（响应还没正常结束）：取消上游生成，本轮不入库
    res.on('close', () => {
      if (!ended && !res.writableEnded) cancelTurn();
    });

    const listener = {
      onStart: chatId => {
        started = true;
        currentChatId = chatId;
        try {
          res.writeHead(200, {
            'content-type': 'text/event-stream;charset=UTF-8',
            'cache-control': 'no-cache, no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
            'x-relay-proxy': build,
          });
          res.flushHeaders?.();
          res.socket?.setNoDelay?.(true);
        } catch { cancelBeforeHandle = true; return; }
        if (!writeEvent('meta', { chatId })) cancelTurn();
      },
      onContext: status => { if (!writeEvent('context', status)) cancelTurn(); },
      onThinking: text => { if (!writeEvent('thinking', { text })) cancelTurn(); },
      onDelta: text => { if (!writeEvent('delta', { text })) cancelTurn(); },
      onComplete: reply => { writeEvent('done', reply); endSse(); },
      onError: error => { writeEvent('error', { msg: errorMessageOf(error) }); endSse(); },
    };

    const body = await readJson(req, res);
    if (ended || res.writableEnded || res.destroyed) return;
    if (body.tooLarge) { replyJson(res, 413, restFail('请求体太大')); return; }
    if (body.aborted) return;
    if (body.badJson || !body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
      replyJson(res, 200, restFail('请求体不能为空')); // Java @ExceptionHandler(InvalidException)：HTTP 200 + code=2 JSON
      return;
    }
    const b = body.value;
    let providerIndex = null;
    if (b.providerIndex !== undefined && b.providerIndex !== null && b.providerIndex !== '') {
      if (Number.isInteger(b.providerIndex)) providerIndex = b.providerIndex;
      else if (typeof b.providerIndex === 'string' && /^-?\d+$/.test(b.providerIndex.trim())) providerIndex = Number(b.providerIndex.trim());
      else { replyJson(res, 200, restFail('providerIndex 要是整数')); return; }
    }

    try {
      streamHandle = service.stream({
        chatId: b.chatId == null ? null : String(b.chatId),
        text: typeof b.text === 'string' ? b.text : b.text == null ? null : String(b.text),
        thinking: typeof b.thinking === 'boolean' ? b.thinking : null,
        providerIndex,
        model: typeof b.model === 'string' ? b.model : '',
        system: typeof b.system === 'string' ? b.system : '',
      }, listener);
      currentChatId = streamHandle.chatId;
      if (cancelBeforeHandle) streamHandle.cancel();
    } catch (e) {
      if (started) {
        listener.onError(e);
      } else {
        const msg = e instanceof ChatInputError || e?.isInvalid ? e.message : (e?.message || '内部错误');
        log('chat pre-stream failed: ' + msg);
        replyJson(res, 200, restFail(msg));
      }
    }
  }

  function decodeId(rest) {
    try { return decodeURIComponent(rest); } catch { return null; }
  }

  /** 处理 /api/llm 路径；不属于本模块路径时返回 false */
  function handle(req, res, pathname) {
    if (pathname !== '/api/llm' && !pathname.startsWith('/api/llm/')) return false;

    if (!isAuthorized(req)) {
      req.resume();
      replyJson(res, 401, restFail('未授权：请提供 relay-hub 认可的 Bearer 凭证'), { 'www-authenticate': 'Bearer' });
      return true;
    }

    if (pathname === '/api/llm/chat') {
      if (req.method !== 'POST') {
        req.resume();
        replyJson(res, 405, restFail('只支持 POST'), { allow: 'POST' });
        return true;
      }
      void handleChat(req, res).catch(e => {
        log('chat handler unexpected error: ' + (e && e.message));
        if (!res.headersSent) replyJson(res, 500, restFail('内部错误'));
        else if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
      });
      return true;
    }

    if (pathname === '/api/llm/chats') {
      if (req.method !== 'GET') {
        req.resume();
        replyJson(res, 405, restFail('只支持 GET'), { allow: 'GET' });
        return true;
      }
      try {
        replyJson(res, 200, restOk(service.listChats()));
      } catch (e) {
        log('listChats failed: ' + (e && e.message));
        replyJson(res, 500, restFail('读取会话列表失败'));
      }
      return true;
    }

    if (pathname.startsWith('/api/llm/chats/')) {
      const rawId = pathname.slice('/api/llm/chats/'.length);
      if (!rawId || rawId.includes('/')) {
        replyJson(res, 404, restFail('没有这个接口路径'));
        return true;
      }
      const chatId = decodeId(rawId);
      if (!chatId) { replyJson(res, 200, restFail('chatId 不合法')); return true; }
      try {
        if (req.method === 'GET') {
          replyJson(res, 200, restOk(service.messages(chatId)));
          return true;
        }
        if (req.method === 'DELETE') {
          service.deleteChat(chatId);
          replyJson(res, 200, restOk(null));
          return true;
        }
        replyJson(res, 405, restFail('只支持 GET 或 DELETE'), { allow: 'GET, DELETE' });
        return true;
      } catch (e) {
        if (e && e.isInvalid) { replyJson(res, 200, restFail(e.message)); return true; }
        log('chat manage failed: ' + (e && e.message));
        replyJson(res, 500, restFail('会话操作失败'));
        return true;
      }
    }

    replyJson(res, 404, restFail('没有这个接口路径'));
    return true;
  }

  return handle;
}
