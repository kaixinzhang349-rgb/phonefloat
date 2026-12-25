package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareLinkPairParserTest {
    private val now = 1_800_000_000_000L
    private val pid = "pp_0123456789abcdef0123456789abcdef"
    private val sec = "AbCdEfGhIjKlMnOpQrStUvWxYz012345" // 32 字符 base64url 字符集

    private fun v2Uri(server: String, exp: Long = now + 120_000L): String {
        val enc = BrokerPairPayloadParser.encodeUriComponent(server)
        return "phonefloat://pair?v=2&server=$enc&pairingId=$pid&secret=$sec&exp=$exp"
    }

    @Test
    fun plainPhonefloatV1LinkParses() {
        val r = ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fpf.example.com&code=123456", now)
        assertEquals(PairPayload.Legacy("https://pf.example.com", "123456"), r)
    }

    @Test
    fun plainPhonefloatV2LinkParsesToBroker() {
        val r = ShareLinkPairParser.parseText(v2Uri("https://pf.example.com"), now)
        assertTrue("应为 Broker，实际=$r", r is PairPayload.Broker)
        r as PairPayload.Broker
        assertEquals("https://pf.example.com", r.server)
        assertEquals(pid, r.pairingId)
        assertEquals(sec, r.secret)
    }

    @Test
    fun connectHtmlHashInsideChineseProseParsesAndTrimsTrailingPunctuation() {
        val text = "同事你好，点这个链接就能一键配对：https://pf.example.com:8443/connect.html#server=https%3A%2F%2Fpf.example.com%3A8443&code=654321。用完告诉我一声！"
        val r = ShareLinkPairParser.parseText(text, now)
        assertEquals(PairPayload.Legacy("https://pf.example.com:8443", "654321"), r)
    }

    @Test
    fun connectHtmlWithoutServerDerivesOriginOnlyForConnectPage() {
        val ok = ShareLinkPairParser.parseText("https://pf.example.com/connect.html#code=112233", now)
        assertEquals(PairPayload.Legacy("https://pf.example.com", "112233"), ok)
        // 普通网页 hash 没有 server 时不把陌生网页 origin 当配对服务器
        val bad = ShareLinkPairParser.parseText("https://random.example/page#code=112233", now)
        assertTrue("非 connect 页面不得从 origin 推导 server，实际=$bad", bad is PairPayload.Rejected)
    }

    @Test
    fun shareMessageWithApkUrlFirstSkipsNonPairUrlAndFindsPairLink() {
        val text = """
            【PhoneFloat 一键配置】
            第1步 下载 APP：https://github.com/kaixinzhang349-rgb/phonefloat/releases/tag/v0.2.4
            第2步 手机配对链接：phonefloat://pair?server=http%3A%2F%2F192.168.31.88%3A5173&code=246810
            第3步 打开 APP 点「从剪贴板粘贴并一键配对」即可。
        """.trimIndent()
        val r = ShareLinkPairParser.parseText(text, now)
        assertEquals(PairPayload.Legacy("http://192.168.31.88:5173", "246810"), r)
    }

    @Test
    fun labeledLinesLegacyCopyFormatSupportedWithPolicySwitch() {
        val text = "PhoneFloat 接入信息\n服务器地址：http://192.168.1.20:5173\n配对码：123456（10 分钟内有效）\n使用说明若干"
        val allowed = ShareLinkPairParser.parseText(text, now, allowPrivateLanHttp = true)
        assertEquals(PairPayload.Legacy("http://192.168.1.20:5173", "123456"), allowed)
        val strict = ShareLinkPairParser.parseText(text, now, allowPrivateLanHttp = false)
        assertTrue(strict is PairPayload.Rejected)
    }

    @Test
    fun duplicateParamsBadPercentAndBadUtf8Rejected() {
        assertTrue(ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fa.com&server=https%3A%2F%2Fb.com&code=123456", now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fa.com&code=123456&code=654321", now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fa.com%ZZ&code=123456", now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("phonefloat://pair?server=%FF%FE&code=123456", now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseQueryPairsStrict("a=1&&b=2")?.size == 2)
    }

    @Test
    fun unknownVersionMixedTokenAndExtraFieldsNeverSmuggled() {
        // 直接 phonefloat 链接走严格 V2 白名单：混入 token 拒绝
        assertTrue(ShareLinkPairParser.parseText(v2Uri("https://pf.example.com") + "&token=pfd_abc", now) is PairPayload.Rejected)
        // v=3 不降级
        val v3 = "phonefloat://pair?v=3&server=https%3A%2F%2Fpf.example.com&code=123456"
        assertTrue(ShareLinkPairParser.parseText(v3, now) is PairPayload.Rejected)
        // connect.html 携带 utm 等分享追踪参数不会污染业务参数白名单（因为只提取声明字段）
        val withUtm = ShareLinkPairParser.parseText("https://pf.example.com/connect.html?utm_source=wx&v=1&server=https%3A%2F%2Fpf.example.com&code=123456", now)
        assertEquals(PairPayload.Legacy("https://pf.example.com", "123456"), withUtm)
    }

    @Test
    fun publicIpAndDomainHttpRejectedEvenWhenPrivateAllowed() {
        val r1 = ShareLinkPairParser.parseText("phonefloat://pair?server=http%3A%2F%2F8.8.8.8%3A5173&code=123456", now, allowPrivateLanHttp = true)
        assertTrue(r1 is PairPayload.Rejected)
        val r2 = ShareLinkPairParser.parseText("phonefloat://pair?server=http%3A%2F%2Fevil.com%3A5173&code=123456", now, allowPrivateLanHttp = true)
        assertTrue(r2 is PairPayload.Rejected)
        // 私网 IP 在 allowPrivateLanHttp=true 时允许进入确认弹窗流程
        val r3 = ShareLinkPairParser.parseText(v2Uri("http://192.168.1.66:5173"), now, allowPrivateLanHttp = true)
        assertTrue("私网 V2 在受控放开时应为 Broker，实际=$r3", r3 is PairPayload.Broker)
    }

    @Test
    fun expiredExpOversizeAndBlankRejected() {
        assertTrue(ShareLinkPairParser.parseText(v2Uri("https://pf.example.com", exp = now - 10_000L), now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("x".repeat(20_000), now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("", now) is PairPayload.Rejected)
        assertTrue(ShareLinkPairParser.parseText("   \n  ", now) is PairPayload.Rejected)
    }

    @Test
    fun secretNeverTrimmedAndExact32CharsEnforced() {
        val badSec = v2Uri("https://pf.example.com").replace(sec, sec.dropLast(1))
        assertTrue(ShareLinkPairParser.parseText(badSec, now) is PairPayload.Rejected)
        // query 中带空格百分号（secret 尾部 %20）也拒绝，不 trim
        val paddedSec = v2Uri("https://pf.example.com").replace(sec, "$sec%20")
        assertTrue(ShareLinkPairParser.parseText(paddedSec, now) is PairPayload.Rejected)
    }

    @Test
    fun repeatedParsingIsStateless() {
        val a = ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fa.example&code=111111", now)
        val b = ShareLinkPairParser.parseText("phonefloat://pair?server=https%3A%2F%2Fb.example&code=222222", now)
        assertEquals(PairPayload.Legacy("https://a.example", "111111"), a)
        assertEquals(PairPayload.Legacy("https://b.example", "222222"), b)
    }
}
