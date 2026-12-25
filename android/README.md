# PhoneFloat 手机端（Android）

极简 Android 客户端：让手机接受电脑端 `server.mjs` 下发的指令，执行上滑、下滑、点击（暂停/继续）、返回、主页、音量与媒体控制回执。支持公网 HTTPS 入口跨网连接，也支持用户明确批准的同一 Wi-Fi 局域网私网 HTTP 直连。

- 公网模式下手机只靠 4G/5G 或任意网络主动出站连接 `wss://你的域名/device`（或按需经 Relay 换票接入），手机不开放任何端口、不需要 root、不需要 ADB/USB。
- 局域网模式下可在用户确认明文风险弹窗后通过 RFC1918 私网 IPv4 地址直连（`10/8`、`172.16–31`、`192.168/16`），公网 IP 与域名 `http://` 仍一律硬拒。
- 只做固定动作白名单；不截屏、不上传个人数据、不后台偷读剪贴板。
- 无障碍服务仅用于 `dispatchGesture` 与 `performGlobalAction`。

## 代码结构（主要文件）

| 文件 | 职责 |
| --- | --- |
| `app/src/main/java/com/phonefloat/remote/MainActivity.kt` | 服务器地址 + 6 位码配对、扫码配对、新手分享文字识别（`phonefloat://` / `connect.html#` / 分行参数）、**仅点击一次读取剪贴板**的「从剪贴板粘贴并一键配对」、V1/V2 确认弹窗（私网 HTTP 附明文风险提示）、GitHub 版本更新 UI；所有配对成功路径统一弹确认框，确认前不写 `pf` 绑定 |
| `.../LanSecurityPolicy.kt` | 纯 Kotlin 私网安全策略：`isPrivateLanIpv4`（严格 4 段十进制、禁前导零、仅 `10`/`172.16–31`/`192.168`）与 `isAllowedPairServerUrl(..., allowPrivateLanHttp, releaseBuild)` |
| `.../ShareLinkPairParser.kt` | 纯 Kotlin 分享文字解析器：从混杂文本提取 `phonefloat://pair`、`connect.html`（优先 `#fragment`）或「服务器地址/配对码」分行文本，跳过 APK 下载网址，拒绝重复键与公网明文 HTTP |
| `.../BrokerPairPayload.kt` | 纯 Kotlin F13 二维码负载解析：V1 `Legacy` / V2 `Broker` / `Rejected`；三参 `parse` 默认严格（`allowPrivateLanHttp=false`），四参显式启用局域网策略；`133 + encServer.length ≤ 333` 契约 |
| `.../BrokerPairCrypto.kt` | 纯 Kotlin ECDH P-256 + HKDF-SHA256 + AES-256-GCM `tokenEnvelope` 信封加解密 |
| `.../PhoneConnectionService.kt` | 前台服务（`specialUse` FGS + 常驻通知）；OkHttp WebSocket 自动重连与心跳；`transportMode`（`auto`/`direct`/`relay`）与 R1 换票失败回退直连；`connectDirect` 强制回环或 RFC1918 私网 `http` 白名单；收到 `cmd` 执行并回 `ack` |
| `.../RelayAuthSession.kt` | 纯 Kotlin Relay `relay_auth` 状态机（`Action` 7 分支、临期票据换票、清 token 边界） |
| `.../UpdateCheckerCore.kt` | 纯 Kotlin GitHub 公开 Release 版本检查（SemVer 比较、过滤 draft/prerelease、`owner/repo` 与 `.apk` 下载域名白名单），独立存储于 `SharedPreferences("pf_update")`，绝不改动 `"pf"` 的 4 个键 |
| `.../ControlAccessibilityService.kt` | 无障碍手势：上滑 (50%,72%→30%)、下滑反向、点击 (x,y 默认 50%,45%)、返回、主页 |
| `res/xml/accessibility_service_config.xml` | `canPerformGestures=true`、`canRetrieveWindowContent=false` |
| `app/build.gradle.kts` | AGP 8.5.2 / Kotlin 1.9.24 / compileSdk 34 / minSdk 26 / targetSdk 34 / OkHttp 4.12（源码保持与基线 `0bd01cf` 逐字节一致） |

## 构建与自动发版（已实测编译与 JVM 单测通过）

本工程已在隔离 **JDK 17 + Gradle 8.9 + Android SDK 34** 工具链下多次执行 `clean assembleDebug testDebugUnitTest` 通过（**85/85 项纯 JVM 单元测试 PASS**，不依赖真机），并已纳入 GitHub Actions：
- `.github/workflows/ci.yml` 的 `android-tests` job：每次 push / PR 自动执行 `assembleDebug testDebugUnitTest`；
- `.github/workflows/release-apk.yml`：推送 `v*` 标签（如 `v0.2.6`）自动改写 CI 构建的 `versionName`/`versionCode`（源码 `build.gradle.kts` 不改）→ 跑 JVM 单测 → 构建并发布 Release APK `phonefloat-<tag>.apk`。

本地手动构建（需 JDK 17、Android SDK 34 与已安装 Gradle 8.9）：

```bash
cd android
echo "sdk.dir=<你的Android SDK路径>" > local.properties
gradle --no-daemon assembleDebug testDebugUnitTest
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

### 签名与覆盖安装（必读，避免「安装失败 / 签名冲突」）

- **官方 CI Release APK（自 `v0.2.6` 起）**：统一用仓库公开的固定测试 keystore（`android/ci/debug.keystore`，详见 [ci/README.md](ci/README.md)）签名，证书固定为 `44f93481…`（已在 `v0.2.6` 真实 CI 构建产物上用 `apksigner` 实测确认），不同版本之间证书一致，**可以直接覆盖升级**（APP 内「GitHub 版本更新」下载安装即走这条链路）。
- **`v0.2.3`、`v0.2.4`、`v0.2.5` 历史过渡 CI 包**：三版均使用各 runner 随机生成的临时 debug 密钥（实测三版证书 SHA-256 分别为 `5d1ddb6b…`、`a2b96db4…`、`6a8f0f32…`，互不相同），与 `v0.2.6+` 或其他版本互相不能覆盖安装——从这三个旧版中的任意一个升级需**先卸载旧 APP 再安装新包**（卸载会清除本机配对并关闭无障碍授权）。
- **本地直接 `gradle assembleDebug`**：默认使用你电脑 `~/.android/debug.keystore`，它与 CI 的固定测试证书**不同**。若希望本地自编译包与 CI 包互相覆盖安装，请用独立的 `ANDROID_USER_HOME` 指向单独测试目录（避免覆盖你个人的真实 `~/.android/debug.keystore`），并把 `android/ci/debug.keystore` 复制为该目录下的 `debug.keystore` 后再构建。切勿把他人的私有发布密钥提交进仓库。

## 手机上的启用步骤

1. **配对（任选一种）**：
   - **丢链接 / 粘贴文字（新手推荐）**：电脑工作台「设备」页绿色卡片「一键分享给同事 / 新手」把链接或配置文案发给你。链接方式：手机浏览器打开 `connect.html` 引导页 → 点「打开 APP 自动配对」→ APP 弹窗确认。文字方式：整段复制文字 → 打开 APP 点最上方 **「从剪贴板粘贴并一键配对」** → APP 识别出服务器地址与配对码/安全参数后**弹出确认框**，核对服务器与私网风险提示后点确认。
   - **扫码**：APP 点「扫码配对（扫电脑上的二维码）」扫电脑屏幕二维码。注意若电脑管理页开在 `127.0.0.1` 回环地址且未配 `publicUrl`，二维码里的 `server` 会是回环地址（仅 `adb reverse` 同机调试可用），普通 Wi-Fi 手机请用上面的分享卡片局域网候选。
   - **手动填写**：填**服务器地址**与 **6 位配对码** → 点「配对并连接」也会先弹确认框（包括手动输入局域网私网 `http://` 地址时）。
   - **地址规则**：公网地址必须填 `https://…`（例如 `https://pf.example.com`）；纯本机测试可填 `http://127.0.0.1:5173`（需 USB + `adb reverse` 或同机模拟器，不是填 `http://电脑IP` 当本机测试）；同一 Wi-Fi 下允许填电脑的局域网私网 `http://192.168.x.x:端口`（或 `10.x` / `172.16–31` 私网 IP），但仅限可信 Wi-Fi，公共 Wi-Fi 勿用。
2. **开启无障碍**：连上后系统通知会出现常驻提示。点应用内「打开系统无障碍设置」→ 已下载的服务/已安装的应用 → **PhoneFloat 手机端** → 开启。
   - **Android 13+ 侧载安装**若开关灰色：系统设置 → 应用 → PhoneFloat 手机端 → 右上角 ⋮ → **允许受限设置** → 回来再开。
3. **保活（国产 ROM 必做）**：
   - 小米/红米：应用信息 → 自启动 开；省电策略 → 无限制；最近任务加锁。
   - OPPO/一加/realme：耗电管理 → 允许完全后台行为 + 允许自启动；最近任务锁定。
   - vivo/iQOO：允许后台高耗电；自启动开。
   - 华为/荣耀：手动管理（自启动/关联启动/后台活动全开）；电池优化 → 不允许优化。
   - 通用：关闭电池优化；允许通知权限。
4. 使用期间尽量保持**手机亮屏解锁、目标 App 在前台**；锁屏或后台弹窗会导致手势落到错误界面或执行失败。

## 协议速览（与 server.mjs 对齐）

- V1 配对：`POST {base}/api/pair`，JSON `{ "code": "123456", "name": "我的手机", "model": "…", "platform": "android" }` → `{ ok, deviceId, token, name, wsPath }`。码错误/过期 403；同来源 IP 失败 8 次/分钟返回 429。
- V2 配对（需服务端 `PAIR_BROKER_HTTP=1` 且分享/二维码为 V2 模式）：`POST {base}/api/pair/broker/begin` → 手机确认弹窗 → `POST {base}/api/pair/broker/confirm` 获取 `tokenEnvelope`，手机端用本地临时 ECDH 私钥解出 `pfd_` token 后写入 `prefs`（4 键：`serverUrl`、`token`、`deviceId`、`deviceName`）。局域网 RFC1918 私网 HTTP 直连由服务端 `isPairHttpTransportAllowed` 放行；公网/带代理转发头的非 HTTPS 请求返回 `403 HTTPS_REQUIRED`。
- 直连通道：`ws(s)://{host}/device`（优先 `Authorization: Bearer <token>` 头，兼容 `?token=` 兜底；非回环公网强制 `wss`）。
- Relay 通道（仅 `transportMode` 非直连或 `auto` 模式优先尝试）：`POST {base}/api/relay-ticket` 换一次性票据后连 R1 下发的 `relayUrl`（绝不读取本地 `relayLocalUrl`、绝不从 `serverUrl` 拼 `/relay`）；`auto` 模式 R1 失败自动冷却回退 `connectDirect`（仅 `HTTP 401 + errorCode=UNAUTHORIZED` 会清除本地设备 token）。
- 服务端 → 手机推送：`welcome`（含 `deviceId/name/volume/maxVolume`）、`ping`（约 15s 心跳，45s 无消息断开）、`cmd`（`swipe/tap/back/home/volume/setVolume` 等白名单指令）；手机回 `hello` / `pong` / `volume` / `ack`。被控制台移除时收到 `{type:"error", detail:"device_removed"}`。

## 已知限制

- 无画面回传；本 App 不做 MediaProjection 截图/推流。
- 手势 260ms/下、点击 60ms；系统有无障碍开关或 ROM 拦截时返回 `ok:false` 并带原因（超时非幂等可能标 `UNKNOWN` 不盲目重发）。
- 前台服务类型 `specialUse` 仅用于侧载；如要上架应用商店需改策略与声明。
- 必须允许「安装未知来源应用」；无 Play 审核签名；请只安装自己构建或本仓库 GitHub Releases 提供的 APK。
