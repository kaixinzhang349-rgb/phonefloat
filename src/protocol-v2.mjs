/**
 * protocol-v2.mjs — Protocol V2 信封与 7 态 executionStatus（新指令 §五 / §8.4）
 *
 * 状态枚举（严格 7 个值）：
 *   CREATED / SENT / RECEIVED / EXECUTED / FAILED / EXPIRED / UNKNOWN
 * 细分错误原因（如 OFFLINE / UNSUPPORTED / ACK_TIMEOUT）放 errorCode（非 ok 结果同时附 status 便于 UI 直读），
 * 不污染 executionStatus 枚举。非幂等指令第一期一律禁止 ACK 丢失后自动重放。
 */
import { buildV1CmdFrame } from './protocol-v1.mjs';

export const PROTOCOL_VERSION = 2;
export const DEFAULT_CLIENT_VERSION = '0.3.0-isolated';

export const EXECUTION_STATUSES = Object.freeze([
  'CREATED', 'SENT', 'RECEIVED', 'EXECUTED', 'FAILED', 'EXPIRED', 'UNKNOWN',
]);
export const EXECUTION_STATUS_SET = new Set(EXECUTION_STATUSES);
export const TERMINAL_STATUSES = new Set(['EXECUTED', 'FAILED', 'EXPIRED', 'UNKNOWN']);

// 常见非幂等动作清单（文档与审计标注用；第一期执行策略为所有下发指令均不自动重放）
export const NON_IDEMPOTENT_ACTIONS = new Set([
  'swipe', 'tap', 'volume', 'back', 'home',
  'MEDIA_PLAY_PAUSE', 'MEDIA_NEXT', 'MEDIA_PREVIOUS', 'MEDIA_SEEK_FORWARD', 'MEDIA_SEEK_BACKWARD',
  'SWIPE_UP', 'SWIPE_DOWN', 'DOUBLE_TAP', 'NAV_BACK',
]);
export const isNonIdempotent = (action) => NON_IDEMPOTENT_ACTIONS.has(String(action || ''));

export function supportsV2(client) {
  return Boolean(client && client.protocolVersion === 2);
}

export function buildV2CmdFields({
  clientVersion = DEFAULT_CLIENT_VERSION,
  deviceId,
  sessionId,
  commandId,
  sequence,
  action,
  parameters = {},
  timeoutMs = 4000,
}) {
  const timestamp = Date.now();
  const ttl = Math.max(50, Math.min(60000, Math.round(Number(timeoutMs) || 4000)));
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientVersion,
    deviceId,
    sessionId,
    commandId,
    sequence,
    timestamp,
    expiresAt: timestamp + ttl,
    action,
    parameters: { ...parameters },
  };
}

/**
 * 构建设备下行 cmd 帧：
 * - V1 设备（hello 未声明 protocolVersion:2）：严格只发原版 V1 字段（数字 id + 顶层参数），不破坏旧 App；
 * - V2 设备：同时包含数字 id（V1 兼容与测试断言）、完整 V2 11 字段与平铺参数。
 */
export function buildDeviceCmdFrame({ cmd, numericId, client, commandId, sequence, timeoutMs = 4000, clientVersion = DEFAULT_CLIENT_VERSION }) {
  const v1 = buildV1CmdFrame(cmd, numericId);
  if (!supportsV2(client)) {
    return { frame: v1, isV2: false, sessionId: client.sessionId || '', expiresAt: Date.now() + timeoutMs };
  }
  const { action, ...params } = cmd;
  const v2Fields = buildV2CmdFields({
    clientVersion,
    deviceId: client.deviceId,
    sessionId: client.sessionId,
    commandId,
    sequence,
    action,
    parameters: params,
    timeoutMs,
  });
  return {
    frame: { ...v1, ...v2Fields },
    isV2: true,
    sessionId: v2Fields.sessionId,
    expiresAt: v2Fields.expiresAt,
  };
}

export function normalizeAckExecutionStatus(msg = {}) {
  if (typeof msg.executionStatus === 'string' && EXECUTION_STATUS_SET.has(msg.executionStatus)) {
    return msg.executionStatus;
  }
  return msg.ok ? 'EXECUTED' : 'FAILED';
}

export function failureResult({ code, executionStatus = 'FAILED', detail = '', extra = {} }) {
  return {
    ok: false,
    executionStatus,
    errorCode: code,
    status: code,
    detail: String(detail || ''),
    ...extra,
  };
}
