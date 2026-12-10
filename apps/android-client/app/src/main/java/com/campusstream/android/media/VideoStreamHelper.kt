package com.campusstream.android.media

import java.io.ByteArrayOutputStream

enum class ContinuityDecision {
    ACCEPT_KEYFRAME,
    ACCEPT_DELTA,
    DROP_NEED_IDR,
}

/**
 * Result returned by [FrameContinuityGuard.accept].
 *
 * [newDiscontinuity] is true ONLY when an active GOP transitions into waiting-for-keyframe due to
 * a genuine mid-stream sequence gap. Waiting deltas arriving while already waiting for a keyframe
 * ALWAYS return `AcceptResult(DROP_NEED_IDR, newDiscontinuity = false)`.
 */
data class AcceptResult(
    val decision: ContinuityDecision,
    val newDiscontinuity: Boolean,
)

/**
 * Pure-Kotlin state machine enforcing strict GOP frame sequence continuity.
 * Once a delta frame is missing or rejected, all subsequent delta frames are dropped
 * until a fresh keyframe arrives so MediaCodec never decodes against missing reference frames.
 */
class FrameContinuityGuard {
    var lastAcceptedSeq: Long = -1L
        private set
    var waitingForKeyframe: Boolean = true
        private set
    var discontinuityCount: Long = 0L
        private set

    @Synchronized
    fun accept(seq: Long, isKeyframe: Boolean): AcceptResult {
        if (isKeyframe) {
            waitingForKeyframe = false
            lastAcceptedSeq = seq
            return AcceptResult(ContinuityDecision.ACCEPT_KEYFRAME, newDiscontinuity = false)
        }
        if (waitingForKeyframe) {
            lastAcceptedSeq = -1L
            return AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = false)
        }
        val expectedNext = if (lastAcceptedSeq >= 0L) ((lastAcceptedSeq + 1L) and 0xFFFF_FFFFL) else -1L
        if (lastAcceptedSeq >= 0L && seq == expectedNext) {
            lastAcceptedSeq = seq
            return AcceptResult(ContinuityDecision.ACCEPT_DELTA, newDiscontinuity = false)
        }
        discontinuityCount++
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
        return AcceptResult(ContinuityDecision.DROP_NEED_IDR, newDiscontinuity = true)
    }

    /**
     * Marks the stream as needing a fresh keyframe (e.g. after surface swap or codec reset).
     * By default does NOT increment network [discontinuityCount] so local decoder transitions
     * never masquerade as network packet loss.
     */
    @Synchronized
    fun markBroken(countAsDiscontinuity: Boolean = false): Boolean {
        val wasActive = !waitingForKeyframe
        if (wasActive && countAsDiscontinuity) {
            discontinuityCount++
        }
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
        return wasActive
    }

    @Synchronized
    fun reset() {
        waitingForKeyframe = true
        lastAcceptedSeq = -1L
        discontinuityCount = 0L
    }
}

/**
 * Per-stream Annex-B parameter-set cache (H.264 SPS/PPS and HEVC VPS/SPS/PPS) ensuring inline-CSD
 * keyframes always carry parameter sets even when the encoder omits them on subsequent IDRs.
 *
 * Scans Annex-B NAL headers in-place without allocating/copying video slice payloads, and prepends
 * ONLY the individually missing parameter sets.
 */
class ParameterSetCache {
    private var h264Sps: ByteArray? = null
    private var h264Pps: ByteArray? = null
    private var hevcVps: ByteArray? = null
    private var hevcSps: ByteArray? = null
    private var hevcPps: ByteArray? = null

    @Synchronized
    fun updateFromAnnexB(annexB: ByteArray, isHevc: Boolean) {
        if (annexB.isEmpty()) return
        if (!isHevc) {
            var spsBuf: ByteArrayOutputStream? = null
            var ppsBuf: ByteArrayOutputStream? = null
            VideoStreamHelper.forEachAnnexBNalRange(annexB) { nalStart, nalEnd ->
                when (annexB[nalStart].toInt() and 0x1F) {
                    7 -> {
                        val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                    8 -> {
                        val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                }
            }
            spsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { h264Sps = it }
            ppsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { h264Pps = it }
        } else {
            var vpsBuf: ByteArrayOutputStream? = null
            var spsBuf: ByteArrayOutputStream? = null
            var ppsBuf: ByteArrayOutputStream? = null
            VideoStreamHelper.forEachAnnexBNalRange(annexB) { nalStart, nalEnd ->
                when ((annexB[nalStart].toInt() ushr 1) and 0x3F) {
                    32 -> {
                        val out = vpsBuf ?: ByteArrayOutputStream().also { vpsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                    33 -> {
                        val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                    34 -> {
                        val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                }
            }
            vpsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcVps = it }
            spsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcSps = it }
            ppsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcPps = it }
        }
    }

    @Synchronized
    fun getCachedCsdBuffers(isHevc: Boolean): Pair<ByteArray?, ByteArray?> {
        if (!isHevc) {
            return h264Sps?.copyOf() to h264Pps?.copyOf()
        }
        val vps = hevcVps
        val sps = hevcSps
        val pps = hevcPps
        if (vps == null && sps == null && pps == null) return null to null
        val combined = ByteArrayOutputStream()
        vps?.let { combined.write(it) }
        sps?.let { combined.write(it) }
        pps?.let { combined.write(it) }
        return combined.toByteArray().takeIf { it.isNotEmpty() } to null
    }

    @Synchronized
    fun ensureKeyframeHasCsd(payload: ByteArray, isHevc: Boolean): ByteArray {
        if (payload.isEmpty()) return payload

        if (!isHevc) {
            var hasSps = false
            var hasPps = false
            var spsBuf: ByteArrayOutputStream? = null
            var ppsBuf: ByteArrayOutputStream? = null
            VideoStreamHelper.forEachAnnexBNalRange(payload) { nalStart, nalEnd ->
                when (payload[nalStart].toInt() and 0x1F) {
                    7 -> {
                        hasSps = true
                        val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(payload, nalStart, nalEnd - nalStart)
                    }
                    8 -> {
                        hasPps = true
                        val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                        out.write(VideoStreamHelper.ANNEXB_START_CODE)
                        out.write(payload, nalStart, nalEnd - nalStart)
                    }
                }
            }
            spsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { h264Sps = it }
            ppsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { h264Pps = it }

            val missingSps = if (!hasSps) h264Sps else null
            val missingPps = if (!hasPps) h264Pps else null
            if (missingSps == null && missingPps == null) return payload

            val out = ByteArrayOutputStream((missingSps?.size ?: 0) + (missingPps?.size ?: 0) + payload.size)
            missingSps?.let { out.write(it) }
            missingPps?.let { out.write(it) }
            out.write(payload)
            return out.toByteArray()
        }

        var hasVps = false
        var hasSps = false
        var hasPps = false
        var vpsBuf: ByteArrayOutputStream? = null
        var spsBuf: ByteArrayOutputStream? = null
        var ppsBuf: ByteArrayOutputStream? = null
        VideoStreamHelper.forEachAnnexBNalRange(payload) { nalStart, nalEnd ->
            when ((payload[nalStart].toInt() ushr 1) and 0x3F) {
                32 -> {
                    hasVps = true
                    val out = vpsBuf ?: ByteArrayOutputStream().also { vpsBuf = it }
                    out.write(VideoStreamHelper.ANNEXB_START_CODE)
                    out.write(payload, nalStart, nalEnd - nalStart)
                }
                33 -> {
                    hasSps = true
                    val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                    out.write(VideoStreamHelper.ANNEXB_START_CODE)
                    out.write(payload, nalStart, nalEnd - nalStart)
                }
                34 -> {
                    hasPps = true
                    val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                    out.write(VideoStreamHelper.ANNEXB_START_CODE)
                    out.write(payload, nalStart, nalEnd - nalStart)
                }
            }
        }
        vpsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcVps = it }
        spsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcSps = it }
        ppsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }?.let { hevcPps = it }

        val missingVps = if (!hasVps) hevcVps else null
        val missingSps = if (!hasSps) hevcSps else null
        val missingPps = if (!hasPps) hevcPps else null
        if (missingVps == null && missingSps == null && missingPps == null) return payload

        val out = ByteArrayOutputStream(
            (missingVps?.size ?: 0) + (missingSps?.size ?: 0) + (missingPps?.size ?: 0) + payload.size
        )
        missingVps?.let { out.write(it) }
        missingSps?.let { out.write(it) }
        missingPps?.let { out.write(it) }
        out.write(payload)
        return out.toByteArray()
    }

    @Synchronized
    fun clear() {
        h264Sps = null
        h264Pps = null
        hevcVps = null
        hevcSps = null
        hevcPps = null
    }
}

object VideoStreamHelper {

    internal val ANNEXB_START_CODE = byteArrayOf(0x00, 0x00, 0x00, 0x01)

    private val defaultCache = ParameterSetCache()

    /**
     * Zero-copy Annex-B NAL scanner invoking [action] with `(nalStart, nalEnd)` offsets inside
     * [annexB] without allocating or copying video slice payloads.
     */
    internal inline fun forEachAnnexBNalRange(
        annexB: ByteArray,
        action: (nalStart: Int, nalEnd: Int) -> Unit,
    ) {
        val len = annexB.size
        if (len < 3) return
        var prevNalStart = -1
        var i = 0
        while (i <= len - 3) {
            if (annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte()) {
                val scLen = when {
                    i + 3 < len && annexB[i + 2] == 0.toByte() && annexB[i + 3] == 1.toByte() -> 4
                    annexB[i + 2] == 1.toByte() -> 3
                    else -> 0
                }
                if (scLen > 0) {
                    if (prevNalStart >= 0 && i > prevNalStart) {
                        action(prevNalStart, i)
                    }
                    prevNalStart = i + scLen
                    i += scLen
                    continue
                }
            }
            i++
        }
        if (prevNalStart >= 0 && len > prevNalStart) {
            action(prevNalStart, len)
        }
    }

    fun splitAnnexBNals(annexB: ByteArray): List<ByteArray> {
        if (annexB.isEmpty()) return emptyList()
        val out = ArrayList<ByteArray>()
        forEachAnnexBNalRange(annexB) { nalStart, nalEnd ->
            out.add(annexB.copyOfRange(nalStart, nalEnd))
        }
        return out
    }

    /**
     * Ensures [payload] contains Annex-B SPS/PPS (H.264) or VPS/SPS/PPS (HEVC), caching any
     * parameter sets discovered in [payload] and prepending ONLY missing cached parameter sets.
     */
    fun ensureKeyframeHasCsd(
        payload: ByteArray,
        isHevc: Boolean,
        cache: ParameterSetCache = defaultCache,
    ): ByteArray = cache.ensureKeyframeHasCsd(payload, isHevc)

    fun resetCsdCache() {
        defaultCache.clear()
    }

    /**
     * Extract MediaCodec csd-0 / csd-1 buffers (with 4-byte Annex-B start codes) from a keyframe payload.
     * H.264: Pair(SPS, PPS). HEVC: Pair(VPS + SPS + PPS concatenated in csd-0, null).
     */
    fun extractCsdBuffers(annexB: ByteArray, isHevc: Boolean): Pair<ByteArray?, ByteArray?> {
        if (annexB.isEmpty()) return null to null

        if (!isHevc) {
            var spsBuf: ByteArrayOutputStream? = null
            var ppsBuf: ByteArrayOutputStream? = null
            forEachAnnexBNalRange(annexB) { nalStart, nalEnd ->
                when (annexB[nalStart].toInt() and 0x1F) {
                    7 -> {
                        val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                        out.write(ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                    8 -> {
                        val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                        out.write(ANNEXB_START_CODE)
                        out.write(annexB, nalStart, nalEnd - nalStart)
                    }
                }
            }
            val csd0 = spsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }
            val csd1 = ppsBuf?.toByteArray()?.takeIf { it.isNotEmpty() }
            return csd0 to csd1
        }

        var vpsBuf: ByteArrayOutputStream? = null
        var spsBuf: ByteArrayOutputStream? = null
        var ppsBuf: ByteArrayOutputStream? = null
        forEachAnnexBNalRange(annexB) { nalStart, nalEnd ->
            when ((annexB[nalStart].toInt() ushr 1) and 0x3F) {
                32 -> {
                    val out = vpsBuf ?: ByteArrayOutputStream().also { vpsBuf = it }
                    out.write(ANNEXB_START_CODE)
                    out.write(annexB, nalStart, nalEnd - nalStart)
                }
                33 -> {
                    val out = spsBuf ?: ByteArrayOutputStream().also { spsBuf = it }
                    out.write(ANNEXB_START_CODE)
                    out.write(annexB, nalStart, nalEnd - nalStart)
                }
                34 -> {
                    val out = ppsBuf ?: ByteArrayOutputStream().also { ppsBuf = it }
                    out.write(ANNEXB_START_CODE)
                    out.write(annexB, nalStart, nalEnd - nalStart)
                }
            }
        }
        if (vpsBuf == null && spsBuf == null && ppsBuf == null) {
            return null to null
        }
        val combined = ByteArrayOutputStream()
        vpsBuf?.let { combined.write(it.toByteArray()) }
        spsBuf?.let { combined.write(it.toByteArray()) }
        ppsBuf?.let { combined.write(it.toByteArray()) }
        return combined.toByteArray().takeIf { it.isNotEmpty() } to null
    }
}
