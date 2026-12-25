package com.phonefloat.remote

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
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
import java.util.concurrent.TimeUnit

/**
 * 配对入口：填服务器地址 + 6 位配对码 → POST /api/pair 拿 token → 启动前台连接服务。
 * 之后手机可以只靠互联网（4G/5G / 任意 Wi-Fi）接收电脑端指令。
 */
class MainActivity : Activity() {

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

        root.addView(label("服务器地址（公网入口，如 https://your-domain.example）", 12f, "#6B7280", top = 18))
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

        root.addView(actionButton("配对并连接", true, 18) { startPair() })
        root.addView(actionButton("扫码配对（扫电脑上的二维码）", false, 10) {
            startActivityForResult(Intent(this, ScanActivity::class.java), 21)
        })
        root.addView(actionButton("用已保存 token 直接连接", false, 10) {
            if (prefs.getString("token", "").isNullOrEmpty()) toast("还没有 token，请先配对") else startConnectionService()
        })
        root.addView(actionButton("打开系统无障碍设置（开启「PhoneFloat 手机端」）", false, 10) {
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

    /** 扫码（App 内）或外部扫码打开 phonefloat://pair?server=&code= 时自动填好并配对 */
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
            intent.setData(null)
            applyPairPayload(data)
        }
    }

    private fun applyPairPayload(uri: Uri) {
        val server = uri.getQueryParameter("server") ?: ""
        val code = uri.getQueryParameter("code") ?: ""
        if (server.isEmpty() || code.isEmpty()) { toast("二维码内容不对"); return }
        serverEt.setText(server)
        codeEt.setText(code)
        // 安全护栏（D-03 / G-4）：扫码或外部 deep link 不再免确认自动配对，必须由用户在手机上确认授权
        showPairConfirmDialog(server)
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

    override fun onDestroy() {
        pairDialog?.dismiss()
        pairDialog = null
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
        return enabled.split(':').any {
            it.contains(packageName) && it.contains(ControlAccessibilityService::class.java.simpleName)
        }
    }

    private fun startPair() {
        val base = serverEt.text.toString().trim().trimEnd('/')
        val code = codeEt.text.toString().trim()
        val name = nameEt.text.toString().trim().ifEmpty { Build.MODEL ?: "我的手机" }
        if (!base.startsWith("http://") && !base.startsWith("https://")) {
            toast("服务器地址需以 http:// 或 https:// 开头")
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
}
