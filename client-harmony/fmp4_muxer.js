// Zero-dependency pure-ES-module ISO-BMFF fMP4 live muxer for H.264 (avc1/avcC)
// and HEVC (hvc1/hvcC) over MediaSource Extensions (MSE), 90 kHz timescale.

export const FMP4_TIMESCALE = 90000;
export const KEYFRAME_SAMPLE_FLAGS = 0x02000000;
export const DELTA_SAMPLE_FLAGS = 0x01010000;

const IDENTITY_MATRIX = Uint32Array.from([
  0x00010000, 0, 0,
  0, 0x00010000, 0,
  0, 0, 0x40000000,
]);

function toUint8Array(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return new Uint8Array(input);
}

function concatBytes(arrays) {
  let total = 0;
  for (let i = 0; i < arrays.length; i += 1) {
    total += arrays[i].byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i += 1) {
    out.set(arrays[i], offset);
    offset += arrays[i].byteLength;
  }
  return out;
}

function writeFourCC(arr, offset, fourcc) {
  arr[offset] = fourcc.charCodeAt(0) & 0xff;
  arr[offset + 1] = fourcc.charCodeAt(1) & 0xff;
  arr[offset + 2] = fourcc.charCodeAt(2) & 0xff;
  arr[offset + 3] = fourcc.charCodeAt(3) & 0xff;
}

function makeBox(type, ...payloads) {
  let payloadLen = 0;
  for (let i = 0; i < payloads.length; i += 1) {
    payloadLen += payloads[i].byteLength;
  }
  const size = 8 + payloadLen;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size, false);
  writeFourCC(out, 4, type);
  let offset = 8;
  for (let i = 0; i < payloads.length; i += 1) {
    out.set(payloads[i], offset);
    offset += payloads[i].byteLength;
  }
  return out;
}

function makeFullBox(type, version, flags, ...payloads) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...payloads);
}

export function normalizeCodec(codec = 'h264') {
  const raw = String(codec || 'h264').toLowerCase();
  if (raw.includes('hevc') || raw.includes('265') || raw.startsWith('hvc') || raw.startsWith('hev')) {
    return 'hevc';
  }
  return 'h264';
}

/**
 * Splits an Annex-B byte stream (supporting 4-byte 00 00 00 01 and 3-byte 00 00 01 start codes)
 * into raw NAL unit views without start codes.
 */
export function parseAnnexBNals(bytes) {
  const arr = toUint8Array(bytes);
  const n = arr.length;
  const spans = [];
  let i = 0;
  let nalStart = -1;
  let sawStartCode = false;

  while (i < n - 2) {
    if (arr[i] === 0 && arr[i + 1] === 0) {
      let scLen = 0;
      if (arr[i + 2] === 1) {
        scLen = 3;
      } else if (i + 3 < n && arr[i + 2] === 0 && arr[i + 3] === 1) {
        scLen = 4;
      }
      if (scLen > 0) {
        sawStartCode = true;
        if (nalStart >= 0 && i > nalStart) {
          spans.push(arr.subarray(nalStart, i));
        }
        i += scLen;
        nalStart = i;
        continue;
      }
    }
    i += 1;
  }

  if (nalStart >= 0 && nalStart < n) {
    spans.push(arr.subarray(nalStart, n));
  } else if (!sawStartCode && spans.length === 0 && n > 0) {
    spans.push(arr);
  }
  return spans;
}

export function classifyAnnexBNals(nals, codec = 'h264') {
  const norm = normalizeCodec(codec);
  const isHevc = norm === 'hevc';
  const vpsList = [];
  const spsList = [];
  const ppsList = [];
  const vclNals = [];
  const sampleNals = [];
  const types = [];
  let hasIdr = false;
  let hasVcl = false;

  for (let i = 0; i < nals.length; i += 1) {
    const nal = nals[i];
    if (!nal || nal.length === 0) continue;
    const t = isHevc ? (nal[0] >> 1) & 0x3f : nal[0] & 0x1f;
    types.push(t);

    if (isHevc) {
      if (t === 32) {
        vpsList.push(nal);
      } else if (t === 33) {
        spsList.push(nal);
      } else if (t === 34) {
        ppsList.push(nal);
      } else if (t === 35) {
        // AUD - omit from hvc1 sample payload
      } else {
        sampleNals.push(nal);
        if (t >= 16 && t <= 21) {
          hasIdr = true;
          hasVcl = true;
          vclNals.push(nal);
        } else if (t <= 31) {
          hasVcl = true;
          vclNals.push(nal);
        }
      }
    } else {
      if (t === 7) {
        spsList.push(nal);
      } else if (t === 8) {
        ppsList.push(nal);
      } else if (t === 9) {
        // AUD - omit from avc1 sample payload
      } else {
        sampleNals.push(nal);
        if (t === 5) {
          hasIdr = true;
          hasVcl = true;
          vclNals.push(nal);
        } else if (t >= 1 && t <= 4) {
          hasVcl = true;
          vclNals.push(nal);
        }
      }
    }
  }

  return {
    codec: norm,
    isHevc,
    vps: vpsList.length > 0 ? vpsList[vpsList.length - 1] : null,
    sps: spsList.length > 0 ? spsList[spsList.length - 1] : null,
    pps: ppsList.length > 0 ? ppsList[ppsList.length - 1] : null,
    vpsList,
    spsList,
    ppsList,
    vclNals,
    sampleNals,
    hasIdr,
    hasVcl,
    types,
  };
}

export function removeEmulationPreventionBytes(nal) {
  const src = toUint8Array(nal);
  const out = [];
  for (let i = 0; i < src.length; i += 1) {
    if (i >= 2 && src[i] === 0x03 && src[i - 1] === 0x00 && src[i - 2] === 0x00) {
      continue;
    }
    out.push(src[i]);
  }
  return new Uint8Array(out);
}

function reverseBits32(val) {
  let out = 0;
  for (let i = 0; i < 32; i += 1) {
    out = (out << 1) | ((val >>> i) & 1);
  }
  return out >>> 0;
}

export function h264CodecStringFromSps(sps) {
  if (!sps || sps.length < 4) return 'avc1.64002a';
  const hex = (b) => b.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

export function hevcCodecStringFromSps(sps, boxPrefix = 'hvc1') {
  const prefix = boxPrefix === 'hev1' ? 'hev1' : 'hvc1';
  if (!sps || sps.length < 15) return `${prefix}.1.6.L120.90`;
  try {
    const rbsp = removeEmulationPreventionBytes(sps.subarray(2));
    if (rbsp.length < 13) return `${prefix}.1.6.L120.90`;
    const b0 = rbsp[1];
    const profileSpace = (b0 >> 6) & 0x03;
    const tierFlag = (b0 >> 5) & 0x01;
    const profileIdc = b0 & 0x1f;
    const compatBe =
      ((rbsp[2] << 24) | (rbsp[3] << 16) | (rbsp[4] << 8) | rbsp[5]) >>> 0;
    const compatHex = reverseBits32(compatBe).toString(16).toUpperCase();
    const levelIdc = rbsp[12];

    // Constraint indicator flags (rbsp[6..11]), strip trailing zero bytes
    let lastNonZero = 5;
    while (lastNonZero > 0 && rbsp[6 + lastNonZero] === 0) {
      lastNonZero -= 1;
    }
    const constraintParts = [];
    for (let i = 0; i <= lastNonZero; i += 1) {
      constraintParts.push(rbsp[6 + i].toString(16).toUpperCase());
    }
    const constraintStr = constraintParts.join('.') || '90';
    const spacePrefix = ['', 'A', 'B', 'C'][profileSpace] || '';
    const tierChar = tierFlag ? 'H' : 'L';
    return `${prefix}.${spacePrefix}${profileIdc}.${compatHex}.${tierChar}${levelIdc}.${constraintStr}`;
  } catch {
    return `${prefix}.1.6.L120.90`;
  }
}

function normalizeNalList(singleOrList) {
  if (!singleOrList) return [];
  if (Array.isArray(singleOrList)) {
    return singleOrList.filter((x) => x && x.length > 0).map(toUint8Array);
  }
  const u8 = toUint8Array(singleOrList);
  return u8.length > 0 ? [u8] : [];
}

/**
 * Builds an ISO/IEC 14496-15 AVCDecoderConfigurationRecord payload (avcC box body).
 */
export function buildAvcC(spsOrList, ppsOrList) {
  const spsList = normalizeNalList(spsOrList);
  const ppsList = normalizeNalList(ppsOrList);
  if (spsList.length === 0 || ppsList.length === 0 || spsList[0].length < 4) {
    throw new Error('buildAvcC requires valid H.264 SPS (>=4 bytes) and PPS');
  }
  const sps0 = spsList[0];
  let total = 7; // 6 header bytes + 1 pps count byte
  for (const s of spsList) total += 2 + s.length;
  for (const p of ppsList) total += 2 + p.length;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = 1; // configurationVersion
  out[1] = sps0[1]; // AVCProfileIndication
  out[2] = sps0[2]; // profile_compatibility
  out[3] = sps0[3]; // AVCLevelIndication
  out[4] = 0xff; // reserved(6)=111111 | lengthSizeMinusOne(2)=3 (4-byte lengths)
  out[5] = 0xe0 | (spsList.length & 0x1f);

  let off = 6;
  for (const s of spsList) {
    dv.setUint16(off, s.length, false);
    out.set(s, off + 2);
    off += 2 + s.length;
  }

  out[off] = ppsList.length & 0xff;
  off += 1;
  for (const p of ppsList) {
    dv.setUint16(off, p.length, false);
    out.set(p, off + 2);
    off += 2 + p.length;
  }
  return out;
}

/**
 * Builds an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord payload (hvcC box body).
 */
export function buildHvcC(vpsOrList, spsOrList, ppsOrList) {
  const vpsList = normalizeNalList(vpsOrList);
  const spsList = normalizeNalList(spsOrList);
  const ppsList = normalizeNalList(ppsOrList);
  if (
    vpsList.length === 0 ||
    spsList.length === 0 ||
    ppsList.length === 0 ||
    spsList[0].length < 15
  ) {
    throw new Error('buildHvcC requires valid HEVC VPS, SPS (>=15 bytes), and PPS');
  }

  const sps0 = spsList[0];
  const rbsp = removeEmulationPreventionBytes(sps0.subarray(2));
  if (rbsp.length < 13) {
    throw new Error('buildHvcC requires valid HEVC SPS RBSP (>=13 bytes)');
  }

  const arrays = [
    { type: 32, list: vpsList },
    { type: 33, list: spsList },
    { type: 34, list: ppsList },
  ];

  let total = 23;
  for (const arr of arrays) {
    total += 3; // array_completeness+type (1) + numNalus (2)
    for (const nal of arr.list) {
      total += 2 + nal.length;
    }
  }

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = 1; // configurationVersion
  out[1] = rbsp[1] || 0x01; // general_profile_space(2) | tier(1) | profile_idc(5)
  out.set(rbsp.subarray(2, 6), 2); // general_profile_compatibility_flags
  out.set(rbsp.subarray(6, 12), 6); // general_constraint_indicator_flags
  out[12] = rbsp[12] || 120; // general_level_idc
  dv.setUint16(13, 0xf000, false); // reserved(4) | min_spatial_segmentation_idc(12)
  out[15] = 0xfc; // reserved(6) | parallelismType(2)
  out[16] = 0xfd; // reserved(6) | chromaFormat(2)=1 (4:2:0)
  out[17] = 0xf8; // reserved(5) | bitDepthLumaMinus8(3)=0
  out[18] = 0xf8; // reserved(5) | bitDepthChromaMinus8(3)=0
  dv.setUint16(19, 0, false); // avgFrameRate
  out[21] = 0x0f; // constantFrameRate(2)=0 | numTemporalLayers(3)=1 | temporalIdNested(1)=1 | lengthSizeMinusOne(2)=3
  out[22] = arrays.length;

  let off = 23;
  for (const arr of arrays) {
    out[off] = 0x80 | (arr.type & 0x3f); // array_completeness=1
    dv.setUint16(off + 1, arr.list.length, false);
    off += 3;
    for (const nal of arr.list) {
      dv.setUint16(off, nal.length, false);
      out.set(nal, off + 2);
      off += 2 + nal.length;
    }
  }
  return out;
}

export function annexBToLengthPrefixed(nals) {
  let total = 0;
  for (let i = 0; i < nals.length; i += 1) {
    total += 4 + nals[i].byteLength;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let offset = 0;
  for (let i = 0; i < nals.length; i += 1) {
    const nal = nals[i];
    dv.setUint32(offset, nal.byteLength, false);
    out.set(nal, offset + 4);
    offset += 4 + nal.byteLength;
  }
  return out;
}

export function ensureParameterSetsInAnnexB(payloadBytes, nals, info, cache = {}) {
  const needVps = info.isHevc && !info.vps && cache.vps;
  const needSps = !info.sps && cache.sps;
  const needPps = !info.pps && cache.pps;
  if (!needVps && !needSps && !needPps) {
    return toUint8Array(payloadBytes);
  }
  const prepend = [];
  if (needVps) prepend.push(toUint8Array(cache.vps));
  if (needSps) prepend.push(toUint8Array(cache.sps));
  if (needPps) prepend.push(toUint8Array(cache.pps));
  const all = [...prepend, ...nals];
  let total = 0;
  for (let i = 0; i < all.length; i += 1) {
    total += 4 + all[i].byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < all.length; i += 1) {
    out[off] = 0;
    out[off + 1] = 0;
    out[off + 2] = 0;
    out[off + 3] = 1;
    out.set(all[i], off + 4);
    off += 4 + all[i].byteLength;
  }
  return out;
}

export function extractCodecConfig({
  codec = 'h264',
  annexBKeyframe = null,
  sps = null,
  pps = null,
  vps = null,
} = {}) {
  const norm = normalizeCodec(codec);
  const isHevc = norm === 'hevc';
  let vpsList = normalizeNalList(vps);
  let spsList = normalizeNalList(sps);
  let ppsList = normalizeNalList(pps);

  if (annexBKeyframe) {
    const nals = parseAnnexBNals(annexBKeyframe);
    const info = classifyAnnexBNals(nals, norm);
    if (info.vpsList.length > 0) vpsList = info.vpsList;
    if (info.spsList.length > 0) spsList = info.spsList;
    if (info.ppsList.length > 0) ppsList = info.ppsList;
  }

  if (isHevc) {
    if (vpsList.length === 0 || spsList.length === 0 || ppsList.length === 0) {
      throw new Error('HEVC init segment requires VPS, SPS, and PPS NAL units');
    }
    const description = buildHvcC(vpsList, spsList, ppsList);
    const codecString = hevcCodecStringFromSps(spsList[0], 'hvc1');
    const webCodecsAnnexBCodecString = hevcCodecStringFromSps(spsList[0], 'hev1');
    return {
      codec: 'hevc',
      isHevc: true,
      codecString,
      webCodecsAnnexBCodecString,
      mimeType: `video/mp4; codecs="${codecString}"`,
      description,
      vps: vpsList[0],
      sps: spsList[0],
      pps: ppsList[0],
      vpsList,
      spsList,
      ppsList,
    };
  }

  if (spsList.length === 0 || ppsList.length === 0) {
    throw new Error('H.264 init segment requires SPS and PPS NAL units');
  }
  const description = buildAvcC(spsList, ppsList);
  const codecString = h264CodecStringFromSps(spsList[0]);
  return {
    codec: 'h264',
    isHevc: false,
    codecString,
    webCodecsAnnexBCodecString: codecString,
    mimeType: `video/mp4; codecs="${codecString}"`,
    description,
    vps: null,
    sps: spsList[0],
    pps: ppsList[0],
    vpsList: [],
    spsList,
    ppsList,
  };
}

function buildFtyp(isHevc) {
  const brands = ['isom', 'iso6', 'iso2', isHevc ? 'hvc1' : 'avc1', 'mp41'];
  const body = new Uint8Array(8 + brands.length * 4);
  const dv = new DataView(body.buffer);
  writeFourCC(body, 0, 'isom');
  dv.setUint32(4, 0x00000200, false);
  for (let i = 0; i < brands.length; i += 1) {
    writeFourCC(body, 8 + i * 4, brands[i]);
  }
  return makeBox('ftyp', body);
}

function buildMvhd(timescale) {
  const body = new Uint8Array(96);
  const dv = new DataView(body.buffer);
  // creation_time (0..3), modification_time (4..7) = 0
  dv.setUint32(8, timescale >>> 0, false);
  dv.setUint32(12, 0, false); // duration = 0 for fragmented stream
  dv.setUint32(16, 0x00010000, false); // rate = 1.0
  dv.setUint16(20, 0x0100, false); // volume = 1.0
  // reserved 10 bytes (22..31)
  for (let i = 0; i < 9; i += 1) {
    dv.setUint32(32 + i * 4, IDENTITY_MATRIX[i], false);
  }
  // pre_defined 24 bytes (68..91)
  dv.setUint32(92, 2, false); // next_track_ID = 2
  return makeFullBox('mvhd', 0, 0, body);
}

function buildTkhd(width, height) {
  const body = new Uint8Array(80);
  const dv = new DataView(body.buffer);
  // creation_time (0..3), modification_time (4..7) = 0
  dv.setUint32(8, 1, false); // track_ID = 1
  // reserved (12..15), duration (16..19), reserved (20..27), layer/alt/vol/res (28..35) = 0
  for (let i = 0; i < 9; i += 1) {
    dv.setUint32(36 + i * 4, IDENTITY_MATRIX[i], false);
  }
  dv.setUint32(72, ((width & 0xffff) << 16) >>> 0, false);
  dv.setUint32(76, ((height & 0xffff) << 16) >>> 0, false);
  return makeFullBox('tkhd', 0, 0x000003, body);
}

function buildMdhd(timescale) {
  const body = new Uint8Array(20);
  const dv = new DataView(body.buffer);
  // creation_time (0..3), modification_time (4..7) = 0
  dv.setUint32(8, timescale >>> 0, false);
  dv.setUint32(12, 0, false); // duration = 0
  dv.setUint16(16, 0x55c4, false); // 'und'
  dv.setUint16(18, 0, false);
  return makeFullBox('mdhd', 0, 0, body);
}

function buildHdlr() {
  const name = new Uint8Array([
    0x56, 0x69, 0x64, 0x65, 0x6f, 0x48, 0x61, 0x6e, 0x64, 0x6c, 0x65, 0x72, 0x00,
  ]); // "VideoHandler\0"
  const body = new Uint8Array(20 + name.length);
  // pre_defined (0..3) = 0
  writeFourCC(body, 4, 'vide');
  // reserved (8..19) = 0
  body.set(name, 20);
  return makeFullBox('hdlr', 0, 0, body);
}

function buildVmhd() {
  return makeFullBox('vmhd', 0, 0x000001, new Uint8Array(8));
}

function buildDinf() {
  const url = makeFullBox('url ', 0, 0x000001);
  const entryCount = new Uint8Array(4);
  new DataView(entryCount.buffer).setUint32(0, 1, false);
  const dref = makeFullBox('dref', 0, 0, entryCount, url);
  return makeBox('dinf', dref);
}

function buildPasp() {
  const body = new Uint8Array(8);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, 1, false);
  dv.setUint32(4, 1, false);
  return makeBox('pasp', body);
}

function buildSampleEntry(isHevc, width, height, configPayload) {
  const header = new Uint8Array(78);
  const dv = new DataView(header.buffer);
  dv.setUint16(6, 1, false); // data_reference_index = 1
  dv.setUint16(24, width & 0xffff, false);
  dv.setUint16(26, height & 0xffff, false);
  dv.setUint32(28, 0x00480000, false); // horizresolution = 72 dpi
  dv.setUint32(32, 0x00480000, false); // vertresolution = 72 dpi
  dv.setUint16(40, 1, false); // frame_count = 1
  dv.setUint16(74, 0x0018, false); // depth = 24
  dv.setUint16(76, 0xffff, false); // pre_defined = -1

  const configBox = makeBox(isHevc ? 'hvcC' : 'avcC', configPayload);
  const paspBox = buildPasp();
  return makeBox(isHevc ? 'hvc1' : 'avc1', header, configBox, paspBox);
}

function buildStbl(isHevc, width, height, configPayload) {
  const entryCount = new Uint8Array(4);
  new DataView(entryCount.buffer).setUint32(0, 1, false);
  const sampleEntry = buildSampleEntry(isHevc, width, height, configPayload);
  const stsd = makeFullBox('stsd', 0, 0, entryCount, sampleEntry);
  const stts = makeFullBox('stts', 0, 0, new Uint8Array(4));
  const stsc = makeFullBox('stsc', 0, 0, new Uint8Array(4));
  const stsz = makeFullBox('stsz', 0, 0, new Uint8Array(8));
  const stco = makeFullBox('stco', 0, 0, new Uint8Array(4));
  return makeBox('stbl', stsd, stts, stsc, stsz, stco);
}

function buildMvex(defaultSampleDuration) {
  const body = new Uint8Array(20);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, 1, false); // track_ID = 1
  dv.setUint32(4, 1, false); // default_sample_description_index = 1
  dv.setUint32(8, Math.max(1, defaultSampleDuration >>> 0), false);
  dv.setUint32(12, 0, false); // default_sample_size = 0
  dv.setUint32(16, DELTA_SAMPLE_FLAGS, false); // default_sample_flags
  const trex = makeFullBox('trex', 0, 0, body);
  return makeBox('mvex', trex);
}

/**
 * Builds an ISO-BMFF initialization segment (ftyp + moov) for MSE playback.
 * Extracts SPS/PPS (H.264) or VPS/SPS/PPS (HEVC) from annexBKeyframe or explicit params.
 */
export function buildInitSegment({
  codec = 'h264',
  width = 1280,
  height = 720,
  annexBKeyframe = null,
  sps = null,
  pps = null,
  vps = null,
  timescale = FMP4_TIMESCALE,
  defaultSampleDuration = Math.round(FMP4_TIMESCALE / 60),
} = {}) {
  const cfg = extractCodecConfig({ codec, annexBKeyframe, sps, pps, vps });
  const safeW = Math.max(16, Math.min(65535, Math.round(Number(width) || 1280)));
  const safeH = Math.max(16, Math.min(65535, Math.round(Number(height) || 720)));
  const safeTs = Math.max(1, Math.round(Number(timescale) || FMP4_TIMESCALE));

  const ftyp = buildFtyp(cfg.isHevc);
  const mvhd = buildMvhd(safeTs);
  const tkhd = buildTkhd(safeW, safeH);
  const mdhd = buildMdhd(safeTs);
  const hdlr = buildHdlr();
  const vmhd = buildVmhd();
  const dinf = buildDinf();
  const stbl = buildStbl(cfg.isHevc, safeW, safeH, cfg.description);
  const minf = makeBox('minf', vmhd, dinf, stbl);
  const mdia = makeBox('mdia', mdhd, hdlr, minf);
  const trak = makeBox('trak', tkhd, mdia);
  const mvex = buildMvex(defaultSampleDuration);
  const moov = makeBox('moov', mvhd, trak, mvex);

  return concatBytes([ftyp, moov]);
}

function usToTimescaleTicksBigInt(us, timescale) {
  const tsBig = BigInt(Math.max(1, Math.round(Number(timescale) || FMP4_TIMESCALE)));
  let usBig;
  if (typeof us === 'bigint') {
    usBig = us < 0n ? 0n : us;
  } else {
    const num = Number(us);
    usBig = Number.isFinite(num) && num > 0 ? BigInt(Math.round(num)) : 0n;
  }
  return (usBig * tsBig + 500000n) / 1000000n;
}

/**
 * Builds a single-sample ISO-BMFF media segment (moof + mdat) with 90 kHz timescale,
 * default-base-is-moof tfhd, 64-bit tfdt v1, exact trun data_offset, and AVCC/HVCC mdat.
 */
export function buildMediaSegment({
  seq = 1,
  ptsUs = 0,
  durationUs = 16667,
  isKeyframe = false,
  annexBFrame,
  codec = 'h264',
  timescale = FMP4_TIMESCALE,
} = {}) {
  if (!annexBFrame) {
    throw new Error('buildMediaSegment requires annexBFrame bytes');
  }
  const norm = normalizeCodec(codec);
  const nals = parseAnnexBNals(annexBFrame);
  if (nals.length === 0) {
    throw new Error('buildMediaSegment received empty Annex-B frame');
  }
  const info = classifyAnnexBNals(nals, norm);
  const payloadNals = info.sampleNals.length > 0 ? info.sampleNals : nals;
  const sampleData = annexBToLengthPrefixed(payloadNals);
  const sampleSize = sampleData.byteLength;
  const key = Boolean(isKeyframe) || info.hasIdr;

  const safeTs = Math.max(1, Math.round(Number(timescale) || FMP4_TIMESCALE));
  const baseDecodeTime = usToTimescaleTicksBigInt(ptsUs, safeTs);
  const rawDurTicks = Number(usToTimescaleTicksBigInt(durationUs, safeTs));
  const sampleDuration = Math.max(1, Number.isFinite(rawDurTicks) ? rawDurTicks : Math.round(safeTs / 60));
  const sampleFlags = key ? KEYFRAME_SAMPLE_FLAGS : DELTA_SAMPLE_FLAGS;

  // mfhd: 16 bytes
  const mfhdBody = new Uint8Array(4);
  new DataView(mfhdBody.buffer).setUint32(0, (Number(seq) >>> 0), false);
  const mfhd = makeFullBox('mfhd', 0, 0, mfhdBody);

  // tfhd: flags = 0x020000 (default-base-is-moof), 16 bytes
  const tfhdBody = new Uint8Array(4);
  new DataView(tfhdBody.buffer).setUint32(0, 1, false); // track_ID = 1
  const tfhd = makeFullBox('tfhd', 0, 0x020000, tfhdBody);

  // tfdt v1 (64-bit baseMediaDecodeTime), 20 bytes
  const tfdtBody = new Uint8Array(8);
  new DataView(tfdtBody.buffer).setBigUint64(0, baseDecodeTime, false);
  const tfdt = makeFullBox('tfdt', 1, 0, tfdtBody);

  // trun: flags = 0x000701 (data-offset + sample-duration + sample-size + sample-flags), 32 bytes
  // Precompute exact moof size so data_offset = moofSize + 8 (mdat header size).
  const trunBody = new Uint8Array(20); // sample_count(4) + data_offset(4) + 1 sample * 12 bytes
  const trunSize = 8 + 4 + trunBody.byteLength;
  const trafSize = 8 + tfhd.byteLength + tfdt.byteLength + trunSize;
  const moofSize = 8 + mfhd.byteLength + trafSize;
  const dataOffset = moofSize + 8;

  const trunDv = new DataView(trunBody.buffer);
  trunDv.setUint32(0, 1, false); // sample_count = 1
  trunDv.setInt32(4, dataOffset, false); // data_offset relative to moof start
  trunDv.setUint32(8, sampleDuration >>> 0, false); // sample_duration
  trunDv.setUint32(12, sampleSize >>> 0, false); // sample_size
  trunDv.setUint32(16, sampleFlags >>> 0, false); // sample_flags
  const trun = makeFullBox('trun', 0, 0x000701, trunBody);

  const traf = makeBox('traf', tfhd, tfdt, trun);
  const moof = makeBox('moof', mfhd, traf);
  const mdat = makeBox('mdat', sampleData);

  return concatBytes([moof, mdat]);
}
