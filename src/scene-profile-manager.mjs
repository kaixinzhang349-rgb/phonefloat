/**
 * scene-profile-manager.mjs — SceneProfileManager（Node 端场景配置权威管理）
 *
 * 存储在 configStore.data.scene（复用 config.json 唯一权威与原子写/.bak/串行队列）：
 *  - 内置预设代码常量只读，用户修改仅存 overrides[sceneId]；
 *  - 自定义场景存 customScenes 数组（单条损坏独立隔离，不清全盘）；
 *  - per-device 场景记忆存 perDevice（deviceId -> {sceneId, updatedAt}，另含 _global）；
 *  - 所有变更串行执行 + 写盘失败回滚内存；切场景绝不触碰连接管理器、设备 socket 或锁定状态。
 */
import crypto from 'node:crypto';
import { getBuiltinScenes, getBuiltinPreset, isBuiltinSceneId, BUILTIN_SCENE_IDS } from './scene-presets.mjs';
import {
  SCHEMA_VERSION,
  defaultSceneContainer,
  sanitizeSceneContainer,
  mergeBuiltinWithOverride,
  validateProfileInput,
} from './scene-schema.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));

export function createSceneProfileManager({ configStore, audit = () => {}, getActiveDeviceId = () => null } = {}) {
  if (!configStore) throw new Error('SceneProfileManager 需要 configStore');

  const initialRaw = configStore.data.scene;
  const initial = sanitizeSceneContainer(initialRaw);
  let state = initial.value;
  let lastWarnings = initial.warnings.slice();
  if (lastWarnings.length) {
    configStore.data.scene = state; // 启动首次 save 即持久化清洗结果
    for (const w of lastWarnings) audit('scene.recovered', w);
  } else {
    configStore.data.scene = state;
  }

  let mutationChain = Promise.resolve();
  function enqueue(fn) {
    const p = mutationChain.then(fn, fn);
    mutationChain = p.then(() => undefined, () => undefined);
    return p;
  }

  function listScenes() {
    const builtins = BUILTIN_SCENE_IDS.map((id) => {
      const merged = mergeBuiltinWithOverride(id, state.overrides[id], []);
      return merged || getBuiltinPreset(id);
    });
    const customs = state.customScenes.map((c) => clone(c));
    return [...builtins, ...customs];
  }

  function getSceneById(sceneId) {
    const id = String(sceneId || '');
    if (isBuiltinSceneId(id)) return mergeBuiltinWithOverride(id, state.overrides[id], []);
    const found = state.customScenes.find((s) => s.sceneId === id);
    return found ? clone(found) : null;
  }

  function validActiveSceneId() {
    if (state.activeSceneId && getSceneById(state.activeSceneId)) return state.activeSceneId;
    return null;
  }

  function getPublicState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      activeSceneId: validActiveSceneId(),
      scenes: listScenes(),
      overrides: clone(state.overrides),
      perDevice: clone(state.perDevice),
      settings: { ...state.settings, mouseScope: 'panel' },
      warnings: lastWarnings.slice(),
    };
  }

  async function persistOrRollback(beforeJson, failDetail = '配置写入磁盘失败，已回滚场景修改') {
    syncToConfig();
    const saved = await configStore.save();
    if (!saved) {
      state = JSON.parse(beforeJson);
      syncToConfig();
      return { ok: false, errorCode: 'PERSIST_FAILED', detail: failDetail };
    }
    lastWarnings = [];
    return null;
  }

  function syncToConfig() {
    configStore.data.scene = state;
  }

  async function switchScene(sceneId) {
    return enqueue(async () => {
      const id = String(sceneId || '').trim();
      if (!getSceneById(id)) {
        return { ok: false, errorCode: 'SCENE_NOT_FOUND', detail: '场景不存在：' + (id || '(空)') };
      }
      const before = JSON.stringify(state);
      const now = Date.now();
      state.activeSceneId = id;
      state.perDevice._global = { sceneId: id, updatedAt: now };
      const activeDev = getActiveDeviceId();
      if (activeDev) state.perDevice[activeDev] = { sceneId: id, updatedAt: now };

      const err = await persistOrRollback(before, '切换场景保存失败：磁盘写入失败，已保持原场景');
      if (err) return err;
      audit('scene.switch', `scene=${id} device=${activeDev || '-'}`);
      return { ok: true, sceneId: id, state: getPublicState() };
    });
  }

  async function saveProfile(input) {
    return enqueue(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, errorCode: 'INVALID_PROFILE', detail: '场景配置必须是 JSON 对象' };
      }
      const before = JSON.stringify(state);
      const draft = clone(state);
      let resolvedSceneId = '';

      if (input.sceneId && isBuiltinSceneId(input.sceneId)) {
        const v = validateProfileInput(input, { isBuiltinUpdate: true });
        if (!v.ok) return { ok: false, errorCode: v.errorCode, detail: v.detail };
        const existing = isPlainObjCopy(draft.overrides[input.sceneId]);
        for (const [k, val] of Object.entries(v.patch)) {
          if (val === null) delete existing[k];
          else existing[k] = val;
        }
        draft.overrides[input.sceneId] = existing;
        resolvedSceneId = input.sceneId;
      } else {
        const existingId = typeof input.sceneId === 'string' ? input.sceneId.trim() : '';
        const idx = existingId ? draft.customScenes.findIndex((s) => s.sceneId === existingId) : -1;
        let targetId = existingId;
        if (idx < 0 && !targetId) {
          do {
            targetId = 'custom_' + crypto.randomBytes(3).toString('hex');
          } while (getSceneById(targetId) || draft.customScenes.some((s) => s.sceneId === targetId));
        }
        const existingCustom = idx >= 0 ? draft.customScenes[idx] : null;
        const v = validateProfileInput({ ...input, sceneId: targetId }, { existingCustom });
        if (!v.ok) return { ok: false, errorCode: v.errorCode, detail: v.detail };
        if (idx >= 0) draft.customScenes[idx] = v.profile;
        else draft.customScenes.push(v.profile);
        resolvedSceneId = targetId;
      }

      // 二次确保容器内部一致（正常严格校验后 warnings 应为空）
      const recheck = sanitizeSceneContainer(draft);
      state = recheck.value;
      const err = await persistOrRollback(before, '保存场景配置失败：磁盘写入失败，已回滚');
      if (err) return err;
      audit('scene.save', `scene=${resolvedSceneId}`);
      return { ok: true, sceneId: resolvedSceneId, profile: getSceneById(resolvedSceneId), state: getPublicState() };
    });
  }

  function isPlainObjCopy(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? clone(v) : {};
  }

  async function resetBuiltin(sceneId) {
    return enqueue(async () => {
      const id = String(sceneId || '').trim();
      if (!isBuiltinSceneId(id)) return { ok: false, errorCode: 'NOT_BUILTIN', detail: '只有内置场景支持恢复默认模板' };
      const before = JSON.stringify(state);
      delete state.overrides[id];
      const err = await persistOrRollback(before, '恢复默认失败：磁盘写入失败');
      if (err) return err;
      audit('scene.reset', `scene=${id}`);
      return { ok: true, sceneId: id, profile: getSceneById(id), state: getPublicState() };
    });
  }

  async function deleteCustom(sceneId) {
    return enqueue(async () => {
      const id = String(sceneId || '').trim();
      if (isBuiltinSceneId(id)) return { ok: false, errorCode: 'SCENE_NOT_DELETABLE', detail: '内置场景不可删除，可使用「恢复默认」' };
      const idx = state.customScenes.findIndex((s) => s.sceneId === id);
      if (idx < 0) return { ok: false, errorCode: 'SCENE_NOT_FOUND', detail: '自定义场景不存在：' + id };

      const before = JSON.stringify(state);
      state.customScenes.splice(idx, 1);
      for (const k of Object.keys(state.perDevice)) {
        if (state.perDevice[k] && state.perDevice[k].sceneId === id) delete state.perDevice[k];
      }
      if (state.activeSceneId === id) state.activeSceneId = null;

      const err = await persistOrRollback(before, '删除场景保存失败：磁盘写入失败，已回滚');
      if (err) return err;
      audit('scene.delete', `scene=${id}`);
      return { ok: true, sceneId: id, state: getPublicState() };
    });
  }

  async function updateSettings(input = {}) {
    return enqueue(async () => {
      const before = JSON.stringify(state);
      if (typeof input.shortcutsEnabled === 'boolean') state.settings.shortcutsEnabled = input.shortcutsEnabled;
      if (typeof input.mouseMappingEnabled === 'boolean') state.settings.mouseMappingEnabled = input.mouseMappingEnabled;
      state.settings.mouseScope = 'panel'; // U2 强制仅面板内生效
      const err = await persistOrRollback(before, '保存场景开关失败：磁盘写入失败');
      if (err) return err;
      audit('scene.settings', `shortcuts=${state.settings.shortcutsEnabled} mouse=${state.settings.mouseMappingEnabled}`);
      return { ok: true, state: getPublicState() };
    });
  }

  /** 用户显式 selectDevice 时恢复该设备的场景记忆（不主动切设备、不碰连接） */
  function restoreForDevice(deviceId) {
    const id = String(deviceId || '');
    if (!id) return null;
    const rec = state.perDevice[id];
    if (!rec || !rec.sceneId || !getSceneById(rec.sceneId)) return null;
    if (state.activeSceneId === rec.sceneId) return rec.sceneId;
    const prev = state.activeSceneId;
    state.activeSceneId = rec.sceneId;
    syncToConfig();
    void configStore.save().then((ok) => {
      if (!ok) { state.activeSceneId = prev; syncToConfig(); }
    });
    return rec.sceneId;
  }

  return {
    listScenes,
    getSceneById,
    getPublicState,
    switchScene,
    saveProfile,
    resetBuiltin,
    deleteCustom,
    updateSettings,
    restoreForDevice,
    get warnings() { return lastWarnings.slice(); },
  };
}
