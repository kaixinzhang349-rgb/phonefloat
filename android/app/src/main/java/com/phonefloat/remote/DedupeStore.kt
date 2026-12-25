package com.phonefloat.remote

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 短期指令去重缓存 Android 持久化适配层（B 阶段，Protocol V2 commandId 去重）：
 *  - 去重 / LRU / TTL / 在途合并逻辑在纯 Kotlin DedupeCore 中（可独立跑 JVM 单测）；
 *  - 本类只负责把未过期结果写入应用私有目录 filesDir/pf_dedupe.json（.tmp 原子替换）与启动恢复；
 *  - 进程被系统回收重启后短期内仍能防重；重发时数字 id 由外层使用当次消息里的 id。
 */
class DedupeStore(
    context: Context,
    maxEntries: Int = 256,
    ttlMs: Long = 10 * 60 * 1000L
) {
    private val appContext = context.applicationContext ?: context
    private val cacheFile: File get() = File(appContext.filesDir, "pf_dedupe.json")

    private val core: DedupeCore = DedupeCore(
        maxEntries = maxEntries,
        ttlMs = ttlMs,
        onChanged = { persistToDisk() }
    )

    init {
        loadFromDisk()
    }

    fun executeDeduped(
        commandId: String,
        task: (done: (DedupeCore.Result) -> Unit) -> Unit,
        onResult: (DedupeCore.Result) -> Unit
    ) {
        core.executeDeduped(commandId, task, onResult)
    }

    private fun loadFromDisk() {
        try {
            val f = cacheFile
            if (!f.isFile) return
            val arr = JSONArray(f.readText(Charsets.UTF_8))
            val items = ArrayList<DedupeCore.StoredEntry>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val key = obj.optString("commandId", "")
                if (key.isEmpty()) continue
                val ok = obj.optBoolean("ok", false)
                val errRaw = if (obj.isNull("errorCode")) "" else obj.optString("errorCode", "")
                items.add(
                    DedupeCore.StoredEntry(
                        commandId = key,
                        result = DedupeCore.Result(
                            ok = ok,
                            detail = obj.optString("detail", ""),
                            executionStatus = obj.optString("executionStatus", if (ok) "EXECUTED" else "FAILED"),
                            errorCode = if (errRaw.isEmpty()) null else errRaw
                        ),
                        savedWallMs = obj.optLong("savedWallMs", 0L)
                    )
                )
            }
            core.restoreRecords(items)
        } catch (e: Exception) {
            // 缓存文件损坏时忽略旧缓存，绝不阻断正常连接
        }
    }

    @Synchronized
    private fun persistToDisk() {
        try {
            val arr = JSONArray()
            for (entry in core.exportRecords()) {
                arr.put(
                    JSONObject()
                        .put("commandId", entry.commandId)
                        .put("ok", entry.result.ok)
                        .put("detail", entry.result.detail.take(300))
                        .put("executionStatus", entry.result.executionStatus)
                        .put("errorCode", entry.result.errorCode ?: JSONObject.NULL)
                        .put("savedWallMs", entry.savedWallMs)
                )
            }
            val f = cacheFile
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, f.name + ".tmp")
            tmp.writeText(arr.toString(), Charsets.UTF_8)
            // Android/Linux rename(2) 原子替换目标文件
            tmp.renameTo(f)
        } catch (e: Exception) {
            // 持久化失败不影响内存去重，也不影响 ACK 回传
        }
    }
}
