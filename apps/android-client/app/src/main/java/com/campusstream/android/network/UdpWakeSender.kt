package com.campusstream.android.network

import com.campusstream.android.protocol.PairingUriParser
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface

data class WakeResult(
    val normalizedMac: String,
    val sentTargets: List<String>,
    val packetBytes: Int = UdpWakeSender.MAGIC_PACKET_BYTES,
)

/**
 * Pure-Kotlin Wake-on-LAN (WoL) 102-byte UDP magic packet builder and LAN broadcaster.
 */
object UdpWakeSender {

    const val WOL_PORT = 9
    const val MAGIC_PACKET_BYTES = 102

    fun normalizeMac(rawMac: String): String? {
        val hex = rawMac.replace(":", "")
            .replace("-", "")
            .replace(".", "")
            .trim()
            .uppercase()
        if (!hex.matches(Regex("^[0-9A-F]{12}$"))) return null
        return hex.chunked(2).joinToString(":")
    }

    fun parseMacBytes(rawMac: String): ByteArray {
        val normalized = normalizeMac(rawMac)
            ?: throw IllegalArgumentException("无效的网卡 MAC 地址: $rawMac")
        val parts = normalized.split(':')
        val bytes = ByteArray(6)
        for (i in 0 until 6) {
            bytes[i] = parts[i].toInt(16).toByte()
        }
        return bytes
    }

    /**
     * Builds the standard 102-byte Wake-on-LAN magic packet:
     * 6 bytes of `0xFF` followed by 16 repetitions of the 6-byte MAC address.
     */
    fun buildMagicPacket(macAddress: String): ByteArray {
        val macBytes = parseMacBytes(macAddress)
        val packet = ByteArray(MAGIC_PACKET_BYTES)
        for (i in 0 until 6) {
            packet[i] = 0xFF.toByte()
        }
        for (rep in 0 until 16) {
            System.arraycopy(macBytes, 0, packet, 6 + rep * 6, 6)
        }
        return packet
    }

    fun computeBroadcastTargets(
        hostIp: String?,
        interfaceBroadcasts: List<String> = emptyList(),
    ): List<String> {
        val targets = LinkedHashSet<String>()
        val cleanHost = hostIp?.trim().orEmpty()
        if (cleanHost.isNotEmpty() && !PairingUriParser.isDisallowedCampusIp(cleanHost)) {
            val parts = cleanHost.split('.')
            if (parts.size == 4) {
                val nums = parts.mapNotNull { it.toIntOrNull() }
                if (nums.size == 4 && nums.all { it in 0..255 } && nums[0] != 127) {
                    targets.add("${nums[0]}.${nums[1]}.${nums[2]}.255")
                }
            }
        }
        for (bcast in interfaceBroadcasts) {
            val clean = bcast.trim()
            if (clean.isNotEmpty() && !PairingUriParser.isDisallowedCampusIp(clean)) {
                targets.add(clean)
            }
        }
        targets.add("255.255.255.255")
        return targets.toList()
    }

    fun discoverActiveInterfaceBroadcasts(): List<String> {
        val out = ArrayList<String>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return out
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                for (ia in iface.interfaceAddresses) {
                    val addr = ia.address?.hostAddress?.substringBefore('%') ?: continue
                    if (PairingUriParser.isDisallowedCampusIp(addr)) continue
                    val bcast = ia.broadcast?.hostAddress?.substringBefore('%') ?: continue
                    if (!PairingUriParser.isDisallowedCampusIp(bcast)) {
                        out.add(bcast)
                    }
                }
            }
        } catch (_: Exception) {
        }
        return out
    }

    fun sendMagicPacket(
        macAddress: String,
        hostIp: String? = null,
        port: Int = WOL_PORT,
    ): WakeResult {
        val normalized = normalizeMac(macAddress)
            ?: throw IllegalArgumentException("无效的网卡 MAC 地址: $macAddress")
        val packet = buildMagicPacket(normalized)
        val targets = computeBroadcastTargets(hostIp, discoverActiveInterfaceBroadcasts())
        val sent = ArrayList<String>(targets.size)

        DatagramSocket().use { sock ->
            sock.broadcast = true
            for (target in targets) {
                try {
                    val addr = InetAddress.getByName(target)
                    sock.send(DatagramPacket(packet, packet.size, addr, port))
                    sent.add(target)
                } catch (_: Exception) {
                }
            }
        }
        if (sent.isEmpty()) {
            throw IllegalStateException("未能向局域网发送唤醒包，请检查手机是否已连接同一校园网 Wi-Fi")
        }
        return WakeResult(
            normalizedMac = normalized,
            sentTargets = sent,
            packetBytes = packet.size,
        )
    }
}
