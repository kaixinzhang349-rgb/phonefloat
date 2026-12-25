#!/usr/bin/env node
/**
 * PhoneFloat server.mjs — 薄启动入口（B 阶段模块化）
 * 业务与路由门面位于 src/shared-controller.mjs；本地运行时继续保持零第三方 npm 依赖。
 *
 * 环境变量（默认保持旧版兼容）：
 *  PORT           管理面监听端口（默认 5173；支持传 0 由操作系统分配随机空闲端口，供隔离测试使用）
 *  HOST           管理面监听地址（默认 127.0.0.1；不要把管理页面/WS 暴露到公网）
 *  DATA_DIR       配置与审计数据目录（默认 ./data；测试应传独立临时目录）
 *  PAIR_CODE      固定配对码（仅限本地隔离测试！设置后绕过有效期，正式环境严禁设置）
 *  DEVICE_HOST    设备面监听器绑定的内网 IPv4（默认空 = 不启用；禁止 0.0.0.0 与非本机公网 IP）
 *  DEVICE_PORT    设备面监听器端口（默认 0 自动分配）
 *  TRUST_PROXY    为 1/true 时采信受信反代传入的 X-Real-IP 做按 IP 配对限速
 *  WS_MAX_MESSAGE_BYTES  入站 WS 单帧/重组消息上限（默认 65536 = 64KB）
 *  PAIR_BROKER_HTTP       为 1/true 时开启 B1/B2/P1/P2/R1（默认 false）
 *  RELAY_ENABLED          为 1/true 时开启电脑侧出站 relay-client（默认 false）
 *  RELAY_LOCAL_URL        电脑侧 Controller 出站连接用的 Relay 地址（绝不下发给手机）
 *  RELAY_PUBLIC_URL       手机端 R1 唯一 Relay 下发地址来源（非空且路径 /relay，非回环须 wss）
 *  INTERNAL_BROKER_SECRET 可选同机跨进程验票内部密钥（>=32 字符，环境变量内存注入，绝不打印/落盘）
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSharedController } from './src/shared-controller.mjs';
import { validateDeviceBindHost } from './src/connection-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WANT_ADB = process.argv.includes('--adb');

async function main() {
  const deviceHostRaw = String(process.env.DEVICE_HOST || '').trim();
  let deviceHost = '';
  if (deviceHostRaw) {
    // D-07 fail-closed：在任何端口绑定之前先验证设备面地址合法性
    try {
      deviceHost = validateDeviceBindHost(deviceHostRaw);
    } catch (e) {
      console.error('[config] DEVICE_HOST 校验失败，拒绝启动：' + (e && e.message ? e.message : e));
      process.exit(1);
      return;
    }
  }

  const port = Number(process.env.PORT !== undefined && process.env.PORT !== '' ? process.env.PORT : 5173);
  const host = process.env.HOST || '127.0.0.1';
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const pairCodeEnv = String(process.env.PAIR_CODE || '').trim();

  // AP-6a 新增开关：全部默认关闭，仅显式 '1'/'true' 开启
  const brokerHttpEnabled = process.env.PAIR_BROKER_HTTP === '1' || process.env.PAIR_BROKER_HTTP === 'true';
  const relayEnabled = process.env.RELAY_ENABLED === '1' || process.env.RELAY_ENABLED === 'true';

  const controller = createSharedController({
    dataDir,
    host,
    port,
    pairCodeEnv,
    wantAdb: WANT_ADB,
    adbPath: process.env.ADB_PATH || 'adb',
    deviceHost,
    devicePort: Number(process.env.DEVICE_PORT || 0),
    trustProxy: process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true',
    wsMaxMessageBytes: Number(process.env.WS_MAX_MESSAGE_BYTES || 65536),
    brokerHttpEnabled,
    relayEnabled,
    relayLocalUrl: String(process.env.RELAY_LOCAL_URL || '').trim(),
    relayPublicUrl: String(process.env.RELAY_PUBLIC_URL || '').trim(),
    internalBrokerSecret: String(process.env.INTERNAL_BROKER_SECRET || ''),
  });

  const bound = await controller.start();

  // 机器可读就绪行：隔离测试据此获取 OS 实际分配的随机回环端口
  console.log('PF_READY ' + JSON.stringify({ port: bound.port, devicePort: bound.devicePort }));

  console.log('');
  console.log('  PhoneFloat 2.0 工作台');
  console.log(`  控制台地址 : http://${host === '0.0.0.0' ? 'localhost' : host}:${bound.port}`);
  console.log(`  当前后端   : ${controller.connectionManager.getStatusSnapshot().mode === 'adb' ? 'ADB 真机控制' : '演示模式（等手机联网接入）'}`);
  console.log(`  配对码     : ${controller.publicState().pairCode}${pairCodeEnv ? '（来自 PAIR_CODE，固定可用）' : '（10 分钟内有效）'}`);
  console.log(`  数据文件   : ${controller.configStore.configFile}`);
  if (bound.devicePort !== null) console.log(`  设备面端口 : ${deviceHost}:${bound.devicePort}（仅 /health、/api/pair、/device${brokerHttpEnabled ? ' 与 P1/P2/R1' : ''}）`);
  console.log('  公网边界   : 严禁反代 / 或 /ws；公网只放行 POST /api/pair 与 /device');
  if (brokerHttpEnabled) console.log('  Broker HTTP: 已开启（回环/HTTPS 及受信 RFC1918 私网直连可用；公网/非私网或带代理转发头的明文一律拒绝）');
  if (relayEnabled) console.log('  Relay 出站 : 已开启（仅电脑侧 relayLocalUrl，手机侧 R1 仅下发 relayPublicUrl）');
  console.log('');

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 1500);
    forceTimer.unref?.();
    await controller.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

main().catch((err) => {
  console.error('[server] 启动失败：' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
