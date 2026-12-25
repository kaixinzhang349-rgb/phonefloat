package com.phonefloat.remote

import java.net.URI

/** F14 精确 7 种子类（无第 8 种），F11 的 when 对以下 7 种穷举分支。 */
sealed class Action {
    data class FetchTicket(val delayMs: Long = 0L) : Action()
    data class SendTicket(val ticket: String) : Action()
    object SendHello : Action()
    data class RetryWithFreshTicket(val delayMs: Long) : Action()
    data class SuspendMs(val delayMs: Long) : Action()
    object ClearTokenAndStop : Action()
    data class StopAuthError(val reason: String) : Action()
}

/** 与 F02 `validateRelayUrlForClient` 一致的手机端 Relay WS URL 校验（纯 java.net.URI）。 */
internal fun isValidRelayWsUrlForDevice(relayUrl: String): Boolean {
    if (relayUrl.isEmpty() || relayUrl.trim() != relayUrl || relayUrl.length > 512) return false
    val u = try { URI(relayUrl) } catch (e: Exception) { return false }
    val proto = u.scheme?.lowercase() ?: return false
    if (proto != "ws" && proto != "wss") return false
    if (u.rawPath != "/relay" || u.rawQuery != null || u.rawFragment != null) return false
    if (u.userInfo != null || u.rawUserInfo != null) return false
    val host = u.host ?: return false
    val h = host.lowercase()
    val loop = h == "127.0.0.1" || h == "localhost" || h == "[::1]" || h == "::1"
    return if (loop) true else proto == "wss"
}

/**
 * F14 Relay 认证状态机（纯 Kotlin 零 android.* 依赖，确定性可测）：
 * - 发出即烧（`dispatched=true`）绝不重发同一张票；临期 30s 内票据不可复用。
 * - TCP `onTcpOpen` 不清 `attempts`；只有 `relay_auth_result.ok` 才 `attempts=0` 并返回 `SendHello`。
 * - `4412` 或 `detailDeviceRemoved`（含 `device_removed` JSON 帧）各自独立触发幂等 `ClearTokenAndStop`。
 * - `4409` / `isReplacedError` 触发 `SuspendMs`（≥60s，含基于 nowMs 的确定性 0–10s 抖动）。
 * - `4401`（含未收到 auth_result 即 4401）触发 `RetryWithFreshTicket` 重新调 R1 换票。
 * - 身份不匹配（`IDENTITY_MISMATCH`/`ROLE_MISMATCH`）触发 `StopAuthError`（停止报错但不清 token）；显式撤销 `DEVICE_REVOKED` 触发 `ClearTokenAndStop`。
 */
class RelayAuthSession(private val maxAttempts: Int = 6) {
    var attempts: Int = 0
        private set

    private var ticket: String = ""
    private var expiresAtMs: Long = 0L
    private var dispatched: Boolean = false
    private var authenticated: Boolean = false
    private var attemptCountedSinceOpen: Boolean = false
    private var terminalAction: Action? = null

    private fun terminal(): Action? = terminalAction

    private fun halt(action: Action): Action {
        ticket = ""
        expiresAtMs = 0L
        dispatched = true
        authenticated = false
        if (terminalAction == null) terminalAction = action
        return terminalAction ?: action
    }

    fun setTicket(ticket: String, expiresAtMs: Long) {
        if (terminalAction != null) return
        this.ticket = ticket
        this.expiresAtMs = expiresAtMs
        this.dispatched = false
        this.authenticated = false
        this.attemptCountedSinceOpen = false
        // 注意：不在 setTicket 清 attempts（换票本身不能清零连续认证失败计数，否则永远达不到退避阈值）
    }

    fun hasUsableCachedTicket(nowMs: Long): Boolean {
        return !dispatched && ticket.isNotEmpty() && nowMs < expiresAtMs - 30_000L
    }

    fun onTcpOpen(nowMs: Long): Action {
        terminal()?.let { return it }
        // 新 TCP 连接允许重新记一次「本连接内未计失败」，但绝不重置 attempts
        attemptCountedSinceOpen = false
        authenticated = false
        return if (hasUsableCachedTicket(nowMs)) {
            Action.SendTicket(ticket)
        } else {
            Action.FetchTicket(0L)
        }
    }

    fun onBeforeSendAuth(ticketToSend: String): Boolean {
        if (terminalAction != null) return false
        if (!dispatched && ticket.isNotEmpty() && ticketToSend == ticket) {
            dispatched = true
            return true
        }
        return false
    }

    fun onAuthResult(ok: Boolean, errorCode: String?, nowMs: Long): Action {
        terminal()?.let { return it }
        if (ok) {
            attempts = 0
            authenticated = true
            ticket = ""
            expiresAtMs = 0L
            return Action.SendHello
        }

        authenticated = false
        if (!attemptCountedSinceOpen) {
            attempts += 1
            attemptCountedSinceOpen = true
        }
        return when (errorCode) {
            "DEVICE_REVOKED" -> halt(Action.ClearTokenAndStop)
            "IDENTITY_MISMATCH", "ROLE_MISMATCH" -> halt(Action.StopAuthError(errorCode ?: "AUTH_IDENTITY_ERROR"))
            "CREDENTIAL_EXPIRED", "CREDENTIAL_REUSED", "INVALID_CREDENTIAL", "AUTH_REQUIRED", "AUTH_TIMEOUT" -> {
                // 票已发出即视为已消耗，清掉本地缓存防止误用，重新走 R1 换票（带指数退避）
                ticket = ""
                expiresAtMs = 0L
                Action.RetryWithFreshTicket(delayMs = retryBackoffMs(attempts))
            }
            "RATE_LIMITED" -> {
                ticket = ""
                Action.RetryWithFreshTicket(delayMs = maxOf(30_000L, 30_000L + Math.floorMod(nowMs, 10_000L)))
            }
            "AUTH_UNAVAILABLE" -> {
                ticket = ""
                Action.RetryWithFreshTicket(delayMs = retryBackoffMs(attempts))
            }
            else -> {
                ticket = ""
                Action.RetryWithFreshTicket(delayMs = retryBackoffMs(attempts))
            }
        }
    }

    fun onSocketClosed(
        closeCode: Int,
        detailDeviceRemoved: Boolean = false,
        isReplacedError: Boolean = false,
        nowMs: Long
    ): Action {
        terminal()?.let { return it }

        // 4412 与 device_removed 任一独立条件即触发幂等清 token 停止
        if (closeCode == 4412 || detailDeviceRemoved) {
            return halt(Action.ClearTokenAndStop)
        }
        if (closeCode == 4409 || isReplacedError) {
            authenticated = false
            ticket = ""
            val jitter = Math.floorMod(nowMs, 10_000L)
            return Action.SuspendMs(delayMs = 60_000L + jitter)
        }
        if (closeCode == 4401) {
            if (!attemptCountedSinceOpen) {
                attempts += 1
                attemptCountedSinceOpen = true
            }
            authenticated = false
            ticket = ""
            dispatched = true
            return Action.RetryWithFreshTicket(delayMs = retryBackoffMs(attempts))
        }
        if (closeCode == 4400) {
            return halt(Action.StopAuthError("PROTOCOL_CLOSE_4400"))
        }

        // 普通断网 / 1006 / 1000 等非协议性断开：重新换票连接（带退避）
        authenticated = false
        if (!attemptCountedSinceOpen) {
            attempts += 1
            attemptCountedSinceOpen = true
        }
        ticket = ""
        return if (attempts > maxAttempts * 4) {
            Action.SuspendMs(delayMs = 60_000L + Math.floorMod(nowMs, 10_000L))
        } else {
            Action.FetchTicket(delayMs = retryBackoffMs(attempts))
        }
    }

    private fun retryBackoffMs(currentAttempts: Int): Long {
        val n = maxOf(1, currentAttempts)
        val shift = minOf(5, n - 1)
        return minOf(30_000L, 1000L * (1L shl shift))
    }
}
