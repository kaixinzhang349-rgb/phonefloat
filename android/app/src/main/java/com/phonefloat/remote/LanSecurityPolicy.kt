package com.phonefloat.remote

import java.net.URI

/**
 * 局域网 HTTP 安全策略（用户于 2026-12-25 明确拍板批准的受控例外）。
 *
 * 严格默认规则（BrokerPairPayloadParser.isAllowedPairServerUrl 原双参函数）保持完全不变：
 *   HTTPS 任意合规地址 + 回环 HTTP（127.0.0.1 / localhost / ::1 / [::1]）。
 *
 * 本类在 allowPrivateLanHttp = true 时额外允许的唯一明文范围：
 *   RFC1918 私网 IPv4 字面量的 http:// —— 仅 10.0.0.0/8、172.16.0.0/12、192.168.0.0/16。
 *
 * 绝不放行的写法（防各种绕过）：
 *   - 公网 IP 与 0.0.0.0、组播/保留段、127.x 非 127.0.0.1、169.254 链路本地地址；
 *   - 任何形式的域名（防 DNS 重绑定把域名指到内网或公网明文 HTTP 冒充局域网）；
 *   - 十进制整数 IP（如 2130706433）、十六进制（0x7f000001）、八进制/前导零（010.0.0.1 / 192.168.001.1）；
 *   - userinfo（user:pass@）、query、fragment（#）、控制字符/空白、显式端口 0 或越界端口。
 * UI 层在 isPrivateLanHttpUrl 为 true 时必须弹出明文风险提示并由用户主动确认后才发起连接。
 */
object LanSecurityPolicy {
    fun isPrivateLanIpv4(host: String): Boolean {
        if (host.isEmpty() || host.length > 15) return false
        val parts = host.split('.')
        if (parts.size != 4) return false
        val nums = IntArray(4)
        for (i in 0 until 4) {
            val p = parts[i]
            if (p.isEmpty() || p.length > 3) return false
            if (p.length > 1 && p[0] == '0') return false // 禁止前导零，避免八进制/解析歧义
            for (c in p) if (c !in '0'..'9') return false
            val n = p.toIntOrNull() ?: return false
            if (n < 0 || n > 255) return false
            nums[i] = n
        }
        return when {
            nums[0] == 10 -> true
            nums[0] == 172 && nums[1] in 16..31 -> true
            nums[0] == 192 && nums[1] == 168 -> true
            else -> false
        }
    }

    fun isLoopbackHttpHost(host: String?): Boolean {
        val h = (host ?: "").lowercase()
        return h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "[::1]"
    }

    /**
     * App 实际配对与连接使用的 server 地址校验。
     * allowPrivateLanHttp=false 时与严格 isAllowedPairServerUrl 完全一致（零放宽）；
     * allowPrivateLanHttp=true 时额外放行 RFC1918 私网 IPv4 字面量 http://。
     */
    fun isAllowedPairServerUrl(rawUrl: String, allowPrivateLanHttp: Boolean = false, releaseBuild: Boolean = true): Boolean {
        if (BrokerPairPayloadParser.isAllowedPairServerUrl(rawUrl, releaseBuild)) return true
        if (!allowPrivateLanHttp) return false
        if (rawUrl.isEmpty() || rawUrl.length > 200 || rawUrl != rawUrl.trim()) return false
        if (rawUrl.any { it.code <= 32 || it.code == 127 || it == '#' }) return false
        val u = try { URI(rawUrl) } catch (e: Exception) { return false }
        if (u.scheme?.lowercase() != "http") return false
        if (u.rawAuthority.isNullOrEmpty() || u.rawUserInfo != null || u.userInfo != null) return false
        val afterScheme = rawUrl.substring(rawUrl.indexOf("://") + 3)
        if (afterScheme.substringBefore('/').contains('@')) return false
        if (u.rawFragment != null || u.fragment != null || u.rawQuery != null || u.query != null) return false
        if (u.port == 0 || u.port > 65535 || u.port < -1) return false
        val host = u.host ?: return false
        return isPrivateLanIpv4(host)
    }

    /** 是否为局域网私网明文 HTTP 地址（UI 据此弹「明文仅限可信 Wi-Fi」强提醒确认框）。 */
    fun isPrivateLanHttpUrl(rawUrl: String): Boolean {
        val u = try { URI(rawUrl) } catch (e: Exception) { return false }
        return u.scheme?.lowercase() == "http" && isPrivateLanIpv4(u.host ?: "")
    }
}
