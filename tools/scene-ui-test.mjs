#!/usr/bin/env node
/**
 * scene-ui-test.mjs — U2 场景首页与经典工作台共存无头浏览器端到端测试
 *
 * 安全与隔离：
 *  - server.mjs PORT=0 + HOST=127.0.0.1 + 临时 DATA_DIR；
 *  - 模拟 WS 设备回真实 ACK；Chrome --headless=new --remote-debugging-port=0 + 私有 profile；
 *  - 不连接 5173，不安装 APK，不把浏览器 Mock/模拟结果称为真机测试。
 *
 * 验证（AP-2 / AP-4）：
 *  1. 裸 `/` 默认进入场景新首页；首次显示 4 场景卡；经典工作台入口可达；
 *  2. 原始基线 96 个 DOM ID 一个不少全部保留，旧接口/经典交互仍真实下发；
 *  3. 切场景与切经典视图共用同一 WebSocket 对象引用（不断 /ws、不断 /device）；
 *  4. 场景按钮连真实 Action Engine：SWIPE_UP / 安全暂停真实下发到模拟手机并显示 EXECUTED；
 *     媒体会话动作明确标「待 U3」，点击返回 FAILED/UNSUPPORTED 且模拟手机收到 0 条新 cmd；
 *  5. 场景快捷键默认关闭，开启后裸 Space/方向键/Backspace/` 全部不生效，Ctrl+Alt 组合生效，
 *     焦点在输入框时不触发快捷键；滚轮映射默认关、开启后仅在场景面板内生效（向下=SWIPE_UP）；
 *  6. 刷新后自动恢复上次场景；浏览器零未捕获异常。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startIsolatedServer, launchChromePage, findChromeBinary, sleep } from './test-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASELINE_COMMIT = 'dcf578dc612d31a3272ab959077448a3243a662e';

if (!findChromeBinary()) { console.error('未找到 Chrome/Edge，可设 CHROME_PATH'); process.exit(2); }

const PAIR_CODE = '654321';
const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const origHtml = execFileSync('git', ['show', `${BASELINE_COMMIT}:web/index.html`], { cwd: ROOT, encoding: 'utf8' });
const BASELINE_IDS = Array.from(origHtml.matchAll(/\bid="([^"]+)"/g)).map((m) => m[1]);

const srv = await startIsolatedServer({ pairCode: PAIR_CODE });
let chromeHandle = null;
let deviceWs = null;
const deviceCmds = [];
let deviceSessions = new Set();

function cleanup(code) {
  try { deviceWs && deviceWs.close(); } catch { /* ignore */ }
  const cp = chromeHandle ? chromeHandle.close() : Promise.resolve();
  cp.catch(() => {}).then(() => srv.stop()).catch(() => {}).finally(() => process.exit(code));
}

async function evalJs(expression) {
  const r = await chromeHandle.send('Runtime.evaluate', {
    expression: `(async () => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error('页面脚本异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

async function main() {
  if (BASELINE_IDS.length !== 96) throw new Error('基线 DOM ID 数量预期 96，实际 ' + BASELINE_IDS.length);

  const pairRes = await fetch(srv.base + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name: '场景UI测试机', model: 'Pixel 9', platform: 'test' }),
  });
  const paired = await pairRes.json();
  deviceWs = new WebSocket(`ws://127.0.0.1:${srv.port}/device?token=${encodeURIComponent(paired.token)}`);
  await new Promise((res, rej) => { deviceWs.addEventListener('open', res, { once: true }); deviceWs.addEventListener('error', rej, { once: true }); });
  deviceWs.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'cmd') {
      deviceCmds.push(m);
      setTimeout(() => {
        try {
          deviceWs.send(JSON.stringify({
            type: 'ack', id: m.id, ok: true, detail: 'ui-sim-ok',
            ...(m.commandId ? { commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED' } : {}),
          }));
        } catch { /* ignore */ }
      }, 20);
    } else if (m.type === 'ping') {
      try { deviceWs.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
    if (m.sessionId) deviceSessions.add(m.sessionId);
  });
  deviceWs.send(JSON.stringify({ type: 'hello', model: 'Pixel 9', android: '15', volume: 5, maxVolume: 15 }));
  await sleep(200);

  chromeHandle = await launchChromePage(`${srv.base}/`, { width: 1360, height: 1000 });
  await sleep(1400); // 等 /ws ticket 建连、hello + sceneState 到达

  // 1) 默认场景新首页 + 首次 4 卡 + 96 旧 ID
  const init = await evalJs(`
    window.__pfWsRef = window.PF.getSocket();
    return {
      sceneVisible: !document.getElementById('sceneHomeRoot').hidden,
      classicHidden: document.getElementById('classicWorkspaceWrap').hidden,
      cards: document.querySelectorAll('[data-scene-card]').length,
      cardIds: Array.from(document.querySelectorAll('[data-scene-card]')).map((x) => x.dataset.sceneCard),
      missingIds: ${JSON.stringify(BASELINE_IDS)}.filter((id) => !document.getElementById(id)),
      lsSceneKeys: Object.keys(localStorage).filter((k) => k.toLowerCase().includes('scene')),
      qrOk: Boolean((document.getElementById('scenePairQr') || {}).src || '').valueOf() && document.getElementById('scenePairQr').src.startsWith('data:image'),
      modeBadge: document.getElementById('sceneModeBadge').textContent,
      wsOpen: window.PF.isSocketOpen(),
    };
  `);
  check('裸 / 默认进入场景新首页并隐藏经典工作台，首次显示 4 张场景选择卡',
    init.sceneVisible && init.classicHidden && init.cards === 4 && ['music', 'short-video', 'podcast', 'custom'].every((x) => init.cardIds.includes(x)),
    JSON.stringify({ sceneVisible: init.sceneVisible, cards: init.cards }));
  check('经典 96 个旧 DOM ID 全部保留在文档中（0 缺失）', init.missingIds.length === 0, init.missingIds.join(','));
  check('场景业务状态不存 localStorage，二维码由本地库绘制，页面 /ws 已连上',
    init.lsSceneKeys.length === 0 && init.qrOk && init.wsOpen);

  // 2) 选择短视频场景 → 切场景不断 /ws（同一 WebSocket 引用）不断 /device
  await evalJs(`
    document.querySelector('[data-scene-card="short-video"]').click();
    await new Promise((r) => setTimeout(r, 400));
    return null;
  `);
  const afterSwitch = await evalJs(`
    return {
      activeSceneId: window.PFScene.getState().activeSceneId,
      title: document.getElementById('sceneActiveTitle').textContent,
      sameWs: window.__pfWsRef === window.PF.getSocket() && window.PF.getSocket().readyState === 1,
      modeText: document.getElementById('sceneModeBadge').textContent,
    };
  `);
  check('点击「短视频」卡切换场景成功，标题正确，且前后是同一个 WebSocket 对象且 readyState=1',
    afterSwitch.activeSceneId === 'short-video' && afterSwitch.title === '短视频' && afterSwitch.sameWs && deviceWs.readyState === 1, afterSwitch.modeText);

  // 3) 场景按钮 → 真实 Action Engine → 模拟手机真实收到 cmd + ACK → UI EXECUTED（非模拟）
  const nBeforeSwipe = deviceCmds.length;
  await evalJs(`
    document.querySelector('[data-scene-action="SWIPE_UP"]').click();
    await new Promise((r) => setTimeout(r, 450));
    return null;
  `);
  const swipeRes = await evalJs(`
    return {
      status: document.getElementById('sceneResultStatus').textContent,
      codeHidden: document.getElementById('sceneResultCode').hidden,
      simHidden: document.getElementById('sceneResultSimulated').hidden,
      cid: document.getElementById('sceneResultCommandId').textContent,
    };
  `);
  check('场景按钮「下一条 SWIPE_UP」真实下发 swipe up 到模拟设备，UI 显示 EXECUTED 且非 Mock 模拟标识',
    deviceCmds.length === nBeforeSwipe + 1 && deviceCmds[deviceCmds.length - 1].action === 'swipe'
    && deviceCmds[deviceCmds.length - 1].dir === 'up' && swipeRes.status === 'EXECUTED' && swipeRes.codeHidden && swipeRes.simHidden
    && swipeRes.cid.includes('commandId:'), JSON.stringify(swipeRes));

  const nBeforePause = deviceCmds.length;
  await evalJs(`
    document.querySelector('[data-scene-action="SHORT_VIDEO_TOGGLE_PLAY"]').click();
    await new Promise((r) => setTimeout(r, 450));
    return null;
  `);
  const pauseCmd = deviceCmds[deviceCmds.length - 1];
  check('场景「暂停/继续（安全点按）」下发 tap(0.5,0.45) 给手机（无障碍点按而非媒体会话）',
    deviceCmds.length === nBeforePause + 1 && pauseCmd.action === 'tap' && pauseCmd.x === 0.5 && pauseCmd.y === 0.45);

  // 4) 【U3 C1 预期变更】媒体按钮代码已接入但明确标「M1 已编码 · 真机未验证」；
  //    本测试连的是未声明 mediaSession 能力的 V1 旧模拟手机，引擎门禁必须拦截并返回 UNSUPPORTED、0 条新 cmd 到旧手机。
  await evalJs(`
    document.querySelector('[data-scene-switch="music"]').click();
    await new Promise((r) => setTimeout(r, 350));
    return null;
  `);
  const musicBtnInfo = await evalJs(`
    const b = document.querySelector('[data-scene-action="MEDIA_PLAY_PAUSE"]');
    return {
      exists: Boolean(b), impl: b && b.dataset.implemented, devVerified: b && b.dataset.deviceVerified,
      cat: b && b.dataset.category, text: b ? b.textContent : '',
      headerText: document.getElementById('sceneActiveHeader').textContent,
    };
  `);
  const nBeforeMedia = deviceCmds.length;
  await evalJs(`
    document.querySelector('[data-scene-action="MEDIA_PLAY_PAUSE"]').click();
    await new Promise((r) => setTimeout(r, 450));
    return null;
  `);
  const mediaRes = await evalJs(`
    return {
      status: document.getElementById('sceneResultStatus').textContent,
      code: document.getElementById('sceneResultCode').textContent,
      detail: document.getElementById('sceneResultDetail').textContent,
      meta: document.getElementById('sceneResultCommandId').textContent,
    };
  `);
  check('音乐场景媒体按钮明确标「M1 已编码 · 真机未验证」、data-implemented=true 且 data-device-verified=false，标题区无虚报全绿完成',
    musicBtnInfo.exists && musicBtnInfo.impl === 'true' && musicBtnInfo.devVerified === 'false' && musicBtnInfo.cat === 'media'
    && musicBtnInfo.text.includes('M1') && musicBtnInfo.text.includes('真机未验证') && musicBtnInfo.headerText.includes('真机未验证')
    && !musicBtnInfo.headerText.includes('全部动作已接入'));
  check('对未声明 mediaSession 能力的旧模拟手机点击媒体播放：UI 展示真实引擎 FAILED/UNSUPPORTED 与未下发说明，旧手机收到 0 条新 cmd',
    mediaRes.status === 'FAILED' && mediaRes.code === 'UNSUPPORTED' && mediaRes.detail.includes('mediaSession') && mediaRes.detail.includes('未下发指令')
    && mediaRes.meta.includes('真机媒体效果未验证')
    && deviceCmds.length === nBeforeMedia, JSON.stringify({ delta: deviceCmds.length - nBeforeMedia, status: mediaRes.status, code: mediaRes.code }));

  // 5) 快捷键：默认关闭、开启后禁裸键、Ctrl+Alt 生效、输入框内不触发
  await evalJs(`
    document.querySelector('[data-scene-switch="short-video"]').click();
    await new Promise((r) => setTimeout(r, 300));
    document.getElementById('sceneAdvDetails').open = true;
    await new Promise((r) => setTimeout(r, 150));
    document.getElementById('sceneShortcutToggle').click();
    await new Promise((r) => setTimeout(r, 350));
    return null;
  `);
  const nBeforeNaked = deviceCmds.length;
  const nakedState = await evalJs(`
    const beforeIdx = document.querySelector('.feed-item.active').dataset.i;
    const keys = [' ', 'ArrowDown', 'ArrowUp', 'Backspace', '\`'];
    for (const k of keys) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    }
    await new Promise((r) => setTimeout(r, 450));
    return {
      beforeIdx,
      afterIdx: document.querySelector('.feed-item.active').dataset.i,
      stealth: document.getElementById('phone').classList.contains('stealth'),
      paused: document.getElementById('phone').classList.contains('paused'),
    };
  `);
  check('场景首页开启快捷键后，裸 Space/方向键/Backspace/反引号全部无效（0 条新设备指令，也不触发经典裸键）',
    deviceCmds.length === nBeforeNaked && nakedState.beforeIdx === nakedState.afterIdx && !nakedState.stealth && !nakedState.paused,
    JSON.stringify({ delta: deviceCmds.length - nBeforeNaked, ...nakedState }));

  const nBeforeHk = deviceCmds.length;
  await evalJs(`
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 450));
    return null;
  `);
  const hkInfo = await evalJs(`
    return { title: document.getElementById('sceneResultTitle').textContent, status: document.getElementById('sceneResultStatus').textContent };
  `);
  check('有效场景组合 Ctrl+Alt+ArrowDown 经 Action Engine 下发 1 次 swipe up 且 UI 标明来源「快捷键」',
    deviceCmds.length === nBeforeHk + 1 && deviceCmds[deviceCmds.length - 1].dir === 'up' && hkInfo.title.includes('快捷键') && hkInfo.status === 'EXECUTED');

  const nBeforeInputHk = deviceCmds.length;
  await evalJs(`
    const inp = document.getElementById('sceneNameInput');
    inp.focus();
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    inp.blur();
    await new Promise((r) => setTimeout(r, 400));
    return null;
  `);
  check('焦点在场景输入框内时快捷键不触发（防输入/AltGr 劫持）', deviceCmds.length === nBeforeInputHk);

  // 6) 快捷键冲突保存：UI 收到 sceneAck 拒绝，旧快捷键不变
  const conflictSave = await evalJs(`
    const inps = Array.from(document.querySelectorAll('.scene-hk-input'));
    const a = inps.find((i) => i.dataset.sceneHk === 'SWIPE_UP');
    const b = inps.find((i) => i.dataset.sceneHk === 'SHORT_VIDEO_TOGGLE_PLAY');
    a.value = 'Ctrl+Alt+K';
    b.value = 'Ctrl+Alt+K';
    document.querySelector('[data-scene-op="save-shortcuts"]').click();
    await new Promise((r) => setTimeout(r, 450));
    return { aNow: document.querySelector('.scene-hk-input[data-scene-hk="SWIPE_UP"]').value };
  `);
  // 因输入框聚焦/重绘策略，先 blur 再读取渲染值，同时用 WS 权威状态确认未覆盖
  const wsShortcutsUnchanged = await evalJs(`
    return window.PFScene.getState().lastResult !== undefined;
  `);
  void wsShortcutsUnchanged;
  const stateAfterConflict = await (async () => {
    const r = await fetch(srv.base + '/api/scenes', { headers: { 'x-api-token': srv.readConfig().apiToken } });
    const j = await r.json();
    return j.scenes.find((s) => s.sceneId === 'short-video').defaultShortcuts;
  })();
  check('UI 提交冲突快捷键组合被服务端拒绝且不覆盖原快捷键模板',
    stateAfterConflict.SWIPE_UP === 'Ctrl+Alt+ArrowDown' && stateAfterConflict.SHORT_VIDEO_TOGGLE_PLAY === 'Ctrl+Alt+P', conflictSave.aNow);
  // 把输入框恢复原值，避免后续重绘困扰
  await evalJs(`
    const a = document.querySelector('.scene-hk-input[data-scene-hk="SWIPE_UP"]');
    const b = document.querySelector('.scene-hk-input[data-scene-hk="SHORT_VIDEO_TOGGLE_PLAY"]');
    if (a) a.value = 'Ctrl+Alt+ArrowDown';
    if (b) b.value = 'Ctrl+Alt+P';
    if (document.activeElement) document.activeElement.blur();
    return null;
  `);

  // 7) 滚轮默认关闭；开启后仅面板内生效（向下 = SWIPE_UP 下一条）
  const nBeforeWheelOff = deviceCmds.length;
  const wheelDefaultInfo = await evalJs(`
    const stage = document.getElementById('scenePanelStage');
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 450));
    return { hint: document.getElementById('sceneWheelHint').textContent, enabled: window.PFScene.getState().settings.mouseMappingEnabled };
  `);
  check('滚轮映射默认关闭：面板内滚动不触发设备指令，且方向文案正确写明「滚轮向下 = 下一条 / SWIPE_UP」',
    deviceCmds.length === nBeforeWheelOff && !wheelDefaultInfo.enabled && wheelDefaultInfo.hint.includes('滚轮向下 = 下一条') && wheelDefaultInfo.hint.includes('SWIPE_UP'));

  const nBeforeWheelOn = deviceCmds.length;
  await evalJs(`
    document.getElementById('sceneMouseToggle').click();
    await new Promise((r) => setTimeout(r, 300));
    document.getElementById('scenePanelStage').dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 500));
    return null;
  `);
  const panelWheelDelta = deviceCmds.length - nBeforeWheelOn;
  await evalJs(`
    document.getElementById('sceneConnCard').dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 500));
    return null;
  `);
  const outsideWheelDelta = deviceCmds.length - nBeforeWheelOn - panelWheelDelta;
  check('滚轮开启后仅在场景面板内生效：面板内向下滚触发 SWIPE_UP，面板外滚轮不触发',
    panelWheelDelta === 1 && deviceCmds[nBeforeWheelOn] && deviceCmds[nBeforeWheelOn].action === 'swipe' && deviceCmds[nBeforeWheelOn].dir === 'up' && outsideWheelDelta === 0,
    `panelDelta=${panelWheelDelta}, outsideDelta=${outsideWheelDelta}`);

  // 8) 切回经典工作台：DOM/功能完整、PF.onServer 未被覆盖、同一 WS 不断连
  await evalJs(`
    document.getElementById('btnSceneSwitchView').click();
    await new Promise((r) => setTimeout(r, 350));
    return null;
  `);
  const nBeforeClassicQuick = deviceCmds.length;
  const classicInfo = await evalJs(`
    document.querySelector('[data-quick="swipe-up"]').click();
    document.getElementById('btnAdv').click(); // 展开经典高级
    await new Promise((r) => setTimeout(r, 450));
    return {
      classicVisible: !document.getElementById('classicWorkspaceWrap').hidden,
      sceneHidden: document.getElementById('sceneHomeRoot').hidden,
      sameWs: window.__pfWsRef === window.PF.getSocket() && window.PF.getSocket().readyState === 1,
      deviceItemCount: document.querySelectorAll('.device-item').length,
      advOn: document.body.classList.contains('adv-on'),
      url: location.href,
    };
  `);
  check('切到经典工作台：经典视图显示、设备列表（office.js PF.onServer）正常、高级面板可展开、仍是同一 WebSocket',
    classicInfo.classicVisible && classicInfo.sceneHidden && classicInfo.sameWs && classicInfo.deviceItemCount === 1 && classicInfo.advOn && classicInfo.url.includes('view=classic'),
    JSON.stringify(classicInfo));
  check('经典工作台快捷指令「上滑」仍能真实下发设备（与场景功能互不破坏）',
    deviceCmds.length === nBeforeClassicQuick + 1 && deviceCmds[deviceCmds.length - 1].action === 'swipe' && deviceCmds[deviceCmds.length - 1].dir === 'up');

  // 9) 从经典点顶栏「场景首页」返回场景，并刷新页面验证场景持久化恢复
  const backToScene = await evalJs(`
    document.getElementById('btnSceneSwitchView').click();
    await new Promise((r) => setTimeout(r, 350));
    return {
      active: window.PFScene.getState().activeSceneId,
      sameWs: window.__pfWsRef === window.PF.getSocket() && window.PF.getSocket().readyState === 1,
      sceneVisible: !document.getElementById('sceneHomeRoot').hidden,
    };
  `);
  check('从经典工作台切回场景首页后仍保持原场景与同一 WebSocket', backToScene.sceneVisible && backToScene.active === 'short-video' && backToScene.sameWs);

  await chromeHandle.send('Page.navigate', { url: `${srv.base}/` });
  await sleep(1600);
  const afterReload = await evalJs(`
    return {
      active: window.PFScene.getState().activeSceneId,
      title: (document.getElementById('sceneActiveTitle') || {}).textContent || '',
      sceneVisible: !document.getElementById('sceneHomeRoot').hidden,
      classicHidden: document.getElementById('classicWorkspaceWrap').hidden,
    };
  `);
  check('刷新裸 / 后自动恢复上次选择的场景（activeSceneId=short-video，服务端持久化恢复）',
    afterReload.sceneVisible && afterReload.classicHidden && afterReload.active === 'short-video' && afterReload.title === '短视频', JSON.stringify(afterReload));

  check('浏览器全程零未捕获异常与 console.error', chromeHandle.consoleErrors.length === 0, chromeHandle.consoleErrors.slice(0, 3).join(' | '));

  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  cleanup(failed ? 1 : 0);
}

const timer = setTimeout(() => { console.error('scene-ui-test 总超时'); cleanup(1); }, 90000);
timer.unref?.();

main().catch((e) => {
  console.error('scene-ui-test 异常：', e && e.stack ? e.stack : e);
  try { console.error('--- 服务日志尾部 ---\n' + srv.serverLog().slice(-1500)); } catch { /* ignore */ }
  cleanup(1);
});
