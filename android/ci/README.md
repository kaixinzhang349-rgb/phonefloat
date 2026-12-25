# CI 公开测试签名说明（`debug.keystore`）

`android/ci/debug.keystore` 是 **专门供 CI 自动发版使用的公开测试用 debug keystore**（JKS 格式），不是任何开发者的个人私钥，更不是应用商店正式签名。

## 为什么把它放进公开仓库？

之前 `release-apk.yml` 直接使用 runner 默认的 `~/.android/debug.keystore`。GitHub Actions 的 runner 每次全新创建（或快照更新），各自随机生成 `debug.keystore`，导致：

- 实测 `v0.2.3` 与 `v0.2.4` 两个官方 Release APK 的签名证书 SHA-256 **完全不同**；
- Android 规定不同签名的 APK **不能覆盖安装**（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）；
- 因此 APP 内置「GitHub 检查更新 → 下载 APK」下载到的新包永远无法覆盖旧包，用户只能卸载重装（丢失配对配置与无障碍授权）。

`release-apk.yml` 现在在执行 `assembleDebug` **之前**，把本文件复制覆盖到 `$HOME/.android/debug.keystore`，并在环境变量已配置时同步覆盖 `$ANDROID_USER_HOME/debug.keystore` 与 `$ANDROID_SDK_HOME/.android/debug.keystore`（**不修改这些环境变量本身的值**，避免 AGP 因多个路径变量不一致抛出 `AndroidLocationsException`）。AGP 检测到 `debug.keystore` 已存在就会直接使用、不再随机生成。这样 **所有 CI 版本共享同一个固定证书，后续版本之间可以正常覆盖升级**。

## 安全属性与边界（请知悉）

- **公开凭据参数**：storePassword = `android`、alias = `androiddebugkey`、keyPassword = `android`（Android 标准 debug 口令）。由于 keystore 和口令都在公开仓库里，**任何人都能用它签出同证书 APK**。
- 这对自托管内测 debug 包是预期行为：它的作用只是让同一来源（本仓库 CI）的不同版本证书保持一致、可覆盖升级，**不提供「只有官方能签」的身份防伪能力**。请勿把它当作生产身份或用于 Play 商店上架。
- 若要正式发布商业版本，请另行配置保密的正式签名（GitHub Secrets 注入私有 keystore，**绝不提交进仓库**）；首次从本公开 debug 签名切换到正式签名时，用户需先卸载旧包再安装新包。
- **v0.2.3 / v0.2.4 老包的一次性迁移说明**：`v0.2.3` 与 `v0.2.4` 是用当时 runner 的临时随机 debug 密钥签发的，那两个临时私钥已随 runner 销毁、无法找回。因此从 `v0.2.3`/`v0.2.4` 升到 `v0.2.5` 及以上时仍需**一次性卸载旧包后再装新包**（卸载前注意配对配置会清除、重装后需重开无障碍）；**自 `v0.2.5` 起的后续 CI 版本之间将保持证书一致，可直接覆盖升级**。
- 本仓库源码 `android/app/build.gradle.kts` 保持与基线逐字节一致（AP-6a 零改动承诺），固定签名完全由 `release-apk.yml` 在构建前放置 keystore 实现，不修改应用构建脚本。
