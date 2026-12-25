/**
 * action-catalog.mjs — 统一动作注册表（纯 JSON 数据，可直接下发前端）
 *
 * implemented=true：U2 已接入真实底层执行路径（CommandManager 或已保存动作序列）。
 * implemented=false：当前尚未实现（如 MediaSession 媒体会话控制），Action Engine 在下发前短路返回
 *                    FAILED + errorCode=UNSUPPORTED，绝不向设备/Mock 发送 cmd、绝不降级点屏。
 */

export const ACTION_DEFINITIONS = Object.freeze({
  SWIPE_UP: {
    id: 'SWIPE_UP',
    label: '下一条（上滑手势）',
    shortLabel: '下一条',
    category: 'gesture',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '无障碍滑动：手指向上滑（swipe up）→ 下一条',
    unsupportedReason: '',
  },
  SWIPE_DOWN: {
    id: 'SWIPE_DOWN',
    label: '上一条（下滑手势）',
    shortLabel: '上一条',
    category: 'gesture',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '无障碍滑动：手指向下滑（swipe down）→ 上一条',
    unsupportedReason: '',
  },
  SHORT_VIDEO_TOGGLE_PLAY: {
    id: 'SHORT_VIDEO_TOGGLE_PLAY',
    label: '暂停 / 继续（安全点按）',
    shortLabel: '暂停/继续',
    category: 'gesture',
    implemented: true,
    strategyLayer: 3,
    implementationNote: '无障碍安全点按屏幕 (50%, 45%)，仅适用于短视频；非媒体会话控制',
    unsupportedReason: '',
  },
  NAV_BACK: {
    id: 'NAV_BACK',
    label: '返回',
    shortLabel: '返回',
    category: 'system',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '无障碍系统返回动作',
    unsupportedReason: '',
  },
  NAV_HOME: {
    id: 'NAV_HOME',
    label: '主页',
    shortLabel: '主页',
    category: 'system',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '无障碍系统主页动作',
    unsupportedReason: '',
  },
  VOLUME_UP: {
    id: 'VOLUME_UP',
    label: '音量 +1',
    shortLabel: '音量 +',
    category: 'system',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '媒体音量增加 1 档（AudioManager STREAM_MUSIC）',
    unsupportedReason: '',
  },
  VOLUME_DOWN: {
    id: 'VOLUME_DOWN',
    label: '音量 −1',
    shortLabel: '音量 −',
    category: 'system',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '媒体音量降低 1 档（AudioManager STREAM_MUSIC）',
    unsupportedReason: '',
  },
  VOLUME_MUTE: {
    id: 'VOLUME_MUTE',
    label: '音量设为 0',
    shortLabel: '音量归零',
    category: 'system',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '媒体音量设为 0（非系统静音开关切换）',
    unsupportedReason: '',
  },
  TAP: {
    id: 'TAP',
    label: '指定坐标点按',
    shortLabel: '点按',
    category: 'gesture',
    implemented: true,
    strategyLayer: 3,
    implementationNote: '无障碍点按指定归一化坐标 (x, y 0–1)',
    unsupportedReason: '',
  },
  EXECUTE_SHORTCUT: {
    id: 'EXECUTE_SHORTCUT',
    label: '执行已保存动作序列',
    shortLabel: '执行动作序列',
    category: 'sequence',
    implemented: true,
    strategyLayer: 2,
    implementationNote: '执行已保存的快捷宏（动作序列），如实汇总成功/失败步数',
    unsupportedReason: '',
    requiresMacro: true,
  },
  MEDIA_PLAY_PAUSE: {
    id: 'MEDIA_PLAY_PAUSE',
    label: '播放 / 暂停（媒体会话）',
    shortLabel: '媒体播放/暂停',
    category: 'media',
    implemented: false,
    strategyLayer: 1,
    implementationNote: '需要 Android MediaSession 媒体会话控制',
    unsupportedReason: '媒体会话控制尚未接入（计划 U3），未向手机发送任何指令，未降级点屏',
  },
  MEDIA_PREVIOUS: {
    id: 'MEDIA_PREVIOUS',
    label: '上一首（媒体会话）',
    shortLabel: '上一首',
    category: 'media',
    implemented: false,
    strategyLayer: 1,
    implementationNote: '需要 Android MediaSession 媒体会话控制',
    unsupportedReason: '上一首依赖媒体会话，尚未接入（计划 U3），未向手机发送任何指令，未降级点屏',
  },
  MEDIA_NEXT: {
    id: 'MEDIA_NEXT',
    label: '下一首（媒体会话）',
    shortLabel: '下一首',
    category: 'media',
    implemented: false,
    strategyLayer: 1,
    implementationNote: '需要 Android MediaSession 媒体会话控制',
    unsupportedReason: '下一首依赖媒体会话，尚未接入（计划 U3），未向手机发送任何指令，未降级点屏',
  },
  MEDIA_SEEK_BACKWARD: {
    id: 'MEDIA_SEEK_BACKWARD',
    label: '快退（媒体会话）',
    shortLabel: '快退',
    category: 'media',
    implemented: false,
    strategyLayer: 1,
    implementationNote: '需要 Android MediaSession 定位（seekTo），播客 ±15s 依赖此能力',
    unsupportedReason: '媒体定位（seek）尚未接入 MediaSession（计划 U3），未向手机发送任何指令，未降级点屏',
  },
  MEDIA_SEEK_FORWARD: {
    id: 'MEDIA_SEEK_FORWARD',
    label: '快进（媒体会话）',
    shortLabel: '快进',
    category: 'media',
    implemented: false,
    strategyLayer: 1,
    implementationNote: '需要 Android MediaSession 定位（seekTo），播客 ±15s 依赖此能力',
    unsupportedReason: '媒体定位（seek）尚未接入 MediaSession（计划 U3），未向手机发送任何指令，未降级点屏',
  },
  APP_LIKE: {
    id: 'APP_LIKE',
    label: '双击点赞（无障碍双击）',
    shortLabel: '双击点赞',
    category: 'gesture',
    implemented: false,
    strategyLayer: 2,
    implementationNote: '短视频双击点赞手势（防误触，U2 未开放，待 U3 专项验证）',
    unsupportedReason: '双击点赞手势尚未在 U2 开放（待 U3 专项验证防误触），未向手机发送任何指令',
  },
});

export const ACTION_IDS = Object.freeze(Object.keys(ACTION_DEFINITIONS));

export function getActionDef(id) {
  return Object.prototype.hasOwnProperty.call(ACTION_DEFINITIONS, id) ? ACTION_DEFINITIONS[id] : null;
}

export function listActionCatalog() {
  return ACTION_IDS.map((id) => ({ ...ACTION_DEFINITIONS[id] }));
}
