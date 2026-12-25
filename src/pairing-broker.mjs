/**
 * pairing-broker.mjs — U4a Pairing Broker（AP-6a F01 完整实施版）
 *
 * 安全与职责边界（严格对齐 AP-6a v3 提案 §四、§十二 F01）：
 *  - 设备注册唯一持久权威仍是本地 configStore / deviceRegistry；Broker 只保存内存中的临时配对会话与短时票据。
 *  - pairingId（pp_ + 32 hex = 35 字符）与短时 secret（24B base64url = 32 字符，仅存 SHA-256 哈希）；
 *  - begin/confirm 均强制校验 secret 并共享 failCount（防爆破防枚举），deviceNonce 原始字符串白名单校验、绝不 trim；
 *  - tokenDeliveryMode 默认 'ecdh-envelope'（正式 HTTP 层固定使用）：confirm 成功返回固定 8 键、只含加密信封不含明文 token/relayTicket，
 *    支持 30s 窗口内最多 2 次同密文幂等重取（墓碑仅保存哈希与密文，窗口到期或设备撤销即清除）；
 *    'plain-https' 仅供显式声明的模块单测兼容使用；
 *  - sealTokenEnvelope：P-256 ECDH + RFC5869 HKDF-SHA256（info 完整 35B）+ AES-256-GCM（AAD 用 0x7C 单字节竖线），完整 UTF-8 绝不截断；
 *  - issueDeviceTicket 内部返回固定 5 键（不含 role/relayUrl）；isDeviceAllowed 仅作用于 device 角色票据，绝不误伤 controller 票据；
 *  - 本模块零第三方 npm 依赖，不打印/审计任何明文 secret、deviceNonce、token 或票据。
 */
import crypto from 'node:crypto';
import { sha } from './config-store.mjs';

function cleanText(v, max) {
  const s = String(v == null ? '' : v);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 32 && code !== 127) out += s[i];
  }
  return out.trim().slice(0, max);
}

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const CTL_ID_RE = /^ctl_[0-9a-f]{32}$/;
const PUBKEY_B64_RE = /^[A-Za-z0-9_-]{87}$/;
export const TOKEN_ENVELOPE_ALG = 'ECDH-P256-HKDF-SHA256-A256GCM';
const HKDF_INFO_TEXT = 'phonefloat-broker-token-envelope-v1'; // UTF-8 精确 35 字节

function timingSafeHashEq(input, expectedHex) {
  if (typeof input !== 'string' || !input) return false;
  const a = Buffer.from(sha(input), 'hex');
  const b = Buffer.from(String(expectedHex || ''), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function isStrictValidControllerId(id) {
  return typeof id === 'string' && CTL_ID_RE.test(id);
}

/** 校验 65B SEC1 未压缩 P-256 公钥（0x04 前缀 + 在曲线上），返回规范编码与 hex，不合法返回 null */
function validateP256PublicKeyB64(clientPubKeyB64url) {
  if (typeof clientPubKeyB64url !== 'string' || !PUBKEY_B64_RE.test(clientPubKeyB64url)) return null;
  let buf;
  try { buf = Buffer.from(clientPubKeyB64url, 'base64url'); } catch { return null; }
  if (!buf || buf.length !== 65 || buf[0] !== 0x04) return null;
  try {
    const probe = crypto.createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(buf); // 非曲线点会抛错
  } catch {
    return null;
  }
  return { buf, hex: buf.toString('hex'), b64: buf.toString('base64url') };
}

/**
 * ECDH-P256 + HKDF-SHA256 + AES-256-GCM 纯函数封装（固定 6 密码学字段，不含 expiresAt）。
 * 关键铁律：pairingId 与 deviceNonce 一律直接取完整字符串的 UTF-8 字节，绝不 slice/substring。
 */
export function sealTokenEnvelope({
  tokenPlain,
  clientPubKeyB64url,
  pairingId,
  deviceNonce,
  ephPrivKeyBytes = null,
  ivBytes = null,
} = {}) {
  if (typeof tokenPlain !== 'string' || !tokenPlain) throw new Error('sealTokenEnvelope 需要非空 tokenPlain 字符串');
  if (typeof pairingId !== 'string' || !pairingId || typeof deviceNonce !== 'string' || !deviceNonce) {
    throw new Error('sealTokenEnvelope 需要非空 pairingId 与 deviceNonce');
  }
  const pk = validateP256PublicKeyB64(clientPubKeyB64url);
  if (!pk) throw new Error('INVALID_CLIENT_PUBKEY');

  const eph = crypto.createECDH('prime256v1');
  if (ephPrivKeyBytes !== null && ephPrivKeyBytes !== undefined) {
    const pb = Buffer.from(ephPrivKeyBytes);
    if (pb.length !== 32) throw new Error('ephPrivKeyBytes 必须为 32 字节');
    eph.setPrivateKey(pb);
  } else {
    eph.generateKeys();
  }

  const rawIkm = eph.computeSecret(pk.buf);
  const ikm = rawIkm.length >= 32 ? rawIkm.subarray(0, 32) : Buffer.concat([Buffer.alloc(32 - rawIkm.length, 0), rawIkm]);

  const pairIdBytes = Buffer.from(pairingId, 'utf8');
  const nonceBytes = Buffer.from(deviceNonce, 'utf8');
  // salt 输入 = pairingIdBytes + 0x3A(':') + 完整 nonceBytes（向量 35+1+54 = 90 字节）
  const saltInput = Buffer.concat([pairIdBytes, Buffer.from([0x3a]), nonceBytes]);
  const salt = crypto.createHash('sha256').update(saltInput).digest();
  const info = Buffer.from(HKDF_INFO_TEXT, 'utf8'); // 完整 35 字节，不截断
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));

  const iv = ivBytes !== null && ivBytes !== undefined ? Buffer.from(ivBytes) : crypto.randomBytes(12);
  if (iv.length !== 12) throw new Error('ivBytes 必须为 12 字节');

  // AAD = pairingIdBytes + 0x7C('|'，不含反斜杠 0x5C) + 完整 nonceBytes（向量 90 字节）
  const aad = Buffer.concat([pairIdBytes, Buffer.from([0x7c]), nonceBytes]);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(tokenPlain, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: TOKEN_ENVELOPE_ALG,
    ephPubKey: eph.getPublicKey().toString('base64url'),
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: tag.toString('base64url'),
  };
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
  defaultControllerId = 'local',
  strictControllerBinding = false,
  tokenDeliveryMode = 'ecdh-envelope',
  maxActiveSessions = 256,
  maxTickets = 2048,
  isDeviceAllowed = null,
} = {}) {
  if (!configStore || !deviceRegistry) throw new Error('PairingBroker 需要 configStore 与 deviceRegistry');
  if (tokenDeliveryMode !== 'ecdh-envelope' && tokenDeliveryMode !== 'plain-https') {
    throw new Error('tokenDeliveryMode 仅允许 ecdh-envelope 或 plain-https');
  }

  let defaultCtrl;
  if (strictControllerBinding) {
    if (!isStrictValidControllerId(defaultControllerId)) {
      throw new Error('strictControllerBinding=true 时 defaultControllerId 必须匹配 ^ctl_[0-9a-f]{32}$（36 字符）');
    }
    defaultCtrl = defaultControllerId;
  } else {
    defaultCtrl = cleanText(defaultControllerId || 'local', 64) || 'local';
  }

  const allowDeviceFn = typeof isDeviceAllowed === 'function'
    ? isDeviceAllowed
    : (id) => Boolean(deviceRegistry.findById(id));

  function safeIsDeviceAllowed(id) {
    try { return Boolean(allowDeviceFn(id)); } catch { return false; }
  }

  const sessions = new Map();   // pairingId -> live session（secretHash 仅存哈希）
  const tombstones = new Map(); // pairingId -> 脱敏终态记录（claim 字段仅在 30s 窗口内暂存）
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
    INVALID_DEVICE_NONCE: 'deviceNonce 格式不合法（须为 16–128 个字母、数字、- 或 _ 字符）',
    INVALID_CLIENT_PUBKEY: 'clientPubKey 不合法（须为 65 字节未压缩 P-256 曲线点）',
    INVALID_CONTROLLER_ID: 'controllerId 不合法或未绑定本控制器身份',
    DEVICE_NOT_FOUND: '目标设备不存在或不可用',
    DEVICE_REVOKED: '目标设备已被撤销或移除',
    PAIRING_CAPACITY: '配对会话数量已达容量上限，请稍后重试',
    TICKET_CAPACITY: 'Relay 票据数量已达容量上限，请稍后重试',
  };
  const fail = (code, extra = {}) => ({ ok: false, errorCode: code, detail: ERROR_DETAILS[code] || '请求被拒绝', ...extra });

  function clearTombClaim(t) {
    if (!t) return;
    delete t.claimEnvelope;
    delete t.claimSecretHash;
    delete t.claimNonceHash;
    delete t.claimWindowExpiresAt;
    delete t.claimRetries;
    delete t.claimDeviceName;
    delete t.claimControllerId;
  }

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

  function checkSecretOnSession(pairingId, s, secret, auditKind) {
    if (!timingSafeHashEq(secret, s.secretHash)) {
      s.failCount += 1;
      audit(auditKind, `pairingId=${pairingId} failCount=${s.failCount}`);
      if (s.failCount >= maxSecretFails) {
        moveToTombstone(pairingId, 'LOCKED');
        return fail('PAIRING_LOCKED');
      }
      return fail('PAIRING_SECRET_MISMATCH');
    }
    return null;
  }

  function createPairing({ controllerId = undefined, deviceNameHint = '', modelHint = '', ttlMs: customTtlMs } = {}) {
    // 先清理已过期会话腾容量
    const nowMs0 = now();
    for (const [id, s] of Array.from(sessions.entries())) {
      if (nowMs0 >= s.expiresAt) moveToTombstone(id, 'EXPIRED');
    }
    if (sessions.size >= maxActiveSessions) return fail('PAIRING_CAPACITY');

    const rawCtrl = controllerId === undefined ? defaultCtrl : controllerId;
    let ctrl;
    if (strictControllerBinding) {
      if (rawCtrl !== defaultCtrl || !isStrictValidControllerId(rawCtrl)) return fail('INVALID_CONTROLLER_ID');
      ctrl = rawCtrl;
    } else {
      ctrl = cleanText(rawCtrl || defaultCtrl, 64) || defaultCtrl;
    }

    const nowMs = now();
    const ttl = Math.max(1000, Math.min(600_000, Math.round(Number(customTtlMs) || ttlMs)));
    let id;
    do {
      id = 'pp_' + crypto.randomBytes(16).toString('hex');
    } while (sessions.has(id) || tombstones.has(id));

    const secret = crypto.randomBytes(24).toString('base64url');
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
      boundClientPubKeyHex: null,
      boundClientPubKeyB64: null,
      failCount: 0,
      consumed: false,
    });
    audit('pairing.create', `pairingId=${id} controller=${ctrl} ttlMs=${ttl}`);
    return { ok: true, pairingId: id, secret, expiresAt: nowMs + ttl, controllerId: ctrl };
  }

  function beginPairingOnDevice({
    pairingId,
    secret,
    deviceNonce,
    deviceName,
    model,
    platform = 'android',
    clientPubKey,
  } = {}) {
    const lk = lookupLive(pairingId);
    if (!lk.session) return fail(lk.error);
    const s = lk.session;

    // 1) 先验 secret（共享 failCount），未通过 secret 不泄露 nonce/pubkey 校验结果
    const secFail = checkSecretOnSession(pairingId, s, secret, 'pairing.secret_fail');
    if (secFail) return secFail;

    // 2) 原始字符串正则白名单校验，绝不 trim
    if (typeof deviceNonce !== 'string' || !NONCE_RE.test(deviceNonce)) {
      return fail('INVALID_DEVICE_NONCE');
    }
    const nonce = deviceNonce;

    // 3) 信封模式强制 clientPubKey（65B P-256 未压缩点且在曲线上）
    let pk = null;
    if (tokenDeliveryMode === 'ecdh-envelope') {
      pk = validateP256PublicKeyB64(clientPubKey);
      if (!pk) return fail('INVALID_CLIENT_PUBKEY');
    } else if (clientPubKey !== undefined && clientPubKey !== null && clientPubKey !== '') {
      pk = validateP256PublicKeyB64(clientPubKey);
      if (!pk) return fail('INVALID_CLIENT_PUBKEY');
    }

    if (s.boundDeviceNonce !== null) {
      if (s.boundDeviceNonce !== nonce) {
        audit('pairing.nonce_mismatch', `pairingId=${pairingId}`);
        return fail('DEVICE_BINDING_MISMATCH');
      }
      if (s.boundClientPubKeyHex !== null && (!pk || s.boundClientPubKeyHex !== pk.hex)) {
        audit('pairing.pubkey_mismatch', `pairingId=${pairingId}`);
        return fail('DEVICE_BINDING_MISMATCH');
      }
      return { ok: true, status: 'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt: s.expiresAt };
    }

    s.boundDeviceNonce = nonce;
    if (pk) {
      s.boundClientPubKeyHex = pk.hex;
      s.boundClientPubKeyB64 = pk.b64;
    }
    s.state = 'AWAITING_DEVICE_CONFIRM';
    if (deviceName !== undefined) s.deviceName = cleanText(deviceName, 24) || s.deviceName;
    if (model !== undefined) s.model = cleanText(model, 60);
    s.platform = cleanText(platform, 20) || 'android';
    audit('pairing.begin', `pairingId=${pairingId} boundNonce=1`);
    return { ok: true, status: 'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt: s.expiresAt };
  }

  async function confirmPairingOnDevice({ pairingId, secret, deviceNonce, approved } = {}) {
    // 从 lookupLive 到 consumed 占位之间没有任何 await，保证单线程事件循环内原子单次消费。
    const lk = lookupLive(pairingId);

    if (!lk.session) {
      // 墓碑分支：信封模式 30s 窗口内允许同 secret + 同 nonce 最多 2 次同密文重取
      const t = tombstones.get(pairingId);
      if (lk.error === 'PAIRING_ALREADY_CONSUMED' && t && t.claimEnvelope) {
        if (now() >= t.claimWindowExpiresAt) {
          clearTombClaim(t);
          return fail('PAIRING_ALREADY_CONSUMED');
        }
        const secretOk = timingSafeHashEq(secret, t.claimSecretHash);
        const nonceOk = typeof deviceNonce === 'string' && NONCE_RE.test(deviceNonce) && timingSafeHashEq(deviceNonce, t.claimNonceHash);
        if (t.claimRetries < 2 && secretOk && nonceOk) {
          t.claimRetries += 1;
          audit('pairing.envelope_reclaim', `pairingId=${pairingId} retries=${t.claimRetries}`);
          return {
            ok: true,
            pairingId,
            deviceId: t.deviceId,
            deviceName: t.claimDeviceName || '我的手机',
            controllerId: t.claimControllerId || defaultCtrl,
            tokenEnvelope: t.claimEnvelope,
            claimWindowExpiresAt: t.claimWindowExpiresAt,
            reusedEnvelope: true,
          };
        }
      }
      return fail(lk.error);
    }

    const s = lk.session;

    // confirm 同样强制 secret 校验并与 begin 共享 failCount（先验 secret 再报状态错误）
    const secFail = checkSecretOnSession(pairingId, s, secret, 'pairing.confirm_secret_fail');
    if (secFail) return secFail;

    if (s.consumed) return fail('PAIRING_ALREADY_CONSUMED');
    if (s.state !== 'AWAITING_DEVICE_CONFIRM' || s.boundDeviceNonce === null) {
      return fail('PAIRING_NOT_AVAILABLE', { detail: '手机尚未完成 beginPairingOnDevice 绑定步骤' });
    }
    if (typeof deviceNonce !== 'string' || deviceNonce !== s.boundDeviceNonce) {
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
    const secretHashBefore = s.secretHash;
    const clientPubKeyB64 = s.boundClientPubKeyB64;
    const ctrl = s.controllerId;
    const name = s.deviceName;
    const model = s.model;
    const platform = s.platform;
    const tomb = moveToTombstone(pairingId, 'CONSUMED');

    const deviceToken = 'pfd_' + crypto.randomBytes(24).toString('hex');
    const rec = deviceRegistry.addDevice({
      name,
      model,
      platform,
      tokenHash: sha(deviceToken),
    });
    tomb.deviceId = rec.id;

    // configStore.save() 正常返回 Promise<boolean>；防御其实现/故障钩子 reject（抛异常）的情况同样走 PERSIST_FAILED 回滚
    const saved = await configStore.save().catch(() => false);
    if (!saved) {
      deviceRegistry.remove(rec.id);
      delete tomb.deviceId;
      audit('pairing.persist_failed', `pairingId=${pairingId}`);
      return fail('PERSIST_FAILED');
    }

    audit('pairing.confirmed', `pairingId=${pairingId} deviceId=${rec.id} mode=${tokenDeliveryMode}`);

    if (tokenDeliveryMode === 'plain-https') {
      const rt = issueTicketInternal('device', { deviceId: rec.id, controllerId: ctrl });
      return {
        ok: true,
        pairingId,
        deviceId: rec.id,
        token: deviceToken,
        deviceName: rec.name,
        relayTicket: rt.ticket,
        relayTicketExpiresAt: rt.expiresAt,
        controllerId: ctrl,
      };
    }

    // ecdh-envelope 正式模式：只下发加密信封，绝不含明文 token 或初始 relayTicket
    const envelopeCore = sealTokenEnvelope({
      tokenPlain: deviceToken,
      clientPubKeyB64url: clientPubKeyB64,
      pairingId,
      deviceNonce,
    });
    const claimWindowExpiresAt = now() + 30_000;
    const tokenEnvelope = { ...envelopeCore, expiresAt: claimWindowExpiresAt };

    tomb.claimEnvelope = tokenEnvelope;
    tomb.claimSecretHash = secretHashBefore;
    tomb.claimNonceHash = sha(deviceNonce);
    tomb.claimWindowExpiresAt = claimWindowExpiresAt;
    tomb.claimRetries = 0;
    tomb.claimDeviceName = rec.name;
    tomb.claimControllerId = ctrl;

    return {
      ok: true,
      pairingId,
      deviceId: rec.id,
      deviceName: rec.name,
      controllerId: ctrl,
      tokenEnvelope,
      claimWindowExpiresAt,
      reusedEnvelope: false,
    };
  }

  function pruneTickets() {
    // 容量预清理只移除已过期票据；已核销但未过 TTL 的票据必须保留在表中，
    // 否则重放已用票据会因查不到记录而返回 INVALID_CREDENTIAL 而非精确的 CREDENTIAL_REUSED。
    const nowMs = now();
    for (const [h, t] of Array.from(tickets.entries())) {
      if (nowMs >= t.expiresAt) tickets.delete(h);
    }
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
      controllerId: String(binding.controllerId || defaultCtrl),
      expiresAt: nowMs + ttl,
      used: false,
      createdAt: nowMs,
    });
    return { ticket, expiresAt: nowMs + ttl };
  }

  /** 设备票据签发（内部模块返回值固定 5 键，不含 role/relayUrl；HTTP R1 由控制器显式映射 6 键） */
  function issueDeviceTicket({ deviceId, ttlMs: customTtlMs } = {}) {
    if (typeof deviceId !== 'string' || !deviceId || !deviceRegistry.findById(deviceId) || !safeIsDeviceAllowed(deviceId)) {
      return fail('DEVICE_NOT_FOUND');
    }
    pruneTickets();
    if (tickets.size >= maxTickets) return fail('TICKET_CAPACITY');
    const rt = issueTicketInternal('device', { deviceId, controllerId: defaultCtrl }, customTtlMs);
    audit('pairing.device_ticket_issued', `deviceId=${deviceId} controllerId=${defaultCtrl}`);
    return { ok: true, deviceId, controllerId: defaultCtrl, relayTicket: rt.ticket, expiresAt: rt.expiresAt };
  }

  function issueControllerTicket({ controllerId = defaultCtrl, ttlMs: customTtlMs } = {}) {
    const requested = controllerId === undefined ? defaultCtrl : controllerId;
    if (strictControllerBinding && requested !== defaultCtrl) return fail('INVALID_CONTROLLER_ID');
    const ctrl = cleanText(requested, 64);
    if (!ctrl) return fail('INVALID_CONTROLLER_ID', { detail: 'controllerId 不能为空' });
    pruneTickets();
    if (tickets.size >= maxTickets) return fail('TICKET_CAPACITY');
    const rt = issueTicketInternal('controller', { controllerId: ctrl }, customTtlMs);
    return { ok: true, relayTicket: rt.ticket, expiresAt: rt.expiresAt, controllerId: ctrl, role: 'controller' };
  }

  /** 清理指定设备的未用设备票据与该设备墓碑上的重取信封（绝不动 controller 角色票据） */
  function revokeDeviceTickets(deviceId) {
    let removedCount = 0;
    if (typeof deviceId === 'string' && deviceId) {
      for (const [h, t] of Array.from(tickets.entries())) {
        if (t.role === 'device' && t.deviceId === deviceId && !t.used) {
          tickets.delete(h);
          removedCount += 1;
        }
      }
      for (const t of tombstones.values()) {
        if (t.deviceId === deviceId && t.claimEnvelope) clearTombClaim(t);
      }
    }
    audit('pairing.revoke_tickets', `removedCount=${removedCount}`);
    return { removedCount };
  }

  /** Relay verifyAuth 直接可注入的核销回调（同步原子核销，isDeviceAllowed 仅查 device 角色） */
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
      // 仅设备角色复核设备存活/撤销状态；false 时拒绝且不烧票
      if (!safeIsDeviceAllowed(t.deviceId)) {
        return { ok: false, errorCode: 'DEVICE_REVOKED', detail: '设备已被撤销或移除' };
      }
    } else if (t.role === 'controller') {
      if (controllerId !== undefined && controllerId !== null && controllerId !== '' && String(controllerId) !== t.controllerId) {
        return { ok: false, errorCode: 'IDENTITY_MISMATCH', detail: '声明 controllerId 与票据绑定身份不一致' };
      }
    }

    t.used = true; // 同步单次核销（所有校验通过后消费，失败尝试不烧合法票据）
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
    for (const t of tombstones.values()) {
      if (t.claimEnvelope && nowMs >= t.claimWindowExpiresAt) clearTombClaim(t);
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
    issueDeviceTicket,
    issueControllerTicket,
    revokeDeviceTickets,
    verifyRelayTicket,
    inspectPairing,
    sweep,
    stats,
  };
}
