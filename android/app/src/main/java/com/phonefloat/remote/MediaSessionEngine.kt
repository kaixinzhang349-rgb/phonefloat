package com.phonefloat.remote

/**
 * U3 媒体会话纯逻辑引擎（M1，零 android.* 与 org.json 依赖，可直接运行本地 JVM 单元测试）。
 *
 * 规则（AP-5c）：
 *  - 未授予通知使用权（MediaSession 枚举入口未授权）→ PERMISSION_REQUIRED，不调用任何传输控制回调；
 *  - 有权限但无活跃媒体会话（或指定 packageName 无匹配会话）→ NO_ACTIVE_SESSION；
 *  - 多个会话且未指定 packageName：仅在“恰好一个会话正在播放”时可唯一选择；否则返回 AMBIGUOUS_SESSION 拒绝盲选；
 *  - 目标媒体会话自身不支持该控制能力（PlaybackState.actions 位掩码不含对应项）→ UNSUPPORTED；
 *  - 不支持的动作 → UNSUPPORTED；
 *  - 绝不降级为无障碍点屏或媒体键模拟，绝不读取通知正文/标题；输入仅含包名、播放状态与位置/时长数字。
 */

const val MEDIA_ACTION_PLAY_PAUSE = "MEDIA_PLAY_PAUSE"
const val MEDIA_ACTION_NEXT = "MEDIA_NEXT"
const val MEDIA_ACTION_PREVIOUS = "MEDIA_PREVIOUS"
const val MEDIA_ACTION_SEEK_FORWARD = "MEDIA_SEEK_FORWARD"
const val MEDIA_ACTION_SEEK_BACKWARD = "MEDIA_SEEK_BACKWARD"

val MEDIA_SESSION_SUPPORTED_ACTIONS: Set<String> = setOf(
    MEDIA_ACTION_PLAY_PAUSE,
    MEDIA_ACTION_NEXT,
    MEDIA_ACTION_PREVIOUS,
    MEDIA_ACTION_SEEK_FORWARD,
    MEDIA_ACTION_SEEK_BACKWARD
)

private val ALLOWED_SEEK_SECONDS = setOf(10, 15, 30, 45, 60)

data class MediaSessionDescriptor(
    val packageName: String,
    val isPlaying: Boolean,
    val positionMs: Long,
    val durationMs: Long,
    val supportedActions: Set<String> = MEDIA_SESSION_SUPPORTED_ACTIONS
)

interface MediaSessionHandle {
    val descriptor: MediaSessionDescriptor
    fun play()
    fun pause()
    fun skipToNext()
    fun skipToPrevious()
    fun seekTo(positionMs: Long)
}

data class MediaEngineResult(
    val ok: Boolean,
    val detail: String,
    val executionStatus: String,
    val errorCode: String? = null
)

/** Android 框架边界的抽象：由 MediaSessionController（真实 MediaSessionManager 适配层）实现 */
interface MediaSessionBackend {
    fun isAuthorized(): Boolean
    fun listActiveSessions(): List<MediaSessionHandle>
}

class MediaSessionEngine(private val backend: MediaSessionBackend) {

    fun execute(action: String, seconds: Int = 15, preferredPackage: String? = null): MediaEngineResult {
        if (action !in MEDIA_SESSION_SUPPORTED_ACTIONS) {
            return MediaEngineResult(
                false,
                "不支持的媒体会话动作：$action（未执行任何点击或媒体键降级）",
                "FAILED",
                "UNSUPPORTED"
            )
        }

        val authorized = try {
            backend.isAuthorized()
        } catch (e: Exception) {
            false
        }
        if (!authorized) {
            return MediaEngineResult(
                false,
                "未开启通知使用权（媒体会话权限入口未授权），请在手机系统设置的「通知使用权」中开启 PhoneFloat 手机端；未执行任何操作，未降级点屏",
                "FAILED",
                "PERMISSION_REQUIRED"
            )
        }

        val handles: List<MediaSessionHandle> = try {
            backend.listActiveSessions()
        } catch (e: SecurityException) {
            return MediaEngineResult(
                false,
                "枚举媒体会话被系统拒绝（通知使用权权限已失效）：${e.message ?: "SecurityException"}",
                "FAILED",
                "PERMISSION_REQUIRED"
            )
        } catch (e: Exception) {
            return MediaEngineResult(
                false,
                "获取活跃媒体会话失败：${e.message ?: "unknown"}",
                "FAILED",
                "MEDIA_SESSION_ERROR"
            )
        }

        val pkgFilter = preferredPackage?.trim().orEmpty()
        val candidates = if (pkgFilter.isNotEmpty()) {
            handles.filter { it.descriptor.packageName == pkgFilter }
        } else {
            handles
        }

        if (candidates.isEmpty()) {
            val msg = if (pkgFilter.isNotEmpty()) {
                "未找到包名为 $pkgFilter 的活跃媒体会话（请确认目标媒体 App 正在运行并已开始过播放）"
            } else {
                "当前没有任何可控制的活跃媒体会话（请先打开音乐/播客 App 并开始播放）"
            }
            return MediaEngineResult(false, "$msg；未执行任何操作", "FAILED", "NO_ACTIVE_SESSION")
        }

        val target: MediaSessionHandle = when {
            candidates.size == 1 -> candidates[0]
            else -> {
                val playing = candidates.filter { it.descriptor.isPlaying }
                if (playing.size == 1) {
                    playing[0]
                } else {
                    val pkgs = candidates.joinToString(", ") { it.descriptor.packageName }
                    return MediaEngineResult(
                        false,
                        "存在 ${candidates.size} 个候选媒体会话（其中播放中 ${playing.size} 个），为避免误控其它 App 拒绝盲选；请通过 packageName 指定目标应用（候选：$pkgs）",
                        "FAILED",
                        "AMBIGUOUS_SESSION"
                    )
                }
            }
        }

        val desc = target.descriptor
        if (action !in desc.supportedActions) {
            return MediaEngineResult(
                false,
                "目标媒体会话（${desc.packageName}）不支持该控制能力（${action}），未执行任何替代点击或降级手势",
                "FAILED",
                "UNSUPPORTED"
            )
        }

        val chosenNote = if (candidates.size > 1) "（多会话中已选定 ${if (pkgFilter.isNotEmpty()) "指定包名" else "唯一播放中"}会话）" else ""

        return try {
            when (action) {
                MEDIA_ACTION_PLAY_PAUSE -> {
                    if (desc.isPlaying) target.pause() else target.play()
                    okDispatched(desc.packageName, "播放/暂停", chosenNote)
                }
                MEDIA_ACTION_NEXT -> {
                    target.skipToNext()
                    okDispatched(desc.packageName, "下一首/下一条", chosenNote)
                }
                MEDIA_ACTION_PREVIOUS -> {
                    target.skipToPrevious()
                    okDispatched(desc.packageName, "上一首/上一条", chosenNote)
                }
                MEDIA_ACTION_SEEK_FORWARD, MEDIA_ACTION_SEEK_BACKWARD -> {
                    val sec = normalizeSeekSeconds(seconds)
                    val sign = if (action == MEDIA_ACTION_SEEK_FORWARD) 1L else -1L
                    val targetPos = computeSeekTarget(desc.positionMs, desc.durationMs, sign * sec * 1000L)
                    target.seekTo(targetPos)
                    okDispatched(desc.packageName, "定位到 ${targetPos}ms（步长 ${sec}s）", chosenNote)
                }
                else -> MediaEngineResult(false, "未映射的媒体动作：$action", "FAILED", "UNSUPPORTED")
            }
        } catch (e: SecurityException) {
            MediaEngineResult(
                false,
                "投递媒体会话控制被系统拒绝（权限已被撤销）：${e.message ?: "SecurityException"}",
                "FAILED",
                "PERMISSION_REQUIRED"
            )
        } catch (e: Exception) {
            MediaEngineResult(
                false,
                "媒体会话传输控制调用异常：${e.message ?: "unknown"}（结果未知，未自动重试）",
                "UNKNOWN",
                "MEDIA_SESSION_ERROR"
            )
        }
    }

    companion object {
        fun normalizeSeekSeconds(seconds: Int): Int = if (ALLOWED_SEEK_SECONDS.contains(seconds)) seconds else 15

        fun computeSeekTarget(positionMs: Long, durationMs: Long, deltaMs: Long): Long {
            val raw = positionMs + deltaMs
            val nonNegative = if (raw < 0L) 0L else raw
            // durationMs <= 0 视为时长未知（如直播流），只钳制下限 0；已知时长时同时钳制上限 durationMs
            return if (durationMs > 0L && nonNegative > durationMs) durationMs else nonNegative
        }
    }

    private fun okDispatched(pkg: String, what: String, chosenNote: String): MediaEngineResult {
        return MediaEngineResult(
            true,
            "已向媒体会话（$pkg）投递$what$chosenNote（传输控制调用已异步发出，实际播放效果由媒体 App 决定）",
            "EXECUTED",
            null
        )
    }
}
