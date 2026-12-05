package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.campusstream.android.R
import com.campusstream.android.input.AndroidKeyMapper
import com.campusstream.android.input.ImeSyncEngine
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.input.TouchInputHandler.ModifierState
import com.campusstream.android.input.TouchInputHandler.StickyModifier
import com.campusstream.android.media.HardwareVideoDecoder
import com.campusstream.android.media.NativeAudioPlayer
import com.campusstream.android.media.SurfaceDrawMetrics
import com.campusstream.android.net.CampusStreamClient
import com.campusstream.android.net.HudStats
import com.campusstream.android.net.RemoteDisplayInfo
import com.campusstream.android.net.RemotePresetInfo
import com.campusstream.android.protocol.CrPacket
import com.campusstream.android.storage.CustomHotkey
import com.campusstream.android.storage.CustomHotkeyStore
import com.campusstream.android.storage.DeviceStore
import com.campusstream.android.storage.SavedHostDevice
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.storage.StreamSettingsStore
import com.google.android.material.button.MaterialButton
import com.google.android.material.materialswitch.MaterialSwitch
import org.json.JSONObject
import java.util.Locale
import java.util.UUID
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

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
        const val EXTRA_CERT_SHA256 = "cert_sha256"
        const val EXTRA_NAME = "name"
        const val EXTRA_PREFER_UDP = "prefer_udp"

        private const val IDLE_FADE_DELAY_MS = 3000L
        private const val BALL_IDLE_ALPHA = 0.35f
        private const val BAR_IDLE_ALPHA = 0.40f
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var videoContainer: FrameLayout
    private lateinit var surfaceView: SurfaceView
    private lateinit var textureView: TextureView
    private lateinit var cursorOverlay: VirtualCursorOverlayView

    private lateinit var hudContainer: LinearLayout
    private lateinit var txtHudMini: TextView
    private lateinit var txtHudDetailed: TextView

    private lateinit var hostStatusBanner: LinearLayout
    private lateinit var txtHostStatusBanner: TextView

    private lateinit var disconnectOverlay: LinearLayout
    private lateinit var txtDisconnectTitle: TextView
    private lateinit var txtDisconnectReason: TextView
    private lateinit var btnOverlayReconnect: MaterialButton
    private lateinit var btnOverlayEditPin: TextView
    private lateinit var btnOverlayBack: TextView

    private lateinit var virtualMouseBar: LinearLayout
    private lateinit var btnVmLeft: Button
    private lateinit var btnVmRight: Button
    private lateinit var btnVmDragLock: Button
    private lateinit var btnVmKeyboard: Button

    private lateinit var remoteImeView: RemoteImeView
    private lateinit var quickHotkeyBar: LinearLayout
    private lateinit var quickHotkeyBarContainer: LinearLayout
    private lateinit var btnQuickBarKeyboard: TextView

    private lateinit var keyboardAccessoryBar: LinearLayout
    private lateinit var btnKbModeToggle: TextView
    private lateinit var txtImeComposingPreview: TextView
    private lateinit var accessoryModifierButtons: Map<StickyModifier, TextView>
    private lateinit var accessoryPinnedContainer: LinearLayout
    private lateinit var btnKbAddHotkey: TextView
    private lateinit var btnKbHide: TextView
    private lateinit var kbDraftRow: LinearLayout
    private lateinit var edtKbDraft: EditText
    private lateinit var btnKbDraftSend: TextView
    private lateinit var btnKbDraftSendEnter: TextView

    private lateinit var floatingBall: FrameLayout
    private lateinit var drawerScrim: View
    private lateinit var sideDrawer: LinearLayout
    private lateinit var txtDrawerHost: TextView
    private lateinit var txtDrawerConnBadge: TextView

    private lateinit var tabBtnControl: TextView
    private lateinit var tabBtnHotkeys: TextView
    private lateinit var tabBtnSettings: TextView
    private lateinit var tabControl: View
    private lateinit var tabHotkeys: View
    private lateinit var tabSettings: View

    private lateinit var cardModeVirtual: LinearLayout
    private lateinit var cardModeDirect: LinearLayout
    private lateinit var cardModeTrackpad: LinearLayout
    private lateinit var zoomPills: Map<Float, TextView>
    private lateinit var switchCtrlMouseBar: MaterialSwitch
    private lateinit var switchCtrlAutoFollow: MaterialSwitch
    private lateinit var switchCtrlHaptic: MaterialSwitch
    private lateinit var btnDrawerAudio: TextView

    private lateinit var modifierButtons: Map<StickyModifier, TextView>
    private lateinit var switchHotkeyQuickBar: MaterialSwitch
    private lateinit var btnHotkeyAdd: TextView
    private lateinit var btnHotkeyReset: TextView
    private lateinit var hotkeyDynamicContainer: LinearLayout
    private lateinit var settingsBinder: StreamSettingsBinder

    private var textureDecoderSurface: Surface? = null
    private var surfaceHolderReady: Boolean = false
    private var hasMediaCodecFrameRendered: Boolean = false
    private var client: CampusStreamClient? = null
    private lateinit var videoDecoder: HardwareVideoDecoder
    private val surfaceDrawMetrics = SurfaceDrawMetrics()
    private lateinit var audioPlayer: NativeAudioPlayer
    private lateinit var touchHandler: TouchInputHandler
    private lateinit var imeSyncEngine: ImeSyncEngine
    private lateinit var store: DeviceStore
    private lateinit var settingsStore: StreamSettingsStore
    private lateinit var hotkeyStore: CustomHotkeyStore

    private lateinit var currentSettings: StreamSettings
    private var host: String = ""
    private var httpsPort: Int = 48443
    private var udpPort: Int = 48444
    private var pin: String = ""
    private var certSha256: String = ""
    private var deviceName: String = ""
    private var preferUdp: Boolean = true
    private var activeTransportName: String = "udp"
    private var activeCodecName: String = "h264"
    private var activeTabIndex: Int = 0
    private var drawerOpen: Boolean = false
    private var keyboardOpen: Boolean = false
    private var lastImeBottomPx: Int = 0
    private var suppressDrawerSwitchEvents: Boolean = false
    private var userDisconnecting: Boolean = false
    private var pendingPresetPushAfterConnect: Boolean = false
    private var initialProfileSyncedOnce: Boolean = false
    private var shownHzTipThisSession: Boolean = false
    @Volatile private var activeStatusBannerType: String = ""
    @Volatile private var secureDesktopShownAtMs: Long = 0L
    private var activePinDialog: AlertDialog? = null
    private var activeCertDialog: AlertDialog? = null

    private var displays: List<RemoteDisplayInfo> = emptyList()
    private var presets: List<RemotePresetInfo> = emptyList()
    private var activeDisplayId: String? = null
    private var activePresetId: String = "ultra"

    private val uiHandler = Handler(Looper.getMainLooper())
    private val autoDismissBannerRunnable = Runnable { hideHostStatusBanner() }
    private val fadeBallRunnable = Runnable {
        if (!drawerOpen) {
            floatingBall.animate().alpha(BALL_IDLE_ALPHA).setDuration(300L).start()
        }
    }
    private val fadeMouseBarRunnable = Runnable {
        if (virtualMouseBar.visibility == View.VISIBLE) {
            virtualMouseBar.animate().alpha(BAR_IDLE_ALPHA).setDuration(300L).start()
        }
    }
    private val fadeQuickHotkeyBarRunnable = Runnable {
        if (quickHotkeyBar.visibility == View.VISIBLE) {
            quickHotkeyBar.animate().alpha(BAR_IDLE_ALPHA).setDuration(300L).start()
        }
    }
    private val lockedModifierKeepaliveRunnable = object : Runnable {
        override fun run() {
            if (isFinishing || isDestroyed) return
            val hasLocked = StickyModifier.entries.any {
                touchHandler.getModifierState(it) == ModifierState.LOCKED
            }
            if (hasLocked) {
                touchHandler.reassertStickyModifiers()
                uiHandler.postDelayed(this, 600L)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_remote_session)
        hideSystemBars()

        host = intent.getStringExtra(EXTRA_HOST).orEmpty()
        httpsPort = intent.getIntExtra(EXTRA_HTTPS_PORT, 48443)
        udpPort = intent.getIntExtra(EXTRA_UDP_PORT, 48444)
        pin = intent.getStringExtra(EXTRA_PIN).orEmpty()
        certSha256 = intent.getStringExtra(EXTRA_CERT_SHA256).orEmpty()
        deviceName = intent.getStringExtra(EXTRA_NAME).orEmpty().ifEmpty { host }
        if (host.isEmpty() || pin.isEmpty()) {
            finish()
            return
        }

        store = DeviceStore(this)
        settingsStore = StreamSettingsStore(this)
        hotkeyStore = CustomHotkeyStore(this)
        currentSettings = settingsStore.load()
        preferUdp = if (intent.hasExtra(EXTRA_PREFER_UDP)) {
            intent.getBooleanExtra(EXTRA_PREFER_UDP, currentSettings.preferUdp)
        } else {
            currentSettings.preferUdp
        }
        currentSettings = currentSettings.copy(preferUdp = preferUdp).normalized()
        activeTransportName = if (preferUdp) "udp" else "wss"
        activeCodecName = currentSettings.codec

        requestHighRefreshRateWindow(currentSettings.fps)
        bindViews()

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
            onFrameRendered = { renderTimeNs ->
                hasMediaCodecFrameRendered = true
                surfaceDrawMetrics.onFrameDrawn(renderTimeNs)
                maybeClearBannerOnVideoFrame()
            },
        )
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())
        videoDecoder.setTargetFps(currentSettings.fps)

        touchHandler = TouchInputHandler(
            onMouseAbs = { xn, yn, btn, wheel -> client?.sendMouseAbs(xn, yn, btn, wheel) },
            onMouseRel = { dx, dy, btn, wheel -> client?.sendMouseRel(dx, dy, btn, wheel) },
            onViewportChanged = { applyViewportTransform() },
            onCursorChanged = { xn, yn, _ ->
                if (currentSettings.cursorAutoFollowZoom &&
                    touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE &&
                    touchHandler.viewport.panToKeepPointVisible(xn, yn)
                ) {
                    applyViewportTransform()
                } else {
                    syncCursorOverlay()
                }
            },
            onCursorClick = { isRight -> cursorOverlay.triggerClickPulse(isRight) },
            onKeyEvent = { sc, vk, ext, down -> client?.sendKey(sc, vk, ext, down) },
            onModifiersChanged = { updateModifierUi() },
        )

        imeSyncEngine = ImeSyncEngine(
            sendKey = { sc, vk, ext, down -> client?.sendKey(sc, vk, ext, down) },
            sendKeyCombo = { keys -> touchHandler.sendKeyComboRespectingModifiers(keys) },
            sendTextUtf8 = { text -> client?.sendTextUtf8(text) },
            getActiveModifiers = { touchHandler.activeModifierKeySpecs() },
            clearOneShotModifiers = { touchHandler.consumeOneShotModifiers() },
            onComposingChanged = { composing ->
                runOnUiThread { updateComposingPreviewUi(composing) }
            },
        )
        remoteImeView.bindEngine(imeSyncEngine)

        applyLocalSettings(currentSettings, initial = true)
        wireVideoContainer()
        wireHudPill()
        wireStatusAndDisconnectUi()
        wireFloatingMouseBar()
        wireQuickHotkeyBar()
        wireImeAndAccessoryBar()
        wireFloatingBall()
        wireDrawer()
        refreshHotkeyViews()
        setupBackNavigation()

        floatingBall.post {
            positionFloatingBallDefault()
            scheduleFloatingBallFade()
        }

        client = CampusStreamClient(
            host = host,
            httpsPort = httpsPort,
            udpPortHint = udpPort,
            pin = pin,
            expectedCertSha256 = certSha256.takeIf { it.isNotEmpty() },
            preferUdp = preferUdp,
            initialFecPercent = currentSettings.fecPercent,
            autoReconnect = currentSettings.autoReconnect,
            decodedFrameCounter = { videoDecoder.consumeDecodedFrames() },
            renderedFrameCounter = { videoDecoder.consumeRenderedFrames() },
            surfaceDrawSnapshotProvider = { surfaceDrawMetrics.consumeWindowSnapshot() },
            pacingEnabledProvider = { videoDecoder.pacingEnabled },
            currentCodecProvider = { videoDecoder.currentCodec },
            listener = this,
        ).also { it.connect() }
    }

    private fun bindViews() {
        rootContainer = findViewById(R.id.session_root)
        videoContainer = findViewById(R.id.video_container)
        surfaceView = findViewById(R.id.remote_surface)
        textureView = findViewById(R.id.remote_texture)
        cursorOverlay = findViewById(R.id.virtual_cursor_overlay)

        hudContainer = findViewById(R.id.hud_container)
        txtHudMini = findViewById(R.id.txt_hud_mini)
        txtHudDetailed = findViewById(R.id.txt_hud_detailed)

        hostStatusBanner = findViewById(R.id.host_status_banner)
        txtHostStatusBanner = findViewById(R.id.txt_host_status_banner)

        disconnectOverlay = findViewById(R.id.disconnect_overlay)
        txtDisconnectTitle = findViewById(R.id.txt_disconnect_title)
        txtDisconnectReason = findViewById(R.id.txt_disconnect_reason)
        btnOverlayReconnect = findViewById(R.id.btn_overlay_reconnect)
        btnOverlayEditPin = findViewById(R.id.btn_overlay_edit_pin)
        btnOverlayBack = findViewById(R.id.btn_overlay_back)

        virtualMouseBar = findViewById(R.id.virtual_mouse_bar)
        btnVmLeft = findViewById(R.id.btn_vm_left)
        btnVmRight = findViewById(R.id.btn_vm_right)
        btnVmDragLock = findViewById(R.id.btn_vm_drag_lock)
        btnVmKeyboard = findViewById(R.id.btn_vm_keyboard)

        remoteImeView = findViewById(R.id.remote_ime_view)
        quickHotkeyBar = findViewById(R.id.quick_hotkey_bar)
        quickHotkeyBarContainer = findViewById(R.id.quick_hotkey_bar_container)
        btnQuickBarKeyboard = findViewById(R.id.btn_quick_bar_keyboard)

        keyboardAccessoryBar = findViewById(R.id.keyboard_accessory_bar)
        btnKbModeToggle = findViewById(R.id.btn_kb_mode_toggle)
        txtImeComposingPreview = findViewById(R.id.txt_ime_composing_preview)
        accessoryModifierButtons = mapOf(
            StickyModifier.CTRL to findViewById(R.id.btn_acc_ctrl),
            StickyModifier.ALT to findViewById(R.id.btn_acc_alt),
            StickyModifier.SHIFT to findViewById(R.id.btn_acc_shift),
            StickyModifier.WIN to findViewById(R.id.btn_acc_win),
        )
        accessoryPinnedContainer = findViewById(R.id.accessory_pinned_container)
        btnKbAddHotkey = findViewById(R.id.btn_kb_add_hotkey)
        btnKbHide = findViewById(R.id.btn_kb_hide)
        kbDraftRow = findViewById(R.id.kb_draft_row)
        edtKbDraft = findViewById(R.id.edt_kb_draft)
        btnKbDraftSend = findViewById(R.id.btn_kb_draft_send)
        btnKbDraftSendEnter = findViewById(R.id.btn_kb_draft_send_enter)

        floatingBall = findViewById(R.id.floating_ball)
        drawerScrim = findViewById(R.id.drawer_scrim)
        sideDrawer = findViewById(R.id.side_drawer)
        txtDrawerHost = findViewById(R.id.txt_drawer_host)
        txtDrawerConnBadge = findViewById(R.id.txt_drawer_conn_badge)
        txtDrawerHost.text = deviceName

        tabBtnControl = findViewById(R.id.tab_btn_control)
        tabBtnHotkeys = findViewById(R.id.tab_btn_hotkeys)
        tabBtnSettings = findViewById(R.id.tab_btn_settings)
        tabControl = findViewById(R.id.tab_control)
        tabHotkeys = findViewById(R.id.tab_hotkeys)
        tabSettings = findViewById(R.id.tab_settings)

        cardModeVirtual = findViewById(R.id.card_mode_virtual)
        cardModeDirect = findViewById(R.id.card_mode_direct)
        cardModeTrackpad = findViewById(R.id.card_mode_trackpad)
        zoomPills = mapOf(
            1.0f to findViewById(R.id.btn_zoom_1x),
            1.5f to findViewById(R.id.btn_zoom_1_5x),
            2.0f to findViewById(R.id.btn_zoom_2x),
            3.0f to findViewById(R.id.btn_zoom_3x),
        )
        switchCtrlMouseBar = findViewById(R.id.switch_ctrl_mouse_bar)
        switchCtrlAutoFollow = findViewById(R.id.switch_ctrl_auto_follow)
        switchCtrlHaptic = findViewById(R.id.switch_ctrl_haptic)
        btnDrawerAudio = findViewById(R.id.btn_drawer_audio)

        modifierButtons = mapOf(
            StickyModifier.CTRL to findViewById(R.id.btn_mod_ctrl),
            StickyModifier.ALT to findViewById(R.id.btn_mod_alt),
            StickyModifier.SHIFT to findViewById(R.id.btn_mod_shift),
            StickyModifier.WIN to findViewById(R.id.btn_mod_win),
        )
        switchHotkeyQuickBar = findViewById(R.id.switch_hotkey_quick_bar)
        btnHotkeyAdd = findViewById(R.id.btn_hotkey_add)
        btnHotkeyReset = findViewById(R.id.btn_hotkey_reset)
        hotkeyDynamicContainer = findViewById(R.id.hotkey_dynamic_container)

        settingsBinder = StreamSettingsBinder(findViewById(R.id.drawer_settings_include))
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    drawerOpen -> closeDrawer()
                    keyboardOpen -> closeSoftKeyboard()
                    else -> userDisconnectAndFinish()
                }
            }
        })
    }

    private fun wireVideoContainer() {
        surfaceView.holder.addCallback(this)
        textureView.isOpaque = true
        textureView.surfaceTextureListener = this

        videoContainer.setOnTouchListener { _, ev ->
            if (drawerOpen) return@setOnTouchListener false
            touchHandler.onTouchEvent(ev)
        }
        videoContainer.addOnLayoutChangeListener { _, l, t, r, b, _, _, _, _ ->
            val w = (r - l).coerceAtLeast(1)
            val h = (b - t).coerceAtLeast(1)
            touchHandler.viewport.setViewSize(w, h)
            applyViewportTransform()
        }
    }

    private fun wireHudPill() {
        hudContainer.setOnClickListener {
            performHapticTap(it)
            val nextMode = when (currentSettings.hudMode) {
                "mini" -> "detailed"
                "detailed" -> "hidden"
                else -> "mini"
            }
            currentSettings = settingsStore.update { s -> s.copy(hudMode = nextMode) }
            applyHudMode(nextMode)
            if (drawerOpen) settingsBinder.bind(currentSettings)
            if (nextMode == "hidden") {
                Toast.makeText(this, "HUD 已隐藏，可在悬浮球「画质与设置」恢复", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun applyHudMode(mode: String) {
        when (mode) {
            "hidden" -> hudContainer.visibility = View.GONE
            "detailed" -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.GONE
                txtHudDetailed.visibility = View.VISIBLE
            }
            else -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.VISIBLE
                txtHudDetailed.visibility = View.GONE
            }
        }
    }

    private fun applyRendererMode(rendererMode: String) {
        val wantSurface = rendererMode != "texture"
        hasMediaCodecFrameRendered = false
        surfaceDrawMetrics.reset()
        if (wantSurface) {
            textureView.visibility = View.GONE
            surfaceView.visibility = View.VISIBLE
            applyViewportTransform()
            val surf = surfaceView.holder.surface
            if (surfaceHolderReady && surf != null && surf.isValid) {
                videoDecoder.setSurface(surf)
            }
        } else {
            surfaceView.visibility = View.GONE
            textureView.visibility = View.VISIBLE
            applyViewportTransform()
            if (textureView.isAvailable && textureView.surfaceTexture != null) {
                if (textureDecoderSurface == null || textureDecoderSurface?.isValid != true) {
                    textureDecoderSurface?.release()
                    textureDecoderSurface = Surface(textureView.surfaceTexture)
                }
                videoDecoder.setSurface(textureDecoderSurface)
            }
        }
    }

    private fun applyLocalSettings(settings: StreamSettings, initial: Boolean = false) {
        val prevRenderer = if (initial) "" else currentSettings.rendererMode
        currentSettings = settings.normalized()
        touchHandler.mode = currentSettings.resolvedTouchMode()
        touchHandler.mouseSensitivity = currentSettings.mouseSensitivity
        touchHandler.scrollSensitivity = currentSettings.scrollSensitivity
        videoDecoder.setPacingMode(currentSettings.resolvedPacingMode())
        videoDecoder.setTargetFps(currentSettings.fps)
        client?.autoReconnectEnabled = currentSettings.autoReconnect
        requestHighRefreshRateWindow(currentSettings.fps)
        applyHudMode(currentSettings.hudMode)
        updateModeUi()
        updateQuickHotkeyBarVisibility()
        updateKeyboardModeUi()
        if (initial || prevRenderer != currentSettings.rendererMode) {
            applyRendererMode(currentSettings.rendererMode)
        }
    }

    private fun wireStatusAndDisconnectUi() {
        hostStatusBanner.setOnClickListener { v ->
            if (activeStatusBannerType == "DISPLAY_WAKING") {
                performHapticTap(v)
                client?.sendMouseRel(0, 0, 0, 0)
                client?.requestIdr(force = true)
                Toast.makeText(this, "已发送唤醒信号", Toast.LENGTH_SHORT).show()
            } else {
                hideHostStatusBanner()
            }
        }
        btnOverlayReconnect.setOnClickListener { v ->
            performHapticTap(v)
            activePinDialog?.dismiss()
            activeCertDialog?.dismiss()
            showDisconnectOverlay(
                title = "正在立即重连...",
                reason = "正在尝试建立连接 ($host:$httpsPort)...",
            )
            client?.reconnectNow()
        }
        btnOverlayEditPin.setOnClickListener { v ->
            performHapticTap(v)
            showEditPinDialog(fromAuthError = false, message = null)
        }
        btnOverlayBack.setOnClickListener { v ->
            performHapticTap(v)
            userDisconnectAndFinish()
        }
    }

    private fun showHostStatusBanner(text: String, autoDismissMs: Long) {
        uiHandler.removeCallbacks(autoDismissBannerRunnable)
        txtHostStatusBanner.text = text
        hostStatusBanner.visibility = View.VISIBLE
        if (autoDismissMs > 0L) {
            uiHandler.postDelayed(autoDismissBannerRunnable, autoDismissMs)
        }
    }

    private fun hideHostStatusBanner() {
        uiHandler.removeCallbacks(autoDismissBannerRunnable)
        activeStatusBannerType = ""
        secureDesktopShownAtMs = 0L
        hostStatusBanner.visibility = View.GONE
    }

    private fun maybeClearBannerOnVideoFrame() {
        val bannerType = activeStatusBannerType
        if (bannerType.isEmpty()) return
        val shouldClear = when (bannerType) {
            "SECURE_DESKTOP_ACTIVE" ->
                System.currentTimeMillis() - secureDesktopShownAtMs >= 500L
            "CAPTURE_ERROR", "STREAM_START_ERROR", "SECURE_DESKTOP_RECOVERING", "DISPLAY_WAKING" -> true
            else -> false
        }
        if (!shouldClear) return
        uiHandler.post {
            val cur = activeStatusBannerType
            val wasSecure = cur == "SECURE_DESKTOP_ACTIVE"
            if (cur == bannerType) {
                hideHostStatusBanner()
                if (wasSecure) {
                    client?.clearSecureDesktopState()
                    client?.requestIdr(force = true)
                }
            }
        }
    }

    private fun showDisconnectOverlay(title: String, reason: String) {
        txtDisconnectTitle.text = title
        txtDisconnectReason.text = reason
        disconnectOverlay.visibility = View.VISIBLE
    }

    private fun showEditPinDialog(fromAuthError: Boolean, message: String?) {
        if (isFinishing || isDestroyed) return
        activePinDialog?.dismiss()
        val padPx = (18 * resources.displayMetrics.density).toInt()
        val et = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            hint = "输入电脑端当前 6 位数字 PIN"
            setText(if (fromAuthError) "" else pin)
            setSelection(text?.length ?: 0)
        }
        val container = FrameLayout(this).apply {
            setPadding(padPx, padPx / 2, padPx, 0)
            addView(et)
        }
        val title = if (fromAuthError) "PIN 码验证失败" else "修改连接 PIN 码"
        val bodyMsg = message?.takeIf { it.isNotBlank() }?.let {
            "$it\n请输入电脑端 CampusStream 当前显示的 6 位 PIN 码："
        } ?: "请输入电脑端 CampusStream 当前显示的 6 位 PIN 码："

        val dlg = AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(bodyMsg)
            .setView(container)
            .setPositiveButton("保存并重连", null)
            .setNegativeButton("取消", null)
            .create()
        dlg.setOnShowListener {
            dlg.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                val newPin = et.text?.toString()?.trim().orEmpty()
                if (newPin.length < 4) {
                    Toast.makeText(this, "请输入至少 4 位有效 PIN 码", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                pin = newPin
                persistDevicePreference(preferUdp)
                dlg.dismiss()
                showDisconnectOverlay(
                    title = "正在使用新 PIN 重连...",
                    reason = "正在校验新 PIN 并恢复桌面...",
                )
                client?.reconnectNow(newPin = newPin)
            }
        }
        activePinDialog = dlg
        dlg.show()
    }

    private fun showCertMismatchDialog(expectedSha256: String?, actualSha256: String?) {
        if (isFinishing || isDestroyed) return
        activeCertDialog?.dismiss()
        val oldShort = expectedSha256?.take(12)?.ifEmpty { "--" } ?: "--"
        val newShort = actualSha256?.take(12)?.ifEmpty { "--" } ?: "--"
        val msg = "检测到的主机 TLS 证书指纹与本地记录不一致（常见于电脑切换 Wi-Fi 或重新生成证书）。\n\n" +
            "原指纹: $oldShort…\n新指纹: $newShort…\n\n是否信任该主机新证书并立即重连？"

        val dlg = AlertDialog.Builder(this)
            .setTitle("主机证书指纹已变更")
            .setMessage(msg)
            .setPositiveButton("信任主机新证书并重连") { _, _ ->
                certSha256 = ""
                persistDevicePreference(preferUdp)
                showDisconnectOverlay(
                    title = "正在信任新证书并重连...",
                    reason = "正在更新主机指纹并恢复桌面...",
                )
                client?.reconnectNow(clearExpectedCert = true)
            }
            .setNegativeButton("取消", null)
            .create()
        activeCertDialog = dlg
        dlg.show()
    }

    private fun requestHighRefreshRateWindow(targetFps: Int = 60) {
        try {
            val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                display ?: @Suppress("DEPRECATION") windowManager.defaultDisplay
            } else {
                @Suppress("DEPRECATION") windowManager.defaultDisplay
            } ?: return
            val currentMode = disp.mode
            val allModes = disp.supportedModes ?: return
            val sameSizeModes = allModes.filter {
                it.physicalWidth == currentMode.physicalWidth &&
                    it.physicalHeight == currentMode.physicalHeight
            }.ifEmpty { allModes.toList() }

            val desired = targetFps.coerceIn(30, 120).toFloat()
            val isHarmonic: (Float) -> Boolean = { rate ->
                val mod = rate % desired
                rate >= desired - 0.5f && (mod < 1.5f || desired - mod < 1.5f)
            }
            val best = sameSizeModes
                .filter { isHarmonic(it.refreshRate) }
                .maxByOrNull { it.refreshRate }
                ?: sameSizeModes.filter { it.refreshRate >= desired - 0.5f }.minByOrNull { it.refreshRate }
                ?: sameSizeModes.maxByOrNull { it.refreshRate }
                ?: return
            val lp = window.attributes
            if (lp.preferredDisplayModeId != best.modeId || lp.preferredRefreshRate != best.refreshRate) {
                lp.preferredDisplayModeId = best.modeId
                lp.preferredRefreshRate = best.refreshRate
                window.attributes = lp
            }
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
        val vp = touchHandler.viewport
        if (currentSettings.rendererMode != "texture") {
            val fittedW = (vp.videoWidth * vp.baseScale).roundToInt().coerceAtLeast(1)
            val fittedH = (vp.videoHeight * vp.baseScale).roundToInt().coerceAtLeast(1)
            val lp = surfaceView.layoutParams as? FrameLayout.LayoutParams
            if (lp != null && (lp.width != fittedW || lp.height != fittedH || lp.gravity != Gravity.CENTER)) {
                lp.width = fittedW
                lp.height = fittedH
                lp.gravity = Gravity.CENTER
                surfaceView.layoutParams = lp
            }
            surfaceView.pivotX = fittedW / 2f
            surfaceView.pivotY = fittedH / 2f
            surfaceView.scaleX = vp.zoomScale
            surfaceView.scaleY = vp.zoomScale
            surfaceView.translationX = vp.panX
            surfaceView.translationY = vp.panY
        } else {
            val vals = vp.textureTransformValues()
            val matrix = Matrix().apply {
                setScale(vals[0], vals[1])
                postTranslate(vals[2], vals[3])
            }
            textureView.setTransform(matrix)
        }
        syncCursorOverlay()
        updateZoomPillsUi()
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
        val mode = touchHandler.mode
        cardModeVirtual.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeDirect.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.DIRECT) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeTrackpad.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.TRACKPAD) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        val showBar = !keyboardOpen && mode == TouchInputHandler.Mode.VIRTUAL_MOUSE && currentSettings.showFloatingMouseBar
        virtualMouseBar.visibility = if (showBar) View.VISIBLE else View.GONE
        if (showBar) {
            wakeFloatingMouseBar()
        }
        syncCursorOverlay()
    }

    private fun updateQuickHotkeyBarVisibility() {
        val show = !keyboardOpen && currentSettings.showQuickHotkeyBar && hotkeyStore.pinned().isNotEmpty()
        quickHotkeyBar.visibility = if (show) View.VISIBLE else View.GONE
        if (show) {
            wakeQuickHotkeyBar()
        }
    }

    private fun updateZoomPillsUi() {
        val cur = touchHandler.viewport.zoomScale
        val activeTarget = when {
            cur < 1.25f -> 1.0f
            cur < 1.75f -> 1.5f
            cur < 2.5f -> 2.0f
            else -> 3.0f
        }
        for ((zoom, view) in zoomPills) {
            val active = zoom == activeTarget
            view.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
            view.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#CBD5E1"))
        }
    }

    private fun updateModifierUi() {
        var anyLocked = false
        val applyToMap: (Map<StickyModifier, TextView>) -> Unit = { map ->
            for ((mod, btn) in map) {
                val state = touchHandler.getModifierState(mod)
                when (state) {
                    ModifierState.OFF -> {
                        btn.text = mod.label
                        btn.setBackgroundResource(R.drawable.bg_chip_idle)
                        btn.setTextColor(Color.parseColor("#E2E8F0"))
                    }
                    ModifierState.ONE_SHOT -> {
                        btn.text = "${mod.label}•"
                        btn.setBackgroundResource(R.drawable.bg_chip_active)
                        btn.setTextColor(Color.parseColor("#38BDF8"))
                    }
                    ModifierState.LOCKED -> {
                        anyLocked = true
                        btn.text = "${mod.label}🔒"
                        btn.setBackgroundResource(R.drawable.bg_chip_locked)
                        btn.setTextColor(Color.parseColor("#FDE68A"))
                    }
                }
            }
        }
        applyToMap(modifierButtons)
        applyToMap(accessoryModifierButtons)
        uiHandler.removeCallbacks(lockedModifierKeepaliveRunnable)
        if (anyLocked) {
            uiHandler.postDelayed(lockedModifierKeepaliveRunnable, 600L)
        }
    }

    private fun performHapticTap(view: View) {
        if (currentSettings.hapticEnabled) {
            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        }
    }

    private fun scheduleFloatingBallFade() {
        uiHandler.removeCallbacks(fadeBallRunnable)
        uiHandler.postDelayed(fadeBallRunnable, IDLE_FADE_DELAY_MS)
    }

    private fun wakeFloatingBall() {
        uiHandler.removeCallbacks(fadeBallRunnable)
        floatingBall.animate().cancel()
        floatingBall.alpha = 1.0f
        scheduleFloatingBallFade()
    }

    private fun positionFloatingBallDefault() {
        val parentW = rootContainer.width.takeIf { it > 0 } ?: return
        val parentH = rootContainer.height.takeIf { it > 0 } ?: return
        val marginPx = 12f * resources.displayMetrics.density
        floatingBall.translationX = (parentW - floatingBall.width - marginPx).coerceAtLeast(marginPx)
        floatingBall.translationY = ((parentH - floatingBall.height) * 0.42f).coerceAtLeast(marginPx)
    }

    private fun wireFloatingBall() {
        var downRawX = 0f
        var downRawY = 0f
        var startTx = 0f
        var startTy = 0f
        var dragged = false
        val touchSlopPx = 10f * resources.displayMetrics.density

        floatingBall.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    startTx = floatingBall.translationX
                    startTy = floatingBall.translationY
                    dragged = false
                    wakeFloatingBall()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    if (!dragged && hypot(dx, dy) > touchSlopPx) {
                        dragged = true
                    }
                    if (dragged) {
                        val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                        val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                        val maxX = (parentW - floatingBall.width).coerceAtLeast(0f)
                        val maxY = (parentH - floatingBall.height).coerceAtLeast(0f)
                        floatingBall.translationX = (startTx + dx).coerceIn(0f, maxX)
                        floatingBall.translationY = (startTy + dy).coerceIn(0f, maxY)
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (!dragged && ev.actionMasked == MotionEvent.ACTION_UP) {
                        performHapticTap(v)
                        openDrawer()
                    } else {
                        val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                        val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                        val marginPx = 10f * resources.displayMetrics.density
                        val ballW = floatingBall.width.toFloat()
                        val ballH = floatingBall.height.toFloat()
                        val centerX = floatingBall.translationX + ballW / 2f
                        val targetX = if (centerX < parentW / 2f) {
                            marginPx
                        } else {
                            (parentW - ballW - marginPx).coerceAtLeast(marginPx)
                        }
                        val targetY = floatingBall.translationY.coerceIn(
                            marginPx,
                            (parentH - ballH - marginPx).coerceAtLeast(marginPx),
                        )
                        floatingBall.animate()
                            .translationX(targetX)
                            .translationY(targetY)
                            .setDuration(180L)
                            .start()
                        scheduleFloatingBallFade()
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun wakeFloatingMouseBar() {
        uiHandler.removeCallbacks(fadeMouseBarRunnable)
        virtualMouseBar.animate().cancel()
        virtualMouseBar.alpha = 1.0f
        uiHandler.postDelayed(fadeMouseBarRunnable, IDLE_FADE_DELAY_MS)
    }

    private fun wireFloatingMouseBar() {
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
                    wakeFloatingMouseBar()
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
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    wakeFloatingMouseBar()
                    true
                }
                else -> true
            }
        }

        btnVmLeft.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    wakeFloatingMouseBar()
                    performHapticTap(v)
                    btnVmLeft.setTextColor(Color.parseColor("#38BDF8"))
                    touchHandler.setVirtualLeftPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmLeft.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualLeftPressed(false)
                    wakeFloatingMouseBar()
                    true
                }
                else -> false
            }
        }

        btnVmRight.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    wakeFloatingMouseBar()
                    performHapticTap(v)
                    btnVmRight.setTextColor(Color.parseColor("#FBBF24"))
                    touchHandler.setVirtualRightPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmRight.setTextColor(Color.parseColor("#F8FAFC"))
                    touchHandler.setVirtualRightPressed(false)
                    wakeFloatingMouseBar()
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
                    wakeFloatingMouseBar()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - scrollLastY
                    if (abs(dy) >= 6f) {
                        val wheel = touchHandler.computeWheelDelta(dy, baseScale = 3.2f)
                        if (wheel != 0) {
                            touchHandler.sendWheel(wheel)
                        }
                        scrollLastY = ev.rawY
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    wakeFloatingMouseBar()
                    true
                }
                else -> true
            }
        }

        btnVmDragLock.setOnClickListener { v ->
            wakeFloatingMouseBar()
            performHapticTap(v)
            touchHandler.toggleDragLock()
            syncCursorOverlay()
        }

        btnVmKeyboard.setOnClickListener { v ->
            wakeFloatingMouseBar()
            performHapticTap(v)
            openSoftKeyboard()
        }
    }

    private fun wakeQuickHotkeyBar() {
        uiHandler.removeCallbacks(fadeQuickHotkeyBarRunnable)
        quickHotkeyBar.animate().cancel()
        quickHotkeyBar.alpha = 1.0f
        uiHandler.postDelayed(fadeQuickHotkeyBarRunnable, IDLE_FADE_DELAY_MS)
    }

    private fun wireQuickHotkeyBar() {
        var barDownRawX = 0f
        var barDownRawY = 0f
        var startTx = 0f
        var startTy = 0f
        findViewById<TextView>(R.id.handle_quick_hotkey_bar).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    barDownRawX = ev.rawX
                    barDownRawY = ev.rawY
                    startTx = quickHotkeyBar.translationX
                    startTy = quickHotkeyBar.translationY
                    wakeQuickHotkeyBar()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val parentW = rootContainer.width.coerceAtLeast(1).toFloat()
                    val parentH = rootContainer.height.coerceAtLeast(1).toFloat()
                    val minTx = -quickHotkeyBar.left.toFloat()
                    val maxTx = (parentW - quickHotkeyBar.right.toFloat()).coerceAtLeast(minTx)
                    val minTy = -quickHotkeyBar.top.toFloat()
                    val maxTy = (parentH - quickHotkeyBar.bottom.toFloat()).coerceAtLeast(minTy)
                    quickHotkeyBar.translationX = (startTx + (ev.rawX - barDownRawX)).coerceIn(minTx, maxTx)
                    quickHotkeyBar.translationY = (startTy + (ev.rawY - barDownRawY)).coerceIn(minTy, maxTy)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    wakeQuickHotkeyBar()
                    true
                }
                else -> true
            }
        }
        btnQuickBarKeyboard.setOnClickListener { v ->
            wakeQuickHotkeyBar()
            performHapticTap(v)
            openSoftKeyboard()
        }
    }

    private fun wireImeAndAccessoryBar() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { _, insets ->
            val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime()) && imeBottom > 0
            applyImeInsetsState(imeVisible, imeBottom)
            insets
        }

        ViewCompat.setWindowInsetsAnimationCallback(
            rootContainer,
            object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                override fun onProgress(
                    insets: WindowInsetsCompat,
                    runningAnimations: MutableList<WindowInsetsAnimationCompat>,
                ): WindowInsetsCompat {
                    val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                    val imeVisible = imeBottom > 0
                    applyImeInsetsState(imeVisible, imeBottom)
                    return insets
                }

                override fun onEnd(animation: WindowInsetsAnimationCompat) {
                    super.onEnd(animation)
                    val rootInsets = ViewCompat.getRootWindowInsets(rootContainer) ?: return
                    val imeBottom = rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                    val imeVisible = rootInsets.isVisible(WindowInsetsCompat.Type.ime()) && imeBottom > 0
                    applyImeInsetsState(imeVisible, imeBottom)
                }
            },
        )

        for ((mod, btn) in accessoryModifierButtons) {
            btn.setOnClickListener { v ->
                performHapticTap(v)
                touchHandler.tapOneShotModifier(mod)
            }
            btn.setOnLongClickListener { v ->
                performHapticTap(v)
                touchHandler.longPressModifier(mod)
                true
            }
        }

        btnKbModeToggle.setOnClickListener { v ->
            performHapticTap(v)
            val nextMode = if (currentSettings.imeSyncMode == "draft") "live" else "draft"
            currentSettings = settingsStore.update { it.copy(imeSyncMode = nextMode) }
            imeSyncEngine.onFinishComposingText()
            updateKeyboardModeUi()
            if (nextMode == "draft") {
                edtKbDraft.requestFocus()
                val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
                imm.showSoftInput(edtKbDraft, InputMethodManager.SHOW_IMPLICIT)
            } else {
                remoteImeView.showKeyboard()
            }
            keyboardAccessoryBar.post {
                if (keyboardOpen && lastImeBottomPx > 0) {
                    applyImeInsetsState(true, lastImeBottomPx)
                }
            }
        }

        btnKbAddHotkey.setOnClickListener { v ->
            performHapticTap(v)
            showHotkeyEditor(existing = null)
        }

        btnKbHide.setOnClickListener { v ->
            performHapticTap(v)
            closeSoftKeyboard()
        }

        btnKbDraftSend.setOnClickListener { v ->
            performHapticTap(v)
            flushDraftInput(pressEnter = false)
        }
        btnKbDraftSendEnter.setOnClickListener { v ->
            performHapticTap(v)
            flushDraftInput(pressEnter = true)
        }
        edtKbDraft.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_DONE) {
                flushDraftInput(pressEnter = true)
                true
            } else {
                false
            }
        }
    }

    private fun applyImeInsetsState(imeVisible: Boolean, imeBottomPx: Int) {
        val cleanBottom = if (imeVisible) imeBottomPx.coerceAtLeast(0) else 0
        val wasOpen = keyboardOpen
        lastImeBottomPx = cleanBottom
        keyboardOpen = imeVisible

        if (imeVisible && cleanBottom > 0) {
            val lp = keyboardAccessoryBar.layoutParams as FrameLayout.LayoutParams
            if (lp.bottomMargin != cleanBottom) {
                lp.bottomMargin = cleanBottom
                keyboardAccessoryBar.layoutParams = lp
            }
            if (keyboardAccessoryBar.visibility != View.VISIBLE) {
                keyboardAccessoryBar.visibility = View.VISIBLE
            }
            virtualMouseBar.visibility = View.GONE
            quickHotkeyBar.visibility = View.GONE

            val density = resources.displayMetrics.density
            val barH = keyboardAccessoryBar.height.takeIf { it > 0 }
                ?: ((if (currentSettings.imeSyncMode == "draft") 94f else 48f) * density).roundToInt()
            val totalOverlap = (cleanBottom + barH).toFloat()
            val focusY = if (touchHandler.mode == TouchInputHandler.Mode.TRACKPAD) null else touchHandler.cursorYNorm
            touchHandler.viewport.setImeBottomOverlap(totalOverlap, focusYNorm = focusY, marginPx = 36f * density)
            applyViewportTransform()

            if (keyboardAccessoryBar.height == 0) {
                keyboardAccessoryBar.post {
                    if (keyboardOpen && lastImeBottomPx > 0) {
                        applyImeInsetsState(true, lastImeBottomPx)
                    }
                }
            }
        } else {
            if (keyboardAccessoryBar.visibility != View.GONE) {
                keyboardAccessoryBar.visibility = View.GONE
            }
            if (wasOpen) {
                imeSyncEngine.onFinishComposingText()
                remoteImeView.clearFocus()
                edtKbDraft.clearFocus()
                touchHandler.viewport.setImeBottomOverlap(0f)
                applyViewportTransform()
                updateModeUi()
                updateQuickHotkeyBarVisibility()
                hideSystemBars()
            }
        }
    }

    private fun updateKeyboardModeUi() {
        val isDraft = currentSettings.imeSyncMode == "draft"
        btnKbModeToggle.text = if (isDraft) "草稿" else "实时"
        btnKbModeToggle.setBackgroundResource(if (isDraft) R.drawable.bg_chip_locked else R.drawable.bg_chip_active)
        btnKbModeToggle.setTextColor(Color.parseColor(if (isDraft) "#FDE68A" else "#38BDF8"))
        kbDraftRow.visibility = if (isDraft) View.VISIBLE else View.GONE
        updateComposingPreviewUi(if (isDraft) "" else imeSyncEngine.composingText)
    }

    private fun updateComposingPreviewUi(composing: String) {
        if (composing.isBlank() || currentSettings.imeSyncMode == "draft") {
            txtImeComposingPreview.visibility = View.GONE
            txtImeComposingPreview.text = ""
        } else {
            txtImeComposingPreview.text = "拼音: $composing"
            txtImeComposingPreview.visibility = View.VISIBLE
        }
    }

    private fun flushDraftInput(pressEnter: Boolean) {
        val txt = edtKbDraft.text?.toString().orEmpty()
        if (txt.isNotEmpty()) {
            imeSyncEngine.sendPlainText(txt)
            edtKbDraft.setText("")
        }
        if (pressEnter) {
            touchHandler.tapKeyRespectingModifiers(0x1C, 0x0D, false)
        }
    }

    private fun openSoftKeyboard() {
        if (drawerOpen) closeDrawer()
        keyboardOpen = true
        updateKeyboardModeUi()
        if (currentSettings.imeSyncMode == "draft") {
            edtKbDraft.requestFocus()
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            edtKbDraft.post {
                imm.showSoftInput(edtKbDraft, InputMethodManager.SHOW_IMPLICIT)
            }
        } else {
            remoteImeView.showKeyboard()
        }
    }

    private fun closeSoftKeyboard() {
        imeSyncEngine.onFinishComposingText()
        val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        val token = currentFocus?.windowToken ?: remoteImeView.windowToken ?: rootContainer.windowToken
        imm.hideSoftInputFromWindow(token, 0)
        remoteImeView.clearFocus()
        edtKbDraft.clearFocus()
        applyImeInsetsState(false, 0)
    }

    private fun openDrawer() {
        if (drawerOpen) return
        drawerOpen = true
        uiHandler.removeCallbacks(fadeBallRunnable)
        floatingBall.visibility = View.GONE
        syncDrawerFromState()
        drawerScrim.alpha = 0f
        drawerScrim.visibility = View.VISIBLE
        drawerScrim.animate().alpha(1f).setDuration(180L).start()

        val widthPx = (320f * resources.displayMetrics.density)
        sideDrawer.translationX = widthPx
        sideDrawer.visibility = View.VISIBLE
        sideDrawer.animate().translationX(0f).setDuration(210L).start()
    }

    private fun closeDrawer() {
        if (!drawerOpen) return
        drawerOpen = false
        val widthPx = sideDrawer.width.takeIf { it > 0 }?.toFloat()
            ?: (320f * resources.displayMetrics.density)
        drawerScrim.animate().alpha(0f).setDuration(160L).withEndAction {
            if (!drawerOpen) drawerScrim.visibility = View.GONE
        }.start()
        sideDrawer.animate().translationX(widthPx).setDuration(190L).withEndAction {
            if (!drawerOpen) {
                sideDrawer.visibility = View.GONE
                floatingBall.visibility = View.VISIBLE
                wakeFloatingBall()
            }
        }.start()
    }

    private fun selectDrawerTab(index: Int) {
        activeTabIndex = index
        val tabs = listOf(tabBtnControl, tabBtnHotkeys, tabBtnSettings)
        val bodies = listOf(tabControl, tabHotkeys, tabSettings)
        for (i in tabs.indices) {
            val active = i == index
            tabs[i].setBackgroundResource(if (active) R.drawable.bg_chip_active else 0)
            tabs[i].setTextColor(Color.parseColor(if (active) "#38BDF8" else "#94A3B8"))
            bodies[i].visibility = if (active) View.VISIBLE else View.GONE
        }
    }

    private fun syncDrawerFromState() {
        suppressDrawerSwitchEvents = true
        switchCtrlMouseBar.isChecked = currentSettings.showFloatingMouseBar
        switchCtrlAutoFollow.isChecked = currentSettings.cursorAutoFollowZoom
        switchCtrlHaptic.isChecked = currentSettings.hapticEnabled
        switchHotkeyQuickBar.isChecked = currentSettings.showQuickHotkeyBar
        suppressDrawerSwitchEvents = false

        btnDrawerAudio.text = if (audioPlayer.muted) "声音: 静音" else "声音: 开启"
        btnDrawerAudio.setTextColor(Color.parseColor(if (audioPlayer.muted) "#FBBF24" else "#34D399"))
        updateModeUi()
        updateZoomPillsUi()
        updateModifierUi()
        settingsBinder.bind(currentSettings)
        selectDrawerTab(activeTabIndex)
    }

    private fun wireDrawer() {
        drawerScrim.setOnClickListener { closeDrawer() }
        findViewById<View>(R.id.btn_drawer_close).setOnClickListener { closeDrawer() }

        tabBtnControl.setOnClickListener { selectDrawerTab(0) }
        tabBtnHotkeys.setOnClickListener { selectDrawerTab(1) }
        tabBtnSettings.setOnClickListener { selectDrawerTab(2) }

        val selectTouchMode: (TouchInputHandler.Mode) -> Unit = { mode ->
            touchHandler.mode = mode
            currentSettings = settingsStore.update { it.copy(touchMode = mode.name) }
            updateModeUi()
        }
        cardModeVirtual.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.VIRTUAL_MOUSE)
        }
        cardModeDirect.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.DIRECT)
        }
        cardModeTrackpad.setOnClickListener {
            performHapticTap(it)
            selectTouchMode(TouchInputHandler.Mode.TRACKPAD)
        }

        for ((zoom, pill) in zoomPills) {
            pill.setOnClickListener { v ->
                performHapticTap(v)
                if (zoom <= 1.01f) {
                    touchHandler.viewport.reset()
                } else {
                    val (fx, fy) = if (touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) {
                        touchHandler.viewport.mapNormToView(touchHandler.cursorXNorm, touchHandler.cursorYNorm)
                    } else {
                        (touchHandler.viewport.viewWidth / 2f) to (touchHandler.viewport.viewHeight / 2f)
                    }
                    touchHandler.viewport.setZoomAroundPoint(zoom, fx, fy)
                }
                applyViewportTransform()
            }
        }

        switchCtrlMouseBar.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(showFloatingMouseBar = checked) }
            updateModeUi()
            settingsBinder.bind(currentSettings)
        }
        switchCtrlAutoFollow.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(cursorAutoFollowZoom = checked) }
            settingsBinder.bind(currentSettings)
        }
        switchCtrlHaptic.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(hapticEnabled = checked) }
            settingsBinder.bind(currentSettings)
        }

        findViewById<View>(R.id.btn_drawer_keyboard).setOnClickListener {
            closeDrawer()
            openSoftKeyboard()
        }
        findViewById<View>(R.id.btn_drawer_clipboard).setOnClickListener {
            closeDrawer()
            showClipboardDialog()
        }
        findViewById<View>(R.id.btn_drawer_display).setOnClickListener {
            showDisplayDialog()
        }
        btnDrawerAudio.setOnClickListener { v ->
            performHapticTap(v)
            audioPlayer.muted = !audioPlayer.muted
            btnDrawerAudio.text = if (audioPlayer.muted) "声音: 静音" else "声音: 开启"
            btnDrawerAudio.setTextColor(Color.parseColor(if (audioPlayer.muted) "#FBBF24" else "#34D399"))
        }
        findViewById<View>(R.id.btn_drawer_idr).setOnClickListener { v ->
            performHapticTap(v)
            client?.requestIdr(force = true)
            Toast.makeText(this, "已请求刷新关键帧", Toast.LENGTH_SHORT).show()
        }
        findViewById<View>(R.id.btn_drawer_disconnect).setOnClickListener {
            userDisconnectAndFinish()
        }

        // Tab 2: Sticky/one-shot modifiers + customizable hotkeys
        for ((mod, btn) in modifierButtons) {
            btn.setOnClickListener { v ->
                performHapticTap(v)
                touchHandler.tapOneShotModifier(mod)
            }
            btn.setOnLongClickListener { v ->
                performHapticTap(v)
                touchHandler.longPressModifier(mod)
                true
            }
        }
        findViewById<View>(R.id.btn_mod_clear).setOnClickListener { v ->
            performHapticTap(v)
            touchHandler.clearStickyModifiers()
        }
        switchHotkeyQuickBar.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            currentSettings = settingsStore.update { it.copy(showQuickHotkeyBar = checked) }
            updateQuickHotkeyBarVisibility()
            if (checked && hotkeyStore.pinned().isEmpty()) {
                Toast.makeText(this, "当前暂无固定热键，长按快捷键可「固定到快捷栏」", Toast.LENGTH_SHORT).show()
            }
        }
        btnHotkeyAdd.setOnClickListener { v ->
            performHapticTap(v)
            showHotkeyEditor(existing = null)
        }
        btnHotkeyReset.setOnClickListener { v ->
            performHapticTap(v)
            AlertDialog.Builder(this)
                .setTitle("恢复默认快捷键")
                .setMessage("将恢复所有默认快捷键与置顶配置，自定义快捷键将被移除，确认继续？")
                .setPositiveButton("恢复默认") { _, _ ->
                    hotkeyStore.resetDefaults()
                    refreshHotkeyViews()
                    Toast.makeText(this, "已恢复默认快捷键", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("取消", null)
                .show()
                .window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
        }

        // Tab 3: Apply Moonlight / Sunshine settings live
        findViewById<MaterialButton>(R.id.btn_apply_stream_settings).setOnClickListener { v ->
            performHapticTap(v)
            val prevTransportUdp = activeTransportName == "udp"
            val saved = settingsStore.save(
                settingsBinder.readSettings().copy(
                    touchMode = touchHandler.mode.name,
                    showQuickHotkeyBar = currentSettings.showQuickHotkeyBar,
                    imeSyncMode = currentSettings.imeSyncMode,
                )
            )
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
                ?: displays.find { it.isPrimary }
                ?: displays.firstOrNull()
            val hzTip = StreamSettings.buildDisplayHzMismatchTip(saved.fps, curDisp)
            Toast.makeText(this, hzTip ?: "已应用串流设置", if (hzTip != null) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show()
            closeDrawer()
        }
    }

    private fun executeCustomHotkey(hotkey: CustomHotkey) {
        val keys = hotkey.toTripleList()
        if (keys.size == 1) {
            val k = keys[0]
            touchHandler.tapKeyRespectingModifiers(k.first, k.second, k.third)
        } else if (keys.size > 1) {
            touchHandler.sendKeyComboRespectingModifiers(keys)
        }
    }

    private fun showHotkeyEditor(existing: CustomHotkey?) {
        HotkeyEditorDialog.show(
            context = this,
            existing = existing,
            onSave = { saved ->
                hotkeyStore.addOrUpdate(saved)
                refreshHotkeyViews()
                Toast.makeText(this, "已保存快捷键「${saved.label}」", Toast.LENGTH_SHORT).show()
            },
            onDelete = { removed ->
                hotkeyStore.delete(removed.id)
                refreshHotkeyViews()
                Toast.makeText(this, "已删除「${removed.label}」", Toast.LENGTH_SHORT).show()
            },
        )
    }

    private fun showHotkeyActionsMenu(hotkey: CustomHotkey) {
        val pinLabel = if (hotkey.pinnedToBar) "取消固定到快捷栏" else "固定到快捷栏"
        val items = arrayOf("编辑快捷键", pinLabel, "向前/上移动", "向后/下移动", "删除快捷键")
        AlertDialog.Builder(this)
            .setTitle(hotkey.label)
            .setItems(items) { _, which ->
                when (which) {
                    0 -> showHotkeyEditor(hotkey)
                    1 -> {
                        hotkeyStore.togglePin(hotkey.id)
                        refreshHotkeyViews()
                    }
                    2 -> {
                        hotkeyStore.moveById(hotkey.id, -1)
                        refreshHotkeyViews()
                    }
                    3 -> {
                        hotkeyStore.moveById(hotkey.id, +1)
                        refreshHotkeyViews()
                    }
                    4 -> {
                        hotkeyStore.delete(hotkey.id)
                        refreshHotkeyViews()
                    }
                }
            }
            .show()
            .window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
    }

    private fun createPinnedBarChip(hotkey: CustomHotkey, wakeQuickBar: Boolean): TextView {
        val dp = { v: Int -> (v * resources.displayMetrics.density).toInt() }
        return TextView(this).apply {
            text = hotkey.label
            setTextColor(Color.parseColor("#F8FAFC"))
            textSize = 11f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            gravity = Gravity.CENTER
            setBackgroundResource(R.drawable.bg_chip_idle)
            setPadding(dp(9), 0, dp(9), 0)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(32),
            ).apply { marginEnd = dp(4) }
            setOnClickListener { v ->
                if (wakeQuickBar) wakeQuickHotkeyBar()
                performHapticTap(v)
                executeCustomHotkey(hotkey)
            }
            setOnLongClickListener { v ->
                if (wakeQuickBar) wakeQuickHotkeyBar()
                performHapticTap(v)
                showHotkeyActionsMenu(hotkey)
                true
            }
        }
    }

    private fun refreshHotkeyViews() {
        val allHotkeys = hotkeyStore.list()
        val pinned = allHotkeys.filter { it.pinnedToBar }
        val density = resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        // 1. Accessory bar pinned chips & 2. Optional floating quick hotkey bar
        accessoryPinnedContainer.removeAllViews()
        quickHotkeyBarContainer.removeAllViews()
        for (hk in pinned) {
            accessoryPinnedContainer.addView(createPinnedBarChip(hk, wakeQuickBar = false))
            quickHotkeyBarContainer.addView(createPinnedBarChip(hk, wakeQuickBar = true))
        }
        updateQuickHotkeyBarVisibility()

        // 3. Drawer Tab 2 dynamic 2-column grid of all CustomHotkey items
        hotkeyDynamicContainer.removeAllViews()
        var idx = 0
        while (idx < allHotkeys.size) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { bottomMargin = dp(6) }
            }
            for (col in 0 until 2) {
                val hk = allHotkeys.getOrNull(idx + col)
                if (hk == null) {
                    val spacer = View(this).apply {
                        layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                            if (col == 0) marginEnd = dp(6)
                        }
                    }
                    row.addView(spacer)
                } else {
                    val itemBox = LinearLayout(this).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        setBackgroundResource(if (hk.pinnedToBar) R.drawable.bg_card_selected else R.drawable.bg_chip_idle)
                        setPadding(dp(8), dp(0), dp(4), dp(0))
                        layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                            if (col == 0) marginEnd = dp(6)
                        }
                        setOnClickListener { v ->
                            performHapticTap(v)
                            executeCustomHotkey(hk)
                        }
                        setOnLongClickListener { v ->
                            performHapticTap(v)
                            showHotkeyActionsMenu(hk)
                            true
                        }
                    }
                    val labelView = TextView(this).apply {
                        text = if (hk.pinnedToBar) "★ ${hk.label}" else hk.label
                        setTextColor(Color.parseColor(if (hk.pinnedToBar) "#38BDF8" else "#F8FAFC"))
                        textSize = if (hk.label.length >= 11) 11f else 12f
                        maxLines = 1
                        ellipsize = TextUtils.TruncateAt.END
                        layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    }
                    val moreBtn = TextView(this).apply {
                        text = "⋯"
                        setTextColor(Color.parseColor("#94A3B8"))
                        textSize = 14f
                        gravity = Gravity.CENTER
                        layoutParams = LinearLayout.LayoutParams(dp(26), dp(34))
                        setOnClickListener { v ->
                            performHapticTap(v)
                            showHotkeyActionsMenu(hk)
                        }
                    }
                    itemBox.addView(labelView)
                    itemBox.addView(moreBtn)
                    row.addView(itemBox)
                }
            }
            hotkeyDynamicContainer.addView(row)
            idx += 2
        }
    }

    private fun pushPresetToHost(settings: StreamSettings) {
        val (w, h) = settings.resolvedDimensions()
        client?.setPreset(
            presetId = settings.resolvedPresetId(),
            width = w,
            height = h,
            fps = settings.fps,
            bitrateKbps = settings.resolvedBitrateKbps(),
            codec = settings.resolvedServerCodec(),
            rc = settings.rc,
            gopSeconds = settings.gopSeconds,
            fecPercent = settings.fecPercent,
        )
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

    private fun showDisplayDialog() {
        if (displays.isEmpty()) {
            Toast.makeText(this, "当前主机仅有一个可用显示器", Toast.LENGTH_SHORT).show()
            return
        }
        val labels = displays.map {
            if (it.hz > 0) "${it.name} (${it.width}x${it.height} @ ${it.hz}Hz)"
            else "${it.name} (${it.width}x${it.height})"
        }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("切换远控屏幕")
            .setItems(labels) { _, idx ->
                client?.selectDisplay(displays[idx].id)
                closeDrawer()
            }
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

    private fun userDisconnectAndFinish() {
        userDisconnecting = true
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
        client?.disconnect()
        finish()
    }

    // SurfaceHolder.Callback (SurfaceView primary zero-compositor renderer)
    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceHolderReady = true
        if (currentSettings.rendererMode != "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(holder.surface)
        }
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        // Aspect sizing handled via videoContainer layout & viewport transform
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceHolderReady = false
        if (currentSettings.rendererMode != "texture") {
            surfaceDrawMetrics.reset()
            videoDecoder.setSurface(null)
        }
    }

    // TextureView.SurfaceTextureListener (fallback/optional transform renderer)
    override fun onSurfaceTextureAvailable(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        textureDecoderSurface?.release()
        val surf = Surface(surfaceTexture)
        textureDecoderSurface = surf
        if (currentSettings.rendererMode == "texture") {
            hasMediaCodecFrameRendered = false
            surfaceDrawMetrics.reset()
            applyViewportTransform()
            videoDecoder.setSurface(surf)
        }
    }

    override fun onSurfaceTextureSizeChanged(surfaceTexture: SurfaceTexture, width: Int, height: Int) {
        if (currentSettings.rendererMode == "texture") {
            applyViewportTransform()
        }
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

    // CampusStreamClient.Listener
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
        this.activeDisplayId = activeDisplayId
        this.activePresetId = activePresetId
        this.activeTransportName = transport.lowercase()
        if (client?.isAutoFallbackActive != true) {
            this.preferUdp = activeTransportName == "udp"
        }
        if (!observedCertSha256.isNullOrEmpty()) {
            this.certSha256 = observedCertSha256
        }
        persistDevicePreference(this.preferUdp)

        val shouldPushProfile = pendingPresetPushAfterConnect || !initialProfileSyncedOnce
        pendingPresetPushAfterConnect = false
        initialProfileSyncedOnce = true
        if (shouldPushProfile) {
            val activeInfo = presets.find { it.id == activePresetId }
            val desiredId = currentSettings.resolvedPresetId()
            val desiredKbps = currentSettings.resolvedBitrateKbps()
            val matchesActive = activeInfo != null &&
                activePresetId == desiredId &&
                activeInfo.fps == currentSettings.fps &&
                activeInfo.bitrateKbps == desiredKbps &&
                activeInfo.codec.contains(currentSettings.codec, ignoreCase = true) &&
                activeInfo.rc.equals(currentSettings.rc, ignoreCase = true) &&
                activeInfo.gopSeconds == currentSettings.gopSeconds &&
                activeInfo.fecPercent == currentSettings.fecPercent
            if (!matchesActive) {
                pushPresetToHost(currentSettings)
            }
        }
        val activeDisplay = displays.find { it.id == activeDisplayId }
            ?: displays.find { it.isPrimary }
            ?: displays.firstOrNull()
        val hzTip = StreamSettings.buildDisplayHzMismatchTip(currentSettings.fps, activeDisplay)
        runOnUiThread {
            disconnectOverlay.visibility = View.GONE
            activePinDialog?.dismiss()
            activeCertDialog?.dismiss()
            touchHandler.reassertStickyModifiers()
            txtDrawerHost.text = hostName
            val badge = "${transport.uppercase()} · 已连接"
            txtDrawerConnBadge.text = badge
            txtHudMini.text = "${transport.uppercase()} · 已连接 $hostName"
            txtHudDetailed.text = "${transport.uppercase()} · 已连接 $hostName"
            if (hzTip != null && !shownHzTipThisSession) {
                shownHzTipThisSession = true
                Toast.makeText(this, hzTip, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onPresetDetailsChanged(
        presetId: String,
        width: Int,
        height: Int,
        fps: Int,
        bitrateKbps: Int,
        codec: String,
        rc: String,
        gopSeconds: Int,
        fecPercent: Int,
    ) {
        activePresetId = presetId
        if (fps > 0) {
            videoDecoder.setTargetFps(fps)
            runOnUiThread {
                requestHighRefreshRateWindow(fps)
            }
        }
    }

    override fun onTransportChanged(transport: String, autoFallback: Boolean) {
        val nextLower = transport.lowercase()
        activeTransportName = nextLower
        if (!autoFallback) {
            preferUdp = nextLower == "udp"
            persistDevicePreference(preferUdp)
        }
        runOnUiThread {
            txtDrawerConnBadge.text = "${transport.uppercase()} · 已切换"
        }
    }

    override fun onReconnecting(attempt: Int, maxAttempts: Int, delayMs: Long) {
        runOnUiThread {
            val msg = "自动重连中 ($attempt/$maxAttempts)..."
            txtHudMini.text = msg
            txtHudDetailed.text = msg
            txtDrawerConnBadge.text = msg
            showDisconnectOverlay(
                title = "网络波动 · 自动重连中 ($attempt/$maxAttempts)",
                reason = String.format(Locale.US, "正在保持会话配置，%.1fs 后尝试重新连接...", delayMs / 1000f),
            )
        }
    }

    override fun onReconnected() {
        runOnUiThread {
            disconnectOverlay.visibility = View.GONE
            Toast.makeText(this, "网络已恢复连接", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onHostStatusEvent(statusType: String, detail: JSONObject) {
        runOnUiThread {
            when (statusType) {
                "SECURE_DESKTOP_ACTIVE" -> {
                    activeStatusBannerType = statusType
                    secureDesktopShownAtMs = System.currentTimeMillis()
                    showHostStatusBanner(
                        "Windows 正在显示 UAC 安全桌面 / 锁屏，确认后自动恢复画面（不断联）",
                        autoDismissMs = 0L,
                    )
                }
                "SECURE_DESKTOP_CLEARED" -> {
                    if (activeStatusBannerType == "SECURE_DESKTOP_ACTIVE" ||
                        activeStatusBannerType == "SECURE_DESKTOP_RECOVERING"
                    ) {
                        hideHostStatusBanner()
                    }
                    client?.resetUdpDropWindow()
                    client?.requestIdr(force = true)
                }
                "UIPI_ELEVATION_REQUIRED" -> {
                    if (activeStatusBannerType != "SECURE_DESKTOP_ACTIVE") {
                        activeStatusBannerType = statusType
                        showHostStatusBanner(
                            "目标窗口为管理员权限，请在电脑端开启「管理员模式」",
                            autoDismissMs = 6000L,
                        )
                    }
                }
                "CAPTURE_ERROR", "STREAM_START_ERROR", "SECURE_DESKTOP_RECOVERING" -> {
                    if (activeStatusBannerType != "SECURE_DESKTOP_ACTIVE") {
                        activeStatusBannerType = statusType
                        showHostStatusBanner(
                            "电脑画面采集正在恢复...",
                            autoDismissMs = 5000L,
                        )
                    }
                }
                "DISPLAY_WAKING" -> {
                    if (activeStatusBannerType != "SECURE_DESKTOP_ACTIVE") {
                        activeStatusBannerType = statusType
                        showHostStatusBanner(
                            "电脑屏幕休眠静态中，正在唤醒画面...",
                            autoDismissMs = 8000L,
                        )
                    }
                }
            }
        }
    }

    override fun onAuthError(code: String, message: String) {
        if (userDisconnecting) return
        runOnUiThread {
            showDisconnectOverlay(
                title = "重连已暂停 / 认证失败",
                reason = message,
            )
            if (code == "ERR_INVALID_PIN" || code == "ERR_PIN_EXPIRED") {
                showEditPinDialog(fromAuthError = true, message = message)
            } else {
                Toast.makeText(this, "认证失败: $message", Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onCertMismatch(expectedSha256: String?, actualSha256: String?, message: String) {
        if (userDisconnecting) return
        runOnUiThread {
            showDisconnectOverlay(
                title = "主机证书指纹已变更",
                reason = "电脑端可能切换了网络或重新生成了证书，请确认信任后重连",
            )
            showCertMismatchDialog(expectedSha256, actualSha256)
        }
    }

    override fun onVideoPacket(packet: CrPacket.Video) {
        if (activeCodecName != packet.codec) {
            activeCodecName = packet.codec
        }
        videoDecoder.enqueue(packet)
    }

    override fun onAudioPacket(packet: CrPacket.Audio) {
        audioPlayer.enqueue(packet)
    }

    override fun onPresetChanged(presetId: String) {
        activePresetId = presetId
    }

    override fun onDisplayChanged(displayId: String, presetId: String?) {
        activeDisplayId = displayId
        if (presetId != null) activePresetId = presetId
        runOnUiThread {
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
            val transportPart = if (stats.transport == "UDP") {
                if (stats.fecRecoveredFrames > 0L) "UDP FEC+${stats.fecRecoveredFrames}" else "UDP FEC"
            } else {
                "WSS"
            }
            val fpsVal = if (stats.displayedFps > 0.5f) stats.displayedFps else stats.decodedFps
            val zoomPart = if (touchHandler.viewport.isZoomed) {
                String.format(Locale.US, " · %.1fx", touchHandler.viewport.zoomScale)
            } else {
                ""
            }
            val dropPart = if (stats.droppedFrames > 0L) " · 丢${stats.droppedFrames}" else ""

            txtHudMini.text = String.format(
                Locale.US,
                "%s · %.0ffps · %.0fms%s%s",
                transportPart,
                fpsVal,
                stats.rttMs,
                zoomPart,
                dropPart,
            )

            val res = if (stats.width > 0) "${stats.width}x${stats.height}" else "--"
            val rendererLabel = if (currentSettings.rendererMode == "surface") "Surface" else "Texture"
            txtHudDetailed.text = String.format(
                Locale.US,
                "%s · %s · %s · %s\n显%.0f/解%.0f/收%.0ffps · p95 %.0fms\n%.1fMbps · RTT %.1fms · %s\nFEC恢复 %d · 丢帧 %d",
                stats.transport,
                stats.codec,
                res,
                rendererLabel,
                stats.displayedFps,
                stats.decodedFps,
                stats.fps,
                stats.p95FrameMs,
                stats.mbps,
                stats.rttMs,
                videoDecoder.pacingMode.name,
                stats.fecRecoveredFrames,
                stats.droppedFrames,
            )

            txtDrawerConnBadge.text = String.format(
                Locale.US,
                "%s · %s · %.0ffps · %.0fms",
                stats.transport,
                stats.codec,
                fpsVal,
                stats.rttMs,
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
            txtHudMini.text = "异常: $message"
            txtHudDetailed.text = "异常: $message"
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    override fun onDisconnected(reason: String) {
        if (userDisconnecting) return
        runOnUiThread {
            txtHudMini.text = "已断开"
            txtHudDetailed.text = "连接已断开: $reason"
            txtDrawerConnBadge.text = "已断开"
            showDisconnectOverlay(
                title = "重连已暂停 / 网络已断开",
                reason = reason,
            )
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        val isLocalSystemKey = code == KeyEvent.KEYCODE_BACK ||
            code == KeyEvent.KEYCODE_VOLUME_UP ||
            code == KeyEvent.KEYCODE_VOLUME_DOWN ||
            code == KeyEvent.KEYCODE_VOLUME_MUTE ||
            code == KeyEvent.KEYCODE_POWER ||
            code == KeyEvent.KEYCODE_HEADSETHOOK
        val modalShowing = activePinDialog?.isShowing == true || activeCertDialog?.isShowing == true
        val inDraftInput = currentFocus === edtKbDraft
        if (!isLocalSystemKey && !drawerOpen && !modalShowing && !inDraftInput &&
            event.deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD
        ) {
            val spec = AndroidKeyMapper.mapKeyEvent(event)
            if (spec != null) {
                when (event.action) {
                    KeyEvent.ACTION_DOWN -> {
                        if (event.repeatCount == 0 || !spec.isModifier) {
                            client?.sendKey(spec.scancode, spec.vk, spec.extended, true)
                        }
                        return true
                    }
                    KeyEvent.ACTION_UP -> {
                        client?.sendKey(spec.scancode, spec.vk, spec.extended, false)
                        return true
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onStart() {
        super.onStart()
        hideSystemBars()
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
        val c = client
        c?.setAppInBackground(false)
        if (!userDisconnecting &&
            c != null &&
            !c.isConnected &&
            !c.isConnecting &&
            !c.isAuthRejected &&
            !c.isCertMismatchPending
        ) {
            showDisconnectOverlay(
                title = "正在恢复连接...",
                reason = "已回到前台，正在重新建立桌面连接...",
            )
            c.reconnectNow()
        }
    }

    override fun onPause() {
        super.onPause()
        imeSyncEngine.onFinishComposingText()
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
    }

    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) {
            client?.setAppInBackground(true)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        activePinDialog?.dismiss()
        activeCertDialog?.dismiss()
        uiHandler.removeCallbacksAndMessages(null)
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
        client?.disconnect()
        videoDecoder.release()
        audioPlayer.release()
        textureDecoderSurface?.release()
        textureDecoderSurface = null
    }
}
