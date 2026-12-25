#!/usr/bin/env node
/**
 * scene-unit-test.mjs — U2 Scene Profile & Action Engine 纯模块单元测试（零端口、临时目录）
 * 验证：11 必备字段、别名归一、快捷键禁裸键与冲突不覆盖、CRUD、per-device 记忆、
 *       多类 config.scene 损坏隔离恢复、.bak 恢复、写盘失败回滚、未实现媒体动作零下发。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createConfigStore } from '../src/config-store.mjs';
import { createSceneProfileManager } from '../src/scene-profile-manager.mjs';
import { createActionEngine } from '../src/action-engine.mjs';
import { ACTION_IDS } from '../src/action-catalog.mjs';
import {
  REQUIRED_PROFILE_FIELDS,
  normalizeShortcut,
  validateShortcutMap,
  validateProfileInput,
} from '../src/scene-schema.mjs';
import { getBuiltinScenes } from '../src/scene-presets.mjs';
import { execFileSync } from 'node:child_process';

function execFileSyncGitShow(spec) {
  return execFileSync('git', ['show', spec], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).replace(/\r\n/g, '\n');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const tmpDirs = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scene-unit-'));
  tmpDirs.push(d);
  return d;
}

function cleanup() {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
  }
}

async function run() {
  /* ---------- 1. 预设与 11 必备字段 ---------- */
  const presets = getBuiltinScenes();
  check('内置场景恰为 4 个（music / short-video / podcast / custom）',
    presets.length === 4 && presets.map((p) => p.sceneId).join(',') === 'music,short-video,podcast,custom');
  for (const p of presets) {
    const missing = REQUIRED_PROFILE_FIELDS.filter((k) => !(k in p));
    const typesOk = typeof p.sceneId === 'string' && typeof p.sceneName === 'string'
      && Array.isArray(p.availableActions) && Array.isArray(p.enabledActions)
      && p.defaultShortcuts && typeof p.defaultShortcuts === 'object' && !Array.isArray(p.defaultShortcuts)
      && p.mouseMappings && typeof p.mouseMappings === 'object'
      && Array.isArray(p.requiredCapabilities) && typeof p.version === 'number' && typeof p.custom === 'boolean';
    check(`预设 ${p.sceneId} 具备 11 必备字段且类型正确`, missing.length === 0 && typesOk, missing.join(','));
    const subOk = p.enabledActions.every((a) => p.availableActions.includes(a)) && p.availableActions.every((a) => ACTION_IDS.includes(a));
    const sv = validateShortcutMap(p.defaultShortcuts, { allowedActions: p.availableActions });
    check(`预设 ${p.sceneId} 动作子集合法且快捷键模板无裸键/冲突`, subOk && sv.ok, sv.detail || '');
  }

  /* ---------- 2. 快捷键规则与别名 ---------- */
  const aliasObj = validateProfileInput({ sceneId: 'short-video', shortcuts: { SWIPE_UP: 'ctrl+alt+n' } }, { isBuiltinUpdate: true });
  check('输入别名 shortcuts 归一为 defaultShortcuts 且不持久化别名',
    aliasObj.ok && aliasObj.patch.defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+N' && !('shortcuts' in aliasObj.patch));

  const aliasArr = validateProfileInput({ sceneId: 'short-video', shortcuts: [{ action: 'NAV_BACK', shortcut: 'Ctrl+Alt+B' }] }, { isBuiltinUpdate: true });
  check('shortcuts 数组别名 [{action,shortcut}] 也归一为对象 defaultShortcuts',
    aliasArr.ok && aliasArr.patch.defaultShortcuts.NAV_BACK === 'Ctrl+Alt+B');

  for (const naked of ['Space', 'ArrowDown', 'ArrowUp', 'Backspace', '`', 'P']) {
    const r = normalizeShortcut(naked);
    check(`裸键被拒绝：${naked}`, !r.ok && r.errorCode === 'NAKED_SHORTCUT', r.errorCode);
  }
  check('仅 Shift 的 Shift+P 也被拒绝（必须含 Ctrl/Alt/Meta）', normalizeShortcut('Shift+P').errorCode === 'NAKED_SHORTCUT');
  check('组合规范化顺序与大小写（Alt+Ctrl+p → Ctrl+Alt+P）', normalizeShortcut('Alt+Ctrl+p').value === 'Ctrl+Alt+P');
  check('拒绝系统保留组合 Ctrl+Alt+Delete', normalizeShortcut('Ctrl+Alt+Delete').errorCode === 'RESERVED_SHORTCUT');

  const conflict = validateShortcutMap({ SWIPE_UP: 'Ctrl+Alt+P', NAV_BACK: 'control+alt+p' });
  check('同场景快捷键冲突返回 HOTKEY_CONFLICT 并指出占用方', !conflict.ok && conflict.errorCode === 'HOTKEY_CONFLICT' && conflict.conflictWith === 'SWIPE_UP');

  /* ---------- 3. SceneProfileManager 基础 CRUD / 持久化 / 设备记忆 ---------- */
  const dir1 = makeTmpDir();
  const cs1 = createConfigStore({ dataDir: dir1 });
  cs1.load();
  const origToken = cs1.data.apiToken;
  let mockActiveDevice = null;
  let mgr = createSceneProfileManager({ configStore: cs1, getActiveDeviceId: () => mockActiveDevice });
  check('初始 activeSceneId=null（首次让用户选场景），默认开关全关且无损坏告警',
    mgr.getPublicState().activeSceneId === null && mgr.getPublicState().warnings.length === 0
    && mgr.getPublicState().settings.shortcutsEnabled === false && mgr.getPublicState().settings.mouseMappingEnabled === false);

  const sw1 = await mgr.switchScene('short-video');
  check('切换场景到短视频成功并落盘 config.json',
    sw1.ok && mgr.getPublicState().activeSceneId === 'short-video'
    && JSON.parse(fs.readFileSync(cs1.configFile, 'utf8')).scene.activeSceneId === 'short-video');

  const badSw = await mgr.switchScene('does-not-exist');
  check('切换到不存在场景返回 SCENE_NOT_FOUND 且不改变当前场景',
    !badSw.ok && badSw.errorCode === 'SCENE_NOT_FOUND' && mgr.getPublicState().activeSceneId === 'short-video');

  mockActiveDevice = 'devA';
  await mgr.switchScene('podcast');
  mockActiveDevice = 'devB';
  await mgr.switchScene('music');
  const restA = mgr.restoreForDevice('devA');
  const restB = mgr.restoreForDevice('devB');
  const restUnknown = mgr.restoreForDevice('never-seen');
  check('per-device 场景记忆：切回设备 A/B 恢复各自场景，未知设备不擅改当前场景',
    restA === 'podcast' && restB === 'music' && restUnknown === null && mgr.getPublicState().activeSceneId === 'music');

  mockActiveDevice = null;
  const ov = await mgr.saveProfile({ sceneId: 'music', sceneName: '我的听歌', enabledActions: ['VOLUME_UP', 'VOLUME_DOWN'], availableActions: ['SWIPE_UP'] });
  const musicMerged = mgr.getSceneById('music');
  check('内置场景 override 生效且不可篡改 availableActions / builtin 标志',
    ov.ok && musicMerged.sceneName === '我的听歌' && musicMerged.enabledActions.length === 2
    && musicMerged.availableActions.length === 6 && musicMerged.builtin === true && musicMerged.custom === false);

  const delBuiltin = await mgr.deleteCustom('music');
  check('内置场景不可删除', !delBuiltin.ok && delBuiltin.errorCode === 'SCENE_NOT_DELETABLE');

  await mgr.resetBuiltin('music');
  check('恢复内置默认只清对应 override 回到预设', mgr.getSceneById('music').sceneName === '听歌' && mgr.getSceneById('music').enabledActions.length === 6);

  const c1 = await mgr.saveProfile({
    sceneName: '夜间阅读',
    availableActions: ['SWIPE_UP', 'SWIPE_DOWN', 'EXECUTE_SHORTCUT', 'MEDIA_PLAY_PAUSE'],
    enabledActions: ['SWIPE_UP', 'MEDIA_PLAY_PAUSE'],
    defaultShortcuts: { SWIPE_UP: 'Ctrl+Alt+U' },
    actionSettings: { EXECUTE_SHORTCUT: { macroId: 'preset-mute' } },
  });
  check('新建自定义场景自动生成 custom_xxx ID 并保留 custom/builtin 正确标志',
    c1.ok && /^custom_[a-z0-9]+$/.test(c1.sceneId) && c1.profile.custom === true && c1.profile.builtin === false && c1.profile.version === 1);

  await mgr.saveProfile({ sceneId: c1.sceneId, sceneName: '深夜模式' });
  const afterPartial = mgr.getSceneById(c1.sceneId);
  check('自定义场景部分更新名称时保留原 enabledActions / shortcuts / actionSettings',
    afterPartial.sceneName === '深夜模式' && afterPartial.defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+U' && afterPartial.actionSettings.EXECUTE_SHORTCUT.macroId === 'preset-mute');

  await mgr.saveProfile({ sceneId: c1.sceneId, shortcuts: { SWIPE_UP: 'Ctrl+Alt+K' } });
  check('自定义场景部分更新 shortcuts 别名可替换快捷键', mgr.getSceneById(c1.sceneId).defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+K');

  // 严格失败不覆盖旧 override
  await mgr.saveProfile({ sceneId: 'short-video', defaultShortcuts: { SWIPE_UP: 'Ctrl+Alt+N' } });
  const failNaked = await mgr.saveProfile({ sceneId: 'short-video', defaultShortcuts: { SWIPE_UP: 'Space' } });
  const failConflict = await mgr.saveProfile({ sceneId: 'short-video', defaultShortcuts: { SWIPE_UP: 'Ctrl+Alt+P', NAV_BACK: 'Ctrl+Alt+P' } });
  check('保存裸键与冲突快捷键均失败且不覆盖已保存快捷键',
    !failNaked.ok && failNaked.errorCode === 'NAKED_SHORTCUT' && !failConflict.ok && failConflict.errorCode === 'HOTKEY_CONFLICT'
    && mgr.getSceneById('short-video').defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+N');

  const upMouse = await mgr.updateSettings({ mouseMappingEnabled: true, mouseScope: 'global' });
  check('mouseScope 始终强制为 panel（U2 不允许页面全局滚轮劫持）', upMouse.ok && upMouse.state.settings.mouseScope === 'panel' && upMouse.state.settings.mouseMappingEnabled === true);
  await mgr.updateSettings({ mouseMappingEnabled: false });

  await mgr.switchScene(c1.sceneId);
  const delC = await mgr.deleteCustom(c1.sceneId);
  check('删除当前自定义场景后回退 activeSceneId=null 且列表移除',
    delC.ok && !mgr.getSceneById(c1.sceneId) && mgr.getPublicState().activeSceneId === null);

  // 重载持久化检查（真实重新 load config.json）
  const cs1Reload = createConfigStore({ dataDir: dir1 });
  cs1Reload.load();
  const mgrReload = createSceneProfileManager({ configStore: cs1Reload, getActiveDeviceId: () => null });
  check('重启 configStore 后场景 override 与 per-device 记忆仍在且原 apiToken/宏未丢',
    mgrReload.getSceneById('short-video').defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+N'
    && mgrReload.getPublicState().perDevice.devA.sceneId === 'podcast'
    && cs1Reload.data.apiToken === origToken && cs1Reload.data.macros.length > 0);

  /* ---------- 4. 多类损坏隔离与恢复 ---------- */
  // Case A: scene 整体损坏为字符串，其余 config 字段分毫不动
  const dirA = makeTmpDir();
  fs.mkdirSync(dirA, { recursive: true });
  const fixedCfg = {
    version: 2,
    devices: [{ id: 'dev-fixed-1', name: '保留手机', tokenHash: 'abc123hash', createdAt: 111, lastSeen: 222 }],
    macros: [{ id: 'm-keep-1', name: '保留宏', builtin: false, steps: [{ action: 'back', waitMs: 0 }] }],
    settings: { publicUrl: 'https://keep.example' },
    apiToken: 'pf_keep_token_998877',
    scene: '<<< broken string >>>',
  };
  fs.writeFileSync(path.join(dirA, 'config.json'), JSON.stringify(fixedCfg), 'utf8');
  const csA = createConfigStore({ dataDir: dirA });
  csA.load();
  const mgrA = createSceneProfileManager({ configStore: csA });
  await csA.save();
  check('scene 容器非对象时仅重置 scene，devices/apiToken/macros/publicUrl 原样保留',
    mgrA.getPublicState().warnings.length > 0 && csA.data.apiToken === 'pf_keep_token_998877'
    && csA.data.devices[0].tokenHash === 'abc123hash' && csA.data.macros[0].id === 'm-keep-1' && csA.data.settings.publicUrl === 'https://keep.example');

  // Case B: 单条 override 坏字段与另一条 override 隔离
  const dirB = makeTmpDir();
  const csB = createConfigStore({ dataDir: dirB });
  csB.load();
  csB.data.scene = {
    activeSceneId: 'short-video',
    overrides: {
      music: { sceneName: '部分好的名字', defaultShortcuts: { MEDIA_PLAY_PAUSE: 'Space', VOLUME_UP: 'Ctrl+Alt+9' } },
      'short-video': { sceneName: '好名字', defaultShortcuts: { SWIPE_UP: 'Ctrl+Alt+8' } },
      podcast: 'bad-string-entry',
    },
    customScenes: [],
  };
  await csB.save();
  const csB2 = createConfigStore({ dataDir: dirB });
  csB2.load();
  const mgrB = createSceneProfileManager({ configStore: csB2 });
  const bMusic = mgrB.getSceneById('music');
  const bSv = mgrB.getSceneById('short-video');
  check('override 单字段隔离：music 裸键剔除但保留合法快捷键和合法名称，short-video 完好，podcast 坏条目回退',
    bMusic.defaultShortcuts.MEDIA_PLAY_PAUSE === undefined && bMusic.defaultShortcuts.VOLUME_UP === 'Ctrl+Alt+9' && bMusic.sceneName === '部分好的名字'
    && bSv.sceneName === '好名字' && bSv.defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+8'
    && mgrB.getSceneById('podcast').sceneName === '播客');

  // Case C/D/E/F 合并容器损坏测试
  const dirC = makeTmpDir();
  const csC = createConfigStore({ dataDir: dirC });
  csC.load();
  csC.data.scene = {
    activeSceneId: 'custom_ghost01',
    overrides: {},
    customScenes: [
      { sceneId: 'custom_good001', sceneName: '好自定义一', availableActions: ['SWIPE_UP'], enabledActions: ['SWIPE_UP'], version: 1 },
      'corrupt-item',
      { sceneId: 'music', sceneName: '伪装内置', version: 1 },
      { sceneId: 'custom_future1', sceneName: '未来版本', availableActions: ['SWIPE_UP'], version: 99 },
      {
        sceneId: 'custom_legacy1', sceneName: '旧版字段迁移', version: 0,
        availableActions: ['SWIPE_UP', 'NAV_BACK'], enabledActions: ['SWIPE_UP'],
        shortcuts: { SWIPE_UP: 'ctrl+alt+9' },
      },
    ],
    perDevice: 'broken-per-device',
    settings: { shortcutsEnabled: true, mouseMappingEnabled: true, mouseScope: 'global' },
  };
  await csC.save();
  const csC2 = createConfigStore({ dataDir: dirC });
  csC2.load();
  const mgrC = createSceneProfileManager({ configStore: csC2 });
  const cIds = mgrC.getPublicState().scenes.filter((s) => !s.builtin).map((s) => s.sceneId);
  const legacy = mgrC.getSceneById('custom_legacy1');
  check('customScenes 坏条目/伪装内置/未来高版本逐条隔离跳过，合法项保留',
    cIds.length === 2 && cIds.includes('custom_good001') && cIds.includes('custom_legacy1') && mgrC.getPublicState().warnings.length >= 4);
  check('version 0 旧格式 + shortcuts 别名自动迁移到 v1 defaultShortcuts',
    legacy && legacy.version === 1 && legacy.defaultShortcuts.SWIPE_UP === 'Ctrl+Alt+9' && !('shortcuts' in legacy));
  check('activeSceneId 指向被剔除场景回退 null；perDevice 坏类型重置；mouseScope 强制 panel，好开关保留',
    mgrC.getPublicState().activeSceneId === null && Object.keys(mgrC.getPublicState().perDevice).length === 0
    && mgrC.getPublicState().settings.mouseScope === 'panel' && mgrC.getPublicState().settings.shortcutsEnabled === true);
  await csC2.save(); // 清洗结果落盘
  const csC3 = createConfigStore({ dataDir: dirC });
  csC3.load();
  const mgrC3 = createSceneProfileManager({ configStore: csC3 });
  check('清洗结果二次落盘后再次加载零告警且好数据稳定', mgrC3.getPublicState().warnings.length === 0 && mgrC3.getSceneById('custom_legacy1') !== null);

  // .bak 备份恢复：主 config.json 被截断破坏时从 .bak 还原场景与 apiToken
  const dirBak = makeTmpDir();
  const csBak = createConfigStore({ dataDir: dirBak });
  csBak.load();
  const mgrBak = createSceneProfileManager({ configStore: csBak });
  await mgrBak.saveProfile({ sceneId: 'music', sceneName: '备份里的听歌名' });
  const tokenBeforeBak = csBak.data.apiToken;
  await mgrBak.saveProfile({ sceneId: 'music', sceneName: '主文件里的新名字' }); // 此次 save 前会把上一版完好文件复制到 .bak
  fs.writeFileSync(csBak.configFile, '{"version":2, broken json', 'utf8');
  const csBak2 = createConfigStore({ dataDir: dirBak });
  csBak2.load();
  const mgrBak2 = createSceneProfileManager({ configStore: csBak2 });
  check('config.json 主文件损坏时从 .bak 恢复场景覆盖与 apiToken（不生成新 token）',
    mgrBak2.getSceneById('music').sceneName === '备份里的听歌名' && csBak2.data.apiToken === tokenBeforeBak);

  /* ---------- 5. 写盘失败回滚 ---------- */
  const csFail = createConfigStore({ dataDir: makeTmpDir() });
  csFail.load();
  let mgrFail = createSceneProfileManager({ configStore: csFail });
  await mgrFail.switchScene('music');
  const realSave = csFail.save.bind(csFail);
  csFail.save = async () => false;
  const fSw = await mgrFail.switchScene('podcast');
  const fSave = await mgrFail.saveProfile({ sceneId: 'music', sceneName: '写盘失败改名' });
  const fSet = await mgrFail.updateSettings({ shortcutsEnabled: true });
  csFail.save = realSave;
  check('configStore.save 返回 false 时，切场景/改配置/改开关全部回滚内存并报 PERSIST_FAILED',
    !fSw.ok && fSw.errorCode === 'PERSIST_FAILED' && !fSave.ok && !fSet.ok
    && mgrFail.getPublicState().activeSceneId === 'music' && mgrFail.getSceneById('music').sceneName === '听歌'
    && mgrFail.getPublicState().settings.shortcutsEnabled === false);

  /* ---------- 6. Action Engine 单元验证（未实现媒体动作 0 次触达底层） ---------- */
  const v1Calls = [];
  const macroCalls = [];
  const macroList = [{ id: 'm-seq-1', name: '测试序列', steps: [{ action: 'swipe', dir: 'up', waitMs: 0 }] }];
  const engine = createActionEngine({
    executeV1: async (action, payload, source, timeoutMs, targetDeviceId) => {
      v1Calls.push({ action, payload, source });
      return { ok: true, executionStatus: 'EXECUTED', commandId: 'uuid-real-1', detail: 'ok', routeKind: 'device', cmd: { action, ...payload } };
    },
    executeMacroSequence: async (mid) => {
      macroCalls.push(mid);
      return { ok: true, detail: '动作序列完成', okSteps: 1, failedSteps: 0, totalSteps: 1, simulated: false };
    },
    getMacros: () => macroList,
    getSceneById: (id) => mgr.getSceneById(id),
  });

  // 【预期行为变更说明（AP-5c C1 批准 U3 后）】
  // U2 时媒体动作代码未实现（implemented:false），断言引擎 0 次触达底层并返回 UNSUPPORTED。
  // U3 C1 批准后，MEDIA_* 代码路径已实现（implemented:true，deviceVerified:false）：当目标手机声明 mediaSession 能力时，
  // 引擎必须真实下发到 executeV1（由手机回 ACK / PERMISSION_REQUIRED 等）；但 APP_LIKE 未在 AP-5c 批准，仍保持 0 次触达短路。
  const appLike = await engine.execute({ action: 'APP_LIKE' });
  check('未获批开放的双击点赞 APP_LIKE 仍返回 UNSUPPORTED 且 0 次触达底层',
    !appLike.ok && appLike.errorCode === 'UNSUPPORTED' && appLike.unsupported === true && v1Calls.length === 0 && macroCalls.length === 0);

  // 门禁1：Mock 路由绝不把媒体会话伪装成控制成功（simulated:true 明示上下文，结果 ok:false + UNSUPPORTED，0 次触达 executeV1）
  const mockMediaEngine = createActionEngine({
    executeV1: async (action, payload) => { v1Calls.push({ action, payload }); return { ok: true, executionStatus: 'EXECUTED' }; },
    resolveRouteInfo: () => ({ kind: 'mock' }),
    getSceneById: () => null,
  });
  let mockGateOk = true;
  for (const aid of ['MEDIA_PLAY_PAUSE', 'MEDIA_PREVIOUS', 'MEDIA_NEXT', 'MEDIA_SEEK_FORWARD', 'MEDIA_SEEK_BACKWARD']) {
    const r = await mockMediaEngine.execute({ action: aid });
    if (r.ok || r.errorCode !== 'UNSUPPORTED' || !r.simulated) mockGateOk = false;
  }
  check('U3 门禁1：Mock 路由媒体动作显式返回 UNSUPPORTED（simulated:true，不假装成功）且 0 次调用 executeV1', mockGateOk && v1Calls.length === 0);

  // 门禁2：旧版客户端未声明 mediaSession 能力 → 引擎拦截 UNSUPPORTED，0 下发保护旧手机
  const oldClientEngine = createActionEngine({
    executeV1: async (action, payload) => { v1Calls.push({ action, payload }); return { ok: true }; },
    resolveRouteInfo: () => ({ kind: 'device', client: { capabilities: ['dedupe', 'executionStatus'] } }),
  });
  const oldRes = await oldClientEngine.execute({ action: 'MEDIA_PLAY_PAUSE' });
  check('U3 门禁2：未声明 mediaSession 能力的旧客户端返回 UNSUPPORTED 且 0 下发（保护旧手机）',
    !oldRes.ok && oldRes.errorCode === 'UNSUPPORTED' && v1Calls.length === 0);

  // 门禁3：ADB 路由未接入 MediaSession → 不降级 shell input tap，返回 UNSUPPORTED
  const adbMediaEngine = createActionEngine({
    executeV1: async (action, payload) => { v1Calls.push({ action, payload }); return { ok: true }; },
    resolveRouteInfo: () => ({ kind: 'adb' }),
  });
  const adbRes = await adbMediaEngine.execute({ action: 'MEDIA_PLAY_PAUSE' });
  check('U3 门禁3：ADB 路由未接入媒体会话返回 UNSUPPORTED 且不降级', !adbRes.ok && adbRes.errorCode === 'UNSUPPORTED' && v1Calls.length === 0);

  // 门禁4：声明了 mediaSession 能力的新客户端 → 引擎真实调用 executeV1 下发 MEDIA_*（独立数组统计不干扰下方手势计数）
  const newClientCalls = [];
  const newClientEngine = createActionEngine({
    executeV1: async (action, payload) => { newClientCalls.push({ action, payload }); return { ok: true, executionStatus: 'EXECUTED', commandId: 'media-cmd-1', detail: 'dispatched-to-m1-device' }; },
    resolveRouteInfo: () => ({ kind: 'device', client: { capabilities: ['dedupe', 'mediaSession'] } }),
  });
  const mPlay = await newClientEngine.execute({ action: 'MEDIA_PLAY_PAUSE' });
  const mSeek = await newClientEngine.execute({ action: 'MEDIA_SEEK_FORWARD', params: { seconds: 30, packageName: 'com.podcast.app' } });
  const mBadPkg = await newClientEngine.execute({ action: 'MEDIA_NEXT', params: { packageName: 'bad pkg; rm -rf' } });
  check('U3 门禁4：具备 mediaSession 能力的新客户端真实下发 MEDIA_PLAY_PAUSE / SEEK(seconds,packageName)，非法包名被过滤',
    mPlay.ok && mSeek.ok && mBadPkg.ok && newClientCalls.length === 3
    && newClientCalls[0].action === 'MEDIA_PLAY_PAUSE' && Object.keys(newClientCalls[0].payload).length === 0
    && newClientCalls[1].action === 'MEDIA_SEEK_FORWARD' && newClientCalls[1].payload.seconds === 30 && newClientCalls[1].payload.packageName === 'com.podcast.app'
    && newClientCalls[2].payload.packageName === undefined);

  const unk = await engine.execute({ action: 'UNKNOWN_FOO' });
  check('未注册动作返回 UNSUPPORTED 且不下发', !unk.ok && unk.errorCode === 'UNSUPPORTED' && v1Calls.length === 0);

  const rSwipe = await engine.execute({ action: 'SWIPE_UP', sceneId: 'short-video', source: 'button' });
  check('SWIPE_UP 经引擎映射为 V1 swipe dir=up 并返回真实结果', rSwipe.ok && v1Calls.length === 1 && v1Calls[0].action === 'swipe' && v1Calls[0].payload.dir === 'up' && rSwipe.action === 'SWIPE_UP');

  const rSvPause = await engine.execute({ action: 'SHORT_VIDEO_TOGGLE_PLAY', sceneId: 'short-video' });
  check('短视频暂停是独立安全点按动作（tap 0.5,0.45），绝不冒名 MEDIA_PLAY_PAUSE',
    rSvPause.ok && v1Calls.length === 2 && v1Calls[1].action === 'tap' && v1Calls[1].payload.x === 0.5 && v1Calls[1].payload.y === 0.45 && rSvPause.v1Action === 'tap');

  const cross = await engine.execute({ action: 'SWIPE_UP', sceneId: 'music' });
  check('跨场景下发场景外动作被拒绝（ACTION_NOT_IN_SCENE）且 0 下发', !cross.ok && cross.errorCode === 'ACTION_NOT_IN_SCENE' && v1Calls.length === 2);

  const missMacro = await engine.execute({ action: 'EXECUTE_SHORTCUT', sceneId: 'custom' });
  const notFoundMacro = await engine.execute({ action: 'EXECUTE_SHORTCUT', macroId: 'no-such-macro', sceneId: 'custom' });
  const okMacro = await engine.execute({ action: 'EXECUTE_SHORTCUT', macroId: 'm-seq-1', sceneId: 'custom' });
  check('EXECUTE_SHORTCUT 缺 macroId/宏不存在不下发，宏存在则执行已保存动作序列并汇总步数',
    !missMacro.ok && missMacro.errorCode === 'MISSING_MACRO_ID' && !notFoundMacro.ok && notFoundMacro.errorCode === 'NOT_FOUND'
    && okMacro.ok && okMacro.executionStatus === 'EXECUTED' && macroCalls.length === 1 && macroCalls[0] === 'm-seq-1' && okMacro.sequenceStats.totalSteps === 1);

  /* ---------- 7. Android 只读隐私/清单静态红线 ---------- */
  const accXml = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/xml/accessibility_service_config.xml'), 'utf8');
  check('无障碍配置保持 canRetrieveWindowContent="false"（不读屏幕节点，AP-4 #7）',
    accXml.includes('android:canRetrieveWindowContent="false"') && !accXml.includes('android:canRetrieveWindowContent="true"'));

  const manifestBase = JSON.parse(fs.readFileSync(path.join(ROOT, 'BASELINE_SHA256SUMS.json'), 'utf8'));
  const filesObj = manifestBase.files || {};
  const manifestKey = (Array.isArray(filesObj) ? [] : Object.keys(filesObj)).find((k) => k.endsWith('android/app/src/main/AndroidManifest.xml'));
  const manifestEntry = Array.isArray(filesObj)
    ? filesObj.find((f) => String(f.repoPath || '').endsWith('AndroidManifest.xml'))
    : (manifestKey ? filesObj[manifestKey] : null);
  const crypto = await import('node:crypto');
  // 【AP-5c C1 批准的精确 Manifest 白名单】只允许新增 MediaSessionListenerService 那一个 service 块；
  // 从当前文本中精确剥离该唯一允许块后，其余文本的 SHA-256 必须与原始基线 SHA-256 完全一致（任何其它字节变化都会失败）。
  const U3_SERVICE_BLOCK = [
    '',
    '',
    '        <service',
    '            android:name=".MediaSessionListenerService"',
    '            android:label="@string/app_name"',
    '            android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"',
    '            android:exported="true">',
    '            <intent-filter>',
    '                <action android:name="android.service.notification.NotificationListenerService" />',
    '            </intent-filter>',
    '        </service>',
  ].join('\n');
  const manifestLf = fs.readFileSync(path.join(ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8').replace(/\r\n/g, '\n');
  const strippedManifest = manifestLf.replace(U3_SERVICE_BLOCK, '');
  const strippedSha = crypto.createHash('sha256').update(Buffer.from(strippedManifest, 'utf8')).digest('hex');
  check('AndroidManifest 精确白名单：除获批的唯一 MediaSessionListenerService 块外，其余字节与基线 SHA-256 完全一致',
    Boolean(manifestEntry) && manifestLf.includes(U3_SERVICE_BLOCK)
    && manifestLf.indexOf(U3_SERVICE_BLOCK) === manifestLf.lastIndexOf(U3_SERVICE_BLOCK)
    && strippedSha === manifestEntry.sha256,
    `strippedSha=${strippedSha.slice(0, 16)} expected=${manifestEntry ? manifestEntry.sha256.slice(0, 16) : '?'}`);

  // uses-permission 集合与基线完全一致（没有偷偷新增任何 uses-permission 权限）；不含 MediaButtonReceiver
  const baseManifestLf = execFileSyncGitShow('dcf578dc612d31a3272ab959077448a3243a662e:android/app/src/main/AndroidManifest.xml');
  const permRe = /<uses-permission\s+android:name="([^"]+)"/g;
  const curPerms = Array.from(manifestLf.matchAll(permRe)).map((m) => m[1]).sort();
  const basePerms = Array.from(baseManifestLf.matchAll(permRe)).map((m) => m[1]).sort();
  check('AndroidManifest 的 <uses-permission> 权限集合与基线完全一致，且无任何 MediaButtonReceiver 声明',
    JSON.stringify(curPerms) === JSON.stringify(basePerms) && !manifestLf.includes('MediaButtonReceiver') && curPerms.length === 6,
    curPerms.join(','));

  // 空实现 NotificationListenerService 静态审计：剥离注释后代码体内绝不读取 sbn 参数，绝不读 extras/标题/正文
  const rawListenerCode = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/phonefloat/remote/MediaSessionListenerService.kt'), 'utf8');
  const codeOnly = rawListenerCode.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const readsSbn = /\bsbn\s*[.?!]/.test(codeOnly) || /extras|notification\s*\.\s*extras|getCharSequence/.test(codeOnly);
  check('MediaSessionListenerService 为空实现 NotificationListenerService，剥离注释后代码对 sbn/extras 零访问（不读通知内容）',
    codeOnly.includes('class MediaSessionListenerService : NotificationListenerService()')
    && codeOnly.includes('override fun onNotificationPosted(') && codeOnly.includes('override fun onNotificationRemoved(')
    && !readsSbn);

  // MediaSessionController 静态红线：真实调用 MediaSessionManager.getActiveSessions 与 transportControls，绝不走无障碍点屏或媒体键注入（剥离注释后检查代码体）
  const mscRaw = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/phonefloat/remote/MediaSessionController.kt'), 'utf8');
  const mscCode = mscRaw.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  check('MediaSessionController 真实使用 MediaSessionManager.getActiveSessions 与 transportControls，且无点屏/媒体键降级',
    mscCode.includes('MediaSessionManager') && mscCode.includes('mgr.getActiveSessions(componentName)') && mscCode.includes('transportControls')
    && !mscCode.includes('AccessibilityService') && !mscCode.includes('dispatchGesture') && !mscCode.includes('dispatchMediaKeyEvent'));

  // PhoneConnectionService 正确声明 mediaSession 能力并调用 mediaSession.execute（而非 tap/swipe）
  const pcsCode = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/phonefloat/remote/PhoneConnectionService.kt'), 'utf8');
  check('PhoneConnectionService 声明 mediaSession 能力与授权状态，MEDIA_* 分支调用 mediaSession.execute',
    pcsCode.includes('.put("mediaSession")') && pcsCode.includes('mediaSessionAuthorized') && pcsCode.includes('mediaSession.execute(action, seconds, pkg)'));

  // ControlAccessibilityService.kt 与原始基线 SHA 完全一致（无障碍代码未被 U3 改动）
  const caKey = Object.keys(filesObj).find((k) => k.endsWith('ControlAccessibilityService.kt'));
  const caSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/phonefloat/remote/ControlAccessibilityService.kt'))).digest('hex');
  check('ControlAccessibilityService.kt 与基线 SHA-256 一致（原有手势实现零改动）', Boolean(caKey) && caSha === filesObj[caKey].sha256);

  // src/ 零第三方依赖断言
  const srcFiles = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.mjs'));
  let depOk = true;
  const badImports = [];
  for (const f of srcFiles) {
    const txt = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
    const re = /(?:^|\n)\s*import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(txt))) {
      const spec = m[1];
      if (!(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'))) {
        depOk = false;
        badImports.push(`${f}:${spec}`);
      }
    }
  }
  check('全部 src/*.mjs（含 U2 新增模块）保持零第三方 npm 运行时依赖（仅 node: 或相对路径）', depOk, badImports.join(','));

  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  cleanup();
  process.exit(failed ? 1 : 0);
}

run().catch((e) => {
  console.error('scene-unit-test 异常：', e && e.stack ? e.stack : e);
  cleanup();
  process.exit(1);
});
