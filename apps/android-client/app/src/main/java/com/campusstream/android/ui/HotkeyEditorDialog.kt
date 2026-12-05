package com.campusstream.android.ui

import android.content.Context
import android.graphics.Color
import android.text.TextUtils
import android.view.Gravity
import android.view.ViewGroup
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import com.campusstream.android.R
import com.campusstream.android.input.KeyCategory
import com.campusstream.android.input.KeySpec
import com.campusstream.android.input.Win32KeyCatalog
import com.campusstream.android.storage.CustomHotkey
import com.google.android.material.materialswitch.MaterialSwitch
import java.util.UUID

/**
 * Dark sleek dialog for creating or editing a [CustomHotkey], complete with
 * 1-tap preset templates, multi-select modifier pills, categorized key selector,
 * live combo preview, and pin-to-quick-bar toggle.
 */
object HotkeyEditorDialog {

    private data class PresetTemplate(
        val group: String,
        val label: String,
        val keys: List<KeySpec>,
    )

    private val PRESETS = listOf(
        // IDE
        PresetTemplate("IDE", "Ctrl+Shift+P", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.SHIFT, Win32KeyCatalog.P)),
        PresetTemplate("IDE", "Ctrl+/", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.SLASH)),
        PresetTemplate("IDE", "F12", listOf(Win32KeyCatalog.F12)),
        PresetTemplate("IDE", "Shift+Alt+F", listOf(Win32KeyCatalog.SHIFT, Win32KeyCatalog.ALT, Win32KeyCatalog.F)),
        // 窗口
        PresetTemplate("窗口", "Alt+F4", listOf(Win32KeyCatalog.ALT, Win32KeyCatalog.F4)),
        PresetTemplate("窗口", "Win+Shift+S", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.SHIFT, Win32KeyCatalog.S)),
        PresetTemplate("窗口", "Win+E", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.E)),
        PresetTemplate("窗口", "Win+V", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.V)),
        PresetTemplate("窗口", "Ctrl+W", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.W)),
        PresetTemplate("窗口", "Ctrl+T", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.T)),
        // 输入法切换
        PresetTemplate("输入法", "Ctrl+Space", listOf(Win32KeyCatalog.CTRL, Win32KeyCatalog.SPACE)),
        PresetTemplate("输入法", "Win+Space", listOf(Win32KeyCatalog.WIN, Win32KeyCatalog.SPACE)),
    )

    fun show(
        context: Context,
        existing: CustomHotkey? = null,
        onSave: (CustomHotkey) -> Unit,
        onDelete: ((CustomHotkey) -> Unit)? = null,
    ) {
        val density = context.resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        val selectedModifiers = LinkedHashSet<KeySpec>()
        var selectedTarget: KeySpec? = null
        if (existing != null) {
            for (k in existing.keys) {
                if (k.isModifier) {
                    val canonical = Win32KeyCatalog.MODIFIERS.firstOrNull {
                        it.scancode == k.scancode && it.extended == k.extended
                    } ?: k
                    selectedModifiers.add(canonical)
                } else {
                    selectedTarget = k
                }
            }
        } else {
            selectedModifiers.add(Win32KeyCatalog.CTRL)
            selectedTarget = Win32KeyCatalog.C
        }

        var activeCategory: KeyCategory = selectedTarget?.category
            ?.takeIf { it in Win32KeyCatalog.targetCategories() }
            ?: KeyCategory.COMMON

        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(8), dp(16), dp(8))
        }

        fun makeSectionLabel(text: String, topMarginDp: Int = 10): TextView = TextView(context).apply {
            this.text = text
            setTextColor(Color.parseColor("#94A3B8"))
            textSize = 12f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = dp(topMarginDp)
            }
        }

        // Live preview badge
        val previewBox = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.bg_card_selected)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        val previewTitle = TextView(context).apply {
            text = "当前组合: "
            setTextColor(Color.parseColor("#94A3B8"))
            textSize = 12f
        }
        val previewValue = TextView(context).apply {
            setTextColor(Color.parseColor("#38BDF8"))
            textSize = 14f
            typeface = android.graphics.Typeface.MONOSPACE
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        }
        previewBox.addView(previewTitle)
        previewBox.addView(previewValue)
        root.addView(previewBox)

        fun buildCurrentKeys(): List<KeySpec> {
            val orderedMods = Win32KeyCatalog.MODIFIERS.filter { selectedModifiers.contains(it) }
            val out = ArrayList<KeySpec>(orderedMods.size + 1)
            out.addAll(orderedMods)
            selectedTarget?.let { out.add(it) }
            return out
        }

        val edtLabel = EditText(context).apply {
            hint = "名称（留空自动生成，如 Ctrl+Alt+F）"
            setTextColor(Color.parseColor("#F8FAFC"))
            setHintTextColor(Color.parseColor("#64748B"))
            textSize = 13f
            setBackgroundResource(R.drawable.bg_chip_idle)
            setPadding(dp(12), dp(9), dp(12), dp(9))
            isSingleLine = true
            if (existing != null) {
                val auto = Win32KeyCatalog.formatComboLabel(existing.keys)
                if (existing.label != auto) {
                    setText(existing.label)
                }
            }
        }

        var refreshAll: () -> Unit = {}

        fun updatePreview() {
            val keys = buildCurrentKeys()
            previewValue.text = if (keys.isEmpty()) "未选择按键" else Win32KeyCatalog.formatComboLabel(keys)
        }

        // Preset templates
        root.addView(makeSectionLabel("一键常用模板 (IDE / 窗口 / 输入法)", topMarginDp = 12))
        val presetScroll = HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(6) }
        }
        val presetRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        for (preset in PRESETS) {
            val chip = TextView(context).apply {
                text = "${preset.group} · ${preset.label}"
                setTextColor(Color.parseColor("#E2E8F0"))
                textSize = 11f
                setBackgroundResource(R.drawable.bg_chip_idle)
                setPadding(dp(10), dp(7), dp(10), dp(7))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { marginEnd = dp(6) }
                setOnClickListener {
                    selectedModifiers.clear()
                    selectedTarget = null
                    for (k in preset.keys) {
                        if (k.isModifier) selectedModifiers.add(k) else selectedTarget = k
                    }
                    selectedTarget?.category?.takeIf { it in Win32KeyCatalog.targetCategories() }?.let {
                        activeCategory = it
                    }
                    edtLabel.setText("")
                    refreshAll()
                }
            }
            presetRow.addView(chip)
        }
        presetScroll.addView(presetRow)
        root.addView(presetScroll)

        // Multi-select modifier pills
        root.addView(makeSectionLabel("修饰键（可多选或全不选）"))
        val modRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(6) }
        }
        val modViews = LinkedHashMap<KeySpec, TextView>()
        for ((index, mod) in Win32KeyCatalog.MODIFIERS.withIndex()) {
            val pill = TextView(context).apply {
                text = mod.label
                gravity = Gravity.CENTER
                textSize = 12f
                setTypeface(typeface, android.graphics.Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(0, dp(36), 1f).apply {
                    if (index < Win32KeyCatalog.MODIFIERS.lastIndex) marginEnd = dp(6)
                }
                setOnClickListener {
                    if (selectedModifiers.contains(mod)) {
                        selectedModifiers.remove(mod)
                    } else {
                        selectedModifiers.add(mod)
                    }
                    refreshAll()
                }
            }
            modViews[mod] = pill
            modRow.addView(pill)
        }
        root.addView(modRow)

        // Category tabs for target keys
        root.addView(makeSectionLabel("目标按键（按分类选择）"))
        val catScroll = HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(6) }
        }
        val catRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        val catTabs = LinkedHashMap<KeyCategory, TextView>()
        for (cat in Win32KeyCatalog.targetCategories()) {
            val tab = TextView(context).apply {
                text = cat.displayName
                gravity = Gravity.CENTER
                textSize = 11f
                setPadding(dp(10), dp(7), dp(10), dp(7))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { marginEnd = dp(6) }
                setOnClickListener {
                    activeCategory = cat
                    refreshAll()
                }
            }
            catTabs[cat] = tab
            catRow.addView(tab)
        }
        catScroll.addView(catRow)
        root.addView(catScroll)

        // Target key grid container
        val keyGridContainer = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }
        root.addView(keyGridContainer)

        // Label field + pin switch
        root.addView(makeSectionLabel("自定义名称（可选）", topMarginDp = 12))
        edtLabel.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(6) }
        root.addView(edtLabel)

        val switchPinned = MaterialSwitch(context).apply {
            text = "固定到快捷栏（键盘工具栏 & 悬浮快捷条）"
            setTextColor(Color.parseColor("#E2E8F0"))
            textSize = 13f
            isChecked = existing?.pinnedToBar ?: true
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }
        root.addView(switchPinned)

        refreshAll = {
            updatePreview()
            for ((mod, pill) in modViews) {
                val active = selectedModifiers.contains(mod)
                pill.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
                pill.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#E2E8F0"))
            }
            for ((cat, tab) in catTabs) {
                val active = cat == activeCategory
                tab.setBackgroundResource(if (active) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
                tab.setTextColor(Color.parseColor(if (active) "#38BDF8" else "#CBD5E1"))
            }

            keyGridContainer.removeAllViews()
            val keysInCat = Win32KeyCatalog.keysInCategory(activeCategory)
            val cols = when (activeCategory) {
                KeyCategory.LETTER, KeyCategory.NUMBER_SYMBOL -> 6
                KeyCategory.FUNCTION -> 4
                else -> 4
            }
            var idx = 0
            while (idx < keysInCat.size) {
                val row = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                    ).apply { bottomMargin = dp(5) }
                }
                for (c in 0 until cols) {
                    val item = keysInCat.getOrNull(idx + c)
                    if (item == null) {
                        val spacer = TextView(context).apply {
                            layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f).apply {
                                if (c < cols - 1) marginEnd = dp(5)
                            }
                        }
                        row.addView(spacer)
                    } else {
                        val selected = selectedTarget?.id == item.id
                        val btn = TextView(context).apply {
                            text = item.label
                            gravity = Gravity.CENTER
                            maxLines = 1
                            ellipsize = TextUtils.TruncateAt.END
                            textSize = if (item.label.length >= 6) 10f else 12f
                            setBackgroundResource(if (selected) R.drawable.bg_chip_active else R.drawable.bg_chip_idle)
                            setTextColor(Color.parseColor(if (selected) "#38BDF8" else "#F8FAFC"))
                            layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f).apply {
                                if (c < cols - 1) marginEnd = dp(5)
                            }
                            setOnClickListener {
                                selectedTarget = if (selectedTarget?.id == item.id) null else item
                                refreshAll()
                            }
                        }
                        row.addView(btn)
                    }
                }
                keyGridContainer.addView(row)
                idx += cols
            }
        }
        refreshAll()

        val scroll = ScrollView(context).apply {
            addView(root)
        }

        val builder = AlertDialog.Builder(context)
            .setTitle(if (existing == null) "新建自定义快捷键" else "编辑快捷键")
            .setView(scroll)
            .setPositiveButton("保存", null)
            .setNegativeButton("取消", null)

        if (existing != null && onDelete != null) {
            builder.setNeutralButton("删除") { _, _ ->
                onDelete(existing)
            }
        }

        val dialog = builder.create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
                val keys = buildCurrentKeys()
                if (keys.isEmpty()) {
                    Toast.makeText(context, "请至少选择一个修饰键或目标按键", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                val autoLabel = Win32KeyCatalog.formatComboLabel(keys)
                val customLabel = edtLabel.text?.toString()?.trim().orEmpty()
                val result = CustomHotkey(
                    id = existing?.id ?: "custom_${UUID.randomUUID()}",
                    label = customLabel.ifEmpty { autoLabel },
                    keys = keys,
                    category = existing?.category ?: "自定义",
                    pinnedToBar = switchPinned.isChecked,
                    builtIn = existing?.builtIn ?: false,
                )
                onSave(result)
                dialog.dismiss()
            }
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL)?.setTextColor(Color.parseColor("#FCA5A5"))
        }
        dialog.show()
        dialog.window?.setBackgroundDrawableResource(R.drawable.bg_card_dark)
    }
}
