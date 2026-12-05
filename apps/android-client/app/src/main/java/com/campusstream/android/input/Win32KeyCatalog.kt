package com.campusstream.android.input

import org.json.JSONObject

enum class KeyCategory(val displayName: String) {
    MODIFIER("修饰键"),
    COMMON("常用控制"),
    LETTER("字母 A-Z"),
    NUMBER_SYMBOL("数字/符号"),
    FUNCTION("F1-F12"),
    NAV_EDIT("方向/编辑"),
}

data class KeySpec(
    val id: String,
    val scancode: Int,
    val vk: Int,
    val extended: Boolean = false,
    val label: String = id,
    val category: KeyCategory = KeyCategory.COMMON,
    val isModifier: Boolean = false,
) {
    fun toTriple(): Triple<Int, Int, Boolean> = Triple(scancode, vk, extended)

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("scancode", scancode)
        .put("vk", vk)
        .put("extended", extended)
        .put("label", label)
        .put("category", category.name)
        .put("isModifier", isModifier)

    companion object {
        fun fromJson(obj: JSONObject): KeySpec? {
            val id = obj.optString("id", "").trim()
            val sc = obj.optInt("scancode", -1)
            val vk = obj.optInt("vk", -1)
            if (id.isNotEmpty() && (sc < 0 || vk < 0)) {
                return Win32KeyCatalog.findById(id)
            }
            if (sc < 0 || vk < 0) return null
            val catName = obj.optString("category", KeyCategory.COMMON.name)
            val cat = KeyCategory.entries.firstOrNull { it.name == catName } ?: KeyCategory.COMMON
            return KeySpec(
                id = id.ifEmpty { "KEY_${vk}" },
                scancode = sc,
                vk = vk,
                extended = obj.optBoolean("extended", false),
                label = obj.optString("label", id.ifEmpty { "Key" }),
                category = cat,
                isModifier = obj.optBoolean("isModifier", false),
            )
        }
    }
}

data class AsciiKeyLookup(
    val key: KeySpec,
    val requiresShift: Boolean = false,
)

/**
 * Pure-Kotlin catalog of Win32 PS/2 Set-1 scancodes, virtual key codes, extended flags,
 * categories, and ASCII-to-Win32 lookup for combo shortcuts and IME synchronization.
 */
object Win32KeyCatalog {

    // Modifiers
    val CTRL = KeySpec("CTRL", 0x1D, 0xA2, false, "Ctrl", KeyCategory.MODIFIER, isModifier = true)
    val CTRL_R = KeySpec("CTRL_R", 0x1D, 0xA3, true, "RCtrl", KeyCategory.MODIFIER, isModifier = true)
    val ALT = KeySpec("ALT", 0x38, 0xA4, false, "Alt", KeyCategory.MODIFIER, isModifier = true)
    val ALT_R = KeySpec("ALT_R", 0x38, 0xA5, true, "RAlt", KeyCategory.MODIFIER, isModifier = true)
    val SHIFT = KeySpec("SHIFT", 0x2A, 0xA0, false, "Shift", KeyCategory.MODIFIER, isModifier = true)
    val SHIFT_R = KeySpec("SHIFT_R", 0x36, 0xA1, false, "RShift", KeyCategory.MODIFIER, isModifier = true)
    val WIN = KeySpec("WIN", 0x5B, 0x5B, true, "Win", KeyCategory.MODIFIER, isModifier = true)
    val WIN_R = KeySpec("WIN_R", 0x5C, 0x5C, true, "RWin", KeyCategory.MODIFIER, isModifier = true)

    // Common Control
    val ESC = KeySpec("ESC", 0x01, 0x1B, false, "Esc", KeyCategory.COMMON)
    val TAB = KeySpec("TAB", 0x0F, 0x09, false, "Tab", KeyCategory.COMMON)
    val ENTER = KeySpec("ENTER", 0x1C, 0x0D, false, "Enter", KeyCategory.COMMON)
    val BACKSPACE = KeySpec("BACKSPACE", 0x0E, 0x08, false, "Backspace", KeyCategory.COMMON)
    val SPACE = KeySpec("SPACE", 0x39, 0x20, false, "Space", KeyCategory.COMMON)
    val CAPS_LOCK = KeySpec("CAPS_LOCK", 0x3A, 0x14, false, "CapsLock", KeyCategory.COMMON)
    val PRINT_SCREEN = KeySpec("PRINT_SCREEN", 0x37, 0x2C, true, "PrtSc", KeyCategory.COMMON)
    val PAUSE = KeySpec("PAUSE", 0x45, 0x13, false, "Pause", KeyCategory.COMMON)
    val APPS = KeySpec("APPS", 0x5D, 0x5D, true, "Menu", KeyCategory.COMMON)

    // Navigation & Editing
    val DELETE = KeySpec("DELETE", 0x53, 0x2E, true, "Del", KeyCategory.NAV_EDIT)
    val INSERT = KeySpec("INSERT", 0x52, 0x2D, true, "Ins", KeyCategory.NAV_EDIT)
    val HOME = KeySpec("HOME", 0x47, 0x24, true, "Home", KeyCategory.NAV_EDIT)
    val END = KeySpec("END", 0x4F, 0x23, true, "End", KeyCategory.NAV_EDIT)
    val PAGE_UP = KeySpec("PAGE_UP", 0x49, 0x21, true, "PgUp", KeyCategory.NAV_EDIT)
    val PAGE_DOWN = KeySpec("PAGE_DOWN", 0x51, 0x22, true, "PgDn", KeyCategory.NAV_EDIT)
    val LEFT = KeySpec("LEFT", 0x4B, 0x25, true, "←", KeyCategory.NAV_EDIT)
    val UP = KeySpec("UP", 0x48, 0x26, true, "↑", KeyCategory.NAV_EDIT)
    val DOWN = KeySpec("DOWN", 0x50, 0x28, true, "↓", KeyCategory.NAV_EDIT)
    val RIGHT = KeySpec("RIGHT", 0x4D, 0x27, true, "→", KeyCategory.NAV_EDIT)

    // Letters A-Z
    val A = KeySpec("A", 0x1E, 0x41, false, "A", KeyCategory.LETTER)
    val B = KeySpec("B", 0x30, 0x42, false, "B", KeyCategory.LETTER)
    val C = KeySpec("C", 0x2E, 0x43, false, "C", KeyCategory.LETTER)
    val D = KeySpec("D", 0x20, 0x44, false, "D", KeyCategory.LETTER)
    val E = KeySpec("E", 0x12, 0x45, false, "E", KeyCategory.LETTER)
    val F = KeySpec("F", 0x21, 0x46, false, "F", KeyCategory.LETTER)
    val G = KeySpec("G", 0x22, 0x47, false, "G", KeyCategory.LETTER)
    val H = KeySpec("H", 0x23, 0x48, false, "H", KeyCategory.LETTER)
    val I = KeySpec("I", 0x17, 0x49, false, "I", KeyCategory.LETTER)
    val J = KeySpec("J", 0x24, 0x4A, false, "J", KeyCategory.LETTER)
    val K = KeySpec("K", 0x25, 0x4B, false, "K", KeyCategory.LETTER)
    val L = KeySpec("L", 0x26, 0x4C, false, "L", KeyCategory.LETTER)
    val M = KeySpec("M", 0x32, 0x4D, false, "M", KeyCategory.LETTER)
    val N = KeySpec("N", 0x31, 0x4E, false, "N", KeyCategory.LETTER)
    val O = KeySpec("O", 0x18, 0x4F, false, "O", KeyCategory.LETTER)
    val P = KeySpec("P", 0x19, 0x50, false, "P", KeyCategory.LETTER)
    val Q = KeySpec("Q", 0x10, 0x51, false, "Q", KeyCategory.LETTER)
    val R = KeySpec("R", 0x13, 0x52, false, "R", KeyCategory.LETTER)
    val S = KeySpec("S", 0x1F, 0x53, false, "S", KeyCategory.LETTER)
    val T = KeySpec("T", 0x14, 0x54, false, "T", KeyCategory.LETTER)
    val U = KeySpec("U", 0x16, 0x55, false, "U", KeyCategory.LETTER)
    val V = KeySpec("V", 0x2F, 0x56, false, "V", KeyCategory.LETTER)
    val W = KeySpec("W", 0x11, 0x57, false, "W", KeyCategory.LETTER)
    val X = KeySpec("X", 0x2D, 0x58, false, "X", KeyCategory.LETTER)
    val Y = KeySpec("Y", 0x15, 0x59, false, "Y", KeyCategory.LETTER)
    val Z = KeySpec("Z", 0x2C, 0x5A, false, "Z", KeyCategory.LETTER)

    // Digits 0-9
    val DIGIT_1 = KeySpec("1", 0x02, 0x31, false, "1", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_2 = KeySpec("2", 0x03, 0x32, false, "2", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_3 = KeySpec("3", 0x04, 0x33, false, "3", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_4 = KeySpec("4", 0x05, 0x34, false, "4", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_5 = KeySpec("5", 0x06, 0x35, false, "5", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_6 = KeySpec("6", 0x07, 0x36, false, "6", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_7 = KeySpec("7", 0x08, 0x37, false, "7", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_8 = KeySpec("8", 0x09, 0x38, false, "8", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_9 = KeySpec("9", 0x0A, 0x39, false, "9", KeyCategory.NUMBER_SYMBOL)
    val DIGIT_0 = KeySpec("0", 0x0B, 0x30, false, "0", KeyCategory.NUMBER_SYMBOL)

    // Common Symbols
    val MINUS = KeySpec("MINUS", 0x0C, 0xBD, false, "-", KeyCategory.NUMBER_SYMBOL)
    val EQUAL = KeySpec("EQUAL", 0x0D, 0xBB, false, "=", KeyCategory.NUMBER_SYMBOL)
    val BRACKET_LEFT = KeySpec("BRACKET_LEFT", 0x1A, 0xDB, false, "[", KeyCategory.NUMBER_SYMBOL)
    val BRACKET_RIGHT = KeySpec("BRACKET_RIGHT", 0x1B, 0xDD, false, "]", KeyCategory.NUMBER_SYMBOL)
    val BACKSLASH = KeySpec("BACKSLASH", 0x2B, 0xDC, false, "\\", KeyCategory.NUMBER_SYMBOL)
    val SEMICOLON = KeySpec("SEMICOLON", 0x27, 0xBA, false, ";", KeyCategory.NUMBER_SYMBOL)
    val QUOTE = KeySpec("QUOTE", 0x28, 0xDE, false, "'", KeyCategory.NUMBER_SYMBOL)
    val BACKQUOTE = KeySpec("BACKQUOTE", 0x29, 0xC0, false, "`", KeyCategory.NUMBER_SYMBOL)
    val COMMA = KeySpec("COMMA", 0x33, 0xBC, false, ",", KeyCategory.NUMBER_SYMBOL)
    val PERIOD = KeySpec("PERIOD", 0x34, 0xBE, false, ".", KeyCategory.NUMBER_SYMBOL)
    val SLASH = KeySpec("SLASH", 0x35, 0xBF, false, "/", KeyCategory.NUMBER_SYMBOL)

    // Function Keys F1-F12
    val F1 = KeySpec("F1", 0x3B, 0x70, false, "F1", KeyCategory.FUNCTION)
    val F2 = KeySpec("F2", 0x3C, 0x71, false, "F2", KeyCategory.FUNCTION)
    val F3 = KeySpec("F3", 0x3D, 0x72, false, "F3", KeyCategory.FUNCTION)
    val F4 = KeySpec("F4", 0x3E, 0x73, false, "F4", KeyCategory.FUNCTION)
    val F5 = KeySpec("F5", 0x3F, 0x74, false, "F5", KeyCategory.FUNCTION)
    val F6 = KeySpec("F6", 0x40, 0x75, false, "F6", KeyCategory.FUNCTION)
    val F7 = KeySpec("F7", 0x41, 0x76, false, "F7", KeyCategory.FUNCTION)
    val F8 = KeySpec("F8", 0x42, 0x77, false, "F8", KeyCategory.FUNCTION)
    val F9 = KeySpec("F9", 0x43, 0x78, false, "F9", KeyCategory.FUNCTION)
    val F10 = KeySpec("F10", 0x44, 0x79, false, "F10", KeyCategory.FUNCTION)
    val F11 = KeySpec("F11", 0x57, 0x7A, false, "F11", KeyCategory.FUNCTION)
    val F12 = KeySpec("F12", 0x58, 0x7B, false, "F12", KeyCategory.FUNCTION)

    val MODIFIERS: List<KeySpec> = listOf(CTRL, ALT, SHIFT, WIN)

    val ALL_PRIMARY_KEYS: List<KeySpec> = listOf(
        // Common
        ESC, TAB, ENTER, BACKSPACE, SPACE, PRINT_SCREEN, CAPS_LOCK, PAUSE, APPS,
        // Nav / Edit
        DELETE, INSERT, HOME, END, PAGE_UP, PAGE_DOWN, LEFT, UP, DOWN, RIGHT,
        // Letters
        A, B, C, D, E, F, G, H, I, J, K, L, M,
        N, O, P, Q, R, S, T, U, V, W, X, Y, Z,
        // Digits & Symbols
        DIGIT_1, DIGIT_2, DIGIT_3, DIGIT_4, DIGIT_5,
        DIGIT_6, DIGIT_7, DIGIT_8, DIGIT_9, DIGIT_0,
        MINUS, EQUAL, BRACKET_LEFT, BRACKET_RIGHT, BACKSLASH,
        SEMICOLON, QUOTE, BACKQUOTE, COMMA, PERIOD, SLASH,
        // Function
        F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12,
    )

    val ALL_KEYS: List<KeySpec> = MODIFIERS + listOf(CTRL_R, ALT_R, SHIFT_R, WIN_R) + ALL_PRIMARY_KEYS

    private val byId: Map<String, KeySpec> = ALL_KEYS.associateBy { it.id.uppercase() }

    private val letterByChar: Map<Char, KeySpec> = mapOf(
        'a' to A, 'b' to B, 'c' to C, 'd' to D, 'e' to E, 'f' to F, 'g' to G,
        'h' to H, 'i' to I, 'j' to J, 'k' to K, 'l' to L, 'm' to M, 'n' to N,
        'o' to O, 'p' to P, 'q' to Q, 'r' to R, 's' to S, 't' to T, 'u' to U,
        'v' to V, 'w' to W, 'x' to X, 'y' to Y, 'z' to Z,
    )

    private val digitByChar: Map<Char, KeySpec> = mapOf(
        '0' to DIGIT_0, '1' to DIGIT_1, '2' to DIGIT_2, '3' to DIGIT_3, '4' to DIGIT_4,
        '5' to DIGIT_5, '6' to DIGIT_6, '7' to DIGIT_7, '8' to DIGIT_8, '9' to DIGIT_9,
    )

    private val unshiftedSymbolByChar: Map<Char, KeySpec> = mapOf(
        ' ' to SPACE,
        '\n' to ENTER,
        '\r' to ENTER,
        '\t' to TAB,
        '-' to MINUS,
        '=' to EQUAL,
        '[' to BRACKET_LEFT,
        ']' to BRACKET_RIGHT,
        '\\' to BACKSLASH,
        ';' to SEMICOLON,
        '\'' to QUOTE,
        '`' to BACKQUOTE,
        ',' to COMMA,
        '.' to PERIOD,
        '/' to SLASH,
    )

    private val shiftedSymbolByChar: Map<Char, KeySpec> = mapOf(
        '!' to DIGIT_1,
        '@' to DIGIT_2,
        '#' to DIGIT_3,
        '$' to DIGIT_4,
        '%' to DIGIT_5,
        '^' to DIGIT_6,
        '&' to DIGIT_7,
        '*' to DIGIT_8,
        '(' to DIGIT_9,
        ')' to DIGIT_0,
        '_' to MINUS,
        '+' to EQUAL,
        '{' to BRACKET_LEFT,
        '}' to BRACKET_RIGHT,
        '|' to BACKSLASH,
        ':' to SEMICOLON,
        '"' to QUOTE,
        '~' to BACKQUOTE,
        '<' to COMMA,
        '>' to PERIOD,
        '?' to SLASH,
    )

    fun findById(id: String): KeySpec? = byId[id.trim().uppercase()]

    fun keysInCategory(category: KeyCategory): List<KeySpec> =
        if (category == KeyCategory.MODIFIER) MODIFIERS else ALL_PRIMARY_KEYS.filter { it.category == category }

    fun targetCategories(): List<KeyCategory> = listOf(
        KeyCategory.COMMON,
        KeyCategory.LETTER,
        KeyCategory.NUMBER_SYMBOL,
        KeyCategory.FUNCTION,
        KeyCategory.NAV_EDIT,
    )

    /**
     * Looks up a single ASCII character (including `\n`, `\t`, space, letters, digits, symbols)
     * for dispatching `Ctrl+<char>`, `Alt+<char>`, or `Win+<char>` combos.
     * Note: uppercase `'A'..'Z'` map directly without forcing `requiresShift = true` so
     * mobile soft-keyboard auto-capitalization never turns `Ctrl+C` into `Ctrl+Shift+C`.
     */
    fun lookupAsciiChar(ch: Char): AsciiKeyLookup? {
        letterByChar[ch.lowercaseChar()]?.let { return AsciiKeyLookup(it, requiresShift = false) }
        digitByChar[ch]?.let { return AsciiKeyLookup(it, requiresShift = false) }
        unshiftedSymbolByChar[ch]?.let { return AsciiKeyLookup(it, requiresShift = false) }
        shiftedSymbolByChar[ch]?.let { return AsciiKeyLookup(it, requiresShift = true) }
        return null
    }

    fun formatComboLabel(keys: List<KeySpec>): String = keys.joinToString("+") { it.label }
}
