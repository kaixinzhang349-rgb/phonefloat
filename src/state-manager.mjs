/**
 * state-manager.mjs — 按 deviceId 隔离的设备状态（音量、能力与客户端版本）
 * 修复 R-1：非当前目标设备上报 volume/hello 不再污染当前展示音量。
 */
import { clamp } from './protocol-v1.mjs';

export function createStateManager() {
  const volumes = new Map(); // deviceId -> { volume, maxVolume }

  function getVolumeFor(deviceId, fallback = { volume: 8, maxVolume: 15 }) {
    if (!deviceId) return { ...fallback };
    if (!volumes.has(deviceId)) volumes.set(deviceId, { ...fallback });
    return { ...volumes.get(deviceId) };
  }

  function updateVolumeReport(deviceId, msg = {}) {
    if (!deviceId) return getVolumeFor(null);
    const cur = getVolumeFor(deviceId);
    if (typeof msg.maxVolume === 'number' && msg.maxVolume > 0) {
      cur.maxVolume = clamp(Math.round(msg.maxVolume), 1, 30);
    }
    if (typeof msg.volume === 'number') {
      cur.volume = clamp(Math.round(msg.volume), 0, cur.maxVolume);
    }
    volumes.set(deviceId, cur);
    return { ...cur };
  }

  /** 仅当指令确认执行成功（ok=true）后，才把指令结果提交进对应设备的音量缓存 */
  function applyConfirmedCmdVolume(deviceId, cmd, fallback) {
    if (!deviceId || !cmd) return;
    const cur = getVolumeFor(deviceId, fallback);
    if (cmd.action === 'setVolume') cur.volume = clamp(cmd.value, 0, cur.maxVolume);
    else if (cmd.action === 'volume') cur.volume = clamp(cur.volume + cmd.delta, 0, cur.maxVolume);
    else return;
    volumes.set(deviceId, cur);
  }

  return {
    getVolumeFor,
    updateVolumeReport,
    applyConfirmedCmdVolume,
  };
}
