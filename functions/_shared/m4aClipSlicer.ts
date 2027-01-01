/**
 * Pure TypeScript lossless audio clip slicer for Cloudflare Pages Functions.
 *
 * Cuts `[startSec, endSec]` directly out of R2 objects using bounded HTTP/R2 range reads:
 *   - `.m4a` (`audio/mp4`): parses ISO BMFF `moov` (faststart or tail), slices exact AAC samples
 *     via `stts`/`stsc`/`stsz`/`stco`/`co64`, and emits a spec-compliant faststart `.m4a`
 *     (`ftyp` + `moov` + `mdat`) with zero re-encoding and zero external binaries.
 *   - `.mp3` (`audio/mpeg`): parses MPEG audio frame headers after any ID3v2 tag and copies
 *     frame-aligned packets for `[startSec, endSec]`.
 */
import type { R2BucketLike, StoredAudioMime } from './cloudTypes';

export const MIN_CUT_CLIP_SEC = 3;
export const MAX_CUT_CLIP_SEC = 180;
export const MAX_MOOV_BYTES = 16 * 1024 * 1024; // 16 MB safety ceiling for `moov` metadata
export const MAX_CLIP_OUTPUT_BYTES = 48 * 1024 * 1024; // 48 MB output safety ceiling

const MAX_TOP_LEVEL_BOXES = 64;
const MAX_SUB_BOXES = 256;
const MAX_SAMPLES_LIMIT = 5_000_000;

export interface SlicedClipResult {
  ok: true;
  bytes: Uint8Array;
  mimeType: StoredAudioMime;
  durationSec: number;
  actualStartSec: number;
  actualEndSec: number;
}

export interface SlicedClipError {
  ok: false;
  code: 'unsupported_format' | 'invalid_range' | 'not_found' | 'too_large' | 'corrupt_media';
  error: string;
}

interface BoxRef {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

interface SttsEntry {
  count: number;
  delta: number;
}

interface StscEntry {
  firstChunk: number;
  samplesPerChunk: number;
  sampleDescriptionIndex: number;
}

const TEXT_DECODER = new TextDecoder('ascii');
const TEXT_ENCODER = new TextEncoder();

function readBoxType(bytes: Uint8Array, offset: number): string {
  return TEXT_DECODER.decode(bytes.subarray(offset, offset + 4));
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

function readU64(bytes: Uint8Array, offset: number): number {
  const hi = readU32(bytes, offset);
  const lo = readU32(bytes, offset + 4);
  return hi * 4294967296 + lo;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  const v = value >>> 0;
  target[offset] = (v >>> 24) & 0xff;
  target[offset + 1] = (v >>> 16) & 0xff;
  target[offset + 2] = (v >>> 8) & 0xff;
  target[offset + 3] = v & 0xff;
}

function writeU64(target: Uint8Array, offset: number, value: number): void {
  const safe = Math.max(0, Math.floor(value));
  const hi = Math.floor(safe / 4294967296);
  const lo = safe >>> 0;
  writeU32(target, offset, hi);
  writeU32(target, offset + 4, lo);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function makeBox(type: string, payloads: Uint8Array[]): Uint8Array {
  let bodyLen = 0;
  for (const p of payloads) bodyLen += p.byteLength;
  const out = new Uint8Array(8 + bodyLen);
  writeU32(out, 0, out.byteLength);
  out.set(TEXT_ENCODER.encode(type), 4);
  let cursor = 8;
  for (const p of payloads) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function parseChildBoxes(container: Uint8Array, start: number, end: number): BoxRef[] {
  const boxes: BoxRef[] = [];
  let cursor = start;
  let guard = 0;
  while (cursor + 8 <= end && guard < MAX_SUB_BOXES) {
    guard++;
    const size32 = readU32(container, cursor);
    const type = readBoxType(container, cursor + 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (cursor + 16 > end) break;
      headerSize = 16;
      size = readU64(container, cursor + 8);
    } else if (size32 === 0) {
      size = end - cursor;
    }
    if (size < headerSize || cursor + size > end) break;
    boxes.push({ type, offset: cursor, size, headerSize });
    cursor += size;
  }
  return boxes;
}

function findChildBox(container: Uint8Array, start: number, end: number, type: string): BoxRef | null {
  for (const b of parseChildBoxes(container, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

function parseTimescaleAndDuration(boxBytes: Uint8Array): {
  version: number;
  timescaleOffset: number;
  durationOffset: number;
  timescale: number;
  duration: number;
} | null {
  if (boxBytes.byteLength < 24) return null;
  const version = boxBytes[8];
  if (version === 0) {
    if (boxBytes.byteLength < 28) return null;
    const timescale = readU32(boxBytes, 20);
    const duration = readU32(boxBytes, 24);
    return { version: 0, timescaleOffset: 20, durationOffset: 24, timescale, duration };
  }
  if (version === 1) {
    if (boxBytes.byteLength < 36) return null;
    const timescale = readU32(boxBytes, 28);
    const duration = readU64(boxBytes, 32);
    return { version: 1, timescaleOffset: 28, durationOffset: 32, timescale, duration };
  }
  return null;
}

function patchDurationInBox(boxBytes: Uint8Array, durationOffset: number, version: number, newDuration: number): Uint8Array {
  const copy = boxBytes.slice();
  if (version === 1) {
    writeU64(copy, durationOffset, newDuration);
  } else {
    writeU32(copy, durationOffset, Math.min(0xffffffff, Math.max(0, Math.round(newDuration))));
  }
  return copy;
}

function patchTkhd(tkhdBox: Uint8Array, newDuration: number, trackId = 1): Uint8Array | null {
  if (tkhdBox.byteLength < 36) return null;
  const version = tkhdBox[8];
  const copy = tkhdBox.slice();
  if (version === 0) {
    if (copy.byteLength < 36) return null;
    writeU32(copy, 20, trackId);
    writeU32(copy, 28, Math.min(0xffffffff, Math.max(0, Math.round(newDuration))));
  } else if (version === 1) {
    if (copy.byteLength < 48) return null;
    writeU32(copy, 28, trackId);
    writeU64(copy, 36, newDuration);
  } else {
    return null;
  }
  return copy;
}

function patchMvhd(mvhdBox: Uint8Array, newDuration: number, nextTrackId = 2): Uint8Array | null {
  const info = parseTimescaleAndDuration(mvhdBox);
  if (!info) return null;
  const copy = patchDurationInBox(mvhdBox, info.durationOffset, info.version, newDuration);
  if (copy.byteLength >= 4) {
    writeU32(copy, copy.byteLength - 4, nextTrackId);
  }
  return copy;
}

function parseStts(sttsBox: Uint8Array): SttsEntry[] | null {
  if (sttsBox.byteLength < 16) return null;
  const count = readU32(sttsBox, 12);
  if (16 + count * 8 > sttsBox.byteLength) return null;
  const entries: SttsEntry[] = [];
  for (let i = 0; i < count; i++) {
    const base = 16 + i * 8;
    const sampleCount = readU32(sttsBox, base);
    const sampleDelta = readU32(sttsBox, base + 4);
    if (sampleCount > 0) entries.push({ count: sampleCount, delta: sampleDelta });
  }
  return entries;
}

function parseStsc(stscBox: Uint8Array): StscEntry[] | null {
  if (stscBox.byteLength < 16) return null;
  const count = readU32(stscBox, 12);
  if (16 + count * 12 > stscBox.byteLength) return null;
  const entries: StscEntry[] = [];
  for (let i = 0; i < count; i++) {
    const base = 16 + i * 12;
    entries.push({
      firstChunk: readU32(stscBox, base),
      samplesPerChunk: readU32(stscBox, base + 4),
      sampleDescriptionIndex: readU32(stscBox, base + 8),
    });
  }
  return entries;
}

function parseStsz(stszBox: Uint8Array): { constantSize: number; sampleCount: number; sizes: Uint32Array | null } | null {
  if (stszBox.byteLength < 20) return null;
  const constantSize = readU32(stszBox, 12);
  const sampleCount = readU32(stszBox, 16);
  if (sampleCount > MAX_SAMPLES_LIMIT) return null;
  if (constantSize > 0) {
    return { constantSize, sampleCount, sizes: null };
  }
  if (20 + sampleCount * 4 > stszBox.byteLength) return null;
  const sizes = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    sizes[i] = readU32(stszBox, 20 + i * 4);
  }
  return { constantSize: 0, sampleCount, sizes };
}

function parseChunkOffsets(box: BoxRef, moov: Uint8Array): number[] | null {
  const boxBytes = moov.subarray(box.offset, box.offset + box.size);
  if (boxBytes.byteLength < 16) return null;
  const count = readU32(boxBytes, 12);
  const offsets: number[] = [];
  if (box.type === 'stco') {
    if (16 + count * 4 > boxBytes.byteLength) return null;
    for (let i = 0; i < count; i++) offsets.push(readU32(boxBytes, 16 + i * 4));
    return offsets;
  }
  if (box.type === 'co64') {
    if (16 + count * 8 > boxBytes.byteLength) return null;
    for (let i = 0; i < count; i++) offsets.push(readU64(boxBytes, 16 + i * 8));
    return offsets;
  }
  return null;
}

function buildSttsBox(entries: SttsEntry[]): Uint8Array {
  const payload = new Uint8Array(8 + entries.length * 8);
  writeU32(payload, 0, 0); // version/flags
  writeU32(payload, 4, entries.length);
  for (let i = 0; i < entries.length; i++) {
    const base = 8 + i * 8;
    writeU32(payload, base, entries[i].count);
    writeU32(payload, base + 4, entries[i].delta);
  }
  return makeBox('stts', [payload]);
}

function buildSingleChunkStscBox(sampleCount: number): Uint8Array {
  const payload = new Uint8Array(20);
  writeU32(payload, 0, 0); // version/flags
  writeU32(payload, 4, 1); // entry_count
  writeU32(payload, 8, 1); // first_chunk
  writeU32(payload, 12, sampleCount);
  writeU32(payload, 16, 1); // sample_description_index
  return makeBox('stsc', [payload]);
}

function buildStszBox(constantSize: number, sizes: number[]): Uint8Array {
  if (constantSize > 0) {
    const payload = new Uint8Array(12);
    writeU32(payload, 0, 0); // version/flags
    writeU32(payload, 4, constantSize);
    writeU32(payload, 8, sizes.length);
    return makeBox('stsz', [payload]);
  }
  const payload = new Uint8Array(12 + sizes.length * 4);
  writeU32(payload, 0, 0);
  writeU32(payload, 4, 0);
  writeU32(payload, 8, sizes.length);
  for (let i = 0; i < sizes.length; i++) {
    writeU32(payload, 12 + i * 4, sizes[i]);
  }
  return makeBox('stsz', [payload]);
}

function buildStcoBox(offset: number): Uint8Array {
  const payload = new Uint8Array(12);
  writeU32(payload, 0, 0);
  writeU32(payload, 4, 1);
  writeU32(payload, 8, offset);
  return makeBox('stco', [payload]);
}

function buildDefaultFtyp(): Uint8Array {
  const payload = concatBytes([
    TEXT_ENCODER.encode('M4A '),
    new Uint8Array([0, 0, 0, 0]),
    TEXT_ENCODER.encode('M4A mp42isom'),
  ]);
  return makeBox('ftyp', [payload]);
}

async function readR2Range(r2: R2BucketLike, key: string, offset: number, length: number): Promise<Uint8Array | null> {
  if (length <= 0 || offset < 0) return new Uint8Array(0);
  const obj = await r2.get(key, { range: { offset, length } });
  if (!obj || !obj.body) return null;
  const buf = await new Response(obj.body).arrayBuffer();
  return new Uint8Array(buf);
}

function sliceSttsEntries(
  entries: SttsEntry[],
  firstSample: number,
  lastSampleExclusive: number
): { sliced: SttsEntry[]; totalTicks: number } {
  const sliced: SttsEntry[] = [];
  let sampleCursor = 0;
  let totalTicks = 0;

  for (const e of entries) {
    const entryStart = sampleCursor;
    const entryEnd = sampleCursor + e.count;
    sampleCursor = entryEnd;
    if (entryEnd <= firstSample) continue;
    if (entryStart >= lastSampleExclusive) break;
    const overlapStart = Math.max(entryStart, firstSample);
    const overlapEnd = Math.min(entryEnd, lastSampleExclusive);
    const count = overlapEnd - overlapStart;
    if (count > 0) {
      const prev = sliced[sliced.length - 1];
      if (prev && prev.delta === e.delta) {
        prev.count += count;
      } else {
        sliced.push({ count, delta: e.delta });
      }
      totalTicks += count * e.delta;
    }
  }
  return { sliced, totalTicks };
}

function findSampleRangeForTime(
  entries: SttsEntry[],
  totalSamples: number,
  startTicks: number,
  endTicks: number
): { firstSample: number; lastSampleExclusive: number; startTick: number; endTick: number } | null {
  let sampleCursor = 0;
  let tickCursor = 0;
  let firstSample = -1;
  let firstTick = 0;
  let lastSampleExclusive = totalSamples;
  let lastTick = 0;

  for (const e of entries) {
    if (e.delta <= 0) {
      sampleCursor += e.count;
      continue;
    }
    const entryStartTick = tickCursor;
    const entryEndTick = tickCursor + e.count * e.delta;

    if (firstSample === -1 && entryEndTick > startTicks) {
      const idxInEntry = Math.max(0, Math.floor((startTicks - entryStartTick) / e.delta));
      firstSample = sampleCursor + idxInEntry;
      firstTick = entryStartTick + idxInEntry * e.delta;
    }
    if (firstSample !== -1 && entryEndTick >= endTicks) {
      const idxInEntry = Math.min(e.count, Math.ceil((endTicks - entryStartTick) / e.delta));
      lastSampleExclusive = sampleCursor + Math.max(1, idxInEntry);
      lastTick = entryStartTick + Math.max(1, idxInEntry) * e.delta;
      break;
    }
    sampleCursor += e.count;
    tickCursor = entryEndTick;
    lastTick = tickCursor;
  }

  if (firstSample === -1 || firstSample >= totalSamples) return null;
  lastSampleExclusive = Math.min(totalSamples, Math.max(firstSample + 1, lastSampleExclusive));
  if (lastTick <= firstTick) lastTick = tickCursor;
  return { firstSample, lastSampleExclusive, startTick: firstTick, endTick: lastTick };
}

interface SampleByteSpan {
  offset: number;
  length: number;
}

function computeChunkRuns(
  stsc: StscEntry[],
  chunkOffsets: number[],
  sampleSizes: { constantSize: number; sampleCount: number; sizes: Uint32Array | null },
  firstSample: number,
  lastSampleExclusive: number
): { spans: SampleByteSpan[]; totalBytes: number } | null {
  const numChunks = chunkOffsets.length;
  if (numChunks === 0 || stsc.length === 0) return null;

  const getSize = (idx: number): number =>
    sampleSizes.constantSize > 0 ? sampleSizes.constantSize : sampleSizes.sizes![idx];

  const spans: SampleByteSpan[] = [];
  let totalBytes = 0;
  let sampleIdx = 0;
  let stscIdx = 0;

  for (let chunkIdx = 0; chunkIdx < numChunks; chunkIdx++) {
    const oneBasedChunk = chunkIdx + 1;
    while (stscIdx + 1 < stsc.length && stsc[stscIdx + 1].firstChunk <= oneBasedChunk) {
      stscIdx++;
    }
    const perChunk = stsc[stscIdx].samplesPerChunk;
    if (perChunk <= 0) return null;

    const chunkFirstSample = sampleIdx;
    const chunkEndSample = Math.min(sampleSizes.sampleCount, sampleIdx + perChunk);
    sampleIdx = chunkEndSample;

    if (chunkEndSample <= firstSample) continue;
    if (chunkFirstSample >= lastSampleExclusive) break;

    let offsetInChunk = 0;
    const overlapStart = Math.max(chunkFirstSample, firstSample);
    const overlapEnd = Math.min(chunkEndSample, lastSampleExclusive);

    for (let s = chunkFirstSample; s < overlapStart; s++) {
      offsetInChunk += getSize(s);
    }
    let sliceLen = 0;
    for (let s = overlapStart; s < overlapEnd; s++) {
      sliceLen += getSize(s);
    }

    const absStart = chunkOffsets[chunkIdx] + offsetInChunk;
    const prev = spans[spans.length - 1];
    if (prev && prev.offset + prev.length === absStart) {
      prev.length += sliceLen;
    } else {
      spans.push({ offset: absStart, length: sliceLen });
    }
    totalBytes += sliceLen;
    if (totalBytes > MAX_CLIP_OUTPUT_BYTES) {
      return null;
    }
  }
  return spans.length > 0 ? { spans, totalBytes } : null;
}

/**
 * Slices `[startSec, endSec]` from a non-fragmented single-audio-track `.m4a` stored in R2.
 */
export async function sliceM4aClipFromR2(
  r2: R2BucketLike,
  r2Key: string,
  totalFileSize: number,
  startSec: number,
  endSec: number
): Promise<SlicedClipResult | SlicedClipError> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    return { ok: false, code: 'invalid_range', error: 'Clip start and end timestamps are invalid.' };
  }
  const reqDur = endSec - startSec;
  if (reqDur < MIN_CUT_CLIP_SEC) {
    return { ok: false, code: 'invalid_range', error: `Clips must be at least ${MIN_CUT_CLIP_SEC} seconds long.` };
  }
  if (reqDur > MAX_CUT_CLIP_SEC) {
    return { ok: false, code: 'invalid_range', error: `Clips must be ${MAX_CUT_CLIP_SEC} seconds or shorter.` };
  }

  let fileSize = Number.isFinite(totalFileSize) && totalFileSize > 0 ? totalFileSize : 0;
  if (fileSize <= 0) {
    const head = await r2.head(r2Key);
    if (!head) return { ok: false, code: 'not_found', error: 'Source audio file was not found.' };
    fileSize = head.size;
  }

  // Walk top-level ISO BMFF boxes with tiny 16-byte range reads
  let ftypBytes: Uint8Array | null = null;
  let moovRef: BoxRef | null = null;
  let cursor = 0;
  let boxesSeen = 0;

  while (cursor + 8 <= fileSize && boxesSeen < MAX_TOP_LEVEL_BOXES) {
    boxesSeen++;
    const hdr = await readR2Range(r2, r2Key, cursor, Math.min(16, fileSize - cursor));
    if (!hdr || hdr.byteLength < 8) break;
    const size32 = readU32(hdr, 0);
    const type = readBoxType(hdr, 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (hdr.byteLength < 16) return { ok: false, code: 'corrupt_media', error: 'Invalid MP4 box header.' };
      headerSize = 16;
      size = readU64(hdr, 8);
    } else if (size32 === 0) {
      size = fileSize - cursor;
    }
    if (size < headerSize || cursor + size > fileSize) {
      return { ok: false, code: 'corrupt_media', error: 'Audio container metadata is incomplete.' };
    }
    if (type === 'moof') {
      return {
        ok: false,
        code: 'unsupported_format',
        error: 'Fragmented MP4 audio cannot be auto-cut yet. Re-ingest the Space to enable instant cutting.',
      };
    }
    if (type === 'ftyp' && !ftypBytes && size <= 1024) {
      ftypBytes = await readR2Range(r2, r2Key, cursor, size);
    } else if (type === 'moov') {
      moovRef = { type, offset: cursor, size, headerSize };
      break;
    }
    cursor += size;
  }

  if (!moovRef) {
    return {
      ok: false,
      code: 'unsupported_format',
      error: 'Could not locate MP4 audio index in this recording.',
    };
  }
  if (moovRef.size > MAX_MOOV_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      error: 'Audio index is too large to auto-cut in one pass.',
    };
  }

  const moovBytes = await readR2Range(r2, r2Key, moovRef.offset, moovRef.size);
  if (!moovBytes || moovBytes.byteLength !== moovRef.size) {
    return { ok: false, code: 'not_found', error: 'Could not read recording metadata.' };
  }

  const moovChildren = parseChildBoxes(moovBytes, moovRef.headerSize, moovBytes.byteLength);
  if (moovChildren.some(b => b.type === 'mvex')) {
    return {
      ok: false,
      code: 'unsupported_format',
      error: 'Fragmented MP4 audio cannot be auto-cut yet. Re-ingest the Space to enable instant cutting.',
    };
  }

  const mvhdRef = moovChildren.find(b => b.type === 'mvhd');
  if (!mvhdRef) {
    return { ok: false, code: 'corrupt_media', error: 'MP4 movie header is missing.' };
  }
  const mvhdBytes = moovBytes.subarray(mvhdRef.offset, mvhdRef.offset + mvhdRef.size);
  const mvhdInfo = parseTimescaleAndDuration(mvhdBytes);
  if (!mvhdInfo || mvhdInfo.timescale <= 0) {
    return { ok: false, code: 'corrupt_media', error: 'MP4 movie timescale is invalid.' };
  }

  // Locate the audio track (`hdlr.handler_type === 'soun'`)
  let selected: {
    tkhd: Uint8Array;
    mdhd: Uint8Array;
    mdhdInfo: NonNullable<ReturnType<typeof parseTimescaleAndDuration>>;
    hdlr: Uint8Array;
    smhd: Uint8Array | null;
    dinf: Uint8Array;
    stsd: Uint8Array;
    stts: SttsEntry[];
    stsc: StscEntry[];
    stsz: NonNullable<ReturnType<typeof parseStsz>>;
    chunkOffsets: number[];
  } | null = null;

  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const tStart = child.offset + child.headerSize;
    const tEnd = child.offset + child.size;
    const tkhdRef = findChildBox(moovBytes, tStart, tEnd, 'tkhd');
    const mdiaRef = findChildBox(moovBytes, tStart, tEnd, 'mdia');
    if (!tkhdRef || !mdiaRef) continue;

    const mStart = mdiaRef.offset + mdiaRef.headerSize;
    const mEnd = mdiaRef.offset + mdiaRef.size;
    const hdlrRef = findChildBox(moovBytes, mStart, mEnd, 'hdlr');
    const mdhdRef = findChildBox(moovBytes, mStart, mEnd, 'mdhd');
    const minfRef = findChildBox(moovBytes, mStart, mEnd, 'minf');
    if (!hdlrRef || !mdhdRef || !minfRef) continue;

    const hdlrBytes = moovBytes.subarray(hdlrRef.offset, hdlrRef.offset + hdlrRef.size);
    if (hdlrBytes.byteLength < 20) continue;
    const handlerType = readBoxType(hdlrBytes, 16);
    if (handlerType !== 'soun') continue;

    const mdhdBytes = moovBytes.subarray(mdhdRef.offset, mdhdRef.offset + mdhdRef.size);
    const mdhdInfo = parseTimescaleAndDuration(mdhdBytes);
    if (!mdhdInfo || mdhdInfo.timescale <= 0) continue;

    const minfStart = minfRef.offset + minfRef.headerSize;
    const minfEnd = minfRef.offset + minfRef.size;
    const smhdRef = findChildBox(moovBytes, minfStart, minfEnd, 'smhd');
    const dinfRef = findChildBox(moovBytes, minfStart, minfEnd, 'dinf');
    const stblRef = findChildBox(moovBytes, minfStart, minfEnd, 'stbl');
    if (!dinfRef || !stblRef) continue;

    const stblStart = stblRef.offset + stblRef.headerSize;
    const stblEnd = stblRef.offset + stblRef.size;
    const stsdRef = findChildBox(moovBytes, stblStart, stblEnd, 'stsd');
    const sttsRef = findChildBox(moovBytes, stblStart, stblEnd, 'stts');
    const stscRef = findChildBox(moovBytes, stblStart, stblEnd, 'stsc');
    const stszRef = findChildBox(moovBytes, stblStart, stblEnd, 'stsz');
    const stcoRef = findChildBox(moovBytes, stblStart, stblEnd, 'stco') || findChildBox(moovBytes, stblStart, stblEnd, 'co64');
    if (!stsdRef || !sttsRef || !stscRef || !stszRef || !stcoRef) continue;

    const stts = parseStts(moovBytes.subarray(sttsRef.offset, sttsRef.offset + sttsRef.size));
    const stsc = parseStsc(moovBytes.subarray(stscRef.offset, stscRef.offset + stscRef.size));
    const stsz = parseStsz(moovBytes.subarray(stszRef.offset, stszRef.offset + stszRef.size));
    const chunkOffsets = parseChunkOffsets(stcoRef, moovBytes);
    if (!stts || !stsc || !stsz || !chunkOffsets) continue;

    selected = {
      tkhd: moovBytes.subarray(tkhdRef.offset, tkhdRef.offset + tkhdRef.size),
      mdhd: mdhdBytes,
      mdhdInfo,
      hdlr: hdlrBytes,
      smhd: smhdRef ? moovBytes.subarray(smhdRef.offset, smhdRef.offset + smhdRef.size) : null,
      dinf: moovBytes.subarray(dinfRef.offset, dinfRef.offset + dinfRef.size),
      stsd: moovBytes.subarray(stsdRef.offset, stsdRef.offset + stsdRef.size),
      stts,
      stsc,
      stsz,
      chunkOffsets,
    };
    break;
  }

  if (!selected) {
    return { ok: false, code: 'unsupported_format', error: 'No supported audio track was found in this recording.' };
  }

  const timescale = selected.mdhdInfo.timescale;
  const startTicks = Math.floor(startSec * timescale);
  const endTicks = Math.ceil(endSec * timescale);
  const sampleRange = findSampleRangeForTime(selected.stts, selected.stsz.sampleCount, startTicks, endTicks);
  if (!sampleRange) {
    return { ok: false, code: 'invalid_range', error: 'Selected timestamp range is past the end of this recording.' };
  }

  const { firstSample, lastSampleExclusive } = sampleRange;
  const clippedCount = lastSampleExclusive - firstSample;
  if (clippedCount <= 0) {
    return { ok: false, code: 'invalid_range', error: 'Selected timestamp range produced no audio samples.' };
  }

  const chunkRuns = computeChunkRuns(
    selected.stsc,
    selected.chunkOffsets,
    selected.stsz,
    firstSample,
    lastSampleExclusive
  );
  if (!chunkRuns) {
    return { ok: false, code: 'too_large', error: 'Selected clip is too large to auto-cut right now.' };
  }

  // Fetch exact sample bytes from R2 (single range read in the standard contiguous case)
  const sampleParts: Uint8Array[] = [];
  for (const span of chunkRuns.spans) {
    if (span.offset + span.length > fileSize) {
      return { ok: false, code: 'corrupt_media', error: 'Recording audio ended unexpectedly while cutting clip.' };
    }
    const chunk = await readR2Range(r2, r2Key, span.offset, span.length);
    if (!chunk || chunk.byteLength !== span.length) {
      return { ok: false, code: 'not_found', error: 'Could not read audio bytes for this clip.' };
    }
    sampleParts.push(chunk);
  }
  const mdatPayload = concatBytes(sampleParts);

  const { sliced: newSttsEntries, totalTicks: newMediaDuration } = sliceSttsEntries(
    selected.stts,
    firstSample,
    lastSampleExclusive
  );
  const durationSec = newMediaDuration / timescale;
  if (durationSec < 1) {
    return { ok: false, code: 'invalid_range', error: 'Selected clip was too short to save.' };
  }
  const newMovieDuration = Math.max(1, Math.round((newMediaDuration / timescale) * mvhdInfo.timescale));

  const clippedSizes: number[] = [];
  if (selected.stsz.constantSize === 0 && selected.stsz.sizes) {
    for (let s = firstSample; s < lastSampleExclusive; s++) {
      clippedSizes.push(selected.stsz.sizes[s]);
    }
  } else {
    clippedSizes.length = clippedCount;
  }

  const outFtyp = ftypBytes || buildDefaultFtyp();
  const patchedMvhd = patchMvhd(mvhdBytes, newMovieDuration, 2);
  const patchedTkhd = patchTkhd(selected.tkhd, newMovieDuration, 1);
  if (!patchedMvhd || !patchedTkhd) {
    return { ok: false, code: 'corrupt_media', error: 'Could not rebuild MP4 header for this clip.' };
  }
  const patchedMdhd = patchDurationInBox(
    selected.mdhd,
    selected.mdhdInfo.durationOffset,
    selected.mdhdInfo.version,
    newMediaDuration
  );

  const sttsBox = buildSttsBox(newSttsEntries);
  const stscBox = buildSingleChunkStscBox(clippedCount);
  const stszBox = buildStszBox(selected.stsz.constantSize, clippedSizes);

  // Measure `moov` once with a placeholder `stco` offset, then patch the exact `mdat` payload offset.
  const buildMoov = (dataOffset: number): Uint8Array => {
    const stcoBox = buildStcoBox(dataOffset);
    const stblBox = makeBox('stbl', [selected!.stsd, sttsBox, stscBox, stszBox, stcoBox]);
    const minfParts = selected!.smhd ? [selected!.smhd, selected!.dinf, stblBox] : [selected!.dinf, stblBox];
    const minfBox = makeBox('minf', minfParts);
    const mdiaBox = makeBox('mdia', [patchedMdhd, selected!.hdlr, minfBox]);
    const trakBox = makeBox('trak', [patchedTkhd, mdiaBox]);
    return makeBox('moov', [patchedMvhd, trakBox]);
  };

  const probeMoov = buildMoov(0);
  const mdatPayloadOffset = outFtyp.byteLength + probeMoov.byteLength + 8;
  const finalMoov = buildMoov(mdatPayloadOffset);
  const mdatBox = makeBox('mdat', [mdatPayload]);
  const output = concatBytes([outFtyp, finalMoov, mdatBox]);

  return {
    ok: true,
    bytes: output,
    mimeType: 'audio/mp4',
    durationSec,
    actualStartSec: sampleRange.startTick / timescale,
    actualEndSec: sampleRange.endTick / timescale,
  };
}

/**
 * Slices `[startSec, endSec]` from a CBR/standard `.mp3` stored in R2 using byte-proportional
 * estimates aligned to the nearest MPEG audio frame sync header (`0xFF 0xE0`).
 */
export async function sliceMp3ClipFromR2(
  r2: R2BucketLike,
  r2Key: string,
  totalFileSize: number,
  totalDurationSec: number,
  startSec: number,
  endSec: number
): Promise<SlicedClipResult | SlicedClipError> {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    return { ok: false, code: 'invalid_range', error: 'Clip start and end timestamps are invalid.' };
  }
  const reqDur = endSec - startSec;
  if (reqDur < MIN_CUT_CLIP_SEC || reqDur > MAX_CUT_CLIP_SEC) {
    return {
      ok: false,
      code: 'invalid_range',
      error: `Clips must be between ${MIN_CUT_CLIP_SEC} and ${MAX_CUT_CLIP_SEC} seconds long.`,
    };
  }
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return { ok: false, code: 'unsupported_format', error: 'MP3 duration is missing; cannot auto-cut this upload.' };
  }

  let fileSize = Number.isFinite(totalFileSize) && totalFileSize > 0 ? totalFileSize : 0;
  if (fileSize <= 0) {
    const head = await r2.head(r2Key);
    if (!head) return { ok: false, code: 'not_found', error: 'Source audio file was not found.' };
    fileSize = head.size;
  }

  // Skip leading ID3v2 tag if present
  let audioStart = 0;
  const id3Head = await readR2Range(r2, r2Key, 0, Math.min(10, fileSize));
  if (id3Head && id3Head.byteLength >= 10 && id3Head[0] === 0x49 && id3Head[1] === 0x44 && id3Head[2] === 0x33) {
    const tagSize =
      ((id3Head[6] & 0x7f) << 21) |
      ((id3Head[7] & 0x7f) << 14) |
      ((id3Head[8] & 0x7f) << 7) |
      (id3Head[9] & 0x7f);
    audioStart = Math.min(fileSize, 10 + tagSize);
  }
  const audioBytes = Math.max(1, fileSize - audioStart);
  const clampedStart = Math.min(startSec, totalDurationSec);
  const clampedEnd = Math.min(endSec, totalDurationSec);
  if (clampedEnd - clampedStart < 1) {
    return { ok: false, code: 'invalid_range', error: 'Selected timestamp range is past the end of this recording.' };
  }

  const rawStartOff = audioStart + Math.floor((clampedStart / totalDurationSec) * audioBytes);
  const rawEndOff = Math.min(fileSize, audioStart + Math.ceil((clampedEnd / totalDurationSec) * audioBytes));
  const length = rawEndOff - rawStartOff;
  if (length <= 0 || length > MAX_CLIP_OUTPUT_BYTES) {
    return { ok: false, code: 'too_large', error: 'Selected clip is too large to auto-cut right now.' };
  }

  const raw = await readR2Range(r2, r2Key, rawStartOff, length);
  if (!raw || raw.byteLength === 0) {
    return { ok: false, code: 'not_found', error: 'Could not read audio bytes for this clip.' };
  }

  // Align start to the first valid MPEG Layer III frame sync (`0xFFE*` / `0xFFF*`)
  let syncOff = 0;
  const maxProbe = Math.min(raw.byteLength - 4, 8192);
  for (let i = 0; i < maxProbe; i++) {
    if (raw[i] === 0xff && (raw[i + 1] & 0xe0) === 0xe0 && (raw[i + 1] & 0x06) === 0x02) {
      syncOff = i;
      break;
    }
  }

  return {
    ok: true,
    bytes: raw.subarray(syncOff),
    mimeType: 'audio/mpeg',
    durationSec: clampedEnd - clampedStart,
    actualStartSec: clampedStart,
    actualEndSec: clampedEnd,
  };
}
