package com.phonefloat.remote

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.security.KeyPair
import java.util.concurrent.TimeUnit

/**
 * 配对入口（F10）：
 * - 支持旧 V1（server + 6 位 code）与 V2（v=2 + server + pairingId + secret + exp，ECDH 加密信封下发 token）。
 * - 统一经 BrokerPairPayloadParser.parse(queryMap, nowMs, true, true) 分流；用户已批准 RFC1918 私网 HTTP 配对，
 *   公网 IP 与域名 http:// 在发请求前拒绝，私网 http 一律弹明文风险确认框后由本人确认才继续。
 * - SharedPreferences("pf") 仍只写原 4 键：serverUrl、token、deviceId、deviceName。
 */
class MainActivity : Activity() {

    private lateinit var shareLinkEt: EditText
    private lateinit var serverEt: EditText
    private lateinit var codeEt: EditText
    private lateinit var nameEt: EditText
    private lateinit var statusTv: TextView

    private val prefs by lazy { getSharedPreferences("pf", MODE_PRIVATE) }
    private val pairHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build()
    }
    private var pairDialog: AlertDialog? = null
    @Volatile private var pairingInProgress = false

    /** 内存态待确认 V2 配对：不写入 SharedPreferences，用完/取消/失败立即覆空引用。 */
    private data class PendingBrokerPair(
        val server: String,
        val pairingId: String,
        var secret: String,
        val expiresAt: Long,
        var deviceNonce: String,
        var keyPair: KeyPair?,
        val createdAtMs: Long
    )

    private class BusinessPairException(val httpStatus: Int, val errorCode: String, messageText: String) : Exception(messageText)

    @Volatile private var pendingBrokerPair: PendingBrokerPair? = null

    // —— GitHub 更新配置（独立 SharedPreferences "pf_update"，绝不改原 "pf" 4 键）——
    private val updatePrefs by lazy { getSharedPreferences("pf_update", MODE_PRIVATE) }
    private lateinit var updateRepoEt: EditText
    private lateinit var autoCheckUpdatesCb: CheckBox
    private lateinit var allowPrereleaseCb: CheckBox
    private lateinit var updateStatusTv: TextView
    @Volatile private var updateChecking = false
    private var lastAvailableInfo: UpdateCheckResult.UpdateAvailable? = null

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7)
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F5F6F8"))
            setPadding(dp(20), dp(28), dp(20), dp(24))
        }
        val scroll = ScrollView(this)
        scroll.addView(root, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(scroll)

        root.addView(label("PhoneFloat 手机端", 22f, "#111827"))
        root.addView(label("让电脑网页 / 浮窗经互联网操控这台手机：上滑、下滑、暂停/继续、返回、主页、音量。无需 USB、无需与电脑同一网络。", 13f, "#6B7280"))

        root.addView(label("新手推荐：粘贴对方发来的「配对链接」或「整段分享文字」，一键识别自动填好", 13f, "#0F766E", top = 16))
        shareLinkEt = input("粘贴配对链接或微信/豆包/WorkBuddy 里复制的整段配置文字", "")
        root.addView(shareLinkEt)
        root.addView(actionButton("从剪贴板粘贴并一键配对", true, 10) { pasteFromClipboardAndPair() })
        root.addView(actionButton("识别上方已粘贴的内容", false, 8) { applyShareTextInput(shareLinkEt.text.toString()) })

        root.addView(label("手动配置：服务器地址（HTTPS，或局域网私网 IP 如 http://192.168.x.x:端口）", 12f, "#6B7280", top = 18))
        serverEt = input("http://127.0.0.1:5173", prefs.getString("serverUrl", "") ?: "").also {
            it.inputType = InputType.TYPE_TEXT_VARIATION_URI
        }
        root.addView(serverEt)

        root.addView(label("6 位配对码（电脑控制台「设备」页显示；已有 token 时可留空直接重连）", 12f, "#6B7280", top = 12))
        codeEt = input("123456", "").also {
            it.inputType = InputType.TYPE_CLASS_NUMBER
            it.maxEms = 6
        }
        root.addView(codeEt)

        root.addView(label("设备名称（在电脑控制台里显示）", 12f, "#6B7280", top = 12))
        nameEt = input("我的手机", prefs.getString("deviceName", Build.MODEL) ?: Build.MODEL)
        root.addView(nameEt)

        root.addView(actionButton("配对并连接", true, 18) { onManualPairClicked() })
        root.addView(actionButton("扫码配对（扫电脑上的二维码）", false, 10) {
            startActivityForResult(Intent(this, ScanActivity::class.java), 21)
        })
        root.addView(actionButton("用已保存 token 直接连接", false, 10) {
            if (prefs.getString("token", "").isNullOrEmpty()) toast("还没有 token，请先配对") else startConnectionService()
        })
        root.addView(actionButton("打开系统无障碍设置（开启「${getString(R.string.acc_label)}」）", false, 10) {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        })
        root.addView(actionButton("应用信息（关闭电池优化 / Android 13+ 允许受限设置）", false, 10) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        })
        root.addView(actionButton("停止连接服务", false, 10) {
            stopService(Intent(this@MainActivity, PhoneConnectionService::class.java))
            toast("已停止连接服务")
        })

        statusTv = label("", 12.5f, "#374151", top = 14)
        root.addView(statusTv)

        // —— GitHub 版本更新区块 ——
        root.addView(label("GitHub 版本更新（公开仓库 Release）", 15f, "#111827", top = 22))
        root.addView(
            label(
                "默认官方公开仓库，也可填写你自己的公开仓库（owner/repo 或 https://github.com/owner/repo）。更新配置独立保存在 pf_update，不影响配对绑定。",
                12f, "#6B7280", top = 4
            )
        )
        updateRepoEt = input("owner/repo", updatePrefs.getString("githubRepo", UpdateCheckerCore.DEFAULT_REPO) ?: UpdateCheckerCore.DEFAULT_REPO).also {
            it.inputType = InputType.TYPE_TEXT_VARIATION_URI
        }
        root.addView(updateRepoEt)
        autoCheckUpdatesCb = CheckBox(this).apply {
            text = "启动 App 时自动检查更新"
            textSize = 13.5f
            isChecked = updatePrefs.getBoolean("autoCheck", true)
            setOnCheckedChangeListener { _, _ -> persistUpdateSettings() }
        }
        allowPrereleaseCb = CheckBox(this).apply {
            text = "包含预发布版本（prerelease）"
            textSize = 13.5f
            isChecked = updatePrefs.getBoolean("allowPrerelease", false)
            setOnCheckedChangeListener { _, _ -> persistUpdateSettings() }
        }
        root.addView(autoCheckUpdatesCb)
        root.addView(allowPrereleaseCb)
        root.addView(actionButton("检查更新", true, 8) { checkForUpdates(silent = false) })
        root.addView(actionButton("打开 GitHub 发布页（手动查看/下载）", false, 8) { openReleasesPage() })
        updateStatusTv = label("", 12.5f, "#374151", top = 8)
        root.addView(updateStatusTv)

        root.addView(
            label(
                "使用提示：\n" +
                    "1) Android 13+ 侧载安装后，无障碍开关若是灰色：应用信息 → 右上角 ⋮ → 允许受限设置。\n" +
                    "2) 小米 / OPPO / vivo 等请给本应用开启自启动、关闭电池优化、最近任务加锁。\n" +
                    "3) 使用期间保持手机亮屏解锁、抖音在前台；手势只会落到当前前台界面。\n" +
                    "4) 本应用只执行固定动作（滑动 / 点击 / 返回 / 主页 / 音量），不做截屏、不读通知、不上传数据。",
                12f, "#6B7280", top = 14
            )
        )

        if (autoCheckUpdatesCb.isChecked) {
            checkForUpdates(silent = true)
        }
    }

    /* ---------------- GitHub 版本更新（独立模块，纯核心见 UpdateCheckerCore） ---------------- */

    private fun persistUpdateSettings() {
        val norm = UpdateCheckerCore.normalizeRepo(updateRepoEt.text.toString())
        val e = updatePrefs.edit()
            .putBoolean("autoCheck", autoCheckUpdatesCb.isChecked)
            .putBoolean("allowPrerelease", allowPrereleaseCb.isChecked)
        if (norm != null) e.putString("githubRepo", norm)
        e.apply()
    }

    private fun currentAppVersionName(): String {
        return try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.2.2"
        } catch (e: Exception) {
            "0.2.2"
        }
    }

    private fun checkForUpdates(silent: Boolean) {
        if (updateChecking) {
            if (!silent) toast("正在检查更新，请稍候…")
            return
        }
        val norm = UpdateCheckerCore.normalizeRepo(updateRepoEt.text.toString())
        if (norm == null) {
            updateStatusTv.text = "仓库格式不正确：请填 owner/repo 或 https://github.com/owner/repo（仅限 github.com 公开仓库）"
            updateStatusTv.setTextColor(Color.parseColor("#B91C1C"))
            if (!silent) toast("仓库地址格式不正确")
            return
        }
        persistUpdateSettings()
        updateChecking = true
        if (!silent) {
            updateStatusTv.text = "正在检查 GitHub Release（当前版本 ${currentAppVersionName()}）…"
            updateStatusTv.setTextColor(Color.parseColor("#374151"))
        }
        val currentVer = currentAppVersionName()
        val allowPre = allowPrereleaseCb.isChecked
        val apiUrl = UpdateCheckerCore.buildReleasesApiUrl(norm)

        Thread {
            val result: UpdateCheckResult = try {
                val req = Request.Builder()
                    .url(apiUrl)
                    .header("Accept", "application/vnd.github+json")
                    .header("User-Agent", "PhoneFloat-Android-UpdateChecker")
                    .build()
                pairHttpClient.newCall(req).execute().use { resp ->
                    val code = resp.code
                    val text = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        UpdateCheckResult.Failure(UpdateCheckerCore.httpFailureMessage(code), code)
                    } else {
                        try {
                            val list = UpdateCheckerCore.parseReleasesJson(text)
                            UpdateCheckerCore.selectBestRelease(list, currentVer, allowPre, norm)
                        } catch (e: Exception) {
                            UpdateCheckResult.Failure("解析 GitHub 返回数据失败：" + (e.message ?: "格式错误").take(80), code)
                        }
                    }
                }
            } catch (e: Exception) {
                UpdateCheckResult.Failure("检查更新失败（网络异常）：${(e.message ?: "请检查网络连接").take(80)}", null)
            }
            runOnUiThread {
                updateChecking = false
                handleUpdateResult(result, norm)
            }
        }.start()
    }

    private fun handleUpdateResult(result: UpdateCheckResult, norm: String) {
        when (result) {
            is UpdateCheckResult.UpdateAvailable -> {
                lastAvailableInfo = result
                updateStatusTv.text = "发现新版本：${result.latestTag}（当前 ${result.currentVersion}）"
                updateStatusTv.setTextColor(Color.parseColor("#0F766E"))
                val notes = if (result.releaseNotes.length > 2500) result.releaseNotes.take(2500) + "\n\n……（更多内容请点「打开发布页」查看）" else result.releaseNotes
                val apkLine = if (result.bestApk != null) "\n\n可用安装包：${result.bestApk.name}（将调用系统下载器下载，下载完成后请在通知栏点击手动安装）。\n首次安装可能需在系统设置中允许本应用「安装未知应用」，全过程由你本人确认。"
                else "\n\n该 Release 暂未附带 .apk 资产，请点「打开发布页」手动下载。"
                AlertDialog.Builder(this)
                    .setTitle("发现新版本 ${result.latestTag}")
                    .setMessage("更新日志：\n${notes.ifEmpty { "（未填写更新说明）" }}$apkLine")
                    .setPositiveButton(if (result.bestApk != null) "下载 APK" else "打开发布页") { _, _ ->
                        val apk = result.bestApk
                        if (apk != null) downloadApkWithDownloadManager(apk, result.latestTag) else openSafeReleaseUrl(result.htmlUrl)
                    }
                    .setNeutralButton("打开发布页") { _, _ -> openSafeReleaseUrl(result.htmlUrl) }
                    .setNegativeButton("稍后", null)
                    .show()
            }
            is UpdateCheckResult.UpToDate -> {
                updateStatusTv.text = "当前已是最新版本（当前 ${result.currentVersion}，仓库最新 ${result.latestTag}）"
                updateStatusTv.setTextColor(Color.parseColor("#0F766E"))
            }
            is UpdateCheckResult.NoReleasesFound -> {
                updateStatusTv.text = if (!result.allowPrerelease) {
                    "仓库 ${result.normalizedRepo} 暂无正式版 Release。可勾选「包含预发布版本」，或在 GitHub 推送 v* 标签触发自动发版。"
                } else {
                    "仓库 ${result.normalizedRepo} 暂未发布任何 Release。可在 GitHub 打 v* 标签发布首版。"
                }
                updateStatusTv.setTextColor(Color.parseColor("#B45309"))
            }
            is UpdateCheckResult.Failure -> {
                updateStatusTv.text = result.userMessage
                updateStatusTv.setTextColor(Color.parseColor("#B91C1C"))
            }
        }
    }

    private fun openReleasesPage() {
        val url = UpdateCheckerCore.buildReleasesPageUrl(updateRepoEt.text.toString())
        if (url == null) {
            toast("仓库地址格式不正确，无法打开发布页")
            return
        }
        persistUpdateSettings()
        openSafeReleaseUrl(url)
    }

    private fun openSafeReleaseUrl(url: String) {
        if (!UpdateCheckerCore.isAllowedReleasePageUrl(url)) {
            toast("出于安全考虑，拒绝打开非 github.com 的发布地址")
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (e: Exception) {
            toast("未找到可打开网页的浏览器应用")
        }
    }

    private fun downloadApkWithDownloadManager(asset: ApkAssetInfo, tag: String) {
        if (!UpdateCheckerCore.isAllowedApkDownloadUrl(asset.downloadUrl)) {
            toast("下载地址未通过安全域名校验，已拒绝下载")
            return
        }
        val fileName = UpdateCheckerCore.sanitizeApkFileName(asset.name)
        try {
            val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(asset.downloadUrl)).apply {
                setTitle("PhoneFloat $tag 更新包")
                setDescription("正在从 GitHub 下载 APK，完成后点击通知手动安装")
                setMimeType("application/vnd.android.package-archive")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)
            }
            val downloadId = dm.enqueue(req)
            updateStatusTv.text = "已开始系统下载（任务 #$downloadId）：下载完成后请在通知栏点击安装；若提示未知来源，请按系统提示授权。"
            updateStatusTv.setTextColor(Color.parseColor("#0F766E"))
            toast("已开始下载，请在通知栏查看进度")
        } catch (e: Exception) {
            toast("启动系统下载失败：${(e.message ?: "未知错误").take(60)}，请改用「打开 GitHub 发布页」手动下载")
        }
    }

    override fun onResume() {
        super.onResume()
        if (::statusTv.isInitialized) refreshStatus()
        handlePairIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handlePairIntent(intent)
    }

    /** 扫码（App 内）或外部扫码打开 phonefloat://pair?... 时先经白名单解析与用户确认 */
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 21 && resultCode == RESULT_OK) {
            val payload = data?.getStringExtra("payload")
            if (!payload.isNullOrEmpty()) applyPairPayload(Uri.parse(payload))
            else toast("没有扫到内容")
        }
    }

    private fun handlePairIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme == "phonefloat") {
            // 清 intent.data 并回写 setIntent，防止旋转屏幕 / onResume 重复消费同一 deep link
            intent.setData(null)
            setIntent(intent)
            applyPairPayload(data)
        }
    }

    private fun clearPendingBrokerMemory() {
        pendingBrokerPair?.let { p ->
            p.secret = ""
            p.deviceNonce = ""
            p.keyPair = null
        }
        pendingBrokerPair = null
    }

    private fun applyPairPayload(uri: Uri) {
        if (uri.scheme != "phonefloat" || uri.host != "pair") {
            toast("二维码内容不对")
            return
        }
        // 防重复参数污染：同名 query 出现多次直接拒绝
        val queryMap = LinkedHashMap<String, String?>()
        for (name in uri.queryParameterNames) {
            val values = uri.getQueryParameters(name)
            if (values.size != 1) {
                toast("二维码内容不对：存在重复参数")
                return
            }
            queryMap[name] = values.firstOrNull()
        }
        val nowMs = System.currentTimeMillis()
        when (val payload = BrokerPairPayloadParser.parse(queryMap, nowMs, true, true)) {
            is PairPayload.Legacy -> applyLegacyPairPayload(payload.server, payload.code)
            is PairPayload.Broker -> applyBrokerPairPayload(payload, nowMs)
            is PairPayload.Rejected -> {
                clearPendingBrokerMemory()
                toast("二维码内容不对：${payload.reason}")
            }
        }
    }

    /** 仅在用户主动点击按钮时读取系统剪贴板（隐私合规，不后台偷读剪贴板），读取后立即进入识别与确认弹窗。 */
    private fun pasteFromClipboardAndPair() {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = cm?.primaryClip
        if (clip == null || clip.itemCount == 0) {
            toast("剪贴板是空的：请先在电脑端点「一键复制分享文案」，再到微信/聊天里复制该文字")
            return
        }
        val text = clip.getItemAt(0).coerceToText(this)?.toString().orEmpty()
        if (text.isBlank()) {
            toast("剪贴板里不是文字内容，请复制包含配对链接的文字")
            return
        }
        shareLinkEt.setText(text)
        applyShareTextInput(text)
    }

    /** 解析粘贴的链接或整段分享文字；解析成功绝不直接连接，统一弹确认框由用户拍板。 */
    private fun applyShareTextInput(text: String) {
        val nowMs = System.currentTimeMillis()
        when (val payload = ShareLinkPairParser.parseText(text, nowMs, allowPrivateLanHttp = true)) {
            is PairPayload.Legacy -> {
                shareLinkEt.setText(text)
                applyLegacyPairPayload(payload.server, payload.code)
            }
            is PairPayload.Broker -> {
                shareLinkEt.setText(text)
                applyBrokerPairPayload(payload, nowMs)
            }
            is PairPayload.Rejected -> {
                clearPendingBrokerMemory()
                statusTv.text = "未应用配置：" + payload.reason
                statusTv.setTextColor(Color.parseColor("#B91C1C"))
                toast("没认出可用的配对参数：" + payload.reason)
            }
        }
    }

    private fun applyLegacyPairPayload(server: String, code: String) {
        clearPendingBrokerMemory()
        serverEt.setText(server)
        codeEt.setText(code)
        showPairConfirmDialog(server)
    }

    private fun applyBrokerPairPayload(payload: PairPayload.Broker, nowMs: Long) {
        clearPendingBrokerMemory()
        val nonce = BrokerPairCrypto.generateDeviceNonce() // 32B base64url = 43 字符，绝不 trim/截断
        val pending = PendingBrokerPair(
            server = payload.server,
            pairingId = payload.pairingId,
            secret = payload.secret,
            expiresAt = payload.expiresAt,
            deviceNonce = nonce,
            keyPair = BrokerPairCrypto.generateEphemeralKeyPair(),
            createdAtMs = nowMs
        )
        pendingBrokerPair = pending
        serverEt.setText(payload.server)
        codeEt.setText("")
        showBrokerPairConfirmDialog(pending)
    }

    /** 手动点「配对并连接」：局域网私网明文 HTTP 也必须先过风险确认弹窗，HTTPS/回环沿用原流程。 */
    private fun onManualPairClicked() {
        val base = serverEt.text.toString().trim().trimEnd('/')
        if (LanSecurityPolicy.isPrivateLanHttpUrl(base)) {
            showPairConfirmDialog(base)
        } else {
            startPair()
        }
    }

    private fun lanSecurityNoticeForServer(server: String): String {
        val trimmed = server.trimEnd('/')
        return if (LanSecurityPolicy.isPrivateLanHttpUrl(trimmed)) {
            "\n\n⚠️ 局域网明文风险提示：当前地址为 http 私网明文（仅限 10/8、172.16-31、192.168 内网 IP）。在公共或不可信 Wi-Fi 下，未加密网络传输可能被同网段设备窃听或篡改（6 位码模式还会直接暴露设备令牌）；请仅在自家或可信办公网络使用！"
        } else {
            ""
        }
    }

    private fun showPairConfirmDialog(server: String) {
        pairDialog?.dismiss()
        val name = nameEt.text.toString().trim().ifEmpty { Build.MODEL ?: "我的手机" }
        val oldServer = prefs.getString("serverUrl", "").orEmpty()
        val sb = StringBuilder()
            .append("即将把这台手机授权连接到以下服务器：\n\n")
            .append(server)
            .append("\n\n设备名称：").append(name)
            .append("\n\n只有确认服务器地址来源可信时才点「确认配对并连接」。未经授权的设备不能控制本手机。")
        sb.append(lanSecurityNoticeForServer(server))
        if (oldServer.isNotEmpty() && oldServer != server) {
            sb.append("\n\n⚠️ 改绑警告：本机当前已绑定到另一台服务器（").append(oldServer)
                .append("）。继续操作会覆盖现有绑定！若该二维码或链接来源不明，请点「取消」。")
        }
        pairDialog = AlertDialog.Builder(this)
            .setTitle("手机端授权确认")
            .setMessage(sb.toString())
            .setPositiveButton("确认配对并连接") { _, _ -> startPair() }
            .setNegativeButton("取消") { _, _ ->
                codeEt.setText("")
                toast("已取消配对，本机原有绑定未改变")
            }
            .setOnCancelListener {
                codeEt.setText("")
            }
            .create()
        pairDialog?.show()
    }

    private fun showBrokerPairConfirmDialog(pending: PendingBrokerPair) {
        pairDialog?.dismiss()
        val name = nameEt.text.toString().trim().ifEmpty { Build.MODEL ?: "我的手机" }
        val oldServer = prefs.getString("serverUrl", "").orEmpty()
        val leftSec = maxOf(0L, (pending.expiresAt - System.currentTimeMillis()) / 1000L)
        val sb = StringBuilder()
            .append("收到 V2 安全配对请求（加密信封模式）。\n\n服务器：")
            .append(pending.server)
            .append("\n设备名称：").append(name)
            .append("\n配对编号：").append(pending.pairingId)
            .append("\n剩余有效期：").append(leftSec).append(" 秒")
            .append("\n\n确认后，服务端将用本机临时公钥加密设备令牌下发；明文 token 不会出现在二维码或网络响应正文中。只有确认服务器可信时才继续。")
        sb.append(lanSecurityNoticeForServer(pending.server))
        if (oldServer.isNotEmpty() && oldServer != pending.server) {
            sb.append("\n\n⚠️ 改绑警告：本机当前已绑定到另一台服务器（").append(oldServer)
                .append("）。确认成功后将替换现有绑定！若来源不明请点「取消」，取消不会改动原有绑定。")
        }
        pairDialog = AlertDialog.Builder(this)
            .setTitle("安全配对授权确认")
            .setMessage(sb.toString())
            .setPositiveButton("确认授权并连接") { _, _ -> startBrokerPair() }
            .setNegativeButton("取消") { _, _ -> cancelBrokerPair() }
            .setOnCancelListener { cancelBrokerPair() }
            .create()
        pairDialog?.show()
    }

    /** 取消 V2 配对：尽力发一次 approved:false，本地清零内存，绝不修改旧 prefs 4 键。 */
    private fun cancelBrokerPair() {
        val p = pendingBrokerPair ?: return
        pendingBrokerPair = null
        val server = p.server.trimEnd('/')
        val pairingId = p.pairingId
        val secret = p.secret
        val deviceNonce = p.deviceNonce
        p.secret = ""
        p.deviceNonce = ""
        p.keyPair = null
        codeEt.setText("")

        if (secret.isNotEmpty() && deviceNonce.isNotEmpty()) {
            Thread {
                try {
                    val body = JSONObject()
                        .put("pairingId", pairingId)
                        .put("secret", secret)
                        .put("deviceNonce", deviceNonce)
                        .put("approved", false)
                        .toString()
                    val req = Request.Builder()
                        .url("$server/api/pair/broker/confirm")
                        .post(body.toRequestBody("application/json".toMediaType()))
                        .build()
                    pairHttpClient.newCall(req).execute().use { /* 尽力通知，结果无需处理 */ }
                } catch (e: Exception) { /* 网络失败不影响本地取消 */ }
            }.start()
        }
        toast("已取消配对，本机原有绑定未改变")
    }

    private fun postBrokerJsonWithLimitedRetry(url: String, bodyString: String, windowStartMs: Long): JSONObject {
        var lastError: Exception? = null
        for (attempt in 0..2) {
            try {
                val req = Request.Builder()
                    .url(url)
                    .post(bodyString.toRequestBody("application/json".toMediaType()))
                    .build()
                pairHttpClient.newCall(req).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    val json = try { JSONObject(text) } catch (e: Exception) { null }
                    if (!resp.isSuccessful || json == null || !json.optBoolean("ok", false)) {
                        val errCode = json?.optString("errorCode")?.ifEmpty { "HTTP_${resp.code}" } ?: "HTTP_${resp.code}"
                        val detail = json?.optString("detail")?.ifEmpty { text.take(80) } ?: ("HTTP " + resp.code)
                        // 明确业务拒绝码（或非 2xx 响应）立即停止，绝不盲目重试
                        throw BusinessPairException(resp.code, errCode, detail)
                    }
                    return json
                }
            } catch (e: BusinessPairException) {
                throw e
            } catch (e: IOException) {
                // 仅在响应可能丢失的网络异常下、且处于本地 ≤20s 保守窗口内、最多重试 2 次（使用完全相同 bodyString）
                lastError = e
                if (attempt >= 2) break
                if (System.currentTimeMillis() - windowStartMs > 20_000L) break
                Thread.sleep(400)
            }
        }
        throw lastError ?: IOException("网络请求失败")
    }

    private fun friendlyBrokerError(e: Exception): String {
        if (e is BusinessPairException) {
            return when (e.errorCode) {
                "USER_REJECTED" -> "已取消授权"
                "PAIRING_INVALID" -> "配对凭证无效或不属于该会话（$PAIR_HINT）"
                "PAIRING_EXPIRED" -> "安全配对二维码已过期，请重新扫码"
                "PAIRING_ALREADY_CONSUMED" -> "该配对凭证已被消费，请刷新二维码重试"
                "PAIRING_LOCKED" -> "配对凭证错误次数过多已锁定，请刷新二维码重试"
                "PAIRING_NOT_AVAILABLE" -> "配对会话尚未就绪或已被取消"
                "DEVICE_BINDING_MISMATCH" -> "设备绑定信息不匹配，请重新扫码"
                "DEGRADED_MODE" -> "电脑端存储保护降级中，暂停新配对，请稍后重试"
                "PERSIST_FAILED" -> "电脑端配置落盘失败，本次配对未生效"
                "HTTPS_REQUIRED" -> "非本机地址必须使用 HTTPS 安全连接"
                "CAPACITY_EXHAUSTED" -> "电脑端配对容量已满，请稍后重试"
                "RATE_LIMITED" -> "请求过于频繁，请稍后再试"
                else -> (e.message ?: e.errorCode).take(100)
            }
        }
        val msg = e.message ?: ""
        return if (msg.isNotBlank()) msg.take(100) else "网络异常或加密校验失败"
    }

    private fun startBrokerPair() {
        val p = pendingBrokerPair
        if (p == null) {
            toast("没有待确认的安全配对请求，请先扫码")
            return
        }
        if (p.expiresAt <= System.currentTimeMillis()) {
            clearPendingBrokerMemory()
            toast("安全配对二维码已过期，请重新扫码")
            return
        }
        // 与用户批准的策略一致：HTTPS/回环 + RFC1918 私网 IPv4 HTTP（公网 IP/域名 http 仍硬拒），私网 http 已在确认框明示风险
        if (!LanSecurityPolicy.isAllowedPairServerUrl(p.server, allowPrivateLanHttp = true, releaseBuild = true)) {
            clearPendingBrokerMemory()
            toast("服务器地址不安全（需 HTTPS、回环或局域网私网 IP），已拒绝连接")
            return
        }
        if (pairingInProgress) {
            toast("正在配对中，请稍候…")
            return
        }
        pairingInProgress = true
        statusTv.text = "正在安全配对（ECDH 信封）…"
        statusTv.setTextColor(Color.parseColor("#374151"))
        val name = nameEt.text.toString().trim().ifEmpty { Build.MODEL ?: "我的手机" }

        Thread {
            try {
                val base = p.server.trimEnd('/')
                val kp = p.keyPair ?: BrokerPairCrypto.generateEphemeralKeyPair().also { p.keyPair = it }
                val clientPubKey = BrokerPairCrypto.encodeUncompressedPublicKey(kp.public)
                val deviceNonce = p.deviceNonce // 原样 43 字符，不 trim 不截断

                // 1) P1 begin：带 pairingId/secret/deviceNonce/clientPubKey/name(model/deviceName)
                val beginBody = JSONObject()
                    .put("pairingId", p.pairingId)
                    .put("secret", p.secret)
                    .put("deviceNonce", deviceNonce)
                    .put("clientPubKey", clientPubKey)
                    .put("deviceName", name)
                    .put("model", Build.MODEL ?: "Android")
                    .put("platform", "android")
                    .toString()
                val beginStartMs = System.currentTimeMillis()
                postBrokerJsonWithLimitedRetry("$base/api/pair/broker/begin", beginBody, beginStartMs)

                // 2) P2 confirm（body 固定不变供 ≤20s 窗口内最多 2 次网络异常重试）
                val confirmBody = JSONObject()
                    .put("pairingId", p.pairingId)
                    .put("secret", p.secret)
                    .put("deviceNonce", deviceNonce)
                    .put("approved", true)
                    .toString()
                val confirmStartMs = System.currentTimeMillis()
                val confirmJson = postBrokerJsonWithLimitedRetry("$base/api/pair/broker/confirm", confirmBody, confirmStartMs)

                val envJson = confirmJson.getJSONObject("tokenEnvelope")
                val envelope = TokenEnvelopeDto(
                    v = if (envJson.has("v")) envJson.getInt("v") else 1,
                    alg = envJson.getString("alg"),
                    ephPubKey = envJson.getString("ephPubKey"),
                    iv = envJson.getString("iv"),
                    ciphertext = envJson.getString("ciphertext"),
                    tag = envJson.getString("tag"),
                    expiresAt = envJson.getLong("expiresAt")
                )
                if (envelope.alg != BrokerPairCrypto.TOKEN_ENVELOPE_ALG) {
                    throw IllegalStateException("服务端信封算法标识不受支持")
                }
                // 3) 在清零内存参数前用 4 参数 decryptTokenEnvelope 解密（内部用 pending 的 pairingId 与完整 deviceNonce）
                val token = BrokerPairCrypto.decryptTokenEnvelope(kp.private, envelope, p.pairingId, p.deviceNonce)
                val deviceId = confirmJson.getString("deviceId")
                if (deviceId.isEmpty()) throw IllegalStateException("服务端未返回有效 deviceId")

                // 4) 原子写入原 prefs 4 键（成功解密后才覆盖旧绑定；commit 失败不启动服务）
                val persisted = prefs.edit()
                    .putString("serverUrl", base)
                    .putString("token", token)
                    .putString("deviceId", deviceId)
                    .putString("deviceName", name)
                    .commit()
                if (!persisted) throw IllegalStateException("本地配置写入失败，已中止启动连接")

                // 5) 清零内存 secret/nonce/keypair
                p.secret = ""
                p.deviceNonce = ""
                p.keyPair = null
                if (pendingBrokerPair === p) pendingBrokerPair = null

                runOnUiThread {
                    pairingInProgress = false
                    codeEt.setText("")
                    refreshStatus()
                    statusTv.text = "安全配对成功，正在连接…"
                    startConnectionService()
                }
            } catch (e: Exception) {
                // 失败绝不清除/覆盖旧 prefs 绑定，只清内存临时密钥材料
                p.secret = ""
                p.deviceNonce = ""
                p.keyPair = null
                if (pendingBrokerPair === p) pendingBrokerPair = null
                runOnUiThread {
                    pairingInProgress = false
                    refreshStatus()
                    val reason = friendlyBrokerError(e)
                    statusTv.text = "安全配对失败：$reason"
                    statusTv.setTextColor(Color.parseColor("#B91C1C"))
                    if (reason != "已取消授权") toast("安全配对失败：$reason")
                }
            }
        }.start()
    }

    override fun onDestroy() {
        pairDialog?.dismiss()
        pairDialog = null
        clearPendingBrokerMemory()
        super.onDestroy()
    }

    private fun refreshStatus() {
        val acc = isAccessibilityEnabled()
        val hasToken = !prefs.getString("token", "").isNullOrEmpty()
        statusTv.text = "无障碍服务：${if (acc) "已开启" else "未开启（手势无法执行）"} · 已配对 token：${if (hasToken) "有" else "无"}"
        statusTv.setTextColor(Color.parseColor(if (acc) "#0F766E" else "#B45309"))
    }

    private fun isAccessibilityEnabled(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        val expectedPackage = packageName
        val expectedClass = ControlAccessibilityService::class.java.name
        return enabled.split(':').any { rawEntry ->
            if (rawEntry.isEmpty()) return@any false
            val cn = ComponentName.unflattenFromString(rawEntry) ?: return@any false
            val cls = if (cn.className.startsWith(".")) expectedPackage + cn.className else cn.className
            cn.packageName == expectedPackage && cls == expectedClass
        }
    }

    private fun startPair() {
        val base = serverEt.text.toString().trim().trimEnd('/')
        val code = codeEt.text.toString().trim()
        val name = nameEt.text.toString().trim().ifEmpty { Build.MODEL ?: "我的手机" }
        // 用户批准的局域网策略：HTTPS + 回环 HTTP + RFC1918 私网 IPv4 字面量 HTTP（公网 IP/域名明文仍拒），私网明文必经弹窗确认
        if (!LanSecurityPolicy.isAllowedPairServerUrl(base, allowPrivateLanHttp = true, releaseBuild = true)) {
            toast("服务器地址需为 HTTPS，或回环/局域网私网 IP（如 192.168.x.x）HTTP，且不含账号密码或 #")
            return
        }
        if (code.length != 6) {
            toast("请填写 6 位配对码")
            return
        }
        if (pairingInProgress) {
            toast("正在配对中，请稍候…")
            return
        }
        pairingInProgress = true
        statusTv.text = "正在配对…"
        statusTv.setTextColor(Color.parseColor("#374151"))

        Thread {
            try {
                val body = JSONObject()
                    .put("code", code).put("name", name)
                    .put("model", Build.MODEL ?: "Android").put("platform", "android")
                    .toString()
                val req = Request.Builder()
                    .url("$base/api/pair")
                    .post(body.toRequestBody("application/json".toMediaType()))
                    .build()
                pairHttpClient.newCall(req).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        val detail = try { JSONObject(text).optString("detail") } catch (e: Exception) { text.take(120) }
                        throw IllegalStateException(detail.ifEmpty { "HTTP ${resp.code}" })
                    }
                    val json = JSONObject(text)
                    prefs.edit()
                        .putString("serverUrl", base)
                        .putString("token", json.getString("token"))
                        .putString("deviceId", json.getString("deviceId"))
                        .putString("deviceName", name)
                        .apply()
                    runOnUiThread {
                        pairingInProgress = false
                        codeEt.setText("")
                        refreshStatus()
                        statusTv.text = "配对成功，正在连接…"
                        startConnectionService()
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    pairingInProgress = false
                    statusTv.text = "配对失败：${e.message ?: "网络错误"}"
                    statusTv.setTextColor(Color.parseColor("#B91C1C"))
                }
            }
        }.start()
    }

    private fun startConnectionService() {
        if (!isAccessibilityEnabled()) toast("提示：无障碍服务还没开，连上后只能收指令不会执行手势")
        startForegroundService(Intent(this, PhoneConnectionService::class.java))
    }

    private fun label(text: String, size: Float, color: String, top: Int = 0): TextView = TextView(this).apply {
        this.text = text
        textSize = size
        setTextColor(Color.parseColor(color))
        setLineSpacing(dp(3).toFloat(), 1f)
        if (top > 0) {
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.topMargin = dp(top)
            layoutParams = lp
        }
    }

    private fun input(hint: String, value: String): EditText = EditText(this).apply {
        this.hint = hint
        setText(value)
        setTextColor(Color.parseColor("#111827"))
        setHintTextColor(Color.parseColor("#9CA3AF"))
        setBackgroundColor(Color.WHITE)
        setPadding(dp(12), dp(10), dp(12), dp(10))
        val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        lp.topMargin = dp(5)
        layoutParams = lp
    }

    private fun actionButton(text: String, primary: Boolean, top: Int, onClick: () -> Unit): Button = Button(this).apply {
        this.text = text
        isAllCaps = false
        textSize = 14f
        setTextColor(Color.parseColor(if (primary) "#FFFFFF" else "#1F2937"))
        setBackgroundColor(Color.parseColor(if (primary) "#5B4BE0" else "#E5E7EB"))
        val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        lp.topMargin = dp(top)
        layoutParams = lp
        setOnClickListener { onClick() }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    private companion object {
        const val PAIR_HINT = "请重新扫描电脑端生成的安全二维码"
    }
}
