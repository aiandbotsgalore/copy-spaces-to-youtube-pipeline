/**
 * Web Worker-Offloaded SQLite WASM FTS5 Full-Text Search Engine
 * Backed by OPFS for persistence across 881+ episodes and 1,087,688 transcript turns.
 */

import {
  parseGoogleQuery,
  hasActiveQuery,
  evaluateTurnMatch,
  highlightTranscriptMatches,
  renderTranscriptMatch,
  extractSpeakerPrefix,
} from './transcriptSearch';

export type { SearchQueryAST, ParsedSpeakerQuery, RelevantSpanInput, FocusSegment } from './transcriptSearch';
export {
  parseGoogleQuery,
  escapeRegex,
  evaluateTurnMatch,
  hasActiveQuery,
  highlightTranscriptMatches,
  renderTranscriptMatch,
  extractSpeakerPrefix,
  normalizeSpeakerName,
  isNormalizedSpeakerMatch,
  partitionTextWithFocusSpans,
  renderTranscriptWithContextFocus,
} from './transcriptSearch';

export interface WorkerSearchParams {
  query: string;
  episodeId?: string | number;
  episodeIds?: (string | number)[];
  speakerFilter?: string | null;
  tagFilter?: string | null;
  tagFilters?: string[] | null;
  limit?: number;
  categoryKeywords?: string[];
  mentionKeywords?: string[];
  mentionId?: string;
}

export interface WorkerSearchEpisode {
  release_id: number;
  release_tag: string;
  title: string;
  published_at: string;
  audio_url: string;
  segments: {
    speaker: string;
    start: number;
    end: number | null;
    text: string;
    words?: { word: string; start: number; end: number }[];
  }[];
}

export interface WorkerSearchResult {
  turn_id: string;
  episode_id: string | number;
  speaker: string;
  text: string;
  start_time: number;
  end_time: number | null;
  rank: number;
  id: string;
  startSec: number;
  endSec: number | null;
  release_id: number | string;
  release_tag: string;
  title?: string;
  published_at?: string;
  audio_url?: string;
  segment: {
    speaker: string;
    start: number;
    end: number | null;
    text: string;
    words?: { word: string; start: number; end: number }[];
  };
  segmentIndex?: number;
}

export class SearchWorkerClient {
  private worker: Worker | null = null;
  private nextSearchId = 1;
  private pendingResolvers = new Map<number, (results: WorkerSearchResult[]) => void>();
  private isReady = false;
  private storageMode: 'opfs-sahpool' | 'memory-fallback' = 'memory-fallback';
  private episodesMeta = new Map<string | number, { title: string; published_at: string; audio_url: string; release_tag?: string }>();
  private tagToEpisodeId = new Map<string, string | number>();

  private flushPendingResolvers(emptyResult: WorkerSearchResult[] = []): void {
    for (const resolve of this.pendingResolvers.values()) {
      resolve(emptyResult);
    }
    this.pendingResolvers.clear();
  }

  constructor() {
    try {
      if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
        this.worker = new Worker(new URL('../workers/fts-worker.ts', import.meta.url), {
          type: 'module',
        });

        this.worker.onmessage = (e: MessageEvent) => {
          const data = e.data;
          if (!data) return;

          if (data.type === 'READY') {
            this.isReady = true;
            if (data.storageMode === 'opfs-sahpool' || data.storageMode === 'memory-fallback') {
              this.storageMode = data.storageMode;
            }
          } else if (data.type === 'BATCH_INGEST_COMPLETE' || data.type === 'INDEXED') {
            this.isReady = true;
          } else if (data.type === 'SEARCH_RESULTS' || data.type === 'RESULTS') {
            const resolver = this.pendingResolvers.get(data.id);
            if (resolver) {
              const enriched = (data.results || []).map((r: any, idx: number) => {
                const meta = this.episodesMeta.get(r.episode_id) || this.episodesMeta.get(Number(r.episode_id));
                return {
                  ...r,
                  release_tag: meta?.release_tag || r.release_tag,
                  title: r.title || meta?.title || '',
                  published_at: r.published_at || meta?.published_at || '',
                  audio_url: r.audio_url || meta?.audio_url || '',
                  segmentIndex: r.segmentIndex ?? idx,
                };
              });
              resolver(enriched);
              this.pendingResolvers.delete(data.id);
            }
          } else if (data.type === 'ERROR') {
            console.warn('[SearchWorkerClient] Worker error:', data.error);
            if (typeof data.id === 'number') {
              const resolver = this.pendingResolvers.get(data.id);
              if (resolver) {
                resolver([]);
                this.pendingResolvers.delete(data.id);
              }
            } else {
              this.flushPendingResolvers([]);
            }
          }
        };

        this.worker.onerror = (err: ErrorEvent) => {
          console.warn('[SearchWorkerClient] Unhandled worker error:', err?.message || err);
          this.flushPendingResolvers([]);
        };

        // Boot SQLite WASM and initialize schema
        this.worker.postMessage({ type: 'INIT' });
      }
    } catch (err) {
      console.warn('Web Workers not supported or blocked, falling back to main-thread search:', err);
      this.worker = null;
    }
  }

  public index(episodes: WorkerSearchEpisode[] | any[]): void {
    if (!this.worker || !episodes) return;
    for (const ep of episodes) {
      const epId = ep.release_id ?? ep.release_tag;
      if (epId !== undefined && epId !== null && epId !== '') {
        const meta = {
          title: ep.title,
          published_at: ep.published_at,
          audio_url: ep.audio_url,
          release_tag: ep.release_tag,
        };
        this.episodesMeta.set(epId, meta);
        this.episodesMeta.set(String(epId), meta);
        if (ep.release_tag) {
          this.episodesMeta.set(ep.release_tag, meta);
          this.tagToEpisodeId.set(ep.release_tag, epId);
        }
      }
    }
    this.worker.postMessage({ type: 'BATCH_INGEST', episodes });
  }

  public batchIngestTurns(turns: any[], episodeId?: string | number): void {
    if (!this.worker) return;
    this.worker.postMessage({ type: 'BATCH_INGEST', turns, episodeId });
  }

  public deleteEpisode(episodeId: string | number): void {
    if (!this.worker) return;
    this.worker.postMessage({ type: 'DELETE_EPISODE', episodeId });
  }

  public search(params: WorkerSearchParams): Promise<WorkerSearchResult[]> {
    if (!this.worker) {
      return Promise.resolve([]);
    }

    const resolvedEpisodeId =
      params.episodeId ??
      (params.tagFilter ? (this.tagToEpisodeId.get(params.tagFilter) ?? params.tagFilter) : undefined);

    let resolvedEpisodeIds: (string | number)[] | undefined = params.episodeIds;
    if (!resolvedEpisodeIds && Array.isArray(params.tagFilters)) {
      const idSet = new Set<string | number>();
      for (const tag of params.tagFilters) {
        const mapped = this.tagToEpisodeId.get(tag);
        if (mapped !== undefined) idSet.add(mapped);
        idSet.add(tag);
      }
      resolvedEpisodeIds = Array.from(idSet);
    }

    const searchId = this.nextSearchId++;
    return new Promise((resolve) => {
      this.pendingResolvers.set(searchId, resolve);
      this.worker!.postMessage({
        type: 'SEARCH',
        id: searchId,
        query: params.query,
        episodeId: resolvedEpisodeId,
        episodeIds: resolvedEpisodeIds,
        speaker: params.speakerFilter,
        limit: params.limit || 50,
        categoryKeywords: params.categoryKeywords,
        mentionKeywords: params.mentionKeywords,
        mentionId: params.mentionId,
      });
    });
  }

  public isAvailable(): boolean {
    return this.worker !== null;
  }

  public getStorageMode(): 'opfs-sahpool' | 'memory-fallback' {
    return this.storageMode;
  }

  public terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.flushPendingResolvers([]);
  }
}
