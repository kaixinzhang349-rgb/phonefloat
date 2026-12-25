# U3 AndroidManifest.xml 字节级基线变更记录与精确白名单说明（AP-5c C1）

- 变更前 Git 基线：`6f0da8c`（本批执行前基线 HEAD；`AndroidManifest.xml` 自原始导出 `dcf578d` 起未改动）
- 变更前 SHA-256：`af1193c3dee4f4a75cec8f8633d7846f0c30f102107920a251a6885656849cb5`（与 `BASELINE_SHA256SUMS.json` 和 `artifacts/ap5/baseline-6f0da8c-hashes.json` 一致）
- 变更后 SHA-256（源码 `android/app/src/main/AndroidManifest.xml`）：`6b87eae4513c4d570d59e03fa4edff8be2c6680b39d58aa141950bc6de1fa3ca`
- 变更原因与范围：AP-5c 明确批准 M1 方案第 1～3 项——「新增 MediaSessionManager」「新增空实现 NotificationListenerService，作为媒体会话枚举所需的授权入口」「在 AndroidManifest.xml 声明对应服务」。

## 1. 为什么必须修改 Manifest（不能为通过测试而删掉服务声明）

Android 平台 API `MediaSessionManager.getActiveSessions(componentName)` 的框架安全契约要求：传入的 `ComponentName` 必须是一个**已在系统设置中被用户启用「通知使用权」的 `NotificationListenerService`**，否则框架抛出 `SecurityException`。因此如果不声明该服务，即使编写了 `MediaSessionController`，在 Android 上也永远只能走 `SecurityException` 分支，无法合法枚举媒体会话。

同时遵循以下隐私与边界约束：
1. **只在 `<application>` 内新增一个 `<service>` 声明**，不使用任何 `<uses-permission>`（不新增权限申请项）。对通知监听服务的访问限制通过 `android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"` 声明在 `<service>` 标签上，该权限是系统签名级权限，**只有 Android 系统进程能绑定此服务，其它第三方 App 无法绑定**。
2. **不声明 `MediaButtonReceiver`、不写任何 `MediaButton` intent-filter**（不劫持耳机按键/物理媒体键）。
3. **不读取任何通知内容**：`MediaSessionListenerService.kt` 中 `onNotificationPosted` 与 `onNotificationRemoved` 均为空实现（静态检查确保剥离注释后代码体内不出现 `sbn.` / `sbn?.` 属性或方法访问）。
4. **无障碍配置 `accessibility_service_config.xml` 不变**：`canRetrieveWindowContent="false"`、`canPerformGestures="true"` 原样保留；`ControlAccessibilityService` 声明不变。
5. **其余字节零改动**：测试中的白名单实现方式是「从当前 Manifest 文本中精确删除唯一允许的 service 块（含前导空行），计算剩余文本的 SHA-256 并与基线 SHA-256 比对」。如果未来有人在 Manifest 其它任何位置增删哪怕一个字符（例如偷偷加一个 `<uses-permission>`、改 `allowBackup`、加 receiver），该 SHA 比对立即失败——这不是屏蔽安全检查，而是把白名单精确收敛到唯一获批块。
6. **编译后 APK 二进制 Manifest 双重验证**：用 SDK 34 `aapt.exe dump xmltree app-debug.apk AndroidManifest.xml` 实测确认合并后的 Manifest 合法解析、含新服务、不含 `MediaButtonReceiver`，且 `<uses-permission>` 列表与原包完全相同（仍为 INTERNET、FOREGROUND_SERVICE、FOREGROUND_SERVICE_SPECIAL_USE、POST_NOTIFICATIONS、MODIFY_AUDIO_SETTINGS、CAMERA 这 6 个）。

## 2. 精确 diff（`git diff 6f0da8c -- android/app/src/main/AndroidManifest.xml`）

```diff
--- a/android/app/src/main/AndroidManifest.xml
+++ b/android/app/src/main/AndroidManifest.xml
@@ -57,5 +57,15 @@
                 android:name="android.accessibilityservice"
                 android:resource="@xml/accessibility_service_config" />
         </service>
+
+        <service
+            android:name=".MediaSessionListenerService"
+            android:label="@string/app_name"
+            android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"
+            android:exported="true">
+            <intent-filter>
+                <action android:name="android.service.notification.NotificationListenerService" />
+            </intent-filter>
+        </service>
     </application>
 </manifest>
```

`android:exported="true"` 说明：Android 12+（`targetSdk=34`）要求带 `<intent-filter>` 的组件显式声明 `exported`；NotificationListenerService 必须由系统通过 intent 绑定，因此必须为 `true`，其安全性由上一行 `android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"` 保证。

## 3. 完整 SHA-256 对照

- 变更前：`af1193c3dee4f4a75cec8f8633d7846f0c30f102107920a251a6885656849cb5`（原始 `BASELINE_SHA256SUMS.json` 中 `phonefloat/android/app/src/main/AndroidManifest.xml` 同一值）。
- 变更后：`6b87eae4513c4d570d59e03fa4edff8be2c6680b39d58aa141950bc6de1fa3ca`。

## 4. 仍然未做 / 未验证的事项
- 构建出的 APK 签名仍为隔离测试证书 `9bb92d0c8f5b5612e861688da0a89bec81cd28c8b26db04d0c8e648a5e9a32e2`（不是原包的 `642c90a0…`）。
- 真机通知使用权授予流程、系统绑定回调、`MediaSessionManager.getActiveSessions` 在真实手机上的行为**全部未验证（T-C 禁装 APK，BLOCKED）**。
