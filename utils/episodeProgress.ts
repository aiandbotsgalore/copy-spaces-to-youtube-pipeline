import type { Release, WorkflowRun } from '../types';

export type EpisodeWorkPhase = 'downloading' | 'transcribing';
export type CloudPipelineStage = 'live_wait' | 'queued' | 'downloading' | 'splitting' | 'transcribing' | 'ready';

export interface EpisodeWorkProgress {
  /** Stable key identifying this episode + phase so monotonic progress resets cleanly across phases */
  key: string;
  phase: EpisodeWorkPhase;
  /** Short step header, e.g. 'Step 1 of 2 · Downloading' or 'Waiting for Live Space to End' */
  stepLabel: string;
  /** Plain-English live action description */
  stageLabel: string;
  /** Determinate 1..99 percentage, or null when temporarily indeterminate (e.g. live wait / initial queue handoff) */
  percent: number | null;
  /** Epoch ms when the active phase began (for live ticking elapsed counter) */
  startedAtMs: number | null;
  /** Whether audio download is already complete (Step 1 done, Step 2 running) */
  downloadComplete: boolean;
  /** Optional cloud pipeline stage enabling the 5-step Queued → Downloading → Splitting → Transcribing → Ready trail */
  cloudStage?: CloudPipelineStage;
  /** True while waiting for an active live X Space to finish before auto-retrying */
  liveWait?: boolean;
  /** True while waiting for an automatic retry after a temporary snag */
  retrying?: boolean;
  /** Optional external link (e.g. GitHub Actions run log) */
  runUrl?: string;
}

export interface EpisodeProgressOptions {
  /** Locally tracked release IDs where the user just clicked Transcribe / Re-download */
  optimisticTranscribingIds?: Set<number>;
  optimisticDownloadingIds?: Set<number>;
  /** Active GitHub Actions / Cloud workflow runs for matching in Studio mode */
  activeRuns?: WorkflowRun[];
}

function hasTranscriptFile(release: Release): boolean {
  return release.assets.some(a => {
    const lower = a.name.toLowerCase();
    if (
      lower.endsWith('_clips.json') ||
      lower === 'clips_catalog.json' ||
      lower.endsWith('_catalog.json')
    ) {
      return false;
    }
    return lower.endsWith('.json') || lower.endsWith('.txt');
  });
}

function hasAudioFile(release: Release): boolean {
  return release.assets.some(a => /\.(m4a|mp3|wav|aac|opus)$/i.test(a.name));
}

function parseMetaLine(body: string | null | undefined, key: string): string {
  if (!body) return '';
  const re = new RegExp(`METADATA::${key}::([^\\r\\n]+)`);
  return body.match(re)?.[1]?.trim() || '';
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function parseDurationSec(body: string | null | undefined): number {
  const raw = parseMetaLine(body, 'DURATION');
  if (!raw) return 3600;
  const parts = raw.split(':').map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return 3600;
  const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
  return total > 0 ? total : 3600;
}

/**
 * Estimates smooth asymptotic progress (8%..92%) and plain-English stage text
 * for GitHub Actions runs that only expose `queued` / `in_progress` + `created_at`.
 */
export function estimateGitHubRunProgress(
  phase: EpisodeWorkPhase,
  status: string,
  startedAtMs: number | null,
  audioDurationSec = 3600,
  nowMs = Date.now()
): { percent: number | null; stageLabel: string } {
  const isQueued =
    status === 'queued' || status === 'waiting' || status === 'pending' || status === 'requested';
  if (isQueued) {
    return {
      percent: 6,
      stageLabel:
        phase === 'downloading'
          ? 'Queued for download…'
          : 'Queued for transcription…',
    };
  }

  const elapsedSec = startedAtMs ? Math.max(0, (nowMs - startedAtMs) / 1000) : 8;
  // Expected runtime scales modestly with audio duration thanks to 64-stream download & parallel GPUs
  const expectedTotalSec =
    phase === 'downloading'
      ? Math.max(45, Math.min(300, 30 + audioDurationSec * 0.015))
      : Math.max(75, Math.min(540, 55 + audioDurationSec * 0.035));

  const ratio = elapsedSec / expectedTotalSec;
  // Smooth asymptotic curve: climbs briskly early, gently approaches 92% ceiling
  const pct = Math.min(92, Math.max(10, Math.round(10 + 84 * (1 - Math.exp(-1.75 * ratio)))));

  if (phase === 'downloading') {
    const stageLabel =
      pct < 28
        ? 'Connecting to X Space stream…'
        : pct < 68
          ? 'Downloading Space audio (64 parallel streams)…'
          : 'Optimizing & saving audio to archive…';
    return { percent: pct, stageLabel };
  }

  const stageLabel =
    pct < 24
      ? 'Spinning up parallel cloud GPUs…'
      : pct < 74
        ? 'Transcribing speech & separating speakers on GPU…'
        : 'Matching speaker voiceprints & saving transcript…';
  return { percent: pct, stageLabel };
}

function matchActiveRunForRelease(
  release: Release,
  activeRuns?: WorkflowRun[]
): { run: WorkflowRun; phase: EpisodeWorkPhase } | null {
  if (!activeRuns || activeRuns.length === 0) return null;
  const tag = (release.tag_name || '').trim().toLowerCase();
  const cleanSourceId = parseMetaLine(release.body, 'SOURCE_ID')
    .replace(/^xspace:/i, '')
    .trim()
    .toLowerCase();
  const cloudId = parseMetaLine(release.body, 'CLOUD_ID').trim().toLowerCase();

  for (const run of activeRuns) {
    if (
      run.status !== 'in_progress' &&
      run.status !== 'queued' &&
      run.status !== 'waiting' &&
      run.status !== 'pending' &&
      run.status !== 'requested'
    ) {
      continue;
    }
    const hay = `${run.name || ''} ${run.display_title || ''} ${run.head_commit?.message || ''} ${run.space_id || ''}`.toLowerCase();
    const matched =
      (cloudId && hay.includes(cloudId)) ||
      (tag && tag.length >= 4 && hay.includes(tag)) ||
      (cleanSourceId && cleanSourceId.length >= 6 && hay.includes(cleanSourceId));
    if (!matched) continue;

    const wfLower = `${run.name || ''} ${run.path || ''} ${run.job_type || ''}`.toLowerCase();
    const phase: EpisodeWorkPhase =
      wfLower.includes('transcribe') || wfLower.includes('diarize') || wfLower.includes('kaggle')
        ? 'transcribing'
        : 'downloading';
    return { run, phase };
  }
  return null;
}

/**
 * Computes live download or transcription progress for an episode card/view,
 * returning `null` once the episode is idle (neither downloading nor transcribing).
 */
export function getEpisodeWorkProgress(
  release: Release | null | undefined,
  options?: EpisodeProgressOptions,
  nowMs = Date.now()
): EpisodeWorkProgress | null {
  if (!release) return null;

  const body = release.body || '';
  const cloudStatus = parseMetaLine(body, 'CLOUD_STATUS');
  const transcribeStatus = parseMetaLine(body, 'TRANSCRIBE_STATUS');
  const startedAtMs = parseIsoMs(parseMetaLine(body, 'ACTIVE_STARTED_AT'));
  const hasTxt = hasTranscriptFile(release);
  const hasAudio = hasAudioFile(release);

  // 1. Cloud Space actively downloading / splitting / uploading audio (or waiting for a live Space to end)
  if (
    cloudStatus === 'queued' ||
    cloudStatus === 'downloading' ||
    cloudStatus === 'splitting' ||
    options?.optimisticDownloadingIds?.has(release.id)
  ) {
    const ingestCat = parseMetaLine(body, 'INGEST_FAILURE_CATEGORY').toLowerCase();
    const ingestNextRetry = parseMetaLine(body, 'INGEST_NEXT_RETRY_AT');
    const liveWaitUntil = parseMetaLine(body, 'LIVE_WAIT_UNTIL');
    const isLiveWait = ingestCat === 'live_wait' || Boolean(liveWaitUntil);
    const isRetrying = !isLiveWait && (ingestCat === 'transient' || Boolean(ingestNextRetry));
    const cloudStage: CloudPipelineStage = isLiveWait
      ? 'live_wait'
      : cloudStatus === 'splitting'
        ? 'splitting'
        : cloudStatus === 'downloading'
          ? 'downloading'
          : 'queued';
    const rawPct = Number(parseMetaLine(body, 'INGEST_PCT'));
    const pct = isLiveWait
      ? null
      : Number.isFinite(rawPct) && rawPct > 0
        ? Math.min(99, Math.max(5, Math.round(rawPct)))
        : cloudStatus === 'splitting'
          ? 72
          : cloudStatus === 'downloading'
            ? 18
            : 6;
    const rawStage = parseMetaLine(body, 'INGEST_STAGE');
    const stageLabel = isLiveWait
      ? 'Space is still live — auto-retrying when it ends'
      : rawStage ||
        (isRetrying
          ? 'Temporary snag — retrying automatically…'
          : cloudStatus === 'queued'
            ? 'Queued for cloud download…'
            : cloudStatus === 'splitting'
              ? 'Optimizing & splitting audio…'
              : 'Downloading Space audio…');

    return {
      key: `${release.id}:${isLiveWait ? 'live_wait' : 'downloading'}`,
      phase: 'downloading',
      stepLabel: isLiveWait
        ? 'Waiting for Live Space to End'
        : isRetrying
          ? 'Retrying Download Automatically'
          : cloudStage === 'splitting'
            ? 'Splitting & Optimizing Audio'
            : cloudStage === 'queued'
              ? 'Queued for Download'
              : 'Downloading Space Audio',
      stageLabel,
      percent: pct,
      startedAtMs,
      downloadComplete: false,
      cloudStage,
      liveWait: isLiveWait,
      retrying: isRetrying,
    };
  }

  // 2. Cloud Space actively transcribing on parallel GPUs
  if (
    !hasTxt &&
    (cloudStatus === 'transcribing' ||
      transcribeStatus === 'transcribing' ||
      options?.optimisticTranscribingIds?.has(release.id))
  ) {
    const trCat = parseMetaLine(body, 'TRANSCRIBE_FAILURE_CATEGORY').toLowerCase();
    const trNextRetry = parseMetaLine(body, 'TRANSCRIBE_NEXT_RETRY_AT');
    const isRetrying = trCat === 'transient' || Boolean(trNextRetry);
    const rawPct = Number(parseMetaLine(body, 'TRANSCRIBE_PCT'));
    const pct =
      Number.isFinite(rawPct) && rawPct > 0
        ? Math.min(99, Math.max(5, Math.round(rawPct)))
        : 8;
    const stageLabel =
      parseMetaLine(body, 'TRANSCRIBE_STAGE') ||
      (isRetrying
        ? 'Temporary snag — retrying transcription automatically…'
        : 'Transcribing speech & labeling speakers…');

    return {
      key: `${release.id}:transcribing`,
      phase: 'transcribing',
      stepLabel: isRetrying
        ? 'Retrying Transcription Automatically'
        : hasAudio
          ? 'Transcribing Audio & Speakers'
          : 'Transcribing Audio',
      stageLabel,
      percent: pct,
      startedAtMs,
      downloadComplete: hasAudio,
      cloudStage: 'transcribing',
      retrying: isRetrying,
    };
  }

  // 3. GitHub Actions / Studio mode: match active workflow runs
  const matched = matchActiveRunForRelease(release, options?.activeRuns);
  if (matched) {
    if (matched.phase === 'transcribing' && hasTxt) return null;
    const runStartMs = parseIsoMs(matched.run.created_at);
    if (
      typeof matched.run.progress_pct === 'number' &&
      Number.isFinite(matched.run.progress_pct) &&
      matched.run.progress_pct > 0
    ) {
      return {
        key: `${release.id}:${matched.phase}`,
        phase: matched.phase,
        stepLabel:
          matched.phase === 'downloading'
            ? 'Step 1 of 2 · Downloading Audio'
            : 'Step 2 of 2 · Transcribing Audio',
        stageLabel:
          matched.run.stage_label ||
          (matched.phase === 'downloading'
            ? 'Downloading Space audio…'
            : 'Transcribing & labeling speakers…'),
        percent: Math.min(99, Math.max(5, Math.round(matched.run.progress_pct))),
        startedAtMs: runStartMs,
        downloadComplete: matched.phase === 'transcribing',
        runUrl: matched.run.html_url || undefined,
      };
    }

    const est = estimateGitHubRunProgress(
      matched.phase,
      matched.run.status,
      runStartMs,
      parseDurationSec(body),
      nowMs
    );
    return {
      key: `${release.id}:${matched.phase}`,
      phase: matched.phase,
      stepLabel:
        matched.phase === 'downloading'
          ? 'Step 1 of 2 · Downloading Audio'
          : 'Step 2 of 2 · Transcribing Audio',
      stageLabel: est.stageLabel,
      percent: est.percent,
      startedAtMs: runStartMs,
      downloadComplete: matched.phase === 'transcribing',
      runUrl: matched.run.html_url || undefined,
    };
  }

  return null;
}

/**
 * Computes live progress for a standalone active WorkflowRun / CloudJob row
 * (used in DashboardOverview active jobs & RunHistory).
 */
export function getRunWorkProgress(
  run: WorkflowRun,
  nowMs = Date.now()
): EpisodeWorkProgress | null {
  const isActive =
    run.status === 'in_progress' ||
    run.status === 'queued' ||
    run.status === 'waiting' ||
    run.status === 'pending' ||
    run.status === 'requested';
  if (!isActive) return null;

  const wfLower = `${run.name || ''} ${run.path || ''} ${run.job_type || ''} ${run.event || ''}`.toLowerCase();
  const phase: EpisodeWorkPhase =
    wfLower.includes('transcribe') || wfLower.includes('diarize') || wfLower.includes('kaggle')
      ? 'transcribing'
      : 'downloading';
  const startedAtMs = parseIsoMs(run.created_at);

  const isCloudJob = run.path === 'cloud-ingest' || Boolean(run.job_type);
  const cat = (run.failure_category || '').toLowerCase();
  const isLiveWait = isCloudJob && (cat === 'live_wait' || Boolean(run.live_wait_until));
  const isRetrying = isCloudJob && !isLiveWait && (cat === 'transient' || Boolean(run.next_retry_at));
  const stageLower = (run.stage_label || '').toLowerCase();
  const cloudStage: CloudPipelineStage | undefined = isCloudJob
    ? isLiveWait
      ? 'live_wait'
      : phase === 'transcribing'
        ? 'transcribing'
        : stageLower.includes('split') || stageLower.includes('optimiz')
          ? 'splitting'
          : run.status === 'queued'
            ? 'queued'
            : 'downloading'
    : undefined;

  if (isLiveWait) {
    return {
      key: `run:${run.id}:live_wait`,
      phase: 'downloading',
      stepLabel: 'Waiting for Live Space to End',
      stageLabel: 'Space is still live — auto-retrying when it ends',
      percent: null,
      startedAtMs,
      downloadComplete: false,
      cloudStage: 'live_wait',
      liveWait: true,
      runUrl: run.html_url || undefined,
    };
  }

  if (
    typeof run.progress_pct === 'number' &&
    Number.isFinite(run.progress_pct) &&
    run.progress_pct > 0
  ) {
    return {
      key: `run:${run.id}:${phase}`,
      phase,
      stepLabel: isCloudJob
        ? isRetrying
          ? phase === 'transcribing'
            ? 'Retrying Transcription Automatically'
            : 'Retrying Download Automatically'
          : cloudStage === 'splitting'
            ? 'Splitting & Optimizing Audio'
            : cloudStage === 'queued'
              ? 'Queued'
              : phase === 'transcribing'
                ? 'Transcribing Audio & Speakers'
                : 'Downloading Space Audio'
        : phase === 'downloading'
          ? 'Step 1 of 2 · Downloading Audio'
          : 'Step 2 of 2 · Transcribing Audio',
      stageLabel:
        run.stage_label ||
        (phase === 'downloading'
          ? 'Downloading Space audio…'
          : 'Transcribing & labeling speakers…'),
      percent: Math.min(99, Math.max(5, Math.round(run.progress_pct))),
      startedAtMs,
      downloadComplete: phase === 'transcribing',
      cloudStage,
      retrying: isRetrying,
      runUrl: run.html_url || undefined,
    };
  }

  const est = estimateGitHubRunProgress(phase, run.status, startedAtMs, 3600, nowMs);
  return {
    key: `run:${run.id}:${phase}`,
    phase,
    stepLabel:
      phase === 'downloading'
        ? 'Step 1 of 2 · Downloading Audio'
        : 'Step 2 of 2 · Transcribing Audio',
    stageLabel: run.stage_label || est.stageLabel,
    percent: est.percent,
    startedAtMs,
    downloadComplete: phase === 'transcribing',
    cloudStage,
    retrying: isRetrying,
    runUrl: run.html_url || undefined,
  };
}

export function hasAnyActiveEpisodeWork(
  releases: Release[] | undefined | null,
  options?: EpisodeProgressOptions
): boolean {
  if (!releases || releases.length === 0) return false;
  return releases.some(r => getEpisodeWorkProgress(r, options) !== null);
}

export function formatElapsedCompact(elapsedSec: number): string {
  if (!Number.isFinite(elapsedSec)) return '0:00';
  const s = Math.max(0, Math.floor(elapsedSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
