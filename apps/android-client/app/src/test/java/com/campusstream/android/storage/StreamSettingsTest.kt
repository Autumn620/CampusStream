package com.campusstream.android.storage

import com.campusstream.android.net.CampusStreamClient
import com.campusstream.android.net.RemoteDisplayInfo
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamSettingsTest {

    @Test
    fun defaultsMatchV18BalancedCampusSpec() {
        val s = StreamSettings()
        assertEquals("1080p", s.resolution)
        assertEquals(60, s.fps)
        assertEquals(12, s.bitrateMbps)
        assertEquals(StreamQualityPreset.BALANCED, s.matchedQualityPreset())
        assertEquals("balanced", s.resolvedPresetId())
        assertEquals("h264", s.codec)
        assertEquals("vbr", s.rc)
        assertTrue(s.preferUdp)
        assertEquals(15, s.fecPercent)
        assertEquals(3, s.gopSeconds)
        assertEquals("SMOOTH", s.pacingMode)
        assertEquals("surface", s.rendererMode)
        assertEquals("mini", s.hudMode)
        assertEquals("VIRTUAL_MOUSE", s.touchMode)
        assertEquals(1.0f, s.mouseSensitivity, 0.001f)
        assertEquals(1.0f, s.scrollSensitivity, 0.001f)
        assertTrue(s.showFloatingMouseBar)
        assertTrue(s.hapticEnabled)
        assertTrue(s.autoReconnect)
        assertTrue(s.cursorAutoFollowZoom)
    }

    @Test
    fun qualityPresetsSwitchCleanlyAndBuildPlainChineseSummary() {
        val smooth = StreamSettings().withQualityPreset(StreamQualityPreset.SMOOTH)
        assertEquals("720p", smooth.resolution)
        assertEquals(60, smooth.fps)
        assertEquals(5, smooth.bitrateMbps)
        assertEquals(StreamQualityPreset.SMOOTH, smooth.matchedQualityPreset())
        assertTrue(smooth.plainChineseSummary().contains("省流流畅"))

        val ultra = StreamSettings().withQualityPreset(StreamQualityPreset.ULTRA)
        assertEquals("native", ultra.resolution)
        assertEquals(60, ultra.fps)
        assertEquals(25, ultra.bitrateMbps)
        assertEquals(StreamQualityPreset.ULTRA, ultra.matchedQualityPreset())
        assertTrue(ultra.plainChineseSummary().contains("极清高刷"))
    }

    @Test
    fun jsonRoundTripAndNormalizationClampOutOfRangeValues() {
        val custom = StreamSettings(
            resolution = "1440p",
            fps = 120,
            bitrateMbps = 80,
            codec = "hevc",
            rc = "cbr",
            preferUdp = false,
            fecPercent = 25,
            gopSeconds = 5,
            pacingMode = "IMMEDIATE",
            rendererMode = "texture",
            hudMode = "detailed",
            touchMode = "TRACKPAD",
            mouseSensitivity = 1.8f,
            scrollSensitivity = 0.7f,
            showFloatingMouseBar = false,
            hapticEnabled = false,
            autoReconnect = false,
            cursorAutoFollowZoom = false,
        )
        val restored = StreamSettings.fromJson(custom.toJson())
        assertEquals(custom, restored)

        val invalid = StreamSettings.fromJson(
            JSONObject()
                .put("resolution", "8k")
                .put("fps", 75)
                .put("bitrateMbps", 999)
                .put("codec", "vp9")
                .put("rc", "abr")
                .put("fecPercent", 90)
                .put("gopSeconds", 10)
                .put("pacingMode", "BOGUS")
                .put("rendererMode", "opengl")
                .put("hudMode", "giant")
                .put("touchMode", "JOYSTICK")
                .put("mouseSensitivity", 9.0)
                .put("scrollSensitivity", 0.1)
        )
        assertEquals("1080p", invalid.resolution)
        assertEquals(60, invalid.fps)
        assertEquals(150, invalid.bitrateMbps)
        assertEquals("h264", invalid.codec)
        assertEquals("vbr", invalid.rc)
        assertEquals(25, invalid.fecPercent)
        assertEquals(3, invalid.gopSeconds)
        assertEquals("SMOOTH", invalid.pacingMode)
        assertEquals("surface", invalid.rendererMode)
        assertEquals("mini", invalid.hudMode)
        assertEquals("VIRTUAL_MOUSE", invalid.touchMode)
        assertEquals(2.5f, invalid.mouseSensitivity, 0.001f)
        assertEquals(0.5f, invalid.scrollSensitivity, 0.001f)
    }

    @Test
    fun reconnectBackoffAndUdpFallbackConstantsMatchContract() {
        assertEquals(12, CampusStreamClient.MAX_RECONNECT_ATTEMPTS)
        assertEquals(8, CampusStreamClient.UDP_FALLBACK_DROP_THRESHOLD)
        assertEquals(5_000L, CampusStreamClient.UDP_FALLBACK_WINDOW_MS)
        assertEquals(12_000L, CampusStreamClient.WS_HEARTBEAT_TIMEOUT_MS)

        assertEquals(1200L, CampusStreamClient.reconnectBackoffMs(1))
        assertEquals(1500L, CampusStreamClient.reconnectBackoffMs(2))
        assertEquals(2000L, CampusStreamClient.reconnectBackoffMs(3))
        assertEquals(3000L, CampusStreamClient.reconnectBackoffMs(4))
        assertEquals(4000L, CampusStreamClient.reconnectBackoffMs(5))
        for (attempt in 6..12) {
            assertEquals(5000L, CampusStreamClient.reconnectBackoffMs(attempt))
        }
    }

    @Test
    fun displayHzParsingAnd120FpsTipHelpersHandleNewAndLegacyPayloads() {
        val arr = JSONArray()
            .put(
                JSONObject()
                    .put("id", "\\\\.\\DISPLAY1")
                    .put("name", "ROG OLED 240Hz")
                    .put("rect", JSONObject().put("width", 2560).put("height", 1440))
                    .put("isPrimary", true)
                    .put("hz", 60)
                    .put("hzExact", 59.951)
                    .put("supportedHz", JSONArray().put(120).put(60).put(240).put(120))
            )
            .put(
                JSONObject()
                    .put("displayId", "disp2")
                    .put("name", "Legacy Monitor")
                    .put("width", 1920)
                    .put("height", 1080)
                    .put("isPrimary", false)
            )

        val parsed = CampusStreamClient.parseDisplays(arr)
        assertEquals(2, parsed.size)

        val d1 = parsed[0]
        assertEquals("\\\\.\\DISPLAY1", d1.id)
        assertEquals(2560, d1.width)
        assertEquals(1440, d1.height)
        assertEquals(60, d1.hz)
        assertEquals(59.951, d1.hzExact, 0.0001)
        assertEquals(listOf(60, 120, 240), d1.supportedHz)

        val d2 = parsed[1]
        assertEquals("disp2", d2.id)
        assertEquals(1920, d2.width)
        assertEquals(1080, d2.height)
        assertEquals(0, d2.hz)
        assertEquals(0.0, d2.hzExact, 0.0001)
        assertTrue(d2.supportedHz.isEmpty())

        val s120 = StreamSettings(fps = 120).normalized()
        assertEquals(120, s120.fps)
        assertTrue(120 in StreamSettings.ALLOWED_FPS)

        val tipUpgradeable = StreamSettings.buildDisplayHzMismatchTip(120, d1)
        assertNotNull(tipUpgradeable)
        assertTrue(tipUpgradeable!!.contains("60Hz"))
        assertTrue(tipUpgradeable.contains("120Hz"))

        val fixed60 = RemoteDisplayInfo("d3", "60Hz", 1920, 1080, true, hz = 60, supportedHz = listOf(60))
        val tipCapped = StreamSettings.buildDisplayHzMismatchTip(120, fixed60)
        assertNotNull(tipCapped)
        assertTrue(tipCapped!!.contains("60Hz"))

        val matched120 = d1.copy(hz = 120, hzExact = 120.0)
        assertNull(StreamSettings.buildDisplayHzMismatchTip(120, matched120))
        assertNull(StreamSettings.buildDisplayHzMismatchTip(120, d2))
    }

    @Test
    fun v16ImeSyncModeAndQuickHotkeyBarSettingsRoundTripAndNormalize() {
        val s = StreamSettings(showQuickHotkeyBar = true, imeSyncMode = "DRAFT")
        val restored = StreamSettings.fromJson(s.toJson())
        assertTrue(restored.showQuickHotkeyBar)
        assertEquals("draft", restored.imeSyncMode)

        val invalid = StreamSettings.fromJson(JSONObject().put("imeSyncMode", "unknown"))
        assertEquals("live", invalid.imeSyncMode)
        assertEquals(false, invalid.showQuickHotkeyBar)
    }

    @Test
    fun harmonyCompatAndRendererPinnedDefaultsRoundTripAndDecoderCacheCodec() {
        val defaults = StreamSettings()
        assertEquals("surface", defaults.rendererMode)
        assertEquals(false, defaults.rendererUserPinned)
        assertEquals(false, defaults.harmonyCompatMode)

        val compat = StreamSettings(
            rendererMode = "texture",
            rendererUserPinned = true,
            harmonyCompatMode = true,
        )
        val restored = StreamSettings.fromJson(compat.toJson())
        assertEquals("texture", restored.rendererMode)
        assertTrue(restored.rendererUserPinned)
        assertTrue(restored.harmonyCompatMode)

        val key = DecoderCompatCache.cacheKey("HUAWEI/MatePad/ohos:12", "video/avc")
        assertEquals("HUAWEI/MatePad/ohos:12|video/avc", key)

        val encodedPositive = DecoderCompatCache.serializePositiveCache(
            mapOf(
                key to PersistedDecoderChoice(
                    codecName = "c2.android.avc.decoder",
                    tier = "SW_STD",
                    rendererMode = "texture",
                    updatedAtMs = 123456L,
                ),
            ),
        )
        val decodedPositive = DecoderCompatCache.parsePositiveCache(encodedPositive)
        val choice = decodedPositive[key]
        assertNotNull(choice)
        assertEquals("c2.android.avc.decoder", choice!!.codecName)
        assertEquals("SW_STD", choice.tier)
        assertEquals("texture", choice.rendererMode)
        assertEquals("c2.android.avc.decoder", choice.toPreferredHint()?.codecName)

        val encodedBlacklist = DecoderCompatCache.serializeBlacklist(
            listOf("OMX.hisi.video.decoder.avc", "OMX.hisi.video.decoder.avc", "  "),
        )
        val decodedBlacklist = DecoderCompatCache.parseBlacklist(encodedBlacklist)
        assertEquals(setOf("OMX.hisi.video.decoder.avc"), decodedBlacklist)

        // Fingerprint-keyed blacklist round-trip & isolation across OS upgrades
        val fpOld = "HUAWEI/MatePad/ohos:5.0.0"
        val fpNew = "HUAWEI/MatePad/ohos:5.1.0"
        val encodedByFp = DecoderCompatCache.serializeBlacklistByFingerprint(
            mapOf(
                fpOld to listOf("OMX.hisi.video.decoder.avc", "OMX.hisi.video.decoder.avc"),
                fpNew to listOf("c2.bad.hevc.decoder"),
            ),
        )
        assertEquals(
            setOf("OMX.hisi.video.decoder.avc"),
            DecoderCompatCache.parseBlacklistForFingerprint(encodedByFp, fpOld),
        )
        assertEquals(
            setOf("c2.bad.hevc.decoder"),
            DecoderCompatCache.parseBlacklistForFingerprint(encodedByFp, fpNew),
        )
        assertTrue(
            DecoderCompatCache.parseBlacklistForFingerprint(encodedByFp, "HUAWEI/MatePad/ohos:6.0.0").isEmpty(),
        )
        // Legacy un-keyed JSONArray blacklist is ignored after fingerprint keying
        assertTrue(
            DecoderCompatCache.parseBlacklistForFingerprint(encodedBlacklist, fpOld).isEmpty(),
        )
    }
}
