#!/usr/bin/env node
/**
 * v2 界面端到端测试：真实浏览器(无头 Chrome) + 真实 server.mjs + 模拟手机设备。
 * 验证：配对与上线显示、快捷指令（上滑/静音）、自动浏览开关与计数、宏构建器保存并运行、无控制台报错。
 * 运行：node tools/ui-v2-test.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TOTAL_MS = 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].filter(Boolean).find((p) => fs.existsSync(p));
if (!CHROME) { console.error('未找到 Chrome/Edge，可设 CHROME_PATH'); process.exit(2); }

const PORT = 6200 + Math.floor(Math.random() * 250);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ui-'));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ui-chrome-'));
const DBG = 9800 + Math.floor(Math.random() * 150);
const PAIR_CODE = '135790';

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR, PAIR_CODE },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

let chrome = null;
let deviceWs = null;
const deviceCmds = [];
let deviceId = '';
let failed = 0;
const checks = [];
const check = (name, ok, extra = '') => { checks.push(Boolean(ok)); if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); };

function cleanup(code) {
  try { deviceWs && deviceWs.close(); } catch { /* ignore */ }
  try { chrome && chrome.kill(); } catch { /* ignore */ }
  try { server.kill(); } catch { /* ignore */ }
  setTimeout(() => {
    for (const dir of [DATA_DIR, PROFILE]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    process.exit(code);
  }, 500);
}

async function main() {
  // 等服务 + 配一台模拟手机
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/health')).ok) break; } catch { /* retry */ }
    await sleep(100);
  }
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

  // 启动无头浏览器并连 CDP
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${DBG}`, `--user-data-dir=${PROFILE}`, '--window-size=1440,1180',
    `${BASE}/?tab=automation`,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 80 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.url.startsWith('http')) || null;
    } catch { /* retry */ }
    if (!target) await sleep(150);
  }
  if (!target) throw new Error('CDP 目标未就绪');

  const cdp = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.addEventListener('open', res, { once: true }); cdp.addEventListener('error', rej, { once: true }); });
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  cdp.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject }); cdp.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(900);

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
    $('#btnRunDraft').click();
    await sleep(1600);
    out.macroSaved = $$('.macro-item').some((li) => li.textContent.includes('UI测试宏'));
    out.macroStatusAfter = $('#macroStatus').textContent;
    out.logTail = $$('#logList li span').slice(0, 12).map((s) => s.textContent);
    out.draftCleared = $$('#stepList li').length === 0 && $('#macroName').value === '';
    return out;
  })()`;

  const res = await send('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) throw new Error('页面脚本异常：' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  const v = res.result.value;

  check('自动化页签激活', v.activeTabAutomation === true);
  check('模拟设备上线并显示为当前设备', v.deviceListed === true && v.deviceName === '测试手机' && v.tagActive === true, `${v.deviceName}`);
  check('顶部显示「联网设备」且日志标识正确', v.modeBadge === '联网设备', `${v.modeBadge} / ${v.transport}`);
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
  check('宏保存到列表并完成运行', v.macroSaved === true && /空闲/.test(v.macroStatusAfter || ''), `${v.macroStatusAfter}`);
  check('宏触发 setVolume 0 指令', deviceCmds.filter((c) => c.action === 'setVolume' && c.value === 0).length >= 2);
  check('运行后清空草稿', v.draftCleared === true);
  check('日志包含上滑 / 静音 / 宏完成', (v.logTail || []).some((t) => t.includes('上滑')) && (v.logTail || []).some((t) => t.includes('音量')) && (v.logTail || []).some((t) => t.includes('宏完成：UI测试宏')));
  check('浏览器控制台零报错', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
  try { cdp.close(); } catch { /* ignore */ }
  cleanup(failed ? 1 : 0);
}

setTimeout(() => { console.error('测试总超时'); cleanup(1); }, TOTAL_MS).unref();
main().catch((e) => {
  console.error('测试异常：', e.message);
  console.error('--- 服务日志 ---\n' + serverLog.slice(-2000));
  cleanup(1);
});
