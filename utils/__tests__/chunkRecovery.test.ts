import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_CHUNK_RELOAD_COOLDOWN_MS,
  STALE_CHUNK_RELOAD_KEY,
  isChunkReloadInProgress,
  isStaleChunkError,
  resetChunkReloadInProgressForTest,
  tryReloadForStaleChunk,
} from '../chunkRecovery';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    dump: () => Object.fromEntries(data.entries()),
  };
}

describe('chunkRecovery', () => {
  beforeEach(() => {
    resetChunkReloadInProgressForTest();
  });

  it('recognizes stale dynamic import and MIME mismatch errors across browsers', () => {
    expect(isStaleChunkError(new TypeError('Failed to fetch dynamically imported module: https://spacepipe.app/assets/RSSPreview-123.js'))).toBe(true);
    expect(isStaleChunkError(new Error('error loading dynamically imported module: /assets/app.js'))).toBe(true);
    expect(isStaleChunkError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleChunkError(new Error('Unable to preload CSS for /assets/style-abc.css'))).toBe(true);
    expect(isStaleChunkError(new Error('Loading chunk 42 failed.'))).toBe(true);
    expect(isStaleChunkError({ name: 'ChunkLoadError', message: 'Network hiccup' })).toBe(true);
    expect(
      isStaleChunkError(
        new Error('Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of "text/html".')
      )
    ).toBe(true);
    expect(
      isStaleChunkError(
        new Error('Expected a JavaScript-or-Wasm module script but the server responded with text/html')
      )
    ).toBe(true);
  });

  it('ignores normal runtime errors and empty inputs', () => {
    expect(isStaleChunkError(null)).toBe(false);
    expect(isStaleChunkError(undefined)).toBe(false);
    expect(isStaleChunkError('')).toBe(false);
    expect(isStaleChunkError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isStaleChunkError(new Error('Network request failed with status 500'))).toBe(false);
  });

  it('reloads once per cooldown window and allows retry after cooldown expires', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const t0 = 1_700_000_000_000;

    expect(tryReloadForStaleChunk({ storage, reload, now: t0 })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(t0));

    // Inside cooldown -> blocked so we can never loop infinitely
    expect(
      tryReloadForStaleChunk({
        storage,
        reload,
        now: t0 + STALE_CHUNK_RELOAD_COOLDOWN_MS - 1,
      })
    ).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After cooldown -> allowed again
    expect(
      tryReloadForStaleChunk({
        storage,
        reload,
        now: t0 + STALE_CHUNK_RELOAD_COOLDOWN_MS,
      })
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('fails closed without reloading when sessionStorage is missing or throws', () => {
    const reload = vi.fn();
    expect(tryReloadForStaleChunk({ storage: null, reload, now: 1_700_000_000_000 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    const brokenStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(tryReloadForStaleChunk({ storage: brokenStorage, reload, now: 1_700_000_000_000 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    const unreadableStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: vi.fn(),
    };
    expect(tryReloadForStaleChunk({ storage: unreadableStorage, reload, now: 1_700_000_000_000 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('treats corrupted stored timestamps as expired and safely reloads once', () => {
    const storage = createMemoryStorage();
    storage.setItem(STALE_CHUNK_RELOAD_KEY, 'not-a-timestamp');
    const reload = vi.fn();

    expect(tryReloadForStaleChunk({ storage, reload, now: 1_700_000_000_000 })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(isChunkReloadInProgress()).toBe(true);
  });

  it('tracks in-page reload state and resets if reload throws', () => {
    const storage = createMemoryStorage();
    expect(isChunkReloadInProgress()).toBe(false);

    const failingReload = vi.fn(() => {
      throw new Error('Reload blocked');
    });
    expect(tryReloadForStaleChunk({ storage, reload: failingReload, now: 1_700_000_000_000 })).toBe(false);
    expect(isChunkReloadInProgress()).toBe(false);

    const okReload = vi.fn();
    expect(
      tryReloadForStaleChunk({
        storage,
        reload: okReload,
        now: 1_700_000_000_000 + STALE_CHUNK_RELOAD_COOLDOWN_MS,
      })
    ).toBe(true);
    expect(isChunkReloadInProgress()).toBe(true);
  });
});
