# B 阶段具体文件级施工计划（G0+B 隔离副本实施）

依据：新指令第五节「B 阶段：核心模块化与安全护栏」、第三节 D-01–D-08 决策（重点 D-03、D-04、D-07）、第一节生产保护红线。
施工位置：**仅限隔离副本 `D:/app/2026-12-25-10-01-03/work/phonefloat/`**。
提交计划：本计划随 G0 文档单独 commit；代码、测试、Dockerfile 与文档漂移修复实现后单独一个 **B 阶段代码 commit**；测试运行完毕后补交 **B 阶段测试报告 commit**（不改写历史 commit）。

---

## 一、施工原则与不变量（硬性自检项）

1. **行为等价优先**：先抽取后加固——配置加载后的默认结构、宏 4 内置项、`config.json` 顶层键（`version, devices, macros, settings, apiToken`）、`publicState()` 返回字段（`mode, volume, maxVolume, device, hasDevice, activeDeviceId, devices, pairCode, pairExpiresAt, publicUrl, apiToken, macros, routine`）、WS 消息类型名与 HTTP 路由名全部保持；D-04 明确批准的设备锁定/离线语义差异除外（已在 ADR D-04 与测试计划里逐条解释）。
2. **三后端保留且 `backend` 不被静默替换**：保留 `device`、`adb`、`mock` 三个后端模块。`--adb`（或 `WANT_ADB`）才启用 ADB 探测，默认绝不运行 `adb` 命令。锁定真实手机离线时直接 `OFFLINE`，不降级 ADB/Mock。
3. **旧协议 V1 100% 兼容**：
   - 旧 Android 0.2.2（`hello` 不带 `protocolVersion`）收到的 `cmd` 帧形状与原版一致：`{type:'cmd', id:<数字>, action, dir?/x?/y?/value?/delta?}`（无强制 `parameters` 依赖）。
   - 旧版 `POST /api/pair`（body `{code,name,model,platform}`）成功响应保留 `{ok:true, deviceId, token, name, wsPath}`。
   - 手机旧版发的 `{type:'ack', id, ok, detail}` 照常处理（加上来源设备与当前 socket 校验）。
4. **本地永久零 npm 依赖**：根 `package.json` 不加 `dependencies`/`devDependencies`，所有 `src/*.mjs` 只 `import ... from 'node:...'` 或相对路径 `./xxx.mjs`。用一条测试断言守护（读取 `src/*.mjs` 检查所有 import 说明符都是 `node:` 或 `./`/`../`）。
5. **测试永不触生产**：所有测试服务由测试自己 spawn `server.mjs` 并传 `PORT=0`（OS 分配随机回环端口）、`HOST=127.0.0.1`、全新临时 `DATA_DIR`；测试脚本默认禁止连接 5173。

---

## 二、新增 Node 源文件清单（`src/` 目录）

| 新文件 | 导出接口（ES Module） | 职责与关键规则 |
|---|---|---|
| `src/ws-codec.mjs` | `encodeFrame(opcode, payload = '', fin = true)`<br/>`makeClient(socket, kind, options)`（`options: { maxMessageBytes, onText, onClose, onPong }`）<br/>常量 `MAX_MESSAGE_BYTES_DEFAULT = 64*1024` | 服务端入向帧解析器。规则：① `offset` 游标消费每次收到的 chunk（一次 `feed` 只复制未消费尾部一次，避免每帧 `Buffer.concat` O(n²)）；② 解析头后立即检查声明 `len > maxFrameBytes` → `closeWith(1009, 'too big')` 并 destroy（**不等 payload 到达**）；③ 检查 `RSV (byte0 & 0x70) === 0` 否则 1002；④ 客户端帧 `masked` 必须为 `true` 否则 1002；⑤ opcode 白名单 `0x0/0x1/0x8/0x9/0xa` 否则 1002；二进制业务 `0x2` → 1003；⑥ 控制帧必须 `fin=true` 且 `len <= 125`，close 帧 `len !== 1`（若为 1 → 1002）；⑦ 数据帧分片状态机：`fin=false` 开启消息缓冲 `fragParts` 与 `fragOpcode`（仅限 `0x1`），后续 `0x0` 续传直到 `fin=true` 拼接一次，期间允许 `0x9` ping（回 `0xa` 并刷新 `lastSeen`）/`0xa` pong（刷新 `lastSeen`），若分片未结束收到新非控制数据帧 → 1002；收到 `0x0` 但不在分片中 → 1002；重组总长超 `maxMessageBytes` → 1009；⑧ 任何合法帧收到即更新 `client.lastSeen = Date.now()`；⑨ `send(text)` 做 `socket.writableLength` 高水位检查（>1MB 断开慢消费）与异常保护；`close()` 幂等，关闭事件只触发一次 `onClose(client)`。 |
| `src/config-store.mjs` | `createConfigStore({ dataDir, pairCodeEnv = '' })`<br/>实例方法：`load()`, `get data()`, `get configFile()`, `save(): Promise<boolean>`, `flush(): Promise<void>` | 默认结构 `{version:2, devices:[], macros:[], settings:{publicUrl:''}, apiToken:''}` + `defaultMacros()`（4 个内置宏内容逐字不变）。`load()`：读主文件，JSON 失败尝试 `config.json.bak`；浅合并保留未知字段；补 `apiToken`（若缺生成 `'pf_'+rand(24)`）、`devices` 数组校验、`macros` 数组规则同旧版（缺或非数组或空时按旧逻辑补默认宏以完全兼容 `device-test`）、`settings` 对象校验。`save()`：串行 Promise 队列（`this._queue`）保证顺序；每次写前若已存在主文件先复制为 `config.json.bak`（异步 `fs.promises.copyFile` 容错）；写唯一临时名 `config.json.${process.pid}.${seq}.tmp` 后 `fs.promises.rename`；成功 resolve `true`，失败 `console.warn` 并 resolve `false`（绝不把异常吞成静默成功）。`flush()` 等待队列清空。 |
| `src/audit-log.mjs` | `createAuditLogger({ filePath, maxBytes = 5*1024*1024, maxFiles = 4 })`<br/>方法：`log(kind, detail='', extra={}): Promise<void>`, `flush(): Promise<void>`, `redact(text): string` | 异步串行队列写 `audit.jsonl`（JSON 行，`{ts, kind, detail}`）。启动时用 `statSync` 初始化字节计数器，每次写入按 `Buffer.byteLength` 累加（不每次 `stat`）；超过 `maxBytes`（5MB）时异步轮转：`audit.3.jsonl` 删除（第 4 代最旧轮转备份），`audit.(i).jsonl → audit.(i+1).jsonl` 顺移，`audit.jsonl → audit.1.jsonl`，再开新文件，内存计数归零（只影响自身 `DATA_DIR` 内审计日志副本，不删用户配置/历史设备数据）。写失败设置 30s 退避 `backoffUntil`，退避期间不反复尝试写盘卡事件循环。脱敏：`extra` 过滤键名 `/token|secret|hash|key|ticket|password|paircode/i`；`detail` 清洗 `https?://user:pass@` 的 userinfo、`token=<非空格>`、`pfd_[0-9a-f]+`、`pf_[0-9a-f]+`、`ticket=<非空格>` 后截断 500 字符。 |
| `src/device-registry.mjs` | `createDeviceRegistry({ configStore, sha })`<br/>方法：`addDevice({name, model, platform, tokenHash})`, `findByToken(token)`, `findById(id)`, `rename(id, name)`, `remove(id)`, `touch(id, model?)`, `toPublic(onlineIdSet)` | 直接操作 `configStore.data.devices`（唯一持久权威）。`addDevice` 生成 `'d_'+rand(4)` 时**循环查重**直到不与现有 id 冲突；返回完整记录（含明文生成时的 token 由 pair 流程持有，注册表内部只存 `tokenHash`）。`rename` 截断 24 字（与旧版一致）；`remove` 返回被删项（供断开连接与审计使用）；`toPublic` 输出 `{id, name, online, model, lastSeen}` 与旧版完全一致。 |
| `src/state-manager.mjs` | `createStateManager({ configStore, getPairing, getRoutine, getMacroList, getDeviceStates })`<br/>方法：`buildPublicState({ mode, volume, maxVolume, deviceName, activeDeviceId })`, `deviceVolumeMap` 读写辅助 | 集中生成 `publicState()`（含全部原有字段）。按设备维护音量表 `volumes: Map<deviceId, {volume, maxVolume}>`：非当前目标设备的 `hello`/`volume` 只写自己的 Map 条目，不覆盖当前展示音量。提供 `applyDeviceVolume(deviceId, volume, maxVolume, isCurrentTarget)` 返回是否改变了展示音量。 |
| `src/protocol-v1.mjs` | `normalizeCmdV1(raw, maxVolume = 15)`<br/>`buildV1CmdFrame(cmd, numericId)`<br/>`parseV1Ack(msg)` | 等价抽取原 `normalizeCmd`（`swipe` up/down、`tap` x/y、`back`、`home`、`volume` ±1、`setVolume` clamp、`mute` → `setVolume 0`），**仅修两个明确 bug**：`x`/`y` 为合法数字 `0` 时保留 `0`（`Number.isFinite(n) ? n : default`）；`setVolume` 上限由调用方传入**目标设备的 `maxVolume`**（不传默认 15 兼容原行为）。`buildV1CmdFrame` 返回 `{ type: 'cmd', id: numericId, ...cmd }`（纯 V1 形状，供旧手机与旧测试使用）。`parseV1Ack` 返回 `{ok: Boolean(msg.ok), detail: String(msg.detail \|\| '')}`。 |
| `src/protocol-v2.mjs` | 常量 `EXECUTION_STATUSES = Object.freeze(['CREATED','SENT','RECEIVED','EXECUTED','FAILED','EXPIRED','UNKNOWN'])`<br/>`NON_IDEMPOTENT_ACTIONS` / `isNonIdempotent(action)`<br/>`buildV2CmdFields({...})`<br/>`supportsV2(client)`<br/>`normalizeAckToExecutionStatus(msg)`<br/>`makeResult({...})` | V2 信封构造函数：`buildV2CmdFields` 产出 `protocolVersion: 2, clientVersion, deviceId, sessionId, commandId, sequence, timestamp, expiresAt, action, parameters` **全部 11 个必需字段**（`expiresAt = timestamp + ttlMs`，默认 `ttlMs` 随 `timeoutMs` 如 4000ms）。下发给 V2 设备的帧为 `{ type:'cmd', id:numericId, ...v2Fields, ...flattenedLegacy }`（平铺参数保持兼容，V2 字段全齐）；发给 V1 设备只用 `buildV1CmdFrame`。<br/>`supportsV2(client)`：客户端 `hello` 里 `msg.protocolVersion === 2` 时把 `client.protocolVersion = 2` 并生成/更新 `client.sessionId`（若 `welcome` 未下发前可用客户端连接的 `sessionId`，服务端为每个 `/device` 连接生成 UUID `sessionId` 放入 `welcome` 消息——旧 APK 忽略 `welcome` 新增字段，新 V2 客户端可从 `welcome` 读取；服务端 pending 同时记录下发时 `client.sessionId` 并校验 ACK `sessionId` 若提供）。<br/>状态映射：手机回 `executionStatus` 为合法枚举时采用（`RECEIVED` 由 CommandManager 视为中间态不结束 pending）；未带 `executionStatus` 的旧客户端按 `msg.ok ? 'EXECUTED' : 'FAILED'` 推导。`makeResult` 统一生成 `{ok, executionStatus, errorCode?, status?, detail, commandId?}`。 |
| `src/command-manager.mjs` | `createCommandManager({ sendToClient, getRoute, audit, defaultTimeoutMs = 4000 })`<br/>方法：`execute({ rawAction, payload, source, targetDeviceId, timeoutMs }): Promise<result>`, `handleDeviceAck(client, msg): boolean`, `failClientPending(client, info): void`, `hasPending(): boolean`, `pendingCount(): number` | 取代原 `pending` Map 与 `requestDevice`：<br/>① 内部为每次执行生成 `commandId = crypto.randomUUID()`（若调用方传了合法 `commandId` 且在途不重复则用之），自增 `numericId` 同时保留。<br/>② 路由解析：`getRoute(targetDeviceId)` 返回 `{ kind: 'device', deviceId, client }` 或 `{ kind: 'offline', deviceId }` 或 `{ kind: 'adb' }` 或 `{ kind: 'mock' }`。`kind === 'offline'` 立即返回 `OFFLINE` 结果（不建 timer、不发帧、不进后端 mock/adb）。<br/>③ 发往 `device`：`pending` 存 `{ commandId, numericId, deviceId, client, sessionId, cmd, startedAt, expiresAt, state:'SENT', resolve, timer }`，建立 `byCommandId` 与 `byNumericId` 两个索引 Map；`sendToClient(client, frame)` 发送失败时清理 pending 并返回 `OFFLINE`/`UNKNOWN`（若还没写入 socket 则未投递为 `OFFLINE`/`FAILED`，已发出则按未知处理，本实现 `socket.write` 同步入队成功后状态标 `SENT`）。<br/>④ `handleDeviceAck(client, msg)`：先按 `msg.commandId`（若有）或 `msg.id` 查 pending；找不到返回 false（迟到/未知 ack 忽略）；找到后**核对 `p.deviceId === client.deviceId && p.client === client`**，不符则 `audit('ack.rejected_source', ...)` 并返回 false（**不 resolve、不删除 pending**，让真正来源还能回 ack！）。核对 `sessionId`（若 msg 提供且与 `p.sessionId` 不同则拒绝）与 `commandId`（若 p 为 V2 且 msg 带 `commandId` 不等则拒绝）。若状态为中间态 `RECEIVED` 则更新状态但继续等终态；终态 `EXECUTED/FAILED/EXPIRED` 或 V1 `ok` 解析 → 清 timer、删双索引、resolve 结果。<br/>⑤ 超时回调：`p.state === 'SENT'` 一律 resolve `{ ok:false, executionStatus:'UNKNOWN', status:'UNKNOWN', errorCode:'ACK_TIMEOUT', detail:'设备响应超时，结果未知（未自动重发）' }` 并清 pending。**绝不重发**。<br/>⑥ `failClientPending(client, {reason})`：只清理 `p.client === client`（精确 socket 引用匹配，绝不误杀新连接）的 pending 并 resolve `UNKNOWN`（已投递断连）。<br/>⑦ 外层同时支持非 device 后端（`mock`/`adb`）同步/异步结果包装为 `executionStatus:'EXECUTED'|'FAILED'`（mock 加 `simulated:true`）。 |
| `src/mock-backend.mjs` | `createMockBackend()`<br/>方法：`execute(cmd)`, `getState()` | 独立维护 mock 音量 `volume`/`maxVolume`（初始 8/15），`setVolume`/`volume` 更新它并返回 `{ok:true, detail:'mock', simulated:true}`，其余动作返回 `{ok:true, detail:'mock', simulated:true}`。Mock 状态与真实设备展示音量隔离（在初始无锁定目标演示模式下 `publicState` 音量用 mock 音量）。 |
| `src/adb-backend.mjs` | `createAdbBackend({ adbPath = 'adb', wantAdb = false })`<br/>方法：`state`（原 `adbState` 同形对象）、`refreshAdb()`, `execute(cmd)`（对应原 `runAdbAction`） | 从原 `server.mjs:229-281` 原样抽取 `adbExec`（`execFile` 带 timeout 与 `windowsHide`）、`refreshAdb`（`spawnSync` version/devices/wm size/getprop/音量读取）与 `runAdbAction` 逻辑。仅 `wantAdb === true` 时 `refreshAdb` 执行探测，默认完全不调用外部进程。`execute` 返回 `{ok, detail}`，由 CommandManager 补 `executionStatus`。 |
| `src/device-backend.mjs` | `createDeviceBackend({ deviceClients, normalizeForTarget })`<br/>方法：`sendCommand(client, cmd, numericId, v2Meta)`, `handleHello(client, msg, hooks)` | 封装向设备 socket 发帧逻辑：按 `client.protocolVersion === 2` 决定发 V2 组合帧还是纯 V1 帧。处理设备 `hello`/`volume`：提取 `volume/maxVolume` 交给 `state-manager` 按当前是否目标设备更新；提取 `clientVersion`/`capabilities` 存到 `client` 上。 |
| `src/connection-manager.mjs` | `createConnectionManager({ deviceRegistry, stateManager, adbBackend, mockBackend, callbacks })`<br/>方法：<br/>- `deviceClients`（`Map<deviceId, client>`）、`browserClients`（`Set`）<br/>- `addDeviceSocket(deviceId, client)` → 返回 `{ replacedOld }`<br/>- `removeDeviceSocket(client)`<br/>- `selectDevice(id)` → boolean<br/>- `resolveRoute(targetDeviceId?)` → `{kind, deviceId?, client?}`<br/>- `getStatusSnapshot()`（`mode/volume/maxVolume/device/deviceId`）<br/>- `get lockedDeviceId()` / `get activeDeviceId()` | 实现 D-04 与 G-2 修复：<br/>- `addDeviceSocket`：若已有同 deviceId 旧 client：先**同步**从 `deviceClients` 中确认替换关系并主动调用 `callbacks.onClientReplaced(oldClient)`（内部 `commandManager.failClientPending(oldClient)` + 从 `browserClients`/`deviceClients` 无残留清理 + `oldClient.close()`），保证旧 socket 的 pending 立即被精确清理而**不会误清新 client 刚注册的 pending**（因为 `failClientPending` 按 `client` 引用过滤）。<br/>- 新设备上线**不抢占**：若 `lockedDeviceId === null` 且当前 `activeDeviceId === null` → 设 `activeDeviceId = deviceId`；若 `lockedDeviceId === deviceId`（锁定手机重连）→ `activeDeviceId = deviceId`；否则保持现有 `activeDeviceId`/`lockedDeviceId` 不变。<br/>- `selectDevice(id)`：仅 `deviceClients.has(id)` 时生效 → `activeDeviceId = id`、`lockedDeviceId = id`（返回 true 并触发 `stopAuto` 与广播回调）；不在线返回 false。<br/>- `removeDeviceSocket(client)`：只当 `deviceClients.get(client.deviceId) === client` 才从 Map 删除该 id（旧 socket 迟到 close 不会删掉新连接！）；**只**调 `commandManager.failClientPending(client)` 清该 socket 自己的 pending；若断开的是当前展示 `activeDeviceId` → 设 `activeDeviceId = null`（但**保留 `lockedDeviceId`**）；若断开的不是当前展示设备 → 不动 `activeDeviceId`；按原行为若 `auto.running` 且断开的是活跃目标（或沿用原任何目标断开）停止自动浏览（保持 `stopAuto('设备断开')` 行为一致）。<br/>- `resolveRoute(targetDeviceId)`：目标 id = `targetDeviceId || lockedDeviceId || activeDeviceId`；若存在目标 id → 查 `deviceClients.get(id)`，存在且未 closed 返回 `{kind:'device', deviceId:id, client}`，否则返回 `{kind:'offline', deviceId:id}`（**绝不回退 mock/adb**）；若没有任何目标 id（初始未选机）：`adbBackend.state.enabled && adbBackend.state.ok` → `{kind:'adb'}`，否则 `{kind:'mock'}`。 |

---

## 三、修改 `server.mjs` 与前端文件清单

### 3.1 `server.mjs` 变薄入口（重写为薄编排文件，约 180–260 行；业务逻辑移入 `src/shared-controller.mjs` 与上述模块）

为保持模块职责清晰与文件可审查，HTTP 路由与 WS 消息分发放在 `src/shared-controller.mjs`（门面，约 500 行），`server.mjs` 仅做：
- 解析环境变量：`PORT`（默认 5173，支持 `0`）、`HOST`（默认 `127.0.0.1`）、`DATA_DIR`、`PAIR_CODE`、`DEVICE_HOST`（默认空=关闭）、`DEVICE_PORT`（默认 0）、`TRUST_PROXY`（`1`/`true` 时采信 `X-Real-IP`）、`WS_MAX_MESSAGE_BYTES`（默认 65536）、`PF_TEST_INSTANCE_ID`（仅用于测试核验子进程身份，不影响业务逻辑）、`--adb` / `ADB_PATH`。
- **设备面绑定前置强校验（D-07）**：若 `DEVICE_HOST` 非空，调用校验函数检查合法 IPv4、非 `0.0.0.0`、属于本机网卡私有 IP（或 `127.0.0.1` 测试回环）；不合法则 `console.error(...)` 并 `process.exit(1)` **拒绝启动**。
- 调 `createSharedController(options)` → `await controller.start()` 启动管理监听器（及可选设备监听器）。
- 启动成功后 stdout 输出一行机器可读就绪标识：`PF_READY {"port":<实际端口>,"devicePort":<设备端口或null>,"instanceId":<测试传入的标识或null>}`，随后输出原有 6 行人可读启动横幅（保持运维友好）。
- 注册 `SIGINT`/`SIGTERM`：停止接收新连接、关闭 WS 与 HTTP server（带超时强制退出保护），清理后退出。

### 3.2 `src/shared-controller.mjs`（统一门面，负责 HTTP/WS 路由、宏与自动浏览逻辑迁移）

完整承接原 `server.mjs` 以下逻辑（**业务行为等价，只调上面模块**）：
- **WS upgrade 分发**：
  - 通用外层 `try { ... } catch` 包裹，`new URL` 失败 → `400` 后销毁 socket。
  - 设备面监听器（`plane === 'device'`）：pathname 不是 `/device`（upgrade 非 `/device`）→ 直接返回 `HTTP/1.1 403 Forbidden` 并销毁 socket（`/ws` 永远不可能在设备口升级！）。
  - `/ws`：
    1. **Origin 检查**：若 `req.headers.origin` 存在 → 解析 `Origin` URL 的 `host`（含端口）必须与 `req.headers.host` 完全一致，否则返回 HTTP `403` 并 `socket.destroy()`。
    2. **凭据检查**：满足其一即通过——① `Authorization: Bearer <token>` 或 `x-api-token` 头与当前 `apiToken` `timingSafeEqual` 相等；② query `ticket` 命中一次性 ticket 存储（校验存在、未过期（30s）、socket 对端为回环地址，校验通过**立即从 Map 删除消费**，`ticket` 用完即废）。两者都无 → 返回 HTTP `401` 并销毁 socket（在 `acceptUpgrade` 之前用 `writeHttpErrorAndClose(socket, status, msg)` 写标准 HTTP 响应头，绝不先 101 再关）。
    3. 通过后 `acceptUpgrade` → `makeClient(socket, 'browser', ...)` 加入 `browserClients`，记录 `client.lastSeen`，挂 `close`/`error`/`end` 清理（幂等只移出一次）。
  - `/device`：token 取值**优先 `Authorization: Bearer` / `x-api-token`（设备 token 不用 apiToken 混淆，单独取 Bearer）**，为空再取 query `token`（兼容旧 APK 与模拟器）；查 `deviceRegistry.findByToken(token)`，不存在 → `HTTP/1.1 401 Unauthorized` 关闭（行为与原版一致）。通过后 `acceptUpgrade` → 生成 `client.sessionId = crypto.randomUUID()` → `connectionManager.addDeviceSocket` → 发送 `{type:'welcome', deviceId, name, volume, maxVolume, sessionId}`（新增 `sessionId` 字段旧 APK 忽略）→ `save()` 持久化 `lastSeen` → 广播 `state` 与上线日志。设备口连入时 `client.connectedVia = 'lan-listener'`，管理口连入标 `'management-listener'`（预留路径标识，不影响行为）。
- **HTTP 请求分发**（统一外层 `try/catch`）：
  - `new URL(req.url || '/', ...)` 包 try/catch，异常返回 `400 {ok:false, detail:'非法请求地址'}`。
  - `GET /health`：
    - 管理面：返回原字段 `{ ok:true, mode, device, volume, maxVolume, devicesOnline }` 并附 `instanceId`（仅当设置了 `PF_TEST_INSTANCE_ID` 时附加该键，正常生产为空不加，避免给外部泄露测试细节——更简洁：测试直接核对 stdout `PF_READY` 的端口且通过临时 `DATA_DIR` 的 `apiToken` 鉴权，连上错了 `apiToken` 立刻 401，双重防串台已足够，不必在 `/health` 加字段！决定：**不在 `/health` 加测试字段**，保持 `/health` 纯净；测试靠 `PORT=0` 绑定专属端口 + 用该实例临时 `config.json` 的 token 鉴权，不可能串到别的实例）。设备面：`{ ok:true }`（不含设备名/音量/在线数）。
  - `POST /api/pair`（管理面和设备面都允许）：
    - body 解析失败 400；IP 限速改为 `Map<ipKey, {fails, resetAt}>`（每 IP 60s 最多失败 8 次，成功清该 IP 计数；取 IP 规则：仅 `TRUST_PROXY` 为真时用 `X-Real-IP` 第一个有效值，否则 `req.socket.remoteAddress`）。`PAIR_CODE` 固定环境码验证逻辑同原 `pairValid`（仅测试用）。码错误返回 403 并记审计（IP 维度过期清理防 Map 无限膨胀）。
    - 配对成功：生成 `token = 'pfd_' + rand(24)`、`tokenHash = sha(token)`，**先在 `deviceRegistry.addDevice` 加入内存并 `await configStore.save()`**：
      - 若 `save()` 返回 false：**立即从 `config.devices` 移除刚加的这条设备**（回滚内存），写审计 `pair.persist_failed`，返回 **HTTP 500 `{ok:false, detail:'服务端配置写入失败'}`**，**不返回 token、不轮换配对码**。
      - 若 `save()` 成功：调 `rotatePairCode()`、广播 `state`、写审计 `pair.ok/pair.device`（IP 用上述取法，不记完整码），返回 200 `{ ok:true, deviceId, token, name, wsPath }`（字段与原版完全一致）。
  - **新增 `POST /api/ws-ticket`**（路由位置：放在 `/api/` 通用 `checkApiToken` 拦截**之前**单独判断，内部自己决定鉴权方式）：
    - 仅允许 `POST`（其它方法 405）。
    - 允许条件 A：`checkApiToken` 通过（用 `x-api-token` 或 `Authorization: Bearer` 携带 apiToken——测试 helper 与原生桌面后端用此方式；**支持 body 传 `token` 吗**？HTTP POST 带 JSON body 在浏览器跨站时会触发 preflight，不过我们也不允许 body token 通过非回环判断，保持只查 header 最干净：仅认 `x-api-token` 或 Bearer header，不认 body token，降低 CSRF 面！注意原 `checkApiToken` 支持 `bodyToken` 给 `/api/command` 兼容保留在原函数不动，`/api/ws-ticket` 调用时只传 header 不走 bodyToken）。
    - 允许条件 B（本机浏览器同源引导）：请求对端 socket 为 loopback（`127.x`/`::1`/`::ffff:127.x`）且请求头 `sec-fetch-site` **不是** `'cross-site'`（若存在则必须为 `'same-origin'` 或 `'none'`）且（若 `origin` 头存在则其 `host === req.headers.host`，若 `origin` 不存在则 `sec-fetch-site` 必须为 `'same-origin'`）。这样真实浏览器同源 `fetch('/api/ws-ticket', {method:'POST'})` 顺利拿到 ticket，外部恶意网站跨站请求（`Sec-Fetch-Site: cross-site` 且 `Origin: https://evil`）被 403 拦截。
    - 通过后生成 `ticket = crypto.randomBytes(24).toString('base64url')` 存 `tickets Map<ticket, expiresAt>`（定时顺带清理过期项，TTL 30s），响应 `200 { ok:true, ticket, expiresAt }`。**响应不带任何 `Access-Control-Allow-Origin` 头**（跨站即使侥幸发出请求也读不到响应内容）。
  - `/api/` 其余路径：保持原 `checkApiToken`（`x-api-token` / Bearer / body token 兼容）401 拦截与全部原路由（`/api/status`、`/api/command`、`/api/macros`、`/api/macros/run`、`/api/auto`、`/api/token/rotate`）业务逻辑不变。
    - 例外微调：`/api/command` 调用 `commandManager.execute` 后直接 `await audit('api.command', ...)` 再返回 JSON（保证测试读完响应后审计文件已落盘），响应在原 `{ok, action, detail}` 基础上附 `executionStatus` 与失败时的 `errorCode`/`status`（不删旧键）。
    - 设备面监听器在 HTTP 路由最前面判断：`plane === 'device'` 时只允许 `POST /api/pair` 和 `GET /health`，其余 HTTP 请求一律 `403 {ok:false, detail:'设备面不开放管理接口'}`（**在 `/api/` 鉴权之前判断**，带正确 apiToken 也 403）。
  - 静态文件服务：保留原 `path.normalize` 与 `WEB_DIR` 防穿越检查；`decodeURIComponent` 包 try/catch（非法编码 → 400 纯文本）；保留 `MIME` 与 `cache-control: no-store`。
- **WebSocket 消息处理**：
  - 浏览器客户端 `handleBrowserMessage`：完整保留原 18 种业务消息与 `ping`（`hello`、`cmd`、`selectDevice`、`renameDevice`、`forgetDevice`、`newPairCode`、`rotateApiToken`、`setPublicUrl`、`runAuto`、`stopAuto`、`saveMacro`、`duplicateMacro`、`moveMacro`、`deleteMacro`、`runMacro`、`ping`）。仅内部改为调 `commandManager.execute` / `connectionManager` / `configStore`：
    - `cmd`：从 `msg.commandId`（可选）与 `msg.action` 调 `execute`，回 `{type:'ack', action, ok, detail, commandId: result.commandId, executionStatus: result.executionStatus}` 及 `result.errorCode`（若有）。`action` 键保留（`device-test` 按 `m.action==='swipe'` 匹配）。
    - `setPublicUrl`：按 S-13/S-09 增强——若解析 URL 失败或 `username`/`password` 非空 → 报错日志并拒绝；非回环、非公网外？规则为「非公网内网与回环允许 http，其余公网地址强制 https」（私网判断 `localhost`/`127.*`/`10.*`/`192.168.*`/`172.16-31.*`/`[::1]`）。成功保存照旧 `save()` + 广播 + 日志（日志里的 URL 经脱敏）。
  - 设备客户端 `handleDeviceMessage(client, msg)`：
    - `hello`：更新该设备的 per-device 状态（型号、音量、maxVolume），`msg.protocolVersion === 2` 则 `client.protocolVersion = 2` 并保存 `clientVersion`/`capabilities`；调 `configStore.save()`（保留持久化行为）+ 广播 `state` + 上线就绪日志。**若 `client.deviceId` 不是当前展示目标设备，不覆盖全局展示音量**（R-1 修复）。
    - `volume`：同理按 `client.deviceId` 更新对应设备缓存；若它是当前展示目标（或当前处于无设备选择的 mock 初始态不适用）才更新 `phone.volume` 展示值并广播 `state`。
    - `ack`：只调 `commandManager.handleDeviceAck(client, msg)`，不直接操作 `pending`。
    - `pong`：忽略（`ws-codec` 已刷新 `lastSeen`）。
- **宏与自动浏览**（迁入 `shared-controller.mjs` 内部方法或保留为私有函数，代码逻辑从 `:335-415` 等价迁移）：
  - `startAuto` / `stopAuto` / `runMacroById` / `sanitizeMacro` / `defaultMacros` 原参数规则与日志文本保留（`宏完成：${macro.name}`、`自动浏览...`、`点赞位 x:0.93 y:0.63` 等测试断言依赖的字符串全部不变）。
  - `runMacroById` 每步调 `executeActionViaCommandManager`（即 `commandManager.execute`）并捕获结果；步骤失败日志文字保持 `宏「name」第 i 步失败：...` 不变（`device-test` 全成功断言不受影响；B 不改宏失败是否继续的语义以免偏离行为等价原则，把 `stopOnError`/取消改进明确列入后续 Action Engine 阶段）。
- **心跳**：
  - 设备连接：沿用每 15s 给 `deviceClients` 发 JSON `{type:'ping'}`，`now - c.lastSeen > 45000` 关闭（与原版一致，兼容 `sim-phone`/`ui-v2-test` 的 JSON `ping→pong` 逻辑与 OkHttp 20s ping）。
  - 浏览器连接 `/ws`：新增每 15s 发**协议层 ping 帧 `0x9`**（`c.ping()`），`now - c.lastSeen > 45000` 关闭；`ws-codec` 收到 pong `0xa` 刷新 `lastSeen`。后台 Chrome 标签页原生协议栈自动回 pong，不误踢后台页面。所有 `setInterval` `.unref()` 且退出时可 `clearInterval`。

### 3.3 前端文件修改（最小差异，不改 DOM id 与经典交互）

| 文件 | 修改内容 | 不改的内容 |
|---|---|---|
| `web/app.js` | 1. `connect()` 建 WS 前改为 `fetch('/api/ws-ticket', { method:'POST' }).then(r=>r.ok?r.json():Promise.reject(...)).then(d => openSocket(d.ticket)).catch(() => scheduleReconnect())`；`openSocket(ticket)` 用 `new WebSocket(proto + '://' + location.host + '/ws?ticket=' + encodeURIComponent(ticket))`；若 `location.protocol === 'file:'` 或 `!location.host` 走原离线分支不变；保留原 2500ms 重连与 `ws.onopen` 发 `hello` 逻辑（读原代码精确匹配上下文改，不重排其它函数）。2. `handleServer` 的 `ack` 处理：保留 `if (msg.type === 'ack' && !msg.ok)` 记日志和 toast 的结构；若 `msg.executionStatus === 'UNKNOWN'` toast 文案用「结果未知：手机可能已执行，请确认后再操作（未自动重发）」；其它失败保留 `msg.detail \|\| '指令执行失败'`（不碰 `smoke.mjs` 依赖的 `上滑`/`返回` 日志文字）。 | 所有 DOM id、`togglePause`/`stepTo`/`sendSwipe`/`setVolume` 现有函数签名与行为（B 不改演示语义）、PiP 逻辑、`window.PF` 字段、`smoke.mjs` 依赖日志文本 |
| `web/office.js` | 1. `renderPairQr` 缓存键由 `qrLastCode`（只存 `pairCode`）改为 `pairLastKey = pairCode + '|' + publicUrl`（对应修改 `let qrLastCode = ''` 与判断赋值行），修 `publicUrl` 变化二维码不刷新 bug。2. `:402` `publicUrlHint` 文本改为：`'手机 App 的服务器地址填这个；公网入口严禁把 / 或 /ws 反代出去——Nginx/隧道只放行 POST /api/pair 和 /device（检查 deploy/nginx-phonefloat.conf 白名单）'`；`setPublicUrl` 成功后若公网地址提示该行已含白名单检查清单。 | `#pairCode`、`#simplePairCode`、`[data-quick]`、`#apiToken` 等全部 id 与现有消息类型 |
| `web/index.html` | `:327` 附近把宽泛的“反向隧道指向本服务”提示改为明确警示“公网只放行 POST /api/pair 和 /device，严禁反代 / 或 /ws”（读真实原文精确替换）。 | 页面结构、全部 96 个 id、脚本加载顺序 |

---

## 四、Android 源码修改计划（仅隔离副本源码；编译/真机验证 BLOCKED）

**环境约束重申**：本机无 JDK/Gradle/Android SDK（约束 10 禁止擅装大型工具链），以下 Kotlin 改动只做源码编写 + Python XML 解析与括号配对静态检查，**状态标「源码已完成 / 编译与真机验证 BLOCKED」**，绝不写“已验证可编译”。

1. **新增 `android/app/src/main/java/com/phonefloat/remote/DedupeStore.kt`**：
   - 类 `DedupeStore(private val context: Context, private val maxEntries: Int = 256, private val ttlMs: Long = 10 * 60 * 1000L)`。
   - 内部 `data class Entry(val ok: Boolean, val detail: String, val executionStatus: String, val expiresAtElapsed: Long)`；`LinkedHashMap<String, Entry>(16, 0.75f, true)`（access-order）+ `private val lock = Any()`；另加 `inFlight: MutableMap<String, MutableList<(Entry) -> Unit>>` 支持同 `commandId` 并发合并回调（不重复执行）。
   - 方法：`@Synchronized fun getCompleted(commandId: String): Entry?`（过期淘汰）；`fun beginOrJoin(commandId: String, execute: (onDone: (Entry) -> Unit) -> Unit): Entry?`（若已完成立即返回缓存 Entry；若已在 inFlight 则把回调 append 进列表并返回 null；否则登记新 inFlight 并执行 `execute` 闭包，闭包完成时回调 `complete(commandId, entry)`）；`@Synchronized fun complete(...)`（移入 LRU、持久化、清 inFlight 并逐个回调所有等待者）。
   - 持久化到 `File(context.filesDir, "pf_dedupe.json")`：只写未过期完成项（上限 `maxEntries`），JSON 数组 `{commandId, ok, detail, executionStatus, savedWallMs}`，保存时写 `.tmp` 再 `renameTo`；读取时忽略超 TTL 项。所有 IO 用 try/catch 包裹，磁盘失败不影响内存去重。TTL 判断使用**墙上时钟持久化时间 + 内存单调时间辅助**，重读时按 `System.currentTimeMillis() - savedWallMs < ttlMs` 过滤，保证重启动后 TTL 大致正确。

2. **修改 `android/app/src/main/java/com/phonefloat/remote/PhoneConnectionService.kt`**（保留 `execute()` 各动作执行分支原样）：
   - `onCreate` 初始化 `dedupe = DedupeStore(this)`；`prefs` 同前。
   - `connect()`：
     - 读 `base` 与 `token`（明文存储迁移留给 F/U4a `TokenStore`，B 不扩大改动面，但在代码注释说明）；若空走原提示。
     - 新增成员 `private var triedHeaderAuth = false` 与 `private var authRejected = false`（`startPair` 配对成功后由新 intent 重设或 `connect()` 每次 `serverUrl/token` 变化时重置——简单处理：`onStartCommand` 中若 `token` 非空则重置 `triedHeaderAuth = false`？不行，重连也会调 `onStartCommand` 把标志清掉导致每次断网都多发一次 query。改为在 prefs 读取当前 token 字符串缓存 `lastAttemptedToken`：仅当 token 改变或首次启动时 `triedHeaderAuth = false`。逻辑清晰无状态错乱！）。
     - WS URL：`useQueryToken = triedHeaderAuth`；若为 false 则 URL 为 `$baseWs/device` 并在 `Request.Builder().url(wsUrl).header("Authorization", "Bearer $token")`；若为 true 则 URL 为 `$baseWs/device?token=${Uri.encode(token)}`（不带 Authorization 或同时带均可——带 query 兼容老服务端）。
     - `onFailure(webSocket, t, response)`：
       - `if (gen != generation) return`；
       - 若 `response?.code == 401` 且 `!useQueryToken`（即刚用纯 header 失败）：置 `triedHeaderAuth = true`，立即 `scheduleReconnect("auth header fallback")`（把 `scheduleReconnect` 首次延迟缩短为 300ms 当 reason 为内部快速回退时——新增可选参数 `fast: Boolean = false`，默认调用不变）。
       - 若 `response?.code == 401`（已经是回退尝试仍 401，或无 token 401）→ `handler.removeCallbacks(reconnectTask)`、`prefs.edit().remove("token").apply()`（清失效 token，保留 `serverUrl` 方便重扫）、`postNotification("授权已失效或已被撤销，请重新扫码配对")`、`stopped = true`、`try { ws?.close(1000, "unauthorized") }`，**不再 scheduleReconnect**。
       - 其它网络异常 → 原 `scheduleReconnect(t.message ?: "网络错误")`（保留原线性退避 `minOf(30000L, 3000L * attempts)`？新指令 B 没强制改退避算法，E 阶段做指数+jitter；B 保留原线性退避以免非预期改变行为，只加 `fast` 回退分支与 401 停止保护，并检查 `prefs.getString("token","")` 为空时直接 return 不重连）。
   - `sendHello(webSocket)`：原 JSON 字段（`type, model, android, platform, volume, maxVolume`）全部保留，追加 `.put("protocolVersion", 2).put("clientVersion", "0.3.0-b-isolated").put("capabilities", JSONArray().put("dedupe").put("executionStatus").put("bearerAuth"))`（旧服务端只读 `volume/maxVolume/model` 多余字段忽略）。
   - `handleMessage`：保留 `"ping"`、`"error"` 分支；增强 `"error"`：若 `msg.optString("detail") == "device_removed"` → 清本地 `token`（`prefs.edit().remove("token").apply()`）、`stopped = true`、关闭 ws、更新通知 `"已被电脑端解除配对，请重新扫码"`（不触发重连，因为 `onClosed` 里 `scheduleReconnect` 会检查 `stopped` 和 token 非空）。`welcome` 分支可选存 `sessionId`（`prefs` 或成员变量，不影响逻辑）。
   - `cmd` 分支：`handler.post { execute(webSocket, msg, gen) }` 外层处理 V2 元数据（放在 `execute` 包装器内，原 `execute` 改名为 `executeDeviceAction` 保持函数体几乎原封不动，只把内部 `ack(...)` 调用通过回调参数收集结果以便统一缓存与附加 V2 字段——为最小侵入，用局部 `var lastAckResult` 或包装 `respond` 回调）：
     - 提取 `commandId = msg.optString("commandId", "")`、`id = msg.opt("id")`、`expiresAt = msg.optLong("expiresAt", 0L)`、`timestamp = msg.optLong("timestamp", 0L)`。
     - **单调时钟 TTL 计算（防时钟偏差）**：若 `expiresAt > 0 && timestamp > 0` 则 `budgetMs = (expiresAt - timestamp).coerceIn(0L, 60000L)`，否则若 `expiresAt > 0` 则 `budgetMs = 4000L`；本地到期单调时刻 `deadlineElapsed = SystemClock.elapsedRealtime() + budgetMs`（入队到执行经过的时间也计入：用消息首次收到时刻算 deadline，post 到 Handler 后执行前再比一次 `SystemClock.elapsedRealtime() > deadlineElapsed`，若已过 → 直接回 `ack(... ok=false, executionStatus="EXPIRED", detail="指令已过期未执行")` 不执行动作！）。
     - **去重**：`commandId.isNotEmpty()` 时走 `dedupe.beginOrJoin(commandId)`：命中完成缓存则直接按缓存的 `ok/detail/executionStatus` 重发 ACK（附原数字 `id` 让当前请求方也能匹配！——注意：同一 `commandId` 重发时 `numericId` 可能变了，缓存 ACK 时重发用的 `id` 应该用**本次收到消息的 `msg.opt("id")`** 而缓存只存业务结果 `ok/detail/executionStatus`！这样 V1 数字匹配和 V2 commandId 匹配都能对上，非常严谨！）；执行完成回调里组装 ACK JSON 发送并 `dedupe.complete`。
     - `commandId` 为空（纯 V1 `cmd`）→ 直接调 `executeDeviceAction` 走原 `ack(webSocket, id, ok, detail)`（不带多余字段或只带可选 `executionStatus`，保持原样最稳：纯 V1 就回纯 V1 ack）。
     - 扩展 `ack()` 重载或增加可选默认参数 `executionStatus: String? = null, commandId: String? = null`：基础 `.put("type","ack").put("id", id ?: JSONObject.NULL).put("ok", ok).put("detail", detail)`，非空时再 `.put("executionStatus", ...)` 与 `.put("commandId", ...)`（不打印 token）。
   - 音量调节成功后仍发 `{type:'volume', ...}`（服务端用它更新音量），再发带 `EXECUTED` 的 ack；服务端在收到 `volume` 事件已更新音量，ack ok 再确认一次同值幂等无冲突。

3. **修改 `android/app/src/main/java/com/phonefloat/remote/MainActivity.kt`**：
   - import `android.app.AlertDialog`（framework，项目主题 `@android:style/Theme.Material.Light.NoActionBar` 直接支持，无 AndroidX）；import `java.util.concurrent.TimeUnit`。
   - 成员 `private val pairHttpClient by lazy { OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build() }` 与 `@Volatile private var pairingInProgress = false`。
   - `applyPairPayload(uri)`（`:141-149`）：保留取 `server`、`code` 非空检查与填入 `serverEt`/`codeEt`；**删除直接调用的 `toast("已读录取配对信息，正在配对…")` + `startPair()`**，改为调用新方法 `confirmPairPayload(server, code)`：
     - 读取当前已绑定地址 `oldServer = prefs.getString("serverUrl", "").orEmpty()`；
     - 弹 `AlertDialog.Builder(this)`：标题「确认配对授权」，消息包含「即将把这台手机连接到服务器：\n$server\n\n设备名称：${nameEt.text...}」；若 `oldServer.isNotEmpty() && oldServer != server` 追加 `\n\n⚠️ 注意：本机当前已绑定到另一台服务器（$oldServer），继续将覆盖现有绑定！请确认二维码来源可信。`；正按钮「确认配对并连接」→ `startPair()`；负按钮「取消」→ 清空 `codeEt` 并 `toast("已取消配对")`；`setCancelable(true)`。把 `AlertDialog` 引用记录并在 `onDestroy` dismiss 防 Activity 销毁窗口泄漏。
   - `startPair()` 防重入与共享 client：进入时 `if (pairingInProgress) return`，校验通过后 `pairingInProgress = true`；把 `OkHttpClient().newCall(req).execute()` 换成 `pairHttpClient.newCall(req).execute()`，并在 `use` 返回后及 `catch` 的 `runOnUiThread` 中复位 `pairingInProgress = false`（确保所有分支都复位）。
   - 其余按钮、布局文字、SharedPreferences 键名、`startPair` body 字段与响应 `getString("token")`/`getString("deviceId")` 完全不变。

4. `AndroidManifest.xml`：**B 阶段零修改**（B 的配对确认弹窗不需要新权限；`ACCESS_NETWORK_STATE` 和 `DedupeStore` 也不需要任何权限，`DedupeStore` 写 `filesDir` 应用私有目录无需权限）。因此原 APK 清单权限完全不变，Android 13 受限设置路径不变。

---

## 五、测试与工程文件修改清单

1. **新增 `tools/test-helpers.mjs`**（零依赖）：
   - `makeWs(url, protocols)`（与原 `device-test` `makeWs` 等价队列/wait/hasQueued 包装，供各测试复用）。
   - `startIsolatedServer({ pairCode, extraEnv = {} })`：
     - `mkdtempSync(path.join(os.tmpdir(), 'pf-itest-'))` 创建临时 `DATA_DIR`；
     - spawn `node server.mjs`（cwd = 仓库根），env 传 `PORT: '0'`、`HOST: '127.0.0.1'`、`DATA_DIR`、`PAIR_CODE`（若传）以及 `extraEnv`；
     - 监听 stdout 累积缓冲解析包含 `PF_READY ` 的行 → `JSON.parse` 得到 `port` 与 `devicePort`；同时收集 stderr 供失败诊断；
     - 确认子进程未提前退出且 `/health` 可访问；读取临时 `DATA_DIR/config.json` 取得 `apiToken`；
     - 返回 `{ child, port, devicePort, base: 'http://127.0.0.1:' + port, wsBase, dataDir, apiToken, serverLog: () => string, async stop() }`（`stop()` kill 子进程、等 exit（超时 3s SIGKILL 兜底——Node `child.kill('SIGKILL')` 在 Windows 是 TerminateProcess 有效）、`fs.rmSync(dataDir, {recursive:true, force:true, maxRetries:3})` 清理临时目录，绝不抛未捕获错误影响退出码）。
   - `connectBrowserWs(base, { apiToken, ticket, origin } = {})`：默认测试辅助注入——若传了 `apiToken`（或自动从 server 对象读），先 `fetch(base + '/api/ws-ticket', { method:'POST', headers: { 'x-api-token': token } })` 拿 ticket，再 `makeWs(wsBase + '/ws?ticket=' + encodeURIComponent(ticket))` 并 `await open()`。
   - `connectDeviceWs(base, token)`：`makeWs(wsBase + '/device?token=' + encodeURIComponent(token))` 并 `open()`。
   - `rawHttpRequest({ port, method, path, headers })` 与 `rawWsUpgrade({ port, path, headers })`（用 `node:net` 手写 HTTP Upgrade 文本并返回状态行/header/body 与连接 socket），用于自定义 `Origin`、畸形 URI、负例帧测试（发送完后务必 destroy socket）。
   - `encodeMaskedFrame(opcode, payload, { fin = true, mask = true, rsv = 0 } = {})`：测试专用可配 mask/fin/rsv 的客户端帧编码器（原版 `server.mjs` 的 `encodeFrame` 只发未掩码帧给客户端是对的；客户端发测试帧必须默认掩码）。
   - `launchChromePage(pageUrl)`：定位 Chrome/Edge（复用候选数组含 `CHROME_PATH`），分配临时 `profileDir`，以 `--headless=new --disable-gpu --no-first-run --no-default-browser-check --remote-debugging-port=0 --user-data-dir=<profileDir>` spawn，轮询读 `path.join(profileDir, 'DevToolsActivePort')` 首行得端口，`fetch('http://127.0.0.1:<dbgPort>/json/list')` 找 `t.type === 'page' && t.url.startsWith(new URL(pageUrl).origin)` 的 target，返回 `{ chrome, profileDir, cdpWsUrl, targetUrl, async close() }`（关闭 cdp、kill chrome、清理 profileDir，Windows 文件锁重试 5 次）。
   - 约定每个测试脚本退出前 `process.exit(failed ? 1 : 0)` 前确保 `server` 与 `chrome` 全部 kill（用总超时兜底 `setTimeout(...).unref()` 防挂死）。

2. **修改 `tools/device-test.mjs`**：
   - 用 `startIsolatedServer({ pairCode: PAIR_CODE })` 替换 `:17-30` 自管 spawn 代码；删除文件底部重复 `fs.rmSync(DATA_DIR)` 改调 `await server.stop()`；保留 `makeWs` 用 helpers 版本或本文件原有实现（设备连接仍用 `makeWs` 连 `ws://127.0.0.1:${PORT}/device?token=...`，`PORT` 改为从 `server.port` 读取——改顶部 `PORT` 来源即可保持下文所有 `ws://127.0.0.1:${PORT}` 模板字符串原样不动！最省事且最减少 diff：`const srv = await startIsolatedServer({ pairCode: PAIR_CODE }); const PORT = srv.port; const BASE = srv.base; const DATA_DIR = srv.dataDir;` 但下文 `:124` 浏览器连接原来是 `makeWs('ws://.../ws')` 改成 `await connectBrowserWs(BASE)`，其 `hello`/`pair`/`state`/`ack` 等所有后续 `.wait`/`.send` 代码原封不动！）。
   - 注意 `server.mjs` 启动写 `config.json` 时机：原 `server.mjs` 启动末尾 `loadConfig(); saveConfig();` 然后 `listen`。我们薄 `server.mjs` 必须在 `listen` 回调触发**之前**完成 `loadConfig` 和首次 `save()` 落盘，确保 `PF_READY` 输出时 `config.json` 已存在且包含 `apiToken`——这样测试 helper 在 `startIsolatedServer` resolve 后立刻 `readFileSync(config.json)` 永远读得到！
   - 两处 D-04 断言差异更新（按 ADR D-04 表执行）：
     - 原 `:174-178` 设备 2 上线：等待条件改为 `m.type === 'state' && m.devices.length === 2 && m.devices.every(d => d.online) && m.activeDeviceId === p1.data.deviceId`；断言改名为 `'第二台设备上线不抢占当前已选设备（D-04）'`。
     - 紧随其后插入 2 个动作验证显式切换：发 `selectDevice` `p2.data.deviceId` → 等 `state` `activeDeviceId === p2` → `check('可显式切换到第二台设备', ...)`；然后原 `:180` 切回 `p1` 照旧（原有 `'多设备可切换当前设备'` check 保留，断言变多 1 条）。
     - 原第 12 步（`:248-252`）：保留等待 `state` 所有设备离线且 `mode === 'mock'`，`check('设备全部离线后无在线 device 后端展示', ...)`；紧接着 `fetch('/api/command', { method:'POST', headers:{'x-api-token':hello.apiToken}, body: JSON.stringify({action:'swipe', dir:'up'}) })` 断言 `apiJson.ok === false && apiJson.errorCode === 'OFFLINE'`，`check('锁定目标离线时返回 OFFLINE 不静默执行 Mock（D-04）', ...)`。原 `'设备全部离线后回退演示模式'` 那条 check 更新为上述语义并在报告中对照说明。
   - 其余步骤（包括 `:243-246` 检查 `cfg.devices.length === 2 && cfg.macros.length === 5`）核对：插入的显式切换只是 `selectDevice` 不新增设备、不改宏数量，所以 `devices` 仍为 2、`macros` 仍为 5！`cfg` 读取前确保 `configStore.save()` 已完成：原代码每次 `hello`/`saveMacro` 都会 `save()`，但 `selectDevice` 在原代码里不调 `saveConfig`（`:439-446` 没有 `saveConfig`）所以不受影响；其它新增设备/宏操作都 `await save()` 落盘后再响应或广播——为保证测试 `:243` 读文件永远看到最新落盘，凡修改 `config.devices`/`macros` 的操作我们在广播和返回前 `await configStore.save()`（比原版异步写完再返回更可靠，对速度影响每次 <2ms，宏测试总时长增加可忽略）。
   - 预计 `device-test.mjs` 最终断言数：原 33 项 - 0 删除 + 新增 2 项（显式切到设备 2、离线返回 OFFLINE 不执行 mock） = **35 项**（原 33 项业务点全部保留，其中 2 项表述按 D-04 更新）。

3. **修改 `tools/ui-v2-test.mjs`**：
   - 服务启动改用 `startIsolatedServer({ pairCode: PAIR_CODE })`（`PORT=0` 随机回环端口、独立 `DATA_DIR`），删除原 `const PORT = 6200...` 与直接 spawn server 代码，`PORT` 取 `srv.port`、`BASE = srv.base`；`deviceWs` 模拟手机连接代码不变。
   - Chrome 启动改用 `launchChromePage`（`--remote-debugging-port=0` + `DevToolsActivePort` + `target.url` 严格限定 `BASE` 源）；`cleanup` 调 `srv.stop()` 与 chrome helper 清理；17 项 check 和页面内脚本完全不改。

4. **修改 `tools/smoke.mjs`**：
   - 默认（`argv[2]` 未传）：用 `startIsolatedServer()`（不传 `PAIR_CODE` 也行——smoke 不配对，mock 演示即可）自起隔离 server，打开 `base + '/?tab=devices'`；`cleanup` 同时清理 Chrome、CDP、隔离 server 和临时目录。
   - 显式传了 URL 参数时：校验目标 URL 端口与 host；若端口是 `5173`（或不安全的外部地址）且 `process.env.PF_ALLOW_TARGET_SERVER !== '1'`，立即打印拒绝原因并 `process.exit(2)`（在启动 Chrome 之前拒绝，零副作用）。
   - Chrome CDP 连接改用 `launchChromePage`（`--remote-debugging-port=0` + `DevToolsActivePort` 私有目录），`debugPort` 不再用 `9400+rand(200)`。
   - 页面内测试脚本与 14+4 断言一字不改。

5. **修改 `tools/sim-phone.mjs`**：
   - 默认 `SERVER` 改为不传 `arg('server', ...)` 时报错退出并提示「请显式指定 --server（安全加固：不再默认连接 127.0.0.1:5173 以免误连正式服务）」，除非显式传 `--server` 或环境变量 `PF_SERVER`。
   - 新增可选参数（默认关闭不影响原行为）：`--v2`（`hello` 带 `protocolVersion:2` 和 capabilities；处理 `cmd` 时检查 `expiresAt`/`timestamp` 预算、维护内存 `Map<commandId, ackObj>` 去重、回 `ack` 带 `executionStatus`/`commandId`/`sessionId`）；`--drop-ack-once`（收到第 1 条 `cmd` 故意不回 ack，用于观察 `UNKNOWN` 测试）；`--exec-counter` 打印执行次数日志方便核对重复执行。默认 V1 行为保持不变。

6. **新增 `tools/b-guard-test.mjs`**：
   - 用 `test-helpers.mjs` 起独立隔离服务实例（一个基础实例测 `/ws` 鉴权、Origin、帧、ACK、D-04、V2、音量、配置写失败；另一个带 `DEVICE_HOST=127.0.0.1, DEVICE_PORT=0` 的实例测双监听平面；再单独 spawn 2 个非法 `DEVICE_HOST=0.0.0.0` 与 `DEVICE_HOST=8.8.8.8` 进程验证拒绝启动退出码非 0）。全部在临时 `DATA_DIR` 与回环随机端口运行，每个子测试相互独立 try/catch 计数 `check(name, ok, extra)`。
   - 静态零依赖守护：读取根 `package.json` 确认无 `dependencies`/`devDependencies`，扫描 `src/*.mjs` 的 `import` 源确认全为 `node:` 或相对路径。

7. **修改 `Dockerfile` / `package.json` / `.github/workflows/ci.yml` / 文档**：
   - `Dockerfile` 在第 11 行后加一行 `COPY --chown=node:node src ./src`。
   - `package.json`：保持无 dependencies；`scripts` 保留 `start`、`start:adb`、`sim`；`test` 改为 `node tools/device-test.mjs && node tools/ui-v2-test.mjs && node tools/b-guard-test.mjs`；`test:all` 改为 `node tools/device-test.mjs && node tools/ui-v2-test.mjs && node tools/b-guard-test.mjs && node tools/smoke.mjs`（`smoke` 现已自隔离，加入 `test:all` 安全且全面）。
   - `.github/workflows/ci.yml`：保留 Node 22 与 Chrome 检查；步骤跑 `node tools/device-test.mjs`、`node tools/ui-v2-test.mjs`、`node tools/b-guard-test.mjs`、直接 `node tools/smoke.mjs`（删除 `node server.mjs &`、PID/trap 与 curl 循环）；文件末尾过时注释改为准确说明（Android 编译门禁待构建工具链就绪后单独加入，不夸大）。
   - `README.md` / `SECURITY.md` / `deploy/nginx-phonefloat.conf`（仅注释）修正二次复核所列漂移项（只改文档文字，不改 `deploy/nginx-phonefloat.conf` 的 server 配置参数——改模板注释不会碰 VPS 文件）。
   - `docs/b/B-STAGE-TEST-REPORT.md`：代码测试跑通后编写（含修改文件清单、git commit、断言对照、兼容矩阵、已知未验证项、回滚步骤），单独 commit。

---

## 六、验收与回滚方案（B 阶段）

### 6.1 验收命令与通过标准（全部在隔离副本根目录运行）

```bash
npm test        # device-test (35) + ui-v2-test (17) + b-guard-test (新增 N 项)
npm run test:all # 上述全部 + smoke (自隔离 14+4)
```

通过标准：
- 上述所有脚本退出码均为 0，零失败断言。
- 测试完成后：仓库根无 `data/` 目录生成（`git status` 除预期改动外干净）；本机 5173/7000/7010 无被本批测试打开的监听；无残留 `node` 测试子进程（检查子进程清理）。
- `AndroidManifest.xml` 与改动 Kotlin 所在目录 XML 经 Python `xml.etree.ElementTree` 解析合法；Kotlin 文件做花括号/圆括号配对与已知导入符号静态检查；Android 编译与真机测试如实记 **BLOCKED**（工具链与审批缺失），不计入 PASS。

### 6.2 回滚方案

1. **B 代码整体回滚（在生产未部署本代码的前提下）**：生产环境从未接触本仓库改动，无需任何线上回滚。隔离副本内如需回到 G0 原基线：`git revert <B测试报告commit> <B代码commit> <G0文档commit>` 或新建分支 `git switch -c rollback-b <baselineCommitHash>`（默认保留历史 commit 不 reset --hard）。原始基线 commit 为 `dcf578dc612d31a3272ab959077448a3243a662e`。
2. **若未来获批把 B 部署到某台测试电脑（当前未批准，仅预案）**：
   - 部署前备份该测试机的 `server.mjs` 与 `data/` 整个目录副本到带时间戳目录。
   - B 写 `config.json` 时不删除任何旧字段，只兼容 `version:2` 原结构，回退旧版 `server.mjs`（单文件原版，不依赖 `src/`）可直接读同一个 `config.json`；即使 B 写了 `.bak`，原版也不读 `.bak` 不会干扰。
   - **回退旧版 `server.mjs` 时的两个必须提醒**：① 旧版 `/ws` 又无鉴权了，所以测试/回退环境只能监听 `127.0.0.1` 且 Nginx 保持只放行 `/api/pair`、`/device`；② 新版手机若走了 `commandId` V2 逻辑，连回旧版 V1 服务端时因旧服务端只发纯 V1 `cmd`（无 `commandId`），新版手机代码设计为收到无 `commandId` 自动走纯 V1 执行分支，所以**新旧手机与服务端交叉组合均可回退**（已在协议设计中专门保证 PC-10）。
