#!/usr/bin/env node
/**
 * android-wiring-static-test.mjs — AP-6a F10–F14 接线静态契约与“明确不修改文件”零差异测试
 * 纳入 npm test / test:all；只读源码与 git show 0bd01cf，不修改任何文件、不连接设备/adb。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KT_DIR = path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'phonefloat', 'remote');

let failed = 0;
const checks = [];
const check = (name, ok, extra = '') => {
  checks.push(Boolean(ok));
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

const readKt = (name) => fs.readFileSync(path.join(KT_DIR, name), 'utf8');
const stripComments = (src) => src.replace(/("""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\/|\/\/.*$/gm, (m, str) => (str ? str : ''));
const sliceBetween = (src, startMarker, endMarker) => {
  const i = src.indexOf(startMarker);
  if (i < 0) return '';
  const j = endMarker ? src.indexOf(endMarker, i + startMarker.length) : src.length;
  return src.slice(i, j > 0 ? j : src.length);
};

// 1. 纯逻辑类零 android.*/org.json 依赖（真实可跑本地 JVM 单测）
for (const f of ['BrokerPairCrypto.kt', 'BrokerPairPayload.kt', 'RelayAuthSession.kt', 'UpdateCheckerCore.kt', 'LanSecurityPolicy.kt', 'ShareLinkPairParser.kt']) {
  const raw = readKt(f);
  check(`${f} 纯逻辑源码零 import android.* / org.json`, !/import\s+android\./.test(raw) && !/import\s+org\.json/.test(raw));
}

// 2. F12 固定签名与参数铁律
{
  const c = stripComments(readKt('BrokerPairCrypto.kt'));
  const sigs = [
    'data class TokenEnvelopeDto(',
    'fun generateDeviceNonce(): String',
    'fun generateEphemeralKeyPair(): KeyPair',
    'fun encodeUncompressedPublicKey(publicKey: PublicKey): String',
    'fun decryptTokenEnvelope(\n        privateKey: PrivateKey,\n        envelope: TokenEnvelopeDto,\n        pairingId: String,\n        deviceNonce: String\n    ): String',
  ];
  const decryptSlice = sliceBetween(c, 'fun decryptTokenEnvelope(', 'internal fun sealTokenEnvelopeDeterministic');
  check('F12 TokenEnvelopeDto 7 字段与 4 个固定公开签名（decrypt 固定 4 参数）齐全',
    sigs.every((s) => c.includes(s)) && !/decryptTokenEnvelope\([^)]*,[^)]*,[^)]*,[^)]*,/.test(c.replace(/\n|\s/g, '')));
  check('F12 加密内部用完整 UTF-8（无 .take(/substring 截断 deviceNonce）、info 35B 常量、0x7C AAD、0x3A salt、ciphertext+tag 拼接',
    !/deviceNonce\.(take|substring)/.test(c)
    && c.includes('phonefloat-broker-token-envelope-v1') && c.includes('0x7C') && c.includes('0x3A')
    && decryptSlice.includes('ctBytes + tagBytes') && decryptSlice.includes('token.length != 52') && decryptSlice.includes('startsWith("pfd_")'));
}

// 3. F13 Payload 签名与 133/333 公式
{
  const p = stripComments(readKt('BrokerPairPayload.kt'));
  check('F13 PairPayload 3 子类（Legacy/Broker/Rejected）与 parse/isAllowedPairServerUrl 固定签名齐全',
    p.includes('data class Legacy(val server: String, val code: String) : PairPayload()')
    && p.includes('data class Broker(val server: String, val pairingId: String, val secret: String, val expiresAt: Long) : PairPayload()')
    && p.includes('data class Rejected(val reason: String) : PairPayload()')
    && p.includes('fun parse(query: Map<String, String?>, nowMs: Long, releaseBuild: Boolean = true): PairPayload')
    && p.includes('fun isAllowedPairServerUrl(rawUrl: String, releaseBuild: Boolean = true): Boolean'));
  check('F13 长度与窗口契约：pp_35、secret 32、exp 窗口 (now-5000, now+600000]、133 + encServer.length ≤ 333、URI 而非字符串拼接解析',
    p.includes('"^pp_[0-9a-f]{32}$"') && p.includes('"^[A-Za-z0-9_-]{32}$"')
    && p.includes('exp > nowMs - 5_000L && exp <= nowMs + 600_000L')
    && p.includes('uriBytes != 133 + encServer.length || uriBytes > 333') && p.includes('java.net.URI'));
}

// 4. F14 Action 精确 7 种子类与固定成员签名
{
  const a = stripComments(readKt('RelayAuthSession.kt'));
  const actionBlock = sliceBetween(a, 'sealed class Action {', '\n}\n');
  const dataOrObjCount = (actionBlock.match(/^\s*(data class|object)\s+/gm) || []).length;
  check('F14 sealed class Action 源码中精确 7 个直接子类（FetchTicket/SendTicket/SendHello/RetryWithFreshTicket/SuspendMs/ClearTokenAndStop/StopAuthError）',
    dataOrObjCount === 7
    && actionBlock.includes('data class FetchTicket(val delayMs: Long = 0L) : Action()')
    && actionBlock.includes('data class SendTicket(val ticket: String) : Action()')
    && actionBlock.includes('object SendHello : Action()')
    && actionBlock.includes('data class RetryWithFreshTicket(val delayMs: Long) : Action()')
    && actionBlock.includes('data class SuspendMs(val delayMs: Long) : Action()')
    && actionBlock.includes('object ClearTokenAndStop : Action()')
    && actionBlock.includes('data class StopAuthError(val reason: String) : Action()'),
    `count=${dataOrObjCount}`);
  check('F14 RelayAuthSession 固定 7 个成员签名与 attempts 私有 set、30s 临期公式',
    /var attempts: Int = 0\s*\n\s*private set/.test(a)
    && a.includes('fun setTicket(ticket: String, expiresAtMs: Long)')
    && a.includes('fun hasUsableCachedTicket(nowMs: Long): Boolean')
    && a.includes('nowMs < expiresAtMs - 30_000L')
    && a.includes('fun onTcpOpen(nowMs: Long): Action')
    && a.includes('fun onBeforeSendAuth(ticketToSend: String): Boolean')
    && a.includes('fun onAuthResult(ok: Boolean, errorCode: String?, nowMs: Long): Action')
    && a.includes('fun onSocketClosed('));
}

// 5. F10 MainActivity 接线静态契约
{
  const m = stripComments(readKt('MainActivity.kt'));
  const applySlice = sliceBetween(m, 'private fun applyPairPayload(', 'private fun pasteFromClipboardAndPair(');
  const shareTextSlice = sliceBetween(m, 'private fun applyShareTextInput(', 'private fun applyLegacyPairPayload(');
  const pasteSlice = sliceBetween(m, 'private fun pasteFromClipboardAndPair(', 'private fun applyShareTextInput(');
  const manualPairSlice = sliceBetween(m, 'private fun onManualPairClicked(', 'private fun lanSecurityNoticeForServer(');
  const startPairSlice = sliceBetween(m, 'private fun startPair()', 'private fun startConnectionService()');
  const brokerSlice = sliceBetween(m, 'private fun startBrokerPair()', 'override fun onDestroy()');
  const handleIntentSlice = sliceBetween(m, 'private fun handlePairIntent(', 'private fun clearPendingBrokerMemory()');
  const accSlice = sliceBetween(m, 'private fun isAccessibilityEnabled()', 'private fun startPair()');

  check('F10 applyPairPayload 调带显式私网开关 parse(queryMap, nowMs, true, true) 三分流，共用函数保证清 codeEt 并弹确认框',
    applySlice.includes('BrokerPairPayloadParser.parse(queryMap, nowMs, true, true)')
    && applySlice.includes('PairPayload.Legacy') && applySlice.includes('PairPayload.Broker') && applySlice.includes('PairPayload.Rejected')
    && m.includes('applyLegacyPairPayload') && m.includes('applyBrokerPairPayload')
    && m.includes('codeEt.setText("")') && m.includes('showBrokerPairConfirmDialog(pending)'));
  check('F10 startPair 走用户批准的 LanSecurityPolicy 私网白名单校验，仍保留 6 位码与确认弹窗',
    startPairSlice.includes('LanSecurityPolicy.isAllowedPairServerUrl(base, allowPrivateLanHttp = true, releaseBuild = true)')
    && m.includes('showPairConfirmDialog(') && m.includes('lanSecurityNoticeForServer('));
  check('私网 V2 端到端二次门禁闭环：startBrokerPair 执行前复核 LanSecurityPolicy（不再误用仅 HTTPS/回环的双参 isAllowedPairServerUrl）且仍先弹确认框',
    brokerSlice.includes('LanSecurityPolicy.isAllowedPairServerUrl(p.server, allowPrivateLanHttp = true, releaseBuild = true)')
    && !brokerSlice.includes('BrokerPairPayloadParser.isAllowedPairServerUrl(p.server, true)')
    && m.includes('sb.append(lanSecurityNoticeForServer(pending.server))'));
  check('新手粘贴配对安全：仅在用户点击回调里读一次剪贴板（无后台偷读）、只弹确认框绝不直接配对落 prefs',
    pasteSlice.includes('primaryClip') && shareTextSlice.includes('ShareLinkPairParser.parseText(text, nowMs, allowPrivateLanHttp = true)')
    && !shareTextSlice.includes('prefs.edit()') && !shareTextSlice.includes('startPair()') && !shareTextSlice.includes('startConnectionService()')
    && shareTextSlice.includes('applyLegacyPairPayload') && shareTextSlice.includes('applyBrokerPairPayload')
    && manualPairSlice.includes('LanSecurityPolicy.isPrivateLanHttpUrl(base)') && manualPairSlice.includes('showPairConfirmDialog(base)'));
  {
    const lanSrc = readKt('LanSecurityPolicy.kt');
    const svcSrc = stripComments(readKt('PhoneConnectionService.kt'));
    check('私网 HTTP 受控放开边界：仅 RFC1918 三段范围且禁前导零，connectDirect 仍硬拒公网/非私网 http 明文',
      lanSrc.includes('nums[0] == 10') && lanSrc.includes('nums[1] in 16..31') && lanSrc.includes('nums[1] == 168')
      && lanSrc.includes("p.length > 1 && p[0] == '0'")
      && svcSrc.includes('scheme == "http" && !isLoopbackHost(host) && !LanSecurityPolicy.isPrivateLanIpv4(host)'));
  }
  const decIdx = brokerSlice.indexOf('decryptTokenEnvelope(');
  const prefIdx = brokerSlice.indexOf('prefs.edit()');
  const zeroIdx = brokerSlice.indexOf('p.deviceNonce = ""', prefIdx);
  const svcIdx = brokerSlice.indexOf('startConnectionService()', zeroIdx);
  check('F10 startBrokerPair 顺序铁律：解密(在 prefs 写入与清零前) → 写 prefs 4 键 → 清 secret/nonce/keypair → startConnectionService()，prefs.putString 恰好 4 键',
    decIdx > 0 && prefIdx > decIdx && zeroIdx > prefIdx && svcIdx > zeroIdx
    && (brokerSlice.match(/\.putString\(/g) || []).length === 4
    && brokerSlice.includes('decryptTokenEnvelope(kp.private, envelope, p.pairingId, p.deviceNonce)'));
  check('F10 handlePairIntent 清 intent.data 并 setIntent 防重放；deviceNonce 无 .trim()；isAccessibilityEnabled 用精确 ComponentName 比对；无障碍按钮读 getString(R.string.acc_label)',
    handleIntentSlice.includes('intent.setData(null)') && handleIntentSlice.includes('setIntent(intent)')
    && !m.includes('deviceNonce.trim()') && accSlice.includes('ComponentName') && !accSlice.includes('.contains(')
    && m.includes('getString(R.string.acc_label)') && m.includes('getSharedPreferences("pf", MODE_PRIVATE)'));
}

// 6. F11 PhoneConnectionService 接线静态契约
{
  const s = stripComments(readKt('PhoneConnectionService.kt'));
  const r1Slice = sliceBetween(s, 'private fun parseR1Response(', 'private fun connectRelay(');
  const relayConnSlice = sliceBetween(s, 'private fun connectRelay(', 'private fun handleR1Failure(');
  const openRelaySlice = sliceBetween(s, 'private fun openRelayWebSocket(', 'private fun scheduleRelayTask(');
  const relayOnOpenSlice = sliceBetween(openRelaySlice, 'override fun onOpen(', 'override fun onMessage(');
  const relayActionSlice = sliceBetween(s, 'private fun executeRelayAction(', 'private fun stopAndCloseSocketCleanly(');
  const directSlice = sliceBetween(s, 'private fun connectDirect(', 'private fun scheduleDirectReconnect(');

  check('F11 R1 解析显式读取全部 6 键（含 ok 且 getBoolean("ok")/optBoolean("ok") 校验 true）并校验 deviceId 一致与 relayUrl 合法',
    ['"ok"', '"deviceId"', '"controllerId"', '"relayTicket"', '"expiresAt"', '"relayUrl"'].every((k) => r1Slice.includes(k))
    && r1Slice.includes('optBoolean("ok", false)') && r1Slice.includes('getBoolean("ok")')
    && r1Slice.includes('deviceId != expectedDeviceId') && r1Slice.includes('isValidRelayWsUrlForDevice(relayUrl)') && r1Slice.includes('startsWith("rt_")'));
  check('F11 R1 失败契约：仅 HTTP 401 且 errorCode=="UNAUTHORIZED" 才 handleUnauthorized 清 token；RELAY_NOT_CONFIGURED 503 与 429 走 RetryWithFreshTicket 按 Retry-After',
    s.includes('err.httpStatus == 401 && err.errorCode == "UNAUTHORIZED"')
    && s.includes('err.errorCode == "RELAY_NOT_CONFIGURED"')
    && sliceBetween(s, 'private fun handleR1Failure(', 'private fun openRelayWebSocket(').includes('Action.RetryWithFreshTicket'));
  check('F11 URL 零回退：源码无 relayLocalUrl、无 prefs.getString("relayUrl")、无 "/relay" 字面量拼接、openRelayWebSocket 只连 bundle.relayUrl',
    !s.includes('relayLocalUrl') && !s.includes('prefs.getString("relayUrl"') && !s.includes('"/relay"') && !s.includes('.putString("relayUrl"')
    && openRelaySlice.includes('Request.Builder().url(bundle.relayUrl)')
    && !relayConnSlice.includes('replaceFirst("http://"') && directSlice.includes('"/device"'));
  check('F11 connectRelay 网络异常/超时分支不清 token（handleR1Failure 仅 NETWORK_ERROR → 非 401 分支）',
    s.includes('R1ParseException(0, "NETWORK_ERROR"') && r1Slice.includes('"NON_JSON_ERROR"'));
  check('F11 relay onOpen 不清 attempts、经 relaySession.onTcpOpen 驱动 relay_auth 并在 onBeforeSendAuth 成功后发送、auth_result ok 后才 SendHello',
    !relayOnOpenSlice.includes('attempts') && relayOnOpenSlice.includes('relaySession.onTcpOpen(')
    && relayActionSlice.includes('relaySession.onBeforeSendAuth(action.ticket)')
    && relayActionSlice.includes('.put("type", "relay_auth")') && relayActionSlice.includes('.put("credential", action.ticket)')
    && relayActionSlice.includes('.put("controllerId", currentRelayControllerId)')
    && openRelaySlice.includes('relaySession.onAuthResult(ok, errCode')
    && sliceBetween(relayActionSlice, 'Action.SendHello ->', 'is Action.RetryWithFreshTicket').includes('sendHello(sock)'));
  check('F11 executeRelayAction 穷举 7 种 Action（7 个 when 分支齐全）',
    ['is Action.FetchTicket', 'is Action.SendTicket', 'Action.SendHello', 'is Action.RetryWithFreshTicket', 'is Action.SuspendMs', 'Action.ClearTokenAndStop', 'is Action.StopAuthError']
      .every((b) => relayActionSlice.includes(b)));
  check('F11 保留手势/音量/MediaSession/Dedupe/CommandTimeBudget 执行与 V1/V2 ACK 逻辑',
    s.includes('ControlAccessibilityService.instance') && s.includes('mediaSession.execute(')
    && s.includes('dedupe.executeDeduped(') && s.includes('CommandTimeBudget') && s.includes('buildAckJson(')
    && ['MEDIA_ACTION_PLAY_PAUSE', 'MEDIA_ACTION_NEXT', 'MEDIA_ACTION_PREVIOUS', 'MEDIA_ACTION_SEEK_FORWARD', 'MEDIA_ACTION_SEEK_BACKWARD'].every((x) => s.includes(x)));
}

// 7. 明确不修改文件相对基线 0bd01cf 字节级 0 差异
for (const rel of [
  'android/app/src/main/AndroidManifest.xml',
  'android/app/src/main/java/com/phonefloat/remote/ScanActivity.kt',
  'android/app/build.gradle.kts',
]) {
  const baseline = execFileSync('git', ['show', `0bd01cf:${rel}`], { cwd: ROOT });
  const cur = fs.readFileSync(path.join(ROOT, rel));
  check(`零改动承诺核实：${rel} 与基线 0bd01cf 逐字节一致`, baseline.equals(cur));
}

// 8. package.json 纳入新增测试且根 dependencies/devDependencies 仍为 0
{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const t = pkg.scripts.test || '';
  const ta = pkg.scripts['test:all'] || '';
  check('F15 package.json 根 0 dependencies / 0 devDependencies，且新增 Node 测试全部纳入 test 与 test:all',
    !pkg.dependencies && !pkg.devDependencies
    && ['tools/broker-http-test.mjs', 'tools/broker-qr-ui-test.mjs', 'tools/android-wiring-static-test.mjs'].every((f) => t.includes(f) && ta.includes(f)));
}

// 9. GitHub 更新模块独立隔离约束
{
  const mRaw = readKt('MainActivity.kt');
  const m = stripComments(mRaw);
  const dlSlice = sliceBetween(m, 'private fun downloadApkWithDownloadManager(', 'override fun onResume()');
  const checkSlice = sliceBetween(m, 'private fun checkForUpdates(', 'private fun openReleasesPage()');
  const updateSources = stripComments(readKt('UpdateCheckerCore.kt'));
  check('GitHub 更新模块：配置独立存 "pf_update" 且更新函数切片绝不调用原 prefs.edit()，使用 DownloadManager 且零 FileProvider、零 Manifest 权限新增',
    m.includes('getSharedPreferences("pf_update", MODE_PRIVATE)')
    && !dlSlice.includes('prefs.edit()') && !checkSlice.includes('prefs.edit()')
    && dlSlice.includes('DownloadManager') && !mRaw.includes('FileProvider')
    && fs.readFileSync(path.join(ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8').indexOf('REQUEST_INSTALL_PACKAGES') === -1);
  check('GitHub 更新核心：API 固定 api.github.com https、下载 URL 仅白名单 github.com / *.githubusercontent.com 且 .apk 结尾、DEFAULT_REPO 指向公开仓库命名空间',
    updateSources.includes('"https://api.github.com/repos/$norm/releases?per_page=20"')
    && updateSources.includes('APK_HOSTS') && updateSources.includes('objects.githubusercontent.com')
    && /const val DEFAULT_REPO: String = "kaixinzhang349-rgb\/[A-Za-z0-9._-]+"/.test(updateSources));
}

// 10. CI 发版签名固定（跨 Release 证书一致可覆盖升级，且不触碰基线零改动的 build.gradle.kts）
{
  const ksPath = path.join(ROOT, 'android', 'ci', 'debug.keystore');
  const ksExists = fs.existsSync(ksPath) && fs.statSync(ksPath).size > 1000;
  let ignoredByGit = true;
  try { execFileSync('git', ['check-ignore', '-q', 'android/ci/debug.keystore'], { cwd: ROOT, stdio: 'ignore' }); ignoredByGit = true; } catch { ignoredByGit = false; }
  const relYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release-apk.yml'), 'utf8');
  const pinIdx = relYml.indexOf('Pin CI debug keystore');
  const buildIdx = relYml.indexOf('gradle --no-daemon --console=plain testDebugUnitTest assembleDebug');
  check('CI 固定测试签名资产存在、未被 gitignore 忽略，release-apk.yml 在 assembleDebug 前覆盖含 XDG_CONFIG_HOME 在内的全部 AGP prefs 候选路径且不篡改环境变量值',
    ksExists && !ignoredByGit && pinIdx > 0 && buildIdx > pinIdx
    && relYml.includes('KS=android/ci/debug.keystore') && relYml.includes('$HOME/.android/debug.keystore')
    && relYml.includes('$ANDROID_USER_HOME/debug.keystore') && relYml.includes('$ANDROID_PREFS_ROOT/.android/debug.keystore')
    && relYml.includes('$ANDROID_SDK_HOME/.android/debug.keystore') && relYml.includes('$TEST_TMPDIR/.android/debug.keystore')
    && relYml.includes('$XDG_CONFIG_HOME/.android/debug.keystore')
    && !relYml.includes('ANDROID_USER_HOME: ${{'));
}

console.log(`\n${checks.filter(Boolean).length}/${checks.length} 项通过`);
process.exit(failed ? 1 : 0);
