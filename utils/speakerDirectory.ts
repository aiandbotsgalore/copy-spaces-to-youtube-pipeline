/**
 * Verified speaker, X-handle, alias, gender, and Whisper mishearing directory
 * sourced from docs/CHARACTER_REFERENCE_SHEET.md.
 *
 * Intentionally limited to clean identity/spelling metadata (no private
 * documentary notes) so it is safe across both local studio and public demo.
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
    canonicalName: 'Logan',
    handles: ['LoganBlack'],
    aliases: ['Logan Black'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Angela',
    handles: ['AngelaMaggard3'],
    aliases: ['Angela Maggard'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Sav', 'Ophelia'],
  },
  {
    canonicalName: 'Sav',
    handles: ['sweetnsavvvy'],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Angela'],
  },
  {
    canonicalName: 'Shane',
    handles: ['TurtleOfTime12'],
    aliases: ['UFO Shane', 'UFO Shane The IV'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Tupa',
    handles: ['tupacabra'],
    aliases: ['Tupacabra', 'Sam (Tupa)'],
    mishearings: ['Supa', 'Super', 'Tupacaba', 'Tupacobra'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Kimball',
    handles: ['UFOkimball'],
    aliases: [],
    mishearings: ['Campbell', 'Kimble', 'Kimbal', 'Kimbell', 'Kimbel'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Holly Wood',
    handles: ['thatuapgirl'],
    aliases: ['Holly'],
    mishearings: ['Hollywood', 'the Hollywood'],
    gender: 'woman',
    joinsSpaces: true,
    voiceNote: 'British (Scouse/Liverpool accent)',
  },
  {
    canonicalName: 'Mellow Demon',
    handles: ['DIYDisclosure'],
    aliases: ['Mellow'],
    mishearings: ['Mello', 'Melodimian'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Oor',
    handles: ['txrrxstrxxl'],
    aliases: ['Dorgy Meta', 'KING OOR'],
    mishearings: ['Orr', 'Or'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Sine',
    handles: ['__An6el__', '06saves'],
    aliases: ['S I N E'],
    mishearings: ['Sian', 'Sign', 'Cyan'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Alana',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Lana'],
  },
  {
    canonicalName: 'Lana',
    handles: ['ourniosaob'],
    aliases: ['Lana Del Luna'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Alana'],
  },
  {
    canonicalName: 'Ophelia',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Angela'],
  },
  {
    canonicalName: 'Cambian',
    handles: ['StevenCambian'],
    aliases: ['Steven Cambian'],
    mishearings: ['Cambion', 'Cambien'],
    gender: 'man',
    joinsSpaces: false,
  },
  {
    canonicalName: 'God Sauce',
    handles: ['GodSawUs', 'GodSaws'],
    aliases: ['GodSauce', 'S. M. Newman', 'Steven M. Newman'],
    mishearings: ['God Source', 'Godsaw'],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Rose',
    handles: ['kimberrosexx'],
    aliases: ['Kimber', 'Kimber Rose', 'Rose Starks'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Mary',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Rick Doty',
    handles: [],
    aliases: ['Doty'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Eric Hecker',
    handles: ['DecipheringmeTV', 'DecipheringTV'],
    aliases: ['Eric J. Hecker'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'VC Smart',
    handles: ['VCSmartUno'],
    aliases: [],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Gabe',
    handles: ['Gabe_Trust'],
    aliases: ['GabeTheBabe'],
    mishearings: [],
    gender: 'they/them',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Chan',
    handles: ['chanvotan'],
    aliases: ['Chan Votan'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'ConsciousCulprit',
    handles: [],
    aliases: ['Conscious Culprit'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Dr. Snuggles',
    handles: ['TeohuaticanThug'],
    aliases: ['Dr.Snuggles', 'Snuggles'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Linn',
    handles: [],
    aliases: ['Lin', 'Lynn'],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Deacon',
    handles: [],
    aliases: ['Deacon/Chase', 'Chase'],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Glow Baby',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Skittles'],
  },
  {
    canonicalName: 'Skittles',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
    doNotConfuseWith: ['Glow Baby'],
  },
  {
    canonicalName: 'Timmy',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'SaraBeth',
    handles: [],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Steve',
    handles: ['YOIMSTEVE_'],
    aliases: ['$TEVE'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Teejay',
    handles: ['felonytalk'],
    aliases: ['teejay', 'Teejay Felony', 'TJ'],
    mishearings: ['TJ felony'],
    gender: 'man',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Daz',
    handles: ['Authentic369'],
    aliases: ['D A Z'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Grider',
    handles: ['HighEarthOrbit_'],
    aliases: [],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Red Panda Koala',
    handles: ['RedPandaKoala'],
    aliases: ['Red Panda'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Miss Morpho',
    handles: ['LilMissMorpho'],
    aliases: [],
    mishearings: [],
    gender: 'woman',
    joinsSpaces: true,
  },
  {
    canonicalName: 'Ocean',
    handles: ['HeeyOcean'],
    aliases: ['HeyOcean'],
    mishearings: [],
    gender: 'unknown',
    joinsSpaces: true,
  },
];

// Fast O(1) lookup maps built once at module load
const HANDLE_TO_ENTRY = new Map<string, SpeakerDirectoryEntry>();
const LABEL_TO_ENTRY = new Map<string, SpeakerDirectoryEntry>();

for (const entry of SPEAKER_DIRECTORY) {
  LABEL_TO_ENTRY.set(entry.canonicalName.toLowerCase(), entry);
  for (const h of entry.handles) {
    const clean = h.replace(/^@/, '').trim().toLowerCase();
    if (clean) {
      HANDLE_TO_ENTRY.set(clean, entry);
      LABEL_TO_ENTRY.set(clean, entry);
      LABEL_TO_ENTRY.set(`@${clean}`, entry);
    }
  }
  for (const a of entry.aliases) {
    const clean = a.trim().toLowerCase();
    if (clean) LABEL_TO_ENTRY.set(clean, entry);
  }
  for (const m of entry.mishearings) {
    const clean = m.trim().toLowerCase();
    if (clean) LABEL_TO_ENTRY.set(clean, entry);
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

/**
 * Formats an X handle with its verified real/display name when known, e.g.:
 *   "txrrxstrxxl" -> "@txrrxstrxxl · Oor"
 *   "LoganBlack"  -> "@LoganBlack · Logan"
 *   "unknown123"  -> "@unknown123"
 */
export function formatHostLabel(handle: string): string {
  const clean = handle.replace(/^@/, '').trim();
  if (!clean) return '';
  const name = resolveHostDisplayName(clean);
  if (!name || name.toLowerCase() === clean.toLowerCase()) {
    return `@${clean}`;
  }
  return `@${clean} · ${name}`;
}

/**
 * Matches a host search query against the X handle, canonical name, or any verified alias.
 */
export function matchesHostQuery(handle: string, query: string): boolean {
  const q = query.trim().replace(/^@/, '').toLowerCase();
  if (!q) return true;
  const cleanHandle = handle.replace(/^@/, '').trim().toLowerCase();
  if (cleanHandle.includes(q)) return true;
  const entry = HANDLE_TO_ENTRY.get(cleanHandle);
  if (!entry) return false;
  if (entry.canonicalName.toLowerCase().includes(q)) return true;
  if (entry.aliases.some(a => a.toLowerCase().includes(q))) return true;
  if (entry.mishearings.some(m => m.toLowerCase().includes(q))) return true;
  return false;
}

/**
 * Resolves a speaker label (including verified aliases, handles, or Whisper
 * mishearings like "Supa", "Campbell", "Orr", "Sian", "Hollywood") to its
 * canonical name while preserving distinct people (e.g. Alana vs Lana).
 */
export function resolveCanonicalSpeakerName(rawName: string): string {
  const trimmed = (rawName || '').trim();
  if (!trimmed) return trimmed;
  const entry = LABEL_TO_ENTRY.get(trimmed.toLowerCase());
  return entry ? entry.canonicalName : trimmed;
}

/**
 * Safe word-boundary cleanup for unambiguous Whisper proper-noun typos in
 * spoken text (never replaces common English words like "super", "or", "sign").
 */
const SAFE_TEXT_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bTupac[ao]br?a\b/gi, 'Tupa'],
  [/\bKimbl?e\b/gi, 'Kimball'],
  [/\bKimbal\b/gi, 'Kimball'],
  [/\bKimbell\b/gi, 'Kimball'],
  [/\bKimbel\b/gi, 'Kimball'],
  [/\bCambion\b/gi, 'Cambian'],
  [/\bCambien\b/gi, 'Cambian'],
  [/\bMelodimian\b/gi, 'Mellow Demon'],
];

export function applySafeTranscriptNameFixes(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [pattern, replacement] of SAFE_TEXT_FIXES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Builds concise, safe speaker/spelling hints for Gemini Audio overlap separation
 * so it recognizes the Space host, speaker genders, and proper name spellings.
 */
export function buildSpeakerHintsForOverlap(
  hostHandle?: string | null,
  episodeSpeakers: readonly string[] = []
): string[] {
  const hints: string[] = [];
  const includedNames = new Set<string>();

  const formatEntry = (entry: SpeakerDirectoryEntry, rolePrefix?: string): string => {
    const parts: string[] = [];
    if (entry.gender !== 'unknown') parts.push(entry.gender);
    if (entry.voiceNote) parts.push(entry.voiceNote);
    if (entry.mishearings.length > 0) {
      parts.push(`spell "${entry.canonicalName}", never ${entry.mishearings.slice(0, 3).map(m => `"${m}"`).join('/')}`);
    }
    const detail = parts.length ? ` (${parts.join('; ')})` : '';
    return rolePrefix ? `${rolePrefix}: ${entry.canonicalName}${detail}` : `${entry.canonicalName}${detail}`;
  };

  const hostEntry = lookupSpeakerByHandle(hostHandle);
  if (hostEntry && hostEntry.joinsSpaces) {
    const cleanHandle = String(hostHandle || '').replace(/^@/, '').trim();
    hints.push(formatEntry(hostEntry, `Space host @${cleanHandle}`));
    includedNames.add(hostEntry.canonicalName.toLowerCase());
  }

  for (const spk of episodeSpeakers) {
    if (hints.length >= 10) break;
    const trimmed = (spk || '').trim();
    if (!trimmed || /^Speaker\s*\d+$/i.test(trimmed)) continue;
    const entry = LABEL_TO_ENTRY.get(trimmed.toLowerCase());
    if (entry && entry.joinsSpaces && !includedNames.has(entry.canonicalName.toLowerCase())) {
      hints.push(formatEntry(entry));
      includedNames.add(entry.canonicalName.toLowerCase());
    }
  }

  hints.push(
    'Common Space name spellings: Tupa (not Supa), Kimball (not Campbell/Kimble), Oor (not Orr), Sine (not Sian), Holly Wood (not Hollywood). Alana and Lana are two different women; Cambian never speaks in Spaces.'
  );

  return hints;
}
