package com.campusstream.android.media

import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.os.Build

/**
 * Pure description of a MediaCodec decoder candidate discovered from [MediaCodecList].
 */
data class CodecCandidate(
    val name: String,
    val mime: String,
    val isSoftware: Boolean,
    val isHardwareAccelerated: Boolean = !isSoftware,
    val supportsLowLatency: Boolean = false,
    val sizeSupported: Boolean = true,
    val sizeAndRateSupported: Boolean = true,
    val isAlias: Boolean = false,
)

/**
 * Persisted positive last-good (codecName, tier) hint for a given (Build.FINGERPRINT, mime).
 */
data class PreferredDecoderHint(
    val codecName: String,
    val tier: DecoderLadderTier,
)

/**
 * Single concrete attempt in the 4-step MediaCodec bring-up ladder.
 */
data class DecoderPlanEntry(
    val candidate: CodecCandidate,
    val tier: DecoderLadderTier,
    val vendorLowLatencyKeys: Map<String, Int> = emptyMap(),
    val usePlatformLowLatencyKey: Boolean = false,
    val isFromPositiveCache: Boolean = false,
) {
    val attemptKey: DecoderAttemptKey
        get() = DecoderAttemptKey(candidate.name, tier)
}

/**
 * Per-decoder-instance cache for [VideoCodecSelector.enumerateSystemCodecs] keyed by
 * `(mime, width, height, fps)`, avoiding repeated IPC queries to `MediaCodecList` during
 * ladder retries and flushes.
 */
class CodecListCache(
    private val enumerator: (mime: String, width: Int, height: Int, fps: Int) -> List<CodecCandidate> =
        { m, w, h, f -> VideoCodecSelector.enumerateSystemCodecsUncached(m, w, h, f) },
) {
    data class CacheKey(
        val mime: String,
        val width: Int,
        val height: Int,
        val fps: Int,
    )

    private val entries = HashMap<CacheKey, List<CodecCandidate>>()

    @Synchronized
    fun getOrEnumerate(mime: String, width: Int, height: Int, fps: Int): List<CodecCandidate> {
        val key = CacheKey(mime.lowercase(), width, height, fps)
        return entries.getOrPut(key) { enumerator(mime, width, height, fps) }
    }

    @Synchronized
    fun clear() {
        entries.clear()
    }

    @Synchronized
    fun size(): Int = entries.size
}

/**
 * Pure, testable MediaCodec enumerator, ranker, and 4-step format ladder planner.
 */
object VideoCodecSelector {

    private const val MAX_YUV_INPUT_SIZE_BYTES = 4L * 1024L * 1024L
    private const val MAX_INPUT_SIZE_CEILING_BYTES = 16L * 1024L * 1024L

    private val SOFTWARE_PREFIXES = listOf(
        "c2.android.",
        "omx.google.",
        "omx.ffmpeg.",
        "c2.ffmpeg.",
        "omx.sec.avc.sw.",
        "omx.sec.hevc.sw.",
        "omx.sec.h264.sw.",
    )

    /**
     * Computes dynamic `MediaFormat.KEY_MAX_INPUT_SIZE` for `HW_LL`, `HW_STD`, and `SW_STD`:
     * `maxOf(keyframeSize * 2, minOf(width * height * 3 / 2, 4 MiB))`.
     * Returns `null` for `*_INLINE` rungs so inline fallback rungs remain completely key-free.
     */
    fun computeMaxInputSize(
        tier: DecoderLadderTier,
        width: Int,
        height: Int,
        keyframeSize: Int,
    ): Int? {
        if (tier.usesInlineCsd || tier == DecoderLadderTier.NONE) return null
        val safeW = width.coerceAtLeast(64).toLong()
        val safeH = height.coerceAtLeast(64).toLong()
        val yuvBound = minOf(safeW * safeH * 3L / 2L, MAX_YUV_INPUT_SIZE_BYTES)
        val fromKeyframe = keyframeSize.coerceAtLeast(0).toLong() * 2L
        return maxOf(fromKeyframe, yuvBound).coerceAtMost(MAX_INPUT_SIZE_CEILING_BYTES).toInt()
    }

    fun isSoftwareCodecName(
        name: String,
        isSoftwareOnlyFlag: Boolean? = null,
        isHardwareAcceleratedFlag: Boolean? = null,
    ): Boolean {
        if (isSoftwareOnlyFlag == true) return true
        val lower = name.trim().lowercase()
        if (lower.isEmpty()) return false
        for (prefix in SOFTWARE_PREFIXES) {
            if (lower.startsWith(prefix)) return true
        }
        if (lower.contains(".sw.") || lower.endsWith(".sw") || lower.contains("sw.dec")) {
            return true
        }
        if (isHardwareAcceleratedFlag == false) return true
        return false
    }

    /**
     * Returns vendor low-latency MediaFormat keys strictly matched to the codec's vendor prefix.
     * Unknown or software codecs receive an empty map (never sprayed blindly).
     */
    fun vendorLowLatencyKeysForCodec(codecName: String): Map<String, Int> {
        if (isSoftwareCodecName(codecName)) return emptyMap()
        val lower = codecName.trim().lowercase()
        val vendorSegment = when {
            lower.startsWith("c2.") -> lower.removePrefix("c2.").substringBefore('.')
            lower.startsWith("omx.") -> lower.removePrefix("omx.").substringBefore('.')
            else -> lower.substringBefore('.')
        }
        return when {
            vendorSegment == "qti" || vendorSegment == "qcom" ||
                vendorSegment.startsWith("qti") || vendorSegment.startsWith("qcom") -> {
                mapOf("vendor.qti-ext-dec-low-latency.enable" to 1)
            }
            vendorSegment == "hisi" || vendorSegment == "kirin" || vendorSegment == "huawei" ||
                vendorSegment.startsWith("hisi") || vendorSegment.startsWith("kirin") ||
                vendorSegment.startsWith("huawei") -> {
                mapOf("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req" to 1)
            }
            vendorSegment == "mtk" || vendorSegment.startsWith("mtk") -> {
                mapOf("vendor.mtk-ext-dec-low-latency.enable" to 1)
            }
            vendorSegment == "exynos" || vendorSegment == "sec" ||
                vendorSegment.startsWith("exynos") -> {
                mapOf("vendor.sec-ext-dec-low-latency.enable" to 1)
            }
            else -> emptyMap()
        }
    }

    /**
     * Ranks candidates for [mime]:
     * 1. Filters to matching MIME, non-blacklisted names, and `sizeSupported == true`.
     * 2. Hardware decoders before software decoders.
     * 3. Within HW: `sizeAndRateSupported` -> `supportsLowLatency` (when not skipping LL) -> non-alias -> Codec2 -> original order.
     * 4. Within SW: `sizeAndRateSupported` -> non-alias -> `c2.android.*` before `OMX.google.*` -> original order.
     */
    fun rankCandidates(
        candidates: List<CodecCandidate>,
        mime: String,
        blacklistedCodecs: Set<String> = emptySet(),
        skipLowLatency: Boolean = false,
    ): List<CodecCandidate> {
        val eligible = candidates.withIndex().filter { (_, c) ->
            c.mime.equals(mime, ignoreCase = true) &&
                c.name.isNotBlank() &&
                c.name !in blacklistedCodecs &&
                c.sizeSupported
        }
        val nonAliases = eligible.filter { !it.value.isAlias }
        val pool = if (nonAliases.isNotEmpty()) nonAliases else eligible

        return pool.sortedWith(
            compareBy<IndexedValue<CodecCandidate>>(
                { if (it.value.isSoftware) 1 else 0 },
                { if (it.value.sizeAndRateSupported) 0 else 1 },
                {
                    if (!it.value.isSoftware && !skipLowLatency) {
                        if (it.value.supportsLowLatency) 0 else 1
                    } else {
                        0
                    }
                },
                { if (it.value.isAlias) 1 else 0 },
                {
                    val lower = it.value.name.lowercase()
                    when {
                        lower.startsWith("c2.") -> 0
                        lower.startsWith("omx.") -> 1
                        else -> 2
                    }
                },
                { it.index },
            )
        ).map { it.value }
    }

    /**
     * Builds the ordered 4-step ladder plan:
     * - Prioritizes persisted positive last-good `(codecName, tier)` if unblacklisted (and allowed under `skipLowLatency`).
     * - HW candidates: `HW_LL` (skipped if `skipLowLatency`) -> `HW_STD` -> `HW_INLINE`
     * - SW candidates: `SW_STD` -> `SW_INLINE`
     */
    fun buildLadderPlan(
        candidates: List<CodecCandidate>,
        mime: String,
        blacklistedCodecs: Set<String> = emptySet(),
        blacklistedAttempts: Set<DecoderAttemptKey> = emptySet(),
        preferredHint: PreferredDecoderHint? = null,
        skipLowLatency: Boolean = false,
    ): List<DecoderPlanEntry> {
        val ranked = rankCandidates(
            candidates = candidates,
            mime = mime,
            blacklistedCodecs = blacklistedCodecs,
            skipLowLatency = skipLowLatency,
        )
        if (ranked.isEmpty()) return emptyList()

        val plan = ArrayList<DecoderPlanEntry>(ranked.size * 3)
        val seen = HashSet<DecoderAttemptKey>()

        fun addIfAllowed(candidate: CodecCandidate, tier: DecoderLadderTier, fromCache: Boolean) {
            if (tier == DecoderLadderTier.NONE) return
            if (tier == DecoderLadderTier.HW_LL && skipLowLatency) return
            if (tier.isSoftware != candidate.isSoftware) return
            val key = DecoderAttemptKey(candidate.name, tier)
            if (key in blacklistedAttempts || !seen.add(key)) return

            val usePlatformLl = tier == DecoderLadderTier.HW_LL && candidate.supportsLowLatency
            val vendorKeys = if (tier == DecoderLadderTier.HW_LL) {
                vendorLowLatencyKeysForCodec(candidate.name)
            } else {
                emptyMap()
            }
            plan.add(
                DecoderPlanEntry(
                    candidate = candidate,
                    tier = tier,
                    vendorLowLatencyKeys = vendorKeys,
                    usePlatformLowLatencyKey = usePlatformLl,
                    isFromPositiveCache = fromCache,
                )
            )
        }

        // 1. Persisted positive last-good (codecName, rung) first if still eligible & unblacklisted
        if (preferredHint != null) {
            val matched = ranked.firstOrNull { it.name == preferredHint.codecName }
            if (matched != null) {
                addIfAllowed(matched, preferredHint.tier, fromCache = true)
            }
        }

        // 2. HW candidates through HW_LL -> HW_STD -> HW_INLINE
        for (c in ranked) {
            if (c.isSoftware) continue
            if (!skipLowLatency) {
                addIfAllowed(c, DecoderLadderTier.HW_LL, fromCache = false)
            }
            addIfAllowed(c, DecoderLadderTier.HW_STD, fromCache = false)
            addIfAllowed(c, DecoderLadderTier.HW_INLINE, fromCache = false)
        }

        // 3. SW candidates through SW_STD -> SW_INLINE
        for (c in ranked) {
            if (!c.isSoftware) continue
            addIfAllowed(c, DecoderLadderTier.SW_STD, fromCache = false)
            addIfAllowed(c, DecoderLadderTier.SW_INLINE, fromCache = false)
        }

        return plan
    }

    /**
     * Enumerates regular Android MediaCodec decoders for [mime] and checks size / size+rate support.
     * When [cache] is provided, reuses the per-instance `(mime, width, height, fps)` entry.
     */
    fun enumerateSystemCodecs(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        cache: CodecListCache? = null,
    ): List<CodecCandidate> {
        if (cache != null) {
            return cache.getOrEnumerate(mime, width, height, fps)
        }
        return enumerateSystemCodecsUncached(mime, width, height, fps)
    }

    internal fun enumerateSystemCodecsUncached(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
    ): List<CodecCandidate> {
        val infos = try {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        } catch (_: Throwable) {
            return emptyList()
        }
        val out = ArrayList<CodecCandidate>()
        for (info in infos) {
            if (info == null || info.isEncoder) continue
            val supportsMime = try {
                info.supportedTypes.any { it.equals(mime, ignoreCase = true) }
            } catch (_: Throwable) {
                false
            }
            if (!supportsMime) continue

            val caps = try {
                info.getCapabilitiesForType(mime)
            } catch (_: Throwable) {
                null
            } ?: continue

            val videoCaps = caps.videoCapabilities
            val sizeSupported = try {
                videoCaps?.isSizeSupported(width, height) ?: true
            } catch (_: Throwable) {
                true
            }
            val sizeAndRateSupported = try {
                if (videoCaps != null && fps > 0) {
                    videoCaps.areSizeAndRateSupported(width, height, fps.toDouble())
                } else {
                    sizeSupported
                }
            } catch (_: Throwable) {
                sizeSupported
            }
            val supportsLowLatency = try {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                    caps.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)
            } catch (_: Throwable) {
                false
            }
            val isSoftwareOnlyFlag: Boolean? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try { info.isSoftwareOnly } catch (_: Throwable) { null }
            } else null
            val isHwAccelFlag: Boolean? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try { info.isHardwareAccelerated } catch (_: Throwable) { null }
            } else null
            val isAliasFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try { info.isAlias } catch (_: Throwable) { false }
            } else false

            val isSw = isSoftwareCodecName(
                name = info.name,
                isSoftwareOnlyFlag = isSoftwareOnlyFlag,
                isHardwareAcceleratedFlag = isHwAccelFlag,
            )
            out.add(
                CodecCandidate(
                    name = info.name,
                    mime = mime,
                    isSoftware = isSw,
                    isHardwareAccelerated = !isSw,
                    supportsLowLatency = supportsLowLatency,
                    sizeSupported = sizeSupported,
                    sizeAndRateSupported = sizeAndRateSupported,
                    isAlias = isAliasFlag,
                )
            )
        }
        return out
    }

    /**
     * Lightweight enumeration of all regular video decoder names for container compatibility detection.
     */
    fun enumerateSystemVideoDecoderNames(): List<String> {
        val infos = try {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        } catch (_: Throwable) {
            return emptyList()
        }
        val names = ArrayList<String>()
        for (info in infos) {
            if (info == null || info.isEncoder) continue
            val isVideo = try {
                info.supportedTypes.any { it.startsWith("video/", ignoreCase = true) }
            } catch (_: Throwable) {
                false
            }
            if (isVideo && info.name.isNotBlank()) {
                names.add(info.name)
            }
        }
        return names
    }
}
