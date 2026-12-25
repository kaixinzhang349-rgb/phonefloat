package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrokerPairPayloadTest {

    private val pidOk = "pp_0123456789abcdef0123456789abcdef" // 35
    private val secretOk = "AbCdEfGhIjKlMnOpQrStUvWxYz012345" // 32 base64url 字符

    private fun v2Map(
        server: String = "http://127.0.0.1:5173",
        pairingId: String = pidOk,
        secret: String = secretOk,
        exp: Long
    ): Map<String, String?> = linkedMapOf(
        "v" to "2",
        "server" to server,
        "pairingId" to pairingId,
        "secret" to secret,
        "exp" to exp.toString()
    )

    @Test
    fun isAllowedPairServerUrlAcceptsHttpsAndLoopbackHttpOnly() {
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com", true))
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com:8443/pf", false))
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("http://127.0.0.1:5173", true))
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("http://localhost:8080", false))
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("http://[::1]:9000", true))
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl("http://[::1]:9000", false))

        for (release in listOf(true, false)) {
            assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("http://192.168.1.10:5173", release))
            assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("http://10.0.0.2", release))
            assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("http://203.0.113.9/relay", release))
            assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("http://127.0.0.1.evil.com", release))
        }
    }

    @Test
    fun isAllowedPairServerUrlRejectsUserinfoFragmentQueryWhitespaceAndLongUrls() {
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://user:pass@example.com"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://user@example.com"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("http://u:p@127.0.0.1:5173"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com#frag"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com#"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com?x=1"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl(" https://example.com"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://example.com "))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://exa mple.com"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("ftp://example.com"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("ws://127.0.0.1:5173"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl("https://"))
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl(""))
        val long201 = "https://example.com/" + "a".repeat(201 - "https://example.com/".length)
        assertEquals(201, long201.length)
        assertFalse(BrokerPairPayloadParser.isAllowedPairServerUrl(long201))
        val ok200 = "https://example.com/" + "a".repeat(200 - "https://example.com/".length)
        assertEquals(200, ok200.length)
        assertTrue(BrokerPairPayloadParser.isAllowedPairServerUrl(ok200))
    }

    @Test
    fun parseLegacyAcceptsEmptyVAndRejectsMalformedCodesAndNonLoopbackHttp() {
        val p1 = BrokerPairPayloadParser.parse(mapOf("server" to "http://127.0.0.1:5173", "code" to "123456"), 1_730_000_000_000L, true)
        assertTrue(p1 is PairPayload.Legacy)
        assertEquals("http://127.0.0.1:5173", (p1 as PairPayload.Legacy).server)
        assertEquals("123456", p1.code)

        val p2 = BrokerPairPayloadParser.parse(
            mapOf("v" to "", "server" to "https://example.com", "code" to "654321"), 1_730_000_000_000L, true
        )
        assertTrue(p2 is PairPayload.Legacy)

        assertTrue(BrokerPairPayloadParser.parse(mapOf("server" to "https://example.com", "code" to "12345"), 0L) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(mapOf("server" to "https://example.com", "code" to "1234567"), 0L) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(mapOf("server" to "https://example.com", "code" to "abcdef"), 0L) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(mapOf("server" to "http://192.168.1.3:5173", "code" to "123456"), 0L, false) is PairPayload.Rejected)
        assertTrue(
            BrokerPairPayloadParser.parse(
                mapOf("server" to "https://example.com", "code" to "123456", "pairingId" to pidOk), 0L
            ) is PairPayload.Rejected
        )
    }

    @Test
    fun parseV2ValidPayloadAndExactUriByteIdentity() {
        val now = 1_730_000_000_000L
        val server = "https://example.com"
        val exp = now + 60_000L
        val res = BrokerPairPayloadParser.parse(v2Map(server = server, exp = exp), now, true)
        assertTrue(res.toString(), res is PairPayload.Broker)
        val b = res as PairPayload.Broker
        assertEquals(server, b.server)
        assertEquals(pidOk, b.pairingId)
        assertEquals(secretOk, b.secret)
        assertEquals(exp, b.expiresAt)
        assertEquals(35, b.pairingId.length)
        assertEquals(32, b.secret.length)

        val encServer = BrokerPairPayloadParser.encodeUriComponent(server)
        val uri = "phonefloat://pair?v=2&server=$encServer&pairingId=${b.pairingId}&secret=${b.secret}&exp=$exp"
        assertEquals(133 + encServer.length, uri.toByteArray(Charsets.UTF_8).size)
        assertTrue(uri.toByteArray(Charsets.UTF_8).size <= 333)
    }

    @Test
    fun encodeUriComponentMatchesJsEncodeURIComponentSamples() {
        assertEquals("http%3A%2F%2F127.0.0.1%3A5173", BrokerPairPayloadParser.encodeUriComponent("http://127.0.0.1:5173"))
        assertEquals("a%20b!*'()~-", BrokerPairPayloadParser.encodeUriComponent("a b!*'()~-"))
        assertEquals("%E4%B8%AD", BrokerPairPayloadParser.encodeUriComponent("中"))
    }

    @Test
    fun expWindowBoundariesAreExactOpenLeftClosedRight() {
        val now = 1_730_000_000_000L
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now - 10_000L), now, true) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now - 5_000L), now, true) is PairPayload.Rejected) // 开区间左端不含
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now - 4_999L), now, true) is PairPayload.Broker)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now), now, true) is PairPayload.Broker) // now 位于 (now-5000, now+600000] 内
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now + 600_000L), now, true) is PairPayload.Broker) // 闭区间右端含
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = now + 600_001L), now, true) is PairPayload.Rejected)
    }

    @Test
    fun pairingIdSecretAndExtraParamBoundaries() {
        val now = 1_730_000_000_000L
        val exp = now + 30_000L
        assertEquals(35, pidOk.length)
        assertEquals(32, secretOk.length)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(pairingId = "pp_" + "a".repeat(31), exp = exp), now) is PairPayload.Rejected) // 34
        assertTrue(BrokerPairPayloadParser.parse(v2Map(pairingId = "pp_" + "a".repeat(33), exp = exp), now) is PairPayload.Rejected) // 36
        assertTrue(BrokerPairPayloadParser.parse(v2Map(pairingId = "px_" + "a".repeat(32), exp = exp), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(pairingId = "pp_" + "g".repeat(32), exp = exp), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(secret = "a".repeat(31), exp = exp), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(secret = "a".repeat(33), exp = exp), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(secret = "a".repeat(31) + "+", exp = exp), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(secret = "a".repeat(31) + " ", exp = exp), now) is PairPayload.Rejected)

        // 合法 base64url 含 - 与 _ 可通过
        val urlSafeSecret = "a".repeat(30) + "-_"
        assertEquals(32, urlSafeSecret.length)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(secret = urlSafeSecret, exp = exp), now) is PairPayload.Broker)

        // 混放 code/token/relayTicket 或未知字段 → 拒绝
        val withCode = v2Map(exp = exp) + ("code" to "123456")
        assertTrue(BrokerPairPayloadParser.parse(withCode, now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp) + ("token" to "pfd_x"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp) + ("relayTicket" to "rt_x"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp) + ("extra" to "1"), now) is PairPayload.Rejected)

        // exp 非 13 位或空白一律拒绝
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp).plus("exp" to "123"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp).plus("exp" to " $exp"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp).plus("secret" to " $secretOk"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp).plus("pairingId" to "$pidOk "), now) is PairPayload.Rejected)
    }

    @Test
    fun unknownVRejectedWithoutFallbackAndNonLoopbackHttpNeverRelaxed() {
        val now = 1_730_000_000_000L
        val exp = now + 30_000L
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp) + ("v" to "3"), now) is PairPayload.Rejected)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(exp = exp) + ("v" to "1"), now) is PairPayload.Rejected)

        val httpLan = "http://192.168.31.20:5173"
        for (release in listOf(true, false)) {
            assertTrue(BrokerPairPayloadParser.parse(v2Map(server = httpLan, exp = exp), now, release) is PairPayload.Rejected)
        }

        // encServer 长度边界：199 → 332B（通过），200 → 333B 精确上界（通过），201 → 334B（拒绝，即便 server 原长 ≤200 也因 encServer 超 200 拒绝）
        val base = "https://example.com/"
        val encPrefixLen = BrokerPairPayloadParser.encodeUriComponent(base).length
        val s199 = base + "a".repeat(199 - encPrefixLen)
        val s200 = base + "a".repeat(200 - encPrefixLen)
        val s201 = base + "a".repeat(201 - encPrefixLen)
        assertEquals(199, BrokerPairPayloadParser.encodeUriComponent(s199).length)
        assertEquals(200, BrokerPairPayloadParser.encodeUriComponent(s200).length)
        assertEquals(201, BrokerPairPayloadParser.encodeUriComponent(s201).length)
        assertTrue(s201.length <= 200)

        val r199 = BrokerPairPayloadParser.parse(v2Map(server = s199, exp = exp), now)
        assertTrue(r199.toString(), r199 is PairPayload.Broker)
        val r200 = BrokerPairPayloadParser.parse(v2Map(server = s200, exp = exp), now)
        assertTrue(r200.toString(), r200 is PairPayload.Broker)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(server = s201, exp = exp), now) is PairPayload.Rejected)

        // server 原长 ≤200 但非 ASCII 导致 encServer.length > 200 → 拒绝
        val cnServer = base + "中".repeat(30) // base 20 + 30 = 50 字符，encServer = ~20 + 30*9 = 290 > 200
        assertTrue(cnServer.length <= 200)
        assertTrue(BrokerPairPayloadParser.encodeUriComponent(cnServer).length > 200)
        assertTrue(BrokerPairPayloadParser.parse(v2Map(server = cnServer, exp = exp), now) is PairPayload.Rejected)
    }

    @Test
    fun payloadParserSourceHasZeroAndroidOrOrgJsonImports() {
        val f = listOf(
            java.io.File("src/main/java/com/phonefloat/remote/BrokerPairPayload.kt"),
            java.io.File("android/app/src/main/java/com/phonefloat/remote/BrokerPairPayload.kt")
        ).first { it.exists() }
        val src = f.readText(Charsets.UTF_8)
        assertFalse(src.contains("import android."))
        assertFalse(src.contains("import org.json"))
    }
}
