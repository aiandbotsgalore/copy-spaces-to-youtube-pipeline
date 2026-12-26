import { describe, expect, it } from 'vitest';
import {
  getEpisodeDownloadedDate,
  getEpisodeRecordedDate,
  sortReleasesByDateField,
  sortReleasesByDownloadedDate,
  sortReleasesByRecordedDate,
} from '../dates';
import { cloudSpaceToRelease, type CloudSpace } from '../cloudApi';

describe('Episode aired vs downloaded date sorting', () => {
  const olderAirRecentDownload = {
    tag_name: '20260503_oldAirNewDownload',
    name: 'Old Episode Downloaded Today',
    episode_date: '2026-05-03',
    published_at: '2026-12-25T18:00:00Z',
    body: 'METADATA::EPISODE_DATE::2026-05-03',
  };

  const recentAirEarlierDownload = {
    tag_name: '20261220_newAirOldDownload',
    name: 'Recent Episode Downloaded Dec 21',
    episode_date: '2026-12-20',
    published_at: '2026-12-21T10:00:00Z',
    body: 'METADATA::EPISODE_DATE::2026-12-20',
  };

  const midAirMidDownload = {
    tag_name: '20260912_midAirMidDownload',
    name: 'Mid Episode Downloaded Dec 23',
    episode_date: '2026-09-12',
    published_at: '2026-12-23T06:00:00Z',
    body: 'METADATA::EPISODE_DATE::2026-09-12',
  };

  it('sorts by original air date (newest and oldest)', () => {
    const input = [olderAirRecentDownload, midAirMidDownload, recentAirEarlierDownload];
    expect(sortReleasesByRecordedDate(input, 'desc').map(r => r.tag_name)).toEqual([
      '20261220_newAirOldDownload',
      '20260912_midAirMidDownload',
      '20260503_oldAirNewDownload',
    ]);
    expect(sortReleasesByDateField(input, 'aired', 'asc').map(r => r.tag_name)).toEqual([
      '20260503_oldAirNewDownload',
      '20260912_midAirMidDownload',
      '20261220_newAirOldDownload',
    ]);
  });

  it('sorts by downloaded/added date (newest and oldest)', () => {
    const input = [recentAirEarlierDownload, midAirMidDownload, olderAirRecentDownload];
    expect(sortReleasesByDownloadedDate(input, 'desc').map(r => r.tag_name)).toEqual([
      '20260503_oldAirNewDownload',
      '20260912_midAirMidDownload',
      '20261220_newAirOldDownload',
    ]);
    expect(sortReleasesByDateField(input, 'downloaded', 'asc').map(r => r.tag_name)).toEqual([
      '20261220_newAirOldDownload',
      '20260912_midAirMidDownload',
      '20260503_oldAirNewDownload',
    ]);
  });

  it('preserves separate aired and downloaded dates on Cloud Spaces', () => {
    const makeCloudSpace = (id: string, recordedAt: string, createdAt: string): CloudSpace => ({
      id,
      sourceUrl: `https://x.com/i/spaces/${id}`,
      sourceId: `xspace:${id}`,
      title: id,
      hostHandle: 'host',
      description: '',
      recordedAt,
      durationSec: 600,
      status: 'ready',
      errorMessage: null,
      youtubeStatus: 'approved',
      hasTranscript: true,
      audioClearedAt: null,
      totalBytes: 2048,
      createdAt,
      parts: [],
    });

    const olderAirNewerImport = cloudSpaceToRelease(
      makeCloudSpace('space-a', '2026-04-01T12:00:00Z', '2026-12-25T20:00:00Z')
    );
    const newerAirOlderImport = cloudSpaceToRelease(
      makeCloudSpace('space-b', '2026-11-15T12:00:00Z', '2026-11-16T08:00:00Z')
    );

    expect(getEpisodeRecordedDate(olderAirNewerImport).rawDateStr).toBe('2026-04-01');
    expect(getEpisodeDownloadedDate(olderAirNewerImport).rawDateStr).toBe('2026-12-25');

    expect(sortReleasesByDateField([olderAirNewerImport, newerAirOlderImport], 'aired', 'desc').map(r => r.name)).toEqual([
      'space-b',
      'space-a',
    ]);
    expect(sortReleasesByDateField([olderAirNewerImport, newerAirOlderImport], 'downloaded', 'desc').map(r => r.name)).toEqual([
      'space-a',
      'space-b',
    ]);
  });

  it('falls back to original air date when downloaded timestamp is missing or invalid', () => {
    const missingPublished = {
      tag_name: '20260826_1AxRnZYBVdrxl',
      name: 'Fallback Episode',
      published_at: '',
    };
    expect(getEpisodeDownloadedDate(missingPublished).rawDateStr).toBe('2026-08-26');
  });
});
