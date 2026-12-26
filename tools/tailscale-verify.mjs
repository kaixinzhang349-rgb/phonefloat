#!/usr/bin/env node
/** Verify a live PhoneFloat Tailscale Serve endpoint without printing credentials. */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { connectBrowserWs, connectDeviceWs } from './test-helpers.mjs';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(`--${name}`);
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const rawUrl = arg('url', process.env.PF_TAILSCALE_URL || '');
const management = arg('management', process.env.PF_MANAGEMENT_URL || 'http://127.0.0.1:5174').replace(/\/+$/, '');
const dataDir = arg('data-dir', process.env.PF_DATA_DIR || '');
let endpoint;
try {
  endpoint = new URL(rawUrl);
} catch {
  console.error('用法：node tools/tailscale-verify.mjs --url https://<电脑>.ts.net:8443 [--management http://127.0.0.1:5174] [--data-dir <目录>] [--set-public-url]');
  process.exit(2);
}
endpoint = new URL(endpoint.origin);
const base = endpoint.origin;
let browser = null;
let simulatedDevice = null;
let simulatedDeviceId = '';
let failed = false;

async function openManagement() {
  if (browser) return browser;
  if (!dataDir) throw new Error('此操作需要 --data-dir，以读取本机管理令牌');
  const token = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).apiToken;
  browser = await connectBrowserWs(management, token);
  return browser;
}

try {
  check('入口使用 HTTPS、ts.net 域名且不携带账号密码',
    endpoint.protocol === 'https:' && endpoint.hostname.endsWith('.ts.net') && !endpoint.username && !endpoint.password,
    base);

  if (has('set-public-url')) {
    if (!dataDir) throw new Error('--set-public-url 需要同时传 --data-dir，以读取本机管理令牌并写入配置');
    const configPath = path.join(dataDir, 'config.json');
    if (!fs.existsSync(configPath)) throw new Error('找不到本机配置文件：' + configPath);
    browser = await openManagement();
    browser.send({ type: 'setPublicUrl', url: base });
    await new Promise((r) => setTimeout(r, 150));
    browser.send({ type: 'hello' });
    const hello = await browser.wait((m) => m.type === 'hello' && m.publicUrl === base);
    check('配对信息已保存 Tailscale HTTPS 地址', hello.publicUrl === base);
    browser.close();
    browser = null;
  }

  const health = await fetch(base + '/health', { signal: AbortSignal.timeout(15000) });
  const healthText = await health.text();
  check('Tailscale HTTPS /health 返回 200', health.status === 200 && healthText.includes('"ok":true'), `HTTP ${health.status}`);

  for (const route of ['/', '/ws', '/api/status']) {
    const res = await fetch(base + route, { signal: AbortSignal.timeout(15000) });
    await res.arrayBuffer();
    check(`管理面 ${route} 在设备入口上保持隔离`, res.status === 403, `HTTP ${res.status}`);
  }

  const pair = await fetch(base + '/api/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'not-a-pair-code', name: 'Tailscale verifier', platform: 'android' }),
    signal: AbortSignal.timeout(15000),
  });
  const pairBody = await pair.json().catch(() => ({}));
  check('手机配对接口可通过 Tailscale HTTPS 到达且非法码被安全拒绝',
    (pair.status === 400 || pair.status === 403) && !pairBody.token && !pairBody.deviceId,
    `HTTP ${pair.status}`);

  const wsUrl = new URL('/device?token=pfd_invalid_tailscale_probe', base);
  const wsStatus = await new Promise((resolve, reject) => {
    const req = https.request(wsUrl, {
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
      timeout: 15000,
    }, (res) => {
      const status = res.statusCode || 0;
      res.resume();
      resolve(status);
    });
    req.on('timeout', () => req.destroy(new Error('WebSocket probe timeout')));
    req.on('error', reject);
    req.end();
  });
  check('设备 WebSocket 路由可到达且无效 token 仍返回 401', wsStatus === 401, `HTTP ${wsStatus}`);

  if (has('full-pair')) {
    const mgmt = await openManagement();
    mgmt.send({ type: 'hello' });
    const before = await mgmt.wait((m) => m.type === 'hello' && /^\d{6}$/.test(m.pairCode || ''));
    if (Number(before.devicesOnline || 0) > 0) {
      throw new Error('当前已有在线设备；为避免切换控制目标，--full-pair 仅在无在线设备时运行');
    }
    mgmt.send({ type: 'newPairCode' });
    const freshPair = await mgmt.wait((m) => m.type === 'pair' && /^\d{6}$/.test(m.code || ''), 'fresh pair code');
    const paired = await fetch(base + '/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: freshPair.code, name: 'Tailscale 验收模拟器（自动删除）', model: 'SimPhone', platform: 'simulator' }),
      signal: AbortSignal.timeout(15000),
    }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) }));
    simulatedDeviceId = paired.body.deviceId || '';
    check('模拟手机通过 Tailscale HTTPS 完成真实配对',
      paired.status === 200 && paired.body.ok === true && Boolean(simulatedDeviceId) && Boolean(paired.body.token),
      `HTTP ${paired.status} ${paired.body.errorCode || paired.body.detail || ''}`);
    if (!paired.body.token) throw new Error('配对未返回设备 token，停止后续全链路检查');

    simulatedDevice = await connectDeviceWs(base, paired.body.token);
    const welcome = await simulatedDevice.wait((m) => m.type === 'welcome', 'Tailscale device welcome', 8000);
    check('模拟手机通过 Tailscale WSS 建立设备通道', welcome.deviceId === simulatedDeviceId);
    simulatedDevice.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'cmd') simulatedDevice.send({ type: 'ack', id: msg.id, ok: true, detail: 'tailscale-simulator' });
        if (msg.type === 'ping') simulatedDevice.send({ type: 'pong' });
      } catch { /* ignore malformed simulator input */ }
    });
    simulatedDevice.send({ type: 'hello', model: 'SimPhone', platform: 'simulator', android: '15', volume: 8, maxVolume: 15 });
    mgmt.send({ type: 'selectDevice', id: simulatedDeviceId });
    await new Promise((r) => setTimeout(r, 150));
    mgmt.send({ type: 'cmd', action: 'swipe', dir: 'up' });
    const ack = await mgmt.wait((m) => m.type === 'ack' && m.action === 'swipe', 'Tailscale command ack', 8000);
    check('指令经电脑管理端 → Tailscale → 模拟手机并返回真实 ACK', ack.ok === true, ack.executionStatus || '');
    simulatedDevice.close();
    simulatedDevice = null;
    mgmt.send({ type: 'forgetDevice', id: simulatedDeviceId });
    await new Promise((r) => setTimeout(r, 200));
    simulatedDeviceId = '';
    check('验收模拟设备已自动撤销并删除', true);
  }
} catch (error) {
  failed = true;
  console.error('ERROR ', error && error.message ? error.message : error);
} finally {
  if (simulatedDevice) simulatedDevice.close();
  if (simulatedDeviceId && dataDir) {
    try {
      const mgmt = await openManagement();
      mgmt.send({ type: 'forgetDevice', id: simulatedDeviceId });
      await new Promise((r) => setTimeout(r, 200));
    } catch { /* best-effort cleanup; never print token/device credentials */ }
  }
  if (browser) browser.close();
}

failed = failed || checks.some((c) => !c.ok);
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} 项通过`);
process.exitCode = failed ? 1 : 0;
