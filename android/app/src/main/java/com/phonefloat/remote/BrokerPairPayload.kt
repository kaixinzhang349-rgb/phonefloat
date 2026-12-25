package com.phonefloat.remote

import java.net.URI

/** F13 二维码负载分流结果：Legacy（旧 6 位码）/ Broker（V2 安全配对）/ Rejected（明确拒绝，绝不降级）。 */
sealed class PairPayload {
    data class Legacy(val server: String, val code: String) : PairPayload()
    data class Broker(val server: String, val pairingId: String, val secret: String, val expiresAt: Long) : PairPayload()
    data class Rejected(val reason: String) : PairPayload()
}

/**
 * F13 二维码参数白名单解析（纯 Kotlin + java.net.URI，零 android.* / org.json 依赖）。
 * - v 为空走 Legacy；v=2 走 Broker 严格白名单；未知 v 一律 Rejected（不降级）。
 * - 非回环 http:// 在 releaseBuild=true 与 false 下均硬拒绝；回环仅限 127.0.0.1 / localhost / [::1]。
 * - 字符串校验绝不 trim（防首尾空白绕过正则）。
 */
object BrokerPairPayloadParser {
    private val PAIRING_ID_RE = Regex("^pp_[0-9a-f]{32}$")
    private val SECRET_RE = Regex("^[A-Za-z0-9_-]{32}$")
    private val EXP_RE = Regex("^\\d{13}$")
    private val LEGACY_CODE_RE = Regex("^\\d{6}$")
    private val V2_ALLOWED_KEYS = setOf("v", "server", "pairingId", "secret", "exp")
    private val UNRESERVED = buildSet {
        for (c in 'A'..'Z') add(c)
        for (c in 'a'..'z') add(c)
        for (c in '0'..'9') add(c)
        listOf('-', '_', '.', '!', '~', '*', '\'', '(' , ')').forEach { add(it) }
    }

    fun isAllowedPairServerUrl(rawUrl: String, releaseBuild: Boolean = true): Boolean {
        if (rawUrl.isEmpty() || rawUrl.length > 200) return false
        if (rawUrl != rawUrl.trim()) return false
        // 禁止空白/控制字符与 fragment 符（# 一律拒）
        if (rawUrl.any { it.code <= 32 || it.code == 127 || it == '#' }) return false
        val u = try { URI(rawUrl) } catch (e: Exception) { return false }
        val scheme = u.scheme?.lowercase() ?: return false
        if (scheme != "https" && scheme != "http") return false
        if (u.rawAuthority == null) return false
        if (u.rawUserInfo != null || u.userInfo != null) return false
        // 双保险：authority 段不得含 @（含百分号编码前后的 userinfo 歧义）
        val afterScheme = rawUrl.substring(rawUrl.indexOf("://") + 3)
        val authorityPart = afterScheme.substringBefore('/')
        if (authorityPart.contains('@')) return false
        if (u.rawFragment != null || u.fragment != null) return false
        // 服务器基地址不得带 query（否则后续 "$base/api/pair" 路径拼接会被 query 污染）
        if (u.rawQuery != null || u.query != null) return false
        val host = u.host ?: return false
        if (host.isEmpty()) return false
        if (u.port < -1 || u.port > 65535) return false

        return if (scheme == "https") {
            true
        } else {
            // http:// 仅回环三地址放行；releaseBuild 参数绝不放宽非回环 HTTP
            val h = host.lowercase()
            h == "127.0.0.1" || h == "localhost" || h == "[::1]" || h == "::1"
        }
    }

    /** 与浏览器 JS encodeURIComponent 完全一致的 UTF-8 百分号编码（用于核对 encServer 与 URI 字节恒等式）。 */
    internal fun encodeUriComponent(s: String): String {
        val bytes = s.toByteArray(Charsets.UTF_8)
        val sb = StringBuilder(bytes.size * 3)
        val hex = "0123456789ABCDEF"
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            val ch = v.toChar()
            if (v in 0x80..0xFF || !UNRESERVED.contains(ch)) {
                sb.append('%').append(hex[v shr 4]).append(hex[v and 0xF])
            } else {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    fun parse(query: Map<String, String?>, nowMs: Long, releaseBuild: Boolean = true): PairPayload =
        parse(query, nowMs, releaseBuild, allowPrivateLanHttp = false)

    /**
     * 显式局域网 HTTP 策略重载：allowPrivateLanHttp=true 时允许 RFC1918 私网 IPv4 字面量 http://（用户 2026-12-25 批准），
     * 公网 IP 与域名 http:// 仍由 LanSecurityPolicy 硬拒；其余长度/窗口/白名单规则完全不变。
     */
    fun parse(query: Map<String, String?>, nowMs: Long, releaseBuild: Boolean, allowPrivateLanHttp: Boolean): PairPayload {
        val v = query["v"]
        if (v == null || v.isEmpty()) {
            // V1 Legacy 分支：不混入 V2 参数
            if (query.containsKey("pairingId") || query.containsKey("secret") || query.containsKey("exp")) {
                return PairPayload.Rejected("V1 二维码不得混入 V2 参数")
            }
            val server = query["server"] ?: ""
            val code = query["code"] ?: ""
            if (server.isEmpty() || !LanSecurityPolicy.isAllowedPairServerUrl(server, allowPrivateLanHttp, releaseBuild)) {
                return PairPayload.Rejected("服务器地址不安全或格式不合法（需 HTTPS、回环 HTTP 或允许的局域网私网 IP）")
            }
            if (!LEGACY_CODE_RE.matches(code)) {
                return PairPayload.Rejected("配对码必须为 6 位数字")
            }
            return PairPayload.Legacy(server, code)
        }

        if (v != "2") {
            return PairPayload.Rejected("不支持的二维码版本 v")
        }

        // V2 严格参数白名单：不允许混入 code/token/relayTicket 或未知字段
        val extraKeys = query.keys.filter { it !in V2_ALLOWED_KEYS }
        if (extraKeys.isNotEmpty()) {
            return PairPayload.Rejected("V2 二维码包含未声明参数")
        }
        val server = query["server"] ?: return PairPayload.Rejected("缺少 server")
        val pairingId = query["pairingId"] ?: return PairPayload.Rejected("缺少 pairingId")
        val secret = query["secret"] ?: return PairPayload.Rejected("缺少 secret")
        val expStr = query["exp"] ?: return PairPayload.Rejected("缺少 exp")

        if (!LanSecurityPolicy.isAllowedPairServerUrl(server, allowPrivateLanHttp, releaseBuild)) {
            return PairPayload.Rejected("server 地址不安全或超长（需 HTTPS、回环/允许的局域网私网 IP，且 ≤200 字符）")
        }
        if (!PAIRING_ID_RE.matches(pairingId) || pairingId.length != 35) {
            return PairPayload.Rejected("pairingId 格式不合法（须 35 字符 pp_+32hex）")
        }
        if (!SECRET_RE.matches(secret) || secret.length != 32) {
            return PairPayload.Rejected("secret 格式不合法（须 32 字符 base64url）")
        }
        if (!EXP_RE.matches(expStr)) {
            return PairPayload.Rejected("exp 须为 13 位毫秒时间戳")
        }
        val exp = expStr.toLongOrNull() ?: return PairPayload.Rejected("exp 不是有效整数")
        // 窗口严格 (now - 5000, now + 600_000]
        if (!(exp > nowMs - 5_000L && exp <= nowMs + 600_000L)) {
            return PairPayload.Rejected("exp 超出有效期窗口（须在未来 10 分钟内且本地时钟偏差不超过 5 秒）")
        }

        val encServer = encodeUriComponent(server)
        if (encServer.length > 200 || server.length > 200) {
            return PairPayload.Rejected("encServer 长度超过 200 字符")
        }
        val fullUri = "phonefloat://pair?v=2&server=$encServer&pairingId=$pairingId&secret=$secret&exp=$expStr"
        val uriBytes = fullUri.toByteArray(Charsets.UTF_8).size
        if (uriBytes != 133 + encServer.length || uriBytes > 333) {
            return PairPayload.Rejected("V2 URI 字节长度超界或恒等式不成立")
        }
        return PairPayload.Broker(server, pairingId, secret, exp)
    }
}
