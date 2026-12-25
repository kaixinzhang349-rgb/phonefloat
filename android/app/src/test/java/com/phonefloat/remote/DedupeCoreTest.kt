package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class DedupeCoreTest {

    @Test
    fun sameCommandIdExecutesTaskOnlyOnce() {
        val core = DedupeCore(maxEntries = 16, ttlMs = 60_000L)
        val runs = AtomicInteger(0)
        val results = mutableListOf<DedupeCore.Result>()

        core.executeDeduped("c1", { done -> runs.incrementAndGet(); done(DedupeCore.Result(true, "ok", "EXECUTED")) }) { results.add(it) }
        core.executeDeduped("c1", { done -> runs.incrementAndGet(); done(DedupeCore.Result(true, "other", "EXECUTED")) }) { results.add(it) }

        assertEquals(1, runs.get())
        assertEquals(2, results.size)
        assertEquals("ok", results[1].detail)
    }

    @Test
    fun inFlightDuplicatesShareSingleTaskAndAllReceiveResult() {
        val core = DedupeCore(maxEntries = 16, ttlMs = 60_000L)
        val runs = AtomicInteger(0)
        val results = mutableListOf<DedupeCore.Result>()
        var finishTask: ((DedupeCore.Result) -> Unit)? = null

        core.executeDeduped("c-inflight", { done -> runs.incrementAndGet(); finishTask = done }) { results.add(it) }
        core.executeDeduped("c-inflight", { done -> runs.incrementAndGet(); done(DedupeCore.Result(true, "wrong", "EXECUTED")) }) { results.add(it) }
        core.executeDeduped("c-inflight", { _ -> runs.incrementAndGet() }) { results.add(it) }

        assertEquals(1, runs.get())
        assertEquals(0, results.size)

        finishTask!!.invoke(DedupeCore.Result(true, "gesture-ok", "EXECUTED"))

        assertEquals(3, results.size)
        assertTrue(results.all { it.ok && it.detail == "gesture-ok" })
    }

    @Test
    fun throwingTaskCompletesAsFailedAndDoesNotBlockSubsequentCommands() {
        val core = DedupeCore()
        val results = mutableListOf<DedupeCore.Result>()
        core.executeDeduped("bad", { throw IllegalStateException("boom") }) { results.add(it) }
        assertEquals(1, results.size)
        assertFalse(results[0].ok)
        assertEquals("FAILED", results[0].executionStatus)
        assertTrue(results[0].detail.contains("boom"))

        // 同一 commandId 的 FAILED 结果也会被缓存，防止失败非幂等动作被自动重放
        core.executeDeduped("bad", { done -> done(DedupeCore.Result(true, "should-not-run", "EXECUTED")) }) { results.add(it) }
        assertEquals(2, results.size)
        assertFalse(results[1].ok)
    }

    @Test
    fun duplicateDoneCallbacksAreIgnored() {
        val core = DedupeCore()
        val results = mutableListOf<DedupeCore.Result>()
        core.executeDeduped("dup", { done ->
            done(DedupeCore.Result(true, "first", "EXECUTED"))
            done(DedupeCore.Result(false, "second-overwrite", "FAILED"))
        }) { results.add(it) }

        assertEquals(1, results.size)
        assertEquals("first", results[0].detail)

        var replay: DedupeCore.Result? = null
        core.executeDeduped("dup", { done -> done(DedupeCore.Result(false, "new-run", "FAILED")) }) { replay = it }
        assertEquals("first", replay!!.detail)
        assertTrue(replay!!.ok)
    }

    @Test
    fun ttlExpiryAllowsReExecution() {
        var now = 1_000_000L
        val core = DedupeCore(maxEntries = 16, ttlMs = 10_000L, clockMs = { now })
        val runs = AtomicInteger(0)
        core.executeDeduped("ttl", { done -> val n = runs.incrementAndGet(); done(DedupeCore.Result(true, "r$n", "EXECUTED")) }) {}
        now += 9_999L
        core.executeDeduped("ttl", { done -> val n = runs.incrementAndGet(); done(DedupeCore.Result(true, "r$n", "EXECUTED")) }) {}
        assertEquals(1, runs.get())

        now += 2L // now at +10001ms > ttl
        core.executeDeduped("ttl", { done -> val n = runs.incrementAndGet(); done(DedupeCore.Result(true, "r$n", "EXECUTED")) }) {}
        assertEquals(2, runs.get())
    }

    @Test
    fun clockRollbackToleranceWindowIsBounded() {
        var now = 1_000_000L
        val core = DedupeCore(maxEntries = 16, ttlMs = 60_000L, clockMs = { now })
        core.executeDeduped("skew", { done -> done(DedupeCore.Result(true, "ok", "EXECUTED")) }) {}

        now -= 59_000L // 时钟回拨 59s，仍在容忍窗口内
        assertEquals(1, core.cachedCount())
        assertEquals(1, core.exportRecords().size)

        now -= 2_000L // 回拨 61s，超窗口应过期清理
        assertEquals(0, core.cachedCount())
    }

    @Test
    fun lruEvictsLeastRecentlyUsedAndHitRefreshesOrder() {
        var now = 10_000L
        val core = DedupeCore(maxEntries = 3, ttlMs = 60_000L, clockMs = { now })
        fun put(id: String) {
            now += 10L
            core.executeDeduped(id, { done -> done(DedupeCore.Result(true, id, "EXECUTED")) }) {}
        }
        put("a"); put("b"); put("c")
        // 命中 a，使 a 变为最近使用
        core.executeDeduped("a", { done -> done(DedupeCore.Result(false, "no", "FAILED")) }) {}
        put("d")

        val keys = core.exportRecords().map { it.commandId }
        assertEquals(3, keys.size)
        assertFalse(keys.contains("b")) // b 最久未访问被淘汰
        assertTrue(keys.containsAll(listOf("a", "c", "d")))
    }

    @Test
    fun exportAndRestoreRoundTripPreservesFreshEntriesAndDropsExpired() {
        var now = 1_000_000L
        val c1 = DedupeCore(maxEntries = 16, ttlMs = 5_000L, clockMs = { now })
        c1.executeDeduped("will-expire", { done -> done(DedupeCore.Result(true, "old-fresh", "EXECUTED")) }) {}
        now += 4_000L
        c1.executeDeduped("will-keep", { done -> done(DedupeCore.Result(false, "still-fresh", "FAILED")) }) {}
        val exported = c1.exportRecords()
        assertEquals(2, exported.size)

        now += 2_000L // will-expire 年龄 6000ms 过期，will-keep 年龄 2000ms 有效
        val c2 = DedupeCore(maxEntries = 16, ttlMs = 5_000L, clockMs = { now })
        c2.restoreRecords(exported)

        var expiredReplay: DedupeCore.Result? = null
        c2.executeDeduped("will-expire", { done -> done(DedupeCore.Result(true, "re-executed-expired", "EXECUTED")) }) { expiredReplay = it }
        assertEquals("re-executed-expired", expiredReplay!!.detail)

        var freshReplay: DedupeCore.Result? = null
        c2.executeDeduped("will-keep", { done -> done(DedupeCore.Result(true, "should-not-run", "EXECUTED")) }) { freshReplay = it }
        assertEquals("still-fresh", freshReplay!!.detail)
        assertFalse(freshReplay!!.ok)
    }

    @Test
    fun corruptedRestoreInputIsIgnoredItemByItem() {
        val core = DedupeCore()
        core.restoreRecords(
            listOf(
                DedupeCore.StoredEntry("", DedupeCore.Result(true, "no-key", "EXECUTED"), System.currentTimeMillis()),
                DedupeCore.StoredEntry("good", DedupeCore.Result(true, "yes", "EXECUTED"), System.currentTimeMillis())
            )
        )
        assertEquals(1, core.cachedCount())
    }

    @Test
    fun commandTimeBudgetHandlesWallAndMonotonicFields() {
        val budget = CommandTimeBudget.resolveBudgetMs(expiresAt = 11_000L, timestamp = 10_000L)
        assertEquals(1_000L, budget)
        assertFalse(CommandTimeBudget.isExpired(receivedElapsed = 500L, nowElapsed = 1_500L, budgetMs = budget))
        assertTrue(CommandTimeBudget.isExpired(receivedElapsed = 500L, nowElapsed = 1_501L, budgetMs = budget))

        assertEquals(60_000L, CommandTimeBudget.resolveBudgetMs(expiresAt = 999_999L, timestamp = 1_000L))
        assertEquals(4_000L, CommandTimeBudget.resolveBudgetMs(expiresAt = 50_000L, timestamp = 0L))
        assertEquals(-1L, CommandTimeBudget.resolveBudgetMs(expiresAt = 0L, timestamp = 0L))
        assertFalse(CommandTimeBudget.isExpired(0L, 999_999L, -1L))
    }

    @Test
    fun errorCodeIsCachedForFailedResultsToPreventNonIdempotentReplay() {
        val core = DedupeCore(maxEntries = 16, ttlMs = 60_000L)
        val runs = AtomicInteger(0)
        val results = mutableListOf<DedupeCore.Result>()
        val make = {
            core.executeDeduped("media-perm-fail", { done ->
                val n = runs.incrementAndGet()
                done(DedupeCore.Result(false, "未开启通知使用权", "FAILED", "PERMISSION_REQUIRED"))
            }) { results.add(it) }
        }
        make()
        make()
        assertEquals(1, runs.get())
        assertEquals(2, results.size)
        assertEquals("PERMISSION_REQUIRED", results[1].errorCode)
        assertEquals("FAILED", results[1].executionStatus)
    }

    @Test
    fun errorCodeSurvivesExportAndRestoreRoundTrip() {
        val now = System.currentTimeMillis()
        val c1 = DedupeCore(maxEntries = 16, ttlMs = 60_000L, clockMs = { now })
        c1.executeDeduped("media-no-session", { done ->
            done(DedupeCore.Result(false, "无活跃媒体会话", "FAILED", "NO_ACTIVE_SESSION"))
        }) {}
        val exported = c1.exportRecords()
        assertEquals("NO_ACTIVE_SESSION", exported[0].result.errorCode)

        val c2 = DedupeCore(maxEntries = 16, ttlMs = 60_000L, clockMs = { now })
        c2.restoreRecords(exported)
        var restored: DedupeCore.Result? = null
        c2.executeDeduped("media-no-session", { done -> done(DedupeCore.Result(true, "should-not-run", "EXECUTED")) }) { restored = it }
        assertEquals("NO_ACTIVE_SESSION", restored!!.errorCode)
        assertFalse(restored!!.ok)
    }

    @Test
    fun concurrentDuplicateCallsNeverExecuteTaskTwice() {
        val core = DedupeCore(maxEntries = 64, ttlMs = 60_000L)
        val runs = AtomicInteger(0)
        val threads = 8
        val startLatch = CountDownLatch(1)
        val doneLatch = CountDownLatch(threads)
        val results = java.util.Collections.synchronizedList(mutableListOf<DedupeCore.Result>())

        val workers = (1..threads).map {
            Thread {
                startLatch.await()
                core.executeDeduped("concurrent-1", { done ->
                    runs.incrementAndGet()
                    Thread.sleep(50)
                    done(DedupeCore.Result(true, "once", "EXECUTED"))
                }) {
                    results.add(it)
                    doneLatch.countDown()
                }
            }
        }
        workers.forEach { it.start() }
        startLatch.countDown()
        assertTrue(doneLatch.await(3, TimeUnit.SECONDS))

        assertEquals(1, runs.get())
        assertEquals(threads, results.size)
        assertTrue(results.all { it.executionStatus == "EXECUTED" })
    }
}
