import { describe, expect, it } from 'vitest';
import { cloudSpaceToRelease, type CloudSpace } from '../cloudApi';
import {
  formatElapsedCompact,
  getEpisodeWorkProgress,
  getRunWorkProgress,
  hasAnyActiveEpisodeWork,
} from '../episodeProgress';
import type { Release, WorkflowRun } from '../../types';

function makeCloudSpace(overrides: Partial<CloudSpace> = {}): CloudSpace {
  return {
    id: 'space-123',
    sourceUrl: 'https://x.com/i/spaces/1KoEEdyaOPqzAX',
    sourceId: '1KoEEdyaOPqzAX',
    title: 'Test Space',
    hostHandle: 'host',
    description: 'desc',
    recordedAt: '2026-12-24T16:00:00Z',
    durationSec: 3600,
    status: 'ready',
    errorMessage: null,
    youtubeStatus: 'unlisted',
    hasTranscript: false,
    audioClearedAt: null,
    totalBytes: 12_000_000,
    createdAt: '2026-12-24T16:00:00Z',
    parts: [
      {
        id: 'part-1',
        partNumber: 1,
        label: '',
        partToken: 'tok1',
        mimeType: 'audio/mp4',
        sizeBytes: 12_000_000,
        durationSec: 3600,
        startSec: 0,
        endSec: 3600,
        isArchiveOnly: false,
        mediaUrl: 'https://spacepipe.app/media/tok1.m4a',
        downloadUrl: 'https://spacepipe.app/media/tok1.m4a?download=1',
      },
    ],
    ...overrides,
  };
}

describe('episodeProgress', () => {
  it('returns Step 1 downloading progress while a Cloud Space is downloading', () => {
    const rel = cloudSpaceToRelease(
      makeCloudSpace({
        status: 'downloading',
        ingestStage: 'Downloading Space audio (44%)…',
        ingestProgressPct: 34,
        ingestStartedAt: '2026-12-24T16:15:00Z',
        parts: [],
      })
    );
    const prog = getEpisodeWorkProgress(rel);
    expect(prog).not.toBeNull();
    expect(prog?.phase).toBe('downloading');
    expect(prog?.percent).toBe(34);
    expect(prog?.stageLabel).toBe('Downloading Space audio (44%)…');
    expect(prog?.downloadComplete).toBe(false);
    expect(hasAnyActiveEpisodeWork([rel])).toBe(true);
  });

  it('transitions cleanly from Step 1 downloading to Step 2 GPU transcribing', () => {
    const rel = cloudSpaceToRelease(
      makeCloudSpace({
        status: 'ready',
        hasTranscript: false,
        transcribeStatus: 'transcribing',
        transcribeStage: 'Transcribing on 10 parallel GPUs (6/10 chunks done)…',
        transcribeProgressPct: 65,
        transcribeStartedAt: '2026-12-24T16:21:20Z',
      })
    );
    const prog = getEpisodeWorkProgress(rel);
    expect(prog).not.toBeNull();
    expect(prog?.phase).toBe('transcribing');
    expect(prog?.percent).toBe(65);
    expect(prog?.stageLabel).toBe('Transcribing on 10 parallel GPUs (6/10 chunks done)…');
    expect(prog?.downloadComplete).toBe(true);
  });

  it('returns null once an episode is completely downloaded and transcribed', () => {
    const rel = cloudSpaceToRelease(
      makeCloudSpace({
        status: 'ready',
        hasTranscript: true,
        transcribeStatus: 'ready',
        transcribeProgressPct: 100,
      })
    );
    expect(getEpisodeWorkProgress(rel)).toBeNull();
    expect(hasAnyActiveEpisodeWork([rel])).toBe(false);
  });

  it('matches active GitHub Actions transcription runs in Studio mode', () => {
    const rel: Release = {
      id: 42,
      tag_name: '20261224_1KoEEdyaOPqzAX',
      name: 'Live Space',
      body: 'METADATA::DURATION::02:19:11\nMETADATA::SOURCE_ID::1KoEEdyaOPqzAX',
      published_at: '2026-12-24T16:00:00Z',
      html_url: 'https://github.com/example/repo/releases/tag/20261224_1KoEEdyaOPqzAX',
      draft: false,
      prerelease: false,
      assets: [
        {
          id: 1,
          name: '20261224_1KoEEdyaOPqzAX.m4a',
          browser_download_url: 'https://example.com/audio.m4a',
          size: 52_000_000,
          content_type: 'audio/mp4',
        },
      ],
    };
    const startedMs = Date.parse('2026-12-24T16:20:00Z');
    const run: WorkflowRun = {
      id: 999,
      name: 'Transcribe Episode',
      display_title: 'Transcribe 20261224_1KoEEdyaOPqzAX via kaggle',
      status: 'in_progress',
      conclusion: null,
      created_at: '2026-12-24T16:20:00Z',
      updated_at: '2026-12-24T16:21:00Z',
      html_url: 'https://github.com/example/repo/actions/runs/999',
      path: '.github/workflows/transcribe_episode.yml',
      head_commit: null,
    };

    const prog = getEpisodeWorkProgress(rel, { activeRuns: [run] }, startedMs + 45_000);
    expect(prog).not.toBeNull();
    expect(prog?.phase).toBe('transcribing');
    expect(prog?.downloadComplete).toBe(true);
    expect(prog?.runUrl).toBe('https://github.com/example/repo/actions/runs/999');
    expect((prog?.percent ?? 0) >= 10 && (prog?.percent ?? 0) <= 92).toBe(true);
  });

  it('computes progress for standalone active cloud jobs and formats elapsed timers', () => {
    const jobRun: WorkflowRun = {
      id: 501,
      name: 'Cloud Ingest',
      display_title: 'Space — Optimizing audio across 8 CPU cores…',
      status: 'in_progress',
      conclusion: null,
      created_at: '2026-12-24T16:15:00Z',
      updated_at: '2026-12-24T16:15:30Z',
      html_url: '',
      path: 'cloud-ingest',
      head_commit: null,
      progress_pct: 64,
      stage_label: 'Optimizing audio across 8 CPU cores…',
      job_type: 'url_ingest',
    };
    const prog = getRunWorkProgress(jobRun);
    expect(prog?.phase).toBe('downloading');
    expect(prog?.percent).toBe(64);
    expect(formatElapsedCompact(9)).toBe('0:09');
    expect(formatElapsedCompact(125)).toBe('2:05');
    expect(formatElapsedCompact(3723)).toBe('1:02:03');
  });

  it('surfaces live_wait stage clearly for live X Spaces and standalone Cloud jobs', () => {
    const rel = cloudSpaceToRelease(
      makeCloudSpace({
        status: 'queued',
        liveWaitUntil: '2027-01-02T00:00:00Z',
        ingestFailureCategory: 'live_wait',
        ingestStage: 'Waiting…',
        ingestProgressPct: 5,
        parts: [],
      })
    );
    const spaceProg = getEpisodeWorkProgress(rel);
    expect(spaceProg).not.toBeNull();
    expect(spaceProg?.liveWait).toBe(true);
    expect(spaceProg?.cloudStage).toBe('live_wait');
    expect(spaceProg?.percent).toBeNull();
    expect(spaceProg?.stageLabel).toBe('Space is still live — auto-retrying when it ends');

    const jobRun: WorkflowRun = {
      id: 777,
      name: 'Cloud Ingest',
      display_title: 'Live Space — waiting',
      status: 'queued',
      conclusion: null,
      created_at: '2026-12-31T18:00:00Z',
      updated_at: '2026-12-31T18:00:00Z',
      html_url: '',
      path: 'cloud-ingest',
      head_commit: null,
      progress_pct: 5,
      stage_label: 'Waiting…',
      job_type: 'url_ingest',
      failure_category: 'live_wait',
      live_wait_until: '2027-01-02T00:00:00Z',
    };
    const jobProg = getRunWorkProgress(jobRun);
    expect(jobProg?.liveWait).toBe(true);
    expect(jobProg?.cloudStage).toBe('live_wait');
    expect(jobProg?.stageLabel).toBe('Space is still live — auto-retrying when it ends');
  });

  it('maps queued, splitting, transcribing, and auto-retrying cloud stages cleanly', () => {
    const queued = getEpisodeWorkProgress(
      cloudSpaceToRelease(
        makeCloudSpace({
          status: 'queued',
          ingestFailureCategory: 'transient',
          ingestNextRetryAt: '2026-12-31T18:05:00Z',
          ingestStage: '',
          parts: [],
        })
      )
    );
    expect(queued?.cloudStage).toBe('queued');
    expect(queued?.retrying).toBe(true);
    expect(queued?.stageLabel).toContain('retrying automatically');

    const splitting = getEpisodeWorkProgress(
      cloudSpaceToRelease(makeCloudSpace({ status: 'splitting', parts: [] }))
    );
    expect(splitting?.cloudStage).toBe('splitting');

    const transcribing = getEpisodeWorkProgress(
      cloudSpaceToRelease(makeCloudSpace({ status: 'ready', transcribeStatus: 'transcribing' }))
    );
    expect(transcribing?.cloudStage).toBe('transcribing');
  });

  it('guards formatElapsedCompact and progress percentages against non-finite values', () => {
    expect(formatElapsedCompact(Number.NaN)).toBe('0:00');
    expect(formatElapsedCompact(Number.POSITIVE_INFINITY)).toBe('0:00');
    expect(formatElapsedCompact(-12)).toBe('0:00');

    const badPctRun: WorkflowRun = {
      id: 888,
      name: 'Cloud Ingest',
      display_title: 'Bad pct test',
      status: 'in_progress',
      conclusion: null,
      created_at: '2026-12-31T18:00:00Z',
      updated_at: '2026-12-31T18:00:00Z',
      html_url: '',
      path: 'cloud-ingest',
      head_commit: null,
      progress_pct: Number.NaN,
      job_type: 'url_ingest',
    };
    const prog = getRunWorkProgress(badPctRun, Date.parse('2026-12-31T18:01:00Z'));
    expect(prog).not.toBeNull();
    expect(Number.isFinite(prog?.percent ?? Number.NaN)).toBe(true);
  });
});
