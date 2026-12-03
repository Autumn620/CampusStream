import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  IP_UNICAST_IF,
  createPinnedUdpSocket,
  ipInCidr,
  listValidCampusNics,
  verifyCrossSubnetEgress,
} from '../../network/index.js';
import { AuthManager } from '../../transport/auth.js';
import {
  UdpFrameReassembler,
  decodeUdpAck,
  encodeCrVideoPacket,
  encodeUdpHello,
} from '../../transport/protocol.js';
import { UdpMediaServer } from '../../transport/udp_media.js';
import { buildUdpProbePacket, parseUdpProbePacket } from '../../network/endpoint_racer.js';

describe('transport/udp_media (IP_UNICAST_IF=31, CRDP probe echo, CRUH/CRUA, >450KB 0%-loss pacing)', () => {
  it('verifies IP_UNICAST_IF=31, echoes CRDP probes, registers CRUH/CRUA, and delivers 450KB CR frames with 0% loss', async () => {
    assert.equal(IP_UNICAST_IF, 31);
    const physicalNics = listValidCampusNics();
    for (const nic of physicalNics) {
      const egress = verifyCrossSubnetEgress({
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        destIpv4: '10.21.40.20',
      });
      assert.equal(egress.pinnedBypassesMeta, true);
      assert.equal(ipInCidr(egress.pinned.srcIp, '198.18.0.0/15'), false);
    }

    const loopbackNic = {
      ifIndex: 1,
      name: 'Loopback',
      ipv4: '127.0.0.1',
      kind: 'loopback',
      linkSpeedMbps: 10000,
    };

    const auth = new AuthManager({ pin: '112233' });
    const login = auth.authenticatePin('112233', '127.0.0.1');
    assert.equal(login.ok, true);

    const server = new UdpMediaServer({
      nics: [loopbackNic],
      port: 0,
      authManager: auth,
      allowLoopback: true,
    });
    const clientSock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    const reassembler = new UdpFrameReassembler({ maxInFlight: 32, ttlMs: 150 });

    try {
      const endpoints = await server.start();
      assert.equal(endpoints.length, 1);
      assert.equal(endpoints[0].ifIndex, 1);
      const udpPort = endpoints[0].udpPort;

      // 1. CRDP probe echo on same UDP port
      const probeNonce = crypto.randomBytes(11);
      const probeReply = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('CRDP probe timeout')), 2000);
        const onMsg = (buf) => {
          const parsed = parseUdpProbePacket(buf);
          if (parsed) {
            clearTimeout(t);
            clientSock.off('message', onMsg);
            resolve(parsed);
          }
        };
        clientSock.on('message', onMsg);
        clientSock.send(buildUdpProbePacket(probeNonce), udpPort, '127.0.0.1');
      });
      assert.deepEqual(probeReply.nonce, probeNonce);

      // 2. CRUH / CRUA registration handshake
      const helloNonce = crypto.randomBytes(8);
      const ack = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('CRUH/CRUA timeout')), 2000);
        const onMsg = (buf) => {
          const parsed = decodeUdpAck(buf);
          if (parsed && parsed.clientNonce.equals(helloNonce)) {
            clearTimeout(t);
            clientSock.off('message', onMsg);
            resolve(parsed);
          }
        };
        clientSock.on('message', onMsg);
        clientSock.send(encodeUdpHello({ token: login.sessionToken, clientNonce: helloNonce }), udpPort, '127.0.0.1');
      });
      assert.equal(ack.hostIfIndex, 1);
      assert.equal(server.getPeers().length, 1);

      // 3. Deliver 450 KB keyframe + multiple small frames via 32-pkt micro-paced UDP
      const bigPayload = crypto.randomBytes(450 * 1024);
      const bigCr = encodeCrVideoPacket({
        seq: 1,
        width: 2560,
        height: 1440,
        fps: 60,
        presetId: 'max',
        isKeyframe: true,
        tCapUs: 10000n,
        tEncUs: 12000n,
        tSendUs: 12100n,
        payload: bigPayload,
      });

      const received = [];
      const donePromise = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`UDP media delivery timeout (got ${received.length}/4)`)), 5000);
        clientSock.on('message', (buf, rinfo) => {
          const res = reassembler.pushDatagram(buf, `${rinfo.address}:${rinfo.port}`);
          if (res && res.complete) {
            received.push(res.packet);
            if (received.length === 4) {
              clearTimeout(t);
              resolve();
            }
          }
        });
      });

      await Promise.all(server.broadcastCrPacket(bigCr, { isKeyframe: true, isAudio: false }));
      for (let seq = 2; seq <= 4; seq += 1) {
        const deltaCr = encodeCrVideoPacket({
          seq,
          width: 2560,
          height: 1440,
          fps: 60,
          presetId: 'max',
          isKeyframe: false,
          tCapUs: BigInt(seq * 16000),
          tEncUs: BigInt(seq * 16000 + 1000),
          tSendUs: BigInt(seq * 16000 + 1100),
          payload: Buffer.alloc(600, seq),
        });
        await Promise.all(server.broadcastCrPacket(deltaCr, { isKeyframe: false, isAudio: false }));
      }

      await donePromise;
      assert.equal(received.length, 4);
      assert.equal(received[0].seq, 1);
      assert.deepEqual(received[0].payload, bigPayload);
      assert.equal(reassembler.stats.incompleteFramesDropped, 0);
      assert.ok(server.stats.fecShardsSent >= 6);
      assert.equal(server.stats.fecFramesProtected, 1);

      // Per-peer fecPercent update & telemetry counters
      assert.equal(server.setPeerFecPercent(login.sessionToken, 25), 25);
      server.recordClientFecRecovery({
        sessionToken: login.sessionToken,
        fecRecoveredChunks: 3,
        fecRecoveredFrames: 1,
      });
      const tel = server.getTelemetry();
      assert.equal(tel.fecRecoveredChunks, 3);
      assert.equal(tel.fecRecoveredFrames, 1);
    } finally {
      await new Promise((r) => clientSock.close(r));
      await server.close();
    }
  });

  it('sends 60 consecutive 40-chunk frames over loopback in < 500ms (>120fps cadence, no timer stall)', async () => {
    const loopbackNic = {
      ifIndex: 1,
      name: 'Loopback',
      ipv4: '127.0.0.1',
      kind: 'loopback',
      linkSpeedMbps: 10000,
    };

    const auth = new AuthManager({ pin: '223344' });
    const login = auth.authenticatePin('223344', '127.0.0.1');
    assert.equal(login.ok, true);

    const server = new UdpMediaServer({
      nics: [loopbackNic],
      port: 0,
      authManager: auth,
      allowLoopback: true,
    });
    const clientSock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    const reassembler = new UdpFrameReassembler({ maxInFlight: 64, ttlMs: 1000 });

    try {
      const endpoints = await server.start();
      const udpPort = endpoints[0].udpPort;
      const helloNonce = crypto.randomBytes(8);
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('CRUH/CRUA timeout')), 2000);
        const onMsg = (buf) => {
          const parsed = decodeUdpAck(buf);
          if (parsed && parsed.clientNonce.equals(helloNonce)) {
            clearTimeout(t);
            clientSock.off('message', onMsg);
            resolve(parsed);
          }
        };
        clientSock.on('message', onMsg);
        clientSock.send(encodeUdpHello({ token: login.sessionToken, clientNonce: helloNonce }), udpPort, '127.0.0.1');
      });

      const payload40 = Buffer.alloc(40 * 1384 - 40, 0x5a);
      const packets = Array.from({ length: 60 }, (_, idx) =>
        encodeCrVideoPacket({
          seq: idx + 1,
          width: 1920,
          height: 1080,
          fps: 120,
          presetId: 'max',
          isKeyframe: idx === 0,
          tCapUs: BigInt((idx + 1) * 8333),
          tEncUs: BigInt((idx + 1) * 8333 + 500),
          tSendUs: BigInt((idx + 1) * 8333 + 600),
          payload: payload40,
        })
      );

      let receivedCount = 0;
      const allReceived = new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`Timed out waiting for 60x 40-chunk frames (got ${receivedCount}/60)`)),
          3000
        );
        clientSock.on('message', (buf, rinfo) => {
          const res = reassembler.pushDatagram(buf, `${rinfo.address}:${rinfo.port}`);
          if (res && res.complete) {
            receivedCount += 1;
            if (receivedCount === 60) {
              clearTimeout(t);
              resolve();
            }
          }
        });
      });

      const tStart = performance.now();
      for (let i = 0; i < packets.length; i += 1) {
        await Promise.all(server.broadcastCrPacket(packets[i], { isKeyframe: i === 0, isAudio: false }));
        if (i % 10 === 9) {
          await new Promise((r) => setImmediate(r));
        }
      }
      const sendElapsedMs = performance.now() - tStart;
      await allReceived;
      const totalElapsedMs = performance.now() - tStart;

      assert.equal(receivedCount, 60);
      assert.ok(
        sendElapsedMs < 500,
        `Expected 60x 40-chunk frames to send in < 500ms (>120fps), took ${sendElapsedMs.toFixed(1)}ms`
      );
      assert.ok(
        totalElapsedMs < 500,
        `Expected 60x 40-chunk loopback roundtrip in < 500ms, took ${totalElapsedMs.toFixed(1)}ms`
      );
    } finally {
      await new Promise((r) => clientSock.close(r));
      await server.close();
    }
  });

  it('bounds per-peer _sendChain queue by dropping stale queued deltas while never dropping keyframes or audio', async () => {
    const auth = new AuthManager({ pin: '334455' });
    const login = auth.authenticatePin('334455', '127.0.0.1');
    const server = new UdpMediaServer({
      nics: [{ ifIndex: 1, name: 'Loopback', ipv4: '127.0.0.1', kind: 'loopback', linkSpeedMbps: 10000 }],
      port: 0,
      authManager: auth,
      allowLoopback: true,
    });

    const sentPayloads = [];
    const fakeSock = {
      send(buf) {
        sentPayloads.push(buf);
      },
    };
    const fakePeer = {
      sessionToken: login.sessionToken,
      clientId: 'peer-bounded',
      ip: '127.0.0.1',
      port: 51111,
      sock: fakeSock,
      hostNicIp: '127.0.0.1',
      hostIfIndex: 1,
      lastSeenMs: Date.now(),
      fecPercent: 0,
      _sendChain: Promise.resolve(),
      _pendingQueue: [],
      _pendingVideoCount: 0,
      _draining: false,
    };
    server._peers.set(login.sessionToken, fakePeer);

    const mkCr = (seq, isKeyframe, byteSize = 200) =>
      encodeCrVideoPacket({
        seq,
        width: 1280,
        height: 720,
        fps: 120,
        presetId: 'max',
        isKeyframe,
        payload: Buffer.alloc(byteSize, seq),
      });
    const audioCr = Buffer.concat([Buffer.from([0x43, 0x52, 0x02, 0x00]), Buffer.alloc(40, 0xee)]);

    // First send a huge >64-chunk keyframe so _drainPeerQueue yields once on setImmediate
    const pHuge = server.sendCrPacketToPeer(fakePeer, mkCr(1, true, 70 * 1384), { isKeyframe: true });
    // Queue 4 consecutive delta frames + 1 audio + 1 keyframe on the same tick
    const pD1 = server.sendCrPacketToPeer(fakePeer, mkCr(2, false), { isKeyframe: false });
    const pD2 = server.sendCrPacketToPeer(fakePeer, mkCr(3, false), { isKeyframe: false });
    const pD3 = server.sendCrPacketToPeer(fakePeer, mkCr(4, false), { isKeyframe: false });
    const pD4 = server.sendCrPacketToPeer(fakePeer, mkCr(5, false), { isKeyframe: false });
    const pAud = server.sendCrPacketToPeer(fakePeer, audioCr, { isAudio: true });
    const pKf = server.sendCrPacketToPeer(fakePeer, mkCr(6, true), { isKeyframe: true });

    const counts = await Promise.all([pHuge, pD1, pD2, pD3, pD4, pAud, pKf]);
    assert.ok(counts[0] > 64);
    assert.equal(counts[1], 0, 'Delta 1 should be dropped as stale');
    assert.equal(counts[2], 0, 'Delta 2 should be dropped as stale');
    assert.equal(counts[3], 1, 'Recent delta 3 should be sent');
    assert.equal(counts[4], 1, 'Most recent delta 4 should be sent');
    assert.equal(counts[5], 1, 'Audio frame must never be dropped');
    assert.equal(counts[6], 1, 'Keyframe must never be dropped');
    assert.equal(server.stats.droppedUdpStaleFrames, 2);
  });
});
