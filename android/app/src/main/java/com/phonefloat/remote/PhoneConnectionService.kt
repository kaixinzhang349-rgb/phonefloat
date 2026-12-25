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
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.TimeUnit

/**
 * 前台服务（F11）：同一时刻只保持一条业务 WebSocket（直连 /device 或 Relay /relay，协议与 URL 完全分离）。
 * - transportMode（prefs 可选键，默认 "auto"）："direct" 只走直连；"relay" 只走 Relay；"auto" 优先 Relay，R1 非致命失败回退 connectDirect()。
 * - R1 成功只认固定 6 键（ok/deviceId/controllerId/relayTicket/expiresAt/relayUrl），失败只认 3 键 {ok:false,errorCode,detail}。
 * - 绝不读取旧 prefs.relayUrl 顶替，绝不从 serverUrl 拼 /relay，绝不把 /device 地址当 Relay 发 relay_auth。
 * - 手势、音量、MediaSession、DedupeStore、CommandTimeBudget 与 V1/V2 ACK 形状保持原样。
 */
class PhoneConnectionService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var prefs: SharedPreferences
    private var client: OkHttpClient? = null
    private var r1HttpClient: OkHttpClient? = null
    private var ws: WebSocket? = null
    private var generation = 0
    private var stopped = false

    // 直连重连计数（仅 connectDirect 使用；Relay 的重试计数由 RelayAuthSession.attempts 管理）
    private var attempts = 0
    private val reconnectTask = Runnable { connect() }
    private var pendingRelayTask: Runnable? = null

    private var currentChannel = "direct" // "direct" | "relay"
    private var relayCooldownUntilMs = 0L // 仅内存冷却时间戳，不写 SharedPreferences
    private var currentRelayControllerId = ""
    private var relayAuthOk = false
    private var lastDeviceRemovedMsg = false

    private val relaySession = RelayAuthSession()
    private lateinit var dedupe: DedupeStore
    private val mediaSession: MediaSessionController by lazy { MediaSessionController(this) }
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
        pendingRelayTask = null
        handler.removeCallbacksAndMessages(null)
        try { ws?.cancel() } catch (e: Exception) { /* ignore */ }
        ws = null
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

    private fun getOrCreateWsClient(): OkHttpClient {
        if (client == null) {
            client = OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build()
        }
        return client!!
    }

    private fun getOrCreateR1Client(): OkHttpClient {
        if (r1HttpClient == null) {
            r1HttpClient = OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(12, TimeUnit.SECONDS)
                .writeTimeout(10, TimeUnit.SECONDS)
                .build()
        }
        return r1HttpClient!!
    }

    /** 切换唯一活跃通道时统一 generation++ 并关闭旧 socket，使旧回调全部被 gen 守卫忽略。 */
    private fun invalidateAndCloseCurrentSocket(): Int {
        generation++
        handler.removeCallbacks(reconnectTask)
        pendingRelayTask?.let { handler.removeCallbacks(it) }
        pendingRelayTask = null
        try { ws?.cancel() } catch (e: Exception) { /* ignore */ }
        ws = null
        return generation
    }

    private fun isLoopbackHost(host: String?): Boolean {
        val h = (host ?: "").lowercase()
        return h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "[::1]"
    }

    private fun retryAfterMsFromHeader(raw: String?, defaultMs: Long): Long {
        val sec = raw?.trim()?.toLongOrNull()
        if (sec != null && sec >= 0L) return sec.coerceIn(1L, 300L) * 1000L
        return defaultMs
    }

    private fun connect() {
        if (stopped) return
        handler.removeCallbacks(reconnectTask)
        pendingRelayTask?.let { handler.removeCallbacks(it) }
        pendingRelayTask = null

        val base = (prefs.getString("serverUrl", "") ?: "").trim().trimEnd('/')
        val token = prefs.getString("token", "") ?: ""
        if (base.isEmpty() || token.isEmpty()) {
            postNotification("请先在应用内完成配对")
            return
        }
        val mode = (prefs.getString("transportMode", "auto") ?: "auto").lowercase()
        when (mode) {
            "direct" -> connectDirect(base, token)
            "relay" -> connectRelay(base, token, allowDirectFallback = false)
            else -> {
                // auto：冷却期内直连（避免频繁打 R1 触发 12/min 桶），冷却结束后优先尝试 Relay
                if (relayCooldownUntilMs > System.currentTimeMillis()) connectDirect(base, token)
                else connectRelay(base, token, allowDirectFallback = true)
            }
        }
    }

    /** 直连 /device 路径：只连接 /device、认证后发 hello，绝不发 relay_auth；http 明文仅限回环或 RFC1918 私网 IPv4（公网/域名强制 https/wss）。 */
    private fun connectDirect(base: String, token: String) {
        val gen = invalidateAndCloseCurrentSocket()
        currentChannel = "direct"

        val uri = try { URI(base) } catch (e: Exception) { null }
        val scheme = uri?.scheme?.lowercase()
        val host = uri?.host
        if (uri == null || host.isNullOrEmpty() || (scheme != "http" && scheme != "https")) {
            postNotification("服务器地址格式不合法，请重新配对")
            return
        }
        if (scheme == "http" && !isLoopbackHost(host) && !LanSecurityPolicy.isPrivateLanIpv4(host)) {
            // 公网 IP 与域名等非回环非私网字面量拒绝 http/ws 明文发送长期 token；仅回环或 RFC1918 私网 IP 允许局域网直连
            postNotification("公网/非私网地址必须使用 HTTPS/WSS，已拒绝明文发送 token（局域网 HTTP 仅限私网 IP）")
            scheduleDirectReconnect("非回环非私网明文直连被拒", fixedDelayMs = 60_000L)
            return
        }
        val wsBase = base.replaceFirst("http://", "ws://").replaceFirst("https://", "wss://")
        if (token != lastTokenForAuthMode) {
            lastTokenForAuthMode = token
            preferQueryToken = false
        }
        val useQueryToken = preferQueryToken
        val wsUrl = if (useQueryToken) {
            wsBase + "/device?token=" + android.net.Uri.encode(token)
        } else {
            wsBase + "/device"
        }
        postNotification("正在直连服务器…")
        val rb = Request.Builder().url(wsUrl)
        if (!useQueryToken) rb.header("Authorization", "Bearer $token")
        val sock = getOrCreateWsClient().newWebSocket(rb.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (gen != generation || stopped) { webSocket.close(1000, "stale"); return }
                attempts = 0
                postNotification("已连接（直连）· 等待电脑指令")
                sendHello(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (gen != generation || stopped) return
                handleMessage(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (gen == generation && !stopped) {
                    scheduleDirectReconnect("连接关闭" + if (reason.isNotEmpty()) "：$reason" else "")
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (gen != generation || stopped) return
                if (response?.code == 401) {
                    if (!useQueryToken) {
                        preferQueryToken = true
                        scheduleDirectReconnect("认证方式回退", fast = true)
                    } else {
                        handleUnauthorized()
                    }
                    return
                }
                scheduleDirectReconnect(t.message ?: "网络错误")
            }
        })
        ws = sock
    }

    private fun scheduleDirectReconnect(reason: String, fast: Boolean = false, fixedDelayMs: Long? = null) {
        if (stopped) return
        if ((prefs.getString("token", "") ?: "").isEmpty()) return
        attempts++
        val delay = fixedDelayMs ?: if (fast) 200L else minOf(30000L, 3000L * attempts)
        postNotification("直连断开（$reason），${delay / 1000}s 后重连")
        handler.removeCallbacks(reconnectTask)
        handler.postDelayed(reconnectTask, delay)
    }

    /** Relay 数据类：R1 6 键解析结果（只放内存，绝不写 prefs.relayUrl）。 */
    private data class RelayTicketBundle(
        val deviceId: String,
        val controllerId: String,
        val relayTicket: String,
        val expiresAt: Long,
        val relayUrl: String
    )

    private class R1ParseException(val httpStatus: Int, val errorCode: String, messageText: String) : Exception(messageText)

    /**
     * 严格解析 R1 响应：HTTP 200 固定 6 键含 ok=true、deviceId 与本地一致、relayUrl 校验通过；
     * 失败固定 3 键 {ok:false, errorCode, detail}。
     */
    private fun parseR1Response(httpCode: Int, text: String, expectedDeviceId: String): RelayTicketBundle {
        val json = try { JSONObject(text) } catch (e: Exception) {
            throw R1ParseException(httpCode, if (httpCode == 200) "BAD_JSON" else "NON_JSON_ERROR", "非 JSON 响应")
        }
        if (httpCode == 200 && json.optBoolean("ok", false) == true) {
            // 按固定 6 键契约显式读取全部 6 个键并校验类型/有效性（含 ok）
            if (!json.has("ok") || json.getBoolean("ok") != true) {
                throw R1ParseException(httpCode, "BAD_OK", "ok 字段非布尔 true")
            }
            val deviceId = json.getString("deviceId")
            val controllerId = json.getString("controllerId")
            val relayTicket = json.getString("relayTicket")
            val expiresAt = json.getLong("expiresAt")
            val relayUrl = json.getString("relayUrl")
            if (deviceId.isEmpty() || controllerId.isEmpty() || !relayTicket.startsWith("rt_") || expiresAt <= 0L) {
                throw R1ParseException(httpCode, "BAD_TICKET_FIELDS", "6 键字段值无效")
            }
            if (deviceId != expectedDeviceId) {
                // 设备只能领取绑定自身 deviceId 的票
                throw R1ParseException(403, "IDENTITY_MISMATCH", "R1 返回 deviceId 与本机 prefs.deviceId 不一致")
            }
            if (!isValidRelayWsUrlForDevice(relayUrl)) {
                // URL 非法时绝不回退其它地址（返回 RELAY_NOT_CONFIGURED 语义）
                throw R1ParseException(503, "RELAY_NOT_CONFIGURED", "R1 下发 relayUrl 格式不合法")
            }
            return RelayTicketBundle(deviceId, controllerId, relayTicket, expiresAt, relayUrl)
        }
        val errCode = if (json.has("errorCode")) json.optString("errorCode") else ""
        val detail = if (json.has("detail")) json.optString("detail") else "换票失败 HTTP $httpCode"
        val normalizedErr = if (errCode.isNotEmpty()) errCode else "HTTP_$httpCode"
        throw R1ParseException(httpCode, normalizedErr, detail)
    }

    private fun connectRelay(base: String, token: String, allowDirectFallback: Boolean) {
        val gen = invalidateAndCloseCurrentSocket()
        currentChannel = "relay"
        relayAuthOk = false
        lastDeviceRemovedMsg = false
        postNotification("正在通过 R1 获取 Relay 一次性票据…")

        Thread {
            try {
                val req = Request.Builder()
                    .url("$base/api/relay-ticket")
                    .header("Authorization", "Bearer $token")
                    .post("{}".toRequestBody("application/json".toMediaType()))
                    .build()
                getOrCreateR1Client().newCall(req).execute().use { resp ->
                    val httpCode = resp.code
                    val retryAfterHeader = resp.header("Retry-After")
                    val text = try { resp.body?.string().orEmpty() } catch (e: Exception) { "" }
                    handler.post {
                        if (gen != generation || stopped) return@post
                        try {
                            val bundle = parseR1Response(httpCode, text, prefs.getString("deviceId", "") ?: "")
                            openRelayWebSocket(gen, bundle)
                        } catch (e: R1ParseException) {
                            handleR1Failure(gen, base, token, allowDirectFallback, e, retryAfterHeader)
                        } catch (e: Exception) {
                            // 6 键缺失或类型错误（JSONException 等）：按结构非法处理，绝不连接
                            handleR1Failure(
                                gen, base, token, allowDirectFallback,
                                R1ParseException(httpCode, "BAD_CONTRACT", "R1 响应字段不完整"), retryAfterHeader
                            )
                        }
                    }
                }
            } catch (e: Exception) {
                // 网络异常 / 超时：绝不清 token（非明确 JSON 401 UNAUTHORIZED）
                handler.post {
                    if (gen != generation || stopped) return@post
                    handleR1Failure(
                        gen, base, token, allowDirectFallback,
                        R1ParseException(0, "NETWORK_ERROR", e.message ?: "R1 网络超时"), null
                    )
                }
            }
        }.start()
    }

    private fun handleR1Failure(
        gen: Int,
        base: String,
        token: String,
        allowDirectFallback: Boolean,
        err: R1ParseException,
        retryAfterHeader: String?
    ) {
        if (gen != generation || stopped) return
        // 唯一允许清本地 token 的 R1 失败：HTTP 401 且 JSON ok:false 且 errorCode == "UNAUTHORIZED"（parseR1Response 已对非 JSON 置 NON_JSON_ERROR）
        if (err.httpStatus == 401 && err.errorCode == "UNAUTHORIZED") {
            handleUnauthorized()
            return
        }
        if (err.errorCode == "IDENTITY_MISMATCH") {
            val act: Action = Action.StopAuthError("IDENTITY_MISMATCH")
            executeRelayAction(act, null)
            return
        }

        val retryMs = when {
            retryAfterHeader != null -> retryAfterMsFromHeader(retryAfterHeader, 30_000L)
            err.errorCode == "RELAY_NOT_CONFIGURED" -> 30_000L
            err.httpStatus == 429 || err.errorCode == "RATE_LIMITED" -> 30_000L
            else -> 15_000L
        }

        if (allowDirectFallback) {
            // auto 模式：冷却 R1（尊重 Retry-After 且不反复触发 12/min 桶），走 connectDirect() 直连 /device + hello（绝不把 /device 当 Relay）
            relayCooldownUntilMs = System.currentTimeMillis() + maxOf(retryMs, 30_000L)
            postNotification("Relay 暂不可用（${err.errorCode}），自动切换直连通道")
            connectDirect(base, token)
            return
        }

        // 严格 relay 模式：按 R1 失败类型映射 Action
        val action: Action = when {
            err.httpStatus == 503 && err.errorCode == "RELAY_NOT_CONFIGURED" -> Action.RetryWithFreshTicket(delayMs = retryMs)
            err.httpStatus == 429 || err.errorCode == "RATE_LIMITED" -> Action.RetryWithFreshTicket(delayMs = retryMs)
            else -> Action.RetryWithFreshTicket(delayMs = maxOf(retryMs, minOf(30_000L, 3000L * (1 + relaySession.attempts))))
        }
        executeRelayAction(action, null)
    }

    private fun openRelayWebSocket(gen: Int, bundle: RelayTicketBundle) {
        if (gen != generation || stopped) return
        // 只使用本次 R1 返回的 relayUrl（绝不读 prefs.relayUrl、绝不由 serverUrl 拼 /relay）
        currentRelayControllerId = bundle.controllerId
        relaySession.setTicket(bundle.relayTicket, bundle.expiresAt)

        val req = Request.Builder().url(bundle.relayUrl).build() // 不在 HTTP 头携带长期 deviceToken
        postNotification("正在连接 Relay 并进行票据认证…")
        val sock = getOrCreateWsClient().newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (gen != generation || stopped) { webSocket.close(1000, "stale"); return }
                // 注意：TCP open 绝不重置 attempts；由 RelayAuthSession 决定是否可发当前票
                postNotification("Relay 通道已打开，正在 relay_auth 认证…")
                val act = relaySession.onTcpOpen(System.currentTimeMillis())
                executeRelayAction(act, webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (gen != generation || stopped) return
                val msg = try { JSONObject(text) } catch (e: Exception) { return }
                if (msg.optString("type") == "relay_auth_result") {
                    val ok = msg.optBoolean("ok", false)
                    val errCode = if (msg.isNull("errorCode")) null else msg.optString("errorCode")
                    val act = relaySession.onAuthResult(ok, errCode, System.currentTimeMillis())
                    executeRelayAction(act, webSocket)
                    return
                }
                if (msg.optString("type") == "error" && msg.optString("detail") == "device_removed") {
                    lastDeviceRemovedMsg = true
                    val act = relaySession.onSocketClosed(4412, detailDeviceRemoved = true, isReplacedError = false, nowMs = System.currentTimeMillis())
                    executeRelayAction(act, webSocket)
                    return
                }
                handleMessage(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (gen != generation || stopped) return
                val act = relaySession.onSocketClosed(
                    closeCode = code,
                    detailDeviceRemoved = lastDeviceRemovedMsg,
                    isReplacedError = reason.contains("replaced", ignoreCase = true),
                    nowMs = System.currentTimeMillis()
                )
                executeRelayAction(act, webSocket)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (gen != generation || stopped) return
                if (response?.code == 429) {
                    val ms = retryAfterMsFromHeader(response.header("Retry-After"), 30_000L)
                    executeRelayAction(Action.RetryWithFreshTicket(delayMs = ms), webSocket)
                    return
                }
                // Relay WS 层网络断开：绝不因 401 非 JSON 或网络异常清 token；按状态机换票退避或 auto 冷却回退直连
                if (prefs.getString("transportMode", "auto") != "relay") {
                    relayCooldownUntilMs = System.currentTimeMillis() + 30_000L
                    val base = (prefs.getString("serverUrl", "") ?: "").trim().trimEnd('/')
                    val token = prefs.getString("token", "") ?: ""
                    if (base.isNotEmpty() && token.isNotEmpty()) {
                        connectDirect(base, token)
                        return
                    }
                }
                val act = relaySession.onSocketClosed(1006, detailDeviceRemoved = false, isReplacedError = false, nowMs = System.currentTimeMillis())
                executeRelayAction(act, webSocket)
            }
        })
        ws = sock
    }

    private fun scheduleRelayTask(delayMs: Long, actionLabel: String) {
        val newGen = invalidateAndCloseCurrentSocket()
        postNotification("Relay $actionLabel，${maxOf(1L, delayMs / 1000L)}s 后执行")
        val r = Runnable {
            pendingRelayTask = null
            if (newGen == generation && !stopped) connect()
        }
        pendingRelayTask = r
        handler.postDelayed(r, delayMs)
    }

    private fun executeRelayAction(action: Action, webSocket: WebSocket?) {
        when (action) {
            is Action.FetchTicket -> scheduleRelayTask(action.delayMs, "重新获取票据")
            is Action.SendTicket -> {
                val sock = webSocket ?: ws ?: return
                if (relaySession.onBeforeSendAuth(action.ticket)) {
                    val authObj = JSONObject()
                        .put("type", "relay_auth")
                        .put("role", "device")
                        .put("credential", action.ticket)
                        .put("deviceId", prefs.getString("deviceId", "") ?: "")
                        .put("controllerId", currentRelayControllerId)
                    safeSend(sock, authObj)
                }
            }
            Action.SendHello -> {
                val sock = webSocket ?: ws ?: return
                relayAuthOk = true
                sendHello(sock)
                postNotification("Relay 已认证连接 · 等待电脑指令")
            }
            is Action.RetryWithFreshTicket -> scheduleRelayTask(action.delayMs, "重新调 R1 换票")
            is Action.SuspendMs -> scheduleRelayTask(action.delayMs, "长退避暂停")
            Action.ClearTokenAndStop -> {
                val target = webSocket ?: ws
                if (target != null) {
                    handleRemovedByServer(target)
                } else {
                    stopped = true
                    invalidateAndCloseCurrentSocket()
                    prefs.edit().remove("token").apply()
                    postNotification("已被解除配对，请重新扫码")
                }
            }
            is Action.StopAuthError -> {
                stopped = true
                invalidateAndCloseCurrentSocket()
                try { webSocket?.close(1000, "auth_error") } catch (e: Exception) { /* ignore */ }
                postNotification("连接身份异常已停止（${action.reason}），未清除本机 token，请检查配对目标")
            }
        }
    }

    private fun stopAndCloseSocketCleanly(code: Int, reason: String) {
        generation++
        handler.removeCallbacks(reconnectTask)
        pendingRelayTask?.let { handler.removeCallbacks(it) }
        pendingRelayTask = null
        val old = ws
        ws = null
        try { old?.close(code, reason) } catch (e: Exception) { try { old?.cancel() } catch (_: Exception) { /* ignore */ } }
    }

    private fun handleUnauthorized() {
        if (stopped && (prefs.getString("token", "") ?: "").isEmpty()) return
        stopped = true
        stopAndCloseSocketCleanly(1000, "unauthorized")
        prefs.edit().remove("token").apply()
        postNotification("授权已失效或已被撤销，请重新扫码配对")
    }

    private fun handleRemovedByServer(webSocket: WebSocket) {
        lastDeviceRemovedMsg = true
        if (stopped && (prefs.getString("token", "") ?: "").isEmpty()) return
        stopped = true
        stopAndCloseSocketCleanly(1000, "removed")
        prefs.edit().remove("token").apply()
        postNotification("已被电脑端解除配对，请重新扫码")
        try { webSocket.close(1000, "removed") } catch (e: Exception) { /* ignore */ }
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
                .put("clientVersion", "0.3.0-u3")
                .put("capabilities", JSONArray().put("dedupe").put("executionStatus").put("bearerAuth").put("mediaSession"))
                .put("mediaSessionAuthorized", mediaSession.isAuthorized())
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
        sessionId: String? = null,
        errorCode: String? = null
    ): JSONObject {
        val obj = JSONObject()
            .put("type", "ack")
            .put("id", id ?: JSONObject.NULL)
            .put("ok", ok)
            .put("detail", detail)
        if (!executionStatus.isNullOrEmpty()) obj.put("executionStatus", executionStatus)
        if (!commandId.isNullOrEmpty()) obj.put("commandId", commandId)
        if (!sessionId.isNullOrEmpty()) obj.put("sessionId", sessionId)
        if (!errorCode.isNullOrEmpty()) obj.put("errorCode", errorCode)
        return obj
    }

    private fun ack(webSocket: WebSocket, id: Any?, ok: Boolean, detail: String = "", errorCode: String? = null) {
        // 纯 V1 非 commandId 成功回执保持原字段形状（不带 executionStatus），仅在明确失败原因时附带 errorCode
        val obj = JSONObject()
            .put("type", "ack")
            .put("id", id ?: JSONObject.NULL)
            .put("ok", ok)
            .put("detail", detail)
        if (!errorCode.isNullOrEmpty()) obj.put("errorCode", errorCode)
        safeSend(webSocket, obj)
    }

    private fun handleCmd(webSocket: WebSocket, msg: JSONObject, receivedElapsed: Long) {
        val commandId = msg.optString("commandId", "")
        val id = msg.opt("id")

        // 单调时钟预算：用 expiresAt - timestamp 的剩余时长换算本地 SystemClock 到期窗口，避免双端系统时钟偏差误判
        val expiresAt = msg.optLong("expiresAt", 0L)
        val timestamp = msg.optLong("timestamp", 0L)
        val budgetMs = CommandTimeBudget.resolveBudgetMs(expiresAt, timestamp)
        if (CommandTimeBudget.isExpired(receivedElapsed, SystemClock.elapsedRealtime(), budgetMs)) {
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

        // 有 commandId：经 DedupeStore 去重（重复指令回缓存结果但用当次数字 id，不重复执行动作，含 errorCode 一并缓存）
        val sidRaw = msg.optString("sessionId", "")
        val sessionId: String? = if (sidRaw.isEmpty()) null else sidRaw
        dedupe.executeDeduped(
            commandId = commandId,
            task = { finish ->
                execute(webSocket, msg) { result ->
                    finish(result)
                }
            },
            onResult = { result ->
                safeSend(webSocket, buildAckJson(id, result.ok, result.detail, result.executionStatus, commandId, sessionId, result.errorCode))
            }
        )
    }

    private fun execute(webSocket: WebSocket, msg: JSONObject, done: ((DedupeCore.Result) -> Unit)? = null) {
        val id = msg.opt("id")
        val action = msg.optString("action")
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        val acc = ControlAccessibilityService.instance

        // 本地闭包：异步手势回调各自持有自己的 reply，多指令并发时不会串结果
        fun reply(ok: Boolean, detail: String = "", errorCode: String? = null) {
            val status = if (ok) "EXECUTED" else "FAILED"
            if (done != null) done(DedupeCore.Result(ok, detail, status, errorCode)) else ack(webSocket, id, ok, detail, errorCode)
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
            MEDIA_ACTION_PLAY_PAUSE, MEDIA_ACTION_NEXT, MEDIA_ACTION_PREVIOUS,
            MEDIA_ACTION_SEEK_FORWARD, MEDIA_ACTION_SEEK_BACKWARD -> {
                // U3 M1 严格媒体会话控制：只走 MediaSessionManager/MediaController，绝不降级点屏或媒体键
                val seconds = msg.optInt("seconds", 15)
                val pkgRaw = msg.optString("packageName", "")
                val pkg = if (pkgRaw.isBlank()) null else pkgRaw
                val result = mediaSession.execute(action, seconds, pkg)
                if (done != null) {
                    done(DedupeCore.Result(result.ok, result.detail, result.executionStatus, result.errorCode))
                } else {
                    ack(webSocket, id, result.ok, result.detail, result.errorCode)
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
