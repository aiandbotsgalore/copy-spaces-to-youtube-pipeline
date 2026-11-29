import { describe, expect, it } from 'vitest';
import {
  AUDIO_PROXY_PATH,
  resolveAudioSliceTarget,
  mapEpisodeRangeToBufferRange,
} from '../audioUrl';
import { readResponseWithinByteLimit } from '../audioPeaks';
import { createPlayerTimeStore } from '../../contexts/PlayerContext';

describe('audio slice coordinate mapping', () => {
  const GH_MP3 = 'https://github.com/o/r/releases/download/tag1/space.mp3';

  it('uses local frame-accurate FFmpeg proxy and exact origin when requireExact is true', () => {
    const plan = resolveAudioSliceTarget(GH_MP3, 1200, 1215, {
      durationSec: 7200,
      requireExact: true,
      pageOrigin: 'http://localhost:5000',
    });
    expect(plan.isSliced).toBe(true);
    expect(plan.isApproximateByteRange).toBe(false);
    expect(plan.url.startsWith(`${AUDIO_PROXY_PATH}?`)).toBe(true);
    expect(plan.sliceOriginSec).toBe(1200);

    const mapped = mapEpisodeRangeToBufferRange(1200, 1215, plan.sliceOriginSec, 15.05);
    expect(mapped).toEqual({ localStart: 0, localEnd: 15 });
  });

  it('maps trimmed episode handles onto buffer time regardless of cached vs pre-roll slice origin', () => {
    // Full cached episode buffer (origin 0s)
    expect(mapEpisodeRangeToBufferRange(1200, 1215, 0, 7200)).toEqual({
      localStart: 1200,
      localEnd: 1215,
    });

    // Edge-style pre-roll slice (0.8s pre-roll before view window start 1190s)
    const edgeMapped = mapEpisodeRangeToBufferRange(1200, 1215, 1189.2, 40);
    expect(edgeMapped.localStart).toBeCloseTo(10.8, 5);
    expect(edgeMapped.localEnd).toBeCloseTo(25.8, 5);
  });
});

describe('audioPeaks streaming byte ceiling', () => {
  it('aborts chunked responses lacking Content-Length when streamed bytes exceed limit', async () => {
    const chunks = [
      new Uint8Array(600),
      new Uint8Array(600),
      new Uint8Array(600),
    ];
    let idx = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < chunks.length) {
          controller.enqueue(chunks[idx++]);
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(stream, { status: 200 });
    const ctl = new AbortController();

    await expect(readResponseWithinByteLimit(res, 1024, ctl)).rejects.toThrow(/exceeded 1024-byte/i);
    expect(ctl.signal.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('aborts immediately when Content-Length exceeds limit', async () => {
    const res = new Response(new Uint8Array(10), {
      status: 200,
      headers: { 'content-length': '50000000' },
    });
    const ctl = new AbortController();
    await expect(readResponseWithinByteLimit(res, 2048, ctl)).rejects.toThrow(/exceeds 2048-byte/i);
    expect(ctl.signal.aborted).toBe(true);
  });

  it('reassembles streamed chunks cleanly within limit', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const res = new Response(stream, { status: 200 });
    const ctl = new AbortController();
    const buf = await readResponseWithinByteLimit(res, 1024, ctl);
    expect(Array.from(new Uint8Array(buf))).toEqual([1, 2, 3, 4, 5]);
    expect(ctl.signal.aborted).toBe(false);
  });
});

describe('PlayerContext external time store', () => {
  it('notifies subscribers only when time or duration actually changes', () => {
    const store = createPlayerTimeStore();
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications++;
    });

    store.set(0, 0);
    expect(notifications).toBe(0);

    store.set(12.5, 3600);
    expect(notifications).toBe(1);
    expect(store.getSnapshot()).toEqual({ currentTime: 12.5, duration: 3600 });

    store.set(12.5, 3600);
    expect(notifications).toBe(1);

    unsub();
    store.set(20, 3600);
    expect(notifications).toBe(1);
  });
});
