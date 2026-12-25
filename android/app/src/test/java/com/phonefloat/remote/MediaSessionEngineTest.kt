package com.phonefloat.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * MediaSessionEngine 纯逻辑 JVM 单元测试（不依赖模拟器与真机）。
 * 注意：这里验证的是 M1 权限/会话选择/能力位/seek 决策逻辑，不代表真机媒体 App 已验证通过。
 */
class MediaSessionEngineTest {

    private class FakeHandle(
        override val descriptor: MediaSessionDescriptor,
        val throwOnCall: Boolean = false
    ) : MediaSessionHandle {
        var playCalls = 0; private set
        var pauseCalls = 0; private set
        var nextCalls = 0; private set
        var prevCalls = 0; private set
        val seekTargets = mutableListOf<Long>()
        val totalCalls: Int get() = playCalls + pauseCalls + nextCalls + prevCalls + seekTargets.size

        private fun guard() { if (throwOnCall) throw IllegalStateException("transport broken") }

        override fun play() { guard(); playCalls++ }
        override fun pause() { guard(); pauseCalls++ }
        override fun skipToNext() { guard(); nextCalls++ }
        override fun skipToPrevious() { guard(); prevCalls++ }
        override fun seekTo(positionMs: Long) { guard(); seekTargets.add(positionMs) }
    }

    private class FakeBackend(
        var authorized: Boolean,
        var handles: List<MediaSessionHandle> = emptyList(),
        val throwSecurityOnList: Boolean = false
    ) : MediaSessionBackend {
        override fun isAuthorized(): Boolean = authorized
        override fun listActiveSessions(): List<MediaSessionHandle> {
            if (throwSecurityOnList) throw SecurityException("notification access not granted")
            return handles
        }
    }

    private fun musicDesc(pkg: String = "com.music.demo", playing: Boolean = false, pos: Long = 50_000L, dur: Long = 200_000L) =
        MediaSessionDescriptor(packageName = pkg, isPlaying = playing, positionMs = pos, durationMs = dur)

    @Test
    fun unauthorizedReturnsPermissionRequiredAndNeverCallsTransportOrClicks() {
        val h = FakeHandle(musicDesc(playing = true))
        val engine = MediaSessionEngine(FakeBackend(authorized = false, handles = listOf(h)))
        for (action in MEDIA_SESSION_SUPPORTED_ACTIONS) {
            val r = engine.execute(action)
            assertFalse(r.ok)
            assertEquals("FAILED", r.executionStatus)
            assertEquals("PERMISSION_REQUIRED", r.errorCode)
            assertTrue(r.detail.contains("通知使用权"))
        }
        assertEquals(0, h.totalCalls)
    }

    @Test
    fun securityExceptionFromManagerMappedToPermissionRequired() {
        val engine = MediaSessionEngine(FakeBackend(authorized = true, throwSecurityOnList = true))
        val r = engine.execute(MEDIA_ACTION_PLAY_PAUSE)
        assertFalse(r.ok)
        assertEquals("PERMISSION_REQUIRED", r.errorCode)
    }

    @Test
    fun authorizedButNoActiveSessionReturnsNoActiveSession() {
        val engine = MediaSessionEngine(FakeBackend(authorized = true, handles = emptyList()))
        val r = engine.execute(MEDIA_ACTION_PLAY_PAUSE)
        assertFalse(r.ok)
        assertEquals("NO_ACTIVE_SESSION", r.errorCode)
        assertEquals("FAILED", r.executionStatus)
    }

    @Test
    fun preferredPackageWithNoMatchingSessionReturnsNoActiveSession() {
        val h = FakeHandle(musicDesc(pkg = "com.music.demo"))
        val engine = MediaSessionEngine(FakeBackend(authorized = true, handles = listOf(h)))
        val r = engine.execute(MEDIA_ACTION_NEXT, preferredPackage = "com.spotify.absent")
        assertFalse(r.ok)
        assertEquals("NO_ACTIVE_SESSION", r.errorCode)
        assertTrue(r.detail.contains("com.spotify.absent"))
        assertEquals(0, h.totalCalls)
    }

    @Test
    fun singleSessionPlayPauseIsStateAwareRatherThanBlindToggle() {
        val playingH = FakeHandle(musicDesc(playing = true))
        val pausedH = FakeHandle(musicDesc(playing = false))
        MediaSessionEngine(FakeBackend(true, listOf(playingH))).execute(MEDIA_ACTION_PLAY_PAUSE)
        MediaSessionEngine(FakeBackend(true, listOf(pausedH))).execute(MEDIA_ACTION_PLAY_PAUSE)
        assertEquals(1, playingH.pauseCalls)
        assertEquals(0, playingH.playCalls)
        assertEquals(1, pausedH.playCalls)
        assertEquals(0, pausedH.pauseCalls)
    }

    @Test
    fun nextAndPreviousCallCorrectTransportMethods() {
        val h = FakeHandle(musicDesc())
        val engine = MediaSessionEngine(FakeBackend(true, listOf(h)))
        val rNext = engine.execute(MEDIA_ACTION_NEXT)
        val rPrev = engine.execute(MEDIA_ACTION_PREVIOUS)
        assertTrue(rNext.ok)
        assertTrue(rPrev.ok)
        assertEquals("EXECUTED", rNext.executionStatus)
        assertNull(rNext.errorCode)
        assertEquals(1, h.nextCalls)
        assertEquals(1, h.prevCalls)
        assertEquals(0, h.playCalls + h.pauseCalls + h.seekTargets.size)
    }

    @Test
    fun multipleSessionsWithExactlyOnePlayingSelectsThatOne() {
        val paused1 = FakeHandle(musicDesc(pkg = "com.a", playing = false))
        val paused2 = FakeHandle(musicDesc(pkg = "com.b", playing = false))
        val playing = FakeHandle(musicDesc(pkg = "com.c", playing = true))
        val engine = MediaSessionEngine(FakeBackend(true, listOf(paused1, playing, paused2)))
        val r = engine.execute(MEDIA_ACTION_PLAY_PAUSE)
        assertTrue(r.ok)
        assertEquals(1, playing.pauseCalls)
        assertEquals(0, paused1.totalCalls)
        assertEquals(0, paused2.totalCalls)
    }

    @Test
    fun ambiguousMultipleSessionsWithoutPreferredPackageRefuseBlindSelection() {
        val allPausedA = FakeHandle(musicDesc(pkg = "com.a", playing = false))
        val allPausedB = FakeHandle(musicDesc(pkg = "com.b", playing = false))
        val e1 = MediaSessionEngine(FakeBackend(true, listOf(allPausedA, allPausedB)))
        val r1 = e1.execute(MEDIA_ACTION_PLAY_PAUSE)

        val playingA = FakeHandle(musicDesc(pkg = "com.a", playing = true))
        val playingB = FakeHandle(musicDesc(pkg = "com.b", playing = true))
        val e2 = MediaSessionEngine(FakeBackend(true, listOf(playingA, playingB)))
        val r2 = e2.execute(MEDIA_ACTION_NEXT)

        assertFalse(r1.ok)
        assertEquals("AMBIGUOUS_SESSION", r1.errorCode)
        assertFalse(r2.ok)
        assertEquals("AMBIGUOUS_SESSION", r2.errorCode)
        assertEquals(0, allPausedA.totalCalls + allPausedB.totalCalls + playingA.totalCalls + playingB.totalCalls)
    }

    @Test
    fun preferredPackageResolvesAmbiguityAndIgnoresOtherApps() {
        val music = FakeHandle(musicDesc(pkg = "com.music.app", playing = true))
        val podcast = FakeHandle(musicDesc(pkg = "com.podcast.app", playing = true))
        val engine = MediaSessionEngine(FakeBackend(true, listOf(music, podcast)))
        val r = engine.execute(MEDIA_ACTION_PLAY_PAUSE, preferredPackage = "com.podcast.app")
        assertTrue(r.ok)
        assertEquals(1, podcast.pauseCalls)
        assertEquals(0, music.totalCalls)
    }

    @Test
    fun seekForwardAndBackwardComputeExactAndClampedPositions() {
        val h1 = FakeHandle(musicDesc(pos = 100_000L, dur = 300_000L))
        val engine1 = MediaSessionEngine(FakeBackend(true, listOf(h1)))
        assertTrue(engine1.execute(MEDIA_ACTION_SEEK_FORWARD, seconds = 15).ok)
        assertTrue(engine1.execute(MEDIA_ACTION_SEEK_BACKWARD, seconds = 30).ok)
        assertEquals(listOf(115_000L, 70_000L), h1.seekTargets)

        // 快退到下限 0 不变成负数；快进超时长被钳到 durationMs；未知秒数回退默认 15s
        val h2 = FakeHandle(musicDesc(pos = 8_000L, dur = 110_000L))
        val engine2 = MediaSessionEngine(FakeBackend(true, listOf(h2)))
        engine2.execute(MEDIA_ACTION_SEEK_BACKWARD, seconds = 15)
        val h2b = FakeHandle(musicDesc(pos = 105_000L, dur = 110_000L))
        val engine2b = MediaSessionEngine(FakeBackend(true, listOf(h2b)))
        engine2b.execute(MEDIA_ACTION_SEEK_FORWARD, seconds = 30)
        engine2b.execute(MEDIA_ACTION_SEEK_FORWARD, seconds = 999) // 非法秒数 → 默认 15s（110s + 15s 超上限钳到 110s）
        assertEquals(listOf(0L), h2.seekTargets)
        assertEquals(listOf(110_000L, 110_000L), h2b.seekTargets)
    }

    @Test
    fun seekWithUnknownDurationDoesNotClampToZero() {
        val h = FakeHandle(musicDesc(pos = 20_000L, dur = 0L))
        val engine = MediaSessionEngine(FakeBackend(true, listOf(h)))
        assertTrue(engine.execute(MEDIA_ACTION_SEEK_FORWARD, seconds = 15).ok)
        assertEquals(listOf(35_000L), h.seekTargets)
    }

    @Test
    fun unknownMediaActionReturnsUnsupportedWithoutCallingAnything() {
        val h = FakeHandle(musicDesc())
        val engine = MediaSessionEngine(FakeBackend(true, listOf(h)))
        val r = engine.execute("MEDIA_TOGGLE_HYPERSPEED")
        assertFalse(r.ok)
        assertEquals("UNSUPPORTED", r.errorCode)
        assertEquals(0, h.totalCalls)
    }

    @Test
    fun sessionSpecificUnsupportedCapabilityReturnsUnsupportedWithoutFallback() {
        // 某些电台/直播会话不支持 seekTo，某些场景不支持 skipToNext
        val noSeekDesc = musicDesc(pkg = "com.radio.live").copy(supportedActions = setOf(MEDIA_ACTION_PLAY_PAUSE))
        val h1 = FakeHandle(noSeekDesc)
        val r1 = MediaSessionEngine(FakeBackend(true, listOf(h1))).execute(MEDIA_ACTION_SEEK_FORWARD)
        assertFalse(r1.ok)
        assertEquals("UNSUPPORTED", r1.errorCode)
        assertEquals("FAILED", r1.executionStatus)
        assertEquals(0, h1.seekTargets.size)
        assertEquals(0, h1.totalCalls)

        val noNextDesc = musicDesc().copy(supportedActions = setOf(MEDIA_ACTION_PLAY_PAUSE))
        val h2 = FakeHandle(noNextDesc)
        val r2 = MediaSessionEngine(FakeBackend(true, listOf(h2))).execute(MEDIA_ACTION_NEXT)
        assertFalse(r2.ok)
        assertEquals("UNSUPPORTED", r2.errorCode)
        assertEquals(0, h2.nextCalls)
    }

    @Test
    fun transportExceptionReturnsUnknownNotFakeSuccess() {
        val h = FakeHandle(musicDesc(), throwOnCall = true)
        val r = MediaSessionEngine(FakeBackend(true, listOf(h))).execute(MEDIA_ACTION_PLAY_PAUSE)
        assertFalse(r.ok)
        assertEquals("UNKNOWN", r.executionStatus)
        assertEquals("MEDIA_SESSION_ERROR", r.errorCode)
    }

    @Test
    fun companionPureHelpersAreDeterministic() {
        assertEquals(15, MediaSessionEngine.normalizeSeekSeconds(999))
        assertEquals(30, MediaSessionEngine.normalizeSeekSeconds(30))
        assertEquals(0L, MediaSessionEngine.computeSeekTarget(500L, 10_000L, -10_000L))
        assertEquals(10_000L, MediaSessionEngine.computeSeekTarget(9_000L, 10_000L, 50_000L))
    }
}
