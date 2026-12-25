# U4a 配对 Broker 与 U4b VPS Relay 统一接口契约（隔离本地阶段）

- 批准依据：《下一批隔离开发审批指令（AP-5a～AP-5d）》§二、§三、§六。
- 范围：**仅隔离仓库本地协议骨架与本地回环测试**。Relay 强制只绑 `127.0.0.1` 且端口为 `0`（OS 随机分配）或由调用方显式传入 `0`；不部署 VPS、不改 Nginx/TLS/域名/FRP、不读正式 Token/私钥/生产配置、不碰真机。
- 职责边界（§六「模块边界，避免双方修改同一文件造成覆盖」）：
  - U4a 负责：`src/pairing-broker.mjs`（配对会话状态机、凭证签发、Relay 接入票据 `relayTicket` 签发与核销）及 `tools/pairing-broker-test.mjs`。
  - U4b 负责：`relay/relay-server.mjs`（仅 `relay/` 内使用锁定 `ws`）、`src/relay-client.mjs`（本地 Node 零依赖出站隧道客户端与虚拟设备桥）及 `tools/relay-test.mjs`。
  - 共享接线（最后统一做，单独在集成测试中覆盖）：`src/shared-controller.mjs` 仅增加虚拟设备桥方法（`attachVirtualDevice` / `handleVirtualDeviceMessage` / `detachVirtualDevice`）与 `hello` 存储 `mediaSessionAuthorized`；**U4a 模块不 import Relay 代码、不修改 `src/` 其它文件；U4b 模块不 import Broker 代码**，两者通过**显式依赖注入回调（凭证验证器）**解耦。
  - U3 负责：`android/` 内媒体会话类与 `PhoneConnectionService.kt`、本地 `action-catalog.mjs` / `action-engine.mjs` / `protocol-v1.mjs`、Android 构建测试；在 U4a/U4b 提交完成后进行，不改 `pairing-broker.mjs` / `relay-server.mjs` / `relay-client.mjs`。

---

## 1. 统一标识与字段字典

| 标识 | 格式示例 | 生命周期 | 产生方 | 是否持久化 / 是否入二维码 |
|---|---|---|---|---|
| `pairingId` | `pp_<32位hex>`（128-bit 随机） | 单次配对会话，TTL（默认 120s，测试可配） | Pairing Broker | 仅服务端内存状态 + 墓碑；不含长期 token |
| `secret`（短时配对密钥） | base64url(24B)（192-bit） | 同 `pairingId` TTL；配对成功即清除 | Pairing Broker | **明文只返回给创建配对的一方；Broker 只存 SHA-256 哈希**；绝不落盘、绝不写日志 |
| `deviceNonce`（设备端随机数） | 调用方传入 ≥16 字符随机串 | 单次配对会话内绑定一台手机 | 手机端（测试中由模拟手机生成） | 内存会话记录用于防跨设备抢绑 |
| `deviceId` | `d_<hex>`（与现有 `deviceRegistry` 一致） | 设备生命周期 | 本地 `deviceRegistry.addDevice` | 存本地 `config.json`（设备权威 D-01）；Relay 仅内存映射 |
| `deviceToken`（长期设备凭证） | `pfd_<hex>` | 长期，直到解绑/撤销 | Pairing Broker 或现有 `/api/pair` | **明文仅在配对成功当次响应返回给发起手机；本地只存 `sha256`**；**严禁入二维码、严禁出现在 `pairing` 请求/状态查询/错误响应** |
| `relayTicket`（Relay 短时接入票据） | `rt_<32hex>` | 默认 5 分钟，**单次认证成功即核销** | Pairing Broker（或测试预置） | Broker 内存存哈希；绑定固定 `{ role, deviceId?, controllerId }` 身份 |
| `relaySessionId` | UUID | 单次 WebSocket 隧道连接 | Relay 认证成功时生成 | 仅内存，不用于持久身份 |
| `commandId` | UUID（`crypto.randomUUID()`） | 单条指令 | 现有 `command-manager` | 内存 pending；非幂等不重发 |

---

## 2. Pairing（配对）数据结构与接口契约（`src/pairing-broker.mjs`）

### 2.1 会话状态机
```text
CREATED ──beginPairingOnDevice──> AWAITING_DEVICE_CONFIRM
AWAITING_DEVICE_CONFIRM ──confirmPairingOnDevice(approved=true)──> CONSUMED（签发 token + relayTicket）
AWAITING_DEVICE_CONFIRM ──confirmPairingOnDevice(approved=false)──> REJECTED（作废，不签发）
CREATED / AWAITING_DEVICE_CONFIRM ──TTL 到期──> EXPIRED（sweep 清理）
任意未消费状态 ──secret 连续错误达上限（默认 5 次）──> LOCKED（作废，不签发）
```
- 墓碑记录（`CONSUMED`/`REJECTED`/`EXPIRED`/`LOCKED`）只保留 `{ pairingId, state, deviceId?, closedAt }`（**不含 secretHash、不含 token、不含 deviceNonce**），容量上限默认 512 条，超出淘汰最旧；因此 `pairingId` 过期或消费后再次使用都能明确返回 `PAIRING_ALREADY_CONSUMED` 或 `PAIRING_EXPIRED` 而不是静默重开。

### 2.2 API 方法（纯 JS 同步状态机 + `async` 落盘点）
1. `createPairing({ controllerId = 'local', deviceNameHint = '', modelHint = '', ttlMs } = {})`
   - 返回 `{ ok:true, pairingId, secret, expiresAt, controllerId }`。
   - **不生成任何二维码 URI、不修改 `office.js` / `web/index.html`**；返回值绝不含 `apiToken` 或已有设备 `token`。
2. `beginPairingOnDevice({ pairingId, secret, deviceNonce, deviceName = '我的手机', model = '', platform = 'android' } = {})`
   - 校验顺序：`pairingId` 存在（墓碑命中直接返回对应错误）→ 未过期（过期转 `EXPIRED`）→ `secret` 非空且哈希常量时间比对相等（错误累计失败计数，达阈值转 `LOCKED`）→ `deviceNonce` 合法（≥16 字符）。
   - 首次合法请求把会话 `boundDeviceNonce` 绑定到该 `deviceNonce`，状态转 `AWAITING_DEVICE_CONFIRM`；同一 `deviceNonce` 重复 `begin` 返回幂等 `{ ok:true, status:'AWAITING_DEVICE_CONFIRM', pairingId }`（不重新签发新 secret）；不同 `deviceNonce` 一律 `DEVICE_BINDING_MISMATCH`（配对状态与设备身份绑定）。
   - 返回结果**绝不含 `secret` 回显、绝不含 `deviceToken`**。
3. `confirmPairingOnDevice({ pairingId, deviceNonce, approved } = {})`（模拟手机用户点击「确认授权」或「取消」）
   - 非 `AWAITING_DEVICE_CONFIRM` 或墓碑状态 → 返回 `{ ok:false, errorCode:'PAIRING_ALREADY_CONSUMED' | 'PAIRING_EXPIRED' | 'PAIRING_NOT_AVAILABLE' }`（无 `token` 字段）。
   - `deviceNonce !== session.boundDeviceNonce` → `DEVICE_BINDING_MISMATCH`。
   - 已过期 → `PAIRING_EXPIRED`。
   - `approved === false` → 同步转 `REJECTED` 墓碑、清除 secretHash，返回 `{ ok:false, errorCode:'USER_REJECTED' }`（不签发任何凭证）。
   - `approved !== true`（缺省或非布尔 true）→ `CONFIRMATION_REQUIRED`（不消费会话，允许用户在有效期内补确认）。
   - **原子单次消费**：`approved === true` 进入同步临界区时**立即同步**置 `session.consumed = true` 并移入墓碑（在任何 `await` 之前完成状态占位），并清除 `secretHash` 引用；随后才执行生成 `deviceToken` → `deviceRegistry.addDevice` → `await configStore.save()`。
     - 并发两个相同 `pairingId` 的 `confirm` Promise 同时发起：第二个在进入同步临界区时立即看到墓碑 `CONSUMED`，返回 `PAIRING_ALREADY_CONSUMED`，`deviceRegistry.addDevice` 只被调用 **1 次**。
     - 若 `configStore.save()` 返回 `false`：回滚刚加入的 `deviceRegistry.remove(id)`，返回 `{ ok:false, errorCode:'PERSIST_FAILED' }`（会话保持已消费墓碑，绝不重新放开导致重放双发 token）。
   - 成功返回（**只在这一步返回给手机的响应中**含一次性下发的明文凭证）：
     `{ ok:true, pairingId, deviceId, token: deviceToken, deviceName, relayTicket, relayTicketExpiresAt, controllerId }`。
4. `verifyRelayTicket({ credential, role, deviceId, controllerId } = {})`（提供给 Relay `verifyAuth` 的凭证核销回调，同时支持 controller 票据）
   - 供 Broker 签发两类短时 Relay 票据：
     - 配对成功签发给手机的 `device` 角色票据：绑定 `{ role:'device', deviceId, controllerId }`；
     - 桌面控制器主动出站连 Relay 的 `controller` 角色票据（另提供 `issueControllerTicket({ controllerId, ttlMs })`）：绑定 `{ role:'controller', controllerId }`。
   - 票据记录内存存 `sha256` 哈希、`expiresAt`、绑定身份、`used:false`；验证时核对哈希、`role` 一致、声明的身份字段（若提供）与绑定身份完全一致（`deviceId` 不符返回 `IDENTITY_MISMATCH`）、未过期、未使用；**认证通过瞬间同步 `used = true` 单次核销**。
5. `inspectPairing(pairingId)`（测试与状态查询用）：返回脱敏视图 `{ pairingId, state, createdAt, expiresAt, bound: Boolean(boundDeviceNonce), failCount }` —— **永不返回 `secretHash` 或 `secret`**。
6. `stats()`：返回 `{ active, consumed, tombstones, issuedTicketsActive }` 供测试断言资源有界。

### 2.3 与 6 位兜底码的关系
- **现有 `POST /api/pair`、`pairing.code`（6 位数字）、`pairCodeEnv` 路径一行不改**。
- U4a Broker 不替换旧接口，而是独立模块；测试会在同一隔离服务实例上同时验证：旧 6 位码配对可用 + 新 Broker 配对流程可用，互不影响。

---

## 3. Relay 认证、会话与消息帧契约（`relay/relay-server.mjs`）

### 3.1 监听与 WS 安全参数
- `createRelayServer({ host = '127.0.0.1', port = 0, maxPayload = 65536, authTimeoutMs = 5000, handshakeTimeoutMs = 5000, maxBufferBytes = 512 * 1024, maxConnectionsPerIp = 200, maxAuthFailsPerMinute = 30, verifyAuth, onEvent } = {})`。
  - `host !== '127.0.0.1'` 直接抛错拒绝启动（即使传 `0.0.0.0` 也 fail-closed，测试专门断言）。
  - 端口默认 `0`；`start()` 后返回 `port`（真实 OS 随机端口）。
- `ws` `WebSocketServer({ noServer: true, maxPayload, perMessageDeflate: false, handshakeTimeout: handshakeTimeoutMs, skipUTF8Validation: false })`。
- HTTP：
  - `GET /health` → `{ ok:true, service:'phonefloat-relay-isolated', connections: <n> }`（无设备名/凭证）；
  - 其它任意 HTTP 路径（含 `/`）→ `404` 短 JSON（**Relay 不托管管理页**）。
- WS upgrade：
  - 仅路径 `/relay` 允许升级；其它路径（`/ws`、`/device`、`/` 等）返回 `403` 拒绝升级。
  - 浏览器 Origin（若携带）不强制用于非浏览器 Relay 隧道（隧道主要靠首帧票据认证 + 60s 内超时）；单连接单角色。

### 3.2 首帧认证
客户端连接后必须在 `authTimeoutMs` 内发送第一条文本帧（二进制帧直接 `close 1003`）：
```json
{ "type": "relay_auth", "role": "controller|device", "credential": "rt_...", "controllerId": "可选声明", "deviceId": "可选声明" }
```
- 非该类型的第一条消息或超时 → `close 4401`（或先发 `{type:'relay_auth_result', ok:false, errorCode}` 后 close）。
- Relay 调用注入的 `async verifyAuth(authMsg)`（测试可注入包装 Broker `verifyRelayTicket` 的适配器；Relay 本身不 import Broker）：
  - `verifyAuth` 成功返回 `{ ok:true, role:'controller', controllerId }` 或 `{ ok:true, role:'device', deviceId, controllerId }`。
  - **Relay 只信任 `verifyAuth` 返回的身份字段**：若 `authMsg.deviceId` / `authMsg.controllerId` 有声明但与返回身份不一致（适配器或 Relay 双重核对）→ `IDENTITY_MISMATCH` 拒绝。即使认证成功，后续所有 `deviceId`/`controllerId` 路由身份均由服务端会话对象决定，客户端无法在后续业务消息里冒充别的设备或别的控制器。
- 认证失败返回 `{ type:'relay_auth_result', ok:false, errorCode }` 后 `close 4401`；按来源 IP 累计每分钟认证失败次数，超过 `maxAuthFailsPerMinute` 后新连接直接拒绝。
- 认证成功返回：
  `{ type:'relay_auth_result', ok:true, role, relaySessionId, controllerId, deviceId? }`。

### 3.3 会话唯一性与顶号清理
- 内存表：
  - `controllersById: Map<controllerId, ControllerSession>`（每个 `controllerId` 一个活跃会话）；
  - `devicesById: Map<deviceId, DeviceSession>`（每个 `deviceId` 一个活跃设备会话，记录其绑定的 `controllerId`）。
- 同身份新连接认证成功时：关闭旧 socket（close code `4409` reason `'replaced_by_new_session'`），先通知/清理旧会话，再写入 Map。
- `close` 事件清理必须核对 `Map.get(id) === session`：旧 socket 迟到的 `close` **绝不删除新会话、绝不误报设备下线**（沿用 B 阶段 R-3 防护原则）。

### 3.4 路由与隧道帧（零业务缓存、零重放）
1. **Controller → Device**（经 `src/relay-client.mjs` 发送）：
   ```json
   { "type": "relay_to_device", "deviceId": "d_xxx", "payload": { "type": "cmd", "id": 1, "action": "swipe", "dir": "up" } }
   ```
   Relay 收到后（仅认证为 `controller` 的连接可发此类型）：
   - `payload` 必须是普通 JSON 对象，序列化后字节数 `<= maxPayload`；
   - 查 `devicesById.get(deviceId)`，要求存在、且 **`devSession.controllerId === my.controllerId`**（控制器只能路由到绑定在自己名下的设备！否则回 `relay_route_error` `NOT_BOUND`）；
   - 若设备不在线：立即回 `{ type:'relay_route_error', deviceId, errorCode:'PEER_OFFLINE' }`（同时之前通过 `relay_peer` 事件也会通知下线）；**绝不缓存待发指令、绝不在设备重连后补发**；
   - 若设备 socket `bufferedAmount > maxBufferBytes`：立即回 `relay_route_error` `BACKPRESSURE`（**背压时拒绝写入而非无限堆积**）；
   - 投递给设备的帧：**原样 JSON 字符串 `payload` 本身**（即标准 `{type:'cmd', ...}` 或 `{type:'ping'}`），模拟 Android Device 完全按现有 `/device` 协议收发，无需解析隧道壳。
2. **Device → Controller**：
   - Device 在认证后直接发送标准设备协议帧（`hello` / `ack` / `volume` / `pong` / `ping`）。
   - 仅允许 `type ∈ {'hello','ack','pong','volume','ping'}`（其余类型如 `relay_to_device` 等隧道保留类型一律忽略或断开，防伪造隧道控制消息）。
   - 若绑定的 controller 当前在线且属于同一 `controllerId`：Relay 包装发送给 controller：
     `{ type:'relay_from_device', deviceId, relaySessionId, payload: <原设备帧> }`（`deviceId` 与 `relaySessionId` 由服务端会话填入，不可伪造）。
   - 若绑定的 controller 当前不在线：**直接丢弃该实时帧**（不排队、不在控制器重连后投递过期 ACK/音量等）。
   - **唯一会话级元数据例外（`hello` 握手同步）**：服务端在会话对象 `s` 上保留该设备当前隧道会话最近一次 `hello`（≤16KB，仅存 `hello`，绝不存 `cmd`/`ack`/`volume`；`s` 关闭或会话被替换后随旧 `s` 一并销毁，绝不跨 `relaySessionId` 复用）。原因：Android 真机只在 WebSocket `onOpen` 发送一次 `hello`，若设备先于控制器上线或控制器隧道闪断重连，实时 `hello` 被丢弃后手机不会重发，虚拟客户端会永久卡在 `protocolVersion=1, capabilities=[]`。因此控制器认证成功下发快照后，Relay 会紧接快照按 `relay_from_device`（携带该设备当前 `relaySessionId` 与 `s.lastHello`）向控制器同步各在线设备当前会话的最近 `hello`；若某设备尚无 `hello` 则不发送。
3. **会话感知与控制面消息**（Relay → Controller）：
   - 控制器认证成功 → 立即下发 `{ type:'relay_peer_snapshot', devices: [ { deviceId, relaySessionId }, ... ] }`（当前绑定在该 `controllerId` 下的所有在线设备），随后立即按上文规则同步各会话缓存的最近 `hello`（`relay_from_device` 形式，保持同一 `relaySessionId`）。
   - 设备上线/顶号替换 → 向绑定 controller 发 `{ type:'relay_peer', event:'up', deviceId, relaySessionId }`。
   - 设备下线（仅当前 Map 会话关闭）→ 向绑定 controller 发 `{ type:'relay_peer', event:'down', deviceId, relaySessionId }`。
   - 隧道内心跳：Relay 定期发送协议 ping（`ws.ping()`），30s 未收到 pong 终止连接；客户端发来的 JSON `{type:'ping'}` 由 Relay 回 `{type:'pong'}`（隧道控制消息，不路由到对端）。
   - 其它来源控制类型（如 `{type:'relay_ping'}` 等内部保活）不计入设备业务帧。

---

## 4. 本地 `src/relay-client.mjs` 与 `CommandManager` 桥接契约

### 4.1 零依赖实现
- `src/relay-client.mjs` 仅 import `node:crypto` 与可选相对模块；WebSocket 使用 Node 22 内置全局 `WebSocket`（或由 `webSocketFactory` 参数注入，便于单元测试替换）。
- **严禁**在 `relay-client` 中断线期间缓存 `cmd` 队列、严禁重连后重发上次未回 ACK 的指令：
  - 隧道未连接（`ws.readyState !== 1`）时 `vClient.sendJson` 立即返回 `false`；
  - 隧道断开瞬间主动拆除所有虚拟设备客户端，使本地 `connectionManager` 触发既有 `failClientPending` 钩子，把所有在途指令结算为 `UNKNOWN`（`DISCONNECTED`）。

### 4.2 虚拟设备客户端对象 `vClient`（供现有 `connection-manager` 与 `device-backend` 使用）
字段与现有 `ws-codec.makeClient` 产出的设备客户端对齐：
```js
{
  kind: 'device',
  deviceId,                        // 来自 Relay relay_peer / relay_from_device 服务端字段
  sessionId: deviceRelaySessionId, // 等于该设备隧道的 relaySessionId（V2 cmd.sessionId 与它一致）
  protocolVersion: 1,              // 初始 1，收到设备真实 hello(protocolVersion:2) 后由现有 handleDeviceMessage 更新为 2
  clientVersion: '',
  capabilities: [],
  maxVolume: 15,
  lastSeen: Date.now(),            // 每次收到该设备消息或 pong 时刷新
  closed: false,
  connectedVia: 'relay-tunnel',
  sendJson(obj) { /* 通过 tunnel 发送 {type:'relay_to_device', deviceId, payload:obj}，隧道断开或该 vClient 已非当前映射则返回 false */ },
  ping() { this.sendJson({ type: 'ping' }); },
  close() { /* 幂等关闭虚拟客户端并触发 detach */ },
}
```
- `relaySessionId` 匹配安全：`relay_from_device` 携带的 `relaySessionId` 若与当前 `vClient.sessionId` 不一致（例如设备在 Relay 侧重连换了隧道会话但旧帧迟到）→ 忽略该帧（防迟到旧会话 ACK 污染新会话）。
- 设备上下线事件 → `relay-client` 调用 `bridge.attachVirtualDevice(vClient)` / `bridge.detachVirtualDevice(vClient)` / `bridge.handleVirtualDeviceMessage(vClient, msg)`（这三个方法挂在 `shared-controller.mjs` 返回对象上，内部直接复用现有 `connectionManager.addDeviceSocket/removeDeviceSocket` 与 `handleDeviceMessage` → **ACK 来源 socket 引用核对、D-04 锁定/不抢占、音量确认更新、宏与自动浏览全部零改动复用**）。
- 当 `bridge` 检测到设备因隧道中断而下线时，不会向 `commandManager` 发送任何重发指令；重连后仅处理新产生的 `commandId`。

### 4.3 Relay 重启恢复语义（隔离测试验证）
1. Relay 进程/实例停止 → `relay-client` 检测到 `close` → 立即标记隧道断开、拆除所有 `vClient`（所有 pending 指令变 `UNKNOWN` 且不重发）、开始指数退避重连（初始 `reconnectBaseMs`，上限 `reconnectMaxMs`，带少量抖动）。
2. 新 Relay 实例在新随机端口启动 → `relay-client` 的 `getUrl()` 动态返回最新 URL → 自动重连并发送新的首帧认证票据（注意：单次核销 `relayTicket` 在重连时需要新票据——因此 `relay-client` 支持注入 `getCredential: async () => string` 函数，每次重连由调用方/Broker 签一张新一次性票据，**避免重连使用已消费票据被拒**！）。
3. 模拟手机在 Relay 重启后重连新 Relay → Relay 下发 `relay_peer_snapshot` / `relay_peer up`（若手机先于控制器上线且已在当前隧道会话发过 `hello`，Relay 在快照后立即以 `relay_from_device` 同步该会话最近 `hello` 恢复 `protocolVersion=2` 与 `capabilities`）→ `relay-client` 挂接 `vClient` 并恢复能力元数据 → 新指令恢复下发；旧 `commandId` 与过期 `ack` 绝不重发/补投。

---

## 5. 错误码字典（局部协议错误码放 `errorCode`，不污染 7 态 `executionStatus`）

| 模块 | errorCode | 含义与触发 |
|---|---|---|
| Pairing | `PAIRING_NOT_FOUND` | pairingId 不存在 |
| Pairing | `PAIRING_EXPIRED` | 超过 TTL（懒过期即时迁移墓碑） |
| Pairing | `PAIRING_SECRET_MISMATCH` | secret 哈希不匹配（连续错达阈值锁死 `PAIRING_LOCKED`） |
| Pairing | `PAIRING_LOCKED` | 错误次数超限作废 |
| Pairing | `PAIRING_NOT_AVAILABLE` | 当前状态不允许该操作（如未 begin 直接 confirm） |
| Pairing | `DEVICE_BINDING_MISMATCH` | deviceNonce 与已绑定 nonce 不一致 |
| Pairing | `CONFIRMATION_REQUIRED` | 未明确 `approved:true`（不消费会话） |
| Pairing | `USER_REJECTED` | 手机用户点击取消，配对作废 |
| Pairing | `PAIRING_ALREADY_CONSUMED` | 配对已消费（重复消费 / 重放），响应绝不含 token |
| Pairing | `PERSIST_FAILED` | config.json 写盘失败，已回滚新增设备且配对保持已消费防重放 |
| Relay Auth | `INVALID_CREDENTIAL` | 票据未知或哈希不匹配 |
| Relay Auth | `CREDENTIAL_EXPIRED` | 票据已过期 |
| Relay Auth | `CREDENTIAL_REUSED` | 一次性票据已被使用（重连需换新票据） |
| Relay Auth | `ROLE_MISMATCH` | 票据角色与请求 role 不符 |
| Relay Auth | `IDENTITY_MISMATCH` | 声明的 deviceId/controllerId 与票据绑定身份不符 |
| Relay Auth | `AUTH_REQUIRED` / `AUTH_TIMEOUT` | 首帧非认证帧或超时未认证 |
| Relay Route | `PEER_OFFLINE` | 目标对端不在线（未缓存帧） |
| Relay Route | `NOT_BOUND` | 控制器试图路由到未绑定在自己名下的设备（跨控制器越权） |
| Relay Route | `BACKPRESSURE` | 目标 socket `bufferedAmount` 超阈值，帧未写入 |
| Media (U3) | `PERMISSION_REQUIRED` | 手机未授予通知使用权（MediaSession 权限入口未开） |
| Media (U3) | `NO_ACTIVE_SESSION` | 已授权但当前无活跃媒体会话（或指定包名无会话） |
| Media (U3) | `AMBIGUOUS_SESSION` | 多个媒体会话且无法唯一判定目标，拒绝乱控（需指定 `packageName`） |
| Media (U3) | `UNSUPPORTED` | 不支持的媒体动作 / Mock 不模拟媒体会话 / 旧客户端无 `mediaSession` 能力 |

以上所有错误响应均保证：**不含 `token`、`secret`、`credential`、`apiToken` 值**。
