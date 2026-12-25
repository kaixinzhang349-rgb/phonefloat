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
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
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

    override fun onCreate() {
        super.onCreate()
        prefs = getSharedPreferences("pf", MODE_PRIVATE)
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
        val wsUrl = base.replaceFirst("http://", "ws://").replaceFirst("https://", "wss://") +
            "/device?token=" + android.net.Uri.encode(token)
        val gen = ++generation
        if (client == null) {
            client = OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build()
        }
        postNotification("正在连接服务器…")
        val request = Request.Builder().url(wsUrl).build()
        ws = client!!.newWebSocket(request, object : WebSocketListener() {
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
                if (gen == generation) scheduleReconnect(t.message ?: "网络错误")
            }
        })
    }

    private fun scheduleReconnect(reason: String) {
        if (stopped) return
        attempts++
        val delay = minOf(30000L, 3000L * attempts)
        postNotification("连接断开（$reason），${delay / 1000}s 后重连")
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
        )
    }

    private fun handleMessage(webSocket: WebSocket, text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("type")) {
            "ping" -> safeSend(webSocket, JSONObject().put("type", "pong"))
            "cmd" -> handler.post { execute(webSocket, msg) }
            "error" -> postNotification("服务端提示：" + msg.optString("detail"))
        }
    }

    private fun ack(webSocket: WebSocket, id: Any?, ok: Boolean, detail: String = "") {
        safeSend(
            webSocket,
            JSONObject()
                .put("type", "ack")
                .put("id", id ?: JSONObject.NULL)
                .put("ok", ok)
                .put("detail", detail)
        )
    }

    private fun execute(webSocket: WebSocket, msg: JSONObject) {
        val id = msg.opt("id")
        val action = msg.optString("action")
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        val acc = ControlAccessibilityService.instance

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
                    ack(webSocket, id, true)
                } catch (e: Exception) {
                    ack(webSocket, id, false, "调节音量失败：${e.message}")
                }
            }
            "back" -> {
                if (acc == null) { ack(webSocket, id, false, "无障碍服务未开启"); return }
                acc.back { ok -> ack(webSocket, id, ok, if (ok) "" else "系统拒绝了返回操作") }
            }
            "home" -> {
                if (acc == null) { ack(webSocket, id, false, "无障碍服务未开启"); return }
                acc.home { ok -> ack(webSocket, id, ok, if (ok) "" else "系统拒绝了主页操作") }
            }
            "tap" -> {
                if (acc == null) { ack(webSocket, id, false, "无障碍服务未开启"); return }
                val x = msg.optDouble("x", 0.5).toFloat()
                val y = msg.optDouble("y", 0.45).toFloat()
                acc.tap(x, y) { ok -> ack(webSocket, id, ok, if (ok) "" else "点击被系统取消") }
            }
            "swipe" -> {
                if (acc == null) { ack(webSocket, id, false, "无障碍服务未开启"); return }
                val up = msg.optString("dir") != "down"
                acc.swipe(up) { ok -> ack(webSocket, id, ok, if (ok) "" else "滑动被系统取消") }
            }
            else -> ack(webSocket, id, false, "不支持的动作：$action")
        }
    }

    companion object {
        private const val CHANNEL_ID = "pfconn"
        private const val NOTIFICATION_ID = 1001
    }
}
