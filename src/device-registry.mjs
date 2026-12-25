/**
 * device-registry.mjs — 本地 config.devices 设备注册表（D-01：唯一持久设备权威库）
 * 只保存设备 token 的 SHA-256 哈希；id 生成防碰撞。
 */
import { sha, rand } from './config-store.mjs';

export function createDeviceRegistry({ configStore }) {
  function list() {
    const d = configStore.data.devices;
    return Array.isArray(d) ? d : [];
  }

  function addDevice({ name, model = '', platform = 'android', tokenHash }) {
    const arr = list();
    let id = 'd_' + rand(4);
    const existing = new Set(arr.map((x) => x && x.id));
    while (existing.has(id)) id = 'd_' + rand(4);

    const rec = {
      id,
      name: (String(name || '').trim() || '我的手机').slice(0, 24),
      tokenHash: String(tokenHash || ''),
      model: String(model || '').slice(0, 60),
      platform: String(platform || 'android').slice(0, 20),
      createdAt: Date.now(),
      lastSeen: 0,
    };
    arr.push(rec);
    return rec;
  }

  function findByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const h = sha(token);
    return list().find((x) => x && x.tokenHash === h) || null;
  }

  function findById(id) {
    return list().find((x) => x && x.id === id) || null;
  }

  function rename(id, name) {
    const d = findById(id);
    const clean = String(name || '').trim().slice(0, 24);
    if (!d || !clean) return false;
    d.name = clean;
    return true;
  }

  function remove(id) {
    const arr = list();
    const idx = arr.findIndex((x) => x && x.id === id);
    if (idx < 0) return null;
    return arr.splice(idx, 1)[0] || null;
  }

  function touch(id, { model, now = Date.now() } = {}) {
    const d = findById(id);
    if (!d) return;
    d.lastSeen = now;
    if (model !== undefined) d.model = String(model || '').slice(0, 60);
  }

  function toPublic(onlineIds) {
    const isOnline = (id) => onlineIds instanceof Set ? onlineIds.has(id) : Boolean(onlineIds && onlineIds.has && onlineIds.has(id));
    return list().map((d) => ({
      id: d.id,
      name: d.name,
      online: isOnline(d.id),
      model: d.model || '',
      lastSeen: d.lastSeen || 0,
    }));
  }

  return {
    list,
    addDevice,
    findByToken,
    findById,
    rename,
    remove,
    touch,
    toPublic,
  };
}
