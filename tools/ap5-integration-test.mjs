#!/usr/bin/env node
/**
 * ap5-integration-test.mjs — 阶段5：U4a 配对 Broker + U4b Relay + U3 媒体会话 + 6位码直连旧功能 跨模块集成测试
 *
 * 真实组件：shared-controller（含 CommandManager / ActionEngine / SceneProfileManager / ConnectionManager）、
 *           Pairing Broker、锁定 ws@8.23.4 的 Relay Server、零依赖 relay-client。
 * 模拟部分：手机端 WebSocket 对端（协议与真机一致；内部行为模型模拟 DedupeCore 去重与 MediaSessionEngine 决策）。
 * 环境：全程 127.0.0.1 + PORT=0 随机端口 + 临时 DATA_DIR，绝不连接 5173/VPS/FRP/真机。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSharedController } from '../src/shared-controller.mjs';
import { createPairingBroker } from '../src/pairing-broker.mjs';
import { createRelayServer } from '../relay/relay-server.mjs';
import { createRelayClient } from '../src/relay-client.mjs';
import { sleep } from './test-helpers.mjs';

const SIX_FALLBACK = '314159';
const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const closers = [];
async function cleanupAll() {
  for (const fn of closers.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } }
}
async function waitFor(fn, timeout = 4000, step = 25) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleep(step);
  }
  return Boolean(fn());
}

/** 模拟 Android 手机行为模型：commandId 去重执行副作用计数 + M1 媒体会话决策 + 单次吞 ACK */
function makeSimPhoneModel() {
  return {
    authorized: false,
    sessions: [],
    effectCount: 0,
    dedupeCache: new Map(),
    swallowNextAck: false,
    log: [],
  };
}

function attachPhoneBehavior(ws, model) {
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'ping') { try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ } return; }
    if (m.type !== 'cmd') return;

    const cid = m.commandId || '';
    let result = cid ? model.dedupeCache.get(cid) : null;
    if (!result) {
      model.effectCount += 1;
      const act = m.action;
      const mediaSet = new Set(['MEDIA_PLAY_PAUSE', 'MEDIA_NEXT', 'MEDIA_PREVIOUS', 'MEDIA_SEEK_FORWARD', 'MEDIA_SEEK_BACKWARD']);
      if (mediaSet.has(act)) {
        if (!model.authorized) {
          result = { ok: false, detail: 'sim-M1: 未开启通知使用权', executionStatus: 'FAILED', errorCode: 'PERMISSION_REQUIRED' };
        } else {
          const pkgFilter = m.packageName || (m.parameters && m.parameters.packageName) || '';
          const cands = pkgFilter ? model.sessions.filter((s) => s.packageName === pkgFilter) : model.sessions;
          if (!cands.length) result = { ok: false, detail: 'sim-M1: 无活跃会话', executionStatus: 'FAILED', errorCode: 'NO_ACTIVE_SESSION' };
          else {
            const playing = cands.filter((s) => s.isPlaying);
            const chosen = cands.length === 1 ? cands[0] : (playing.length === 1 ? playing[0] : null);
            if (!chosen) result = { ok: false, detail: 'sim-M1: 多会话歧义拒绝盲选', executionStatus: 'FAILED', errorCode: 'AMBIGUOUS_SESSION' };
            else result = { ok: true, detail: `sim-M1: ${chosen.packageName} 已投递 ${act}`, executionStatus: 'EXECUTED', errorCode: null };
          }
        }
      } else {
        result = { ok: true, detail: `sim-effect-${act}-done`, executionStatus: 'EXECUTED', errorCode: null };
      }
      if (cid) model.dedupeCache.set(cid, result);
    } else {
      model.log.push(`dedup-replay:${m.id}`);
    }

    if (model.swallowNextAck) { model.swallowNextAck = false; return; } // 只吞一次 ACK，模拟网络丢包
    setTimeout(() => {
      try {
        ws.send(JSON.stringify({
          type: 'ack', id: m.id, ok: result.ok, detail: result.detail, executionStatus: result.executionStatus,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(m.commandId ? { commandId: m.commandId } : {}),
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
        }));
      } catch { /* ignore */ }
    }, 10);
  });
}

function makeTrackedPeer(url) {
  const ws = new WebSocket(url);
  const received = [];
  const queue = [];
  const waiters = [];
  const closeWaiters = [];
  let closeInfo = null;
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    received.push(m);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); }
    else queue.push(m);
  });
  ws.addEventListener('close', (ev) => {
    closeInfo = { code: ev.code, reason: ev.reason };
    for (const fn of closeWaiters.splice(0)) fn(closeInfo);
  });
  return {
    ws, received,
    opened: new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); }),
    send: (obj) => { try { ws.send(JSON.stringify(obj)); return true; } catch { return false; } },
    wait: (pred, timeout = 4000) => new Promise((res, rej) => {
      const i = queue.findIndex(pred);
      if (i >= 0) return res(queue.splice(i, 1)[0]);
      const w = { pred, resolve: res };
      w.timer = setTimeout(() => rej(new Error('peer wait timeout')), timeout);
      waiters.push(w);
    }),
    waitClose: (timeout = 3000) => new Promise((res) => {
      if (closeInfo) return res(closeInfo);
      const t = setTimeout(() => res(null), timeout);
      closeWaiters.push((info) => { clearTimeout(t); res(info); });
    }),
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ap5-int-'));
  const app = createSharedController({ dataDir, pairCodeEnv: SIX_FALLBACK, port: 0, host: '127.0.0.1', wantAdb: false });
  const { port: startedPort } = await app.start();
  closers.push(() => app.stop());
  const httpBase = `http://127.0.0.1:${startedPort}`;

  const broker = createPairingBroker({ configStore: app.configStore, deviceRegistry: app.deviceRegistry, tokenDeliveryMode: 'plain-https' });

  const relayVerifier = (m) => {
    // 允许测试内为已配对设备重签一次性重连票据（模拟生产由 Broker 签发新 relayTicket）
    const c = String(m.credential || '');
    if (c.startsWith('reconn-device-') && m.role === 'device') {
      return { ok: true, role: 'device', deviceId: m.deviceId || '', controllerId: m.controllerId || 'ctrl-e2e-main' };
    }
    return broker.verifyRelayTicket({ credential: c, role: m.role, deviceId: m.deviceId, controllerId: m.controllerId });
  };

  let activeRelay = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: relayVerifier });
  await activeRelay.start();
  closers.push(() => activeRelay.close());
  let relayUrl = `ws://127.0.0.1:${activeRelay.port}/relay`;
  const ctrlId = 'ctrl-e2e-main';

  const relayClient = createRelayClient({
    getUrl: () => relayUrl,
    getCredential: async () => {
      // 每次连接都向 Broker 申请新的单次票据；若 Relay 重启后内部映射兼容则也可用测试重签票据
      return broker.issueControllerTicket({ controllerId: ctrlId }).relayTicket;
    },
    controllerId: ctrlId,
    bridge: app.relayBridge,
    reconnectBaseMs: 70,
    reconnectMaxMs: 200,
  });
  closers.push(() => relayClient.stop());
  await relayClient.start();

  /* ---------- 1. 一次性配对全流程 ---------- */
  const createP = broker.createPairing({ controllerId: ctrlId, deviceNameHint: '跨模块测试手机' });
  const phoneNonce = 'nonce-cross-module-abcdef123456';

  const unconfirmed = await broker.confirmPairingOnDevice({ pairingId: createP.pairingId, secret: createP.secret, deviceNonce: phoneNonce, approved: true });
  check('未在手机端发起绑定与确认就请求配对被拒绝，不产生任何注册设备',
    !unconfirmed.ok && app.deviceRegistry.list().length === 0);

  const wrongBegin = broker.beginPairingOnDevice({ pairingId: createP.pairingId, secret: 'evil-secret-000000000000', deviceNonce: phoneNonce });
  check('错误 secret 拒绝 begin，配对仍保留有效', !wrongBegin.ok && wrongBegin.errorCode === 'PAIRING_SECRET_MISMATCH');

  const beginOk = broker.beginPairingOnDevice({ pairingId: createP.pairingId, secret: createP.secret, deviceNonce: phoneNonce, deviceName: '跨模块测试手机', model: 'Cross-P' });
  check('正确 secret + deviceNonce 完成设备身份绑定进入待确认', beginOk.ok && beginOk.status === 'AWAITING_DEVICE_CONFIRM');

  const crossConfirm = await broker.confirmPairingOnDevice({ pairingId: createP.pairingId, secret: createP.secret, deviceNonce: 'nonce-attacker-different-99', approved: true });
  check('非绑定 deviceNonce 冒领确认被拒绝（DEVICE_BINDING_MISMATCH）', !crossConfirm.ok && crossConfirm.errorCode === 'DEVICE_BINDING_MISMATCH');

  const paired = await broker.confirmPairingOnDevice({ pairingId: createP.pairingId, secret: createP.secret, deviceNonce: phoneNonce, approved: true });
  check('手机明确确认后签发 deviceId / deviceToken / 短时 relayTicket，本地只存 token 哈希',
    paired.ok && /^pfd_/.test(paired.token) && /^rt_/.test(paired.relayTicket) && Boolean(app.deviceRegistry.findByToken(paired.token)));

  const replayPair = await broker.confirmPairingOnDevice({ pairingId: createP.pairingId, secret: createP.secret, deviceNonce: phoneNonce, approved: true });
  check('pairingId 重复消费返回 PAIRING_ALREADY_CONSUMED，不重复创建设备也不带 token',
    replayPair.errorCode === 'PAIRING_ALREADY_CONSUMED' && !('token' in replayPair) && app.deviceRegistry.list().length === 1);

  // 长期 deviceToken 不能当 Relay 票据用
  const ltPeer = makeTrackedPeer(relayUrl);
  await ltPeer.opened;
  ltPeer.send({ type: 'relay_auth', role: 'device', credential: paired.token, deviceId: paired.deviceId });
  const ltAuth = await ltPeer.wait((m) => m.type === 'relay_auth_result');
  ltPeer.close();
  check('长期 deviceToken（pfd_）不能冒充 Relay 票据连接 Relay（INVALID_CREDENTIAL）',
    !ltAuth.ok && ltAuth.errorCode === 'INVALID_CREDENTIAL');

  /* ---------- 2. Relay 上线 + 跨模块媒体/手势指令 ---------- */
  const model = makeSimPhoneModel();
  const phone1 = makeTrackedPeer(relayUrl);
  phone1.opened.catch(() => {});
  attachPhoneBehavior(phone1.ws, model);
  await phone1.opened;
  phone1.send({ type: 'relay_auth', role: 'device', credential: paired.relayTicket, deviceId: paired.deviceId });
  await phone1.wait((m) => m.type === 'relay_auth_result' && m.ok);
  phone1.send({
    type: 'hello', protocolVersion: 2, clientVersion: '0.3.0-u3', model: 'Cross-P',
    volume: 6, maxVolume: 15, capabilities: ['dedupe', 'executionStatus', 'mediaSession'], mediaSessionAuthorized: false,
  });
  closers.push(() => phone1.close());
  const phone1Ready = await waitFor(() => app.connectionManager.deviceClients.get(paired.deviceId)?.protocolVersion === 2);

  check('模拟手机持一次性 relayTicket 经 Relay 上线并被本地锁定为目标（虚拟设备 protocolVersion=2）',
    phone1Ready && app.connectionManager.lockedDeviceId === paired.deviceId && phone1.received.some((m) => m.type === 'welcome'));

  const rSv = await app.actionEngine.execute({ action: 'SWIPE_UP', sceneId: 'short-video', source: 'button' });
  check('场景引擎 SWIPE_UP 跨 Relay 下发并返回 EXECUTED（routeKind=device，非 Mock，副作用计数=1）',
    rSv.ok && rSv.executionStatus === 'EXECUTED' && rSv.routeKind === 'device' && model.effectCount === 1);

  model.authorized = false;
  const rPerm = await app.actionEngine.execute({ action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
  check('手机未授权通知使用权时，媒体动作跨 Relay 往返如实返回 PERMISSION_REQUIRED 且 0 点屏指令',
    !rPerm.ok && rPerm.errorCode === 'PERMISSION_REQUIRED' && phone1.received.filter((m) => m.type === 'cmd' && m.action === 'tap').length === 0);

  model.authorized = true;
  model.sessions = [{ packageName: 'com.music.x', isPlaying: false }, { packageName: 'com.pod.y', isPlaying: false }];
  const rAmb = await app.actionEngine.execute({ action: 'MEDIA_PREVIOUS', sceneId: 'music' });
  const rAmbOk = await app.actionEngine.execute({ action: 'MEDIA_PREVIOUS', sceneId: 'music', params: { packageName: 'com.music.x' } });
  check('多会话歧义经 Relay 返回 AMBIGUOUS_SESSION；带 packageName 消歧后返回目标会话 EXECUTED',
    rAmb.errorCode === 'AMBIGUOUS_SESSION' && rAmbOk.ok && rAmbOk.detail.includes('com.music.x'));

  /* ---------- 3. ACK 丢失不重发 vs 链路重复帧去重 ---------- */
  model.swallowNextAck = true;
  const effBeforeLoss = model.effectCount;
  const t0 = Date.now();
  const rLost = await app.actionEngine.execute({ action: 'SWIPE_UP', sceneId: 'short-video', timeoutMs: 400, source: 'test-loss' });
  const elapsed = Date.now() - t0;
  await sleep(150);
  check('ACK 被吞：桌面等真实超时返回 UNKNOWN 且不盲目重发，模拟手机实际副作用只发生 1 次（effectCount 仅 +1）',
    !rLost.ok && rLost.executionStatus === 'UNKNOWN' && elapsed >= 350 && model.effectCount === effBeforeLoss + 1,
    `status=${rLost.executionStatus}, delta=${model.effectCount - effBeforeLoss}`);

  const effBeforeDup = model.effectCount;
  const dupFrame = {
    type: 'cmd', id: 99991, action: 'swipe', dir: 'up',
    commandId: 'cmd-network-dup-1', sessionId: phone1.received.find((m) => m.type === 'welcome')?.sessionId || 'sid',
    sequence: 77, protocolVersion: 2, clientVersion: 'test', deviceId: paired.deviceId,
    timestamp: Date.now(), expiresAt: Date.now() + 30_000, parameters: { dir: 'up' },
  };
  // 模拟链路把同一 commandId 的帧重复投递给手机两次（直接调模型处理器等效于底层重复收到）
  phone1.ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(dupFrame) }));
  phone1.ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(dupFrame) }));
  await sleep(80);
  check('网络重复投递同一 commandId 帧：模拟手机 commandId 去重模型只执行 1 次副作用（重放仅回缓存结果）',
    model.effectCount === effBeforeDup + 1 && model.log.some((l) => l.startsWith('dedup-replay:99991')));

  /* ---------- 4. 6 位数字兜底码 /api/pair + 本地 /device 直连 与 Relay 双通道并存 ---------- */
  const sixPairRes = await fetch(httpBase + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: SIX_FALLBACK, name: '六位码直连机', model: 'DirectV1' }),
  });
  const sixJson = await sixPairRes.json();
  const wrongSixRes = await fetch(httpBase + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '000000', name: '错码机' }),
  });
  check('同一实例上 6 位数字兜底码 /api/pair 可用（正确码成功、错误码 403），与 Broker 路径互不干扰',
    sixPairRes.status === 200 && sixJson.ok === true && wrongSixRes.status === 403);

  const directPeer = makeTrackedPeer(`ws://127.0.0.1:${startedPort}/device?token=${encodeURIComponent(sixJson.token)}`);
  const directCmds = [];
  directPeer.ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'cmd') {
      directCmds.push(m);
      directPeer.send({ type: 'ack', id: m.id, ok: true, detail: 'direct-v1-ack' });
    } else if (m.type === 'ping') directPeer.send({ type: 'pong' });
  });
  await directPeer.opened;
  directPeer.send({ type: 'hello', model: 'DirectV1', volume: 5, maxVolume: 15 });
  closers.push(() => directPeer.close());
  await waitFor(() => Boolean(app.connectionManager.deviceClients.get(sixJson.deviceId)));

  check('双通道并存：Relay 隧道手机与本地 6 位码直连手机同时在线，新直连上线不抢占当前锁定目标',
    Boolean(app.connectionManager.deviceClients.get(paired.deviceId)) && Boolean(app.connectionManager.deviceClients.get(sixJson.deviceId))
    && app.connectionManager.lockedDeviceId === paired.deviceId);

  app.connectionManager.selectDevice(sixJson.deviceId);
  const rDirect = await app.actionEngine.execute({ action: 'SWIPE_UP', sceneId: 'short-video', source: 'direct-test' });
  app.connectionManager.selectDevice(paired.deviceId);
  const rRelayAgain = await app.actionEngine.execute({ action: 'SWIPE_DOWN', sceneId: 'short-video', source: 'relay-test' });
  check('在直连设备与 Relay 设备间切换目标后路由精确分流：直连走 /device，Relay 走隧道',
    rDirect.ok && rDirect.detail === 'direct-v1-ack' && rDirect.targetDeviceId === sixJson.deviceId
    && rRelayAgain.ok && rRelayAgain.targetDeviceId === paired.deviceId);

  // 直连设备旧指令也不受媒体动作开关影响：旧版纯 V1 帧（无 commandId）直连形状验证（device-test 主回归亦覆盖）

  /* ---------- 5. 锁定目标离线媒体返回 OFFLINE + Relay 重启恢复后旧指令 0 重发 ---------- */
  phone1.close();
  await waitFor(() => {
    const c = app.connectionManager.deviceClients.get(paired.deviceId);
    return !c || c.closed;
  });
  app.connectionManager.selectDevice(paired.deviceId); // 保持锁定在 Relay 手机（若 selectDevice 离线会失败，先直接设置锁定不变——lockedDeviceId 本来就是 paired）
  const mOff = await app.actionEngine.execute({ action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
  check('锁定 Relay 手机离线后，媒体动作返回 OFFLINE/FAILED（不降级 Mock 或点屏）',
    !mOff.ok && mOff.errorCode === 'OFFLINE' && mOff.executionStatus === 'FAILED');

  // 重启本地 Relay（新随机端口），故意让手机先在新 Relay 上线并发 hello + 一条过期 ack（此时控制器隧道处于停止状态），
  // 再启动 relay-client 自动重连：既覆盖“控制器离线期间手机 hello 被实时丢弃”的真实时序，又验证过期 ACK 不补投、旧指令 0 重发。
  const cmdsBeforeRelayRestart = model.effectCount;
  const oldRelayPort = activeRelay.port;
  await relayClient.stop();
  const controllerStoppedCleanly = !relayClient.connected && relayClient.virtualDeviceCount === 0;
  await activeRelay.close();
  activeRelay = createRelayServer({ host: '127.0.0.1', port: 0, verifyAuth: relayVerifier });
  await activeRelay.start();
  closers.push(() => activeRelay.close());
  relayUrl = `ws://127.0.0.1:${activeRelay.port}/relay`;

  const phone1Re = makeTrackedPeer(relayUrl);
  const phone1ReCmds = [];
  phone1Re.ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.type === 'cmd') phone1ReCmds.push(m);
  });
  attachPhoneBehavior(phone1Re.ws, model);
  await phone1Re.opened;
  phone1Re.send({ type: 'relay_auth', role: 'device', credential: 'reconn-device-' + Math.random().toString(36).slice(2), deviceId: paired.deviceId });
  const reAuth = await phone1Re.wait((m) => m.type === 'relay_auth_result' && m.ok);
  phone1Re.send({ type: 'hello', protocolVersion: 2, clientVersion: '0.3.0-u3-re', model: 'Cross-P', capabilities: ['dedupe', 'mediaSession'], maxVolume: 15 });
  phone1Re.send({ type: 'ack', id: 888888, ok: true, detail: 'stale-ack-before-controller-reattach', commandId: 'cmd-stale-before-restart' });
  await sleep(120);
  const phoneOnlineBeforeController = reAuth.ok === true && phone1Re.ws.readyState === WebSocket.OPEN && !relayClient.connected;

  await relayClient.start();
  const reconnectedOnNewPort = await waitFor(() => {
    return relayClient.connected && relayClient.relaySessionId && phone1Re.ws.readyState === WebSocket.OPEN;
  }, 5000);
  const virtualMetaRestored = await waitFor(() => {
    const c = app.connectionManager.deviceClients.get(paired.deviceId);
    return Boolean(c && !c.closed && c.protocolVersion === 2 && Array.isArray(c.capabilities) && c.capabilities.includes('mediaSession'));
  }, 5000);

  check('本地 Relay 在新随机端口重启，且手机先于控制器上线并发 hello：relay-client 重连后自动同步会话握手元数据恢复 protocolVersion=2 与 mediaSession 能力（无超时静默放行）',
    activeRelay.port !== oldRelayPort && controllerStoppedCleanly && phoneOnlineBeforeController
    && reconnectedOnNewPort && virtualMetaRestored);

  model.authorized = true;
  model.sessions = [{ packageName: 'com.music.x', isPlaying: true }];
  const rAfterRestart = await app.actionEngine.execute({ action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
  check('Relay 重启与双方重连后：旧在途指令与控制器离线期过期 ACK 0 重发/0 补投，新媒体指令恢复经新 Relay 下发并返回 EXECUTED',
    rAfterRestart.ok && rAfterRestart.detail.includes('com.music.x')
    && model.effectCount === cmdsBeforeRelayRestart + 1 && phone1ReCmds.length === 1
    && phone1ReCmds[0].commandId !== 'cmd-stale-before-restart' && phone1ReCmds[0].id !== 888888,
    `effDelta=${model.effectCount - cmdsBeforeRelayRestart}, reCmds=${phone1ReCmds.length}, status=${rAfterRestart.executionStatus}, code=${rAfterRestart.errorCode || 'none'}`);

  /* ---------- 6. 落盘审计与 config 零泄露检查 ---------- */
  await sleep(300);
  const auditPath = path.join(dataDir, 'audit.jsonl');
  const auditText = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
  const cfgText = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  const auditSecrets = [createP.secret, paired.token, sixJson.token, paired.relayTicket, app.configStore.data.apiToken].filter(Boolean);
  const cfgForbiddenSecrets = [createP.secret, paired.token, sixJson.token, paired.relayTicket].filter(Boolean);
  const leakAudit = auditSecrets.filter((s) => auditText.includes(s));
  const leakCfg = cfgForbiddenSecrets.filter((s) => cfgText.includes(s));
  check('安全收尾：落盘 audit.jsonl 零泄露（含 apiToken 也不落审计）；config.json 只存设备 token 哈希，不含明文设备 token/secret/relayTicket',
    leakAudit.length === 0 && leakCfg.length === 0
    && !cfgText.includes(createP.secret) && cfgText.includes(app.configStore.data.apiToken), // apiToken 按既有本地管理设计存于本机 config.json
    `leakAudit=${leakAudit.length}, leakCfg=${leakCfg.length}`);

  await cleanupAll();
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

const timer = setTimeout(async () => { console.error('ap5-integration 总超时'); await cleanupAll(); process.exit(1); }, 90000);
timer.unref?.();
main().catch(async (e) => { console.error('ap5-integration 异常：', e && e.stack ? e.stack : e); await cleanupAll(); process.exit(1); });
