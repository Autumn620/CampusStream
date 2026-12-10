package com.campusstream.android.storage

import android.content.Context
import android.os.Build
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.media.DecoderLadderTier
import com.campusstream.android.media.PacingMode
import com.campusstream.android.media.PreferredDecoderHint
import com.campusstream.android.net.RemoteDisplayInfo
import org.json.JSONArray
import org.json.JSONObject

enum class StreamQualityPreset(
    val id: String,
    val displayName: String,
    val subtitle: String,
    val resolution: String,
    val fps: Int,
    val bitrateMbps: Int,
) {
    SMOOTH("smooth", "省流流畅", "720p60 · 5Mbps", "720p", 60, 5),
    BALANCED("balanced", "均衡推荐", "1080p60 · 12Mbps", "1080p", 60, 12),
    ULTRA("ultra", "极清高刷", "原屏 · 60fps · 25Mbps", "native", 60, 25),
    CUSTOM("custom", "自定义", "高级参数已自定义", "1080p", 60, 12);
}

data class PersistedDecoderChoice(
    val codecName: String,
    val tier: String,
    val rendererMode: String,
    val updatedAtMs: Long = 0L,
) {
    fun toPreferredHint(): PreferredDecoderHint? {
        val parsedTier = DecoderLadderTier.fromWireName(tier) ?: return null
        val cleanName = codecName.trim()
        if (cleanName.isEmpty()) return null
        return PreferredDecoderHint(codecName = cleanName, tier = parsedTier)
    }
}

/**
 * Pure JSON codec for persisted positive decoder choices keyed by (Build.FINGERPRINT, mime)
 * and persisted bad-codec blacklist entries.
 */
object DecoderCompatCache {
    private const val MAX_BLACKLIST_ENTRIES = 32
    private const val MAX_POSITIVE_ENTRIES = 16

    fun cacheKey(fingerprint: String, mime: String): String {
        val fp = fingerprint.trim().ifEmpty { "unknown" }
        val normalizedMime = mime.trim().lowercase().ifEmpty { "video/avc" }
        return "$fp|$normalizedMime"
    }

    fun parsePositiveCache(raw: String?): Map<String, PersistedDecoderChoice> {
        if (raw.isNullOrBlank()) return emptyMap()
        return try {
            val root = JSONObject(raw)
            val out = LinkedHashMap<String, PersistedDecoderChoice>()
            val keys = root.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val obj = root.optJSONObject(key) ?: continue
                val codecName = obj.optString("codecName", "").trim()
                val tier = obj.optString("tier", "").trim().uppercase()
                val rendererMode = if (obj.optString("rendererMode", "").trim().lowercase() == "texture") {
                    "texture"
                } else {
                    "surface"
                }
                val updatedAtMs = obj.optLong("updatedAtMs", 0L).coerceAtLeast(0L)
                if (codecName.isNotEmpty() && DecoderLadderTier.fromWireName(tier) != null) {
                    out[key] = PersistedDecoderChoice(
                        codecName = codecName,
                        tier = tier,
                        rendererMode = rendererMode,
                        updatedAtMs = updatedAtMs,
                    )
                }
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    fun serializePositiveCache(map: Map<String, PersistedDecoderChoice>): String {
        val root = JSONObject()
        val entries = map.entries
            .filter { it.key.isNotBlank() && it.value.codecName.isNotBlank() }
            .sortedByDescending { it.value.updatedAtMs }
            .take(MAX_POSITIVE_ENTRIES)
        for ((key, choice) in entries) {
            val renderer = if (choice.rendererMode.trim().lowercase() == "texture") "texture" else "surface"
            root.put(
                key,
                JSONObject()
                    .put("codecName", choice.codecName.trim())
                    .put("tier", choice.tier.trim().uppercase())
                    .put("rendererMode", renderer)
                    .put("updatedAtMs", choice.updatedAtMs),
            )
        }
        return root.toString()
    }

    fun parseBlacklist(raw: String?): Set<String> {
        if (raw.isNullOrBlank()) return emptySet()
        return try {
            val arr = JSONArray(raw)
            val out = LinkedHashSet<String>()
            for (i in 0 until arr.length()) {
                val name = arr.optString(i, "").trim()
                if (name.isNotEmpty()) out.add(name)
                if (out.size >= MAX_BLACKLIST_ENTRIES) break
            }
            out
        } catch (_: Exception) {
            emptySet()
        }
    }

    fun serializeBlacklist(codecs: Collection<String>): String {
        val arr = JSONArray()
        val seen = LinkedHashSet<String>()
        for (raw in codecs) {
            val clean = raw.trim()
            if (clean.isNotEmpty() && seen.add(clean)) {
                arr.put(clean)
                if (seen.size >= MAX_BLACKLIST_ENTRIES) break
            }
        }
        return arr.toString()
    }

    /**
     * Parses fingerprint-keyed persisted blacklist (`{ "<Build.FINGERPRINT>": ["codec1", ...] }`).
     * Legacy un-keyed JSONArray payloads are intentionally ignored so stale entries never survive
     * an OS / container upgrade.
     */
    fun parseBlacklistByFingerprint(raw: String?): Map<String, Set<String>> {
        if (raw.isNullOrBlank()) return emptyMap()
        val trimmed = raw.trim()
        if (!trimmed.startsWith("{")) return emptyMap()
        return try {
            val root = JSONObject(trimmed)
            val out = LinkedHashMap<String, Set<String>>()
            val keys = root.keys()
            while (keys.hasNext()) {
                val fp = keys.next().trim()
                if (fp.isEmpty()) continue
                val arr = root.optJSONArray(fp) ?: continue
                val set = LinkedHashSet<String>()
                for (i in 0 until arr.length()) {
                    val name = arr.optString(i, "").trim()
                    if (name.isNotEmpty()) set.add(name)
                    if (set.size >= MAX_BLACKLIST_ENTRIES) break
                }
                if (set.isNotEmpty()) out[fp] = set
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    fun parseBlacklistForFingerprint(raw: String?, fingerprint: String): Set<String> {
        val fp = fingerprint.trim().ifEmpty { "unknown" }
        return parseBlacklistByFingerprint(raw)[fp].orEmpty()
    }

    fun serializeBlacklistByFingerprint(map: Map<String, Collection<String>>): String {
        val root = JSONObject()
        val entries = map.entries.filter { it.key.isNotBlank() }.take(MAX_POSITIVE_ENTRIES)
        for ((fp, codecs) in entries) {
            val arr = JSONArray()
            val seen = LinkedHashSet<String>()
            for (raw in codecs) {
                val clean = raw.trim()
                if (clean.isNotEmpty() && seen.add(clean)) {
                    arr.put(clean)
                    if (seen.size >= MAX_BLACKLIST_ENTRIES) break
                }
            }
            if (arr.length() > 0) {
                root.put(fp.trim(), arr)
            }
        }
        return root.toString()
    }
}

data class StreamSettings(
    val resolution: String = "1080p",
    val fps: Int = 60,
    val bitrateMbps: Int = 12,
    val codec: String = "h264",
    val rc: String = "vbr",
    val preferUdp: Boolean = true,
    val fecPercent: Int = 15,
    val gopSeconds: Int = 3,
    val pacingMode: String = "SMOOTH",
    val rendererMode: String = "surface",
    val rendererUserPinned: Boolean = false,
    val harmonyCompatMode: Boolean = false,
    val hudMode: String = "mini",
    val touchMode: String = "VIRTUAL_MOUSE",
    val mouseSensitivity: Float = 1.0f,
    val scrollSensitivity: Float = 1.0f,
    val showFloatingMouseBar: Boolean = true,
    val hapticEnabled: Boolean = true,
    val autoReconnect: Boolean = true,
    val cursorAutoFollowZoom: Boolean = true,
    val showQuickHotkeyBar: Boolean = false,
    val imeSyncMode: String = "live",
) {
    fun normalized(): StreamSettings = StreamSettings(
        resolution = when (resolution.trim().lowercase()) {
            "720p", "1080p", "1440p", "native" -> resolution.trim().lowercase()
            else -> "1080p"
        },
        fps = if (fps in ALLOWED_FPS) fps else 60,
        bitrateMbps = bitrateMbps.coerceIn(MIN_BITRATE_MBPS, MAX_BITRATE_MBPS),
        codec = if (codec.trim().lowercase().let { it == "hevc" || it.contains("265") }) "hevc" else "h264",
        rc = if (rc.trim().lowercase() == "cbr") "cbr" else "vbr",
        preferUdp = preferUdp,
        fecPercent = when {
            fecPercent <= 0 -> 0
            fecPercent <= 15 -> 15
            else -> 25
        },
        gopSeconds = if (gopSeconds in ALLOWED_GOP_SECONDS) gopSeconds else 3,
        pacingMode = PacingMode.fromString(pacingMode).name,
        rendererMode = if (rendererMode.trim().lowercase() == "texture") "texture" else "surface",
        rendererUserPinned = rendererUserPinned,
        harmonyCompatMode = harmonyCompatMode,
        hudMode = when (hudMode.trim().lowercase()) {
            "detailed", "hidden", "mini" -> hudMode.trim().lowercase()
            else -> "mini"
        },
        touchMode = when (touchMode.trim().uppercase()) {
            "DIRECT" -> "DIRECT"
            "TRACKPAD" -> "TRACKPAD"
            else -> "VIRTUAL_MOUSE"
        },
        mouseSensitivity = mouseSensitivity.coerceIn(MIN_SENSITIVITY, MAX_SENSITIVITY),
        scrollSensitivity = scrollSensitivity.coerceIn(MIN_SENSITIVITY, MAX_SENSITIVITY),
        showFloatingMouseBar = showFloatingMouseBar,
        hapticEnabled = hapticEnabled,
        autoReconnect = autoReconnect,
        cursorAutoFollowZoom = cursorAutoFollowZoom,
        showQuickHotkeyBar = showQuickHotkeyBar,
        imeSyncMode = if (imeSyncMode.trim().lowercase() == "draft") "draft" else "live",
    )

    fun matchedQualityPreset(): StreamQualityPreset = when {
        resolution == "720p" && fps == 60 && bitrateMbps == 5 -> StreamQualityPreset.SMOOTH
        resolution == "1080p" && fps == 60 && bitrateMbps == 12 -> StreamQualityPreset.BALANCED
        resolution == "native" && fps == 60 && bitrateMbps == 25 -> StreamQualityPreset.ULTRA
        else -> StreamQualityPreset.CUSTOM
    }

    fun withQualityPreset(preset: StreamQualityPreset): StreamSettings = when (preset) {
        StreamQualityPreset.SMOOTH -> copy(resolution = "720p", fps = 60, bitrateMbps = 5)
        StreamQualityPreset.BALANCED -> copy(resolution = "1080p", fps = 60, bitrateMbps = 12)
        StreamQualityPreset.ULTRA -> copy(resolution = "native", fps = 60, bitrateMbps = 25)
        StreamQualityPreset.CUSTOM -> this
    }

    fun resolvedPresetId(): String = when (resolution) {
        "720p" -> "smooth"
        "1080p" -> "balanced"
        "1440p" -> if (rc == "cbr") "max" else "ultra"
        else -> "ultra"
    }

    fun resolvedDimensions(): Pair<Int?, Int?> = when (resolution) {
        "720p" -> 1280 to 720
        "1080p" -> 1920 to 1080
        "1440p" -> 2560 to 1440
        else -> null to null
    }

    fun resolvedServerCodec(): String = if (codec == "hevc") "hevc_nvenc" else "h264_nvenc"

    fun resolvedBitrateKbps(): Int = bitrateMbps.coerceIn(MIN_BITRATE_MBPS, MAX_BITRATE_MBPS) * 1000

    fun resolvedPacingMode(): PacingMode = PacingMode.fromString(pacingMode)

    fun resolvedTouchMode(): TouchInputHandler.Mode = when (touchMode.uppercase()) {
        "DIRECT" -> TouchInputHandler.Mode.DIRECT
        "TRACKPAD" -> TouchInputHandler.Mode.TRACKPAD
        else -> TouchInputHandler.Mode.VIRTUAL_MOUSE
    }

    fun plainChineseSummary(): String {
        val preset = matchedQualityPreset()
        val qualityPart = if (preset != StreamQualityPreset.CUSTOM) {
            "${preset.displayName} (${preset.subtitle})"
        } else {
            val resLabel = if (resolution == "native") "原屏" else resolution
            "$resLabel ${fps}fps · ${bitrateMbps}Mbps"
        }
        val netPart = if (preferUdp) "校园网直连 (UDP)" else "兼容模式 (TCP)"
        val fecPart = if (preferUdp && fecPercent > 0) " · 防卡顿保护" else ""
        return "画质档位: $qualityPart · $netPart$fecPart"
    }

    fun toJson(): JSONObject = JSONObject()
        .put("resolution", resolution)
        .put("fps", fps)
        .put("bitrateMbps", bitrateMbps)
        .put("codec", codec)
        .put("rc", rc)
        .put("preferUdp", preferUdp)
        .put("fecPercent", fecPercent)
        .put("gopSeconds", gopSeconds)
        .put("pacingMode", pacingMode)
        .put("rendererMode", rendererMode)
        .put("rendererUserPinned", rendererUserPinned)
        .put("harmonyCompatMode", harmonyCompatMode)
        .put("hudMode", hudMode)
        .put("touchMode", touchMode)
        .put("mouseSensitivity", mouseSensitivity.toDouble())
        .put("scrollSensitivity", scrollSensitivity.toDouble())
        .put("showFloatingMouseBar", showFloatingMouseBar)
        .put("hapticEnabled", hapticEnabled)
        .put("autoReconnect", autoReconnect)
        .put("cursorAutoFollowZoom", cursorAutoFollowZoom)
        .put("showQuickHotkeyBar", showQuickHotkeyBar)
        .put("imeSyncMode", imeSyncMode)

    companion object {
        const val MIN_BITRATE_MBPS = 4
        const val MAX_BITRATE_MBPS = 150
        const val MIN_SENSITIVITY = 0.5f
        const val MAX_SENSITIVITY = 2.5f
        val ALLOWED_FPS = setOf(30, 60, 90, 120)
        val ALLOWED_FEC = setOf(0, 15, 25)
        val ALLOWED_GOP_SECONDS = setOf(1, 3, 5)

        fun buildDisplayHzMismatchTip(targetFps: Int, activeDisplay: RemoteDisplayInfo?): String? {
            if (activeDisplay == null || activeDisplay.hz <= 0) return null
            if (targetFps <= activeDisplay.hz + 5) return null
            val hostSupportsTarget = activeDisplay.supportedHz.any { it >= targetFps }
            return if (hostSupportsTarget) {
                "提示：主机显示器当前为 ${activeDisplay.hz}Hz（支持 ${targetFps}Hz+），可在电脑端切至高刷以解锁 ${targetFps}fps"
            } else {
                "提示：主机显示器当前为 ${activeDisplay.hz}Hz，串流目标 ${targetFps}fps 受限于电脑当前刷新率"
            }
        }

        fun fromJson(obj: JSONObject): StreamSettings = StreamSettings(
            resolution = obj.optString("resolution", "1080p"),
            fps = obj.optInt("fps", 60),
            bitrateMbps = obj.optInt("bitrateMbps", 12),
            codec = obj.optString("codec", "h264"),
            rc = obj.optString("rc", "vbr"),
            preferUdp = obj.optBoolean("preferUdp", true),
            fecPercent = obj.optInt("fecPercent", 15),
            gopSeconds = obj.optInt("gopSeconds", 3),
            pacingMode = obj.optString("pacingMode", "SMOOTH"),
            rendererMode = obj.optString("rendererMode", "surface"),
            rendererUserPinned = obj.optBoolean("rendererUserPinned", false),
            harmonyCompatMode = obj.optBoolean("harmonyCompatMode", false),
            hudMode = obj.optString("hudMode", "mini"),
            touchMode = obj.optString("touchMode", "VIRTUAL_MOUSE"),
            mouseSensitivity = obj.optDouble("mouseSensitivity", 1.0).toFloat(),
            scrollSensitivity = obj.optDouble("scrollSensitivity", 1.0).toFloat(),
            showFloatingMouseBar = obj.optBoolean("showFloatingMouseBar", true),
            hapticEnabled = obj.optBoolean("hapticEnabled", true),
            autoReconnect = obj.optBoolean("autoReconnect", true),
            cursorAutoFollowZoom = obj.optBoolean("cursorAutoFollowZoom", true),
            showQuickHotkeyBar = obj.optBoolean("showQuickHotkeyBar", false),
            imeSyncMode = obj.optString("imeSyncMode", "live"),
        ).normalized()
    }
}

class StreamSettingsStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): StreamSettings {
        val raw = prefs.getString(KEY_SETTINGS_JSON, null) ?: return StreamSettings()
        return try {
            StreamSettings.fromJson(JSONObject(raw))
        } catch (_: Exception) {
            StreamSettings()
        }
    }

    fun save(settings: StreamSettings): StreamSettings {
        val clean = settings.normalized()
        prefs.edit().putString(KEY_SETTINGS_JSON, clean.toJson().toString()).apply()
        return clean
    }

    fun update(transform: (StreamSettings) -> StreamSettings): StreamSettings {
        return save(transform(load()))
    }

    @Synchronized
    fun getPreferredDecoderChoice(
        mime: String,
        fingerprint: String = currentBuildFingerprint(),
    ): PersistedDecoderChoice? {
        val map = DecoderCompatCache.parsePositiveCache(prefs.getString(KEY_POSITIVE_DECODER_CACHE, null))
        return map[DecoderCompatCache.cacheKey(fingerprint, mime)]
    }

    @Synchronized
    fun getPreferredDecoderHint(
        mime: String,
        fingerprint: String = currentBuildFingerprint(),
    ): PreferredDecoderHint? {
        val choice = getPreferredDecoderChoice(mime, fingerprint) ?: return null
        if (choice.codecName in getBlacklistedCodecs(fingerprint)) return null
        return choice.toPreferredHint()
    }

    @Synchronized
    fun savePreferredDecoderChoice(
        mime: String,
        codecName: String,
        tier: DecoderLadderTier,
        rendererMode: String,
        fingerprint: String = currentBuildFingerprint(),
    ) {
        val cleanCodec = codecName.trim()
        if (cleanCodec.isEmpty() || tier == DecoderLadderTier.NONE) return
        val map = DecoderCompatCache.parsePositiveCache(
            prefs.getString(KEY_POSITIVE_DECODER_CACHE, null),
        ).toMutableMap()
        val key = DecoderCompatCache.cacheKey(fingerprint, mime)
        map[key] = PersistedDecoderChoice(
            codecName = cleanCodec,
            tier = tier.wireName,
            rendererMode = if (rendererMode.trim().lowercase() == "texture") "texture" else "surface",
            updatedAtMs = System.currentTimeMillis(),
        )
        prefs.edit()
            .putString(KEY_POSITIVE_DECODER_CACHE, DecoderCompatCache.serializePositiveCache(map))
            .apply()
    }

    @Synchronized
    fun clearPreferredDecoderIfMatches(codecName: String, tier: DecoderLadderTier) {
        val cleanCodec = codecName.trim()
        if (cleanCodec.isEmpty()) return
        val existing = DecoderCompatCache.parsePositiveCache(
            prefs.getString(KEY_POSITIVE_DECODER_CACHE, null),
        )
        val filtered = existing.filterValues {
            !(it.codecName == cleanCodec && it.tier.equals(tier.wireName, ignoreCase = true))
        }
        if (filtered.size != existing.size) {
            prefs.edit()
                .putString(KEY_POSITIVE_DECODER_CACHE, DecoderCompatCache.serializePositiveCache(filtered))
                .apply()
        }
    }

    @Synchronized
    fun getBlacklistedCodecs(fingerprint: String = currentBuildFingerprint()): Set<String> {
        return DecoderCompatCache.parseBlacklistForFingerprint(
            prefs.getString(KEY_BLACKLISTED_CODECS, null),
            fingerprint,
        )
    }

    @Synchronized
    fun addBlacklistedCodec(
        codecName: String,
        fingerprint: String = currentBuildFingerprint(),
    ): Set<String> {
        val clean = codecName.trim()
        if (clean.isEmpty()) return getBlacklistedCodecs(fingerprint)
        val fp = fingerprint.trim().ifEmpty { "unknown" }
        val byFp = DecoderCompatCache.parseBlacklistByFingerprint(
            prefs.getString(KEY_BLACKLISTED_CODECS, null),
        ).mapValues { LinkedHashSet(it.value) }.toMutableMap()
        val nextForFp = byFp.getOrPut(fp) { LinkedHashSet() }
        nextForFp.add(clean)
        val filteredPositive = DecoderCompatCache.parsePositiveCache(
            prefs.getString(KEY_POSITIVE_DECODER_CACHE, null),
        ).filterValues { it.codecName != clean }
        prefs.edit()
            .putString(KEY_BLACKLISTED_CODECS, DecoderCompatCache.serializeBlacklistByFingerprint(byFp))
            .putString(KEY_POSITIVE_DECODER_CACHE, DecoderCompatCache.serializePositiveCache(filteredPositive))
            .apply()
        return nextForFp.toSet()
    }

    @Synchronized
    fun resetDecoderCache() {
        prefs.edit()
            .remove(KEY_POSITIVE_DECODER_CACHE)
            .remove(KEY_BLACKLISTED_CODECS)
            .apply()
    }

    companion object {
        private const val PREFS_NAME = "campus_stream_settings"
        private const val KEY_SETTINGS_JSON = "stream_settings_v1"
        private const val KEY_POSITIVE_DECODER_CACHE = "decoder_positive_cache_v1"
        private const val KEY_BLACKLISTED_CODECS = "decoder_blacklist_v1"

        private fun currentBuildFingerprint(): String {
            return try {
                Build.FINGERPRINT?.trim().orEmpty().ifEmpty { "unknown" }
            } catch (_: Throwable) {
                "unknown"
            }
        }
    }
}
