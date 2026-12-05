package com.campusstream.android.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class SessionFileTransferHelperTest {

    @Test
    fun sanitizesPathTraversalAndIllegalFilenameChars() {
        assertEquals("evil.txt", SessionFileTransferHelper.sanitizeFilename("../../evil.txt"))
        assertEquals("payload.zip", SessionFileTransferHelper.sanitizeFilename("..\\..\\payload.zip"))
        assertEquals("report_2026.pdf", SessionFileTransferHelper.sanitizeFilename("report:2026.pdf"))
        assertEquals("shared_file.bin", SessionFileTransferHelper.sanitizeFilename("   "))
        assertFalse(SessionFileTransferHelper.sanitizeFilename("../a/../b.txt").contains(".."))
    }
}
