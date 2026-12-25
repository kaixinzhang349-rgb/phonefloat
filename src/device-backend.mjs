/**
 * device-backend.mjs — 在线手机（App WebSocket）后端的消息下发封装
 * 由 Command Manager 统一调度路由与 pending；本模块只负责构造帧并写入目标 socket。
 */
import { buildDeviceCmdFrame, DEFAULT_CLIENT_VERSION } from './protocol-v2.mjs';

export function createDeviceBackend({ clientVersion = DEFAULT_CLIENT_VERSION } = {}) {
  function buildAndSend(client, { cmd, numericId, commandId, sequence, timeoutMs }) {
    if (!client || client.closed) return { sent: false };
    const built = buildDeviceCmdFrame({
      cmd,
      numericId,
      client,
      commandId,
      sequence,
      timeoutMs,
      clientVersion: client.clientVersion || clientVersion,
    });
    const sent = client.sendJson(built.frame);
    return { sent, isV2: built.isV2, sessionId: built.sessionId, expiresAt: built.expiresAt };
  }

  return { buildAndSend };
}
