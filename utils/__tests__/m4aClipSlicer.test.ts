import { describe, expect, it } from 'vitest';
import type { R2BucketLike, R2ObjectLike } from '../../functions/_shared/cloudTypes';
import {
  sliceM4aClipFromR2,
  sliceMp3ClipFromR2,
} from '../../functions/_shared/m4aClipSlicer';

const ENC = new TextEncoder();
const DEC = new TextDecoder('ascii');

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  const hi = Math.floor(v / 4294967296);
  const lo = v >>> 0;
  const dv = new DataView(b.buffer);
  dv.setUint32(0, hi, false);
  dv.setUint32(4, lo, false);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function box(type: string, payloads: Uint8Array[]): Uint8Array {
  const body = concat(payloads);
  return concat([u32(8 + body.byteLength), ENC.encode(type), body]);
}

function makeM4aFixture(options: {
  sampleCount: number;
  timescale?: number;
  sampleDelta?: number;
  sampleSize?: number;
  tailMoov?: boolean;
  useCo64?: boolean;
  includeMvex?: boolean;
  chunksPerSample?: number;
}): { bytes: Uint8Array; sampleBytes: (idx: number) => Uint8Array } {
  const timescale = options.timescale ?? 10; // 10 ticks/sec for easy exact math
  const sampleDelta = options.sampleDelta ?? 10; // 1 sample = 1 second
  const sampleSize = options.sampleSize ?? 16;
  const samplesPerChunk = options.chunksPerSample ?? 5;
  const totalDuration = options.sampleCount * sampleDelta;

  const sampleBytes = (idx: number): Uint8Array => {
    const arr = new Uint8Array(sampleSize);
    arr.fill(idx & 0xff);
    arr[0] = 0xaa;
    arr[1] = (idx >> 8) & 0xff;
    arr[2] = idx & 0xff;
    return arr;
  };

  const mdatPayload = concat(
    Array.from({ length: options.sampleCount }, (_, i) => sampleBytes(i))
  );
  const ftyp = box('ftyp', [ENC.encode('M4A '), u32(0), ENC.encode('M4A isom')]);

  const mvhdBody = new Uint8Array(100);
  const mvhdDv = new DataView(mvhdBody.buffer);
  mvhdDv.setUint32(12, timescale, false);
  mvhdDv.setUint32(16, totalDuration, false);
  mvhdDv.setUint32(96, 2, false);
  const mvhd = box('mvhd', [mvhdBody]);

  const tkhdBody = new Uint8Array(84);
  const tkhdDv = new DataView(tkhdBody.buffer);
  tkhdDv.setUint32(12, 1, false);
  tkhdDv.setUint32(20, totalDuration, false);
  const tkhd = box('tkhd', [tkhdBody]);

  const mdhdBody = new Uint8Array(24);
  const mdhdDv = new DataView(mdhdBody.buffer);
  mdhdDv.setUint32(12, timescale, false);
  mdhdDv.setUint32(16, totalDuration, false);
  const mdhd = box('mdhd', [mdhdBody]);

  const hdlrBody = new Uint8Array(25);
  hdlrBody.set(ENC.encode('soun'), 8);
  const hdlr = box('hdlr', [hdlrBody]);

  const smhd = box('smhd', [new Uint8Array(8)]);
  const dinf = box('dinf', [box('dref', [u32(0), u32(1), box('url ', [u32(1)])])]);
  const stsd = box('stsd', [u32(0), u32(1), box('mp4a', [new Uint8Array(28)])]);
  const stts = box('stts', [u32(0), u32(1), u32(options.sampleCount), u32(sampleDelta)]);

  const chunkCount = Math.ceil(options.sampleCount / samplesPerChunk);
  const stsc = box('stsc', [
    u32(0),
    u32(1),
    u32(1),
    u32(samplesPerChunk),
    u32(1),
  ]);
  const stsz = box('stsz', [
    u32(0),
    u32(0),
    u32(options.sampleCount),
    ...Array.from({ length: options.sampleCount }, () => u32(sampleSize)),
  ]);

  const buildMoov = (dataStartOffset: number): Uint8Array => {
    const chunkOffsets: Uint8Array[] = [];
    for (let c = 0; c < chunkCount; c++) {
      const off = dataStartOffset + c * samplesPerChunk * sampleSize;
      chunkOffsets.push(options.useCo64 ? u64(off) : u32(off));
    }
    const coBox = box(options.useCo64 ? 'co64' : 'stco', [
      u32(0),
      u32(chunkCount),
      ...chunkOffsets,
    ]);
    const stbl = box('stbl', [stsd, stts, stsc, stsz, coBox]);
    const minf = box('minf', [smhd, dinf, stbl]);
    const mdia = box('mdia', [mdhd, hdlr, minf]);
    const trak = box('trak', [tkhd, mdia]);
    const extra = options.includeMvex ? [box('mvex', [new Uint8Array(8)])] : [];
    return box('moov', [mvhd, trak, ...extra]);
  };

  const mdat = box('mdat', [mdatPayload]);
  if (options.tailMoov) {
    const moov = buildMoov(ftyp.byteLength + 8);
    return { bytes: concat([ftyp, mdat, moov]), sampleBytes };
  }
  const probeMoov = buildMoov(0);
  const dataOffset = ftyp.byteLength + probeMoov.byteLength + 8;
  const moov = buildMoov(dataOffset);
  return { bytes: concat([ftyp, moov, mdat]), sampleBytes };
}

function makeMemoryR2(files: Record<string, Uint8Array>): R2BucketLike {
  const toStream = (slice: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice.slice());
        controller.close();
      },
    });
  return {
    async head(key: string): Promise<R2ObjectLike | null> {
      const f = files[key];
      return f ? { key, size: f.byteLength } : null;
    },
    async get(key, options) {
      const f = files[key];
      if (!f) return null;
      const r = options?.range;
      if (r && !(r instanceof Headers)) {
        const start = Math.max(0, r.offset ?? 0);
        const end = r.length !== undefined ? Math.min(f.byteLength, start + r.length) : f.byteLength;
        return { key, size: f.byteLength, body: toStream(f.subarray(start, end)) };
      }
      return { key, size: f.byteLength, body: toStream(f) };
    },
    async put() { return null; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
}

function parseTopLevel(bytes: Uint8Array): Array<{ type: string; offset: number; size: number }> {
  const out: Array<{ type: string; offset: number; size: number }> = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cur = 0;
  while (cur + 8 <= bytes.byteLength) {
    const size = dv.getUint32(cur, false);
    const type = DEC.decode(bytes.subarray(cur + 4, cur + 8));
    out.push({ type, offset: cur, size });
    cur += size;
  }
  return out;
}

describe('m4aClipSlicer', () => {
  it('losslessly slices a faststart .m4a and produces valid faststart output', async () => {
    const fixture = makeM4aFixture({ sampleCount: 30, sampleSize: 16 });
    const r2 = makeMemoryR2({ 'u/user-1/spaces/s1/part1.m4a': fixture.bytes });

    const res = await sliceM4aClipFromR2(r2, 'u/user-1/spaces/s1/part1.m4a', fixture.bytes.byteLength, 5, 15);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.mimeType).toBe('audio/mp4');
    expect(res.actualStartSec).toBe(5);
    expect(res.actualEndSec).toBe(15);
    expect(res.durationSec).toBe(10);

    const boxes = parseTopLevel(res.bytes);
    expect(boxes.map(b => b.type)).toEqual(['ftyp', 'moov', 'mdat']);

    const mdat = boxes[2];
    const mdatPayload = res.bytes.subarray(mdat.offset + 8, mdat.offset + mdat.size);
    expect(mdatPayload.byteLength).toBe(10 * 16);
    expect(Array.from(mdatPayload.subarray(0, 16))).toEqual(Array.from(fixture.sampleBytes(5)));
    expect(Array.from(mdatPayload.subarray(9 * 16, 10 * 16))).toEqual(Array.from(fixture.sampleBytes(14)));

    // Verify stco points directly to mdat payload start
    const moovBytes = res.bytes.subarray(boxes[1].offset, boxes[1].offset + boxes[1].size);
    const stcoIdx = DEC.decode(moovBytes).indexOf('stco');
    expect(stcoIdx).toBeGreaterThan(0);
    const stcoDv = new DataView(moovBytes.buffer, moovBytes.byteOffset + stcoIdx + 4, 12);
    expect(stcoDv.getUint32(4, false)).toBe(1);
    expect(stcoDv.getUint32(8, false)).toBe(mdat.offset + 8);
  });

  it('handles tail-moov and co64 chunk offset tables cleanly', async () => {
    const fixture = makeM4aFixture({ sampleCount: 25, sampleSize: 12, tailMoov: true, useCo64: true });
    const r2 = makeMemoryR2({ 'u/user-1/spaces/s1/tail.m4a': fixture.bytes });

    const res = await sliceM4aClipFromR2(r2, 'u/user-1/spaces/s1/tail.m4a', fixture.bytes.byteLength, 2, 10);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const boxes = parseTopLevel(res.bytes);
    expect(boxes.map(b => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
    const mdatPayload = res.bytes.subarray(boxes[2].offset + 8, boxes[2].offset + boxes[2].size);
    expect(mdatPayload.byteLength).toBe(8 * 12);
    expect(Array.from(mdatPayload.subarray(0, 12))).toEqual(Array.from(fixture.sampleBytes(2)));
  });

  it('rejects fragmented MP4 (mvex) and invalid timestamp bounds cleanly', async () => {
    const frag = makeM4aFixture({ sampleCount: 20, includeMvex: true });
    const r2 = makeMemoryR2({
      'u/user-1/spaces/s1/frag.m4a': frag.bytes,
      'u/user-1/spaces/s1/ok.m4a': makeM4aFixture({ sampleCount: 20 }).bytes,
    });

    const fragRes = await sliceM4aClipFromR2(r2, 'u/user-1/spaces/s1/frag.m4a', frag.bytes.byteLength, 0, 10);
    expect(fragRes.ok).toBe(false);
    if (!fragRes.ok) expect(fragRes.code).toBe('unsupported_format');

    const tooShort = await sliceM4aClipFromR2(r2, 'u/user-1/spaces/s1/ok.m4a', 0, 1, 2);
    expect(tooShort.ok).toBe(false);
    if (!tooShort.ok) expect(tooShort.code).toBe('invalid_range');

    const tooLong = await sliceM4aClipFromR2(r2, 'u/user-1/spaces/s1/ok.m4a', 0, 0, 240);
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.code).toBe('invalid_range');
  });

  it('skips ID3v2 headers and aligns MP3 slices to frame sync', async () => {
    const id3 = new Uint8Array(10 + 16);
    id3[0] = 0x49; id3[1] = 0x44; id3[2] = 0x33; // "ID3"
    id3[9] = 16; // syncsafe size = 16
    const body = new Uint8Array(200);
    body.fill(0x11);
    // Place an MPEG-1 Layer III frame sync (`0xFF 0xFB`) slightly after byte 50
    body[53] = 0xff;
    body[54] = 0xfb;
    body[55] = 0x90;
    const mp3 = concat([id3, body]);
    const r2 = makeMemoryR2({ 'u/user-1/spaces/s1/ep.mp3': mp3 });

    const res = await sliceMp3ClipFromR2(r2, 'u/user-1/spaces/s1/ep.mp3', mp3.byteLength, 20, 5, 15);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mimeType).toBe('audio/mpeg');
    expect(res.bytes[0]).toBe(0xff);
    expect(res.bytes[1]).toBe(0xfb);
  });
});
