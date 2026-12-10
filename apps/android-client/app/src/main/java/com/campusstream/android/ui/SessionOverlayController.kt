package com.campusstream.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Resources
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.campusstream.android.R
import com.campusstream.android.input.SessionInputBridge
import com.campusstream.android.input.TouchInputHandler
import com.campusstream.android.input.TouchInputHandler.ModifierState
import com.campusstream.android.input.TouchInputHandler.StickyModifier
import com.campusstream.android.media.DecoderDiagnostics
import com.campusstream.android.net.HudStats
import com.campusstream.android.net.RemoteDisplayInfo
import com.campusstream.android.protocol.LocalizedDisconnectInfo
import com.campusstream.android.storage.CustomHotkey
import com.campusstream.android.storage.CustomHotkeyStore
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.storage.StreamSettingsStore
import com.google.android.material.button.MaterialButton
import com.google.android.material.materialswitch.MaterialSwitch
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs
import kotlin.math.hypot

/**
 * Manages all floating HUD, banners, disconnect/approval overlays, floating ball,
 * draggable mouse/hotkey bars, side drawer tabs, hotkey grid, and session dialogs.
 */
class SessionOverlayController(
    private val activity: AppCompatActivity,
    private val rootView: View,
    private val settingsStore: StreamSettingsStore,
    private val hotkeyStore: CustomHotkeyStore,
    private val callbacks: Callbacks,
) {
    interface Callbacks {
        fun getSettings(): StreamSettings
        fun onLocalSettingsUpdated(updated: StreamSettings)
        fun onApplyStreamSettings(saved: StreamSettings)
        fun isAudioMuted(): Boolean
        fun onToggleAudioMute(): Boolean
        fun getDisplays(): List<RemoteDisplayInfo>
        fun onSelectDisplay(displayId: String)
        fun onRequestClipboard()
        fun onPushClipboard(text: String)
        fun onSendFileRequested()
        fun onSendMouseWakeNudge()
        fun onRequestIdr(force: Boolean)
        fun onClearSecureDesktopState()
        fun onReconnectNow(newPin: String? = null, clearExpectedCert: Boolean = false)
        fun onNewPinEntered(newPin: String)
        fun onClearPinnedCert()
        fun onUserDisconnect()
        fun isTextureRendererActive(): Boolean = getSettings().rendererMode == "texture"
        fun getDecoderDiagnostics(): DecoderDiagnostics? = null
        fun getDiagnosticExtraContext(): Map<String, String> = emptyMap()
        fun onResetDecoderCache() {}
        fun onDrawerStateChanged(open: Boolean) {}
    }

    private lateinit var inputBridge: SessionInputBridge

    fun attachInputBridge(bridge: SessionInputBridge) {
        inputBridge = bridge
    }

    companion object {
        private const val IDLE_FADE_DELAY_MS = 3000L
        private const val BALL_IDLE_ALPHA = 0.35f
        private const val BAR_IDLE_ALPHA = 0.40f

        fun hideSystemBars(window: Window) {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }

        fun requestHighRefreshRateWindow(activity: AppCompatActivity, targetFps: Int = 60) {
            try {
                val disp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    activity.display ?: @Suppress("DEPRECATION") activity.windowManager.defaultDisplay
                } else {
                    @Suppress("DEPRECATION") activity.windowManager.defaultDisplay
                } ?: return
                val currentMode = disp.mode
                val allModes = disp.supportedModes ?: return
                val sameSizeModes = allModes.filter {
                    it.physicalWidth == currentMode.physicalWidth &&
                        it.physicalHeight == currentMode.physicalHeight
                }.ifEmpty { allModes.toList() }
                val desired = targetFps.coerceIn(30, 120).toFloat()
                val best = sameSizeModes.filter {
                    val mod = it.refreshRate % desired
                    it.refreshRate >= desired - 0.5f && (mod < 1.5f || desired - mod < 1.5f)
                }.maxByOrNull { it.refreshRate }
                    ?: sameSizeModes.filter { it.refreshRate >= desired - 0.5f }.minByOrNull { it.refreshRate }
                    ?: sameSizeModes.maxByOrNull { it.refreshRate }
                    ?: return
                val lp = activity.window.attributes
                if (lp.preferredDisplayModeId != best.modeId || lp.preferredRefreshRate != best.refreshRate) {
                    lp.preferredDisplayModeId = best.modeId
                    lp.preferredRefreshRate = best.refreshRate
                    activity.window.attributes = lp
                }
            } catch (_: Exception) {
            }
        }
    }

    private val rootContainer: FrameLayout = rootView.findViewById(R.id.session_root)
    private val hudContainer: LinearLayout = rootView.findViewById(R.id.hud_container)
    private val txtHudMini: TextView = rootView.findViewById(R.id.txt_hud_mini)
    private val txtHudDetailed: TextView = rootView.findViewById(R.id.txt_hud_detailed)
    private val txtHudDecoderDiag: TextView = rootView.findViewById(R.id.txt_hud_decoder_diag)
    private val btnHudCopyDiag: TextView = rootView.findViewById(R.id.btn_hud_copy_diag)

    private val hostStatusBanner: LinearLayout = rootView.findViewById(R.id.host_status_banner)
    private val txtHostStatusBanner: TextView = rootView.findViewById(R.id.txt_host_status_banner)

    private val fileTransferBanner: LinearLayout = rootView.findViewById(R.id.file_transfer_banner)
    private val txtFileTransferStatus: TextView = rootView.findViewById(R.id.txt_file_transfer_status)
    private val progressFileTransfer: ProgressBar = rootView.findViewById(R.id.progress_file_transfer)

    private val disconnectOverlay: LinearLayout = rootView.findViewById(R.id.disconnect_overlay)
    private val txtDisconnectTitle: TextView = rootView.findViewById(R.id.txt_disconnect_title)
    private val txtDisconnectReason: TextView = rootView.findViewById(R.id.txt_disconnect_reason)
    private val btnOverlayReconnect: MaterialButton = rootView.findViewById(R.id.btn_overlay_reconnect)
    private val btnOverlayRescan: TextView = rootView.findViewById(R.id.btn_overlay_rescan)
    private val btnOverlayEditPin: TextView = rootView.findViewById(R.id.btn_overlay_edit_pin)
    private val btnOverlayBack: TextView = rootView.findViewById(R.id.btn_overlay_back)

    private val virtualMouseBar: LinearLayout = rootView.findViewById(R.id.virtual_mouse_bar)
    private val btnVmLeft: Button = rootView.findViewById(R.id.btn_vm_left)
    private val btnVmRight: Button = rootView.findViewById(R.id.btn_vm_right)
    private val btnVmDragLock: Button = rootView.findViewById(R.id.btn_vm_drag_lock)
    private val btnVmKeyboard: Button = rootView.findViewById(R.id.btn_vm_keyboard)

    private val quickHotkeyBar: LinearLayout = rootView.findViewById(R.id.quick_hotkey_bar)
    private val quickHotkeyBarContainer: LinearLayout = rootView.findViewById(R.id.quick_hotkey_bar_container)
    private val btnQuickBarKeyboard: TextView = rootView.findViewById(R.id.btn_quick_bar_keyboard)
    private val accessoryPinnedContainer: LinearLayout = rootView.findViewById(R.id.accessory_pinned_container)

    private val floatingBall: FrameLayout = rootView.findViewById(R.id.floating_ball)
    private val drawerScrim: View = rootView.findViewById(R.id.drawer_scrim)
    private val sideDrawer: LinearLayout = rootView.findViewById(R.id.side_drawer)
    private val txtDrawerHost: TextView = rootView.findViewById(R.id.txt_drawer_host)
    private val txtDrawerConnBadge: TextView = rootView.findViewById(R.id.txt_drawer_conn_badge)

    private val tabBtnControl: TextView = rootView.findViewById(R.id.tab_btn_control)
    private val tabBtnHotkeys: TextView = rootView.findViewById(R.id.tab_btn_hotkeys)
    private val tabBtnSettings: TextView = rootView.findViewById(R.id.tab_btn_settings)
    private val tabControl: View = rootView.findViewById(R.id.tab_control)
    private val tabHotkeys: View = rootView.findViewById(R.id.tab_hotkeys)
    private val tabSettings: View = rootView.findViewById(R.id.tab_settings)

    private val cardModeVirtual: LinearLayout = rootView.findViewById(R.id.card_mode_virtual)
    private val cardModeDirect: LinearLayout = rootView.findViewById(R.id.card_mode_direct)
    private val cardModeTrackpad: LinearLayout = rootView.findViewById(R.id.card_mode_trackpad)
    private val zoomPills: Map<Float, TextView> = mapOf(
        1.0f to rootView.findViewById(R.id.btn_zoom_1x),
        1.5f to rootView.findViewById(R.id.btn_zoom_1_5x),
        2.0f to rootView.findViewById(R.id.btn_zoom_2x),
        3.0f to rootView.findViewById(R.id.btn_zoom_3x),
    )
    private val switchCtrlMouseBar: MaterialSwitch = rootView.findViewById(R.id.switch_ctrl_mouse_bar)
    private val switchCtrlAutoFollow: MaterialSwitch = rootView.findViewById(R.id.switch_ctrl_auto_follow)
    private val switchCtrlHaptic: MaterialSwitch = rootView.findViewById(R.id.switch_ctrl_haptic)
    private val btnDrawerAudio: TextView = rootView.findViewById(R.id.btn_drawer_audio)

    private val modifierButtons: Map<StickyModifier, TextView> = mapOf(
        StickyModifier.CTRL to rootView.findViewById(R.id.btn_mod_ctrl),
        StickyModifier.ALT to rootView.findViewById(R.id.btn_mod_alt),
        StickyModifier.SHIFT to rootView.findViewById(R.id.btn_mod_shift),
        StickyModifier.WIN to rootView.findViewById(R.id.btn_mod_win),
    )
    private val switchHotkeyQuickBar: MaterialSwitch = rootView.findViewById(R.id.switch_hotkey_quick_bar)
    private val btnHotkeyAdd: TextView = rootView.findViewById(R.id.btn_hotkey_add)
    private val btnHotkeyReset: TextView = rootView.findViewById(R.id.btn_hotkey_reset)
    private val hotkeyDynamicContainer: LinearLayout = rootView.findViewById(R.id.hotkey_dynamic_container)
    private val settingsBinder: StreamSettingsBinder = StreamSettingsBinder(rootView.findViewById(R.id.drawer_settings_include))
    private val btnResetDecoderCache: TextView? = rootView.findViewById(R.id.btn_reset_decoder_cache)

    private val uiHandler = Handler(Looper.getMainLooper())
    var drawerOpen: Boolean = false
        private set
    private var activeTabIndex: Int = 0
    private var suppressDrawerSwitchEvents: Boolean = false
    private var physicalPointerActive: Boolean = false
    @Volatile private var latestHudStats: HudStats? = null
    @Volatile private var latestDecoderDiagnostics: DecoderDiagnostics? = null
    @Volatile private var activeStatusBannerType: String = ""
    @Volatile private var secureDesktopShownAtMs: Long = 0L

    private var activePinDialog: AlertDialog? = null
    private var activeCertDialog: AlertDialog? = null

    private val autoDismissBannerRunnable = Runnable { hideHostStatusBanner() }
    private val hideFileBannerRunnable = Runnable { fileTransferBanner.visibility = View.GONE }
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

    val isModalShowing: Boolean
        get() = activePinDialog?.isShowing == true || activeCertDialog?.isShowing == true

    fun init(initialHostName: String) {
        txtDrawerHost.text = initialHostName
        applyResponsiveDimens()
        wireHudPill()
        wireStatusAndDisconnectUi()
        wireFloatingMouseBar()
        wireQuickHotkeyBar()
        wireFloatingBall()
        wireDrawer()
        refreshHotkeyViews()

        floatingBall.post {
            positionFloatingBallDefault()
            scheduleFloatingBallFade()
        }
    }

    private fun safeDimenPx(resId: Int, fallbackDp: Float): Int {
        return try {
            activity.resources.getDimensionPixelSize(resId)
        } catch (_: Resources.NotFoundException) {
            (fallbackDp * activity.resources.displayMetrics.density).toInt()
        }
    }

    private fun resolvedDrawerWidthPx(): Int {
        val screenW = activity.resources.displayMetrics.widthPixels.coerceAtLeast(1)
        val raw = if (activity.resources.configuration.smallestScreenWidthDp >= 600) {
            safeDimenPx(R.dimen.drawer_width, 380f)
        } else {
            (320f * activity.resources.displayMetrics.density).toInt()
        }
        return raw.coerceAtMost((screenW * 0.90f).toInt().coerceAtLeast(240))
    }

    private fun applyResponsiveDimens() {
        val isTablet = activity.resources.configuration.smallestScreenWidthDp >= 600
        val drawerW = resolvedDrawerWidthPx()
        (sideDrawer.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            if (lp.width != drawerW) {
                lp.width = drawerW
                sideDrawer.layoutParams = lp
            }
        }
        if (!isTablet) return

        val screenW = activity.resources.displayMetrics.widthPixels.coerceAtLeast(1)
        val cardW = safeDimenPx(R.dimen.disconnect_card_width, 380f)
            .coerceAtMost((screenW * 0.90f).toInt().coerceAtLeast(260))
        (disconnectOverlay.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            lp.width = cardW
            disconnectOverlay.layoutParams = lp
        }
        val ballSize = safeDimenPx(R.dimen.floating_ball_size, 52f)
        (floatingBall.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            lp.width = ballSize
            lp.height = ballSize
            floatingBall.layoutParams = lp
        }
        val hudMargin = safeDimenPx(R.dimen.hud_margin, 16f)
        (hudContainer.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            lp.setMargins(hudMargin, hudMargin, hudMargin, hudMargin)
            hudContainer.layoutParams = lp
        }
        val hudTextPx = try {
            activity.resources.getDimension(R.dimen.hud_text_size)
        } catch (_: Resources.NotFoundException) {
            0f
        }
        if (hudTextPx > 0f) {
            txtHudMini.setTextSize(TypedValue.COMPLEX_UNIT_PX, hudTextPx)
            txtHudDetailed.setTextSize(TypedValue.COMPLEX_UNIT_PX, hudTextPx)
            txtHudDecoderDiag.setTextSize(TypedValue.COMPLEX_UNIT_PX, hudTextPx)
        }
        val barBottom = safeDimenPx(R.dimen.mouse_bar_margin_bottom, 20f)
        (virtualMouseBar.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
            lp.bottomMargin = barBottom
            virtualMouseBar.layoutParams = lp
        }
        txtHostStatusBanner.maxWidth = safeDimenPx(R.dimen.banner_max_width, 520f)
    }

    fun performHapticTap(view: View) {
        if (callbacks.getSettings().hapticEnabled) {
            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        }
    }

    fun setHostTitle(name: String) {
        txtDrawerHost.text = name
    }

    fun setConnectionBadge(text: String) {
        txtDrawerConnBadge.text = text
    }

    fun setHudStatusText(mini: String, detailed: String = mini) {
        txtHudMini.text = mini
        txtHudDetailed.text = detailed
    }

    fun applyHudMode(mode: String) {
        when (mode) {
            "hidden" -> {
                val diagFaultActive = txtHudDecoderDiag.visibility == View.VISIBLE
                hudContainer.visibility = if (diagFaultActive) View.VISIBLE else View.GONE
                txtHudMini.visibility = View.GONE
                txtHudDetailed.visibility = View.GONE
                btnHudCopyDiag.visibility = if (diagFaultActive) View.VISIBLE else View.GONE
            }
            "detailed" -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.GONE
                txtHudDetailed.visibility = View.VISIBLE
                btnHudCopyDiag.visibility = View.VISIBLE
            }
            else -> {
                hudContainer.visibility = View.VISIBLE
                txtHudMini.visibility = View.VISIBLE
                txtHudDetailed.visibility = View.GONE
                btnHudCopyDiag.visibility = if (txtHudDecoderDiag.visibility == View.VISIBLE) View.VISIBLE else View.GONE
            }
        }
    }

    private fun resolvedBlacklistedCount(diag: DecoderDiagnostics? = latestDecoderDiagnostics ?: callbacks.getDecoderDiagnostics()): Int {
        return maxOf(diag?.blacklistedCount ?: 0, settingsStore.getBlacklistedCodecs().size)
    }

    private fun refreshResetDecoderCacheLabel(diag: DecoderDiagnostics? = latestDecoderDiagnostics ?: callbacks.getDecoderDiagnostics()) {
        val count = resolvedBlacklistedCount(diag)
        btnResetDecoderCache?.text = "重置解码器缓存（已屏蔽解码器 $count）"
    }

    fun updateDecoderDiagnostics(diag: DecoderDiagnostics) {
        latestDecoderDiagnostics = diag
        refreshResetDecoderCacheLabel(diag)
        val stats = latestHudStats ?: return
        refreshDecoderDiagUi(stats, diag)
    }

    fun setPhysicalPointerActive(active: Boolean) {
        if (physicalPointerActive == active) return
        physicalPointerActive = active
        updateModeUi()
        if (::inputBridge.isInitialized) {
            inputBridge.syncCursorOverlay()
        }
    }

    fun toggleDrawer() {
        if (drawerOpen) closeDrawer() else openDrawer()
    }

    fun copyDiagnosticsToClipboard() {
        val stats = latestHudStats
        val diag = stats?.decoderDiagnostics
            ?: latestDecoderDiagnostics
            ?: callbacks.getDecoderDiagnostics()
            ?: DecoderDiagnostics()
        val extra = LinkedHashMap<String, String>()
        extra["activeRenderer"] = if (callbacks.isTextureRendererActive()) "texture" else "surface"
        extra["harmonyCompatMode"] = callbacks.getSettings().harmonyCompatMode.toString()
        extra["rendererUserPinned"] = callbacks.getSettings().rendererUserPinned.toString()
        extra["已屏蔽解码器"] = resolvedBlacklistedCount(diag).toString()
        if (stats != null) {
            extra["transport"] = stats.transport
            extra["rxFrames"] = stats.framesReceived.toString()
            extra["rxFps"] = String.format(Locale.US, "%.1f", stats.fps)
            extra["decFps"] = String.format(Locale.US, "%.1f", stats.decodedFps)
            extra["renFps"] = String.format(Locale.US, "%.1f", stats.renderedFps)
            extra["dispFps"] = String.format(Locale.US, "%.1f", stats.displayedFps)
            extra["rttMs"] = String.format(Locale.US, "%.1f", stats.rttMs)
            extra["networkDropped"] = stats.droppedFrames.toString()
            extra["decoderStalls"] = stats.decoderStallCount.toString()
        }
        extra.putAll(callbacks.getDiagnosticExtraContext())
        val text = diag.clipboardSummary(extra)
        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("CampusStreamDiagnostics", text))
        Toast.makeText(activity, "已复制解码诊断信息到剪贴板", Toast.LENGTH_SHORT).show()
    }

    private fun refreshDecoderDiagUi(stats: HudStats, diag: DecoderDiagnostics?) {
        val effectiveFps = when {
            stats.displayedFps > 0.5f -> stats.displayedFps
            stats.renderedFps > 0.5f -> stats.renderedFps
            else -> stats.decodedFps
        }
        val zeroOutputFault = effectiveFps < 0.5f && stats.framesReceived > 0L
        if (zeroOutputFault) {
            val label = diag?.shortStatusLabel() ?: "等待解码器初始化"
            val hint = when {
                diag?.rendererHint?.isNotBlank() == true -> "正在切换兼容渲染"
                diag?.lastError?.isNotBlank() == true -> "解码重试中，可点「复制诊断」"
                else -> "已收${stats.framesReceived}帧但0画面，建议开启「鸿蒙/卓易通兼容模式」"
            }
            txtHudDecoderDiag.text = "解码诊断: $label\n$hint"
            txtHudDecoderDiag.visibility = View.VISIBLE
            btnHudCopyDiag.visibility = View.VISIBLE
            hudContainer.visibility = View.VISIBLE
        } else {
            txtHudDecoderDiag.visibility = View.GONE
            applyHudMode(callbacks.getSettings().hudMode)
        }
    }

    fun updateHudStats(stats: HudStats, pacingModeName: String) {
        latestHudStats = stats
        val diag = stats.decoderDiagnostics ?: latestDecoderDiagnostics ?: callbacks.getDecoderDiagnostics()
        if (diag != null) latestDecoderDiagnostics = diag

        val transportPart = if (stats.transport == "UDP") {
            if (stats.fecRecoveredFrames > 0L) "UDP FEC+${stats.fecRecoveredFrames}" else "UDP FEC"
        } else {
            "WSS"
        }
        val fpsVal = when {
            stats.displayedFps > 0.5f -> stats.displayedFps
            stats.renderedFps > 0.5f -> stats.renderedFps
            else -> stats.decodedFps
        }
        val zoomPart = if (inputBridge.touchHandler.viewport.isZoomed) {
            String.format(Locale.US, " · %.1fx", inputBridge.touchHandler.viewport.zoomScale)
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
        val rendererLabel = if (callbacks.isTextureRendererActive()) "Texture" else "Surface"
        val blacklistedCount = resolvedBlacklistedCount(diag)
        val diagLine = if (diag != null) {
            "\n解码器 ${diag.shortStatusLabel()} · 已屏蔽解码器 $blacklistedCount"
        } else {
            "\n已屏蔽解码器 $blacklistedCount"
        }
        txtHudDetailed.text = String.format(
            Locale.US,
            "%s · %s · %s · %s\n显%.0f/解%.0f/收%.0ffps · p95 %.0fms\n%.1fMbps · RTT %.1fms · %s\nFEC恢复 %d · 丢帧 %d%s",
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
            pacingModeName,
            stats.fecRecoveredFrames,
            stats.droppedFrames,
            diagLine,
        )

        txtDrawerConnBadge.text = String.format(
            Locale.US,
            "%s · %s · %.0ffps · %.0fms",
            stats.transport,
            stats.codec,
            fpsVal,
            stats.rttMs,
        )
        refreshDecoderDiagUi(stats, diag)
    }

    fun updateDragLockVisual(dragLocked: Boolean) {
        btnVmDragLock.setTextColor(Color.parseColor(if (dragLocked) "#38BDF8" else "#CBD5E1"))
        btnVmDragLock.text = if (dragLocked) "拖选中" else "拖选"
    }

    fun updateModeUi() {
        val mode = inputBridge.touchHandler.mode
        cardModeVirtual.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeDirect.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.DIRECT) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        cardModeTrackpad.setBackgroundResource(
            if (mode == TouchInputHandler.Mode.TRACKPAD) R.drawable.bg_card_selected else R.drawable.bg_card_dark
        )
        val showBar = !inputBridge.keyboardOpen &&
            !physicalPointerActive &&
            mode == TouchInputHandler.Mode.VIRTUAL_MOUSE &&
            callbacks.getSettings().showFloatingMouseBar
        virtualMouseBar.visibility = if (showBar) View.VISIBLE else View.GONE
        if (showBar) {
            wakeFloatingMouseBar()
        }
    }

    fun updateQuickHotkeyBarVisibility() {
        val show = !inputBridge.keyboardOpen &&
            callbacks.getSettings().showQuickHotkeyBar &&
            hotkeyStore.pinned().isNotEmpty()
        quickHotkeyBar.visibility = if (show) View.VISIBLE else View.GONE
        if (show) {
            wakeQuickHotkeyBar()
        }
    }

    fun onKeyboardVisibilityChanged(open: Boolean) {
        if (open) {
            virtualMouseBar.visibility = View.GONE
            quickHotkeyBar.visibility = View.GONE
        } else {
            updateModeUi()
            updateQuickHotkeyBarVisibility()
        }
    }

    fun updateZoomPillsUi(curZoom: Float) {
        val activeTarget = when {
            curZoom < 1.25f -> 1.0f
            curZoom < 1.75f -> 1.5f
            curZoom < 2.5f -> 2.0f
            else -> 3.0f
        }
        for ((zoom, view) in zoomPills) {
            val active = zoom == activeTarget
            view.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
            view.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#CBD5E1"))
        }
    }

    fun updateDrawerModifiers(states: Map<StickyModifier, ModifierState>) {
        SessionInputBridge.applyModifierStatesToButtons(modifierButtons, states)
    }

    fun showDisconnectOverlay(
        title: String,
        reason: String,
        canRetry: Boolean = true,
        suggestRescanPair: Boolean = false,
        showPinButton: Boolean = true,
    ) {
        txtDisconnectTitle.text = title
        txtDisconnectReason.text = reason
        btnOverlayReconnect.visibility = if (canRetry) View.VISIBLE else View.GONE
        btnOverlayRescan.visibility = if (suggestRescanPair) View.VISIBLE else View.GONE
        btnOverlayEditPin.visibility = if (showPinButton) View.VISIBLE else View.GONE
        disconnectOverlay.visibility = View.VISIBLE
    }

    fun showLocalizedDisconnect(info: LocalizedDisconnectInfo) {
        showDisconnectOverlay(
            title = info.title,
            reason = info.message,
            canRetry = info.canRetry,
            suggestRescanPair = info.suggestRescanPair,
            showPinButton = !info.isRevoked,
        )
    }

    fun hideDisconnectOverlay() {
        disconnectOverlay.visibility = View.GONE
    }

    fun showPairingWaiting(hostName: String) {
        showDisconnectOverlay(
            title = "等待电脑端点击允许...",
            reason = "已向「$hostName」发送配对申请，请在电脑右下角或窗口弹窗中点击「允许并记住」。",
            canRetry = false,
            suggestRescanPair = false,
            showPinButton = false,
        )
    }

    fun updateFileTransferProgress(fileName: String, percent: Int?, statusText: String? = null, isDone: Boolean = false, isError: Boolean = false) {
        uiHandler.removeCallbacks(hideFileBannerRunnable)
        fileTransferBanner.visibility = View.VISIBLE
        if (percent != null) {
            progressFileTransfer.isIndeterminate = false
            progressFileTransfer.progress = percent.coerceIn(0, 100)
        } else {
            progressFileTransfer.isIndeterminate = true
        }
        txtFileTransferStatus.text = statusText ?: "正在发送 $fileName (${percent ?: 0}%)..."
        txtFileTransferStatus.setTextColor(
            Color.parseColor(
                when {
                    isError -> "#FCA5A5"
                    isDone -> "#34D399"
                    else -> "#E2E8F0"
                }
            )
        )
        if (isDone || isError) {
            uiHandler.postDelayed(hideFileBannerRunnable, 3200L)
        }
    }

    fun showHostStatusBanner(text: String, autoDismissMs: Long) {
        uiHandler.removeCallbacks(autoDismissBannerRunnable)
        txtHostStatusBanner.text = text
        hostStatusBanner.visibility = View.VISIBLE
        if (autoDismissMs > 0L) {
            uiHandler.postDelayed(autoDismissBannerRunnable, autoDismissMs)
        }
    }

    fun hideHostStatusBanner() {
        uiHandler.removeCallbacks(autoDismissBannerRunnable)
        activeStatusBannerType = ""
        secureDesktopShownAtMs = 0L
        hostStatusBanner.visibility = View.GONE
    }

    fun onHostStatusEvent(statusType: String, @Suppress("UNUSED_PARAMETER") detail: JSONObject) {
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
                callbacks.onClearSecureDesktopState()
                callbacks.onRequestIdr(true)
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

    fun maybeClearBannerOnVideoFrame() {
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
                    callbacks.onClearSecureDesktopState()
                    callbacks.onRequestIdr(true)
                }
            }
        }
    }

    fun showEditPinDialog(currentPin: String, fromAuthError: Boolean, message: String?) {
        if (activity.isFinishing || activity.isDestroyed) return
        activePinDialog?.dismiss()
        val padPx = (18 * activity.resources.displayMetrics.density).toInt()
        val et = EditText(activity).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            hint = "输入电脑端当前 6 位配对码 / PIN"
            setText(if (fromAuthError) "" else currentPin)
            setSelection(text?.length ?: 0)
        }
        val container = FrameLayout(activity).apply {
            setPadding(padPx, padPx / 2, padPx, 0)
            addView(et)
        }
        val title = if (fromAuthError) "配对码验证失败" else "输入连接配对码"
        val bodyMsg = message?.takeIf { it.isNotBlank() }?.let {
            "$it\n请输入电脑端 CampusStream 当前显示的 6 位配对码："
        } ?: "请输入电脑端 CampusStream 当前显示的 6 位配对码："

        val dlg = AlertDialog.Builder(activity)
            .setTitle(title)
            .setMessage(bodyMsg)
            .setView(container)
            .setPositiveButton("连接并配对", null)
            .setNegativeButton("取消", null)
            .create()
        dlg.setOnShowListener {
            dlg.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                val newPin = et.text?.toString()?.trim().orEmpty()
                if (newPin.length < 4) {
                    Toast.makeText(activity, "请输入至少 4 位有效配对码", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                callbacks.onNewPinEntered(newPin)
                dlg.dismiss()
                showDisconnectOverlay(
                    title = "正在使用新配对码连接...",
                    reason = "正在等待电脑端确认或校验...",
                    canRetry = false,
                )
                callbacks.onReconnectNow(newPin = newPin, clearExpectedCert = false)
            }
        }
        activePinDialog = dlg
        dlg.show()
    }

    fun showCertMismatchDialog(expectedSha256: String?, actualSha256: String?) {
        if (activity.isFinishing || activity.isDestroyed) return
        activeCertDialog?.dismiss()
        val oldShort = expectedSha256?.take(12)?.ifEmpty { "--" } ?: "--"
        val newShort = actualSha256?.take(12)?.ifEmpty { "--" } ?: "--"
        val msg = "检测到的主机 TLS 证书指纹与本地记录不一致（常见于电脑重新生成证书或重装）。\n\n" +
            "原指纹: $oldShort…\n新指纹: $newShort…\n\n是否信任该主机新证书并立即重连？"

        val dlg = AlertDialog.Builder(activity)
            .setTitle("主机证书指纹已变更")
            .setMessage(msg)
            .setPositiveButton("信任主机新证书并重连") { _, _ ->
                callbacks.onClearPinnedCert()
                showDisconnectOverlay(
                    title = "正在信任新证书并重连...",
                    reason = "正在更新主机指纹并恢复桌面...",
                )
                callbacks.onReconnectNow(newPin = null, clearExpectedCert = true)
            }
            .setNegativeButton("取消", null)
            .create()
        activeCertDialog = dlg
        dlg.show()
    }

    fun showHotkeyEditor(existing: CustomHotkey?) {
        HotkeyEditorDialog.show(
            context = activity,
            existing = existing,
            onSave = { saved ->
                hotkeyStore.addOrUpdate(saved)
                refreshHotkeyViews()
                Toast.makeText(activity, "已保存快捷键「${saved.label}」", Toast.LENGTH_SHORT).show()
            },
            onDelete = { removed ->
                hotkeyStore.delete(removed.id)
                refreshHotkeyViews()
                Toast.makeText(activity, "已删除「${removed.label}」", Toast.LENGTH_SHORT).show()
            },
        )
    }

    fun openDrawer() {
        if (drawerOpen) return
        drawerOpen = true
        callbacks.onDrawerStateChanged(true)
        uiHandler.removeCallbacks(fadeBallRunnable)
        floatingBall.visibility = View.GONE
        syncDrawerFromState()
        drawerScrim.alpha = 0f
        drawerScrim.visibility = View.VISIBLE
        drawerScrim.animate().alpha(1f).setDuration(180L).start()

        val widthPx = resolvedDrawerWidthPx().toFloat()
        sideDrawer.translationX = widthPx
        sideDrawer.visibility = View.VISIBLE
        sideDrawer.animate().translationX(0f).setDuration(210L).start()
    }

    fun closeDrawer() {
        if (!drawerOpen) return
        drawerOpen = false
        callbacks.onDrawerStateChanged(false)
        val widthPx = sideDrawer.width.takeIf { it > 0 }?.toFloat()
            ?: resolvedDrawerWidthPx().toFloat()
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

    fun dismissDialogs() {
        activePinDialog?.dismiss()
        activeCertDialog?.dismiss()
    }

    fun destroy() {
        dismissDialogs()
        uiHandler.removeCallbacksAndMessages(null)
    }

    private fun wireHudPill() {
        btnHudCopyDiag.setOnClickListener { v ->
            performHapticTap(v)
            copyDiagnosticsToClipboard()
        }
        hudContainer.setOnClickListener {
            performHapticTap(it)
            val nextMode = when (callbacks.getSettings().hudMode) {
                "mini" -> "detailed"
                "detailed" -> "hidden"
                else -> "mini"
            }
            val updated = settingsStore.update { s -> s.copy(hudMode = nextMode) }
            callbacks.onLocalSettingsUpdated(updated)
            applyHudMode(nextMode)
            if (drawerOpen) settingsBinder.bind(updated)
            if (nextMode == "hidden") {
                Toast.makeText(activity, "状态浮窗已隐藏，可在悬浮球「画质与设置」恢复", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun wireStatusAndDisconnectUi() {
        hostStatusBanner.setOnClickListener { v ->
            if (activeStatusBannerType == "DISPLAY_WAKING") {
                performHapticTap(v)
                callbacks.onSendMouseWakeNudge()
                callbacks.onRequestIdr(true)
                Toast.makeText(activity, "已发送唤醒信号", Toast.LENGTH_SHORT).show()
            } else {
                hideHostStatusBanner()
            }
        }
        btnOverlayReconnect.setOnClickListener { v ->
            performHapticTap(v)
            dismissDialogs()
            showDisconnectOverlay(
                title = "正在立即重连...",
                reason = "正在尝试建立连接...",
                canRetry = false,
            )
            callbacks.onReconnectNow()
        }
        btnOverlayRescan.setOnClickListener { v ->
            performHapticTap(v)
            callbacks.onUserDisconnect()
        }
        btnOverlayEditPin.setOnClickListener { v ->
            performHapticTap(v)
            showEditPinDialog(currentPin = "", fromAuthError = false, message = null)
        }
        btnOverlayBack.setOnClickListener { v ->
            performHapticTap(v)
            callbacks.onUserDisconnect()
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
        val marginPx = 12f * activity.resources.displayMetrics.density
        floatingBall.translationX = (parentW - floatingBall.width - marginPx).coerceAtLeast(marginPx)
        floatingBall.translationY = ((parentH - floatingBall.height) * 0.42f).coerceAtLeast(marginPx)
    }

    private fun wireFloatingBall() {
        var downRawX = 0f
        var downRawY = 0f
        var startTx = 0f
        var startTy = 0f
        var dragged = false
        val touchSlopPx = 10f * activity.resources.displayMetrics.density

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
                        val marginPx = 10f * activity.resources.displayMetrics.density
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
        rootView.findViewById<TextView>(R.id.handle_mouse_bar).setOnTouchListener { _, ev ->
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
                    inputBridge.touchHandler.setVirtualLeftPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmLeft.setTextColor(Color.parseColor("#F8FAFC"))
                    inputBridge.touchHandler.setVirtualLeftPressed(false)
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
                    inputBridge.touchHandler.setVirtualRightPressed(true)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    btnVmRight.setTextColor(Color.parseColor("#F8FAFC"))
                    inputBridge.touchHandler.setVirtualRightPressed(false)
                    wakeFloatingMouseBar()
                    true
                }
                else -> false
            }
        }

        var scrollLastY = 0f
        rootView.findViewById<Button>(R.id.btn_vm_scroll).setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    scrollLastY = ev.rawY
                    wakeFloatingMouseBar()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = ev.rawY - scrollLastY
                    if (abs(dy) >= 6f) {
                        val wheel = inputBridge.touchHandler.computeWheelDelta(dy, baseScale = 3.2f)
                        if (wheel != 0) inputBridge.touchHandler.sendWheel(wheel)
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
            inputBridge.touchHandler.toggleDragLock()
            inputBridge.syncCursorOverlay()
            updateDragLockVisual(inputBridge.touchHandler.dragLocked)
        }

        btnVmKeyboard.setOnClickListener { v ->
            wakeFloatingMouseBar()
            performHapticTap(v)
            inputBridge.openSoftKeyboard()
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
        rootView.findViewById<TextView>(R.id.handle_quick_hotkey_bar).setOnTouchListener { _, ev ->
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
            inputBridge.openSoftKeyboard()
        }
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
        val cur = callbacks.getSettings()
        suppressDrawerSwitchEvents = true
        switchCtrlMouseBar.isChecked = cur.showFloatingMouseBar
        switchCtrlAutoFollow.isChecked = cur.cursorAutoFollowZoom
        switchCtrlHaptic.isChecked = cur.hapticEnabled
        switchHotkeyQuickBar.isChecked = cur.showQuickHotkeyBar
        suppressDrawerSwitchEvents = false

        val muted = callbacks.isAudioMuted()
        btnDrawerAudio.text = if (muted) "声音: 静音" else "声音: 开启"
        btnDrawerAudio.setTextColor(Color.parseColor(if (muted) "#FBBF24" else "#34D399"))
        updateModeUi()
        updateZoomPillsUi(inputBridge.touchHandler.viewport.zoomScale)
        settingsBinder.bind(cur)
        refreshResetDecoderCacheLabel()
        selectDrawerTab(activeTabIndex)
    }

    private fun wireDrawer() {
        drawerScrim.setOnClickListener { closeDrawer() }
        rootView.findViewById<View>(R.id.btn_drawer_close).setOnClickListener { closeDrawer() }

        tabBtnControl.setOnClickListener { selectDrawerTab(0) }
        tabBtnHotkeys.setOnClickListener { selectDrawerTab(1) }
        tabBtnSettings.setOnClickListener { selectDrawerTab(2) }

        val selectTouchMode: (TouchInputHandler.Mode) -> Unit = { mode ->
            inputBridge.touchHandler.mode = mode
            val updated = settingsStore.update { it.copy(touchMode = mode.name) }
            callbacks.onLocalSettingsUpdated(updated)
            updateModeUi()
            inputBridge.syncCursorOverlay()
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
                inputBridge.selectZoomPreset(zoom)
            }
        }

        switchCtrlMouseBar.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            val updated = settingsStore.update { it.copy(showFloatingMouseBar = checked) }
            callbacks.onLocalSettingsUpdated(updated)
            updateModeUi()
            settingsBinder.bind(updated)
        }
        switchCtrlAutoFollow.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            val updated = settingsStore.update { it.copy(cursorAutoFollowZoom = checked) }
            callbacks.onLocalSettingsUpdated(updated)
            settingsBinder.bind(updated)
        }
        switchCtrlHaptic.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            val updated = settingsStore.update { it.copy(hapticEnabled = checked) }
            callbacks.onLocalSettingsUpdated(updated)
            settingsBinder.bind(updated)
        }

        rootView.findViewById<View>(R.id.btn_drawer_keyboard).setOnClickListener {
            closeDrawer()
            inputBridge.openSoftKeyboard()
        }
        rootView.findViewById<View>(R.id.btn_drawer_clipboard).setOnClickListener {
            closeDrawer()
            showClipboardDialog()
        }
        rootView.findViewById<View>(R.id.btn_drawer_display).setOnClickListener {
            showDisplayDialog()
        }
        btnDrawerAudio.setOnClickListener { v ->
            performHapticTap(v)
            val muted = callbacks.onToggleAudioMute()
            btnDrawerAudio.text = if (muted) "声音: 静音" else "声音: 开启"
            btnDrawerAudio.setTextColor(Color.parseColor(if (muted) "#FBBF24" else "#34D399"))
        }
        rootView.findViewById<View>(R.id.btn_drawer_send_file).setOnClickListener { v ->
            performHapticTap(v)
            closeDrawer()
            callbacks.onSendFileRequested()
        }
        rootView.findViewById<View>(R.id.btn_drawer_idr).setOnClickListener { v ->
            performHapticTap(v)
            callbacks.onRequestIdr(true)
            Toast.makeText(activity, "已请求刷新关键帧", Toast.LENGTH_SHORT).show()
        }
        rootView.findViewById<View>(R.id.btn_drawer_copy_diag).setOnClickListener { v ->
            performHapticTap(v)
            copyDiagnosticsToClipboard()
        }
        rootView.findViewById<View>(R.id.btn_drawer_disconnect).setOnClickListener {
            callbacks.onUserDisconnect()
        }
        settingsBinder.onResetDecoderCacheClicked = {
            callbacks.onResetDecoderCache()
            refreshResetDecoderCacheLabel()
        }

        for ((mod, btn) in modifierButtons) {
            btn.setOnClickListener { v ->
                performHapticTap(v)
                inputBridge.touchHandler.tapOneShotModifier(mod)
            }
            btn.setOnLongClickListener { v ->
                performHapticTap(v)
                inputBridge.touchHandler.longPressModifier(mod)
                true
            }
        }
        rootView.findViewById<View>(R.id.btn_mod_clear).setOnClickListener { v ->
            performHapticTap(v)
            inputBridge.touchHandler.clearStickyModifiers()
        }
        switchHotkeyQuickBar.setOnCheckedChangeListener { _, checked ->
            if (suppressDrawerSwitchEvents) return@setOnCheckedChangeListener
            val updated = settingsStore.update { it.copy(showQuickHotkeyBar = checked) }
            callbacks.onLocalSettingsUpdated(updated)
            updateQuickHotkeyBarVisibility()
            if (checked && hotkeyStore.pinned().isEmpty()) {
                Toast.makeText(activity, "当前暂无固定热键，长按快捷键可「固定到快捷栏」", Toast.LENGTH_SHORT).show()
            }
        }
        btnHotkeyAdd.setOnClickListener { v ->
            performHapticTap(v)
            showHotkeyEditor(existing = null)
        }
        btnHotkeyReset.setOnClickListener { v ->
            performHapticTap(v)
            AlertDialog.Builder(activity)
                .setTitle("恢复默认快捷键")
                .setMessage("将恢复所有默认快捷键与置顶配置，自定义快捷键将被移除，确认继续？")
                .setPositiveButton("恢复默认") { _, _ ->
                    hotkeyStore.resetDefaults()
                    refreshHotkeyViews()
                    Toast.makeText(activity, "已恢复默认快捷键", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("取消", null)
                .show()
                .window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
        }

        rootView.findViewById<MaterialButton>(R.id.btn_apply_stream_settings).setOnClickListener { v ->
            performHapticTap(v)
            val cur = callbacks.getSettings()
            val saved = settingsStore.save(
                settingsBinder.readSettings().copy(
                    touchMode = inputBridge.touchHandler.mode.name,
                    showQuickHotkeyBar = cur.showQuickHotkeyBar,
                    imeSyncMode = cur.imeSyncMode,
                )
            )
            callbacks.onApplyStreamSettings(saved)
            closeDrawer()
        }
    }

    private fun showHotkeyActionsMenu(hotkey: CustomHotkey) {
        val pinLabel = if (hotkey.pinnedToBar) "取消固定到快捷栏" else "固定到快捷栏"
        val items = arrayOf("编辑快捷键", pinLabel, "向前/上移动", "向后/下移动", "删除快捷键")
        AlertDialog.Builder(activity)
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
        val dp = { v: Int -> (v * activity.resources.displayMetrics.density).toInt() }
        return TextView(activity).apply {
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
                inputBridge.executeCustomHotkey(hotkey)
            }
            setOnLongClickListener { v ->
                if (wakeQuickBar) wakeQuickHotkeyBar()
                performHapticTap(v)
                showHotkeyActionsMenu(hotkey)
                true
            }
        }
    }

    fun refreshHotkeyViews() {
        val allHotkeys = hotkeyStore.list()
        val pinned = allHotkeys.filter { it.pinnedToBar }
        val density = activity.resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        accessoryPinnedContainer.removeAllViews()
        quickHotkeyBarContainer.removeAllViews()
        for (hk in pinned) {
            accessoryPinnedContainer.addView(createPinnedBarChip(hk, wakeQuickBar = false))
            quickHotkeyBarContainer.addView(createPinnedBarChip(hk, wakeQuickBar = true))
        }
        updateQuickHotkeyBarVisibility()

        hotkeyDynamicContainer.removeAllViews()
        var idx = 0
        while (idx < allHotkeys.size) {
            val row = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { bottomMargin = dp(6) }
            }
            for (col in 0 until 2) {
                val hk = allHotkeys.getOrNull(idx + col)
                if (hk == null) {
                    val spacer = View(activity).apply {
                        layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                            if (col == 0) marginEnd = dp(6)
                        }
                    }
                    row.addView(spacer)
                } else {
                    val itemBox = LinearLayout(activity).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        setBackgroundResource(if (hk.pinnedToBar) R.drawable.bg_card_selected else R.drawable.bg_chip_idle)
                        setPadding(dp(8), dp(0), dp(4), dp(0))
                        layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply {
                            if (col == 0) marginEnd = dp(6)
                        }
                        setOnClickListener { v ->
                            performHapticTap(v)
                            inputBridge.executeCustomHotkey(hk)
                        }
                        setOnLongClickListener { v ->
                            performHapticTap(v)
                            showHotkeyActionsMenu(hk)
                            true
                        }
                    }
                    val labelView = TextView(activity).apply {
                        text = if (hk.pinnedToBar) "★ ${hk.label}" else hk.label
                        setTextColor(Color.parseColor(if (hk.pinnedToBar) "#38BDF8" else "#F8FAFC"))
                        textSize = if (hk.label.length >= 11) 11f else 12f
                        maxLines = 1
                        ellipsize = TextUtils.TruncateAt.END
                        layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                    }
                    val moreBtn = TextView(activity).apply {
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

    private fun showDisplayDialog() {
        val displays = callbacks.getDisplays()
        if (displays.isEmpty()) {
            Toast.makeText(activity, "当前主机仅有一个可用显示器", Toast.LENGTH_SHORT).show()
            return
        }
        val labels = displays.map {
            if (it.hz > 0) "${it.name} (${it.width}x${it.height} @ ${it.hz}Hz)"
            else "${it.name} (${it.width}x${it.height})"
        }.toTypedArray()
        AlertDialog.Builder(activity)
            .setTitle("切换远控屏幕")
            .setItems(labels) { _, idx ->
                callbacks.onSelectDisplay(displays[idx].id)
                closeDrawer()
            }
            .show()
    }

    private fun showClipboardDialog() {
        AlertDialog.Builder(activity)
            .setTitle("剪贴板同步")
            .setItems(arrayOf("从电脑读取剪贴板到手机", "把手机剪贴板发送到电脑")) { _, which ->
                if (which == 0) {
                    callbacks.onRequestClipboard()
                } else {
                    val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    val txt = cm.primaryClip?.getItemAt(0)?.coerceToText(activity)?.toString().orEmpty()
                    if (txt.isEmpty()) {
                        Toast.makeText(activity, "手机剪贴板为空", Toast.LENGTH_SHORT).show()
                    } else {
                        callbacks.onPushClipboard(txt)
                        Toast.makeText(activity, "已发送到电脑 (${txt.length} 字符)", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .show()
    }
}
