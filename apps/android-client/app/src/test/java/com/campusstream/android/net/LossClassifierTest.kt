package com.campusstream.android.net

import com.campusstream.android.media.DecoderDiagnostics
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LossClassifierTest {

    @Test
    fun decoderStallsNeverIncrementNetworkDropsOrTriggerWssFallback() {
        val tracker = UdpFallbackLossTracker(windowMs = 5_000L, threshold = 8)
        val diag = DecoderDiagnostics(
            tier = "HW_STD",
            codecName = "OMX.hisi.video.decoder.avc",
            stalls = 1,
            lastError = "zero_decode",
        )
        repeat(100) { idx ->
            val fallback = tracker.recordDecoderStall(diag.copy(stalls = idx + 1))
            assertFalse("Decoder stall #$idx must never trigger UDP->WSS fallback", fallback)
        }
        assertEquals(0L, tracker.networkDroppedTotal)
        assertEquals(100L, tracker.decoderStallTotal)
        assertEquals("OMX.hisi.video.decoder.avc", tracker.latestDecoderDiagnostics?.codecName)
    }

    @Test
    fun realNetworkDiscontinuitiesTriggerWssFallbackAtThresholdWithinWindow() {
        val tracker = UdpFallbackLossTracker(windowMs = 5_000L, threshold = 8)
        for (i in 0 until 7) {
            assertFalse(
                tracker.recordNetworkDiscontinuity(
                    nowMs = 1_000L + i * 200L,
                    udpActive = true,
                    alreadyFallenBack = false,
                    secureDesktopActive = false,
                ),
            )
        }
        assertEquals(7L, tracker.networkDroppedTotal)
        assertTrue(
            tracker.recordNetworkDiscontinuity(
                nowMs = 2_500L,
                udpActive = true,
                alreadyFallenBack = false,
                secureDesktopActive = false,
            ),
        )
        assertEquals(8L, tracker.networkDroppedTotal)
    }

    @Test
    fun oldNetworkLossesExpireOutsideWindowAndSecureDesktopSuppressesFallback() {
        val tracker = UdpFallbackLossTracker(windowMs = 5_000L, threshold = 8)
        assertFalse(
            tracker.recordUdpFecDrops(
                newDrops = 6,
                nowMs = 1_000L,
                udpActive = true,
                alreadyFallenBack = false,
                secureDesktopActive = false,
            ),
        )
        // 6 seconds later, the earlier 6 drops are outside the 5s window
        assertFalse(
            tracker.recordUdpFecDrops(
                newDrops = 4,
                nowMs = 7_000L,
                udpActive = true,
                alreadyFallenBack = false,
                secureDesktopActive = false,
            ),
        )
        // Under secure desktop, even 8 fresh drops must not force WSS
        assertFalse(
            tracker.recordUdpFecDrops(
                newDrops = 8,
                nowMs = 7_100L,
                udpActive = true,
                alreadyFallenBack = false,
                secureDesktopActive = true,
            ),
        )
        assertEquals(18L, tracker.networkDroppedTotal)
    }

    @Test
    fun mousePayloadsIncludeOptionalWheelXOnlyWhenNonZero() {
        val absNoWheel = CampusStreamClient.buildMouseAbsPayload(0.5f, 0.25f, buttons = 1)
        assertEquals("abs", absNoWheel.getString("mode"))
        assertFalse(absNoWheel.has("wheelY"))
        assertFalse(absNoWheel.has("wheelX"))

        val absWithHorizontal = CampusStreamClient.buildMouseAbsPayload(
            xNorm = 0.5f,
            yNorm = 0.25f,
            buttons = 0,
            wheelY = 120,
            wheelX = -240,
        )
        assertEquals(120, absWithHorizontal.getInt("wheelY"))
        assertEquals(-240, absWithHorizontal.getInt("wheelX"))

        val relWithHorizontal = CampusStreamClient.buildMouseRelPayload(
            dx = 12,
            dy = -4,
            buttons = 2,
            wheelY = 0,
            wheelX = 120,
        )
        assertEquals("rel", relWithHorizontal.getString("mode"))
        assertFalse(relWithHorizontal.has("wheelY"))
        assertEquals(120, relWithHorizontal.getInt("wheelX"))
    }

    @Test
    fun displayedFpsFallsBackToRenderedFpsWhenSurfaceDrawMetricsZero() {
        assertEquals(59.5f, CampusStreamClient.resolveDisplayedFps(0f, 59.5f), 0.001f)
        assertEquals(60.0f, CampusStreamClient.resolveDisplayedFps(60.0f, 58.0f), 0.001f)
    }
}
