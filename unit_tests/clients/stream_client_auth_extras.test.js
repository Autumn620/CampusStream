import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { StreamClient } from '../../client-shared/stream_client.js';
import { selectSupportedConfig } from '../../client-shared/video_worker.js';
import { createHostDaemon } from '../../transport/host_daemon.js';
import { encodeCrVideoPacket } from '../../transport/protocol.js';
import { parsePairingInputBrowser } from '../../client-shared/protocol_browser.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockWebSocketClass() {
  const instances = [];
  class MockWebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.binaryType = 'arraybuffer';
      this.sent = [];
      this.closedCalls = [];
      instances.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      if (typeof data === 'string') {
        this.sent.push(JSON.parse(data));
      } else {
        this.sent.push(data);
      }
    }
    close(code = 1000, reason = '') {
      this.closedCalls.push({ code, reason });
      this.readyState = 3;
    }
  }
  return { MockWebSocket, instances };
}

describe('client-shared/stream_client v2 auth, pair_pending, videoSink & disconnect propagation', () => {
  it('forwards pairCode, deviceId, deviceToken, and remember in WS auth while keeping v1 pin callers clean', async () => {
    const origWs = globalThis.WebSocket;
    const { MockWebSocket, instances } = createMockWebSocketClass();
    globalThis.WebSocket = MockWebSocket;

    try {
      const fakeCanvas = { width: 1280, height: 720, getContext: () => null };
      const client = new StreamClient({ canvas: fakeCanvas });

      // 1. Legacy v1 pin-only call
      const p1 = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '123456' });
      await new Promise((r) => setTimeout(r, 10));
      const ws1 = instances[0];
      const auth1 = ws1.sent.find((m) => m.type === 'auth');
      assert.equal(auth1.pin, '123456');
      assert.equal('pairCode' in auth1, false);
      assert.equal('deviceId' in auth1, false);
      assert.equal('deviceToken' in auth1, false);
      assert.equal('remember' in auth1, false);
      ws1.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's1', displays: [], presets: [] }) });
      await p1;

      // 2. v2 pairCode + remember: false
      const p2 = client.connect({
        wsUrl: 'wss://127.0.0.1:48443/ws',
        pairCode: '842913',
        deviceId: 'harmony-pad-1',
        remember: false,
        clientType: 'harmony',
        clientName: 'MatePad-ArkWeb',
      });
      await new Promise((r) => setTimeout(r, 10));
      const ws2 = instances[1];
      const auth2 = ws2.sent.find((m) => m.type === 'auth');
      assert.equal(auth2.pairCode, '842913');
      assert.equal(auth2.deviceId, 'harmony-pad-1');
      assert.equal(auth2.remember, false);
      assert.equal(auth2.clientType, 'harmony');
      assert.equal(auth2.clientName, 'MatePad-ArkWeb');
      ws2.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's2', displays: [], presets: [] }) });
      await p2;

      // 3. Trusted deviceId + deviceToken reconnect
      const p3 = client.connect({
        wsUrl: 'wss://127.0.0.1:48443/ws',
        deviceId: 'harmony-pad-1',
        deviceToken: 'tok-dev-abc',
      });
      await new Promise((r) => setTimeout(r, 10));
      const ws3 = instances[2];
      const auth3 = ws3.sent.find((m) => m.type === 'auth');
      assert.equal(auth3.deviceId, 'harmony-pad-1');
      assert.equal(auth3.deviceToken, 'tok-dev-abc');
      ws3.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's3', deviceId: 'harmony-pad-1', displays: [], presets: [] }) });
      await p3;

      // 4. sendMouse forwards optional wheelX and wheelY cleanly
      client.sendMouse({ mode: 'rel', dx: 0, dy: 0, wheelY: 120, wheelX: -120, buttons: 0 });
      const mouseMsg = ws3.sent.find((m) => m.type === 'input_mouse');
      assert.deepEqual(mouseMsg, { type: 'input_mouse', mode: 'rel', dx: 0, dy: 0, wheelY: 120, wheelX: -120, buttons: 0 });

      client.destroy();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('respects authTimeoutMs and extends timer to timeoutMs + 5000 on pair_pending/auth_pending with onPairPending', async () => {
    const origWs = globalThis.WebSocket;
    const origSetTimeout = globalThis.setTimeout;
    const { MockWebSocket, instances } = createMockWebSocketClass();
    globalThis.WebSocket = MockWebSocket;

    try {
      const fakeCanvas = { width: 1280, height: 720, getContext: () => null };

      // 1. Short authTimeoutMs rejects with ERR_AUTH_TIMEOUT when host does not respond
      const c1 = new StreamClient({ canvas: fakeCanvas });
      const pTimeout = c1.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '111111', authTimeoutMs: 50 });
      await assert.rejects(
        () => pTimeout,
        (err) => err.code === 'ERR_AUTH_TIMEOUT' && /timeout/i.test(err.message)
      );
      c1.destroy();

      // 2. pair_pending extends auth timer to timeoutMs + 5000 and calls onPairPending
      const scheduledDelays = [];
      globalThis.setTimeout = (fn, ms, ...args) => {
        scheduledDelays.push(ms);
        return origSetTimeout(fn, ms, ...args);
      };

      const pendingEvents = [];
      const c2 = new StreamClient({
        canvas: fakeCanvas,
        onPairPending: (ev) => pendingEvents.push({ source: 'ctor', ...ev }),
      });

      const pPending = c2.connect({
        wsUrl: 'wss://127.0.0.1:48443/ws',
        pairCode: '319024',
        authTimeoutMs: 4000,
        onPairPending: (ev) => pendingEvents.push({ source: 'connect', ...ev }),
      });
      await origSetTimeout(() => {}, 0);
      await new Promise((r) => origSetTimeout(r, 10));

      assert.ok(scheduledDelays.includes(4000));
      const ws2 = instances[1];
      ws2.onmessage({
        data: JSON.stringify({
          type: 'pair_pending',
          requestId: 'req-1',
          deviceId: 'dev-1',
          timeoutMs: 30000,
          message: 'Waiting for approval',
        }),
      });

      assert.ok(scheduledDelays.includes(35000), `Expected 35000ms timer, got ${JSON.stringify(scheduledDelays)}`);
      assert.equal(pendingEvents.length, 1);
      assert.equal(pendingEvents[0].source, 'connect');
      assert.equal(pendingEvents[0].requestId, 'req-1');
      assert.equal(pendingEvents[0].timeoutMs, 30000);

      ws2.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-ok', displays: [], presets: [] }) });
      await pPending;

      // 3. auth_pending uses ctor onPairPending when connect() callback is omitted and survives past initial authTimeoutMs
      const ctorPending = [];
      const c3 = new StreamClient({
        canvas: fakeCanvas,
        onPairPending: (ev) => ctorPending.push(ev),
      });
      const pAuthPending = c3.connect({
        wsUrl: 'wss://127.0.0.1:48443/ws',
        pairCode: '319024',
        authTimeoutMs: 40,
      });
      await new Promise((r) => origSetTimeout(r, 10));
      const ws3 = instances[2];
      ws3.onmessage({
        data: JSON.stringify({
          type: 'auth_pending',
          requestId: 'req-2',
          timeoutMs: 250,
        }),
      });
      // Wait 80ms (> initial 40ms authTimeoutMs) -> must still be alive because extended to 5250ms
      await new Promise((r) => origSetTimeout(r, 80));
      ws3.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-ok-2', displays: [], presets: [] }) });
      await pAuthPending;
      assert.equal(ctorPending.length, 1);
      assert.equal(ctorPending[0].timeoutMs, 250);

      c2.destroy();
      c3.destroy();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.WebSocket = origWs;
    }
  });

  it('bypasses internal WebCodecs worker when videoSink is provided and routes packets + fallback_frame JPEG', async () => {
    const origWs = globalThis.WebSocket;
    const origWorker = globalThis.Worker;
    const origVD = globalThis.VideoDecoder;
    const origOC = globalThis.OffscreenCanvas;
    const origSecure = globalThis.isSecureContext;
    const { MockWebSocket, instances } = createMockWebSocketClass();

    let workerCtorCount = 0;
    let transferCalls = 0;
    globalThis.WebSocket = MockWebSocket;
    globalThis.isSecureContext = true;
    globalThis.VideoDecoder = function () {};
    globalThis.OffscreenCanvas = function () {};
    globalThis.Worker = class {
      constructor() { workerCtorCount += 1; }
      postMessage() {}
      terminate() {}
    };

    try {
      const pushedPackets = [];
      const fallbackJpegs = [];
      let resetCount = 0;
      let destroyCount = 0;

      const videoSink = {
        pushPacket: (pkt, tRecvUs) => pushedPackets.push({ pkt, tRecvUs }),
        pushFallbackJpeg: (payload, meta) => fallbackJpegs.push({ payload, meta }),
        reset: () => { resetCount += 1; },
        destroy: () => { destroyCount += 1; },
      };

      const fakeCanvas = {
        width: 1280,
        height: 720,
        getContext: () => ({ drawImage() {}, fillRect() {}, fillText() {} }),
        transferControlToOffscreen: () => {
          transferCalls += 1;
          return {};
        },
      };

      const client = new StreamClient({ canvas: fakeCanvas, videoSink });
      assert.equal(workerCtorCount, 0);
      assert.equal(transferCalls, 0);

      const cp = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '123456' });
      await new Promise((r) => setTimeout(r, 10));
      const ws = instances[0];
      ws.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-sink', mediaTransport: 'wss', displays: [], presets: [] }) });
      await cp;

      // 1. WSS CR video frame -> videoSink.pushPacket
      const h264Nal = Uint8Array.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]);
      const cr1 = encodeCrVideoPacket({
        seq: 7,
        width: 1920,
        height: 1080,
        fps: 60,
        isKeyframe: true,
        codec: 'h264',
        tCapUs: 987654321n,
        payload: h264Nal,
      });
      const ab1 = cr1.buffer.slice(cr1.byteOffset, cr1.byteOffset + cr1.byteLength);
      ws.onmessage({ data: ab1 });

      assert.equal(pushedPackets.length, 1);
      assert.equal(pushedPackets[0].pkt.seq, 7);
      assert.equal(pushedPackets[0].pkt.isKeyframe, true);
      assert.equal(pushedPackets[0].pkt.codec, 'h264');
      assert.equal(pushedPackets[0].pkt.width, 1920);
      assert.equal(pushedPackets[0].pkt.height, 1080);
      assert.equal(pushedPackets[0].pkt.fps, 60);
      assert.equal(pushedPackets[0].pkt.tCapUs, 987654321n);
      assert.equal(pushedPackets[0].pkt.transport, 'wss');
      assert.deepEqual(Array.from(pushedPackets[0].pkt.payload), Array.from(h264Nal));
      assert.equal(typeof pushedPackets[0].tRecvUs, 'bigint');

      // 2. After udp_registered, transport reflects 'udp'
      ws.onmessage({ data: JSON.stringify({ type: 'udp_registered', hostIfIndex: 8 }) });
      const hevcNal = Uint8Array.from([0, 0, 0, 1, 0x02, 0x01, 0xaa]);
      const cr2 = encodeCrVideoPacket({
        seq: 8,
        width: 1920,
        height: 1080,
        fps: 60,
        isKeyframe: false,
        codec: 'hevc',
        tCapUs: 987670000n,
        payload: hevcNal,
      });
      ws.onmessage({ data: cr2.buffer.slice(cr2.byteOffset, cr2.byteOffset + cr2.byteLength) });
      assert.equal(pushedPackets.length, 2);
      assert.equal(pushedPackets[1].pkt.codec, 'hevc');
      assert.equal(pushedPackets[1].pkt.isKeyframe, false);
      assert.equal(pushedPackets[1].pkt.transport, 'udp');

      // 3. fallback_frame -> videoSink.pushFallbackJpeg
      ws.onmessage({
        data: JSON.stringify({
          type: 'fallback_frame',
          format: 'jpeg',
          dataBase64: 'AQIDBA==',
          width: 640,
          height: 360,
        }),
      });
      assert.equal(fallbackJpegs.length, 1);
      assert.equal(fallbackJpegs[0].payload, 'data:image/jpeg;base64,AQIDBA==');
      assert.equal(fallbackJpegs[0].meta.width, 640);

      // 4. preset_changed & destroy propagate to videoSink
      const prevResets = resetCount;
      ws.onmessage({ data: JSON.stringify({ type: 'preset_changed', preset: { id: 'smooth' } }) });
      assert.equal(resetCount, prevResets + 1);
      assert.equal(workerCtorCount, 0);
      assert.equal(transferCalls, 0);

      client.destroy();
      assert.equal(destroyCount, 1);
    } finally {
      globalThis.WebSocket = origWs;
      globalThis.Worker = origWorker;
      globalThis.VideoDecoder = origVD;
      globalThis.OffscreenCanvas = origOC;
      globalThis.isSecureContext = origSecure;
    }
  });

  it('propagates explicit auth_error, disconnect, and session_terminated codes', async () => {
    const origWs = globalThis.WebSocket;
    const { MockWebSocket, instances } = createMockWebSocketClass();
    globalThis.WebSocket = MockWebSocket;

    try {
      const fakeCanvas = { width: 1280, height: 720, getContext: () => null };
      const errors = [];
      const statuses = [];
      const closes = [];
      const disconnects = [];

      const client = new StreamClient({
        canvas: fakeCanvas,
        onError: (e) => errors.push(e),
        onStatus: (s) => statuses.push(s),
        onClose: (c) => closes.push(c),
        onDisconnect: (d) => disconnects.push(d),
      });

      // 1. auth_error codes: ERR_DEVICE_REVOKED, ERR_PAIR_REJECTED, ERR_PAIR_TIMEOUT
      for (const code of ['ERR_DEVICE_REVOKED', 'ERR_PAIR_REJECTED', 'ERR_PAIR_TIMEOUT']) {
        const p = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pairCode: '123456' });
        await new Promise((r) => setTimeout(r, 10));
        const ws = instances[instances.length - 1];
        ws.onmessage({
          data: JSON.stringify({
            type: 'auth_error',
            code,
            reason: code === 'ERR_DEVICE_REVOKED' ? 'DEVICE_REVOKED' : code,
            message: `Failed with ${code}`,
          }),
        });
        await assert.rejects(() => p, (err) => err.code === code);
      }

      // 2. Post-auth disconnect { reason: 'DEVICE_REVOKED' } + close with empty reason
      const pLive = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', deviceId: 'd1', deviceToken: 't1' });
      await new Promise((r) => setTimeout(r, 10));
      const wsLive = instances[instances.length - 1];
      wsLive.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-live', displays: [], presets: [] }) });
      await pLive;

      wsLive.onmessage({ data: JSON.stringify({ type: 'disconnect', reason: 'DEVICE_REVOKED' }) });
      wsLive.onclose({ code: 4003, reason: '', wasClean: true });

      assert.equal(disconnects[disconnects.length - 1].reason, 'DEVICE_REVOKED');
      assert.equal(errors[errors.length - 1].code, 'DEVICE_REVOKED');
      assert.equal(statuses[statuses.length - 1].statusType, 'DISCONNECT_REASON');
      assert.equal(statuses[statuses.length - 1].reason, 'DEVICE_REVOKED');
      assert.equal(closes[closes.length - 1].reason, 'DEVICE_REVOKED');

      // 3. Post-auth session_terminated { reason: 'HOST_STOPPED' }
      const pLive2 = client.connect({ wsUrl: 'wss://127.0.0.1:48443/ws', pin: '123456' });
      await new Promise((r) => setTimeout(r, 10));
      const wsLive2 = instances[instances.length - 1];
      wsLive2.onmessage({ data: JSON.stringify({ type: 'auth_ok', sessionToken: 's-live-2', displays: [], presets: [] }) });
      await pLive2;

      wsLive2.onmessage({
        data: JSON.stringify({ type: 'session_terminated', reason: 'HOST_STOPPED', message: 'Host stopped' }),
      });
      wsLive2.onclose({ code: 4000, reason: '', wasClean: true });

      assert.equal(disconnects[disconnects.length - 1].reason, 'HOST_STOPPED');
      assert.equal(statuses[statuses.length - 1].statusType, 'SESSION_TERMINATED');
      assert.equal(closes[closes.length - 1].reason, 'HOST_STOPPED');

      client.destroy();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  it('completes real host_daemon v2 pairCode -> pair_pending -> approval -> deviceToken -> DEVICE_REVOKED lifecycle', { timeout: 20000 }, async () => {
    const origWs = globalThis.WebSocket;
    class NodeInsecureWebSocket extends WebSocket {
      constructor(url, protocols) {
        super(url, protocols, { rejectUnauthorized: false });
      }
    }
    globalThis.WebSocket = NodeInsecureWebSocket;

    const tmpDir = createTempDir('crdp-sc-v2-e2e-');
    const certDir = path.join(tmpDir, 'certs');
    const trustedDevicesPath = path.join(tmpDir, 'trusted.json');
    const receiveDir = path.join(tmpDir, 'recv');

    const daemon = createHostDaemon({
      bindHost: '127.0.0.1',
      allowLoopback: true,
      httpsPort: 0,
      udpPort: 0,
      hostId: 'host-sc-v2',
      hostName: 'StreamClientV2Host',
      allowUnattendedFixedPin: false,
      bundleVersion: 2,
      pairCode: '618294',
      requirePairApproval: true,
      pairApprovalTimeoutMs: 5000,
      certDir,
      trustedDevicesPath,
      receiveDir,
      source: 'testpattern',
      audioSource: 'off',
      autoStartStream: false,
      enableMdns: false,
      requireAgent: false,
    });

    let client = null;
    try {
      const info = await daemon.start();
      const parsed = parsePairingInputBrowser(info.uriV2);
      assert.equal(parsed.kind, 'bundle');
      assert.equal(parsed.bundle.v, 2);
      assert.equal(parsed.bundle.pairCode, '618294');

      const packets = [];
      const pendingNotices = [];
      const disconnects = [];
      client = new StreamClient({
        canvas: null,
        telemetryUrl: null,
        videoSink: {
          pushPacket: (p) => packets.push(p),
          reset: () => {},
          destroy: () => {},
        },
        onPairPending: (ev) => {
          pendingNotices.push(ev);
          daemon.resolvePairApproval(ev.requestId, { approved: true, remember: true });
        },
        onDisconnect: (ev) => disconnects.push(ev),
      });

      const ep = parsed.bundle.endpoints[0];
      const authOk1 = await client.connect({
        wsUrl: `wss://${ep.ip}:${ep.httpsPort}/ws`,
        pairCode: parsed.bundle.pairCode,
        remember: true,
        clientType: 'harmony',
        clientName: 'MatePad-E2E',
        mediaTransport: 'wss',
      });
      assert.equal(pendingNotices.length, 1);
      assert.ok(authOk1.sessionToken);
      assert.ok(authOk1.deviceId);
      assert.ok(authOk1.deviceToken);

      client.disconnect();

      // Reconnect passwordlessly using deviceId + deviceToken
      const authOk2 = await client.connect({
        wsUrl: `wss://${ep.ip}:${ep.httpsPort}/ws`,
        deviceId: authOk1.deviceId,
        deviceToken: authOk1.deviceToken,
        clientType: 'harmony',
        clientName: 'MatePad-E2E',
        mediaTransport: 'wss',
      });
      assert.equal(authOk2.deviceId, authOk1.deviceId);
      assert.equal(pendingNotices.length, 1);

      // Revoke trusted device -> live disconnect with DEVICE_REVOKED
      await daemon.trustedDevices.revoke(authOk1.deviceId);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && disconnects.length === 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(disconnects.length, 1);
      assert.equal(disconnects[0].reason, 'DEVICE_REVOKED');

      // Reconnect with revoked token -> ERR_DEVICE_REVOKED
      await assert.rejects(
        () =>
          client.connect({
            wsUrl: `wss://${ep.ip}:${ep.httpsPort}/ws`,
            deviceId: authOk1.deviceId,
            deviceToken: authOk1.deviceToken,
            clientType: 'harmony',
            mediaTransport: 'wss',
          }),
        (err) => err.code === 'ERR_DEVICE_REVOKED'
      );
    } finally {
      client?.destroy();
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
      globalThis.WebSocket = origWs;
    }
  });

  it('video_worker selectSupportedConfig falls back to prefer-software as final rung in Annex-B and AVCC paths', async () => {
    const origVD = globalThis.VideoDecoder;
    const sps = Uint8Array.from([0x67, 0x64, 0x00, 0x1e, 0xac]);
    const pps = Uint8Array.from([0x68, 0xeb, 0x8f, 0x2c]);

    try {
      const annexbAttempts = [];
      globalThis.VideoDecoder = {
        async isConfigSupported(cfg) {
          annexbAttempts.push({ hw: cfg.hardwareAcceleration, hasDesc: Boolean(cfg.description) });
          return {
            supported: cfg.hardwareAcceleration === 'prefer-software',
            config: cfg,
          };
        },
      };
      const resAnnexb = await selectSupportedConfig('h264', sps, pps, null);
      assert.equal(resAnnexb.useAvcc, false);
      assert.equal(resAnnexb.config.hardwareAcceleration, 'prefer-software');
      assert.equal(annexbAttempts.filter((a) => a.hasDesc).length, 0);
      assert.deepEqual(
        annexbAttempts.slice(0, 3).map((a) => a.hw),
        ['prefer-hardware', 'no-preference', 'prefer-software']
      );

      const avccAttempts = [];
      globalThis.VideoDecoder = {
        async isConfigSupported(cfg) {
          avccAttempts.push({ hw: cfg.hardwareAcceleration, hasDesc: Boolean(cfg.description) });
          return {
            supported: Boolean(cfg.description) && cfg.hardwareAcceleration === 'prefer-software',
            config: cfg,
          };
        },
      };
      const resAvcc = await selectSupportedConfig('h264', sps, pps, null);
      assert.equal(resAvcc.useAvcc, true);
      assert.equal(resAvcc.config.hardwareAcceleration, 'prefer-software');
      assert.deepEqual(
        avccAttempts.filter((a) => a.hasDesc).slice(0, 3).map((a) => a.hw),
        ['prefer-hardware', 'no-preference', 'prefer-software']
      );
    } finally {
      globalThis.VideoDecoder = origVD;
    }
  });
});
