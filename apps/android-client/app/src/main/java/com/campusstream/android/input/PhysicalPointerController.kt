package com.campusstream.android.input

import android.content.Context
import android.hardware.input.InputManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.PointerIcon
import android.view.View
import kotlin.math.sign

/**
 * Handles physical mouse & trackpad input on Android/HarmonyOS tablets:
 * - Hover movement (`ACTION_HOVER_MOVE` / `ACTION_HOVER_ENTER`) mapped through [ViewportTransform]
 * - 5-button wire mask (`buttonState & 0x1F`: L=1, R=2, M=4, X1=8, X2=16) via
 *   `ACTION_BUTTON_PRESS` / `ACTION_BUTTON_RELEASE` and `TOOL_TYPE_MOUSE` touch pre-filter
 * - Vertical & horizontal scroll (`AXIS_VSCROLL` / `AXIS_HSCROLL`) with fractional 120-unit accumulator
 * - API 26+ `requestPointerCapture` relative mode with graceful fallback if denied by container
 * - `PointerIcon.TYPE_NULL` helper to hide duplicate local cursor while physical pointer is active
 * - `InputManager.InputDeviceListener` + 10-second idle timer driving [onPhysicalPointerActiveChanged]
 */
class PhysicalPointerController(
    private val viewport: ViewportTransform,
    private val onMouseAbs: (xNorm: Float, yNorm: Float, buttons: Int, wheelY: Int, wheelX: Int) -> Unit,
    private val onMouseRel: (dx: Int, dy: Int, buttons: Int, wheelY: Int, wheelX: Int) -> Unit,
    private val onPhysicalPointerActiveChanged: (active: Boolean) -> Unit = {},
    private val onPointerCaptureStateChanged: (captured: Boolean) -> Unit = {},
    private val nowMsProvider: () -> Long = { SystemClock.uptimeMillis() },
    private val scheduleRunnable: ((Runnable, Long) -> Unit)? = null,
    private val cancelRunnable: ((Runnable) -> Unit)? = null,
) {
    companion object {
        /** Exact 5-button wire mask: L(1) | R(2) | M(4) | X1/Back(8) | X2/Forward(16). */
        const val BUTTON_MASK_5 = 0x1F
        const val WHEEL_UNITS_PER_NOTCH = 120f
        const val IDLE_TIMEOUT_MS = 10_000L
        private const val CAPTURE_VERIFY_DELAY_MS = 300L

        /**
         * Applies or clears `PointerIcon.TYPE_NULL` on [targetView] safely.
         */
        fun applyCursorIcon(targetView: View, hideSystemCursor: Boolean) {
            try {
                val iconType = if (hideSystemCursor) PointerIcon.TYPE_NULL else PointerIcon.TYPE_DEFAULT
                targetView.pointerIcon = PointerIcon.getSystemIcon(targetView.context, iconType)
            } catch (_: Throwable) {
                // Defensive no-op on container ROMs where system PointerIcon lookup may fail.
            }
        }

        fun isPhysicalMouseSource(source: Int): Boolean =
            (source and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE ||
                (source and InputDevice.SOURCE_MOUSE_RELATIVE) == InputDevice.SOURCE_MOUSE_RELATIVE

        fun isPhysicalMouseTouch(toolType: Int, source: Int): Boolean {
            if (toolType == MotionEvent.TOOL_TYPE_MOUSE) return true
            val isMouse = isPhysicalMouseSource(source)
            val isTouchscreen = (source and InputDevice.SOURCE_TOUCHSCREEN) == InputDevice.SOURCE_TOUCHSCREEN
            return isMouse && !isTouchscreen
        }

        fun maskButtons(buttonState: Int): Int = buttonState and BUTTON_MASK_5
    }

    var mouseSensitivity: Float = 1.0f
        set(value) {
            field = value.coerceIn(0.5f, 2.5f)
        }

    var scrollSensitivity: Float = 1.0f
        set(value) {
            field = value.coerceIn(0.5f, 2.5f)
        }

    var isPhysicalPointerActive: Boolean = false
        private set

    var isPointerCaptured: Boolean = false
        private set

    var hasConnectedMouseDevice: Boolean = false
        private set

    var lastCursorXNorm: Float = 0.5f
        private set

    var lastCursorYNorm: Float = 0.5f
        private set

    var lastButtonMask: Int = 0
        private set

    private var syntheticPrimaryButtonActive: Boolean = false
    private var wheelYAccum: Float = 0f
    private var wheelXAccum: Float = 0f
    private var relXAccum: Float = 0f
    private var relYAccum: Float = 0f
    private var lastActivityMs: Long = 0L
    private var destroyed: Boolean = false

    private var attachedView: View? = null
    private var inputManager: InputManager? = null
    private var mainHandler: Handler? = null
    private var deviceListenerRegistered: Boolean = false

    private val idleTimeoutRunnable = Runnable { checkIdleTimeout() }

    private val captureVerifyRunnable = Runnable {
        val view = attachedView ?: return@Runnable
        val actuallyCaptured = try {
            view.hasPointerCapture()
        } catch (_: Throwable) {
            false
        }
        if (!actuallyCaptured && isPointerCaptured) {
            setPointerCaptureState(false)
        } else if (!actuallyCaptured) {
            // Container silently denied requestPointerCapture; stay cleanly in absolute mode.
            onPointerCaptureStateChanged(false)
        }
    }

    private val inputDeviceListener = object : InputManager.InputDeviceListener {
        override fun onInputDeviceAdded(deviceId: Int) {
            refreshConnectedMouseDevices()
        }

        override fun onInputDeviceRemoved(deviceId: Int) {
            val hadMouse = hasConnectedMouseDevice
            refreshConnectedMouseDevices()
            if (hadMouse && !hasConnectedMouseDevice) {
                releaseHeldButtonsAndCapture()
                setPhysicalPointerActive(false)
            }
        }

        override fun onInputDeviceChanged(deviceId: Int) {
            refreshConnectedMouseDevices()
        }
    }

    private fun postDelayed(runnable: Runnable, delayMs: Long) {
        if (destroyed) return
        val custom = scheduleRunnable
        if (custom != null) {
            custom(runnable, delayMs)
            return
        }
        val handler = mainHandler ?: Handler(Looper.getMainLooper()).also { mainHandler = it }
        handler.removeCallbacks(runnable)
        handler.postDelayed(runnable, delayMs)
    }

    private fun cancelDelayed(runnable: Runnable) {
        val custom = cancelRunnable
        if (custom != null) {
            custom(runnable)
            return
        }
        mainHandler?.removeCallbacks(runnable)
    }

    /**
     * Attaches pointer capture listener and registers [InputManager.InputDeviceListener].
     */
    fun attachToView(context: Context, videoContainer: View) {
        attachedView = videoContainer
        videoContainer.isFocusable = true
        videoContainer.isFocusableInTouchMode = true

        try {
            videoContainer.setOnCapturedPointerListener { _, event ->
                onCapturedPointerEvent(event)
            }
        } catch (_: Throwable) {
            // Safe fallback on ROMs lacking full pointer capture support.
        }

        if (!deviceListenerRegistered) {
            try {
                val im = context.getSystemService(Context.INPUT_SERVICE) as? InputManager
                if (im != null) {
                    inputManager = im
                    val handler = mainHandler ?: Handler(Looper.getMainLooper()).also { mainHandler = it }
                    im.registerInputDeviceListener(inputDeviceListener, handler)
                    deviceListenerRegistered = true
                    refreshConnectedMouseDevices()
                }
            } catch (_: Throwable) {
                // Ignore if InputManager listener cannot be registered.
            }
        }
    }

    fun refreshConnectedMouseDevices(): Boolean {
        val im = inputManager ?: return hasConnectedMouseDevice
        val found = try {
            im.inputDeviceIds.any { id ->
                val dev = im.getInputDevice(id) ?: return@any false
                !dev.isVirtual && isPhysicalMouseSource(dev.sources)
            }
        } catch (_: Throwable) {
            false
        }
        hasConnectedMouseDevice = found
        return found
    }

    /**
     * Handles `onGenericMotionEvent` from Activity or View (`ACTION_HOVER_MOVE`,
     * `ACTION_HOVER_ENTER`, `ACTION_SCROLL`, `ACTION_BUTTON_PRESS`, `ACTION_BUTTON_RELEASE`).
     */
    fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (destroyed) return false
        val toolType = if (event.pointerCount > 0) event.getToolType(0) else MotionEvent.TOOL_TYPE_UNKNOWN
        if (!isPhysicalMouseSource(event.source) && toolType != MotionEvent.TOOL_TYPE_MOUSE) {
            return false
        }

        return when (event.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER,
            MotionEvent.ACTION_HOVER_MOVE,
            -> handleHoverMove(event.x, event.y, event.buttonState)

            MotionEvent.ACTION_BUTTON_PRESS -> {
                val effective = (event.buttonState or event.actionButton) and BUTTON_MASK_5
                handleButtonChange(event.x, event.y, effective)
            }

            MotionEvent.ACTION_BUTTON_RELEASE -> {
                val effective = (event.buttonState and event.actionButton.inv()) and BUTTON_MASK_5
                handleButtonChange(event.x, event.y, effective)
            }

            MotionEvent.ACTION_SCROLL -> {
                val vScroll = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
                val hScroll = event.getAxisValue(MotionEvent.AXIS_HSCROLL)
                handleScroll(event.x, event.y, event.buttonState, vScroll, hScroll)
            }

            else -> false
        }
    }

    /**
     * Touch pre-filter for `videoContainer.setOnTouchListener`.
     * Intercepts `TOOL_TYPE_MOUSE` events (e.g. left-click drag) so physical mouse interactions
     * bypass touch gesture recognition and use exact 5-button wire state.
     */
    fun onMouseTouchEvent(event: MotionEvent): Boolean {
        if (destroyed || event.pointerCount <= 0) return false
        val toolType = event.getToolType(0)
        if (!isPhysicalMouseTouch(toolType, event.source)) {
            return false
        }
        if (isPointerCaptured) {
            return onCapturedPointerEvent(event)
        }
        return handleMouseTouch(event.actionMasked, event.x, event.y, event.buttonState)
    }

    /**
     * Handles relative pointer events while API 26+ pointer capture is active.
     */
    fun onCapturedPointerEvent(event: MotionEvent): Boolean {
        if (destroyed) return false
        val vScroll = if (event.actionMasked == MotionEvent.ACTION_SCROLL) {
            event.getAxisValue(MotionEvent.AXIS_VSCROLL)
        } else {
            0f
        }
        val hScroll = if (event.actionMasked == MotionEvent.ACTION_SCROLL) {
            event.getAxisValue(MotionEvent.AXIS_HSCROLL)
        } else {
            0f
        }
        val effectiveButtons = when (event.actionMasked) {
            MotionEvent.ACTION_BUTTON_PRESS -> (event.buttonState or event.actionButton) and BUTTON_MASK_5
            MotionEvent.ACTION_BUTTON_RELEASE -> (event.buttonState and event.actionButton.inv()) and BUTTON_MASK_5
            MotionEvent.ACTION_CANCEL -> 0
            else -> event.buttonState and BUTTON_MASK_5
        }
        return handleCapturedEvent(
            actionMasked = event.actionMasked,
            relX = event.x,
            relY = event.y,
            buttonMask = effectiveButtons,
            vScroll = vScroll,
            hScroll = hScroll,
        )
    }

    // --- Pure-Kotlin testable core handlers ---

    fun handleHoverMove(viewX: Float, viewY: Float, buttonState: Int): Boolean {
        markPointerActivity()
        syntheticPrimaryButtonActive = false
        val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
        val buttons = maskButtons(buttonState)
        lastCursorXNorm = xn
        lastCursorYNorm = yn
        lastButtonMask = buttons
        onMouseAbs(xn, yn, buttons, 0, 0)
        return true
    }

    fun handleButtonChange(viewX: Float, viewY: Float, buttonMask: Int): Boolean {
        markPointerActivity()
        syntheticPrimaryButtonActive = false
        val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
        val buttons = maskButtons(buttonMask)
        lastCursorXNorm = xn
        lastCursorYNorm = yn
        lastButtonMask = buttons
        onMouseAbs(xn, yn, buttons, 0, 0)
        return true
    }

    fun handleMouseTouch(actionMasked: Int, viewX: Float, viewY: Float, buttonState: Int): Boolean {
        markPointerActivity()
        val rawButtons = maskButtons(buttonState)
        return when (actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
                val buttons = if (rawButtons == 0) {
                    syntheticPrimaryButtonActive = true
                    MotionEvent.BUTTON_PRIMARY
                } else {
                    syntheticPrimaryButtonActive = false
                    rawButtons
                }
                lastCursorXNorm = xn
                lastCursorYNorm = yn
                lastButtonMask = buttons
                onMouseAbs(xn, yn, buttons, 0, 0)
                true
            }

            MotionEvent.ACTION_MOVE -> {
                val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
                val buttons = if (rawButtons != 0) {
                    syntheticPrimaryButtonActive = false
                    rawButtons
                } else if (syntheticPrimaryButtonActive) {
                    MotionEvent.BUTTON_PRIMARY
                } else {
                    0
                }
                lastCursorXNorm = xn
                lastCursorYNorm = yn
                lastButtonMask = buttons
                onMouseAbs(xn, yn, buttons, 0, 0)
                true
            }

            MotionEvent.ACTION_UP -> {
                syntheticPrimaryButtonActive = false
                val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
                lastCursorXNorm = xn
                lastCursorYNorm = yn
                lastButtonMask = rawButtons
                onMouseAbs(xn, yn, rawButtons, 0, 0)
                true
            }

            MotionEvent.ACTION_CANCEL -> {
                syntheticPrimaryButtonActive = false
                if (lastButtonMask != 0) {
                    lastButtonMask = 0
                    onMouseAbs(lastCursorXNorm, lastCursorYNorm, 0, 0, 0)
                }
                true
            }

            else -> true
        }
    }

    fun handleScroll(
        viewX: Float,
        viewY: Float,
        buttonState: Int,
        vScroll: Float,
        hScroll: Float,
    ): Boolean {
        markPointerActivity()
        val (wheelY, wheelX) = accumulateWheel(vScroll, hScroll)
        val buttons = maskButtons(buttonState)
        lastButtonMask = buttons
        if (isPointerCaptured) {
            if (wheelY != 0 || wheelX != 0) {
                onMouseRel(0, 0, buttons, wheelY, wheelX)
            }
            return true
        }
        val (xn, yn) = viewport.mapViewToNorm(viewX, viewY)
        lastCursorXNorm = xn
        lastCursorYNorm = yn
        if (wheelY != 0 || wheelX != 0) {
            onMouseAbs(xn, yn, buttons, wheelY, wheelX)
        }
        return true
    }

    fun handleCapturedEvent(
        actionMasked: Int,
        relX: Float,
        relY: Float,
        buttonMask: Int,
        vScroll: Float = 0f,
        hScroll: Float = 0f,
    ): Boolean {
        markPointerActivity()
        val buttons = maskButtons(buttonMask)
        return when (actionMasked) {
            MotionEvent.ACTION_MOVE,
            MotionEvent.ACTION_HOVER_MOVE,
            -> {
                relXAccum += relX * mouseSensitivity
                relYAccum += relY * mouseSensitivity
                val dx = relXAccum.toInt()
                val dy = relYAccum.toInt()
                relXAccum -= dx
                relYAccum -= dy
                val btnChanged = buttons != lastButtonMask
                lastButtonMask = buttons
                if (dx != 0 || dy != 0 || btnChanged) {
                    onMouseRel(dx, dy, buttons, 0, 0)
                }
                true
            }

            MotionEvent.ACTION_DOWN,
            MotionEvent.ACTION_UP,
            MotionEvent.ACTION_BUTTON_PRESS,
            MotionEvent.ACTION_BUTTON_RELEASE,
            -> {
                lastButtonMask = buttons
                onMouseRel(0, 0, buttons, 0, 0)
                true
            }

            MotionEvent.ACTION_SCROLL -> {
                val (wheelY, wheelX) = accumulateWheel(vScroll, hScroll)
                lastButtonMask = buttons
                if (wheelY != 0 || wheelX != 0) {
                    onMouseRel(0, 0, buttons, wheelY, wheelX)
                }
                true
            }

            MotionEvent.ACTION_CANCEL -> {
                if (lastButtonMask != 0) {
                    lastButtonMask = 0
                    onMouseRel(0, 0, 0, 0, 0)
                }
                true
            }

            else -> false
        }
    }

    /**
     * Accumulates fractional vertical and horizontal scroll values in 120-unit Win32 wheel ticks,
     * preserving sub-unit remainders across events and resetting residual on sign reversal.
     */
    fun accumulateWheel(vScroll: Float, hScroll: Float): Pair<Int, Int> {
        if (vScroll != 0f && wheelYAccum != 0f && sign(vScroll) != sign(wheelYAccum)) {
            wheelYAccum = 0f
        }
        if (hScroll != 0f && wheelXAccum != 0f && sign(hScroll) != sign(wheelXAccum)) {
            wheelXAccum = 0f
        }
        wheelYAccum += vScroll * WHEEL_UNITS_PER_NOTCH * scrollSensitivity
        wheelXAccum += hScroll * WHEEL_UNITS_PER_NOTCH * scrollSensitivity

        val outY = wheelYAccum.toInt()
        val outX = wheelXAccum.toInt()
        wheelYAccum -= outY
        wheelXAccum -= outX
        return outY to outX
    }

    fun resetAccumulators() {
        wheelYAccum = 0f
        wheelXAccum = 0f
        relXAccum = 0f
        relYAccum = 0f
    }

    /**
     * Requests or releases API 26+ pointer capture on the attached video container.
     * Gracefully falls back to absolute hover mode if the container/ROM rejects capture.
     */
    fun togglePointerCapture(): Boolean {
        return if (isPointerCaptured) {
            releasePointerCapture()
            false
        } else {
            requestPointerCapture()
        }
    }

    fun requestPointerCapture(): Boolean {
        val view = attachedView ?: return false
        return try {
            view.requestFocus()
            view.requestPointerCapture()
            val immediate = view.hasPointerCapture()
            if (immediate) {
                setPointerCaptureState(true)
            } else {
                postDelayed(captureVerifyRunnable, CAPTURE_VERIFY_DELAY_MS)
            }
            true
        } catch (_: Throwable) {
            setPointerCaptureState(false)
            false
        }
    }

    fun releasePointerCapture() {
        cancelDelayed(captureVerifyRunnable)
        val view = attachedView
        if (view != null) {
            try {
                if (view.hasPointerCapture()) {
                    view.releasePointerCapture()
                }
            } catch (_: Throwable) {
                // Safe ignore on container ROMs.
            }
        }
        setPointerCaptureState(false)
    }

    /**
     * Notify from Activity/View when Android delivers `onPointerCaptureChanged(hasCapture)`.
     */
    fun onPointerCaptureChanged(hasCapture: Boolean) {
        cancelDelayed(captureVerifyRunnable)
        setPointerCaptureState(hasCapture)
    }

    private fun setPointerCaptureState(captured: Boolean) {
        if (isPointerCaptured == captured) return
        isPointerCaptured = captured
        resetAccumulators()
        onPointerCaptureStateChanged(captured)
    }

    fun markPointerActivity() {
        lastActivityMs = nowMsProvider()
        setPhysicalPointerActive(true)
        cancelDelayed(idleTimeoutRunnable)
        postDelayed(idleTimeoutRunnable, IDLE_TIMEOUT_MS)
    }

    /**
     * Evaluates whether the 10-second inactivity window has elapsed.
     * Exposed internally/publicly for deterministic unit testing.
     */
    fun checkIdleTimeout() {
        if (!isPhysicalPointerActive) return
        val elapsed = nowMsProvider() - lastActivityMs
        if (elapsed >= IDLE_TIMEOUT_MS && lastButtonMask == 0 && !isPointerCaptured) {
            setPhysicalPointerActive(false)
        } else if (isPhysicalPointerActive) {
            val remaining = (IDLE_TIMEOUT_MS - elapsed).coerceAtLeast(1000L)
            postDelayed(idleTimeoutRunnable, remaining)
        }
    }

    fun onDeviceDisconnected() {
        hasConnectedMouseDevice = false
        releaseHeldButtonsAndCapture()
        setPhysicalPointerActive(false)
    }

    private fun setPhysicalPointerActive(active: Boolean) {
        if (isPhysicalPointerActive == active) return
        isPhysicalPointerActive = active
        if (!active) {
            cancelDelayed(idleTimeoutRunnable)
        }
        onPhysicalPointerActiveChanged(active)
    }

    fun releaseHeldButtonsAndCapture() {
        val wasCaptured = isPointerCaptured
        val hadButtons = lastButtonMask != 0
        lastButtonMask = 0
        syntheticPrimaryButtonActive = false
        resetAccumulators()
        if (hadButtons) {
            if (wasCaptured) {
                onMouseRel(0, 0, 0, 0, 0)
            } else {
                onMouseAbs(lastCursorXNorm, lastCursorYNorm, 0, 0, 0)
            }
        }
        if (wasCaptured) {
            releasePointerCapture()
        }
    }

    fun destroy() {
        destroyed = true
        cancelDelayed(idleTimeoutRunnable)
        cancelDelayed(captureVerifyRunnable)
        releaseHeldButtonsAndCapture()
        attachedView?.let { v ->
            applyCursorIcon(v, hideSystemCursor = false)
            try {
                v.setOnCapturedPointerListener(null)
            } catch (_: Throwable) {
                // Ignore
            }
        }
        if (deviceListenerRegistered) {
            try {
                inputManager?.unregisterInputDeviceListener(inputDeviceListener)
            } catch (_: Throwable) {
                // Ignore
            }
            deviceListenerRegistered = false
        }
        inputManager = null
        attachedView = null
        setPhysicalPointerActive(false)
    }
}
