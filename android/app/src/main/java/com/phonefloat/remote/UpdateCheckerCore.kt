package com.phonefloat.remote

import java.net.URI
import java.util.Locale

/** GitHub Release 中的一个 APK 资产（下载地址已通过严格 HTTPS + GitHub 域白名单校验）。 */
data class ApkAssetInfo(
    val name: String,
    val downloadUrl: String,
    val size: Long
)

/** 脱敏/裁剪后的 GitHub Release 模型（只保留检查更新所需字段）。 */
data class GitHubReleaseItem(
    val tagName: String,
    val htmlUrl: String,
    val releaseNotes: String,
    val prerelease: Boolean,
    val draft: Boolean,
    val apkAssets: List<ApkAssetInfo>
)

/** 更新检查纯逻辑结果（不含 android.* 类型，便于 JVM 单测与 UI 分层）。 */
sealed class UpdateCheckResult {
    data class UpdateAvailable(
        val latestTag: String,
        val currentVersion: String,
        val releaseNotes: String,
        val htmlUrl: String,
        val bestApk: ApkAssetInfo?
    ) : UpdateCheckResult()

    data class UpToDate(
        val latestTag: String,
        val currentVersion: String
    ) : UpdateCheckResult()

    /** 仓库存在但当前过滤条件下没有可发布的 Release（与网络/权限错误区分提示）。 */
    data class NoReleasesFound(
        val normalizedRepo: String,
        val allowPrerelease: Boolean
    ) : UpdateCheckResult()

    data class Failure(
        val userMessage: String,
        val httpStatus: Int? = null
    ) : UpdateCheckResult()
}

/**
 * GitHub 版本更新纯 Kotlin 核心（零 android.*、零 org.json、零第三方库）：
 * - 严格 owner/repo 规范化（仅允许 github.com 或裸 owner/repo，拒绝任意 host/路径穿越/query/fragment/userinfo）。
 * - SemVer 版本比较（支持 v 前缀与 prerelease 标识符优先级，忽略 +build 元数据）。
 * - GitHub Releases JSON 解析（内置小型严格 JSON 解析器：限深度 64、限输入 4MB、拒绝尾随和非法转义）。
 * - 安全 URL 白名单：更新页只允许 https://github.com/...；APK 下载地址只允许 GitHub 官方 https 域名且以 .apk 结尾。
 */
object UpdateCheckerCore {
    const val DEFAULT_REPO: String = "kaixinzhang349-rgb/phonefloat"
    const val MAX_JSON_CHARS: Int = 4 * 1024 * 1024
    private const val MAX_DEPTH = 64
    private const val MAX_NOTES_CHARS = 16_000

    private val OWNER_RE = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
    private val REPO_RE = Regex("^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9._-])?$")
    private val VERSION_RE = Regex("^[vV]?(\\d+)\\.(\\d+)(?:\\.(\\d+))?(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$")
    private val APK_HOSTS = setOf(
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com"
    )

    /**
     * 规范化 GitHub 仓库输入为 `owner/repo`：
     * 允许 `owner/repo`、`https://github.com/owner/repo(.git)?/?`、`http://github.com/...`；其余 host/参数/尾斜杠多层一律拒绝。
     */
    fun normalizeRepo(input: String): String? {
        val raw = input.trim()
        if (raw.isEmpty() || raw.length > 220) return null

        var ownerPart: String
        var repoPart: String
        if (raw.contains("://")) {
            val u = try { URI(raw) } catch (e: Exception) { return null }
            val scheme = u.scheme?.lowercase(Locale.ROOT) ?: return null
            if (scheme != "https" && scheme != "http") return null
            if (!"github.com".equals(u.host, ignoreCase = true)) return null
            if (u.userInfo != null || u.rawUserInfo != null) return null
            if (u.query != null || u.rawQuery != null || u.fragment != null || u.rawFragment != null) return null
            if (u.port != -1) return null
            val path = u.rawPath ?: return null
            val segs = path.split('/').filter { it.isNotEmpty() }
            if (segs.size != 2 || path.contains("//")) return null
            ownerPart = segs[0]
            repoPart = segs[1]
        } else {
            // 裸 owner/repo：不允许带任意 @、空格或多余斜杠
            if (raw.any { it.isWhitespace() || it == '@' || it == '\\' || it == '#' || it == '?' }) return null
            val parts = raw.split('/')
            if (parts.size != 2) return null
            ownerPart = parts[0]
            repoPart = parts[1]
        }

        if (repoPart.endsWith(".git", ignoreCase = true)) {
            repoPart = repoPart.substring(0, repoPart.length - 4)
        }
        if (ownerPart.isEmpty() || ownerPart.length > 39 || !OWNER_RE.matches(ownerPart) || ownerPart.contains("--")) return null
        if (repoPart.isEmpty() || repoPart.length > 100 || !REPO_RE.matches(repoPart) || repoPart == "..") return null
        return "$ownerPart/$repoPart"
    }

    fun buildReleasesApiUrl(repoInput: String): String {
        val norm = normalizeRepo(repoInput) ?: throw IllegalArgumentException("非法 GitHub 仓库格式（须为 owner/repo 或 https://github.com/owner/repo）")
        // norm 已经过严格字符白名单过滤（仅 owner/repo 两段合法字符），绝无 host 注入/SSRF 风险
        return "https://api.github.com/repos/$norm/releases?per_page=20"
    }

    fun buildReleasesPageUrl(repoInput: String): String? {
        val norm = normalizeRepo(repoInput) ?: return null
        return "https://github.com/$norm/releases"
    }

    fun isAllowedReleasePageUrl(url: String): Boolean {
        val u = try { URI(url) } catch (e: Exception) { return false }
        if (u.scheme != "https" || u.userInfo != null || u.rawUserInfo != null) return false
        if (!"github.com".equals(u.host, ignoreCase = true) || u.port != -1) return false
        if (u.rawFragment != null || u.rawQuery != null) return false
        val segs = (u.rawPath ?: "").split('/').filter { it.isNotEmpty() }
        // /<owner>/<repo>/releases[/tag/...]
        return segs.size >= 3 && segs[2] == "releases"
    }

    fun isAllowedApkDownloadUrl(url: String): Boolean {
        val u = try { URI(url) } catch (e: Exception) { return false }
        if (u.scheme != "https" || u.userInfo != null || u.rawUserInfo != null) return false
        val host = u.host?.lowercase(Locale.ROOT) ?: return false
        if (!APK_HOSTS.contains(host) || u.port != -1) return false
        if (u.rawFragment != null || u.rawQuery != null) return false
        val p = u.rawPath ?: return false
        return p.lowercase(Locale.ROOT).endsWith(".apk")
    }

    /** 安全文件名（仅字母数字._-，且以 .apk 结尾），防止 DownloadManager 目标路径含路径分隔符。 */
    fun sanitizeApkFileName(rawName: String): String {
        val cleaned = rawName.filter { it.isLetterOrDigit() || it == '.' || it == '_' || it == '-' }
        val safe = if (cleaned.isBlank() || cleaned.startsWith('.')) "phonefloat-update.apk" else cleaned
        return if (safe.lowercase(Locale.ROOT).endsWith(".apk")) safe.take(120).let {
            if (it.lowercase(Locale.ROOT).endsWith(".apk")) it else "phonefloat-update.apk"
        } else "phonefloat-update.apk"
    }

    data class SemVer(
        val major: Long,
        val minor: Long,
        val patch: Long,
        val prerelease: List<String>
    )

    fun parseVersionOrNull(tag: String): SemVer? {
        val m = VERSION_RE.find(tag.trim()) ?: return null
        val (maj, min, patch, pre) = m.destructured
        val mj = maj.toLongOrNull() ?: return null
        val mn = min.toLongOrNull() ?: return null
        val pt = if (patch.isEmpty()) 0L else (patch.toLongOrNull() ?: return null)
        if (mj > 1_000_000_000L || mn > 1_000_000_000L || pt > 1_000_000_000L) return null
        val preList = if (pre.isEmpty()) emptyList() else pre.split('.')
        if (preList.any { it.isEmpty() }) return null
        // SemVer：数值型 prerelease 标识符禁止前导零
        for (id in preList) {
            if (id.all { it.isDigit() } && id.length > 1 && id.startsWith('0')) return null
        }
        return SemVer(mj, mn, pt, preList)
    }

    fun compareVersions(a: String, b: String): Int {
        val va = parseVersionOrNull(a) ?: throw IllegalArgumentException("非法版本号: $a")
        val vb = parseVersionOrNull(b) ?: throw IllegalArgumentException("非法版本号: $b")
        return compareSemVer(va, vb)
    }

    private fun compareSemVer(a: SemVer, b: SemVer): Int {
        if (a.major != b.major) return if (a.major > b.major) 1 else -1
        if (a.minor != b.minor) return if (a.minor > b.minor) 1 else -1
        if (a.patch != b.patch) return if (a.patch > b.patch) 1 else -1
        if (a.prerelease.isEmpty() && b.prerelease.isEmpty()) return 0
        if (a.prerelease.isEmpty()) return 1 // 正式版 > 预发布版
        if (b.prerelease.isEmpty()) return -1
        val n = minOf(a.prerelease.size, b.prerelease.size)
        for (i in 0 until n) {
            val x = a.prerelease[i]
            val y = b.prerelease[i]
            if (x == y) continue
            val xNum = x.all { it.isDigit() }
            val yNum = y.all { it.isDigit() }
            if (xNum && yNum) {
                // 已在 parseVersionOrNull 拒绝数值前导零，故位数优先、同位数字典序即可（不受 Long 溢出限制）
                val nc = if (x.length != y.length) (if (x.length > y.length) 1 else -1) else x.compareTo(y)
                return if (nc > 0) 1 else if (nc < 0) -1 else 0
            }
            if (xNum) return -1 // 数值标识符优先级低于非数值标识符
            if (yNum) return 1
            val cmp = x.compareTo(y)
            if (cmp != 0) return if (cmp > 0) 1 else -1
        }
        return if (a.prerelease.size == b.prerelease.size) 0 else if (a.prerelease.size > b.prerelease.size) 1 else -1
    }

    /** 从解析后的 Release 列表挑选最高版本并判断是否需要更新（纯函数，不修改输入列表）。 */
    fun selectBestRelease(
        releases: List<GitHubReleaseItem>,
        currentVersion: String,
        allowPrerelease: Boolean,
        normalizedRepo: String
    ): UpdateCheckResult {
        if (parseVersionOrNull(currentVersion) == null) {
            return UpdateCheckResult.Failure("当前应用版本号无法解析（$currentVersion）")
        }
        val candidates = releases.filter { r ->
            !r.draft && (allowPrerelease || !r.prerelease) && isAllowedReleasePageUrl(r.htmlUrl) && parseVersionOrNull(r.tagName) != null
        }
        if (candidates.isEmpty()) {
            return UpdateCheckResult.NoReleasesFound(normalizedRepo, allowPrerelease)
        }
        val best = candidates.reduce { acc, item ->
            if (compareVersions(item.tagName, acc.tagName) > 0) item else acc
        }
        val cmp = compareVersions(best.tagName, currentVersion)
        if (cmp > 0) {
            // 优先 -release.apk / 普通 .apk 资产（全部已通过 isAllowedApkDownloadUrl 白名单过滤）
            val apk = best.apkAssets.firstOrNull { it.name.lowercase(Locale.ROOT).endsWith("-release.apk") }
                ?: best.apkAssets.firstOrNull()
            return UpdateCheckResult.UpdateAvailable(
                latestTag = best.tagName,
                currentVersion = currentVersion,
                releaseNotes = best.releaseNotes,
                htmlUrl = best.htmlUrl,
                bestApk = apk
            )
        }
        return UpdateCheckResult.UpToDate(latestTag = best.tagName, currentVersion = currentVersion)
    }

    fun httpFailureMessage(httpStatus: Int): String = when (httpStatus) {
        401 -> "GitHub API 认证被拒绝（HTTP 401）"
        403, 429 -> "GitHub API 触发限流或访问受限（HTTP $httpStatus），请稍后再试或点「打开发布页」手动检查"
        404 -> "GitHub 仓库不存在或不是公开仓库（HTTP 404），请检查 owner/repo 是否正确"
        500, 502, 503, 504 -> "GitHub 服务暂时繁忙（HTTP $httpStatus），请稍后重试"
        else -> "GitHub API 请求失败（HTTP $httpStatus）"
    }

    /** 解析 GitHub `/releases` API JSON 数组响应（严格解析；非数组抛 IllegalArgumentException；坏元素安全跳过）。 */
    fun parseReleasesJson(jsonText: String): List<GitHubReleaseItem> {
        if (jsonText.length > MAX_JSON_CHARS) throw IllegalArgumentException("GitHub 响应体过大（超过 4MB 上限）")
        val root = SimpleJsonParser(jsonText, MAX_DEPTH).parse()
        val arr = root as? List<*> ?: throw IllegalArgumentException("GitHub Releases API 顶层应为 JSON 数组")
        val out = mutableListOf<GitHubReleaseItem>()
        for (el in arr) {
            val obj = el as? Map<*, *> ?: continue
            val tag = obj["tag_name"] as? String ?: continue
            val html = obj["html_url"] as? String ?: continue
            if (!isAllowedReleasePageUrl(html)) continue // 非 github.com 发布页的安全校验不过 → 跳过该条
            val notesRaw = obj["body"] as? String ?: ""
            val notes = if (notesRaw.length > MAX_NOTES_CHARS) notesRaw.substring(0, MAX_NOTES_CHARS) else notesRaw
            val prerelease = obj["prerelease"] as? Boolean ?: false
            val draft = obj["draft"] as? Boolean ?: false
            val apkList = mutableListOf<ApkAssetInfo>()
            val assets = obj["assets"] as? List<*> ?: emptyList<Any>()
            for (a in assets) {
                val am = a as? Map<*, *> ?: continue
                val name = am["name"] as? String ?: continue
                val dl = am["browser_download_url"] as? String ?: continue
                if (!name.lowercase(Locale.ROOT).endsWith(".apk")) continue
                if (!isAllowedApkDownloadUrl(dl)) continue // 非白名单 https 下载域名直接忽略
                val size = when (val s = am["size"]) {
                    is Long -> s
                    is Double -> s.toLong()
                    is Int -> s.toLong()
                    else -> 0L
                }
                apkList.add(ApkAssetInfo(name = name, downloadUrl = dl, size = size))
            }
            out.add(
                GitHubReleaseItem(
                    tagName = tag,
                    htmlUrl = html,
                    releaseNotes = notes,
                    prerelease = prerelease,
                    draft = draft,
                    apkAssets = apkList
                )
            )
        }
        return out
    }
}

/** 极简严格 JSON 递归下降解析器（私有内部使用）：限深度 64、拒绝尾随内容/非法转义/前导零数字。 */
private class SimpleJsonParser(private val src: String, private val maxDepth: Int = 64) {
    private var pos = 0

    fun parse(): Any? {
        skipWs()
        val v = parseValue(0)
        skipWs()
        if (pos != src.length) throw IllegalArgumentException("JSON 尾部存在多余字符（位置 $pos）")
        return v
    }

    private fun skipWs() {
        while (pos < src.length) {
            when (src[pos]) {
                ' ', '\n', '\r', '\t' -> pos++
                else -> return
            }
        }
    }

    private fun peek(): Char = if (pos < src.length) src[pos] else throw IllegalArgumentException("JSON 意外结束")

    private fun parseValue(depth: Int): Any? {
        if (depth > maxDepth) throw IllegalArgumentException("JSON 嵌套深度超过上限 $maxDepth")
        skipWs()
        return when (val c = peek()) {
            '{' -> parseObject(depth + 1)
            '[' -> parseArray(depth + 1)
            '"' -> parseString()
            't' -> parseLiteral("true", true)
            'f' -> parseLiteral("false", false)
            'n' -> parseLiteral("null", null)
            else -> if (c == '-' || (c in '0'..'9')) parseNumber() else throw IllegalArgumentException("JSON 非法字符 '$c'（位置 $pos）")
        }
    }

    private fun parseObject(depth: Int): Map<String, Any?> {
        pos++ // '{'
        skipWs()
        val map = LinkedHashMap<String, Any?>()
        if (peek() == '}') { pos++; return map }
        while (true) {
            skipWs()
            if (peek() != '"') throw IllegalArgumentException("JSON 对象键必须为字符串（位置 $pos）")
            val key = parseString()
            skipWs()
            if (peek() != ':') throw IllegalArgumentException("JSON 对象缺少冒号（位置 $pos）")
            pos++
            val value = parseValue(depth)
            map[key] = value
            skipWs()
            when (peek()) {
                ',' -> { pos++ }
                '}' -> { pos++; return map }
                else -> throw IllegalArgumentException("JSON 对象缺少逗号或右括号（位置 $pos）")
            }
        }
    }

    private fun parseArray(depth: Int): List<Any?> {
        pos++ // '['
        skipWs()
        val list = ArrayList<Any?>()
        if (peek() == ']') { pos++; return list }
        while (true) {
            list.add(parseValue(depth))
            skipWs()
            when (peek()) {
                ',' -> { pos++ }
                ']' -> { pos++; return list }
                else -> throw IllegalArgumentException("JSON 数组缺少逗号或右括号（位置 $pos）")
            }
        }
    }

    private fun parseString(): String {
        pos++ // '"'
        val sb = StringBuilder()
        while (pos < src.length) {
            val c = src[pos++]
            when {
                c == '"' -> return sb.toString()
                c == '\\' -> {
                    if (pos >= src.length) throw IllegalArgumentException("JSON 字符串转义不完整")
                    val esc = src[pos++]
                    when (esc) {
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        '/' -> sb.append('/')
                        'b' -> sb.append('\b')
                        'f' -> sb.append('\u000C')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        'u' -> {
                            if (pos + 4 > src.length) throw IllegalArgumentException("JSON unicode 转义长度不足")
                            val hexStr = src.substring(pos, pos + 4)
                            val code = hexStr.toIntOrNull(16) ?: throw IllegalArgumentException("JSON 非法 unicode 转义 $hexStr")
                            sb.append(code.toChar())
                            pos += 4
                        }
                        else -> throw IllegalArgumentException("JSON 非法转义 \\$esc")
                    }
                }
                c.code < 0x20 -> throw IllegalArgumentException("JSON 字符串包含未转义控制字符")
                else -> sb.append(c)
            }
        }
        throw IllegalArgumentException("JSON 字符串未闭合")
    }

    private fun parseLiteral(word: String, value: Any?): Any? {
        if (src.length - pos < word.length || !src.regionMatches(pos, word, 0, word.length)) {
            throw IllegalArgumentException("JSON 非法字面量（位置 $pos）")
        }
        pos += word.length
        return value
    }

    private fun parseNumber(): Any {
        val start = pos
        if (src[pos] == '-') pos++
        if (pos >= src.length) throw IllegalArgumentException("JSON 数字不完整")
        if (src[pos] == '0') {
            pos++
            if (pos < src.length && src[pos].isDigit()) throw IllegalArgumentException("JSON 数字不允许前导零")
        } else if (src[pos] in '1'..'9') {
            while (pos < src.length && src[pos].isDigit()) pos++
        } else {
            throw IllegalArgumentException("JSON 数字格式错误（位置 $pos）")
        }
        var isDouble = false
        if (pos < src.length && src[pos] == '.') {
            isDouble = true
            pos++
            val fracStart = pos
            while (pos < src.length && src[pos].isDigit()) pos++
            if (pos == fracStart) throw IllegalArgumentException("JSON 小数点后缺数字")
        }
        if (pos < src.length && (src[pos] == 'e' || src[pos] == 'E')) {
            isDouble = true
            pos++
            if (pos < src.length && (src[pos] == '+' || src[pos] == '-')) pos++
            val expStart = pos
            while (pos < src.length && src[pos].isDigit()) pos++
            if (pos == expStart) throw IllegalArgumentException("JSON 指数缺数字")
        }
        val token = src.substring(start, pos)
        return if (isDouble) {
            val d = token.toDoubleOrNull() ?: throw IllegalArgumentException("JSON 浮点数非法")
            if (!d.isFinite()) throw IllegalArgumentException("JSON 浮点数非有限值")
            d
        } else {
            token.toLongOrNull() ?: throw IllegalArgumentException("JSON 整数超出 Long 范围")
        }
    }
}
