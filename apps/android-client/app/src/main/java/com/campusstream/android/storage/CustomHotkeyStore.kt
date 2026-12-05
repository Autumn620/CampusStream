package com.campusstream.android.storage

import android.content.Context
import com.campusstream.android.input.KeySpec
import com.campusstream.android.input.Win32KeyCatalog
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class CustomHotkey(
    val id: String,
    val label: String,
    val keys: List<KeySpec>,
    val category: String = "自定义",
    val pinnedToBar: Boolean = false,
    val builtIn: Boolean = false,
) {
    fun toTripleList(): List<Triple<Int, Int, Boolean>> = keys.map { it.toTriple() }

    fun toJson(): JSONObject {
        val arr = JSONArray()
        for (k in keys) {
            arr.put(k.toJson())
        }
        return JSONObject()
            .put("id", id)
            .put("label", label)
            .put("keys", arr)
            .put("category", category)
            .put("pinnedToBar", pinnedToBar)
            .put("builtIn", builtIn)
    }

    companion object {
        fun fromJson(obj: JSONObject): CustomHotkey? {
            val keysArr = obj.optJSONArray("keys") ?: return null
            val keys = ArrayList<KeySpec>(keysArr.length())
            for (i in 0 until keysArr.length()) {
                val kObj = keysArr.optJSONObject(i) ?: continue
                val spec = KeySpec.fromJson(kObj) ?: continue
                keys.add(spec)
            }
            if (keys.isEmpty()) return null
            val id = obj.optString("id", "").trim().ifEmpty { "hk_${UUID.randomUUID()}" }
            val rawLabel = obj.optString("label", "").trim()
            val label = rawLabel.ifEmpty { Win32KeyCatalog.formatComboLabel(keys) }
            return CustomHotkey(
                id = id,
                label = label,
                keys = keys,
                category = obj.optString("category", "自定义").ifBlank { "自定义" },
                pinnedToBar = obj.optBoolean("pinnedToBar", false),
                builtIn = obj.optBoolean("builtIn", false),
            )
        }
    }
}

/**
 * Persistent store for user-customizable and built-in hotkeys (`campus_custom_hotkeys`).
 */
class CustomHotkeyStore internal constructor(private val backend: StorageBackend) {

    interface StorageBackend {
        fun getString(key: String): String?
        fun putString(key: String, value: String)
    }

    private class SharedPrefsBackend(context: Context) : StorageBackend {
        private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        override fun getString(key: String): String? = prefs.getString(key, null)
        override fun putString(key: String, value: String) {
            prefs.edit().putString(key, value).apply()
        }
    }

    constructor(context: Context) : this(SharedPrefsBackend(context))

    fun list(): List<CustomHotkey> {
        val raw = backend.getString(KEY_HOTKEYS_JSON)
        if (raw.isNullOrBlank()) {
            val defaults = defaultHotkeys()
            saveAll(defaults)
            return defaults
        }
        return decodeList(raw)
    }

    fun pinned(): List<CustomHotkey> = list().filter { it.pinnedToBar }

    fun addOrUpdate(hotkey: CustomHotkey): List<CustomHotkey> {
        val cleanKeys = hotkey.keys
        if (cleanKeys.isEmpty()) return list()
        val cleanId = hotkey.id.trim().ifEmpty { "custom_${UUID.randomUUID()}" }
        val cleanLabel = hotkey.label.trim().ifEmpty { Win32KeyCatalog.formatComboLabel(cleanKeys) }
        val clean = hotkey.copy(
            id = cleanId,
            label = cleanLabel,
            category = hotkey.category.trim().ifEmpty { "自定义" },
        )
        val current = list().toMutableList()
        val idx = current.indexOfFirst { it.id == clean.id }
        if (idx >= 0) {
            current[idx] = clean
        } else {
            current.add(clean)
        }
        saveAll(current)
        return current
    }

    fun delete(id: String): List<CustomHotkey> {
        val next = list().filterNot { it.id == id }
        saveAll(next)
        return next
    }

    fun move(fromIndex: Int, toIndex: Int): List<CustomHotkey> {
        val current = list().toMutableList()
        if (fromIndex !in current.indices || toIndex !in current.indices || fromIndex == toIndex) {
            return current
        }
        val item = current.removeAt(fromIndex)
        current.add(toIndex, item)
        saveAll(current)
        return current
    }

    fun moveById(id: String, delta: Int): List<CustomHotkey> {
        if (delta == 0) return list()
        val current = list()
        val idx = current.indexOfFirst { it.id == id }
        if (idx < 0) return current
        val target = (idx + delta).coerceIn(0, current.lastIndex)
        return move(idx, target)
    }

    fun togglePin(id: String): List<CustomHotkey> {
        val current = list().map { hk ->
            if (hk.id == id) hk.copy(pinnedToBar = !hk.pinnedToBar) else hk
        }
        saveAll(current)
        return current
    }

    fun resetDefaults(): List<CustomHotkey> {
        val defaults = defaultHotkeys()
        saveAll(defaults)
        return defaults
    }

    private fun saveAll(items: List<CustomHotkey>) {
        backend.putString(KEY_HOTKEYS_JSON, encodeList(items))
    }

    companion object {
        const val PREFS_NAME = "campus_custom_hotkeys"
        private const val KEY_HOTKEYS_JSON = "custom_hotkeys_v1"

        fun forTesting(backend: StorageBackend): CustomHotkeyStore = CustomHotkeyStore(backend)

        fun encodeList(items: List<CustomHotkey>): String {
            val arr = JSONArray()
            for (item in items) {
                arr.put(item.toJson())
            }
            return arr.toString()
        }

        fun decodeList(raw: String): List<CustomHotkey> {
            val arr = try {
                JSONArray(raw)
            } catch (_: Exception) {
                return defaultHotkeys()
            }
            val out = ArrayList<CustomHotkey>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val hk = CustomHotkey.fromJson(obj) ?: continue
                out.add(hk)
            }
            return out
        }

        fun defaultHotkeys(): List<CustomHotkey> = listOf(
            CustomHotkey("builtin_esc", "Esc", listOf(Win32KeyCatalog.ESC), "常用", pinnedToBar = true, builtIn = true),
            CustomHotkey("builtin_tab", "Tab", listOf(Win32KeyCatalog.TAB), "常用", pinnedToBar = true, builtIn = true),
            CustomHotkey("builtin_alt_tab", "Alt+Tab", listOf(Win32KeyCatalog.ALT, Win32KeyCatalog.TAB), "窗口", pinnedToBar = true, builtIn = true),
            CustomHotkey("builtin_ctrl_c", "Ctrl+C", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.C), "编辑", pinnedToBar = true, builtIn = true),
            CustomHotkey("builtin_ctrl_v", "Ctrl+V", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.V), "编辑", pinnedToBar = true, builtIn = true),
            CustomHotkey("builtin_ctrl_z", "Ctrl+Z", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.Z), "编辑", pinnedToBar = true, builtIn = true),

            CustomHotkey("builtin_enter", "Enter", listOf(Win32KeyCatalog.ENTER), "常用", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_backspace", "退格", listOf(Win32KeyCatalog.BACKSPACE), "常用", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_win", "Win", listOf(Win32KeyCatalog.WIN), "系统", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_win_d", "Win+D", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.D), "窗口", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_ctrl_a", "Ctrl+A", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.A), "编辑", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_ctrl_s", "Ctrl+S", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.S), "编辑", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_taskmgr", "Ctrl+Shift+Esc", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.SHIFT, Win32KeyCatalog.ESC), "系统", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_alt_f4", "Alt+F4", listOf(Win32KeyCatalog.ALT, Win32KeyCatalog.F4), "窗口", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_win_shift_s", "Win+Shift+S", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.SHIFT, Win32KeyCatalog.S), "系统", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_f11", "F11", listOf(Win32KeyCatalog.F11), "窗口", pinnedToBar = false, builtIn = true),

            CustomHotkey("builtin_left", "←", listOf(Win32KeyCatalog.LEFT), "方向", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_up", "↑", listOf(Win32KeyCatalog.UP), "方向", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_down", "↓", listOf(Win32KeyCatalog.DOWN), "方向", pinnedToBar = false, builtIn = true),
            CustomHotkey("builtin_right", "→", listOf(Win32KeyCatalog.RIGHT), "方向", pinnedToBar = false, builtIn = true),
        )
    }
}
