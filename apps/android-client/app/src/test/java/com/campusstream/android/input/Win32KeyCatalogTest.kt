package com.campusstream.android.input

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Win32KeyCatalogTest {

    @Test
    fun coversRequiredKeysWithAccurateScancodesVkAndExtendedFlags() {
        assertEquals(Triple(0x1D, 0xA2, false), Win32KeyCatalog.CTRL.toTriple())
        assertEquals(Triple(0x38, 0xA4, false), Win32KeyCatalog.ALT.toTriple())
        assertEquals(Triple(0x2A, 0xA0, false), Win32KeyCatalog.SHIFT.toTriple())
        assertEquals(Triple(0x5B, 0x5B, true), Win32KeyCatalog.WIN.toTriple())

        assertEquals(Triple(0x01, 0x1B, false), Win32KeyCatalog.ESC.toTriple())
        assertEquals(Triple(0x0F, 0x09, false), Win32KeyCatalog.TAB.toTriple())
        assertEquals(Triple(0x1C, 0x0D, false), Win32KeyCatalog.ENTER.toTriple())
        assertEquals(Triple(0x0E, 0x08, false), Win32KeyCatalog.BACKSPACE.toTriple())
        assertEquals(Triple(0x39, 0x20, false), Win32KeyCatalog.SPACE.toTriple())
        assertEquals(Triple(0x53, 0x2E, true), Win32KeyCatalog.DELETE.toTriple())
        assertEquals(Triple(0x52, 0x2D, true), Win32KeyCatalog.INSERT.toTriple())
        assertEquals(Triple(0x47, 0x24, true), Win32KeyCatalog.HOME.toTriple())
        assertEquals(Triple(0x4F, 0x23, true), Win32KeyCatalog.END.toTriple())
        assertEquals(Triple(0x49, 0x21, true), Win32KeyCatalog.PAGE_UP.toTriple())
        assertEquals(Triple(0x51, 0x22, true), Win32KeyCatalog.PAGE_DOWN.toTriple())
        assertEquals(Triple(0x37, 0x2C, true), Win32KeyCatalog.PRINT_SCREEN.toTriple())

        assertEquals(26, Win32KeyCatalog.keysInCategory(KeyCategory.LETTER).size)
        assertEquals(12, Win32KeyCatalog.keysInCategory(KeyCategory.FUNCTION).size)
        assertEquals(21, Win32KeyCatalog.keysInCategory(KeyCategory.NUMBER_SYMBOL).size)
    }

    @Test
    fun asciiLookupHandlesLettersDigitsControlsAndSymbols() {
        val cLower = Win32KeyCatalog.lookupAsciiChar('c')
        assertNotNull(cLower)
        assertEquals(Win32KeyCatalog.C, cLower!!.key)
        assertFalse(cLower.requiresShift)

        val cUpper = Win32KeyCatalog.lookupAsciiChar('C')
        assertNotNull(cUpper)
        assertEquals(Win32KeyCatalog.C, cUpper!!.key)
        assertFalse(cUpper.requiresShift)

        val slash = Win32KeyCatalog.lookupAsciiChar('/')
        assertNotNull(slash)
        assertEquals(Win32KeyCatalog.SLASH, slash!!.key)
        assertFalse(slash.requiresShift)

        val question = Win32KeyCatalog.lookupAsciiChar('?')
        assertNotNull(question)
        assertEquals(Win32KeyCatalog.SLASH, question!!.key)
        assertTrue(question.requiresShift)

        assertEquals(Win32KeyCatalog.ENTER, Win32KeyCatalog.lookupAsciiChar('\n')?.key)
        assertEquals(Win32KeyCatalog.TAB, Win32KeyCatalog.lookupAsciiChar('\t')?.key)
        assertEquals(Win32KeyCatalog.SPACE, Win32KeyCatalog.lookupAsciiChar(' ')?.key)
        assertNull(Win32KeyCatalog.lookupAsciiChar('你'))
    }

    @Test
    fun keySpecJsonAndFindByIdRoundTripCleanly() {
        val f12 = Win32KeyCatalog.findById("f12")
        assertEquals(Win32KeyCatalog.F12, f12)
        val restored = KeySpec.fromJson(f12!!.toJson())
        assertEquals(f12, restored)
    }

    @Test
    fun coversNumpadLocksMediaAndExtendedFunctionKeys() {
        assertEquals(Triple(0x45, 0x90, true), Win32KeyCatalog.NUM_LOCK.toTriple())
        assertEquals(Triple(0x46, 0x91, false), Win32KeyCatalog.SCROLL_LOCK.toTriple())

        assertEquals(Triple(0x52, 0x60, false), Win32KeyCatalog.NUMPAD_0.toTriple())
        assertEquals(Triple(0x4F, 0x61, false), Win32KeyCatalog.NUMPAD_1.toTriple())
        assertEquals(Triple(0x50, 0x62, false), Win32KeyCatalog.NUMPAD_2.toTriple())
        assertEquals(Triple(0x51, 0x63, false), Win32KeyCatalog.NUMPAD_3.toTriple())
        assertEquals(Triple(0x4B, 0x64, false), Win32KeyCatalog.NUMPAD_4.toTriple())
        assertEquals(Triple(0x4C, 0x65, false), Win32KeyCatalog.NUMPAD_5.toTriple())
        assertEquals(Triple(0x4D, 0x66, false), Win32KeyCatalog.NUMPAD_6.toTriple())
        assertEquals(Triple(0x47, 0x67, false), Win32KeyCatalog.NUMPAD_7.toTriple())
        assertEquals(Triple(0x48, 0x68, false), Win32KeyCatalog.NUMPAD_8.toTriple())
        assertEquals(Triple(0x49, 0x69, false), Win32KeyCatalog.NUMPAD_9.toTriple())
        assertEquals(Triple(0x35, 0x6F, true), Win32KeyCatalog.NUMPAD_DIVIDE.toTriple())
        assertEquals(Triple(0x37, 0x6A, false), Win32KeyCatalog.NUMPAD_MULTIPLY.toTriple())
        assertEquals(Triple(0x4A, 0x6D, false), Win32KeyCatalog.NUMPAD_SUBTRACT.toTriple())
        assertEquals(Triple(0x4E, 0x6B, false), Win32KeyCatalog.NUMPAD_ADD.toTriple())
        assertEquals(Triple(0x53, 0x6E, false), Win32KeyCatalog.NUMPAD_DOT.toTriple())
        assertEquals(Triple(0x1C, 0x0D, true), Win32KeyCatalog.NUMPAD_ENTER.toTriple())

        assertEquals(Triple(0x64, 0x7C, false), Win32KeyCatalog.F13.toTriple())
        assertEquals(Triple(0x6E, 0x86, false), Win32KeyCatalog.F23.toTriple())
        assertEquals(Triple(0x76, 0x87, false), Win32KeyCatalog.F24.toTriple())

        assertEquals(Triple(0x22, 0xB3, true), Win32KeyCatalog.MEDIA_PLAY_PAUSE.toTriple())
        assertEquals(Triple(0x24, 0xB2, true), Win32KeyCatalog.MEDIA_STOP.toTriple())
        assertEquals(Triple(0x19, 0xB0, true), Win32KeyCatalog.MEDIA_NEXT.toTriple())
        assertEquals(Triple(0x10, 0xB1, true), Win32KeyCatalog.MEDIA_PREVIOUS.toTriple())
        assertEquals(Triple(0x20, 0xAD, true), Win32KeyCatalog.VOLUME_MUTE.toTriple())

        assertEquals(Win32KeyCatalog.F24, Win32KeyCatalog.findById("F24"))
        assertEquals(Win32KeyCatalog.NUM_LOCK, Win32KeyCatalog.findById("num_lock"))
        assertEquals(Win32KeyCatalog.NUMPAD_DIVIDE, Win32KeyCatalog.findById("NUMPAD_DIVIDE"))
        assertEquals(Win32KeyCatalog.MEDIA_PLAY_PAUSE, Win32KeyCatalog.findById("MEDIA_PLAY_PAUSE"))
    }
}
