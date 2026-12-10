package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Bundle
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.campusstream.android.R
import com.campusstream.android.input.SessionInputBridge
import com.campusstream.android.input.TouchInputHandler.ModifierState
import com.campusstream.android.input.TouchInputHandler.StickyModifier
import com.campusstream.android.media.ContainerCompatDetector
import com.campusstream.android.media.ContainerCompatReport
import com.campusstream.android.media.DecoderDiagnostics
import com.campusstream.android.media.DecoderLadderTier
import com.campusstream.android.media.HardwareVideoDecoder
import com.campusstream.android.media.NativeAudioPlayer
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.media.UnsupportedReason
import com.campusstream.android.media.VideoCodecSelector
import com.campusstream.android.net.CampusStreamClient
import com.campusstream.android.net.HudStats
import com.campusstream.android.net.RemoteDisplayInfo
import com.campusstream.android.net.RemotePresetInfo
import com.campusstream.android.network.DiscoveredHost
import com.campusstream.android.network.FileUploadResult
import com.campusstream.android.network.LanMdnsDiscovery
import com.campusstream.android.network.SessionFileTransferHelper
import com.campusstream.android.network.UploadProgress
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.protocol.LocalizedDisconnectInfo
import com.campusstream.android.storage.CustomHotkeyStore
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.storage.StreamSettingsStore
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

class RemoteSessionActivity : AppCompatActivity(), CampusStreamClient.Listener {

    companion object {
        const val EXTRA_HOST = "host"
        const val EXTRA_HTTPS_PORT = "https_port"
        const val EXTRA_UDP_PORT = "udp_port"
        const val EXTRA_PIN = "pin"
        const val EXTRA_PAIR_CODE = "pair_code"
        const val EXTRA_HOST_ID = "host_id"
        const val EXTRA_DEVICE_ID = "device_id"
        const val EXTRA_DEVICE_TOKEN = "device_token"
        const val EXTRA_MAC = "mac"
        const val EXTRA_CERT_SHA256 = "cert_sha256"
        const val EXTRA_NAME = "name"
        const val EXTRA_PREFER_UDP = "prefer_udp"
    }

    private lateinit var surfaceView: SurfaceView
    private lateinit var textureView: TextureView
    private lateinit var surfaceBinder: SessionSurfaceBinder

    private var client: CampusStreamClient? = null
    private lateinit var videoDecoder: HardwareVideoDecoder
    private lateinit var containerCompat: ContainerCompatReport
    private lateinit var rendererFallback: RendererFallbackController
    private val surfaceDrawMetrics = SurfaceDrawMetrics()
    private lateinit var audioPlayer: NativeAudioPlayer
    private lateinit var store: DeviceStore
    private lateinit var settingsStore: StreamSettingsStore
    private lateinit var hotkeyStore: CustomHotkeyStore
    private lateinit var overlayController: SessionOverlayController
    private lateinit var inputBridge: SessionInputBridge
    private lateinit var fileTransferHelper: SessionFileTransferHelper

    private lateinit var currentSettings: StreamSettings
    private var host: String = ""
    private var httpsPort: Int = 48443
    private var udpPort: Int = 48444
    private var pin: String = ""
    private var pairCode: String = ""
    private var hostId: String = ""
    private var deviceId: String = ""
    private var deviceToken: String = ""
    private var mac: String = ""
    private var certSha256: String = ""
    private var deviceName: String = ""
    private var preferUdp: Boolean = true
    private var activeTransportName: String = "udp"
    private var activeCodecName: String = "h264"
    private var userDisconnecting: Boolean = false
    private var pendingPresetPushAfterConnect: Boolean = false
    private var initialProfileSyncedOnce: Boolean = false
    private var shownHzTipThisSession: Boolean = false
    private var codecDowngradeAttempted: Boolean = false
    @Volatile private var lastReportedDecoderStalls: Int = 0

    private var displays: List<RemoteDisplayInfo> = emptyList()
    private var presets: List<RemotePresetInfo> = emptyList()
    private var activeDisplayId: String? = null
    private var activePresetId: String = "balanced"

    private val filePickerLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
            if (uri != null) startFileUpload(uri)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_remote_session)
        SessionOverlayController.hideSystemBars(window)

        store = DeviceStore(this)
        settingsStore = StreamSettingsStore(this)
        hotkeyStore = CustomHotkeyStore(this)
        fileTransferHelper = SessionFileTransferHelper(this)

        host = intent.getStringExtra(EXTRA_HOST).orEmpty()
        httpsPort = intent.getIntExtra(EXTRA_HTTPS_PORT, 48443)
        udpPort = intent.getIntExtra(EXTRA_UDP_PORT, 48444)
        pin = intent.getStringExtra(EXTRA_PIN).orEmpty()
        pairCode = intent.getStringExtra(EXTRA_PAIR_CODE).orEmpty()
        hostId = intent.getStringExtra(EXTRA_HOST_ID).orEmpty()
        deviceId = intent.getStringExtra(EXTRA_DEVICE_ID).orEmpty().ifBlank { store.getOrCreateClientDeviceId() }
        deviceToken = intent.getStringExtra(EXTRA_DEVICE_TOKEN).orEmpty()
        mac = DeviceStore.normalizeMacOrEmpty(intent.getStringExtra(EXTRA_MAC).orEmpty())
        certSha256 = intent.getStringExtra(EXTRA_CERT_SHA256).orEmpty()
        deviceName = intent.getStringExtra(EXTRA_NAME).orEmpty().ifEmpty { host }

        if (host.isEmpty() || (deviceToken.isEmpty() && pairCode.isEmpty() && pin.isEmpty())) {
            finish()
            return
        }

        currentSettings = settingsStore.load()
        preferUdp = if (intent.hasExtra(EXTRA_PREFER_UDP)) {
            intent.getBooleanExtra(EXTRA_PREFER_UDP, currentSettings.preferUdp)
        } else {
            currentSettings.preferUdp
        }
        currentSettings = currentSettings.copy(preferUdp = preferUdp).normalized()
        activeTransportName = if (preferUdp) "udp" else "wss"
        activeCodecName = currentSettings.codec
        SessionOverlayController.requestHighRefreshRateWindow(this, currentSettings.fps)

        surfaceView = findViewById(R.id.remote_surface)
        textureView = findViewById(R.id.remote_texture)

        audioPlayer = NativeAudioPlayer()
        containerCompat = ContainerCompatDetector.detect(VideoCodecSelector.enumerateSystemVideoDecoderNames())
        val initialMime = if (currentSettings.codec == "hevc") "video/hevc" else "video/avc"
        rendererFallback = RendererFallbackController(
            initialSettings = currentSettings,
            containerCompat = containerCompat,
            persistedPreferredRenderer = settingsStore.getPreferredDecoderChoice(initialMime)?.rendererMode,
        )
        surfaceBinder = SessionSurfaceBinder(
            surfaceView = surfaceView,
            textureView = textureView,
            fallbackController = rendererFallback,
            onSurfaceChanged = { surf ->
                if (::videoDecoder.isInitialized) {
                    videoDecoder.setSurface(surf, isTextureSurface = surf != null && rendererFallback.isTextureActive)
                }
            },
            onResetDrawMetrics = { surfaceDrawMetrics.reset() },
            onTextureFrameUpdated = {
                if (::videoDecoder.isInitialized) videoDecoder.notifySurfaceFrameDrawn()
                if (!surfaceBinder.hasMediaCodecFrameRendered) surfaceDrawMetrics.onFrameDrawn(System.nanoTime())
            },
            onApplyViewportTransform = { if (::inputBridge.isInitialized) inputBridge.applyViewportTransform() },
        )
        videoDecoder = HardwareVideoDecoder(
            onNeedIdr = { client?.requestIdr(force = false) },
            onVideoSizeChanged = { w, h -> runOnUiThread { inputBridge.setVideoSize(w, h) } },
            onNetworkDiscontinuity = { client?.reportVideoDiscontinuity() },
            onFrameRendered = { renderTimeNs ->
                surfaceBinder.hasMediaCodecFrameRendered = true
                surfaceDrawMetrics.onFrameDrawn(renderTimeNs)
                overlayController.maybeClearBannerOnVideoFrame()
            },
            onDecoderDiagnostics = { diag -> handleDecoderDiagnostics(diag) },
            onRendererFallbackSuggested = { reason -> runOnUiThread { handleRendererFallbackSuggested(reason) } },
            onCodecUnsupported = { reason -> runOnUiThread { handleCodecUnsupported(reason) } },
            onDecoderSucceeded = { codecName, tier, mime ->
                runOnUiThread {
                    settingsStore.savePreferredDecoderChoice(mime, codecName, tier, rendererFallback.activeModeWireName)
                }
            },
            onCodecBlacklisted = { codecName, tier, _ -> runOnUiThread { handleCodecBlacklisted(codecName, tier) } },
            initialHarmonyCompatMode = currentSettings.harmonyCompatMode,
            initialContainerCompat = containerCompat,
            initialBlacklistedCodecs = settingsStore.getBlacklistedCodecs(),
            initialPreferredDecoder = { mime -> settingsStore.getPreferredDecoderHint(mime) },
        )
        surfaceBinder.attach()

        val rootView = findViewById<View>(R.id.session_root)
        overlayController = SessionOverlayController(
            activity = this,
            rootView = rootView,
            settingsStore = settingsStore,
            hotkeyStore = hotkeyStore,
            callbacks = overlayCallbacks,
        )
        inputBridge = SessionInputBridge(
            context = this,
            rootView = rootView,
            surfaceView = surfaceView,
            textureView = textureView,
            callbacks = inputCallbacks,
        )
        overlayController.attachInputBridge(inputBridge)
        inputBridge.wire()
        overlayController.init(deviceName)
        applyLocalSettings(currentSettings, initial = true)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    overlayController.drawerOpen -> overlayController.closeDrawer()
                    inputBridge.keyboardOpen -> inputBridge.closeSoftKeyboard(currentFocus)
                    else -> userDisconnectAndFinish()
                }
            }
        })

        client = CampusStreamClient(
            host = host,
            httpsPort = httpsPort,
            udpPortHint = udpPort,
            pin = pin,
            pairCode = pairCode,
            deviceId = deviceId,
            deviceToken = deviceToken,
            expectedCertSha256 = certSha256.takeIf { it.isNotEmpty() },
            hostIdHint = hostId,
            preferUdp = preferUdp,
            initialFecPercent = currentSettings.fecPercent,
            autoReconnect = currentSettings.autoReconnect,
            decodedFrameCounter = { videoDecoder.consumeDecodedFrames() },
            renderedFrameCounter = { videoDecoder.consumeRenderedFrames() },
            surfaceDrawSnapshotProvider = { surfaceDrawMetrics.consumeWindowSnapshot() },
            pacingEnabledProvider = { videoDecoder.pacingEnabled },
            currentCodecProvider = { videoDecoder.currentCodec },
            decoderDiagnosticsProvider = { videoDecoder.getDiagnosticsSnapshot() },
            ipRecoveryProvider = { targetHostId, targetCert ->
                LanMdnsDiscovery.discoverMatchingHost(this, targetHostId, targetCert, timeoutMs = 2500L)
            },
            listener = this,
        ).also { it.connect() }
    }

    private val inputCallbacks = object : SessionInputBridge.Callbacks {
        override fun getSettings(): StreamSettings = currentSettings
        override fun updateImeSyncMode(nextMode: String): StreamSettings =
            settingsStore.update { it.copy(imeSyncMode = nextMode) }.also { currentSettings = it }
        override fun isDrawerOpen(): Boolean = overlayController.drawerOpen
        override fun isModalShowing(): Boolean = overlayController.isModalShowing
        override fun onSendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int) { client?.sendMouseAbs(xNorm, yNorm, buttons, wheelY, 0) }
        override fun onSendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int, wheelX: Int) { client?.sendMouseAbs(xNorm, yNorm, buttons, wheelY, wheelX) }
        override fun onSendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int) { client?.sendMouseRel(dx, dy, buttons, wheelY, 0) }
        override fun onSendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int, wheelX: Int) { client?.sendMouseRel(dx, dy, buttons, wheelY, wheelX) }
        override fun onSendKey(scancode: Int, vk: Int, extended: Boolean, down: Boolean) { client?.sendKey(scancode, vk, extended, down) }
        override fun onSendTextUtf8(text: String) { client?.sendTextUtf8(text) }
        override fun onPerformHapticTap(view: View) = overlayController.performHapticTap(view)
        override fun onModifiersStateUpdated(states: Map<StickyModifier, ModifierState>) {
            overlayController.updateDrawerModifiers(states)
        }
        override fun onCursorUiSync(dragLocked: Boolean) = overlayController.updateDragLockVisual(dragLocked)
        override fun onZoomScaleChanged(zoomScale: Float) = overlayController.updateZoomPillsUi(zoomScale)
        override fun onKeyboardVisibilityChanged(open: Boolean) = overlayController.onKeyboardVisibilityChanged(open)
        override fun onAddHotkeyRequested() = overlayController.showHotkeyEditor(null)
        override fun onCloseDrawerIfOpen() { if (overlayController.drawerOpen) overlayController.closeDrawer() }
        override fun onRestoreSystemBars() = SessionOverlayController.hideSystemBars(window)
        override fun isTextureRendererActive(): Boolean = rendererFallback.isTextureActive
        override fun onPhysicalPointerActiveChanged(active: Boolean) = overlayController.setPhysicalPointerActive(active)
        override fun onToggleDrawerRequested() = overlayController.toggleDrawer()
        override fun onPointerCaptureStateChanged(captured: Boolean) {
            val msg = if (captured) "已锁定鼠标指针（Ctrl+Alt+Shift+P 退出）" else "已释放鼠标指针锁定"
            Toast.makeText(this@RemoteSessionActivity, msg, Toast.LENGTH_SHORT).show()
        }
    }

    private val overlayCallbacks = object : SessionOverlayController.Callbacks {
        override fun getSettings(): StreamSettings = currentSettings
        override fun onLocalSettingsUpdated(updated: StreamSettings) { currentSettings = updated }
        override fun onApplyStreamSettings(saved: StreamSettings) = applyAndPushSettings(saved)
        override fun isAudioMuted(): Boolean = audioPlayer.muted
        override fun onToggleAudioMute(): Boolean = (!audioPlayer.muted).also { audioPlayer.muted = it }
        override fun getDisplays(): List<RemoteDisplayInfo> = displays
        override fun onSelectDisplay(displayId: String) { client?.selectDisplay(displayId) }
        override fun onRequestClipboard() { client?.requestClipboard() }
        override fun onPushClipboard(text: String) { client?.pushClipboard(text) }
        override fun onSendFileRequested() { filePickerLauncher.launch(arrayOf("*/*")) }
        override fun onSendMouseWakeNudge() { client?.sendMouseRel(0, 0, 0, 0) }
        override fun onRequestIdr(force: Boolean) { client?.requestIdr(force = force) }
        override fun onClearSecureDesktopState() { client?.clearSecureDesktopState() }
        override fun onReconnectNow(newPin: String?, clearExpectedCert: Boolean) {
            client?.reconnectNow(newPin = newPin, clearExpectedCert = clearExpectedCert)
        }
        override fun onNewPinEntered(newPin: String) {
            pin = newPin; pairCode = newPin; deviceToken = ""
            persistDevicePreference(preferUdp)
        }
        override fun onClearPinnedCert() {
            certSha256 = ""
            persistDevicePreference(preferUdp)
        }
        override fun onUserDisconnect() = userDisconnectAndFinish()
        override fun isTextureRendererActive(): Boolean = rendererFallback.isTextureActive
        override fun getDecoderDiagnostics(): DecoderDiagnostics = videoDecoder.getDiagnosticsSnapshot()
        override fun getDiagnosticExtraContext(): Map<String, String> = mapOf(
            "containerReport" to containerCompat.summary(),
            "rendererReason" to rendererFallback.activeDecision.reason,
        )
        override fun onResetDecoderCache() = resetDecoderCacheAndReprobe()
        override fun onDrawerStateChanged(open: Boolean) = inputBridge.onDrawerOrModalStateChanged()
    }

    private fun applyAndPushSettings(saved: StreamSettings) {
        codecDowngradeAttempted = false
        val prevTransportUdp = activeTransportName == "udp"
        applyLocalSettings(saved)
        preferUdp = saved.preferUdp
        persistDevicePreference(saved.preferUdp)
        if (saved.preferUdp != prevTransportUdp) {
            pendingPresetPushAfterConnect = true
            client?.switchTransport(saved.preferUdp)
        } else {
            pushPresetToHost(saved)
        }
        val curDisp = displays.find { it.id == activeDisplayId }
            ?: displays.find { it.isPrimary } ?: displays.firstOrNull()
        val hzTip = StreamSettings.buildDisplayHzMismatchTip(saved.fps, curDisp)
        Toast.makeText(this, hzTip ?: "已应用串流设置", if (hzTip != null) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show()
    }

    private fun startFileUpload(uri: Uri) {
        val c = client
        if (c == null || !c.isConnected || c.activeSessionToken.isBlank()) {
            Toast.makeText(this, "当前未建立安全连接，无法发送文件", Toast.LENGTH_SHORT).show()
            return
        }
        fileTransferHelper.uploadDocumentAsync(
            uri = uri,
            host = c.activeHost,
            httpsPort = c.activeHttpsPort,
            expectedCertSha256 = c.activeExpectedCertSha256,
            bearerToken = c.activeSessionToken,
            listener = object : SessionFileTransferHelper.Listener {
                override fun onUploadStarted(fileName: String, totalBytes: Long) = runOnUiThread {
                    overlayController.updateFileTransferProgress(fileName, 0, "正在发送 $fileName...")
                }
                override fun onUploadProgress(progress: UploadProgress) = runOnUiThread {
                    val pct = progress.percent
                    val txt = if (pct != null) "正在发送 ${progress.fileName} ($pct%)..." else "正在发送 ${progress.fileName}..."
                    overlayController.updateFileTransferProgress(progress.fileName, pct, txt)
                }
                override fun onUploadSucceeded(result: FileUploadResult) = runOnUiThread {
                    overlayController.updateFileTransferProgress(result.savedName, 100, "已送达电脑下载目录: ${result.savedName}", isDone = true)
                    Toast.makeText(this@RemoteSessionActivity, "文件已发送至电脑: ${result.savedName}", Toast.LENGTH_SHORT).show()
                }
                override fun onUploadFailed(fileName: String, reason: String) = runOnUiThread {
                    overlayController.updateFileTransferProgress(fileName, 0, "发送失败 ($fileName): $reason", isError = true)
                    Toast.makeText(this@RemoteSessionActivity, "发送失败: $reason", Toast.LENGTH_LONG).show()
                }
            },
        )
    }

    private fun applyLocalSettings(settings: StreamSettings, initial: Boolean = false) {
        val prevActiveMode = if (initial) null else rendererFallback.activeMode
        currentSettings = settings.normalized()
        inputBridge.applySettings(currentSettings)
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())
        videoDecoder.setTargetFps(currentSettings.fps)
        videoDecoder.setHarmonyCompatMode(currentSettings.harmonyCompatMode)
        client?.autoReconnectEnabled = currentSettings.autoReconnect
        SessionOverlayController.requestHighRefreshRateWindow(this, currentSettings.fps)
        overlayController.applyHudMode(currentSettings.hudMode)
        overlayController.updateModeUi()
        overlayController.updateQuickHotkeyBarVisibility()
        val decision = rendererFallback.syncFromSettings(currentSettings)
        if (initial || prevActiveMode != decision.mode) surfaceBinder.applyMode(decision.mode)
    }

    private fun handleDecoderDiagnostics(diag: DecoderDiagnostics) {
        if (diag.stalls > lastReportedDecoderStalls) {
            lastReportedDecoderStalls = diag.stalls
            client?.reportDecoderStall(diag)
        }
        runOnUiThread { overlayController.updateDecoderDiagnostics(diag) }
    }

    private fun handleRendererFallbackSuggested(reason: String) {
        val promoted = rendererFallback.onFallbackSuggested(reason) ?: return
        surfaceBinder.applyMode(promoted.mode)
        Toast.makeText(this, "检测到画面渲染异常，已自动切换兼容渲染 (Texture)", Toast.LENGTH_SHORT).show()
    }

    private fun handleCodecUnsupported(reason: UnsupportedReason) {
        if (codecDowngradeAttempted) return
        codecDowngradeAttempted = true
        videoDecoder.clearSessionBlacklist()
        val targetRes = if (currentSettings.resolution == "720p") "720p" else "1080p"
        val downgraded = currentSettings.copy(codec = "h264", resolution = targetRes).normalized()
        currentSettings = downgraded
        pushPresetToHost(downgraded)
        val label = if (reason == UnsupportedReason.HEVC) "H.265/HEVC" else "超高分辨率"
        Toast.makeText(this, "当前设备不支持 $label 解码，已自动降级为 H.264 1080p", Toast.LENGTH_LONG).show()
    }

    private fun handleCodecBlacklisted(codecName: String, tier: DecoderLadderTier) {
        settingsStore.clearPreferredDecoderIfMatches(codecName, tier)
        if (!tier.isSoftware && tier == DecoderLadderTier.HW_INLINE) {
            videoDecoder.setPersistedBlacklistedCodecs(settingsStore.addBlacklistedCodec(codecName))
        }
    }

    private fun resetDecoderCacheAndReprobe() {
        settingsStore.resetDecoderCache()
        videoDecoder.setPersistedBlacklistedCodecs(emptySet())
        videoDecoder.clearSessionBlacklist()
        codecDowngradeAttempted = false
        val decision = rendererFallback.resetForCacheClear(currentSettings)
        surfaceBinder.applyMode(decision.mode)
        client?.requestIdr(force = true)
        Toast.makeText(this, "已重置解码器缓存并重新探测", Toast.LENGTH_SHORT).show()
    }

    private fun pushPresetToHost(settings: StreamSettings) {
        val (w, h) = settings.resolvedDimensions()
        client?.setPreset(
            presetId = settings.resolvedPresetId(),
            width = w, height = h, fps = settings.fps,
            bitrateKbps = settings.resolvedBitrateKbps(),
            codec = settings.resolvedServerCodec(),
            rc = settings.rc, gopSeconds = settings.gopSeconds, fecPercent = settings.fecPercent,
        )
    }

    private fun persistDevicePreference(useUdp: Boolean) {
        store.upsert(
            SavedHostDevice(
                id = UUID.randomUUID().toString(),
                hostId = hostId,
                name = deviceName.ifEmpty { host },
                host = host, httpsPort = httpsPort, udpPort = udpPort,
                pin = if (deviceToken.isBlank()) pin else "",
                certSha256 = certSha256,
                deviceId = deviceId, deviceToken = deviceToken, mac = mac,
                preferUdp = useUdp, lastConnectedMs = System.currentTimeMillis(),
            )
        )
    }

    private fun userDisconnectAndFinish() {
        userDisconnecting = true
        inputBridge.onPause()
        client?.disconnect()
        finish()
    }

    override fun onPairingPendingHostApproval(message: String) = runOnUiThread {
        overlayController.setHudStatusText("等待电脑端确认...")
        overlayController.showPairingWaiting(deviceName)
    }

    override fun onTrustedCredentialIssued(
        hostId: String, hostName: String, deviceId: String, deviceToken: String, mac: String,
    ) {
        if (hostId.isNotEmpty()) this.hostId = hostId
        if (hostName.isNotEmpty()) this.deviceName = hostName
        if (deviceId.isNotEmpty()) this.deviceId = deviceId
        if (deviceToken.isNotEmpty()) { this.deviceToken = deviceToken; this.pin = ""; this.pairCode = "" }
        if (mac.isNotEmpty()) this.mac = mac
        store.saveTrustedCredential(
            hostId = this.hostId, hostName = this.deviceName, host = this.host,
            httpsPort = this.httpsPort, udpPort = this.udpPort, certSha256 = this.certSha256,
            deviceId = this.deviceId, deviceToken = this.deviceToken, mac = this.mac, preferUdp = this.preferUdp,
        )
    }

    override fun onDeviceRevoked(code: String, message: String) {
        deviceToken = ""; pin = ""; pairCode = ""
        store.revokeDeviceToken(hostId = hostId, host = host, httpsPort = httpsPort, deviceId = deviceId)
        runOnUiThread { Toast.makeText(this, message, Toast.LENGTH_LONG).show() }
    }

    override fun onHostIpRecovered(discovered: DiscoveredHost) {
        host = discovered.ip; httpsPort = discovered.httpsPort; udpPort = discovered.udpPort
        if (discovered.mac.isNotEmpty()) mac = discovered.mac
        store.updateHostEndpointStrictly(hostId, certSha256, discovered.ip, discovered.httpsPort, discovered.udpPort, discovered.hostName, discovered.mac)
    }

    override fun onAuthOk(
        hostName: String, transport: String, observedCertSha256: String?,
        displays: List<RemoteDisplayInfo>, presets: List<RemotePresetInfo>,
        activeDisplayId: String?, activePresetId: String,
    ) {
        this.displays = displays; this.presets = presets
        this.activeDisplayId = activeDisplayId; this.activePresetId = activePresetId
        this.activeTransportName = transport.lowercase()
        if (client?.isAutoFallbackActive != true) this.preferUdp = activeTransportName == "udp"
        if (!observedCertSha256.isNullOrEmpty()) this.certSha256 = observedCertSha256
        persistDevicePreference(this.preferUdp)

        val shouldPushProfile = pendingPresetPushAfterConnect || !initialProfileSyncedOnce
        pendingPresetPushAfterConnect = false; initialProfileSyncedOnce = true
        if (shouldPushProfile) {
            val activeInfo = presets.find { it.id == activePresetId }
            val matches = activeInfo != null && activePresetId == currentSettings.resolvedPresetId() &&
                activeInfo.fps == currentSettings.fps && activeInfo.bitrateKbps == currentSettings.resolvedBitrateKbps() &&
                activeInfo.codec.contains(currentSettings.codec, true) && activeInfo.rc.equals(currentSettings.rc, true) &&
                activeInfo.gopSeconds == currentSettings.gopSeconds && activeInfo.fecPercent == currentSettings.fecPercent
            if (!matches) pushPresetToHost(currentSettings)
        }
        val activeDisplay = displays.find { it.id == activeDisplayId } ?: displays.find { it.isPrimary } ?: displays.firstOrNull()
        val hzTip = StreamSettings.buildDisplayHzMismatchTip(currentSettings.fps, activeDisplay)
        runOnUiThread {
            overlayController.hideDisconnectOverlay(); overlayController.dismissDialogs()
            inputBridge.touchHandler.reassertStickyModifiers()
            overlayController.setHostTitle(hostName)
            overlayController.setConnectionBadge("${transport.uppercase()} · 已连接")
            overlayController.setHudStatusText("${transport.uppercase()} · 已连接 $hostName")
            if (hzTip != null && !shownHzTipThisSession) {
                shownHzTipThisSession = true
                Toast.makeText(this, hzTip, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onPresetDetailsChanged(
        presetId: String, width: Int, height: Int, fps: Int, bitrateKbps: Int,
        codec: String, rc: String, gopSeconds: Int, fecPercent: Int,
    ) {
        activePresetId = presetId
        if (fps > 0) {
            videoDecoder.setTargetFps(fps)
            runOnUiThread { SessionOverlayController.requestHighRefreshRateWindow(this, fps) }
        }
    }

    override fun onTransportChanged(transport: String, autoFallback: Boolean) {
        activeTransportName = transport.lowercase()
        if (!autoFallback) { preferUdp = activeTransportName == "udp"; persistDevicePreference(preferUdp) }
        runOnUiThread { overlayController.setConnectionBadge("${transport.uppercase()} · 已切换") }
    }

    override fun onReconnecting(attempt: Int, maxAttempts: Int, delayMs: Long) = runOnUiThread {
        val msg = "自动重连中 ($attempt/$maxAttempts)..."
        overlayController.setHudStatusText(msg); overlayController.setConnectionBadge(msg)
        overlayController.showDisconnectOverlay(
            title = "网络波动 · 自动重连中 ($attempt/$maxAttempts)",
            reason = String.format(Locale.US, "正在保持会话配置，%.1fs 后尝试重新连接...", delayMs / 1000f),
        )
    }

    override fun onReconnected() = runOnUiThread {
        overlayController.hideDisconnectOverlay()
        Toast.makeText(this, "网络已恢复连接", Toast.LENGTH_SHORT).show()
    }

    override fun onHostStatusEvent(statusType: String, detail: JSONObject) = runOnUiThread {
        overlayController.onHostStatusEvent(statusType, detail)
    }

    override fun onAuthError(code: String, message: String) {
        if (userDisconnecting) return
        runOnUiThread {
            if (code == "ERR_INVALID_PIN" || code == "ERR_PIN_EXPIRED" || code == "ERR_INVALID_PAIR_CODE") {
                overlayController.showEditPinDialog(pin, fromAuthError = true, message = message)
            } else {
                Toast.makeText(this, message, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onCertMismatch(expectedSha256: String?, actualSha256: String?, message: String) {
        if (userDisconnecting) return
        runOnUiThread {
            overlayController.showDisconnectOverlay("主机证书指纹已变更", "电脑端可能重新生成了证书，请确认信任后重连", suggestRescanPair = true)
            overlayController.showCertMismatchDialog(expectedSha256, actualSha256)
        }
    }

    override fun onDisconnectedLocalized(info: LocalizedDisconnectInfo) {
        if (userDisconnecting) return
        runOnUiThread {
            overlayController.setHudStatusText("已断开", "${info.title}: ${info.message}")
            overlayController.setConnectionBadge("已断开")
            overlayController.showLocalizedDisconnect(info)
        }
    }

    override fun onVideoPacket(packet: CrPacket.Video) {
        if (activeCodecName != packet.codec) activeCodecName = packet.codec
        videoDecoder.enqueue(packet)
    }

    override fun onAudioPacket(packet: CrPacket.Audio) { audioPlayer.enqueue(packet) }
    override fun onPresetChanged(presetId: String) { activePresetId = presetId }
    override fun onDisplayChanged(displayId: String, presetId: String?) {
        activeDisplayId = displayId; if (presetId != null) activePresetId = presetId
        runOnUiThread { Toast.makeText(this, "已切换显示器: $displayId", Toast.LENGTH_SHORT).show() }
    }
    override fun onClipboardText(text: String) = runOnUiThread {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("CampusStream", text))
        Toast.makeText(this, "已复制到手机剪贴板 (${text.length} 字符)", Toast.LENGTH_SHORT).show()
    }
    override fun onHudStats(stats: HudStats) = runOnUiThread {
        overlayController.updateHudStats(stats, videoDecoder.pacingMode.name)
    }
    override fun onStatus(message: String) = runOnUiThread { Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    override fun onError(message: String) = runOnUiThread {
        overlayController.setHudStatusText("异常: $message")
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }
    override fun onDisconnected(reason: String) {
        if (userDisconnecting) return
        runOnUiThread { overlayController.setHudStatusText("已断开", "连接已断开: $reason"); overlayController.setConnectionBadge("已断开") }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        inputBridge.dispatchHardwareKeyEvent(event, currentFocus)?.let { return it }
        return super.dispatchKeyEvent(event)
    }

    override fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (::inputBridge.isInitialized && inputBridge.dispatchGenericMotionEvent(event)) return true
        return super.onGenericMotionEvent(event)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (::inputBridge.isInitialized) inputBridge.onWindowFocusChanged(hasFocus)
        if (hasFocus) SessionOverlayController.hideSystemBars(window)
    }

    override fun onPointerCaptureChanged(hasCapture: Boolean) {
        super.onPointerCaptureChanged(hasCapture)
        if (::inputBridge.isInitialized) inputBridge.onPointerCaptureChanged(hasCapture)
    }

    override fun onStart() { super.onStart(); SessionOverlayController.hideSystemBars(window) }

    override fun onResume() {
        super.onResume()
        SessionOverlayController.hideSystemBars(window)
        val c = client
        c?.setAppInBackground(false)
        if (!userDisconnecting && c != null && !c.isConnected && !c.isConnecting &&
            !c.isAuthRejected && !c.isCertMismatchPending && !c.isServerTerminated
        ) {
            overlayController.showDisconnectOverlay("正在恢复连接...", "已回到前台，正在重新建立桌面连接...")
            c.reconnectNow()
        }
    }

    override fun onPause() { super.onPause(); inputBridge.onPause() }
    override fun onStop() { super.onStop(); if (!isChangingConfigurations) client?.setAppInBackground(true) }
    override fun onDestroy() {
        super.onDestroy()
        overlayController.destroy()
        inputBridge.onDestroy()
        client?.disconnect()
        videoDecoder.release()
        audioPlayer.release()
        if (::surfaceBinder.isInitialized) surfaceBinder.release()
    }
}
