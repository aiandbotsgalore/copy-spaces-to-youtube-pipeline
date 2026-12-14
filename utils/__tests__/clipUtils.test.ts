import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_R2_BASE_URL, getAudioUrl, isStandaloneClipUrl } from '../../components/clips/clipUtils';
import type { ClipItem } from '../contracts/clipCatalog';

const baseClip: ClipItem = {
  title: 'Test Clip',
  category: 'Wild Story',
  start_seconds: 962.22,
  end_seconds: 1035.56,
  duration: 73.34,
  speakers: ['Logan'],
  viral_score: 10,
  reason: 'Test',
  transcript_snippet: 'Hello world',
  episode: '20260916_1aJbdEmBBvrKX_Test',
};

describe('clipUtils.getAudioUrl', () => {
  it('plays standalone R2 clips directly without slicing past EOF', () => {
    const r2Url = `${CLOUDFLARE_R2_BASE_URL}/16m02s_Speaker_If_he_apologized_Kimball_you.mp3`;
    const url = getAudioUrl({ ...baseClip, file_path: r2Url, download_url: r2Url });
    expect(url).toBe(r2Url);
    expect(url).not.toContain('/api/montage/audio');
  });

  it('routes local standalone clip paths directly to R2 without episode-offset slicing', () => {
    const url = getAudioUrl({
      ...baseClip,
      file_path: 'best_saved_clips/Wild_Stories/01h00m21s_Speaker_Clip.mp3',
    });
    expect(url).toBe(`${CLOUDFLARE_R2_BASE_URL}/01h00m21s_Speaker_Clip.mp3`);
  });

  it('keeps timestamp slicing when the clip references a full parent episode recording', () => {
    const episodeUrl = 'https://github.com/org/repo/releases/download/tag/episode_audio.mp3';
    expect(isStandaloneClipUrl(episodeUrl)).toBe(false);
    const url = getAudioUrl({ ...baseClip, download_url: episodeUrl });
    expect(url).toContain('/api/montage/audio?');
    expect(url).toContain('start=962.22');
    expect(url).toContain('end=1035.56');
  });

  it('does not treat full-episode R2 /streams/ M4As as standalone pre-cut clips', () => {
    const streamUrl = `${CLOUDFLARE_R2_BASE_URL}/streams/20261212_1ngvzvmolvjjwk/ep.m4a`;
    expect(isStandaloneClipUrl(streamUrl)).toBe(false);
    const url = getAudioUrl({ ...baseClip, download_url: streamUrl });
    expect(url).toContain('/api/montage/audio?');
    expect(url).toContain('start=962.22');
    expect(url).toContain('end=1035.56');
  });
});
