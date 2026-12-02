package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.os.Bundle
import android.view.MotionEvent
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.campusstream.android.R
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.media.HardwareVideoDecoder
import com.campusstream.android.media.NativeAudioPlayer
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.net.CampusStreamClient
import com.campusstream.android.net.HudStats
import com.campusstream.android.net.RemoteDisplayInfo
import com.campusstream.android.net.RemotePresetInfo
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import java.util.Locale
import java.util.UUID
import kotlin.math.abs
import kotlin.math.roundToInt

class RemoteSessionActivity :
    AppCompatActivity(),
    TextureView.SurfaceTextureListener,
    CampusStreamClient.Listener {

    companion object {
        const val EXTRA_HOST = "host"
        const val EXTRA_HTTPS_PORT = "https_port"
        const val EXTRA_UDP_PORT = "udp_port"
        const val EXTRA_PIN = "pin"
        const val EXTRA_CERT_SHA256 = "cert_sha256"
        const val EXTRA_NAME = "name"
        const val EXTRA_PREFER_UDP = "prefer_udp"
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var textureView: TextureView
    private lateinit var cursorOverlay: VirtualCursorOverlayView
    private lateinit var txtHudStatus: TextView
    private lateinit var controlPanel: LinearLayout
    private lateinit var virtualMouseBar: LinearLayout
    private lateinit var btnQuickMode: Button
    private lateinit var btnModeToggle: Button
    private lateinit var btnPreset: Button
    private lateinit var btnCodecToggle: Button
    private lateinit var btnPacingToggle: Button
    private lateinit var btnAudioToggle: Button
    private lateinit var btnZoomReset: Button
    private lateinit var btnTransportToggle: Button
    private lateinit var btnVmLeft: Button
    private lateinit var btnVmRight: Button
    private lateinit var btnVmDragLock: Button

    private var decoderSurface: Surface? = null
    private var client: CampusStreamClient? = null
    private lateinit var videoDecoder: HardwareVideoDecoder
    private val surfaceDrawMetrics = SurfaceDrawMetrics()
    private lateinit var audioPlayer: NativeAudioPlayer
    private lateinit var touchHandler: TouchInputHandler
    private lateinit var store: DeviceStore

    private var host: String = ""
    private var httpsPort: Int = 48443
    private var udpPort: Int = 48444
    private var pin: String = ""
    private var certSha256: String = ""
    private var deviceName: String = ""
    private var preferUdp: Boolean = false
    private var activeTransportName: String = "wss"
    private var activeCodecName: String = "h264"

    private var displays: List<RemoteDisplayInfo> = emptyList()
    private var presets: List<RemotePresetInfo> = emptyList()
    private var activePresetId: String = "balanced"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        requestHighRefreshRateWindow()
        setContentView(R.layout.activity_remote_session)
        hideSystemBars()

        host = intent.getStringExtra(EXTRA_HOST).orEmpty()
        httpsPort = intent.getIntExtra(EXTRA_HTTPS_PORT, 48443)
        udpPort = intent.getIntExtra(EXTRA_UDP_PORT, 48444)
        pin = intent.getStringExtra(EXTRA_PIN).orEmpty()
        certSha256 = intent.getStringExtra(EXTRA_CERT_SHA256).orEmpty()
        deviceName = intent.getStringExtra(EXTRA_NAME).orEmpty().ifEmpty { host }
        preferUdp = intent.getBooleanExtra(EXTRA_PREFER_UDP, false)
        activeTransportName = if (preferUdp) "udp" else "wss"

        if (host.isEmpty() || pin.isEmpty()) {
            finish()
            return
        }

        store = DeviceStore(this)
        rootContainer = findViewById(R.id.session_root)
        textureView = findViewById(R.id.remote_texture)
        cursorOverlay = findViewById(R.id.virtual_cursor_overlay)
        txtHudStatus = findViewById(R.id.txt_hud_status)
        controlPanel = findViewById(R.id.control_panel)
        virtualMouseBar = findViewById(R.id.virtual_mouse_bar)
        btnQuickMode = findViewById(R.id.btn_quick_mode)
        btnModeToggle = findViewById(R.id.btn_mode_toggle)
        btnPreset = findViewById(R.id.btn_preset)
        btnCodecToggle = findViewById(R.id.btn_codec_toggle)
        btnPacingToggle = findViewById(R.id.btn_pacing_toggle)
        btnAudioToggle = findViewById(R.id.btn_audio_toggle)
        btnZoomReset = findViewById(R.id.btn_zoom_reset)
        btnTransportToggle = findViewById(R.id.btn_transport_toggle)
        btnVmLeft = findViewById(R.id.btn_vm_left)
        btnVmRight = findViewById(R.id.btn_vm_right)
        btnVmDragLock = findViewById(R.id.btn_vm_drag_lock)

        audioPlayer = NativeAudioPlayer()
        videoDecoder = HardwareVideoDecoder(
            onNeedIdr = { client?.requestIdr(force = false) },
            onVideoSizeChanged = { w, h ->
                runOnUiThread {
                    touchHandler.viewport.setVideoSize(w, h)
                    applyViewportTransform()
                }
            },
            onContinuityBreak = {
                client?.reportVideoDiscontinuity()
            },
        )

        touchHandler = TouchInputHandler(
            onMouseAbs = { xn, yn, btn, wheel -> client?.sendMouseAbs(xn, yn, btn, wheel) },
            onMouseRel = { dx, dy, btn, wheel -> client?.sendMouseRel(dx, dy, btn, wheel) },
            onViewportChanged = { applyViewportTransform() },
            onCursorChanged = { _, _, _ -> syncCursorOverlay() },
            onCursorClick = { isRight -> cursorOverlay.triggerClickPulse(isRight) },
        )

        updateTransportButtonText()
        updateCodecButtonText()
        updatePacingButtonText()
        updateModeUi()

        textureView.isOpaque = true
        textureView.surfaceTextureListener = this
        textureView.setOnTouchListener { _, ev -> touchHandler.onTouchEvent(ev) }
        textureView.addOnLayoutChangeListener { _, l, t, r, b, _, _, _, _ ->
            val w = (r - l).coerceAtLeast(1)
            val h = (b - t).coerceAtLeast(1)
            touchHandler.viewport.setViewSize(w, h)
            applyViewportTransform()
        }

        wireToolbar()
        wireFloatingMouseBar()

        client = CampusStreamClient(
            host = host,
            httpsPort = httpsPort,
            udpPortHint = udpPort,
            pin = pin,
            expectedCertSha256 = certSha256.takeIf { it.isNotEmpty() },
            preferUdp = preferUdp,
            decodedFrameCounter = { videoDecoder.consumeDecodedFrames() },
            renderedFrameCounter = { videoDecoder.consumeRenderedFrames() },
            surfaceDrawSnapshotProvider = { surfaceDrawMetrics.consumeWindowSnapshot() },
            pacingEnabledProvider = { videoDecoder.pacingEnabled },
            currentCodecProvider = { videoDecoder.currentCodec },
            listener = this,
        ).also { it.connect() }
    }

    private fun requestHighRefreshRateWindow(targetFps: Int = 60) {
        try {
            @Suppress("DEPRECATION")
            val modes = windowManager.defaultDisplay?.supportedModes ?: return
            val isHarmonic: (Float) -> Boolean = { rate ->
                val mod = rate % targetFps.toFloat()
                rate >= targetFps - 0.5f && (mod < 1.5f || targetFps - mod < 1.5f)
            }
            val best = modes
                .filter { isHarmonic(it.refreshRate) }
                .maxByOrNull { it.refreshRate }
                ?: modes.filter { it.refreshRate >= 59.5f }.maxByOrNull { it.refreshRate }
                ?: return
            val lp = window.attributes
            lp.preferredDisplayModeId = best.modeId
            lp.preferredRefreshRate = best.refreshRate
            window.attributes = lp
        } catch (_: Exception) {
        }
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    private fun applyViewportTransform() {
        val vals = touchHandler.viewport.textureTransformValues()
        val matrix = Matrix().apply {
            setScale(vals[0], vals[1])
            postTranslate(vals[2], vals[3])
        }
        textureView.setTransform(matrix)
        if (touchHandler.viewport.isZoomed) {
            btnZoomReset.visibility = View.VISIBLE
            btnZoomReset.text = String.format(Locale.US, "%.1fx 复位", touchHandler.viewport.zoomScale)
        } else {
            btnZoomReset.visibility = View.GONE
        }
        syncCursorOverlay()
    }

    private fun syncCursorOverlay() {
        val visible = touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE
        if (!visible) {
            cursorOverlay.updateCursor(-100f, -100f, false, false)
            return
        }
        val (vx, vy) = touchHandler.viewport.mapNormToView(
            touchHandler.cursorXNorm,
            touchHandler.cursorYNorm,
        )
        val held = touchHandler.virtualLeftPressed || touchHandler.dragLocked
        cursorOverlay.updateCursor(vx, vy, true, held)
        btnVmDragLock.setTextColor(Color.parseColor(if (touchHandler.dragLocked) "#38BDF8" else "#CBD5E1"))
        btnVmDragLock.text = if (touchHandler.dragLocked) "拖选中" else "拖选"
    }

    private fun updateModeUi() {
        when (touchHandler.mode) {
            TouchInputHandler.Mode.VIRTUAL_MOUSE -> {
                btnQuickMode.text = "鼠标"
                btnModeToggle.text = "模式: 虚拟鼠标"
                virtualMouseBar.visibility = View.VISIBLE
            }
            TouchInputHandler.Mode.DIRECT -> {
                btnQuickMode.text = "直触"
                btnModeToggle.text = "模式: 直触"
                virtualMouseBar.visibility = View.GONE
            }
            TouchInputHandler.Mode.TRACKPAD -> {
                btnQuickMode.text = "触控板"
                btnModeToggle.text = "模式: 触控板"
                virtualMouseBar.visibility = View.GONE
            }
        }
        syncCursorOverlay()
    }

    private fun cycleTouchMode() {
        touchHandler.mode = when (touchHandler.mode) {
            TouchInputHandler.Mode.VIRTUAL_MOUSE -> TouchInputHandler.Mode.DIRECT
            TouchInputHandler.Mode.DIRECT -> TouchInputHandler.Mode.TRACKPAD
            TouchInputHandler.Mode.TRACKPAD -> TouchInputHandler.Mode.VIRTUAL_MOUSE
        }
        updateModeUi()
    }

    private fun updateTransportButtonText() {
        btnTransportToggle.text =
            if (activeTransportName == "udp") "通道: UDP极速" else "通道: WSS稳定"
    }

    private fun updateCodecButtonText() {
        val isHevc = activeCodecName.contains("hevc", ignoreCase = true) || activeCodecName.contains("265")
        btnCodecToggle.text = if (isHevc) "编码: H.265" else "编码: H.264"
    }

    private fun updatePacingButtonText() {
        val enabled = videoDecoder.pacingEnabled
        btnPacingToggle.text = if (enabled) "平滑锁帧: 开" else "平滑锁帧: 关"
        btnPacingToggle.setTextColor(Color.parseColor(if (enabled) "#34D399" else "#FBBF24"))
    }

    private fun persistDevicePreference(useUdp: Boolean) {
        store.upsert(
            SavedHostDevice(
                id = UUID.randomUUID().toString(),
                name = deviceName.ifEmpty { host },
                host = host,
                httpsPort = httpsPort,
                udpPort = udpPort,
                pin = pin,
                certSha256 = certSha256,
                preferUdp = useUdp,
                lastConnectedMs = System.currentTimeMillis(),
            )
        )
    }

    private fun wireFloatingMouseBar() {
        // Drag handle lets the user relocate the floating mouse bar anywhere inside screen bounds
        var barDownRawX = 0f
        var barDownRawY = 0f
        var startTransX = 0f
        var startTransY = 0f
        findViewById<TextView>(R.id.handle_mouse_bar).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    barDownRawX = ev.rawX
                    barDownRawY = ev.rawY
                    startTransX = virtualMouseBar.translationX
                    startTransY = virtualMouseBar.translationY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                    val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                    val minTx = -virtualMouseBar.left.toFloat()
                    val maxTx = (parentW - virtualMouseBar.right.toFloat()).coerceAtLeast(minTx)
                    val minTy = -virtualMouseBar.top.toFloat()
                    val maxTy = (parentH - virtualMouseBar.bottom.toFloat()).coerceAtLeast(minTy)
                    virtualMouseBar.translationX = (startTransX + (ev.rawX - barDownRawX)).coerceIn(minTx, maxTx)
                    virtualMouseBar.translationY = (startTransY + (ev.rawY - barDownRawY)).coerceIn(minTy, maxTy)
                    true
                }
                else -> true
            }
        }

        btnVmLeft.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    btnVmLeft.setTextColor(Color.parseColor("#38BDF8"))
                    touchHandler.setVirtualLeftPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmLeft.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualLeftPressed(false)
                    true
                }
                else -> false
            }
        }

        btnVmRight.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    btnVmRight.setTextColor(Color.parseColor("#FBBF24"))
                    touchHandler.setVirtualRightPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmRight.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualRightPressed(false)
                    true
                }
                else -> false
            }
        }

        var scrollLastY = 0f
        findViewById<Button>(R.id.btn_vm_scroll).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    scrollLastY = ev.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - scrollLastY
                    if (abs(dy) >= 6f) {
                        val wheel = (dy * 3.2f).roundToInt()
                        if (wheel != 0) {
                            touchHandler.sendWheel(wheel)
                        }
                        scrollLastY = ev.rawY
                    }
                    true
                }
                else -> true
            }
        }

        btnVmDragLock.setOnClickListener {
            touchHandler.toggleDragLock()
            syncCursorOverlay()
        }
    }

    private fun wireToolbar() {
        findViewById<Button>(R.id.btn_toggle_panel).setOnClickListener {
            controlPanel.visibility =
                if (controlPanel.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }

        btnQuickMode.setOnClickListener { cycleTouchMode() }
        btnModeToggle.setOnClickListener { cycleTouchMode() }

        val resetZoomAction = View.OnClickListener {
            touchHandler.viewport.reset()
            applyViewportTransform()
            Toast.makeText(this, "已恢复 1.0x 原始视角", Toast.LENGTH_SHORT).show()
        }
        btnZoomReset.setOnClickListener(resetZoomAction)
        findViewById<Button>(R.id.btn_zoom_panel_reset).setOnClickListener(resetZoomAction)

        btnPreset.setOnClickListener { showPresetDialog() }
        btnCodecToggle.setOnClickListener {
            val isHevc = activeCodecName.contains("hevc", ignoreCase = true) || activeCodecName.contains("265")
            val nextWire = if (isHevc) "h264" else "hevc"
            val nextServerCodec = if (isHevc) "h264_nvenc" else "hevc_nvenc"
            activeCodecName = nextWire
            updateCodecButtonText()
            client?.setPreset(activePresetId, nextServerCodec)
        }
        btnPacingToggle.setOnClickListener {
            val next = !videoDecoder.pacingEnabled
            videoDecoder.setPacingEnabled(next)
            updatePacingButtonText()
            Toast.makeText(
                this,
                if (next) "已开启 VSync 平滑锁帧 (抗 Wi-Fi 抖动)" else "已切换极速直出 (零缓冲)",
                Toast.LENGTH_SHORT,
            ).show()
        }
        findViewById<Button>(R.id.btn_display).setOnClickListener { showDisplayDialog() }

        btnAudioToggle.setOnClickListener {
            audioPlayer.muted = !audioPlayer.muted
            btnAudioToggle.text = if (audioPlayer.muted) "声音: 关" else "声音: 开"
        }

        btnTransportToggle.setOnClickListener {
            val nextUseUdp = activeTransportName != "udp"
            preferUdp = nextUseUdp
            activeTransportName = if (nextUseUdp) "udp" else "wss"
            updateTransportButtonText()
            persistDevicePreference(nextUseUdp)
            client?.switchTransport(nextUseUdp)
        }

        findViewById<Button>(R.id.btn_wheel_up).setOnClickListener {
            touchHandler.sendWheel(120)
        }
        findViewById<Button>(R.id.btn_wheel_down).setOnClickListener {
            touchHandler.sendWheel(-120)
        }

        findViewById<Button>(R.id.btn_keyboard).setOnClickListener { showTextInputDialog() }
        findViewById<Button>(R.id.btn_clipboard).setOnClickListener { showClipboardDialog() }
        findViewById<Button>(R.id.btn_idr).setOnClickListener {
            client?.requestIdr(force = true)
            Toast.makeText(this, "已请求刷新关键帧", Toast.LENGTH_SHORT).show()
        }
        findViewById<Button>(R.id.btn_disconnect).setOnClickListener { finish() }

        // Shortcut keys matching host-agent Win32 scancodes
        findViewById<Button>(R.id.btn_key_esc).setOnClickListener { tapKey(0x01, 0x1B, false) }
        findViewById<Button>(R.id.btn_key_win).setOnClickListener { tapKey(0x5B, 0x5B, true) }
        findViewById<Button>(R.id.btn_key_tab).setOnClickListener { tapKey(0x0F, 0x09, false) }
        findViewById<Button>(R.id.btn_key_enter).setOnClickListener { tapKey(0x1C, 0x0D, false) }
        findViewById<Button>(R.id.btn_key_backspace).setOnClickListener { tapKey(0x0E, 0x08, false) }
        findViewById<Button>(R.id.btn_key_ctrl_c).setOnClickListener {
            client?.sendKeyCombo(listOf(Triple(0x1D, 0xA2, false), Triple(0x2E, 0x43, false)))
        }
        findViewById<Button>(R.id.btn_key_ctrl_v).setOnClickListener {
            client?.sendKeyCombo(listOf(Triple(0x1D, 0xA2, false), Triple(0x2F, 0x56, false)))
        }
        findViewById<Button>(R.id.btn_key_alt_tab).setOnClickListener {
            client?.sendKeyCombo(listOf(Triple(0x38, 0xA4, false), Triple(0x0F, 0x09, false)))
        }
    }

    private fun tapKey(scancode: Int, vk: Int, ext: Boolean) {
        client?.sendKey(scancode, vk, ext, true)
        client?.sendKey(scancode, vk, ext, false)
    }

    private fun presetLabel(id: String): String = when (id) {
        "smooth" -> "流畅"
        "balanced" -> "均衡"
        "ultra" -> "超清原生·零拷贝"
        "max" -> "极致"
        else -> id
    }

    private fun showPresetDialog() {
        val ids = if (presets.isNotEmpty()) presets.map { it.id } else listOf("smooth", "balanced", "ultra", "max")
        val labels = ids.map { id ->
            val p = presets.find { it.id == id }
            if (p != null) {
                val extra = if (id == "ultra") " · 推荐" else ""
                "${presetLabel(id)} (${p.width}x${p.height}@${p.fps} · ${p.bitrateKbps / 1000}Mbps$extra)"
            } else {
                presetLabel(id)
            }
        }.toTypedArray()

        AlertDialog.Builder(this)
            .setTitle("切换画质档位")
            .setItems(labels) { _, idx ->
                val serverCodec = if (activeCodecName.contains("hevc")) "hevc_nvenc" else null
                client?.setPreset(ids[idx], serverCodec)
            }
            .show()
    }

    private fun showDisplayDialog() {
        if (displays.isEmpty()) {
            Toast.makeText(this, "当前主机仅有一个可用显示器", Toast.LENGTH_SHORT).show()
            return
        }
        val labels = displays.map { "${it.name} (${it.width}x${it.height})" }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("切换远控屏幕")
            .setItems(labels) { _, idx ->
                client?.selectDisplay(displays[idx].id)
            }
            .show()
    }

    private fun showTextInputDialog() {
        val et = EditText(this).apply {
            hint = "输入中文或英文发送至 Windows"
        }
        AlertDialog.Builder(this)
            .setTitle("发送文字到 Windows")
            .setView(et)
            .setPositiveButton("发送") { _, _ ->
                val txt = et.text?.toString().orEmpty()
                if (txt.isNotEmpty()) {
                    client?.sendTextUtf8(txt)
                }
            }
            .setNeutralButton("发送+回车") { _, _ ->
                val txt = et.text?.toString().orEmpty()
                if (txt.isNotEmpty()) {
                    client?.sendTextUtf8(txt)
                }
                tapKey(0x1C, 0x0D, false)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showClipboardDialog() {
        AlertDialog.Builder(this)
            .setTitle("剪贴板同步")
            .setItems(arrayOf("从 Windows 读取剪贴板到手机", "把手机剪贴板发送到 Windows")) { _, which ->
                if (which == 0) {
                    client?.requestClipboard()
                } else {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    val txt = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
                    if (txt.isEmpty()) {
                        Toast.makeText(this, "手机剪贴板为空", Toast.LENGTH_SHORT).show()
                    } else {
                        client?.pushClipboard(txt)
                        Toast.makeText(this, "已发送到 Windows (${txt.length} 字符)", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .show()
    }

    override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        decoderSurface?.release()
        val surf = Surface(surfaceTexture)
        decoderSurface = surf
        touchHandler.viewport.setViewSize(width, height)
        applyViewportTransform()
        videoDecoder.setSurface(surf)
    }

    override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        touchHandler.viewport.setViewSize(width, height)
        applyViewportTransform()
    }

    override fun onSurfaceTextureDestroyed(surfaceTexture: SurfaceTexture): Boolean {
        surfaceDrawMetrics.reset()
        videoDecoder.setSurface(null)
        decoderSurface?.release()
        decoderSurface = null
        return true
    }

    override fun onSurfaceTextureUpdated(surfaceTexture: SurfaceTexture) {
        surfaceDrawMetrics.onFrameDrawn(System.nanoTime())
    }

    override fun onAuthOk(
        hostName: String,
        transport: String,
        observedCertSha256: String?,
        displays: List<RemoteDisplayInfo>,
        presets: List<RemotePresetInfo>,
        activeDisplayId: String?,
        activePresetId: String,
    ) {
        this.displays = displays
        this.presets = presets
        this.activePresetId = activePresetId
        this.activeTransportName = transport.lowercase()
        this.preferUdp = activeTransportName == "udp"
        if (!observedCertSha256.isNullOrEmpty()) {
            this.certSha256 = observedCertSha256
        }
        persistDevicePreference(this.preferUdp)
        runOnUiThread {
            btnPreset.text = "画质: ${presetLabel(activePresetId)}"
            updateTransportButtonText()
            txtHudStatus.text = "${transport.uppercase()} · 已连接 $hostName"
        }
    }

    override fun onTransportChanged(transport: String, autoFallback: Boolean) {
        val nextLower = transport.lowercase()
        activeTransportName = nextLower
        preferUdp = nextLower == "udp"
        persistDevicePreference(preferUdp)
        runOnUiThread {
            updateTransportButtonText()
        }
    }

    override fun onVideoPacket(packet: CrPacket.Video) {
        if (activeCodecName != packet.codec) {
            activeCodecName = packet.codec
            runOnUiThread { updateCodecButtonText() }
        }
        videoDecoder.enqueue(packet)
    }

    override fun onAudioPacket(packet: CrPacket.Audio) {
        audioPlayer.enqueue(packet)
    }

    override fun onPresetChanged(presetId: String) {
        activePresetId = presetId
        runOnUiThread {
            btnPreset.text = "画质: ${presetLabel(presetId)}"
        }
    }

    override fun onDisplayChanged(displayId: String, presetId: String?) {
        if (presetId != null) activePresetId = presetId
        runOnUiThread {
            btnPreset.text = "画质: ${presetLabel(activePresetId)}"
            Toast.makeText(this, "已切换显示器: $displayId", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onClipboardText(text: String) {
        runOnUiThread {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("CampusStream", text))
            Toast.makeText(this, "已复制到手机剪贴板 (${text.length} 字符)", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onHudStats(stats: HudStats) {
        runOnUiThread {
            val res = if (stats.width > 0) "${stats.width}x${stats.height}" else "--"
            val rxNote = if (abs(stats.fps - stats.decodedFps) > 5f && stats.fps > 0f) {
                String.format(Locale.US, "/收%.0f", stats.fps)
            } else {
                ""
            }
            val p95Note = if (stats.p95FrameMs > 0f) {
                String.format(Locale.US, " · p95 %.0fms", stats.p95FrameMs)
            } else {
                ""
            }
            val paceNote = if (!stats.pacingEnabled) " · 直出" else ""
            val fpsText = String.format(
                Locale.US,
                "显%.0f/解%.0f%sfps%s%s",
                stats.displayedFps,
                stats.decodedFps,
                rxNote,
                p95Note,
                paceNote,
            )
            val dropSuffix = if (stats.droppedFrames > 0L) " · 丢帧 ${stats.droppedFrames}" else ""
            val zoomSuffix = if (touchHandler.viewport.isZoomed) {
                String.format(Locale.US, " · %.1fx", touchHandler.viewport.zoomScale)
            } else {
                ""
            }
            txtHudStatus.text = String.format(
                Locale.US,
                "%s · %s · %s · %s · %.1fMbps · %.1fms%s%s",
                stats.transport,
                stats.codec,
                res,
                fpsText,
                stats.mbps,
                stats.rttMs,
                zoomSuffix,
                dropSuffix,
            )
        }
    }

    override fun onStatus(message: String) {
        runOnUiThread {
            Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onError(message: String) {
        runOnUiThread {
            txtHudStatus.text = "异常: $message"
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    override fun onDisconnected(reason: String) {
        runOnUiThread {
            Toast.makeText(this, "连接已断开: $reason", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    override fun onPause() {
        super.onPause()
        touchHandler.releaseAllVirtualButtons()
    }

    override fun onDestroy() {
        super.onDestroy()
        touchHandler.releaseAllVirtualButtons()
        client?.disconnect()
        videoDecoder.release()
        audioPlayer.release()
        decoderSurface?.release()
        decoderSurface = null
    }
}
