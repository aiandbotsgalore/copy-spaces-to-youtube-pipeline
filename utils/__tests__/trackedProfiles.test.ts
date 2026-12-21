import { describe, expect, it } from 'vitest';
import {
  extractProfileHandleFromUrl,
  mergeTrackedProfiles,
  parseXProfileHandle,
  parseXProfileHandles,
  serializeWatchedHosts,
  TrackedProfileItem,
} from '../trackedProfiles';

describe('trackedProfiles helpers', () => {
  it('parses bare handles, @handles, and X/Twitter profile URLs', () => {
    expect(parseXProfileHandle('host_one')).toBe('host_one');
    expect(parseXProfileHandle('@Host_Two')).toBe('Host_Two');
    expect(parseXProfileHandle('https://x.com/HostThree')).toBe('HostThree');
    expect(parseXProfileHandle('https://www.twitter.com/host_4?s=21')).toBe('host_4');
    expect(parseXProfileHandle('https://mobile.x.com/host_5/with_replies')).toBe('host_5');
  });

  it('rejects Space URLs, reserved X routes, non-X URLs, and invalid handles', () => {
    expect(parseXProfileHandle('https://x.com/i/spaces/1abcDEF234')).toBeNull();
    expect(parseXProfileHandle('https://x.com/home')).toBeNull();
    expect(parseXProfileHandle('https://x.com/settings')).toBeNull();
    expect(parseXProfileHandle('https://youtube.com/@channel')).toBeNull();
    expect(parseXProfileHandle('way_too_long_handle_123')).toBeNull();
    expect(parseXProfileHandle('bad-handle!')).toBeNull();
    expect(parseXProfileHandle('')).toBeNull();
  });

  it('extracts profile handle only from X/Twitter URLs', () => {
    expect(extractProfileHandleFromUrl('https://x.com/sample_host')).toBe('sample_host');
    expect(extractProfileHandleFromUrl('https://twitter.com/sample_host/')).toBe('sample_host');
    expect(extractProfileHandleFromUrl('sample_host')).toBeNull();
    expect(extractProfileHandleFromUrl('@sample_host')).toBeNull();
    expect(extractProfileHandleFromUrl('https://x.com/i/spaces/123456')).toBeNull();
  });

  it('parses multi-line and comma-separated batches with deduplication', () => {
    const result = parseXProfileHandles('@Alpha, alpha\nhttps://x.com/Beta_1\nbad-entry https://x.com/i/spaces/1xyz');
    expect(result.valid).toEqual(['Alpha', 'Beta_1']);
    expect(result.invalid).toEqual(['bad-entry', 'https://x.com/i/spaces/1xyz']);
  });

  it('merges new tracked profiles without duplicating existing handles', () => {
    const existing: TrackedProfileItem[] = [
      {
        id: 'existing',
        handle: 'ExistingHost',
        displayName: 'Existing Host',
        role: 'Host',
        watchSources: ['x-timeline'],
        pollSchedule: 'Scheduled (13 * * * *)',
      },
    ];
    const merged = mergeTrackedProfiles(
      existing,
      [
        { handle: 'existinghost', displayName: 'Dup' },
        { handle: '@NewHost', displayName: 'New Host', role: 'Guest Host', priority: true },
      ],
      'Scheduled (13 * * * *)'
    );
    expect(merged.added).toEqual(['NewHost']);
    expect(merged.skipped).toEqual(['existinghost']);
    expect(merged.profiles).toHaveLength(2);
    expect(merged.profiles[1]).toMatchObject({
      id: 'newhost',
      handle: 'NewHost',
      displayName: 'New Host',
      role: 'Guest Host',
      priority: true,
      watchSources: ['x-timeline'],
    });
  });

  it('strips client-only custom flag when serializing watched_hosts.json', () => {
    const json = serializeWatchedHosts([
      {
        id: 'demo',
        handle: 'DemoHost',
        displayName: '@DemoHost',
        role: 'Watched Space Host',
        watchSources: ['x-timeline'],
        pollSchedule: '',
        custom: true,
      },
    ]);
    const parsed = JSON.parse(json);
    expect(parsed.profiles[0].custom).toBeUndefined();
    expect(parsed.profiles[0].pollSchedule).toBe('Scheduled (13 * * * *)');
  });
});
