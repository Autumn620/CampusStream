package com.campusstream.android.ui

import android.content.Context
import android.text.Editable
import android.text.InputType
import android.text.Selection
import android.text.SpannableStringBuilder
import android.util.AttributeSet
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.CompletionInfo
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import com.campusstream.android.input.AndroidKeyMapper
import com.campusstream.android.input.ImeSyncEngine
import com.campusstream.android.input.Win32KeyCatalog

/**
 * Transparent 1dp focusable editor bridge that attaches an [ImeSyncEngine] to Android's
 * soft keyboard [InputConnection] without consuming touches on the remote video surface.
 *
 * Uses `TYPE_CLASS_TEXT | TYPE_TEXT_FLAG_MULTI_LINE` (never `VISIBLE_PASSWORD`) and
 * `IME_FLAG_NO_EXTRACT_UI | IME_FLAG_NO_FULLSCREEN` so CJK Pinyin composing works cleanly
 * across Gboard, Sogou, WeType, Samsung, and Xiaomi IMEs without obscuring the remote desktop.
 */
class RemoteImeView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0,
) : View(context, attrs, defStyleAttr) {

    companion object {
        private const val SENTINEL = "                "
    }

    private val imm: InputMethodManager
        get() = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager

    private val editableBuffer = SpannableStringBuilder(SENTINEL).also {
        Selection.setSelection(it, SENTINEL.length)
    }

    private var engine: ImeSyncEngine? = null
    private var activeConnection: RemoteInputConnection? = null

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        isClickable = false
        isLongClickable = false
        alpha = 0f
    }

    fun bindEngine(syncEngine: ImeSyncEngine) {
        engine = syncEngine
    }

    override fun onCheckIsTextEditor(): Boolean = true

    override fun dispatchTouchEvent(event: MotionEvent?): Boolean = false

    override fun onTouchEvent(event: MotionEvent?): Boolean = false

    fun showKeyboard() {
        isFocusable = true
        isFocusableInTouchMode = true
        if (!hasFocus()) {
            requestFocus()
        }
        resetEditableToSentinel(notifyImm = false)
        post {
            if (!hasFocus()) requestFocus()
            if (!imm.isActive(this)) {
                imm.restartInput(this)
            }
            if (!imm.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)) {
                imm.showSoftInput(this, 0)
            }
        }
    }

    fun hideKeyboard() {
        engine?.onFinishComposingText()
        resetEditableToSentinel(notifyImm = false)
        imm.hideSoftInputFromWindow(windowToken, 0)
        clearFocus()
    }

    fun restartImeSession() {
        resetEditableToSentinel(notifyImm = false)
        imm.restartInput(this)
    }

    private fun resetEditableToSentinel(notifyImm: Boolean) {
        BaseInputConnection.removeComposingSpans(editableBuffer)
        if (editableBuffer.toString() != SENTINEL) {
            editableBuffer.replace(0, editableBuffer.length, SENTINEL)
        }
        Selection.setSelection(editableBuffer, SENTINEL.length)
        if (notifyImm && imm.isActive(this)) {
            imm.updateSelection(this, SENTINEL.length, SENTINEL.length, -1, -1)
        }
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        outAttrs.imeOptions = EditorInfo.IME_ACTION_NONE or
            EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN
        outAttrs.initialSelStart = Selection.getSelectionStart(editableBuffer).coerceAtLeast(0)
        outAttrs.initialSelEnd = Selection.getSelectionEnd(editableBuffer).coerceAtLeast(0)
        return RemoteInputConnection().also { activeConnection = it }
    }

    private inner class RemoteInputConnection : BaseInputConnection(this@RemoteImeView, true) {
        private var batchDepth = 0
        private var needsSentinelReset = false

        override fun getEditable(): Editable = editableBuffer

        override fun beginBatchEdit(): Boolean {
            batchDepth++
            return super.beginBatchEdit()
        }

        override fun endBatchEdit(): Boolean {
            val res = super.endBatchEdit()
            if (batchDepth > 0) batchDepth--
            maybeResetSentinel()
            return res
        }

        private fun maybeResetSentinel() {
            if (batchDepth > 0 || !needsSentinelReset) return
            if (engine?.composingText?.isNotEmpty() == true) return
            needsSentinelReset = false
            resetEditableToSentinel(notifyImm = true)
        }

        override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
            val str = text?.toString().orEmpty()
            val eng = engine
            if (eng != null && eng.onSetComposingText(str)) {
                resetEditableToSentinel(notifyImm = true)
                return true
            }
            return super.setComposingText(text, newCursorPosition)
        }

        override fun setComposingRegion(start: Int, end: Int): Boolean {
            // Keep sentinel buffer isolated so IMEs never re-compose already committed text.
            return true
        }

        override fun finishComposingText(): Boolean {
            val res = super.finishComposingText()
            engine?.onFinishComposingText()
            needsSentinelReset = true
            maybeResetSentinel()
            return res
        }

        override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
            val str = text?.toString().orEmpty()
            val res = super.commitText(text, newCursorPosition)
            engine?.onCommitText(str)
            needsSentinelReset = true
            maybeResetSentinel()
            return res
        }

        override fun commitCompletion(text: CompletionInfo?): Boolean {
            val str = text?.text?.toString().orEmpty()
            if (str.isNotEmpty()) {
                engine?.onCommitText(str)
                needsSentinelReset = true
                maybeResetSentinel()
            }
            return true
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            val res = super.deleteSurroundingText(beforeLength, afterLength)
            if (beforeLength > 0) {
                engine?.onDeleteSurroundingText(beforeLength, afterLength)
            }
            needsSentinelReset = true
            maybeResetSentinel()
            return res
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
            val res = super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
            if (beforeLength > 0) {
                engine?.onDeleteSurroundingText(beforeLength, afterLength)
            }
            needsSentinelReset = true
            maybeResetSentinel()
            return res
        }

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            val eng = engine ?: return super.sendKeyEvent(event)
            val code = event.keyCode
            when (code) {
                KeyEvent.KEYCODE_DEL -> {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        eng.onBackspaceKey()
                        needsSentinelReset = true
                        maybeResetSentinel()
                    }
                    return true
                }
                KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        eng.onEnterKey()
                        needsSentinelReset = true
                        maybeResetSentinel()
                    }
                    return true
                }
                KeyEvent.KEYCODE_FORWARD_DEL -> {
                    if (event.action == KeyEvent.ACTION_DOWN) eng.onSpecialKey(Win32KeyCatalog.DELETE)
                    return true
                }
                KeyEvent.KEYCODE_TAB -> {
                    if (event.action == KeyEvent.ACTION_DOWN) eng.onSpecialKey(Win32KeyCatalog.TAB)
                    return true
                }
                KeyEvent.KEYCODE_ESCAPE -> {
                    if (event.action == KeyEvent.ACTION_DOWN) eng.onSpecialKey(Win32KeyCatalog.ESC)
                    return true
                }
            }

            val spec = AndroidKeyMapper.mapKeyEvent(event)
            if (spec != null && !spec.isModifier) {
                if (event.action == KeyEvent.ACTION_DOWN) {
                    val uni = event.unicodeChar
                    val hasRealMod = event.isCtrlPressed || event.isAltPressed || event.isMetaPressed
                    if (!hasRealMod && uni > 0 && (uni and KeyCharacterMap.COMBINING_ACCENT) == 0) {
                        val ch = uni.toChar()
                        if (!ch.isISOControl()) {
                            eng.onCommitText(ch.toString())
                            needsSentinelReset = true
                            maybeResetSentinel()
                            return true
                        }
                    }
                    eng.onSpecialKey(spec)
                    needsSentinelReset = true
                    maybeResetSentinel()
                }
                return true
            }
            return super.sendKeyEvent(event)
        }

        override fun performEditorAction(editorAction: Int): Boolean {
            when (editorAction) {
                EditorInfo.IME_ACTION_DONE,
                EditorInfo.IME_ACTION_GO,
                EditorInfo.IME_ACTION_SEND,
                EditorInfo.IME_ACTION_SEARCH,
                EditorInfo.IME_ACTION_NEXT -> {
                    engine?.onEnterKey()
                    needsSentinelReset = true
                    maybeResetSentinel()
                    return true
                }
            }
            return super.performEditorAction(editorAction)
        }
    }
}
