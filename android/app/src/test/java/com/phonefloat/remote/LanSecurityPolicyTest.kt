package com.phonefloat.remote

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LanSecurityPolicyTest {
    @Test
    fun privateIpv4ExactRanges() {
        val ok = listOf("10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.254", "192.168.0.1", "192.168.255.255")
        for (h in ok) assertTrue("应为私网 IPv4: $h", LanSecurityPolicy.isPrivateLanIpv4(h))
        val no = listOf("172.15.255.255", "172.32.0.1", "11.0.0.1", "193.168.1.1", "192.169.1.1", "8.8.8.8", "1.1.1.1")
        for (h in no) assertFalse("不应为私网 IPv4: $h", LanSecurityPolicy.isPrivateLanIpv4(h))
    }

    @Test
    fun rejectOctalDecimalHexLeadingZerosAndNonRfc1918() {
        val bad = listOf(
            "010.0.0.1", "192.168.001.1", "01.2.3.4", "0x0a.0.0.1", "0xa000001", "167772161",
            "127.1", "127.0.0.2", "0.0.0.0", "224.0.0.1", "255.255.255.255",
            "100.64.0.1", "169.254.1.1", // CGNAT 与链路本地未纳入本次用户批准范围，保持硬拒
            "", "192.168.1", "192.168.1.1.", "192..168.1", "192.168.1.256", " 192.168.1.1"
        )
        for (h in bad) assertFalse("应拒绝歧义或非私网形式: $h", LanSecurityPolicy.isPrivateLanIpv4(h))
    }

    @Test
    fun strictDefaultUnchangedWhenAllowPrivateFalse() {
        assertFalse(LanSecurityPolicy.isAllowedPairServerUrl("http://192.168.1.5:5173", allowPrivateLanHttp = false))
        assertFalse(LanSecurityPolicy.isAllowedPairServerUrl("http://10.0.0.2", allowPrivateLanHttp = false))
        assertFalse(LanSecurityPolicy.isAllowedPairServerUrl("http://192.168.1.5:5173")) // 默认参数同样严格
    }

    @Test
    fun privateLanHttpAllowedOnlyForLiteralPrivateIpv4WhenEnabled() {
        val ok = listOf("http://192.168.1.5:5173", "http://10.20.30.40:8080", "http://172.16.0.9", "http://172.31.255.2:65535")
        for (u in ok) assertTrue("应允许私网 HTTP: $u", LanSecurityPolicy.isAllowedPairServerUrl(u, allowPrivateLanHttp = true))
    }

    @Test
    fun publicIpAndDomainHttpAlwaysRejectedEvenWhenEnabled() {
        val bad = listOf(
            "http://8.8.8.8:5173", "http://1.2.3.4", "http://223.5.5.5",
            "http://example.com:5173", "http://my-pc.local:5173", "http://localhost.evil.com",
            "http://172.15.0.1:5173", "http://172.32.0.1", "http://0.0.0.0:5173", "http://100.64.1.1:5173"
        )
        for (u in bad) assertFalse("公网/域名/非私网 HTTP 必须硬拒: $u", LanSecurityPolicy.isAllowedPairServerUrl(u, allowPrivateLanHttp = true))
    }

    @Test
    fun injectionUserinfoQueryFragmentAndBadPortRejected() {
        val bad = listOf(
            "http://192.168.1.5@evil.com:5173", "http://user:pass@192.168.1.5:5173",
            "http://192.168.1.5:5173/?a=b", "http://192.168.1.5:5173/#x",
            "http://192.168.1.5:0", "http://192.168.1.5:99999", "http://192.168.1.5:5173 "
        )
        for (u in bad) assertFalse("含注入/非法端口参数应拒绝: $u", LanSecurityPolicy.isAllowedPairServerUrl(u, allowPrivateLanHttp = true))
    }

    @Test
    fun httpsAndLoopbackStillAllowed() {
        assertTrue(LanSecurityPolicy.isAllowedPairServerUrl("https://example.com", allowPrivateLanHttp = false))
        assertTrue(LanSecurityPolicy.isAllowedPairServerUrl("https://example.com", allowPrivateLanHttp = true))
        assertTrue(LanSecurityPolicy.isAllowedPairServerUrl("http://127.0.0.1:5173", allowPrivateLanHttp = false))
        assertTrue(LanSecurityPolicy.isAllowedPairServerUrl("http://localhost:5173", allowPrivateLanHttp = false))
    }

    @Test
    fun isPrivateLanHttpUrlClassificationAccurate() {
        assertTrue(LanSecurityPolicy.isPrivateLanHttpUrl("http://192.168.1.5:5173"))
        assertFalse(LanSecurityPolicy.isPrivateLanHttpUrl("https://192.168.1.5:5173"))
        assertFalse(LanSecurityPolicy.isPrivateLanHttpUrl("http://8.8.8.8:5173"))
        assertFalse(LanSecurityPolicy.isPrivateLanHttpUrl("http://127.0.0.1:5173"))
        assertFalse(LanSecurityPolicy.isPrivateLanHttpUrl("not a url"))
    }
}
