import { describe, it, expect } from 'vitest';
import {
  extractFourAreaItems,
  formatCoverageSummary,
  isDeprecatedWorkflowRun,
  PipelineHealthSnapshot,
} from '../PipelineHealthWidget';

describe('PipelineHealthWidget helpers', () => {
  it('extracts plain-language four_areas statuses in canonical order', () => {
    const snap: PipelineHealthSnapshot = {
      overall_status: 'DEGRADED',
      four_areas: {
        speaker_labels: {
          status: 'warning',
          what_broke: '4 recent episode(s) split into >20 generic Speaker labels.',
          why: 'Older multi-chunk recordings over-split voices across chunks.',
        },
        tracking: { status: 'ok', what_broke: '', why: 'Tracking ran cleanly recently.' },
        downloading: { status: 'broken', what_broke: 'Latest ingest failed.', why: 'yt-dlp hit an X error.' },
        transcribing: { status: 'ok', what_broke: '', why: 'Transcription healthy.' },
      },
    };

    const items = extractFourAreaItems(snap);
    expect(items.map(i => i.key)).toEqual(['tracking', 'downloading', 'transcribing', 'speaker_labels']);
    expect(items[1]).toMatchObject({
      label: 'Downloading',
      status: 'broken',
      whatBroke: 'Latest ingest failed.',
      why: 'yt-dlp hit an X error.',
    });
    expect(items[3]).toMatchObject({
      label: 'Speaker Labels',
      status: 'warning',
    });
  });

  it('computes live archive coverage dynamically from pipeline_health.json', () => {
    const cov = formatCoverageSummary({
      transcript_coverage: {
        on_disk_transcripts: 927,
        indexed_transcripts: 927,
        expected_releases_live: 1011,
        gap_estimate: 84,
      },
    });
    expect(cov).toEqual({
      transcribed: 927,
      expected: 1011,
      percent: 92,
      gaps: 84,
      hasLiveData: true,
    });
    expect(formatCoverageSummary(null).hasLiveData).toBe(false);
  });

  it('does NOT hide active Kaggle transcription batch failures as deprecated', () => {
    expect(
      isDeprecatedWorkflowRun({
        name: 'Batch Transcribe Queue (Kaggle GPU T4 x2)',
        path: '.github/workflows/batch_transcribe_kaggle.yml',
      })
    ).toBe(false);
    expect(
      isDeprecatedWorkflowRun({
        name: 'Generate Avatar Short',
        path: '.github/workflows/generate_avatar_short.yml',
      })
    ).toBe(true);
  });
});
