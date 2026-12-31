import { describe, expect, it } from 'vitest';
import {
  signHmacSha256,
  signR2PresignedPutUrl,
  verifyHmacRequest,
} from '../../functions/_shared/cloudCrypto';
import {
  extensionForMime,
  isAllowedUploadContentType,
  isValidFeedSlug,
  normalizeStoredAudioMime,
  validatePublicIngestUrl,
} from '../../functions/_shared/cloudUrlPolicy';
import { buildTriFeedRss, YOUTUBE_MAX_PART_SECONDS } from '../../functions/_shared/rssBuilder';
import {
  extractPublicListId,
  isEligibleRecordedReplay,
  isManagedUsernameWatchConfigured,
  normalizeFilterHandles,
  parseWatcherTarget,
  spaceMatchesFilterHandles,
} from '../../functions/_shared/cloudWatcherCore';
import type { CloudClipRow, CloudSpacePartRow, CloudSpaceRow } from '../../functions/_shared/cloudTypes';
import { cloudSpaceToRelease } from '../cloudApi';
import { getOnboardingStatus } from '../onboarding';

describe('validatePublicIngestUrl', () => {
  it('allows valid X Space and YouTube HTTPS links', () => {
    const xRes = validatePublicIngestUrl('https://x.com/i/spaces/1vOGwXYZ123456');
    expect(xRes.ok).toBe(true);
    if (xRes.ok) {
      expect(xRes.sourceId).toBe('xspace:1vOGwXYZ123456');
    }

    const ytRes = validatePublicIngestUrl('https://youtu.be/dQw4w9WgXcQ');
    expect(ytRes.ok).toBe(true);
    if (ytRes.ok) {
      expect(ytRes.sourceId).toBe('yt:dQw4w9WgXcQ');
    }
  });

  it('blocks non-HTTPS, localhost, private IPs, credentials, and unknown hosts', () => {
    expect(validatePublicIngestUrl('http://x.com/i/spaces/1vOGwXYZ123456').ok).toBe(false);
    expect(validatePublicIngestUrl('https://localhost/audio.mp3').ok).toBe(false);
    expect(validatePublicIngestUrl('https://127.0.0.1/test').ok).toBe(false);
    expect(validatePublicIngestUrl('https://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validatePublicIngestUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePublicIngestUrl('https://user:pass@x.com/i/spaces/1vOGwXYZ123456').ok).toBe(false);
    expect(validatePublicIngestUrl('https://evil.example.com/space').ok).toBe(false);
  });

  it('requires a direct /i/spaces/ path for X links', () => {
    expect(validatePublicIngestUrl('https://x.com/someuser').ok).toBe(false);
  });
});

describe('Audio MIME policy & Safari audio/x-m4a normalization', () => {
  it('allows only podcast-safe mp3 and m4a types and rejects wav/ogg/webm', () => {
    expect(isAllowedUploadContentType('audio/mpeg')).toBe(true);
    expect(isAllowedUploadContentType('audio/mp4')).toBe(true);
    expect(isAllowedUploadContentType('audio/x-m4a')).toBe(true);
    expect(isAllowedUploadContentType('audio/wav')).toBe(false);
    expect(isAllowedUploadContentType('audio/ogg')).toBe(false);
    expect(isAllowedUploadContentType('audio/webm')).toBe(false);
  });

  it('normalizes audio/x-m4a to audio/mp4 and maps exact extensions', () => {
    expect(normalizeStoredAudioMime('audio/x-m4a')).toBe('audio/mp4');
    expect(normalizeStoredAudioMime('audio/mp4')).toBe('audio/mp4');
    expect(normalizeStoredAudioMime('audio/mpeg')).toBe('audio/mpeg');
    expect(extensionForMime('audio/mp4')).toBe('.m4a');
    expect(extensionForMime('audio/mpeg')).toBe('.mp3');
  });

  it('validates clean URL-safe feed slugs', () => {
    expect(isValidFeedSlug('my-spaces-1')).toBe(true);
    expect(isValidFeedSlug('ab')).toBe(false);
    expect(isValidFeedSlug('Bad_Slug')).toBe(false);
    expect(isValidFeedSlug('-leading')).toBe(false);
  });
});

describe('HMAC webhook verification & ±5 minute replay window', () => {
  it('accepts valid signatures inside window and rejects expired/tampered payloads', async () => {
    const secret = 'test-hmac-secret-123';
    const body = JSON.stringify({ job_id: 'j1', status: 'ready' });
    const nowSec = 1766400000;
    const sig = await signHmacSha256(secret, nowSec, body);

    expect((await verifyHmacRequest(secret, String(nowSec), `sha256=${sig}`, body, 300, nowSec + 100)).ok).toBe(true);
    expect((await verifyHmacRequest(secret, String(nowSec), `sha256=${sig}`, body, 300, nowSec + 301)).ok).toBe(false);
    expect((await verifyHmacRequest(secret, String(nowSec), `sha256=${sig}`, body, 300, nowSec - 301)).ok).toBe(false);
    expect((await verifyHmacRequest(secret, String(nowSec), `sha256=${sig}`, body + ' ', 300, nowSec)).ok).toBe(false);
  });
});

describe('signR2PresignedPutUrl', () => {
  it('locks both content-length and content-type into X-Amz-SignedHeaders', async () => {
    const url = await signR2PresignedPutUrl({
      endpoint: 'https://example-account.r2.cloudflarestorage.com',
      bucket: 'spacepipe-public-spaces',
      key: 'u/u1/spaces/s1/part-1.m4a',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      contentLength: 123456,
      contentType: 'audio/x-m4a',
      expiresInSec: 900,
      now: new Date('2026-12-23T00:00:00Z'),
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('buildTriFeedRss strict isolation', () => {
  const user = {
    feed_slug: 'alex-feed',
    podcast_title: 'Alex Spaces',
    podcast_description: 'Test archive',
    podcast_author: 'Alex',
    display_name: 'Alex',
  };

  const baseSpace: CloudSpaceRow = {
    id: 'sp-1',
    user_id: 'u-1',
    source_url: 'https://x.com/i/spaces/abc',
    source_id: 'xspace:abc',
    title: 'Morning Chat',
    host_handle: 'alex',
    description: 'Daily chat',
    recorded_at: '2026-12-20T12:00:00Z',
    duration_sec: 3600,
    status: 'ready',
    error_message: null,
    youtube_status: 'approved',
    transcript_r2_key: null,
    audio_cleared_at: null,
    total_bytes: 20_000_000,
    created_at: '2026-12-20T12:00:00Z',
    updated_at: '2026-12-20T12:00:00Z',
  };

  const clearedSpace: CloudSpaceRow = {
    ...baseSpace,
    id: 'sp-cleared',
    title: 'Cleared Old Space',
    audio_cleared_at: '2026-12-21T00:00:00Z',
  };

  const partSafe: CloudSpacePartRow = {
    id: 'p-1',
    space_id: 'sp-1',
    part_number: 1,
    label: '',
    part_token: 'tokSafePart123456789012',
    r2_key: 'u/u-1/spaces/sp-1/part-1.mp3',
    mime_type: 'audio/mpeg',
    size_bytes: 20_000_000,
    etag: 'abc',
    duration_sec: 3600,
    start_sec: 0,
    end_sec: 3600,
    is_archive_only: 0,
  };

  const partTooLong: CloudSpacePartRow = {
    ...partSafe,
    id: 'p-2',
    part_number: 2,
    part_token: 'tokLongPart123456789012',
    mime_type: 'audio/mp4',
    duration_sec: YOUTUBE_MAX_PART_SECONDS + 120,
    is_archive_only: 1,
  };

  const clipActive: CloudClipRow = {
    id: 'c-1',
    user_id: 'u-1',
    space_id: 'sp-1',
    title: 'Best Moment',
    start_sec: 10,
    end_sec: 70,
    part_token: 'tokClipActive1234567890',
    r2_key: 'u/u-1/clips/c-1.m4a',
    mime_type: 'audio/mp4',
    size_bytes: 500_000,
    audio_cleared_at: null,
    created_at: '2026-12-21T12:00:00Z',
  };

  const clipCleared: CloudClipRow = {
    ...clipActive,
    id: 'c-2',
    title: 'Expired Clip',
    part_token: 'tokClipCleared123456789',
    audio_cleared_at: '2026-12-22T00:00:00Z',
  };

  it('keeps podcast.xml free of clips, cleared audio, and >11h58m archive parts, using slug-free /media/ URLs', () => {
    const xml = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'podcast.xml',
      user,
      spaces: [
        { space: baseSpace, parts: [partSafe, partTooLong] },
        { space: clearedSpace, parts: [{ ...partSafe, space_id: 'sp-cleared', part_token: 'tokCleared1234567890123' }] },
      ],
      clips: [clipActive, clipCleared],
    });
    expect(xml).toContain('https://spacepipe.app/media/tokSafePart123456789012.mp3');
    expect(xml).not.toContain('alex-feed/tokSafePart123456789012');
    expect(xml).not.toContain('tokLongPart123456789012');
    expect(xml).not.toContain('tokCleared1234567890123');
    expect(xml).not.toContain('tokClipActive1234567890');
  });

  it('isolates clips.xml to non-cleared clips only', () => {
    const xml = buildTriFeedRss({
      origin: 'https://spacepipe.app',
      feed: 'clips.xml',
      user,
      spaces: [{ space: baseSpace, parts: [partSafe] }],
      clips: [clipActive, clipCleared],
    });
    expect(xml).toContain('https://spacepipe.app/media/tokClipActive1234567890.m4a');
    expect(xml).not.toContain('tokClipCleared123456789');
    expect(xml).not.toContain('tokSafePart123456789012');
  });
});

describe('Cloud adapters & onboarding', () => {
  it('marks onboarding complete immediately for signed-in Cloud users', () => {
    const status = getOnboardingStatus(
      { githubToken: '', ownerName: '', repoName: '' },
      null,
      { cloudUser: { displayName: 'Alex', feedSlug: 'alex-feed' } }
    );
    expect(status.isSetupComplete).toBe(true);
    expect(status.completedSetupSteps).toBe(3);
  });

  it('maps a CloudSpace to a Release with permanent media URL', () => {
    const rel = cloudSpaceToRelease({
      id: '11111111-2222-3333-4444-555555555555',
      sourceUrl: 'https://x.com/i/spaces/abc',
      sourceId: 'xspace:abc',
      title: 'Test Space',
      hostHandle: 'alex',
      description: 'Hello',
      recordedAt: '2026-12-20T12:00:00Z',
      durationSec: 125,
      status: 'ready',
      errorMessage: null,
      youtubeStatus: 'approved',
      hasTranscript: false,
      audioClearedAt: null,
      totalBytes: 1024,
      createdAt: '2026-12-20T12:00:00Z',
      parts: [
        {
          id: 'p1',
          partNumber: 1,
          label: '',
          partToken: 'tok12345678901234567890',
          mimeType: 'audio/mp4',
          sizeBytes: 1024,
          durationSec: 125,
          startSec: 0,
          endSec: 125,
          isArchiveOnly: false,
          mediaUrl: 'https://spacepipe.app/media/tok12345678901234567890.m4a',
          downloadUrl: 'https://spacepipe.app/media/tok12345678901234567890.m4a?download=1',
        },
      ],
    });
    expect(rel.assets[0].browser_download_url).toBe('https://spacepipe.app/media/tok12345678901234567890.m4a');
    expect(rel.body).toContain('METADATA::CLOUD_ID::11111111-2222-3333-4444-555555555555');
  });
});

describe('Zero-Cookie Cloud Watchers helpers', () => {
  it('extracts public X List IDs from URLs or numeric strings', () => {
    expect(extractPublicListId('https://x.com/i/lists/2134478133965574304')).toBe('2134478133965574304');
    expect(extractPublicListId('https://twitter.com/i/lists/123456789?s=20')).toBe('123456789');
    expect(extractPublicListId('9876543210')).toBe('9876543210');
    expect(extractPublicListId('https://x.com/someone')).toBeNull();
    expect(extractPublicListId('123')).toBeNull();
  });

  it('normalizes handle filters and matches hosts/speakers accurately', () => {
    const handles = normalizeFilterHandles('@HostOne, https://x.com/GuestTwo  hostone');
    expect(handles).toEqual(['hostone', 'guesttwo']);

    const space = {
      spaceId: '1vOGwXYZ123456',
      url: 'https://x.com/i/spaces/1vOGwXYZ123456',
      tweetText: 'Tune in',
      foundVia: 'otheruser',
    };
    expect(
      spaceMatchesFilterHandles(handles, space, {
        ok: true,
        uploaderId: 'hostone',
        participantHandles: ['hostone'],
      })
    ).toBe(true);
    expect(
      spaceMatchesFilterHandles(handles, space, {
        ok: true,
        uploaderId: 'someoneelse',
        participantHandles: ['someoneelse'],
      })
    ).toBe(false);
    expect(spaceMatchesFilterHandles([], space, { ok: true, uploaderId: 'anyone' })).toBe(true);
  });

  it('only queues finished non-expired replays (never live or replay-disabled Spaces)', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    expect(
      isEligibleRecordedReplay(
        { ok: true, liveStatus: 'was_live', isReplayAvailable: true, endedAt: now - 3600_000 },
        now
      )
    ).toBe(true);
    expect(
      isEligibleRecordedReplay(
        { ok: true, liveStatus: 'is_live', isReplayAvailable: true, endedAt: null },
        now
      )
    ).toBe(false);
    expect(
      isEligibleRecordedReplay(
        { ok: true, liveStatus: 'was_live', isReplayAvailable: false, endedAt: now - 3600_000 },
        now
      )
    ).toBe(false);
    expect(
      isEligibleRecordedReplay(
        { ok: true, liveStatus: 'was_live', isReplayAvailable: true, endedAt: now - 40 * 86400_000 },
        now
      )
    ).toBe(false);
  });

  it('classifies @username, X profile URLs, Public X Lists, and rejects invalid/reserved targets', () => {
    expect(parseWatcherTarget('@HostOne')).toEqual({ kind: 'handles', handles: ['hostone'] });
    expect(parseWatcherTarget('https://x.com/HostOne')).toEqual({ kind: 'handles', handles: ['hostone'] });
    expect(parseWatcherTarget('@HostOne, @GuestTwo')).toEqual({
      kind: 'handles',
      handles: ['hostone', 'guesttwo'],
    });
    expect(parseWatcherTarget('https://x.com/i/lists/2134478133965574304')).toEqual({
      kind: 'list',
      listId: '2134478133965574304',
    });
    expect(parseWatcherTarget('2134478133965574304')).toEqual({
      kind: 'list',
      listId: '2134478133965574304',
    });
    expect(parseWatcherTarget('https://x.com/i/spaces/1vOGwXYZ123456')).toEqual({ kind: 'invalid' });
    expect(parseWatcherTarget('https://example.com/someuser')).toEqual({ kind: 'invalid' });
    expect(parseWatcherTarget('https://x.com/settings')).toEqual({ kind: 'invalid' });
    expect(normalizeFilterHandles('@home, @explore, @valid_host')).toEqual(['valid_host']);
  });

  it('detects whether managed service X List credentials are configured', () => {
    expect(isManagedUsernameWatchConfigured({})).toBe(false);
    expect(
      isManagedUsernameWatchConfigured({
        X_SERVICE_LIST_ID: '2134478133965574304',
        X_SERVICE_AUTH_TOKEN: 'a'.repeat(40),
        X_SERVICE_CT0: 'b'.repeat(64),
      })
    ).toBe(true);
    expect(
      isManagedUsernameWatchConfigured({
        X_SERVICE_LIST_ID: 'not-a-list',
        X_SERVICE_AUTH_TOKEN: 'a'.repeat(40),
        X_SERVICE_CT0: 'b'.repeat(64),
      })
    ).toBe(false);
  });
});
