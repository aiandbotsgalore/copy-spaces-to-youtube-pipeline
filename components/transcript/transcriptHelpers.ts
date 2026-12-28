import type { ExtractedClip } from '../../types';
import type {
  BorderlineSpeakerReview,
  ParsedUtterance,
  TranscriptMetadata,
  UtteranceWord,
  VoiceMatchingMetadata,
} from '../../utils/transcriptData';
import type { SpeakerAssignments } from '../../utils/voiceProfiles';
import { makeTurnOverrideKey } from './turnOverrides';

export interface CssHighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => boolean;
}

export function getCssHighlightsRegistry(): CssHighlightRegistryLike | null {
  if (typeof CSS === 'undefined' || typeof Highlight === 'undefined') return null;
  const registry = (CSS as unknown as { highlights?: CssHighlightRegistryLike }).highlights;
  return registry ?? null;
}

export function getErrorMessage(err: unknown, fallback = 'Unexpected error'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

export function findActiveWordIndex(
  words: UtteranceWord[],
  segStart: number,
  effectiveTime: number,
): number {
  if (!words.length) return -1;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const nextStart = i < words.length - 1 ? words[i + 1].start : w.end + 0.8;
    if (effectiveTime >= w.start && effectiveTime < nextStart) return i;
  }
  if (effectiveTime >= segStart && effectiveTime < words[0].start) return 0;
  if (effectiveTime >= words[words.length - 1].start) return words.length - 1;
  return -1;
}

export interface ExportSegmentPayload {
  start: number;
  end: number | null;
  speaker: string;
  raw_speaker: string;
  text: string;
  attribution?: Record<string, unknown>;
  speaker_verified?: boolean;
  confidence?: number | null;
}

export function buildTranscriptExportSegments(
  utterances: ParsedUtterance[],
  speakerMap: Record<string, string>,
  speakerAssignments: SpeakerAssignments,
  turnSpeakerAssignments: SpeakerAssignments,
): ExportSegmentPayload[] {
  return utterances.map((u) => {
    const turnKey = makeTurnOverrideKey(u.rawStartSec, u.rawEndSec, u.rawSpeaker);
    const turnOv = turnSpeakerAssignments[turnKey];
    const hasHumanEdit = Boolean(turnOv || speakerMap[u.rawSpeaker]);
    const humanProfileId = turnOv?.profileId ?? speakerAssignments[u.rawSpeaker]?.profileId;
    return {
      start: u.startSec,
      end: u.endSec,
      speaker: u.speaker,
      raw_speaker: u.rawSpeaker,
      text: u.text,
      ...(u.attribution ? { attribution: u.attribution } : {}),
      ...(hasHumanEdit
        ? {
            attribution: {
              method: 'human_verified',
              ...(humanProfileId ? { profile_id: humanProfileId } : {}),
            },
            speaker_verified: true,
          }
        : u.speakerVerified
          ? { speaker_verified: true }
          : {}),
      ...(u.confidence !== undefined ? { confidence: u.confidence } : {}),
    };
  });
}

export interface ExportTranscriptPayload {
  episode: string;
  tag: string;
  published_at?: string;
  voice_matching?: VoiceMatchingMetadata;
  borderline_speakers?: BorderlineSpeakerReview[];
  segments: ExportSegmentPayload[];
}

export function buildTranscriptExportPayload(params: {
  episode: string;
  tag: string;
  published_at?: string;
  utterances: ParsedUtterance[];
  speakerMap: Record<string, string>;
  speakerAssignments: SpeakerAssignments;
  turnSpeakerAssignments: SpeakerAssignments;
  metadata?: TranscriptMetadata;
}): ExportTranscriptPayload {
  const segments = buildTranscriptExportSegments(
    params.utterances,
    params.speakerMap,
    params.speakerAssignments,
    params.turnSpeakerAssignments,
  );
  const unresolvedLabels = new Set(
    segments
      .filter((s) => !s.speaker_verified)
      .map((s) => s.speaker),
  );
  const rawBorderline =
    params.metadata?.borderlineSpeakers ?? params.metadata?.voiceMatching?.borderline_speakers;
  const preservedBorderline = rawBorderline?.filter((entry) => unresolvedLabels.has(entry.speaker_label));
  const voiceMatching: VoiceMatchingMetadata | undefined = params.metadata?.voiceMatching
    ? {
        ...params.metadata.voiceMatching,
        ...(preservedBorderline && preservedBorderline.length > 0
          ? { borderline_speakers: preservedBorderline }
          : { borderline_speakers: [] }),
      }
    : undefined;

  return {
    episode: params.episode,
    tag: params.tag,
    ...(params.published_at !== undefined ? { published_at: params.published_at } : {}),
    ...(voiceMatching ? { voice_matching: voiceMatching } : {}),
    ...(preservedBorderline && preservedBorderline.length > 0
      ? { borderline_speakers: preservedBorderline }
      : {}),
    segments,
  };
}

export function formatTranscriptPlainText(utterances: ParsedUtterance[]): string {
  return utterances
    .map((u) => `[${u.startLabel}${u.endLabel ? ` - ${u.endLabel}` : ''}] ${u.speaker}: ${u.text}`)
    .join('\n\n');
}

interface NormalizedClipEntry {
  clip: ExtractedClip;
  words: string[];
  prefix: string;
}

export interface ClipMatcher {
  match: (releaseTag: string | undefined, segmentText: string | undefined) => ExtractedClip | null;
}

function normalizeClipText(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
}

export function buildClipMatcher(clips: ExtractedClip[]): ClipMatcher {
  if (!clips.length) {
    return { match: () => null };
  }
  const byTag = new Map<string, NormalizedClipEntry[]>();
  const allEntries: NormalizedClipEntry[] = [];
  for (const clip of clips) {
    const qNorm = normalizeClipText(clip.quote || '');
    const entry: NormalizedClipEntry = {
      clip,
      words: qNorm.trim().split(/\s+/).filter((w) => w.length > 3),
      prefix: qNorm.slice(0, 30),
    };
    allEntries.push(entry);
    if (clip.space_tag) {
      const bucket = byTag.get(clip.space_tag);
      if (bucket) bucket.push(entry);
      else byTag.set(clip.space_tag, [entry]);
    }
  }

  return {
    match(releaseTag, segmentText) {
      if (!segmentText) return null;
      const textNorm = normalizeClipText(segmentText);

      if (releaseTag) {
        const tagBucket = byTag.get(releaseTag);
        if (tagBucket) {
          for (const entry of tagBucket) {
            if (entry.words.length > 0) {
              let matchCount = 0;
              for (const w of entry.words) {
                if (textNorm.includes(w)) matchCount++;
              }
              if (matchCount >= Math.min(3, Math.ceil(entry.words.length * 0.5))) {
                return entry.clip;
              }
            }
            if (entry.prefix.length > 10 && textNorm.includes(entry.prefix)) {
              return entry.clip;
            }
          }
        }
      }

      for (const entry of allEntries) {
        if (entry.prefix.length > 10 && textNorm.includes(entry.prefix)) {
          return entry.clip;
        }
      }
      return null;
    },
  };
}
