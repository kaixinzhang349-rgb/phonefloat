# PhoneFloat 手机端（Android）

极简 Android 客户端：让手机**只靠互联网**（4G/5G 或任意 Wi-Fi）接受电脑端 `server.mjs` 下发的指令，执行上滑、下滑、点击（暂停/继续）、返回、主页、音量。

- 不需要 USB、不需要与电脑同网、不需要 root、不需要 ADB。
- 主动出站连接 `wss://你的域名/device?token=…`，手机不开放任何端口。
- 只做固定动作白名单；不截屏、不读通知、不读界面内容、不上传数据。
- 无障碍服务仅用于 `dispatchGesture` 与 `performGlobalAction`。

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `app/src/main/java/com/phonefloat/remote/MainActivity.kt` | 填服务器地址 + 6 位配对码 → `POST /api/pair` 换 token；状态提示、跳转无障碍设置/应用信息 |
| `.../PhoneConnectionService.kt` | 前台服务（specialUse FGS + 常驻通知）；OkHttp WebSocket 自动重连（3s/6s/…≤30s）；心跳 pong；收到 `cmd` 执行并回 `ack` |
| `.../ControlAccessibilityService.kt` | 无障碍手势：上滑 (50%,72%→30%)、下滑反向、点击 (x,y 默认 50%,45%)、返回、主页 |
| `res/xml/accessibility_service_config.xml` | `canPerformGestures=true`、`canRetrieveWindowContent=false` |
| `app/build.gradle.kts` | AGP 8.5.2 / Kotlin 1.9.24 / compileSdk 34 / minSdk 26 / OkHttp 4.12 |

## 构建（未在本仓库环境内编译）

本仓库的机器没有 Android SDK，**Kotlin 代码未实际编译过**；协议侧已用 `tools/sim-phone.mjs` 与 `tools/ui-v2-test.mjs` 验证。请在一台装有 Android Studio（Ladybug 或更新，JDK 17）的电脑上：

1. Android Studio → Open → 选择本目录 `phonefloat/android/`。
2. 等待 Gradle Sync（首次会下载 AGP、Kotlin、OkHttp）。
3. 菜单 Build → Build App Bundle(s) / APK(s) → **Build APK(s)**，产物在 `app/build/outputs/apk/debug/app-debug.apk`。
   - 命令行：`gradle wrapper` 后 `./gradlew assembleDebug`（需要先有 Gradle 8.7+ 与 JDK 17）。
4. 把 APK 发到手机安装（允许「安装未知来源应用」）。如果你用 Android Studio 直接 `Run`，需要先插一次 USB —— 只用于装 App，之后不再需要。

## 手机上的启用步骤

1. 打开 App，填**服务器地址**（公网入口，例如 `https://pf.example.com`；只做本机测试可填 `http://电脑IP:5173`）、**6 位配对码**（电脑控制台「设备」页，10 分钟内有效）、设备名称 → 「配对并连接」。
2. 连上后系统通知会出现常驻「PhoneFloat 待命 · 已连接」。**记得开无障碍**：
   - 点应用内「打开系统无障碍设置」→ 已下载的服务/已安装的应用 → **PhoneFloat 手机端** → 开启。
   - **Android 13+ 侧载安装**若开关是灰色的：设置 → 应用 → PhoneFloat → 右上角 ⋮ → **允许受限设置** → 回来再开。
3. 保活（国产 ROM 必做）：
   - 小米/红米：应用信息 → 自启动 开；省电策略 → 无限制；最近任务里给 PhoneFloat 加锁。
   - OPPO/一加/realme：耗电管理 → 允许完全后台行为 + 允许自启动；最近任务锁定。
   - vivo/iQOO：后台耗电管理 → 允许后台高耗电；自启动开。
   - 华为/荣耀：应用启动管理 → 手动管理（自启动/关联启动/后台活动全开）；电池优化 → 不允许优化。
   - 通用：设置 → 电池 → 关闭电池优化；通知权限允许。
4. 使用期间：**手机亮屏解锁、抖音在前台**；建议插电、屏幕常亮（开发者选项「不锁定屏幕」或系统「屏幕超时 10 分钟」）。手势只会作用于当前前台界面，锁屏会点到锁屏上。
5. 手机刷抖音的流量走自己的 4G/5G；电脑仍走公司宽带。电脑控制台通过反向隧道把指令送到这台手机。

## 协议（与 server.mjs 对齐）

- 配对：`POST {base}/api/pair`，JSON `{ "code": "123456", "name": "我的手机", "model": "…", "platform": "android" }`
  → `{ "ok": true, "deviceId": "d_…", "token": "pfd_…" }`。配对码错误/过期 → 403；失败 1 分钟内超过 8 次 → 429。
- 连接：`GET ws(s)://{host}/device?token=pfd_…`（OkHttp 会自动把 https 换成 wss）。
- 服务端 → 手机：
  - `{type:"welcome", deviceId, name, volume, maxVolume}`
  - `{type:"ping"}`（每 15 秒；45 秒无任何消息服务端断开）
  - `{type:"cmd", id, action, …}`：
    - `swipe` + `dir:"up"|"down"`（上滑=下一条；下滑=上一条）
    - `tap` + `x`,`y`（0–1 归一化坐标，默认 0.5 / 0.45）
    - `back`、`home`
    - `volume` + `delta`（+1/-1）、`setVolume` + `value`
  - `{type:"error", detail:"device_removed"}`（被控制台移除）
- 手机 → 服务端：
  - `hello` + `model/android/platform/volume/maxVolume`
  - `pong`
  - `volume` + `volume/maxVolume`（调完音量回报）
  - `ack` + `id/ok/detail`（手势 `onCompleted/onCancelled`、音量、错误都回）

## 已知限制

- 无画面回传；本 App 不做 MediaProjection 截图/推流（避免额外权限与每会话同意弹窗）。
- 手势 260ms/下、点击 60ms；系统有无障碍开关或 ROM 拦截时返回 `ok:false` 并带原因。
- 前台服务类型 `specialUse` 仅用于侧载；如要上架应用商店需改策略与声明。
- 必须允许「安装未知来源应用」；无 Play 审核签名；请只安装自己构建的 APK。
