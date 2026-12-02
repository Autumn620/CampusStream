package com.campusstream.android.protocol

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

object CrConstants {
    const val CR_HEADER_BYTES = 40
    const val CR_MSG_VIDEO = 0x01
    const val CR_MSG_AUDIO = 0x02

    const val CR_FLAG_KEYFRAME = 0x01
    const val CR_FLAG_HEVC = 0x02
    const val CR_FLAG_PCM = 0x04

    const val CRCK_HEADER_BYTES = 16
    const val CRCK_FLAG_KEYFRAME = 0x01
    const val CRCK_FLAG_AUDIO = 0x02

    const val MAX_UDP_DATAGRAM_BYTES = 1400
    const val MAX_CHUNK_PAYLOAD = MAX_UDP_DATAGRAM_BYTES - CRCK_HEADER_BYTES

    val PRESET_IDX_TO_ID = mapOf(
        0 to "smooth",
        1 to "balanced",
        2 to "ultra",
        3 to "max",
        255 to "custom",
    )

    fun presetIdToIndex(presetId: String): Int = when (presetId.trim().lowercase()) {
        "smooth" -> 0
        "balanced" -> 1
        "ultra" -> 2
        "max" -> 3
        else -> 255
    }
}

sealed class CrPacket {
    abstract val seq: Long
    abstract val tCapUs: Long
    abstract val tEncUs: Long
    abstract val tSendUs: Long
    abstract val payload: ByteArray
    abstract val wireBytes: Int

    data class Video(
        override val seq: Long,
        val width: Int,
        val height: Int,
        val fps: Int,
        val presetIdx: Int,
        val presetId: String,
        val isKeyframe: Boolean,
        val codec: String,
        override val tCapUs: Long,
        override val tEncUs: Long,
        override val tSendUs: Long,
        override val payload: ByteArray,
        override val wireBytes: Int,
    ) : CrPacket()

    data class Audio(
        override val seq: Long,
        val sampleRate: Int,
        val channels: Int,
        val frameMs: Int,
        val codec: String,
        override val tCapUs: Long,
        override val tEncUs: Long,
        override val tSendUs: Long,
        override val payload: ByteArray,
        override val wireBytes: Int,
    ) : CrPacket()
}

data class CrckChunk(
    val frameId: Long,
    val chunkIdx: Int,
    val totalChunks: Int,
    val chunkPayloadLen: Int,
    val chunkFlags: Int,
    val isKeyframe: Boolean,
    val isAudio: Boolean,
    val payload: ByteArray,
)

data class UdpAck(
    val clientNonce: ByteArray,
    val hostIfIndex: Long,
)

data class ReassembledFrame(
    val complete: Boolean,
    val frameId: Long?,
    val packet: CrPacket? = null,
    val rawPacket: ByteArray? = null,
)

object CrProtocol {

    fun isCrDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
        if (length < CrConstants.CR_HEADER_BYTES || buf.size < length) return false
        if (buf[0] != 'C'.code.toByte() || buf[1] != 'R'.code.toByte()) return false
        val t = buf[2].toInt() and 0xFF
        return t == CrConstants.CR_MSG_VIDEO || t == CrConstants.CR_MSG_AUDIO
    }

    fun isCrckDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
        if (length < CrConstants.CRCK_HEADER_BYTES || buf.size < length) return false
        return buf[0] == 'C'.code.toByte() &&
            buf[1] == 'R'.code.toByte() &&
            buf[2] == 'C'.code.toByte() &&
            buf[3] == 'K'.code.toByte()
    }

    fun decodeCrPacket(buf: ByteArray, length: Int = buf.size): CrPacket {
        require(length >= CrConstants.CR_HEADER_BYTES && buf.size >= length) {
            "CR packet too short ($length bytes)"
        }
        require(buf[0] == 'C'.code.toByte() && buf[1] == 'R'.code.toByte()) {
            "Invalid CR magic"
        }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val msgType = bb.get(2).toInt() and 0xFF
        val flags = bb.get(3).toInt() and 0xFF
        val seq = bb.getInt(4).toLong() and 0xFFFF_FFFFL
        val field8 = bb.getShort(8).toInt() and 0xFFFF
        val field10 = bb.getShort(10).toInt() and 0xFFFF
        val field12 = bb.get(12).toInt() and 0xFF
        val field13 = bb.get(13).toInt() and 0xFF
        val tCapUs = bb.getLong(16)
        val tEncUs = bb.getLong(24)
        val tSendUs = bb.getLong(32)
        val payload = buf.copyOfRange(CrConstants.CR_HEADER_BYTES, length)

        return when (msgType) {
            CrConstants.CR_MSG_VIDEO -> CrPacket.Video(
                seq = seq,
                width = field8,
                height = field10,
                fps = field12,
                presetIdx = field13,
                presetId = CrConstants.PRESET_IDX_TO_ID[field13] ?: "custom",
                isKeyframe = (flags and CrConstants.CR_FLAG_KEYFRAME) != 0,
                codec = if ((flags and CrConstants.CR_FLAG_HEVC) != 0) "hevc" else "h264",
                tCapUs = tCapUs,
                tEncUs = tEncUs,
                tSendUs = tSendUs,
                payload = payload,
                wireBytes = length,
            )

            CrConstants.CR_MSG_AUDIO -> CrPacket.Audio(
                seq = seq,
                sampleRate = field8,
                channels = field10,
                frameMs = field12,
                codec = if ((flags and CrConstants.CR_FLAG_PCM) != 0) "pcm" else "opus",
                tCapUs = tCapUs,
                tEncUs = tEncUs,
                tSendUs = tSendUs,
                payload = payload,
                wireBytes = length,
            )

            else -> throw IllegalArgumentException("Unknown CR msgType: 0x${msgType.toString(16)}")
        }
    }

    fun encodeCrVideoPacket(
        seq: Long = 0L,
        width: Int = 1920,
        height: Int = 1080,
        fps: Int = 60,
        presetId: String = "balanced",
        isKeyframe: Boolean = false,
        codec: String = "h264",
        tCapUs: Long = 0L,
        tEncUs: Long = 0L,
        tSendUs: Long = 0L,
        payload: ByteArray,
    ): ByteArray {
        val isHevc = codec.lowercase().contains("hevc") || codec.lowercase().contains("265")
        val flags = (if (isKeyframe) CrConstants.CR_FLAG_KEYFRAME else 0) or
            (if (isHevc) CrConstants.CR_FLAG_HEVC else 0)
        val out = ByteArray(CrConstants.CR_HEADER_BYTES + payload.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, CrConstants.CR_MSG_VIDEO.toByte())
        bb.put(3, flags.toByte())
        bb.putInt(4, seq.toInt())
        bb.putShort(8, width.coerceIn(0, 65535).toShort())
        bb.putShort(10, height.coerceIn(0, 65535).toShort())
        bb.put(12, fps.coerceIn(0, 255).toByte())
        bb.put(13, CrConstants.presetIdToIndex(presetId).toByte())
        bb.putShort(14, 0)
        bb.putLong(16, tCapUs)
        bb.putLong(24, tEncUs)
        bb.putLong(32, tSendUs)
        System.arraycopy(payload, 0, out, CrConstants.CR_HEADER_BYTES, payload.size)
        return out
    }

    fun encodeCrAudioPacket(
        seq: Long = 0L,
        sampleRate: Int = 48000,
        channels: Int = 2,
        frameMs: Int = 10,
        codec: String = "opus",
        tCapUs: Long = 0L,
        tEncUs: Long = tCapUs,
        tSendUs: Long = 0L,
        payload: ByteArray,
    ): ByteArray {
        val isPcm = codec.equals("pcm", ignoreCase = true) || codec.equals("s16le", ignoreCase = true)
        val flags = if (isPcm) CrConstants.CR_FLAG_PCM else 0
        val out = ByteArray(CrConstants.CR_HEADER_BYTES + payload.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, CrConstants.CR_MSG_AUDIO.toByte())
        bb.put(3, flags.toByte())
        bb.putInt(4, seq.toInt())
        bb.putShort(8, sampleRate.coerceIn(0, 65535).toShort())
        bb.putShort(10, channels.coerceIn(0, 65535).toShort())
        bb.put(12, frameMs.coerceIn(0, 255).toByte())
        bb.put(13, 0)
        bb.putShort(14, 0)
        bb.putLong(16, tCapUs)
        bb.putLong(24, tEncUs)
        bb.putLong(32, tSendUs)
        System.arraycopy(payload, 0, out, CrConstants.CR_HEADER_BYTES, payload.size)
        return out
    }

    fun decodeCrckChunk(buf: ByteArray, length: Int = buf.size): CrckChunk {
        require(length >= CrConstants.CRCK_HEADER_BYTES && buf.size >= length) {
            "CRCK datagram too short"
        }
        require(isCrckDatagram(buf, length)) { "Invalid CRCK magic" }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val frameId = bb.getInt(4).toLong() and 0xFFFF_FFFFL
        val chunkIdx = bb.getShort(8).toInt() and 0xFFFF
        val totalChunks = bb.getShort(10).toInt() and 0xFFFF
        val chunkPayloadLen = bb.getShort(12).toInt() and 0xFFFF
        val chunkFlags = bb.getShort(14).toInt() and 0xFFFF
        require(totalChunks >= 1 && chunkIdx < totalChunks) {
            "Invalid CRCK chunk index $chunkIdx/$totalChunks"
        }
        require(length >= CrConstants.CRCK_HEADER_BYTES + chunkPayloadLen) {
            "Truncated CRCK payload"
        }
        val payload = buf.copyOfRange(
            CrConstants.CRCK_HEADER_BYTES,
            CrConstants.CRCK_HEADER_BYTES + chunkPayloadLen
        )
        return CrckChunk(
            frameId = frameId,
            chunkIdx = chunkIdx,
            totalChunks = totalChunks,
            chunkPayloadLen = chunkPayloadLen,
            chunkFlags = chunkFlags,
            isKeyframe = (chunkFlags and CrConstants.CRCK_FLAG_KEYFRAME) != 0,
            isAudio = (chunkFlags and CrConstants.CRCK_FLAG_AUDIO) != 0,
            payload = payload,
        )
    }

    fun fragmentCrPacketForUdp(
        crPacket: ByteArray,
        frameId: Long,
        isKeyframe: Boolean = false,
        isAudio: Boolean = false,
        maxDatagramBytes: Int = CrConstants.MAX_UDP_DATAGRAM_BYTES,
    ): List<ByteArray> {
        if (crPacket.size <= maxDatagramBytes) {
            return listOf(crPacket)
        }
        val maxPayload = maxDatagramBytes - CrConstants.CRCK_HEADER_BYTES
        require(maxPayload > 0) { "maxDatagramBytes too small" }
        val totalChunks = (crPacket.size + maxPayload - 1) / maxPayload
        require(totalChunks <= 65535) { "Too many chunks: $totalChunks" }
        val flags = (if (isKeyframe) CrConstants.CRCK_FLAG_KEYFRAME else 0) or
            (if (isAudio) CrConstants.CRCK_FLAG_AUDIO else 0)

        return (0 until totalChunks).map { idx ->
            val start = idx * maxPayload
            val end = minOf(crPacket.size, start + maxPayload)
            val sliceLen = end - start
            val dgram = ByteArray(CrConstants.CRCK_HEADER_BYTES + sliceLen)
            val bb = ByteBuffer.wrap(dgram).order(ByteOrder.LITTLE_ENDIAN)
            bb.put(0, 'C'.code.toByte())
            bb.put(1, 'R'.code.toByte())
            bb.put(2, 'C'.code.toByte())
            bb.put(3, 'K'.code.toByte())
            bb.putInt(4, frameId.toInt())
            bb.putShort(8, idx.toShort())
            bb.putShort(10, totalChunks.toShort())
            bb.putShort(12, sliceLen.toShort())
            bb.putShort(14, flags.toShort())
            System.arraycopy(crPacket, start, dgram, CrConstants.CRCK_HEADER_BYTES, sliceLen)
            dgram
        }
    }

    fun encodeUdpHello(token: String, clientNonce: ByteArray): ByteArray {
        require(clientNonce.size == 8) { "clientNonce must be 8 bytes" }
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(14 + tokenBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'H'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        System.arraycopy(clientNonce, 0, out, 6, 8)
        System.arraycopy(tokenBytes, 0, out, 14, tokenBytes.size)
        return out
    }

    fun decodeUdpAck(buf: ByteArray, length: Int = buf.size): UdpAck? {
        if (length < 16 || buf.size < length) return null
        if (buf[0] != 'C'.code.toByte() ||
            buf[1] != 'R'.code.toByte() ||
            buf[2] != 'U'.code.toByte() ||
            buf[3] != 'A'.code.toByte()
        ) {
            return null
        }
        val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.LITTLE_ENDIAN)
        val nonce = buf.copyOfRange(4, 12)
        val ifIdx = bb.getInt(12).toLong() and 0xFFFF_FFFFL
        return UdpAck(clientNonce = nonce, hostIfIndex = ifIdx)
    }

    fun encodeUdpKeepalive(token: String): ByteArray {
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(6 + tokenBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'K'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        System.arraycopy(tokenBytes, 0, out, 6, tokenBytes.size)
        return out
    }

    fun encodeUdpInput(token: String, jsonPayload: String): ByteArray {
        val tokenBytes = token.toByteArray(StandardCharsets.UTF_8)
        val jsonBytes = jsonPayload.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(8 + tokenBytes.size + jsonBytes.size)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        bb.put(0, 'C'.code.toByte())
        bb.put(1, 'R'.code.toByte())
        bb.put(2, 'U'.code.toByte())
        bb.put(3, 'I'.code.toByte())
        bb.putShort(4, tokenBytes.size.toShort())
        bb.putShort(6, jsonBytes.size.toShort())
        System.arraycopy(tokenBytes, 0, out, 8, tokenBytes.size)
        System.arraycopy(jsonBytes, 0, out, 8 + tokenBytes.size, jsonBytes.size)
        return out
    }
}

class UdpFrameReassembler(
    private val maxInFlight: Int = 32,
    private val ttlMs: Long = 150L,
    private val maxTotalChunks: Int = 2048,
    private val nowMsProvider: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    private class PendingFrame(
        val frameId: Long,
        val totalChunks: Int,
        val isKeyframe: Boolean,
        val isAudio: Boolean,
        val createdAtMs: Long,
    ) {
        val chunks = arrayOfNulls<ByteArray>(totalChunks)
        var receivedCount = 0
    }

    private val pending = LinkedHashMap<Long, PendingFrame>()
    var droppedCount: Long = 0L
        private set
    var completedCount: Long = 0L
        private set

    fun sweep(nowMs: Long = nowMsProvider()) {
        val it = pending.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next().value
            if (nowMs - entry.createdAtMs > ttlMs) {
                it.remove()
                droppedCount++
            }
        }
    }

    private fun evictOlderVideoFrames(thresholdMs: Long) {
        val it = pending.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next().value
            if (!entry.isAudio && entry.createdAtMs < thresholdMs) {
                it.remove()
                droppedCount++
            }
        }
    }

    fun pushDatagram(buf: ByteArray, length: Int = buf.size): ReassembledFrame? {
        val nowMs = nowMsProvider()
        sweep(nowMs)

        if (CrProtocol.isCrDatagram(buf, length)) {
            return try {
                val pkt = CrProtocol.decodeCrPacket(buf, length)
                completedCount++
                if (pkt is CrPacket.Video && pkt.isKeyframe) {
                    evictOlderVideoFrames(nowMs)
                }
                ReassembledFrame(
                    complete = true,
                    frameId = null,
                    packet = pkt,
                    rawPacket = if (length == buf.size) buf else buf.copyOf(length),
                )
            } catch (_: Exception) {
                null
            }
        }

        if (!CrProtocol.isCrckDatagram(buf, length)) {
            return null
        }

        val chunk = try {
            CrProtocol.decodeCrckChunk(buf, length)
        } catch (_: Exception) {
            return null
        }

        if (chunk.totalChunks > maxTotalChunks) {
            return null
        }

        var entry = pending[chunk.frameId]
        if (entry == null) {
            while (pending.size >= maxInFlight) {
                val oldestKey = pending.keys.first()
                pending.remove(oldestKey)
                droppedCount++
            }
            entry = PendingFrame(
                frameId = chunk.frameId,
                totalChunks = chunk.totalChunks,
                isKeyframe = chunk.isKeyframe,
                isAudio = chunk.isAudio,
                createdAtMs = nowMs,
            )
            pending[chunk.frameId] = entry
        } else if (entry.totalChunks != chunk.totalChunks) {
            return null
        }

        if (entry.chunks[chunk.chunkIdx] != null) {
            return ReassembledFrame(complete = false, frameId = chunk.frameId)
        }

        entry.chunks[chunk.chunkIdx] = chunk.payload
        entry.receivedCount++

        if (entry.receivedCount < entry.totalChunks) {
            return ReassembledFrame(complete = false, frameId = chunk.frameId)
        }

        pending.remove(chunk.frameId)
        val out = ByteArrayOutputStream(entry.totalChunks * CrConstants.MAX_CHUNK_PAYLOAD)
        for (part in entry.chunks) {
            if (part != null) out.write(part)
        }
        val full = out.toByteArray()

        val pkt = try {
            CrProtocol.decodeCrPacket(full)
        } catch (_: Exception) {
            return null
        }

        completedCount++
        if (pkt is CrPacket.Video && pkt.isKeyframe) {
            evictOlderVideoFrames(entry.createdAtMs)
        }
        return ReassembledFrame(complete = true, frameId = chunk.frameId, packet = pkt, rawPacket = full)
    }

    fun clear() {
        pending.clear()
    }
}
