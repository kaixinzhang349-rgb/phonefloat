/**
 * pairing-broker.mjs — U4a 配对 Broker 本地协议骨架（AP-5b，隔离本地阶段）
 *
 * 安全与职责边界：
 *  - D-01：设备注册唯一权威仍是本地 configStore / deviceRegistry；Broker 只保存内存中的临时配对会话（TTL 有界）。
 *  - 一次性 pairingId + 短时随机 secret（内存仅存 SHA-256 哈希），单次消费在任何 await 前原子占位；
 *  - 设备身份绑定 deviceNonce；必须手机端明确确认（approved === true）才签发长期 deviceToken（明文只在成功当次返回，本地只存哈希）；
 *  - Relay 接入票据 relayTicket 为短时一次性票据，内存仅存哈希，验证通过瞬间同步核销；
 *  - 绝不把长期 token、secret、apiToken 放入二维码字符串、inspect 输出、日志或错误响应；
 *  - 不修改现有 6 位数字兜底码路径、不修改 MainActivity.kt、不修改正式二维码 URI。
 */
import crypto from 'node:crypto';
import { sha } from './config-store.mjs';

const cleanText = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

function timingSafeHashEq(input, expectedHex) {
  if (typeof input !== 'string' || !input) return false;
  const a = Buffer.from(sha(input), 'hex');
  const b = Buffer.from(String(expectedHex || ''), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

export function createPairingBroker({
  configStore,
  deviceRegistry,
  audit = () => {},
  now = () => Date.now(),
  ttlMs = 120_000,
  ticketTtlMs = 5 * 60_000,
  maxSecretFails = 5,
  maxTombstones = 512,
} = {}) {
  if (!configStore || !deviceRegistry) throw new Error('PairingBroker 需要 configStore 与 deviceRegistry');

  const sessions = new Map();   // pairingId -> live session（secretHash 仅存哈希）
  const tombstones = new Map(); // pairingId -> { pairingId, state, deviceId?, closedAt }（无 secret/nonce/token）
  const tickets = new Map();    // sha256(ticket) -> { role, deviceId?, controllerId, expiresAt, used, createdAt }

  const ERROR_DETAILS = {
    PAIRING_NOT_FOUND: '配对请求不存在',
    PAIRING_EXPIRED: '配对请求已过期，请重新发起配对',
    PAIRING_SECRET_MISMATCH: '配对凭证不正确',
    PAIRING_LOCKED: '凭证错误次数过多，本次配对已锁定作废',
    PAIRING_NOT_AVAILABLE: '当前配对状态不允许确认',
    DEVICE_BINDING_MISMATCH: '该配对已绑定到另一台设备，拒绝跨设备使用',
    CONFIRMATION_REQUIRED: '必须获得手机端用户明确确认授权',
    USER_REJECTED: '手机端用户取消了本次配对授权',
    PAIRING_ALREADY_CONSUMED: '配对凭证已被消费，拒绝重复使用',
    PERSIST_FAILED: '服务端配置写入失败，本次配对已作废以防重放',
  };
  const fail = (code, extra = {}) => ({ ok: false, errorCode: code, detail: ERROR_DETAILS[code] || code, ...extra });

  function moveToTombstone(id, state, deviceId = null) {
    const s = sessions.get(id);
    if (s) {
      s.secretHash = ''; // 清除内存哈希引用
      sessions.delete(id);
    }
    const tomb = { pairingId: id, state, closedAt: now() };
    if (deviceId) tomb.deviceId = deviceId;
    tombstones.delete(id);
    tombstones.set(id, tomb);
    while (tombstones.size > maxTombstones) {
      const oldest = tombstones.keys().next().value;
      tombstones.delete(oldest);
    }
    return tomb;
  }

  function lookupLive(id) {
    if (typeof id !== 'string' || !id) return { error: 'PAIRING_NOT_FOUND' };
    const s = sessions.get(id);
    if (s) {
      if (now() >= s.expiresAt) {
        moveToTombstone(id, 'EXPIRED');
        audit('pairing.expired', `pairingId=${id}`);
        return { error: 'PAIRING_EXPIRED' };
      }
      return { session: s };
    }
    if (tombstones.has(id)) {
      const t = tombstones.get(id);
      if (t.state === 'EXPIRED') return { error: 'PAIRING_EXPIRED' };
      if (t.state === 'CONSUMED') return { error: 'PAIRING_ALREADY_CONSUMED' };
      return { error: 'PAIRING_NOT_AVAILABLE', state: t.state };
    }
    return { error: 'PAIRING_NOT_FOUND' };
  }

  function createPairing({ controllerId = 'local', deviceNameHint = '', modelHint = '', ttlMs: customTtlMs } = {}) {
    const nowMs = now();
    const ttl = Math.max(1000, Math.min(600_000, Math.round(Number(customTtlMs) || ttlMs)));
    let id;
    do {
      id = 'pp_' + crypto.randomBytes(16).toString('hex');
    } while (sessions.has(id) || tombstones.has(id));

    const secret = crypto.randomBytes(24).toString('base64url');
    const ctrl = cleanText(controllerId || 'local', 64) || 'local';
    sessions.set(id, {
      pairingId: id,
      secretHash: sha(secret),
      state: 'CREATED',
      controllerId: ctrl,
      deviceName: cleanText(deviceNameHint, 24) || '我的手机',
      model: cleanText(modelHint, 60),
      platform: 'android',
      createdAt: nowMs,
      expiresAt: nowMs + ttl,
      boundDeviceNonce: null,
      failCount: 0,
      consumed: false,
    });
    audit('pairing.create', `pairingId=${id} controller=${ctrl} ttlMs=${ttl}`);
    // 返回值刻意只含配对会话字段：不含 apiToken、不含任何长期设备 token
    return { ok: true, pairingId: id, secret, expiresAt: nowMs + ttl, controllerId: ctrl };
  }

  function beginPairingOnDevice({
    pairingId,
    secret,
    deviceNonce,
    deviceName,
    model,
    platform = 'android',
  } = {}) {
    const lk = lookupLive(pairingId);
    if (!lk.session) return fail(lk.error);
    const s = lk.session;

    if (!timingSafeHashEq(secret, s.secretHash)) {
      s.failCount += 1;
      audit('pairing.secret_fail', `pairingId=${pairingId} failCount=${s.failCount}`);
      if (s.failCount >= maxSecretFails) {
        moveToTombstone(pairingId, 'LOCKED');
        return fail('PAIRING_LOCKED');
      }
      return fail('PAIRING_SECRET_MISMATCH');
    }

    if (typeof deviceNonce !== 'string' || deviceNonce.trim().length < 16 || deviceNonce.length > 128) {
      return fail('INVALID_DEVICE_NONCE', { detail: 'deviceNonce 须为 16–128 字符的随机串（用于绑定发起配对的手机身份）' });
    }
    const nonce = deviceNonce.trim();

    if (s.boundDeviceNonce !== null) {
      if (s.boundDeviceNonce !== nonce) {
        audit('pairing.nonce_mismatch', `pairingId=${pairingId}`);
        return fail('DEVICE_BINDING_MISMATCH');
      }
      return { ok: true, status: 'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt: s.expiresAt };
    }

    s.boundDeviceNonce = nonce;
    s.state = 'AWAITING_DEVICE_CONFIRM';
    if (deviceName !== undefined) s.deviceName = cleanText(deviceName, 24) || s.deviceName;
    if (model !== undefined) s.model = cleanText(model, 60);
    s.platform = cleanText(platform, 20) || 'android';
    audit('pairing.begin', `pairingId=${pairingId} boundNonce=1`);
    return { ok: true, status: 'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt: s.expiresAt };
  }

  async function confirmPairingOnDevice({ pairingId, deviceNonce, approved } = {}) {
    // 注意：从 lookupLive 到 consumed 占位之间没有任何 await，保证单线程事件循环内原子单次消费。
    const lk = lookupLive(pairingId);
    if (!lk.session) return fail(lk.error);
    const s = lk.session;

    if (s.consumed) return fail('PAIRING_ALREADY_CONSUMED');
    if (s.state !== 'AWAITING_DEVICE_CONFIRM' || s.boundDeviceNonce === null) {
      return fail('PAIRING_NOT_AVAILABLE', { detail: '手机尚未完成 beginPairingOnDevice 绑定步骤' });
    }
    if (typeof deviceNonce !== 'string' || deviceNonce.trim() !== s.boundDeviceNonce) {
      return fail('DEVICE_BINDING_MISMATCH');
    }

    if (approved === false) {
      moveToTombstone(pairingId, 'REJECTED');
      audit('pairing.user_rejected', `pairingId=${pairingId}`);
      return fail('USER_REJECTED');
    }
    if (approved !== true) {
      return fail('CONFIRMATION_REQUIRED');
    }

    // —— 原子消费占位（同步执行，先占墓碑再落盘 IO） ——
    s.consumed = true;
    const ctrl = s.controllerId;
    const name = s.deviceName;
    const model = s.model;
    const platform = s.platform;
    moveToTombstone(pairingId, 'CONSUMED');

    const deviceToken = 'pfd_' + crypto.randomBytes(24).toString('hex');
    const rec = deviceRegistry.addDevice({
      name,
      model,
      platform,
      tokenHash: sha(deviceToken),
    });
    tombstones.get(pairingId).deviceId = rec.id;

    const saved = await configStore.save();
    if (!saved) {
      deviceRegistry.remove(rec.id);
      delete tombstones.get(pairingId).deviceId;
      audit('pairing.persist_failed', `pairingId=${pairingId}`);
      return fail('PERSIST_FAILED');
    }

    const rt = issueTicketInternal('device', { deviceId: rec.id, controllerId: ctrl });
    audit('pairing.confirmed', `pairingId=${pairingId} deviceId=${rec.id}`);

    return {
      ok: true,
      pairingId,
      deviceId: rec.id,
      token: deviceToken, // 明文仅此一次在配对成功响应中下发给发起手机
      deviceName: rec.name,
      relayTicket: rt.ticket,
      relayTicketExpiresAt: rt.expiresAt,
      controllerId: ctrl,
    };
  }

  function issueTicketInternal(role, binding, customTtlMs) {
    const nowMs = now();
    const ttl = Math.max(1000, Math.min(30 * 60_000, Math.round(Number(customTtlMs) || ticketTtlMs)));
    let ticket;
    do {
      ticket = 'rt_' + crypto.randomBytes(16).toString('hex');
    } while (tickets.has(sha(ticket)));
    tickets.set(sha(ticket), {
      role,
      ...(binding.deviceId ? { deviceId: binding.deviceId } : {}),
      controllerId: String(binding.controllerId || 'local'),
      expiresAt: nowMs + ttl,
      used: false,
      createdAt: nowMs,
    });
    return { ticket, expiresAt: nowMs + ttl };
  }

  function issueControllerTicket({ controllerId = 'local', ttlMs: customTtlMs } = {}) {
    const ctrl = cleanText(controllerId, 64);
    if (!ctrl) return fail('INVALID_CONTROLLER_ID', { detail: 'controllerId 不能为空' });
    const rt = issueTicketInternal('controller', { controllerId: ctrl }, customTtlMs);
    return { ok: true, relayTicket: rt.ticket, expiresAt: rt.expiresAt, controllerId: ctrl, role: 'controller' };
  }

  /** Relay verifyAuth 直接可注入的核销回调：{ ok, role, deviceId?, controllerId, errorCode? } */
  function verifyRelayTicket({ credential, role, deviceId, controllerId } = {}) {
    if (typeof credential !== 'string' || !credential) {
      return { ok: false, errorCode: 'INVALID_CREDENTIAL', detail: '缺少 Relay 接入票据' };
    }
    const t = tickets.get(sha(credential));
    if (!t) return { ok: false, errorCode: 'INVALID_CREDENTIAL', detail: 'Relay 票据无效' };
    if (t.used) return { ok: false, errorCode: 'CREDENTIAL_REUSED', detail: 'Relay 票据已使用，请重新获取一次性票据' };
    if (now() >= t.expiresAt) return { ok: false, errorCode: 'CREDENTIAL_EXPIRED', detail: 'Relay 票据已过期' };
    if (role !== t.role) return { ok: false, errorCode: 'ROLE_MISMATCH', detail: '票据角色与请求角色不符' };

    if (t.role === 'device') {
      if (deviceId !== undefined && deviceId !== null && deviceId !== '' && String(deviceId) !== t.deviceId) {
        return { ok: false, errorCode: 'IDENTITY_MISMATCH', detail: '票据绑定设备与声明 deviceId 不一致' };
      }
      if (controllerId !== undefined && controllerId !== null && controllerId !== '' && String(controllerId) !== t.controllerId) {
        return { ok: false, errorCode: 'IDENTITY_MISMATCH', detail: '票据绑定控制器与声明 controllerId 不一致' };
      }
    } else if (t.role === 'controller') {
      if (controllerId !== undefined && controllerId !== null && controllerId !== '' && String(controllerId) !== t.controllerId) {
        return { ok: false, errorCode: 'IDENTITY_MISMATCH', detail: '声明 controllerId 与票据绑定身份不一致' };
      }
    }

    t.used = true; // 同步单次核销（只在校验全部通过后消费，错角色/错身份的失败尝试不烧掉合法票据）
    audit('pairing.ticket_used', `role=${t.role} device=${t.deviceId || '-'} controller=${t.controllerId}`);
    return t.role === 'device'
      ? { ok: true, role: 'device', deviceId: t.deviceId, controllerId: t.controllerId }
      : { ok: true, role: 'controller', controllerId: t.controllerId };
  }

  function sweep() {
    const nowMs = now();
    let removed = 0;
    for (const [id, s] of Array.from(sessions.entries())) {
      if (nowMs >= s.expiresAt) {
        moveToTombstone(id, 'EXPIRED');
        removed += 1;
      }
    }
    for (const [h, t] of Array.from(tickets.entries())) {
      if (t.used || nowMs >= t.expiresAt) tickets.delete(h);
    }
    return removed;
  }

  function inspectPairing(pairingId) {
    lookupLive(pairingId); // 触发懒过期
    const s = sessions.get(pairingId);
    if (s) {
      return { pairingId, state: s.state, createdAt: s.createdAt, expiresAt: s.expiresAt, bound: Boolean(s.boundDeviceNonce), failCount: s.failCount };
    }
    const t = tombstones.get(pairingId);
    if (t) return { pairingId, state: t.state, closedAt: t.closedAt, ...(t.deviceId ? { deviceId: t.deviceId } : {}) };
    return null;
  }

  function stats() {
    sweep();
    let unusedTickets = 0;
    for (const t of tickets.values()) if (!t.used && now() < t.expiresAt) unusedTickets += 1;
    return {
      activeSessions: sessions.size,
      tombstoneCount: tombstones.size,
      consumedTombstones: Array.from(tombstones.values()).filter((t) => t.state === 'CONSUMED').length,
      unusedTickets,
    };
  }

  return {
    createPairing,
    beginPairingOnDevice,
    confirmPairingOnDevice,
    issueControllerTicket,
    verifyRelayTicket,
    inspectPairing,
    sweep,
    stats,
  };
}
