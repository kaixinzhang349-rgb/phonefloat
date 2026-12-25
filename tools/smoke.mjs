#!/usr/bin/env node
/**
 * PhoneFloat 冒烟测试（零依赖）
 *
 * 用无头 Chrome / Edge 打开控制台页面，通过 DevTools 协议派发合成指针事件，
 * 验证核心交互：上滑切换、单击暂停、右键返回、音量 +、滚轮翻页、点赞。
 *
 * 用法：
 *   node server.mjs            # 先在另一个终端启动服务
 *   node tools/smoke.mjs       # 再运行本脚本；可用 CHROME_PATH 指定浏览器
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const chromePath = CANDIDATES.find((p) => fs.existsSync(p));
if (!chromePath) {
  console.error('未找到 Chrome / Edge，请设置 CHROME_PATH 后重试');
  process.exit(2);
}

const pageUrl = process.argv[2] || 'http://127.0.0.1:5173/?tab=devices'; // 演示画面/浮窗按钮在高级面板里
const debugPort = 9400 + Math.floor(Math.random() * 200);
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-smoke-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,1080',
    pageUrl,
  ],
  { stdio: 'ignore' }
);

async function waitFor(fn, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch { /* 重试 */ }
    await sleep(150);
  }
  throw new Error('等待超时');
}

function cleanup(code) {
  try { child.kill(); } catch { /* ignore */ }
  setTimeout(() => {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(code);
  }, 400);
}

let socket;
try {
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const list = await res.json();
    return list.find((t) => t.type === 'page' && t.url.startsWith('http')) || null;
  });

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];

  socket.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      consoleErrors.push(d.exception?.description || d.text || 'exception');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(1200);

  const expression = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stage = document.getElementById('stage');
    const phone = document.getElementById('phone');
    const active = () => document.querySelector('.feed-item.active').dataset.i;
    const r = stage.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, isPrimary: true,
      button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
    }));

    const out = { pipSupported: 'documentPictureInPicture' in window };

    // 1) 上滑：指针向上拖 280px
    fire('pointerdown', cx, cy + 120);
    fire('pointermove', cx, cy + 60);
    fire('pointermove', cx, cy - 40);
    fire('pointermove', cx, cy - 160);
    fire('pointerup', cx, cy - 160);
    await sleep(650);
    out.afterSwipeUp = active();

    // 2) 单击：暂停，再点恢复
    fire('pointerdown', cx, cy);
    fire('pointerup', cx, cy);
    await sleep(120);
    out.pausedAfterTap = phone.classList.contains('paused');
    fire('pointerdown', cx, cy);
    fire('pointerup', cx, cy);
    await sleep(120);
    out.pausedAfterSecondTap = phone.classList.contains('paused');

    // 3) 右键返回
    stage.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
    await sleep(100);

    // 4) 音量 +
    const before = document.getElementById('volNum').textContent;
    document.getElementById('volUp').click();
    await sleep(350);
    out.volume = before + ' -> ' + document.getElementById('volNum').textContent;

    // 5) 滚轮翻页
    stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    await sleep(550);
    out.afterWheel = active();

    // 6) 点赞当前条目
    const likeBtn = document.querySelector('.feed-item.active .side-act.like');
    const beforeLikes = likeBtn.querySelector('em').textContent;
    likeBtn.click();
    await sleep(80);
    out.liked = likeBtn.classList.contains('liked');
    out.likes = beforeLikes + ' -> ' + likeBtn.querySelector('em').textContent;

    // 7) 浮窗按钮存在
    out.floatLabel = document.getElementById('btnFloatLabel').textContent;

    // 8) 老板键：伪装成表格并冻结手势
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '\`', bubbles: true, cancelable: true }));
    await sleep(120);
    out.stealthOn = phone.classList.contains('stealth');
    out.stealthBody = document.body.classList.contains('stealth-mode');
    const cover = document.getElementById('stealthCover');
    out.coverVisible = Boolean(cover) && getComputedStyle(cover).display !== 'none';
    const beforeStealth = active();
    fire('pointerdown', cx, cy + 80);
    fire('pointermove', cx, cy - 120);
    fire('pointerup', cx, cy - 120);
    await sleep(500);
    out.stealthBlocksGesture = active() === beforeStealth;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '\`', bubbles: true, cancelable: true }));
    await sleep(120);
    out.stealthOff = !phone.classList.contains('stealth') && !document.body.classList.contains('stealth-mode');

    // 9) 尝试打开置顶浮窗（无头环境下可能被浏览器拒绝，仅作信息记录）
    try {
      document.getElementById('btnFloat').click();
      await sleep(900);
      const pip = documentPictureInPicture.window;
      const moved = document.getElementById('deviceShell') || (pip && pip.document.getElementById('deviceShell'));
      out.pipOpened = Boolean(pip) || Boolean(moved && moved.parentElement.id !== 'floatHost');
      if (out.pipOpened) {
        out.pipBodyClass = moved ? moved.ownerDocument.body.className : '';
        const labelInPip = moved && moved.querySelector('#btnFloatLabel');
        out.floatLabelInPip = labelInPip ? labelInPip.textContent : '';
        if (pip) pip.close();
        await sleep(500);
        const back = document.getElementById('deviceShell');
        out.backInDock = Boolean(back) && back.parentElement.id === 'floatHost';
        const labelBack = document.getElementById('btnFloatLabel');
        out.floatLabelAfterClose = labelBack ? labelBack.textContent : '';
      }
    } catch (e) {
      out.pipNote = String(e);
    }

    out.log = Array.from(document.querySelectorAll('#logList li span')).slice(0, 8).map((s) => s.textContent);
    return out;
  })()`;

  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (result.exceptionDetails) {
    console.error('页面脚本异常：', result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    cleanup(1);
  }

  const v = result.result.value;
  console.log('运行时结果：');
  console.log(JSON.stringify(v, null, 2));

  const checks = [
    ['上滑后切到第 2 条', v.afterSwipeUp === '1'],
    ['单击后暂停', v.pausedAfterTap === true],
    ['再次单击恢复播放', v.pausedAfterSecondTap === false],
    ['音量 +1 生效', /->\s*\d+/.test(v.volume) && Number(v.volume.split('->')[1]) === Number(v.volume.split('->')[0]) + 1],
    ['滚轮向后翻一条', Number(v.afterWheel) === Number(v.afterSwipeUp) + 1],
    ['点赞状态切换', v.liked === true],
    ['点赞数 +1', Number(v.likes.split('->')[1]) === Number(v.likes.split('->')[0]) + 1],
    ['日志记录了上滑', (v.log || []).some((t) => t.includes('上滑'))],
    ['日志记录了返回', (v.log || []).some((t) => t === '返回')],
    ['老板键开启伪装模式', v.stealthOn === true && v.stealthBody === true],
    ['伪装表格可见', v.coverVisible === true],
    ['伪装期间手势被冻结', v.stealthBlocksGesture === true],
    ['老板键再按一次恢复', v.stealthOff === true],
    ['无控制台报错', consoleErrors.length === 0],
  ];

  if (v.pipOpened) {
    checks.push(
      ['浮窗文档带 pip-body 样式类', String(v.pipBodyClass || '').includes('pip-body')],
      ['浮窗内按钮文案变为「收回」', v.floatLabelInPip === '收回'],
      ['关闭浮窗后面板回到停靠区', v.backInDock === true],
      ['收回后按钮文案恢复为「浮窗」', v.floatLabelAfterClose === '浮窗']
    );
  } else {
    console.log('INFO  当前无头环境未实际打开浮窗：', v.pipNote || '浏览器未允许 Document PiP');
  }

  let failed = 0;
  for (const [name, ok] of checks) {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  }
  if (consoleErrors.length) console.log('控制台错误：', consoleErrors);

  socket.close();
  cleanup(failed ? 1 : 0);
} catch (err) {
  console.error('冒烟测试失败：', err.message || err);
  try { if (socket) socket.close(); } catch { /* ignore */ }
  cleanup(1);
}
