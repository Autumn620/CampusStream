package com.campusstream.android.media

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.view.Choreographer
import android.view.Surface
import com.campusstream.android.protocol.CrPacket
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Asynchronous MediaCodec H.264/HEVC decoder running on a dedicated high-priority HandlerThread.
 *
 * Features:
 * - Pure GOP continuity guard ([FrameContinuityGuard]) that NEVER reports waiting deltas or
 *   local decoder faults as network packet loss.
 * - 4-step format bring-up ladder via [VideoCodecSelector] (`HW_LL` -> `HW_STD` -> `HW_INLINE` ->
 *   `SW_STD` / `SW_INLINE`) with persisted last-good prioritization, stream-scoped blacklisting,
 *   and dynamic `KEY_MAX_INPUT_SIZE` on LL/STD rungs (keeping `*_INLINE` bare).
 * - Container / HarmonyOS compatibility mode skipping `HW_LL` and `Surface.setFrameRate()`,
 *   capping pacer depth <= 2, and enforcing a 150ms Choreographer VSync stall watchdog.
 * - Real compositor render confirmation via `OnFrameRenderedListener` and [notifySurfaceFrameDrawn]
 *   gating `onDecoderSucceeded` and the signal-split zero-output watchdog (2.5s & >= 15 packets,
 *   plus 4.0s dead-codec hard timeout armed at `MediaCodec.start()`).
 */
class HardwareVideoDecoder(
    private val onNeedIdr: () -> Unit,
    private val onVideoSizeChanged: (width: Int, height: Int) -> Unit,
    private val onContinuityBreak: (() -> Unit)? = null,
    private val onFrameRendered: ((renderTimeNs: Long) -> Unit)? = null,
    private val onNetworkDiscontinuity: (() -> Unit)? = null,
    private val onDecoderDiagnostics: ((DecoderDiagnostics) -> Unit)? = null,
    private val onRendererFallbackSuggested: ((reason: String) -> Unit)? = null,
    private val onCodecUnsupported: ((reason: UnsupportedReason) -> Unit)? = null,
    private val onDecoderSucceeded: ((codecName: String, tier: DecoderLadderTier, mime: String) -> Unit)? = null,
    private val onCodecBlacklisted: ((codecName: String, tier: DecoderLadderTier, reason: String) -> Unit)? = null,
    initialHarmonyCompatMode: Boolean = false,
    initialContainerCompat: ContainerCompatReport? = null,
    initialBlacklistedCodecs: Set<String> = emptySet(),
    initialPreferredDecoder: ((mime: String) -> PreferredDecoderHint?)? = null,
) {
    private val alive = AtomicBoolean(true)
    private val continuityGuard = FrameContinuityGuard()
    private val csdCache = ParameterSetCache()
    private val codecListCache = CodecListCache()
    private val attemptTracker = DecoderAttemptTracker()
    private val decodedWindowCounter = AtomicInteger(0)
    private val presentedWindowCounter = AtomicInteger(0)
    private val totalDecodedCounter = AtomicLong(0L)
    private val totalRenderedCounter = AtomicLong(0L)
    private val totalConfirmedRenderedCounter = AtomicLong(0L)
    private val framePacer = FramePacer(mode = PacingMode.SMOOTH)

    val containerCompatReport: ContainerCompatReport by lazy(LazyThreadSafetyMode.SYNCHRONIZED) {
        initialContainerCompat ?: ContainerCompatDetector.detect(
            codecNames = VideoCodecSelector.enumerateSystemVideoDecoderNames(),
        )
    }

    @Volatile
    var harmonyCompatMode: Boolean = initialHarmonyCompatMode
        private set

    @Volatile
    var currentCodec: String = "h264"
        private set

    @Volatile
    var pacingEnabled: Boolean = true
        private set

    @Volatile
    var pacingMode: PacingMode = PacingMode.SMOOTH
        private set

    @Volatile
    private var preferredDecoderProvider: ((mime: String) -> PreferredDecoderHint?)? = initialPreferredDecoder

    @Volatile
    private var persistedBlacklistedCodecs: Set<String> = initialBlacklistedCodecs.toSet()

    @Volatile
    private var latestDiagnostics: DecoderDiagnostics = DecoderDiagnostics()

    private val isContainerOrCompat: Boolean
        get() = harmonyCompatMode || containerCompatReport.isLikelyContainer

    private val codecThread = HandlerThread("CampusVideoCodec", Process.THREAD_PRIORITY_URGENT_DISPLAY).apply {
        start()
    }
    private val codecHandler = Handler(codecThread.looper)

    // Accessed strictly on codecHandler thread
    private var surface: Surface? = null
    private var surfaceIsTexture: Boolean = false
    private var codec: MediaCodec? = null
    private var codecChoreographer: Choreographer? = null
    private var vsyncScheduled = false
    private var vsyncWatchdogScheduled = false
    private var zeroOutputWatchdogScheduled = false

    private var configuredMime: String? = null
    private var configuredWidth = 0
    private var configuredHeight = 0
    private var configuredFps = 0
    private var flushBeforeNextKeyframe = false
    private var queueOverflowed = false
    private var lastPtsUs = 0L

    private var lastRendererHint: String = ""
    private var surfaceFrameRateSkipped: Boolean = false
    private var surfaceFaultDetectedOnCurrentSurface: Boolean = false
    private var surfaceFaultFallbackEmitted: Boolean = false
    private var everRegisteredConfirmedRenderSource: Boolean = false

    private val availableInputIndices = ArrayDeque<Int>()
    private val pendingPackets = ArrayDeque<CrPacket.Video>()

    private val vsyncCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNs: Long) {
            vsyncScheduled = false
            cancelVsyncWatchdogLocked()
            val mc = codec
            if (!alive.get() || mc == null || surface == null || !framePacer.isEffectivelyPacing) {
                return
            }
            framePacer.onVsync(frameTimeNs) { idx ->
                releaseBufferNow(mc, idx, render = true)
            }
            if (alive.get() && codec != null && surface != null &&
                framePacer.isEffectivelyPacing && framePacer.pendingCount > 0
            ) {
                ensureVsyncScheduled()
            }
        }
    }

    private val vsyncWatchdogRunnable = Runnable {
        vsyncWatchdogScheduled = false
        val mc = codec
        if (!alive.get() || mc == null || surface == null || !framePacer.isEffectivelyPacing) {
            return@Runnable
        }
        val stalled = framePacer.checkVsyncStall(
            nowNs = System.nanoTime(),
            onRender = { idx -> releaseBufferNow(mc, idx, render = true) },
            onDrop = { idx -> releaseBufferNow(mc, idx, render = false) },
        )
        if (stalled) {
            stopVsyncLocked()
            attemptTracker.recordStall("vsync_stall_150ms_immediate_fallback", blacklistActiveAttempt = false)
            emitDiagnosticsLocked()
        } else if (framePacer.pendingCount > 0 && framePacer.isEffectivelyPacing) {
            scheduleVsyncWatchdogLocked()
        }
    }

    private val zeroOutputWatchdogRunnable = Runnable {
        zeroOutputWatchdogScheduled = false
        if (!alive.get() || codec == null) return@Runnable
        evaluateZeroOutputWatchdogLocked()
    }

    val droppedFrames: Long
        get() = continuityGuard.discontinuityCount

    val pacingDroppedFrames: Long
        get() = framePacer.pacingDroppedCount

    val totalRenderedFrames: Long
        get() = totalRenderedCounter.get()

    fun getDiagnosticsSnapshot(): DecoderDiagnostics = latestDiagnostics

    fun consumeDecodedFrames(): Int = decodedWindowCounter.getAndSet(0)

    fun consumeRenderedFrames(): Int = presentedWindowCounter.getAndSet(0)

    /**
     * Thread-safe compositor confirmation signal invoked from `TextureView.onSurfaceTextureUpdated`
     * so Texture mode confirms actual rendered output even when `OnFrameRenderedListener` does not
     * fire (e.g. software decoders inside Android containers).
     */
    fun notifySurfaceFrameDrawn() {
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get() || codec == null) return@post
            handleConfirmedRenderLocked()
        }
    }

    fun setHarmonyCompatMode(enabled: Boolean) {
        harmonyCompatMode = enabled
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            val compatActive = isContainerOrCompat || attemptTracker.activeIsSoftware
            val mc = codec
            framePacer.setCompatMode(compatActive) { idx ->
                if (mc != null) releaseBufferNow(mc, idx, render = false)
            }
            emitDiagnosticsLocked()
        }
    }

    fun setPreferredDecoderProvider(provider: ((mime: String) -> PreferredDecoderHint?)?) {
        preferredDecoderProvider = provider
    }

    fun setPersistedBlacklistedCodecs(codecs: Set<String>) {
        persistedBlacklistedCodecs = codecs.toSet()
    }

    fun clearSessionBlacklist() {
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            attemptTracker.clearSessionBlacklist()
            codecListCache.clear()
            surfaceFaultDetectedOnCurrentSurface = false
            surfaceFaultFallbackEmitted = false
            emitDiagnosticsLocked()
        }
    }

    fun setPacingMode(mode: PacingMode) {
        pacingMode = mode
        val enablePacing = mode != PacingMode.IMMEDIATE
        pacingEnabled = enablePacing
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            framePacer.setMode(mode)
            framePacer.pacingEnabled = enablePacing
            val mc = codec
            if (!enablePacing) {
                stopVsyncLocked()
                if (mc != null) {
                    framePacer.drainImmediate(
                        nowNs = System.nanoTime(),
                        onRender = { idx -> releaseBufferNow(mc, idx, render = true) },
                        onDrop = { idx -> releaseBufferNow(mc, idx, render = false) },
                    )
                } else {
                    framePacer.clear {}
                }
            } else {
                if (mc != null) {
                    framePacer.trimToMaxDepth { idx -> releaseBufferNow(mc, idx, render = false) }
                }
                if (mc != null && surface != null && framePacer.pendingCount > 0) {
                    ensureVsyncScheduled()
                }
            }
        }
    }

    fun setTargetFps(fps: Int) {
        val clamped = fps.coerceIn(30, 120)
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            framePacer.targetFps = clamped
            if (configuredFps != clamped) {
                configuredFps = clamped
                surface?.let { applySurfaceFrameRate(it, clamped) }
            }
        }
    }

    fun setPacingEnabled(enabled: Boolean) {
        pacingEnabled = enabled
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            framePacer.pacingEnabled = enabled
            if (!enabled) {
                stopVsyncLocked()
                val mc = codec
                if (mc != null) {
                    framePacer.drainImmediate(
                        nowNs = System.nanoTime(),
                        onRender = { idx -> releaseBufferNow(mc, idx, render = true) },
                        onDrop = { idx -> releaseBufferNow(mc, idx, render = false) },
                    )
                } else {
                    framePacer.clear {}
                }
            } else if (codec != null && surface != null && framePacer.pendingCount > 0) {
                ensureVsyncScheduled()
            }
        }
    }

    fun setSurface(newSurface: Surface?, isTextureSurface: Boolean = false) {
        if (!alive.get()) return
        runOnCodecThreadSync {
            if (surface === newSurface && surfaceIsTexture == isTextureSurface) return@runOnCodecThreadSync
            surface = newSurface
            surfaceIsTexture = isTextureSurface
            if (surfaceFaultDetectedOnCurrentSurface && newSurface != null) {
                // Previous failures were caused by a faulty Surface (e.g. SurfaceView in container);
                // allow the new Surface (e.g. TextureView) to retry cleanly.
                attemptTracker.clearSessionBlacklist()
            }
            surfaceFaultDetectedOnCurrentSurface = false
            surfaceFaultFallbackEmitted = false
            attemptTracker.rendererFallbackEmittedForAttempt = false
            lastRendererHint = ""
            releaseCodecOnly()
            continuityGuard.markBroken(countAsDiscontinuity = false)
            flushBeforeNextKeyframe = true
            if (newSurface != null && pendingPackets.isNotEmpty()) {
                drainPendingInputs()
            } else if (newSurface != null) {
                onNeedIdr()
            }
        }
    }

    fun enqueue(pkt: CrPacket.Video) {
        if (!alive.get()) return
        codecHandler.post {
            if (!alive.get()) return@post
            onPacketOnCodecThread(pkt)
        }
    }

    private fun notifyNetworkDiscontinuity() {
        val cb = onNetworkDiscontinuity ?: onContinuityBreak
        cb?.invoke()
    }

    private fun handleConfirmedRenderLocked() {
        everRegisteredConfirmedRenderSource = true
        totalConfirmedRenderedCounter.incrementAndGet()
        if (attemptTracker.onConfirmedSurfaceRender()) {
            cancelZeroOutputWatchdogLocked()
            onDecoderSucceeded?.invoke(
                attemptTracker.activeCodecName,
                attemptTracker.activeTier,
                configuredMime.orEmpty(),
            )
            emitDiagnosticsLocked()
        }
    }

    private fun releaseBufferNow(mc: MediaCodec, index: Int, render: Boolean) {
        try {
            mc.releaseOutputBuffer(index, render)
            if (render) {
                // Keep presentedWindowCounter (HUD FPS) on release.
                presentedWindowCounter.incrementAndGet()
                totalRenderedCounter.incrementAndGet()
                // Only confirm render from releaseOutputBuffer in the rare legacy fallback where
                // OnFrameRenderedListener registration failed AND the surface is not TextureView.
                if (attemptTracker.onReleasedToSurface()) {
                    cancelZeroOutputWatchdogLocked()
                    onDecoderSucceeded?.invoke(
                        attemptTracker.activeCodecName,
                        attemptTracker.activeTier,
                        configuredMime.orEmpty(),
                    )
                    emitDiagnosticsLocked()
                }
            }
        } catch (e: Exception) {
            attemptTracker.recordAttemptError(
                nowMs = SystemClock.elapsedRealtime(),
                errorSummary = "releaseOutputBuffer(render=$render): ${e.javaClass.simpleName}: ${e.message.orEmpty()}".trim(),
            )?.let { badKey ->
                onCodecBlacklisted?.invoke(badKey.codecName, badKey.tier, attemptTracker.lastError)
            }
        }
    }

    private fun ensureVsyncScheduled() {
        if (!alive.get() || codec == null || surface == null || !framePacer.isEffectivelyPacing) {
            return
        }
        if (vsyncScheduled) {
            if (framePacer.pendingCount > 0) {
                scheduleVsyncWatchdogLocked()
            }
            return
        }
        val ch = try {
            codecChoreographer ?: Choreographer.getInstance().also { codecChoreographer = it }
        } catch (_: Throwable) {
            null
        }
        if (ch == null) {
            val mc = codec
            val newlyActivated = framePacer.forceImmediateFallback(
                nowNs = System.nanoTime(),
                onRender = { idx -> if (mc != null) releaseBufferNow(mc, idx, render = true) },
                onDrop = { idx -> if (mc != null) releaseBufferNow(mc, idx, render = false) },
            )
            if (newlyActivated) {
                attemptTracker.recordStall("choreographer_unavailable_immediate_fallback", blacklistActiveAttempt = false)
                emitDiagnosticsLocked()
            }
            return
        }
        vsyncScheduled = true
        ch.postFrameCallback(vsyncCallback)
        if (framePacer.pendingCount > 0) {
            scheduleVsyncWatchdogLocked()
        }
    }

    private fun scheduleVsyncWatchdogLocked() {
        if (vsyncWatchdogScheduled || !alive.get()) return
        vsyncWatchdogScheduled = true
        codecHandler.postDelayed(vsyncWatchdogRunnable, VSYNC_WATCHDOG_DELAY_MS)
    }

    private fun cancelVsyncWatchdogLocked() {
        if (!vsyncWatchdogScheduled) return
        vsyncWatchdogScheduled = false
        codecHandler.removeCallbacks(vsyncWatchdogRunnable)
    }

    private fun scheduleZeroOutputWatchdogLocked(delayMs: Long) {
        if (zeroOutputWatchdogScheduled || !alive.get()) return
        zeroOutputWatchdogScheduled = true
        codecHandler.postDelayed(zeroOutputWatchdogRunnable, delayMs)
    }

    private fun cancelZeroOutputWatchdogLocked() {
        if (!zeroOutputWatchdogScheduled) return
        zeroOutputWatchdogScheduled = false
        codecHandler.removeCallbacks(zeroOutputWatchdogRunnable)
    }

    private fun stopVsyncLocked() {
        vsyncScheduled = false
        cancelVsyncWatchdogLocked()
        try {
            codecChoreographer?.removeFrameCallback(vsyncCallback)
        } catch (_: Exception) {
        }
    }

    private fun clearPacedBuffers(mc: MediaCodec?) {
        stopVsyncLocked()
        framePacer.clear { idx ->
            if (mc != null) {
                releaseBufferNow(mc, idx, render = false)
            }
        }
    }

    private fun onPacketOnCodecThread(pkt: CrPacket.Video) {
        if (surface == null) return

        if (pkt.isKeyframe) {
            val iter = pendingPackets.iterator()
            while (iter.hasNext()) {
                if (!iter.next().isKeyframe) iter.remove()
            }
            queueOverflowed = false
            pendingPackets.addLast(pkt)
            drainPendingInputs()
            return
        }

        if (queueOverflowed) return

        if (pendingPackets.size >= MAX_PENDING_PACKETS) {
            pendingPackets.clear()
            queueOverflowed = true
            if (codec != null) {
                handleCodecErrorLocked("pending_queue_overflow(size=$MAX_PENDING_PACKETS)", requestIdr = true)
            } else {
                continuityGuard.markBroken(countAsDiscontinuity = false)
                onNeedIdr()
            }
            return
        }

        pendingPackets.addLast(pkt)
        drainPendingInputs()
    }

    private fun drainPendingInputs() {
        while (pendingPackets.isNotEmpty()) {
            val targetSurface = surface
            if (targetSurface == null || !targetSurface.isValid) return

            val pkt = pendingPackets.first()
            val isHevc = pkt.codec == "hevc"
            val mime = if (isHevc) MediaFormat.MIMETYPE_VIDEO_HEVC else MediaFormat.MIMETYPE_VIDEO_AVC
            val w = pkt.width.coerceAtLeast(64)
            val h = pkt.height.coerceAtLeast(64)
            val fps = pkt.fps.coerceIn(30, 120)
            currentCodec = pkt.codec

            val streamSignature = "$mime:${w}x${h}"
            if (attemptTracker.onStreamSignature(streamSignature)) {
                csdCache.clear()
            }

            val needsConfigure =
                codec == null || mime != configuredMime || w != configuredWidth || h != configuredHeight

            if (needsConfigure) {
                if (!pkt.isKeyframe) {
                    pendingPackets.removeFirst()
                    // Waiting for keyframe while unconfigured is NOT a network discontinuity.
                    val acceptResult = continuityGuard.accept(pkt.seq, false)
                    if (acceptResult.newDiscontinuity) {
                        notifyNetworkDiscontinuity()
                    }
                    onNeedIdr()
                    continue
                }
                val preparedKeyframe = csdCache.ensureKeyframeHasCsd(pkt.payload, isHevc)
                if (!configureCodecAsync(mime, w, h, fps, targetSurface, preparedKeyframe, isHevc)) {
                    pendingPackets.removeFirst()
                    flushDecoderForKeyframeWait()
                    onNeedIdr()
                    continue
                }
                flushBeforeNextKeyframe = false
                if (availableInputIndices.isEmpty()) return
            } else if (flushBeforeNextKeyframe) {
                if (!pkt.isKeyframe) {
                    pendingPackets.removeFirst()
                    continuityGuard.markBroken(countAsDiscontinuity = false)
                    onNeedIdr()
                    continue
                }
                val preparedKeyframe = csdCache.ensureKeyframeHasCsd(pkt.payload, isHevc)
                if (!flushAndRestartCodec(mime, w, h, fps, targetSurface, preparedKeyframe, isHevc)) {
                    pendingPackets.removeFirst()
                    flushDecoderForKeyframeWait()
                    onNeedIdr()
                    continue
                }
                flushBeforeNextKeyframe = false
            }

            if (availableInputIndices.isEmpty()) return

            val nextPkt = pendingPackets.removeFirst()
            val acceptResult = continuityGuard.accept(nextPkt.seq, nextPkt.isKeyframe)
            if (acceptResult.decision == ContinuityDecision.DROP_NEED_IDR) {
                flushDecoderForKeyframeWait()
                if (acceptResult.newDiscontinuity) {
                    notifyNetworkDiscontinuity()
                }
                onNeedIdr()
                continue
            }

            val mc = codec ?: return
            if (nextPkt.fps > 0 && nextPkt.fps != configuredFps) {
                configuredFps = nextPkt.fps
                framePacer.targetFps = nextPkt.fps
                applySurfaceFrameRate(targetSurface, nextPkt.fps)
            }

            val payloadToQueue = if (nextPkt.isKeyframe) {
                csdCache.ensureKeyframeHasCsd(nextPkt.payload, isHevc)
            } else {
                nextPkt.payload
            }

            val inIdx = availableInputIndices.removeFirst()
            try {
                val buf = mc.getInputBuffer(inIdx)
                if (buf == null || buf.capacity() < payloadToQueue.size) {
                    try { mc.queueInputBuffer(inIdx, 0, 0, 0L, 0) } catch (_: Exception) {}
                    handleCodecErrorLocked(
                        errorSummary = "input_buffer_too_small(${buf?.capacity() ?: 0}<${payloadToQueue.size})",
                        requestIdr = true,
                    )
                    continue
                }
                buf.clear()
                buf.put(payloadToQueue)
                val flags = if (nextPkt.isKeyframe) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                val rawPtsUs = if (nextPkt.tCapUs > 0L) nextPkt.tCapUs else (System.nanoTime() / 1000L)
                val ptsUs = maxOf(lastPtsUs + 1L, rawPtsUs)
                lastPtsUs = ptsUs
                mc.queueInputBuffer(inIdx, 0, payloadToQueue.size, ptsUs, flags)

                attemptTracker.onPacketQueued()
                if (attemptTracker.attemptQueuedPackets >= DecoderWatchdogPolicy.WATCHDOG_MIN_QUEUED_PACKETS &&
                    (attemptTracker.attemptDecodedFrames == 0L || attemptTracker.effectiveAttemptRenderedFrames == 0L)
                ) {
                    evaluateZeroOutputWatchdogLocked()
                }
            } catch (e: Exception) {
                handleCodecErrorLocked(
                    errorSummary = "queueInputBuffer: ${e.javaClass.simpleName}: ${e.message.orEmpty()}".trim(),
                    requestIdr = true,
                )
            }
        }
    }

    private fun flushDecoderForKeyframeWait() {
        continuityGuard.markBroken(countAsDiscontinuity = false)
        flushBeforeNextKeyframe = true
        val mc = codec
        if (mc != null) {
            clearPacedBuffers(mc)
            availableInputIndices.clear()
            try {
                mc.flush()
                mc.start()
            } catch (e: Exception) {
                handleCodecErrorLocked(
                    errorSummary = "flush: ${e.javaClass.simpleName}: ${e.message.orEmpty()}".trim(),
                    requestIdr = false,
                )
            }
        }
    }

    private fun flushAndRestartCodec(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): Boolean {
        val mc = codec ?: return configureCodecAsync(mime, width, height, fps, targetSurface, keyframePayload, isHevc)
        clearPacedBuffers(mc)
        availableInputIndices.clear()
        return try {
            mc.flush()
            mc.start()
            true
        } catch (e: Exception) {
            handleCodecErrorLocked(
                errorSummary = "flushAndRestart: ${e.javaClass.simpleName}: ${e.message.orEmpty()}".trim(),
                requestIdr = false,
            )
            configureCodecAsync(mime, width, height, fps, targetSurface, keyframePayload, isHevc)
        }
    }

    private fun handleCodecErrorLocked(errorSummary: String, requestIdr: Boolean = true) {
        val nowMs = SystemClock.elapsedRealtime()
        val blacklistedKey = attemptTracker.recordAttemptError(nowMs, errorSummary)
        if (blacklistedKey != null) {
            onCodecBlacklisted?.invoke(blacklistedKey.codecName, blacklistedKey.tier, errorSummary)
        }

        releaseCodecOnly()
        continuityGuard.markBroken(countAsDiscontinuity = false)
        flushBeforeNextKeyframe = true
        emitDiagnosticsLocked()
        if (requestIdr) {
            onNeedIdr()
        }
    }

    private fun evaluateZeroOutputWatchdogLocked() {
        val mc = codec ?: return
        if (!attemptTracker.hasActiveAttempt) return

        val nowMs = SystemClock.elapsedRealtime()
        val elapsedMs = (nowMs - attemptTracker.attemptStartedMs).coerceAtLeast(0L)
        when (attemptTracker.evaluateWatchdog(nowMs)) {
            WatchdogAction.NONE -> {
                val nextDelay = attemptTracker.nextWatchdogDelayMs(nowMs)
                if (nextDelay != null) {
                    scheduleZeroOutputWatchdogLocked(nextDelay)
                }
            }
            WatchdogAction.HEALTHY -> {
                cancelZeroOutputWatchdogLocked()
            }
            WatchdogAction.ESCALATE_CODEC -> {
                val reason = "zero_decode(${attemptTracker.activeCodecName}/${attemptTracker.activeTier.wireName}," +
                    "pkts=${attemptTracker.attemptQueuedPackets},${elapsedMs}ms)"
                val badKey = attemptTracker.recordStall(reason, blacklistActiveAttempt = true)
                if (badKey != null) {
                    onCodecBlacklisted?.invoke(badKey.codecName, badKey.tier, reason)
                }
                releaseCodecOnly()
                continuityGuard.markBroken(countAsDiscontinuity = false)
                flushBeforeNextKeyframe = true
                emitDiagnosticsLocked()
                onNeedIdr()
            }
            WatchdogAction.SUGGEST_RENDERER_FALLBACK -> {
                // Drain any still-queued buffers immediately (does NOT count as confirmed render).
                if (framePacer.isEffectivelyPacing && framePacer.pendingCount > 0) {
                    framePacer.forceImmediateFallback(
                        nowNs = System.nanoTime(),
                        onRender = { idx -> releaseBufferNow(mc, idx, render = true) },
                        onDrop = { idx -> releaseBufferNow(mc, idx, render = false) },
                    )
                    stopVsyncLocked()
                }
                val reason = "zero_render(${attemptTracker.activeCodecName}/${attemptTracker.activeTier.wireName}," +
                    "dec=${attemptTracker.attemptDecodedFrames},ren=${attemptTracker.effectiveAttemptRenderedFrames})"
                attemptTracker.recordStall(reason, blacklistActiveAttempt = false)
                lastRendererHint = "zero_render"
                emitDiagnosticsLocked()
                if (!attemptTracker.rendererFallbackEmittedForAttempt) {
                    attemptTracker.rendererFallbackEmittedForAttempt = true
                    onRendererFallbackSuggested?.invoke("zero_render")
                }
            }
        }
    }

    private fun buildFormatForPlanEntry(
        entry: DecoderPlanEntry,
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): MediaFormat {
        val format = MediaFormat.createVideoFormat(mime, width, height)
        VideoCodecSelector.computeMaxInputSize(entry.tier, width, height, keyframePayload.size)?.let { maxIn ->
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, maxIn)
        }
        if (entry.tier == DecoderLadderTier.HW_LL) {
            format.setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            if (entry.usePlatformLowLatencyKey && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            }
            for ((key, value) in entry.vendorLowLatencyKeys) {
                format.setInteger(key, value)
            }
        }

        if (!entry.tier.usesInlineCsd) {
            val extracted = VideoStreamHelper.extractCsdBuffers(keyframePayload, isHevc)
            val cached = csdCache.getCachedCsdBuffers(isHevc)
            val csd0 = extracted.first ?: cached.first
            val csd1 = extracted.second ?: cached.second
            if (csd0 != null) {
                format.setByteBuffer("csd-0", ByteBuffer.wrap(csd0))
            }
            if (csd1 != null) {
                format.setByteBuffer("csd-1", ByteBuffer.wrap(csd1))
            }
        }
        return format
    }

    private fun isLikelySurfaceConfigureFault(t: Throwable, targetSurface: Surface): Boolean {
        if (!targetSurface.isValid) return true
        val msg = t.message.orEmpty().lowercase()
        return msg.contains("surface") ||
            msg.contains("nativewindow") ||
            msg.contains("bufferqueue") ||
            (msg.contains("connect") && msg.contains("window"))
    }

    private fun configureSingleAttempt(
        entry: DecoderPlanEntry,
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): Boolean {
        var mc: MediaCodec? = null
        return try {
            mc = MediaCodec.createByCodecName(entry.candidate.name)
            val format = buildFormatForPlanEntry(
                entry = entry,
                mime = mime,
                width = width,
                height = height,
                fps = fps,
                keyframePayload = keyframePayload,
                isHevc = isHevc,
            )
            mc.setCallback(
                object : MediaCodec.Callback() {
                    override fun onInputBufferAvailable(cbCodec: MediaCodec, index: Int) {
                        if (!alive.get() || cbCodec !== codec) return
                        availableInputIndices.addLast(index)
                        drainPendingInputs()
                    }

                    override fun onOutputBufferAvailable(
                        cbCodec: MediaCodec,
                        index: Int,
                        info: MediaCodec.BufferInfo,
                    ) {
                        if (!alive.get() || cbCodec !== codec) return
                        decodedWindowCounter.incrementAndGet()
                        totalDecodedCounter.incrementAndGet()
                        attemptTracker.onFrameDecoded()
                        framePacer.targetFps = configuredFps.coerceIn(30, 120)
                        val wasFallback = framePacer.vsyncStallFallbackActive
                        framePacer.onDecodedBuffer(
                            index = index,
                            nowNs = System.nanoTime(),
                            onRender = { idx -> releaseBufferNow(cbCodec, idx, render = true) },
                            onDrop = { idx -> releaseBufferNow(cbCodec, idx, render = false) },
                        )
                        if (!wasFallback && framePacer.vsyncStallFallbackActive) {
                            stopVsyncLocked()
                            attemptTracker.recordStall("vsync_stall_150ms_immediate_fallback", blacklistActiveAttempt = false)
                            emitDiagnosticsLocked()
                        } else if (framePacer.isEffectivelyPacing) {
                            ensureVsyncScheduled()
                        }
                    }

                    override fun onError(cbCodec: MediaCodec, e: MediaCodec.CodecException) {
                        if (!alive.get() || cbCodec !== codec) return
                        val detail = "onError(${entry.candidate.name}/${entry.tier.wireName}): " +
                            "code=${e.errorCode} ${e.message.orEmpty()}".trim()
                        handleCodecErrorLocked(detail, requestIdr = true)
                    }

                    override fun onOutputFormatChanged(cbCodec: MediaCodec, formatOut: MediaFormat) {
                        if (!alive.get() || cbCodec !== codec) return
                        try {
                            val cw = formatOut.getInteger(MediaFormat.KEY_WIDTH)
                            val ch = formatOut.getInteger(MediaFormat.KEY_HEIGHT)
                            if (cw > 0 && ch > 0 && (cw != configuredWidth || ch != configuredHeight)) {
                                configuredWidth = cw
                                configuredHeight = ch
                                onVideoSizeChanged(cw, ch)
                                emitDiagnosticsLocked()
                            }
                        } catch (_: Exception) {
                        }
                    }
                },
                codecHandler,
            )
            mc.configure(format, targetSurface, null, 0)

            var frameRenderedListenerRegistered = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                try {
                    mc.setOnFrameRenderedListener(
                        { cbCodec, _, nanoTime ->
                            if (!alive.get() || cbCodec !== codec) return@setOnFrameRenderedListener
                            handleConfirmedRenderLocked()
                            val tsNs = if (nanoTime > 0L) nanoTime else System.nanoTime()
                            onFrameRendered?.invoke(tsNs)
                        },
                        codecHandler,
                    )
                    frameRenderedListenerRegistered = true
                } catch (_: Throwable) {
                    frameRenderedListenerRegistered = false
                }
            }

            applySurfaceFrameRate(targetSurface, fps)
            codec = mc
            configuredMime = mime
            configuredWidth = width
            configuredHeight = height
            configuredFps = fps

            framePacer.targetFps = fps
            framePacer.setCompatMode(entry.candidate.isSoftware || isContainerOrCompat)
            lastPtsUs = 0L
            mc.start()

            if (frameRenderedListenerRegistered || surfaceIsTexture) {
                everRegisteredConfirmedRenderSource = true
            }
            // Arm the zero-output watchdog immediately at mc.start() so even a dead codec that
            // never yields input buffers escalates within 4.0s.
            attemptTracker.onAttemptStarted(
                codecName = entry.candidate.name,
                tier = entry.tier,
                isSoftware = entry.candidate.isSoftware,
                mime = mime,
                startedAtMs = SystemClock.elapsedRealtime(),
                frameRenderedListenerRegistered = frameRenderedListenerRegistered,
                surfaceIsTexture = surfaceIsTexture,
            )
            scheduleZeroOutputWatchdogLocked(DecoderWatchdogPolicy.WATCHDOG_MIN_ELAPSED_MS)

            onVideoSizeChanged(width, height)
            emitDiagnosticsLocked()
            true
        } catch (t: Throwable) {
            if (codec === mc) {
                codec = null
            }
            try { mc?.stop() } catch (_: Exception) {}
            try { mc?.release() } catch (_: Exception) {}

            attemptTracker.recordConfigureFailure(
                attemptKey = entry.attemptKey,
                errorSummary = "cfg(${entry.candidate.name}/${entry.tier.wireName}): ${t.javaClass.simpleName}: ${t.message.orEmpty()}".trim(),
            )
            if (isLikelySurfaceConfigureFault(t, targetSurface)) {
                surfaceFaultDetectedOnCurrentSurface = true
            }
            false
        }
    }

    private fun configureCodecAsync(
        mime: String,
        width: Int,
        height: Int,
        fps: Int,
        targetSurface: Surface,
        keyframePayload: ByteArray,
        isHevc: Boolean,
    ): Boolean {
        releaseCodecOnly()
        csdCache.updateFromAnnexB(keyframePayload, isHevc)

        val candidates = VideoCodecSelector.enumerateSystemCodecs(mime, width, height, fps, cache = codecListCache)
        val preferred = try {
            preferredDecoderProvider?.invoke(mime)
        } catch (_: Throwable) {
            null
        }
        val plan = VideoCodecSelector.buildLadderPlan(
            candidates = candidates,
            mime = mime,
            blacklistedCodecs = persistedBlacklistedCodecs,
            blacklistedAttempts = attemptTracker.sessionBlacklistedAttempts,
            preferredHint = preferred,
            skipLowLatency = isContainerOrCompat,
        )

        for (entry in plan) {
            if (configureSingleAttempt(entry, mime, width, height, fps, targetSurface, keyframePayload, isHevc)) {
                return true
            }
        }

        // All plan entries exhausted (or no candidate supports this mime/size).
        attemptTracker.onAttemptCleared()
        if (plan.isEmpty() && attemptTracker.lastError.isBlank()) {
            attemptTracker.lastError = "no_supported_decoder($mime,${width}x${height}@${fps})"
        }

        if (surfaceFaultDetectedOnCurrentSurface && !surfaceFaultFallbackEmitted) {
            surfaceFaultFallbackEmitted = true
            lastRendererHint = "surface_configure_fault"
            emitDiagnosticsLocked()
            onRendererFallbackSuggested?.invoke("surface_configure_fault")
            return false
        }

        val exhaustionKey = "$mime:${width}x${height}"
        val unsupportedReason = DecoderWatchdogPolicy.classifyExhaustionReason(isHevc, width, height)
        if (unsupportedReason != null && attemptTracker.lastUnsupportedEmissionKey != exhaustionKey) {
            attemptTracker.lastUnsupportedEmissionKey = exhaustionKey
            onCodecUnsupported?.invoke(unsupportedReason)
        }
        emitDiagnosticsLocked()
        return false
    }

    private fun applySurfaceFrameRate(targetSurface: Surface, fps: Int) {
        if (!targetSurface.isValid) return
        if (isContainerOrCompat) {
            surfaceFrameRateSkipped = true
            return
        }
        surfaceFrameRateSkipped = false
        val rate = fps.toFloat().coerceIn(30f, 120f)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                targetSurface.setFrameRate(
                    rate,
                    Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                    Surface.CHANGE_FRAME_RATE_ALWAYS,
                )
                return
            } catch (_: Exception) {
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                targetSurface.setFrameRate(
                    rate,
                    Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                )
            } catch (_: Exception) {
            }
        }
    }

    private fun emitDiagnosticsLocked() {
        val reportedRendered = if (attemptTracker.hasConfirmedRenderSource || everRegisteredConfirmedRenderSource) {
            totalConfirmedRenderedCounter.get()
        } else {
            totalRenderedCounter.get()
        }
        val activeTierName = if (codec != null) attemptTracker.activeTier.wireName else DecoderLadderTier.NONE.wireName
        val activeCodec = if (codec != null) attemptTracker.activeCodecName else ""
        val activeSw = if (codec != null) attemptTracker.activeIsSoftware else false

        val snap = DecoderDiagnostics(
            tier = activeTierName,
            codecName = activeCodec,
            isSoftware = activeSw,
            width = configuredWidth,
            height = configuredHeight,
            decodedFrames = totalDecodedCounter.get(),
            renderedFrames = reportedRendered,
            decoderErrors = attemptTracker.totalDecoderErrors,
            stalls = attemptTracker.totalStalls,
            lastError = attemptTracker.lastError,
            mime = configuredMime.orEmpty(),
            fps = configuredFps,
            containerMode = isContainerOrCompat,
            vsyncFallbackImmediate = framePacer.vsyncStallFallbackActive,
            surfaceFrameRateSkipped = surfaceFrameRateSkipped,
            blacklistedCount = attemptTracker.sessionBlacklistedAttempts.size + persistedBlacklistedCodecs.size,
            rendererHint = lastRendererHint,
            timestampMs = System.currentTimeMillis(),
        )
        latestDiagnostics = snap
        onDecoderDiagnostics?.invoke(snap)
    }

    private fun releaseCodecOnly() {
        val mc = codec
        cancelZeroOutputWatchdogLocked()
        clearPacedBuffers(mc)
        codec = null
        configuredMime = null
        configuredWidth = 0
        configuredHeight = 0
        configuredFps = 0
        attemptTracker.onAttemptCleared()
        availableInputIndices.clear()
        try { mc?.stop() } catch (_: Exception) {}
        try { mc?.release() } catch (_: Exception) {}
    }

    private fun runOnCodecThreadSync(action: () -> Unit) {
        if (Thread.currentThread() === codecThread) {
            action()
            return
        }
        if (!codecThread.isAlive) return
        val latch = CountDownLatch(1)
        val posted = codecHandler.post {
            try {
                action()
            } finally {
                latch.countDown()
            }
        }
        if (posted) {
            try {
                latch.await(1500, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
            }
        }
    }

    fun release() {
        if (!alive.getAndSet(false)) return
        runOnCodecThreadSync {
            surface = null
            pendingPackets.clear()
            continuityGuard.reset()
            csdCache.clear()
            codecListCache.clear()
            releaseCodecOnly()
        }
        codecThread.quitSafely()
    }

    companion object {
        private const val MAX_PENDING_PACKETS = 32
        private const val VSYNC_WATCHDOG_DELAY_MS = 150L
    }
}
