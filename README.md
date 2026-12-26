# PhoneFloat 2.0 · 办公室手机浮窗工作台

在电脑上用**网页 / 置顶浮窗**，以鼠标操控 Android 手机：抖音上下滑、暂停/继续、返回、主页、调音量；支持**手机只联网**（无需同 Wi-Fi / 热点 / USB / 蓝牙）、**多设备**、**自动浏览**、**自定义快捷宏**与 **HTTP API**。演示模式零依赖，仅需 Node.js 18+（当前在 Node 22 验证；`tools/sim-phone.mjs` 与测试用到 Node 22 内置 WebSocket，需 Node 22+）。

> 文档：[方案与需求梳理](docs/方案梳理.md)（为什么这么选、隔离/热点/蓝牙对比、风险） · [功能矩阵与人群场景](docs/功能矩阵.md)（2.0 新功能、部署、协议） · **[给电脑 AI 一键部署：复制话术/丢链接（豆包工作、WorkBuddy）](docs/AI-SETUP-PROMPT.md)**

**English overview** — PhoneFloat is a low-bandwidth way to drive an Android phone from a browser tab or an always-on-top Picture-in-Picture window over the internet (via your own HTTPS ingress) or a trusted LAN. It sends **tiny whitelisted commands only** (swipe, tap, back, home, volume): no screen/audio streaming, no root, no ADB required for the network mode, and no open port on the phone. A single zero-dependency Node server holds the state; a minimal Android client uses `AccessibilityService.dispatchGesture`. Status (2026-12-25 maintenance round): isolated server/protocol/Web suites pass via `npm run test:all` (**16 Node test scripts, 589 assertions, 0 FAIL**, including onboarding/pairing UX browser tests, real non-loopback RFC1918 socket and headless-Chrome topology tests), and the Android client compiles with JDK 17 / Gradle 8.9 / AGP 8.5.2 / SDK 34 (`assembleDebug`) and passes **all 85 pure-JVM unit tests** locally and in GitHub Actions (`.github/workflows/ci.yml` runs both Node and Android jobs; `release-apk.yml` pins a public CI debug keystore so Release APKs from `v0.2.6` onward share one certificate (`44f93481…`) and can overwrite-install each other). It has **not** been installed on or device-tested against a real phone in this workspace. Read [SECURITY.md](SECURITY.md) before exposing anything publicly. License: MIT.

> **第一次用？** 看 [docs/快速上手.md](docs/快速上手.md)（5 分钟三步：启动电脑端 → 手机装 App → 扫码配对）。不想装 Node：执行 `npm run package:win` 生成 Windows 免 Node 整合包，解压后双击 `Start-PhoneFloat.cmd` 即可。

## 新手一键链接配置与 AI 助手分享（v0.2.4）

不需要手抄 IP 或研究端口参数，按下面三步就能把同事或新手的手机配好：

1. **电脑端生成分享**：打开电脑工作台网页 →「设备」标签页 → 找到绿色边框的 **「一键分享给同事 / 新手（点链接就能配）」** 卡片：
   - 「手机访问本服务的地址」下拉框按**服务端真实绑定面**生成候选（由 `/ws` 下发的 `bindHost`/`bindPort`/`deviceBindHost`/`devicePort` 计算，绝不伪造未监听网卡 IP 的同端口死链接）：
     - 若配置了独立设备面 `DEVICE_HOST`（推荐安全拓扑），会自动优先选中真实「设备面直连端口」地址；若管理面直接绑定局域网地址（如 `HOST=192.168.x.x`），会自动选中该绑定地址并优先推荐 `192.168.x.x`（避开 Hyper-V `172.x` 虚拟网卡与 `169.254` 链路本地地址）；若管理面只绑 `127.0.0.1` 且未配 `DEVICE_HOST`，则只显示真实回环地址并给出橙色警告，不再给你连不上的假局域网链接。也可手动切换下拉框候选或先在「接入」页配置 `publicUrl`。
   - 配对方式跟随页面上方「二维码模式」：默认「传统 6 位码」（V1，**无需开任何环境变量开关**）分享限时 6 位码；切到「V2 安全配对」则分享一次性加密参数（需服务端启动时开启 `PAIR_BROKER_HTTP=1`，否则 B1 不挂载、页面会提示开启；链接参数放在 URL `#` 后面，**不会作为 HTTP 请求发给服务器，也不会进 Nginx/服务器访问日志**）。
   - **注意选中「设备面直连端口」候选时的复制行为**：D-07 规定独立设备面端口只开放 `/health`、`POST /api/pair`、`/device`（及开 `PAIR_BROKER_HTTP=1` 后的 P1/P2/R1），**不开放 `/connect.html` 网页（返回 403 属正常安全策略）**。因此设备面候选被选中时，「复制手机一键配对链接」与「复制给豆包 / WorkBuddy 的配置文案」都会复制**配对文字**（含服务器地址、配对码/参数 JSON 与 `phonefloat://` 直达链接，绝不生成 403 的引导网页链接），发到手机后复制进 APP「从剪贴板粘贴并一键配对」即可；「预览新手引导页」则从本机管理页 origin 拉取引导页做预览。选中管理面候选时行为不变，复制的是 `http://<管理地址>/connect.html#...` 引导链接。
2. **任选一种方式发给同事**：
   - **直接发链接**：点「复制手机一键配对链接」，把链接粘到微信/QQ 发给同事。同事手机用浏览器打开 `<服务器>/connect.html#...`，就是大字三步引导页：① 下载 APP → ② 点大按钮「打开 APP 自动填入并确认配对」（通过系统已内置的 `phonefloat://pair` deep link 唤起 APP，弹出确认框）→ ③ 开启「PhoneFloat 手机端」无障碍。若链接点不开，页面上也有「复制这段配对文字」和 6 位码大图、二维码兜底。
   - **整段丢给 AI（豆包 / WorkBuddy 等）**：点「复制给豆包 / WorkBuddy 的配置文案」，整段发给同事或直接发给 AI。文案里包含新手三步、引导链接、`phonefloat://` 直达链接、**参数 JSON** 与给 AI 的操作建议（含 `/health` 只读连通性检查与禁止改公网明文的安全约束）。**文案绝不包含长期管理密码（`apiToken`）或长期设备令牌（`pfd_`）**，只有限时配对凭据。
     - 对 **豆包** 等对话型 AI：它能读懂参数并告诉同事怎么点；同事直接点引导页链接通常更快（点两下即完成）。
     - 对 **WorkBuddy** 等可执行命令的助手：它能解析 JSON 参数、调用 `/health` 检查服务在线并一步步引导用户在手机 APP 上完成确认配对。
3. **APP 端一键粘贴识别**：新版 APP 首页最上方新增「新手推荐」输入区，支持两种操作：
   - 点 **「从剪贴板粘贴并一键配对」**（只在用户主动点击这一下读取系统剪贴板，绝不后台偷读）；
   - 或把文字粘贴进输入框后点 **「识别上方已粘贴的内容」**。
   内置纯 Kotlin `ShareLinkPairParser` 可从混杂文字中自动跳过 APK 下载链接等非配对网址，提取 `phonefloat://pair` 链接、`connect.html#...` 链接或「服务器地址 / 配对码」分行文本，严格拒绝重复参数、非法编码与未知版本。**解析成功绝不自动连接，一律弹确认框由本人拍板**（私网 HTTP 额外显示明文风险警告；取消或失败不改动原有绑定）。

### 局域网私网 HTTP 受控放开说明（用户 2026-12-25 明确批准的安全策略调整；2026-12-25 维护轮补齐服务端与 APP 二次门禁）

- **调整前（v3 严格默认）**：APP 配对与直连只允许 HTTPS 或回环 `http://`（`127.0.0.1`/`localhost`），非回环 `http://192.168.x.x` 会被硬拒——这导致普通家庭/办公室 Wi-Fi（无 HTTPS 证书）新手扫码/点链接无法直接连上。
- **APP 端受控放开（仅用户主动触发配对/确认连接的路径显式启用 `allowPrivateLanHttp=true`）**：
  - 额外允许 **RFC1918 私网 IPv4 字面量** 的 `http://`：`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`（仅 IP 数字字面量，**域名一律不享受 HTTP 例外**以防 DNS 重绑定；拒绝前导零 `010.x`、十六进制、十进制整数 IP 等变形写法，端口不得为 0）。
  - **公网 IP 与任何公网域名的明文 `http://` 仍然硬拒**：`startPair`（V1）、`startBrokerPair`（V2 发 P1 前复核）与 `PhoneConnectionService.connectDirect`（WS 直连）三处全部走同一 `LanSecurityPolicy` 门禁（此前 `startBrokerPair` 内部残留旧双参严格检查已在维护轮修复）。
  - 纯函数 `BrokerPairPayloadParser.parse(query, now, releaseBuild)` 三参数默认入口仍保持 `allowPrivateLanHttp=false` 严格默认，单元测试中原严格拒绝断言原样保留。
  - 私网明文配对必经**明文风险确认弹窗**（V1、V2、手动输入地址点「配对并连接」都会先弹确认框并附「局域网明文风险提示」，不绕过确认）；取消或失败不覆盖旧绑定。
- **服务端传输门禁配套（2026-12-25 维护轮跨层修复）**：
  - 纯 HTTPS/回环判定函数 `isTransportSecureForBroker` 逻辑**完全不变**；B1（`/api/pair/broker/create`）/P1/P2/R1 实际调用改为 `isPairHttpTransportAllowed(req)` = 原 `isTransportSecureForBroker(req)` **或** `isDirectPrivateLanCleartext(req)`。
  - `isDirectPrivateLanCleartext` 只在同时满足以下全部条件时放行明文：**TCP 对端源 IP（`socket.remoteAddress`）与本机接收目的 IP（`socket.localAddress`）都是严格 RFC1918 私网 IPv4**（支持 `::ffff:` 前缀规范化），且请求**不含任何代理/转发头**（`X-Forwarded-Proto`、`X-Forwarded-For`、`X-Real-IP`、`Forwarded` 出现任意一个即拒）。这样公网 IP、CGNAT、169.254、经 NAT 回流到本机公网地址的连接、以及局域网反向代理转发来的明文流量**仍然一律 403 `HTTPS_REQUIRED`**（固定 3 键响应，提前拒绝分支会先 `req.resume()` 防 TCP RST）。V1 `/api/pair` 与 `/device` WS 升级本就允许局域网明文（`/device` 仍强制校验设备 token）。
- **让手机跨机连上电脑的两种局域网启动方式（按需求二选一）**：
  - **方式 A（推荐安全拓扑：管理页不暴露到局域网、本机免登录）**：保持默认 `HOST=127.0.0.1` 不变，额外绑定独立设备面到电脑私网 IP（可固定设备端口，避免重启随机变）。Windows PowerShell 示例（`192.168.10.6` 换成你电脑实际 Wi-Fi IP）：
    ```powershell
    $env:HOST='127.0.0.1'; $env:DEVICE_HOST='192.168.10.6'; $env:DEVICE_PORT='5180'
    node server.mjs
    # 启动日志 PF_READY {"port":5173,"devicePort":5180}；本机浏览器打开 http://127.0.0.1:5173/
    ```
    本机浏览器免登录打开管理页 →「设备」页分享卡片会自动选中「设备面直连端口 `http://192.168.10.6:5180`」→ 复制配对文字发到手机 → 手机 APP 点「从剪贴板粘贴并一键配对」确认即可（也可用 APP 扫码/手动填）。**设备面端口不提供 `/connect.html` 网页，手机直接开设备面端口的 `/connect.html` 返回 403 是正常的。**
  - **方式 B（希望手机直接点 `connect.html` 网页引导链接）**：把管理面绑到电脑私网 IP，并在 Windows 防火墙弹窗只勾「专用网络」（不建议为省事绑 `0.0.0.0`）：
    ```powershell
    $env:HOST='192.168.10.6'; node server.mjs
    ```
    - 本机管理页访问 `http://192.168.10.6:5173/`（注意此绑定下服务**不监听 127.0.0.1**，健康检查也要请求 `http://192.168.10.6:5173/health` 而不是 `127.0.0.1`）。
    - 首次打开网页时因 D-03 规则（非回环来源不能免 token 签 `/api/ws-ticket`，否则同 Wi-Fi 陌生人打开 `/` 就能白拿控制台权限）会弹出**「需要管理令牌（apiToken）连接工作台」**卡片：从本机 `data/config.json` 复制 `apiToken`（`pf_` 开头）粘贴进去即可换一次性 ticket 连上 `/ws`（token 只保存在当前标签页 `sessionStorage` 与内存，不写 `localStorage`，标签页关闭即清；若绑的是 `HOST=0.0.0.0`，本机用 `http://127.0.0.1:5173/` 打开则直接走回环免 token 引导）。局域网陌生人没有 `apiToken` 依然连不上 WS、调不动 `/api/*`。
    - 登录连上后分享卡片复制 `http://192.168.10.6:5173/connect.html#...` 发给手机浏览器打开即可（若启用了 V2 模式，需启动时加 `$env:PAIR_BROKER_HTTP='1'`）。
    - 非 HTTPS 局域网页面不是浏览器 Secure Context，`navigator.clipboard` 不可用，网页 `copyText()` 会自动回退 `execCommand('copy')` 复制（已用真实无头 Chrome 在非回环 HTTP 页面实测通过）。
  - 无论哪种方式，**公网反代仍严禁放行 `/`、`/ws`、B1/B2**，公网只放设备必需的 `/api/pair`、`/device`（及按需 P1/P2/R1，公网明文仍被 `HTTPS_REQUIRED` 拒绝）。完整电脑 AI 部署话术见 [docs/AI-SETUP-PROMPT.md](docs/AI-SETUP-PROMPT.md)。
- **同一 Wi-Fi 免外网下载 APK（可选）**：把 APK 复制到程序 `web/` 目录并命名为 `phonefloat.apk`（静态服务器会返回 `application/octet-stream`），然后把分享卡片里「APK 下载地址」改成 `http://<电脑局域网IP>:<端口>/phonefloat.apk`，引导页的下载按钮就会直接从这台电脑下载 APK，无需访问 GitHub。注意跨签名覆盖安装限制见下节。

## GitHub 仓库、APP 检查更新与一键发版（v0.2.3+ / AP-6a）

- **公开仓库**：<https://github.com/kaixinzhang349-rgb/phonefloat>（含完整分模块提交历史、`.github/workflows/ci.yml` 与 `.github/workflows/release-apk.yml`）。
- **APP 内置 GitHub 更新功能**（首页「GitHub 版本更新」区块）：
  - 默认更新仓库为 `kaixinzhang349-rgb/phonefloat`，也可改成任意**公开** GitHub 仓库（`owner/repo` 或 `https://github.com/owner/repo(.git)`；非 `github.com` 域名、userinfo、query、多余路径一律拒绝）。
  - 支持「启动 App 时自动检查更新」（默认开启，离线/无 Release 时只静默更新状态文本不弹窗）、「包含预发布版本（prerelease）」（默认关闭）与手动「检查更新」/「打开 GitHub 发布页」。
  - 从 GitHub `/releases` API 拉取并按 **SemVer** 比较最高版本（过滤 draft；非预发布模式过滤 prerelease），弹窗展示更新日志；发现新版本可调起**系统 `DownloadManager`** 下载 `.apk` 到系统 `Download` 目录（下载链接仅允许 GitHub 官方域名且路径以 `.apk` 结尾），下载完成后由用户在通知栏**手动确认安装**（Android 安全限制，APP 不静默安装自身）。
  - 更新配置单独存于 `SharedPreferences("pf_update")`（键 `githubRepo`/`autoCheck`/`allowPrerelease`），**绝不改动配对存储 `"pf"` 的 4 个键**；`AndroidManifest.xml` 未新增任何权限或组件（不用 FileProvider）。

### 如何发布一个新版本给所有 APP 用户更新

1. 在 GitHub 仓库按 `git tag v0.2.6` 推送标签（或在 GitHub Actions 页手动运行 **release-apk** 并输入 `v0.2.6`）：

   ```bash
   git tag v0.2.6
   git push origin v0.2.6
   ```

2. `release-apk.yml` 会自动：把仓库内公开的固定测试 keystore（[`android/ci/debug.keystore`](android/ci/README.md)）复制覆盖到 AGP `computeAndroidFolder` 的全部候选位置（含 GitHub Linux runner 预设的 **`XDG_CONFIG_HOME/.android`**、`ANDROID_USER_HOME`、`ANDROID_PREFS_ROOT`/`ANDROID_SDK_HOME`/`TEST_TMPDIR`/`HOME` 及 Java `user.home` 对应 `.android` 目录；**不修改**这些环境变量本身的值，避免 AGP 路径冲突异常）→ 对齐 CI 内构建的 `versionName` 为标签版本（并计算单调递增 `versionCode`，避免安装后误判仍在旧版）→ 跑全部 Android JVM 单元测试（测试不过不发版）→ 构建 APK → 创建 GitHub Release、上传 `phonefloat-<tag>.apk` 并自动生成更新日志。
3. 用户手机上的 APP 下次启动（或手动点「检查更新」）即会发现新版本（如 `v0.2.6`），查看更新日志并一键下载安装。
4. 标签名带 `-` 后缀（如 `v0.3.0-beta.1`）时工作流会自动将其发布为 GitHub **prerelease**，默认关闭预发布的用户不会被打扰。
5. **签名与覆盖安装说明（2026-12-25 重要修复）**：此前 `release-apk.yml` 直接用 runner 默认 `~/.android/debug.keystore`，实测 `v0.2.3`（证书 SHA-256 `5d1ddb6b…`）与 `v0.2.4`（`a2b96db4…`）签名证书**不同**（每次 runner 随机生成），导致 APP 下载新包后无法覆盖安装、只能卸载重装。现已改为固定使用仓库内公开的 CI 测试 keystore，并用两次独立随机 runner keystore 实验验证固定后产物证书完全一致：
   - **首个实测证书固定的 CI 版本是 `v0.2.6`**：已在真实 GitHub Actions 全新 runner 上构建并下载 Release APK 实测签名证书 SHA-256 = `44f9348125495f684e0ce2c6ca20dea96e9eb55a118f271aab67e6681744178c`（正是固定 keystore 的证书），`versionName=0.2.6` / `versionCode=20006`。**自 `v0.2.6` 起的 CI 发版之间证书固定，可直接覆盖升级**。
   - **`v0.2.3`、`v0.2.4`、`v0.2.5` 都是历史随机签名过渡包**（证书分别为 `5d1ddb6b…`、`a2b96db4…`、`6a8f0f32…`，互不相同）。其中 `v0.2.5` 是首次放 keystore 的过渡尝试——因 GitHub Linux runner 预设 `XDG_CONFIG_HOME=/home/runner/.config` 而 AGP 的 `getPrefsLocation()` 优先取 `XDG_CONFIG_HOME/.android`（优先于 `~/.android`），导致首次仅复制到 `~/.android` 未生效；已在本地模拟 `XDG_CONFIG_HOME` 复现根因并修正为覆盖全部候选目录。**从 `v0.2.3`/`v0.2.4`/`v0.2.5` 任意一个升到 `v0.2.6+` 仍需一次性卸载旧包再安装**（历史临时私钥已随 runner 销毁无法找回；卸载会清配对与无障碍授权，重装后需重配）。
   - 该公开 debug keystore 使用 Android 公开口令（`android`/`androiddebugkey`），任何人都能签出同证书包，**仅供自托管内测版本保持一致性，不是生产身份防伪签名**。若后续改用自有正式签名 APK，首次切换同样需要卸载重装；正式密钥请用 GitHub Secrets 管理，绝不提交进仓库。

### 新版安全配对（AP-6a）环境开关与公网放行白名单

- 全部新开关默认关闭（与 AP-5 行为一致）：`PAIR_BROKER_HTTP`（默认 `false`）、`RELAY_ENABLED`（默认 `false`）。开启后 `controllerId` 为 36 字符 `ctl_...` 并落盘持久化。
- 地址分离（无回退）：
  - `RELAY_LOCAL_URL`：**只给电脑侧 `relay-client` 出站隧道**用（如 `ws://127.0.0.1:.../relay`），绝不下发给手机。
  - `RELAY_PUBLIC_URL`：**手机端 R1 唯一 `relayUrl` 来源**（如 `wss://relay.example.com/relay`；非回环必须 `wss://`，路径 `/relay`、无 query/hash/userinfo）。未配置或非法时 R1 返回 `503 RELAY_NOT_CONFIGURED` 且 **0 签票**；手机端绝不从 `serverUrl` 推导 Relay 地址。
  - `INTERNAL_BROKER_SECRET`：可选 ≥32 字符随机串，仅用于同机跨进程内部验票 RPC（`127.0.0.1` 随机端口），**不打印日志、不写入 config**；跨公网 VPS Relay 到家庭 NAT 后 Broker 的在线验票未实现，明确标 `BLOCKED-B`（受 AP-6c 冻结）。
- 网页二维码默认仍为旧 `legacy` 6 位码（96 个旧 DOM ID 全保留）；在「设备」页把「二维码模式」切到 **V2 安全配对** 后，用 `x-api-token` 调管理端 B1 生成一次性 V2 URI（secret 只存页面闭包内存，不进 `localStorage`、不进 `S.pairCode`、不广播），手机扫后弹确认框，begin → confirm → ECDH(P-256)+HKDF-SHA256(35B info)+AES-256-GCM 解出 `pfd_` token。
- **公网反代白名单铁律（切勿放宽）**：即使启用 V2，公网也只允许手机端必需的 `POST /api/pair`、`/device`（以及按需的 `POST /api/pair/broker/begin`、`POST /api/pair/broker/confirm`、`POST /api/relay-ticket`）。**严禁**把管理端 `B1 /api/pair/broker/create`、`B2 /api/pair/broker/inspect`、`x-api-token` 或网页 `/`、`/ws` 暴露到公网；公网/非私网明文、带代理转发头的明文或 NAT 回流到本机公网 IP 的 P1/P2/R1/B1 请求一律强制 `403 HTTPS_REQUIRED`（仅回环、HTTPS 及用户批准且满足严格直连条件的 RFC1918 私网明文例外放行，见上节）。
- 撤销与 WAL 安全闭环：`revocations.jsonl` 只存 token 哈希并 fsync，启动时**在监听任何端口前同步恢复**，损坏行/半行写入宁可拒绝启动也不让已撤销设备复活；写盘失败进入 `securityDegraded`（暂停新配对、不中断既有正常设备指令并周期自动重试）。

## 和其他项目的关系（不是什么“新发明”，是一套取舍）

| 项目 | 形态 | PhoneFloat 的差异 |
| --- | --- | --- |
| scrcpy / ws-scrcpy | ADB 投屏到桌面或浏览器，全画面 + 键鼠 | 需要 USB / ADB / 同网段或热点；PhoneFloat 不要 ADB、不要同网，不传画面 |
| ScrcpyOverWebRTC 等云端方案 | scrcpy + WebRTC，浏览器直控、多机矩阵 | 功能更全也更重（Agent/ADB/TURN）；PhoneFloat 只做 KB 级指令，手机仅装一个白名单小 App |
| droidVNC-NG | 免 root Android VNC 服务 + 内置 noVNC | 全屏 VNC 流量、GPLv3；PhoneFloat 无截图/无视频、权限更小，偏办公低调体验与宏自动化 |
| RustDesk / AirDroid / 向日葵 | 远程桌面或带账号云中转的完整产品 | 重、有账号/云/订阅；PhoneFloat 自托管、无账号、单文件服务、无需联网到第三方 |
| AutoX.js / MacroDroid / Tasker | 手机本地自动化脚本 | 它们在手机里自己跑脚本；PhoneFloat 是电脑鼠标实时下发 + 浮窗 + 服务端调度 |

**定位**：只要上下滑、暂停、返回、调音量这类简单触控时，“不传画面”的极简指令通道更轻、权限更小、更低调。要完整投屏请用 scrcpy 系。

| 2.0 设备与配对 | 2.0 自动化（自动浏览 / 快捷指令 / 宏） |
| --- | --- |
| ![控制台](preview/main.png) | ![自动化](preview/automation.png) |

## 三种后端（自动选择）

| 后端 | 触发条件 | 链路 | 适用 |
| --- | --- | --- | --- |
| **device（2.0 新增）** | 手机 App 连上 `/device` | 浏览器 → 电脑 `server.mjs` → 公网入口（反向隧道 / 组网）→ 手机 App 无障碍手势 | 手机只联网、电脑当服务器；只做滑动/暂停等极简控制，不传画面 |
| **adb（1.x）** | `--adb` 且电脑检测到设备 | `adb shell input` → USB / 热点 / 蓝牙 PAN / 以太网 | 真机 + 可叠加 ws-scrcpy 投屏；隔离/延迟按 §连接 |
| **mock（默认）** | 无设备连接 | 无（页面内模拟信息流） | 演示、自动测试 |

## 2.0 新增功能（按办公人群）

- **摸鱼党**：置顶浮窗、中性标题「工作台」、老板键 `` ` `` / `~` / `Esc` 秒切「周报汇总.xlsx」、一键静音 / 暂停、手机端不截屏（0.2.2 起支持 App 内扫码配对）。
- **内容 / 运营**：**自动浏览**（循环上滑，间隔 1–300s、抖动 0–50%，服务端执行、计数、可停）；**快捷指令** 8 个（上/下滑、暂停、返回、主页、静音、音量±）；**快捷宏** 可拼「上滑 × N + 点赞位点击（X 93%, Y 63%）+ 等待」，支持编辑、步骤排序和中途停止。
- **会议 / 专注**：内置宏「会议模式（静音+暂停）」「一键静音」「返回桌面」「刷两条 + 暂停」；**页面内快捷键**（仅控制台窗口聚焦且非输入框时生效，非 OS 全局快捷键）`↑/↓`、`Backspace`、`+/-`、空格、`` ` ``。
- **多设备 / 开发**：设备列表（在线状态、当前设备、选用、改名、移除）；6 位配对码（10 分钟有效、用后轮换、1 分钟最多失败 8 次）；设备 token 仅存 SHA-256；**HTTP API** `POST /api/command` + `GET /api/status`（`x-api-token`）。
- **手机只联网**：Android App 主动出站连 `wss://…/device`，手机不开放端口；不需要热点、USB、蓝牙、ADB；数据走自己的 4G/5G。

![场景与接入](preview/float.png)

## iPhone / iPad Safari 控制端

iPhone 和 iPad 可以作为**控制端**，在 Safari 中打开工作台并控制已连接的 Android 手机；**iOS 被控端仍未提供**，Android APK 也不能安装到苹果设备。

- 页面启用 `viewport-fit=cover` 并处理刘海、圆角与底部 Home 横条安全区域；390px 竖屏和 844px 横屏布局均无横向溢出。
- 触控设备的主要按钮目标至少 44px，表单字号至少 16px，避免 Safari 聚焦输入框时自动放大；场景提示和管理令牌弹层同样适配安全区域与滚动。
- 页面切到后台、进入 BFCache 或断网时会关闭旧 WebSocket，回到前台/网络恢复后立即重新握手同步状态，**不会自动重发控制指令**。不支持 Document PiP 的苹果浏览器会明确提示只能打开独立控制页，不冒充置顶浮窗。
- 苹果设备打开 `connect.html` 时会隐藏 Android 安装/无障碍步骤，改为显示网页控制台入口。管理页仍需按本文局域网方式绑定；若浏览器要求 `apiToken`，在电脑端 `data/config.json` 获取后自行粘贴，严禁把管理页或令牌暴露到公网。
- 复制配对信息优先使用系统剪贴板；非安全上下文走兼容兜底，兜底也失败时会如实提示长按手动复制，不再假报成功。

> 验证边界：上述场景已通过 Chromium 的 iPhone 尺寸、UA 与触控仿真测试，**不等于已在真实 iPhone/iPad Safari 上验收**。真机 Safari 的地址栏伸缩、系统手势与后台策略仍建议实机复核。

## 快速开始（本机演示，30 秒）

```bash
cd phonefloat
node server.mjs          # http://127.0.0.1:5173
```

1. 打开 <http://127.0.0.1:5173>：默认进入 **U2 场景新首页**（听歌 / 短视频 / 播客 / 自定义四张场景卡 + 扫码配对区）；点击「经典工作台」或右上角视图切换按钮可随时切回原来的经典控制台（简洁三按钮 + 「高级」完整面板），切换过程不重载页面、不断开 `/ws`。兼容直达参数：`?view=classic`、`?tab=automation`、`?tab=devices`、`?advanced=1`、`#tab-*` 会自动进入经典视图；`?view=scene` 强制进入场景首页。
2. 不接手机也能点：拖拽上/下滑、滚轮、右键返回、单击暂停、音量条、老板键、浮窗都走演示后端（mock）。
3. **手机扫码配对**：手机 App 点「扫码配对（扫电脑上的二维码）」，扫简洁页 / 设备页的二维码即可自动读入地址+配对码并配对（二维码内容 `phonefloat://pair?server=…&code=…`；系统扫码器扫到也能打开 App）。或者手动填：
4. 想模拟一台「只联网的手机」：复制「设备」页的配对码（或启动日志里的配对码），另开终端：

```bash
node tools/sim-phone.mjs --server http://127.0.0.1:5173 --code <配对码> --name 备用机
```

> 模拟手机用到 Node 22+ 内置的 WebSocket。Node 18/20 上它会提示改用 Node 22 运行（`server.mjs` 本身在 Node 18 可跑）。

顶部徽标变成「联网设备」，右上角设备列表出现「备用机 · 在线 · 当前」，所有指令都会打到它并等待 ack。按住拖拽 / 自动化页的按钮 / 宏都会真实下发。

## 接入真 Android 手机（手机只联网 + 反向隧道）

### 免同一 Wi-Fi：Tailscale 快速方案（Windows，无需 VPS）

适合手机使用 4G/5G、电脑使用宽带或网线，且两端都能安装 Tailscale 的场景。这里使用 **Tailscale Serve 的组网内 HTTPS 入口**，不是把 `100.x` 虚拟 IP 直接拿去走明文 HTTP（PhoneFloat 会按安全策略拒绝 CGNAT 明文地址）。

1. 电脑安装并登录 Tailscale，确认 Tailscale 管理后台已启用 MagicDNS 与 HTTPS Certificates；安装 Node 22+。
2. 在仓库根目录执行：

   ```powershell
   npm run start:tailscale
   ```

   脚本默认启动最新代码的安全双端口实例：管理面 `http://127.0.0.1:5174`、本机设备面 `127.0.0.1:5180`、Tailscale HTTPS 入口 `8443`，运行数据独立保存在 `data/tailscale/`。脚本会输出实际的 `https://<电脑名>.ts.net:8443` 配对地址，写入控制台配对信息并执行 8 项入口验收。重复执行会复用当前实例，不会重复启动。

3. Android 手机安装 Tailscale，登录**与电脑相同的 Tailscale 账号**并显示 Connected。然后在电脑控制台点「复制配对信息」或让手机扫描配对二维码，在 PhoneFloat App 中确认配对并开启无障碍。
4. 手机保持 Tailscale 与 PhoneFloat 的后台运行/电池白名单。确认 Tailscale 仍连接后，可以关闭手机 Wi-Fi，用 4G/5G 验证上滑、暂停和 ACK 回执。
5. 电脑重启后重新执行 `npm run start:tailscale` 即可恢复 PhoneFloat；Tailscale Serve 配置本身会保留。

安全边界：该入口**仅 tailnet 内可访问**，脚本不会启用 Funnel，也不会重置或覆盖其它 Serve 端口。Serve 只转发到独立设备面，`/`、`/ws` 和管理 API 均保持 403，管理控制台不会暴露给手机或公网。已有其它 443/Funnel 服务不受影响。

基础验收（需把地址换成脚本实际输出）：

```bash
npm run verify:tailscale -- --url https://<电脑名>.ts.net:8443 --data-dir data/tailscale
```

如需在无其它在线设备时做模拟手机全链路验收，可追加 `--full-pair`：会真实完成配对、WSS 连接和指令 ACK，然后自动撤销并删除模拟设备。此项是**模拟器验证，不等于 Android 真机验收**；这些实时组网脚本不纳入隔离的 `test:all`。

### Windows 免 Node 整合包、开机自启与状态命令

- **生成整合包**（在装有 Node 22+ 的 Windows 上执行）：`npm run package:win` → 生成 `dist/PhoneFloat-win-x64/` 与 `dist/PhoneFloat-win-x64.zip`（含 SHA-256）。包内自带 `node.exe`、服务端、`使用说明.md`（即 `docs/快速上手.md`）以及双击入口 `Start-PhoneFloat.cmd` / `Stop-PhoneFloat.cmd` / `Status-PhoneFloat.cmd` / `Install-Startup.cmd` / `Remove-Startup.cmd`。解压后双击 `Start-PhoneFloat.cmd` 即可，电脑无需安装 Node 与 npm。
- **开机自启**：`npm run autostart:install`（或双击 `Install-Startup.cmd`）会在当前用户「启动」文件夹写入 `PhoneFloat-Tailscale.vbs`，登录 Windows 后隐藏窗口自动执行 `start:tailscale` 流程（启动前会等待 Tailscale 就绪）；`npm run autostart:uninstall`（或 `Remove-Startup.cmd`）可移除。
- **状态 / 停止**：`npm run status:tailscale`（双击 `Status-PhoneFloat.cmd`）显示服务 PID、健康检查、Tailscale 状态、配对地址与开机自启是否安装；`npm run stop:tailscale`（双击 `Stop-PhoneFloat.cmd`）只停止 PhoneFloat 服务并保留 Tailscale Serve 配置，再次 `start:tailscale` 即恢复。

### VPS + FRP + Nginx 方案（可选）

> ⚠️ **不要把 `server.mjs` 的 5173 端口直接暴露公网**：`/`、`/ws` 与 `/api/*` 管理面只允许本机回环访问（`/api/*` 有 `apiToken` 鉴权，`/ws` 自 B 阶段起也要求一次性 ticket 或 token 与同源 Origin 校验，`/` 本身无登录）。公网入口**只反代 `POST /api/pair` 和 `/device` 两个路径**（下面 Nginx 示例已按这个限制配置）。

以 VPS + frp + Nginx 为例（≈10 分钟）：

```toml
# ① VPS：frps.toml
bindPort = 7000
proxyBindAddr = "127.0.0.1"     # 关键：映射端口只绑本机，公网只能走 Nginx 443

# ② 办公电脑：frpc.toml（只需出站）
serverAddr = "你的VPS公网IP"
serverPort = 7000
[[proxies]]
name = "phonefloat"
type = "tcp"
localIP = "127.0.0.1"
localPort = 5173
remotePort = 7010
```

```nginx
# ③ VPS：Nginx 只放行配对 + 设备通道（TLS 用 Let's Encrypt）
server {
  listen 443 ssl http2;
  server_name pf.example.com;
  # ssl_certificate ...; ssl_certificate_key ...;

  location = /api/pair { proxy_pass http://127.0.0.1:7010; proxy_set_header Host $host; }
  location = /device {
    proxy_pass http://127.0.0.1:7010;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
  }
  location / { return 403; }   # 控制台、/ws、/api/command 绝不公开
}
```

1. 手机安装 `android/` 构建的 APK（见 [android/README.md](android/README.md)；历史构建记录与包内 `PhoneFloat-0.2.2-debug.apk` 表明 debug APK 已用 Gradle 8.9 + JDK 17 + SDK 34 编译过，请优先确认签名 keystore 与真机已装 APK 一致后覆盖升级）。
2. App 填服务器地址 `https://pf.example.com` + 控制台「设备」页的 6 位配对码 → 配对并连接；按 App 指引开无障碍（Android 13+ 侧载需「允许受限设置」）、自启动/电池白名单；保持亮屏解锁 + 抖音在前台。
3. 控制台设备列表出现手机 → 在线 · 当前；在「自动化」或手机面板上点「↑ 上滑 / 暂停」即真实生效。
4. 控制台「接入」页可保存公网地址（只用于提示/复制配对信息）。手机端流量走自己的 4G/5G；电脑流量走公司宽带；只有 TLS 指令经你的中转。

**没服务器/不想买 VPS**：优先使用上面的 Tailscale Serve 快速方案；也可用 ZeroTier 等组网，但必须另配受信 HTTPS 入口。不要直接填写 `http://100.x` Tailscale CGNAT 地址，PhoneFloat 会按公网明文安全策略拒绝。Cloudflare Tunnel 可作为另一替代（电脑出站，域名映射 `/api/pair` 与 `/device`，国内链路波动大）。**只有电脑在家庭宽带且有公网 IPv6/IPv4** 时才可能手机直连电脑，办公网内基本不成立。

### Docker 与部署模板（可选）

```bash
docker compose up -d --build     # 默认只绑 127.0.0.1:5173，数据存 phonefloat-data 卷
docker compose logs -f phonefloat
```

- `Dockerfile` 基于 `node:22-alpine`，零 `npm install`；`DATA_DIR=/data`、`HOST=0.0.0.0` 仅用于容器内部。
- `docker-compose.yml` 端口映射固定为 `127.0.0.1:5173:5173`，**不要**改成 `0.0.0.0` 暴露到办公局域网/公网。
- `deploy/frps.toml`、`deploy/frpc.toml`、`deploy/nginx-phonefloat.conf` 是跨网入口模板：frps 必须 `proxyBindAddr="127.0.0.1"` + `auth.token`，Nginx 只放行 `POST /api/pair` 与 `/device`（其余 403），TLS 证书用 Let's Encrypt 等自备。
- 免服务器替代：`tools/start-tailscale-windows.ps1` + `tools/tailscale-verify.mjs` 提供 Tailscale Serve 组网内 HTTPS 启动与验收；ZeroTier 等其它组网也需另配受信 HTTPS，不使用 CGNAT 明文直连。
- CI 在 `.github/workflows/ci.yml`（每次 push / PR 触发），含两个独立并行门禁 job：
  - `node-tests`（Ubuntu + Node 22）：显式跑完全部 **16 个 Node 测试脚本**（`device-test`、`ui-v2-test`、`b-guard-test`、自隔离 `smoke`、scene 三件套、`onboarding-ui-test`、`pairing-broker-test`、`relay-test`、`broker-http-test`、`broker-qr-ui-test`、`android-wiring-static-test`、`media-integration-test`、`ap5-integration-test`、`windows-launcher-static-test`；checkout `fetch-depth: 0` 供基线 `git show` 断言使用；无头 Chrome 在 Linux 带 `--no-sandbox`/`--disable-dev-shm-usage`）。
  - `android-tests`（Ubuntu + JDK 17 Temurin + Gradle 8.9 + SDK 34）：执行 `gradle --no-daemon --console=plain assembleDebug testDebugUnitTest`，**Android 编译与 JVM 单测已正式纳入 CI 门禁**。

## 自动化规则与协议

- 快捷指令（`action`）：`swipe`（`dir: up|down`）、`tap`（`x,y` 0–1）、`back`、`home`、`volume`（`delta: ±1`）、`setVolume`（`value`）、`mute`。
- 自动浏览：`{type:'runAuto', intervalSec:1..300, jitterPct:0..50, likeEvery:0..50}` / `{type:'stopAuto'}`；`likeEvery=N` 表示每 N 次上滑在点赞位（93%,63%）点一次，0=关；服务端 setTimeout 递归，间隔随机抖动；设备离线/切换设备自动停；计数广播 `routine`（count / likes / likeEvery）。
- 宏：最多 20 步、每步 `waitMs 0..10000`；`saveMacro {macro, run}` / `runMacro {id}` / `stopMacro` / `duplicateMacro {id}` / `moveMacro {id, dir: up|down}` / `deleteMacro {id}`；自定义宏可在构建器中编辑名称与步骤并上下排序，内置宏不可删（但可复制副本后再改/删）；运行中 `routine.macro` 广播进度与 `cancelling/targetDeviceId`。每次运行固定步骤快照和原目标设备；`stopMacro`、切换设备或目标断线会取消剩余步骤（已发出的当前步骤仍等待真实 ACK/超时，不会伪造撤回）。数据持久化在 `data/config.json`（可用 `DATA_DIR` 改）。
- 浏览器 `/ws`：`hello` → `hello/state`；`cmd` → `ack`；`selectDevice`、`renameDevice`、`forgetDevice`、`newPairCode`、`rotateApiToken`、`setPublicUrl`、`runAuto`、`stopAuto`、`saveMacro`、`runMacro`、`stopMacro`、`duplicateMacro`、`moveMacro`、`deleteMacro`；服务端主动推 `state/pair/macros/routine/event`，宏保存返回带 `clientCommandId` 的 `macroSaveAck`（确认成功才清草稿，失败保留），停止宏请求返回 `macroStopAck`。
- 设备 `/device?token=`：`welcome/ping/cmd` ←→ `hello/pong/volume/ack`；错误 token 返回 401；45 秒无消息断开；同设备重复连接顶掉旧连接。
- HTTP（除 `/api/pair`、`/health` 外都要 `x-api-token`）：`POST /api/pair {code,name,model,platform}` → `{deviceId,token}`；`POST /api/command` → `{ok,action,detail}`（原 V1 动作接口保持不变）；**U2 新增**：`POST /api/action {action,params,sceneId,macroId}`（统一 Action Engine，返回 `executionStatus` 7 态与 `errorCode`）、`GET /api/scenes`、`POST /api/scenes/switch {sceneId}`、`POST /api/scenes/save {profile}`、`POST /api/scenes/reset {sceneId}`；`GET /api/status`（含宏摘要）；`GET /api/macros`；`POST /api/macros/run {id}`（如实返回 `ok/cancelled` 与成功、失败、已处理、总步数）；`POST /api/auto {action:'start'|'stop', intervalSec, jitterPct, likeEvery}`；`POST /api/token/rotate`（返回新 token，旧的立即失效）；`GET /health`（无敏感字段）。
- **U2 场景动作真实边界（不虚报完成）**：场景按钮、场景页面内快捷键与面板内滚轮都走 `ActionEngine` → 底层 `CommandManager`。已实现动作：`SWIPE_UP`/`SWIPE_DOWN`、`SHORT_VIDEO_TOGGLE_PLAY`（短视频专用安全点按 `(50%,45%)`，**不是**媒体会话）、`NAV_BACK`、`NAV_HOME`、`VOLUME_UP`/`VOLUME_DOWN`、`VOLUME_MUTE`（设为 0 音量）、`TAP`、`EXECUTE_SHORTCUT`（执行已保存快捷宏并如实汇总成败步数）。**尚未实现**动作（`MEDIA_PLAY_PAUSE`、`MEDIA_PREVIOUS`、`MEDIA_NEXT`、`MEDIA_SEEK_*` 等）在引擎层直接返回 `executionStatus:'FAILED'` + `errorCode:'UNSUPPORTED'`，**不向手机发送任何指令、不降级点屏**。场景快捷键与滚轮映射默认全部关闭，快捷键严禁裸键、冲突不覆盖，滚轮仅在场景面板内生效（向下滚映射下一条 `SWIPE_UP`）。无障碍配置保持 `canRetrieveWindowContent="false"`。
- 审计日志：事件、HTTP 指令、配对、token 轮换等都会追加一行 JSON 到 `<DATA_DIR>/audit.jsonl`（不含 token / 设备凭据）。
- 隐私边界：设备端只存 token；服务端只存 token 的 SHA-256；服务端会把 API token、配对码通过本机 `/ws` 发给**本机控制的浏览器**——不要把 `/ws` 暴露公网。

```bash
# HTTP API 示例
curl -s -X POST http://127.0.0.1:5173/api/command \
  -H "content-type: application/json" -H "x-api-token: <接入页的 token>" \
  -d '{"action":"swipe","dir":"up"}'
```

## 测试与当前状态（2026-12-25 维护轮实测）

| 命令（均在 `npm run test:all` 中顺序执行） | 覆盖 | 最近结果 |
| --- | --- | --- |
| `node tools/device-test.mjs` | 自隔离服务（`PORT=0` + 临时 `DATA_DIR`）+ 模拟手机 WS：mock→device 切换、401/403 鉴权、配对轮换、D-04 不抢占、指令/ack、宏编辑/停止/原设备绑定、自动浏览、HTTP API 真实步数、持久化哈希、token 轮换 | **40/40 PASS** |
| `node tools/ui-v2-test.mjs` | 自隔离服务 + 无头 Chrome + 模拟手机：设备列表、快捷指令、静音、自动浏览、宏构建/编辑/步骤排序/停止、目标提示、更多菜单、真实写入失败留稿/恢复重试；iPhone 390/844px 横竖屏、触控/字号、安全区域声明、后台与 BFCache 回连、复制失败真实反馈、苹果端控制台指引、零控制台报错 | **35/35 PASS** |
| `node tools/b-guard-test.mjs` | B 安全护栏与 V2/D-04/D-07 专项：`/ws` ticket/Origin、一次性 ticket、64KB 帧/掩码/RSV/分片、非幂等 UNKNOWN 不重发、写失败回滚、跨站 32KB body 提前 403 不 RST、设备面白名单 | **41/41 PASS** |
| `node tools/scene-unit-test.mjs` | U2 纯模块单测：必备字段、快捷键禁裸键/冲突、CRUD、损坏隔离与 `.bak`、未实现动作 0 触达底层 | **61/61 PASS** |
| `node tools/scene-integration-test.mjs` | U2 真实隔离 server + 模拟手机集成：真实下发 ACK、切场景不断 `/device`、锁定离线 OFFLINE、设备口 403 | **18/18 PASS** |
| `node tools/scene-ui-test.mjs` | U2 无头 Chrome 端到端：默认场景首页、96 个旧 DOM ID 零丢失、同一 WebSocket 引用、真实回执、快捷键拦截 | **19/19 PASS** |
| `node tools/onboarding-ui-test.mjs` | 新手配对体验：场景首页 3 步引导/回环地址诊断与启动命令、复制配对信息全局提示、收起展开、V2 未开启自动回退传统 6 位码、iPhone 390px 无溢出与 ≥44px 触控、手机上线后引导自动收起 | **14/14 PASS** |
| `node tools/smoke.mjs` | **自起隔离服务**：无头 Chrome CDP v1 交互 + 老板键 + Document PiP | **40/40 PASS**（本环境 PiP 实测打开通过） |
| `node tools/pairing-broker-test.mjs` | 配对 Broker 状态机、nonce 绑定、防冒领/防重放、Relay 票据单次性、Relay 断线重连与在途指令不补投 | **55/55 PASS** |
| `node tools/relay-test.mjs` | Relay 服务绑定 fail-closed、鉴权与角色隔离、跨网络中继会话与 `relay-client` 白名单/非回环 `ws://` 硬拦截 | **62/62 PASS** |
| `node tools/broker-http-test.mjs` | P1/P2/R1/B1/B2 HTTP 契约与精确键集、限速、WAL 撤销 R-REV-1..7 真实子进程重启、`configStore.save` 失败回滚、跨进程 RPC、内部密钥零泄露；**含 2026-12-25 新增的本机 RFC1918 真实非回环 socket 拓扑与防伪转发头测试** | **85/85 PASS** |
| `node tools/broker-qr-ui-test.mjs` | 无头 Chrome F08/F09 二维码模式切换、V2 扫码闭环、降级提示；新手分享卡片与 `connect.html` 引导页；**含 2026-12-25 新增的分离平面分享、非回环 `apiToken` 登录卡片、非安全上下文复制降级与 V1/V2 链接真加载测试** | **30/30 PASS** |
| `node tools/android-wiring-static-test.mjs` | Android F10–F14 接线静态契约、纯 Kotlin 零 `android.*` 检查、`AndroidManifest.xml`/`ScanActivity.kt`/`build.gradle.kts` 与基线 `0bd01cf` 逐字节零差异、根 0 依赖、GitHub 更新隔离、私网二次门禁、CI 固定测试签名工作流 | **33/33 PASS** |
| `node tools/media-integration-test.mjs` | MediaSession 媒体控制权限与动作回执集成测试、D-07 设备面媒体 API 拒绝 | **12/12 PASS** |
| `node tools/ap5-integration-test.mjs` | AP-5 跨模块端到端集成：Broker + Relay + 场景媒体动作 + 会话恢复与 ACK 去重 | **20/20 PASS** |
| `node tools/windows-launcher-static-test.mjs` | Windows 一键启动脚本 `-Status`/`-Stop`/开机自启 VBS、5 个双击 `.cmd` 入口（ASCII + CRLF）、`package-windows.mjs` 整合包契约、`docs/快速上手.md` 与 README 顶部入口 | **24/24 PASS** |

`npm run test:all` 顺序运行以上 **16 个 Node 测试脚本**，合计 **589 项断言**（2026-12-25 维护轮全隔离实测通过；此外 Android 侧 `testDebugUnitTest` 另有 **85/85 项 JVM 单测**通过，`assembleDebug` 编译成功）。

- **已验证（代码已实现 / 本地测试通过 / 本地真实进程与浏览器验证通过 / GitHub CI 云端真实 runner 验证通过）**：Node 服务三后端切换、设备通道协议、多设备、自动浏览、宏、HTTP API、Web 界面 + 浮窗 + 老板键、V1/V2 配对与信封、WAL 撤销闭环、GitHub 自动发版与更新选版逻辑、局域网私网 HTTP 传输门禁与分离平面/非回环管理页登录流程（本机非回环 socket + 无头 Chrome 实测）。
- **未验证（真机验证未通过/未执行）**：真实 Android 手机安装 APK 与无障碍手势（红线禁止本轮装机/连 adb）；ws-scrcpy 投屏嵌入；公网 VPS/frp/Nginx 实际链路（AP-6c 冻结）。
- 兼容：桌面 Chrome/Edge 116+（PiP）；Firefox 151+ 部分；Safari 不支持 PiP（有独立小窗退化 `?float=1`）。手机端 minSdk 26（Android 8.0+），无障碍手势 API 24+。

## 目录结构

```
phonefloat/
├─ server.mjs              # 零依赖服务：mock / adb / device 三后端、配对、设备、自动浏览、宏、HTTP API
├─ package.json            # 服务端 Node >=18（测试与 sim-phone 需 Node 22+）；0 dependencies / 0 devDependencies
├─ README.md · LICENSE (MIT) · CHANGELOG.md · SECURITY.md · CONTRIBUTING.md · THIRD_PARTY_NOTICES.md
├─ Start-PhoneFloat.cmd / Stop-PhoneFloat.cmd / Status-PhoneFloat.cmd / Install-Startup.cmd / Remove-Startup.cmd  # Windows 双击入口
├─ Dockerfile · docker-compose.yml · .dockerignore · .gitignore
├─ .github/workflows/ci.yml  # Ubuntu + Node 22 跑全部 16 个 Node 测试脚本 + android-tests（JDK17/Gradle8.9/SDK34 编译与 JVM 单测）
├─ .github/workflows/release-apk.yml # v* 标签触发自动发版（固定公开 CI debug keystore + JVM 单测 + 上传 APK 到 Release）
├─ deploy/
│  ├─ frps.toml / frpc.toml          # 反向隧道（VPS + 办公电脑）
│  └─ nginx-phonefloat.conf          # 公网只放 /api/pair 与 /device
├─ docs/
│  ├─ 快速上手.md           # 5 分钟上手（整合包 / 源码两条路线、手机准备、配对、FAQ）
│  ├─ 方案梳理.md           # 需求/方案对比/隔离/风险/路线（v1.0）
│  └─ 功能矩阵.md           # 2.0 功能 × 人群 × 部署/协议速查
├─ src/                    # B 阶段模块化核心（config/registry/state/command/connection/backends/protocol/codec 等，零依赖）
├─ android/                # 手机端 Kotlin 工程（JDK 17 / Gradle 8.9 / SDK 34 已编译通过，85 项 JVM 单测通过；未真机装机）
├─ web/
│  ├─ index.html           # 控制台 + 四页签（设备/自动化/接入/场景）+ 伪装表格
│  ├─ style.css            # 深色 UI + 模拟信息流 + 浮窗 + 2.0 组件
│  ├─ app.js               # v1 交互（手势/音量/浮窗/老板键）+ window.PF
│  └─ office.js            # 2.0 扩展：设备/配对/自动浏览/宏/接入
├─ tools/
│  ├─ sim-phone.mjs        # 模拟手机（配对 + /device + 自动 ack）
│  ├─ test-helpers.mjs     # 隔离测试辅助层（PORT=0、临时 DATA_DIR、WS ticket 注入、CDP DevToolsActivePort）
│  ├─ device-test.mjs      # 服务端集成测试（40 项，含宏停止/原设备绑定与 D-04 锁定/离线断言）
│  ├─ b-guard-test.mjs     # B 阶段安全护栏与 V2 专项测试
│  ├─ smoke.mjs            # v1 界面冒烟（自隔离 14+4 条件项，默认不碰 5173）
│  ├─ ui-v2-test.mjs       # v2 界面端到端（35 项，含宏编辑/停止/失败留稿与 iPhone 仿真）
│  ├─ start-tailscale-windows.ps1  # Windows 一键启动/状态/停止/开机自启
│  ├─ tailscale-verify.mjs         # Tailscale 入口基础验收 + 可选模拟手机全链路
│  ├─ package-windows.mjs          # 构建免 Node 整合包（dist/PhoneFloat-win-x64.zip）
│  └─ windows-launcher-static-test.mjs  # 启动器/整合包静态契约测试（24 项）
├─ preview/                # main.png / automation.png / float.png / stealth.png
└─ data/config.json        # 运行时生成（gitignore）：设备 token 哈希、宏、apiToken、公网地址
```

## 安全与合规（先读）

完整威胁模型、部署红线与漏洞报告方式见 **[SECURITY.md](SECURITY.md)**。最基本的四条：

1. 管理面（`/`、`/ws`、`/api/*`）默认只监听 `127.0.0.1`；局域网手机直连推荐用独立设备面监听器 `DEVICE_HOST` 指定本机内网网卡 IP（设备面仅放行 `GET /health`、`POST /api/pair`、`/device`，开启 `PAIR_BROKER_HTTP=1` 时再放行 P1/P2/R1，**不放行 `/`、`/connect.html` 或 `/ws`**）；`/ws` 需一次性 ticket 或 token 且校验同源 Origin，免 token 换 `/api/ws-ticket` 的引导仅限回环来源（非回环浏览器访问管理页需输入 `apiToken` 走网页登录卡片）；`/api/*` 需 `apiToken`；公网入口只反代 `POST /api/pair` 与 `/device`（Nginx 模板其余一律 403）。
2. 配对码 6 位 + 10 分钟过期 + 用后自动轮换 + 按来源 IP 分桶失败限速（8 次/分钟 → 429；`PAIR_CODE` 固定环境变量仅限本地隔离测试，永不过期，正式环境禁用）；高对抗环境请加 VPN/访问控制或改用组网。
3. `data/config.json` 含明文 API token 与设备 token 哈希，已加入 `.gitignore`；不要提交、不要随包分发；换 token 可删除对应字段/设备后重启。
4. 仅用于你拥有或获授权的设备，遵守公司 IT 规定；老板键/低调模式只隐藏本机界面，不会隐藏电脑到中转服务器的那条 TLS 连接。

## 已知边界（2.0 重点）

- 联网设备通道**没有画面回传**（只看你眼前的手机）；要看投屏请走 ws-scrcpy 嵌入（设备通道下仍可用本页按钮）。
- 手机端无障碍/保活是最大变数：侧载受限设置、厂商杀后台、锁屏、无障碍被系统关都会让 `ack` 变 false 或设备离线；手机端会带原因，控制台日志会显示「失败：…」。
- 公网部署必须按上面 Nginx 只放 `/api/pair` 与 `/device`；直接映射 5173 等于把无鉴权的控制台/API 放公网。frp 的 `proxyBindAddr` 要设 `127.0.0.1`，VPS 防火墙不要放行 7010。
- 配对码 6 位 + 失败限速（8 次/分钟）+ 10 分钟过期，仍属轻量防暴力，不是企业级认证；高安全场景换长随机码或前置 VPN/组网。
- Android 编译状态（2026-12-25 维护轮更新）：本仓库源码已在隔离 JDK 17 + Gradle 8.9 + SDK 34 工具链下多次执行 `clean assembleDebug testDebugUnitTest` 成功（85/85 JVM 单测通过），GitHub Actions `android-tests` 与 `release-apk.yml` 亦编译通过；`AndroidManifest.xml` 与 `android/app/build.gradle.kts` 保持与基线 `0bd01cf` 逐字节一致。**但仍从未在任何真实手机上安装验证**，装机前务必核对签名证书（CI `v0.2.3`/`v0.2.4`/`v0.2.5` 证书互不相同；CI `v0.2.6+` 使用已云端实测的固定公开 debug 证书 `44f93481…`；本地直接 `assembleDebug` 默认用本机 `~/.android/debug.keystore`，与 CI 证书不同，跨来源覆盖需先卸载或先对齐 keystore）。
- 后端仍是单进程内存态（在线设备、pending、自动浏览/宏运行态）；重启服务后设备会重连、token/宏/设置仍在。

## 开源发布清单 / Roadmap

**发 v0.2.0 GitHub Release 之前**

- [x] 编译 `android/`（2026-12-24：Gradle 8.9 + JDK 17 + SDK 34，命令行 `gradle assembleDebug` 成功，BUILD SUCCESSFUL）；**仍待真机装 APK 验证**：配对 → 无障碍（Android 13+ 允许受限设置）→ 滑动/暂停/音量/返回；记录机型与 ROM 差异。
- [ ] 录制 15–30 秒演示 GIF（浮窗上滑/暂停、自动浏览、宏、老板键、手机端配对），放 README 首屏。
- [ ] 建 repo 后补上仓库 URL、`SECURITY.md` 的私下报告渠道与 README 克隆命令。
- [ ] `git add` 前确认 `data/` 未被跟踪（`.gitignore` 已覆盖），检查无 token / VPS IP 泄漏。
- [ ] （可选）发布 Docker 镜像 / Release 附带 debug APK 与 SHA-256；确认 GitHub Actions 绿灯。
- [ ] （可选）英文 README（顶部已有 English overview）、演示页或短文档站。

**后续功能**

- 宏编辑/排序/复制；定时计划（cron 表达式）与 Webhook 触发；自动浏览的随机暂停/点赞策略。
- 管理页可选口令（仅当必须给局域网共享控制台时）；API token 轮换 UI；审计日志落盘。
- Android：快速设置磁贴、前台保活优化、可选低帧率预览（明确征得同意后再做）、多语言。
- 官方 ws-scrcpy 一键接入预设；Tailscale / Cloudflare Tunnel 一键脚本。
- iOS 不支持（系统限制），不在 roadmap 主线。

## 同网 / ADB 路线（USB、热点、蓝牙、隔离）

以下 1.x 的连接/隔离资料继续可用：ADB 后端与 device 后端共用同一套指令与宏（ADB 下也可用自动浏览/宏）。选哪种看「能不能插线 / 要不要看真实画面 / 是否必须隔离公司网」，完整对比见 `docs/方案梳理.md`。

### 不插线的热点方案（Android 11+，无需 USB）

**电脑开热点、手机连**是可行的：双方落在 `192.168.137.0/24` 这个私有网段，ADB / scrcpy 只走热点内部，不碰公司 Wi-Fi。但要想清楚**手机刷抖音的互联网从哪来**：

- 电脑热点默认把上游（公司网）通过 ICS/NAT 共享给手机 → 手机所有上网都从电脑出去，公司出口/防火墙看到的是「电脑 IP 在访问抖音」，还顺带把私人手机的流量接进了公司网。最不安全，也常被公司规定禁止。
- 更干净：让手机连热点但**不走它上网**（用自己 4G/5G）。部分机型需要在 Wi-Fi 静态 IP 里填一个不可达网关或关掉「智能切换移动数据/WLAN 助理」，否则断网时手机可能自动踢掉 Wi-Fi，ADB 跟着掉。
- 反过来 **手机开热点、电脑连**通常最省心（前提：电脑用网线，另有一块 Wi-Fi 网卡）：手机天然用自己的流量，电脑上网仍走有线默认路由，公司网络完全看不到手机流量。

配对步骤（电脑热点已开、手机已连上）：

```bash
# 手机：设置 → 开发者选项 → 无线调试 → 使用配对码配对设备，记下 IP、配对端口和 6 位码
adb pair 192.168.137.x:配对端口      # 输入 6 位配对码
# 配对成功后，看无线调试主页上的「IP 地址和端口」（和配对端口不是同一个）
adb connect 192.168.137.x:调试端口
adb devices                          # 出现 192.168.137.x:调试端口 device 即可
node server.mjs --adb
```

注意事项：

- 电脑需要可用的 Wi-Fi 网卡；组策略/MDM/安全软件可能禁用移动热点或 ICS。上游用**网线**最稳，Wi-Fi 共享 Wi-Fi 在部分网卡上不稳或掉线。
- 关闭「没有设备连接时自动关闭移动热点」；频段优先 5GHz（延迟低，且信号穿墙弱、SSID 不那么容易被隔壁看到）；SSID 改成中性名字。注意：热点 SSID 仍在广播，附近扫描 Wi-Fi 的人能看到。
- 无线调试的端口每次重开/重启都会变，配对的仍是同一台电脑时只需按新端口重新 `adb connect`；无线调试关闭或手机重启后要重新打开。
- Android 11 以下没有配对码界面，无线调试必须先用 USB 执行一次 `adb tcpip 5555`（或 root），做不到纯无线。
- 小米/红米等系统做 `input` 注入可能需要额外开「USB 调试（安全设置）」；各厂商省电策略可能杀掉后台导致连接断开。
- 若这台电脑常开全局 VPN / 代理（TUN 模式），去手机网段的 ADB 流量可能被路由劫持导致连上就断；需加走本地子网的路由或关掉 VPN。
- 手机连着热点时若把电脑网络共享给它，手机放锁屏也仍在用公司网；务必确认手机没有在后台同步相册/更新，别把私人数据倒进公司出口。

### 蓝牙 PAN（备选，只适合低频指令）

蓝牙也能当“网线”，但分两种用法，别混：

- **蓝牙个人局域网（BTPAN / 蓝牙网络共享）**：手机开「蓝牙网络共享」，Windows 配对后在 `设置 → 蓝牙和设备 → 设备 → 其他设备 → 手机 → 个人局域网 (PAN) → 加入 → 接入点 → 连接` 加入手机 PAN。手机当网关（电脑侧 `ipconfig` 看「蓝牙网络连接」的默认网关，常见 `192.168.44.1`），电脑拿到同网段地址；手机上网仍走它自己的 4G/5G，不经过公司网络、也没有 Wi-Fi SSID 可扫。PC 上网仍走以太网（用 `route print` 确认默认路由）。
- **蓝牙 HID（把电脑鼠标当蓝牙鼠标给手机）**：Windows 不能当蓝牙 HID 外设，普通 PC 鼠标无法直接变手机鼠标；即使收到鼠标，抖音这类触摸流也不能可靠滑动。不可行。

蓝牙 PAN 上跑 ADB：

- Android 11+ 可先试「无线调试」：若启用后界面能给出蓝牙网段的 IP 与端口，直接 `adb pair` / `adb connect`；不少机型要求先连上 Wi-Fi/以太网才能开无线调试，这条不保证成功。
- 稳妥做法要一次性 USB（或 root）：`adb tcpip 5555` 后拔线，加入 PAN，再 `adb connect <手机PAN地址>:5555`；重启手机后失效需重新执行。仅靠蓝牙 PAN 且完全不插 USB，非 root 机型多半走不通。
- 带宽现实：蓝牙 PAN 实测吞吐约 0.5–1.5 Mbps、延迟与抖动明显。ADB 指令（滑动/点击/音量）很轻，够用；scrcpy 画面需降到 `640` 分辨率、约 `800K` 码率、10fps 左右才勉强流畅，刷抖音基本是幻灯片，不适合浮窗看视频。
- 其他坑：蓝牙耳机占着带宽时更慢；部分 Windows 蓝牙驱动 PAN 会断；手机通知栏会常驻「蓝牙网络共享已连接」；电脑必须带蓝牙且没被公司策略禁用；手机锁屏/省电可能断开。

### 完全隔离：手机走自己流量、电脑走自己宽带

目标：手机公网只走 4G/5G，电脑公网只走公司网线，两者之间只保留一条本地控制链路，互不转发上网流量。

- **正确拓扑：手机当网关（开热点 / 蓝牙网络共享），电脑当客户端。** 不要用电脑热点共享宽带给手机——ICS 天生 NAT，手机流量会被转进公司网，做不到隔离。
- 手机侧：保持移动数据开启；不要连公司 Wi-Fi（开热点本身即 AP，不需要连 Wi-Fi）；关闭「WLAN 助理 / 智能切换移动数据 / 双网加速」；热点改 5GHz、中性 SSID，关闭「无设备时自动关闭」；最好插着充电。
- 电脑侧（需要有线 + 另一块 Wi-Fi 网卡）：工作网继续走以太网，Wi-Fi 连手机热点；把这块 Wi-Fi 的默认出口废掉，只留同网段直连：
  - 简单做法：把该 Wi-Fi 设为「按流量计费」，并把接口跃点数调高：`Set-NetIPInterface -InterfaceAlias "Wi-Fi" -InterfaceMetric 999`，然后 `route print` 确认 `0.0.0.0/0` 仍只指向以太网。
  - 彻底做法：记下当前 IP 后改成静态 IP（掩码 `255.255.255.0`、**网关留空、DNS 留空**），这样 Wi-Fi 上连默认路由都不会生成，PC 绝无可能借手机流量上网。
- 验证隔离：PC 浏览器查到的公网 IP 仍是公司出口；手机关掉 Wi-Fi 后查到的公网 IP 是运营商；`adb devices` 里能看到 `192.168.x.x:端口`。
- 残余痕迹（数据面隔离 ≠ 终端无痕）：手机热点 SSID 仍会广播（5GHz 穿墙弱、降低被扫到的概率）、手机通知栏显示热点已连接、Windows 会多一个 Wi-Fi 连接/网络配置文件、公司 EDR/网络准入可能记录多网卡或热点/蓝牙配对。电脑若只有一块 Wi-Fi 网卡，无法同时保留公司网，改用 USB 或蓝牙 PAN / Wi-Fi Direct。
- 隔离度排序：**USB**（只走 ADB，零网络共享）> **手机热点 → 电脑第二网卡 + 路由收紧** ≈ **蓝牙 PAN**（慢）≈ Wi-Fi Direct P2P（需第三方工具）≫ **电脑热点 ICS**（不隔离）。

## 快速开始

```bash
cd phonefloat
node server.mjs
```

打开 <http://127.0.0.1:5173>：

1. 先在手机画面上试试：按住拖拽上下滑、滚轮翻页、右键返回、单击暂停。
2. 点顶部「浮窗」或右侧「开启置顶浮窗」，手机面板会变成一个始终置顶的小窗口（Chrome / Edge 116+，Firefox 151+；Safari 不支持，会自动退化用独立小窗）。
3. 手机音量用面板下方的 `−` / `+` 或滑条调节。

> 端口可用 `PORT=8080 node server.mjs` 改；服务默认只监听 `127.0.0.1`。

## 接真机（ADB 控制模式）

前提：电脑有 `adb`（Android SDK Platform Tools），手机开启「开发者选项 → USB 调试」，用数据线（或同一局域网无线调试）连上电脑并在手机上允许此电脑。

```bash
node server.mjs --adb
```

- 服务启动时会执行 `adb devices`、`wm size`、读取型号与媒体音量；手机端不要停留在支付/银行等敏感页面。
- 手势映射：向上拖 = 下一条（`input swipe` 从屏幕 74% 滑到 28%）；向下拖 = 上一条；轻点 = `tap`；右键/Backspace/返回按钮 = `keyevent 4`；主页 = `keyevent 3`；音量 ± 与滑条 = `cmd media_session volume --stream 3 --set N`。
- ADB 模式**不含画面流**，此时手机区域仍显示演示信息流。要真实画面，接着看下一节。

## 接入真实画面（ws-scrcpy）

1. 另行启动 [ws-scrcpy](https://github.com/NetrisTV/ws-scrcpy) 或 ws-scrcpy-web（默认在 `http://127.0.0.1:8000`）。
2. 在控制台右侧「实时投屏（可选）」填入其地址并点「嵌入」。
3. 嵌入后，鼠标拖拽/点击由 iframe 里的 ws-scrcpy 页面直接接管（它自己会向手机发触摸事件）；本页的返回 / 主页 / 音量 `−` / `+` 仍会通过 `/ws` 走 ADB 注入。
4. 当服务以 `--adb` 运行时这些按钮才对真机生效；演示模式下只是回执与日志。

也可以直接带参数打开：`http://127.0.0.1:5173/?embed=http://127.0.0.1:8000/`。

## 摸鱼模式（低调使用）

- **老板键 `` ` ``（反引号）/ `~` / `Esc`**：一键把手机画面换成「周报汇总.xlsx」表格，同时冻结播放、停掉手势、隐藏音量条和控制按钮；再按一次恢复。浏览器标签与浮窗标题统一为「工作台」。截图见 `preview/stealth.png`。
- **用浮窗而不是大面板**：置顶小窗约 330px 宽，放在屏幕角落像一列便签；浮窗里的标题栏名也是「工作台」。
- **浮窗半透明、悬停才显现**：「设备」页可设「未悬停时透明度」（默认 25%，5–100%）；鼠标移入或键盘聚焦时恢复不透明。也可切「极简 / 迷你」模式：极简只留 上滑 / 暂停 / 下滑 / 返回 / 主页 五个按钮，迷你就两个大按钮（上滑 / 下滑），不显示手机画面。
- **快捷键可自定义**：「场景」页「快捷键（可自定义）」里点「改键」后直接按想设的键（方向键、字母、Ctrl+字母均可，Esc 取消），保存在浏览器 localStorage；可一键恢复默认。默认仍是 ↑/↓（PgUp/PgDn）、空格、Backspace、+/−、`、~、Esc。
- **声音**：真实投屏请让手机保持静音/勿扰，不要把手机音频转发到电脑扬声器；音量按钮调到 0 或戴耳机。
- **待机**：无事时按老板键即可，不必关页面；恢复时按同一个键。
- 仅建议用于个人设备与合规的办公环境；若公司禁止安装未授权软件，请勿在办公电脑上运行。

![老板键伪装界面](preview/stealth.png)

## 操作与快捷键

| 操作 | 效果 |
| --- | --- |
| 在手机画面上按住上下拖 | 松手切换上一条 / 下一条（拖过 14% 高度或快速轻扫） |
| 滚轮 | 一次翻一条（420ms 节流） |
| 单击画面 | 暂停 / 继续播放 |
| 右键 | 返回上一级 |
| 点右侧头像栏的 ♥ / 评论 / 分享 | 演示模式下的点赞、提示（真实模式下由嵌入的投屏页自己处理） |
| `↑` / `↓` 或 PageUp / PageDown | 上一条 / 下一条 |
| `Backspace` | 返回 |
| `+` / `-` | 音量 +1 / −1 |
| 空格 | 暂停 / 继续 |
| `` ` `` / `~` / `Esc` | 老板键：切换「周报汇总.xlsx」伪装 |

## 冒烟测试

`tools/smoke.mjs` 会启动无头 Chrome / Edge，通过 DevTools 协议派发合成指针事件，自动验证：上滑切换、单击暂停 / 恢复、右键返回、音量 +、滚轮翻页、点赞、以及浮窗打开 → 收回全流程。

```bash
# 终端 1
node server.mjs
# 终端 2
node tools/smoke.mjs
# 找不到浏览器时：CHROME_PATH="C:/.../chrome.exe" node tools/smoke.mjs
```

无头环境同样可以真实打开 Document PiP 浮窗（测试里已验证 `pip-body` 样式类与面板回迁）；若换用不支持 PiP 的浏览器，脚本会打印 INFO 而不是报失败。

## 目录结构

```
phonefloat/
├─ server.mjs         # 零依赖 HTTP + 手写 WebSocket + ADB 桥接
├─ package.json
├─ README.md
├─ tools/smoke.mjs    # 无头浏览器冒烟测试（核心交互 + 浮窗）
├─ preview/           # 预览截图（main / float / stealth）
└─ web/
   ├─ index.html      # 控制台页面（手机面板、侧栏卡片）
   ├─ style.css       # 深色界面 + 模拟抖音信息流 + 浮窗样式
   └─ app.js          # 手势识别、音量、WebSocket、Document PiP 浮窗
```

## `/ws` 协议（方便接自己的后端）

浏览器 → 服务：

```json
{ "type": "hello" }
{ "type": "cmd", "action": "swipe", "dir": "up" }
{ "type": "cmd", "action": "swipe", "dir": "down" }
{ "type": "cmd", "action": "tap", "x": 0.5, "y": 0.6 }
{ "type": "cmd", "action": "back" }
{ "type": "cmd", "action": "home" }
{ "type": "cmd", "action": "volume", "delta": 1 }
{ "type": "cmd", "action": "setVolume", "value": 9 }
```

服务 → 浏览器：

```json
{ "type": "hello", "mode": "mock", "volume": 8, "maxVolume": 15, "device": "演示设备（Mock）", "hasDevice": false }
{ "type": "state", "volume": 9, "maxVolume": 15 }
{ "type": "ack", "action": "swipe", "ok": true, "detail": "" }
```

## 已知边界

- **只在桌面 Chromium 类浏览器上有真正的置顶浮窗**（Document Picture-in-Picture）；Firefox 151+ 也支持；Safari 无。退路是 `?float=1` 独立小窗 + PowerToys「始终置顶」（Win+Ctrl+T）。
- 本仓库只处理「输入注入」，不负责视频流；真实画面需要 ws-scrcpy 或后续自研的 WebRTC 推流。
- ADB 模式依赖手机已授权，且系统可能限制后台/无障碍类操作；`adb` 不在 PATH 时可用 `ADB_PATH` 指定路径，找不到会回退演示模式。
- 默认仅监听 `127.0.0.1`，没有登录鉴权。不要直接暴露到公网或办公局域网；ADB 等同于把手机控制权交给能访问这个端口的人。
- 适配当前 Android 模拟层，不涉及 root；不同厂商系统（MIUI / ColorOS 等）对模拟输入的策略可能有差异。
- 本仓库是演示 + 单机可用原型；若要「不依赖 Wi-Fi / USB / 蓝牙」，可保持 `web/` 前端不变，把传输层替换为自研 App + 蜂窝 WebRTC 中继（尚未包含在本仓库中）。
