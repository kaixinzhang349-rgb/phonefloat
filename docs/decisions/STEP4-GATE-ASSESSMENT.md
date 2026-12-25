# 第四步门槛评估：是否进入媒体会话控制（U3）、配对 Broker（U4a）与 VPS Relay（U4b）

- 评估依据：AP-1 隔离 Android 编译与 JVM 单测真实结果、U2 Scene Profile 与统一 Action Engine 隔离回归真实结果（两轮各 **204/204 PASS**）。
- 决策原则：用户执行顺序规定「第四步：根据真实测试结果决定是否进入……后续开发」，并规定「遇到架构冲突先提交方案，等待批准后实施」「超出审批范围必须暂停」。因此本文给出**基于真实证据的门槛结论与下一阶段的文件级开发提案**，在用户对本门槛结论与对应权限作出选择前，**不擅自进入 U3/U4 的新代码开发**。

---

## 1. 门槛评估总表

| 后续方向 | 本地/隔离代码开发技术条件是否就绪 | 架构或权限决策是否已获批 | 真机 / 公网验收条件 | 门槛结论（基于真实测试结果） |
|---|---|---|---|---|
| **VPS Relay（U4b）** | **已就绪**：本地模块化（`src/` 18 个模块含 U2 新增 5 个）、Protocol V2 7 态与 ACK 归属校验、D-03 帧安全/限长、D-04 锁定与离线 `OFFLINE`、统一 Action Engine 均已两轮 204/204 验证稳定；AP-3 已批准独立 `relay/` 子目录用锁定版本 `ws`（R1） | **R1 选型已批（AP-3）**；AP-3 文本注明 `relay/` 安装属「后续阶段事项」，第五步将「是否进入」放在第四步评估后 → 需用户确认进入 U4b 隔离代码阶段 | **未就绪 / 禁止中**：正式 VPS 变更、Nginx 路由、域名/TLS、停改 FRP 均明确禁止 | **建议优先批准进入纯隔离代码开发与本地联调测试**；部署 VPS 与跨公网验收另行单独报批 |
| **配对 Broker（U4a）** | **部分就绪（建议与 U4b 同阶段或紧随其后）**：手机端确认弹窗已在 B 阶段实现并通过 `assembleDebug`；D-01 确定本地 `config.json` 唯一设备权威、VPS 无持久 Registry | AP-4 #1 已批保留 6 位兜底码 + 公网手机明确确认；但「一次性 `pairingId` + 短时随机凭证」Broker 的传输载体依赖 Relay / 公网入口形态 | **未就绪**：公网 Broker 需 VPS 入口；改二维码载荷涉及 Android URI 解析与 `code.length==6` 限制（`MainActivity.kt:217`）改动 → 需签名一致的测试包上机 | **建议与 U4b 绑定推进「隔离本地协议骨架 + 本地模拟配对全流程测试」**，不碰公网部署与真机扫码；单独拆做公网 Broker 的时机在 U4b 本地联调通过之后 |
| **媒体会话控制（U3）** | **接口位已就绪、Android 媒体层未就绪**：U2 已把 `MEDIA_PLAY_PAUSE`/`MEDIA_PREVIOUS`/`MEDIA_NEXT`/`MEDIA_SEEK_*` 动作 ID、前端按钮和引擎短路全部接好，届时只需把引擎映射切到真实 V1/V2 动作并扩展 Android 执行分支；`assembleDebug` 工具链已就绪 | **未获批（存在权限与架构选型决策点）**：无 root 精准控制其它 App MediaSession 需要 `MediaSessionManager.getActiveSessions`（需「通知使用权」），与耳机按键/隐私规则密切相关，按总原则须先交方案获批 | **强阻塞**：① 真机必须安装新 APK 才生效，而「安装/卸载 APK、更换签名」被禁止；② 已实测隔离新编译 APK 证书（`9bb92d0c…`）与原导出 APK 证书（`642c90a0…`）**不同**，无法直接覆盖安装到同签名原包上 | **可以获批后进行隔离代码开发 + `assembleDebug` 编译 + 纯逻辑 JVM 测试，但真机验收 100% BLOCKED**。建议先选定架构方案 M1/M2 并解决测试包签名/安装许可，再写 Android 媒体代码 |

---

## 2. 关键新证据：签名指纹实证（影响 U3 / U4a 真机测试策略）

本次在 AP-1 中用 `apksigner verify --print-certs` 实测对比（只读，不读任何私钥）：

| APK | SHA-256（文件） | 签名证书 SHA-256 指纹 |
|---|---|---|
| 原导出包 `PhoneFloat-0.2.2-debug.apk` | `eea02ed09a35a345ca1dccf44536663174385280b3310c74b65ad91233cbb9f9` | `642c90a01e8e83c60c5b6eb2bcdc8b773cd835bc3be950dfa7baa8311b4ac2d9` |
| 本次隔离构建 `app-debug.apk` | `4ede3715ee417f81bc335fc221e8a31ad256c08bb55e0af64b1f1b472c54c964` | `9bb92d0c8f5b5612e861688da0a89bec81cd28c8b26db04d0c8e648a5e9a32e2` |

- 本机不存在默认路径 `C:\Users\Rowena\.android\debug.keystore`（仅检查存在性），即原导出包的 debug 私钥不在本机默认位置。
- 隔离构建自动生成的测试 keystore 位于 `D:\AndroidToolchain\_home\.android\debug.keystore`，其证书与原包不同。
- **结论与影响**：
  1. 只要往真机装 Android 新功能（U3 媒体会话、U4a 新 URI 配对），就绕不开 APK 签名与安装许可问题——不是代码写完就能上机测的。
  2. **尚未确认**手机当前实装 APK 的证书指纹（未连接/未读取真机包信息，标 `BLOCKED` 不假设）。如果手机实装证书与原导出包一致（`642c90a0…`），隔离测试 APK 无法覆盖安装，卸载重装会清除 App 数据与 token（红线禁止）。
  3. 因此提供三个互斥的真机测试包路径供用户后续选择（**本轮均不执行**）：
     - **T-A（最优，保留 App 数据与现有签名）**：用户提供原签名 `debug.keystore`（或告知本机实际存放路径供只读核验证书指纹与 `642c90a0…` 一致）。有了匹配的 keystore 才能在**不卸载原 App** 的前提下批准签名一致的新包安装测试（届时仍需单独批准 `adb install -r` 这类操作）。
     - **T-B（使用独立备用测试机，不碰主力工作机）**：用户指定一台不存放正式配对关系的备用 Android 机，并单独批准在该备用机上全新安装隔离测试签名 APK、手动授予无障碍/通知使用权。不覆盖、不卸载主力机任何应用。
     - **T-C（仅隔离代码与 JVM 测试，不上真机）**：本轮到下一轮均只在隔离副本写代码、跑 `assembleDebug` 与 JVM 单元测试；媒体会话真机兼容矩阵继续留空标 `待测`。缺点是无法验证 MediaSession 在主流音乐/播客 App 上的真实兼容性，U3 不能宣布验收完成。

---

## 3. 下一阶段提案详情（供用户勾选批准后立即实施）

### 提案 A：VPS Relay（U4b）纯隔离代码开发与本地联调测试【建议最先批准】

- 已具备前提：AP-3 已批准 R1（Relay 独立使用锁定版本 `ws`，本地 Node 永久零 npm 运行时依赖）；AP-3 允许在隔离副本 `relay/` 子目录安装依赖生成 lock。
- 请求用户确认的动作：进入 U4b **隔离代码开发阶段**（纯本地回环测试，不部署 VPS、不碰 Nginx/FRP）。
- 文件级计划：
  - 新增 `relay/package.json`：唯一依赖 `ws` 写死精确版本（例如 `8.18.3`，实施时先查 npm registry 当前 8.18.x 稳定安全版后锁精确版本，不加 `^`/`~`），生成并提交 `relay/package-lock.json`，`relay/node_modules/` 加 `.gitignore`；执行 `npm audit --omit=dev` 检查并在报告中记录结果。
  - 新增 `relay/relay-server.mjs`：WebSocket Relay 服务（独立 HTTP/WS 监听，生产参数走环境变量，测试固定 `127.0.0.1` + `PORT=0`）：
    - 只升级指定路径（如 `/relay`），`GET /` 与一切管理静态页面一律 404（**VPS 不托管管理页**）；
    - 客户端分 `role:'controller'`（桌面/本地 Node 主动出站）与 `role:'device'`（手机主动出站），握手首帧 JSON 认证（适配 Node 22 内置 `WebSocket` 不便自定义 header 的限制，生产跑在 WSS/TLS 内），短时一次性 ticket/凭证 + 失败限速；
    - 帧大小上限（默认 64KB）、Origin/来源校验（适用浏览器直连场景）、按 IP 连接数限制、心跳超时清理、`bufferedAmount` 背压上限（超过阈值拒绝积压而非撑爆内存）、会话配对绑定（已认证 controller 会话与 device 会话绑定后才转发）；
    - 只转发信封（`cmd`/`ack`/`ping`/`pong`/`hello`），**不解析落盘设备 Token、不存储设备注册表、不做非幂等指令重放**（保持 D-01 VPS 无持久权威与 B 阶段非幂等不重发原则）。
  - 新增 `src/relay-client.mjs`（本地 Node 侧主动出站客户端骨架，零第三方依赖，Node 22 用内置 `WebSocket` 或封装注入传输层；**保持根 `package.json` 零依赖**）：
    - 主动出站连 Relay、指数退避重连（带抖动）、断线时不静默 Mock（D-04 离线返回 `OFFLINE`）、把远端手机帧桥接进现有 `connection-manager` / `command-manager`（`backend` 仍是 `device`，`pathPolicy` 为 `relay`——与本地直连正交，落实任务书 §八）。
  - 新增本地自动化测试 `tools/relay-test.mjs`（全部 `127.0.0.1` + OS 随机端口 + 临时 `DATA_DIR`）：
    - 认证失败/伪造角色/超限帧/超速连接拒绝；
    - controller 经 Relay → 本地 ActionEngine → 模拟手机经 Relay 回 ACK 全链路 `EXECUTED`；
    - 非幂等指令丢 ACK 时返回 `UNKNOWN` 且 Relay 与本地均不重发；
    - device 离线时 controller 收到 `OFFLINE` 而不落 Mock；
    - 重连后恢复路由且不误清新连接 pending；
    - 本地根 `src/*.mjs` 零依赖守护测试继续通过。
- 回滚：`git revert` 对应 U4b 提交 + 删除独立 `relay/` 目录；不触及生产 VPS 与 FRP，无需线上回滚。

### 提案 B：配对 Broker（U4a）隔离本地协议骨架（可与提案 A 合并成同一阶段，或排在 A 之后）

- 设计要点（对齐 D-01 与 AP-4 #1）：
  - 一次性 `pairingId`（不可预测 128 bit）+ 短时随机 secret，TTL 2–3 分钟、单次消费、失败按 IP 限速；
  - **二维码中绝不放长期设备 token 或长期 `apiToken`**；设备 token 由本地 Node 在配对批准时生成，SHA-256 哈希落盘 `config.json`，经已认证会话一次性下发手机；
  - 公网/远程配对强制手机端弹窗授权确认（已有弹窗 UI，升级为展示来源域名、`pairingId` 后 6 位指纹与改绑警告）；6 位兜底码保留给本地/内网手动输入兜底（AP-4 #1）；
  - VPS/Broker 侧只存内存中未完成的配对请求（TTL 到期自动清除），不落盘设备列表、不在控制器离线时独立批准配对（严格 D-01）。
- 隔离测试：本地模拟「手机扫码 → 发起配对请求 → 桌面会话收到审批 → 手机弹窗确认（自动模拟确认/拒绝）→ 下发一次性凭证 → 手机连接并 ACK」，覆盖过期、重放、拒绝、控制器离线不审批、凭证不落 QR 日志等负例。
- 真机阻塞：若改二维码 payload 结构（在 6 位 `code` 之外携带 `pairingId`/`secret`），需扩展 `MainActivity.kt`（当前 `applyPairPayload` 已支持读 query 参数，但 `startPair` 仍强校验 `code.length == 6`，需新增 `pairingId` 分支），真机验收受提案 T-A/T-B 安装许可约束。

### 提案 C：媒体会话控制（U3）架构选型与隔离开发提案【需先选 M1/M2 + 决定真机路径】

#### 方案 M1：MediaSessionManager + 最小化通知使用权入口【推荐】
- 原理：Android 无 root 条件下获取其它 App 当前 `MediaSession` 的标准官方方式是 `MediaSessionManager.getActiveSessions(componentName)`，要求本 App 有一个用户已授权「通知使用权」的 `NotificationListenerService` 组件。
- 隐私收敛设计（写入代码与说明）：
  - 新建 `MediaSessionListenerService.kt`（继承 `NotificationListenerService`）**仅作为系统授权与 `MediaSessionManager` 绑定的入口**：重写 `onNotificationPosted` / `onNotificationRemoved` 为**空实现**，不读取、不缓存、不上传任何通知内容；`AndroidManifest.xml` 声明 `android.permission.BIND_NOTIFICATION_LISTENER_SERVICE`（签名级权限，由用户系统设置手动授予，App 不能静默自开）。
  - 新增 `MediaSessionController.kt`：只按用户指定目标 App 包名（或当前唯一媒体会话）匹配 `MediaController`，调用 `transportControls.play()` / `pause()` / `skipToNext()` / `skipToPrevious()`，播客用 `seekTo(currentPosition ± seconds*1000)`（先读 `playbackState.position`，超过曲目边界做钳制保护）；`hello` 的 `capabilities` 增加 `"mediaSession"`（仅在用户已开启通知使用权时可实际枚举会话时声明可用）。
  - 严格不降级（AP-4 #5）：通知使用权未授予 / 找不到活跃媒体会话 / 目标 App 不支持对应 transport 操作 → 回 `FAILED` + `errorCode:'UNSUPPORTED'`（或 `'NO_ACTIVE_SESSION'`），**绝不 fallback 到点屏、绝不 fallback 到媒体键乱按**。
  - 耳机按键规则（任务书 §8.5）：**不注册高优先级 `MediaButtonReceiver`、不劫持蓝牙耳机物理按键事件**，只响应来自电脑端明确指令的主动 `TransportControls` 调用。
- 测试：可抽取「会话选择（包名优先级/多会话歧义不瞎选）与 seek 目标位置计算」纯 Kotlin 类做 JVM 单测；MediaController 实际行为与主流音乐/播客 App 兼容矩阵**必须真机实测**（当前 BLOCKED）。

#### 方案 M2：`AudioManager.dispatchMediaKeyEvent` 媒体键注入【不推荐作为主方案】
- 不需要通知使用权，能发 `KEYCODE_MEDIA_PLAY_PAUSE` / `NEXT` / `PREVIOUS`。
- 不足：① 无法指定目标 App 包名，由系统当前媒体键接收者裁决，容易控错 App；② 无法查询真实播放状态；③ 播客「±15s 精确跳转」没有可靠的标准按键（`FAST_FORWARD`/`REWIND` 在多数播客 App 要么无效要么步长不同）；④ 与蓝牙耳机/系统媒体按键路由存在竞争不确定性。
- 结论：不满足 AP-4 #5 的严格媒体会话与播客 ±15s 目标，不建议采用。

#### 若批准 U3 隔离代码开发，所需最小代码改动清单（获批后再动手）
- Android：`MediaSessionListenerService.kt`（新增）、`MediaSessionController.kt`（新增）、纯 Kotlin `MediaActionPlanner.kt`（会话选择与 seek 计算，供 JVM 测试）、`AndroidManifest.xml`（增加通知监听 service 声明，**注意这意味着打破「Manifest 与基线一致」断言，测试需同步更新白名单检查为「仅允许新增此项声明、仍不增加网络权限外的敏感权限、不加 MediaButtonReceiver」**）、`PhoneConnectionService.kt`（`cmd` 增加 `MEDIA_*` 分支与 `seek` 参数处理）、`MainActivity.kt`（增加「开启媒体控制权限（通知使用权）」说明与跳转系统设置按钮，权限按需请求并说明用途）；必要时 `build.gradle.kts` 不引入新依赖（MediaSession 用 framework `android.media.session` API，API 21+ 原生自带，保持零 AndroidX 依赖）。
- 本地 Node：`src/action-catalog.mjs` 把对应 `MEDIA_*` 标 `implemented:true`（但引擎/设备端按手机 `capabilities` 与运行结果返回 `UNSUPPORTED`/`OFFLINE`，避免旧 APK 不支持时假装成功——旧 APK 收到 `MEDIA_PLAY_PAUSE` 会回「不支持的动作」，B 阶段 `PhoneConnectionService` 的 `else -> reply(false, "不支持的动作：$action")` 已保证旧 APK 会真实报失败！）；`src/action-engine.mjs` 增加 `MEDIA_*` → V1/V2 动作映射与参数（`seekSeconds` 取 `actionSettings`），协议帧仍走 CommandManager（V1 旧 APK 收到不认识的动作会回 FAILED，新 APK 才执行，天然向后兼容！）。
- 真机前提：仍需在 T-A / T-B / T-C 中选定测试路径；**T-C 下只能报告「编译通过 + 纯逻辑单测通过 + 旧 APK 返回不支持」，不能报告媒体会话真机可用。**

---

## 4. 需要用户决策的最小清单（下一轮可直接按编号回复）

1. **AP-5a 是否进入 VPS Relay U4b 纯隔离代码开发？**
   - 建议：批准。范围严格限定为隔离仓库 `relay/`（安装锁定版本 `ws` 并提交 lock）与本地 `relay-client.mjs`/本地随机回环端口测试；不部署正式 VPS、不改 Nginx/域名、不碰 FRP、不碰正式 Token。
2. **AP-5b 是否同步进入配对 Broker U4a 隔离本地协议骨架？**
   - 建议：可与 AP-5a 一起批准（协议骨架放本地/Relay 隔离测试中，不上 VPS）；若希望分步走，先 A 后 B 也可以。
3. **AP-5c 媒体会话 U3 是否进入隔离代码开发，选哪个架构方案？**
   - 选项：C1 批准 M1（MediaSessionManager + 空实现通知监听入口，不读通知内容）隔离代码开发；C2 仅先出原型不写 Android；C3 暂不做 U3。
4. **AP-5d 未来真机测试包的签名/安装许可路径（现在不执行，仅确定方向或保持禁止）**：
   - 选项：T-A 用户提供原签名 keystore（或只读路径）供核验与后续单独报批覆盖安装；T-B 提供独立备用测试机并单独批准全新安装隔离测试签名包；T-C 维持禁止安装 APK 不变（所有新 Android 功能真机验收继续 BLOCKED）。

在用户回复以上选择前，本轮停在第四步门槛评估完成状态：U2 已完成、Android 编译与 JVM 测试已完成、生产/VPS/FRP/真机/私钥零变更。
