# G0 基线保护报告与基线测试报告

执行依据：《全面审查与实施指令》第四节 G0 十项要求、第十一节任务 C/D。
执行时间：2026-12-25（工作区本地时间，UTC+8）。
最高纪律：**缺少真机基线、配置备份、签名信息一律标 BLOCKED / 待补测，不假设、不伪造数据。**

---

## 一、G0 十项要求逐条状态

| # | G0 要求 | 状态 | 证据与说明 |
|---|---|---|---|
| 1 | 对原始导出 ZIP 重新计算 SHA-256 | **已完成（PASS）** | `D:/Downloads/PhoneFloat-v0.2.5-export.zip` 重新计算 SHA-256 = `c6610bcd35c27af36a277d922b008c6996231d785798627206a6d706113535ce`，与阶段 A 记录完全一致，原包未被修改。 |
| 2 | 创建独立工作副本 | **已完成（PASS）** | 隔离工作副本位于 `D:/app/2026-12-25-10-01-03/work/phonefloat/`，由只读解包目录 `_audit_extract/phonefloat/` 复制而来（47 个文件，不含任何运行时 `data/` 或 `node_modules/`），与原电脑运行目录完全隔离（本机未发现 5173 监听，也未读取任何原电脑运行目录）。只读审计原件 `_audit_extract/` 保持不动。 |
| 3 | 建立 Git 仓库并提交原始基线 | **已完成（PASS）** | 在 `work/phonefloat/` 执行 `git init -b main`（仓库本地 `user.name`/`user.email`、`core.autocrlf=false`，不改全局 git 配置）。原始基线 commit：**`dcf578dc612d31a3272ab959077448a3243a662e`**（message: `chore(g0): import pristine PhoneFloat v0.2.5 export baseline (unmodified source)`），提交 47 个未修改源文件，`git status` 干净。提交后逐文件核对 SHA-256 与原始 ZIP 内 `phonefloat/` 47 项**0 差异**。 |
| 4 | 对 49 个原始文件生成哈希清单 | **已完成（PASS）** | 清单文件：`BASELINE_SHA256SUMS.json`（已提交在仓库根）。包含全部 **49** 个原始 ZIP 条目的 `sha256`、`size`、`inGitRepo`、`repoPath` 映射：47 个 `phonefloat/` 下文件在 Git 中，2 个包级文件（`PhoneFloat-0.2.2-debug.apk`、`PhoneFloat-v0.2.5-导出说明.md`）哈希在清单内记录（APK 被 `.gitignore` 的 `*.apk` 规则排除属合理设计，二进制未入库，原件保留在 `_audit_extract/` 可核验）。`_audit_extract/` 49 文件复核 0 差异、无多余文件。 |
| 5 | 备份现有配置文件（如果用户提供） | **BLOCKED（未提供，未伪造）** | 用户未提供原电脑正在使用的 `data/config.json`；导出包内也不含 `data/config.json`（仅源码默认结构）。按纪律未去读取、复制或覆盖任何现有生产配置文件，也未假设其内容。代码对旧配置结构的兼容性仅通过**合成临时测试配置**在临时 `DATA_DIR` 验证（不冒充生产备份）。 |
| 6 | 确认真实运行环境 | **部分确认（本机环境已确认；原电脑运行态 BLOCKED）** | **本机环境已核实**：Windows（win32）、Node `v22.23.4`（支持内置 `WebSocket` 与 `fetch`）、Git `2.55.0.windows.3`、Chrome（`C:/Program Files/Google/Chrome/Application/chrome.exe`）与 Edge 均存在；`adb` / `docker` / `java` / `gradle` / `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `JAVA_HOME` / `rustc` / `cargo` 均不在 PATH 或环境变量中（仅做 `PATH`/文件存在性查询，未执行 `adb` 或 `docker`）。端口监听快照（`netstat -ano`）：`5173`、`7000`、`7010` **均无监听**。无法确认这台 Win 工作机是否就是“原电脑”，也未触碰原电脑正在运行的 PhoneFloat 进程，故原电脑实时进程状态标 **BLOCKED**。 |
| 7 | 记录真机 APK 版本和证书指纹 | **部分完成（包内参考 APK 已记录；真机实装 APK 标 BLOCKED）** | **包内参考 APK**（只读解析）：`versionCode=3`、`versionName=0.2.2`、包名 `com.phonefloat.remote`、APK Signature Scheme v2、证书 `CN=Android Debug, O=Android, C=US`、证书 SHA-256 `642c90a01e8e83c60c5b6eb2bcdc8b773cd835bc3be950dfa7baa8311b4ac2d9`、APK 文件 SHA-256 `eea02ed09a35a345ca1dccf44536663174385280b3310c74b65ad91233cbb9f9`。**真机实际安装的 APK 版本与证书指纹未获取（BLOCKED）**——不能假设手机实装的就是这份包内文件（`README.md:152` 作者曾标未真机验证，而用户当前真机可用）。`debug.keystore` 是否存在与匹配（D-05）同为 **BLOCKED**。 |
| 8 | 记录现有连接方式 | **部分完成（代码/配置层面的既定方式已确认；真机当前实际地址 BLOCKED）** | 已确认设计链路：手机 `PhoneConnectionService` 以单个 `serverUrl` 拼 `/device?token=` 出站 WSS 连接，经公网 Nginx 443 → `proxy_pass http://127.0.0.1:7010` → frps → frp 隧道 → 电脑 frpc → `127.0.0.1:5173`（`deploy/frpc.toml:11-13`、`deploy/nginx-phonefloat.conf:16,23`）。**用户手上真机当前保存的 `serverUrl` 与活跃链路**因禁止读取真机数据而标 **BLOCKED**。 |
| 9 | 记录现有 FRP 配置状态，但不修改 | **部分完成（仓库模板已记录；线上 frps/frpc 运行态 BLOCKED，未触碰）** | 仓库模板只读记录：`frps.toml` `bindPort=7000`、`proxyBindAddr="127.0.0.1"`、占位 `auth.token`、`allowPorts` 注释；`frpc.toml` `serverPort=7000`、映射 `localPort=5173 → remotePort=7010`、占位 token。线上 VPS 的 `/etc/frp/` 实际配置、frps 进程状态、Nginx 实际生效站点**未读取、未修改（BLOCKED：需 SSH/VPS 权限且本次禁止碰 VPS）**。仓库内 `deploy/frps.toml`、`deploy/frpc.toml` 参数一个字未改（`deploy/frpc.toml` 与 `deploy/frps.toml` SHA-256 与原包完全一致）。 |
| 10 | 建立基线测试报告 | **已完成（本地隔离自动化基线 PASS；真机 50×N 基线待补测）** | 见下方第二节「基线自动化测试报告」。真机网络基线按指令标记 **待补测（BLOCKED）**，给出第三节测量规程，不填任何编造数字。 |

---

## 二、基线自动化测试报告（未修改原始代码实测）

**测试原则**：在**原代码一个字未改**的独立临时副本（OS 临时目录 `pf-g0-baseline-*` 内）运行；每个服务实例都使用独立临时 `DATA_DIR`（系统临时目录，不在仓库内）；端口全部回环且不与 5173/7000/7010 冲突；仅使用模拟 WS 手机与无头浏览器私有临时 profile，**不连任何真机、不启 ADB**。

运行环境：Windows、Node `v22.23.4`、无头 Chrome（真实 Chrome 进程 + CDP）。测试前扫描确认 `5600–5899`、`6200–6449`、`9800–9949` 端口段均无占用进程，避免原版测试伪随机端口撞车串台；跑完后临时目录已清理，仓库工作区 `git status` 干净。

| 测试脚本 | 运行方式（隔离保障） | 退出码 | 耗时（秒） | 结果 | 完整日志位置 |
|---|---|---|---|---|---|
| `tools/device-test.mjs` | 脚本自起隔离 server（`HOST=127.0.0.1`、端口 5600–5899 中随机且实测空闲、独立 `mkdtemp` `DATA_DIR`、模拟 WS 设备） | 0 | 4.10 | **33/33 通过（100%）** | 工作区 `artifacts/g0/baseline-device-test.log` |
| `tools/ui-v2-test.mjs` | 脚本自起隔离 server（`HOST=127.0.0.1`、端口 6200–6449 中随机且实测空闲、独立临时 `DATA_DIR`）+ 无头 Chrome（独立临时 `--user-data-dir`）+ 模拟 WS 设备回 ack | 0 | 9.43 | **17/17 通过（100%）** | 工作区 `artifacts/g0/baseline-ui-v2-test.log` |
| `tools/smoke.mjs` | **未使用它默认的 5173**：测试驱动方先用临时 `DATA_DIR` 与 OS 分配空闲回环端口（本次实例为 `127.0.0.1:55771`）启动原版 `server.mjs`，再以显式参数 `http://127.0.0.1:<port>/?tab=devices` 运行 `smoke.mjs`；无头 Chrome 私有临时 profile | 0 | 7.38 | **18/18 通过（14 项固定 + 4 项条件 PiP 全部实际执行并通过）** | 工作区 `artifacts/g0/baseline-smoke.log` |

补充说明：
- 基线 3 套测试合计通过断言 **68 项**（33 + 17 + 18），失败 0 项。
- 全程未在仓库生成 `data/`、`audit.jsonl` 或 Chrome 残留目录；测试结束服务子进程与 Chrome 子进程均已终止。
- 基线数字（P50/P95 等）以上只是脚本耗时与通过数；**不能把这里的 4.1s/9.4s 当成网络指令延迟**。

---

## 三、真机现状基线（指令 §四强制项）—— 待补测（BLOCKED）

指令要求真机现状基线至少记录：同一 Wi-Fi 下控制成功率、现有 FRP 跨网控制成功率、指令延迟 P50/P95、网络切换后的恢复时间、连续操作是否出现重复执行，**每类测试至少执行 50 次**。

**当前状态：待补测 / BLOCKED**。原因：
1. 新指令最高红线「不得自动向真实手机安装 APK」「不得未经批准接触生产设备」，且测量真机现状需要用户本人手机在线、确认测试页面安全（手机停在允许测试滑动的安全页面，避免误触支付/发送等界面）并在场配合。
2. 真机实装 APK 版本、证书指纹、保存的 `serverUrl`、原电脑 `data/config.json` 均未提供（G0 第 5、7、8 项 BLOCKED）。
3. 若测试过程中要读取精确 P50/P95（毫秒级），需要服务端或客户端在测试中开启计时日志；未获批准前不改动正式服务、不轮换正式 `apiToken`。

### 3.1 获批后的基线采集规程（给后续执行预备，可直接照做，不改生产配置）

- **前置批准清单（执行前逐项勾选）**：
  - [ ] 用户批准在监督窗口进行真机只读测量（允许向手机发送测试滑动/音量指令，每次总量按测试矩阵明确）。
  - [ ] 用户提供或确认手机当前 `serverUrl` 指向的入口（生产 FRP 公网地址 / 局域网地址），记录当前连接方式。
  - [ ] 手机停留在用户指定的安全测试界面（如短视频全屏播放页），关闭系统锁屏自动息屏（仅测试期间，测完恢复），无障碍已开启。
  - [ ] 采集用的临时测试脚本（只向指定入口发只读状态查询或经用户确认的测试指令，带独立 `apiToken` 读取方式，**不轮换 token、不写正式 `config.json`、不改 FRP**）。
- **测量项目与最低样本量（每项 n ≥ 50）**：
  | 项目 | 样本量要求 | 测量步骤与指标 | 记录字段（空白待填，不预填假数） |
  |---|---|---|---|
  | 同一 Wi-Fi 控制（现有链路 or Local Direct） | 成功/失败次数 n≥50（≥50 条指令） | 记录发出时间 `t0`（服务端收到请求单调时间）与收到手机 `ack` 时间 `t1`，算 RTT；记录手机端执行完成耗时；统计 `ok:true` / 总数 | `n=___`、成功 `___`、成功率 `___%`、RTT P50 `___ms`、P95 `___ms`、最大 `___ms`、手机本地执行 `___ms` |
  | 现有 FRP 跨网控制（手机在 5G/其它宽带，电脑在家庭宽带经 FRP） | n≥50 | 同上，通过手机公网 FRP 入口下发轻量测试指令（如音量 ±0 状态查询或安全位置滑动，须用户确认） | `n=___`、成功率 `___%`、P50 `___ms`、P95 `___ms`、未知/超时次数 `___` |
  | 网络切换恢复时间 | ≥50 次切换循环（可分组记录，至少累计 50 次切换事件或如实记录可达上限并说明限制——指令写“每类测试至少 50 次”，严格执行 ≥50 次切换或明确标记未达标原因） | 在 Wi-Fi 与 5G 间开关飞行模式/开关 Wi-Fi 模拟切换，从切换发生时刻计到手机重新上线并可正常收到一条测试 ACK | 切换次数 `___`、平均恢复 `___s`、P50 恢复 `___s`、P95 恢复 `___s`、最长 `___s` |
  | 连续操作重复执行次数 | 连续操作序列 ≥50 轮（每轮含多条非幂等指令如 10 次上滑，共 ≥500 次动作） | 比较「电脑端下发指令计数」与「手机端实际动作执行计数」；允许丢 ACK 模拟（在授权测试条件下拔网瞬间）以暴露重复执行 | 下发总数 `___`、手机实际执行数 `___`、多执行次数 `___`、漏执行次数 `___` |
- 采集结果一旦获批实测，作为附录补入本文件并标 `已实测补录`（写明测试日期、机型、Android 版本、App 版本、网络环境），未测前永远保留 `待补测` 标记。
