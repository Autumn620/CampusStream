package com.campusstream.android.storage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceStoreTest {

    private class InMemoryBackend : DeviceStore.StorageBackend {
        private val map = HashMap<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String) {
            map[key] = value
        }
    }

    @Test
    fun persistsTrustedTokenHostIdCertSha256AndMacAndRevokesCleanly() {
        val backend = InMemoryBackend()
        val store = DeviceStore.forTesting(backend)
        val devId = store.getOrCreateClientDeviceId()
        assertTrue(devId.isNotBlank())
        assertEquals(devId, store.getOrCreateClientDeviceId())

        val cert = "a1b2c3d4".repeat(8)
        val saved = store.saveTrustedCredential(
            hostId = "win-host-1",
            hostName = "DormPC",
            host = "10.21.35.181",
            httpsPort = 48443,
            udpPort = 48444,
            certSha256 = cert.uppercase(),
            deviceId = devId,
            deviceToken = "secret-256bit-token",
            mac = "aa-bb-cc-dd-ee-ff",
            preferUdp = true,
        )
        assertTrue(saved.isTrusted)
        assertEquals("AA:BB:CC:DD:EE:FF", saved.mac)
        assertEquals(cert, saved.certSha256)

        val reloaded = DeviceStore.forTesting(backend)
        val list = reloaded.list()
        assertEquals(1, list.size)
        val item = list[0]
        assertTrue(item.isTrusted)
        assertEquals("win-host-1", item.hostId)
        assertEquals(devId, item.deviceId)
        assertEquals("secret-256bit-token", item.deviceToken)
        assertEquals("AA:BB:CC:DD:EE:FF", item.mac)
        assertEquals("", item.pin)

        // Revoke cleans token and pin while keeping host card metadata
        reloaded.revokeDeviceToken(hostId = "win-host-1")
        val afterRevoke = DeviceStore.forTesting(backend).list()
        assertEquals(1, afterRevoke.size)
        assertFalse(afterRevoke[0].isTrusted)
        assertEquals("", afterRevoke[0].deviceToken)
        assertEquals("", afterRevoke[0].pin)
        assertEquals("AA:BB:CC:DD:EE:FF", afterRevoke[0].mac)
        assertEquals("win-host-1", afterRevoke[0].hostId)
    }

    @Test
    fun strictEndpointUpdateRequiresBothHostIdAndCertSha256() {
        val backend = InMemoryBackend()
        val store = DeviceStore.forTesting(backend)
        val cert = "f0e1d2c3".repeat(8)
        val wrongCert = "11111111".repeat(8)

        store.saveTrustedCredential(
            hostId = "host-abc",
            hostName = "LabPC",
            host = "10.21.10.5",
            httpsPort = 48443,
            udpPort = 48444,
            certSha256 = cert,
            deviceId = "dev-1",
            deviceToken = "tok-1",
            mac = "11:22:33:44:55:66",
        )

        // Mismatched certSha256 MUST be rejected even with matching hostId
        assertNull(store.updateHostEndpointStrictly("host-abc", wrongCert, "10.21.10.99"))
        assertNull(store.updateHostEndpointStrictly("host-abc", "", "10.21.10.99"))
        assertNull(store.updateHostEndpointStrictly("other-host", cert, "10.21.10.99"))
        assertEquals("10.21.10.5", store.list().first().host)

        // Exact hostId + certSha256 updates IP and ports cleanly
        val updated = store.updateHostEndpointStrictly(
            hostId = "host-abc",
            certSha256 = cert,
            newIp = "10.21.10.88",
            newHttpsPort = 49443,
            newUdpPort = 49444,
        )
        assertNotNull(updated)
        assertEquals("10.21.10.88", updated!!.host)
        assertEquals(49443, updated.httpsPort)
        assertEquals(49444, updated.udpPort)
        assertEquals("tok-1", updated.deviceToken)
    }
}
