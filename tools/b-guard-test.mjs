#!/usr/bin/env node
/**
 * b-guard-test.mjs — B 阶段安全护栏与 V2/D-04/D-07 专项测试（零依赖，全隔离）
 *
 * 隔离保证：
 *  - 所有服务实例 PORT=0（OS 随机空闲回环端口）+ 临时 DATA_DIR（OS 临时目录），仅模拟 WS 设备，绝不碰真机；
 *  - 所有对 5173 相关配置的测试仅为「拒绝连接」守护测试（在启动浏览器/建立连接前验证拦截逻辑退出码）；
 *  - 文件损坏/写盘失败注入只作用于测试自己 mkdtemp 创建的临时目录。
 *
 * 运行：node tools/b-guard-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ROOT,
  sleep,
  startIsolatedServer,
  getWsTicket,
  connectBrowserWs,
  connectDeviceWs,
  makeWs,
  rawHttp,
  createRawWsClient,
  encodeClientFrame,
} from './test-helpers.mjs';
import { createConfigStore } from '../src/config-store.mjs';

let failed = 0;
const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok: Boolean(ok) });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
}

async function postJson(base, route, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-api-token'] = token;
  const res = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function pairOn(server, name) {
  const { status, data } = await postJson(server.base, '/api/pair', { code: '246810', name, model: 'GuardSim', platform: 'test' }, null);
  if (status !== 200 || !data.ok) throw new Error('配对失败 ' + status + ' ' + JSON.stringify(data));
  return data;
}

async function connectHelloDevice(server, pairData, v2 = false, extraHello = {}) {
  const dev = await connectDeviceWs(server, pairData.token);
  const hello = { type: 'hello', model: 'GuardSim', android: '15', volume: 8, maxVolume: 15, ...(v2 ? { protocolVersion: 2, clientVersion: 'guard-v2', capabilities: ['dedupe', 'executionStatus'] } : {}), ...extraHello };
  dev.send(hello);
  await sleep(80); // 等服务端处理 hello 广播
  return dev;
}

async function apiCommand(server, body, token) {
  return postJson(server.base, '/api/command', body, token || server.readConfig().apiToken);
}

async function expectStartFailure(envOverrides, label) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-failboot-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: tmp, PAIR_CODE: '', DEVICE_HOST: '', ...envOverrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve('timeout'); }, 6000);
    t.unref?.();
    child.on('exit', (c) => { clearTimeout(t); resolve(c); });
  });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  return { code, logs, label };
}

const servers = [];

(async () => {
  try {
    /* ================= 1. 零依赖守护与工程配置 ================= */
    {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const noDeps = !pkg.dependencies && !pkg.devDependencies && (!pkg.optionalDependencies || Object.keys(pkg.optionalDependencies).length === 0);
      const srcDir = path.join(ROOT, 'src');
      const badImports = [];
      for (const f of fs.readdirSync(srcDir).filter((n) => n.endsWith('.mjs'))) {
        const code = fs.readFileSync(path.join(srcDir, f), 'utf8');
        const re = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
        let m;
        while ((m = re.exec(code)) !== null) {
          const spec = m[1];
          if (!(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'))) badImports.push(f + ' -> ' + spec);
        }
      }
      check('本地 Node 零第三方依赖守护（package.json 与 src 导入检查）', noDeps && badImports.length === 0, badImports.join(';'));

      const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
      const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
      check('Dockerfile COPY src 且 CI 不再裸起 5173 后台服务、已纳入护栏测试', dockerfile.includes('src ./src') && !ci.includes('node server.mjs &') && ci.includes('b-guard-test.mjs'));

      // 行为验证：sim-phone 不传 --server 直接拒绝退出 2
      const simRun = await new Promise((resolve) => {
        const env = { ...process.env }; delete env.PF_SERVER;
        const c = spawn(process.execPath, [path.join(ROOT, 'tools', 'sim-phone.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let e = ''; c.stderr.on('data', (d) => { e += d.toString(); });
        c.on('exit', (code) => resolve({ code, stderr: e }));
      });
      check('sim-phone 默认不连 5173（无 --server 直接拒绝退出）', simRun.code === 2 && simRun.stderr.includes('--server'));

      // 行为验证：smoke 显式指向 5173 无确认变量时在启动 Chrome 前拒绝退出 2
      const smokeEnv = { ...process.env }; delete smokeEnv.PF_ALLOW_TARGET_SERVER;
      const smokeRun = await new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(ROOT, 'tools', 'smoke.mjs'), 'http://127.0.0.1:5173/'], { cwd: ROOT, env: smokeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        let e = ''; c.stderr.on('data', (d) => { e += d.toString(); });
        c.on('exit', (code) => resolve({ code, stderr: e }));
      });
      check('smoke.mjs 目标为 5173 时无显式确认拒绝执行（退出码 2，未启动浏览器）', smokeRun.code === 2 && smokeRun.stderr.includes('5173'));
    }

    /* ================= 2. srvA：WS 认证、Origin、帧解析与 URI 护栏、配置与审计 ================= */
    const srvA = await startIsolatedServer({ pairCode: '' });
    servers.push(srvA);
    const apiTokenA = srvA.readConfig().apiToken;

    {
      const raw = await createRawWsClient({ port: srvA.port, path: '/ws' });
      const status = raw.statusCode;
      await raw.waitClose(1500);
      raw.close();
      check('/ws 无任何凭据的升级请求被拒绝（401）', status === 401, 'HTTP ' + status);
    }

    let ticketUsedForOriginTest = await getWsTicket(srvA.base, apiTokenA);
    {
      const raw = await createRawWsClient({
        port: srvA.port,
        path: '/ws?ticket=' + encodeURIComponent(ticketUsedForOriginTest),
        headers: { Origin: 'https://evil.example' },
      });
      const status = raw.statusCode;
      raw.close();
      check('外站 Origin（https://evil.example）即使带有效 ticket 也被拒绝（403）', status === 403, 'HTTP ' + status);
    }

    {
      // 前一步 Origin 拒绝未消耗 ticket；现在同源 Origin 应能 101 连入，而同一 ticket 第二次使用返回 401
      const p = srvA.port;
      const c1 = await createRawWsClient({
        port: p,
        path: '/ws?ticket=' + encodeURIComponent(ticketUsedForOriginTest),
        headers: { Origin: `http://127.0.0.1:${p}` },
      });
      const firstStatus = c1.statusCode;
      c1.close();
      await c1.waitClose(1500);
      const c2 = await createRawWsClient({
        port: p,
        path: '/ws?ticket=' + encodeURIComponent(ticketUsedForOriginTest),
        headers: { Origin: `http://127.0.0.1:${p}` },
      });
      const secondStatus = c2.statusCode;
      c2.close();
      check('同源 Origin 可连入，且一次性 ticket 第二次使用被拒绝（401）', firstStatus === 101 && secondStatus === 401, `first=${firstStatus} second=${secondStatus}`);
    }

    {
      const r = await rawHttp({
        port: srvA.port,
        method: 'POST',
        path: '/api/ws-ticket',
        headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
        body: '{}',
      });
      check('跨站浏览器 fetch（Sec-Fetch-Site: cross-site）申请 ticket 被拒且无 CORS 放行头', r.statusCode === 403 && !r.headerText.toLowerCase().includes('access-control-allow-origin'));
    }

    {
      // A 类回归：提前 403 拒绝必须先排干请求体，否则大 body 残留在接收缓冲区即 close 会发 RST 使客户端 ECONNRESET
      const bigBody = 'x'.repeat(32768);
      const r = await rawHttp({
        port: srvA.port,
        method: 'POST',
        path: '/api/ws-ticket',
        headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
        body: bigBody,
      });
      check('跨站 POST 携带 32KB 请求体提前被拒 403 也不触发 RST（客户端完整收到 403 与干净关闭）', r.statusCode === 403 && !r.headerText.toLowerCase().includes('access-control-allow-origin'));
    }

    {
      const browser = await connectBrowserWs(srvA);
      browser.send({ type: 'hello' });
      const hello = await browser.wait((m) => m.type === 'hello');
      check('测试辅助函数经 apiToken 换取 ticket 可正常建立 /ws 并收到 hello', hello.apiToken === apiTokenA);
      // 保留下方命令/日志使用
      globalThis.__guardBrowserA = browser;
      globalThis.__guardHelloA = hello;
    }

    {
      const r1 = await rawHttp({ port: srvA.port, method: 'GET', path: '/%' });
      const r2 = await rawHttp({ port: srvA.port, method: 'GET', path: '/%E0%A4%A' });
      const h = await fetch(srvA.base + '/health');
      check('畸形 URI（/%、/%E0%A4%A）返回 400 且进程不崩溃', r1.statusCode === 400 && r2.statusCode === 400 && h.status === 200);
    }

    // 帧负例工具：快速建已认证 raw WS 连接
    async function rawAuthedWs() {
      const t = await getWsTicket(srvA.base, apiTokenA);
      const c = await createRawWsClient({ port: srvA.port, path: '/ws?ticket=' + encodeURIComponent(t) });
      if (c.statusCode !== 101) throw new Error('raw authed ws status ' + c.statusCode);
      return c;
    }

    {
      const c = await rawAuthedWs();
      // 只发超大声明头 + 掩码 key，不发 payload
      c.sendFrame({ opcode: 0x1, mask: true, forceLength: 2 * 1024 * 1024, payload: Buffer.alloc(0) });
      const closeFrame = await c.waitFrame((f) => f.opcode === 0x8, '1009 close frame', 2500).catch(() => null);
      await c.waitClose(2000);
      c.close();
      const h = await fetch(srvA.base + '/health');
      check('超大帧声明 2MB（未发 payload）立即触发 close 1009 且服务存活', Boolean(closeFrame && closeFrame.code === 1009) && h.status === 200, closeFrame ? 'close=' + closeFrame.code : 'no close frame');
    }

    {
      const c = await rawAuthedWs();
      c.sendFrame({ opcode: 0x1, payload: '{}', mask: false });
      const cf = await c.waitFrame((f) => f.opcode === 0x8, '1002 close', 2500).catch(() => null);
      c.close();
      check('未掩码客户端帧被拒绝（close 1002）', Boolean(cf && cf.code === 1002), cf ? 'code=' + cf.code : 'none');
    }

    {
      const c1 = await rawAuthedWs();
      c1.sendFrame({ opcode: 0x1, payload: '{}', mask: true, rsv: 4 });
      const cf1 = await c1.waitFrame((f) => f.opcode === 0x8).catch(() => null);
      c1.close();

      const c2 = await rawAuthedWs();
      c2.sendFrame({ opcode: 0x9, fin: false, payload: 'x', mask: true });
      const cf2 = await c2.waitFrame((f) => f.opcode === 0x8).catch(() => null);
      c2.close();
      check('RSV 非零与分片控制帧均被拒绝（close 1002）', Boolean(cf1 && cf1.code === 1002 && cf2 && cf2.code === 1002));
    }

    {
      const c = await rawAuthedWs();
      const text = JSON.stringify({ type: 'hello' });
      const cut = Math.floor(text.length / 2);
      const part1 = Buffer.from(text.slice(0, cut), 'utf8');
      const part2 = Buffer.from(text.slice(cut), 'utf8');
      c.sendFrame({ opcode: 0x1, fin: false, payload: part1, mask: true });
      c.sendFrame({ opcode: 0x9, fin: true, payload: Buffer.from('hb'), mask: true });
      c.sendFrame({ opcode: 0x0, fin: true, payload: part2, mask: true });
      const pong = await c.waitFrame((f) => f.opcode === 0xa, 'pong', 2500).catch(() => null);
      const helloFrame = await c.waitFrame((f) => f.opcode === 0x1 && f.payload.toString('utf8').includes('"type":"hello"'), 'hello reply', 2500).catch(() => null);
      c.close();
      check('合法分片消息（中间夹 ping 控制帧）正确重组处理并回 pong', Boolean(pong && helloFrame));
    }

    {
      const c = await rawAuthedWs();
      c.sendFrame({ opcode: 0x2, payload: Buffer.from('binary'), mask: true });
      const cf = await c.waitFrame((f) => f.opcode === 0x8).catch(() => null);
      c.close();
      check('二进制业务帧被拒绝（close 1003）', Boolean(cf && cf.code === 1003));
    }

    {
      const r = await rawHttp({ port: srvA.port, method: 'GET', path: '/%2e%2e/server.mjs' });
      check('编码路径穿越被拒绝且不泄露 server 源码', (r.statusCode === 403 || r.statusCode === 404) && !r.raw.includes('createSharedController'));
    }

    {
      const browser = globalThis.__guardBrowserA;
      browser.send({ type: 'setPublicUrl', url: 'http://user:pass@public.example.com' });
      await sleep(120);
      browser.send({ type: 'setPublicUrl', url: 'http://public.example.com' });
      await sleep(120);
      browser.send({ type: 'setPublicUrl', url: 'https://ok.example.com' });
      await sleep(150);
      browser.send({ type: 'hello' });
      const hello = await browser.wait((m) => m.type === 'hello' && m.publicUrl === 'https://ok.example.com');
      check('setPublicUrl 拒绝 user:pass 凭据与非 https 公网地址、允许合法 https', hello.publicUrl === 'https://ok.example.com');
      // 复位回空避免影响二维码缓存检查等
      browser.send({ type: 'setPublicUrl', url: '' });
      await sleep(100);
    }

    {
      // 纯模块级 .bak 损坏恢复测试（独立临时目录）
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-bak-test-'));
      try {
        const s1 = createConfigStore({ dataDir: dir });
        s1.load();
        await s1.save();
        s1.data.devices.push({ id: 'd_keep1', name: '保留机', tokenHash: 'a'.repeat(64) });
        await s1.save(); // 此时 .bak 还没有 d_keep1，main 有
        s1.data.devices.push({ id: 'd_keep2', name: '保留机2', tokenHash: 'b'.repeat(64) });
        await s1.save(); // 此时 .bak 有 d_keep1，main 有 d_keep1+d_keep2
        fs.writeFileSync(path.join(dir, 'config.json'), '{ 损坏的 JSON', 'utf8');
        const s2 = createConfigStore({ dataDir: dir });
        s2.load();
        check('config.json 损坏时 config-store 自动从 .bak 恢复且不丢已有配置', s2.data.devices.some((d) => d.id === 'd_keep1') && Boolean(s2.data.apiToken));
      } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    {
      // 写盘失败注入：只作用于 srvA 自己的临时 DATA_DIR（用同名普通文件占位使 mkdir 失败）
      const dataDir = srvA.dataDir;
      const movedDir = dataDir + '_moved_for_test';
      fs.renameSync(dataDir, movedDir);
      fs.writeFileSync(dataDir, 'blocker regular file', 'utf8');
      let pairRes;
      try {
        pairRes = await postJson(srvA.base, '/api/pair', { code: globalThis.__guardHelloA.pairCode, name: '不应落库设备' });
      } finally {
        fs.unlinkSync(dataDir);
        fs.renameSync(movedDir, dataDir);
      }
      const st = await (await fetch(srvA.base + '/api/status', { headers: { 'x-api-token': apiTokenA } })).json();
      check('持久化失败时配对返回 500、不返回 token、回滚内存设备（S-13）', pairRes.status === 500 && pairRes.data.ok === false && !pairRes.data.token && st.devices.length === 0, 'HTTP ' + pairRes.status);
    }

    /* ================= 3. srvB：V1/V2 兼容、ACK 来源、UNKNOWN 不重发、D-04 锁定与状态隔离 ================= */
    const srvB = await startIsolatedServer({ pairCode: '246810' });
    servers.push(srvB);
    const tokenB = srvB.readConfig().apiToken;

    const p1 = await pairOn(srvB, '设备一');
    const dev1 = await connectHelloDevice(srvB, p1, false, { volume: 9, maxVolume: 15 });
    const p2 = await pairOn(srvB, '设备二');
    const dev2 = await connectHelloDevice(srvB, p2, true, { volume: 5, maxVolume: 15 });

    {
      // 测试 1：V1 帧形状（首台设备自动成为初始目标，dev1 在线时直接发，dev1 回 ack）
      const reqP = apiCommand(srvB, { action: 'swipe', dir: 'up', timeoutMs: 2000 });
      const c = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe', 'V1 swipe');
      const pureV1 = typeof c.id === 'number' && c.dir === 'up' && !('commandId' in c) && !('parameters' in c) && !('protocolVersion' in c);
      dev1.send({ type: 'ack', id: c.id, ok: true, detail: 'v1 ok' });
      const r = await reqP;
      check('V1 旧版设备收到的 cmd 保持纯 V1 字段形状且回执正常', pureV1 && r.status === 200 && r.data.ok === true, `keys=${Object.keys(c).join(',')}`);
    }

    {
      // 显式切到 dev2（V2）
      const browserB = await connectBrowserWs(srvB);
      browserB.send({ type: 'selectDevice', id: p2.deviceId });
      await browserB.wait((m) => m.type === 'state' && m.activeDeviceId === p2.deviceId);
      globalThis.__guardBrowserB = browserB;

      const reqP = apiCommand(srvB, { action: 'tap', x: 0.5, y: 0.45, timeoutMs: 2000 });
      const m = await dev2.wait((m) => m.type === 'cmd' && m.action === 'tap', 'V2 tap');
      const required = ['protocolVersion', 'clientVersion', 'deviceId', 'sessionId', 'commandId', 'sequence', 'timestamp', 'expiresAt', 'action', 'parameters'];
      const hasAll = required.every((k) => m[k] !== undefined && m[k] !== null);
      const typed = m.protocolVersion === 2 && typeof m.commandId === 'string' && m.commandId.length > 10 && typeof m.sequence === 'number' && typeof m.expiresAt === 'number' && m.expiresAt > m.timestamp && typeof m.parameters === 'object' && m.parameters.x === 0.5 && typeof m.id === 'number';
      dev2.send({ type: 'ack', id: m.id, commandId: m.commandId, sessionId: m.sessionId, executionStatus: 'EXECUTED', ok: true, detail: 'done' });
      const r = await reqP;
      check('V2 设备收到完整 11 个必需字段且 EXECUTED 状态闭环', hasAll && typed && r.data.ok === true && r.data.executionStatus === 'EXECUTED');

      // EXPIRED 映射
      const reqExp = apiCommand(srvB, { action: 'swipe', dir: 'down', timeoutMs: 2000 });
      const mExp = await dev2.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'down', 'V2 swipe down');
      dev2.send({ type: 'ack', id: mExp.id, commandId: mExp.commandId, sessionId: mExp.sessionId, executionStatus: 'EXPIRED', ok: false, detail: '指令已过期' });
      const rExp = await reqExp;
      check('设备回执 executionStatus=EXPIRED 映射为 EXPIRED 且 ok:false', rExp.data.ok === false && rExp.data.executionStatus === 'EXPIRED');
    }

    {
      // ACK 来源校验：切回 dev1，dev2 冒名回 ACK 不应 resolve
      const browserB = globalThis.__guardBrowserB;
      browserB.send({ type: 'selectDevice', id: p1.deviceId });
      await browserB.wait((m) => m.type === 'state' && m.activeDeviceId === p1.deviceId);

      let finished = false;
      const reqP = apiCommand(srvB, { action: 'tap', x: 0.4, y: 0.4, timeoutMs: 3000 }).then((r) => { finished = true; return r; });
      const c = await dev1.wait((m) => m.type === 'cmd' && m.action === 'tap' && m.x === 0.4, 'dev1 tap 0.4');
      // 另一台设备 dev2 抢回同数字 id 的 ack
      dev2.send({ type: 'ack', id: c.id, ok: true, detail: 'spoof ack from other phone' });
      await sleep(300);
      const ignoredSpoof = !finished;
      dev1.send({ type: 'ack', id: c.id, ok: true, detail: 'real dev1 ack' });
      const r = await reqP;
      check('ACK 来源设备校验：其它设备冒名 ACK 被忽略且原请求等待真实目标 ACK（S-07）', ignoredSpoof && r.data.ok === true);
    }

    {
      // 顶号旧 socket 在途 pending 立即 UNKNOWN，且新连接 pending 不被旧关闭事件误杀
      let resolvedInfo = null;
      const oldInFlight = apiCommand(srvB, { action: 'swipe', dir: 'up', timeoutMs: 4000 }).then((r) => { resolvedInfo = r.data; return r; });
      const oldCmd = await dev1.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'up', 'old socket in-flight swipe');
      void oldCmd;

      const t0 = Date.now();
      const dev1New = await connectDeviceWs(srvB, p1.token); // 同 deviceId 新连接顶号
      await dev1New.wait((m) => m.type === 'welcome');
      const rOld = await oldInFlight;
      const dt = Date.now() - t0;

      // 现在发新指令应只到 dev1New
      const reqNew = apiCommand(srvB, { action: 'swipe', dir: 'down', timeoutMs: 2500 });
      const newCmd = await dev1New.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'down', 'new socket swipe down');
      await sleep(150);
      const oldGotNothing = !dev1.hasQueued((m) => m.type === 'cmd' && m.dir === 'down');
      dev1New.send({ type: 'ack', id: newCmd.id, ok: true });
      const rNew = await reqNew;
      check('同 deviceId 顶号：旧在途指令立即标 UNKNOWN（按 client 归属），新连接指令不误伤', resolvedInfo && resolvedInfo.executionStatus === 'UNKNOWN' && dt < 3000 && oldGotNothing && rNew.data.ok === true, `UNKNOWN耗时=${dt}ms`);
      globalThis.__guardDev1New = dev1New;
      dev1.close();
    }

    {
      // 非幂等超时 UNKNOWN + 重连不重发
      const browserB = globalThis.__guardBrowserB;
      browserB.send({ type: 'selectDevice', id: p2.deviceId });
      await browserB.wait((m) => m.type === 'state' && m.activeDeviceId === p2.deviceId);

      const reqP = apiCommand(srvB, { action: 'swipe', dir: 'up', timeoutMs: 600 });
      const lostCmd = await dev2.wait((m) => m.type === 'cmd' && m.action === 'swipe' && m.dir === 'up', 'will drop ack cmd');
      // 故意不回 ack，等超时
      const rTimeout = await reqP;
      check('非幂等指令 ACK 超时返回 UNKNOWN（不是简单 ok:false 失败语义）', rTimeout.data.ok === false && rTimeout.data.executionStatus === 'UNKNOWN' && rTimeout.data.errorCode === 'ACK_TIMEOUT');

      dev2.close();
      await sleep(200);
      const dev2Re = await connectHelloDevice(srvB, p2, true);
      let gotAutoResend = false;
      dev2Re.ws.addEventListener('message', (ev) => {
        try { const m = JSON.parse(ev.data); if (m.type === 'cmd' && m.commandId === lostCmd.commandId) gotAutoResend = true; } catch { /* ignore */ }
      });
      await sleep(800);
      check('断线/重连后服务端不自动重发丢失 ACK 的非幂等 commandId', !gotAutoResend);
      globalThis.__guardDev2Re = dev2Re;
    }

    {
      // D-04：锁定 dev1 后，dev1 离线即使 dev2 仍在线也返回 OFFLINE 且不发给 dev2
      const browserB = globalThis.__guardBrowserB;
      browserB.send({ type: 'selectDevice', id: p1.deviceId });
      await browserB.wait((m) => m.type === 'state' && m.activeDeviceId === p1.deviceId);

      const dev1Locked = globalThis.__guardDev1New;
      dev1Locked.close();
      await browserB.wait((m) => m.type === 'state' && !m.devices.find((d) => d.id === p1.deviceId).online);

      const dev2Still = globalThis.__guardDev2Re;
      const rOff = await apiCommand(srvB, { action: 'swipe', dir: 'up' });
      await sleep(200);
      const notSentToDev2 = !dev2Still.hasQueued((m) => m.type === 'cmd');
      check('D-04 锁定目标离线：返回 OFFLINE，不发给其它在线手机也不静默执行 Mock', rOff.data.ok === false && rOff.data.errorCode === 'OFFLINE' && rOff.data.status === 'OFFLINE' && notSentToDev2);

      // 锁定目标重连恢复控制
      const dev1Back = await connectDeviceWs(srvB, p1.token);
      dev1Back.send({ type: 'hello', model: 'GuardSim', volume: 9, maxVolume: 15 });
      const reqR = apiCommand(srvB, { action: 'back', timeoutMs: 2000 });
      const cBack = await dev1Back.wait((m) => m.type === 'cmd' && m.action === 'back', 'reconnected locked target receives cmd');
      dev1Back.send({ type: 'ack', id: cBack.id, ok: true });
      const rBack = await reqR;
      check('D-04 锁定目标重新上线后自动恢复控制', rBack.data.ok === true && !dev2Still.hasQueued((m) => m.type === 'cmd'));
      globalThis.__guardDev1Back = dev1Back;
    }

    {
      // R-1：非当前设备上报音量不污染当前展示音量
      const browserB = globalThis.__guardBrowserB;
      browserB.send({ type: 'selectDevice', id: p1.deviceId });
      await browserB.wait((m) => m.type === 'state' && m.activeDeviceId === p1.deviceId);
      const dev1Back = globalThis.__guardDev1Back;
      const dev2Still = globalThis.__guardDev2Re;

      // 确认 dev1 当前音量（先由 dev1 上报 volume:11）
      dev1Back.send({ type: 'volume', volume: 11, maxVolume: 15 });
      await sleep(100);
      // 非当前目标 dev2 上报音量 3
      dev2Still.send({ type: 'volume', volume: 3, maxVolume: 15 });
      await sleep(150);

      const freshB = await connectBrowserWs(srvB);
      freshB.send({ type: 'hello' });
      const h = await freshB.wait((m) => m.type === 'hello');
      freshB.close();
      check('非当前目标手机上报音量不覆盖当前展示音量（R-1 隔离修复）', h.volume === 11, 'volume=' + h.volume);

      // R-2：音量调节失败 ACK 不污染音量
      const setReq = apiCommand(srvB, { action: 'setVolume', value: 2, timeoutMs: 2000 });
      const sc = await dev1Back.wait((m) => m.type === 'cmd' && m.action === 'setVolume' && m.value === 2, 'setVolume 2');
      dev1Back.send({ type: 'ack', id: sc.id, ok: false, detail: '模拟系统拒绝音量调节' });
      const sr = await setReq;
      const freshB2 = await connectBrowserWs(srvB);
      freshB2.send({ type: 'hello' });
      const h2 = await freshB2.wait((m) => m.type === 'hello');
      freshB2.close();
      check('音量调节收到失败 ACK 时不把假音量写入状态（R-2 乐观更新修复）', sr.data.ok === false && h2.volume === 11, 'volume=' + h2.volume);
    }

    {
      // R-6：x=0 坐标不被默认值吞掉
      const dev1Back = globalThis.__guardDev1Back;
      const reqP = apiCommand(srvB, { action: 'tap', x: 0, y: 0.25, timeoutMs: 2000 });
      const m = await dev1Back.wait((m) => m.type === 'cmd' && m.action === 'tap' && m.y === 0.25, 'tap x=0');
      dev1Back.send({ type: 'ack', id: m.id, ok: true });
      const r = await reqP;
      check('参数归一化保留合法边界 x=0（不变成 0.5）', m.x === 0 && r.data.ok === true);
    }

    {
      // PC-01：两个并发 cmd 回执乱序返回时仍按 commandId 正确关联
      const dev1Back = globalThis.__guardDev1Back;
      const browserB = globalThis.__guardBrowserB;
      browserB.clearQueue();
      browserB.send({ type: 'cmd', action: 'tap', x: 0.1, y: 0.2 });
      browserB.send({ type: 'cmd', action: 'tap', x: 0.8, y: 0.2 });

      const c1 = await dev1Back.wait((m) => m.type === 'cmd' && m.action === 'tap' && m.x === 0.1, 'cmd1');
      const c2 = await dev1Back.wait((m) => m.type === 'cmd' && m.action === 'tap' && m.x === 0.8, 'cmd2');
      // 逆序回 ack
      dev1Back.send({ type: 'ack', id: c2.id, ok: true, detail: 'second-sent' });
      await sleep(40);
      dev1Back.send({ type: 'ack', id: c1.id, ok: true, detail: 'first-sent' });

      const aFirst = await browserB.wait((m) => m.type === 'ack' && m.detail === 'second-sent');
      const aSecond = await browserB.wait((m) => m.type === 'ack' && m.detail === 'first-sent');
      check('浏览器 cmd 回执携带 commandId 与 executionStatus 字段', typeof aFirst.commandId === 'string' && typeof aSecond.commandId === 'string' && aFirst.commandId !== aSecond.commandId && aFirst.executionStatus === 'EXECUTED');
    }

    /* ================= 4. srvC：D-07 设备面独立监听平面 ================= */
    {
      const srvNoDevice = await startIsolatedServer({ pairCode: '' });
      servers.push(srvNoDevice);
      check('D-07 未配置 DEVICE_HOST 时设备面监听器默认关闭', srvNoDevice.devicePort === null);
      await srvNoDevice.stop();
    }

    {
      const srvC = await startIsolatedServer({ pairCode: '246810', extraEnv: { DEVICE_HOST: '127.0.0.1', DEVICE_PORT: '0' } });
      servers.push(srvC);
      const dp = srvC.devicePort;
      check('D-07 配置 DEVICE_HOST 后设备面监听器在独立端口启动', Number.isInteger(dp) && dp > 0 && dp !== srvC.port, 'devicePort=' + dp);

      const baseD = `http://127.0.0.1:${dp}`;
      const pairRes = await postJson(baseD, '/api/pair', { code: '246810', name: '局域网设备', model: 'LanSim', platform: 'android' });
      let devWsOk = false;
      if (pairRes.status === 200 && pairRes.data.token) {
        try {
          const w = new WebSocket(`ws://127.0.0.1:${dp}/device?token=${encodeURIComponent(pairRes.data.token)}`);
          await new Promise((res, rej) => { w.addEventListener('open', res, { once: true }); w.addEventListener('error', rej, { once: true }); });
          w.send(JSON.stringify({ type: 'hello', model: 'LanSim', volume: 4, maxVolume: 15 }));
          const welcome = await new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('welcome timeout')), 2000);
            w.addEventListener('message', (ev) => {
              try { const m = JSON.parse(ev.data); if (m.type === 'welcome') { clearTimeout(t); res(m); } } catch { /* ignore */ }
            });
          });
          devWsOk = Boolean(welcome && welcome.deviceId === pairRes.data.deviceId);
          w.close();
        } catch { devWsOk = false; }
      }
      check('设备面端口可正常完成配对与 /device 连接', pairRes.status === 200 && devWsOk);

      const apiTok = srvC.readConfig().apiToken;
      const wsOnDevice = await createRawWsClient({ port: dp, path: '/ws', headers: { 'x-api-token': apiTok } });
      const wsStatus = wsOnDevice.statusCode;
      wsOnDevice.close();
      check('设备面端口拒绝 /ws 升级（即使携带有效 apiToken 也返回 403）', wsStatus === 403, 'HTTP ' + wsStatus);

      const rRoot = await rawHttp({ port: dp, method: 'GET', path: '/' });
      const rCmd = await postJson(baseD, '/api/command', { action: 'swipe', dir: 'up' }, apiTok);
      const rStat = await rawHttp({ port: dp, method: 'GET', path: '/api/status', headers: { 'x-api-token': apiTok } });
      const rHealth = await rawHttp({ port: dp, method: 'GET', path: '/health' });
      const healthObj = JSON.parse(rHealth.body.toString('utf8'));
      check('设备面端口拒绝网页与管理 API（带正确 apiToken 仍 403），/health 最小化不含设备名', rRoot.statusCode === 403 && rCmd.status === 403 && rStat.statusCode === 403 && healthObj.ok === true && !('device' in healthObj) && !('volume' in healthObj));
    }

    {
      const f1 = await expectStartFailure({ DEVICE_HOST: '0.0.0.0', DEVICE_PORT: '0' }, '0.0.0.0');
      check('D-07 DEVICE_HOST=0.0.0.0 启动 fail-closed（非零退出且日志说明原因）', f1.code !== 0 && f1.code !== 'timeout' && f1.logs.includes('0.0.0.0'), 'exit=' + f1.code);

      const f2 = await expectStartFailure({ DEVICE_HOST: '8.8.8.8', DEVICE_PORT: '0' }, '8.8.8.8');
      check('D-07 DEVICE_HOST 为公网 IP（8.8.8.8）拒绝绑定启动', f2.code !== 0 && f2.code !== 'timeout' && f2.logs.includes('DEVICE_HOST'), 'exit=' + f2.code);

      const f3 = await expectStartFailure({ DEVICE_HOST: '10.255.254.253', DEVICE_PORT: '0' }, 'non-local private');
      // 若本机恰好有该 IP 则跳过强断言只记录，否则必须为拒绝（几乎不可能有）
      const osInterfacesText = JSON.stringify(os.networkInterfaces());
      const existsLocally = osInterfacesText.includes('10.255.254.253');
      check('D-07 DEVICE_HOST 非本机网卡上的内网 IP 拒绝错误绑定', existsLocally || (f3.code !== 0 && f3.logs.includes('不在本机')));
    }

    globalThis.__guardBrowserA.close();
    globalThis.__guardBrowserB.close();
  } catch (e) {
    failed++;
    console.error('测试异常：', e && e.stack ? e.stack : e);
  } finally {
    for (const s of servers) {
      try { await s.stop(); } catch { /* ignore */ }
    }
  }

  console.log(`\n${results.length - failed}/${results.length} 项通过`);
  process.exit(failed ? 1 : 0);
})();
