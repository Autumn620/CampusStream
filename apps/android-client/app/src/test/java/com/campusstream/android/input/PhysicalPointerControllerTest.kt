package com.campusstream.android.input

import android.view.InputDevice
import android.view.MotionEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhysicalPointerControllerTest {

    private data class AbsEvent(val xNorm: Float, val yNorm: Float, val buttons: Int, val wheelY: Int, val wheelX: Int)
    private data class RelEvent(val dx: Int, val dy: Int, val buttons: Int, val wheelY: Int, val wheelX: Int)

    private class TestHarness {
        var nowMs: Long = 1_000L
        var scheduledIdle: Runnable? = null
        var scheduledDelayMs: Long = -1L

        val viewport = ViewportTransform().apply {
            setViewSize(1600, 1000) // 16:10 tablet
            setVideoSize(1920, 1080) // 16:9 desktop -> letterboxed top/bottom (height=900, top=50)
        }
        val absEvents = mutableListOf<AbsEvent>()
        val relEvents = mutableListOf<RelEvent>()
        val activeHistory = mutableListOf<Boolean>()
        val captureHistory = mutableListOf<Boolean>()

        val controller = PhysicalPointerController(
            viewport = viewport,
            onMouseAbs = { xn, yn, btn, wy, wx -> absEvents.add(AbsEvent(xn, yn, btn, wy, wx)) },
            onMouseRel = { dx, dy, btn, wy, wx -> relEvents.add(RelEvent(dx, dy, btn, wy, wx)) },
            onPhysicalPointerActiveChanged = { activeHistory.add(it) },
            onPointerCaptureStateChanged = { captureHistory.add(it) },
            nowMsProvider = { nowMs },
            scheduleRunnable = { r, delay ->
                scheduledIdle = r
                scheduledDelayMs = delay
            },
            cancelRunnable = { r ->
                if (scheduledIdle === r) scheduledIdle = null
            },
        )
    }

    @Test
    fun hoverMoveMapsThroughLetterboxedViewportAndMarksActive() {
        val h = TestHarness()
        // Letterbox rect: left=0, top=50, width=1600, height=900
        assertTrue(h.controller.handleHoverMove(800f, 500f, 0))
        assertTrue(h.controller.isPhysicalPointerActive)
        assertEquals(listOf(true), h.activeHistory)
        assertEquals(PhysicalPointerController.IDLE_TIMEOUT_MS, h.scheduledDelayMs)

        assertEquals(1, h.absEvents.size)
        assertEquals(0.5f, h.absEvents[0].xNorm, 1e-4f)
        assertEquals(0.5f, h.absEvents[0].yNorm, 1e-4f)
        assertEquals(0, h.absEvents[0].buttons)

        // Top-left inside video rect -> (0.0, 0.0)
        h.controller.handleHoverMove(0f, 50f, 0)
        assertEquals(0f, h.absEvents[1].xNorm, 1e-4f)
        assertEquals(0f, h.absEvents[1].yNorm, 1e-4f)
    }

    @Test
    fun enforcesExactFiveButtonWireMaskStrippingStylusBits() {
        val h = TestHarness()
        // All 5 mouse buttons + stylus bits (0x20 | 0x40) -> masked strictly to 0x1F
        val allFiveWithStylus = MotionEvent.BUTTON_PRIMARY or
            MotionEvent.BUTTON_SECONDARY or
            MotionEvent.BUTTON_TERTIARY or
            MotionEvent.BUTTON_BACK or
            MotionEvent.BUTTON_FORWARD or
            MotionEvent.BUTTON_STYLUS_PRIMARY or
            MotionEvent.BUTTON_STYLUS_SECONDARY

        h.controller.handleButtonChange(800f, 500f, allFiveWithStylus)
        assertEquals(0x1F, h.absEvents.last().buttons)

        // Individual right, middle, X1, X2 buttons
        h.controller.handleButtonChange(800f, 500f, MotionEvent.BUTTON_SECONDARY)
        assertEquals(2, h.absEvents.last().buttons)

        h.controller.handleButtonChange(800f, 500f, MotionEvent.BUTTON_TERTIARY)
        assertEquals(4, h.absEvents.last().buttons)

        h.controller.handleButtonChange(800f, 500f, MotionEvent.BUTTON_BACK)
        assertEquals(8, h.absEvents.last().buttons)

        h.controller.handleButtonChange(800f, 500f, MotionEvent.BUTTON_FORWARD)
        assertEquals(16, h.absEvents.last().buttons)

        h.controller.handleButtonChange(800f, 500f, 0)
        assertEquals(0, h.absEvents.last().buttons)
    }

    @Test
    fun accumulatesFractionalVerticalAndHorizontalScrollTo120UnitsPerNotch() {
        val h = TestHarness()

        // Standard single mouse wheel notch -> 120 units
        h.controller.handleScroll(800f, 500f, 0, vScroll = 1.0f, hScroll = 0f)
        assertEquals(1, h.absEvents.size)
        assertEquals(120, h.absEvents[0].wheelY)
        assertEquals(0, h.absEvents[0].wheelX)

        // Fractional trackpad micro-scrolls: 0.005 * 120 = 0.6 -> first emits nothing, second emits 1 (rem 0.2)
        h.absEvents.clear()
        h.controller.handleScroll(800f, 500f, 0, vScroll = 0.005f, hScroll = -0.005f)
        assertTrue(h.absEvents.isEmpty())

        h.controller.handleScroll(800f, 500f, 0, vScroll = 0.005f, hScroll = -0.005f)
        assertEquals(1, h.absEvents.size)
        assertEquals(1, h.absEvents[0].wheelY)
        assertEquals(-1, h.absEvents[0].wheelX)

        // Direction reversal clears opposite-sign remainder cleanly
        h.absEvents.clear()
        h.controller.handleScroll(800f, 500f, 0, vScroll = -0.5f, hScroll = 0.25f)
        assertEquals(1, h.absEvents.size)
        assertEquals(-60, h.absEvents[0].wheelY)
        assertEquals(30, h.absEvents[0].wheelX)
    }

    @Test
    fun mouseTouchPreFilterDistinguishesMouseFromFingerAndReleasesOnCancel() {
        assertTrue(PhysicalPointerController.isPhysicalMouseTouch(MotionEvent.TOOL_TYPE_MOUSE, InputDevice.SOURCE_TOUCHSCREEN))
        assertTrue(PhysicalPointerController.isPhysicalMouseTouch(MotionEvent.TOOL_TYPE_UNKNOWN, InputDevice.SOURCE_MOUSE))
        assertFalse(PhysicalPointerController.isPhysicalMouseTouch(MotionEvent.TOOL_TYPE_FINGER, InputDevice.SOURCE_TOUCHSCREEN))
        assertFalse(PhysicalPointerController.isPhysicalMouseTouch(MotionEvent.TOOL_TYPE_STYLUS, InputDevice.SOURCE_STYLUS))

        val h = TestHarness()
        h.controller.handleMouseTouch(MotionEvent.ACTION_DOWN, 800f, 500f, MotionEvent.BUTTON_PRIMARY)
        assertEquals(1, h.absEvents.last().buttons)
        h.controller.handleMouseTouch(MotionEvent.ACTION_MOVE, 960f, 500f, MotionEvent.BUTTON_PRIMARY)
        assertEquals(0.6f, h.absEvents.last().xNorm, 1e-4f)
        assertEquals(1, h.absEvents.last().buttons)

        h.controller.handleMouseTouch(MotionEvent.ACTION_CANCEL, 960f, 500f, MotionEvent.BUTTON_PRIMARY)
        assertEquals(0, h.absEvents.last().buttons)
        assertEquals(0, h.controller.lastButtonMask)
    }

    @Test
    fun mouseTouchPrimaryButtonFallbackSynthesizesPrimaryWhenButtonStateZero() {
        val h = TestHarness()

        // ACTION_DOWN with buttonState == 0 -> synthesizes BUTTON_PRIMARY (1) through MOVE until UP
        h.controller.handleMouseTouch(MotionEvent.ACTION_DOWN, 800f, 500f, 0)
        assertEquals(MotionEvent.BUTTON_PRIMARY, h.absEvents.last().buttons)
        assertEquals(MotionEvent.BUTTON_PRIMARY, h.controller.lastButtonMask)

        h.controller.handleMouseTouch(MotionEvent.ACTION_MOVE, 960f, 500f, 0)
        assertEquals(0.6f, h.absEvents.last().xNorm, 1e-4f)
        assertEquals(MotionEvent.BUTTON_PRIMARY, h.absEvents.last().buttons)

        h.controller.handleMouseTouch(MotionEvent.ACTION_UP, 960f, 500f, 0)
        assertEquals(0, h.absEvents.last().buttons)
        assertEquals(0, h.controller.lastButtonMask)

        // Subsequent ACTION_MOVE with buttonState == 0 after UP must stay 0 (not sticky!)
        h.controller.handleMouseTouch(MotionEvent.ACTION_MOVE, 1000f, 500f, 0)
        assertEquals(0, h.absEvents.last().buttons)

        // ACTION_DOWN(0) -> ACTION_CANCEL(0) also releases cleanly
        h.controller.handleMouseTouch(MotionEvent.ACTION_DOWN, 800f, 500f, 0)
        assertEquals(MotionEvent.BUTTON_PRIMARY, h.absEvents.last().buttons)
        h.controller.handleMouseTouch(MotionEvent.ACTION_CANCEL, 800f, 500f, 0)
        assertEquals(0, h.absEvents.last().buttons)
        assertEquals(0, h.controller.lastButtonMask)
    }

    @Test
    fun capturedPointerModeEmitsRelativeMoveButtonsAndScroll() {
        val h = TestHarness()
        h.controller.onPointerCaptureChanged(true)
        assertTrue(h.controller.isPointerCaptured)
        assertEquals(listOf(true), h.captureHistory)

        h.controller.mouseSensitivity = 1.5f
        h.controller.handleCapturedEvent(MotionEvent.ACTION_MOVE, relX = 10f, relY = -4f, buttonMask = 1)
        assertEquals(1, h.relEvents.size)
        assertEquals(RelEvent(15, -6, 1, 0, 0), h.relEvents[0])

        h.controller.handleCapturedEvent(
            MotionEvent.ACTION_SCROLL,
            relX = 0f,
            relY = 0f,
            buttonMask = 1,
            vScroll = -1f,
            hScroll = 0.5f,
        )
        assertEquals(RelEvent(0, 0, 1, -120, 60), h.relEvents.last())

        // Release held buttons & capture cleanly
        h.controller.releaseHeldButtonsAndCapture()
        assertFalse(h.controller.isPointerCaptured)
        assertEquals(RelEvent(0, 0, 0, 0, 0), h.relEvents.last())
        assertEquals(listOf(true, false), h.captureHistory)
    }

    @Test
    fun tenSecondIdleTimerDeactivatesPhysicalPointerUnlessButtonHeld() {
        val h = TestHarness()
        h.controller.handleHoverMove(800f, 500f, 0)
        assertTrue(h.controller.isPhysicalPointerActive)

        // Before 10s -> stays active
        h.nowMs += 9_000L
        h.controller.checkIdleTimeout()
        assertTrue(h.controller.isPhysicalPointerActive)

        // At 10s with no buttons held -> deactivates
        h.nowMs += 1_000L
        h.controller.checkIdleTimeout()
        assertFalse(h.controller.isPhysicalPointerActive)
        assertEquals(listOf(true, false), h.activeHistory)

        // While button is held, idle timer does not deactivate prematurely
        h.controller.handleButtonChange(800f, 500f, MotionEvent.BUTTON_PRIMARY)
        h.nowMs += 15_000L
        h.controller.checkIdleTimeout()
        assertTrue(h.controller.isPhysicalPointerActive)

        // Device disconnect releases buttons and deactivates immediately
        h.controller.onDeviceDisconnected()
        assertFalse(h.controller.isPhysicalPointerActive)
        assertEquals(0, h.controller.lastButtonMask)
        assertEquals(0, h.absEvents.last().buttons)
    }
}
