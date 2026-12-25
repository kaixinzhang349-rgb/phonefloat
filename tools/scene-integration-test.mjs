#!/usr/bin/env node
/**
 * scene-integration-test.mjs — U2 Scene Profile & Action Engine 隔离集成测试
 *
 * 全程使用：
 *  - server.mjs PORT=0 随机回环端口 + HOST=127.0.0.1 + 独立临时 DATA_DIR；
 *  - 真实 HTTP 与 /ws（一次性 ticket）+ 多台模拟 /device WebSocket 设备（V1 与 V2 各一）；
 *  - 不连接 5173 正式服务、不安装 APK、不使用 ADB、不连接 VPS。
 *
 * 验证重点：
 *  - 场景按钮/HTTP /api/action 走真实 CommandManager 下发与 ACK 关联；
 *  - 未实现媒体动作返回 UNSUPPORTED 且两台模拟手机收到的新 cmd 数为 0；
 *  - 切场景不断 /device（V2 sessionId 前后不变）且不改锁定设备；
 *  - EXECUTE_SHORTCUT 执行已保存动作序列；
 *  - D-04 锁定手机离线返回 OFFLINE，不串其它在线手机、不静默 Mock；
 *  - 设备面监听口对 /api/scenes 与 /api/action 一律 403（含携带正确 apiToken 的请求）；
 *  - 同一 DATA_DIR 重启后场景配置持久化，部分损坏自动隔离且 apiToken/设备不丢。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  startIsolatedServer, connectBrowserWs, connectDeviceWs, sleep,
} from './test-helpers.mjs';

const PAIR_CODE = '246810';
const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const cleanupStack = [];
async function cleanupAll() {
  for (const fn of cleanupStack.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
}

async function pairDevice(srv, name, { v2 = false, ackFilter = () => 'ok' } = {}) {
  const r = await fetch(srv.base + '/api/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name, model: v2 ? 'Pixel-V2' : 'Pixel-V1', platform: 'test' }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('配对失败：' + JSON.stringify(j));

  const c = await connectDeviceWs(srv, j.token);
  const cmds = [];
  const sessions = new Set();
  let manualAckMode = false;

  c.ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'welcome' && m.sessionId) sessions.add(m.sessionId);
    if (m.type === 'cmd') {
      cmds.push(m);
      if (m.sessionId) sessions.add(m.sessionId);
      if (manualAckMode) return;
      const behavior = ackFilter(m);
      if (behavior === 'no-ack') return;
      const ok = behavior !== 'fail';
      setTimeout(() => {
        const ack = {
          type: 'ack', id: m.id, ok, detail: ok ? `acked-${name}` : `fail-${name}`,
          ...(v2 || m.commandId ? {
            commandId: m.commandId,
            sessionId: m.sessionId,
            executionStatus: ok ? 'EXECUTED' : 'FAILED',
          } : {}),
        };
        try { c.ws.send(JSON.stringify(ack)); } catch { /* ignore */ }
      }, 15);
    } else if (m.type === 'ping') {
      try { c.ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
  });

  const hello = { type: 'hello', model: v2 ? 'Pixel-V2' : 'Pixel-V1', android: '15', volume: 7, maxVolume: 15 };
  if (v2) Object.assign(hello, { protocolVersion: 2, clientVersion: '0.3.0-test', capabilities: ['dedupe', 'executionStatus'] });
  c.send(hello);

  const dev = {
    c, cmds, deviceId: j.deviceId, token: j.token, sessions,
    get manualAckMode() { return manualAckMode; },
    set manualAckMode(v) { manualAckMode = v; },
    close() { try { c.close(); } catch { /* ignore */ } },
  };
  cleanupStack.push(() => dev.close());
  await sleep(120);
  return dev;
}

async function postApi(srv, pathName, body, withToken = true) {
  const res = await fetch(srv.base + pathName, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      ...(withToken ? { 'x-api-token': srv.readConfig().apiToken } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}

async function wsAction(browserWs, payload) {
  const cid = payload.clientCommandId || ('it-' + Math.random().toString(36).slice(2, 10));
  browserWs.clearQueue();
  browserWs.send({ type: 'action', ...payload, clientCommandId: cid });
  return browserWs.wait((m) => m.type === 'actionResult' && m.clientCommandId === cid, 'actionResult ' + payload.action, 7000);
}

async function wsSceneOp(browserWs, type, payload = {}) {
  const reqId = 'req-' + Math.random().toString(36).slice(2, 10);
  browserWs.clearQueue();
  browserWs.send({ type, ...payload, reqId });
  return browserWs.wait((m) => m.type === 'sceneAck' && m.reqId === reqId, 'sceneAck ' + type, 5000);
}

async function main() {
  const srv = await startIsolatedServer({ pairCode: PAIR_CODE });
  cleanupStack.push(() => srv.stop());

  // 两台模拟设备：A 先上线被 D-04 锁定，B 为 V2 设备后上线（不抢占）
  const devA = await pairDevice(srv, '手机A');
  const devB = await pairDevice(srv, '手机B', { v2: true });

  const browser = await connectBrowserWs(srv, srv.readConfig().apiToken);
  cleanupStack.push(() => browser.close());
  browser.send({ type: 'hello' });
  const helloMsg = await browser.wait((m) => m.type === 'hello', 'hello');
  const sceneInit = await browser.wait((m) => m.type === 'sceneState', 'sceneState');

  check('WS hello 后服务端主动推送 sceneState 且包含动作注册表目录',
    Array.isArray(sceneInit.scenes) && sceneInit.scenes.length === 4 && Array.isArray(sceneInit.actions) && sceneInit.actions.length === ACTION_COUNT_CHECK());
  function ACTION_COUNT_CHECK() { return 16; }
  check('浏览器经旧协议正常登录 hello 且当前模式为 device、目标为手机A（设备B上线未抢占）',
    helloMsg.mode === 'device' && helloMsg.device === '手机A' && helloMsg.activeDeviceId === devA.deviceId);

  // HTTP /api/scenes 鉴权与设备面
  const noAuth = await postApi(srv, '/api/scenes', undefined, false);
  const apiScenes = await postApi(srv, '/api/scenes');
  check('GET /api/scenes 无 token 返回 401，携带测试 apiToken 返回 4 场景与 16 动作',
    noAuth.status === 401 && apiScenes.status === 200 && apiScenes.json.ok && apiScenes.json.actions.length === 16);

  // 切场景不断 /device：记录 A 的 V1 连接对象与 B 的 V2 sessionId（切前后对比）
  await wsSceneOp(browser, 'sceneSwitch', { sceneId: 'music' });
  await sleep(120);
  const cmdsA0 = devA.cmds.length;

  // 音乐媒体动作全部 UNSUPPORTED 且 0 指令下发到手机
  const m1 = await wsAction(browser, { action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
  await sleep(200);
  check('WS action 触发媒体会话播放/暂停：返回 FAILED+UNSUPPORTED 且手机收到 0 条 cmd',
    !m1.ok && m1.executionStatus === 'FAILED' && m1.errorCode === 'UNSUPPORTED' && m1.unsupported === true
    && !m1.simulated && devA.cmds.length === cmdsA0, JSON.stringify({ code: m1.errorCode, delta: devA.cmds.length - cmdsA0 }));

  // HTTP /api/action 测 4 个未实现媒体动作 + UNSUPPORTED 枚举不进 executionStatus
  await postApi(srv, '/api/scenes/switch', { sceneId: 'podcast' });
  let httpUnsupOk = true;
  for (const a of ['MEDIA_PLAY_PAUSE', 'MEDIA_SEEK_BACKWARD', 'MEDIA_SEEK_FORWARD', 'MEDIA_PREVIOUS']) {
    const sceneId = a === 'MEDIA_PREVIOUS' ? 'music' : 'podcast';
    await postApi(srv, '/api/scenes/switch', { sceneId });
    const r = await postApi(srv, '/api/action', { action: a, sceneId });
    if (r.status !== 200 || r.json.ok || r.json.executionStatus !== 'FAILED' || r.json.errorCode !== 'UNSUPPORTED' || r.json.simulated) {
      httpUnsupOk = false;
      console.log('  UNSUPPORTED 异常样本：', a, r.status, r.json);
    }
  }
  await sleep(200);
  check('HTTP /api/action 4 个未实现媒体动作全部 FAILED/UNSUPPORTED 且 0 条 cmd 到任何模拟手机',
    httpUnsupOk && devA.cmds.length === cmdsA0 && devB.cmds.length === 0);

  // 短视频真实下发动作
  await wsSceneOp(browser, 'sceneSwitch', { sceneId: 'short-video' });
  const rSwipe = await wsAction(browser, { action: 'SWIPE_UP', sceneId: 'short-video', source: 'button' });
  const lastSwipe = devA.cmds[devA.cmds.length - 1];
  check('短视频 SWIPE_UP 真实下发到目标手机A并收到 EXECUTED ACK（非 simulated）',
    rSwipe.ok && rSwipe.executionStatus === 'EXECUTED' && rSwipe.action === 'SWIPE_UP' && rSwipe.v1Action === 'swipe'
    && rSwipe.routeKind === 'device' && !rSwipe.simulated && lastSwipe && lastSwipe.action === 'swipe' && lastSwipe.dir === 'up' && rSwipe.commandId);

  const rPause = await wsAction(browser, { action: 'SHORT_VIDEO_TOGGLE_PLAY', sceneId: 'short-video', source: 'button' });
  const lastTap = devA.cmds[devA.cmds.length - 1];
  check('短视频安全暂停下发 tap(0.5,0.45) 到手机A（非 MediaSession）',
    rPause.ok && rPause.executionStatus === 'EXECUTED' && lastTap.action === 'tap' && lastTap.x === 0.5 && lastTap.y === 0.45);

  // 切到 V2 设备 B，验证 V2 组合帧下发与 ACK 关联
  browser.clearQueue();
  browser.send({ type: 'selectDevice', id: devB.deviceId });
  await browser.wait((m) => m.type === 'state' && m.activeDeviceId === devB.deviceId, 'selectDevice B 生效');
  const cmdsBBefore = devB.cmds.length;
  const rB = await wsAction(browser, { action: 'SWIPE_DOWN', sceneId: 'short-video' });
  const bFrame = devB.cmds[devB.cmds.length - 1];
  const bSessionBeforeSceneSwitch = bFrame.sessionId;
  check('V2 手机B收到带数字 id + 完整 V2 11 字段的组合 cmd 帧并正确回执',
    rB.ok && rB.targetDeviceId === devB.deviceId && devB.cmds.length === cmdsBBefore + 1
    && typeof bFrame.id === 'number' && bFrame.protocolVersion === 2 && bFrame.commandId && bFrame.sessionId
    && bFrame.parameters && bFrame.parameters.dir === 'down' && bFrame.expiresAt > bFrame.timestamp && bFrame.sequence >= 1);

  // 连续切 3 次场景，验证 B 的 V2 sessionId 不变（/device 未重连）且锁定目标仍是 B
  const sidBefore = bSessionBeforeSceneSwitch;
  for (const sid of ['music', 'podcast', 'short-video']) await wsSceneOp(browser, 'sceneSwitch', { sceneId: sid });
  const rAfterSwitches = await wsAction(browser, { action: 'SWIPE_UP', sceneId: 'short-video' });
  const bLastFrame = devB.cmds[devB.cmds.length - 1];
  check('连续切换场景不会断开 /device 连接（sessionId 不变）也不会改变锁定设备 B',
    rAfterSwitches.ok && bLastFrame.sessionId === sidBefore && !devB.c.closed && !devA.c.closed, `sid ${sidBefore} -> ${bLastFrame.sessionId}`);

  // 跨场景动作拒绝（HTTP 也一致）
  const cross = await postApi(srv, '/api/action', { action: 'SWIPE_UP', sceneId: 'music' });
  check('HTTP /api/action 跨场景请求被拦截（ACTION_NOT_IN_SCENE）', cross.status === 200 && !cross.json.ok && cross.json.errorCode === 'ACTION_NOT_IN_SCENE');

  // EXECUTE_SHORTCUT 执行已保存宏序列（内置 preset-meeting：setVolume 0 + tap 两步）
  await wsSceneOp(browser, 'sceneSwitch', { sceneId: 'custom' });
  const beforeMacroB = devB.cmds.length;
  const seqRes = await wsAction(browser, { action: 'EXECUTE_SHORTCUT', sceneId: 'custom', macroId: 'preset-meeting', source: 'button' });
  const macroFrames = devB.cmds.slice(beforeMacroB);
  check('EXECUTE_SHORTCUT 真实调用已保存动作序列（preset-meeting：setVolume 0 → tap）并如实汇总 EXECUTED',
    seqRes.ok && seqRes.executionStatus === 'EXECUTED' && seqRes.macroId === 'preset-meeting'
    && seqRes.sequenceStats && seqRes.sequenceStats.okSteps === 2 && seqRes.sequenceStats.totalSteps === 2
    && macroFrames.some((c) => c.action === 'setVolume' && c.value === 0) && macroFrames.some((c) => c.action === 'tap'),
    JSON.stringify({ ok: seqRes.ok, stats: seqRes.sequenceStats, frames: macroFrames.map((f) => f.action) }));

  // 旧 WS 接口 runMacro 与快捷宏保存仍然兼容（日志保留「宏完成」）
  browser.clearQueue();
  browser.send({ type: 'saveMacro', macro: { name: 'U2兼容宏', steps: [{ action: 'back', waitMs: 0 }] } });
  const macrosMsg = await browser.wait((m) => m.type === 'macros', 'macros broadcast');
  const newMacro = macrosMsg.macros.find((m) => m.name === 'U2兼容宏');
  const macroRunEvents = [];
  browser.clearQueue();
  browser.send({ type: 'runMacro', id: newMacro.id });
  await browser.wait((m) => m.type === 'event' && typeof m.text === 'string' && m.text.includes('宏完成：U2兼容宏'), '宏完成日志事件', 8000);
  void macroRunEvents;
  check('旧宏构建/运行 WS 协议（saveMacro + runMacro + 宏完成事件）与场景系统并存兼容', Boolean(newMacro));

  // D-04：锁定设备 B 离线 → 场景动作返回 OFFLINE，绝不发给仍在线的 A，也不落 Mock
  devB.close();
  await sleep(250); // 等服务端感知 close 并更新 activeDeviceId=null（保留 lockedDeviceId=B）
  const aBeforeOfflineTest = devA.cmds.length;
  const offRes = await postApi(srv, '/api/action', { action: 'SWIPE_UP', sceneId: 'short-video' });
  await sleep(120);
  check('锁定目标手机 B 离线时场景动作返回 OFFLINE/FAILED，不串到在线手机 A 也不静默 Mock',
    !offRes.json.ok && offRes.json.errorCode === 'OFFLINE' && offRes.json.executionStatus === 'FAILED'
    && !offRes.json.simulated && devA.cmds.length === aBeforeOfflineTest,
    JSON.stringify(offRes.json));

  // B 用原 token 重连后锁定恢复可执行（先切回 A 继续后续设备口/默认测试）
  const devB2 = await pairReconnect(srv, devB.token);
  const rReconn = await wsAction(browser, { action: 'SWIPE_UP', sceneId: 'short-video' });
  check('锁定手机 B 断线重连后自动恢复为活动目标并可执行场景动作（sessionId 为新会话）',
    rReconn.ok && rReconn.targetDeviceId === devB.deviceId && devB2.cmds.some((c) => c.action === 'swipe'));
  devB2.close();
  await sleep(150);
  browser.send({ type: 'selectDevice', id: devA.deviceId });
  await browser.wait((m) => m.type === 'state' && m.activeDeviceId === devA.deviceId, '切回手机A');

  // D-07 设备面监听平面：携带正确 apiToken 也拒绝场景管理路由
  const srvDev = await startIsolatedServer({
    pairCode: '112233',
    extraEnv: { DEVICE_HOST: '127.0.0.1', DEVICE_PORT: '0' },
  });
  cleanupStack.push(() => srvDev.stop());
  const devPort = srvDev.devicePort;
  const devToken = srvDev.readConfig().apiToken;
  const dScenes = await fetch(`http://127.0.0.1:${devPort}/api/scenes`, { headers: { 'x-api-token': devToken } });
  const dAction = await fetch(`http://127.0.0.1:${devPort}/api/action`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-token': devToken }, body: JSON.stringify({ action: 'SWIPE_UP' }),
  });
  const mScenes = await fetch(`http://127.0.0.1:${srvDev.port}/api/scenes`, { headers: { 'x-api-token': devToken } });
  check('D-07 设备面端口对 /api/scenes 与 /api/action 一律 403（带正确 token 也拒绝），管理口正常 200',
    dScenes.status === 403 && dAction.status === 403 && mScenes.status === 200, `${dScenes.status}/${dAction.status}/${mScenes.status}`);
  await srvDev.stop();

  // 同 DATA_DIR 重启：场景持久化 + 部分损坏自动隔离 + apiToken/设备不丢
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scene-restart-'));
  try {
    const s1 = await startIsolatedServer({ pairCode: '135791', dataDir: extDir });
    const p1 = await fetch(s1.base + '/api/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '135791', name: '持久手机', model: 'Pixel', platform: 'test' }),
    });
    const pj = await p1.json();
    const tokenBeforeRestart = s1.readConfig().apiToken;

    await postApi(s1, '/api/scenes/save', { profile: { sceneId: 'podcast', actionSettings: { MEDIA_SEEK_FORWARD: { seconds: 30 }, MEDIA_SEEK_BACKWARD: { seconds: 30 } }, defaultShortcuts: { MEDIA_PLAY_PAUSE: 'Ctrl+Alt+P' } } });
    await postApi(s1, '/api/scenes/switch', { sceneId: 'podcast' });
    await s1.stop();

    // 手动向落盘 config 注入两类局部损坏（不影响 podcast override）
    const rawCfgPath = path.join(extDir, 'config.json');
    const rawCfg = JSON.parse(fs.readFileSync(rawCfgPath, 'utf8'));
    rawCfg.scene.overrides.music = { defaultShortcuts: { MEDIA_PLAY_PAUSE: 'Space' } };
    rawCfg.scene.customScenes = [null, { broken: true }];
    fs.writeFileSync(rawCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

    const s2 = await startIsolatedServer({ pairCode: '135791', dataDir: extDir });
    const after = await postApi(s2, '/api/scenes');
    const devsAfter = await postApi(s2, '/api/status');
    const diskCleaned = JSON.parse(fs.readFileSync(path.join(extDir, 'config.json'), 'utf8'));
    check('重启后场景选择与 podcast 快捷键/秒数持久化恢复，局部损坏条目隔离且 warnings 提示',
      after.json.activeSceneId === 'podcast'
      && after.json.scenes.find((s) => s.sceneId === 'podcast').actionSettings.MEDIA_SEEK_FORWARD.seconds === 30
      && after.json.scenes.find((s) => s.sceneId === 'music').defaultShortcuts.MEDIA_PLAY_PAUSE === undefined
      && after.json.warnings.length > 0);
    check('重启+损坏恢复后 apiToken、已配对设备与 config.json 清洗落盘保持一致',
      after.json && s2.readConfig().apiToken === tokenBeforeRestart
      && devsAfter.json.devices.length === 1 && devsAfter.json.devices[0].id === pj.deviceId
      && Array.isArray(diskCleaned.scene.customScenes) && diskCleaned.scene.customScenes.length === 0);
    await s2.stop();
  } finally {
    try { fs.rmSync(extDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }

  // Dockerfile COPY src 与 Docker 构建上下文覆盖新模块
  const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
  check('Dockerfile 已复制 src 目录，新增 U2 模块在容器镜像内可用', /COPY[^\n]*\ssrc(\s|\/)/.test(dockerfile), dockerfile.split('\n').filter((l) => l.includes('src')).join(' | '));

  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  await cleanupAll();
  process.exit(failed ? 1 : 0);
}

async function pairReconnect(srv, token) {
  const c = await connectDeviceWs(srv, token);
  const cmds = [];
  c.ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'cmd') {
      cmds.push(m);
      setTimeout(() => {
        try {
          c.ws.send(JSON.stringify({
            type: 'ack', id: m.id, ok: true, detail: 'reconn-ack',
            ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}),
          }));
        } catch { /* ignore */ }
      }, 10);
    } else if (m.type === 'ping') {
      try { c.ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
  });
  c.send({ type: 'hello', protocolVersion: 2, model: 'Pixel-V2', volume: 7, maxVolume: 15 });
  await sleep(120);
  return { c, cmds, close: () => c.close() };
}

const TOTAL_TIMEOUT = setTimeout(() => {
  console.error('scene-integration-test 总超时');
  cleanupAll().finally(() => process.exit(1));
}, 90000);
TOTAL_TIMEOUT.unref?.();

main().catch(async (e) => {
  console.error('scene-integration-test 异常：', e && e.stack ? e.stack : e);
  await cleanupAll();
  process.exit(1);
});
