package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.SurfaceTexture
import android.net.Uri
import android.os.Bundle
import android.view.KeyEvent
import android.view.Surface
import android.view.SurfaceHolder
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
import com.campusstream.android.media.HardwareVideoDecoder
import com.campusstream.android.media.NativeAudioPlayer
import com.campusstream.android.media.SurfaceDrawMetrics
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

class RemoteSessionActivity :
    AppCompatActivity(),
    TextureView.SurfaceTextureListener,
    SurfaceHolder.Callback,
    CampusStreamClient.Listener {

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
    private var textureDecoderSurface: Surface? = null
    private var surfaceHolderReady: Boolean = false
    private var hasMediaCodecFrameRendered: Boolean = false

    private var client: CampusStreamClient? = null
    private lateinit var videoDecoder: HardwareVideoDecoder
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
        surfaceView.holder.addCallback(this)
        textureView.isOpaque = true
        textureView.surfaceTextureListener = this

        audioPlayer = NativeAudioPlayer()
        videoDecoder = HardwareVideoDecoder(
            onNeedIdr = { client?.requestIdr(force = false) },
            onVideoSizeChanged = { w, h -> runOnUiThread { inputBridge.setVideoSize(w, h) } },
            onContinuityBreak = { client?.reportVideoDiscontinuity() },
            onFrameRendered = { renderTimeNs ->
                hasMediaCodecFrameRendered = true
                surfaceDrawMetrics.onFrameDrawn(renderTimeNs)
                overlayController.maybeClearBannerOnVideoFrame()
            },
        )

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
        override fun onSendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int) {
            client?.sendMouseAbs(xNorm, yNorm, buttons, wheelY)
        }
        override fun onSendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int) {
            client?.sendMouseRel(dx, dy, buttons, wheelY)
        }
        override fun onSendKey(scancode: Int, vk: Int, extended: Boolean, down: Boolean) {
            client?.sendKey(scancode, vk, extended, down)
        }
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
    }

    private fun applyAndPushSettings(saved: StreamSettings) {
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
        val prevRenderer = if (initial) "" else currentSettings.rendererMode
        currentSettings = settings.normalized()
        inputBridge.applySettings(currentSettings)
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())
        videoDecoder.setTargetFps(currentSettings.fps)
        client?.autoReconnectEnabled = currentSettings.autoReconnect
        SessionOverlayController.requestHighRefreshRateWindow(this, currentSettings.fps)
        overlayController.applyHudMode(currentSettings.hudMode)
        overlayController.updateModeUi()
        overlayController.updateQuickHotkeyBarVisibility()
        if (initial || prevRenderer != currentSettings.rendererMode) applyRendererMode(currentSettings.rendererMode)
    }

    private fun applyRendererMode(rendererMode: String) {
        val wantSurface = rendererMode != "texture"
        hasMediaCodecFrameRendered = false
        surfaceDrawMetrics.reset()
        if (wantSurface) {
            textureView.visibility = View.GONE
            surfaceView.visibility = View.VISIBLE
            inputBridge.applyViewportTransform()
            val surf = surfaceView.holder.surface
            if (surfaceHolderReady && surf != null && surf.isValid) videoDecoder.setSurface(surf)
        } else {
            surfaceView.visibility = View.GONE
            textureView.visibility = View.VISIBLE
            inputBridge.applyViewportTransform()
            if (textureView.isAvailable && textureView.surfaceTexture != null) {
                if (textureDecoderSurface == null || textureDecoderSurface?.isValid != true) {
                    textureDecoderSurface?.release()
                    textureDecoderSurface = Surface(textureView.surfaceTexture)
                }
                videoDecoder.setSurface(textureDecoderSurface)
            }
        }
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

    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceHolderReady = true
        if (currentSettings.rendererMode != "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(holder.surface)
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceHolderReady = false
        if (currentSettings.rendererMode != "texture") {
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(null)
        }
    }

    override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        textureDecoderSurface?.release()
        val surf = Surface(surfaceTexture)
        textureDecoderSurface = surf
        if (currentSettings.rendererMode == "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            inputBridge.applyViewportTransform()
            videoDecoder.setSurface(surf)
        }
    }

    override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        if (currentSettings.rendererMode == "texture") inputBridge.applyViewportTransform()
    }

    override fun onSurfaceTextureDestroyed(surfaceTexture: SurfaceTexture): Boolean {
        if (currentSettings.rendererMode == "texture") {
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(null)
        }
        textureDecoderSurface?.release()
        textureDecoderSurface = null
        return true
    }

    override fun onSurfaceTextureUpdated(surfaceTexture: SurfaceTexture) {
        if (!hasMediaCodecFrameRendered && currentSettings.rendererMode == "texture") {
            surfaceDrawMetrics.onFrameDrawn(System.nanoTime())
        }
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
        textureDecoderSurface?.release()
        textureDecoderSurface = null
    }
}
