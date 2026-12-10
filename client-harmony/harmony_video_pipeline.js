// Main-thread 4-tier HarmonyOS ArkWeb video pipeline:
//   Tier 1: Main-thread WebCodecs VideoDecoder (prefer-hardware, AVCC/HVCC) -> <canvas> 2D
//   Tier 2: Main-thread WebCodecs VideoDecoder (prefer-software -> no-preference, AVCC + Annex-B) -> <canvas> 2D
//   Tier 3: MediaSource fMP4 <video> (fmp4_muxer.js, serialized updateend queue, 2-3s trim, live-edge chaser)
//   Tier 4: 2D diagnostic overlay + fallback JPEG rendering

import {
  FMP4_TIMESCALE,
  annexBToLengthPrefixed,
  buildAvcC,
  buildHvcC,
  buildInitSegment,
  buildMediaSegment,
  classifyAnnexBNals,
  ensureParameterSetsInAnnexB,
  extractCodecConfig,
  h264CodecStringFromSps,
  hevcCodecStringFromSps,
  normalizeCodec,
  parseAnnexBNals,
} from './fmp4_muxer.js';

export const VIDEO_TIERS = Object.freeze({
  WEBCODECS_HW: 1,
  WEBCODECS_SW: 2,
  MSE_FMP4: 3,
  DIAGNOSTIC_FALLBACK: 4,
});

export const TIER_STORAGE_PREFIX = 'campusstream.harmony.videoTier.';

const TIER_NAMES = Object.freeze({
  1: 'webcodecs-hw',
  2: 'webcodecs-sw',
  3: 'mse-fmp4',
  4: 'diagnostic-fallback',
});

const TIER_LABELS = Object.freeze({
  1: 'Tier 1 · WebCodecs 硬件解码',
  2: 'Tier 2 · WebCodecs 软件解码',
  3: 'Tier 3 · MSE fMP4 兼容播放',
  4: 'Tier 4 · 诊断 / 快照降级',
});

const NO_OUTPUT_WATCHDOG_MS = 2500;
const NO_OUTPUT_MIN_PACKETS = 15;
const ERROR_BURST_WINDOW_MS = 10000;
const ERROR_BURST_THRESHOLD = 3;
const QUEUE_HIGH_LIMIT = 8;
const QUEUE_HIGH_DURATION_MS = 1000;
const MSE_MAX_QUEUE_DEPTH = 3;
const MSE_TRIM_TRIGGER_SEC = 3.0;
const MSE_TRIM_KEEP_SEC = 2.0;
const MSE_LIVE_EDGE_TRIGGER_SEC = 0.15;
const MSE_LIVE_EDGE_TARGET_OFFSET_SEC = 0.03;

export function getTierStorageKey(hostId = 'default') {
  const safe = String(hostId || 'default').replace(/[^a-zA-Z0-9._:-]/g, '_');
  return `${TIER_STORAGE_PREFIX}${safe}`;
}

function defaultNowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function nowUsBigInt() {
  const ms =
    typeof performance !== 'undefined' &&
    typeof performance.timeOrigin === 'number' &&
    typeof performance.now === 'function'
      ? performance.timeOrigin + performance.now()
      : Date.now();
  return BigInt(Math.max(0, Math.round(ms * 1000)));
}

function toUint8Array(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input);
}

function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function bytesToHex(bytes) {
  if (!bytes) return '';
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesToBase64(bytes) {
  const u8 = toUint8Array(bytes);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode(...u8.subarray(i, Math.min(u8.length, i + chunk)));
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

function resolveStorage(explicitStorage) {
  if (explicitStorage) return explicitStorage;
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
    // ignore private-mode storage denial
  }
  return null;
}

function resolveWebCodecsApi(explicit) {
  if (explicit) {
    return {
      VideoDecoder: explicit.VideoDecoder ?? null,
      EncodedVideoChunk: explicit.EncodedVideoChunk ?? globalThis.EncodedVideoChunk ?? null,
      isSecureContext: explicit.isSecureContext !== undefined ? Boolean(explicit.isSecureContext) : true,
    };
  }
  return {
    VideoDecoder: typeof globalThis.VideoDecoder !== 'undefined' ? globalThis.VideoDecoder : null,
    EncodedVideoChunk:
      typeof globalThis.EncodedVideoChunk !== 'undefined' ? globalThis.EncodedVideoChunk : null,
    isSecureContext: globalThis.isSecureContext !== false,
  };
}

function resolveMediaSourceApi(explicit) {
  if (typeof explicit === 'function') {
    return {
      MediaSource: explicit,
      createObjectURL:
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? (obj) => URL.createObjectURL(obj)
          : null,
      revokeObjectURL:
        typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
          ? (url) => URL.revokeObjectURL(url)
          : null,
    };
  }
  if (explicit && typeof explicit === 'object') {
    const urlObj = explicit.URL || (typeof URL !== 'undefined' ? URL : null);
    return {
      MediaSource: explicit.MediaSource ?? null,
      createObjectURL:
        explicit.createObjectURL ||
        (urlObj && typeof urlObj.createObjectURL === 'function'
          ? (obj) => urlObj.createObjectURL(obj)
          : null),
      revokeObjectURL:
        explicit.revokeObjectURL ||
        (urlObj && typeof urlObj.revokeObjectURL === 'function'
          ? (url) => urlObj.revokeObjectURL(url)
          : null),
    };
  }
  const MS =
    typeof globalThis.MediaSource !== 'undefined'
      ? globalThis.MediaSource
      : typeof globalThis.ManagedMediaSource !== 'undefined'
        ? globalThis.ManagedMediaSource
        : null;
  return {
    MediaSource: MS,
    createObjectURL:
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? (obj) => URL.createObjectURL(obj)
        : null,
    revokeObjectURL:
      typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
        ? (url) => URL.revokeObjectURL(url)
        : null,
  };
}

function buildCodecCandidates(codec, sps, preferHvc1 = true) {
  const isHevc = normalizeCodec(codec) === 'hevc';
  const list = [];
  if (isHevc) {
    if (sps) {
      list.push(hevcCodecStringFromSps(sps, preferHvc1 ? 'hvc1' : 'hev1'));
      list.push(hevcCodecStringFromSps(sps, preferHvc1 ? 'hev1' : 'hvc1'));
    }
    if (preferHvc1) {
      list.push('hvc1.1.6.L120.90', 'hvc1.1.6.L153.B0', 'hev1.1.6.L120.90', 'hev1.1.6.L153.B0');
    } else {
      list.push('hev1.1.6.L120.90', 'hev1.1.6.L153.B0', 'hvc1.1.6.L120.90', 'hvc1.1.6.L153.B0');
    }
  } else {
    if (sps) list.push(h264CodecStringFromSps(sps));
    list.push('avc1.640033', 'avc1.64002a', 'avc1.4d002a', 'avc1.42001f');
  }
  const seen = new Set();
  return list.filter((c) => {
    if (!c || seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}

export function createHarmonyVideoPipeline({
  canvas = null,
  video = null,
  onDiag = null,
  onRendered = null,
  onNeedIdr = null,
  onCodecUnsupported = null,
  onError = null,
  storage = null,
  hostId = 'default',
  webCodecsApi = null,
  mediaSourceApi = null,
  nowMs = null,
  setIntervalFn = null,
  clearIntervalFn = null,
  imageFactory = null,
} = {}) {
  const getNow = typeof nowMs === 'function' ? nowMs : defaultNowMs;
  const store = resolveStorage(storage);
  const wcApi = resolveWebCodecsApi(webCodecsApi);
  const msApi = resolveMediaSourceApi(mediaSourceApi);
  const storageKey = getTierStorageKey(hostId);

  const ctx =
    canvas && typeof canvas.getContext === 'function'
      ? canvas.getContext('2d', { alpha: false, desynchronized: true }) || canvas.getContext('2d')
      : null;

  function readPersistedTier() {
    if (!store || typeof store.getItem !== 'function') return null;
    try {
      const raw = store.getItem(storageKey);
      const parsed = Number(raw);
      if (parsed === 1 || parsed === 2 || parsed === 3) {
        return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return null;
  }

  function writePersistedTier(tier) {
    if (tier !== 1 && tier !== 2 && tier !== 3) return;
    if (!store || typeof store.setItem !== 'function') return;
    try {
      store.setItem(storageKey, String(tier));
      persistedTier = tier;
    } catch {
      // ignore storage errors
    }
  }

  function clearPersistedTier() {
    persistedTier = null;
    if (!store || typeof store.removeItem !== 'function') return;
    try {
      store.removeItem(storageKey);
    } catch {
      // ignore storage errors
    }
  }

  let persistedTier = readPersistedTier();
  let activeTier = persistedTier || VIDEO_TIERS.WEBCODECS_HW;
  let tierPersistedConfirmed = false;
  let destroyed = false;
  let generation = 0;

  // Shared stream/parameter-set state
  let waitingForIdr = true;
  let lastAcceptedSeq = null;
  let cachedVps = null;
  let cachedSps = null;
  let cachedPps = null;
  let lastCodec = 'h264';
  let lastWidth = 0;
  let lastHeight = 0;
  let lastPresetIdx = -1;
  let codecString = '';
  let activeMode = `tier${activeTier}`;
  let lastError = '';
  let lastDemotionReason = '';
  let lastNeedIdrMs = -Infinity;
  let hevcDowngradeRequested = false;
  let hasFallbackImage = false;
  let lastOverlayDrawMs = 0;

  // Counters & watchdog state
  let framesReceived = 0;
  let framesDecoded = 0;
  let framesRendered = 0;
  let framesDroppedWaitIdr = 0;
  let framesDroppedQueue = 0;
  let decodeErrors = 0;
  let tierPacketsSinceOutput = 0;
  let tierFirstPacketNoOutputMs = null;
  let tierErrorTimestamps = [];
  let queueHighSinceMs = null;
  const demotionHistory = [];

  // WebCodecs (Tier 1 & Tier 2) state
  let decoder = null;
  let decoderConfigKey = '';
  let decoderUseAvcc = true;
  let syntheticTimestampUs = 0;
  const pendingMeta = new Map();

  // MSE (Tier 3) state
  let mediaSource = null;
  let mediaSourceUrl = null;
  let sourceBuffer = null;
  let sbUpdateEndHandler = null;
  let sbErrorHandler = null;
  let videoErrorHandler = null;
  let videoTimeUpdateHandler = null;
  let mseRvfcHandle = null;
  let mseMimeType = '';
  let mseInitConfigKey = '';
  let mseQueue = [];
  let mseInFlightItem = null;
  let mseLastAppendedMeta = null;
  let mseAppendedMediaCount = 0;
  let mseLastObservedCurrentTime = null;
  let mseSeq = 0;
  let mseBasePtsUs = null;
  let mseSyntheticPtsUs = 0;
  let mseWaitingHevcDowngrade = false;
  let mseTrimPending = false;

  // Serialized async pipeline queue
  let opChain = Promise.resolve();

  function syncElementVisibility() {
    const showVideo = activeTier === VIDEO_TIERS.MSE_FMP4;
    if (canvas?.style) {
      canvas.style.display = showVideo ? 'none' : '';
    }
    if (video?.style) {
      video.style.display = showVideo ? '' : 'none';
    }
  }

  function getDiagnostics() {
    const decodeQueueSize = decoder ? Number(decoder.decodeQueueSize || 0) : 0;
    const tierName = TIER_NAMES[activeTier] || 'unknown';
    const tierLabel = TIER_LABELS[activeTier] || `Tier ${activeTier}`;
    const summaryText = [
      `tier=T${activeTier}(${tierName})`,
      `codec=${lastCodec}${codecString ? `/${codecString}` : ''}`,
      `res=${lastWidth}x${lastHeight}`,
      `rx=${framesReceived} dec=${framesDecoded} ren=${framesRendered}`,
      `dropIdr=${framesDroppedWaitIdr} dropQ=${framesDroppedQueue} err=${decodeErrors}`,
      `q=${activeTier === 3 ? mseQueue.length : decodeQueueSize}`,
      lastDemotionReason ? `demote=${lastDemotionReason}` : '',
      lastError ? `lastErr=${lastError}` : '',
    ]
      .filter(Boolean)
      .join(' | ');

    return {
      tier: activeTier,
      tierName,
      tierLabel,
      codec: lastCodec,
      codecString,
      mode: activeMode,
      width: lastWidth,
      height: lastHeight,
      framesReceived,
      framesDecoded,
      framesRendered,
      framesDroppedWaitIdr,
      framesDroppedQueue,
      decodeErrors,
      decodeQueueSize,
      mseQueueSize: mseQueue.length,
      lastError,
      lastDemotionReason,
      demotionHistory: demotionHistory.slice(),
      persistedTier,
      hevcDowngradeRequested,
      hostId,
      waitingForIdr,
      destroyed,
      summaryText,
    };
  }

  function emitDiag() {
    if (typeof onDiag === 'function') {
      try {
        onDiag(getDiagnostics());
      } catch {
        // ignore callback errors
      }
    }
  }

  function requestIdr(reason, force = false) {
    const now = getNow();
    if (!force && now - lastNeedIdrMs < 350) return;
    lastNeedIdrMs = now;
    if (typeof onNeedIdr === 'function') {
      try {
        onNeedIdr(reason);
      } catch {
        // ignore callback errors
      }
    }
  }

  function teardownWebCodecs() {
    pendingMeta.clear();
    decoderConfigKey = '';
    if (decoder) {
      try {
        if (decoder.state !== 'closed') {
          decoder.close();
        }
      } catch {
        // ignore
      }
      decoder = null;
    }
  }

  function teardownMse() {
    mseQueue = [];
    mseInFlightItem = null;
    mseLastAppendedMeta = null;
    mseAppendedMediaCount = 0;
    mseLastObservedCurrentTime = null;
    mseInitConfigKey = '';
    mseMimeType = '';
    mseSeq = 0;
    mseBasePtsUs = null;
    mseSyntheticPtsUs = 0;
    mseWaitingHevcDowngrade = false;
    mseTrimPending = false;

    if (sourceBuffer) {
      try {
        if (typeof sourceBuffer.removeEventListener === 'function') {
          if (sbUpdateEndHandler) {
            sourceBuffer.removeEventListener('updateend', sbUpdateEndHandler);
          }
          if (sbErrorHandler) {
            sourceBuffer.removeEventListener('error', sbErrorHandler);
          }
        }
        sourceBuffer.onupdateend = null;
        sourceBuffer.onerror = null;
      } catch {
        // ignore
      }
      sourceBuffer = null;
    }
    sbUpdateEndHandler = null;
    sbErrorHandler = null;

    if (video) {
      try {
        if (mseRvfcHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
          video.cancelVideoFrameCallback(mseRvfcHandle);
        }
      } catch {
        // ignore
      }
      mseRvfcHandle = null;
      try {
        if (typeof video.removeEventListener === 'function') {
          if (videoErrorHandler) video.removeEventListener('error', videoErrorHandler);
          if (videoTimeUpdateHandler) video.removeEventListener('timeupdate', videoTimeUpdateHandler);
        } else {
          if (videoErrorHandler && video.onerror === videoErrorHandler) video.onerror = null;
          if (videoTimeUpdateHandler && video.ontimeupdate === videoTimeUpdateHandler) {
            video.ontimeupdate = null;
          }
        }
      } catch {
        // ignore
      }
    }
    videoErrorHandler = null;
    videoTimeUpdateHandler = null;

    if (mediaSource) {
      try {
        if (mediaSource.readyState === 'open' && typeof mediaSource.endOfStream === 'function') {
          mediaSource.endOfStream();
        }
      } catch {
        // ignore
      }
      mediaSource = null;
    }
    if (mediaSourceUrl && typeof msApi.revokeObjectURL === 'function') {
      try {
        msApi.revokeObjectURL(mediaSourceUrl);
      } catch {
        // ignore
      }
    }
    mediaSourceUrl = null;
    if (video) {
      try {
        if (typeof video.pause === 'function') video.pause();
        if (typeof video.removeAttribute === 'function') video.removeAttribute('src');
        if ('src' in video) video.src = '';
        if ('srcObject' in video) video.srcObject = null;
        if (typeof video.load === 'function') video.load();
      } catch {
        // ignore
      }
    }
  }

  function resetTierCounters() {
    tierPacketsSinceOutput = 0;
    tierFirstPacketNoOutputMs = null;
    tierErrorTimestamps = [];
    queueHighSinceMs = null;
    tierPersistedConfirmed = false;
    waitingForIdr = true;
    lastAcceptedSeq = null;
  }

  function drawTier4Overlay(pkt = null) {
    if (destroyed || !ctx || !canvas || hasFallbackImage) return;
    const w = Math.max(320, Math.min(1920, pkt?.width || lastWidth || canvas.width || 1280));
    const h = Math.max(180, Math.min(1080, pkt?.height || lastHeight || canvas.height || 720));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#131f33';
    ctx.fillRect(24, 24, w - 48, h - 48);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText('CampusStream · Tier 4 诊断降级模式', 48, 72);

    ctx.fillStyle = '#fbbf24';
    ctx.font = '15px system-ui, sans-serif';
    const errText = lastError || lastDemotionReason || '视频解码器已降级至诊断/快照模式';
    ctx.fillText(`原因: ${errText}`, 48, 108);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '14px ui-monospace, monospace';
    ctx.fillText(
      `Tier: T${activeTier} (${TIER_NAMES[activeTier]}) | Codec: ${String(lastCodec).toUpperCase()} (${codecString || 'n/a'}) | ${lastWidth || w}x${lastHeight || h}`,
      48,
      146
    );
    ctx.fillText(
      `统计: RX=${framesReceived}  DEC=${framesDecoded}  REN=${framesRendered}  ERR=${decodeErrors}  DROP=${framesDroppedWaitIdr + framesDroppedQueue}`,
      48,
      174
    );

    ctx.fillStyle = '#38bdf8';
    ctx.font = '14px system-ui, sans-serif';
    ctx.fillText(
      '建议: 点击「重发关键帧(IDR)」或在设置中切换为 H.264 预设 / 点击「重置解码器」重试。',
      48,
      214
    );
  }

  function demoteToNextTier(reason, errorMessage = '') {
    if (destroyed) return false;
    if (errorMessage) {
      lastError = errorMessage;
    }
    if (activeTier >= VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
      lastDemotionReason = reason;
      drawTier4Overlay();
      emitDiag();
      return false;
    }

    const fromTier = activeTier;
    const toTier = Math.min(VIDEO_TIERS.DIAGNOSTIC_FALLBACK, fromTier + 1);
    generation += 1;
    teardownWebCodecs();
    teardownMse();
    resetTierCounters();

    activeTier = toTier;
    activeMode = `tier${toTier}-${TIER_NAMES[toTier]}`;
    lastDemotionReason = reason;
    demotionHistory.push({
      from: fromTier,
      to: toTier,
      reason,
      error: lastError,
      ts: getNow(),
    });

    syncElementVisibility();

    if (toTier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
      hasFallbackImage = false;
      drawTier4Overlay();
    }

    requestIdr('tier_demotion', true);
    emitDiag();
    return true;
  }

  function recordTierError(err, reasonPrefix = 'decode_error') {
    const msg = err instanceof Error ? err.message : String(err || reasonPrefix);
    decodeErrors += 1;
    lastError = msg;
    const now = getNow();
    tierErrorTimestamps.push(now);
    const cutoff = now - ERROR_BURST_WINDOW_MS;
    while (tierErrorTimestamps.length > 0 && tierErrorTimestamps[0] < cutoff) {
      tierErrorTimestamps.shift();
    }
    if (typeof onError === 'function') {
      try {
        onError(err instanceof Error ? err : new Error(msg));
      } catch {
        // ignore
      }
    }
    if (
      activeTier < VIDEO_TIERS.DIAGNOSTIC_FALLBACK &&
      tierErrorTimestamps.length >= ERROR_BURST_THRESHOLD
    ) {
      demoteToNextTier('decode_error_burst', msg);
      return true;
    }
    emitDiag();
    return false;
  }

  function checkWatchdogs() {
    if (destroyed || activeTier >= VIDEO_TIERS.DIAGNOSTIC_FALLBACK) return false;
    const now = getNow();

    // 0. For Tier 3 real DOM <video> without requestVideoFrameCallback, check playback progress
    if (
      activeTier === VIDEO_TIERS.MSE_FMP4 &&
      isRealDomVideoElement() &&
      typeof video?.requestVideoFrameCallback !== 'function'
    ) {
      checkMsePlaybackProgress();
    }

    // 1. Sustained decodeQueueSize > 8 for > 1s (Tier 1 & Tier 2)
    if (
      (activeTier === VIDEO_TIERS.WEBCODECS_HW || activeTier === VIDEO_TIERS.WEBCODECS_SW) &&
      decoder
    ) {
      const qSize = Number(decoder.decodeQueueSize || 0);
      if (qSize > QUEUE_HIGH_LIMIT) {
        if (queueHighSinceMs === null) {
          queueHighSinceMs = now;
        } else if (now - queueHighSinceMs > QUEUE_HIGH_DURATION_MS) {
          demoteToNextTier(
            'decode_queue_saturated',
            `WebCodecs decodeQueueSize=${qSize} sustained > ${QUEUE_HIGH_DURATION_MS}ms`
          );
          return true;
        }
      } else {
        queueHighSinceMs = null;
      }
    }

    // 2. 2.5s & >= 15 packets no-output watchdog
    if (
      tierPacketsSinceOutput >= NO_OUTPUT_MIN_PACKETS &&
      tierFirstPacketNoOutputMs !== null &&
      now - tierFirstPacketNoOutputMs >= NO_OUTPUT_WATCHDOG_MS
    ) {
      demoteToNextTier(
        'no_output_watchdog',
        `No rendered frame after ${tierPacketsSinceOutput} packets over ${Math.round(now - tierFirstPacketNoOutputMs)}ms on Tier ${activeTier}`
      );
      return true;
    }

    return false;
  }

  function onTierFrameOutput(meta, width, height) {
    const w = Math.max(1, Number(width) || lastWidth || 1280);
    const h = Math.max(1, Number(height) || lastHeight || 720);
    lastWidth = w;
    lastHeight = h;
    framesDecoded += 1;
    framesRendered += 1;
    tierPacketsSinceOutput = 0;
    tierFirstPacketNoOutputMs = null;
    queueHighSinceMs = null;

    if (!tierPersistedConfirmed && activeTier >= 1 && activeTier <= 3) {
      tierPersistedConfirmed = true;
      writePersistedTier(activeTier);
      emitDiag();
    }

    const tRenUs = nowUsBigInt();
    if (typeof onRendered === 'function') {
      try {
        onRendered({
          seq: meta ? meta.seq : 0,
          width: w,
          height: h,
          tCapUs: meta ? String(meta.tCapUs ?? '0') : '0',
          tEncUs: meta ? String(meta.tEncUs ?? '0') : '0',
          tSendUs: meta ? String(meta.tSendUs ?? '0') : '0',
          tRecvUs: meta ? String(meta.tRecvUs ?? tRenUs) : String(tRenUs),
          tDecUs: String(tRenUs),
          tRenUs: String(tRenUs),
          codecString,
          mode: activeMode,
          tier: activeTier,
          framesRendered,
          decodeErrors,
          decodeQueueSize: decoder ? Number(decoder.decodeQueueSize || 0) : mseQueue.length,
        });
      } catch {
        // ignore
      }
    }
  }

  // ---- Tier 1 & Tier 2: Main-thread WebCodecs VideoDecoder ----

  function createWebCodecsDecoder(gen) {
    const VideoDecoderCtor = wcApi.VideoDecoder;
    if (!VideoDecoderCtor) {
      throw new Error('VideoDecoder API unavailable');
    }
    return new VideoDecoderCtor({
      output(frame) {
        try {
          if (destroyed || gen !== generation) return;
          const w = frame.displayWidth || frame.codedWidth || lastWidth || 1280;
          const h = frame.displayHeight || frame.codedHeight || lastHeight || 720;
          if (canvas && ctx) {
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            ctx.drawImage(frame, 0, 0, w, h);
          }
          const ts = frame.timestamp;
          const meta = pendingMeta.get(ts) || null;
          if (meta) pendingMeta.delete(ts);
          if (pendingMeta.size > 64) {
            const firstKey = pendingMeta.keys().next().value;
            pendingMeta.delete(firstKey);
          }
          onTierFrameOutput(meta, w, h);
        } finally {
          try {
            frame.close();
          } catch {
            // ignore
          }
        }
      },
      error(err) {
        if (destroyed || gen !== generation) return;
        decoderConfigKey = '';
        waitingForIdr = true;
        pendingMeta.clear();
        const demoted = recordTierError(err, 'webcodecs_decoder_error');
        if (!demoted && !destroyed && gen === generation) {
          teardownWebCodecs();
          requestIdr('decoder_error', true);
        }
      },
    });
  }

  async function selectWebCodecsConfigForTier(tier, codec, vps, sps, pps) {
    const VideoDecoderCtor = wcApi.VideoDecoder;
    if (!wcApi.isSecureContext || !VideoDecoderCtor || !wcApi.EncodedVideoChunk) {
      return null;
    }

    const isHevc = normalizeCodec(codec) === 'hevc';
    let desc = null;
    try {
      if (isHevc && vps && sps && pps && sps.length >= 15) {
        desc = buildHvcC(vps, sps, pps);
      } else if (!isHevc && sps && pps && sps.length >= 4) {
        desc = buildAvcC(sps, pps);
      }
    } catch {
      desc = null;
    }

    const avccCandidates = buildCodecCandidates(codec, sps, true);
    const annexBCandidates = buildCodecCandidates(codec, sps, false);

    if (tier === VIDEO_TIERS.WEBCODECS_HW) {
      // Tier 1: prefer-hardware, try AVCC/HVCC with extracted description first, then Annex-B
      if (desc) {
        for (const cs of avccCandidates) {
          try {
            const res = await VideoDecoderCtor.isConfigSupported({
              codec: cs,
              description: desc,
              optimizeForLatency: true,
              hardwareAcceleration: 'prefer-hardware',
            });
            if (res?.supported) {
              return {
                config: res.config || {
                  codec: cs,
                  description: desc,
                  optimizeForLatency: true,
                  hardwareAcceleration: 'prefer-hardware',
                },
                codecString: cs,
                useAvcc: true,
                mode: 'tier1-webcodecs-hw-avcc',
              };
            }
          } catch {
            // try next candidate
          }
        }
      }
      for (const cs of annexBCandidates) {
        try {
          const res = await VideoDecoderCtor.isConfigSupported({
            codec: cs,
            optimizeForLatency: true,
            hardwareAcceleration: 'prefer-hardware',
          });
          if (res?.supported) {
            return {
              config: res.config || {
                codec: cs,
                optimizeForLatency: true,
                hardwareAcceleration: 'prefer-hardware',
              },
              codecString: cs,
              useAvcc: false,
              mode: 'tier1-webcodecs-hw-annexb',
            };
          }
        } catch {
          // try next candidate
        }
      }
      return null;
    }

    // Tier 2: prefer-software -> no-preference, trying both AVCC and Annex-B
    const hwModes = ['prefer-software', 'no-preference'];
    for (const hw of hwModes) {
      if (desc) {
        for (const cs of avccCandidates) {
          try {
            const res = await VideoDecoderCtor.isConfigSupported({
              codec: cs,
              description: desc,
              optimizeForLatency: true,
              hardwareAcceleration: hw,
            });
            if (res?.supported) {
              return {
                config: res.config || {
                  codec: cs,
                  description: desc,
                  optimizeForLatency: true,
                  hardwareAcceleration: hw,
                },
                codecString: cs,
                useAvcc: true,
                mode: `tier2-webcodecs-${hw}-avcc`,
              };
            }
          } catch {
            // try next
          }
        }
      }
      for (const cs of annexBCandidates) {
        try {
          const res = await VideoDecoderCtor.isConfigSupported({
            codec: cs,
            optimizeForLatency: true,
            hardwareAcceleration: hw,
          });
          if (res?.supported) {
            return {
              config: res.config || {
                codec: cs,
                optimizeForLatency: true,
                hardwareAcceleration: hw,
              },
              codecString: cs,
              useAvcc: false,
              mode: `tier2-webcodecs-${hw}-annexb`,
            };
          }
        } catch {
          // try next
        }
      }
    }
    return null;
  }

  async function processWebCodecsPacket(pkt, payload, nals, nalInfo, isKey, tRecvUs, gen) {
    if (destroyed || gen !== generation) return;

    const currentTier = activeTier;
    const isHevc = nalInfo.isHevc;

    // Fast fail if WebCodecs API itself is unavailable or insecure context
    if (!wcApi.isSecureContext || !wcApi.VideoDecoder || !wcApi.EncodedVideoChunk) {
      const msg = !wcApi.isSecureContext
        ? 'WebCodecs requires HTTPS / secure context'
        : 'WebCodecs VideoDecoder unavailable';
      const demoted = demoteToNextTier(
        currentTier === 1 ? 'webcodecs_hw_unavailable' : 'webcodecs_sw_unavailable',
        msg
      );
      if (demoted && isKey) {
        await processPacketInternal(pkt, payload, nals, nalInfo, isKey, tRecvUs, generation);
      }
      return;
    }

    if (waitingForIdr && !isKey) {
      framesDroppedWaitIdr += 1;
      requestIdr('waiting_idr');
      return;
    }

    const desiredKey = `${nalInfo.codec}|${pkt.width || 0}x${pkt.height || 0}|${bytesToHex(cachedVps)}|${bytesToHex(cachedSps)}|${bytesToHex(cachedPps)}`;

    if (!decoder || decoder.state === 'closed' || desiredKey !== decoderConfigKey || decoder.state !== 'configured') {
      if (!isKey) {
        waitingForIdr = true;
        framesDroppedWaitIdr += 1;
        requestIdr('reconfigure_needs_idr');
        return;
      }
      if (!cachedSps || !cachedPps || (isHevc && !cachedVps)) {
        waitingForIdr = true;
        framesDroppedWaitIdr += 1;
        requestIdr('missing_parameter_sets');
        return;
      }

      const chosen = await selectWebCodecsConfigForTier(
        currentTier,
        nalInfo.codec,
        cachedVps,
        cachedSps,
        cachedPps
      );
      if (destroyed || gen !== generation) return;

      if (!chosen) {
        const demoted = demoteToNextTier(
          currentTier === 1 ? 'webcodecs_hw_unsupported' : 'webcodecs_sw_unsupported',
          `Tier ${currentTier} WebCodecs unsupported for ${nalInfo.codec}`
        );
        if (demoted) {
          await processPacketInternal(pkt, payload, nals, nalInfo, isKey, tRecvUs, generation);
        }
        return;
      }

      try {
        if (!decoder || decoder.state === 'closed') {
          decoder = createWebCodecsDecoder(gen);
        } else if (decoder.state === 'configured') {
          try {
            decoder.reset();
          } catch {
            teardownWebCodecs();
            decoder = createWebCodecsDecoder(gen);
          }
        }
        decoder.configure(chosen.config);
      } catch (err) {
        const demoted = demoteToNextTier(
          currentTier === 1 ? 'webcodecs_hw_configure_error' : 'webcodecs_sw_configure_error',
          err instanceof Error ? err.message : String(err)
        );
        if (demoted) {
          await processPacketInternal(pkt, payload, nals, nalInfo, isKey, tRecvUs, generation);
        }
        return;
      }

      decoderUseAvcc = chosen.useAvcc;
      decoderConfigKey = desiredKey;
      codecString = chosen.codecString;
      activeMode = chosen.mode;
      waitingForIdr = false;
      emitDiag();
    } else if (isKey && waitingForIdr) {
      waitingForIdr = false;
    }

    // Check sustained queue saturation watchdog
    if (checkWatchdogs()) return;

    // Prevent runaway OOM if decoder is totally frozen (> 24 queued deltas) before 1s elapses
    if (decoder && Number(decoder.decodeQueueSize || 0) > 24 && !isKey) {
      waitingForIdr = true;
      framesDroppedQueue += 1;
      requestIdr('queue_overflow', true);
      return;
    }

    let chunkBytes;
    if (decoderUseAvcc) {
      // ISO/IEC 14496-15 AVCC/HVCC samples carry VCL/SEI NALs only (no in-band VPS/SPS/PPS/AUD)
      const chunkNals = nalInfo.sampleNals.length > 0 ? nalInfo.sampleNals : nals;
      chunkBytes = annexBToLengthPrefixed(chunkNals);
    } else {
      chunkBytes = isKey
        ? ensureParameterSetsInAnnexB(payload, nals, nalInfo, {
            vps: cachedVps,
            sps: cachedSps,
            pps: cachedPps,
          })
        : payload;
    }

    const fps = Math.max(1, Number(pkt.fps || 60));
    syntheticTimestampUs += Math.max(1000, Math.round(1_000_000 / fps));
    const ts = syntheticTimestampUs;
    pendingMeta.set(ts, {
      seq: Number(pkt.seq >>> 0),
      tCapUs: pkt.tCapUs ?? 0,
      tEncUs: pkt.tEncUs ?? 0,
      tSendUs: pkt.tSendUs ?? 0,
      tRecvUs,
    });

    try {
      const ChunkCtor = wcApi.EncodedVideoChunk;
      const chunk = new ChunkCtor({
        type: isKey ? 'key' : 'delta',
        timestamp: ts,
        data: chunkBytes,
      });
      decoder.decode(chunk);
    } catch (err) {
      pendingMeta.delete(ts);
      waitingForIdr = true;
      const demoted = recordTierError(err, 'webcodecs_decode_throw');
      if (!demoted) {
        requestIdr('decode_throw', true);
      }
    }
  }

  // ---- Tier 3: MediaSource fMP4 <video> ----

  function isRealDomVideoElement() {
    return Boolean(video && 'readyState' in video);
  }

  function isVideoReadyForOutput() {
    if (!video) return false;
    return !video.error && Number(video.readyState || 0) >= 2 && Number(video.videoWidth || 0) > 0;
  }

  function checkMsePlaybackProgress() {
    if (destroyed || activeTier !== VIDEO_TIERS.MSE_FMP4 || !isRealDomVideoElement()) {
      return false;
    }
    if (!isVideoReadyForOutput()) {
      return false;
    }
    const cur = Number(video.currentTime || 0);
    if (!Number.isFinite(cur)) return false;
    if (mseLastObservedCurrentTime === null) {
      mseLastObservedCurrentTime = cur;
      if (cur > 0 && mseAppendedMediaCount > 0) {
        onTierFrameOutput(
          mseLastAppendedMeta,
          video.videoWidth || lastWidth,
          video.videoHeight || lastHeight
        );
        return true;
      }
      return false;
    }
    if (cur > mseLastObservedCurrentTime + 1e-4) {
      mseLastObservedCurrentTime = cur;
      onTierFrameOutput(
        mseLastAppendedMeta,
        video.videoWidth || lastWidth,
        video.videoHeight || lastHeight
      );
      return true;
    }
    return false;
  }

  function isH264SupportedByMse() {
    const MS = msApi.MediaSource;
    if (!MS || typeof MS.isTypeSupported !== 'function') return false;
    for (const cs of ['avc1.64002a', 'avc1.4d002a', 'avc1.42001f']) {
      try {
        if (MS.isTypeSupported(`video/mp4; codecs="${cs}"`)) return true;
      } catch {
        // ignore
      }
    }
    return false;
  }

  function pickSupportedMseMime(codec, sps) {
    const MS = msApi.MediaSource;
    if (!MS || typeof MS.isTypeSupported !== 'function') return null;
    const candidates = buildCodecCandidates(codec, sps, true);
    for (const cs of candidates) {
      const mime = `video/mp4; codecs="${cs}"`;
      try {
        if (MS.isTypeSupported(mime)) {
          return { mimeType: mime, codecString: cs };
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  function chaseMseLiveEdge() {
    if (!video) return;
    const buffered =
      video.buffered && video.buffered.length > 0
        ? video.buffered
        : sourceBuffer?.buffered && sourceBuffer.buffered.length > 0
          ? sourceBuffer.buffered
          : null;
    if (!buffered || buffered.length === 0) return;
    try {
      const bufferedEnd = buffered.end(buffered.length - 1);
      const current = Number(video.currentTime || 0);
      if (Number.isFinite(bufferedEnd) && bufferedEnd - current > MSE_LIVE_EDGE_TRIGGER_SEC) {
        const target = Math.max(0, bufferedEnd - MSE_LIVE_EDGE_TARGET_OFFSET_SEC);
        video.currentTime = target;
        if (isRealDomVideoElement()) {
          mseLastObservedCurrentTime = target;
        }
      }
    } catch {
      // ignore
    }
    try {
      if (video.paused && typeof video.play === 'function') {
        Promise.resolve(video.play()).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  function maybeTrimMseBuffer() {
    if (!sourceBuffer || sourceBuffer.updating || mseTrimPending) return false;
    const buffered = sourceBuffer.buffered;
    if (!buffered || buffered.length === 0) return false;
    try {
      const start = buffered.start(0);
      const end = buffered.end(buffered.length - 1);
      if (Number.isFinite(start) && Number.isFinite(end) && end - start > MSE_TRIM_TRIGGER_SEC) {
        const trimEnd = Math.max(start, end - MSE_TRIM_KEEP_SEC);
        if (trimEnd > start + 0.05 && typeof sourceBuffer.remove === 'function') {
          mseTrimPending = true;
          sourceBuffer.remove(start, trimEnd);
          return true;
        }
      }
    } catch {
      mseTrimPending = false;
    }
    return false;
  }

  function flushMseQueue(gen) {
    if (destroyed || gen !== generation) return;
    if (!mediaSource || mediaSource.readyState !== 'open' || !sourceBuffer || sourceBuffer.updating) {
      return;
    }
    if (maybeTrimMseBuffer()) {
      return;
    }
    if (mseQueue.length === 0) return;

    const item = mseQueue.shift();
    mseInFlightItem = item;
    try {
      sourceBuffer.appendBuffer(item.data);
    } catch (err) {
      mseInFlightItem = null;
      const isQuota = err?.name === 'QuotaExceededError';
      if (isQuota && sourceBuffer.buffered && sourceBuffer.buffered.length > 0) {
        try {
          const start = sourceBuffer.buffered.start(0);
          const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
          const trimEnd = Math.max(start, end - 0.5);
          if (trimEnd > start && !sourceBuffer.updating) {
            mseTrimPending = true;
            sourceBuffer.remove(start, trimEnd);
            waitingForIdr = true;
            mseQueue = mseQueue.filter((q) => q.kind === 'init');
            requestIdr('mse_quota_trim', true);
            return;
          }
        } catch {
          mseTrimPending = false;
        }
      }
      waitingForIdr = true;
      recordTierError(err, 'mse_append_error');
    }
  }

  function initMseSession(mimeType, gen) {
    teardownMse();
    const MS = msApi.MediaSource;
    if (!MS || !video) {
      return false;
    }

    const ms = new MS();
    mediaSource = ms;
    mseMimeType = mimeType;

    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    syncElementVisibility();

    const handleVideoError = () => {
      if (destroyed || gen !== generation || activeTier !== VIDEO_TIERS.MSE_FMP4) return;
      const mediaErr = video?.error;
      const code = Number(mediaErr?.code || 0);
      const msg = mediaErr?.message || `HTMLVideoElement error (code=${code || 'unknown'})`;
      const demoted = recordTierError(new Error(msg), 'mse_video_error');
      if (demoted || destroyed || gen !== generation) return;
      if (code === 4) {
        demoteToNextTier('mse_video_error', msg);
        return;
      }
      waitingForIdr = true;
      mseInitConfigKey = '';
      requestIdr('mse_video_error', true);
    };
    videoErrorHandler = handleVideoError;

    const handleVideoTimeUpdate = () => {
      if (destroyed || gen !== generation || activeTier !== VIDEO_TIERS.MSE_FMP4) return;
      checkMsePlaybackProgress();
    };

    if (typeof video.addEventListener === 'function') {
      video.addEventListener('error', handleVideoError);
      if (isRealDomVideoElement() && typeof video.requestVideoFrameCallback !== 'function') {
        videoTimeUpdateHandler = handleVideoTimeUpdate;
        video.addEventListener('timeupdate', handleVideoTimeUpdate);
      }
    } else {
      video.onerror = handleVideoError;
      if (isRealDomVideoElement() && typeof video.requestVideoFrameCallback !== 'function') {
        videoTimeUpdateHandler = handleVideoTimeUpdate;
        video.ontimeupdate = handleVideoTimeUpdate;
      }
    }

    const scheduleMseRvfc = () => {
      if (
        destroyed ||
        gen !== generation ||
        activeTier !== VIDEO_TIERS.MSE_FMP4 ||
        !video ||
        !isRealDomVideoElement() ||
        typeof video.requestVideoFrameCallback !== 'function'
      ) {
        return;
      }
      try {
        mseRvfcHandle = video.requestVideoFrameCallback(() => {
          mseRvfcHandle = null;
          if (destroyed || gen !== generation || activeTier !== VIDEO_TIERS.MSE_FMP4) return;
          if (isVideoReadyForOutput()) {
            mseLastObservedCurrentTime = Number(video.currentTime || 0);
            onTierFrameOutput(
              mseLastAppendedMeta,
              video.videoWidth || lastWidth,
              video.videoHeight || lastHeight
            );
          }
          scheduleMseRvfc();
        });
      } catch {
        mseRvfcHandle = null;
      }
    };
    scheduleMseRvfc();

    const handleSourceOpen = () => {
      if (destroyed || gen !== generation || mediaSource !== ms) return;
      try {
        const sb = ms.addSourceBuffer(mimeType);
        try {
          sb.mode = 'segments';
        } catch {
          // ignore if mode is read-only
        }
        sourceBuffer = sb;

        const handleUpdateEnd = () => {
          if (destroyed || gen !== generation || sourceBuffer !== sb) return;
          if (mseTrimPending) {
            mseTrimPending = false;
            flushMseQueue(gen);
            return;
          }
          const completed = mseInFlightItem;
          mseInFlightItem = null;
          if (completed && completed.kind === 'media') {
            mseAppendedMediaCount += 1;
            mseLastAppendedMeta = completed.meta;
            // Credit immediately ONLY for lightweight mocks without DOM `readyState`.
            // Real DOM <video> elements credit via rVFC or timeupdate/watchdog once readyState >= 2 & videoWidth > 0 & !error.
            if (!isRealDomVideoElement()) {
              onTierFrameOutput(
                completed.meta,
                completed.width || video.videoWidth || lastWidth,
                completed.height || video.videoHeight || lastHeight
              );
            }
          }
          chaseMseLiveEdge();
          flushMseQueue(gen);
        };

        const handleSbError = (ev) => {
          if (destroyed || gen !== generation || sourceBuffer !== sb) return;
          mseInFlightItem = null;
          mseTrimPending = false;
          waitingForIdr = true;
          const err = ev?.error || new Error('MSE SourceBuffer error');
          const demoted = recordTierError(err, 'mse_sourcebuffer_error');
          if (!demoted) {
            requestIdr('mse_error', true);
          }
        };

        sbUpdateEndHandler = handleUpdateEnd;
        sbErrorHandler = handleSbError;

        if (typeof sb.addEventListener === 'function') {
          sb.addEventListener('updateend', handleUpdateEnd);
          sb.addEventListener('error', handleSbError);
        } else {
          sb.onupdateend = handleUpdateEnd;
          sb.onerror = handleSbError;
        }

        flushMseQueue(gen);
      } catch (err) {
        demoteToNextTier(
          'mse_add_source_buffer_failed',
          err instanceof Error ? err.message : String(err)
        );
      }
    };

    if (typeof ms.addEventListener === 'function') {
      ms.addEventListener('sourceopen', handleSourceOpen, { once: true });
    } else {
      ms.onsourceopen = handleSourceOpen;
    }

    if (typeof msApi.createObjectURL === 'function') {
      mediaSourceUrl = msApi.createObjectURL(ms);
      video.src = mediaSourceUrl;
    } else {
      video.srcObject = ms;
    }

    // If fake/synchronous MediaSource is already open, attach SourceBuffer immediately
    if (ms.readyState === 'open' && !sourceBuffer) {
      handleSourceOpen();
    }

    return true;
  }

  function processMsePacket(pkt, payload, nals, nalInfo, isKey, tRecvUs, gen) {
    if (destroyed || gen !== generation) return;

    if (!msApi.MediaSource || !video) {
      demoteToNextTier(
        'mse_unavailable',
        !msApi.MediaSource ? 'MediaSource API unavailable' : 'Video element unavailable'
      );
      return;
    }

    const isHevc = nalInfo.isHevc;

    // Check MSE codec support before creating/reconfiguring session
    const supported = pickSupportedMseMime(nalInfo.codec, cachedSps);
    if (!supported) {
      if (isHevc) {
        if (!hevcDowngradeRequested) {
          hevcDowngradeRequested = true;
          lastError = 'MSE does not support HEVC; requesting H.264 downgrade';
          if (typeof onCodecUnsupported === 'function') {
            try {
              onCodecUnsupported('hevc');
            } catch {
              // ignore
            }
          }
          emitDiag();
        }
        if (isH264SupportedByMse()) {
          mseWaitingHevcDowngrade = true;
          waitingForIdr = true;
          return;
        }
      }
      demoteToNextTier(
        'mse_codec_unsupported',
        `MSE MediaSource.isTypeSupported rejected ${nalInfo.codec}`
      );
      return;
    }

    if (mseWaitingHevcDowngrade && !isHevc) {
      mseWaitingHevcDowngrade = false;
    }

    if (waitingForIdr && !isKey) {
      framesDroppedWaitIdr += 1;
      requestIdr('mse_waiting_idr');
      return;
    }

    const width = Math.max(16, Number(pkt.width || lastWidth || 1280));
    const height = Math.max(16, Number(pkt.height || lastHeight || 720));
    const desiredKey = `${nalInfo.codec}|${width}x${height}|${bytesToHex(cachedVps)}|${bytesToHex(cachedSps)}|${bytesToHex(cachedPps)}`;

    // Enforce drop-to-IDR when append queue would exceed 3 media segments
    let queuedMediaCount = 0;
    for (let i = 0; i < mseQueue.length; i += 1) {
      if (mseQueue[i].kind === 'media') queuedMediaCount += 1;
    }
    if (queuedMediaCount >= MSE_MAX_QUEUE_DEPTH) {
      const keptInit = mseQueue.filter((item) => item.kind === 'init');
      const droppedCount = mseQueue.length - keptInit.length;
      mseQueue = keptInit;
      framesDroppedQueue += Math.max(1, droppedCount);
      if (!isKey) {
        waitingForIdr = true;
        requestIdr('mse_queue_overflow', true);
        return;
      }
    }

    if (!mediaSource || desiredKey !== mseInitConfigKey || supported.mimeType !== mseMimeType) {
      if (!isKey) {
        waitingForIdr = true;
        framesDroppedWaitIdr += 1;
        requestIdr('mse_reconfigure_needs_idr');
        return;
      }
      if (!cachedSps || !cachedPps || (isHevc && !cachedVps)) {
        waitingForIdr = true;
        framesDroppedWaitIdr += 1;
        requestIdr('mse_missing_parameter_sets');
        return;
      }

      let initSegment;
      try {
        const cfg = extractCodecConfig({
          codec: nalInfo.codec,
          vps: cachedVps,
          sps: cachedSps,
          pps: cachedPps,
        });
        const fps = Math.max(1, Number(pkt.fps || 60));
        initSegment = buildInitSegment({
          codec: nalInfo.codec,
          width,
          height,
          vps: cfg.vpsList,
          sps: cfg.spsList,
          pps: cfg.ppsList,
          timescale: FMP4_TIMESCALE,
          defaultSampleDuration: Math.max(1, Math.round(FMP4_TIMESCALE / fps)),
        });
      } catch (err) {
        demoteToNextTier(
          'mse_init_mux_error',
          err instanceof Error ? err.message : String(err)
        );
        return;
      }

      const needNewSession = !mediaSource || supported.mimeType !== mseMimeType;
      if (needNewSession) {
        if (!initMseSession(supported.mimeType, gen)) {
          demoteToNextTier('mse_session_init_failed', 'Failed to initialize MediaSource');
          return;
        }
      }

      mseInitConfigKey = desiredKey;
      codecString = supported.codecString;
      activeMode = 'tier3-mse-fmp4';
      waitingForIdr = false;
      mseQueue.push({ kind: 'init', data: initSegment });
      emitDiag();
    } else if (isKey && waitingForIdr) {
      waitingForIdr = false;
    }

    const fps = Math.max(1, Number(pkt.fps || 60));
    const durationUs = Math.max(1000, Math.round(1_000_000 / fps));

    let ptsUs;
    const rawCap = pkt.tCapUs !== undefined && pkt.tCapUs !== null ? Number(pkt.tCapUs) : NaN;
    if (Number.isFinite(rawCap) && rawCap > 0) {
      if (mseBasePtsUs === null) {
        mseBasePtsUs = rawCap;
        mseSyntheticPtsUs = 0;
        ptsUs = 0;
      } else {
        const delta = rawCap - mseBasePtsUs;
        if (delta <= mseSyntheticPtsUs || delta - mseSyntheticPtsUs > 2_000_000) {
          // Backwards jump or large clock discontinuity: keep PTS strictly monotonic and re-anchor
          ptsUs = mseSyntheticPtsUs + durationUs;
          mseSyntheticPtsUs = ptsUs;
          mseBasePtsUs = rawCap - ptsUs;
        } else {
          ptsUs = delta;
          mseSyntheticPtsUs = ptsUs;
        }
      }
    } else {
      ptsUs = mseSyntheticPtsUs;
      mseSyntheticPtsUs += durationUs;
    }

    mseSeq += 1;
    let mediaSegment;
    try {
      mediaSegment = buildMediaSegment({
        seq: mseSeq,
        ptsUs,
        durationUs,
        isKeyframe: isKey,
        annexBFrame: payload,
        codec: nalInfo.codec,
        timescale: FMP4_TIMESCALE,
      });
    } catch (err) {
      recordTierError(err, 'mse_media_mux_error');
      return;
    }

    mseQueue.push({
      kind: 'media',
      data: mediaSegment,
      width,
      height,
      meta: {
        seq: Number(pkt.seq >>> 0),
        tCapUs: pkt.tCapUs ?? 0,
        tEncUs: pkt.tEncUs ?? 0,
        tSendUs: pkt.tSendUs ?? 0,
        tRecvUs,
      },
    });

    flushMseQueue(gen);
  }

  // ---- Tier 4: Diagnostic Overlay & Fallback JPEG ----

  function processTier4Packet(pkt) {
    const now = getNow();
    if (!hasFallbackImage && (now - lastOverlayDrawMs >= 250 || pkt.isKeyframe)) {
      lastOverlayDrawMs = now;
      drawTier4Overlay(pkt);
    }
  }

  function pushFallbackJpeg(input, meta = null) {
    if (destroyed || !input) return;

    let srcUrl = '';
    let revokeAfter = false;
    let hintWidth = Number(meta?.width || 0);
    let hintHeight = Number(meta?.height || 0);

    if (typeof input === 'string') {
      srcUrl =
        input.startsWith('data:') || input.startsWith('blob:')
          ? input
          : `data:image/jpeg;base64,${input}`;
    } else if (typeof Blob !== 'undefined' && input instanceof Blob) {
      if (typeof msApi.createObjectURL === 'function') {
        srcUrl = msApi.createObjectURL(input);
        revokeAfter = true;
      }
    } else if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
      const b64 = bytesToBase64(input);
      if (b64) srcUrl = `data:image/jpeg;base64,${b64}`;
    } else if (typeof input === 'object') {
      hintWidth = Number(input.width || hintWidth || 0);
      hintHeight = Number(input.height || hintHeight || 0);
      if (typeof input.dataUrl === 'string' && input.dataUrl) {
        srcUrl = input.dataUrl;
      } else if (typeof input.dataBase64 === 'string' && input.dataBase64) {
        const mime =
          String(input.format || 'jpeg')
            .toLowerCase()
            .replace(/[^a-z0-9+.-]/g, '') || 'jpeg';
        srcUrl = `data:image/${mime};base64,${input.dataBase64}`;
      } else if (input.bytes) {
        const b64 = bytesToBase64(input.bytes);
        if (b64) srcUrl = `data:image/jpeg;base64,${b64}`;
      } else if (input.blob && typeof msApi.createObjectURL === 'function') {
        srcUrl = msApi.createObjectURL(input.blob);
        revokeAfter = true;
      }
    }

    if (!srcUrl) return;

    // Ensure canvas is visible when rendering fallback JPEG snapshots
    if (canvas?.style) canvas.style.display = '';
    if (video?.style && activeTier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
      video.style.display = 'none';
    }

    const img =
      typeof imageFactory === 'function'
        ? imageFactory()
        : typeof globalThis.Image !== 'undefined'
          ? new globalThis.Image()
          : null;

    if (!img) {
      // Headless environment without Image constructor
      hasFallbackImage = true;
      emitDiag();
      return;
    }

    const cleanupUrl = () => {
      if (revokeAfter && typeof msApi.revokeObjectURL === 'function') {
        try {
          msApi.revokeObjectURL(srcUrl);
        } catch {
          // ignore
        }
      }
    };

    img.onload = () => {
      cleanupUrl();
      if (destroyed || !ctx || !canvas) return;
      const w = Math.max(1, hintWidth || img.naturalWidth || img.width || lastWidth || canvas.width || 1280);
      const h = Math.max(1, hintHeight || img.naturalHeight || img.height || lastHeight || canvas.height || 720);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(img, 0, 0, w, h);
      hasFallbackImage = true;
      activeMode = 'tier4-fallback-jpeg';
      codecString = 'jpeg-fallback';
      onTierFrameOutput({ seq: framesRendered + 1 }, w, h);
    };

    img.onerror = () => {
      cleanupUrl();
      if (destroyed) return;
      decodeErrors += 1;
      lastError = 'Fallback JPEG image decode failed';
      drawTier4Overlay();
      emitDiag();
    };

    img.src = srcUrl;
  }

  // ---- Main Packet Dispatch ----

  async function processPacketInternal(pkt, payload, nals, nalInfo, isKey, tRecvUs, gen) {
    if (destroyed || gen !== generation) return;
    if (tierFirstPacketNoOutputMs === null) {
      tierFirstPacketNoOutputMs = getNow();
    }
    if (tierPacketsSinceOutput === 0) {
      tierPacketsSinceOutput = 1;
    }

    if (activeTier === VIDEO_TIERS.WEBCODECS_HW || activeTier === VIDEO_TIERS.WEBCODECS_SW) {
      await processWebCodecsPacket(pkt, payload, nals, nalInfo, isKey, tRecvUs, gen);
      return;
    }
    if (activeTier === VIDEO_TIERS.MSE_FMP4) {
      processMsePacket(pkt, payload, nals, nalInfo, isKey, tRecvUs, gen);
      return;
    }
    processTier4Packet(pkt);
  }

  function pushPacket(pkt, explicitRecvUs = null) {
    if (destroyed || !pkt) return Promise.resolve();

    const payload = toUint8Array(pkt.payload);
    if (payload.byteLength === 0) return Promise.resolve();

    const tRecvUs = explicitRecvUs ?? pkt.tRecvUs ?? nowUsBigInt();
    const codec = normalizeCodec(pkt.codec || lastCodec || 'h264');
    const width = Number(pkt.width || 0);
    const height = Number(pkt.height || 0);
    const presetIdx = Number(pkt.presetIdx ?? -1);

    const paramsChanged =
      (lastCodec !== '' && codec !== lastCodec) ||
      (lastWidth > 0 && width > 0 && width !== lastWidth) ||
      (lastHeight > 0 && height > 0 && height !== lastHeight) ||
      (lastPresetIdx >= 0 && presetIdx >= 0 && presetIdx !== lastPresetIdx);

    const nals = parseAnnexBNals(payload);
    const nalInfo = classifyAnnexBNals(nals, codec);
    const isKey = Boolean(pkt.isKeyframe) || nalInfo.hasIdr;

    if (nalInfo.vps && !bytesEqual(nalInfo.vps, cachedVps)) {
      cachedVps = new Uint8Array(nalInfo.vps);
    }
    if (nalInfo.sps && !bytesEqual(nalInfo.sps, cachedSps)) {
      cachedSps = new Uint8Array(nalInfo.sps);
    }
    if (nalInfo.pps && !bytesEqual(nalInfo.pps, cachedPps)) {
      cachedPps = new Uint8Array(nalInfo.pps);
    }

    framesReceived += 1;
    tierPacketsSinceOutput += 1;
    if (tierFirstPacketNoOutputMs === null) {
      tierFirstPacketNoOutputMs = getNow();
    }

    if (paramsChanged) {
      lastAcceptedSeq = null;
      if (codec !== lastCodec) {
        cachedVps = nalInfo.vps ? new Uint8Array(nalInfo.vps) : null;
        cachedSps = nalInfo.sps ? new Uint8Array(nalInfo.sps) : null;
        cachedPps = nalInfo.pps ? new Uint8Array(nalInfo.pps) : null;
      }
      if (!isKey) {
        waitingForIdr = true;
        framesDroppedWaitIdr += 1;
        requestIdr('stream_params_changed');
        checkWatchdogs();
        return Promise.resolve();
      }
    }

    // Optional client-side seq-gap gate: drop delta frames after a sequence gap until next IDR
    const hasSeq =
      pkt.seq !== undefined && pkt.seq !== null && Number.isFinite(Number(pkt.seq));
    const pktSeq = hasSeq ? Number(pkt.seq) >>> 0 : null;
    if (
      activeTier < VIDEO_TIERS.DIAGNOSTIC_FALLBACK &&
      !waitingForIdr &&
      !isKey &&
      hasSeq &&
      lastAcceptedSeq !== null &&
      pktSeq !== ((lastAcceptedSeq + 1) >>> 0)
    ) {
      waitingForIdr = true;
      lastAcceptedSeq = null;
      framesDroppedWaitIdr += 1;
      requestIdr('seq_gap', true);
      checkWatchdogs();
      return Promise.resolve();
    }
    if (hasSeq && (isKey || !waitingForIdr)) {
      lastAcceptedSeq = pktSeq;
    }

    lastCodec = codec;
    if (width > 0) lastWidth = width;
    if (height > 0) lastHeight = height;
    if (presetIdx >= 0) lastPresetIdx = presetIdx;

    if (checkWatchdogs()) {
      // After demotion, if this packet is a keyframe, allow the new tier to consume it right away
      if (!isKey) return Promise.resolve();
    }

    const runGen = generation;
    const next = opChain.then(() =>
      processPacketInternal(pkt, payload, nals, nalInfo, isKey, tRecvUs, runGen)
    );
    opChain = next.catch(() => {});
    return next;
  }

  function forceTier(tier, { persist = false } = {}) {
    if (destroyed) return getDiagnostics();
    generation += 1;
    teardownWebCodecs();
    teardownMse();
    resetTierCounters();

    if (tier === null || tier === undefined || tier === 'auto' || Number(tier) === 0) {
      clearPersistedTier();
      activeTier = VIDEO_TIERS.WEBCODECS_HW;
    } else {
      const n = Math.max(1, Math.min(4, Math.round(Number(tier))));
      activeTier = n;
      if (persist && n >= 1 && n <= 3) {
        writePersistedTier(n);
      }
    }

    activeMode = `tier${activeTier}-${TIER_NAMES[activeTier]}`;
    hasFallbackImage = false;
    syncElementVisibility();

    if (activeTier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
      drawTier4Overlay();
    } else {
      requestIdr('force_tier', true);
    }
    emitDiag();
    return getDiagnostics();
  }

  function reset(options = {}) {
    if (destroyed) return;
    const clearPersisted = options === true || Boolean(options?.clearPersistedTier);
    generation += 1;
    teardownWebCodecs();
    teardownMse();
    resetTierCounters();
    cachedVps = null;
    cachedSps = null;
    cachedPps = null;
    hasFallbackImage = false;
    hevcDowngradeRequested = false;

    if (clearPersisted) {
      clearPersistedTier();
      activeTier = VIDEO_TIERS.WEBCODECS_HW;
      lastError = '';
      lastDemotionReason = '';
      demotionHistory.length = 0;
    }

    activeMode = `tier${activeTier}-${TIER_NAMES[activeTier]}`;
    syncElementVisibility();

    if (activeTier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
      drawTier4Overlay();
    } else {
      requestIdr('pipeline_reset', true);
    }
    emitDiag();
  }

  // Periodic watchdog interval (unref'd in Node so tests never hang)
  const setInt = typeof setIntervalFn === 'function' ? setIntervalFn : setInterval;
  const clearInt = typeof clearIntervalFn === 'function' ? clearIntervalFn : clearInterval;
  const watchdogTimer = setInt(() => {
    checkWatchdogs();
  }, 250);
  if (watchdogTimer && typeof watchdogTimer.unref === 'function') {
    watchdogTimer.unref();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    if (watchdogTimer) {
      try {
        clearInt(watchdogTimer);
      } catch {
        // ignore
      }
    }
    teardownWebCodecs();
    teardownMse();
  }

  syncElementVisibility();
  if (activeTier === VIDEO_TIERS.DIAGNOSTIC_FALLBACK) {
    drawTier4Overlay();
  }
  emitDiag();

  return {
    pushPacket,
    pushFallbackJpeg,
    pushFallbackFrame: pushFallbackJpeg,
    reset,
    clearPersistedTier,
    destroy,
    getDiagnostics,
    forceTier,
  };
}
