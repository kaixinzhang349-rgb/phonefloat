#!/usr/bin/env node
/**
 * broker-http-test.mjs — AP-6a 阶段 3 控制器路由、WAL 撤销闭环、限速、R1/信封契约与 R-REV-1～R-REV-7 集成测试
 *
 * 全程约束：
 *  - 常规用例仅绑定 127.0.0.1 与 OS 随机端口（port:0；子进程复用 listen(0) 后释放的预留回环端口）；
 *    用户批准的 RFC1918 私网直连专项（4B/5B）额外绑定本机真实 RFC1918 网卡 IP 与 OS 随机端口（port:0），验证非回环内核 socket 拓扑；
 *  - 临时 DATA_DIR（位于 os.tmpdir()），测试专用临时密钥与 token，绝不触碰正式 config / Token / 手机 / adb；
 *  - R-REV-7 通过真实 spawn 独立 OS Node 子进程验证重启恢复，绝不用同进程 new 对象冒充重启；
 *  - 每个失败分支均断言精确键集合，测试结束做文件级明文泄露扫描并清理所有子进程与临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSharedController, validateRelayUrlForClient, createInternalBrokerRpcVerifyAuth, resolveBrokerRateLimitIp } from '../src/shared-controller.mjs';
import { createRateGuard } from '../src/broker-rate-guard.mjs';
import { createRelayServer } from '../relay/relay-server.mjs';
import { isPrivateLanIPv4 } from '../src/connection-manager.mjs';
import { makeClient } from '../src/ws-codec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'rrev7-child-server.mjs');
const SC_MODULE_URL = pathToFileURL(path.join(ROOT, 'src', 'shared-controller.mjs')).href;

const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};
const keysSorted = (obj) => Object.keys(obj || {}).sort();

const THREE_KEYS = ['detail', 'errorCode', 'ok'];
const R1_SIX_KEYS = ['controllerId', 'deviceId', 'expiresAt', 'ok', 'relayTicket', 'relayUrl'];
const P2_EIGHT_KEYS = ['claimWindowExpiresAt', 'controllerId', 'deviceId', 'deviceName', 'ok', 'pairingId', 'reusedEnvelope', 'tokenEnvelope'];
const ENV_SEVEN_KEYS = ['alg', 'ciphertext', 'ephPubKey', 'expiresAt', 'iv', 'tag', 'v'];
const REV_EIGHT_KEYS = ['configCleaned', 'detail', 'deviceId', 'errorCode', 'journalPersisted', 'ok', 'revocationStatus', 'runtimeBlocked'];

function isExactKeys(obj, expected) {
  return JSON.stringify(keysSorted(obj)) === JSON.stringify(expected.slice().sort());
}
function isFail3(r, expectedCode = null) {
  return Boolean(r && r.body && r.body.ok === false && isExactKeys(r.body, THREE_KEYS)
    && (expectedCode === null || r.body.errorCode === expectedCode));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000, step = 25, desc = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    let v = false;
    try { v = await fn(); } catch { v = false; }
    if (v) return true;
    await sleep(step);
  }
  throw new Error('waitFor 超时：' + desc);
}

const tmpDirs = [];
const closers = [];
const allSensitive = new Set();
function newDir(tag = 'dir') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ap6a-' + tag + '-'));
  tmpDirs.push(d);
  return d;
}
function trackSecret(...vals) {
  for (const v of vals) if (typeof v === 'string' && v.length >= 12) allSensitive.add(v);
}

async function httpJson(method, url, body = undefined, headers = {}, rawBody = undefined) {
  const h = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!('content-type' in Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])))) h['content-type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['content-type'] = 'application/json';
  }
  const resp = await fetch(url, { method, headers: h, body: payload });
  const text = await resp.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: resp.status, headers: resp.headers, text, body: parsed };
}

/** 裸 HTTP WS 升级请求（支持自定义 Authorization 头并读取真实 HTTP 拒绝状态码；101 也返回 101） */
function wsUpgradeStatus(port, pathStr, extraHeaders = {}, targetHost = '127.0.0.1') {
  return new Promise((resolve) => {
    let done = false;
    const req = http.request({
      host: targetHost, port, path: pathStr,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...extraHeaders,
      },
    });
    const finish = (status) => {
      if (done) return;
      done = true;
      try { req.destroy(); } catch { /* ignore */ }
      resolve(status);
    };
    req.on('upgrade', (res, socket) => { try { socket.destroy(); } catch { /* ignore */ } finish(101); });
    req.on('response', (res) => { res.resume(); finish(res.statusCode || 0); });
    req.on('error', () => finish(0));
    req.setTimeout(3000, () => finish(0));
    req.end();
  });
}

function pickLocalRfc1918Ipv4() {
  const ips = [];
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const ni of list || []) {
        const fam = typeof ni.family === 'string' ? ni.family : (ni.family === 4 ? 'IPv4' : '');
        if (fam !== 'IPv4' || ni.internal || typeof ni.address !== 'string') continue;
        if (isPrivateLanIPv4(ni.address)) ips.push(ni.address);
      }
    }
  } catch { /* ignore */ }
  ips.sort((a, b) => (a.startsWith('192.168.') ? 0 : 1) - (b.startsWith('192.168.') ? 0 : 1) || a.localeCompare(b, undefined, { numeric: true }));
  return ips[0] || '';
}

/** 真实 WebSocket 客户端连接非回环地址并等待 welcome 帧（证明完整 WS 收发而不仅是 HTTP 状态码） */
function connectWsWelcome(wsUrl, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const finish = (err, msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(msg);
    };
    const timer = setTimeout(() => finish(new Error('WS welcome 超时：' + wsUrl.split('?')[0])), timeoutMs);
    ws.addEventListener('message', (ev) => {
      try {
        const m = JSON.parse(String(ev.data));
        if (m && m.type === 'welcome') finish(null, m);
      } catch { /* ignore */ }
    });
    ws.addEventListener('error', () => finish(new Error('WS error：' + wsUrl.split('?')[0])));
    ws.addEventListener('close', (ev) => { if (!settled) finish(new Error('WS 提前关闭 code=' + ev.code)); });
  });
}

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function decryptEnvelopeNode(envObj, privateKeyHex, pairingId, deviceNonce, infoText = 'phonefloat-broker-token-envelope-v1') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(privateKeyHex, 'hex'));
  const rawIkm = ecdh.computeSecret(Buffer.from(envObj.ephPubKey, 'base64url'));
  const ikm = rawIkm.length >= 32 ? rawIkm : Buffer.concat([Buffer.alloc(32 - rawIkm.length, 0), rawIkm]);
  const saltInput = Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x3a]), Buffer.from(deviceNonce, 'utf8')]);
  const salt = crypto.createHash('sha256').update(saltInput).digest();
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(infoText, 'utf8'), 32));
  const aad = Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x7c]), Buffer.from(deviceNonce, 'utf8')]);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envObj.iv, 'base64url'));
  d.setAAD(aad);
  d.setAuthTag(Buffer.from(envObj.tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(envObj.ciphertext, 'base64url')), d.final()]).toString('utf8');
}

async function pairEnvelopeHttp(baseUrl, apiToken, name = '信封测试机') {
  const b1 = await httpJson('POST', baseUrl + '/api/pair/broker/create', { deviceNameHint: name, modelHint: 'BrokerHttpTest' }, { 'x-api-token': apiToken });
  if (b1.status !== 200 || !b1.body || !b1.body.ok) throw new Error('B1 配对创建失败 status=' + b1.status + ' text=' + b1.text.slice(0, 120));
  trackSecret(b1.body.secret);
  const { pairingId, secret } = b1.body;
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const clientPubKey = ecdh.getPublicKey().toString('base64url');
  const deviceNonce = crypto.randomBytes(32).toString('base64url');
  trackSecret(deviceNonce);
  const p1 = await httpJson('POST', baseUrl + '/api/pair/broker/begin', { pairingId, secret, deviceNonce, clientPubKey, deviceName: name, model: 'EnvTest' });
  if (p1.status !== 200 || !p1.body || !p1.body.ok) throw new Error('P1 begin 失败 status=' + p1.status + ' text=' + p1.text.slice(0, 160));
  const p2 = await httpJson('POST', baseUrl + '/api/pair/broker/confirm', { pairingId, secret, deviceNonce, approved: true });
  if (p2.status !== 200 || !p2.body || !p2.body.ok) throw new Error('P2 confirm 失败 status=' + p2.status + ' text=' + p2.text.slice(0, 160));
  const token = decryptEnvelopeNode(p2.body.tokenEnvelope, ecdh.getPrivateKey('hex'), pairingId, deviceNonce);
  trackSecret(token);
  return { pairingId, secret, deviceNonce, clientPubKey, privateKeyHex: ecdh.getPrivateKey('hex'), deviceId: p2.body.deviceId, deviceName: p2.body.deviceName, token, p1, p2 };
}

async function pairLegacy6(baseUrl, pairCode, name = '六位码测试机') {
  const r = await httpJson('POST', baseUrl + '/api/pair', { code: pairCode, name, model: 'LegacyTest', platform: 'android' });
  if (r.status !== 200 || !r.body || !r.body.ok) throw new Error('6 位码配对失败 status=' + r.status + ' text=' + r.text.slice(0, 120));
  trackSecret(r.body.token);
  return { deviceId: r.body.deviceId, token: r.body.token, name: r.body.name, wsPath: r.body.wsPath, raw: r };
}

/** 模拟经 Relay 上线的手机（真实 WebSocket 客户端） */
function makeRelayPhone(relayUrl, { credential, deviceId, controllerId, autoAck = true } = {}) {
  const ws = new WebSocket(relayUrl);
  const messages = [];
  const waiters = [];
  let closeInfo = null;
  let openedResolve, openedReject;
  const opened = new Promise((res, rej) => { openedResolve = res; openedReject = rej; });
  opened.catch(() => {});

  ws.addEventListener('open', () => {
    openedResolve();
    ws.send(JSON.stringify({ type: 'relay_auth', role: 'device', credential, deviceId, controllerId }));
  });
  ws.addEventListener('error', (e) => { openedReject(e); });
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    messages.push(m);
    const idx = waiters.findIndex((w) => w.kind === 'msg' && w.pred(m));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(m);
    }
    if (m.type === 'cmd') {
      if (autoAck) {
        setTimeout(() => {
          try {
            ws.send(JSON.stringify({
              type: 'ack', id: m.id, ok: true, detail: 'relay-phone-exec-ok',
              ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}),
            }));
          } catch { /* ignore */ }
        }, 5);
      }
    } else if (m.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
  });
  ws.addEventListener('close', (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const w of waiters.splice(0)) {
      if (w.kind === 'close') { clearTimeout(w.timer); w.resolve(closeInfo); }
    }
  });

  return {
    ws,
    messages,
    get closedInfo() { return closeInfo; },
    get closed() { return ws.readyState === 3; },
    opened,
    send: (obj) => { try { ws.send(JSON.stringify(obj)); return true; } catch { return false; } },
    sendHello: () => { try { ws.send(JSON.stringify({ type: 'hello', protocolVersion: 2, clientVersion: '0.4.0-ap6a-test', capabilities: ['dedupe', 'executionStatus'], model: 'RelaySim', volume: 7, maxVolume: 15 })); } catch { /* ignore */ } },
    wait: (pred, desc = 'msg', timeout = 4000) => {
      const i = messages.findIndex(pred);
      if (i >= 0) return Promise.resolve(messages[i]);
      return new Promise((res, rej) => {
        const w = { pred, resolve: res, kind: 'msg' };
        w.timer = setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) waiters.splice(k, 1); rej(new Error('等待消息超时：' + desc)); }, timeout);
        waiters.push(w);
      });
    },
    waitClose: (timeout = 4000) => new Promise((res) => {
      if (closeInfo) return res(closeInfo);
      const w = { kind: 'close', resolve: res };
      w.timer = setTimeout(() => res(null), timeout);
      waiters.push(w);
    }),
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

/** 本地直连 /device WS 模拟手机（用于降级期正常设备控制不中断证明） */
function makeDirectPhone(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/device?token=${encodeURIComponent(token)}`);
  const opened = new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  opened.catch(() => {});
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'cmd') {
      setTimeout(() => {
        try {
          ws.send(JSON.stringify({
            type: 'ack', id: m.id, ok: true, detail: 'direct-online-exec-ok',
            ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}),
          }));
        } catch { /* ignore */ }
      }, 5);
    } else if (m.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
  });
  return { ws, opened, close: () => { try { ws.close(); } catch { /* ignore */ } } };
}

async function startBrokerEnv(opts = {}) {
  const dir = opts.dataDir || newDir(opts.tag || 'env');
  const wantRelay = Boolean(opts.withRelay);
  let app = null;
  let relay = null;
  let relayUrl = '';
  if (wantRelay) {
    relay = createRelayServer({
      host: '127.0.0.1', port: 0,
      verifyAuth: (m) => (app ? app.pairingBroker.verifyRelayTicket({ credential: m.credential, role: m.role, deviceId: m.deviceId, controllerId: m.controllerId }) : { ok: false, errorCode: 'AUTH_UNAVAILABLE' }),
    });
    await relay.start();
    closers.push(() => relay.close());
    relayUrl = `ws://127.0.0.1:${relay.port}/relay`;
  }
  const bindHost = opts.host || '127.0.0.1';
  app = createSharedController({
    dataDir: dir,
    pairCodeEnv: opts.pairCodeEnv || '',
    host: bindHost,
    port: 0,
    deviceHost: opts.deviceHost || '',
    devicePort: 0,
    wantAdb: false,
    brokerHttpEnabled: opts.brokerHttpEnabled !== undefined ? opts.brokerHttpEnabled : true,
    relayEnabled: wantRelay || Boolean(opts.relayEnabled),
    relayLocalUrl: opts.relayLocalUrl !== undefined ? opts.relayLocalUrl : relayUrl,
    relayPublicUrl: opts.relayPublicUrl !== undefined ? opts.relayPublicUrl : (wantRelay ? relayUrl : ''),
    trustProxy: Boolean(opts.trustProxy),
    internalBrokerSecret: opts.internalBrokerSecret || '',
    testFaultHooks: opts.testFaultHooks,
    revocationRetryIntervalMs: opts.revocationRetryIntervalMs,
  });
  const bound = await app.start();
  closers.push(() => app.stop());
  return {
    app, relay, dir,
    port: bound.port,
    devicePort: bound.devicePort,
    base: `http://${bindHost}:${bound.port}`,
    deviceBase: bound.devicePort !== null ? `http://${opts.deviceHost}:${bound.devicePort}` : null,
    relayUrl: opts.relayPublicUrl || relayUrl,
    apiToken: app.configStore.data.apiToken,
  };
}

/** R-REV-7 子进程管理封装 */
function spawnRrev7Child(envOverrides = {}, reservedPort) {
  const child = spawn(process.execPath, [FIXTURE_PATH], {
    env: {
      ...process.env,
      RREV7_DATA_DIR: String(envOverrides.RREV7_DATA_DIR || ''),
      RREV7_PORT: String(reservedPort !== undefined ? reservedPort : (envOverrides.RREV7_PORT || 0)),
      RREV7_FORCE_SAVE_FAIL: String(envOverrides.RREV7_FORCE_SAVE_FAIL || '0'),
      RREV7_FORCE_WAL_FAIL: String(envOverrides.RREV7_FORCE_WAL_FAIL || '0'),
      RREV7_RETRY_INTERVAL_MS: String(envOverrides.RREV7_RETRY_INTERVAL_MS || '600000'),
      RREV7_CHECK_DEVICE_ID: String(envOverrides.RREV7_CHECK_DEVICE_ID || ''),
      RREV7_RESTORE_DELAY_MS: String(envOverrides.RREV7_RESTORE_DELAY_MS || '0'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  let stderrText = '';
  let ready = null;
  let exited = null;
  const cmdWaiters = new Map();
  let exitInfo = null;
  child.stderr.on('data', (d) => { stderrText += String(d); });
  child.stdout.on('data', (d) => {
    stdoutBuf += String(d);
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      if (line.startsWith('PF_READY ')) {
        try { ready = JSON.parse(line.slice('PF_READY '.length)); } catch { /* ignore */ }
        if (ready && readyResolve) { const r = readyResolve; readyResolve = null; r(ready); }
      } else if (line.startsWith('{')) {
        try {
          const obj = JSON.parse(line);
          if (obj && obj.type === 'cmd_result' && cmdWaiters.has(obj.id)) {
            const w = cmdWaiters.get(obj.id);
            cmdWaiters.delete(obj.id);
            clearTimeout(w.timer);
            w.resolve(obj);
          }
        } catch { /* ignore */ }
      }
    }
  });
  let readyResolve = null;
  const readyPromise = new Promise((res) => { readyResolve = res; });
  const exitPromise = new Promise((res) => { child.once('exit', (code, signal) => { exited = { code, signal }; exitInfo = exited; res(exitInfo); }); });

  let seq = 0;
  return {
    child,
    get pid() { return child.pid; },
    get exited() { return exited; },
    getExitInfo: () => exitPromise,
    ready: () => Promise.race([
      readyPromise,
      exitPromise.then(() => { throw new Error('子进程在 PF_READY 前退出 code=' + (exitInfo && exitInfo.code) + ' stderr=' + stderrText.slice(-400)); }),
      sleep(15000).then(() => { throw new Error('子进程 PF_READY 超时 stderr=' + stderrText.slice(-400)); }),
    ]),
    send: (obj) => new Promise((resolve, reject) => {
      const id = 'c' + (++seq) + '_' + Date.now();
      const payload = { ...obj, id };
      const timer = setTimeout(() => {
        cmdWaiters.delete(id);
        reject(new Error('fixture 命令超时 cmd=' + obj.cmd + ' stderr=' + stderrText.slice(-300)));
      }, 15000);
      cmdWaiters.set(id, { resolve, timer });
      try { child.stdin.write(JSON.stringify(payload) + '\n'); } catch (e) { clearTimeout(timer); cmdWaiters.delete(id); reject(e); }
    }),
    async stopClean() {
      if (exitInfo) return exitInfo;
      try {
        await this.send({ cmd: 'stop' });
        await Promise.race([exitPromise, sleep(2500)]);
      } catch { /* fallback kill below */ }
      if (!exitInfo) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        await Promise.race([exitPromise, sleep(3000)]);
      }
      return exitInfo;
    },
  };
}

async function assertOldTokenRejected(port, token, descPrefix = '') {
  const sBearer = await wsUpgradeStatus(port, '/device', { Authorization: 'Bearer ' + token });
  const sQuery = await wsUpgradeStatus(port, '/device?token=' + encodeURIComponent(token));
  const r1 = await httpJson('POST', `http://127.0.0.1:${port}/api/relay-ticket`, {}, { Authorization: 'Bearer ' + token });
  return sBearer === 401 && sQuery === 401 && r1.status === 401 && isFail3(r1, 'UNAUTHORIZED');
}

async function main() {
  /* ================= 1. F06 createRateGuard 假时钟单测 ================= */
  {
    let clk = 1_000_000;
    const g = createRateGuard({ windowMs: 60_000, maxRequests: 3, maxFails: 2, maxKeys: 3, now: () => clk });
    const a1 = g.check('ip1', false);
    const a2 = g.check('ip1', false);
    const a3 = g.check('ip1', false);
    const a4 = g.check('ip1', false);
    check('F06 限速：窗口内前 maxRequests=3 次放行、第 4 次拒绝且 retryAfterSec/remaining 为非负整数',
      a1.allowed && a1.remaining === 2 && a3.allowed && !a4.allowed
      && Number.isInteger(a4.retryAfterSec) && a4.retryAfterSec === 60 && Number.isInteger(a4.remaining) && a4.remaining >= 0);

    const gf = createRateGuard({ windowMs: 60_000, maxRequests: 100, maxFails: 2, maxKeys: 3, now: () => clk });
    gf.check('ipF', true);
    gf.check('ipF', true);
    const f3 = gf.check('ipF', false); // 第 3 次失败检查（虽 isFailure=false，但桶内 fails 已为 2 -> 仍 <=maxFails 放行？测精确规则）
    void f3;
    const fBad = gf.check('ipF', true); // fails 变 3 > 2 → 拒绝
    check('F06 失败桶：isFailure=true 累计超过 maxFails=2 后拒绝且 retryAfterSec 为非负整数',
      !fBad.allowed && Number.isInteger(fBad.retryAfterSec) && fBad.retryAfterSec >= 0);

    clk += 60_001;
    const afterWin = g.check('ip1', false);
    check('F06 窗口过期后桶懒重置恢复放行', afterWin.allowed === true);

    // maxKeys 有界：填满 3 个未过期 key 后新 key 保守拒绝，而老 key 仍正常处理
    const g2 = createRateGuard({ windowMs: 60_000, maxRequests: 10, maxFails: 10, maxKeys: 3, now: () => clk });
    g2.check('k1', false); g2.check('k2', false); g2.check('k3', false);
    const k4 = g2.check('k4-new', false);
    const k1Again = g2.check('k1', false);
    clk += 60_001; // 旧 3 个桶过期后新 key 可再建
    const k4AfterExpiry = g2.check('k4-new', false);
    check('F06 maxKeys 有界：满桶且未过期时对新 key 保守拒绝、已有 key 不受影响；过期清理后可接纳新 key',
      !k4.allowed && Number.isInteger(k4.retryAfterSec) && k4.retryAfterSec >= 1 && k1Again.allowed && k4AfterExpiry.allowed);
  }

  {
    let t = 1_700_000_000_000;
    const gp = createRateGuard({ windowMs: 60_000, maxRequests: 5, maxFails: 5, now: () => t });
    gp.check('k', false);
    const p1 = gp.peek('k');
    const p2 = gp.peek('k');
    const beforeFail = gp.peek('k');
    gp.check('k', true);
    const afterFail = gp.peek('k');
    const pkNew = gp.peek('brand-new-key');
    const gf3 = createRateGuard({ windowMs: 60_000, maxRequests: 2, maxFails: 2, now: () => t });
    gf3.check('x', false);
    const pkOneLeft = gf3.peek('x');
    gf3.check('x', false);
    const pkFull = gf3.peek('x');
    const pkFullAgain = gf3.peek('x');
    check('F06 peek 只读预检不修改计数（多次 peek remaining 不变，满额后 peek 报无额度但仍不改计数）',
      isExactKeys(p1, ['allowed', 'remaining', 'retryAfterSec']) && p1.remaining === 4 && p2.remaining === 4
      && beforeFail.remaining === 4 && afterFail.remaining === 3 && pkNew.remaining === 5
      && pkOneLeft.allowed === true && pkOneLeft.remaining === 1 && pkFull.allowed === false && pkFullAgain.allowed === false);
  }
  {
    const nonLoop = resolveBrokerRateLimitIp({ remoteAddress: '198.51.100.9', xRealIp: '203.0.113.5', trustProxy: true });
    const loopOk = resolveBrokerRateLimitIp({ remoteAddress: '127.0.0.1', xRealIp: ' 203.0.113.5 ', trustProxy: true });
    const comma = resolveBrokerRateLimitIp({ remoteAddress: '127.0.0.1', xRealIp: '203.0.113.5, 10.0.0.1', trustProxy: true });
    const garbage = resolveBrokerRateLimitIp({ remoteAddress: '::1', xRealIp: 'evil-key-<script>', trustProxy: true });
    const off = resolveBrokerRateLimitIp({ remoteAddress: '127.0.0.1', xRealIp: '203.0.113.5', trustProxy: false });
    check('限速 IP 解析防伪造：非回环对端忽略 X-Real-IP；回环反代仅采信 net.isIP 合法单 IP；trustProxy=false 不采信',
      nonLoop === '198.51.100.9' && loopOk === '203.0.113.5' && comma === '127.0.0.1' && garbage === '::1' && off === '127.0.0.1');
  }

  /* ================= 2. validateRelayUrlForClient 纯函数 ================= */
  {
    const ok1 = validateRelayUrlForClient('ws://127.0.0.1:18080/relay');
    const ok2 = validateRelayUrlForClient('wss://relay.example.com/relay');
    const ok3 = validateRelayUrlForClient('ws://localhost:9999/relay');
    const badList = [
      '', null, undefined, 123, ' ws://127.0.0.1/relay', 'ws://127.0.0.1/relay ',
      'ws://203.0.113.10/relay', 'ws://relay.example.com/relay', // 非回环 ws 明文
      'wss://relay.example.com/wrong', 'wss://relay.example.com/relay?x=1', 'wss://relay.example.com/relay#hash',
      'wss://user:pass@relay.example.com/relay', 'http://127.0.0.1:8080/relay',
    ];
    check('validateRelayUrlForClient：合法回环 ws/wss 与非回环 wss 原字符串返回，非回环 ws/坏路径/query/hash/userinfo 全拒',
      ok1 === 'ws://127.0.0.1:18080/relay' && ok2 === 'wss://relay.example.com/relay' && ok3 === 'ws://localhost:9999/relay'
      && badList.every((x) => validateRelayUrlForClient(x) === null));
  }

  /* ================= 3. 默认全关等价与开关关闭行为 ================= */
  {
    const env = await startBrokerEnv({ brokerHttpEnabled: false, pairCodeEnv: '246810', tag: 'defaultoff' });
    const { app, base, apiToken, devicePort } = env;
    check('默认全关：publicState.securityDegraded===false 且 relayClient 未创建（null）',
      app.publicState().securityDegraded === false && app.relayClient === null);

    const paths = ['/api/pair/broker/create', '/api/pair/broker/inspect', '/api/pair/broker/begin', '/api/pair/broker/confirm', '/api/relay-ticket'];
    let defaultOffOk = true;
    for (const p of paths) {
      const noTok = await httpJson('POST', base + p, {});
      const withTok = await httpJson('POST', base + p, {}, { 'x-api-token': apiToken });
      if (noTok.status !== 401 || withTok.status !== 404) defaultOffOk = false;
    }
    check('默认全关（brokerHttpEnabled=false）：5 个新端点无 apiToken 返回 401、带正确 apiToken 返回 404（与原行为一致）', defaultOffOk);

    const leg = await pairLegacy6(base, '246810', '默认全关6位码机');
    const r1Legacy = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
    check('默认全关下 R1 不被新分支拦截（有 apiToken 时也走 401/404 现状语义而非签票）',
      leg.token.startsWith('pfd_') && r1Legacy.status === 401);
  }

  /* ================= 4. isTransportSecureForBroker 门禁与伪造头负例 ================= */
  {
    const env = await startBrokerEnv({ brokerHttpEnabled: true, trustProxy: false, tag: 'httpsgate' });
    const app = env.app;
    const fakeReq = (remote, headers = {}, encrypted = false) => ({ socket: { remoteAddress: remote, encrypted }, headers });
    const pureOk =
      app.isTransportSecureForBroker(fakeReq('203.0.113.55', { 'x-forwarded-proto': 'https' })) === false &&
      app.isTransportSecureForBroker(fakeReq('198.51.100.7')) === false &&
      app.isTransportSecureForBroker(fakeReq('127.0.0.1')) === true &&
      app.isTransportSecureForBroker(fakeReq('::ffff:127.0.0.1')) === true &&
      app.isTransportSecureForBroker(fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https' })) === false &&
      app.isTransportSecureForBroker(fakeReq('203.0.113.55', {}, true)) === true;
    check('isTransportSecureForBroker 纯判定：非回环伪造 xfp 无效、回环无 xfp 直连放行、trustProxy=false 带 xfp 拒绝、TLS 放行', pureOk);

    // trustProxy=true 实例：xfp='https' 过，'http' 与 'https, http' 拒
    const envT = await startBrokerEnv({ brokerHttpEnabled: true, trustProxy: true, relayPublicUrl: 'ws://127.0.0.1:18081/relay', tag: 'trustproxy' });
    check('trustProxy=true 回环反代 xfp 判定：精确 https 为 true，http 与逗号多值 https, http 均 false',
      envT.app.isTransportSecureForBroker(fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https' })) === true &&
      envT.app.isTransportSecureForBroker(fakeReq('127.0.0.1', { 'x-forwarded-proto': 'HTTPS' })) === true &&
      envT.app.isTransportSecureForBroker(fakeReq('127.0.0.1', { 'x-forwarded-proto': 'http' })) === false &&
      envT.app.isTransportSecureForBroker(fakeReq('127.0.0.1', { 'x-forwarded-proto': 'https, http' })) === false);

    const hHttp = { 'x-forwarded-proto': 'http' };
    const p1F = await httpJson('POST', envT.base + '/api/pair/broker/begin', { pairingId: 'x' }, hHttp);
    const p2F = await httpJson('POST', envT.base + '/api/pair/broker/confirm', { pairingId: 'x' }, hHttp);
    const r1F = await httpJson('POST', envT.base + '/api/relay-ticket', {}, { ...hHttp, Authorization: 'Bearer pfd_invalid' });
    check('HTTP 集成：trustProxy=true 下来源带 x-forwarded-proto: http 时 P1/P2/R1 均返回 403 固定 3 键 HTTPS_REQUIRED',
      [p1F, p2F, r1F].every((r) => r.status === 403 && isFail3(r, 'HTTPS_REQUIRED')));
  }

  /* ================= 4B. 用户批准的 RFC1918 私网直连明文门禁（公网/代理转发仍硬拒） ================= */
  {
    const env = await startBrokerEnv({ brokerHttpEnabled: true, trustProxy: true, tag: 'lan-gate-pure' });
    const app = env.app;
    const lanReq = (remote, local, headers = {}) => ({ socket: { remoteAddress: remote, localAddress: local, encrypted: false }, headers });
    const okCases = [
      lanReq('192.168.10.20', '192.168.10.6'),
      lanReq('10.1.2.3', '10.1.2.1'),
      lanReq('172.16.0.9', '172.31.255.1'),
      lanReq('::ffff:192.168.1.50', '::ffff:192.168.1.6'),
    ].every((r) => app.isPairHttpTransportAllowed(r) === true);
    const badCases = [
      lanReq('8.8.8.8', '192.168.10.6'),                    // 公网来源
      lanReq('100.64.1.5', '192.168.10.6'),                 // CGNAT 非 RFC1918
      lanReq('169.254.1.5', '192.168.10.6'),                // 链路本地 APIPA
      lanReq('172.32.1.5', '192.168.10.6'),                 // 超出 172.16-31
      lanReq('192.168.001.50', '192.168.10.6'),             // 前导零变形
      lanReq('192.168.10.20', '8.8.8.8'),                   // 本机目的为公网地址（NAT 回流）
      lanReq('192.168.10.20', '169.254.10.6'),              // 本机目的为链路本地
      lanReq('192.168.10.20', '127.0.0.1'),                 // 本机目的为回环（非私网网卡直连）
      lanReq('127.0.0.1', '192.168.10.6', { 'x-forwarded-proto': 'http' }), // 回环带 xfp:http 不被私网规则兜底
      lanReq('192.168.10.20', '192.168.10.6', { 'x-forwarded-proto': 'https' }), // 私网对端伪造 xfp 拒绝
      lanReq('192.168.10.20', '192.168.10.6', { 'x-forwarded-proto': 'http' }),  // 反代 xfp 拒绝
      lanReq('192.168.10.20', '192.168.10.6', { 'x-forwarded-for': '8.8.8.8' }),
      lanReq('192.168.10.20', '192.168.10.6', { 'x-real-ip': '8.8.8.8' }),
      lanReq('192.168.10.20', '192.168.10.6', { Forwarded: 'for=8.8.8.8' }),
    ].every((r) => app.isPairHttpTransportAllowed(r) === false);
    check('私网直连门禁纯判定：仅放行 RFC1918 源→RFC1918 目的的无转发头直连；公网/CGNAT/APIPA/目的公网/代理转发/私网伪造 xfp/回环 xfp:http 全拒',
      okCases && badCases && app.isTransportSecureForBroker(lanReq('192.168.10.20', '192.168.10.6')) === false
      && app.isTransportSecureForBroker(lanReq('127.0.0.1', '127.0.0.1')) === true);
  }

  /* ================= 5. D-07 设备面双监听白名单与 P1/P2/R1 条件放行 ================= */
  {
    const onEnv = await startBrokerEnv({ brokerHttpEnabled: true, deviceHost: '127.0.0.1', relayPublicUrl: 'ws://127.0.0.1:18090/relay', pairCodeEnv: '135790' });
    const { app, base, deviceBase, devicePort, apiToken } = onEnv;
    const leg = await pairLegacy6(base, '135790', '设备面双监听机');
    // devicePort 上 P1（参数无效到业务层即证明路由已放行到 P1 handler 而非 D-07 白名单 403）与 R1
    const devPlaneR1 = await httpJson('POST', deviceBase + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
    const devPlaneB1 = await httpJson('POST', deviceBase + '/api/pair/broker/create', {}, { 'x-api-token': apiToken });
    const devPlaneCmd = await httpJson('POST', deviceBase + '/api/command', { action: 'home' }, { 'x-api-token': apiToken });
    const devPlaneWs = await wsUpgradeStatus(devicePort, '/ws', { 'x-api-token': apiToken });
    check('D-07 双监听（brokerHttpEnabled=true）：devicePort 放行 R1/P1 路由但 B1 管理路由、/api/command、/ws 升级仍全部拒绝',
      devPlaneR1.status === 200 && isExactKeys(devPlaneR1.body, R1_SIX_KEYS)
      && devPlaneB1.status === 403 && devPlaneCmd.status === 403 && devPlaneWs === 403);
    void app;

    const offEnv = await startBrokerEnv({ brokerHttpEnabled: false, deviceHost: '127.0.0.1', pairCodeEnv: '246813', tag: 'devplane-off' });
    const offP1 = await httpJson('POST', offEnv.deviceBase + '/api/pair/broker/begin', {});
    const offR1 = await httpJson('POST', offEnv.deviceBase + '/api/relay-ticket', {});
    check('D-07 双监听（brokerHttpEnabled=false）：devicePort 上 P1/R1 仍被白名单 403 拒绝', offP1.status === 403 && offR1.status === 403);
  }

  /* ================= 5B. 真实非回环私网 socket 端到端配对与连接（本机 RFC1918 网卡 IP + port:0） ================= */
  {
    const lanIp = pickLocalRfc1918Ipv4();
    check('私网直连真实拓扑前置：本机存在非回环 RFC1918 网卡 IPv4 可绑定真实内核 socket', Boolean(lanIp), 'lanIp=' + (lanIp || 'none'));
    if (lanIp) {
      // A. 管理面直接绑定局域网单 IP（用户 Wi-Fi 模式 HOST=192.168.x.x）：B1/P1/P2/V1//device 全链路在非回环 HTTP 上打通
      const pcA = String(200000 + (crypto.randomBytes(2).readUInt16BE(0) % 700000)).slice(0, 6);
      const envA = await startBrokerEnv({ host: lanIp, brokerHttpEnabled: true, trustProxy: true, pairCodeEnv: pcA, tag: 'lan-mgmt-real' });
      const lanBase = `http://${lanIp}:${envA.port}`;
      const hLan = await httpJson('GET', lanBase + '/health');
      const htmlLan = await httpJson('GET', lanBase + '/connect.html');
      check('真实非回环 socket（HOST=私网单 IP）：管理面 /health 与 /connect.html 局域网可达且非回环端口监听正确',
        hLan.status === 200 && hLan.body && hLan.body.ok === true && htmlLan.status === 200 && htmlLan.text.includes('connect.js'),
        'lanBase=' + lanBase);

      // pairEnvelopeHttp 内部依次跑 B1(create) → P1(begin) → P2(confirm) → ECDH 解密信封，全部经非回环 HTTP 完成
      const v2Lan = await pairEnvelopeHttp(lanBase, envA.apiToken, '私网V2真socket机');
      const v2Welcome = await connectWsWelcome(`ws://${lanIp}:${envA.port}/device?token=` + encodeURIComponent(v2Lan.token));
      check('真实非回环 socket V2 端到端：私网 HTTP 下 B1+P1+P2 200、ECDH 信封解出 pfd_ token、ws://私网IP/device 握手成功并收到匹配 welcome',
        v2Lan.p1.status === 200 && v2Lan.p2.status === 200 && isExactKeys(v2Lan.p2.body, P2_EIGHT_KEYS)
        && v2Lan.token.startsWith('pfd_') && v2Welcome.deviceId === v2Lan.deviceId,
        'device=' + v2Lan.deviceId);

      // 即使 trustProxy=true，非回环明文携带任何代理/转发头仍一律 403 固定 3 键 HTTPS_REQUIRED（防反代转发/伪造头绕过）
      const xfpHttps = await httpJson('POST', lanBase + '/api/pair/broker/begin', { pairingId: 'x' }, { 'x-forwarded-proto': 'https' });
      const xfpHttp = await httpJson('POST', lanBase + '/api/pair/broker/begin', { pairingId: 'x' }, { 'x-forwarded-proto': 'http' });
      const xffPub = await httpJson('POST', lanBase + '/api/pair/broker/confirm', { pairingId: 'x' }, { 'x-forwarded-for': '8.8.8.8' });
      const xriPub = await httpJson('POST', lanBase + '/api/relay-ticket', {}, { 'x-real-ip': '8.8.8.8', Authorization: 'Bearer ' + v2Lan.token });
      const xffB1 = await httpJson('POST', lanBase + '/api/pair/broker/create', {}, { 'x-api-token': envA.apiToken, 'x-forwarded-for': '8.8.8.8' });
      check('真实非回环 socket 防伪：私网来源带 x-forwarded-proto/x-forwarded-for/x-real-ip 时 B1/P1/P2/R1 传输门禁全部返回 403 固定 3 键 HTTPS_REQUIRED',
        isFail3(xfpHttps, 'HTTPS_REQUIRED') && isFail3(xfpHttp, 'HTTPS_REQUIRED')
        && isFail3(xffPub, 'HTTPS_REQUIRED') && isFail3(xriPub, 'HTTPS_REQUIRED') && isFail3(xffB1, 'HTTPS_REQUIRED'));

      // R1 在私网直连上能穿过传输门禁到达业务层（未配置 relayPublicUrl 时返回 503 RELAY_NOT_CONFIGURED 而非 403 HTTPS_REQUIRED）
      const r1LanBiz = await httpJson('POST', lanBase + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + v2Lan.token });
      const legLan = await pairLegacy6(lanBase, pcA, '私网V1真socket机');
      const legUpgrade = await wsUpgradeStatus(envA.port, '/device', { Authorization: 'Bearer ' + legLan.token }, lanIp);
      check('真实非回环 socket：R1 私网直连穿透传输层（503 RELAY_NOT_CONFIGURED 非 403）、V1 /api/pair 正常签发与 /device Bearer 升级 101',
        r1LanBiz.status === 503 && isFail3(r1LanBiz, 'RELAY_NOT_CONFIGURED') && legLan.token.startsWith('pfd_') && legUpgrade === 101);

      // B. D-07 分离平面：HOST=127.0.0.1 管理面 + DEVICE_HOST=lanIp 设备面（推荐安全拓扑）
      const envB = await startBrokerEnv({ host: '127.0.0.1', deviceHost: lanIp, brokerHttpEnabled: true, pairCodeEnv: '864209', tag: 'lan-devplane' });
      const devLanBase = `http://${lanIp}:${envB.devicePort}`;
      const devHealth = await httpJson('GET', devLanBase + '/health');
      const devGuide = await httpJson('GET', devLanBase + '/connect.html');
      const devB1 = await httpJson('POST', devLanBase + '/api/pair/broker/create', {}, { 'x-api-token': envB.apiToken });

      const b1Loop = await httpJson('POST', envB.base + '/api/pair/broker/create', { deviceNameHint: 'D07私网分离机' }, { 'x-api-token': envB.apiToken });
      trackSecret(b1Loop.body && b1Loop.body.secret);
      const ecdhB = crypto.createECDH('prime256v1'); ecdhB.generateKeys();
      const nonceB = crypto.randomBytes(32).toString('base64url');
      trackSecret(nonceB);
      const p1B = await httpJson('POST', devLanBase + '/api/pair/broker/begin', {
        pairingId: b1Loop.body.pairingId, secret: b1Loop.body.secret, deviceNonce: nonceB,
        clientPubKey: ecdhB.getPublicKey().toString('base64url'), deviceName: 'D07私网分离机', model: 'LanTest', platform: 'android',
      });
      const p2B = await httpJson('POST', devLanBase + '/api/pair/broker/confirm', {
        pairingId: b1Loop.body.pairingId, secret: b1Loop.body.secret, deviceNonce: nonceB, approved: true,
      });
      const tokenB = p2B.body && p2B.body.tokenEnvelope
        ? decryptEnvelopeNode(p2B.body.tokenEnvelope, ecdhB.getPrivateKey('hex'), b1Loop.body.pairingId, nonceB) : '';
      trackSecret(tokenB);
      const welcomeB = tokenB.startsWith('pfd_') ? await connectWsWelcome(`ws://${lanIp}:${envB.devicePort}/device?token=` + encodeURIComponent(tokenB)) : null;
      const devOnline = envB.app.publicState().devices.some((d) => d.id === (p2B.body && p2B.body.deviceId) && d.online);

      check('真实非回环 socket D-07 分离平面：回环 B1 创建 + 私网 devicePort 完成 P1/P2/解密/WS 上线，同时设备面 /connect.html 与 B1 仍被白名单 403（证明引导页只能在管理口）',
        devHealth.status === 200 && devHealth.body && devHealth.body.ok === true
        && devGuide.status === 403 && devB1.status === 403 && devB1.body && devB1.body.errorCode === undefined
        && b1Loop.status === 200 && p1B.status === 200 && p2B.status === 200 && isExactKeys(p2B.body, P2_EIGHT_KEYS)
        && tokenB.startsWith('pfd_') && Boolean(welcomeB && welcomeB.deviceId === p2B.body.deviceId) && devOnline);
    }
  }

  /* ================= 6. controllerId 持久化、36 字符、落盘失败拒启动 ================= */
  {
    const d = newDir('ctrl-persist');
    const app1 = createSharedController({ dataDir: d, host: '127.0.0.1', port: 0, wantAdb: false, brokerHttpEnabled: true });
    const b1 = await app1.start();
    closers.push(() => app1.stop());
    const ctlId = app1.localControllerId;
    const onDisk1 = JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8'));
    await app1.stop();
    const app2 = createSharedController({ dataDir: d, host: '127.0.0.1', port: 0, wantAdb: false, brokerHttpEnabled: true });
    const b2 = await app2.start();
    closers.push(() => app2.stop());
    check('controllerId 为 36 字符 ctl_（长度与字节数均 36）且写入 config.json 重启后复用同一值',
      /^ctl_[0-9a-f]{32}$/.test(ctlId) && ctlId.length === 36 && Buffer.byteLength(ctlId, 'utf8') === 36
      && onDisk1.settings && onDisk1.settings.controllerId === ctlId
      && app2.localControllerId === ctlId && b1.port > 0 && b2.port > 0);
    await app2.stop();

    // 新功能开启且 controllerId 无法落盘：start() 必须抛错且绝不 listen
    const dFail = newDir('ctrl-save-fail');
    const appFail = createSharedController({ dataDir: dFail, host: '127.0.0.1', port: 0, wantAdb: false, brokerHttpEnabled: true });
    appFail.configStore.save = () => Promise.resolve(false);
    let startRejected = false;
    try { await appFail.start(); } catch { startRejected = true; }
    await appFail.stop();
    check('controllerId 持久化失败时 fail-closed：start() reject 且不开放任何监听端口（probe 连接被拒绝）', startRejected && await (async () => {
      // appFail 未监听成功：检查任何端口上都不存在该实例——用 beforeListen 标记或临时固定预留端口重验
      const freeP = await reserveFreePort();
      const appF2 = createSharedController({ dataDir: newDir('ctrl-save-fail2'), host: '127.0.0.1', port: freeP, wantAdb: false, brokerHttpEnabled: true });
      appF2.configStore.save = () => Promise.resolve(false);
      let rej2 = false;
      try { await appF2.start(); } catch { rej2 = true; }
      await appF2.stop();
      let refused = false;
      try { await fetch(`http://127.0.0.1:${freeP}/health`); } catch { refused = true; }
      return rej2 && refused;
    })());
  }

  /* ================= 7. B1/B2 契约与 URI 133 字节公式 ================= */
  {
    const env = await startBrokerEnv({ brokerHttpEnabled: true, tag: 'b1b2' });
    const { base, apiToken } = env;
    const b1NoAuth = await httpJson('POST', base + '/api/pair/broker/create', {});
    check('B1 无 x-api-token 仍被管理鉴权 401 拦截', b1NoAuth.status === 401);
    const b1 = await httpJson('POST', base + '/api/pair/broker/create', { deviceNameHint: 'B1手机', modelHint: 'B1Model' }, { 'x-api-token': apiToken });
    check('B1 成功返回固定 5 键（含 secret 供管理端画二维码，不含长期 token）',
      b1.status === 200 && isExactKeys(b1.body, ['ok', 'pairingId', 'secret', 'expiresAt', 'controllerId'])
      && b1.body.ok === true && b1.body.pairingId.length === 35 && b1.body.secret.length === 32 && b1.body.controllerId.length === 36);
    trackSecret(b1.body.secret);
    const b2 = await httpJson('POST', base + '/api/pair/broker/inspect', { pairingId: b1.body.pairingId }, { 'x-api-token': apiToken });
    check('B2 返回脱敏会话状态（state=CREATED，不含 secret/secretHash/deviceNonce）',
      b2.status === 200 && b2.body.ok === true && b2.body.pairing && b2.body.pairing.state === 'CREATED'
      && !b2.text.includes(b1.body.secret) && !('secretHash' in b2.body.pairing) && !('secret' in b2.body.pairing));

    // URI 公式核验：V2 固定非 server 部分恰为 133 字节，总长 = 133 + encServer.length
    const serverVal = 'https://127.0.0.1:18088';
    const encServer = encodeURIComponent(serverVal);
    const uri = `phonefloat://pair?v=2&server=${encServer}&pairingId=${b1.body.pairingId}&secret=${b1.body.secret}&exp=${b1.body.expiresAt}`;
    const uriBytes = Buffer.byteLength(uri, 'utf8');
    check('V2 URI 精确长度恒等式成立（133 + encServer.length 且 ≤ 333）并可被 URLSearchParams 完整解析',
      uriBytes === 133 + encServer.length && uriBytes <= 333 && new URL(uri).searchParams.get('pairingId') === b1.body.pairingId
      && new URL(uri).searchParams.get('secret') === b1.body.secret);
  }

  /* ================= 8. P1/P2 信封配对 HTTP 全分支键契约与错误码映射 ================= */
  {
    // trustProxy=true 仅本机回环反代采信合法 X-Real-IP：各子用例分配独立来源 IP，避免无关用例互相耗尽 20/min 桶
    const env = await startBrokerEnv({ brokerHttpEnabled: true, trustProxy: true, relayPublicUrl: 'ws://127.0.0.1:18091/relay', tag: 'p1p2' });
    const { base, apiToken } = env;
    let ipSeq = 10;
    const newIp = () => '203.0.113.' + (++ipSeq);
    const p1 = (body, ip, raw) => httpJson('POST', base + '/api/pair/broker/begin', body, { 'x-real-ip': ip || newIp() }, raw);
    const p2 = (body, ip, raw) => httpJson('POST', base + '/api/pair/broker/confirm', body, { 'x-real-ip': ip || newIp() }, raw);
    const b1 = (await httpJson('POST', base + '/api/pair/broker/create', { deviceNameHint: 'P测试' }, { 'x-api-token': apiToken })).body;
    trackSecret(b1.secret);
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    const clientPubKey = ecdh.getPublicKey().toString('base64url');
    const goodNonce = crypto.randomBytes(32).toString('base64url');
    trackSecret(goodNonce);

    // 成功前先把所有非消费类错误分支测掉（注意错误 secret 次数控制在 maxSecretFails=5 以内！本组 1 次错 secret）
    const ipErr = newIp();
    const badJson = await p1(undefined, ipErr, '{broken-json');
    const overBody = await p1({ pairingId: b1.pairingId, secret: b1.secret, padding: 'x'.repeat(5000) }, ipErr);
    const badType = await p1({ pairingId: 12345, secret: b1.secret, deviceNonce: goodNonce, clientPubKey }, ipErr);
    const badSec = await p1({ pairingId: b1.pairingId, secret: 'wrong-secret-xyz-000', deviceNonce: goodNonce, clientPubKey }, ipErr);
    const noId = await p1({ pairingId: 'pp_ffffffffffffffffffffffffffffffff', secret: b1.secret, deviceNonce: goodNonce, clientPubKey }, ipErr);
    const spNonce = await p1({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: ' ' + goodNonce, clientPubKey }, ipErr);
    const shortNonce = await p1({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: 'a'.repeat(15), clientPubKey }, ipErr);
    const badPub = await p1({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce, clientPubKey: 'AAAA' }, ipErr);
    const earlyConf = await p2({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce, approved: true }, ipErr);

    check('P1 错误分支全部固定 3 键：400 非法 JSON/超 4096B/字段类型错、403 PAIRING_INVALID（错 secret 与不存在配对统一）、400 INVALID_DEVICE_NONCE（带空格/15字符）、400 INVALID_CLIENT_PUBKEY',
      badJson.status === 400 && isFail3(badJson, 'BAD_REQUEST')
      && overBody.status === 400 && isFail3(overBody, 'BAD_REQUEST')
      && badType.status === 400 && isFail3(badType, 'BAD_REQUEST')
      && badSec.status === 403 && isFail3(badSec, 'PAIRING_INVALID')
      && noId.status === 403 && isFail3(noId, 'PAIRING_INVALID')
      && spNonce.status === 400 && isFail3(spNonce, 'INVALID_DEVICE_NONCE')
      && shortNonce.status === 400 && isFail3(shortNonce, 'INVALID_DEVICE_NONCE')
      && badPub.status === 400 && isFail3(badPub, 'INVALID_CLIENT_PUBKEY'),
      `codes=${[badJson, overBody, badType, badSec, noId, spNonce, shortNonce, badPub].map((r) => r.status + ':' + (r.body && r.body.errorCode)).join(',')}`);
    check('未 begin 直接 confirm 返回 409 PAIRING_NOT_AVAILABLE 固定 3 键', earlyConf.status === 409 && isFail3(earlyConf, 'PAIRING_NOT_AVAILABLE'), `status=${earlyConf.status} code=${earlyConf.body && earlyConf.body.errorCode}`);

    const ipMain = newIp();
    const p1Ok = await p1({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce, clientPubKey, deviceName: 'P成功机' }, ipMain);
    const noApproved = await p2({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce }, ipMain);
    const wrongNonceConf = await p2({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce + 'a', approved: true }, ipMain);
    check('P1 合法请求成功固定 4 键；P2 缺 approved 返回 400 CONFIRMATION_REQUIRED 3 键、错 nonce 返回 409 DEVICE_BINDING_MISMATCH 3 键',
      p1Ok.status === 200 && isExactKeys(p1Ok.body, ['ok', 'status', 'pairingId', 'expiresAt']) && p1Ok.body.status === 'AWAITING_DEVICE_CONFIRM'
      && noApproved.status === 400 && isFail3(noApproved, 'CONFIRMATION_REQUIRED')
      && wrongNonceConf.status === 409 && isFail3(wrongNonceConf, 'DEVICE_BINDING_MISMATCH'));

    const p2Ok = await p2({ pairingId: b1.pairingId, secret: b1.secret, deviceNonce: goodNonce, approved: true }, ipMain);
    check('P2 信封成功返回固定 8 键且 tokenEnvelope 固定 7 键（无 token/relayTicket 字段），controllerId 36 字符',
      p2Ok.status === 200 && isExactKeys(p2Ok.body, P2_EIGHT_KEYS)
      && isExactKeys(p2Ok.body.tokenEnvelope, ENV_SEVEN_KEYS) && p2Ok.body.tokenEnvelope.alg === 'ECDH-P256-HKDF-SHA256-A256GCM'
      && p2Ok.body.controllerId.length === 36 && !('token' in p2Ok.body) && !('relayTicket' in p2Ok.body) && p2Ok.body.reusedEnvelope === false);
    const plainTok = decryptEnvelopeNode(p2Ok.body.tokenEnvelope, ecdh.getPrivateKey('hex'), b1.pairingId, goodNonce);
    trackSecret(plainTok);
    check('P2 信封解密 token 为 52 字符 pfd_ 且写入设备注册表（明文 token 只存在于客户端解密内存）',
      /^pfd_[0-9a-f]{48}$/.test(plainTok) && env.app.deviceRegistry.findByToken(plainTok)?.id === p2Ok.body.deviceId);

    // USER_REJECTED → HTTP 200 ok:false 3 键
    const br2 = (await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken })).body;
    trackSecret(br2.secret);
    const ipRej = newIp();
    const nRej = crypto.randomBytes(32).toString('base64url');
    await p1({ pairingId: br2.pairingId, secret: br2.secret, deviceNonce: nRej, clientPubKey }, ipRej);
    const rejResp = await p2({ pairingId: br2.pairingId, secret: br2.secret, deviceNonce: nRej, approved: false }, ipRej);
    check('P2 approved:false 取消返回 HTTP 200 且 body 固定 3 键 { ok:false, errorCode:"USER_REJECTED", detail }',
      rejResp.status === 200 && isFail3(rejResp, 'USER_REJECTED'));

    // 409 PAIRING_ALREADY_CONSUMED（超过重取次数后）
    const br3 = (await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken })).body;
    trackSecret(br3.secret);
    const ipReclaim = newIp();
    const n3 = crypto.randomBytes(32).toString('base64url');
    await p1({ pairingId: br3.pairingId, secret: br3.secret, deviceNonce: n3, clientPubKey }, ipReclaim);
    const first3 = await p2({ pairingId: br3.pairingId, secret: br3.secret, deviceNonce: n3, approved: true }, ipReclaim);
    const rc1 = await p2({ pairingId: br3.pairingId, secret: br3.secret, deviceNonce: n3, approved: true }, ipReclaim);
    const rc2 = await p2({ pairingId: br3.pairingId, secret: br3.secret, deviceNonce: n3, approved: true }, ipReclaim);
    const rc3 = await p2({ pairingId: br3.pairingId, secret: br3.secret, deviceNonce: n3, approved: true }, ipReclaim);
    check('P2 HTTP 重取前 2 次返回 8 键且 reusedEnvelope:true 同密文，第 3 次重取返回 409 PAIRING_ALREADY_CONSUMED 3 键',
      first3.status === 200
      && rc1.status === 200 && isExactKeys(rc1.body, P2_EIGHT_KEYS) && rc1.body.reusedEnvelope === true
      && rc2.status === 200 && isExactKeys(rc2.body, P2_EIGHT_KEYS) && rc2.body.reusedEnvelope === true
      && rc1.body.tokenEnvelope.ciphertext === first3.body.tokenEnvelope.ciphertext
      && rc2.body.tokenEnvelope.ciphertext === first3.body.tokenEnvelope.ciphertext
      && rc3.status === 409 && isFail3(rc3, 'PAIRING_ALREADY_CONSUMED'));

    // 410 PAIRING_EXPIRED：B1 创建短 TTL=1000ms 会话过期后 begin
    const brExp = (await httpJson('POST', base + '/api/pair/broker/create', { ttlMs: 1000 }, { 'x-api-token': apiToken })).body;
    trackSecret(brExp.secret);
    await sleep(1150);
    const expBegin = await p1({ pairingId: brExp.pairingId, secret: brExp.secret, deviceNonce: goodNonce, clientPubKey });
    check('P1 过期会话返回 410 PAIRING_EXPIRED 固定 3 键', expBegin.status === 410 && isFail3(expBegin, 'PAIRING_EXPIRED'),
      `status=${expBegin.status} code=${expBegin.body && expBegin.body.errorCode}`);

    // 500 PERSIST_FAILED（confirm 时 save 返回 false 并回滚设备）
    const brPf = (await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken })).body;
    trackSecret(brPf.secret);
    const ipPf = newIp();
    const nPf = crypto.randomBytes(32).toString('base64url');
    const pfBegin = await p1({ pairingId: brPf.pairingId, secret: brPf.secret, deviceNonce: nPf, clientPubKey }, ipPf);
    const beforeDevs = env.app.deviceRegistry.list().length;
    const origSave = env.app.configStore.save.bind(env.app.configStore);
    let failOnce = true;
    env.app.configStore.save = () => { if (failOnce) { failOnce = false; return Promise.resolve(false); } return origSave(); };
    const pfResp = await p2({ pairingId: brPf.pairingId, secret: brPf.secret, deviceNonce: nPf, approved: true }, ipPf);
    env.app.configStore.save = origSave;
    check('P2 configStore.save 失败返回 500 PERSIST_FAILED 固定 3 键并回滚内存注册表新增设备',
      pfBegin.status === 200 && pfResp.status === 500 && isFail3(pfResp, 'PERSIST_FAILED') && env.app.deviceRegistry.list().length === beforeDevs,
      `begin=${pfBegin.status} confirm=${pfResp.status}:${pfResp.body && pfResp.body.errorCode} devs=${beforeDevs}->${env.app.deviceRegistry.list().length}`);

    // 500 PERSIST_FAILED 补充：save() Promise reject（抛异常）也必须回滚注册表并映射固定 3 键（不逃逸成 2 键内部错误）
    const brPfRej = (await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken })).body;
    trackSecret(brPfRej.secret);
    const ipPfRej = newIp();
    const nPfRej = crypto.randomBytes(32).toString('base64url');
    const pfBeginRej = await p1({ pairingId: brPfRej.pairingId, secret: brPfRej.secret, deviceNonce: nPfRej, clientPubKey }, ipPfRej);
    const beforeDevsRej = env.app.deviceRegistry.list().length;
    let rejectMode = true;
    env.app.configStore.save = () => {
      if (rejectMode) { rejectMode = false; return Promise.reject(new Error('simulated-save-rejection')); }
      return origSave();
    };
    const pfRespRej = await p2({ pairingId: brPfRej.pairingId, secret: brPfRej.secret, deviceNonce: nPfRej, approved: true }, ipPfRej);
    env.app.configStore.save = origSave;
    check('P2 configStore.save Promise reject（抛错）同样回滚注册表并返回 500 PERSIST_FAILED 固定 3 键',
      pfBeginRej.status === 200 && pfRespRej.status === 500 && isFail3(pfRespRej, 'PERSIST_FAILED') && env.app.deviceRegistry.list().length === beforeDevsRej,
      `begin=${pfBeginRej.status} confirm=${pfRespRej.status}:${pfRespRej.body && pfRespRej.body.errorCode} devs=${beforeDevsRej}->${env.app.deviceRegistry.list().length}`);

    // 503 CAPACITY_EXHAUSTED（mock pairingBroker.createPairing 返回 PAIRING_CAPACITY）
    const origCreatePairing = env.app.pairingBroker.createPairing;
    env.app.pairingBroker.createPairing = () => ({ ok: false, errorCode: 'PAIRING_CAPACITY', detail: '容量已满' });
    const capB1 = await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken, 'x-real-ip': '203.0.113.240' });
    env.app.pairingBroker.createPairing = origCreatePairing;
    check('B1 容量耗尽映射 503 CAPACITY_EXHAUSTED 固定 3 键并带 Retry-After', capB1.status === 503 && isFail3(capB1, 'CAPACITY_EXHAUSTED') && Boolean(capB1.headers.get('retry-after')));

    // P1/P2 IP maxRequests=20：用已过期会话产生 20 次非安全失败（410，不计 fails），前 20 次 410，第 21 次 429，第 22 次 peek 拦截且不进 broker
    const ipMaxReq = '198.51.100.77';
    const origBeginFn = env.app.pairingBroker.beginPairingOnDevice;
    let beginCalls = 0;
    env.app.pairingBroker.beginPairingOnDevice = (args) => { beginCalls += 1; return origBeginFn(args); };
    const reqStatuses = [];
    for (let i = 0; i < 22; i++) {
      const r = await p1({ pairingId: brExp.pairingId, secret: brExp.secret, deviceNonce: goodNonce, clientPubKey }, ipMaxReq);
      reqStatuses.push(r.status);
    }
    env.app.pairingBroker.beginPairingOnDevice = origBeginFn;
    check('P1/P2 IP maxRequests=20 精确阈值：前 20 次返回业务结果 410，第 21/22 次 peek 预检 429 且均不进 broker',
      reqStatuses.slice(0, 20).every((s) => s === 410) && reqStatuses[20] === 429 && reqStatuses[21] === 429 && beginCalls === 20,
      `statuses=${reqStatuses.join(',')} beginCalls=${beginCalls}`);

    // P1/P2 IP maxFails=10：用 11 个不同会话各错 1 次 secret（绕开单会话 failCount=5 锁定），前 10 次 403，第 11 次 429，第 12 次 peek 预检 429
    const ipMaxFail = '198.51.100.78';
    const failIds = [];
    for (let i = 0; i < 12; i++) {
      const c = (await httpJson('POST', base + '/api/pair/broker/create', {}, { 'x-api-token': apiToken })).body;
      trackSecret(c.secret);
      failIds.push(c);
    }
    beginCalls = 0;
    env.app.pairingBroker.beginPairingOnDevice = (args) => { beginCalls += 1; return origBeginFn(args); };
    const failStatuses = [];
    for (const c of failIds) {
      const r = await p1({ pairingId: c.pairingId, secret: 'wrong-' + c.secret, deviceNonce: goodNonce, clientPubKey }, ipMaxFail);
      failStatuses.push(r.status);
    }
    env.app.pairingBroker.beginPairingOnDevice = origBeginFn;
    check('P1/P2 IP maxFails=10 精确阈值：10 个不同会话各错 1 次 secret 均 403 PAIRING_INVALID，第 11/12 次预检 429 不进 broker',
      failStatuses.slice(0, 10).every((s) => s === 403) && failStatuses[10] === 429 && failStatuses[11] === 429 && beginCalls === 10,
      `statuses=${failStatuses.join(',')} beginCalls=${beginCalls}`);
  }

  /* ================= 9. R1 六键契约、URL 无回退与全部失败状态码键集合 ================= */
  {
    // 本实例不预置 options.relayPublicUrl，动态通过 configStore.data.settings.relayPublicUrl 控制，并预置 relayLocalUrl 验证绝不回退
    const env = await startBrokerEnv({ brokerHttpEnabled: true, relayLocalUrl: 'ws://127.0.0.1:19444/relay', relayPublicUrl: '', pairCodeEnv: '112233', tag: 'r1-url' });
    const { app, base, apiToken } = env;
    app.configStore.data.settings.relayLocalUrl = 'ws://127.0.0.1:19444/relay';
    const leg = await pairLegacy6(base, '112233', 'R1测试手机');

    // 包一层 spy 统计 issueDeviceTicket 真实调用次数
    const origIssue = app.pairingBroker.issueDeviceTicket.bind(app.pairingBroker);
    let issueCalls = 0;
    app.pairingBroker.issueDeviceTicket = (...args) => { issueCalls += 1; return origIssue(...args); };

    // relayPublicUrl 空但 relayLocalUrl 非空 → 503 且 0 签票
    const r1Empty = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
    check('URL 无回退：relayLocalUrl 已配但 relayPublicUrl 为空 → R1 返回 503 RELAY_NOT_CONFIGURED 3 键且 issueDeviceTicket 调用 0 次',
      r1Empty.status === 503 && isFail3(r1Empty, 'RELAY_NOT_CONFIGURED') && issueCalls === 0 && Boolean(r1Empty.headers.get('retry-after')));

    // 非法 relayPublicUrl 各形态 → 503 且仍 0 签票
    for (const badUrl of ['ws://203.0.113.20/relay', 'wss://relay.example.com/badpath', 'wss://relay.example.com/relay?x=1', 'http://127.0.0.1:19445/relay']) {
      app.configStore.data.settings.relayPublicUrl = badUrl;
      const rr = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
      if (!(rr.status === 503 && isFail3(rr, 'RELAY_NOT_CONFIGURED') && issueCalls === 0)) {
        check('非法 relayPublicUrl 示例拒绝且 0 签票（示例 ' + badUrl + '）', false);
      }
    }
    check('全部非法 relayPublicUrl 样例均 503 且累计 issueDeviceTicket 仍 0 调用', issueCalls === 0);

    // 有效 relayPublicUrl（USB reverse 手机侧端口 <R_phone> 与电脑侧 <R_pc> 不同）→ 返回 <R_phone> 原字符串
    const phoneUrl = 'ws://127.0.0.1:19555/relay';
    app.configStore.data.settings.relayPublicUrl = phoneUrl;
    const r1Ok1 = await httpJson('POST', base + '/api/relay-ticket', { deviceId: leg.deviceId }, { Authorization: 'Bearer ' + leg.token });
    const r1Ok2 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
    check('R1 成功固定 6 键含 ok、无 role，relayUrl 严格等于 relayPublicUrl（<R_phone>）而不等于电脑侧 relayLocalUrl（<R_pc>）',
      r1Ok1.status === 200 && isExactKeys(r1Ok1.body, R1_SIX_KEYS) && r1Ok1.body.ok === true
      && r1Ok1.body.relayUrl === phoneUrl && r1Ok1.body.relayUrl !== 'ws://127.0.0.1:19444/relay'
      && r1Ok2.status === 200 && isExactKeys(r1Ok2.body, R1_SIX_KEYS) && r1Ok1.body.relayTicket !== r1Ok2.body.relayTicket
      && r1Ok1.body.expiresAt === r1Ok1.body.expiresAt && !('role' in r1Ok1.body) && issueCalls === 2);

    // R1 各失败路径 3 键断言（注意失败 IP 桶 maxFails=10，无 token 401 少测几次避免触发 429）
    const badJson = await httpJson('POST', base + '/api/relay-ticket', undefined, { Authorization: 'Bearer ' + leg.token }, '{not-json');
    const noAuth = await httpJson('POST', base + '/api/relay-ticket', {});
    const badToken = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer pfd_' + '0'.repeat(48) });
    const xApiOnly = await httpJson('POST', base + '/api/relay-ticket', {}, { 'x-api-token': apiToken }); // apiToken 绝不能当设备 token 用！
    const wrongDevId = await httpJson('POST', base + '/api/relay-ticket', { deviceId: 'd_wrong_other' }, { Authorization: 'Bearer ' + leg.token });
    check('R1 失败 3 键：400 非法 JSON、401 无 Bearer/错 token、x-api-token 不能冒充 deviceToken（仍 401）、403 deviceId 身份不符',
      badJson.status === 400 && isFail3(badJson, 'BAD_REQUEST')
      && noAuth.status === 401 && isFail3(noAuth, 'UNAUTHORIZED')
      && badToken.status === 401 && isFail3(badToken, 'UNAUTHORIZED')
      && xApiOnly.status === 401 && isFail3(xApiOnly, 'UNAUTHORIZED')
      && wrongDevId.status === 403 && isFail3(wrongDevId, 'IDENTITY_MISMATCH'));

    // 429（已认证 deviceId 限速 12/60s：前面 r1Ok1/r1Ok2 用了 2 次，再打到超 12 次）
    let got429 = null;
    for (let i = 0; i < 12 && !got429; i++) {
      const rr = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + leg.token });
      if (rr.status === 429) got429 = rr;
      else if (rr.status !== 200) break;
    }
    check('R1 已认证 deviceId 超过 12 次/分限速后返回 429 RATE_LIMITED 固定 3 键并带 Retry-After',
      Boolean(got429) && isFail3(got429, 'RATE_LIMITED') && Boolean(got429.headers.get('retry-after')));

    // R1 未认证失败按 IP maxFails=10（独立实例 + 回环反代 X-Real-IP 隔离桶）
    const r1uEnv = await startBrokerEnv({ brokerHttpEnabled: true, relayPublicUrl: 'ws://127.0.0.1:18092/relay', trustProxy: true, tag: 'r1-unauth-ip' });
    const uIp = { 'x-real-ip': '203.0.113.150', Authorization: 'Bearer pfd_' + 'f'.repeat(48) };
    const uStatuses = [];
    for (let i = 0; i < 12; i++) {
      const ur = await httpJson('POST', r1uEnv.base + '/api/relay-ticket', {}, uIp);
      uStatuses.push(`${ur.status}:${ur.body && ur.body.errorCode}`);
    }
    check('R1 未认证失败 IP maxFails=10：前 10 次 401 UNAUTHORIZED，第 11 次 429 RATE_LIMITED 带 Retry-After，第 12 次预检 429',
      uStatuses.slice(0, 10).every((x) => x === '401:UNAUTHORIZED') && uStatuses[10] === '429:RATE_LIMITED' && uStatuses[11] === '429:RATE_LIMITED',
      uStatuses.join(','));

    // 503 TICKET_CAPACITY 与 409 DEVICE_NOT_FOUND（用新配对信封设备避开 429 桶，stub 内部返回值验证 HTTP 映射）
    const freshEnvPair = await pairEnvelopeHttp(base, apiToken, 'R1容量映射机');
    app.pairingBroker.issueDeviceTicket = () => ({ ok: false, errorCode: 'TICKET_CAPACITY', detail: '票据槽位已满' });
    const r1Cap = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + freshEnvPair.token });
    app.pairingBroker.issueDeviceTicket = () => ({ ok: false, errorCode: 'DEVICE_NOT_FOUND', detail: '设备已不存在' });
    const r1Nf = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + freshEnvPair.token });
    app.pairingBroker.issueDeviceTicket = (args) => origIssue(args);
    check('R1 内部失败映射固定 3 键：TICKET_CAPACITY → 503 CAPACITY_EXHAUSTED（带 Retry-After），DEVICE_NOT_FOUND → 409',
      r1Cap.status === 503 && isFail3(r1Cap, 'CAPACITY_EXHAUSTED') && Boolean(r1Cap.headers.get('retry-after'))
      && r1Nf.status === 409 && isFail3(r1Nf, 'DEVICE_NOT_FOUND'));
  }

  /* ================= 10. R-REV-1～R-REV-6 全量真实 Relay 拓扑测试 ================= */
  await runRevTests1to6();

  /* ================= 11. R-REV-7 真实子进程重启测试 ================= */
  await runRevTest7();

  /* ================= 12. 跨进程在线撤销验证（内部 RPC + 独立 OS 子进程验票） ================= */
  await runCrossProcessRpcRevocationTest();

  /* ================= 12b. F07 server.mjs 真实子进程默认全关/开启测试 ================= */
  await runServerEntrypointTest();

  /* ================= 收尾：清理子进程/服务/连接与文件明文泄露扫描 ================= */
  for (const fn of closers.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } }
  // 给异步 audit 队列充足落盘时间（stop 内已 await auditLog.flush()）
  await sleep(150);
  let leakCount = 0;
  const leakFiles = [];
  for (const dir of tmpDirs) {
    for (const name of ['audit.jsonl', 'audit.jsonl.1', 'config.json', 'config.json.bak', 'revocations.jsonl']) {
      const fp = path.join(dir, name);
      if (!fs.existsSync(fp)) continue;
      let text = '';
      try { text = fs.readFileSync(fp, 'utf8'); } catch { continue; }
      for (const s of allSensitive) {
        if (text.includes(s)) { leakCount += 1; leakFiles.push(fp + ' <- ' + s.slice(0, 6) + '...'); }
      }
    }
  }
  check('全量文件级脱敏扫描：所有测试 DATA_DIR 的 audit.jsonl/config.json/.bak/revocations.jsonl 均不含明文 secret/deviceNonce/pfd_/rt_',
    leakCount === 0, leakFiles.slice(0, 3).join(' | '));

  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch { /* ignore */ }
  }
  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

/* =====================================================================
 * R-REV-1～R-REV-6 实现
 * ===================================================================== */
async function runRevTests1to6() {
  // ---- R-REV-1：未用 ticket 立即失效 + 只删注册表兜底 DEVICE_REVOKED + 旧 deviceToken /device 401 ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev1' });
    const { app, relay, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV1手机');
    const tickets = [];
    for (let i = 0; i < 3; i++) {
      const r1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
      if (r1.status === 200) tickets.push(r1.body.relayTicket);
      trackSecret(r1.body && r1.body.relayTicket);
    }
    const rev = await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    check('R-REV-1 前置：预签 3 张未用 ticket 后管理端撤销成功返回固定 8 键 PERSISTED',
      tickets.length === 3 && rev.status === 200 && isExactKeys(rev.body, REV_EIGHT_KEYS) && rev.body.revocationStatus === 'PERSISTED' && rev.body.ok === true);

    let allRejected = tickets.length === 3;
    const codes = [];
    for (const t of tickets) {
      const ph = makeRelayPhone(relayUrl, { credential: t, deviceId: paired.deviceId, controllerId: app.localControllerId, autoAck: false });
      try {
        const ar = await ph.wait((m) => m.type === 'relay_auth_result', 'rrev1 ticket reject', 3000);
        codes.push(ar.errorCode);
        if (ar.ok) allRejected = false;
        if (!['INVALID_CREDENTIAL', 'DEVICE_REVOKED'].includes(ar.errorCode)) allRejected = false;
      } catch { allRejected = false; }
      ph.close();
    }
    // 构造「只删注册表未清票据」场景验证 isDeviceAllowed/findById 兜底
    const otherPair = await pairEnvelopeHttp(base, apiToken, 'RREV1兜底机');
    const tkOther = app.pairingBroker.issueDeviceTicket({ deviceId: otherPair.deviceId });
    app.deviceRegistry.remove(otherPair.deviceId); // 直接删注册表，绕过 revokeDeviceTickets
    const fallbackVerify = app.pairingBroker.verifyRelayTicket({ credential: tkOther.relayTicket, role: 'device', deviceId: otherPair.deviceId, controllerId: app.localControllerId });
    const dev401 = await assertOldTokenRejected(env.port, paired.token);
    check('R-REV-1：撤销后 3 张未用票连 Relay 全部认证失败（INVALID_CREDENTIAL/DEVICE_REVOKED）且不进入会话；只删注册表时兜底返回 DEVICE_REVOKED；旧 deviceToken 连 /device 401',
      allRejected && fallbackVerify.ok === false && fallbackVerify.errorCode === 'DEVICE_REVOKED' && dev401 && relay.stats().devicesOnline === 0,
      `codes=${codes.join(',')}, fallback=${fallbackVerify.errorCode}`);

    // R-REV-6 同组复用前先把环境独立，下面单独块测 R-REV-6
  }

  // ---- R-REV-2：Relay 在线收到 kick，手机收 device_removed 与 4412 ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev2' });
    const { app, relay, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV2手机');
    const r1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    trackSecret(r1.body.relayTicket);
    const ph = makeRelayPhone(relayUrl, { credential: r1.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId });
    ph.ws.addEventListener('open', () => {}); // open 由 makeRelayPhone 内部发送 auth
    await ph.wait((m) => m.type === 'relay_auth_result' && m.ok, 'rrev2 auth ok');
    ph.sendHello();
    await waitFor(() => Boolean(app.connectionManager.deviceClients.get(paired.deviceId)) && app.connectionManager.deviceClients.get(paired.deviceId).protocolVersion === 2, 4000, 25, 'rrev2 vclient hello v2');
    closers.push(() => ph.close());

    const rev = await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    const downMsg = await ph.wait((m) => m.type === 'error' && m.detail === 'device_removed', 'rrev2 device_removed', 4000);
    const closeInfo = await ph.waitClose(4000);
    await waitFor(() => !app.connectionManager.deviceClients.has(paired.deviceId), 3000, 25, 'rrev2 deviceClients removed');
    await waitFor(() => relay.stats().devicesOnline === 0, 3000, 25, 'rrev2 relay device gone');
    check('R-REV-2：在线 kick 后手机收到 {type:"error",detail:"device_removed"} 且以 4412 关闭，Relay 移除会话并广播下线、控制器 deviceClients 摘除',
      isExactKeys(rev.body, REV_EIGHT_KEYS) && rev.body.ok === true
      && downMsg.detail === 'device_removed' && closeInfo && closeInfo.code === 4412
      && !app.connectionManager.deviceClients.has(paired.deviceId) && relay.stats().devicesOnline === 0);
  }

  // ---- R-REV-3：隧道离线时移除，恢复隧道后旧快照中的已撤销设备不复活并被补踢 ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev3' });
    const { app, relay, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV3手机');
    const r1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    trackSecret(r1.body.relayTicket);
    const ph = makeRelayPhone(relayUrl, { credential: r1.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId });
    await ph.wait((m) => m.type === 'relay_auth_result' && m.ok);
    ph.sendHello();
    await waitFor(() => Boolean(app.connectionManager.deviceClients.get(paired.deviceId)), 4000, 25, 'rrev3 initial online');
    closers.push(() => ph.close());

    // 只断控制器隧道（Relay Server 保持运行、手机保持连接在同一个 relay 上）
    await app.relayClient.stop();
    await waitFor(() => app.relayClient.connected === false && !app.connectionManager.deviceClients.has(paired.deviceId), 3000, 25, 'rrev3 controller tunnel down');
    check('R-REV-3 前置：controller 隧道断开但手机仍连活着的 Relay（手机 socket 未关、Relay devicesOnline 仍为 1）',
      app.relayClient.connected === false && !ph.closed && relay.stats().devicesOnline === 1);

    const preMsgCount = ph.messages.length;
    const rev = await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    await sleep(250);
    check('R-REV-3 隧道离线期间移除：本地注册表已删、revoke PERSISTED 落盘、踢线未送达手机（手机零新消息）',
      rev.body && rev.body.revocationStatus === 'PERSISTED' && rev.body.configCleaned === true
      && app.deviceRegistry.findById(paired.deviceId) === null && !app.connectionManager.deviceClients.has(paired.deviceId)
      && ph.messages.length === preMsgCount);

    // 恢复控制器隧道连同一个 relay 实例
    await app.relayClient.start();
    // relay 认证后马上推 snapshot，attachVirtualDevice 实时拒挂并补发 relay_kick_device → Relay 给手机发 device_removed + close 4412
    const kickErr = await ph.wait((m) => m.type === 'error' && m.detail === 'device_removed', 'rrev3 late kick device_removed', 5000);
    const closeInfo = await ph.waitClose(5000);
    await sleep(250);
    check('R-REV-3：隧道恢复收到含旧设备的快照后已撤销设备 0 次挂入 deviceClients、0 条指令下发，控制器补发 kick 使残留手机被 Relay 关闭（4412）',
      Boolean(kickErr) && closeInfo && closeInfo.code === 4412 && !app.connectionManager.deviceClients.has(paired.deviceId)
      && app.relayClient.virtualDeviceCount === 0);
  }

  // ---- R-REV-4：迟到的 up、snapshot 与迟到消息/旧 socket 不能重新挂载或完成伪造 ACK ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev4' });
    const { app, relay, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV4手机');
    const r1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    trackSecret(r1.body.relayTicket);
    const ph = makeRelayPhone(relayUrl, { credential: r1.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId, autoAck: false });
    await ph.wait((m) => m.type === 'relay_auth_result' && m.ok);
    ph.sendHello();
    await waitFor(() => Boolean(app.connectionManager.deviceClients.get(paired.deviceId)), 4000, 25, 'rrev4 online');
    closers.push(() => ph.close());

    // 先发一条在途指令拿到真实历史 commandId，然后撤销设备（让旧 socket 迟到 ACK 不再被接受）
    const inFlightPromise = app.commandManager.execute({ rawAction: 'swipe', payload: { dir: 'up' }, source: 'rrev4', targetDeviceId: paired.deviceId, timeoutMs: 800 });
    await ph.wait((m) => m.type === 'cmd', 'rrev4 cmd before revoke', 3000);
    const cmdMsg = ph.messages.filter((m) => m.type === 'cmd').pop();

    const addSocketSpy = app.connectionManager.addDeviceSocket;
    let attachAttempts = 0;
    app.connectionManager.addDeviceSocket = (...args) => { attachAttempts += 1; return addSocketSpy(...args); };
    const ackSpy = app.commandManager.handleDeviceAck;
    let ackPassedToManager = 0;
    app.commandManager.handleDeviceAck = (...args) => { ackPassedToManager += 1; return ackSpy(...args); };

    await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    attachAttempts = 0; // 只统计撤销之后的挂载尝试

    // ① 通过真实桥入口模拟迟到 up / snapshot 挂载调用（relay-client 收到 up/snapshot 即调 attachVirtualDevice）
    const fakeV1 = { kind: 'device', deviceId: paired.deviceId, sessionId: 'late-up-session', closed: false, sendJson() { return true; }, close() { this.closed = true; } };
    const fakeV2 = { kind: 'device', deviceId: paired.deviceId, sessionId: 'late-snap-session', closed: false, sendJson() { return true; }, close() { this.closed = true; } };
    app.relayBridge.attachVirtualDevice(fakeV1);
    app.relayBridge.attachVirtualDevice(fakeV2);
    // ② 调用 relayBridge.handleVirtualDeviceMessage 投递迟到 hello / ack / volume
    await app.relayBridge.handleVirtualDeviceMessage(fakeV1, { type: 'hello', protocolVersion: 2, capabilities: ['dedupe'] });
    await app.relayBridge.handleVirtualDeviceMessage(fakeV1, { type: 'ack', id: cmdMsg.id, commandId: cmdMsg.commandId, sessionId: cmdMsg.sessionId, ok: true, executionStatus: 'EXECUTED', detail: 'forged-late-ack' });
    // ③ 直连 /device 旧 token 升级（模拟旧 socket 重连）→ 401
    const oldReconnectStatus = await wsUpgradeStatus(env.port, '/device', { Authorization: 'Bearer ' + paired.token });
    const inflightRes = await inFlightPromise;
    await sleep(100);

    check('R-REV-4：迟到 up/snapshot 与迟到 hello/ack 均被实时拦截（addDeviceSocket 0 次、commandManager.handleDeviceAck 0 次收到伪造 ACK、伪造 ACK 完成 pending 次数=0）',
      attachAttempts === 0 && ackPassedToManager === 0
      && !app.connectionManager.deviceClients.has(paired.deviceId)
      && inflightRes.ok !== true && inflightRes.executionStatus === 'UNKNOWN' // 撤销断连已结算 UNKNOWN，迟到伪造 ack 不改写结果
      && oldReconnectStatus === 401, `inflightStatus=${inflightRes.executionStatus}`);
  }

  // ---- R-REV-5：kick 发送失败（抛异常与返回 false）时本地注册表仍拒绝，恢复后补踢清理残留 ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev5' });
    const { app, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV5手机');
    const r1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    trackSecret(r1.body.relayTicket);
    const ph = makeRelayPhone(relayUrl, { credential: r1.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId });
    await ph.wait((m) => m.type === 'relay_auth_result' && m.ok);
    ph.sendHello();
    await waitFor(() => Boolean(app.connectionManager.deviceClients.get(paired.deviceId)), 4000, 25, 'rrev5 online');
    closers.push(() => ph.close());

    // ① sendControl 抛异常
    app.relayClient.sendControl = () => { throw new Error('simulated kick exception'); };
    const rThrow = await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    // 恢复真实 sendControl（此时隧道尚在但 ph 还在 Relay 上：手动补踢前先模拟第二个场景）
    const appCfgText = fs.readFileSync(path.join(env.dir, 'config.json'), 'utf8');
    const dev401 = await assertOldTokenRejected(env.port, paired.token);
    const offlineExec = await app.executeAction('swipe', { dir: 'up' }, 'rrev5-check', 800, paired.deviceId);
    check('R-REV-5a：sendControl 抛异常时撤销不向外抛异常、返回 PERSISTED 8 键、注册表与 config.json 均无此设备、/device 与 R1 401、指令 OFFLINE 不落 Mock',
      rThrow.status === 200 && isExactKeys(rThrow.body, REV_EIGHT_KEYS) && rThrow.body.revocationStatus === 'PERSISTED' && rThrow.body.configCleaned === true
      && !app.deviceRegistry.findById(paired.deviceId) && !appCfgText.includes(paired.deviceId)
      && dev401 && offlineExec && offlineExec.errorCode === 'OFFLINE' && !offlineExec.simulated);

    // ② 另一台设备 sendControl 返回 false
    const paired2 = await pairEnvelopeHttp(base, apiToken, 'RREV5手机2');
    app.relayClient.sendControl = () => false;
    let rFalse = null;
    try {
      rFalse = await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired2.deviceId }, { 'x-api-token': apiToken });
    } catch (e) { rFalse = { err: String(e) }; }
    check('R-REV-5b：sendControl 返回 false 时本地仍返回 PERSISTED 且注册表拒绝',
      rFalse && rFalse.body && rFalse.body.revocationStatus === 'PERSISTED' && rFalse.body.configCleaned === true && !app.deviceRegistry.findById(paired2.deviceId));

    // 等待审计落盘后确认记了 device.revoke_kick_deferred
    await app.stop(); // stop 内 flush audit
    await waitFor(() => {
      try { return fs.readFileSync(path.join(env.dir, 'audit.jsonl'), 'utf8').includes('device.revoke_kick_deferred'); } catch { return false; }
    }, 3000, 50, 'audit revoke_kick_deferred');
    check('R-REV-5 审计验证：kick 失败记录 device.revoke_kick_deferred 审计事件（可重查确认）', true);
  }

  // ---- R-REV-6：旧已核销票/旧未用票/原 confirm/旧 socket 迟到 ACK/旧 token R1 均不能恢复身份 ----
  {
    const env = await startBrokerEnv({ withRelay: true, brokerHttpEnabled: true, tag: 'rrev6' });
    const { app, base, relayUrl, apiToken } = env;
    const paired = await pairEnvelopeHttp(base, apiToken, 'RREV6手机');
    // 票 A：经 Relay 真连一次核销（t.used=true）
    const r1A = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    const phA = makeRelayPhone(relayUrl, { credential: r1A.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId, autoAck: false });
    await phA.wait((m) => m.type === 'relay_auth_result' && m.ok);
    phA.sendHello();
    await waitFor(() => Boolean(app.connectionManager.deviceClients.get(paired.deviceId)), 4000, 25, 'rrev6 phA online');
    closers.push(() => phA.close());
    // 票 B：未用留作撤销测试
    const r1B = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });
    trackSecret(r1A.body.relayTicket, r1B.body.relayTicket);

    const cmdP = app.commandManager.execute({ rawAction: 'swipe', payload: { dir: 'up' }, source: 'rrev6', targetDeviceId: paired.deviceId, timeoutMs: 700 });
    await sleep(50);
    await httpJson('POST', base + '/api/devices/revoke', { deviceId: paired.deviceId }, { 'x-api-token': apiToken });
    const oldClientRef = app.connectionManager.deviceClients.get(paired.deviceId); // undefined（已摘除）

    // ① 已核销票 → CREDENTIAL_REUSED（或 INVALID_CREDENTIAL）
    const phOldUsed = makeRelayPhone(relayUrl, { credential: r1A.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId, autoAck: false });
    const usedRes = await phOldUsed.wait((m) => m.type === 'relay_auth_result', 'rrev6 used ticket reject');
    phOldUsed.close();
    // ② 未用票 → 拒绝
    const phOldUnused = makeRelayPhone(relayUrl, { credential: r1B.body.relayTicket, deviceId: paired.deviceId, controllerId: app.localControllerId, autoAck: false });
    const unusedRes = await phOldUnused.wait((m) => m.type === 'relay_auth_result', 'rrev6 unused ticket reject');
    phOldUnused.close();
    // ③ 原 pairingId+secret+deviceNonce 再 confirm（HTTP P2）→ PAIRING_ALREADY_CONSUMED 且不含 token/tokenEnvelope
    const reConf = await httpJson('POST', base + '/api/pair/broker/confirm', { pairingId: paired.pairingId, secret: paired.secret, deviceNonce: paired.deviceNonce, approved: true });
    // ④ 保留旧对象引用投递伪造 ok:true ACK
    const ackSpy = app.commandManager.handleDeviceAck;
    let fakeAckAccepted = 0;
    app.commandManager.handleDeviceAck = (...args) => { fakeAckAccepted += 1; return ackSpy(...args); };
    const staleClient = oldClientRef || { kind: 'device', deviceId: paired.deviceId, sessionId: 'old-sess', closed: false, sendJson() {}, close() {} };
    await app.relayBridge.handleVirtualDeviceMessage(staleClient, { type: 'ack', id: 1, ok: true, executionStatus: 'EXECUTED', detail: 'forged-after-revoke' });
    const cmdSettled = await cmdP; // 应已在撤销时按 UNKNOWN 结算
    await sleep(50);
    // ⑤ 旧 token 调 R1 → 401 3 键
    const oldR1 = await httpJson('POST', base + '/api/relay-ticket', {}, { Authorization: 'Bearer ' + paired.token });

    check('R-REV-6：旧已核销票被拒（CREDENTIAL_REUSED）、旧未用票被拒、原 confirm 返回 PAIRING_ALREADY_CONSUMED 无 token/信封、伪造 ACK 0 次进入 commandManager、旧 token R1 401 3 键',
      !usedRes.ok && usedRes.errorCode === 'CREDENTIAL_REUSED'
      && !unusedRes.ok
      && reConf.status === 409 && isFail3(reConf, 'PAIRING_ALREADY_CONSUMED') && !('token' in reConf.body) && !('tokenEnvelope' in reConf.body)
      && fakeAckAccepted === 0 && !cmdSettled.ok && cmdSettled.executionStatus === 'UNKNOWN'
      && oldR1.status === 401 && isFail3(oldR1, 'UNAUTHORIZED'),
      `used=${usedRes.errorCode} unused=${unusedRes.errorCode} reConf=${reConf.status}/${reConf.body && reConf.body.errorCode} ackSpy=${fakeAckAccepted} cmd=${cmdSettled.executionStatus}/ok=${cmdSettled.ok} oldR1=${oldR1.status}`);
  }
}

/* =====================================================================
 * R-REV-7：真实独立 Node 子进程 + 相同 DATA_DIR 重启撤销防复活与 WAL 安全测试
 * ===================================================================== */
async function runRevTest7() {
  const shaHex = (s) => crypto.createHash('sha256').update(s).digest('hex');

  // ---------- 准备阶段 + 主场景 A（configStore.save 失败但 WAL 成功） ----------
  const dirA = newDir('rrev7-A');
  const portA = await reserveFreePort();
  const P1 = spawnRrev7Child({ RREV7_DATA_DIR: dirA, RREV7_FORCE_SAVE_FAIL: '0' }, portA);
  const baseA = `http://127.0.0.1:${portA}`;
  let pairedInfo = null;
  try {
    const r1 = await P1.ready();
    const gp = await P1.send({ cmd: 'get_pair_code' });
    const pairRes = await httpJson('POST', baseA + '/api/pair', { code: gp.pairCode, name: 'RREV7被撤设备', platform: 'android' });
    pairedInfo = { deviceId: pairRes.body.deviceId, token: pairRes.body.token, tokenHash: shaHex(pairRes.body.token) };
    trackSecret(pairedInfo.token);

    // 验证链路真实可用（连接一次 /device）
    const testWs = new WebSocket(`ws://127.0.0.1:${portA}/device?token=${encodeURIComponent(pairedInfo.token)}`);
    await new Promise((res, rej) => { testWs.addEventListener('open', res, { once: true }); testWs.addEventListener('error', rej, { once: true }); });
    testWs.close();

    const mb = await P1.send({ cmd: 'ensure_mirror_backup' });
    const cfgPath = path.join(dirA, 'config.json');
    const bakPath = path.join(dirA, 'config.json.bak');
    const origCfgBuf = fs.readFileSync(cfgPath);
    const origBakBuf = fs.readFileSync(bakPath);
    check('R-REV-7 准备：真实 6 位码配对成功且 config.json 与 config.json.bak 均真实包含该设备 tokenHash（备份轮换已确认）',
      r1.port === portA && mb.ok === true && origCfgBuf.toString('utf8').includes(pairedInfo.tokenHash) && origBakBuf.toString('utf8').includes(pairedInfo.tokenHash));

    // 步骤 1：强制 configStore.save 失败
    const liveWs = new WebSocket(`ws://127.0.0.1:${portA}/device?token=${encodeURIComponent(pairedInfo.token)}`);
    await new Promise((res) => { liveWs.addEventListener('open', res, { once: true }); liveWs.addEventListener('error', res, { once: true }); });
    const liveCloseP = new Promise((res) => liveWs.addEventListener('close', (ev) => res({ code: ev.code }), { once: true }));

    await P1.send({ cmd: 'set_flags', forceSaveFail: true });
    const step1 = await P1.send({ cmd: 'revoke', deviceId: pairedInfo.deviceId });
    const cfgAfterStep1 = fs.readFileSync(cfgPath, 'utf8');
    const walAfterStep1 = fs.existsSync(path.join(dirA, 'revocations.jsonl')) ? fs.readFileSync(path.join(dirA, 'revocations.jsonl'), 'utf8') : '';
    const walHasRec = walAfterStep1.split('\n').filter(Boolean).some((l) => { try { const o = JSON.parse(l); return o.id === pairedInfo.deviceId && o.tokenHash === pairedInfo.tokenHash; } catch { return false; } });

    check('R-REV-7 步骤1：强制 save 失败后返回 PERSISTED_CONFIG_PENDING 固定 8 键（journalPersisted:true/configCleaned:false/ok:false/CONFIG_SYNC_PENDING）且不进入降级',
      isExactKeys(step1.res, REV_EIGHT_KEYS)
      && step1.res.ok === false && step1.res.journalPersisted === true && step1.res.configCleaned === false
      && step1.res.runtimeBlocked === true && step1.res.revocationStatus === 'PERSISTED_CONFIG_PENDING'
      && step1.res.errorCode === 'CONFIG_SYNC_PENDING' && step1.diag.securityDegraded === false
      && step1.hasDeviceInRegistry === false && !step1.onlineDeviceIds.includes(pairedInfo.deviceId));

    check('R-REV-7 步骤1 磁盘铁证：revocations.jsonl 已含撤销记录，而 config.json 仍含旧 tokenHash（未借清理主文件造假）',
      walHasRec && cfgAfterStep1.includes(pairedInfo.tokenHash));

    // 步骤 2：当前进程 P1 拒绝旧 token
    const liveClosed = await Promise.race([liveCloseP, sleep(2500).then(() => null)]);
    const p1Rejects = await assertOldTokenRejected(portA, pairedInfo.token);
    const p1Exec = await P1.send({ cmd: 'exec', deviceId: pairedInfo.deviceId });
    check('R-REV-7 步骤2：当前进程 P1 旧 token 升级（Bearer/query）均 401、R1 401 UNAUTHORIZED 3 键、在线连接被关闭、下发指令返回 OFFLINE 不执行',
      p1Rejects && liveClosed !== null && p1Exec.ok === false && p1Exec.errorCode === 'OFFLINE' && p1Exec.simulated === false);

    // 步骤 3：停止 P1 并用同一 DATA_DIR 启动全新 Node 子进程 P2a / P2b
    const p1Exit = await P1.stopClean();
    const cfgAfterP1Exit = fs.readFileSync(cfgPath);
    const bakAfterP1Exit = fs.existsSync(bakPath) ? fs.readFileSync(bakPath, 'utf8') : '';
    const postP1CfgBuf = Buffer.from(cfgAfterP1Exit);
    check('R-REV-7 步骤3a：P1 完全退出（code=0）且退出时磁盘 config.json 与 .bak 仍含旧 tokenHash（确为写盘失败态）',
      p1Exit && p1Exit.code === 0 && cfgAfterP1Exit.toString('utf8').includes(pairedInfo.tokenHash) && bakAfterP1Exit.includes(pairedInfo.tokenHash));

    // P2a（正常可写）
    const P2a = spawnRrev7Child({ RREV7_DATA_DIR: dirA, RREV7_FORCE_SAVE_FAIL: '0', RREV7_CHECK_DEVICE_ID: pairedInfo.deviceId }, portA);
    const rP2a = await P2a.ready();
    const p2aRejects = await assertOldTokenRejected(portA, pairedInfo.token);
    const p2aExec = await P2a.send({ cmd: 'exec', deviceId: pairedInfo.deviceId });
    check('R-REV-7 步骤3/4a：全新 OS 子进程 P2a（PID 不同）同 DATA_DIR 启动，hasDeviceInRegistry=false、旧 token 全 401、指令 OFFLINE',
      P2a.pid !== P1.pid && rP2a.hasDeviceInRegistry === false && rP2a.diag.bootSteps.includes('wal_restored')
      && p2aRejects && p2aExec.ok === false && p2aExec.errorCode === 'OFFLINE');
    await P2a.stopClean();

    // 恢复 P1 退出时的原始 config.json 后跑 P2b（从启动第一次 save 起持续写盘失败），保证 P2b 条件同样硬核
    fs.writeFileSync(cfgPath, postP1CfgBuf);
    const P2b = spawnRrev7Child({ RREV7_DATA_DIR: dirA, RREV7_FORCE_SAVE_FAIL: '1', RREV7_CHECK_DEVICE_ID: pairedInfo.deviceId }, portA);
    const rP2b = await P2b.ready();
    const p2bRejects = await assertOldTokenRejected(portA, pairedInfo.token);
    await P2b.stopClean();
    const cfgAfterP2bExit = fs.readFileSync(cfgPath, 'utf8');
    check('R-REV-7 步骤3/4b：全新子进程 P2b 连启动初始 save() 也持续失败时，旧 token 仍全部 401 且退出后磁盘 config.json 仍含旧 tokenHash（证明纯靠 WAL 恢复拦截）',
      P2b.pid !== P2a.pid && rP2b.hasDeviceInRegistry === false && p2bRejects && cfgAfterP2bExit.includes(pairedInfo.tokenHash));

    // 步骤 5 证据①：内部步骤序列 + 单调时钟断言（在 P2a 的就绪诊断上已采集，重新从独立实例断言一次确保显式记录）
    const P2d = spawnRrev7Child({ RREV7_DATA_DIR: dirA, RREV7_FORCE_SAVE_FAIL: '0', RREV7_CHECK_DEVICE_ID: pairedInfo.deviceId }, portA);
    const rP2d = await P2d.ready();
    const bootIdxWal = rP2d.diag.bootSteps.indexOf('wal_restored');
    const bootIdxHttp = rP2d.diag.bootSteps.indexOf('http_listening');
    check('R-REV-7 步骤5 证据①：bootSteps 中 wal_restored 严格在 http_listening 之前且单调时钟 revocationRestoredPerfMs <= firstListenPerfMs',
      bootIdxWal !== -1 && bootIdxHttp !== -1 && bootIdxWal < bootIdxHttp
      && Number.isFinite(rP2d.diag.revocationRestoredPerfMs) && Number.isFinite(rP2d.diag.firstListenPerfMs)
      && rP2d.diag.revocationRestoredPerfMs <= rP2d.diag.firstListenPerfMs);
    await P2d.stopClean();

    // 步骤 5 证据②：外部真实 TCP 黑盒（120ms 人为慢恢复 + connect 回调同步 existsSync 标记文件）
    const dirC = newDir('rrev7-C');
    fs.copyFileSync(path.join(dirA, 'revocations.jsonl'), path.join(dirC, 'revocations.jsonl'));
    fs.writeFileSync(path.join(dirC, 'config.json'), postP1CfgBuf);
    const markerFile = path.join(dirC, 'rrev7-wal-restored.marker');
    const portC = await reserveFreePort();
    const P2c = spawnRrev7Child({ RREV7_DATA_DIR: dirC, RREV7_PORT: portC, RREV7_RESTORE_DELAY_MS: '120', RREV7_CHECK_DEVICE_ID: pairedInfo.deviceId }, portC);

    let probing = true;
    let connectOkBeforeRestore = 0;
    let connectOkAfterRestore = 0;
    const probeTask = (async () => {
      while (probing) {
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          let sock;
          try { sock = net.connect({ host: '127.0.0.1', port: portC }); } catch { fin(); return; }
          sock.on('connect', () => {
            const restoredAlready = fs.existsSync(markerFile); // 回调内第一件事同步检查标记文件
            try { sock.destroy(); } catch { /* ignore */ }
            if (restoredAlready) connectOkAfterRestore += 1; else connectOkBeforeRestore += 1;
            fin();
          });
          sock.on('error', () => { try { sock.destroy(); } catch { /* ignore */ } fin(); });
          sock.setTimeout(500, () => { try { sock.destroy(); } catch { /* ignore */ } fin(); });
        });
        if (!probing) break;
        await sleep(2);
      }
    })();

    const rP2c = await P2c.ready();
    probing = false;
    await probeTask;
    // 事后显式 TCP 连接验证端口确实开放，且旧 token 立即 401（排除“进程根本没起来”的假通过）
    const explicitConnectOk = await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: portC }, () => { try { s.end(); } catch { /* ignore */ } resolve(true); });
      s.on('error', () => resolve(false));
      s.setTimeout(1000, () => { try { s.destroy(); } catch { /* ignore */ } resolve(false); });
    });
    const p2c401 = await assertOldTokenRejected(portC, pairedInfo.token);
    check('R-REV-7 步骤5 证据②：120ms 慢恢复窗口内外部 TCP 探测 connectOkBeforeRestore=0；恢复后端口确实开放且旧 token 立即 401（无假通过）',
      connectOkBeforeRestore === 0 && (connectOkAfterRestore > 0 || explicitConnectOk) && rP2c.hasDeviceInRegistry === false && explicitConnectOk && p2c401,
      `before=${connectOkBeforeRestore}, after=${connectOkAfterRestore}`);
    await P2c.stopClean();

    // 证据③ + WAL 部分写入：拒绝启动（坏行与部分写入残行均非零退出、不开放端口）
    async function expectWalRefusal(tag, walContent) {
      const d = newDir(tag);
      fs.writeFileSync(path.join(d, 'revocations.jsonl'), walContent);
      const p = await reserveFreePort();
      const c = spawnRrev7Child({ RREV7_DATA_DIR: d }, p);
      let becameReady = false;
      c.ready().then(() => { becameReady = true; }, () => {});
      let tcpOkCount = 0;
      const probeUntilExit = (async () => {
        while (!c.exited) {
          await new Promise((resolve) => {
            let done = false;
            const fin = () => { if (!done) { done = true; resolve(); } };
            let s;
            try { s = net.connect({ host: '127.0.0.1', port: p }, () => { tcpOkCount += 1; try { s.destroy(); } catch { /* ignore */ } fin(); }); } catch { fin(); return; }
            s.on('error', () => { try { s.destroy(); } catch { /* ignore */ } fin(); });
            s.setTimeout(200, () => { try { s.destroy(); } catch { /* ignore */ } fin(); });
          });
          if (!c.exited) await sleep(5);
        }
      })();
      const exitInfo = await Promise.race([
        c.getExitInfo(),
        sleep(8000).then(() => null),
      ]);
      await probeUntilExit.catch(() => {});
      if (!exitInfo) { try { c.child.kill('SIGKILL'); } catch { /* ignore */ } await c.getExitInfo(); }
      return exitInfo && exitInfo.code !== 0 && becameReady === false && tcpOkCount === 0;
    }

    const badLineOk = await expectWalRefusal('rrev7-wal-badline', '{broken-line\n');
    const validPrefix = JSON.stringify({ v: 1, id: 'd_partial01', tokenHash: shaHex('pfd_partial_test_token'), revokedAt: Date.now() }) + '\n';
    const tornLineOk = await expectWalRefusal('rrev7-wal-partial', validPrefix + '{"v":1,"id":"d_torn","tok');
    check('R-REV-7 证据③与 WAL 部分写入保护：非空损坏行或半行残写均触发非零退出拒绝启动、stdout 无 PF_READY、监听端口全程 0 次可连',
      badLineOk && tornLineOk);

    // WAL 重复记录幂等恢复（同一 id+tokenHash 写两行仍正常启动、去重后拦截 1 个设备）
    const dirDup = newDir('rrev7-wal-dup');
    const dupId = 'd_dup000001';
    const dupToken = 'pfd_' + 'b'.repeat(48);
    trackSecret(dupToken);
    const dupHash = shaHex(dupToken);
    const dupRec = JSON.stringify({ v: 1, id: dupId, tokenHash: dupHash, revokedAt: Date.now() });
    fs.writeFileSync(path.join(dirDup, 'revocations.jsonl'), dupRec + '\n' + dupRec + '\n');
    fs.writeFileSync(path.join(dirDup, 'config.json'), JSON.stringify({ version: 2, devices: [{ id: dupId, name: '重复记录测试机', tokenHash: dupHash, createdAt: Date.now() }], settings: { publicUrl: '' } }));
    const portDup = await reserveFreePort();
    const PDup = spawnRrev7Child({ RREV7_DATA_DIR: dirDup, RREV7_CHECK_DEVICE_ID: dupId }, portDup);
    const rDup = await PDup.ready();
    const dup401 = await assertOldTokenRejected(portDup, dupToken);
    await PDup.stopClean();
    check('WAL 重复记录测试：日志含完全相同的两条撤销记录时正常启动（不判损坏）、Set 去重后内存拦截唯一、重启旧 token 仍 401',
      rDup.hasDeviceInRegistry === false && rDup.diag.blockedCount === 1 && dup401);

    // 补充 B：.bak 回滚不复活（写回真实含旧 tokenHash 的 .bak 备份字节，把主 config.json 写坏触发回退）
    fs.writeFileSync(path.join(dirA, 'config.json.bak'), origBakBuf);
    fs.writeFileSync(path.join(dirA, 'config.json'), '{broken-main-json');
    const bakCheckText = fs.readFileSync(path.join(dirA, 'config.json.bak'), 'utf8');
    const P4 = spawnRrev7Child({ RREV7_DATA_DIR: dirA, RREV7_FORCE_SAVE_FAIL: '0', RREV7_CHECK_DEVICE_ID: pairedInfo.deviceId }, portA);
    const rP4 = await P4.ready();
    const p4Rejects = await assertOldTokenRejected(portA, pairedInfo.token);
    await P4.stopClean();
    check('R-REV-7 补充B（.bak 回滚）：主 config.json 损坏回退读取含旧 tokenHash 的 .bak 后，WAL 恢复仍使新进程注册表无此设备且旧 token 401',
      bakCheckText.includes(pairedInfo.tokenHash) && rP4.hasDeviceInRegistry === false && p4Rejects);

    // 补充 C：WAL 写失败 → REVOCATION_PERSIST_FAILED + 降级 + 恢复重试（手动 + 定时器自动）
    const dirD = newDir('rrev7-D');
    const portD = await reserveFreePort();
    const P5 = spawnRrev7Child({ RREV7_DATA_DIR: dirD, RREV7_FORCE_WAL_FAIL: '1', RREV7_FORCE_SAVE_FAIL: '0', RREV7_RETRY_INTERVAL_MS: '600000' }, portD);
    let d1Token = '', d2WsRef = null;
    try {
      await P5.ready();
      const baseD = `http://127.0.0.1:${portD}`;
      const apiTokenD = JSON.parse(fs.readFileSync(path.join(dirD, 'config.json'), 'utf8')).apiToken;
      const pc1 = (await P5.send({ cmd: 'get_pair_code' })).pairCode;
      const dev1 = await pairLegacy6(baseD, pc1, 'P5被撤机');
      d1Token = dev1.token;
      const th1 = shaHex(dev1.token), th2Placeholder = null;
      void th2Placeholder;
      const pc2 = (await P5.send({ cmd: 'get_pair_code' })).pairCode;
      const dev2 = await pairLegacy6(baseD, pc2, 'P5正常机');
      const th2 = shaHex(dev2.token);
      d2WsRef = makeDirectPhone(portD, dev2.token);
      await d2WsRef.opened;
      await waitFor(async () => {
        const r = await P5.send({ cmd: 'get_pair_code' });
        return r.onlineDeviceIds.includes(dev2.deviceId);
      }, 3000, 40, 'd2 online in P5');

      const revC = await P5.send({ cmd: 'revoke', deviceId: dev1.deviceId });
      const cfgDTxt = fs.readFileSync(path.join(dirD, 'config.json'), 'utf8');
      const walDPath = path.join(dirD, 'revocations.jsonl');
      const walDTxt = fs.existsSync(walDPath) ? fs.readFileSync(walDPath, 'utf8') : '';
      check('R-REV-7 补充C-1：WAL 写失败返回 REVOCATION_PERSIST_FAILED 固定 8 键（ok:false/journalPersisted:false/configCleaned:false）且 securityDegraded=true',
        isExactKeys(revC.res, REV_EIGHT_KEYS)
        && revC.res.ok === false && revC.res.errorCode === 'REVOCATION_PERSIST_FAILED'
        && revC.res.journalPersisted === false && revC.res.configCleaned === false && revC.res.runtimeBlocked === true
        && revC.res.revocationStatus === 'REVOCATION_PERSIST_FAILED'
        && revC.diag.securityDegraded === true && revC.publicStateSecurityDegraded === true
        && !walDTxt.includes(th1) && cfgDTxt.includes(th1) && cfgDTxt.includes(th2));

      const stillBlocked = await assertOldTokenRejected(portD, d1Token);
      const pairHttp503 = await httpJson('POST', baseD + '/api/pair', { code: pc2, name: '降级期新配对' });
      const bBegin503 = await httpJson('POST', baseD + '/api/pair/broker/begin', { pairingId: 'pp_x', secret: 's' });
      const bCreate503 = await httpJson('POST', baseD + '/api/pair/broker/create', {}, { 'x-api-token': apiTokenD });
      check('R-REV-7 补充C-2：WAL 失败降级中当前进程旧 token 仍全 401、新配对 /api/pair 503 {ok:false,detail}、P1 与 B1 均 503 DEGRADED_MODE 3 键',
        stillBlocked
        && pairHttp503.status === 503 && pairHttp503.body && pairHttp503.body.ok === false && isExactKeys(pairHttp503.body, ['ok', 'detail'])
        && bBegin503.status === 503 && isFail3(bBegin503, 'DEGRADED_MODE')
        && bCreate503.status === 503 && isFail3(bCreate503, 'DEGRADED_MODE'));

      const execGood = await P5.send({ cmd: 'exec', deviceId: dev2.deviceId });
      const execRevoked = await P5.send({ cmd: 'exec', deviceId: dev1.deviceId });
      check('R-REV-7 补充C-3：降级只锁新配对——未撤销在线设备经真实 WS 指令往返仍 EXECUTED 成功，已撤销设备 OFFLINE 且 simulated=false',
        execGood.ok === true && execRevoked.ok === false && execRevoked.errorCode === 'OFFLINE' && execRevoked.simulated === false);

      // 手动立即恢复路径
      await P5.send({ cmd: 'set_flags', forceWalFail: false });
      const retryRes = await P5.send({ cmd: 'retry_revocations' });
      const walAfterRetry = fs.readFileSync(walDPath, 'utf8').split('\n').filter(Boolean);
      const linesForTh1 = walAfterRetry.filter((l) => l.includes(th1)).length;
      const cfgAfterRetry = fs.readFileSync(path.join(dirD, 'config.json'), 'utf8');
      check('R-REV-7 补充C-4：撤掉 WAL 故障后手动 retry 立即恢复 securityDegraded=false、WAL 中该记录恰好 1 行（去重无重复）、config.json 已清理',
        retryRes.diag.securityDegraded === false && retryRes.diag.pendingPersistCount === 0 && retryRes.publicStateSecurityDegraded === false
        && linesForTh1 === 1 && !cfgAfterRetry.includes(th1));

      d2WsRef.close();
      d2WsRef = null;
      await P5.stopClean();
      const P6 = spawnRrev7Child({ RREV7_DATA_DIR: dirD, RREV7_FORCE_SAVE_FAIL: '0', RREV7_CHECK_DEVICE_ID: dev1.deviceId }, portD);
      const rP6 = await P6.ready();
      const p6Rejects = await assertOldTokenRejected(portD, d1Token);
      await P6.stopClean();
      check('R-REV-7 补充C-5：恢复持久化成功后退出并启动全新子进程 P6，旧 token 跨进程依然全部 401', rP6.hasDeviceInRegistry === false && p6Rejects);
    } finally {
      if (d2WsRef) d2WsRef.close();
      await P5.stopClean();
    }

    // 定时器自动恢复路径（无人调用 retry_revocations，短周期 500ms 自动恢复）
    const dirE = newDir('rrev7-E');
    const portE = await reserveFreePort();
    const P7 = spawnRrev7Child({ RREV7_DATA_DIR: dirE, RREV7_FORCE_WAL_FAIL: '1', RREV7_RETRY_INTERVAL_MS: '500' }, portE);
    try {
      await P7.ready();
      const gp = await P7.send({ cmd: 'get_pair_code' });
      const devE = await pairLegacy6(`http://127.0.0.1:${portE}`, gp.pairCode, 'P7定时器恢复机');
      const revE = await P7.send({ cmd: 'revoke', deviceId: devE.deviceId });
      await P7.send({ cmd: 'set_flags', forceWalFail: false });
      await waitFor(async () => {
        const r = await P7.send({ cmd: 'get_pair_code' });
        return r.diag.securityDegraded === false && r.diag.pendingPersistCount === 0;
      }, 4000, 100, 'P7 timer auto recovery without manual retry');
      check('R-REV-7 补充C-6（定时器自动恢复）：无人工调用 retry_revocations 情况下，后台重试定时器自动把 securityDegraded 恢复为 false 并清空待持久队列',
        revE.res.revocationStatus === 'REVOCATION_PERSIST_FAILED' && revE.diag.securityDegraded === true);
    } finally {
      await P7.stopClean();
    }

    // BLOCKED-REV-DISK 物理窗口实证（明确不作撤销成功判据：验证文档诚实声明的物理极限行为属实）
    const dirH = newDir('rrev7-H-sigkill');
    const portH = await reserveFreePort();
    const P8 = spawnRrev7Child({ RREV7_DATA_DIR: dirH, RREV7_FORCE_WAL_FAIL: '1', RREV7_RETRY_INTERVAL_MS: '600000' }, portH);
    try {
      await P8.ready();
      const gp = await P8.send({ cmd: 'get_pair_code' });
      const devH = await pairLegacy6(`http://127.0.0.1:${portH}`, gp.pairCode, 'P8掉电窗口机');
      await P8.send({ cmd: 'revoke', deviceId: devH.deviceId }); // WAL 写失败，未重试成功
      P8.child.kill('SIGKILL'); // 模拟物理掉电/强杀，不给后台重试机会
      await P8.getExitInfo();
      const P8b = spawnRrev7Child({ RREV7_DATA_DIR: dirH, RREV7_FORCE_WAL_FAIL: '0', RREV7_CHECK_DEVICE_ID: devH.deviceId }, portH);
      const rP8b = await P8b.ready();
      await P8b.stopClean();
      check('边界实证（非安全判据，对应 BLOCKED-REV-DISK）：连 WAL 都写失败且未重试成功即 SIGKILL 掉电时，旧记录重启后出现——与文档声明的物理极限窗口完全一致',
        rP8b.hasDeviceInRegistry === true);
    } finally {
      await P8.stopClean();
    }
  } finally {
    await P1.stopClean();
  }
}

/* =====================================================================
 * 跨进程在线撤销验证（内部验票 RPC + 独立 OS 子进程调用方）
 * ===================================================================== */
async function runCrossProcessRpcRevocationTest() {
  const secret = 'internal-rpc-test-key-' + crypto.randomBytes(20).toString('hex'); // 48+ 字符测试专用
  const env = await startBrokerEnv({ brokerHttpEnabled: true, internalBrokerSecret: secret, relayPublicUrl: 'ws://127.0.0.1:19077/relay', tag: 'rpc-revoke' });
  const { app, base } = env;
  const leg = await pairLegacy6(base, app.publicState().pairCode, '跨进程RPC验证机');
  const t1 = app.pairingBroker.issueDeviceTicket({ deviceId: leg.deviceId });
  const t2 = app.pairingBroker.issueDeviceTicket({ deviceId: leg.deviceId });
  trackSecret(t1.relayTicket, t2.relayTicket);

  check('内部 RPC 配置校验：endpointUrl 非回环（如 http://203.0.113.1）或 secret <32 字符直接拒绝构造',
    (() => { try { createInternalBrokerRpcVerifyAuth({ endpointUrl: 'http://203.0.113.1:8080/internal/broker/verify-relay-ticket', secret }); return false; } catch { return true; } })()
    && (() => { try { createInternalBrokerRpcVerifyAuth({ endpointUrl: `http://127.0.0.1:${app.internalRpcPort}/internal/broker/verify-relay-ticket`, secret: 'short' }); return false; } catch { return true; } })());

  // 错误 secret 的 verifyAuth 客户端 → RPC 401 → fail-closed AUTH_UNAVAILABLE，且服务端票据未因此被核销
  const badClient = createInternalBrokerRpcVerifyAuth({ endpointUrl: `http://127.0.0.1:${app.internalRpcPort}/internal/broker/verify-relay-ticket`, secret: 'wrong-secret-' + 'q'.repeat(40) });
  const badVerify = await badClient({ credential: t1.relayTicket, role: 'device', deviceId: leg.deviceId, controllerId: app.localControllerId });
  check('内部 RPC 鉴权保护：错误 INTERNAL_BROKER_SECRET 调用返回 401 且客户端 fail-closed 返回 AUTH_UNAVAILABLE（不放行）',
    badVerify.ok === false && badVerify.errorCode === 'AUTH_UNAVAILABLE');

  // 在独立 OS 子进程中通过 HTTP RPC 验票（不在 P1 进程内 new 对象冒充跨进程）
  const childVerifierScript = [
    `import { createInternalBrokerRpcVerifyAuth } from ${JSON.stringify(SC_MODULE_URL)};`,
    `const v = createInternalBrokerRpcVerifyAuth({ endpointUrl: process.env.RPC_URL, secret: process.env.RPC_SECRET });`,
    `const r = await v({ credential: process.env.RPC_TICKET, role: 'device', deviceId: process.env.RPC_DEVICE, controllerId: process.env.RPC_CTRL });`,
    `process.stdout.write(JSON.stringify(r));`,
  ].join('\n');

  function runChildVerify(ticket) {
    return new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', childVerifierScript], {
        env: {
          ...process.env,
          RPC_URL: `http://127.0.0.1:${app.internalRpcPort}/internal/broker/verify-relay-ticket`,
          RPC_SECRET: secret,
          RPC_TICKET: ticket,
          RPC_DEVICE: leg.deviceId,
          RPC_CTRL: app.localControllerId,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      c.stdout.on('data', (d) => { out += String(d); });
      c.stderr.on('data', (d) => { err += String(d); });
      c.once('exit', (code) => {
        if (code !== 0) return reject(new Error('RPC 子进程非零退出 code=' + code + ' ' + err.slice(-300)));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    });
  }

  const beforeRevoke = await runChildVerify(t1.relayTicket); // t1 首次验票 → 消费成功
  // 注意 t2 仍未使用；撤销设备后 t2 应立即在跨进程 RPC 中失效
  const rev = await app.revokeAndRemoveDevice(leg.deviceId);
  const afterRevoke = await runChildVerify(t2.relayTicket); // t2 在撤销前从未使用

  check('跨进程撤销实时生效：独立子进程在撤销前验未用票成功、P1 撤销后另一未用票在全新子进程 RPC 验票立即被拒（非网络故障 AUTH_UNAVAILABLE）',
    beforeRevoke.ok === true && rev.revocationStatus === 'PERSISTED' && afterRevoke.ok === false && afterRevoke.errorCode !== 'AUTH_UNAVAILABLE',
    `before=${beforeRevoke.ok}, after=${afterRevoke.ok}/${afterRevoke.errorCode}`);

  // RPC 通道关闭/不可达时 verifyAuth fail-closed
  const deadVerify = createInternalBrokerRpcVerifyAuth({ endpointUrl: 'http://127.0.0.1:1/internal/broker/verify-relay-ticket', secret, timeoutMs: 500 });
  const deadRes = await deadVerify({ credential: 'rt_anything', role: 'device' });
  check('内部 RPC 通道不可达时 verifyAuth fail-closed 返回 AUTH_UNAVAILABLE（绝不本地放行）', deadRes.ok === false && deadRes.errorCode === 'AUTH_UNAVAILABLE');
}

/* ================= 启动与总超时保护 ================= */
async function runServerEntrypointTest() {
  const cleanBaseEnv = { ...process.env };
  for (const k of ['PAIR_BROKER_HTTP', 'RELAY_ENABLED', 'RELAY_LOCAL_URL', 'RELAY_PUBLIC_URL', 'INTERNAL_BROKER_SECRET', 'DEVICE_HOST', 'DEVICE_PORT', 'PAIR_CODE', 'TRUST_PROXY']) {
    delete cleanBaseEnv[k];
  }
  const launch = (extraEnv) => {
    const dir = newDir('f07-server');
    const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
      cwd: ROOT,
      env: { ...cleanBaseEnv, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const exited = new Promise((res) => child.on('exit', (code, signal) => res({ code, signal })));
    closers.push(async () => { try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* ignore */ } });
    return { child, dir, exited, getOut: () => stdout, getErr: () => stderr };
  };
  const waitBanner = async (p) => {
    await Promise.race([
      (async () => {
        while (true) {
          const s = p.getOut();
          if (s.includes('公网边界') && /\r?\n\s*\r?\n/.test(s.slice(s.indexOf('公网边界')))) return;
          await sleep(30);
        }
      })(),
      p.exited.then((x) => { throw new Error('server.mjs 提前退出 ' + JSON.stringify(x) + ' stderr=' + p.getErr().slice(-300)); }),
      sleep(12000).then(() => { throw new Error('server.mjs banner 超时 stderr=' + p.getErr().slice(-300)); }),
    ]);
  };
  const stopProc = async (p) => {
    p.child.kill('SIGTERM');
    return Promise.race([p.exited, sleep(3000).then(() => { try { p.child.kill('SIGKILL'); } catch { /* ignore */ } return p.exited; })]);
  };

  // F07-a：默认全关真实子进程
  const off = launch({ INTERNAL_BROKER_SECRET: 'off-secret-should-not-print-0123456789abcdef' });
  await waitBanner(off);
  const offOut = off.getOut(), offErr = off.getErr();
  const readyLine = offOut.split(/\r?\n/).find((l) => l.startsWith('PF_READY ')) || '';
  const readyObj = JSON.parse(readyLine.slice('PF_READY '.length) || 'null');
  const baseOff = 'http://127.0.0.1:' + readyObj.port;
  const offP1 = await httpJson('POST', baseOff + '/api/pair/broker/begin', {});
  const offToken = JSON.parse(fs.readFileSync(path.join(off.dir, 'config.json'), 'utf8')).apiToken;
  const offB1 = await httpJson('POST', baseOff + '/api/pair/broker/create', {}, { 'x-api-token': offToken });
  const offP1Auth = await httpJson('POST', baseOff + '/api/pair/broker/begin', {}, { 'x-api-token': offToken });
  const hasBaseBanner = [
    '  PhoneFloat 2.0 工作台', '  控制台地址 : http://127.0.0.1:' + readyObj.port,
    '  当前后端   : 演示模式（等手机联网接入）', '  配对码     : ',
    '  数据文件   : ', '  公网边界   : 严禁反代 / 或 /ws；公网只放行 POST /api/pair 与 /device',
  ].every((frag) => offOut.includes(frag));
  check('F07 子进程默认全关：PF_READY 原 2 键、基线 banner 行全保留、无新提示行、新端点无 token 401/有 token 404、INTERNAL_BROKER_SECRET 零打印',
    isExactKeys(readyObj, ['port', 'devicePort']) && readyObj.devicePort === null && hasBaseBanner
    && !offOut.includes('Broker HTTP:') && !offOut.includes('Relay 出站 :')
    && !offOut.includes('off-secret-should-not-print') && !offErr.includes('off-secret-should-not-print')
    && offP1.status === 401 && offP1Auth.status === 404 && offB1.status === 404,
    `ready=${JSON.stringify(readyObj)} banner=${hasBaseBanner} st=${offP1.status}/${offP1Auth.status}/${offB1.status}`);
  const offExit = await stopProc(off);

  // F07-b：显式开启 PAIR_BROKER_HTTP=1 与 RELAY_ENABLED=true 的真实子进程
  const ipcSecret = 'ipc-secret-' + crypto.randomBytes(24).toString('hex');
  trackSecret(ipcSecret);
  const on = launch({
    PAIR_BROKER_HTTP: '1',
    RELAY_ENABLED: 'true',
    RELAY_PUBLIC_URL: 'ws://127.0.0.1:19991/relay',
    RELAY_LOCAL_URL: 'ws://127.0.0.1:19992/relay',
    INTERNAL_BROKER_SECRET: ipcSecret,
  });
  await waitBanner(on);
  const onOut = on.getOut(), onErr = on.getErr();
  const onReady = JSON.parse((onOut.split(/\r?\n/).find((l) => l.startsWith('PF_READY ')) || '').slice('PF_READY '.length));
  const apiTokenOn = JSON.parse(fs.readFileSync(path.join(on.dir, 'config.json'), 'utf8')).apiToken;
  const b1On = await httpJson('POST', `http://127.0.0.1:${onReady.port}/api/pair/broker/create`, { deviceNameHint: '入口测试机' }, { 'x-api-token': apiTokenOn });
  trackSecret(b1On.body && b1On.body.secret);
  const cfgTextOn = fs.readFileSync(path.join(on.dir, 'config.json'), 'utf8');
  check('F07 子进程开启态：追加两行提示、R1 手机地址独立、B1 经真实 server.mjs 返回 5 键、controllerId 36 字符、内部密钥零 stdout/stderr/config 泄露',
    onOut.includes('Broker HTTP: 已开启') && onOut.includes('Relay 出站 : 已开启')
    && b1On.status === 200 && isExactKeys(b1On.body, ['ok', 'pairingId', 'secret', 'expiresAt', 'controllerId']) && b1On.body.controllerId.length === 36
    && !onOut.includes(ipcSecret) && !onErr.includes(ipcSecret) && !cfgTextOn.includes(ipcSecret));
  const onExit = await stopProc(on);
  void offExit; void onExit;
}

const TOTAL_TIMER = setTimeout(() => {
  console.error('broker-http-test 总超时（150s），强制清理退出');
  try { process.exit(1); } catch { /* ignore */ }
}, 150_000);
TOTAL_TIMER.unref?.();

main().catch(async (e) => {
  console.error('broker-http-test 异常：', e && e.stack ? e.stack : e);
  for (const fn of closers.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } }
  process.exit(1);
});
