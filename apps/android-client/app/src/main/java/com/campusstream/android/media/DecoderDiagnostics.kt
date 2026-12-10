package com.campusstream.android.media

/**
 * 4-step MediaCodec bring-up ladder tiers (plus NONE before configuration).
 */
enum class DecoderLadderTier(
    val wireName: String,
    val isSoftware: Boolean,
    val usesInlineCsd: Boolean,
    val usesLowLatency: Boolean,
) {
    HW_LL("HW_LL", isSoftware = false, usesInlineCsd = false, usesLowLatency = true),
    HW_STD("HW_STD", isSoftware = false, usesInlineCsd = false, usesLowLatency = false),
    HW_INLINE("HW_INLINE", isSoftware = false, usesInlineCsd = true, usesLowLatency = false),
    SW_STD("SW_STD", isSoftware = true, usesInlineCsd = false, usesLowLatency = false),
    SW_INLINE("SW_INLINE", isSoftware = true, usesInlineCsd = true, usesLowLatency = false),
    NONE("NONE", isSoftware = false, usesInlineCsd = false, usesLowLatency = false);

    companion object {
        fun fromWireName(raw: String?): DecoderLadderTier? {
            val norm = raw?.trim()?.uppercase() ?: return null
            return entries.firstOrNull { it.wireName == norm && it != NONE }
        }
    }
}

/**
 * Reason emitted when all HW+SW decoder candidates are exhausted for the incoming stream.
 */
enum class UnsupportedReason {
    HEVC,
    SIZE,
}

/**
 * Uniquely identifies a specific (codecName, tier) attempt on the bring-up ladder.
 */
data class DecoderAttemptKey(
    val codecName: String,
    val tier: DecoderLadderTier,
) {
    fun storageKey(): String = "$codecName|${tier.wireName}"
}

/**
 * Signal-split verdict for the zero-output watchdog (2.5s / >= 15 packets, plus 4.0s hard timeout).
 */
enum class WatchdogAction {
    NONE,
    HEALTHY,
    ESCALATE_CODEC,
    SUGGEST_RENDERER_FALLBACK,
}

/**
 * Pure evaluator for the decoder runtime watchdogs and 3-errors-in-5s blacklist policy.
 */
object DecoderWatchdogPolicy {
    const val WATCHDOG_MIN_ELAPSED_MS = 2_500L
    const val WATCHDOG_HARD_TIMEOUT_MS = 4_000L
    const val WATCHDOG_MIN_QUEUED_PACKETS = 15
    const val ERROR_WINDOW_MS = 5_000L
    const val ERROR_BLACKLIST_THRESHOLD = 3

    fun evaluateZeroOutputWatchdog(
        elapsedMs: Long,
        queuedPackets: Int,
        decodedFrames: Long,
        renderedFrames: Long,
    ): WatchdogAction {
        // Hard dead-codec timeout: catches codecs that never yield input buffers (queued == 0)
        // or stall inside small 4-8 buffer pools (queued < 15).
        if (elapsedMs >= WATCHDOG_HARD_TIMEOUT_MS) {
            return when {
                decodedFrames <= 0L -> WatchdogAction.ESCALATE_CODEC
                renderedFrames <= 0L -> WatchdogAction.SUGGEST_RENDERER_FALLBACK
                else -> WatchdogAction.HEALTHY
            }
        }
        if (elapsedMs < WATCHDOG_MIN_ELAPSED_MS || queuedPackets < WATCHDOG_MIN_QUEUED_PACKETS) {
            return WatchdogAction.NONE
        }
        return when {
            decodedFrames <= 0L -> WatchdogAction.ESCALATE_CODEC
            renderedFrames <= 0L -> WatchdogAction.SUGGEST_RENDERER_FALLBACK
            else -> WatchdogAction.HEALTHY
        }
    }

    fun shouldBlacklistOnErrors(errorTimestampsMs: Collection<Long>, nowMs: Long): Boolean {
        val cutoff = nowMs - ERROR_WINDOW_MS
        var recentCount = 0
        for (ts in errorTimestampsMs) {
            if (ts >= cutoff && ts <= nowMs + 1_000L) {
                recentCount++
            }
        }
        return recentCount >= ERROR_BLACKLIST_THRESHOLD
    }

    fun classifyExhaustionReason(isHevc: Boolean, width: Int, height: Int): UnsupportedReason? {
        return when {
            isHevc -> UnsupportedReason.HEVC
            width > 1920 || height > 1080 -> UnsupportedReason.SIZE
            else -> null
        }
    }
}

/**
 * Pure-Kotlin attempt & escalation state machine backing [HardwareVideoDecoder].
 *
 * Separating this state from Android `MediaCodec` makes dead-codec escalation, real render
 * confirmation (`OnFrameRenderedListener` / `notifySurfaceFrameDrawn`), stream-scoped blacklisting,
 * and 3-errors-in-5s policy 100% unit-testable on the JVM.
 */
class DecoderAttemptTracker {
    var activeCodecName: String = ""
        private set
    var activeTier: DecoderLadderTier = DecoderLadderTier.NONE
        private set
    var activeIsSoftware: Boolean = false
        private set
    var activeMime: String = ""
        private set

    var attemptStartedMs: Long = 0L
        private set
    var attemptQueuedPackets: Int = 0
        private set
    var attemptDecodedFrames: Long = 0L
        private set
    var attemptReleasedToSurfaceFrames: Long = 0L
        private set
    var attemptSurfaceRenderedFrames: Long = 0L
        private set

    var frameRenderedListenerRegistered: Boolean = false
        private set
    var surfaceIsTexture: Boolean = false
        private set
    var attemptSucceededEmitted: Boolean = false
        private set
    var rendererFallbackEmittedForAttempt: Boolean = false

    var totalDecoderErrors: Int = 0
        private set
    var totalStalls: Int = 0
        private set
    var lastError: String = ""
    var lastStreamSignature: String = ""
        private set
    var lastUnsupportedEmissionKey: String = ""

    val sessionBlacklistedAttempts = LinkedHashSet<DecoderAttemptKey>()
    val errorHistoryByAttempt = HashMap<DecoderAttemptKey, ArrayDeque<Long>>()

    val hasActiveAttempt: Boolean
        get() = activeCodecName.isNotEmpty() && activeTier != DecoderLadderTier.NONE && attemptStartedMs > 0L

    /**
     * True whenever a genuine compositor-render confirmation signal is available
     * (`OnFrameRenderedListener` registered OR TextureView `notifySurfaceFrameDrawn`).
     */
    val hasConfirmedRenderSource: Boolean
        get() = frameRenderedListenerRegistered || surfaceIsTexture || attemptSurfaceRenderedFrames > 0L

    val effectiveAttemptRenderedFrames: Long
        get() = if (hasConfirmedRenderSource) attemptSurfaceRenderedFrames else attemptReleasedToSurfaceFrames

    /**
     * Scopes session blacklist and error history to the incoming `(mime, width, height)` stream
     * signature. Returns `true` when the signature changed and session state was cleared.
     */
    fun onStreamSignature(streamSignature: String): Boolean {
        if (streamSignature == lastStreamSignature) return false
        lastStreamSignature = streamSignature
        sessionBlacklistedAttempts.clear()
        errorHistoryByAttempt.clear()
        lastUnsupportedEmissionKey = ""
        return true
    }

    /**
     * Starts a configured attempt and arms the watchdog timer at `mc.start()` (`nowMs`).
     */
    fun onAttemptStarted(
        codecName: String,
        tier: DecoderLadderTier,
        isSoftware: Boolean,
        mime: String,
        startedAtMs: Long,
        frameRenderedListenerRegistered: Boolean,
        surfaceIsTexture: Boolean,
    ) {
        activeCodecName = codecName
        activeTier = tier
        activeIsSoftware = isSoftware
        activeMime = mime
        attemptStartedMs = startedAtMs
        attemptQueuedPackets = 0
        attemptDecodedFrames = 0L
        attemptReleasedToSurfaceFrames = 0L
        attemptSurfaceRenderedFrames = 0L
        this.frameRenderedListenerRegistered = frameRenderedListenerRegistered
        this.surfaceIsTexture = surfaceIsTexture
        attemptSucceededEmitted = false
        rendererFallbackEmittedForAttempt = false
    }

    fun onAttemptCleared() {
        attemptStartedMs = 0L
        attemptQueuedPackets = 0
        attemptDecodedFrames = 0L
        attemptReleasedToSurfaceFrames = 0L
        attemptSurfaceRenderedFrames = 0L
        frameRenderedListenerRegistered = false
        attemptSucceededEmitted = false
    }

    fun onPacketQueued() {
        attemptQueuedPackets++
    }

    fun onFrameDecoded() {
        attemptDecodedFrames++
    }

    /**
     * Records a successful `releaseOutputBuffer(index, render = true)`.
     * Returns `true` (meaning `onDecoderSucceeded` should fire) ONLY in the legacy fallback case
     * where `OnFrameRenderedListener` registration failed AND the active surface is NOT TextureView.
     */
    fun onReleasedToSurface(): Boolean {
        attemptReleasedToSurfaceFrames++
        if (!hasConfirmedRenderSource && !attemptSucceededEmitted && hasActiveAttempt) {
            attemptSucceededEmitted = true
            return true
        }
        return false
    }

    /**
     * Records a confirmed compositor frame render from `OnFrameRenderedListener` or
     * `HardwareVideoDecoder.notifySurfaceFrameDrawn()`.
     * Returns `true` on the FIRST confirmed render of the active attempt (gates `onDecoderSucceeded`).
     */
    fun onConfirmedSurfaceRender(): Boolean {
        attemptSurfaceRenderedFrames++
        if (!attemptSucceededEmitted && hasActiveAttempt) {
            attemptSucceededEmitted = true
            return true
        }
        return false
    }

    /**
     * Records a runtime error (`onError`, `flush()`/`start()` throw, `pending_queue_overflow`,
     * `input_buffer_too_small`, `queueInputBuffer` throw). Returns the newly blacklisted
     * [DecoderAttemptKey] when the 3-in-5s threshold is reached, or `null` otherwise.
     */
    fun recordAttemptError(nowMs: Long, errorSummary: String): DecoderAttemptKey? {
        totalDecoderErrors++
        lastError = errorSummary
        if (activeCodecName.isEmpty() || activeTier == DecoderLadderTier.NONE) return null

        val key = DecoderAttemptKey(activeCodecName, activeTier)
        val history = errorHistoryByAttempt.getOrPut(key) { ArrayDeque() }
        history.addLast(nowMs)
        val cutoff = nowMs - DecoderWatchdogPolicy.ERROR_WINDOW_MS
        while (history.isNotEmpty() && history.first() < cutoff) {
            history.removeFirst()
        }
        if (DecoderWatchdogPolicy.shouldBlacklistOnErrors(history, nowMs)) {
            sessionBlacklistedAttempts.add(key)
            errorHistoryByAttempt.remove(key)
            return key
        }
        return null
    }

    fun recordConfigureFailure(attemptKey: DecoderAttemptKey, errorSummary: String) {
        totalDecoderErrors++
        lastError = errorSummary
        sessionBlacklistedAttempts.add(attemptKey)
    }

    fun recordStall(reason: String, blacklistActiveAttempt: Boolean): DecoderAttemptKey? {
        totalStalls++
        lastError = reason
        if (!blacklistActiveAttempt || activeCodecName.isEmpty() || activeTier == DecoderLadderTier.NONE) {
            return null
        }
        val key = DecoderAttemptKey(activeCodecName, activeTier)
        sessionBlacklistedAttempts.add(key)
        errorHistoryByAttempt.remove(key)
        return key
    }

    fun evaluateWatchdog(nowMs: Long): WatchdogAction {
        if (!hasActiveAttempt) return WatchdogAction.NONE
        val elapsedMs = (nowMs - attemptStartedMs).coerceAtLeast(0L)
        return DecoderWatchdogPolicy.evaluateZeroOutputWatchdog(
            elapsedMs = elapsedMs,
            queuedPackets = attemptQueuedPackets,
            decodedFrames = attemptDecodedFrames,
            renderedFrames = effectiveAttemptRenderedFrames,
        )
    }

    fun nextWatchdogDelayMs(nowMs: Long): Long? {
        if (!hasActiveAttempt) return null
        if (attemptDecodedFrames > 0L && effectiveAttemptRenderedFrames > 0L) return null
        val elapsedMs = (nowMs - attemptStartedMs).coerceAtLeast(0L)
        return when {
            elapsedMs < DecoderWatchdogPolicy.WATCHDOG_MIN_ELAPSED_MS -> {
                (DecoderWatchdogPolicy.WATCHDOG_MIN_ELAPSED_MS - elapsedMs)
                    .coerceIn(250L, DecoderWatchdogPolicy.WATCHDOG_MIN_ELAPSED_MS)
            }
            elapsedMs < DecoderWatchdogPolicy.WATCHDOG_HARD_TIMEOUT_MS -> {
                (DecoderWatchdogPolicy.WATCHDOG_HARD_TIMEOUT_MS - elapsedMs)
                    .coerceIn(200L, DecoderWatchdogPolicy.WATCHDOG_HARD_TIMEOUT_MS)
            }
            else -> 250L
        }
    }

    fun clearSessionBlacklist() {
        sessionBlacklistedAttempts.clear()
        errorHistoryByAttempt.clear()
        lastUnsupportedEmissionKey = ""
    }
}

/**
 * Structured live decoder telemetry surfaced to HUD, logs, and the "复制诊断" clipboard action.
 */
data class DecoderDiagnostics(
    val tier: String = DecoderLadderTier.NONE.wireName,
    val codecName: String = "",
    val isSoftware: Boolean = false,
    val width: Int = 0,
    val height: Int = 0,
    val decodedFrames: Long = 0L,
    val renderedFrames: Long = 0L,
    val decoderErrors: Int = 0,
    val stalls: Int = 0,
    val lastError: String = "",
    val mime: String = "",
    val fps: Int = 0,
    val containerMode: Boolean = false,
    val vsyncFallbackImmediate: Boolean = false,
    val surfaceFrameRateSkipped: Boolean = false,
    val blacklistedCount: Int = 0,
    val rendererHint: String = "",
    val timestampMs: Long = 0L,
) {
    fun shortStatusLabel(): String {
        val codecPart = codecName.ifBlank { "unconfigured" }
        val modePart = if (isSoftware) "SW" else "HW"
        return if (lastError.isNotBlank() && renderedFrames == 0L) {
            "$tier($modePart) · $codecPart · $lastError"
        } else {
            "$tier($modePart) · $codecPart"
        }
    }

    fun clipboardSummary(extraContext: Map<String, String> = emptyMap()): String {
        val sb = StringBuilder(256)
        sb.appendLine("CampusStream Decoder Diagnostics")
        sb.appendLine("tier=$tier mode=${if (isSoftware) "SW" else "HW"} codec=${codecName.ifBlank { "none" }} mime=${mime.ifBlank { "unknown" }}")
        sb.appendLine("video=${width}x${height}@${fps}fps decoded=$decodedFrames rendered=$renderedFrames")
        sb.appendLine("errors=$decoderErrors stalls=$stalls blacklisted=$blacklistedCount")
        sb.appendLine("containerCompat=$containerMode vsyncImmediateFallback=$vsyncFallbackImmediate skipSetFrameRate=$surfaceFrameRateSkipped")
        if (rendererHint.isNotBlank()) {
            sb.appendLine("rendererHint=$rendererHint")
        }
        if (lastError.isNotBlank()) {
            sb.appendLine("lastError=$lastError")
        }
        for ((k, v) in extraContext) {
            if (k.isNotBlank() && v.isNotBlank()) {
                sb.appendLine("$k=$v")
            }
        }
        return sb.toString().trimEnd()
    }
}
