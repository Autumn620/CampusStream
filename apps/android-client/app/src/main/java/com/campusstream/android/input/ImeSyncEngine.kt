package com.campusstream.android.input

/**
 * Pure-Kotlin real-time IME synchronization engine.
 *
 * Buffers local Pinyin/composition pre-edit text cleanly until committed, maps
 * single-character ASCII shortcuts when non-Shift sticky/one-shot modifiers are active,
 * splits newline/tab commits into real Win32 key taps + UTF-8 text chunks, and translates
 * empty-buffer Backspace/Delete events into real `VK_BACK` key taps on Windows.
 */
class ImeSyncEngine(
    private val sendKey: (scancode: Int, vk: Int, extended: Boolean, down: Boolean) -> Unit,
    private val sendKeyCombo: (keys: List<Triple<Int, Int, Boolean>>) -> Unit,
    private val sendTextUtf8: (text: String) -> Unit,
    private val getActiveModifiers: () -> List<KeySpec> = { emptyList() },
    private val clearOneShotModifiers: () -> Unit = {},
    private val onComposingChanged: (String) -> Unit = {},
) {
    var composingText: String = ""
        private set

    private fun setComposingInternal(value: String) {
        if (composingText != value) {
            composingText = value
            onComposingChanged(value)
        }
    }

    private fun hasNonShiftActiveModifier(): Boolean =
        getActiveModifiers().any { it.id != Win32KeyCatalog.SHIFT.id && it.id != Win32KeyCatalog.SHIFT_R.id }

    private fun tapKey(key: KeySpec) {
        sendKey(key.scancode, key.vk, key.extended, true)
        sendKey(key.scancode, key.vk, key.extended, false)
    }

    private fun dispatchSpecialOrComboKey(key: KeySpec) {
        val activeMods = getActiveModifiers()
        if (activeMods.isNotEmpty()) {
            val combo = ArrayList<Triple<Int, Int, Boolean>>(activeMods.size + 1)
            for (m in activeMods) {
                combo.add(m.toTriple())
            }
            combo.add(key.toTriple())
            sendKeyCombo(combo)
            clearOneShotModifiers()
        } else {
            tapKey(key)
        }
    }

    /**
     * Updates the local composing buffer (e.g. Pinyin `"nihao"`).
     * If a non-Shift modifier (`Ctrl`/`Alt`/`Win`) is active and the IME starts composing a
     * single ASCII character (like Gboard composing `'c'` on first tap), immediately dispatches
     * the shortcut combo so `Ctrl+C` fires without waiting for Space/commit.
     *
     * @return `true` if consumed immediately as a modifier shortcut combo.
     */
    fun onSetComposingText(text: String): Boolean {
        if (text.length == 1 && hasNonShiftActiveModifier()) {
            val lookup = Win32KeyCatalog.lookupAsciiChar(text[0])
            if (lookup != null) {
                setComposingInternal("")
                dispatchComboForLookup(lookup)
                return true
            }
        }
        setComposingInternal(text)
        return false
    }

    private fun dispatchComboForLookup(lookup: AsciiKeyLookup) {
        val activeMods = getActiveModifiers()
        val combo = ArrayList<Triple<Int, Int, Boolean>>(activeMods.size + 2)
        for (m in activeMods) {
            combo.add(m.toTriple())
        }
        if (lookup.requiresShift && activeMods.none {
                it.id == Win32KeyCatalog.SHIFT.id || it.id == Win32KeyCatalog.SHIFT_R.id
            }
        ) {
            combo.add(Win32KeyCatalog.SHIFT.toTriple())
        }
        combo.add(lookup.key.toTriple())
        sendKeyCombo(combo)
        clearOneShotModifiers()
    }

    /**
     * Commits finalized text from the IME (or inline draft box).
     */
    fun onCommitText(text: String) {
        setComposingInternal("")
        if (text.isEmpty()) return

        if (text.length == 1 && hasNonShiftActiveModifier()) {
            val lookup = Win32KeyCatalog.lookupAsciiChar(text[0])
            if (lookup != null) {
                dispatchComboForLookup(lookup)
                return
            }
        }

        sendPlainText(text)
    }

    /**
     * Splits [text] around `\r\n` / `\n` / `\t` to emit real `VK_RETURN` / `VK_TAB`
     * key taps alongside `sendTextUtf8(...)` chunks without shortcut interception.
     */
    fun sendPlainText(text: String) {
        if (text.isEmpty()) return
        val buf = StringBuilder()
        var i = 0
        while (i < text.length) {
            val ch = text[i]
            when (ch) {
                '\r' -> {
                    if (buf.isNotEmpty()) {
                        sendTextUtf8(buf.toString())
                        buf.setLength(0)
                    }
                    if (i + 1 < text.length && text[i + 1] == '\n') {
                        i++
                    }
                    tapKey(Win32KeyCatalog.ENTER)
                }
                '\n' -> {
                    if (buf.isNotEmpty()) {
                        sendTextUtf8(buf.toString())
                        buf.setLength(0)
                    }
                    tapKey(Win32KeyCatalog.ENTER)
                }
                '\t' -> {
                    if (buf.isNotEmpty()) {
                        sendTextUtf8(buf.toString())
                        buf.setLength(0)
                    }
                    tapKey(Win32KeyCatalog.TAB)
                }
                else -> buf.append(ch)
            }
            i++
        }
        if (buf.isNotEmpty()) {
            sendTextUtf8(buf.toString())
        }
    }

    /**
     * Flushes any pending composing text when the IME finishes composition without calling
     * `commitText` (common with Gboard / WeType English word typing).
     */
    fun onFinishComposingText() {
        val pending = composingText
        if (pending.isEmpty()) return
        onCommitText(pending)
    }

    /**
     * Handles `InputConnection.deleteSurroundingText(before, after)`.
     * Trims the local composing buffer first if non-empty; otherwise emits
     * `before.coerceIn(1, 16)` real `VK_BACK` key taps to Windows.
     */
    fun onDeleteSurroundingText(beforeLength: Int, @Suppress("UNUSED_PARAMETER") afterLength: Int = 0) {
        if (beforeLength <= 0) return
        if (composingText.isNotEmpty()) {
            val drop = beforeLength.coerceAtMost(composingText.length)
            setComposingInternal(composingText.dropLast(drop))
            return
        }
        val count = beforeLength.coerceIn(1, 16)
        repeat(count) {
            dispatchSpecialOrComboKey(Win32KeyCatalog.BACKSPACE)
        }
    }

    /**
     * Handles Backspace `KEYCODE_DEL`.
     */
    fun onBackspaceKey() {
        if (composingText.isNotEmpty()) {
            setComposingInternal(composingText.dropLast(1))
            return
        }
        dispatchSpecialOrComboKey(Win32KeyCatalog.BACKSPACE)
    }

    /**
     * Flushes pending composing text (if any) and sends a real `VK_RETURN` tap
     * (respecting active sticky/one-shot modifiers such as `Shift+Enter` or `Ctrl+Enter`).
     */
    fun onEnterKey() {
        if (composingText.isNotEmpty()) {
            onFinishComposingText()
        }
        dispatchSpecialOrComboKey(Win32KeyCatalog.ENTER)
    }

    /**
     * Dispatches a non-text Win32 special key (e.g. Tab, Esc, Arrows, ForwardDel),
     * combining with active modifiers and consuming one-shot modifiers.
     */
    fun onSpecialKey(key: KeySpec) {
        if (composingText.isNotEmpty()) {
            onFinishComposingText()
        }
        dispatchSpecialOrComboKey(key)
    }

    /**
     * Clears any local composing state (for instance when switching modes or closing session).
     */
    fun resetComposing() {
        setComposingInternal("")
    }
}
