/**
 * protocol-v1.mjs — 原版 V1 指令归一化与线上帧格式（保持旧 Android 与旧脚本兼容）
 * 修复：x/y 合法值 0 不再被 `|| 0.5` 吞掉；setVolume 上限按目标设备 maxVolume 传入。
 */

export const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

function coordOrDefault(raw, def) {
  if (raw === undefined || raw === null || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, 0, 1) : def;
}

function normalizeMediaPackage(raw) {
  const s = String(raw == null ? '' : raw).trim();
  return /^[A-Za-z0-9_][A-Za-z0-9_.]{1,99}$/.test(s) ? s : '';
}

export function normalizeCmdV1(raw = {}, maxVolume = 15) {
  const action = String(raw.action || '');
  const maxV = Math.max(1, Number(maxVolume) || 15);
  switch (action) {
    case 'swipe': return { action, dir: raw.dir === 'down' ? 'down' : 'up' };
    case 'tap': return { action, x: coordOrDefault(raw.x, 0.5), y: coordOrDefault(raw.y, 0.45) };
    case 'back': case 'home': return { action };
    case 'volume': return { action, delta: Number(raw.delta) >= 0 ? 1 : -1 };
    case 'setVolume': return { action, value: clamp(Math.round(Number(raw.value) || 0), 0, maxV) };
    case 'mute': return { action: 'setVolume', value: 0 };
    // U3 媒体会话动作：由声明了 mediaSession 能力的新客户端处理；旧客户端会明确回不支持
    case 'MEDIA_PLAY_PAUSE': case 'MEDIA_NEXT': case 'MEDIA_PREVIOUS': {
      const out = { action };
      const pkg = normalizeMediaPackage(raw.packageName);
      if (pkg) out.packageName = pkg;
      return out;
    }
    case 'MEDIA_SEEK_FORWARD': case 'MEDIA_SEEK_BACKWARD': {
      const secs = [10, 15, 30, 45, 60].includes(Number(raw.seconds)) ? Number(raw.seconds) : 15;
      const out = { action, seconds: secs };
      const pkg = normalizeMediaPackage(raw.packageName);
      if (pkg) out.packageName = pkg;
      return out;
    }
    default: return null;
  }
}

export function buildV1CmdFrame(cmd, numericId) {
  return { type: 'cmd', id: numericId, ...cmd };
}

export function parseV1Ack(msg = {}) {
  return { ok: Boolean(msg.ok), detail: String(msg.detail || '') };
}
