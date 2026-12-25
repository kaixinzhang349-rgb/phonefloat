package com.phonefloat.remote

import java.io.ByteArrayOutputStream
import java.net.URI

/**
 * 新手「粘贴链接 / 粘贴整段分享文字」解析器（纯 Kotlin + java.net.URI，零 android.* / org.json 依赖）。
 *
 * 支持的粘贴内容（同事从微信/QQ/豆包/WorkBuddy 复制来的任意一段文字）：
 *   1. phonefloat://pair?... 直达链接（V1 带 code，V2 带 v=2 参数）；
 *   2. 引导页链接 http(s)://<host>/connect.html#...（优先读 #hash，参数不进入 HTTP 请求与访问日志；兼容 ?query）；
 *      若链接里没带 server 参数，则从引导页链接自身的 scheme://host:port 推导 server（仅限 connect.html 路径）；
 *   3. 分享文案里附带的「服务器地址：…」「配对码：123456」分行纯文本（兼容旧版 btnCopyPair 复制格式）；
 *   4. 分享文案里同时混有 APK 下载链接等其他网址时，自动跳过非配对链接继续找真正的配对链接，不因第一个网址不是配对链接就放弃。
 *
 * 安全铁律：
 *   - 同名参数出现多次、非法 % 编码、非法 UTF-8、空参数名一律判无效；
 *   - 提取参数时只把白名单字段交给 BrokerPairPayloadParser 严格校验，外来 utm/from 等多余字段不会混入业务参数；
 *   - 解析结果绝不直接落盘或连接，由 MainActivity 统一弹确认框（私网 HTTP 额外弹明文风险提示），用户确认后才执行。
 */
object ShareLinkPairParser {
    private const val MAX_TEXT_CHARS = 16384
    private const val MAX_URL_CANDIDATES = 12

    // 仅匹配 RFC 3986 ASCII URI 字符集：遇到中文句号/括号/汉字等任何非 ASCII 字符自然终止，绝不会把中文说明吞进参数值
    private val URL_RE = Regex("""(?:phonefloat://pair\?|https?://)[A-Za-z0-9._~:/?#@!$&()*+,;=%\[\]-]+""")
    private val TRAILING_TRIM = charArrayOf(',', ';', ':', '.')
    private val SERVER_LINE_RE = Regex("""(?m)^\s*(?:服务器地址|服务器|server|Server|SERVER)\s*[:：]\s*(\S+)""")
    private val CODE_LINE_RE = Regex("""(?m)^\s*(?:配对码|连接码|code|Code)\s*[:：]\s*(\d{6})(?!\d)""")

    fun parseText(rawText: String, nowMs: Long, allowPrivateLanHttp: Boolean = true): PairPayload {
        if (rawText.isBlank()) return PairPayload.Rejected("内容为空，请先复制电脑上的配对分享文字或链接")
        if (rawText.length > MAX_TEXT_CHARS) return PairPayload.Rejected("文本过长（超过 16KB），请只复制包含配对链接的一段内容")
        // 修剪常见首尾包裹引号/书名号，但不对内部 token 做任何 trim（内部参数仍由严格正则把关）
        val trimmed = rawText.trim().trimStart('「', '『', '“', '"', '\'').trimEnd('」', '』', '”', '"', '\'')
        if (trimmed.isEmpty()) return PairPayload.Rejected("未识别到可解析的内容")

        val candidates = LinkedHashSet<String>()
        val matches = URL_RE.findAll(trimmed).map { it.value.trimEnd(*TRAILING_TRIM) }.filter { it.isNotEmpty() }.toList()
        for (m in matches) {
            if (candidates.size >= MAX_URL_CANDIDATES) break
            candidates.add(m)
        }

        var firstReason: String? = null
        for (cand in candidates) {
            val r = tryParseCandidate(cand, nowMs, allowPrivateLanHttp)
            if (r is PairPayload.Rejected) {
                if (firstReason == null) firstReason = r.reason
                continue // 分享文案里常含 APK 下载链接等非配对 URL，继续找下一个
            }
            return r
        }

        // 兜底：分行标签纯文本（兼容旧版「PhoneFloat 接入信息」复制格式）
        val serverMatches = SERVER_LINE_RE.findAll(trimmed).map { it.groupValues[1] }.distinct().toList()
        val codeMatches = CODE_LINE_RE.findAll(trimmed).map { it.groupValues[1] }.distinct().toList()
        if (serverMatches.size == 1 && codeMatches.size == 1) {
            val cleanSrv = serverMatches[0].trimEnd(*TRAILING_TRIM)
            val q = linkedMapOf<String, String?>("server" to cleanSrv, "code" to codeMatches[0])
            val res = BrokerPairPayloadParser.parse(q, nowMs, true, allowPrivateLanHttp)
            if (res !is PairPayload.Rejected) return res
            if (firstReason == null) firstReason = res.reason
        }

        return PairPayload.Rejected(firstReason ?: "没有找到有效的配对链接或「服务器地址 + 6 位配对码」。请确认已完整复制电脑端「一键分享」生成的内容")
    }

    private fun tryParseCandidate(candidate: String, nowMs: Long, allowPrivateLanHttp: Boolean): PairPayload {
        val u = try { URI(candidate) } catch (e: Exception) { return PairPayload.Rejected("链接格式无效") }
        val scheme = u.scheme?.lowercase()
        if (scheme == "phonefloat") {
            if (u.host != "pair" || !u.rawPath.isNullOrEmpty()) return PairPayload.Rejected("phonefloat 链接路径或主机不正确（仅支持 phonefloat://pair?...）")
            val rawQuery = u.rawQuery ?: return PairPayload.Rejected("配对链接缺少参数")
            val q = parseQueryPairsStrict(rawQuery) ?: return PairPayload.Rejected("配对链接存在重复参数或编码不合法")
            return BrokerPairPayloadParser.parse(q, nowMs, true, allowPrivateLanHttp)
        }

        if (scheme != "http" && scheme != "https") return PairPayload.Rejected("仅支持 http(s) 引导链接或 phonefloat:// 链接")
        val path = u.path.orEmpty()
        val isConnectPage = path.endsWith("/connect.html") || path.endsWith("/connect")
        val rawParamSrc = if (!u.rawFragment.isNullOrEmpty() && u.rawFragment.contains('=')) {
            u.rawFragment
        } else {
            u.rawQuery
        }
        if (rawParamSrc.isNullOrEmpty()) return PairPayload.Rejected("网页链接中未包含配对参数（不是配对分享链接）")
        val q = parseQueryPairsStrict(rawParamSrc) ?: return PairPayload.Rejected("链接参数存在重复项或编码异常")

        val hasPairFields = q.containsKey("code") || q.containsKey("pairingId") || q.containsKey("server") || q.containsKey("v")
        if (!isConnectPage && !hasPairFields) return PairPayload.Rejected("网页链接未包含配对字段")

        val fallbackOrigin = if (isConnectPage && u.rawAuthority != null) scheme + "://" + u.rawAuthority else null
        val server = q["server"]?.takeIf { it.isNotEmpty() } ?: fallbackOrigin
            ?: return PairPayload.Rejected("分享链接中缺少服务器地址 server")

        return if (q["v"] == "2" || (q.containsKey("pairingId") && !q.containsKey("code"))) {
            val clean = LinkedHashMap<String, String?>()
            clean["v"] = q["v"] ?: "2"
            clean["server"] = server
            for (k in listOf("pairingId", "secret", "exp")) {
                if (q.containsKey(k)) clean[k] = q[k]
            }
            BrokerPairPayloadParser.parse(clean, nowMs, true, allowPrivateLanHttp)
        } else {
            val v = q["v"]
            if (!v.isNullOrEmpty() && v != "1") {
                return PairPayload.Rejected("不支持的分享链接版本 v=$v（不降级）")
            }
            val clean = linkedMapOf<String, String?>("server" to server)
            if (q.containsKey("code")) clean["code"] = q["code"]
            BrokerPairPayloadParser.parse(clean, nowMs, true, allowPrivateLanHttp)
        }
    }

    /** 严格解析 application/x-www-form-urlencoded 查询串：拒绝空键、重复键、非法 % 编码与非 UTF-8 字节。 */
    internal fun parseQueryPairsStrict(raw: String): Map<String, String?>? {
        if (raw.isEmpty()) return null
        val out = LinkedHashMap<String, String?>()
        val parts = raw.split('&')
        for (part in parts) {
            if (part.isEmpty()) continue // 容忍末尾空 &
            val eq = part.indexOf('=')
            val rawKey = if (eq >= 0) part.substring(0, eq) else part
            val rawVal = if (eq >= 0) part.substring(eq + 1) else ""
            val key = urlDecode(rawKey) ?: return null
            val value = urlDecode(rawVal) ?: return null
            if (key.isEmpty() || out.containsKey(key)) return null
            out[key] = value
        }
        return if (out.isEmpty()) null else out
    }

    private fun urlDecode(s: String): String? {
        if (s.indexOf('%') < 0 && s.indexOf('+') < 0) return s
        val bytes = ByteArrayOutputStream(s.length)
        var i = 0
        while (i < s.length) {
            val c = s[i]
            when {
                c == '+' -> { bytes.write(' '.code); i++ }
                c == '%' -> {
                    if (i + 2 >= s.length) return null
                    val hi = hexVal(s[i + 1]) ?: return null
                    val lo = hexVal(s[i + 2]) ?: return null
                    bytes.write((hi shl 4) or lo)
                    i += 3
                }
                c.code < 128 -> { bytes.write(c.code); i++ }
                else -> {
                    // 原始非 ASCII 字符按 UTF-8 字节写入（与浏览器表单编码一致）
                    val buf = c.toString().toByteArray(Charsets.UTF_8)
                    bytes.write(buf, 0, buf.size)
                    i++
                }
            }
        }
        return try {
            val b = bytes.toByteArray()
            val sOut = String(b, Charsets.UTF_8)
            // 校验往返一致，拒绝非法 UTF-8 被替换为 U+FFFD
            if (!sOut.toByteArray(Charsets.UTF_8).contentEquals(b)) null else sOut
        } catch (e: Exception) {
            null
        }
    }

    private fun hexVal(c: Char): Int? = when (c) {
        in '0'..'9' -> c - '0'
        in 'a'..'f' -> c - 'a' + 10
        in 'A'..'F' -> c - 'A' + 10
        else -> null
    }
}
