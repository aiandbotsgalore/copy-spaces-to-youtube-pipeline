/**
 * Public-build speaker & host display helpers (aliased over utils/speakerDirectory.ts
 * during `npm run build:public` so personal cast metadata never ships in the public bundle).
 */

export type SpeakerGender = 'man' | 'woman' | 'they/them' | 'unknown';

export interface SpeakerDirectoryEntry {
  canonicalName: string;
  handles: readonly string[];
  aliases: readonly string[];
  mishearings: readonly string[];
  gender: SpeakerGender;
  joinsSpaces: boolean;
  doNotConfuseWith?: readonly string[];
  voiceNote?: string;
}

export const SPEAKER_DIRECTORY: readonly SpeakerDirectoryEntry[] = [
  {
    canonicalName: 'Maya Lin',
    handles: ['mayalin_dev'],
    aliases: ['Maya'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Marcus Vance',
    handles: ['mvance_ai'],
    aliases: ['Marcus'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Elena Rostova',
    handles: ['elena_oss'],
    aliases: ['Elena'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Devon Brooks',
    handles: ['devonbrooks_fm'],
    aliases: ['Devon'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
];

const HANDLE_TO_ENTRY = new Map<string, SpeakerDirectoryEntry>();
const LABEL_TO_ENTRY = new Map<string, SpeakerDirectoryEntry>();

function normKey(value: string): string {
  return value.trim().replace(/^@+/, '').toLowerCase();
}

for (const entry of SPEAKER_DIRECTORY) {
  LABEL_TO_ENTRY.set(normKey(entry.canonicalName), entry);
  for (const h of entry.handles) {
    HANDLE_TO_ENTRY.set(normKey(h), entry);
    LABEL_TO_ENTRY.set(normKey(h), entry);
  }
  for (const alias of entry.aliases) {
    LABEL_TO_ENTRY.set(normKey(alias), entry);
  }
}

export function lookupSpeakerByHandle(handle?: string | null): SpeakerDirectoryEntry | null {
  if (!handle) return null;
  const clean = handle.replace(/^@/, '').trim().toLowerCase();
  if (!clean) return null;
  return HANDLE_TO_ENTRY.get(clean) || null;
}

export function resolveHostDisplayName(handle?: string | null): string | null {
  const entry = lookupSpeakerByHandle(handle);
  return entry ? entry.canonicalName : null;
}

export function formatHostLabel(handle: string): string {
  const clean = (handle || '').replace(/^@/, '').trim();
  if (!clean) return '';
  const name = resolveHostDisplayName(clean);
  if (!name || name.toLowerCase() === clean.toLowerCase()) {
    return `@${clean}`;
  }
  return `@${clean} · ${name}`;
}

export function matchesHostQuery(handle: string, query: string): boolean {
  const q = (query || '').trim().replace(/^@/, '').toLowerCase();
  if (!q) return true;
  const cleanHandle = (handle || '').replace(/^@/, '').trim().toLowerCase();
  if (cleanHandle.includes(q)) return true;
  const entry = HANDLE_TO_ENTRY.get(cleanHandle);
  if (!entry) return false;
  if (entry.canonicalName.toLowerCase().includes(q)) return true;
  if (entry.aliases.some(a => a.toLowerCase().includes(q))) return true;
  if (entry.mishearings.some(m => m.toLowerCase().includes(q))) return true;
  return false;
}

export function resolveCanonicalSpeakerName(rawName: string): string {
  const trimmed = (rawName || '').trim();
  if (!trimmed) return trimmed;
  const entry = LABEL_TO_ENTRY.get(trimmed.toLowerCase());
  return entry ? entry.canonicalName : trimmed;
}

export function applySafeTranscriptNameFixes(text: string): string {
  return text || '';
}

export function buildSpeakerHintsForOverlap(
  hostHandle?: string | null,
  episodeSpeakers: readonly string[] = []
): string[] {
  const hints: string[] = [];
  if (hostHandle) {
    hints.push(`Space host @${String(hostHandle).replace(/^@/, '').trim()}`);
  }
  for (const spk of episodeSpeakers.slice(0, 8)) {
    const trimmed = (spk || '').trim();
    if (trimmed && !/^Speaker\s*\d+$/i.test(trimmed)) {
      hints.push(trimmed);
    }
  }
  return hints;
}
