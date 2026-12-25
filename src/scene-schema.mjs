/**
 * scene-schema.mjs — Scene Profile Schema、快捷键安全校验与损坏隔离清洗（纯函数、零 IO）
 *
 * 两套入口严格分开：
 *  - validate* / normalizeShortcut：用户主动保存时的严格校验（裸键/冲突/非法字段直接拒绝，绝不覆盖旧值）；
 *  - sanitizeSceneContainer / sanitizeStoredProfile：读盘损坏时的逐字段隔离清洗（坏字段/坏条目剔除回退，好数据保留）。
 */
import { ACTION_IDS } from './action-catalog.mjs';
import { getBuiltinPreset, BUILTIN_SCENE_IDS, isBuiltinSceneId } from './scene-presets.mjs';

export const SCHEMA_VERSION = 1;
export const PROFILE_VERSION = 1;
export const REQUIRED_PROFILE_FIELDS = Object.freeze([
  'sceneId', 'sceneName', 'description', 'icon', 'availableActions', 'enabledActions',
  'defaultShortcuts', 'mouseMappings', 'requiredCapabilities', 'version', 'custom',
]);

const clone = (v) => JSON.parse(JSON.stringify(v));
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const cleanText = (v, maxLen) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);

const MOD_MAP = {
  ctrl: 'Ctrl', control: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  meta: 'Meta', cmd: 'Meta', command: 'Meta',
};
const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const NAMED_KEYS = {
  space: 'Space', spacebar: 'Space',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  enter: 'Enter', backspace: 'Backspace', escape: 'Escape', esc: 'Escape', tab: 'Tab', delete: 'Delete', del: 'Delete',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert',
  plus: 'Plus',
};

export function canonicalMainKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (NAMED_KEYS[lower]) return NAMED_KEYS[lower];
  if (/^f([1-9]|1[0-2])$/i.test(s)) return s.toUpperCase();
  if (s.length === 1) {
    if (MOD_MAP[lower]) return ''; // 纯修饰键不能作为主键
    return /[a-z]/i.test(s) ? s.toUpperCase() : s;
  }
  return '';
}

/**
 * 规范化并校验单个组合快捷键：
 *  - 必须含 Ctrl / Alt / Meta 至少一个（严禁裸 Space / 方向键 / Backspace / 单字母 / Shift-only）；
 *  - 拒绝系统保留 Ctrl+Alt+Delete；返回规范顺序 Ctrl+Alt+Shift+Meta+Key。
 */
export function normalizeShortcut(raw) {
  if (typeof raw !== 'string') return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: '快捷键必须是字符串' };
  const text = raw.trim();
  if (!text || text.length > 64) return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: '快捷键为空或过长' };

  const parts = text.split('+').map((p) => p.trim());
  if (parts.some((p) => !p)) return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: `快捷键格式不正确：${text}` };

  const mods = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = MOD_MAP[parts[i].toLowerCase()];
    if (!m) return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: `无法识别的修饰键：${parts[i]}` };
    if (mods.includes(m)) return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: `重复修饰键：${m}` };
    mods.push(m);
  }

  const mainKey = canonicalMainKey(parts[parts.length - 1]);
  if (!mainKey) return { ok: false, errorCode: 'INVALID_SHORTCUT', detail: `无效的主按键：${parts[parts.length - 1]}` };

  if (!mods.some((m) => m === 'Ctrl' || m === 'Alt' || m === 'Meta')) {
    return { ok: false, errorCode: 'NAKED_SHORTCUT', detail: `禁止裸键或仅 Shift 快捷键「${text}」，必须包含 Ctrl、Alt 或 Meta（如 Ctrl+Alt+P）` };
  }

  const ordered = MOD_ORDER.filter((m) => mods.includes(m));
  const combo = ordered.concat(mainKey).join('+');
  if (combo === 'Ctrl+Alt+Delete') {
    return { ok: false, errorCode: 'RESERVED_SHORTCUT', detail: '禁止使用系统保留组合 Ctrl+Alt+Delete' };
  }
  return { ok: true, value: combo };
}

/** 支持输入别名 shortcuts（对象或 [{action, shortcut}] 数组）归一到 defaultShortcuts 原始映射 */
export function extractShortcutInput(input) {
  if (!isPlainObj(input)) return undefined;
  if (input.defaultShortcuts !== undefined) return input.defaultShortcuts;
  if (input.shortcuts !== undefined) {
    if (Array.isArray(input.shortcuts)) {
      const out = {};
      for (const item of input.shortcuts) {
        if (isPlainObj(item) && typeof item.action === 'string') {
          out[item.action] = item.shortcut !== undefined ? item.shortcut : item.key;
        }
      }
      return out;
    }
    return input.shortcuts;
  }
  return undefined;
}

export function validateShortcutMap(rawMap, { allowedActions = null } = {}) {
  if (rawMap === undefined || rawMap === null) return { ok: true, value: {} };
  if (!isPlainObj(rawMap)) return { ok: false, errorCode: 'INVALID_SHORTCUTS', detail: 'defaultShortcuts 必须是对象' };

  const normalized = {};
  const usedBy = new Map();
  for (const [rawAction, rawCombo] of Object.entries(rawMap)) {
    const actionId = String(rawAction || '').trim();
    if (!ACTION_IDS.includes(actionId)) {
      return { ok: false, errorCode: 'INVALID_SHORTCUT_ACTION', detail: `快捷键绑定了未注册动作：${actionId || '(空)'}` };
    }
    if (allowedActions && !allowedActions.includes(actionId)) {
      return { ok: false, errorCode: 'SHORTCUT_ACTION_DISABLED', detail: `动作 ${actionId} 不在当前场景可用动作列表中，不能绑定快捷键` };
    }
    if (rawCombo === '' || rawCombo === null || rawCombo === undefined) continue; // 允许显式清空某个动作的快捷键
    const n = normalizeShortcut(rawCombo);
    if (!n.ok) return { ok: false, errorCode: n.errorCode, detail: `${actionId}：${n.detail}` };
    if (usedBy.has(n.value)) {
      return {
        ok: false,
        errorCode: 'HOTKEY_CONFLICT',
        detail: `快捷键冲突：${n.value} 已分配给 ${usedBy.get(n.value)}，不能同时分配给 ${actionId}（未覆盖原配置）`,
        conflictWith: usedBy.get(n.value),
      };
    }
    usedBy.set(n.value, actionId);
    normalized[actionId] = n.value;
  }
  return { ok: true, value: normalized };
}

function lenientShortcutMap(rawMap, allowedActions, warnings, label) {
  if (rawMap === undefined) return undefined;
  if (!isPlainObj(rawMap)) {
    warnings.push(`${label}.defaultShortcuts 不是对象，已回退默认快捷键`);
    return undefined;
  }
  const out = {};
  for (const [actionId, combo] of Object.entries(rawMap)) {
    if (combo === '') continue; // 持久化里允许用户清空过的项，加载时忽略即可（回退基础默认由合并语义决定）
    if (!ACTION_IDS.includes(actionId) || (allowedActions && !allowedActions.includes(actionId))) {
      warnings.push(`${label}.defaultShortcuts 剔除了非法或不在场景内的动作快捷键 ${actionId}`);
      continue;
    }
    const n = normalizeShortcut(combo);
    if (!n.ok) {
      warnings.push(`${label}.defaultShortcuts 剔除了不安全快捷键（${actionId}：${n.errorCode}）`);
      continue;
    }
    out[actionId] = n.value;
  }
  // 冲突兜底：只保留先出现的，后冲突的剔除
  const seen = new Map();
  for (const k of Object.keys(out)) {
    if (seen.has(out[k])) {
      warnings.push(`${label}.defaultShortcuts 剔除了冲突快捷键 ${k}（与 ${seen.get(out[k])} 同为 ${out[k]}）`);
      delete out[k];
    } else {
      seen.set(out[k], k);
    }
  }
  return out;
}

export function sanitizeActionSettings(raw) {
  const out = {};
  if (!isPlainObj(raw)) return out;
  const SECONDS_OK = [10, 15, 30, 45, 60];
  for (const k of ['MEDIA_SEEK_BACKWARD', 'MEDIA_SEEK_FORWARD']) {
    const sec = Number(raw[k] && raw[k].seconds);
    if (SECONDS_OK.includes(sec)) out[k] = { seconds: sec };
  }
  const macroId = raw.EXECUTE_SHORTCUT && raw.EXECUTE_SHORTCUT.macroId;
  if (typeof macroId === 'string' && macroId.trim()) {
    out.EXECUTE_SHORTCUT = { macroId: macroId.trim().slice(0, 64) };
  }
  return out;
}

function computeRequiredCapabilities(availableActions, fallback = []) {
  const set = new Set(Array.isArray(fallback) ? fallback.filter((x) => typeof x === 'string') : []);
  if (availableActions.some((a) => a.startsWith('MEDIA_'))) set.add('mediaSession');
  if (availableActions.some((a) => !a.startsWith('MEDIA_') && a !== 'EXECUTE_SHORTCUT')) set.add('accessibilityGestures');
  return Array.from(set);
}

function sanitizeAvailableActions(raw, fallback = null) {
  if (!Array.isArray(raw)) return fallback ? fallback.slice() : null;
  const seen = new Set();
  const out = [];
  for (const a of raw) {
    if (typeof a === 'string' && ACTION_IDS.includes(a) && !seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  }
  return out.length ? out : null;
}

function sanitizeEnabledActions(raw, availableActions, fallback) {
  if (!Array.isArray(raw)) return fallback.slice();
  const out = [];
  for (const a of raw) {
    if (typeof a === 'string' && availableActions.includes(a) && !out.includes(a)) out.push(a);
  }
  return out.length ? out : fallback.slice();
}

function sanitizeMouseMappingsInput(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isPlainObj(raw)) return { ok: false, errorCode: 'INVALID_MOUSE_MAPPING', detail: 'mouseMappings 必须是对象' };
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k !== 'wheelDown' && k !== 'wheelUp') {
      return { ok: false, errorCode: 'INVALID_MOUSE_MAPPING', detail: `不支持的滚轮映射键：${k}（仅支持 wheelDown / wheelUp）` };
    }
    if (typeof v !== 'string' || !ACTION_IDS.includes(v)) {
      return { ok: false, errorCode: 'INVALID_MOUSE_MAPPING', detail: `${k} 映射了未注册动作：${String(v)}` };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

function lenientMouseMappings(raw, availableActions, warnings, label) {
  if (raw === undefined) return undefined;
  if (!isPlainObj(raw)) {
    warnings.push(`${label}.mouseMappings 不是对象，已回退默认`);
    return undefined;
  }
  const out = {};
  for (const k of ['wheelDown', 'wheelUp']) {
    if (raw[k] === undefined || raw[k] === '') continue;
    if (typeof raw[k] === 'string' && availableActions.includes(raw[k])) out[k] = raw[k];
    else warnings.push(`${label}.mouseMappings.${k} 指向不可用动作，已剔除`);
  }
  return out;
}

/**
 * 用户主动保存 Profile 时的严格校验。
 * isBuiltinUpdate=true 时返回可存入 overrides 的 patch（只能改白名单字段）；
 * 否则返回完整自定义场景对象（custom:true, builtin:false）。
 */
export function validateProfileInput(input, { isBuiltinUpdate = false, existingCustom = null } = {}) {
  if (!isPlainObj(input)) return { ok: false, errorCode: 'INVALID_PROFILE', detail: '场景配置必须是 JSON 对象' };

  const sceneId = String(input.sceneId || '').trim();
  if (!sceneId) return { ok: false, errorCode: 'INVALID_SCENE_ID', detail: '缺少 sceneId' };

  if (isBuiltinUpdate) {
    const base = getBuiltinPreset(sceneId);
    if (!base) return { ok: false, errorCode: 'SCENE_NOT_FOUND', detail: '内置场景不存在：' + sceneId };
    const patch = {};
    if (input.sceneName !== undefined) {
      const name = cleanText(input.sceneName, 24);
      if (!name) return { ok: false, errorCode: 'INVALID_SCENE_NAME', detail: '场景名称不能为空' };
      patch.sceneName = name;
    }
    if (input.description !== undefined) patch.description = cleanText(input.description, 120);

    if (input.enabledActions !== undefined) {
      if (!Array.isArray(input.enabledActions) || !input.enabledActions.length) {
        return { ok: false, errorCode: 'INVALID_ENABLED_ACTIONS', detail: '至少启用一个动作（enabledActions 不能为空）' };
      }
      const bad = input.enabledActions.find((a) => !base.availableActions.includes(a));
      if (bad) return { ok: false, errorCode: 'INVALID_ENABLED_ACTIONS', detail: `动作 ${bad} 不在场景可用动作列表中` };
      patch.enabledActions = Array.from(new Set(input.enabledActions));
    }

    const scIn = extractShortcutInput(input);
    if (scIn !== undefined) {
      const sv = validateShortcutMap(scIn, { allowedActions: base.availableActions });
      if (!sv.ok) return { ok: false, errorCode: sv.errorCode, detail: sv.detail };
      patch.defaultShortcuts = sv.value;
    }

    const mv = sanitizeMouseMappingsInput(input.mouseMappings);
    if (!mv.ok) return { ok: false, errorCode: mv.errorCode, detail: mv.detail };
    if (mv.value !== undefined) {
      for (const v of Object.values(mv.value)) {
        if (!base.availableActions.includes(v)) {
          return { ok: false, errorCode: 'INVALID_MOUSE_MAPPING', detail: `滚轮映射动作 ${v} 不在当前场景可用动作中` };
        }
      }
      patch.mouseMappings = mv.value;
    }

    if (input.actionSettings !== undefined) patch.actionSettings = sanitizeActionSettings(input.actionSettings);
    return { ok: true, patch };
  }

  // 自定义场景（新建或编辑已有自定义）
  if (isBuiltinSceneId(sceneId)) {
    return { ok: false, errorCode: 'RESERVED_SCENE_ID', detail: `sceneId ${sceneId} 为内置场景保留 ID，自定义场景请使用 custom_xxx` };
  }
  if (!/^custom_[a-z0-9]{2,16}$/.test(sceneId)) {
    return { ok: false, errorCode: 'INVALID_SCENE_ID', detail: '自定义场景 ID 格式须为 custom_xxx（小写字母或数字）' };
  }

  const src = existingCustom ? { ...existingCustom, ...input, sceneId } : input;
  const templateBase = getBuiltinPreset('custom');
  const name = cleanText(src.sceneName !== undefined ? src.sceneName : '自定义场景', 24);
  if (!name) return { ok: false, errorCode: 'INVALID_SCENE_NAME', detail: '场景名称不能为空' };

  const availableActions = sanitizeAvailableActions(src.availableActions, templateBase.availableActions);
  if (!availableActions) return { ok: false, errorCode: 'INVALID_AVAILABLE_ACTIONS', detail: 'availableActions 必须包含至少一个已注册动作' };

  if (src.enabledActions !== undefined && (!Array.isArray(src.enabledActions) || !src.enabledActions.length)) {
    return { ok: false, errorCode: 'INVALID_ENABLED_ACTIONS', detail: 'enabledActions 至少保留一个动作' };
  }
  const enabledActions = sanitizeEnabledActions(src.enabledActions, availableActions, availableActions.slice(0, 1));
  // 严格模式下，显式提交的 enabledActions 若含 availableActions 之外的动作则报错
  if (Array.isArray(src.enabledActions)) {
    const bad = src.enabledActions.find((a) => !availableActions.includes(a));
    if (bad) return { ok: false, errorCode: 'INVALID_ENABLED_ACTIONS', detail: `动作 ${bad} 不在 availableActions 中` };
  }

  const explicitSc = extractShortcutInput(input);
  const scIn = explicitSc !== undefined ? explicitSc : src.defaultShortcuts;
  const sv = validateShortcutMap(scIn === undefined ? {} : scIn, { allowedActions: availableActions });
  if (!sv.ok) return { ok: false, errorCode: sv.errorCode, detail: sv.detail };

  const mv = sanitizeMouseMappingsInput(src.mouseMappings);
  if (!mv.ok) return { ok: false, errorCode: mv.errorCode, detail: mv.detail };
  const mouseMappings = mv.value === undefined
    ? { wheelDown: availableActions.includes('SWIPE_UP') ? 'SWIPE_UP' : availableActions[0], wheelUp: availableActions.includes('SWIPE_DOWN') ? 'SWIPE_DOWN' : availableActions[0] }
    : mv.value;
  for (const v of Object.values(mouseMappings)) {
    if (!availableActions.includes(v)) {
      return { ok: false, errorCode: 'INVALID_MOUSE_MAPPING', detail: `滚轮映射动作 ${v} 不在 availableActions 中` };
    }
  }

  const icon = cleanText(src.icon || 'custom', 24).replace(/[^a-zA-Z0-9_-]/g, '') || 'custom';
  return {
    ok: true,
    profile: {
      schemaVersion: SCHEMA_VERSION,
      sceneId,
      sceneName: name,
      description: cleanText(src.description !== undefined ? src.description : '自定义场景', 120),
      icon,
      availableActions,
      enabledActions,
      defaultShortcuts: sv.value,
      mouseMappings,
      requiredCapabilities: computeRequiredCapabilities(availableActions, []),
      version: PROFILE_VERSION,
      custom: true,
      builtin: false,
      actionSettings: sanitizeActionSettings(src.actionSettings),
    },
  };
}

/**
 * 读盘单个自定义场景清洗：支持版本迁移（version 缺失/0 + shortcuts 别名 → v1），拒绝未来未知高版本。
 * 返回 { ok, profile?, reason? }；由调用方决定是否跳过该条目。
 */
export function sanitizeStoredCustomProfile(raw, warnings, label = 'customScenes') {
  if (!isPlainObj(raw)) return { ok: false, reason: `${label} 含非对象条目，已隔离跳过` };
  const verRaw = raw.version;
  const ver = Number(verRaw === undefined || verRaw === null || verRaw === '' ? 1 : verRaw);
  if (Number.isFinite(ver) && ver > PROFILE_VERSION) {
    return { ok: false, reason: `${label}.${raw.sceneId || '?'} 版本 ${ver} 高于当前支持版本 ${PROFILE_VERSION}，已安全跳过（不覆盖原文件）` };
  }
  const sceneId = typeof raw.sceneId === 'string' ? raw.sceneId.trim() : '';
  if (!sceneId || isBuiltinSceneId(sceneId) || !/^custom_[a-z0-9]{2,16}$/.test(sceneId)) {
    return { ok: false, reason: `${label} 含非法或保留 sceneId（${sceneId || '空'}），已隔离跳过` };
  }

  const templateBase = getBuiltinPreset('custom');
  const availableActions = sanitizeAvailableActions(raw.availableActions, templateBase.availableActions);
  if (!availableActions) return { ok: false, reason: `${label}.${sceneId} 无有效动作，已跳过` };

  const scIn = extractShortcutInput(raw); // 兼容 shortcuts 别名迁移
  const shortcuts = lenientShortcutMap(scIn, availableActions, warnings, `${label}.${sceneId}`) || {};
  // 若 lenient 发现全无效（非 undefined 传入结果为空且有新警告），不整场景丢弃，仅快捷键回空
  const mm = lenientMouseMappings(raw.mouseMappings, availableActions, warnings, `${label}.${sceneId}`);
  const name = cleanText(raw.sceneName, 24) || '自定义场景';

  return {
    ok: true,
    profile: {
      schemaVersion: SCHEMA_VERSION,
      sceneId,
      sceneName: name,
      description: cleanText(raw.description, 120),
      icon: cleanText(raw.icon || 'custom', 24).replace(/[^a-zA-Z0-9_-]/g, '') || 'custom',
      availableActions,
      enabledActions: sanitizeEnabledActions(raw.enabledActions, availableActions, availableActions.slice()),
      defaultShortcuts: shortcuts,
      mouseMappings: mm === undefined
        ? { wheelDown: availableActions.includes('SWIPE_UP') ? 'SWIPE_UP' : availableActions[0], wheelUp: availableActions.includes('SWIPE_DOWN') ? 'SWIPE_DOWN' : availableActions[0] }
        : mm,
      requiredCapabilities: computeRequiredCapabilities(availableActions, []),
      version: PROFILE_VERSION,
      custom: true,
      builtin: false,
      actionSettings: sanitizeActionSettings(raw.actionSettings),
    },
  };
}

/** 合并内置预设 + 清洗后的用户 override（返回完整 11 字段 + 扩展字段 Profile） */
export function mergeBuiltinWithOverride(sceneId, override, warnings = []) {
  const base = getBuiltinPreset(sceneId);
  if (!base) return null;
  const ov = isPlainObj(override) ? override : {};

  const out = { ...base };
  if (ov.sceneName !== undefined) {
    const n = cleanText(ov.sceneName, 24);
    if (n) out.sceneName = n;
    else warnings.push(`overrides.${sceneId}.sceneName 为空，已保留默认名称`);
  }
  if (ov.description !== undefined) out.description = cleanText(ov.description, 120);
  out.enabledActions = sanitizeEnabledActions(ov.enabledActions, base.availableActions, base.enabledActions);
  const sc = lenientShortcutMap(ov.defaultShortcuts, base.availableActions, warnings, `overrides.${sceneId}`);
  out.defaultShortcuts = sc === undefined ? base.defaultShortcuts : sc;
  const mm = lenientMouseMappings(ov.mouseMappings, base.availableActions, warnings, `overrides.${sceneId}`);
  out.mouseMappings = mm === undefined ? base.mouseMappings : mm;
  out.actionSettings = { ...base.actionSettings, ...sanitizeActionSettings(ov.actionSettings) };
  out.version = PROFILE_VERSION;
  out.custom = base.custom;
  out.builtin = true;
  return out;
}

export function defaultSceneContainer() {
  return {
    schemaVersion: SCHEMA_VERSION,
    activeSceneId: null,
    overrides: {},
    customScenes: [],
    perDevice: {},
    settings: {
      shortcutsEnabled: false,
      mouseMappingEnabled: false,
      mouseScope: 'panel',
    },
  };
}

/**
 * 读盘 scene 命名空间损坏隔离清洗（undefined 视为正常旧版升级，不产生告警；非对象非 undefined 视为损坏并告警）。
 * 只清洗 scene，绝不修改 config 的其它字段（devices/apiToken/macros/settings）。
 */
export function sanitizeSceneContainer(raw) {
  const warnings = [];
  if (raw === undefined || raw === null) return { value: defaultSceneContainer(), warnings };

  if (!isPlainObj(raw)) {
    warnings.push('scene 配置容器不是对象，已重置场景配置（设备、Token、宏与公网地址均未受影响）');
    return { value: defaultSceneContainer(), warnings };
  }

  const value = defaultSceneContainer();

  // overrides：只处理内置键，非对象条目丢弃
  if (raw.overrides !== undefined) {
    if (isPlainObj(raw.overrides)) {
      for (const id of BUILTIN_SCENE_IDS) {
        if (raw.overrides[id] === undefined) continue;
        if (!isPlainObj(raw.overrides[id])) {
          warnings.push(`overrides.${id} 不是对象，已回退该场景默认配置`);
          continue;
        }
        // 先归一化 possible shortcuts 别名
        const entry = { ...raw.overrides[id] };
        const scIn = extractShortcutInput(entry);
        if (scIn !== undefined) entry.defaultShortcuts = scIn;
        // 清洗出合法 patch 字段（lenient）
        const merged = mergeBuiltinWithOverride(id, entry, warnings);
        const patch = {};
        if (entry.sceneName !== undefined) patch.sceneName = merged.sceneName;
        if (entry.description !== undefined) patch.description = merged.description;
        if (entry.enabledActions !== undefined) patch.enabledActions = merged.enabledActions;
        if (entry.defaultShortcuts !== undefined) patch.defaultShortcuts = merged.defaultShortcuts;
        if (entry.mouseMappings !== undefined) patch.mouseMappings = merged.mouseMappings;
        if (entry.actionSettings !== undefined) patch.actionSettings = merged.actionSettings;
        value.overrides[id] = patch;
      }
    } else {
      warnings.push('scene.overrides 不是对象，已重置 overrides');
    }
  }

  // customScenes：逐条隔离，单条坏不影响其它条
  if (raw.customScenes !== undefined) {
    if (Array.isArray(raw.customScenes)) {
      const seenIds = new Set();
      for (const item of raw.customScenes) {
        const r = sanitizeStoredCustomProfile(item, warnings, 'customScenes');
        if (!r.ok) { warnings.push(r.reason); continue; }
        if (seenIds.has(r.profile.sceneId)) {
          warnings.push(`customScenes 存在重复 sceneId（${r.profile.sceneId}），已跳过后续重复项`);
          continue;
        }
        seenIds.add(r.profile.sceneId);
        value.customScenes.push(r.profile);
      }
    } else {
      warnings.push('scene.customScenes 不是数组，已重置自定义场景列表');
    }
  }

  const allValidIds = new Set([
    ...BUILTIN_SCENE_IDS,
    ...value.customScenes.map((s) => s.sceneId),
  ]);

  // perDevice
  if (raw.perDevice !== undefined) {
    if (isPlainObj(raw.perDevice)) {
      for (const [devKey, rec] of Object.entries(raw.perDevice)) {
        if (!devKey || devKey.length > 64 || !isPlainObj(rec)) continue;
        const sid = typeof rec.sceneId === 'string' ? rec.sceneId : '';
        if (!allValidIds.has(sid)) continue;
        const ts = Number(rec.updatedAt);
        value.perDevice[devKey] = { sceneId: sid, updatedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
      }
    } else {
      warnings.push('scene.perDevice 不是对象，已重置 per-device 记忆');
    }
  }

  // settings（快捷键与滚轮默认关闭；mouseScope 强制 panel）
  if (raw.settings !== undefined && !isPlainObj(raw.settings)) {
    warnings.push('scene.settings 不是对象，快捷键与滚轮映射已恢复默认关闭');
  } else if (isPlainObj(raw.settings)) {
    value.settings.shortcutsEnabled = raw.settings.shortcutsEnabled === true;
    value.settings.mouseMappingEnabled = raw.settings.mouseMappingEnabled === true;
  }
  value.settings.mouseScope = 'panel';

  // activeSceneId（损坏/指向已删除场景时回退 null）
  if (raw.activeSceneId !== undefined && raw.activeSceneId !== null) {
    if (typeof raw.activeSceneId === 'string' && allValidIds.has(raw.activeSceneId)) {
      value.activeSceneId = raw.activeSceneId;
    } else {
      warnings.push(`activeSceneId（${String(raw.activeSceneId).slice(0, 30)}）不存在，已回退为未选择场景`);
    }
  }

  return { value, warnings };
}
