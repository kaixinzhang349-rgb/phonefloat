# CI 公开测试签名说明（`debug.keystore`）

`android/ci/debug.keystore` 是 **专门供 CI 自动发版使用的公开测试用 debug keystore**（JKS 格式），不是任何开发者的个人私钥，更不是应用商店正式签名。

## 为什么把它放进公开仓库？

之前 `release-apk.yml` 直接使用 runner 默认的 `~/.android/debug.keystore`。GitHub Actions 的 runner 每次全新创建（或快照更新），各自随机生成 `debug.keystore`，导致：

- 实测 `v0.2.3` 与 `v0.2.4` 两个官方 Release APK 的签名证书 SHA-256 **完全不同**；
- Android 规定不同签名的 APK **不能覆盖安装**（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）；
- 因此 APP 内置「GitHub 检查更新 → 下载 APK」下载到的新包永远无法覆盖旧包，用户只能卸载重装（丢失配对配置与无障碍授权）。

`release-apk.yml` 现在在执行 `assembleDebug` **之前**，把本文件复制覆盖到 AGP `computeAndroidFolder` 可能选中的所有目录：不仅包括 `$HOME/.android/debug.keystore`、Java `user.home/.android/debug.keystore` 以及配置时的 `$ANDROID_USER_HOME`、`$ANDROID_PREFS_ROOT`、`$ANDROID_SDK_HOME/.android`、`$TEST_TMPDIR/.android`，还包括 **`$XDG_CONFIG_HOME/.android/debug.keystore`**（全程**不修改这些环境变量本身的值**，避免 AGP 因多个路径变量不一致抛出 `AndroidLocationsException`）。

**为什么必须覆盖 `XDG_CONFIG_HOME/.android`**：AGP 8.5.2 的 `KeystoreHelper.defaultDebugKeystoreLocation` 调用 `AndroidLocationsProvider.getPrefsLocation()`，其目录优先级为 `ANDROID_USER_HOME`/`ANDROID_PREFS_ROOT`/`ANDROID_SDK_HOME` → `TEST_TMPDIR` → `XDG_CONFIG_HOME` → `user.home` → `HOME`。GitHub `ubuntu-latest` 预设了 `XDG_CONFIG_HOME=/home/runner/.config`（优先级高于 `~/.android`），因此只写 `~/.android` 不会生效（`v0.2.5` 首次尝试就踩了这个坑，实际签出了 runner 随机证书 `6a8f0f32…`）。修正后已在本地模拟 `XDG_CONFIG_HOME` 复现旧 bug 并验证新逻辑签名一致，又在真实 GitHub Actions 全新 runner 上发版 `v0.2.6` 实测产物证书为 `44f93481…`。AGP 检测到 `debug.keystore` 已存在就会直接使用、不再随机生成。这样 **所有 CI 版本共享同一个固定证书，后续版本之间可以正常覆盖升级**。

## 安全属性与边界（请知悉）

- **公开凭据参数**：storePassword = `android`、alias = `androiddebugkey`、keyPassword = `android`（Android 标准 debug 口令）。由于 keystore 和口令都在公开仓库里，**任何人都能用它签出同证书 APK**。
- 这对自托管内测 debug 包是预期行为：它的作用只是让同一来源（本仓库 CI）的不同版本证书保持一致、可覆盖升级，**不提供「只有官方能签」的身份防伪能力**。请勿把它当作生产身份或用于 Play 商店上架。
- 若要正式发布商业版本，请另行配置保密的正式签名（GitHub Secrets 注入私有 keystore，**绝不提交进仓库**）；首次从本公开 debug 签名切换到正式签名时，用户需先卸载旧包再安装新包。
- **v0.2.3 / v0.2.4 / v0.2.5 老包的一次性迁移说明**：这三个历史版本分别用当时 runner 的临时随机 debug 密钥签发（实测证书 SHA-256 分别为 `5d1ddb6b…`、`a2b96db4…`、`6a8f0f32…`），临时私钥已随 runner 销毁、无法找回。因此从这三个旧版中的任意一个升到 `v0.2.6` 及以上时均需**一次性卸载旧包后再装新包**（卸载前注意配对配置会清除、重装后需重开无障碍）；**自 `v0.2.6` 起的后续 CI 版本之间证书固定为 `44f93481…`，可直接覆盖升级**。
- 本仓库源码 `android/app/build.gradle.kts` 保持与基线逐字节一致（AP-6a 零改动承诺），固定签名完全由 `release-apk.yml` 在构建前放置 keystore 实现，不修改应用构建脚本。
