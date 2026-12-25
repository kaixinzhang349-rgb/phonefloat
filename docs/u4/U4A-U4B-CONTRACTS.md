# U4a 配对 Broker 与 U4b Relay 统一接口契约（AP-6a v3 正式接线现行版）

- **现行权威口径**：AP-6a v3（`PhoneFloat-AP6a-Wiring-Proposal-v3.md` 与 `PhoneFloat-AP6a-Review-Closure-v3.md`）及已批准实施的 AP-6a 代码。本文自阶段 5 收尾的 `docs` commit 起取代 AP-5 基线（`0bd01cf`）中的旧版契约；与 AP-5 基线相比发生实质变化的地方均以本文为准，未改动部分继续沿用 AP-5 行为。
- **默认全关原则**：`brokerHttpEnabled`（`PAIR_BROKER_HTTP`）与 `relayEnabled`（`RELAY_ENABLED`）默认均为 `false`。关闭时：B1/B2/P1/P2/R1 共 5 个新 HTTP 端点不注册，匿名请求仍走原通用 `/api/` 返回 401、带正确 `x-api-token` 返回 404；`server.mjs` 默认 banner 与 `PF_READY` 2 键格式与基线逐字一致。
- **安全红线**：本地与测试 Relay 仍硬限制 `host==='127.0.0.1'`、`port===0`（传 `0.0.0.0` 或非 0 端口抛错拒启动）；绝不修改生产 VPS/Nginx/TLS/域名/FRP；设备身份权威仍为本地 `configStore`/`deviceRegistry`（D-01 不变）。

---

## 1. 标识、精确长度与生命周期

| 标识 | 精确格式与长度 | 生命周期与存储 | 是否入二维码 / 网络下发 |
|---|---|---|---|
| `pairingId` | `'pp_' + 32 hex` = **35 字符（35B）**，正则 `^pp_[0-9a-f]{32}$` | 会话内存键，终态入墓碑（≤512）；不落盘 | 入 V2 URI（非机密标识，可写审计日志） |
| `secret` | 24B base64url 无填充 = **32 字符（32B）**，正则 `^[A-Za-z0-9_-]{32}$` | 服务端只存 `secretHash = sha256(secret)`；消费/转墓碑即清 `s.secretHash=''`（墓碑仅在 30s 重取窗口内暂存哈希 `claimSecretHash`） | 只由 B1 返回管理端、拼进 V2 URI 供扫码；手机端经 P1/P2 请求体发送（回环或 HTTPS），绝不入日志/WS |
| `deviceNonce` | 手机 `SecureRandom` 32B base64url 无填充 = **43 字符**；合法域 `^[A-Za-z0-9_-]{16,128}$`（16–128B） | 服务端原样存储，**绝不 `.trim()`**，与发送字符串完全一致的 UTF-8 字节参与 HKDF salt 与 GCM AAD | **不入二维码**；手机本地生成后经 begin/confirm 请求体发送 |
| `deviceToken` | `'pfd_' + 48 hex` = **52 字符** | 本地 `config.json` 只存 SHA-256 `tokenHash`；手机写入 `SharedPreferences("pf")` 原 4 键之一 `token` | **绝不入二维码**；V2 模式只通过 ECDH 加密信封下发；`plain-https` 单测模式或旧 6 位码 `/api/pair` 走回环/HTTPS 明文 |
| `relayTicket` | `'rt_' + 32 hex` = **35 字符（35B）** | Broker 内存存 `sha256(ticket)`、`role`、`deviceId?`、`controllerId`、`expiresAt`、`used`；默认 TTL 5 分钟，**单次认证成功即 `used=true`** | R1 6 键响应下发一次性 `relayTicket`；V2 confirm 信封响应**不下发** `relayTicket` |
| `controllerId` | 正式 `'ctl_' + 32 hex` = **36 字符（36B）**，正则 `^ctl_[0-9a-f]{32}$`（`'local'` 仅非正式隔离单测） | `settings.controllerId` 持久化到 `config.json`；新功能开启时启动强制落盘，落盘失败 fail-closed 拒绝 `start()` | R1 6 键与 confirm 8 键均返回；手机 `relay_auth` 声明此字段 |
| HKDF `info` | `'phonefloat-broker-token-envelope-v1'` = **35 字节 UTF-8** | 常量，完整 UTF-8 编码，绝不截断 | 固定参数 |
| `tokenEnvelope` | 7 键 `{ v:1, alg:'ECDH-P256-HKDF-SHA256-A256GCM', ephPubKey, iv, ciphertext, tag, expiresAt }` | `ephPubKey` 65B 未压缩点 base64url（87 字符）；`iv` 12B（16 字符）；`tag` 16B（22 字符）；`ciphertext` 52B（70 字符） | P2 confirm 下发（8 键响应内嵌）；30s 窗口内重取返回同密文 |

**V2 URI 固定格式与长度恒等式**：
`phonefloat://pair?v=2&server=<encServer>&pairingId=<35字符>&secret=<32字符>&exp=<13位毫秒>`。
- `encServer = encodeURIComponent(server)`，要求 `encServer.length <= 200` 且解码后 `server.length <= 200`。
- 纯 ASCII 固定部分恰好 **133 字节** → **整条 URI UTF-8 字节数 === 133 + encServer.length 且 <= 333 字节**。
- **不混放 `code`、不放任何 `token`/`relayTicket`/`relayUrl`/`deviceNonce`**；`deviceNonce` 只能由手机本地生成。

---

## 2. Pairing Broker（`src/pairing-broker.mjs`）现行契约

### 2.1 导出与工厂选项
- 导出 `createPairingBroker(options)`、`sealTokenEnvelope(...)`、`TOKEN_ENVELOPE_ALG`（`'ECDH-P256-HKDF-SHA256-A256GCM'`）。
- 关键 options：`configStore`、`deviceRegistry`、`audit`、`defaultControllerId`（模块默认 `'local'`，正式 `shared-controller` 注入持久 `ctl_` 36 字符）、`strictControllerBinding`（正式接线 `true`：强制 `defaultControllerId` 匹配 `^ctl_[0-9a-f]{32}$` 且 `createPairing` 不得传不同 `controllerId`）、`tokenDeliveryMode`（默认 `'ecdh-envelope'`；`'plain-https'` **仅限显式声明的旧单测/兼容测试使用**）、`maxActiveSessions=256`、`maxTickets=2048`、`maxTombstones=512`、`isDeviceAllowed`（可选函数，正式接线注入 `isDeviceActive`；**仅作用于 `role==='device'`**，绝不影响 `role==='controller'` 票据）。
- 返回方法列表：`createPairing`、`beginPairingOnDevice`、`confirmPairingOnDevice`、`issueDeviceTicket`、`issueControllerTicket`、`revokeDeviceTickets`、`verifyRelayTicket`、`inspectPairing`、`sweep`、`stats`。
- `cleanText` 保留 32–126 可打印字符（含空格与连字符 `-`）并剥离控制符，再 `.slice(0, max)`。

### 2.2 会话状态机与原子单次消费
```text
CREATED ──begin(合法 secret+nonce+clientPubKey)──> AWAITING_DEVICE_CONFIRM
AWAITING_DEVICE_CONFIRM ──confirm(approved=true)──> CONSUMED（先同步占墓碑，再落盘，再封装/返回）
AWAITING_DEVICE_CONFIRM ──confirm(approved=false)──> REJECTED（墓碑，HTTP P2 映射 200 ok:false 3 键 USER_REJECTED）
未消费会话 ──TTL 到期──> EXPIRED（懒过期即时移墓碑）
任意未消费会话 ──begin/confirm 共享 failCount 达 maxSecretFails(默认 5)──> LOCKED（墓碑）
```
- **secret 校验顺序与共享计数**：`begin` 和 `confirm` 都强制校验 `secret`，且共享同一个 `s.failCount`（默认上限 5 次 `PAIRING_LOCKED`）；`begin` **先验 secret 再验 `deviceNonce` 与 `clientPubKey`**（避免向未持有 secret 者泄露 nonce/pubkey 规则）；`confirm` 同样先验 secret 再判状态/nonce。
- `deviceNonce` 一律按原始字符串匹配 `NONCE_RE`（16–128 白名单字符），**绝不 `.trim()`**；重复 `begin` 只有 `deviceNonce` 与已绑定 `clientPubKey` 都一致才幂等返回，否则 `DEVICE_BINDING_MISMATCH`。
- `beginPairingOnDevice({ pairingId, secret, deviceNonce, deviceName, model, platform='android', clientPubKey })` 成功固定返回 **4 键**：`{ ok:true, status:'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt }`；不含 `secret` 回显或 token。
- `confirmPairingOnDevice({ pairingId, secret, deviceNonce, approved })`：
  - `approved !== true && approved !== false`（缺省/非布尔）→ `CONFIRMATION_REQUIRED`（不消费会话）；`approved === false` → `REJECTED` 墓碑并返回 `USER_REJECTED`。
  - `deviceNonce !== s.boundDeviceNonce` → `DEVICE_BINDING_MISMATCH`；会话非 `AWAITING_DEVICE_CONFIRM` 或墓碑非重取命中 → `PAIRING_ALREADY_CONSUMED`/`PAIRING_EXPIRED`/`PAIRING_NOT_AVAILABLE`（墓碑 `REJECTED`/`LOCKED` 后再次访问映射 `PAIRING_NOT_AVAILABLE`）。
  - **原子消费**：`approved === true` 进入同步临界区即同步置 `s.consumed = true` 并移入 `CONSUMED` 墓碑（在任何 `await` 之前），随后生成 `pfd_` token、`deviceRegistry.addDevice({ name, model, platform, tokenHash: sha(deviceToken) })`、`await configStore.save()`。
    - `save()` 返回 false 或 Promise reject（`.catch(() => false)` 兜底）：回滚 `deviceRegistry.remove(rec.id)` 并清除墓碑 `deviceId` 关联，返回 `{ ok:false, errorCode:'PERSIST_FAILED', detail }`；会话**保持已消费墓碑**防重放签发。
    - `plain-https` 模式成功返回 `{ ok:true, pairingId, deviceId, token, deviceName, relayTicket, relayTicketExpiresAt, controllerId }`（仅测试显式开启）。
    - **正式 `ecdh-envelope` 模式成功固定返回 8 键**：`{ ok:true, pairingId, deviceId, deviceName, controllerId, tokenEnvelope, claimWindowExpiresAt, reusedEnvelope:false }`，其中 `tokenEnvelope` 固定 **7 键**（`v,alg,ephPubKey,iv,ciphertext,tag` + `expiresAt`），**绝不含明文 `token` 或 `relayTicket`**。
- **30s 信封幂等重取窗口**：
  - 首次 `confirm` 成功后 `claimWindowExpiresAt = now() + 30_000`，墓碑暂存 `claimEnvelope`、`claimSecretHash`、`claimNonceHash`、`claimWindowExpiresAt`、`claimRetries=0` 等（不含明文 token/secret）。
  - 窗口内携带**相同 `secret` + 相同 `deviceNonce`** 再次 `confirm(approved:true)`：前 **2 次重取**（连同首次最多成功 **3 次**）返回固定 8 键同密文信封且 `reusedEnvelope:true`；错误 `secret` 或错误 `deviceNonce` 拒绝且**不消耗重取次数**。
  - 第 **3 次重取**（第 4 次 confirm）或超过 30s 窗口：返回 `PAIRING_ALREADY_CONSUMED`。窗口到期或设备被撤销（`revokeDeviceTickets`）即调用 `clearTombClaim(t)` 清除全部 claim 字段。

### 2.3 `sealTokenEnvelope` 密码学参数（与 Kotlin `BrokerPairCrypto` 逐字节一致）
- `sealTokenEnvelope({ tokenPlain, clientPubKeyB64url, pairingId, deviceNonce, ephPrivKeyBytes = null, ivBytes = null })` 返回固定 **6 密码学字段** `{ v:1, alg:'ECDH-P256-HKDF-SHA256-A256GCM', ephPubKey, iv, ciphertext, tag }`（`confirm` 内部加 `expiresAt` 组成 7 键）。
- ECDH `prime256v1`（P-256），`clientPubKeyB64url` 必须 **87 字符 base64url、解码 65B、首字节 `0x04` 且在曲线上**（否则 `INVALID_CLIENT_PUBKEY`/抛错）；共享秘密 IKM **左补零到 32B**。
- HKDF-SHA256（RFC 5869）：`salt = SHA256( pairingIdBytes + 0x3A(':') + 完整 deviceNonceBytes )`（向量 90B 输入、SHA-256 后 32B），`info = UTF8('phonefloat-broker-token-envelope-v1')`（**35 字节完整编码**），`L = 32`。
- AES-256-GCM：IV 12B、tag 16B、`AAD = pairingIdBytes + 0x7C('|'，单字节竖线不含反斜杠 0x5C) + 完整 deviceNonceBytes`（向量同为 90B）；完整 UTF-8 不截断。

### 2.4 Relay 票据接口与撤销语义
- `issueDeviceTicket({ deviceId, ttlMs? })` **模块内部返回固定 5 键**：`{ ok:true, deviceId, controllerId, relayTicket, expiresAt }`（**无 `role`、无 `relayUrl`**）；校验注册表存在且 `isDeviceAllowed(deviceId)` 为 true（失败 `DEVICE_NOT_FOUND`）；容量满 `TICKET_CAPACITY`。
- `issueControllerTicket({ controllerId = defaultCtrl, ttlMs? })`：`strictControllerBinding=true` 时若解析出的 `requested` 参数 `!== defaultCtrl` 返回 `INVALID_CONTROLLER_ID`；成功返回 `{ ok:true, relayTicket, expiresAt, controllerId, role:'controller' }`。
- `verifyRelayTicket({ credential, role, deviceId, controllerId })` 判定顺序：
  `credential` 非空 → 哈希查 `t`（无则 `INVALID_CREDENTIAL`）→ `t.used`（是则 `CREDENTIAL_REUSED`）→ 过期 `CREDENTIAL_EXPIRED` → `role !== t.role` 则 `ROLE_MISMATCH` → 声明 `deviceId`/`controllerId` 非空时必须等于绑定值（否则 `IDENTITY_MISMATCH` 且**不烧票**）→ **`t.role==='device'` 时** `safeIsDeviceAllowed(t.deviceId)`（false 返回 `DEVICE_REVOKED` 且**不置 `used`**；`controller` 跳过）→ 全部通过后同步 `t.used = true` 并返回 `{ ok:true, role, ... }`。
- `pruneTickets()` **只删已过期票据**，保留未过期已用票据到 TTL/sweep，以保证重放已用票精确返回 `CREDENTIAL_REUSED`。
- `revokeDeviceTickets(deviceId)` 只删 `t.role === 'device' && t.deviceId === deviceId && !t.used` 的未用设备票并清除该设备墓碑 claim 字段，**绝不动 `controller` 角色票据**。返回 `{ removedCount }`。
- `inspectPairing(pairingId)` 只返回脱敏视图（live：`{ pairingId, state, createdAt, expiresAt, bound, failCount }`；墓碑：`{ pairingId, state, closedAt, deviceId? }`；无则 `null`），**绝不返回 `secret`/`secretHash`/`deviceNonce`/`claimEnvelope`**。
- `stats()` 实际返回 `{ activeSessions, tombstoneCount, consumedTombstones, unusedTickets }`。

---

## 3. HTTP 路由契约（`src/shared-controller.mjs`）

### 3.1 路由挂载与传输门禁 `isTransportSecureForBroker(req)`
- D-07 设备面监听（`devicePort`）：`brokerHttpEnabled === true` 时硬白名单放行 `GET /health`、`POST /api/pair`、`POST /api/pair/broker/begin`、`POST /api/pair/broker/confirm`、`POST /api/relay-ticket`；B1/B2/撤销管理接口在 `devicePort` 上一律 403（且永不注册）。
- management 面：P1/P2/R1 在 `brokerHttpEnabled` 下于通用 `pathname.startsWith('/api/')` 块**之前**挂载（各自内部只 `readJson(req, 4096)` 一次）；B1/B2 与 `POST /api/devices/revoke` 在 `checkApiToken` 之后复用同一解析 `body`（绝不二次读流）。
- `isTransportSecureForBroker(req)`：socket TLS（`encrypted === true`）→ true；非回环 `remoteAddress` → false（即使伪造 `X-Forwarded-Proto: https` 也 false）；回环来源带 `x-forwarded-proto` 时仅当 `trustProxy === true` 且值去空白转小写后**精确等于 `'https'`**（`'https, http'` 等多值拒绝）才 true；回环不带 `x-forwarded-proto` → true（本机直连与 USB `adb reverse`）。**（此纯函数在 2026-12-25 维护轮中保持逐字逻辑不变，既有断言全部原样通过。）**
- **2026-12-25 维护修订（B 类契约对齐用户已批准的 RFC1918 私网 HTTP 策略）**：B1（`/api/pair/broker/create`）与 P1/P2/R1 处理器入口的传输门禁由原单用 `isTransportSecureForBroker(req)` 调整为 **`isPairHttpTransportAllowed(req)`**（`isTransportSecureForBroker(req) || isDirectPrivateLanCleartext(req)`），修复 APP 放开私网 `http://` 后服务端仍对局域网手机返回 `403 HTTPS_REQUIRED` 的跨层断点。`isDirectPrivateLanCleartext(req)` 仅当：① 非 TLS socket；② `socket.remoteAddress` 与 `socket.localAddress` 规范化 `::ffff:` 后均为 `isPrivateLanIPv4`（RFC1918，不含回环/CGNAT/169.254/公网，排除 NAT 回流到本机公网地址）；③ 请求头中 `x-forwarded-proto`、`x-forwarded-for`、`x-real-ip`、`forwarded` 全部不存在（防止局域网反代把公网/外段明文转发进来洗白）时才为 true。不满足时仍返回 **403 固定 3 键 `HTTPS_REQUIRED`**（detail 文案补充「受信 RFC1918 私网直连明文除外」，errorCode/键集不变；P1/P2/R1 提前拒绝分支补 `req.resume()` 防大 body 触发 RST）。D-07 设备面白名单规则不变。
- `readJson(req, 4096)`：非法 JSON 返回 `null` → HTTP 400 固定 3 键；超过 4096B 置溢出标志、排空流而不 `destroy()` socket，保证客户端收到 **HTTP 400 固定 3 键 JSON** 而非 ECONNRESET。

### 3.2 各端点方法与精确键集合
| 端点 | 鉴权与开关 | 成功 HTTP 与响应体 | 失败体规则 |
|---|---|---|---|
| **B1** `POST /api/pair/broker/create` | `brokerHttpEnabled && x-api-token`；`securityDegraded` 503；按 IP `30/60s` | HTTP 200 固定 **5 键** `{ ok:true, pairingId, secret, expiresAt, controllerId }`（供管理端画 QR；不含长期 token） | 固定 3 键（降级 503 `DEGRADED_MODE`；容量 503 `CAPACITY_EXHAUSTED` 带 `Retry-After: 30`；限速 429 `RATE_LIMITED`） |
| **B2** `POST /api/pair/broker/inspect` | `brokerHttpEnabled && x-api-token` | HTTP 200 `{ ok:true, pairing: <inspectPairing 脱敏视图> }`（不存在 404 `{ok:false,detail}`） | 原 2 键 `{ok:false,detail}`（位于通用管理 API 鉴权块内） |
| **P1** `POST /api/pair/broker/begin` | `brokerHttpEnabled` + 传输门禁 + IP 限速 + 非降级 | HTTP 200 固定 **4 键** `{ ok:true, status:'AWAITING_DEVICE_CONFIRM', pairingId, expiresAt }` | **固定 3 键** `{ ok:false, errorCode, detail }`（映射见 §3.3） |
| **P2** `POST /api/pair/broker/confirm` | 同 P1 | HTTP 200：信封成功固定 **8 键**（内嵌 7 键 `tokenEnvelope`）；`approved:false` 取消为 **HTTP 200 固定 3 键** `{ ok:false, errorCode:'USER_REJECTED', detail }` | 除 `USER_REJECTED` 外所有失败均为非 200 **固定 3 键** |
| **R1** `POST /api/relay-ticket` | `brokerHttpEnabled` + 传输门禁 + IP/设备限速 + `Authorization: Bearer <deviceToken>`（**不接受 `x-api-token` 代替**） | HTTP 200 **固定 6 键**（显式逐键构造，禁止 spread）`{ ok:true, deviceId, controllerId, relayTicket, expiresAt, relayUrl }`，其中 `relayUrl` 严格等于经校验的 `getConfiguredRelayPublicUrl()` 原字符串 | **所有非 200 一律固定 3 键** `{ ok:false, errorCode, detail }`（绝不附带票据/URL） |

**R1 十步顺序与 URL 无回退铁律**：
1. `brokerHttpEnabled` 未开启不进入 R1（走原通用 `/api/` 401/404）；2. 传输门禁 `isPairHttpTransportAllowed`（含上节 2026-12-25 私网直连修订）为 false → 403 `HTTPS_REQUIRED`；3. 未认证 IP 失败桶 `peek` 预检 → 429 `RATE_LIMITED`（带 `Retry-After`）；4. `readJson(4096)` 与 `isPlainObject`（否则 400 `BAD_REQUEST`）；5. `Bearer` 经 `findActiveDeviceByToken`（含撤销拦截集）查不到 → 失败桶 `check(ipKey, true)` 记账（10/60s 上限），未超限返回 401 `UNAUTHORIZED`、越限返回 429；6. `body.deviceId` 非空且与反查 `dev.id` 不等 → 403 `IDENTITY_MISMATCH`（不调 `issueDeviceTicket`）；7. 已认证 `deviceId` 限速桶 `12/60s` → 429 `RATE_LIMITED`；8. `getConfiguredRelayPublicUrl()` **只读** `options.relayPublicUrl`（非空优先）或 `configStore.data.settings.relayPublicUrl`，先经 `validateRelayUrlForClient` 校验（非空原串、无首尾空白、`ws:`/`wss:`、`pathname === '/relay'`、无 `search`/`hash`/`username`/`password`、非回环 hostname 必须 `wss:`、回环允许 `ws:` 或 `wss:`）——为空或非法**立即 503 `RELAY_NOT_CONFIGURED`（带 `Retry-After: 30`）且 `issueDeviceTicket` 调用 0 次**（绝不回退 `relayLocalUrl`！）；9. 调 `issueDeviceTicket`（`DEVICE_NOT_FOUND` → 409 `DEVICE_NOT_FOUND`；`TICKET_CAPACITY` → 503 `CAPACITY_EXHAUSTED` 带 `Retry-After`）；10. 显式构造成功 6 键（`relayUrl === validatedRelayUrl`）。
- 电脑侧 `relayClient` 注入 `getUrl` 闭包只读 `(configStore.data.settings.relayLocalUrl) || options.relayLocalUrl || ''`，且只在 `relayEnabled === true` 且本地 URL 非空时创建启动；与 R1 作用域完全隔离。

### 3.3 P1/P2 错误码 → HTTP 映射（除注明外均固定 3 键）

| 内部错误码 | HTTP | 对外 `errorCode` |
|---|---|---|
| JSON 非法 / 超 4096B / 字段类型非 string（或 `approved` 非 boolean） | 400 | `BAD_REQUEST` |
| `INVALID_DEVICE_NONCE` / `INVALID_CLIENT_PUBKEY` | 400 | 同名 |
| `CONFIRMATION_REQUIRED` | 400 | `CONFIRMATION_REQUIRED` |
| `PAIRING_NOT_FOUND` / `PAIRING_SECRET_MISMATCH` | 403 | **`PAIRING_INVALID`**（统一防枚举，detail 固定文案不回显输入） |
| 非私网/公网明文、带代理转发头明文，或非批准私网直连的 `isPairHttpTransportAllowed=false` | 403 | `HTTPS_REQUIRED` |
| `PAIRING_EXPIRED` | 410 | `PAIRING_EXPIRED` |
| `PAIRING_ALREADY_CONSUMED` / `PAIRING_NOT_AVAILABLE` / `DEVICE_BINDING_MISMATCH` / `PAIRING_LOCKED` | 409 | 同名 |
| `USER_REJECTED` | **200** | `USER_REJECTED`（`ok:false` 3 键） |
| `PERSIST_FAILED` | 500 | `PERSIST_FAILED` |
| `PAIRING_CAPACITY` / `TICKET_CAPACITY` | 503 | `CAPACITY_EXHAUSTED`（带 `Retry-After`） |
| 限速 | 429 | `RATE_LIMITED`（带 `Retry-After`） |
| `securityDegraded === true` 时新配对（P1/P2/B1） | 503 | `DEGRADED_MODE`（固定 3 键） |
| `securityDegraded === true` 时旧 6 位码 `POST /api/pair` | 503 | 保留原 2 键兼容形状 `{ ok:false, detail }`（不带 `errorCode`） |

### 3.4 限速（`src/broker-rate-guard.mjs`，F06）
- `createRateGuard({ windowMs = 60_000, maxRequests = 20, maxFails = 10, maxKeys = 10_000, now })` 返回 `{ check, peek }`（零第三方依赖）。
- `check(key, isFailure = false)`：桶懒重置；每次 `requests += 1`，`isFailure` 时 `fails += 1`；`allowed = requests <= maxRequests && fails <= maxFails`；返回 `{ allowed, retryAfterSec, remaining }`（非负整数）。`maxKeys` 满时先清过期桶、仍满则对新 key 保守拒绝（`retryAfterSec >= 1`），防伪造 IP 撑爆内存。
- `peek(key)`：**只读预检**，返回同形状结果且不改桶计数；已有桶时 `allowed = (b.requests < maxRequests && b.fails < maxFails)`（判断余量是否够下 1 次请求）。F02 入口先 `peek`（满额直接 429、不进入业务），得出业务结果后再 `check(ipKey, isFailure)` 单次记账；若记账越限（防御性兜底）本次响应同样改写为 429。精确保证前 20 次请求放行/第 21 次 429 不进 broker，前 10 次安全失败放行/后续失败桶预检 429 不进 broker。
- `X-Real-IP` 采信规则（`resolveBrokerRateLimitIp`）：仅 `trustProxy === true` 且直连 socket 为回环反代（`isLoopbackAddress(remoteAddress)`）时，采信经 `net.isIP` 校验合法的单 IP 字面量 `X-Real-IP`（拒绝多值、带端口、任意字符串）；其余一律用 `socket.remoteAddress`，防止伪造 `X-Real-IP` 绕过限速。

---

## 4. 撤销持久化 WAL、降级状态机与 `R-REV` 闭环（F02 / §七）

### 4.1 磁盘日志与启动顺序
- 日志文件 `<DATA_DIR>/revocations.jsonl`，**只追加 JSON 行** `{ v:1, id, tokenHash, revokedAt }`（只存哈希，不含明文 token）。
- 内存硬拦截集 `blockedDeviceIds` / `blockedTokenHashes` **只增不减**；`persistedRevocationKeys` 在 WAL 串行写队列 `walWriteQueue` 内去重，防止重试写重复行。`walWriteQueue` 串行执行 `open('a') → writeFile → handle.sync() (fsync) → close()`。
- `restoreRevocationsFromDiskSync()` 在 `start()` 第一行同步执行（仅 `testFaultHooks.beforeWalRestore` 测试钩子可在其前 await），**严格先于**初始 `configStore.save()`、`ensurePersistentControllerId`、`startInternalRpcServer`、公共 `listenHttp`、定时器与 `relayClient.start()`：
  - 文件不存在（`ENOENT`）正常跳过；其它任何读取 IO 错误、或**任何非空坏行 / 部分写入残行 JSON 解析失败** → 抛异常使 `start()` reject → `server.mjs` `process.exit(1)`（宁可拒启动也不丢弃可能的撤销意图；部分写入残行测试断言拒启动而不是跳过）。
  - 合法记录加入 `blocked*` 集合并去重，对 `configStore.data.devices` 原地 `splice` 过滤掉所有已撤销设备。
  - 恢复后再执行初始 `save()` 清理磁盘 `config.json` 镜像；但 `revocations.jsonl` 保留为权威防复活依据（即使 `config.json.bak` 含旧设备，主文件损坏回退读 `.bak` 后仍被 WAL 过滤）。

### 4.2 `revokeAndRemoveDevice(id)` 固定 8 键与 4 状态枚举
所有路径显式逐键构造固定 **8 键**：`{ ok, deviceId, journalPersisted, configCleaned, runtimeBlocked, revocationStatus, errorCode, detail }`。WS `forgetDevice` 与 HTTP `POST /api/devices/revoke`（`x-api-token` 管理鉴权，仅 management 面）共用此入口。

| `revocationStatus` | 触发 | 字段与行为铁律 |
|---|---|---|
| `PERSISTED` | WAL fsync 成功且 `configStore.save()` 成功 | `ok:true, journalPersisted:true, configCleaned:true, runtimeBlocked:true, errorCode:null` |
| `PERSISTED_CONFIG_PENDING` | WAL fsync 成功但 `config.json` `save` 失败（返回 false 或抛错） | `ok:false, journalPersisted:true, configCleaned:false, runtimeBlocked:true, errorCode:'CONFIG_SYNC_PENDING'`；**不进入 `securityDegraded`**（WAL 已持久，重启仍安全） |
| `REVOCATION_PERSIST_FAILED` | WAL 追加/fsync 抛错 | `ok:false, journalPersisted:false, configCleaned:false, runtimeBlocked:true, errorCode:'REVOCATION_PERSIST_FAILED'`；**跳过 `configStore.save()`**（不把未落 WAL 的删除写进主配置/备份），内存 `blocked*` **不回滚**，进入 `securityDegraded=true`，暂停新配对但不中断既有正常设备指令；后台按 `revocationRetryIntervalMs`（默认 15s，可配）自动重试（也可 `retryPendingRevocationsNow()` 手动触发）；重试成功后清 `securityDegraded=false`、补 `save` 且 WAL 中该记录恰好 1 行（Set 去重） |
| `NOT_FOUND` | 注册表查无此 `id` | `ok:false, journalPersisted:false, configCleaned:false, runtimeBlocked:false, errorCode:'DEVICE_NOT_FOUND'`；**0 写盘操作**（不写 WAL、不调 save） |

- 踢线与断开顺序（避免 `ws-codec` `if (client.closed) return` 吞帧陷阱）：先 `removeDeviceSocket`（结算本 socket 在途 pending 为 `UNKNOWN`）→ `sendJson({type:'error', detail:'device_removed'})` → `close(4412, 'device_revoked')` → 兜底清理。`sendControl` 发送 `relay_kick_device` 用 `try/catch` 包裹，返回 false 或抛异常只记 `device.revoke_kick_deferred` 审计，**绝不回滚本地删除或拦截集**。
- `isDeviceAllowed` / `isDeviceActive` / `findActiveDeviceByToken` 统一覆盖 `/device` 升级（Bearer 优先 `?token=` 回退）、R1、`handleDeviceMessage` 首行守卫、`attachVirtualDevice` 与 `handleVirtualDeviceMessage` 入口。离线快照携带已撤销设备时：拒绝挂载、`close` 虚拟客户端、按 3s 节流补发 `relay_kick_device`。
- **物理极限窗口（`BLOCKED-REV-DISK`）**：若撤销时连 WAL 也写失败且未重试成功，进程即被 `SIGKILL`/断电，磁盘上既无新 `config.json` 也无 WAL 记录，重启后该设备会重新出现。测试以真实 `SIGKILL` 实证了该窗口存在；因此 `REVOCATION_PERSIST_FAILED` 绝不当作撤销持久化成功，返回 `ok:false` 并告警。

### 4.3 诊断与 `publicState`
- `publicState()` 新增非敏感布尔 `securityDegraded`（旧前端只读已知字段不受影响）。
- 返回对象新增：`pairingBroker`、`revokeAndRemoveDevice`、`retryPendingRevocationsNow`、`getRevocationDiagnostics()`（每次返回新对象 `{ securityDegraded, revocationRestoredPerfMs, firstListenPerfMs, revocationRestoredAtMs, firstListenAtMs, bootSteps:[...], pendingPersistCount }`）、`isTransportSecureForBroker`，以及只读 getter `relayClient`、`localControllerId`、`internalRpcPort`。
- `stop()` 顺序：清 `heartbeatTimer`/`brokerSweepTimer`/`revocationRetryTimer` 所有定时器 → 先 `await relayClient.stop()` 停出站隧道 → 关内部 RPC server / 本地 HTTP server / 残余客户端连接 → `configStore.flush()` 与 `auditLog.flush()`。

### 4.4 同机跨进程内部验票 RPC（`INTERNAL_BROKER_SECRET`）
- `INTERNAL_BROKER_SECRET` 非空（要求 ≥32 字符）时，`start()` 在 WAL 恢复完成后、公共 `listenHttp` 前启动 `http.createServer` 绑定 **`127.0.0.1` 的 OS 随机端口（`port:0`）**，提供 `POST /internal/broker/verify-relay-ticket`。
- 三重保护：强制 socket `remoteAddress` 为回环（永不采信转发头）；Header `Authorization: Bearer <secret>` 以 sha256 + `timingSafeEqual` 比对；请求体 `readJson(4096)` 与失败限速。鉴权失败/非回环/限速用 401/403/429，body 非法用 400，业务结果（无论接受或拒绝）统一 **HTTP 200** 最小结果 `{ ok:true, role, deviceId?, controllerId }` 或 `{ ok:false, errorCode }`。
- 客户端 `createInternalBrokerRpcVerifyAuth({ endpointUrl, secret, timeoutMs = 2000 })`：强制 `http:` 且回环 host、secret ≥32（否则构造时抛错）；用内置 `fetch` + `AbortSignal.timeout(timeoutMs)`（默认 2s < Relay 默认验票超时 3s）；任何非 200、超时、网络错、非法 JSON 一律捕获返回 `{ ok:false, errorCode:'AUTH_UNAVAILABLE' }`（fail-closed，绝不本地放行）。
- 跨公网 VPS Relay（另一台公网机）到家庭 NAT 后本地 Broker 的在线验票通道未选定/未实现，标 **`BLOCKED-B`**（AP-6c 冻结）；同机回环跨进程拓扑不受阻塞且已由独立 OS 子进程测试验证。

---

## 5. Relay Server 与 `relay-client`（F04 / F03）

### 5.1 `relay/relay-server.mjs`（F04）
- 保持硬限制 `host === '127.0.0.1'` 且 `port === 0`、路径仅 `/relay`、`ws` `perMessageDeflate:false`、不托管管理页（其它 HTTP 404，非 `/relay` 升级 403）、首帧 `relay_auth`（否则 4401）。
- **复合设备键** `devKey(controllerId, deviceId) = "${controllerId}:${deviceId}"`：`devicesById` 所有存取（认证写入、同命名空间顶号、快照循环、`relay_to_device` 路由、close 引用核对 `devicesById.get(dKey) === s`）全部使用复合键；快照与 `relay_from_device` 输出给控制器的 `deviceId` 仍为**裸 `s.deviceId`**。
- `hasDeviceUnderOtherController(deviceId, myControllerId)`：目标只存在于他人命名空间时返回 `NOT_BOUND`（跨控制器越权拒绝），完全不存在时路由回 `PEER_OFFLINE` / kick 幂等静默。
- **顶号与防互踢**：只有**同一 `controllerId` 下相同 `deviceId`** 的新连接才顶掉旧会话（旧 socket close `4409` reason `'replaced_by_new_session'`）；不同 `controllerId` 下同名 `deviceId` 互不顶号、互不串路由。`controllersById` 仍按 `controllerId` 唯一会话与 `4409` 防劫持。
- **`relay_kick_device`（仅认证为 `controller` 角色可发）**：`{ type:'relay_kick_device', deviceId }`：
  - 本命名空间存在该设备且在线：向手机发 `{ type:'error', detail:'device_removed' }` 并 `closeSessionSocket(dev, 4412, 'device_revoked')`，记 `device.kick_requested`；
  - 本命名空间无此设备但他人命名空间存在同名：回 `NOT_BOUND` 路由错误，绝不踢他人设备；
  - 不存在：`return` 幂等静默收敛。
- 设备上行 `DEVICE_UPLINK_TYPES = {'hello','ack','pong','volume','ping'}`（其余 `relay_*` 伪造帧忽略并记 `device.invalid_type`）；会话级只缓存最近一条 `hello`（≤16KB，不缓存 `cmd`/`ack`/`volume`），控制器接入快照后同步给控制器。

### 5.2 `src/relay-client.mjs`（F03，**源码 0 import**）
- 保持 **0 `import` 语句**（URL 解析用全局 `URL`）；继续使用注入式 `getUrl`、`getCredential`、`webSocketFactory`、`bridge`。
- **非回环 WSS 门禁**：`connect()` 在调用 `getCredential()` 与 `webSocketFactory` **之前**用全局 `URL` 解析目标地址：仅允许 `wss:`，或回环 hostname（`127.0.0.1`/`localhost`/`[::1]`）的 `ws:`；非回环 `ws://` 不建 socket、**不调用 `getCredential()`**、不签票，触发 `onStatus({ event:'insecure_ws_rejected' })` 后按退避等待重试。
- **`sendControl(obj)`**：只放行 `obj?.type === 'relay_kick_device'` 且 `typeof obj.deviceId === 'string'` 的消息，调用 `rawSend(obj)` 并返回其布尔结果（`true` = 已交 socket 发出；`false` = 离线或缓冲超限未发出）；其它类型直接返回 `false`；**离线/失败绝不缓存、绝不重连补发**。

---

## 6. Android 端契约（F10–F14）

### 6.1 纯 Kotlin `BrokerPairPayload.kt`（F13）
- 顶层 `sealed class PairPayload` 精确 3 子类：`Legacy(server, code)`、`Broker(server, pairingId, secret, expiresAt: Long)`、`Rejected(reason)`。
- `BrokerPairPayloadParser.parse(query: Map<String, String?>, nowMs: Long, releaseBuild: Boolean = true): PairPayload`：
  - `v` 为 `null` 或空串 → Legacy 分支（拒混入 `pairingId`/`secret`/`exp`；`isAllowedPairServerUrl` 通过且 `code` 匹配 `^\d{6}$`）。
  - `v == '2'` → V2 严格键白名单 `{v, server, pairingId, secret, exp}`（其它任何键含 `code`/`token`/`relayTicket` 均 `Rejected`）；校验 `server` URL 白名单、`pairingId` 35 字符正则、`secret` 32 字符正则、`exp` 13 位数字字符串且 `exp` 位于 **`(nowMs - 5000, nowMs + 600_000]`**（左开右闭）以及 `encServer.length <= 200`、`server.length <= 200`、URI UTF-8 字节数 `== 133 + encServer.length` 且 `<= 333`。成功返回 `PairPayload.Broker`。
  - 其它任何非空 `v` → `Rejected`（不降级为 Legacy）。
- `isAllowedPairServerUrl(rawUrl, releaseBuild = true)`：`https://` 合法且 `java.net.URI` 解析 `host` 非空、无 userinfo、无 fragment（含 `#` 即拒）、无 query、无控制符/空白、长度 ≤200 → true；`http://` 仅 `host` 为 `127.0.0.1`/`localhost`/`::1`（含 `[::1]`）→ true；**其它一律 false，`releaseBuild` 参数绝不放宽非回环 HTTP**。
- 纯 Kotlin 实现，零 `import android.*` 与 `import org.json`（JVM 单测已核实）。

### 6.2 纯 JCA `BrokerPairCrypto.kt`（F12）
- `data class TokenEnvelopeDto(val v: Int, val alg: String, val ephPubKey: String, val iv: String, val ciphertext: String, val tag: String, val expiresAt: Long)`（7 字段）。
- `BrokerPairCrypto` 公开方法固定 4 个：`generateDeviceNonce(): String`（43 字符）、`generateEphemeralKeyPair(): KeyPair`（`secp256r1`）、`encodeUncompressedPublicKey(publicKey: PublicKey): String`（87 字符 base64url，65B 点）、`decryptTokenEnvelope(privateKey: PrivateKey, envelope: TokenEnvelopeDto, pairingId: String, deviceNonce: String): String`（**固定 4 参数**）。
- 解密内部铁律：校验 `v==1`、`alg == TOKEN_ENVELOPE_ALG`；`ephPubKey` 校验 87 字符/65B/`0x04`/坐标范围与 P-256 曲线方程；`iv` 12B、`tag` 16B；`Mac("HmacSHA256")` 手写 RFC 5869 extract+expand（salt = SHA-256 的 32B 输入作 HMAC key，`info` 35B）；IKM 左补零 32B；AAD `pairingId UTF8 + byteArrayOf(0x7C) + deviceNonce UTF8` 完整拼接不截断；AES-256-GCM 拼接 `ciphertext + tag` 传 `doFinal`；解出字符串必须匹配 `pfd_[0-9a-f]{48}`（52 字符）否则抛异常拒绝。另有 `internal` 确定性加密 helper 仅供正向固定向量比对测试使用。

### 6.3 `MainActivity.kt`（F10）
- `applyPairPayload` 先拒绝非 `phonefloat://pair` scheme/host 与重复 query 参数，再调 `BrokerPairPayloadParser.parse(queryMap, nowMs, true)`：`Legacy` 走原逻辑；`Broker` 存内存 `PendingBrokerPair`（预生成 43 字符 `deviceNonce` 与临时 EC 密钥对供重试复用）、`codeEt.setText("")`、弹 `showBrokerPairConfirmDialog`；`Rejected` 清内存并 toast「二维码内容不对：…」退出，不发网络请求。
- `startBrokerPair` 顺序：用户点「确认授权并连接」→ 校验 URL 与未过期 → `POST begin` → `POST confirm` → 在清内存前用 `decryptTokenEnvelope(kp.private, envelope, p.pairingId, p.deviceNonce)` 解密 → 原子 `commit()` 写原 prefs **4 键**（`serverUrl, token, deviceId, deviceName`，写失败不启动服务）→ 清零内存 secret/nonce/keypair 引用 → `startConnectionService()`。
- 响应丢失重试：仅捕获 `IOException`，**最多重试 2 次**（共最多 3 次请求）、仅在窗口起点起 **≤20s** 本地保守窗口内、每次发送**完全相同的 body 字符串**；任何非 2xx 或 `ok != true` 业务拒绝（含 HTTP 200 `USER_REJECTED`）立即抛 `BusinessPairException` 停止不重试。失败绝不清空或覆盖旧 prefs 绑定；取消尽力 POST 一次 `approved:false` 并清内存，不改旧 prefs。
- `handlePairIntent` 同时执行 `intent.setData(null)` 与 `setIntent(intent)` 防 `onResume` 重放。`startPair()` URL 校验用 `BrokerPairPayloadParser.isAllowedPairServerUrl(base, true)`。`isAccessibilityEnabled()` 用精确 `ComponentName` 包名与完整类名比对替代 `contains`；无障碍按钮文案读 `getString(R.string.acc_label)`。
- `SharedPreferences("pf")` 4 键、`ScanActivity.kt`、`AndroidManifest.xml` 零改动。

### 6.4 纯 `RelayAuthSession.kt`（F14）与 `PhoneConnectionService.kt`（F11）
- 顶层 `sealed class Action` **精确 7 种子类**（编译期 `when` 无 `else` 穷举验证）：`FetchTicket(delayMs=0L)`、`SendTicket(ticket)`、`SendHello`（object）、`RetryWithFreshTicket(delayMs)`、`SuspendMs(delayMs)`、`ClearTokenAndStop`（object）、`StopAuthError(reason)`。
- `RelayAuthSession` 成员签名：`var attempts: Int`（`private set`）、`setTicket(ticket, expiresAtMs)`（重置 `dispatched=false`/`authenticated=false` 但**不清 `attempts`**）、`hasUsableCachedTicket(nowMs)`（精确 `!dispatched && ticket非空 && nowMs < expiresAtMs - 30_000`）、`onTcpOpen(nowMs)`（不清 `attempts`）、`onBeforeSendAuth(ticketToSend): Boolean`、`onAuthResult(ok, errorCode, nowMs): Action`、`onSocketClosed(closeCode, detailDeviceRemoved=false, isReplacedError=false, nowMs): Action`。
- 迁移规则：
  - `onAuthResult(true, ...)`：`attempts=0`、清本地票引用、返回 `Action.SendHello`。
  - `onAuthResult(false, code, ...)`：失败计数递增（同一 socket 只计一次）；`CREDENTIAL_EXPIRED`/`CREDENTIAL_REUSED`/`INVALID_CREDENTIAL`/`AUTH_REQUIRED`/`AUTH_TIMEOUT` → `RetryWithFreshTicket`（指数退避 1s/2s/4s…封顶 30s）；`IDENTITY_MISMATCH`/`ROLE_MISMATCH` → 幂等终态 `StopAuthError`（停止报错不清 token）；`DEVICE_REVOKED` → 幂等终态 `ClearTokenAndStop`。
  - `onSocketClosed`：`closeCode==4412` 或 `detailDeviceRemoved` **任一独立条件** → 幂等 `ClearTokenAndStop`（终态后后续回调仍返回同一终态 Action）；`closeCode==4409` 或 `isReplacedError` → `SuspendMs(60_000 + floorMod(nowMs, 10_000))`（≥60s）；`closeCode==4401`（含未收到 `auth_result` 直接 4401）→ `RetryWithFreshTicket` 重新换票并计一次失败；`4400` → `StopAuthError`；普通网络断开 `1006` 等 → `FetchTicket`（带退避）。
- `PhoneConnectionService`：`transportMode` 从 prefs 只读（可选键 `transportMode`，默认 `'auto'`，不写原 4 键）。所有通道切换统一 `generation++`、移除重连回调、关旧 socket，回调首行 `if (gen != generation || stopped) return`。
  - `connectDirect`：只连 `/device`（非回环强制 `https→wss`；非回环 `http` 明文拒绝发送 token），保留原 Bearer 优先与 401 query-token 单次回退，`onOpen` 发 `hello`（直连 `attempts=0`），绝不发 `relay_auth`。
  - `connectRelay`：后台线程 POST `$base/api/relay-ticket`（Header `Authorization: Bearer <deviceToken>`，body `{}`），HTTP 200 且 `ok` 为 true 时显式读取全部 6 键并校验类型、`relayTicket.startsWith("rt_")`、`deviceId` 与本地 prefs 一致（不一致 `IDENTITY_MISMATCH` → `StopAuthError`）、`isValidRelayWsUrlForDevice(relayUrl)`。
  - URL 零回退：WS 只连接 `bundle.relayUrl`（本次 R1 下发），**不读 `prefs.relayUrl`、不由 `serverUrl` 拼 `/relay`、不把 `/device` 当 Relay 发 `relay_auth`**，WS 请求头也不携带长期 `deviceToken`（只发一次性 `relay_auth` 帧 `{type:'relay_auth', role:'device', credential, deviceId, controllerId}`）。
  - Relay `onOpen` 不清 `attempts`、调用 `relaySession.onTcpOpen(now)`；在 `SendTicket` 分支先 `onBeforeSendAuth` 成功才发送 `relay_auth`；只有 `relay_auth_result.ok`（`onAuthResult` → `SendHello`）后才发送 `hello`（`protocolVersion:2` 与 `capabilities` 原样含 `mediaSession` 等）。`auto` 模式 R1 非致命失败设置内存冷却（尊重 `Retry-After` 且 ≥30s）并调 `connectDirect()` 回退直连；`device_removed`/`4412` 幂等清 token 停止；`execute`/`handleCmd`/`DedupeStore`/`mediaSession`/`CommandTimeBudget` 与 V1/V2 ACK 形状全部保留。

---

## 7. Web（F08/F09）与 GitHub 更新模块契约摘要

- Web：`web/index.html` 新增 `pairQrModeSelect`（默认 `legacy`）、`btnBrokerPairRefresh`、`pairQrModeHint`、`pairBrokerStatus`、`pairSecurityDegraded` 共 5 个新 DOM ID，基线 96 个旧 DOM ID 全部保留。`web/office.js` 默认 `legacy` 二维码 payload 与基线公式逐字节一致；`broker` 模式用 `x-api-token` POST B1 在闭包内存拼 V2 URI（ECC `M` 画码），`qrCacheKey` 纳入 `mode`、`pairingId`、`expiresAt`、`publicUrl`；通过 B2 `/api/pair/broker/inspect` 每 800ms 轮询展示 CREATED/AWAITING_DEVICE_CONFIRM/CONSUMED/REJECTED/EXPIRED/LOCKED/降级失败状态；终态与过期清除内存 secret 并隐藏二维码，绝不回退画 legacy 码代替失败的 broker 码；`secret` 零 `localStorage`、零 `sessionStorage`、零 `S.pairCode`、零 WS 广播、零 DOM innerHTML 明文。
- GitHub 更新（追加需求）：`UpdateCheckerCore.kt`（零 `android.*`/`org.json`）负责 `normalizeRepo`（仅 `github.com` 或裸 `owner/repo`）、GitHub Releases API URL（`https://api.github.com/repos/<owner>/<repo>/releases?per_page=20`）、严格限深 64/限 4MB JSON 解析、SemVer 比较（过滤 draft/按开关过滤 prerelease、忽略 `+build`、支持 `v` 前缀）、发布页与 APK 下载 URL 白名单（`https://github.com` 发布页；`github.com`/`objects.githubusercontent.com`/`release-assets.githubusercontent.com`/`github-releases.githubusercontent.com` 且路径以 `.apk` 结尾的下载地址）与文件名消毒。`MainActivity` 设置存 `SharedPreferences("pf_update")`（`githubRepo`/`autoCheck`/`allowPrerelease`），下载走系统 `DownloadManager` 存 `Environment.DIRECTORY_DOWNLOADS` 由用户手动点击安装；`AndroidManifest.xml` 0 改动、不用 FileProvider。
- 自动发版工作流 `.github/workflows/release-apk.yml`：推送 `v*` tag 或 `workflow_dispatch` 触发；对齐 CI 内 `versionName`/`versionCode` 到 tag SemVer → `testDebugUnitTest` 门禁 → `assembleDebug` → `gh release create` 上传 `phonefloat-<tag>.apk` 并生成更新日志（tag 含 `-` 自动标 `--prerelease`；已有 Release 用 `--clobber` 幂等覆盖同名资产）。
