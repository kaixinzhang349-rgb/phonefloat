package com.phonefloat.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.SharedPreferences
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 前台服务：保持一条到电脑端 server.mjs 的 WebSocket（/device?token=...）。
 * 收到 {type:"cmd", action, ...} 后执行手势/音量，并回 {type:"ack", id, ok}。
 * 主动出站连接，手机不需要公网 IP、不开放任何端口。
 */
class PhoneConnectionService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var prefs: SharedPreferences
    private var client: OkHttpClient? = null
    private var ws: WebSocket? = null
    private var generation = 0
    private var stopped = false
    private var attempts = 0
    private val reconnectTask = Runnable { connect() }
    private lateinit var dedupe: DedupeStore
    private var lastTokenForAuthMode = ""
    private var preferQueryToken = false

    override fun onCreate() {
        super.onCreate()
        prefs = getSharedPreferences("pf", MODE_PRIVATE)
        dedupe = DedupeStore(this)
        createChannel()
        startForeground(NOTIFICATION_ID, buildNotification("等待连接…"))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        stopped = false
        connect()
        return START_STICKY
    }

    override fun onDestroy() {
        stopped = true
        generation++
        handler.removeCallbacksAndMessages(null)
        try { ws?.cancel() } catch (e: Exception) { /* ignore */ }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createChannel() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(CHANNEL_ID, "PhoneFloat 连接", NotificationManager.IMPORTANCE_LOW)
        channel.description = "保持与电脑控制台的指令连接"
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("PhoneFloat 待命")
            .setContentText(text)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }

    private fun postNotification(text: String) {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(text))
    }

    private fun connect() {
        if (stopped) return
        handler.removeCallbacks(reconnectTask)
        try { ws?.cancel() } catch (e: Exception) { /* ignore */ }

        val base = (prefs.getString("serverUrl", "") ?: "").trim().trimEnd('/')
        val token = prefs.getString("token", "") ?: ""
        if (base.isEmpty() || token.isEmpty()) {
            postNotification("请先在应用内完成配对")
            return
        }
        if (token != lastTokenForAuthMode) {
            lastTokenForAuthMode = token
            preferQueryToken = false
        }
        // 优先使用 Authorization Bearer 头（避免 token 进入 URL 日志）；若旧服务端不支持而返回 401，回退一次 query token。
        val useQueryToken = preferQueryToken
        val wsBase = base.replaceFirst("http://", "ws://").replaceFirst("https://", "wss://")
        val wsUrl = if (useQueryToken) wsBase + "/device?token=" + android.net.Uri.encode(token) else wsBase + "/device"
        val gen = ++generation
        if (client == null) {
            client = OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build()
        }
        postNotification("正在连接服务器…")
        val rb = Request.Builder().url(wsUrl)
        if (!useQueryToken) rb.header("Authorization", "Bearer $token")
        ws = client!!.newWebSocket(rb.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (gen != generation) { webSocket.close(1000, "stale"); return }
                attempts = 0
                postNotification("已连接 · 等待电脑指令")
                sendHello(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (gen != generation) return
                handleMessage(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (gen == generation) scheduleReconnect("连接关闭" + if (reason.isNotEmpty()) "：$reason" else "")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (gen != generation) return
                if (response?.code == 401) {
                    if (!useQueryToken) {
                        preferQueryToken = true
                        scheduleReconnect("认证方式回退", fast = true)
                    } else {
                        handleUnauthorized()
                    }
                    return
                }
                scheduleReconnect(t.message ?: "网络错误")
            }
        })
    }

    private fun handleUnauthorized() {
        handler.removeCallbacks(reconnectTask)
        prefs.edit().remove("token").apply()
        stopped = true
        postNotification("授权已失效或已被撤销，请重新扫码配对")
        try { ws?.close(1000, "unauthorized") } catch (e: Exception) { /* ignore */ }
    }

    private fun handleRemovedByServer(webSocket: WebSocket) {
        stopped = true
        handler.removeCallbacks(reconnectTask)
        prefs.edit().remove("token").apply()
        postNotification("已被电脑端解除配对，请重新扫码")
        try { webSocket.close(1000, "removed") } catch (e: Exception) { /* ignore */ }
    }

    private fun scheduleReconnect(reason: String, fast: Boolean = false) {
        if (stopped) return
        if ((prefs.getString("token", "") ?: "").isEmpty()) return
        attempts++
        val delay = if (fast) 200L else minOf(30000L, 3000L * attempts)
        postNotification(if (fast) "正在切换认证连接方式…" else "连接断开（$reason），${delay / 1000}s 后重连")
        handler.removeCallbacks(reconnectTask)
        handler.postDelayed(reconnectTask, delay)
    }

    private fun safeSend(webSocket: WebSocket, obj: JSONObject) {
        try { webSocket.send(obj.toString()) } catch (e: Exception) { /* 断线时忽略，交给重连 */ }
    }

    private fun sendHello(webSocket: WebSocket) {
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        safeSend(
            webSocket,
            JSONObject()
                .put("type", "hello")
                .put("model", Build.MODEL ?: "Android")
                .put("android", Build.VERSION.RELEASE)
                .put("platform", "android")
                .put("volume", am.getStreamVolume(AudioManager.STREAM_MUSIC))
                .put("maxVolume", am.getStreamMaxVolume(AudioManager.STREAM_MUSIC))
                .put("protocolVersion", 2)
                .put("clientVersion", "0.3.0-b")
                .put("capabilities", JSONArray().put("dedupe").put("executionStatus").put("bearerAuth"))
        )
    }

    private fun handleMessage(webSocket: WebSocket, text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("type")) {
            "ping" -> safeSend(webSocket, JSONObject().put("type", "pong"))
            "cmd" -> {
                val receivedElapsed = SystemClock.elapsedRealtime()
                handler.post { handleCmd(webSocket, msg, receivedElapsed) }
            }
            "error" -> {
                val detail = msg.optString("detail")
                if (detail == "device_removed") handleRemovedByServer(webSocket)
                else postNotification("服务端提示：" + detail)
            }
        }
    }

    private fun buildAckJson(
        id: Any?,
        ok: Boolean,
        detail: String,
        executionStatus: String? = null,
        commandId: String? = null,
        sessionId: String? = null
    ): JSONObject {
        val obj = JSONObject()
            .put("type", "ack")
            .put("id", id ?: JSONObject.NULL)
            .put("ok", ok)
            .put("detail", detail)
        if (!executionStatus.isNullOrEmpty()) obj.put("executionStatus", executionStatus)
        if (!commandId.isNullOrEmpty()) obj.put("commandId", commandId)
        if (!sessionId.isNullOrEmpty()) obj.put("sessionId", sessionId)
        return obj
    }

    private fun ack(webSocket: WebSocket, id: Any?, ok: Boolean, detail: String = "") {
        safeSend(webSocket, buildAckJson(id, ok, detail))
    }

    private fun handleCmd(webSocket: WebSocket, msg: JSONObject, receivedElapsed: Long) {
        val commandId = msg.optString("commandId", "")
        val id = msg.opt("id")

        // 单调时钟预算：用 expiresAt - timestamp 的剩余时长换算本地 SystemClock 到期窗口，避免双端系统时钟偏差误判
        val expiresAt = msg.optLong("expiresAt", 0L)
        val timestamp = msg.optLong("timestamp", 0L)
        val budgetMs: Long = when {
            expiresAt > 0L && timestamp > 0L && expiresAt > timestamp -> (expiresAt - timestamp).coerceAtMost(60_000L)
            expiresAt > 0L -> 4_000L
            else -> -1L
        }
        if (budgetMs >= 0L && (SystemClock.elapsedRealtime() - receivedElapsed) > budgetMs) {
            val sidRaw = msg.optString("sessionId", "")
            val sidOrNull: String? = if (sidRaw.isEmpty()) null else sidRaw
            val cidOrNull: String? = if (commandId.isEmpty()) null else commandId
            safeSend(webSocket, buildAckJson(id, false, "指令已过期未执行", "EXPIRED", cidOrNull, sidOrNull))
            return
        }

        // 无 commandId 的纯 V1 指令：完全按原逻辑执行并回原版 ack
        if (commandId.isEmpty()) {
            execute(webSocket, msg, null)
            return
        }

        // 有 commandId：经 DedupeStore 去重（重复指令回缓存结果但用当次数字 id，不重复执行动作）
        val sidRaw = msg.optString("sessionId", "")
        val sessionId: String? = if (sidRaw.isEmpty()) null else sidRaw
        dedupe.executeDeduped(
            commandId = commandId,
            task = { finish ->
                execute(webSocket, msg) { ok, detail, status ->
                    finish(DedupeStore.Result(ok, detail, status))
                }
            },
            onResult = { result ->
                safeSend(webSocket, buildAckJson(id, result.ok, result.detail, result.executionStatus, commandId, sessionId))
            }
        )
    }

    private fun execute(webSocket: WebSocket, msg: JSONObject, done: ((Boolean, String, String) -> Unit)? = null) {
        val id = msg.opt("id")
        val action = msg.optString("action")
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        val acc = ControlAccessibilityService.instance

        // 本地闭包：异步手势回调各自持有自己的 reply，多指令并发时不会串结果
        fun reply(ok: Boolean, detail: String = "") {
            val status = if (ok) "EXECUTED" else "FAILED"
            if (done != null) done(ok, detail, status) else ack(webSocket, id, ok, detail)
        }

        when (action) {
            "volume", "setVolume" -> {
                val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                val current = am.getStreamVolume(AudioManager.STREAM_MUSIC)
                val target = if (action == "setVolume") {
                    msg.optInt("value", 0).coerceIn(0, max)
                } else {
                    (current + if (msg.optInt("delta", 1) >= 0) 1 else -1).coerceIn(0, max)
                }
                try {
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
                    safeSend(webSocket, JSONObject().put("type", "volume").put("volume", target).put("maxVolume", max))
                    reply(true)
                } catch (e: Exception) {
                    reply(false, "调节音量失败：${e.message}")
                }
            }
            "back" -> {
                if (acc == null) { reply(false, "无障碍服务未开启"); return }
                acc.back { ok -> reply(ok, if (ok) "" else "系统拒绝了返回操作") }
            }
            "home" -> {
                if (acc == null) { reply(false, "无障碍服务未开启"); return }
                acc.home { ok -> reply(ok, if (ok) "" else "系统拒绝了主页操作") }
            }
            "tap" -> {
                if (acc == null) { reply(false, "无障碍服务未开启"); return }
                val x = msg.optDouble("x", 0.5).toFloat()
                val y = msg.optDouble("y", 0.45).toFloat()
                acc.tap(x, y) { ok -> reply(ok, if (ok) "" else "点击被系统取消") }
            }
            "swipe" -> {
                if (acc == null) { reply(false, "无障碍服务未开启"); return }
                val up = msg.optString("dir") != "down"
                acc.swipe(up) { ok -> reply(ok, if (ok) "" else "滑动被系统取消") }
            }
            else -> reply(false, "不支持的动作：$action")
        }
    }

    companion object {
        private const val CHANNEL_ID = "pfconn"
        private const val NOTIFICATION_ID = 1001
    }
}
