# PhoneFloat AP-5a～AP-5d 隔离开发阶段报告（U4a + U4b + U3 M1）

> 依据：《PhoneFloat 下一批隔离开发审批指令（AP-5a～AP-5d）》  
> 审批范围：AP-5a（U4b Relay）批准、AP-5b（U4a 配对 Broker）批准、AP-5c（U3 C1→M1）批准、AP-5d 选 **T-C**（继续禁止真机安装/卸载/连接测试与读取 `debug.keystore` 私钥）。  
> 仓库：`D:\app\2026-12-25-10-01-03\work\phonefloat`（隔离 `main` 分支，无 remote，本地 `user.name=PhoneFloat Isolated Dev`，`core.autocrlf=false`）  
> 基线提交：`6f0da8cad7659635c8246c8da03e5f3c59c82814`  
> 声明：本报告全部测试均在隔离仓库、OS 随机回环端口（`127.0.0.1:0`）与临时 `DATA_DIR` 下完成。**真机验证未执行**；编译通过、模拟测试通过均不等于真机功能完成，也不等于 VPS 或 FRP 部署完成。

---

## 一、基线检查（指令 §一）与执行前快照

- HEAD 精确等于 `6f0da8c`（完整哈希 `6f0da8cad7659635c8246c8da03e5f3c59c82814`），分支 `main`，`git status --porcelain` 为空，`git remote -v` 为空。
- 仓库内无 `data/` 目录，无混入生产配置/Token/私钥文件；执行前 PowerShell 检查无遗留测试构建 node/java/chrome/gradle/python 进程。
- Node `v22.23.4`（使用内置全局 `WebSocket`），npm `10.9.9`。
- 基线测试证据（`baseline-6f0da8c-hashes.json` 记录）：Node 旧 7 套件 `204 PASS`（含当时 `scene-unit` 57），JVM `11/11`。
- 变更前 86 个受控文件全量 SHA-256 清单已保存在仓库外 `artifacts/ap5/baseline-6f0da8c-hashes.json`。
- 原 ZIP（`D:\Downloads\PhoneFloat-v0.2.5-export.zip`）SHA-256 复核仍为 `c6610bcd35c27af36a277d922b008c6996231d785798627206a6d706113535ce`；`_audit_extract` 共 49 个文件，对照 `_audit_manifest.json` 逐项 SHA-256 **49/49 一致、0 偏差**。

---

## 二、完成内容（指令 §八 第 1 项）

### 1. U4b 配对 Relay（AP-5a）——隔离骨架，未部署 VPS
- 新建独立 `relay/` 子目录：`relay/package.json` 精确锁定 `"ws": "8.23.4"`（无 `^`/`~`），提交 `relay/package-lock.json`（`lockfileVersion: 3`，仅根与 `node_modules/ws` 两个条目，无 `file:..` 链接，无传递依赖），`npm audit`（官方 `registry.npmjs.org`）报告 **0 漏洞**。`relay/node_modules/` 已写入 `.gitignore` 并实测 `git check-ignore` 生效。
- `relay/relay-server.mjs`：基于 `ws` 实现 Relay 服务端。**构造时硬拒绝任何非 `127.0.0.1` 的 host（含 `0.0.0.0`/`::`）和任何非 `0` 端口**；只放行 `/relay` WebSocket 升级（其它路径 403），仅提供最小 `GET /health`，不托管管理页。
- 认证与身份：首帧 5s 内必须发 `relay_auth`，身份完全由注入的 `verifyAuth` 决定并二次核对报文声明（防冒名）；票据按角色（`controller`/`device`）、绑定身份、过期时间与单次核销严格校验；按来源 IP 统计认证失败限速（超限 HTTP 429）；二进制帧、超大帧（`maxPayload` 默认 64KB，超限 close `1009`）拒绝。
- 路由、会话隔离与背压：一身份一活跃会话（顶号关闭旧连接 `4409`，`close` 清理核对 `Map.get(id) === s` 引用防误删新会话）；Controller→Device 校验 `dev.controllerId === s.controllerId`（跨控制器 `NOT_BOUND`）、离线 `PEER_OFFLINE`、缓冲超限 `BACKPRESSURE`（拒绝写入不堆积）；Device→Controller 仅放行 `hello/ack/pong/volume/ping` 并以服务端会话身份包装 `relay_from_device`，控制器离线或背压时**直接丢弃、绝不排队补发**。
- 零业务队列与非幂等安全：绝不缓存 `cmd`、绝不在断线重连后重发/补发指令；非幂等指令依靠 `commandId` 去重与超时 `UNKNOWN`。
- `src/relay-client.mjs`（**零 import、零第三方依赖**，使用全局 `WebSocket`）：每次连接通过 `getCredential()` 获取新一次性票据；把属于本 `controllerId` 的在线设备映射为虚拟客户端 `vClient` 桥接进 `shared-controller.mjs` 的 `connectionManager` / `commandManager`，完整复用既有 ACK 来源 socket 引用与 `sessionId` 核对、D-04 锁定/不抢占、离线 `OFFLINE`、非幂等超时 `UNKNOWN`；隧道断开立即摘除全部虚拟设备，使在途指令立即变 `UNKNOWN`；`getUrl` 支持函数形式，Relay 重启换端口后自动重连。
- **阶段 5 发现并已修复的真实产品缺陷（commit `c82f703`）**：Android 真机 `PhoneConnectionService` 仅在 WebSocket `onOpen` 发送一次 `hello`，收到 `welcome`/`ping` 均不重发。若手机先于控制器上线（或控制器隧道闪断重连时手机 `hello` 恰逢控制器离线被实时丢弃），控制器经 `relay_peer_snapshot` 挂上虚拟客户端后永远收不到 `hello`，会卡在 `protocolVersion=1, capabilities=[]`，导致 V2 与 `mediaSession` 能力被门禁误拦截。修复方式：Relay 在会话对象 `s` 上按当前 `relaySessionId` 仅缓存最近一次 `hello`（≤16KB，**绝不缓存 `cmd`/`ack`/`volume`**，会话关闭即销毁、不跨会话保留），并在控制器认证下发 `relay_peer_snapshot` 后立即以 `relay_from_device` 顺序同步各在线当前会话的 `hello`（同步前核对 `devicesById.get(dev.deviceId) === dev` 防旧会话覆盖）。**未修改任何 Android Kotlin 文件、未放松任何能力门禁**。

### 2. U4a 配对 Broker（AP-5b）——本地协议骨架与模拟手机测试
- 新增 `src/pairing-broker.mjs`（零第三方依赖）：一次性 `pairingId`（`pp_` 前缀）、128-bit 随机 secret（内存只存哈希，不落明文）、可配置 TTL（默认 120s）、单次消费与墓碑记录（`maxTombstones=512`）。
- 状态机 `CREATED → AWAITING_DEVICE_CONFIRM → CONSUMED`，旁路 `EXPIRED / REJECTED / LOCKED`；`beginPairingOnDevice` 首次合法 secret 绑定 `deviceNonce`（≥16 字符），拒绝其它设备 nonce 接管（`DEVICE_BINDING_MISMATCH`）；`confirmPairingOnDevice` 强制要求 `approved === true`（手机明确确认），拒绝显式取消与缺省确认。
- **并发安全与单次消费**：消费占位（写墓碑 + `consumed=true`）在任何 `await` 之前同步完成，并发重复确认只有 1 个成功；先写 `deviceRegistry.addDevice({ tokenHash: sha(token) })` 再 `configStore.save()`，写盘失败回滚注册表新增并保持已消费墓碑防重放。
- 签发明文设备令牌 `deviceToken`（`pfd_` 前缀，仅成功当次返回一次）与短时一次性 `relayTicket`（`rt_` 前缀，默认 5 分钟过期）；`verifyRelayTicket` 严格区分 `controller`/`device` 角色与绑定身份，错角色/错身份**不烧毁票据**，全部通过后同步单次核销。
- 审计与响应脱敏：secret、明文 deviceToken、`relayTicket`、管理 `apiToken` 均不写入 `audit.jsonl` 或普通响应；`inspectPairing` 返回脱敏视图。
- 二维码 URI 不含长期 Token（本模块不生成含长期 Token 的二维码内容）；保留既有 6 位数字兜底码 `/api/pair`（实测同实例并行可用）。
- **严格遵守边界**：`MainActivity.kt` 当前 6 位码校验**完全未改**（SHA-256 `05af2508fe486789a6d596fc3046f1cc5c66c47c7c9b05f100a1fe65510fb419` 与基线一致）；正式二维码生成与 `ScanActivity.kt`、`web/office.js`（SHA `002017e9…`）均**未改**。

### 3. U3 媒体会话 M1（AP-5c，C1 方案）
- 纯逻辑引擎 `MediaSessionEngine.kt`（零 `android.*` / `org.json` 依赖，纯 JVM 可测）与真实 Android 适配层 `MediaSessionController.kt`（使用 `MediaSessionManager.getActiveSessions`）。
- 空实现 `NotificationListenerService`（`MediaSessionListenerService.kt`）：仅作系统媒体会话枚举授权入口，不读取通知内容（代码体不访问 `sbn` 字段），不劫持耳机按键，不加 `MediaButtonReceiver`。
- 决策规则与错误码严格区分：
  - 未授权（含 `enabled_notification_listeners` 未启用或 `getActiveSessions` 抛 `SecurityException`）→ `FAILED` + `PERMISSION_REQUIRED`（不调用任何媒体控制 lambda，不降级点屏）；
  - 无匹配会话（支持 `packageName` 过滤）→ `FAILED` + `NO_ACTIVE_SESSION`；
  - 多活动会话歧义：先按 `preferredPackage` 消歧；未指定时仅在“恰好 1 个正在播放”时选中，否则返回 `AMBIGUOUS_SESSION` 拒绝盲选（0 lambda 调用）；
  - 会话能力位（`PlaybackState.actions` 位掩码）不支持对应动作（如 `ACTION_SEEK_TO` 或 `ACTION_SKIP_TO_NEXT`）→ `UNSUPPORTED`，不调用 `seekTo`/对应 TransportControls；
  - 快进/快退时长步长白名单 `[10,15,30,45,60]` 默认 15s，目标位置下限 0、上限 `durationMs`（未知时长不夹到 0）；
  - 传输控制调用抛异常 → `UNKNOWN` + `MEDIA_SESSION_ERROR`（不假成功）；成功 detail 明确说明“传输控制异步发出，实际效果由媒体 App 决定”。
- `DedupeCore.Result` / `DedupeStore` 增加可选 `errorCode` 字段并支持持久化与去重缓存恢复；`PhoneConnectionService.kt` 的 `hello` 声明 `capabilities` 含 `"mediaSession"` 并上报 `mediaSessionAuthorized`，`MEDIA_*` 指令通过 `mediaSession.execute(...)` 执行并在 ACK 透传 `errorCode`/`executionStatus`（纯 V1 无 `commandId` 成功 ACK 保持原字段形状）。
- 本地 Node 与前端接线：`protocol-v1.mjs` 规范化 5 个 `MEDIA_*` 动作并校验秒数与包名正则；`action-catalog.mjs` 标记 `implemented:true` 同时保留 `deviceVerified:false` 与 `requiresNotificationAccess:true`；`action-engine.mjs` 增加路由门禁（Mock 返回 `UNSUPPORTED + simulated:true` 不假成功也不下发、ADB 返回 `UNSUPPORTED` 不降级、未声明 `mediaSession` 能力的旧设备返回 `UNSUPPORTED` 0 下发、离线 `OFFLINE`、支持能力的设备真实下发并透传手机 `errorCode`）。`web/scene.js` 显示琥珀标签「M1 已编码 · 真机未验证」与「需通知使用权·真机未验证」，提供可选 `packageName` 消歧输入框；保留经典工作台与全部旧 DOM ID。

---

## 三、修改文件及原因（指令 §八 第 2 项）

相对基线 `6f0da8c` 至代码完成提交 `59a9335`（不含本报告文件本身）：共 **29 个文件**（基线已有文件修改 **14** 个、新增 **15** 个，删除 **0** 个），总计 `+3922 / -53` 行。

### 1. 新增文件（15 个）
| 文件 | 原因 |
| --- | --- |
| `relay/package.json`、`relay/package-lock.json` | 锁定唯一第三方依赖 `ws@8.23.4`（精确版本、integrity、MIT），独立于本地根 `package.json` |
| `relay/relay-server.mjs` | U4b 回环隔离 Relay 服务端实现（含会话级 `hello` 握手元数据同步） |
| `src/relay-client.mjs` | U4b 本地零依赖出站隧道客户端与 `vClient` 虚拟设备桥 |
| `src/pairing-broker.mjs` | U4a 一次性配对 Broker 本地协议骨架 |
| `android/app/src/main/java/com/phonefloat/remote/MediaSessionEngine.kt` | U3 纯逻辑媒体会话决策引擎（支持能力位、权限、多会话消歧、seek 步长） |
| `android/app/src/main/java/com/phonefloat/remote/MediaSessionController.kt` | U3 基于 `MediaSessionManager` 的 Android 适配层（`import android.media.MediaMetadata`） |
| `android/app/src/main/java/com/phonefloat/remote/MediaSessionListenerService.kt` | U3 空实现通知监听授权入口，不读通知内容 |
| `android/app/src/test/java/com/phonefloat/remote/MediaSessionEngineTest.kt` | 15 个纯 JVM 单测覆盖权限/无会话/歧义/消歧/能力位/异常 |
| `tools/pairing-broker-test.mjs` | U4a 独立测试（25 项） |
| `tools/relay-test.mjs` | U4b 独立测试（51 项） |
| `tools/media-integration-test.mjs` | U3 本地协议与引擎跨模块模拟测试（12 项） |
| `tools/ap5-integration-test.mjs` | 阶段 5 跨模块端到端集成测试（20 项） |
| `docs/u4/U4A-U4B-CONTRACTS.md` | 阶段 1/2 统一数据结构、状态机、帧契约、错误码与会话 `hello` 同步约定 |
| `docs/android/MANIFEST-U3-CHANGE.md` | Manifest 字节级变更专档、前后哈希与白名单变更理由 |

### 2. 修改文件（14 个）
| 文件 | 修改原因 |
| --- | --- |
| `.gitignore` | 显式忽略 `relay/node_modules/`（不入库） |
| `package.json` | 仅新增 `test:pairing`、`test:relay`、`test:media`、`test:ap5` 脚本并将 4 个新套件纳入 `test`/`test:all`；**dependencies/devDependencies 仍为零** |
| `android/app/src/main/AndroidManifest.xml` | **仅新增** 1 个 `.MediaSessionListenerService` `<service>` 声明块（10 行），权限列表不变 |
| `android/.../DedupeCore.kt` | `Result` 增加默认参数 `errorCode: String? = null`（向后兼容），让去重结果携带明确错误码 |
| `android/.../DedupeStore.kt` | 持久化与恢复 `errorCode` 字段 |
| `android/.../PhoneConnectionService.kt` | `hello` 声明 `mediaSession` 能力与授权布尔值；处理 `MEDIA_*` 分支并在 ACK 透传 `errorCode`/`executionStatus` |
| `android/app/src/test/.../DedupeCoreTest.kt` | 新增 2 个 `errorCode` 缓存与导出/恢复测试（总数 11→13） |
| `src/protocol-v1.mjs` | 新增 5 个 `MEDIA_*` 动作解析、秒数白名单与 `packageName` 校验 |
| `src/action-catalog.mjs` | 5 个 `MEDIA_*` 标记 `implemented:true`（保留 `deviceVerified:false` 与通知使用权要求说明） |
| `src/action-engine.mjs` | 映射 `MEDIA_*` 到 V1 指令并加 `resolveRouteInfo` 门禁（Mock/ADB/旧能力/离线拦截与错误码透传） |
| `src/shared-controller.mjs` | 注入 `resolveRouteInfo`、保存 `client.mediaSessionAuthorized`、提供 `relayBridge`（`attachVirtualDevice` / `handleVirtualDeviceMessage` / `detachVirtualDevice`）复用原有连接与命令管理 |
| `web/scene.js` | 媒体按钮琥珀「真机未验证」标识、通知使用权提示、`packageName` 可选输入、结果元信息标注 |
| `tools/scene-unit-test.mjs` | 基线场景单测 57→61 项：新增 Manifest 精确剥块哈希白名单、权限不变比对、空实现监听器无 `sbn` 访问、Controller 无点屏/媒体键代码静态检查 |
| `tools/scene-ui-test.mjs` | 更新媒体按钮标签与 U3 预期行为断言（由 `implemented=false` 改为 `implemented=true` 但 `deviceVerified=false` 标签不虚报） |

---

## 四、Manifest 字节级变更与测试白名单（指令 §四）

- **变更前文件 SHA-256**：`af1193c3dee4f4a75cec8f8633d7846f0c30f102107920a251a6885656849cb5`
- **变更后文件 SHA-256**：`6b87eae4513c4d570d59e03fa4edff8be2c6680b39d58aa141950bc6de1fa3ca`
- **精确 diff**：仅在 `<application>` 末尾原有无障碍 `<service>` 之后新增 1 个 `<service android:name=".MediaSessionListenerService" android:label="@string/app_name" android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE" android:exported="true">` 块（含 `NotificationListenerService` intent-filter）。
- **`android:exported="true"` 原因**：该 `<service>` 带 `<intent-filter>`，Android 12+ 强制要求显式声明 `exported`；服务安全由系统签名级权限 `android.permission.BIND_NOTIFICATION_LISTENER_SERVICE` 保证（第三方普通应用无法绑定或调用），且组件无任何读取通知的代码。
- **权限零新增**：未新增任何 `<uses-permission>`（aapt 实测二进制 Manifest 权限仍为基础 6 个，与基线完全一致）；未声明 `MediaButtonReceiver`；未声明 `canRetrieveWindowContent=true`（无障碍配置 `accessibility_service_config.xml` 与 `ControlAccessibilityService.kt` 哈希与基线完全一致）。
- **测试白名单更新方式（未屏蔽真实安全检查）**：`tools/scene-unit-test.mjs` 不是简单跳过 Manifest 检查，而是执行「从文本精确剥掉上述唯一 service 块后，剩余字节 SHA-256 必须严格等于基线 `af1193c3…`」的密码学比对，并额外逐项比对全部 `uses-permission` 集合与基线一致。任何多改一个属性、多改一个权限或再增删一个组件都会导致测试失败。
- **二进制合法性实测**：SDK `build-tools/34.0.0/aapt.exe dump xmltree <新APK> AndroidManifest.xml` 返回码 `0`，确认包含 `MediaSessionListenerService`、不含 `MediaButtonReceiver`、权限数 = 6（输出保存于仓库外 `artifacts/android-toolchain/aapt-manifest-dump-ap5-final.txt`）。

---

## 五、新增依赖及精确版本（指令 §八 第 3 项）

| 范围 | 依赖 | 精确版本 | 许可证 | 锁定与审计信息 | 本地 Node 边界 |
| --- | --- | --- | --- | --- | --- |
| `relay/` 子目录（仅 Relay 服务端） | `ws` | `8.23.4`（无 `^`/`~`） | MIT | `integrity: sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==`；零传递依赖；官方 registry `npm audit` 0 漏洞 | 不影响本地 `src/` |

- 本地根 `package.json`：`dependencies` 与 `devDependencies` 字段均不存在（0 运行时/开发依赖）。
- `src/*.mjs` 与 `server.mjs` 全量 import 静态扫描：仅出现 `node:` 内置模块与 `./`、`../` 相对路径，无任何 npm 包 import；`src/relay-client.mjs` 更是 0 import（仅用全局 `WebSocket`）。
- 构建期工具（不在项目内下载新依赖，均已隔离在 `D:\AndroidToolchain\`）：JDK `17.0.21.1`、Gradle `8.9`、Android Gradle Plugin `8.5.2`、Kotlin Android 插件 `1.9.24`、`compileSdk` 34、`build-tools` `34.0.0`。

---

## 六、测试结果（严格按指令 §七 分为 5 类）

### ① 静态检查通过 —— 通过
- 依赖边界：根 `package.json` 0 dependencies；`src/`、`server.mjs` 仅 import `node:`/相对路径；`src/relay-client.mjs` 0 import。
- `relay/package-lock.json` 仅锁定 `ws@8.23.4`，无 `file:..` 自指链接，`npm audit` 0 漏洞；`relay/node_modules` 被 `.gitignore` 正确忽略。
- 受保护文件与基线 SHA-256 完全一致（原始字节）：
  - `MainActivity.kt`：`05af2508fe486789a6d596fc3046f1cc5c66c47c7c9b05f100a1fe65510fb419`（未改 6 位码校验）；
  - `ScanActivity.kt`：`71e653f5…`（未改二维码扫描格式）；
  - `web/office.js`：`002017e94f3815c8c76e88a3b9c8aa93a39395c903d7db8868f13f3802bfeda8`（未改正式二维码 URI）；
  - `ControlAccessibilityService.kt`：`4a15064a…`、`accessibility_service_config.xml`：`d9de3e6a…`（无障碍未改）；
  - `server.mjs`、`Dockerfile`、`deploy/frpc.toml`、`deploy/frps.toml`、`deploy/nginx-phonefloat.conf`：全部与基线逐字节一致。
- 原 ZIP 与 `_audit_extract`：原 ZIP SHA-256 未变，`_audit_extract` 49/49 文件与 `_audit_manifest.json` 完全一致。
- Git 纪律：无 remote，无历史重写，最终工作树干净，仓库内无 `data/` 目录，无临时调试脚本残留（排查期间使用的 `.tmp-*.mjs` 均已删除，从未入库）。
- 残留进程检查：两轮 `test:all` 与 `clean` 构建后，无遗留 `java.exe`/`javaw.exe`/Gradle/`adb.exe`/`--headless` Chrome/PhoneFloat Node 服务进程（系统中的 `chrome.exe` 为用户桌面浏览器进程，`node.exe` 为 WorkBuddy 宿主及插件进程，均未触碰）。

### ② 本地模拟测试通过 —— 通过（手机端为 WebSocket 对端 + 行为模型模拟，非真机）
完整 `npm run test:all`（11 个套件串行，`PORT=0`、`HOST=127.0.0.1`、临时 `DATA_DIR`）连续执行 **2 轮**，结果完全一致：
- **第 1 轮**：`ROUND1_EXIT=0`（进程退出码 0，写入 `artifacts/ap5/test-all-round1.log` 末尾），**316 PASS / 0 FAIL**（54.3s）。
- **第 2 轮**：`ROUND2_EXIT=0`（进程退出码 0，写入 `artifacts/ap5/test-all-round2.log` 末尾），**316 PASS / 0 FAIL**（53.9s）。
- 注：运行包装脚本在落盘两份日志与 `regression-rounds-summary.json` 后，外层终端末尾出现过一次沙箱策略提示文本；已独立只读核验两份日志内 `ROUND1_EXIT=0`/`ROUND2_EXIT=0`、文件大小完整（各 31,505 字节）及摘要 JSON 完整写入，以落盘日志与退出码字段为准。

每轮各套件明细（两伦完全相同）：

| 套件 | 每轮 PASS | FAIL | 说明 |
| --- | --- | --- | --- |
| `tools/device-test.mjs` | 35 | 0 | 原有设备/协议/配对基线回归（未变） |
| `tools/ui-v2-test.mjs` | 17 | 0 | 原有 UI V2 无头浏览器回归（未变） |
| `tools/b-guard-test.mjs` | 40 | 0 | 原有 B 阶段安全门禁（未变） |
| `tools/scene-unit-test.mjs` | 61 | 0 | 基线 57 + U3 新增 4 项（Manifest 精确白名单/权限一致/空监听器/无点屏代码） |
| `tools/scene-integration-test.mjs` | 18 | 0 | 原有场景集成回归（未变） |
| `tools/scene-ui-test.mjs` | 19 | 0 | U3 标签预期更新后 19/19 通过，经典 DOM 与旧入口保留 |
| `tools/smoke.mjs` | 18 | 0 | 原有冒烟测试（含 5173 显式确认守卫）（未变） |
| **原 7 套件小计** | **208** | **0** | 基线 204 + `scene-unit` 新增 4 |
| `tools/pairing-broker-test.mjs`（U4a） | 25 | 0 | TTL、单次消费、并发抢占、nonce 绑定、票据角色/身份、零泄露、6 位兜底码兼容 |
| `tools/relay-test.mjs`（U4b） | 51 | 0 | host/port 硬拒绝、认证负例与限速、隔离与顶号、离线/背压、ACK 来源核对、非幂等 UNKNOWN 不重发、Relay 重启重连、会话级 `hello` 同步且不补发 ACK/不跨会话泄露 |
| `tools/media-integration-test.mjs`（U3） | 12 | 0 | 真实 `server.mjs` + 模拟手机验证 `PERMISSION_REQUIRED`/`NO_ACTIVE_SESSION`/`AMBIGUOUS_SESSION`/`packageName` 消歧/能力位 `UNSUPPORTED`/旧 V1 手机 0 下发/Mock 不假成功 |
| `tools/ap5-integration-test.mjs`（阶段 5） | 20 | 0 | U4a+U4b+U3+6 位码跨模块全流程、吞 ACK `UNKNOWN` 不重发、网络重复帧去重、双通道并存、Relay 新端口重启且手机先上线恢复能力、过期 ACK 0 补投、审计/config 零泄露 |
| **新增 4 套件小计** | **108** | **0** | — |
| **总计（每轮）** | **316** | **0** | **连续两轮合计 632 PASS / 0 FAIL** |

§七 要求的专项覆盖映射：
- Relay 连接/断开/重连、随机端口启动与释放、错误身份/无效/过期凭证、多设备会话隔离、ACK 丢失与重复指令、非幂等不自动重复、Relay 重启与客户端恢复 → `relay-test.mjs`（51 项）+ `ap5-integration-test.mjs`（20 项）。
- `pairingId` 重复消费、TTL 过期、secret 错误/爆破锁定/泄露风险、未授权设备冒领 → `pairing-broker-test.mjs`（25 项）+ `ap5-integration-test.mjs`。
- MediaSession 无权限/有权限/无活动会话/多活动会话/指定包名消歧/不支持媒体控制能力 → `MediaSessionEngineTest.kt`（15 个 JVM 测试）+ `media-integration-test.mjs`（12 项）+ `ap5-integration-test.mjs`。
- 旧接口与 Android 功能兼容（6 位码 `/api/pair`、旧 V1 无 `commandId` ACK 形状、直连与 Relay 并存、经典工作台 DOM） → `device-test.mjs`（35）、`ui-v2-test.mjs`（17）、`b-guard-test.mjs`（40）、`scene-*` 与 `ap5-integration-test.mjs`。

### ③ Android 编译通过 —— 通过（仅隔离环境编译，未安装到任何设备）
- 编译与单测命令（`run_android_build.py` 全量隔离 `JAVA_HOME`、`ANDROID_HOME`、`GRADLE_USER_HOME`、`ANDROID_USER_HOME`、`user.home`、临时目录并剥离代理变量，Gradle `--no-daemon`）：
  - **U3 首次编译（失败记录，如实保留）**：`BUILD FAILED in 26s`（`build-summary-1798172391.json`），报错 `e: .../MediaSessionController.kt: (6, 30): Unresolved reference: MediaMetadata` 与 `: (66, 58)`。原因：误写为 `android.media.session.MediaMetadata`，实际类位于 `android.media.MediaMetadata`。原始日志已归档为 `artifacts/android-toolchain/gradle-u3-build1-failed.log`。
    - 同时发现 `run_android_build.py` 旧版在失败时会把上次残留的 APK/XML 列入 summary → 已为脚本增加 `artifactsFromThisRun: (exitCode == 0)` 与 `artifactsNote` 防误导标志（脚本位于仓库外 `artifacts/android-toolchain/`）。
  - **修复后首次成功编译**：改为 `import android.media.MediaMetadata` 后 `BUILD SUCCESSFUL`（34.6s），APK 生成且 JVM 28/28 通过。
  - **阶段 6 最终复核**：先跑 `assembleDebug testDebugUnitTest` 退出码 0（因 `android/` 输入自 `b5c9b96` 未变而 `UP-TO-DATE`）；为排除任何旧产物疑虑，立即执行 **`clean assembleDebug testDebugUnitTest` 全量 clean 重编**：`BUILD SUCCESSFUL`，`exitCode=0`，耗时 **38.4s**，`artifactsFromThisRun=true`（摘要 `build-summary-1798173305.json`，日志 `gradle-clean-assembleDebug-testDebugUnitTest.log`）。
- 本次 clean 新构建产物（生成时间距核验时间仅 5.4 秒）：
  - 路径：`android/app/build/outputs/apk/debug/app-debug.apk`
  - 大小：`1,688,021` 字节；SHA-256：`2560562419b22c78d2ebfb49c628fcd5c21fb6df729e71742296354f3e52248c`
  - 签名证书（仅本地构建时隔离生成的测试 `debug.keystore`，位于 `D:\AndroidToolchain\_home\.android\`，从未读取/复制/导出私钥）：证书 SHA-256 指纹 `9bb92d0c8f5b5612e861688da0a89bec81cd28c8b26db04d0c8e648a5e9a32e2`（`CN=Android Debug`），与原导出 APK 证书 `642c90a0…` **不同**——因此在 T-C 冻结解除前严禁覆盖安装或混入真机。
  - `apksigner verify --print-certs` 返回码 0（仅对 APK 文件做静态验签，不连接设备）。

### ④ JVM 单测通过 —— 通过（纯 JVM，非 Android 设备运行）
- `testDebugUnitTest` 在 clean 构建中重新执行并生成全新 JUnit XML（mtime 为本轮构建时间）：
  - `com.phonefloat.remote.DedupeCoreTest`：**13/13** 通过（0 failure / 0 error / 0 skipped）；
  - `com.phonefloat.remote.MediaSessionEngineTest`：**15/15** 通过（0 failure / 0 error / 0 skipped）；
  - 合计 **28/28 通过**。

### ⑤ 真机验证未执行 —— 未执行（AP-5d 选 T-C，媒体会话真机验收继续 BLOCKED）
- 全程未安装/卸载/运行任何 APK，未执行 `adb install`/`adb uninstall`（未执行任何 `adb` 命令），未连接主力手机或其它真机，未读取/复制/导出 `debug.keystore` 私钥或任何生产私钥。
- 因此以下事项**全部未经真机证实**，不得宣称完成：
  - `MediaSessionManager.getActiveSessions` 在真机系统上的实际枚举结果、通知使用权开关界面跳转与用户授权体验；
  - 真实音乐/播客 App 的 `PlaybackState.actions` 支持位、异步传输控制的实际播放/切歌/seek 生效情况与延迟；
  - Android 前台服务/后台存活、厂商 ROM 对通知监听与 `MediaSession` 的限制；
  - 真机 6 位码配对与 Broker 配对在真实手机上的交互（`MainActivity.kt` 与正式二维码格式本阶段按指令刻意未改，Broker 目前只在本地协议骨架与模拟测试中验证）。

---

## 六、未完成事项（指令 §八 第 5 项）
1. **真机验证全部 BLOCKED（AP-5d T-C）**：U3 媒体会话真机控制效果、通知使用权开启引导与状态刷新、真机性能与厂商兼容性均未验证；U4a/U4b 在手机端的真实网络联调也未执行。
2. **U4a / U4b 尚未接入 Android 客户端与正式服务端生产入口**：
   - `pairing-broker.mjs` 目前是本地协议骨架模块（由测试直接 `createPairingBroker` 实例化并注入 `verifyAuth` 给 Relay）；**未改动 `server.mjs` / `shared-controller.mjs` 的 HTTP 路由去对外暴露 `/api/pair/broker` 等新公网接口**（避免未经审批暴露新公网攻击面）。
   - Android `MainActivity.kt` 与正式二维码 URI 格式按指令保持不变，因此真机端尚未实现扫码解析 `pairingId`/`secret`、调用 `beginPairingOnDevice`、手机端确认弹窗 UI、持 `relayTicket` 连接 Relay 的 Android Relay 客户端代码（本阶段 Android 侧仍走原 `/device` 直连 WebSocket）。
   - 按 AP-4 产品默认，生产公网配对时「6 位兜底码在公网配对场景需手机明确确认」的新公网确认交互属于后续真机/公网联调阶段，本阶段 Broker 骨架已实现 `approved:true` 强制确认语义，但未改公网路由。
3. **VPS 公网部署未做（按指令禁止）**：Relay 被硬编码限制为 `127.0.0.1` + `port:0` 仅用于本地隔离测试；未部署到 VPS、未配置公网域名/Nginx/TLS、未修改或重启 FRP。
4. **重连票据续期策略**：`relay-client` 支持通过 `getCredential()` 每次重连拉取新一次性 `relayTicket`（单次核销票不可复用）；当前本地模拟中设备重连票据由测试注入的验证器签发，未来接入生产 Broker 时需定义设备端如何用安全凭据续签短时 `relayTicket`（不能直接把长期 `deviceToken` 发给 Relay，本测试已验证长期 `pfd_` token 直连 Relay 会被拒）。

---

## 七、已知风险（指令 §八 第 6 项）
1. **重连期间指令不可达与 `UNKNOWN` 语义（设计如此，但 UI/用户需理解）**：隧道断开瞬间在途指令立即结算为 `UNKNOWN`，Relay 离线不缓存不补发，保证非幂等安全；代价是网络抖动瞬间用户可能看到「结果未知，请确认手机状态」，不会盲目自动重试。
2. **会话级 `hello` 缓存的时效边界**：Relay 按当前 `relaySessionId` 缓存最近一次 `hello`。同一设备隧道会话存续期间，若用户在手机系统设置里刚刚开启/关闭通知使用权而 App 尚未发送新 `hello`/`status`，控制器看到的 `mediaSessionAuthorized` 或 `capabilities` 以最近一次 `hello` 为准；不过真正执行时仍以 Android `MediaSessionController` **实时**检查的权限状态与 `getActiveSessions` 结果为准（不会误执行，最坏是实时返回 `PERMISSION_REQUIRED`）。
3. **`android:exported="true"` 的通知监听服务声明**：虽有系统签名级 `android.permission.BIND_NOTIFICATION_LISTENER_SERVICE` 保护且服务为空实现，但在安全评审中该组件会出现在 Manifest 中（受 Android 系统权限保护，且真机安装验证仍需未来审批）。
4. **包名消歧依赖用户/场景配置准确性**：未填 `packageName` 且存在多个暂停会话（0 个正在播放）或多个播放会话时，M1 明确返回 `AMBIGUOUS_SESSION` 拒绝盲选；指定错误 `packageName` 会返回 `NO_ACTIVE_SESSION`。需要后续在 UX 上提供「当前活跃媒体会话选择器」（需真机数据支撑）。
5. **模拟模型与真机媒体 App 的差异**：本地测试中的手机行为模型是简化版（按 `PlaybackState` 语义模拟），真实音乐/播客 App 的会话过滤（如是否暴露到 `getActiveSessions`）、seek 精度、快进步长策略差异只有在真机环境才能验证。
6. **Relay 单机内存会话表与单控制器活跃会话限制**：当前骨架一 `controllerId` 仅保留 1 个活跃 Relay 会话（新连接顶号 4409）；多浏览器标签同时控制同一控制器 ID 在 Relay 模式下会互踢（本地直连浏览器通道不受此限制）。未来公网多标签需求需扩展会话维度，届时另行提案。
7. **隔离测试 `debug.keystore` 证书与原包不同**：本机构建的 debug APK 证书指纹为 `9bb92d0c…`，不可覆盖安装原包（也不允许安装）。未来若进入 T-A/T-B 真机测试审批，需重新确认签名与卸载风险方案。

---

## 八、回滚方式（指令 §八 第 7 项）

本批所有 Git 提交均为**追加式提交**，未重写任何历史（未使用 `reset --hard` 回退已提交内容、未 `rebase`、未 `commit --amend`）。所有 commit 均在本地隔离仓库 `main` 分支：

| 顺序 | Commit | 内容 | 回滚命令（按逆序执行） |
| --- | --- | --- | --- |
| 7 | 本文件提交（docs） | 新增 `docs/ap5/AP5-FINAL-REPORT.md` | `git revert <docs-commit>` |
| 6 | `59a9335` | 阶段 5 集成测试与 `package.json` 脚本接线 | `git revert 59a9335` |
| 5 | `c82f703` | U4b 会话级 `hello` 同步修复及契约/测试 | `git revert c82f703`（注意若单独 revert 此项，`ap5-integration-test` 第 19/20 项在「手机先上线」场景会重新失败，建议与 `59a9335` 一起回滚或保留） |
| 4 | `b5c9b96` | U3 M1 Android MediaSession + Manifest + 本地 Node/前端接线 + U3 测试与文档 | `git revert b5c9b96` |
| 3 | `7b6e9b4` | U4b Relay Server + 零依赖 `relay-client` + `shared-controller` 桥 | `git revert 7b6e9b4`（若保留 `b5c9b96` 单独 revert 本项，需先确认 `shared-controller` 中注入的 `relayBridge` 引用兼容；整批回滚推荐一次性逆序执行全部 revert） |
| 2 | `e8883d5` | U4a `src/pairing-broker.mjs` 与测试 | `git revert e8883d5` |
| 1 | `2bc07f5` | `relay/` 锁定 `ws@8.23.4`、lock、`.gitignore`、U4 契约初稿 | `git revert 2bc07f5` |

推荐整批回滚到审批前基线 `6f0da8c` 的安全操作（仅在确认要整体撤销本批成果时执行）：
```bash
cd D:\app\2026-12-25-10-01-03\work\phonefloat
# 生成回滚提交（不改写历史）
git revert --no-edit <docs-commit> 59a9335 c82f703 b5c9b96 7b6e9b4 e8883d5 2bc07f5
# 清理 relay 目录下的本批 npm 安装产物（不触碰父目录，确认 relay/node_modules 不是软链接后删除）
# Windows PowerShell: 先 Test-Path / 检查 LinkType，再 Remove-Item relay\node_modules -Recurse -Force
```
- 回滚后复核：Manifest SHA 回到 `af1193c3…`、`MainActivity.kt` 保持 `05af2508…`、`git status --porcelain` 为空、重跑旧基线 `npm run test:all`（回滚 `package.json` 后恢复为旧 7 套件 204 PASS，或保留 U2 之后的 208 以最终 revert 结果为准——本批 7 个提交完整 revert 后精确回到 `6f0da8c` 的 204 PASS 与 JVM 11/11）。
- 工作区证据与外部目录（均不在 Git 内，回滚代码不影响）：`D:\AndroidToolchain\` 隔离工具链、`artifacts/` 下本批测试日志/哈希清单/diff 补丁。如需释放磁盘，可整体删除 `D:\AndroidToolchain\`（纯独立目录，删除不影响系统 PATH/JAVA_HOME，因从未写入系统环境变量）。
- 原 ZIP 与 `_audit_extract/` 从未改动，随时可作为原始参照（原 ZIP SHA `c6610bcd…`）。

---

## 九、下一阶段建议（指令 §八 第 8 项，均需重新单独审批后再做）

1. **AP-6a（建议优先）：U4a/U4b 公网前安全评审与协议收口（仍为纯本地隔离开发）**
   - 提交文件级提案：明确 Broker 与 `server.mjs` / `shared-controller.mjs` 的最小路由暴露面（例如仅在本地管理监听面开启配对创建接口，公网配对接口独立鉴权与限流），以及 Android 端扫码 URI 中 `pairingId` + 短时 `secret` 的最小字段格式（不携带任何长期 Token，不改动 6 位数字兜底码逻辑本身，只新增 URI 类型分支——按 §三 规则须先单独提交文件级提案获批）。
   - 设计设备端重连票据续期流程（手机如何用已保存的 `deviceToken` 安全换取一次性 `relayTicket`——通过本地直连通道或受保护的 HTTPS 接口而非把长期 token 暴露给 Relay）。
2. **AP-6b：真机验证审批申请（替代当前 T-C，需用户明确选择是否解除或部分解除 T-C）**
   - 若用户批准，建议先做「仅连接非主力备用机、使用独立包名或独立测试签名、绝不覆盖原正式 App」的 T-B 类隔离真机验证，并先提交《真机测试安全方案》（含签名冲突处理、测试包名隔离 `applicationIdSuffix`、不读正式 Token/私钥、不碰主力机、测试后清理方案）。
   - 验证矩阵应覆盖：通知使用权开启/关闭状态实时性、单播放会话/多播放会话/全暂停多会话、`packageName` 消歧、不支持 seek/切歌会话的能力位返回、锁屏/后台/厂商杀后台限制、6 位码直连与 Relay 隧道切换不抢占。
3. **AP-6c：公网 Relay 部署与 FRP 边界评估（继续冻结直至专项审批）**
   - 本批只完成了回环隔离骨架。任何 VPS 部署、域名/Nginx/TLS 配置、防火墙端口开放、FRP 架构调整（含与现有 FRP 共存还是替代的决策）都必须先提交独立方案，经用户明确批准后方可执行。
