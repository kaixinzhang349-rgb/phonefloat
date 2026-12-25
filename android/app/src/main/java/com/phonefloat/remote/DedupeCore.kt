package com.phonefloat.remote

import java.util.concurrent.atomic.AtomicBoolean

/**
 * 纯 Kotlin 指令去重核心（不依赖 android.* 或 org.json，可在本地 JVM 单元测试中直接验证）：
 *  - 同一 commandId 只执行一次；在途重复到达合并回调，完成后统一派发缓存结果；
 *  - LRU 容量上限 + TTL 双重有界；时钟微回调容忍窗口为 60s；
 *  - 单次任务只允许第一个 done() 生效，忽略重复或迟到的完成回调；
 *  - 持久化由外层适配器负责（onChanged 在锁外回调，避免持锁做 IO 或死锁）。
 */
class DedupeCore(
    private val maxEntries: Int = 256,
    private val ttlMs: Long = 10 * 60 * 1000L,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val onChanged: (() -> Unit)? = null
) {
    data class Result(val ok: Boolean, val detail: String, val executionStatus: String, val errorCode: String? = null)
    data class StoredEntry(val commandId: String, val result: Result, val savedWallMs: Long)

    private data class Stored(val result: Result, val savedWallMs: Long)

    private val lock = Any()
    private val entries = LinkedHashMap<String, Stored>(16, 0.75f, true)
    private val inFlight = HashMap<String, MutableList<(Result) -> Unit>>()

    internal fun isFresh(savedWallMs: Long, nowWall: Long): Boolean {
        val age = nowWall - savedWallMs
        return age in -60_000L..ttlMs
    }

    private fun pruneLocked(nowWall: Long) {
        val it = entries.entries.iterator()
        while (it.hasNext()) {
            if (!isFresh(it.next().value.savedWallMs, nowWall)) it.remove()
        }
        val limit = maxOf(1, maxEntries)
        while (entries.size > limit) {
            val eldest = entries.entries.iterator()
            if (eldest.hasNext()) {
                eldest.next()
                eldest.remove()
            } else break
        }
    }

    fun executeDeduped(
        commandId: String,
        task: (done: (Result) -> Unit) -> Unit,
        onResult: (Result) -> Unit
    ) {
        if (commandId.isEmpty()) {
            runTaskSafely(task, onResult)
            return
        }

        var cached: Result? = null
        var shouldRun = false

        synchronized(lock) {
            val nowWall = clockMs()
            pruneLocked(nowWall)
            val hit = entries[commandId]
            if (hit != null) {
                cached = hit.result
            } else {
                val list = inFlight[commandId]
                if (list != null) {
                    list.add(onResult)
                } else {
                    inFlight[commandId] = mutableListOf(onResult)
                    shouldRun = true
                }
            }
        }

        val hitResult = cached
        if (hitResult != null) {
            onResult(hitResult)
            return
        }
        if (shouldRun) {
            runTaskSafely(task) { result -> complete(commandId, result) }
        }
    }

    private fun runTaskSafely(task: (done: (Result) -> Unit) -> Unit, onDone: (Result) -> Unit) {
        try {
            task(onDone)
        } catch (e: Exception) {
            onDone(Result(false, "执行异常：${e.message ?: "unknown"}", "FAILED"))
        }
    }

    private fun complete(commandId: String, result: Result) {
        val callbacks: List<(Result) -> Unit>
        synchronized(lock) {
            callbacks = inFlight.remove(commandId) ?: return
            entries[commandId] = Stored(result, clockMs())
            pruneLocked(clockMs())
        }
        try {
            onChanged?.invoke()
        } catch (e: Exception) { /* 持久化失败不影响内存去重与 ACK */ }
        for (cb in callbacks) {
            try { cb(result) } catch (e: Exception) { /* 单个回调异常不影响其它等待者 */ }
        }
    }

    fun exportRecords(): List<StoredEntry> {
        synchronized(lock) {
            val nowWall = clockMs()
            pruneLocked(nowWall)
            return entries.entries.map { (k, v) -> StoredEntry(k, v.result, v.savedWallMs) }
        }
    }

    fun restoreRecords(records: List<StoredEntry>) {
        synchronized(lock) {
            entries.clear()
            val nowWall = clockMs()
            for (rec in records) {
                if (rec.commandId.isEmpty() || !isFresh(rec.savedWallMs, nowWall)) continue
                entries[rec.commandId] = Stored(rec.result, rec.savedWallMs)
            }
            pruneLocked(nowWall)
        }
    }

    fun cachedCount(): Int = synchronized(lock) { pruneLocked(clockMs()); entries.size }
}

/**
 * 指令过期预算纯函数（用单调时钟 SystemClock.elapsedRealtime 判断，不受手机系统时间手动回拨影响）。
 */
object CommandTimeBudget {
    fun resolveBudgetMs(expiresAt: Long, timestamp: Long, fallbackMs: Long = 4_000L, maxBudgetMs: Long = 60_000L): Long {
        return when {
            expiresAt > 0L && timestamp > 0L && expiresAt > timestamp -> (expiresAt - timestamp).coerceIn(0L, maxBudgetMs)
            expiresAt > 0L -> fallbackMs
            else -> -1L
        }
    }

    fun isExpired(receivedElapsed: Long, nowElapsed: Long, budgetMs: Long): Boolean {
        return budgetMs >= 0L && (nowElapsed - receivedElapsed) > budgetMs
    }
}
