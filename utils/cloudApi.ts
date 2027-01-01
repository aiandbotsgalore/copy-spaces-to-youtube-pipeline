/**
 * Typed client for SpacePipe Public Cloud endpoints (`/api/auth/*` and `/api/cloud/*`)
 * plus lightweight adapters that map Cloud Spaces/Jobs to existing Studio types.
 */
import type { Release, WorkflowRun } from '../types';

export interface CloudUser {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string;
  feedSlug: string;
  podcastTitle: string;
  podcastDescription: string;
  podcastAuthor: string;
  storageUsedBytes: number;
  storageReservedBytes: number;
  storageQuotaBytes: number;
  lastLoginAt: string;
}

export interface CloudFeeds {
  podcast: string;
  archive: string;
  clips: string;
}

export interface CloudSessionResponse {
  configured: boolean;
  authenticated: boolean;
  user?: CloudUser;
  feeds?: CloudFeeds;
}

export interface CloudSpacePart {
  id: string;
  partNumber: number;
  label: string;
  partToken: string;
  mimeType: 'audio/mp4' | 'audio/mpeg';
  sizeBytes: number;
  durationSec: number;
  startSec: number;
  endSec: number | null;
  isArchiveOnly: boolean;
  mediaUrl: string;
  downloadUrl: string;
}

export interface CloudChapterMarker {
  startSec: number;
  title: string;
  summary?: string;
}

export interface CloudEpisodeSummary {
  spaceId: string;
  summary: string;
  suggestedTitle: string;
  chapters: CloudChapterMarker[];
  model: string;
  updatedAt: string;
}

export interface CloudSpace {
  id: string;
  sourceUrl: string | null;
  sourceId: string | null;
  title: string;
  hostHandle: string;
  description: string;
  recordedAt: string;
  durationSec: number;
  status: 'queued' | 'downloading' | 'splitting' | 'transcribing' | 'ready' | 'failed' | 'deleting';
  errorMessage: string | null;
  youtubeStatus: 'approved' | 'unlisted';
  liveWaitUntil?: string | null;
  ingestStage?: string | null;
  ingestProgressPct?: number;
  ingestStartedAt?: string | null;
  ingestFailureCategory?: string | null;
  ingestNextRetryAt?: string | null;
  hasTranscript: boolean;
  transcribeStatus?: 'ready' | 'transcribing' | 'failed' | null;
  transcribeStage?: string | null;
  transcribeProgressPct?: number;
  transcribeStartedAt?: string | null;
  transcribeFailureCategory?: string | null;
  transcribeNextRetryAt?: string | null;
  transcribeError?: string | null;
  audioClearedAt: string | null;
  totalBytes: number;
  createdAt: string;
  summary?: CloudEpisodeSummary | null;
  parts: CloudSpacePart[];
}

export interface CloudJob {
  id: string;
  spaceId: string;
  spaceTitle: string;
  jobType: 'url_ingest' | 'local_upload' | 'transcribe';
  status: 'queued' | 'downloading' | 'splitting' | 'ready' | 'failed';
  stageLabel: string;
  progressPct: number;
  failureCategory?: string | null;
  nextRetryAt?: string | null;
  attempts?: number;
  maxAttempts?: number;
  liveWaitUntil?: string | null;
  isStalled?: boolean;
  canRetry?: boolean;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface CloudClip {
  id: string;
  spaceId: string | null;
  title: string;
  startSec: number;
  endSec: number;
  mimeType: 'audio/mp4' | 'audio/mpeg';
  sizeBytes: number;
  mediaUrl: string;
  createdAt: string;
}

export function formatStorageBytes(bytes: number): string {
  const raw = Number(bytes);
  const b = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDurationHms(totalSec: number): string {
  const raw = Number(totalSec);
  const s = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    throw new Error('Unexpected response from server.');
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    throw new Error('Unexpected response from server.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    throw new Error('Unexpected response from server.');
  }
  const data = raw as T & {
    ok?: boolean;
    error?: string;
    code?: string;
    failedHandles?: FailedWatcherHandle[];
  };
  if (!res.ok) {
    const err = new Error(
      typeof data.error === 'string' && data.error.trim()
        ? data.error
        : `Request failed (${res.status})`
    ) as Error & {
      code?: string;
      failedHandles?: FailedWatcherHandle[];
    };
    if (typeof data.code === 'string' && data.code) err.code = data.code;
    if (Array.isArray(data.failedHandles)) err.failedHandles = data.failedHandles;
    throw err;
  }
  return data;
}

export async function fetchCloudSession(): Promise<CloudSessionResponse> {
  try {
    const res = await fetch('/api/auth/session', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('application/json')) {
      return { configured: false, authenticated: false };
    }
    return (await res.json()) as CloudSessionResponse;
  } catch {
    return { configured: false, authenticated: false };
  }
}

export async function logoutCloudSession(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
  }).catch(() => {});
}

export async function listCloudSpaces(): Promise<CloudSpace[]> {
  const res = await fetch('/api/cloud/spaces', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await parseJsonOrThrow<{ spaces: CloudSpace[] }>(res);
  return data.spaces || [];
}

export async function ingestCloudSpaceUrl(url: string): Promise<{
  ok: boolean;
  duplicate?: boolean;
  cloned?: boolean;
  liveWait?: boolean;
  hasTranscript?: boolean;
  spaceId?: string;
  jobId?: string;
  message?: string;
}> {
  const res = await fetch('/api/cloud/spaces/ingest', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  return parseJsonOrThrow(res);
}

export async function retryCloudSpace(
  spaceId: string,
  jobType?: 'url_ingest' | 'transcribe'
): Promise<{
  ok: boolean;
  jobId?: string;
  spaceId?: string;
  jobType?: 'url_ingest' | 'transcribe';
  liveWait?: boolean;
  alreadyTranscribed?: boolean;
  message?: string;
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/retry`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(jobType ? { jobType } : {}),
  });
  return parseJsonOrThrow(res);
}

export async function uploadCloudAudioDirect(input: {
  file: File;
  title: string;
  description: string;
  recordedAt: string;
  durationSec: number;
  onProgress?: (label: string) => void;
}): Promise<{ spaceId: string; mediaUrl: string }> {
  const rawType = (input.file.type || '').split(';')[0].trim().toLowerCase();
  const inferredType = rawType
    ? rawType
    : input.file.name.toLowerCase().endsWith('.mp3')
      ? 'audio/mpeg'
      : 'audio/mp4';

  input.onProgress?.('Requesting secure upload slot…');
  const initRes = await fetch('/api/cloud/spaces/upload-url', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sizeBytes: input.file.size,
      contentType: inferredType,
      durationSec: input.durationSec,
      title: input.title,
      description: input.description,
      recordedAt: input.recordedAt,
    }),
  });
  const init = await parseJsonOrThrow<{
    uploadId: string;
    spaceId: string;
    uploadUrl: string;
    requiredHeaders: Record<string, string>;
  }>(initRes);

  input.onProgress?.('Uploading audio directly to cloud storage…');
  const putRes = await fetch(init.uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': init.requiredHeaders?.['Content-Type'] || inferredType,
    },
    body: input.file,
  });
  if (!putRes.ok) {
    throw new Error(`Direct upload failed (HTTP ${putRes.status}).`);
  }

  input.onProgress?.('Verifying and saving to your archive…');
  const doneRes = await fetch('/api/cloud/spaces/complete-upload', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId: init.uploadId,
      durationSec: input.durationSec,
      title: input.title,
      description: input.description,
    }),
  });
  const done = await parseJsonOrThrow<{ spaceId: string; mediaUrl: string }>(doneRes);
  return done;
}

export async function updateCloudSpace(
  spaceId: string,
  patch: { title?: string; description?: string; youtubeStatus?: 'approved' | 'unlisted' }
): Promise<void> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  await parseJsonOrThrow(res);
}

export async function deleteCloudSpace(spaceId: string): Promise<{ freedBytes: number }> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  return parseJsonOrThrow(res);
}

export async function listCloudJobs(): Promise<CloudJob[]> {
  const res = await fetch('/api/cloud/jobs', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await parseJsonOrThrow<{ jobs: CloudJob[] }>(res);
  return data.jobs || [];
}

export async function listCloudClips(): Promise<CloudClip[]> {
  const res = await fetch('/api/cloud/clips', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await parseJsonOrThrow<{ clips: CloudClip[] }>(res);
  return data.clips || [];
}

export async function deleteCloudClip(clipId: string): Promise<void> {
  const res = await fetch(`/api/cloud/clips/${encodeURIComponent(clipId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  await parseJsonOrThrow(res);
}

export async function updateCloudSettings(patch: {
  podcastTitle?: string;
  podcastDescription?: string;
  podcastAuthor?: string;
  feedSlug?: string;
}): Promise<{ settings: Partial<CloudUser>; feeds: CloudFeeds }> {
  const res = await fetch('/api/cloud/settings', {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return parseJsonOrThrow(res);
}

export async function deleteCloudAccount(): Promise<void> {
  const res = await fetch('/api/cloud/account', {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  await parseJsonOrThrow(res);
}

export interface CloudWatcher {
  id: string;
  listId: string;
  listUrl: string;
  isManagedList?: boolean;
  label: string;
  filterHandles: string[];
  enabled: boolean;
  lastCheckedAt: string | null;
  lastDispatchedAt: string | null;
  lastError: string | null;
  spacesQueuedCount: number;
  createdAt: string;
}

export async function listCloudWatchers(): Promise<{
  watchers: CloudWatcher[];
  maxWatchers: number;
  usernameWatchEnabled?: boolean;
}> {
  const res = await fetch('/api/cloud/watchers', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parseJsonOrThrow(res);
}

export interface FailedWatcherHandle {
  handle: string;
  code: string;
  error: string;
  retryable?: boolean;
}

export async function createCloudWatcher(input: {
  username?: string;
  handles?: string;
  listUrl?: string;
  label?: string;
  filterHandles?: string;
}): Promise<{
  watcher: CloudWatcher;
  discoveredOnCheck: number;
  mode?: 'username' | 'list';
  partial?: boolean;
  addedHandles?: string[];
  alreadyTrackedHandles?: string[];
  failedHandles?: FailedWatcherHandle[];
}> {
  const res = await fetch('/api/cloud/watchers', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow(res);
}

export async function updateCloudWatcher(
  watcherId: string,
  patch: { enabled?: boolean; label?: string; filterHandles?: string }
): Promise<void> {
  const res = await fetch(`/api/cloud/watchers/${encodeURIComponent(watcherId)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  await parseJsonOrThrow(res);
}

export async function deleteCloudWatcher(watcherId: string): Promise<void> {
  const res = await fetch(`/api/cloud/watchers/${encodeURIComponent(watcherId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  await parseJsonOrThrow(res);
}

export async function scanCloudWatchersNow(): Promise<{
  watchersChecked: number;
  listsFetched: number;
  spacesDiscovered: number;
  spacesQueued: number;
}> {
  const res = await fetch('/api/cloud/watchers/scan', {
    method: 'POST',
    credentials: 'same-origin',
  });
  return parseJsonOrThrow(res);
}

export async function triggerCloudTranscribe(spaceId: string): Promise<{
  ok: boolean;
  jobId?: string;
  alreadyTranscribed?: boolean;
  message: string;
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/transcribe`, {
    method: 'POST',
    credentials: 'same-origin',
  });
  return parseJsonOrThrow(res);
}

export async function fetchCloudTranscriptText(spaceId: string): Promise<string | null> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/transcript`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Could not load transcript (HTTP ${res.status})`);
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return null;
  const text = await res.text();
  if (/^\s*<!doctype\s+html/i.test(text) || /^\s*<html[\s>]/i.test(text)) return null;
  return text;
}

export async function fetchCloudSpaceSummary(spaceId: string): Promise<{
  aiConfigured: boolean;
  hasTranscript: boolean;
  summary: CloudEpisodeSummary | null;
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/summary`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parseJsonOrThrow(res);
}

export async function generateCloudSpaceSummary(
  spaceId: string,
  options?: { force?: boolean }
): Promise<{
  ok: boolean;
  cached: boolean;
  summary: CloudEpisodeSummary;
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/summary`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: Boolean(options?.force) }),
  });
  return parseJsonOrThrow(res);
}

export function formatChapterTimestamp(totalSeconds: number): string {
  const secs = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export type CloudClipCategory = 'insight' | 'debate' | 'story' | 'takeaway' | 'humor' | 'highlight';

export interface CloudClipSuggestion {
  id: string;
  title: string;
  hook: string;
  quote: string;
  speaker: string;
  category: CloudClipCategory;
  score: number;
  startSec: number;
  endSec: number;
}

export interface CloudBestClipsData {
  spaceId: string;
  suggestions: CloudClipSuggestion[];
  model: string;
  updatedAt: string;
}

export interface CloudSavedClipRef {
  id: string;
  title: string;
  startSec: number;
  endSec: number;
  sizeBytes: number;
  mediaUrl: string;
  createdAt: string;
}

export async function fetchCloudBestClips(spaceId: string): Promise<{
  aiConfigured: boolean;
  hasTranscript: boolean;
  hasAudio: boolean;
  bestClips: CloudBestClipsData | null;
  savedClips: CloudSavedClipRef[];
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/best-clips`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  return parseJsonOrThrow(res);
}

export async function findCloudBestClips(
  spaceId: string,
  options?: { force?: boolean }
): Promise<{
  ok: boolean;
  cached: boolean;
  bestClips: CloudBestClipsData;
  savedClips: CloudSavedClipRef[];
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/best-clips`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: Boolean(options?.force) }),
  });
  return parseJsonOrThrow(res);
}

export async function cutCloudClipFromSpace(
  spaceId: string,
  input: { startSec: number; endSec: number; title: string }
): Promise<{ ok: boolean; clip: CloudClip }> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/clips/cut`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow(res);
}

export interface CloudUserSpeaker {
  id: string;
  name: string;
  role: string;
  color: string;
  avatarEmoji: string;
  hostHandles: string[];
  useCount: number;
  lastUsedAt: string;
  hostMatch?: boolean;
}

export async function listCloudSpeakers(hostHandle?: string): Promise<CloudUserSpeaker[]> {
  const qs = hostHandle && hostHandle.trim()
    ? `?host=${encodeURIComponent(hostHandle.trim().replace(/^@+/, ''))}`
    : '';
  const res = await fetch(`/api/cloud/speakers${qs}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await parseJsonOrThrow<{ speakers: CloudUserSpeaker[] }>(res);
  return Array.isArray(data.speakers) ? data.speakers : [];
}

export async function upsertCloudSpeaker(input: {
  name: string;
  role?: string;
  color?: string;
  avatarEmoji?: string;
  hostHandle?: string;
}): Promise<CloudUserSpeaker> {
  const res = await fetch('/api/cloud/speakers', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await parseJsonOrThrow<{ speaker: CloudUserSpeaker }>(res);
  return data.speaker;
}

export async function deleteCloudSpeaker(idOrName: string): Promise<void> {
  const res = await fetch(`/api/cloud/speakers/${encodeURIComponent(idOrName)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  await parseJsonOrThrow(res);
}

export async function updateCloudTranscriptSpeakers(
  spaceId: string,
  payload: {
    action: 'relabel' | 'undo' | 'reset_all';
    scope?: 'cluster' | 'segment';
    rawSpeaker?: string;
    resolvedName?: string;
    color?: string;
    avatarEmoji?: string;
    role?: string;
    rememberSpeaker?: boolean;
    startSec?: number;
    endSec?: number;
  }
): Promise<{
  ok: boolean;
  updatedCount: number;
  speakerNames?: Record<string, string>;
  savedSpeaker?: CloudUserSpeaker | null;
}> {
  const res = await fetch(`/api/cloud/spaces/${encodeURIComponent(spaceId)}/transcript`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(res);
}

export interface CloudSearchSummary {
  release_id: number;
  release_tag: string;
  space_id: string;
  title: string;
  host_handle: string;
  published_at: string;
  episode_date: string;
  audio_url: string;
  segment_count: number;
  speakers: string[];
}

export interface CloudSearchHit {
  releaseId: number;
  releaseTag: string;
  spaceId: string;
  episodeTitle: string;
  hostHandle: string;
  publishedAt: string;
  audioUrl: string;
  startSec: number;
  endSec: number | null;
  speaker: string;
  text: string;
  matchType?: string;
}

export interface CloudSearchResponse {
  ok: boolean;
  results: CloudSearchHit[];
  summaries: CloudSearchSummary[];
  totalMatches: number;
  totalSegments: number;
  partial?: boolean;
  scannedSpaces?: number;
  totalSpaces?: number;
}

export async function fetchCloudSearchIndex(signal?: AbortSignal): Promise<CloudSearchResponse> {
  const res = await fetch('/api/cloud/search?mode=index', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  return parseJsonOrThrow<CloudSearchResponse>(res);
}

export async function searchCloudTranscripts(
  params: { query?: string; host?: string; speaker?: string; tag?: string; limit?: number },
  signal?: AbortSignal
): Promise<CloudSearchResponse> {
  const qs = new URLSearchParams();
  const q = (params.query || '').trim();
  if (q) qs.set('q', q);
  const host = (params.host || '').trim().replace(/^@+/, '');
  if (host && host.toUpperCase() !== 'ALL') qs.set('host', host);
  const speaker = (params.speaker || '').trim();
  if (speaker && speaker.toUpperCase() !== 'ALL') qs.set('speaker', speaker);
  const tag = (params.tag || '').trim();
  if (tag && tag.toUpperCase() !== 'ALL') qs.set('tag', tag);
  const rawLimit = params.limit ?? 200;
  const clampedLimit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(1, Math.floor(rawLimit)), 300)
    : 200;
  qs.set('limit', String(clampedLimit));

  const res = await fetch(`/api/cloud/search?${qs.toString()}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  return parseJsonOrThrow<CloudSearchResponse>(res);
}

export function extractCloudSpaceIdFromRelease(release: Pick<Release, 'body' | 'tag_name'>): string | null {
  const m = release.body?.match(/METADATA::CLOUD_ID::([^\s]+)/);
  if (m && m[1]) return m[1];
  if (release.tag_name?.startsWith('cloud-')) return release.tag_name.slice(6);
  return null;
}

/**
 * Deterministic numeric ID derived from a UUID so existing `Release` components
 * (which use numeric React keys and player IDs) work cleanly with Cloud Spaces.
 */
function stableNumericId(uuid: string): number {
  let h = 2166136261;
  for (let i = 0; i < uuid.length; i++) {
    h ^= uuid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

export function cloudSpaceToRelease(space: CloudSpace): Release {
  const durationLabel = formatDurationHms(space.durationSec);
  const activeStartedAt =
    space.status === 'queued' || space.status === 'downloading' || space.status === 'splitting'
      ? space.ingestStartedAt || space.createdAt
      : space.transcribeStatus === 'transcribing'
        ? space.transcribeStartedAt || space.createdAt
        : null;
  const metaLines = [
    `METADATA::DURATION::${durationLabel}`,
    space.hostHandle ? `METADATA::HOST::@${space.hostHandle.replace(/^@+/, '')}` : '',
    space.sourceId ? `METADATA::SOURCE_ID::${space.sourceId}` : '',
    `METADATA::CLOUD_ID::${space.id}`,
    `METADATA::CLOUD_STATUS::${space.status}`,
    space.liveWaitUntil ? `METADATA::LIVE_WAIT_UNTIL::${space.liveWaitUntil}` : '',
    space.ingestStage ? `METADATA::INGEST_STAGE::${space.ingestStage.replace(/[\r\n]+/g, ' ')}` : '',
    typeof space.ingestProgressPct === 'number' && Number.isFinite(space.ingestProgressPct)
      ? `METADATA::INGEST_PCT::${Math.round(space.ingestProgressPct)}`
      : '',
    space.ingestFailureCategory ? `METADATA::INGEST_FAILURE_CATEGORY::${space.ingestFailureCategory}` : '',
    space.ingestNextRetryAt ? `METADATA::INGEST_NEXT_RETRY_AT::${space.ingestNextRetryAt}` : '',
    space.errorMessage ? `METADATA::CLOUD_ERROR::${space.errorMessage.replace(/[\r\n]+/g, ' ')}` : '',
    space.transcribeStatus ? `METADATA::TRANSCRIBE_STATUS::${space.transcribeStatus}` : '',
    space.transcribeStage ? `METADATA::TRANSCRIBE_STAGE::${space.transcribeStage.replace(/[\r\n]+/g, ' ')}` : '',
    typeof space.transcribeProgressPct === 'number' && Number.isFinite(space.transcribeProgressPct)
      ? `METADATA::TRANSCRIBE_PCT::${Math.round(space.transcribeProgressPct)}`
      : '',
    space.transcribeFailureCategory ? `METADATA::TRANSCRIBE_FAILURE_CATEGORY::${space.transcribeFailureCategory}` : '',
    space.transcribeNextRetryAt ? `METADATA::TRANSCRIBE_NEXT_RETRY_AT::${space.transcribeNextRetryAt}` : '',
    activeStartedAt ? `METADATA::ACTIVE_STARTED_AT::${activeStartedAt}` : '',
    space.transcribeError ? `METADATA::TRANSCRIBE_ERROR::${space.transcribeError.replace(/[\r\n]+/g, ' ')}` : '',
    space.audioClearedAt ? 'METADATA::AUDIO_CLEARED::1' : '',
    space.description || '',
  ].filter(Boolean);

  const mediaAssets: Release['assets'] = (space.parts || []).map(p => ({
    id: stableNumericId(p.id),
    name: `${space.parts.length > 1 ? `part-${p.partNumber}-` : ''}${space.id}${p.mimeType === 'audio/mpeg' ? '.mp3' : '.m4a'}`,
    browser_download_url: p.mediaUrl,
    size: p.sizeBytes,
    content_type: p.mimeType,
  }));
  if (space.hasTranscript) {
    mediaAssets.push({
      id: stableNumericId(`tr-${space.id}`),
      name: `${space.id}.json`,
      browser_download_url: `/api/cloud/spaces/${encodeURIComponent(space.id)}/transcript`,
      size: 1,
      content_type: 'application/json',
    });
  }

  return {
    id: stableNumericId(space.id),
    tag_name: `cloud-${space.id}`,
    name: space.title,
    body: metaLines.join('\n'),
    published_at: space.createdAt || space.recordedAt || '',
    created_at: space.createdAt,
    episode_date: space.recordedAt || space.createdAt,
    html_url: space.sourceUrl || '',
    draft: false,
    prerelease: false,
    assets: mediaAssets,
  };
}

export function cloudJobToWorkflowRun(job: CloudJob): WorkflowRun {
  const active = job.status === 'queued' || job.status === 'downloading' || job.status === 'splitting';
  const label =
    job.jobType === 'transcribe'
      ? 'Transcribe'
      : job.jobType === 'local_upload'
        ? 'Upload'
        : 'Ingest';
  return {
    id: stableNumericId(job.id),
    name: `Cloud ${label}`,
    display_title: `${job.spaceTitle} — ${job.stageLabel}`,
    event: job.jobType,
    status: active ? (job.status === 'queued' ? 'queued' : 'in_progress') : 'completed',
    conclusion: active ? null : job.status === 'ready' ? 'success' : 'failure',
    created_at: job.createdAt,
    updated_at: job.finishedAt || job.startedAt || job.createdAt,
    html_url: '',
    path: 'cloud-ingest',
    head_commit: job.errorMessage ? { message: job.errorMessage } : null,
    progress_pct: job.progressPct,
    stage_label: job.stageLabel,
    space_id: job.spaceId,
    job_type: job.jobType,
    failure_category: job.failureCategory ?? null,
    next_retry_at: job.nextRetryAt ?? null,
    live_wait_until: job.liveWaitUntil ?? null,
    error_message: job.errorMessage ?? null,
    can_retry: Boolean(job.canRetry),
    attempts: job.attempts,
    max_attempts: job.maxAttempts,
  };
}
