package com.campusstream.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImeSyncEngineTest {

    private sealed class Event {
        data class Key(val sc: Int, val vk: Int, val ext: Boolean, val down: Boolean) : Event()
        data class Combo(val keys: List<Triple<Int, Int, Boolean>>) : Event()
        data class Text(val value: String) : Event()
    }

    private fun createHarness(initialMods: List<KeySpec> = emptyList()): Triple<ImeSyncEngine, MutableList<Event>, MutableList<String>> {
        val events = mutableListOf<Event>()
        val previews = mutableListOf<String>()
        val activeMods = initialMods.toMutableList()
        val engine = ImeSyncEngine(
            sendKey = { sc, vk, ext, down -> events.add(Event.Key(sc, vk, ext, down)) },
            sendKeyCombo = { keys -> events.add(Event.Combo(keys)) },
            sendTextUtf8 = { text -> events.add(Event.Text(text)) },
            getActiveModifiers = { activeMods.toList() },
            clearOneShotModifiers = { activeMods.clear() },
            onComposingChanged = { previews.add(it) },
        )
        return Triple(engine, events, previews)
    }

    @Test
    fun pinyinComposingStaysLocalUntilChineseCommit() {
        val (engine, events, previews) = createHarness()

        assertFalse(engine.onSetComposingText("n"))
        assertFalse(engine.onSetComposingText("ni"))
        assertFalse(engine.onSetComposingText("nihao"))
        assertEquals("nihao", engine.composingText)
        assertTrue(events.isEmpty())

        engine.onCommitText("你好")
        assertEquals("", engine.composingText)
        assertEquals(listOf("n", "ni", "nihao", ""), previews)
        assertEquals(listOf(Event.Text("你好")), events)

        // Subsequent finishComposingText emitted by Sogou/Gboard after commit is a no-op
        engine.onFinishComposingText()
        assertEquals(listOf(Event.Text("你好")), events)
    }

    @Test
    fun finishComposingTextFlushesPendingGboardWeTypeWord() {
        val (engine, events, _) = createHarness()

        engine.onSetComposingText("Campus")
        assertTrue(events.isEmpty())

        engine.onFinishComposingText()
        assertEquals("", engine.composingText)
        assertEquals(listOf(Event.Text("Campus")), events)
    }

    @Test
    fun commitTextSplitsNewlinesAndTabsIntoRealWin32Keys() {
        val (engine, events, _) = createHarness()

        engine.onCommitText("hello\nworld\tok\r\n!")
        assertEquals(
            listOf(
                Event.Text("hello"),
                Event.Key(0x1C, 0x0D, false, true),
                Event.Key(0x1C, 0x0D, false, false),
                Event.Text("world"),
                Event.Key(0x0F, 0x09, false, true),
                Event.Key(0x0F, 0x09, false, false),
                Event.Text("ok"),
                Event.Key(0x1C, 0x0D, false, true),
                Event.Key(0x1C, 0x0D, false, false),
                Event.Text("!"),
            ),
            events,
        )
    }

    @Test
    fun emptyBufferDeleteAndBackspaceSendRealVkBackTaps() {
        val (engine, events, _) = createHarness()

        // Blank buffer deleteSurroundingText(1, 0) -> single VK_BACK tap
        engine.onDeleteSurroundingText(1, 0)
        assertEquals(
            listOf(
                Event.Key(0x0E, 0x08, false, true),
                Event.Key(0x0E, 0x08, false, false),
            ),
            events,
        )

        // Multi-char clamp at 16
        events.clear()
        engine.onDeleteSurroundingText(25, 0)
        assertEquals(32, events.size)
        assertTrue(events.all { it is Event.Key && it.sc == 0x0E && it.vk == 0x08 })

        // When composing buffer is non-empty, trims local composing first without hitting Windows
        events.clear()
        engine.onSetComposingText("ni")
        engine.onDeleteSurroundingText(1, 0)
        assertEquals("n", engine.composingText)
        assertTrue(events.isEmpty())

        engine.onBackspaceKey()
        assertEquals("", engine.composingText)
        assertTrue(events.isEmpty())

        // Now empty -> sends real VK_BACK
        engine.onBackspaceKey()
        assertEquals(
            listOf(
                Event.Key(0x0E, 0x08, false, true),
                Event.Key(0x0E, 0x08, false, false),
            ),
            events,
        )
    }

    @Test
    fun nonShiftModifiersTranslateSingleAsciiCommitAndComposingToCombosAndClearOneShot() {
        val activeMods = mutableListOf(Win32KeyCatalog.CTRL)
        val events = mutableListOf<Event>()
        var clearedCount = 0
        val engine = ImeSyncEngine(
            sendKey = { sc, vk, ext, down -> events.add(Event.Key(sc, vk, ext, down)) },
            sendKeyCombo = { keys -> events.add(Event.Combo(keys)) },
            sendTextUtf8 = { text -> events.add(Event.Text(text)) },
            getActiveModifiers = { activeMods.toList() },
            clearOneShotModifiers = {
                clearedCount++
                activeMods.clear()
            },
        )

        // Ctrl + C via commitText
        engine.onCommitText("c")
        assertEquals(
            listOf(Event.Combo(listOf(Win32KeyCatalog.CTRL.toTriple(), Win32KeyCatalog.C.toTriple()))),
            events,
        )
        assertTrue(activeMods.isEmpty())
        assertEquals(1, clearedCount)

        // Ctrl + V via setComposingText (Gboard composing path on first tap)
        events.clear()
        activeMods.add(Win32KeyCatalog.CTRL)
        assertTrue(engine.onSetComposingText("V")) // auto-cap 'V' should NOT inject Shift!
        assertEquals("", engine.composingText)
        assertEquals(
            listOf(Event.Combo(listOf(Win32KeyCatalog.CTRL.toTriple(), Win32KeyCatalog.V.toTriple()))),
            events,
        )
        assertTrue(activeMods.isEmpty())

        // Shift alone does NOT hijack plain character commits
        events.clear()
        activeMods.add(Win32KeyCatalog.SHIFT)
        engine.onCommitText("A")
        assertEquals(listOf(Event.Text("A")), events)
    }

    @Test
    fun enterKeyFlushesComposingBeforeSendingVkReturn() {
        val (engine, events, _) = createHarness()

        engine.onSetComposingText("echo")
        engine.onEnterKey()

        assertEquals("", engine.composingText)
        assertEquals(
            listOf(
                Event.Text("echo"),
                Event.Key(0x1C, 0x0D, false, true),
                Event.Key(0x1C, 0x0D, false, false),
            ),
            events,
        )
    }
}
