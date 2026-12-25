/**
 * relay-server.mjs — U4b 隔离 VPS Relay 协议服务端骨架（AP-5a）
 *
 * 严格隔离边界（本阶段强制，不可通过参数绕过）：
 *  - 只绑定 127.0.0.1，且端口必须为 0（OS 随机分配空闲端口）；传 0.0.0.0 或固定非 0 端口直接抛错拒绝启动；
 *  - 使用 relay/package.json 精确锁定的 ws@8.23.4（perMessageDeflate:false、maxPayload 默认 64KB、handshakeTimeout）；
 *  - VPS 不托管管理页：GET / 等所有网页与未知路径返回 404，非 /relay 的 WS 升级一律拒绝；
 *  - 首帧 JSON 票据认证（不把 token 放 URL query），身份由注入的 verifyAuth 返回且服务端会话锁定，后续不可冒充；
 *  - 零业务消息队列、零断线补发、非幂等指令绝不重发；背压超限直接拒绝写入并回报错误，不无限积压。
 *  - 唯一会话级元数据例外：按当前设备隧道会话缓存最近一次 `hello`（协议版本/能力位握手信息，非指令非 ACK），
 *    仅在新控制器接入（快照后）同步给控制器，设备会话关闭即销毁；绝不缓存或补发 `cmd`/`ack`/`volume`。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const DEVICE_UPLINK_TYPES = new Set(['hello', 'ack', 'pong', 'volume', 'ping']);

function sendJson(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

export function createRelayServer(options = {}) {
  const host = options.host === undefined ? '127.0.0.1' : String(options.host);
  if (host !== '127.0.0.1') {
    throw new Error(`隔离阶段 Relay 仅允许监听 127.0.0.1（拒绝绑定 ${host}）`);
  }
  const port = options.port === undefined ? 0 : Number(options.port);
  if (!Number.isInteger(port) || port !== 0) {
    throw new Error(`隔离阶段 Relay 测试端口必须为 0（OS 随机分配，禁止固定端口），收到 ${options.port}`);
  }

  const maxPayload = Math.max(1024, Number(options.maxPayload) || 65_536);
  const authTimeoutMs = Math.max(100, Number(options.authTimeoutMs) || 5000);
  const handshakeTimeoutMs = Math.max(100, Number(options.handshakeTimeoutMs) || 5000);
  const maxBufferBytes = Math.max(16 * 1024, Number(options.maxBufferBytes) || 512 * 1024);
  const maxConnectionsPerIp = Math.max(4, Number(options.maxConnectionsPerIp) || 200);
  const maxAuthFailsPerMinute = Math.max(2, Number(options.maxAuthFailsPerMinute) || 30);
  const authVerifyTimeoutMs = Math.max(200, Number(options.authVerifyTimeoutMs) || 3000);
  const heartbeatIntervalMs = Math.max(200, Number(options.heartbeatIntervalMs) || 15_000);
  const verifyAuth = options.verifyAuth;
  if (typeof verifyAuth !== 'function') throw new Error('Relay 必须注入 verifyAuth 凭证核验函数（不内置任何正式 Token）');
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  const connections = new Set();
  const controllersById = new Map(); // controllerId -> session
  const devicesById = new Map();      // devKey(controllerId, deviceId) -> session（复合键隔离多控制器同名 deviceId）
  const devKey = (controllerId, deviceId) => String(controllerId) + ':' + String(deviceId);
  const ipCounts = new Map();
  const authFailBuckets = new Map();  // ip -> { count, resetAt }
  const rawSockets = new Set();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload,
    perMessageDeflate: false,
    skipUTF8Validation: false,
    handshakeTimeout: handshakeTimeoutMs,
  });

  const httpServer = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { /* keep */ }
    if (req.method === 'GET' && pathname === '/health') {
      const body = JSON.stringify({ ok: true, service: 'phonefloat-relay-isolated', connections: connections.size });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    // Relay 不托管管理页或任何业务 API
    const body = JSON.stringify({ ok: false, detail: 'Not Found' });
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
    res.end(body);
  });

  httpServer.on('connection', (sock) => {
    rawSockets.add(sock);
    sock.on('close', () => rawSockets.delete(sock));
  });

  function rejectUpgrade(socket, statusCode, text) {
    try {
      const body = Buffer.from(String(text || 'Forbidden'), 'utf8');
      const head = [
        `HTTP/1.1 ${statusCode} ${http.STATUS_CODES[statusCode] || 'Error'}`,
        'Connection: close',
        'Content-Type: text/plain; charset=utf-8',
        `Content-Length: ${body.length}`,
        '',
        '',
      ].join('\r\n');
      socket.end(head + body.toString('utf8'));
      setTimeout(() => { try { socket.destroy(); } catch { /* ignore */ } }, 50).unref?.();
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  function checkAuthRateLimit(ip) {
    const nowMs = Date.now();
    let b = authFailBuckets.get(ip);
    if (!b || nowMs > b.resetAt) {
      b = { count: 0, resetAt: nowMs + 60_000 };
      authFailBuckets.set(ip, b);
    }
    return b;
  }

  function recordAuthFailure(ip) {
    const b = checkAuthRateLimit(ip);
    b.count += 1;
  }

  function sendRouteError(ctrlSession, deviceId, code, detail) {
    sendJson(ctrlSession.ws, { type: 'relay_route_error', deviceId: deviceId || null, errorCode: code, detail: String(detail || '') });
  }

  function notifyController(controllerId, obj) {
    const ctrl = controllersById.get(controllerId);
    if (ctrl && ctrl.ws.readyState === WebSocket.OPEN) sendJson(ctrl.ws, obj);
  }

  function buildSnapshotForController(controllerId) {
    const list = [];
    for (const s of devicesById.values()) {
      if (s.controllerId === controllerId && s.ws.readyState === WebSocket.OPEN) {
        list.push({ deviceId: s.deviceId, relaySessionId: s.relaySessionId });
      }
    }
    return { type: 'relay_peer_snapshot', devices: list };
  }

  /** 判断某裸 deviceId 是否仅存在于其它控制器命名空间下（用于保持现有跨命名空间 NOT_BOUND 语义） */
  function hasDeviceUnderOtherController(deviceId, selfControllerId) {
    for (const s of devicesById.values()) {
      if (s.deviceId === deviceId && s.controllerId !== selfControllerId) return true;
    }
    return false;
  }

  function closeSessionSocket(s, code, reason) {
    try { s.ws.close(code, reason); } catch { try { s.ws.terminate(); } catch { /* ignore */ } }
  }

  function handleAuthedControllerMessage(s, msg) {
    if (msg.type === 'ping') { sendJson(s.ws, { type: 'pong' }); return; }

    if (msg.type === 'relay_kick_device') {
      const kickId = typeof msg.deviceId === 'string' ? msg.deviceId : '';
      if (!kickId) return;
      const dev = devicesById.get(devKey(s.controllerId, kickId));
      if (dev && dev.controllerId === s.controllerId && dev.ws.readyState === WebSocket.OPEN) {
        onEvent('device.kick_requested', { controllerId: s.controllerId, deviceId: kickId });
        sendJson(dev.ws, { type: 'error', detail: 'device_removed' });
        closeSessionSocket(dev, 4412, 'device_revoked');
        return;
      }
      if (!dev && hasDeviceUnderOtherController(kickId, s.controllerId)) {
        onEvent('route.kick_denied_not_bound', { fromController: s.controllerId, deviceId: kickId });
        sendRouteError(s, kickId, 'NOT_BOUND', '目标设备未绑定到当前控制器会话，拒绝踢线');
      }
      return; // 设备已不存在时踢线幂等静默收敛，不发送错误噪声
    }

    if (msg.type !== 'relay_to_device') return; // 忽略未知隧道控制消息，不转发

    const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : '';
    const payload = msg.payload;
    if (!deviceId || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendRouteError(s, deviceId || null, 'BAD_ROUTE_FRAME', 'relay_to_device 需要 deviceId 与对象类型 payload');
      return;
    }

    const dev = devicesById.get(devKey(s.controllerId, deviceId));
    // 跨控制器越权检查：本命名空间无此设备但他人名下存在同名/该设备 → NOT_BOUND（控制器绝不能路由到他人设备）
    if ((dev && dev.controllerId !== s.controllerId) || (!dev && hasDeviceUnderOtherController(deviceId, s.controllerId))) {
      onEvent('route.denied_not_bound', { fromController: s.controllerId, deviceId });
      sendRouteError(s, deviceId, 'NOT_BOUND', '目标设备未绑定到当前控制器会话，拒绝路由');
      return;
    }
    if (!dev || dev.ws.readyState !== WebSocket.OPEN) {
      sendRouteError(s, deviceId, 'PEER_OFFLINE', '目标设备不在线（Relay 不缓存指令，重连后绝不补发）');
      return;
    }

    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, 'utf8') > maxPayload) {
      sendRouteError(s, deviceId, 'PAYLOAD_TOO_LARGE', 'payload 超过单帧上限，未投递');
      return;
    }
    if (dev.ws.bufferedAmount > maxBufferBytes) {
      onEvent('route.backpressure', { deviceId });
      sendRouteError(s, deviceId, 'BACKPRESSURE', '设备侧发送缓冲超限，帧未写入（未排队重发）');
      return;
    }
    try {
      dev.ws.send(text);
    } catch {
      sendRouteError(s, deviceId, 'SEND_FAILED', '向目标设备写入失败（未重发）');
    }
  }

  function sendSessionHelloToController(ctrlWs, s) {
    if (!s.lastHello || !s.deviceId || !s.relaySessionId) return;
    if (!ctrlWs || ctrlWs.readyState !== WebSocket.OPEN) return;
    sendJson(ctrlWs, {
      type: 'relay_from_device',
      deviceId: s.deviceId,
      relaySessionId: s.relaySessionId,
      payload: s.lastHello,
    });
  }

  function handleAuthedDeviceMessage(s, msg) {
    if (typeof msg.type !== 'string' || !DEVICE_UPLINK_TYPES.has(msg.type)) {
      // 防止设备伪造 relay_* 控制帧或注入未知类型
      onEvent('device.invalid_type', { deviceId: s.deviceId });
      return;
    }
    if (msg.type === 'hello') {
      // 会话级握手元数据缓存：绑定当前 s（其 relaySessionId 由服务端生成，s 关闭即销毁，不跨会话保留）。
      // 原因：Android 仅在 WebSocket onOpen 发一次 hello，若设备先于控制器上线或控制器隧道闪断重连，
      // 实时转发会被“控制器离线丢弃”规则丢掉且手机不会再发，导致协议版本/能力位永久卡在 V1。
      // 只缓存 hello，绝不缓存 cmd/ack/volume，也不向设备重发任何业务帧。
      if (JSON.stringify(msg).length <= 16_384) s.lastHello = msg;
    }
    const ctrl = controllersById.get(s.controllerId);
    if (!ctrl || ctrl.ws.readyState !== WebSocket.OPEN) {
      // 控制器离线：直接丢弃帧（绝不排队 ACK 或状态，重连后不补发过期 ACK）
      return;
    }
    if (ctrl.ws.bufferedAmount > maxBufferBytes) {
      onEvent('route.controller_backpressure', { deviceId: s.deviceId });
      return; // 背压时丢弃也不无限积压
    }
    sendJson(ctrl.ws, {
      type: 'relay_from_device',
      deviceId: s.deviceId,                 // 服务端会话身份，非客户端自报
      relaySessionId: s.relaySessionId,     // 服务端生成会话 ID
      payload: msg,
    });
  }

  async function handleAuthMessage(s, msg) {
    if (!msg || msg.type !== 'relay_auth') {
      recordAuthFailure(s.remoteIp);
      sendJson(s.ws, { type: 'relay_auth_result', ok: false, errorCode: 'AUTH_REQUIRED', detail: '首帧必须为 relay_auth' });
      closeSessionSocket(s, 4401, 'auth required');
      return;
    }

    let result;
    let verifyTimer = null;
    try {
      result = await Promise.race([
        Promise.resolve(verifyAuth(msg, { remoteIp: s.remoteIp })),
        new Promise((_, rej) => {
          verifyTimer = setTimeout(() => rej(new Error('auth verify timeout')), authVerifyTimeoutMs);
          verifyTimer.unref?.();
        }),
      ]);
    } catch {
      result = { ok: false, errorCode: 'AUTH_FAILED' };
    } finally {
      if (verifyTimer) clearTimeout(verifyTimer);
    }

    if (s.closed || s.ws.readyState !== WebSocket.OPEN) return;

    const authFail = (code) => {
      recordAuthFailure(s.remoteIp);
      onEvent('auth.fail', { ip: s.remoteIp, errorCode: code });
      sendJson(s.ws, { type: 'relay_auth_result', ok: false, errorCode: code, detail: '认证失败' });
      closeSessionSocket(s, 4401, 'auth failed');
    };

    if (!result || !result.ok) {
      authFail((result && result.errorCode) || 'INVALID_CREDENTIAL');
      return;
    }
    const role = result.role;
    if (role !== 'controller' && role !== 'device') { authFail('ROLE_MISMATCH'); return; }
    if (msg.role && msg.role !== role) { authFail('ROLE_MISMATCH'); return; }
    // 声明身份与票据绑定身份双重核对（防冒名 deviceId/controllerId）
    if (msg.controllerId && result.controllerId !== msg.controllerId) { authFail('IDENTITY_MISMATCH'); return; }
    if (msg.deviceId && result.deviceId !== msg.deviceId) { authFail('IDENTITY_MISMATCH'); return; }

    if (role === 'device' && (!result.deviceId || typeof result.deviceId !== 'string')) { authFail('IDENTITY_MISMATCH'); return; }
    if (!result.controllerId || typeof result.controllerId !== 'string') { authFail('IDENTITY_MISMATCH'); return; }

    clearTimeout(s.authTimer);
    s.authTimer = null;
    s.isAuthed = true;
    s.role = role;
    s.controllerId = String(result.controllerId || '');
    s.relaySessionId = crypto.randomUUID();

    if (role === 'controller') {
      const old = controllersById.get(s.controllerId);
      if (old && old !== s) {
        controllersById.delete(s.controllerId);
        old.replaced = true;
        old.closed = true;
        closeSessionSocket(old, 4409, 'replaced_by_new_session');
      }
      controllersById.set(s.controllerId, s);
      onEvent('controller.up', { controllerId: s.controllerId, relaySessionId: s.relaySessionId });
    } else {
      s.deviceId = String(result.deviceId || '');
      const dKey = devKey(s.controllerId, s.deviceId);
      const old = devicesById.get(dKey);
      if (old && old !== s) {
        devicesById.delete(dKey);
        old.replaced = true;
        old.closed = true;
        closeSessionSocket(old, 4409, 'replaced_by_new_session');
        notifyController(old.controllerId, { type: 'relay_peer', event: 'down', deviceId: old.deviceId, relaySessionId: old.relaySessionId });
      }
      devicesById.set(dKey, s);
      onEvent('device.up', { deviceId: s.deviceId, controllerId: s.controllerId, relaySessionId: s.relaySessionId });
    }

    sendJson(s.ws, {
      type: 'relay_auth_result',
      ok: true,
      role: s.role,
      relaySessionId: s.relaySessionId,
      ...(s.role === 'device' ? { deviceId: s.deviceId } : { controllerId: s.controllerId }),
    });

    if (s.role === 'controller') {
      sendJson(s.ws, buildSnapshotForController(s.controllerId));
      // 控制器处理顺序：先收 snapshot 同步建好全部 vClient，再收各在线设备当前会话的最近 hello 恢复协议版本/能力位。
      // 必须跳过在快照生成后已被替换/关闭的旧会话对象（核对 Map 引用一致），防止把旧会话 hello 发给新会话。
      for (const dev of devicesById.values()) {
        if (dev.controllerId === s.controllerId && devicesById.get(devKey(dev.controllerId, dev.deviceId)) === dev
          && dev.ws.readyState === WebSocket.OPEN) {
          sendSessionHelloToController(s.ws, dev);
        }
      }
    } else {
      notifyController(s.controllerId, { type: 'relay_peer', event: 'up', deviceId: s.deviceId, relaySessionId: s.relaySessionId });
    }
  }

  function onConnection(ws, req) {
    const ip = String((req.socket && req.socket.remoteAddress) || '');
    const s = {
      ws, remoteIp: ip, isAuthed: false, closed: false, replaced: false,
      role: '', controllerId: '', deviceId: '', relaySessionId: '', lastHello: null,
      authTimer: null, isAlive: true,
    };
    connections.add(s);
    s.authTimer = setTimeout(() => {
      if (!s.isAuthed && !s.closed) {
        sendJson(s.ws, { type: 'relay_auth_result', ok: false, errorCode: 'AUTH_TIMEOUT', detail: '认证超时' });
        closeSessionSocket(s, 4401, 'auth timeout');
      }
    }, authTimeoutMs);

    ws.on('pong', () => { s.isAlive = true; });
    ws.on('message', (data, isBinary) => {
      if (s.closed) return;
      if (isBinary) { closeSessionSocket(s, 1003, 'binary not allowed'); return; }
      let msg;
      try { msg = JSON.parse(String(data)); } catch { closeSessionSocket(s, 4400, 'invalid json'); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { closeSessionSocket(s, 4400, 'invalid json object'); return; }

      if (!s.isAuthed) {
        if (s.authPending) return; // 认证核验期间忽略并发首帧轰炸
        s.authPending = true;
        void handleAuthMessage(s, msg).finally(() => { s.authPending = false; });
        return;
      }
      if (s.role === 'controller') handleAuthedControllerMessage(s, msg);
      else handleAuthedDeviceMessage(s, msg);
    });

    ws.on('close', () => {
      if (s.closed) return;
      s.closed = true;
      if (s.authTimer) clearTimeout(s.authTimer);
      connections.delete(s);
      const cnt = (ipCounts.get(ip) || 1) - 1;
      if (cnt <= 0) ipCounts.delete(ip); else ipCounts.set(ip, cnt);

      if (!s.isAuthed || s.replaced) return;
      if (s.role === 'controller') {
        if (controllersById.get(s.controllerId) === s) {
          controllersById.delete(s.controllerId);
          onEvent('controller.down', { controllerId: s.controllerId, relaySessionId: s.relaySessionId });
        }
      } else if (s.role === 'device') {
        // 只有当前 Map 中的会话才允许删除并广播下线（devKey 复合键 + 对象引用核对，旧顶号 socket 迟到 close 绝不误删新会话）
        const closeDKey = devKey(s.controllerId, s.deviceId);
        if (devicesById.get(closeDKey) === s) {
          devicesById.delete(closeDKey);
          notifyController(s.controllerId, { type: 'relay_peer', event: 'down', deviceId: s.deviceId, relaySessionId: s.relaySessionId });
          onEvent('device.down', { deviceId: s.deviceId, relaySessionId: s.relaySessionId });
        }
      }
    });

    ws.on('error', () => { /* close 事件统一处理清理 */ });
  }

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { rejectUpgrade(socket, 400, 'Bad Request'); return; }
    if (pathname !== '/relay') { rejectUpgrade(socket, 403, 'Forbidden: relay path is /relay only'); return; }

    const ip = String((socket.remoteAddress) || '');
    const bucket = checkAuthRateLimit(ip);
    if (bucket.count >= maxAuthFailsPerMinute) { rejectUpgrade(socket, 429, 'Too many auth failures'); return; }
    if ((ipCounts.get(ip) || 0) >= maxConnectionsPerIp) { rejectUpgrade(socket, 429, 'Too many connections'); return; }

    ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        onConnection(ws, req);
      });
    } catch {
      ipCounts.set(ip, Math.max(0, (ipCounts.get(ip) || 1) - 1));
      try { socket.destroy(); } catch { /* ignore */ }
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const s of connections) {
      if (s.closed) continue;
      if (!s.isAlive) {
        try { s.ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      s.isAlive = false;
      try { s.ws.ping(); } catch { /* ignore */ }
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  let started = false;
  let listenPort = null;

  function start() {
    if (started) throw new Error('Relay 已启动');
    return new Promise((resolve, reject) => {
      const onErr = (err) => { httpServer.off('listening', onOk); reject(err); };
      const onOk = () => {
        httpServer.off('error', onErr);
        started = true;
        listenPort = httpServer.address().port;
        resolve({ host, port: listenPort });
      };
      httpServer.once('error', onErr);
      httpServer.once('listening', onOk);
      httpServer.listen(port, host);
    });
  }

  async function close() {
    clearInterval(heartbeatTimer);
    for (const s of connections) {
      if (s.authTimer) clearTimeout(s.authTimer);
      s.closed = true;
      try { s.ws.terminate(); } catch { /* ignore */ }
    }
    connections.clear();
    controllersById.clear();
    devicesById.clear();
    try { wss.close(); } catch { /* ignore */ }
    for (const sock of rawSockets) { try { sock.destroy(); } catch { /* ignore */ } }
    if (!httpServer.listening) return;
    await new Promise((resolve) => { httpServer.close(() => resolve()); });
    started = false;
  }

  return {
    start,
    close,
    get port() { return listenPort; },
    get host() { return host; },
    stats: () => ({
      connections: connections.size,
      controllersOnline: controllersById.size,
      devicesOnline: devicesById.size,
    }),
  };
}
