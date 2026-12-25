#!/usr/bin/env node
/**
 * relay-test.mjs — U4b VPS Relay 隔离服务端 + 本地零依赖 relay-client 自动化测试（AP-5a）
 *
 * 全部连接限定在 127.0.0.1 + 操作系统随机端口（port:0），不占用任何固定端口；
 * 使用测试临时 DATA_DIR 与测试专用票据（绝不读取正式 Token/私钥/生产 config）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createRelayServer } from '../relay/relay-server.mjs';
import { createRelayClient } from '../src/relay-client.mjs';
import { createSharedController } from '../src/shared-controller.mjs';
import { createPairingBroker } from '../src/pairing-broker.mjs';
import { createRawWsClient, sleep } from './test-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const closers = [];
async function waitFor(fn, timeout = 3000, step = 25) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleep(step);
  }
  return Boolean(fn());
}
async function cleanupAll() {
  for (const fn of closers.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } }
}

function makePeer(url, authObj = null) {
  const ws = new WebSocket(url);
  const queue = [];
  const allReceived = [];
  const waiters = [];
  const closeWaiters = [];
  let closeInfo = null;
  let openResolve, openReject;
  const opened = new Promise((res, rej) => { openResolve = res; openReject = rej; });
  opened.catch(() => {});

  ws.addEventListener('open', () => {
    openResolve();
    if (authObj) ws.send(JSON.stringify(authObj));
  });
  ws.addEventListener('error', () => { openReject(new Error('ws error before open')); });
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    allReceived.push(m);
    const idx = waiters.findIndex((w) => w.pred(m));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(m);
    } else {
      queue.push(m);
    }
  });
  ws.addEventListener('close', (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const fn of closeWaiters.splice(0)) fn(closeInfo);
  });

  return {
    ws,
    opened,
    allReceived,
    send: (obj) => { try { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); return true; } catch { return false; } },
    sendRawText: (txt) => { try { ws.send(txt); return true; } catch { return false; } },
    wait: (pred, desc = '消息', timeout = 4000) => {
      const i = queue.findIndex(pred);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((res, rej) => {
        const w = { pred, resolve: res };
        w.timer = setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) waiters.splice(k, 1); rej(new Error('等待超时：' + desc)); }, timeout);
        waiters.push(w);
      });
    },
    hasQueued: (pred) => queue.some(pred),
    clearQueue: () => { queue.length = 0; },
    close: () => { try { ws.close(); } catch { /* ignore */ } },
    get closed() { return ws.readyState === 3; },
    get readyState() { return ws.readyState; },
    waitClose: (timeout = 3000) => new Promise((res) => {
      if (closeInfo) return res(closeInfo);
      const t = setTimeout(() => res(null), timeout);
      closeWaiters.push((info) => { clearTimeout(t); res(info); });
    }),
  };
}

async function main() {
  /* ---------- 1. 绑定地址 / 固定端口 fail-closed 与随机端口释放 ---------- */
  const dummyVerify = async () => ({ ok: false, errorCode: 'INVALID_CREDENTIAL' });
  for (const badHost of ['0.0.0.0', '192.168.1.100', '10.0.0.2', '::']) {
    let threw = false;
    try { createRelayServer({ host: badHost, port: 0, verifyAuth: dummyVerify }); } catch { threw = true; }
    check(`非回环绑定地址 ${badHost} 被拒绝（fail-closed）`, threw);
  }
  let fixedPortThrew = false;
  try { createRelayServer({ host: '127.0.0.1', port: 5173, verifyAuth: dummyVerify }); } catch { fixedPortThrew = true; }
  check('固定非 0 端口（5173）被拒绝，强制 port=0 OS 随机分配', fixedPortThrew);

  const r1 = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: dummyVerify });
  const info1 = await r1.start();
  closers.push(() => r1.close());
  check('默认启动成功且仅监听 127.0.0.1 + OS 随机高端口（非 5173）',
    info1.port > 0 && info1.port !== 5173 && r1.host === '127.0.0.1', `port=${info1.port}`);

  const health = await (await fetch(`http://127.0.0.1:${info1.port}/health`)).json();
  const rootHttp = await fetch(`http://127.0.0.1:${info1.port}/`);
  const apiHttp = await fetch(`http://127.0.0.1:${info1.port}/api/status`);
  check('Relay 的 /health 返回最小健康信息，网页根路径 / 与 /api/* 全部 404（不托管管理页）',
    health.ok === true && health.service === 'phonefloat-relay-isolated' && !('apiToken' in health) && !('devices' in health)
    && rootHttp.status === 404 && apiHttp.status === 404);

  for (const badPath of ['/ws', '/device', '/', '/api/ws-ticket']) {
    const raw = await createRawWsClient({ port: info1.port, path: badPath });
    check(`WS 升级路径 ${badPath} 被拒绝（403，仅 /relay 开放）`, raw.statusCode === 403, `status=${raw.statusCode}`);
    raw.close();
  }

  const releasedPort = info1.port;
  await r1.close();
  let oldPortRefused = false;
  try { await fetch(`http://127.0.0.1:${releasedPort}/health`); } catch { oldPortRefused = true; }
  check('关闭 Relay 后原随机端口立即释放（连接被拒绝）', oldPortRefused);

  /* ---------- 2. 基于 Pairing Broker 票据的真实 Relay 认证与路由 ---------- */
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-relay-test-'));
  const { createConfigStore } = await import('../src/config-store.mjs');
  const { createDeviceRegistry } = await import('../src/device-registry.mjs');
  const cs = createConfigStore({ dataDir: tmpData });
  cs.load();
  const dr = createDeviceRegistry({ configStore: cs });
  const broker = createPairingBroker({ configStore: cs, deviceRegistry: dr, tokenDeliveryMode: 'plain-https' });

  async function issueDeviceCred(controllerId = 'ctrl-A') {
    const p = broker.createPairing({ controllerId });
    const n = 'nonce-' + Math.random().toString(36).slice(2) + '12345678';
    broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n, deviceName: 'Relay测试机' });
    return broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n, approved: true });
  }
  function issueCtrlTicket(controllerId = 'ctrl-A') {
    return broker.issueControllerTicket({ controllerId }).relayTicket;
  }

  const relay = createRelayServer({
    host: '127.0.0.1', port: 0,
    verifyAuth: (m) => broker.verifyRelayTicket({ credential: m.credential, role: m.role, deviceId: m.deviceId, controllerId: m.controllerId }),
  });
  const rInfo = await relay.start();
  closers.push(() => relay.close());
  const url = `ws://127.0.0.1:${rInfo.port}/relay`;

  const bad1 = makePeer(url, { type: 'relay_auth', role: 'device', credential: 'rt_bad_bad_bad_bad' });
  const bad1Msg = await bad1.wait((m) => m.type === 'relay_auth_result');
  const bad1Close = await bad1.waitClose();
  check('无效票据返回 INVALID_CREDENTIAL 并以 4401 关闭连接', !bad1Msg.ok && bad1Msg.errorCode === 'INVALID_CREDENTIAL' && bad1Close && bad1Close.code === 4401);

  const shortBroker = createPairingBroker({ configStore: cs, deviceRegistry: dr, ticketTtlMs: 1200, tokenDeliveryMode: 'plain-https' });
  const shortCtrlTk = shortBroker.issueControllerTicket({ controllerId: 'ctrl-exp' }).relayTicket;
  await sleep(1300);
  const relayExp = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: (m) => shortBroker.verifyRelayTicket({ credential: m.credential, role: m.role, deviceId: m.deviceId, controllerId: m.controllerId }) });
  const rExpInfo = await relayExp.start();
  closers.push(() => relayExp.close());
  const expPeer = makePeer(`ws://127.0.0.1:${rExpInfo.port}/relay`, { type: 'relay_auth', role: 'controller', credential: shortCtrlTk });
  const expMsg = await expPeer.wait((m) => m.type === 'relay_auth_result');
  const expClose = await expPeer.waitClose();
  check('过期票据返回 CREDENTIAL_EXPIRED 并关闭（4401）', !expMsg.ok && expMsg.errorCode === 'CREDENTIAL_EXPIRED' && expClose && expClose.code === 4401);

  const dcA1 = await issueDeviceCred('ctrl-A');
  const dcA1CopyTicket = dcA1.relayTicket;
  const roleBad = makePeer(url, { type: 'relay_auth', role: 'controller', credential: dcA1CopyTicket });
  const roleBadMsg = await roleBad.wait((m) => m.type === 'relay_auth_result');
  check('设备票据以 controller 角色使用返回 ROLE_MISMATCH 拒绝', !roleBadMsg.ok && roleBadMsg.errorCode === 'ROLE_MISMATCH');

  const idBad = makePeer(url, { type: 'relay_auth', role: 'device', credential: dcA1CopyTicket, deviceId: 'd_spoof999' });
  const idBadMsg = await idBad.wait((m) => m.type === 'relay_auth_result');
  check('声明冒名 deviceId 与票据绑定设备不符返回 IDENTITY_MISMATCH 拒绝', !idBadMsg.ok && idBadMsg.errorCode === 'IDENTITY_MISMATCH');

  const nonAuth = makePeer(url, { type: 'hello', model: 'bad' });
  const nonAuthMsg = await nonAuth.wait((m) => m.type === 'relay_auth_result').catch(() => null);
  const nonAuthClose = await nonAuth.waitClose();
  check('首帧不是 relay_auth 时拒绝并关闭（AUTH_REQUIRED / close 4401）',
    (!nonAuthMsg || nonAuthMsg.errorCode === 'AUTH_REQUIRED') && nonAuthClose && nonAuthClose.code === 4401);

  const relayShortAuth = createRelayServer({
    host: '127.0.0.1', port: 0, authTimeoutMs: 180,
    verifyAuth: (m) => broker.verifyRelayTicket({ credential: m.credential, role: m.role }),
  });
  const rsInfo = await relayShortAuth.start();
  closers.push(() => relayShortAuth.close());
  const silent = makePeer(`ws://127.0.0.1:${rsInfo.port}/relay`, null);
  await silent.opened;
  const silentClose = await silent.waitClose(2000);
  check('连接后 180ms 不发认证帧，触发 AUTH_TIMEOUT 关闭（4401）', silentClose && silentClose.code === 4401);

  const relayRate = createRelayServer({
    host: '127.0.0.1', port: 0, maxAuthFailsPerMinute: 3,
    verifyAuth: (m) => broker.verifyRelayTicket({ credential: m.credential, role: m.role }),
  });
  const rRateInfo = await relayRate.start();
  closers.push(() => relayRate.close());
  for (let i = 0; i < 3; i++) {
    const p = makePeer(`ws://127.0.0.1:${rRateInfo.port}/relay`, { type: 'relay_auth', role: 'device', credential: 'bad-' + i });
    await p.wait((m) => m.type === 'relay_auth_result').catch(() => {});
    await p.waitClose();
  }
  const blockedBy429 = await createRawWsClient({ port: rRateInfo.port, path: '/relay' });
  check('同一来源 IP 连续 3 次认证失败后，后续 WS 升级被限速拒绝（HTTP 429）', blockedBy429.statusCode === 429, `status=${blockedBy429.statusCode}`);
  blockedBy429.close();

  /* ---------- 3. 正常通信闭环 / 路由隔离 / 顶号 / 离线不缓存补发 ---------- */
  const dev1 = makePeer(url, { type: 'relay_auth', role: 'device', credential: dcA1CopyTicket });
  const dev1Auth = await dev1.wait((m) => m.type === 'relay_auth_result');
  check('dcA1 的合法设备票据在错角色/错身份负例后仍能正常使用（认证成功）', dev1Auth.ok === true && dev1Auth.role === 'device' && dev1Auth.deviceId === dcA1.deviceId);

  const dev2Cred = await issueDeviceCred('ctrl-A');
  const dev2 = makePeer(url, { type: 'relay_auth', role: 'device', credential: dev2Cred.relayTicket });
  await dev2.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const dev2Id = dev2Cred.deviceId;

  const ctrlRaw = makePeer(url, { type: 'relay_auth', role: 'controller', credential: issueCtrlTicket('ctrl-A') });
  await ctrlRaw.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const snap = await ctrlRaw.wait((m) => m.type === 'relay_peer_snapshot', 'peer snapshot');
  check('控制器认证成功收到在线设备快照，包含绑定到 ctrl-A 的两台设备',
    snap.devices.length === 2 && snap.devices.some((d) => d.deviceId === dcA1.deviceId) && snap.devices.some((d) => d.deviceId === dev2Id));

  ctrlRaw.send({ type: 'relay_to_device', deviceId: dcA1.deviceId, payload: { type: 'cmd', id: 101, action: 'swipe', dir: 'up' } });
  const dev1Got = await dev1.wait((m) => m.type === 'cmd' && m.id === 101, 'dev1 cmd');
  await sleep(120);
  check('Controller → Relay → 模拟设备1 完整闭环：设备1收到裸 V1 协议 cmd 帧，设备2未收到（多设备路由隔离）',
    dev1Got.dir === 'up' && !dev1.hasQueued((m) => m.type === 'cmd' && m.id === 101) && !dev2.allReceived.some((m) => m.id === 101));

  dev1.send({ type: 'ack', id: 101, ok: true, detail: 'dev1-ack' });
  const ctrlGotAck = await ctrlRaw.wait((m) => m.type === 'relay_from_device' && m.payload && m.payload.id === 101, 'controller from_device ack');
  check('模拟设备1 → Relay → Controller ACK 闭环：Relay 填充服务端校验的 deviceId 与 relaySessionId，ACK 不可伪造来源设备',
    ctrlGotAck.deviceId === dcA1.deviceId && ctrlGotAck.relaySessionId === dev1Auth.relaySessionId && ctrlGotAck.payload.ok === true);

  dev1.send({ type: 'relay_to_device', deviceId: dev2Id, payload: { type: 'cmd', id: 999, action: 'tap' } });
  await sleep(150);
  check('模拟设备试图发送控制器专属 relay_to_device 控制帧被拒绝（设备2收不到伪造指令）',
    !dev2.allReceived.some((m) => m.id === 999));

  const ctrlB = makePeer(url, { type: 'relay_auth', role: 'controller', credential: issueCtrlTicket('ctrl-B') });
  await ctrlB.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const snapB = await ctrlB.wait((m) => m.type === 'relay_peer_snapshot');
  const dev1BeforeCross = dev1.allReceived.length;
  ctrlB.send({ type: 'relay_to_device', deviceId: dcA1.deviceId, payload: { type: 'cmd', id: 777, action: 'home' } });
  const crossErr = await ctrlB.wait((m) => m.type === 'relay_route_error', 'cross route error');
  await sleep(120);
  check('多控制器会话隔离：ctrl-B 快照为空、向 ctrl-A 的设备发指令被 NOT_BOUND 拒绝且设备零接收',
    snapB.devices.length === 0 && crossErr.errorCode === 'NOT_BOUND' && crossErr.deviceId === dcA1.deviceId && dev1.allReceived.length === dev1BeforeCross);

  const reusePeer = makePeer(url, { type: 'relay_auth', role: 'device', credential: dcA1CopyTicket });
  const reuseMsg = await reusePeer.wait((m) => m.type === 'relay_auth_result');
  check('已经使用过的 relayTicket 再次连接返回 CREDENTIAL_REUSED', !reuseMsg.ok && reuseMsg.errorCode === 'CREDENTIAL_REUSED');

  const ctrlRaw2 = makePeer(url, { type: 'relay_auth', role: 'controller', credential: issueCtrlTicket('ctrl-A') });
  await ctrlRaw2.wait((m) => m.type === 'relay_auth_result' && m.ok);
  await ctrlRaw2.wait((m) => m.type === 'relay_peer_snapshot');
  const ctrlOldClose = await ctrlRaw.waitClose();
  check('同 controllerId 新会话上线顶号：旧控制器 socket 被关闭（4409），新会话保留在线路由',
    ctrlOldClose && ctrlOldClose.code === 4409 && ctrlRaw.closed);

  ctrlRaw2.clearQueue();
  dev1.close();
  await ctrlRaw2.wait((m) => m.type === 'relay_peer' && m.event === 'down' && m.deviceId === dcA1.deviceId, 'device down notify');
  ctrlRaw2.send({ type: 'relay_to_device', deviceId: dcA1.deviceId, payload: { type: 'cmd', id: 202, action: 'swipe' } });
  const offRouteErr = await ctrlRaw2.wait((m) => m.type === 'relay_route_error' && m.errorCode === 'PEER_OFFLINE');
  check('设备离线后控制器收到 PEER_OFFLINE 路由错误（Relay 明确不缓存补发指令）', offRouteErr.deviceId === dcA1.deviceId);

  // 专用干净实例：同 deviceId 重连 + 控制器离线期间 ACK 不补发 + 64KB maxPayload
  const allStaticCreds = new Map([
    ['st-dev-1', { role: 'device', deviceId: 'd_static_1', controllerId: 'ctrl-static' }],
    ['st-dev-2', { role: 'device', deviceId: 'd_static_1', controllerId: 'ctrl-static' }],
    ['st-dev-big', { role: 'device', deviceId: 'd_static_2', controllerId: 'ctrl-static' }],
    ['st-dev-3', { role: 'device', deviceId: 'd_static_1', controllerId: 'ctrl-static' }],
    ['st-ctrl-1', { role: 'controller', controllerId: 'ctrl-static' }],
    ['st-ctrl-2', { role: 'controller', controllerId: 'ctrl-static' }],
    ['st-ctrl-3', { role: 'controller', controllerId: 'ctrl-static' }],
    ['st-ctrl-4', { role: 'controller', controllerId: 'ctrl-static' }],
  ]);
  const relayClean = createRelayServer({
    host: '127.0.0.1', port: 0,
    verifyAuth: (m) => {
      const t = allStaticCreds.get(String(m.credential || ''));
      if (!t || m.role !== t.role) return { ok: false, errorCode: 'INVALID_CREDENTIAL' };
      return { ok: true, ...t };
    },
  });
  const rcInfo = await relayClean.start();
  closers.push(() => relayClean.close());
  const cUrl = `ws://127.0.0.1:${rcInfo.port}/relay`;

  const dSess1 = makePeer(cUrl, { type: 'relay_auth', role: 'device', credential: 'st-dev-1', deviceId: 'd_static_1' });
  const dSess1Auth = await dSess1.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const cSess1 = makePeer(cUrl, { type: 'relay_auth', role: 'controller', credential: 'st-ctrl-1' });
  await cSess1.wait((m) => m.type === 'relay_auth_result' && m.ok);

  dSess1.close();
  await dSess1.waitClose();
  const dSess2 = makePeer(cUrl, { type: 'relay_auth', role: 'device', credential: 'st-dev-2', deviceId: 'd_static_1' });
  const dSess2Auth = await dSess2.wait((m) => m.type === 'relay_auth_result' && m.ok);
  check('同 deviceId 重连获得全新的 relaySessionId（会话隔离可识别）', dSess2Auth.relaySessionId !== dSess1Auth.relaySessionId);

  cSess1.send({ type: 'relay_to_device', deviceId: 'd_static_1', payload: { type: 'cmd', id: 555, action: 'tap' } });
  const gotByNewSess = await dSess2.wait((m) => m.id === 555, 'new session receives new cmd');
  check('重连后的同 deviceId 新会话正常收到新指令，且断线期间未缓存旧指令（仅收到当前这条）',
    gotByNewSess.action === 'tap' && dSess2.allReceived.filter((m) => m.type === 'cmd').length === 1);

  cSess1.close();
  await cSess1.waitClose();
  await sleep(80);
  dSess2.send({ type: 'ack', id: 555, ok: true, detail: 'late-ack-while-ctrl-offline' });
  await sleep(80);
  const cSess2 = makePeer(cUrl, { type: 'relay_auth', role: 'controller', credential: 'st-ctrl-2' });
  await cSess2.wait((m) => m.type === 'relay_auth_result' && m.ok);
  await cSess2.wait((m) => m.type === 'relay_peer_snapshot');
  await sleep(250);
  check('控制器离线期间设备发来的 ACK 被丢弃而不排队补发（重连后收不到过期 ACK，防污染新指令）',
    !cSess2.allReceived.some((m) => m.type === 'relay_from_device' && m.payload && m.payload.detail === 'late-ack-while-ctrl-offline'));

  // 会话级 hello 元数据同步（修复真机只在 onOpen 发一次 hello、控制器后上线导致能力位永久丢失的真实缺陷）
  check('设备尚未发过 hello 时，控制器快照后不会收到伪造的缓存 hello',
    !cSess2.allReceived.some((m) => m.type === 'relay_from_device' && m.payload && m.payload.type === 'hello'));
  cSess2.close();
  await cSess2.waitClose();
  await sleep(80);
  dSess2.send({ type: 'hello', protocolVersion: 2, model: 'SessTwoPhone', capabilities: ['dedupe', 'mediaSession'], marker: 'hello-sess2' });
  dSess2.send({ type: 'ack', id: 555, ok: true, detail: 'late-ack-sess2-offline' });
  await sleep(80);
  const cSess3 = makePeer(cUrl, { type: 'relay_auth', role: 'controller', credential: 'st-ctrl-3' });
  await cSess3.wait((m) => m.type === 'relay_auth_result' && m.ok);
  await cSess3.wait((m) => m.type === 'relay_peer_snapshot');
  const replayedHello2 = await cSess3.wait((m) => m.type === 'relay_from_device' && m.payload && m.payload.type === 'hello');
  await sleep(150);
  check('设备先于控制器上线（离线期间已发 hello）：控制器接入快照后立即收到当前会话 hello 同步，且过期 ACK 绝不补发',
    replayedHello2.deviceId === 'd_static_1' && replayedHello2.relaySessionId === dSess2Auth.relaySessionId
    && replayedHello2.payload.marker === 'hello-sess2' && replayedHello2.payload.capabilities.includes('mediaSession')
    && cSess3.allReceived.filter((m) => m.type === 'relay_from_device' && m.payload && m.payload.type === 'hello').length === 1
    && !cSess3.allReceived.some((m) => m.type === 'relay_from_device' && m.payload && m.payload.detail === 'late-ack-sess2-offline'));

  // 设备换成新 relaySessionId 后，旧会话 hello 绝不跨会话泄露给控制器
  const dSess3 = makePeer(cUrl, { type: 'relay_auth', role: 'device', credential: 'st-dev-3', deviceId: 'd_static_1' });
  const dSess3Auth = await dSess3.wait((m) => m.type === 'relay_auth_result' && m.ok);
  dSess3.send({ type: 'hello', protocolVersion: 2, model: 'SessThreePhone', capabilities: ['dedupe'], marker: 'hello-sess3' });
  await sleep(120);
  cSess3.close();
  await cSess3.waitClose();
  await sleep(80);
  const cSess4 = makePeer(cUrl, { type: 'relay_auth', role: 'controller', credential: 'st-ctrl-4' });
  await cSess4.wait((m) => m.type === 'relay_auth_result' && m.ok);
  await cSess4.wait((m) => m.type === 'relay_peer_snapshot');
  const replayedHello3 = await cSess4.wait((m) => m.type === 'relay_from_device' && m.payload && m.payload.type === 'hello');
  await sleep(150);
  check('设备更换 relaySessionId 后：新接入控制器只同步新会话 hello（带新会话 ID），旧会话能力缓存零残留',
    replayedHello3.relaySessionId === dSess3Auth.relaySessionId && replayedHello3.relaySessionId !== dSess2Auth.relaySessionId
    && replayedHello3.payload.marker === 'hello-sess3' && !replayedHello3.payload.capabilities.includes('mediaSession')
    && cSess4.allReceived.filter((m) => m.type === 'relay_from_device' && m.payload && m.payload.type === 'hello').length === 1
    && !cSess4.allReceived.some((m) => m.type === 'relay_from_device' && m.payload && m.payload.marker === 'hello-sess2'));

  const dBig = makePeer(cUrl, { type: 'relay_auth', role: 'device', credential: 'st-dev-big', deviceId: 'd_static_2' });
  await dBig.wait((m) => m.type === 'relay_auth_result' && m.ok);
  dBig.sendRawText('x'.repeat(70 * 1024));
  const bigClose = await dBig.waitClose();
  const healthAfterBig = await fetch(`http://127.0.0.1:${rcInfo.port}/health`);
  check('客户端发送 70KB 超 maxPayload 大帧立即被 close 1009 关闭且 Relay 服务存活', bigClose && bigClose.code === 1009 && healthAfterBig.status === 200);

  /* ---------- 4. relay-client + 真实 shared-controller / commandManager 全链路 ---------- */
  const app = createSharedController({ dataDir: path.join(tmpData, 'app'), pairCodeEnv: '778899', port: 0, host: '127.0.0.1', wantAdb: false });
  await app.start();
  closers.push(() => app.stop());

  const appBroker = createPairingBroker({ configStore: app.configStore, deviceRegistry: app.deviceRegistry, tokenDeliveryMode: 'plain-https' });
  const appRelay = createRelayServer({
    host: '127.0.0.1', port: 0,
    verifyAuth: (m) => appBroker.verifyRelayTicket({ credential: m.credential, role: m.role, deviceId: m.deviceId, controllerId: m.controllerId }),
  });
  await appRelay.start();
  closers.push(() => appRelay.close());
  const appRelayUrl = `ws://127.0.0.1:${appRelay.port}/relay`;
  const appCtrlId = 'ctrl-app-main';

  const relayClient = createRelayClient({
    getUrl: () => appRelayUrl,
    getCredential: async () => appBroker.issueControllerTicket({ controllerId: appCtrlId }).relayTicket,
    controllerId: appCtrlId,
    bridge: app.relayBridge,
    reconnectBaseMs: 100,
    reconnectMaxMs: 350,
  });
  closers.push(() => relayClient.stop());
  const startedRc = await relayClient.start();
  check('本地零依赖 relay-client 主动出站连 Relay 认证成功（getCredential 每次签新一次性票据）',
    startedRc.ok && relayClient.connected);

  const bp = appBroker.createPairing({ controllerId: appCtrlId, deviceNameHint: '隧道手机一号' });
  const bn = 'nonce-tunnel-1234567890';
  appBroker.beginPairingOnDevice({ pairingId: bp.pairingId, secret: bp.secret, deviceNonce: bn });
  const paired = await appBroker.confirmPairingOnDevice({ pairingId: bp.pairingId, secret: bp.secret, deviceNonce: bn, approved: true });
  check('Broker 配对把设备写入 shared-controller 的 deviceRegistry 且 config.json 有对应 tokenHash',
    paired.ok && Boolean(app.deviceRegistry.findByToken(paired.token)));

  const phone1 = makePeer(appRelayUrl, { type: 'relay_auth', role: 'device', credential: paired.relayTicket, deviceId: paired.deviceId });
  const phone1Cmds = [];
  phone1.ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'cmd') {
      phone1Cmds.push(m);
      setTimeout(() => {
        phone1.send({
          type: 'ack', id: m.id, ok: true, detail: 'tunnel-exec-ok',
          ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}),
        });
      }, 15);
    } else if (m.type === 'ping') phone1.send({ type: 'pong' });
  });
  closers.push(() => phone1.close());
  await phone1.wait((m) => m.type === 'relay_auth_result' && m.ok);
  phone1.send({ type: 'hello', model: 'Tunnel-Pixel', android: '15', volume: 9, maxVolume: 15, protocolVersion: 2, clientVersion: '0.3.0-relay-test', capabilities: ['dedupe', 'executionStatus'] });
  await sleep(300);

  check('relay-client 桥接到 shared-controller 后：虚拟设备上线、协议 hello 正常解析并识别为 V2 设备',
    relayClient.virtualDeviceCount === 1
    && app.connectionManager.deviceClients.get(paired.deviceId)?.connectedVia === 'relay-tunnel'
    && app.connectionManager.deviceClients.get(paired.deviceId)?.protocolVersion === 2);

  const execRes = await app.executeAction('swipe', { dir: 'up' }, 'relay-e2e');
  const v2FrameReceived = phone1Cmds[0];
  check('Controller(CommandManager) → Relay → 模拟手机 下发 V2 组合 cmd 并收到真实 EXECUTED ACK',
    execRes.ok && execRes.executionStatus === 'EXECUTED' && execRes.detail === 'tunnel-exec-ok' && execRes.routeKind === 'device'
    && v2FrameReceived && v2FrameReceived.protocolVersion === 2 && v2FrameReceived.deviceId === paired.deviceId
    && v2FrameReceived.sessionId && v2FrameReceived.parameters && v2FrameReceived.parameters.dir === 'up');

  // 第二台经 Relay 手机不抢占锁定设备1
  app.connectionManager.selectDevice(paired.deviceId);
  const bp2 = appBroker.createPairing({ controllerId: appCtrlId, deviceNameHint: '隧道手机二号-丢ACK' });
  const bn2 = 'nonce-tunnel-9876543210';
  appBroker.beginPairingOnDevice({ pairingId: bp2.pairingId, secret: bp2.secret, deviceNonce: bn2 });
  const paired2 = await appBroker.confirmPairingOnDevice({ pairingId: bp2.pairingId, secret: bp2.secret, deviceNonce: bn2, approved: true });
  const phone2 = makePeer(appRelayUrl, { type: 'relay_auth', role: 'device', credential: paired2.relayTicket, deviceId: paired2.deviceId });
  const phone2Cmds = [];
  phone2.ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'cmd') phone2Cmds.push(m); // 故意不回 ACK
    else if (m.type === 'ping') phone2.send({ type: 'pong' });
  });
  closers.push(() => phone2.close());
  await phone2.wait((m) => m.type === 'relay_auth_result' && m.ok);
  phone2.send({ type: 'hello', model: 'Tunnel-P2', protocolVersion: 2, volume: 5, maxVolume: 15 });
  await sleep(250);
  check('第二台经 Relay 手机上线不抢占已锁定的手机1（D-04 不抢占经隧道桥接保持）', app.connectionManager.lockedDeviceId === paired.deviceId);

  // ACK 丢失 → UNKNOWN 且不自动重发；其它在线手机（phone1）试图冒名 ACK phone2 的指令也被忽略
  const prePhone2Cmds = phone2Cmds.length;
  const unknownPromise = app.commandManager.execute({
    rawAction: 'tap', payload: { x: 0.5, y: 0.5 }, source: 'relay-test', targetDeviceId: paired2.deviceId, timeoutMs: 300,
  });
  await sleep(80);
  // phone2 收到指令后，伪造冒名 ACK 从 phone1 发出（携带 phone2 的 id / commandId）
  const phone2Cmd = phone2Cmds[phone2Cmds.length - 1];
  if (phone2Cmd) {
    phone1.send({ type: 'ack', id: phone2Cmd.id, ok: true, detail: 'forged-by-phone1', commandId: phone2Cmd.commandId, sessionId: phone2Cmd.sessionId });
  }
  const unknownRes = await unknownPromise;
  await sleep(120);
  check('ACK 丢失返回 UNKNOWN 不自动重发，且其它在线手机冒名发送的 ACK 被来源设备/socket 校验拒绝（仍按超时 UNKNOWN）',
    !unknownRes.ok && unknownRes.executionStatus === 'UNKNOWN' && unknownRes.detail !== 'forged-by-phone1'
    && phone2Cmds.length === prePhone2Cmds + 1, `detail=${unknownRes.detail}`);

  // 锁定目标手机1经 Relay 离线 → 返回 OFFLINE 不串机不落 Mock
  const cntBeforeOffline = phone2Cmds.length;
  phone1.close();
  await phone1.waitClose();
  await sleep(250);
  const lockedOffline = await app.executeAction('swipe', { dir: 'up' }, 'relay-offline-test');
  check('经 Relay 锁定的手机离线时指令返回 OFFLINE/FAILED，不落到其它手机也不静默执行 Mock',
    !lockedOffline.ok && lockedOffline.errorCode === 'OFFLINE' && lockedOffline.executionStatus === 'FAILED' && phone2Cmds.length === cntBeforeOffline);

  /* ---------- 5. Relay 整机重启换随机端口 + 在途非幂等不重发 + 自动恢复 ---------- */
  const dynTickets = new Map();
  let dynSeq = 0;
  const mkVerifier = () => (m) => {
    const rec = dynTickets.get(String(m.credential || ''));
    if (!rec || rec.used || Date.now() > rec.expiresAt) return { ok: false, errorCode: rec && rec.used ? 'CREDENTIAL_REUSED' : 'INVALID_CREDENTIAL' };
    if (m.role !== rec.role) return { ok: false, errorCode: 'ROLE_MISMATCH' };
    rec.used = true; // 单次核销
    return { ok: true, role: rec.role, deviceId: rec.deviceId, controllerId: rec.controllerId };
  };
  const mintTicket = (role, deviceId) => {
    const t = (role === 'device' ? 'dt_' : 'ct_') + (++dynSeq) + '_' + Math.random().toString(36).slice(2, 12);
    dynTickets.set(t, { role, deviceId, controllerId: appCtrlId, used: false, expiresAt: Date.now() + 60_000 });
    return t;
  };

  const app2 = createSharedController({ dataDir: path.join(tmpData, 'app2'), pairCodeEnv: '667788', port: 0, host: '127.0.0.1', wantAdb: false });
  await app2.start();
  closers.push(() => app2.stop());
  const pairedA2 = app2.deviceRegistry.addDevice({ name: '自动恢复手机', model: 'P', platform: 'test', tokenHash: 'sha-test-restart' });
  await app2.configStore.save();

  let relayR1 = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: mkVerifier() });
  await relayR1.start();
  closers.push(() => relayR1.close());
  let activeUrl = `ws://127.0.0.1:${relayR1.port}/relay`;
  const oldRelayPort = relayR1.port;

  const autoClient = createRelayClient({
    getUrl: () => activeUrl,
    getCredential: async () => mintTicket('controller'),
    controllerId: appCtrlId,
    bridge: app2.relayBridge,
    reconnectBaseMs: 70,
    reconnectMaxMs: 200,
  });
  closers.push(() => autoClient.stop());
  await autoClient.start();

  const autoPhoneStats = { allCmdIds: [] };
  async function connectAutoPhone(onCmd) {
    const peer = makePeer(activeUrl, { type: 'relay_auth', role: 'device', credential: mintTicket('device', pairedA2.id), deviceId: pairedA2.id });
    peer.ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === 'cmd') {
        autoPhoneStats.allCmdIds.push(m.commandId || m.id);
        if (onCmd) onCmd(m, (obj) => peer.send(obj));
      } else if (m.type === 'ping') peer.send({ type: 'pong' });
    });
    await peer.wait((m) => m.type === 'relay_auth_result' && m.ok);
    peer.send({ type: 'hello', protocolVersion: 2, model: 'AutoPhone', volume: 5, maxVolume: 15 });
    return peer;
  }

  const initialPeer = await connectAutoPhone((m, reply) => {
    setTimeout(() => reply({ type: 'ack', id: m.id, ok: true, detail: 'initial-ok', ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}) }), 10);
  });
  await sleep(250);
  await waitFor(() => Boolean(app2.connectionManager.deviceClients.get(pairedA2.id)));
  const firstViaAuto = await app2.executeAction('swipe', { dir: 'up' }, 'auto-recovery');
  check('自动恢复测试初始链路：指令经 Relay 下发成功并返回 EXECUTED', firstViaAuto.ok && firstViaAuto.executionStatus === 'EXECUTED');
  initialPeer.close();
  await initialPeer.waitClose();
  await waitFor(() => !app2.connectionManager.deviceClients.has(pairedA2.id));

  // 连接“收到指令但暂不 ACK”的手机，发起在途指令后杀掉 Relay
  const beforeStallPeer = await connectAutoPhone(null);
  await waitFor(() => Boolean(app2.connectionManager.deviceClients.get(pairedA2.id) && !app2.connectionManager.deviceClients.get(pairedA2.id).closed));
  await sleep(80); // 等 welcome/hello 小帧稳定
  const cmdsBeforeRestart = autoPhoneStats.allCmdIds.length;
  const inflightPromise = app2.commandManager.execute({ rawAction: 'swipe', payload: { dir: 'up' }, source: 'auto-test', timeoutMs: 4000 });
  await sleep(120);
  check('测试前置确认：在途指令已到达模拟手机但尚未回 ACK', autoPhoneStats.allCmdIds.length === cmdsBeforeRestart + 1);

  await relayR1.close();
  const inflightResult = await inflightPromise;
  check('Relay 重启关闭导致隧道断开时，在途指令立即结算 UNKNOWN（不等待超时、不自动重发）',
    !inflightResult.ok && inflightResult.executionStatus === 'UNKNOWN', inflightResult.executionStatus);

  // 新随机端口启动新 Relay
  relayR1 = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: mkVerifier() });
  await relayR1.start();
  closers.push(() => relayR1.close());
  activeUrl = `ws://127.0.0.1:${relayR1.port}/relay`;

  let reconnectedOk = false;
  for (let i = 0; i < 60; i++) { if (autoClient.connected) { reconnectedOk = true; break; } await sleep(50); }
  let oldRelayGone = false;
  try { await fetch(`http://127.0.0.1:${oldRelayPort}/health`); } catch { oldRelayGone = true; }
  check('旧 Relay 端口已释放，relay-client 自动发现新端口并自动重连新 Relay（无需重启本地 Node）',
    reconnectedOk && oldRelayGone && activeUrl !== `ws://127.0.0.1:${oldRelayPort}/relay`);

  beforeStallPeer.close();
  // 新连接上的手机正常回 ACK
  const postPhone = await connectAutoPhone((m, reply) => {
    setTimeout(() => reply({ type: 'ack', id: m.id, ok: true, detail: 'post-restart-ok', ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}) }), 10);
  });
  closers.push(() => postPhone.close());
  await waitFor(() => {
    const vc = app2.connectionManager.deviceClients.get(pairedA2.id);
    return Boolean(vc && !vc.closed && vc.protocolVersion === 2 && autoClient.virtualDeviceCount === 1);
  });

  const postRestartRes = await app2.executeAction('swipe', { dir: 'down' }, 'after-restart');
  check('Relay 重启 + 双方自动重连后：旧 UNKNOWN 非幂等指令 0 重发，新指令立即恢复下发并收到新 EXECUTED ACK',
    postRestartRes.ok && postRestartRes.executionStatus === 'EXECUTED' && postRestartRes.detail === 'post-restart-ok'
    && postPhone.allReceived.filter((m) => m.type === 'cmd').length === 1
    && postPhone.allReceived.some((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'down'),
    `postCmds=${postPhone.allReceived.filter((m) => m.type === 'cmd').length}`);

  /* ---------- 5b. AP-6a F04 复合键多控制器隔离与 relay_kick_device（4412） ---------- */
  const multiCreds = new Map([
    ['mk-devA-shared', { role: 'device', deviceId: 'd_shared_001', controllerId: 'ctrl-MA' }],
    ['mk-devB-shared', { role: 'device', deviceId: 'd_shared_001', controllerId: 'ctrl-MB' }],
    ['mk-devA-only', { role: 'device', deviceId: 'd_only_A_001', controllerId: 'ctrl-MA' }],
    ['mk-ctrlA', { role: 'controller', controllerId: 'ctrl-MA' }],
    ['mk-ctrlB', { role: 'controller', controllerId: 'ctrl-MB' }],
  ]);
  const relayMulti = createRelayServer({
    host: '127.0.0.1', port: 0,
    verifyAuth: (m) => {
      const t = multiCreds.get(String(m.credential || ''));
      if (!t || m.role !== t.role) return { ok: false, errorCode: 'INVALID_CREDENTIAL' };
      return { ok: true, ...t };
    },
  });
  const rmInfo = await relayMulti.start();
  closers.push(() => relayMulti.close());
  const rmUrl = `ws://127.0.0.1:${rmInfo.port}/relay`;

  const devA = makePeer(rmUrl, { type: 'relay_auth', role: 'device', credential: 'mk-devA-shared', deviceId: 'd_shared_001' });
  const devAAuth = await devA.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const devB = makePeer(rmUrl, { type: 'relay_auth', role: 'device', credential: 'mk-devB-shared', deviceId: 'd_shared_001' });
  const devBAuth = await devB.wait((m) => m.type === 'relay_auth_result' && m.ok);
  await sleep(120);
  check('复合键隔离：ctrl-MA 与 ctrl-MB 下同名 deviceId 各自独立在线，互不顶号（无 4409、devicesOnline=2）',
    devAAuth.ok && devBAuth.ok && !devA.closed && !devB.closed && relayMulti.stats().devicesOnline === 2
    && devAAuth.relaySessionId !== devBAuth.relaySessionId);

  const devOnlyA = makePeer(rmUrl, { type: 'relay_auth', role: 'device', credential: 'mk-devA-only', deviceId: 'd_only_A_001' });
  await devOnlyA.wait((m) => m.type === 'relay_auth_result' && m.ok);

  const ctrlMA = makePeer(rmUrl, { type: 'relay_auth', role: 'controller', credential: 'mk-ctrlA' });
  await ctrlMA.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const snapMA = await ctrlMA.wait((m) => m.type === 'relay_peer_snapshot');
  const ctrlMB = makePeer(rmUrl, { type: 'relay_auth', role: 'controller', credential: 'mk-ctrlB' });
  await ctrlMB.wait((m) => m.type === 'relay_auth_result' && m.ok);
  const snapMB = await ctrlMB.wait((m) => m.type === 'relay_peer_snapshot');
  const mbInA = snapMA.devices.find((d) => d.deviceId === 'd_shared_001');
  const mbInB = snapMB.devices.find((d) => d.deviceId === 'd_shared_001');
  check('复合键快照：各控制器快照只含本命名空间设备与对应 relaySessionId（输出裸 deviceId 不暴露复合键）',
    snapMA.devices.length === 2 && snapMB.devices.length === 1
    && mbInA && mbInA.relaySessionId === devAAuth.relaySessionId
    && mbInB && mbInB.relaySessionId === devBAuth.relaySessionId
    && !snapMB.devices.some((d) => d.deviceId === 'd_only_A_001'));

  ctrlMB.send({ type: 'relay_to_device', deviceId: 'd_shared_001', payload: { type: 'cmd', id: 8801, action: 'tap' } });
  await devB.wait((m) => m.type === 'cmd' && m.id === 8801, 'devB receives ctrlB cmd');
  ctrlMA.send({ type: 'relay_to_device', deviceId: 'd_shared_001', payload: { type: 'cmd', id: 8802, action: 'back' } });
  await devA.wait((m) => m.type === 'cmd' && m.id === 8802, 'devA receives ctrlA cmd');
  await sleep(120);
  check('同名 deviceId 跨控制器互不串指令：ctrlMB 的指令只到 devB，ctrlMA 的指令只到 devA',
    !devA.allReceived.some((m) => m.id === 8801) && !devB.allReceived.some((m) => m.id === 8802));

  const onlyABefore = devOnlyA.allReceived.length;
  ctrlMB.send({ type: 'relay_to_device', deviceId: 'd_only_A_001', payload: { type: 'cmd', id: 8803, action: 'home' } });
  const kickCrossRoute = await ctrlMB.wait((m) => m.type === 'relay_route_error' && m.errorCode === 'NOT_BOUND');
  ctrlMB.send({ type: 'relay_kick_device', deviceId: 'd_only_A_001' });
  const kickCrossErr = await ctrlMB.wait((m) => m.type === 'relay_route_error' && m.errorCode === 'NOT_BOUND', 'cross kick NOT_BOUND');
  await sleep(120);
  check('跨命名空间路由与踢线他人独占设备均回 NOT_BOUND 且目标零接收零断连',
    kickCrossRoute.errorCode === 'NOT_BOUND' && kickCrossErr.errorCode === 'NOT_BOUND'
    && !devOnlyA.closed && devOnlyA.allReceived.length === onlyABefore);

  devOnlyA.send({ type: 'relay_kick_device', deviceId: 'd_shared_001' });
  await sleep(120);
  check('设备角色伪造 relay_kick_device 被上行白名单忽略（两端同名设备均未被踢）', !devB.closed && !devA.closed);

  ctrlMB.send({ type: 'relay_kick_device', deviceId: 'd_shared_001' });
  const devBKickErr = await devB.wait((m) => m.type === 'error' && m.detail === 'device_removed', 'devB device_removed');
  const devBClose = await devB.waitClose(3000);
  const downMB = await ctrlMB.wait((m) => m.type === 'relay_peer' && m.event === 'down' && m.deviceId === 'd_shared_001', 'down for devB');
  await sleep(150);
  check('relay_kick_device：只踢本命名空间设备，目标先收 device_removed 再以 4412 关闭并广播 down，另一控制器同名设备不受影响',
    devBKickErr.detail === 'device_removed' && devBClose && devBClose.code === 4412 && devBClose.reason === 'device_revoked'
    && downMB.relaySessionId === devBAuth.relaySessionId
    && !devA.closed && relayMulti.stats().devicesOnline === 2);
  ctrlMA.send({ type: 'relay_to_device', deviceId: 'd_shared_001', payload: { type: 'cmd', id: 8804, action: 'home' } });
  await devA.wait((m) => m.type === 'cmd' && m.id === 8804, 'devA still works after devB kick');
  check('被踢一侧不影响 ctrl-MA 同名设备继续正常收发指令', !devA.closed);

  /* ---------- 5c. AP-6a F03 relay-client sendControl 白名单与非回环 ws:// 硬拦截 ---------- */
  function makeFakeWsFactory() {
    const sockets = [];
    const factory = (url) => {
      const listeners = {};
      const s = {
        url, readyState: 0, bufferedAmount: 0, sent: [],
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        emit(type, ev = {}) { for (const fn of (listeners[type] || [])) fn(ev); },
        send(text) { this.sent.push(String(text)); },
        close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code: 1000, reason: 'closed' }); },
        triggerOpen() { this.readyState = 1; this.emit('open', {}); },
      };
      sockets.push(s);
      return s;
    };
    return { factory, sockets };
  }

  const fakeWs = makeFakeWsFactory();
  const rcCtrl = createRelayClient({
    getUrl: () => 'ws://127.0.0.1:19999/relay',
    getCredential: () => 'rt_fake_controller_ticket_12345678',
    controllerId: 'ctl_' + '11'.repeat(16),
    bridge: { attachVirtualDevice() {}, detachVirtualDevice() {}, handleVirtualDeviceMessage() {} },
    webSocketFactory: fakeWs.factory,
    reconnectBaseMs: 60000,
    reconnectMaxMs: 60000,
  });
  void rcCtrl.connect();
  await sleep(30);
  const sock0 = fakeWs.sockets[0];
  sock0.triggerOpen();
  await sleep(20);
  sock0.sent.length = 0; // 清掉首帧 relay_auth
  const scOnlineOk = rcCtrl.sendControl({ type: 'relay_kick_device', deviceId: 'd_kick_target_1', extraInjected: 'must-drop' });
  const scBadType = rcCtrl.sendControl({ type: 'relay_to_device', deviceId: 'd_kick_target_1', payload: { type: 'cmd' } });
  const scBadId = rcCtrl.sendControl({ type: 'relay_kick_device', deviceId: 123 });
  const afterOnlineCount = sock0.sent.length;
  check('sendControl：合法在线 relay_kick_device 返回 true 且只发送白名单字段帧，其它类型/非法参数返回 false 且不发送',
    scOnlineOk === true && afterOnlineCount === 1
    && JSON.stringify(JSON.parse(sock0.sent[0])) === JSON.stringify({ type: 'relay_kick_device', deviceId: 'd_kick_target_1' })
    && scBadType === false && scBadId === false);

  sock0.close(); // 触发离线
  await sleep(30);
  const scOffline = rcCtrl.sendControl({ type: 'relay_kick_device', deviceId: 'd_offline_target' });
  await sleep(80);
  check('sendControl：离线返回 false 且不缓存，离线期间指令不会在后续恢复时补发',
    scOffline === false && fakeWs.sockets.length === 1 && sock0.sent.length === afterOnlineCount);
  await rcCtrl.stop();

  const insecureStatuses = [];
  let insecureFactoryCalls = 0;
  let insecureCredCalls = 0;
  const rcInsecure = createRelayClient({
    getUrl: () => 'ws://203.0.113.10/relay',
    getCredential: () => { insecureCredCalls += 1; return 'rt_should_never_be_fetched'; },
    controllerId: 'ctl_' + '22'.repeat(16),
    bridge: { attachVirtualDevice() {}, detachVirtualDevice() {}, handleVirtualDeviceMessage() {} },
    webSocketFactory: () => { insecureFactoryCalls += 1; throw new Error('must not create socket'); },
    onStatus: (s) => insecureStatuses.push(s.event),
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
  });
  await rcInsecure.connect();
  await sleep(150);
  await rcInsecure.stop();
  check('非回环 ws://（203.0.113.10）被拦截：webSocketFactory 调用 0 次、getCredential 票据获取 0 次、上报 insecure_ws_rejected 并退避',
    insecureFactoryCalls === 0 && insecureCredCalls === 0
    && insecureStatuses.includes('insecure_ws_rejected') && insecureStatuses.includes('reconnect_scheduled'),
    `factory=${insecureFactoryCalls}, cred=${insecureCredCalls}`);

  let nonWsFactoryCalls = 0;
  const rcHttpScheme = createRelayClient({
    getUrl: () => 'http://127.0.0.1:12345/relay',
    getCredential: () => 'rt_x',
    bridge: { attachVirtualDevice() {}, detachVirtualDevice() {}, handleVirtualDeviceMessage() {} },
    webSocketFactory: () => { nonWsFactoryCalls += 1; return null; },
  });
  await rcHttpScheme.connect();
  await sleep(30);
  await rcHttpScheme.stop();
  check('非 ws/wss 协议（http://）同样拒绝连接且 webSocketFactory 0 调用', nonWsFactoryCalls === 0);

  /* ---------- 6. 静态边界检查 ---------- */
  const rcCode = fs.readFileSync(path.join(ROOT, 'src/relay-client.mjs'), 'utf8');
  const relaySrvCode = fs.readFileSync(path.join(ROOT, 'relay/relay-server.mjs'), 'utf8');
  check('src/relay-client.mjs 零 import（仅用内置 WebSocket 与相对 bridge 回调），本地零依赖边界未破',
    !/^\s*import\s/m.test(rcCode));
  check('Relay 背压静态防线存在（bufferedAmount > maxBufferBytes 时不写入 dev.ws.send）',
    relaySrvCode.includes('dev.ws.bufferedAmount > maxBufferBytes'));
  const lockJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'relay/package-lock.json'), 'utf8'));
  check('relay/package-lock.json 锁定 ws 精确 8.23.4 且无 file:.. 链接',
    lockJson.packages['node_modules/ws']?.version === '8.23.4' && !lockJson.packages['..'] && lockJson.packages['']?.dependencies?.ws === '8.23.4');
  const ignoreRes = spawnSync('git', ['check-ignore', 'relay/node_modules/ws/index.js'], { cwd: ROOT, encoding: 'utf8' });
  check('relay/node_modules 被 gitignore 正确忽略（不入库）', ignoreRes.status === 0);

  await cleanupAll();
  try { fs.rmSync(tmpData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

const TOTAL = setTimeout(async () => {
  console.error('relay-test 总超时');
  await cleanupAll();
  process.exit(1);
}, 90000);
TOTAL.unref?.();

main().catch(async (e) => {
  console.error('relay-test 异常：', e && e.stack ? e.stack : e);
  await cleanupAll();
  process.exit(1);
});
