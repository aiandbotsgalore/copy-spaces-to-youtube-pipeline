import type { ExtractedClip } from '../../types';
import { formatSeconds } from '../../utils/transcriptData';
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

export type TranscriptExportFormat = 'txt' | 'srt' | 'vtt' | 'md' | 'json';

export interface TranscriptExportOption {
  format: TranscriptExportFormat;
  label: string;
  hint: string;
}

export const TRANSCRIPT_EXPORT_OPTIONS: readonly TranscriptExportOption[] = [
  { format: 'txt', label: 'Download .txt', hint: 'Speakers & timestamps' },
  { format: 'srt', label: 'Download .srt', hint: 'YouTube subtitles' },
  { format: 'vtt', label: 'Download .vtt', hint: 'WebVTT captions' },
  { format: 'md', label: 'Download .md', hint: 'Markdown document' },
  { format: 'json', label: 'Download .json', hint: 'Structured data' },
] as const;

export interface TranscriptExportMetadata {
  title?: string;
  hostHandle?: string;
  recordedDate?: string;
  durationLabel?: string;
  sourceUrl?: string;
}

export function sanitizeExportFilename(raw: string): string {
  const cleaned = (raw || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80)
    .replace(/_+$/g, '');
  return cleaned || 'transcript';
}

export function formatSubtitleTimestamp(sec: number, separator: ',' | '.'): string {
  const safeSec = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const totalMs = Math.round(safeSec * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(ms).padStart(3, '0')}`;
}

export function resolveCueRange(
  utterances: ParsedUtterance[],
  index: number,
): { startSec: number; endSec: number } {
  const current = utterances[index];
  const startSec = Number.isFinite(current?.startSec) && current.startSec > 0 ? current.startSec : 0;
  const rawEnd = current?.endSec;
  if (typeof rawEnd === 'number' && Number.isFinite(rawEnd) && rawEnd > startSec) {
    return { startSec, endSec: rawEnd };
  }
  const wordCount = (current?.text || '').trim().split(/\s+/).filter(Boolean).length;
  const estimatedDuration = Math.max(2, Math.min(12, wordCount * 0.4));
  let fallbackEnd = startSec + estimatedDuration;
  for (let i = index + 1; i < utterances.length; i++) {
    const nextStart = utterances[i]?.startSec;
    if (typeof nextStart === 'number' && Number.isFinite(nextStart) && nextStart > startSec + 0.05) {
      fallbackEnd = Math.min(fallbackEnd, nextStart);
      break;
    }
  }
  if (fallbackEnd <= startSec) fallbackEnd = startSec + 0.5;
  return { startSec, endSec: fallbackEnd };
}

function normalizeCueLines(text: string): string {
  return (text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function normalizeSingleLine(text: string): string {
  return (text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeVttCueText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/-->/g, '→')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeHttpsOrHttpUrl(raw?: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function formatTranscriptPlainText(utterances: ParsedUtterance[]): string {
  return utterances
    .map((u) => {
      const start = u.startLabel || formatSeconds(Number.isFinite(u.startSec) ? u.startSec : 0);
      const timeLabel = u.endLabel ? `${start} - ${u.endLabel}` : start;
      const body = (u.text || '').replace(/\r\n?/g, '\n').trim();
      const speaker = normalizeSingleLine(u.speaker);
      return `[${timeLabel}] ${speaker}: ${body}`;
    })
    .join('\n\n');
}

export function formatTranscriptSrt(utterances: ParsedUtterance[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i];
    const body = normalizeCueLines(u.text);
    if (!body) continue;
    const { startSec, endSec } = resolveCueRange(utterances, i);
    const speaker = normalizeSingleLine(u.speaker);
    const cueText = speaker ? `${speaker}: ${body}` : body;
    blocks.push(
      `${blocks.length + 1}\n${formatSubtitleTimestamp(startSec, ',')} --> ${formatSubtitleTimestamp(endSec, ',')}\n${cueText}`,
    );
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

export function formatTranscriptVtt(utterances: ParsedUtterance[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i];
    const body = normalizeCueLines(u.text);
    if (!body) continue;
    const { startSec, endSec } = resolveCueRange(utterances, i);
    const speaker = normalizeSingleLine(u.speaker);
    const rawCueText = speaker ? `${speaker}: ${body}` : body;
    blocks.push(
      `${formatSubtitleTimestamp(startSec, '.')} --> ${formatSubtitleTimestamp(endSec, '.')}\n${escapeVttCueText(rawCueText)}`,
    );
  }
  return blocks.length > 0 ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : 'WEBVTT\n';
}

export function formatTranscriptMarkdown(
  utterances: ParsedUtterance[],
  meta?: TranscriptExportMetadata,
): string {
  const title = normalizeSingleLine(meta?.title || '') || 'Transcript';
  const lines: string[] = [`# ${title}`];

  const metaLines: string[] = [];
  const host = normalizeSingleLine(meta?.hostHandle || '').replace(/^@+/, '');
  if (host) metaLines.push(`- **Host:** @${host}`);
  const recordedDate = normalizeSingleLine(meta?.recordedDate || '');
  if (recordedDate) metaLines.push(`- **Date:** ${recordedDate}`);
  const durationLabel = normalizeSingleLine(meta?.durationLabel || '');
  if (durationLabel) metaLines.push(`- **Duration:** ${durationLabel}`);
  const safeUrl = safeHttpsOrHttpUrl(meta?.sourceUrl);
  if (safeUrl) metaLines.push(`- **Source:** ${safeUrl}`);

  const seenSpeakers = new Set<string>();
  const speakerList: string[] = [];
  for (const u of utterances) {
    const body = (u.text || '').trim();
    if (!body) continue;
    const spk = normalizeSingleLine(u.speaker);
    if (spk && !seenSpeakers.has(spk.toLowerCase())) {
      seenSpeakers.add(spk.toLowerCase());
      speakerList.push(spk);
    }
  }
  if (speakerList.length > 0) {
    metaLines.push(`- **Speakers:** ${speakerList.join(', ')}`);
  }

  if (metaLines.length > 0) {
    lines.push('', ...metaLines);
  }

  const turnBlocks: string[] = [];
  for (const u of utterances) {
    const body = (u.text || '').replace(/\r\n?/g, '\n').trim();
    if (!body) continue;
    const start = u.startLabel || formatSeconds(Number.isFinite(u.startSec) ? u.startSec : 0);
    const timeRange = u.endLabel ? `${start} - ${u.endLabel}` : start;
    const speaker = normalizeSingleLine(u.speaker) || 'Speaker';
    turnBlocks.push(`**${speaker}** \`[${timeRange}]\`\n\n${body}`);
  }

  lines.push('', '---');
  if (turnBlocks.length > 0) {
    lines.push('', turnBlocks.join('\n\n'));
  }
  return `${lines.join('\n')}\n`;
}

export function buildTranscriptExportFile(
  format: TranscriptExportFormat,
  params: {
    episode: string;
    tag: string;
    published_at?: string;
    utterances: ParsedUtterance[];
    speakerMap?: Record<string, string>;
    speakerAssignments?: SpeakerAssignments;
    turnSpeakerAssignments?: SpeakerAssignments;
    metadata?: TranscriptMetadata;
    exportMeta?: TranscriptExportMetadata;
  },
): { content: string; mimeType: string; filename: string } {
  const baseName = sanitizeExportFilename(params.episode || params.tag);
  const meta: TranscriptExportMetadata = {
    title: params.exportMeta?.title ?? params.episode ?? params.tag,
    hostHandle: params.exportMeta?.hostHandle,
    recordedDate: params.exportMeta?.recordedDate,
    durationLabel: params.exportMeta?.durationLabel,
    sourceUrl: params.exportMeta?.sourceUrl,
  };

  switch (format) {
    case 'srt':
      return {
        content: formatTranscriptSrt(params.utterances),
        mimeType: 'application/x-subrip;charset=utf-8',
        filename: `${baseName}_transcript.srt`,
      };
    case 'vtt':
      return {
        content: formatTranscriptVtt(params.utterances),
        mimeType: 'text/vtt;charset=utf-8',
        filename: `${baseName}_transcript.vtt`,
      };
    case 'md':
      return {
        content: formatTranscriptMarkdown(params.utterances, meta),
        mimeType: 'text/markdown;charset=utf-8',
        filename: `${baseName}_transcript.md`,
      };
    case 'json': {
      const data = buildTranscriptExportPayload({
        episode: params.episode,
        tag: params.tag,
        published_at: params.published_at,
        utterances: params.utterances,
        speakerMap: params.speakerMap || {},
        speakerAssignments: params.speakerAssignments || {},
        turnSpeakerAssignments: params.turnSpeakerAssignments || {},
        metadata: params.metadata,
      });
      return {
        content: JSON.stringify(data, null, 2),
        mimeType: 'application/json;charset=utf-8',
        filename: `${baseName}_transcript.json`,
      };
    }
    case 'txt':
    default:
      return {
        content: formatTranscriptPlainText(params.utterances),
        mimeType: 'text/plain;charset=utf-8',
        filename: `${baseName}_transcript.txt`,
      };
  }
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
