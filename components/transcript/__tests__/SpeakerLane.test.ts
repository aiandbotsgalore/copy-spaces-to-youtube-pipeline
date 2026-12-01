import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpeakerLane, paintSpeakerTimeline, type LaneTurn } from '../SpeakerLane';
import { openFtsDatabase } from '../../../workers/fts-worker';

describe('SpeakerLane canvas LOD timeline', () => {
  it('renders a single canvas and zero per-turn div elements even for 40,000 turns', () => {
    const turns: LaneTurn[] = Array.from({ length: 40_000 }, (_, i) => ({
      id: `t-${i}`,
      startSec: i * 1.1,
      endSec: i * 1.1 + 0.9,
      speaker: i % 2 === 0 ? 'Logan' : 'Angela',
    }));

    const html = renderToStaticMarkup(
      React.createElement(SpeakerLane, {
        turns,
        duration: 44_000,
        currentTime: 120,
        speakerFilter: 'ALL',
        getDotClass: (spk: string) => (spk === 'Logan' ? 'bg-indigo-400' : 'bg-rose-400'),
        onSeek: () => {},
      })
    );

    const canvasMatches = html.match(/<canvas\b/g) || [];
    const divMatches = html.match(/<div\b/g) || [];
    expect(canvasMatches).toHaveLength(1);
    // Outer padding wrapper + slider wrapper + static playhead div = 3 divs (never 40,000 turn divs)
    expect(divMatches.length).toBeLessThanOrEqual(4);
  });

  it('coalesces turns into pixelToTurn lookup map and batches fill calls per speaker color', () => {
    const fillCalls: number[] = [];
    const rectCalls: number[] = [];
    const ctxMock = {
      scale: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(() => rectCalls.push(1)),
      fill: vi.fn(() => fillCalls.push(1)),
      globalAlpha: 1,
      fillStyle: '#000',
    };
    const canvasMock = {
      clientWidth: 1000,
      clientHeight: 56,
      width: 0,
      height: 0,
      getContext: () => ctxMock,
    } as unknown as HTMLCanvasElement;

    const turns: LaneTurn[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `t-${i}`,
      startSec: i,
      endSec: i + 0.8,
      speaker: i % 2 === 0 ? 'Logan' : 'Angela',
    }));

    const map = paintSpeakerTimeline(
      canvasMock,
      turns,
      10_000,
      'ALL',
      (spk) => (spk === 'Logan' ? 'bg-indigo-400' : 'bg-rose-400')
    );

    expect(map.length).toBe(1000);
    expect(map[0]).toBeGreaterThanOrEqual(0);
    expect(map[500]).toBeGreaterThan(4000);
    // Batched once per distinct speaker/alpha color style instead of 10,000 draw calls
    expect(fillCalls.length).toBe(2);
    expect(rectCalls.length).toBeLessThanOrEqual(2000);
  });
});

describe('openFtsDatabase OPFS SAHPool multi-tab fallback', () => {
  it('uses :memory: cleanly without throwing when OPFS pool lock is held by another tab', async () => {
    const installSpy = vi.fn();
    const memInstances: Array<{ dsn: string; mode: string }> = [];
    const sqliteMock = {
      installOpfsSAHPoolVfs: installSpy,
      oo1: {
        DB: class {
          constructor(dsn: string, mode: string) {
            memInstances.push({ dsn, mode });
          }
        },
      },
    };

    const origLocks = (globalThis as any).navigator?.locks;
    const locksStub = {
      request: (_name: string, _opts: unknown, cb: (lock: null) => void) => Promise.resolve(cb(null)),
    };
    vi.stubGlobal('navigator', { ...(globalThis as any).navigator, locks: locksStub });
    try {
      const opened = await openFtsDatabase(sqliteMock);
      expect(opened.storageMode).toBe('memory-fallback');
      expect(installSpy).not.toHaveBeenCalled();
      expect(memInstances).toEqual([{ dsn: ':memory:', mode: 'c' }]);
    } finally {
      vi.stubGlobal('navigator', origLocks ? { ...(globalThis as any).navigator, locks: origLocks } : (globalThis as any).navigator);
    }
  });
});
