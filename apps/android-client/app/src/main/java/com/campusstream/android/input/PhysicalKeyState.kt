package com.campusstream.android.input

import android.view.KeyEvent

/**
 * Identifies a currently held physical key on the remote Windows host.
 */
data class HeldKey(
    val scancode: Int,
    val vk: Int,
    val extended: Boolean,
    val isModifier: Boolean = false,
)

/**
 * Tracks physical keyboard keys currently held down on the remote Windows host,
 * reconciles modifier state against Android [KeyEvent.getMetaState], and guarantees
 * clean UP emission on pause, focus loss, disconnect, or `Ctrl+Alt+Shift+Q`.
 */
class PhysicalKeyState(
    private val onSendKey: (scancode: Int, vk: Int, extended: Boolean, down: Boolean) -> Unit,
) {
    private val heldKeys = LinkedHashSet<HeldKey>()

    val heldCount: Int
        get() = heldKeys.size

    fun heldKeysSnapshot(): List<HeldKey> = heldKeys.toList()

    fun isHeld(spec: KeySpec): Boolean = heldKeys.contains(spec.toHeldKey())

    fun isHeld(scancode: Int, vk: Int, extended: Boolean): Boolean =
        heldKeys.any { it.scancode == scancode && it.vk == vk && it.extended == extended }

    /**
     * Records a physical key press, optionally reconciling modifier state first, and emits DOWN.
     * Modifier key repeats (`repeatCount > 0`) are suppressed to avoid redundant host events.
     */
    fun onKeyDown(spec: KeySpec, repeatCount: Int = 0, metaState: Int? = null) {
        if (metaState != null) {
            reconcileModifiers(metaState, excludeSpec = spec, allowPressMissing = !spec.isModifier)
        }
        if (repeatCount > 0 && spec.isModifier) {
            return
        }
        val key = spec.toHeldKey()
        heldKeys.add(key)
        onSendKey(key.scancode, key.vk, key.extended, true)
    }

    /**
     * Records a physical key release and emits UP if the key was tracked as held.
     * Optionally reconciles modifier state afterwards.
     */
    fun onKeyUp(spec: KeySpec, metaState: Int? = null) {
        val key = spec.toHeldKey()
        if (heldKeys.remove(key)) {
            onSendKey(key.scancode, key.vk, key.extended, false)
        }
        if (metaState != null) {
            reconcileModifiers(metaState, excludeSpec = spec, allowPressMissing = false)
        }
    }

    /**
     * Reconciles tracked physical modifier keys (`Ctrl`, `Alt`, `Shift`, `Win` left/right)
     * against Android's authoritative [metaState] bitmask:
     * - Releases any tracked modifier whose corresponding `META_*_ON` bit is now cleared
     *   (recovers from missed UP events eaten by HarmonyOS/Android system shortcuts).
     * - When [allowPressMissing] is true, presses a modifier that is active in [metaState]
     *   but was pressed before our window gained focus.
     */
    fun reconcileModifiers(
        metaState: Int,
        excludeSpec: KeySpec? = null,
        allowPressMissing: Boolean = false,
    ) {
        reconcileModifierPair(
            metaState = metaState,
            anyMask = KeyEvent.META_CTRL_ON,
            leftMask = KeyEvent.META_CTRL_LEFT_ON,
            rightMask = KeyEvent.META_CTRL_RIGHT_ON,
            leftSpec = Win32KeyCatalog.CTRL,
            rightSpec = Win32KeyCatalog.CTRL_R,
            excludeSpec = excludeSpec,
            allowPressMissing = allowPressMissing,
        )
        reconcileModifierPair(
            metaState = metaState,
            anyMask = KeyEvent.META_ALT_ON,
            leftMask = KeyEvent.META_ALT_LEFT_ON,
            rightMask = KeyEvent.META_ALT_RIGHT_ON,
            leftSpec = Win32KeyCatalog.ALT,
            rightSpec = Win32KeyCatalog.ALT_R,
            excludeSpec = excludeSpec,
            allowPressMissing = allowPressMissing,
        )
        reconcileModifierPair(
            metaState = metaState,
            anyMask = KeyEvent.META_SHIFT_ON,
            leftMask = KeyEvent.META_SHIFT_LEFT_ON,
            rightMask = KeyEvent.META_SHIFT_RIGHT_ON,
            leftSpec = Win32KeyCatalog.SHIFT,
            rightSpec = Win32KeyCatalog.SHIFT_R,
            excludeSpec = excludeSpec,
            allowPressMissing = allowPressMissing,
        )
        reconcileModifierPair(
            metaState = metaState,
            anyMask = KeyEvent.META_META_ON,
            leftMask = KeyEvent.META_META_LEFT_ON,
            rightMask = KeyEvent.META_META_RIGHT_ON,
            leftSpec = Win32KeyCatalog.WIN,
            rightSpec = Win32KeyCatalog.WIN_R,
            excludeSpec = excludeSpec,
            allowPressMissing = allowPressMissing,
        )
    }

    /**
     * Releases all currently held physical keys cleanly:
     * - Non-modifiers first (LIFO).
     * - When [maskModifierRelease] is true and any modifier is held (local chord release),
     *   injects an unassigned-VK menu-mask tap (`sc=0, vk=0xE8`, down then up) before releasing
     *   modifiers so Windows does not interpret the chord release as an Alt+Shift / Ctrl+Shift
     *   input-language toggle or Alt menu activation.
     * - Modifiers released in strict order: Alt -> Shift -> Win -> Ctrl.
     */
    fun releaseAllHeldKeys(maskModifierRelease: Boolean = false): Int {
        if (heldKeys.isEmpty()) return 0
        val snapshot = heldKeys.toList()
        heldKeys.clear()

        val nonModifiers = snapshot.filterNot { it.isModifier }.asReversed()
        val modifiers = snapshot
            .filter { it.isModifier }
            .asReversed()
            .sortedBy { modifierReleasePriority(it) }
        for (k in nonModifiers) {
            onSendKey(k.scancode, k.vk, k.extended, false)
        }
        if (maskModifierRelease && modifiers.isNotEmpty()) {
            onSendKey(0, MENU_MASK_VK, false, true)
            onSendKey(0, MENU_MASK_VK, false, false)
        }
        for (k in modifiers) {
            onSendKey(k.scancode, k.vk, k.extended, false)
        }
        return snapshot.size
    }

    private fun modifierReleasePriority(key: HeldKey): Int = when (key.vk) {
        Win32KeyCatalog.ALT.vk, Win32KeyCatalog.ALT_R.vk -> 0
        Win32KeyCatalog.SHIFT.vk, Win32KeyCatalog.SHIFT_R.vk -> 1
        Win32KeyCatalog.WIN.vk, Win32KeyCatalog.WIN_R.vk -> 2
        Win32KeyCatalog.CTRL.vk, Win32KeyCatalog.CTRL_R.vk -> 3
        else -> 4
    }

    companion object {
        /** Unassigned Win32 virtual key used as a zero-latency menu/layout-switch mask tap. */
        const val MENU_MASK_VK = 0xE8
    }

    private fun reconcileModifierPair(
        metaState: Int,
        anyMask: Int,
        leftMask: Int,
        rightMask: Int,
        leftSpec: KeySpec,
        rightSpec: KeySpec,
        excludeSpec: KeySpec?,
        allowPressMissing: Boolean,
    ) {
        val anyOn = (metaState and anyMask) != 0
        val leftOn = (metaState and leftMask) != 0
        val rightOn = (metaState and rightMask) != 0
        val leftHeld = leftSpec.toHeldKey()
        val rightHeld = rightSpec.toHeldKey()

        val excludedIsLeft = excludeSpec != null && excludeSpec.toHeldKey() == leftHeld
        val excludedIsRight = excludeSpec != null && excludeSpec.toHeldKey() == rightHeld

        if (!anyOn) {
            if (!excludedIsLeft && heldKeys.remove(leftHeld)) {
                onSendKey(leftHeld.scancode, leftHeld.vk, leftHeld.extended, false)
            }
            if (!excludedIsRight && heldKeys.remove(rightHeld)) {
                onSendKey(rightHeld.scancode, rightHeld.vk, rightHeld.extended, false)
            }
            return
        }

        // If side-specific masks are provided, release the side that is no longer held.
        if (leftOn || rightOn) {
            if (!leftOn && !excludedIsLeft && heldKeys.remove(leftHeld)) {
                onSendKey(leftHeld.scancode, leftHeld.vk, leftHeld.extended, false)
            }
            if (!rightOn && !excludedIsRight && heldKeys.remove(rightHeld)) {
                onSendKey(rightHeld.scancode, rightHeld.vk, rightHeld.extended, false)
            }
        }

        if (allowPressMissing && !heldKeys.contains(leftHeld) && !heldKeys.contains(rightHeld)) {
            val toPress = if (rightOn && !leftOn) rightHeld else leftHeld
            if (excludeSpec == null || excludeSpec.toHeldKey() != toPress) {
                heldKeys.add(toPress)
                onSendKey(toPress.scancode, toPress.vk, toPress.extended, true)
            }
        }
    }

    private fun KeySpec.toHeldKey(): HeldKey = HeldKey(
        scancode = scancode,
        vk = vk,
        extended = extended,
        isModifier = isModifier,
    )
}
