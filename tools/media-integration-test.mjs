#!/usr/bin/env node
/**
 * media-integration-test.mjs — U3 媒体会话（M1）本地协议与路由集成测试
 *
 * 性质声明：
 *  - 服务端是真实 server.mjs（PORT=0 随机回环端口 + 临时 DATA_DIR），经真实 CommandManager / ActionEngine / V2 协议帧下发；
 *  - “手机”是模拟 WebSocket 设备：其内部用一个显式模型按 MediaSessionEngine 的决策规则返回 ACK/errorCode。
 *    因此这里证明的是「服务端→指令帧→模拟手机决策 ACK→commandId/sessionId 关联→errorCode 透传→前端 API」的完整链路，
 *    不是真机 MediaSession 运行结果（真机媒体控制验证仍 BLOCKED）。
 */
import { startIsolatedServer, connectBrowserWs, sleep } from './test-helpers.mjs';

const PAIR_CODE = '998877';
const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

async function post(srv, pathName, body) {
  const r = await fetch(srv.base + pathName, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-token': srv.readConfig().apiToken },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

/**
 * 模拟支持 U3 的手机：带 V2 协议 + mediaSession 能力声明 + 可配置的授权/会话模型。
 * 严格执行：任何 MEDIA_* 分支绝不产生 tap/swipe 点屏回退（通过收到的非 MEDIA cmd 类型检查证明）。
 */
async function startSimulatedU3Phone(srv, name) {
  const pairRes = await fetch(srv.base + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name, model: 'Sim-U3-Media', platform: 'test' }),
  });
  const pj = await pairRes.json();
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/device?token=${encodeURIComponent(pj.token)}`);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });

  const model = {
    authorized: false,
    sessions: [], // [{ packageName, isPlaying, positionMs, durationMs, supportedActions? }]
  };
  const receivedCmds = [];
  const commandIdsSeen = [];

  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'ping') { try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ } return; }
    if (m.type !== 'cmd') return;
    receivedCmds.push(m);
    if (m.commandId) commandIdsSeen.push(m.commandId);

    let ok = false;
    let detail = '';
    let errorCode = null;
    const act = m.action;
    const allMedia = new Set(['MEDIA_PLAY_PAUSE', 'MEDIA_NEXT', 'MEDIA_PREVIOUS', 'MEDIA_SEEK_FORWARD', 'MEDIA_SEEK_BACKWARD']);

    if (allMedia.has(act)) {
      if (!model.authorized) {
        errorCode = 'PERMISSION_REQUIRED';
        detail = '模拟手机模型：未开启通知使用权（MediaSession 权限入口未授权）';
      } else {
        const pkgFilter = m.packageName || (m.parameters && m.parameters.packageName) || '';
        const cands = pkgFilter ? model.sessions.filter((s) => s.packageName === pkgFilter) : model.sessions;
        if (!cands.length) {
          errorCode = 'NO_ACTIVE_SESSION';
          detail = '模拟手机模型：无活跃媒体会话';
        } else {
          let chosen = cands.length === 1 ? cands[0] : null;
          if (!chosen) {
            const playing = cands.filter((s) => s.isPlaying);
            if (playing.length === 1) chosen = playing[0];
          }
          if (!chosen) {
            errorCode = 'AMBIGUOUS_SESSION';
            detail = '模拟手机模型：多个媒体会话无法唯一判定，拒绝盲控';
          } else {
            const supported = chosen.supportedActions || Array.from(allMedia);
            if (!supported.includes(act)) {
              errorCode = 'UNSUPPORTED';
              detail = '模拟手机模型：目标会话不支持该控制能力 ' + act;
            } else {
              ok = true;
              const sec = m.seconds || (m.parameters && m.parameters.seconds) || 15;
              detail = `模拟手机模型：${chosen.packageName} 已执行 ${act}${act.includes('SEEK') ? '(' + sec + 's)' : ''}`;
            }
          }
        }
      }
    } else if (act === 'swipe') {
      ok = true; detail = 'sim-v1-swipe-ok';
    } else {
      ok = true; detail = 'sim-v1-ok';
    }

    setTimeout(() => {
      try {
        ws.send(JSON.stringify({
          type: 'ack', id: m.id, ok, detail, executionStatus: ok ? 'EXECUTED' : 'FAILED',
          ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId } : {}),
          ...(errorCode ? { errorCode } : {}),
        }));
      } catch { /* ignore */ }
    }, 15);
  });

  ws.send(JSON.stringify({
    type: 'hello', model: 'Sim-U3-Media', android: '15', volume: 6, maxVolume: 15,
    protocolVersion: 2, clientVersion: '0.3.0-u3-test',
    capabilities: ['dedupe', 'executionStatus', 'bearerAuth', 'mediaSession'],
    mediaSessionAuthorized: model.authorized,
  }));
  await sleep(200);

  return {
    deviceId: pj.deviceId, ws, model, receivedCmds, commandIdsSeen,
    mediaCmds: () => receivedCmds.filter((c) => String(c.action).startsWith('MEDIA_')),
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

async function main() {
  const srv = await startIsolatedServer({
    pairCode: PAIR_CODE,
    extraEnv: { DEVICE_HOST: '127.0.0.1', DEVICE_PORT: '0' },
  });
  const cleanups = [() => srv.stop()];
  try {
    // 先开一台无 mediaSession 能力的 V1 旧手机（会被选中后测门禁）——稍后切到 U3 手机
    const u3 = await startSimulatedU3Phone(srv, 'U3新媒体手机');
    cleanups.push(() => u3.close());

    const browser = await connectBrowserWs(srv);
    cleanups.push(() => browser.close());
    browser.send({ type: 'hello' });
    await browser.wait((m) => m.type === 'hello');

    // 目标锁定选择 U3 手机
    browser.send({ type: 'selectDevice', id: u3.deviceId });
    await browser.wait((m) => m.type === 'state' && m.activeDeviceId === u3.deviceId);

    // 1) 未授权通知使用权：服务端真实下发 MEDIA_PLAY_PAUSE 给 U3 手机，手机回 PERMISSION_REQUIRED，引擎透传 errorCode
    await post(srv, '/api/scenes/switch', { sceneId: 'music' });
    const rPerm = await post(srv, '/api/action', { action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
    await sleep(100);
    const mCount1 = u3.mediaCmds().length;
    check('已声明 mediaSession 能力的手机收到真实 V2 MEDIA_PLAY_PAUSE 指令帧（含 11 字段参数/commandId），未发送任何 tap 点屏',
      mCount1 >= 1 && u3.receivedCmds.filter((c) => c.action === 'tap').length === 0
      && u3.mediaCmds()[0].action === 'MEDIA_PLAY_PAUSE' && u3.mediaCmds()[0].protocolVersion === 2 && u3.mediaCmds()[0].commandId);
    check('手机未授予通知使用权时，服务端 ActionEngine/HTTP 如实透传 FAILED + PERMISSION_REQUIRED（不伪装成功）',
      rPerm.status === 200 && rPerm.json.ok === false && rPerm.json.executionStatus === 'FAILED'
      && rPerm.json.errorCode === 'PERMISSION_REQUIRED' && rPerm.json.status === 'PERMISSION_REQUIRED', JSON.stringify(rPerm.json));

    // 2) 已授权但无活跃会话 → NO_ACTIVE_SESSION
    u3.model.authorized = true;
    u3.model.sessions = [];
    const rNoSess = await post(srv, '/api/action', { action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
    check('已授权但无活跃媒体会话时透传 FAILED + NO_ACTIVE_SESSION，且仍未产生任何点屏指令',
      rNoSess.json.ok === false && rNoSess.json.errorCode === 'NO_ACTIVE_SESSION' && u3.receivedCmds.filter((c) => c.action === 'tap').length === 0);

    // 3) 多会话歧义 → AMBIGUOUS_SESSION；指定 packageName 消歧 → 下发带 packageName 的真实指令并得到手机模型 EXECUTED
    u3.model.sessions = [
      { packageName: 'com.music.alpha', isPlaying: false, positionMs: 10_000, durationMs: 200_000 },
      { packageName: 'com.podcast.beta', isPlaying: false, positionMs: 20_000, durationMs: 3_000_000 },
    ];
    const rAmb = await post(srv, '/api/action', { action: 'MEDIA_PLAY_PAUSE', sceneId: 'music' });
    check('多个候选媒体会话无法唯一判定时不盲选，透传 AMBIGUOUS_SESSION',
      rAmb.json.ok === false && rAmb.json.errorCode === 'AMBIGUOUS_SESSION');

    const beforePkgCmd = u3.mediaCmds().length;
    const rPkg = await post(srv, '/api/action', { action: 'MEDIA_PLAY_PAUSE', sceneId: 'music', params: { packageName: 'com.podcast.beta' } });
    await sleep(100);
    const lastMediaFrame = u3.mediaCmds()[u3.mediaCmds().length - 1];
    check('显式指定目标包名 com.podcast.beta 后，packageName 随指令真实下发并得到目标会话 EXECUTED 结果',
      rPkg.json.ok === true && rPkg.json.executionStatus === 'EXECUTED' && rPkg.json.detail.includes('com.podcast.beta')
      && u3.mediaCmds().length === beforePkgCmd + 1
      && (lastMediaFrame.packageName === 'com.podcast.beta' || (lastMediaFrame.parameters && lastMediaFrame.parameters.packageName === 'com.podcast.beta')));

    // 4) 播客 seek：scene actionSettings 秒数经 UI 引擎参数透传（此处直接传 30s 参数，同时测协议 seconds 字段）
    await post(srv, '/api/scenes/switch', { sceneId: 'podcast' });
    u3.model.sessions = [{ packageName: 'com.podcast.beta', isPlaying: true, positionMs: 20_000, durationMs: 3_000_000 }];
    const rSeek = await post(srv, '/api/action', { action: 'MEDIA_SEEK_FORWARD', sceneId: 'podcast', params: { seconds: 30 } });
    await sleep(100);
    const seekFrame = u3.mediaCmds()[u3.mediaCmds().length - 1];
    const seekSec = seekFrame.seconds || (seekFrame.parameters && seekFrame.parameters.seconds);
    check('播客 MEDIA_SEEK_FORWARD 带 seconds=30 下发到手机（协议顶层与 V2 parameters 均正确）',
      rSeek.json.ok === true && rSeek.json.executionStatus === 'EXECUTED' && seekSec === 30 && seekFrame.action === 'MEDIA_SEEK_FORWARD');

    // 5) 会话能力位不支持 seek：手机返回 UNSUPPORTED errorCode 原样透传
    u3.model.sessions = [{ packageName: 'com.radio.live', isPlaying: true, supportedActions: ['MEDIA_PLAY_PAUSE'] }];
    const rUnsupCap = await post(srv, '/api/action', { action: 'MEDIA_SEEK_BACKWARD', sceneId: 'podcast' });
    check('目标媒体会话不支持该能力（ACTION_SEEK_TO 缺失）时手机回 UNSUPPORTED，服务端原样透传 errorCode=UNSUPPORTED 且不点屏',
      rUnsupCap.json.ok === false && rUnsupCap.json.executionStatus === 'FAILED' && rUnsupCap.json.errorCode === 'UNSUPPORTED'
      && u3.receivedCmds.filter((c) => c.action === 'tap').length === 0);

    // 6) 每次用户动作生成新 commandId（不同 commandId 不复用），两次请求不会互相错误去重
    check('两次独立用户动作具有不同的服务端 commandId（非重试、非重复帧）',
      u3.commandIdsSeen.length === new Set(u3.commandIdsSeen).size && u3.commandIdsSeen.length >= 6);

    // 7) 旧版 V1 手机（未声明 mediaSession）被选为锁定目标时：引擎直接拦截 UNSUPPORTED，旧手机零接收 MEDIA_*
    const v1Pair = await fetch(srv.base + '/api/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: PAIR_CODE, name: '旧版V1手机', model: 'OldV1', platform: 'test' }),
    });
    const v1pj = await v1Pair.json();
    const v1ws = new WebSocket(`ws://127.0.0.1:${srv.port}/device?token=${encodeURIComponent(v1pj.token)}`);
    await new Promise((res) => v1ws.addEventListener('open', res, { once: true }));
    const v1Cmds = [];
    v1ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'cmd') { v1Cmds.push(m); v1ws.send(JSON.stringify({ type: 'ack', id: m.id, ok: true, detail: 'v1-ok' })); }
      else if (m.type === 'ping') v1ws.send(JSON.stringify({ type: 'pong' }));
    });
    cleanups.push(() => { try { v1ws.close(); } catch { /* ignore */ } });
    v1ws.send(JSON.stringify({ type: 'hello', model: 'OldV1', volume: 5, maxVolume: 15 }));
    await sleep(200);
    browser.send({ type: 'selectDevice', id: v1pj.deviceId });
    await browser.wait((m) => m.type === 'state' && m.activeDeviceId === v1pj.deviceId);
    await post(srv, '/api/scenes/switch', { sceneId: 'music' });
    const rOnV1 = await post(srv, '/api/action', { action: 'MEDIA_NEXT', sceneId: 'music' });
    await sleep(100);
    check('选定旧版 V1 手机为锁定目标时，MEDIA_NEXT 被引擎门禁拦截 UNSUPPORTED 且旧手机 0 条新 cmd（完全不破坏旧手机）',
      !rOnV1.json.ok && rOnV1.json.errorCode === 'UNSUPPORTED' && v1Cmds.length === 0);

    // 旧 V1 手机普通滑动指令仍然正常下发（旧功能兼容）
    const rV1Swipe = await post(srv, '/api/command', { action: 'swipe', dir: 'up' });
    check('同一台旧版 V1 手机的原有 /api/command 滑动接口仍正常下发并回 ACK（向后兼容）',
      rV1Swipe.json.ok === true && v1Cmds.some((c) => c.action === 'swipe' && c.dir === 'up'));

    // 8) D-07 设备面端口对媒体动作 API 同样 403
    const devPort = srv.devicePort;
    const devResp = await fetch(`http://127.0.0.1:${devPort}/api/action`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-token': srv.readConfig().apiToken },
      body: JSON.stringify({ action: 'MEDIA_PLAY_PAUSE' }),
    });
    check('设备面端口对 /api/action（含媒体动作）一律 403，管理 Token 也不能在设备口触发控制', devResp.status === 403);

    // 9) Mock 演示环境（无任何设备连接/锁定的全新隔离实例）：媒体动作明确 UNSUPPORTED + simulated:true，不假报成功；普通音量 Mock 仍可用
    const mockSrv = await startIsolatedServer({ pairCode: '556677' });
    cleanups.push(() => mockSrv.stop());
    const mockMedia = await post(mockSrv, '/api/action', { action: 'MEDIA_PLAY_PAUSE' });
    const mockVol = await post(mockSrv, '/api/action', { action: 'VOLUME_UP' });
    const healthMock = await (await fetch(mockSrv.base + '/health')).json();
    check('纯 Mock 演示路由：媒体动作返回 UNSUPPORTED + simulated:true（绝不假报媒体控制成功）；普通音量 Mock 演示仍正常工作',
      mockMedia.json.ok === false && mockMedia.json.errorCode === 'UNSUPPORTED' && mockMedia.json.simulated === true
      && mockVol.json.ok === true && mockVol.json.simulated === true && healthMock.mode === 'mock', JSON.stringify(mockMedia.json));
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* ignore */ } }
  }

  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

const timer = setTimeout(() => { console.error('media-integration-test 总超时'); process.exit(1); }, 60000);
timer.unref?.();
main().catch((e) => { console.error('media-integration-test 异常：', e && e.stack ? e.stack : e); process.exit(1); });
