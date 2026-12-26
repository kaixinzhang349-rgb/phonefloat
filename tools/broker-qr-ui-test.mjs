#!/usr/bin/env node
/**
 * broker-qr-ui-test.mjs — AP-6a 阶段 4（F08/F09）Web 二维码配对无头 Chrome UI 测试
 *
 * 真实组件：隔离 server.mjs 子进程（127.0.0.1:0 + 临时 DATA_DIR + PAIR_BROKER_HTTP=1）+ 独立无头 Chrome（DevToolsActivePort）。
 * 测试专用注入仅发生在测试浏览器内（包装 qrcode/WebSocket/fetch 以观测负载与验证前端错误分支），被测产品代码无任何测试钩子。
 * 日志绝不打印完整 secret / 完整 V2 URI / 明文 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startIsolatedServer, launchChromePage, waitForPage, findChromeBinary, ROOT } from './test-helpers.mjs';
import { createSharedController } from '../src/shared-controller.mjs';
import { isPrivateLanIPv4 } from '../src/connection-manager.mjs';

const TOTAL_MS = 120_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!findChromeBinary()) { console.error('未找到 Chrome/Edge，可设 CHROME_PATH'); process.exit(2); }

let failed = 0;
const checks = [];
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed += 1;
  // extra 由调用方保证不含 secret/完整 URI
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

function decryptEnvelopeNode(envObj, privateKeyHex, pairingId, deviceNonce) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(privateKeyHex, 'hex'));
  const shared = ecdh.computeSecret(Buffer.from(envObj.ephPubKey, 'base64url'));
  const ikm = Buffer.concat([Buffer.alloc(32 - shared.length), shared]);
  const salt = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x3a]), Buffer.from(deviceNonce, 'utf8')]))
    .digest();
  const key = crypto.hkdfSync('sha256', ikm, salt, Buffer.from('phonefloat-broker-token-envelope-v1', 'utf8'), 32);
  const aad = Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x7c]), Buffer.from(deviceNonce, 'utf8')]);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envObj.iv, 'base64url'));
  d.setAAD(aad);
  d.setAuthTag(Buffer.from(envObj.tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(envObj.ciphertext, 'base64url')), d.final()]).toString('utf8');
}

function getBaseline96Ids() {
  const html = execFileSync('git', ['show', '0bd01cf:web/index.html'], { cwd: ROOT, encoding: 'utf8' });
  const all = Array.from(new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g)).map((m) => m[1])));
  const sceneIds = new Set(['btnSceneSwitchView', 'sceneHomeRoot', 'classicWorkspaceWrap']);
  const ids = all.filter((id) => !sceneIds.has(id)).sort();
  if (ids.length !== 96) throw new Error('基线 96 旧 DOM ID 提取数量异常：' + ids.length);
  return ids;
}

async function postJson(base, urlPath, body, headers = {}) {
  const r = await fetch(base + urlPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => null);
  return { status: r.status, body: j, headers: r.headers };
}

const PAIR_CODE = '246801';
const RELAY_PUBLIC_URL = 'ws://127.0.0.1:19977/relay';
const srv = await startIsolatedServer({
  pairCode: PAIR_CODE,
  extraEnv: { PAIR_BROKER_HTTP: '1', RELAY_PUBLIC_URL, PAIR_CODE },
});
const BASE = srv.base;

let chromeHandle = null;
const extraChromeHandles = [];
const extraServerStoppers = [];
let exiting = false;
function cleanup(code) {
  if (exiting) return;
  exiting = true;
  const jobs = [];
  if (chromeHandle) jobs.push(chromeHandle.close().catch(() => {}));
  for (const h of extraChromeHandles) jobs.push(h.close().catch(() => {}));
  Promise.all(jobs)
    .then(() => Promise.all(extraServerStoppers.map((fn) => Promise.resolve().then(fn).catch(() => {}))))
    .then(() => srv.stop()).catch(() => {}).finally(() => process.exit(code));
}
setTimeout(() => { console.error('测试总超时'); cleanup(1); }, TOTAL_MS).unref();

async function pageEval(expression) {
  const res = await chromeHandle.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) {
    throw new Error('页面脚本异常：' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result.value;
}

async function phoneScanAndConfirm(uri, approved = true) {
  const u = new URL(uri);
  const pairingId = u.searchParams.get('pairingId');
  const secret = u.searchParams.get('secret');
  const serverFromQr = u.searchParams.get('server');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const clientPubKey = ecdh.getPublicKey().toString('base64url');
  const deviceNonce = crypto.randomBytes(32).toString('base64url');
  const p1 = await postJson(BASE, '/api/pair/broker/begin', { pairingId, secret, deviceNonce, clientPubKey, deviceName: 'UI扫码机' });
  if (p1.status !== 200 || !p1.body || !p1.body.ok) {
    throw new Error('P1 扫码失败 status=' + p1.status + ' code=' + (p1.body && p1.body.errorCode));
  }
  const p2 = await postJson(BASE, '/api/pair/broker/confirm', { pairingId, secret, deviceNonce, approved });
  let decryptedToken = null;
  if (approved && p2.status === 200 && p2.body && p2.body.ok) {
    decryptedToken = decryptEnvelopeNode(p2.body.tokenEnvelope, ecdh.getPrivateKey('hex'), pairingId, deviceNonce);
  }
  return { pairingId, p1, p2, decryptedToken, serverFromQr };
}

async function main() {
  const baselineIds = getBaseline96Ids();

  // 静态源码约束：office.js 无 sessionStorage 写入，localStorage.setItem 仍仅原高级开关 1 处，不含 console.log 输出 URI/secret
  const officeSrc = fs.readFileSync(path.join(ROOT, 'web', 'office.js'), 'utf8');
  const lsWrites = (officeSrc.match(/localStorage\.setItem\(/g) || []).length;
  check('F08 静态约束：office.js 零 sessionStorage 写、localStorage.setItem 仅原高级开关 1 处、secret 不入 S.pairCode',
    lsWrites === 1 && !officeSrc.includes('sessionStorage.setItem') && !/S\.pairCode\s*=\s*[^;]*secret/.test(officeSrc));

  chromeHandle = await launchChromePage(`${BASE}/?tab=devices`, { width: 1440, height: 1180 });
  const { send, consoleErrors } = chromeHandle;

  // 在页面任何业务脚本执行前注入测试观测器（只记录 WS 收发文本；不修改业务消息）
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(function(){
      window.__wsSent = [];
      window.__wsRecv = [];
      const OrigWS = window.WebSocket;
      window.WebSocket = new Proxy(OrigWS, {
        construct(target, args) {
          const ws = Reflect.construct(target, args, target);
          ws.addEventListener('message', (ev) => { try { window.__wsRecv.push(String(ev.data)); } catch (e) {} });
          const origSend = ws.send.bind(ws);
          ws.send = function(data) { try { window.__wsSent.push(String(data)); } catch (e) {} return origSend(data); };
          return ws;
        }
      });
    })();`,
  });
  await send('Page.reload', { ignoreCache: true });
  // 轮询等应用脚本完成首屏渲染（有界等待，超时后仍由下方断言判定，不掩盖真实缺陷）：固定 sleep 在慢机器上会导致 F08 误报。
  await waitForPage(chromeHandle,
    "document.readyState === 'complete' && !!window.PF && !!document.querySelector('#pairQr') && /^data:image\\//.test(document.querySelector('#pairQr').src || '')",
    { timeoutMs: 12000 });
  await sleep(200);

  // 1) 默认 legacy + 96 旧 DOM ID + 默认 QR 与基线公式逐字节一致
  const init = await pageEval(`(async () => {
    const $ = (s) => document.querySelector(s);
    const ids = ${JSON.stringify(baselineIds)};
    const missingIds = ids.filter((id) => !document.getElementById(id));
    const sel = $('#pairQrModeSelect');
    const pairCodeText = $('#pairCode').textContent;
    const origin = location.origin.replace(/\\/+$/, '');
    const expectedPayload = 'phonefloat://pair?server=' + encodeURIComponent(origin) + '&code=' + encodeURIComponent(pairCodeText);
    const qr = window.qrcode(0, 'M');
    qr.addData(expectedPayload);
    qr.make();
    const expectedUrl = qr.createDataURL(4, 2);
    // 包装 qrcode 以捕获后续 addData 的原始字符串负载（仅测试内存观测）
    window.__qrPayloads = [];
    const origQ = window.qrcode;
    window.qrcode = function(t, e) {
      const inst = origQ(t, e);
      const origAdd = inst.addData.bind(inst);
      inst.addData = function(d) { window.__qrPayloads.push(String(d)); return origAdd(d); };
      return inst;
    };
    return {
      missingIds, count: ids.length,
      selectExists: Boolean(sel), modeValue: sel ? sel.value : '',
      optionLegacySelected: sel ? sel.options[sel.selectedIndex].value === 'legacy' : false,
      pairCodeText, legacyMatch: $('#pairQr').src === expectedUrl && $('#simpleQr').src === expectedUrl,
      legacyVisibility: $('#pairQr').style.visibility === 'visible' && $('#simpleQr').style.visibility === 'visible',
      qrModeHintOk: $('#pairQrModeHint') && $('#pairQrModeHint').textContent.length > 0,
      refreshHiddenInLegacy: $('#btnBrokerPairRefresh') && $('#btnBrokerPairRefresh').hidden === true,
      degradedHiddenInitially: $('#pairSecurityDegraded') && $('#pairSecurityDegraded').hidden === true,
    };
  })()`);
  check('F09 新增 pairQrModeSelect 与提示节点存在且默认 legacy，基线 96 个旧 DOM ID 0 缺失',
    init.selectExists && init.modeValue === 'legacy' && init.optionLegacySelected && init.count === 96 && init.missingIds.length === 0,
    'missing=' + init.missingIds.join(','));
  check('F08 默认 legacy 二维码与基线 URI 公式逐字节一致（simpleQr/pairQr 同步显示），模式提示与降级条初始态正确',
    init.legacyMatch && init.legacyVisibility && init.qrModeHintOk && init.refreshHiddenInLegacy && init.degradedHiddenInitially);

  // 2) 切换 broker：B1 真实创建 → V2 URI 长度恒等式 → secret 零落盘零广播零 DOM 明文
  const b1ui = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const sel = $('#pairQrModeSelect');
    sel.value = 'broker';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const v2 = window.__qrPayloads.filter((x) => x.includes('phonefloat://pair?v=2&'));
      if (v2.length && $('#pairQr').style.visibility === 'visible') break;
      await sleep(60);
    }
    const v2s = window.__qrPayloads.filter((x) => x.includes('phonefloat://pair?v=2&'));
    const uri = v2s[v2s.length - 1] || '';
    const u = uri ? new URL(uri) : null;
    const secretVal = u ? u.searchParams.get('secret') : '';
    const pidVal = u ? u.searchParams.get('pairingId') : '';
    const serverVal = u ? u.searchParams.get('server') : '';
    const encServer = encodeURIComponent(serverVal || '');
    const uriBytes = uri ? new TextEncoder().encode(uri).length : 0;
    const lsDump = JSON.stringify(localStorage) + '|' + Array.from({length: localStorage.length}, (_, i) => localStorage.getItem(localStorage.key(i))).join('|');
    const ssDump = JSON.stringify(sessionStorage);
    const wsDump = (window.__wsSent || []).join('\\n') + '\\n' + (window.__wsRecv || []).join('\\n');
    const htmlDump = document.documentElement.innerHTML;
    return {
      uri, src: $('#pairQr').src, qrCount: v2s.length,
      hasV2: v2s.length > 0, proto: u ? u.protocol : '', host: u ? u.host : '',
      v: u ? u.searchParams.get('v') : null,
      hasCodeParam: u ? u.searchParams.has('code') : true,
      hasTokenParam: u ? u.searchParams.has('token') : true,
      pidLen: pidVal ? pidVal.length : 0, pidOk: /^pp_[0-9a-f]{32}$/.test(pidVal || ''),
      secLen: secretVal ? secretVal.length : 0, secOk: /^[A-Za-z0-9_-]{32}$/.test(secretVal || ''),
      serverVal, expOk: Number(u && u.searchParams.get('exp')) > Date.now(),
      encServerLen: encServer.length, uriBytes, byteFormulaOk: uriBytes === 133 + encServer.length && uriBytes <= 333,
      secretInLs: Boolean(secretVal) && lsDump.includes(secretVal),
      secretInSs: Boolean(secretVal) && ssDump.includes(secretVal),
      pidInLs: Boolean(pidVal) && lsDump.includes(pidVal),
      secretInWs: Boolean(secretVal) && wsDump.includes(secretVal),
      uriInWs: Boolean(uri) && wsDump.includes(uri),
      secretInDom: Boolean(secretVal) && htmlDump.includes(secretVal),
      secretInPairCodeDom: $('#pairCode').textContent.includes(secretVal) || $('#simplePairCode').textContent.includes(secretVal),
      pairCodeStill6Digits: /^\\d{6}$/.test($('#pairCode').textContent),
      statusText: $('#pairBrokerStatus').textContent,
      statusVisible: !$('#pairBrokerStatus').hidden,
      refreshVisibleInBroker: !$('#btnBrokerPairRefresh').hidden,
      simpleQrMirrors: $('#simpleQr').src === $('#pairQr').src,
      titleHasNoSecret: !$('#pairQr').title.includes(secretVal),
    };
  })()`);
  check('F08 broker 模式生成 V2 URI：protocol/host/v/pairingId(35)/secret(32)/exp 合法，无 code/token 参数，字节数 = 133 + encServer.length 且 ≤333',
    b1ui.hasV2 && b1ui.proto === 'phonefloat:' && b1ui.host === 'pair' && b1ui.v === '2'
    && !b1ui.hasCodeParam && !b1ui.hasTokenParam && b1ui.pidOk && b1ui.pidLen === 35 && b1ui.secOk && b1ui.secLen === 32
    && b1ui.expOk && b1ui.byteFormulaOk,
    `uriBytes=${b1ui.uriBytes} encServer=${b1ui.encServerLen} pidLen=${b1ui.pidLen} secLen=${b1ui.secLen}`);
  check('F08 secret 安全边界：零 localStorage、零 sessionStorage、零 WS 收发帧、零 DOM innerHTML 明文、不进 pairCode、不出现在 title',
    !b1ui.secretInLs && !b1ui.secretInSs && !b1ui.pidInLs && !b1ui.secretInWs && !b1ui.uriInWs
    && !b1ui.secretInDom && !b1ui.secretInPairCodeDom && b1ui.pairCodeStill6Digits && b1ui.titleHasNoSecret);
  check('F08 broker 模式状态节点显示「等待手机扫码」且刷新按钮可见，simpleQr 与 pairQr 同步',
    b1ui.statusVisible && b1ui.statusText.includes('等待手机扫码') && b1ui.refreshVisibleInBroker && b1ui.simpleQrMirrors);

  // 验证 WS 后续广播也不带 secret（主动发一条指令触发广播后再查）
  await pageEval(`(() => { window.PF.send({ type: 'setVolume', value: 3 }); return true; })()`);
  await sleep(400);
  const wsLeakAfter = await pageEval(`(() => {
    const all = (window.__wsSent || []).join('\\n') + '\\n' + (window.__wsRecv || []).join('\\n');
    const u = new URL(${JSON.stringify(b1ui.uri)});
    return { leak: all.includes(u.searchParams.get('secret')) || all.includes(${JSON.stringify(b1ui.uri)}) };
  })()`);
  check('F08 触发实时 WS 指令/状态广播后，WS 帧仍零 secret 零完整 V2 URI', wsLeakAfter.leak === false);

  // 3) 连续两次 broker QR data URL 与 pairingId 不同（缓存键修复），第一张密钥被替换清除
  const b1Second = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const before = $('#pairQr').src;
    $('#btnBrokerPairRefresh').click();
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      if ($('#pairQr').src && $('#pairQr').src !== before && $('#pairQr').style.visibility === 'visible') break;
      await sleep(60);
    }
    const v2s = window.__qrPayloads.filter((x) => x.includes('phonefloat://pair?v=2&'));
    const uri2 = v2s[v2s.length - 1];
    const u2 = new URL(uri2);
    return { src1Changed: $('#pairQr').src !== before, src2: $('#pairQr').src, uri2, pid2: u2.searchParams.get('pairingId') };
  })()`);
  const pid1 = new URL(b1ui.uri).searchParams.get('pairingId');
  check('F08 qrCacheKey 纳入 mode+pairingId/expiresAt：连续两次 broker QR data URL 与 pairingId 均不同',
    b1Second.src1Changed && b1Second.src2 !== b1ui.src && b1Second.pid2 !== pid1 && b1Second.uri2 !== b1ui.uri);

  // 4) 用第二张二维码 URI 真跑手机扫码（P1 begin → 页面轮询显示 AWAITING_DEVICE_CONFIRM → P2 confirm → 解密 token → R1 换票 → 页面显示配对成功并清密钥）
  const u2Obj = new URL(b1Second.uri2);
  const sec2 = u2Obj.searchParams.get('secret');
  const scan1 = await phoneScanAndConfirm(b1Second.uri2, true).catch(async (e) => { throw e; });
  // 上面一次跑完了 begin+confirm；为验证中间态，再单独用第三张码分步验证中间态与取消态（见步骤 6）
  const leakAfterConsume = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      if (document.querySelector('#pairBrokerStatus').textContent.includes('配对成功')) break;
      await sleep(80);
    }
    const sec = ${JSON.stringify(sec2)};
    return {
      statusText: document.querySelector('#pairBrokerStatus').textContent,
      qrHidden: document.querySelector('#pairQr').style.visibility === 'hidden' && document.querySelector('#simpleQr').style.visibility === 'hidden',
      secInDom: document.documentElement.innerHTML.includes(sec),
      pairCodeStill6: /^\\d{6}$/.test(document.querySelector('#pairCode').textContent),
    };
  })()`);
  const tokenDec = scan1.decryptedToken;
  const r1WithDecToken = tokenDec ? await postJson(BASE, '/api/relay-ticket', {}, { Authorization: 'Bearer ' + tokenDec }) : { status: 0, body: null };
  check('F08/F02 扫码闭环：UI 二维码 URI 经真实 P1+P2 确认解密出 52 字符 pfd_ token 且 R1 成功换 6 键票据（relayUrl=relayPublicUrl）',
    scan1.p2.status === 200 && /^pfd_[0-9a-f]{48}$/.test(tokenDec || '') && r1WithDecToken.status === 200
    && r1WithDecToken.body && r1WithDecToken.body.ok === true && r1WithDecToken.body.relayUrl === RELAY_PUBLIC_URL);
  check('F08 手机确认后 UI 轮询显示配对成功（CONSUMED），隐藏已消费二维码，页面 DOM 不含 secret，pairCode 仍为 6 位码',
    leakAfterConsume.statusText.includes('配对成功') && leakAfterConsume.qrHidden && !leakAfterConsume.secInDom && leakAfterConsume.pairCodeStill6);

  // 5) 第三张码：只跑 begin 验证中间态「等待手机确认」，再 approved:false 验证取消态与密钥清除
  const b3 = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    $('#btnBrokerPairRefresh').click();
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const v2s = window.__qrPayloads.filter((x) => x.includes('phonefloat://pair?v=2&'));
      if (v2s.length >= 3 && $('#pairQr').style.visibility === 'visible') break;
      await sleep(60);
    }
    const v2s = window.__qrPayloads.filter((x) => x.includes('phonefloat://pair?v=2&'));
    return v2s[v2s.length - 1];
  })()`);
  const u3Obj = new URL(b3);
  const pid3 = u3Obj.searchParams.get('pairingId');
  const sec3 = u3Obj.searchParams.get('secret');
  const ecdh3 = crypto.createECDH('prime256v1'); ecdh3.generateKeys();
  const nonce3 = crypto.randomBytes(32).toString('base64url');
  const p1third = await postJson(BASE, '/api/pair/broker/begin', {
    pairingId: pid3, secret: sec3, deviceNonce: nonce3, clientPubKey: ecdh3.getPublicKey().toString('base64url'),
  });
  const midState = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      if (document.querySelector('#pairBrokerStatus').textContent.includes('AWAITING_DEVICE_CONFIRM')) break;
      await sleep(80);
    }
    return { text: document.querySelector('#pairBrokerStatus').textContent, visible: document.querySelector('#pairQr').style.visibility === 'visible' };
  })()`);
  const rejP2 = await postJson(BASE, '/api/pair/broker/confirm', { pairingId: pid3, secret: sec3, deviceNonce: nonce3, approved: false });
  const rejUi = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sec = ${JSON.stringify(sec3)};
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      if (document.querySelector('#pairBrokerStatus').textContent.includes('USER_REJECTED') || document.querySelector('#pairBrokerStatus').textContent.includes('取消了本次配对')) break;
      await sleep(80);
    }
    return {
      text: document.querySelector('#pairBrokerStatus').textContent,
      hidden: document.querySelector('#pairQr').style.visibility === 'hidden',
      domHasSec: document.documentElement.innerHTML.includes(sec),
    };
  })()`);
  check('F08 扫码未确认中间态：P1 后 UI 显示「AWAITING_DEVICE_CONFIRM」且二维码保持显示', p1third.status === 200 && midState.text.includes('AWAITING_DEVICE_CONFIRM') && midState.visible);
  check('F08 取消授权态：P2 approved:false（HTTP 200 USER_REJECTED）后 UI 提示用户取消、隐藏二维码并清除密钥',
    rejP2.status === 200 && rejP2.body && rejP2.body.errorCode === 'USER_REJECTED' && rejUi.text.includes('取消了本次配对') && rejUi.hidden && !rejUi.domHasSec);

  // 6) B1 失败分支（用 fetch 桩模拟一次 503 DEGRADED_MODE HTTP 响应，验证前端不降级画旧码；非服务端降级测试替身）
  const failBranch = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.includes('/api/pair/broker/create')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, errorCode: 'DEGRADED_MODE', detail: 'ui-test-simulated-503' }), {
          status: 503, headers: { 'content-type': 'application/json' },
        }));
      }
      return origFetch(input, init);
    };
    $('#btnBrokerPairRefresh').click();
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      if ($('#pairBrokerStatus').textContent.includes('DEGRADED_MODE')) break;
      await sleep(60);
    }
    window.fetch = origFetch;
    const lastPayload = window.__qrPayloads[window.__qrPayloads.length - 1] || '';
    return {
      statusText: $('#pairBrokerStatus').textContent,
      qrHidden: $('#pairQr').style.visibility === 'hidden',
      lastIsLegacyFallback: lastPayload.includes('code=') && !lastPayload.includes('v=2'),
    };
  })()`);
  check('F08 B1 返回 503 DEGRADED_MODE 时前端显示降级失败原因、隐藏二维码且绝不回退画 6 位码旧 QR（fetch 桩模拟响应）',
    failBranch.statusText.includes('DEGRADED_MODE') && failBranch.qrHidden && !failBranch.lastIsLegacyFallback, failBranch.statusText);

  // 7) publicState.securityDegraded 横幅（模拟服务端 state 帧下发 true/false 触发 applyState）
  const degUi = await pageEval(`(async () => {
    window.PF.onServer({ type: 'state', securityDegraded: true });
    const shown = !document.querySelector('#pairSecurityDegraded').hidden && document.querySelector('#pairSecurityDegraded').textContent.includes('securityDegraded');
    window.PF.onServer({ type: 'state', securityDegraded: false });
    const hidden = document.querySelector('#pairSecurityDegraded').hidden;
    return { shown, hidden };
  })()`);
  check('F08 publicState.securityDegraded=true 时设备面板显示降级提示条，恢复 false 后自动隐藏', degUi.shown && degUi.hidden);

  // 8) 切回 legacy：恢复旧 6 位码二维码；publicUrl 改变时 legacy 缓存键刷新
  const backLegacy = await pageEval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const sel = $('#pairQrModeSelect');
    sel.value = 'legacy';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    const srcLegacy1 = $('#pairQr').src;
    const legacyPayload1 = window.__qrPayloads[window.__qrPayloads.length - 1] || '';
    window.PF.onServer({ type: 'state', publicUrl: 'https://example.com' });
    await sleep(200);
    const srcLegacy2 = $('#pairQr').src;
    const legacyPayload2 = window.__qrPayloads[window.__qrPayloads.length - 1] || '';
    window.PF.onServer({ type: 'state', publicUrl: '' });
    return {
      vis: $('#pairQr').style.visibility === 'visible',
      isLegacy1: legacyPayload1.includes('v=2') === false && legacyPayload1.includes('code=' + encodeURIComponent($('#pairCode').textContent)),
      statusHidden: $('#pairBrokerStatus').hidden,
      refreshHidden: $('#btnBrokerPairRefresh').hidden,
      urlChangedSrc: srcLegacy2 !== srcLegacy1 && legacyPayload2.includes('server=' + encodeURIComponent('https://example.com')),
    };
  })()`);
  check('F08 切回 legacy 后恢复 6 位码二维码与原始状态显示，publicUrl 变化时缓存键触发二维码刷新',
    backLegacy.vis && backLegacy.isLegacy1 && backLegacy.statusHidden && backLegacy.refreshHidden && backLegacy.urlChangedSrc);

  // 收尾：服务端 config.json/audit.jsonl 不含 B1 下发的明文 secret（B1 secret 只在内存/HTTP 响应/二维码，不落 config）
  const cfgText = fs.readFileSync(path.join(srv.dataDir, 'config.json'), 'utf8');
  const auditText = fs.existsSync(path.join(srv.dataDir, 'audit.jsonl')) ? fs.readFileSync(path.join(srv.dataDir, 'audit.jsonl'), 'utf8') : '';
  check('F08 服务端落盘脱敏：config.json 与 audit.jsonl 均不含网页 broker 配对 secret', !cfgText.includes(sec3) && !auditText.includes(sec3) && !cfgText.includes(sec2) && !auditText.includes(sec2));

  // ================= 新手「一键分享 / 丢链接 / AI 助手配置」模块测试 =================

  // SHARE-1：分享卡片存在且默认选中非回环地址（有非回环候选时绝不默认选 127.0.0.1）
  const shareInit = await pageEval(`(async () => {
    await new Promise((r) => setTimeout(r, 200));
    const sel = document.querySelector('#shareServerSelect');
    const opts = sel ? Array.from(sel.options).map((o) => o.value) : [];
    const val = sel ? sel.value : '';
    return {
      cardExists: !!document.querySelector('#shareConfigCard'),
      optCount: opts.length,
      val,
      hasLoopbackVal: /^https?:\\/\\/(127\\.0\\.0\\.1|localhost)/i.test(val),
      nonLoopbackOpts: opts.filter((u) => !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)/i.test(u)),
      summaryText: (document.querySelector('#shareSummaryText') || {}).textContent || '',
    };
  })()`);
  check('一键分享卡片存在：有可用非回环候选时默认选中非回环地址（不再默认塞 127.0.0.1 给手机）',
    shareInit.cardExists && shareInit.optCount >= 1 && (shareInit.nonLoopbackOpts.length === 0 || !shareInit.hasLoopbackVal) && shareInit.summaryText.includes('服务器：'),
    `value=${shareInit.val} opts=${shareInit.optCount}`);

  // SHARE-2：传统 6 位码模式复制链接与 AI 文案（真实剪贴板写入包装捕获）
  const apiTokenOnDisk = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'config.json'), 'utf8')).apiToken || '';
  const shareLegacyCopy = await pageEval(`(async () => {
    window.__copied = [];
    const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
    window.__origClipWrite = origWrite;
    navigator.clipboard.writeText = (t) => { window.__copied.push(String(t)); return Promise.resolve(); };
    document.querySelector('#btnShareCopyLink').click();
    document.querySelector('#btnShareCopyAi').click();
    await new Promise((r) => setTimeout(r, 200));
    const selVal = document.querySelector('#shareServerSelect').value;
    const link = window.__copied[0] || '';
    const aiText = window.__copied[1] || '';
    return { link, aiText, selVal, hashBefore: link.split('#')[0], hasHash: link.includes('#v=1&server='), linkLen: link.length, aiLen: aiText.length };
  })()`);
  const legacyPairCodeNow = await pageEval(`document.querySelector('#pairCode').textContent`);
  const legacyAiJsonMatch = shareLegacyCopy.aiText.match(/参数 JSON（[^）]*）：(\{[^\n]+\})/);
  const legacyJsonObj = legacyAiJsonMatch ? JSON.parse(legacyAiJsonMatch[1]) : null;
  check('分享链接与 AI 文案：参数全在 #hash（HTTP 前缀不含配对码/apiToken），文案含可用参数 JSON 与 phonefloat:// 链接且绝不含 apiToken/pfd_',
    shareLegacyCopy.link.startsWith(shareLegacyCopy.selVal + '/connect.html#') && shareLegacyCopy.hasHash
    && !shareLegacyCopy.hashBefore.includes('?') && !shareLegacyCopy.link.includes(apiTokenOnDisk)
    && shareLegacyCopy.aiText.includes('phonefloat://pair?server=') && !shareLegacyCopy.aiText.includes(apiTokenOnDisk)
    && !/pfd_[0-9a-f]{16,}/.test(shareLegacyCopy.aiText) && !!legacyJsonObj
    && legacyJsonObj.code === legacyPairCodeNow && legacyJsonObj.server === shareLegacyCopy.selVal,
    `link=${shareLegacyCopy.link.slice(0, 70)} jsonOk=${!!legacyJsonObj}`);

  // SHARE-3：用第二个独立 Chrome 实例打开真实引导页 HTML（测试服务只绑 127.0.0.1 故从 BASE 拉取页面；hash 参数里携带分享的服务器地址，与真实浏览器行为一致）
  const guidePageUrlOnLoopback = BASE + '/connect.html#' + shareLegacyCopy.link.split('#')[1];
  const guideChrome = await launchChromePage(guidePageUrlOnLoopback, { width: 420, height: 900 });
  extraChromeHandles.push(guideChrome);
  await sleep(800);
  const guideEval = async (expr) => {
    const r = await guideChrome.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('引导页脚本异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const guideUi = await guideEval(`(() => {
    const btn = document.querySelector('#btnOpenApp');
    const href = btn.getAttribute('href') || '';
    const u = href.startsWith('phonefloat://') ? new URL(href) : null;
    return {
      alertText: document.querySelector('#connectAlert').textContent,
      alertClass: document.querySelector('#connectAlert').className,
      href,
      disabled: btn.classList.contains('disabled') || !href.startsWith('phonefloat://'),
      serverParam: u ? u.searchParams.get('server') : '',
      codeParam: u ? u.searchParams.get('code') : '',
      aiText: document.querySelector('#aiReadableText').textContent,
      manualCode: document.querySelector('#manualCode').textContent,
      qrSrcLen: (document.querySelector('#connectQr').src || '').length,
    };
  })()`);
  check('connect.html 引导页：一键打开 APP 按钮 href 参数与分享一致、显示大号配对码与二维码、AI 纯文本可读且含无障碍指引',
    !guideUi.disabled && guideUi.serverParam === shareLegacyCopy.selVal && guideUi.codeParam === legacyPairCodeNow
    && guideUi.manualCode === legacyPairCodeNow && guideUi.qrSrcLen > 100
    && guideUi.aiText.includes('"code":"' + legacyPairCodeNow + '"') && guideUi.aiText.includes('PhoneFloat 手机端')
    && guideUi.consoleErrors === undefined && guideChrome.consoleErrors.length === 0,
    `alert=${guideUi.alertClass} server=${guideUi.serverParam}`);

  // SHARE-4：同一引导页实例依次验证「过期 V2」「公网明文 http」「回环 127.0.0.1」三种边界提示
  const expiredV2Hash = 'v=2&server=' + encodeURIComponent(shareLegacyCopy.selVal) + '&pairingId=pp_0123456789abcdef0123456789abcdef&secret=' + 'a'.repeat(32) + '&exp=' + String(Date.now() - 60000);
  await guideChrome.send('Page.navigate', { url: BASE + '/connect.html#' + expiredV2Hash });
  await sleep(600);
  const expUi = await guideEval(`({ cls: document.querySelector('#connectAlert').className, text: document.querySelector('#connectAlert').textContent, disabled: document.querySelector('#btnOpenApp').classList.contains('disabled') })`);

  await guideChrome.send('Page.navigate', { url: BASE + '/connect.html#server=' + encodeURIComponent('http://8.8.8.8:5173') + '&code=123456' });
  await sleep(600);
  const pubHttpUi = await guideEval(`({ cls: document.querySelector('#connectAlert').className, text: document.querySelector('#connectAlert').textContent, disabled: document.querySelector('#btnOpenApp').classList.contains('disabled') })`);

  await guideChrome.send('Page.navigate', { url: BASE + '/connect.html#server=' + encodeURIComponent('http://127.0.0.1:5173') + '&code=123456' });
  await sleep(600);
  const loopUi = await guideEval(`({ cls: document.querySelector('#connectAlert').className, text: document.querySelector('#connectAlert').textContent, disabled: document.querySelector('#btnOpenApp').classList.contains('disabled'), href: document.querySelector('#btnOpenApp').getAttribute('href') || '' })`);

  check('引导页安全边界实测：过期 V2 硬拒、公网 IP 明文 http 硬拒、回环 127.0.0.1 给出「手机连自己」大白话警告并留给 adb reverse 用户确认入口',
    expUi.cls.includes('err') && expUi.text.includes('过期') && expUi.disabled
    && pubHttpUi.cls.includes('err') && pubHttpUi.text.includes('公网') && pubHttpUi.disabled
    && loopUi.cls.includes('warn') && loopUi.text.includes('手机自己') && !loopUi.disabled && loopUi.href.startsWith('phonefloat://pair?'),
    `exp=${expUi.disabled} pub=${pubHttpUi.disabled} loop=${loopUi.disabled}`);

  // SHARE-5：切到 V2 broker 模式复制 AI 文案——剪贴板含完整 V2 参数，但网页 innerHTML 绝不出现 secret 与 apiToken
  const shareV2 = await pageEval(`(async () => {
    const sel = document.querySelector('#pairQrModeSelect');
    sel.value = 'broker';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if ((document.querySelector('#pairBrokerStatus').textContent || '').includes('等待手机扫码')) break;
    }
    await new Promise((r) => setTimeout(r, 1200));
    window.__copied = [];
    document.querySelector('#btnShareCopyAi').click();
    await new Promise((r) => setTimeout(r, 200));
    const aiText = window.__copied[0] || '';
    const m = aiText.match(/"secret":"([A-Za-z0-9_-]{32})"/);
    window.__dbgShareV2Status = (document.querySelector('#pairBrokerStatus').textContent || '') + '|copiedLen=' + window.__copied.length;
    const secretVal = m ? m[1] : '';
    const htmlDump = document.documentElement.innerHTML;
    return {
      hasV2Uri: aiText.includes('phonefloat://pair?v=2&'), hasSecretInAi: Boolean(secretVal),
      secretLen: secretVal.length, pidMatch: /"pairingId":"pp_[0-9a-f]{32}"/.test(aiText),
      secretInDomHtml: Boolean(secretVal) && htmlDump.includes(secretVal),
      apiTokenInShareCard: (document.querySelector('#shareConfigCard') || { innerHTML: '' }).innerHTML.includes(${JSON.stringify(apiTokenOnDisk)}),
      secretInShareCard: Boolean(secretVal) && (document.querySelector('#shareConfigCard') || { innerHTML: '' }).innerHTML.includes(secretVal),
      backToLegacy: true,
      statusInfo: window.__dbgShareV2Status || '',
      aiHead: aiText.slice(0, 60),
    };
  })()`);
  check('V2 模式一键分享：AI 文案带完整 V2 参数供粘贴，但网页 DOM 与分享卡片零 secret、分享卡片零 apiToken（闭包隔离）',
    shareV2.hasV2Uri && shareV2.hasSecretInAi && shareV2.pidMatch && !shareV2.secretInDomHtml && !shareV2.apiTokenInShareCard && !shareV2.secretInShareCard,
    JSON.stringify({ hasV2Uri: shareV2.hasV2Uri, pidMatch: shareV2.pidMatch, secretInDomHtml: shareV2.secretInDomHtml }));

  await pageEval(`(() => {
    const sel = document.querySelector('#pairQrModeSelect');
    sel.value = 'legacy';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    delete window.__copied;
    return true;
  })()`);

  // ================= SHARE-6 / SHARE-7：真实非回环绑定与分离平面下的分享与 D-03 登录闭环 =================
  const lanIpsAll = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const ni of list || []) {
      const fam = typeof ni.family === 'string' ? ni.family : (ni.family === 4 ? 'IPv4' : '');
      if (fam === 'IPv4' && !ni.internal && isPrivateLanIPv4(ni.address)) lanIpsAll.push(ni.address);
    }
  }
  lanIpsAll.sort((a, b) => (a.startsWith('192.168.') ? 0 : 1) - (b.startsWith('192.168.') ? 0 : 1));
  const lanIp = lanIpsAll[0] || '';
  check('SHARE-6/7 前置：本机具备非回环 RFC1918 网卡 IPv4 可做真实非回环 socket 与浏览器测试', Boolean(lanIp), 'lanIp=' + (lanIp || 'none'));

  const topoChrome = await launchChromePage(srv.base + '/connect.html', { width: 1280, height: 900 });
  extraChromeHandles.push(topoChrome);
  const evalTopo = async (expression) => {
    const r = await topoChrome.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('拓扑页脚本异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const makeTopoController = async (opts) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-share-topo-'));
    const app = createSharedController({ dataDir: dir, wantAdb: false, port: 0, ...opts });
    const bound = await app.start();
    extraServerStoppers.push(async () => {
      try { await app.stop(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });
    return { app, bound, apiToken: app.configStore.data.apiToken };
  };

  if (lanIp) {
    // SHARE-6：管理面只绑 127.0.0.1 + DEVICE_HOST=lanIp（推荐安全拓扑）
    const d07 = await makeTopoController({ host: '127.0.0.1', deviceHost: lanIp, devicePort: 0, brokerHttpEnabled: true, pairCodeEnv: '975310' });
    const devUrl = `http://${lanIp}:${d07.bound.devicePort}`;
    await topoChrome.send('Page.navigate', { url: `http://127.0.0.1:${d07.bound.port}/` });
    let devSelReady = false;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      devSelReady = await evalTopo(`(() => { const s = document.querySelector('#shareServerSelect'); return !!s && s.value === ${JSON.stringify(devUrl)}; })()`);
      if (devSelReady) break;
    }
    const d07Ui = await evalTopo(`(async () => {
      window.__copiedD07 = [];
      navigator.clipboard.writeText = (t) => { window.__copiedD07.push(String(t)); return Promise.resolve(); };
      window.__openedD07 = '';
      window.open = (u) => { window.__openedD07 = String(u); return null; };
      const sel = document.querySelector('#shareServerSelect');
      const opts = Array.from(sel.options).map((o) => o.value);
      document.querySelector('#btnShareCopyLink').click();
      document.querySelector('#btnSharePreview').click();
      await new Promise((r) => setTimeout(r, 150));
      const code = (document.getElementById('pairCode') || {}).textContent || '';
      const qr = window.qrcode(0, 'M');
      qr.addData('phonefloat://pair?server=' + encodeURIComponent(${JSON.stringify(devUrl)}) + '&code=' + encodeURIComponent(code));
      qr.make();
      const expectedDevicePlaneQr = qr.createDataURL(4, 2);
      const sceneQr = document.getElementById('scenePairQr');
      const sceneTip = document.getElementById('sceneAddrTip');
      return {
        val: sel.value, opts,
        copied: window.__copiedD07[0] || '',
        opened: window.__openedD07 || '',
        help: (document.querySelector('#shareHelpMsg') || {}).textContent || '',
        legacyQrUsesDevicePlane: document.getElementById('pairQr').src === expectedDevicePlaneQr
          && document.getElementById('simpleQr').src === expectedDevicePlaneQr,
        sceneQrTarget: sceneQr ? (sceneQr.dataset.qrTarget || '') : '',
        sceneTipOk: Boolean(sceneTip) && sceneTip.classList.contains('ok') && sceneTip.textContent.includes(${JSON.stringify(devUrl)}),
        sceneFixAbsent: !document.getElementById('sceneFixDetails'),
        onboardVisible: Boolean(document.getElementById('sceneOnboard')) && !document.getElementById('sceneOnboard').hidden,
        pairAddrOk: Boolean(document.getElementById('pairAddrHint')) && !document.getElementById('pairAddrHint').hidden
          && document.getElementById('pairAddrHint').classList.contains('ok') && document.getElementById('pairAddrHint').textContent.includes(${JSON.stringify(devUrl)}),
      };
    })()`);
    const devGuideResp = await fetch(devUrl + '/connect.html');
    check('SHARE-6 分离平面分享适配：不伪造未监听的 <私网IP>:管理端口，默认选中真实设备面端口；复制可粘贴配对文字而非设备口 403 的引导页链接，预览走回环管理页',
      devSelReady
      && !d07Ui.opts.includes(`http://${lanIp}:${d07.bound.port}`)
      && d07Ui.val === devUrl
      && d07Ui.copied.includes('server=') && !d07Ui.copied.includes(devUrl + '/connect.html')
      && d07Ui.opened.startsWith(`http://127.0.0.1:${d07.bound.port}/connect.html#`) && d07Ui.opened.includes('server=')
      && !d07Ui.help.includes('需先设 HOST=') && d07Ui.help.includes('设备面')
      && devGuideResp.status === 403 && topoChrome.consoleErrors.length === 0,
      `val=${d07Ui.val} opts=${d07Ui.opts.length} guideStatus=${devGuideResp.status}`);
    check('SHARE-6b 分离平面下配对二维码自动改用设备面地址（场景/简洁/经典三处一致），场景新手引导提示设备面地址且不再误报 127.0.0.1',
      d07Ui.onboardVisible && d07Ui.sceneQrTarget === devUrl && d07Ui.legacyQrUsesDevicePlane
      && d07Ui.sceneTipOk && d07Ui.sceneFixAbsent && d07Ui.pairAddrOk,
      JSON.stringify({ target: d07Ui.sceneQrTarget, qr: d07Ui.legacyQrUsesDevicePlane, tip: d07Ui.sceneTipOk, addr: d07Ui.pairAddrOk }));

    // SHARE-7：管理面直接绑非回环单 IP（HOST=lanIp）
    const mgmtLan = await makeTopoController({ host: lanIp, port: 0, brokerHttpEnabled: true, pairCodeEnv: '654321' });
    const mgmtLanBase = `http://${lanIp}:${mgmtLan.bound.port}`;
    await topoChrome.send('Page.navigate', { url: mgmtLanBase + '/' });
    let gateShown = false;
    for (let i = 0; i < 50; i++) {
      await sleep(150);
      gateShown = await evalTopo(`Boolean(document.getElementById('pfAdminAuthGate'))`);
      if (gateShown) break;
    }
    const rawNoTokenTicket = await fetch(mgmtLanBase + '/api/ws-ticket', { method: 'POST' });
    const gateInit = await evalTopo(`({
      wsOpen: Boolean(window.PF && window.PF.isSocketOpen && window.PF.isSocketOpen()),
      pairCode: (document.querySelector('#pairCode') || {}).textContent || '',
    })`);
    check('SHARE-7a D-03 不放宽：非回环访问无 apiToken 时 /api/ws-ticket 仍 403、网页 WS 不连通，弹出管理员令牌登录卡片而非无限空转重连',
      gateShown && rawNoTokenTicket.status === 403 && !gateInit.wsOpen && !/^\d{6}$/.test(gateInit.pairCode) && topoChrome.consoleErrors.length === 0);

    const gateUiInfo = await evalTopo(`(() => {
      const input = document.getElementById('pfAdminAuthTokenInput');
      const eye = document.getElementById('pfAdminAuthToggle');
      const before = input.type;
      eye.click(); const shown = input.type;
      eye.click(); const hiddenAgain = input.type;
      return {
        hasCard: Boolean(document.querySelector('#pfAdminAuthGate .pf-gate-card')),
        steps: document.querySelectorAll('#pfAdminAuthGate .pf-gate-steps li').length,
        firstStep: (document.querySelector('#pfAdminAuthGate .pf-gate-steps li') || {}).textContent || '',
        before, shown, hiddenAgain,
        submitLabel: document.getElementById('pfAdminAuthSubmit').textContent || '',
        hasTip: Boolean(document.querySelector('#pfAdminAuthGate .pf-gate-tip')),
      };
    })()`);
    await evalTopo(`(() => {
      document.getElementById('pfAdminAuthTokenInput').value = 'pf_wrong_token_for_negative_test';
      document.getElementById('pfAdminAuthSubmit').click();
      return true;
    })()`);
    await sleep(700);
    const afterWrong = await evalTopo(`({
      gateStillThere: Boolean(document.getElementById('pfAdminAuthGate')),
      errText: (document.getElementById('pfAdminAuthErr') || {}).textContent || '',
      wsOpen: window.PF.isSocketOpen(),
      submitReady: Boolean(document.getElementById('pfAdminAuthSubmit')) && document.getElementById('pfAdminAuthSubmit').disabled === false
        && document.getElementById('pfAdminAuthSubmit').textContent === '验证并连接',
      inputReady: Boolean(document.getElementById('pfAdminAuthTokenInput')) && document.getElementById('pfAdminAuthTokenInput').disabled === false,
    })`);
    check('SHARE-7e 管理员令牌登录弹层改版：步骤化说明（3 步）+ 显示/隐藏切换 + 验证失败后按钮/输入框复位可重试',
      gateUiInfo.hasCard && gateUiInfo.steps === 3 && gateUiInfo.firstStep.includes('config.json') && gateUiInfo.before === 'password'
      && gateUiInfo.shown === 'text' && gateUiInfo.hiddenAgain === 'password' && gateUiInfo.submitLabel === '验证并连接' && gateUiInfo.hasTip
      && afterWrong.submitReady && afterWrong.inputReady, JSON.stringify(afterWrong));
    await evalTopo(`(() => {
      document.getElementById('pfAdminAuthTokenInput').value = ${JSON.stringify(mgmtLan.apiToken)};
      document.getElementById('pfAdminAuthSubmit').click();
      return true;
    })()`);
    let authedOk = false;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      authedOk = await evalTopo(`Boolean(window.PF.isSocketOpen() && !document.getElementById('pfAdminAuthGate') && /^\\d{6}$/.test((document.querySelector('#pairCode') || {}).textContent || ''))`);
      if (authedOk) break;
    }
    const mgmtLanShare = await evalTopo(`(async () => {
      // 非回环 http://<lanIp> 不是 Secure Context，navigator.clipboard 为 undefined；
      // 不伪造 clipboard API，直接挂钩 execCommand 验证产品 copyText() 真实走的降级复制路径。
      window.__copiedLan = [];
      document.execCommand = function(cmd) {
        if (cmd === 'copy') {
          const tas = document.querySelectorAll('body > textarea');
          const ta = tas[tas.length - 1];
          if (ta) { window.__copiedLan.push(String(ta.value || '')); return true; }
        }
        return false;
      };
      const sel = document.querySelector('#shareServerSelect');
      document.querySelector('#btnShareCopyLink').click();
      await new Promise((r) => setTimeout(r, 200));
      return {
        isSecureContext: window.isSecureContext,
        val: sel.value,
        opts: Array.from(sel.options).map((o) => o.value),
        copied: window.__copiedLan[0] || '',
        pairCode: (document.querySelector('#pairCode') || {}).textContent || '',
      };
    })()`);
    const optsOnlyBound = mgmtLanShare.opts.every((u) => {
      try { const h = new URL(u).hostname; return h === lanIp || h === '127.0.0.1' || h === 'localhost'; } catch { return false; }
    });
    check('SHARE-7b 管理面绑单私网 IP：错 token 被拒且报错、对 apiToken 换 ticket 成功连 WS 并移除登录框；分享候选只含真实绑定 IP（不含其它网卡同端口死地址）且复制 V1 引导链接成功',
      afterWrong.gateStillThere && afterWrong.errText.length > 0 && !afterWrong.wsOpen
      && authedOk && mgmtLanShare.isSecureContext === false && mgmtLanShare.val === mgmtLanBase && optsOnlyBound
      && mgmtLanShare.copied.startsWith(mgmtLanBase + '/connect.html#v=1&server=') && !mgmtLanShare.copied.includes(mgmtLan.apiToken)
      && topoChrome.consoleErrors.length === 0,
      `authed=${authedOk} val=${mgmtLanShare.val} opts=${mgmtLanShare.opts.length}`);

    await topoChrome.send('Page.navigate', { url: mgmtLanShare.copied });
    await sleep(900);
    const v1GuideUi = await evalTopo(`(() => {
      const btn = document.querySelector('#btnOpenApp');
      const href = btn.getAttribute('href') || '';
      const u = href.startsWith('phonefloat://') ? new URL(href) : null;
      return {
        disabled: btn.classList.contains('disabled') || !href.startsWith('phonefloat://'),
        server: u ? u.searchParams.get('server') : '',
        code: u ? u.searchParams.get('code') : '',
        cls: (document.querySelector('#connectAlert') || {}).className || '',
      };
    })()`);
    check('SHARE-7c 非回环分享链接真实加载：通过 http://私网IP:端口/connect.html#... 打开引导页，按钮可用、server 指向私网服务且 6 位码一致、提示私网明文警告',
      !v1GuideUi.disabled && v1GuideUi.server === mgmtLanBase && v1GuideUi.code === mgmtLanShare.pairCode
      && v1GuideUi.cls.includes('warn') && topoChrome.consoleErrors.length === 0);

    // 回到同 origin 管理页（sessionStorage 标签会话内保留已验证 token，免重输）→ V2 模式在非回环 B1 上建会话
    await topoChrome.send('Page.navigate', { url: mgmtLanBase + '/' });
    let backAuthed = false;
    for (let i = 0; i < 50; i++) {
      await sleep(150);
      backAuthed = await evalTopo(`Boolean(window.PF && window.PF.isSocketOpen() && !document.getElementById('pfAdminAuthGate'))`);
      if (backAuthed) break;
    }
    await evalTopo(`(() => {
      const sel = document.querySelector('#pairQrModeSelect');
      sel.value = 'broker';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    let v2Ready = false;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      v2Ready = await evalTopo(`String((document.querySelector('#pairBrokerStatus') || {}).textContent || '').includes('等待手机扫码')`);
      if (v2Ready) break;
    }
    const v2Copy = await evalTopo(`(async () => {
      window.__copiedV2L = [];
      document.execCommand = function(cmd) {
        if (cmd === 'copy') {
          const tas = document.querySelectorAll('body > textarea');
          const ta = tas[tas.length - 1];
          if (ta) { window.__copiedV2L.push(String(ta.value || '')); return true; }
        }
        return false;
      };
      document.querySelector('#btnShareCopyLink').click();
      await new Promise((r) => setTimeout(r, 200));
      return window.__copiedV2L[0] || '';
    })()`);
    await topoChrome.send('Page.navigate', { url: v2Copy || (mgmtLanBase + '/connect.html') });
    await sleep(900);
    const v2GuideUi = await evalTopo(`(() => {
      const btn = document.querySelector('#btnOpenApp');
      const href = btn.getAttribute('href') || '';
      const u = href.startsWith('phonefloat://') ? new URL(href) : null;
      return {
        disabled: btn.classList.contains('disabled') || !href.startsWith('phonefloat://'),
        v: u ? u.searchParams.get('v') : '',
        server: u ? u.searchParams.get('server') : '',
        pidOk: u ? /^pp_[0-9a-f]{32}$/.test(u.searchParams.get('pairingId') || '') : false,
        secOk: u ? /^[A-Za-z0-9_-]{32}$/.test(u.searchParams.get('secret') || '') : false,
      };
    })()`);
    check('SHARE-7d 非回环管理页 V2 分享端到端：sessionStorage 标签会话内免重输 token 回连，私网 HTTP 上 B1 建会话成功，V2 引导页渲染合规 v=2 深链',
      backAuthed && v2Ready && v2Copy.startsWith(mgmtLanBase + '/connect.html#v=2&server=')
      && !v2GuideUi.disabled && v2GuideUi.v === '2' && v2GuideUi.server === mgmtLanBase && v2GuideUi.pidOk && v2GuideUi.secOk
      && topoChrome.consoleErrors.length === 0);
  }

  check('浏览器控制台零报错与未捕获异常', consoleErrors.length === 0 && guideChrome.consoleErrors.length === 0 && topoChrome.consoleErrors.length === 0,
    consoleErrors.concat(guideChrome.consoleErrors).slice(0, 2).join(' | '));

  console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
  cleanup(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常：', e && e.stack ? e.stack : e);
  console.error('--- 服务日志（末尾） ---\n' + srv.serverLog().slice(-1500));
  cleanup(1);
});
