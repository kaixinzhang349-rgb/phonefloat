#!/usr/bin/env node
/**
 * 模拟手机设备（非真实手机，结果标注 simulated）：走与 Android App 相同的协议，用于没真机时联调 / 测试。
 *
 * 安全规则（新指令 §五.9）：不再默认连接 127.0.0.1:5173！必须显式传 --server（或 PF_SERVER 环境变量）。
 *
 * 用法：
 *   node tools/sim-phone.mjs --server http://127.0.0.1:<port> --code 123456 --name 备用机
 *   node tools/sim-phone.mjs --server http://127.0.0.1:<port> --token pfd_xxx
 *   node tools/sim-phone.mjs --server http://127.0.0.1:<port> --code 123456 --v2 --no-ack
 *   node tools/sim-phone.mjs --server http://127.0.0.1:<port> --code 123456 --v2 --drop-ack-once
 *
 * 参数：
 *   --v2              以 protocolVersion:2 握手，校验 expiresAt 单调预算、按 commandId 内存去重并回 executionStatus
 *   --no-ack          收到 cmd 不自动回 ack（观察超时/UNKNOWN 用）
 *   --drop-ack-once   仅第一条 cmd 故意不回 ack（模拟 ACK 丢失），后续正常回 ack
 */
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

const explicitServer = arg('server', process.env.PF_SERVER || '');
if (!explicitServer) {
  console.error('为安全起见 sim-phone.mjs 不再默认连接 127.0.0.1:5173（防止误连正在运行的正式服务）。');
  console.error('请显式指定隔离测试服务地址，例如：node tools/sim-phone.mjs --server http://127.0.0.1:<port> --code <配对码>');
  process.exit(2);
}
const SERVER = explicitServer.replace(/\/+$/, '');
const PAIR_CODE = arg('code', process.env.PF_CODE || '');
let token = arg('token', process.env.PF_TOKEN || '');
const NAME = arg('name', '模拟手机');
const MODEL = arg('model', 'SimPhone');
const AUTO_ACK = !argv.includes('--no-ack');
const V2 = argv.includes('--v2');
let dropAckOnce = argv.includes('--drop-ack-once');
let execCount = 0;
const dedupe = new Map(); // commandId -> ack object
const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

if (typeof WebSocket === 'undefined') {
  console.error(`当前 Node ${process.version} 没有内置 WebSocket；本模拟器需要 Node 22+。`);
  process.exit(1);
}

async function pair() {
  const res = await fetch(SERVER + '/api/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name: NAME, model: MODEL, platform: 'simulator' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error('配对失败：' + (data.detail || ('HTTP ' + res.status)));
  token = data.token;
  console.log(stamp(), `[SIMULATOR] 配对成功 ${data.deviceId}（${data.name}），token 仅保存在内存`);
}

function connect() {
  const wsUrl = SERVER.replace(/^http/i, 'ws') + '/device?token=' + encodeURIComponent(token);
  console.log(stamp(), '[SIMULATOR] 连接 ' + SERVER.replace(/^http/i, 'ws') + '/device（模拟设备，非真机）');
  const ws = new WebSocket(wsUrl);
  ws.addEventListener('open', () => {
    const hello = { type: 'hello', model: MODEL, android: '15', platform: 'simulator', volume: 8, maxVolume: 15 };
    if (V2) {
      hello.protocolVersion = 2;
      hello.clientVersion = 'sim-v2';
      hello.capabilities = ['dedupe', 'executionStatus'];
    }
    ws.send(JSON.stringify(hello));
    console.log(stamp(), `[SIMULATOR] 已连接（模式 ${V2 ? 'V2' : 'V1'}），等待指令（Ctrl+C 退出）`);
  });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'cmd') {
      const extra = msg.dir ? ` dir=${msg.dir}` : msg.value !== undefined ? ` value=${msg.value}` : msg.x !== undefined ? ` x=${msg.x} y=${msg.y}` : '';
      console.log(stamp(), `[SIMULATOR] 收到 #${msg.id} ${msg.action}${extra}${msg.commandId ? ' cid=' + msg.commandId.slice(0, 8) : ''}`);

      if (V2 && msg.commandId && dedupe.has(msg.commandId)) {
        // 重复指令：只回缓存结果，不增加实际执行计数
        const cached = dedupe.get(msg.commandId);
        try { ws.send(JSON.stringify({ ...cached, id: msg.id })); } catch { /* ignore */ }
        console.log(stamp(), '[SIMULATOR] 命中 commandId 去重缓存，未重复执行（execCount=' + execCount + '）');
        return;
      }

      if (V2 && msg.expiresAt) {
        const budget = Number(msg.expiresAt) - Number(msg.timestamp || Date.now());
        // 简化模拟单调预算：直接检查 TTL 是否已耗尽
        if (budget <= 0) {
          try { ws.send(JSON.stringify({ type: 'ack', id: msg.id, commandId: msg.commandId, ok: false, executionStatus: 'EXPIRED', detail: 'EXPIRED' })); } catch { /* ignore */ }
          return;
        }
      }

      if (!AUTO_ACK || dropAckOnce) {
        if (dropAckOnce) dropAckOnce = false;
        console.log(stamp(), '[SIMULATOR] 本指令故意不回 ACK（测试 ACK 丢失路径）');
        return;
      }

      execCount += 1;
      const ackObj = msg.commandId
        ? { type: 'ack', id: msg.id, commandId: msg.commandId, sessionId: msg.sessionId, ok: true, executionStatus: 'EXECUTED', detail: 'sim' }
        : { type: 'ack', id: msg.id, ok: true, detail: 'sim' };
      if (msg.commandId) dedupe.set(msg.commandId, ackObj);
      setTimeout(() => {
        try { ws.send(JSON.stringify(ackObj)); } catch { /* ignore */ }
      }, 30);
    } else if (msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    } else if (msg.type === 'welcome') {
      console.log(stamp(), `[SIMULATOR] 欢迎信息：${msg.deviceId} / ${msg.name}`);
    } else if (msg.type === 'error') {
      console.log(stamp(), '[SIMULATOR] 服务端错误：' + msg.detail);
      if (msg.detail === 'device_removed') { token = ''; }
    }
  });
  ws.addEventListener('close', () => {
    if (!token) {
      console.log(stamp(), '[SIMULATOR] 授权已被撤销（token 已清除），停止重连');
      process.exit(0);
    }
    console.log(stamp(), '[SIMULATOR] 连接关闭，5 秒后重连（Ctrl+C 退出）');
    setTimeout(run, 5000);
  });
  ws.addEventListener('error', () => {
    console.log(stamp(), '[SIMULATOR] 连接失败：token 可能已被移除，或服务未启动');
  });
}

async function run() {
  if (!token) {
    if (!PAIR_CODE) { console.error('需要 --token 或 --code（配对码见控制台「设备」页或服务启动日志）'); process.exit(2); }
    await pair();
  }
  connect();
}

run().catch((e) => { console.error(e.message); process.exit(1); });
