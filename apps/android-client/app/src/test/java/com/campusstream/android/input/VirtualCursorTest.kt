package com.campusstream.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VirtualCursorTest {

    @Test
    fun velocityAdaptiveAccelerationAndClampingWork() {
        val events = mutableListOf<Triple<Float, Float, Int>>()
        var cursorUpdates = 0
        val handler = TouchInputHandler(
            onMouseAbs = { x, y, btn, _ -> events.add(Triple(x, y, btn)) },
            onMouseRel = { _, _, _, _ -> },
            onCursorChanged = { _, _, _ -> cursorUpdates++ },
        )
        handler.viewport.setViewSize(1080, 2400)
        handler.viewport.setVideoSize(1920, 1080)
        handler.setCursorNorm(0.5f, 0.5f)

        // Slow precision drag (speed = 10px / 50ms = 0.2 px/ms -> 0.80x gain)
        val (x1, y1) = handler.moveVirtualCursorByPixels(10f, 0f, dtMs = 50L)
        assertEquals(0.5f + 8f / 1080f, x1, 0.0005f)
        assertEquals(0.5f, y1, 0.0001f)

        // Fast swipe (speed = 200px / 10ms = 20 px/ms -> capped 2.25x gain)
        val (x2, _) = handler.moveVirtualCursorByPixels(200f, 0f, dtMs = 10L)
        assertEquals((0.5f + 8f / 1080f + 450f / 1080f).coerceIn(0f, 1f), x2, 0.0005f)

        // Boundary clamp
        val (xMax, yMax) = handler.moveVirtualCursorByPixels(5000f, 5000f, dtMs = 10L)
        assertEquals(1.0f, xMax, 0.0001f)
        assertEquals(1.0f, yMax, 0.0001f)

        val (xMin, yMin) = handler.moveVirtualCursorByPixels(-5000f, -5000f, dtMs = 10L)
        assertEquals(0.0f, xMin, 0.0001f)
        assertEquals(0.0f, yMin, 0.0001f)
        assertTrue(cursorUpdates >= 4)
    }

    @Test
    fun zoomAutomaticallyScalesDownCursorStepForPixelPrecision() {
        val handler = TouchInputHandler(
            onMouseAbs = { _, _, _, _ -> },
            onMouseRel = { _, _, _, _ -> },
        )
        handler.viewport.setViewSize(1080, 2400)
        handler.viewport.setVideoSize(1920, 1080)

        handler.setCursorNorm(0.5f, 0.5f)
        val (dx1, _) = handler.moveVirtualCursorByPixels(30f, 0f, dtMs = 50L)
        val deltaAt1x = dx1 - 0.5f

        handler.viewport.zoomAndPan(scaleFactor = 3.0f, focusX = 540f, focusY = 1200f)
        handler.setCursorNorm(0.5f, 0.5f)
        val (dx3, _) = handler.moveVirtualCursorByPixels(30f, 0f, dtMs = 50L)
        val deltaAt3x = dx3 - 0.5f

        assertEquals(deltaAt1x / 3.0f, deltaAt3x, 0.0002f)
    }

    @Test
    fun dragLockAndButtonStateReleaseCleanly() {
        val sentButtons = mutableListOf<Int>()
        val handler = TouchInputHandler(
            onMouseAbs = { _, _, btn, _ -> sentButtons.add(btn) },
            onMouseRel = { _, _, _, _ -> },
        )
        assertEquals(TouchInputHandler.Mode.VIRTUAL_MOUSE, handler.mode)
        assertFalse(handler.dragLocked)

        assertTrue(handler.toggleDragLock())
        assertEquals(1, handler.activeButtons)

        handler.setVirtualRightPressed(true)
        assertEquals(3, handler.activeButtons)

        handler.releaseAllVirtualButtons()
        assertFalse(handler.dragLocked)
        assertFalse(handler.virtualLeftPressed)
        assertFalse(handler.virtualRightPressed)
        assertEquals(0, handler.activeButtons)
        assertEquals(listOf(1, 3, 0), sentButtons)
    }
}
