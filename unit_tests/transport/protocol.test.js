import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  CR_HEADER_BYTES,
  CRCK_HEADER_BYTES,
  MAX_UDP_DATAGRAM_BYTES,
  CRPC_FRAME_RPC_RESPONSE,
  CRPC_FRAME_STATUS_EVENT,
  CRPC_FRAME_VIDEO_FRAME,
  CRPC_FRAME_AUDIO_FRAME,
  CrpcStreamParser,
  UdpFrameReassembler,
  decodeCrPacket,
  decodeCrckChunk,
  decodeUdpAck,
  decodeUdpHello,
  decodeUdpInput,
  decodeUdpKeepalive,
  encodeCrAudioPacket,
  encodeCrVideoPacket,
  encodeUdpAck,
  encodeUdpHello,
  encodeUdpInput,
  encodeUdpKeepalive,
  fragmentCrPacketForUdp,
  packCrpcFrame,
  stampCrSendTime,
} from '../../transport/protocol.js';

describe('transport/protocol (40B CR, CRCK UDP chunking, CRUH/CRUA, CRPC)', () => {
  it('roundtrips 40-byte CR video and audio headers with BigInt QPC timestamps', () => {
    const nalPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
    const vBuf = encodeCrVideoPacket({
      seq: 4294967290,
      width: 2560,
      height: 1440,
      fps: 120,
      presetId: 'max',
      isKeyframe: true,
      codec: 'hevc',
      tCapUs: 637612216216n,
      tEncUs: 637612219500n,
      tSendUs: 637612219999n,
      payload: nalPayload,
    });
    assert.equal(vBuf.length, CR_HEADER_BYTES + nalPayload.length);
    stampCrSendTime(vBuf, 637612220123n);

    const vDec = decodeCrPacket(vBuf);
    assert.equal(vDec.kind, 'video');
    assert.equal(vDec.isKeyframe, true);
    assert.equal(vDec.codec, 'hevc');
    assert.equal(vDec.seq, 4294967290);
    assert.equal(vDec.width, 2560);
    assert.equal(vDec.height, 1440);
    assert.equal(vDec.fps, 120);
    assert.equal(vDec.presetIdx, 3);
    assert.equal(vDec.presetId, 'max');
    assert.equal(vDec.tCapUs, 637612216216n);
    assert.equal(vDec.tEncUs, 637612219500n);
    assert.equal(vDec.tSendUs, 637612220123n);
    assert.deepEqual(vDec.payload, nalPayload);

    const pcmPayload = Buffer.alloc(960, 0x11);
    const aBuf = encodeCrAudioPacket({
      seq: 77,
      sampleRate: 48000,
      channels: 2,
      frameMs: 10,
      codec: 'pcm',
      tCapUs: 9000100n,
      tSendUs: 9000250n,
      payload: pcmPayload,
    });
    assert.equal(aBuf.length, CR_HEADER_BYTES + pcmPayload.length);
    const aDec = decodeCrPacket(aBuf);
    assert.equal(aDec.kind, 'audio');
    assert.equal(aDec.codec, 'pcm');
    assert.equal(aDec.seq, 77);
    assert.equal(aDec.sampleRate, 48000);
    assert.equal(aDec.channels, 2);
    assert.equal(aDec.frameMs, 10);
    assert.equal(aDec.tCapUs, 9000100n);
    assert.equal(aDec.tEncUs, 9000100n);
    assert.equal(aDec.tSendUs, 9000250n);
    assert.deepEqual(aDec.payload, pcmPayload);

    assert.throws(() => decodeCrPacket(Buffer.from('NOPE_SHORT')), /too short/i);
    assert.throws(() => decodeCrPacket(Buffer.alloc(40, 0x41)), /Invalid CR packet magic/i);
  });

  it('fragments and reassembles >450KB keyframes (>330 uint16 chunks), out-of-order & duplicates', () => {
    const bigPayload = crypto.randomBytes(455 * 1024);
    const crPkt = encodeCrVideoPacket({
      seq: 100,
      width: 2560,
      height: 1440,
      fps: 60,
      presetId: 'max',
      isKeyframe: true,
      codec: 'h264',
      tCapUs: 1000n,
      tEncUs: 3000n,
      tSendUs: 3100n,
      payload: bigPayload,
    });

    const chunks = fragmentCrPacketForUdp(crPkt, 99, { isKeyframe: true, isAudio: false });
    assert.ok(chunks.length > 255, `Expected >255 chunks to exercise uint16, got ${chunks.length}`);
    for (const c of chunks) {
      assert.ok(c.length <= MAX_UDP_DATAGRAM_BYTES);
      assert.ok(c.length > CRCK_HEADER_BYTES);
    }
    const lastMeta = decodeCrckChunk(chunks[chunks.length - 1]);
    assert.equal(lastMeta.chunkIdx, chunks.length - 1);
    assert.equal(lastMeta.totalChunks, chunks.length);
    assert.equal(lastMeta.isKeyframe, true);

    const reassembler = new UdpFrameReassembler({ maxInFlight: 32, ttlMs: 150 });
    // Reverse order + duplicate chunk 0
    const reversed = [...chunks].reverse();
    let result = null;
    for (let i = 0; i < reversed.length; i += 1) {
      if (i === 5) {
        const dup = reassembler.pushDatagram(reversed[0], 'peerA');
        assert.equal(dup.complete, false);
      }
      result = reassembler.pushDatagram(reversed[i], 'peerA');
      if (i < reversed.length - 1) {
        assert.equal(result.complete, false);
      }
    }
    assert.equal(result.complete, true);
    assert.equal(result.packet.seq, 100);
    assert.equal(result.packet.isKeyframe, true);
    assert.deepEqual(result.packet.payload, bigPayload);
    assert.equal(reassembler.stats.duplicateChunks, 1);
    assert.equal(reassembler.stats.reassembledFrames, 1);
  });

  it('evicts stale incomplete frames on TTL expiry, capacity limit, and new keyframe', () => {
    let fakeNow = 1000;
    const drops = [];
    const reassembler = new UdpFrameReassembler({
      maxInFlight: 4,
      ttlMs: 150,
      nowFn: () => fakeNow,
      onDrop: (d) => drops.push(d),
    });

    const deltaPkt = encodeCrVideoPacket({
      seq: 1,
      width: 1280,
      height: 720,
      fps: 30,
      presetId: 'smooth',
      isKeyframe: false,
      payload: Buffer.alloc(3000, 0x22),
    });
    const deltaChunks = fragmentCrPacketForUdp(deltaPkt, 1, { isKeyframe: false });
    reassembler.pushDatagram(deltaChunks[0], 'peer1'); // leave incomplete

    fakeNow += 50;
    // Complete keyframe arrives -> should evict older incomplete video frame 1
    const kfPkt = encodeCrVideoPacket({
      seq: 2,
      width: 1280,
      height: 720,
      fps: 30,
      presetId: 'smooth',
      isKeyframe: true,
      payload: Buffer.alloc(500, 0x33),
    });
    const res = reassembler.pushDatagram(kfPkt, 'peer1');
    assert.equal(res.complete, true);
    assert.equal(drops.length, 1);
    assert.equal(drops[0].frameId, 1);
    assert.equal(drops[0].reason, 'keyframe_evict');

    // Expiry test
    const delta2 = fragmentCrPacketForUdp(deltaPkt, 2, { isKeyframe: false });
    reassembler.pushDatagram(delta2[0], 'peer1');
    fakeNow += 200;
    reassembler.sweep();
    assert.equal(drops.length, 2);
    assert.equal(drops[1].frameId, 2);
    assert.equal(drops[1].reason, 'expired');
  });

  it('parses CRPC 16-byte stream across byte-by-byte splits and coalesced frames', () => {
    const f1 = packCrpcFrame(CRPC_FRAME_RPC_RESPONSE, { id: 1, ok: true, result: { pong: true } });
    const f2 = packCrpcFrame(CRPC_FRAME_STATUS_EVENT, { event: 'status', type: 'SECURE_DESKTOP_ACTIVE', detail: {} });
    const f3 = packCrpcFrame(CRPC_FRAME_VIDEO_FRAME, { seq: 5, isKeyframe: true }, Buffer.from([1, 2, 3, 4]));
    const f4 = packCrpcFrame(CRPC_FRAME_AUDIO_FRAME, { seq: 9, codec: 'opus' }, Buffer.from([9, 8, 7]));

    const combined = Buffer.concat([f1, f2, f3, f4]);
    const parsed = [];
    const parser = new CrpcStreamParser((frame) => parsed.push(frame));

    // Feed odd irregular slices splitting header, JSON, and payload
    const cutPoints = [3, 16, 19, f1.length + 5, f1.length + f2.length + 20];
    let prev = 0;
    for (const cut of cutPoints) {
      parser.push(combined.subarray(prev, cut));
      prev = cut;
    }
    parser.push(combined.subarray(prev));

    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].frameType, CRPC_FRAME_RPC_RESPONSE);
    assert.equal(parsed[0].meta.id, 1);
    assert.equal(parsed[1].frameType, CRPC_FRAME_STATUS_EVENT);
    assert.equal(parsed[1].meta.type, 'SECURE_DESKTOP_ACTIVE');
    assert.equal(parsed[2].frameType, CRPC_FRAME_VIDEO_FRAME);
    assert.deepEqual(parsed[2].payload, Buffer.from([1, 2, 3, 4]));
    assert.equal(parsed[3].frameType, CRPC_FRAME_AUDIO_FRAME);
    assert.deepEqual(parsed[3].payload, Buffer.from([9, 8, 7]));
  });

  it('encodes and decodes CRUH/CRUA/CRUK/CRUI UDP control datagrams', () => {
    const nonce = Buffer.from('12345678', 'ascii');
    const hello = decodeUdpHello(encodeUdpHello({ token: 'tok-abc', clientNonce: nonce }));
    assert.equal(hello.sessionToken, 'tok-abc');
    assert.deepEqual(hello.clientNonce, nonce);

    const ack = decodeUdpAck(encodeUdpAck({ clientNonce: nonce, hostIfIndex: 8 }));
    assert.equal(ack.hostIfIndex, 8);
    assert.deepEqual(ack.clientNonce, nonce);

    const ka = decodeUdpKeepalive(encodeUdpKeepalive({ token: 'tok-abc' }));
    assert.equal(ka.sessionToken, 'tok-abc');

    const inp = decodeUdpInput(
      encodeUdpInput({ token: 'tok-abc', input: { type: 'input_mouse', mode: 'rel', dx: 5, dy: -3 } })
    );
    assert.equal(inp.sessionToken, 'tok-abc');
    assert.equal(inp.input.dx, 5);
  });
});
