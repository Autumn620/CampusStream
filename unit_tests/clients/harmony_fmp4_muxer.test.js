import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DELTA_SAMPLE_FLAGS,
  FMP4_TIMESCALE,
  KEYFRAME_SAMPLE_FLAGS,
  buildAvcC,
  buildHvcC,
  buildInitSegment,
  buildMediaSegment,
  classifyAnnexBNals,
  extractCodecConfig,
  parseAnnexBNals,
} from '../../client-harmony/fmp4_muxer.js';

// Independent ISO-BMFF box walker for strict verification.
function parseBoxes(bytes, start = 0, end = bytes.byteLength) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = dv.getUint32(offset, false);
    assert.ok(size >= 8, `Box size must be >= 8 at offset ${offset}, got ${size}`);
    assert.ok(offset + size <= end, `Box overflows buffer at offset ${offset}: ${offset + size} > ${end}`);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    boxes.push({
      type,
      offset,
      size,
      bodyStart: offset + 8,
      bodyEnd: offset + size,
      body: bytes.subarray(offset + 8, offset + size),
    });
    offset += size;
  }
  assert.equal(offset, end, `Unexpected trailing bytes: offset=${offset}, end=${end}`);
  return boxes;
}

function findBox(boxes, type) {
  const found = boxes.find((b) => b.type === type);
  assert.ok(found, `Expected box '${type}' in [${boxes.map((b) => b.type).join(', ')}]`);
  return found;
}

const SAMPLE_H264_SPS = Uint8Array.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9, 0x40, 0x78]);
const SAMPLE_H264_PPS = Uint8Array.from([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0]);
const SAMPLE_H264_IDR = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0, 0x55, 0x11]);
const SAMPLE_H264_DELTA = Uint8Array.from([0x41, 0x9a, 0x22, 0x33, 0x44]);
const SAMPLE_H264_AUD = Uint8Array.from([0x09, 0xf0]);

const SAMPLE_HEVC_VPS = Uint8Array.from([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60]);
const SAMPLE_HEVC_SPS = Uint8Array.from([
  0x42, 0x01, // NAL header (type 33)
  0x01, // sps_video_parameter_set_id / max_sub_layers / nesting
  0x01, // profile_space=0, tier=L, profile_idc=1 (Main)
  0x60, 0x00, 0x00, 0x00, // general_profile_compatibility_flags
  0x90, 0x00, 0x00, 0x00, 0x00, 0x00, // general_constraint_indicator_flags
  120, // general_level_idc = 120 (L4.0)
  0xa0, 0x03, // extra SPS payload bytes
]);
const SAMPLE_HEVC_PPS = Uint8Array.from([0x44, 0x01, 0xc0, 0xf7, 0xc0, 0xcc]);
const SAMPLE_HEVC_IDR = Uint8Array.from([0x26, 0x01, 0xaf, 0x11, 0x22, 0x33]); // type 19
const SAMPLE_HEVC_DELTA = Uint8Array.from([0x02, 0x01, 0xd0, 0x44, 0x55]); // type 1

function makeAnnexB(nals, use3ByteOnOdd = false) {
  const parts = [];
  for (let i = 0; i < nals.length; i += 1) {
    const sc = use3ByteOnOdd && i % 2 === 1 ? [0, 0, 1] : [0, 0, 0, 1];
    parts.push(...sc, ...nals[i]);
  }
  return Uint8Array.from(parts);
}

describe('client-harmony/fmp4_muxer', () => {
  it('parses mixed 4-byte and 3-byte Annex-B start codes cleanly', () => {
    const stream = makeAnnexB([SAMPLE_H264_SPS, SAMPLE_H264_PPS, SAMPLE_H264_IDR], true);
    const nals = parseAnnexBNals(stream);
    assert.equal(nals.length, 3);
    assert.deepEqual(Array.from(nals[0]), Array.from(SAMPLE_H264_SPS));
    assert.deepEqual(Array.from(nals[1]), Array.from(SAMPLE_H264_PPS));
    assert.deepEqual(Array.from(nals[2]), Array.from(SAMPLE_H264_IDR));

    const info = classifyAnnexBNals(nals, 'h264');
    assert.equal(info.isHevc, false);
    assert.equal(info.hasIdr, true);
    assert.equal(info.hasVcl, true);
    assert.deepEqual(info.types, [7, 8, 5]);

    assert.deepEqual(parseAnnexBNals(new Uint8Array(0)), []);
    assert.deepEqual(parseAnnexBNals(Uint8Array.from([0, 0, 0, 1])), []);
  });

  it('builds a valid ISO-BMFF H.264 init segment (ftyp + moov + avc1/avcC + mvex/trex)', () => {
    const keyframe = makeAnnexB([SAMPLE_H264_AUD, SAMPLE_H264_SPS, SAMPLE_H264_PPS, SAMPLE_H264_IDR], true);
    const cfg = extractCodecConfig({ codec: 'h264', annexBKeyframe: keyframe });
    assert.equal(cfg.codec, 'h264');
    assert.equal(cfg.codecString, 'avc1.64002a');
    assert.equal(cfg.mimeType, 'video/mp4; codecs="avc1.64002a"');

    const init = buildInitSegment({
      codec: 'h264',
      width: 1920,
      height: 1080,
      annexBKeyframe: keyframe,
    });
    assert.ok(init instanceof Uint8Array);

    const top = parseBoxes(init);
    assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov']);

    // Verify ftyp brands
    const ftyp = findBox(top, 'ftyp');
    const majorBrand = String.fromCharCode(...ftyp.body.subarray(0, 4));
    assert.equal(majorBrand, 'isom');
    const compatBrands = [];
    for (let off = 8; off + 4 <= ftyp.body.length; off += 4) {
      compatBrands.push(String.fromCharCode(...ftyp.body.subarray(off, off + 4)));
    }
    assert.ok(compatBrands.includes('iso6'));
    assert.ok(compatBrands.includes('avc1'));

    // Verify moov hierarchy
    const moov = findBox(top, 'moov');
    const moovChildren = parseBoxes(init, moov.bodyStart, moov.bodyEnd);
    assert.deepEqual(moovChildren.map((b) => b.type), ['mvhd', 'trak', 'mvex']);

    // mvhd timescale = 90000, nextTrackId = 2
    const mvhd = findBox(moovChildren, 'mvhd');
    const mvhdDv = new DataView(mvhd.body.buffer, mvhd.body.byteOffset, mvhd.body.byteLength);
    assert.equal(mvhdDv.getUint32(12, false), FMP4_TIMESCALE);
    assert.equal(mvhdDv.getUint32(96, false), 2);

    // trak -> tkhd + mdia
    const trak = findBox(moovChildren, 'trak');
    const trakChildren = parseBoxes(init, trak.bodyStart, trak.bodyEnd);
    assert.deepEqual(trakChildren.map((b) => b.type), ['tkhd', 'mdia']);

    const tkhd = findBox(trakChildren, 'tkhd');
    const tkhdDv = new DataView(tkhd.body.buffer, tkhd.body.byteOffset, tkhd.body.byteLength);
    assert.equal(tkhdDv.getUint32(0, false), 0x00000003); // version 0, flags 3
    assert.equal(tkhdDv.getUint32(12, false), 1); // track_ID = 1
    assert.equal(tkhdDv.getUint32(76, false) >>> 16, 1920);
    assert.equal(tkhdDv.getUint32(80, false) >>> 16, 1080);

    // mdia -> mdhd + hdlr + minf
    const mdia = findBox(trakChildren, 'mdia');
    const mdiaChildren = parseBoxes(init, mdia.bodyStart, mdia.bodyEnd);
    assert.deepEqual(mdiaChildren.map((b) => b.type), ['mdhd', 'hdlr', 'minf']);

    const mdhd = findBox(mdiaChildren, 'mdhd');
    const mdhdDv = new DataView(mdhd.body.buffer, mdhd.body.byteOffset, mdhd.body.byteLength);
    assert.equal(mdhdDv.getUint32(12, false), FMP4_TIMESCALE);

    const hdlr = findBox(mdiaChildren, 'hdlr');
    const handlerType = String.fromCharCode(...hdlr.body.subarray(8, 12));
    assert.equal(handlerType, 'vide');

    // minf -> vmhd + dinf + stbl
    const minf = findBox(mdiaChildren, 'minf');
    const minfChildren = parseBoxes(init, minf.bodyStart, minf.bodyEnd);
    assert.deepEqual(minfChildren.map((b) => b.type), ['vmhd', 'dinf', 'stbl']);

    const stbl = findBox(minfChildren, 'stbl');
    const stblChildren = parseBoxes(init, stbl.bodyStart, stbl.bodyEnd);
    assert.deepEqual(stblChildren.map((b) => b.type), ['stsd', 'stts', 'stsc', 'stsz', 'stco']);

    // stsd -> avc1 -> avcC
    const stsd = findBox(stblChildren, 'stsd');
    const stsdDv = new DataView(stsd.body.buffer, stsd.body.byteOffset, stsd.body.byteLength);
    assert.equal(stsdDv.getUint32(4, false), 1); // entry_count = 1
    const sampleEntries = parseBoxes(init, stsd.bodyStart + 8, stsd.bodyEnd);
    assert.equal(sampleEntries.length, 1);
    assert.equal(sampleEntries[0].type, 'avc1');

    const avc1 = sampleEntries[0];
    const avc1Dv = new DataView(avc1.body.buffer, avc1.body.byteOffset, avc1.body.byteLength);
    assert.equal(avc1Dv.getUint16(24, false), 1920);
    assert.equal(avc1Dv.getUint16(26, false), 1080);

    const avc1Children = parseBoxes(init, avc1.bodyStart + 78, avc1.bodyEnd);
    const avcC = findBox(avc1Children, 'avcC');
    const expectedAvcC = buildAvcC(SAMPLE_H264_SPS, SAMPLE_H264_PPS);
    assert.deepEqual(Array.from(avcC.body), Array.from(expectedAvcC));
    assert.equal(avcC.body[0], 1);
    assert.equal(avcC.body[1], 0x64);
    assert.equal(avcC.body[3], 0x2a);

    // mvex -> trex
    const mvex = findBox(moovChildren, 'mvex');
    const mvexChildren = parseBoxes(init, mvex.bodyStart, mvex.bodyEnd);
    const trex = findBox(mvexChildren, 'trex');
    const trexDv = new DataView(trex.body.buffer, trex.body.byteOffset, trex.body.byteLength);
    assert.equal(trexDv.getUint32(4, false), 1); // track_ID = 1
    assert.equal(trexDv.getUint32(8, false), 1); // default_sample_description_index = 1
  });

  it('builds a valid ISO-BMFF HEVC init segment (ftyp + moov + hvc1/hvcC)', () => {
    const keyframe = makeAnnexB([SAMPLE_HEVC_VPS, SAMPLE_HEVC_SPS, SAMPLE_HEVC_PPS, SAMPLE_HEVC_IDR]);
    const cfg = extractCodecConfig({ codec: 'hevc', annexBKeyframe: keyframe });
    assert.equal(cfg.codec, 'hevc');
    assert.equal(cfg.codecString, 'hvc1.1.6.L120.90');
    assert.equal(cfg.mimeType, 'video/mp4; codecs="hvc1.1.6.L120.90"');

    const init = buildInitSegment({
      codec: 'hevc',
      width: 2560,
      height: 1600,
      annexBKeyframe: keyframe,
    });

    const top = parseBoxes(init);
    assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov']);
    const ftyp = findBox(top, 'ftyp');
    const brands = [];
    for (let off = 8; off + 4 <= ftyp.body.length; off += 4) {
      brands.push(String.fromCharCode(...ftyp.body.subarray(off, off + 4)));
    }
    assert.ok(brands.includes('hvc1'));

    const moov = findBox(top, 'moov');
    const moovChildren = parseBoxes(init, moov.bodyStart, moov.bodyEnd);
    const trak = findBox(moovChildren, 'trak');
    const mdia = findBox(parseBoxes(init, trak.bodyStart, trak.bodyEnd), 'mdia');
    const minf = findBox(parseBoxes(init, mdia.bodyStart, mdia.bodyEnd), 'minf');
    const stbl = findBox(parseBoxes(init, minf.bodyStart, minf.bodyEnd), 'stbl');
    const stsd = findBox(parseBoxes(init, stbl.bodyStart, stbl.bodyEnd), 'stsd');
    const sampleEntries = parseBoxes(init, stsd.bodyStart + 8, stsd.bodyEnd);
    assert.equal(sampleEntries[0].type, 'hvc1');

    const hvc1 = sampleEntries[0];
    const hvc1Dv = new DataView(hvc1.body.buffer, hvc1.body.byteOffset, hvc1.body.byteLength);
    assert.equal(hvc1Dv.getUint16(24, false), 2560);
    assert.equal(hvc1Dv.getUint16(26, false), 1600);

    const hvc1Children = parseBoxes(init, hvc1.bodyStart + 78, hvc1.bodyEnd);
    const hvcC = findBox(hvc1Children, 'hvcC');
    const expectedHvcC = buildHvcC(SAMPLE_HEVC_VPS, SAMPLE_HEVC_SPS, SAMPLE_HEVC_PPS);
    assert.deepEqual(Array.from(hvcC.body), Array.from(expectedHvcC));
    assert.equal(hvcC.body[0], 1); // configurationVersion
    assert.equal(hvcC.body[12], 120); // general_level_idc
    assert.equal(hvcC.body[22], 3); // numOfArrays (VPS, SPS, PPS)
  });

  it('builds valid moof + mdat media segments with exact data_offset, 90kHz tfdt, flags, and AVCC mdat', () => {
    // Keyframe with AUD + SPS + PPS + IDR (SPS/PPS/AUD should be stripped for avc1 mdat)
    const kfAnnexB = makeAnnexB([SAMPLE_H264_AUD, SAMPLE_H264_SPS, SAMPLE_H264_PPS, SAMPLE_H264_IDR]);
    const kfSeg = buildMediaSegment({
      seq: 1,
      ptsUs: 0,
      durationUs: 16667,
      isKeyframe: true,
      annexBFrame: kfAnnexB,
      codec: 'h264',
    });

    const kfBoxes = parseBoxes(kfSeg);
    assert.deepEqual(kfBoxes.map((b) => b.type), ['moof', 'mdat']);
    const moof = findBox(kfBoxes, 'moof');
    const mdat = findBox(kfBoxes, 'mdat');

    const moofChildren = parseBoxes(kfSeg, moof.bodyStart, moof.bodyEnd);
    assert.deepEqual(moofChildren.map((b) => b.type), ['mfhd', 'traf']);

    const mfhd = findBox(moofChildren, 'mfhd');
    const mfhdDv = new DataView(mfhd.body.buffer, mfhd.body.byteOffset, mfhd.body.byteLength);
    assert.equal(mfhdDv.getUint32(4, false), 1); // sequence_number = 1

    const traf = findBox(moofChildren, 'traf');
    const trafChildren = parseBoxes(kfSeg, traf.bodyStart, traf.bodyEnd);
    assert.deepEqual(trafChildren.map((b) => b.type), ['tfhd', 'tfdt', 'trun']);

    const tfhd = findBox(trafChildren, 'tfhd');
    const tfhdDv = new DataView(tfhd.body.buffer, tfhd.body.byteOffset, tfhd.body.byteLength);
    assert.equal(tfhdDv.getUint32(0, false) & 0x00ffffff, 0x020000); // default-base-is-moof
    assert.equal(tfhdDv.getUint32(4, false), 1); // track_ID = 1

    const tfdt = findBox(trafChildren, 'tfdt');
    const tfdtDv = new DataView(tfdt.body.buffer, tfdt.body.byteOffset, tfdt.body.byteLength);
    assert.equal(tfdt.body[0], 1); // version 1 (64-bit)
    assert.equal(tfdtDv.getBigUint64(4, false), 0n);

    const trun = findBox(trafChildren, 'trun');
    const trunDv = new DataView(trun.body.buffer, trun.body.byteOffset, trun.body.byteLength);
    assert.equal(trunDv.getUint32(0, false) & 0x00ffffff, 0x000701);
    assert.equal(trunDv.getUint32(4, false), 1); // sample_count = 1
    const dataOffset = trunDv.getInt32(8, false);
    assert.equal(dataOffset, moof.size + 8);
    assert.equal(moof.offset + dataOffset, mdat.bodyStart);
    assert.equal(trunDv.getUint32(12, false), 1500); // 16667us at 90kHz = 1500 ticks
    assert.equal(trunDv.getUint32(16, false), mdat.body.byteLength);
    assert.equal(trunDv.getUint32(20, false), KEYFRAME_SAMPLE_FLAGS);

    // Verify mdat contains exact 4-byte length-prefixed IDR NAL (SPS/PPS/AUD stripped)
    const mdatDv = new DataView(mdat.body.buffer, mdat.body.byteOffset, mdat.body.byteLength);
    assert.equal(mdatDv.getUint32(0, false), SAMPLE_H264_IDR.length);
    assert.deepEqual(Array.from(mdat.body.subarray(4)), Array.from(SAMPLE_H264_IDR));

    // Delta frame with large >32-bit 90kHz timestamp (e.g., 20 hours = 72_000_000_000 us -> 6_480_000_000 ticks)
    const deltaPtsUs = 72_000_000_000;
    const deltaSeg = buildMediaSegment({
      seq: 2,
      ptsUs: deltaPtsUs,
      durationUs: 33333,
      isKeyframe: false,
      annexBFrame: makeAnnexB([SAMPLE_H264_DELTA]),
      codec: 'h264',
    });
    const dBoxes = parseBoxes(deltaSeg);
    const dMoof = findBox(dBoxes, 'moof');
    const dMdat = findBox(dBoxes, 'mdat');
    const dTraf = findBox(parseBoxes(deltaSeg, dMoof.bodyStart, dMoof.bodyEnd), 'traf');
    const dTrafChildren = parseBoxes(deltaSeg, dTraf.bodyStart, dTraf.bodyEnd);
    const dTfdt = findBox(dTrafChildren, 'tfdt');
    const dTrun = findBox(dTrafChildren, 'trun');

    const dTfdtDv = new DataView(dTfdt.body.buffer, dTfdt.body.byteOffset, dTfdt.body.byteLength);
    assert.equal(dTfdtDv.getBigUint64(4, false), 6_480_000_000n);

    const dTrunDv = new DataView(dTrun.body.buffer, dTrun.body.byteOffset, dTrun.body.byteLength);
    assert.equal(dTrunDv.getInt32(8, false), dMoof.size + 8);
    assert.equal(dTrunDv.getUint32(12, false), 3000); // 33333us -> 2999.97 -> 3000 ticks (or 2999 via floor)
    assert.equal(dTrunDv.getUint32(16, false), dMdat.body.byteLength);
    assert.equal(dTrunDv.getUint32(20, false), DELTA_SAMPLE_FLAGS);
  });

  it('builds valid HEVC media segment with HVCC length-prefixed VCL NALs', () => {
    const hevcDelta = makeAnnexB([SAMPLE_HEVC_DELTA]);
    const seg = buildMediaSegment({
      seq: 7,
      ptsUs: 1_000_000,
      durationUs: 16667,
      isKeyframe: false,
      annexBFrame: hevcDelta,
      codec: 'hevc',
    });
    const boxes = parseBoxes(seg);
    const moof = findBox(boxes, 'moof');
    const mdat = findBox(boxes, 'mdat');
    const traf = findBox(parseBoxes(seg, moof.bodyStart, moof.bodyEnd), 'traf');
    const tfdt = findBox(parseBoxes(seg, traf.bodyStart, traf.bodyEnd), 'tfdt');
    const tfdtDv = new DataView(tfdt.body.buffer, tfdt.body.byteOffset, tfdt.body.byteLength);
    assert.equal(tfdtDv.getBigUint64(4, false), 90000n);

    const mdatDv = new DataView(mdat.body.buffer, mdat.body.byteOffset, mdat.body.byteLength);
    assert.equal(mdatDv.getUint32(0, false), SAMPLE_HEVC_DELTA.length);
    assert.deepEqual(Array.from(mdat.body.subarray(4)), Array.from(SAMPLE_HEVC_DELTA));
  });

  it('throws clear errors when required parameter sets or frames are missing', () => {
    assert.throws(
      () => buildInitSegment({ codec: 'h264', annexBKeyframe: makeAnnexB([SAMPLE_H264_IDR]) }),
      /SPS and PPS/i
    );
    assert.throws(
      () => buildInitSegment({ codec: 'hevc', annexBKeyframe: makeAnnexB([SAMPLE_HEVC_SPS, SAMPLE_HEVC_PPS]) }),
      /VPS, SPS, and PPS/i
    );
    assert.throws(() => buildMediaSegment({ annexBFrame: new Uint8Array(0) }), /empty/i);
  });
});
