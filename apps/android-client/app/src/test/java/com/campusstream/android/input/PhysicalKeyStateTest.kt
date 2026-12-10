package com.campusstream.android.input

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhysicalKeyStateTest {

    private data class SentKey(val scancode: Int, val vk: Int, val extended: Boolean, val down: Boolean)

    @Test
    fun tracksHeldKeysAndReleasesNonModifiersBeforeModifiersOnReleaseAll() {
        val sent = mutableListOf<SentKey>()
        val state = PhysicalKeyState { sc, vk, ext, down -> sent.add(SentKey(sc, vk, ext, down)) }

        state.onKeyDown(Win32KeyCatalog.CTRL, metaState = KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON)
        state.onKeyDown(
            Win32KeyCatalog.SHIFT,
            metaState = KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON or
                KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON,
        )
        state.onKeyDown(
            Win32KeyCatalog.C,
            metaState = KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON or
                KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON,
        )

        assertEquals(3, state.heldCount)
        assertTrue(state.isHeld(Win32KeyCatalog.CTRL))
        assertTrue(state.isHeld(Win32KeyCatalog.SHIFT))
        assertTrue(state.isHeld(Win32KeyCatalog.C))

        sent.clear()
        val released = state.releaseAllHeldKeys()
        assertEquals(3, released)
        assertEquals(0, state.heldCount)

        // C (non-modifier) released first, then SHIFT, then CTRL (LIFO modifiers)
        assertEquals(
            listOf(
                SentKey(Win32KeyCatalog.C.scancode, Win32KeyCatalog.C.vk, false, false),
                SentKey(Win32KeyCatalog.SHIFT.scancode, Win32KeyCatalog.SHIFT.vk, false, false),
                SentKey(Win32KeyCatalog.CTRL.scancode, Win32KeyCatalog.CTRL.vk, false, false),
            ),
            sent,
        )

        // Subsequent stale ACTION_UP after releaseAllHeldKeys does not emit duplicate UP
        sent.clear()
        state.onKeyUp(Win32KeyCatalog.C)
        state.onKeyUp(Win32KeyCatalog.CTRL)
        assertTrue(sent.isEmpty())
    }

    @Test
    fun suppressesModifierRepeatButAllowsNonModifierRepeat() {
        val sent = mutableListOf<SentKey>()
        val state = PhysicalKeyState { sc, vk, ext, down -> sent.add(SentKey(sc, vk, ext, down)) }

        state.onKeyDown(Win32KeyCatalog.CTRL, repeatCount = 0)
        state.onKeyDown(Win32KeyCatalog.CTRL, repeatCount = 1)
        state.onKeyDown(Win32KeyCatalog.CTRL, repeatCount = 2)
        assertEquals(1, sent.size)

        state.onKeyDown(Win32KeyCatalog.A, repeatCount = 0)
        state.onKeyDown(Win32KeyCatalog.A, repeatCount = 1)
        assertEquals(3, sent.size)
        assertEquals(2, state.heldCount)
    }

    @Test
    fun reconcilesStaleModifiersWhoseUpEventWasEatenBySystem() {
        val sent = mutableListOf<SentKey>()
        val state = PhysicalKeyState { sc, vk, ext, down -> sent.add(SentKey(sc, vk, ext, down)) }

        // User presses Alt (e.g. HarmonyOS eats Alt+Tab release)
        state.onKeyDown(Win32KeyCatalog.ALT, metaState = KeyEvent.META_ALT_ON or KeyEvent.META_ALT_LEFT_ON)
        assertTrue(state.isHeld(Win32KeyCatalog.ALT))
        sent.clear()

        // Later user presses 'A' with metaState == 0 -> stale ALT must be released BEFORE 'A' down
        state.onKeyDown(Win32KeyCatalog.A, metaState = 0)
        assertFalse(state.isHeld(Win32KeyCatalog.ALT))
        assertTrue(state.isHeld(Win32KeyCatalog.A))
        assertEquals(
            listOf(
                SentKey(Win32KeyCatalog.ALT.scancode, Win32KeyCatalog.ALT.vk, false, false),
                SentKey(Win32KeyCatalog.A.scancode, Win32KeyCatalog.A.vk, false, true),
            ),
            sent,
        )
    }

    @Test
    fun reconcilesPreHeldModifierFromMetaStateOnFocusEntry() {
        val sent = mutableListOf<SentKey>()
        val state = PhysicalKeyState { sc, vk, ext, down -> sent.add(SentKey(sc, vk, ext, down)) }

        // Shift was held before window gained focus; now 'A' arrives with META_SHIFT_RIGHT_ON
        val rightShiftMeta = KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_RIGHT_ON
        state.onKeyDown(Win32KeyCatalog.A, metaState = rightShiftMeta)

        assertTrue(state.isHeld(Win32KeyCatalog.SHIFT_R))
        assertTrue(state.isHeld(Win32KeyCatalog.A))
        assertEquals(
            listOf(
                SentKey(Win32KeyCatalog.SHIFT_R.scancode, Win32KeyCatalog.SHIFT_R.vk, false, true),
                SentKey(Win32KeyCatalog.A.scancode, Win32KeyCatalog.A.vk, false, true),
            ),
            sent,
        )

        // When 'A' releases with metaState == 0, both A and SHIFT_R are released cleanly
        sent.clear()
        state.onKeyUp(Win32KeyCatalog.A, metaState = 0)
        assertEquals(0, state.heldCount)
        assertEquals(
            listOf(
                SentKey(Win32KeyCatalog.A.scancode, Win32KeyCatalog.A.vk, false, false),
                SentKey(Win32KeyCatalog.SHIFT_R.scancode, Win32KeyCatalog.SHIFT_R.vk, false, false),
            ),
            sent,
        )
    }

    @Test
    fun chordReleaseEmitsMenuMaskTapAndReleasesModifiersInAltShiftWinCtrlOrder() {
        val sent = mutableListOf<SentKey>()
        val state = PhysicalKeyState { sc, vk, ext, down -> sent.add(SentKey(sc, vk, ext, down)) }

        state.onKeyDown(Win32KeyCatalog.CTRL)
        state.onKeyDown(Win32KeyCatalog.WIN)
        state.onKeyDown(Win32KeyCatalog.SHIFT)
        state.onKeyDown(Win32KeyCatalog.ALT)
        state.onKeyDown(Win32KeyCatalog.A)
        sent.clear()

        val released = state.releaseAllHeldKeys(maskModifierRelease = true)
        assertEquals(5, released)
        assertEquals(0, state.heldCount)

        // Exact order: non-modifiers -> mask tap (sc=0, vk=0xE8 down/up) -> Alt -> Shift -> Win -> Ctrl
        assertEquals(
            listOf(
                SentKey(Win32KeyCatalog.A.scancode, Win32KeyCatalog.A.vk, false, false),
                SentKey(0, PhysicalKeyState.MENU_MASK_VK, false, true),
                SentKey(0, PhysicalKeyState.MENU_MASK_VK, false, false),
                SentKey(Win32KeyCatalog.ALT.scancode, Win32KeyCatalog.ALT.vk, false, false),
                SentKey(Win32KeyCatalog.SHIFT.scancode, Win32KeyCatalog.SHIFT.vk, false, false),
                SentKey(Win32KeyCatalog.WIN.scancode, Win32KeyCatalog.WIN.vk, true, false),
                SentKey(Win32KeyCatalog.CTRL.scancode, Win32KeyCatalog.CTRL.vk, false, false),
            ),
            sent,
        )

        // No modifiers held -> maskModifierRelease does not inject spurious mask tap
        state.onKeyDown(Win32KeyCatalog.B)
        sent.clear()
        assertEquals(1, state.releaseAllHeldKeys(maskModifierRelease = true))
        assertEquals(
            listOf(SentKey(Win32KeyCatalog.B.scancode, Win32KeyCatalog.B.vk, false, false)),
            sent,
        )
    }
}
