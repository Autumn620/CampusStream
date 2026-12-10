import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  VIDEO_TIERS,
  createHarmonyVideoPipeline,
  getTierStorageKey,
} from '../../client-harmony/harmony_video_pipeline.js';

const H264_SPS = Uint8Array.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9, 0x40, 0x78]);
const H264_PPS = Uint8Array.from([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0]);
const H264_IDR = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0, 0x55]);
const H264_DELTA = Uint8Array.from([0x41, 0x9a, 0x22, 0x33, 0x44]);

const HEVC_VPS = Uint8Array.from([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60]);
const HEVC_SPS = Uint8Array.from([
  0x42, 0x01, 0x01, 0x01,
  0x60, 0x00, 0x00, 0x00,
  0x90, 0x00, 0x00, 0x00, 0x00, 0x00,
  120, 0xa0, 0x03,
]);
const HEVC_PPS = Uint8Array.from([0x44, 0x01, 0xc0, 0xf7, 0xc0, 0xcc]);
const HEVC_IDR = Uint8Array.from([0x26, 0x01, 0xaf, 0x11, 0x22]);

function makeAnnexB(nals) {
  const out = [];
  for (const nal of nals) {
    out.push(0, 0, 0, 1, ...nal);
  }
  return Uint8Array.from(out);
}

function makeH264Keyframe(seq = 1, tCapUs = 100000) {
  return {
    seq,
    isKeyframe: true,
    codec: 'h264',
    width: 1920,
    height: 1080,
    fps: 60,
    tCapUs,
    payload: makeAnnexB([H264_SPS, H264_PPS, H264_IDR]),
  };
}

function makeH264Delta(seq = 2, tCapUs = 116667) {
  return {
    seq,
    isKeyframe: false,
    codec: 'h264',
    width: 1920,
    height: 1080,
    fps: 60,
    tCapUs,
    payload: makeAnnexB([H264_DELTA]),
  };
}

function makeHevcKeyframe(seq = 1, tCapUs = 100000) {
  return {
    seq,
    isKeyframe: true,
    codec: 'hevc',
    width: 2560,
    height: 1600,
    fps: 60,
    tCapUs,
    payload: makeAnnexB([HEVC_VPS, HEVC_SPS, HEVC_PPS, HEVC_IDR]),
  };
}

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
    _map: map,
  };
}

function createFakeCanvas() {
  const calls = { drawImage: [], fillRect: [], fillText: [] };
  const ctx = {
    fillStyle: '',
    font: '',
    drawImage(src, x, y, w, h) {
      calls.drawImage.push({ src, x, y, w, h });
    },
    fillRect(x, y, w, h) {
      calls.fillRect.push({ x, y, w, h });
    },
    fillText(text, x, y) {
      calls.fillText.push({ text, x, y });
    },
  };
  return {
    width: 0,
    height: 0,
    style: { display: '' },
    getContext() {
      return ctx;
    },
    _calls: calls,
  };
}

function createFakeVideo() {
  let playCount = 0;
  let ranges = [];
  const makeTimeRanges = () => ({
    get length() {
      return ranges.length;
    },
    start(i) {
      return ranges[i][0];
    },
    end(i) {
      return ranges[i][1];
    },
  });
  return {
    muted: false,
    autoplay: false,
    playsInline: false,
    paused: true,
    currentTime: 0,
    videoWidth: 1920,
    videoHeight: 1080,
    src: '',
    srcObject: null,
    style: { display: 'none' },
    buffered: makeTimeRanges(),
    play() {
      playCount += 1;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    load() {},
    removeAttribute(attr) {
      if (attr === 'src') this.src = '';
    },
    _setBuffered(nextRanges) {
      ranges = nextRanges;
    },
    get _playCount() {
      return playCount;
    },
  };
}

function createFakeWebCodecs({
  isConfigSupportedImpl = async () => ({ supported: true }),
  configureThrows = false,
  autoOutput = true,
  decodeErrorOnChunk = null,
  forcedQueueSize = null,
} = {}) {
  const instances = [];
  const supportCalls = [];
  const closedFrames = [];

  class FakeEncodedVideoChunk {
    constructor(init) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.data = init.data;
    }
  }

  class FakeVideoDecoder {
    static async isConfigSupported(cfg) {
      supportCalls.push(cfg);
      const res = await isConfigSupportedImpl(cfg);
      if (typeof res === 'boolean') return { supported: res, config: cfg };
      return { supported: Boolean(res?.supported), config: res?.config || cfg };
    }

    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.configuredWith = null;
      this.decodedChunks = [];
      instances.push(this);
    }

    configure(cfg) {
      if (configureThrows === true || (typeof configureThrows === 'function' && configureThrows(cfg))) {
        throw new Error('Fake VideoDecoder.configure() failed');
      }
      this.configuredWith = cfg;
      this.state = 'configured';
    }

    decode(chunk) {
      this.decodedChunks.push(chunk);
      if (forcedQueueSize !== null) {
        this.decodeQueueSize =
          typeof forcedQueueSize === 'function' ? forcedQueueSize(this.decodedChunks.length) : forcedQueueSize;
      }
      if (typeof decodeErrorOnChunk === 'function' && decodeErrorOnChunk(chunk, this.decodedChunks.length)) {
        this._error(new Error('Simulated decode failure'));
        return;
      }
      if (autoOutput) {
        const frame = {
          displayWidth: 1920,
          displayHeight: 1080,
          timestamp: chunk.timestamp,
          closed: false,
          close() {
            this.closed = true;
            closedFrames.push(this);
          },
        };
        this._output(frame);
      }
    }

    reset() {
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
    }

    close() {
      this.state = 'closed';
      this.decodeQueueSize = 0;
    }

    triggerError(msg = 'Simulated async decoder error') {
      this._error(new Error(msg));
    }
  }

  return {
    api: {
      VideoDecoder: FakeVideoDecoder,
      EncodedVideoChunk: FakeEncodedVideoChunk,
      isSecureContext: true,
    },
    instances,
    supportCalls,
    closedFrames,
  };
}

function createFakeMediaSource({
  supportedMimes = (mime) => mime.includes('avc1'),
  autoOpen = true,
  autoUpdateEnd = true,
  video = null,
} = {}) {
  const instances = [];
  const createdUrls = [];
  const revokedUrls = [];

  class FakeSourceBuffer {
    constructor(mimeType) {
      this.mimeType = mimeType;
      this.mode = 'segments';
      this.updating = false;
      this.appended = [];
      this.removed = [];
      this._listeners = new Map();
      this._ranges = [];
      this.buffered = {
        get length() {
          return this._owner._ranges.length;
        },
        start: (i) => this._ranges[i][0],
        end: (i) => this._ranges[i][1],
        _owner: null,
      };
      this.buffered._owner = this;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      this._listeners.set(type, list.filter((f) => f !== fn));
    }

    emit(type, ev = {}) {
      const list = this._listeners.get(type) || [];
      for (const fn of list.slice()) fn(ev);
      if (type === 'updateend' && typeof this.onupdateend === 'function') this.onupdateend(ev);
      if (type === 'error' && typeof this.onerror === 'function') this.onerror(ev);
    }

    setBuffered(ranges) {
      this._ranges = ranges;
      if (video) video._setBuffered(ranges);
    }

    appendBuffer(buf) {
      this.updating = true;
      this.appended.push(buf);
      if (autoUpdateEnd) {
        const end = this.appended.length * 0.05;
        this.setBuffered([[0, end]]);
        this.finishUpdate();
      }
    }

    remove(start, end) {
      this.updating = true;
      this.removed.push([start, end]);
      if (this._ranges.length > 0) {
        const curEnd = this._ranges[this._ranges.length - 1][1];
        this.setBuffered([[end, curEnd]]);
      }
      if (autoUpdateEnd) {
        this.finishUpdate();
      }
    }

    finishUpdate() {
      this.updating = false;
      this.emit('updateend');
    }

    triggerError(msg = 'SourceBuffer error') {
      this.updating = false;
      this.emit('error', { error: new Error(msg) });
    }
  }

  class FakeMediaSource {
    static isTypeSupported(mime) {
      return typeof supportedMimes === 'function' ? supportedMimes(mime) : Boolean(supportedMimes);
    }

    constructor() {
      this.readyState = autoOpen ? 'open' : 'closed';
      this.sourceBuffers = [];
      this._listeners = new Map();
      instances.push(this);
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    open() {
      this.readyState = 'open';
      const list = this._listeners.get('sourceopen') || [];
      for (const fn of list.slice()) fn();
    }

    addSourceBuffer(mime) {
      const sb = new FakeSourceBuffer(mime);
      this.sourceBuffers.push(sb);
      return sb;
    }

    endOfStream() {
      this.readyState = 'ended';
    }
  }

  return {
    api: {
      MediaSource: FakeMediaSource,
      createObjectURL(obj) {
        const u = `blob:fake-ms-${createdUrls.length + 1}`;
        createdUrls.push({ url: u, obj });
        return u;
      },
      revokeObjectURL(url) {
        revokedUrls.push(url);
      },
    },
    instances,
    createdUrls,
    revokedUrls,
  };
}

describe('client-harmony/harmony_video_pipeline', () => {
  it('Tier 1 happy path: WebCodecs prefer-hardware AVCC decodes to 2D canvas, closes frames, and persists tier', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const storage = createFakeStorage();
    const wc = createFakeWebCodecs();
    const renderedEvents = [];

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      storage,
      hostId: 'matepad-lab',
      webCodecsApi: wc.api,
      onRendered: (ev) => renderedEvents.push(ev),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    await pipeline.pushPacket(makeH264Delta(2));

    assert.equal(wc.instances.length, 1);
    assert.equal(wc.instances[0].configuredWith.hardwareAcceleration, 'prefer-hardware');
    assert.ok(wc.instances[0].configuredWith.description instanceof Uint8Array);
    assert.equal(canvas._calls.drawImage.length, 2);
    assert.equal(wc.closedFrames.length, 2);
    assert.equal(renderedEvents.length, 2);
    assert.equal(canvas.style.display, '');
    assert.equal(video.style.display, 'none');

    const diag = pipeline.getDiagnostics();
    assert.equal(diag.tier, VIDEO_TIERS.WEBCODECS_HW);
    assert.equal(diag.framesDecoded, 2);
    assert.equal(diag.framesRendered, 2);
    assert.equal(storage.getItem(getTierStorageKey('matepad-lab')), '1');

    pipeline.destroy();
  });

  it('automatically demotes Tier 1 -> Tier 2 when prefer-hardware is unsupported (tries prefer-software + Annex-B)', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const storage = createFakeStorage();
    const idrReasons = [];

    // Reject prefer-hardware AND reject AVCC description in Tier 2 -> succeeds on prefer-software Annex-B
    const wc = createFakeWebCodecs({
      isConfigSupportedImpl: async (cfg) => ({
        supported: cfg.hardwareAcceleration === 'prefer-software' && !cfg.description,
      }),
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      storage,
      hostId: 'matepad-sw',
      webCodecsApi: wc.api,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));

    const diag = pipeline.getDiagnostics();
    assert.equal(diag.tier, VIDEO_TIERS.WEBCODECS_SW);
    assert.equal(diag.framesRendered, 1);
    assert.equal(diag.mode, 'tier2-webcodecs-prefer-software-annexb');
    assert.ok(idrReasons.includes('tier_demotion'));
    assert.equal(storage.getItem(getTierStorageKey('matepad-sw')), '2');

    pipeline.destroy();
  });

  it('cascades Tier 1 -> Tier 2 -> Tier 3 (MSE fMP4) -> Tier 4 (diagnostic overlay) cleanly', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const storage = createFakeStorage();
    const idrReasons = [];
    const wc = createFakeWebCodecs({
      isConfigSupportedImpl: async () => ({ supported: false }),
    });
    const ms = createFakeMediaSource({
      supportedMimes: (mime) => mime.includes('avc1'),
      autoOpen: true,
      autoUpdateEnd: true,
      video,
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      storage,
      hostId: 'matepad-mse',
      webCodecsApi: wc.api,
      mediaSourceApi: ms.api,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    assert.equal(video.muted, true);
    assert.equal(video.autoplay, true);
    assert.equal(video.playsInline, true);
    assert.equal(video.style.display, '');
    assert.equal(canvas.style.display, 'none');
    assert.equal(ms.instances.length, 1);
    assert.equal(ms.instances[0].sourceBuffers[0].appended.length, 2); // init + keyframe media segment
    assert.equal(pipeline.getDiagnostics().framesRendered, 1);
    assert.equal(storage.getItem(getTierStorageKey('matepad-mse')), '3');

    // Trigger 3 SourceBuffer errors within 10s -> demote Tier 3 -> Tier 4
    const sb = ms.instances[0].sourceBuffers[0];
    sb.triggerError('err1');
    sb.triggerError('err2');
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    sb.triggerError('err3');

    const finalDiag = pipeline.getDiagnostics();
    assert.equal(finalDiag.tier, VIDEO_TIERS.DIAGNOSTIC_FALLBACK);
    assert.equal(finalDiag.lastDemotionReason, 'decode_error_burst');
    assert.equal(canvas.style.display, '');
    assert.equal(video.style.display, 'none');
    assert.ok(canvas._calls.fillText.some((t) => t.text.includes('Tier 4')));
    assert.equal(idrReasons.filter((r) => r === 'tier_demotion').length, 3);

    pipeline.destroy();
  });

  it('triggers 2.5s & >= 15 packets no-output watchdog and demotes with onNeedIdr(tier_demotion)', async () => {
    let fakeNow = 1000;
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const idrReasons = [];
    // Tier 1 accepts configure + decode() but NEVER emits output()
    const wc = createFakeWebCodecs({ autoOutput: false });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      webCodecsApi: wc.api,
      nowMs: () => fakeNow,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    // Send 13 more deltas (total 14 packets) over 3000ms -> should NOT demote yet (< 15 packets)
    for (let i = 2; i <= 14; i += 1) {
      fakeNow += 250;
      await pipeline.pushPacket(makeH264Delta(i));
    }
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);

    // 15th packet with elapsed >= 2500ms -> triggers watchdog demotion to Tier 2
    fakeNow += 100;
    await pipeline.pushPacket(makeH264Delta(15));

    const diag = pipeline.getDiagnostics();
    assert.equal(diag.tier, VIDEO_TIERS.WEBCODECS_SW);
    assert.equal(diag.lastDemotionReason, 'no_output_watchdog');
    assert.ok(idrReasons.includes('tier_demotion'));

    pipeline.destroy();
  });

  it('triggers decodeQueueSize > 8 sustained > 1s demotion watchdog', async () => {
    let fakeNow = 5000;
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const idrReasons = [];
    const wc = createFakeWebCodecs({
      autoOutput: false,
      forcedQueueSize: () => 10,
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      webCodecsApi: wc.api,
      nowMs: () => fakeNow,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    // Queue is now 10; first observation sets queueHighSinceMs
    fakeNow += 100;
    await pipeline.pushPacket(makeH264Delta(2));
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);

    // Advance 600ms (< 1000ms) -> still Tier 1
    fakeNow += 600;
    await pipeline.pushPacket(makeH264Delta(3));
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);

    // Advance another 500ms (total > 1000ms sustained > 8) -> demotes to Tier 2
    fakeNow += 500;
    await pipeline.pushPacket(makeH264Delta(4));

    const diag = pipeline.getDiagnostics();
    assert.equal(diag.tier, VIDEO_TIERS.WEBCODECS_SW);
    assert.equal(diag.lastDemotionReason, 'decode_queue_saturated');
    assert.ok(idrReasons.includes('tier_demotion'));

    pipeline.destroy();
  });

  it('Tier 3 MSE fires guarded one-shot onCodecUnsupported(hevc) and smoothly accepts downgraded H.264', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const unsupportedCodecs = [];
    const wc = createFakeWebCodecs({
      isConfigSupportedImpl: async () => ({ supported: false }),
    });
    const ms = createFakeMediaSource({
      supportedMimes: (mime) => mime.includes('avc1'), // rejects hvc1/hev1, supports avc1
      autoOpen: true,
      autoUpdateEnd: true,
      video,
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      webCodecsApi: wc.api,
      mediaSourceApi: ms.api,
      onCodecUnsupported: (codec) => unsupportedCodecs.push(codec),
    });

    // Multiple HEVC keyframes should fire onCodecUnsupported('hevc') EXACTLY ONCE and stay on Tier 3
    await pipeline.pushPacket(makeHevcKeyframe(1));
    await pipeline.pushPacket(makeHevcKeyframe(2));
    await pipeline.pushPacket(makeHevcKeyframe(3));

    assert.deepEqual(unsupportedCodecs, ['hevc']);
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    assert.equal(pipeline.getDiagnostics().hevcDowngradeRequested, true);

    // Host downgrades to H.264 -> Tier 3 immediately builds H.264 init + media segment and renders
    await pipeline.pushPacket(makeH264Keyframe(4));
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    assert.equal(pipeline.getDiagnostics().codec, 'h264');
    assert.equal(pipeline.getDiagnostics().framesRendered, 1);

    pipeline.destroy();
  });

  it('Tier 3 MSE enforces live-edge chaser, 2-3s rolling buffer trim, and drop-to-IDR when queue > 3', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const idrReasons = [];
    const wc = createFakeWebCodecs({
      isConfigSupportedImpl: async () => ({ supported: false }),
    });
    const ms = createFakeMediaSource({
      supportedMimes: (mime) => mime.includes('avc1'),
      autoOpen: true,
      autoUpdateEnd: false, // manual updateend control for testing serialization & queue overflow
      video,
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      webCodecsApi: wc.api,
      mediaSourceApi: ms.api,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1, 100000));
    const sb = ms.instances[0].sourceBuffers[0];
    // Init segment is currently updating; keyframe media segment is queued
    assert.equal(sb.appended.length, 1);
    assert.equal(sb.updating, true);

    // Finish init append -> media segment #1 starts appending
    sb.finishUpdate();
    assert.equal(sb.appended.length, 2);
    assert.equal(sb.updating, true);

    // Simulate buffered range [0, 3.6] with video.currentTime lagging at 3.0 -> triggers live-edge chase & 2-3s trim
    video.currentTime = 3.0;
    sb.setBuffered([[0, 3.6]]);
    sb.finishUpdate();

    // Live-edge chaser: 3.6 - 3.0 = 0.6 > 0.15 => seek to 3.6 - 0.03 = 3.57
    assert.ok(Math.abs(video.currentTime - 3.57) < 0.001, `Expected ~3.57, got ${video.currentTime}`);
    // Rolling buffer trim: 3.6 - 0 > 3.0 => remove(0, 1.6)
    assert.equal(sb.removed.length, 1);
    assert.equal(sb.removed[0][0], 0);
    assert.ok(Math.abs(sb.removed[0][1] - 1.6) < 0.001);
    // Finish trim updateend
    sb.finishUpdate();

    // Now test drop-to-IDR when append queue exceeds 3 media segments:
    // Enqueue delta 2 -> starts appending (updating = true)
    await pipeline.pushPacket(makeH264Delta(2, 116667));
    assert.equal(sb.updating, true);
    // Enqueue deltas 3, 4, 5 -> 3 items sitting in queue
    await pipeline.pushPacket(makeH264Delta(3, 133334));
    await pipeline.pushPacket(makeH264Delta(4, 150001));
    await pipeline.pushPacket(makeH264Delta(5, 166668));
    assert.equal(pipeline.getDiagnostics().mseQueueSize, 3);

    // Delta 6 would push queue > 3 -> drops queued media segments and requests IDR
    await pipeline.pushPacket(makeH264Delta(6, 183335));
    assert.equal(pipeline.getDiagnostics().mseQueueSize, 0);
    assert.equal(pipeline.getDiagnostics().waitingForIdr, true);
    assert.ok(pipeline.getDiagnostics().framesDroppedQueue >= 3);
    assert.ok(idrReasons.includes('mse_queue_overflow'));

    pipeline.destroy();
  });

  it('Tier 4 renders pushFallbackJpeg (bytes, dataUrl, and fallback_frame object) onto 2D canvas', () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const createdImages = [];

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      imageFactory: () => {
        const img = {
          naturalWidth: 1280,
          naturalHeight: 720,
          onload: null,
          onerror: null,
          _src: '',
          set src(v) {
            this._src = v;
            createdImages.push(this);
            if (typeof this.onload === 'function') this.onload();
          },
          get src() {
            return this._src;
          },
        };
        return img;
      },
    });

    pipeline.forceTier(4);
    assert.equal(pipeline.getDiagnostics().tier, VIDEO_TIERS.DIAGNOSTIC_FALLBACK);

    // 1. Uint8Array JPEG bytes
    pipeline.pushFallbackJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]));
    // 2. data URL
    pipeline.pushFallbackJpeg('data:image/jpeg;base64,/9j/2Q==');
    // 3. StreamClient fallback_frame object
    pipeline.pushFallbackFrame({ format: 'jpeg', dataBase64: '/9j/2Q==', width: 800, height: 600 });

    assert.equal(createdImages.length, 3);
    assert.ok(createdImages[0].src.startsWith('data:image/jpeg;base64,'));
    assert.equal(canvas._calls.drawImage.length, 3);
    assert.equal(canvas.width, 800);
    assert.equal(canvas.height, 600);
    assert.equal(pipeline.getDiagnostics().framesRendered, 3);

    pipeline.destroy();
  });

  it('persists last-good tier per hostId, honors forceTier, and clears on reset({ clearPersistedTier: true })', async () => {
    const storage = createFakeStorage();
    const canvasA = createFakeCanvas();
    const videoA = createFakeVideo();
    const wcFail = createFakeWebCodecs({ isConfigSupportedImpl: async () => ({ supported: false }) });
    const msOk = createFakeMediaSource({ supportedMimes: () => true, video: videoA });

    // First session on host-A learns Tier 3
    const p1 = createHarmonyVideoPipeline({
      canvas: canvasA,
      video: videoA,
      storage,
      hostId: 'host-A',
      webCodecsApi: wcFail.api,
      mediaSourceApi: msOk.api,
    });
    await p1.pushPacket(makeH264Keyframe(1));
    assert.equal(p1.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    assert.equal(storage.getItem(getTierStorageKey('host-A')), '3');
    p1.destroy();

    // Second session on host-A boots directly on Tier 3 (0ms skip of Tier 1/2)
    const p2 = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: createFakeVideo(),
      storage,
      hostId: 'host-A',
      webCodecsApi: wcFail.api,
      mediaSourceApi: createFakeMediaSource({ supportedMimes: () => true }).api,
    });
    assert.equal(p2.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);

    // Different hostId ('host-B') still starts at Tier 1
    const pOther = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: createFakeVideo(),
      storage,
      hostId: 'host-B',
      webCodecsApi: createFakeWebCodecs().api,
    });
    assert.equal(pOther.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);
    pOther.destroy();

    // forceTier(2) switches cleanly; reset({ clearPersistedTier: true }) wipes cache and restores Tier 1
    p2.forceTier(2, { persist: true });
    assert.equal(p2.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_SW);
    assert.equal(storage.getItem(getTierStorageKey('host-A')), '2');

    p2.reset({ clearPersistedTier: true });
    assert.equal(p2.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);
    assert.equal(storage.getItem(getTierStorageKey('host-A')), null);

    p2.destroy();
  });

  it('C7: decodeQueueSize > 24 drop sets waitingForIdr, increments framesDroppedQueue, and requests queue_overflow IDR', async () => {
    const canvas = createFakeCanvas();
    const video = createFakeVideo();
    const idrReasons = [];
    let qSize = 0;
    const wc = createFakeWebCodecs({
      autoOutput: false,
      forcedQueueSize: () => qSize,
    });

    const pipeline = createHarmonyVideoPipeline({
      canvas,
      video,
      webCodecsApi: wc.api,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    assert.equal(wc.instances[0].decodedChunks.length, 1);

    // Push delta with decodeQueueSize = 25 (> 24) -> must drop, set waitingForIdr=true, and request IDR
    qSize = 25;
    wc.instances[0].decodeQueueSize = 25;
    await pipeline.pushPacket(makeH264Delta(2));

    const d1 = pipeline.getDiagnostics();
    assert.equal(d1.waitingForIdr, true);
    assert.equal(d1.framesDroppedQueue, 1);
    assert.ok(idrReasons.includes('queue_overflow'));
    assert.equal(wc.instances[0].decodedChunks.length, 1);

    // Subsequent delta even after queue drains must be dropped until IDR arrives
    qSize = 0;
    wc.instances[0].decodeQueueSize = 0;
    await pipeline.pushPacket(makeH264Delta(3));
    assert.equal(wc.instances[0].decodedChunks.length, 1);
    assert.equal(pipeline.getDiagnostics().framesDroppedWaitIdr, 1);

    // Keyframe recovers cleanly
    await pipeline.pushPacket(makeH264Keyframe(4));
    assert.equal(wc.instances[0].decodedChunks.length, 2);
    assert.equal(pipeline.getDiagnostics().waitingForIdr, false);

    pipeline.destroy();
  });

  it('C8: Tier 3 real DOM <video> does not credit output or persist before readyState>=2 & videoWidth>0, and demotes on video.error', async () => {
    const createDomLikeVideo = ({ withRvfc = false } = {}) => {
      const base = createFakeVideo();
      const listeners = new Map();
      const rvfcCallbacks = new Map();
      let rvfcNextId = 1;
      const domVideo = {
        ...base,
        readyState: 0,
        videoWidth: 0,
        videoHeight: 0,
        error: null,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        emit(type, ev = {}) {
          for (const fn of [...(listeners.get(type) || [])]) fn(ev);
        },
        _listenerCount(type) {
          return listeners.get(type)?.size || 0;
        },
        _triggerRvfc() {
          const entries = [...rvfcCallbacks.entries()];
          rvfcCallbacks.clear();
          for (const [, cb] of entries) cb();
        },
      };
      if (withRvfc) {
        domVideo.requestVideoFrameCallback = (cb) => {
          const id = rvfcNextId++;
          rvfcCallbacks.set(id, cb);
          return id;
        };
        domVideo.cancelVideoFrameCallback = (id) => {
          rvfcCallbacks.delete(id);
        };
      }
      return domVideo;
    };

    // Part A: no rVFC (timeupdate path) — must NOT persist before readiness, persists only after readyState>=2 & videoWidth>0 & time advances
    const storageA = createFakeStorage();
    const domVideoA = createDomLikeVideo({ withRvfc: false });
    const wcFail = createFakeWebCodecs({ isConfigSupportedImpl: async () => ({ supported: false }) });
    const msA = createFakeMediaSource({ supportedMimes: () => true, video: domVideoA });

    const pA = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: domVideoA,
      storage: storageA,
      hostId: 'dom-mse-a',
      webCodecsApi: wcFail.api,
      mediaSourceApi: msA.api,
    });

    await pA.pushPacket(makeH264Keyframe(1));
    assert.equal(pA.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    assert.equal(domVideoA._listenerCount('error'), 1);
    // SourceBuffer updateend already ran, but video is not ready (readyState=0, videoWidth=0)
    assert.equal(pA.getDiagnostics().framesRendered, 0);
    assert.equal(storageA.getItem(getTierStorageKey('dom-mse-a')), null);

    // Even if timeupdate fires while videoWidth=0 -> still not credited or persisted
    domVideoA.readyState = 2;
    domVideoA.currentTime = 0.05;
    domVideoA.emit('timeupdate');
    assert.equal(pA.getDiagnostics().framesRendered, 0);
    assert.equal(storageA.getItem(getTierStorageKey('dom-mse-a')), null);

    // Once videoWidth > 0 and currentTime advances -> credits output & persists Tier 3
    domVideoA.videoWidth = 1920;
    domVideoA.videoHeight = 1080;
    domVideoA.currentTime = 0.1;
    domVideoA.emit('timeupdate');
    assert.equal(pA.getDiagnostics().framesRendered, 1);
    assert.equal(storageA.getItem(getTierStorageKey('dom-mse-a')), '3');

    // Persistent video.error (code 4 SRC_NOT_SUPPORTED) -> demotes to Tier 4 & cleans up listeners
    domVideoA.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
    domVideoA.emit('error');
    assert.equal(pA.getDiagnostics().tier, VIDEO_TIERS.DIAGNOSTIC_FALLBACK);
    assert.equal(domVideoA._listenerCount('error'), 0);
    assert.equal(domVideoA._listenerCount('timeupdate'), 0);
    pA.destroy();

    // Part B: with rVFC + repeated MEDIA_ERR_DECODE (code 3) -> 3 errors demote to Tier 4
    const storageB = createFakeStorage();
    const domVideoB = createDomLikeVideo({ withRvfc: true });
    const msB = createFakeMediaSource({ supportedMimes: () => true, video: domVideoB });
    const pB = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: domVideoB,
      storage: storageB,
      hostId: 'dom-mse-b',
      webCodecsApi: wcFail.api,
      mediaSourceApi: msB.api,
    });
    await pB.pushPacket(makeH264Keyframe(1));
    assert.equal(pB.getDiagnostics().framesRendered, 0);
    assert.equal(storageB.getItem(getTierStorageKey('dom-mse-b')), null);

    // rVFC fires when ready -> credits & persists
    domVideoB.readyState = 3;
    domVideoB.videoWidth = 1280;
    domVideoB.videoHeight = 720;
    domVideoB._triggerRvfc();
    assert.equal(pB.getDiagnostics().framesRendered, 1);
    assert.equal(storageB.getItem(getTierStorageKey('dom-mse-b')), '3');

    // 3 video decode errors -> demote Tier 3 -> Tier 4
    domVideoB.error = { code: 3, message: 'MEDIA_ERR_DECODE' };
    domVideoB.emit('error');
    domVideoB.emit('error');
    assert.equal(pB.getDiagnostics().tier, VIDEO_TIERS.MSE_FMP4);
    domVideoB.emit('error');
    assert.equal(pB.getDiagnostics().tier, VIDEO_TIERS.DIAGNOSTIC_FALLBACK);
    assert.equal(domVideoB._listenerCount('error'), 0);
    pB.destroy();
  });

  it('Tier 1 AVCC chunks strip in-band SPS/PPS/AUD and Tier 1 probes Annex-B when AVCC is rejected', async () => {
    // 1. AVCC mode strips AUD(9), SPS(7), PPS(8) from EncodedVideoChunk payload
    const aud = Uint8Array.from([0x09, 0xf0]);
    const wcAvcc = createFakeWebCodecs();
    const p1 = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: createFakeVideo(),
      webCodecsApi: wcAvcc.api,
    });
    await p1.pushPacket({
      seq: 1,
      isKeyframe: true,
      codec: 'h264',
      width: 1920,
      height: 1080,
      fps: 60,
      payload: makeAnnexB([aud, H264_SPS, H264_PPS, H264_IDR]),
    });
    assert.equal(p1.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);
    const chunkData = wcAvcc.instances[0].decodedChunks[0].data;
    assert.equal(chunkData.byteLength, 4 + H264_IDR.length);
    const dv = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength);
    assert.equal(dv.getUint32(0, false), H264_IDR.length);
    assert.deepEqual(Array.from(chunkData.subarray(4)), Array.from(H264_IDR));
    p1.destroy();

    // 2. Tier 1 probes prefer-hardware Annex-B when AVCC description is rejected
    const wcAnnexB = createFakeWebCodecs({
      isConfigSupportedImpl: async (cfg) => ({
        supported: cfg.hardwareAcceleration === 'prefer-hardware' && !cfg.description,
      }),
    });
    const p2 = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: createFakeVideo(),
      webCodecsApi: wcAnnexB.api,
    });
    await p2.pushPacket(makeH264Keyframe(1));
    assert.equal(p2.getDiagnostics().tier, VIDEO_TIERS.WEBCODECS_HW);
    assert.equal(p2.getDiagnostics().mode, 'tier1-webcodecs-hw-annexb');
    assert.equal(p2.getDiagnostics().framesRendered, 1);
    p2.destroy();
  });

  it('MSE keeps tfdt baseMediaDecodeTime strictly monotonic when tCapUs jumps backwards', async () => {
    const readTfdtFromMediaSegment = (seg) => {
      const dv = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
      const moofSize = dv.getUint32(0, false);
      let off = 8;
      while (off + 8 <= moofSize) {
        const size = dv.getUint32(off, false);
        const type = String.fromCharCode(seg[off + 4], seg[off + 5], seg[off + 6], seg[off + 7]);
        if (type === 'traf') {
          let inner = off + 8;
          while (inner + 8 <= off + size) {
            const iSize = dv.getUint32(inner, false);
            const iType = String.fromCharCode(
              seg[inner + 4],
              seg[inner + 5],
              seg[inner + 6],
              seg[inner + 7]
            );
            if (iType === 'tfdt') {
              return dv.getBigUint64(inner + 12, false);
            }
            inner += iSize;
          }
        }
        off += size;
      }
      throw new Error('tfdt box not found');
    };

    const video = createFakeVideo();
    const wcFail = createFakeWebCodecs({ isConfigSupportedImpl: async () => ({ supported: false }) });
    const ms = createFakeMediaSource({ supportedMimes: () => true, video });
    const pipeline = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video,
      webCodecsApi: wcFail.api,
      mediaSourceApi: ms.api,
    });

    await pipeline.pushPacket(makeH264Keyframe(1, 1_000_000));
    await pipeline.pushPacket(makeH264Delta(2, 1_016_667));
    // Backwards tCapUs jump (e.g. host capture restart)
    await pipeline.pushPacket(makeH264Delta(3, 500_000));
    await pipeline.pushPacket(makeH264Delta(4, 516_667));

    const sb = ms.instances[0].sourceBuffers[0];
    // appended[0] is init segment; appended[1..4] are media segments
    assert.equal(sb.appended.length, 5);
    const t0 = readTfdtFromMediaSegment(sb.appended[1]);
    const t1 = readTfdtFromMediaSegment(sb.appended[2]);
    const t2 = readTfdtFromMediaSegment(sb.appended[3]);
    const t3 = readTfdtFromMediaSegment(sb.appended[4]);

    assert.equal(t0, 0n);
    assert.ok(t1 > t0, `Expected t1 (${t1}) > t0 (${t0})`);
    assert.ok(t2 > t1, `Expected monotonic t2 (${t2}) > t1 (${t1}) across backwards tCapUs`);
    assert.ok(t3 > t2, `Expected monotonic t3 (${t3}) > t2 (${t2})`);

    pipeline.destroy();
  });

  it('drops delta frames on client pkt.seq gap until next IDR', async () => {
    const wc = createFakeWebCodecs();
    const idrReasons = [];
    const pipeline = createHarmonyVideoPipeline({
      canvas: createFakeCanvas(),
      video: createFakeVideo(),
      webCodecsApi: wc.api,
      onNeedIdr: (r) => idrReasons.push(r),
    });

    await pipeline.pushPacket(makeH264Keyframe(1));
    await pipeline.pushPacket(makeH264Delta(2));
    assert.equal(wc.instances[0].decodedChunks.length, 2);

    // Gap: jump from seq 2 -> seq 5 on a delta
    await pipeline.pushPacket(makeH264Delta(5));
    assert.equal(wc.instances[0].decodedChunks.length, 2);
    assert.equal(pipeline.getDiagnostics().waitingForIdr, true);
    assert.ok(idrReasons.includes('seq_gap'));

    // Next IDR resumes cleanly
    await pipeline.pushPacket(makeH264Keyframe(6));
    assert.equal(wc.instances[0].decodedChunks.length, 3);
    assert.equal(pipeline.getDiagnostics().waitingForIdr, false);

    pipeline.destroy();
  });
});
