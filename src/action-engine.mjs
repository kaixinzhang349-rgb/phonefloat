/**
 * action-engine.mjs — 统一 Action Engine（U2）
 *
 * 所有场景按钮、场景快捷键、场景面板滚轮与 HTTP /api/action 均走这里：
 *  - 已实现动作 → 映射到现有 CommandManager 底层（或已保存动作序列执行器），沿用 D-04 锁定/离线/Mock 规则与 ACK 关联；
 *  - 未实现动作（如 MediaSession 媒体会话）→ 在调用底层之前硬短路返回 FAILED + UNSUPPORTED：
 *      不下发 cmd、不写 Mock 状态、不进入 pending 队列、绝不降级点屏。
 * executionStatus 严格使用 7 态（UNSUPPORTED / OFFLINE / HOTKEY_CONFLICT 等原因放 errorCode）。
 */
import crypto from 'node:crypto';
import { getActionDef, listActionCatalog } from './action-catalog.mjs';
import { failureResult } from './protocol-v2.mjs';
import { clamp } from './protocol-v1.mjs';

function coordOr(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, 0, 1) : def;
}

function mapV1(actionId, params = {}) {
  switch (actionId) {
    case 'SWIPE_UP': return ['swipe', { dir: 'up' }];
    case 'SWIPE_DOWN': return ['swipe', { dir: 'down' }];
    case 'SHORT_VIDEO_TOGGLE_PLAY': return ['tap', { x: 0.5, y: 0.45 }];
    case 'NAV_BACK': return ['back', {}];
    case 'NAV_HOME': return ['home', {}];
    case 'VOLUME_UP': return ['volume', { delta: 1 }];
    case 'VOLUME_DOWN': return ['volume', { delta: -1 }];
    case 'VOLUME_MUTE': return ['mute', {}];
    case 'TAP': return ['tap', { x: coordOr(params.x, 0.5), y: coordOr(params.y, 0.45) }];
    default: return null;
  }
}

export function createActionEngine({
  executeV1,
  executeMacroSequence = null,
  getMacros = () => [],
  getSceneById = () => null,
  audit = () => {},
} = {}) {
  if (typeof executeV1 !== 'function') throw new Error('ActionEngine 需要 executeV1 底层执行函数');

  function listCatalog() {
    return listActionCatalog();
  }

  function finalize(meta, result) {
    return {
      ...result,
      action: meta.actionId,
      sceneId: meta.sceneId || null,
      source: meta.source || 'scene',
      ...(meta.clientCommandId ? { clientCommandId: meta.clientCommandId } : {}),
    };
  }

  async function execute({
    action,
    params = {},
    sceneId = null,
    macroId,
    clientCommandId = null,
    source = 'scene',
    timeoutMs,
    targetDeviceId,
  } = {}) {
    const actionId = String(action || '').trim();
    const safeParams = (params && typeof params === 'object' && !Array.isArray(params)) ? params : {};
    const meta = { actionId, sceneId: sceneId ? String(sceneId) : null, source, clientCommandId };
    const def = getActionDef(actionId);

    if (!def) {
      audit('action.unsupported', `unknown action=${actionId.slice(0, 40)}`);
      return finalize(meta, failureResult({
        code: 'UNSUPPORTED',
        executionStatus: 'FAILED',
        detail: '未注册的动作：' + actionId.slice(0, 40),
        extra: { commandId: crypto.randomUUID(), unsupported: true, implemented: false, simulated: false },
      }));
    }

    // 若指定了场景上下文，拒绝跨场景执行该场景未声明的动作（防串场景误触）
    if (meta.sceneId) {
      const scene = getSceneById(meta.sceneId);
      if (!scene) {
        return finalize(meta, failureResult({
          code: 'SCENE_NOT_FOUND',
          executionStatus: 'FAILED',
          detail: '场景不存在：' + meta.sceneId,
          extra: { commandId: crypto.randomUUID(), implemented: def.implemented },
        }));
      }
      if (!Array.isArray(scene.availableActions) || !scene.availableActions.includes(actionId)) {
        return finalize(meta, failureResult({
          code: 'ACTION_NOT_IN_SCENE',
          executionStatus: 'FAILED',
          detail: `动作 ${def.shortLabel || actionId} 不在场景「${scene.sceneName}」的可用动作列表中，未执行`,
          extra: { commandId: crypto.randomUUID(), implemented: def.implemented },
        }));
      }
    }

    // 未实现动作硬短路（绝不到达 executeV1 / executeMacroSequence / Mock / 设备）
    if (!def.implemented) {
      audit('action.unsupported', `${actionId} scene=${meta.sceneId || '-'}`);
      return finalize(meta, failureResult({
        code: 'UNSUPPORTED',
        executionStatus: 'FAILED',
        detail: def.unsupportedReason || '该动作尚未实现，未向手机发送任何指令',
        extra: { commandId: crypto.randomUUID(), unsupported: true, implemented: false, simulated: false },
      }));
    }

    // 组合动作：执行已保存动作序列（AP-4 #9）
    if (actionId === 'EXECUTE_SHORTCUT') {
      const mid = String(macroId || safeParams.macroId || '').trim();
      if (!mid) {
        return finalize(meta, failureResult({
          code: 'MISSING_MACRO_ID',
          executionStatus: 'FAILED',
          detail: '请指定要执行的动作序列（宏 ID），未执行',
          extra: { commandId: crypto.randomUUID(), implemented: true },
        }));
      }
      const macros = typeof getMacros === 'function' ? getMacros() : [];
      if (!macros.some((m) => m && m.id === mid)) {
        return finalize(meta, failureResult({
          code: 'NOT_FOUND',
          executionStatus: 'FAILED',
          detail: '指定的动作序列（宏）不存在，未执行',
          extra: { commandId: crypto.randomUUID(), implemented: true },
        }));
      }
      if (typeof executeMacroSequence !== 'function') {
        return finalize(meta, failureResult({
          code: 'UNSUPPORTED',
          executionStatus: 'FAILED',
          detail: '动作序列执行器未就绪，未执行',
          extra: { commandId: crypto.randomUUID(), unsupported: true, implemented: false },
        }));
      }
      try {
        const mr = await executeMacroSequence(mid);
        const ok = Boolean(mr && mr.ok);
        return finalize(meta, {
          ok,
          executionStatus: ok ? 'EXECUTED' : 'FAILED',
          ...(ok ? {} : { errorCode: mr && mr.busy ? 'BUSY' : 'SEQUENCE_FAILED', status: mr && mr.busy ? 'BUSY' : 'SEQUENCE_FAILED' }),
          detail: String((mr && mr.detail) || (ok ? '动作序列执行完成' : '动作序列执行失败')),
          commandId: crypto.randomUUID(),
          implemented: true,
          simulated: Boolean(mr && mr.simulated),
          macroId: mid,
          sequenceStats: mr ? { okSteps: mr.okSteps, failedSteps: mr.failedSteps, totalSteps: mr.totalSteps } : null,
        });
      } catch (e) {
        return finalize(meta, failureResult({
          code: 'EXEC_FAILED',
          executionStatus: 'FAILED',
          detail: '动作序列执行异常：' + (e && e.message ? e.message : String(e)),
          extra: { commandId: crypto.randomUUID(), implemented: true },
        }));
      }
    }

    const mapped = mapV1(actionId, safeParams);
    if (!mapped) {
      return finalize(meta, failureResult({
        code: 'UNSUPPORTED',
        executionStatus: 'FAILED',
        detail: '动作缺少底层映射，未执行：' + actionId,
        extra: { commandId: crypto.randomUUID(), unsupported: true, implemented: false },
      }));
    }

    const [v1Action, v1Params] = mapped;
    try {
      const r = await executeV1(v1Action, v1Params, source, timeoutMs, targetDeviceId);
      const out = { ...r, implemented: true, v1Action, v1Params };
      if (out.ok === undefined) out.ok = Boolean(out.executionStatus === 'EXECUTED');
      if (out.simulated) out.simulated = true; // 保持显式布尔 true；真实设备结果绝不带 simulated:true
      else delete out.simulated;
      return finalize(meta, out);
    } catch (e) {
      return finalize(meta, failureResult({
        code: 'EXEC_FAILED',
        executionStatus: 'UNKNOWN',
        detail: '动作执行异常，结果未知（未自动重发）：' + (e && e.message ? e.message : String(e)),
        extra: { commandId: crypto.randomUUID(), implemented: true },
      }));
    }
  }

  return { execute, listCatalog };
}
