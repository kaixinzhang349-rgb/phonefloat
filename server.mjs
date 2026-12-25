#!/usr/bin/env node
/**
 * PhoneFloat 2.0 本地服务（零第三方依赖）
 *
 * 传输后端（自动选择，优先级从高到低）：
 *   1. device —— 已联网手机 App 经 /device 连入（token；可经反向隧道暴露到公网）
 *   2. adb    —— 电脑 adb 控制 USB / 局域网手机（--adb 且检测到设备）
 *   3. mock   —— 纯演示（默认）
 *
 * 端点：
 *   GET  /health、/api/status、/api/command
 *   POST /api/pair（配对码换 token）、/api/command
 *   WS   /ws（浏览器控制台）、/device?token=...（手机）
 * 持久化：data/config.json（设备 token 哈希、宏、API token、公网地址）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || '127.0.0.1';
const WANT_ADB = process.argv.includes('--adb');
const ADB = process.env.ADB_PATH || 'adb';
const PAIR_CODE_ENV = String(process.env.PAIR_CODE || '').trim();
const PAIR_TTL_MS = 10 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n) => crypto.randomBytes(n).toString('hex');
const genCode = () => String(crypto.randomInt(100000, 1000000));

/* ---------------------------- 持久化 ---------------------------- */

function defaultMacros() {
  return [
    { id: 'preset-meeting', name: '会议模式（静音+暂停）', builtin: true, steps: [{ action: 'setVolume', value: 0, waitMs: 150 }, { action: 'tap', x: 0.5, y: 0.45, waitMs: 0 }] },
    { id: 'preset-mute', name: '一键静音', builtin: true, steps: [{ action: 'setVolume', value: 0, waitMs: 0 }] },
    { id: 'preset-back-home', name: '返回桌面', builtin: true, steps: [{ action: 'back', waitMs: 120 }, { action: 'back', waitMs: 120 }, { action: 'home', waitMs: 0 }] },
    { id: 'preset-watch-two', name: '刷两条 + 暂停', builtin: true, steps: [{ action: 'swipe', dir: 'up', waitMs: 1200 }, { action: 'swipe', dir: 'up', waitMs: 1500 }, { action: 'tap', x: 0.5, y: 0.45, waitMs: 0 }] },
  ];
}

let config = { version: 2, devices: [], macros: [], settings: { publicUrl: '' }, apiToken: '' };

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (raw && typeof raw === 'object') config = { ...config, ...raw };
  } catch { /* 首次运行 */ }
  if (!config.apiToken) config.apiToken = 'pf_' + rand(24);
  if (!Array.isArray(config.devices)) config.devices = [];
  if (!Array.isArray(config.macros) || config.macros.length === 0) config.macros = defaultMacros();
  if (!config.settings || typeof config.settings !== 'object') config.settings = { publicUrl: '' };
}

function saveConfig() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (e) {
    console.warn('[config] 保存失败：' + e.message);
  }
}

/* ---------------------------- 运行时状态 ---------------------------- */

const phone = { volume: 8, maxVolume: 15 };
const adbState = { enabled: WANT_ADB, ok: false, serial: '', device: '等待检测设备', w: 1080, h: 2400 };
const pairing = { code: PAIR_CODE_ENV || genCode(), expiresAt: PAIR_CODE_ENV ? 0 : Date.now() + PAIR_TTL_MS };
const pairGuard = { fails: 0, resetAt: 0 }; // 每 IP 级别略粗，全局每分钟最多失败 8 次

const browserClients = new Set();
const deviceClients = new Map(); // deviceId -> client
let activeDeviceId = null;
const pending = new Map(); // cmdId -> { resolve, deviceId }
let cmdSeq = 0;

const auto = { running: false, count: 0, intervalMs: 8000, jitterPct: 20, likeEvery: 0, likes: 0, timer: null };
let macroRun = { running: false, id: null, name: '', index: 0, total: 0 };

function transportMode() {
  if (activeDeviceId && deviceClients.has(activeDeviceId)) return 'device';
  if (adbState.ok) return 'adb';
  return 'mock';
}

function deviceName(id) {
  const d = config.devices.find((x) => x.id === id);
  return d ? d.name : '未知设备';
}

function routinePublic() {
  return {
    auto: { running: auto.running, count: auto.count, intervalMs: auto.intervalMs, jitterPct: auto.jitterPct, likeEvery: auto.likeEvery, likes: auto.likes },
    macro: { running: macroRun.running, id: macroRun.id, name: macroRun.name, index: macroRun.index, total: macroRun.total },
  };
}

function publicState() {
  const mode = transportMode();
  return {
    mode,
    volume: phone.volume,
    maxVolume: phone.maxVolume,
    device: mode === 'device' ? deviceName(activeDeviceId) : mode === 'adb' ? adbState.device : '演示设备（Mock）',
    hasDevice: mode !== 'mock',
    activeDeviceId: mode === 'device' ? activeDeviceId : null,
    devices: config.devices.map((d) => ({ id: d.id, name: d.name, online: deviceClients.has(d.id), model: d.model || '', lastSeen: d.lastSeen || 0 })),
    pairCode: pairing.code,
    pairExpiresAt: pairing.expiresAt,
    publicUrl: config.settings.publicUrl || '',
    apiToken: config.apiToken,
    macros: config.macros,
    routine: routinePublic(),
  };
}

/* ---------------------------- WebSocket ---------------------------- */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  let header;
  if (body.length < 126) header = Buffer.from([0x80 | opcode, body.length]);
  else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(body.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
  return Buffer.concat([header, body]);
}

function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return false; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
  socket.setNoDelay(true);
  return true;
}

function makeClient(socket, kind) {
  let buffer = Buffer.alloc(0);
  const client = {
    kind, closed: false, lastSeen: Date.now(), deviceId: '',
    send(text) {
      if (client.closed) return;
      try { socket.write(encodeFrame(0x1, text)); } catch { client.closed = true; }
    },
    sendJson(obj) { client.send(JSON.stringify(obj)); },
    close() {
      if (client.closed) return;
      try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch { /* ignore */ }
      client.closed = true;
      try { socket.destroy(); } catch { /* ignore */ }
    },
    feed(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let len = buffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + len) return;
        let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const decoded = Buffer.alloc(len);
          for (let i = 0; i < len; i++) decoded[i] = payload[i] ^ mask[i & 3];
          payload = decoded;
        }
        buffer = buffer.subarray(offset + maskLen + len);
        if (opcode === 0x8) {
          try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch { /* ignore */ }
          client.closed = true; try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
        if (opcode === 0x9) { try { socket.write(encodeFrame(0xa, payload)); } catch { /* ignore */ } continue; }
        if (opcode === 0x1) {
          client.lastSeen = Date.now();
          try { onClientText(client, payload.toString('utf8')); } catch (e) { console.warn('[ws] 处理消息出错：' + e.message); }
        }
      }
    },
  };
  return client;
}

function broadcastToBrowsers(obj) { const text = JSON.stringify(obj); for (const c of browserClients) c.send(text); }
function broadcastState() { broadcastToBrowsers({ type: 'state', ...publicState() }); }
function broadcastRoutine() { broadcastToBrowsers({ type: 'routine', ...routinePublic() }); }
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');

/** 审计日志落盘：一行一条 JSON（不含 token / 设备凭据）。 */
function audit(kind, detail = '', extra = {}) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const rec = { ts: new Date().toISOString(), kind: String(kind || ''), detail: String(detail || '').slice(0, 500) };
    for (const k of Object.keys(extra || {})) if (!/token|secret|hash|key/i.test(k)) rec[k] = extra[k];
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(rec) + '\n');
  } catch { /* 审计写入失败不影响主流程 */ }
}

function logEvent(text, level = 'info') {
  broadcastToBrowsers({ type: 'event', text: String(text), level, time: Date.now() });
  audit('event.' + level, text);
  if (level === 'error') console.warn('[event] ' + text);
}

/* ---------------------------- ADB ---------------------------- */

function adbExec(args, timeout = 5000) {
  return new Promise((resolve) => {
    const finalArgs = (adbState.serial ? ['-s', adbState.serial, ...args] : args).map(String);
    execFile(ADB, finalArgs, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), detail: err ? (String(stderr || '').trim() || err.message).slice(0, 200) : '' });
    });
  });
}

function refreshAdb() {
  if (!adbState.enabled) return;
  const ver = spawnSync(ADB, ['version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (ver.error || ver.status !== 0) { adbState.ok = false; adbState.device = '未找到 adb（回退演示）'; console.warn(`[adb] 未找到 adb（${ADB}），回退演示模式`); return; }
  const dev = spawnSync(ADB, ['devices'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
  const rows = String(dev.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('List of devices')).map((l) => l.split(/\s+/)).filter((p) => p[1] === 'device');
  if (!rows.length) { adbState.ok = false; adbState.serial = ''; adbState.device = '未检测到已授权设备'; console.warn('[adb] 没有 device 状态设备：请插线并允许 USB 调试'); return; }
  adbState.serial = rows[0][0];
  const size = spawnSync(ADB, ['-s', adbState.serial, 'shell', 'wm', 'size'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
  const out = String(size.stdout || '');
  const m = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
  if (m) { adbState.w = Number(m[1]); adbState.h = Number(m[2]); }
  const model = spawnSync(ADB, ['-s', adbState.serial, 'shell', 'getprop', 'ro.product.model'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  const name = String(model.stdout || '').trim();
  adbState.ok = true;
  adbState.device = name ? `${name}（${adbState.serial}）` : adbState.serial;
  const vol = spawnSync(ADB, ['-s', adbState.serial, 'shell', 'cmd', 'media_session', 'volume', '--stream', '3', '--get'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  const vm = String(vol.stdout || '').match(/volume is (\d+) in range \[(\d+)\.\.(\d+)\]/);
  if (vm) { phone.volume = Number(vm[1]); phone.maxVolume = Number(vm[3]); }
  console.log(`[adb] 已连接 ${adbState.device}，屏幕 ${adbState.w}x${adbState.h}，媒体音量 ${phone.volume}/${phone.maxVolume}`);
}

async function runAdbAction(cmd) {
  const { w, h } = adbState;
  switch (cmd.action) {
    case 'swipe': {
      const up = cmd.dir !== 'down';
      const x = Math.round(w * 0.5);
      const y1 = Math.round(h * (up ? 0.74 : 0.28));
      const y2 = Math.round(h * (up ? 0.28 : 0.74));
      return adbExec(['shell', 'input', 'swipe', x, y1, x, y2, 200]);
    }
    case 'tap': return adbExec(['shell', 'input', 'tap', Math.round(cmd.x * w), Math.round(cmd.y * h)]);
    case 'back': return adbExec(['shell', 'input', 'keyevent', '4']);
    case 'home': return adbExec(['shell', 'input', 'keyevent', '3']);
    case 'volume':
      phone.volume = clamp(phone.volume + cmd.delta, 0, phone.maxVolume);
      return adbExec(['shell', 'input', 'keyevent', cmd.delta > 0 ? '24' : '25']);
    case 'setVolume':
      phone.volume = clamp(cmd.value, 0, phone.maxVolume);
      return adbExec(['shell', 'cmd', 'media_session', 'volume', '--stream', '3', '--set', phone.volume]);
    default: return { ok: false, detail: '未知动作' };
  }
}

/* ---------------------------- 统一动作 ---------------------------- */

function normalizeCmd(raw) {
  const action = String(raw.action || '');
  switch (action) {
    case 'swipe': return { action, dir: raw.dir === 'down' ? 'down' : 'up' };
    case 'tap': return { action, x: clamp(Number(raw.x) || 0.5, 0, 1), y: clamp(Number(raw.y) || 0.45, 0, 1) };
    case 'back': case 'home': return { action };
    case 'volume': return { action, delta: Number(raw.delta) >= 0 ? 1 : -1 };
    case 'setVolume': return { action, value: clamp(Math.round(Number(raw.value) || 0), 0, phone.maxVolume) };
    case 'mute': return { action: 'setVolume', value: 0 };
    default: return null;
  }
}

function requestDevice(cmd, timeout = 4000) {
  return new Promise((resolve) => {
    const client = deviceClients.get(activeDeviceId);
    if (!client || client.closed) { resolve({ ok: false, detail: '设备离线' }); return; }
    const id = ++cmdSeq;
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, detail: '设备响应超时' }); }, timeout);
    pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, deviceId: client.deviceId });
    client.sendJson({ type: 'cmd', id, ...cmd });
  });
}

function mockAction(cmd) {
  if (cmd.action === 'setVolume') phone.volume = cmd.value;
  else if (cmd.action === 'volume') phone.volume = clamp(phone.volume + cmd.delta, 0, phone.maxVolume);
  return { ok: true, detail: 'mock' };
}

async function execAction(rawAction, payload = {}) {
  const cmd = normalizeCmd({ ...payload, action: rawAction });
  if (!cmd) return { ok: false, detail: '不支持的动作' };
  const mode = transportMode();
  let result;
  if (mode === 'device') {
    if (cmd.action === 'setVolume') { phone.volume = cmd.value; broadcastState(); }
    else if (cmd.action === 'volume') { phone.volume = clamp(phone.volume + cmd.delta, 0, phone.maxVolume); broadcastState(); }
    result = await requestDevice(cmd);
  } else if (mode === 'adb') {
    result = await runAdbAction(cmd);
  } else {
    result = mockAction(cmd);
  }
  if (cmd.action === 'volume' || cmd.action === 'setVolume') broadcastState();
  return { ...result, cmd };
}

/* ---------------------------- 自动浏览 & 宏 ---------------------------- */

function stopAuto(reason = '停止', silent = false) {
  if (!auto.running && !auto.timer) return;
  if (auto.timer) clearTimeout(auto.timer);
  auto.timer = null;
  const was = auto.running;
  auto.running = false;
  broadcastRoutine();
  if (was && !silent) logEvent(`自动浏览已停止（${reason}），共发送 ${auto.count} 次`);
}

function startAuto(msg) {
  const intervalMs = clamp(Math.round(Number(msg.intervalSec || 8) * 1000), 1000, 300000);
  const jitterPct = clamp(Math.round(Number(msg.jitterPct ?? 20)), 0, 50);
  const likeEvery = clamp(Math.round(Number(msg.likeEvery ?? 0)), 0, 50); // 每 N 次上滑顺手点赞一次；0=关
  if (auto.running) stopAuto('重新开始', true);
  auto.running = true;
  auto.count = 0;
  auto.likes = 0;
  auto.intervalMs = intervalMs;
  auto.jitterPct = jitterPct;
  auto.likeEvery = likeEvery;
  broadcastRoutine();
  logEvent(`自动浏览开始：每 ${(intervalMs / 1000).toFixed(1)} 秒 ±${jitterPct}%` + (likeEvery ? `，每 ${likeEvery} 次赞一下` : ''));
  const nextDelay = () => Math.max(400, intervalMs * (1 + (Math.random() * 2 - 1) * (jitterPct / 100)));
  const tick = async () => {
    if (!auto.running) return;
    auto.count += 1;
    broadcastRoutine();
    const r = await execAction('swipe', { dir: 'up' });
    if (!r.ok) logEvent(`自动浏览：上滑失败（${r.detail || '未知原因'}）`, 'error');
    if (!auto.running) return;
    if (auto.likeEvery > 0 && auto.count % auto.likeEvery === 0) {
      auto.likes += 1;
      broadcastRoutine();
      const lr = await execAction('tap', { x: 0.93, y: 0.63 });
      if (!lr.ok) logEvent(`自动浏览：点赞点击失败（${lr.detail || '未知原因'}）`, 'error');
      if (!auto.running) return;
    }
    auto.timer = setTimeout(tick, nextDelay());
  };
  auto.timer = setTimeout(tick, nextDelay());
}

function sanitizeMacro(m, forcedId) {
  const name = String((m && m.name) || '').trim().slice(0, 30) || '未命名宏';
  const steps = (Array.isArray(m && m.steps) ? m.steps : []).slice(0, 20).map((s) => {
    const action = String((s && s.action) || '');
    const out = { action, waitMs: clamp(Math.round(Number(s.waitMs) || 0), 0, 10000) };
    if (action === 'swipe') out.dir = s.dir === 'down' ? 'down' : 'up';
    else if (action === 'tap') { out.x = clamp(Number(s.x) || 0.5, 0, 1); out.y = clamp(Number(s.y) || 0.45, 0, 1); }
    else if (action === 'volume') out.delta = Number(s.delta) >= 0 ? 1 : -1;
    else if (action === 'setVolume') out.value = clamp(Math.round(Number(s.value) || 0), 0, phone.maxVolume);
    else if (action !== 'back' && action !== 'home') return null;
    return out;
  }).filter(Boolean);
  if (!steps.length) return null;
  return { id: forcedId, name, builtin: false, steps };
}

async function runMacroById(id, client) {
  const macro = config.macros.find((x) => x.id === id);
  if (!macro) { if (client) client.sendJson({ type: 'event', level: 'error', text: '宏不存在' }); return; }
  if (macroRun.running) { logEvent('已有宏正在运行，请稍候', 'error'); return; }
  if (auto.running) stopAuto('宏开始', true);
  macroRun = { running: true, id: macro.id, name: macro.name, index: 0, total: macro.steps.length };
  broadcastRoutine();
  logEvent(`运行宏：${macro.name}（${macro.steps.length} 步）`);
  for (let i = 0; i < macro.steps.length; i++) {
    macroRun.index = i;
    broadcastRoutine();
    const st = macro.steps[i];
    const payload = { ...st };
    delete payload.waitMs;
    const r = await execAction(st.action, payload);
    if (!r.ok) logEvent(`宏「${macro.name}」第 ${i + 1} 步失败：${r.detail || '未知原因'}`, 'error');
    if (st.waitMs > 0) await sleep(st.waitMs);
  }
  macroRun = { running: false, id: null, name: '', index: 0, total: 0 };
  broadcastRoutine();
  logEvent(`宏完成：${macro.name}`);
}

/* ---------------------------- 消息分发 ---------------------------- */

function onClientText(client, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  if (client.kind === 'device') handleDeviceMessage(client, msg);
  else handleBrowserMessage(client, msg);
}

async function handleBrowserMessage(client, msg) {
  switch (msg.type) {
    case 'hello':
      if (adbState.enabled && !adbState.ok) refreshAdb();
      client.sendJson({ type: 'hello', ...publicState() });
      return;
    case 'cmd': {
      const action = String(msg.action || '');
      const r = await execAction(action, msg);
      client.sendJson({ type: 'ack', action, ok: r.ok, detail: r.detail || '' });
      return;
    }
    case 'selectDevice': {
      const id = String(msg.id || '');
      if (!deviceClients.has(id)) { logEvent('选择设备失败：设备不在线', 'error'); return; }
      if (auto.running) stopAuto('切换设备', true);
      activeDeviceId = id;
      broadcastState();
      logEvent(`已切换设备：${deviceName(id)}`);
      return;
    }
    case 'renameDevice': {
      const d = config.devices.find((x) => x.id === msg.id);
      if (!d) return;
      const name = String(msg.name || '').trim().slice(0, 24);
      if (!name) return;
      d.name = name;
      saveConfig();
      broadcastState();
      logEvent(`设备已重命名：${name}`);
      return;
    }
    case 'forgetDevice': {
      const idx = config.devices.findIndex((x) => x.id === msg.id);
      if (idx < 0) return;
      const [d] = config.devices.splice(idx, 1);
      saveConfig();
      const c = deviceClients.get(d.id);
      if (c) { c.sendJson({ type: 'error', detail: 'device_removed' }); c.close(); }
      broadcastState();
      logEvent(`已移除设备：${d.name}`);
      return;
    }
    case 'newPairCode':
      pairing.code = genCode();
      pairing.expiresAt = Date.now() + PAIR_TTL_MS;
      broadcastToBrowsers({ type: 'pair', code: pairing.code, expiresAt: pairing.expiresAt });
      logEvent('已生成新的配对码');
      return;
    case 'rotateApiToken':
      rotateApiToken('控制台');
      return;
    case 'setPublicUrl': {
      const rawUrl = String(msg.url || '').trim().slice(0, 200);
      if (rawUrl && !/^https?:\/\//i.test(rawUrl)) { logEvent('公网地址需以 http(s):// 开头', 'error'); return; }
      config.settings.publicUrl = rawUrl.replace(/\/+$/, '');
      saveConfig();
      broadcastState();
      logEvent(config.settings.publicUrl ? `已保存公网地址：${config.settings.publicUrl}` : '已清空公网地址');
      return;
    }
    case 'runAuto': startAuto(msg); return;
    case 'stopAuto': stopAuto('手动停止'); return;
    case 'saveMacro': {
      const incoming = msg.macro || {};
      const id = String(incoming.id || '');
      const existing = config.macros.find((x) => x.id === id);
      if (existing && !existing.builtin) {
        const clean = sanitizeMacro(incoming, existing.id);
        if (!clean) { logEvent('保存宏失败：没有有效步骤', 'error'); return; }
        Object.assign(existing, clean);
        saveConfig();
        broadcastToBrowsers({ type: 'macros', macros: config.macros });
        broadcastState();
        logEvent(`宏已更新：${existing.name}`);
        if (msg.run) await runMacroById(existing.id, client);
      } else {
        const clean = sanitizeMacro(incoming, 'm_' + rand(3));
        if (!clean) { logEvent('保存宏失败：没有有效步骤', 'error'); return; }
        config.macros.push(clean);
        saveConfig();
        broadcastToBrowsers({ type: 'macros', macros: config.macros });
        broadcastState();
        logEvent(`宏已保存：${clean.name}`);
        if (msg.run) await runMacroById(clean.id, client);
      }
      return;
    }
    case 'duplicateMacro': {
      const m = config.macros.find((x) => x.id === msg.id);
      if (!m) return;
      const idx = config.macros.findIndex((x) => x.id === m.id);
      const copy = {
        id: 'm_' + rand(3),
        name: (m.name + ' 副本').slice(0, 30),
        builtin: false,
        steps: JSON.parse(JSON.stringify(m.steps || [])),
      };
      config.macros.splice(idx + 1, 0, copy);
      saveConfig();
      broadcastToBrowsers({ type: 'macros', macros: config.macros });
      broadcastState();
      logEvent(`宏已复制：${copy.name}`);
      return;
    }
    case 'moveMacro': {
      const idx = config.macros.findIndex((x) => x.id === msg.id);
      if (idx < 0) return;
      const j = idx + (msg.dir === 'down' ? 1 : -1);
      if (j < 0 || j >= config.macros.length) return;
      const tmp = config.macros[idx];
      config.macros[idx] = config.macros[j];
      config.macros[j] = tmp;
      saveConfig();
      broadcastToBrowsers({ type: 'macros', macros: config.macros });
      broadcastState();
      logEvent(`宏排序已调整：${config.macros[j].name} → 第 ${j + 1} 位`);
      return;
    }
    case 'deleteMacro': {
      const idx = config.macros.findIndex((x) => x.id === msg.id);
      if (idx < 0) return;
      if (config.macros[idx].builtin) { logEvent('内置宏不可删除', 'error'); return; }
      const [m] = config.macros.splice(idx, 1);
      saveConfig();
      broadcastToBrowsers({ type: 'macros', macros: config.macros });
      broadcastState();
      logEvent(`宏已删除：${m.name}`);
      return;
    }
    case 'runMacro': runMacroById(String(msg.id || ''), client); return;
    default:
      if (msg.type === 'ping') client.sendJson({ type: 'pong' });
  }
}

function handleDeviceMessage(client, msg) {
  const d = config.devices.find((x) => x.id === client.deviceId);
  if (d) { d.lastSeen = Date.now(); if (msg.type === 'hello') d.model = String(msg.model || '').slice(0, 60); }
  switch (msg.type) {
    case 'hello':
      if (typeof msg.volume === 'number') phone.volume = clamp(Math.round(msg.volume), 0, phone.maxVolume);
      if (typeof msg.maxVolume === 'number' && msg.maxVolume > 0) phone.maxVolume = clamp(Math.round(msg.maxVolume), 1, 30);
      saveConfig();
      broadcastState();
      logEvent(`设备就绪：${d ? d.name : client.deviceId}${msg.model ? '（' + msg.model + '）' : ''}`);
      return;
    case 'volume':
      if (typeof msg.volume === 'number') phone.volume = clamp(Math.round(msg.volume), 0, phone.maxVolume);
      if (typeof msg.maxVolume === 'number' && msg.maxVolume > 0) phone.maxVolume = clamp(Math.round(msg.maxVolume), 1, 30);
      broadcastState();
      return;
    case 'ack': {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve({ ok: Boolean(msg.ok), detail: String(msg.detail || '') }); }
      return;
    }
    case 'pong':
      return;
    default:
  }
}

function onDeviceDisconnected(client) {
  const id = client.deviceId;
  if (!id || deviceClients.get(id) !== client) return;
  deviceClients.delete(id);
  for (const [pid, p] of pending) {
    if (p.deviceId === id) { pending.delete(pid); p.resolve({ ok: false, detail: '设备已断开' }); }
  }
  if (auto.running) stopAuto('设备断开', true);
  if (activeDeviceId === id) activeDeviceId = deviceClients.keys().next().value || null;
  broadcastState();
  logEvent(`设备离线：${deviceName(id)}`);
}

/* ---------------------------- HTTP 辅助 ---------------------------- */

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req, limit = 8192) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function checkApiToken(req, bodyToken) {
  const header = String(req.headers['x-api-token'] || '');
  const auth = String(req.headers['authorization'] || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const given = header || bearer || String(bodyToken || '');
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(config.apiToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pairValid(code) {
  const c = String(code || '').trim();
  if (PAIR_CODE_ENV && c === PAIR_CODE_ENV) return true;
  return Boolean(c) && c === pairing.code && Date.now() < pairing.expiresAt;
}

function rotatePairCode() {
  pairing.code = genCode();
  pairing.expiresAt = Date.now() + PAIR_TTL_MS;
  broadcastToBrowsers({ type: 'pair', code: pairing.code, expiresAt: pairing.expiresAt });
}

function rotateApiToken(reason = '') {
  config.apiToken = 'pf_' + rand(24);
  saveConfig();
  broadcastState();
  logEvent('API token 已轮换' + (reason ? `（${reason}）` : '') + '：旧 token 立即失效');
  return config.apiToken;
}

/* ---------------------------- HTTP 服务 ---------------------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/health') {
    json(res, 200, { ok: true, mode: transportMode(), device: publicState().device, volume: phone.volume, maxVolume: phone.maxVolume, devicesOnline: deviceClients.size });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/pair') {
    const body = await readJson(req, 4096);
    if (!body) { json(res, 400, { ok: false, detail: '请求体不是合法 JSON' }); return; }
    const now = Date.now();
    if (now > pairGuard.resetAt) { pairGuard.fails = 0; pairGuard.resetAt = now + 60000; }
    const remote = String(req.socket && req.socket.remoteAddress || '');
    if (pairGuard.fails >= 8) { audit('pair.ratelimit', `remote=${remote}`); json(res, 429, { ok: false, detail: '配对尝试过于频繁，请 1 分钟后再试' }); return; }
    if (!pairValid(body.code)) { pairGuard.fails += 1; audit('pair.fail', `remote=${remote} reason=bad_or_expired_code`); json(res, 403, { ok: false, detail: '配对码错误或已过期' }); return; }
    pairGuard.fails = 0;
    audit('pair.ok', `remote=${remote}`);
    const name = (String(body.name || '').trim() || '我的手机').slice(0, 24);
    const token = 'pfd_' + rand(24);
    const id = 'd_' + rand(4);
    config.devices.push({
      id, name, tokenHash: sha(token), model: String(body.model || '').slice(0, 60),
      platform: String(body.platform || 'android').slice(0, 20), createdAt: Date.now(), lastSeen: 0,
    });
    saveConfig();
    rotatePairCode();
    broadcastState();
    logEvent(`新设备配对：${name}`);
    audit('pair.device', `remote=${remote} device=${id} name=${name}`);
    json(res, 200, { ok: true, deviceId: id, token, name, wsPath: '/device?token=' + encodeURIComponent(token) });
    return;
  }

  if (pathname.startsWith('/api/')) {
    const body = req.method === 'POST' ? await readJson(req, 8192) : {};
    if (!body && req.method === 'POST') { json(res, 400, { ok: false, detail: '请求体不是合法 JSON' }); return; }
    if (!checkApiToken(req, body && body.token)) { json(res, 401, { ok: false, detail: '缺少或错误的 x-api-token' }); return; }

    if (pathname === '/api/status') {
      const s = publicState();
      json(res, 200, {
        ok: true, mode: s.mode, device: s.device, volume: s.volume, maxVolume: s.maxVolume,
        devices: s.devices, routine: s.routine,
        macros: s.macros.map((m) => ({ id: m.id, name: m.name, builtin: Boolean(m.builtin), steps: (m.steps || []).length })),
      });
      return;
    }

    if (pathname === '/api/command') {
      if (req.method !== 'POST') { json(res, 405, { ok: false, detail: '请使用 POST' }); return; }
      const action = String(body.action || '');
      const r = await execAction(action, body);
      audit('api.command', `${action} ok=${r.ok}`);
      json(res, 200, { ok: r.ok, action, detail: r.detail || '' });
      return;
    }

    if (pathname === '/api/macros' && req.method === 'GET') {
      json(res, 200, { ok: true, macros: config.macros });
      return;
    }

    if (pathname === '/api/macros/run' && req.method === 'POST') {
      const id = String(body.id || '');
      const macro = config.macros.find((x) => x.id === id);
      if (!macro) { json(res, 404, { ok: false, detail: '宏不存在' }); return; }
      if (macroRun.running) { json(res, 409, { ok: false, detail: '已有宏正在运行' }); return; }
      await runMacroById(id, null);
      json(res, 200, { ok: true, id, name: macro.name, steps: (macro.steps || []).length });
      return;
    }

    if (pathname === '/api/auto' && req.method === 'POST') {
      const op = String(body.action || body.op || 'start');
      if (op === 'stop') {
        stopAuto('HTTP API');
        json(res, 200, { ok: true, running: false, ...routinePublic().auto });
        return;
      }
      startAuto(body);
      json(res, 200, { ok: true, running: true, ...routinePublic().auto });
      return;
    }

    if (pathname === '/api/token/rotate' && req.method === 'POST') {
      const next = rotateApiToken('HTTP API');
      json(res, 200, { ok: true, apiToken: next });
      return;
    }

    json(res, 404, { ok: false, detail: '未知 API 端点' });
    return;
  }

  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket') { socket.destroy(); return; }
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); } catch { socket.destroy(); return; }

  if (url.pathname === '/ws') {
    if (!acceptUpgrade(req, socket)) return;
    const client = makeClient(socket, 'browser');
    browserClients.add(client);
    const cleanup = () => { client.closed = true; browserClients.delete(client); };
    socket.on('data', (c) => client.feed(c));
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    return;
  }

  if (url.pathname === '/device') {
    const token = url.searchParams.get('token') || '';
    const dev = config.devices.find((x) => x.tokenHash === sha(token));
    if (!dev) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!acceptUpgrade(req, socket)) return;
    const old = deviceClients.get(dev.id);
    if (old) { old.sendJson({ type: 'error', detail: 'replaced' }); old.close(); }
    const client = makeClient(socket, 'device');
    client.deviceId = dev.id;
    deviceClients.set(dev.id, client);
    activeDeviceId = dev.id;
    const cleanup = () => { client.closed = true; onDeviceDisconnected(client); };
    socket.on('data', (c) => client.feed(c));
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    client.sendJson({ type: 'welcome', deviceId: dev.id, name: dev.name, volume: phone.volume, maxVolume: phone.maxVolume });
    saveConfig();
    broadcastState();
    logEvent(`设备上线：${dev.name}`);
    return;
  }

  socket.destroy();
});

setInterval(() => {
  const now = Date.now();
  for (const c of deviceClients.values()) {
    if (now - c.lastSeen > 45000) { c.close(); continue; }
    c.sendJson({ type: 'ping' });
  }
}, 15000).unref();

loadConfig();
saveConfig();
if (WANT_ADB) refreshAdb();

server.listen(PORT, HOST, () => {
  const mode = transportMode();
  console.log('');
  console.log('  PhoneFloat 2.0 工作台');
  console.log(`  控制台地址 : http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`  当前后端   : ${mode === 'adb' ? 'ADB 真机控制' : '演示模式（等手机联网接入）'}`);
  console.log(`  配对码     : ${pairing.code}${PAIR_CODE_ENV ? '（来自 PAIR_CODE，固定可用）' : '（10 分钟内有效）'}`);
  console.log(`  数据文件   : ${CONFIG_FILE}`);
  console.log('  手机接入   : App 填服务器地址 + 配对码；跨网需起反向隧道把本服务暴露到公网');
  console.log('');
});
