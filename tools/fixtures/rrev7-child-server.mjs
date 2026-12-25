#!/usr/bin/env node
/**
 * rrev7-child-server.mjs — R-REV-7 固定入库测试子进程辅助器（AP-6a 阶段 3，与 broker-http-test 同 commit）
 *
 * 仅在测试中被 broker-http-test.mjs 以 spawn(process.execPath, [fixturePath], ...) 启动：
 *  - 使用独立进程内新的 createSharedController 实例与真实临时 DATA_DIR；
 *  - 通过 stdin 换行 JSON 接收命令、stdout 输出 'PF_READY {...}' 就绪行与 JSON cmd_result 响应（互斥串行处理命令）；
 *  - 支持注入 configStore.save 失败（包装方法，不污染磁盘模块）、WAL beforeWalAppend ENOSPC 抛错、慢恢复延迟与恢复标记文件；
 *  - 绝不打印任何 token / secret / deviceNonce / apiToken 到 stdout/stderr。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createSharedController } from '../../src/shared-controller.mjs';

const dir = String(process.env.RREV7_DATA_DIR || '');
const port = Number(process.env.RREV7_PORT || 0);
const checkDeviceId = String(process.env.RREV7_CHECK_DEVICE_ID || '');
const delayMs = Math.max(0, Number(process.env.RREV7_RESTORE_DELAY_MS || 0) || 0);
const retryIntervalMs = Math.max(100, Number(process.env.RREV7_RETRY_INTERVAL_MS || '600000') || 600_000);

if (!dir || !Number.isInteger(port) || port < 0) {
  process.stderr.write('RREV7 fixture 缺少有效 RREV7_DATA_DIR 或 RREV7_PORT\n');
  process.exit(2);
}

let forceSaveFail = process.env.RREV7_FORCE_SAVE_FAIL === '1';
let forceWalFail = process.env.RREV7_FORCE_WAL_FAIL === '1';

async function main() {
  const testFaultHooks = {
    beforeWalRestore: async () => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    },
    onWalRestored: () => {
      // 同步写标记文件（供主进程在 TCP connect 成功回调内同步 existsSync 做跨进程 happens-before 判定）
      fs.writeFileSync(path.join(dir, 'rrev7-wal-restored.marker'), String(Date.now()));
    },
    beforeWalAppend: async () => {
      if (forceWalFail) throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' });
    },
  };

  const app = createSharedController({
    dataDir: dir,
    host: '127.0.0.1',
    port,
    deviceHost: '', // 单监听端口：仅 management 面 listener（/device 与 R1、P1/P2、/api/pair 都在此端口）
    wantAdb: false,
    brokerHttpEnabled: true,
    relayEnabled: false,
    revocationRetryIntervalMs: retryIntervalMs,
    testFaultHooks,
  });

  const origSave = app.configStore.save.bind(app.configStore);
  app.configStore.save = () => (forceSaveFail ? Promise.resolve(false) : origSave());

  const bound = await app.start();

  const snapshotMeta = () => ({
    diag: app.getRevocationDiagnostics(),
    publicStateSecurityDegraded: app.publicState().securityDegraded,
  });
  const hasDev = (id) => Boolean(app.deviceRegistry.findById(String(id || checkDeviceId || '')));

  process.stdout.write('PF_READY ' + JSON.stringify({
    port: bound.port,
    devicePort: bound.devicePort,
    pid: process.pid,
    hasDeviceInRegistry: checkDeviceId ? hasDev(checkDeviceId) : false,
    ...snapshotMeta(),
  }) + '\n');

  async function handleCommand(msg) {
    const id = msg && msg.id;
    const cmd = String((msg && msg.cmd) || '');
    try {
      if (cmd === 'revoke') {
        const targetId = String(msg.deviceId || '');
        const res = await app.revokeAndRemoveDevice(targetId);
        return {
          type: 'cmd_result', id, ok: res.ok, res,
          ...snapshotMeta(),
          hasDeviceInRegistry: Boolean(app.deviceRegistry.findById(targetId)),
          onlineDeviceIds: Array.from(app.connectionManager.deviceClients.keys()),
        };
      }
      if (cmd === 'set_flags') {
        if (typeof msg.forceSaveFail === 'boolean') forceSaveFail = msg.forceSaveFail;
        if (typeof msg.forceWalFail === 'boolean') forceWalFail = msg.forceWalFail;
        return { type: 'cmd_result', id, ok: true, forceSaveFail, forceWalFail, ...snapshotMeta() };
      }
      if (cmd === 'retry_revocations') {
        const r = await app.retryPendingRevocationsNow();
        return {
          type: 'cmd_result', id, ok: r.ok, result: r,
          publicStateSecurityDegraded: app.publicState().securityDegraded,
          ...snapshotMeta(),
        };
      }
      if (cmd === 'get_pair_code') {
        return {
          type: 'cmd_result', id,
          pairCode: app.publicState().pairCode,
          hasDeviceInRegistry: checkDeviceId ? hasDev(checkDeviceId) : false,
          onlineDeviceIds: Array.from(app.connectionManager.deviceClients.keys()),
          ...snapshotMeta(),
        };
      }
      if (cmd === 'ensure_mirror_backup') {
        // 绕过 forceSaveFail 直接用 origSave 真实落盘并轮换 .bak（写前把上一份主文件复制为 .bak）
        await app.configStore.flush();
        const a = await origSave();
        await app.configStore.flush();
        const b = await origSave();
        await app.configStore.flush();
        return { type: 'cmd_result', id, ok: Boolean(a && b), ...snapshotMeta() };
      }
      if (cmd === 'exec') {
        // 在目标子进程内通过真实 commandManager / connectionManager 向指定 deviceId 下发指令
        const targetId = String(msg.deviceId || '');
        const action = String(msg.action || 'swipe');
        const payload = action === 'swipe' ? { dir: 'up' } : { action };
        const r = await app.executeAction(action, payload, 'rrev7-fixture', Number(msg.timeoutMs) || 1500, targetId);
        return {
          type: 'cmd_result', id,
          ok: Boolean(r && r.ok),
          errorCode: (r && r.errorCode) || null,
          executionStatus: (r && r.executionStatus) || null,
          routeKind: (r && r.routeKind) || null,
          simulated: Boolean(r && r.simulated),
        };
      }
      if (cmd === 'stop') {
        await app.stop();
        process.stdout.write(JSON.stringify({ type: 'cmd_result', id, ok: true }) + '\n', () => {
          process.exit(0);
        });
        return null;
      }
      return { type: 'cmd_result', id, ok: false, error: 'unknown fixture cmd' };
    } catch (e) {
      return { type: 'cmd_result', id, ok: false, error: String(e && e.message ? e.message : e) };
    }
  }

  let queue = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    queue = queue.then(async () => {
      const reply = await handleCommand(msg);
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    });
  });
}

main().catch((err) => {
  // 启动失败（如 WAL 损坏或 controllerId 无法持久化）：绝不输出 PF_READY，直接非零退出
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write('RREV7_START_FAILED ' + msg + '\n');
  process.exit(1);
});
