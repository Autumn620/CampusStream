import { performance } from 'node:perf_hooks';

export const CR_MAGIC = Buffer.from('CR', 'ascii');
export const CR_HEADER_BYTES = 40;
export const CR_MSG_VIDEO = 0x01;
export const CR_MSG_AUDIO = 0x02;

export const CR_FLAG_KEYFRAME = 0x01;
export const CR_FLAG_HEVC = 0x02;
export const CR_FLAG_PCM = 0x04;

export const CRCK_MAGIC = Buffer.from('CRCK', 'ascii');
export const CRCK_HEADER_BYTES = 16;
export const CRCK_FLAG_KEYFRAME = 0x01;
export const CRCK_FLAG_AUDIO = 0x02;

export const MAX_UDP_DATAGRAM_BYTES = 1400;
export const MAX_CHUNK_PAYLOAD = MAX_UDP_DATAGRAM_BYTES - CRCK_HEADER_BYTES; // 1384

export const UDP_MAGIC_HELLO = Buffer.from('CRUH', 'ascii');
export const UDP_MAGIC_ACK = Buffer.from('CRUA', 'ascii');
export const UDP_MAGIC_KEEPALIVE = Buffer.from('CRUK', 'ascii');
export const UDP_MAGIC_INPUT = Buffer.from('CRUI', 'ascii');

export const CRPC_MAGIC = Buffer.from('CRPC', 'ascii');
export const CRPC_HEADER_BYTES = 16;
export const CRPC_VERSION = 1;
export const CRPC_FRAME_RPC_RESPONSE = 1;
export const CRPC_FRAME_STATUS_EVENT = 2;
export const CRPC_FRAME_VIDEO_FRAME = 3;
export const CRPC_FRAME_AUDIO_FRAME = 4;
export const CRPC_MAX_META_BYTES = 8 * 1024 * 1024;
export const CRPC_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

export const PRESET_ID_TO_IDX = Object.freeze({
  smooth: 0,
  balanced: 1,
  ultra: 2,
  max: 3,
  custom: 255,
});

export const PRESET_IDX_TO_ID = Object.freeze({
  0: 'smooth',
  1: 'balanced',
  2: 'ultra',
  3: 'max',
  255: 'custom',
});

export function presetIdToIndex(presetId) {
  if (typeof presetId !== 'string') return 255;
  const key = presetId.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRESET_ID_TO_IDX, key)
    ? PRESET_ID_TO_IDX[key]
    : 255;
}

export function presetIndexToId(presetIdx) {
  const idx = Number(presetIdx);
  return Object.prototype.hasOwnProperty.call(PRESET_IDX_TO_ID, idx)
    ? PRESET_IDX_TO_ID[idx]
    : 'custom';
}

function toBigUint64(value, fieldName) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
      throw new RangeError(`${fieldName} out of uint64 range`);
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0) {
      throw new RangeError(`${fieldName} must be non-negative`);
    }
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  if (value === undefined || value === null) {
    return 0n;
  }
  throw new TypeError(`${fieldName} must be a non-negative bigint or number`);
}

function toPayloadBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (payload === undefined || payload === null) return Buffer.alloc(0);
  throw new TypeError('payload must be a Buffer or Uint8Array');
}

export function encodeCrVideoPacket({
  seq = 0,
  width = 0,
  height = 0,
  fps = 0,
  presetId = 'balanced',
  presetIdx,
  isKeyframe = false,
  codec = 'h264',
  tCapUs = 0n,
  tEncUs = 0n,
  tSendUs = 0n,
  payload,
}) {
  const payloadBuf = toPayloadBuffer(payload);
  const out = Buffer.allocUnsafe(CR_HEADER_BYTES + payloadBuf.length);
  const codecLower = String(codec || 'h264').toLowerCase();
  const isHevc = codecLower.includes('hevc') || codecLower.includes('265');
  const flags = (isKeyframe ? CR_FLAG_KEYFRAME : 0) | (isHevc ? CR_FLAG_HEVC : 0);
  const resolvedPresetIdx =
    presetIdx !== undefined && presetIdx !== null ? Number(presetIdx) & 0xff : presetIdToIndex(presetId);

  out[0] = CR_MAGIC[0];
  out[1] = CR_MAGIC[1];
  out[2] = CR_MSG_VIDEO;
  out[3] = flags;
  out.writeUInt32LE((Number(seq) >>> 0), 4);
  out.writeUInt16LE(Math.max(0, Math.min(65535, Number(width) | 0)), 8);
  out.writeUInt16LE(Math.max(0, Math.min(65535, Number(height) | 0)), 10);
  out.writeUInt8(Math.max(0, Math.min(255, Number(fps) | 0)), 12);
  out.writeUInt8(resolvedPresetIdx & 0xff, 13);
  out.writeUInt16LE(0, 14);
  out.writeBigUInt64LE(toBigUint64(tCapUs, 'tCapUs'), 16);
  out.writeBigUInt64LE(toBigUint64(tEncUs, 'tEncUs'), 24);
  out.writeBigUInt64LE(toBigUint64(tSendUs, 'tSendUs'), 32);

  if (payloadBuf.length > 0) {
    payloadBuf.copy(out, CR_HEADER_BYTES);
  }
  return out;
}

export function encodeCrAudioPacket({
  seq = 0,
  sampleRate = 48000,
  channels = 2,
  frameMs = 10,
  codec = 'opus',
  tCapUs = 0n,
  tEncUs,
  tSendUs = 0n,
  payload,
}) {
  const payloadBuf = toPayloadBuffer(payload);
  const out = Buffer.allocUnsafe(CR_HEADER_BYTES + payloadBuf.length);
  const codecLower = String(codec || 'opus').toLowerCase();
  const isPcm = codecLower === 'pcm' || codecLower === 's16le';
  const flags = isPcm ? CR_FLAG_PCM : 0;
  const capUs = toBigUint64(tCapUs, 'tCapUs');
  const encUs = tEncUs !== undefined && tEncUs !== null ? toBigUint64(tEncUs, 'tEncUs') : capUs;

  out[0] = CR_MAGIC[0];
  out[1] = CR_MAGIC[1];
  out[2] = CR_MSG_AUDIO;
  out[3] = flags;
  out.writeUInt32LE((Number(seq) >>> 0), 4);
  out.writeUInt16LE(Math.max(0, Math.min(65535, Number(sampleRate) | 0)), 8);
  out.writeUInt16LE(Math.max(0, Math.min(65535, Number(channels) | 0)), 10);
  out.writeUInt8(Math.max(0, Math.min(255, Number(frameMs) | 0)), 12);
  out.writeUInt8(0, 13);
  out.writeUInt16LE(0, 14);
  out.writeBigUInt64LE(capUs, 16);
  out.writeBigUInt64LE(encUs, 24);
  out.writeBigUInt64LE(toBigUint64(tSendUs, 'tSendUs'), 32);

  if (payloadBuf.length > 0) {
    payloadBuf.copy(out, CR_HEADER_BYTES);
  }
  return out;
}

export function stampCrSendTime(packetBuf, tSendUs) {
  if (!Buffer.isBuffer(packetBuf) || packetBuf.length < CR_HEADER_BYTES) {
    throw new Error('Invalid CR packet buffer');
  }
  packetBuf.writeBigUInt64LE(toBigUint64(tSendUs, 'tSendUs'), 32);
  return packetBuf;
}

export function decodeCrPacket(buf) {
  const packet = Buffer.isBuffer(buf)
    ? buf
    : buf instanceof Uint8Array
      ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
      : null;

  if (!packet || packet.length < CR_HEADER_BYTES) {
    throw new Error(`CR packet too short (${packet ? packet.length : 0} bytes)`);
  }
  if (packet[0] !== CR_MAGIC[0] || packet[1] !== CR_MAGIC[1]) {
    throw new Error('Invalid CR packet magic');
  }

  const msgType = packet[2];
  if (msgType !== CR_MSG_VIDEO && msgType !== CR_MSG_AUDIO) {
    throw new Error(`Unknown CR msgType: 0x${msgType.toString(16)}`);
  }

  const flags = packet[3];
  const seq = packet.readUInt32LE(4);
  const field8 = packet.readUInt16LE(8);
  const field10 = packet.readUInt16LE(10);
  const field12 = packet.readUInt8(12);
  const field13 = packet.readUInt8(13);
  const reserved = packet.readUInt16LE(14);
  const tCapUs = packet.readBigUInt64LE(16);
  const tEncUs = packet.readBigUInt64LE(24);
  const tSendUs = packet.readBigUInt64LE(32);
  const payload = packet.subarray(CR_HEADER_BYTES);

  if (msgType === CR_MSG_VIDEO) {
    return {
      msgType,
      kind: 'video',
      flags,
      isKeyframe: (flags & CR_FLAG_KEYFRAME) !== 0,
      codec: (flags & CR_FLAG_HEVC) !== 0 ? 'hevc' : 'h264',
      seq,
      width: field8,
      height: field10,
      fps: field12,
      presetIdx: field13,
      presetId: presetIndexToId(field13),
      reserved,
      tCapUs,
      tEncUs,
      tSendUs,
      payload,
      wireBytes: packet.length,
    };
  }

  return {
    msgType,
    kind: 'audio',
    flags,
    codec: (flags & CR_FLAG_PCM) !== 0 ? 'pcm' : 'opus',
    seq,
    sampleRate: field8,
    channels: field10,
    frameMs: field12,
    reserved,
    tCapUs,
    tEncUs,
    tSendUs,
    payload,
    wireBytes: packet.length,
  };
}

export function fragmentCrPacketForUdp(
  crPacket,
  frameId,
  {
    isKeyframe = false,
    isAudio = false,
    maxDatagramBytes = MAX_UDP_DATAGRAM_BYTES,
  } = {}
) {
  const pkt = toPayloadBuffer(crPacket);
  if (maxDatagramBytes <= CRCK_HEADER_BYTES) {
    throw new RangeError('maxDatagramBytes must exceed CRCK header size (16 bytes)');
  }
  if (pkt.length <= maxDatagramBytes) {
    return [pkt];
  }

  const maxPayload = maxDatagramBytes - CRCK_HEADER_BYTES;
  const totalChunks = Math.ceil(pkt.length / maxPayload);
  if (totalChunks > 65535) {
    throw new RangeError(`Packet requires ${totalChunks} chunks, exceeding uint16 max 65535`);
  }

  const chunkFlags = (isKeyframe ? CRCK_FLAG_KEYFRAME : 0) | (isAudio ? CRCK_FLAG_AUDIO : 0);
  const fid = Number(frameId) >>> 0;
  const datagrams = new Array(totalChunks);

  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * maxPayload;
    const end = Math.min(pkt.length, start + maxPayload);
    const sliceLen = end - start;
    const dgram = Buffer.allocUnsafe(CRCK_HEADER_BYTES + sliceLen);

    CRCK_MAGIC.copy(dgram, 0);
    dgram.writeUInt32LE(fid, 4);
    dgram.writeUInt16LE(idx, 8);
    dgram.writeUInt16LE(totalChunks, 10);
    dgram.writeUInt16LE(sliceLen, 12);
    dgram.writeUInt16LE(chunkFlags, 14);
    pkt.copy(dgram, CRCK_HEADER_BYTES, start, end);
    datagrams[idx] = dgram;
  }

  return datagrams;
}

export function isCrckDatagram(buf) {
  return Buffer.isBuffer(buf) && buf.length >= CRCK_HEADER_BYTES && buf.subarray(0, 4).equals(CRCK_MAGIC);
}

export function isCrDatagram(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= CR_HEADER_BYTES &&
    buf[0] === CR_MAGIC[0] &&
    buf[1] === CR_MAGIC[1] &&
    (buf[2] === CR_MSG_VIDEO || buf[2] === CR_MSG_AUDIO)
  );
}

export function decodeCrckChunk(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < CRCK_HEADER_BYTES) {
    throw new Error('CRCK datagram too short');
  }
  if (!buf.subarray(0, 4).equals(CRCK_MAGIC)) {
    throw new Error('Invalid CRCK magic');
  }
  const frameId = buf.readUInt32LE(4);
  const chunkIdx = buf.readUInt16LE(8);
  const totalChunks = buf.readUInt16LE(10);
  const chunkPayloadLen = buf.readUInt16LE(12);
  const chunkFlags = buf.readUInt16LE(14);

  if (totalChunks < 1 || chunkIdx >= totalChunks) {
    throw new Error(`Invalid CRCK chunk index ${chunkIdx}/${totalChunks}`);
  }
  if (buf.length < CRCK_HEADER_BYTES + chunkPayloadLen) {
    throw new Error(`Truncated CRCK payload: expected ${chunkPayloadLen}, got ${buf.length - CRCK_HEADER_BYTES}`);
  }

  return {
    frameId,
    chunkIdx,
    totalChunks,
    chunkPayloadLen,
    chunkFlags,
    isKeyframe: (chunkFlags & CRCK_FLAG_KEYFRAME) !== 0,
    isAudio: (chunkFlags & CRCK_FLAG_AUDIO) !== 0,
    payload: buf.subarray(CRCK_HEADER_BYTES, CRCK_HEADER_BYTES + chunkPayloadLen),
  };
}

export class UdpFrameReassembler {
  constructor({
    maxInFlight = 32,
    ttlMs = 150,
    maxTotalChunks = 1024,
    maxMissingReport = 64,
    onDrop = null,
    nowFn = () => performance.now(),
  } = {}) {
    this.maxInFlight = Math.max(1, Number(maxInFlight) || 32);
    this.ttlMs = Math.max(10, Number(ttlMs) || 150);
    this.maxTotalChunks = Math.max(1, Math.min(65535, Number(maxTotalChunks) || 1024));
    this.maxMissingReport = Math.max(1, Number(maxMissingReport) || 64);
    this.onDrop = typeof onDrop === 'function' ? onDrop : null;
    this.nowFn = nowFn;
    this._pending = new Map();
    this.stats = {
      completeFrames: 0,
      unfragmentedFrames: 0,
      reassembledFrames: 0,
      duplicateChunks: 0,
      incompleteFramesDropped: 0,
      evictedByKeyframe: 0,
      expiredFrames: 0,
      capacityEvictedFrames: 0,
      malformedDatagrams: 0,
    };
  }

  _dropEntry(key, entry, reason) {
    this._pending.delete(key);
    this.stats.incompleteFramesDropped += 1;
    if (reason === 'expired') this.stats.expiredFrames += 1;
    else if (reason === 'capacity') this.stats.capacityEvictedFrames += 1;
    else if (reason === 'keyframe_evict') this.stats.evictedByKeyframe += 1;

    if (this.onDrop) {
      const missingChunks = [];
      for (let i = 0; i < entry.totalChunks && missingChunks.length < this.maxMissingReport; i += 1) {
        if (!entry.chunks[i]) missingChunks.push(i);
      }
      this.onDrop({
        peerKey: entry.peerKey,
        frameId: entry.frameId,
        isKeyframe: entry.isKeyframe,
        isAudio: entry.isAudio,
        totalChunks: entry.totalChunks,
        receivedChunks: entry.receivedCount,
        missingChunks,
        reason,
      });
    }
  }

  sweep(nowMs = this.nowFn()) {
    for (const [key, entry] of this._pending.entries()) {
      if (nowMs - entry.createdAtMs > this.ttlMs) {
        this._dropEntry(key, entry, 'expired');
      }
    }
  }

  _evictOlderVideoFrames(peerKey, thresholdCreatedAtMs) {
    for (const [key, entry] of this._pending.entries()) {
      if (entry.peerKey === peerKey && !entry.isAudio && entry.createdAtMs < thresholdCreatedAtMs) {
        this._dropEntry(key, entry, 'keyframe_evict');
      }
    }
  }

  pushDatagram(datagram, peerKey = 'default') {
    const nowMs = this.nowFn();
    this.sweep(nowMs);

    if (isCrDatagram(datagram)) {
      try {
        const packet = decodeCrPacket(datagram);
        this.stats.completeFrames += 1;
        this.stats.unfragmentedFrames += 1;
        if (packet.kind === 'video' && packet.isKeyframe) {
          this._evictOlderVideoFrames(peerKey, nowMs);
        }
        return { complete: true, rawPacket: datagram, packet, frameId: null };
      } catch {
        this.stats.malformedDatagrams += 1;
        return null;
      }
    }

    if (!isCrckDatagram(datagram)) {
      this.stats.malformedDatagrams += 1;
      return null;
    }

    let chunk;
    try {
      chunk = decodeCrckChunk(datagram);
    } catch {
      this.stats.malformedDatagrams += 1;
      return null;
    }

    if (chunk.totalChunks > this.maxTotalChunks) {
      this.stats.malformedDatagrams += 1;
      return null;
    }

    const key = `${peerKey}:${chunk.frameId}`;
    let entry = this._pending.get(key);
    if (!entry) {
      while (this._pending.size >= this.maxInFlight) {
        const oldestKey = this._pending.keys().next().value;
        const oldestEntry = this._pending.get(oldestKey);
        this._dropEntry(oldestKey, oldestEntry, 'capacity');
      }
      entry = {
        peerKey,
        frameId: chunk.frameId,
        totalChunks: chunk.totalChunks,
        isKeyframe: chunk.isKeyframe,
        isAudio: chunk.isAudio,
        chunks: new Array(chunk.totalChunks),
        receivedCount: 0,
        createdAtMs: nowMs,
      };
      this._pending.set(key, entry);
    } else if (entry.totalChunks !== chunk.totalChunks) {
      this.stats.malformedDatagrams += 1;
      return null;
    }

    if (entry.chunks[chunk.chunkIdx]) {
      this.stats.duplicateChunks += 1;
      return { complete: false, frameId: chunk.frameId };
    }

    entry.chunks[chunk.chunkIdx] = Buffer.from(chunk.payload);
    entry.receivedCount += 1;

    if (entry.receivedCount < entry.totalChunks) {
      return { complete: false, frameId: chunk.frameId };
    }

    this._pending.delete(key);
    const fullBuffer = Buffer.concat(entry.chunks);

    let packet;
    try {
      packet = decodeCrPacket(fullBuffer);
    } catch {
      this.stats.malformedDatagrams += 1;
      return null;
    }

    this.stats.completeFrames += 1;
    this.stats.reassembledFrames += 1;
    if (packet.kind === 'video' && packet.isKeyframe) {
      this._evictOlderVideoFrames(peerKey, entry.createdAtMs);
    }

    return {
      complete: true,
      rawPacket: fullBuffer,
      packet,
      frameId: chunk.frameId,
    };
  }

  clear() {
    this._pending.clear();
  }
}

export function encodeUdpHello({ token, clientNonce }) {
  const tokenBuf = Buffer.from(String(token || ''), 'utf8');
  const nonceBuf = Buffer.isBuffer(clientNonce) ? clientNonce : Buffer.from(clientNonce || '');
  if (nonceBuf.length !== 8) {
    throw new Error(`clientNonce must be 8 bytes, got ${nonceBuf.length}`);
  }
  const out = Buffer.allocUnsafe(14 + tokenBuf.length);
  UDP_MAGIC_HELLO.copy(out, 0);
  out.writeUInt16LE(tokenBuf.length, 4);
  nonceBuf.copy(out, 6);
  tokenBuf.copy(out, 14);
  return out;
}

export function decodeUdpHello(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 14) return null;
  if (!buf.subarray(0, 4).equals(UDP_MAGIC_HELLO)) return null;
  const tokenLen = buf.readUInt16LE(4);
  if (buf.length < 14 + tokenLen) return null;
  const clientNonce = Buffer.from(buf.subarray(6, 14));
  const sessionToken = buf.subarray(14, 14 + tokenLen).toString('utf8');
  return { type: 'CRUH', clientNonce, sessionToken };
}

export function encodeUdpAck({ clientNonce, hostIfIndex = 0 }) {
  const nonceBuf = Buffer.isBuffer(clientNonce) ? clientNonce : Buffer.from(clientNonce || '');
  if (nonceBuf.length !== 8) {
    throw new Error(`clientNonce must be 8 bytes, got ${nonceBuf.length}`);
  }
  const out = Buffer.allocUnsafe(16);
  UDP_MAGIC_ACK.copy(out, 0);
  nonceBuf.copy(out, 4);
  out.writeUInt32LE(Number(hostIfIndex) >>> 0, 12);
  return out;
}

export function decodeUdpAck(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (!buf.subarray(0, 4).equals(UDP_MAGIC_ACK)) return null;
  return {
    type: 'CRUA',
    clientNonce: Buffer.from(buf.subarray(4, 12)),
    hostIfIndex: buf.readUInt32LE(12),
  };
}

export function encodeUdpKeepalive({ token }) {
  const tokenBuf = Buffer.from(String(token || ''), 'utf8');
  const out = Buffer.allocUnsafe(6 + tokenBuf.length);
  UDP_MAGIC_KEEPALIVE.copy(out, 0);
  out.writeUInt16LE(tokenBuf.length, 4);
  tokenBuf.copy(out, 6);
  return out;
}

export function decodeUdpKeepalive(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6) return null;
  if (!buf.subarray(0, 4).equals(UDP_MAGIC_KEEPALIVE)) return null;
  const tokenLen = buf.readUInt16LE(4);
  if (buf.length < 6 + tokenLen) return null;
  return {
    type: 'CRUK',
    sessionToken: buf.subarray(6, 6 + tokenLen).toString('utf8'),
  };
}

export function encodeUdpInput({ token, input }) {
  const tokenBuf = Buffer.from(String(token || ''), 'utf8');
  const jsonBuf = Buffer.from(JSON.stringify(input ?? {}), 'utf8');
  const out = Buffer.allocUnsafe(8 + tokenBuf.length + jsonBuf.length);
  UDP_MAGIC_INPUT.copy(out, 0);
  out.writeUInt16LE(tokenBuf.length, 4);
  out.writeUInt16LE(jsonBuf.length, 6);
  tokenBuf.copy(out, 8);
  jsonBuf.copy(out, 8 + tokenBuf.length);
  return out;
}

export function decodeUdpInput(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (!buf.subarray(0, 4).equals(UDP_MAGIC_INPUT)) return null;
  const tokenLen = buf.readUInt16LE(4);
  const jsonLen = buf.readUInt16LE(6);
  if (buf.length < 8 + tokenLen + jsonLen) return null;
  const sessionToken = buf.subarray(8, 8 + tokenLen).toString('utf8');
  const jsonStr = buf.subarray(8 + tokenLen, 8 + tokenLen + jsonLen).toString('utf8');
  let input;
  try {
    input = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  return { type: 'CRUI', sessionToken, input };
}

export class CrpcStreamParser {
  constructor(onFrame = null) {
    this._onFrame = typeof onFrame === 'function' ? onFrame : null;
    this._buf = Buffer.alloc(0);
    this._offset = 0;
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (incoming.length === 0) return [];

    if (this._offset === this._buf.length) {
      this._buf = incoming;
      this._offset = 0;
    } else if (this._offset > 0) {
      this._buf = Buffer.concat([this._buf.subarray(this._offset), incoming]);
      this._offset = 0;
    } else {
      this._buf = Buffer.concat([this._buf, incoming]);
    }

    const frames = [];
    while (this._buf.length - this._offset >= CRPC_HEADER_BYTES) {
      const hdrOff = this._offset;
      if (
        this._buf[hdrOff] !== CRPC_MAGIC[0] ||
        this._buf[hdrOff + 1] !== CRPC_MAGIC[1] ||
        this._buf[hdrOff + 2] !== CRPC_MAGIC[2] ||
        this._buf[hdrOff + 3] !== CRPC_MAGIC[3]
      ) {
        throw new Error('Corrupt CRPC stream magic');
      }

      const version = this._buf.readUInt8(hdrOff + 4);
      if (version !== CRPC_VERSION) {
        throw new Error(`Unsupported CRPC version: ${version}`);
      }

      const frameType = this._buf.readUInt8(hdrOff + 5);
      const reserved = this._buf.readUInt16LE(hdrOff + 6);
      const metaLen = this._buf.readUInt32LE(hdrOff + 8);
      const payloadLen = this._buf.readUInt32LE(hdrOff + 12);

      if (metaLen > CRPC_MAX_META_BYTES) {
        throw new Error(`CRPC metaLen ${metaLen} exceeds max ${CRPC_MAX_META_BYTES}`);
      }
      if (payloadLen > CRPC_MAX_PAYLOAD_BYTES) {
        throw new Error(`CRPC payloadLen ${payloadLen} exceeds max ${CRPC_MAX_PAYLOAD_BYTES}`);
      }

      const totalLen = CRPC_HEADER_BYTES + metaLen + payloadLen;
      if (this._buf.length - this._offset < totalLen) {
        break;
      }

      const metaStart = hdrOff + CRPC_HEADER_BYTES;
      const payloadStart = metaStart + metaLen;
      const metaJson = this._buf.subarray(metaStart, payloadStart).toString('utf8');
      const payload =
        payloadLen > 0
          ? Buffer.from(this._buf.subarray(payloadStart, payloadStart + payloadLen))
          : Buffer.alloc(0);

      // Advance offset BEFORE JSON.parse so a corrupt metadata frame never wedges subsequent frames.
      this._offset += totalLen;
      if (this._offset === this._buf.length) {
        this._buf = Buffer.alloc(0);
        this._offset = 0;
      }

      const meta = metaLen > 0 ? JSON.parse(metaJson) : {};

      const frame = { frameType, reserved, meta, payload };
      frames.push(frame);
      if (this._onFrame) {
        this._onFrame(frame);
      }
    }

    if (this._offset === this._buf.length) {
      this._buf = Buffer.alloc(0);
      this._offset = 0;
    } else if (this._offset > 65536) {
      this._buf = Buffer.from(this._buf.subarray(this._offset));
      this._offset = 0;
    }

    return frames;
  }

  reset() {
    this._buf = Buffer.alloc(0);
    this._offset = 0;
  }
}

export function packCrpcFrame(frameType, metaObj = {}, payload = Buffer.alloc(0)) {
  const metaBuf = Buffer.from(JSON.stringify(metaObj), 'utf8');
  const payloadBuf = toPayloadBuffer(payload);
  const out = Buffer.allocUnsafe(CRPC_HEADER_BYTES + metaBuf.length + payloadBuf.length);
  CRPC_MAGIC.copy(out, 0);
  out.writeUInt8(CRPC_VERSION, 4);
  out.writeUInt8(Number(frameType) & 0xff, 5);
  out.writeUInt16LE(0, 6);
  out.writeUInt32LE(metaBuf.length >>> 0, 8);
  out.writeUInt32LE(payloadBuf.length >>> 0, 12);
  if (metaBuf.length > 0) metaBuf.copy(out, CRPC_HEADER_BYTES);
  if (payloadBuf.length > 0) payloadBuf.copy(out, CRPC_HEADER_BYTES + metaBuf.length);
  return out;
}
