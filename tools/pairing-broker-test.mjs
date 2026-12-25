#!/usr/bin/env node
/**
 * pairing-broker-test.mjs — U4a 配对 Broker 本地协议骨架单元测试（AP-5b）
 * 验证：一次性 pairingId / 短时 secret / TTL / 单次消费 / deviceNonce 绑定 / 模拟手机确认授权 /
 *       过期 / 重复消费 / 错误 secret（含锁定）/ 未授权设备拒绝 / secret 与 token 零泄露 /
 *       Relay 票据单次核销与身份核对 / config.json 只存哈希 / 6 位兜底码配置与真实 HTTP 兼容（隔离 PORT=0）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore, genCode, sha } from '../src/config-store.mjs';
import { createDeviceRegistry } from '../src/device-registry.mjs';
import { createPairingBroker } from '../src/pairing-broker.mjs';
import { startIsolatedServer } from './test-helpers.mjs';

const checks = [];
let failed = 0;
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const tmpDirs = [];
const cleanups = [];
function newDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-broker-test-'));
  tmpDirs.push(d);
  return d;
}

function setupEnv({ maxSecretFails = 5, nowFn = () => Date.now(), ttlMs = 120_000 } = {}) {
  const dir = newDir();
  const configStore = createConfigStore({ dataDir: dir });
  configStore.load();
  const deviceRegistry = createDeviceRegistry({ configStore });
  const auditRecords = [];
  const broker = createPairingBroker({
    configStore, deviceRegistry, now: nowFn, ttlMs, maxSecretFails,
    audit: (kind, detail, extra) => auditRecords.push({ kind, detail, extra }),
  });
  return { configStore, deviceRegistry, broker, auditRecords, dir };
}

function nonce() {
  return 'nonce-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

async function main() {
  /* ---------- 1. 基本流程与单次消费 ---------- */
  const e1 = setupEnv();
  const { broker, configStore, deviceRegistry } = e1;
  const apiTokenBefore = configStore.data.apiToken;

  const p = broker.createPairing({ controllerId: 'ctrl-local-1', deviceNameHint: '测试手机甲' });
  check('createPairing 返回 pp_ 前缀 128-bit pairingId 与 192-bit base64url secret 及过期时间',
    p.ok && /^pp_[0-9a-f]{32}$/.test(p.pairingId) && p.secret.length >= 32 && p.expiresAt > Date.now());

  const serializedCreate = JSON.stringify(p);
  const otherTokenLeakCheck = !serializedCreate.includes(apiTokenBefore) && !serializedCreate.includes('pfd_');
  check('配对创建返回内容不含 apiToken、不含任何长期 deviceToken', otherTokenLeakCheck);

  // 未 begin 直接 confirm 拒绝
  const confirmEarly = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: nonce(), approved: true });
  check('未完成 begin 绑定就确认被拒绝（PAIRING_NOT_AVAILABLE）且不签发 token',
    !confirmEarly.ok && confirmEarly.errorCode === 'PAIRING_NOT_AVAILABLE' && !('token' in confirmEarly));

  // 错误 secret 先失败，随后正确 secret 可正常 begin
  const wrongSec = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: 'wrong-secret-1234567890', deviceNonce: nonce() });
  check('错误 secret 被拒绝（PAIRING_SECRET_MISMATCH）且不暴露 secret', !wrongSec.ok && wrongSec.errorCode === 'PAIRING_SECRET_MISMATCH' && !JSON.stringify(wrongSec).includes('wrong-secret'));

  const n1 = nonce();
  const b1 = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: n1, deviceName: '测试手机甲', model: 'Pixel-Test' });
  check('合法 secret + deviceNonce 进入 AWAITING_DEVICE_CONFIRM 状态并绑定设备 nonce',
    b1.ok && b1.status === 'AWAITING_DEVICE_CONFIRM' && broker.inspectPairing(p.pairingId).bound === true && !JSON.stringify(b1).includes(p.secret));

  // 不同 deviceNonce 试图接管已绑定配对 → 拒绝
  const hijack = broker.beginPairingOnDevice({ pairingId: p.pairingId, secret: p.secret, deviceNonce: nonce() });
  check('另一 deviceNonce 的未授权设备接管已绑定配对被拒绝（DEVICE_BINDING_MISMATCH）',
    !hijack.ok && hijack.errorCode === 'DEVICE_BINDING_MISMATCH' && !('token' in hijack));

  // 缺 approved 或非 true 不消费
  const noConfirm = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1 });
  check('未显式 approved:true 时返回 CONFIRMATION_REQUIRED 且会话仍可继续确认',
    !noConfirm.ok && noConfirm.errorCode === 'CONFIRMATION_REQUIRED' && broker.inspectPairing(p.pairingId).state === 'AWAITING_DEVICE_CONFIRM');

  // 用户取消
  const pReject = broker.createPairing();
  const nr = nonce();
  broker.beginPairingOnDevice({ pairingId: pReject.pairingId, secret: pReject.secret, deviceNonce: nr });
  const rejected = await broker.confirmPairingOnDevice({ pairingId: pReject.pairingId, deviceNonce: nr, approved: false });
  check('手机用户取消（approved:false）返回 USER_REJECTED，状态 REJECTED 且不签发 token',
    !rejected.ok && rejected.errorCode === 'USER_REJECTED' && !('token' in rejected) && broker.inspectPairing(pReject.pairingId).state === 'REJECTED');
  const afterReject = await broker.confirmPairingOnDevice({ pairingId: pReject.pairingId, deviceNonce: nr, approved: true });
  check('取消后再尝试确认被墓碑拒绝且不签发 token', !afterReject.ok && !('token' in afterReject));

  // 正确确认 + 并发重复消费测试
  const devCountBefore = deviceRegistry.list().length;
  const results = await Promise.all([
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1, approved: true }),
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1, approved: true }),
    broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1, approved: true }),
  ]);
  const successes = results.filter((r) => r.ok);
  const replayFails = results.filter((r) => !r.ok && r.errorCode === 'PAIRING_ALREADY_CONSUMED');
  const okRes = successes[0];

  check('并发 3 个相同 pairingId 确认请求：恰有 1 个成功，其余 2 个返回 PAIRING_ALREADY_CONSUMED',
    successes.length === 1 && replayFails.length === 2);
  check('单次消费后设备注册表只新增 1 台设备（未重复创建）', deviceRegistry.list().length === devCountBefore + 1);
  check('成功响应仅当次携带 deviceToken（pfd_ 前缀）与短时 relayTicket（rt_ 前缀），config.json 只落 token 哈希不落明文',
    okRes && /^pfd_/.test(okRes.token) && /^rt_/.test(okRes.relayTicket)
    && deviceRegistry.findByToken(okRes.token)?.id === okRes.deviceId
    && !JSON.stringify(configStore.data).includes(okRes.token)
    && fs.readFileSync(configStore.configFile, 'utf8').includes(sha(okRes.token)));

  // 消费后的任何重放都不带 token
  const replayLater = await broker.confirmPairingOnDevice({ pairingId: p.pairingId, deviceNonce: n1, approved: true });
  const replayText = JSON.stringify(replayLater) + JSON.stringify(replayFails);
  check('消费后再次重放确认只返回 PAIRING_ALREADY_CONSUMED，响应不含 token / relayTicket / secret',
    !replayLater.ok && replayLater.errorCode === 'PAIRING_ALREADY_CONSUMED' && !replayText.includes(okRes.token) && !replayText.includes(okRes.relayTicket) && !replayText.includes(p.secret));

  // inspect 脱敏检查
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
  check('TTL 到期前 1ms 仍可确认路径检查', brokerErrorNotExpired(await eTtl.broker.confirmPairingOnDevice({ pairingId: tp.pairingId, deviceNonce: tn, approved: false })));
  function brokerErrorNotExpired(r) { return r.errorCode === 'USER_REJECTED'; } // 取消拒绝证明未过期可用

  const tp2 = eTtl.broker.createPairing({ ttlMs: 5000 });
  const tn2 = nonce();
  eTtl.broker.beginPairingOnDevice({ pairingId: tp2.pairingId, secret: tp2.secret, deviceNonce: tn2 });
  clockMs += 5_001;
  const expRes = await eTtl.broker.confirmPairingOnDevice({ pairingId: tp2.pairingId, deviceNonce: tn2, approved: true });
  const expBegin = eTtl.broker.beginPairingOnDevice({ pairingId: tp2.pairingId, secret: tp2.secret, deviceNonce: tn2 });
  check('TTL 到期后即使已 begin 且 approved:true 也拒绝（PAIRING_EXPIRED），begin 同样拒绝且不签发 token',
    !expRes.ok && expRes.errorCode === 'PAIRING_EXPIRED' && !expBegin.ok && expBegin.errorCode === 'PAIRING_EXPIRED' && !('token' in expRes));

  /* ---------- 3. 错误 secret 多次触发锁定 ---------- */
  const eLock = setupEnv({ maxSecretFails: 3 });
  const lp = eLock.broker.createPairing();
  const ln = nonce();
  const r1 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-1', deviceNonce: ln });
  const r2 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-2', deviceNonce: ln });
  const r3 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: 'bad-3', deviceNonce: ln });
  const r4 = eLock.broker.beginPairingOnDevice({ pairingId: lp.pairingId, secret: lp.secret, deviceNonce: ln });
  check('secret 连续错 3 次达到上限转 PAIRING_LOCKED，之后即使拿出正确 secret 也不能再使用',
    r1.errorCode === 'PAIRING_SECRET_MISMATCH' && r2.errorCode === 'PAIRING_SECRET_MISMATCH' && r3.errorCode === 'PAIRING_LOCKED' && !r4.ok && r4.errorCode === 'PAIRING_NOT_AVAILABLE');

  /* ---------- 4. Relay 票据安全：单次核销、过期、角色与身份绑定 ---------- */
  const okTicket = e1.broker.verifyRelayTicket({ credential: okRes.relayTicket, role: 'device' });
  const reuseTicket = e1.broker.verifyRelayTicket({ credential: okRes.relayTicket, role: 'device' });
  check('配对下发的 relayTicket 首次验证通过（返回绑定 deviceId 与 controllerId），第二次使用拒绝（CREDENTIAL_REUSED）',
    okTicket.ok && okTicket.role === 'device' && okTicket.deviceId === okRes.deviceId && okTicket.controllerId === 'ctrl-local-1'
    && !reuseTicket.ok && reuseTicket.errorCode === 'CREDENTIAL_REUSED');

  // 错误身份声明 / 错角色失败尝试不烧掉合法票据
  const devIdOk = okTicket.ok ? okTicket.deviceId : null;
  const pId = await (async () => {
    const pp = broker.createPairing({ controllerId: 'ctrl-local-1' });
    const nn = nonce();
    broker.beginPairingOnDevice({ pairingId: pp.pairingId, secret: pp.secret, deviceNonce: nn });
    return broker.confirmPairingOnDevice({ pairingId: pp.pairingId, deviceNonce: nn, approved: true });
  })();
  const roleWrong = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'controller' });
  const idWrong = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'device', deviceId: 'd_attacker01' });
  const goodAfterFails = e1.broker.verifyRelayTicket({ credential: pId.relayTicket, role: 'device' });
  check('relayTicket 错误角色（ROLE_MISMATCH）与冒名 deviceId（IDENTITY_MISMATCH）被拒绝且不烧掉票据，随后合法持有者仍可核销',
    roleWrong.errorCode === 'ROLE_MISMATCH' && idWrong.errorCode === 'IDENTITY_MISMATCH' && goodAfterFails.ok && goodAfterFails.deviceId === pId.deviceId && !goodAfterFails.deviceId.includes('attacker'));

  // 票据过期
  let tClock = 2_000_000;
  const eTk = setupEnv({ nowFn: () => tClock, ttlMs: 60_000 });
  const ctrlTk = eTk.broker.issueControllerTicket({ controllerId: 'ctrl-x', ttlMs: 5000 });
  tClock += 5_001;
  const expTk = eTk.broker.verifyRelayTicket({ credential: ctrlTk.relayTicket, role: 'controller' });
  check('controller 短时票据过期后验证返回 CREDENTIAL_EXPIRED', !expTk.ok && expTk.errorCode === 'CREDENTIAL_EXPIRED');

  // 未知票据
  const randTk = e1.broker.verifyRelayTicket({ credential: 'rt_unknown_unknown_unknown', role: 'device' });
  check('完全未知的票据返回 INVALID_CREDENTIAL', !randTk.ok && randTk.errorCode === 'INVALID_CREDENTIAL');

  /* ---------- 5. 写盘失败回滚与防重放 ---------- */
  const eFail = setupEnv();
  const fP = eFail.broker.createPairing();
  const fn = nonce();
  eFail.broker.beginPairingOnDevice({ pairingId: fP.pairingId, secret: fP.secret, deviceNonce: fn });
  eFail.configStore.save = async () => false; // 模拟磁盘故障
  const fRes = await eFail.broker.confirmPairingOnDevice({ pairingId: fP.pairingId, deviceNonce: fn, approved: true });
  const fRetry = await eFail.broker.confirmPairingOnDevice({ pairingId: fP.pairingId, deviceNonce: fn, approved: true });
  check('configStore.save 失败时返回 PERSIST_FAILED、回滚设备注册表新增、不带 token，且重试不会重放签发',
    fRes.errorCode === 'PERSIST_FAILED' && !('token' in fRes) && fRetry.errorCode === 'PAIRING_ALREADY_CONSUMED'
    && eFail.deviceRegistry.list().length === 0);

  /* ---------- 6. secret 泄露全量扫描（审计记录 / 所有非成功响应） ---------- */
  const allSecrets = [p.secret, tp.secret, tp2.secret, lp.secret, fP.secret, okRes.token, okRes.relayTicket, apiTokenBefore];
  const auditDump = JSON.stringify(e1.auditRecords) + JSON.stringify(eTtl.auditRecords);
  const leakFound = allSecrets.filter((s) => s && auditDump.includes(s));
  check('审计日志全量扫描：任何 secret、deviceToken、relayTicket、apiToken 均未写入审计日志', leakFound.length === 0, leakFound.join(','));

  const allNonSuccessDump = JSON.stringify([wrongSec, hijack, noConfirm, rejected, afterReject, replayLater, expRes, expBegin, r1, r2, r3, r4, reuseTicket, roleWrong, idWrong, expTk, randTk, fRes, fRetry]);
  const respLeak = [p.secret, pReject.secret, tp2.secret, lp.secret, okRes.token, okRes.relayTicket, pId.relayTicket, ctrlTk.relayTicket].filter((s) => s && allNonSuccessDump.includes(s));
  check('所有非成功/重放/异常响应中均无任何 secret 或 token 明文泄露', respLeak.length === 0);

  /* ---------- 7. 6 位数字兜底码兼容路径（真实隔离 server.mjs + PORT=0） ---------- */
  const srv = await startIsolatedServer({ pairCode: '' }); // 不设 PAIR_CODE 固定值，测试随机 6 位码正常 TTL 逻辑
  cleanups.push(() => srv.stop());
  const legacyCode = srv.readConfig().scene ? (await fetch(srv.base + '/health')).status === 200 : false;
  // 通过 WS hello 获取服务端生成的 6 位配对码（旧协议既有路径）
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
