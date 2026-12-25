/**
 * shared-controller.mjs — 本地 Node 统一门面（Shared Controller）
 * 承接原 server.mjs 的业务消息、宏、自动浏览、HTTP API 与广播逻辑；
 * 指令执行统一经 Command Manager，设备身份唯一来自 Device Registry（config.json）。
 */
import fs from 'node:fs';
import http from 'node:http';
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
import { createConnectionManager, isLoopbackAddress } from './connection-manager.mjs';
import { createCommandManager } from './command-manager.mjs';
import { createSceneProfileManager } from './scene-profile-manager.mjs';
import { createActionEngine } from './action-engine.mjs';
import { clamp } from './protocol-v1.mjs';
import { makeClient, MAX_MESSAGE_BYTES_DEFAULT } from './ws-codec.mjs';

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSharedController(options = {}) {
  const dataDir = options.dataDir || path.join(ROOT_DIR, 'data');
  const pairCodeEnv = String(options.pairCodeEnv || '').trim();
  const wsMaxMessageBytes = Math.max(1024, Number(options.wsMaxMessageBytes) || MAX_MESSAGE_BYTES_DEFAULT);
  const trustProxy = Boolean(options.trustProxy);
  const webDir = options.webDir || WEB_DIR;

  const configStore = createConfigStore({ dataDir });
  configStore.load();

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
  let macroRun = { running: false, id: null, name: '', index: 0, total: 0 };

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

  /* ---------------------------- 广播与日志 ---------------------------- */

  function broadcastToBrowsers(obj) {
    if (stopped) return;
    for (const c of Array.from(connectionManager.browserClients)) {
      if (c.closed) { connectionManager.browserClients.delete(c); continue; }
      c.sendJson(obj);
    }
  }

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
      publicUrl: cfg.settings.publicUrl || '',
      apiToken: cfg.apiToken,
      macros: cfg.macros,
      routine: routinePublic(),
    };
  }

  function broadcastState() { broadcastToBrowsers({ type: 'state', ...publicState() }); }

  function routinePublic() {
    return {
      auto: { running: auto.running, count: auto.count, intervalMs: auto.intervalMs, jitterPct: auto.jitterPct, likeEvery: auto.likeEvery, likes: auto.likes },
      macro: { running: macroRun.running, id: macroRun.id, name: macroRun.name, index: macroRun.index, total: macroRun.total },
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
    macroRun = { running: true, id: macro.id, name: macro.name, index: 0, total: macro.steps.length };
    broadcastRoutine();
    logEvent(`运行宏：${macro.name}（${macro.steps.length} 步）`);
    let okSteps = 0;
    let failedSteps = 0;
    let allSimulated = true;
    for (let i = 0; i < macro.steps.length; i++) {
      macroRun.index = i;
      broadcastRoutine();
      const st = macro.steps[i];
      const payload = { ...st };
      delete payload.waitMs;
      const r = await executeAction(st.action, payload, 'macro');
      if (!r.ok) {
        failedSteps += 1;
        logEvent(`宏「${macro.name}」第 ${i + 1} 步失败：${r.detail || '未知原因'}`, 'error');
      } else {
        okSteps += 1;
      }
      if (!r.simulated) allSimulated = false;
      if (st.waitMs > 0) await sleep(st.waitMs);
    }
    macroRun = { running: false, id: null, name: '', index: 0, total: 0 };
    broadcastRoutine();
    // 保留原有「宏完成」事件文案与宏状态复位行为（兼容旧 UI 与测试），详细成败通过返回值如实汇总
    logEvent(`宏完成：${macro.name}`);
    const ok = failedSteps === 0;
    const detail = ok
      ? `动作序列「${macro.name}」执行完成（${okSteps}/${macro.steps.length} 步成功）${allSimulated ? '（演示模式模拟结果）' : ''}`
      : `动作序列「${macro.name}」${okSteps} 步成功、${failedSteps} 步失败（未自动重试）`;
    return { ok, detail, name: macro.name, okSteps, failedSteps, totalSteps: macro.steps.length, simulated: allSimulated };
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
        const removed = deviceRegistry.remove(msg.id);
        if (!removed) return;
        await configStore.save();
        const c = connectionManager.deviceClients.get(removed.id);
        if (c) { c.sendJson({ type: 'error', detail: 'device_removed' }); c.close(); }
        broadcastState();
        logEvent(`已移除设备：${removed.name}`);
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
      case 'saveMacro': {
        const incoming = msg.macro || {};
        const id = String(incoming.id || '');
        const existing = config.macros.find((x) => x.id === id);
        if (existing && !existing.builtin) {
          const clean = sanitizeMacro(incoming, existing.id);
          if (!clean) { logEvent('保存宏失败：没有有效步骤', 'error'); return; }
          Object.assign(existing, clean);
          await configStore.save();
          broadcastToBrowsers({ type: 'macros', macros: config.macros });
          broadcastState();
          logEvent(`宏已更新：${existing.name}`);
          if (msg.run) await runMacroById(existing.id, client);
        } else {
          const clean = sanitizeMacro(incoming, 'm_' + rand(3));
          if (!clean) { logEvent('保存宏失败：没有有效步骤', 'error'); return; }
          config.macros.push(clean);
          await configStore.save();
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

  function json(res, status, obj) {
    try {
      if (res.writableEnded) return;
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    } catch { /* 连接已断开 */ }
  }

  function readJson(req, limit = 8192) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { resolve(null); try { req.destroy(); } catch { /* ignore */ } return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(null); }
      });
      req.on('error', () => resolve(null));
      req.on('close', () => resolve(null));
    });
  }

  function clientIpKey(req) {
    if (trustProxy) {
      const xri = String(req.headers['x-real-ip'] || '').trim();
      if (xri) return xri.slice(0, 64);
    }
    return String(req.socket && req.socket.remoteAddress || '');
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
      // D-07：设备面监听硬白名单，任何管理路由（包括 /api/command 带有效 token）一律拒绝
      if (plane === 'device') {
        if (pathname === '/health' && req.method === 'GET') { json(res, 200, { ok: true }); return; }
        if (pathname === '/api/pair' && req.method === 'POST') { await handlePairHttp(req, res); return; }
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

      if (pathname === '/api/ws-ticket') {
        if (req.method !== 'POST') { json(res, 405, { ok: false, detail: '请使用 POST' }); return; }
        if (!canIssueWsTicket(req)) {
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
        const dev = deviceRegistry.findByToken(token);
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
      const onListen = () => { server.off('error', onError); resolve(server.address()); };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, host);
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
    // 首次持久化在 listen 前完成，保证 PF_READY 输出后 config.json 一定存在可读
    const saved = await configStore.save();
    if (!saved) console.warn('[config] 启动初始配置写入失败（继续启动但配置持久化不可用）');

    if (options.wantAdb) adbBackend.refreshAdb();
    if (pairCodeEnv) console.warn('[config] 警告：已设置 PAIR_CODE 固定配对码（绕过有效期），仅限本地隔离测试使用，正式部署请勿设置');

    const mgmtPort = Number(options.port !== undefined ? options.port : 5173);
    const mgmtHost = options.host || '127.0.0.1';
    const mgmtServer = createPlaneServer('management');
    const mgmtAddr = await listenHttp(mgmtServer, mgmtPort, mgmtHost);

    let devicePort = null;
    if (options.deviceHost) {
      const deviceServer = createPlaneServer('device');
      const deviceAddr = await listenHttp(deviceServer, Number(options.devicePort || 0), options.deviceHost);
      devicePort = deviceAddr.port;
    }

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

    return { port: mgmtAddr.port, devicePort };
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    stopAuto('服务退出', true);
    for (const s of servers) {
      try { s.close(); } catch { /* ignore */ }
      try { s.closeAllConnections?.(); } catch { /* ignore */ }
    }
    for (const c of Array.from(connectionManager.browserClients)) { try { c.close(); } catch { /* ignore */ } }
    for (const c of Array.from(connectionManager.deviceClients.values())) { try { c.close(); } catch { /* ignore */ } }
    await configStore.flush();
  }

  /* ---------------------------- U4b Relay 隧道虚拟设备桥（纯附加，不改直连路径） ---------------------------- */

  function attachVirtualDevice(vClient) {
    if (!vClient || !vClient.deviceId || stopped) return;
    connectionManager.addDeviceSocket(vClient, vClient.deviceId);
    const d = deviceRegistry.findById(vClient.deviceId);
    const v = stateManager.getVolumeFor(vClient.deviceId, { volume: 8, maxVolume: 15 });
    vClient.sendJson({ type: 'welcome', deviceId: vClient.deviceId, name: d ? d.name : 'Relay设备', volume: v.volume, maxVolume: v.maxVolume, sessionId: vClient.sessionId });
    if (d) deviceRegistry.touch(d.id, { now: Date.now() });
    broadcastState();
    logEvent(`设备上线（Relay 隧道）：${d ? d.name : vClient.deviceId}`);
  }

  function handleVirtualDeviceMessage(vClient, msg) {
    if (!vClient || vClient.closed || !msg || typeof msg !== 'object') return Promise.resolve();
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
  };
}

export { defaultMacros };
