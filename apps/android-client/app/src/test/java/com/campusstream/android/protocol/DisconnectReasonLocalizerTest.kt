package com.campusstream.android.protocol

import com.campusstream.android.net.CampusStreamClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DisconnectReasonLocalizerTest {

    @Test
    fun localizesAllServerDisconnectCodesIntoPlainChinese() {
        val revoked = DisconnectReasonLocalizer.localize("DEVICE_REVOKED")
        assertTrue(revoked.isRevoked)
        assertFalse(revoked.canRetry)
        assertTrue(revoked.suggestRescanPair)
        assertTrue(revoked.title.contains("取消信任"))

        val errRevoked = DisconnectReasonLocalizer.localize("ERR_DEVICE_REVOKED")
        assertTrue(errRevoked.isRevoked)
        assertTrue(errRevoked.suggestRescanPair)

        val invalidDevToken = DisconnectReasonLocalizer.localize("ERR_INVALID_DEVICE_TOKEN")
        assertTrue(invalidDevToken.isRevoked)
        assertTrue(invalidDevToken.suggestRescanPair)

        val stopped = DisconnectReasonLocalizer.localize("HOST_STOPPED")
        assertFalse(stopped.isRevoked)
        assertTrue(stopped.canRetry)
        assertTrue(stopped.title.contains("停止共享"))

        val kicked = DisconnectReasonLocalizer.localize("KICKED_BY_HOST")
        assertTrue(kicked.title.contains("断开"))
        assertTrue(kicked.canRetry)

        val locked = DisconnectReasonLocalizer.localize("AUTH_LOCKED")
        assertFalse(locked.canRetry)
        assertTrue(locked.title.contains("锁定"))

        val sleep = DisconnectReasonLocalizer.localize("HOST_SLEEP")
        assertTrue(sleep.title.contains("休眠"))
        assertTrue(sleep.message.contains("唤醒"))

        val udpBlocked = DisconnectReasonLocalizer.localize("UDP_BLOCKED")
        assertTrue(udpBlocked.suggestNetworkDiag)
        assertTrue(udpBlocked.title.contains("UDP"))

        val fixedPinOff = DisconnectReasonLocalizer.localize("ERR_FIXED_PIN_DISABLED")
        assertFalse(fixedPinOff.canRetry)
        assertTrue(fixedPinOff.suggestRescanPair)
    }

    @Test
    fun terminalDisconnectCodesAreRecognizedCaseInsensitively() {
        for (code in listOf(
            "HOST_STOPPED",
            "KICKED_BY_HOST",
            "DEVICE_REVOKED",
            "ERR_DEVICE_REVOKED",
            "AUTH_LOCKED",
            "HOST_SLEEP",
            "UDP_BLOCKED",
            "kicked_by_host",
        )) {
            assertTrue("Expected terminal code: $code", CampusStreamClient.isTerminalDisconnectCode(code))
        }
        assertEquals(false, CampusStreamClient.isTerminalDisconnectCode("NORMAL_CLOSURE"))
    }
}
