package com.campusstream.android.storage

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class SavedHostDevice(
    val id: String,
    val hostId: String = "",
    val name: String,
    val host: String,
    val httpsPort: Int,
    val udpPort: Int,
    val pin: String = "",
    val certSha256: String = "",
    val deviceId: String = "",
    val deviceToken: String = "",
    val mac: String = "",
    val preferUdp: Boolean = true,
    val lastConnectedMs: Long = 0L,
) {
    val isTrusted: Boolean
        get() = deviceId.isNotBlank() && deviceToken.isNotBlank()

    val normalizedCertSha256: String
        get() = DeviceStore.normalizeCertSha256(certSha256)
}

class DeviceStore internal constructor(private val backend: StorageBackend) {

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

    fun getOrCreateClientDeviceId(): String {
        val existing = backend.getString(KEY_CLIENT_DEVICE_ID)?.trim().orEmpty()
        if (existing.isNotEmpty()) return existing
        val generated = UUID.randomUUID().toString()
        backend.putString(KEY_CLIENT_DEVICE_ID, generated)
        return generated
    }

    fun list(): List<SavedHostDevice> {
        val raw = backend.getString(KEY_DEVICES_JSON) ?: "[]"
        val arr = try {
            JSONArray(raw)
        } catch (_: Exception) {
            JSONArray()
        }
        val out = mutableListOf<SavedHostDevice>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val host = o.optString("host", "").trim()
            if (host.isEmpty()) continue
            val id = o.optString("id", "").trim().ifEmpty { UUID.randomUUID().toString() }
            val hostId = o.optString("hostId", "").trim()
            out.add(
                SavedHostDevice(
                    id = id,
                    hostId = hostId,
                    name = o.optString("name", host).ifBlank { host },
                    host = host,
                    httpsPort = o.optInt("httpsPort", 48443),
                    udpPort = o.optInt("udpPort", 48444),
                    pin = o.optString("pin", ""),
                    certSha256 = normalizeCertSha256(o.optString("certSha256", "")),
                    deviceId = o.optString("deviceId", "").trim(),
                    deviceToken = o.optString("deviceToken", "").trim(),
                    mac = normalizeMacOrEmpty(o.optString("mac", "")),
                    preferUdp = o.optBoolean("preferUdp", true),
                    lastConnectedMs = o.optLong("lastConnectedMs", 0L),
                )
            )
        }
        return out
    }

    fun findMatching(
        hostId: String? = null,
        host: String = "",
        httpsPort: Int = 48443,
    ): SavedHostDevice? {
        val cleanHostId = hostId?.trim().orEmpty()
        val all = list()
        if (cleanHostId.isNotEmpty()) {
            all.firstOrNull { it.hostId == cleanHostId }?.let { return it }
        }
        if (host.isNotBlank()) {
            return all.firstOrNull { it.host == host.trim() && it.httpsPort == httpsPort }
        }
        return null
    }

    fun upsert(device: SavedHostDevice): List<SavedHostDevice> {
        val existing = list().toMutableList()
        val cleanHostId = device.hostId.trim()
        val cleanCert = normalizeCertSha256(device.certSha256)
        val cleanMac = normalizeMacOrEmpty(device.mac)

        val previous = existing.firstOrNull { cur ->
            cur.id == device.id ||
                (cleanHostId.isNotEmpty() && cur.hostId == cleanHostId) ||
                (cur.host == device.host && cur.httpsPort == device.httpsPort)
        }

        val merged = device.copy(
            id = previous?.id ?: device.id.ifBlank { UUID.randomUUID().toString() },
            hostId = cleanHostId.ifEmpty { previous?.hostId.orEmpty() },
            certSha256 = cleanCert.ifEmpty { previous?.certSha256.orEmpty() },
            deviceId = device.deviceId.trim().ifEmpty { previous?.deviceId.orEmpty() },
            deviceToken = device.deviceToken.trim().ifEmpty { previous?.deviceToken.orEmpty() },
            mac = cleanMac.ifEmpty { previous?.mac.orEmpty() },
        )

        existing.removeAll { cur ->
            cur.id == merged.id ||
                (merged.hostId.isNotEmpty() && cur.hostId == merged.hostId) ||
                (cur.host == merged.host && cur.httpsPort == merged.httpsPort)
        }
        existing.add(0, merged)
        val trimmed = existing.take(MAX_SAVED_HOSTS)
        saveAll(trimmed)
        return trimmed
    }

    fun saveTrustedCredential(
        hostId: String,
        hostName: String,
        host: String,
        httpsPort: Int,
        udpPort: Int,
        certSha256: String,
        deviceId: String,
        deviceToken: String,
        mac: String = "",
        preferUdp: Boolean = true,
    ): SavedHostDevice {
        val cleanDeviceId = deviceId.trim()
        val cleanToken = deviceToken.trim()
        val existing = findMatching(hostId = hostId, host = host, httpsPort = httpsPort)
        val entry = SavedHostDevice(
            id = existing?.id ?: UUID.randomUUID().toString(),
            hostId = hostId.trim().ifEmpty { existing?.hostId.orEmpty() },
            name = hostName.trim().ifEmpty { existing?.name ?: host },
            host = host.trim(),
            httpsPort = httpsPort,
            udpPort = udpPort,
            pin = "",
            certSha256 = normalizeCertSha256(certSha256).ifEmpty { existing?.certSha256.orEmpty() },
            deviceId = cleanDeviceId,
            deviceToken = cleanToken,
            mac = normalizeMacOrEmpty(mac).ifEmpty { existing?.mac.orEmpty() },
            preferUdp = preferUdp,
            lastConnectedMs = System.currentTimeMillis(),
        )
        upsert(entry)
        return entry
    }

    /**
     * Clears stored device token and legacy PIN when a device is revoked on the host,
     * preserving host metadata (name, MAC, hostId) so the user can see the card and re-pair.
     */
    fun revokeDeviceToken(
        hostId: String? = null,
        host: String? = null,
        httpsPort: Int? = null,
        deviceId: String? = null,
    ): List<SavedHostDevice> {
        val cleanHostId = hostId?.trim().orEmpty()
        val cleanHost = host?.trim().orEmpty()
        val cleanDevId = deviceId?.trim().orEmpty()
        val updated = list().map { item ->
            val matched = (cleanHostId.isNotEmpty() && item.hostId == cleanHostId) ||
                (cleanDevId.isNotEmpty() && item.deviceId == cleanDevId) ||
                (cleanHost.isNotEmpty() && item.host == cleanHost && (httpsPort == null || item.httpsPort == httpsPort))
            if (matched) {
                item.copy(deviceToken = "", pin = "")
            } else {
                item
            }
        }
        saveAll(updated)
        return updated
    }

    /**
     * Strictly requires BOTH [hostId] and [certSha256] to match before updating a saved host's IP.
     * Never updates IP on `hostId` alone.
     */
    fun updateHostEndpointStrictly(
        hostId: String,
        certSha256: String,
        newIp: String,
        newHttpsPort: Int? = null,
        newUdpPort: Int? = null,
        newHostName: String? = null,
        newMac: String? = null,
    ): SavedHostDevice? {
        val cleanIp = newIp.trim()
        if (cleanIp.isEmpty()) return null
        val listNow = list()
        val idx = listNow.indexOfFirst { matchesHostAndCertStrictly(it, hostId, certSha256) }
        if (idx < 0) return null
        val cur = listNow[idx]
        val updated = cur.copy(
            host = cleanIp,
            httpsPort = newHttpsPort?.takeIf { it in 1..65535 } ?: cur.httpsPort,
            udpPort = newUdpPort?.takeIf { it in 1..65535 } ?: cur.udpPort,
            name = newHostName?.trim()?.takeIf { it.isNotEmpty() } ?: cur.name,
            mac = normalizeMacOrEmpty(newMac.orEmpty()).ifEmpty { cur.mac },
        )
        val mutable = listNow.toMutableList()
        mutable[idx] = updated
        saveAll(mutable)
        return updated
    }

    fun delete(id: String): List<SavedHostDevice> {
        val remaining = list().filterNot { it.id == id }
        saveAll(remaining)
        return remaining
    }

    private fun saveAll(list: List<SavedHostDevice>) {
        val arr = JSONArray()
        for (d in list) {
            arr.put(
                JSONObject()
                    .put("id", d.id)
                    .put("hostId", d.hostId)
                    .put("name", d.name)
                    .put("host", d.host)
                    .put("httpsPort", d.httpsPort)
                    .put("udpPort", d.udpPort)
                    .put("pin", d.pin)
                    .put("certSha256", normalizeCertSha256(d.certSha256))
                    .put("deviceId", d.deviceId)
                    .put("deviceToken", d.deviceToken)
                    .put("mac", normalizeMacOrEmpty(d.mac))
                    .put("preferUdp", d.preferUdp)
                    .put("lastConnectedMs", d.lastConnectedMs)
            )
        }
        backend.putString(KEY_DEVICES_JSON, arr.toString())
    }

    companion object {
        private const val PREFS_NAME = "campus_devices"
        private const val KEY_DEVICES_JSON = "devices_json"
        private const val KEY_CLIENT_DEVICE_ID = "local_client_device_id"
        private const val MAX_SAVED_HOSTS = 20

        fun forTesting(backend: StorageBackend): DeviceStore = DeviceStore(backend)

        fun normalizeCertSha256(raw: String): String {
            return raw.replace(":", "").trim().lowercase()
        }

        fun isValidCertSha256(raw: String): Boolean {
            return normalizeCertSha256(raw).matches(Regex("^[0-9a-f]{64}$"))
        }

        fun matchesHostAndCertStrictly(
            saved: SavedHostDevice,
            candidateHostId: String?,
            candidateCertSha256: String?,
        ): Boolean {
            val savedId = saved.hostId.trim()
            val candId = candidateHostId?.trim().orEmpty()
            if (savedId.isEmpty() || candId.isEmpty() || savedId != candId) return false

            val savedCert = normalizeCertSha256(saved.certSha256)
            val candCert = normalizeCertSha256(candidateCertSha256.orEmpty())
            if (!isValidCertSha256(savedCert) || !isValidCertSha256(candCert)) return false
            return savedCert == candCert
        }

        fun normalizeMacOrEmpty(raw: String): String {
            val hex = raw.replace(":", "").replace("-", "").replace(".", "").trim().uppercase()
            if (!hex.matches(Regex("^[0-9A-F]{12}$"))) return ""
            return hex.chunked(2).joinToString(":")
        }
    }
}
