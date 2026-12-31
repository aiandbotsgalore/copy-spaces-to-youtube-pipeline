import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addMemberToManagedXList,
  fetchSpacesFromPublicList,
  probeSpaceZeroCookie,
  queueDiscoveredSpaceForUser,
} from '../../functions/_shared/cloudWatcherCore';
import type { D1DatabaseLike } from '../../functions/_shared/cloudTypes';
import {
  cloudSpaceToRelease,
  formatDurationHms,
  formatStorageBytes,
  listCloudSpaces,
  type CloudSpace,
} from '../cloudApi';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cloudWatcherCore response and timeout hardening', () => {
  it('rejects non-JSON HTTP 200 responses in addMemberToManagedXList instead of falsely succeeding', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html>Challenge page</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );

    const res = await addMemberToManagedXList({
      listId: '2134478133965574304',
      userId: '12345',
      handle: 'testhost',
      authToken: 'fake-auth',
      ct0: 'fake-ct0',
    });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('upstream_error');
  });

  it('handles non-array timeline entries and entities.urls without crashing', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          '<script id="__NEXT_DATA__">{"props":{"pageProps":{"timeline":{"entries":{"not":"an-array"}}}}}</script>',
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          '<script id="__NEXT_DATA__">{"props":{"pageProps":{"timeline":{"entries":[{"content":{"tweet":{"entities":{"urls":"invalid"}}}}]}}}}</script>',
          { status: 200 }
        )
      );

    const r1 = await fetchSpacesFromPublicList('2134478133965574304');
    expect(r1.ok).toBe(true);
    expect(r1.entryCount).toBe(0);
    expect(r1.spaces).toEqual([]);

    const r2 = await fetchSpacesFromPublicList('2134478133965574304');
    expect(r2.ok).toBe(true);
    expect(r2.entryCount).toBe(1);
    expect(r2.spaces).toEqual([]);
  });

  it('sanitizes malformed ended_at and non-array participant buckets in probeSpaceZeroCookie', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ guest_token: 'guest-tok-123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              audioSpace: {
                metadata: {
                  state: 'Ended',
                  is_space_available_for_replay: true,
                  ended_at: 'not-a-timestamp',
                  title: 'Test Space',
                  creator_results: { result: { core: { screen_name: 'HostName' } } },
                },
                participants: {
                  admins: 'invalid',
                  speakers: null,
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const probe = await probeSpaceZeroCookie('1abcdefghijkl');
    expect(probe.ok).toBe(true);
    expect(probe.endedAt).toBeNull();
    expect(probe.participantHandles).toEqual(['hostname']);
  });

  it('attaches an AbortSignal timeout and cancels unread worker dispatch responses', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return {
        ok: true,
        status: 202,
        body: { cancel: cancelSpy },
      } as unknown as Response;
    });

    const db: D1DatabaseLike = {
      prepare(sql: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async first<T>() {
            if (sql.includes('SELECT id FROM spaces')) return null;
            return {
              total: 0,
              storage_bytes_used: 0,
              storage_bytes_reserved: 0,
              storage_quota_bytes: 1_099_511_627_776,
            } as unknown as T;
          },
          async all<T>() {
            return { results: [] as T[], success: true };
          },
          async run() {
            return { results: [], success: true, meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
    };

    const res = await queueDiscoveredSpaceForUser({
      db,
      workerUrl: 'https://modal.example.com/ingest',
      workerSecret: 'secret',
      callbackOrigin: 'https://spacepipe.app',
      userId: 'u-1',
      space: {
        spaceId: '1abcdefghijkl',
        url: 'https://x.com/i/spaces/1abcdefghijkl',
        tweetText: 'Test',
        foundVia: 'host',
      },
      probe: {
        ok: true,
        liveStatus: 'was_live',
        isReplayAvailable: true,
        title: 'Test',
        uploaderId: 'host',
      },
    });

    expect(res).toEqual({ queued: true, reason: 'dispatched' });
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe('cloudApi safe parsing and formatting', () => {
  it('handles broken JSON and null JSON error responses cleanly', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('{broken-json', {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response('null', {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(listCloudSpaces()).rejects.toThrow('Request failed (502)');
    await expect(listCloudSpaces()).rejects.toThrow('Request failed (500)');
  });

  it('handles NaN and Infinity safely in formatters and cloudSpaceToRelease', () => {
    expect(formatStorageBytes(Number.POSITIVE_INFINITY)).toBe('0 KB');
    expect(formatStorageBytes(Number.NaN)).toBe('0 KB');
    expect(formatDurationHms(Number.POSITIVE_INFINITY)).toBe('00:00:00');
    expect(formatDurationHms(Number.NaN)).toBe('00:00:00');

    const space: CloudSpace = {
      id: 'space-1',
      sourceUrl: null,
      sourceId: null,
      title: 'Test Space',
      hostHandle: 'host',
      description: '',
      recordedAt: '2026-12-31T00:00:00Z',
      durationSec: Number.POSITIVE_INFINITY,
      status: 'downloading',
      errorMessage: null,
      youtubeStatus: 'approved',
      ingestProgressPct: Number.NaN,
      transcribeProgressPct: Number.POSITIVE_INFINITY,
      hasTranscript: false,
      audioClearedAt: null,
      totalBytes: 0,
      createdAt: '2026-12-31T00:00:00Z',
      parts: [],
    };
    const rel = cloudSpaceToRelease(space);
    expect(rel.body).not.toContain('NaN');
    expect(rel.body).not.toContain('Infinity');
  });
});
