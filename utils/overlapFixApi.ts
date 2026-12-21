import { clearEpisodeTranscriptCache, seedEpisodeTranscriptCache } from './transcriptData';

export const OVERLAP_WORKER_BASE = __PUBLIC_BUILD__
  ? ''
  : 'https://spacepipe-search.edge-slicer.workers.dev';

export interface OverlapContextTurn {
  speaker: string;
  text: string;
}

export interface OverlapTurnResult {
  speaker: string;
  voice_profile: string;
  start_offset_sec: number;
  end_offset_sec: number;
  abs_start_sec: number;
  abs_end_sec: number;
  abs_start_hms: string;
  abs_end_hms: string;
  overlaps_previous: boolean;
  text: string;
}

export interface FixOverlapResponse {
  ok?: boolean;
  model?: string;
  speakers_detected?: number;
  overlap_summary?: string;
  clip_start_sec?: number;
  clip_end_sec?: number;
  turns: OverlapTurnResult[];
  error?: string;
}

export function isLocalDevOrigin(): boolean {
  if (typeof window === 'undefined' || !window.location?.hostname) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(window.location.hostname);
}

export async function requestOverlapFix(params: {
  audioUrl: string;
  startSec: number;
  endSec: number;
  padSec?: number;
  episodeDurationSec?: number;
  contextBefore?: OverlapContextTurn[];
  contextAfter?: OverlapContextTurn[];
  speakerHints?: string[];
  githubToken?: string;
  signal?: AbortSignal;
}): Promise<FixOverlapResponse> {
  const local = isLocalDevOrigin();
  const endpoint = local ? '/api/fix-overlap' : `${OVERLAP_WORKER_BASE}/api/fix-overlap`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = (params.githubToken || '').trim();
  if (!local) {
    if (!token) {
      throw new Error('Add your GitHub token in Settings to run Fix Overlap on the live site.');
    }
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal: params.signal,
    body: JSON.stringify({
      audioUrl: params.audioUrl,
      startSec: params.startSec,
      endSec: params.endSec,
      padSec: params.padSec ?? 2.5,
      episodeDurationSec: params.episodeDurationSec,
      contextBefore: params.contextBefore,
      contextAfter: params.contextAfter,
      speakerHints: params.speakerHints,
    }),
  });

  const raw = await res.text();
  let parsed: FixOverlapResponse | null = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Unexpected response from overlap fixer (HTTP ${res.status}): ${raw.slice(0, 160)}`);
  }

  if (!res.ok || !parsed || parsed.ok === false || !Array.isArray(parsed.turns)) {
    throw new Error(parsed?.error || `Overlap fix failed (HTTP ${res.status})`);
  }
  return parsed;
}

export async function syncSavedEpisodeTranscript(params: {
  releaseTag?: string;
  jsonText: string;
  githubToken?: string;
}): Promise<{ r2Synced: boolean; localSaved: boolean; warning?: string }> {
  const tag = (params.releaseTag || '').trim();
  if (!tag) return { r2Synced: false, localSaved: false };

  seedEpisodeTranscriptCache(tag, params.jsonText);

  let localSaved = false;
  if (isLocalDevOrigin()) {
    try {
      const localRes = await fetch('/api/save-local-transcript', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ releaseTag: tag, jsonText: params.jsonText }),
      });
      localSaved = localRes.ok;
    } catch {
      localSaved = false;
    }
  }

  const token = (params.githubToken || '').trim();
  if (!token) {
    return { r2Synced: false, localSaved };
  }

  try {
    const r2Res = await fetch(`${OVERLAP_WORKER_BASE}/api/sync-episode-r2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ releaseTag: tag, jsonText: params.jsonText }),
    });
    if (!r2Res.ok) {
      const msg = await r2Res.text().catch(() => '');
      return { r2Synced: false, localSaved, warning: `R2 edge cache sync skipped (HTTP ${r2Res.status}): ${msg.slice(0, 120)}` };
    }
    return { r2Synced: true, localSaved };
  } catch (err: any) {
    return { r2Synced: false, localSaved, warning: `R2 edge cache sync skipped: ${err?.message || 'network error'}` };
  }
}

export { clearEpisodeTranscriptCache };
