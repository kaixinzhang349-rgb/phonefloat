#!/usr/bin/env node
/**
 * PhoneFloat 冒烟测试（零依赖，自隔离安全版）
 *
 * 用无头 Chrome / Edge 打开控制台页面，通过 DevTools 协议派发合成指针事件，
 * 验证核心交互：上滑切换、单击暂停、右键返回、音量 +、滚轮翻页、点赞、老板键与 PiP。
 *
 * 安全规则（指令 §五.9：修复测试脚本默认误连接正式服务的风险）：
 *  1. 默认（不传 URL 参数）本脚本自己启动隔离 server.mjs（PORT=0 OS 随机回环端口 + 独立临时 DATA_DIR），
 *     绝不再默认连接 http://127.0.0.1:5173，也不会在仓库生成 data/；
 *  2. 若显式传入 URL 参数，目标是 5173 端口或非本机回环地址时，除非显式设置环境变量
 *     PF_ALLOW_TARGET_SERVER=1 确认知悉风险，否则拒绝运行（退出码 2，在启动浏览器前退出）；
 *  3. Chrome 使用 --remote-debugging-port=0 与私有临时 profile，杜绝误连其它浏览器调试端口。
 *
 * 用法：
 *   node tools/smoke.mjs
 */
import { startIsolatedServer, launchChromePage, findChromeBinary, sleep } from './test-helpers.mjs';

if (!findChromeBinary()) {
  console.error('未找到 Chrome / Edge，请设置 CHROME_PATH 后重试');
  process.exit(2);
}

let srv = null;
let pageUrl = process.argv[2] || '';

if (pageUrl) {
  let u;
  try { u = new URL(pageUrl); } catch { console.error('传入的 URL 不合法：' + pageUrl); process.exit(2); }
  const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  const isProdPort = u.port === '5173';
  if ((isProdPort || !isLoopback) && process.env.PF_ALLOW_TARGET_SERVER !== '1') {
    console.error(
      `[安全拦截] smoke.mjs 拒绝连接 ${pageUrl}：该目标属于 5173 默认端口或非回环地址，可能连接正式服务与真机。\n` +
      '如确为已隔离的测试实例，请显式设置环境变量 PF_ALLOW_TARGET_SERVER=1 后重跑。'
    );
    process.exit(2);
  }
} else {
  srv = await startIsolatedServer();
  pageUrl = srv.base + '/?tab=devices';
}

let chromeHandle = null;
let socket = null;
let exiting = false;
function cleanup(code) {
  if (exiting) return;
  exiting = true;
  try { socket && socket.close(); } catch { /* ignore */ }
  const p = chromeHandle ? chromeHandle.close() : Promise.resolve();
  p.catch(() => {}).then(() => (srv ? srv.stop() : Promise.resolve())).catch(() => {}).finally(() => process.exit(code));
}

try {
  chromeHandle = await launchChromePage(pageUrl, { width: 1440, height: 1080 });
  const { send, consoleErrors, cdp } = chromeHandle;
  socket = cdp;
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
  } else {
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

    cleanup(failed ? 1 : 0);
  }
} catch (err) {
  console.error('冒烟测试失败：', err.message || err);
  cleanup(1);
}
