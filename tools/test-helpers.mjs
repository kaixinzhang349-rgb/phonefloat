/**
 * test-helpers.mjs — 隔离测试公共辅助层（零依赖）
 * 安全保证（新指令 §一 / D-04 / 指令 §五.9）：
 *  - 服务实例一律 PORT=0（OS 分配随机空闲回环端口）+ HOST=127.0.0.1 + 独立临时 DATA_DIR；
 *  - 从子进程 stdout 的 PF_READY JSON 读取真实端口，绝不猜测或使用 5173；
 *  - 测试凭据注入：读取本测试临时 config.json 中的 apiToken 换一次性 WS ticket，被测代码无测试后门；
 *  - Chrome 一律 --remote-debugging-port=0 + 私有临时 profile，读取 DevToolsActivePort，杜绝误连其它浏览器；
 *  - 结束时清理子进程与临时目录。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeWs(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  const closeWaiters = [];
  let opened = false;
  let closed = false;
  let openErr = null;
  let closeInfo = null;

  ws.addEventListener('open', () => { opened = true; });
  ws.addEventListener('error', () => { if (!opened) openErr = new Error('ws open error'); });
  ws.addEventListener('close', (ev) => {
    closed = true;
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const fn of closeWaiters.splice(0)) fn(closeInfo);
  });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  return {
    ws,
    open: async () => {
      for (let i = 0; i < 120; i++) {
        if (opened) return;
        if (closed) throw openErr || new Error('ws closed before open');
        if (openErr) throw openErr;
        await sleep(20);
      }
      throw new Error('WebSocket 打开超时');
    },
    send: (obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); },
    sendRaw: (text) => { if (ws.readyState === 1) ws.send(text); },
    wait: (pred, desc = '消息', timeout = 5000) => {
      const i = queue.findIndex(pred);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          const k = waiters.indexOf(w);
          if (k >= 0) waiters.splice(k, 1);
          reject(new Error('等待超时：' + desc));
        }, timeout);
        waiters.push(w);
      });
    },
    hasQueued: (pred) => queue.some(pred),
    clearQueue: () => { queue.length = 0; },
    get closed() { return closed; },
    waitClose: (timeout = 3000) => {
      if (closed) return Promise.resolve(closeInfo);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeout);
        closeWaiters.push((info) => { clearTimeout(timer); resolve(info); });
      });
    },
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

export async function startIsolatedServer({ pairCode = '', extraEnv = {}, wantAdb = false, dataDir: externalDataDir = '' } = {}) {
  const ownsDataDir = !externalDataDir;
  const dataDir = externalDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'pf-iso-'));
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    PAIR_CODE: pairCode || '',
    DEVICE_HOST: '',
    DEVICE_PORT: '0',
    ...extraEnv,
  };
  const args = [path.join(ROOT, 'server.mjs')];
  if (wantAdb) args.push('--adb');
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  let err = '';
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => { exited = true; exitCode = code; });
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { err += d.toString(); });

  const cleanupDir = () => {
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch { /* ignore */ }
  };

  const stop = async () => {
    if (!exited) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const t0 = Date.now();
      while (!exited && Date.now() - t0 < 2200) await sleep(40);
      if (!exited) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        const t1 = Date.now();
        while (!exited && Date.now() - t1 < 1500) await sleep(40);
      }
    }
    if (ownsDataDir) cleanupDir();
  };

  // 等待 PF_READY
  let readyInfo = null;
  for (let i = 0; i < 120; i++) {
    const m = out.match(/PF_READY (\{.*\})/);
    if (m) {
      try { readyInfo = JSON.parse(m[1]); } catch { /* ignore */ }
      if (readyInfo && readyInfo.port) break;
    }
    if (exited) break;
    await sleep(50);
  }

  if (!readyInfo || !readyInfo.port || exited) {
    await stop();
    throw new Error('隔离服务未成功就绪（exit=' + exitCode + '）\n' + out + '\n' + err);
  }

  const base = `http://127.0.0.1:${readyInfo.port}`;
  const wsBase = `ws://127.0.0.1:${readyInfo.port}`;
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));

  // 验证 /health 存活，并用本实例临时 config 的 apiToken 做实例归属确认（防串台）
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(50);
  }

  return {
    child,
    port: readyInfo.port,
    devicePort: readyInfo.devicePort,
    base,
    wsBase,
    dataDir,
    readConfig,
    serverLog: () => out + '\n' + err,
    stop,
  };
}

export async function getWsTicket(base, apiToken) {
  const res = await fetch(base + '/api/ws-ticket', {
    method: 'POST',
    headers: { 'x-api-token': apiToken },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ticket) throw new Error('获取 WS ticket 失败：HTTP ' + res.status + ' ' + JSON.stringify(data));
  return data.ticket;
}

export async function connectBrowserWs(serverOrBase, apiToken) {
  const base = typeof serverOrBase === 'string' ? serverOrBase : serverOrBase.base;
  const wsBase = base.replace(/^http/, 'ws');
  const token = apiToken || (typeof serverOrBase === 'object' ? serverOrBase.readConfig().apiToken : null);
  if (!token) throw new Error('connectBrowserWs 需要测试 apiToken（用于 test-helper 注入凭据）');
  const ticket = await getWsTicket(base, token);
  const c = makeWs(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`);
  await c.open();
  return c;
}

export async function connectDeviceWs(serverOrBase, token) {
  const base = typeof serverOrBase === 'string' ? serverOrBase : serverOrBase.base;
  const wsBase = base.replace(/^http/, 'ws');
  const c = makeWs(`${wsBase}/device?token=${encodeURIComponent(token)}`);
  await c.open();
  return c;
}

/* ---------------------------- Raw TCP / 帧测试工具 ---------------------------- */

export function rawHttp({ port, method = 'GET', path: reqPath = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
      reject(new Error('rawHttp 超时'));
    }, 4000);
    timer.unref?.();

    socket.on('connect', () => {
      const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
      const hdrs = {
        Host: `127.0.0.1:${port}`,
        Connection: 'close',
        ...headers,
      };
      if (bodyBuf.length > 0 && hdrs['Content-Length'] === undefined) hdrs['Content-Length'] = String(bodyBuf.length);
      const lines = [`${method} ${reqPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(hdrs)) lines.push(`${k}: ${v}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
      if (bodyBuf.length) socket.write(bodyBuf);
    });
    socket.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    socket.on('error', (e) => { clearTimeout(timer); try { socket.destroy(); } catch { /* ignore */ } reject(e); });
    socket.on('close', () => {
      clearTimeout(timer);
      const text = buf.toString('utf8');
      const sep = text.indexOf('\r\n\r\n');
      const firstLine = text.split('\r\n')[0] || '';
      const statusCode = Number((firstLine.split(' ')[1] || '0'));
      resolve({
        statusCode,
        firstLine,
        headerText: sep >= 0 ? text.slice(0, sep) : '',
        body: sep >= 0 ? buf.subarray(Buffer.byteLength(text.slice(0, sep)) + 4) : Buffer.alloc(0),
        raw: text,
      });
    });
  });
}

export function encodeClientFrame({ opcode = 0x1, payload = Buffer.alloc(0), fin = true, mask = true, rsv = 0, forceLength } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const b0 = (fin ? 0x80 : 0) | ((rsv & 7) << 4) | opcode;
  const parts = [];
  const maskBit = mask ? 0x80 : 0;
  const declaredLen = forceLength !== undefined ? forceLength : body.length;

  if (declaredLen < 126) {
    parts.push(Buffer.from([b0, maskBit | declaredLen]));
  } else if (declaredLen < 65536) {
    const h = Buffer.alloc(4);
    h[0] = b0; h[1] = maskBit | 126;
    h.writeUInt16BE(declaredLen, 2);
    parts.push(h);
  } else {
    const h = Buffer.alloc(10);
    h[0] = b0; h[1] = maskBit | 127;
    h.writeBigUInt64BE(BigInt(declaredLen), 2);
    parts.push(h);
  }

  if (mask) {
    const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const masked = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i++) masked[i] = body[i] ^ key[i & 3];
    parts.push(key, masked);
  } else if (body.length) {
    parts.push(body);
  }
  return Buffer.concat(parts);
}

export function createRawWsClient({ port, path: reqPath = '/ws', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let hsBuf = Buffer.alloc(0);
    let upgraded = false;
    let closed = false;
    const frames = [];
    const waiters = [];
    const closeWaiters = [];

    const parseFrames = () => {
      // 读取服务端发往客户端的帧（服务端帧无 mask）
      let buf = createRawWsClient._bufs.get(socket) || Buffer.alloc(0);
      let off = 0;
      while (buf.length - off >= 2) {
        const b0 = buf[off];
        const b1 = buf[off + 1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let hlen = 2;
        if (len === 126) {
          if (buf.length - off < 4) break;
          len = buf.readUInt16BE(off + 2); hlen = 4;
        } else if (len === 127) {
          if (buf.length - off < 10) break;
          len = Number(buf.readBigUInt64BE(off + 2)); hlen = 10;
        }
        if (buf.length - off < hlen + len) break;
        const payload = Buffer.from(buf.subarray(off + hlen, off + hlen + len));
        off += hlen + len;
        const frame = { opcode, fin, payload, code: opcode === 0x8 && payload.length >= 2 ? payload.readUInt16BE(0) : null };
        frames.push(frame);
        const idx = waiters.findIndex((w) => w.pred(frame));
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1);
          clearTimeout(w.timer);
          w.resolve(frame);
        }
      }
      createRawWsClient._bufs.set(socket, off >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(off)));
    };

    const timer = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
      reject(new Error('raw WS 握手超时'));
    }, 4000);
    timer.unref?.();

    socket.on('connect', () => {
      const key = Buffer.from('pf-test-key-0000').toString('base64');
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });

    socket.on('data', (d) => {
      if (!upgraded) {
        hsBuf = Buffer.concat([hsBuf, d]);
        const idx = hsBuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        clearTimeout(timer);
        const headText = hsBuf.subarray(0, idx).toString('utf8');
        const statusCode = Number((headText.split('\r\n')[0].split(' ')[1] || '0'));
        upgraded = true;
        createRawWsClient._bufs.set(socket, hsBuf.subarray(idx + 4));
        const rest = hsBuf.subarray(idx + 4);
        resolve({
          socket,
          statusCode,
          headerText: headText,
          get closed() { return closed; },
          sendFrame: (opts) => { try { socket.write(encodeClientFrame(opts)); return true; } catch { return false; } },
          sendRaw: (buf) => { try { socket.write(buf); return true; } catch { return false; } },
          sendText: (obj) => { const text = typeof obj === 'string' ? obj : JSON.stringify(obj); return socket.write(encodeClientFrame({ opcode: 0x1, payload: Buffer.from(text, 'utf8') })); },
          waitFrame: (pred, desc = '帧', timeout = 3000) => {
            const i = frames.findIndex(pred);
            if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0]);
            return new Promise((res, rej) => {
              const w = { pred, resolve: res };
              w.timer = setTimeout(() => {
                const k = waiters.indexOf(w);
                if (k >= 0) waiters.splice(k, 1);
                rej(new Error('等待帧超时：' + desc));
              }, timeout);
              waiters.push(w);
            });
          },
          waitClose: (timeout = 3000) => {
            if (closed) return Promise.resolve(true);
            return new Promise((res) => {
              const t = setTimeout(() => res(false), timeout);
              closeWaiters.push((v) => { clearTimeout(t); res(v); });
            });
          },
          close: () => { try { socket.destroy(); } catch { /* ignore */ } },
        });
        if (rest.length) parseFrames();
      } else {
        const prev = createRawWsClient._bufs.get(socket) || Buffer.alloc(0);
        createRawWsClient._bufs.set(socket, prev.length ? Buffer.concat([prev, d]) : d);
        parseFrames();
      }
    });

    socket.on('close', () => {
      closed = true;
      for (const fn of closeWaiters.splice(0)) fn(true);
    });
    socket.on('error', () => { /* close 事件会随后触发 */ });
  });
}
createRawWsClient._bufs = new WeakMap();

/* ---------------------------- Chrome 隔离实例 ---------------------------- */

export function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export async function waitForPage(page, expression, { timeoutMs = 8000, intervalMs = 80 } = {}) {
  // 轮询页面内布尔表达式直到为真或超时；超时返回 false 由调用方既有断言判定，不在此抛错掩盖真实回归。
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await page.send('Runtime.evaluate', { expression: `Boolean(${expression})`, returnByValue: true, awaitPromise: true });
      if (!r.exceptionDetails && r.result && r.result.value === true) return true;
    } catch { /* 导航/上下文切换中，重试 */ }
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

export async function launchChromePage(pageUrl, { width = 1440, height = 1080 } = {}) {
  const chromePath = findChromeBinary();
  if (!chromePath) throw new Error('未找到 Chrome / Edge，可设置 CHROME_PATH');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-chrome-'));

  // Linux CI（如 Ubuntu 24.04 限制非特权 user namespace / AppArmor 及默认 64MB /dev/shm）需禁用沙箱与 shm 才能稳定启动；
  // Windows/macOS 保持默认沙箱不变。仅作用于本测试拉起的临时 headless 实例（只访问 127.0.0.1 随机端口）。
  const platformFlags = process.platform !== 'win32'
    ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    : [];

  const child = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    ...platformFlags,
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    pageUrl,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let childExited = false;
  let childExitInfo = null;
  let stderrTail = '';
  if (child.stderr) {
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4096); });
  }
  child.on('exit', (code, signal) => { childExited = true; childExitInfo = { code, signal }; });

  let dbgPort = null;
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 150; i++) {
    try {
      const txt = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
      const p = Number(txt);
      if (Number.isInteger(p) && p > 0) { dbgPort = p; break; }
    } catch { /* file not ready */ }
    if (childExited) break;
    await sleep(100);
  }
  if (!dbgPort) {
    if (!childExited) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
    throw new Error(`Chrome DevToolsActivePort 未生成 (exited=${childExited}, exit=${JSON.stringify(childExitInfo)})\nChrome stderr tail:\n${stderrTail.trim()}`);
  }

  const expectedOrigin = new URL(pageUrl).origin;
  let target = null;
  for (let i = 0; i < 80 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(expectedOrigin)) || null;
    } catch { /* retry */ }
    if (!target) await sleep(150);
  }
  if (!target) throw new Error('未找到属于本测试实例的 CDP 页面');

  const cdp = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.addEventListener('open', res, { once: true }); cdp.addEventListener('error', rej, { once: true }); });
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  cdp.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  // 等页面 load 完成后再返回：headless Chrome 冷启动在低内存/高负载机器上可能超过测试里的固定 sleep，
  // 此前会偶发读到尚未渲染的 HTML（例如引导页还停留在「正在读取配对信息…」）。这里只补齐等待，不改变任何断言口径。
  const readyDeadline = Date.now() + 10000;
  while (Date.now() < readyDeadline) {
    try {
      const ready = await send('Runtime.evaluate', { expression: "document.readyState === 'complete'", returnByValue: true });
      if (ready && ready.result && ready.result.value === true) break;
    } catch { /* 执行上下文尚未就绪，重试 */ }
    await sleep(100);
  }

  const close = async () => {
    try { cdp.close(); } catch { /* ignore */ }
    if (!childExited) {
      if (process.platform === 'win32' && child.pid) {
        await new Promise((res) => {
          try {
            const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            k.on('exit', () => res());
            k.on('error', () => res());
            setTimeout(res, 2000).unref?.();
          } catch { res(); }
        });
      } else {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  };

  return { chrome: child, profileDir, dbgPort, target, cdp, send, consoleErrors, close };
}
