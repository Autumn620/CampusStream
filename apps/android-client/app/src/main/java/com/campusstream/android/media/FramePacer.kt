package com.campusstream.android.media

import kotlin.math.ceil

/**
 * Pure-Kotlin VSync frame pacer for remote desktop streams.
 *
 * Prevents Wi-Fi/TCP burst arrivals (2–4 frames decoded within 1–2ms) from being released
 * simultaneously into SurfaceTexture during a single display VSync — which otherwise silently
 * overwrites intermediate frames on the GPU consumer while inflating naive decoder FPS counters.
 *
 * Caps queued buffer depth to [maxQueueDepth] (default 2) so end-to-end latency stays bounded
 * at <= 1–2 VSync periods while delivering smooth 1-frame-per-interval cadence.
 */
class FramePacer(
    private val maxQueueDepth: Int = 2,
) {
    data class QueuedFrame(
        val bufferIndex: Int,
        val decodedAtNs: Long,
    )

    private val queue = ArrayDeque<QueuedFrame>()
    private var lastPresentedVsyncNs: Long = Long.MIN_VALUE

    var targetFps: Int = 60
        set(value) {
            field = value.coerceIn(15, 120)
        }

    var pacingEnabled: Boolean = true

    var pacingDroppedCount: Long = 0L
        private set

    var releasedCount: Long = 0L
        private set

    val pendingCount: Int
        get() = queue.size

    val targetIntervalNs: Long
        get() = 1_000_000_000L / targetFps.coerceIn(15, 120)

    fun onDecodedBuffer(
        index: Int,
        nowNs: Long,
        onRender: (Int) -> Unit,
        onDrop: (Int) -> Unit,
    ) {
        if (!pacingEnabled) {
            releasedCount++
            lastPresentedVsyncNs = nowNs
            onRender(index)
            return
        }
        queue.addLast(QueuedFrame(index, nowNs))
        while (queue.size > maxQueueDepth.coerceAtLeast(1)) {
            val dropped = queue.removeFirst()
            pacingDroppedCount++
            onDrop(dropped.bufferIndex)
        }
    }

    fun onVsync(vsyncTimeNs: Long, onRender: (Int) -> Unit): Boolean {
        if (!pacingEnabled || queue.isEmpty()) return false

        val intervalNs = targetIntervalNs
        if (lastPresentedVsyncNs != Long.MIN_VALUE) {
            val elapsed = vsyncTimeNs - lastPresentedVsyncNs
            val ratio = if (queue.size >= maxQueueDepth) 0.55 else 0.72
            val minElapsed = (intervalNs * ratio).toLong()
            if (elapsed in 0L until minElapsed) {
                return false
            }
        }

        val frame = queue.removeFirst()
        lastPresentedVsyncNs = vsyncTimeNs
        releasedCount++
        onRender(frame.bufferIndex)
        return true
    }

    fun drainImmediate(nowNs: Long, onRender: (Int) -> Unit, onDrop: (Int) -> Unit) {
        if (queue.isEmpty()) return
        while (queue.size > 1) {
            val stale = queue.removeFirst()
            pacingDroppedCount++
            onDrop(stale.bufferIndex)
        }
        val latest = queue.removeFirst()
        lastPresentedVsyncNs = nowNs
        releasedCount++
        onRender(latest.bufferIndex)
    }

    fun clear(onDrop: (Int) -> Unit) {
        while (queue.isNotEmpty()) {
            onDrop(queue.removeFirst().bufferIndex)
        }
        lastPresentedVsyncNs = Long.MIN_VALUE
    }

    fun resetStats() {
        pacingDroppedCount = 0L
        releasedCount = 0L
        lastPresentedVsyncNs = Long.MIN_VALUE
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
