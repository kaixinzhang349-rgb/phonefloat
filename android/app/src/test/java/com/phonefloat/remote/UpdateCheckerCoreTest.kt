package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class UpdateCheckerCoreTest {

    @Test
    fun normalizeRepoAcceptsBareAndGithubUrlsAndNormalizesGitSuffix() {
        assertEquals("kaixinzhang349-rgb/phonefloat", UpdateCheckerCore.normalizeRepo("kaixinzhang349-rgb/phonefloat"))
        assertEquals("kaixinzhang349-rgb/phonefloat", UpdateCheckerCore.DEFAULT_REPO)
        assertEquals("foo/bar", UpdateCheckerCore.normalizeRepo("  foo/bar  "))
        assertEquals("foo/bar", UpdateCheckerCore.normalizeRepo("https://github.com/foo/bar"))
        assertEquals("foo/bar", UpdateCheckerCore.normalizeRepo("https://github.com/foo/bar/"))
        assertEquals("foo/bar", UpdateCheckerCore.normalizeRepo("https://github.com/foo/bar.git"))
        assertEquals("foo/bar", UpdateCheckerCore.normalizeRepo("http://GitHub.com/foo/bar.git/"))
        assertEquals("https://api.github.com/repos/foo/bar/releases?per_page=20", UpdateCheckerCore.buildReleasesApiUrl("https://github.com/foo/bar.git"))
        assertEquals("https://github.com/foo/bar/releases", UpdateCheckerCore.buildReleasesPageUrl("foo/bar"))
    }

    @Test
    fun normalizeRepoRejectsEvilHostsUserinfoExtraSegmentsQueryAndTraversal() {
        val bad = listOf(
            "https://github.com.evil.com/foo/bar",
            "https://evilgithub.com/foo/bar",
            "https://gitlab.com/foo/bar",
            "https://github.com/onlyowner",
            "https://github.com/a/b/c",
            "https://github.com/a//b",
            "https://github.com/a/b?token=x",
            "https://github.com/a/b#frag",
            "https://user:pass@github.com/a/b",
            "https://github.com:8443/a/b",
            "owner//repo",
            "a/b/c",
            "owner/..",
            "owner/.",
            "-bad/repo",
            "bad--owner/repo",
            "owner/repo name",
            "owner/@repo",
            "owner.name/repo",
            "ftp://github.com/a/b",
            "a/" + "r".repeat(101)
        )
        for (b in bad) {
            assertNull("应拒绝: $b", UpdateCheckerCore.normalizeRepo(b))
            assertNull("页面 URL 也应为 null: $b", UpdateCheckerCore.buildReleasesPageUrl(b))
        }
        assertTrue(UpdateCheckerCore.normalizeRepo("a/r") != null)
        assertTrue(UpdateCheckerCore.normalizeRepo("a/" + "r".repeat(100)) != null)
        assertTrue(UpdateCheckerCore.normalizeRepo("owner-name-1/repo_name.2-rc") != null)
        try {
            UpdateCheckerCore.buildReleasesApiUrl("https://evil.com/a/b")
            fail("非法仓库调用 buildReleasesApiUrl 应抛异常")
        } catch (e: IllegalArgumentException) { /* expected */ }
    }

    @Test
    fun semVerComparisonFollowsSemverPrecedenceRules() {
        assertTrue(UpdateCheckerCore.compareVersions("v0.2.3", "0.2.2") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0", "1.0.0-rc.1") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-rc.1", "1.0.0-rc") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-alpha.1", "1.0.0-alpha") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-beta.10", "1.0.0-beta.2") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-alpha.beta", "1.0.0-alpha") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-beta.2", "1.0.0-alpha.beta") > 0)
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-alpha", "1.0.0-1") > 0) // 非数值标识符高于数值
        assertEquals(0, UpdateCheckerCore.compareVersions("1.2.3+build1", "v1.2.3+build2"))
        assertEquals(0, UpdateCheckerCore.compareVersions("v1.2", "1.2.0"))
        assertTrue(UpdateCheckerCore.compareVersions("1.0.0-1.2.3.4.5.6.7.8.9.10", "1.0.0-1.2.3.4.5.6.7.8.9.2") > 0)

        for (bad in listOf("v1.x", "", "abc", "1.2.3-01", "1.2.3-", "1.2.3.4.5")) {
            assertNull(UpdateCheckerCore.parseVersionOrNull(bad))
        }
    }

    @Test
    fun strictJsonParserHandlesRealisticReleasesPayloadEscapesAndNumbers() {
        val json = """
          [
            {
              "tag_name": "v0.3.0",
              "name": "Release 0.3.0",
              "html_url": "https://github.com/kaixinzhang349-rgb/phonefloat/releases/tag/v0.3.0",
              "draft": false,
              "prerelease": false,
              "body": "修复登录 \"token\" 问题\n第二行 \u4E2D\u6587 \uD83D\uDE00 slash: \\ tab:\t",
              "published_at": null,
              "author": { "login": "bot", "id": 123456789012, "score": -1.25e2, "verified": true },
              "assets": [
                { "name": "app-release.apk", "browser_download_url": "https://github.com/kaixinzhang349-rgb/phonefloat/releases/download/v0.3.0/app-release.apk", "size": 1724665 },
                { "name": "checksums.txt", "browser_download_url": "https://github.com/foo/bar/releases/download/v0.3.0/checksums.txt", "size": 128 }
              ]
            }
          ]
        """.trimIndent()
        val list = UpdateCheckerCore.parseReleasesJson(json)
        assertEquals(1, list.size)
        val r = list[0]
        assertEquals("v0.3.0", r.tagName)
        assertFalse(r.draft)
        assertFalse(r.prerelease)
        assertTrue(r.releaseNotes.contains("中文"))
        assertTrue(r.releaseNotes.contains("\n第二行"))
        assertEquals(1, r.apkAssets.size) // 非 .apk 资产不进入 apkAssets
        assertEquals(1724665L, r.apkAssets[0].size)
        assertTrue(UpdateCheckerCore.isAllowedApkDownloadUrl(r.apkAssets[0].downloadUrl))
    }

    @Test
    fun strictJsonParserRejectsMalformedTrailingDeepAndOversizedInputs() {
        val bad = listOf(
            "{}",
            "\"str\"",
            "[1, 2,]",
            "[{\"tag_name\":\"a\"} null]",
            "[{\"tag_name\": 'single'}]",
            "[{\"a\":01}]",
            "[{\"a\":1.}]",
            "[{\"a\":\"\\x41\"}]",
            "[{\"a\":\"raw\nnewline\"}]",
            "[",
            ""
        )
        for (s in bad) {
            try {
                UpdateCheckerCore.parseReleasesJson(s)
                fail("应拒绝非法 JSON: $s")
            } catch (e: IllegalArgumentException) { /* expected */ }
        }

        // 深度超过 64 层拒绝
        val deep = "[".repeat(70) + "1" + "]".repeat(70)
        try {
            UpdateCheckerCore.parseReleasesJson(deep)
            fail("超深嵌套应拒绝")
        } catch (e: IllegalArgumentException) { /* expected */ }

        // 超 4MB 拒绝
        val big = " ".repeat(UpdateCheckerCore.MAX_JSON_CHARS + 1)
        try {
            UpdateCheckerCore.parseReleasesJson(big)
            fail("超大响应应拒绝")
        } catch (e: IllegalArgumentException) { /* expected */ }
    }

    @Test
    fun unsafeReleasePageUrlsAndUnsafeApkAssetUrlsAreFilteredOut() {
        val json = """
          [
            {
              "tag_name": "v9.9.9",
              "html_url": "https://evil.com/phish",
              "draft": false, "prerelease": false, "body": "evil",
              "assets": []
            },
            {
              "tag_name": "v0.5.0",
              "html_url": "https://github.com/kaixinzhang349-rgb/phonefloat/releases/tag/v0.5.0",
              "draft": false, "prerelease": false, "body": "good",
              "assets": [
                { "name": "evil.apk", "browser_download_url": "https://evil.com/a.apk", "size": 1 },
                { "name": "http.apk", "browser_download_url": "http://github.com/a/b.apk", "size": 1 },
                { "name": "file.apk", "browser_download_url": "file:///sdcard/a.apk", "size": 1 },
                { "name": "github-assets.apk", "browser_download_url": "https://objects.githubusercontent.com/github-production-release-asset/1/2", "size": 10 }
              ]
            }
          ]
        """.trimIndent()
        // 注意 isAllowedApkDownloadUrl 要求路径以 .apk 结尾；上面 objects.githubusercontent.com 测试路径不带 .apk 应被过滤
        val list = UpdateCheckerCore.parseReleasesJson(json)
        assertEquals(1, list.size) // evil.com 发布页那条被过滤
        assertEquals(0, list[0].apkAssets.size) // 非白名单 host 与 http 与 file:// 全部剔除

        assertTrue(UpdateCheckerCore.isAllowedApkDownloadUrl("https://github.com/a/b/releases/download/v1/app.apk"))
        assertTrue(UpdateCheckerCore.isAllowedApkDownloadUrl("https://release-assets.githubusercontent.com/x/y/z.apk"))
        assertFalse(UpdateCheckerCore.isAllowedApkDownloadUrl("https://github.com.evil.com/a.apk"))
        assertFalse(UpdateCheckerCore.isAllowedApkDownloadUrl("https://github.com/a.apk?redirect=http://evil"))
        assertFalse(UpdateCheckerCore.isAllowedReleasePageUrl("http://github.com/a/b/releases"))
        assertFalse(UpdateCheckerCore.isAllowedReleasePageUrl("https://github.com/a/b"))
    }

    @Test
    fun selectBestReleaseHandlesDraftsPrereleasesUnsortedTagsAndVersionComparison() {
        fun item(tag: String, draft: Boolean = false, pre: Boolean = false, notes: String = "n") = GitHubReleaseItem(
            tagName = tag,
            htmlUrl = "https://github.com/kaixinzhang349-rgb/phonefloat/releases/tag/$tag",
            releaseNotes = notes,
            prerelease = pre,
            draft = draft,
            apkAssets = listOf(ApkAssetInfo("app-release.apk", "https://github.com/a/b/releases/download/$tag/app-release.apk", 100L))
        )
        val list = listOf(
            item("v0.2.0"),
            item("v9.0.0-draft", draft = true),
            item("v0.3.0-beta.2", pre = true),
            item("v0.2.10"), // 语义化版本 0.2.10 > 0.2.9（字符串排序会错，验证语义比较）
            item("v0.2.9"),
            item("v0.3.0-rc.1", pre = true)
        )

        val stable = UpdateCheckerCore.selectBestRelease(list, "0.2.2", allowPrerelease = false, normalizedRepo = "a/b")
        assertTrue(stable is UpdateCheckResult.UpdateAvailable)
        assertEquals("v0.2.10", (stable as UpdateCheckResult.UpdateAvailable).latestTag)
        assertNotNull(stable.bestApk)

        val withPre = UpdateCheckerCore.selectBestRelease(list, "0.2.2", allowPrerelease = true, normalizedRepo = "a/b")
        assertEquals("v0.3.0-rc.1", (withPre as UpdateCheckResult.UpdateAvailable).latestTag)

        val upToDate = UpdateCheckerCore.selectBestRelease(list, "0.2.10", allowPrerelease = false, normalizedRepo = "a/b")
        assertTrue(upToDate is UpdateCheckResult.UpToDate)

        val newerLocal = UpdateCheckerCore.selectBestRelease(list, "1.0.0", allowPrerelease = true, normalizedRepo = "a/b")
        assertTrue(newerLocal is UpdateCheckResult.UpToDate)

        val emptyAllDraft = UpdateCheckerCore.selectBestRelease(listOf(item("v1.0.0", draft = true)), "0.1.0", false, "a/b")
        assertTrue(emptyAllDraft is UpdateCheckResult.NoReleasesFound)
        val onlyPre = UpdateCheckerCore.selectBestRelease(listOf(item("v1.0.0-rc1", pre = true)), "0.1.0", false, "a/b")
        assertTrue(onlyPre is UpdateCheckResult.NoReleasesFound)
        assertFalse((onlyPre as UpdateCheckResult.NoReleasesFound).allowPrerelease)
    }

    @Test
    fun assetSelectionPrefersReleaseApkAndFileNameSanitizerBlocksTraversal() {
        val assets = listOf(
            ApkAssetInfo("app-debug.apk", "https://github.com/a/b/releases/download/v1/app-debug.apk", 10),
            ApkAssetInfo("app-release.apk", "https://github.com/a/b/releases/download/v1/app-release.apk", 20)
        )
        val r = GitHubReleaseItem(
            "v2.0.0", "https://github.com/a/b/releases/tag/v2.0.0", "notes", false, false, assets
        )
        val res = UpdateCheckerCore.selectBestRelease(listOf(r), "1.0.0", false, "a/b") as UpdateCheckResult.UpdateAvailable
        assertEquals("app-release.apk", res.bestApk?.name)

        assertEquals("phonefloat.apk", UpdateCheckerCore.sanitizeApkFileName("phonefloat.apk"))
        val trav = UpdateCheckerCore.sanitizeApkFileName("../../evil.apk")
        assertFalse(trav.contains('/'))
        assertFalse(trav.contains('\\'))
        assertEquals("phonefloat-update.apk", UpdateCheckerCore.sanitizeApkFileName(".."))
        assertEquals("phonefloat-update.apk", UpdateCheckerCore.sanitizeApkFileName("readme.txt"))

        assertTrue(UpdateCheckerCore.httpFailureMessage(404).contains("公开仓库"))
        assertTrue(UpdateCheckerCore.httpFailureMessage(403).contains("限流"))
        assertTrue(UpdateCheckerCore.httpFailureMessage(503).contains("繁忙"))
    }

    @Test
    fun updateCheckerCoreSourceHasZeroAndroidOrOrgJsonImports() {
        val f = listOf(
            java.io.File("src/main/java/com/phonefloat/remote/UpdateCheckerCore.kt"),
            java.io.File("android/app/src/main/java/com/phonefloat/remote/UpdateCheckerCore.kt")
        ).firstOrNull { it.exists() } ?: throw IllegalStateException("找不到 UpdateCheckerCore.kt")
        val src = f.readText(Charsets.UTF_8)
        assertFalse(src.contains("import android."))
        assertFalse(src.contains("import org.json"))
    }
}
