package com.campusstream.android.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoCodecSelectorTest {

    private val avcMime = "video/avc"
    private val hevcMime = "video/hevc"

    @Test
    fun classifiesSoftwareAndHardwareCodecNamesAccurately() {
        assertTrue(VideoCodecSelector.isSoftwareCodecName("c2.android.avc.decoder"))
        assertTrue(VideoCodecSelector.isSoftwareCodecName("OMX.google.h264.decoder"))
        assertTrue(VideoCodecSelector.isSoftwareCodecName("c2.android.hevc.decoder"))
        assertTrue(VideoCodecSelector.isSoftwareCodecName("OMX.custom.avc.decoder", isSoftwareOnlyFlag = true))
        assertTrue(VideoCodecSelector.isSoftwareCodecName("OMX.custom.avc.decoder", isHardwareAcceleratedFlag = false))

        assertFalse(VideoCodecSelector.isSoftwareCodecName("c2.qti.avc.decoder", isSoftwareOnlyFlag = false, isHardwareAcceleratedFlag = true))
        assertFalse(VideoCodecSelector.isSoftwareCodecName("OMX.hisi.video.decoder.avc"))
        assertFalse(VideoCodecSelector.isSoftwareCodecName("c2.mtk.avc.decoder"))
        assertFalse(VideoCodecSelector.isSoftwareCodecName("c2.exynos.h264.decoder"))
    }

    @Test
    fun matchesVendorLowLatencyKeysStrictlyByCodecPrefix() {
        val qti = VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.qti.avc.decoder")
        assertEquals(mapOf("vendor.qti-ext-dec-low-latency.enable" to 1), qti)

        val qcom = VideoCodecSelector.vendorLowLatencyKeysForCodec("OMX.qcom.video.decoder.avc")
        assertEquals(mapOf("vendor.qti-ext-dec-low-latency.enable" to 1), qcom)

        val hisi = VideoCodecSelector.vendorLowLatencyKeysForCodec("OMX.hisi.video.decoder.avc")
        assertEquals(mapOf("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req" to 1), hisi)

        val kirin = VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.kirin.hevc.decoder")
        assertEquals(mapOf("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req" to 1), kirin)

        val mtk = VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.mtk.avc.decoder")
        assertEquals(mapOf("vendor.mtk-ext-dec-low-latency.enable" to 1), mtk)

        val exynos = VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.exynos.h264.decoder")
        assertEquals(mapOf("vendor.sec-ext-dec-low-latency.enable" to 1), exynos)

        // Unknown vendor or software codecs must NEVER receive vendor low-latency keys
        assertTrue(VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.android.avc.decoder").isEmpty())
        assertTrue(VideoCodecSelector.vendorLowLatencyKeysForCodec("OMX.google.h264.decoder").isEmpty())
        assertTrue(VideoCodecSelector.vendorLowLatencyKeysForCodec("c2.unknown.avc.decoder").isEmpty())
    }

    @Test
    fun ranksHardwareBeforeSoftwareAndFiltersUnsupportedSizeAndBlacklist() {
        val candidates = listOf(
            CodecCandidate("OMX.google.h264.decoder", avcMime, isSoftware = true, sizeSupported = true, sizeAndRateSupported = true),
            CodecCandidate("c2.android.avc.decoder", avcMime, isSoftware = true, sizeSupported = true, sizeAndRateSupported = true),
            CodecCandidate("c2.qti.avc.decoder", avcMime, isSoftware = false, supportsLowLatency = true, sizeSupported = true, sizeAndRateSupported = true),
            CodecCandidate("OMX.qcom.video.decoder.avc", avcMime, isSoftware = false, supportsLowLatency = false, sizeSupported = true, sizeAndRateSupported = false),
            CodecCandidate("c2.tiny.avc.decoder", avcMime, isSoftware = false, sizeSupported = false, sizeAndRateSupported = false),
            CodecCandidate("c2.qti.hevc.decoder", hevcMime, isSoftware = false, sizeSupported = true, sizeAndRateSupported = true),
            CodecCandidate("c2.bad.avc.decoder", avcMime, isSoftware = false, sizeSupported = true, sizeAndRateSupported = true),
        )

        val ranked = VideoCodecSelector.rankCandidates(
            candidates = candidates,
            mime = avcMime,
            blacklistedCodecs = setOf("c2.bad.avc.decoder"),
        )
        assertEquals(
            listOf(
                "c2.qti.avc.decoder",
                "OMX.qcom.video.decoder.avc",
                "c2.android.avc.decoder",
                "OMX.google.h264.decoder",
            ),
            ranked.map { it.name },
        )
    }

    @Test
    fun buildLadderPlanRespectsContainerSkipLowLatencyAndPositiveCache() {
        val candidates = listOf(
            CodecCandidate("OMX.hisi.video.decoder.avc", avcMime, isSoftware = false, supportsLowLatency = true),
            CodecCandidate("c2.android.avc.decoder", avcMime, isSoftware = true, supportsLowLatency = false),
        )

        // Normal Android device: full 4-step ladder starting with HW_LL
        val normalPlan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = avcMime,
            skipLowLatency = false,
        )
        assertEquals(
            listOf(
                "OMX.hisi.video.decoder.avc" to DecoderLadderTier.HW_LL,
                "OMX.hisi.video.decoder.avc" to DecoderLadderTier.HW_STD,
                "OMX.hisi.video.decoder.avc" to DecoderLadderTier.HW_INLINE,
                "c2.android.avc.decoder" to DecoderLadderTier.SW_STD,
                "c2.android.avc.decoder" to DecoderLadderTier.SW_INLINE,
            ),
            normalPlan.map { it.candidate.name to it.tier },
        )
        assertTrue(normalPlan[0].usePlatformLowLatencyKey)
        assertEquals(
            mapOf("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req" to 1),
            normalPlan[0].vendorLowLatencyKeys,
        )
        // HW_STD and below must have ZERO low-latency / vendor keys
        for (i in 1 until normalPlan.size) {
            assertFalse(normalPlan[i].usePlatformLowLatencyKey)
            assertTrue(normalPlan[i].vendorLowLatencyKeys.isEmpty())
        }

        // Container / Harmony compat mode: HW_LL is skipped, and persisted SW_STD hint jumps to index 0
        val compatPlan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = avcMime,
            preferredHint = PreferredDecoderHint("c2.android.avc.decoder", DecoderLadderTier.SW_STD),
            skipLowLatency = true,
        )
        assertTrue(compatPlan.none { it.tier == DecoderLadderTier.HW_LL })
        assertEquals("c2.android.avc.decoder", compatPlan[0].candidate.name)
        assertEquals(DecoderLadderTier.SW_STD, compatPlan[0].tier)
        assertTrue(compatPlan[0].isFromPositiveCache)
        // No duplicate SW_STD entry later in plan
        assertEquals(1, compatPlan.count { it.candidate.name == "c2.android.avc.decoder" && it.tier == DecoderLadderTier.SW_STD })
    }

    @Test
    fun buildLadderPlanSkipsBlacklistedAttemptAndGatesPlatformLowLatencyByFeature() {
        val noLlFeatureHw = CodecCandidate(
            name = "c2.qti.avc.decoder",
            mime = avcMime,
            isSoftware = false,
            supportsLowLatency = false,
        )
        val sw = CodecCandidate("c2.android.avc.decoder", avcMime, isSoftware = true)

        val plan = VideoCodecSelector.buildLadderPlan(
            candidates = listOf(noLlFeatureHw, sw),
            mime = avcMime,
            blacklistedAttempts = setOf(DecoderAttemptKey("c2.qti.avc.decoder", DecoderLadderTier.HW_STD)),
            skipLowLatency = false,
        )
        assertEquals(DecoderLadderTier.HW_LL, plan[0].tier)
        // FEATURE_LowLatency is false -> platform KEY_LOW_LATENCY must NOT be set
        assertFalse(plan[0].usePlatformLowLatencyKey)
        // HW_STD was blacklisted -> next rung is HW_INLINE
        assertEquals(DecoderLadderTier.HW_INLINE, plan[1].tier)
    }

    @Test
    fun watchdogPolicySplitsZeroDecodeVsZeroRenderAndThreeErrorsInFiveSeconds() {
        // Below thresholds -> NONE
        assertEquals(
            WatchdogAction.NONE,
            DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(elapsedMs = 2000L, queuedPackets = 20, decodedFrames = 0L, renderedFrames = 0L),
        )
        assertEquals(
            WatchdogAction.NONE,
            DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(elapsedMs = 3000L, queuedPackets = 14, decodedFrames = 0L, renderedFrames = 0L),
        )

        // >= 2.5s & >= 15 pkts with decoded == 0 -> ESCALATE_CODEC
        assertEquals(
            WatchdogAction.ESCALATE_CODEC,
            DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(elapsedMs = 2500L, queuedPackets = 15, decodedFrames = 0L, renderedFrames = 0L),
        )

        // >= 2.5s & >= 15 pkts with decoded > 0 && rendered == 0 -> SUGGEST_RENDERER_FALLBACK
        assertEquals(
            WatchdogAction.SUGGEST_RENDERER_FALLBACK,
            DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(elapsedMs = 2600L, queuedPackets = 18, decodedFrames = 12L, renderedFrames = 0L),
        )

        // Both decoded > 0 and rendered > 0 -> HEALTHY
        assertEquals(
            WatchdogAction.HEALTHY,
            DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(elapsedMs = 3000L, queuedPackets = 20, decodedFrames = 15L, renderedFrames = 15L),
        )

        // 3 errors within 5s -> blacklist; 3 errors spread across > 5s -> do not blacklist
        assertTrue(DecoderWatchdogPolicy.shouldBlacklistOnErrors(listOf(1000L, 2500L, 5900L), nowMs = 6000L))
        assertFalse(DecoderWatchdogPolicy.shouldBlacklistOnErrors(listOf(500L, 2500L, 5900L), nowMs = 6000L))
        assertFalse(DecoderWatchdogPolicy.shouldBlacklistOnErrors(listOf(4000L, 5000L), nowMs = 5500L))

        // Exhaustion reason classification
        assertEquals(UnsupportedReason.HEVC, DecoderWatchdogPolicy.classifyExhaustionReason(isHevc = true, width = 1920, height = 1080))
        assertEquals(UnsupportedReason.SIZE, DecoderWatchdogPolicy.classifyExhaustionReason(isHevc = false, width = 2560, height = 1440))
        assertNull(DecoderWatchdogPolicy.classifyExhaustionReason(isHevc = false, width = 1920, height = 1080))
    }

    @Test
    fun decoderDiagnosticsClipboardSummaryContainsStructuredFields() {
        val diag = DecoderDiagnostics(
            tier = DecoderLadderTier.SW_STD.wireName,
            codecName = "c2.android.avc.decoder",
            isSoftware = true,
            width = 1920,
            height = 1080,
            decodedFrames = 420L,
            renderedFrames = 418L,
            decoderErrors = 2,
            stalls = 1,
            lastError = "vsync_stall_150ms_immediate_fallback",
            mime = avcMime,
            fps = 60,
            containerMode = true,
            vsyncFallbackImmediate = true,
            surfaceFrameRateSkipped = true,
            blacklistedCount = 1,
        )
        val summary = diag.clipboardSummary(mapOf("transport" to "udp", "renderer" to "texture"))
        assertTrue(summary.contains("tier=SW_STD"))
        assertTrue(summary.contains("codec=c2.android.avc.decoder"))
        assertTrue(summary.contains("mode=SW"))
        assertTrue(summary.contains("video=1920x1080@60fps"))
        assertTrue(summary.contains("decoded=420 rendered=418"))
        assertTrue(summary.contains("errors=2 stalls=1"))
        assertTrue(summary.contains("containerCompat=true"))
        assertTrue(summary.contains("lastError=vsync_stall_150ms_immediate_fallback"))
        assertTrue(summary.contains("transport=udp"))
        assertTrue(summary.contains("renderer=texture"))
    }

    @Test
    fun computeMaxInputSizeSetsDynamicCapOnLlStdAndKeepsInlineBare() {
        // 1920x1080 * 3 / 2 = 3,110,400 (< 4 MiB)
        assertEquals(
            3_110_400,
            VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.HW_LL, 1920, 1080, keyframeSize = 120_000),
        )
        assertEquals(
            3_110_400,
            VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.HW_STD, 1920, 1080, keyframeSize = 120_000),
        )
        assertEquals(
            3_110_400,
            VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.SW_STD, 1920, 1080, keyframeSize = 120_000),
        )
        // 4K caps YUV bound at 4 MiB unless keyframeSize * 2 is larger
        assertEquals(
            4 * 1024 * 1024,
            VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.HW_STD, 3840, 2160, keyframeSize = 500_000),
        )
        assertEquals(
            6_000_000,
            VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.HW_STD, 1920, 1080, keyframeSize = 3_000_000),
        )
        // *_INLINE rungs MUST stay bare (null)
        assertNull(VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.HW_INLINE, 1920, 1080, keyframeSize = 200_000))
        assertNull(VideoCodecSelector.computeMaxInputSize(DecoderLadderTier.SW_INLINE, 1920, 1080, keyframeSize = 200_000))
    }

    @Test
    fun codecListCacheReusesEnumerationPerMimeWidthHeightFps() {
        var calls = 0
        val cache = CodecListCache { mime, w, h, fps ->
            calls++
            listOf(CodecCandidate("c2.qti.avc.decoder", mime, isSoftware = false))
        }

        val first = VideoCodecSelector.enumerateSystemCodecs(avcMime, 1920, 1080, 60, cache = cache)
        val second = VideoCodecSelector.enumerateSystemCodecs("VIDEO/AVC", 1920, 1080, 60, cache = cache)
        assertEquals(1, calls)
        assertEquals(first, second)

        // Different resolution triggers a new enumeration
        VideoCodecSelector.enumerateSystemCodecs(avcMime, 2560, 1600, 60, cache = cache)
        assertEquals(2, calls)

        // Clearing invalidates cache
        cache.clear()
        VideoCodecSelector.enumerateSystemCodecs(avcMime, 1920, 1080, 60, cache = cache)
        assertEquals(3, calls)
    }
}
