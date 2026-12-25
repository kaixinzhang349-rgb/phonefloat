#!/usr/bin/env node
/**
 * v2 服务端集成测试（零依赖）：起一个隔离临时服务（PORT=0 OS 分配随机回环端口 + 独立临时 DATA_DIR + 固定测试配对码），
 * 用 Node 22 内置 WebSocket / fetch 同时扮演浏览器、手机设备，验证：
 * 配对鉴权、多设备、指令与 ack、自动浏览、快捷宏、HTTP API、持久化、锁定与离线（D-04）。
 *
 * 隔离安全（新指令 §一 / §五.9）：
 *  - 测试凭据由测试辅助函数从本测试临时 config.json 读取并通过 /api/ws-ticket 换取一次性 ticket 注入（D-04），
 *    被测 server.mjs 没有测试后门；
 *  - 所有设备均为模拟 WS 连接，绝不连接真机或默认 5173 端口。
 *
 * 运行：node tools/device-test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { startIsolatedServer, connectBrowserWs } from './test-helpers.mjs';

const PAIR_CODE = '246810';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await startIsolatedServer({ pairCode: PAIR_CODE });
const PORT = server.port;
const BASE = server.base;
const DATA_DIR = server.dataDir;
const serverLog = server.serverLog;

let failed = 0;
const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok: Boolean(ok) });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
}

function makeWs(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  let opened = false;
  let openErr = null;
  ws.addEventListener('open', () => { opened = true; });
  ws.addEventListener('error', () => { openErr = new Error('ws error'); });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });
  const api = {
    ws,
    open: async () => {
      for (let i = 0; i < 100; i++) {
        if (opened) return;
        if (openErr) throw openErr;
        await sleep(20);
      }
      throw new Error('WebSocket 打开超时');
    },
    send: (obj) => ws.send(JSON.stringify(obj)),
    wait: (pred, desc = '消息', timeout = 5000) => {
      const i = queue.findIndex(pred);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.timer = setTimeout(() => {
          const k = waiters.indexOf(w);
          if (k >= 0) waiters.splice(k, 1);
          reject(new Error('等待超时：' + desc));
        }, timeout);
        waiters.push(w);
      });
    },
    hasQueued: (pred) => queue.some(pred),
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
  return api;
}

async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return r.json();
    } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('服务未就绪');
}

async function pairDevice(code, name, model) {
  const res = await fetch(BASE + '/api/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, model, platform: 'test' }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const cleanup = () => {
  server.stop().finally(() => process.exit(failed ? 1 : 0));
};

(async () => {
  try {
    await waitHealth();

    // 1) 浏览器连接（D-04：由测试辅助函数注入测试专用凭据）
    const browser = await connectBrowserWs(server);
    browser.send({ type: 'hello' });
    const hello = await browser.wait((m) => m.type === 'hello', 'hello');
    check('初始后端为 mock，返回固定配对码', hello.mode === 'mock' && hello.pairCode === PAIR_CODE);
    check('hello 带 API token 与 4 个内置宏', Boolean(hello.apiToken) && Array.isArray(hello.macros) && hello.macros.length === 4);

    // 2) 未授权设备被拒绝
    const badResult = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${PORT}/device?token=pfd_invalid`);
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      w.addEventListener('open', () => finish('opened'));
      w.addEventListener('error', () => finish('rejected'));
      w.addEventListener('close', () => finish('rejected'));
      setTimeout(() => finish('timeout'), 1500);
    });
    check('错误 token 的设备连接被拒绝', badResult === 'rejected', badResult);

    // 3) 配对码错误 / 正确
    const badPair = await pairDevice('000000', '错误设备');
    check('错误配对码返回 403', badPair.status === 403 && badPair.data.ok === false);

    const p1 = await pairDevice(PAIR_CODE, '测试手机', 'Pixel 9');
    check('固定配对码可配对并返回 token', p1.status === 200 && p1.data.ok === true && /^pfd_/.test(p1.data.token || ''));

    const pairMsg = await browser.wait((m) => m.type === 'pair', '新配对码广播');
    check('配对后自动轮换配对码并广播', pairMsg.code !== PAIR_CODE && pairMsg.code.length === 6);

    // 4) 设备 1 上线
    const dev1 = makeWs(`ws://127.0.0.1:${PORT}/device?token=${encodeURIComponent(p1.data.token)}`);
    await dev1.open();
    dev1.send({ type: 'hello', model: 'Pixel 9', android: '15', volume: 7, maxVolume: 15 });
    const s1 = await browser.wait((m) => m.type === 'state' && m.mode === 'device' && m.devices.some((d) => d.id === p1.data.deviceId && d.online) && m.volume === 7, '设备1上线状态');
    check('设备上线后切换为 device 后端', s1.mode === 'device' && s1.activeDeviceId === p1.data.deviceId && s1.volume === 7);

    // 5) 指令 + ack（浏览器 → 设备 → 浏览器）
    browser.send({ type: 'cmd', action: 'swipe', dir: 'up' });
    const c1 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe', '设备1收到 swipe');
    check('设备收到 swipe 指令（含 id/dir）', typeof c1.id === 'number' && c1.dir === 'up');
    dev1.send({ type: 'ack', id: c1.id, ok: true, detail: 'sim' });
    const a1 = await browser.wait((m) => m.type === 'ack' && m.action === 'swipe', '浏览器收到 ack');
    check('浏览器收到设备 ack', a1.ok === true);

    // 6) 双设备：换配对码 → 配设备 2 → 不抢占 → 显式切换双向验证
    browser.send({ type: 'newPairCode' });
    const pair2 = await browser.wait((m) => m.type === 'pair' && m.code !== pairMsg.code, '第二个配对码');
    const p2 = await pairDevice(pair2.code, '备用机', 'Mi 15');
    check('第二个设备配对成功（与第一个独立 token）', p2.status === 200 && p2.data.token !== p1.data.token && p2.data.deviceId !== p1.data.deviceId);

    const dev2 = makeWs(`ws://127.0.0.1:${PORT}/device?token=${encodeURIComponent(p2.data.token)}`);
    await dev2.open();
    dev2.send({ type: 'hello', model: 'Mi 15', android: '15', volume: 5, maxVolume: 15 });
    const s2 = await browser.wait((m) => m.type === 'state' && m.devices.length === 2 && m.devices.every((d) => d.online) && m.activeDeviceId === p1.data.deviceId, '设备2上线不抢占');
    // 【D-04 断言差异说明】原断言为「第二台设备上线后自动成为当前设备」，与 D-04「新设备上线不得抢占用户手动选择的设备」冲突，故更新为：
    check('第二台设备上线不抢占当前已选设备（D-04）', s2.activeDeviceId === p1.data.deviceId && s2.device === '测试手机');
    // 同时补充显式切换双向覆盖，保证原「多设备可切换」业务测试不缩水：
    browser.send({ type: 'selectDevice', id: p2.data.deviceId });
    const s2b = await browser.wait((m) => m.type === 'state' && m.activeDeviceId === p2.data.deviceId, '显式切到设备2');
    check('可显式选择切换到第二台设备', s2b.device === '备用机');

    browser.send({ type: 'selectDevice', id: p1.data.deviceId });
    const s3 = await browser.wait((m) => m.type === 'state' && m.activeDeviceId === p1.data.deviceId, '切回设备1');
    check('多设备可切换当前设备', s3.device === '测试手机');

    browser.send({ type: 'cmd', action: 'swipe', dir: 'down' });
    const c2 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'down', '设备1收到 swipe down');
    dev1.send({ type: 'ack', id: c2.id, ok: true });
    await browser.wait((m) => m.type === 'ack' && m.action === 'swipe', '切设备后 ack', 3000);
    await sleep(150);
    check('指令只发给当前选中的设备', !dev2.hasQueued((m) => m.type === 'cmd'));

    // 7) 设置音量 → state 广播（确认 ack 成功后才提交真实音量缓存）
    browser.send({ type: 'cmd', action: 'setVolume', value: 3 });
    const c3 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 3, '设备1收到 setVolume');
    dev1.send({ type: 'ack', id: c3.id, ok: true });
    const s4 = await browser.wait((m) => m.type === 'state' && m.volume === 3, '音量 state');
    check('setVolume 状态同步', s4.volume === 3);

    // 8) 自定义宏（保存并运行）
    browser.send({
      type: 'saveMacro',
      macro: { name: '测试宏', steps: [{ action: 'swipe', dir: 'up', waitMs: 40 }, { action: 'setVolume', value: 0, waitMs: 0 }] },
      run: true,
    });
    const m1 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe', '宏步骤1');
    dev1.send({ type: 'ack', id: m1.id, ok: true });
    const m2 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 0, '宏步骤2');
    dev1.send({ type: 'ack', id: m2.id, ok: true });
    const doneEvt = await browser.wait((m) => m.type === 'event' && m.text.includes('宏完成：测试宏'), '宏完成事件', 5000);
    const macrosMsg = await browser.wait((m) => m.type === 'macros' && m.macros.some((x) => x.name === '测试宏'), 'macros 广播', 3000);
    const s5 = await browser.wait((m) => m.type === 'state' && m.volume === 0, '宏后 state', 3000);
    check('宏保存、顺序执行并广播完成', Boolean(doneEvt) && macrosMsg.macros.length === 5 && s5.volume === 0);

    // 8b) 长等待中的宏可停止：已处理第 1 步后，后续 home/back 不得下发
    browser.send({
      type: 'saveMacro',
      macro: { name: '可停止宏', steps: [{ action: 'setVolume', value: 1, waitMs: 10000 }, { action: 'home', waitMs: 0 }, { action: 'back', waitMs: 0 }] },
      run: true,
    });
    const stopSaved = await browser.wait((m) => m.type === 'macros' && m.macros.some((x) => x.name === '可停止宏'), '可停止宏保存广播');
    const stopMacroId = stopSaved.macros.find((x) => x.name === '可停止宏').id;
    const stopStep = await dev1.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 1, '可停止宏第1步');
    dev1.send({ type: 'ack', id: stopStep.id, ok: true });
    browser.send({ type: 'stopMacro' });
    const stopAck = await browser.wait((m) => m.type === 'macroStopAck' && m.ok === true, '停止宏 ACK');
    const stoppedEvt = await browser.wait((m) => m.type === 'event' && m.text.includes('宏已停止：可停止宏'), '宏已停止事件', 3000);
    const stoppedRoutine = await browser.wait((m) => m.type === 'routine' && m.macro && m.macro.running === false, '宏停止后 routine', 3000);
    await sleep(250);
    check('宏等待阶段可立即停止并复位状态', stopAck.cancelling === true && Boolean(stoppedEvt) && stoppedRoutine.macro.running === false);
    check('停止宏后剩余 home/back 步骤零下发', !dev1.hasQueued((m) => m.type === 'cmd' && (m.action === 'home' || m.action === 'back')));
    browser.send({ type: 'deleteMacro', id: stopMacroId });
    await browser.wait((m) => m.type === 'macros' && m.macros.length === 5 && !m.macros.some((x) => x.name === '可停止宏'), '删除可停止宏');

    // 8c) 宏绑定启动时设备：运行中切换到手机2，剩余步骤不得跨设备续跑
    browser.send({
      type: 'saveMacro',
      macro: { name: '切换保护宏', steps: [{ action: 'setVolume', value: 2, waitMs: 10000 }, { action: 'swipe', dir: 'down', waitMs: 0 }, { action: 'back', waitMs: 0 }] },
      run: true,
    });
    const switchSaved = await browser.wait((m) => m.type === 'macros' && m.macros.some((x) => x.name === '切换保护宏'), '切换保护宏保存广播');
    const switchMacroId = switchSaved.macros.find((x) => x.name === '切换保护宏').id;
    const switchStep = await dev1.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 2, '切换保护宏第1步');
    dev1.send({ type: 'ack', id: switchStep.id, ok: true });
    browser.send({ type: 'selectDevice', id: p2.data.deviceId });
    const switchStopped = await browser.wait((m) => m.type === 'event' && m.text.includes('宏已停止：切换保护宏'), '切设备取消宏事件', 3000);
    await sleep(250);
    check('运行中切换设备会取消原宏', Boolean(switchStopped));
    check('切换设备后宏剩余步骤在两台手机均零续发',
      !dev1.hasQueued((m) => m.type === 'cmd' && ((m.action === 'swipe' && m.dir === 'down') || m.action === 'back'))
      && !dev2.hasQueued((m) => m.type === 'cmd'));
    browser.send({ type: 'selectDevice', id: p1.data.deviceId });
    await browser.wait((m) => m.type === 'state' && m.activeDeviceId === p1.data.deviceId, '恢复设备1为当前设备');
    browser.send({ type: 'deleteMacro', id: switchMacroId });
    await browser.wait((m) => m.type === 'macros' && m.macros.length === 5 && !m.macros.some((x) => x.name === '切换保护宏'), '删除切换保护宏');

    // 9) 自动浏览（1s×2 次）→ 停止
    browser.send({ type: 'runAuto', intervalSec: 1, jitterPct: 0 });
    const aTick1 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'up', '自动浏览第1次', 3000);
    dev1.send({ type: 'ack', id: aTick1.id, ok: true });
    const aTick2 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'up', '自动浏览第2次', 3000);
    dev1.send({ type: 'ack', id: aTick2.id, ok: true });
    browser.send({ type: 'stopAuto' });
    const rStop = await browser.wait((m) => m.type === 'routine' && m.auto && m.auto.running === false && m.auto.count >= 2, '自动浏览停止', 3000);
    check('自动浏览循环发送并可停止、计数正确', rStop.auto.count >= 2);

    // 10) HTTP API
    const noAuth = await fetch(BASE + '/api/command', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'back' }) });
    check('HTTP API 缺少 token 返回 401', noAuth.status === 401);

    const apiReq = fetch(BASE + '/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-token': hello.apiToken },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.45 }),
    });
    const c4 = await dev1.wait((m) => m.type === 'cmd' && m.action === 'tap', 'HTTP API tap 到设备', 4000);
    dev1.send({ type: 'ack', id: c4.id, ok: true });
    const apiRes = await apiReq;
    const apiJson = await apiRes.json();
    check('HTTP API 携带 token 可下发指令并拿到 ack', apiRes.status === 200 && apiJson.ok === true && c4.x === 0.5 && c4.y === 0.45);

    const stRes = await fetch(BASE + '/api/status', { headers: { 'x-api-token': hello.apiToken } });
    const stJson = await stRes.json();
    check('HTTP /api/status 返回三端状态', stRes.status === 200 && stJson.ok === true && stJson.mode === 'device' && stJson.devices.length === 2);

    // 11) 持久化文件：token 只存哈希
    const cfgText = fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8');
    const cfg = JSON.parse(cfgText);
    check('配置持久化：设备数/宏数正确', cfg.devices.length === 2 && cfg.macros.length === 5);
    check('设备 token 仅保存 sha256 哈希，不落明文', !cfgText.includes(p1.data.token) && !cfgText.includes(p2.data.token) && cfg.devices.every((d) => /^[0-9a-f]{64}$/.test(d.tokenHash)));

    // 12) 设备全部离线：UI 无在线目标展示，但指令路由锁定目标返回 OFFLINE 不静默执行 Mock（D-04）
    dev1.close();
    dev2.close();
    const s6 = await browser.wait((m) => m.type === 'state' && m.mode === 'mock' && m.devices.every((d) => !d.online) && m.activeDeviceId === null, '离线状态', 4000);
    // 【D-04 断言差异说明】保留原展示层「无在线 device 时 mode=mock、activeDeviceId=null」断言，但移除「隐含指令回退 mock 执行」语义：
    check('设备全部离线后无在线 device 目标（展示层无在线连接）', s6.mode === 'mock' && s6.activeDeviceId === null);
    const offRes = await fetch(BASE + '/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-token': hello.apiToken },
      body: JSON.stringify({ action: 'swipe', dir: 'up' }),
    });
    const offJson = await offRes.json();
    check('锁定目标离线时指令返回 OFFLINE 且不执行 Mock（D-04）', offJson.ok === false && offJson.errorCode === 'OFFLINE' && offJson.status === 'OFFLINE');

    // 13) 用旧 token 重新连接（锁定目标重连自动恢复控制）
    const dev1b = makeWs(`ws://127.0.0.1:${PORT}/device?token=${encodeURIComponent(p1.data.token)}`);
    await dev1b.open();
    const s7 = await browser.wait((m) => m.type === 'state' && m.mode === 'device' && m.activeDeviceId === p1.data.deviceId, '旧 token 重连', 4000);
    check('已配对 token 重连后恢复 device 模式', s7.mode === 'device');

    // 14) 自动浏览点赞策略（likeEvery=1 → 每次上滑后点一次赞位 93%,63%）
    browser.send({ type: 'runAuto', intervalSec: 1, jitterPct: 0, likeEvery: 1 });
    const lk1 = await dev1b.wait((m) => m.type === 'cmd' && m.action === 'swipe', '点赞策略-上滑', 5000);
    dev1b.send({ type: 'ack', id: lk1.id, ok: true });
    const lkTap = await dev1b.wait((m) => m.type === 'cmd' && m.action === 'tap', '点赞策略-点赞点击', 5000);
    dev1b.send({ type: 'ack', id: lkTap.id, ok: true });
    const rLike = await browser.wait((m) => m.type === 'routine' && m.auto && m.auto.running && m.auto.likeEvery === 1 && (m.auto.likes || 0) >= 1, '点赞策略 routine', 5000);
    browser.send({ type: 'stopAuto' });
    await browser.wait((m) => m.type === 'routine' && m.auto && m.auto.running === false && m.auto.likeEvery === 1, '点赞策略停止', 5000);
    check('自动浏览点赞策略：每 N 次上滑点一次赞位', Boolean(lkTap) && lkTap.x === 0.93 && lkTap.y === 0.63 && rLike.auto.likes >= 1);

    // 15) 宏复制 + 排序
    browser.send({ type: 'duplicateMacro', id: 'preset-mute' });
    const dupMsg = await browser.wait((m) => m.type === 'macros' && m.macros.some((x) => /副本$/.test(x.name || '') && !x.builtin), '宏复制广播', 3000);
    const copyIdx = dupMsg.macros.findIndex((x) => x.name === '一键静音 副本');
    const copyId = dupMsg.macros[copyIdx].id;
    check('宏可复制（副本非内置、含原步骤）', copyIdx > 0 && dupMsg.macros[copyIdx].builtin === false && dupMsg.macros[copyIdx].steps.length === 1, dupMsg.macros[copyIdx].name);

    browser.send({ type: 'moveMacro', id: copyId, dir: 'up' });
    const moveMsg = await browser.wait((m) => m.type === 'macros' && m.macros.findIndex((x) => x.id === copyId) === copyIdx - 1, '宏上移广播', 3000);
    check('宏可排序（上移一位）', moveMsg.macros.findIndex((x) => x.id === copyId) === copyIdx - 1);

    // 16) HTTP API 扩展：/api/macros、/api/auto、/api/macros/run
    const hdr = { 'content-type': 'application/json', 'x-api-token': hello.apiToken };
    const mlist = await fetch(BASE + '/api/macros', { headers: hdr });
    const mlistJ = await mlist.json();
    check('HTTP GET /api/macros 返回宏列表', mlist.status === 200 && mlistJ.ok === true && Array.isArray(mlistJ.macros) && mlistJ.macros.length >= 6, `${mlistJ.macros ? mlistJ.macros.length : '?'} 个`);

    const stopRes = await fetch(BASE + '/api/auto', { method: 'POST', headers: hdr, body: JSON.stringify({ action: 'stop' }) });
    const stopJ = await stopRes.json();
    check('HTTP POST /api/auto 可停止自动浏览', stopRes.status === 200 && stopJ.ok === true && stopJ.running === false);

    const runReq = fetch(BASE + '/api/macros/run', { method: 'POST', headers: hdr, body: JSON.stringify({ id: 'preset-mute' }) });
    const mr = await dev1b.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 0, 'HTTP 运行宏步骤', 5000);
    dev1b.send({ type: 'ack', id: mr.id, ok: true });
    const runRes = await runReq;
    const runJ = await runRes.json();
    check('HTTP POST /api/macros/run 可运行宏', runRes.status === 200 && runJ.ok === true && runJ.name === '一键静音');

    const failedMacroReq = fetch(BASE + '/api/macros/run', { method: 'POST', headers: hdr, body: JSON.stringify({ id: 'preset-mute' }) });
    const failedMacroStep = await dev1b.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 0, 'HTTP 宏失败步骤', 5000);
    dev1b.send({ type: 'ack', id: failedMacroStep.id, ok: false, errorCode: 'EXEC_FAILED', detail: '模拟执行失败' });
    const failedMacroRes = await failedMacroReq;
    const failedMacroJson = await failedMacroRes.json();
    check('HTTP 宏失败不再误报成功，返回真实步数', failedMacroRes.status === 200 && failedMacroJson.ok === false
      && failedMacroJson.okSteps === 0 && failedMacroJson.failedSteps === 1 && failedMacroJson.completedSteps === 1 && failedMacroJson.totalSteps === 1);

    // 17) API token 轮换：新 token 生效、旧 token 立即失效（仅隔离测试实例）
    const rotRes = await fetch(BASE + '/api/token/rotate', { method: 'POST', headers: hdr, body: '{}' });
    const rotJ = await rotRes.json();
    const newTok = rotJ.apiToken;
    check('HTTP POST /api/token/rotate 返回新 token', rotRes.status === 200 && rotJ.ok === true && typeof newTok === 'string' && newTok !== hello.apiToken && /^pf_/.test(newTok));
    const oldTry = await fetch(BASE + '/api/status', { headers: hdr });
    check('轮换后旧 token 立即失效（401）', oldTry.status === 401);
    const newTry = await fetch(BASE + '/api/status', { headers: { 'x-api-token': newTok } });
    const newJ = await newTry.json();
    check('轮换后新 token 可用', newTry.status === 200 && newJ.ok === true);

    // 18) 审计日志落盘（JSON 行；不含 token）
    const auditPath = path.join(DATA_DIR, 'audit.jsonl');
    const auditText = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    const auditLines = auditText.split('\n').filter(Boolean);
    check('审计日志落盘（JSON 行，且不含任何 token）', auditLines.length >= 5 && auditLines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }) && !auditText.includes(newTok) && !auditText.includes(hello.apiToken) && auditText.includes('api.command'));

    browser.close();
    dev1b.close();
  } catch (e) {
    failed++;
    console.error('测试异常：', e.message);
    console.error('--- 服务日志 ---\n' + serverLog().slice(-2500));
  }

  console.log(`\n${results.length - failed}/${results.length} 项通过`);
  cleanup();
})();
