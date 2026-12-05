package com.campusstream.android.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets

class LanMdnsDiscoveryTest {

    private fun writeName(out: ByteArrayOutputStream, name: String) {
        for (label in name.trimEnd('.').split('.')) {
            val b = label.toByteArray(StandardCharsets.UTF_8)
            out.write(b.size)
            out.write(b)
        }
        out.write(0)
    }

    private fun writeU16(out: ByteArrayOutputStream, v: Int) {
        out.write((v shr 8) and 0xFF)
        out.write(v and 0xFF)
    }

    private fun writeU32(out: ByteArrayOutputStream, v: Int) {
        out.write((v shr 24) and 0xFF)
        out.write((v shr 16) and 0xFF)
        out.write((v shr 8) and 0xFF)
        out.write(v and 0xFF)
    }

    private fun buildMdnsResponsePacket(
        serviceType: String,
        hostId: String,
        hostName: String,
        ip: String,
        httpsPort: Int,
        udpPort: Int,
        certSha256: String,
        mac: String,
    ): ByteArray {
        val out = ByteArrayOutputStream()
        // Header: ID=0, flags=0x8400 (response), QD=0, AN=4, NS=0, AR=0
        writeU16(out, 0)
        writeU16(out, 0x8400)
        writeU16(out, 0)
        writeU16(out, 4)
        writeU16(out, 0)
        writeU16(out, 0)

        val instance = "$hostId.$serviceType"
        val target = "$hostId.local"

        // 1. PTR
        val ptrData = ByteArrayOutputStream().also { writeName(it, instance) }.toByteArray()
        writeName(out, serviceType)
        writeU16(out, 12); writeU16(out, 1); writeU32(out, 120); writeU16(out, ptrData.size)
        out.write(ptrData)

        // 2. SRV
        val srvData = ByteArrayOutputStream().apply {
            writeU16(this, 0); writeU16(this, 0); writeU16(this, httpsPort)
            writeName(this, target)
        }.toByteArray()
        writeName(out, instance)
        writeU16(out, 33); writeU16(out, 0x8001); writeU32(out, 120); writeU16(out, srvData.size)
        out.write(srvData)

        // 3. TXT
        val txtData = ByteArrayOutputStream().apply {
            for (kv in listOf(
                "v=2",
                "hostId=$hostId",
                "hostName=$hostName",
                "httpsPort=$httpsPort",
                "udpPort=$udpPort",
                "certSha256=$certSha256",
                "mac=$mac",
            )) {
                val b = kv.toByteArray(StandardCharsets.UTF_8)
                write(b.size)
                write(b)
            }
        }.toByteArray()
        writeName(out, instance)
        writeU16(out, 16); writeU16(out, 0x8001); writeU32(out, 120); writeU16(out, txtData.size)
        out.write(txtData)

        // 4. A
        writeName(out, target)
        writeU16(out, 1); writeU16(out, 0x8001); writeU32(out, 120); writeU16(out, 4)
        for (part in ip.split('.')) out.write(part.toInt())

        return out.toByteArray()
    }

    @Test
    fun decodesMdnsResponseAndStrictlyRequiresBothHostIdAndCertSha256() {
        val cert = "ab12cd34".repeat(8)
        val pkt = buildMdnsResponsePacket(
            serviceType = LanMdnsDiscovery.MDNS_SERVICE_UDP,
            hostId = "campus-pc-77",
            hostName = "StudioPC",
            ip = "10.21.44.90",
            httpsPort = 48443,
            udpPort = 48444,
            certSha256 = cert,
            mac = "00:11:22:33:44:55",
        )
        val decoded = LanMdnsDiscovery.decodeMdnsResponse(pkt)
        assertNotNull(decoded)
        assertEquals("campus-pc-77", decoded!!.hostId)
        assertEquals("StudioPC", decoded.hostName)
        assertEquals("10.21.44.90", decoded.ip)
        assertEquals(48443, decoded.httpsPort)
        assertEquals(48444, decoded.udpPort)
        assertEquals(cert, decoded.certSha256)
        assertEquals("00:11:22:33:44:55", decoded.mac)

        // Strict match passes ONLY when both hostId and certSha256 match
        assertTrue(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", cert, decoded))

        // Spoofed hostId with different certSha256 MUST fail
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", "99".repeat(32), decoded))

        // Blank cert MUST fail (never match on hostId alone)
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", "", decoded))
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", cert, decoded.copy(certSha256 = "")))

        // Different hostId with matching cert MUST fail
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("other-pc", cert, decoded))

        // Meta TUN / APIPA IP MUST fail
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", cert, decoded.copy(ip = "198.18.0.1")))
        assertFalse(LanMdnsDiscovery.matchesSavedHostStrictly("campus-pc-77", cert, decoded.copy(ip = "169.254.1.2")))

        // Query packet is non-response so decodeMdnsResponse returns null
        val query = LanMdnsDiscovery.encodeMdnsQuery(LanMdnsDiscovery.MDNS_SERVICE_TCP)
        assertTrue(query.size > 12)
        assertNull(LanMdnsDiscovery.decodeMdnsResponse(query))
    }

    @Test
    fun decodesCampusStreamTcpServiceVariantCleanly() {
        val cert = "ef567890".repeat(8)
        val pkt = buildMdnsResponsePacket(
            serviceType = LanMdnsDiscovery.MDNS_SERVICE_TCP,
            hostId = "tcp-host-1",
            hostName = "DormLaptop",
            ip = "192.168.31.77",
            httpsPort = 48443,
            udpPort = 48444,
            certSha256 = cert,
            mac = "",
        )
        val decoded = LanMdnsDiscovery.decodeMdnsResponse(pkt)
        assertNotNull(decoded)
        assertEquals("tcp-host-1", decoded!!.hostId)
        assertEquals("192.168.31.77", decoded.ip)
        assertTrue(LanMdnsDiscovery.matchesSavedHostStrictly("tcp-host-1", cert, decoded))
    }
}
