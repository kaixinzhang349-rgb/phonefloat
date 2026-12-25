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
请帮我在当前这台电脑上安装并启动 PhoneFloat（Android 手机远程控制工作台）。项目公开仓库：https://github.com/kaixinzhang349-rgb/phonefloat ，详细部署说明与安全边界请读取 https://raw.githubusercontent.com/kaixinzhang349-rgb/phonefloat/main/docs/AI-SETUP-PROMPT.md 并严格按其「AI 标准部署流程」执行：自动检查 Node 环境、获取代码、询问我手机连接方式后用后台持久方式启动服务、从启动日志的 PF_READY 行读取真实端口，并用与绑定地址匹配的健康检查 URL 确认 /health 返回 200（若 HOST 绑的是局域网单 IP，不要请求 127.0.0.1）。安全要求：先不要碰我的手机（不安装 APK、不执行 adb），不要修改防火墙/VPS/公网映射，不要把 apiToken 外发或放进带 ?token= 的链接里。完成后告诉我控制台网址、手机配对地址、运行进程 PID 与停止服务的方法，以及下一步怎么连我的手机。
```

### 话术 2：完整自包含版（整段复制，不依赖 AI 读取网页）

```text
请帮我在当前这台电脑上部署并启动开源项目 PhoneFloat（安卓手机远程控制工作台，服务端零 npm 依赖即可运行），并完成健康自检。

【项目来源】
- 公开 GitHub 仓库：https://github.com/kaixinzhang349-rgb/phonefloat
- 首选 git clone：https://github.com/kaixinzhang349-rgb/phonefloat.git
- 若本机没有 git：下载 ZIP 并解压 https://github.com/kaixinzhang349-rgb/phonefloat/archive/refs/heads/main.zip （解压后进入 phonefloat-main 目录）

【执行要求】
1. 环境检查：确认本机有 Node.js 且版本 >= 22（运行 node -v 检查；服务端本身零第三方依赖，根 package.json 无 dependencies/devDependencies，不需要执行 npm install，也不要往全局乱装包）。如果没有 Node 或版本过低，先告诉我并提供官方下载页 https://nodejs.org/ ，征得同意后再安装。
2. 获取代码：把仓库放到一个干净目录（例如当前用户目录下的 phonefloat 文件夹；若目录已存在且是 git 仓库，先运行 git status --porcelain 确认工作区干净后再 git pull --ff-only，绝不覆盖我本地未提交的改动）。如果你无法直接执行终端命令，请把每一步命令按顺序写给我（Windows 用 PowerShell 语法，macOS/Linux 用 bash），让我执行后把输出贴给你。
3. 可选快速自检：如需确认代码完整，可在项目根目录运行 node tools/b-guard-test.mjs（它只在 127.0.0.1 随机端口起临时实例、用临时目录并在测完自动清理，不影响正式数据；判定标准是「所有检查项 PASS、无 FAIL 且进程退出码为 0」，Windows PowerShell 可紧接着检查 $LASTEXITCODE，bash 检查 $?）。
4. 选择监听方式（重要，先问我一句「手机准备怎么连这台电脑？」）：
   - A. 手机与电脑同一 Wi-Fi 无线连接，且管理页尽量不对局域网暴露（推荐）：
     保持 HOST=127.0.0.1 不变，另设 DEVICE_HOST=<本机真实 RFC1918 私网 IPv4>（优先 192.168.x.x，不要用 127.0.0.1、169.254 链路本地或公网 IP；查询用 Windows Get-NetIPAddress / ipconfig，macOS/Linux ipconfig/ifconfig）。可同时设固定 DEVICE_PORT（如 5180，避免每次重启随机变端口；不设则由系统随机分配）。提醒用户手机连同一个 Wi-Fi，Windows 防火墙首次弹窗只勾「专用网络」。
     这种模式下：管理网页只在本机 http://127.0.0.1:<管理端口>/ 免登录打开；独立设备面端口按 D-07 白名单只开放 /health、POST /api/pair、/device（以及开 PAIR_BROKER_HTTP=1 后的 P1/P2/R1），不开放 / 或 /connect.html 网页，这是正常安全设计，不是故障！
   - B. 希望手机浏览器直接点开「http://电脑IP:端口/connect.html#...」大字引导页链接：
     以 HOST=<本机 192.168.x.x 私网 IP>、PORT=5173（端口冲突时改空闲端口或 PORT=0）后台启动（不推荐为省事绑 0.0.0.0 暴露全部网卡）。
     注意：管理面绑到单个局域网 IP 时服务不监听 127.0.0.1；管理员在本机浏览器打开 http://<该私网IP>:<端口>/ 时，服务端 D-03 安全规则仍拒绝免 token 签发票据（防同 Wi-Fi 陌生人白拿控制台权限），网页会弹出「需要管理令牌（apiToken）连接工作台」卡片——请提示我从本机项目目录 data/config.json 复制 apiToken（pf_ 开头）粘贴进去即可（该值只存当前浏览器标签页的 sessionStorage，标签页关闭即清除）。
   - C. 暂时只在电脑本机用网页看看 / 演示模式（最安全默认）：以默认 HOST=127.0.0.1 启动。端口冲突改 PORT=0。
   - D. 手机不在同一 Wi-Fi（跨公网）：需要用户自备已有 HTTPS 域名反代/隧道；不要自行配置公网暴露，不要放行 /、/ws、B1/B2。
5. 后台持久启动（防止命令结束进程被杀，也防止阻塞你自己的工具调用，并把 PID 落文件方便停止）：
   - 先确保项目下 data 目录存在。
   - Windows PowerShell 正确写法（关键：直接在当前 PowerShell 设置 $env: 变量后调用 Start-Process，子进程会自动继承环境变量；不要写 cmd /c "set PORT=5173 && ..." 这种中间带空格的写法——cmd 的 set VAR=值 会把 && 前的空格也算进变量值，导致 HOST="192.168.x.x " 尾部带空格而监听失败！若必须用 cmd，必须写成 set "HOST=192.168.10.6" 带双引号形式）：
     $env:PORT='5173'  # 按所选模式设置，随机端口测试才用 0
     $env:HOST='127.0.0.1'  # 模式 A/C 保持 127.0.0.1；模式 B 设为电脑私网 IP
     $env:DEVICE_HOST='192.168.10.6'  # 仅模式 A 设置（换成真实私网 IP）；其它模式请移除该行（或设为空）
     $env:DEVICE_PORT='5180'  # 仅模式 A 可选固定设备端口（不固定则删掉该行，端口由系统自动分配）
     $p = Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -RedirectStandardOutput (Join-Path (Get-Location).Path 'data/server.out.log') -RedirectStandardError (Join-Path (Get-Location).Path 'data/server.err.log') -PassThru
     $p.Id | Out-File -Encoding ascii (Join-Path (Get-Location).Path 'data/server.pid')
   - macOS/Linux 参考：nohup env PORT=5173 HOST=<绑定地址> DEVICE_HOST=<仅模式A的私网IP> node server.mjs > data/server.out.log 2> data/server.err.log & 并把 $! 写入 data/server.pid。
6. 读取 PF_READY 真实端口并做匹配的健康检查（最容易出错的一步，务必核对）：
   - 服务启动后会在 stdout（即 data/server.out.log）打印一行：PF_READY {"port":<管理端口>,"devicePort":<设备面端口或null>}。必须以该 JSON 里的真实 port（以及 devicePort）为准，绝不盲猜 5173。
   - 健康检查 URL 必须与 HOST 匹配（server.listen(port, host) 是精确绑定指定地址）：
     * HOST=127.0.0.1 / localhost，或 HOST=0.0.0.0：本机请求 http://127.0.0.1:<port>/health。
     * HOST=<具体局域网单 IP，例如 192.168.10.6>：此时服务只监听这个 IP、不监听 127.0.0.1，必须请求 http://<该HOST>:<port>/health（请求 127.0.0.1 会 ECONNREFUSED，不是服务没起来！）。
   - 轮询该 /health 直到返回 HTTP 200（最多约 15 秒）。若进程提前退出，读取 data/server.err.log 排查并如实告诉我，不要隐瞒失败。
7. 验证成功后交付给我：
   - 明确告诉我：本机管理控制台访问网址（HOST 为回环或 0.0.0.0 时是 http://127.0.0.1:<port>/；HOST 为单私网 IP 时是 http://<HOST>:<port>/）、进程 PID（及 data/server.pid 路径）、日志路径、停止方法（Windows 用 Stop-Process -Id (Get-Content data/server.pid)，或结束对应 PID 的 node 进程；macOS/Linux 用 kill $(cat data/server.pid)）。
   - 在获得我同意后帮我打开默认浏览器访问控制台地址（或直接给可点击网址）。
   - 简明告诉我下一步怎么连手机（见下方【连手机简明说明】）。

【连手机简明说明（供 AI 转述给用户）】
- 若手机还没装 APP：到 https://github.com/kaixinzhang349-rgb/phonefloat/releases 下载最新版 APK 安装（侧载需允许「安装未知来源应用」；Android 13+ 开启无障碍若开关灰色，需先在应用信息右上角菜单「允许受限设置」）。注意：v0.2.3、v0.2.4、v0.2.5 三个历史 CI 包签名证书彼此不同，升级到 v0.2.6 或更新版本时需一次性卸载旧版再装（会清掉旧配对）；自 v0.2.6 起的 CI 版本之间证书固定（44f93481…），可直接覆盖升级。
- 同一 Wi-Fi 默认用 V1 限时 6 位配对码即可（无需开任何新开关）。想用手机免手输的 V2 一次性加密配对时，需启动时设 PAIR_BROKER_HTTP=1 并在工作台「设备」页把「二维码模式」切到「V2 安全配对」。
- 若采用模式 A（HOST=127.0.0.1 + DEVICE_HOST=局域网IP）：在本机浏览器打开管理页 →「设备」页 → 绿色卡片「一键分享给同事 / 新手」：下拉框会自动选中「设备面直连端口（http://局域网IP:设备端口）」，点「复制给豆包 / WorkBuddy 的配置文案」（或直接点「复制手机一键配对链接」，此时会自动复制配对文字），把文字发到手机复制全文，在手机 APP 点最上方「从剪贴板粘贴并一键配对」→ 核对弹窗确认 → 开启「PhoneFloat 手机端」无障碍。
- 若采用模式 B（HOST=局域网IP）且本机浏览器已通过 apiToken 登录连上 WS：下拉框选中 http://<局域网IP>:<端口> 后点「复制手机一键配对链接」，发给手机用浏览器打开即进入 connect.html 大字三步引导页 → 点「打开 APP 自动填入并确认配对」→ APP 内确认 → 开无障碍。若链接点不开，同样可复制配置文案进 APP 粘贴。

【安全红线（必须遵守）】
- 不要修改我的系统防火墙规则、路由器端口映射、系统代理、PATH 或注册表；不要连接或修改任何 VPS、Nginx、TLS、FRP、云服务器。
- 不要未经我明确同意执行任何 adb 命令、安装或卸载手机 APK、连接我的手机。
- apiToken 是本地最高管理凭据（存在 data/config.json 里）：不要把它的具体值打印到公网聊天、发到网盘、写进 GitHub Issue，或拼进 ?token= 的网址链接里；告诉我去 data/config.json 查看即可。
- 不要默认打开 RELAY_ENABLED 等 Relay/公网开关（保持默认关闭，除非我明确要求并了解公网白名单约束）；PAIR_BROKER_HTTP 仅在用户明确要 V2 配对时开启。
```

### 话术 3：代码已经下载到本机，只需启动或排障

```text
我电脑上的 PhoneFloat 代码目录在：<把这里替换成你的本地路径，例如 D:\tools\phonefloat>。
请进入这个目录检查环境（Node >= 22），用后台持久方式启动 node server.mjs（默认 HOST=127.0.0.1；如果我要手机同 Wi-Fi 连接，优先建议设 DEVICE_HOST 为本机 192.168.x.x 私网 IP 并可选固定 DEVICE_PORT，若我要手机直接打开网页引导链接则设 HOST 为本机 192.168.x.x 私网 IP），在启动前用当前 shell 环境变量传值（Windows PowerShell 用 $env:PORT / $env:HOST / $env:DEVICE_HOST 后 Start-Process -PassThru 并记录 PID 到 data/server.pid；不要用未加引号的 cmd set VAR=值 && 写法以免尾部空格混入 HOST），stdout/stderr 重定向到该目录的 data/server.out.log 与 data/server.err.log。
启动后从日志的 PF_READY {"port":...,"devicePort":...} 读取真实端口，并按实际绑定的 HOST 选择健康检查地址（HOST 为回环或 0.0.0.0 时查 http://127.0.0.1:<port>/health；HOST 为单个局域网 IP 时该服务不监听 127.0.0.1，必须查 http://<该HOST>:<port>/health），确认返回 HTTP 200。只在本机操作：不要动防火墙/VPS，不要执行 adb 或安装手机 APK，不要把 apiToken 外发。完成后告诉我控制台网址、进程 PID 和停止方法。
```

---

## 二、AI 标准部署流程（供读取本链接的 AI 直接执行）

1. **确认操作系统与命令执行能力**：识别 Windows / macOS / Linux。若你所在平台无法执行本地终端命令，切换到「逐步给用户命令并收集输出」模式，依然按以下步骤推进。
2. **检查 Node.js ≥ 22**：运行 `node -v`。根项目零 npm 依赖（`package.json` 的 `dependencies`/`devDependencies` 为空），**无需在根目录执行 `npm install`**（`relay/` 目录下的 `ws` 只有跑 Relay 测试才需要，普通部署不需要）。
3. **获取代码到干净目录**：
   - 有 `git`：`git clone https://github.com/kaixinzhang349-rgb/phonefloat.git phonefloat`（若目录已存在，检查 `git status --porcelain` 干净后用 `git pull --ff-only` 更新，绝不覆盖用户本地改动）。
   - 无 `git`：下载 `https://github.com/kaixinzhang349-rgb/phonefloat/archive/refs/heads/main.zip` 并解压，进入 `phonefloat-main`。
4. **询问用户手机连接方式，决定绑定地址与拓扑**：
   - **本机网页体验/演示（最安全默认）**：`HOST=127.0.0.1`（或端口冲突时 `PORT=0`）。手机不参与连接。
   - **手机与电脑同一 Wi-Fi 无线连接**：先查询本机真实 RFC1918 私网 IPv4（优先 `192.168.x.x`；跳过 `127.*`、`169.254.*`、公网 IP，避开 Hyper-V/Docker 虚拟网卡 `172.x` 若存在真实无线 `192.168` 地址），给用户两种模式选：
     - **模式 A（推荐，管理页不暴露给局域网）**：保持 `HOST=127.0.0.1` 不变，额外设 `DEVICE_HOST=<电脑私网IP>`（可选 `DEVICE_PORT=<固定端口，如 5180>`，不填则设备端口随机分配并在 `PF_READY.devicePort` 中给出）。
       - 管理控制台仍通过 `http://127.0.0.1:<port>/` 在本机浏览器使用（回环自动签 ticket，无需手输 token）。
       - 独立设备面端口只服务 `/health`、`POST /api/pair`、`/device`（以及开 `PAIR_BROKER_HTTP=1` 后的 P1/P2/R1）；**设备面返回 403 拒绝 `/`、`/connect.html` 与 `/ws` 是 D-07 正常安全策略**。
       - 分享给手机时使用工作台分享卡片在选中「设备面直连端口」候选时生成的**配对文字**（复制给 AI/同事的配置文案，或直接点「复制手机一键配对链接」按钮——设备面候选下该按钮自动复制配对文字），发到手机后用手机 APP 的「从剪贴板粘贴并一键配对」识别并弹窗确认；不要用 `http://<设备面端口>/connect.html` 当手机浏览器链接（会 403）。
     - **模式 B（手机可直接点链接打开 connect.html 引导页）**：设 `HOST=<电脑私网IP>` 启动管理面（`PORT` 默认 5173，冲突改空闲端口）。
       - 此时服务只监听该私网 IP，**不监听 127.0.0.1**。管理员在电脑浏览器访问 `http://<电脑私网IP>:<port>/` 会触发 D-03 保护（非回环来源免 token 换 `/api/ws-ticket` 返回 403）并看到网页内的「需要管理令牌（apiToken）连接工作台」卡片：引导用户从本机 `data/config.json` 复制 `apiToken` 粘贴验证即可连接（`sessionStorage` 仅当前标签页保留）。
       - 连接成功后，分享卡片默认选中该 `http://<电脑私网IP>:<port>` 管理地址（不会伪造其它未绑定网卡 IP 的同端口地址），点「复制手机一键配对链接」得到 `http://<电脑私网IP>:<port>/connect.html#v=1&server=...&code=...`（V2 模式下为 `#v=2&...`，参数在 `#` hash 中，不作为 HTTP 请求发给服务器），手机浏览器打开即可点大按钮唤起 APP。
   - **跨公网（手机不在同一 Wi-Fi）**：需要用户提供已有的 HTTPS 公网入口（AP-6c 公网 VPS 部署默认未执行；不要自行购买或改动云资源）。公网 Nginx/反代只放行 `POST /api/pair` 与 `/device`（启用 V2 时按需加 `/api/pair/broker/begin`、`/api/pair/broker/confirm`、`/api/relay-ticket`），**严禁放行 `/`、`/ws`、B1/B2 管理端点**。
5. **配对模式与开关说明（避免混淆）**：
   - **V1 传统 6 位码（默认，开箱即用）**：无需 `PAIR_BROKER_HTTP`，6 位码 10 分钟有效、用后轮换、单 IP 失败限速。局域网 `http://<RFC1918 私网IP>` 直连可用（APP 弹窗明示明文风险，由用户本人确认）。
   - **V2 一次性加密配对（ECDH 信封下发 token）**：需启动时显式设 `PAIR_BROKER_HTTP=1`（默认 `false`），并在网页「设备」页把「二维码模式」切到「V2 安全配对」。未开 `PAIR_BROKER_HTTP` 时 V2 B1 接口不会挂载（返回 401/404），页面会提示开启。
   - **服务端传输门禁现状**：`isTransportSecureForBroker` 原严格语义不变；B1/P1/P2/R1 额外允许**受信 RFC1918 私网直连明文**（必须 TCP 对端 `remoteAddress` 与本机接收地址 `localAddress` 均为 `10/8`、`172.16–31`、`192.168` 私网 IPv4，且请求**不含任何** `X-Forwarded-Proto`、`X-Forwarded-For`、`X-Real-IP`、`Forwarded` 转发头）。公网 IP、域名 HTTP、CGNAT、169.254 或经反代转发的非 HTTPS 请求仍返回 `403 HTTPS_REQUIRED`。
6. **后台持久启动并落日志（PID 写 `data/server.pid`，`data/` 已被 `.gitignore` 忽略）**：
   - 先创建 `data/` 目录。
   - **Windows PowerShell**：在当前会话设置 `$env:PORT`、`$env:HOST`、（模式 A 再设 `$env:DEVICE_HOST` 与可选 `$env:DEVICE_PORT`）后直接调用 `Start-Process -FilePath 'node' -ArgumentList 'server.mjs' -WorkingDirectory <项目目录> -WindowStyle Hidden -RedirectStandardOutput <项目目录>\data\server.out.log -RedirectStandardError <项目目录>\data\server.err.log -PassThru`，把返回的 `.Id` 写入 `data/server.pid`（子进程自动继承当前 PowerShell 环境变量）。**切勿使用未加引号的 `cmd /c "set HOST=... && node server.mjs"`**（`set` 会把 `&&` 前的空格写进 `HOST` 尾部导致绑定失败）；如用 `cmd` 必须写 `set "HOST=..."` 带引号形式。
   - **macOS/Linux**：`nohup env PORT=<端口> HOST=<地址> [DEVICE_HOST=<私网IP>] [DEVICE_PORT=<设备端口>] node server.mjs > data/server.out.log 2> data/server.err.log & echo $! > data/server.pid`。确保进程不会随单次工具调用 shell 退出而被终止（若平台有进程回收机制，按其规范脱离会话）。
7. **读取 `PF_READY` 真实端口并做健康检查**：
   - 服务启动后 stdout 打印 `PF_READY {"port":<管理端口>,"devicePort":<设备端口或null>}`（在 `data/server.out.log` 中）。若设了 `PORT=0` 或 `DEVICE_PORT=0`/未设，端口由系统随机分配，**必须读该 JSON 字段**，不要猜 5173。
   - **健康检查地址必须与绑定 `HOST` 匹配**（`server.listen(port, host)` 精确绑定指定网卡地址）：
     - `HOST=127.0.0.1` / `localhost`，或 `HOST=0.0.0.0`：轮询 `GET http://127.0.0.1:<port>/health`；
     - `HOST=<单个局域网私网 IP>`：轮询 `GET http://<该HOST>:<port>/health`（**不要**请求 `127.0.0.1`，那种绑定下 `127.0.0.1` 会 `ECONNREFUSED`）。
   - 健康检查 `/health` 无需鉴权、不要附带任何 token。若最多 15 秒内未返回 HTTP 200：读取 `data/server.err.log` 与 `data/server.out.log` 尾部定位原因，如实向用户报告，不要伪造成功。
8. **交付结果给用户**（清晰列出）：
   - 管理控制台访问网址（回环/`0.0.0.0` 绑定时 `http://127.0.0.1:<port>/`，单私网 IP 绑定时 `http://<HOST>:<port>/`）；若 `HOST=0.0.0.0` 本机用 `127.0.0.1` 访问管理页可免输 token 自动连上；
   - 后台进程 PID（与 `data/server.pid` 一致）、日志路径、停止命令（Windows `Stop-Process -Id (Get-Content data/server.pid)`；macOS/Linux `kill $(cat data/server.pid)`）；
   - 下一步连手机指引（见第四节）。未经用户同意不要主动执行 `adb` 或往手机上装 APK。

---

## 三、安全红线（AI 必须遵守）

1. **网络边界**：不修改系统防火墙、路由器端口转发、系统代理或注册表 PATH；不连接、不修改任何 VPS、Nginx、TLS、FRP、云安全组。若用户提到「防火墙弹窗」，只提醒用户在 Windows 弹窗里手动勾选「专用网络」，不要代跑改防火墙策略的命令。
2. **设备边界**：未经用户明确批准，不运行 `adb`、不安装/卸载任何手机 APK、不连接用户手机。
3. **凭据边界**：`data/config.json` 含长期管理密钥 `apiToken`。不要将其值外发到云端聊天、公共文档、Issue 或提交进 Git；不要生成带 `?token=` 的链接（会进访问日志）。配对给手机请使用限时 6 位配对码或工作台「一键分享」生成的限时配对链接/文字（不含 `apiToken` 和长期 `pfd_` token）。
4. **开关与公网边界**：`RELAY_ENABLED` 默认关闭；未经用户明确要求与确认，不开启公网中继面。`PAIR_BROKER_HTTP` 默认 `false`（V1 不需要它；用户明确要 V2 时才开启）。公网入口只放设备必需白名单路径，绝不暴露 `/`、`/ws` 或 `x-api-token`。

---

## 四、部署完成后「连手机」简明指引（供 AI 转述给用户）

1. **安装 APP**：在 Android 手机上安装新版 APP（最新发布版 APK：`https://github.com/kaixinzhang349-rgb/phonefloat/releases`）。注意签名与覆盖安装：
   - 自 `v0.2.6` 起，GitHub Actions 自动发版统一使用仓库公开的固定测试签名（`android/ci/debug.keystore`，已在真实 CI 构建产物实测证书 SHA-256 为 `44f9348125495f684e0ce2c6ca20dea96e9eb55a118f271aab67e6681744178c`），**`v0.2.6` 及以后的 CI 版本之间可以直接覆盖升级**（APP 内「检查更新」下载后按系统提示确认安装即可）。
   - `v0.2.3`、`v0.2.4`、`v0.2.5` 三个历史版本使用了各 runner 临时随机 debug 密钥签名，三版证书互不相同、也无法与 `v0.2.6+` 覆盖兼容：从这三个旧版中任意一个升到新版需**一次性卸载旧 APP 再安装新包**（卸载会清除本机配对，安装后需重新配对并开启无障碍）。不同来源的自编译 debug 包若签名不同同理。
   - 侧载后若 Android 13+ 无障碍开关灰色：系统设置 → 应用 → PhoneFloat 手机端 → 右上角菜单「允许受限设置」，然后再开无障碍。部分国产 ROM 还需开自启动与关闭电池优化保活。
2. **同一 Wi-Fi · 模式 A（推荐安全拓扑：`HOST=127.0.0.1` + `DEVICE_HOST=电脑私网IP`）**：
   - 在本机浏览器打开 `http://127.0.0.1:<管理端口>/`（免登录直接进入）→「设备」页 → 绿色卡片「一键分享给同事 / 新手」；
   - 确认「手机访问本服务的地址」下拉框选中的是 **设备面直连端口（`http://192.168.x.x:<设备端口>`）**（卡片默认会自动选它）；
   - 点「复制给豆包 / WorkBuddy 的配置文案」（或点「复制手机一键配对链接」，此时会自动复制配对文字），把整段文字发到手机微信/QQ/文件传输助手；
   - 在手机上复制整段文字 → 打开 PhoneFloat APP → 点最上方 **「从剪贴板粘贴并一键配对」** → 核对弹窗中的服务器地址与私网明文风险提醒 → 点确认配对；
   - 配对成功后到系统设置开启 **「PhoneFloat 手机端」** 无障碍。手机网页打不开 `http://...设备端口.../connect.html` 是正常的（设备面白名单故意不提供网页）。
3. **同一 Wi-Fi · 模式 B（`HOST=电脑私网IP` 单地址绑定管理面，可用网页引导链接）**：
   - 在电脑浏览器打开 `http://<电脑私网IP>:<端口>/`；首次若弹出「需要管理令牌（apiToken）连接工作台」卡片，从本机 `data/config.json` 复制 `apiToken` 填入点「验证并连接工作台」；
   - 进入「设备」页绿色分享卡片，下拉框选中 `http://<电脑私网IP>:<端口>` → 点「复制手机一键配对链接」发到手机；
   - 手机浏览器打开链接 → 大字引导页点「打开 APP 自动填入并确认配对」→ APP 弹窗核对地址（私网 HTTP 额外提示明文风险）并确认 → 开启「PhoneFloat 手机端」无障碍。
   - 若链接在聊天软件里点不开：改用「复制给豆包 / WorkBuddy 的配置文案」发到手机，复制进 APP 粘贴识别即可。
4. **跨公网（手机与电脑不在同一网络）**：需要用户提供已有的 HTTPS 公网入口（AP-6c 公网 VPS Relay 部署默认未执行；不要自行购买或改动云资源）。
