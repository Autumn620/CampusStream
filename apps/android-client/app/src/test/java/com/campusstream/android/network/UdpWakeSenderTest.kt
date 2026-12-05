package com.campusstream.android.network

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UdpWakeSenderTest {

    @Test
    fun buildsExact102ByteWolMagicPacket() {
        val packet = UdpWakeSender.buildMagicPacket("aa-bb-cc-dd-ee-ff")
        assertEquals(102, packet.size)

        for (i in 0 until 6) {
            assertEquals(0xFF.toByte(), packet[i])
        }
        val expectedMac = byteArrayOf(
            0xAA.toByte(),
            0xBB.toByte(),
            0xCC.toByte(),
            0xDD.toByte(),
            0xEE.toByte(),
            0xFF.toByte(),
        )
        for (rep in 0 until 16) {
            val slice = packet.copyOfRange(6 + rep * 6, 6 + (rep + 1) * 6)
            assertArrayEquals("Mismatch at repetition $rep", expectedMac, slice)
        }
    }

    @Test
    fun normalizesMacFormatsAndComputesSubnetBroadcastTargets() {
        assertEquals("AA:BB:CC:DD:EE:FF", UdpWakeSender.normalizeMac("aabbccddeeff"))
        assertEquals("00:1A:2B:3C:4D:5E", UdpWakeSender.normalizeMac("00.1a.2b.3c.4d.5e"))

        val targets = UdpWakeSender.computeBroadcastTargets(
            hostIp = "10.21.35.181",
            interfaceBroadcasts = listOf("198.18.255.255", "10.21.35.255", "192.168.1.255"),
        )
        assertTrue("10.21.35.255" in targets)
        assertTrue("192.168.1.255" in targets)
        assertTrue("255.255.255.255" in targets)
        assertFalse("198.18.255.255" in targets)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsMalformedMacAddress() {
        UdpWakeSender.buildMagicPacket("not-a-mac")
    }
}
