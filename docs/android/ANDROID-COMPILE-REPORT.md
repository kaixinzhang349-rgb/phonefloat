# AP-1 Android 隔离工具链与编译 / JVM 单元测试验证报告

- 阶段：第一步 Android 编译环境检查与隔离编译验证（AP-1）
- 结论：**`assembleDebug` 与 `testDebugUnitTest` 均真实编译/运行成功（BUILD SUCCESSFUL）**；首次 Kotlin 编译零错误通过；修复 1 处测试代码编译警告后第二次构建零警告通过；JVM 单元测试 **11/11 通过（0 失败、0 错误、0 跳过）**。
- 真机声明：**本报告所有结果均为本机隔离编译与纯 JVM 单元测试结果，不是真机测试，也不是真机验收。** 全程未安装、未卸载、未升级任何手机 APK，未连接或唤醒手机 ADB，未读取/复制/修改任何生产签名私钥。

---

## 1. 前置只读检查（AP-1 第 1 步）

按 AP-1 要求先检查电脑是否已有 Android Studio、JDK 17、Android SDK 34、Gradle 或可用 Gradle Wrapper：

| 检查项 | 结果 | 说明 |
|---|---|---|
| Android Studio | 未发现 | 标准安装目录、`D:\Program Files`、开始菜单路径均未发现 |
| JDK / `java` | PATH 与标准目录未发现可用 JDK | `PATH` 无 `java`；JDK 17 未预装 |
| Android SDK / SDK 34 | 未发现 | `ANDROID_HOME` 未设置，标准位置无 `platforms/android-34` |
| Gradle / `gradle-wrapper.jar` | 未发现可用全局或仓库 Wrapper | 仓库原导出包无 `gradle/wrapper/gradle-wrapper.jar` |
| 默认生产 debug.keystore | **不存在** | `C:\Users\Rowena\.android\debug.keystore` 不存在（仅检查存在性，未读取任何私钥） |

因此按 AP-1 授权在独立目录 `D:\AndroidToolchain\` 安装隔离工具链（总占用约 **2.1 GB**，含 `_downloads` 安装包、Gradle 依赖缓存、SDK 与 JDK/Gradle）。

## 2. 安装的工具链组件（全部位于 `D:\AndroidToolchain\`）

| 组件 | 版本 / 位置 | 获取来源与校验 |
|---|---|---|
| OpenJDK 17（微软构建） | `17.0.21.1+2-LTS`；`D:\AndroidToolchain\jdk-17` | `https://aka.ms/download-jdk/microsoft-jdk-17-windows-x64.zip`，187,838,519 字节，SHA-256 `364901796b376c427b4a0ff1caebc7ed37c0b055d6a1846b2e2258fc3b166683` |
| Gradle | `8.9`；`D:\AndroidToolchain\gradle-8.9` | 腾讯镜像 `mirrors.cloud.tencent.com/gradle/gradle-8.9-bin.zip`（`services.gradle.org` 本机 HEAD 超时，镜像可达），136,114,148 字节，SHA-256 `d725d707bfabd4dfdc958c624003b3c80accc03f7037b5122c4b1d0ef15cecab` |
| Android 命令行工具 | `cmdline-tools/latest`（build 11076708） | `dl.google.com` 官方包，153,583,359 字节，SHA-256 `4d6931209eebb1bfb7c7e8b240a6a3cb3ab24479ea294f3539429574b1eec862` |
| SDK Platform 34 | `platforms;android-34`（Pkg.Revision=3, API 34, ext 7） | `sdkmanager.bat --sdk_root=D:\AndroidToolchain\sdk` 官方安装，退出码 0 |
| Build-tools | `build-tools;34.0.0` | 同上，`source.properties` 校验 `Pkg.Revision=34.0.0` |
| Platform-tools | `37.0.3`（sdkmanager 默认附带依赖） | 同上；**未执行 `adb` 或任何真机安装任务** |

许可与目录约束：`sdkmanager --licenses` 与包安装均指定 `--sdk_root=D:\AndroidToolchain\sdk`，许可证文本仅写入 `D:\AndroidToolchain\sdk\licenses\`。安装过程不需要管理员权限、未修改沙箱边界。

## 3. 隔离环境变量与「零外溢」证据

### 3.1 仅子进程环境变量（不改系统/用户持久环境）
所有 `java`、`sdkmanager`、`gradle` 子进程使用独立环境变量：
- `JAVA_HOME=D:\AndroidToolchain\jdk-17`
- `ANDROID_HOME=D:\AndroidToolchain\sdk`、`ANDROID_SDK_ROOT=D:\AndroidToolchain\sdk`
- `ANDROID_USER_HOME=D:\AndroidToolchain\_home\.android`、`ANDROID_SDK_HOME=D:\AndroidToolchain\_home`
- `GRADLE_USER_HOME=D:\AndroidToolchain\gradle-user-home`
- `USERPROFILE=D:\AndroidToolchain\_home`、`HOME=D:\AndroidToolchain\_home`
- `TEMP=TMP=D:\AndroidToolchain\_tmp`
- `JAVA_TOOL_OPTIONS` 与 `GRADLE_OPTS` 显式附加 `-Duser.home=D:\AndroidToolchain\_home -Djava.io.tmpdir=D:\AndroidToolchain\_tmp`（双保险确保 Java 内部 `user.home` 指向隔离目录）
- Gradle 使用 `--no-daemon --console=plain`，任务结束后守护进程退出，不驻留后台守护进程。

`android/local.properties`（已在 `.gitignore` 忽略，未提交）内容为 `sdk.dir=D:/AndroidToolchain/sdk`。

### 3.2 复核证据（只读命令实测）
1. Windows 持久环境变量复核（PowerShell `[Environment]::GetEnvironmentVariable` 只读）：
   - 用户级 `PATH` 包含 `AndroidToolchain`？**False**
   - 机器级 `PATH` 包含 `AndroidToolchain`？**False**
   - 用户级 `JAVA_HOME`：**空（未设置）**
   - 用户级 `ANDROID_HOME`：**空（未设置）**
2. 用户目录缓存/私钥未被触碰（仅时间戳/目录名元数据检查）：
   - `C:\Users\Rowena\.android\debug.keystore` 构建前后均**不存在**；
   - `C:\Users\Rowena\.android` 仅有昨天 `2026-12-24 17:27` 的 `cache` 子目录，今天零新增/零修改；
   - `C:\Users\Rowena\.gradle` 仅有昨天 `2026-12-24 17:27` 的 `native` 与 `notifications/8.7`，今天零新增/零修改（无 `8.9`、无 `caches`）。
3. 本次构建自动生成的临时测试 `debug.keystore` 位置：**`D:\AndroidToolchain\_home\.android\debug.keystore`**（时间戳为本次构建时间，完全在独立目录内）。
4. 原导出包目录与 ZIP 未改动；原 `config.json`、VPS、FRP、防火墙、开机启动、签名私钥均未触碰。

## 4. 源码与构建配置调整记录（隔离副本内）

### 4.1 编译目标版本说明（未擅自改版本号与 SDK）
保留 `android/app/build.gradle.kts` 原有的 `compileSdk = 34`、`targetSdk = 34`、`minSdk = 26`、`versionCode = 3`、`versionName = "0.2.2"`、AGP `8.5.2`、Kotlin `1.9.24`（**未顺手改成 0.3.0**，避免未经批准改动正式版本发布配置）。`PhoneConnectionService.kt` 在 B 阶段上报的 `clientVersion: "0.3.0-b"` 保持不变。

### 4.2 为 JVM 单测做的最小调整与预防性 bug 修复
1. `android/app/build.gradle.kts`：仅新增 `testImplementation("junit:junit:4.13.2")`（Maven Central，传递依赖 `hamcrest-core:1.3`；纯 JUnit4 即可测试纯逻辑，**不引入 Robolectric/AndroidX Test 等重型依赖**）。
2. 新增 `android/app/src/main/java/com/phonefloat/remote/DedupeCore.kt`（纯 Kotlin，无 `android.*` / `org.json` 依赖）：
   - 把去重、LRU、TTL、在途合并逻辑抽成 `DedupeCore`（注入 `clockMs` 便于测试 TTL/时钟回拨，注入 `onChanged` 在锁外触发持久化，避免持锁 IO）；
   - 增加纯函数 `CommandTimeBudget.resolveBudgetMs` 与 `isExpired`（供 `PhoneConnectionService` 单调时钟过期判断与 JVM 测试共用）。
   - **预防性修复真实小 bug（自审发现，未流入真机）**：原 `DedupeStore.complete()` 在收到重复 `done()` 回调时仍会覆盖 `entries[commandId]`；现在每个 `executeDeduped` 任务用 `AtomicBoolean` 保证第一个 `done()` 生效、忽略后续重复回调，且 `complete` 只处理仍在 `inFlight` 中的任务。另对同一 `commandId` 的 `FAILED` 结果同样缓存，防失败非幂等指令重放。
3. `DedupeStore.kt` 改为薄 Android 持久化适配层（读写 `filesDir/pf_dedupe.json`、逐条容错解析、`.tmp` 重命名、`@Synchronized` 串行化写盘），`PhoneConnectionService.kt` 仅改两处引用（`DedupeCore.Result`、`CommandTimeBudget`），B 阶段握手/ACK/重连/手势分支原逻辑未动。
4. 新增 `android/app/src/test/java/com/phonefloat/remote/DedupeCoreTest.kt`：11 个 JUnit4 测试方法。
5. 其他 Kotlin 文件（`MainActivity.kt` B 阶段授权弹窗、`PhoneConnectionService.kt` B 阶段 Bearer/去重/预算/V2 hello）：**首次编译直接通过，没有发生 Kotlin 编译错误**。
6. `ControlAccessibilityService.kt`、`AndroidManifest.xml`、`accessibility_service_config.xml`（含 `canRetrieveWindowContent="false"`）**字节级未改动**（已在测试中对 Manifest 与基线 SHA-256 做硬断言）。

### 4.3 编译与测试执行日志与修复记录

| 次数 | 命令（隔离 cwd 为 `work/phonefloat/android`） | 耗时 | 退出码 | 结果与处理 |
|---|---|---|---|---|
| 1 | `gradle.bat --no-daemon --console=plain --stacktrace assembleDebug testDebugUnitTest` | 460.7s（7m40s） | **0** | `assembleDebug` 成功（`packageDebug` 完成）；`testDebugUnitTest` 11/11 通过；唯一警告：`DedupeCoreTest.kt:36:45 Parameter 'done' is never used` |
| 2（修复后） | 同上 | 29.7s（增量） | **0** | 将未使用形参改为 `{ _ -> ... }` 后，日志 `w:` 警告数为 **0**；`testDebugUnitTest` 11/11 通过；APK 哈希与第 1 次完全一致（主代码未变，可复现） |

日志归档位置（工作区 `artifacts/android-toolchain/`）：
- 工具链安装与 SDK 安装日志：`setup.log`、`java-version.log`、`gradle-version.log`、`sdk-licenses.log`、`sdk-install.log`、`toolchain-summary.json`
- 第 1 次构建摘要与第二次完整构建日志：`build-summary-1798169535.json`、`gradle-second-run-warning-free.log`（最后一次运行完整覆盖写入 `gradle-assembleDebug-testDebugUnitTest.log`，与 `gradle-second-run-warning-free.log` 相同）
- 签名证书对比：`apk-signing-comparison.json`
- JUnit XML：`work/phonefloat/android/app/build/test-results/testDebugUnitTest/TEST-com.phonefloat.remote.DedupeCoreTest.xml`（`tests=11 failures=0 errors=0 skipped=0`）

### 4.4 JVM 单元测试 11 项清单
1. `sameCommandIdExecutesTaskOnlyOnce` — 相同 `commandId` 仅执行 1 次任务，后续命中缓存重放结果；
2. `inFlightDuplicatesShareSingleTaskAndAllReceiveResult` — 在途重复指令合并回调、不重复执行、全部收到结果；
3. `throwingTaskCompletesAsFailedAndDoesNotBlockSubsequentCommands` — 任务异常转为 `FAILED`，且不阻塞后续指令，失败结果防重放缓存生效；
4. `duplicateDoneCallbacksAreIgnored` — 重复 `done()` 回调被忽略，不会覆盖首个结果；
5. `ttlExpiryAllowsReExecution` — 超过 TTL 后同 `commandId` 重新执行；
6. `clockRollbackToleranceWindowIsBounded` — 系统时间回拨容忍 60s 窗口，超窗口安全过期；
7. `lruEvictsLeastRecentlyUsedAndHitRefreshesOrder` — LRU 容量淘汰与访问刷新顺序正确；
8. `exportAndRestoreRoundTripPreservesFreshEntriesAndDropsExpired` — 持久化导出/导入往返保留未过期、剔除已过期记录；
9. `corruptedRestoreInputIsIgnoredItemByItem` — 空 key 坏项单独忽略，好项保留；
10. `commandTimeBudgetHandlesWallAndMonotonicFields` — `expiresAt/timestamp` 预算换算、60s 上限、无过期字段不过期、单调时钟超时边界正确；
11. `concurrentDuplicateCallsNeverExecuteTaskTwice` — 8 线程并发同 `commandId` 下任务仍只执行 1 次、8 个等待回调全部收到相同结果。

## 5. 构建产物与签名证书对比（重要安全警示）

| 项 | 隔离构建 `app-debug.apk` | 原导出包 `PhoneFloat-0.2.2-debug.apk` |
|---|---|---|
| 大小 | 1,677,405 字节 | 原包字节（见 SHA 清单） |
| SHA-256 | `4ede3715ee417f81bc335fc221e8a31ad256c08bb55e0af64b1f1b472c54c964` | `eea02ed09a35a345ca1dccf44536663174385280b3310c74b65ad91233cbb9f9` |
| 证书 DN | `C=US, O=Android, CN=Android Debug` | `C=US, O=Android, CN=Android Debug` |
| 证书 SHA-256 指纹 | `9bb92d0c8f5b5612e861688da0a89bec81cd28c8b26db04d0c8e648a5e9a32e2` | `642c90a01e8e83c60c5b6eb2bcdc8b773cd835bc3be950dfa7baa8311b4ac2d9` |

`apksigner verify --print-certs` 校验退出码均为 0（APK 签名本身有效），但**两份 APK 的签名证书指纹不同**：

> ⚠️ **严禁把本次隔离编译出的 `app-debug.apk` 安装到当前运行 PhoneFloat 的真机上！**
> 它与原包使用不同的 debug 私钥签名：直接覆盖安装会被 Android 拒绝（签名冲突）；若通过先卸载原 App 再安装来绕过，**会清除应用数据、已配对 token 与权限状态**，直接违反最高红线「不得自动向真机安装 APK、不得卸载 App、不得清除 App 数据、不更换 APK 签名」。
> 本产物仅用于证明：B 阶段 Kotlin 源码与 U2 阶段的 Android 改动在标准 AGP 8.5.2 / JDK 17 / SDK 34 下可以真实编译通过，且去重与预算核心逻辑通过 JVM 单元测试。

## 6. 尚未完成 / 阻塞项（如实声明）
- **真机编译产物验证与真机功能测试：BLOCKED（未做）**。受「不安装/卸载真机 APK、不换签名」红线约束，未在手机上运行新 APK；AP-1 范围内的「实装版本/证书指纹与原 `debug.keystore` 存在性」中，实装手机端证书指纹需真机只读 `adb shell dumpsys` 采集，因 `adb` 探测/连接真机未获单独批准且当前环境未连接授权测试机，保持待补测（不假设）。
- **D-05 正式签名私钥匹配证据不足**：本机不存在原 `debug.keystore` 或对应私钥，原 APK 签名证书指纹已记录为 `642c90a0…` 作为后续比对的基线锚点；在拿到原签名 keystore 并核验证书一致前，不会复制私钥、不会换签名、不会安装 APK。
- **MediaSession 媒体会话控制未开发**：Android 端仍未实现媒体会话动作，U2 场景中的 `MEDIA_*` 按钮在引擎层明确返回 `UNSUPPORTED`（见 U2 报告）。

## 7. 修改文件清单（Android 阶段独立 commit）与回滚方案
- 修改：`android/app/build.gradle.kts`、`android/app/src/main/java/com/phonefloat/remote/DedupeStore.kt`、`android/app/src/main/java/com/phonefloat/remote/PhoneConnectionService.kt`
- 新增：`android/app/src/main/java/com/phonefloat/remote/DedupeCore.kt`、`android/app/src/test/java/com/phonefloat/remote/DedupeCoreTest.kt`、`docs/android/ANDROID-COMPILE-REPORT.md`
- 未入库（gitignored 或外部目录）：`android/local.properties`、`android/build`、`android/app/build`、全部 `D:\AndroidToolchain\` 内容。

**回滚方案**：
1. 代码回滚：`git revert <android-commit>`（只回退本隔离提交对 Kotlin/JUnit 配置的改动，不影响后续 U2 提交）。
2. 工具链清理（可选，需用户确认后执行）：删除独立目录 `D:\AndroidToolchain\` 即彻底移除全部二进制、缓存、临时 SDK 与测试 debug.keystore；无需清理任何环境变量或系统配置（因为从未修改过）。
