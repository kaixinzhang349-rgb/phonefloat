#!/usr/bin/env node
/**
 * 模拟手机设备：走与 Android App 完全相同的协议，用于没真机时联调 / 演示 / 测试。
 *
 * 用法：
 *   node tools/sim-phone.mjs --code 123456 --name 备用机
 *   node tools/sim-phone.mjs --token pfd_xxx --name 备用机
 *   node tools/sim-phone.mjs --server http://127.0.0.1:5173 --code 123456 --no-ack
 *
 * 行为：先 POST /api/pair 用配对码换 token（若未给 --token），再连 /device，
 * 收到 cmd 默认 30ms 后回 ack（--no-ack 可关掉，用来观察超时）。
 */
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const SERVER = arg('server', process.env.PF_SERVER || 'http://127.0.0.1:5173').replace(/\/+$/, '');
const PAIR_CODE = arg('code', process.env.PF_CODE || '');
let token = arg('token', process.env.PF_TOKEN || '');
const NAME = arg('name', '模拟手机');
const MODEL = arg('model', 'SimPhone');
const AUTO_ACK = !argv.includes('--no-ack');
const stamp = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

if (typeof WebSocket === 'undefined') {
  console.error(`当前 Node ${process.version} 没有内置 WebSocket；本工具需要 Node 22+（server.mjs 本身仍可在 Node 18 运行）。`);
  console.error('请改用 Node 22 运行，例如：node tools/sim-phone.mjs --code 123456 --name 备用机');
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
  console.log(stamp(), `配对成功 ${data.deviceId}（${data.name}），token 已保存在内存中`);
}

function connect() {
  const wsUrl = SERVER.replace(/^http/i, 'ws') + '/device?token=' + encodeURIComponent(token);
  console.log(stamp(), '连接 ' + SERVER.replace(/^http/i, 'ws') + '/device');
  const ws = new WebSocket(wsUrl);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'hello', model: MODEL, android: '15', platform: 'simulator', volume: 8, maxVolume: 15 }));
    console.log(stamp(), '已连接，等待指令（Ctrl+C 退出）');
  });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'cmd') {
      const extra = msg.dir ? ` dir=${msg.dir}` : msg.value !== undefined ? ` value=${msg.value}` : msg.x !== undefined ? ` x=${msg.x} y=${msg.y}` : msg.delta !== undefined ? ` delta=${msg.delta}` : '';
      console.log(stamp(), `收到 #${msg.id} ${msg.action}${extra}`);
      if (AUTO_ACK) {
        setTimeout(() => {
          try { ws.send(JSON.stringify({ type: 'ack', id: msg.id, ok: true, detail: 'sim' })); } catch { /* ignore */ }
        }, 30);
      }
    } else if (msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    } else if (msg.type === 'welcome') {
      console.log(stamp(), `欢迎信息：${msg.deviceId} / ${msg.name}`);
    } else if (msg.type === 'error') {
      console.log(stamp(), '服务端错误：' + msg.detail);
    }
  });
  ws.addEventListener('close', () => {
    console.log(stamp(), '连接关闭，5 秒后重连（token 失效则请重新配对）');
    setTimeout(run, 5000);
  });
  ws.addEventListener('error', () => {
    console.log(stamp(), '连接失败：token 可能已被移除，或服务未启动');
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
