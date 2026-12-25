/**
 * scene-presets.mjs — 4 个内置 Scene Profile 预设（代码常量只读，用户修改存 config.scene.overrides）
 *
 * 11 个必备字段：sceneId, sceneName, description, icon, availableActions, enabledActions,
 *                defaultShortcuts, mouseMappings, requiredCapabilities, version, custom
 * 说明：
 *  - music / podcast 的 MEDIA_* 媒体会话动作 implemented=false（UI 明确标「待 U3」），音量键已接真实 AudioManager；
 *  - short-video 全部动作走已批准的无障碍安全手势（AP-4 #6），暂停用 SHORT_VIDEO_TOGGLE_PLAY 而非 MEDIA_PLAY_PAUSE；
 *  - custom 是内置自定义模板（builtin:true, custom:true，不可删可重置），用户另存的新自定义场景为 builtin:false, custom:true。
 */
import { ACTION_IDS } from './action-catalog.mjs';

const PRESETS = {
  music: {
    schemaVersion: 1,
    sceneId: 'music',
    sceneName: '听歌',
    description: '音乐播放控制与音量调节。媒体会话播放/切歌待 U3 接入，音量调节已可用。',
    icon: 'music',
    availableActions: [
      'MEDIA_PLAY_PAUSE', 'MEDIA_PREVIOUS', 'MEDIA_NEXT',
      'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE',
    ],
    enabledActions: [
      'MEDIA_PLAY_PAUSE', 'MEDIA_PREVIOUS', 'MEDIA_NEXT',
      'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE',
    ],
    defaultShortcuts: {
      MEDIA_PLAY_PAUSE: 'Ctrl+Alt+P',
      MEDIA_PREVIOUS: 'Ctrl+Alt+ArrowLeft',
      MEDIA_NEXT: 'Ctrl+Alt+ArrowRight',
      VOLUME_UP: 'Ctrl+Alt+=',
      VOLUME_DOWN: 'Ctrl+Alt+-',
      VOLUME_MUTE: 'Ctrl+Alt+M',
    },
    mouseMappings: { wheelDown: 'VOLUME_DOWN', wheelUp: 'VOLUME_UP' },
    requiredCapabilities: ['mediaSession'],
    version: 1,
    custom: false,
    builtin: true,
    actionSettings: {},
  },
  'short-video': {
    schemaVersion: 1,
    sceneId: 'short-video',
    sceneName: '短视频',
    description: '上下滑切换与暂停/继续。全部使用已批准的安全无障碍手势，不读屏幕节点。',
    icon: 'short-video',
    availableActions: [
      'SWIPE_UP', 'SWIPE_DOWN', 'SHORT_VIDEO_TOGGLE_PLAY',
      'NAV_BACK', 'VOLUME_UP', 'VOLUME_DOWN',
    ],
    enabledActions: [
      'SWIPE_UP', 'SWIPE_DOWN', 'SHORT_VIDEO_TOGGLE_PLAY',
      'NAV_BACK', 'VOLUME_UP', 'VOLUME_DOWN',
    ],
    defaultShortcuts: {
      SWIPE_UP: 'Ctrl+Alt+ArrowDown',
      SWIPE_DOWN: 'Ctrl+Alt+ArrowUp',
      SHORT_VIDEO_TOGGLE_PLAY: 'Ctrl+Alt+P',
      NAV_BACK: 'Ctrl+Alt+B',
      VOLUME_UP: 'Ctrl+Alt+=',
      VOLUME_DOWN: 'Ctrl+Alt+-',
    },
    // 滚轮向下（deltaY>0）→ 下一条 → 手机手指向上滑 SWIPE_UP
    mouseMappings: { wheelDown: 'SWIPE_UP', wheelUp: 'SWIPE_DOWN' },
    requiredCapabilities: ['accessibilityGestures'],
    version: 1,
    custom: false,
    builtin: true,
    actionSettings: {},
  },
  podcast: {
    schemaVersion: 1,
    sceneId: 'podcast',
    sceneName: '播客',
    description: '播客播放暂停、±15s 跳转与音量控制。媒体会话与 seek 待 U3 接入，绝不降级点屏。',
    icon: 'podcast',
    availableActions: [
      'MEDIA_PLAY_PAUSE', 'MEDIA_SEEK_BACKWARD', 'MEDIA_SEEK_FORWARD',
      'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE',
    ],
    enabledActions: [
      'MEDIA_PLAY_PAUSE', 'MEDIA_SEEK_BACKWARD', 'MEDIA_SEEK_FORWARD',
      'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE',
    ],
    defaultShortcuts: {
      MEDIA_PLAY_PAUSE: 'Ctrl+Alt+P',
      MEDIA_SEEK_BACKWARD: 'Ctrl+Alt+ArrowLeft',
      MEDIA_SEEK_FORWARD: 'Ctrl+Alt+ArrowRight',
      VOLUME_UP: 'Ctrl+Alt+=',
      VOLUME_DOWN: 'Ctrl+Alt+-',
      VOLUME_MUTE: 'Ctrl+Alt+M',
    },
    mouseMappings: { wheelDown: 'VOLUME_DOWN', wheelUp: 'VOLUME_UP' },
    requiredCapabilities: ['mediaSession'],
    version: 1,
    custom: false,
    builtin: true,
    actionSettings: {
      MEDIA_SEEK_BACKWARD: { seconds: 15 },
      MEDIA_SEEK_FORWARD: { seconds: 15 },
    },
  },
  custom: {
    schemaVersion: 1,
    sceneId: 'custom',
    sceneName: '自定义',
    description: '自由组合可用动作、快捷键与动作序列（快捷宏）的自定义场景模板。',
    icon: 'custom',
    availableActions: ACTION_IDS.slice(),
    enabledActions: [
      'SWIPE_UP', 'SWIPE_DOWN', 'SHORT_VIDEO_TOGGLE_PLAY',
      'NAV_BACK', 'VOLUME_UP', 'VOLUME_DOWN',
    ],
    defaultShortcuts: {
      SWIPE_UP: 'Ctrl+Alt+ArrowDown',
      SWIPE_DOWN: 'Ctrl+Alt+ArrowUp',
      SHORT_VIDEO_TOGGLE_PLAY: 'Ctrl+Alt+P',
      NAV_BACK: 'Ctrl+Alt+B',
    },
    mouseMappings: { wheelDown: 'SWIPE_UP', wheelUp: 'SWIPE_DOWN' },
    requiredCapabilities: ['accessibilityGestures'],
    version: 1,
    custom: true,
    builtin: true,
    actionSettings: {},
  },
};

export const BUILTIN_SCENE_IDS = Object.freeze(['music', 'short-video', 'podcast', 'custom']);

const clone = (v) => JSON.parse(JSON.stringify(v));

export function getBuiltinPreset(sceneId) {
  return Object.prototype.hasOwnProperty.call(PRESETS, sceneId) ? clone(PRESETS[sceneId]) : null;
}

export function getBuiltinScenes() {
  return BUILTIN_SCENE_IDS.map((id) => clone(PRESETS[id]));
}

export function isBuiltinSceneId(sceneId) {
  return BUILTIN_SCENE_IDS.includes(String(sceneId || ''));
}
