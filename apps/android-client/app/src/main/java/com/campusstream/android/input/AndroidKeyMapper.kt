package com.campusstream.android.input

import android.view.KeyEvent

/**
 * Maps Android [KeyEvent] keycodes and meta states into Win32 [KeySpec] tuples.
 */
object AndroidKeyMapper {

    private val keyCodeMap: Map<Int, KeySpec> = mapOf(
        KeyEvent.KEYCODE_DEL to Win32KeyCatalog.BACKSPACE,
        KeyEvent.KEYCODE_FORWARD_DEL to Win32KeyCatalog.DELETE,
        KeyEvent.KEYCODE_ENTER to Win32KeyCatalog.ENTER,
        KeyEvent.KEYCODE_NUMPAD_ENTER to Win32KeyCatalog.ENTER.copy(extended = true),
        KeyEvent.KEYCODE_TAB to Win32KeyCatalog.TAB,
        KeyEvent.KEYCODE_ESCAPE to Win32KeyCatalog.ESC,
        KeyEvent.KEYCODE_SPACE to Win32KeyCatalog.SPACE,
        KeyEvent.KEYCODE_CAPS_LOCK to Win32KeyCatalog.CAPS_LOCK,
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

        KeyEvent.KEYCODE_CTRL_LEFT to Win32KeyCatalog.CTRL,
        KeyEvent.KEYCODE_CTRL_RIGHT to Win32KeyCatalog.CTRL_R,
        KeyEvent.KEYCODE_ALT_LEFT to Win32KeyCatalog.ALT,
        KeyEvent.KEYCODE_ALT_RIGHT to Win32KeyCatalog.ALT_R,
        KeyEvent.KEYCODE_SHIFT_LEFT to Win32KeyCatalog.SHIFT,
        KeyEvent.KEYCODE_SHIFT_RIGHT to Win32KeyCatalog.SHIFT_R,
        KeyEvent.KEYCODE_META_LEFT to Win32KeyCatalog.WIN,
        KeyEvent.KEYCODE_META_RIGHT to Win32KeyCatalog.WIN_R,
    )

    fun mapKeyCode(keyCode: Int): KeySpec? = keyCodeMap[keyCode]

    fun mapKeyEvent(event: KeyEvent): KeySpec? = mapKeyCode(event.keyCode)

    fun extractModifiers(metaState: Int): List<KeySpec> {
        val mods = ArrayList<KeySpec>(4)
        if ((metaState and KeyEvent.META_CTRL_ON) != 0) mods.add(Win32KeyCatalog.CTRL)
        if ((metaState and KeyEvent.META_ALT_ON) != 0) mods.add(Win32KeyCatalog.ALT)
        if ((metaState and KeyEvent.META_SHIFT_ON) != 0) mods.add(Win32KeyCatalog.SHIFT)
        if ((metaState and KeyEvent.META_META_ON) != 0) mods.add(Win32KeyCatalog.WIN)
        return mods
    }
}
