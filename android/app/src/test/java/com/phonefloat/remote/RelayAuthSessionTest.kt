package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayAuthSessionTest {

    private val now = 1_730_000_000_000L

    @Test
    fun actionHasExactlySevenSubclassesVerifiedByExhaustiveWhen() {
        val samples: List<Action> = listOf(
            Action.FetchTicket(),
            Action.SendTicket("rt_x"),
            Action.SendHello,
            Action.RetryWithFreshTicket(1000L),
            Action.SuspendMs(60_000L),
            Action.ClearTokenAndStop,
            Action.StopAuthError("test")
        )
        // 下面 when 不写 else：如果 sealed class Action 出现第 8 个直接子类，此处将编译失败
        val names = samples.map { a ->
            when (a) {
                is Action.FetchTicket -> "FetchTicket"
                is Action.SendTicket -> "SendTicket"
                Action.SendHello -> "SendHello"
                is Action.RetryWithFreshTicket -> "RetryWithFreshTicket"
                is Action.SuspendMs -> "SuspendMs"
                Action.ClearTokenAndStop -> "ClearTokenAndStop"
                is Action.StopAuthError -> "StopAuthError"
            }
        }
        assertEquals(7, names.toSet().size)
        assertEquals(
            setOf("FetchTicket", "SendTicket", "SendHello", "RetryWithFreshTicket", "SuspendMs", "ClearTokenAndStop", "StopAuthError"),
            names.toSet()
        )
        assertEquals(0L, Action.FetchTicket().delayMs) // 默认 delayMs = 0L

        // attempts 公开读、私有 set（对外不存在任何 public setter；私有 setter 可能被 Kotlin 编译器内联消除）
        val getter = RelayAuthSession::class.java.declaredMethods.firstOrNull { it.name == "getAttempts" }
        assertTrue(getter != null && java.lang.reflect.Modifier.isPublic(getter.modifiers))
        val publicSetter = RelayAuthSession::class.java.declaredMethods.firstOrNull {
            it.name == "setAttempts" && java.lang.reflect.Modifier.isPublic(it.modifiers)
        }
        assertEquals(null, publicSetter)
    }

    @Test
    fun cachedTicketUsableOnlyUntil30SecondsBeforeExpiryAndNotDispatched() {
        val s = RelayAuthSession()
        val expiresAt = now + 300_000L
        s.setTicket("rt_t1", expiresAt)
        assertTrue(s.hasUsableCachedTicket(now))
        assertTrue(s.hasUsableCachedTicket(expiresAt - 30_001L))
        assertFalse(s.hasUsableCachedTicket(expiresAt - 30_000L)) // 严格 now < expiresAt - 30s
        assertFalse(s.hasUsableCachedTicket(expiresAt - 29_999L))
    }

    @Test
    fun ticketBurnedImmediatelyOnDispatchAndNeverReused() {
        val s = RelayAuthSession()
        s.setTicket("rt_burn", now + 300_000L)
        val openAct = s.onTcpOpen(now)
        assertTrue(openAct is Action.SendTicket)
        assertEquals("rt_burn", (openAct as Action.SendTicket).ticket)
        // onTcpOpen 本身尚未烧票（发送前回调），onBeforeSendAuth 标 dispatched=true
        assertTrue(s.hasUsableCachedTicket(now))
        assertTrue(s.onBeforeSendAuth("rt_burn"))
        assertFalse(s.hasUsableCachedTicket(now))
        // 绝不第二次发出同一张票
        assertFalse(s.onBeforeSendAuth("rt_burn"))
        val reopen = s.onTcpOpen(now + 1)
        assertTrue(reopen is Action.FetchTicket)

        // 传错 ticketToSend 不会误烧当前票，但返回 false
        val s2 = RelayAuthSession()
        s2.setTicket("rt_real", now + 300_000L)
        assertFalse(s2.onBeforeSendAuth("rt_wrong"))
        assertTrue(s2.hasUsableCachedTicket(now))
    }

    @Test
    fun tcpOpenNeverClearsAttemptsOnlyAuthResultOkClearsAndReturnsSendHello() {
        val s = RelayAuthSession()
        s.setTicket("rt_a1", now + 300_000L)
        s.onTcpOpen(now)
        s.onBeforeSendAuth("rt_a1")
        val failAct = s.onAuthResult(false, "INVALID_CREDENTIAL", now + 10)
        assertEquals(1, s.attempts)
        assertTrue(failAct is Action.RetryWithFreshTicket)

        // 反复 TCP 连接建立都不清 attempts，也不额外刷失败计数
        repeat(4) {
            s.onTcpOpen(now + 20 + it)
            assertEquals(1, s.attempts)
        }

        s.setTicket("rt_a2", now + 300_000L)
        s.onTcpOpen(now + 100)
        assertEquals(1, s.attempts) // 换票不清 attempts
        s.onBeforeSendAuth("rt_a2")
        val okAct = s.onAuthResult(true, null, now + 120)
        assertTrue(okAct is Action.SendHello) // SendHello 是无参 object
        assertEquals(Action.SendHello, okAct)
        assertEquals(0, s.attempts) // 只有 auth_result ok 清零
    }

    @Test
    fun close4412AloneAndDeviceRemovedAloneEachTriggerIdempotentClearTokenAndStop() {
        // 只收到 4412 未收到 JSON
        val s1 = RelayAuthSession()
        s1.setTicket("rt_k1", now + 300_000L)
        val a1 = s1.onSocketClosed(closeCode = 4412, detailDeviceRemoved = false, isReplacedError = false, nowMs = now)
        assertEquals(Action.ClearTokenAndStop, a1)
        // 幂等：后续 close / authResult / tcpOpen 不会把它变回重连动作
        assertEquals(Action.ClearTokenAndStop, s1.onSocketClosed(1006, false, false, now + 50))
        assertEquals(Action.ClearTokenAndStop, s1.onTcpOpen(now + 60))

        // 只收到 device_removed（未收到 4412 close 码，如 closeCode=1000/1006）
        val s2 = RelayAuthSession()
        s2.setTicket("rt_k2", now + 300_000L)
        val a2 = s2.onSocketClosed(closeCode = 1000, detailDeviceRemoved = true, isReplacedError = false, nowMs = now)
        assertEquals(Action.ClearTokenAndStop, a2)
        assertEquals(Action.ClearTokenAndStop, s2.onSocketClosed(4401, false, false, now + 10))
    }

    @Test
    fun replaced4409AndIsReplacedErrorSuspendAtLeast60Seconds() {
        for (codeAndFlag in listOf(Triple(4409, false, 0L), Triple(1000, true, 0L), Triple(1006, true, 9999L), Triple(4409, true, -12345L))) {
            val s = RelayAuthSession()
            s.setTicket("rt_r", now + 300_000L)
            val act = s.onSocketClosed(
                closeCode = codeAndFlag.first,
                detailDeviceRemoved = false,
                isReplacedError = codeAndFlag.second,
                nowMs = now + codeAndFlag.third
            )
            assertTrue(act.toString(), act is Action.SuspendMs)
            assertTrue("SuspendMs delayMs 必须 ≥ 60000，实际 ${(act as Action.SuspendMs).delayMs}", act.delayMs >= 60_000L)
            assertTrue(act.delayMs <= 70_000L)
            assertFalse(s.hasUsableCachedTicket(now))
        }
    }

    @Test
    fun close4401WithoutAuthResultAndCredentialErrorsRetryWithFreshTicket() {
        // 未收到 auth_result 直接 4401 断开
        val s = RelayAuthSession()
        s.setTicket("rt_c1", now + 300_000L)
        s.onTcpOpen(now)
        val act1 = s.onSocketClosed(closeCode = 4401, detailDeviceRemoved = false, isReplacedError = false, nowMs = now)
        assertTrue(act1 is Action.RetryWithFreshTicket)
        assertTrue((act1 as Action.RetryWithFreshTicket).delayMs >= 1_000L)
        assertEquals(1, s.attempts) // 未收到 auth_result 的 4401 计一次失败

        // 三个凭证类错误码分别触发 RetryWithFreshTicket（换票但不清设备 token 的语义由 Action 类型区分）
        for (code in listOf("CREDENTIAL_EXPIRED", "CREDENTIAL_REUSED", "INVALID_CREDENTIAL")) {
            val sx = RelayAuthSession()
            sx.setTicket("rt_old_$code", now + 300_000L)
            sx.onBeforeSendAuth("rt_old_$code")
            val act = sx.onAuthResult(false, code, now)
            assertTrue("$code 应返回 RetryWithFreshTicket，实际 $act", act is Action.RetryWithFreshTicket)
            // 烧过的票不能再用：onTcpOpen 走 FetchTicket 而不是 SendTicket
            assertTrue(sx.onTcpOpen(now + 5) is Action.FetchTicket)
        }
    }

    @Test
    fun identityMismatchReturnsStopAuthErrorWithoutTokenClearAndIsTerminal() {
        for (code in listOf("IDENTITY_MISMATCH", "ROLE_MISMATCH")) {
            val s = RelayAuthSession()
            s.setTicket("rt_id", now + 300_000L)
            val act = s.onAuthResult(false, code, now)
            assertTrue(act is Action.StopAuthError)
            assertEquals(code, (act as Action.StopAuthError).reason)
            assertEquals(act, s.onTcpOpen(now + 100))
            assertEquals(act, s.onSocketClosed(4401, false, false, now + 200))
        }
    }

    @Test
    fun genericNetworkDisconnectFetchTicketBackoffAndFullSessionLifecycle() {
        val s = RelayAuthSession()
        // 通用断网 1006 返回 FetchTicket 且每次 onTcpOpen 后断网退避递增
        val d1 = s.onSocketClosed(1006, false, false, now)
        assertTrue(d1 is Action.FetchTicket)
        assertEquals(1_000L, (d1 as Action.FetchTicket).delayMs)
        s.onTcpOpen(now + 500)
        val d2 = s.onSocketClosed(1006, false, false, now + 1000)
        assertTrue(d2 is Action.FetchTicket)
        assertEquals(2_000L, (d2 as Action.FetchTicket).delayMs)

        // 完整生命周期：新票 → open → SendTicket → onBeforeSendAuth → ok(SendHello) → 断网(1006 FetchTicket) → 新票 → 成功
        val sess = RelayAuthSession()
        val exp = now + 300_000L
        sess.setTicket("rt_life_1", exp)
        val open1 = sess.onTcpOpen(now)
        assertEquals(Action.SendTicket("rt_life_1"), open1)
        assertTrue(sess.onBeforeSendAuth("rt_life_1"))
        assertEquals(Action.SendHello, sess.onAuthResult(true, null, now + 20))
        assertEquals(0, sess.attempts)

        val afterDrop = sess.onSocketClosed(1006, false, false, now + 100)
        assertTrue(afterDrop is Action.FetchTicket)
        sess.setTicket("rt_life_2", exp + 300_000L)
        assertEquals(Action.SendTicket("rt_life_2"), sess.onTcpOpen(now + 2000))
        assertTrue(sess.onBeforeSendAuth("rt_life_2"))
        assertEquals(Action.SendHello, sess.onAuthResult(true, null, now + 2050))
        assertNotEquals("rt_life_1", "rt_life_2")
    }

    @Test
    fun relayWsUrlValidationMatchesStrictRules() {
        assertTrue(isValidRelayWsUrlForDevice("ws://127.0.0.1:1234/relay"))
        assertTrue(isValidRelayWsUrlForDevice("ws://localhost:8080/relay"))
        assertTrue(isValidRelayWsUrlForDevice("ws://[::1]:9000/relay"))
        assertTrue(isValidRelayWsUrlForDevice("wss://relay.example.com/relay"))
        assertFalse(isValidRelayWsUrlForDevice("ws://203.0.113.7/relay"))
        assertFalse(isValidRelayWsUrlForDevice("ws://relay.example.com/relay"))
        assertFalse(isValidRelayWsUrlForDevice("wss://relay.example.com/"))
        assertFalse(isValidRelayWsUrlForDevice("wss://relay.example.com/relay?x=1"))
        assertFalse(isValidRelayWsUrlForDevice("wss://relay.example.com/relay#f"))
        assertFalse(isValidRelayWsUrlForDevice("wss://u:p@relay.example.com/relay"))
        assertFalse(isValidRelayWsUrlForDevice("http://127.0.0.1:1234/relay"))
        assertFalse(isValidRelayWsUrlForDevice(" wss://relay.example.com/relay"))
    }

    @Test
    fun relayAuthSessionSourceHasZeroAndroidOrOrgJsonImports() {
        val f = listOf(
            java.io.File("src/main/java/com/phonefloat/remote/RelayAuthSession.kt"),
            java.io.File("android/app/src/main/java/com/phonefloat/remote/RelayAuthSession.kt")
        ).first { it.exists() }
        val src = f.readText(Charsets.UTF_8)
        assertFalse(src.contains("import android."))
        assertFalse(src.contains("import org.json"))
    }
}
