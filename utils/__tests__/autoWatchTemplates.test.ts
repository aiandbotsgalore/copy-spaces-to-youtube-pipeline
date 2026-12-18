import { describe, it, expect } from 'vitest';
import {
  generateWatchedHostsJson,
  generateAutoDetectYaml,
  generateAutoDetectScript,
} from '../templates';
import { DEFAULT_CONFIG } from '../../contexts/ConfigContext';

describe('Auto-Watch templates', () => {
  it('generates valid watched_hosts.json with deduplicated sanitized handles', () => {
    const jsonText = generateWatchedHostsJson({
      ...DEFAULT_CONFIG,
      watchedHosts: ['@Alice_1', 'alice_1', 'BobTest', 'bad handle!!', ''],
      autoWatchCron: '13 */2 * * *',
    });
    const parsed = JSON.parse(jsonText);
    expect(parsed.profiles).toHaveLength(2);
    expect(parsed.profiles.map((p: any) => p.handle)).toEqual(['Alice_1', 'BobTest']);
    expect(parsed.profiles[0].pollSchedule).toContain('13 */2 * * *');
  });

  it('generates valid auto_detect_spaces.yml with schedule and X secrets', () => {
    const yaml = generateAutoDetectYaml({
      ...DEFAULT_CONFIG,
      autoWatchCron: '13 */4 * * *',
    });
    expect(yaml).toContain("cron: '13 */4 * * *'");
    expect(yaml).toContain('X_AUTH_TOKEN: ${{ secrets.X_AUTH_TOKEN }}');
    expect(yaml).toContain('X_CT0: ${{ secrets.X_CT0 }}');
    expect(yaml).toContain('node scripts/auto_detect_spaces.mjs');
  });

  it('generates standalone auto_detect_spaces.mjs referencing watched_hosts.json and ingest.yml', () => {
    const script = generateAutoDetectScript(DEFAULT_CONFIG);
    expect(script).toContain("join(process.cwd(), 'config', 'watched_hosts.json')");
    expect(script).toContain("['workflow', 'run', 'ingest.yml', '-f', 'space_url=' + url]");
    expect(script).toContain('X_AUTH_TOKEN');
  });
});
