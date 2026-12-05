package com.campusstream.android.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import com.campusstream.android.protocol.PairingUriParser
import com.campusstream.android.storage.DeviceStore
import java.io.ByteArrayOutputStream
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

data class DiscoveredHost(
    val hostId: String,
    val hostName: String,
    val ip: String,
    val httpsPort: Int,
    val udpPort: Int,
    val certSha256: String,
    val mac: String = "",
    val serviceType: String = LanMdnsDiscovery.MDNS_SERVICE_UDP,
)

/**
 * Pure-Kotlin strict host identity matcher and LAN mDNS/NSD discovery helper.
 *
 * Security invariant: DHCP IP auto-recovery MUST strictly verify BOTH `hostId` AND `certSha256`
 * match the saved host record. Never update a saved IP on `hostId` alone.
 */
object LanMdnsDiscovery {

    const val MDNS_SERVICE_UDP = "_campusrdp._udp.local"
    const val MDNS_SERVICE_TCP = "_campusstream._tcp.local"
    const val NSD_TYPE_UDP = "_campusrdp._udp."
    const val NSD_TYPE_TCP = "_campusstream._tcp."
    const val MDNS_MULTICAST_ADDR = "224.0.0.251"
    const val MDNS_PORT = 5353

    private const val DNS_TYPE_A = 1
    private const val DNS_TYPE_PTR = 12
    private const val DNS_TYPE_TXT = 16
    private const val DNS_TYPE_SRV = 33
    private const val DNS_CLASS_IN = 1

    fun matchesSavedHostStrictly(
        savedHostId: String?,
        savedCertSha256: String?,
        candidate: DiscoveredHost,
    ): Boolean {
        val cleanSavedId = savedHostId?.trim().orEmpty()
        val cleanCandId = candidate.hostId.trim()
        if (cleanSavedId.isEmpty() || cleanCandId.isEmpty() || cleanSavedId != cleanCandId) {
            return false
        }

        val cleanSavedCert = DeviceStore.normalizeCertSha256(savedCertSha256.orEmpty())
        val cleanCandCert = DeviceStore.normalizeCertSha256(candidate.certSha256)
        if (!DeviceStore.isValidCertSha256(cleanSavedCert) || !DeviceStore.isValidCertSha256(cleanCandCert)) {
            return false
        }
        if (cleanSavedCert != cleanCandCert) {
            return false
        }

        val ip = candidate.ip.trim()
        if (ip.isEmpty() || PairingUriParser.isDisallowedCampusIp(ip)) {
            return false
        }
        if (candidate.httpsPort !in 1..65535) {
            return false
        }
        return true
    }

    fun selectBestMatchStrictly(
        savedHostId: String?,
        savedCertSha256: String?,
        candidates: List<DiscoveredHost>,
    ): DiscoveredHost? {
        return candidates.firstOrNull { matchesSavedHostStrictly(savedHostId, savedCertSha256, it) }
    }

    fun encodeMdnsQuery(service: String = MDNS_SERVICE_UDP): ByteArray {
        val out = ByteArrayOutputStream()
        // 12-byte DNS header: ID=0, flags=0, QDCOUNT=1, AN=0, NS=0, AR=0
        out.write(byteArrayOf(0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0))
        writeDnsName(out, service)
        out.write(byteArrayOf(0, DNS_TYPE_PTR.toByte(), 0, DNS_CLASS_IN.toByte()))
        return out.toByteArray()
    }

    private fun writeDnsName(out: ByteArrayOutputStream, name: String) {
        val clean = name.trim().trimEnd('.')
        if (clean.isNotEmpty()) {
            for (label in clean.split('.')) {
                val bytes = label.toByteArray(StandardCharsets.UTF_8)
                if (bytes.isEmpty() || bytes.size > 63) continue
                out.write(bytes.size)
                out.write(bytes)
            }
        }
        out.write(0)
    }

    private data class DnsRecord(
        val name: String,
        val type: Int,
        val value: Any?,
    )

    private data class SrvValue(
        val port: Int,
        val target: String,
    )

    fun decodeMdnsResponse(buf: ByteArray, length: Int = buf.size): DiscoveredHost? {
        if (length < 12 || buf.size < length) return null
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.BIG_ENDIAN)
        val flags = bb.getShort(2).toInt() and 0xFFFF
        if ((flags and 0x8000) == 0) return null // Not a response

        val qdCount = bb.getShort(4).toInt() and 0xFFFF
        val anCount = bb.getShort(6).toInt() and 0xFFFF
        val nsCount = bb.getShort(8).toInt() and 0xFFFF
        val arCount = bb.getShort(10).toInt() and 0xFFFF

        var offset = 12
        for (i in 0 until qdCount) {
            val qn = decodeDnsName(buf, offset, length) ?: return null
            offset = qn.second + 4
            if (offset > length) return null
        }

        val records = ArrayList<DnsRecord>(anCount + nsCount + arCount)
        val totalRr = (anCount + nsCount + arCount).coerceAtMost(64)
        for (i in 0 until totalRr) {
            val rn = decodeDnsName(buf, offset, length) ?: break
            offset = rn.second
            if (offset + 10 > length) break
            val type = ((buf[offset].toInt() and 0xFF) shl 8) or (buf[offset + 1].toInt() and 0xFF)
            val rdLength = ((buf[offset + 8].toInt() and 0xFF) shl 8) or (buf[offset + 9].toInt() and 0xFF)
            offset += 10
            if (offset + rdLength > length) break
            val rdataEnd = offset + rdLength
            val value: Any? = when (type) {
                DNS_TYPE_PTR -> decodeDnsName(buf, offset, rdataEnd)?.first
                DNS_TYPE_A -> if (rdLength == 4) {
                    "${buf[offset].toInt() and 0xFF}.${buf[offset + 1].toInt() and 0xFF}.${buf[offset + 2].toInt() and 0xFF}.${buf[offset + 3].toInt() and 0xFF}"
                } else null
                DNS_TYPE_TXT -> decodeTxtEntries(buf, offset, rdataEnd)
                DNS_TYPE_SRV -> if (rdLength >= 6) {
                    val port = ((buf[offset + 4].toInt() and 0xFF) shl 8) or (buf[offset + 5].toInt() and 0xFF)
                    val target = decodeDnsName(buf, offset + 6, rdataEnd)?.first.orEmpty()
                    SrvValue(port, target)
                } else null
                else -> null
            }
            records.add(DnsRecord(rn.first.lowercase(), type, value))
            offset = rdataEnd
        }

        val ptrRec = records.firstOrNull {
            it.type == DNS_TYPE_PTR &&
                (it.name == MDNS_SERVICE_UDP || it.name == MDNS_SERVICE_TCP)
        } ?: return null

        val instanceName = (ptrRec.value as? String)?.lowercase() ?: return null
        val srvRec = records.firstOrNull { it.type == DNS_TYPE_SRV && it.name == instanceName }
        val srvVal = srvRec?.value as? SrvValue
        val txtRec = records.firstOrNull { it.type == DNS_TYPE_TXT && it.name == instanceName }
        @Suppress("UNCHECKED_CAST")
        val txtList = txtRec?.value as? List<String> ?: emptyList()

        val txtMap = HashMap<String, String>()
        for (entry in txtList) {
            val eq = entry.indexOf('=')
            if (eq > 0) {
                txtMap[entry.substring(0, eq)] = entry.substring(eq + 1)
            }
        }

        val aRec = if (srvVal != null && srvVal.target.isNotEmpty()) {
            records.firstOrNull { it.type == DNS_TYPE_A && it.name == srvVal.target.lowercase() }
        } else {
            records.firstOrNull { it.type == DNS_TYPE_A }
        }

        val ip = (aRec?.value as? String)?.trim().orEmpty()
        if (ip.isEmpty()) return null

        val hostId = txtMap["hostId"]?.trim().orEmpty()
        val hostName = txtMap["hostName"]?.trim().orEmpty().ifEmpty { hostId }
        val httpsPort = txtMap["httpsPort"]?.toIntOrNull()?.takeIf { it in 1..65535 }
            ?: srvVal?.port?.takeIf { it in 1..65535 }
            ?: 48443
        val udpPort = txtMap["udpPort"]?.toIntOrNull()?.takeIf { it in 1..65535 } ?: 48444
        val certSha256 = DeviceStore.normalizeCertSha256(txtMap["certSha256"].orEmpty())
        val mac = DeviceStore.normalizeMacOrEmpty(txtMap["mac"].orEmpty())

        if (hostId.isEmpty() || certSha256.isEmpty()) return null
        return DiscoveredHost(
            hostId = hostId,
            hostName = hostName,
            ip = ip,
            httpsPort = httpsPort,
            udpPort = udpPort,
            certSha256 = certSha256,
            mac = mac,
            serviceType = ptrRec.name,
        )
    }

    private fun decodeDnsName(buf: ByteArray, startOffset: Int, maxEndOffset: Int): Pair<String, Int>? {
        val labels = ArrayList<String>()
        val visited = HashSet<Int>()
        var offset = startOffset
        var endOffset: Int? = null
        var jumps = 0

        while (true) {
            val limit = if (endOffset == null) maxEndOffset else buf.size
            if (offset < 0 || offset >= limit) return null
            val len = buf[offset].toInt() and 0xFF
            if (len == 0) {
                if (endOffset == null) endOffset = offset + 1
                break
            }
            if ((len and 0xC0) == 0xC0) {
                if (offset + 1 >= limit) return null
                if (endOffset == null) endOffset = offset + 2
                val ptr = ((len and 0x3F) shl 8) or (buf[offset + 1].toInt() and 0xFF)
                if (ptr >= buf.size || !visited.add(ptr) || ++jumps > 16) return null
                offset = ptr
                continue
            }
            if ((len and 0xC0) != 0) return null
            val next = offset + 1 + len
            if (next > limit) return null
            labels.add(String(buf, offset + 1, len, StandardCharsets.UTF_8))
            offset = next
        }
        return labels.joinToString(".") to (endOffset ?: offset)
    }

    private fun decodeTxtEntries(buf: ByteArray, start: Int, end: Int): List<String> {
        val out = ArrayList<String>()
        var i = start
        while (i < end) {
            val len = buf[i++].toInt() and 0xFF
            if (i + len > end) break
            out.add(String(buf, i, len, StandardCharsets.UTF_8))
            i += len
        }
        return out
    }

    /**
     * Runs mDNS multicast + Android NsdManager discovery concurrently for up to [timeoutMs]
     * to find a host matching BOTH [savedHostId] AND [savedCertSha256].
     */
    fun discoverMatchingHost(
        context: Context,
        savedHostId: String,
        savedCertSha256: String,
        timeoutMs: Long = 2600L,
    ): DiscoveredHost? {
        if (savedHostId.isBlank() || !DeviceStore.isValidCertSha256(savedCertSha256)) {
            return null
        }
        val matched = AtomicReference<DiscoveredHost?>(null)
        val latch = CountDownLatch(1)

        val acceptCandidate: (DiscoveredHost) -> Unit = { cand ->
            if (matchesSavedHostStrictly(savedHostId, savedCertSha256, cand)) {
                if (matched.compareAndSet(null, cand)) {
                    latch.countDown()
                }
            }
        }

        val wifiLock = try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            wm?.createMulticastLock("CampusStreamMdns")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            null
        }

        val multicastThread = Thread({
            probeViaMulticast(timeoutMs, acceptCandidate)
        }, "CampusMdnsProbe").apply {
            isDaemon = true
            start()
        }

        val nsdCleanups = startNsdDiscovery(context, acceptCandidate)

        try {
            latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
        } finally {
            nsdCleanups.forEach { cleanup ->
                try { cleanup() } catch (_: Exception) {}
            }
            multicastThread.interrupt()
            try { wifiLock?.release() } catch (_: Exception) {}
        }

        return matched.get()
    }

    /**
     * Quick scan of LAN mDNS hosts (used by MainActivity to update online indicators / IPs).
     */
    fun scanLanHosts(context: Context, timeoutMs: Long = 1600L): List<DiscoveredHost> {
        val found = LinkedHashMap<String, DiscoveredHost>()
        val wifiLock = try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            wm?.createMulticastLock("CampusStreamMdnsScan")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            null
        }
        try {
            probeViaMulticast(timeoutMs) { cand ->
                synchronized(found) {
                    found[cand.hostId] = cand
                }
            }
        } finally {
            try { wifiLock?.release() } catch (_: Exception) {}
        }
        return synchronized(found) { found.values.toList() }
    }

    private fun probeViaMulticast(
        timeoutMs: Long,
        onDiscovered: (DiscoveredHost) -> Unit,
    ) {
        val sockets = ArrayList<MulticastSocket>()
        try {
            val group = InetAddress.getByName(MDNS_MULTICAST_ADDR)
            val ifaces = NetworkInterface.getNetworkInterfaces()
            if (ifaces != null) {
                while (ifaces.hasMoreElements()) {
                    val ni = ifaces.nextElement()
                    if (!ni.isUp || ni.isLoopback || !ni.supportsMulticast()) continue
                    val hasValidCampusIp = ni.interfaceAddresses.any { ia ->
                        val ip = ia.address?.hostAddress?.substringBefore('%') ?: return@any false
                        !PairingUriParser.isDisallowedCampusIp(ip)
                    }
                    if (!hasValidCampusIp) continue
                    try {
                        val ms = MulticastSocket(null).apply {
                            reuseAddress = true
                            bind(InetSocketAddress(MDNS_PORT))
                            networkInterface = ni
                            joinGroup(InetSocketAddress(group, MDNS_PORT), ni)
                            soTimeout = 350
                        }
                        sockets.add(ms)
                    } catch (_: Exception) {
                    }
                }
            }
            if (sockets.isEmpty()) {
                try {
                    val ms = MulticastSocket(MDNS_PORT).apply {
                        reuseAddress = true
                        joinGroup(group)
                        soTimeout = 350
                    }
                    sockets.add(ms)
                } catch (_: Exception) {
                }
            }

            val qUdp = encodeMdnsQuery(MDNS_SERVICE_UDP)
            val qTcp = encodeMdnsQuery(MDNS_SERVICE_TCP)
            for (ms in sockets) {
                try {
                    ms.send(DatagramPacket(qUdp, qUdp.size, group, MDNS_PORT))
                    ms.send(DatagramPacket(qTcp, qTcp.size, group, MDNS_PORT))
                } catch (_: Exception) {
                }
            }

            val deadline = System.currentTimeMillis() + timeoutMs
            val buf = ByteArray(4096)
            val pkt = DatagramPacket(buf, buf.size)
            while (!Thread.currentThread().isInterrupted && System.currentTimeMillis() < deadline) {
                var receivedAny = false
                for (ms in sockets) {
                    try {
                        ms.receive(pkt)
                        receivedAny = true
                        val decoded = decodeMdnsResponse(pkt.data, pkt.length)
                        if (decoded != null) {
                            onDiscovered(decoded)
                        }
                    } catch (_: Exception) {
                    }
                }
                if (!receivedAny && sockets.isEmpty()) break
            }
        } catch (_: Exception) {
        } finally {
            for (ms in sockets) {
                try { ms.close() } catch (_: Exception) {}
            }
        }
    }

    private fun startNsdDiscovery(
        context: Context,
        onDiscovered: (DiscoveredHost) -> Unit,
    ): List<() -> Unit> {
        val nsd = try {
            context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
        } catch (_: Exception) {
            null
        } ?: return emptyList()

        val cleanups = ArrayList<() -> Unit>()
        for (serviceType in listOf(NSD_TYPE_UDP, NSD_TYPE_TCP)) {
            val discoveryListener = object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(regType: String) = Unit
                override fun onDiscoveryStopped(serviceType: String) = Unit
                override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
                override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
                override fun onServiceLost(serviceInfo: NsdServiceInfo) = Unit
                override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                    try {
                        @Suppress("DEPRECATION")
                        nsd.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                            override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) = Unit
                            override fun onServiceResolved(resolved: NsdServiceInfo) {
                                @Suppress("DEPRECATION")
                                val ip = resolved.host?.hostAddress?.substringBefore('%').orEmpty()
                                val attrs = resolved.attributes
                                fun attrStr(key: String): String {
                                    val raw = attrs[key] ?: return ""
                                    return String(raw, StandardCharsets.UTF_8).trim()
                                }
                                val hostId = attrStr("hostId")
                                val cert = DeviceStore.normalizeCertSha256(attrStr("certSha256"))
                                if (ip.isEmpty() || hostId.isEmpty() || cert.isEmpty()) return
                                val httpsPort = attrStr("httpsPort").toIntOrNull()?.takeIf { it in 1..65535 }
                                    ?: resolved.port.takeIf { it in 1..65535 }
                                    ?: 48443
                                val udpPort = attrStr("udpPort").toIntOrNull()?.takeIf { it in 1..65535 } ?: 48444
                                onDiscovered(
                                    DiscoveredHost(
                                        hostId = hostId,
                                        hostName = attrStr("hostName").ifEmpty { resolved.serviceName },
                                        ip = ip,
                                        httpsPort = httpsPort,
                                        udpPort = udpPort,
                                        certSha256 = cert,
                                        mac = DeviceStore.normalizeMacOrEmpty(attrStr("mac")),
                                        serviceType = serviceType,
                                    )
                                )
                            }
                        })
                    } catch (_: Exception) {
                    }
                }
            }
            try {
                nsd.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, discoveryListener)
                cleanups.add {
                    try { nsd.stopServiceDiscovery(discoveryListener) } catch (_: Exception) {}
                }
            } catch (_: Exception) {
            }
        }
        return cleanups
    }
}
