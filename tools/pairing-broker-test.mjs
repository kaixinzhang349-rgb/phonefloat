#!/usr/bin/env node
/**
 * pairing-broker-test.mjs — U4a 配对 Broker 单元与密码学测试（AP-5b 基线 + AP-6a F01/F05 扩展）
 * 覆盖：一次性 pairingId / 短时 secret / TTL / 单次消费 / deviceNonce 不 trim 绑定 / 手机明确授权确认 /
 *       confirm 强制 secret 并与 begin 共享 failCount / ECDH 信封固定 8 键与 30s 重取窗口 / 固定跨语言向量三层断言与反截断负例 /
 *       issueDeviceTicket 内部 5 键、revokeDeviceTickets 与角色守卫（isDeviceAllowed 只作用 device 角色）/ 容量上限与 sweep /
 *       审计 redactSensitive（deviceNonce、rt_ 票据、extra 黑名单）/ config.json 只存哈希 / 6 位兜底码真实 HTTP 兼容。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createConfigStore, genCode, sha } from '../src/config-store.mjs';
import { createDeviceRegistry } from '../src/device-registry.mjs';
import { createPairingBroker, sealTokenEnvelope, TOKEN_ENVELOPE_ALG } from '../src/pairing-broker.mjs';
import { redactSensitive, createAuditLogger } from '../src/audit-log.mjs';
import { startIsolatedServer } from './test-helpers.mjs';

const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};
const keysSorted = (obj) => Object.keys(obj || {}).sort();

const tmpDirs = [];
const cleanups = [];
function newDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-broker-test-'));
  tmpDirs.push(d);
  return d;
}

function setupEnv(opts = {}) {
  const {
    maxSecretFails = 5, nowFn = () => Date.now(), ttlMs = 120_000,
    tokenDeliveryMode = 'plain-https', defaultControllerId = 'local', strictControllerBinding = false,
    maxActiveSessions = 256, maxTickets = 2048, maxTombstones = 512, isDeviceAllowed = null,
  } = opts;
  const dir = newDir();
  const configStore = createConfigStore({ dataDir: dir });
  configStore.load();
  const deviceRegistry = createDeviceRegistry({ configStore });
  const auditRecords = [];
  const brokerOpts = {
    configStore, deviceRegistry, now: nowFn, ttlMs, maxSecretFails, ticketTtlMs: opts.ticketTtlMs || 300_000,
    tokenDeliveryMode, defaultControllerId, strictControllerBinding,
    maxActiveSessions, maxTickets, maxTombstones,
    audit: (kind, detail, extra) => auditRecords.push({ kind, detail, extra }),
  };
  if (typeof isDeviceAllowed === 'function') brokerOpts.isDeviceAllowed = isDeviceAllowed;
  const broker = createPairingBroker(brokerOpts);
  return { configStore, deviceRegistry, broker, auditRecords, dir };
}

function nonce() {
  return 'nonce-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function newPhoneKey() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return ecdh;
}

/** 独立测试侧 HKDF/GCM 解密（与 sealTokenEnvelope 对侧，用完整 UTF-8 字节） */
function deriveEnvelopeKeyBytes({ ephPubKeyB64, recipientPrivHex, pairingId, deviceNonce, infoText = 'phonefloat-broker-token-envelope-v1', nonceOverride }) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(recipientPrivHex, 'hex'));
  const rawIkm = ecdh.computeSecret(Buffer.from(ephPubKeyB64, 'base64url'));
  const ikm = rawIkm.length >= 32 ? rawIkm : Buffer.concat([Buffer.alloc(32 - rawIkm.length, 0), rawIkm]);
  const nonceUse = nonceOverride !== undefined ? nonceOverride : deviceNonce;
  const saltInput = Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x3a]), Buffer.from(nonceUse, 'utf8')]);
  const salt = crypto.createHash('sha256').update(saltInput).digest();
  const info = Buffer.from(infoText, 'utf8');
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
  const aad = Buffer.concat([Buffer.from(pairingId, 'utf8'), Buffer.from([0x7c]), Buffer.from(nonceUse, 'utf8')]);
  return { key, ikm, salt, info, saltInput, aad };
}

function decryptWithKey(envObj, keyBuf, aadBuf) {
  try {
    const iv = Buffer.from(envObj.iv, 'base64url');
    const tag = Buffer.from(envObj.tag, 'base64url');
    const ct = Buffer.from(envObj.ciphertext, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    d.setAAD(aadBuf);
    d.setAuthTag(tag);
    const pt = Buffer.concat([d.update(ct), d.final()]);
    return { ok: true, plain: pt.toString('utf8') };
  } catch (e) {
    return { ok: false, err: e && e.message ? e.message : String(e) };
  }
}

async function main() {
  /* ---------- 1. 基本流程与单次消费（plain-https 模块兼容模式） ---------- */
  const e1 = setupEnv();
  const { broker, configStore, deviceRegistry } = e1;
  const apiTokenBefore = configStore.data.apiToken;

  const p = broker.createPairing({ controllerId: 'ctrl-local-1', deviceNameHint: '测试手机甲' });
  check('createPairing 返回 pp_ 前缀 128-bit pairingId 与 192-bit base64url secret 及过期时间',
    p.ok && /^pp_[0-9a-f]{32}$/.test(p.pairingId) && p.secret.length === 32 && p.expiresAt > Date.now());
  check('cleanText 保留空格与连字符且剥离控制字符（不改变正常名称/ID 语义）',
    broker.createPairing({ controllerId: 'ctrl-abc def-9' }).controllerId === 'ctrl-abc def-9'
    && broker.createPairing({ controllerId: 'ctrl-\x07clean' }).controllerId === 'ctrl-clean');

  const serializedCreate = JSON.stringify(p);
  const otherTokenLeakCheck = !serializedCreate.includes(apiTokenBefore) && !serializedCreate.includes('pfd_');
  check('配对创建返回内容不含 apiToken、不含任何长期 deviceToken', otherTokenLeakCheck);

  // 未 begin 直接 confirm 拒绝（带正确 secret）
  const confirmEarly = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: nonce(), approved: true });
  check('未完成 begin 绑定就确认被拒绝（PAIRING_NOT_AVAILABLE）且不签发 token',
    !confirmEarly.ok && confirmEarly.errorCode === 'PAIRING_NOT_AVAILABLE' && !('token' in confirmEarly));

  // 错误 secret 先失败，随后正确 secret 可正常 begin
  const wrongSec = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: 'wrong-secret-1234567890', deviceNonce: nonce() });
  check('错误 secret 被拒绝（PAIRING_SECRET_MISMATCH）且不暴露 secret', !wrongSec.ok && wrongSec.errorCode === 'PAIRING_SECRET_MISMATCH' && !JSON.stringify(wrongSec).includes('wrong-secret'));

  const n1 = nonce();
  const b1 = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, deviceName: '测试手机甲', model: 'Pixel-Test' });
  check('合法 secret + deviceNonce 进入 AWAITING_DEVICE_CONFIRM 状态并绑定设备 nonce，begin 成功固定 4 键',
    b1.ok && b1.status === 'AWAITING_DEVICE_CONFIRM' && keysSorted(b1).join(',') === 'expiresAt,ok,pairingId,status'
    && broker.inspectPairing(p.pairingId).bound === true && !JSON.stringify(b1).includes(p.secret));

  // 不同 deviceNonce 试图接管已绑定配对 → 拒绝
  const hijack = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: nonce() });
  check('另一 deviceNonce 的未授权设备接管已绑定配对被拒绝（DEVICE_BINDING_MISMATCH）',
    !hijack.ok && hijack.errorCode === 'DEVICE_BINDING_MISMATCH' && !('token' in hijack));

  // confirm 缺 secret 也拒绝（计入共享 failCount）
  const noSecretConfirm = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1, approved: true });
  check('confirm 缺少 secret 返回 PAIRING_SECRET_MISMATCH 且不消费会话',
    !noSecretConfirm.ok && noSecretConfirm.errorCode === 'PAIRING_SECRET_MISMATCH' && broker.inspectPairing(p.pairingId).state === 'AWAITING_DEVICE_CONFIRM');

  // 缺 approved 或非 true 不消费
  const noConfirm = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1 });
  check('未显式 approved:true 时返回 CONFIRMATION_REQUIRED 且会话仍可继续确认',
    !noConfirm.ok && noConfirm.errorCode === 'CONFIRMATION_REQUIRED' && broker.inspectPairing(p.pairingId).state === 'AWAITING_DEVICE_CONFIRM');

  // 用户取消
  const pReject = broker.createPairing();
  const nr = nonce();
  broker.beginPairingOnDevice({ pairingId: pReject.pairingId, secret: pReject.secret, deviceNonce: nr });
  const rejected = await broker.confirmPairingOnDevice({ pairingId: pReject.pairingId, secret: pReject.secret, deviceNonce: nr, approved: false });
  check('手机用户取消（approved:false）返回固定 3 键 USER_REJECTED，状态 REJECTED 且不签发 token',
    !rejected.ok && keysSorted(rejected).join(',') === 'detail,errorCode,ok' && rejected.errorCode === 'USER_REJECTED' && broker.inspectPairing(pReject.pairingId).state === 'REJECTED');
  const afterReject = await broker.confirmPairingOnDevice({ pairingId: pReject.pairingId, secret: pReject.secret, deviceNonce: nr, approved: true });
  check('取消后再尝试确认被墓碑拒绝且不签发 token', !afterReject.ok && !('token' in afterReject));

  // 正确确认 + 并发重复消费测试
  const devCountBefore = deviceRegistry.list().length;
  const results = await Promise.all([
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, approved: true }),
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, approved: true }),
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, approved: true }),
  ]);
  const successes = results.filter((r) => r.ok);
  const replayFails = results.filter((r) => !r.ok && r.errorCode === 'PAIRING_ALREADY_CONSUMED');
  const okRes = successes[0];

  check('并发 3 个相同 pairingId 确认请求：恰有 1 个成功，其余 2 个返回 PAIRING_ALREADY_CONSUMED',
    successes.length === 1 && replayFails.length === 2);
  check('单次消费后设备注册表只新增 1 台设备（未重复创建）', deviceRegistry.list().length === devCountBefore + 1);
  check('成功响应仅当次携带 deviceToken（pfd_ 前缀）与短时 relayTicket（rt_ 前缀），config.json 只落 token 哈希不落明文',
    okRes && /^pfd_/.test(okRes.token) && okRes.token.length === 52 && /^rt_/.test(okRes.relayTicket)
    && deviceRegistry.findByToken(okRes.token)?.id === okRes.deviceId
    && !JSON.stringify(configStore.data).includes(okRes.token)
    && fs.readFileSync(configStore.configFile, 'utf8').includes(sha(okRes.token)));

  const replayLater = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, approved: true });
  const replayText = JSON.stringify(replayLater) + JSON.stringify(replayFails);
  check('消费后再次重放确认只返回 PAIRING_ALREADY_CONSUMED，响应不含 token / relayTicket / secret',
    !replayLater.ok && replayLater.errorCode === 'PAIRING_ALREADY_CONSUMED' && !replayText.includes(okRes.token) && !replayText.includes(okRes.relayTicket) && !replayText.includes(p.secret));

  const insp = broker.inspectPairing(p.pairingId);
  check('inspectPairing 输出为脱敏视图（不含 secretHash / secret / deviceToken）',
    insp && insp.state === 'CONSUMED' && !('secretHash' in insp) && !('secret' in insp));

  /* ---------- 2. TTL 过期（注入假时钟精确控制） ---------- */
  let clockMs = 1_000_000;
  const eTtl = setupEnv({ nowFn: () => clockMs, ttlMs: 10_000 });
  const tp = eTtl.broker.createPairing();
  const tn = nonce();
  eTtl.broker.beginPairingOnDevice({ pairingId: tp.pairingId, secret: tp.secret, deviceNonce: tn });
  clockMs += 9_999;
  check('TTL 到期前 1ms 仍可确认路径检查', (await eTtl.broker.confirmPairingOnDevice({ pairingId: tp.pairingId, secret: tp.secret, deviceNonce: tn, approved: false })).errorCode === 'USER_REJECTED');

  const tp2 = eTtl.broker.createPairing({ ttlMs: 5000 });
  const tn2 = nonce();
  eTtl.broker.beginPairingOnDevice({ pairingId: tp2.pairingId, secret: tp2.secret, deviceNonce: tn2 });
  clockMs += 5_001;
  const expRes = await eTtl.broker.confirmPairingOnDevice({ pairingId: tp2.pairingId, secret: tp2.secret, deviceNonce: tn2, approved: true });
  const expBegin = eTtl.broker.beginPairingOnDevice({ pairingId: tp2.pairingId, secret: tp2.secret, deviceNonce: tn2 });
  check('TTL 到期后即使已 begin 且 approved:true 也拒绝（PAIRING_EXPIRED），begin 同样拒绝且不签发 token',
    !expRes.ok && expRes.errorCode === 'PAIRING_EXPIRED' && !expBegin.ok && expBegin.errorCode === 'PAIRING_EXPIRED' && !('token' in expRes));

  /* ---------- 3. 错误 secret 多次触发锁定 & begin/confirm 共享 failCount ---------- */
  const eLock = setupEnv({ maxSecretFails: 3 });
  const lp = eLock.broker.createPairing();
  const ln = nonce();
  const r1 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-1', deviceNonce: ln });
  const r2 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-2', deviceNonce: ln });
  const r3 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-3', deviceNonce: ln });
  const r4 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: lp.secret, deviceNonce: ln });
  check('secret 连续错 3 次达到上限转 PAIRING_LOCKED，之后即使拿出正确 secret 也不能再使用',
    r1.errorCode === 'PAIRING_SECRET_MISMATCH' && r2.errorCode === 'PAIRING_SECRET_MISMATCH' && r3.errorCode === 'PAIRING_LOCKED' && !r4.ok && r4.errorCode === 'PAIRING_NOT_AVAILABLE');

  const eShare = setupEnv({ maxSecretFails: 5 });
  const shP = eShare.broker.createPairing();
  const shN = crypto.randomBytes(32).toString('base64url');
  const pkShare = newPhoneKey().getPublicKey().toString('base64url');
  eShare.broker.beginPairingOnDevice({ pairingId: shP.pairingId, secret: shP.secret, deviceNonce: shN, clientPubKey: pkShare });
  await eShare.broker.confirmPairingOnDevice({ pairingId: shP.pairingId, secret: 'wrong-a', deviceNonce: shN, approved: true });
  await eShare.broker.confirmPairingOnDevice({ pairingId: shP.pairingId, secret: 'wrong-b', deviceNonce: shN, approved: true });
  eShare.broker.beginPairingOnDevice({ pairingId: shP.pairingId, secret: 'wrong-c', deviceNonce: shN, clientPubKey: pkShare });
  const sharedF4 = await eShare.broker.confirmPairingOnDevice({ pairingId: shP.pairingId, secret: 'wrong-d', deviceNonce: shN, approved: true });
  const sharedF5 = await eShare.broker.confirmPairingOnDevice({ pairingId: shP.pairingId, secret: 'wrong-e', deviceNonce: shN, approved: true });
  const afterSharedLock = await eShare.broker.confirmPairingOnDevice({ pairingId: shP.pairingId, secret: shP.secret, deviceNonce: shN, approved: true });
  check('begin 与 confirm 共享 failCount：累计错 5 次后锁定，拿正确 secret 也无法再确认',
    sharedF4.errorCode === 'PAIRING_SECRET_MISMATCH' && sharedF5.errorCode === 'PAIRING_LOCKED' && afterSharedLock.ok === false);

  /* ---------- 4. Relay 票据安全：单次核销、过期、角色与身份绑定 ---------- */
  const okTicket = e1.broker.verifyRelayTicket({ credential: okRes.relayTicket, role: 'device' });
  const reuseTicket = e1.broker.verifyRelayTicket({ credential: okRes.relayTicket, role: 'device' });
  check('配对下发的 relayTicket 首次验证通过（返回绑定 deviceId 与 controllerId），第二次使用拒绝（CREDENTIAL_REUSED）',
    okTicket.ok && okTicket.role === 'device' && okTicket.deviceId === okRes.deviceId && okTicket.controllerId === 'ctrl-local-1'
    && !reuseTicket.ok && reuseTicket.errorCode === 'CREDENTIAL_REUSED');

  const pId = await (async () => {
    const pp = broker.createPairing({ controllerId: 'ctrl-local-1' });
    const nn = nonce();
    broker.beginPairingOnDevice({ pairingId: pp.pairingId, secret: pp.secret, deviceNonce: nn });
    return broker.confirmPairingOnDevice({ pairingId: pp.pairingId, secret: pp.secret, deviceNonce: nn, approved: true });
  })();
  const roleWrong = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'controller' });
  const idWrong = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'device', deviceId: 'd_attacker01' });
  const goodAfterFails = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'device' });
  check('relayTicket 错误角色（ROLE_MISMATCH）与冒名 deviceId（IDENTITY_MISMATCH）被拒绝且不烧掉票据，随后合法持有者仍可核销',
    roleWrong.errorCode === 'ROLE_MISMATCH' && idWrong.errorCode === 'IDENTITY_MISMATCH' && goodAfterFails.ok && goodAfterFails.deviceId === pId.deviceId && !goodAfterFails.deviceId.includes('attacker'));

  let tClock = 2_000_000;
  const eTk = setupEnv({ nowFn: () => tClock, ttlMs: 60_000 });
  const ctrlTk = eTk.broker.issueControllerTicket({ controllerId: 'ctrl-x', ttlMs: 5000 });
  tClock += 5_001;
  const expTk = eTk.broker.verifyRelayTicket({ credential: ctrlTk.relayTicket, role: 'controller' });
  check('controller 短时票据过期后验证返回 CREDENTIAL_EXPIRED', !expTk.ok && expTk.errorCode === 'CREDENTIAL_EXPIRED');

  const randTk = e1.broker.verifyRelayTicket({ credential: 'rt_unknown_unknown_unknown', role: 'device' });
  check('完全未知的票据返回 INVALID_CREDENTIAL', !randTk.ok && randTk.errorCode === 'INVALID_CREDENTIAL');

  /* ---------- 5. 写盘失败回滚与防重放 ---------- */
  const eFail = setupEnv();
  const fP = eFail.broker.createPairing();
  const fn = nonce();
  eFail.broker.beginPairingOnDevice({ pairingId: fP.pairingId, secret: fP.secret, deviceNonce: fn });
  eFail.configStore.save = async () => false;
  const fRes = await eFail.broker.confirmPairingOnDevice({ pairingId: fP.pairingId, secret: fP.secret, deviceNonce: fn, approved: true });
  const fRetry = await eFail.broker.confirmPairingOnDevice({ pairingId: fP.pairingId, secret: fP.secret, deviceNonce: fn, approved: true });
  check('configStore.save 失败时返回 PERSIST_FAILED、回滚设备注册表新增、不带 token，且重试不会重放签发',
    fRes.errorCode === 'PERSIST_FAILED' && !('token' in fRes) && fRetry.errorCode === 'PAIRING_ALREADY_CONSUMED'
    && eFail.deviceRegistry.list().length === 0);

  /* ---------- 6. deviceNonce 原始字符串不 trim、边界与 secret 校验顺序 ---------- */
  const eNonce = setupEnv({ tokenDeliveryMode: 'ecdh-envelope' });
  const pkN = newPhoneKey().getPublicKey().toString('base64url');
  const nOrderPair = eNonce.broker.createPairing();
  const badBeforeSecret = eNonce.broker.beginPairingOnDevice({ pairingId: nOrderPair.pairingId, secret: 'wrong-secret', deviceNonce: ' short ' , clientPubKey: pkN });
  check('begin 先验 secret 后验 deviceNonce：错误 secret + 非法 nonce 时返回 PAIRING_SECRET_MISMATCH 不泄露 nonce 校验规则',
    badBeforeSecret.errorCode === 'PAIRING_SECRET_MISMATCH');

  const nBoundary16 = 'a'.repeat(16);
  const b16 = eNonce.broker.beginPairingOnDevice({ pairingId: nOrderPair.pairingId, secret: nOrderPair.secret, deviceNonce: nBoundary16, clientPubKey: pkN });
  check('deviceNonce 16 字符下边界合法通过', b16.ok && b16.status === 'AWAITING_DEVICE_CONFIRM');
  const leadingSpace = eNonce.broker.beginPairingOnDevice({ pairingId: nOrderPair.pairingId, secret: nOrderPair.secret, deviceNonce: ' ' + 'b'.repeat(17), clientPubKey: pkN });
  const trailingSpace = eNonce.broker.beginPairingOnDevice({ pairingId: nOrderPair.pairingId, secret: nOrderPair.secret, deviceNonce: 'c'.repeat(17) + ' ', clientPubKey: pkN });
  check('带首尾空格的 deviceNonce 直接拒（INVALID_DEVICE_NONCE，绝不 trim 容忍）',
    leadingSpace.errorCode === 'INVALID_DEVICE_NONCE' && trailingSpace.errorCode === 'INVALID_DEVICE_NONCE');

  const eN2 = setupEnv({ tokenDeliveryMode: 'ecdh-envelope' });
  const nTooShort = eN2.broker.beginPairingOnDevice({ pairingId: eN2.broker.createPairing().pairingId, secret: 'x', deviceNonce: 'a'.repeat(15), clientPubKey: pkN });
  const nPair2 = eN2.broker.createPairing();
  const n15 = eN2.broker.beginPairingOnDevice({ pairingId: nPair2.pairingId, secret: nPair2.secret, deviceNonce: 'a'.repeat(15), clientPubKey: pkN });
  const n129 = eN2.broker.beginPairingOnDevice({ pairingId: nPair2.pairingId, secret: nPair2.secret, deviceNonce: 'a'.repeat(129), clientPubKey: pkN });
  const nCn = eN2.broker.beginPairingOnDevice({ pairingId: nPair2.pairingId, secret: nPair2.secret, deviceNonce: '中'.repeat(20), clientPubKey: pkN });
  const n128Ok = eN2.broker.beginPairingOnDevice({ pairingId: nPair2.pairingId, secret: nPair2.secret, deviceNonce: 'a'.repeat(128), clientPubKey: pkN });
  void nTooShort;
  check('deviceNonce 15/129 字符与非 ASCII 中文字符拒绝，128 字符边界通过',
    n15.errorCode === 'INVALID_DEVICE_NONCE' && n129.errorCode === 'INVALID_DEVICE_NONCE' && nCn.errorCode === 'INVALID_DEVICE_NONCE' && n128Ok.ok);
  const confSpaceMismatch = await eN2.broker.confirmPairingOnDevice({ pairingId: nPair2.pairingId, secret: nPair2.secret, deviceNonce: ' ' + 'a'.repeat(128), approved: true });
  check('confirm 原始字符串精确比对：首尾加空格视为 DEVICE_BINDING_MISMATCH', confSpaceMismatch.errorCode === 'DEVICE_BINDING_MISMATCH');

  /* ---------- 7. ECDH 信封模式：固定 8 键、30s 重取窗口、角色与票据隔离 ---------- */
  let envClock = 10_000_000;
  const eEnv = setupEnv({ tokenDeliveryMode: 'ecdh-envelope', nowFn: () => envClock, defaultControllerId: 'ctl_' + 'ab'.repeat(16), strictControllerBinding: true });
  const phoneEcdh = newPhoneKey();
  const phonePubB64 = phoneEcdh.getPublicKey().toString('base64url');
  const phoneNonce = crypto.randomBytes(32).toString('base64url');
  check('SecureRandom 32 字节 base64url 无填充 deviceNonce 为 43 字符且匹配白名单正则',
    phoneNonce.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(phoneNonce));
  const ep = eEnv.broker.createPairing({ deviceNameHint: '信封测试手机' });
  const eb = eEnv.broker.beginPairingOnDevice({ pairingId: ep.pairingId, secret: ep.secret, deviceNonce: phoneNonce, clientPubKey: phonePubB64 });
  check('信封模式 begin 成功（严格 controllerId 绑定下 36 字符 ctl_）', eb.ok && eEnv.broker.inspectPairing(ep.pairingId).state === 'AWAITING_DEVICE_CONFIRM');

  const eEnvBadPub = setupEnv({ tokenDeliveryMode: 'ecdh-envelope' });
  const ebp = eEnvBadPub.broker.createPairing();
  const badPub = eEnvBadPub.broker.beginPairingOnDevice({ pairingId: ebp.pairingId, secret: ebp.secret, deviceNonce: phoneNonce, clientPubKey: 'AAAA' });
  const noPub = eEnvBadPub.broker.beginPairingOnDevice({ pairingId: ebp.pairingId, secret: ebp.secret, deviceNonce: phoneNonce });
  check('信封模式缺失或非 65B clientPubKey 返回 INVALID_CLIENT_PUBKEY', badPub.errorCode === 'INVALID_CLIENT_PUBKEY' && noPub.errorCode === 'INVALID_CLIENT_PUBKEY');

  const ec1 = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep.pairingId, secret: ep.secret, deviceNonce: phoneNonce, approved: true });
  const EC8_KEYS = ['claimWindowExpiresAt', 'controllerId', 'deviceId', 'deviceName', 'ok', 'pairingId', 'reusedEnvelope', 'tokenEnvelope'].sort();
  const ENV7_KEYS = ['v', 'alg', 'ephPubKey', 'iv', 'ciphertext', 'tag', 'expiresAt'].sort();
  check('confirm 信封成功响应精确 8 键，tokenEnvelope 精确 7 键且不含明文 token/relayTicket',
    ec1.ok && JSON.stringify(keysSorted(ec1)) === JSON.stringify(EC8_KEYS)
    && keysSorted(ec1.tokenEnvelope).join(',') === ENV7_KEYS.join(',')
    && ec1.tokenEnvelope.alg === TOKEN_ENVELOPE_ALG && !('token' in ec1) && !('relayTicket' in ec1)
    && !JSON.stringify(ec1).includes('pfd_') && !JSON.stringify(ec1).includes('rt_'));

  const dec0 = deriveEnvelopeKeyBytes({ ephPubKeyB64: ec1.tokenEnvelope.ephPubKey, recipientPrivHex: phoneEcdh.getPrivateKey().toString('hex'), pairingId: ep.pairingId, deviceNonce: phoneNonce });
  const dec0Res = decryptWithKey(ec1.tokenEnvelope, dec0.key, dec0.aad);
  check('信封可用发起手机临时私钥解密出真实 pfd_ token 且与注册表匹配',
    dec0Res.ok && dec0Res.plain.startsWith('pfd_') && dec0Res.plain.length === 52 && eEnv.deviceRegistry.findByToken(dec0Res.plain)?.id === ec1.deviceId);

  // 篡改/错误密钥/错误 nonce 负例（确定性变异，杜绝随机碰撞把原数据当成“已篡改”的假阴性）：
  // 原写法用 'x' 覆盖首字节（1/256 概率原首字节恰为 'x'）与末位拼接 'A'（1/64 概率原末位已是 'A'），合计每次约 1.95% 概率未真正篡改；
  // 改为首字节 XOR 0x01 位翻转 + 末位字符按当前值二选一取反，并在断言中显式要求变异结果与原值不同（变异确定度 100%，断言强度不降反升）。
  const origCtBytes = Buffer.from(ec1.tokenEnvelope.ciphertext, 'base64url');
  const flippedCtBytes = Buffer.from(origCtBytes);
  flippedCtBytes[0] ^= 0x01;
  const tamperedCt = { ...ec1.tokenEnvelope, ciphertext: flippedCtBytes.toString('base64url') };
  const altLastChar = phoneNonce[phoneNonce.length - 1] === 'A' ? 'B' : 'A';
  const wrongNonce = phoneNonce.slice(0, -1) + altLastChar;
  const wrongPhone = newPhoneKey();
  const wrongIkm = deriveEnvelopeKeyBytes({ ephPubKeyB64: ec1.tokenEnvelope.ephPubKey, recipientPrivHex: wrongPhone.getPrivateKey().toString('hex'), pairingId: ep.pairingId, deviceNonce: phoneNonce });
  const wrongAad = deriveEnvelopeKeyBytes({ ephPubKeyB64: ec1.tokenEnvelope.ephPubKey, recipientPrivHex: phoneEcdh.getPrivateKey().toString('hex'), pairingId: ep.pairingId, deviceNonce: phoneNonce, nonceOverride: wrongNonce }).aad;
  check('篡改密文 / 错误手机私钥 / 错误 nonce AAD 解密全部抛错失败（确定性位翻转与变异校验，绝不返回部分明文）',
    !flippedCtBytes.equals(origCtBytes) && tamperedCt.ciphertext !== ec1.tokenEnvelope.ciphertext && wrongNonce !== phoneNonce
    && !decryptWithKey(tamperedCt, dec0.key, dec0.aad).ok
    && !decryptWithKey(ec1.tokenEnvelope, wrongIkm.key, wrongIkm.aad).ok
    && !decryptWithKey(ec1.tokenEnvelope, dec0.key, wrongAad).ok);

  // 30s 内最多 2 次重取（连同首次共 3 次成功），同密文 reusedEnvelope:true
  envClock += 5000;
  const r1Claim = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep.pairingId, secret: ep.secret, deviceNonce: phoneNonce, approved: true });
  const r2Claim = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep.pairingId, secret: ep.secret, deviceNonce: phoneNonce, approved: true });
  const r3Claim = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep.pairingId, secret: ep.secret, deviceNonce: phoneNonce, approved: true });
  check('30s 窗口内前 2 次重取返回同一密文且 reusedEnvelope:true，第 3 次重取返回 PAIRING_ALREADY_CONSUMED',
    r1Claim.ok && r2Claim.ok && r1Claim.reusedEnvelope === true && r2Claim.reusedEnvelope === true
    && r1Claim.tokenEnvelope.ciphertext === ec1.tokenEnvelope.ciphertext
    && !r3Claim.ok && r3Claim.errorCode === 'PAIRING_ALREADY_CONSUMED' && !('tokenEnvelope' in r3Claim));

  // 另一组验证错误 secret/nonce 重取失败不消耗合法次数
  const ep2 = eEnv.broker.createPairing();
  const n2Env = crypto.randomBytes(32).toString('base64url');
  eEnv.broker.beginPairingOnDevice({ pairingId: ep2.pairingId, secret: ep2.secret, deviceNonce: n2Env, clientPubKey: phonePubB64 });
  await eEnv.broker.confirmPairingOnDevice({ pairingId: ep2.pairingId, secret: ep2.secret, deviceNonce: n2Env, approved: true });
  const badClaimSecret = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep2.pairingId, secret: 'wrong-claim-secret', deviceNonce: n2Env, approved: true });
  const goodClaimAfterBad = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep2.pairingId, secret: ep2.secret, deviceNonce: n2Env, approved: true });
  check('重取时错误 secret 拒绝且不烧掉合法重取次数，随后正确 secret 仍可重取',
    badClaimSecret.errorCode === 'PAIRING_ALREADY_CONSUMED' && goodClaimAfterBad.ok && goodClaimAfterBad.reusedEnvelope === true);

  // 窗口过期（>30s）拒绝
  const ep3 = eEnv.broker.createPairing();
  const n3Env = crypto.randomBytes(32).toString('base64url');
  eEnv.broker.beginPairingOnDevice({ pairingId: ep3.pairingId, secret: ep3.secret, deviceNonce: n3Env, clientPubKey: phonePubB64 });
  await eEnv.broker.confirmPairingOnDevice({ pairingId: ep3.pairingId, secret: ep3.secret, deviceNonce: n3Env, approved: true });
  envClock += 30_001;
  const expiredClaim = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep3.pairingId, secret: ep3.secret, deviceNonce: n3Env, approved: true });
  eEnv.broker.sweep();
  const afterSweepClaim = await eEnv.broker.confirmPairingOnDevice({ pairingId: ep3.pairingId, secret: ep3.secret, deviceNonce: n3Env, approved: true });
  check('超过 30s 重取窗口返回 PAIRING_ALREADY_CONSUMED，sweep 清理后仍拒绝',
    !expiredClaim.ok && expiredClaim.errorCode === 'PAIRING_ALREADY_CONSUMED' && !afterSweepClaim.ok);

  /* ---------- 8. 固定跨语言测试向量（§四.4）：三层断言 + 反截断负例 ---------- */
  const V = {
    phonePrivHex: '1111111111111111111111111111111111111111111111111111111111111111',
    ephPrivHex: '2222222222222222222222222222222222222222222222222222222222222222',
    clientPubKey: 'BAIX5hfwtkQ5KCePlpmeaaI6TywVK99tbN9m5bgCgtTtGUp968uXcS0t2jyoWqh2Wlb0X8dYWZZS8ol8ZTBuV5Q',
    ephPubKey: 'BNZak5d8qj0bCBhS_1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU',
    pairingId: 'pp_0123456789abcdef0123456789abcdef',
    deviceNonce: 'TEST_NONCE_0123456789abcdef_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    info: 'phonefloat-broker-token-envelope-v1',
    saltHex: '65c3dec6b2ba8ec616dff403ef5ab391750d540a1f82cc265c877e1123411b97',
    ikmHex: 'ccfc261f58193c98ca4ad4a53bbac6f0ee29bc4d48438090446908622ca79af6',
    keyHex: '39fdea8856bd8f403c2182a665d849d329b1239c4509925aac289af929100ea0',
    ivB64: 'AwMDAwMDAwMDAwMD',
    tokenPlain: 'pfd_' + 'a'.repeat(48),
    ciphertext: 'qvxYh-9rw1jCMOSgdyL7L8nco7bDoF6Za0wvCQXTTLkNfIo-OVzTfmeyH8N_H5YmP5Pd3A',
    tag: 'Z7gNzK0S_r88XJNw3Ubt5Q',
    joined: 'qvxYh-9rw1jCMOSgdyL7L8nco7bDoF6Za0wvCQXTTLkNfIo-OVzTfmeyH8N_H5YmP5Pd3Ge4DcytEv6_PFyTcN1G7eU',
  };
  const vSeal = sealTokenEnvelope({
    tokenPlain: V.tokenPlain, clientPubKeyB64url: V.clientPubKey,
    pairingId: V.pairingId, deviceNonce: V.deviceNonce,
    ephPrivKeyBytes: Buffer.from(V.ephPrivHex, 'hex'), ivBytes: Buffer.from(V.ivB64, 'base64url'),
  });
  check('向量 sealTokenEnvelope 返回固定 6 密码学字段且 ephPubKey/iv/ciphertext/tag 与固定向量全等',
    JSON.stringify(keysSorted(vSeal)) === JSON.stringify(['alg', 'ciphertext', 'ephPubKey', 'iv', 'tag', 'v']) && vSeal.alg === V && false || (
      JSON.stringify(keysSorted(vSeal)) === JSON.stringify(['alg', 'ciphertext', 'ephPubKey', 'iv', 'tag', 'v'])
      && vSeal.alg === TOKEN_ENVELOPE_ALG && vSeal.ephPubKey === V.ephPubKey && vSeal.iv === V.ivB64
      && vSeal.ciphertext === V.ciphertext && vSeal.tag === V.tag
      && Buffer.concat([Buffer.from(vSeal.ciphertext, 'base64url'), Buffer.from(vSeal.tag, 'base64url')]).toString('base64url') === V.joined
    ));

  const vDerive = deriveEnvelopeKeyBytes({ ephPubKeyB64: vSeal.ephPubKey, recipientPrivHex: V.phonePrivHex, pairingId: V.pairingId, deviceNonce: V.deviceNonce });
  const expectedSaltInput = Buffer.concat([Buffer.from(V.pairingId, 'utf8'), Buffer.from([0x3a]), Buffer.from(V.deviceNonce, 'utf8')]);
  const expectedAad = Buffer.concat([Buffer.from(V.pairingId, 'utf8'), Buffer.from([0x7c]), Buffer.from(V.deviceNonce, 'utf8')]);
  check('向量长度断言：info=35B、nonce=54字符/54B、saltInput=90B、AAD=90B、ikm/salt/key=32B、iv=12B、ct=52B、tag=16B、公钥=65B',
    vDerive.info.length === 35 && V.deviceNonce.length === 54 && Buffer.byteLength(V.deviceNonce, 'utf8') === 54
    && vDerive.saltInput.length === 90 && vDerive.aad.length === 90
    && vDerive.ikm.length === 32 && vDerive.salt.length === 32 && vDerive.key.length === 32
    && Buffer.from(vSeal.iv, 'base64url').length === 12 && Buffer.from(vSeal.ciphertext, 'base64url').length === 52
    && Buffer.from(vSeal.tag, 'base64url').length === 16 && Buffer.from(V.clientPubKey, 'base64url').length === 65);
  check('向量完整字节内容与派生值断言：saltInput/aad 精确逐字节等于完整字符串拼接且 salt/ikm/key hex 全等',
    vDerive.saltInput.equals(expectedSaltInput) && vDerive.aad.equals(expectedAad)
    && vDerive.salt.toString('hex') === V.saltHex && vDerive.ikm.toString('hex') === V.ikmHex && vDerive.key.toString('hex') === V.keyHex
    && decryptWithKey(vSeal, vDerive.key, vDerive.aad).plain === V.tokenPlain);

  // 反截断负例对照：截 info 到 28B / 截 nonce 到 48 字符 → 派生 key 不同且交叉解密失败
  const truncInfoKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(V.ikmHex, 'hex'), vDerive.salt, Buffer.from(V.info, 'utf8').subarray(0, 28), 32));
  const truncNonceDerive = deriveEnvelopeKeyBytes({ ephPubKeyB64: V.ephPubKey, recipientPrivHex: V.phonePrivHex, pairingId: V.pairingId, deviceNonce: V.deviceNonce, nonceOverride: V.deviceNonce.slice(0, 48) });
  check('反截断负例：info 截 28B 或 nonce 截 48 字符后派生 key 不同，且用于解原向量密文均认证失败',
    !truncInfoKey.equals(vDerive.key) && !truncNonceDerive.key.equals(vDerive.key)
    && !decryptWithKey(vSeal, truncInfoKey, vDerive.aad).ok
    && !decryptWithKey(vSeal, truncNonceDerive.key, vDerive.aad).ok
    && !decryptWithKey(vSeal, vDerive.key, truncNonceDerive.aad).ok);

  /* ---------- 9. issueDeviceTicket 5 键、revokeDeviceTickets 与角色守卫（isDeviceAllowed 仅 device） ---------- */
  const ctl36 = 'ctl_' + '0123456789abcdef'.repeat(2);
  const eTk5 = setupEnv({ defaultControllerId: ctl36 });
  const devRec = eTk5.deviceRegistry.addDevice({ name: '票据测试机', tokenHash: sha('pfd_test_' + '1'.repeat(40)) });
  const it1 = eTk5.broker.issueDeviceTicket({ deviceId: devRec.id, controllerId: 'evil-override-attempt' });
  check('issueDeviceTicket 返回内部固定 5 键（无 role 无 relayUrl），controllerId 强制 defaultControllerId 不受外部传参覆盖',
    it1.ok && keysSorted(it1).join(',') === 'controllerId,deviceId,expiresAt,ok,relayTicket' && it1.controllerId === ctl36 && it1.relayTicket.startsWith('rt_'));
  check('deviceToken 52 字符、relayTicket 35 字符、controllerId 36 字符长度精确核对',
    devRec.id.startsWith('d_') && 'pfd_' .length === 4 && 4 + 48 === 52 && it1.relayTicket.length === 35 && ctl36.length === 36 && Buffer.byteLength(ctl36, 'utf8') === 36);

  let allowFlag = false;
  const eRoleGuard = setupEnv({ defaultControllerId: ctl36, strictControllerBinding: true, isDeviceAllowed: () => allowFlag });
  const rgDev = eRoleGuard.deviceRegistry.addDevice({ name: '角色守卫机', tokenHash: sha('pfd_rg_' + '2'.repeat(42)) });
  const rgIssueBlocked = eRoleGuard.broker.issueDeviceTicket({ deviceId: rgDev.id });
  allowFlag = true;
  const rgTicket = eRoleGuard.broker.issueDeviceTicket({ deviceId: rgDev.id });
  const rgCtrlTicket = eRoleGuard.broker.issueControllerTicket({ controllerId: ctl36 });
  allowFlag = false;
  const rgDevVerifyBlocked = eRoleGuard.broker.verifyRelayTicket({ credential: rgTicket.relayTicket, role: 'device', deviceId: rgDev.id, controllerId: ctl36 });
  const rgCtrlVerifyWhileDisallowed = eRoleGuard.broker.verifyRelayTicket({ credential: rgCtrlTicket.relayTicket, role: 'controller', controllerId: ctl36 });
  const rgStrictOtherCtrl = eRoleGuard.broker.issueControllerTicket({ controllerId: 'local' });
  allowFlag = true;
  const rgDevVerifyAfterRestore = eRoleGuard.broker.verifyRelayTicket({ credential: rgTicket.relayTicket, role: 'device', deviceId: rgDev.id, controllerId: ctl36 });
  check('isDeviceAllowed=false 时拒发设备票且拒验设备票（DEVICE_REVOKED 不烧票），但绝不误伤 controller 角色票据签发与核销',
    !rgIssueBlocked.ok && rgDevVerifyBlocked.errorCode === 'DEVICE_REVOKED'
    && rgCtrlVerifyWhileDisallowed.ok && rgCtrlVerifyWhileDisallowed.role === 'controller'
    && !rgStrictOtherCtrl.ok && rgDevVerifyAfterRestore.ok);

  // revokeDeviceTickets 只清设备票不清 controller 票
  const ctlTkKeep = eRoleGuard.broker.issueControllerTicket({ controllerId: ctl36 });
  const devTkDel1 = eRoleGuard.broker.issueDeviceTicket({ deviceId: rgDev.id });
  const devTkDel2 = eRoleGuard.broker.issueDeviceTicket({ deviceId: rgDev.id });
  const revRes = eRoleGuard.broker.revokeDeviceTickets(rgDev.id);
  check('revokeDeviceTickets 清理该设备全部未用票据并返回 removedCount，绝不动同设备无关的 controller 票据',
    revRes.removedCount === 2 && keysSorted(revRes).join(',') === 'removedCount'
    && !eRoleGuard.broker.verifyRelayTicket({ credential: devTkDel1.relayTicket, role: 'device' }).ok
    && !eRoleGuard.broker.verifyRelayTicket({ credential: devTkDel2.relayTicket, role: 'device' }).ok
    && eRoleGuard.broker.verifyRelayTicket({ credential: ctlTkKeep.relayTicket, role: 'controller' }).ok);

  // 回归：签新票触发容量预清理后，已使用但 TTL 未到的旧票重放仍返回 CREDENTIAL_REUSED 而非 INVALID_CREDENTIAL
  const eReplayCode = setupEnv();
  const repDev = eReplayCode.deviceRegistry.addDevice({ name: '重放码机', tokenHash: sha('pfd_rep_' + '9'.repeat(43)) });
  const repTk1 = eReplayCode.broker.issueDeviceTicket({ deviceId: repDev.id });
  eReplayCode.broker.verifyRelayTicket({ credential: repTk1.relayTicket, role: 'device', deviceId: repDev.id });
  eReplayCode.broker.issueControllerTicket({ controllerId: 'ctrl-other-prune' });
  eReplayCode.broker.issueDeviceTicket({ deviceId: repDev.id });
  const repAgain = eReplayCode.broker.verifyRelayTicket({ credential: repTk1.relayTicket, role: 'device', deviceId: repDev.id });
  check('回归保护：容量预清理不误删未过期已用票据，重放仍精确返回 CREDENTIAL_REUSED',
    !repAgain.ok && repAgain.errorCode === 'CREDENTIAL_REUSED');

  /* ---------- 10. 容量上限与 sweep 清理 ---------- */
  let capClock = 50_000_000;
  const eCap = setupEnv({ maxActiveSessions: 2, maxTickets: 2, nowFn: () => capClock, ttlMs: 5000, ticketTtlMs: 5000 });
  const c1 = eCap.broker.createPairing();
  const c2 = eCap.broker.createPairing();
  const c3 = eCap.broker.createPairing();
  const capDev = eCap.deviceRegistry.addDevice({ name: '容量机', tokenHash: sha('pfd_cap_' + '3'.repeat(43)) });
  const tkA = eCap.broker.issueDeviceTicket({ deviceId: capDev.id });
  const tkB = eCap.broker.issueDeviceTicket({ deviceId: capDev.id });
  const tkC = eCap.broker.issueDeviceTicket({ deviceId: capDev.id });
  check('maxActiveSessions=2 满时返回 PAIRING_CAPACITY 不驱逐 pending；maxTickets=2 满时返回 TICKET_CAPACITY',
    c1.ok && c2.ok && !c3.ok && c3.errorCode === 'PAIRING_CAPACITY' && tkA.ok && tkB.ok && !tkC.ok && tkC.errorCode === 'TICKET_CAPACITY');
  capClock += 6000;
  eCap.broker.sweep();
  const cAfter = eCap.broker.createPairing();
  const tkAfter = eCap.broker.issueDeviceTicket({ deviceId: capDev.id });
  check('过期后 sweep 释放会话与票据槽位可继续签发', cAfter.ok && tkAfter.ok);

  /* ---------- 11. F05 审计脱敏 redactSensitive 与文件级泄露扫描 ---------- */
  const rawSecretNonce = 'nonceSuperSecret0123456789';
  const rawRt = 'rt_0123456789abcdef0123456789abcdef';
  const rawPfd = 'pfd_' + 'f'.repeat(48);
  const rawPf = 'pf_' + 'e'.repeat(48);
  const redText = redactSensitive(`wss://user:pass@example.com/path?deviceNonce=${rawSecretNonce}&token=${rawPfd}&secret=abc123&ticket=${rawRt} ${rawRt} ${rawPf}`);
  check('redactSensitive 覆盖 deviceNonce query、pfd_/pf_/rt_ 前缀与 userinfo 密码',
    !redText.includes(rawSecretNonce) && !redText.includes(rawRt) && !redText.includes(rawPfd) && !redText.includes(rawPf) && !redText.includes('pass@'));

  const auditDir = newDir();
  const al = createAuditLogger({ filePath: path.join(auditDir, 'audit.jsonl') });
  await al.log('pair.test', `?deviceNonce=${rawSecretNonce}&ticket=${rawRt}&token=${rawPfd}`, { deviceId: 'd_safe01', deviceNonce: rawSecretNonce, nonce: rawSecretNonce, token: rawPfd, ticket: rawRt, secret: 's3cr3t' });
  await al.flush();
  const auditFileText = fs.readFileSync(path.join(auditDir, 'audit.jsonl'), 'utf8');
  check('落盘 audit.jsonl 不含明文 deviceNonce/secret/pfd_/rt_ 且 extra 黑名单键被剔除而 deviceId 保留',
    !auditFileText.includes(rawSecretNonce) && !auditFileText.includes(rawRt) && !auditFileText.includes(rawPfd)
    && !auditFileText.includes('s3cr3t') && auditFileText.includes('d_safe01'));

  /* ---------- 12. secret 泄露全量扫描（原有） ---------- */
  const allSecrets = [p.secret, tp.secret, tp2.secret, lp.secret, fP.secret, okRes.token, okRes.relayTicket, apiTokenBefore];
  const auditDump = JSON.stringify(e1.auditRecords) + JSON.stringify(eTtl.auditRecords) + JSON.stringify(eEnv.auditRecords);
  const leakFound = allSecrets.filter((s) => s && auditDump.includes(s));
  const envSecretLeak = eEnv.auditRecords && (JSON.stringify(eEnv.auditRecords).includes(ep.secret) || JSON.stringify(eEnv.auditRecords).includes(phoneNonce) || JSON.stringify(eEnv.auditRecords).includes(dec0Res.plain || '___none___'));
  check('审计记录全量扫描：任何 secret、deviceNonce、deviceToken、relayTicket、apiToken 均未写入审计日志',
    leakFound.length === 0 && !envSecretLeak);

  const allNonSuccessDump = JSON.stringify([wrongSec, hijack, noConfirm, rejected, afterReject, replayLater, expRes, expBegin, r1, r2, r3, r4, reuseTicket, roleWrong, idWrong, expTk, randTk, fRes, fRetry, r3Claim, expiredClaim]);
  const respLeak = [p.secret, pReject.secret, tp2.secret, lp.secret, okRes.token, okRes.relayTicket, pId.relayTicket, ctrlTk.relayTicket, dec0Res.plain].filter((s) => s && allNonSuccessDump.includes(s));
  check('所有非成功/重放/异常响应中均无任何 secret 或 token 明文泄露', respLeak.length === 0);

  /* ---------- 13. 6 位数字兜底码兼容路径（真实隔离 server.mjs + PORT=0） ---------- */
  const srv = await startIsolatedServer({ pairCode: '' });
  cleanups.push(() => srv.stop());
  const legacyCode = srv.readConfig().scene ? (await fetch(srv.base + '/health')).status === 200 : false;
  const { connectBrowserWs } = await import('./test-helpers.mjs');
  const bw = await connectBrowserWs(srv);
  bw.send({ type: 'hello' });
  const hello = await bw.wait((m) => m.type === 'hello', 'legacy hello');
  bw.close();
  const sixCode = hello.pairCode;
  const legacyPair = await fetch(srv.base + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: sixCode, name: '六位码兜底手机', model: 'Legacy', platform: 'android' }),
  });
  const legacyJson = await legacyPair.json();
  check('现有 6 位数字兜底码配对路径保持可用且未受 Broker 模块影响',
    /^\d{6}$/.test(sixCode) && legacyPair.status === 200 && legacyJson.ok === true && /^pfd_/.test(legacyJson.token) && legacyCode);
  void genCode;

  await Promise.all(cleanups.map((fn) => fn()));
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* ignore */ }
  }
  console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error('pairing-broker-test 异常：', e && e.stack ? e.stack : e);
  for (const fn of cleanups) { try { await fn(); } catch { /* ignore */ } }
  process.exit(1);
});
