package com.campusstream.android.media

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoStreamHelperTest {

    @Test
    fun extractsH264SpsAndPpsFromAnnexBKeyframe() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val sc3 = byteArrayOf(0x00, 0x00, 0x01)
        val sps = byteArrayOf(0x67, 0x64, 0x00, 0x2A, 0xAC.toByte())
        val pps = byteArrayOf(0x68, 0xEE.toByte(), 0x3C, 0x80.toByte())
        val idr = byteArrayOf(0x65, 0x88.toByte(), 0x84.toByte(), 0x21)

        val au = sc4 + sps + sc3 + pps + sc4 + idr
        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(au, isHevc = false)

        assertNotNull(csd0)
        assertNotNull(csd1)
        assertArrayEquals(sc4 + sps, csd0)
        assertArrayEquals(sc4 + pps, csd1)
    }

    @Test
    fun extractsHevcVpsSpsPpsCombinedInCsd0() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val vps = byteArrayOf((32 shl 1).toByte(), 0x01, 0x0C)
        val sps = byteArrayOf((33 shl 1).toByte(), 0x01, 0x01)
        val pps = byteArrayOf((34 shl 1).toByte(), 0x01, 0xC0.toByte())
        val idr = byteArrayOf((19 shl 1).toByte(), 0x01, 0x55)

        val au = sc4 + pps + sc4 + vps + sc4 + sps + sc4 + idr
        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(au, isHevc = true)

        assertNotNull(csd0)
        assertNull(csd1)
        // Normalized VPS -> SPS -> PPS order
        assertArrayEquals(sc4 + vps + sc4 + sps + sc4 + pps, csd0)
    }

    @Test
    fun continuityGuardDropsOrphanDeltasAndHealsOnNextKeyframe() {
        val guard = FrameContinuityGuard()

        // Delta arriving before first keyframe must be rejected with newDiscontinuity = false
        assertEquals(
            AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = false),
            guard.accept(seq = 1L, isKeyframe = false),
        )
        assertTrue(guard.waitingForKeyframe)
        assertEquals(0L, guard.discontinuityCount)

        // Keyframe initializes GOP, sequential deltas proceed cleanly
        assertEquals(
            AcceptResult(ContinuityDecision.ACCEPT_KEYFRAME, newDiscontinuity = false),
            guard.accept(seq = 10L, isKeyframe = true),
        )
        assertFalse(guard.waitingForKeyframe)
        assertEquals(
            AcceptResult(ContinuityDecision.ACCEPT_DELTA, newDiscontinuity = false),
            guard.accept(seq = 11L, isKeyframe = false),
        )
        assertEquals(
            AcceptResult(ContinuityDecision.ACCEPT_DELTA, newDiscontinuity = false),
            guard.accept(seq = 12L, isKeyframe = false),
        )

        // Frame 13 missing -> Frame 14 fires newDiscontinuity = true ONCE; Frame 15 does NOT
        assertEquals(
            AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = true),
            guard.accept(seq = 14L, isKeyframe = false),
        )
        assertTrue(guard.waitingForKeyframe)
        assertEquals(1L, guard.discontinuityCount)

        assertEquals(
            AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = false),
            guard.accept(seq = 15L, isKeyframe = false),
        )
        assertEquals(1L, guard.discontinuityCount)

        // Fresh keyframe Frame 16 heals GOP cleanly
        assertEquals(
            AcceptResult(ContinuityDecision.ACCEPT_KEYFRAME, newDiscontinuity = false),
            guard.accept(seq = 16L, isKeyframe = true),
        )
        assertFalse(guard.waitingForKeyframe)
        assertEquals(
            AcceptResult(ContinuityDecision.ACCEPT_DELTA, newDiscontinuity = false),
            guard.accept(seq = 17L, isKeyframe = false),
        )
    }

    @Test
    fun waitingDeltasAcross650FramesNeverTriggerFalseDiscontinuity() {
        val guard = FrameContinuityGuard()
        var discontinuityCallbacks = 0

        // Simulate 650 waiting deltas arriving while decoder is unconfigured / waiting for IDR
        for (seq in 1L..650L) {
            val res = guard.accept(seq = seq, isKeyframe = false)
            assertEquals(ContinuityDecision.DROP_NEED_IDR, res.decision)
            if (res.newDiscontinuity) discontinuityCallbacks++
        }
        assertEquals(0, discontinuityCallbacks)
        assertEquals(0L, guard.discontinuityCount)
        assertTrue(guard.waitingForKeyframe)

        // Now establish a live stream, then inject a real gap followed by 600 more waiting deltas
        assertEquals(ContinuityDecision.ACCEPT_KEYFRAME, guard.accept(1000L, isKeyframe = true).decision)
        assertEquals(ContinuityDecision.ACCEPT_DELTA, guard.accept(1001L, isKeyframe = false).decision)

        // Real mid-stream gap (1002 missing -> 1003 arrives): MUST fire exactly ONCE
        val gapRes = guard.accept(1003L, isKeyframe = false)
        assertEquals(AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = true), gapRes)
        if (gapRes.newDiscontinuity) discontinuityCallbacks++

        for (seq in 1004L..1604L) {
            val res = guard.accept(seq = seq, isKeyframe = false)
            assertEquals(ContinuityDecision.DROP_NEED_IDR, res.decision)
            assertFalse("Waiting delta seq=$seq must not fire newDiscontinuity", res.newDiscontinuity)
            if (res.newDiscontinuity) discontinuityCallbacks++
        }
        assertEquals(1, discontinuityCallbacks)
        assertEquals(1L, guard.discontinuityCount)
    }

    @Test
    fun localMarkBrokenDoesNotInflateNetworkDiscontinuityCount() {
        val guard = FrameContinuityGuard()
        assertEquals(ContinuityDecision.ACCEPT_KEYFRAME, guard.accept(100L, isKeyframe = true).decision)
        assertEquals(ContinuityDecision.ACCEPT_DELTA, guard.accept(101L, isKeyframe = false).decision)

        // Local surface swap / codec escalation calls markBroken() without counting network loss
        assertTrue(guard.markBroken())
        assertTrue(guard.waitingForKeyframe)
        assertEquals(0L, guard.discontinuityCount)

        // Subsequent deltas while waiting after local reset do not trigger network discontinuity
        val waiting = guard.accept(102L, isKeyframe = false)
        assertEquals(AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = false), waiting)
        assertEquals(0L, guard.discontinuityCount)
    }

    @Test
    fun ensureKeyframeHasCsdCachesAndPrependsH264SpsPps() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val sps = byteArrayOf(0x67, 0x64, 0x00, 0x2A, 0xAC.toByte())
        val pps = byteArrayOf(0x68, 0xEE.toByte(), 0x3C, 0x80.toByte())
        val idr1 = byteArrayOf(0x65, 0x11, 0x22, 0x33)
        val idr2 = byteArrayOf(0x65, 0x44, 0x55, 0x66)

        val cache = ParameterSetCache()
        val firstKeyframe = sc4 + sps + sc4 + pps + sc4 + idr1
        val out1 = VideoStreamHelper.ensureKeyframeHasCsd(firstKeyframe, isHevc = false, cache = cache)
        // Already contains SPS + PPS -> zero-copy original payload
        assertSame(firstKeyframe, out1)

        // Second keyframe omits SPS/PPS -> cached SPS+PPS must be prepended
        val bareIdr = sc4 + idr2
        val out2 = VideoStreamHelper.ensureKeyframeHasCsd(bareIdr, isHevc = false, cache = cache)
        assertArrayEquals(sc4 + sps + sc4 + pps + bareIdr, out2)

        val (csd0, csd1) = VideoStreamHelper.extractCsdBuffers(out2, isHevc = false)
        assertArrayEquals(sc4 + sps, csd0)
        assertArrayEquals(sc4 + pps, csd1)
    }

    @Test
    fun ensureKeyframeHasCsdCachesAndPrependsHevcVpsSpsPps() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val vps = byteArrayOf((32 shl 1).toByte(), 0x01, 0x0C)
        val sps = byteArrayOf((33 shl 1).toByte(), 0x01, 0x01)
        val pps = byteArrayOf((34 shl 1).toByte(), 0x01, 0xC0.toByte())
        val idr1 = byteArrayOf((19 shl 1).toByte(), 0x01, 0x55)
        val idr2 = byteArrayOf((20 shl 1).toByte(), 0x01, 0x77)

        val cache = ParameterSetCache()
        val firstKeyframe = sc4 + vps + sc4 + sps + sc4 + pps + sc4 + idr1
        val out1 = VideoStreamHelper.ensureKeyframeHasCsd(firstKeyframe, isHevc = true, cache = cache)
        assertSame(firstKeyframe, out1)

        val bareIdr = sc4 + idr2
        val out2 = VideoStreamHelper.ensureKeyframeHasCsd(bareIdr, isHevc = true, cache = cache)
        assertArrayEquals(sc4 + vps + sc4 + sps + sc4 + pps + bareIdr, out2)
    }

    @Test
    fun ensureKeyframeHasCsdPrependsOnlyMissingParameterSetsIndividually() {
        val sc4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val sps1 = byteArrayOf(0x67, 0x64, 0x00, 0x2A, 0xAC.toByte())
        val sps2 = byteArrayOf(0x67, 0x64, 0x00, 0x33, 0xAC.toByte())
        val pps1 = byteArrayOf(0x68, 0xEE.toByte(), 0x3C, 0x80.toByte())
        val idr = byteArrayOf(0x65, 0x11, 0x22, 0x33)

        val h264Cache = ParameterSetCache()
        h264Cache.ensureKeyframeHasCsd(sc4 + sps1 + sc4 + pps1 + sc4 + idr, isHevc = false)

        // Keyframe carries new SPS2 + IDR, missing PPS -> must prepend ONLY cached PPS1 (no duplicate SPS)
        val partialH264 = sc4 + sps2 + sc4 + idr
        val fixedH264 = h264Cache.ensureKeyframeHasCsd(partialH264, isHevc = false)
        assertArrayEquals(sc4 + pps1 + partialH264, fixedH264)
        assertEquals(1, VideoStreamHelper.splitAnnexBNals(fixedH264).count { (it[0].toInt() and 0x1F) == 7 })

        // HEVC: keyframe has VPS + PPS + IDR, missing SPS -> must prepend ONLY cached SPS
        val vps = byteArrayOf((32 shl 1).toByte(), 0x01, 0x0C)
        val hsps = byteArrayOf((33 shl 1).toByte(), 0x01, 0x01)
        val hpps = byteArrayOf((34 shl 1).toByte(), 0x01, 0xC0.toByte())
        val hidr = byteArrayOf((19 shl 1).toByte(), 0x01, 0x55)

        val hevcCache = ParameterSetCache()
        hevcCache.ensureKeyframeHasCsd(sc4 + vps + sc4 + hsps + sc4 + hpps + sc4 + hidr, isHevc = true)

        val partialHevc = sc4 + vps + sc4 + hpps + sc4 + hidr
        val fixedHevc = hevcCache.ensureKeyframeHasCsd(partialHevc, isHevc = true)
        assertArrayEquals(sc4 + hsps + partialHevc, fixedHevc)
        val hevcNals = VideoStreamHelper.splitAnnexBNals(fixedHevc)
        assertEquals(1, hevcNals.count { ((it[0].toInt() ushr 1) and 0x3F) == 32 })
        assertEquals(1, hevcNals.count { ((it[0].toInt() ushr 1) and 0x3F) == 33 })
        assertEquals(1, hevcNals.count { ((it[0].toInt() ushr 1) and 0x3F) == 34 })
    }
}
