package com.campusstream.android.input

import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent

/**
 * Disambiguation decision for [KeyEvent.KEYCODE_BACK].
 */
enum class BackKeyAction {
    /** Mouse right-click / back button synthesized as KEYCODE_BACK: swallow silently, never exit. */
    CONSUME_SILENTLY,
    /** Physical keyboard Esc/Back key: forward as Win32 ESC (`sc=0x01, vk=0x1B`). */
    MAP_TO_ESCAPE,
    /** System navigation gesture or virtual back button: defer to Activity back navigation. */
    SYSTEM_NAV,
}

/**
 * Local-only keyboard chords swallowed on Android and never forwarded to the Windows host.
 * Bare function keys (including F9) are NEVER intercepted here.
 */
enum class LocalShortcut {
    /** Ctrl+Alt+Shift+P: toggle API 26+ pointer capture (relative mouse mode). */
    TOGGLE_POINTER_CAPTURE,
    /** Ctrl+Alt+Shift+Q: release all held physical/virtual keys, mouse buttons, and pointer capture. */
    RELEASE_ALL_INPUT,
    /** Ctrl+Alt+Shift+K: toggle side control drawer. */
    TOGGLE_DRAWER,
}

/**
 * Maps Android [KeyEvent] keycodes, Linux evdev scanCodes, and meta states into Win32 [KeySpec] tuples,
 * disambiguates [KeyEvent.KEYCODE_BACK], and recognizes local-only `Ctrl+Alt+Shift+P/Q/K` chords.
 */
object AndroidKeyMapper {

    private val keyCodeMap: Map<Int, KeySpec> = mapOf(
        KeyEvent.KEYCODE_DEL to Win32KeyCatalog.BACKSPACE,
        KeyEvent.KEYCODE_FORWARD_DEL to Win32KeyCatalog.DELETE,
        KeyEvent.KEYCODE_ENTER to Win32KeyCatalog.ENTER,
        KeyEvent.KEYCODE_NUMPAD_ENTER to Win32KeyCatalog.NUMPAD_ENTER,
        KeyEvent.KEYCODE_TAB to Win32KeyCatalog.TAB,
        KeyEvent.KEYCODE_ESCAPE to Win32KeyCatalog.ESC,
        KeyEvent.KEYCODE_SPACE to Win32KeyCatalog.SPACE,
        KeyEvent.KEYCODE_CAPS_LOCK to Win32KeyCatalog.CAPS_LOCK,
        KeyEvent.KEYCODE_NUM_LOCK to Win32KeyCatalog.NUM_LOCK,
        KeyEvent.KEYCODE_SCROLL_LOCK to Win32KeyCatalog.SCROLL_LOCK,
        KeyEvent.KEYCODE_SYSRQ to Win32KeyCatalog.PRINT_SCREEN,
        KeyEvent.KEYCODE_BREAK to Win32KeyCatalog.PAUSE,
        KeyEvent.KEYCODE_MENU to Win32KeyCatalog.APPS,
        KeyEvent.KEYCODE_INSERT to Win32KeyCatalog.INSERT,
        KeyEvent.KEYCODE_MOVE_HOME to Win32KeyCatalog.HOME,
        KeyEvent.KEYCODE_MOVE_END to Win32KeyCatalog.END,
        KeyEvent.KEYCODE_PAGE_UP to Win32KeyCatalog.PAGE_UP,
        KeyEvent.KEYCODE_PAGE_DOWN to Win32KeyCatalog.PAGE_DOWN,
        KeyEvent.KEYCODE_DPAD_LEFT to Win32KeyCatalog.LEFT,
        KeyEvent.KEYCODE_DPAD_UP to Win32KeyCatalog.UP,
        KeyEvent.KEYCODE_DPAD_DOWN to Win32KeyCatalog.DOWN,
        KeyEvent.KEYCODE_DPAD_RIGHT to Win32KeyCatalog.RIGHT,

        KeyEvent.KEYCODE_A to Win32KeyCatalog.A,
        KeyEvent.KEYCODE_B to Win32KeyCatalog.B,
        KeyEvent.KEYCODE_C to Win32KeyCatalog.C,
        KeyEvent.KEYCODE_D to Win32KeyCatalog.D,
        KeyEvent.KEYCODE_E to Win32KeyCatalog.E,
        KeyEvent.KEYCODE_F to Win32KeyCatalog.F,
        KeyEvent.KEYCODE_G to Win32KeyCatalog.G,
        KeyEvent.KEYCODE_H to Win32KeyCatalog.H,
        KeyEvent.KEYCODE_I to Win32KeyCatalog.I,
        KeyEvent.KEYCODE_J to Win32KeyCatalog.J,
        KeyEvent.KEYCODE_K to Win32KeyCatalog.K,
        KeyEvent.KEYCODE_L to Win32KeyCatalog.L,
        KeyEvent.KEYCODE_M to Win32KeyCatalog.M,
        KeyEvent.KEYCODE_N to Win32KeyCatalog.N,
        KeyEvent.KEYCODE_O to Win32KeyCatalog.O,
        KeyEvent.KEYCODE_P to Win32KeyCatalog.P,
        KeyEvent.KEYCODE_Q to Win32KeyCatalog.Q,
        KeyEvent.KEYCODE_R to Win32KeyCatalog.R,
        KeyEvent.KEYCODE_S to Win32KeyCatalog.S,
        KeyEvent.KEYCODE_T to Win32KeyCatalog.T,
        KeyEvent.KEYCODE_U to Win32KeyCatalog.U,
        KeyEvent.KEYCODE_V to Win32KeyCatalog.V,
        KeyEvent.KEYCODE_W to Win32KeyCatalog.W,
        KeyEvent.KEYCODE_X to Win32KeyCatalog.X,
        KeyEvent.KEYCODE_Y to Win32KeyCatalog.Y,
        KeyEvent.KEYCODE_Z to Win32KeyCatalog.Z,

        KeyEvent.KEYCODE_0 to Win32KeyCatalog.DIGIT_0,
        KeyEvent.KEYCODE_1 to Win32KeyCatalog.DIGIT_1,
        KeyEvent.KEYCODE_2 to Win32KeyCatalog.DIGIT_2,
        KeyEvent.KEYCODE_3 to Win32KeyCatalog.DIGIT_3,
        KeyEvent.KEYCODE_4 to Win32KeyCatalog.DIGIT_4,
        KeyEvent.KEYCODE_5 to Win32KeyCatalog.DIGIT_5,
        KeyEvent.KEYCODE_6 to Win32KeyCatalog.DIGIT_6,
        KeyEvent.KEYCODE_7 to Win32KeyCatalog.DIGIT_7,
        KeyEvent.KEYCODE_8 to Win32KeyCatalog.DIGIT_8,
        KeyEvent.KEYCODE_9 to Win32KeyCatalog.DIGIT_9,

        KeyEvent.KEYCODE_MINUS to Win32KeyCatalog.MINUS,
        KeyEvent.KEYCODE_EQUALS to Win32KeyCatalog.EQUAL,
        KeyEvent.KEYCODE_LEFT_BRACKET to Win32KeyCatalog.BRACKET_LEFT,
        KeyEvent.KEYCODE_RIGHT_BRACKET to Win32KeyCatalog.BRACKET_RIGHT,
        KeyEvent.KEYCODE_BACKSLASH to Win32KeyCatalog.BACKSLASH,
        KeyEvent.KEYCODE_SEMICOLON to Win32KeyCatalog.SEMICOLON,
        KeyEvent.KEYCODE_APOSTROPHE to Win32KeyCatalog.QUOTE,
        KeyEvent.KEYCODE_GRAVE to Win32KeyCatalog.BACKQUOTE,
        KeyEvent.KEYCODE_COMMA to Win32KeyCatalog.COMMA,
        KeyEvent.KEYCODE_PERIOD to Win32KeyCatalog.PERIOD,
        KeyEvent.KEYCODE_SLASH to Win32KeyCatalog.SLASH,

        KeyEvent.KEYCODE_F1 to Win32KeyCatalog.F1,
        KeyEvent.KEYCODE_F2 to Win32KeyCatalog.F2,
        KeyEvent.KEYCODE_F3 to Win32KeyCatalog.F3,
        KeyEvent.KEYCODE_F4 to Win32KeyCatalog.F4,
        KeyEvent.KEYCODE_F5 to Win32KeyCatalog.F5,
        KeyEvent.KEYCODE_F6 to Win32KeyCatalog.F6,
        KeyEvent.KEYCODE_F7 to Win32KeyCatalog.F7,
        KeyEvent.KEYCODE_F8 to Win32KeyCatalog.F8,
        KeyEvent.KEYCODE_F9 to Win32KeyCatalog.F9,
        KeyEvent.KEYCODE_F10 to Win32KeyCatalog.F10,
        KeyEvent.KEYCODE_F11 to Win32KeyCatalog.F11,
        KeyEvent.KEYCODE_F12 to Win32KeyCatalog.F12,

        // Numpad
        KeyEvent.KEYCODE_NUMPAD_0 to Win32KeyCatalog.NUMPAD_0,
        KeyEvent.KEYCODE_NUMPAD_1 to Win32KeyCatalog.NUMPAD_1,
        KeyEvent.KEYCODE_NUMPAD_2 to Win32KeyCatalog.NUMPAD_2,
        KeyEvent.KEYCODE_NUMPAD_3 to Win32KeyCatalog.NUMPAD_3,
        KeyEvent.KEYCODE_NUMPAD_4 to Win32KeyCatalog.NUMPAD_4,
        KeyEvent.KEYCODE_NUMPAD_5 to Win32KeyCatalog.NUMPAD_5,
        KeyEvent.KEYCODE_NUMPAD_6 to Win32KeyCatalog.NUMPAD_6,
        KeyEvent.KEYCODE_NUMPAD_7 to Win32KeyCatalog.NUMPAD_7,
        KeyEvent.KEYCODE_NUMPAD_8 to Win32KeyCatalog.NUMPAD_8,
        KeyEvent.KEYCODE_NUMPAD_9 to Win32KeyCatalog.NUMPAD_9,
        KeyEvent.KEYCODE_NUMPAD_DIVIDE to Win32KeyCatalog.NUMPAD_DIVIDE,
        KeyEvent.KEYCODE_NUMPAD_MULTIPLY to Win32KeyCatalog.NUMPAD_MULTIPLY,
        KeyEvent.KEYCODE_NUMPAD_SUBTRACT to Win32KeyCatalog.NUMPAD_SUBTRACT,
        KeyEvent.KEYCODE_NUMPAD_ADD to Win32KeyCatalog.NUMPAD_ADD,
        KeyEvent.KEYCODE_NUMPAD_DOT to Win32KeyCatalog.NUMPAD_DOT,
        KeyEvent.KEYCODE_NUMPAD_COMMA to Win32KeyCatalog.NUMPAD_DOT,
        KeyEvent.KEYCODE_NUMPAD_EQUALS to Win32KeyCatalog.NUMPAD_EQUALS,

        // Media & Browser
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE to Win32KeyCatalog.MEDIA_PLAY_PAUSE,
        KeyEvent.KEYCODE_MEDIA_PLAY to Win32KeyCatalog.MEDIA_PLAY_PAUSE,
        KeyEvent.KEYCODE_MEDIA_PAUSE to Win32KeyCatalog.MEDIA_PLAY_PAUSE,
        KeyEvent.KEYCODE_MEDIA_STOP to Win32KeyCatalog.MEDIA_STOP,
        KeyEvent.KEYCODE_MEDIA_NEXT to Win32KeyCatalog.MEDIA_NEXT,
        KeyEvent.KEYCODE_MEDIA_PREVIOUS to Win32KeyCatalog.MEDIA_PREVIOUS,
        KeyEvent.KEYCODE_VOLUME_MUTE to Win32KeyCatalog.VOLUME_MUTE,
        KeyEvent.KEYCODE_MUTE to Win32KeyCatalog.VOLUME_MUTE,
        KeyEvent.KEYCODE_VOLUME_DOWN to Win32KeyCatalog.VOLUME_DOWN,
        KeyEvent.KEYCODE_VOLUME_UP to Win32KeyCatalog.VOLUME_UP,
        KeyEvent.KEYCODE_FORWARD to Win32KeyCatalog.BROWSER_FORWARD,
        KeyEvent.KEYCODE_REFRESH to Win32KeyCatalog.BROWSER_REFRESH,

        // Modifiers
        KeyEvent.KEYCODE_CTRL_LEFT to Win32KeyCatalog.CTRL,
        KeyEvent.KEYCODE_CTRL_RIGHT to Win32KeyCatalog.CTRL_R,
        KeyEvent.KEYCODE_ALT_LEFT to Win32KeyCatalog.ALT,
        KeyEvent.KEYCODE_ALT_RIGHT to Win32KeyCatalog.ALT_R,
        KeyEvent.KEYCODE_SHIFT_LEFT to Win32KeyCatalog.SHIFT,
        KeyEvent.KEYCODE_SHIFT_RIGHT to Win32KeyCatalog.SHIFT_R,
        KeyEvent.KEYCODE_META_LEFT to Win32KeyCatalog.WIN,
        KeyEvent.KEYCODE_META_RIGHT to Win32KeyCatalog.WIN_R,
    )

    /**
     * Linux evdev scanCode (`input-event-codes.h`) -> Win32 PS/2 Set-1 [KeySpec].
     * Evdev 1..88 aligns directly with PS/2 Set-1 scancodes 0x01..0x58; extended evdev
     * codes (96..194) cover navigation, right modifiers, media keys, and F13..F24.
     */
    private val evdevScanCodeMap: Map<Int, KeySpec> = mapOf(
        1 to Win32KeyCatalog.ESC,
        2 to Win32KeyCatalog.DIGIT_1,
        3 to Win32KeyCatalog.DIGIT_2,
        4 to Win32KeyCatalog.DIGIT_3,
        5 to Win32KeyCatalog.DIGIT_4,
        6 to Win32KeyCatalog.DIGIT_5,
        7 to Win32KeyCatalog.DIGIT_6,
        8 to Win32KeyCatalog.DIGIT_7,
        9 to Win32KeyCatalog.DIGIT_8,
        10 to Win32KeyCatalog.DIGIT_9,
        11 to Win32KeyCatalog.DIGIT_0,
        12 to Win32KeyCatalog.MINUS,
        13 to Win32KeyCatalog.EQUAL,
        14 to Win32KeyCatalog.BACKSPACE,
        15 to Win32KeyCatalog.TAB,
        16 to Win32KeyCatalog.Q,
        17 to Win32KeyCatalog.W,
        18 to Win32KeyCatalog.E,
        19 to Win32KeyCatalog.R,
        20 to Win32KeyCatalog.T,
        21 to Win32KeyCatalog.Y,
        22 to Win32KeyCatalog.U,
        23 to Win32KeyCatalog.I,
        24 to Win32KeyCatalog.O,
        25 to Win32KeyCatalog.P,
        26 to Win32KeyCatalog.BRACKET_LEFT,
        27 to Win32KeyCatalog.BRACKET_RIGHT,
        28 to Win32KeyCatalog.ENTER,
        29 to Win32KeyCatalog.CTRL,
        30 to Win32KeyCatalog.A,
        31 to Win32KeyCatalog.S,
        32 to Win32KeyCatalog.D,
        33 to Win32KeyCatalog.F,
        34 to Win32KeyCatalog.G,
        35 to Win32KeyCatalog.H,
        36 to Win32KeyCatalog.J,
        37 to Win32KeyCatalog.K,
        38 to Win32KeyCatalog.L,
        39 to Win32KeyCatalog.SEMICOLON,
        40 to Win32KeyCatalog.QUOTE,
        41 to Win32KeyCatalog.BACKQUOTE,
        42 to Win32KeyCatalog.SHIFT,
        43 to Win32KeyCatalog.BACKSLASH,
        44 to Win32KeyCatalog.Z,
        45 to Win32KeyCatalog.X,
        46 to Win32KeyCatalog.C,
        47 to Win32KeyCatalog.V,
        48 to Win32KeyCatalog.B,
        49 to Win32KeyCatalog.N,
        50 to Win32KeyCatalog.M,
        51 to Win32KeyCatalog.COMMA,
        52 to Win32KeyCatalog.PERIOD,
        53 to Win32KeyCatalog.SLASH,
        54 to Win32KeyCatalog.SHIFT_R,
        55 to Win32KeyCatalog.NUMPAD_MULTIPLY,
        56 to Win32KeyCatalog.ALT,
        57 to Win32KeyCatalog.SPACE,
        58 to Win32KeyCatalog.CAPS_LOCK,
        59 to Win32KeyCatalog.F1,
        60 to Win32KeyCatalog.F2,
        61 to Win32KeyCatalog.F3,
        62 to Win32KeyCatalog.F4,
        63 to Win32KeyCatalog.F5,
        64 to Win32KeyCatalog.F6,
        65 to Win32KeyCatalog.F7,
        66 to Win32KeyCatalog.F8,
        67 to Win32KeyCatalog.F9,
        68 to Win32KeyCatalog.F10,
        69 to Win32KeyCatalog.NUM_LOCK,
        70 to Win32KeyCatalog.SCROLL_LOCK,
        71 to Win32KeyCatalog.NUMPAD_7,
        72 to Win32KeyCatalog.NUMPAD_8,
        73 to Win32KeyCatalog.NUMPAD_9,
        74 to Win32KeyCatalog.NUMPAD_SUBTRACT,
        75 to Win32KeyCatalog.NUMPAD_4,
        76 to Win32KeyCatalog.NUMPAD_5,
        77 to Win32KeyCatalog.NUMPAD_6,
        78 to Win32KeyCatalog.NUMPAD_ADD,
        79 to Win32KeyCatalog.NUMPAD_1,
        80 to Win32KeyCatalog.NUMPAD_2,
        81 to Win32KeyCatalog.NUMPAD_3,
        82 to Win32KeyCatalog.NUMPAD_0,
        83 to Win32KeyCatalog.NUMPAD_DOT,
        86 to Win32KeyCatalog.OEM_102,
        87 to Win32KeyCatalog.F11,
        88 to Win32KeyCatalog.F12,

        // Extended evdev scancodes (> 88)
        96 to Win32KeyCatalog.NUMPAD_ENTER,
        97 to Win32KeyCatalog.CTRL_R,
        98 to Win32KeyCatalog.NUMPAD_DIVIDE,
        99 to Win32KeyCatalog.PRINT_SCREEN,
        100 to Win32KeyCatalog.ALT_R,
        102 to Win32KeyCatalog.HOME,
        103 to Win32KeyCatalog.UP,
        104 to Win32KeyCatalog.PAGE_UP,
        105 to Win32KeyCatalog.LEFT,
        106 to Win32KeyCatalog.RIGHT,
        107 to Win32KeyCatalog.END,
        108 to Win32KeyCatalog.DOWN,
        109 to Win32KeyCatalog.PAGE_DOWN,
        110 to Win32KeyCatalog.INSERT,
        111 to Win32KeyCatalog.DELETE,
        113 to Win32KeyCatalog.VOLUME_MUTE,
        114 to Win32KeyCatalog.VOLUME_DOWN,
        115 to Win32KeyCatalog.VOLUME_UP,
        117 to Win32KeyCatalog.NUMPAD_EQUALS,
        119 to Win32KeyCatalog.PAUSE,
        125 to Win32KeyCatalog.WIN,
        126 to Win32KeyCatalog.WIN_R,
        127 to Win32KeyCatalog.APPS,
        163 to Win32KeyCatalog.MEDIA_NEXT,
        164 to Win32KeyCatalog.MEDIA_PLAY_PAUSE,
        165 to Win32KeyCatalog.MEDIA_PREVIOUS,
        166 to Win32KeyCatalog.MEDIA_STOP,
        183 to Win32KeyCatalog.F13,
        184 to Win32KeyCatalog.F14,
        185 to Win32KeyCatalog.F15,
        186 to Win32KeyCatalog.F16,
        187 to Win32KeyCatalog.F17,
        188 to Win32KeyCatalog.F18,
        189 to Win32KeyCatalog.F19,
        190 to Win32KeyCatalog.F20,
        191 to Win32KeyCatalog.F21,
        192 to Win32KeyCatalog.F22,
        193 to Win32KeyCatalog.F23,
        194 to Win32KeyCatalog.F24,
    )

    fun mapKeyCode(keyCode: Int): KeySpec? = keyCodeMap[keyCode]

    /**
     * Maps an Android keyCode first, falling back to Linux evdev [scanCode] when [keyCode]
     * is unknown or unmapped (e.g. F13-F24, ISO OEM_102, or vendor-remapped keys).
     */
    fun mapKeyCode(keyCode: Int, scanCode: Int): KeySpec? {
        keyCodeMap[keyCode]?.let { return it }
        return if (scanCode > 0) mapEvdevScanCode(scanCode) else null
    }

    /**
     * Maps a Linux evdev `scanCode` (1..88 Set-1 direct + extended 96..194) to a Win32 [KeySpec].
     */
    fun mapEvdevScanCode(scanCode: Int): KeySpec? {
        evdevScanCodeMap[scanCode]?.let { return it }
        if (scanCode in 1..88) {
            return KeySpec(
                id = "EVDEV_$scanCode",
                scancode = scanCode,
                vk = 0,
                extended = false,
                label = "Scan$scanCode",
                category = KeyCategory.MEDIA,
            )
        }
        return null
    }

    fun mapKeyEvent(event: KeyEvent): KeySpec? = mapKeyCode(event.keyCode, event.scanCode)

    /**
     * Disambiguates [KeyEvent.KEYCODE_BACK] across Bluetooth mice (right-click / side Back),
     * physical keyboards (Huawei Magnetic Keyboard Esc/Back), and system navigation.
     *
     * Evaluation order (strict):
     * 1. `!isVirtual && scanCode == 1` -> [BackKeyAction.MAP_TO_ESCAPE] (protects Esc on combo keyboard+touchpad)
     * 2. `source` has `SOURCE_MOUSE`/`SOURCE_MOUSE_RELATIVE`, or (`!isAlphabeticKeyboard` and `deviceSources`
     *    has `SOURCE_MOUSE`/`SOURCE_MOUSE_RELATIVE`) -> [BackKeyAction.CONSUME_SILENTLY]
     * 3. `!isVirtual && isAlphabeticKeyboard` -> [BackKeyAction.MAP_TO_ESCAPE]
     * 4. Otherwise -> [BackKeyAction.SYSTEM_NAV]
     */
    fun classifyBackKey(
        source: Int,
        scanCode: Int,
        deviceId: Int,
        isAlphabeticKeyboard: Boolean,
        deviceSources: Int = 0,
    ): BackKeyAction {
        val isVirtual = deviceId == KeyCharacterMap.VIRTUAL_KEYBOARD || deviceId <= 0
        if (!isVirtual && scanCode == 1) {
            return BackKeyAction.MAP_TO_ESCAPE
        }
        val eventHasMouseSource = (source and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE ||
            (source and InputDevice.SOURCE_MOUSE_RELATIVE) == InputDevice.SOURCE_MOUSE_RELATIVE
        val deviceHasMouseSource = (deviceSources and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE ||
            (deviceSources and InputDevice.SOURCE_MOUSE_RELATIVE) == InputDevice.SOURCE_MOUSE_RELATIVE
        if (eventHasMouseSource || (!isAlphabeticKeyboard && deviceHasMouseSource)) {
            return BackKeyAction.CONSUME_SILENTLY
        }
        if (!isVirtual && isAlphabeticKeyboard) {
            return BackKeyAction.MAP_TO_ESCAPE
        }
        return BackKeyAction.SYSTEM_NAV
    }

    fun classifyBackKey(event: KeyEvent): BackKeyAction {
        val device = try {
            event.device
        } catch (_: Throwable) {
            null
        }
        val isAlphabetic = try {
            device?.keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC
        } catch (_: Throwable) {
            false
        }
        val deviceSources = try {
            device?.sources ?: 0
        } catch (_: Throwable) {
            0
        }
        return classifyBackKey(
            source = event.source,
            scanCode = event.scanCode,
            deviceId = event.deviceId,
            isAlphabeticKeyboard = isAlphabetic,
            deviceSources = deviceSources,
        )
    }

    /**
     * Recognizes uniform local-only chords (`Ctrl+Alt+Shift+P/Q/K`).
     * Bare function keys (such as F9) always return `null` so they reach Windows intact.
     */
    fun matchLocalShortcut(keyCode: Int, metaState: Int): LocalShortcut? {
        val hasCtrl = (metaState and KeyEvent.META_CTRL_ON) != 0
        val hasAlt = (metaState and KeyEvent.META_ALT_ON) != 0
        val hasShift = (metaState and KeyEvent.META_SHIFT_ON) != 0
        if (!hasCtrl || !hasAlt || !hasShift) return null
        return when (keyCode) {
            KeyEvent.KEYCODE_P -> LocalShortcut.TOGGLE_POINTER_CAPTURE
            KeyEvent.KEYCODE_Q -> LocalShortcut.RELEASE_ALL_INPUT
            KeyEvent.KEYCODE_K -> LocalShortcut.TOGGLE_DRAWER
            else -> null
        }
    }

    fun extractModifiers(metaState: Int): List<KeySpec> {
        val mods = ArrayList<KeySpec>(4)
        if ((metaState and KeyEvent.META_CTRL_ON) != 0) mods.add(Win32KeyCatalog.CTRL)
        if ((metaState and KeyEvent.META_ALT_ON) != 0) mods.add(Win32KeyCatalog.ALT)
        if ((metaState and KeyEvent.META_SHIFT_ON) != 0) mods.add(Win32KeyCatalog.SHIFT)
        if ((metaState and KeyEvent.META_META_ON) != 0) mods.add(Win32KeyCatalog.WIN)
        return mods
    }
}
