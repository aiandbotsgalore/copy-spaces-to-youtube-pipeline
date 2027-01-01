import { describe, expect, it } from 'vitest';
import {
  LANDING_RSS_FEEDS,
  filterDemoTranscriptTurns,
  formatLandingTimestamp,
  getShortDemoTitle,
  shouldShowPublicLanding,
  splitHighlightChunks,
} from '../publicLanding';

describe('publicLanding helpers', () => {
  it('shows the landing page only to signed-out public visitors on root or #landing', () => {
    expect(
      shouldShowPublicLanding({
        demoMode: true,
        hasCloudUser: false,
        hasGitHubUser: false,
        hash: '',
        landingDismissed: false,
      }),
    ).toBe(true);

    for (const hash of ['#landing', '#welcome', '#top', '#demo', '#workflow', '#beta']) {
      expect(
        shouldShowPublicLanding({
          demoMode: true,
          hasCloudUser: false,
          hasGitHubUser: false,
          hash,
          landingDismissed: false,
        }),
      ).toBe(true);
    }

    // Signed-in users go straight to their workspace.
    expect(
      shouldShowPublicLanding({
        demoMode: true,
        hasCloudUser: true,
        hasGitHubUser: false,
        hash: '',
        landingDismissed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowPublicLanding({
        demoMode: true,
        hasCloudUser: false,
        hasGitHubUser: true,
        hash: '',
        landingDismissed: false,
      }),
    ).toBe(false);

    // Local studio mode never replaces the dashboard with the marketing landing page.
    expect(
      shouldShowPublicLanding({
        demoMode: false,
        hasCloudUser: false,
        hasGitHubUser: false,
        hash: '',
        landingDismissed: false,
      }),
    ).toBe(false);

    // Explicit deep links go straight into the requested workspace panel.
    for (const hash of ['#dashboard', '#library', '#transcripts', '#rss-preview', '#submit-space']) {
      expect(
        shouldShowPublicLanding({
          demoMode: true,
          hasCloudUser: false,
          hasGitHubUser: false,
          hash,
          landingDismissed: false,
        }),
      ).toBe(false);
    }

    // Dismissing the landing page enters the workspace cleanly.
    expect(
      shouldShowPublicLanding({
        demoMode: true,
        hasCloudUser: false,
        hasGitHubUser: false,
        hash: '',
        landingDismissed: true,
      }),
    ).toBe(false);
  });

  it('formats timestamps and short Space titles cleanly', () => {
    expect(formatLandingTimestamp(0)).toBe('0:00');
    expect(formatLandingTimestamp(7.6)).toBe('0:07');
    expect(formatLandingTimestamp(75)).toBe('1:15');
    expect(formatLandingTimestamp(3665)).toBe('1:01:05');
    expect(formatLandingTimestamp(Number.NaN)).toBe('0:00');

    expect(getShortDemoTitle('Real-Time Whisper v3 & Multi-Speaker Diarization at the Edge')).toBe(
      'Whisper v3 & Speakers',
    );
    expect(getShortDemoTitle('Owning Your Audio Archive: Open RSS Feeds & Marathon Slicing')).toBe(
      'Open Podcast RSS',
    );
    expect(getShortDemoTitle('Zero-Server Search: Running Full-Text Transcripts in the Browser')).toBe(
      'Zero-Server Search',
    );
    expect(getShortDemoTitle('Custom Episode: Subtitle Details That Get Trimmed')).toBe(
      'Custom Episode',
    );
    expect(getShortDemoTitle('A Very Long Title Without Any Colon Here At All', 20)).toBe(
      'A Very Long Title W…',
    );
  });

  it('filters transcript turns by quote or speaker and highlights matches safely', () => {
    const turns = [
      { start: 0, end: 5, speaker: 'Maya Lin', text: 'Welcome to the Whisper demo.' },
      { start: 5, end: 10, speaker: 'Marcus Vance', text: 'RSS feeds stay portable.' },
    ];
    expect(filterDemoTranscriptTurns(turns, '')).toHaveLength(2);
    expect(filterDemoTranscriptTurns(turns, 'whisper')).toHaveLength(1);
    expect(filterDemoTranscriptTurns(turns, 'marcus')).toHaveLength(1);
    expect(filterDemoTranscriptTurns(turns, 'missing-keyword')).toHaveLength(0);

    expect(splitHighlightChunks('Use RSS feeds and rss apps', 'RSS')).toEqual([
      { text: 'Use ', match: false },
      { text: 'RSS', match: true },
      { text: ' feeds and ', match: false },
      { text: 'rss', match: true },
      { text: ' apps', match: false },
    ]);
    // Special regex characters must never crash or over-match
    expect(splitHighlightChunks('Price is $0 (beta)', '$0 (')).toEqual([
      { text: 'Price is ', match: false },
      { text: '$0 (', match: true },
      { text: 'beta)', match: false },
    ]);
  });

  it('keeps tri-feed RSS metadata strictly isolated across podcast.xml, clips.xml, and podcast_archive.xml', () => {
    const filenames = LANDING_RSS_FEEDS.map(f => f.filename);
    expect(filenames).toEqual(['podcast.xml', 'clips.xml', 'podcast_archive.xml']);
    expect(new Set(LANDING_RSS_FEEDS.map(f => f.key)).size).toBe(3);
  });
});
