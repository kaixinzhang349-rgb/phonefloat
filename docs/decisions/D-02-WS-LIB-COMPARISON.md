# D-02 技术比较：VPS Relay 是否引入 `ws` 等 WebSocket 库

依据：新指令 D-02「新 VPS Relay 独立评估是否使用成熟 WebSocket 库……**先提交技术比较，再决定是否实施**」。
本文仅提交比较与建议，**不代表已决定引入依赖**；B 阶段本地 Node 继续零第三方依赖，VPS Relay 本批不实施。

---

## 一、候选方案对比

| 维度 | 方案 R1：VPS Relay 独立使用 `ws`（推荐候选） | 方案 R2：复用本地零依赖手写帧解析（B 加固后的 `ws-codec`） | 方案 R3：其他框架内置 WS（如 `uWebSockets.js` / Fastify 插件等） |
|---|---|---|---|
| 部署与运行时依赖 | `ws` 纯 JS（可选原生加速 `bufferutil` 不装也能跑，纯 JS fallback），跨平台免编译 | 0 npm 依赖，但需在本地 Node 与 Relay 之间同步维护一份代码 | 常带原生 binding（`uWebSockets.js` 二进制随平台下载），交叉构建/容器平台约束多 |
| 协议正确性与边缘情况 | 久经生产考验：完整处理分片、控制帧交错、UTF-8 校验（`utf-8-validate` 可选）、关闭码、ping/pong、permessage-deflate（可关闭） | B 会修常见项（mask/RSV/FIN/opcode/长度上限/分片/控制帧），但面对公网畸形报文、慢速分片滴灌（Slowloris）、异常关闭序列时，**仍是我们自己维护的边缘用例责任** | 成熟度高，但引入整套框架心智与许可差异 |
| 安全审计面与 CVE 管理 | 代码公开、社区审查多；但 `ws` 历史上也出过 ReDoS/DoS CVE（如 GHSA-3h5v-q93c-6h6q 等影响特定版本），**必须锁定到当前最新安全版本**并订阅 `npm audit` / GitHub Advisory | 没有第三方供应链 CVE 面，也没有版本可升级跟踪——**但漏洞发现全靠我们自己测试**，出了 DoS 在公网 VPS 上是自己背锅 | 需单独评估各自供应链历史 |
| 许可证合规（MIT 项目） | `ws` 为 **MIT 许可证**（需在 `THIRD_PARTY_NOTICES.md` 收录版权与许可证全文副本，并遵守 LICENSE 要求） | 自写代码，无新增第三方许可 | `uWebSockets.js` 为 **Apache-2.0**（带专利授权条款与 NOTICE 要求，比 MIT 合规动作多） |
| 包体与安装要求 | 装 1 个纯 JS 包，`package-lock.json` 锁定；Dockerfile 多一步 `npm ci --omit=dev` | 零安装，镜像直接 `COPY` | 可能需拉预编译二进制或联网构建 |
| 架构隔离（D-02 硬要求） | 放在**独立 `relay/` 目录**的独立 `package.json` + `package-lock.json`，本地 `server.mjs` 与根 `package.json` 完全不变 | 本地与 Relay 共用 `src/ws-codec.mjs` 最简单，但若 Relay 放 `relay/` 独立包也可通过构建拷贝或软链共享（需小心部署打包漏文件） | 同 R1 隔离方式 |

## 二、核心权衡判断

1. **为什么本地 B 阶段坚持手写加固而 VPS Relay 建议倾向用 `ws`？**
   - 本地电脑 Node 运行**自己的可信前端**与**自己已配对手机**，B 阶段加固后的 `ws-codec`（64KB 上限、严格 mask/RSV/FIN、分片与慢消费保护）在零依赖约束下风险可控；同时保留 `CONTRIBUTING.md`「本地零依赖」传统，无安装门槛。
   - VPS Relay 是**直接暴露在公网互联网上的 7×24 服务**（`Internet → Nginx → Relay`），虽然 Nginx 在前，WebSocket 升级之后所有帧字节流是**直达 Relay 进程**的，Nginx 不会替 Relay 校验 WS 帧 mask 或分片格式。公网上任何扫描器都能对 `/device` 和 `/relay` 发起畸形帧/慢速分片攻击。在这种位置，使用一个经过大规模公网考验的协议解析器（`ws`）比长期自研维护解析器**工程风险更低**。
2. **引入 `ws` 必须同时满足的约束（若用户批准方案 R1）**：
   - 只放在独立的 `relay/package.json`（例如精确版本号 `"ws": "<审核时最新安全版本>"`，**不带 `^` 前缀**），根目录 `package.json` 保持零 `dependencies`；生成并提交 `relay/package-lock.json`（本地测试安装也使用 `npm ci`）。
   - 关闭不必要的扩展与高开销项：`new WebSocketServer({ perMessageDeflate: false, maxPayload: 65536, handshakeTimeout: 5000 })`（关闭压缩防 CRIME/解压炸弹与 CPU 放大；`maxPayload` 强制 64KB；握手超时防半开连接堆积）。
   - 连接与消息双层限流：`perSocket` 令牌桶 + 单 IP 并发连接上限（在 Relay 自己的代码里做，`ws` 不带业务限流）+ `socket` 写缓冲高水位断开慢消费者。
   - 许可证清单更新：在根 `THIRD_PARTY_NOTICES.md` 和 `relay/` 中完整附上 `ws` 的 MIT 版权与许可证文本，并记录精确版本号与来源 npm registry。
   - 安全测试必过（在引入前写好负例测试，不连 VPS、本地回环跑）：
     - 超过 `maxPayload` 的消息自动关闭 `1009`；
     - 慢速发半个帧后挂着不发的连接在超时后被回收（`ws` 的 `WebSocketServer` 本身不管消息间空闲超时，需我们在 Relay 实现握手后 idle/heartbeat 超时定时器关闭未在限定时间发完消息或心跳超时的连接）；
     - 非法关闭码 / 非 UTF-8 文本 / 未掩码客户端帧由库正确关闭 `1002` 且进程不崩；
     - 模拟 500 个并发未认证连接在握手后不发 `auth` 消息，全部在 auth 超时窗口内被关闭且不耗尽内存。
   - 本地 `server.mjs` 与 `src/` **绝不 `import 'ws'`**（用静态检查测试或 grep 门禁守住 D-02）。

3. **方案 R2（Relay 也不引入 `ws`，复用 `ws-codec`）什么时候更合适？**
   - 如果您对 VPS 上任何 npm 供应链都极度敏感、或希望 Relay 以单个 tar/镜像文件零 `npm install` 离线部署，选 R2 也完全可行——前提是接受我们自己为公网解析器写齐上述全部模糊测试（fuzz/畸形帧语料测试），并承担后续帧解析维护责任。

## 三、给用户的建议与待决项

- **建议**：VPS Relay 采用 **方案 R1（`ws` 锁定精确版本 + 关闭压缩 + 64KB maxPayload + 独立 `relay/package.json`）**，本地 Node 保持零依赖。这是安全性、维护成本与合规成本最平衡的选择。
- **请用户回复**（进入 C/Relay 开发前决定即可，不影响本次 G0+B）：
  - `D-02 Relay 选型 = R1（用 ws）` 或 `R2（零依赖复用加固解析器）`；若选 R1，批准在**隔离副本的 `relay/` 子目录**（仅隔离开发用，不碰 VPS）执行 `npm install` 生成 `package-lock.json` 并联网下载该 npm 包。
