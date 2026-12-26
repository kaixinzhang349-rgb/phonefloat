/**
 * shared-controller.mjs — 本地 Node 统一门面（Shared Controller）
 * 承接原 server.mjs 的业务消息、宏、自动浏览、HTTP API 与广播逻辑；
 * 指令执行统一经 Command Manager，设备身份唯一来自 Device Registry（config.json）。
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createConfigStore, defaultMacros, sha, rand, genCode } from './config-store.mjs';
import { createAuditLogger } from './audit-log.mjs';
import { createDeviceRegistry } from './device-registry.mjs';
import { createStateManager } from './state-manager.mjs';
import { createMockBackend } from './mock-backend.mjs';
import { createAdbBackend } from './adb-backend.mjs';
import { createDeviceBackend } from './device-backend.mjs';
import { createConnectionManager, isLoopbackAddress, isPrivateLanIPv4 } from './connection-manager.mjs';
import { createCommandManager } from './command-manager.mjs';
import { createSceneProfileManager } from './scene-profile-manager.mjs';
import { createActionEngine } from './action-engine.mjs';
import { clamp } from './protocol-v1.mjs';
import { makeClient, MAX_MESSAGE_BYTES_DEFAULT } from './ws-codec.mjs';
import { createPairingBroker } from './pairing-broker.mjs';
import { createRelayClient } from './relay-client.mjs';
import { createRateGuard } from './broker-rate-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');

const PAIR_TTL_MS = 10 * 60 * 1000;
const WS_TICKET_TTL_MS = 30 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};


const CTL_ID_RE = /^ctl_[0-9a-f]{32}$/;
const REVOCATION_STATUSES = new Set(['PERSISTED', 'PERSISTED_CONFIG_PENDING', 'REVOCATION_PERSIST_FAILED', 'NOT_FOUND']);

function isLoopbackHostname(h) {
  const s = String(h || '').toLowerCase();
  return s === '127.0.0.1' || s === 'localhost' || s === '[::1]' || s === '::1';
}

/**
 * F02 手机端 Relay 地址校验（纯函数，先于票据签发调用；唯一输入是 relayPublicUrl，绝不接触 relayLocalUrl）：
 * 返回合法时的原字符串，非法返回 null。
 */
function validateRelayUrlForClient(relayUrl) {
  if (typeof relayUrl !== 'string' || !relayUrl || relayUrl.trim() !== relayUrl) return null;
  let u;
  try { u = new URL(relayUrl); } catch { return null; }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
  if (u.pathname !== '/relay' || u.search || u.hash || u.username || u.password) return null;
  if (!u.hostname) return null;
  if (!isLoopbackHostname(u.hostname) && u.protocol !== 'wss:') return null;
  return relayUrl;
}

/**
 * F02 §八.4 跨进程内部验票客户端（供独立 Relay 进程 verifyAuth 使用）：
 * 强制 loopback endpoint、Bearer INTERNAL_BROKER_SECRET、超时小于 Relay authVerifyTimeoutMs、任何通道故障 fail-closed 返回 AUTH_UNAVAILABLE。
 */
function createInternalBrokerRpcVerifyAuth({ endpointUrl, secret, timeoutMs = 2000 } = {}) {
  const url = String(endpointUrl || '');
  let u = null;
  try { u = new URL(url); } catch { u = null; }
  if (!u || u.protocol !== 'http:' || !isLoopbackHostname(u.hostname)) {
    throw new Error('内部验票 RPC endpointUrl 必须是回环 http://127.0.0.1 或 localhost');
  }
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('内部验票 RPC secret 必须 >=32 字符');
  }
  const timeout = Math.max(100, Math.min(10_000, Number(timeoutMs) || 2000));
  return async (msg = {}) => {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
        body: JSON.stringify({
          credential: msg.credential,
          role: msg.role,
          deviceId: msg.deviceId,
          controllerId: msg.controllerId,
        }),
        signal: AbortSignal.timeout(timeout),
      });
      if (resp.status !== 200) return { ok: false, errorCode: 'AUTH_UNAVAILABLE' };
      const data = await resp.json().catch(() => null);
      if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') return { ok: false, errorCode: 'AUTH_UNAVAILABLE' };
      if (!data.ok) return { ok: false, errorCode: String(data.errorCode || 'INVALID_CREDENTIAL') };
      if (typeof data.controllerId !== 'string' || !data.controllerId || (data.role !== 'device' && data.role !== 'controller')) {
        return { ok: false, errorCode: 'AUTH_UNAVAILABLE' };
      }
      return {
        ok: true,
        role: data.role,
        ...(data.role === 'device' ? { deviceId: String(data.deviceId || '') } : {}),
        controllerId: data.controllerId,
      };
    } catch {
      return { ok: false, errorCode: 'AUTH_UNAVAILABLE' };
    }
  };
}

/**
 * 限速 IP 键解析（防伪造 X-Real-IP）：仅当 trustProxy=true 且直连对端 socket 为回环（本机反代）时，
 * 才采信语法合法的单个 IP 字面量 X-Real-IP（net.isIP 校验，拒绝多值/端口/任意字符串）；其余一律用 socket.remoteAddress。
 */
function resolveBrokerRateLimitIp({ remoteAddress, xRealIp, trustProxy } = {}) {
  const remote = String(remoteAddress || '');
  if (trustProxy === true && isLoopbackAddress(remote) && xRealIp !== undefined) {
    const raw = String(Array.isArray(xRealIp) ? xRealIp[0] : xRealIp).trim();
    if (raw.length > 0 && raw.length <= 64 && net.isIP(raw) !== 0) return raw;
  }
  return remote;
}

export { validateRelayUrlForClient, createInternalBrokerRpcVerifyAuth, resolveBrokerRateLimitIp };

export function createSharedController(options = {}) {
  const dataDir = options.dataDir || path.join(ROOT_DIR, 'data');
  const pairCodeEnv = String(options.pairCodeEnv || '').trim();
  const wsMaxMessageBytes = Math.max(1024, Number(options.wsMaxMessageBytes) || MAX_MESSAGE_BYTES_DEFAULT);
  const trustProxy = Boolean(options.trustProxy);
  const webDir = options.webDir || WEB_DIR;

  // AP-6a F02 新增配置开关（全部默认关闭）
  const brokerHttpEnabled = Boolean(options.brokerHttpEnabled);
  const relayEnabled = Boolean(options.relayEnabled);
  const relayLocalUrlOption = String(options.relayLocalUrl || '');
  const relayPublicUrlOption = String(options.relayPublicUrl || '');
  const internalBrokerSecret = String(options.internalBrokerSecret || '');
  if (internalBrokerSecret && internalBrokerSecret.length < 32) {
    throw new Error('internalBrokerSecret 若配置必须为 >=32 字符的随机密钥');
  }
  const revocationRetryIntervalMs = Math.max(100, Math.round(Number(options.revocationRetryIntervalMs) || 15_000));
  const testFaultHooks = (options.testFaultHooks && typeof options.testFaultHooks === 'object') ? options.testFaultHooks : {};
  const revocationsFile = path.join(dataDir, 'revocations.jsonl');

  const configStore = createConfigStore({ dataDir });
  configStore.load();

  // 控制器持久身份：若 settings 已有合法 36 字符 ctl_ 则复用，否则预生成 36 字符 ctl_（新功能开启时启动强制落盘，失败拒启动）
  const existingCtrlId = configStore.data.settings && configStore.data.settings.controllerId;
  const localControllerId = CTL_ID_RE.test(String(existingCtrlId || ''))
    ? String(existingCtrlId)
    : ('ctl_' + crypto.randomBytes(16).toString('hex'));

  // F02 撤销 WAL 与进程内硬拦截状态（只增不减 Set 绝不 delete）
  const blockedDeviceIds = new Set();
  const blockedTokenHashes = new Set();
  const persistedRevocationKeys = new Set(); // `${id}:${tokenHash}` 防 WAL 重复行
  const pendingPersistRevocations = new Map(); // deviceId -> { id, tokenHash, revokedAt }
  const pendingConfigCleanIds = new Set();     // WAL 已持久但 config 镜像待清理的 deviceId
  const lastKickSentAt = new Map();            // 防补踢风暴（同设备 3s 节流）
  let walWriteQueue = Promise.resolve();
  let securityDegraded = false;
  let revocationRetryTimer = null;
  let retryInFlightPromise = null;
  let brokerSweepTimer = null;
  let relayClient = null;
  let internalRpcServer = null;
  let internalRpcPort = null;
  const bootSteps = [];
  let walRestoredDone = false;
  let httpListeningRecorded = false;
  let revocationRestoredPerfMs = null;
  let firstListenPerfMs = null;
  let revocationRestoredAtMs = null;
  let firstListenAtMs = null;

  const auditLog = createAuditLogger({ filePath: path.join(dataDir, 'audit.jsonl') });
  const deviceRegistry = createDeviceRegistry({ configStore });
  const stateManager = createStateManager();
  const mockBackend = createMockBackend();
  const deviceBackend = createDeviceBackend();

  let controllerApi = null; // 延迟绑定广播/自动停止函数
  const adbBackend = createAdbBackend({
    adbPath: options.adbPath || 'adb',
    wantAdb: Boolean(options.wantAdb),
    onVolumeChange: () => { if (controllerApi) controllerApi.broadcastState(); },
  });

  const pairing = { code: pairCodeEnv || genCode(), expiresAt: pairCodeEnv ? 0 : Date.now() + PAIR_TTL_MS };
  const pairGuards = new Map(); // ipKey -> { fails, resetAt }（按 IP 分桶限速，修复全局共享 DoS S-06）
  const wsTickets = new Map(); // ticket -> expiresAt（一次性、短时）

  const auto = { running: false, count: 0, intervalMs: 8000, jitterPct: 20, likeEvery: 0, likes: 0, timer: null };
  let macroRun = idleMacroState();

  const commandManager = createCommandManager({
    resolveRoute: (targetDeviceId) => connectionManager.resolveRoute(targetDeviceId),
    getTargetMaxVolume: (deviceId) => connectionManager.getTargetMaxVolume(deviceId),
    deviceBackend,
    mockBackend,
    adbBackend,
    audit: (kind, detail) => { void auditLog.log(kind, detail); },
    defaultTimeoutMs: 4000,
  });

  const connectionManager = createConnectionManager({
    deviceRegistry,
    stateManager,
    adbBackend,
    mockBackend,
    hooks: {
      failClientPending: (client, reason) => commandManager.failClientPending(client, reason),
      stopAuto: (reason) => stopAuto(reason, true),
      stopMacro: (reason, deviceId) => stopMacro(reason, deviceId),
    },
  });

  const sceneProfileManager = createSceneProfileManager({
    configStore,
    audit: (kind, detail) => { void auditLog.log(kind, detail); },
    getActiveDeviceId: () => connectionManager.activeDeviceId,
  });

  const actionEngine = createActionEngine({
    executeV1: (action, payload, source, timeoutMs, targetDeviceId) => executeAction(action, payload, source, timeoutMs, targetDeviceId),
    executeMacroSequence: (macroId) => executeMacroSequence(macroId),
    getMacros: () => configStore.data.macros || [],
    getSceneById: (sceneId) => sceneProfileManager.getSceneById(sceneId),
    resolveRouteInfo: (targetDeviceId) => connectionManager.resolveRoute(targetDeviceId),
    audit: (kind, detail) => { void auditLog.log(kind, detail); },
  });

  /* ---------------------------- F02 撤销持久化（WAL）、统一存活守卫与 Pairing Broker ---------------------------- */

  function isDeviceActive(id) {
    return Boolean(id) && !blockedDeviceIds.has(id) && Boolean(deviceRegistry.findById(id));
  }

  function findActiveDeviceByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const tokenHash = sha(token);
    if (blockedTokenHashes.has(tokenHash)) return null;
    const dev = deviceRegistry.findByToken(token);
    return dev && !blockedDeviceIds.has(dev.id) ? dev : null;
  }

  function parseWalRecordLine(line, lineNo) {
    let obj;
    try { obj = JSON.parse(line); } catch { throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== 1) {
      throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo);
    }
    if (typeof obj.id !== 'string' || obj.id.length < 3 || obj.id.length > 64 || obj.id.includes(':')) {
      throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo);
    }
    for (let i = 0; i < obj.id.length; i++) {
      const code = obj.id.charCodeAt(i);
      if (code <= 32 || code === 127) throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo);
    }
    if (typeof obj.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(obj.tokenHash)) {
      throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo);
    }
    if (typeof obj.revokedAt !== 'number' || !Number.isFinite(obj.revokedAt)) {
      throw new Error('REVOCATIONS_WAL_CORRUPT line=' + lineNo);
    }
    return { v: 1, id: obj.id, tokenHash: obj.tokenHash, revokedAt: obj.revokedAt };
  }

  /** 同步恢复 WAL（零 await、零 save）：任何非 ENOENT 读取错误或任何非空坏行/部分写入残行均抛错拒启动 */
  function restoreRevocationsFromDiskSync() {
    let raw;
    try {
      raw = fs.readFileSync(revocationsFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') raw = '';
      else throw new Error('REVOCATIONS_WAL_READ_FAILED: ' + (e && e.code ? e.code : 'io'));
    }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === '' || line.trim() === '') continue; // 允许文件末尾换行产生的空串
      const rec = parseWalRecordLine(line.endsWith('\r') ? line.slice(0, -1) : line, i + 1);
      const k = rec.id + ':' + rec.tokenHash;
      blockedDeviceIds.add(rec.id);
      blockedTokenHashes.add(rec.tokenHash);
      persistedRevocationKeys.add(k);
    }
    // 原地 splice 过滤 configStore.data.devices（保持原数组引用不变）
    const devArr = configStore.data.devices;
    if (Array.isArray(devArr)) {
      for (let i = devArr.length - 1; i >= 0; i--) {
        const d = devArr[i];
        if (d && blockedDeviceIds.has(d.id)) devArr.splice(i, 1);
      }
    }
    walRestoredDone = true;
    bootSteps.push('wal_restored');
    revocationRestoredPerfMs = performance.now();
    revocationRestoredAtMs = Date.now();
    if (typeof testFaultHooks.onWalRestored === 'function') {
      testFaultHooks.onWalRestored();
    }
  }

  async function appendRevocationRecordToDisk(rec) {
    await fs.promises.mkdir(dataDir, { recursive: true });
    const handle = await fs.promises.open(revocationsFile, 'a');
    try {
      await handle.writeFile(JSON.stringify(rec) + '\n', 'utf8');
      await handle.sync(); // fsync 落盘后才算 journalPersisted
    } finally {
      await handle.close();
    }
  }

  function enqueueWalAppend(rec) {
    const run = async () => {
      const key = rec.id + ':' + rec.tokenHash;
      if (persistedRevocationKeys.has(key)) return true; // 队列内幂等去重，重试绝不产生重复行
      if (typeof testFaultHooks.beforeWalAppend === 'function') await testFaultHooks.beforeWalAppend(rec);
      await appendRevocationRecordToDisk(rec);
      persistedRevocationKeys.add(key);
      return true;
    };
    const p = walWriteQueue.then(run, run);
    walWriteQueue = p.then(() => undefined, () => undefined);
    return p;
  }

  function makeRevokeResult(ok, deviceId, journalPersisted, configCleaned, runtimeBlocked, revocationStatus, errorCode, detail) {
    // 固定 8 键显式逐键构造（任何分支键集合完全相同）
    return { ok, deviceId, journalPersisted, configCleaned, runtimeBlocked, revocationStatus, errorCode, detail };
  }

  function trySendKickNow(deviceId) {
    let sent = false;
    try {
      if (relayClient && typeof relayClient.sendControl === 'function') {
        sent = Boolean(relayClient.sendControl({ type: 'relay_kick_device', deviceId }));
      }
    } catch {
      sent = false;
    }
    audit(sent ? 'device.revoke_kick_sent' : 'device.revoke_kick_deferred', 'deviceId=' + deviceId);
    return sent;
  }

  function trySendKickThrottled(deviceId) {
    const t = Date.now();
    const prev = lastKickSentAt.get(deviceId) || 0;
    if (t - prev < 3000) return false;
    lastKickSentAt.set(deviceId, t);
    return trySendKickNow(deviceId);
  }

  function disconnectDeviceClients(deviceId) {
    const list = Array.from(connectionManager.deviceClients.values()).filter((c) => c && c.deviceId === deviceId);
    for (const c of list) {
      connectionManager.removeDeviceSocket(c); // 先从路由表摘除并结算该 socket 自己的 pending 为 UNKNOWN
      try { c.sendJson({ type: 'error', detail: 'device_removed' }); } catch { /* ignore */ }
      try { c.close(4412, 'device_revoked'); } catch { try { c.close(); } catch { /* ignore */ } }
      c.closed = true; // 兜底确保离线（sendJson/close 已在 c.closed 为 false 时完成写入）
    }
  }

  function scheduleRevocationRetry() {
    if (revocationRetryTimer || stopped) return;
    revocationRetryTimer = setInterval(() => {
      if (stopped) return;
      void retryPendingRevocationsNow();
    }, revocationRetryIntervalMs);
    revocationRetryTimer.unref?.();
  }

  function retryPendingRevocationsNow() {
    if (retryInFlightPromise) return retryInFlightPromise;
    retryInFlightPromise = (async () => {
      let walRecoveredAny = false;
      for (const [did, pending] of Array.from(pendingPersistRevocations.entries())) {
        const rec = { v: 1, id: pending.id, tokenHash: pending.tokenHash, revokedAt: pending.revokedAt };
        try {
          await enqueueWalAppend(rec);
          pendingPersistRevocations.delete(did);
          blockedDeviceIds.add(rec.id);
          blockedTokenHashes.add(rec.tokenHash);
          deviceRegistry.remove(did);
          pendingConfigCleanIds.add(did);
          walRecoveredAny = true;
          trySendKickNow(did);
        } catch {
          // 仍然写失败：保留在 pendingPersistRevocations 与 blocked* Set 中，下轮继续重试
        }
      }
      if (pendingConfigCleanIds.size > 0 || walRecoveredAny) {
        let cc = false;
        try { cc = (await configStore.save()) === true; } catch { cc = false; }
        if (cc) {
          pendingConfigCleanIds.clear();
          audit('device.revoke_config_cleaned', 'mirror cleaned');
          broadcastState();
        }
      }
      // 解除降级唯一判据：所有待落盘 WAL 记录均已成功 fsync
      if (pendingPersistRevocations.size === 0 && securityDegraded) {
        securityDegraded = false;
        audit('security.degraded_recovered', 'wal retry succeeded');
        broadcastState();
      }
      if (pendingPersistRevocations.size === 0 && pendingConfigCleanIds.size === 0 && revocationRetryTimer) {
        clearInterval(revocationRetryTimer);
        revocationRetryTimer = null;
      }
      return {
        ok: pendingPersistRevocations.size === 0,
        securityDegraded: Boolean(securityDegraded),
        pendingPersistCount: pendingPersistRevocations.size,
        configCleaned: pendingConfigCleanIds.size === 0,
        diag: getRevocationDiagnostics(),
      };
    })().finally(() => { retryInFlightPromise = null; });
    return retryInFlightPromise;
  }

  /** 统一撤销/移除设备入口（管理端 WS forgetDevice 与 HTTP /api/devices/revoke 共用） */
  async function revokeAndRemoveDevice(id) {
    const safeId = typeof id === 'string' ? id : '';
    const dev = safeId ? deviceRegistry.findById(safeId) : null;

    if (typeof id !== 'string' || !id) {
      return makeRevokeResult(false, '', false, true, true, 'NOT_FOUND', 'DEVICE_NOT_FOUND', '设备不存在且无任何撤销拦截或待写记录，未执行写操作');
    }

    let rec = null;
    if (dev) {
      // 第 2 步：任何 await 之前同步原子加入硬拦截集 + 清理连接与票据
      blockedDeviceIds.add(dev.id);
      blockedTokenHashes.add(dev.tokenHash);
      rec = { v: 1, id: dev.id, tokenHash: dev.tokenHash, revokedAt: Date.now() };
      pendingPersistRevocations.set(dev.id, { id: rec.id, tokenHash: rec.tokenHash, revokedAt: rec.revokedAt });
      disconnectDeviceClients(dev.id);
      try { pairingBroker.revokeDeviceTickets(dev.id); } catch { /* ignore */ }
    } else if (pendingPersistRevocations.has(id)) {
      // 上次 WAL 写失败重试：记录用 map 中原记录（保留原 revokedAt），直接跳到第 3 步写 WAL
      const p = pendingPersistRevocations.get(id);
      rec = { v: 1, id: p.id, tokenHash: p.tokenHash, revokedAt: p.revokedAt };
      blockedDeviceIds.add(p.id);
      blockedTokenHashes.add(p.tokenHash);
      disconnectDeviceClients(id);
      try { pairingBroker.revokeDeviceTickets(id); } catch { /* ignore */ }
    } else if (blockedDeviceIds.has(id)) {
      // WAL 此前已 fsync 成功（pending 中无记录），执行幂等收尾
      deviceRegistry.remove(id);
      let cc = false;
      try { cc = (await configStore.save()) === true; } catch { cc = false; }
      trySendKickNow(id);
      broadcastState();
      if (cc) {
        pendingConfigCleanIds.delete(id);
        audit('device.revoke_persisted', 'deviceId=' + id + ' idempotent=1');
        return makeRevokeResult(true, id, true, true, true, 'PERSISTED', null, '设备此前已持久撤销，本次为幂等返回');
      }
      pendingConfigCleanIds.add(id);
      scheduleRevocationRetry();
      audit('device.revoke_journal_ok_config_pending', 'deviceId=' + id + ' idempotent=1');
      return makeRevokeResult(false, id, true, false, true, 'PERSISTED_CONFIG_PENDING', 'CONFIG_SYNC_PENDING', '撤销记录已持久化（重启不复活），主配置镜像同步清理待重试');
    } else {
      return makeRevokeResult(false, id, false, true, true, 'NOT_FOUND', 'DEVICE_NOT_FOUND', '设备不存在且无任何撤销拦截或待写记录，未执行写操作');
    }

    // 第 3 步：预写 WAL 并 fsync
    let walOk = true;
    try { await enqueueWalAppend(rec); } catch { walOk = false; }

    // 第 4 步：按 WAL 结果二选一
    if (walOk) {
      pendingPersistRevocations.delete(id);
      deviceRegistry.remove(id);
      let configCleaned = false;
      try { configCleaned = (await configStore.save()) === true; } catch { configCleaned = false; }
      trySendKickNow(id);
      broadcastState();
      if (configCleaned) {
        pendingConfigCleanIds.delete(id);
        audit('device.revoke_persisted', 'deviceId=' + id);
        return makeRevokeResult(true, id, true, true, true, 'PERSISTED', null, '撤销记录已写入 WAL 并完成 fsync，设备注册表与主配置已同步清理');
      }
      pendingConfigCleanIds.add(id);
      scheduleRevocationRetry();
      audit('device.revoke_journal_ok_config_pending', 'deviceId=' + id);
      return makeRevokeResult(false, id, true, false, true, 'PERSISTED_CONFIG_PENDING', 'CONFIG_SYNC_PENDING', '撤销记录已持久化（重启不复活），主配置镜像同步清理待重试');
    }

    // WAL 写抛错：不回滚内存硬封锁，跳过 configStore.save()，固定 configCleaned:false，进入降级状态
    deviceRegistry.remove(id); // 仅清内存对象，不写盘
    trySendKickNow(id);
    securityDegraded = true;
    scheduleRevocationRetry();
    audit('security.revocation_persist_failed', 'deviceId=' + id + ' code=REVOCATION_PERSIST_FAILED');
    broadcastState();
    logEvent('存储写失败，撤销仅在本进程生效，修复并重试落盘前请勿重启服务', 'error');
    return makeRevokeResult(false, id, false, false, true, 'REVOCATION_PERSIST_FAILED', 'REVOCATION_PERSIST_FAILED', '撤销预写日志写入失败，已在本进程内硬封锁并进入降级保护状态，修复存储并完成重试落盘前请勿重启');
  }

  function getRevocationDiagnostics() {
    return {
      securityDegraded: Boolean(securityDegraded),
      revocationRestoredPerfMs,
      firstListenPerfMs,
      revocationRestoredAtMs,
      firstListenAtMs,
      bootSteps: bootSteps.slice(),
      pendingPersistCount: pendingPersistRevocations.size,
      pendingConfigCleanCount: pendingConfigCleanIds.size,
      blockedCount: blockedDeviceIds.size,
    };
  }

  async function ensurePersistentControllerId() {
    if (!configStore.data.settings || typeof configStore.data.settings !== 'object') {
      configStore.data.settings = { publicUrl: '' };
    }
    if (configStore.data.settings.controllerId !== localControllerId) {
      const prev = configStore.data.settings.controllerId;
      configStore.data.settings.controllerId = localControllerId;
      const saved = await configStore.save();
      if (saved !== true) {
        configStore.data.settings.controllerId = prev;
        throw new Error('CONTROLLER_ID_PERSIST_FAILED');
      }
    }
    return localControllerId;
  }

  /** 非回环传输安全判定（§一.4 原严格契约不变）：直接 TLS 或本机回环直连（带 x-forwarded-proto 时仅 trustProxy=true 且精确 https） */
  function isTransportSecureForBroker(req) {
    if (req && req.socket && req.socket.encrypted === true) return true;
    const remote = req && req.socket ? req.socket.remoteAddress : '';
    if (!isLoopbackAddress(remote)) return false;
    const xfp = req.headers ? req.headers['x-forwarded-proto'] : undefined;
    if (xfp !== undefined) {
      if (trustProxy !== true) return false;
      const v = Array.isArray(xfp) ? xfp.join(',') : String(xfp);
      return v.trim().toLowerCase() === 'https';
    }
    return true;
  }

  /** 仅用于地址类别判定的 IPv4-mapped IPv6 规范化（如 Linux 双栈 socket 的 ::ffff:192.168.1.5 → 192.168.1.5） */
  function normalizeSocketIpv4(addr) {
    const s = String(addr || '').trim();
    return s.toLowerCase().startsWith('::ffff:') ? s.slice(7) : s;
  }

  function getHeaderCaseInsensitive(headers, name) {
    if (!headers || typeof headers !== 'object') return undefined;
    const lower = String(name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(headers, lower)) return headers[lower];
    for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) return headers[k];
    return undefined;
  }

  /**
   * 用户 2026-12-25 批准的「RFC1918 私网明文受控放开」对应的服务端精确直连判定（B 类契约修正，独立门禁函数，不改动 isTransportSecureForBroker 原语义）：
   * 必须同时满足：
   *  1) 非 TLS socket（TLS 由 isTransportSecureForBroker 处理）；
   *  2) socket.remoteAddress（TCP 对端源 IP）与 socket.localAddress（本机接收该连接的目的 IP）均为严格 RFC1918 IPv4（10/8、172.16/12、192.168/16）——
   *     排除回环（防绕过 loopback x-forwarded-proto 规则）、CGNAT 100.64/10、169.254 链路本地、公网 IP，以及经 NAT 回流到达本机公网地址的连接；
   *  3) 不携带任何代理/转发头（x-forwarded-proto / x-forwarded-for / x-real-ip / forwarded）——
   *     防止局域网内的反向代理把公网或跨网段明文流量转发进来时被误判为「私网直连明文」。
   */
  function isDirectPrivateLanCleartext(req) {
    const sock = req && req.socket;
    if (!sock || sock.encrypted === true) return false;
    const remote = normalizeSocketIpv4(sock.remoteAddress);
    const local = normalizeSocketIpv4(sock.localAddress);
    if (!isPrivateLanIPv4(remote) || !isPrivateLanIPv4(local)) return false;
    const fwdNames = ['x-forwarded-proto', 'x-forwarded-for', 'x-real-ip', 'forwarded'];
    for (const name of fwdNames) {
      if (getHeaderCaseInsensitive(req.headers, name) !== undefined) return false;
    }
    return true;
  }

  /** B1/P1/P2/R1 传输门禁：原严格 HTTPS/回环判定，或用户已批准且带上述严格直连约束的 RFC1918 私网明文 */
  function isPairHttpTransportAllowed(req) {
    return isTransportSecureForBroker(req) || isDirectPrivateLanCleartext(req);
  }

  function getConfiguredRelayPublicUrl() {
    const fromSettings = configStore.data.settings && typeof configStore.data.settings.relayPublicUrl === 'string'
      ? configStore.data.settings.relayPublicUrl
      : '';
    return (typeof relayPublicUrlOption === 'string' && relayPublicUrlOption !== '') ? relayPublicUrlOption : (fromSettings || '');
  }

  const pairingBroker = createPairingBroker({
    configStore,
    deviceRegistry,
    audit: (kind, detail, extra) => { audit(kind, detail, extra); },
    defaultControllerId: localControllerId,
    strictControllerBinding: true,
    tokenDeliveryMode: 'ecdh-envelope',
    isDeviceAllowed: isDeviceActive,
  });

  const brokerHttpIpGuard = createRateGuard({ windowMs: 60_000, maxRequests: 20, maxFails: 10 });
  const r1UnauthIpGuard = createRateGuard({ windowMs: 60_000, maxRequests: 100_000, maxFails: 10 });
  const r1DeviceGuard = createRateGuard({ windowMs: 60_000, maxRequests: 12, maxFails: 12 });
  const b1AdminGuard = createRateGuard({ windowMs: 60_000, maxRequests: 30, maxFails: 30 });
  const internalRpcGuard = createRateGuard({ windowMs: 60_000, maxRequests: 240, maxFails: 20 });

  /* ---------------------------- 广播与日志 ---------------------------- */

  function broadcastToBrowsers(obj) {
    if (stopped) return;
    for (const c of Array.from(connectionManager.browserClients)) {
      if (c.closed) { connectionManager.browserClients.delete(c); continue; }
      c.sendJson(obj);
    }
  }

  // 仅向已认证的浏览器 /ws 通道提供本机非回环 IPv4 候选（优先真实 Wi-Fi/局域网 192.168 段，Hyper-V 虚拟网卡与 APIPA 169.254 排后）
  function listLocalIpv4Candidates() {
    const out = [];
    try {
      const nets = os.networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const ni of (nets[name] || [])) {
          if (!ni || ni.internal) continue;
          const fam = typeof ni.family === 'string' ? ni.family : (ni.family === 4 ? 'IPv4' : '');
          if (fam !== 'IPv4' || typeof ni.address !== 'string' || net.isIP(ni.address) !== 4) continue;
          if (!out.includes(ni.address)) out.push(ni.address);
        }
      }
    } catch { /* ignore */ }
    const rank = (ip) => {
      if (ip.startsWith('192.168.')) return 0;
      if (ip.startsWith('10.')) return 1;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2; // 172.16-31 含 Docker/Hyper-V 虚拟交换机，排在真实 192.168 Wi-Fi 之后
      if (ip.startsWith('169.254.')) return 4; // APIPA 链路本地通常手机不可达，放最后
      return 3;
    };
    return out.sort((a, b) => (rank(a) - rank(b)) || a.localeCompare(b, undefined, { numeric: true }));
  }

  let mgmtBindHost = '127.0.0.1';
  let mgmtBoundPort = null;
  let deviceBindHost = options.deviceHost ? String(options.deviceHost) : '';
  let deviceBoundPort = null;

  function publicState() {
    const snap = connectionManager.getStatusSnapshot();
    const cfg = configStore.data;
    return {
      mode: snap.mode,
      volume: snap.volume,
      maxVolume: snap.maxVolume,
      device: snap.device,
      hasDevice: snap.hasDevice,
      activeDeviceId: snap.activeDeviceId,
      devices: deviceRegistry.toPublic(connectionManager.getOnlineIdSet()),
      pairCode: pairing.code,
      pairExpiresAt: pairing.expiresAt,
      securityDegraded: Boolean(securityDegraded),
      brokerHttpEnabled: Boolean(brokerHttpEnabled),
      publicUrl: cfg.settings.publicUrl || '',
      lanIps: listLocalIpv4Candidates(),
      bindHost: mgmtBindHost,
      bindPort: mgmtBoundPort,
      deviceBindHost: deviceBindHost,
      devicePort: deviceBoundPort,
      apiToken: cfg.apiToken,
      macros: cfg.macros,
      routine: routinePublic(),
    };
  }

  function broadcastState() { broadcastToBrowsers({ type: 'state', ...publicState() }); }

  function routinePublic() {
    return {
      auto: { running: auto.running, count: auto.count, intervalMs: auto.intervalMs, jitterPct: auto.jitterPct, likeEvery: auto.likeEvery, likes: auto.likes },
      macro: {
        running: macroRun.running,
        id: macroRun.id,
        name: macroRun.name,
        index: macroRun.index,
        total: macroRun.total,
        cancelling: Boolean(macroRun.cancelling),
        targetDeviceId: macroRun.targetDeviceId || null,
        stopReason: macroRun.stopReason || '',
      },
    };
  }

  function broadcastRoutine() { broadcastToBrowsers({ type: 'routine', ...routinePublic() }); }

  function audit(kind, detail = '', extra = {}) { void auditLog.log(kind, detail, extra); }

  function logEvent(text, level = 'info') {
    broadcastToBrowsers({ type: 'event', text: String(text), level, time: Date.now() });
    audit('event.' + level, text);
    if (level === 'error') console.warn('[event] ' + text);
  }

  controllerApi = { broadcastState };

  /* ---------------------------- 统一动作入口 ---------------------------- */

  async function executeAction(rawAction, payload = {}, source = 'internal', timeoutMs, targetDeviceId) {
    const r = await commandManager.execute({ rawAction, payload, source, targetDeviceId, timeoutMs });
    // 音量状态按真实结果更新并广播（修复乐观更新失败不回滚 R-2）
    if (r.cmd && (r.cmd.action === 'setVolume' || r.cmd.action === 'volume')) {
      if (r.routeKind === 'device' && r.targetDeviceId && r.ok) {
        stateManager.applyConfirmedCmdVolume(r.targetDeviceId, r.cmd);
      }
      broadcastState();
    }
    return r;
  }

  /* ---------------------------- 自动浏览与宏 ---------------------------- */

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
    const likeEvery = clamp(Math.round(Number(msg.likeEvery ?? 0)), 0, 50);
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
      try {
        const r = await executeAction('swipe', { dir: 'up' }, 'automation');
        if (!r.ok) logEvent(`自动浏览：上滑失败（${r.detail || '未知原因'}）`, 'error');
      } catch (e) {
        logEvent('自动浏览异常：' + (e && e.message ? e.message : e), 'error');
      }
      if (!auto.running) return;
      if (auto.likeEvery > 0 && auto.count % auto.likeEvery === 0) {
        auto.likes += 1;
        broadcastRoutine();
        const lr = await executeAction('tap', { x: 0.93, y: 0.63 }, 'automation');
        if (!lr.ok) logEvent(`自动浏览：点赞点击失败（${lr.detail || '未知原因'}）`, 'error');
        if (!auto.running) return;
      }
      auto.timer = setTimeout(tick, nextDelay());
    };
    auto.timer = setTimeout(tick, nextDelay());
  }

  function sanitizeMacro(m, forcedId) {
    const maxV = connectionManager.getStatusSnapshot().maxVolume || 15;
    const name = String((m && m.name) || '').trim().slice(0, 30) || '未命名宏';
    const steps = (Array.isArray(m && m.steps) ? m.steps : []).slice(0, 20).map((s) => {
      const action = String((s && s.action) || '');
      const out = { action, waitMs: clamp(Math.round(Number(s.waitMs) || 0), 0, 10000) };
      if (action === 'swipe') out.dir = s.dir === 'down' ? 'down' : 'up';
      else if (action === 'tap') {
        out.x = clamp(s.x === undefined || s.x === null ? 0.5 : Number(s.x), 0, 1);
        if (!Number.isFinite(out.x)) out.x = 0.5;
        out.y = clamp(s.y === undefined || s.y === null ? 0.45 : Number(s.y), 0, 1);
        if (!Number.isFinite(out.y)) out.y = 0.45;
      } else if (action === 'volume') out.delta = Number(s.delta) >= 0 ? 1 : -1;
      else if (action === 'setVolume') out.value = clamp(Math.round(Number(s.value) || 0), 0, maxV);
      else if (action !== 'back' && action !== 'home') return null;
      return out;
    }).filter(Boolean);
    if (!steps.length) return null;
    return { id: forcedId, name, builtin: false, steps };
  }

  function idleMacroState() {
    return {
      running: false,
      id: null,
      name: '',
      index: 0,
      total: 0,
      cancelling: false,
      targetDeviceId: null,
      stopReason: '',
      waitTimer: null,
      wake: null,
    };
  }

  /**
   * 请求停止当前宏：已发出的当前步骤仍等待真实回执，但后续步骤不再下发；
   * 等待阶段立即唤醒。设备切换/目标断线也通过同一入口取消，避免跨手机续跑。
   */
  function stopMacro(reason = '手动停止', deviceId = null) {
    const run = macroRun;
    if (!run.running) return { ok: false, notRunning: true, detail: '当前没有运行中的宏' };
    if (deviceId && run.targetDeviceId !== deviceId) return { ok: false, skipped: true, detail: '断开的是非目标设备，当前宏不受影响' };
    if (!run.cancelling) {
      run.cancelling = true;
      run.stopReason = String(reason || '停止').slice(0, 40);
      logEvent(`宏停止请求：${run.name}（${run.stopReason}）`);
    }
    if (run.wake) run.wake();
    broadcastRoutine();
    return { ok: true, id: run.id, name: run.name, cancelling: true, detail: '已请求停止，后续步骤不再下发' };
  }

  async function waitMacroDelay(run, waitMs) {
    if (run.cancelling || waitMs <= 0) return;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (run.waitTimer) clearTimeout(run.waitTimer);
        run.waitTimer = null;
        run.wake = null;
        resolve();
      };
      run.wake = finish;
      run.waitTimer = setTimeout(finish, waitMs);
    });
  }

  async function runMacroById(id, client) {
    const config = configStore.data;
    const macro = config.macros.find((x) => x.id === id);
    if (!macro) {
      if (client) client.sendJson({ type: 'event', level: 'error', text: '宏不存在' });
      return { ok: false, notFound: true, detail: '宏不存在', okSteps: 0, failedSteps: 0, totalSteps: 0, simulated: false };
    }
    if (macroRun.running) {
      logEvent('已有宏正在运行，请稍候', 'error');
      return { ok: false, busy: true, detail: '已有宏正在运行，请稍候', okSteps: 0, failedSteps: 0, totalSteps: macro.steps.length, simulated: false };
    }
    if (auto.running) stopAuto('宏开始', true);

    // 固定本次执行快照与目标设备：编辑宏不会改变在途序列，切设备也不会把剩余步骤发给另一台手机。
    const steps = macro.steps.map((st) => ({ ...st }));
    const targetDeviceId = connectionManager.lockedDeviceId || connectionManager.activeDeviceId || null;
    const run = {
      ...idleMacroState(),
      running: true,
      id: macro.id,
      name: macro.name,
      total: steps.length,
      targetDeviceId,
    };
    macroRun = run;
    broadcastRoutine();
    logEvent(`运行宏：${macro.name}（${steps.length} 步）`);
    let okSteps = 0;
    let failedSteps = 0;
    let allSimulated = true;

    for (let i = 0; i < steps.length; i++) {
      if (run.cancelling) break;
      run.index = i;
      broadcastRoutine();
      const st = steps[i];
      const payload = { ...st };
      delete payload.waitMs;
      let r;
      try {
        r = await executeAction(st.action, payload, 'macro', undefined, run.targetDeviceId || undefined);
      } catch (e) {
        r = { ok: false, detail: '执行异常：' + (e && e.message ? e.message : e), simulated: false };
      }
      if (!r.ok) {
        failedSteps += 1;
        logEvent(`宏「${macro.name}」第 ${i + 1} 步失败：${r.detail || '未知原因'}`, 'error');
      } else {
        okSteps += 1;
      }
      if (!r.simulated) allSimulated = false;
      if (run.cancelling) break;
      if (st.waitMs > 0) await waitMacroDelay(run, st.waitMs);
    }

    const cancelled = Boolean(run.cancelling);
    const stopReason = run.stopReason;
    const completedSteps = okSteps + failedSteps;
    if (macroRun === run) macroRun = idleMacroState();
    broadcastRoutine();
    if (cancelled) logEvent(`宏已停止：${macro.name}（已处理 ${completedSteps}/${steps.length} 步，剩余 ${steps.length - completedSteps} 步未执行）`);
    else logEvent(`宏完成：${macro.name}`);

    const ok = !cancelled && failedSteps === 0 && completedSteps === steps.length;
    const detail = cancelled
      ? `动作序列「${macro.name}」已停止（${stopReason || '手动停止'}）：${okSteps} 步成功、${failedSteps} 步失败，剩余 ${steps.length - completedSteps} 步未执行`
      : ok
        ? `动作序列「${macro.name}」执行完成（${okSteps}/${steps.length} 步成功）${allSimulated ? '（演示模式模拟结果）' : ''}`
        : `动作序列「${macro.name}」${okSteps} 步成功、${failedSteps} 步失败（未自动重试）`;
    return {
      ok,
      cancelled,
      errorCode: cancelled ? 'CANCELLED' : undefined,
      detail,
      name: macro.name,
      okSteps,
      failedSteps,
      completedSteps,
      totalSteps: steps.length,
      simulated: allSimulated,
    };
  }

  async function executeMacroSequence(macroId) {
    const macro = (configStore.data.macros || []).find((x) => x.id === macroId);
    if (!macro) return { ok: false, notFound: true, detail: '指定的动作序列（宏）不存在，未执行' };
    if (macroRun.running) return { ok: false, busy: true, detail: '已有动作序列正在运行，请稍候（未重复执行）' };
    return runMacroById(macroId, null);
  }

  function rotatePairCode() {
    pairing.code = genCode();
    pairing.expiresAt = Date.now() + PAIR_TTL_MS;
    broadcastToBrowsers({ type: 'pair', code: pairing.code, expiresAt: pairing.expiresAt });
  }

  async function rotateApiToken(reason = '') {
    configStore.data.apiToken = 'pf_' + rand(24);
    await configStore.save();
    broadcastState();
    logEvent('API token 已轮换' + (reason ? `（${reason}）` : '') + '：旧 token 立即失效');
    return configStore.data.apiToken;
  }

  function pairValid(code) {
    const c = String(code || '').trim();
    if (pairCodeEnv && c === pairCodeEnv) return true;
    return Boolean(c) && c === pairing.code && Date.now() < pairing.expiresAt;
  }

  function isLocalHttpHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
    if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return true;
    const m = h.match(/^172\.(\d+)\./);
    if (m) { const n = Number(m[1]); return n >= 16 && n <= 31; }
    return false;
  }

  /* ---------------------------- 场景与统一 Action Engine 消息 ---------------------------- */

  function buildSceneStatePayload() {
    return { type: 'sceneState', ...sceneProfileManager.getPublicState(), actions: actionEngine.listCatalog() };
  }

  function broadcastSceneState() {
    broadcastToBrowsers(buildSceneStatePayload());
  }

  function buildActionReply(clientCommandId, r) {
    const reply = {
      type: 'actionResult',
      ok: Boolean(r.ok),
      action: r.action,
      detail: r.detail || '',
      executionStatus: r.executionStatus || (r.ok ? 'EXECUTED' : 'FAILED'),
      implemented: r.implemented !== false,
      sceneId: r.sceneId || null,
      source: r.source || 'scene',
      timestamp: Date.now(),
    };
    if (clientCommandId) reply.clientCommandId = clientCommandId;
    if (r.commandId) reply.commandId = r.commandId;
    if (r.errorCode) { reply.errorCode = r.errorCode; reply.status = r.status || r.errorCode; }
    if (r.unsupported) reply.unsupported = true;
    if (r.simulated) reply.simulated = true;
    if (r.routeKind) reply.routeKind = r.routeKind;
    if (r.targetDeviceId !== undefined && r.targetDeviceId !== null) reply.targetDeviceId = r.targetDeviceId;
    if (r.v1Action) reply.v1Action = r.v1Action;
    if (r.macroId) reply.macroId = r.macroId;
    if (r.sequenceStats) reply.sequenceStats = r.sequenceStats;
    return reply;
  }

  async function runUnifiedAction(input, { source = 'scene', client = null } = {}) {
    const clientCommandId = input.clientCommandId ? String(input.clientCommandId).slice(0, 80) : null;
    const r = await actionEngine.execute({
      action: input.action,
      params: input.params && typeof input.params === 'object' && !Array.isArray(input.params) ? input.params : {},
      sceneId: input.sceneId ? String(input.sceneId) : null,
      macroId: input.macroId,
      clientCommandId,
      source: typeof input.source === 'string' && input.source ? input.source.slice(0, 24) : source,
      timeoutMs: input.timeoutMs,
      targetDeviceId: input.targetDeviceId ? String(input.targetDeviceId) : undefined,
    });
    return buildActionReply(clientCommandId, r);
  }

  /* ---------------------------- 浏览器 WS 消息 ---------------------------- */

  async function handleBrowserMessage(client, msg) {
    const config = configStore.data;
    switch (msg.type) {
      case 'hello':
        if (adbBackend.state.enabled && !adbBackend.state.ok) adbBackend.refreshAdb();
        client.sendJson({ type: 'hello', ...publicState() });
        client.sendJson(buildSceneStatePayload());
        return;
      case 'cmd': {
        const action = String(msg.action || '');
        const r = await executeAction(action, msg, 'ws', msg.timeoutMs);
        const reply = {
          type: 'ack',
          action,
          ok: Boolean(r.ok),
          detail: r.detail || '',
          commandId: r.commandId,
          executionStatus: r.executionStatus || (r.ok ? 'EXECUTED' : 'FAILED'),
        };
        if (r.errorCode) reply.errorCode = r.errorCode;
        client.sendJson(reply);
        return;
      }
      case 'selectDevice': {
        const id = String(msg.id || '');
        if (!connectionManager.selectDevice(id)) { logEvent('选择设备失败：设备不在线', 'error'); return; }
        stopAuto('切换设备', true);
        broadcastState();
        const restoredScene = sceneProfileManager.restoreForDevice(id);
        if (restoredScene) broadcastSceneState();
        logEvent(`已切换设备：${(deviceRegistry.findById(id) || {}).name || id}`);
        return;
      }
      case 'renameDevice': {
        if (!deviceRegistry.rename(msg.id, msg.name)) return;
        await configStore.save();
        broadcastState();
        logEvent(`设备已重命名：${(deviceRegistry.findById(msg.id) || {}).name || ''}`);
        return;
      }
      case 'forgetDevice': {
        const targetId = String(msg.id || '');
        const devBefore = deviceRegistry.findById(targetId);
        const devName = devBefore ? devBefore.name : targetId;
        const res = await revokeAndRemoveDevice(targetId);
        if (res.revocationStatus === 'NOT_FOUND') return;
        if (typeof client.sendJson === 'function') client.sendJson({ type: 'deviceRevokeResult', ...res });
        if (res.revocationStatus === 'PERSISTED') {
          logEvent(`已移除设备：${devName}（撤销已持久落盘）`);
        } else if (res.revocationStatus === 'PERSISTED_CONFIG_PENDING') {
          logEvent(`设备已安全撤销并写入 WAL（重启不复活），主配置同步清理待重试：${devName}`, 'error');
        } else {
          logEvent(`撤销写盘失败：${devName} 已在本进程硬封锁，但重启可能恢复，修复磁盘前请勿重启！`, 'error');
        }
        return;
      }
      case 'newPairCode':
        pairing.code = genCode();
        pairing.expiresAt = Date.now() + PAIR_TTL_MS;
        broadcastToBrowsers({ type: 'pair', code: pairing.code, expiresAt: pairing.expiresAt });
        logEvent('已生成新的配对码');
        return;
      case 'rotateApiToken':
        await rotateApiToken('控制台');
        return;
      case 'setPublicUrl': {
        const rawUrl = String(msg.url || '').trim().slice(0, 200);
        if (rawUrl) {
          if (!/^https?:\/\//i.test(rawUrl)) { logEvent('公网地址需以 http(s):// 开头', 'error'); return; }
          let u = null;
          try { u = new URL(rawUrl); } catch { logEvent('公网地址格式不正确', 'error'); return; }
          if (u.username || u.password) { logEvent('公网地址不允许包含账号或密码信息', 'error'); return; }
          if (u.protocol !== 'https:' && !isLocalHttpHost(u.hostname)) {
            logEvent('公网地址请使用 https://（仅本机或局域网地址允许 http://）', 'error');
            return;
          }
        }
        const prev = config.settings.publicUrl;
        config.settings.publicUrl = rawUrl.replace(/\/+$/, '');
        const saved = await configStore.save();
        if (!saved) {
          config.settings.publicUrl = prev;
          logEvent('保存公网地址失败：配置写入失败', 'error');
          return;
        }
        broadcastState();
        logEvent(config.settings.publicUrl ? `已保存公网地址：${config.settings.publicUrl}` : '已清空公网地址');
        return;
      }
      case 'runAuto': startAuto(msg); return;
      case 'stopAuto': stopAuto('手动停止'); return;
      case 'stopMacro':
        client.sendJson({ type: 'macroStopAck', ...stopMacro('手动停止') });
        break;
      case 'saveMacro': {
        const incoming = msg.macro || {};
        const id = String(incoming.id || '');
        const clientCommandId = String(msg.clientCommandId || '').slice(0, 80);
        const runRequested = Boolean(msg.run);
        const existing = config.macros.find((x) => x.id === id);
        const isUpdate = Boolean(existing && !existing.builtin);
        const target = isUpdate ? existing : { id: 'm_' + rand(3) };
        const clean = sanitizeMacro(incoming, target.id);
        if (!clean) {
          const detail = '宏至少需要一个有效步骤；请补充步骤后再保存';
          client.sendJson({ type: 'macroSaveAck', ok: false, clientCommandId, runRequested, errorCode: 'INVALID_STEPS', detail });
          logEvent('保存宏失败：没有有效步骤', 'error');
          return;
        }

        const previous = isUpdate ? JSON.parse(JSON.stringify(target)) : null;
        if (isUpdate) Object.assign(target, clean);
        else config.macros.push(clean);
        const saved = await configStore.save();
        const savedMacro = isUpdate ? target : clean;
        if (!saved) {
          if (isUpdate) Object.assign(target, previous);
          else {
            const idx = config.macros.indexOf(savedMacro);
            if (idx >= 0) config.macros.splice(idx, 1);
          }
          const detail = '保存失败：配置写入未成功，请检查磁盘空间或权限后重试；当前草稿已保留';
          client.sendJson({ type: 'macroSaveAck', ok: false, clientCommandId, runRequested, errorCode: 'PERSIST_FAILED', detail });
          logEvent(`宏保存失败，已回滚内存修改：${savedMacro.name}`, 'error');
          return;
        }

        broadcastToBrowsers({ type: 'macros', macros: config.macros });
        broadcastState();
        logEvent(`宏已${isUpdate ? '更新' : '保存'}：${savedMacro.name}`);
        const runAccepted = runRequested && !macroRun.running;
        client.sendJson({ type: 'macroSaveAck', ok: true, clientCommandId, id: savedMacro.id, runRequested, runAccepted });
        if (runRequested) await runMacroById(savedMacro.id, client);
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
        await configStore.save();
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
        await configStore.save();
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
        await configStore.save();
        broadcastToBrowsers({ type: 'macros', macros: config.macros });
        broadcastState();
        logEvent(`宏已删除：${m.name}`);
        return;
      }
      case 'runMacro': await runMacroById(String(msg.id || ''), client); return;

      /* ----- U2 场景配置与统一 Action Engine（全部为新增消息类型，不影响旧分支） ----- */
      case 'sceneGet': {
        client.sendJson(buildSceneStatePayload());
        return;
      }
      case 'sceneSwitch': {
        const r = await sceneProfileManager.switchScene(msg.sceneId);
        if (r.ok) { broadcastSceneState(); }
        client.sendJson({ type: 'sceneAck', op: 'switch', reqId: msg.reqId, ok: Boolean(r.ok), sceneId: r.sceneId || msg.sceneId, errorCode: r.errorCode, detail: r.detail || '' });
        return;
      }
      case 'sceneSave': {
        const r = await sceneProfileManager.saveProfile(msg.profile || msg);
        if (r.ok) { broadcastSceneState(); }
        client.sendJson({ type: 'sceneAck', op: 'save', reqId: msg.reqId, ok: Boolean(r.ok), sceneId: r.sceneId || (msg.profile && msg.profile.sceneId), errorCode: r.errorCode, detail: r.detail || '' });
        return;
      }
      case 'sceneReset': {
        const r = await sceneProfileManager.resetBuiltin(msg.sceneId);
        if (r.ok) { broadcastSceneState(); }
        client.sendJson({ type: 'sceneAck', op: 'reset', reqId: msg.reqId, ok: Boolean(r.ok), sceneId: r.sceneId || msg.sceneId, errorCode: r.errorCode, detail: r.detail || '' });
        return;
      }
      case 'sceneDelete': {
        const r = await sceneProfileManager.deleteCustom(msg.sceneId);
        if (r.ok) { broadcastSceneState(); }
        client.sendJson({ type: 'sceneAck', op: 'delete', reqId: msg.reqId, ok: Boolean(r.ok), sceneId: r.sceneId || msg.sceneId, errorCode: r.errorCode, detail: r.detail || '' });
        return;
      }
      case 'sceneSettings': {
        const r = await sceneProfileManager.updateSettings(msg.settings || msg);
        if (r.ok) { broadcastSceneState(); }
        client.sendJson({ type: 'sceneAck', op: 'settings', reqId: msg.reqId, ok: Boolean(r.ok), errorCode: r.errorCode, detail: r.detail || '' });
        return;
      }
      case 'action': {
        const reply = await runUnifiedAction(msg, { source: 'ws-scene', client });
        broadcastToBrowsers({ ...reply, type: 'actionStatus' });
        client.sendJson(reply);
        return;
      }
      default:
        if (msg.type === 'ping') client.sendJson({ type: 'pong' });
    }
  }

  /* ---------------------------- 设备 WS 消息 ---------------------------- */

  async function handleDeviceMessage(client, msg) {
    // 首行存活守卫：已撤销设备的一切迟到 hello/ack/volume/pong 在进入 commandManager 前被拦截并断开
    if (!client || !isDeviceActive(client.deviceId)) {
      if (client) {
        try { client.sendJson({ type: 'error', detail: 'device_removed' }); } catch { /* ignore */ }
        try { client.close(4412, 'device_revoked'); } catch { try { client.close(); } catch { /* ignore */ } }
        connectionManager.removeDeviceSocket(client);
        client.closed = true;
      }
      return;
    }
    const d = deviceRegistry.findById(client.deviceId);
    if (d) d.lastSeen = Date.now();

    switch (msg.type) {
      case 'hello': {
        if (msg.protocolVersion === 2) {
          client.protocolVersion = 2;
          if (typeof msg.clientVersion === 'string') client.clientVersion = msg.clientVersion.slice(0, 40);
          if (Array.isArray(msg.capabilities)) client.capabilities = msg.capabilities.slice(0, 50);
        }
        if (typeof msg.mediaSessionAuthorized === 'boolean') client.mediaSessionAuthorized = msg.mediaSessionAuthorized;
        if (typeof msg.maxVolume === 'number' && msg.maxVolume > 0) client.maxVolume = clamp(Math.round(msg.maxVolume), 1, 30);
        stateManager.updateVolumeReport(client.deviceId, msg);
        if (d && msg.model !== undefined) d.model = String(msg.model || '').slice(0, 60);
        void configStore.save();
        broadcastState();
        logEvent(`设备就绪：${d ? d.name : client.deviceId}${msg.model ? '（' + msg.model + '）' : ''}`);
        return;
      }
      case 'volume':
        stateManager.updateVolumeReport(client.deviceId, msg);
        broadcastState();
        return;
      case 'ack':
        commandManager.handleDeviceAck(client, msg);
        return;
      case 'pong':
        return;
      default:
    }
  }

  function onWsText(client, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const p = client.kind === 'device' ? handleDeviceMessage(client, msg) : handleBrowserMessage(client, msg);
    Promise.resolve(p).catch((e) => {
      console.warn('[ws] 消息处理异常：' + (e && e.message ? e.message : e));
    });
  }

  /* ---------------------------- 鉴权辅助 ---------------------------- */

  function timingSafeEq(aStr, bStr) {
    const a = Buffer.from(String(aStr || ''));
    const b = Buffer.from(String(bStr || ''));
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  }

  function getHeaderToken(req) {
    const h = String(req.headers['x-api-token'] || '');
    const auth = String(req.headers['authorization'] || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    return h || bearer || '';
  }

  function checkHeaderApiToken(req) {
    const given = getHeaderToken(req);
    if (!given) return false;
    return timingSafeEq(given, configStore.data.apiToken);
  }

  function checkApiToken(req, bodyToken) {
    const given = getHeaderToken(req) || String(bodyToken || '');
    if (!given) return false;
    return timingSafeEq(given, configStore.data.apiToken);
  }

  function sameOriginHost(req, originHeader) {
    if (!originHeader) return false;
    try {
      const u = new URL(String(originHeader));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      return u.host === String(req.headers.host || '');
    } catch {
      return false;
    }
  }

  function canIssueWsTicket(req) {
    if (checkHeaderApiToken(req)) return true;
    // 本机浏览器同源页面引导路径
    if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) return false;
    const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (sfs === 'cross-site') return false;
    const origin = req.headers.origin;
    if (origin) return sameOriginHost(req, origin);
    return sfs === 'same-origin';
  }

  function issueWsTicket() {
    const ticket = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + WS_TICKET_TTL_MS;
    wsTickets.set(ticket, expiresAt);
    // 顺带清理过期 ticket，防 Map 无限增长
    const now = Date.now();
    for (const [k, exp] of wsTickets) {
      if (now > exp) wsTickets.delete(k);
    }
    return { ticket, expiresAt };
  }

  function consumeWsTicket(ticket) {
    if (!ticket) return false;
    const exp = wsTickets.get(ticket);
    // 一次性消费：无论是否有效，查到即删，绝不给第二次使用机会
    if (exp !== undefined) wsTickets.delete(ticket);
    return exp !== undefined && Date.now() < exp;
  }

  /* ---------------------------- HTTP 处理 ---------------------------- */

  function json(res, status, obj, extraHeaders = null) {
    try {
      if (res.writableEnded) return;
      const body = JSON.stringify(obj);
      const headers = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) };
      if (extraHeaders && typeof extraHeaders === 'object') Object.assign(headers, extraHeaders);
      res.writeHead(status, headers);
      res.end(body);
    } catch { /* 连接已断开 */ }
  }

  function readJson(req, limit = 8192) {
    return new Promise((resolve) => {
      let size = 0;
      let overflow = false;
      let settled = false;
      const chunks = [];
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      req.on('data', (c) => {
        if (overflow || settled) return;
        size += c.length;
        if (size > limit) {
          overflow = true; // 丢弃缓冲并继续排空流，不立即 destroy socket，保证客户端能收到 400/413 JSON
          chunks.length = 0;
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (overflow) { finish(null); return; }
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { finish(null); }
      });
      req.on('error', () => finish(null));
      req.on('close', () => { if (overflow) finish(null); });
    });
  }

  function clientIpKey(req) {
    return resolveBrokerRateLimitIp({
      remoteAddress: req && req.socket ? req.socket.remoteAddress : '',
      xRealIp: req && req.headers ? req.headers['x-real-ip'] : undefined,
      trustProxy,
    });
  }

  function checkPairRateLimit(key) {
    const now = Date.now();
    if (pairGuards.size > 5000) {
      for (const [k, v] of pairGuards) if (now > v.resetAt) pairGuards.delete(k);
    }
    let g = pairGuards.get(key);
    if (!g || now > g.resetAt) {
      g = { fails: 0, resetAt: now + 60000 };
      pairGuards.set(key, g);
    }
    return g;
  }

  async function handlePairHttp(req, res) {
    // F02 降级保护：仅在 securityDegraded=true 时暂停新增 6 位码配对（非降级态原行为 100% 不变）
    if (securityDegraded) {
      try { req.resume(); } catch { /* ignore */ }
      audit('pair.degraded_blocked', 'securityDegraded=1');
      json(res, 503, { ok: false, detail: '控制器处于存储降级保护状态，暂停新配对' });
      return;
    }
    const body = await readJson(req, 4096);
    if (!body) { json(res, 400, { ok: false, detail: '请求体不是合法 JSON' }); return; }
    const remote = clientIpKey(req);
    const guard = checkPairRateLimit(remote);
    if (guard.fails >= 8) {
      audit('pair.ratelimit', 'ip=' + remote);
      json(res, 429, { ok: false, detail: '配对尝试过于频繁，请 1 分钟后再试' });
      return;
    }
    if (!pairValid(body.code)) {
      guard.fails += 1;
      audit('pair.fail', `ip=${remote} reason=bad_or_expired_code`);
      json(res, 403, { ok: false, detail: '配对码错误或已过期' });
      return;
    }
    guard.fails = 0;

    const name = (String(body.name || '').trim() || '我的手机').slice(0, 24);
    const token = 'pfd_' + rand(24);
    const rec = deviceRegistry.addDevice({
      name,
      model: String(body.model || ''),
      platform: String(body.platform || 'android'),
      tokenHash: sha(token),
    });

    // 只有持久化成功才下发 token（S-13）：写盘失败回滚内存记录并返回 500
    const saved = await configStore.save();
    if (!saved) {
      deviceRegistry.remove(rec.id);
      audit('pair.persist_failed', `device=${rec.id}`);
      json(res, 500, { ok: false, detail: '服务端配置写入失败' });
      return;
    }

    audit('pair.ok', `ip=${remote} device=${rec.id}`);
    rotatePairCode();
    broadcastState();
    logEvent(`新设备配对：${rec.name}`);
    audit('pair.device', `device=${rec.id} name=${rec.name}`);
    json(res, 200, { ok: true, deviceId: rec.id, token, name: rec.name, wsPath: '/device?token=' + encodeURIComponent(token) });
  }

  /* ---------------------------- F02 P1/P2/R1 手机端接口与 B1/B2 管理端接口 ---------------------------- */

  function jsonFail3(res, status, errorCode, detailText, extraHeaders = null) {
    json(res, status, { ok: false, errorCode, detail: String(detailText || '') }, extraHeaders);
  }

  function getBearerDeviceToken(req) {
    const auth = String((req.headers && req.headers.authorization) || '');
    if (!auth.toLowerCase().startsWith('bearer ')) return '';
    return auth.slice(7).trim();
  }

  function isPlainObject(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
  }

  /** P1/P2 失败统一映射（§十.2：全部固定 3 键 { ok:false, errorCode, detail }） */
  function sendPairBrokerFailure(res, result) {
    const code = result && result.errorCode ? String(result.errorCode) : 'PAIRING_NOT_AVAILABLE';
    const detailText = (result && typeof result.detail === 'string' && result.detail) ? result.detail : '请求被拒绝';
    switch (code) {
      case 'INVALID_DEVICE_NONCE':
      case 'INVALID_CLIENT_PUBKEY':
        jsonFail3(res, 400, code, detailText); return;
      case 'CONFIRMATION_REQUIRED':
        jsonFail3(res, 400, 'CONFIRMATION_REQUIRED', detailText); return;
      case 'PAIRING_NOT_FOUND':
      case 'PAIRING_SECRET_MISMATCH':
        jsonFail3(res, 403, 'PAIRING_INVALID', '配对参数无效或凭证不正确'); return;
      case 'PAIRING_EXPIRED':
        jsonFail3(res, 410, 'PAIRING_EXPIRED', detailText); return;
      case 'PAIRING_ALREADY_CONSUMED':
        jsonFail3(res, 409, 'PAIRING_ALREADY_CONSUMED', detailText); return;
      case 'PAIRING_NOT_AVAILABLE':
      case 'DEVICE_BINDING_MISMATCH':
      case 'PAIRING_LOCKED':
        jsonFail3(res, 409, code, detailText); return;
      case 'USER_REJECTED':
        json(res, 200, { ok: false, errorCode: 'USER_REJECTED', detail: detailText }); return;
      case 'PERSIST_FAILED':
        jsonFail3(res, 500, 'PERSIST_FAILED', detailText); return;
      case 'PAIRING_CAPACITY':
      case 'TICKET_CAPACITY':
        jsonFail3(res, 503, 'CAPACITY_EXHAUSTED', detailText, { 'retry-after': '30' }); return;
      default:
        jsonFail3(res, 400, 'BAD_REQUEST', '请求参数不被接受'); return;
    }
  }

  function pairFieldsTypeOk(body, kind) {
    const strFields = kind === 'begin'
      ? ['pairingId', 'secret', 'deviceNonce', 'clientPubKey', 'deviceName', 'model', 'platform']
      : ['pairingId', 'secret', 'deviceNonce'];
    for (const k of strFields) {
      if (body[k] !== undefined && typeof body[k] !== 'string') return false;
    }
    if (kind === 'confirm' && body.approved !== undefined && typeof body.approved !== 'boolean') return false;
    return true;
  }

  function isPairBrokerSecurityFailure(code) {
    return code === 'INVALID_DEVICE_NONCE' || code === 'INVALID_CLIENT_PUBKEY'
      || code === 'PAIRING_NOT_FOUND' || code === 'PAIRING_SECRET_MISMATCH' || code === 'PAIRING_INVALID'
      || code === 'DEVICE_BINDING_MISMATCH' || code === 'PAIRING_LOCKED' || code === 'CONFIRMATION_REQUIRED';
  }

  /** P1/P2 结果记账：每请求恰好一次 check；若本次记账越过 maxRequests/maxFails 则本次响应改写为 429 */
  function finishPairBrokerHttp(req, res, ipKey, isSecurityFailure, sendBusinessResponse) {
    const rec = brokerHttpIpGuard.check(ipKey, isSecurityFailure);
    if (!rec.allowed) {
      jsonFail3(res, 429, 'RATE_LIMITED', '请求过于频繁', { 'retry-after': String(Math.max(1, rec.retryAfterSec)) });
      return;
    }
    sendBusinessResponse();
  }

  async function handleBrokerBeginHttp(req, res) {
    if (!isPairHttpTransportAllowed(req)) {
      try { req.resume(); } catch { /* ignore */ }
      jsonFail3(res, 403, 'HTTPS_REQUIRED', '非回环安全配对与换票必须使用 HTTPS/WSS（受信 RFC1918 私网直连明文除外）'); return;
    }
    const ipKey = clientIpKey(req);
    const rl = brokerHttpIpGuard.peek(ipKey);
    if (!rl.allowed) { jsonFail3(res, 429, 'RATE_LIMITED', '请求过于频繁', { 'retry-after': String(Math.max(1, rl.retryAfterSec)) }); return; }
    if (securityDegraded) {
      try { req.resume(); } catch { /* ignore */ }
      finishPairBrokerHttp(req, res, ipKey, false, () => {
        jsonFail3(res, 503, 'DEGRADED_MODE', '控制器处于存储降级保护状态，暂停新配对');
      });
      return;
    }
    const body = await readJson(req, 4096);
    if (!isPlainObject(body) || !pairFieldsTypeOk(body, 'begin')) {
      finishPairBrokerHttp(req, res, ipKey, false, () => {
        jsonFail3(res, 400, 'BAD_REQUEST', '请求体不是合法 JSON 或字段类型非法');
      });
      return;
    }
    const r = pairingBroker.beginPairingOnDevice({
      pairingId: body.pairingId,
      secret: body.secret,
      deviceNonce: body.deviceNonce,
      deviceName: body.deviceName,
      model: body.model,
      platform: body.platform,
      clientPubKey: body.clientPubKey,
    });
    if (!r.ok) {
      finishPairBrokerHttp(req, res, ipKey, isPairBrokerSecurityFailure(r.errorCode), () => sendPairBrokerFailure(res, r));
      return;
    }
    finishPairBrokerHttp(req, res, ipKey, false, () => {
      json(res, 200, { ok: true, status: r.status, pairingId: r.pairingId, expiresAt: r.expiresAt });
    });
  }

  async function handleBrokerConfirmHttp(req, res) {
    if (!isPairHttpTransportAllowed(req)) {
      try { req.resume(); } catch { /* ignore */ }
      jsonFail3(res, 403, 'HTTPS_REQUIRED', '非回环安全配对与换票必须使用 HTTPS/WSS（受信 RFC1918 私网直连明文除外）'); return;
    }
    const ipKey = clientIpKey(req);
    const rl = brokerHttpIpGuard.peek(ipKey);
    if (!rl.allowed) { jsonFail3(res, 429, 'RATE_LIMITED', '请求过于频繁', { 'retry-after': String(Math.max(1, rl.retryAfterSec)) }); return; }
    if (securityDegraded) {
      try { req.resume(); } catch { /* ignore */ }
      finishPairBrokerHttp(req, res, ipKey, false, () => {
        jsonFail3(res, 503, 'DEGRADED_MODE', '控制器处于存储降级保护状态，暂停新配对');
      });
      return;
    }
    const body = await readJson(req, 4096);
    if (!isPlainObject(body) || !pairFieldsTypeOk(body, 'confirm')) {
      finishPairBrokerHttp(req, res, ipKey, false, () => {
        jsonFail3(res, 400, 'BAD_REQUEST', '请求体不是合法 JSON 或字段类型非法');
      });
      return;
    }
    const r = await pairingBroker.confirmPairingOnDevice({
      pairingId: body.pairingId,
      secret: body.secret,
      deviceNonce: body.deviceNonce,
      approved: body.approved,
    });
    if (!r.ok) {
      finishPairBrokerHttp(req, res, ipKey, isPairBrokerSecurityFailure(r.errorCode), () => sendPairBrokerFailure(res, r));
      return;
    }
    finishPairBrokerHttp(req, res, ipKey, false, () => {
      json(res, 200, {
        ok: true,
        pairingId: r.pairingId,
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        controllerId: r.controllerId,
        tokenEnvelope: r.tokenEnvelope,
        claimWindowExpiresAt: r.claimWindowExpiresAt,
        reusedEnvelope: Boolean(r.reusedEnvelope),
      });
    });
  }

  /** R1 换票：固定十步顺序（先验 URL 后签票；成功固定 6 键含 ok，失败固定 3 键；绝不引用 relayLocalUrl） */
  async function handleRelayTicketHttp(req, res) {
    if (!isPairHttpTransportAllowed(req)) {
      try { req.resume(); } catch { /* ignore */ }
      jsonFail3(res, 403, 'HTTPS_REQUIRED', '非回环安全配对与换票必须使用 HTTPS/WSS（受信 RFC1918 私网直连明文除外）'); return;
    }
    const ipKey = clientIpKey(req);
    // 第 3 步：未认证 IP 失败桶只读预检（peek 不计数；仅认证失败用 check(ipKey, true) 记账）
    const preIp = r1UnauthIpGuard.peek(ipKey);
    if (!preIp.allowed) {
      jsonFail3(res, 429, 'RATE_LIMITED', '请求过于频繁', { 'retry-after': String(Math.max(1, preIp.retryAfterSec)) }); return;
    }
    const body = await readJson(req, 4096);
    if (!isPlainObject(body)) {
      jsonFail3(res, 400, 'BAD_REQUEST', '请求体不是合法 JSON'); return;
    }
    const bearer = getBearerDeviceToken(req);
    const dev = findActiveDeviceByToken(bearer);
    if (!dev) {
      const fR = r1UnauthIpGuard.check(ipKey, true);
      if (!fR.allowed) {
        jsonFail3(res, 429, 'RATE_LIMITED', '认证失败过于频繁', { 'retry-after': String(Math.max(1, fR.retryAfterSec)) }); return;
      }
      jsonFail3(res, 401, 'UNAUTHORIZED', '设备凭证无效或已被撤销'); return;
    }
    if (body.deviceId !== undefined && body.deviceId !== null && body.deviceId !== '') {
      if (typeof body.deviceId !== 'string' || String(body.deviceId) !== dev.id) {
        jsonFail3(res, 403, 'IDENTITY_MISMATCH', '设备身份与票据凭证不匹配'); return;
      }
    }
    const rlDev = r1DeviceGuard.check(dev.id, false);
    if (!rlDev.allowed) {
      jsonFail3(res, 429, 'RATE_LIMITED', '设备换票频率超限', { 'retry-after': String(Math.max(1, rlDev.retryAfterSec)) }); return;
    }
    // 第 8 步：只读 relayPublicUrl 并校验（在 issueDeviceTicket 之前！）
    const relayUrlRaw = getConfiguredRelayPublicUrl();
    const validatedRelayUrl = validateRelayUrlForClient(relayUrlRaw);
    if (!validatedRelayUrl) {
      jsonFail3(res, 503, 'RELAY_NOT_CONFIGURED', '手机可用的 Relay 接入地址未配置或无效', { 'retry-after': '30' }); return;
    }
    // 第 9 步：签票（通过 pairingBroker 对象属性调用便于测试 spy）
    let r;
    try { r = await pairingBroker.issueDeviceTicket({ deviceId: dev.id }); } catch { r = { ok: false, errorCode: 'TICKET_CAPACITY' }; }
    if (!r || !r.ok) {
      if (r && r.errorCode === 'DEVICE_NOT_FOUND') {
        jsonFail3(res, 409, 'DEVICE_NOT_FOUND', '设备记录不可用'); return;
      }
      jsonFail3(res, 503, 'CAPACITY_EXHAUSTED', '票据服务繁忙', { 'retry-after': '30' }); return;
    }
    // 第 10 步：显式逐键构造固定 6 键（禁止 spread）
    json(res, 200, {
      ok: true,
      deviceId: r.deviceId,
      controllerId: r.controllerId,
      relayTicket: r.relayTicket,
      expiresAt: r.expiresAt,
      relayUrl: validatedRelayUrl,
    });
  }

  async function handleHttp(plane, req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      json(res, 400, { ok: false, detail: '非法请求地址' });
      return;
    }
    const pathname = url.pathname;

    try {
      // D-07：设备面监听硬白名单；brokerHttpEnabled=true 时仅条件放行 P1/P2/R1（各自内部先过传输门禁与限速；传输门禁含用户批准的受信 RFC1918 私网直连明文例外）
      if (plane === 'device') {
        if (pathname === '/health' && req.method === 'GET') { json(res, 200, { ok: true }); return; }
        if (pathname === '/api/pair' && req.method === 'POST') { await handlePairHttp(req, res); return; }
        if (brokerHttpEnabled && req.method === 'POST') {
          if (pathname === '/api/pair/broker/begin') { await handleBrokerBeginHttp(req, res); return; }
          if (pathname === '/api/pair/broker/confirm') { await handleBrokerConfirmHttp(req, res); return; }
          if (pathname === '/api/relay-ticket') { await handleRelayTicketHttp(req, res); return; }
        }
        json(res, 403, { ok: false, detail: '设备面监听仅开放配对与设备接入' });
        return;
      }

      if (pathname === '/health') {
        json(res, 200, {
          ok: true,
          mode: connectionManager.getStatusSnapshot().mode,
          device: connectionManager.getStatusSnapshot().device,
          volume: connectionManager.getStatusSnapshot().volume,
          maxVolume: connectionManager.getStatusSnapshot().maxVolume,
          devicesOnline: connectionManager.getOnlineIdSet().size,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pair') {
        await handlePairHttp(req, res);
        return;
      }

      // P1/P2/R1：brokerHttpEnabled=true 时在通用 /api/ 块之前挂载（各自内部 readJson(4096) 仅一次，避免二次读流）
      if (brokerHttpEnabled && req.method === 'POST') {
        if (pathname === '/api/pair/broker/begin') { await handleBrokerBeginHttp(req, res); return; }
        if (pathname === '/api/pair/broker/confirm') { await handleBrokerConfirmHttp(req, res); return; }
        if (pathname === '/api/relay-ticket') { await handleRelayTicketHttp(req, res); return; }
      }

      if (pathname === '/api/ws-ticket') {
        // 提前拒绝分支同样先排干未读请求体，避免 Connection: close 时内核因接收缓冲区残留字节发 RST 导致客户端 ECONNRESET
        if (req.method !== 'POST') { try { req.resume(); } catch { /* ignore */ } json(res, 405, { ok: false, detail: '请使用 POST' }); return; }
        if (!canIssueWsTicket(req)) {
          try { req.resume(); } catch { /* ignore */ }
          json(res, 403, { ok: false, detail: '不允许签发 WS 凭据' });
          return;
        }
        // 本接口不使用 body 字段；清空并丢弃剩余流避免占用连接，不阻塞响应
        try { req.resume(); } catch { /* ignore */ }
        const t = issueWsTicket();
        json(res, 200, { ok: true, ticket: t.ticket, expiresAt: t.expiresAt });
        return;
      }

      if (pathname.startsWith('/api/')) {
        const body = req.method === 'POST' ? await readJson(req, 8192) : {};
        if (!body && req.method === 'POST') { json(res, 400, { ok: false, detail: '请求体不是合法 JSON' }); return; }
        if (!checkApiToken(req, body && body.token)) { json(res, 401, { ok: false, detail: '缺少或错误的 x-api-token' }); return; }

        // B1/B2 与设备撤销管理接口：仅在通过 apiToken 鉴权后、复用已解析 body（绝不二次 readJson）
        if (pathname === '/api/devices/revoke' && req.method === 'POST') {
          const r = await revokeAndRemoveDevice(String(body.deviceId || body.id || ''));
          json(res, 200, r);
          return;
        }

        if (brokerHttpEnabled && req.method === 'POST' && pathname === '/api/pair/broker/create') {
          if (!isPairHttpTransportAllowed(req)) {
            jsonFail3(res, 403, 'HTTPS_REQUIRED', '非回环管理配对必须使用 HTTPS（受信 RFC1918 私网直连管理访问除外）'); return;
          }
          if (securityDegraded) {
            jsonFail3(res, 503, 'DEGRADED_MODE', '控制器处于存储降级保护状态，暂停新配对'); return;
          }
          const rlB1 = b1AdminGuard.check(clientIpKey(req), false);
          if (!rlB1.allowed) {
            jsonFail3(res, 429, 'RATE_LIMITED', '请求过于频繁', { 'retry-after': String(Math.max(1, rlB1.retryAfterSec)) }); return;
          }
          const c = pairingBroker.createPairing({
            controllerId: localControllerId,
            deviceNameHint: body.deviceNameHint || body.name || '',
            modelHint: body.modelHint || '',
            ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
          });
          if (!c.ok) {
            if (c.errorCode === 'PAIRING_CAPACITY') jsonFail3(res, 503, 'CAPACITY_EXHAUSTED', '配对会话容量已满', { 'retry-after': '30' });
            else jsonFail3(res, 400, 'BAD_REQUEST', '创建配对失败');
            return;
          }
          json(res, 200, { ok: true, pairingId: c.pairingId, secret: c.secret, expiresAt: c.expiresAt, controllerId: c.controllerId });
          return;
        }

        if (brokerHttpEnabled && req.method === 'POST' && pathname === '/api/pair/broker/inspect') {
          const info = pairingBroker.inspectPairing(String(body.pairingId || ''));
          if (!info) { json(res, 404, { ok: false, detail: '配对请求不存在' }); return; }
          json(res, 200, { ok: true, pairing: info });
          return;
        }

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
          const r = await executeAction(action, body, 'http', body.timeoutMs);
          await auditLog.log('api.command', `${action} ok=${r.ok}`);
          const resp = {
            ok: Boolean(r.ok),
            action,
            detail: r.detail || '',
            executionStatus: r.executionStatus || (r.ok ? 'EXECUTED' : 'FAILED'),
          };
          if (r.errorCode) { resp.errorCode = r.errorCode; resp.status = r.status || r.errorCode; }
          if (r.simulated) resp.simulated = true;
          json(res, 200, resp);
          return;
        }

        if (pathname === '/api/macros' && req.method === 'GET') {
          json(res, 200, { ok: true, macros: configStore.data.macros });
          return;
        }

        if (pathname === '/api/macros/run' && req.method === 'POST') {
          const id = String(body.id || '');
          const macro = configStore.data.macros.find((x) => x.id === id);
          if (!macro) { json(res, 404, { ok: false, detail: '宏不存在' }); return; }
          if (macroRun.running) { json(res, 409, { ok: false, detail: '已有宏正在运行' }); return; }
          const result = await runMacroById(id, null);
          json(res, 200, {
            ...result,
            id,
            name: macro.name,
            steps: (macro.steps || []).length,
          });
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

        if (pathname === '/api/scenes' && req.method === 'GET') {
          json(res, 200, { ok: true, ...sceneProfileManager.getPublicState(), actions: actionEngine.listCatalog() });
          return;
        }

        if (pathname === '/api/scenes/switch' && req.method === 'POST') {
          const r = await sceneProfileManager.switchScene(body.sceneId);
          if (r.ok) broadcastSceneState();
          json(res, r.ok ? 200 : (r.errorCode === 'SCENE_NOT_FOUND' ? 404 : 400), r.ok ? { ok: true, sceneId: r.sceneId, ...r.state } : r);
          return;
        }

        if (pathname === '/api/scenes/save' && req.method === 'POST') {
          const r = await sceneProfileManager.saveProfile(body.profile || body);
          if (r.ok) broadcastSceneState();
          json(res, r.ok ? 200 : 400, r.ok ? { ok: true, sceneId: r.sceneId, profile: r.profile, state: r.state } : r);
          return;
        }

        if (pathname === '/api/scenes/reset' && req.method === 'POST') {
          const r = await sceneProfileManager.resetBuiltin(body.sceneId);
          if (r.ok) broadcastSceneState();
          json(res, r.ok ? 200 : 400, r.ok ? { ok: true, sceneId: r.sceneId, profile: r.profile, state: r.state } : r);
          return;
        }

        if (pathname === '/api/action' && req.method === 'POST') {
          const reply = await runUnifiedAction(body, { source: 'http-scene' });
          broadcastToBrowsers({ ...reply, type: 'actionStatus' });
          const { type: _t, ...httpBody } = reply;
          json(res, 200, { ok: httpBody.ok, ...httpBody });
          return;
        }

        if (pathname === '/api/token/rotate' && req.method === 'POST') {
          const next = await rotateApiToken('HTTP API');
          json(res, 200, { ok: true, apiToken: next });
          return;
        }

        json(res, 404, { ok: false, detail: '未知 API 端点' });
        return;
      }

      // 静态文件（畸形 URI 编码容错：decodeURIComponent 失败返回 400 而不是让进程崩溃）
      let rel;
      try {
        rel = decodeURIComponent(pathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('400 Bad Request');
        return;
      }
      if (rel === '/') rel = '/index.html';
      const file = path.normalize(path.join(webDir, rel));
      if (file !== webDir && !file.startsWith(webDir + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
      fs.readFile(file, (err, data) => {
        if (res.writableEnded) return;
        if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
        res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(data);
      });
    } catch (e) {
      console.warn('[http] 请求处理异常：' + (e && e.message ? e.message : e));
      json(res, 500, { ok: false, detail: '服务器内部处理异常' });
    }
  }

  /* ---------------------------- WebSocket 升级 ---------------------------- */

  function rejectUpgrade(socket, status, text) {
    try {
      const body = String(text || status);
      const head = [
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}`,
        'Connection: close',
        'Content-Type: text/plain; charset=utf-8',
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        '',
      ].join('\r\n');
      socket.end(head + body);
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  function acceptUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (!key) return false;
    const accept = crypto.createHash('sha1').update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`, '', '',
    ].join('\r\n'));
    socket.setNoDelay(true);
    return true;
  }

  function handleUpgrade(plane, req, socket, head) {
    try {
      const upgrade = String(req.headers.upgrade || '').toLowerCase();
      if (upgrade !== 'websocket') { socket.destroy(); return; }

      let url;
      try { url = new URL(req.url || '/', 'http://localhost'); } catch { rejectUpgrade(socket, 400, 'Bad Request'); return; }

      // D-07：设备面只允许 /device，/ws 在任何情况下绝不升级
      if (plane === 'device' && url.pathname !== '/device') {
        rejectUpgrade(socket, 403, 'Forbidden on device listener');
        return;
      }

      if (url.pathname === '/ws') {
        if (plane === 'device') { rejectUpgrade(socket, 403, 'Forbidden'); return; }
        // 1) Origin 校验：携带 Origin 的浏览器请求必须与 Host 同源
        if (req.headers.origin && !sameOriginHost(req, req.headers.origin)) {
          audit('ws.rejected_origin', 'origin host mismatch');
          rejectUpgrade(socket, 403, 'Origin not allowed');
          return;
        }
        // 2) 凭据校验：header apiToken 或一次性短时 ticket
        const headerOk = checkHeaderApiToken(req);
        const ticketOk = headerOk ? false : consumeWsTicket(url.searchParams.get('ticket') || '');
        if (!headerOk && !ticketOk) {
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        if (!acceptUpgrade(req, socket)) { socket.destroy(); return; }
        const client = makeClient(socket, 'browser', {
          maxMessageBytes: wsMaxMessageBytes,
          onText: onWsText,
          onClose: (c) => { connectionManager.browserClients.delete(c); },
        });
        connectionManager.browserClients.add(client);
        if (head && head.length) client.feed(head);
        return;
      }

      if (url.pathname === '/device') {
        const bearer = getHeaderToken(req); // Authorization Bearer 优先（避免 query token 进日志）
        const queryToken = url.searchParams.get('token') || '';
        const token = bearer || queryToken;
        const dev = findActiveDeviceByToken(token);
        if (!dev) {
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        if (!acceptUpgrade(req, socket)) { socket.destroy(); return; }

        const client = makeClient(socket, 'device', {
          maxMessageBytes: wsMaxMessageBytes,
          onText: onWsText,
          onClose: (c) => {
            const removed = connectionManager.removeDeviceSocket(c);
            if (removed) {
              broadcastState();
              const d = deviceRegistry.findById(c.deviceId);
              if (d) logEvent(`设备离线：${d.name}`);
            }
          },
        });
        client.sessionId = crypto.randomUUID();
        client.protocolVersion = 1;
        client.connectedVia = plane === 'device' ? 'lan-listener' : 'management-listener';

        connectionManager.addDeviceSocket(client, dev.id);
        deviceRegistry.touch(dev.id, { now: Date.now() });
        const v = stateManager.getVolumeFor(dev.id, { volume: 8, maxVolume: 15 });
        // 若本设备尚无音量缓存（刚重连 hello 之前），沿用 welcome 默认提示值
        client.sendJson({ type: 'welcome', deviceId: dev.id, name: dev.name, volume: v.volume, maxVolume: v.maxVolume, sessionId: client.sessionId });
        void configStore.save();
        broadcastState();
        logEvent(`设备上线：${dev.name}`);
        if (head && head.length) client.feed(head);
        return;
      }

      rejectUpgrade(socket, 404, 'Not Found');
    } catch (e) {
      console.warn('[ws] upgrade 异常：' + (e && e.message ? e.message : e));
      try { socket.destroy(); } catch { /* ignore */ }
    }
  }

  /* ---------------------------- 生命周期 ---------------------------- */

  const servers = [];
  let heartbeatTimer = null;
  let stopped = false;

  function listenHttp(server, port, host) {
    return new Promise((resolve, reject) => {
      const onError = (err) => { server.off('listening', onListen); reject(err); };
      const onListen = () => {
        server.off('error', onError);
        if (!httpListeningRecorded) {
          httpListeningRecorded = true;
          bootSteps.push('http_listening');
          firstListenPerfMs = performance.now();
          firstListenAtMs = Date.now();
        }
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, host);
    });
  }

  /** 内部跨进程验票 RPC server（仅 INTERNAL_BROKER_SECRET 配置时启用；必须 WAL 恢复完成后才启动监听） */
  function startInternalRpcServer() {
    if (!internalBrokerSecret) return Promise.resolve(null);
    internalRpcServer = http.createServer((req, res) => {
      void (async () => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (u.pathname !== '/internal/broker/verify-relay-ticket' || req.method !== 'POST') {
            try { req.resume(); } catch { /* ignore */ }
            json(res, 404, { ok: false, errorCode: 'NOT_FOUND' }); return;
          }
          const ip = String((req.socket && req.socket.remoteAddress) || '');
          if (!isLoopbackAddress(ip)) {
            try { req.resume(); } catch { /* ignore */ }
            json(res, 403, { ok: false, errorCode: 'FORBIDDEN' }); return;
          }
          const rl = internalRpcGuard.peek(ip);
          if (!rl.allowed) {
            try { req.resume(); } catch { /* ignore */ }
            json(res, 429, { ok: false, errorCode: 'RATE_LIMITED' }, { 'retry-after': String(Math.max(1, rl.retryAfterSec)) }); return;
          }
          const authHeader = String(req.headers.authorization || '');
          const given = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
          const okSecret = timingSafeEq(sha(given), sha(internalBrokerSecret));
          if (!okSecret) {
            const fr = internalRpcGuard.check(ip, true);
            if (!fr.allowed) { try { req.resume(); } catch { /* ignore */ } json(res, 429, { ok: false, errorCode: 'RATE_LIMITED' }, { 'retry-after': String(Math.max(1, fr.retryAfterSec)) }); return; }
            try { req.resume(); } catch { /* ignore */ }
            json(res, 401, { ok: false, errorCode: 'UNAUTHORIZED' }); return;
          }
          const okRl = internalRpcGuard.check(ip, false);
          if (!okRl.allowed) { try { req.resume(); } catch { /* ignore */ } json(res, 429, { ok: false, errorCode: 'RATE_LIMITED' }, { 'retry-after': String(Math.max(1, okRl.retryAfterSec)) }); return; }
          const body = await readJson(req, 4096);
          if (!isPlainObject(body) || typeof body.credential !== 'string' || !body.credential || typeof body.role !== 'string') {
            json(res, 400, { ok: false, errorCode: 'BAD_REQUEST' }); return;
          }
          let r;
          try {
            r = pairingBroker.verifyRelayTicket({
              credential: body.credential, role: body.role,
              deviceId: body.deviceId, controllerId: body.controllerId,
            });
          } catch {
            json(res, 500, { ok: false, errorCode: 'INTERNAL_ERROR' }); return;
          }
          // 业务接受/拒绝统一 HTTP 200；通道/鉴权故障才用 4xx/5xx
          if (r && r.ok) {
            json(res, 200, {
              ok: true, role: r.role,
              ...(r.role === 'device' ? { deviceId: r.deviceId } : {}),
              controllerId: r.controllerId,
            });
          } else {
            json(res, 200, { ok: false, errorCode: (r && r.errorCode) || 'INVALID_CREDENTIAL' });
          }
        } catch {
          json(res, 500, { ok: false, errorCode: 'INTERNAL_ERROR' });
        }
      })();
    });
    internalRpcServer.on('connection', (sock) => {
      sock.setNoDelay(true);
    });
    servers.push(internalRpcServer);
    return new Promise((resolve, reject) => {
      const onErr = (err) => { internalRpcServer.off('listening', onOk); reject(err); };
      const onOk = () => {
        internalRpcServer.off('error', onErr);
        internalRpcPort = internalRpcServer.address().port;
        resolve(internalRpcPort);
      };
      internalRpcServer.once('error', onErr);
      internalRpcServer.once('listening', onOk);
      internalRpcServer.listen(0, '127.0.0.1');
    });
  }

  function createPlaneServer(plane) {
    const server = http.createServer((req, res) => {
      handleHttp(plane, req, res).catch(() => {
        try { if (!res.writableEnded) { res.writeHead(500); res.end(); } } catch { /* ignore */ }
      });
    });
    server.on('upgrade', (req, socket, head) => handleUpgrade(plane, req, socket, head));
    servers.push(server);
    return server;
  }

  async function start() {
    if (walRestoredDone) throw new Error('shared-controller start() 不可重复调用');

    // 第 1 步（严格最前，先于任何 configStore.save / listenHttp / relayClient / 定时器）：
    // 可选测试慢恢复钩子（在 listen 之前 await）→ 同步恢复撤销 WAL
    if (typeof testFaultHooks.beforeWalRestore === 'function') {
      await testFaultHooks.beforeWalRestore();
    }
    restoreRevocationsFromDiskSync();

    // 第 2 步：首次持久化（把已同步过滤的干净 devices 镜像写回 config.json，原现有行为）
    const saved = await configStore.save();
    if (!saved) console.warn('[config] 启动初始配置写入失败（继续启动但配置持久化不可用）');

    // 新功能开启时强制持久 controllerId 落盘（写盘失败 fail-closed 抛错，绝不 listen）
    if (brokerHttpEnabled || relayEnabled) {
      await ensurePersistentControllerId();
    }

    // 内部跨进程验票 RPC：必须在 WAL 恢复之后、公共 listen 之前开放
    await startInternalRpcServer();

    if (options.wantAdb) adbBackend.refreshAdb();
    if (pairCodeEnv) console.warn('[config] 警告：已设置 PAIR_CODE 固定配对码（绕过有效期），仅限本地隔离测试使用，正式部署请勿设置');

    const mgmtPort = Number(options.port !== undefined ? options.port : 5173);
    const mgmtHost = options.host || '127.0.0.1';
    mgmtBindHost = mgmtHost;
    const mgmtServer = createPlaneServer('management');
    const mgmtAddr = await listenHttp(mgmtServer, mgmtPort, mgmtHost);
    mgmtBoundPort = mgmtAddr.port;

    let devicePort = null;
    if (options.deviceHost) {
      const deviceServer = createPlaneServer('device');
      const deviceAddr = await listenHttp(deviceServer, Number(options.devicePort || 0), options.deviceHost);
      devicePort = deviceAddr.port;
      deviceBoundPort = deviceAddr.port;
      deviceBindHost = String(options.deviceHost);
    }

    // 第 4 步：心跳、Broker sweep 与 relay-client 出站隧道全部在 WAL 恢复与本地监听完成之后启动
    heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const c of connectionManager.deviceClients.values()) {
        if (now - c.lastSeen > 45000) { c.close(); continue; }
        c.sendJson({ type: 'ping' });
      }
      for (const c of Array.from(connectionManager.browserClients)) {
        if (c.closed) { connectionManager.browserClients.delete(c); continue; }
        if (now - c.lastSeen > 45000) { c.close(); continue; }
        c.ping(); // 协议层 ping，浏览器原生栈自动回 pong，不受后台标签页 JS 节流影响
      }
    }, 15000);
    heartbeatTimer.unref?.();

    brokerSweepTimer = setInterval(() => {
      try { pairingBroker.sweep(); } catch { /* ignore */ }
    }, 30_000);
    brokerSweepTimer.unref?.();

    if (relayEnabled) {
      const getLocalRelayUrl = () => {
        const sUrl = configStore.data.settings && typeof configStore.data.settings.relayLocalUrl === 'string'
          ? configStore.data.settings.relayLocalUrl : '';
        return (sUrl || relayLocalUrlOption || '');
      };
      if (getLocalRelayUrl()) {
        relayClient = createRelayClient({
          getUrl: getLocalRelayUrl, // 电脑侧隧道只读 relayLocalUrl，与 R1 下发手机的 relayPublicUrl 完全分离
          getCredential: async () => {
            const t = pairingBroker.issueControllerTicket({ controllerId: localControllerId });
            return t && t.ok ? t.relayTicket : '';
          },
          controllerId: localControllerId,
          bridge: relayBridge,
        });
        await relayClient.start();
      }
    }

    return { port: mgmtAddr.port, devicePort };
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (brokerSweepTimer) { clearInterval(brokerSweepTimer); brokerSweepTimer = null; }
    if (revocationRetryTimer) { clearInterval(revocationRetryTimer); revocationRetryTimer = null; }
    stopAuto('服务退出', true);
    // 先停出站隧道防重连风暴，再关闭本地监听与残余连接，最后 flush config 镜像队列
    if (relayClient) { try { await relayClient.stop(); } catch { /* ignore */ } }
    for (const s of servers) {
      try { s.close(); } catch { /* ignore */ }
      try { s.closeAllConnections?.(); } catch { /* ignore */ }
    }
    for (const c of Array.from(connectionManager.browserClients)) { try { c.close(); } catch { /* ignore */ } }
    for (const c of Array.from(connectionManager.deviceClients.values())) { try { c.close(); } catch { /* ignore */ } }
    await configStore.flush();
    try { await auditLog.flush(); } catch { /* ignore */ }
  }

  /* ---------------------------- U4b Relay 隧道虚拟设备桥（接入统一撤销/存活守卫） ---------------------------- */

  function attachVirtualDevice(vClient) {
    if (!vClient || !vClient.deviceId || stopped) return;
    if (!isDeviceActive(vClient.deviceId)) {
      // 已撤销或未授权设备：绝不挂入 deviceClients，立即关闭并趁隧道在线补发 kick（3s 节流防刷）
      trySendKickThrottled(vClient.deviceId);
      try { if (typeof vClient.close === 'function') vClient.close(); } catch { /* ignore */ }
      vClient.closed = true;
      return;
    }
    connectionManager.addDeviceSocket(vClient, vClient.deviceId);
    const d = deviceRegistry.findById(vClient.deviceId);
    const v = stateManager.getVolumeFor(vClient.deviceId, { volume: 8, maxVolume: 15 });
    vClient.sendJson({ type: 'welcome', deviceId: vClient.deviceId, name: d ? d.name : 'Relay设备', volume: v.volume, maxVolume: v.maxVolume, sessionId: vClient.sessionId });
    if (d) deviceRegistry.touch(d.id, { now: Date.now() });
    broadcastState();
    logEvent(`设备上线（Relay 隧道）：${d ? d.name : vClient.deviceId}`);
  }

  function handleVirtualDeviceMessage(vClient, msg) {
    if (!vClient || !isDeviceActive(vClient.deviceId)) {
      if (vClient && vClient.deviceId) {
        trySendKickThrottled(vClient.deviceId);
        try { if (typeof vClient.close === 'function') vClient.close(); } catch { /* ignore */ }
        vClient.closed = true;
      }
      return Promise.resolve();
    }
    if (vClient.closed || !msg || typeof msg !== 'object') return Promise.resolve();
    vClient.lastSeen = Date.now(); // 虚拟客户端没有底层 socket feed，由桥显式刷新活跃时间供心跳判断
    return handleDeviceMessage(vClient, msg);
  }

  function detachVirtualDevice(vClient, reason = '') {
    if (!vClient) return;
    const removed = connectionManager.removeDeviceSocket(vClient);
    vClient.closed = true;
    if (removed) {
      broadcastState();
      const d = deviceRegistry.findById(vClient.deviceId);
      logEvent(`设备离线（Relay 隧道${reason ? '：' + String(reason).slice(0, 40) : ''}）：${d ? d.name : vClient.deviceId}`);
    }
  }

  const relayBridge = {
    attachVirtualDevice,
    handleVirtualDeviceMessage,
    detachVirtualDevice,
  };

  return {
    start,
    stop,
    publicState,
    executeAction,
    configStore,
    deviceRegistry,
    connectionManager,
    commandManager,
    sceneProfileManager,
    actionEngine,
    relayBridge,
    pairingBroker,
    revokeAndRemoveDevice,
    retryPendingRevocationsNow,
    getRevocationDiagnostics,
    isTransportSecureForBroker,
    isDirectPrivateLanCleartext,
    isPairHttpTransportAllowed,
    get relayClient() { return relayClient; },
    get localControllerId() { return localControllerId; },
    get internalRpcPort() { return internalRpcPort; },
  };
}

export { defaultMacros };
