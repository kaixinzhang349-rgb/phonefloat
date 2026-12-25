# 架构决策记录：D-01 至 D-08 正式落地（ADR）

依据：《PhoneFloat V0.3.0—V0.4.0 全面审查与实施指令》第三节（用户已批准默认决策）与第十一节任务 B「D-01 至 D-08 决策落地」。
效力：本文件将 D-01–D-08 固化为代码、测试和文档必须遵守的约束；后续修改须先改 ADR 并获用户批准。

---

## D-01：设备权威归属（方案 A1）

**决策原文要点**：本地 Node `config.json` 是唯一设备权威库；VPS Relay 不建立第二套持久设备注册表；VPS 通过已认证的电脑控制器会话转发配对、认证和设备管理请求；电脑控制器离线时不提供独立的 VPS 配对管理能力。

**代码/架构落地约束**：
1. 本地 `src/device-registry.mjs` 直接读写本地 `config-store` 中的 `config.devices`（仅存 `sha256(token)`），是全系统唯一持久设备库；任何新端点（含未来 `/api/device/revoke` 等）都汇聚到它，不另建 `devices.json` 或 SQLite。
2. 未来 VPS Relay（U4b）无 `devices` 持久表：内存中只保存会话映射（`deviceId -> 当前 /device WS`）与待转发配对句柄（短时 TTL，纯内存）。
3. VPS 收到 `/device` 连接或配对申请时，必须经由当前已认证的电脑控制器 `/relay` 会话转发给本地 Node 裁决；**控制器离线时**：新配对请求直接失败返回「控制器离线」；新 `/device` 连接不予接入路由（关闭并提示稍后重试），绝不伪造在线状态。
4. 同一物理手机在 Local Direct 与 VPS Relay 间切换时复用同一个 `deviceId` 和同一个 `token`（不重新配对）。

**B 阶段本次落地范围**：本地 `device-registry.mjs` 与 `config-store.mjs` 已按唯一权威库结构实现；Relay 侧代码属于 U4b，本批不写。

---

## D-02：依赖策略（本地永久零依赖，Relay 单独评估）

**决策原文要点**：现有本地 Node 服务继续保持零第三方 npm 运行时依赖；新 VPS Relay 独立评估是否使用 `ws` 等成熟库；若引入必须仅限 Relay、锁定版本、更新 `package-lock`、更新许可证清单、补安全测试、不强迫本地服务引入；**先提交技术比较，再决定是否实施**。

**代码落地约束**：
- 本地仓库根 `package.json` **不新增任何 `dependencies` 或 `devDependencies`**（保持零 npm 依赖，仅用 `node:*` 内置模块）。本批 B 阶段严格遵守。
- 未来若建 VPS Relay，采用**独立子目录（如 `relay/`）独立 `package.json` 与 `package-lock.json`** 隔离依赖，绝不让本地安装 `ws`。
- 技术比较报告单独交付：`docs/decisions/D-02-WS-LIB-COMPARISON.md`（本批已提交，含明确建议与风险，等用户拍板后才进入 C/Relay 实施）。

---

## D-03：安全护栏前置到 B 阶段

**批准提前实现清单 → B 落地映射**：

> **2026-12-25 维护轮补充说明（不放宽 D-03 服务端判定）**：`canIssueWsTicket` 服务端规则保持原样（`x-api-token`/Bearer 头通过，或回环对端 + 非 cross-site + 同源 Origin/SFS 引导），跨站 403 与一次性 ticket 单次消费全部不变。原 `web/app.js` 在非回环管理绑定（如 `HOST=192.168.x.x`）下访问 `/api/ws-ticket` 得 403 后每 2.5s 无限重试导致管理页永远连不上 `/ws`；现已改为遇 401/403 停止空转并显示管理员登录卡片（提示从本机 `data/config.json` 读取 `apiToken` 粘贴验证），由 `app.js` 携带 `x-api-token` 头调原接口换一次性 ticket 后再连 `/ws?ticket=`（token 仅存当前标签页 `sessionStorage`/内存）。局域网无 token 访客仍 100% 被 403 拦截（`broker-qr-ui-test.mjs` SHARE-7a/7b 真实非回环无头 Chrome 验证）。

| 批准项 | B 阶段实现位置 | 验证测试 |
|---|---|---|
| `/ws` 认证 | 升级握手时校验凭据：`Authorization: Bearer <apiToken>`、`x-api-token` 头，或一次性短时 ticket（`POST /api/ws-ticket` 签发，30s TTL，单次消费后即作废）；无凭据返回 HTTP 401 拒绝升级 | `tools/b-guard-test.mjs`：无凭据 401、有效 ticket 连入、二次使用同一 ticket 被拒 |
| Origin 校验 | 浏览器类请求（带 `Origin` 头时）：`Origin` 的 host 必须与 `Host` 请求头严格一致（`http://127.0.0.1:<port>` / `http://localhost:<port>` 各自对应），不一致返回 403（即使带有效 ticket 也拒）；不带 `Origin` 的非浏览器客户端仍需过 `/ws` 凭据校验。`/api/ws-ticket` 拒绝 `Sec-Fetch-Site: cross-site`，同源浏览器请求须 loopback 对端 + Origin/Sec-Fetch-Site 同源 | raw socket 带 `Origin: https://evil.example` 测试 403；`Sec-Fetch-Site: cross-site` 测试 403；无头 Chrome 真实 `app.js` 测试通过 |
| WebSocket 帧大小限制 | `src/ws-codec.mjs`：默认单帧与重组消息上限 **64KB**（`WS_MAX_MESSAGE_BYTES` 可调）；解析 header 读出 payload 长度后立即检查上限，超限无需等数据发完，马上 close `1009` 并断开；同时检查发送方向（超大文本同样报错不发送）与慢消费者 `socket.writableLength > 1MB` 断开 | 声明 2MB 长度只发 header 的负例测试 → 立即收到关闭/断开且服务存活 |
| 分片和掩码校验 | `ws-codec.mjs`：强制 `RSV1/2/3 = 0`（未协商扩展）；客户端帧必须 `mask=1`（否则 close `1002`）；支持 `FIN=0` + continuation `0x0` 分片重组（跨分片允许控制帧插入，控制帧自身必须 `FIN=1` 且长度 ≤125）；opcode 仅允许 `0x0/0x1/0x8/0x9/0xa`（其它 close `1002`）；二进制业务帧 `0x2` 拒绝（close `1003`）；close 帧 payload 长度不能为 1（RFC6455）；用偏移游标消费缓冲区消除 O(n²) `concat`；任何合法帧（含 pong/ping）都刷新 `lastSeen` | 未掩码帧、RSV=1、控制帧 FIN=0、非法 opcode、连续非分片帧中插入新数据帧、合法分片夹 ping 各一组测试 |
| 畸形 URI 容错 | `server.mjs`/HTTP 网关对 `new URL` 与 `decodeURIComponent` 全部包 `try/catch`，失败返回 `400 Bad Request`；整个请求 handler 外层 `try/catch` 兜底 500 并审计，绝不产生 unhandled rejection 崩进程 | `GET /%`、`GET /%E0%A4%A`、畸形 query 编码实测返回 400 且随后 `/health` 200 |
| Android 配对确认 | `MainActivity.kt` `applyPairPayload`（扫码结果与 `phonefloat://` deep link 共用入口）改为填充输入框后弹 framework `android.app.AlertDialog`：显示服务器地址与设备名，若与已存 `serverUrl` 不同额外显示改绑警告；用户点确认才调 `startPair()`，取消则不连接并清空临时配对码。手动点击「配对并连接」按钮本身已是明确人工操作，保持直接执行 | **仅源码与 XML 静态校验**；APK 编译和真机弹窗实测因无 JDK/SDK 且禁止装 APK 标 **BLOCKED**（不谎报） |
| ACK 来源设备校验 | `src/command-manager.mjs`：`pending` 以 `commandId` 为主键并保留 `numericId` 索引；收到 `ack` 必须同时满足：`p.deviceId === client.deviceId`、`p.client === client`（该 deviceId 当前活跃 socket 对象引用一致）、若 V2 且带 `sessionId` 须等于 `p.sessionId`、若带 `commandId` 须等于 `p.commandId`；任一不符忽略并写审计 `ack.rejected_source`（不暴露敏感值） | A 手机指令被 B 手机抢回 ack 不生效测试；旧被顶号 socket 迟到 ack 不生效测试 |
| 设备面和管理面监听隔离 | 管理面监听器：`HOST` 默认 `127.0.0.1`（承载网页、认证后的 `/ws`、管理 `/api/*`、以及兼容旧 FRP 所需的 `/device` 与 `/api/pair`——因为 `deploy/frpc.toml:11-12` 把远端 7010 转到本机 `5173`，管理回环口必须保留 `/device` 否则旧 FRP 会断）。设备面监听器：仅当显式配置 `DEVICE_HOST` + `DEVICE_PORT` 才开启；只挂路由白名单：`POST /api/pair`、`/device`、`GET /health`（最小 `{ok:true}`），**其余一律 404/403（含 `/ws`、`/`、`/api/command` 等）** | 设备口管理路由全拒测试 + 设备口配对/连接正常测试 |

**F 阶段不因 B 已完成上述项而取消**：完整安全加固（S-05 TokenStore 加密落地、S-11 令牌桶限频、cleartext 策略与网络安全配置、Nginx access_log 脱敏/关闭、旧 token 日志泄露评估轮换等）仍在 F（U4b/U6 安全收尾）执行。

---

## D-04：设备会话与测试

**批准项 → 落地规则**：

1. **测试辅助函数注入测试专用认证凭据**：
   - `tools/test-helpers.mjs` 的 `connectBrowserWs` 读取**本测试自己创建的临时 `DATA_DIR/config.json`** 中的 `apiToken`，用 HTTP `POST /api/ws-ticket`（带 `x-api-token` 头）换取一次性 ticket 建立 `/ws` 连接。
   - 被测 `server.mjs` 不区分 `NODE_ENV=test` 开后门——安全逻辑对所有环境同一套实现。原 `device-test` 的业务步骤与断言除下方 D-04 冲突项外原样保留。
2. **新设备上线不得抢占用户手动选择的设备**：
   - 引入两个状态：`activeDeviceId`（当前展示/默认控制目标，在线时有效）与 `lockedDeviceId`（锁定目标；用户显式 `selectDevice` 或首次选定真机控制时记录）。
   - 新手机连入 `/device` 时：若 `lockedDeviceId` 已存在，**不修改 `lockedDeviceId`，也不把非锁定设备塞进 `activeDeviceId`**；若尚未有任何设备被选定（`lockedDeviceId === null` 且 `activeDeviceId === null`），第一台上线设备可作为初始默认目标填入 `activeDeviceId`（保持首次开机连上手机即可用的体验）。
   - 例外：若锁定设备重连回来（`lockedDeviceId` 上线），则恢复 `activeDeviceId = lockedDeviceId`。
3. **显式选择设备后严格锁定目标**：
   - 收到 `selectDevice {id}`（要求目标在线，沿用原 UI 语义）→ `lockedDeviceId = id`、`activeDeviceId = id`、停止当前自动浏览（保留原行为 `:442`），广播 `state`。
   - `command-manager` 路由规则：
     - 只要 `lockedDeviceId !== null`（或请求显式指定了 `targetDeviceId`），**唯一目标就是该 `deviceId`**：在线则只发给该设备的当前 socket；离线则立即返回 `{ok:false, executionStatus:'FAILED', errorCode:'OFFLINE', status:'OFFLINE', detail:'目标设备离线'}`。
     - **绝不静默切换到 Mock 或其它 ADB 设备、也不切到另一台在线手机**。
     - 只有从未选择/锁定任何真实设备的初始状态（`lockedDeviceId === null`），为保留经典初始演示体验，`publicState().mode` 才显示 `mock`（或用户显式 `--adb` 启动时的 `adb`），此时演示指令走 `mock-backend`（返回值显式带 `simulated:true` 标识）。
   - 设备断开时：不清除 `lockedDeviceId`（保留锁定关系等它回来），断开 UI 展示态 `activeDeviceId` 可置空（无在线活跃目标）使 `publicState` 如实反映无在线设备，但指令路由始终先看 `lockedDeviceId` 判 `OFFLINE`。
4. **旧测试断言差异解释与更新（严格按 D-04 要求「先解释差异，再更新断言」）**：

   | 位置 | 旧断言内容 | 与新策略差异原因 | 更新后的断言（保留业务覆盖） |
   |---|---|---|---|
   | `tools/device-test.mjs` 第 6 步（原 `:177-178`） | 「第二台设备上线后自动成为当前设备」：期望 `activeDeviceId === p2.deviceId` | 与 D-04「新设备上线不得抢占」直接冲突。旧行为会让另一台手机一上线就把用户正在控的手机换掉 | 改为断言「第二台设备上线**不抢占**当前已选设备」（`activeDeviceId` 仍为 `p1.deviceId`，两台均在线）。随后**新增一次显式 `selectDevice` 切到设备 2 并断言切换成功**，再执行原 `:180` 切回设备 1 断言——使「多设备可切换当前设备」测试覆盖比原版更完整（双向切换都验到） |
   | `tools/device-test.mjs` 第 12 步（原 `:248-252`） | 「设备全部离线后回退演示模式」：期望 `mode==='mock' && activeDeviceId===null`（隐含之后指令会在 mock 上执行） | 与 D-04「目标设备离线时返回 `OFFLINE`，不得静默切换到 Mock」在执行层面冲突；但 UI 展示层在无在线手机时显示演示外观（`mode==='mock'`、`activeDeviceId===null`）本身合理 | 保留展示态断言（无在线设备时 `mode==='mock'`、`activeDeviceId===null`），**紧接新增关键断言**：此刻调用 `/api/command` 下发指令返回 `ok===false` 且 `errorCode==='OFFLINE'`，并且证明 Mock 后端未执行（返回值无 `detail:'mock'`，且不会误报成功）；第 13 步用原 token 重连后仍自动恢复锁定设备 `activeDeviceId === p1.deviceId`（原断言不变，验证锁定关系重连恢复） |

5. **目标离线时 HTTP `/api/command` 与 `/ws` 返回**：HTTP 状态码保持 `200`（业务结果在 body `ok:false`，与旧 API 失败时 `200 {ok:false}` 风格一致——`server.mjs:715` 原来就总是 `status 200`，保持风格），body 含 `{ok:false, action, detail:'目标设备离线', errorCode:'OFFLINE', status:'OFFLINE', executionStatus:'FAILED'}`。`/ws` 回 `{type:'ack', action, commandId, ok:false, executionStatus:'FAILED', errorCode:'OFFLINE', status:'OFFLINE', detail:'目标设备离线'}`。

---

## D-05：APK 签名（暂缓正式操作）

- **本批严格执行**：不复制私钥、不读取任何 keystore 私钥文件、不修改 `build.gradle.kts` 的 `signingConfigs`、不卸载手机 App、不换签名。
- **已收集到的非秘密证据**（只读静态解析）：包内附带 APK `PhoneFloat-0.2.2-debug.apk` 的 `versionCode=3`、`versionName=0.2.2`、证书 `CN=Android Debug`、证书 SHA-256 `642c90a01e8e83c60c5b6eb2bcdc8b773cd835bc3be950dfa7baa8311b4ac2d9`（仅作参照，不等于真机实装 APK 指纹）。
- **待收集（标记 BLOCKED，等用户证据）**：
  1. 当前真机安装 APK 的版本（手机设置 → 应用管理 → PhoneFloat → 版本号，或批准下只读 `adb shell dumpsys package com.phonefloat.remote` 输出片段）；
  2. 当前真机 APK 证书指纹（Android 设置/包管理器或 APK Analyzer/`apksigner verify --print-certs`，需用户提供）；
  3. 原电脑 `debug.keystore` 是否存在（用户告知路径即可，无需发文件）；
  4. 原电脑 keystore 证书指纹与真机 APK 是否匹配（用户本地运行 `keytool -list -v -keystore <路径>` 对比 SHA-256 即可，命令不需要输入密码时用 `-list` 默认只读提示密码；或用户只提供指纹末几位核对）。
- 在以上证据齐全前：**B 代码不依赖任何签名配置**，隔离副本 Kotlin 修改不影响签名方案。

---

## D-06：FRP（完全保留旧 FRP，新 Relay 并行）

- 本批不修改 `deploy/frpc.toml`、`deploy/frps.toml` 的参数值（`nginx-phonefloat.conf` 仅修正**注释里的错误描述文字**，不碰任何 `proxy_pass`/`listen`/路径配置；连仓库内模板配置参数都不改）。绝不连接 VPS 或执行 `frps`/`frpc`/`nginx` 操作。
- 未来 U4b 新 Relay 与旧 FRP 并行设计硬约束：
  - 新 Relay 是**独立进程**，监听独立回环端口（如 `127.0.0.1:7020`，环境变量可配），不占 `7010`/`7000`。
  - 桌面端 Shared Controller 和手机都主动出站 WSS 连 VPS（443）。
  - 新 Relay 使用**独立域名（如 `relay.<domain>`）的独立 Nginx `server` 块**（推荐）或完全独立的精确路径前缀；**绝不挂载到现有旧域名的 `/device` 或 `/api/pair` 上**（否则会把现有走 FRP 的旧手机流量劫走导致生产断连！）。VPS 不托管本地管理页面，公网无 `/ws`。
  - 现有 `7010` 端口与 frps/frpc 隧道在新 Relay 通过全部真实跨网络验收前**保持运行、不删不改**，桌面/手机侧回切到旧地址即可秒级恢复。

---

## D-07：Local Direct 独立设备面监听器

- **B 阶段在服务端落地设备面监听器骨架与安全边界**（Local Direct 的完整 Auto 选路与手机端双地址选路在 D/E 阶段）：
  - 配置项：`DEVICE_HOST`（绑定 IP，默认空=不启用设备面）、`DEVICE_PORT`（默认 `0` 时由 OS 分配，或指定端口）、可选 `PUBLIC_LAN_URL`（对外宣告给二维码的内网 URL，Docker 场景下与容器内 bind 地址分离）。
  - **绑定地址强校验（fail-closed）**：`DEVICE_HOST` 非空时必须满足：
    1. 是合法 IPv4（`net.isIPv4`）；
    2. **绝不等于 `0.0.0.0`**；
    3. 允许 `127.0.0.1`（仅用于本机安全测试）或属于 `os.networkInterfaces()` 中实际存在的非 internal 接口 IP，且为私有地址段（RFC1918：`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`，或链路本地 `169.254.0.0/16`）；若填的是本机网卡上的公网 IP 或不在本机网卡上的任何 IP（如 `8.8.8.8`），拒绝启动并报明确错误——防止误绑到公网接口或错误网卡。
  - 无效 `DEVICE_HOST` 时**整个进程拒绝启动并以非零码退出**（fail-fast），不让用户误以为局域网直连已安全开启。
  - **路由硬隔离**：设备面服务器只响应：`POST /api/pair`（与配对相关白名单端点）、WebSocket `upgrade` 且 pathname 严格等于 `/device`、`GET /health`（仅返回 `{ok:true}` 最小状态）。对 `/ws`、其它任何 `/api/*`、任何静态路径一律在鉴权前直接拒绝（HTTP 403/404）。
  - **默认行为**：未显式配置 `DEVICE_HOST` 时设备面监听器**完全关闭**（管理面仍固定 `HOST` 默认 `127.0.0.1`），不会自行开启局域网监听或修改 Windows 防火墙（防火墙放行属用户手动授权项）。
  - 局域网地址变化重新探测与更新属于 D 阶段 ConnectionManager 职责（本批在模块中预留接口，不写死网卡）。

---

## D-08：隔离开发授权边界

**本次严格只做被允许的事**：
- 工作副本：`D:/app/2026-12-25-10-01-03/work/phonefloat/`（从只读审计解包副本复制，不含 `data/`）。
- Git 仓库：仅此目录内的本地 `.git`（本地 repo `user.name`/`user.email` 配置，不改用户全局 git 配置），基线 commit + 各阶段独立 commit，不配置 remote、不 push。
- 测试：全部自起隔离子进程 `server.mjs`，`PORT=0`（OS 分配随机回环端口）+ `HOST=127.0.0.1` + 临时 `mkdtemp` `DATA_DIR` + 模拟 WS 设备 + 无头 Chrome 私有临时 profile；测试结束清理临时目录。不启 ADB、不装 APK、不碰真机。
- 输出：代码差异（patch/diff 文件）、自动化测试日志与报告、回滚方案，保存在工作区 `artifacts/` 与隔离仓库 `docs/`。

**本批明确不做的事**：VPS 正式部署与任何 SSH/网络连接、正式 FRP/Nginx 修改、正式 `data/config.json` 读取或迁移、真机 APK 安装/卸载/清数据、生产 `apiToken`/设备 Token/FRP 凭据轮换、Windows 防火墙/注册表/开机启动项修改、大型开发工具链（JDK/Android SDK/Gradle/Rust/VS Build Tools）安装、读取或复制私钥。
