package com.campusstream.android.media

import kotlin.math.ceil

enum class PacingMode(val maxQueueDepth: Int, val catchupRatio: Double) {
    SMOOTH(4, 0.58),
    BALANCED(2, 0.55),
    IMMEDIATE(1, 0.0);

    companion object {
        fun fromString(raw: String?): PacingMode = when (raw?.trim()?.uppercase()) {
            "BALANCED" -> BALANCED
            "IMMEDIATE" -> IMMEDIATE
            else -> SMOOTH
        }
    }
}

/**
 * Pure-Kotlin VSync frame pacer for remote desktop streams.
 *
 * Prevents Wi-Fi/UDP/TCP burst arrivals (2–4 frames decoded within 1–2ms) from being released
 * simultaneously into the display surface during a single display VSync — which otherwise silently
 * overwrites intermediate frames on the GPU consumer while inflating naive decoder FPS counters.
 *
 * Supports Moonlight-style [PacingMode] profiles:
 * - [PacingMode.SMOOTH]: depth 4, catchupRatio 0.58 (zero drops on 3–4 frame Wi-Fi bursts)
 * - [PacingMode.BALANCED]: depth 2, catchupRatio 0.55
 * - [PacingMode.IMMEDIATE]: depth 1, catchupRatio 0.0 (minimum latency)
 *
 * Container & software-decoder safeguards:
 * - [compatDepthCapEnabled] caps effective queue depth to <= 2 so small container / SW output pools
 *   never starve.
 * - 150ms Choreographer VSync stall watchdog automatically falls back to immediate release when
 *   background Choreographer callbacks stall in Android containers (e.g., DroI / HarmonyOS).
 */
class FramePacer(
    maxQueueDepth: Int = PacingMode.SMOOTH.maxQueueDepth,
    mode: PacingMode? = null,
    val vsyncStallThresholdNs: Long = DEFAULT_VSYNC_STALL_THRESHOLD_NS,
) {
    data class QueuedFrame(
        val bufferIndex: Int,
        val decodedAtNs: Long,
    )

    private val queue = ArrayDeque<QueuedFrame>()
    private var lastPresentedVsyncNs: Long = Long.MIN_VALUE
    private var firstPendingSinceNs: Long = Long.MIN_VALUE
    private var lastVsyncSeenNs: Long = Long.MIN_VALUE

    private var baseMaxQueueDepth: Int = (mode?.maxQueueDepth ?: maxQueueDepth).coerceAtLeast(1)

    var pacingMode: PacingMode = mode ?: when (maxQueueDepth) {
        PacingMode.BALANCED.maxQueueDepth -> PacingMode.BALANCED
        PacingMode.IMMEDIATE.maxQueueDepth -> PacingMode.IMMEDIATE
        else -> PacingMode.SMOOTH
    }
        private set

    var compatDepthCapEnabled: Boolean = false
        private set

    val maxQueueDepth: Int
        get() = if (compatDepthCapEnabled) {
            minOf(baseMaxQueueDepth, COMPAT_MAX_QUEUE_DEPTH).coerceAtLeast(1)
        } else {
            baseMaxQueueDepth.coerceAtLeast(1)
        }

    var catchupRatio: Double = mode?.catchupRatio ?: pacingMode.catchupRatio
        private set

    var targetFps: Int = 60
        set(value) {
            field = value.coerceIn(15, 120)
        }

    var pacingEnabled: Boolean = true

    var vsyncStallFallbackActive: Boolean = false
        private set

    var vsyncStallCount: Int = 0
        private set

    val isEffectivelyPacing: Boolean
        get() = pacingEnabled && !vsyncStallFallbackActive

    var pacingDroppedCount: Long = 0L
        private set

    var releasedCount: Long = 0L
        private set

    val pendingCount: Int
        get() = queue.size

    val targetIntervalNs: Long
        get() = 1_000_000_000L / targetFps.coerceIn(15, 120)

    fun setMode(newMode: PacingMode) {
        pacingMode = newMode
        baseMaxQueueDepth = newMode.maxQueueDepth.coerceAtLeast(1)
        catchupRatio = newMode.catchupRatio
    }

    /**
     * Enables or disables container / software-decoder depth cap (<= 2).
     * When [onDrop] is provided, immediately trims any excess queued frames.
     */
    fun setCompatMode(enabled: Boolean, onDrop: ((Int) -> Unit)? = null) {
        compatDepthCapEnabled = enabled
        if (onDrop != null) {
            trimToMaxDepth(onDrop)
        }
    }

    fun trimToMaxDepth(onDrop: (Int) -> Unit) {
        val cap = maxQueueDepth.coerceAtLeast(1)
        while (queue.size > cap) {
            val dropped = queue.removeFirst()
            pacingDroppedCount++
            onDrop(dropped.bufferIndex)
        }
        if (queue.isEmpty()) {
            firstPendingSinceNs = Long.MIN_VALUE
        }
    }

    fun onDecodedBuffer(
        index: Int,
        nowNs: Long,
        onRender: (Int) -> Unit,
        onDrop: (Int) -> Unit,
    ) {
        if (!pacingEnabled || vsyncStallFallbackActive) {
            releasedCount++
            lastPresentedVsyncNs = nowNs
            onRender(index)
            return
        }
        if (queue.isEmpty()) {
            firstPendingSinceNs = nowNs
        }
        queue.addLast(QueuedFrame(index, nowNs))
        trimToMaxDepth(onDrop)
        // Self-check for VSync stall even if no external watchdog runnable has fired yet.
        checkVsyncStall(nowNs, onRender, onDrop)
    }

    fun onVsync(vsyncTimeNs: Long, onRender: (Int) -> Unit): Boolean {
        lastVsyncSeenNs = vsyncTimeNs
        if (!pacingEnabled || vsyncStallFallbackActive || queue.isEmpty()) return false

        val intervalNs = targetIntervalNs
        if (lastPresentedVsyncNs != Long.MIN_VALUE) {
            val elapsed = vsyncTimeNs - lastPresentedVsyncNs
            val ratio = if (queue.size >= maxQueueDepth) catchupRatio else 0.72
            val minElapsed = (intervalNs * ratio).toLong()
            if (elapsed in 0L until minElapsed) {
                return false
            }
        }

        val frame = queue.removeFirst()
        lastPresentedVsyncNs = vsyncTimeNs
        if (queue.isEmpty()) {
            firstPendingSinceNs = Long.MIN_VALUE
        } else {
            firstPendingSinceNs = vsyncTimeNs
        }
        releasedCount++
        onRender(frame.bufferIndex)
        return true
    }

    /**
     * Checks whether decoded frames have been waiting >= [vsyncStallThresholdNs] (default 150ms)
     * without a VSync tick. When triggered, activates immediate-render fallback and drains the
     * latest frame immediately so output buffers cannot starve.
     */
    fun checkVsyncStall(
        nowNs: Long,
        onRender: (Int) -> Unit,
        onDrop: (Int) -> Unit,
    ): Boolean {
        if (!pacingEnabled || vsyncStallFallbackActive || queue.isEmpty()) return false
        val startNs = firstPendingSinceNs
        if (startNs == Long.MIN_VALUE) return false
        val refNs = if (lastVsyncSeenNs != Long.MIN_VALUE && lastVsyncSeenNs > startNs) {
            lastVsyncSeenNs
        } else {
            startNs
        }
        if (nowNs - refNs < vsyncStallThresholdNs) {
            return false
        }
        return forceImmediateFallback(nowNs, onRender, onDrop)
    }

    /**
     * Immediately engages VSync-stall immediate fallback (e.g. if Choreographer is unavailable on
     * a background thread or stalled >= 150ms) and drains any queued buffers.
     */
    fun forceImmediateFallback(
        nowNs: Long,
        onRender: (Int) -> Unit,
        onDrop: (Int) -> Unit,
    ): Boolean {
        val newlyActivated = !vsyncStallFallbackActive
        vsyncStallFallbackActive = true
        if (newlyActivated) {
            vsyncStallCount++
        }
        drainImmediate(nowNs, onRender, onDrop)
        return newlyActivated
    }

    fun clearVsyncFallback() {
        vsyncStallFallbackActive = false
        firstPendingSinceNs = Long.MIN_VALUE
    }

    fun drainImmediate(nowNs: Long, onRender: (Int) -> Unit, onDrop: (Int) -> Unit) {
        if (queue.isEmpty()) {
            firstPendingSinceNs = Long.MIN_VALUE
            return
        }
        while (queue.size > 1) {
            val stale = queue.removeFirst()
            pacingDroppedCount++
            onDrop(stale.bufferIndex)
        }
        val latest = queue.removeFirst()
        firstPendingSinceNs = Long.MIN_VALUE
        lastPresentedVsyncNs = nowNs
        releasedCount++
        onRender(latest.bufferIndex)
    }

    fun clear(onDrop: (Int) -> Unit) {
        while (queue.isNotEmpty()) {
            onDrop(queue.removeFirst().bufferIndex)
        }
        lastPresentedVsyncNs = Long.MIN_VALUE
        firstPendingSinceNs = Long.MIN_VALUE
    }

    fun resetStats() {
        pacingDroppedCount = 0L
        releasedCount = 0L
        lastPresentedVsyncNs = Long.MIN_VALUE
        firstPendingSinceNs = Long.MIN_VALUE
        lastVsyncSeenNs = Long.MIN_VALUE
        vsyncStallFallbackActive = false
        vsyncStallCount = 0
    }

    companion object {
        const val COMPAT_MAX_QUEUE_DEPTH = 2
        const val DEFAULT_VSYNC_STALL_THRESHOLD_NS = 150_000_000L
    }
}

/**
 * Thread-safe display draw tracker fed strictly from actual compositor updates
 * (`TextureView.SurfaceTextureListener.onSurfaceTextureUpdated`), guaranteeing honest display FPS
 * and p95/max inter-frame interval reporting.
 */
class SurfaceDrawMetrics {
    data class DrawSnapshot(
        val displayedCount: Int,
        val p95IntervalMs: Float,
        val maxIntervalMs: Float,
    )

    private val lock = Any()
    private var lastDrawNs: Long = 0L
    private var windowDrawCount: Int = 0
    private val windowIntervalsMs = ArrayList<Float>(128)

    fun onFrameDrawn(nowNs: Long = System.nanoTime()) {
        synchronized(lock) {
            windowDrawCount++
            if (lastDrawNs > 0L && nowNs > lastDrawNs) {
                val dtMs = (nowNs - lastDrawNs) / 1_000_000f
                if (dtMs in 0.5f..2000f) {
                    windowIntervalsMs.add(dtMs)
                }
            }
            lastDrawNs = nowNs
        }
    }

    fun consumeWindowSnapshot(): DrawSnapshot {
        val count: Int
        val samples: FloatArray
        synchronized(lock) {
            count = windowDrawCount
            windowDrawCount = 0
            samples = windowIntervalsMs.toFloatArray()
            windowIntervalsMs.clear()
        }
        if (samples.isEmpty()) {
            return DrawSnapshot(displayedCount = count, p95IntervalMs = 0f, maxIntervalMs = 0f)
        }
        samples.sort()
        val p95Idx = (ceil(samples.size * 0.95).toInt() - 1).coerceIn(0, samples.lastIndex)
        return DrawSnapshot(
            displayedCount = count,
            p95IntervalMs = samples[p95Idx],
            maxIntervalMs = samples[samples.lastIndex],
        )
    }

    fun reset() {
        synchronized(lock) {
            lastDrawNs = 0L
            windowDrawCount = 0
            windowIntervalsMs.clear()
        }
    }
}
