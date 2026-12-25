# PhoneFloat AP-6a 实施说明（隔离施工分支 `ap6a-construction`）

> 本文是仓库内工程说明；最终交付的 13 项完整施工报告、退出码证据路径与 SHA256 清单同时放在工作区根目录（仓库外）。所有代码改动都在隔离副本 `work/phonefloat-ap6a` 的分支 `ap6a-construction` 上完成，原 AP-5 基线仓库 `work/phonefloat`（`main` `0bd01cf`、102 受控文件）保持零改动。

## 1. 模块映射（F01–F15 + 用户追加模块）

| 模块 | 文件 | 实现要点 | 测试覆盖 |
|---|---|---|---|
| F01 Broker 信封与票据 | `src/pairing-broker.mjs` | ECDH P-256 + HKDF-SHA256（35B info、0x3A salt）+ AES-256-GCM（0x7C AAD）`sealTokenEnvelope`；begin/confirm 强制 secret 共享 failCount；confirm 固定 8 键/信封 7 键、30s 窗口 2 次同密文重取；`isDeviceAllowed` 仅作用 `device` 角色；`issueDeviceTicket` 内部 5 键；容量 `PAIRING_CAPACITY`/`TICKET_CAPACITY` | `tools/pairing-broker-test.mjs`（55/55） |
| F05 审计脱敏 | `src/audit-log.mjs` | query key 脱敏含 `deviceNonce`；`rt_` 票据脱敏为 `rt_<redacted>`；`extra` 黑名单补 `nonce`（修复 `extra.deviceNonce` 明文落盘缺陷） | `pairing-broker-test` 脱敏与落盘全量扫描 |
| F04 Relay 复合键与踢线 | `relay/relay-server.mjs` | `devKey = controllerId:deviceId` 隔离同名跨控制器；`relay_kick_device` 发 `device_removed` + close `4412`、他人设备 `NOT_BOUND`、不存在幂等静默；保留 `IDENTITY_MISMATCH` 与 `127.0.0.1`/`port:0` 硬限制 | `tools/relay-test.mjs`（62/62） |
| F03 Relay Client | `src/relay-client.mjs` | **0 import** 保持；`sendControl` 仅白名单 `relay_kick_device` 返回 `rawSend` 布尔、离线不缓存；`connect()` 在 `getCredential` 前拦截非回环 `ws://` | `relay-test`（含 WSS spy 0 调用断言） |
| F06 限速模块 | `src/broker-rate-guard.mjs`（新） | 固定窗口 `{ check, peek }`；单次 `check` 计数 `requests`/`fails`，`peek` 只读预检余量；`maxKeys` 有界保守拒绝 | `broker-http-test.mjs` F06 假时钟单测与 HTTP 阈值实测 |
| F02 Controller / WAL / RPC | `src/shared-controller.mjs` | WAL 启动第一行同步恢复（先于 save/listen/RPC/relayClient/定时器）；坏行与半行拒启动；`revokeAndRemoveDevice` 固定 8 键 4 枚举；`securityDegraded` 降级只锁新配对、保留正常指令并自动重试；`controllerId` 36 字符持久化 fail-closed；R1 只读 `relayPublicUrl` 先验后签票固定 6 键、失败 3 键；P1 4 键、P2 8 键、B1 5 键；内部 `127.0.0.1:0` RPC + `createInternalBrokerRpcVerifyAuth` fail-closed | `tools/broker-http-test.mjs`（78/78，含真实子进程 R-REV-7 全组） |
| F07 薄入口 | `server.mjs` | 读 `PAIR_BROKER_HTTP`/`RELAY_ENABLED`（仅 `'1'`/`'true'` 开）与 URL/内部密钥环境变量；默认 banner 与 `PF_READY` 不变；开启才追加 2 行提示；不打印内部密钥 | `broker-http-test` 内 `server.mjs` 真实子进程默认/开启两用例 |
| F08/F09 Web 二维码 | `web/office.js`、`web/index.html` | `pairQrModeSelect` 默认 `legacy`；96 旧 DOM ID 全保留；`broker` 模式 B1 闭包 secret、B2 状态轮询、`qrCacheKey` 纳入 mode/pairingId/expiresAt、终态清 secret 隐藏码、失败不降级画旧码、`securityDegraded` 提示条 | `tools/broker-qr-ui-test.mjs`（17/17，无头 Chrome + 真 P1/P2/R1 闭环） |
| F13 Payload 解析 | `android/.../BrokerPairPayload.kt`（新） | 纯 Kotlin `java.net.URI`，`PairPayload` 3 子类，非回环 http 双 build 模式均拒，133+encServer ≤333 恒等式 | `BrokerPairPayloadTest.kt`（9/9） |
| F12 信封加解密 | `android/.../BrokerPairCrypto.kt`（新） | 纯 JCA 手写 RFC 5869 HKDF + AES-GCM + 曲线点校验，4 参数 `decryptTokenEnvelope`；长度/字节/固定向量正反向/48 与 28 反截断负例/篡改/200 随机往返/额外 2 组 Node 跨语言向量 | `BrokerPairCryptoTest.kt`（8/8，内含 200 随机往返） |
| F14 Relay 认证状态机 | `android/.../RelayAuthSession.kt`（新） | 精确 7 种 `Action`（编译期 `when` 无 else 穷举证明）；发出即烧、临期 30s、TCP open 不清 attempts、4409/replaced ≥60s、4412 与 device_removed 各自触发幂等 ClearTokenAndStop、4401 重换票 | `RelayAuthSessionTest.kt`（11/11） |
| F10 MainActivity | `android/.../MainActivity.kt` | V1/V2 分流确认弹窗、begin/confirm、先解密后原子写原 prefs 4 键再清内存启动服务、取消不改旧 prefs、清 intent.data + setIntent、统一 URL 校验、精确 ComponentName 无障碍检测 | JVM 纯核心测试 + `android-wiring-static-test.mjs`（27/27 含零改动校验） |
| F11 连接服务 | `android/.../PhoneConnectionService.kt` | `transportMode`（auto/direct/relay）单活跃 WS generation 隔离；R1 6 键解析与精确 401 `UNAUTHORIZED` 清 token；URL 零回退；`relay_auth` 首帧与 7 Action 穷举；保留手势/音量/MediaSession/Dedupe/预算/ACK 形状 | `android-wiring-static-test.mjs` 静态契约 + assembleDebug 编译 |
| F15 测试与文档 | `package.json`、`tools/`、`docs/` | 根 0 dependencies/devDependencies；全部新增测试纳入 `test` 与 `test:all`；契约文档更新到 v3 | 两轮 `npm run test:all` 全绿 |
| GitHub 更新（追加需求 1） | `android/.../UpdateCheckerCore.kt`（新）、`MainActivity.kt` | 默认仓库 `kaixinzhang349-rgb/phonefloat` 可改；严格 owner/repo 与 URL 白名单、内置限深 JSON 解析器、SemVer 比较、预发布开关；设置存独立 `pf_update`；系统 `DownloadManager` 下载 APK 由用户手动确认安装；0 Manifest 改动、无 FileProvider | `UpdateCheckerCoreTest.kt`（9/9）+ 静态隔离断言 |
| GitHub Actions 发版（追加需求 2） | `.github/workflows/release-apk.yml`（新）、`.github/workflows/ci.yml`、`README.md` | `v*` tag 或手动触发 → CI 内对齐 tag 版本号 → JVM 测试门禁 → 构建 APK → 发布 GitHub Release（预发布 tag 标 prerelease、幂等 clobber）；`ci.yml` 显式运行全部 14 个 Node 套件 + Android 构建测试 | 临时 PyYAML + 嵌入 Python AST 校验；推 GitHub 后由 GitHub Actions 实际执行 |

## 2. A 类普通缺陷修复记录（直接修并补回归测试，不降低任何旧测试标准）

1. **`CREDENTIAL_REUSED` 退化**：F01 初期 `pruneTickets` 在容量预清理时删掉 `t.used` 未过期票据，导致重放已用票返回 `INVALID_CREDENTIAL`。改为只删过期票，单独 `fix` 提交（`ba69d1e`，未 amend）并补防回归断言。
2. **审计 `extra.deviceNonce` 泄露**：F05 `extra` key 黑名单原本含 `token|secret|hash|key|ticket|password|paircode` 缺 `nonce`，导致 `extra.deviceNonce` 未过滤写入审计。黑名单补 `nonce`，补 query 与 extra 双注入及落盘扫描测试（54/55→55 全绿）。
3. **超限 body 连接重置**：原 `readJson` 超 4096B 直接 `req.destroy()`，客户端收到 ECONNRESET 而非 400 JSON。改为排空流并 `settled` 防重复 resolve；P1 超限测试断言 HTTP 400 固定 3 键 `BAD_REQUEST`。
4. **`ws-codec` `closed` 吞帧陷阱**：`disconnectDeviceClients` 若先置 `closed=true` 会导致 `sendJson`/`close` 内部直接 return。改为先 `removeDeviceSocket` → `sendJson(device_removed)` → `close(4412)` → 兜底清理；R-REV-2 断言手机确实收到 JSON 与 4412 close。
5. **测试脚本自身问题（不冒充产品缺陷）**：
   - `makeRelayPhone` 的 `waitClose` 等待项无 `pred` 字段导致消息到达时抛 `TypeError` → 过滤 `w.kind === 'msg'`。
   - `pairEnvelopeHttp` 误把非秘密 `pairingId` 放进 `trackSecret` 导致脱敏扫描误报 → 只跟踪真正秘密值。
   - `R-REV-6` 模拟手机默认 `autoAck:true` 在撤销前把命令自动 ACK 成功 → 改 `autoAck:false` 验证撤销把在途命令结算 `UNKNOWN`、迟到伪造 ACK 0 次进入 `commandManager`。
6. **confirm 落盘 reject 回滚兜底**：原 `confirmPairingOnDevice` 直接 `await configStore.save()`，若 `save` 返回的 Promise reject（抛异常而非返回 false）会跳过设备回滚并以未捕获异常结束请求。改为 `configStore.save().catch(() => false)` 与 `false` 统一走 `PERSIST_FAILED` 回滚分支，并在 `broker-http-test.mjs` 新增「save reject 也返回 500 `PERSIST_FAILED` 3 键且注册表长度不变」用例（`broker-http-test` 由 77 增至 **78/78**）。
7. **Android 编译与单测过程修复**：
   - `UpdateCheckerCore.kt` 文件级私有 `SimpleJsonParser` 引用不到 object 内 `private const MAX_DEPTH` → 改为构造函数 `maxDepth` 参数传入。
   - `UpdateCheckerCoreTest` 把含点号的 `owner.name-1` 误写成合法正例（GitHub owner 规则不允许点号）→ 改合法正例并把点号 owner 加入拒绝负例。
8. **CI 静态护栏回归**：把 `ci.yml` 各测试步骤合并为 `npm run test:all` 后触发 `b-guard-test`「CI 必须显式含 `b-guard-test.mjs`」断言（39/40）。改为在 `ci.yml` 中**显式逐条列出全部 14 个测试脚本**（不降覆盖、不删护栏断言）并独立 `fix(ci)` 提交（`2b990b9`）→ `b-guard` 恢复 40/40。
9. **测试静态工具自身转义问题**：`android-wiring-static-test.mjs` 的注释剥离正则会截断字符串中的 `https://` → 改为字符串字面量优先的 tokenizer 正则（不改动被测源码）。

## 3. B 类 AP-6a 范围内设计细化记录

### B-1：F06 `createRateGuard` 增加只读 `peek(key)` 并精确区分「预检」与「记账」
- **原设计**：v3 §10.1 规定 `createRateGuard(...) → { check(key, isFailure=false) → { allowed, retryAfterSec, remaining } }`，P1/P2 阈值 `maxRequests:20/maxFails:10`，未给出 `check` 内部 `requests`/`fails` 计数与预检配合的伪代码。
- **问题**：若把每次调用都定义为 `requests += 1` 并用 `check` 既做入口预检又在失败后记 `isFailure:true`，一次失败请求会被计 2 次 `requests`；反之若只在入口 `check(ipKey,false)` 从不记失败，`maxFails:10` 形同虚设。
- **新方案**：`check` 保持原语义与返回 3 键形状不变（单次调用 `requests+=1`、`isFailure` 时 `fails+=1`）；新增只读 `peek(key)` 返回同 3 键形状但不改桶计数（已有桶 `allowed = requests < maxRequests && fails < maxFails`）。F02 入口先 `peek`（余量不足直接 429 不进 broker），业务完成后用 `check` 单次记账（记账越限兜底也返回 429）。同时 `clientIpKey` 收紧为仅回环反代且 `net.isIP` 合法单 IP 才采信 `X-Real-IP`（`resolveBrokerRateLimitIp` 导出纯函数单测）。
- **旧功能影响**：零（`check` 行为与 F06 原语义一致；`peek` 为新增纯增量方法；旧 `/api/pair` 限速逻辑未动）。
- **新增测试与结果**：`peek` 多次调用 `remaining` 不变、满额 `allowed=false`；`X-Real-IP` 防伪造 5 例；HTTP P1 `maxRequests=20`（前 20 次 410、21/22 次 429 且 `begin` 调用恰 20 次）、`maxFails=10`（10 个不同会话各错 1 secret 均 403、第 11/12 次预检 429 且 `begin` 调用恰 10 次）；R1 未认证 IP 10 次 401、11/12 次 429。全部 PASS。

### B-2：`RelayAuthSession` 未逐字列明的错误码映射与 `attempts` 生命周期补全
- **原设计**：v3 §5.5/§6.2 明确 `ok`→`attempts=0`+`SendHello`、三类凭证错误与 4401→重新调 R1 换票、`4412`/`device_removed`→`ClearTokenAndStop`、`4409`/`replaced`→≥60s `SuspendMs`、`onTcpOpen` 不清 `attempts`，未逐一指定 `relay_auth_result` 内 `DEVICE_REVOKED`、`IDENTITY_MISMATCH` 及 `setTicket` 对 `attempts` 的影响。
- **新方案**：
  - `setTicket` 只重置 `dispatched`/`authenticated` 不清 `attempts`（否则每次换票都清零失败预算，`onTcpOpen` 不清 `attempts` 与连续失败退避将永远失效）；只有 `onAuthResult(ok=true)` 清零 `attempts`。
  - `relay_auth_result` 内 `DEVICE_REVOKED` → 幂等终态 `ClearTokenAndStop`（设备明确被撤销，避免拿已失效 token 不断 R1 换票）；`IDENTITY_MISMATCH`/`ROLE_MISMATCH` → 幂等终态 `StopAuthError`（停止报错但不清 token，对齐 §10.2 R1 `IDENTITY_MISMATCH`「停止报错」与「401 UNAUTHORIZED 才清 token」）。
  - 终态（`ClearTokenAndStop`/`StopAuthError`）记录 `terminalAction`，后续回调幂等返回同一终态，避免 relay 先发 `relay_auth_result` 再 close `4401` 的连发时序把终态覆盖成重试动作。
- **旧功能影响**：仅新增模块内部规则，不影响既有代码。
- **新增测试与结果**：`RelayAuthSessionTest` 覆盖终态幂等、换票不清 attempts、4401 无 auth_result 计数、三类身份错误边界等，11/11 PASS。

### B-3：`BrokerPairPayloadParser` 严格白名单细化
- **原设计**：V2 不混放 `code`/token，`server` 无 userinfo/fragment，host 为 `{"127.0.0.1","localhost","[::1]"}` 允许 `http`。
- **新方案**：V2 仅允许 5 个声明键 `{v,server,pairingId,secret,exp}`（未知键直接 `Rejected`）；`server` 额外拒绝 query（避免 `$base/api/relay-ticket` 拼接进 query）；`exp` 要求 13 位数字字符串保证 133 字节恒等式精确成立；对 `java.net.URI.getHost()` 在 JDK 上对 IPv6 是否带方括号两种表现（`[::1]` / `::1`）都识别为回环（不接受其它形似 host 如 `127.0.0.1.evil.com`）。
- **旧功能影响**：合法 V1 6 位码 URI 与合法 V2 URI 100% 兼容；仅拒绝畸形/参数污染输入。测试 9/9 PASS。

### B-4：F11 `transportMode` 存储与 `auto` 回退冷却策略
- **原设计**：`transportMode` 支持 `auto`/`direct`/`relay`，`auto` 可回退直连；`SharedPreferences("pf")` 原 4 键不变；`RELAY_NOT_CONFIGURED` 按 Retry-After 退避，不回退把 `/device` 当 Relay。
- **新方案**：`transportMode` 作为可选只读键（缺省 `'auto'`）读取，写入配对 4 键时绝不写入它。`auto` 模式 R1 非致命失败（超时/网络错、5xx、429、503 `RELAY_NOT_CONFIGURED`、非 JSON 401）在**内存**设 `relayCooldownUntilMs`（`max(Retry-After 或默认退避, 30s)`）并立即走 `connectDirect()`（纯 `/device` 协议 + `hello`），冷却到期后下一次 `connect()` 重新优先尝试 R1。严格 `relay` 模式绝不回退直连，按 `RetryWithFreshTicket(retryAfterMs)` 退避。非 JSON 401 / 超时不调 `handleUnauthorized()` 清 token。
- **旧功能影响**：在默认未开启 `PAIR_BROKER_HTTP` 的旧服务端上，`auto` 首次 R1 收到通用 `/api/` 401（无 JSON `errorCode`）→ 自动走 `connectDirect()` 直连 `/device`，完整保留旧 6 位码直连手机的可用性；冷却 30s 避免反复打 R1 触发 12/min 设备桶。

### B-5：GitHub Actions 自动发版在 CI 工作区对齐 `versionName`/`versionCode` 并采用 debug 签名产物
- **原设计（追加需求）**：仓库附 Actions 工作流，打 tag 自动构建 APK 并发布 Release，APP 比对 Release tag 检查更新；`android/app/build.gradle.kts` 在 F15 明确零改动。
- **问题**：源码 `versionName` 固定为 `"0.2.2"`。若发 tag `v0.2.3` 而不改构建内 `versionName`，用户下载安装该 APK 后本机版本仍是 `0.2.2`，APP 每次检查都会认为 `v0.2.3` 是更新而重复弹窗；且 Android 降级保护要求 `versionCode` 递增。
- **新方案**：`release-apk.yml` 在 runner 上、仅 CI 工作区内用 Python 将 `build.gradle.kts` 的 `versionName` 替换为 tag 版本并设 `versionCode = major*1_000_000 + minor*10_000 + patch`，再执行 `testDebugUnitTest` 与 `assembleDebug`（测试不过不发 Release）；tag 含 `-` 传 `--prerelease`；已存在同名 Release 时 `--clobber` 覆盖同名 APK 支持安全重跑。发布资产为 debug 签名 APK 并在 README 显著说明签名与跨签名覆盖安装限制。
- **旧功能影响**：仓库源码 `build.gradle.kts` 与本地构建行为零变化。

### B-6：用户批准的 RFC1918 私网 HTTP 受控例外与新手一键分享/粘贴模块（v0.2.4）
- **原设计（v3 锁定边界）**：`BrokerPairPayloadParser.isAllowedPairServerUrl` 仅允许 HTTPS 或回环 HTTP；`MainActivity.startPair` 与 `PhoneConnectionService.connectDirect` 均硬拒非回环 `http://`；`BLOCKED-COMPAT` 记录非回环明文 HTTP 被拒。网页默认 QR 用 `location.origin`（常为用户打开的 `http://127.0.0.1`）。
- **问题**：在家庭/办公室 Wi-Fi（无 HTTPS 证书）下，手机扫链接/点链接全部被非回环 HTTP 门禁拒绝，且二维码常默认携带 `127.0.0.1`（手机扫了连自己），新手根本无法直接用；而给同事或豆包/WorkBuddy「丢链接即配」缺少链接文本复制、网页引导和 APP 粘贴识别入口。
- **新方案（经用户在 2026-12-25 结构化询问中明确选择「私网 IP 受控放开+弹窗确认」）**：
  - 新增纯 Kotlin `LanSecurityPolicy.kt`：仅允许 RFC1918 三段 IPv4 **数字字面量**（`10/8`、`172.16/12`、`192.168/16`）的 `http://`，严格拒绝前导零/八进制/十六进制/十进制整数 IP、一切域名形式 `http://`、userinfo/query/fragment/端口 0；`BrokerPairPayloadParser` 保留原 3 参严格 `parse`（`allowPrivateLanHttp=false` 默认）并新增显式第 4 参重载；`MainActivity` 与 `PhoneConnectionService.connectDirect` 显式启用 `allowPrivateLanHttp=true`，公网 IP/域名 HTTP 仍硬拒。
  - 所有私网明文配对（含手动输入点「配对并连接」）必须经过带「局域网明文风险提示」的确认弹窗；取消/失败不改旧 `pf` prefs；V2 信封加密本身保护 token 明文。
  - 电脑端新增「一键分享给同事 / 新手」卡片：`publicState` 仅向已认证浏览器 WS 提供非回环 IPv4 候选与 `bindHost`（`192.168` 优先排序），含 secret 的链接与 AI 文案只存闭包 `shareState`（`clearBrokerSecret` 同步清空），绝不写 DOM `innerHTML`/属性/`title`。
  - 新增静态引导页 `/connect.html` + `/connect.js`：参数优先从 `location.hash` 读取（不进 HTTP 请求与访问日志），监听 `hashchange` 实时刷新；内嵌 AI 可读纯文本参数块与 `/health` 检查说明；支持 APP 唤起大按钮、手动复制兜底、二维码与 APK 下载按钮。
  - APP 新增 `ShareLinkPairParser.kt`（纯 Kotlin）与粘贴输入框/剪贴板按钮：只在用户点击时读剪贴板；能从混杂中文文案中准确切分 ASCII URL、跳过 APK 等非配对链接并识别分行标签文本；解析结果一律进确认弹窗。
- **旧功能影响**：HTTPS、回环 HTTP、V2 严格三参解析、老二维码公式与 96 个基线 DOM ID 完全不变；`AndroidManifest.xml` 保持与基线逐字节一致（`phonefloat://pair` intent-filter 基线已有，0 权限新增）。仅 App 实际配对路径对 RFC1918 私网 HTTP 从「硬拒」变为「明文强提醒确认后允许」，公网明文不变仍硬拒。
- **新增测试与结果**：JVM 新增 `LanSecurityPolicyTest`（8 项）与 `ShareLinkPairParserTest`（12 项），连同旧 65 项共 **85/85 PASS**；`android-wiring-static-test` 由 27 扩至 **31/31 PASS**（新增纯 Kotlin 零依赖、剪贴板仅点击读取/不直连接、私网范围字面量断言）；`broker-qr-ui-test` 由 17 扩至 **22/22 PASS**（新增智能地址、hash 参数不进 HTTP 前缀、引导页真实 Chrome 渲染与 AI 纯文本、过期/公网明文/回环三边界、V2 剪贴板含参而 DOM 零 secret）。开发过程中上述测试曾真实抓到中文句号紧贴 URL 粘连参数、剪贴板复制文案标签带括号说明、链接本地地址默认首选、同文档 hash 变化未刷新与 disabled class 未移除等问题，均已查明根因修复后全绿。

## 4. 持久化数据结构与位置

| 文件 / 存储 | 内容 | 说明 |
|---|---|---|
| `<DATA_DIR>/config.json`（含 `.bak` 轮换） | `settings.controllerId`（36 字符 `ctl_`）、原 `devices[].tokenHash`（仅哈希）、`apiToken` 等 | 原配置文件；`settings.relayPublicUrl` / `settings.relayLocalUrl` 按需配置；WAL 恢复后内存过滤再落盘清理 |
| `<DATA_DIR>/revocations.jsonl` | 每行 JSON `{v:1, id, tokenHash, revokedAt}` | 只追加、只存 SHA-256 哈希，fsync 落盘；启动先于任何监听同步恢复；撤销拦截的最终权威 |
| `<DATA_DIR>/audit.jsonl` | 审计事件（含 `device.revoke_kick_sent`/`_deferred`、`security.revocation_persist_failed`、`pairing.*` 等） | F05 脱敏后落盘；收尾扫描确认不含明文 secret/token/nonce/ticket |
| Android `SharedPreferences("pf")` | 原 4 键：`serverUrl`、`token`、`deviceId`、`deviceName` | 仅配对成功原子写入这 4 键；可选只读 `transportMode`（不写默认值） |
| Android `SharedPreferences("pf_update")` | `githubRepo`、`autoCheck`、`allowPrerelease` | GitHub 更新独立存储，与配对 token 物理隔离 |

## 5. 风险与已知边界（未验证项如实标记）

- **`BLOCKED-B`（跨公网主机在线验票）**：同机回环内部 RPC 已实现并用独立 OS 子进程验证；跨公网 VPS Relay 与家庭 NAT 后本地 Broker 的在线验票通道未选定/未实现（受 AP-6c 冻结）。跨公网拓扑下，独立公网 Relay 无法实时 RPC 回本机 Broker 核销票据，需要该问题按后续独立审批方案解决后才能公网生产使用 Relay 模式（本机/同网回环拓扑可用；手机 `auto` 模式可回退直连 `/device`）。
- **`BLOCKED-MULTI`**：未实现多租户 ACL/配额体系（已做 `controllerId` 复合键命名空间隔离防互踢/串路由）。
- **`BLOCKED-REV-DISK`**：WAL 写失败且未重试成功时立即断电/SIGKILL 的物理窗口内，撤销意图只存在进程内存，重启后旧设备可能复活；`REVOCATION_PERSIST_FAILED` 返回 `ok:false` 并进入 `securityDegraded` 强提醒。P8 真实 SIGKILL 测试已实证该窗口，未把物理极限伪装成已解决。
- **`BLOCKED-COMPAT` / S1 未批准**：非回环明文 `http://` 上的旧版 App 配对/请求在新安全门禁下被拒（安全边界不回退）；回环、USB `adb reverse` 与合规 HTTPS/WSS 下旧 6 位码 100% 兼容，降级态仅暂停新配对（503）。
- **回滚到 `0bd01cf` 的 WAL 边界**：若曾依赖 `revocations.jsonl` 拦截「config 尚未清理」的撤销设备，直接回退到不认识该文件的 `0bd01cf` 旧代码会使这部分仅靠 WAL 拦截的设备恢复可被识别。因此回滚分两级：① **运行时优先回滚**（保留新二进制，设 `PAIR_BROKER_HTTP=0`、`RELAY_ENABLED=0` 重启：关闭新 HTTP/Relay 面，但 WAL 恢复与拦截**继续生效**）；② **整批代码回滚**前必须先确认 `revocations.jsonl` 为空或每条对应设备 `configCleaned=true`（即 `config.json` 已真实不含这些设备），并先备份整个 `DATA_DIR` 目录（见最终报告回滚章节）。
- **未验证层级（严格区别于代码已实现与本地测试通过）**：
  - **未真机验证**：AP-6b 未批准，未安装任何 APK、未通过 `adb` 连接任何手机；所有 Android 结论仅限「代码已实现 + 隔离编译通过 + JVM 单测通过 + 源码契约静态断言通过」。`BrokerPairCrypto` 的 JCA 实现已在本地 JVM（JDK 17）通过 Node 双向固定向量，但 Android 真机 BouncyCastle/Conscrypt provider 行为需备用机阶段实测。
  - **未跨公网验证**：未触碰 VPS/Nginx/TLS/域名/云防火墙/FRP。GitHub 公开仓库推送与 GitHub 托管 Actions CI 属于外部代码托管/CI 验证，不等于业务服务跨公网生产验证。APP 内 GitHub 检查更新的核心逻辑有完整 JVM 测试，公网真实 Release 拉取与 APK 下载安装需等仓库存在首个 Release 后在真机上最终确认。
