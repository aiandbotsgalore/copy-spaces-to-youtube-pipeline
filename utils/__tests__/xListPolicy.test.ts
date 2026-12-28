import { describe, expect, it } from 'vitest';
import {
  evaluateSpaceRecordingPolicy,
  extractPublicListId,
  loadPublicListIds,
  loadWatchedProfiles,
} from '../../scripts/lib/x_spaces.mjs';

describe('Public X List & sweetnsavvvy recording policy', () => {
  const profiles = loadWatchedProfiles();

  it('loads the configured public X List ID and all 5 newly added watched hosts', () => {
    const listIds = loadPublicListIds();
    expect(listIds).toContain('2134478133965574304');

    const handles = new Set(profiles.map((p: { handle: string }) => p.handle.toLowerCase()));
    for (const expected of [
      'sweetnsavvvy',
      'studentomystery',
      'delorescannoned',
      'delta_waverider',
      'highearthorbit',
      'nofairuse',
    ]) {
      expect(handles.has(expected)).toBe(true);
    }
  });

  it('approves and forces live recording when nofairuse hosts an unrecorded live Space', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'nofairuse',
        uploader: 'nofairuse',
        title: 'Live Unrecorded Room',
        isReplayAvailable: false,
        participantHandles: ['nofairuse'],
      },
      space: { foundVia: 'nofairuse', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(true);
    expect(decision.hostNotRecording).toBe(true);
  });

  it('extracts public list IDs from both URLs and bare numbers', () => {
    expect(extractPublicListId('https://x.com/i/lists/2134478133965574304')).toBe('2134478133965574304');
    expect(extractPublicListId('2134478133965574304')).toBe('2134478133965574304');
    expect(extractPublicListId('not-a-list')).toBeNull();
  });

  it('approves and forces live recording when sweetnsavvvy speaks in a stranger Space where host is NOT recording', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'RandomStranger99',
        uploader: 'Random Stranger',
        title: 'Late Night Chat',
        isReplayAvailable: false,
        participantHandles: ['randomstranger99', 'sweetnsavvvy', 'someoneelse'],
      },
      space: { foundVia: 'SomeAccount', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(true);
    expect(decision.hostNotRecording).toBe(true);
    expect(decision.matchedMustRecord).toBe('sweetnsavvvy');
    expect(decision.reason).toBe('must_record_live_host_not_recording:sweetnsavvvy');
  });

  it('approves and forces live recording even when sweetnsavvvy joins only as a listener in an unrecorded Space', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'UnknownHost42',
        uploader: 'Unknown Host',
        title: 'Pop-up Room',
        isReplayAvailable: false,
        participantHandles: ['unknownhost42', 'sweetnsavvvy'],
      },
      space: { foundVia: 'Kaalos_', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(true);
    expect(decision.matchedMustRecord).toBe('sweetnsavvvy');
  });

  it('approves and records ended Spaces where sweetnsavvvy participated when replay is available', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Ended',
        liveStatus: 'was_live',
        uploaderId: 'studentomystery',
        uploader: 'Student O Mystery',
        title: 'small space, big love',
        isReplayAvailable: true,
        participantHandles: ['studentomystery', 'kaalos_', 'sweetnsavvvy'],
      },
      space: { foundVia: 'GodSawUs', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(false);
    expect(decision.matchedMustRecord).toBe('sweetnsavvvy');
  });

  it('forces live recording if a watched host is broadcasting with replay disabled', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'studentomystery',
        uploader: 'studentomystery',
        title: 'Unrecorded Live Room',
        isReplayAvailable: false,
        participantHandles: ['studentomystery'],
      },
      space: { foundVia: 'studentomystery', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(true);
    expect(decision.reason).toBe('watched_host_live_not_recording');
  });

  it('defers a non-priority watched host live Space when replay IS enabled and sweetnsavvvy is not present', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'delorescannoned',
        uploader: 'delorescannoned',
        title: 'Recorded Show',
        isReplayAvailable: true,
        participantHandles: ['delorescannoned'],
      },
      space: { foundVia: 'delorescannoned', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(false);
    expect(decision.shouldDeferLive).toBe(true);
    expect(decision.shouldRecordLive).toBe(false);
  });

  it('skips an unrelated stranger Space with no watched host or sweetnsavvvy', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Ended',
        liveStatus: 'was_live',
        uploaderId: 'TotalStranger',
        uploader: 'Total Stranger',
        title: 'Random Sports Talk',
        isReplayAvailable: true,
        participantHandles: ['totalstranger', 'otherstranger'],
      },
      space: { foundVia: 'StopTehMadness', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(false);
    expect(decision.reason).toBe('not_in_watchlist');
  });

  it('rejects canceled scheduled Spaces even when X reports replay=true', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Canceled',
        liveStatus: 'canceled',
        uploaderId: 'AngelaMaggard3',
        uploader: 'Angela',
        title: 'Canceled Room',
        isReplayAvailable: true,
        participantHandles: ['angelamaggard3', 'sweetnsavvvy'],
      },
      space: { foundVia: 'AngelaMaggard3', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(false);
    expect(decision.isUnrecordableEnded).toBe(true);
    expect(decision.reason).toBe('canceled_space');
  });

  it('rejects expired replays older than 32 days', () => {
    const fortyDaysAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Ended',
        liveStatus: 'was_live',
        uploaderId: 'tupacabra',
        uploader: 'Tupa',
        title: 'Old Expired Space',
        isReplayAvailable: true,
        endedAt: fortyDaysAgo,
        participantHandles: ['tupacabra'],
      },
      space: { foundVia: 'tupacabra', tweetText: '' },
      profiles,
    });

    expect(decision.isApproved).toBe(false);
    expect(decision.isUnrecordableEnded).toBe(true);
    expect(decision.reason).toBe('expired_replay_over_32d');
  });

  it('defers live Spaces with replay enabled and force-records unrecorded live Spaces for UNTITLED2X2X2 and Kaalos_', () => {
    for (const handle of ['UNTITLED2X2X2', 'Kaalos_']) {
      const liveRecorded = evaluateSpaceRecordingPolicy({
        audioMeta: {
          ok: true,
          state: 'Running',
          liveStatus: 'is_live',
          uploaderId: handle,
          uploader: handle,
          title: `${handle} Recorded Space`,
          isReplayAvailable: true,
          participantHandles: [handle.toLowerCase()],
        },
        space: { foundVia: handle, tweetText: '' },
        profiles,
      });
      expect(liveRecorded.shouldDeferLive).toBe(true);
      expect(liveRecorded.shouldRecordLive).toBe(false);

      const liveUnrecorded = evaluateSpaceRecordingPolicy({
        audioMeta: {
          ok: true,
          state: 'Running',
          liveStatus: 'is_live',
          uploaderId: handle,
          uploader: handle,
          title: `${handle} Unrecorded Space`,
          isReplayAvailable: false,
          participantHandles: [handle.toLowerCase()],
        },
        space: { foundVia: handle, tweetText: '' },
        profiles,
      });
      expect(liveUnrecorded.isApproved).toBe(true);
      expect(liveUnrecorded.shouldRecordLive).toBe(true);
      expect(liveUnrecorded.reason).toBe('watched_host_live_not_recording');
    }
  });

  it('activates live recording for EVERY watched_hosts.json profile when hosting an unrecorded live Space', () => {
    expect(profiles.length).toBeGreaterThan(10);
    for (const prof of profiles) {
      expect(prof.forceLiveIfUnrecorded).toBe(true);
      const decision = evaluateSpaceRecordingPolicy({
        audioMeta: {
          ok: true,
          state: 'Running',
          liveStatus: 'is_live',
          uploaderId: prof.handle,
          uploader: prof.handle,
          title: `${prof.handle} Unrecorded Live`,
          isReplayAvailable: false,
          participantHandles: [prof.handle.toLowerCase()],
        },
        space: { foundVia: prof.handle, tweetText: '' },
        profiles,
      });
      expect(decision.isApproved).toBe(true);
      expect(decision.shouldRecordLive).toBe(true);
      expect(decision.shouldDeferLive).toBe(false);
    }
  });

  it('activates live recording for any followed account hosting an unrecorded live Space on the watched Public X List', () => {
    const decision = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'NewFollowedHost',
        uploader: 'New Followed Host',
        title: 'Unrecorded Late Night Room',
        isReplayAvailable: false,
        participantHandles: ['newfollowedhost'],
      },
      space: {
        foundVia: 'NewFollowedHost',
        discoverySource: 'public-x-list:2134478133965574304:card',
        tweetText: '',
      },
      profiles,
    });
    expect(decision.isApproved).toBe(true);
    expect(decision.shouldRecordLive).toBe(true);
    expect(decision.reason).toBe('watched_host_live_not_recording');

    // Retweeting a stranger's Space from the Public X List still gets skipped
    const retweetStranger = evaluateSpaceRecordingPolicy({
      audioMeta: {
        ok: true,
        state: 'Running',
        liveStatus: 'is_live',
        uploaderId: 'UnrelatedStranger',
        uploader: 'Unrelated Stranger',
        title: 'Random Room',
        isReplayAvailable: false,
        participantHandles: ['unrelatedstranger'],
      },
      space: {
        foundVia: 'NewFollowedHost',
        discoverySource: 'public-x-list:2134478133965574304:expanded_url',
        tweetText: '',
      },
      profiles,
    });
    expect(retweetStranger.isApproved).toBe(false);
    expect(retweetStranger.shouldRecordLive).toBe(false);
  });
});
