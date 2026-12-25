/**
 * connection-manager.mjs — 设备/浏览器连接表、D-04 目标锁定与设备面监听地址校验（D-07）
 * backend（device/adb/mock）与 pathPolicy（Local/Relay/Auto 路径）解耦：B 阶段保留本地传输接入，
 * 路径策略接口字段在后续 D/E 阶段扩展，不在 B 改变现有网络行为。
 */
import net from 'node:net';
import os from 'node:os';

export function isPrivateLanIPv4(ip) {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map((x) => Number(x));
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function isLoopbackAddress(addr) {
  if (!addr) return false;
  const s = String(addr);
  return s === '::1' || s.startsWith('127.') || s.startsWith('::ffff:127.');
}

/**
 * D-07：校验设备面监听器绑定地址（fail-closed）：
 * - 拒绝 0.0.0.0；
 * - 允许 127.0.0.1（仅本机回环测试/本机绑定，不暴露到局域网）；
 * - 其它必须是本机网卡上真实存在的 RFC1918 私网 IPv4，禁止公网 IP 或不在本机网卡上的 IP。
 */
export function validateDeviceBindHost(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) throw new Error('DEVICE_HOST 不能为空（未配置时应保持为空以关闭设备面监听）');
  if (!net.isIPv4(host)) throw new Error(`DEVICE_HOST 必须是 IPv4 地址（收到：${host}）`);
  if (host === '0.0.0.0') throw new Error('禁止将设备面监听器绑定到 0.0.0.0（D-07）');
  if (host === '127.0.0.1') return host;

  if (!isPrivateLanIPv4(host)) {
    throw new Error(`DEVICE_HOST=${host} 不是 RFC1918 局域网私网地址，拒绝绑定以防暴露公网接口`);
  }
  const interfaces = os.networkInterfaces();
  const localIps = [];
  for (const list of Object.values(interfaces)) {
    for (const item of list || []) {
      if (item && item.family === 'IPv4' && !item.internal) localIps.push(item.address);
    }
  }
  if (!localIps.includes(host)) {
    throw new Error(`DEVICE_HOST=${host} 不在本机局域网网卡地址列表中（本机可用：${localIps.join(', ') || '无'}），拒绝错误绑定`);
  }
  return host;
}

export function createConnectionManager({
  deviceRegistry,
  stateManager,
  adbBackend,
  mockBackend,
  hooks = {},
} = {}) {
  const deviceClients = new Map(); // deviceId -> client
  const browserClients = new Set();
  let activeDeviceId = null;
  let lockedDeviceId = null;

  function isOnline(id) {
    const c = id ? deviceClients.get(id) : null;
    return Boolean(c && !c.closed);
  }

  function addDeviceSocket(client, deviceId) {
    const old = deviceClients.get(deviceId);
    deviceClients.set(deviceId, client);
    client.deviceId = deviceId;

    let replaced = false;
    if (old && old !== client) {
      replaced = true;
      // 先精确清理旧 socket 自己的在途指令，再通知顶号关闭旧连接
      hooks.failClientPending?.(old, '设备连接已被新会话替换，在途指令结果未知');
      try { old.sendJson({ type: 'error', detail: 'replaced' }); } catch { /* ignore */ }
      try { old.close(1000, 'replaced'); } catch { /* ignore */ }
    }

    // D-04：不抢占策略
    if (lockedDeviceId === deviceId) {
      // 锁定的目标手机重连回来 → 恢复为当前展示活跃目标
      activeDeviceId = deviceId;
    } else if (lockedDeviceId === null && activeDeviceId === null) {
      // 尚未选择/锁定过任何设备 → 第一台上线设备成为初始目标
      activeDeviceId = deviceId;
      lockedDeviceId = deviceId;
    }
    // 其它情况（已有锁定或当前目标）：新上线设备绝不抢占 activeDeviceId / lockedDeviceId

    return { replaced };
  }

  function removeDeviceSocket(client) {
    const id = client.deviceId;
    // 无论是否当前 Map 中的连接，都只清理这个 client 自己的 pending（顶号旧连接也不会漏清/误清）
    hooks.failClientPending?.(client, '设备连接已断开，在途指令结果未知');

    if (!id) return false;
    if (deviceClients.get(id) !== client) return false; // 旧 socket 迟到关闭事件不能删新连接或误报下线

    deviceClients.delete(id);
    if (activeDeviceId === id) activeDeviceId = null; // 保留 lockedDeviceId，不自动切到其它手机
    hooks.stopAuto?.('设备断开');
    hooks.stopMacro?.('设备断开', id);
    return true;
  }

  function selectDevice(id) {
    if (!deviceClients.has(id) || !isOnline(id)) return false;
    const changed = activeDeviceId !== id;
    activeDeviceId = id;
    lockedDeviceId = id;
    if (changed) {
      hooks.stopAuto?.('切换设备');
      hooks.stopMacro?.('切换设备');
    }
    return true;
  }

  function resolveRoute(targetDeviceId) {
    const id = targetDeviceId || lockedDeviceId || activeDeviceId;
    if (id) {
      const client = deviceClients.get(id);
      if (client && !client.closed) return { kind: 'device', deviceId: id, client };
      return { kind: 'offline', deviceId: id };
    }
    // 仅在从未选择/锁定任何手机时保留初始演示态的后端展示（mock 或显式 --adb）
    if (adbBackend.state.enabled && adbBackend.state.ok) return { kind: 'adb' };
    return { kind: 'mock' };
  }

  function getOnlineIdSet() {
    const set = new Set();
    for (const [id, c] of deviceClients) {
      if (c && !c.closed) set.add(id);
    }
    return set;
  }

  function getStatusSnapshot() {
    const onlineActive = Boolean(activeDeviceId && isOnline(activeDeviceId));
    let mode = 'mock';
    if (onlineActive) mode = 'device';
    else if (adbBackend.state.enabled && adbBackend.state.ok) mode = 'adb';

    let v;
    let deviceName;
    if (mode === 'device') {
      v = stateManager.getVolumeFor(activeDeviceId, { volume: 8, maxVolume: 15 });
      deviceName = (deviceRegistry.findById(activeDeviceId) || {}).name || '未知设备';
    } else if (mode === 'adb') {
      v = adbBackend.state;
      deviceName = adbBackend.state.device;
    } else {
      v = mockBackend.getState();
      deviceName = '演示设备（Mock）';
    }

    return {
      mode,
      volume: v.volume,
      maxVolume: v.maxVolume,
      device: deviceName,
      hasDevice: mode !== 'mock',
      activeDeviceId: mode === 'device' ? activeDeviceId : null,
    };
  }

  function getTargetMaxVolume(deviceId) {
    return stateManager.getVolumeFor(deviceId, { volume: 8, maxVolume: 15 }).maxVolume || 15;
  }

  return {
    deviceClients,
    browserClients,
    addDeviceSocket,
    removeDeviceSocket,
    selectDevice,
    resolveRoute,
    getOnlineIdSet,
    getStatusSnapshot,
    getTargetMaxVolume,
    isOnline,
    get activeDeviceId() { return activeDeviceId; },
    get lockedDeviceId() { return lockedDeviceId; },
  };
}
