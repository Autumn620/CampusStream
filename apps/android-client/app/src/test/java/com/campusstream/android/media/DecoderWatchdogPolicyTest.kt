package com.campusstream.android.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DecoderWatchdogPolicyTest {

    private val avcMime = "video/avc"

    @Test
    fun deadCodecWithZeroInputBuffersEscalatesWithinFourSeconds() {
        val tracker = DecoderAttemptTracker()
        tracker.onStreamSignature("$avcMime:1920x1080")
        tracker.onAttemptStarted(
            codecName = "OMX.hisi.video.decoder.avc",
            tier = DecoderLadderTier.HW_STD,
            isSoftware = false,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = true,
            surfaceIsTexture = false,
        )

        // 0 input buffers yielded at 2.5s and 3.9s -> still NONE (next delay aims at 4.0s)
        assertEquals(WatchdogAction.NONE, tracker.evaluateWatchdog(nowMs = 3_500L))
        assertEquals(1_500L, tracker.nextWatchdogDelayMs(nowMs = 3_500L))
        assertEquals(WatchdogAction.NONE, tracker.evaluateWatchdog(nowMs = 4_999L))

        // At exactly 4.0s with 0 queued packets and 0 decoded frames -> ESCALATE_CODEC
        assertEquals(WatchdogAction.ESCALATE_CODEC, tracker.evaluateWatchdog(nowMs = 5_000L))
        val badKey = tracker.recordStall("zero_decode_4s", blacklistActiveAttempt = true)
        assertEquals(DecoderAttemptKey("OMX.hisi.video.decoder.avc", DecoderLadderTier.HW_STD), badKey)
        assertTrue(badKey in tracker.sessionBlacklistedAttempts)
    }

    @Test
    fun smallFourBufferPoolWithZeroOutputEscalatesAtHardTimeout() {
        val tracker = DecoderAttemptTracker()
        tracker.onAttemptStarted(
            codecName = "c2.droi.avc.decoder",
            tier = DecoderLadderTier.HW_STD,
            isSoftware = false,
            mime = avcMime,
            startedAtMs = 10_000L,
            frameRenderedListenerRegistered = true,
            surfaceIsTexture = false,
        )
        // Small 4-buffer pool fills up (< 15 queued packets) and never produces output
        repeat(4) { tracker.onPacketQueued() }

        assertEquals(WatchdogAction.NONE, tracker.evaluateWatchdog(nowMs = 12_500L))
        assertEquals(WatchdogAction.ESCALATE_CODEC, tracker.evaluateWatchdog(nowMs = 14_000L))
    }

    @Test
    fun flushExceptionsIncrementErrorsAndBlacklistAfterThreeInFiveSeconds() {
        val tracker = DecoderAttemptTracker()
        val key = DecoderAttemptKey("OMX.hisi.video.decoder.avc", DecoderLadderTier.HW_STD)
        tracker.onAttemptStarted(
            codecName = key.codecName,
            tier = key.tier,
            isSoftware = false,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = true,
            surfaceIsTexture = false,
        )

        assertNull(tracker.recordAttemptError(nowMs = 1_100L, errorSummary = "flush: IllegalStateException"))
        assertNull(tracker.recordAttemptError(nowMs = 2_000L, errorSummary = "flushAndRestart: CodecException"))
        assertEquals(2, tracker.totalDecoderErrors)
        assertFalse(key in tracker.sessionBlacklistedAttempts)

        val blacklisted = tracker.recordAttemptError(nowMs = 3_000L, errorSummary = "flush: IllegalStateException")
        assertEquals(key, blacklisted)
        assertEquals(3, tracker.totalDecoderErrors)
        assertTrue(key in tracker.sessionBlacklistedAttempts)
    }

    @Test
    fun releasesWithoutConfirmedRenderCallbacksTriggerRendererFallbackAndBlockDecoderSucceeded() {
        val tracker = DecoderAttemptTracker()
        tracker.onAttemptStarted(
            codecName = "OMX.hisi.video.decoder.avc",
            tier = DecoderLadderTier.HW_STD,
            isSoftware = false,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = true,
            surfaceIsTexture = false,
        )

        // 20 frames queued, decoded, and released with render=true (including via VSync fallback),
        // yet OnFrameRenderedListener / notifySurfaceFrameDrawn NEVER fires (SurfaceView HWC black).
        var succeededCount = 0
        repeat(20) {
            tracker.onPacketQueued()
            tracker.onFrameDecoded()
            if (tracker.onReleasedToSurface()) succeededCount++
        }

        assertEquals(0, succeededCount)
        assertFalse(tracker.attemptSucceededEmitted)
        assertEquals(20L, tracker.attemptReleasedToSurfaceFrames)
        assertEquals(0L, tracker.effectiveAttemptRenderedFrames)
        assertEquals(WatchdogAction.SUGGEST_RENDERER_FALLBACK, tracker.evaluateWatchdog(nowMs = 3_600L))

        // Once a genuine render callback arrives (OnFrameRenderedListener or notifySurfaceFrameDrawn),
        // onDecoderSucceeded fires exactly ONCE and the watchdog reports HEALTHY.
        assertTrue(tracker.onConfirmedSurfaceRender())
        assertFalse(tracker.onConfirmedSurfaceRender())
        assertTrue(tracker.attemptSucceededEmitted)
        assertEquals(WatchdogAction.HEALTHY, tracker.evaluateWatchdog(nowMs = 3_700L))
    }

    @Test
    fun textureModeRequiresConfirmedRenderEvenIfFrameRenderedListenerRegistrationFailed() {
        val tracker = DecoderAttemptTracker()
        tracker.onAttemptStarted(
            codecName = "c2.android.avc.decoder",
            tier = DecoderLadderTier.SW_STD,
            isSoftware = true,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = false,
            surfaceIsTexture = true,
        )

        repeat(16) {
            tracker.onPacketQueued()
            tracker.onFrameDecoded()
            assertFalse(tracker.onReleasedToSurface())
        }
        assertEquals(WatchdogAction.SUGGEST_RENDERER_FALLBACK, tracker.evaluateWatchdog(nowMs = 3_600L))
        assertTrue(tracker.onConfirmedSurfaceRender())
        assertEquals(WatchdogAction.HEALTHY, tracker.evaluateWatchdog(nowMs = 3_700L))
    }

    @Test
    fun surfaceModeFallsBackToReleaseCountOnlyWhenListenerRegistrationFailed() {
        val tracker = DecoderAttemptTracker()
        tracker.onAttemptStarted(
            codecName = "OMX.hisi.video.decoder.avc",
            tier = DecoderLadderTier.HW_STD,
            isSoftware = false,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = false,
            surfaceIsTexture = false,
        )
        tracker.onPacketQueued()
        tracker.onFrameDecoded()
        assertTrue(tracker.onReleasedToSurface())
        assertEquals(1L, tracker.effectiveAttemptRenderedFrames)
        assertFalse(tracker.onReleasedToSurface())
        assertEquals(2L, tracker.effectiveAttemptRenderedFrames)
    }

    @Test
    fun streamSignatureChangeClearsSessionBlacklistAfterSizeDowngrade() {
        val candidates = listOf(
            CodecCandidate("OMX.hisi.video.decoder.avc", avcMime, isSoftware = false),
            CodecCandidate("c2.android.avc.decoder", avcMime, isSoftware = true),
        )
        val tracker = DecoderAttemptTracker()
        assertTrue(tracker.onStreamSignature("$avcMime:2560x1600"))

        // Exhaust every entry at 2560x1600
        val highResPlan = VideoCodecSelector.buildLadderPlan(candidates, avcMime, skipLowLatency = true)
        assertTrue(highResPlan.isNotEmpty())
        for (entry in highResPlan) {
            tracker.recordConfigureFailure(entry.attemptKey, "size_failed")
        }
        val exhaustedPlan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = avcMime,
            blacklistedAttempts = tracker.sessionBlacklistedAttempts,
            skipLowLatency = true,
        )
        assertTrue(exhaustedPlan.isEmpty())

        // Host downgrades to 1920x1080 -> streamSignature change clears session blacklist
        assertTrue(tracker.onStreamSignature("$avcMime:1920x1080"))
        assertTrue(tracker.sessionBlacklistedAttempts.isEmpty())
        val recoveredPlan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = avcMime,
            blacklistedAttempts = tracker.sessionBlacklistedAttempts,
            skipLowLatency = true,
        )
        assertFalse(recoveredPlan.isEmpty())
        assertEquals(DecoderLadderTier.HW_STD, recoveredPlan[0].tier)
    }

    @Test
    fun undersizedInputBufferRoutesToErrorAndEscalatesWithoutInfiniteLoop() {
        val candidates = listOf(
            CodecCandidate("OMX.hisi.video.decoder.avc", avcMime, isSoftware = false),
            CodecCandidate("c2.android.avc.decoder", avcMime, isSoftware = true),
        )
        val tracker = DecoderAttemptTracker()
        tracker.onStreamSignature("$avcMime:1920x1080")

        val initialPlan = VideoCodecSelector.buildLadderPlan(candidates, avcMime, skipLowLatency = true)
        val firstEntry = initialPlan[0]
        tracker.onAttemptStarted(
            codecName = firstEntry.candidate.name,
            tier = firstEntry.tier,
            isSoftware = firstEntry.candidate.isSoftware,
            mime = avcMime,
            startedAtMs = 1_000L,
            frameRenderedListenerRegistered = true,
            surfaceIsTexture = false,
        )

        // 3 undersized input errors within 5s blacklist the rung so ladder advances cleanly
        assertNull(tracker.recordAttemptError(1_100L, "input_buffer_too_small(65536<240000)"))
        assertNull(tracker.recordAttemptError(1_500L, "input_buffer_too_small(65536<240000)"))
        val blacklisted = tracker.recordAttemptError(2_000L, "input_buffer_too_small(65536<240000)")
        assertNotNull(blacklisted)
        assertEquals(firstEntry.attemptKey, blacklisted)

        val nextPlan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = avcMime,
            blacklistedAttempts = tracker.sessionBlacklistedAttempts,
            skipLowLatency = true,
        )
        assertTrue(nextPlan.isNotEmpty())
        assertFalse(nextPlan[0].attemptKey == firstEntry.attemptKey)
        assertEquals(DecoderLadderTier.HW_INLINE, nextPlan[0].tier)
    }
}
