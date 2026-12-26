#!/usr/bin/env node
/**
 * 新手配对引导 UI 回归测试（无设备在线 → 新手引导/地址诊断/复制反馈 → 手机上线后自动收起）。
 * 真实组件：隔离 server.mjs（PORT=0 + 临时 DATA_DIR，无模拟设备）+ 无头 Chrome（DevToolsActivePort）。
 * 只验证 Chromium 仿真，不冒充真机 Safari 验收。
 * 运行：node tools/onboarding-ui-test.mjs
 */
import { startIsolatedServer, launchChromePage, findChromeBinary } from './test-helpers.mjs';

const TOTAL_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAIR_CODE = '864209';

if (!findChromeBinary()) { console.error('未找到 Chrome/Edge，可设 CHROME_PATH'); process.exit(2); }

const srv = await startIsolatedServer({ pairCode: PAIR_CODE });
const BASE = srv.base;
const PORT = srv.port;

let chromeHandle = null;
let deviceWs = null;
let failed = 0;
let exiting = false;
const checks = [];
const check = (name, ok, extra = '') => { checks.push(Boolean(ok)); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); };

function cleanup(code) {
  if (exiting) return;
  exiting = true;
  try { deviceWs && deviceWs.close(); } catch { /* ignore */ }
  const p = chromeHandle ? chromeHandle.close() : Promise.resolve();
  p.catch(() => {}).then(() => srv.stop()).catch(() => {}).finally(() => process.exit(code));
}

async function evalJs(expression, opts = {}) {
  const res = await chromeHandle.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, ...opts });
  if (res.exceptionDetails) throw new Error('页面脚本异常：' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  return res.result.value;
}

async function waitSceneReady(ms = 9000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const ok = await evalJs(`Boolean(document.getElementById('sceneOnboard') && document.getElementById('scenePairQr') && window.PFScene)`);
    if (ok) return;
    await sleep(120);
  }
  throw new Error('场景首页骨架在超时前未渲染');
}

async function main() {
  chromeHandle = await launchChromePage(`${BASE}/`, { width: 1360, height: 1000 });
  const { send, consoleErrors } = chromeHandle;
  await waitSceneReady();
  await sleep(1100); // 等 /ws hello + state 到达（新手引导依赖 ready）

  // 1) 桌面：无设备在线 → 场景首页显示 3 步新手引导 + 回环地址警告 + 可复制命令/配对信息
  const desktop = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => Array.from(document.querySelectorAll(s));
    const onboard = $('#sceneOnboard');
    const out = {};
    out.sceneVisible = !$('#sceneHomeRoot').hidden;
    out.onboardVisible = Boolean(onboard) && !onboard.hidden && getComputedStyle(onboard).display !== 'none';
    out.cards = $$('[data-scene-card]').length;
    out.stepCount = $$('#sceneOnboard .scene-step').length;
    out.stepsText = $$('#sceneOnboard .scene-step').map((el) => el.textContent).join(' | ');
    out.stepNums = $$('#sceneOnboard .scene-step-num').map((el) => el.textContent).join(',');
    const tip = $('#sceneAddrTip');
    out.tipWarn = Boolean(tip) && tip.classList.contains('warn');
    out.tipText = tip ? tip.textContent : '';
    out.fixSummary = ($('#sceneFixDetails summary') || {}).textContent || '';
    out.fixCmd = ($('#sceneFixCmd') || {}).textContent || '';
    out.qrTarget = $('#scenePairQr').dataset.qrTarget || '';
    out.qrIsData = String($('#scenePairQr').src || '').startsWith('data:image');
    out.pairCode = $('#scenePairCode').textContent;
    out.expireText = $('#scenePairExpire').textContent;

    // 复制配对信息（模拟安全上下文 clipboard）
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied.push(String(t)); } } });
    $('[data-scene-op="copy-pair"]').click();
    await sleep(250);
    out.copiedPair = window.__copied[0] || '';
    out.pairToast = ($('#sceneToastFloat') || {}).textContent || '';
    $('[data-scene-op="copy-lan-cmd"]').click();
    await sleep(250);
    out.copiedCmd = window.__copied[1] || '';
    out.cmdToast = ($('#sceneToastFloat') || {}).textContent || '';

    // 场景视图下 PF.toast 必须同步弹出页面级浮动提示（经典手机区域此时隐藏）
    window.PF.toast('场景提示测试');
    const gt = document.getElementById('pfGlobalToast');
    out.globalToastExists = Boolean(gt);
    out.globalToastText = gt ? gt.textContent : '';
    out.globalToastShown = Boolean(gt) && gt.classList.contains('show');
    out.classicToastText = $('#toast').textContent;

    // 收起 / 展开新手引导
    $('[data-scene-op="toggle-onboard"]').click();
    out.collapsedSteps = $$('#sceneOnboard .scene-step').length;
    out.collapsedBtn = ($('[data-scene-op="toggle-onboard"]') || {}).textContent || '';
    $('[data-scene-op="toggle-onboard"]').click();
    out.expandedSteps = $$('#sceneOnboard .scene-step').length;

    // 经典工作台同步有 3 步说明与地址诊断
    out.classicSteps = $$('.pair-steps li').length;
    out.classicHintWarn = Boolean($('#pairAddrHint')) && $('#pairAddrHint').classList.contains('warn') && !$('#pairAddrHint').hidden;
    out.simpleHintWarn = Boolean($('#simpleAddrHint')) && $('#simpleAddrHint').classList.contains('warn') && !$('#simpleAddrHint').hidden;

    // 服务端未开启 PAIR_BROKER_HTTP：尝试切 V2 时保持可用的 6 位码并说明原因
    const sel = $('#pairQrModeSelect');
    sel.value = 'broker';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(150);
    out.brokerGuardSelect = sel.value;
    out.brokerGuardHint = $('#pairQrModeHint').textContent;
    return out;
  })()`);

  check('无设备时默认进入场景首页，场景卡片仍为 4 张，并显示「3 步连上手机」新手引导',
    desktop.sceneVisible && desktop.cards === 4 && desktop.onboardVisible && desktop.stepCount === 3 && desktop.stepNums === '1,2,3',
    JSON.stringify({ cards: desktop.cards, stepCount: desktop.stepCount }));
  check('新手引导三步覆盖「装 App → 扫码/输码 → 开无障碍」并说明 iPhone 直接用 Safari',
    desktop.stepsText.includes('装 App') && desktop.stepsText.includes('扫码配对') && desktop.stepsText.includes('无障碍') && desktop.stepsText.includes('Safari'));
  check('回环地址（127.0.0.1）明确警告扫了连不上，并给出局域网启动命令与复制按钮',
    desktop.tipWarn && desktop.tipText.includes('127.0.0.1') && desktop.tipText.includes('连不上')
    && desktop.fixSummary.includes('30 秒') && /DEVICE_HOST='[^']+'/.test(desktop.fixCmd) && desktop.fixCmd.includes('node server.mjs')
    && desktop.tipText.includes('复制启动命令'));
  check('场景页二维码仍按原地址公式生成，配对码 6 位且有过期倒计时/长期有效提示',
    desktop.qrIsData && desktop.qrTarget === BASE && /^\d{6}$/.test(desktop.pairCode) && (desktop.expireText.includes('剩余') || desktop.expireText.includes('长期有效')), JSON.stringify({ t: desktop.qrTarget, e: desktop.expireText }));
  check('复制配对信息得到 3 步说明 + 服务器地址 + 配对码，并给出可见 toast 反馈',
    desktop.copiedPair.includes('3 步') && desktop.copiedPair.includes('服务器地址：' + BASE) && desktop.copiedPair.includes('配对码：' + desktop.pairCode)
    && desktop.copiedPair.includes('无障碍') && desktop.pairToast.includes('配对信息已复制'), desktop.pairToast);
  check('复制局域网启动命令成功并提示粘贴到 PowerShell',
    desktop.copiedCmd.includes('DEVICE_HOST=') && desktop.copiedCmd.includes('node server.mjs') && desktop.cmdToast.includes('启动命令已复制'), desktop.cmdToast);
  check('场景视图下 PF.toast 同步显示页面级浮动提示（#pfGlobalToast），经典区域提示不受影响',
    desktop.globalToastExists && desktop.globalToastShown && desktop.globalToastText === '场景提示测试' && desktop.classicToastText === '场景提示测试');
  check('新手引导可收起/展开且不丢失场景卡片', desktop.collapsedSteps === 0 && desktop.collapsedBtn === '展开引导' && desktop.expandedSteps === 3);
  check('经典配对区/简洁控制台同步显示 3 步说明与回环地址警告',
    desktop.classicSteps === 3 && desktop.classicHintWarn && desktop.simpleHintWarn);
  check('服务端未开启 V2 安全配对时，切 V2 会被安全拦回传统 6 位码并明示原因（不出现一串接口报错）',
    desktop.brokerGuardSelect === 'legacy' && desktop.brokerGuardHint.includes('未开启 V2 安全配对') && desktop.brokerGuardHint.includes('PAIR_BROKER_HTTP=1'),
    desktop.brokerGuardHint.slice(-60));

  // 2) iPhone 390×844 触控仿真：引导卡片与按钮无横向溢出、触控目标 ≥44px
  let mobile = {};
  try {
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
    await send('Page.reload', { ignoreCache: true });
    await waitSceneReady();
    await sleep(1100);
    mobile = await evalJs(`(() => {
      const $ = (s) => document.querySelector(s);
      const $$ = (s) => Array.from(document.querySelectorAll(s));
      const onboard = $('#sceneOnboard');
      const sels = ['#sceneOnboard .scene-btn', '#scenePairCard .scene-btn', '#sceneFixDetails summary'];
      const small = sels.flatMap((selector) => $$(selector)
        .filter((el) => getComputedStyle(el).display !== 'none')
        .filter((el) => el.getBoundingClientRect().height < 43.5)
        .map((el) => selector + ':' + Math.round(el.getBoundingClientRect().height)));
      const pairCard = $('#scenePairCard').getBoundingClientRect();
      return {
        viewport: innerWidth,
        pageWidth: document.documentElement.scrollWidth,
        onboardVisible: !onboard.hidden,
        coarse: matchMedia('(pointer: coarse)').matches,
        small,
        pairCardRight: Math.round(pairCard.right),
      };
    })()`);
  } finally {
    await send('Emulation.clearDeviceMetricsOverride');
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  check('iPhone 390px 竖屏：新手引导可见、无横向溢出、配对卡不超出视口',
    mobile.viewport === 390 && mobile.pageWidth <= 391 && mobile.onboardVisible && mobile.coarse && mobile.pairCardRight <= 391, JSON.stringify(mobile));
  check('触控模式下引导按钮与「30 秒做法」折叠条高度均 ≥44px', Array.isArray(mobile.small) && mobile.small.length === 0, JSON.stringify(mobile.small));

  // 3) 手机真实上线后：新手引导自动收起，场景页显示已连接
  const pairRes = await fetch(BASE + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name: '新手测试机', model: 'Pixel 9', platform: 'test' }),
  });
  const paired = await pairRes.json();
  if (!paired.ok) throw new Error('模拟设备配对失败：' + JSON.stringify(paired));
  deviceWs = new WebSocket(`ws://127.0.0.1:${PORT}/device?token=${encodeURIComponent(paired.token)}`);
  await new Promise((res, rej) => { deviceWs.addEventListener('open', res, { once: true }); deviceWs.addEventListener('error', rej, { once: true }); });
  deviceWs.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'ping') { try { deviceWs.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ } }
    if (m.type === 'cmd') { try { deviceWs.send(JSON.stringify({ type: 'ack', id: m.id, ok: true, detail: 'onboarding-test' })); } catch { /* ignore */ } }
  });
  deviceWs.send(JSON.stringify({ type: 'hello', model: 'Pixel 9', android: '15', volume: 6, maxVolume: 15 }));
  await sleep(1200);
  const afterConnect = await evalJs(`(() => {
    const $ = (s) => document.querySelector(s);
    return {
      onboardHidden: $('#sceneOnboard').hidden,
      connText: $('#sceneConnState').textContent,
      modeBadge: $('#sceneModeBadge').textContent,
      cards: document.querySelectorAll('[data-scene-card]').length,
    };
  })()`);
  check('手机上线后新手引导自动收起，顶部显示已连接设备与「联网设备」',
    afterConnect.onboardHidden && afterConnect.connText.includes('已连接') && afterConnect.connText.includes('新手测试机') && afterConnect.modeBadge === '联网设备',
    JSON.stringify(afterConnect));

  check('浏览器控制台零报错与未捕获异常', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
  try { chromeHandle.cdp.close(); } catch { /* ignore */ }
  cleanup(failed ? 1 : 0);
}

setTimeout(() => { console.error('测试总超时'); cleanup(1); }, TOTAL_MS).unref();
main().catch((e) => {
  console.error('测试异常：', e && e.stack ? e.stack : e);
  try { console.error('--- 服务日志尾部 ---\n' + srv.serverLog().slice(-1500)); } catch { /* ignore */ }
  cleanup(1);
});