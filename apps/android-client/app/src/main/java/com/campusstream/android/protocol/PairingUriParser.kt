package com.campusstream.android.protocol

import com.campusstream.android.storage.DeviceStore
import org.json.JSONObject
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Base64

data class PairingEndpoint(
    val ip: String,
    val httpsPort: Int,
    val udpPort: Int,
    val ifIndex: Int,
    val linkSpeedMbps: Int,
    val kind: String,
)

data class PairingBundle(
    val version: Int = 1,
    val hostId: String,
    val hostName: String,
    val pin: String,
    val pairCode: String = "",
    val mode: String = "pin",
    val expiresAt: Long = 0L,
    val mac: String = "",
    val certSha256: String,
    val endpoints: List<PairingEndpoint>,
) {
    val authCredential: String
        get() = pairCode.ifBlank { pin }

    val isV2Pair: Boolean
        get() = version >= 2

    fun isExpired(nowMs: Long = System.currentTimeMillis()): Boolean {
        return expiresAt > 0L && nowMs > expiresAt
    }
}

object PairingUriParser {

    fun isDisallowedCampusIp(ip: String): Boolean {
        val parts = ip.trim().split('.')
        if (parts.size != 4) return true
        val nums = parts.map { it.toIntOrNull() ?: return true }
        if (nums.any { it < 0 || it > 255 }) return true
        val a = nums[0]
        val b = nums[1]
        // Filter Meta TUN 198.18.0.0/15 and APIPA 169.254.0.0/16 and unspecified 0.0.0.0
        if (a == 198 && (b == 18 || b == 19)) return true
        if (a == 169 && b == 254) return true
        if (a == 0) return true
        return false
    }

    fun parse(rawInput: String): PairingBundle {
        val trimmed = rawInput.trim()
        require(trimmed.isNotEmpty()) { "配对信息不能为空" }

        var expectedUriVersion: Int? = null
        val jsonStr: String = when {
            trimmed.startsWith("campusrdp://v2/connect?") -> {
                expectedUriVersion = 2
                extractQueryPayload(trimmed)
            }

            trimmed.startsWith("campusrdp://v2/") -> {
                expectedUriVersion = 2
                val b64 = trimmed.removePrefix("campusrdp://v2/").trim()
                require(b64.isNotEmpty()) { "campusrdp://v2 URI 为空" }
                decodeBase64UrlToUtf8(b64)
            }

            trimmed.startsWith("campusrdp://v1/connect?") -> {
                expectedUriVersion = 1
                extractQueryPayload(trimmed)
            }

            trimmed.startsWith("campusrdp://v1/") -> {
                expectedUriVersion = 1
                val b64 = trimmed.removePrefix("campusrdp://v1/").trim()
                require(b64.isNotEmpty()) { "campusrdp://v1 URI 为空" }
                decodeBase64UrlToUtf8(b64)
            }

            trimmed.startsWith("{") -> trimmed

            else -> throw IllegalArgumentException("不支持的配对格式，应以 campusrdp://v2/ 或 campusrdp://v1/ 开头")
        }

        val obj = JSONObject(jsonStr)
        val ver = obj.optInt("v", 0)
        require(ver == 1 || ver == 2) { "不支持的配对协议版本: $ver" }
        if (expectedUriVersion != null) {
            require(ver == expectedUriVersion) { "配对链接版本不一致: URI 为 v$expectedUriVersion，载荷为 v$ver" }
        }

        val hostId = obj.optNonNullString("hostId")
        val hostName = obj.optNonNullString("hostName").ifEmpty { hostId }
        val rawPairCode = obj.optNonNullString("pairCode")
        val rawPin = obj.optNonNullString("pin")
        val effectiveCode = if (ver == 2) rawPairCode.ifEmpty { rawPin } else rawPin.ifEmpty { rawPairCode }
        require(effectiveCode.length >= 4) {
            if (ver == 2) "配对链接缺少有效配对码 (pairCode)" else "配对链接缺少有效 PIN"
        }

        val mode = obj.optNonNullString("mode").ifEmpty { if (ver == 2) "pair" else "pin" }
        val expiresAt = when {
            !obj.isNull("expiresAt") -> obj.optLong("expiresAt", 0L)
            !obj.isNull("expiresAtMs") -> obj.optLong("expiresAtMs", 0L)
            else -> 0L
        }.coerceAtLeast(0L)
        val mac = DeviceStore.normalizeMacOrEmpty(obj.optNonNullString("mac"))

        val certSha256 = obj.optNonNullString("certSha256")
            .replace(":", "")
            .trim()
            .lowercase()
        require(certSha256.matches(Regex("^[0-9a-f]{64}$"))) {
            "证书指纹 certSha256 格式无效"
        }

        val topHttpsPort = obj.optInt("httpsPort", 48443).takeIf { it in 1..65535 } ?: 48443
        val topUdpPort = obj.optInt("udpPort", 48444).takeIf { it in 1..65535 } ?: 48444

        val epsArr = obj.optJSONArray("endpoints")
            ?: throw IllegalArgumentException("配对链接缺少 endpoints")

        val endpoints = mutableListOf<PairingEndpoint>()
        for (i in 0 until epsArr.length()) {
            val ep = epsArr.optJSONObject(i) ?: continue
            val ip = ep.optNonNullString("ip").ifEmpty { ep.optNonNullString("ipv4") }
            if (ip.isEmpty() || isDisallowedCampusIp(ip)) continue
            val httpsPort = ep.optInt("httpsPort", topHttpsPort)
            val udpPort = ep.optInt("udpPort", topUdpPort)
            if (httpsPort !in 1..65535 || udpPort !in 1..65535) continue
            endpoints.add(
                PairingEndpoint(
                    ip = ip,
                    httpsPort = httpsPort,
                    udpPort = udpPort,
                    ifIndex = ep.optInt("ifIndex", 0),
                    linkSpeedMbps = ep.optInt("linkSpeedMbps", 0),
                    kind = ep.optNonNullString("kind", "lan"),
                )
            )
        }

        require(endpoints.isNotEmpty()) {
            "未在配对链接中找到有效的校园网物理地址（虚拟/TUN 地址已被过滤）"
        }

        return PairingBundle(
            version = ver,
            hostId = hostId.ifEmpty { endpoints.first().ip },
            hostName = hostName.ifEmpty { endpoints.first().ip },
            pin = rawPin.ifEmpty { effectiveCode },
            pairCode = rawPairCode,
            mode = mode,
            expiresAt = expiresAt,
            mac = mac,
            certSha256 = certSha256,
            endpoints = endpoints,
        )
    }

    private fun JSONObject.optNonNullString(key: String, fallback: String = ""): String {
        if (!has(key) || isNull(key)) return fallback
        return optString(key, fallback).trim()
    }

    private fun extractQueryPayload(uri: String): String {
        val query = uri.substringAfter("?")
        val dParam = query.split('&')
            .mapNotNull { pair ->
                val idx = pair.indexOf('=')
                if (idx > 0 && pair.substring(0, idx) == "d") {
                    URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8.name())
                } else null
            }
            .firstOrNull() ?: throw IllegalArgumentException("campusrdp URI 缺少参数 d")
        return decodeBase64UrlToUtf8(dParam)
    }

    private fun decodeBase64UrlToUtf8(input: String): String {
        val normalized = input.replace('-', '+').replace('_', '/')
        val pad = (4 - (normalized.length % 4)) % 4
        val padded = normalized + "=".repeat(pad)
        val bytes = Base64.getDecoder().decode(padded)
        return String(bytes, StandardCharsets.UTF_8)
    }
}
