#!/usr/bin/env node
/**
 * v2 界面端到端测试：真实浏览器(无头 Chrome) + 隔离 server.mjs（PORT=0 随机回环端口 + 临时 DATA_DIR）+ 模拟手机设备。
 * 验证：配对与上线显示、快捷指令（上滑/静音）、自动浏览开关与计数、宏构建器保存并运行、无控制台报错。
 * 隔离安全：浏览器使用 --remote-debugging-port=0 和私有临时 user-data-dir（DevToolsActivePort），不误连其它 Chrome。
 * 运行：node tools/ui-v2-test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { startIsolatedServer, launchChromePage, findChromeBinary } from './test-helpers.mjs';

const TOTAL_MS = 45000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!findChromeBinary()) { console.error('未找到 Chrome/Edge，可设 CHROME_PATH'); process.exit(2); }

const PAIR_CODE = '135790';
const srv = await startIsolatedServer({ pairCode: PAIR_CODE });
const PORT = srv.port;
const BASE = srv.base;
const serverLog = () => srv.serverLog();

let chromeHandle = null;
let deviceWs = null;
const deviceCmds = [];
let deviceId = '';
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

async function main() {
  const pairRes = await fetch(BASE + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: PAIR_CODE, name: '测试手机', model: 'Pixel 9', platform: 'test' }),
  });
  const paired = await pairRes.json();
  if (!paired.ok) throw new Error('模拟设备配对失败：' + JSON.stringify(paired));
  deviceId = paired.deviceId;
  deviceWs = new WebSocket(`ws://127.0.0.1:${PORT}/device?token=${encodeURIComponent(paired.token)}`);
  await new Promise((res, rej) => { deviceWs.addEventListener('open', res, { once: true }); deviceWs.addEventListener('error', rej, { once: true }); });
  deviceWs.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'cmd') {
      deviceCmds.push(m);
      setTimeout(() => { try { deviceWs.send(JSON.stringify({ type: 'ack', id: m.id, ok: true, detail: 'ui-test' })); } catch { /* ignore */ } }, 25);
    } else if (m.type === 'ping') {
      try { deviceWs.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
    }
  });
  deviceWs.send(JSON.stringify({ type: 'hello', model: 'Pixel 9', android: '15', volume: 6, maxVolume: 15 }));

  // 启动隔离无头浏览器（DevToolsActivePort 私有文件定位 CDP，严格锁定本测试页面 Origin）
  chromeHandle = await launchChromePage(`${BASE}/?tab=automation`, { width: 1440, height: 1180 });
  const { send, consoleErrors } = chromeHandle;
  await sleep(1200); // 等待页面 /ws ticket 引导与首轮状态同步

  const script = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => Array.from(document.querySelectorAll(s));
    const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); } return false; };
    const out = {};

    // 1) 页面加载后：设备在线、模式、配对码
    out.deviceListed = await until(() => $$('.device-item').length === 1 && $('.device-item .tag-online'));
    out.deviceName = $('.device-item .device-name span') ? $('.device-item .device-name span').textContent : '';
    out.tagActive = Boolean($('.device-item .tag-active'));
    out.modeBadge = $('#modeBadge').textContent;
    out.pairCode = $('#pairCode').textContent;
    out.transport = $('#transportPill').textContent;
    out.targetHint = $('#macroTargetHint').textContent;
    out.apiTokenShown = $('#apiToken').textContent.startsWith('pf_');
    out.activeTabAutomation = $('.tab.active').dataset.tab === 'automation';

    // 2) 快捷指令：上滑、静音
    $('[data-quick="swipe-up"]').click();
    await sleep(350);
    $('[data-quick="mute"]').click();
    await sleep(450);
    out.volAfterMute = $('#volNum').textContent;

    // 3) 自动浏览：1 秒 × 2 次 → 停止
    $('#autoInterval').value = '1';
    $('#autoJitter').value = '0';
    $('#btnAuto').click();
    await sleep(2500);
    out.autoCountText = $('#autoCount').textContent;
    out.autoRunningText = $('#autoStatus').textContent;
    out.btnAutoTextRunning = $('#btnAuto').textContent;
    $('#btnAuto').click();
    await sleep(400);
    out.autoStatusAfterStop = $('#autoStatus').textContent;

    // 4) 宏构建器：上滑 → 音量设为 0，保存并运行
    $('#macroName').value = 'UI测试宏';
    const sel = $('#stepAction');
    sel.value = 'swipe-up'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    $('#btnAddStep').click();
    sel.value = 'set-volume'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    out.volParamHidden = $('#tapXWrap').hidden && $('#tapYWrap').hidden && !$('#stepVolWrap').hidden;
    $('#stepVol').value = '0';
    $('#stepWait').value = '50';
    $('#btnAddStep').click();
    out.draftSteps = $$('#stepList li').length;
    out.draftMeta = $('#macroDraftMeta').textContent;
    $('#btnRunDraft').click();
    await sleep(1600);
    out.macroSaved = $$('.macro-item').some((li) => li.textContent.includes('UI测试宏'));
    out.macroStatusAfter = $('#macroStatus').textContent;
    out.logTail = $$('#logList li span').slice(0, 12).map((s) => s.textContent);
    out.draftCleared = $$('#stepList li').length === 0 && $('#macroName').value === '';

    // 5) 编辑已保存宏：载入名称/步骤，交换步骤顺序并保存，确保更新而非新增副本
    const originalLi = $$('.macro-item').find((li) => li.textContent.includes('UI测试宏'));
    originalLi.querySelector('[data-mact="edit"]').click();
    out.editDraftLoaded = $('#macroName').value === 'UI测试宏' && $$('#stepList li').length === 2
      && $('#macroBuilderTitle').textContent.includes('编辑宏') && !$('#btnCancelEdit').hidden;
    $('[data-step="down"][data-index="0"]').click();
    out.reorderedDraft = $$('#stepList li > span:first-child').map((s) => s.textContent).join('|');
    $('#macroName').value = 'UI测试宏已改';
    $('#btnSaveMacro').click();
    out.editSaved = await until(() => $$('.macro-item').some((li) => li.textContent.includes('UI测试宏已改')));
    const macrosResp = await fetch('/api/macros', { headers: { 'x-api-token': $('#apiToken').textContent } });
    const macrosPayload = await macrosResp.json();
    const edited = (macrosPayload.macros || []).find((m) => m.name === 'UI测试宏已改');
    out.editedActions = edited ? edited.steps.map((s) => s.action).join(',') : '';
    out.editUpdatedNotDuplicated = !((macrosPayload.macros || []).some((m) => m.name === 'UI测试宏')) && Boolean(edited);
    out.editReset = $$('#stepList li').length === 0 && $('#macroName').value === '' && $('#btnCancelEdit').hidden;
    const editedLi = $$('.macro-item').find((li) => li.textContent.includes('UI测试宏已改'));
    const directActions = Array.from(editedLi.querySelector(':scope > .li-actions').children);
    out.compactPrimaryActions = directActions.map((el) => el.tagName === 'BUTTON' ? el.dataset.mact : 'more').join(',');
    const more = editedLi.querySelector('.macro-more');
    more.querySelector('summary').click();
    out.moreMenuActions = more.open ? Array.from(more.querySelectorAll('[data-mact]')).map((b) => b.dataset.mact).join(',') : '';
    more.open = false;

    // 6) 宏停止按钮：10 秒等待无需等满，点击后立即取消并复位
    $('#macroName').value = 'UI停止宏';
    sel.value = 'set-volume'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    $('#stepVol').value = '1'; $('#stepWait').value = '10000';
    $('#btnAddStep').click();
    $('#btnRunDraft').click();
    out.stopButtonShown = await until(() => !$('#btnStopMacro').hidden && $('#macroStatus').textContent.includes('运行中'));
    $('#btnStopMacro').click();
    out.stopButtonWorked = await until(() => $('#btnStopMacro').hidden && $('#macroStatus').textContent === '空闲');
    return out;
  })()`;

  const res = await send('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) throw new Error('页面脚本异常：' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  const v = res.result.value;

  // 7) 真实制造配置写入失败：ACK 必须失败、编辑器保留草稿；恢复文件后可再次保存
  const configPath = path.join(srv.dataDir, 'config.json');
  const heldConfigPath = configPath + '.ui-test-hold';
  let failureV;
  try {
    fs.renameSync(configPath, heldConfigPath);
    fs.mkdirSync(configPath);
    const failureRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const $ = (s) => document.querySelector(s);
        const $$ = (s) => Array.from(document.querySelectorAll(s));
        const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); } return false; };
        const out = {};
        $('#macroName').value = 'UI失败保护宏';
        const sel = $('#stepAction');
        sel.value = 'swipe-up'; sel.dispatchEvent(new Event('change', { bubbles: true }));
        $('#btnAddStep').click();
        $('#btnSaveMacro').click();
        out.disabledDuringSave = $('#macroFieldset').disabled;
        out.failedAckShown = await until(() => $('#macroFormStatus').classList.contains('error') && !$('#macroFieldset').disabled);
        out.errorText = $('#macroFormStatus').textContent;
        out.draftPreserved = $('#macroName').value === 'UI失败保护宏' && $$('#stepList li').length === 1;
        out.notInMacroList = !$$('.macro-item').some((li) => li.textContent.includes('UI失败保护宏'));
        return out;
      })()`,
      awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (failureRes.exceptionDetails) throw new Error('失败保护页面脚本异常：' + (failureRes.exceptionDetails.exception?.description || failureRes.exceptionDetails.text));
    failureV = failureRes.result.value;
  } finally {
    fs.rmSync(configPath, { recursive: true, force: true });
    fs.renameSync(heldConfigPath, configPath);
  }

  const recoveryRes = await send('Runtime.evaluate', {
    expression: `(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (s) => document.querySelector(s);
      const $$ = (s) => Array.from(document.querySelectorAll(s));
      const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); } return false; };
      const out = {};
      $('#btnSaveMacro').click();
      out.savedAfterRecovery = await until(() => $$('.macro-item').some((li) => li.textContent.includes('UI失败保护宏')) && $('#macroFormStatus').classList.contains('success'));
      out.draftCleared = $$('#stepList li').length === 0 && $('#macroName').value === '' && !$('#macroFieldset').disabled;
      out.successText = $('#macroFormStatus').textContent;
      return out;
    })()`,
    awaitPromise: true, returnByValue: true, userGesture: true,
  });
  if (recoveryRes.exceptionDetails) throw new Error('恢复保存页面脚本异常：' + (recoveryRes.exceptionDetails.exception?.description || recoveryRes.exceptionDetails.text));
  const recoveryV = recoveryRes.result.value;

  // 8) 390px 窄屏：宏卡片、编辑器及整页均不应横向溢出
  let compactV;
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    const compactRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        await new Promise((r) => setTimeout(r, 150));
        const card = document.querySelector('#macroList').closest('.card');
        const builder = document.querySelector('#macroFieldset');
        return {
          viewport: innerWidth,
          pageWidth: document.documentElement.scrollWidth,
          cardClient: card.clientWidth,
          cardScroll: card.scrollWidth,
          builderClient: builder.clientWidth,
          builderScroll: builder.scrollWidth,
        };
      })()`,
      awaitPromise: true, returnByValue: true,
    });
    compactV = compactRes.result.value;
  } finally {
    await send('Emulation.clearDeviceMetricsOverride');
  }

  check('自动化页签激活', v.activeTabAutomation === true);
  check('模拟设备上线并显示为当前设备', v.deviceListed === true && v.deviceName === '测试手机' && v.tagActive === true, `${v.deviceName}`);
  check('顶部显示「联网设备」且日志标识正确', v.modeBadge === '联网设备', `${v.modeBadge} / ${v.transport}`);
  check('宏区域明确显示当前目标手机', (v.targetHint || '').includes('测试手机') && (v.targetHint || '').includes('运行前请确认'), v.targetHint);
  check('配对码轮换后为 6 位新码', /^\d{6}$/.test(v.pairCode || '') && v.pairCode !== PAIR_CODE, v.pairCode);
  check('API token 在接入面板展示', v.apiTokenShown === true);

  const swipe = deviceCmds.find((c) => c.action === 'swipe' && c.dir === 'up');
  check('快捷指令「上滑」真实下发到设备并被 ack', Boolean(swipe));

  const setVol = deviceCmds.find((c) => c.action === 'setVolume' && c.value === 0);
  check('快捷指令「静音」下发 setVolume 0 并同步界面', Boolean(setVol) && v.volAfterMute === '0', `vol=${v.volAfterMute}`);

  check('自动浏览运行中界面状态正确', /已发 [2-9] 次/.test(v.autoCountText || '') && /运行中/.test(v.autoRunningText || '') && v.btnAutoTextRunning === '停止自动浏览', `${v.autoCountText} / ${v.autoRunningText}`);
  check('自动浏览可停止', v.autoStatusAfterStop === '未运行', v.autoStatusAfterStop);

  const autoSwipes = deviceCmds.filter((c) => c.action === 'swipe' && c.dir === 'up').length;
  check('自动浏览实际产生多次上滑指令', autoSwipes >= 3, `共 ${autoSwipes} 次上滑`);
  check('宏步骤参数联动（选音量时隐藏 X/Y 显示音量）', v.volParamHidden === true);
  check('宏构建器添加两步', v.draftSteps === 2);
  check('草稿实时显示步骤数与等待总时长', (v.draftMeta || '').includes('2 步') && (v.draftMeta || '').includes('650 毫秒'), v.draftMeta);
  check('宏保存到列表并完成运行', v.macroSaved === true && /空闲/.test(v.macroStatusAfter || ''), `${v.macroStatusAfter}`);
  check('宏触发 setVolume 0 指令', deviceCmds.filter((c) => c.action === 'setVolume' && c.value === 0).length >= 2);
  check('运行后清空草稿', v.draftCleared === true);
  check('日志包含上滑 / 静音 / 宏完成', (v.logTail || []).some((t) => t.includes('上滑')) && (v.logTail || []).some((t) => t.includes('音量')) && (v.logTail || []).some((t) => t.includes('宏完成：UI测试宏')));
  check('已有宏可载入编辑器', v.editDraftLoaded === true);
  check('宏步骤可在草稿中上下移动', (v.reorderedDraft || '').startsWith('1. 音量设为 0') && (v.reorderedDraft || '').includes('2. 上滑'), v.reorderedDraft);
  check('宏编辑保存为原宏更新且步骤顺序已持久化', v.editSaved === true && v.editUpdatedNotDuplicated === true && v.editedActions === 'setVolume,swipe', v.editedActions);
  check('保存修改后编辑器恢复新建状态', v.editReset === true);
  check('宏主操作精简且更多菜单保留全部低频操作', v.compactPrimaryActions === 'run,edit,more' && v.moreMenuActions === 'up,down,dup,del', `${v.compactPrimaryActions} / ${v.moreMenuActions}`);
  check('运行中显示停止宏按钮且点击后立即停止', v.stopButtonShown === true && v.stopButtonWorked === true);
  check('保存期间锁定编辑器，真实写入失败时保留草稿且不产生宏', failureV.disabledDuringSave === true && failureV.failedAckShown === true
    && failureV.draftPreserved === true && failureV.notInMacroList === true && (failureV.errorText || '').includes('草稿已保留'), failureV.errorText);
  check('配置恢复后可复用原草稿成功保存', recoveryV.savedAfterRecovery === true && recoveryV.draftCleared === true, recoveryV.successText);
  check('390px 窄屏无页面、宏卡片或编辑器横向溢出', compactV.viewport === 390 && compactV.pageWidth <= 391
    && compactV.cardScroll <= compactV.cardClient + 1 && compactV.builderScroll <= compactV.builderClient + 1, JSON.stringify(compactV));
  check('浏览器控制台零报错', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
  try { chromeHandle.cdp.close(); } catch { /* ignore */ }
  cleanup(failed ? 1 : 0);
}

setTimeout(() => { console.error('测试总超时'); cleanup(1); }, TOTAL_MS).unref();
main().catch((e) => {
  console.error('测试异常：', e.message);
  console.error('--- 服务日志 ---\n' + serverLog().slice(-2000));
  cleanup(1);
});
