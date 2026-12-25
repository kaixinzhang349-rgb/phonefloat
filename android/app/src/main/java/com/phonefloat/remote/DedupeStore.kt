package com.phonefloat.remote

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 短期指令去重缓存（B 阶段，Protocol V2 commandId 去重）：
 *  - 同一 commandId 只执行一次；并发重复到达的在途指令合并回调，完成后重放缓存结果 ACK；
 *  - 容量上限（默认 256 条，LRU）与 TTL（默认 10 分钟）双重有界；
 *  - 完成结果原子写入应用私有目录 filesDir/pf_dedupe.json，进程被系统回收重启后短期内仍能防重；
 *  - 只缓存执行结果（ok / detail / executionStatus），重发时数字 id 使用当次消息里的 id。
 */
class DedupeStore(
    private val context: Context,
    private val maxEntries: Int = 256,
    private val ttlMs: Long = 10 * 60 * 1000L
) {
    data class Result(val ok: Boolean, val detail: String, val executionStatus: String)

    private data class Stored(val result: Result, val savedWallMs: Long)

    private val lock = Any()
    private val entries = LinkedHashMap<String, Stored>(16, 0.75f, true)
    private val inFlight = HashMap<String, MutableList<(Result) -> Unit>>()

    private val cacheFile: File get() = File(context.filesDir, "pf_dedupe.json")

    init {
        loadFromDisk()
    }

    private fun isFresh(savedWallMs: Long, nowWall: Long): Boolean {
        val age = nowWall - savedWallMs
        return age in -60_000L..ttlMs // 容忍 1 分钟内系统时间微回调，超 TTL 视为过期
    }

    private fun pruneLocked(nowWall: Long) {
        val it = entries.entries.iterator()
        while (it.hasNext()) {
            if (!isFresh(it.next().value.savedWallMs, nowWall)) it.remove()
        }
        while (entries.size > maxEntries) {
            val eldest = entries.entries.iterator()
            if (eldest.hasNext()) {
                eldest.next()
                eldest.remove()
            } else break
        }
    }

    /**
     * 去重执行入口：
     *  - 若已有缓存结果 → 直接以缓存结果回调 onResult（不执行 task）；
     *  - 若相同 commandId 正在执行 → 合并 onResult 到等待队列（不重复执行 task）；
     *  - 否则执行一次 task，task 完成时回调 done 统一派发缓存结果。
     */
    fun executeDeduped(
        commandId: String,
        task: (done: (Result) -> Unit) -> Unit,
        onResult: (Result) -> Unit
    ) {
        var cached: Result? = null
        var shouldRun = false

        synchronized(lock) {
            val nowWall = System.currentTimeMillis()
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
            try {
                task { result -> complete(commandId, result) }
            } catch (e: Exception) {
                complete(commandId, Result(false, "执行异常：${e.message ?: "unknown"}", "FAILED"))
            }
        }
    }

    private fun complete(commandId: String, result: Result) {
        val callbacks: List<(Result) -> Unit>
        val nowWall = System.currentTimeMillis()
        synchronized(lock) {
            callbacks = inFlight.remove(commandId) ?: emptyList()
            entries[commandId] = Stored(result, nowWall)
            pruneLocked(nowWall)
            persistLocked(nowWall)
        }
        for (cb in callbacks) {
            try { cb(result) } catch (e: Exception) { /* 单个回调异常不影响其它等待者 */ }
        }
    }

    private fun loadFromDisk() {
        try {
            val f = cacheFile
            if (!f.isFile) return
            val arr = JSONArray(f.readText(Charsets.UTF_8))
            val nowWall = System.currentTimeMillis()
            synchronized(lock) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val key = obj.optString("commandId", "")
                    if (key.isEmpty()) continue
                    val saved = obj.optLong("savedWallMs", 0L)
                    if (!isFresh(saved, nowWall)) continue
                    entries[key] = Stored(
                        Result(
                            obj.optBoolean("ok", false),
                            obj.optString("detail", ""),
                            obj.optString("executionStatus", if (obj.optBoolean("ok", false)) "EXECUTED" else "FAILED")
                        ),
                        saved
                    )
                }
                pruneLocked(nowWall)
            }
        } catch (e: Exception) {
            // 缓存损坏时忽略旧缓存，绝不阻断正常连接
        }
    }

    private fun persistLocked(nowWall: Long) {
        try {
            val arr = JSONArray()
            for ((k, v) in entries) {
                if (!isFresh(v.savedWallMs, nowWall)) continue
                arr.put(
                    JSONObject()
                        .put("commandId", k)
                        .put("ok", v.result.ok)
                        .put("detail", v.result.detail.take(300))
                        .put("executionStatus", v.result.executionStatus)
                        .put("savedWallMs", v.savedWallMs)
                )
            }
            val f = cacheFile
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, f.name + ".tmp")
            tmp.writeText(arr.toString(), Charsets.UTF_8)
            tmp.renameTo(f)
        } catch (e: Exception) {
            // 持久化失败不影响内存去重，也不影响 ACK 回传
        }
    }
}
