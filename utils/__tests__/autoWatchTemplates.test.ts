import { describe, it, expect } from 'vitest';
import {
  extractPublicListId,
  generateWatchedHostsJson,
  generateAutoDetectYaml,
  generateAutoDetectScript,
} from '../templates';
import { DEFAULT_CONFIG } from '../../contexts/ConfigContext';

describe('Auto-Watch templates', () => {
  it('extracts numeric list IDs from full x.com/twitter.com URLs or bare IDs', () => {
    expect(extractPublicListId('https://x.com/i/lists/2134478133965574304')).toBe('2134478133965574304');
    expect(extractPublicListId('https://twitter.com/i/lists/2134478133965574304?s=20')).toBe('2134478133965574304');
    expect(extractPublicListId(' 2134478133965574304 ')).toBe('2134478133965574304');
    expect(extractPublicListId('https://x.com/someuser')).toBe('');
    expect(extractPublicListId('')).toBe('');
  });

  it('generates valid watched_hosts.json with deduplicated sanitized handles and optional publicListId', () => {
    const jsonText = generateWatchedHostsJson({
      ...DEFAULT_CONFIG,
      publicListId: 'https://x.com/i/lists/2134478133965574304',
      watchedHosts: ['@Alice_1', 'alice_1', 'BobTest', 'bad handle!!', ''],
      autoWatchCron: '13 */2 * * *',
    });
    const parsed = JSON.parse(jsonText);
    expect(parsed.publicListId).toBe('2134478133965574304');
    expect(parsed.publicListUrl).toBe('https://x.com/i/lists/2134478133965574304');
    expect(parsed.profiles).toHaveLength(2);
    expect(parsed.profiles.map((p: any) => p.handle)).toEqual(['Alice_1', 'BobTest']);
    expect(parsed.profiles[0].pollSchedule).toContain('13 */2 * * *');
  });

  it('generates valid auto_detect_spaces.yml with schedule, public list input, and X secrets', () => {
    const yaml = generateAutoDetectYaml({
      ...DEFAULT_CONFIG,
      publicListId: 'https://x.com/i/lists/2134478133965574304',
      autoWatchCron: '13 */4 * * *',
    });
    expect(yaml).toContain("cron: '13 */4 * * *'");
    expect(yaml).toContain('X_PUBLIC_LIST_ID');
    expect(yaml).toContain('2134478133965574304');
    expect(yaml).toContain('X_AUTH_TOKEN: ${{ secrets.X_AUTH_TOKEN }}');
    expect(yaml).toContain('X_CT0: ${{ secrets.X_CT0 }}');
    expect(yaml).toContain('node scripts/auto_detect_spaces.mjs');
  });

  it('generates standalone auto_detect_spaces.mjs supporting zero-cookie Public X List and ingest.yml dispatch', () => {
    const script = generateAutoDetectScript(DEFAULT_CONFIG);
    expect(script).toContain("join(process.cwd(), 'config', 'watched_hosts.json')");
    expect(script).toContain('https://syndication.twitter.com/srv/timeline-list/list-id/');
    expect(script).toContain('AudioSpaceById');
    expect(script).toContain("['workflow', 'run', 'ingest.yml', '-f', 'space_url=' + url]");
    expect(script).toContain('X_AUTH_TOKEN');
  });
});
