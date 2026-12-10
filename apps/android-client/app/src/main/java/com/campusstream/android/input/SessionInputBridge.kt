package com.campusstream.android.input

import android.content.Context
import android.graphics.Color
import android.graphics.Matrix
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.campusstream.android.R
import com.campusstream.android.input.TouchInputHandler.ModifierState
import com.campusstream.android.input.TouchInputHandler.StickyModifier
import com.campusstream.android.storage.CustomHotkey
import com.campusstream.android.storage.StreamSettings
import com.campusstream.android.ui.RemoteImeView
import com.campusstream.android.ui.VirtualCursorOverlayView
import kotlin.math.roundToInt

/**
 * Coordinates touch input, viewport pan/zoom transforms, virtual cursor overlay,
 * live/draft IME synchronization, sticky/one-shot modifiers, and hardware key dispatch.
 */
class SessionInputBridge(
    private val context: Context,
    rootView: View,
    private val surfaceView: SurfaceView,
    private val textureView: TextureView,
    private val callbacks: Callbacks,
) {
    interface Callbacks {
        fun getSettings(): StreamSettings
        fun updateImeSyncMode(nextMode: String): StreamSettings
        fun isDrawerOpen(): Boolean
        fun isModalShowing(): Boolean
        fun onSendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int)
        fun onSendMouseAbs(xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int, wheelX: Int) {
            onSendMouseAbs(xNorm, yNorm, buttons, wheelY)
        }
        fun onSendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int)
        fun onSendMouseRel(dx: Int, dy: Int, buttons: Int, wheelY: Int, wheelX: Int) {
            onSendMouseRel(dx, dy, buttons, wheelY)
        }
        fun onSendKey(scancode: Int, vk: Int, extended: Boolean, down: Boolean)
        fun onSendTextUtf8(text: String)
        fun onPerformHapticTap(view: View)
        fun onModifiersStateUpdated(states: Map<StickyModifier, ModifierState>)
        fun onCursorUiSync(dragLocked: Boolean)
        fun onZoomScaleChanged(zoomScale: Float)
        fun onKeyboardVisibilityChanged(open: Boolean)
        fun onAddHotkeyRequested()
        fun onCloseDrawerIfOpen()
        fun onRestoreSystemBars()
        fun isTextureRendererActive(): Boolean = getSettings().rendererMode == "texture"
        fun onPhysicalPointerActiveChanged(active: Boolean) {}
        fun onToggleDrawerRequested() {}
        fun onPointerCaptureStateChanged(captured: Boolean) {}
    }

    private val rootContainer: FrameLayout = rootView.findViewById(R.id.session_root)
    private val videoContainer: FrameLayout = rootView.findViewById(R.id.video_container)
    private val cursorOverlay: VirtualCursorOverlayView = rootView.findViewById(R.id.virtual_cursor_overlay)
    private val remoteImeView: RemoteImeView = rootView.findViewById(R.id.remote_ime_view)
    private val keyboardAccessoryBar: LinearLayout = rootView.findViewById(R.id.keyboard_accessory_bar)
    private val btnKbModeToggle: TextView = rootView.findViewById(R.id.btn_kb_mode_toggle)
    private val txtImeComposingPreview: TextView = rootView.findViewById(R.id.txt_ime_composing_preview)
    private val accessoryModifierButtons: Map<StickyModifier, TextView> = mapOf(
        StickyModifier.CTRL to rootView.findViewById(R.id.btn_acc_ctrl),
        StickyModifier.ALT to rootView.findViewById(R.id.btn_acc_alt),
        StickyModifier.SHIFT to rootView.findViewById(R.id.btn_acc_shift),
        StickyModifier.WIN to rootView.findViewById(R.id.btn_acc_win),
    )
    private val btnKbAddHotkey: TextView = rootView.findViewById(R.id.btn_kb_add_hotkey)
    private val btnKbHide: TextView = rootView.findViewById(R.id.btn_kb_hide)
    private val kbDraftRow: LinearLayout = rootView.findViewById(R.id.kb_draft_row)
    private val edtKbDraft: EditText = rootView.findViewById(R.id.edt_kb_draft)
    private val btnKbDraftSend: TextView = rootView.findViewById(R.id.btn_kb_draft_send)
    private val btnKbDraftSendEnter: TextView = rootView.findViewById(R.id.btn_kb_draft_send_enter)

    private val uiHandler = Handler(Looper.getMainLooper())
    var keyboardOpen: Boolean = false
        private set
    private var lastImeBottomPx: Int = 0
    private var destroyed: Boolean = false
    private val swallowedShortcutKeyCodes = HashSet<Int>()

    val physicalKeyState: PhysicalKeyState = PhysicalKeyState { sc, vk, ext, down ->
        callbacks.onSendKey(sc, vk, ext, down)
    }

    val touchHandler: TouchInputHandler = TouchInputHandler(
        onMouseAbs = { xn, yn, btn, wheel -> callbacks.onSendMouseAbs(xn, yn, btn, wheel, 0) },
        onMouseRel = { dx, dy, btn, wheel -> callbacks.onSendMouseRel(dx, dy, btn, wheel, 0) },
        onViewportChanged = { applyViewportTransform() },
        onCursorChanged = { xn, yn, _ ->
            if (callbacks.getSettings().cursorAutoFollowZoom &&
                touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE &&
                touchHandler.viewport.panToKeepPointVisible(xn, yn)
            ) {
                applyViewportTransform()
            } else {
                syncCursorOverlay()
            }
        },
        onCursorClick = { isRight -> cursorOverlay.triggerClickPulse(isRight) },
        onKeyEvent = { sc, vk, ext, down -> callbacks.onSendKey(sc, vk, ext, down) },
        onModifiersChanged = { handleModifiersChanged() },
    )

    val physicalPointerController: PhysicalPointerController = PhysicalPointerController(
        viewport = touchHandler.viewport,
        onMouseAbs = { xn, yn, btn, wy, wx -> callbacks.onSendMouseAbs(xn, yn, btn, wy, wx) },
        onMouseRel = { dx, dy, btn, wy, wx -> callbacks.onSendMouseRel(dx, dy, btn, wy, wx) },
        onPhysicalPointerActiveChanged = { active -> handlePhysicalPointerActiveChanged(active) },
        onPointerCaptureStateChanged = { captured -> callbacks.onPointerCaptureStateChanged(captured) },
    )

    val isPhysicalPointerActive: Boolean
        get() = physicalPointerController.isPhysicalPointerActive

    val isPointerCaptured: Boolean
        get() = physicalPointerController.isPointerCaptured

    val imeSyncEngine: ImeSyncEngine = ImeSyncEngine(
        sendKey = { sc, vk, ext, down -> callbacks.onSendKey(sc, vk, ext, down) },
        sendKeyCombo = { keys -> touchHandler.sendKeyComboRespectingModifiers(keys) },
        sendTextUtf8 = { text -> callbacks.onSendTextUtf8(text) },
        getActiveModifiers = { touchHandler.activeModifierKeySpecs() },
        clearOneShotModifiers = { touchHandler.consumeOneShotModifiers() },
        onComposingChanged = { composing ->
            uiHandler.post { updateComposingPreviewUi(composing) }
        },
    )

    private val lockedModifierKeepaliveRunnable = object : Runnable {
        override fun run() {
            if (destroyed) return
            val hasLocked = StickyModifier.entries.any {
                touchHandler.getModifierState(it) == ModifierState.LOCKED
            }
            if (hasLocked) {
                touchHandler.reassertStickyModifiers()
                uiHandler.postDelayed(this, 600L)
            }
        }
    }

    init {
        remoteImeView.bindEngine(imeSyncEngine)
    }

    fun wire() {
        wireVideoContainer()
        wireImeAndAccessoryBar()
    }

    fun applySettings(settings: StreamSettings) {
        touchHandler.mode = settings.resolvedTouchMode()
        touchHandler.mouseSensitivity = settings.mouseSensitivity
        touchHandler.scrollSensitivity = settings.scrollSensitivity
        physicalPointerController.mouseSensitivity = settings.mouseSensitivity
        physicalPointerController.scrollSensitivity = settings.scrollSensitivity
        updateKeyboardModeUi()
        syncCursorOverlay()
    }

    fun setVideoSize(width: Int, height: Int) {
        touchHandler.viewport.setVideoSize(width, height)
        applyViewportTransform()
    }

    fun selectZoomPreset(zoom: Float) {
        val vp = touchHandler.viewport
        if (zoom <= 1.01f) {
            vp.reset()
        } else {
            val (fx, fy) = if (touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE) {
                vp.mapNormToView(touchHandler.cursorXNorm, touchHandler.cursorYNorm)
            } else {
                (vp.viewWidth / 2f) to (vp.viewHeight / 2f)
            }
            vp.setZoomAroundPoint(zoom, fx, fy)
        }
        applyViewportTransform()
    }

    fun applyViewportTransform() {
        val vp = touchHandler.viewport
        if (!callbacks.isTextureRendererActive()) {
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
        callbacks.onZoomScaleChanged(vp.zoomScale)
    }

    fun syncCursorOverlay() {
        val visible = touchHandler.mode == TouchInputHandler.Mode.VIRTUAL_MOUSE &&
            !physicalPointerController.isPhysicalPointerActive
        if (!visible) {
            cursorOverlay.updateCursor(-100f, -100f, false, false)
            callbacks.onCursorUiSync(false)
            return
        }
        val (vx, vy) = touchHandler.viewport.mapNormToView(
            touchHandler.cursorXNorm,
            touchHandler.cursorYNorm,
        )
        val held = touchHandler.virtualLeftPressed || touchHandler.dragLocked
        cursorOverlay.updateCursor(vx, vy, true, held)
        callbacks.onCursorUiSync(touchHandler.dragLocked)
    }

    fun executeCustomHotkey(hotkey: CustomHotkey) {
        val keys = hotkey.toTripleList()
        if (keys.size == 1) {
            val k = keys[0]
            touchHandler.tapKeyRespectingModifiers(k.first, k.second, k.third)
        } else if (keys.size > 1) {
            touchHandler.sendKeyComboRespectingModifiers(keys)
        }
    }

    fun openSoftKeyboard() {
        callbacks.onCloseDrawerIfOpen()
        keyboardOpen = true
        updateKeyboardModeUi()
        if (callbacks.getSettings().imeSyncMode == "draft") {
            edtKbDraft.requestFocus()
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
            edtKbDraft.post {
                imm.showSoftInput(edtKbDraft, InputMethodManager.SHOW_IMPLICIT)
            }
        } else {
            remoteImeView.showKeyboard()
        }
    }

    fun closeSoftKeyboard(currentFocus: View?) {
        imeSyncEngine.onFinishComposingText()
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        val token = currentFocus?.windowToken ?: remoteImeView.windowToken ?: rootContainer.windowToken
        imm.hideSoftInputFromWindow(token, 0)
        remoteImeView.clearFocus()
        edtKbDraft.clearFocus()
        applyImeInsetsState(false, 0)
    }

    fun handleModifiersChanged() {
        val states = StickyModifier.entries.associateWith { touchHandler.getModifierState(it) }
        applyModifierStatesToButtons(accessoryModifierButtons, states)
        callbacks.onModifiersStateUpdated(states)

        val anyLocked = states.values.any { it == ModifierState.LOCKED }
        uiHandler.removeCallbacks(lockedModifierKeepaliveRunnable)
        if (anyLocked && !destroyed) {
            uiHandler.postDelayed(lockedModifierKeepaliveRunnable, 600L)
        }
    }

    fun dispatchGenericMotionEvent(event: MotionEvent): Boolean {
        if (callbacks.isDrawerOpen() || callbacks.isModalShowing()) {
            PhysicalPointerController.applyCursorIcon(videoContainer, hideSystemCursor = false)
            return false
        }
        return physicalPointerController.onGenericMotionEvent(event)
    }

    fun onWindowFocusChanged(hasFocus: Boolean) {
        if (!hasFocus) {
            imeSyncEngine.onFinishComposingText()
            releaseAllPhysicalInput()
            PhysicalPointerController.applyCursorIcon(videoContainer, hideSystemCursor = false)
        } else {
            refreshPhysicalCursorIcon()
        }
    }

    fun onPointerCaptureChanged(hasCapture: Boolean) {
        physicalPointerController.onPointerCaptureChanged(hasCapture)
    }

    fun togglePointerCapture(): Boolean = physicalPointerController.togglePointerCapture()

    fun onDrawerOrModalStateChanged() {
        if (callbacks.isDrawerOpen() || callbacks.isModalShowing()) {
            physicalKeyState.releaseAllHeldKeys()
            physicalPointerController.releasePointerCapture()
        }
        refreshPhysicalCursorIcon()
    }

    fun releaseAllPhysicalInput(maskModifierRelease: Boolean = false) {
        swallowedShortcutKeyCodes.clear()
        physicalKeyState.releaseAllHeldKeys(maskModifierRelease = maskModifierRelease)
        physicalPointerController.releaseHeldButtonsAndCapture()
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
    }

    private fun handlePhysicalPointerActiveChanged(active: Boolean) {
        refreshPhysicalCursorIcon()
        syncCursorOverlay()
        callbacks.onPhysicalPointerActiveChanged(active)
    }

    private fun refreshPhysicalCursorIcon() {
        val hideLocalCursor = physicalPointerController.isPhysicalPointerActive &&
            !callbacks.isDrawerOpen() &&
            !callbacks.isModalShowing()
        PhysicalPointerController.applyCursorIcon(videoContainer, hideLocalCursor)
    }

    fun dispatchHardwareKeyEvent(event: KeyEvent, currentFocus: View?): Boolean? {
        val code = event.keyCode
        val inDraftInput = currentFocus === edtKbDraft

        if (event.action == KeyEvent.ACTION_UP && swallowedShortcutKeyCodes.remove(code)) {
            return true
        }

        // Local-only chords (Ctrl+Alt+Shift+P/Q/K): never forwarded to Windows host.
        if (!inDraftInput && event.deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD) {
            val shortcut = AndroidKeyMapper.matchLocalShortcut(code, event.metaState)
            if (shortcut != null) {
                when (event.action) {
                    KeyEvent.ACTION_DOWN -> {
                        swallowedShortcutKeyCodes.add(code)
                        if (event.repeatCount == 0) {
                            when (shortcut) {
                                LocalShortcut.TOGGLE_POINTER_CAPTURE -> {
                                    physicalKeyState.releaseAllHeldKeys(maskModifierRelease = true)
                                    physicalPointerController.togglePointerCapture()
                                }
                                LocalShortcut.RELEASE_ALL_INPUT -> {
                                    releaseAllPhysicalInput(maskModifierRelease = true)
                                }
                                LocalShortcut.TOGGLE_DRAWER -> {
                                    physicalKeyState.releaseAllHeldKeys(maskModifierRelease = true)
                                    physicalPointerController.releasePointerCapture()
                                    callbacks.onToggleDrawerRequested()
                                }
                            }
                        }
                    }
                    KeyEvent.ACTION_UP -> {
                        swallowedShortcutKeyCodes.remove(code)
                    }
                }
                return true
            }
        }

        // KEYCODE_BACK disambiguation: mouse right-click/back -> consume silently;
        // hardware keyboard Esc/Back -> Win32 ESC; system nav -> let Activity handle exit.
        if (code == KeyEvent.KEYCODE_BACK) {
            return when (AndroidKeyMapper.classifyBackKey(event)) {
                BackKeyAction.CONSUME_SILENTLY -> true
                BackKeyAction.MAP_TO_ESCAPE -> {
                    if (callbacks.isDrawerOpen() || callbacks.isModalShowing() || inDraftInput) {
                        null
                    } else {
                        when (event.action) {
                            KeyEvent.ACTION_DOWN -> {
                                physicalKeyState.onKeyDown(Win32KeyCatalog.ESC, event.repeatCount, event.metaState)
                                true
                            }
                            KeyEvent.ACTION_UP -> {
                                physicalKeyState.onKeyUp(Win32KeyCatalog.ESC, event.metaState)
                                true
                            }
                            else -> true
                        }
                    }
                }
                BackKeyAction.SYSTEM_NAV -> null
            }
        }

        val isLocalSystemKey = code == KeyEvent.KEYCODE_VOLUME_UP ||
            code == KeyEvent.KEYCODE_VOLUME_DOWN ||
            code == KeyEvent.KEYCODE_VOLUME_MUTE ||
            code == KeyEvent.KEYCODE_POWER ||
            code == KeyEvent.KEYCODE_HEADSETHOOK
        if (!isLocalSystemKey && !callbacks.isDrawerOpen() && !callbacks.isModalShowing() && !inDraftInput &&
            event.deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD
        ) {
            val spec = AndroidKeyMapper.mapKeyEvent(event)
            if (spec != null) {
                when (event.action) {
                    KeyEvent.ACTION_DOWN -> {
                        physicalKeyState.onKeyDown(spec, event.repeatCount, event.metaState)
                        return true
                    }
                    KeyEvent.ACTION_UP -> {
                        physicalKeyState.onKeyUp(spec, event.metaState)
                        return true
                    }
                }
            }
        }
        return null
    }

    fun onPause() {
        imeSyncEngine.onFinishComposingText()
        releaseAllPhysicalInput()
    }

    fun onDestroy() {
        destroyed = true
        uiHandler.removeCallbacksAndMessages(null)
        swallowedShortcutKeyCodes.clear()
        physicalKeyState.releaseAllHeldKeys()
        physicalPointerController.destroy()
        touchHandler.clearStickyModifiers()
        touchHandler.releaseAllVirtualButtons()
    }

    private fun wireVideoContainer() {
        physicalPointerController.attachToView(context, videoContainer)
        videoContainer.setOnTouchListener { _, ev ->
            if (callbacks.isDrawerOpen() || callbacks.isModalShowing()) return@setOnTouchListener false
            if (physicalPointerController.onMouseTouchEvent(ev)) return@setOnTouchListener true
            touchHandler.onTouchEvent(ev)
        }
        videoContainer.setOnGenericMotionListener { _, ev ->
            dispatchGenericMotionEvent(ev)
        }
        videoContainer.addOnLayoutChangeListener { _, l, t, r, b, _, _, _, _ ->
            val w = (r - l).coerceAtLeast(1)
            val h = (b - t).coerceAtLeast(1)
            touchHandler.viewport.setViewSize(w, h)
            applyViewportTransform()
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
                callbacks.onPerformHapticTap(v)
                touchHandler.tapOneShotModifier(mod)
            }
            btn.setOnLongClickListener { v ->
                callbacks.onPerformHapticTap(v)
                touchHandler.longPressModifier(mod)
                true
            }
        }

        btnKbModeToggle.setOnClickListener { v ->
            callbacks.onPerformHapticTap(v)
            val nextMode = if (callbacks.getSettings().imeSyncMode == "draft") "live" else "draft"
            callbacks.updateImeSyncMode(nextMode)
            imeSyncEngine.onFinishComposingText()
            updateKeyboardModeUi()
            if (nextMode == "draft") {
                edtKbDraft.requestFocus()
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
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
            callbacks.onPerformHapticTap(v)
            callbacks.onAddHotkeyRequested()
        }

        btnKbHide.setOnClickListener { v ->
            callbacks.onPerformHapticTap(v)
            closeSoftKeyboard(null)
        }

        btnKbDraftSend.setOnClickListener { v ->
            callbacks.onPerformHapticTap(v)
            flushDraftInput(pressEnter = false)
        }
        btnKbDraftSendEnter.setOnClickListener { v ->
            callbacks.onPerformHapticTap(v)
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
            callbacks.onKeyboardVisibilityChanged(true)

            val density = context.resources.displayMetrics.density
            val barH = keyboardAccessoryBar.height.takeIf { it > 0 }
                ?: ((if (callbacks.getSettings().imeSyncMode == "draft") 94f else 48f) * density).roundToInt()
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
                callbacks.onKeyboardVisibilityChanged(false)
                callbacks.onRestoreSystemBars()
            }
        }
    }

    fun updateKeyboardModeUi() {
        val isDraft = callbacks.getSettings().imeSyncMode == "draft"
        btnKbModeToggle.text = if (isDraft) "草稿" else "实时"
        btnKbModeToggle.setBackgroundResource(if (isDraft) R.drawable.bg_chip_locked else R.drawable.bg_chip_active)
        btnKbModeToggle.setTextColor(Color.parseColor(if (isDraft) "#FDE68A" else "#38BDF8"))
        kbDraftRow.visibility = if (isDraft) View.VISIBLE else View.GONE
        updateComposingPreviewUi(if (isDraft) "" else imeSyncEngine.composingText)
    }

    private fun updateComposingPreviewUi(composing: String) {
        if (composing.isBlank() || callbacks.getSettings().imeSyncMode == "draft") {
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

    companion object {
        fun applyModifierStatesToButtons(
            map: Map<StickyModifier, TextView>,
            states: Map<StickyModifier, ModifierState>,
        ) {
            for ((mod, btn) in map) {
                when (states[mod] ?: ModifierState.OFF) {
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
                        btn.text = "${mod.label}🔒"
                        btn.setBackgroundResource(R.drawable.bg_chip_locked)
                        btn.setTextColor(Color.parseColor("#FDE68A"))
                    }
                }
            }
        }
    }
}
