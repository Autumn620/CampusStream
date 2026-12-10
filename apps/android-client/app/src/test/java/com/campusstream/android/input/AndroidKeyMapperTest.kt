package com.campusstream.android.input

import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class AndroidKeyMapperTest {

    @Test
    fun mapsNumpadLocksAndMediaKeyCodes() {
        assertEquals(Win32KeyCatalog.NUM_LOCK, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUM_LOCK))
        assertEquals(Win32KeyCatalog.SCROLL_LOCK, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_SCROLL_LOCK))

        assertEquals(Win32KeyCatalog.NUMPAD_0, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_0))
        assertEquals(Win32KeyCatalog.NUMPAD_5, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_5))
        assertEquals(Win32KeyCatalog.NUMPAD_9, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_9))
        assertEquals(Win32KeyCatalog.NUMPAD_DIVIDE, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_DIVIDE))
        assertEquals(Win32KeyCatalog.NUMPAD_MULTIPLY, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_MULTIPLY))
        assertEquals(Win32KeyCatalog.NUMPAD_SUBTRACT, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_SUBTRACT))
        assertEquals(Win32KeyCatalog.NUMPAD_ADD, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_ADD))
        assertEquals(Win32KeyCatalog.NUMPAD_DOT, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_DOT))
        assertEquals(Win32KeyCatalog.NUMPAD_ENTER, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_NUMPAD_ENTER))

        assertEquals(Win32KeyCatalog.MEDIA_PLAY_PAUSE, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        assertEquals(Win32KeyCatalog.MEDIA_STOP, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_MEDIA_STOP))
        assertEquals(Win32KeyCatalog.MEDIA_NEXT, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_MEDIA_NEXT))
        assertEquals(Win32KeyCatalog.MEDIA_PREVIOUS, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_MEDIA_PREVIOUS))
    }

    @Test
    fun fallsBackToLinuxEvdevScanCodeForUnknownKeyCodesAndF13ToF24() {
        // Evdev 1..88 -> Win32 PS/2 Set-1
        assertEquals(Win32KeyCatalog.ESC, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 1))
        assertEquals(Win32KeyCatalog.A, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 30))
        assertEquals(Win32KeyCatalog.NUM_LOCK, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 69))
        assertEquals(Win32KeyCatalog.SCROLL_LOCK, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 70))
        assertEquals(Win32KeyCatalog.OEM_102, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 86))
        assertEquals(Win32KeyCatalog.F12, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 88))

        // Generic Set-1 passthrough for unenumerated 1..88 scancodes
        val scan85 = AndroidKeyMapper.mapEvdevScanCode(85)
        assertNotNull(scan85)
        assertEquals(85, scan85!!.scancode)

        // Extended evdev F13..F24 (183..194)
        assertEquals(Win32KeyCatalog.F13, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 183))
        assertEquals(Win32KeyCatalog.F18, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 188))
        assertEquals(Win32KeyCatalog.F24, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 194))

        // Out-of-range scanCode returns null
        assertNull(AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 0))
        assertNull(AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_UNKNOWN, scanCode = 999))
    }

    @Test
    fun disambiguatesKeycodeBackBetweenMouseKeyboardAndSystemNav() {
        // Bluetooth mouse right-click / side Back -> consume silently (never close session!)
        assertEquals(
            BackKeyAction.CONSUME_SILENTLY,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_MOUSE,
                scanCode = 158,
                deviceId = 7,
                isAlphabeticKeyboard = false,
            ),
        )
        // Combo mouse+keyboard source still prioritized as mouse -> consume silently
        assertEquals(
            BackKeyAction.CONSUME_SILENTLY,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_MOUSE or InputDevice.SOURCE_KEYBOARD,
                scanCode = 0,
                deviceId = 7,
                isAlphabeticKeyboard = true,
            ),
        )
        // Physical keyboard hardware Esc (scanCode == 1) -> Win32 ESC
        assertEquals(
            BackKeyAction.MAP_TO_ESCAPE,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 1,
                deviceId = 4,
                isAlphabeticKeyboard = false,
            ),
        )
        // Huawei Magnetic Keyboard Back/Esc key from alphabetic physical keyboard -> Win32 ESC
        assertEquals(
            BackKeyAction.MAP_TO_ESCAPE,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 158,
                deviceId = 4,
                isAlphabeticKeyboard = true,
            ),
        )
        // Combo keyboard+touchpad device sending real Esc (scanCode == 1) -> MUST map to ESC first!
        assertEquals(
            BackKeyAction.MAP_TO_ESCAPE,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_MOUSE or InputDevice.SOURCE_KEYBOARD,
                scanCode = 1,
                deviceId = 7,
                isAlphabeticKeyboard = true,
                deviceSources = InputDevice.SOURCE_MOUSE or InputDevice.SOURCE_KEYBOARD,
            ),
        )
        // Mouse-synthesized BACK whose event.source lacks SOURCE_MOUSE while device.sources has SOURCE_MOUSE
        assertEquals(
            BackKeyAction.CONSUME_SILENTLY,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 158,
                deviceId = 9,
                isAlphabeticKeyboard = false,
                deviceSources = InputDevice.SOURCE_MOUSE or InputDevice.SOURCE_KEYBOARD,
            ),
        )
        // Combo keyboard+touchpad where alphabetic keyboard emits KEYCODE_BACK with keyboard-only event.source
        assertEquals(
            BackKeyAction.MAP_TO_ESCAPE,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 158,
                deviceId = 4,
                isAlphabeticKeyboard = true,
                deviceSources = InputDevice.SOURCE_KEYBOARD or InputDevice.SOURCE_MOUSE,
            ),
        )
        // System gesture / virtual back button -> SYSTEM_NAV (even if scanCode == 1)
        assertEquals(
            BackKeyAction.SYSTEM_NAV,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 1,
                deviceId = KeyCharacterMap.VIRTUAL_KEYBOARD,
                isAlphabeticKeyboard = false,
            ),
        )
        assertEquals(
            BackKeyAction.SYSTEM_NAV,
            AndroidKeyMapper.classifyBackKey(
                source = InputDevice.SOURCE_KEYBOARD,
                scanCode = 0,
                deviceId = KeyCharacterMap.VIRTUAL_KEYBOARD,
                isAlphabeticKeyboard = false,
            ),
        )
        assertEquals(
            BackKeyAction.SYSTEM_NAV,
            AndroidKeyMapper.classifyBackKey(
                source = 0,
                scanCode = 0,
                deviceId = 0,
                isAlphabeticKeyboard = false,
            ),
        )
    }

    @Test
    fun matchesOnlyCtrlAltShiftChordsAndNeverBareF9() {
        val chordMeta = KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON or KeyEvent.META_SHIFT_ON

        assertEquals(
            LocalShortcut.TOGGLE_POINTER_CAPTURE,
            AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_P, chordMeta),
        )
        assertEquals(
            LocalShortcut.RELEASE_ALL_INPUT,
            AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_Q, chordMeta),
        )
        assertEquals(
            LocalShortcut.TOGGLE_DRAWER,
            AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_K, chordMeta),
        )

        // Bare F9 and partial chords must NEVER be intercepted locally
        assertNull(AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_F9, 0))
        assertNull(AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_F9, chordMeta))
        assertEquals(Win32KeyCatalog.F9, AndroidKeyMapper.mapKeyCode(KeyEvent.KEYCODE_F9))

        assertNull(AndroidKeyMapper.matchLocalShortcut(KeyEvent.KEYCODE_P, KeyEvent.META_CTRL_ON))
        assertNull(
            AndroidKeyMapper.matchLocalShortcut(
                KeyEvent.KEYCODE_P,
                KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON,
            ),
        )
        assertNull(
            AndroidKeyMapper.matchLocalShortcut(
                KeyEvent.KEYCODE_K,
                KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON,
            ),
        )
    }
}
