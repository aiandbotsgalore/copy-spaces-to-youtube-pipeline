/**
 * Zod contracts and Tier authorization logic for all SpacePipe Copilot actions.
 * Enforces:
 *   - Zod-at-every-boundary rule.
 *   - Single unified validate -> authorize -> execute -> report boundary.
 *   - Security: Zero access to secrets (githubToken, API keys).
 *   - Tier 0 (immediate), Tier 1 (auto-apply allowed + undo required), Tier 2 (explicit confirmation required).
 */
import { z } from 'zod';
import type { ActionTier, CopilotActionType } from '../copilotTypes';

/* -------------------------------------------------------------------------- */
/* Forbidden Keys & Secret Protection                                          */
/* -------------------------------------------------------------------------- */

export const FORBIDDEN_CONFIG_KEYS = new Set([
  'githubtoken',
  'token',
  'apikey',
  'api_key',
  'secret',
  'password',
  'directorapikey',
  'cheaperinferenceapikey',
  'auth',
]);

export function containsForbiddenSecretKey(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
    if (FORBIDDEN_CONFIG_KEYS.has(normalized)) return key;
    const val = (obj as Record<string, unknown>)[key];
    if (val && typeof val === 'object') {
      const nested = containsForbiddenSecretKey(val);
      if (nested) return nested;
    }
  }
  return null;
}

export function containsSecretContent(text: string): boolean {
  if (!text) return false;
  const secretPattern = /(?:ghp_[a-zA-Z0-9]{16,}|github_pat_[a-zA-Z0-9_]{16,}|(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[a-zA-Z0-9_\-\.]{16,}['"]?)/i;
  return secretPattern.test(text);
}

export const SENSITIVE_CONFIG_KEYS = new Set([
  'scheduledCron',
  'enableScheduledMonitoring',
  'enableDiscordWebhook',
  'discordWebhookUrl',
  'enableSlackWebhook',
  'slackWebhookUrl',
  'ownerName',
  'repoName',
  'repoOwner',
  'targetRepo',
  'autoPublishYouTube',
  'youtubePrivacy',
]);

/* -------------------------------------------------------------------------- */
/* Action Parameter Schemas                                                   */
/* -------------------------------------------------------------------------- */

export const CreateClipParamsSchema = z.object({
  title: z.preprocess(v => String(v || '').trim() || 'Extracted Soundbite', z.string()),
  quote: z.preprocess(v => String(v || '').trim(), z.string()),
  speaker: z.preprocess(v => String(v || '').trim() || 'Unknown', z.string()),
  startSec: z.preprocess(v => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }, z.number().nonnegative()),
  endSec: z.preprocess(v => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : 30;
  }, z.number().positive()),
  category: z.preprocess(v => String(v || '').trim() || 'Highlights', z.string().optional()),
  viralScore: z.preprocess(v => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 75;
  }, z.number().min(0).max(100).optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  sourceTitle: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  audioUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).refine(data => data.endSec > data.startSec, {
  message: 'endSec must be strictly greater than startSec',
  path: ['endSec'],
}).refine(data => (data.endSec - data.startSec) <= 36000, {
  message: 'Episode/clip duration exceeds the 10-hour chunking ceiling (36,000s). Must be sliced into Parts per YouTube policy.',
  path: ['endSec'],
});

export const TrimClipParamsSchema = z.object({
  clipId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'clipId is required')),
  newStartSec: z.preprocess(v => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }, z.number().nonnegative()),
  newEndSec: z.preprocess(v => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }, z.number().positive()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).refine(data => data.newEndSec > data.newStartSec, {
  message: 'newEndSec must be strictly greater than newStartSec',
  path: ['newEndSec'],
});

export const SequenceMontageParamsSchema = z.object({
  clipIds: z.array(z.string().min(1)).min(1, 'clipIds must contain at least 1 clip id'),
  preset: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  tensionScores: z.record(z.string(), z.number().min(1).max(10)).optional(),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const AuditionMontageParamsSchema = z.object({
  startFromIndex: z.preprocess(v => (v !== undefined ? Number(v) : 0), z.number().int().nonnegative().optional()),
});

export const PlayAudioParamsSchema = z.object({
  timestampSec: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().nonnegative().optional()),
  audioUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  title: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const PauseAudioParamsSchema = z.object({}).optional();

export const SeekAudioParamsSchema = z.object({
  timestampSec: z.preprocess(v => Number(v) || 0, z.number().nonnegative()),
});

export const NavigateTabParamsSchema = z.object({
  tab: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'tab is required')),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

function parseFlexibleTimestampSec(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  const raw = String(val).trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Number(raw));
  const parts = raw.split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

export const LoadEpisodeParamsSchema = z.object({
  episodeTag: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'episodeTag is required')),
  title: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  startSec: z.preprocess(parseFlexibleTimestampSec, z.number().nonnegative().optional()),
  timestampSec: z.preprocess(parseFlexibleTimestampSec, z.number().nonnegative().optional()),
  timestamp: z.preprocess(v => (v !== undefined && v !== null ? String(v).trim() : undefined), z.string().optional()),
  partNumber: z.preprocess(
    v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined),
    z.number().int().positive().optional(),
  ),
  autoplay: z.boolean().optional(),
});

export const SearchTranscriptsParamsSchema = z.object({
  query: z.preprocess(v => String(v || '').trim(), z.string().default('')),
  scope: z.enum(['all_transcripts', 'active_episode']).default('all_transcripts'),
  speaker_hint: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  speaker: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  timestamp_sec: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().nonnegative().optional()),
  max_duration_sec: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().positive().optional()),
});

export const UpdateConfigParamsSchema = z.object({
  updates: z.record(z.string(), z.unknown()).refine(
    updates => {
      const forbidden = containsForbiddenSecretKey(updates);
      return !forbidden;
    },
    { message: 'Security violation: Writing auth credentials, tokens, or secrets is strictly forbidden.' }
  ),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const EnqueueSpaceParamsSchema = z.object({
  url: z.preprocess(v => (v !== undefined ? String(v).trim() : undefined), z.string().optional()),
  spaceUrl: z.preprocess(v => (v !== undefined ? String(v).trim() : undefined), z.string().optional()),
  targetQueue: z.preprocess(v => {
    if (v === 'batch' || v === 'batch_queue.txt') return 'batch_queue.txt';
    return 'space_queue.txt';
  }, z.enum(['space_queue.txt', 'batch_queue.txt'])).default('space_queue.txt'),
  queueType: z.preprocess(v => (v !== undefined ? String(v).trim() : undefined), z.string().optional()),
  title: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  note: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).transform(data => {
  const finalUrl = (data.url || data.spaceUrl || '').trim();
  const finalQueue = (data.queueType === 'batch' || data.targetQueue === 'batch_queue.txt') ? 'batch_queue.txt' : 'space_queue.txt';
  return {
    ...data,
    url: finalUrl,
    spaceUrl: finalUrl,
    targetQueue: finalQueue,
    queueType: finalQueue === 'batch_queue.txt' ? 'batch' : 'priority',
  };
}).refine(data => {
  try {
    const parsed = new URL(data.url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}, { message: 'Must be a valid HTTP/HTTPS URL (Twitter/X, YouTube, etc.)', path: ['url'] });

export const DispatchWorkflowParamsSchema = z.object({
  workflowFile: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'workflowFile is required').refine(
    f => f.endsWith('.yml') || f.endsWith('.yaml'),
    { message: 'workflowFile must end with .yml or .yaml' }
  )),
  inputs: z.record(z.string(), z.string()).optional(),
  ref: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const GetQueueParamsSchema = z.object({
  queue: z.enum(['space_queue.txt', 'batch_queue.txt', 'all']).optional(),
  queueType: z.enum(['priority', 'batch', 'both', 'all', 'space_queue.txt', 'batch_queue.txt']).optional(),
}).transform(data => {
  let queue: 'space_queue.txt' | 'batch_queue.txt' | 'all' = data.queue || 'all';
  if (!data.queue && data.queueType) {
    if (data.queueType === 'priority' || data.queueType === 'space_queue.txt') queue = 'space_queue.txt';
    else if (data.queueType === 'batch' || data.queueType === 'batch_queue.txt') queue = 'batch_queue.txt';
    else queue = 'all';
  }
  return { queue, queueType: data.queueType };
});

export const GetRunHistoryParamsSchema = z.object({
  limit: z.preprocess(v => (v !== undefined ? Number(v) : 10), z.number().int().min(1).max(50).default(10)),
  status: z.enum(['all', 'active', 'failed', 'completed']).default('all'),
});

export const GetRunJobsParamsSchema = z.object({
  runId: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().int().positive('runId must be a positive integer').optional()),
  runIds: z.array(z.preprocess(v => Number(v), z.number().int().positive())).optional(),
}).transform(data => {
  const ids: number[] = [];
  if (Array.isArray(data.runIds)) {
    for (const id of data.runIds) {
      if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    }
  }
  if (data.runId !== undefined && !ids.includes(data.runId)) {
    ids.unshift(data.runId);
  }
  return {
    runId: ids[0],
    runIds: ids,
  };
}).refine(data => data.runIds.length > 0, {
  message: 'runId or runIds (at least 1 positive integer) is required',
  path: ['runId'],
});

export const GetVoiceProfilesParamsSchema = z.object({
  filter: z.enum(['all', 'enrolled', 'missing_avatar']).default('all'),
});

export const GetScriptProjectsParamsSchema = z.object({
  limit: z.preprocess(v => (v !== undefined ? Number(v) : 10), z.number().int().min(1).max(50).default(10)),
});

export const InspectKnowledgeGraphParamsSchema = z.object({
  query: z.preprocess(v => (v !== undefined ? String(v).trim() : ''), z.string().optional()),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  entityType: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).refine(data => Boolean((data.query && data.query.length > 0) || (data.episodeTag && data.episodeTag.length > 0)), {
  message: 'query or episodeTag is required',
  path: ['query'],
});

export const CreateProjectParamsSchema = z.object({
  title: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().max(200).optional()),
  releaseTags: z.array(z.string().min(1)).optional(),
  sourceEpisodeTags: z.array(z.string().min(1)).optional(),
  targetRuntimeSec: z.preprocess(v => Number(v) || 900, z.number().min(30).max(7200)),
  format: z.string().optional(),
  thesis: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().max(500).optional()),
}).transform(data => {
  const tags = (data.releaseTags && data.releaseTags.length > 0)
    ? data.releaseTags
    : (data.sourceEpisodeTags && data.sourceEpisodeTags.length > 0 ? data.sourceEpisodeTags : []);
  return {
    ...data,
    releaseTags: tags,
  };
}).refine(data => data.releaseTags.length > 0, {
  message: 'At least 1 recording release tag (releaseTags or sourceEpisodeTags) is required',
  path: ['releaseTags'],
});

export const AnalyzeProjectParamsSchema = z.object({
  projectId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'projectId is required')),
  mode: z.enum(['subscription', 'fallback']).default('subscription'),
  maxUsd: z.preprocess(v => (v !== undefined ? Number(v) : 2.0), z.number().nonnegative().default(2.0)),
  force: z.boolean().default(false),
});

export const OutlineProjectParamsSchema = z.object({
  projectId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'projectId is required')),
  mode: z.enum(['subscription', 'fallback']).default('subscription'),
  maxUsd: z.preprocess(v => (v !== undefined ? Number(v) : 1.5), z.number().nonnegative().default(1.5)),
});

export const DraftProjectParamsSchema = z.object({
  projectId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'projectId is required')),
  mode: z.enum(['subscription', 'fallback']).default('subscription'),
  maxUsd: z.preprocess(v => (v !== undefined ? Number(v) : 3.0), z.number().nonnegative().default(3.0)),
});

export const RefineProjectParamsSchema = z.object({
  projectId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'projectId is required')),
  mode: z.enum(['subscription', 'fallback']).default('subscription'),
  maxUsd: z.preprocess(v => (v !== undefined ? Number(v) : 4.0), z.number().nonnegative().default(4.0)),
});

export const SynthesizeVoxParamsSchema = z.object({
  text: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'text is required')),
  voiceId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  speaker: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  speed: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().min(0.5).max(2.0).optional()),
  sceneId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).transform(data => {
  const defaultSpeaker = __PUBLIC_BUILD__ ? 'Host' : 'Logan';
  return {
    ...data,
    speaker: data.speaker || data.voiceId || defaultSpeaker,
    voiceId: data.voiceId || data.speaker || defaultSpeaker,
  };
});

export const RenderAvatarParamsSchema = z.object({
  clipId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  audioUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  avatarId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  imageUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).refine(data => Boolean(data.clipId || data.audioUrl), {
  message: 'clipId or audioUrl is required',
  path: ['clipId'],
});

export const GetTranscriptGapsParamsSchema = z.object({
  limit: z.preprocess(v => (v !== undefined ? Number(v) : 10), z.number().int().positive().default(10)),
});

export const DispatchTranscriptBackfillParamsSchema = z.object({
  limit: z.preprocess(v => (v !== undefined ? Number(v) : 5), z.number().int().positive().default(5)),
  tags: z.array(z.string()).optional(),
});

export const ApproveSpeakerParamsSchema = z.object({
  candidateId: z.string().optional(),
  episodeId: z.string(),
  rawSpeaker: z.string(),
  resolvedName: z.string().optional(),
  scope: z.enum(['cluster', 'segment', 'episode']).optional(),
  segmentIdx: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().int().nonnegative().optional()),
  startSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
  endSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
}).transform(data => {
  const hasNarrowTarget = data.segmentIdx !== undefined || data.startSec !== undefined || data.endSec !== undefined;
  return {
    ...data,
    scope: data.scope ?? (hasNarrowTarget ? 'segment' : undefined),
  };
});

export const RejectSpeakerParamsSchema = z.object({
  candidateId: z.string().optional(),
  episodeId: z.string(),
  rawSpeaker: z.string(),
  scope: z.enum(['cluster', 'segment', 'episode']).optional(),
  segmentIdx: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().int().nonnegative().optional()),
  startSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
  endSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
});

export const RelabelSpeakerParamsSchema = z.object({
  candidateId: z.string().optional(),
  episodeId: z.string(),
  rawSpeaker: z.string(),
  resolvedName: z.string(),
  scope: z.enum(['cluster', 'segment', 'episode']).optional(),
  segmentIdx: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().int().nonnegative().optional()),
  startSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
  endSec: z.preprocess(v => (v !== undefined && v !== null && v !== '' ? Number(v) : undefined), z.number().nonnegative().optional()),
}).transform(data => {
  const hasNarrowTarget = data.segmentIdx !== undefined || data.startSec !== undefined || data.endSec !== undefined;
  return {
    ...data,
    scope: data.scope ?? (hasNarrowTarget ? 'segment' : undefined),
  };
});

export const LoadContradictionReelParamsSchema = z.object({
  pairingId: z.string(),
  title: z.string().optional(),
  preClip: z.object({
    episodeTag: z.string(),
    startSec: z.number(),
    endSec: z.number(),
    speaker: z.string().optional(),
    label: z.string().optional(),
  }).optional(),
  postClip: z.object({
    episodeTag: z.string(),
    startSec: z.number(),
    endSec: z.number(),
    speaker: z.string().optional(),
    label: z.string().optional(),
  }).optional(),
});

export const MutateKnowledgeGraphParamsSchema = z.object({
  type: z.enum(['add_node', 'add_edge', 'reload_episode', 'purge_vectors']),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  nodeData: z.record(z.string(), z.unknown()).optional(),
  edgeData: z.record(z.string(), z.unknown()).optional(),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const PurgeAndReindexParamsSchema = z.object({
  episodeTag: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'episodeTag is required')),
  purgeCorrupted: z.boolean().default(true),
  reindex: z.boolean().default(true),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const RenderMontageParamsSchema = z.object({
  format: z.enum(['wav', 'mp4']).default('wav'),
  clipIds: z.array(z.string()).optional(),
  filename: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  normalizePeak: z.boolean().default(true),
  antiClickFades: z.boolean().default(true),
  gapSec: z.preprocess(v => (v !== undefined ? Number(v) : 0.35), z.number().nonnegative().default(0.35)),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const FetchRawAudioParamsSchema = z.object({
  audioUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  clipId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const SelectClipFileParamsSchema = z.object({
  clipId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  audioUrl: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'audioUrl is required')),
  title: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  source: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const WriteWorkflowFileParamsSchema = z.object({
  filename: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'filename is required').refine(
    f => (f.endsWith('.yml') || f.endsWith('.yaml')) && !f.includes('..') && !f.includes('/') && !f.includes('\\'),
    { message: 'filename must be a valid YAML file name (e.g., monitor.yml) without path traversal' }
  )),
  content: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'content is required').refine(
    c => !containsSecretContent(c),
    { message: 'Security violation: workflow content contains hardcoded authentication tokens or secrets' }
  )),
  commitMessage: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const GetServerLogsParamsSchema = z.object({
  runId: z.preprocess(v => Number(v), z.number().int().positive('runId must be a positive integer')),
  jobId: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().int().positive().optional()),
  stepName: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  lines: z.preprocess(v => (v !== undefined ? Number(v) : 100), z.number().int().min(1).max(1000).default(100)),
});

export const AutoExecuteVoxParamsSchema = z.object({
  text: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'text is required')),
  voiceId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  sceneId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  speed: z.preprocess(v => (v !== undefined ? Number(v) : 1.0), z.number().min(0.25).max(3.0).default(1.0)),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const EnrollVoiceProfileParamsSchema = z.object({
  speakerName: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'speakerName is required')),
  audioUrl: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'audioUrl is required')),
  vocalTraits: z.array(z.string()).optional(),
  aliases: z.array(z.string()).optional(),
  identityVerified: z.boolean().default(true),
  notes: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const RenderAvatarDirectParamsSchema = z.object({
  clipId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  avatarId: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  audioUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  imageUrl: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

/* -------------------------------------------------------------------------- */
/* Ascension API Action Parameter Schemas                                     */
/* -------------------------------------------------------------------------- */

export const IntrospectNodeLinkageParamsSchema = z.object({
  query: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  episodeTag: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const RevealVectorEmbeddingsParamsSchema = z.object({
  text: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'text is required')),
  topK: z.preprocess(v => (v !== undefined ? Number(v) : 5), z.number().int().min(1).max(50).default(5)),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const ReadFileParamsSchema = z.object({
  path: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'path is required')),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const WriteFileParamsSchema = z.object({
  path: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'path is required')),
  content: z.preprocess(v => String(v || '').trim(), z.string()),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
}).refine(data => !containsSecretContent(data.content), {
  message: 'Security violation: file content contains hardcoded authentication tokens or secrets',
  path: ['content'],
});

export const ExecuteBashCommandParamsSchema = z.object({
  command: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'command is required')),
  args: z.array(z.string()).optional(),
  reason: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'reason is required for bash execution')),
}).refine(data => {
  const baseCmd = data.command.toLowerCase().split(/[\\/]/).pop() || '';
  const allowlist = ['ls', 'dir', 'cat', 'ffprobe', 'ffmpeg', 'sha256sum', 'stat', 'du', 'df', 'wc'];
  return allowlist.includes(baseCmd);
}, {
  message: 'Command is not in allowlist (ls, dir, cat, ffprobe, ffmpeg, sha256sum, stat, du, df, wc)',
  path: ['command'],
}).refine(data => {
  const metacharacters = /[;&|`$><()]/;
  if (metacharacters.test(data.command)) return false;
  if (data.args && data.args.some(a => metacharacters.test(a))) return false;
  return true;
}, {
  message: 'Command contains forbidden shell metacharacters',
  path: ['command'],
});

export const CloneVoiceProfileParamsSchema = z.object({
  sourceProfileId: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'sourceProfileId is required')),
  name: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'name is required')),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const SyncCronParamsSchema = z.object({
  action: z.enum(['sync', 'dry-run']).default('dry-run'),
  direction: z.enum(['config_to_workflow', 'workflow_to_config']).default('config_to_workflow'),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const StreamLiveLogsParamsSchema = z.object({
  runId: z.preprocess(v => (v !== undefined ? Number(v) : undefined), z.number().int().positive().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const SendDiscordMessageParamsSchema = z.object({
  message: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'message is required')),
  channel: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const SendSlackMessageParamsSchema = z.object({
  message: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'message is required')),
  channel: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

export const ToggleKillSwitchParamsSchema = z.object({
  level: z.enum(['resume', 'pause', 'permanent']),
  reason: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'reason is required for kill switch change')),
});

export const GenerateImageParamsSchema = z.object({
  prompt: z.preprocess(v => String(v || '').trim(), z.string().min(1, 'prompt is required')),
  aspectRatio: z.preprocess(v => {
    const s = String(v || '').trim();
    return ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', 'auto'].includes(s) ? s : undefined;
  }, z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', 'auto']).optional()),
  aspect_ratio: z.preprocess(v => {
    const s = String(v || '').trim();
    return ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', 'auto'].includes(s) ? s : undefined;
  }, z.enum(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', 'auto']).optional()),
  model: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  referenceImageFilename: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reference_image_filename: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
  reason: z.preprocess(v => (v ? String(v).trim() : undefined), z.string().optional()),
});

/* -------------------------------------------------------------------------- */
/* Action Schema Registry                                                     */
/* -------------------------------------------------------------------------- */

export const ACTION_SCHEMAS: Record<CopilotActionType, z.ZodType<any>> = {
  CREATE_CLIP: CreateClipParamsSchema,
  TRIM_CLIP: TrimClipParamsSchema,
  SEQUENCE_MONTAGE: SequenceMontageParamsSchema,
  AUDITION_MONTAGE: AuditionMontageParamsSchema,
  RENDER_MONTAGE: RenderMontageParamsSchema,
  FETCH_RAW_AUDIO: FetchRawAudioParamsSchema,
  SELECT_CLIP_FILE: SelectClipFileParamsSchema,
  PLAY_AUDIO: PlayAudioParamsSchema,
  PAUSE_AUDIO: PauseAudioParamsSchema,
  SEEK_AUDIO: SeekAudioParamsSchema,
  NAVIGATE_TAB: NavigateTabParamsSchema,
  LOAD_EPISODE: LoadEpisodeParamsSchema,
  SEARCH_TRANSCRIPTS: SearchTranscriptsParamsSchema,
  UPDATE_CONFIG: UpdateConfigParamsSchema,
  ENQUEUE_SPACE: EnqueueSpaceParamsSchema,
  DISPATCH_WORKFLOW: DispatchWorkflowParamsSchema,
  WRITE_WORKFLOW_FILE: WriteWorkflowFileParamsSchema,
  GET_SERVER_LOGS: GetServerLogsParamsSchema,
  GET_QUEUE: GetQueueParamsSchema,
  GET_RUN_HISTORY: GetRunHistoryParamsSchema,
  GET_RUN_JOBS: GetRunJobsParamsSchema,
  GET_VOICE_PROFILES: GetVoiceProfilesParamsSchema,
  ENROLL_VOICE_PROFILE: EnrollVoiceProfileParamsSchema,
  GET_SCRIPT_PROJECTS: GetScriptProjectsParamsSchema,
  INSPECT_KNOWLEDGE_GRAPH: InspectKnowledgeGraphParamsSchema,
  MUTATE_KNOWLEDGE_GRAPH: MutateKnowledgeGraphParamsSchema,
  PURGE_AND_REINDEX: PurgeAndReindexParamsSchema,
  CREATE_PROJECT: CreateProjectParamsSchema,
  ANALYZE_PROJECT: AnalyzeProjectParamsSchema,
  OUTLINE_PROJECT: OutlineProjectParamsSchema,
  DRAFT_PROJECT: DraftProjectParamsSchema,
  REFINE_PROJECT: RefineProjectParamsSchema,
  SYNTHESIZE_VOX: SynthesizeVoxParamsSchema,
  AUTO_EXECUTE_VOX: AutoExecuteVoxParamsSchema,
  GET_TRANSCRIPT_GAPS: GetTranscriptGapsParamsSchema,
  DISPATCH_TRANSCRIPT_BACKFILL: DispatchTranscriptBackfillParamsSchema,
  RENDER_AVATAR: RenderAvatarParamsSchema,
  RENDER_AVATAR_DIRECT: RenderAvatarDirectParamsSchema,
  APPROVE_SPEAKER: ApproveSpeakerParamsSchema,
  REJECT_SPEAKER: RejectSpeakerParamsSchema,
  RELABEL_SPEAKER: RelabelSpeakerParamsSchema,
  LOAD_CONTRADICTION_REEL: LoadContradictionReelParamsSchema,
  INTROSPECT_NODE_LINKAGE: IntrospectNodeLinkageParamsSchema,
  REVEAL_VECTOR_EMBEDDINGS: RevealVectorEmbeddingsParamsSchema,
  READ_FILE: ReadFileParamsSchema,
  WRITE_FILE: WriteFileParamsSchema,
  EXECUTE_BASH_COMMAND: ExecuteBashCommandParamsSchema,
  CLONE_VOICE_PROFILE: CloneVoiceProfileParamsSchema,
  SYNC_CRON: SyncCronParamsSchema,
  STREAM_LIVE_LOGS: StreamLiveLogsParamsSchema,
  SEND_DISCORD_MESSAGE: SendDiscordMessageParamsSchema,
  SEND_SLACK_MESSAGE: SendSlackMessageParamsSchema,
  TOGGLE_KILL_SWITCH: ToggleKillSwitchParamsSchema,
  GENERATE_IMAGE: GenerateImageParamsSchema,
};

/**
 * Validates action parameters with its corresponding Zod schema.
 * Throws or returns error description on failure.
 */
export function validateActionParams(
  actionType: CopilotActionType,
  rawParams: Record<string, unknown>
): { ok: true; data: Record<string, any> } | { ok: false; error: string } {
  const schema = ACTION_SCHEMAS[actionType];
  if (!schema) {
    return { ok: false, error: `Unrecognized action type: ${actionType}` };
  }

  // Pre-check for forbidden secret keys
  const forbidden = containsForbiddenSecretKey(rawParams);
  if (forbidden) {
    return {
      ok: false,
      error: `Security violation: parameter '${forbidden}' is an unauthorized authentication credential.`,
    };
  }

  const result = schema.safeParse(rawParams || {});
  if (!result.success) {
    const issues = result.error.issues.map(i => `${i.path.join('.') || 'param'}: ${i.message}`).join('; ');
    return { ok: false, error: `Validation failed for ${actionType}: ${issues}` };
  }

  return { ok: true, data: result.data };
}

/**
 * Determines the authorization tier for an action instance based on what it actually modifies.
 * Tier 0: Run immediately (search, inspect, navigate, play, pause, seek, logs, fetch audio).
 * Tier 1: Auto-apply allowed if Auto-Apply is on; reliable undo snapshot required.
 * Tier 2: Explicit user confirmation required (destinations, pipelines, cloud dispatch, sensitive config, costs, workflow file write, kill switch).
 */
export function resolveActionTier(actionType: CopilotActionType, params: Record<string, any>): ActionTier {
  switch (actionType) {
    case 'SEARCH_TRANSCRIPTS':
    case 'GET_QUEUE':
    case 'GET_RUN_HISTORY':
    case 'GET_RUN_JOBS':
    case 'GET_VOICE_PROFILES':
    case 'GET_SCRIPT_PROJECTS':
    case 'INSPECT_KNOWLEDGE_GRAPH':
    case 'FETCH_RAW_AUDIO':
    case 'GET_SERVER_LOGS':
    case 'STREAM_LIVE_LOGS':
    case 'READ_FILE':
    case 'INTROSPECT_NODE_LINKAGE':
    case 'REVEAL_VECTOR_EMBEDDINGS':
    case 'PLAY_AUDIO':
    case 'PAUSE_AUDIO':
    case 'SEEK_AUDIO':
    case 'NAVIGATE_TAB':
    case 'LOAD_EPISODE':
    case 'AUDITION_MONTAGE':
    case 'GENERATE_IMAGE':
      return 0;

    case 'CREATE_CLIP':
    case 'TRIM_CLIP':
    case 'SEQUENCE_MONTAGE':
    case 'RENDER_MONTAGE':
    case 'SELECT_CLIP_FILE':
    case 'MUTATE_KNOWLEDGE_GRAPH':
    case 'PURGE_AND_REINDEX':
    case 'AUTO_EXECUTE_VOX':
    case 'ENROLL_VOICE_PROFILE':
    case 'CLONE_VOICE_PROFILE':
    case 'SYNC_CRON':
    case 'APPROVE_SPEAKER':
    case 'REJECT_SPEAKER':
    case 'RELABEL_SPEAKER':
    case 'LOAD_CONTRADICTION_REEL':
      return 1;

    case 'UPDATE_CONFIG': {
      const updates = (params?.updates || {}) as Record<string, unknown>;
      // If any updated key touches sensitive destination/schedule settings, escalate to Tier 2
      const touchesSensitive = Object.keys(updates).some(k => SENSITIVE_CONFIG_KEYS.has(k));
      return touchesSensitive ? 2 : 1;
    }

    case 'WRITE_FILE':
    case 'SEND_DISCORD_MESSAGE':
    case 'SEND_SLACK_MESSAGE':
    case 'EXECUTE_BASH_COMMAND':
    case 'WRITE_WORKFLOW_FILE':
    case 'TOGGLE_KILL_SWITCH':
    case 'ENQUEUE_SPACE':
    case 'DISPATCH_WORKFLOW':
    case 'CREATE_PROJECT':
    case 'ANALYZE_PROJECT':
    case 'OUTLINE_PROJECT':
    case 'DRAFT_PROJECT':
    case 'REFINE_PROJECT':
    case 'SYNTHESIZE_VOX':
    case 'RENDER_AVATAR':
    case 'RENDER_AVATAR_DIRECT':
    case 'DISPATCH_TRANSCRIPT_BACKFILL':
      return 2;

    default:
      return 2;
  }
}