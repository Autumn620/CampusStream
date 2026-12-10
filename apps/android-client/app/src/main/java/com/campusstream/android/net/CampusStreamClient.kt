package com.campusstream.android.net

import android.os.Build
import com.campusstream.android.media.DecoderDiagnostics
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.network.DiscoveredHost
import com.campusstream.android.network.LanMdnsDiscovery
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.protocol.CrProtocol
import com.campusstream.android.protocol.DisconnectReasonLocalizer
import com.campusstream.android.protocol.LocalizedDisconnectInfo
import com.campusstream.android.protocol.UdpFrameReassembler
import com.campusstream.android.storage.DeviceStore
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class RemoteDisplayInfo(
    val id: String,
    val name: String,
    val width: Int,
    val height: Int,
    val isPrimary: Boolean,
    val hz: Int = 0,
    val hzExact: Double = 0.0,
    val supportedHz: List<Int> = emptyList(),
)

data class RemotePresetInfo(
    val id: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val bitrateKbps: Int,
    val codec: String = "h264",
    val rc: String = "vbr",
    val gopSeconds: Int = 3,
    val fecPercent: Int = 15,
)

data class HudStats(
    val transport: String,
    val codec: String,
    val width: Int,
    val height: Int,
    val fps: Float,
    val decodedFps: Float,
    val displayedFps: Float,
    val renderedFps: Float,
    val p95FrameMs: Float,
    val maxFrameMs: Float,
    val pacingEnabled: Boolean,
    val mbps: Float,
    val rttMs: Float,
    val framesReceived: Long,
    val activePresetId: String,
    val droppedFrames: Long = 0L,
    val fecRecoveredFrames: Long = 0L,
    val fecRecoveredChunks: Long = 0L,
    val fecPercent: Int = 15,
    val decoderDiagnostics: DecoderDiagnostics? = null,
    val decoderStallCount: Long = 0L,
)

/**
 * Pure, testable loss classifier separating real network loss (seq gaps / unrecoverable UDP FEC drops)
 * from local MediaCodec / surface stalls so decoder issues NEVER inflate droppedFrames or force WSS.
 */
class UdpFallbackLossTracker(
    private val windowMs: Long = CampusStreamClient.UDP_FALLBACK_WINDOW_MS,
    private val threshold: Int = CampusStreamClient.UDP_FALLBACK_DROP_THRESHOLD,
) {
    private val lock = Any()
    private val udpLossTimestampsMs = ArrayDeque<Long>()
    private val discontinuityTimestampsMs = ArrayDeque<Long>()

    @Volatile var networkDroppedTotal: Long = 0L
        private set

    @Volatile var decoderStallTotal: Long = 0L
        private set

    @Volatile var latestDecoderDiagnostics: DecoderDiagnostics? = null
        private set

    fun recordNetworkDiscontinuity(
        nowMs: Long,
        udpActive: Boolean,
        alreadyFallenBack: Boolean,
        secureDesktopActive: Boolean,
    ): Boolean {
        synchronized(lock) {
            networkDroppedTotal++
            if (!udpActive || alreadyFallenBack || secureDesktopActive) return false
            pruneOldLocked(discontinuityTimestampsMs, nowMs)
            discontinuityTimestampsMs.addLast(nowMs)
            return discontinuityTimestampsMs.size >= threshold
        }
    }

    fun recordUdpFecDrops(
        newDrops: Int,
        nowMs: Long,
        udpActive: Boolean,
        alreadyFallenBack: Boolean,
        secureDesktopActive: Boolean,
    ): Boolean {
        if (newDrops <= 0) return false
        synchronized(lock) {
            networkDroppedTotal += newDrops.toLong()
            if (!udpActive || alreadyFallenBack || secureDesktopActive) return false
            pruneOldLocked(udpLossTimestampsMs, nowMs)
            repeat(newDrops.coerceAtMost(8)) { udpLossTimestampsMs.addLast(nowMs) }
            return udpLossTimestampsMs.size >= threshold
        }
    }

    /**
     * Records a local decoder stall/diagnostic update ONLY.
     * NEVER increments [networkDroppedTotal] and NEVER triggers UDP -> WSS fallback.
     */
    fun recordDecoderStall(diag: DecoderDiagnostics?): Boolean {
        synchronized(lock) {
            decoderStallTotal++
            if (diag != null) {
                latestDecoderDiagnostics = diag
            }
            return false
        }
    }

    fun clearWindows() {
        synchronized(lock) {
            udpLossTimestampsMs.clear()
            discontinuityTimestampsMs.clear()
        }
    }

    private fun pruneOldLocked(deque: ArrayDeque<Long>, nowMs: Long) {
        while (deque.isNotEmpty() && nowMs - deque.first() > windowMs) {
            deque.removeFirst()
        }
    }
}

class CampusStreamClient(
    private var host: String,
    private var httpsPort: Int,
    private val udpPortHint: Int,
    pin: String = "",
    pairCode: String = "",
    deviceId: String = "",
    deviceToken: String = "",
    expectedCertSha256: String?,
    hostIdHint: String = "",
    private val preferUdp: Boolean = true,
    initialFecPercent: Int = 15,
    autoReconnect: Boolean = true,
    private val decodedFrameCounter: (() -> Int)? = null,
    private val renderedFrameCounter: (() -> Int)? = null,
    private val surfaceDrawSnapshotProvider: (() -> SurfaceDrawMetrics.DrawSnapshot)? = null,
    private val pacingEnabledProvider: (() -> Boolean)? = null,
    private val currentCodecProvider: (() -> String)? = null,
    private val decoderDiagnosticsProvider: (() -> DecoderDiagnostics)? = null,
    private val ipRecoveryProvider: ((hostId: String, expectedCertSha256: String) -> DiscoveredHost?)? = null,
    private val listener: Listener,
) {
    interface Listener {
        fun onAuthOk(
            hostName: String,
            transport: String,
            observedCertSha256: String?,
            displays: List<RemoteDisplayInfo>,
            presets: List<RemotePresetInfo>,
            activeDisplayId: String?,
            activePresetId: String,
        )
        fun onTrustedCredentialIssued(
            hostId: String,
            hostName: String,
            deviceId: String,
            deviceToken: String,
            mac: String,
        ) {}
        fun onPairingPendingHostApproval(message: String) {}
        fun onDeviceRevoked(code: String, message: String) {}
        fun onHostIpRecovered(discovered: DiscoveredHost) {}
        fun onDisconnectedLocalized(info: LocalizedDisconnectInfo) {}
        fun onVideoPacket(packet: CrPacket.Video)
        fun onAudioPacket(packet: CrPacket.Audio)
        fun onPresetChanged(presetId: String)
        fun onPresetDetailsChanged(
            presetId: String,
            width: Int,
            height: Int,
            fps: Int,
            bitrateKbps: Int,
            codec: String,
            rc: String,
            gopSeconds: Int,
            fecPercent: Int,
        ) {}
        fun onDisplayChanged(displayId: String, presetId: String?)
        fun onClipboardText(text: String)
        fun onHudStats(stats: HudStats)
        fun onTransportChanged(transport: String, autoFallback: Boolean) {}
        fun onReconnecting(attempt: Int, maxAttempts: Int, delayMs: Long) {}
        fun onReconnected() {}
        fun onHostStatusEvent(statusType: String, detail: JSONObject) {}
        fun onAuthError(code: String, message: String) {}
        fun onCertMismatch(expectedSha256: String?, actualSha256: String?, message: String) {}
        fun onStatus(message: String)
        fun onError(message: String)
        fun onDisconnected(reason: String)
    }

    private val closed = AtomicBoolean(false)
    private val connecting = AtomicBoolean(false)
    private val authenticated = AtomicBoolean(false)
    private val authRejected = AtomicBoolean(false)
    private val certMismatchPending = AtomicBoolean(false)
    private val serverTerminated = AtomicBoolean(false)
    private val ipRecoveryAttempted = AtomicBoolean(false)
    private val pausedForBackground = AtomicBoolean(false)
    private val autoFallbackTriggered = AtomicBoolean(false)
    private val reconnecting = AtomicBoolean(false)
    private val reconnectAttempt = AtomicInteger(0)
    private val seqCounter = AtomicInteger(1)
    private val pingSeq = AtomicInteger(1)

    @Volatile var autoReconnectEnabled: Boolean = autoReconnect
    @Volatile var activeFecPercent: Int = initialFecPercent.coerceIn(0, 30)
        private set
    @Volatile var isHostAdminElevated: Boolean = false
        private set
    @Volatile var secureDesktopActive: Boolean = false
        private set

    @Volatile private var currentPin: String = pin
    @Volatile private var currentPairCode: String = pairCode
    @Volatile private var currentDeviceId: String = deviceId
    @Volatile private var currentDeviceToken: String = deviceToken
    @Volatile private var currentHostId: String = hostIdHint
    @Volatile private var currentExpectedCertSha256: String? = expectedCertSha256
    @Volatile private var terminalDisconnectReason: String = ""
    @Volatile private var terminalDisconnectMessage: String = ""
    @Volatile private var userPreferredUdp: Boolean = preferUdp
    @Volatile private var desiredUseUdp: Boolean = preferUdp
    @Volatile private var httpClient: OkHttpClient? = null
    @Volatile private var ws: WebSocket? = null
    @Volatile private var udpSocket: DatagramSocket? = null
    @Volatile private var udpRecvThread: Thread? = null
    @Volatile private var scheduler: ScheduledExecutorService? = null

    private val reconnectLock = Any()
    private var reconnectTask: ScheduledFuture<*>? = null
    private val reconnectScheduler: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "CampusReconnect").apply { isDaemon = true }
        }

    @Volatile private var sessionToken: String = ""
    @Volatile private var resolvedUdpPort: Int = udpPortHint
    @Volatile private var activeTransport: String = if (preferUdp) "udp" else "wss"
    @Volatile private var observedCertSha256: String? = expectedCertSha256
    @Volatile private var activePresetId: String = "balanced"
    @Volatile private var activeCodec: String = "h264"
    @Volatile private var lastWidth: Int = 0
    @Volatile private var lastHeight: Int = 0
    @Volatile private var lastRttMs: Float = 0f
    @Volatile private var lastInboundWsMs: Long = 0L

    private val frameCountTotal = AtomicLong(0)
    private val droppedCountTotal = AtomicLong(0)
    private val fecRecoveredFramesTotal = AtomicLong(0)
    private val fecRecoveredChunksTotal = AtomicLong(0)
    private val windowFrames = AtomicInteger(0)
    private val windowBytes = AtomicLong(0)
    @Volatile private var windowStartNs = System.nanoTime()
    @Volatile private var lastIdrReqMs = 0L

    private val lossTracker = UdpFallbackLossTracker(
        windowMs = UDP_FALLBACK_WINDOW_MS,
        threshold = UDP_FALLBACK_DROP_THRESHOLD,
    )
    private val decoderStallCountTotal = AtomicLong(0)
    @Volatile private var latestReportedDiagnostics: DecoderDiagnostics? = null

    private val udpExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "CampusUdpSend").apply { isDaemon = true }
    }

    val isConnected: Boolean
        get() = !closed.get() && authenticated.get() && ws != null

    val isConnecting: Boolean
        get() = !closed.get() && connecting.get() && ws != null

    val isAuthRejected: Boolean
        get() = authRejected.get()

    val isCertMismatchPending: Boolean
        get() = certMismatchPending.get()

    val isServerTerminated: Boolean
        get() = serverTerminated.get()

    val isAutoFallbackActive: Boolean
        get() = autoFallbackTriggered.get()

    val droppedFramesTotal: Long
        get() = droppedCountTotal.get()

    val decoderStallCount: Long
        get() = decoderStallCountTotal.get()

    val activeHost: String
        get() = host

    val activeHttpsPort: Int
        get() = httpsPort

    val activeSessionToken: String
        get() = sessionToken

    val activeExpectedCertSha256: String?
        get() = currentExpectedCertSha256

    val activeDeviceId: String
        get() = currentDeviceId

    val activeDeviceToken: String
        get() = currentDeviceToken

    val activeHostId: String
        get() = currentHostId

    fun connect() {
        userPreferredUdp = preferUdp
        desiredUseUdp = preferUdp
        startConnection(useUdp = preferUdp)
    }

    fun setAppInBackground(inBackground: Boolean) {
        if (closed.get()) return
        if (inBackground) {
            pausedForBackground.set(true)
            cancelPendingReconnect()
            reconnecting.set(false)
            if (!authenticated.get()) {
                cleanupSocketsOnly(forceCancel = true)
            }
        } else {
            pausedForBackground.set(false)
            lastInboundWsMs = System.currentTimeMillis()
            val curWs = ws
            if (authenticated.get() && curWs != null) {
                val nowUs = System.nanoTime() / 1000L
                try {
                    curWs.send(
                        JSONObject()
                            .put("type", "clock_ping")
                            .put("seq", pingSeq.getAndIncrement())
                            .put("clientSendUs", nowUs)
                            .toString()
                    )
                } catch (_: Exception) {
                }
            }
        }
    }

    fun reconnectNow(
        newPin: String? = null,
        newPairCode: String? = null,
        clearExpectedCert: Boolean = false,
    ) {
        if (closed.get()) return
        if (!newPairCode.isNullOrBlank()) {
            currentPairCode = newPairCode.trim()
            currentPin = currentPairCode
            currentDeviceToken = ""
        } else if (!newPin.isNullOrBlank()) {
            val clean = newPin.trim()
            currentPin = clean
            if (currentDeviceToken.isBlank()) {
                currentPairCode = clean
            }
        }
        if (clearExpectedCert) {
            currentExpectedCertSha256 = null
            observedCertSha256 = null
        }
        pausedForBackground.set(false)
        authRejected.set(false)
        certMismatchPending.set(false)
        serverTerminated.set(false)
        ipRecoveryAttempted.set(false)
        terminalDisconnectReason = ""
        terminalDisconnectMessage = ""
        reconnectAttempt.set(0)
        reconnecting.set(false)
        autoFallbackTriggered.set(false)
        desiredUseUdp = userPreferredUdp
        clearLossWindows()
        cancelPendingReconnect()
        startConnection(useUdp = desiredUseUdp)
    }

    fun resetUdpDropWindow() {
        clearLossWindows()
    }

    fun clearSecureDesktopState() {
        secureDesktopActive = false
        clearLossWindows()
    }

    fun switchTransport(useUdp: Boolean) {
        if (closed.get()) return
        val target = if (useUdp) "udp" else "wss"
        userPreferredUdp = useUdp
        desiredUseUdp = useUdp
        if (activeTransport == target && authenticated.get()) return
        autoFallbackTriggered.set(false)
        clearLossWindows()
        cancelPendingReconnect()
        listener.onStatus(if (useUdp) "正在切换为 UDP + FEC 极速通道..." else "正在切换为 WSS 稳定通道...")
        startConnection(useUdp = useUdp)
    }

    fun reportVideoDiscontinuity() {
        if (closed.get()) return
        droppedCountTotal.incrementAndGet()
        val shouldFallback = lossTracker.recordNetworkDiscontinuity(
            nowMs = System.currentTimeMillis(),
            udpActive = activeTransport == "udp",
            alreadyFallenBack = autoFallbackTriggered.get(),
            secureDesktopActive = secureDesktopActive,
        )
        if (shouldFallback) {
            triggerAutoWssFallback("检测到 Wi-Fi UDP 连续丢帧，已自动切换 WSS 零花屏通道")
        }
    }

    /**
     * Records a local decoder stall/diagnostic event ONLY.
     * Never increments [droppedCountTotal] and NEVER triggers UDP -> WSS auto-fallback.
     */
    fun reportDecoderStall(diag: DecoderDiagnostics) {
        if (closed.get()) return
        decoderStallCountTotal.incrementAndGet()
        latestReportedDiagnostics = diag
        lossTracker.recordDecoderStall(diag)
    }

    private fun recordUdpReassemblyDrops(newDrops: Int) {
        if (newDrops <= 0 || closed.get()) return
        droppedCountTotal.addAndGet(newDrops.toLong())
        val shouldFallback = lossTracker.recordUdpFecDrops(
            newDrops = newDrops,
            nowMs = System.currentTimeMillis(),
            udpActive = activeTransport == "udp",
            alreadyFallenBack = autoFallbackTriggered.get(),
            secureDesktopActive = secureDesktopActive,
        )
        if (shouldFallback) {
            triggerAutoWssFallback("检测到 Wi-Fi UDP 后向纠错不可恢复丢包，已自动切换 WSS 通道")
        }
    }

    private fun triggerAutoWssFallback(reason: String) {
        if (!autoFallbackTriggered.compareAndSet(false, true)) return
        desiredUseUdp = false
        clearLossWindows()
        listener.onStatus(reason)
        listener.onTransportChanged("wss", true)
        startConnection(useUdp = false)
    }

    private fun clearLossWindows() {
        lossTracker.clearWindows()
    }

    private fun cancelPendingReconnect() {
        synchronized(reconnectLock) {
            reconnectTask?.cancel(false)
            reconnectTask = null
        }
    }

    private fun disposeHttpClient(client: OkHttpClient?) {
        if (client == null) return
        try { client.dispatcher.executorService.shutdown() } catch (_: Exception) {}
        try { client.connectionPool.evictAll() } catch (_: Exception) {}
    }

    private fun startConnection(useUdp: Boolean) {
        if (closed.get()) return
        cancelPendingReconnect()
        cleanupSocketsOnly(forceCancel = true)
        connecting.set(true)
        authenticated.set(false)
        activeTransport = if (useUdp) "udp" else "wss"
        lastInboundWsMs = System.currentTimeMillis()

        val prevHttp = httpClient
        val timeoutMs = if (currentHostId.isNotBlank() &&
            DeviceStore.isValidCertSha256(currentExpectedCertSha256.orEmpty()) &&
            !ipRecoveryAttempted.get()
        ) {
            2800L
        } else {
            6000L
        }
        val client = TlsPinning.buildPinnedClient(currentExpectedCertSha256, connectTimeoutMs = timeoutMs) { sha ->
            observedCertSha256 = sha
        }
        httpClient = client
        disposeHttpClient(prevHttp)

        val req = Request.Builder()
            .url("wss://$host:$httpsPort/ws")
            .build()

        synchronized(reconnectLock) {
            ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (closed.get() || ws !== webSocket) return
                lastInboundWsMs = System.currentTimeMillis()
                val fecPct = activeFecPercent.coerceIn(0, 30)
                val deviceNameStr = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }
                val auth = JSONObject()
                    .put("type", "auth")
                    .put("clientType", "android")
                    .put("deviceType", "android")
                    .put("clientName", deviceNameStr)
                    .put("deviceName", deviceNameStr)
                    .put("mediaTransport", if (useUdp) "udp" else "wss")
                    .put("fecPercent", fecPct)
                    .put("mediaFecPercent", fecPct)
                if (currentDeviceId.isNotBlank()) {
                    auth.put("deviceId", currentDeviceId)
                }
                val hasTrustedToken = currentDeviceId.isNotBlank() && currentDeviceToken.isNotBlank()
                if (hasTrustedToken) {
                    auth.put("deviceToken", currentDeviceToken)
                } else if (currentPairCode.isNotBlank()) {
                    auth.put("pairCode", currentPairCode)
                    listener.onPairingPendingHostApproval("等待电脑端点击允许...")
                } else if (currentPin.isNotBlank()) {
                    auth.put("pin", currentPin)
                }
                webSocket.send(auth.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (closed.get() || ws !== webSocket) return
                lastInboundWsMs = System.currentTimeMillis()
                handleTextMessage(webSocket, text, useUdp)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (closed.get() || ws !== webSocket) return
                lastInboundWsMs = System.currentTimeMillis()
                handleBinaryPacket(bytes.toByteArray())
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val certMsg = findCertMismatchMessage(t)
                if (certMsg != null) {
                    handleCertMismatch(webSocket, certMsg)
                    return
                }
                if (tryTriggerMdnsIpRecovery(webSocket, t)) {
                    return
                }
                handleTransientSocketLoss(webSocket, t.message ?: "网络异常", isExplicitError = true)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (handleExplicitServerCloseIfApplicable(webSocket, code, reason)) {
                    return
                }
                val msg = reason.ifEmpty { "会话已断开 ($code)" }
                handleTransientSocketLoss(webSocket, msg, isExplicitError = false)
            }
        })
        }
    }

    private fun isUnreachableConnectFailure(t: Throwable): Boolean {
        var cur: Throwable? = t
        var depth = 0
        while (cur != null && depth < 8) {
            if (cur is java.net.SocketTimeoutException ||
                cur is java.net.ConnectException ||
                cur is java.net.NoRouteToHostException ||
                cur is java.net.UnknownHostException ||
                cur is java.io.InterruptedIOException
            ) {
                return true
            }
            val msg = cur.message.orEmpty()
            if (msg.contains("failed to connect", ignoreCase = true) ||
                msg.contains("timed out", ignoreCase = true) ||
                msg.contains("unreachable", ignoreCase = true) ||
                msg.contains("connection refused", ignoreCase = true)
            ) {
                return true
            }
            cur = cur.cause
            depth++
        }
        return false
    }

    private fun tryTriggerMdnsIpRecovery(webSocket: WebSocket, t: Throwable): Boolean {
        if (closed.get() || authenticated.get() || pausedForBackground.get() || serverTerminated.get()) {
            return false
        }
        val expectedCert = currentExpectedCertSha256.orEmpty()
        val targetHostId = currentHostId
        val provider = ipRecoveryProvider ?: return false
        if (targetHostId.isBlank() || !DeviceStore.isValidCertSha256(expectedCert)) return false
        if (!isUnreachableConnectFailure(t)) return false
        if (!ipRecoveryAttempted.compareAndSet(false, true)) return false

        synchronized(reconnectLock) {
            if (ws !== webSocket) return false
            ws = null
        }
        cleanupSocketsOnly(forceCancel = true)
        listener.onStatus("旧 IP ($host) 不可达，正在局域网搜索主机新地址...")

        try {
            reconnectScheduler.execute {
                if (closed.get() || pausedForBackground.get()) return@execute
                val recovered = try {
                    provider.invoke(targetHostId, expectedCert)
                } catch (_: Exception) {
                    null
                }
                if (closed.get() || pausedForBackground.get()) return@execute
                if (recovered != null && LanMdnsDiscovery.matchesSavedHostStrictly(targetHostId, expectedCert, recovered)) {
                    host = recovered.ip
                    httpsPort = recovered.httpsPort
                    resolvedUdpPort = recovered.udpPort
                    reconnectAttempt.set(0)
                    reconnecting.set(false)
                    listener.onHostIpRecovered(recovered)
                    listener.onStatus("已通过 mDNS 匹配到主机新 IP (${recovered.ip})，正在自动续连...")
                    startConnection(useUdp = desiredUseUdp)
                } else {
                    val info = DisconnectReasonLocalizer.localize(null, t.message ?: "无法连接到 $host:$httpsPort")
                    listener.onDisconnectedLocalized(info)
                    listener.onDisconnected(info.message)
                }
            }
            return true
        } catch (_: RejectedExecutionException) {
            return false
        }
    }

    private fun handleExplicitServerCloseIfApplicable(webSocket: WebSocket, code: Int, reason: String): Boolean {
        val cleanReason = reason.trim()
        val effectiveCode = terminalDisconnectReason.ifBlank { cleanReason }
        if (serverTerminated.get() || isTerminalDisconnectCode(effectiveCode)) {
            synchronized(reconnectLock) {
                if (ws !== webSocket) return true
                ws = null
            }
            cleanupSocketsOnly(forceCancel = true)
            if (!serverTerminated.getAndSet(true)) {
                dispatchTerminalServerDisconnect(effectiveCode, terminalDisconnectMessage.ifBlank { cleanReason })
            }
            return true
        }
        if (code == 4002 || code == 4003) {
            synchronized(reconnectLock) {
                if (ws !== webSocket) return true
                ws = null
            }
            cleanupSocketsOnly(forceCancel = true)
            serverTerminated.set(true)
            dispatchTerminalServerDisconnect(cleanReason.ifBlank { "KICKED_BY_HOST" }, cleanReason)
            return true
        }
        return false
    }

    private fun dispatchTerminalServerDisconnect(rawCode: String, fallbackMsg: String) {
        reconnecting.set(false)
        cancelPendingReconnect()
        val info = DisconnectReasonLocalizer.localize(rawCode, fallbackMsg)
        if (info.isRevoked) {
            currentDeviceToken = ""
            currentPin = ""
            currentPairCode = ""
            authRejected.set(true)
            listener.onDeviceRevoked(info.code, info.message)
        }
        listener.onDisconnectedLocalized(info)
        listener.onDisconnected(info.message)
    }

    private fun findCertMismatchMessage(t: Throwable?): String? {
        var cur: Throwable? = t
        var depth = 0
        while (cur != null && depth < 8) {
            val msg = cur.message
            if (msg != null && msg.contains("CERT_MISMATCH")) {
                return msg
            }
            cur = cur.cause
            depth++
        }
        return null
    }

    private fun handleCertMismatch(webSocket: WebSocket, rawMsg: String) {
        if (closed.get()) return
        synchronized(reconnectLock) {
            if (ws !== webSocket) return
            ws = null
        }
        cleanupSocketsOnly(forceCancel = true)
        certMismatchPending.set(true)
        reconnecting.set(false)
        cancelPendingReconnect()

        val expected = Regex("expected=([0-9a-fA-F]{64})").find(rawMsg)?.groupValues?.getOrNull(1)
            ?: currentExpectedCertSha256
        val actual = Regex("actual=([0-9a-fA-F]{64})").find(rawMsg)?.groupValues?.getOrNull(1)
        listener.onCertMismatch(expected, actual, rawMsg)
        listener.onDisconnected("主机证书已变更 (CERT_MISMATCH)")
    }

    private fun handleTransientSocketLoss(webSocket: WebSocket, reason: String, isExplicitError: Boolean) {
        if (closed.get()) return
        synchronized(reconnectLock) {
            if (ws !== webSocket) return
            ws = null
        }
        cleanupSocketsOnly(forceCancel = true)

        if (pausedForBackground.get()) {
            reconnecting.set(false)
            return
        }

        if (authRejected.get() || certMismatchPending.get() || serverTerminated.get() || !autoReconnectEnabled) {
            reconnecting.set(false)
            if (isExplicitError) listener.onError("连接失败: $reason")
            val info = DisconnectReasonLocalizer.localize(terminalDisconnectReason, reason)
            listener.onDisconnectedLocalized(info)
            listener.onDisconnected(info.message)
            return
        }

        val attempt = reconnectAttempt.incrementAndGet()
        if (attempt > MAX_RECONNECT_ATTEMPTS) {
            reconnecting.set(false)
            if (isExplicitError) listener.onError("连接失败: $reason")
            listener.onDisconnected("重连 ${MAX_RECONNECT_ATTEMPTS} 次未恢复: $reason")
            return
        }

        val delayMs = reconnectBackoffMs(attempt)
        reconnecting.set(true)
        listener.onReconnecting(attempt, MAX_RECONNECT_ATTEMPTS, delayMs)

        synchronized(reconnectLock) {
            reconnectTask?.cancel(false)
            if (!closed.get() && !pausedForBackground.get()) {
                try {
                    reconnectTask = reconnectScheduler.schedule({
                        if (closed.get() || authRejected.get() || certMismatchPending.get() || pausedForBackground.get()) {
                            return@schedule
                        }
                        startConnection(useUdp = desiredUseUdp)
                    }, delayMs, TimeUnit.MILLISECONDS)
                } catch (_: RejectedExecutionException) {
                }
            }
        }
    }

    private fun handleTextMessage(webSocket: WebSocket, text: String, requestedUdp: Boolean) {
        val obj = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (obj.optString("type")) {
            "pair_pending", "auth_pending" -> {
                val msg = optNonNull(obj, "message", "等待电脑端点击允许...")
                listener.onPairingPendingHostApproval(msg)
            }

            "disconnect", "session_terminated" -> {
                val reasonCode = optNonNull(obj, "reason").ifEmpty { optNonNull(obj, "code", "DISCONNECTED") }
                val reasonMsg = optNonNull(obj, "message")
                terminalDisconnectReason = reasonCode
                terminalDisconnectMessage = reasonMsg
                if (reasonCode.equals("UDP_BLOCKED", ignoreCase = true) &&
                    activeTransport == "udp" &&
                    !autoFallbackTriggered.get()
                ) {
                    triggerAutoWssFallback("检测到校园网阻断 UDP 48444，已自动切换 WSS 稳定通道")
                    return
                }
                synchronized(reconnectLock) {
                    if (ws === webSocket) ws = null
                }
                cleanupSocketsOnly(forceCancel = true)
                serverTerminated.set(true)
                dispatchTerminalServerDisconnect(reasonCode, reasonMsg)
            }

            "auth_ok" -> {
                connecting.set(false)
                authenticated.set(true)
                authRejected.set(false)
                certMismatchPending.set(false)
                serverTerminated.set(false)
                ipRecoveryAttempted.set(false)
                lastInboundWsMs = System.currentTimeMillis()
                val wasReconnecting = reconnecting.getAndSet(false) || reconnectAttempt.getAndSet(0) > 0
                sessionToken = optNonNull(obj, "sessionToken")
                resolvedUdpPort = obj.optInt("hostUdpPort", obj.optInt("udpPort", udpPortHint))
                isHostAdminElevated = obj.optBoolean("isAdminElevated", false)
                if (!observedCertSha256.isNullOrEmpty()) {
                    currentExpectedCertSha256 = observedCertSha256
                }
                val hostName = optNonNull(obj, "hostName", host)
                val issuedHostId = optNonNull(obj, "hostId", currentHostId)
                if (issuedHostId.isNotEmpty()) {
                    currentHostId = issuedHostId
                }
                val issuedDeviceId = optNonNull(obj, "deviceId", currentDeviceId)
                if (issuedDeviceId.isNotEmpty()) {
                    currentDeviceId = issuedDeviceId
                }
                val issuedDeviceToken = optNonNull(obj, "deviceToken")
                if (issuedDeviceToken.isNotEmpty()) {
                    currentDeviceToken = issuedDeviceToken
                    currentPairCode = ""
                    currentPin = ""
                }
                val issuedMac = DeviceStore.normalizeMacOrEmpty(optNonNull(obj, "mac"))
                listener.onTrustedCredentialIssued(
                    hostId = currentHostId,
                    hostName = hostName,
                    deviceId = currentDeviceId,
                    deviceToken = currentDeviceToken,
                    mac = issuedMac,
                )

                val activeDisp = optNonNull(obj, "activeDisplay").takeIf { it.isNotEmpty() }
                val activePresetObj = obj.optJSONObject("activePreset")
                activePresetId = activePresetObj?.let { optNonNull(it, "id", "balanced") } ?: "balanced"
                val rawCodec = activePresetObj?.let { optNonNull(it, "codec") } ?: ""
                if (rawCodec.contains("hevc", ignoreCase = true) || rawCodec.contains("265")) {
                    activeCodec = "hevc"
                } else if (rawCodec.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (activePresetObj != null && activePresetObj.has("fecPercent")) {
                    activeFecPercent = activePresetObj.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
                }

                val displays = parseDisplays(obj.optJSONArray("displays"))
                val presets = parsePresets(obj.optJSONArray("presets"))

                startLoops()
                if (wasReconnecting) {
                    listener.onReconnected()
                }

                if (requestedUdp && resolvedUdpPort in 1..65535) {
                    startUdpPath(hostName, displays, presets, activeDisp)
                } else {
                    activeTransport = "wss"
                    listener.onAuthOk(
                        hostName,
                        "wss",
                        observedCertSha256,
                        displays,
                        presets,
                        activeDisp,
                        activePresetId,
                    )
                    if (activePresetObj != null) {
                        notifyPresetDetails(activePresetObj)
                    }
                    requestIdr(force = true)
                }
            }

            "auth_error" -> {
                synchronized(reconnectLock) {
                    if (ws === webSocket) ws = null
                }
                cleanupSocketsOnly(forceCancel = true)
                authRejected.set(true)
                serverTerminated.set(true)
                reconnecting.set(false)
                cancelPendingReconnect()
                val code = optNonNull(obj, "code", "ERR_AUTH_FAILED")
                val rawMsg = optNonNull(obj, "message").ifEmpty {
                    when (code) {
                        "ERR_INVALID_PIN" -> {
                            val rem = obj.optInt("remainingAttempts", -1)
                            if (rem >= 0) "配对码/PIN 错误（剩余 $rem 次尝试）" else "配对码/PIN 错误"
                        }
                        "ERR_AUTH_LOCKED", "AUTH_LOCKED" -> "验证失败次数过多，主机已暂时锁定"
                        "ERR_PIN_EXPIRED", "ERR_PAIR_CODE_EXPIRED" -> "一次性配对码已过期，请刷新电脑二维码"
                        else -> ""
                    }
                }
                val localized = DisconnectReasonLocalizer.localize(code, rawMsg)
                if (localized.isRevoked) {
                    currentDeviceToken = ""
                    currentPin = ""
                    currentPairCode = ""
                    listener.onDeviceRevoked(code, localized.message)
                }
                listener.onAuthError(code, localized.message)
                listener.onDisconnectedLocalized(localized)
                listener.onDisconnected(localized.message)
            }

            "clock_pong" -> {
                val t0 = obj.optLong("clientSendUs", 0L)
                if (t0 > 0L) {
                    val nowUs = System.nanoTime() / 1000L
                    lastRttMs = ((nowUs - t0).coerceAtLeast(0L)) / 1000f
                }
            }

            "udp_registered" -> {
                activeTransport = "udp"
                listener.onStatus("UDP + FEC 高速通道已建立")
            }

            "preset_changed" -> {
                val p = obj.optJSONObject("preset")
                val id = p?.optString("id", "") ?: ""
                val c = p?.optString("codec", "") ?: ""
                if (c.contains("hevc", ignoreCase = true) || c.contains("265")) {
                    activeCodec = "hevc"
                } else if (c.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (p != null && p.has("fecPercent")) {
                    activeFecPercent = p.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
                }
                if (id.isNotEmpty()) {
                    activePresetId = id
                    listener.onPresetChanged(id)
                }
                if (p != null) {
                    notifyPresetDetails(p)
                }
            }

            "display_changed" -> {
                val dispId = obj.optString("displayId", "")
                val pObj = obj.optJSONObject("preset")
                val presetId = pObj?.optString("id", "")?.takeIf { it.isNotEmpty() }
                val c = pObj?.optString("codec", "") ?: ""
                if (c.contains("hevc", ignoreCase = true) || c.contains("265")) {
                    activeCodec = "hevc"
                } else if (c.isNotEmpty()) {
                    activeCodec = "h264"
                }
                if (presetId != null) activePresetId = presetId
                if (dispId.isNotEmpty()) {
                    listener.onDisplayChanged(dispId, presetId)
                }
                if (pObj != null) {
                    notifyPresetDetails(pObj)
                }
            }

            "clipboard_data" -> {
                listener.onClipboardText(obj.optString("text", ""))
            }

            "status" -> {
                val st = obj.optString("statusType", "STATUS")
                val detail = obj.optJSONObject("detail") ?: JSONObject()
                when (st) {
                    "SECURE_DESKTOP_ACTIVE" -> {
                        secureDesktopActive = true
                    }
                    "SECURE_DESKTOP_CLEARED" -> {
                        secureDesktopActive = false
                        clearLossWindows()
                    }
                }
                listener.onHostStatusEvent(st, detail)
                if (st == "PAIR_PENDING") {
                    listener.onPairingPendingHostApproval(optNonNull(detail, "message", "等待电脑端点击允许..."))
                } else if (st != "SECURE_DESKTOP_ACTIVE" &&
                    st != "SECURE_DESKTOP_CLEARED" &&
                    st != "SECURE_DESKTOP_RECOVERING" &&
                    st != "UIPI_ELEVATION_REQUIRED" &&
                    st != "CAPTURE_ERROR" &&
                    st != "STREAM_START_ERROR"
                ) {
                    listener.onStatus(st)
                }
            }

            "error" -> {
                val msg = obj.optString("message", obj.optString("code", "服务端错误"))
                listener.onError(msg)
            }
        }
    }

    private fun startUdpPath(
        hostName: String,
        displays: List<RemoteDisplayInfo>,
        presets: List<RemotePresetInfo>,
        activeDisp: String?,
    ) {
        val sock = DatagramSocket()
        sock.receiveBufferSize = 4 * 1024 * 1024
        sock.soTimeout = 500
        udpSocket = sock

        val nonce = ByteArray(8).also { SecureRandom().nextBytes(it) }
        val hello = CrProtocol.encodeUdpHello(sessionToken, nonce)
        val reassembler = UdpFrameReassembler(maxInFlight = 48, ttlMs = 250L)
        var prevUdpDrops = 0L
        var prevFecFrames = 0L
        var prevFecChunks = 0L

        fun syncReassemblerCounters() {
            val curFecFrames = reassembler.fecRecoveredFrames
            if (curFecFrames > prevFecFrames) {
                fecRecoveredFramesTotal.addAndGet(curFecFrames - prevFecFrames)
                prevFecFrames = curFecFrames
            }
            val curFecChunks = reassembler.fecRecoveredChunks
            if (curFecChunks > prevFecChunks) {
                fecRecoveredChunksTotal.addAndGet(curFecChunks - prevFecChunks)
                prevFecChunks = curFecChunks
            }
            val curDrops = reassembler.droppedCount
            if (curDrops > prevUdpDrops) {
                val delta = (curDrops - prevUdpDrops).toInt()
                prevUdpDrops = curDrops
                requestIdr(force = false)
                recordUdpReassemblyDrops(delta)
            }
        }

        udpRecvThread = Thread({
            try {
                val hostAddr = InetAddress.getByName(host)
                var acked = false
                val buf = ByteArray(2048)
                val pkt = DatagramPacket(buf, buf.size)
                var attempts = 0
                val startMs = System.currentTimeMillis()

                while (!closed.get() && !acked && attempts < 4) {
                    sock.send(DatagramPacket(hello, hello.size, hostAddr, resolvedUdpPort))
                    attempts++
                    val deadline = System.currentTimeMillis() + 400
                    while (!closed.get() && System.currentTimeMillis() < deadline) {
                        try {
                            sock.receive(pkt)
                            val ack = CrProtocol.decodeUdpAck(pkt.data, pkt.length)
                            if (ack != null && ack.clientNonce.contentEquals(nonce)) {
                                acked = true
                                break
                            }
                        } catch (_: java.net.SocketTimeoutException) {
                            break
                        }
                    }
                    if (System.currentTimeMillis() - startMs > 1800) break
                }

                if (closed.get()) return@Thread

                if (!acked) {
                    // UDP blocked by AP/firewall -> seamlessly fall back to WSS
                    try { sock.close() } catch (_: Exception) {}
                    if (udpSocket === sock) udpSocket = null
                    if (!pausedForBackground.get()) {
                        triggerAutoWssFallback("UDP 握手超时，自动切换为 WSS 稳定通道")
                    }
                    return@Thread
                }

                activeTransport = "udp"
                listener.onAuthOk(
                    hostName,
                    "udp",
                    observedCertSha256,
                    displays,
                    presets,
                    activeDisp,
                    activePresetId,
                )
                requestIdr(force = true)

                sock.soTimeout = 1000
                while (!closed.get() && udpSocket === sock) {
                    try {
                        sock.receive(pkt)
                        val res = reassembler.pushDatagram(pkt.data, pkt.length)
                        syncReassemblerCounters()
                        if (activeTransport != "udp") break
                        if (res != null && res.complete && res.packet != null) {
                            dispatchPacket(res.packet)
                        }
                    } catch (_: java.net.SocketTimeoutException) {
                        syncReassemblerCounters()
                        if (activeTransport != "udp") break
                    }
                }
            } catch (e: Exception) {
                if (!closed.get() && !pausedForBackground.get() && udpSocket === sock) {
                    triggerAutoWssFallback("UDP 通道异常，已切换 WSS: ${e.message}")
                }
            }
        }, "CampusUdpRecv").apply {
            isDaemon = true
            start()
        }
    }

    private fun handleBinaryPacket(raw: ByteArray) {
        val pkt = try {
            CrProtocol.decodeCrPacket(raw)
        } catch (_: Exception) {
            return
        }
        dispatchPacket(pkt)
    }

    private fun dispatchPacket(pkt: CrPacket) {
        when (pkt) {
            is CrPacket.Video -> {
                lastWidth = pkt.width
                lastHeight = pkt.height
                activeCodec = pkt.codec
                frameCountTotal.incrementAndGet()
                windowFrames.incrementAndGet()
                windowBytes.addAndGet(pkt.wireBytes.toLong())
                listener.onVideoPacket(pkt)
            }

            is CrPacket.Audio -> {
                windowBytes.addAndGet(pkt.wireBytes.toLong())
                listener.onAudioPacket(pkt)
            }
        }
    }

    private fun startLoops() {
        scheduler?.shutdownNow()
        val sched = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "CampusClientLoop").apply { isDaemon = true }
        }
        scheduler = sched
        windowStartNs = System.nanoTime()

        sched.scheduleAtFixedRate({
            if (closed.get() || !authenticated.get() || pausedForBackground.get()) return@scheduleAtFixedRate
            val curWs = ws ?: return@scheduleAtFixedRate
            val nowMs = System.currentTimeMillis()
            val lastIn = lastInboundWsMs
            if (lastIn > 0L && nowMs - lastIn > WS_HEARTBEAT_TIMEOUT_MS) {
                handleTransientSocketLoss(curWs, "心跳超时 (>12s 未收到服务端响应)", isExplicitError = false)
                try { curWs.cancel() } catch (_: Exception) {}
                return@scheduleAtFixedRate
            }

            val nowUs = System.nanoTime() / 1000L
            try {
                curWs.send(
                    JSONObject()
                        .put("type", "clock_ping")
                        .put("seq", pingSeq.getAndIncrement())
                        .put("clientSendUs", nowUs)
                        .toString()
                )
            } catch (_: Exception) {
            }
            if (activeTransport == "udp" && sessionToken.isNotEmpty()) {
                val sock = udpSocket
                if (sock != null && !sock.isClosed) {
                    udpExecutor.execute {
                        try {
                            val ka = CrProtocol.encodeUdpKeepalive(sessionToken)
                            sock.send(DatagramPacket(ka, ka.size, InetAddress.getByName(host), resolvedUdpPort))
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }, 500, 2000, TimeUnit.MILLISECONDS)

        sched.scheduleAtFixedRate({
            if (closed.get() || !authenticated.get()) return@scheduleAtFixedRate
            val nowNs = System.nanoTime()
            val spanSec = ((nowNs - windowStartNs).coerceAtLeast(100_000_000L)) / 1_000_000_000f
            val frames = windowFrames.getAndSet(0)
            val rendered = renderedFrameCounter?.invoke() ?: frames
            val decoded = decodedFrameCounter?.invoke() ?: rendered
            val drawSnap = surfaceDrawSnapshotProvider?.invoke()
                ?: SurfaceDrawMetrics.DrawSnapshot(displayedCount = rendered, p95IntervalMs = 0f, maxIntervalMs = 0f)
            val renderedFps = rendered / spanSec
            val surfaceDisplayedFps = drawSnap.displayedCount / spanSec
            val displayedFps = resolveDisplayedFps(surfaceDisplayedFps, renderedFps)
            val bytes = windowBytes.getAndSet(0L)
            windowStartNs = nowNs

            listener.onHudStats(
                HudStats(
                    transport = activeTransport.uppercase(),
                    codec = (currentCodecProvider?.invoke() ?: activeCodec).uppercase(),
                    width = lastWidth,
                    height = lastHeight,
                    fps = frames / spanSec,
                    decodedFps = decoded / spanSec,
                    displayedFps = displayedFps,
                    renderedFps = renderedFps,
                    p95FrameMs = drawSnap.p95IntervalMs,
                    maxFrameMs = drawSnap.maxIntervalMs,
                    pacingEnabled = pacingEnabledProvider?.invoke() ?: true,
                    mbps = (bytes * 8f) / spanSec / 1_000_000f,
                    rttMs = lastRttMs,
                    framesReceived = frameCountTotal.get(),
                    activePresetId = activePresetId,
                    droppedFrames = droppedCountTotal.get(),
                    fecRecoveredFrames = fecRecoveredFramesTotal.get(),
                    fecRecoveredChunks = fecRecoveredChunksTotal.get(),
                    fecPercent = activeFecPercent,
                    decoderDiagnostics = decoderDiagnosticsProvider?.invoke() ?: latestReportedDiagnostics,
                    decoderStallCount = decoderStallCountTotal.get(),
                )
            )
        }, 1000, 1000, TimeUnit.MILLISECONDS)
    }

    fun requestIdr(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastIdrReqMs < 1200) return
        lastIdrReqMs = now
        ws?.send(
            JSONObject()
                .put("type", "request_idr")
                .put("id", "idr_${seqCounter.getAndIncrement()}")
                .toString()
        )
    }

    fun setPreset(
        presetId: String? = null,
        width: Int? = null,
        height: Int? = null,
        fps: Int? = null,
        bitrateKbps: Int? = null,
        codec: String? = null,
        rc: String? = null,
        gopSeconds: Int? = null,
        fecPercent: Int? = null,
    ) {
        val obj = JSONObject()
            .put("type", "set_preset")
            .put("id", "preset_${seqCounter.getAndIncrement()}")
        if (!presetId.isNullOrBlank()) obj.put("presetId", presetId)
        if (width != null && width > 0) obj.put("width", width)
        if (height != null && height > 0) obj.put("height", height)
        if (fps != null && fps > 0) obj.put("fps", fps)
        if (bitrateKbps != null && bitrateKbps > 0) obj.put("bitrateKbps", bitrateKbps)
        if (!codec.isNullOrBlank()) obj.put("codec", codec)
        if (!rc.isNullOrBlank()) obj.put("rc", rc)
        if (gopSeconds != null && gopSeconds > 0) obj.put("gopSeconds", gopSeconds)
        if (fecPercent != null) {
            val clampedFec = fecPercent.coerceIn(0, 30)
            activeFecPercent = clampedFec
            obj.put("fecPercent", clampedFec)
        }
        ws?.send(obj.toString())
    }

    fun selectDisplay(displayId: String) {
        ws?.send(
            JSONObject()
                .put("type", "select_display")
                .put("id", "disp_${seqCounter.getAndIncrement()}")
                .put("displayId", displayId)
                .toString()
        )
    }

    fun requestClipboard() {
        ws?.send(
            JSONObject()
                .put("type", "clipboard_get")
                .put("id", "clip_get_${seqCounter.getAndIncrement()}")
                .toString()
        )
    }

    fun pushClipboard(text: String) {
        ws?.send(
            JSONObject()
                .put("type", "clipboard_set")
                .put("id", "clip_set_${seqCounter.getAndIncrement()}")
                .put("text", text)
                .toString()
        )
    }

    fun sendMouseAbs(
        xNorm: Float,
        yNorm: Float,
        buttons: Int,
        wheelY: Int = 0,
        wheelX: Int = 0,
    ) {
        sendInputPayload(buildMouseAbsPayload(xNorm, yNorm, buttons, wheelY, wheelX))
    }

    fun sendMouseRel(
        dx: Int,
        dy: Int,
        buttons: Int,
        wheelY: Int = 0,
        wheelX: Int = 0,
    ) {
        sendInputPayload(buildMouseRelPayload(dx, dy, buttons, wheelY, wheelX))
    }

    fun sendKey(scancode: Int, vk: Int, extended: Boolean, down: Boolean) {
        val obj = JSONObject()
            .put("type", "input_key")
            .put("scancode", scancode)
            .put("vk", vk)
            .put("extended", extended)
            .put("down", down)
        sendInputPayload(obj)
    }

    fun sendKeyCombo(keys: List<Triple<Int, Int, Boolean>>) {
        for ((sc, vk, ext) in keys) sendKey(sc, vk, ext, true)
        for ((sc, vk, ext) in keys.asReversed()) sendKey(sc, vk, ext, false)
    }

    fun sendTextUtf8(text: String) {
        if (text.isEmpty()) return
        val obj = JSONObject()
            .put("type", "input_key")
            .put("textUtf8", text)
        sendInputPayload(obj)
    }

    private fun sendInputPayload(obj: JSONObject) {
        if (closed.get() || !authenticated.get()) return
        val jsonStr = obj.toString()
        val sock = udpSocket
        if (activeTransport == "udp" && sock != null && !sock.isClosed && sessionToken.isNotEmpty()) {
            udpExecutor.execute {
                try {
                    val pkt = CrProtocol.encodeUdpInput(sessionToken, jsonStr)
                    sock.send(DatagramPacket(pkt, pkt.size, InetAddress.getByName(host), resolvedUdpPort))
                } catch (_: Exception) {
                    ws?.send(jsonStr)
                }
            }
        } else {
            ws?.send(jsonStr)
        }
    }

    private fun notifyPresetDetails(p: JSONObject) {
        val id = p.optString("id", activePresetId)
        val w = p.optInt("width", lastWidth)
        val h = p.optInt("height", lastHeight)
        val fps = p.optInt("fps", 60)
        val kbps = p.optInt("bitrateKbps", 25000)
        val rawC = p.optString("codec", activeCodec)
        val wireC = if (rawC.contains("hevc", ignoreCase = true) || rawC.contains("265")) "hevc" else "h264"
        val rc = p.optString("rc", "vbr")
        val gop = p.optInt("gopSeconds", 3)
        val fec = p.optInt("fecPercent", activeFecPercent).coerceIn(0, 30)
        listener.onPresetDetailsChanged(id, w, h, fps, kbps, wireC, rc, gop, fec)
    }

    private fun parsePresets(arr: JSONArray?): List<RemotePresetInfo> {
        if (arr == null) return emptyList()
        val out = mutableListOf<RemotePresetInfo>()
        for (i in 0 until arr.length()) {
            val p = arr.optJSONObject(i) ?: continue
            val id = p.optString("id", "")
            if (id.isEmpty()) continue
            out.add(
                RemotePresetInfo(
                    id = id,
                    width = p.optInt("width", 1920),
                    height = p.optInt("height", 1080),
                    fps = p.optInt("fps", 60),
                    bitrateKbps = p.optInt("bitrateKbps", 20000),
                    codec = p.optString("codec", "h264"),
                    rc = p.optString("rc", "vbr"),
                    gopSeconds = p.optInt("gopSeconds", 3),
                    fecPercent = p.optInt("fecPercent", 15),
                )
            )
        }
        return out
    }

    private fun cleanupSocketsOnly(forceCancel: Boolean = false) {
        connecting.set(false)
        authenticated.set(false)
        val prevWs = ws
        ws = null
        try { prevWs?.close(1000, "reconnect") } catch (_: Exception) {}
        if (forceCancel) {
            try { prevWs?.cancel() } catch (_: Exception) {}
        }
        val prevUdp = udpSocket
        udpSocket = null
        try { prevUdp?.close() } catch (_: Exception) {}
        udpRecvThread?.interrupt()
        udpRecvThread = null
        scheduler?.shutdownNow()
        scheduler = null
    }

    fun disconnect() {
        if (closed.getAndSet(true)) return
        cancelPendingReconnect()
        reconnectScheduler.shutdownNow()
        cleanupSocketsOnly(forceCancel = false)
        disposeHttpClient(httpClient)
        httpClient = null
        udpExecutor.shutdownNow()
    }

    companion object {
        const val MAX_RECONNECT_ATTEMPTS = 12
        const val UDP_FALLBACK_WINDOW_MS = 5_000L
        const val UDP_FALLBACK_DROP_THRESHOLD = 8
        const val WS_HEARTBEAT_TIMEOUT_MS = 12_000L

        private val TERMINAL_DISCONNECT_CODES = setOf(
            "HOST_STOPPED",
            "KICKED_BY_HOST",
            "DEVICE_REVOKED",
            "ERR_DEVICE_REVOKED",
            "ERR_INVALID_DEVICE_TOKEN",
            "AUTH_LOCKED",
            "ERR_AUTH_LOCKED",
            "HOST_SLEEP",
            "UDP_BLOCKED",
            "PAIR_REJECTED",
            "ERR_PAIR_REJECTED",
            "PAIR_TIMEOUT",
            "ERR_PAIR_TIMEOUT",
            "ERR_SESSION_REVOKED",
            "ERR_FIXED_PIN_DISABLED",
        )

        fun resolveDisplayedFps(surfaceDisplayedFps: Float, renderedFps: Float): Float {
            return if (surfaceDisplayedFps > 0.5f) surfaceDisplayedFps else renderedFps
        }

        fun buildMouseAbsPayload(
            xNorm: Float,
            yNorm: Float,
            buttons: Int,
            wheelY: Int = 0,
            wheelX: Int = 0,
        ): JSONObject {
            val obj = JSONObject()
                .put("type", "input_mouse")
                .put("mode", "abs")
                .put("xNorm", xNorm.coerceIn(0f, 1f).toDouble())
                .put("yNorm", yNorm.coerceIn(0f, 1f).toDouble())
                .put("buttons", buttons)
            if (wheelY != 0) obj.put("wheelY", wheelY)
            if (wheelX != 0) obj.put("wheelX", wheelX)
            return obj
        }

        fun buildMouseRelPayload(
            dx: Int,
            dy: Int,
            buttons: Int,
            wheelY: Int = 0,
            wheelX: Int = 0,
        ): JSONObject {
            val obj = JSONObject()
                .put("type", "input_mouse")
                .put("mode", "rel")
                .put("dx", dx)
                .put("dy", dy)
                .put("buttons", buttons)
            if (wheelY != 0) obj.put("wheelY", wheelY)
            if (wheelX != 0) obj.put("wheelX", wheelX)
            return obj
        }

        fun isTerminalDisconnectCode(code: String?): Boolean {
            val upper = code?.trim()?.uppercase().orEmpty()
            return upper.isNotEmpty() && upper in TERMINAL_DISCONNECT_CODES
        }

        private fun optNonNull(obj: JSONObject, key: String, fallback: String = ""): String {
            if (!obj.has(key) || obj.isNull(key)) return fallback
            return obj.optString(key, fallback).trim()
        }

        fun reconnectBackoffMs(attempt: Int): Long = when (attempt.coerceAtLeast(1)) {
            1 -> 1200L
            2 -> 1500L
            3 -> 2000L
            4 -> 3000L
            5 -> 4000L
            else -> 5000L
        }

        fun parseDisplays(arr: JSONArray?): List<RemoteDisplayInfo> {
            if (arr == null) return emptyList()
            val out = mutableListOf<RemoteDisplayInfo>()
            for (i in 0 until arr.length()) {
                val d = arr.optJSONObject(i) ?: continue
                val id = d.optString("displayId", d.optString("id", ""))
                if (id.isEmpty()) continue
                val rectObj = d.optJSONObject("rect")
                val w = d.optInt("width", rectObj?.optInt("width", 1920) ?: 1920)
                val h = d.optInt("height", rectObj?.optInt("height", 1080) ?: 1080)
                val hz = d.optInt("hz", 0).coerceAtLeast(0)
                val rawExact = d.optDouble("hzExact", hz.toDouble())
                val hzExact = if (rawExact.isNaN() || rawExact <= 0.0) hz.toDouble() else rawExact
                val supportedArr = d.optJSONArray("supportedHz")
                val supportedHz = if (supportedArr == null) {
                    emptyList()
                } else {
                    val set = LinkedHashSet<Int>()
                    for (j in 0 until supportedArr.length()) {
                        val v = supportedArr.optInt(j, 0)
                        if (v > 0) set.add(v)
                    }
                    set.sorted()
                }
                out.add(
                    RemoteDisplayInfo(
                        id = id,
                        name = d.optString("name", id),
                        width = w,
                        height = h,
                        isPrimary = d.optBoolean("isPrimary", false),
                        hz = hz,
                        hzExact = hzExact,
                        supportedHz = supportedHz,
                    )
                )
            }
            return out
        }
    }
}
