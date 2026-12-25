/**
 * config-store.mjs — config.json 唯一持久化读写（串行原子写 + .bak 备份 + 损坏恢复）
 * 保持旧版 config 结构与默认宏完全兼容；save() 明确返回 Promise<boolean>，不静默吞错。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const rand = (n) => crypto.randomBytes(n).toString('hex');
export const genCode = () => String(crypto.randomInt(100000, 1000000));

export function defaultMacros() {
  return [
    { id: 'preset-meeting', name: '会议模式（静音+暂停）', builtin: true, steps: [{ action: 'setVolume', value: 0, waitMs: 150 }, { action: 'tap', x: 0.5, y: 0.45, waitMs: 0 }] },
    { id: 'preset-mute', name: '一键静音', builtin: true, steps: [{ action: 'setVolume', value: 0, waitMs: 0 }] },
    { id: 'preset-back-home', name: '返回桌面', builtin: true, steps: [{ action: 'back', waitMs: 120 }, { action: 'back', waitMs: 120 }, { action: 'home', waitMs: 0 }] },
    { id: 'preset-watch-two', name: '刷两条 + 暂停', builtin: true, steps: [{ action: 'swipe', dir: 'up', waitMs: 1200 }, { action: 'swipe', dir: 'up', waitMs: 1500 }, { action: 'tap', x: 0.5, y: 0.45, waitMs: 0 }] },
  ];
}

export function createConfigStore({ dataDir }) {
  if (!dataDir) throw new Error('config-store 需要 dataDir');
  const configFile = path.join(dataDir, 'config.json');
  const backupFile = configFile + '.bak';
  let tmpSeq = 0;
  let queue = Promise.resolve();

  let config = {
    version: 2,
    devices: [],
    macros: [],
    settings: { publicUrl: '' },
    apiToken: '',
  };

  function load() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch {
      try {
        raw = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      } catch {
        raw = null;
      }
    }
    const base = { version: 2, devices: [], macros: [], settings: { publicUrl: '' }, apiToken: '' };
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) config = { ...base, ...raw };
    else config = { ...base };

    if (!config.apiToken || typeof config.apiToken !== 'string') config.apiToken = 'pf_' + rand(24);
    if (!Array.isArray(config.devices)) config.devices = [];
    if (!Array.isArray(config.macros) || config.macros.length === 0) config.macros = defaultMacros();
    if (!config.settings || typeof config.settings !== 'object' || Array.isArray(config.settings)) {
      config.settings = { publicUrl: '' };
    }
    return config;
  }

  function save() {
    // 调用时立即序列化快照，避免后续并发修改污染本次写入内容
    const snapshot = JSON.stringify(config, null, 2);
    const seq = ++tmpSeq;
    const tmp = `${configFile}.${process.pid}.${seq}.tmp`;

    const task = queue.then(async () => {
      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        // 若已有主文件，写前保留上次完好副本到 .bak（尽力而为，不影响本次写入）
        try {
          await fs.promises.access(configFile);
          await fs.promises.copyFile(configFile, backupFile);
        } catch { /* 首次写入时无 .bak 属正常 */ }

        await fs.promises.writeFile(tmp, snapshot, 'utf8');
        await fs.promises.rename(tmp, configFile);
        return true;
      } catch (e) {
        try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
        console.warn('[config] 保存失败：' + (e && e.message ? e.message : e));
        return false;
      }
    });

    queue = task.then(() => undefined, () => undefined);
    return task;
  }

  return {
    load,
    save,
    flush: () => queue,
    defaultMacros,
    get data() { return config; },
    get configFile() { return configFile; },
    get dataDir() { return dataDir; },
  };
}
