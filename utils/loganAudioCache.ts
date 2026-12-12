/**
 * Shared client-side audio clip cache & single-active-player controller for Logan Mentions.
 *
 * Design guarantees:
 * - Uses frame-accurate local FFmpeg + R2 CDN `/api/montage/audio?url=...&start=...&end=...`
 *   slices (never HEAD-request myths; real GET into an LRU Blob URL cache).
 * - Supports BOTH hover prewarming (priority) and bounded visible prefetch (next 1-2 clips),
 *   with AbortController cancellation whenever the user scrolls past or switches clips.
 * - Strictly ONE active clip plays at a time; starting a clip stops any prior clip cleanly.
 * - Exposes exact current episode timestamp so "Continue in Full Space" hands off to
 *   PlayerContext without ever restarting from 0:00.
 */

import { AUDIO_PROXY_PATH, isPlaceholderAudioUrl } from './audioUrl';
import { ensureR2StreamsLoaded, resolveR2StreamUrl } from './r2AudioStreams';
import { resolveStitchedPartIndex, type StitchedAudioPart } from '../contexts/PlayerContext';

export interface ClipRequest {
  clipKey: string;
  audioUrl: string;
  parts?: StitchedAudioPart[];
  startSec: number;
  endSec: number;
}

export type InlineClipStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface InlineClipSnapshot {
  activeClipKey: string | null;
  status: InlineClipStatus;
  clipStartSec: number;
  clipEndSec: number;
  currentOffsetSec: number;
  durationSec: number;
  error: string | null;
}

const MAX_CACHED_BLOBS = 32;
const MAX_CONCURRENT_PREFETCH = 1;

function resolveClipTarget(req: ClipRequest): { targetUrl: string; localStart: number; durationSec: number } | null {
  let targetUrl = req.audioUrl;
  let localStart = Math.max(0, Number.isFinite(req.startSec) ? req.startSec : 0);
  const rawDur = Math.max(3, Math.min(120, (req.endSec || localStart + 12) - localStart));

  if (req.parts && req.parts.length > 0) {
    const resolved = resolveStitchedPartIndex(req.parts, localStart);
    targetUrl = resolved.part.audioUrl || targetUrl;
    localStart = resolved.localSec;
  }

  if (!targetUrl || isPlaceholderAudioUrl(targetUrl)) return null;
  return { targetUrl, localStart, durationSec: rawDur };
}

export function buildClipProxyUrl(req: ClipRequest): string | null {
  const resolved = resolveClipTarget(req);
  if (!resolved) return null;

  const params = new URLSearchParams({
    url: resolved.targetUrl,
    start: resolved.localStart.toFixed(2),
    end: (resolved.localStart + resolved.durationSec).toFixed(2),
  });
  return `${AUDIO_PROXY_PATH}?${params.toString()}`;
}

class LoganAudioManager {
  private blobCache = new Map<string, string>(); // proxyUrl -> objectURL (LRU via Map order)
  private inFlight = new Map<string, { controller: AbortController; promise: Promise<string>; priority: boolean }>();
  private activeBackgroundPrefetches = 0;

  private audio: HTMLAudioElement | null = null;
  private activeDirectSrc: string | null = null;
  private activeDirectLocalStart = 0;
  private activeDirectLocalEnd = 0;
  private playSeq = 0;
  private listeners = new Set<() => void>();
  private snapshot: InlineClipSnapshot = {
    activeClipKey: null,
    status: 'idle',
    clipStartSec: 0,
    clipEndSec: 0,
    currentOffsetSec: 0,
    durationSec: 0,
    error: null,
  };

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): InlineClipSnapshot => this.snapshot;

  private emit(patch: Partial<InlineClipSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach(fn => fn());
  }

  private getAudioEl(): HTMLAudioElement {
    if (!this.audio) {
      const el = new Audio();
      el.preload = 'auto';
      el.addEventListener('timeupdate', () => {
        if (this.snapshot.activeClipKey) {
          if (this.activeDirectSrc) {
            const ct = el.currentTime || 0;
            const offset = Math.max(0, ct - this.activeDirectLocalStart);
            const clipDur = Math.max(1, this.activeDirectLocalEnd - this.activeDirectLocalStart);
            if (ct >= this.activeDirectLocalEnd - 0.08 && !el.paused) {
              el.pause();
              this.emit({
                status: 'paused',
                currentOffsetSec: clipDur,
                durationSec: clipDur,
              });
              return;
            }
            this.emit({
              currentOffsetSec: Math.min(clipDur, offset),
              durationSec: clipDur,
            });
            return;
          }
          this.emit({
            currentOffsetSec: el.currentTime || 0,
            durationSec: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : this.snapshot.durationSec,
          });
        }
      });
      el.addEventListener('playing', () => {
        if (this.snapshot.activeClipKey) {
          const clipDur = this.activeDirectSrc
            ? Math.max(1, this.activeDirectLocalEnd - this.activeDirectLocalStart)
            : Number.isFinite(el.duration) && el.duration > 0
              ? el.duration
              : this.snapshot.durationSec;
          this.emit({
            status: 'playing',
            durationSec: clipDur,
            error: null,
          });
        }
      });
      el.addEventListener('pause', () => {
        if (this.snapshot.activeClipKey && !el.ended && this.snapshot.status === 'playing') {
          this.emit({ status: 'paused' });
        }
      });
      el.addEventListener('ended', () => {
        if (this.snapshot.activeClipKey) {
          this.emit({
            status: 'paused',
            currentOffsetSec: Number.isFinite(el.duration) ? el.duration : this.snapshot.durationSec,
          });
        }
      });
      el.addEventListener('error', () => {
        if (this.snapshot.activeClipKey) {
          this.emit({ status: 'error', error: 'Could not load audio clip.' });
        }
      });
      this.audio = el;
    }
    return this.audio;
  }

  private putBlob(proxyUrl: string, blobUrl: string) {
    if (this.blobCache.has(proxyUrl)) {
      this.blobCache.delete(proxyUrl);
    }
    this.blobCache.set(proxyUrl, blobUrl);
    while (this.blobCache.size > MAX_CACHED_BLOBS) {
      const oldestKey = this.blobCache.keys().next().value;
      if (!oldestKey) break;
      const oldUrl = this.blobCache.get(oldestKey);
      this.blobCache.delete(oldestKey);
      if (oldUrl) {
        try {
          URL.revokeObjectURL(oldUrl);
        } catch {
          // ignore
        }
      }
    }
  }

  private fetchClipBlob(proxyUrl: string, priority: boolean): Promise<string> {
    const cached = this.blobCache.get(proxyUrl);
    if (cached) {
      // Touch LRU
      this.blobCache.delete(proxyUrl);
      this.blobCache.set(proxyUrl, cached);
      return Promise.resolve(cached);
    }

    const existing = this.inFlight.get(proxyUrl);
    if (existing) {
      if (priority) existing.priority = true;
      return existing.promise;
    }

    if (!priority && this.activeBackgroundPrefetches >= MAX_CONCURRENT_PREFETCH) {
      return Promise.reject(new Error('prefetch_busy'));
    }

    const controller = new AbortController();
    if (!priority) this.activeBackgroundPrefetches += 1;

    const promise = fetch(proxyUrl, { signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (blob.size < 256) throw new Error('Empty audio slice');
        const objUrl = URL.createObjectURL(blob);
        this.putBlob(proxyUrl, objUrl);
        return objUrl;
      })
      .finally(() => {
        this.inFlight.delete(proxyUrl);
        if (!priority) {
          this.activeBackgroundPrefetches = Math.max(0, this.activeBackgroundPrefetches - 1);
        }
      });

    this.inFlight.set(proxyUrl, { controller, promise, priority });
    return promise;
  }

  /** Hover or bounded visible prewarm — skipped when fast-start R2 stream is available (already instant). */
  prewarm(req: ClipRequest, priority = false): void {
    const resolved = resolveClipTarget(req);
    if (!resolved) return;
    if (resolveR2StreamUrl(resolved.targetUrl)) return;
    const proxyUrl = buildClipProxyUrl(req);
    if (!proxyUrl || this.blobCache.has(proxyUrl) || this.inFlight.has(proxyUrl)) return;
    this.fetchClipBlob(proxyUrl, priority).catch(() => {
      // Silent ignore for aborted/busy prefetches
    });
  }

  /** Cancels all non-priority background prefetches so a user click gets 100% bandwidth. */
  private cancelAllBackgroundPrefetches(): void {
    for (const entry of this.inFlight.values()) {
      if (!entry.priority) {
        try {
          entry.controller.abort();
        } catch {
          // ignore
        }
      }
    }
  }

  /** Cancels non-priority background prefetches not in `keepProxyUrls`. */
  cancelBackgroundPrefetchesExcept(keepRequests: ClipRequest[]): void {
    const keepUrls = new Set<string>();
    for (const r of keepRequests) {
      const u = buildClipProxyUrl(r);
      if (u) keepUrls.add(u);
    }
    for (const [url, entry] of this.inFlight.entries()) {
      if (!entry.priority && !keepUrls.has(url)) {
        try {
          entry.controller.abort();
        } catch {
          // ignore
        }
      }
    }
  }

  async playClip(req: ClipRequest, onBeforePlay?: () => void): Promise<void> {
    const resolved = resolveClipTarget(req);
    const proxyUrl = buildClipProxyUrl(req);
    if (!resolved || !proxyUrl) {
      this.emit({
        activeClipKey: req.clipKey,
        status: 'error',
        error: 'Audio file is unavailable for this Space.',
      });
      return;
    }

    const el = this.getAudioEl();

    // Toggle pause/resume if clicking the exact same active clip
    if (this.snapshot.activeClipKey === req.clipKey && (this.snapshot.status === 'playing' || this.snapshot.status === 'paused')) {
      if (this.snapshot.status === 'playing') {
        el.pause();
        this.emit({ status: 'paused' });
      } else {
        onBeforePlay?.();
        try {
          if (this.activeDirectSrc) {
            if (el.currentTime >= this.activeDirectLocalEnd - 0.15 || el.ended) {
              el.currentTime = this.activeDirectLocalStart;
            }
          } else if (el.ended) {
            el.currentTime = 0;
          }
          await el.play();
          this.emit({ status: 'playing', error: null });
        } catch {
          this.emit({ status: 'error', error: 'Browser blocked audio playback.' });
        }
      }
      return;
    }

    // Stop any previous clip and cancel background prefetches immediately so this click gets 100% bandwidth
    const seq = ++this.playSeq;
    el.pause();
    this.cancelAllBackgroundPrefetches();
    onBeforePlay?.();

    const approxDur = Math.max(1, resolved.durationSec);
    this.emit({
      activeClipKey: req.clipKey,
      status: 'loading',
      clipStartSec: Math.max(0, req.startSec),
      clipEndSec: Math.max(req.startSec + 1, req.startSec + approxDur),
      currentOffsetSec: 0,
      durationSec: approxDur,
      error: null,
    });

    // Ensure R2 fast-start .m4a manifest is loaded before choosing direct vs proxy path
    await ensureR2StreamsLoaded();
    if (seq !== this.playSeq) return;

    const r2StreamUrl = resolveR2StreamUrl(resolved.targetUrl);
    if (r2StreamUrl) {
      try {
        const localStart = resolved.localStart;
        const localEnd = resolved.localStart + resolved.durationSec;
        const sameSource = this.activeDirectSrc === r2StreamUrl && el.readyState >= 1;
        this.activeDirectSrc = r2StreamUrl;
        this.activeDirectLocalStart = localStart;
        this.activeDirectLocalEnd = localEnd;

        if (!sameSource) {
          el.src = r2StreamUrl;
          await new Promise<void>((resolveReady, rejectReady) => {
            const onReady = () => {
              cleanup();
              resolveReady();
            };
            const onErr = () => {
              cleanup();
              rejectReady(new Error('R2 fast-start audio failed to load metadata'));
            };
            const timer = window.setTimeout(() => {
              cleanup();
              rejectReady(new Error('Timed out loading R2 audio metadata'));
            }, 15000);
            const cleanup = () => {
              window.clearTimeout(timer);
              el.removeEventListener('loadedmetadata', onReady);
              el.removeEventListener('canplay', onReady);
              el.removeEventListener('error', onErr);
            };
            el.addEventListener('loadedmetadata', onReady, { once: true });
            el.addEventListener('canplay', onReady, { once: true });
            el.addEventListener('error', onErr, { once: true });
            el.load();
          });
          if (seq !== this.playSeq) return;
        }

        el.currentTime = localStart;
        await el.play();
        if (seq !== this.playSeq) {
          el.pause();
          return;
        }
        this.emit({
          status: 'playing',
          durationSec: approxDur,
          error: null,
        });
        return;
      } catch {
        if (seq !== this.playSeq) return;
        // Fall through cleanly to proxy path if R2 direct play failed
        this.activeDirectSrc = null;
      }
    }

    try {
      this.activeDirectSrc = null;
      const blobUrl = await this.fetchClipBlob(proxyUrl, true);
      if (seq !== this.playSeq) return; // superseded by newer play request
      el.src = blobUrl;
      el.currentTime = 0;
      await el.play();
      if (seq !== this.playSeq) {
        el.pause();
        return;
      }
      this.emit({
        status: 'playing',
        durationSec: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : approxDur,
        error: null,
      });
    } catch (err) {
      if (seq !== this.playSeq) return;
      const msg = err instanceof Error && err.name === 'AbortError' ? null : 'Could not load audio clip.';
      this.emit({ status: 'error', error: msg });
    }
  }

  seekRelative(offsetSec: number): void {
    const el = this.audio;
    if (!el || !this.snapshot.activeClipKey) return;
    const clamped = Math.max(0, Math.min(this.snapshot.durationSec || 120, offsetSec));
    el.currentTime = this.activeDirectSrc ? this.activeDirectLocalStart + clamped : clamped;
    this.emit({ currentOffsetSec: clamped });
  }

  /** Returns the exact absolute timestamp inside the episode where playback currently is. */
  getCurrentEpisodeTimestamp(): number {
    return this.snapshot.clipStartSec + (this.snapshot.currentOffsetSec || 0);
  }

  stop(): void {
    this.playSeq += 1;
    if (this.audio) {
      try {
        this.audio.pause();
      } catch {
        // ignore
      }
    }
    if (this.snapshot.activeClipKey !== null || this.snapshot.status !== 'idle') {
      this.emit({
        activeClipKey: null,
        status: 'idle',
        currentOffsetSec: 0,
        error: null,
      });
    }
  }
}

export const loganAudioManager = new LoganAudioManager();
