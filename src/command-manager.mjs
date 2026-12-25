/**
 * command-manager.mjs — 统一指令队列与回执关联（Protocol V2 核心 + V1 兼容）
 * 规则：
 *  - 每条下发指令有唯一 commandId 与数字 id（V1 兼容）；
 *  - 超时/断连/写失败的已投递指令一律标记 UNKNOWN（或 OFFLINE 未投递），绝不自动重发；
 *  - ACK 必须核对 deviceId、当前 socket 引用、sessionId 与 commandId（若 V2 提供），冒名 ACK 忽略；
 *  - 锁定目标离线直接返回 OFFLINE，不静默落到 Mock 或 ADB 或其它手机（D-04）。
 */
import crypto from 'node:crypto';
import { normalizeCmdV1 } from './protocol-v1.mjs';
import { failureResult, normalizeAckExecutionStatus, TERMINAL_STATUSES } from './protocol-v2.mjs';

export function createCommandManager({
  resolveRoute,
  getTargetMaxVolume,
  deviceBackend,
  mockBackend,
  adbBackend,
  audit = () => {},
  defaultTimeoutMs = 4000,
} = {}) {
  const pendingByCmdId = new Map();
  const pendingByNumId = new Map();
  let cmdSeq = 0;
  let sequenceCounter = 0;

  function cleanup(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    pendingByCmdId.delete(entry.commandId);
    if (pendingByNumId.get(entry.numericId) === entry) pendingByNumId.delete(entry.numericId);
  }

  function sendPendingDevice({ client, deviceId, cmd, commandId, timeoutMs }) {
    const numericId = ++cmdSeq;
    const sequence = ++sequenceCounter;

    return new Promise((resolve) => {
      const entry = {
        commandId,
        numericId,
        deviceId,
        client,
        cmd,
        sessionId: client.sessionId || '',
        isV2: client.protocolVersion === 2,
        state: 'CREATED',
        timer: null,
        resolve,
      };
      pendingByCmdId.set(commandId, entry);
      pendingByNumId.set(numericId, entry);

      entry.timer = setTimeout(() => {
        if (!pendingByCmdId.has(entry.commandId)) return;
        cleanup(entry);
        entry.resolve(failureResult({
          code: 'ACK_TIMEOUT',
          executionStatus: 'UNKNOWN',
          detail: '设备响应超时，执行结果未知（未自动重发）',
          extra: { commandId, deviceId, cmd },
        }));
      }, timeoutMs);
      entry.timer.unref?.();

      entry.state = 'SENT';
      const r = deviceBackend.buildAndSend(client, { cmd, numericId, commandId, sequence, timeoutMs });
      entry.sessionId = r.sessionId || entry.sessionId;
      entry.isV2 = Boolean(r.isV2);
      if (!r.sent) {
        if (pendingByCmdId.has(entry.commandId)) {
          cleanup(entry);
          entry.resolve(failureResult({
            code: 'SEND_FAILED',
            executionStatus: 'UNKNOWN',
            detail: '指令写入连接失败，结果未知（未自动重发）',
            extra: { commandId, deviceId, cmd },
          }));
        }
      }
    });
  }

  async function execute({ rawAction, payload = {}, source = 'web', targetDeviceId, timeoutMs } = {}) {
    const commandId = crypto.randomUUID();
    const route = resolveRoute(targetDeviceId);

    const maxVol = route.deviceId
      ? getTargetMaxVolume(route.deviceId)
      : (route.kind === 'adb' ? adbBackend.state.maxVolume : mockBackend.getState().maxVolume);
    const cmd = normalizeCmdV1({ ...payload, action: rawAction }, maxVol);
    if (!cmd) {
      return failureResult({
        code: 'UNSUPPORTED',
        detail: '不支持的动作：' + String(rawAction || ''),
        extra: { commandId },
      });
    }

    const timeout = Math.max(50, Math.min(60000, Math.round(Number(timeoutMs) || defaultTimeoutMs)));

    const tag = (obj) => ({ ...obj, routeKind: route.kind, targetDeviceId: route.deviceId || null });

    if (route.kind === 'offline') {
      return tag(failureResult({
        code: 'OFFLINE',
        detail: '目标设备离线',
        extra: { commandId, deviceId: route.deviceId, cmd },
      }));
    }

    if (route.kind === 'mock') {
      const r = mockBackend.execute(cmd);
      return tag({
        ok: Boolean(r.ok),
        detail: r.detail || 'mock',
        simulated: true,
        executionStatus: r.ok ? 'EXECUTED' : 'FAILED',
        commandId,
        cmd,
      });
    }

    if (route.kind === 'adb') {
      const r = await adbBackend.execute(cmd);
      if (!r.ok) {
        return tag(failureResult({ code: 'EXEC_FAILED', detail: r.detail || 'ADB 执行失败', extra: { commandId, cmd } }));
      }
      return tag({ ok: true, detail: r.detail || '', executionStatus: 'EXECUTED', commandId, cmd });
    }

    // route.kind === 'device'
    const res = await sendPendingDevice({
      client: route.client,
      deviceId: route.deviceId,
      cmd,
      commandId,
      timeoutMs: timeout,
    });
    return tag({ ...res, cmd: res.cmd || cmd, commandId: res.commandId || commandId });
  }

  function handleDeviceAck(client, msg) {
    let entry = null;
    if (typeof msg.commandId === 'string' && msg.commandId) {
      entry = pendingByCmdId.get(msg.commandId) || null;
    } else if (typeof msg.id === 'number') {
      entry = pendingByNumId.get(msg.id) || null;
    }
    if (!entry) return false;

    // 来源设备与当前 socket 对象引用双重核对（S-07）
    if (entry.deviceId !== client.deviceId || entry.client !== client) {
      audit('ack.rejected_source', `pendingDevice=${entry.deviceId} fromDevice=${client.deviceId || 'unknown'}`);
      return false;
    }

    if (entry.isV2) {
      if (msg.sessionId !== undefined && msg.sessionId !== null && String(msg.sessionId) !== String(entry.sessionId)) {
        audit('ack.rejected_session', `commandId=${entry.commandId}`);
        return false;
      }
      if (msg.commandId !== undefined && String(msg.commandId) !== entry.commandId) {
        audit('ack.rejected_command_id', `expected=${entry.commandId}`);
        return false;
      }
    }

    const status = normalizeAckExecutionStatus(msg);
    if (!TERMINAL_STATUSES.has(status)) {
      // RECEIVED 等中间进度状态：不结束等待，继续等终态回执
      entry.state = status;
      return true;
    }

    cleanup(entry);
    const detail = String(msg.detail || '');
    if (status === 'EXECUTED') {
      entry.resolve({
        ok: true,
        executionStatus: 'EXECUTED',
        detail,
        commandId: entry.commandId,
        cmd: entry.cmd,
        deviceId: entry.deviceId,
      });
      return true;
    }

    const code = (typeof msg.errorCode === 'string' && msg.errorCode)
      ? msg.errorCode
      : (status === 'EXPIRED' ? 'EXPIRED' : status === 'UNKNOWN' ? 'UNKNOWN' : 'EXEC_FAILED');
    const fallbackDetail = status === 'EXPIRED'
      ? '指令已过期未执行'
      : (status === 'UNKNOWN' ? '设备报告执行结果未知' : '设备执行失败');

    entry.resolve(failureResult({
      code,
      executionStatus: status,
      detail: detail || fallbackDetail,
      extra: { commandId: entry.commandId, cmd: entry.cmd, deviceId: entry.deviceId },
    }));
    return true;
  }

  function failClientPending(client, reasonDetail) {
    for (const entry of Array.from(pendingByCmdId.values())) {
      if (entry.client !== client) continue; // 只清理精确属于该 socket 的在途指令，绝不误伤新连接
      cleanup(entry);
      entry.resolve(failureResult({
        code: 'DISCONNECTED',
        executionStatus: 'UNKNOWN',
        detail: reasonDetail || '设备连接已断开，在途指令结果未知（未自动重发）',
        extra: { commandId: entry.commandId, cmd: entry.cmd, deviceId: entry.deviceId },
      }));
    }
  }

  return {
    execute,
    handleDeviceAck,
    failClientPending,
    get pendingCount() { return pendingByCmdId.size; },
  };
}
