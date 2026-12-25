# U2 Scene Profile 详细设计与测试方案（隔离副本实施版）

- 文档状态：开发前设计定稿（遵循 AP-2「先详细设计和文件级计划再开发」）
- 代码基线：`a366147`（B 阶段模块化、Protocol V2 核心、D-03/D-04/D-07 护栏已合入）
- 批准依据：AP-2（优先 U2 Scene Profile + 并行 Android 编译验证）、AP-4（9 条产品默认方案）、D-01–D-08
- 环境红线：所有测试仅使用 `127.0.0.1` + `PORT=0` 随机端口 + 临时 `DATA_DIR` + 模拟 WS 设备 + 私有 profile 无头 Chrome；不连接 5173 正式服务、不碰正式 VPS/FRP、不向真机安装 APK、不读生产私钥。

---

## 1. 目标、范围与诚实边界

### 1.1 U2 要实现什么
1. 独立的 Scene Profile 配置体系：内置 4 个场景预设——听歌 `music`、短视频 `short-video`、播客 `podcast`、自定义模板 `custom`；支持用户新建/编辑/删除自定义场景（`sceneId` 为 `custom_<hex>`）。
2. `SceneProfileManager`（Node 端权威）：CRUD、场景切换、保存、恢复内置默认、版本迁移、损坏单条隔离回退、per-device 场景记忆。
3. 统一 `Action Engine` 真实入口骨架：所有场景按钮、场景快捷键、场景面板滚轮映射都调用 `type:'action'` → `ActionEngine.execute()`，不走路由外的假动作，不做前端本地假装成功。
4. 前端场景新首页（默认裸 `/` 进入）+ 经典工作台完整保留：
   - 保留 `web/index.html` 现有全部 **96 个 DOM `id`**，一个不删、一个不改名；
   - 保留现有 HTTP API（`/api/pair`、`/api/command`、`/api/macros*`、`/api/auto`、`/api/status` 等）和 WS 消息（`hello`/`cmd`/`selectDevice`/`saveMacro`/`runMacro` 等）语义不变；
   - 保留经典工作台入口、自动浏览、快捷宏、Web-PiP 浮窗、设备配对/切换/移除功能。

### 1.2 明确不在 U2 虚报完成的事项（AP-2 #7 / AP-4 #5）
- **媒体会话控制未实现**：`MEDIA_PLAY_PAUSE`、`MEDIA_PREVIOUS`、`MEDIA_NEXT`、`MEDIA_SEEK_FORWARD`、`MEDIA_SEEK_BACKWARD` 当前 Android 端没有 MediaSession / MediaController 代码（审计证实 `PhoneConnectionService.kt` 仅有 `AudioManager` 音量控制）。
- **U2 行为**：动作注册表标记 `implemented:false`；Action Engine 在**调用 `commandManager.execute` 之前短路返回**：
  - `ok:false, executionStatus:'FAILED', errorCode:'UNSUPPORTED', status:'UNSUPPORTED', unsupported:true, implemented:false`
  - **绝不向设备或 Mock 下发任何 `cmd` 帧、绝不写入 Mock 音量/状态、绝不降级点屏**（严格遵守音乐/播客「不支持明确提示不静默降级点屏」）。
  - UI 按钮明确显示「待 U3 · 媒体会话」徽标与虚线边框；点击后状态区显示真实引擎返回的 `FAILED / UNSUPPORTED` 与说明「未向手机发送任何指令」，而不是前端假成功。
- **短视频播放/暂停单独命名，不与媒体会话混淆**：动作 ID 为 `SHORT_VIDEO_TOGGLE_PLAY`（不使用 `MEDIA_PLAY_PAUSE`），实现方式为无障碍安全点按 `tap(x=0.5, y=0.45)`，UI 标注「无障碍安全点按(50%,45%)，非媒体会话」。这对应 AP-4 #6「短视频允许安全无障碍手势」。
- **`canRetrieveWindowContent=false` 保持不变**：不读屏幕节点、不改 `accessibility_service_config.xml` 和 `AndroidManifest.xml`（测试含静态断言）。
- **Tauri OS 级全局快捷键、托盘、Quick Control**：属于后续 Tauri 阶段，U2 仅做页面内场景快捷键（默认关闭、禁裸键、非 OS 全局）并明示文案。

---

## 2. 动作注册表与实现状态矩阵（Action Engine）

### 2.1 动作分类与三层执行策略标记
注册表位于 `src/action-engine.mjs`，每条定义包含：
`{ id, label, category, implemented, strategyLayer, v1Action, buildV1Payload, implementationNote, unsupportedReason, requiresMacro }`

三层策略说明（写入元数据供 UI 展示与后续 U3 对齐）：
- L1 原生语义层（MediaSession / 系统媒体控制）：`MEDIA_*` 动作目标层，U2 未实现 → **直接 UNSUPPORTED，禁止未授权降级**。
- L2 系统控制与无障碍手势层：音量（`AudioManager`）、返回/主页（无障碍全局动作）、滑动/点按（无障碍手势）。
- L3 应用特定安全点按：仅短视频场景经用户批准的安全点按 `SHORT_VIDEO_TOGGLE_PLAY`（`50%,45%`），且显式标注非媒体会话。

### 2.2 动作矩阵

| 动作 ID | 中文标签 | 分类 | U2 `implemented` | 底层映射 / 行为 | UI 说明要点 |
|---|---|---|---|---|---|
| `SWIPE_UP` | 下一条（上滑手势） | gesture | true | `swipe {dir:'up'}` | 手指向上滑 → 刷下一条；滚轮向下默认映射此动作 |
| `SWIPE_DOWN` | 上一条（下滑手势） | gesture | true | `swipe {dir:'down'}` | 手指向下滑 → 回上一条；滚轮向上映射此动作 |
| `SHORT_VIDEO_TOGGLE_PLAY` | 暂停 / 继续（安全点按） | gesture | true | `tap {x:0.5, y:0.45}` | 无障碍安全点按，非媒体会话，不读屏幕节点 |
| `NAV_BACK` | 返回 | system | true | `back` | 系统返回 |
| `NAV_HOME` | 主页 | system | true | `home` | 回到桌面 |
| `VOLUME_UP` | 音量 +1 | system | true | `volume {delta:1}` | 媒体音量 +1（确认成功后更新显示音量） |
| `VOLUME_DOWN` | 音量 −1 | system | true | `volume {delta:-1}` | 媒体音量 −1 |
| `VOLUME_MUTE` | 音量设为 0 | system | true | `mute` → `setVolume 0` | 设为 0 音量（非系统静音开关切换） |
| `TAP` | 指定位置点按 | gesture | true | `tap {x,y}`（`params.x/y`） | 自定义动作参数坐标（0–1） |
| `EXECUTE_SHORTCUT` | 执行已保存动作序列（宏） | sequence | true | 调用已保存宏 `runMacroById` | AP-4 #9 定义；聚合步结果，部分失败如实报 FAILED |
| `MEDIA_PLAY_PAUSE` | 播放 / 暂停（媒体会话） | media | **false** | 不下发任何指令 | 待 U3 接入 MediaSession；严禁降级点屏 |
| `MEDIA_PREVIOUS` | 上一首（媒体会话） | media | **false** | 不下发任何指令 | 待 U3 接入 MediaSession；严禁降级点屏 |
| `MEDIA_NEXT` | 下一首（媒体会话） | media | **false** | 不下发任何指令 | 待 U3 接入 MediaSession；严禁降级点屏 |
| `MEDIA_SEEK_BACKWARD` | 快退（默认 15s） | media | **false** | 不下发任何指令 | 待 U3 接入 MediaSession；秒数仅作配置保存 |
| `MEDIA_SEEK_FORWARD` | 快进（默认 15s） | media | **false** | 不下发任何指令 | 待 U3 接入 MediaSession；秒数仅作配置保存 |
| `APP_LIKE` | 双击点赞（无障碍双击） | gesture | **false** | 不下发任何指令 | U2 暂不启用防误触，待 U3 专项验证坐标与时序 |

### 2.3 执行结果与状态规则
- `executionStatus` 严格使用 7 态之一（`CREATED/SENT/RECEIVED/EXECUTED/FAILED/EXPIRED/UNKNOWN`）。`UNSUPPORTED` 放在 `errorCode` 与辅助字段 `status`，**绝不写进 `executionStatus`**（与 B 阶段协议一致）。
- 路由交给底层 `commandManager.execute` 的 `resolveRoute`（D-04 规则原样生效）：
  - 显式锁定设备离线 → 沿用现有 B 阶段行为：`route.kind==='offline'` 返回 `executionStatus:'FAILED', errorCode:'OFFLINE', status:'OFFLINE'`，绝不静默切 Mock 或其他 ADB 设备。
  - 无连接设备（未锁定设备，默认演示态）→ 走 Mock 后端，返回 `simulated:true`，Action Engine 与 UI 明确显示「演示模式（模拟结果，未操控真实手机）」。
- 非幂等指令不重发（B 阶段已保证）；`EXECUTE_SHORTCUT` 自身也不自动重试。
- 每次动作产生两条真实事件：
  1. 请求前单发/广播 `actionStatus`（`executionStatus:'CREATED'`，含 `commandId` 或前端生成的 `clientCommandId` 关联）；
  2. 执行完成广播 `actionStatus`（终态）并向请求者单发 `actionResult`（带 `clientCommandId`、`commandId`、`action`、`ok`、`executionStatus`、`errorCode`、`detail`、`simulated`、`routeKind`、`targetDeviceId`、`timestamp`）。
- 前端按钮状态指示只由 `actionResult` / `actionStatus` 驱动（点击瞬间只显示「执行中…」pending 样式，收到真实回执才变绿/红/琥珀，Mock 时额外显示模拟标签）。

### 2.4 `EXECUTE_SHORTCUT` 执行已保存动作序列细节
- 入参：`params.macroId`（或顶层 `macroId`）。
- 校验：宏不存在 → `FAILED` + `errorCode:'NOT_FOUND'`；已有宏在运行 → `FAILED` + `errorCode:'BUSY'`。
- 宏步骤仅来自 `config.macros`（经现有 `sanitizeMacro` 只允许 `swipe/tap/back/home/volume/setVolume`，天然不含 `EXECUTE_SHORTCUT`，**不可能递归嵌套**）。
- 扩展 `shared-controller.mjs` 内 `runMacroById(id, client)` 使其**返回**汇总对象 `{ ok, executionStatus, detail, totalSteps, okSteps, failedSteps, simulated }`：
  - **保留全部原日志文案**（含 `运行宏：...`、`宏「...」第 N 步失败...`、`宏完成：...`），确保 `ui-v2-test` 对「宏完成：UI测试宏」和「空闲」状态的断言不回归；
  - 步骤有任何失败时汇总 `ok:false, executionStatus:'FAILED', detail:'动作序列「name」完成：X 步成功，Y 步失败'`，不虚报全成功；
  - 全部步骤在 Mock 下执行且成功时 `simulated:true`。

---

## 3. Scene Profile Schema 与 11 个必备字段

### 3.1 规范字段（11 必备 + 受控扩展）
```json
{
  "schemaVersion": 1,
  "sceneId": "music",
  "sceneName": "听歌",
  "description": "音乐播放与音量控制",
  "icon": "music",
  "availableActions": ["MEDIA_PLAY_PAUSE", "MEDIA_PREVIOUS", "MEDIA_NEXT", "VOLUME_UP", "VOLUME_DOWN", "VOLUME_MUTE"],
  "enabledActions": ["MEDIA_PLAY_PAUSE", "MEDIA_PREVIOUS", "MEDIA_NEXT", "VOLUME_UP", "VOLUME_DOWN", "VOLUME_MUTE"],
  "defaultShortcuts": {
    "MEDIA_PLAY_PAUSE": "Ctrl+Alt+P",
    "MEDIA_PREVIOUS": "Ctrl+Alt+ArrowLeft",
    "MEDIA_NEXT": "Ctrl+Alt+ArrowRight",
    "VOLUME_UP": "Ctrl+Alt+ArrowUp",
    "VOLUME_DOWN": "Ctrl+Alt+ArrowDown",
    "VOLUME_MUTE": "Ctrl+Alt+M"
  },
  "mouseMappings": { "wheelDown": "SWIPE_UP", "wheelUp": "SWIPE_DOWN" },
  "requiredCapabilities": ["mediaSession"],
  "version": 1,
  "custom": false,
  "builtin": true,
  "actionSettings": { "MEDIA_SEEK_FORWARD": { "seconds": 15 }, "MEDIA_SEEK_BACKWARD": { "seconds": 15 } }
}
```
- **11 个必备字段**：`sceneId, sceneName, description, icon, availableActions, enabledActions, defaultShortcuts, mouseMappings, requiredCapabilities, version, custom`（与审计报告对齐，键名 `defaultShortcuts` 为主）。
- 输入别名兼容：`shortcuts`（对象 `{ACTION_ID: combo}` 或数组 `[{action, shortcut}]`）在输入校验时归一化到 `defaultShortcuts`；持久化只写规范键 `defaultShortcuts`。
- `defaultShortcuts` 的 key 必须是合法动作 ID（动作注册表或该场景 `availableActions` 内的动作 ID），值是经过校验的组合键字符串；不允许把动作 ID 当值乱写。
- `enabledActions ⊆ availableActions ⊆ 已注册动作 ID 集合`；非法动作 ID 在校验时报错（编辑保存时）或在损坏恢复时剔除（自动加载时）。
- `version` 为 Profile 数据版本整数（当前 `1`）；`schemaVersion` 为配置结构版本（当前 `1`）。
- `actionSettings` 仅允许白名单参数：`MEDIA_SEEK_FORWARD/MEDIA_SEEK_BACKWARD` 的 `seconds ∈ {10,15,30,45,60}`（默认 15，仅展示保存，U3 前不影响执行）。

### 3.2 快捷键规则（AP-4 #3、任务书 §8.6）
1. **格式与规范化**：组合为 `Mod(+Mod)*+Key`，修饰键支持 `Ctrl/Control, Alt, Shift, Meta/Cmd/Command`，规范化顺序固定 `Ctrl+Alt+Shift+Meta+Key`；主键规范化（单字符字母统一大写如 `p` → `P`，` ` → `Space`）。
2. **严禁裸键**：至少包含 `Ctrl`、`Alt` 或 `Meta` 之一（仅 `Shift+Key` 也拒绝）。空格 `Space`、方向键 `Arrow*`、`Backspace` 如果单独出现或无修饰键一律拒绝（因为它们本来就无 Ctrl/Alt/Meta 即被拒；即使带修饰键，除 Ctrl+Alt+Arrow* 这种常见方向预设外，本预设方向键均使用 Ctrl+Alt 组合）。
   - 补充保护：拒绝系统保留组合 `Ctrl+Alt+Delete` / `Ctrl+Alt+Del`。
   - 若主键为 `Space`、`Backspace`、`Enter`、`Tab`、`Escape` 且无 `Ctrl/Alt`（仅 Shift）同样拒绝。
3. **冲突不强制覆盖**：同一场景内两个动作映射到同一规范化组合 → 返回 `FAILED` + `errorCode:'HOTKEY_CONFLICT'`，指出冲突的两个动作 ID 与组合键，保留旧配置不动；编辑接口若提交与现存冲突且未显式修改冲突项 → 整次拒绝（不覆盖、不偷偷清掉对方快捷键）。
4. **默认关闭与作用域**：
   - `config.scene.settings.shortcutsEnabled` 默认 `false`（总开关）；
   - 开启后仅在**场景首页处于激活状态且浏览器标签页聚焦**时生效（页面内快捷键，非 OS 全局钩子，UI 明确标注）；
   - 焦点在 `input/textarea/select/contenteditable/a/button` 时，除明确场景组合外不拦截输入；快捷键匹配前 `event.preventDefault()` 仅在真正命中有效组合时调用。
5. **经典工作台历史页内快捷键保留说明**：经典工作台原有的 `Space/Backspace/方向键/\`` 是 B 阶段之前就存在的历史**页面内**快捷键（`smoke.mjs` 回归测试依赖 `` ` `` 老板键）。U2 不删除经典工作台此功能以保证零回归；但在场景首页激活时，经典 `app.js` 的 `onKeydown` 动作分支显式跳过（`PFScene.isSceneViewActive()`），**保证场景首页绝不响应任何裸键**。

### 3.3 鼠标滚轮映射规则（AP-4 #2、#4）
- `config.scene.settings.mouseMappingEnabled` 默认 `false`。
- `mouseScope` 固定为 `'panel'`：只在场景面板专用滚轮区域（场景控制卡片 `scenePanelStage`，非整个 `document`、非经典手机画面 `#stage`）监听 `wheel`；在场景面板外滚轮不做任何映射；经典工作台画面原有滚轮翻页逻辑保持不动。
- 方向说明固定展示在滚轮区域旁：
  - 滚轮向下（`deltaY > 0`）→ 下一条 → 映射动作 `SWIPE_UP`（对应手机「手指向上滑」手势）；
  - 滚轮向上（`deltaY < 0`）→ 上一条 → 映射动作 `SWIPE_DOWN`（对应手机「手指向下滑」手势）。
- 支持自定义映射到该场景 `availableActions` 内的动作，或使用默认方向映射；防连发过短时间内节流（锁 420ms，与经典画面一致）。

---

## 4. 持久化、迁移、恢复与 per-device 记忆

### 4.1 存储位置与隔离原则
复用 `config-store.mjs` 管理的 `config.json`（D-01：本地 `config.json` 唯一权威；复用其串行 Promise 队列、写前快照、`.tmp` 唯一名 + `rename`、写前 `.bak`、主文件损坏读 `.bak` 机制）。不引入 `localStorage` 存场景业务配置（避免 Tauri `PORT=0` Origin 变化失忆），不塞进 `macros`（避开空宏回填默认宏逻辑）。

在 `config.json` 顶层新增一个键 `scene`（其余 `version/devices/macros/settings/apiToken` 结构完全不动）：
```json
"scene": {
  "schemaVersion": 1,
  "activeSceneId": null,
  "overrides": {},
  "customScenes": [],
  "perDevice": {},
  "settings": {
    "shortcutsEnabled": false,
    "mouseMappingEnabled": false,
    "mouseScope": "panel"
  }
}
```

### 4.2 合并优先级
有效内置场景 = `深拷贝(内置预设)` ← 合并 `overrides[sceneId]` 白名单字段（`sceneName, description, enabledActions, defaultShortcuts, mouseMappings, actionSettings`）→ `normalizeSceneProfile` 清洗。
用户自定义场景列表 = `customScenes` 数组逐条 `normalizeSceneProfile`（`custom:true, builtin:false`）过滤存活项。
`overrides` 中不允许覆盖 `sceneId`、`custom`、`builtin`、`version`、`availableActions`（`availableActions` 固定为该场景预设能力集，用户只能调 `enabledActions` 显隐，防止把音乐场景改成发短视频滑动手势）；若未来需要扩可用动作，新增自定义场景即可（自定义场景的 `availableActions` 允许在注册表范围内选择）。

### 4.3 损坏隔离与恢复（四类层级分别可测）
1. **单条 `overrides` 损坏**：如 `overrides.music = "bad"` 或含裸键 `defaultShortcuts:{"MEDIA_PLAY_PAUSE":"Space"}` → 仅 `music` 回退内置默认预设，其它场景覆盖原样保留，记录警告 `overrides.music 已回退默认`。
2. **`customScenes` 单条损坏**：数组中 3 条自定义场景，其中第 2 条 `sceneId` 缺失/非字符串、或 `enabledActions` 含未知动作 → 跳过坏条，保留第 1、3 条正常场景，警告记录原因。
3. **`scene` 容器字段类型损坏**：`scene.perDevice` 为字符串、`scene.settings` 为数组、`activeSceneId` 指向不存在的场景 → 各字段独立回退安全默认（`{}` / 默认关设置 / `activeSceneId:null`），不清除 `overrides` 和 `customScenes` 中的好数据。
4. **`scene` 整体非对象或 `config.json` 主文件损坏**：`config.scene` 非对象时仅重置 `scene` 命名空间，**绝不触碰 `devices`、`apiToken`、`macros` 和 `settings.publicUrl`**；若 `config.json` 整体 JSON 语法损坏而 `.bak` 完好，由 `config-store.load()` 从 `.bak` 恢复（已有机制，U2 写集成测试验证）。

发生任何自动修复/剔除后：
- `sceneProfileManager` 返回 `{ state, warnings: [...] }`；
- 启动时若有 `warnings`，调用 `configStore.save()` 把清洗后的状态落盘，并 `audit('scene.recovered', warnings.join('; '))`，前端首次收到 `sceneState` 时显示非阻断提示「部分损坏的场景配置已安全恢复，其余配置未受影响」。

### 4.4 场景切换与 per-device 记忆
- `activeSceneId`：全局当前场景；初始为 `null`（首次进入场景首页显示 4 场景选择卡 + 配对二维码，不擅自替用户选场景）。一旦用户点选或切换场景即保存并自动持久化，下次裸 `/` 打开自动恢复上次场景（满足 V1.0「日常自动恢复上次场景」）。
- `perDevice`：键为 `deviceId`（另存 `'_global'` 作为未连接时的最近选择），值为 `{ sceneId, updatedAt }`。
  - 用户显式切换场景 `sceneSwitch(sceneId)` 时：更新 `activeSceneId`、写 `perDevice._global`；若当前存在连接中的目标 `activeDeviceId`，同时写 `perDevice[activeDeviceId]`。
  - 用户在经典工作台显式切换目标设备 `selectDevice` 成功时：若 `perDevice[newDeviceId]` 有有效场景则切换到该设备记忆场景并广播 `sceneState`；没有记忆则保持当前 `activeSceneId` 不变。
  - **设备上线/掉线、新设备加入不抢占场景、不改场景切换锁**：后台设备连上绝不自动切换用户正在看的场景面板。
- **切场景不碰连接与设备控制逻辑**：
  - 不调用 `connectionManager.selectDevice`、不关/重开 `/ws` 或 `/device` socket；
  - 不修改 `lockedDeviceId`、`activeDeviceId`、自动浏览或正在执行的宏（若用户想停自动浏览，经典页原有开关不变）；
  - 持久化失败（`await configStore.save()` 返回 `false`）时回滚内存中的场景变更并返回 `sceneAck{ok:false, errorCode:'PERSIST_FAILED'}`，与 `setPublicUrl` 既有回滚模式一致。

---

## 5. 后端模块与文件级改动计划

### 5.1 新增 Node 模块（全部零第三方 npm 依赖，仅 `node:` 与本仓库相对导入）
1. `src/action-catalog.mjs`（动作注册表常量与元数据，独立纯数据文件便于 Scene Schema 引用而避免循环依赖）
   - 导出 `ACTION_DEFINITIONS`（对象字典）与 `ACTION_IDS`（数组）、`getActionDef(id)`。
2. `src/action-engine.mjs`
   - 导出 `createActionEngine({ executeV1, executeMacroSequence, getMacros, audit })` → `{ execute, listCatalog }`。
   - `execute({ action, params, sceneId, macroId, clientCommandId, source, timeoutMs })` 返回 Promise 结果对象（见 §2.3 字段约定）。
   - 未实现动作在函数入口短路返回 `UNSUPPORTED`（`implemented:false`），单元测试用间谍函数验证 `executeV1` 与 `executeMacroSequence` **调用次数为 0**。
   - `EXECUTE_SHORTCUT` 校验 `macroId` 存在后调用 `executeMacroSequence`，包装返回 `EXECUTED` 或 `FAILED`（含步统计）。
3. `src/scene-presets.mjs`
   - 导出 4 个内置预设深拷贝工厂 `getBuiltinScenes()` / `BUILTIN_SCENE_IDS = ['music','short-video','podcast','custom']`。
   - 预设内容设计（按钮均可点、未实现的明确标出）：
     - `music`（听歌）：`availableActions` = `['MEDIA_PLAY_PAUSE','MEDIA_PREVIOUS','MEDIA_NEXT','VOLUME_UP','VOLUME_DOWN','VOLUME_MUTE']`；前 3 个标待 U3 媒体会话，后 3 个音量键已实现可真实调节。`requiredCapabilities:['mediaSession']`。
     - `short-video`（短视频）：`availableActions` = `['SWIPE_UP','SWIPE_DOWN','SHORT_VIDEO_TOGGLE_PLAY','NAV_BACK','VOLUME_UP','VOLUME_DOWN']`（全部已实现，AP-4 #6 安全手势）；`mouseMappings` 默认 `wheelDown:'SWIPE_UP', wheelUp:'SWIPE_DOWN'`；快捷键预设 `SWIPE_UP:'Ctrl+Alt+ArrowDown'`（下一条）、`SWIPE_DOWN:'Ctrl+Alt+ArrowUp'`（上一条）、`SHORT_VIDEO_TOGGLE_PLAY:'Ctrl+Alt+P'`、`NAV_BACK:'Ctrl+Alt+B'`、`VOLUME_UP:'Ctrl+Alt+ArrowRight'`? **注意方向冲突直觉**：音量用 `Ctrl+Alt+ArrowUp/Down` 会与上下滑冲突！统一定义避免冲突：
       - 短视频：`SWIPE_UP: 'Ctrl+Alt+ArrowDown'`、`SWIPE_DOWN: 'Ctrl+Alt+ArrowUp'`、`SHORT_VIDEO_TOGGLE_PLAY: 'Ctrl+Alt+P'`、`NAV_BACK: 'Ctrl+Alt+B'`、`VOLUME_UP: 'Ctrl+Alt+='`、`VOLUME_DOWN: 'Ctrl+Alt+-'`。
     - `podcast`（播客）：`availableActions` = `['MEDIA_PLAY_PAUSE','MEDIA_SEEK_BACKWARD','MEDIA_SEEK_FORWARD','VOLUME_UP','VOLUME_DOWN','VOLUME_MUTE']`；前 3 个（播放暂停、快退、快进）待 U3，音量键已实现。`actionSettings` 快退快进 `seconds:15`（可改 10/15/30/45/60）。快捷键 `Ctrl+Alt+P`、`Ctrl+Alt+ArrowLeft`（快退）、`Ctrl+Alt+ArrowRight`（快进）、`Ctrl+Alt+ArrowUp`（音量+）、`Ctrl+Alt+ArrowDown`（音量−）、`Ctrl+Alt+M`（音量 0）。
     - `music` 快捷键统一避免冲突：`MEDIA_PLAY_PAUSE:'Ctrl+Alt+P'`、`MEDIA_PREVIOUS:'Ctrl+Alt+ArrowLeft'`、`MEDIA_NEXT:'Ctrl+Alt+ArrowRight'`、`VOLUME_UP:'Ctrl+Alt+='`、`VOLUME_DOWN:'Ctrl+Alt+-'`、`VOLUME_MUTE:'Ctrl+Alt+M'`。
     - `custom`（自定义模板，内置）：`sceneName:'自定义'`，`custom:true, builtin:true`（可编辑、不可删、可恢复默认模板）；初始 `availableActions` = 全部注册表动作 ID，`enabledActions` 默认选已实现常用动作 `['SWIPE_UP','SWIPE_DOWN','SHORT_VIDEO_TOGGLE_PLAY','NAV_BACK','VOLUME_UP','VOLUME_DOWN']`（让用户第一次进自定义即可用，并可在设置里勾选媒体会话动作看到明确「未接入」标记）。
4. `src/scene-schema.mjs`
   - 导出 `normalizeShortcut(combo)`、`validateShortcutMap(map)`（返回 `{ok, normalized, errorCode, detail}`）、`validateProfileInput(input, { partial, allowNewCustom })`、`sanitizeStoredScene(raw)`、`sanitizeSceneContainer(raw)`。
   - 纯函数、零 IO，供 `SceneProfileManager` 和单元测试直接调用。
5. `src/scene-profile-manager.mjs`
   - 导出 `createSceneProfileManager({ configStore, audit, getActiveDeviceId })` → `{ listScenes, getPublicState, switchScene, saveProfile, resetBuiltin, deleteCustom, updateSettings, rememberForDevice, consumeWarnings }`。
   - 所有写操作走 `await configStore.save()`，失败回滚内存快照（`JSON.parse(beforeSnapshot)`）并返回 `{ ok:false, errorCode:'PERSIST_FAILED' }`。
   - 串行化写操作（内部 `mutationQueue` Promise 链）避免并发 `sceneSwitch` + `saveProfile` 交叉覆盖内存与快照顺序。

### 5.2 修改的后端文件
- `src/shared-controller.mjs`（薄修改，集中接线）：
  1. import 上述工厂，`configStore.load()` 后创建 `sceneProfileManager` 与 `actionEngine`（`actionEngine` 的 `executeV1` 注入底层 `executeAction`）。
  2. 扩展 `executeAction(rawAction, payload, source='internal', timeoutMs, targetDeviceId)` 增加第 5 可选参数透传给 `commandManager.execute({..., targetDeviceId})`（默认 `undefined` 时行为与 B 阶段 100% 一致）。
  3. `runMacroById` 改为返回汇总结果对象（保留全部原日志与广播行为）。
  4. `handleBrowserMessage` `hello` 分支：在原有 `{type:'hello', ...publicState()}` 之后追加 `client.sendJson({ type:'sceneState', ...sceneProfileManager.getPublicState() })`。
  5. `handleBrowserMessage` `selectDevice` 成功后调用 `sceneProfileManager.rememberForDeviceOrRestore(id)`，若有设备记忆则广播 `sceneState`。
  6. 新增 WS case：`sceneGet`、`sceneSwitch`、`sceneSave`、`sceneReset`、`sceneDelete`、`sceneSettings`、`action`（全部校验类型与字段长度，异常不抛出进程外）。
  7. HTTP `/api/` 鉴权之后新增：
     - `GET /api/scenes` → `{ ok:true, ...sceneProfileManager.getPublicState(), actions: actionEngine.listCatalog() }`
     - `POST /api/scenes/switch`（body `{sceneId}`）
     - `POST /api/scenes/save`（body `{profile}`）
     - `POST /api/scenes/reset`（body `{sceneId}`）
     - `POST /api/action`（body `{action, params, sceneId, macroId, timeoutMs}`）→ 调 `actionEngine.execute({..., source:'http-scene'})`，返回 `{ ok, action, executionStatus, errorCode?, status?, simulated?, unsupported?, detail, commandId, clientCommandId? }`（HTTP 200，业务结果看字段，风格与 `/api/command` 一致）。
  8. 设备面监听器 D-07 白名单在 `/api/` 之前拒绝（已有代码 `:653-657`），所以新 `/api/scenes*` 与 `/api/action` 自动在设备口返回 403，安全无新增暴露。加入测试断言。
  9. `controllerApi` 返回对象额外暴露 `sceneProfileManager`、`actionEngine` 便于测试内省（不暴露给前端）。

### 5.3 Dockerfile 检查
B 阶段 `Dockerfile` 已改为 `COPY --chown=node:node src ./src`（整目录复制），因此新增的 `src/*.mjs` 自动包含在镜像中，无需逐个改 Dockerfile。加一条测试断言检查 `Dockerfile` 含 `src` 目录复制。

---

## 6. 前端结构与共存方案（保留全部 96 个旧 DOM ID）

### 6.1 `web/index.html` 最小结构调整
- `<head>` 增加 `<link rel="stylesheet" href="scene.css">`（放在 `style.css` 后）。
- `<main class="layout">` 改为 `<main class="layout" id="classicWorkspaceWrap">`（原内部 96 个 id 与层级一概不动；不额外套 div，不破坏 `.layout` grid 和 `body.adv-on` 规则）。
- 在 `<main>` 前插入 `<section id="sceneHomeRoot" class="scene-home-root" hidden aria-label="场景首页"></section>`。
- 顶栏 `.top-status` 中 `btnAdv` 旁新增 `<button class="btn-ghost" id="btnSceneSwitchView" type="button">场景首页</button>`（新 id，不在 96 个旧 id 之列）。
- `<script src="office.js"></script>` 之后新增 `<script src="scene.js"></script>`（确保 `window.PF` 与 `office.js` 已初始化）。

### 6.2 路由与视图切换（`web/scene.js`，暴露 `window.PFScene`）
- 初始视图判定 `shouldStartInClassic()`：
  - `view=classic`、`tab` 参数存在、`advanced=1`、`float` 参数存在、`embed` 参数存在、`stealth` 参数存在、或 `location.hash` 以 `#tab-` 开头 → **经典视图**。
  - 其它情况（裸 `/`、`/?view=scene`）→ **场景新首页**（AP-4 #8）。
  - 这保证原有测试 URL（`/?tab=automation`、`/?tab=devices`）无需任何修改直接进入经典视图。
- `showScene()`：
  - `sceneHomeRoot.hidden = false`；`classicWorkspaceWrap.hidden = true`；
  - `document.body.classList.add('scene-view-active')`；`btnSceneSwitchView.textContent = '经典工作台'`；
  - `history.replaceState(null, '', location.pathname + '?view=scene')`；
  - 不重载页面、不关 WebSocket；向服务端发 `{type:'sceneGet'}` 同步最新状态。
- `showClassic(advanced=false)`：
  - `classicWorkspaceWrap.hidden = false`；`sceneHomeRoot.hidden = true`；移除 `scene-view-active`；
  - `btnSceneSwitchView.textContent = '场景首页'`；
  - 若 `advanced=true` 且 `office.js` 的 `btnAdv` 当前未处于 `adv-on`，模拟调用原 `btnAdv.click()` 展开高级面板（或者发 `history.replaceState` 更新 URL 并复用原按钮逻辑）；
  - `history.replaceState` 更新为 `?view=classic`（或带 `&advanced=1`）。
- `office.js` 配合改动（2 处小改）：
  - `btnAdv` 点击处理开头加：若 `window.PFScene && window.PFScene.isSceneViewActive()` 则 `window.PFScene.showClassic(true)` 并 `return`（在场景首页点顶栏「高级」也能直达经典高级视图）。
- `app.js` 配合改动（3 处小改，全部向后兼容）：
  1. `handleServer(msg)` 开头在调用 `PF.onServer` 后追加 `try { window.dispatchEvent(new CustomEvent('pf:message', { detail: msg })); } catch (e) {}`（`scene.js` 监听 `pf:message`，**不覆盖** `PF.onServer`，与 `office.js` 互不抢占）。
  2. `onKeydown(e)` 在 `captureHk` 处理之后加：`if (window.PFScene && window.PFScene.isSceneViewActive && window.PFScene.isSceneViewActive()) return;`（场景首页屏蔽经典裸键与 `` ` `` 老板键；经典视图不变）。
  3. `window.PF` 增加 `getSocket() { return socket; }` 与 `isSocketOpen() { return Boolean(socket && socket.readyState === 1); }`（供测试硬核验证切换场景/视图前后是同一个 WebSocket 实例且 `readyState===1`）。

### 6.3 场景首页 UI 布局（极简、状态真实）
1. 顶栏下方场景视图容器 `sceneHomeRoot`：
   - **状态与连接条**：当前目标（联网设备名 / ADB 真机 / 未连接手机）、模式徽标（真实模式 + Mock 时黄底「演示（模拟）」）、配对二维码小卡（复用 `vendor/qrcode.js` 在场景专用 canvas/img 绘制，含 6 位兜底配对码展示与「换码」按钮，文案注明「公网配对仍需手机端弹窗确认」）。
   - **场景切换栏**：4 个固定场景入口胶囊（听歌 / 短视频 / 播客 / 自定义）+ 用户自建场景胶囊 + 「管理场景」按钮；点击即 `PF.send({type:'sceneSwitch', sceneId})`。
   - **首次未选择场景**（`activeSceneId == null`）：显示 4 张大场景卡（图标、场景名、一句话简介、动作数量与「其中 N 项待接入媒体会话」诚实提示），点击任意卡 → 发 `sceneSwitch` → 进入该场景面板。
   - **已选场景动态面板**（`scenePanelStage`）：
     - 标题、描述、`sceneId` 徽标、`版本 v1`；
     - 动作按钮网格（按 `enabledActions`）：每个按钮含动作 label、实现状态徽标（`已实现` / `待 U3 媒体会话` / `待验证手势`）、绑定快捷键标签（即使快捷键总开关关也展示模板提示，但按钮注明快捷键总开关关）；未实现按钮使用虚线琥珀边框与 `data-implemented="false"`。
     - 短视频方向说明卡：`滚轮向下 = 下一条（SWIPE_UP · 手指向上滑） · 滚轮向上 = 上一条（SWIPE_DOWN）`；滚轮监听器只绑在 `scenePanelStage` 上，且仅当 `mouseMappingEnabled===true` 时执行动作映射，否则不拦截默认滚动。
     - **最近一次动作回执面板**（`sceneActionResult`）：展示动作名、`executionStatus` 原值、`errorCode`（如有）、`detail`、`commandId`、来源（按钮/快捷键/滚轮/HTTP），Mock 时顶部黄条「演示模式：以下为模拟执行结果，未连接真实手机」，未实现动作时显示「UNSUPPORTED：媒体会话控制尚未接入（待 U3），未向手机发送任何指令，未降级点屏」。
   - **折叠的场景设置 `<details class="scene-advanced">`**：
     - 快捷键总开关 checkbox（默认未勾，旁边文字「页面内快捷键（非系统全局），严禁裸键，冲突不覆盖」）；
     - 快捷键列表与编辑框（回车保存，非法/裸键/冲突时红字显示服务端返回原因，原值不变）；
     - 鼠标滚轮映射开关 checkbox（默认未勾，说明「仅在场景面板内生效」）；
     - 当前场景编辑：场景名、`enabledActions` 勾选（仅在该场景 `availableActions` 中勾选显隐）、播客 seek 秒数下拉（10/15/30/45/60，注明待 U3 生效）、`EXECUTE_SHORTCUT` 宏下拉（从 `macros` 选择已保存动作序列并添加按钮）；
     - 自定义场景管理：「新建自定义场景」按钮（以当前场景为蓝本生成 `custom_xxx` 或从模板新建）、「删除当前自定义场景」（仅 `builtin===false && custom===true` 可点）、「恢复当前内置场景默认」（仅 `builtin===true` 可点）。

### 6.4 键盘与滚轮前端绑定（`scene.js` 内部）
- `document.addEventListener('keydown', handler)`：
  - `isSceneViewActive()` 为 false 直接 return；
  - `settings.shortcutsEnabled !== true` 直接 return；
  - 焦点在 `input/textarea/select` 或 `isContentEditable` 时直接 return（即使带 Ctrl+Alt，防 AltGr 输入特殊字符被劫持）；
  - 从当前有效场景的 `defaultShortcuts` 找组合，先在前端跑同一套禁裸键校验；命中后发送 `{type:'action', action, params:{macroId}, sceneId, source:'hotkey', clientCommandId}`。

---

## 7. 测试方案（分层，绝不把 Mock 当真机）

### 7.1 单元测试 `tools/scene-unit-test.mjs`（直接 import 模块，零端口）
覆盖约 45+ 断言：
1. **Schema 与 11 必备字段**：4 个内置预设全部包含 11 必备字段且类型正确；`enabledActions ⊆ availableActions`；预设 `defaultShortcuts` 全部符合修饰键规则且无内部冲突；输入别名 `shortcuts` 归一到 `defaultShortcuts`；持久化输出不含 `shortcuts` 别名。
2. **快捷键安全**：拒绝裸 `Space`、`ArrowDown`、`Backspace`、`` ` ``、`Shift+P`；接受 `Ctrl+Alt+P`；规范化 `control+alt+p` → `Ctrl+Alt+P`；拒绝 `Ctrl+Alt+Delete`；同场景两动作映射同组合返回 `HOTKEY_CONFLICT` 且不覆盖。
3. **CRUD 与恢复默认**：内存临时 `configStore` 下新建自定义场景（`custom` 模板另存为 `custom_xxx`）、重名 ID 保护、内置不可删、自定义可删、删除当前自定义场景后回退安全状态、`resetBuiltin` 只清对应 override 不影响其它场景 override。
4. **per-device 记忆**：设备 A 切到 `podcast`、设备 B 切到 `music`，恢复 `rememberForDeviceOrRestore('A')` 得 `podcast`，`rememberForDeviceOrRestore('B')` 得 `music`；未知设备记忆保持当前场景；perDevice 写盘失败回滚内存。
5. **损坏隔离 6 组**：单条 override 含裸键回退不影响另一场景 override；`customScenes` 中间一条坏掉另两条保留；`scene` 非对象时 `devices/apiToken/macros/publicUrl` 全部原样保留；`activeSceneId` 指向已删除场景回退 `null`；`perDevice` 非对象回退 `{}`；重启 `configStore`（重新 `createConfigStore` + `load`）后持久化与自动修复落盘仍正确。
6. **Action Engine**：未实现媒体动作 5 个逐个断言返回 `FAILED / UNSUPPORTED` 且 `executeV1` 间谍调用 0 次、无 `simulated:true`；已实现 `SWIPE_UP` 映射为 `swipe dir:up`、`SHORT_VIDEO_TOGGLE_PLAY` 映射为 `tap(0.5,0.45)`（不是 `MEDIA_PLAY_PAUSE`）；`EXECUTE_SHORTCUT` 缺 `macroId` 返回参数错误、调用宏序列并据实上报部分失败；动作不在传入 `sceneId` 的 `availableActions` 内返回 `ACTION_NOT_IN_SCENE`。

### 7.2 隔离集成测试 `tools/scene-integration-test.mjs`（真实 `server.mjs` + `PORT=0` + 临时 DATA_DIR）
覆盖约 35+ 断言：
- 启动隔离服务、配对 2 台模拟手机（`v1` 与 `--v2` 能力各一）连接 `/device`；
- `GET /api/scenes`、`POST /api/action`（带正确 `apiToken`）：媒体动作返回 `UNSUPPORTED` 且两台模拟手机收到的 `cmd` 数增量均为 0；
- `SWIPE_UP` / `SHORT_VIDEO_TOGGLE_PLAY` / `VOLUME_UP` 经 `POST /api/action` 与 WS `type:'action'` 下发：模拟手机真实收到对应 V1 `cmd`（V2 手机含完整 11 字段与数字 `id`）并回 ACK，`actionResult` 收到 `executionStatus:'EXECUTED'`；
- `EXECUTE_SHORTCUT` 调用真实保存的宏：模拟手机收到宏步骤指令序列，`actionResult` 汇报步数；
- 目标锁定手机断开 → 场景动作返回 `OFFLINE` 且不落到模拟在线的另一台手机、不落 Mock（D-04 与场景集成）；
- 切场景后 `/device` 连接不断、设备列表不变、`activeDeviceId`/`lockedDeviceId` 不变、自动浏览状态不被场景切换打断（或按既有规则不受干扰）；
- 设备面监听器 `DEVICE_HOST=127.0.0.1` 开启时，设备口 `GET /api/scenes`、`POST /api/action` 均返回 403；
- 写入坏 `config.scene` 后重启同一 `DATA_DIR` 的隔离服务：服务正常启动，好场景保留、坏项恢复，且设备 token / `apiToken` 不变；主 `config.json` 整体写坏后依靠 `.bak` 恢复。
- 本地 Node 零运行时依赖静态检查：所有 `src/*.mjs` 仅 import `node:` 或相对路径。

### 7.3 无头 Chrome UI 测试 `tools/scene-ui-test.mjs`（私有 Chrome profile + CDP）
覆盖约 30+ 断言：
1. 裸 `/` 默认进入场景首页（`sceneHomeRoot` 可见、`classicWorkspaceWrap.hidden===true`）；首次无 `activeSceneId` 显示 4 张场景卡与扫码区。
2. DOM 兼容：原 96 个 DOM ID 在文档中**全部存在且数量 96 无丢失**（基线 ID 列表硬编码在测试中逐一核对）。
3. 点击「短视频」卡 → 场景切为 `short-video` 并持久化（`localStorage` 无场景业务数据）；切换前后 `PF.getSocket()` 为**同一 WebSocket 对象引用**且 `readyState===1`，模拟手机 `/device` 连接未断（服务端确认 `deviceClients` 同一连接）。
4. 场景按钮点真实 Action Engine：
   - 点 `SWIPE_UP` → 模拟手机收到 `swipe dir:up`，`sceneActionResult` 显示 `EXECUTED` 与 `commandId`；
   - 点 `SHORT_VIDEO_TOGGLE_PLAY` → 模拟手机收到 `tap(0.5,0.45)`，UI 标注「非媒体会话」；
   - 切到 `music`，点 `MEDIA_PLAY_PAUSE`（按钮标「待 U3 媒体会话」）→ `sceneActionResult` 显示 `FAILED` + `UNSUPPORTED` 与「未向手机发送任何指令」，模拟手机收到的指令总数**零增加**（服务端与客户端双向核对）。
5. 裸键安全：在场景首页开启场景快捷键总开关后，派发裸 `Space` / `ArrowDown` / `Backspace` → 模拟手机 0 条新指令、`phone` 不触发经典暂停/切页（`#feed` active 不变、无 `stealth` 类）；派发 `Ctrl+Alt+ArrowDown` → 收到 1 条 `swipe dir:up`。焦点放进场景设置 `<input>` 内再按 `Ctrl+Alt+ArrowDown` → 不触发（防输入冲突）。
6. 滚轮默认关：在场景面板派发 `wheel deltaY=100` 不下发指令；开启滚轮映射后仅在面板区域滚轮向下触发 `SWIPE_UP`，在面板外区域滚轮不触发；方向文案正确显示「滚轮向下 = 下一条」。
7. 切回经典工作台入口：`#classicWorkspaceWrap` 显示，经典快捷指令 `[data-quick="swipe-up"]` 仍真实下发设备，`office.js` 的 `PF.onServer` 设备列表渲染正常（未被 `scene.js` 覆盖），再回场景页仍不断 WS。
8. 刷新页面（同一临时 `DATA_DIR` 下重开页面）自动恢复上次选择的场景 `activeSceneId`。
9. 浏览器控制台零报错（`consoleErrors.length === 0`）。

### 7.4 原有回归与 Android 验证
- `npm run test:all`（`device-test` 35 + `ui-v2-test` 17 + `b-guard-test` 40 + `smoke` 18）**一轮全部通过**，加上 U2 三个新测试脚本连续跑 **2 轮**确认无端口/时序残留。`package.json` `test` / `test:all` 纳入 U2 测试脚本。
- Android 隔离验证（AP-1）：`assembleDebug` 与 `testDebugUnitTest`（11 个 JUnit 测试用例）在 `D:\AndroidToolchain` 独立工具链下执行，输出 APK SHA-256、证书指纹（隔离新 debug key，明确禁止覆盖真机安装）与测试 XML 报告。

---

## 8. 文件级实施清单汇总

| 文件 | 动作 | 说明 |
|---|---|---|
| `docs/u2/U2-SCENE-PROFILE-DESIGN.md` | 新增 | 本文档（先行提交） |
| `src/action-catalog.mjs` | 新增 | 动作注册表纯数据（16 个动作定义与实现状态） |
| `src/action-engine.mjs` | 新增 | 统一 Action Engine（短路未实现动作、序列动作聚合） |
| `src/scene-presets.mjs` | 新增 | 4 个内置场景预设 |
| `src/scene-schema.mjs` | 新增 | 11 字段校验、快捷键禁裸键/冲突检测、损坏隔离清洗 |
| `src/scene-profile-manager.mjs` | 新增 | SceneProfileManager（持久化、CRUD、per-device 记忆、迁移恢复） |
| `src/shared-controller.mjs` | 修改 | 接线模块、WS/HTTP 场景与 action 接口、`executeAction` 第 5 参、`runMacroById` 返回汇总、selectDevice 恢复设备场景记忆 |
| `web/index.html` | 修改 | 加 `scene.css`、`classicWorkspaceWrap` id、`sceneHomeRoot`、`btnSceneSwitchView`、`scene.js`；保留全部 96 个旧 id |
| `web/scene.css` | 新增 | 仅 `.scene-*` 作用域样式，不影响经典布局 |
| `web/scene.js` | 新增 | 场景首页、路由切换、动作按钮、真实回执显示、快捷键与面板滚轮绑定 |
| `web/app.js` | 修改 | `pf:message` 事件分发、场景视图跳过经典裸键、`PF.getSocket/isSocketOpen`（约 8 行） |
| `web/office.js` | 修改 | 场景视图下点「高级」直达经典高级（约 3 行） |
| `package.json` | 修改 | `test` 与 `test:all` 纳入 U2 单元/集成/UI 测试（不加任何 dependencies） |
| `tools/scene-unit-test.mjs` | 新增 | Schema/快捷键/CRUD/记忆/损坏隔离/Action Engine 单元测试 |
| `tools/scene-integration-test.mjs` | 新增 | 真实隔离 server + 模拟手机集成测试（含设备口 403、重启恢复） |
| `tools/scene-ui-test.mjs` | 新增 | 无头 Chrome 端到端测试（96 id、同 WS 引用、真实下发、UNSUPPORTED 零下发、裸键拒绝） |
| `docs/u2/U2-SCENE-TEST-REPORT.md` | 新增 | 实施后的真实测试报告、diff 摘要、风险与回滚方案 |

## 9. 回滚方案
- U2 全部改动在独立 Git commit 中（设计 commit 与实现 commit 分开），可随时 `git revert <u2-commit>` 或回退到 `a366147`（Android 编译 commit 若在其前，按实际 commit 顺序 revert 对应 U2 提交）。
- 配置层回滚：`config.scene` 为独立顶级键，删除该键即恢复纯 B 阶段配置行为，不影响 `devices/apiToken/macros/settings`；旧版 B 阶段 `server.mjs` 对未知 `scene` 键只透传忽略，无兼容障碍。
- 前端回滚：删除 `scene.js`/`scene.css` 引用即回到原 B 阶段单页（即使保留 `classicWorkspaceWrap` id 也不影响布局与脚本）。
