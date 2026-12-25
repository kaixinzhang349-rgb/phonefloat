# B 阶段实施与自动化测试报告（隔离副本交付）

按《全面审查与实施指令》第十节「阶段性交付和门禁」8 项要求整理。所有代码、测试与提交均在隔离副本 `D:/app/2026-12-25-10-01-03/work/phonefloat/` 完成；生产环境、VPS、FRP、真机全程未接触。

---

## 1. 修改文件清单与 Git commit

### 1.1 本批 Git 提交链（`main` 分支，未配置远程、未 push）

| 顺序 | Commit Hash | 类型 | 说明 |
|---|---|---|---|
| 0 | `dcf578dc612d31a3272ab959077448a3243a662e` | G0 原始基线 | 原样导入 `phonefloat/` 47 个原始文件，提交后工作区逐字节与原 ZIP 一致 |
| 1 | `9a58011fe1d5e0e315a738c4609a1d93539a49d9` | G0 / 计划文档 | 新增 `BASELINE_SHA256SUMS.json`（49 文件哈希清单）与二次复核、D-01–D-08 ADR、`ws` 比较、G0 报告、B 施工计划 5 份文档 |
| 2 | `b322d27fa3ca0c954b139be128220a7951492984` | **B 阶段代码** | 模块化、V2 核心、D-03/D-04/D-07 护栏、测试自隔离、Android 源码、Dockerfile、文档漂移修复 |

（本报告作为后续独立 `docs(b)` commit 提交，便于追溯。）

### 1.2 B 阶段代码 commit（`b322d27`）改动文件逐项清单与原因

**修改的原有文件（16 个）**：

| 文件 | 修改原因（对应需求/决策） |
|---|---|
| `server.mjs` | 按 §五.1「`server.mjs` 变薄成为服务入口」：从 835 行单文件收敛为 **88 行**薄启动入口（读 env、前置校验 `DEVICE_HOST` fail-closed、调 `SharedController`、输出 `PF_READY`、优雅退出信号处理）。默认配置与启动横幅保留 |
| `package.json` | 保持零 npm `dependencies`（D-02）；`test` 纳入 `b-guard-test`，`test:all` 串联 4 套自隔离测试（`smoke` 现自隔离可安全纳入） |
| `Dockerfile` | 按 §五.10 增加 `COPY --chown=node:node src ./src`，防止拆分 `src/` 后容器启动 `ERR_MODULE_NOT_FOUND`（§五.10 / PC-19） |
| `.github/workflows/ci.yml` | 删除 `node server.mjs &` 默认 5173 与项目内 `data/` 的危险做法（CI smoke 改为直接跑自隔离 `smoke.mjs`）；新增 `b-guard-test.mjs` 步骤；修正末尾“APK 未编译”过时注释为准确说明（未加虚假的 Android CI job） |
| `web/app.js` | `/ws` 新增鉴权后，浏览器同源页面先 `POST /api/ws-ticket` 换一次性 ticket 再连接（带 `connectSeq` 防慢网络下并发重复连接）；`ack` 增加 `executionStatus === 'UNKNOWN'` 的明确文案（提示未自动重发）。所有 DOM id、经典交互函数与 `smoke` 依赖日志文本不变 |
| `web/office.js` | 二维码缓存键改为 `pairCode + '|' + publicUrl`（修复 `publicUrl` 改动而码未变时二维码不刷新的漂移 bug）；`publicUrlHint` 按 S-09 改为「只放行 POST /api/pair 和 /device，严禁反代 /、/ws」安全清单 |
| `web/index.html` | 接入页 `:327` 宽泛反代提示改为精确白名单警示（S-09） |
| `deploy/nginx-phonefloat.conf` | **仅修改文件顶部注释**（原注释误称 `/api/command`、`/api/status` 无鉴权），所有 `listen`、`location`、`proxy_pass` 等配置参数一个字未动，也未触碰任何 VPS 文件 |
| `README.md` | 修正二次复核确认的漂移：裸键“全局快捷键”改为页面内快捷键说明、`/api/command` 无鉴权错误表述、APK 未编译自相矛盾、测试数 23→35/17 与 smoke 自隔离说明、`sim-phone` 提示等 |
| `SECURITY.md` | 修正第 1 条（`/ws` 鉴权与设备面隔离）、第 3 条（按 IP 限速与 `PAIR_CODE` 警告）、第 4 条（Bearer 支持、`/api/token/rotate` 轮换接口）、第 7 条（真实 64KB WS 帧上限与 1MB 写队列慢消费上限）、第 8 条（如实写明 `audit.jsonl` 与 5MB×4 轮转） |
| `tools/device-test.mjs` | 改由 `startIsolatedServer`（`PORT=0`、临时 `DATA_DIR`）起服务，浏览器连接改由测试辅助层注入一次性 ticket（D-04）；按 D-04 规则更新 2 处冲突断言并补充双向显式切换与离线 `OFFLINE` 执行断言（详见第 3 节） |
| `tools/ui-v2-test.mjs` | 改由自隔离 helper 起服务与 Chrome（`--remote-debugging-port=0` + 私有 profile `DevToolsActivePort`），消除伪随机端口与 CDP 端口串台风险；17 项业务断言原样保留 |
| `tools/smoke.mjs` | 默认自起 `PORT=0` 隔离服务（**彻底去掉默认连 5173**）；显式传入 5173 或非回环 URL 时无 `PF_ALLOW_TARGET_SERVER=1` 直接退出码 2 拒绝启动浏览器；CDP 走 `DevToolsActivePort` |
| `tools/sim-phone.mjs` | 不再默认连 5173（无 `--server` 退出码 2 提示）；新增 `--v2`、`--drop-ack-once`、内存去重计数等联调开关（默认关闭不改变 V1 用法）；撤销时清 token 停重连 |
| `android/app/src/main/java/com/phonefloat/remote/PhoneConnectionService.kt` | ① Bearer header 优先连 `/device`，若旧服务端回 401 自动回退一次 query token（新 APK 连旧服务端不坏）；② 握手 `hello` 声明 `protocolVersion:2` 与 capabilities（保留原字段）；③ `handleCmd` 单调时钟过期预算检查 + `DedupeStore` 去重（缓存结果用当次数字 `id` 回 ACK）；④ V2 ACK 附带 `executionStatus`/`commandId`/`sessionId`，纯 V1 无 `commandId` 指令回纯原版 ACK；⑤ `401` 停止死循环重连并清失效 token、`error:device_removed` 清 token 停服务；⑥ 原手势/音量执行动作体逻辑不变，异步回调改局部闭包 `reply` 防并发串结果 |
| `android/app/src/main/java/com/phonefloat/remote/MainActivity.kt` | `applyPairPayload`（扫码与外部 `phonefloat://` 深链共用）改为弹 framework `AlertDialog` 授权确认框（显示目标服务器、设备名，已绑定其它地址时追加改绑警告，点取消清空临时码不连接）；`startPair` 复用单一带超时 `OkHttpClient` 并加 `pairingInProgress` 防重复点击 |

**新增文件（18 个源码/测试文件）**：

- `src/`（13 个模块文件：任务书建议的 12 个模块名 + `ws-codec.mjs`，全部零 npm 依赖）：
  - `ws-codec.mjs`（256 行）：64KB 帧/重组上限（读完头即拒）、`offset` 游标消费、mask/RSV/FIN/opcode/控制帧校验、分片重组、协议层 pong 更新 `lastSeen`、`socket.writableLength > 1MB` 慢消费断开、关闭回调幂等。
  - `config-store.mjs`（99 行）：`config.json` 串行 Promise 队列原子写（唯一临时文件名）、写前 `.bak` 备份、主文件损坏读 `.bak` 恢复、`save()` 返回明确 boolean。
  - `device-registry.mjs`（85 行）：本地 `config.devices` 唯一权威库（D-01），id 碰撞查重，token 仅存 sha256。
  - `state-manager.mjs`（44 行）：按 `deviceId` 隔离音量缓存，仅 `ok` 确认后提交指令音量。
  - `audit-log.mjs`（86 行）：异步追加 `audit.jsonl`，5MB×最多 4 文件轮转、写失败 30s 退避、键名/URL userinfo/`pfd_`/`pf_` token 脱敏。
  - `protocol-v1.mjs`（34 行）：V1 归一化与纯 V1 帧（修 `x:0` 被吞 bug、按目标 `maxVolume` 截断）。
  - `protocol-v2.mjs`（103 行）：7 态 `executionStatus`、11 必需字段 V2 信封、V1/V2 自适应帧构造、`errorCode`/`status` 细分码。
  - `command-manager.mjs`（225 行）：`commandId` 主键 + 数字 `id` 双索引 pending、四重 ACK 来源核对、超时/断连 `UNKNOWN` 不重发、`RECEIVED` 中间态不结束等待、离线 `OFFLINE`。
  - `connection-manager.mjs`（188 行）：连接表、按 client 引用精确清理在途指令（修顶号 pending 泄漏 R-3）、D-04 锁定与重连恢复、D-07 设备面绑定校验 `validateDeviceBindHost`。
  - `mock-backend.mjs`（21 行）/ `adb-backend.mjs`（108 行）/ `device-backend.mjs`（24 行）：三后端独立实现，Mock 返回 `simulated:true` 且自带独立音量状态，ADB 仅 `wantAdb` 时探测。
  - `shared-controller.mjs`（990 行）：统一门面（路由、宏、自动浏览、事件广播、设备/管理双平面 HTTP/WS 隔离、认证 ticket、限流与心跳）。
- Android：`android/app/src/main/java/com/phonefloat/remote/DedupeStore.kt`（164 行）：LRU 256 条 + TTL 10 分钟内存与 `filesDir` 原子持久化去重缓存，在途同 `commandId` 合并回调。
- 测试：`tools/test-helpers.mjs`、`tools/b-guard-test.mjs`（40 项专项断言）。

**明确未改动的保护对象（已用 SHA-256 与原包核对为字节级一致）**：
- `ControlAccessibilityService.kt`（已验证手势代码原封不动）、`accessibility_service_config.xml`（`canRetrieveWindowContent=false` 不变）、`ScanActivity.kt`、`AndroidManifest.xml`（权限与组件零新增/零改动）。
- `deploy/frpc.toml`、`deploy/frps.toml`（FRP 配置参数零改动，D-06）。
- `package.json` 无任何第三方依赖字段；`data/` 目录不在仓库中出现。

---

## 2. 自动化测试报告（真实执行，非模拟口头结论）

### 2.1 测试分层与性质声明
本次全部结果属于：**单元/集成自动化测试 + Mock/模拟 WS 设备测试 + 本机无头 Chrome UI 端到端测试**。
**不含 Android 真机测试，不含公网/VPS 跨网络真实测试，不含 Kotlin/JVM 编译测试**（原因见第 5 节 BLOCKED）。

### 2.2 执行环境
- 本机：Windows，Node `v22.23.4`，Chrome 无头模式（`--headless=new`），Git `2.55.0`。
- 隔离措施：所有测试服务由测试辅助层 spawn，`PORT=0`（OS 随机分配空闲回环端口）、`HOST=127.0.0.1`、独立 `mkdtemp` 临时 `DATA_DIR`；测试结束后全部子进程退出（经只读进程查询确认 0 个残留测试 server/headless Chrome 进程），临时 `DATA_DIR` 与浏览器 profile 已清理，仓库内 `data/` 不存在；全程 5173/7000/7010 无监听。

### 2.3 执行结果（连续两轮完整 `npm run test:all` 重复验证防偶发通过）

| 测试套件 | 断言通过情况 | 第 1 轮耗时 | 第 2 轮耗时 | 性质 |
|---|---|---|---|---|
| `node tools/device-test.mjs` | **35 / 35 PASS**（原 33 项业务点保留，其中 2 项按 D-04 更新表述并新增 2 项切换/离线断言） | 与 `test:all` 合计 36.34s（首轮独立 3.97s） | 与 `test:all` 合计 26.70s | 集成测试（模拟 WS 设备） |
| `node tools/ui-v2-test.mjs` | **17 / 17 PASS**（与原版 17 项一致） | 见上（首轮独立 8.70s） | 见上 | 无头 Chrome UI 端到端（模拟 WS 设备） |
| `node tools/b-guard-test.mjs` | **40 / 40 PASS**（全部新增） | 首轮独立修复 1 处测试代码 bug 前为 32/33，修复后两轮 40/40 | 40/40 | 专项集成/单元负例测试 |
| `node tools/smoke.mjs` | **18 / 18 PASS**（14 固定 + 4 条件 PiP 无头全部实际执行通过） | 见上（首轮独立 7.90s） | 见上 | 无头 Chrome 交互冒烟 |
| **合计** | **两轮均为 110 / 110 PASS，0 FAIL，退出码均为 0** | **36.34s**（全链） | **26.70s**（全链） | — |

完整原始测试日志保存在工作区 `artifacts/b/test-all-round2.log`、`artifacts/b/test-all-round3.log`。

**`b-guard-test` 40 项覆盖清单摘要**：
- 工程与测试安全守护（4 项）：零依赖与 import 白名单；Dockerfile COPY `src` 与 CI 去 5173；`sim-phone` 无 `--server` 拒跑；`smoke` 目标 5173 无确认拒跑。
- `/ws` 认证与 Origin/ticket（5 项）：无凭据 401；恶意 Origin + 有效 ticket 仍 403；同源 Origin 101 且 ticket 二次使用 401；跨站 `Sec-Fetch-Site` 拒发 ticket 无 CORS 头；测试辅助 token 换 ticket 正常连入。
- 帧与 URI 护栏（8 项）：畸形 URI 返回 400 服务存活；2MB 声明帧未发 payload 即 close 1009；未掩码 1002；RSV 非零与控制帧分片 1002；分片夹 ping 正常重组回 pong 和 hello；二进制帧 1003；编码路径穿越不泄露源码。
- 配置、审计与持久化原子性（4 项）：`setPublicUrl` 拒绝账密与公网 http；`config.json` 损坏 `.bak` 恢复；**真实注入临时目录写盘失败验证 `/api/pair` 返回 500、不含 token、内存回滚无残留**。
- V1/V2 协议与状态（5 项）：V1 设备纯 V1 帧形状（实测 `keys=type,id,action,dir`）；V2 全部 11 字段与类型检查及 `EXECUTED` 闭环；`EXPIRED` 映射；并发 cmd 回执乱序 `commandId` 关联；超时 `UNKNOWN`。
- 幂等/会话/设备锁定（8 项）：其它设备冒名 ACK 被忽略；顶号旧在途 pending 按 socket 精确标 `UNKNOWN`（实测 23ms 内完成而非挂到超时）且新连接 pending 不误伤；非幂等 ACK 超时 `UNKNOWN`；重连后 800ms 内无同 `commandId` 自动重发；锁定目标离线 `OFFLINE` 不发给其它在线手机也不执行 Mock；锁定目标重连恢复控制。
- 状态与参数隔离（3 项）：非当前手机上报音量不污染当前音量；音量调节失败 ACK 不提交假音量；`x=0` 保留。
- D-07 双监听平面（7 项）：默认无 `DEVICE_HOST` 不启设备口；独立设备口启动与 `/api/pair`、`/device` 正常；设备口拒 `/ws`（带 apiToken 也 403）；设备口拒 `/`、`/api/command`、`/api/status` 且 `/health` 不含设备名；`DEVICE_HOST=0.0.0.0` 非零退出；`8.8.8.8` 拒绝启动；非本机网卡内网 IP 拒绝绑定。

### 2.4 开发过程中测试捕获并已修复的真实缺陷（如实记录）
首轮测试未盲报“一次全过”，曾发现并修复 2 处实施问题：
1. `connection-manager.mjs` 误用 `net.isIPv4(host) !== 1`（`net.isIPv4` 返回 boolean，返回数字 4 的是 `net.isIP`），导致合法 `127.0.0.1` 被误判拒绝——被 `b-guard-test` 的 D-07 测试立即捕获，已修复为 `!net.isIPv4(host)` 后通过。
2. `DedupeStore.kt` 初稿 `complete()` 内对 `inFlight.remove` 重复调用导致第二次取空回调列表——在代码写入后自检发现并立即修正为单次取出（注：此项为静态审查发现，Kotlin 编译未跑）。

---

## 3. 兼容性结果与 D-04 断言差异对照

### 3.1 D-04 旧测试断言差异解释与更新（已在测试代码与 ADR 注释）

| # | 原断言（行号基于原版 `tools/device-test.mjs`） | 差异原因 | 新断言与额外补偿覆盖 |
|---|---|---|---|
| 1 | 原 `:178` `check('第二台设备上线后自动成为当前设备', s2.activeDeviceId === p2.data.deviceId && s2.device === '备用机')` | 与 D-04「新设备上线不得抢占用户手动选择的设备」直接冲突。若保留会让另一台手机一上线就抢走用户正在控的手机 | 改为 `check('第二台设备上线不抢占当前已选设备（D-04）', s2.activeDeviceId === p1.data.deviceId && s2.device === '测试手机')`；同时**新增** 2 步显式切换：`selectDevice p2`（新 check「可显式选择切换到第二台设备」）→ 再走原 `selectDevice p1` 断言「多设备可切换当前设备」——双向切换覆盖比原版更完整 |
| 2 | 原 `:252` `check('设备全部离线后回退演示模式', s6.mode === 'mock' && s6.activeDeviceId === null)`（原语义下后续指令会回退到 Mock 执行并返回 `ok:true`） | 与 D-04「目标设备离线时返回 OFFLINE，不得静默切换到 Mock 或其他 ADB 设备」冲突 | 保留展示层断言 `s6.mode === 'mock' && s6.activeDeviceId === null`（改名为「设备全部离线后无在线 device 目标」），**紧接新增硬断言**调用 `/api/command` 返回 `ok === false && errorCode === 'OFFLINE' && status === 'OFFLINE'`；下一节「已配对 token 重连后恢复 device 模式」原断言不变，验证锁定关系重连恢复 |

`ui-v2-test.mjs`（17 项）与 `smoke.mjs`（18 项）**业务断言零修改**（仅更新测试夹具隔离启动代码），全部通过。

### 3.2 协议与旧版兼容性核对矩阵

| 组合 | 结果 | 证据与边界说明 |
|---|---|---|
| 旧 0.2.2 APK → 新 B 服务端（`/api/pair` + `/device`） | **协议层通过（集成模拟验证），真机实装未测** | ① `/api/pair` 请求/响应字段 `{code,...}` → `{ok,deviceId,token,name,wsPath}` 完全一致，`token` 仍在顶层；② V1 设备（`hello` 不带 `protocolVersion`）收到帧实测为纯 `{type,id,action,dir/...}`（断言 `!('commandId' in c)` 通过）；③ 旧 `ack {id,ok,detail}` 正常闭环；④ `/device?token=` query 仍支持；⑤ 管理口仍保留 `/device` 与 `/api/pair`，所以**旧 FRP 隧道指向 `127.0.0.1:5173` 的路径不变，FRP 配置无需任何改动**。真机行为仍标 BLOCKED 待真机验证 |
| 新 Android 源码逻辑 → 新 B 服务端 | **设计闭环一致，Kotlin 未编译未运行（BLOCKED）** | 新手机 `hello` 带 `protocolVersion:2` → 服务端发 11 字段 + 数字 `id`；手机 ACK 带 `commandId/sessionId/executionStatus`；服务端来源/会话校验通过；去重与过期均按 `commandId` 与单调预算 |
| 新 Android 源码逻辑 → **未升级的旧服务端**（交叉兼容 PC-09/PC-10） | **代码层已设计兼容，未经旧服务端交叉实测** | ① 纯 Bearer 握手遇旧服务端 401 → 自动 `preferQueryToken` 回退带 `?token=` 连接（200ms 后重试），兼容只认 query 的旧服务端；② 旧服务端只发无 `commandId` 的 V1 `cmd` → `handleCmd` 检测 `commandId.isEmpty()` 走纯 V1 执行分支并回原版 `{type,id,ok,detail}`；③ 手机 `hello` 多带的 `protocolVersion` 等字段旧服务端忽略。标注：这部分仅做了代码路径审查，未用旧 server 二进制在真机上跑 |
| 旧模拟器 / HTTP API / Web 页面 → 新 B 服务端 | **已通过自动化测试** | `device-test` 35/35、`ui-v2-test` 17/17、`smoke` 18/18 |
| `/ws` 无凭据连接 | **按安全要求改变：不再允许**（D-03 明确要求 `/ws` 认证） | 外部直接写脚本连 `/ws` 的用户脚本需改为先带 `apiToken` 调 `POST /api/ws-ticket` 取 ticket（或带 `Authorization: Bearer` header 连接），文档 `SECURITY.md` 已写明 |

---

## 4. 安全风险与剩余风险（诚实披露）

1. **Android B 改动未经编译验证（当前最大技术风险）**：本机无 JDK 17 / Android SDK / Gradle，且指令禁止未经批准安装大型工具链。虽然我们做了括号配对静态检查和逐行语法核对，但**Kotlin 代码仍可能存在只有编译器才能发现的类型推断或符号引用问题**（例如 OkHttp/JSONObject 重载、Kotlin 闭包类型推断）。在获批工具链并完成 `assembleDebug` 之前，**B 的 Android 部分只能算“源码已编写、静态审查通过”，不能算“代码已验证”**。部署到任何手机前必须先编译通过。
2. **`TokenStore`（Android Keystore 加密）未放进 B**：手机 token 当前仍存 `SharedPreferences` 明文（沿用原状，避免扩大 B 改动面导致未编译代码风险叠加）。按计划放入后续 U4/F 阶段。
3. **旧一步配对 `/api/pair` 仍保留在本地 Node**：符合「保留旧 `/device`/配对协议兼容」约束；按新指令 §六，**未来正式公网 VPS Relay 不得把旧 V1 一步配对当默认安全配对方式**——这必须在 C/U4 配对阶段与 VPS 部署前落地一次性 `pairingId` 确认配对。Nginx 现有 `?token=` 历史日志风险（S-04）需 VPS 侧关闭/脱敏 access_log 并评估 token 轮换，属**未经批准的 VPS 操作，本批未做**。
4. **已认证 `/ws` 仍下发 `apiToken` 字段**：为兼容原 `device-test`/`ui-v2-test` 与经典「接入」页展示而保留；由于 `/ws` 现在已有一次性 ticket/Bearer 认证 + Origin 同源检查，CSWSH 路径已被封死，但在 F 阶段可进一步对精简首页不展示 token、收敛字段下发范围。
5. **`PAIR_CODE` 环境变量绕过 TTL 仍是测试逃生口**：`b-guard-test`/`device-test` 依赖它做多轮配对测试；已在代码启动时打警告日志并在文档明确正式禁用。后续可加 `ALLOW_FIXED_PAIR_CODE` 显式双确认开关收紧。
6. **指令频率限制（S-11）尚未实施**：B 仅完成模块化与护栏前置，按原审计计划完整令牌桶限频放在 F 阶段。当前有 `/ws` 鉴权与握手鉴权，外部匿名者已无法连入，但持有 token 的本机进程理论上仍可高频发指令。
7. **Docker 镜像未实际 `docker build`**：本机无 `docker`（PATH 检查无），只静态核对了 `Dockerfile` 新增 `COPY --chown=node:node src ./src` 且 `b-guard-test` 加了守护断言。容器内若未来启用 `DEVICE_HOST` 需注意「容器内 bind 地址」与「宿主机映射 IP」分离（见 V1.0 审计报告 §1.9.2）。

---

## 5. 真机测试与 BLOCKED 项（绝不伪装通过）

- **真机测试结果**：**0 项执行（全部未测 / BLOCKED）**。本批严格遵守「不得自动向真实手机安装 APK、不得卸载、不得清除数据、不碰正式凭据」。所有手机相关测试结果均来自模拟 WS 设备，已在第 2 节明确标注性质，**未将任何 Mock 结果描述为真机结果**。
- **真机现状基线（G0 第 5–9 项与 50×N 测量）**：**BLOCKED / 待补测**（详见 `docs/g0/G0-BASELINE-REPORT.md` 第三节：原 `config.json` 未提供、真机实装 APK 版本/证书指纹未提供、`debug.keystore` 未确认、50×N 真机 Wi-Fi/FRP 延迟与切换测试需用户在场监督窗口）。未编造任何一个延迟或成功率数字。
- **APK 编译与 JVM 单测**：**BLOCKED（本机无 JDK/Android SDK/Gradle，且未获批安装）**。
- **Docker 构建验证**：**BLOCKED / 未执行（本机无 Docker）**。
- **Tauri 构建验证**：**未进入本批范围（Tauri 属后续 U6，且本机无 Rust/VS Build Tools）**。

---

## 6. 回滚方式

### 6.1 当前隔离仓库回滚（零生产风险）
所有改动都在本地隔离 Git 仓库内，生产环境从未运行这份代码。若需放弃 B 阶段回到 G0 基线，**不改写提交历史**：
- 推荐方式：新建回退分支 `git switch -c rollback-baseline dcf578dc612d31a3272ab959077448a3243a662e`（直接回到完全未改动的原始源码状态）；或在 `main` 上执行 `git revert` 逆序撤销对应 commit。
- 若只想放弃部分改动（例如只回退 Android Kotlin 改动而保留 Node 模块化）：`git checkout dcf578dc -- android/`（仅在隔离副本执行，不触碰任何生产文件），Node 侧由于 V1 帧保持兼容仍可正常服务 V1 客户端。

### 6.2 未来若经批准部署到某台**测试电脑**后的回滚预案（本批未执行）
- 部署前：备份该测试机 `server.mjs` 与整个 `data/` 目录到独立带时间戳的备份目录（**不覆盖原备份**）。
- 回滚代码：切回原单文件版 `server.mjs`（或上一个已验收 commit）并重启测试机上的测试服务——B 的 `config.json` 顶层结构未删任何旧键，旧版可直接读取；B 产生的 `.bak` 文件不会影响旧版读取。
- **回滚到旧版的安全提醒（重要）**：回退到旧 `server.mjs` 后 `/ws` 会恢复无鉴权状态——必须确保它只监听 `127.0.0.1` 且 Nginx 公网白名单仍只放行 `/api/pair` 与 `/device`（绝不可在回退期间把 `/` 或 `/ws` 暴露公网）。
- 新旧客户端交叉回滚兼容性：新版 Android 连旧服务端会自动走 V1 分支与 query token 回退；旧 0.2.2 手机连新服务端收到纯 V1 帧。两端任意先回滚一端都不会出现协议解析失败（旧服务端交叉组合建议正式回滚演练时再实测一次）。
- 手机端回滚（未来已升级 APK 后需要回滚时）：**绝不卸载重装**（会丢 token 与无障碍授权），应使用同一 keystore、递增 `versionCode` 的「逻辑回滚包」覆盖安装；APK 签名证据（D-05）未齐前不动真机。

---

## 7. 尚未完成的事项（后续批次 / 待批准）

1. Android Kotlin B 改动的 JDK/Android SDK 编译验证与 JVM `DedupeStore` 单元测试（工具链审批后第一件事）。
2. 真机 APK 签名证据链核对（D-05）与真机现状 50×N 基线补测（用户监督窗口）。
3. 下一阶段任务书顺序须经用户确认后推进：建议下一批做 V1.0 场景 B（Scene Profile 配置系统，纯本地 Node/Web 增量，先在隔离副本实施，可在无 VPS 情况下完成配置/迁移/断连保护测试）或 V0.3 C Relay 本地开发（依赖 D-02 `ws` 选型 R1/R2 拍板与本地 npm 安装审批）。
4. S 系列剩余项（S-04 Nginx 日志脱敏的 VPS 侧执行、S-05 TokenStore、S-11 完整限频等）按对应阶段计划推进；每次触碰正式 VPS、正式凭据、真机安装前必须单独点名申请批准。
