# Changelog

All notable changes to PhoneFloat are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is SemVer.

## [Unreleased]

### Added

- **Macro visual editing**: custom macros can be loaded back into the builder, renamed and saved in place; draft steps can move up/down or be deleted before saving.
- **Macro stop control**: new `stopMacro` browser message, `macroStopAck` response and console stop button. Waiting between steps is interrupted immediately; a step already sent to the phone still settles through its real ACK/timeout path.
- **Clearer macro workspace UX**: primary actions stay visible while reorder/copy/delete move into an expandable More tray; the tray scrolls into view when opened. The console shows the selected/bound target phone, draft step count and total wait time, accessible action names, persistent save status and a 390px-safe responsive layout.
- **Save confirmation and draft protection**: `saveMacro` accepts a `clientCommandId` and answers with `macroSaveAck`; the editor clears only after confirmed persistence.
- **iPhone/iPad web-console adaptation**: safe-area layout, 44px touch targets and 16px form fields reduce Safari auto-zoom; 390px portrait and 844px landscape are covered by touch-emulated browser tests. Apple devices opening the Android pairing guide now get a dedicated console link instead of irrelevant installation steps.
- **New-user pairing onboarding**: when no phone is connected, the scene home shows a collapsible "3 steps to connect" guide (install/open app, scan QR or enter code, enable accessibility) with an iPhone Safari note, a live pairing-code countdown and a one-click copy of the full pairing text. If the page is opened on `127.0.0.1`/`localhost`, a warning explains why a phone cannot reach that address and offers the exact PowerShell start command (`DEVICE_HOST=<LAN IP>`) with a copy button.
- **Device-plane aware pairing QR**: the pairing QR, copy text, simple console and device page now prefer the real shareable origin (public URL first, then the non-loopback device-plane `DEVICE_HOST:DEVICE_PORT`, then the page origin) instead of hard-coding `location.origin`; separated management/device planes no longer show an unreachable QR target.
- **Friendlier admin-token login card**: the non-loopback management page gate is now a clear dark card with a "first time only, local access needs no token" note, a 3-step checklist pointing at `data/config.json` / `"apiToken"`, a show/hide password toggle, inline format hint for non-`pf_` values, and a note recommending the same-Wi-Fi pairing flow.
- **Visible status toasts everywhere**: feedback messages (copy success/failure, pairing fallbacks, start-command copy) now appear as a global floating toast even when the classic phone-only toast area is hidden on the scene home.
- **No dead end when V2 pairing is off**: choosing the V2 broker QR mode while `PAIR_BROKER_HTTP=1` is not set now falls back to the classic 6-digit code with an explicit toast, and the pairing card notes how to enable V2 instead of surfacing a 404.
- **No-same-Wi-Fi Tailscale quick setup**: `npm run start:tailscale` starts a loopback-only management console plus an isolated device plane, publishes a tailnet-only HTTPS endpoint through Tailscale Serve on port 8443, saves that origin into pairing messages and verifies the live route. Existing Serve/Funnel ports are left untouched. `tools/tailscale-verify.mjs` checks HTTPS, management-plane isolation, pairing and WebSocket authentication; its optional `--full-pair` mode performs a simulated-device pairing/command/ACK round trip and then revokes the test device. Real Android verification remains a separate step.
- **Windows no-Node bundle and double-click launchers**: `npm run package:win` builds `dist/PhoneFloat-win-x64/` plus a SHA-256-checked zip containing `node.exe`, the server, `使用说明.md` and five ASCII CRLF `.cmd` entry points (`Start-PhoneFloat.cmd`, `Stop-PhoneFloat.cmd`, `Status-PhoneFloat.cmd`, `Install-Startup.cmd`, `Remove-Startup.cmd`). The Tailscale start script now prefers a bundled `node.exe` when present, so unpacked bundle users never need Node or npm.
- **Launcher status/stop/autostart commands**: `tools/start-tailscale-windows.ps1` adds `-Status` (PID, health, Tailscale state, pairing URL, autostart state), `-Stop` (stops only PhoneFloat and keeps the Serve config), and `-InstallAutostart` / `-RemoveAutostart` (writes/removes `PhoneFloat-Tailscale.vbs` in the user Startup folder, hidden run, waits for Tailscale at logon). New npm scripts: `status:tailscale`, `stop:tailscale`, `autostart:install`, `autostart:uninstall`, `package:win`, `test:win-launcher`; `windows-launcher-static-test.mjs` joins `test:all` and CI.
- **5-minute onboarding guide**: new `docs/快速上手.md` (bundle vs source route, phone prep, pairing, cross-network check, FAQ), linked from the README top; README also documents the bundle, autostart and status/stop commands.

### Fixed

- **Stable headless-browser tests on slow machines**: `tools/test-helpers.mjs` now waits for a freshly launched Chrome page to reach `document.readyState === 'complete'` and exports `waitForPage(page, expr)`. `broker-qr-ui-test.mjs` polls the app-ready signal after reload instead of relying on a fixed 1.6 s sleep, removing intermittent F08/`connect.html` false failures without loosening any assertion.
- **Tailscale one-click start no longer appears to hang**: the Windows launcher now creates the PhoneFloat server through WMI as a detached process instead of `Start-Process`, so the background server does not inherit the caller's stdout handle. `npm run start:tailscale` returns normally in npm/CI/piped shells and still reuses an already-running instance from the PID file.
- **Macros stay bound to their original device**: each run snapshots its steps and target device. Switching the selected device or disconnecting the target cancels the remaining sequence instead of sending it to another phone; disconnecting an unrelated device does not cancel the run.
- **Truthful macro HTTP results**: `POST /api/macros/run` now returns the real `ok`, `cancelled`, `okSteps`, `failedSteps`, `completedSteps` and `totalSteps` instead of reporting `{ok:true}` after failed steps.
- **No false macro-save success**: failed config writes roll back the in-memory create/update and return an error ACK. The browser keeps the current draft on write failure, disconnect or confirmation timeout and can retry after recovery.
- **Reliable Safari resume and copy feedback**: background/BFCache/offline transitions invalidate stale sockets and reconnect on resume without replaying commands. Clipboard fallback now checks the actual result and never reports success when both methods fail.

## [0.2.5] — 2026-12-24

### Added

- **扫码配对**：控制台生成配对二维码（内容 `phonefloat://pair?server=<地址>&code=<6位码>`），简洁页配对卡和「设备」页都有；配对码一变/过期二维码自动刷新/隐藏。
- **手机 App 扫码**：新 `ScanActivity`（Camera2 + zxing `core:3.5.3` 解码）→ MainActivity 加「扫码配对（扫电脑上的二维码）」按钮；也注册了 `phonefloat://pair` deep link（MainActivity 的 VIEW intent-filter），系统相机/扫码器扫到也能打开 App 自动填好配对。
- 手机端版本：versionCode 3 / versionName 0.2.2（新增 CAMERA 权限，uses-feature camera required=false）。
- Web 端引入 `web/vendor/qrcode.js`（qrcode-generator，MIT）。

## [0.2.4] — 2026-12-24

### Added

- **浮窗更多模式**（「设备 → 置顶浮窗 → 浮窗模式」）：`完整` / `极简`（上滑·暂停·下滑 + 返回·主页）/ `迷你`（仅上滑/下滑）/ **`横条`**（一行 ↑ ⏸ ↓，窗口 320×72，最小）/ **`自定义`**（9 个按钮任选：上滑、暂停、下滑、返回、主页、点赞（点 93%,63%）、静音、音量 −、音量 +；至少保留一个）。
- 浮窗按钮面板改由 JS 按模式生成（`PAD_META / PAD_PRESETS / pipPadButtons() / renderPipPad()`），`pipPad.dataset.mode` 驱动布局；自定义勾选保存在 `phonefloat.settings.v1.floatButtons`。

### Fixed

- **浮窗「外边框」**：`body.pip-body` 去掉了 8px/10px 的页面 padding 与径向渐变背景（原本在浮窗四周露出一圈），改为 `padding:0; background:#090b10; overflow:hidden`；完整模式才补回内边距。按钮网格顶边贴住窗口、圆角收敛（16px→14px，横条 10px）。
- 无（OS 窗口自身的细边框 / Chrome「返回标签页」小图标由浏览器绘制，页面层改不了）。

## [0.2.3] — 2026-12-24

### Changed

- **UI 简化：默认「简洁模式」**。首页只保留：连接状态（在线/未连接/设备名）、三个大按钮（↑ 上滑 / ⏸ 暂停 / ↓ 下滑）、次要行（← 返回 / ⌂ 主页 / 静音 / ⧉ 浮窗）、音量滑条、配对码卡片（大号数字 + 换一个 / 复制接入信息）。
- **「高级」开关**：顶栏右侧「高级 / 收起高级」按钮展开原来的完整面板（手机演示画面、设备 / 自动化 / 接入 / 场景四个页签、事件日志）；状态存 localStorage（`phonefloat.ui.advanced`）。URL 带 `?tab=…`、`?advanced=1` 或 `#tab-…` 自动进入高级（不写 localStorage）。
- `window.PF` 暴露 `swipeStep`（总是下发 swipe，不再被演示信息流边界拦住）与 `toggleFloat`；简洁视图的音量滑条与浮动窗/侧栏音量条双向同步。
- `tools/smoke.mjs` 默认打开 `/?tab=devices`（演示画面与浮窗按钮在高级面板里）。

### Fixed

- 之前 `sim-phone` 无 WebSocket 的提示（0.2.1 已加）保留；`renderPair/updatePairExpire` 重构为同步更新简洁模式的配对码与倒计时。

## [0.2.2] — 2026-12-24

### Added

- **浮窗悬停显现**：PiP 浮窗默认半透明（未悬停时 opacity 可调，默认 25%，5–100%），鼠标移入 / 键盘聚焦时恢复完全不透明（`:hover` / `:focus-within`）；「设备」页新增「未悬停时透明度」滑条。
- **浮窗模式**：`完整`（原手机画面 + 按钮）/ `极简`（上滑 · 暂停 · 下滑 + 返回 / 主页 五键面板）/ `迷你`（仅上滑 / 下滑两个大按钮）；极简/迷你下隐藏手机画面并自动调整 PiP 窗口尺寸。
- **自定义快捷键**：「场景」页新增快捷键列表（9 个动作：上滑、下滑、暂停、返回、主页、音量 +、音量 −、静音、老板键），点「改键」直接按键录制（支持方向键、字母、Ctrl+字母，Esc 取消），存 localStorage（`phonefloat.settings.v1`），可恢复默认；快捷键逻辑改为查配置表，键盘动作与浮窗极简按钮都走 `swipeStep`。

## [0.2.1] — 2026-12-24

### Added

- **Auto-browse like strategy**: `runAuto` accepts `likeEvery: 0..50` — every Nth swipe taps the like position (93%, 63%). `routine.auto` now carries `likeEvery` and `likes`; console shows 「已发 N 次 · 赞 M 次」 and an input 「点赞策略（每 N 次赞一下，0=关）」.
- **Macro duplicate & reorder**: `duplicateMacro {id}` (non-builtin `… 副本`) and `moveMacro {id, dir: up|down}`; macro list has ↑ / ↓ / 复制 buttons. Built-in macros stay undeletable but can be copied then edited/deleted.
- **API token rotation**: `rotateApiToken` over `/ws` and `POST /api/token/rotate` return a new `pf_…` token and invalidate the old one immediately; console has a 「轮换」 button.
- **Richer HTTP API**: `GET /api/macros`, `POST /api/macros/run {id}`, `POST /api/auto {action:'start'|'stop', intervalSec, jitterPct, likeEvery}`; `GET /api/status` also returns a macro summary. Unknown `/api/*` paths answer JSON 404.
- **Audit log on disk**: events, HTTP commands, pairing and token rotation append one JSON line to `<DATA_DIR>/audit.jsonl` (never contains tokens or device secrets).

### Changed

- `tools/sim-phone.mjs` prints a clear Chinese message when the running Node lacks built-in WebSocket (needs Node 22+; `server.mjs` itself still runs on Node 18).
- README: removed a duplicated “不插线的热点方案” section; documented the new HTTP endpoints, like strategy, macro duplicate/reorder, token rotation, audit log and Node 22 note.
- `tools/device-test.mjs`: 10 new checks (23 → 33) covering the items above.
- `docs/功能矩阵.md`: 已知限制与后续 updated.

### Fixed

- HTTP API 未知路径此前落到静态文件处理（文本 404），现在统一返回 JSON 404 且先过鉴权。
- Android 9+ 明文 HTTP 被系统拦截（`CLEARTEXT communication to 192.168.x.x not permitted by network security policy`）：`AndroidManifest.xml` 的 `<application>` 加 `android:usesCleartextTraffic="true"`，重新编译 APK（0.2.1 / versionCode 2）。用 `http://` 局域网地址配对必需。
- `android/` 源码首次编译通过：Gradle 8.9 + JDK 17 + Android SDK 34 → `app-debug.apk`（1.37 MB，`com.phonefloat.remote`，versionName 0.2.0，minSdk 26 / targetSdk 34）。未在真机上安装验证。

## [0.2.0] — 2026-12-24

### Added

- **`device` backend for internet-only phones**: the Android app dials out to
  `ws(s)://…/device?token=…`; the browser forwards commands via the local server.
  No USB, ADB, hotspot, Bluetooth or same Wi-Fi required; phone keeps using its own
  cellular data, PC keeps its own broadband.
- **Pairing & device management**: `POST /api/pair` exchanges a 6-digit code (10 min TTL,
  rotated after use, 8 failed attempts/min rate limit) for a per-device `pfd_…` token;
  console lists devices (online/offline/current), select, rename, forget.
- **Automation**:
  - Auto-browse: server-side loop swiping up with configurable interval (1–300 s) and
    random jitter (0–50%), live counter, start/stop; stops on device offline/switch.
  - Quick commands (8): swipe up/down, pause/resume, back, home, mute, volume ±.
  - Custom macros: up to 20 steps (swipe, tap x/y, back, home, volume ±, set volume),
    per-step wait 0–10 s, saved to `data/config.json`; four built-in presets
    (meeting mode, mute, back-to-home, watch two + pause).
- **HTTP API**: `POST /api/command`, `GET /api/status` authenticated with `x-api-token`
  (also `Authorization: Bearer`); `GET /health`.
- **Android client** (`android/`): `MainActivity` pairing/status, foreground
  `PhoneConnectionService` (OkHttp WebSocket, auto-reconnect, heartbeat, volume sync),
  `ControlAccessibilityService` (`dispatchGesture` swipe/tap, back/home global actions),
  minimal permissions, no screen capture. **Source only — not compiled/device-tested yet.**
- **Console 2.0**: four tabs (设备 / 自动化 / 接入 / 场景), device list, pairing countdown,
  macro builder, quick command grid, API token/curl snippet, persona guide, event log.
- **Project assets**: `LICENSE` (MIT), `SECURITY.md`, `CONTRIBUTING.md`, `Dockerfile`,
  `deploy/` (Nginx, frps/frpc, Compose), GitHub Actions CI, `.gitignore`.
- **Tools/tests**: `tools/sim-phone.mjs` (virtual phone), `tools/device-test.mjs`
  (23 checks), `tools/ui-v2-test.mjs` (17 checks, headless Chrome end-to-end).

### Changed

- `server.mjs` rewritten around a transport-agnostic `execAction()`; auto-selects
  `device` → `adb` → `mock`; publicState now carries devices, pairing info, macros, routine.
- Config persists in `data/config.json` (override with `DATA_DIR`); saved on startup and
  after mutations. Device tokens stored as SHA-256 only.
- Web console side panel reorganised into tabs; `window.PF` bridge exposes v1 actions to
  `web/office.js`; legacy `/ws` commands unchanged.
- `app.js` keyboard shortcuts no longer fire while a select/button has focus.

### Security

- Pairing rate limit (8 failures/min → HTTP 429), code rotation after pairing, 10 min TTL.
- API token compared with `crypto.timingSafeEqual`.
- `/device` rejects unknown tokens with HTTP 401; per-device token revocation via console.
- Documentation and Nginx sample restrict public ingress to exactly `POST /api/pair` and
  WebSocket `/device`; management endpoints stay on loopback.

### Known issues / not verified

- Android APK has not been built or run on a real phone in the author's environment
  (no Android SDK). Protocol is covered by `sim-phone.mjs`.
- Public VPS + frp + Nginx path is documented but not exercised end-to-end.
- Real-network latency is estimated, not benchmarked.
- Optional ws-scrcpy screen mirroring is not bundled; device channel has no video return.
- Management endpoints have no login (local-only by design). See `SECURITY.md`.

## [0.1.0] — 2026-12-21

### Added

- Initial PhoneFloat console: browser mock Douyin-like feed, drag/wheel/right-click/tap
  gestures, volume strip + HUD, local `server.mjs` with hand-written WebSocket,
  `mock` and `adb` transports, Document Picture-in-Picture floating window, stealth
  "boss key" spreadsheet cover, optional ws-scrcpy iframe embed, 18-check `tools/smoke.mjs`.
- Design docs: `docs/方案梳理.md` (requirements, transport/isolation comparison, risks).
