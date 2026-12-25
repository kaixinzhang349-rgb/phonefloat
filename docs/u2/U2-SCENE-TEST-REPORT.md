# U2 Scene Profile 实施与隔离回归测试报告

- 阶段：第三步实施 Scene Profile 并在隔离环境回归测试（AP-2）
- 实施代码 commit：`bb08422`（前置设计 commit：`81a4c48`；Android 编译阶段独立 commit：`3c7cd7a`）
- 测试环境：Windows 本机隔离工作副本 `work/phonefloat`，所有服务 `PORT=0`（OS 随机回环端口）+ `HOST=127.0.0.1` + 临时 `DATA_DIR` + 模拟 WS 手机 + 无头 Chrome（`--remote-debugging-port=0` 私有 profile）。
- 核心结论：**U2 隔离回归与原有回归全部通过。完整 `npm run test:all` 连续两轮均为 204/204 断言通过（每轮退出码 0、0 条 FAIL）。**
- 真机声明：**没有任何真机测试结果。** 所有设备均为本地模拟 WebSocket 手机；Android 编译/JVM 测试来自 AP-1 隔离工具链；未安装 APK、未触碰 VPS/FRP、未修改正式配置或 Token。

---

## 1. 自动化测试结果（真实执行）

### 1.1 完整 `npm run test:all` 两轮结果

| 测试脚本 | 覆盖层 | 第 1 轮 | 第 2 轮 |
|---|---|---|---|
| `tools/device-test.mjs` | 原有设备/配对/宏/自动浏览/D-04 回归 | 35/35 PASS | 35/35 PASS |
| `tools/ui-v2-test.mjs` | 原有经典自动化页 UI 回归（URL `/?tab=automation` 不变） | 17/17 PASS | 17/17 PASS |
| `tools/b-guard-test.mjs` | B 阶段安全护栏、V1/V2 兼容、设备面 fail-closed | 40/40 PASS | 40/40 PASS |
| `tools/scene-unit-test.mjs` | U2 Schema/快捷键/CRUD/记忆/损坏恢复/Action Engine 纯逻辑 | **57/57 PASS** | **57/57 PASS** |
| `tools/scene-integration-test.mjs` | U2 真实隔离服务 + 多台 V1/V2 模拟手机集成 | **18/18 PASS** | **18/18 PASS** |
| `tools/scene-ui-test.mjs` | U2 无头 Chrome UI 端到端 + 经典工作台共存 | **19/19 PASS** | **19/19 PASS** |
| `tools/smoke.mjs` | 原有经典画面拖拽/滚轮/老板键/PiP（URL `/?tab=devices` 不变） | 18/18 PASS | 18/18 PASS |
| **合计** | 7 个脚本 | **204/204 PASS（EXIT=0）** | **204/204 PASS（EXIT=0）** |

原始完整日志：`artifacts/u2/test-all-round1.log`、`artifacts/u2/test-all-round2.log`。测试结束后无残留 `node`/`chrome` 测试进程。

### 1.2 AP-2 八项重点逐条验证

| AP-2 要求 | 实现与验证证据 | 状态 |
|---|---|---|
| 1. 独立配置体系 | 11 必备字段 + `schemaVersion`/`actionSettings`；内置代码常量只读，用户修改存 `config.scene.overrides`，自定义存 `config.scene.customScenes`；复用 `configStore` 原子写与 `.bak`。57 项单测覆盖字段/别名/子集约束 | 完成 |
| 2. Music / Short Video / Podcast / Custom 四场景 | `src/scene-presets.mjs` 内置 `music`、`short-video`、`podcast`、`custom`；另支持用户新建 `custom_xxx` 自定义场景（可删除） | 完成 |
| 3. 场景切换 / 保存 / 恢复 / 损坏恢复 | 切换与修改串行化并原子落盘；写盘失败回滚内存；per-device 记忆（`perDevice`）与刷新恢复；6 类损坏隔离 + `.bak` 恢复测试通过 | 完成 |
| 4. 保留经典工作台 | 场景首页「经典工作台」按钮、顶栏按钮、经典点「高级」均可原地切换；自动浏览、宏构建器、PiP、快捷指令、老板键全部实测通过（`ui-v2-test` 17/17、`smoke` 18/18） | 完成 |
| 5. 保留所有旧 DOM ID 与接口兼容 | UI 测试从 Git 基线 `dcf578d` 提取原始 **96 个 DOM ID** 逐一核对全部存在；新增 `pf:message` 多订阅者事件而不覆盖 `PF.onServer`；旧 HTTP `/api/command`、WS `cmd`/`selectDevice`/宏/自动浏览分支不变 | 完成 |
| 6. 不只开发演示 UI，按钮必须接真实 Action Engine | 所有场景按钮/快捷键/滚轮发 WS `type:'action'` → `ActionEngine.execute()` → `CommandManager.execute()`。集成/UI 测试证明模拟手机真实收到 `cmd` 帧（含数字 `id` 及 V2 11 字段），UI 显示 `commandId` 与 `EXECUTED`（或真实 `OFFLINE`/失败原因） | 完成 |
| 7. 尚未实现的媒体会话控制明确标记，不虚报完成 | 注册表 `implemented:false`；按钮标「待 U3 · 媒体会话」与 `data-implemented="false"`；引擎在调用底层前硬短路返回 `executionStatus:'FAILED'` + `errorCode:'UNSUPPORTED'`；测试断言点击后模拟手机收到的新 `cmd` 数为 **0** | 完成 |
| 8. 场景配置不破坏现有连接状态和设备控制逻辑 | 集成测试验证连续切场景后 V2 手机 `sessionId` 完全不变（`/device` 未重连），UI 测试验证切场景/切视图前后 `PF.getSocket()` 为**同一个 WebSocket 对象引用**且 `readyState===1`；锁定/离线/重连恢复遵循 D-04 | 完成 |

### 1.3 AP-4 9 条默认方案落实对照（与 U2 相关项）

| AP-4 条目 | U2 落实 |
|---|---|
| #1 二维码留 6 位兜底码，公网配对手机确认 | 场景首页二维码沿用 `phonefloat://pair?server=…&code=…` 6 位兜底码，并标注「手机扫码后需在手机弹窗点确认配对并连接」（Android 端确认弹窗已在 B 阶段实现，本次已通过 `assembleDebug` 编译） |
| #2 滚轮向下=下一条对应 `SWIPE_UP`，做好方向说明 | `short-video.mouseMappings.wheelDown='SWIPE_UP'`；面板固定显示「滚轮向下 = 下一条（SWIPE_UP · 手机手指向上滑）」 |
| #3 全局快捷键默认关禁裸键 | 场景快捷键总开关默认 `false`；前端与后端双重拒绝裸键与仅 Shift 键；冲突返回 `HOTKEY_CONFLICT` 不覆盖；仅在场景首页页面内生效（非 OS 全局），输入框聚焦不触发。经典工作台历史页内快捷键保留以通过 `smoke` 兼容，但在场景首页激活时已被屏蔽（UI 测试实测裸键零触发） |
| #4 鼠标映射默认关，默认只在控制面板内生效 | `mouseMappingEnabled` 默认 `false`，`mouseScope` 强制 `'panel'`；监听器只绑场景面板区域，测试证明面板外滚轮 0 指令 |
| #5 音乐播客严格媒体会话，不支持明确提示不降级点屏 | `MEDIA_*` 全部未实现即返回 `UNSUPPORTED` 零下发；音乐/播客音量键仅映射系统音量（非点屏），UI 注明实现方式 |
| #6 短视频允许安全无障碍手势 | 短视频上下滑、安全暂停 `SHORT_VIDEO_TOGGLE_PLAY`（固定 `(50%,45%)` 点按）全部可用并标明非媒体会话；双击点赞 `APP_LIKE` 防误触暂未开放（明确标 `implemented:false`） |
| #7 不读屏幕节点 `canRetrieveWindowContent=false` | `accessibility_service_config.xml` 未改，`AndroidManifest.xml` 与基线 SHA-256 字节级一致（单元测试硬断言） |
| #8 默认进场景新首页，保留经典工作台入口 | 裸 `/` 默认场景首页；`?view=classic`/`?tab=*`/`?advanced=1`/`#tab-*` 自动进经典；原地 `hidden` + `history.replaceState` 切换，刷新自动恢复上次场景 |
| #9 `EXECUTE_SHORTCUT` 为执行已保存动作序列 | 引擎调用 `executeMacroSequence` → 现有 `runMacroById`（保留原「宏完成」日志以兼容测试，新增步级汇总返回值），失败或部分失败如实返回 `FAILED` 不重试 |

---

## 2. 实现过程中发现并修复的问题（真实记录）

1. **测试脚本对内置宏步数预期写错（测试脚本自身笔误，非产品代码 bug）**：初稿集成测试误把 `preset-mute`（1 步 `setVolume 0`）当成 2 步，首轮报 `totalSteps:1`；核对 `config-store.mjs` 后改用两步宏 `preset-meeting`（`setVolume 0` + `tap`），修复后通过。
2. **集成测试辅助函数漏返回 `close` 方法**：重连辅助对象仅返回 `{c, cmds}`，测试调用 `close` 抛 TypeError；补齐 `close` 后通过。
3. **自审预防的代码边界问题（在测试前消除）**：
   - 自定义场景部分更新时若 `input` 仅传 `shortcuts` 别名，旧合并对象中的 `defaultShortcuts` 会抢占优先级 → 改为优先读取显式输入的快捷键字段；
   - `saveProfile` 新建自定义场景未传 `sceneId` 时的返回值定位写法不够直观 → 改为显式 `resolvedSceneId` 变量；
   - 点击场景按钮后焦点停在 `<button>` 上会导致快捷键被忽略 → 场景快捷键输入目标排除列表只保留 `input/textarea/select/a/contenteditable`（裸键仍因无修饰键被拒）。
4. **U2 开发前静态复核**：`shared-controller.mjs` 原有 `executeAction` 未透传 `targetDeviceId` 给 `commandManager.execute` → 增加第 5 个可选参数透传（默认 `undefined` 时行为与 B 阶段一致）。

## 3. 兼容矩阵（本次实测）

| 对象 | 结果 |
|---|---|
| V1 模拟设备（hello 无 `protocolVersion:2`） | 收到纯 V1 `cmd`（`type,id,action,dir`），原样 ACK，35/35 通过 |
| V2 模拟设备（`protocolVersion:2`） | 收到数字 `id` + 完整 V2 11 字段组合帧，ACK 校验 `commandId`/`sessionId` 闭环（集成测试断言） |
| 旧浏览器页面脚本（`office.js` 的 `PF.onServer`） | 单回调未被覆盖；`scene.js` 使用 `window` 上 `pf:message` 自定义事件独立接收消息（UI 测试设备列表/状态正常） |
| 经典页 URL（`/?tab=automation`、`/?tab=devices`） | 自动进入经典工作台，`ui-v2-test` 与 `smoke` 零改动原断言通过 |
| 经典 WS / HTTP 协议与宏/自动浏览 | 原接口、原日志文案保留；新增 `scene*`/`action` 与 `/api/scenes*`/`/api/action` 不影响旧分支 |
| 设备面独立监听器（D-07） | 新 `/api/scenes`、`/api/action` 在设备口一律 403（携带正确 `apiToken` 也拒绝），`/ws` 升级仍 403 |

## 4. 剩余风险与边界说明（诚实清单）

1. **媒体会话与 seek 未实现**：音乐播放/暂停/切歌、播客 ±15s 均明确返回 `UNSUPPORTED`；音量 ±1 与「音量归零（非静音开关切换）」是系统音量控制，不能替代媒体会话播放状态同步（例如不知道当前音乐是否正在播放，因为无 MediaSession 状态回调）。
2. **无障碍手势依赖手机端无障碍开关与前台 App**：模拟手机 ACK 只验证协议与调度链路，**不代表真机抖音/音乐 App 上手势一定命中或成功**（无障碍权限关闭时真机会回 `FAILED`）。真机验证被「不安装 APK」红线阻塞。
3. **经典工作台内仍保留历史页内裸键（经典视图内）**：为不破坏原有用户习惯与 `smoke.mjs` 回归，经典视图内 `Space`/`` ` `` 等历史页内快捷键保留；场景新首页内已严格屏蔽裸键。Tauri 阶段的 OS 全局快捷键（尚未实现）按 AP-4 将默认关闭且禁裸键。
4. **多标签页场景状态广播**：切场景会同步广播 `sceneState` 到所有浏览器标签页；当前活动场景全局共享，per-device 记忆在用户显式切换设备或切场景时记录/恢复（后台设备上下线不自动切场景）。
5. **场景管理 HTTP 接口沿用 `apiToken` 鉴权**：与本地既有 `/api/command` 安全模型一致；公网反向代理仍必须维持仅放行 `POST /api/pair` 与 `/device`（或后续 VPS Relay 设备入口）的白名单，绝不能把 `/api/scenes` 或 `/api/action` 暴露到公网。

## 5. 修改文件清单

### U2 实现 commit `bb08422`（17 个文件）
- 新增后端模块（5）：`src/action-catalog.mjs`、`src/action-engine.mjs`、`src/scene-presets.mjs`、`src/scene-schema.mjs`、`src/scene-profile-manager.mjs`
- 修改后端（1）：`src/shared-controller.mjs`（接线、`executeAction` 可选第 5 参、`runMacroById` 汇总返回、新增 WS/HTTP 场景与动作分支）
- 新增前端（2）：`web/scene.js`、`web/scene.css`
- 修改前端（4）：`web/index.html`（+`sceneHomeRoot`、`classicWorkspaceWrap` id、`btnSceneSwitchView`、css/js 引用，保留 96 旧 id）、`web/app.js`（+`pf:message`、场景视图跳过经典裸键、`PF.getSocket/isSocketOpen`）、`web/office.js`（场景视图下「高级」直达经典高级）、`README.md`（同步 U2 入口/API/测试状态）
- 测试与辅助（5）：新增 `tools/scene-unit-test.mjs`、`tools/scene-integration-test.mjs`、`tools/scene-ui-test.mjs`；修改 `tools/test-helpers.mjs`（`startIsolatedServer` 支持外部传入 `dataDir` 用于重启测试，默认行为不变）、`package.json`（`test`/`test:all` 纳入 U2 测试，新增 `test:scene`，零依赖字段变更）
- 前置设计 commit `81a4c48`：`docs/u2/U2-SCENE-PROFILE-DESIGN.md`

## 6. 回滚方案

1. **代码级精确回滚（推荐）**：
   - 在隔离仓库执行 `git revert bb08422`（或若仅需回退 U2 而保留 Android 编译验证成果，同样只 revert `bb08422`；`git revert --no-commit` 后检查冲突即可）。不需要改动数据库或迁移脚本。
2. **仅回退配置数据**：
   - 停止服务后备份并编辑 `DATA_DIR/config.json`，删除顶层 `"scene"` 键即可让旧版服务忽略场景配置；`devices`、`apiToken`、`macros`、`settings` 完全不受影响（旧代码对未知顶级键原样保留，不会报错）。
3. **仅关闭新首页入口（保留后端接口）**：
   - 访问 `/?view=classic`（或把浏览器书签设为 `http://127.0.0.1:<port>/?view=classic`），即默认回到经典工作台，界面与交互与原经典版本一致。
4. **Android 编译阶段回滚（独立）**：
   - 执行 `git revert 3c7cd7a` 回退 JVM 测试拆分与 `build.gradle.kts` 的 JUnit 依赖；工具链目录 `D:\AndroidToolchain\` 完全独立于项目，不随代码回滚影响运行环境。

## 7. 真机测试与 BLOCKED 汇总

- **真机测试：未执行（0 次）**。原因：最高红线与用户本轮权限边界明确禁止安装/卸载真机 APK、更换 APK 签名、修改正式 VPS/FRP。
- **BLOCKED 事项**：
  - 媒体会话 `MEDIA_*` 的真机效果验证：除代码开发外，还需单独批准「签名一致的测试 APK 安装」及真机媒体 App 环境；
  - 配对 Broker / VPS Relay 的公网验收：需单独批准 VPS 变更与域名/Nginx 配置，本轮未触碰正式 VPS；
  - G0 真机基线每类 ≥50 次成功率/P50/P95 测量：因禁止向真机安装新包仍未做。
