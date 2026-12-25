# PhoneFloat 电脑端 AI 一键部署说明与复制话术（豆包工作 / WorkBuddy 通用）

> **本文档怎么用（写给人类用户）**：
> - **最省事的方式（只丢一个链接）**：把本文件的 raw 纯文本链接连同下面「话术 1」发给豆包工作、WorkBuddy 等电脑端 AI 助手即可，AI 读完链接会自己按标准流程部署。
>   - 固定话术链接：`https://raw.githubusercontent.com/kaixinzhang349-rgb/phonefloat/main/docs/AI-SETUP-PROMPT.md`
>   - 网页查看地址：`https://github.com/kaixinzhang349-rgb/phonefloat/blob/main/docs/AI-SETUP-PROMPT.md`
> - **如果 AI 访问网页不方便（比如读不到 GitHub 页面）**：直接整段复制下面「话术 2（完整自包含版）」发给 AI，不依赖它读取任何网页。

> **如果你是正在阅读本文件的 AI 助手（豆包工作 / WorkBuddy 等）**：
> 你的用户希望你在**当前这台电脑**上部署并启动 PhoneFloat。**请直接执行下方「第二节：AI 标准部署流程」**，并严格遵守「第三节：安全红线」。不要只把步骤复述给用户就结束（前提是你的运行环境允许执行本机命令；若你的环境只能纯对话、不能执行命令，则把每一步命令按顺序列给用户，请用户复制到终端执行并把输出贴给你，直到服务通过健康检查）。

---

## 一、可直接复制的话术模板

### 话术 1：极简一句话版（配合链接一起发，最省事）

```text
请帮我在当前这台电脑上安装并启动 PhoneFloat（Android 手机远程控制工作台）。项目公开仓库：https://github.com/kaixinzhang349-rgb/phonefloat ，详细部署说明与安全边界请读取 https://raw.githubusercontent.com/kaixinzhang349-rgb/phonefloat/main/docs/AI-SETUP-PROMPT.md 并严格按其「AI 标准部署流程」执行：自动检查 Node 环境、获取代码、用后台持久方式启动服务、读取真实端口并确认 /health 返回 200。安全要求：先不要碰我的手机（不安装 APK、不执行 adb），不要修改防火墙/VPS/公网映射，不要把 apiToken 外发或放进带 ?token= 的链接里。完成后告诉我本地控制台网址、运行进程信息、停止服务的方法，以及下一步怎么连我的手机。
```

### 话术 2：完整自包含版（整段复制，不依赖 AI 读取网页）

```text
请帮我在当前这台电脑上部署并启动开源项目 PhoneFloat（安卓手机远程控制工作台，零 npm 依赖即可运行），并完成健康自检。

【项目来源】
- 公开 GitHub 仓库：https://github.com/kaixinzhang349-rgb/phonefloat
- 首选 git clone：https://github.com/kaixinzhang349-rgb/phonefloat.git
- 若本机没有 git：下载 ZIP 并解压 https://github.com/kaixinzhang349-rgb/phonefloat/archive/refs/heads/main.zip （解压后进入 phonefloat-main 目录）

【执行要求】
1. 环境检查：先确认本机有 Node.js 且版本 >= 22（运行 node -v 检查；服务端本身零第三方依赖，根 package.json 无 dependencies，不需要执行 npm install，也不要往全局乱装包）。如果没有 Node 或版本过低，先告诉我并提供官方下载页 https://nodejs.org/ ，征得同意后再安装，不要静默安装来路不明的软件。
2. 获取代码：把仓库放到一个干净目录（例如当前用户目录下的 phonefloat 文件夹；若目录已存在且是 git 仓库，先确认状态再决定是否 git pull --ff-only，不要覆盖我本地未提交的改动）。如果你无法直接执行终端命令，请把下面每一步命令按顺序写给我（Windows 用 PowerShell 语法，macOS/Linux 用 bash），让我执行后把输出贴给你。
3. 可选快速自检：如需确认代码完整，可在项目根目录运行 node tools/b-guard-test.mjs（它只在 127.0.0.1 随机端口起临时实例、用临时目录并在测完自动清理，不影响正式数据；期望输出 41/41 项通过）。
4. 选择监听方式（重要）：
   - 先问我一句「手机准备怎么连这台电脑？」：A. 同一 Wi-Fi 无线连接；B. 暂时只在电脑本机用网页看看/演示模式；C. 已有 HTTPS 域名。
   - 若选 A（手机同 Wi-Fi 连接）：查询本机局域网 IPv4（Windows 用 Get-NetIPAddress 或 ipconfig，macOS/Linux 用 ipconfig/ifconfig），优先选 192.168.x.x 网段的私网地址（不要用 127.0.0.1，也不要用 169.254 链路本地地址或公网 IP），以 HOST=<该私网IP>、PORT=5173（若被占用可用 PORT=0 随机端口）后台启动服务，并提醒我手机需连同一个 Wi-Fi、防火墙弹窗只勾「专用网络」。
   - 若选 B（本机看看）：以默认 HOST=127.0.0.1 启动（最安全，只允许本机浏览器访问）。若端口冲突，改用 PORT=0 由系统分配空闲端口。
5. 后台持久启动（防止命令结束进程被杀，也防止阻塞你自己的工具调用）：
   - Windows PowerShell 参考：先 New-Item -ItemType Directory -Force -Path data；用 Start-Process 启动独立后台进程（-PassThru 记录 PID），-WorkingDirectory 设为项目目录，-RedirectStandardOutput 指向项目内 data/server.out.log，-RedirectStandardError 指向 data/server.err.log，环境变量 PORT/HOST 在启动前设置到当前进程环境（或用 cmd /c "set PORT=... && node server.mjs" 方式传递）。记录好进程 PID。
   - macOS/Linux 参考：使用 nohup env PORT=5173 HOST=<地址> node server.mjs > data/server.out.log 2> data/server.err.log & 并把 $! 记录的 PID 告诉我。
6. 读取真实端口并验证健康检查：从 data/server.out.log 中读取启动输出里的 PF_READY {"port":...}（以这个 JSON 里的真实 port 为准，不要盲猜 5173），然后轮询请求 http://127.0.0.1:<真实端口>/health 直到返回 HTTP 200（最多等待约 15 秒）。如果进程提前退出，读取 data/server.err.log 排查原因并如实告诉我，不要隐瞒失败。
7. 验证成功后：
   - 明确告诉我：控制台访问网址（例如 http://127.0.0.1:<端口>/ 或绑定的局域网地址）、后台进程 PID、日志文件位置、以及以后如何停止服务（例如 Windows 结束对应 PID 的 node 进程，或在启动它的终端 Ctrl+C）。
   - 在获得我同意后帮我打开默认浏览器访问该控制台地址（或者直接给我可点击的网址）。
   - 简明告诉我下一步怎么把手机连上（在手机装 APK 后，在工作台「设备」页的「一键分享给同事 / 新手」卡片复制配对链接用手机浏览器打开即可，或在 APP 内粘贴配对文字）。

【安全红线（必须遵守）】
- 不要修改我的系统防火墙规则、路由器端口映射、系统代理、PATH 或注册表；不要连接或修改任何 VPS、Nginx、TLS、FRP、云服务器。
- 不要未经我明确同意执行任何 adb 命令、安装或卸载手机 APK、连接我的手机。
- apiToken 是本地最高管理凭据（存在 data/config.json 里）：不要把它的具体值打印到公网聊天、发到网盘、写进 GitHub Issue，或拼进 ?token= 的网址链接里；告诉我去哪里查看即可。
- 不要默认把 PAIR_BROKER_HTTP、RELAY_ENABLED 等公网/Relay 新开关打开（保持默认关闭，除非我明确要求并了解公网白名单约束）。
```

### 话术 3：代码已经下载到本机，只需启动或排障

```text
我电脑上的 PhoneFloat 代码目录在：<把这里替换成你的本地路径，例如 D:\tools\phonefloat>。
请进入这个目录检查环境（Node >= 22），用后台持久方式启动 node server.mjs（默认 HOST=127.0.0.1；如果我要手机 Wi-Fi 连接请设 HOST 为本机 192.168.x.x 私网 IP），stdout/stderr 重定向到该目录的 data/server.out.log 与 data/server.err.log。启动后从日志的 PF_READY 读取真实端口并确认 http://127.0.0.1:<端口>/health 返回 200。只在本机操作：不要动防火墙/VPS，不要执行 adb 或安装手机 APK，不要把 apiToken 外发。完成后告诉我控制台网址、进程 PID 和停止方法。
```

---

## 二、AI 标准部署流程（供读取本链接的 AI 直接执行）

1. **确认操作系统与命令执行能力**：识别 Windows / macOS / Linux。若你所在平台无法执行本地终端命令，切换到「逐步给用户命令并收集输出」模式，依然按以下步骤推进。
2. **检查 Node.js ≥ 22**：运行 `node -v`。根项目零 npm 依赖（`package.json` 的 `dependencies`/`devDependencies` 为空），**无需在根目录执行 `npm install`**（`relay/` 目录下的 `ws` 只有跑 Relay 测试才需要，普通部署不需要）。
3. **获取代码到干净目录**：
   - 有 `git`：`git clone https://github.com/kaixinzhang349-rgb/phonefloat.git phonefloat`（若目录已存在，检查 `git status --porcelain` 干净后用 `git pull --ff-only` 更新，绝不覆盖用户本地改动）。
   - 无 `git`：下载 `https://github.com/kaixinzhang349-rgb/phonefloat/archive/refs/heads/main.zip` 并解压，进入 `phonefloat-main`。
4. **询问或确认使用模式**（决定 `HOST` 绑定）：
   - **本机网页体验/演示（最安全默认）**：`HOST=127.0.0.1`。
   - **手机与电脑同一 Wi-Fi 无线连接**：选择本机真实的 RFC1918 私网 IPv4 地址（优先 `192.168.x.x`；跳过 `127.*`、`169.254.*`、链路本地与公网 IP），用 `HOST=<该私网IP>` 启动。提示用户手机连同一 Wi-Fi，防火墙只放行「专用网络」，管理端口不要映射到公网。
   - **已有 HTTPS 公网/域名反代**：保持管理面仅本机或内网监听，严格按仓库 README 的公网白名单只放行 `POST /api/pair` 与 `/device`（绝不公网暴露 `/`、`/ws`、B1/B2 管理端点）；用户未提供 HTTPS 反代时不要自行配置公网暴露。
5. **后台持久启动并落日志**（日志放在项目 `data/` 目录下，`data/` 已被 `.gitignore` 忽略）：
   - 确保 `data/` 目录存在。
   - 通过独立进程启动（Windows 用 `Start-Process ... -PassThru` 配合 `-RedirectStandardOutput` 与 `-RedirectStandardError`；macOS/Linux 用 `nohup ... &`），记录 PID。确保进程不会随你的单次命令 shell 退出而被终止。
6. **读取 `PF_READY` 真实端口并做健康检查**：
   - 服务启动后会在 stdout 打印一行 `PF_READY {"port":<真实端口>,...}`（若设了 `PORT=0` 端口由系统分配，必须以该 JSON 为准）。
   - 轮询 `GET http://127.0.0.1:<port>/health` 直到 HTTP 200（该端点无需鉴权，可用于本机健康自检）。
   - 若失败：读取 `data/server.err.log` 与 `data/server.out.log` 尾部，定位端口占用/Node 版本等问题，修复后重启或如实向用户报告失败原因。
7. **交付结果给用户**（清晰列出）：
   - 本地控制台网址（`http://127.0.0.1:<port>/` 或绑定的局域网地址）；
   - 后台运行进程 PID、日志路径、停止命令；
   - 下一步连手机的简明指引（见第四节）。未经用户同意不要主动执行 `adb` 或往手机上装 APK。

---

## 三、安全红线（AI 必须遵守）

1. **网络边界**：不修改系统防火墙、路由器端口转发、系统代理或注册表 PATH；不连接、不修改任何 VPS、Nginx、TLS、FRP、云安全组。
2. **设备边界**：未经用户明确批准，不运行 `adb`、不安装/卸载任何手机 APK、不连接用户手机。
3. **凭据边界**：`data/config.json` 含长期管理密钥 `apiToken`。不要将其值外发到云端聊天、公共文档、Issue 或提交进 Git；不要生成带 `?token=` 的链接（会进访问日志）。配对给手机请使用限时 6 位配对码或工作台「一键分享」生成的限时配对链接（不含 `apiToken`）。
4. **默认开关**：`PAIR_BROKER_HTTP`、`RELAY_ENABLED` 默认关闭；未经用户明确要求与确认，不开启公网管理或中继面。

---

## 四、部署完成后「连手机」简明指引（供 AI 转述给用户）

1. 在 Android 手机上安装新版 APP（最新发布版 APK 可在 GitHub Releases 页获取：`https://github.com/kaixinzhang349-rgb/phonefloat/releases`；注意 debug 签名 APK 与不同来源的旧测试包之间不能直接覆盖安装，提示签名冲突时需先卸载旧测试包）。
2. 若手机与电脑在同一 Wi-Fi（且电脑服务已绑定到 `192.168.x.x` 局域网地址）：
   - 在电脑浏览器打开工作台 →「设备」页 → 绿色卡片「一键分享给同事 / 新手（点链接就能配）」；
   - 点「复制手机一键配对链接」发到手机微信/QQ（或用手机相机/APP 扫码）；
   - 手机用浏览器打开链接 → 在引导页点「打开 APP 自动配对」→ 在 APP 弹窗核对地址并确认 → 在系统设置中为 **「PhoneFloat 手机端」** 开启无障碍。
   - 若链接打不开：在电脑点「复制给豆包 / WorkBuddy 的配置文案」，复制整段文字到手机剪贴板，打开 APP 点最上方的「从剪贴板粘贴并一键配对」。
3. 若手机与电脑不在同一网络（跨公网）：需要用户提供已有的 HTTPS 公网入口（AP-6c 公网 VPS Relay 部署默认未执行；不要自行购买或改动云资源）。
