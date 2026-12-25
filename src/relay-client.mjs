/**
 * relay-client.mjs — 本地 Node 主动出站 Relay 隧道客户端（U4b，AP-5a，零 npm 依赖）
 *
 * 使用 Node 22 内置 WebSocket（或注入 webSocketFactory）主动出站连接 Relay `/relay`：
 *  - 首帧 JSON 携带短时一次性 relayTicket（不在 URL query 中放凭证）；
 *  - 每次重连通过注入的 getCredential() 获取新的单次票据（不复用已核销票据）；
 *  - 把 Relay 上属于本 controllerId 的在线设备映射为本地虚拟设备客户端 vClient，交给 bridge 接入
 *    connectionManager / commandManager（复用 ACK 来源核对、D-04 锁定与离线 OFFLINE、音量确认更新）；
 *  - 绝不缓存断线期间的 cmd、绝不在重连后重发指令：隧道断开立即拆除全部虚拟设备，触发本地在途指令 UNKNOWN；
 *  - 本模块不 import ws、不 import pairing-broker，保持 src/ 零第三方依赖。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createRelayClient(options = {}) {
  const {
    getUrl,
    getCredential,
    controllerId = 'local',
    bridge,
    webSocketFactory = (url) => new WebSocket(url),
    reconnectBaseMs = 300,
    reconnectMaxMs = 3000,
    connectTimeoutMs = 4000,
    maxLocalBufferBytes = 2 * 1024 * 1024,
    jitterPct = 20,
    onStatus = () => {},
    onRouteError = () => {},
  } = options;

  if (typeof bridge !== 'object' || typeof bridge.attachVirtualDevice !== 'function'
    || typeof bridge.detachVirtualDevice !== 'function' || typeof bridge.handleVirtualDeviceMessage !== 'function') {
    throw new Error('relay-client 需要 bridge（attachVirtualDevice / detachVirtualDevice / handleVirtualDeviceMessage）');
  }

  let ws = null;
  let connected = false;      // 已通过 relay_auth_result 认证
  let socketOpen = false;     // WebSocket OPEN
  let closedByUser = false;
  let reconnectTimer = null;
  let attempt = 0;
  let generation = 0;
  let currentRelaySessionId = null;

  const virtualDevices = new Map(); // deviceId -> { vClient, relaySessionId }

  function rawSend(obj) {
    if (!ws || ws.readyState !== 1) return false;
    if (Number(ws.bufferedAmount || 0) > maxLocalBufferBytes) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function dropVirtualDevice(deviceId, expectedRelaySessionId, reason = '设备隧道会话结束') {
    const entry = virtualDevices.get(deviceId);
    if (!entry) return false;
    if (expectedRelaySessionId && entry.relaySessionId !== expectedRelaySessionId) {
      // 旧会话迟到的 down 事件不能拆掉新会话
      return false;
    }
    virtualDevices.delete(deviceId);
    entry.vClient.closed = true; // 先标记 closed，保证广播状态时不会计入在线
    try { bridge.detachVirtualDevice(entry.vClient, reason); } catch { /* ignore */ }
    return true;
  }

  function dropAllVirtualDevices(reason) {
    for (const id of Array.from(virtualDevices.keys())) {
      dropVirtualDevice(id, undefined, reason);
    }
  }

  function ensureVirtualDevice(deviceId, relaySessionId) {
    if (typeof deviceId !== 'string' || !deviceId || typeof relaySessionId !== 'string' || !relaySessionId) return;
    const existing = virtualDevices.get(deviceId);
    if (existing) {
      if (existing.relaySessionId === relaySessionId && !existing.vClient.closed) return;
      // 同一 deviceId 换了新隧道会话：先清理旧虚拟客户端（其 pending 会按 client 归属精确 UNKNOWN，不误伤后续新指令）
      dropVirtualDevice(deviceId, existing.relaySessionId, '设备隧道会话已替换，旧在途指令标记未知且不自动重发');
    }

    const vClient = {
      kind: 'device',
      deviceId,
      sessionId: relaySessionId, // V2 cmd.sessionId 与设备隧道会话一致，ACK 回来核对 entry.sessionId 一致
      protocolVersion: 1,        // 设备 hello 到达后由现有 handleDeviceMessage 更新为 2
      clientVersion: '',
      capabilities: [],
      maxVolume: 15,
      lastSeen: Date.now(),
      closed: false,
      connectedVia: 'relay-tunnel',
      sendJson(obj) {
        if (!connected || vClient.closed) return false;
        // 只有当前 Map 中的这一个虚拟客户端实例才允许发送（被替换的旧客户端拒绝发送）
        const cur = virtualDevices.get(deviceId);
        if (!cur || cur.vClient !== vClient) return false;
        return rawSend({ type: 'relay_to_device', deviceId, payload: obj });
      },
      ping() { return vClient.sendJson({ type: 'ping' }); },
      close() {
        dropVirtualDevice(deviceId, relaySessionId, '虚拟设备客户端主动关闭');
      },
    };

    virtualDevices.set(deviceId, { vClient, relaySessionId });
    try {
      bridge.attachVirtualDevice(vClient);
    } catch {
      virtualDevices.delete(deviceId);
      vClient.closed = true;
    }
  }

  function handleRelayMessage(ev) {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'relay_auth_result') {
      if (!connected) {
        if (msg.ok) {
          connected = true;
          attempt = 0;
          currentRelaySessionId = msg.relaySessionId || null;
          onStatus({ event: 'connected', relaySessionId: currentRelaySessionId });
        } else {
          onStatus({ event: 'auth_failed', errorCode: msg.errorCode || 'AUTH_FAILED' });
          try { ws && ws.close(); } catch { /* ignore */ }
        }
      }
      return;
    }

    if (!connected) return; // 未完成隧道认证前不处理任何业务消息

    if (msg.type === 'relay_peer_snapshot') {
      const list = Array.isArray(msg.devices) ? msg.devices : [];
      const seen = new Set();
      for (const d of list) {
        if (d && typeof d.deviceId === 'string' && typeof d.relaySessionId === 'string') {
          seen.add(d.deviceId);
          ensureVirtualDevice(d.deviceId, d.relaySessionId);
        }
      }
      for (const [id, entry] of Array.from(virtualDevices.entries())) {
        if (!seen.has(id)) dropVirtualDevice(id, entry.relaySessionId, '不在 Relay 在线快照内，已摘除');
      }
      return;
    }

    if (msg.type === 'relay_peer') {
      if (msg.event === 'up') ensureVirtualDevice(msg.deviceId, msg.relaySessionId);
      else if (msg.event === 'down') dropVirtualDevice(msg.deviceId, msg.relaySessionId, 'Relay 通知设备下线');
      return;
    }

    if (msg.type === 'relay_from_device') {
      const entry = virtualDevices.get(msg.deviceId);
      // 严格核对当前会话：旧 relaySessionId 迟到帧直接忽略
      if (!entry || entry.vClient.closed || entry.relaySessionId !== msg.relaySessionId) return;
      const payload = msg.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      try {
        const p = bridge.handleVirtualDeviceMessage(entry.vClient, payload);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* ignore */ }
      return;
    }

    if (msg.type === 'relay_route_error') {
      try { onRouteError(msg); } catch { /* ignore */ }
      // PEER_OFFLINE：本地把对应虚拟设备摘除（后续指令返回 OFFLINE；该在途指令按 DISCONNECTED/UNKNOWN 结算且不自动重发）
      if (msg.errorCode === 'PEER_OFFLINE' && msg.deviceId) {
        dropVirtualDevice(msg.deviceId, undefined, 'Relay 报告目标设备不在线');
      }
    }
  }

  function scheduleReconnect(reason) {
    if (closedByUser || reconnectTimer) return;
    const base = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, Math.min(attempt, 8)));
    const jitter = 1 + ((Math.random() * 2 - 1) * (jitterPct / 100));
    const delay = Math.max(20, Math.round(base * jitter));
    attempt += 1;
    onStatus({ event: 'reconnect_scheduled', delayMs: delay, reason });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function connect() {
    if (closedByUser) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    const gen = ++generation;
    const oldWs = ws;
    ws = null;
    connected = false;
    socketOpen = false;
    dropAllVirtualDevices('隧道重连，旧虚拟会话全部结算 UNKNOWN 且不重发');
    if (oldWs) { try { oldWs.close(); } catch { /* ignore */ } }

    let targetUrl = '';
    try {
      targetUrl = String(typeof getUrl === 'function' ? await getUrl() : getUrl || '');
    } catch (e) {
      onStatus({ event: 'connect_prepare_failed', detail: String(e && e.message ? e.message : e) });
      scheduleReconnect('getUrl 失败');
      return;
    }
    if (gen !== generation || closedByUser) return;

    // F03 非回环 WSS 硬门禁：在获取/生成票据与创建 socket 之前检查 URL（不发凭证、不浪费票据、不建连接）
    let parsedUrl = null;
    try { parsedUrl = new URL(targetUrl); } catch { parsedUrl = null; }
    const proto = parsedUrl ? parsedUrl.protocol : '';
    const hostLower = parsedUrl ? String(parsedUrl.hostname || '').toLowerCase() : '';
    const isLoopbackHost = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '[::1]' || hostLower === '::1';
    const schemeAllowed = proto === 'wss:' || (proto === 'ws:' && isLoopbackHost);
    if (!parsedUrl || !schemeAllowed) {
      onStatus({ event: 'insecure_ws_rejected', protocol: proto || 'invalid' });
      scheduleReconnect('非回环 ws:// 或非 WS 协议已拒绝（需 wss://）');
      return;
    }

    let credential = '';
    try {
      const credRaw = typeof getCredential === 'function' ? await getCredential() : '';
      credential = typeof credRaw === 'string' ? credRaw : (credRaw && (credRaw.relayTicket || credRaw.credential)) || '';
    } catch (e) {
      onStatus({ event: 'connect_prepare_failed', detail: String(e && e.message ? e.message : e) });
      scheduleReconnect('getCredential 失败');
      return;
    }
    if (gen !== generation || closedByUser) return;
    if (!targetUrl || !credential) {
      scheduleReconnect('URL 或票据为空');
      return;
    }

    let socket;
    try {
      socket = webSocketFactory(targetUrl);
    } catch (e) {
      onStatus({ event: 'socket_create_failed', detail: String(e && e.message ? e.message : e) });
      scheduleReconnect('WebSocket 创建失败');
      return;
    }
    ws = socket;

    let settled = false;
    const timeoutTimer = setTimeout(() => {
      if (settled || gen !== generation) return;
      try { socket.close(); } catch { /* ignore */ }
    }, connectTimeoutMs);
    timeoutTimer.unref?.();

    socket.addEventListener('open', () => {
      if (gen !== generation) { try { socket.close(); } catch { /* ignore */ } return; }
      settled = true;
      clearTimeout(timeoutTimer);
      socketOpen = true;
      // 首帧只发认证消息，credential 绝不拼入 URL
      try {
        socket.send(JSON.stringify({ type: 'relay_auth', role: 'controller', controllerId, credential }));
      } catch { try { socket.close(); } catch { /* ignore */ } }
    });

    socket.addEventListener('message', (ev) => {
      if (gen !== generation) return;
      handleRelayMessage(ev);
    });

    socket.addEventListener('close', (ev) => {
      if (gen !== generation) return;
      settled = true;
      clearTimeout(timeoutTimer);
      const wasConnected = connected;
      connected = false;
      socketOpen = false;
      ws = null;
      dropAllVirtualDevices(wasConnected ? 'Relay 隧道断开，在途指令标记 UNKNOWN 且不自动重发' : '隧道连接未建立');
      onStatus({ event: 'disconnected', code: ev && ev.code, reason: ev && ev.reason, wasConnected });
      scheduleReconnect('隧道 close');
    });

    socket.addEventListener('error', () => {
      // close 事件负责清理与重连调度，避免重复触发
    });
  }

  async function start() {
    closedByUser = false;
    await connect();
    // 等待首次认证结果（最多 connectTimeoutMs），让测试与启动流程知道首轮是否连上
    const t0 = Date.now();
    while (Date.now() - t0 < connectTimeoutMs) {
      if (connected || closedByUser) return { ok: connected, relaySessionId: currentRelaySessionId };
      await sleep(15);
    }
    return { ok: connected, relaySessionId: currentRelaySessionId };
  }

  async function stop() {
    closedByUser = true;
    generation += 1;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connected = false;
    socketOpen = false;
    dropAllVirtualDevices('客户端主动停止');
    const cur = ws;
    ws = null;
    if (cur) {
      try { cur.close(1000, 'client stop'); } catch { /* ignore */ }
      const t0 = Date.now();
      while (cur.readyState !== 3 && Date.now() - t0 < 800) await sleep(20);
      try { cur.close(); } catch { /* ignore */ }
    }
  }

  /** 控制器→Relay 控制帧白名单发送：仅放行 relay_kick_device，离线或超缓冲返回 false，绝不缓存补发 */
  function sendControl(obj) {
    if (!obj || typeof obj !== 'object' || obj.type !== 'relay_kick_device' || typeof obj.deviceId !== 'string' || !obj.deviceId) {
      return false;
    }
    return rawSend({ type: 'relay_kick_device', deviceId: obj.deviceId });
  }

  return {
    start,
    connect,
    stop,
    sendControl,
    get connected() { return connected; },
    get socketOpen() { return socketOpen; },
    get relaySessionId() { return currentRelaySessionId; },
    get virtualDeviceCount() { return virtualDevices.size; },
    getStats: () => ({ connected, socketOpen, virtualDevices: virtualDevices.size, attempt }),
  };
}
