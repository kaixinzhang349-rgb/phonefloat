#!/usr/bin/env node
/**
 * broker-qr-ui-test.mjs — AP-6a 阶段 4（F08/F09）Web 二维码配对无头 Chrome UI 测试
 *
 * 真实组件：隔离 server.mjs 子进程（127.0.0.1:0 + 临时 DATA_DIR + PAIR_BROKER_HTTP=1）+ 独立无头 Chrome（DevToolsActivePort）。
 * 测试专用注入仅发生在测试浏览器内（包装 qrcode/WebSocket/fetch 以观测负载与验证前端错误分支），被测产品代码无任何测试钩子。
 * 日志绝不打印完整 secret / 完整 V2 URI / 明文 token。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startIsolatedServer, launchChromePage, findChromeBinary, ROOT } from './test-helpers.mjs';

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
let exiting = false;
function cleanup(code) {
  if (exiting) return;
  exiting = true;
  const p = chromeHandle ? chromeHandle.close() : Promise.resolve();
  p.catch(() => {}).then(() => srv.stop()).catch(() => {}).finally(() => process.exit(code));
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
  await sleep(1600);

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

  check('浏览器控制台零报错与未捕获异常', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
  cleanup(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常：', e && e.stack ? e.stack : e);
  console.error('--- 服务日志（末尾） ---\n' + srv.serverLog().slice(-1500));
  cleanup(1);
});
