package com.campusstream.android.storage

import com.campusstream.android.input.Win32KeyCatalog
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CustomHotkeyStoreTest {

    private class InMemoryBackend : CustomHotkeyStore.StorageBackend {
        private val map = HashMap<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String) {
            map[key] = value
        }
    }

    @Test
    fun preloadsExpectedDefaultsAndPinnedFavorites() {
        val store = CustomHotkeyStore.forTesting(InMemoryBackend())
        val all = store.list()
        val pinned = store.pinned()

        assertTrue(all.size >= 18)
        assertEquals(
            listOf("Esc", "Tab", "Alt+Tab", "Ctrl+C", "Ctrl+V", "Ctrl+Z"),
            pinned.map { it.label },
        )
        val labels = all.map { it.label }.toSet()
        for (expected in listOf(
            "Esc", "Tab", "Enter", "退格", "Win", "Alt+Tab", "Win+D",
            "Ctrl+C", "Ctrl+V", "Ctrl+Z", "Ctrl+A", "Ctrl+S",
            "Ctrl+Shift+Esc", "Alt+F4", "Win+Shift+S", "←", "↑", "↓", "→",
        )) {
            assertTrue("Missing built-in hotkey $expected", expected in labels)
        }
    }

    @Test
    fun crudPinMovePersistenceRoundTripAndResetDefaultsWork() {
        val backend = InMemoryBackend()
        val store = CustomHotkeyStore.forTesting(backend)
        val initialSize = store.list().size

        // Add with blank label -> auto-generated from keys
        val custom = CustomHotkey(
            id = "custom_ide_format",
            label = "",
            keys = listOf(Win32KeyCatalog.SHIFT, Win32KeyCatalog.ALT, Win32KeyCatalog.F),
            category = "IDE",
            pinnedToBar = true,
            builtIn = false,
        )
        val afterAdd = store.addOrUpdate(custom)
        assertEquals(initialSize + 1, afterAdd.size)
        val added = afterAdd.last()
        assertEquals("Shift+Alt+F", added.label)
        assertTrue(added.pinnedToBar)

        // Update existing label in place
        store.addOrUpdate(added.copy(label = "格式化代码"))
        val reloaded = CustomHotkeyStore.forTesting(backend)
        assertEquals("格式化代码", reloaded.list().first { it.id == "custom_ide_format" }.label)

        // Toggle pin
        reloaded.togglePin("custom_ide_format")
        assertFalse(reloaded.list().first { it.id == "custom_ide_format" }.pinnedToBar)
        assertFalse(reloaded.pinned().any { it.id == "custom_ide_format" })

        // Reorder move
        val lastIdx = reloaded.list().lastIndex
        reloaded.move(lastIdx, 0)
        assertEquals("custom_ide_format", reloaded.list().first().id)

        // Delete
        reloaded.delete("custom_ide_format")
        assertFalse(reloaded.list().any { it.id == "custom_ide_format" })

        // JSON list encode/decode round-trip
        val encoded = CustomHotkeyStore.encodeList(reloaded.list())
        val decoded = CustomHotkeyStore.decodeList(encoded)
        assertEquals(reloaded.list(), decoded)

        // Reset defaults
        val reset = reloaded.resetDefaults()
        assertEquals(CustomHotkeyStore.defaultHotkeys(), reset)
    }
}
