package com.phonefloat.remote

import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.SystemClock
import android.provider.Settings

/**
 * MediaSessionManager 真实 Android 适配层（M1，AP-5c）：
 *  - 使用系统 MediaSessionManager.getActiveSessions(componentName) 枚举活跃媒体会话；
 *  - 通过 MediaController.transportControls 投递播放/暂停/上一首/下一首/seekTo；
 *  - 把框架对象包装为纯逻辑 MediaSessionHandle，交给 MediaSessionEngine 做权限/选择/能力位/seek 判定；
 *  - 只读取包名、PlaybackState 状态/位置/速度/动作位与媒体时长数字，不读取通知内容、不读歌名正文；
 *  - 绝不调用 AccessibilityService 或媒体键注入做降级。
 */
class MediaSessionController(private val context: Context) : MediaSessionBackend {

    private val componentName: ComponentName = ComponentName(context, MediaSessionListenerService::class.java)
    private val manager: MediaSessionManager? by lazy {
        context.getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager
    }
    private val engine = MediaSessionEngine(this)

    fun execute(action: String, seconds: Int = 15, packageName: String? = null): MediaEngineResult {
        return engine.execute(action, seconds, packageName)
    }

    override fun isAuthorized(): Boolean {
        val enabled = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: return false
        if (enabled.isBlank()) return false
        return enabled.split(':').any { entry ->
            val cn = ComponentName.unflattenFromString(entry)
            cn != null && cn.packageName == componentName.packageName && cn.className == componentName.className
        }
    }

    override fun listActiveSessions(): List<MediaSessionHandle> {
        val mgr = manager ?: return emptyList()
        val active: List<MediaController> = mgr.getActiveSessions(componentName)
        return active.map { controller -> AndroidMediaSessionHandle(controller) }
    }

    private class AndroidMediaSessionHandle(
        private val controller: MediaController
    ) : MediaSessionHandle {

        override val descriptor: MediaSessionDescriptor
            get() = readDescriptor()

        private fun readDescriptor(): MediaSessionDescriptor {
            val pkg = controller.packageName ?: ""
            val pb: PlaybackState? = controller.playbackState
            val isPlaying = pb?.state == PlaybackState.STATE_PLAYING

            val basePos = pb?.position ?: 0L
            val position = if (pb != null && pb.state == PlaybackState.STATE_PLAYING && pb.lastPositionUpdateTime > 0L) {
                val elapsed = (SystemClock.elapsedRealtime() - pb.lastPositionUpdateTime).coerceAtLeast(0L)
                (basePos + (elapsed * pb.playbackSpeed).toLong()).coerceAtLeast(0L)
            } else {
                basePos.coerceAtLeast(0L)
            }
            val duration = (controller.metadata?.getLong(MediaMetadata.METADATA_KEY_DURATION) ?: 0L).coerceAtLeast(0L)

            return MediaSessionDescriptor(
                packageName = pkg,
                isPlaying = isPlaying,
                positionMs = position,
                durationMs = duration,
                supportedActions = supportedFromPlaybackState(pb)
            )
        }

        private fun supportedFromPlaybackState(pb: PlaybackState?): Set<String> {
            if (pb == null) return MEDIA_SESSION_SUPPORTED_ACTIONS
            val actions = pb.actions
            val out = mutableSetOf<String>()
            if ((actions and PlaybackState.ACTION_PLAY_PAUSE) != 0L ||
                (actions and PlaybackState.ACTION_PLAY) != 0L ||
                (actions and PlaybackState.ACTION_PAUSE) != 0L
            ) {
                out.add(MEDIA_ACTION_PLAY_PAUSE)
            }
            if ((actions and PlaybackState.ACTION_SKIP_TO_NEXT) != 0L) out.add(MEDIA_ACTION_NEXT)
            if ((actions and PlaybackState.ACTION_SKIP_TO_PREVIOUS) != 0L) out.add(MEDIA_ACTION_PREVIOUS)
            if ((actions and PlaybackState.ACTION_SEEK_TO) != 0L) {
                out.add(MEDIA_ACTION_SEEK_FORWARD)
                out.add(MEDIA_ACTION_SEEK_BACKWARD)
            }
            return out
        }

        override fun play() { controller.transportControls.play() }
        override fun pause() { controller.transportControls.pause() }
        override fun skipToNext() { controller.transportControls.skipToNext() }
        override fun skipToPrevious() { controller.transportControls.skipToPrevious() }
        override fun seekTo(positionMs: Long) { controller.transportControls.seekTo(positionMs) }
    }
}
