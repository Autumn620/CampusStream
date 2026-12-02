package com.campusstream.android.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CrProtocolTest {

    @Test
    fun roundTripVideoAndAudioCrPackets() {
        val sampleH264 = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x00, 0x00, 0x00, 0x01, 0x65, 0x11)
        val pkt = CrProtocol.encodeCrVideoPacket(
            seq = 42L,
            width = 2560,
            height = 1440,
            fps = 120,
            presetId = "ultra",
            isKeyframe = true,
            codec = "h264",
            tCapUs = 1000001L,
            tEncUs = 1003501L,
            tSendUs = 1004001L,
            payload = sampleH264,
        )
        assertEquals(CrConstants.CR_HEADER_BYTES + sampleH264.size, pkt.size)
        val decoded = CrProtocol.decodeCrPacket(pkt) as CrPacket.Video
        assertEquals(42L, decoded.seq)
        assertEquals(2560, decoded.width)
        assertEquals(1440, decoded.height)
        assertEquals(120, decoded.fps)
        assertEquals("ultra", decoded.presetId)
        assertTrue(decoded.isKeyframe)
        assertEquals("h264", decoded.codec)
        assertEquals(1000001L, decoded.tCapUs)
        assertEquals(1003501L, decoded.tEncUs)
        assertEquals(1004001L, decoded.tSendUs)
        assertArrayEquals(sampleH264, decoded.payload)

        val pcm = ByteArray(1920) { (it and 0xff).toByte() }
        val audioPkt = CrProtocol.encodeCrAudioPacket(
            seq = 9L,
            sampleRate = 48000,
            channels = 2,
            frameMs = 10,
            codec = "pcm",
            tCapUs = 5555L,
            tSendUs = 6666L,
            payload = pcm,
        )
        val decAudio = CrProtocol.decodeCrPacket(audioPkt) as CrPacket.Audio
        assertEquals(9L, decAudio.seq)
        assertEquals(48000, decAudio.sampleRate)
        assertEquals(2, decAudio.channels)
        assertEquals(10, decAudio.frameMs)
        assertEquals("pcm", decAudio.codec)
        assertArrayEquals(pcm, decAudio.payload)
    }

    @Test
    fun fragmentAndReassembleOutOfOrderAndDuplicateChunks() {
        val bigPayload = ByteArray(12_500) { ((it * 7) and 0xff).toByte() }
        val cr = CrProtocol.encodeCrVideoPacket(
            seq = 777L,
            width = 1920,
            height = 1080,
            fps = 60,
            presetId = "balanced",
            isKeyframe = true,
            codec = "hevc",
            tCapUs = 12345L,
            tEncUs = 12500L,
            tSendUs = 12600L,
            payload = bigPayload,
        )

        val chunks = CrProtocol.fragmentCrPacketForUdp(cr, frameId = 99L, isKeyframe = true)
        assertTrue(chunks.size > 5)

        var now = 1000L
        val reassembler = UdpFrameReassembler(maxInFlight = 16, ttlMs = 150L, nowMsProvider = { now })

        // Feed chunks in reverse order + duplicate chunk
        for (i in chunks.indices.reversed()) {
            if (i == 0) break // hold last chunk
            val r = reassembler.pushDatagram(chunks[i])
            assertNotNull(r)
            assertEquals(false, r!!.complete)
        }
        val dup = reassembler.pushDatagram(chunks[1])
        assertNotNull(dup)
        assertEquals(false, dup!!.complete)

        val done = reassembler.pushDatagram(chunks[0])
        assertNotNull(done)
        assertTrue(done!!.complete)
        val video = done.packet as CrPacket.Video
        assertEquals(777L, video.seq)
        assertEquals("hevc", video.codec)
        assertArrayEquals(bigPayload, video.payload)
    }

    @Test
    fun keyframeEvictsOlderIncompleteVideoAndTtlExpires() {
        var now = 100L
        val reassembler = UdpFrameReassembler(maxInFlight = 8, ttlMs = 150L, nowMsProvider = { now })

        val frame1 = CrProtocol.encodeCrVideoPacket(seq = 1L, payload = ByteArray(4000) { 1 })
        val f1Chunks = CrProtocol.fragmentCrPacketForUdp(frame1, frameId = 1L, isKeyframe = false)
        // Push only first chunk of delta frame 1
        assertEquals(false, reassembler.pushDatagram(f1Chunks[0])!!.complete)

        now += 50L
        // Arrive complete keyframe 2 -> evicts stale frame 1
        val frame2 = CrProtocol.encodeCrVideoPacket(seq = 2L, isKeyframe = true, payload = ByteArray(200) { 2 })
        val res2 = reassembler.pushDatagram(frame2)
        assertTrue(res2!!.complete)
        assertEquals(1L, reassembler.droppedCount)

        // Push partial frame 3, advance past TTL, push frame 4 -> expired
        val frame3 = CrProtocol.encodeCrVideoPacket(seq = 3L, payload = ByteArray(4000) { 3 })
        val f3Chunks = CrProtocol.fragmentCrPacketForUdp(frame3, frameId = 3L, isKeyframe = false)
        reassembler.pushDatagram(f3Chunks[0])
        now += 200L
        reassembler.sweep(now)
        assertEquals(2L, reassembler.droppedCount)
    }

    @Test
    fun udpHandshakeKeepaliveAndInputPacketsMatchWireLayout() {
        val nonce = byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8)
        val hello = CrProtocol.encodeUdpHello("tok_abc", nonce)
        assertEquals("CRUH", String(hello, 0, 4, Charsets.US_ASCII))
        assertEquals(7, ByteBuffer.wrap(hello, 4, 2).order(ByteOrder.LITTLE_ENDIAN).short.toInt())
        assertArrayEquals(nonce, hello.copyOfRange(6, 14))
        assertEquals("tok_abc", String(hello, 14, 7, Charsets.US_ASCII))

        val ackBuf = ByteArray(16)
        ByteBuffer.wrap(ackBuf).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("CRUA".toByteArray(Charsets.US_ASCII))
            put(nonce)
            putInt(8)
        }
        val ack = CrProtocol.decodeUdpAck(ackBuf)
        assertNotNull(ack)
        assertArrayEquals(nonce, ack!!.clientNonce)
        assertEquals(8L, ack.hostIfIndex)
        assertNull(CrProtocol.decodeUdpAck(ByteArray(4)))

        val ka = CrProtocol.encodeUdpKeepalive("tok_abc")
        assertEquals("CRUK", String(ka, 0, 4, Charsets.US_ASCII))

        val inp = CrProtocol.encodeUdpInput("tok_abc", """{"type":"input_mouse","buttons":1}""")
        assertEquals("CRUI", String(inp, 0, 4, Charsets.US_ASCII))
    }

    @Test
    fun decodesNodeGeneratedPacketCrossWireVector() {
        val raw = java.util.Base64.getDecoder().decode(
            "Q1IBAXsAAACABzgEPAIAALFo3joAAAAAEHfeOgAAAAD4et46AAAAAAAAAAFnQgAfAAAAAWWI"
        )
        val decoded = CrProtocol.decodeCrPacket(raw) as CrPacket.Video
        assertEquals(123L, decoded.seq)
        assertEquals(1920, decoded.width)
        assertEquals(1080, decoded.height)
        assertEquals(60, decoded.fps)
        assertEquals("ultra", decoded.presetId)
        assertEquals("h264", decoded.codec)
        assertTrue(decoded.isKeyframe)
        val expectedHex = "000000016742001f000000016588"
        val actualHex = decoded.payload.joinToString("") { "%02x".format(it) }
        assertEquals(expectedHex, actualHex)
        assertEquals(14, decoded.payload.size)
    }
}
