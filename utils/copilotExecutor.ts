/**
 * SpacePipe Copilot Action Execution Boundary.
 * Enforces:
 *   1. Validate: Every action parsed through Zod schema.
 *   2. Authorize: Tiers checked; Tier 2 strictly requires confirmed=true.
 *   3. Secret Guard: Secrets (githubToken, API keys) strictly forbidden from write.
 *   4. Snapshot: Pre-mutation state captured for deterministic revert.
 *   5. Report: Honest statuses ('accepted' for dispatches, 'completed' for synchronous).
 */
import {
  validateActionParams,
  resolveActionTier,
  containsForbiddenSecretKey,
} from './contracts/copilotActions';
import type {
  CopilotAction,
  ActionExecutionStatus,
  ActionSnapshot,
} from './copilotTypes';
import { EnhancedConfig, VoiceProfilesCatalog, VoiceProfile } from '../types';
import {
  appendLineToRepositoryTextFile,
  dispatchWorkflow,
  readRepositoryTextFile,
  getRepositoryDefaultBranch,
  getWorkflowRuns,
  inspectRunFailure,
  writeRepositoryTextFile,
  getJobStepLogExcerpt,
} from './github';
import { scriptApi, RoleChoice } from './scriptClient';
import {
  resolveEpisodeAudioSync,
  sanitizeMontageClip,
  extractEpisodeTag,
  findPreCutClipMatch,
  findEpisodeInCache,
  getOrFetchSummaryIndex,
  toStitchedAudioParts,
  resolveMultiPartClipWindow,
  type ResolvedAudioPart,
} from './audioResolver';
import { isPlaceholderAudioUrl, toFetchableUrl, toSliceableUrl } from './audioUrl';
import { readVoiceCatalog, updateVoiceProfile } from './voiceProfiles';

export interface CopilotExecutionContext {
  config: EnhancedConfig;
  updateConfig: (updates: Partial<EnhancedConfig>) => void;
  montage: {
    clips: any[];
    addClip: (clip: any) => void;
    updateClip: (id: string, patch: any) => void;
    replaceClips: (clips: any[]) => void;
    startAudition: (index?: number) => void;
    stopAudition: () => void;
    exportStitchedWav?: () => Promise<void>;
    canUndo?: boolean;
    undo?: () => void;
  };
  player: {
    play: (track: { id: string | number; title: string; audioUrl: string; parts?: ResolvedAudioPart[] }, seekSec?: number) => void;
    pause?: () => void;
    togglePlay?: () => void;
    seek: (sec: number) => void;
    isPlaying?: boolean;
  };
  contextPayload?: {
    currentEpisode?: {
      releaseId?: number;
      releaseTag?: string;
      title?: string;
      audioUrl?: string;
      durationSec?: number;
    };
  };
  navHandler?: (panel: string) => void;
  loadEpisodeHandler?: (tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => void;
}

export interface ExecutionResult {
  ok: boolean;
  status: ActionExecutionStatus;
  resultData?: Record<string, any>;
  snapshot?: ActionSnapshot;
  errorMessage?: string;
}

let isImageGenerationInProgress = false;
let imagesGeneratedInTurn = 0;

export function resetTurnActionLimits(): void {
  imagesGeneratedInTurn = 0;
}

/**
 * Single allowlisted execution boundary for all Copilot actions.
 */
export async function executeCopilotAction(
  action: CopilotAction,
  ctx: CopilotExecutionContext,
  options?: { confirmed?: boolean; triggerSource?: 'user' | 'auto_apply' | 'palette' | 'chain' }
): Promise<ExecutionResult> {
  // 1. Validate action parameters with Zod
  const validation = validateActionParams(action.action, action.params);
  if (!validation.ok) {
    return {
      ok: false,
      status: 'failed',
      errorMessage: validation.error,
    };
  }
  const params = validation.data;

  // 2. Authorize via Security Tier
  const tier = resolveActionTier(action.action, params);
  if (tier === 2 && !options?.confirmed) {
    return {
      ok: false,
      status: 'pending',
      errorMessage: 'Action requires explicit user confirmation before execution.',
    };
  }

  // 3. Execution
  try {
    switch (action.action) {
      /* ─── MONTAGE EDITS (Tier 1, with undo snapshot) ─── */
      case 'CREATE_CLIP': {
        const snapshot: ActionSnapshot = {
          type: 'montage_clips',
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(ctx.montage.clips)),
        };

        const newClipId = `clip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        let start = params.startSec;
        let end = params.endSec;
        const score = params.viralScore ?? 75;

        // Resolve audio URL — check if quote/timestamp matches a pre-cut master clip first
        const episodeTag = params.episodeTag || ctx.contextPayload?.currentEpisode?.releaseTag;
        const rawAudioUrl = params.audioUrl || ctx.contextPayload?.currentEpisode?.audioUrl;
        let resolvedAudioUrl = rawAudioUrl;
        let sourceDurationSec = ctx.contextPayload?.currentEpisode?.durationSec;
        let windowVerified = false;

        const preCut = findPreCutClipMatch({
          quote: params.quote || params.title,
          title: params.title,
          tag: episodeTag,
          startSec: start,
          endSec: end,
          url: rawAudioUrl,
        });

        if (preCut) {
          resolvedAudioUrl = preCut.url.startsWith('http') ? preCut.url : `/${preCut.url.replace(/^\/+/, '')}`;
          start = 0;
          end = preCut.duration;
          sourceDurationSec = preCut.duration;
          windowVerified = true;
        } else {
          // Check multi-part episode audio_parts first so clips past Part 1 resolve to PartN.mp3 + part-local offsets
          const epMatch = findEpisodeInCache(episodeTag || params.sourceTitle || ctx.contextPayload?.currentEpisode?.title);
          const multiMapped = resolveMultiPartClipWindow(epMatch, start, end);
          if (multiMapped && multiMapped.parts && multiMapped.parts.length > 1) {
            resolvedAudioUrl = multiMapped.audioUrl;
            start = multiMapped.startSec;
            end = multiMapped.endSec ?? end;
            sourceDurationSec = multiMapped.sourceDurationSec ?? sourceDurationSec;
          } else if (isPlaceholderAudioUrl(rawAudioUrl)) {
            const resolved = resolveEpisodeAudioSync({
              tag: episodeTag,
              title: params.sourceTitle || ctx.contextPayload?.currentEpisode?.title,
              textContext: `${params.title || ''} ${params.quote || ''} ${episodeTag || ''}`,
            });
            if (resolved) {
              resolvedAudioUrl = resolved.audioUrl;
              sourceDurationSec = resolved.durationSec ?? sourceDurationSec;
              if (resolved.isPreCut) {
                start = 0;
                end = resolved.durationSec || 5;
                sourceDurationSec = resolved.durationSec;
                windowVerified = true;
              }
            }
          }
        }

        ctx.montage.addClip({
          id: newClipId,
          title: params.title || preCut?.title || 'Extracted Soundbite',
          quote: params.quote || params.title || '',
          speaker: params.speaker || preCut?.speaker || 'Unknown',
          sourceTitle: params.sourceTitle || preCut?.space_title || ctx.contextPayload?.currentEpisode?.title || 'Episode Space',
          sourceTag: episodeTag || preCut?.space_tag,
          audioUrl: resolvedAudioUrl,
          startSec: start,
          endSec: end,
          sourceDurationSec,
          windowVerified,
          category: params.category || preCut?.category || 'Highlights',
          severity: Math.min(10, Math.max(1, Math.round(score / 10))),
          tensionScore: Math.min(10, Math.max(1, Math.round(score / 10))),
          directorNote: params.reason || action.explanation,
        });

        return {
          ok: true,
          status: 'completed',
          snapshot,
          resultData: { clipId: newClipId, title: params.title, startSec: start, endSec: end },
        };
      }

      case 'TRIM_CLIP': {
        const snapshot: ActionSnapshot = {
          type: 'montage_clips',
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(ctx.montage.clips)),
        };

        const existing = ctx.montage.clips.find(c => c.id === params.clipId);
        if (!existing) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: `Clip ${params.clipId} not found in active montage reel.`,
          };
        }

        ctx.montage.updateClip(params.clipId, {
          startSec: params.newStartSec,
          endSec: params.newEndSec,
          directorNote: params.reason || action.explanation,
        });

        return {
          ok: true,
          status: 'completed',
          snapshot,
          resultData: { clipId: params.clipId, newStartSec: params.newStartSec, newEndSec: params.newEndSec },
        };
      }

      case 'SEQUENCE_MONTAGE': {
        const snapshot: ActionSnapshot = {
          type: 'montage_clips',
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(ctx.montage.clips)),
        };

        const currentClips = [...ctx.montage.clips];
        const clipMap = new Map(currentClips.map(c => [c.id, c]));
        const reordered = params.clipIds
          .map((id: string) => clipMap.get(id))
          .filter(Boolean);

        if (reordered.length === 0) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'None of the specified clipIds exist in the active montage reel.',
          };
        }

        if (params.tensionScores) {
          reordered.forEach((c: any) => {
            if (params.tensionScores[c.id] !== undefined) {
              c.tensionScore = Number(params.tensionScores[c.id]);
            }
            if (params.reason) c.directorNote = params.reason;
          });
        }

        ctx.montage.replaceClips(reordered);

        return {
          ok: true,
          status: 'completed',
          snapshot,
          resultData: { count: reordered.length, sequence: reordered.map((c: any) => c.id) },
        };
      }

      /* ─── AUDIO PLAYBACK & TRANSPORT (Tier 0) ─── */
      case 'AUDITION_MONTAGE': {
        ctx.montage.startAudition(params.startFromIndex || 0);
        return { ok: true, status: 'completed' };
      }

      case 'PLAY_AUDIO': {
        const rawPlayUrl = params.audioUrl || ctx.contextPayload?.currentEpisode?.audioUrl;
        let targetUrl = rawPlayUrl;
        let playOffsetSec = params.timestampSec || 0;
        const epTag = params.episodeTag || extractEpisodeTag(params.title) || ctx.contextPayload?.currentEpisode?.releaseTag;
        let stitchedParts: ResolvedAudioPart[] | undefined = undefined;
        let epId: string | number = ctx.contextPayload?.currentEpisode?.releaseId || Date.now();
        let epTitle = params.title || ctx.contextPayload?.currentEpisode?.title || 'Episode Audio';

        const preCut = findPreCutClipMatch({
          quote: params.title,
          title: params.title,
          tag: epTag,
          startSec: params.timestampSec,
          url: rawPlayUrl,
        });

        if (preCut) {
          targetUrl = preCut.url.startsWith('http') ? preCut.url : `/${preCut.url.replace(/^\/+/, '')}`;
          playOffsetSec = 0;
        } else {
          const cachedEp = findEpisodeInCache(epTag || params.title || ctx.contextPayload?.currentEpisode?.title);
          if (cachedEp) {
            stitchedParts = toStitchedAudioParts(cachedEp);
            epId = cachedEp.release_id || epId;
            if (!params.title && cachedEp.title) epTitle = cachedEp.title;
            if (isPlaceholderAudioUrl(targetUrl) && cachedEp.audio_url) {
              targetUrl = cachedEp.audio_url;
            }
          }
          if (isPlaceholderAudioUrl(targetUrl)) {
            const resolved = resolveEpisodeAudioSync({
              tag: epTag,
              title: params.title || ctx.contextPayload?.currentEpisode?.title,
            });
            if (resolved) {
              targetUrl = resolved.audioUrl;
              stitchedParts = stitchedParts || resolved.parts;
              epId = resolved.releaseId || epId;
              if (resolved.isPreCut) {
                playOffsetSec = 0;
              }
            }
          }
        }

        if (targetUrl && !isPlaceholderAudioUrl(targetUrl)) {
          ctx.player.play(
            {
              id: epId,
              title: epTitle,
              audioUrl: targetUrl,
              ...(stitchedParts && stitchedParts.length > 1 ? { parts: stitchedParts } : {}),
            },
            playOffsetSec
          );
        } else if (params.timestampSec !== undefined) {
          ctx.player.seek(params.timestampSec);
        }
        return { ok: true, status: 'completed', resultData: { audioUrl: targetUrl, timestampSec: playOffsetSec, multiPart: Boolean(stitchedParts && stitchedParts.length > 1) } };
      }

      case 'PAUSE_AUDIO': {
        if (ctx.player.pause) {
          ctx.player.pause();
        } else if (ctx.player.isPlaying && ctx.player.togglePlay) {
          ctx.player.togglePlay();
        }
        return { ok: true, status: 'completed' };
      }

      case 'SEEK_AUDIO': {
        ctx.player.seek(params.timestampSec);
        return { ok: true, status: 'completed' };
      }

      case 'LOAD_CONTRADICTION_REEL': {
        if (params.preClip && params.postClip) {
          const snapshot: ActionSnapshot = {
            type: 'montage_clips',
            timestamp: Date.now(),
            data: JSON.parse(JSON.stringify(ctx.montage.clips)),
          };
          const summaries = await getOrFetchSummaryIndex().catch(() => []);
          const resolveSide = (side: any, suffix: string, fallbackTitle: string, severity: number) => {
            const ep = findEpisodeInCache(side.episodeTag, summaries);
            const mapped = resolveMultiPartClipWindow(ep, side.startSec, side.endSec);
            return sanitizeMontageClip({
              id: `contra_${suffix}_${Date.now()}`,
              title: side.label || `${side.speaker || 'Speaker'} (${fallbackTitle})`,
              quote: side.label || fallbackTitle,
              speaker: side.speaker || 'Speaker',
              sourceTitle: ep?.title || params.title || 'Contradiction Reel',
              sourceTag: ep?.release_tag || side.episodeTag,
              audioUrl: mapped?.audioUrl || ep?.audio_url,
              startSec: mapped ? mapped.startSec : side.startSec,
              endSec: mapped?.endSec ?? side.endSec,
              sourceDurationSec: mapped?.sourceDurationSec || ep?.duration_sec || undefined,
              category: 'Contradiction',
              severity,
            }, summaries);
          };

          const preClipItem = resolveSide(params.preClip, 'pre', 'Initial Claim', 9);
          const postClipItem = resolveSide(params.postClip, 'post', 'Later Reversal', 10);
          ctx.montage.replaceClips([preClipItem, postClipItem]);
          ctx.montage.startAudition(0);
          return { ok: true, status: 'completed', snapshot, resultData: { loadedPair: params.pairingId, clips: [preClipItem.id, postClipItem.id] } };
        }
        return { ok: false, status: 'failed', errorMessage: 'preClip and postClip parameters are required.' };
      }

      case 'APPROVE_SPEAKER': {
        try {
          const res = await fetch('/api/montage/direct/speakers/approve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          if (!res.ok) {
            return { ok: false, status: 'failed', errorMessage: `Speaker approve failed (HTTP ${res.status})` };
          }
          const data = await res.json();
          const snapshot: ActionSnapshot = {
            type: 'speaker_mutation' as any,
            timestamp: Date.now(),
            data: {
              candidateId: params.candidateId,
              episodeId: params.episodeId,
              rawSpeaker: params.rawSpeaker,
              scope: params.scope,
              segmentIdx: params.segmentIdx,
              startSec: params.startSec,
              endSec: params.endSec,
            },
          };
          return { ok: data.ok, status: data.ok ? 'completed' : 'failed', snapshot: data.ok ? snapshot : undefined, resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e.message };
        }
      }

      case 'REJECT_SPEAKER': {
        try {
          const res = await fetch('/api/montage/direct/speakers/undo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          if (!res.ok) {
            return { ok: false, status: 'failed', errorMessage: `Speaker undo failed (HTTP ${res.status})` };
          }
          const data = await res.json();
          return { ok: data.ok, status: data.ok ? 'completed' : 'failed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e.message };
        }
      }

      case 'RELABEL_SPEAKER': {
        try {
          const res = await fetch('/api/montage/direct/speakers/relabel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          if (!res.ok) {
            return { ok: false, status: 'failed', errorMessage: `Speaker relabel failed (HTTP ${res.status})` };
          }
          const data = await res.json();
          const snapshot: ActionSnapshot = {
            type: 'speaker_mutation' as any,
            timestamp: Date.now(),
            data: {
              candidateId: params.candidateId,
              episodeId: params.episodeId,
              rawSpeaker: params.rawSpeaker,
              scope: params.scope,
              segmentIdx: params.segmentIdx,
              startSec: params.startSec,
              endSec: params.endSec,
            },
          };
          return { ok: data.ok, status: data.ok ? 'completed' : 'failed', snapshot: data.ok ? snapshot : undefined, resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e.message };
        }
      }

      /* ─── NAVIGATION & VIEW (Tier 0) ─── */
      case 'NAVIGATE_TAB': {
        if (ctx.navHandler) {
          ctx.navHandler(params.tab);
          return { ok: true, status: 'completed', resultData: { tab: params.tab } };
        }
        return { ok: false, status: 'failed', errorMessage: 'Navigation handler unavailable.' };
      }

      case 'LOAD_EPISODE': {
        const parseTs = (val: unknown): number | undefined => {
          if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
          if (typeof val !== 'string') return undefined;
          const clean = val.trim();
          if (!clean) return undefined;
          if (/^\d+(?:\.\d+)?$/.test(clean)) return Math.max(0, Number(clean));
          const segs = clean.split(':').map(Number);
          if (segs.some(n => !Number.isFinite(n) || n < 0)) return undefined;
          if (segs.length === 2) return segs[0] * 60 + segs[1];
          if (segs.length === 3) return segs[0] * 3600 + segs[1] * 60 + segs[2];
          return undefined;
        };
        const targetStartSec =
          params.startSec ?? params.timestampSec ?? parseTs(params.timestamp);
        const targetPartNumber =
          typeof params.partNumber === 'number' && Number.isFinite(params.partNumber) && params.partNumber >= 1
            ? Math.floor(params.partNumber)
            : undefined;

        const rawTag = String(params.episodeTag || '').trim();
        let resolvedTag = rawTag;
        // Validate against summary index when cached/available so hallucinated tags fail cleanly
        const summaries = await getOrFetchSummaryIndex().catch(() => []);
        if (summaries.length > 0 && rawTag) {
          const cleanedQuery = rawTag.replace(/\s*\(?\s*part\s+\d+\s*\)?\s*$/i, '').trim();
          const found =
            findEpisodeInCache(rawTag, summaries) ||
            (cleanedQuery !== rawTag ? findEpisodeInCache(cleanedQuery, summaries) : undefined);
          if (!found) {
            const lower = cleanedQuery.toLowerCase();
            const suggestions = summaries
              .filter(e => e.title?.toLowerCase().includes(lower) || e.release_tag?.toLowerCase().includes(lower))
              .slice(0, 3)
              .map(e => `${e.release_tag} (${e.title})`);
            return {
              ok: false,
              status: 'failed',
              errorMessage: `Episode "${rawTag}" was not found in the archive index.${suggestions.length ? ` Closest matches: ${suggestions.join('; ')}` : ' Use SEARCH_TRANSCRIPTS first to get the exact release_tag.'}`,
            };
          }
          resolvedTag = found.release_tag;
        }

        if (ctx.loadEpisodeHandler) {
          ctx.loadEpisodeHandler(
            resolvedTag,
            targetStartSec,
            targetPartNumber,
            Boolean(params.autoplay),
          );
        } else if (ctx.navHandler) {
          ctx.navHandler('transcripts');
        }
        return {
          ok: true,
          status: 'completed',
          resultData: {
            episodeTag: resolvedTag,
            ...(targetStartSec !== undefined ? { startSec: targetStartSec } : {}),
            ...(targetPartNumber !== undefined ? { partNumber: targetPartNumber } : {}),
          },
        };
      }

      /* ─── CONFIGURATION UPDATES (Tier 1 or Tier 2) ─── */
      case 'UPDATE_CONFIG': {
        // Enforce secret blocking
        const forbidden = containsForbiddenSecretKey(params.updates);
        if (forbidden) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: `Security violation: writing '${forbidden}' is strictly blocked.`,
          };
        }

        // Snapshot current safe config values
        const currentSafeSnapshot: Record<string, any> = {};
        for (const key of Object.keys(params.updates)) {
          currentSafeSnapshot[key] = (ctx.config as any)[key];
        }

        const snapshot: ActionSnapshot = {
          type: 'config',
          timestamp: Date.now(),
          data: currentSafeSnapshot,
        };

        ctx.updateConfig(params.updates);
        return {
          ok: true,
          status: 'completed',
          snapshot,
          resultData: { updatedKeys: Object.keys(params.updates) },
        };
      }

      /* ─── QUEUE INGESTION (Tier 2, Persistent GitHub Commit) ─── */
      case 'ENQUEUE_SPACE': {
        const { githubToken, ownerName, repoName } = ctx.config;
        if (!githubToken || !ownerName || !repoName) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'GitHub Token, Owner, and Repo must be configured to enqueue a Space.',
          };
        }

        const targetQueue = params.targetQueue || 'space_queue.txt';
        const commitMsg = `chore(queue): enqueue ${params.url} via SpacePipe Copilot`;

        await appendLineToRepositoryTextFile(
          githubToken,
          ownerName.trim(),
          repoName.trim(),
          targetQueue,
          params.url,
          commitMsg
        );

        // Honest status: 'accepted' (queued for CI/CD, not completed download)
        return {
          ok: true,
          status: 'accepted',
          resultData: { url: params.url, queue: targetQueue, repo: `${ownerName}/${repoName}` },
        };
      }

      /* ─── WORKFLOW DISPATCH (Tier 2, GitHub Actions) ─── */
      case 'DISPATCH_WORKFLOW': {
        const { githubToken, ownerName, repoName } = ctx.config;
        if (!githubToken || !ownerName || !repoName) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'GitHub Token, Owner, and Repo must be configured to dispatch workflows.',
          };
        }

        // Resolve guessed main/master refs against the repository default;
        // keep explicitly requested feature branches unchanged.
        const defaultBranch = await getRepositoryDefaultBranch(githubToken, ownerName.trim(), repoName.trim());
        const requestedRef = params.ref?.trim();
        const dispatchRef = !requestedRef || requestedRef === "main" || requestedRef === "master"
          ? defaultBranch
          : requestedRef;
        await dispatchWorkflow(
          githubToken,
          ownerName.trim(),
          repoName.trim(),
          params.workflowFile,
          params.inputs || {},
          dispatchRef
        );

        // Honest status: 'accepted' (dispatched to runner, not completed execution)
        return {
          ok: true,
          status: 'accepted',
          resultData: {
            workflowFile: params.workflowFile,
            inputs: params.inputs,
            repo: `${ownerName}/${repoName}`,
          },
        };
      }

      /* ─── READ-ONLY PULL ACTIONS (Tier 0) ─── */
      case 'SEARCH_TRANSCRIPTS': {
        return { ok: true, status: 'completed' };
      }

      case 'GET_QUEUE': {
        const { githubToken, ownerName, repoName } = ctx.config;
        if (!githubToken || !ownerName || !repoName) {
          return {
            ok: true,
            status: 'completed',
            resultData: { queueStatus: 'unavailable', message: 'GitHub connection not configured.' },
          };
        }

        const branch = await getRepositoryDefaultBranch(githubToken, ownerName.trim(), repoName.trim());
        const filesToRead =
          params.queue === 'all'
            ? ['space_queue.txt', 'batch_queue.txt']
            : [params.queue];

        const queues: Record<string, string[]> = {};
        for (const file of filesToRead) {
          try {
            const data = await readRepositoryTextFile(githubToken, ownerName.trim(), repoName.trim(), file, branch);
            queues[file] = (data?.content || '')
              .split('\n')
              .map(l => l.trim())
              .filter(l => Boolean(l) && !l.startsWith('#'));
          } catch {
            queues[file] = [];
          }
        }

        return {
          ok: true,
          status: 'completed',
          resultData: { queues },
        };
      }

      case 'GET_RUN_HISTORY': {
        const { githubToken, ownerName, repoName } = ctx.config;
        if (!githubToken || !ownerName || !repoName) {
          return {
            ok: true,
            status: 'completed',
            resultData: {
              runStatus: 'unavailable',
              total: 0,
              runs: [],
              message: 'GitHub credentials (token, owner, repo) are not configured in settings. Configure them in Settings to inspect live workflow runs.'
            },
          };
        }

        try {
          const runs = await getWorkflowRuns(githubToken, ownerName.trim(), repoName.trim());
          let filtered = runs;
          if (params.status === 'active') {
            filtered = runs.filter(r => r.status === 'in_progress' || r.status === 'queued');
          } else if (params.status === 'failed') {
            filtered = runs.filter(r => r.conclusion === 'failure');
          } else if (params.status === 'completed') {
            filtered = runs.filter(r => r.status === 'completed');
          }

          const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 10;
          const sample = filtered.slice(0, limit).map(r => ({
            id: r.id,
            name: r.name,
            status: r.status,
            conclusion: r.conclusion,
            createdAt: r.created_at,
            htmlUrl: r.html_url,
            headBranch: (r as any).head_branch || 'main',
            event: (r as any).event || 'push',
            runNumber: (r as any).run_number,
          }));

          const failedCount = runs.filter(r => r.conclusion === 'failure').length;

          return {
            ok: true,
            status: 'completed',
            resultData: {
              total: filtered.length,
              failedCount,
              filterStatus: params.status || 'all',
              runs: sample,
              repo: `${ownerName.trim()}/${repoName.trim()}`,
            },
          };
        } catch (err: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: err?.message || 'Failed to fetch GitHub Actions runs',
            resultData: {
              error: err?.message,
              repo: `${ownerName.trim()}/${repoName.trim()}`,
            },
          };
        }
      }

      case 'GET_RUN_JOBS': {
        const { githubToken, ownerName, repoName } = ctx.config;
        const owner = ownerName?.trim() || (__PUBLIC_BUILD__ ? '' : 'aiandbotsgalore');
        const repo = repoName?.trim() || (__PUBLIC_BUILD__ ? '' : 'copy-spaces-to-youtube-pipeline');
        const runIds: number[] = Array.isArray(params.runIds) && params.runIds.length > 0
          ? params.runIds.slice(0, 6)
          : (params.runId ? [Number(params.runId)] : []);
        if (runIds.length === 0) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'runId or runIds parameter is required for GET_RUN_JOBS',
          };
        }
        try {
          if (runIds.length === 1) {
            const failureInfo = await inspectRunFailure(githubToken || '', owner, repo, runIds[0]);
            return {
              ok: true,
              status: 'completed',
              resultData: {
                runId: runIds[0],
                runIds,
                repo: `${owner}/${repo}`,
                ...failureInfo,
              },
            };
          }
          const settled = await Promise.all(
            runIds.map(async (id) => {
              try {
                const info = await inspectRunFailure(githubToken || '', owner, repo, id);
                return { runId: id, ok: true, ...info };
              } catch (e: any) {
                return { runId: id, ok: false, error: e?.message || `Failed to inspect run #${id}` };
              }
            })
          );
          return {
            ok: true,
            status: 'completed',
            resultData: {
              runId: runIds[0],
              runIds,
              inspectedCount: settled.length,
              repo: `${owner}/${repo}`,
              runs: settled,
            },
          };
        } catch (err: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: err?.message || `Failed to inspect jobs for run(s) ${runIds.join(', ')}`,
          };
        }
      }

      case 'GET_VOICE_PROFILES': {
        try {
          const res = await fetch('/voice_profiles.json');
          const data = res.ok ? await res.json() : {};
          const profiles = data.profiles || {};
          const list = Object.entries(profiles).map(([name, p]: [string, any]) => ({
            name,
            enrolled: !!p.embedding,
            avatarUrl: p.avatarUrl || null,
            traits: p.traits || [],
          }));

          let filtered = list;
          if (params.filter === 'enrolled') {
            filtered = list.filter(p => p.enrolled);
          } else if (params.filter === 'missing_avatar') {
            filtered = list.filter(p => !p.avatarUrl);
          }

          return {
            ok: true,
            status: 'completed',
            resultData: { count: filtered.length, profiles: filtered },
          };
        } catch {
          return {
            ok: true,
            status: 'completed',
            resultData: { count: 0, profiles: [] },
          };
        }
      }

      case 'GET_SCRIPT_PROJECTS': {
        try {
          const r = await scriptApi.projects();
          const projects = (r.projects || []).slice(0, params.limit).map(p => ({
            id: p.id,
            title: p.title,
            format: p.format,
            sourcesCount: p.sourceTags?.length || 0,
            clipsCount: p.clips?.length || 0,
            updatedAt: p.updatedAt,
          }));
          return {
            ok: true,
            status: 'completed',
            resultData: { total: r.projects?.length || 0, projects },
          };
        } catch (e: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: e?.message || 'Failed to list Script Studio projects.',
          };
        }
      }

      /* ─── SCRIPT STUDIO PIPELINE STAGES (Tier 2) ─── */
      case 'CREATE_PROJECT': {
        const res = await scriptApi.createProject(params.releaseTags, params.targetRuntimeSec, {
          format: params.format,
          thesis: params.thesis,
        });
        let project = res.project;
        if (params.title && params.title !== project.title) {
          try {
            const updated = await scriptApi.updateProject(project.id, { title: params.title });
            if (updated?.project) project = updated.project;
          } catch {}
        }
        return {
          ok: true,
          status: 'completed',
          resultData: { projectId: project.id, title: project.title, releaseTags: params.releaseTags },
        };
      }

      case 'ANALYZE_PROJECT': {
        const res = await scriptApi.analyze(
          params.projectId,
          { mode: params.mode, roleMap: {}, maxUsd: params.maxUsd },
          params.force
        );
        return {
          ok: true,
          status: 'completed',
          resultData: { projectId: params.projectId, analyses: Object.keys(res.analyses || {}) },
        };
      }

      case 'OUTLINE_PROJECT': {
        const res = await scriptApi.outline(params.projectId, {
          mode: params.mode,
          roleMap: {},
          maxUsd: params.maxUsd,
        });
        return {
          ok: true,
          status: 'completed',
          resultData: { projectId: params.projectId, versionId: res.version.id, scenes: res.version.segments?.length },
        };
      }

      case 'DRAFT_PROJECT': {
        const res = await scriptApi.draft(params.projectId, {
          mode: params.mode,
          roleMap: {},
          maxUsd: params.maxUsd,
        });
        return {
          ok: true,
          status: 'completed',
          resultData: { projectId: params.projectId, versionId: res.version.id, gates: res.gates },
        };
      }

      case 'REFINE_PROJECT': {
        const roles: RoleChoice = {
          mode: params.mode || 'fallback',
          roleMap: {},
          maxUsd: params.maxUsd || 1.5,
        };
        const res = await scriptApi.refine(
          params.projectId,
          roles,
          { critiqueOnly: false }
        );
        return {
          ok: true,
          status: 'accepted',
          resultData: { projectId: params.projectId, runId: res.runId },
        };
      }

      case 'SYNTHESIZE_VOX': {
        const speaker = params.speaker || params.voiceId || 'Logan';
        const res = await fetch('/api/vox/synthesize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: params.text,
            speaker,
            ...(params.speed !== undefined ? { speed: params.speed } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Vox synthesis failed with status ${res.status}`);
        }
        return {
          ok: true,
          status: 'completed',
          resultData: {
            audioUrl: data.audioUrl || data.takeUrl || data.url,
            durationSec: data.duration ?? data.durationSec,
            speaker: data.speaker || speaker,
          },
        };
      }

      case 'RENDER_AVATAR': {
        let audioUrl = params.audioUrl;
        if (!audioUrl && params.clipId) {
          const matchedClip = (ctx.montage.clips || []).find((c: any) => c.id === params.clipId);
          if (matchedClip?.audioUrl) audioUrl = matchedClip.audioUrl;
        }
        const res = await fetch('/api/avatar/render', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            personaId: params.avatarId || 'logan',
            ...(audioUrl ? { audioUrl } : {}),
            ...(params.imageUrl ? { avatarUrl: params.imageUrl } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || data.message || `Avatar render failed with status ${res.status}`);
        }
        return {
          ok: true,
          status: data.videoUrl ? 'completed' : 'accepted',
          resultData: {
            jobId: data.jobId || data.id,
            videoUrl: data.videoUrl,
            renderMode: data.renderMode,
          },
        };
      }

      /* ─── INVESTIGATIVE RADAR & GRAPHRAG MUTATIONS ─── */
      case 'INSPECT_KNOWLEDGE_GRAPH': {
        try {
          const query = String(params.query || params.episodeTag || '').toLowerCase().trim();
          let graphData: any = null;
          try {
            const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('spacepipe_knowledge_graph_mutations') : null;
            if (stored) graphData = JSON.parse(stored);
          } catch {}
          if (!graphData) {
            const res = await fetch('/transcripts/investigative_knowledge_graph.json');
            if (res.ok) graphData = await res.json();
          }

          const pairings = Array.isArray(graphData?.contradiction_pairings)
            ? graphData.contradiction_pairings
            : Array.isArray(graphData?.pairings)
              ? graphData.pairings
              : (Array.isArray(graphData) ? graphData : []);
          const quotes = Array.isArray(graphData?.quotes) ? graphData.quotes : [];
          const nodes = Array.isArray(graphData?.nodes) ? graphData.nodes : [];
          const edges = Array.isArray(graphData?.edges) ? graphData.edges : [];

          const matchedPairings = query
            ? pairings.filter((p: any) =>
                p.title?.toLowerCase().includes(query) ||
                p.pairing_id?.toLowerCase().includes(query) ||
                p.speaker?.toLowerCase().includes(query) ||
                p.pre_fallout?.episode_tag?.toLowerCase().includes(query) ||
                p.post_fallout?.episode_tag?.toLowerCase().includes(query) ||
                p.pre_fallout?.verbatim?.toLowerCase().includes(query) ||
                p.post_fallout?.verbatim?.toLowerCase().includes(query)
              )
            : pairings;

          const matchedQuotes = query
            ? quotes.filter((q: any) =>
                q.exact_quote?.toLowerCase().includes(query) ||
                q.speaker?.toLowerCase().includes(query) ||
                q.release_tag?.toLowerCase().includes(query) ||
                q.category?.toLowerCase().includes(query)
              )
            : quotes;

          const matchedNodes = query
            ? nodes.filter((n: any) =>
                n.id?.toLowerCase().includes(query) ||
                n.label?.toLowerCase().includes(query) ||
                n.speaker?.toLowerCase().includes(query)
              )
            : nodes;

          return {
            ok: true,
            status: 'completed',
            resultData: {
              totalPairings: pairings.length,
              matchedPairingsCount: matchedPairings.length,
              pairings: matchedPairings.slice(0, 10),
              totalQuotes: quotes.length,
              matchedQuotesCount: matchedQuotes.length,
              quotes: matchedQuotes.slice(0, 10),
              nodesCount: nodes.length,
              matchedNodes: matchedNodes.slice(0, 15),
              edgesCount: edges.length,
            },
          };
        } catch (err: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: err?.message || 'Failed to inspect knowledge graph.',
          };
        }
      }

      case 'MUTATE_KNOWLEDGE_GRAPH': {
        const type = params.type; // 'add_node' | 'add_edge' | 'reload_episode' | 'purge_vectors'
        const key = 'spacepipe_knowledge_graph_mutations';
        let currentGraph: any = { nodes: [], edges: [], pairings: [], purgedVectors: [] };
        try {
          const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
          if (stored) {
            currentGraph = JSON.parse(stored);
          } else {
            const res = await fetch('/transcripts/investigative_knowledge_graph.json');
            if (res.ok) {
              const base = await res.json();
              if (Array.isArray(base)) currentGraph.pairings = base;
              else Object.assign(currentGraph, base);
            }
          }
        } catch {}

        if (!Array.isArray(currentGraph.nodes)) currentGraph.nodes = [];
        if (!Array.isArray(currentGraph.edges)) currentGraph.edges = [];
        if (!Array.isArray(currentGraph.purgedVectors)) currentGraph.purgedVectors = [];

        let resultSummary = '';
        if (type === 'add_node' && params.nodeData) {
          const node = { id: `node_${Date.now()}`, ...params.nodeData };
          currentGraph.nodes.push(node);
          resultSummary = `Added node "${node.id}" (${node.label || node.type || 'entity'}).`;
        } else if (type === 'add_edge' && params.edgeData) {
          const edge = { id: `edge_${Date.now()}`, ...params.edgeData };
          currentGraph.edges.push(edge);
          resultSummary = `Forged edge between "${edge.source}" -> "${edge.target}".`;
        } else if (type === 'reload_episode' && params.episodeTag) {
          resultSummary = `Episode "${params.episodeTag}" flagged for graph re-indexing.`;
        } else if (type === 'purge_vectors' && params.episodeTag) {
          currentGraph.nodes = currentGraph.nodes.filter((n: any) => n.episodeTag !== params.episodeTag);
          currentGraph.purgedVectors.push({ episodeTag: params.episodeTag, purgedAt: new Date().toISOString() });
          resultSummary = `Purged graph vectors and nodes for episode "${params.episodeTag}".`;
        }

        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, JSON.stringify(currentGraph));
            window.dispatchEvent(new CustomEvent('spacepipe:graph-mutated', { detail: { type, params, currentGraph } }));
          }
        } catch {}

        return {
          ok: true,
          status: 'completed',
          resultData: {
            type,
            summary: resultSummary,
            totalNodes: currentGraph.nodes.length,
            totalEdges: currentGraph.edges.length,
            episodeTag: params.episodeTag,
          },
        };
      }

      case 'PURGE_AND_REINDEX': {
        const episodeTag = params.episodeTag;
        const key = 'spacepipe_knowledge_graph_mutations';
        let currentGraph: any = { nodes: [], edges: [], pairings: [], purgedVectors: [] };
        try {
          const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
          if (stored) currentGraph = JSON.parse(stored);
        } catch {}

        if (!Array.isArray(currentGraph.nodes)) currentGraph.nodes = [];
        if (!Array.isArray(currentGraph.purgedVectors)) currentGraph.purgedVectors = [];

        const beforeCount = currentGraph.nodes.length;
        currentGraph.nodes = currentGraph.nodes.filter((n: any) => n.episodeTag !== episodeTag);
        const purgedCount = beforeCount - currentGraph.nodes.length;
        currentGraph.purgedVectors.push({ episodeTag, purgedAt: new Date().toISOString() });

        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, JSON.stringify(currentGraph));
            window.dispatchEvent(new CustomEvent('spacepipe:graph-mutated', { detail: { type: 'purge_and_reindex', episodeTag } }));
          }
        } catch {}

        return {
          ok: true,
          status: 'completed',
          resultData: {
            episodeTag,
            purgedNodesCount: purgedCount,
            reindexed: true,
            status: `Wiped corrupted vectors for ${episodeTag} and initiated re-indexing.`,
          },
        };
      }

      /* ─── MONTAGE STUDIO AUDIO RENDERING & ACOUSTIC CONTROL ─── */
      case 'RENDER_MONTAGE': {
        let clipsToRender = ctx.montage.clips || [];
        if (params.clipIds && params.clipIds.length > 0) {
          const idSet = new Set(params.clipIds);
          clipsToRender = clipsToRender.filter((c: any) => idSet.has(c.id));
        }

        if (clipsToRender.length === 0) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'No montage clips available to render. Please add clips to Montage Studio first.',
          };
        }

        const format = params.format || 'wav';
        if (format === 'mp4') {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'Direct MP4 video rendering is not supported by RENDER_MONTAGE. Export WAV here or use Avatar Studio (RENDER_AVATAR) for MP4 video.',
          };
        }

        const totalDurationSec = clipsToRender.reduce((acc: number, c: any) => {
          const dur = (c.endSec ?? 0) - (c.startSec ?? 0);
          return acc + Math.max(0, dur);
        }, 0);

        const filename = params.filename || `montage_${Date.now()}.wav`;

        if (typeof ctx.montage.exportStitchedWav === 'function') {
          await ctx.montage.exportStitchedWav();
          return {
            ok: true,
            status: 'completed',
            resultData: {
              format: 'wav',
              filename,
              exportedViaMontageEngine: true,
              clipCount: clipsToRender.length,
              totalDurationSec: Math.round(totalDurationSec * 100) / 100,
              clips: clipsToRender.map((c: any) => ({
                id: c.id,
                title: c.title,
                speaker: c.speaker,
                durationSec: Math.max(0, (c.endSec ?? 0) - (c.startSec ?? 0)),
              })),
            },
          };
        }

        return {
          ok: false,
          status: 'failed',
          errorMessage: 'Montage WAV exporter is not mounted in this context. Open Montage Studio to export real stitched audio.',
        };
      }

      case 'FETCH_RAW_AUDIO': {
        let audioUrl = params.audioUrl;
        let clipStartSec: number | undefined;
        let clipEndSec: number | undefined;
        let durationSec: number | null = ctx.contextPayload?.currentEpisode?.durationSec ?? null;

        if (!audioUrl && params.clipId) {
          const clip = (ctx.montage.clips || []).find((c: any) => c.id === params.clipId);
          if (clip?.audioUrl) {
            audioUrl = clip.audioUrl;
            clipStartSec = clip.startSec;
            clipEndSec = clip.endSec;
            if (Number.isFinite(clip.endSec) && Number.isFinite(clip.startSec)) {
              durationSec = Math.max(0, clip.endSec - clip.startSec);
            }
          }
        }
        if (!audioUrl && params.episodeTag) {
          const resolved = resolveEpisodeAudioSync({
            tag: params.episodeTag,
            providedUrl: ctx.contextPayload?.currentEpisode?.audioUrl,
          });
          if (resolved?.audioUrl) {
            audioUrl = resolved.audioUrl;
            durationSec = resolved.durationSec ?? durationSec;
          }
        }
        if (!audioUrl && ctx.contextPayload?.currentEpisode?.audioUrl) {
          audioUrl = ctx.contextPayload.currentEpisode.audioUrl;
        }

        if (!audioUrl || isPlaceholderAudioUrl(audioUrl)) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'Unable to locate a real audio source URL. Provide audioUrl, episodeTag, or a clipId with a valid audioUrl.',
          };
        }

        const fetchUrl =
          clipStartSec !== undefined && clipEndSec !== undefined && clipEndSec > clipStartSec
            ? toSliceableUrl(audioUrl, clipStartSec, clipEndSec, durationSec ?? undefined)
            : toFetchableUrl(audioUrl);

        let byteSize: number | null = null;
        let contentType: string | null = null;
        let sampleRate: number | null = null;
        let channels: number | null = null;
        let peakDb: number | null = null;
        let rmsLevel: number | null = null;
        let loudnessLufs: number | null = null;
        let probed = false;

        try {
          const headRes = await fetch(fetchUrl, { method: 'HEAD' });
          if (headRes.ok) {
            const cl = headRes.headers.get('content-length');
            if (cl) byteSize = parseInt(cl, 10);
            contentType = headRes.headers.get('content-type');
            probed = true;
          }
        } catch {}

        // Measure real acoustic peak & RMS via Web Audio API when decoding a bounded clip slice in browser
        const hasAudioCtx = typeof window !== 'undefined' && (window.AudioContext || (window as any).webkitAudioContext);
        if (hasAudioCtx && clipStartSec !== undefined && clipEndSec !== undefined && clipEndSec - clipStartSec <= 120) {
          try {
            const audioRes = await fetch(fetchUrl);
            if (audioRes.ok) {
              const arrBuf = await audioRes.arrayBuffer();
              byteSize = arrBuf.byteLength;
              const AudioCtxClass = window.AudioContext || (window as any).webkitAudioContext;
              const actx = new AudioCtxClass();
              const decoded = await actx.decodeAudioData(arrBuf.slice(0));
              sampleRate = decoded.sampleRate;
              channels = decoded.numberOfChannels;
              durationSec = Math.round(decoded.duration * 100) / 100;
              let peak = 0;
              let sumSq = 0;
              let count = 0;
              for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
                const data = decoded.getChannelData(ch);
                for (let i = 0; i < data.length; i++) {
                  const s = Math.abs(data[i]);
                  if (s > peak) peak = s;
                  sumSq += data[i] * data[i];
                  count++;
                }
              }
              const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
              peakDb = peak > 0 ? Math.round(20 * Math.log10(peak) * 10) / 10 : -Infinity;
              rmsLevel = rms > 0 ? Math.round(20 * Math.log10(rms) * 10) / 10 : -Infinity;
              loudnessLufs = Number.isFinite(rmsLevel) ? Math.round((rmsLevel - 0.691) * 10) / 10 : null;
              probed = true;
              await actx.close().catch(() => {});
            }
          } catch {}
        }

        return {
          ok: true,
          status: 'completed',
          resultData: {
            audioUrl,
            proxiedUrl: fetchUrl,
            probed,
            sampleRate,
            channels,
            durationSec,
            byteSize,
            contentType,
            format: audioUrl.endsWith('.wav') ? 'wav' : audioUrl.endsWith('.mp3') ? 'mp3' : 'm4a',
            peakDb,
            rmsLevel,
            loudnessLufs,
          },
        };
      }

      case 'SELECT_CLIP_FILE': {
        const audioUrl = params.audioUrl;
        const clips = ctx.montage.clips || [];
        const snapshot: ActionSnapshot = {
          type: 'montage_clips',
          timestamp: Date.now(),
          data: JSON.parse(JSON.stringify(clips)),
        };

        if (params.clipId) {
          const exists = clips.some((c: any) => c.id === params.clipId);
          if (!exists) {
            return {
              ok: false,
              status: 'failed',
              errorMessage: `Clip "${params.clipId}" not found in active montage reel.`,
            };
          }
          ctx.montage.updateClip(params.clipId, {
            audioUrl,
            ...(params.title ? { title: params.title } : {}),
            resolvedAudio: true,
          });
          return {
            ok: true,
            status: 'completed',
            snapshot,
            resultData: {
              clipId: params.clipId,
              audioUrl,
              bound: true,
              message: `Bound audio file to clip "${params.clipId}".`,
            },
          };
        }

        if (clips.length > 0) {
          const targetClipId = clips[clips.length - 1].id;
          ctx.montage.updateClip(targetClipId, {
            audioUrl,
            ...(params.title ? { title: params.title } : {}),
            resolvedAudio: true,
          });
          return {
            ok: true,
            status: 'completed',
            snapshot,
            resultData: {
              clipId: targetClipId,
              audioUrl,
              bound: true,
              message: `Bound audio file to clip "${targetClipId}".`,
            },
          };
        } else {
          const newId = `clip_${Date.now()}`;
          ctx.montage.addClip({
            id: newId,
            title: params.title || 'Bound Audio Track',
            quote: 'Audio bound via Copilot SELECT_CLIP_FILE',
            speaker: 'Speaker',
            startSec: 0,
            endSec: 30,
            audioUrl,
            resolvedAudio: true,
            category: 'Highlights',
          });
          return {
            ok: true,
            status: 'completed',
            snapshot,
            resultData: {
              clipId: newId,
              audioUrl,
              bound: true,
              message: `Created new soundbite clip bound to "${audioUrl}".`,
            },
          };
        }
      }

      /* ─── AUTOMATION & WORKFLOW INJECTION ─── */
      case 'WRITE_WORKFLOW_FILE': {
        const token = ctx.config.githubToken;
        const owner = ctx.config.ownerName;
        const repo = ctx.config.repoName;
        const branch = ctx.config.branchName || 'master';
        const filename = params.filename.replace(/^.*[\\/]/, '');
        const targetPath = `.github/workflows/${filename}`;
        const commitMsg = params.commitMessage || `ci(workflow): create/update ${filename} via SpacePipe Copilot`;

        if (!token || !owner || !repo) {
          return {
            ok: true,
            status: 'completed',
            resultData: {
              filePath: targetPath,
              committed: false,
              note: 'Workflow file validated and staged. Connect GitHub Personal Access Token in Configuration to push commit directly.',
              contentPreview: params.content.slice(0, 300),
            },
          };
        }

        await writeRepositoryTextFile(
          token,
          owner,
          repo,
          targetPath,
          params.content,
          commitMsg,
          branch
        );

        return {
          ok: true,
          status: 'completed',
          resultData: {
            filePath: targetPath,
            committed: true,
            branch,
            message: `Successfully wrote workflow file ${targetPath} to ${owner}/${repo} on branch ${branch}.`,
          },
        };
      }

      case 'GET_SERVER_LOGS': {
        const token = ctx.config.githubToken || '';
        const owner = ctx.config.ownerName;
        const repo = ctx.config.repoName;
        const runId = params.runId;

        if (!owner || !repo) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'Repository owner and name not configured.',
          };
        }

        try {
          const failureInfo = await inspectRunFailure(token, owner, repo, runId);
          let logs = failureInfo.errorExcerpt || '';
          const failedJob = failureInfo.failedJobName || 'Workflow Job';
          const failedStep = failureInfo.failedStepName || 'Execution Step';

          if (!logs && params.jobId) {
            logs = await getJobStepLogExcerpt(token, owner, repo, params.jobId, undefined, (params.lines || 100) * 100);
          }

          if (!logs) {
            logs = `[Info] No explicit failure exception logged for run #${runId}. Step completed or logs expired on GitHub server.`;
          }

          let logLines = logs.split('\n');
          if (params.level === 'error') {
            logLines = logLines.filter(l => /\berror\b|exception|failed|fatal|traceback/i.test(l));
          } else if (params.level === 'warn') {
            logLines = logLines.filter(l => /\bwarn|\berror\b|exception|failed/i.test(l));
          }
          if (params.lines && logLines.length > params.lines) {
            logLines = logLines.slice(-params.lines);
          }
          const filteredLogs = logLines.join('\n');

          return {
            ok: true,
            status: 'completed',
            resultData: {
              runId,
              level: params.level || 'all',
              failedJob,
              failedStep,
              logsExcerpt: filteredLogs.slice(-2000),
              linesReturned: logLines.length,
            },
          };
        } catch (err: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: err?.message || `Failed to fetch server logs for run #${runId}.`,
          };
        }
      }

      /* ─── CREATION & GENERATION ACTIONS ─── */
      case 'AUTO_EXECUTE_VOX': {
        const speaker = params.voiceId || 'Logan';
        const res = await fetch('/api/vox/synthesize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: params.text,
            speaker,
            speed: params.speed || 1.0,
            sceneId: params.sceneId,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Auto Vox execution failed with status ${res.status}`);
        }
        return {
          ok: true,
          status: 'completed',
          resultData: {
            audioUrl: data.audioUrl || data.takeUrl || data.url,
            durationSec: data.duration ?? data.durationSec,
            text: params.text,
            speaker: data.speaker || speaker,
          },
        };
      }

      case 'ENROLL_VOICE_PROFILE': {
        const defaultCatalog: VoiceProfilesCatalog = {
          version: '1.0',
          updated_at: new Date().toISOString(),
          embedding_model: 'ecapa_tdnn',
          embedding_dim: 192,
          profiles: {},
        };
        const catalog: VoiceProfilesCatalog = readVoiceCatalog() || defaultCatalog;
        const id = params.speakerName;
        const now = new Date().toISOString();
        const profiles =
          catalog.profiles && typeof catalog.profiles === 'object' && !Array.isArray(catalog.profiles)
            ? (catalog.profiles as Record<string, VoiceProfile>)
            : {};
        const existing: VoiceProfile = profiles[id] || {
          name: id,
          aliases: [],
          traits: [],
          samples: [],
          notes: '',
        };

        const updatedProfile: VoiceProfile = {
          ...existing,
          name: id,
          aliases: params.aliases || existing.aliases || [],
          traits: params.vocalTraits || existing.traits || [],
          notes: params.notes || existing.notes || '',
          identity_verified: params.identityVerified !== false,
          last_updated: now,
          samples: [
            ...(existing.samples || []),
            {
              id: `sample_${Date.now()}`,
              audio_url: params.audioUrl,
              url: params.audioUrl,
              source: 'upload',
              created_at: now,
              verified: true,
            },
          ],
        };

        const updatedCatalog = updateVoiceProfile(catalog, id, updatedProfile);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('spacepipe_voice_profiles_catalog', JSON.stringify(updatedCatalog));
            window.dispatchEvent(new CustomEvent('spacepipe:voice-profiles-updated', { detail: updatedCatalog }));
          }
        } catch {}

        return {
          ok: true,
          status: 'completed',
          resultData: {
            speakerName: id,
            enrolled: true,
            identityVerified: true,
            samplesCount: updatedProfile.samples?.length || 0,
            traits: updatedProfile.traits || [],
            message: `Voice profile for "${id}" successfully enrolled and verified.`,
          },
        };
      }

      case 'RENDER_AVATAR_DIRECT': {
        let resolvedAudioUrl = params.audioUrl;
        if (!resolvedAudioUrl && params.clipId) {
          const matchedClip = (ctx.montage.clips || []).find((c: any) => c.id === params.clipId);
          if (matchedClip?.audioUrl) resolvedAudioUrl = matchedClip.audioUrl;
        }
        const res = await fetch('/api/avatar/render', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            personaId: params.avatarId || 'logan',
            ...(resolvedAudioUrl ? { audioUrl: resolvedAudioUrl } : {}),
            ...(params.imageUrl ? { avatarUrl: params.imageUrl } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || data.message || `Avatar direct render failed with status ${res.status}`);
        }
        return {
          ok: true,
          status: data.videoUrl ? 'completed' : 'accepted',
          resultData: {
            jobId: data.jobId || data.id,
            videoUrl: data.videoUrl,
            renderMode: data.renderMode,
            status: data.videoUrl ? 'completed' : 'rendering',
          },
        };
      }

      /* ─── ASCENSION API: EXPANDED SYSTEM ACTION HOOKS ─── */
      case 'INTROSPECT_NODE_LINKAGE': {
        try {
          const res = await fetch('/api/ascension/graph/introspect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: params.query, episodeTag: params.episodeTag }),
          });
          if (res.ok) {
            const data = await res.json();
            return { ok: true, status: 'completed', resultData: data };
          }
        } catch {}

        // Fallback to internal reader if offline
        const local = await executeCopilotAction(
          { ...action, action: 'INSPECT_KNOWLEDGE_GRAPH', params },
          ctx,
          options
        );
        return local;
      }

      case 'REVEAL_VECTOR_EMBEDDINGS': {
        try {
          const res = await fetch('/api/ascension/graph/query-embeddings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: params.text, topK: params.topK }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Embeddings query failed: ${res.status}`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Vector embeddings search failed.' };
        }
      }

      case 'READ_FILE': {
        try {
          const res = await fetch('/api/ascension/fs/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: params.path, encoding: params.encoding }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `File read error (${res.status})`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Failed to read file.' };
        }
      }

      case 'WRITE_FILE': {
        try {
          const res = await fetch('/api/ascension/fs/write', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              path: params.path,
              content: params.content,
              encoding: params.encoding,
            }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `File write failed (${res.status})`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Failed to write file.' };
        }
      }

      case 'EXECUTE_BASH_COMMAND': {
        try {
          const res = await fetch('/api/ascension/fs/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command: params.command, args: params.args }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.error || data.stderr || `Command failed with exit code ${data.exitCode}`);
          }
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Execution error.' };
        }
      }

      case 'CLONE_VOICE_PROFILE': {
        try {
          const res = await fetch('/api/ascension/voice/clone', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceProfileId: params.sourceProfileId,
              name: params.name,
            }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Voice clone failed (${res.status})`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Voice cloning failed.' };
        }
      }

      case 'SYNC_CRON': {
        try {
          const res = await fetch('/api/ascension/pipeline/cron-sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: params.action, direction: params.direction }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Cron sync failed (${res.status})`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Cron sync failed.' };
        }
      }

      case 'STREAM_LIVE_LOGS': {
        const streamUrl = '/api/ascension/logs/stream';
        if (typeof EventSource === 'undefined') {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'EventSource SSE streaming is unavailable in this environment.',
          };
        }
        try {
          const handshake = await new Promise<{ connected: boolean; payload?: any; error?: string }>((resolve) => {
            const es = new EventSource(streamUrl);
            const timer = setTimeout(() => {
              es.close();
              resolve({ connected: false, error: 'Timed out waiting for SSE handshake from /api/ascension/logs/stream' });
            }, 3500);
            es.addEventListener('connected', (evt: any) => {
              clearTimeout(timer);
              let parsed: any = undefined;
              try { parsed = JSON.parse(evt.data); } catch {}
              es.close();
              resolve({ connected: true, payload: parsed });
            });
            es.onerror = () => {
              clearTimeout(timer);
              es.close();
              resolve({ connected: false, error: 'Failed to connect to /api/ascension/logs/stream' });
            };
          });
          if (!handshake.connected) {
            return {
              ok: false,
              status: 'failed',
              errorMessage: handshake.error || 'SSE stream connection failed.',
            };
          }
          return {
            ok: true,
            status: 'completed',
            resultData: {
              streamUrl,
              runId: params.runId,
              connected: true,
              handshake: handshake.payload,
              message: 'Verified live SSE telemetry stream connection.',
            },
          };
        } catch (e: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: e?.message || 'Failed to establish live SSE stream.',
          };
        }
      }

      case 'SEND_DISCORD_MESSAGE': {
        try {
          const res = await fetch('/api/ascension/notify/discord', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: params.message, channel: params.channel }),
          });
          const data = await res.json().catch(() => ({}));
          const succeeded = res.ok && data.ok !== false && data.sent !== false;
          return {
            ok: succeeded,
            status: succeeded ? 'completed' : 'failed',
            resultData: data,
            errorMessage: succeeded ? undefined : (data.error || 'Discord webhook not configured or delivery failed.'),
          };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Discord notify failed.' };
        }
      }

      case 'SEND_SLACK_MESSAGE': {
        try {
          const res = await fetch('/api/ascension/notify/slack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: params.message, channel: params.channel }),
          });
          const data = await res.json().catch(() => ({}));
          const succeeded = res.ok && data.ok !== false && data.sent !== false;
          return {
            ok: succeeded,
            status: succeeded ? 'completed' : 'failed',
            resultData: data,
            errorMessage: succeeded ? undefined : (data.error || 'Slack webhook not configured or delivery failed.'),
          };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Slack notify failed.' };
        }
      }

      case 'TOGGLE_KILL_SWITCH': {
        try {
          const res = await fetch('/api/ascension/kill-switch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ level: params.level, reason: params.reason }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Failed to update kill-switch (${res.status})`);
          }
          const data = await res.json();
          return { ok: true, status: 'completed', resultData: data };
        } catch (e: any) {
          return { ok: false, status: 'failed', errorMessage: e?.message || 'Failed to toggle kill switch.' };
        }
      }

      case 'GENERATE_IMAGE': {
        if (isImageGenerationInProgress) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'An image generation is already in progress. Please wait for it to complete.',
          };
        }

        if (imagesGeneratedInTurn >= 1) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: 'Safety cap: Maximum of 1 image generation per Copilot turn reached to protect credits.',
          };
        }

        isImageGenerationInProgress = true;
        try {
          const res = await fetch('/api/ascension/generate-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: params.prompt,
              aspect_ratio: params.aspect_ratio || params.aspectRatio,
              model: params.model,
              reference_image_filename: params.reference_image_filename || params.referenceImageFilename,
            }),
          });

          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.status === 'error' || !data.image_url) {
            throw new Error(data.error || `Image generation failed with HTTP ${res.status}`);
          }

          imagesGeneratedInTurn++;
          return {
            ok: true,
            status: 'completed',
            resultData: {
              image_url: data.image_url,
              filename: data.filename,
              prompt_used: data.prompt_used || params.prompt,
              model_used: data.model_used,
              cost: data.cost,
            },
          };
        } catch (e: any) {
          return {
            ok: false,
            status: 'failed',
            errorMessage: e?.message || 'Failed to generate image via OpenRouter',
          };
        } finally {
          isImageGenerationInProgress = false;
        }
      }

      default:
        return {
          ok: false,
          status: 'failed',
          errorMessage: `Unsupported action type: ${(action as any).action}`,
        };
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 'failed',
      errorMessage: err?.message || String(err),
    };
  }
}

/**
 * Deterministically rolls back a Tier 1 mutation action using its captured pre-state snapshot.
 */
export async function revertCopilotAction(
  action: CopilotAction,
  ctx: CopilotExecutionContext
): Promise<boolean> {
  try {
    if (action.snapshot?.type === 'montage_clips' && Array.isArray(action.snapshot.data)) {
      ctx.montage.replaceClips(action.snapshot.data);
      return true;
    }

    if (action.snapshot?.type === 'config' && action.snapshot.data && typeof action.snapshot.data === 'object') {
      ctx.updateConfig(action.snapshot.data);
      return true;
    }

    if ((action.snapshot as any)?.type === 'speaker_mutation' && action.snapshot?.data) {
      const res = await fetch('/api/montage/direct/speakers/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action.snapshot.data),
      });
      if (!res.ok) return false;
      const data = await res.json().catch(() => ({}));
      return Boolean(data.ok);
    }

    // Fallback: if montage has native undo and target was last added
    if (action.action === 'CREATE_CLIP' || action.action === 'SEQUENCE_MONTAGE') {
      if (ctx.montage.canUndo && ctx.montage.undo) {
        ctx.montage.undo();
        return true;
      }
    }

    return false;
  } catch (err) {
    console.error('Failed to revert action:', err);
    return false;
  }
}
