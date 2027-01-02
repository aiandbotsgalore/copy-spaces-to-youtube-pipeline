import React, { useState, useCallback, useMemo, useEffect, useRef, useDeferredValue } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { createZipBlob, triggerBlobDownload } from '../utils/zipUtils';
import { useTranscriptLayout } from './transcript/useTranscriptLayout';
import type { TranscriptLayoutPreset } from './transcript/useTranscriptLayout';
import './transcript/ApprovedTranscript.css';
import {
  FileText, RefreshCw, AlertCircle, Search, ChevronDown, ChevronUp, ArrowUpDown, Loader,
  ExternalLink, Play, Pause, Volume2, Copy, Check, Download,
  SlidersHorizontal, ArrowDownCircle, Sparkles, Pencil, Users, X, RotateCcw,
  Save, CheckCircle2, Star, Plus, User, Clock,
  Globe, Radio, Layers, ArrowRight, ArrowDown, ArrowUp, Headphones, Scissors, Film, HardDriveDownload,
  Tag, Bot, PanelLeftOpen, PanelLeftClose, PanelRightOpen, Bookmark, BookOpen, Split
} from 'lucide-react';
import { Release, ReleaseAsset, EnhancedConfig } from '../types';
import { getReleases, fetchReleaseAssetText, dispatchWorkflow, updateReleaseTranscriptAssets, getReleaseParts, pickFullEpisodeMp3Asset, stableEpisodeNumericId, mergeReleasesWithSummaryIndex } from '../utils/github';
import { usePlayerControls, usePlayerTime, usePlayerTimeSelector, NowPlayingEpisode, StitchedAudioPart } from '../contexts/PlayerContext';
import { useCloudAuth } from '../contexts/AuthContext';
import {
  cloudSpaceToRelease,
  deleteCloudSpeaker,
  extractCloudSpaceIdFromRelease,
  fetchCloudSearchIndex,
  fetchCloudSpaceSummary,
  fetchCloudTranscriptText,
  formatChapterTimestamp,
  generateCloudSpaceSummary,
  listCloudSpaces,
  listCloudSpeakers,
  searchCloudTranscripts,
  triggerCloudTranscribe,
  updateCloudSpace,
  updateCloudTranscriptSpeakers,
  upsertCloudSpeaker,
  type CloudEpisodeSummary,
  type CloudUserSpeaker,
} from '../utils/cloudApi';
import {
  getEpisodeRecordedDate,
  getEpisodeDownloadedDate,
  sortReleasesByRecordedDate,
  sortReleasesByDateField,
  type EpisodeDateSortField,
} from '../utils/dates';
import type { SlicerTurnTarget } from './AudioSlicerModal';
import { CloudBestClipsCard } from './CloudBestClipsCard';
import { TranscriptSearchBar, type ArchiveHostSummary } from './transcript/TranscriptSearchBar';
import { TranscriptModals, QuickRenameTarget } from './transcript/TranscriptModals';
import { FixOverlapModal, type FixOverlapTarget, type MappedOverlapTurn } from './transcript/FixOverlapModal';
import { syncSavedEpisodeTranscript } from '../utils/overlapFixApi';
import { isPublicDemoMode } from '../utils/demoMode';
import { getEpisodeWorkProgress, hasAnyActiveEpisodeWork } from '../utils/episodeProgress';
import {
  getGlobalResultAirDate,
  sortGlobalSearchResults,
  type GlobalSearchSortMode,
} from '../utils/globalSearchSort';
import EpisodeProgressBar from './EpisodeProgressBar';
import { formatHostLabel, matchesHostQuery, resolveHostDisplayName } from '../utils/speakerDirectory';
import { makeTurnOverrideKey, resolveUtteranceSpeaker, RenameScope } from './transcript/turnOverrides';
import {
  getCssHighlightsRegistry,
  getErrorMessage,
  findActiveWordIndex,
  buildTranscriptExportPayload,
  buildTranscriptExportFile,
  formatTranscriptPlainText,
  buildClipMatcher,
  TRANSCRIPT_EXPORT_OPTIONS,
  type TranscriptExportFormat,
} from './transcript/transcriptHelpers';
import { TranscriptExportBar } from './transcript/TranscriptExportBar';
import { useMontage } from '../contexts/MontageContext';
import { useCopilot } from '../contexts/CopilotContext';
import { appDialog } from '../contexts/DialogContext';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { isAudioCached, cacheAudioFile, removeCachedAudio } from '../utils/audioCache';
import { toSliceableUrl, isSameOriginCloudMediaUrl } from '../utils/audioUrl';
import {
  formatSeconds,
  SPEAKER_COLOR_MAP,
  DEFAULT_SAVED_SPEAKERS,
  DYNAMIC_COLOR_ORDER,
  DIVERSE_EMOJIS,
  getAutoSpeakerColor,
  getAutoSpeakerEmoji,
  getSpeakerTheme,
  getUtteranceWords,
  fetchSummaryIndex,
  fetchSingleEpisodeTranscript,
  getEpisodeSegments,
  fetchSearchIndex,
  prefetchEpisodeTranscript,
  fetchEpisodeWordsSidecar,
  parseTranscriptPayload,
  isGenericSpeakerLabel,
  isAuxiliaryTranscriptFile,
  resolvePartForGlobalSec,
  computePartSliceBounds,
  EPISODE_SEGMENTS_CACHE,
  THEMATIC_CATEGORIES,
  MENTION_TARGETS,
} from '../utils/transcriptData';
import type {
  UtteranceWord,
  ParsedUtterance,
  ParsedTranscriptPayload,
  ReleaseAssetLike,
  EpisodeSummary,
  SearchIndexSegment,
  SearchIndexEpisode,
  GlobalSearchResult,
  WordTimingSource,
  SavedSpeaker,
  ThematicCategory,
  MentionTarget,
} from '../utils/transcriptData';
import { yieldToMain } from '../utils/yieldToMain';
import type { VoiceProfile, VoiceProfilesCatalog } from '../types';
import { collectConfirmedProfiles, mergeVoiceCatalog, readSpeakerAssignments, readVoiceCatalog,
  recordConfirmedProfiles, resolveSpeakerName } from '../utils/voiceProfiles';
import type { SpeakerAssignments } from '../utils/voiceProfiles';
import {
  SearchWorkerClient,
  parseGoogleQuery,
  evaluateTurnMatch,
  hasActiveQuery,
  renderTranscriptMatch,
  extractSpeakerPrefix,
  isNormalizedSpeakerMatch,
  renderTranscriptWithContextFocus,
} from '../utils/searchWorker';
import { CLOUD_SEARCH_API_URL, buildCloudSearchUrl, isLocalDevEnvironment } from '../utils/cloudSearch';

interface Props {
  config: EnhancedConfig;
  initialReleaseId?: number | string | null;
  initialStartSec?: number;
  initialPartNumber?: number;
  initialAutoplay?: boolean;
  initialJumpNonce?: number;
}

export {
  fetchSummaryIndex,
  fetchSingleEpisodeTranscript,
  getEpisodeSegments,
  fetchSearchIndex,
  DYNAMIC_COLOR_ORDER,
  DIVERSE_EMOJIS,
  getAutoSpeakerColor,
  getAutoSpeakerEmoji,
  getUtteranceWords,
};
export type {
  UtteranceWord,
  ParsedUtterance,
  SearchIndexSegment,
  SearchIndexEpisode,
  EpisodeSummary,
  GlobalSearchResult,
  WordTimingSource,
  SavedSpeaker,
};

import type { ExtractedClip } from '../types';
export type { ExtractedClip };

export type SearchEngineMode = 'hybrid' | 'rerank' | 'lexical' | 'vector';

export { THEMATIC_CATEGORIES, MENTION_TARGETS };
export type { ThematicCategory, MentionTarget };

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function isLikelyTranscriptAsset(asset: ReleaseAssetLike): boolean {
  const name = asset.name.toLowerCase();
  if (name.endsWith('.mp3') || name.endsWith('.m4a') || name.endsWith('.wav') || name.endsWith('.jpg') || name.endsWith('.png') || name.endsWith('.jpeg') || name.endsWith('.md')) {
    return false;
  }
  if (isAuxiliaryTranscriptFile(name)) {
    return false;
  }
  return /\.(json|txt)$/i.test(name);
}

function transcriptAssetScore(asset: ReleaseAssetLike, releaseTag?: string): number {
  const name = asset.name.toLowerCase();
  let score = 0;
  // JSON format is prioritized because it contains structured utterances and confidence scores
  if (/\.json$/i.test(name)) score += 50;
  if (/\.txt$/i.test(name)) score += 20;

  // Bonus for matching release tag or containing transcript keywords
  if (releaseTag && name.includes(releaseTag.toLowerCase())) score += 40;
  if (/transcript/.test(name)) score += 20;
  if (/diari[sz]/.test(name)) score += 20;
  if (/utterance|speaker/.test(name)) score += 10;
  return score;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pickTranscriptAsset(release: Release, partNum = 1): Release['assets'][number] | undefined {
  const textAssets = release.assets.filter(a => isLikelyTranscriptAsset(a));
  if (!textAssets.length) return undefined;

  if (partNum > 0) {
    const numRegex = new RegExp(`(?:[_-]|\\b)part\\s*${partNum}(?:[._-]|$)`, 'i');
    const partAssets = textAssets.filter(a => numRegex.test(a.name));
    if (partAssets.length > 0) {
      return [...partAssets].sort((a, b) => transcriptAssetScore(b, release.tag_name) - transcriptAssetScore(a, release.tag_name))[0];
    }
  }

  return [...textAssets].sort((a, b) => transcriptAssetScore(b, release.tag_name) - transcriptAssetScore(a, release.tag_name))[0];
}

function pickAudioMp3Asset(release?: Release | null): Release['assets'][number] | undefined {
  if (!release?.assets) return undefined;
  return pickFullEpisodeMp3Asset(release.assets) ?? release.assets.find(a => /\.(m4a|wav|aac)$/i.test(a.name));
}

const POPULAR_SEARCH_TOPICS = __PUBLIC_BUILD__
  ? ['Whisper', 'RSS', 'diarization', 'marathon', 'chapters', 'browser', 'audio']
  : [
      'aliens', 'Windex', 'bidet', 'Casper', 'psyop', 'Logan',
      'queen', 'conscious culprit', 'James Blunt', 'red panda',
      'masturbation', 'Spanish', 'crucible', 'Tunica'
    ];

function highlightMatch(text: string, query: string): React.ReactNode {
  return renderTranscriptMatch(text, query);
}

interface ServerSearchHit {
  releaseId?: number;
  releaseTag: string;
  episodeTitle?: string;
  hostHandle?: string;
  publishedAt?: string;
  audioUrl?: string;
  startSec: number;
  endSec: number | null;
  speaker: string;
  text: string;
  relevanceScore?: number;
  matchType?: string;
  relevantSpans?: Array<{ start: number; end: number; score: number; text?: string }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Playback Performance Sub-Components (isolated from high-frequency timeupdate)
// ─────────────────────────────────────────────────────────────────────────────

function findUtteranceIndexAtTime(utterances: ParsedUtterance[], effectiveTime: number): number {
  if (!utterances.length) return -1;
  let lo = 0;
  let hi = utterances.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (utterances[mid].startSec <= effectiveTime) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return -1;
  const u = utterances[candidate];
  const effectiveEnd = u.endSec ?? utterances[candidate + 1]?.startSec ?? Number.POSITIVE_INFINITY;
  return effectiveTime < effectiveEnd ? candidate : -1;
}

const LiveSyncDiagnostic: React.FC<{
  utterances: ParsedUtterance[];
  activeUtteranceIndex: number;
  timeOffsetSec: number;
}> = ({ utterances, activeUtteranceIndex, timeOffsetSec }) => {
  const { currentTime } = usePlayerTime();
  return (
    <div className="mt-3 flex items-center gap-4 text-[11px] font-mono text-emerald-400 bg-emerald-950/30 px-3 py-1.5 rounded border border-emerald-900/50">
      <span title="Current audio element time">Audio: {currentTime.toFixed(2)}s ({formatSeconds(currentTime)})</span>
      <span className="text-emerald-700">|</span>
      <span title="Currently highlighted segment">
        Active: {activeUtteranceIndex >= 0
          ? `[${utterances[activeUtteranceIndex].startSec.toFixed(2)} – ${utterances[activeUtteranceIndex].endSec?.toFixed(2) ?? '?'}]`
          : 'None'}
      </span>
      <span className="text-emerald-700">|</span>
      <span title="Global sync offset">Offset: {timeOffsetSec}s</span>
    </div>
  );
};

const EpisodeTransportTime: React.FC<{ isSelectedEpisode: boolean; episodeDuration: number }> = ({
  isSelectedEpisode,
  episodeDuration,
}) => {
  const { currentTime } = usePlayerTime();
  return (
    <time>{isSelectedEpisode ? formatSeconds(currentTime) : '00:00'} / {formatSeconds(episodeDuration)}</time>
  );
};

const ActiveUtteranceWordParagraph: React.FC<{
  utterance: ParsedUtterance;
  lazyWords?: UtteranceWord[];
  timeOffsetSec: number;
  audioSeekOffsetSec: number;
  search: string;
  onPlayWord: (startSec: number) => void;
}> = ({ utterance, lazyWords, timeOffsetSec, audioSeekOffsetSec, search, onPlayWord }) => {
  const words = useMemo(() => {
    const rawWords = utterance.words && utterance.words.length > 0 ? utterance.words : lazyWords;
    if (rawWords && rawWords.length > 0) {
      if (timeOffsetSec === 0) return rawWords;
      return rawWords.map(w => ({
        ...w,
        start: Math.max(0, w.start + timeOffsetSec),
        end: Math.max(0, w.end + timeOffsetSec),
      }));
    }
    return getUtteranceWords({
      text: utterance.text,
      startSec: utterance.startSec,
      endSec: utterance.endSec,
    });
  }, [utterance.words, utterance.text, utterance.startSec, utterance.endSec, lazyWords, timeOffsetSec]);
  const activeWordIndex = usePlayerTimeSelector((t) => {
    if (!words.length) return -1;
    const effectiveTime = t.currentTime - audioSeekOffsetSec;
    return findActiveWordIndex(words, utterance.startSec, effectiveTime);
  });

  const pRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const registry = getCssHighlightsRegistry();
    if (!registry || !pRef.current) return;
    if (activeWordIndex < 0) {
      registry.delete('active-word');
      return;
    }
    const wordEl = pRef.current.querySelector(`[data-word-idx="${activeWordIndex}"]`);
    const textNode = wordEl?.firstChild;
    if (textNode && textNode.nodeType === Node.TEXT_NODE) {
      try {
        const range = new Range();
        range.setStart(textNode, 0);
        range.setEnd(textNode, textNode.textContent?.length ?? 0);
        registry.set('active-word', new Highlight(range));
      } catch {
        registry.delete('active-word');
      }
    } else {
      registry.delete('active-word');
    }
    return () => {
      registry.delete('active-word');
    };
  }, [activeWordIndex, words]);

  const supportsHighlightApi = getCssHighlightsRegistry() !== null;

  return (
    <p ref={pRef} className="text-[15px] leading-relaxed transition-colors select-text text-slate-100">
      {words.map((w, wIdx) => {
        const isActiveWord = wIdx === activeWordIndex;
        const isPastWord = activeWordIndex >= 0 && wIdx < activeWordIndex;
        return (
          <React.Fragment key={wIdx}>
            <span
              data-word-idx={wIdx}
              onClick={(e) => {
                e.stopPropagation();
                onPlayWord(w.start);
              }}
              className={`cursor-pointer transition-all duration-75 rounded px-1 -mx-0.5 py-0.5 ${
                isActiveWord
                  ? (supportsHighlightApi
                      ? 'font-bold ring-1 ring-indigo-300/60 inline-block z-10'
                      : 'bg-indigo-500 text-white font-bold shadow-md ring-1 ring-indigo-300/60 scale-[1.03] inline-block z-10')
                  : isPastWord
                  ? 'text-slate-100 font-medium hover:text-white hover:bg-slate-800/60'
                  : 'text-slate-400 font-normal hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title={`Play from ${formatSeconds(w.start)}`}
            >
              {highlightMatch(w.word, search)}
            </span>
            {' '}
          </React.Fragment>
        );
      })}
    </p>
  );
};

const GlobalSearchLiveText: React.FC<{
  res: GlobalSearchResult;
  isTrackCandidate: boolean;
  isSlicePlaying: boolean;
  isPlaying: boolean;
  audioSeekOffsetSec: number;
  search: string;
  onSeekSlice: (sec: number) => void;
  onPlayResult: (res: GlobalSearchResult) => void;
}> = React.memo(({
  res,
  isTrackCandidate,
  isSlicePlaying,
  isPlaying,
  audioSeekOffsetSec,
  search,
  onSeekSlice,
  onPlayResult,
}) => {
  const segStart = res.segment.start;
  const segEnd = res.segment.end !== null && res.segment.end > segStart ? res.segment.end : segStart + 30;
  const words = useMemo(() => {
    if (!isTrackCandidate || !isPlaying) return [];
    return getUtteranceWords({
      text: res.segment.text,
      startSec: res.segment.start,
      endSec: res.segment.end,
      words: res.segment.words,
    });
  }, [isTrackCandidate, isPlaying, res.segment]);

  const activeWordIdx = usePlayerTimeSelector((t) => {
    if (!isTrackCandidate || !isPlaying || !words.length) return -2;
    const effectiveGlobal = t.currentTime - audioSeekOffsetSec;
    const inSeg = isSlicePlaying || (effectiveGlobal >= segStart && effectiveGlobal <= segEnd);
    if (!inSeg) return -2;
    const timeForWords = isSlicePlaying ? (segStart + t.currentTime) : effectiveGlobal;
    return findActiveWordIndex(words, segStart, timeForWords);
  });

  if (activeWordIdx === -2 || !words.length) {
    return (
      <p className="text-[14px] leading-relaxed text-slate-100 select-text">
        {renderTranscriptWithContextFocus(
          res.segment.text,
          res.segment.relevantSpans,
          search,
          'bg-amber-500/20 text-slate-100 rounded px-1 py-0.5 border-b border-amber-400/50'
        )}
      </p>
    );
  }

  return (
    <p className="text-[14px] leading-relaxed select-text text-slate-100">
      {words.map((w, wIdx) => {
        const isActiveWord = wIdx === activeWordIdx;
        const isPastWord = activeWordIdx >= 0 && wIdx < activeWordIdx;
        return (
          <React.Fragment key={wIdx}>
            <span
              onClick={(e) => {
                e.stopPropagation();
                if (isSlicePlaying) {
                  onSeekSlice(Math.max(0, w.start - res.segment.start));
                } else {
                  onPlayResult(res);
                }
              }}
              className={`cursor-pointer transition-all duration-75 rounded px-1 -mx-0.5 py-0.5 ${
                isActiveWord
                  ? 'bg-indigo-500 text-white font-bold shadow-md ring-1 ring-indigo-300/60 scale-[1.03] inline-block z-10'
                  : isPastWord
                  ? 'text-slate-100 font-medium hover:text-white hover:bg-slate-800/60'
                  : 'text-slate-400 font-normal hover:text-slate-200 hover:bg-slate-800/40'
              }`}
              title={`Play from ${formatSeconds(w.start)}`}
            >
              {highlightMatch(w.word, search)}
            </span>
            {' '}
          </React.Fragment>
        );
      })}
    </p>
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

const TranscriptPanel: React.FC<Props> = ({ config, initialReleaseId, initialStartSec, initialPartNumber, initialAutoplay, initialJumpNonce }) => {
  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const [releases, setReleases] = useState<Release[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(typeof initialReleaseId === 'number' ? initialReleaseId : null);
  const [transcript, setTranscript] = useState<{ payload: ParsedTranscriptPayload | null; releaseId: number | null }>({ payload: null, releaseId: null });
  const transcriptPayload = transcript.releaseId === selectedId ? transcript.payload : null;
  const hasLoadedTranscript = Boolean(transcriptPayload && transcriptPayload.utterances.length > 0);
  const [sidecarWords, setSidecarWords] = useState<{ releaseId: number | null; words: UtteranceWord[][] | null }>({ releaseId: null, words: null });
  const transcriptRequest = useRef(0);
  const sidebarPrefetchTimerRef = useRef<number | null>(null);
  const sidebarPrefetchAbortRef = useRef<AbortController | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState('');
  const [search, setSearch] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState('ALL');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const [exportDropdownOpen, setExportDropdownOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [rediarizing, setRediarizing] = useState(false);
  const [transcribeSuccess, setTranscribeSuccess] = useState('');
  const [timeOffsetSec, setTimeOffsetSec] = useState<number>(0);
  const [audioSeekOffsetSec, setAudioSeekOffsetSec] = useState<number>(0);

  const [searchScope, setSearchScope] = useState<'current' | 'all'>('current');
  const [globalIndex, setGlobalIndex] = useState<SearchIndexEpisode[] | null>(null);
  const [globalIndexLoading, setGlobalIndexLoading] = useState(false);
  const [globalIndexError, setGlobalIndexError] = useState('');
  const [summaryIndex, setSummaryIndex] = useState<EpisodeSummary[] | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [cloudSummary, setCloudSummary] = useState<CloudEpisodeSummary | null>(null);
  const [cloudSummaryAiConfigured, setCloudSummaryAiConfigured] = useState<boolean | null>(null);
  const [cloudSummaryGenerating, setCloudSummaryGenerating] = useState(false);
  const [cloudSummaryApplyingTitle, setCloudSummaryApplyingTitle] = useState(false);
  const [cloudSummaryError, setCloudSummaryError] = useState('');
  const [cloudSummaryOpen, setCloudSummaryOpen] = useState(false);
  const [cloudBestClipsOpen, setCloudBestClipsOpen] = useState(false);
  const searchWorkerRef = useRef<SearchWorkerClient | null>(null);
  const [workerSearchResults, setWorkerSearchResults] = useState<GlobalSearchResult[] | null>(null);
  const [workerSearching, setWorkerSearching] = useState(false);
  const [searchEngineMode, setSearchEngineMode] = useState<SearchEngineMode>('hybrid');
  const [serverSearchResults, setServerSearchResults] = useState<GlobalSearchResult[] | null>(null);
  const [serverSearching, setServerSearching] = useState<boolean>(false);
  const [searchFallbackNotice, setSearchFallbackNotice] = useState<string | null>(null);
  const [selectedGlobalTag, setSelectedGlobalTag] = useState<string>('ALL');
  const [selectedGlobalHost, setSelectedGlobalHost] = useState<string>('ALL');
  const [selectedGlobalSpeaker, setSelectedGlobalSpeaker] = useState<string>('ALL');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedMentionTarget, setSelectedMentionTarget] = useState<string>('ALL');
  const [slicerTarget, setSlicerTarget] = useState<SlicerTurnTarget | null>(null);
  const [isSlicerOpen, setIsSlicerOpen] = useState(false);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [isCurrentAudioCached, setIsCurrentAudioCached] = useState(false);
  const [isCachingCurrentAudio, setIsCachingCurrentAudio] = useState(false);
  const [currentAudioCachePct, setCurrentAudioCachePct] = useState(0);
  const [speakerZipLoading, setSpeakerZipLoading] = useState(false);
  const [speakerZipProgress, setSpeakerZipProgress] = useState<{
    current: number;
    total: number;
    currentTitle: string;
    percent: number;
  } | null>(null);
  const [speakerZipError, setSpeakerZipError] = useState<string | null>(null);
  const [speakerZipSuccess, setSpeakerZipSuccess] = useState<string | null>(null);

  // Extracted Audio Clips Archive state (Angela & featured speakers)
  const [extractedAudioClips, setExtractedAudioClips] = useState<ExtractedClip[]>([]);
  const [audioZipLoading, setAudioZipLoading] = useState(false);
  const [audioZipProgress, setAudioZipProgress] = useState<{
    current: number;
    total: number;
    currentTitle: string;
    percent: number;
  } | null>(null);
  const [audioZipError, setAudioZipError] = useState<string | null>(null);
  const [audioZipSuccess, setAudioZipSuccess] = useState<string | null>(null);
  const [activeResultsView, setActiveResultsView] = useState<'turns' | 'clips'>('turns');

  const [speakerEdits, setSpeakerEdits] = useState<{ releaseId: number | null; entries: SpeakerAssignments }>({ releaseId: null, entries: {} });
  const [turnSpeakerEdits, setTurnSpeakerEdits] = useState<{ releaseId: number | null; entries: SpeakerAssignments }>({ releaseId: null, entries: {} });
  const [voiceProfiles, setVoiceProfiles] = useState<Record<string, VoiceProfile>>(() => readVoiceCatalog()?.profiles ?? {});
  const speakerAssignments = useMemo(() => speakerEdits.releaseId === selectedId ? speakerEdits.entries : {}, [speakerEdits, selectedId]);
  const turnSpeakerAssignments = useMemo(() => turnSpeakerEdits.releaseId === selectedId ? turnSpeakerEdits.entries : {}, [turnSpeakerEdits, selectedId]);
  const speakerMap = useMemo(() => Object.fromEntries(Object.entries(speakerAssignments).map(([raw, assignment]) =>
    [raw, resolveSpeakerName(voiceProfiles, assignment.name, assignment.profileId)])), [speakerAssignments, voiceProfiles]);
  const [quickRenameTarget, setQuickRenameTarget] = useState<QuickRenameTarget | null>(null);

  const [savedSpeakers, setSavedSpeakers] = useState<SavedSpeaker[]>(() => {
    try {
      const stored = localStorage.getItem('spacepipe_saved_speakers');
      if (stored) {
        const parsed: SavedSpeaker[] = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const defaultMap = new Map(DEFAULT_SAVED_SPEAKERS.map(s => [s.name.toLowerCase(), s]));
          const upgraded: SavedSpeaker[] = parsed.map(s => {
            const cleanName = s.name.trim();
            const def = defaultMap.get(cleanName.toLowerCase());
            if (def) {
              return {
                ...s,
                color: def.color,
                avatarEmoji: def.avatarEmoji || s.avatarEmoji,
                role: def.role || s.role,
              };
            }
            const primaryHost = __PUBLIC_BUILD__ ? 'maya lin' : 'logan';
            if ((s.color === 'indigo' || !s.color || !SPEAKER_COLOR_MAP[s.color]) && cleanName.toLowerCase() !== primaryHost) {
              return {
                ...s,
                color: getAutoSpeakerColor(cleanName),
                avatarEmoji: (s.avatarEmoji === '🎙️' || !s.avatarEmoji) ? getAutoSpeakerEmoji(cleanName) : s.avatarEmoji,
              };
            }
            return s;
          });
          const existingNames = new Set(upgraded.map(s => s.name.toLowerCase()));
          const missingDefaults = DEFAULT_SAVED_SPEAKERS.filter(s => !existingNames.has(s.name.toLowerCase()));
          const fullList = [...upgraded, ...missingDefaults];
          try { localStorage.setItem('spacepipe_saved_speakers', JSON.stringify(fullList)); } catch {}
          return fullList;
        }
      }
    } catch {}
    try { localStorage.setItem('spacepipe_saved_speakers', JSON.stringify(DEFAULT_SAVED_SPEAKERS)); } catch {}
    return DEFAULT_SAVED_SPEAKERS;
  });
  const [showSavedSpeakersModal, setShowSavedSpeakersModal] = useState(false);
  const [cloudSavedSpeakers, setCloudSavedSpeakers] = useState<SavedSpeaker[]>([]);

  // Sync enrolled profiles and avatars from /voice_profiles.json
  useEffect(() => {
    const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
    const pathBase = typeof window !== 'undefined' ? window.location.pathname.replace(/\/[^/]*$/, '') : '';
    const urls = [
      `${base}/voice_profiles.json`,
      './voice_profiles.json',
      '/voice_profiles.json',
      pathBase ? `${pathBase}/voice_profiles.json` : '',
    ].filter(Boolean);

    const loadProfiles = async () => {
      for (const u of Array.from(new Set(urls))) {
        try {
          const res = await fetch(u);
          if (res.ok) {
            const data = await res.json();
            if (data?.profiles) return data;
          }
        } catch {}
      }
      return null;
    };

    loadProfiles()
      .then(data => {
        const local = readVoiceCatalog();
        const profiles = data?.profiles ? mergeVoiceCatalog(data as VoiceProfilesCatalog, local).profiles : local?.profiles;
        if (!profiles) return;
        setVoiceProfiles(profiles);
        setSavedSpeakers(prev => {
          const next = [...prev];
          for (const [id, profile] of Object.entries(profiles)) {
            const idx = next.findIndex(s => s.voiceProfileId === id || (!s.voiceProfileId &&
              (s.name.toLowerCase() === id.toLowerCase() || s.name.toLowerCase() === profile.name.toLowerCase())));
            const existing = idx >= 0 ? next[idx] : undefined;
            const speaker = {
              id,
              voiceProfileId: id,
              name: profile.name,
              avatarUrl: profile.avatar_url ?? existing?.avatarUrl,
              avatarEmoji: profile.avatar_emoji ?? existing?.avatarEmoji ?? getAutoSpeakerEmoji(profile.name),
              color: profile.color ?? existing?.color ?? getAutoSpeakerColor(profile.name),
              role: profile.role ?? existing?.role ?? 'Speaker',
            };
            if (idx >= 0) next[idx] = speaker;
            else next.push(speaker);
          }
          return next;
        });
      })
      .catch(() => {});
  }, []);

  const [savingGitHub, setSavingGitHub] = useState(false);
  const [saveGitHubSuccess, setSaveGitHubSuccess] = useState('');
  const [saveGitHubError, setSaveGitHubError] = useState('');
  const [overlapTarget, setOverlapTarget] = useState<FixOverlapTarget | null>(null);
  const [undoOverlap, setUndoOverlap] = useState<{ releaseId: number; previousPayload: ParsedTranscriptPayload; turnCountDiff: number } | null>(null);
  const [selectedPartNum, setSelectedPartNum] = useState<number>(1);
  const [sidebarDisplayLimit, setSidebarDisplayLimit] = useState<number>(50);
  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const { layout, update: updateLayout, toggleSection, applyPreset, reset: resetLayout } = useTranscriptLayout();
  const [episodeQuery, setEpisodeQuery] = useState('');
  const [episodeFilter, setEpisodeFilter] = useState<'all'|'ready'|'audio'>('all');
  const [episodeSortBy, setEpisodeSortBy] = useState<EpisodeDateSortField>(() => {
    try {
      const saved = localStorage.getItem('spacepipe:transcripts:sort-by:v1');
      return saved === 'downloaded' ? 'downloaded' : 'aired';
    } catch {
      return 'aired';
    }
  });
  const [episodeSortOrder, setEpisodeSortOrder] = useState<'desc' | 'asc'>(() => {
    try {
      const saved = localStorage.getItem('spacepipe:transcripts:sort-order:v1');
      return saved === 'asc' ? 'asc' : 'desc';
    } catch {
      return 'desc';
    }
  });
  useEffect(() => {
    try { localStorage.setItem('spacepipe:transcripts:sort-by:v1', episodeSortBy); } catch {}
  }, [episodeSortBy]);
  useEffect(() => {
    try { localStorage.setItem('spacepipe:transcripts:sort-order:v1', episodeSortOrder); } catch {}
  }, [episodeSortOrder]);
  const [sidebarDrawer, setSidebarDrawer] = useState<'none'|'hosts'|'speaker'>('none');
  const [selectedSidebarHost, setSelectedSidebarHost] = useState<string>('ALL');
  const [sidebarHostQuery, setSidebarHostQuery] = useState<string>('');
  const [selectedSidebarSpeaker, setSelectedSidebarSpeaker] = useState<string>('ALL');
  const [sidebarSpeakerQuery, setSidebarSpeakerQuery] = useState<string>('');
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const [speakersMenuOpen, setSpeakersMenuOpen] = useState(false);
  const [syncMenuOpen, setSyncMenuOpen] = useState(false);
  const layoutMenuRef = useRef<HTMLDivElement | null>(null);
  const speakersMenuRef = useRef<HTMLDivElement | null>(null);
  const syncMenuRef = useRef<HTMLDivElement | null>(null);
  const [customTags, setCustomTags] = useState<Record<string, string[]>>(() => {
    try { return JSON.parse(localStorage.getItem('spacepipe:transcripts:tags:v1') || '{}'); } catch { return {}; }
  });
  useEffect(() => { try { localStorage.setItem('spacepipe:transcripts:tags:v1', JSON.stringify(customTags)); } catch {} }, [customTags]);
  useEffect(() => {
    if (!exportDropdownOpen && !layoutMenuOpen && !speakersMenuOpen && !syncMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (exportDropdownOpen && exportMenuRef.current && !exportMenuRef.current.contains(target)) {
        setExportDropdownOpen(false);
      }
      if (layoutMenuOpen && layoutMenuRef.current && !layoutMenuRef.current.contains(target)) {
        setLayoutMenuOpen(false);
      }
      if (speakersMenuOpen && speakersMenuRef.current && !speakersMenuRef.current.contains(target)) {
        setSpeakersMenuOpen(false);
      }
      if (syncMenuOpen && syncMenuRef.current && !syncMenuRef.current.contains(target)) {
        setSyncMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [exportDropdownOpen, layoutMenuOpen, speakersMenuOpen, syncMenuOpen]);
  const startPanelResize = (panel: 'episode'|'inspector', e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = panel === 'episode' ? layout.episodeWidth : layout.inspectorWidth;
    const move = (event: PointerEvent) => {
      const delta = event.clientX - startX;
      updateLayout(panel === 'episode'
        ? { episodeWidth: Math.min(440, Math.max(220, startWidth + delta)) }
        : { inspectorWidth: Math.min(460, Math.max(240, startWidth - delta)) });
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('blur', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('blur', stop);
  };
  const onResizeKeyboard = (panel: 'episode'|'inspector', e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const dx = (e.key === 'ArrowRight' ? 1 : -1) * 20;
    updateLayout(panel === 'episode'
      ? { episodeWidth: Math.min(440, Math.max(220, layout.episodeWidth + dx)) }
      : { inspectorWidth: Math.min(460, Math.max(240, layout.inspectorWidth - dx)) });
  };

  const currentLoadedIdRef = useRef<number | null>(null);
  const transcriptionPollRef = useRef<number | null>(null);
  const lastAutoScrolledUtteranceRef = useRef<string | null>(null);
  const targetScrollSecRef = useRef<number | null>(null);
  const targetScrollRef = useRef<{ releaseId: number; tag?: string; sec: number } | null>(
    initialReleaseId != null && initialStartSec !== undefined
      ? { releaseId: typeof initialReleaseId === 'number' ? initialReleaseId : -1, tag: typeof initialReleaseId === 'string' ? initialReleaseId : undefined, sec: initialStartSec }
      : null,
  );

  const { play, seek, getTime, isPlaying, current, togglePlay } = usePlayerControls();
  const { addClip, auditionSoloClip } = useMontage();
  const copilot = useCopilot();

  const openQuickSlicer = (target: SlicerTurnTarget) => {
    setSlicerTarget(target);
    setIsSlicerOpen(true);
  };

  const handleAddTurnToMontage = (speaker: string, text: string, startSec: number, endSec: number | null, audioUrl?: string, title?: string, tag?: string) => {
    const cleanQuoteSlug = text
      .replace(/[^a-zA-Z0-9\s]/g, '')
      .trim()
      .split(/\s+/)
      .slice(0, 5)
      .join(' ');

    let cat: 'insult' | 'character' | 'abuse' | 'sexual' | 'criminal' | 'threat' | 'other' = __PUBLIC_BUILD__ ? 'other' : 'character';
    let sev = 7;
    if (!__PUBLIC_BUILD__) {
      const lower = text.toLowerCase();
      if (lower.includes('police') || lower.includes('cop') || lower.includes('ic3') || lower.includes('lawsuit') || lower.includes('court') || lower.includes('bankrupt')) {
        cat = lower.includes('lawsuit') || lower.includes('bankrupt') ? 'threat' : 'criminal';
        sev = 9;
      } else if (lower.includes('predator') || lower.includes('porn') || lower.includes('deepfake') || lower.includes('nude') || lower.includes('minor')) {
        cat = 'sexual';
        sev = 10;
      } else if (lower.includes('harem') || lower.includes('triangulat') || lower.includes('trauma') || lower.includes('manipulat')) {
        cat = 'abuse';
        sev = 8;
      } else if (lower.includes('dox') || lower.includes('address') || lower.includes('phone') || lower.includes('front door')) {
        cat = 'threat';
        sev = 9;
      }
    }

    const epDur = utterances[utterances.length - 1]?.endSec || 15939;
    addClip({
      title: `${speaker}: "${cleanQuoteSlug}…"`,
      quote: text,
      speaker,
      sourceTitle: title || selectedRelease?.name || 'Space Episode',
      sourceTag: tag || selectedRelease?.tag_name,
      audioUrl: audioUrl || mp3Asset?.browser_download_url,
      startSec,
      endSec: endSec !== null && endSec > startSec ? endSec : startSec + 12,
      category: cat,
      severity: sev,
      sourceDurationSec: epDur,
    });
  };


  const { cloudUser } = useCloudAuth();
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = Boolean(cloudUser) || !!(config.githubToken && owner && repo);
  const canFetchReleases = Boolean(cloudUser) || !!(owner && repo);

  const effectiveReleases = useMemo((): Release[] => {
    if (cloudUser) {
      return sortReleasesByDateField(releases, episodeSortBy, episodeSortOrder);
    }
    let list: Release[] = [];
    if (releases.length > 0 || (summaryIndex && summaryIndex.length > 0)) {
      const indexedTags = new Set((summaryIndex || []).map(ep => ep.release_tag));
      // Exclude empty/non-episode shell releases (no audio file and no transcript asset)
      const validLive = releases.filter(r =>
        Boolean(pickTranscriptAsset(r) || pickAudioMp3Asset(r) || indexedTags.has(r.tag_name))
      );
      // Merge live GitHub releases with full summaryIndex so episodes past REST's 1,000 cap never drop off
      list = mergeReleasesWithSummaryIndex(validLive, summaryIndex, owner, repo);
    } else if (globalIndex && globalIndex.length > 0) {
      list = globalIndex.map(ep => {
        const stableId = stableEpisodeNumericId(ep.release_id, ep.release_tag);
        return {
          id: stableId,
          tag_name: ep.release_tag,
          name: ep.title,
          body: ep.body || null,
          published_at: ep.published_at,
          html_url: '',
          assets: ep.audio_url ? (() => {
            const isM4a = ep.audio_url.toLowerCase().split('?')[0].endsWith('.m4a');
            return [{
              id: stableId,
              name: `${ep.release_tag}.${isM4a ? 'm4a' : 'mp3'}`,
              browser_download_url: ep.audio_url,
              size: 0,
              content_type: isM4a ? 'audio/mp4' : 'audio/mpeg',
            }];
          })() : [],
          draft: false,
          prerelease: false,
          episode_date: ep.episode_date ?? undefined,
        };
      });
    }
    return sortReleasesByDateField(list, episodeSortBy, episodeSortOrder);
  }, [cloudUser, releases, summaryIndex, globalIndex, owner, repo, episodeSortBy, episodeSortOrder]);

  const summaryIndexMap = useMemo(() => {
    const map = new Map<string | number, EpisodeSummary>();
    if (summaryIndex && summaryIndex.length > 0) {
      for (const ep of summaryIndex) {
        if (ep.release_tag) map.set(ep.release_tag, ep);
        if (ep.release_id !== undefined && ep.release_id !== null) map.set(ep.release_id, ep);
      }
    }
    return map;
  }, [summaryIndex]);

  const globalIndexMap = useMemo(() => {
    const map = new Map<string | number, SearchIndexEpisode>();
    if (globalIndex && globalIndex.length > 0) {
      for (const ep of globalIndex) {
        if (ep.release_tag) map.set(ep.release_tag, ep);
        if (ep.release_id !== undefined && ep.release_id !== null) map.set(ep.release_id, ep);
      }
    }
    return map;
  }, [globalIndex]);

  const transcriptAvailable = useCallback((r: Release) => {
    if (pickTranscriptAsset(r)) return true;
    const sumEp = summaryIndexMap.get(r.tag_name) ?? (r.id > 0 ? summaryIndexMap.get(r.id) : undefined);
    if (sumEp && sumEp.segment_count > 0) return true;
    const globEp = globalIndexMap.get(r.tag_name) ?? (r.id > 0 ? globalIndexMap.get(r.id) : undefined);
    return Boolean(globEp && globEp.segments && globEp.segments.length > 0);
  }, [summaryIndexMap, globalIndexMap]);
  const normalizeHostHandle = useCallback((raw?: string | null): string | null => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed || /^(null|undefined|unknown)$/i.test(trimmed) || trimmed.toLowerCase().startsWith('unknown')) {
      return null;
    }
    // Extract clean @handle if formatted like "LOGAN (@LoganBlack)" or "Display Name (@handle)"
    const parenAt = trimmed.match(/\(@([A-Za-z0-9_.\-]+)\)/);
    if (parenAt && parenAt[1]) return parenAt[1].trim();
    const inlineAt = trimmed.match(/@([A-Za-z0-9_.\-]+)/);
    if (inlineAt && inlineAt[1]) return inlineAt[1].trim();
    return trimmed.replace(/^@/, '').trim() || null;
  }, []);

  const getEpisodeHost = useCallback((release?: Release | null): string | null => {
    if (!release) return null;
    const sumMatch = summaryIndexMap.get(release.id) ?? summaryIndexMap.get(release.tag_name);
    const sumHost = normalizeHostHandle(sumMatch?.host_handle);
    if (sumHost) return sumHost;
    const body = release.body || "";
    const mMeta = body.match(/METADATA::HOST::@?([A-Za-z0-9_.\-]+)/);
    if (mMeta && mMeta[1]) {
      const h = normalizeHostHandle(mMeta[1]);
      if (h) return h;
    }
    const mHost = body.match(/-\s*\*\*Host:\*\*\s*@?([^\n\r]+)/i);
    if (mHost && mHost[1]) {
      const h = normalizeHostHandle(mHost[1]);
      if (h) return h;
    }
    const mSimple = body.match(/Host:\s*@?([A-Za-z0-9_.\-]+)/i);
    if (mSimple && mSimple[1]) {
      const h = normalizeHostHandle(mSimple[1]);
      if (h) return h;
    }
    const title = release.name || release.tag_name || "";
    const titleAt = title.match(/@([A-Za-z0-9_]{3,20})/);
    if (titleAt) return titleAt[1];
    if (!__PUBLIC_BUILD__) {
      if (/ufoshane/i.test(title)) return "TurtleOfTime12";
      if (/felony/i.test(title)) return "felonytalk";
      if (/streetHood/i.test(title)) return "RealCashpig";
      if (/angela/i.test(title) && /truth/i.test(title)) return "AngelaMaggard3";
    }
    return null;
  }, [summaryIndexMap, normalizeHostHandle]);

  const releaseByTagMap = useMemo(() => {
    const map = new Map<string, Release>();
    for (const r of effectiveReleases) {
      if (r.tag_name) map.set(r.tag_name, r);
    }
    return map;
  }, [effectiveReleases]);

  const getIndexEpisodeHost = useCallback((ep: { release_tag: string; host_handle?: string | null; title?: string }): string | null => {
    const direct = normalizeHostHandle(ep.host_handle);
    if (direct) return direct;
    const rel = releaseByTagMap.get(ep.release_tag);
    if (rel) return getEpisodeHost(rel);
    const sum = summaryIndexMap.get(ep.release_tag);
    return normalizeHostHandle(sum?.host_handle);
  }, [releaseByTagMap, getEpisodeHost, summaryIndexMap, normalizeHostHandle]);

  const sidebarHosts = useMemo(() => {
    const map = new Map<string, { handle: string; totalCount: number; readyCount: number }>();
    for (const r of effectiveReleases) {
      const host = getEpisodeHost(r);
      if (!host) continue;
      const key = host.toLowerCase();
      const existing = map.get(key);
      const isReady = transcriptAvailable(r);
      if (existing) {
        existing.totalCount += 1;
        if (isReady) existing.readyCount += 1;
      } else {
        map.set(key, { handle: host, totalCount: 1, readyCount: isReady ? 1 : 0 });
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      b.totalCount - a.totalCount || a.handle.localeCompare(b.handle, undefined, { sensitivity: 'base' })
    );
  }, [effectiveReleases, getEpisodeHost, transcriptAvailable]);

  const allArchiveHosts = useMemo((): ArchiveHostSummary[] => {
    const map = new Map<string, { handle: string; episodeCount: number; indexedTags: Set<string> }>();
    for (const h of sidebarHosts) {
      map.set(h.handle.toLowerCase(), {
        handle: h.handle,
        episodeCount: h.totalCount,
        indexedTags: new Set<string>(),
      });
    }
    const indexedList = summaryIndex || globalIndex || [];
    for (const ep of indexedList) {
      const host = getIndexEpisodeHost(ep);
      if (!host) continue;
      const key = host.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.indexedTags.add(ep.release_tag);
      } else {
        map.set(key, {
          handle: host,
          episodeCount: 1,
          indexedTags: new Set([ep.release_tag]),
        });
      }
    }
    return Array.from(map.values())
      .map(entry => ({
        handle: entry.handle,
        episodeCount: entry.episodeCount,
        indexedCount: entry.indexedTags.size || entry.episodeCount,
      }))
      .filter(h => h.indexedCount > 0)
      .sort((a, b) =>
        b.indexedCount - a.indexedCount || a.handle.localeCompare(b.handle, undefined, { sensitivity: 'base' })
      );
  }, [sidebarHosts, summaryIndex, globalIndex, getIndexEpisodeHost]);

  const selectedGlobalHostTags = useMemo((): Set<string> | null => {
    if (selectedGlobalHost === 'ALL') return null;
    const target = selectedGlobalHost.toLowerCase();
    const tags = new Set<string>();
    const indexedList = summaryIndex || globalIndex || [];
    for (const ep of indexedList) {
      const host = getIndexEpisodeHost(ep);
      if (host && host.toLowerCase() === target) {
        tags.add(ep.release_tag);
      }
    }
    for (const r of effectiveReleases) {
      const host = getEpisodeHost(r);
      if (host && host.toLowerCase() === target) {
        tags.add(r.tag_name);
      }
    }
    return tags;
  }, [selectedGlobalHost, summaryIndex, globalIndex, effectiveReleases, getIndexEpisodeHost, getEpisodeHost]);

  const filteredGlobalEpisodes = useMemo(() => {
    const base = summaryIndex || globalIndex || [];
    if (!selectedGlobalHostTags) return base;
    return base.filter(ep => selectedGlobalHostTags.has(ep.release_tag));
  }, [summaryIndex, globalIndex, selectedGlobalHostTags]);

  useEffect(() => {
    if (selectedGlobalTag !== 'ALL' && selectedGlobalHostTags && !selectedGlobalHostTags.has(selectedGlobalTag)) {
      setSelectedGlobalTag('ALL');
    }
  }, [selectedGlobalHostTags, selectedGlobalTag]);

  const sidebarSpeakers = useMemo(() => {
    const map = new Map<string, { name: string; episodeTags: Set<string> }>();
    const validReleaseTags = new Set(effectiveReleases.map(r => r.tag_name));
    const addSpeaker = (rawName: string | undefined | null, tag: string) => {
      if (!rawName || !validReleaseTags.has(tag)) return;
      const trimmed = rawName.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.episodeTags.add(tag);
      } else {
        map.set(key, { name: trimmed, episodeTags: new Set([tag]) });
      }
    };

    if (summaryIndex && summaryIndex.length > 0) {
      for (const ep of summaryIndex) {
        if (ep.speakers && Array.isArray(ep.speakers)) {
          for (const spk of ep.speakers) addSpeaker(spk, ep.release_tag);
        }
      }
    }
    if (globalIndex && globalIndex.length > 0) {
      for (const ep of globalIndex) {
        if (ep.segments && ep.segments.length > 0) {
          for (const seg of ep.segments) addSpeaker(seg.speaker, ep.release_tag);
        }
      }
    }

    return Array.from(map.values())
      .map(entry => ({ name: entry.name, episodeCount: entry.episodeTags.size }))
      .sort((a, b) => {
        const aGen = isGenericSpeakerLabel(a.name);
        const bGen = isGenericSpeakerLabel(b.name);
        if (aGen !== bGen) return aGen ? 1 : -1;
        return b.episodeCount - a.episodeCount || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
  }, [effectiveReleases, summaryIndex, globalIndex]);

  const releaseHasSpeaker = useCallback((r: Release, targetSpeaker: string): boolean => {
    const sumEp = summaryIndexMap.get(r.id) ?? summaryIndexMap.get(r.tag_name);
    if (sumEp?.speakers && sumEp.speakers.some(s => isNormalizedSpeakerMatch(s, targetSpeaker))) {
      return true;
    }
    const globEp = globalIndexMap.get(r.id) ?? globalIndexMap.get(r.tag_name);
    if (globEp?.segments && globEp.segments.some(seg => isNormalizedSpeakerMatch(seg.speaker, targetSpeaker))) {
      return true;
    }
    return false;
  }, [summaryIndexMap, globalIndexMap]);

  const readyCount = useMemo(() => effectiveReleases.filter(transcriptAvailable).length, [effectiveReleases, transcriptAvailable]);
  const shownEpisodes = useMemo(() => effectiveReleases.filter(r => {
    if (episodeFilter === 'ready' && !transcriptAvailable(r)) return false;
    if (episodeFilter === 'audio' && transcriptAvailable(r)) return false;
    if (selectedSidebarHost !== 'ALL') {
      const host = getEpisodeHost(r);
      if (!host || host.toLowerCase() !== selectedSidebarHost.toLowerCase()) return false;
    }
    if (selectedSidebarSpeaker !== 'ALL' && !releaseHasSpeaker(r, selectedSidebarSpeaker)) {
      return false;
    }
    const q = episodeQuery.toLowerCase().trim();
    if (!q) return true;
    const host = getEpisodeHost(r) || '';
    return [r.name || '', r.tag_name, host, `@${host}`].some(v => v.toLowerCase().includes(q)) || matchesHostQuery(host, q);
  }), [effectiveReleases, episodeFilter, selectedSidebarHost, selectedSidebarSpeaker, episodeQuery, getEpisodeHost, transcriptAvailable, releaseHasSpeaker]);
  const selectedRelease = useMemo(() => effectiveReleases.find(r => r.id === selectedId), [effectiveReleases, selectedId]);
  // Open an episode requested by tag, title, or id (e.g. from AI Copilot, Logan Timeline, or Investigative Radar)
  // and sync exact part pill, deep-link scroll timestamp, and optional audio playback.
  const resolveTargetRelease = useCallback((target: number | string | null | undefined) => {
    if (target == null) return null;
    if (typeof target === 'number') {
      return effectiveReleases.find(r => r.id === target) || null;
    }
    const raw = String(target).trim();
    if (!raw) return null;
    const exact = effectiveReleases.find(r => r.tag_name === raw);
    if (exact) return exact;
    const norm = (s: string) =>
      s
        .toLowerCase()
        .replace(/\(?\bpart\s*\d+\b\)?/gi, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    const key = norm(raw);
    if (!key) return null;
    const exactTitle = effectiveReleases.find(r => norm(r.name || '') === key);
    if (exactTitle) return exactTitle;
    if (key.length >= 6) {
      return (
        effectiveReleases.find(r => {
          const t = norm(r.name || '');
          return t.length >= 6 && (t.includes(key) || key.includes(t));
        }) || null
      );
    }
    return null;
  }, [effectiveReleases]);
  const lastHandledSelectKeyRef = useRef<string | null>(null);
  const lastHandledPartKeyRef = useRef<string | null>(null);
  const lastHandledJumpNonceRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (initialReleaseId == null) return;
    const jumpKey = `${initialJumpNonce ?? 0}:${String(initialReleaseId)}`;
    if (lastHandledSelectKeyRef.current === jumpKey) return;
    const match = resolveTargetRelease(initialReleaseId);
    if (!match && typeof initialReleaseId !== 'number') return;
    if (match) {
      lastHandledSelectKeyRef.current = jumpKey;
    }
    if (initialPartNumber && initialPartNumber >= 1) {
      setSelectedPartNum(initialPartNumber);
    }
    if (initialStartSec !== undefined) {
      targetScrollRef.current = {
        releaseId: match ? match.id : (typeof initialReleaseId === 'number' ? initialReleaseId : -1),
        tag: match ? match.tag_name : (typeof initialReleaseId === 'string' ? initialReleaseId : undefined),
        sec: initialStartSec,
      };
      targetScrollSecRef.current = initialStartSec;
    }
    if (match) {
      setSelectedId(match.id);
    } else if (typeof initialReleaseId === 'number') {
      setSelectedId(initialReleaseId);
    }
  }, [initialReleaseId, initialStartSec, initialPartNumber, initialJumpNonce, resolveTargetRelease]);

  const selectedHost = useMemo(() => getEpisodeHost(selectedRelease), [getEpisodeHost, selectedRelease]);
  const episodeParts = useMemo(() => selectedRelease ? getReleaseParts(selectedRelease) : [], [selectedRelease]);
  const activePart = useMemo(() => episodeParts.find(p => p.partNumber === selectedPartNum) || episodeParts[0] || null, [episodeParts, selectedPartNum]);
  const transcriptMetadata = transcriptPayload?.metadata ?? {};
  const mp3Asset = useMemo(() => activePart?.mp3Asset ?? pickFullEpisodeMp3Asset(selectedRelease?.assets), [activePart, selectedRelease]);
  const stitchedParts = useMemo((): StitchedAudioPart[] | undefined => {
    if (episodeParts.length <= 1) return undefined;
    const valid = episodeParts.filter(p => Boolean(p.mp3Asset?.browser_download_url));
    if (valid.length <= 1) return undefined;
    return valid.map(p => ({
      partNumber: p.partNumber,
      label: p.label,
      audioUrl: p.mp3Asset!.browser_download_url,
      startSec: p.partStartSec ?? 0,
      endSec: p.partEndSec ?? null,
      durationSec: p.durationSec,
    }));
  }, [episodeParts]);
  const isContinuousStitched = Boolean(stitchedParts && stitchedParts.length > 1);
  const isSelectedEpisodeInPlayer = Boolean(selectedRelease && current?.id === selectedRelease.id);

  // Once the target episode's parts are known, select the exact part pill (and seek/play if requested)
  useEffect(() => {
    if (initialReleaseId == null || !selectedRelease) return;
    const jumpKey = `${initialJumpNonce ?? 0}:${String(initialReleaseId)}`;
    if (lastHandledPartKeyRef.current === jumpKey) return;
    const matched = resolveTargetRelease(initialReleaseId);
    const isTarget = Boolean(matched && matched.id === selectedRelease.id);
    if (!isTarget || episodeParts.length === 0) return;

    lastHandledPartKeyRef.current = jumpKey;
    const targetPart =
      (initialPartNumber && episodeParts.find(p => p.partNumber === initialPartNumber)) ||
      (initialStartSec !== undefined ? resolvePartForGlobalSec(episodeParts, initialStartSec) : null);

    // If caller passed a partNumber + part-local startSec (e.g. Part 2 @ 1:04:32 = 3872s),
    // convert to global episode seconds so transcript scroll and stitched audio both align.
    const partOffset = targetPart?.partStartSec ?? 0;
    const effectiveGlobalSec =
      initialStartSec !== undefined &&
      targetPart &&
      partOffset > 0 &&
      initialStartSec < partOffset
        ? partOffset + initialStartSec
        : initialStartSec;

    if (targetPart && targetPart.partNumber !== selectedPartNum) {
      setSelectedPartNum(targetPart.partNumber);
    }
    if (effectiveGlobalSec !== undefined) {
      targetScrollRef.current = {
        releaseId: selectedRelease.id,
        tag: selectedRelease.tag_name,
        sec: effectiveGlobalSec,
      };
      targetScrollSecRef.current = effectiveGlobalSec;
    }
    if (
      initialJumpNonce !== lastHandledJumpNonceRef.current &&
      (initialAutoplay || (isSelectedEpisodeInPlayer && effectiveGlobalSec !== undefined))
    ) {
      lastHandledJumpNonceRef.current = initialJumpNonce;
      const targetMp3 = targetPart?.mp3Asset ?? mp3Asset;
      const seekSec = effectiveGlobalSec ?? partOffset;
      if (initialAutoplay && targetMp3) {
        const baseName = selectedRelease.name || selectedRelease.tag_name;
        play(
          {
            id: selectedRelease.id,
            baseTitle: baseName,
            title: targetPart ? `${baseName} (${targetPart.label})` : baseName,
            audioUrl: targetMp3.browser_download_url,
            parts: stitchedParts,
          },
          seekSec,
        );
      } else if (isSelectedEpisodeInPlayer) {
        seek(seekSec);
      }
    }
  }, [initialReleaseId, initialStartSec, initialPartNumber, initialAutoplay, initialJumpNonce, selectedRelease, episodeParts]);
  const isSelectedPartAudioActive = Boolean(
    selectedRelease &&
    current?.id === selectedRelease.id &&
    (isContinuousStitched || !mp3Asset?.browser_download_url || current?.audioUrl === mp3Asset.browser_download_url)
  );
  const playingPart = useMemo(() => {
    if (!selectedRelease || current?.id !== selectedRelease.id || !current?.audioUrl) return null;
    return episodeParts.find(p => p.mp3Asset?.browser_download_url === current.audioUrl) || null;
  }, [selectedRelease, current?.id, current?.audioUrl, episodeParts]);
  const isCurrentEpisodePlaying = isSelectedPartAudioActive && isPlaying;

  const resolveTurnAudioSlice = useCallback((globalStartSec: number, globalEndSec: number | null) => {
    const p = episodeParts.length > 1 ? resolvePartForGlobalSec(episodeParts, globalStartSec) : activePart;
    const url = p?.mp3Asset?.browser_download_url || mp3Asset?.browser_download_url || '';
    const partOffset = p?.partStartSec ?? 0;
    const localStart = Math.max(0, globalStartSec - partOffset);
    const localEnd = globalEndSec !== null && globalEndSec > globalStartSec
      ? Math.max(localStart + 0.5, globalEndSec - partOffset)
      : localStart + 12;
    return {
      audioUrl: url,
      startSec: localStart,
      endSec: localEnd,
      partDurationSec: p?.durationSec || 36000,
    };
  }, [episodeParts, activePart, mp3Asset]);

  useEffect(() => {
    const url = mp3Asset?.browser_download_url;
    if (url) {
      isAudioCached(url).then(setIsCurrentAudioCached);
    } else {
      setIsCurrentAudioCached(false);
    }
  }, [mp3Asset]);

  const handleToggleCacheCurrentAudio = async () => {
    const url = mp3Asset?.browser_download_url;
    if (!url) {
      appDialog.toast('No audio stream URL found for this episode.', 'warning');
      return;
    }

    if (isCurrentAudioCached) {
      await removeCachedAudio(url);
      setIsCurrentAudioCached(false);
    } else {
      setIsCachingCurrentAudio(true);
      setCurrentAudioCachePct(0);
      try {
        await cacheAudioFile(url, (p) => setCurrentAudioCachePct(p.percent));
        setIsCurrentAudioCached(true);
      } catch (err: unknown) {
        appDialog.toast(`Failed to cache audio: ${getErrorMessage(err, 'Stream error')}`, 'error');
      } finally {
        setIsCachingCurrentAudio(false);
      }
    }
  };


  const activeCloudUserId = cloudUser?.id ?? null;
  const selectedCloudSpaceId = useMemo(
    () => (activeCloudUserId && selectedRelease ? extractCloudSpaceIdFromRelease(selectedRelease) : null),
    [activeCloudUserId, selectedRelease],
  );

  useEffect(() => {
    setCloudSummary(null);
    setCloudSummaryError('');
    setCloudSummaryOpen(false);
    setCloudBestClipsOpen(false);
    if (!selectedCloudSpaceId) {
      setCloudSummaryAiConfigured(null);
      return;
    }
    let cancelled = false;
    void fetchCloudSpaceSummary(selectedCloudSpaceId)
      .then(res => {
        if (cancelled) return;
        setCloudSummaryAiConfigured(res.aiConfigured);
        setCloudSummary(res.summary);
      })
      .catch(() => {
        if (!cancelled) setCloudSummaryAiConfigured(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCloudSpaceId]);

  const handleGenerateCloudSummary = useCallback(async (force = false) => {
    if (!selectedCloudSpaceId) return;
    setCloudSummaryGenerating(true);
    setCloudSummaryError('');
    setCloudSummaryOpen(true);
    try {
      const res = await generateCloudSpaceSummary(selectedCloudSpaceId, { force });
      setCloudSummary(res.summary);
    } catch (err) {
      setCloudSummaryError((err as Error).message || 'Could not generate summary right now.');
    } finally {
      setCloudSummaryGenerating(false);
    }
  }, [selectedCloudSpaceId]);

  const handleApplyCloudSuggestedTitle = useCallback(async (suggestedTitle: string) => {
    if (!selectedCloudSpaceId || !selectedRelease) return;
    const trimmed = suggestedTitle.trim();
    if (!trimmed) return;
    setCloudSummaryApplyingTitle(true);
    setCloudSummaryError('');
    try {
      await updateCloudSpace(selectedCloudSpaceId, { title: trimmed });
      setReleases(prev => prev.map(r => (r.id === selectedRelease.id ? { ...r, name: trimmed } : r)));
      setSaveGitHubSuccess('Episode title updated.');
      window.setTimeout(() => setSaveGitHubSuccess(''), 3000);
    } catch (err) {
      setCloudSummaryError((err as Error).message || 'Could not update title.');
    } finally {
      setCloudSummaryApplyingTitle(false);
    }
  }, [selectedCloudSpaceId, selectedRelease]);
  const effectiveSavedSpeakers = activeCloudUserId ? cloudSavedSpeakers : savedSpeakers;
  const suggestedHostSpeakers = useMemo(() => {
    if (!activeCloudUserId || !selectedHost) return [];
    return cloudSavedSpeakers.filter(s => s.hostMatch);
  }, [activeCloudUserId, selectedHost, cloudSavedSpeakers]);

  const toSavedSpeaker = useCallback((s: CloudUserSpeaker): SavedSpeaker => ({
    id: s.id,
    name: s.name,
    role: s.role || 'Speaker',
    color: s.color || getAutoSpeakerColor(s.name),
    avatarEmoji: s.avatarEmoji || getAutoSpeakerEmoji(s.name),
    hostHandles: s.hostHandles,
    useCount: s.useCount,
    hostMatch: s.hostMatch,
  }), []);

  useEffect(() => {
    if (!activeCloudUserId) {
      setCloudSavedSpeakers([]);
      return;
    }
    let cancelled = false;
    void listCloudSpeakers(selectedHost || undefined)
      .then(items => {
        if (!cancelled) {
          setCloudSavedSpeakers(items.map(toSavedSpeaker));
        }
      })
      .catch(() => {
        /* keep previous in-memory list on transient offline blip */
      });
    return () => {
      cancelled = true;
    };
  }, [activeCloudUserId, selectedHost, toSavedSpeaker]);

  const mergeCloudSavedSpeaker = useCallback((saved: CloudUserSpeaker | null | undefined, hostHint?: string) => {
    if (!saved) return;
    const normHost = (hostHint || '').trim().replace(/^@+/, '').toLowerCase();
    const mapped = toSavedSpeaker({
      ...saved,
      hostMatch: Boolean(
        saved.hostMatch ||
          (normHost &&
            ((saved.hostHandles || []).includes(normHost) || saved.name.trim().toLowerCase() === normHost))
      ),
    });
    setCloudSavedSpeakers(prev => {
      const idx = prev.findIndex(s => s.id === mapped.id || s.name.toLowerCase() === mapped.name.toLowerCase());
      const next = idx >= 0 ? [...prev] : [mapped, ...prev];
      if (idx >= 0) next[idx] = mapped;
      next.sort((a, b) => {
        if (Boolean(a.hostMatch) !== Boolean(b.hostMatch)) return a.hostMatch ? -1 : 1;
        const countDiff = (b.useCount ?? 1) - (a.useCount ?? 1);
        if (countDiff !== 0) return countDiff;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      });
      return next;
    });
  }, [toSavedSpeaker]);

  const addOrUpdatePermanentSpeaker = (speaker: SavedSpeaker) => {
    if (activeCloudUserId) {
      const trimmed = speaker.name.trim();
      if (!trimmed) return;
      void upsertCloudSpeaker({
        name: trimmed,
        role: speaker.role,
        color: speaker.color,
        avatarEmoji: speaker.avatarEmoji,
        hostHandle: selectedHost || undefined,
      })
        .then(saved => {
          mergeCloudSavedSpeaker(saved, selectedHost || undefined);
          appDialog.toast(`Saved "${saved.name}" to your speaker list.`, 'success');
        })
        .catch(err => {
          appDialog.toast(`Could not save speaker: ${getErrorMessage(err, 'Request failed')}`, 'error');
        });
      return;
    }
    setSavedSpeakers(prev => {
      const existing = prev.findIndex(s => s.name.toLowerCase() === speaker.name.toLowerCase());
      const updated = existing >= 0 ? [...prev] : [...prev, speaker];
      if (existing >= 0) updated[existing] = speaker;
      try { localStorage.setItem('spacepipe_saved_speakers', JSON.stringify(updated)); } catch {}
      return updated;
    });
  };

  const deletePermanentSpeaker = (idOrName: string) => {
    if (activeCloudUserId) {
      const prev = cloudSavedSpeakers;
      setCloudSavedSpeakers(cur => cur.filter(s => s.id !== idOrName && s.name.toLowerCase() !== idOrName.toLowerCase()));
      void deleteCloudSpeaker(idOrName)
        .then(() => {
          appDialog.toast('Removed saved speaker.', 'info');
        })
        .catch(err => {
          setCloudSavedSpeakers(prev);
          appDialog.toast(`Could not remove speaker: ${getErrorMessage(err, 'Request failed')}`, 'error');
        });
      return;
    }
    setSavedSpeakers(prev => {
      const updated = prev.filter(s => s.id !== idOrName && s.name.toLowerCase() !== idOrName.toLowerCase());
      try { localStorage.setItem('spacepipe_saved_speakers', JSON.stringify(updated)); } catch {}
      return updated;
    });
  };

  const quickSaveToPermanent = (name: string, emoji?: string, color?: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const def = DEFAULT_SAVED_SPEAKERS.find(s => s.name.toLowerCase() === trimmed.toLowerCase());
    const finalColor = color || def?.color || getAutoSpeakerColor(trimmed);
    const finalEmoji = emoji || def?.avatarEmoji || getAutoSpeakerEmoji(trimmed);
    addOrUpdatePermanentSpeaker({
      id: trimmed.toLowerCase().replace(/\s+/g, '-'),
      name: trimmed,
      avatarEmoji: finalEmoji,
      color: finalColor,
      role: def?.role || 'Speaker'
    });
  };

  const summaryAttemptedKeyRef = useRef<string | null>(null);
  const globalIndexAttemptedKeyRef = useRef<string | null>(null);
  const repoIndexKey = activeCloudUserId ? `cloud:${activeCloudUserId}` : `${owner}/${repo}`;

  const prevCloudUserIdRef = useRef<string | null>(activeCloudUserId);
  useEffect(() => {
    if (prevCloudUserIdRef.current !== activeCloudUserId) {
      prevCloudUserIdRef.current = activeCloudUserId;
      summaryAttemptedKeyRef.current = null;
      globalIndexAttemptedKeyRef.current = null;
      setSummaryIndex(null);
      setGlobalIndex(null);
      setGlobalIndexError('');
      setServerSearchResults(null);
      setSearchFallbackNotice(null);
      setWorkerSearchResults(null);
      setCloudSavedSpeakers([]);
      setSpeakerEdits({ releaseId: null, entries: {} });
      setTurnSpeakerEdits({ releaseId: null, entries: {} });
    }
  }, [activeCloudUserId]);

  const loadGlobalIndex = useCallback(async (force = false) => {
    if (globalIndexLoading) return;
    if (!force && (globalIndex || globalIndexAttemptedKeyRef.current === repoIndexKey)) return;
    globalIndexAttemptedKeyRef.current = repoIndexKey;
    setGlobalIndexLoading(true);
    setGlobalIndexError('');
    try {
      if (activeCloudUserId) {
        const res = await fetchCloudSearchIndex();
        const mapped: SearchIndexEpisode[] = (res.summaries || []).map(ep => ({
          release_id: ep.release_id,
          release_tag: ep.release_tag,
          title: ep.title,
          published_at: ep.published_at,
          audio_url: ep.audio_url,
          segment_count: ep.segment_count,
          segments: [],
        }));
        setSummaryIndex(res.summaries || []);
        setGlobalIndex(mapped);
        if (res.partial) {
          setSearchFallbackNotice(
            `Showing your ${res.scannedSpaces ?? 40} most recent transcribed Spaces (${res.totalSpaces ?? 'more'} total). Filter by host or episode to search older ones.`
          );
        }
      } else {
        const data = await fetchSearchIndex(owner, repo);
        setGlobalIndex(data);
      }
    } catch (e) {
      setGlobalIndexError((e as Error).message);
    } finally {
      setGlobalIndexLoading(false);
    }
  }, [activeCloudUserId, globalIndex, globalIndexLoading, owner, repo, repoIndexKey]);

  const loadSegmentsForEpisodes = useCallback(async (tags: string[]) => {
    if (activeCloudUserId) return;
    const limitedTags = tags.slice(0, 5);
    const needed = limitedTags.filter(tag => !EPISODE_SEGMENTS_CACHE.has(tag));
    if (needed.length > 0) {
      setGlobalIndexLoading(true);
      try {
        for (const tag of needed) {
          await getEpisodeSegments(tag, owner, repo);
        }
      } finally {
        setGlobalIndexLoading(false);
      }
    }
    setGlobalIndex(prev => {
      if (!prev) return prev;
      return prev.map(ep => {
        if (limitedTags.includes(ep.release_tag) && (!ep.segments || ep.segments.length === 0)) {
          return { ...ep, segments: EPISODE_SEGMENTS_CACHE.get(ep.release_tag) || [] };
        }
        return ep;
      });
    });
  }, [activeCloudUserId, owner, repo]);

  const loadSummaryIndex = useCallback(async (force = false) => {
    if (summaryLoading) return;
    if (!force && (summaryIndex || summaryAttemptedKeyRef.current === repoIndexKey)) return;
    summaryAttemptedKeyRef.current = repoIndexKey;
    setSummaryLoading(true);
    try {
      if (activeCloudUserId) {
        const res = await fetchCloudSearchIndex();
        setSummaryIndex(res.summaries || []);
        setGlobalIndex(
          (res.summaries || []).map(ep => ({
            release_id: ep.release_id,
            release_tag: ep.release_tag,
            title: ep.title,
            published_at: ep.published_at,
            audio_url: ep.audio_url,
            segment_count: ep.segment_count,
            segments: [],
          }))
        );
        globalIndexAttemptedKeyRef.current = repoIndexKey;
      } else {
        const data = await fetchSummaryIndex(owner, repo);
        setSummaryIndex(data);
      }
    } catch (e) {
      console.warn('Failed to load summary index, will fallback to global index if needed:', e);
      if (!activeCloudUserId && !releases.length) {
        void loadGlobalIndex(force);
      }
    } finally {
      setSummaryLoading(false);
    }
  }, [activeCloudUserId, summaryIndex, summaryLoading, owner, repo, repoIndexKey, releases.length, loadGlobalIndex]);

  useEffect(() => {
    if (summaryAttemptedKeyRef.current === repoIndexKey) return;
    void loadSummaryIndex(false);
  }, [repoIndexKey, loadSummaryIndex]);

  useEffect(() => {
    if (searchScope === 'all' && !globalIndex && !globalIndexLoading && globalIndexAttemptedKeyRef.current !== repoIndexKey) {
      void loadGlobalIndex(false);
    }
  }, [searchScope, globalIndex, globalIndexLoading, repoIndexKey, loadGlobalIndex]);

  useEffect(() => {
    if (!selectedId) return;
    const isCloudSpace = Boolean(activeCloudUserId && selectedRelease && extractCloudSpaceIdFromRelease(selectedRelease));
    if (isCloudSpace) {
      // Cloud transcripts store speaker names directly in private R2 JSON; never leak shared localStorage edits across accounts.
      setSpeakerEdits({ releaseId: selectedId, entries: {} });
      setTurnSpeakerEdits({ releaseId: selectedId, entries: {} });
      return;
    }
    let entries: SpeakerAssignments = {};
    let turnEntries: SpeakerAssignments = {};
    try {
      const primary = localStorage.getItem(`spk_names_${selectedId}`);
      const secondary = selectedRelease?.tag_name ? localStorage.getItem(`spk_names_${selectedRelease.tag_name}`) : null;
      entries = readSpeakerAssignments(primary ?? secondary);
      const turnPrimary = localStorage.getItem(`spk_turn_names_${selectedId}`);
      const turnSecondary = selectedRelease?.tag_name ? localStorage.getItem(`spk_turn_names_${selectedRelease.tag_name}`) : null;
      turnEntries = readSpeakerAssignments(turnPrimary ?? turnSecondary);
    } catch { /* browser storage unavailable */ }
    setSpeakerEdits({ releaseId: selectedId, entries });
    setTurnSpeakerEdits({ releaseId: selectedId, entries: turnEntries });
  }, [activeCloudUserId, selectedId, selectedRelease]);

  const invalidateCloudSearchCache = () => {
    summaryAttemptedKeyRef.current = null;
    globalIndexAttemptedKeyRef.current = null;
    setSummaryIndex(null);
    setGlobalIndex(null);
    setServerSearchResults(null);
  };

  const applyCloudTranscriptPatchLocal = (
    payload: {
      action: 'relabel' | 'undo' | 'reset_all';
      rawSpeaker?: string;
      resolvedName?: string;
      scope?: 'cluster' | 'segment';
      startSec?: number;
      endSec?: number;
    },
    releaseId: number,
    serverSpeakerNames?: Record<string, string>
  ) => {
    setTranscript(prev => {
      if (prev.releaseId !== releaseId || !prev.payload) return prev;
      const prevNames = { ...(prev.payload.metadata.speakerNames || {}) };
      const nextNames = serverSpeakerNames ? { ...serverSpeakerNames } : prevNames;
      let nextUtterances = prev.payload.utterances;

      if (payload.action === 'reset_all') {
        nextUtterances = prev.payload.utterances.map(u => ({
          ...u,
          speaker: u.rawSpeaker,
          speakerOverride: undefined,
        }));
      } else if (payload.scope === 'segment' && typeof payload.startSec === 'number') {
        const startSec = payload.startSec;
        const endSec = typeof payload.endSec === 'number' && Number.isFinite(payload.endSec) ? payload.endSec : null;
        nextUtterances = prev.payload.utterances.map(u => {
          const startClose = Math.abs(u.rawStartSec - startSec) <= 0.15;
          const endClose = endSec === null || Math.abs((u.rawEndSec ?? u.rawStartSec) - endSec) <= 0.25;
          if (!startClose || !endClose) return u;
          if (payload.action === 'relabel' && payload.resolvedName) {
            return { ...u, speaker: payload.resolvedName, speakerOverride: true };
          }
          return { ...u, speaker: nextNames[u.rawSpeaker] || u.rawSpeaker, speakerOverride: undefined };
        });
      } else if (payload.rawSpeaker) {
        const rawSpeaker = payload.rawSpeaker;
        if (!serverSpeakerNames) {
          if (payload.action === 'relabel' && payload.resolvedName) nextNames[rawSpeaker] = payload.resolvedName;
          else delete nextNames[rawSpeaker];
        }
        nextUtterances = prev.payload.utterances.map(u => {
          if (u.speakerOverride) return u;
          if (u.rawSpeaker !== rawSpeaker && u.speaker !== rawSpeaker) return u;
          return {
            ...u,
            speaker: payload.action === 'relabel' && payload.resolvedName ? payload.resolvedName : u.rawSpeaker,
          };
        });
      }

      return {
        releaseId: prev.releaseId,
        payload: {
          ...prev.payload,
          utterances: nextUtterances,
          metadata: {
            ...prev.payload.metadata,
            speakerNames: Object.keys(nextNames).length > 0 ? nextNames : undefined,
          },
        },
      };
    });
  };

  const persistSpeakerOverrideToDisk = (
    payload: {
      action: 'relabel' | 'undo';
      rawSpeaker: string;
      resolvedName?: string;
      color?: string;
      avatarEmoji?: string;
      role?: string;
      scope: 'cluster' | 'segment';
      startSec?: number;
      endSec?: number;
    },
    onCloudRollback?: () => void
  ) => {
    const cloudSpaceId = activeCloudUserId && selectedRelease ? extractCloudSpaceIdFromRelease(selectedRelease) : null;
    if (cloudSpaceId && selectedId && payload.rawSpeaker) {
      const targetReleaseId = selectedId;
      const hostHint = selectedHost || undefined;
      void updateCloudTranscriptSpeakers(cloudSpaceId, {
        ...payload,
        rememberSpeaker: true,
      })
        .then(res => {
          applyCloudTranscriptPatchLocal(payload, targetReleaseId, res.speakerNames);
          setSpeakerEdits(prev => {
            if (prev.releaseId !== targetReleaseId) return prev;
            const next = { ...prev.entries };
            if (payload.scope === 'cluster') delete next[payload.rawSpeaker];
            return { releaseId: prev.releaseId, entries: next };
          });
          if (payload.scope === 'segment' && typeof payload.startSec === 'number') {
            const turnKey = makeTurnOverrideKey(payload.startSec, payload.endSec ?? null, payload.rawSpeaker);
            setTurnSpeakerEdits(prev => {
              if (prev.releaseId !== targetReleaseId) return prev;
              const next = { ...prev.entries };
              delete next[turnKey];
              return { releaseId: prev.releaseId, entries: next };
            });
          }
          if (res.savedSpeaker) {
            mergeCloudSavedSpeaker(res.savedSpeaker, hostHint);
          }
          invalidateCloudSearchCache();
          appDialog.toast(
            payload.action === 'undo' ? 'Speaker reset saved to cloud.' : 'Speaker name saved to cloud.',
            'success'
          );
        })
        .catch(err => {
          onCloudRollback?.();
          appDialog.toast(`Could not save speaker rename: ${getErrorMessage(err, 'Network error')}`, 'error');
        });
      return;
    }
    const epTag = selectedRelease?.tag_name || (typeof selectedId === 'string' ? selectedId : '');
    if (!epTag || !payload.rawSpeaker) return;
    const endpoint = payload.action === 'undo' ? '/api/speakers/undo' : '/api/speakers/relabel';
    void fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        episodeId: epTag,
        rawSpeaker: payload.rawSpeaker,
        ...(payload.resolvedName ? { resolvedName: payload.resolvedName } : {}),
        scope: payload.scope,
        ...(typeof payload.startSec === 'number' && Number.isFinite(payload.startSec) ? { startSec: payload.startSec } : {}),
        ...(typeof payload.endSec === 'number' && Number.isFinite(payload.endSec) ? { endSec: payload.endSec } : {}),
      }),
    }).catch(() => { /* static hosting or offline: localStorage fallback still applies */ });
  };

  const saveSpeakerRename = (
    rawSpeaker: string,
    newName: string,
    profileId?: string,
    themeMeta?: { color?: string; avatarEmoji?: string; role?: string }
  ) => {
    const name = newName.trim();
    if (!selectedId) return;
    const cloudSpaceId = activeCloudUserId && selectedRelease ? extractCloudSpaceIdFromRelease(selectedRelease) : null;
    const prevEntries = speakerAssignments;
    const next = { ...speakerAssignments };
    if (name && (name !== rawSpeaker || profileId)) next[rawSpeaker] = profileId ? { name, profileId } : { name };
    else delete next[rawSpeaker];
    setSpeakerEdits({ releaseId: selectedId, entries: next });
    if (!cloudSpaceId) {
      try {
        const data = JSON.stringify(next);
        localStorage.setItem(`spk_names_${selectedId}`, data);
        if (selectedRelease?.tag_name) localStorage.setItem(`spk_names_${selectedRelease.tag_name}`, data);
      } catch { /* the edit is still available for this session */ }
    }
    const targetReleaseId = selectedId;
    persistSpeakerOverrideToDisk(
      name && name !== rawSpeaker
        ? {
            action: 'relabel',
            rawSpeaker,
            resolvedName: name,
            scope: 'cluster',
            ...(themeMeta?.color ? { color: themeMeta.color } : {}),
            ...(themeMeta?.avatarEmoji ? { avatarEmoji: themeMeta.avatarEmoji } : {}),
            ...(themeMeta?.role ? { role: themeMeta.role } : {}),
          }
        : { action: 'undo', rawSpeaker, scope: 'cluster' },
      cloudSpaceId
        ? () => setSpeakerEdits({ releaseId: targetReleaseId, entries: prevEntries })
        : undefined
    );
  };

  const saveTurnSpeakerRename = (
    turnKey: string,
    newName: string,
    profileId?: string,
    themeMeta?: { color?: string; avatarEmoji?: string; role?: string }
  ) => {
    const name = newName.trim();
    if (!selectedId || !turnKey) return;
    const cloudSpaceId = activeCloudUserId && selectedRelease ? extractCloudSpaceIdFromRelease(selectedRelease) : null;
    const prevEntries = turnSpeakerAssignments;
    const next = { ...turnSpeakerAssignments };
    if (name) next[turnKey] = profileId ? { name, profileId } : { name };
    else delete next[turnKey];
    setTurnSpeakerEdits({ releaseId: selectedId, entries: next });
    if (!cloudSpaceId) {
      try {
        if (Object.keys(next).length > 0) {
          const data = JSON.stringify(next);
          localStorage.setItem(`spk_turn_names_${selectedId}`, data);
          if (selectedRelease?.tag_name) localStorage.setItem(`spk_turn_names_${selectedRelease.tag_name}`, data);
        } else {
          localStorage.removeItem(`spk_turn_names_${selectedId}`);
          if (selectedRelease?.tag_name) localStorage.removeItem(`spk_turn_names_${selectedRelease.tag_name}`);
        }
      } catch { /* the edit is still available for this session */ }
    }
    // turnKey format: "<start>_<end>_<rawSpeaker>"
    const parts = turnKey.split('_');
    if (parts.length >= 3) {
      const startSec = Number.parseFloat(parts[0]);
      const endSec = parts[1] ? Number.parseFloat(parts[1]) : undefined;
      const rawSpeaker = parts.slice(2).join('_');
      const targetReleaseId = selectedId;
      if (rawSpeaker && Number.isFinite(startSec)) {
        persistSpeakerOverrideToDisk(
          name
            ? {
                action: 'relabel',
                rawSpeaker,
                resolvedName: name,
                scope: 'segment',
                startSec,
                endSec,
                ...(themeMeta?.color ? { color: themeMeta.color } : {}),
                ...(themeMeta?.avatarEmoji ? { avatarEmoji: themeMeta.avatarEmoji } : {}),
                ...(themeMeta?.role ? { role: themeMeta.role } : {}),
              }
            : { action: 'undo', rawSpeaker, scope: 'segment', startSec, endSec },
          cloudSpaceId
            ? () => setTurnSpeakerEdits({ releaseId: targetReleaseId, entries: prevEntries })
            : undefined
        );
      }
    }
  };

  const resetAllSpeakerNames = () => {
    if (!selectedId) return;
    const cloudSpaceId = activeCloudUserId && selectedRelease ? extractCloudSpaceIdFromRelease(selectedRelease) : null;
    if (cloudSpaceId) {
      const targetReleaseId = selectedId;
      void updateCloudTranscriptSpeakers(cloudSpaceId, { action: 'reset_all' })
        .then(() => {
          setSpeakerEdits({ releaseId: targetReleaseId, entries: {} });
          setTurnSpeakerEdits({ releaseId: targetReleaseId, entries: {} });
          applyCloudTranscriptPatchLocal({ action: 'reset_all' }, targetReleaseId, {});
          invalidateCloudSearchCache();
          appDialog.toast('All speaker names reset in cloud.', 'info');
        })
        .catch(err => {
          appDialog.toast(`Could not reset speaker names: ${getErrorMessage(err, 'Network error')}`, 'error');
        });
      return;
    }
    setSpeakerEdits({ releaseId: selectedId, entries: {} });
    setTurnSpeakerEdits({ releaseId: selectedId, entries: {} });
    try {
      localStorage.removeItem(`spk_names_${selectedId}`);
      if (selectedRelease?.tag_name) localStorage.removeItem(`spk_names_${selectedRelease.tag_name}`);
      localStorage.removeItem(`spk_turn_names_${selectedId}`);
      if (selectedRelease?.tag_name) localStorage.removeItem(`spk_turn_names_${selectedRelease.tag_name}`);
    } catch {}
  };

  const setAndSaveTimeOffset = (offset: number | ((prev: number) => number)) => {
    setTimeOffsetSec(prev => {
      const next = typeof offset === 'function' ? offset(prev) : offset;
      if (selectedId) {
        try {
          if (next === 0) {
            localStorage.removeItem(`spk_offset_${selectedId}`);
            if (selectedRelease?.tag_name) localStorage.removeItem(`spk_offset_${selectedRelease.tag_name}`);
          } else {
            localStorage.setItem(`spk_offset_${selectedId}`, next.toString());
            if (selectedRelease?.tag_name) localStorage.setItem(`spk_offset_${selectedRelease.tag_name}`, next.toString());
          }
        } catch {}
      }
      return next;
    });
  };

  const setAndSaveAudioSeekOffset = (offset: number | ((prev: number) => number)) => {
    setAudioSeekOffsetSec(prev => {
      const next = typeof offset === 'function' ? offset(prev) : offset;
      const rounded = Math.round(next * 10) / 10;
      if (selectedId) {
        try {
          if (rounded === 0) {
            localStorage.removeItem(`spk_seek_offset_${selectedId}`);
            localStorage.removeItem(`spk_seek_offset_${selectedId}_p${selectedPartNum}`);
            if (selectedRelease?.tag_name) {
              localStorage.removeItem(`spk_seek_offset_${selectedRelease.tag_name}`);
              localStorage.removeItem(`spk_seek_offset_${selectedRelease.tag_name}_p${selectedPartNum}`);
            }
          } else {
            localStorage.setItem(`spk_seek_offset_${selectedId}`, rounded.toString());
            localStorage.setItem(`spk_seek_offset_${selectedId}_p${selectedPartNum}`, rounded.toString());
            if (selectedRelease?.tag_name) {
              localStorage.setItem(`spk_seek_offset_${selectedRelease.tag_name}`, rounded.toString());
              localStorage.setItem(`spk_seek_offset_${selectedRelease.tag_name}_p${selectedPartNum}`, rounded.toString());
            }
          }
        } catch {}
      }
      return rounded;
    });
  };

  const releasesAttemptedKeyRef = useRef<string | null>(null);

  const fetchReleases = useCallback(async (manual = false) => {
    if (!canFetchReleases) return;
    setLoading(true);
    if (!manual) setError('');
    if (manual) {
      summaryAttemptedKeyRef.current = null;
      globalIndexAttemptedKeyRef.current = null;
    }
    currentLoadedIdRef.current = null;
    try {
      if (cloudUser) {
        const spaces = await listCloudSpaces();
        const readyOrActive = spaces.filter(s => s.status !== 'failed' && s.status !== 'deleting');
        setReleases(sortReleasesByRecordedDate(readyOrActive.map(cloudSpaceToRelease), 'desc'));
      } else {
        const data = await getReleases(config.githubToken, owner, repo);
        setReleases(sortReleasesByRecordedDate(data));
      }
      setLoaded(true);
      setError('');
    } catch (e) {
      // On public anonymous browsing, fall back quietly to the indexed archive on auto-load
      // instead of flashing an error banner when GitHub's anonymous API rate limit is hit.
      if (manual || config.githubToken || cloudUser) {
        setError((e as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, [cloudUser, config.githubToken, owner, repo, canFetchReleases]);

  useEffect(() => {
    if (!canFetchReleases) {
      releasesAttemptedKeyRef.current = null;
      return;
    }
    const fetchKey = cloudUser
      ? `cloud:${cloudUser.id}`
      : `${owner}/${repo}:${config.githubToken ? 'auth' : 'anon'}`;
    if (releasesAttemptedKeyRef.current === fetchKey) return;
    releasesAttemptedKeyRef.current = fetchKey;
    void fetchReleases(false);
  }, [cloudUser, canFetchReleases, owner, repo, config.githubToken, fetchReleases]);

  const loadTranscript = useCallback(async (release: Release, targetAsset?: ReleaseAsset | null, partNum?: number) => {
    const request = ++transcriptRequest.current;
    const setTranscriptPayload = (payload: ParsedTranscriptPayload | null) => {
      if (transcriptRequest.current === request) {
        setTranscript({ payload, releaseId: release.id });
        setSidecarWords({ releaseId: release.id, words: null });
      }
    };
    const pNum = typeof partNum === 'number' ? partNum : 1;
    setSelectedPartNum(pNum);
    const parts = getReleaseParts(release);
    const partObj = parts.find(p => p.partNumber === pNum) || parts[0];
    const asset = targetAsset !== undefined ? (targetAsset ?? undefined) : (partObj?.transcriptAsset || pickTranscriptAsset(release, pNum));

    setSelectedId(release.id);
    if (!targetScrollRef.current) {
      setSearch('');
    }
    setSpeakerFilter('ALL');
    setTranscribeSuccess('');
    try {
      const savedOffset = localStorage.getItem(`spk_offset_${release.id}_p${pNum}`) || localStorage.getItem(`spk_offset_${release.id}`);
      setTimeOffsetSec(savedOffset ? parseFloat(savedOffset) : 0);
    } catch { setTimeOffsetSec(0); }
    try {
      const savedSeekOffset = localStorage.getItem(`spk_seek_offset_${release.id}_p${pNum}`)
        || localStorage.getItem(`spk_seek_offset_${release.id}`)
        || (release.tag_name ? localStorage.getItem(`spk_seek_offset_${release.tag_name}_p${pNum}`) : null)
        || (release.tag_name ? localStorage.getItem(`spk_seek_offset_${release.tag_name}`) : null);
      if (savedSeekOffset !== null) {
        setAudioSeekOffsetSec(parseFloat(savedSeekOffset));
      } else if (
        !__PUBLIC_BUILD__ &&
        (release.tag_name?.includes('20260918_1AxRnZMeZNYxl') || release.name?.includes('Angela_Maggard_fan_club'))
      ) {
        setAudioSeekOffsetSec(15);
      } else {
        setAudioSeekOffsetSec(0);
      }
    } catch { setAudioSeekOffsetSec(0); }
    setQuickRenameTarget(null);
    setOverlapTarget(null);
    setUndoOverlap(null);
    setSaveGitHubSuccess('');
    setSaveGitHubError('');

    const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
    if (cloudSpaceId) {
      if (!asset) {
        setTranscriptLoading(false);
        setTranscriptError('');
        setTranscriptPayload(null);
        return;
      }
      setTranscriptLoading(true);
      setTranscriptError('');
      setTranscriptPayload(null);
      try {
        const text = await fetchCloudTranscriptText(cloudSpaceId);
        if (transcriptRequest.current === request) {
          if (text) {
            setTranscriptPayload(parseTranscriptPayload(text));
          } else {
            setTranscriptPayload(null);
          }
          setTranscriptError('');
        }
      } catch (e) {
        if (transcriptRequest.current === request) {
          setTranscriptError((e as Error).message);
        }
      } finally {
        if (transcriptRequest.current === request) {
          setTranscriptLoading(false);
        }
      }
      return;
    }

    const summaryEntry = summaryIndexMap.get(release.tag_name) ?? (release.id > 0 ? summaryIndexMap.get(release.id) : undefined);
    const summaryKnownMissing = Boolean(summaryIndex && !summaryEntry);

    if (!asset) {
      setTranscriptLoading(true);
      setTranscriptError('');
      setTranscriptPayload(null);
      if (!summaryKnownMissing) {
        try {
          const singleText = await fetchSingleEpisodeTranscript(release.tag_name, owner, repo, {
            skipRemoteProbe: Boolean(summaryIndex && !summaryEntry),
          });
          if (singleText) {
            const payload = parseTranscriptPayload(singleText);
            if (payload.utterances.length > 0) {
              setTranscriptPayload(payload);
              setTranscriptError('');
              setTranscriptLoading(false);
              return;
            }
          }
        } catch { /* proceed to indexSource */ }
      }

      let indexed = globalIndexMap.get(release.tag_name) ?? (release.id > 0 ? globalIndexMap.get(release.id) : undefined);
      if (!indexed && !globalIndex && !summaryKnownMissing) {
        try {
          const data = await fetchSearchIndex(owner, repo);
          setGlobalIndex(data);
          indexed = data.find(ep => ep.release_tag === release.tag_name || (release.id > 0 && ep.release_id === release.id));
        } catch { /* ignore fallback load error */ }
      }
      if (transcriptRequest.current === request) {
        if (indexed && indexed.segments && indexed.segments.length > 0) {
          setTranscriptPayload(parseTranscriptPayload({ segments: indexed.segments }));
          setTranscriptError('');
        } else {
          setTranscriptPayload(null);
          setTranscriptError('');
        }
        setTranscriptLoading(false);
      }
      return;
    }

    setTranscriptLoading(true);
    setTranscriptError('');
    setTranscriptPayload(null);

    // If no specific asset was manually picked by the user, prefer the cleaned and speaker-labeled
    // local/repository episode file if available.
    if (!targetAsset && (!summaryKnownMissing || Boolean(summaryEntry))) {
      try {
        const singleText = await fetchSingleEpisodeTranscript(release.tag_name, owner, repo);
        if (singleText) {
          const payload = parseTranscriptPayload(singleText);
          if (payload.utterances.length > 0) {
            setTranscriptPayload(payload);
            setTranscriptError('');
            setTranscriptLoading(false);
            return;
          }
        }
      } catch { /* proceed to download release asset */ }
    }

    try {
      const text = await fetchReleaseAssetText(
        config.githubToken, asset, owner, repo, release.tag_name
      );
      const payload = parseTranscriptPayload(text);
      setTranscriptPayload(payload);

      // Auto-clear stale offsets that would push the first segment to negative time
      try {
        const savedOffset = localStorage.getItem(`spk_offset_${release.id}_p${pNum}`) || localStorage.getItem(`spk_offset_${release.id}`);
        if (savedOffset) {
          const first = payload.utterances[0];
          const rawOffset = Number.parseFloat(savedOffset);
          if (!Number.isFinite(rawOffset) || (first && first.rawStartSec + rawOffset < 0)) {
            localStorage.removeItem(`spk_offset_${release.id}_p${pNum}`);
            setTimeOffsetSec(0);
          }
        }
      } catch { /* localStorage may be unavailable */ }
    } catch (e) {
      // Resilient Fallback: If GitHub download is blocked by CORS or network, recover from local episode file
      try {
        const singleText = await fetchSingleEpisodeTranscript(release.tag_name, owner, repo);
        if (singleText) {
          const payload = parseTranscriptPayload(singleText);
          if (payload.utterances.length > 0) {
            setTranscriptPayload(payload);
            setTranscriptError('');
            return;
          }
        }
      } catch { /* proceed to globalIndex fallback */ }

      let indexed = globalIndexMap.get(release.tag_name) ?? (release.id > 0 ? globalIndexMap.get(release.id) : undefined);
      if (!indexed && !globalIndex) {
        try {
          const data = await fetchSearchIndex(owner, repo);
          setGlobalIndex(data);
          indexed = data.find(ep => ep.release_tag === release.tag_name || (release.id > 0 && ep.release_id === release.id));
        } catch { /* ignore fallback load error */ }
      }
      if (transcriptRequest.current === request) {
        if (indexed && indexed.segments && indexed.segments.length > 0) {
          setTranscriptPayload(parseTranscriptPayload({ segments: indexed.segments }));
          setTranscriptError('');
        } else {
          setTranscriptError((e as Error).message);
        }
      }
    } finally {
      if (transcriptRequest.current === request) {
        setTranscriptLoading(false);
      }
    }
  }, [config.githubToken, owner, repo, globalIndex, globalIndexMap, summaryIndex, summaryIndexMap]);

  const stopTranscriptPolling = useCallback(() => {
    if (transcriptionPollRef.current !== null) {
      window.clearInterval(transcriptionPollRef.current);
      transcriptionPollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopTranscriptPolling(), [stopTranscriptPolling]);

  const startTranscriptPolling = useCallback((releaseId: number) => {
    stopTranscriptPolling();
    const startedAt = Date.now();
    const maxPollMs = 30 * 60 * 1000;
    transcriptionPollRef.current = window.setInterval(async () => {
      if (Date.now() - startedAt > maxPollMs) {
        stopTranscriptPolling();
        setTranscribeSuccess('Transcription is still processing. Use Refresh later to check for the completed release asset.');
        return;
      }
      try {
        const data = cloudUser
          ? (await listCloudSpaces())
              .filter(s => s.status !== 'failed' && s.status !== 'deleting')
              .map(cloudSpaceToRelease)
          : await getReleases(config.githubToken, owner, repo);
        setReleases(sortReleasesByRecordedDate(data, 'desc'));
        const updated = data.find(r => r.id === releaseId);
        if (updated && pickTranscriptAsset(updated)) {
          stopTranscriptPolling();
          currentLoadedIdRef.current = releaseId;
          await loadTranscript(updated);
          setTranscribeSuccess('Transcription completed and loaded automatically.');
        }
      } catch { /* polling is best-effort */ }
    }, cloudUser ? 8_000 : 12_000);
  }, [cloudUser, config.githubToken, owner, repo, loadTranscript, stopTranscriptPolling]);

  // Auto-poll Cloud Spaces every 3.5s whenever ANY episode in the sidebar or main view is downloading or transcribing
  const hasActiveCloudWork = useMemo(
    () => Boolean(cloudUser && hasAnyActiveEpisodeWork(releases)),
    [cloudUser, releases]
  );
  const selectedReleaseRef = useRef(selectedRelease);
  selectedReleaseRef.current = selectedRelease;
  const hasLoadedTranscriptRef = useRef(hasLoadedTranscript);
  hasLoadedTranscriptRef.current = hasLoadedTranscript;

  useEffect(() => {
    if (!cloudUser || !hasActiveCloudWork) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const spaces = await listCloudSpaces();
        if (cancelled) return;
        const mapped = sortReleasesByRecordedDate(
          spaces.filter(s => s.status !== 'failed' && s.status !== 'deleting').map(cloudSpaceToRelease),
          'desc'
        );
        setReleases(mapped);
        const currentSelected = selectedReleaseRef.current;
        if (currentSelected && !hasLoadedTranscriptRef.current) {
          const updated = mapped.find(r => r.id === currentSelected.id);
          if (updated && pickTranscriptAsset(updated)) {
            stopTranscriptPolling();
            currentLoadedIdRef.current = updated.id;
            await loadTranscript(updated);
            setTranscribeSuccess('Transcription completed and loaded automatically.');
          }
        }
      } catch {
        // Best-effort background refresh
      }
    }, 3500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [cloudUser, hasActiveCloudWork, loadTranscript, stopTranscriptPolling]);

  const handleGenerateTranscript = async () => {
    if (!selectedRelease || !hasCredentials) return;
    setTranscribing(true);
    setTranscribeSuccess('');
    setTranscriptError('');
    try {
      const cloudSpaceId = extractCloudSpaceIdFromRelease(selectedRelease);
      if (cloudUser && cloudSpaceId) {
        const res = await triggerCloudTranscribe(cloudSpaceId);
        if (res.alreadyTranscribed) {
          await loadTranscript(selectedRelease);
          setTranscribeSuccess('Transcript loaded.');
        } else {
          setTranscribeSuccess(
            res.message || 'GPU transcription with speaker labels started! This page will load it automatically when ready.'
          );
          startTranscriptPolling(selectedRelease.id);
        }
        return;
      }
      await dispatchWorkflow(config.githubToken, owner, repo, 'transcribe_episode.yml', {
        release_tag: selectedRelease.tag_name,
        engine: 'kaggle',
      });
      setTranscribeSuccess(`Workflow dispatched for ${selectedRelease.tag_name} on free Kaggle GPU. This page will check automatically for completion.`);
      startTranscriptPolling(selectedRelease.id);
    } catch (e) {
      setTranscriptError(`Failed to trigger transcription: ${(e as Error).message}`);
    } finally {
      setTranscribing(false);
    }
  };

  const handleCloudRediarize = async () => {
    if (!selectedRelease || !hasCredentials) return;
    setRediarizing(true);
    setTranscribeSuccess('');
    setTranscriptError('');
    try {
      await dispatchWorkflow(config.githubToken, owner, repo, 'batch_transcribe_kaggle.yml', {
        tags: selectedRelease.tag_name,
        rediarize_only: 'true',
      });
      setTranscribeSuccess(`Kaggle GPU SpeechBrain re-diarization dispatched for ${selectedRelease.tag_name}. Speakers will refresh automatically once finished.`);
      startTranscriptPolling(selectedRelease.id);
    } catch (e) {
      setTranscriptError(`Failed to dispatch cloud re-diarization: ${(e as Error).message}`);
    } finally {
      setRediarizing(false);
    }
  };

  useEffect(() => {
    if (effectiveReleases.length > 0 && selectedId !== null) {
      if (currentLoadedIdRef.current !== selectedId) {
        const rel = effectiveReleases.find(r => r.id === selectedId);
        if (rel) {
          currentLoadedIdRef.current = selectedId;
          setSelectedPartNum(1);
          loadTranscript(rel, undefined, 1);
        }
      }
    } else if (effectiveReleases.length > 0 && selectedId === null) {
      const first = effectiveReleases.find(r => transcriptAvailable(r)) || effectiveReleases[0];
      if (first && currentLoadedIdRef.current !== first.id) {
        currentLoadedIdRef.current = first.id;
        setSelectedPartNum(1);
        loadTranscript(first, undefined, 1);
      }
    }
  }, [effectiveReleases, selectedId, loadTranscript, transcriptAvailable]);

  const parsedUtterances = transcriptPayload?.utterances ?? [];

  useEffect(() => {
    if (activeCloudUserId || !selectedRelease || speakerEdits.releaseId !== selectedRelease.id || !parsedUtterances.length) return;
    const episode = `${owner}/${repo}/${selectedRelease.tag_name || selectedRelease.id}`;
    recordConfirmedProfiles(episode, collectConfirmedProfiles(parsedUtterances, speakerAssignments), selectedPartNum);
  }, [activeCloudUserId, selectedRelease, selectedPartNum, owner, repo, parsedUtterances, speakerAssignments, speakerEdits.releaseId]);

  useEffect(() => () => {
    if (sidebarPrefetchTimerRef.current !== null) window.clearTimeout(sidebarPrefetchTimerRef.current);
    sidebarPrefetchAbortRef.current?.abort();
  }, []);

  const scheduleSidebarPrefetch = useCallback((release: Release) => {
    if (!release?.tag_name) return;
    if (sidebarPrefetchTimerRef.current !== null) window.clearTimeout(sidebarPrefetchTimerRef.current);
    sidebarPrefetchAbortRef.current?.abort();
    sidebarPrefetchTimerRef.current = window.setTimeout(() => {
      const controller = new AbortController();
      sidebarPrefetchAbortRef.current = controller;
      prefetchEpisodeTranscript(release.tag_name, owner, repo, controller.signal);
    }, 80);
  }, [owner, repo]);

  const cancelSidebarPrefetch = useCallback(() => {
    if (sidebarPrefetchTimerRef.current !== null) {
      window.clearTimeout(sidebarPrefetchTimerRef.current);
      sidebarPrefetchTimerRef.current = null;
    }
    sidebarPrefetchAbortRef.current?.abort();
    sidebarPrefetchAbortRef.current = null;
  }, []);

  // Only explicit manual overrides may rename speakers in the presentation layer.
  // Host, dialogue and roster ordering are not identity evidence.
  const effectiveSpeakerMap = useMemo(() => ({ ...speakerMap }), [speakerMap]);

  const partSlice = useMemo(
    () => computePartSliceBounds(episodeParts, activePart?.partNumber || selectedPartNum, parsedUtterances),
    [episodeParts, activePart?.partNumber, selectedPartNum, parsedUtterances]
  );

  const partTurnCounts = useMemo(() => {
    const counts = new Map<number, number>();
    if (episodeParts.length <= 1 || !parsedUtterances.length) return counts;
    const probeBounds = computePartSliceBounds(episodeParts, episodeParts[0].partNumber, parsedUtterances);
    if (!probeBounds.sliced) {
      if (activePart) counts.set(activePart.partNumber, parsedUtterances.length);
      return counts;
    }
    for (let i = 0; i < parsedUtterances.length; i++) {
      const p = resolvePartForGlobalSec(episodeParts, parsedUtterances[i].rawStartSec);
      if (p) counts.set(p.partNumber, (counts.get(p.partNumber) || 0) + 1);
    }
    return counts;
  }, [episodeParts, parsedUtterances, activePart]);

  const utterances = useMemo(() => {
    // Combined marathon files already contain cumulative global timestamps across all parts (0..43h+).
    // Only add partStartSec when viewing a standalone per-part file whose timestamps reset to 0:00.
    const perPartAddOffset = !partSlice.sliced && episodeParts.length > 1 && activePart && !activePart.isCombinedTranscript && activePart.partNumber > 1 && (activePart.partStartSec || 0) > 0 && (parsedUtterances[0]?.rawStartSec ?? 0) < (activePart.partStartSec || 0)
      ? (activePart.partStartSec || 0)
      : 0;
    return parsedUtterances.map(u => {
      const adjustedStart = Math.max(0, u.rawStartSec + perPartAddOffset + timeOffsetSec);
      const adjustedEnd = u.rawEndSec !== null ? Math.max(0, u.rawEndSec + perPartAddOffset + timeOffsetSec) : null;
      const turnKey = makeTurnOverrideKey(u.rawStartSec, u.rawEndSec, u.rawSpeaker);
      const turnOv = turnSpeakerAssignments[turnKey];
      const resolvedTurnOv = turnOv ? { ...turnOv, name: resolveSpeakerName(voiceProfiles, turnOv.name, turnOv.profileId) } : undefined;
      return {
        ...u,
        startSec: adjustedStart,
        endSec: adjustedEnd,
        startLabel: formatSeconds(adjustedStart),
        endLabel: adjustedEnd !== null ? formatSeconds(adjustedEnd) : '',
        speaker: resolveUtteranceSpeaker({
          turnOverride: resolvedTurnOv,
          clusterOverride: effectiveSpeakerMap[u.rawSpeaker],
          defaultName: resolveSpeakerName(
            voiceProfiles, u.speaker, typeof u.attribution?.profile_id === 'string' ? u.attribution.profile_id : undefined,
          ),
        }),
      };
    });
  }, [parsedUtterances, episodeParts, partSlice.sliced, activePart, effectiveSpeakerMap, turnSpeakerAssignments, timeOffsetSec, voiceProfiles]);

  // Keep selectedPartNum pill in sync ONLY when playback crosses into a NEW part
  // (never snap back when the user manually clicks another part pill to browse/jump).
  const prevPlayingPartNumRef = useRef<number | null>(null);
  useEffect(() => {
    const currentPlayingNum = playingPart?.partNumber ?? null;
    if (
      currentPlayingNum !== null &&
      currentPlayingNum !== prevPlayingPartNumRef.current &&
      isCurrentEpisodePlaying
    ) {
      setSelectedPartNum(currentPlayingNum);
    }
    prevPlayingPartNumRef.current = currentPlayingNum;
  }, [playingPart?.partNumber, isCurrentEpisodePlaying]);

  // Lazy-load compact .words.json sidecar only once playback begins for an episode with split word timings
  useEffect(() => {
    if (!selectedRelease || !transcriptPayload?.wordsSidecar || !isSelectedEpisodeInPlayer || !isPlaying) return;
    if (sidecarWords.releaseId === selectedRelease.id && sidecarWords.words !== null) return;
    let cancelled = false;
    fetchEpisodeWordsSidecar(selectedRelease.tag_name, transcriptPayload.wordsSidecar, owner, repo)
      .then((words) => {
        if (!cancelled && words) {
          setSidecarWords({ releaseId: selectedRelease.id, words });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedRelease, transcriptPayload?.wordsSidecar, isSelectedEpisodeInPlayer, isPlaying, sidecarWords.releaseId, sidecarWords.words, owner, repo]);

  const docSpeakerNames = transcriptPayload?.metadata?.speakerNames ?? {};
  const speakerStats = useMemo(() => {
    const counts = new Map<string, number>();
    const persistedNames = new Map<string, string>();
    parsedUtterances.forEach(u => {
      counts.set(u.rawSpeaker, (counts.get(u.rawSpeaker) || 0) + 1);
      if (!u.speakerOverride && !persistedNames.has(u.rawSpeaker) && u.speaker && u.speaker !== u.rawSpeaker) {
        persistedNames.set(u.rawSpeaker, u.speaker);
      }
    });
    return Array.from(counts.entries()).map(([rawSpeaker, count]) => ({
      rawSpeaker,
      displayName:
        effectiveSpeakerMap[rawSpeaker] ||
        speakerMap[rawSpeaker] ||
        docSpeakerNames[rawSpeaker] ||
        persistedNames.get(rawSpeaker) ||
        rawSpeaker,
      count,
    }));
  }, [parsedUtterances, speakerMap, effectiveSpeakerMap, docSpeakerNames]);

  const uniqueDisplaySpeakers = useMemo(() => {
    const s = new Set<string>();
    utterances.forEach(u => s.add(u.speaker));
    return Array.from(s);
  }, [utterances]);

  const openQuickRename = (
    rawSpeaker: string,
    currentName: string,
    turnCtx?: { rawStartSec: number; rawEndSec: number | null; startLabel: string; text: string; speakerOverride?: boolean },
  ) => {
    const turns = speakerStats.find(st => st.rawSpeaker === rawSpeaker)?.count || 0;
    const effectiveName = effectiveSpeakerMap[rawSpeaker] || speakerMap[rawSpeaker] || docSpeakerNames[rawSpeaker] || currentName;
    if (turnCtx) {
      const turnKey = makeTurnOverrideKey(turnCtx.rawStartSec, turnCtx.rawEndSec, rawSpeaker);
      const turnOv = turnSpeakerAssignments[turnKey];
      const resolvedTurnName = turnOv ? resolveSpeakerName(voiceProfiles, turnOv.name, turnOv.profileId) : currentName;
      setQuickRenameTarget({
        rawSpeaker,
        currentName: resolvedTurnName,
        turnCount: turns,
        profileId: turnOv?.profileId ?? speakerAssignments[rawSpeaker]?.profileId,
        turnKey,
        turnTimeLabel: turnCtx.startLabel,
        turnPreview: turnCtx.text.slice(0, 90),
        hasTurnOverride: Boolean(turnOv) || Boolean(turnCtx.speakerOverride),
      });
      return;
    }
    setQuickRenameTarget({ rawSpeaker, currentName: effectiveName, turnCount: turns, profileId: speakerAssignments[rawSpeaker]?.profileId });
  };


  const searchAst = useMemo(() => parseGoogleQuery(search), [search]);
  const hasActiveSearch = useMemo(() => hasActiveQuery(searchAst), [searchAst]);

  const partSearchHitCounts = useMemo(() => {
    const counts = new Map<number, number>();
    if (episodeParts.length <= 1 || !hasActiveSearch || !parsedUtterances.length) return counts;
    const probeBounds = computePartSliceBounds(episodeParts, episodeParts[0].partNumber, parsedUtterances);
    if (!probeBounds.sliced) return counts;
    for (let i = 0; i < parsedUtterances.length; i++) {
      const u = parsedUtterances[i];
      const p = resolvePartForGlobalSec(episodeParts, u.rawStartSec);
      if (!p) continue;
      const localStart = Math.max(0, u.rawStartSec - (p.partStartSec ?? 0) + timeOffsetSec);
      const localEnd = u.rawEndSec !== null ? Math.max(0, u.rawEndSec - (p.partStartSec ?? 0) + timeOffsetSec) : undefined;
      if (evaluateTurnMatch(`${u.speaker}: ${u.text}`, searchAst, { startSec: localStart, endSec: localEnd })) {
        counts.set(p.partNumber, (counts.get(p.partNumber) || 0) + 1);
      }
    }
    return counts;
  }, [episodeParts, hasActiveSearch, parsedUtterances, searchAst, timeOffsetSec]);

  const filteredUtterances = useMemo(() => utterances.filter(u => {
    if (speakerFilter !== 'ALL' && !isNormalizedSpeakerMatch(u.speaker, speakerFilter)) return false;

    if (selectedCategory !== 'ALL') {
      const cat = THEMATIC_CATEGORIES.find(c => c.id === selectedCategory);
      if (cat && cat.keywords.length > 0) {
        const textLower = u.text.toLowerCase();
        if (!cat.keywords.some(kw => textLower.includes(kw))) return false;
      }
    }

    if (selectedMentionTarget !== 'ALL') {
      const target = MENTION_TARGETS.find(t => t.id === selectedMentionTarget);
      if (target && target.keywords.length > 0) {
        const textLower = u.text.toLowerCase();
        if (!target.keywords.some(kw => textLower.includes(kw))) return false;
      }
    }

    if (hasActiveSearch) {
      const searchTarget = `${u.speaker}: ${u.text}`;
      if (!evaluateTurnMatch(searchTarget, searchAst, { startSec: u.startSec, endSec: u.endSec ?? undefined })) return false;
    }
    return true;
  }), [utterances, speakerFilter, hasActiveSearch, searchAst, selectedCategory, selectedMentionTarget]);

  const rowVirtualizer = useVirtualizer({
    count: filteredUtterances.length,
    getScrollElement: () => feedScrollRef.current,
    estimateSize: () => 112,
    overscan: 15,
    getItemKey: (idx) => filteredUtterances[idx]?.id ?? idx,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const supportsHighlightApi = getCssHighlightsRegistry() !== null;

  useEffect(() => {
    const registry = getCssHighlightsRegistry();
    if (!registry) return;
    registry.delete('transcript-search');

    const rawTerms = search
      .trim()
      .replace(/[^\p{L}\p{N}\s"]/gu, ' ')
      .split(/\s+/)
      .map(t => t.replace(/^"+|"+$/g, '').toLowerCase())
      .filter(t => t.length >= 2);
    if (!rawTerms.length || !feedScrollRef.current) return;

    const containers = feedScrollRef.current.querySelectorAll('[data-turn-text="true"]');
    const ranges: Range[] = [];
    containers.forEach((container) => {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const lower = (node.textContent || '').toLowerCase();
        if (!lower) continue;
        for (const term of rawTerms) {
          let pos = lower.indexOf(term);
          while (pos !== -1) {
            try {
              const r = new Range();
              r.setStart(node, pos);
              r.setEnd(node, pos + term.length);
              ranges.push(r);
            } catch {}
            pos = lower.indexOf(term, pos + term.length);
          }
        }
      }
    });

    if (ranges.length > 0) {
      registry.set('transcript-search', new Highlight(...ranges));
    }
    return () => {
      registry.delete('transcript-search');
    };
  }, [search, virtualItems, searchScope, selectedId]);

  // Reset scroll position when switching episode/filters without an active deep link
  useEffect(() => {
    if (targetScrollRef.current || targetScrollSecRef.current !== null) return;
    if (feedScrollRef.current) feedScrollRef.current.scrollTop = 0;
  }, [selectedId, speakerFilter, selectedCategory, selectedMentionTarget, search]);

  useEffect(() => {
    if (!filteredUtterances.length) return;
    if (targetScrollRef.current && utterances.length > 0 && selectedRelease) {
      const { releaseId, tag, sec } = targetScrollRef.current;
      if (selectedRelease.id === releaseId || (tag && selectedRelease.tag_name === tag)) {
        targetScrollRef.current = null;
        targetScrollSecRef.current = null;
        const fIdx = filteredUtterances.findIndex(item => item.startSec <= sec && (item.endSec === null || item.endSec >= sec));
        const fallbackIdx = fIdx >= 0 ? fIdx : filteredUtterances.findIndex(item => item.startSec >= sec);
        const targetIdx = fallbackIdx >= 0 ? fallbackIdx : 0;
        const timer = setTimeout(() => {
          rowVirtualizer.scrollToIndex(targetIdx, { align: 'center', behavior: 'smooth' });
        }, 120);
        return () => clearTimeout(timer);
      }
    } else if (targetScrollSecRef.current !== null && utterances.length > 0) {
      const targetSec = targetScrollSecRef.current;
      targetScrollRef.current = null;
      const fIdx = filteredUtterances.findIndex(item => item.startSec <= targetSec && (item.endSec === null || item.endSec >= targetSec));
      const fallbackIdx = fIdx >= 0 ? fIdx : filteredUtterances.findIndex(item => item.startSec >= targetSec);
      const targetIdx = fallbackIdx >= 0 ? fallbackIdx : 0;
      const timer = setTimeout(() => {
        rowVirtualizer.scrollToIndex(targetIdx, { align: 'center', behavior: 'smooth' });
      }, 120);
      return () => clearTimeout(timer);
    }
  }, [utterances, filteredUtterances, selectedRelease, rowVirtualizer]);

  // Keep sidebarDisplayLimit expanded if selectedId is further down the list
  useEffect(() => {
    if (selectedId && effectiveReleases.length > 0) {
      const idx = effectiveReleases.findIndex(r => r.id === selectedId);
      if (idx >= 0 && idx >= sidebarDisplayLimit) {
        setSidebarDisplayLimit(idx + 25);
      }
    }
  }, [selectedId, effectiveReleases, sidebarDisplayLimit]);

  // Dynamic Conversation & Confrontation Heatmap across the active episode timeline
  const conversationHeatmap = useMemo(() => {
    if (!utterances.length) return [];
    let maxTime = 1;
    for (let i = 0; i < utterances.length; i++) {
      const s = utterances[i].startSec;
      if (s > maxTime) maxTime = s;
    }
    const numBuckets = 50;
    const bucketDuration = maxTime / numBuckets;

    const buckets = Array.from({ length: numBuckets }, (_, i) => ({
      index: i,
      startSec: i * bucketDuration,
      endSec: (i + 1) * bucketDuration,
      label: formatSeconds(i * bucketDuration),
      count: 0,
      mentionCount: 0,
      speakers: new Set<string>(),
    }));

    const mentionKeywords = __PUBLIC_BUILD__
      ? ['whisper', 'rss', 'audio', 'transcript']
      : selectedMentionTarget !== 'ALL'
        ? (MENTION_TARGETS.find(t => t.id === selectedMentionTarget)?.keywords || ['logan'])
        : ['logan', 'lawsuit', 'dox', 'police', 'predator', 'court', 'bankrupt'];

    utterances.forEach(u => {
      const bIdx = Math.min(numBuckets - 1, Math.floor(u.startSec / bucketDuration));
      buckets[bIdx].count += 1;
      buckets[bIdx].speakers.add(u.speaker);
      const lower = u.text.toLowerCase();
      if (mentionKeywords.some(kw => lower.includes(kw))) {
        buckets[bIdx].mentionCount += 1;
      }
    });

    let maxCount = 1;
    for (let i = 0; i < buckets.length; i++) {
      if (buckets[i].count > maxCount) maxCount = buckets[i].count;
    }
    return buckets.map(b => ({
      ...b,
      density: b.count / maxCount,
      isHot: b.mentionCount > 0,
    }));
  }, [utterances, selectedMentionTarget]);

  const matchCount = useMemo(() => {
    if (!hasActiveSearch) return 0;
    return utterances.filter(u => evaluateTurnMatch(`${u.speaker}: ${u.text}`, searchAst, { startSec: u.startSec, endSec: u.endSec ?? undefined })).length;
  }, [hasActiveSearch, searchAst, utterances]);

  const totalGlobalSegments = useMemo(() => {
    if (summaryIndex && summaryIndex.length > 0) {
      return summaryIndex.reduce((acc, ep) => acc + (ep.segment_count || 0), 0);
    }
    if (globalIndex) {
      return globalIndex.reduce((acc, ep) => acc + (ep.segment_count || ep.segments?.length || 0), 0);
    }
    return 0;
  }, [summaryIndex, globalIndex]);

  const deferredSearch = useDeferredValue(search);

  // All distinct speakers across the entire archive (from summaryIndex + loaded segments)
  const allArchiveSpeakers = useMemo(() => {
    const speakerMap = new Map<string, { count: number; episodes: Set<string> }>();

    // 1. Always seed all distinct speakers and their episode presence from summaryIndex (entire archive)
    if (summaryIndex && summaryIndex.length > 0) {
      for (const ep of summaryIndex) {
        if (ep.speakers && Array.isArray(ep.speakers)) {
          for (const spk of ep.speakers) {
            const trimmed = spk.trim();
            if (trimmed) {
              const entry = speakerMap.get(trimmed) || { count: 0, episodes: new Set<string>() };
              entry.episodes.add(ep.release_tag);
              speakerMap.set(trimmed, entry);
            }
          }
        }
      }
    }

    // 2. Count turns and track any dynamic speakers from any currently loaded segments
    if (globalIndex && globalIndex.length > 0) {
      for (const ep of globalIndex) {
        if (ep.segments && ep.segments.length > 0) {
          for (const seg of ep.segments) {
            const spk = seg.speaker?.trim();
            if (spk) {
              const entry = speakerMap.get(spk) || { count: 0, episodes: new Set<string>() };
              entry.count += 1;
              entry.episodes.add(ep.release_tag);
              speakerMap.set(spk, entry);
            }
          }
        }
      }
    }

    return Array.from(speakerMap.entries())
      .map(([name, data]) => ({
        name,
        count: data.count,
        episodeCount: data.episodes.size,
      }))
      .sort((a, b) => {
        if (!__PUBLIC_BUILD__) {
          if (a.name.toLowerCase() === 'angela') return -1;
          if (b.name.toLowerCase() === 'angela') return 1;
        }
        const aIsGeneric = isGenericSpeakerLabel(a.name);
        const bIsGeneric = isGenericSpeakerLabel(b.name);
        if (aIsGeneric && !bIsGeneric) return 1;
        if (!aIsGeneric && bIsGeneric) return -1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
  }, [globalIndex, summaryIndex]);

  const selectedSpeakerEpisodeCount = useMemo(() => {
    if (selectedGlobalSpeaker === 'ALL') return 0;
    if (summaryIndex && summaryIndex.length > 0) {
      return summaryIndex.filter(ep => ep.speakers && ep.speakers.some(s => isNormalizedSpeakerMatch(s, selectedGlobalSpeaker))).length;
    }
    if (globalIndex && globalIndex.length > 0) {
      return globalIndex.filter(ep => ep.segments && ep.segments.some(seg => isNormalizedSpeakerMatch(seg.speaker, selectedGlobalSpeaker))).length;
    }
    return 0;
  }, [selectedGlobalSpeaker, summaryIndex, globalIndex]);

  const angelaEpisodeCount = useMemo(() => {
    if (__PUBLIC_BUILD__) return 0;
    if (summaryIndex && summaryIndex.length > 0) {
      const count = summaryIndex.filter(ep => ep.speakers && ep.speakers.some(s => s.toLowerCase() === 'angela')).length;
      return Math.max(49, count);
    }
    return 49;
  }, [summaryIndex]);

  const filteredClips = useMemo(() => {
    if (!extractedAudioClips.length) return [];
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return extractedAudioClips;
    const terms = q.split(/\s+/).filter(Boolean);
    return extractedAudioClips.filter(c => {
      const target = `${c.title} ${c.quote} ${c.space_title || ''} ${c.filename}`.toLowerCase();
      return terms.every(term => target.includes(term));
    });
  }, [extractedAudioClips, deferredSearch]);

  const clearAllGlobalFilters = useCallback(() => {
    setSearch('');
    setSelectedGlobalHost('ALL');
    setSelectedGlobalSpeaker('ALL');
    setSelectedGlobalTag('ALL');
    setSelectedCategory('ALL');
    setSelectedMentionTarget('ALL');
  }, []);

  // Determine if any global filter is active (search query, selected host, speaker, category, mention target, or episode)
  const isGlobalFilteringActive = Boolean(
    deferredSearch.trim() || selectedGlobalHost !== 'ALL' || selectedGlobalSpeaker !== 'ALL' || selectedGlobalTag !== 'ALL' || selectedCategory !== 'ALL' || selectedMentionTarget !== 'ALL'
  );

  // Auto-trigger globalIndex load and fetch episode segments on demand
  useEffect(() => {
    if ((selectedGlobalHost !== 'ALL' || selectedGlobalSpeaker !== 'ALL' || selectedGlobalTag !== 'ALL' || selectedCategory !== 'ALL' || selectedMentionTarget !== 'ALL' || searchScope === 'all') && !globalIndex && !globalIndexLoading) {
      loadGlobalIndex();
    }
  }, [selectedGlobalHost, selectedGlobalSpeaker, selectedGlobalTag, selectedCategory, selectedMentionTarget, searchScope, globalIndex, globalIndexLoading, loadGlobalIndex]);

  useEffect(() => {
    if (selectedGlobalHostTags && selectedGlobalHostTags.size > 0) {
      loadSegmentsForEpisodes(Array.from(selectedGlobalHostTags).slice(0, 8));
    }
  }, [selectedGlobalHostTags, loadSegmentsForEpisodes]);

  useEffect(() => {
    if (selectedGlobalSpeaker !== 'ALL' && summaryIndex && summaryIndex.length > 0) {
      const matchingTags = summaryIndex
        .filter(ep => ep.speakers && ep.speakers.some(s => isNormalizedSpeakerMatch(s, selectedGlobalSpeaker)))
        .map(ep => ep.release_tag);
      if (matchingTags.length > 0) {
        loadSegmentsForEpisodes(matchingTags.slice(0, 5));
      }
    }
  }, [selectedGlobalSpeaker, summaryIndex, loadSegmentsForEpisodes]);

  useEffect(() => {
    if (selectedGlobalTag !== 'ALL') {
      loadSegmentsForEpisodes([selectedGlobalTag]);
    }
  }, [selectedGlobalTag, loadSegmentsForEpisodes]);

  // Automatically sync full active episode turns into Copilot context
  useEffect(() => {
    if (selectedRelease && utterances.length > 0) {
      copilot.setContextPayload(prev => {
        if (
          prev.currentEpisode?.releaseTag === selectedRelease.tag_name &&
          prev.currentEpisode?.totalTurns === utterances.length
        ) {
          return prev;
        }
        return {
          ...prev,
          activeTab: 'transcripts',
          currentEpisode: {
            releaseId: selectedRelease.id,
            releaseTag: selectedRelease.tag_name,
            title: selectedRelease.name || selectedRelease.tag_name,
            audioUrl: mp3Asset?.browser_download_url,
            speakers: Array.from(new Set(utterances.map(u => u.speaker))),
            segmentsSample: utterances.slice(0, 30).map(u => ({
              speaker: u.speaker,
              text: u.text,
              start: u.startSec,
              end: u.endSec || u.startSec + 5,
            })),
            allSegments: utterances.slice(0, 150).map(u => ({
              speaker: u.speaker,
              text: u.text,
              start: u.startSec,
              end: u.endSec || u.startSec + 5,
            })),
            totalTurns: utterances.length,
            durationSec: utterances[utterances.length - 1]?.endSec || utterances[utterances.length - 1]?.startSec || 0,
          },
        };
      });
    }
  }, [selectedRelease, utterances, mp3Asset, copilot]);

  // Initialize background Search Worker
  useEffect(() => {
    searchWorkerRef.current = new SearchWorkerClient();
    return () => {
      searchWorkerRef.current?.terminate();
      searchWorkerRef.current = null;
    };
  }, []);

  // Ship loaded globalIndex to Web Worker (skip in Cloud mode where search runs server-side)
  useEffect(() => {
    if (!activeCloudUserId && globalIndex && searchWorkerRef.current) {
      searchWorkerRef.current.index(globalIndex);
    }
  }, [activeCloudUserId, globalIndex]);

  // Execute search queries off-thread in background Web Worker (non-Cloud mode)
  useEffect(() => {
    if (activeCloudUserId || !globalIndex) {
      setWorkerSearchResults(null);
      setWorkerSearching(false);
      return;
    }

    if (!searchWorkerRef.current || !searchWorkerRef.current.isAvailable()) {
      setWorkerSearchResults(null);
      return;
    }

    const rawQuery = deferredSearch.trim();
    const parsed = extractSpeakerPrefix(rawQuery);
    const query = parsed.speaker ? parsed.query : rawQuery;
    const speakerFilter = selectedGlobalSpeaker !== 'ALL'
      ? selectedGlobalSpeaker
      : (parsed.speaker || null);
    const tagFilter = selectedGlobalTag !== 'ALL' ? selectedGlobalTag : null;
    const hostTagFilters = selectedGlobalHostTags ? Array.from(selectedGlobalHostTags) : null;
    const isCategoryFilter = selectedCategory !== 'ALL';
    const isMentionFilter = selectedMentionTarget !== 'ALL';

    if (!query && !speakerFilter && !tagFilter && !hostTagFilters && !isCategoryFilter && !isMentionFilter) {
      setWorkerSearchResults([]);
      setWorkerSearching(false);
      return;
    }

    setWorkerSearching(true);
    const catObj = isCategoryFilter ? THEMATIC_CATEGORIES.find(c => c.id === selectedCategory) : null;
    const mentionObj = isMentionFilter ? MENTION_TARGETS.find(t => t.id === selectedMentionTarget) : null;

    searchWorkerRef.current.search({
      query,
      speakerFilter,
      tagFilter,
      tagFilters: tagFilter ? null : hostTagFilters,
      limit: 250,
      categoryKeywords: catObj?.keywords || [],
      mentionKeywords: mentionObj?.keywords || [],
      mentionId: mentionObj?.id,
    }).then((results) => {
      setWorkerSearchResults(results as GlobalSearchResult[]);
      setWorkerSearching(false);
    });
  }, [activeCloudUserId, globalIndex, deferredSearch, selectedGlobalHostTags, selectedGlobalSpeaker, selectedGlobalTag, selectedCategory, selectedMentionTarget]);

  // Server-side archive search (SpacePipe Cloud `/api/cloud/search`, Local Express, or Cloudflare Worker + D1 FTS5)
  useEffect(() => {
    const rawQuery = deferredSearch.trim();
    const parsed = extractSpeakerPrefix(rawQuery);
    const query = parsed.speaker ? parsed.query : rawQuery;
    const effectiveSpeaker = (selectedGlobalSpeaker !== 'ALL')
      ? selectedGlobalSpeaker
      : (parsed.speaker || undefined);

    const hasHostFilter = selectedGlobalHost !== 'ALL';
    const hasCategoryFilter = selectedCategory !== 'ALL';
    const hasMentionFilter = selectedMentionTarget !== 'ALL';
    const hasTagFilter = selectedGlobalTag !== 'ALL';
    const hasAnyFilter = Boolean(query || effectiveSpeaker || hasHostFilter || hasCategoryFilter || hasMentionFilter || hasTagFilter);

    if (!hasAnyFilter) {
      setServerSearchResults(null);
      setServerSearching(false);
      setSearchFallbackNotice(null);
      return;
    }

    if (activeCloudUserId) {
      let isCancelled = false;
      const controller = new AbortController();
      setServerSearching(true);
      setSearchFallbackNotice(null);

      searchCloudTranscripts(
        {
          query,
          host: selectedGlobalHost,
          speaker: effectiveSpeaker,
          tag: selectedGlobalTag,
          limit: 200,
        },
        controller.signal
      )
        .then(data => {
          if (isCancelled) return;
          if (Array.isArray(data.summaries) && data.summaries.length > 0) {
            setSummaryIndex(prev => (prev && prev.length >= data.summaries.length ? prev : data.summaries));
          }
          const releaseByTag = new Map(effectiveReleases.map((relItem) => [relItem.tag_name, relItem]));
          const mapped: GlobalSearchResult[] = (data.results || []).map((r, idx) => {
            const rel = releaseByTag.get(r.releaseTag);
            return {
              release_id: rel?.id ?? r.releaseId,
              release_tag: r.releaseTag,
              title: r.episodeTitle || rel?.name || r.releaseTag,
              published_at: r.publishedAt || rel?.published_at || '',
              audio_url: r.audioUrl || pickFullEpisodeMp3Asset(rel?.assets)?.browser_download_url || '',
              segmentIndex: idx,
              segment: {
                start: r.startSec,
                end: r.endSec,
                speaker: r.speaker,
                text: r.text,
                matchType: r.matchType,
              },
            };
          });
          if (data.partial) {
            setSearchFallbackNotice(
              `Searched your ${data.scannedSpaces ?? 40} most recent matching Spaces (${data.totalSpaces ?? 'more'} total). Narrow by host or episode to search older ones.`
            );
          } else if (data.totalMatches > mapped.length) {
            setSearchFallbackNotice(
              `Showing the first ${mapped.length.toLocaleString()} of ${data.totalMatches.toLocaleString()} matches. Narrow your query or filter by speaker/episode.`
            );
          } else {
            setSearchFallbackNotice(null);
          }
          setServerSearchResults(mapped);
          setServerSearching(false);
        })
        .catch((err: unknown) => {
          if (isCancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
          setSearchFallbackNotice((err as Error)?.message || 'Could not search your Cloud transcripts right now.');
          setServerSearchResults([]);
          setServerSearching(false);
        });

      return () => {
        isCancelled = true;
        controller.abort();
      };
    }

    const hasCloudOnlyFilters = hasHostFilter || hasCategoryFilter || hasMentionFilter;
    const canUseLocalExpress = isLocalDevEnvironment() && !hasCloudOnlyFilters && Boolean(query || effectiveSpeaker);
    const canUseCloudD1 = Boolean(CLOUD_SEARCH_API_URL);

    // Build ordered endpoints: on production (GitHub Pages) use Cloudflare D1 Worker directly;
    // on localhost use local Express unless Host/Category/Mention filters require D1 or local fails.
    const candidateEndpoints: Array<{ url: string; source: 'local' | 'd1' }> = [];
    if (canUseCloudD1 && (!canUseLocalExpress || hasCloudOnlyFilters)) {
      candidateEndpoints.push({
        url: buildCloudSearchUrl(CLOUD_SEARCH_API_URL, {
          query,
          host: selectedGlobalHost,
          speaker: effectiveSpeaker,
          tag: selectedGlobalTag,
          category: selectedCategory,
          mention: selectedMentionTarget,
          limit: 200,
        }),
        source: 'd1',
      });
    }
    if (canUseLocalExpress) {
      const params = new URLSearchParams({
        q: query,
        mode: searchEngineMode,
        limit: '100',
      });
      if (effectiveSpeaker) params.set('speaker', effectiveSpeaker);
      if (hasTagFilter) params.set('tag', selectedGlobalTag);
      candidateEndpoints.push({
        url: `/api/montage/direct/transcripts/search?${params.toString()}`,
        source: 'local',
      });
      if (canUseCloudD1 && !hasCloudOnlyFilters) {
        candidateEndpoints.push({
          url: buildCloudSearchUrl(CLOUD_SEARCH_API_URL, {
            query,
            host: selectedGlobalHost,
            speaker: effectiveSpeaker,
            tag: selectedGlobalTag,
            category: selectedCategory,
            mention: selectedMentionTarget,
            limit: 200,
          }),
          source: 'd1',
        });
      }
    }

    if (candidateEndpoints.length === 0) {
      setServerSearchResults(null);
      setServerSearching(false);
      setSearchFallbackNotice(null);
      return;
    }

    let isCancelled = false;
    const controller = new AbortController();
    setServerSearching(true);
    setSearchFallbackNotice(null);

    (async () => {
      let matchedPayload: { ok?: boolean; results?: ServerSearchHit[]; source: 'local' | 'd1' } | null = null;
      let lastErr: unknown = null;

      for (const ep of candidateEndpoints) {
        try {
          const res = await fetch(ep.url, { signal: controller.signal });
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (!res.ok || ct.includes('text/html')) throw new Error(`HTTP ${res.status}`);
          const data = await res.json() as { ok?: boolean; results?: ServerSearchHit[] };
          if (data && data.ok && Array.isArray(data.results)) {
            matchedPayload = { ...data, source: ep.source };
            break;
          }
        } catch (err: unknown) {
          if (isCancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
          lastErr = err;
        }
      }

      if (isCancelled) return;

      if (matchedPayload && Array.isArray(matchedPayload.results)) {
        const releaseByTag = new Map(effectiveReleases.map((relItem) => [relItem.tag_name, relItem]));
        const mapped: GlobalSearchResult[] = matchedPayload.results.map((r, idx) => {
          const rel = releaseByTag.get(r.releaseTag);
          return {
            release_id: rel?.id ?? (r.releaseId && r.releaseId > 0 ? r.releaseId : stableEpisodeNumericId(undefined, r.releaseTag)),
            release_tag: r.releaseTag,
            title: r.episodeTitle || rel?.name || r.releaseTag,
            published_at: r.publishedAt || rel?.published_at || '',
            audio_url: r.audioUrl || pickFullEpisodeMp3Asset(rel?.assets)?.browser_download_url || '',
            segmentIndex: idx,
            segment: {
              start: r.startSec,
              end: r.endSec,
              speaker: r.speaker,
              text: r.text,
              relevanceScore: r.relevanceScore,
              matchType: r.matchType,
              relevantSpans: r.relevantSpans,
            },
          };
        });

        if (matchedPayload.source === 'local' && searchEngineMode === 'rerank' && mapped.length > 0 && mapped[0].segment.matchType !== 'rerank') {
          setSearchFallbackNotice('Cohere Rerank API unavailable; search safely fell back to hybrid mode.');
        } else {
          setSearchFallbackNotice(null);
        }

        setServerSearchResults(mapped);
        setServerSearching(false);
        return;
      }

      console.warn('[TranscriptPanel] Server search failed, falling back to local worker:', lastErr);
      setSearchFallbackNotice('Search service unavailable; using offline local index.');
      setServerSearchResults(null);
      setServerSearching(false);
    })();

    return () => {
      isCancelled = true;
      controller.abort();
    };
  }, [activeCloudUserId, deferredSearch, searchEngineMode, selectedGlobalHost, selectedGlobalSpeaker, selectedGlobalTag, selectedCategory, selectedMentionTarget, effectiveReleases]);

  const deferredSearchAst = useMemo(() => parseGoogleQuery(deferredSearch), [deferredSearch]);
  const hasActiveDeferredSearch = useMemo(() => hasActiveQuery(deferredSearchAst), [deferredSearchAst]);

  // Non-blocking fallback search with yieldToMain() when Web Worker is unavailable
  const [syncFallbackMatches, setSyncFallbackMatches] = useState<GlobalSearchResult[]>([]);
  useEffect(() => {
    if (workerSearchResults !== null || !globalIndex) {
      setSyncFallbackMatches([]);
      return;
    }
    const rawQuery = deferredSearch.trim();
    const parsed = extractSpeakerPrefix(rawQuery);
    const speakerFilter = selectedGlobalSpeaker !== 'ALL'
      ? selectedGlobalSpeaker
      : (parsed.speaker || null);
    const tagFilter = selectedGlobalTag !== 'ALL' ? selectedGlobalTag : null;
    const isCategoryFilter = selectedCategory !== 'ALL';
    const isMentionFilter = selectedMentionTarget !== 'ALL';

    if (!hasActiveDeferredSearch && !speakerFilter && !tagFilter && !selectedGlobalHostTags && !isCategoryFilter && !isMentionFilter) {
      setSyncFallbackMatches([]);
      return;
    }

    const catObj = isCategoryFilter ? THEMATIC_CATEGORIES.find(c => c.id === selectedCategory) : null;
    const mentionObj = isMentionFilter ? MENTION_TARGETS.find(t => t.id === selectedMentionTarget) : null;
    let cancelled = false;

    (async () => {
      const results: GlobalSearchResult[] = [];
      let deadline = performance.now() + 50;

      for (const ep of globalIndex) {
        if (cancelled) return;
        if (tagFilter && ep.release_tag !== tagFilter) continue;
        if (selectedGlobalHostTags && !selectedGlobalHostTags.has(ep.release_tag)) continue;
        for (let i = 0; i < ep.segments.length; i++) {
          const seg = ep.segments[i];
          if (speakerFilter && !isNormalizedSpeakerMatch(seg.speaker, speakerFilter)) continue;

          const segTextLower = (seg.text || '').toLowerCase();
          if (catObj && catObj.keywords.length > 0) {
            if (!catObj.keywords.some(kw => segTextLower.includes(kw))) continue;
          }
          if (mentionObj && mentionObj.keywords.length > 0) {
            const isDirectArgue = !__PUBLIC_BUILD__ && ep.release_tag.includes('loganSavDeaconAngelaArgue');
            const matchesMention = mentionObj.keywords.some(kw => segTextLower.includes(kw)) ||
              (!__PUBLIC_BUILD__ && mentionObj.id === 'LOGAN' && isDirectArgue && seg.speaker.toLowerCase() === 'angela');
            if (!matchesMention) continue;
          }
          if (hasActiveDeferredSearch) {
            const searchTarget = seg._search ?? `${seg.speaker ? seg.speaker + ': ' : ''}${seg.text || ''}`;
            if (!evaluateTurnMatch(searchTarget, deferredSearchAst, { startSec: seg.start, endSec: seg.end ?? undefined })) {
              continue;
            }
          }

          results.push({
            release_id: ep.release_id,
            release_tag: ep.release_tag,
            title: ep.title,
            published_at: ep.published_at,
            audio_url: ep.audio_url,
            segment: seg,
            segmentIndex: i,
          });
          if (results.length >= 300) break;
          if (performance.now() >= deadline) {
            await yieldToMain();
            if (cancelled) return;
            deadline = performance.now() + 50;
          }
        }
        if (results.length >= 300) break;
      }
      if (!cancelled) setSyncFallbackMatches(results);
    })();

    return () => {
      cancelled = true;
    };
  }, [workerSearchResults, globalIndex, deferredSearch, hasActiveDeferredSearch, deferredSearchAst, selectedGlobalHostTags, selectedGlobalSpeaker, selectedGlobalTag, selectedCategory, selectedMentionTarget]);

  // All matches for current criteria across all episodes (prefers server search when query is active, then worker, then sync fallback)
  const globalAllMatches = serverSearchResults !== null
    ? serverSearchResults
    : (workerSearchResults !== null ? workerSearchResults : syncFallbackMatches);

  // Episode match counts across all matches (shows which episodes have matches for the selected criteria)
  const globalResultEpisodeCounts = useMemo(() => {
    const counts = new Map<string, { tag: string; title: string; count: number }>();
    globalAllMatches.forEach(r => {
      const existing = counts.get(r.release_tag);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(r.release_tag, { tag: r.release_tag, title: r.title, count: 1 });
      }
    });
    return Array.from(counts.values());
  }, [globalAllMatches]);

  const [globalDisplayLimit, setGlobalDisplayLimit] = useState<number>(200);
  const [globalResultSort, setGlobalResultSort] = useState<GlobalSearchSortMode>('relevance');
  const [globalSearchBarCollapsed, setGlobalSearchBarCollapsed] = useState<boolean>(false);

  const effectiveReleaseByTag = useMemo(() => {
    const map = new Map<string, Release>();
    for (const rel of effectiveReleases) {
      if (rel.tag_name) map.set(rel.tag_name, rel);
    }
    return map;
  }, [effectiveReleases]);

  // Reset display limit when query, filters, or sort order change
  useEffect(() => {
    setGlobalDisplayLimit(200);
  }, [deferredSearch, selectedGlobalHost, selectedGlobalSpeaker, selectedGlobalTag, selectedCategory, selectedMentionTarget, globalResultSort]);

  const sortedGlobalAllMatches = useMemo((): GlobalSearchResult[] => {
    return sortGlobalSearchResults(
      globalAllMatches,
      globalResultSort,
      item => getGlobalResultAirDate(item, summaryIndexMap, effectiveReleaseByTag).timestampMs
    );
  }, [globalAllMatches, globalResultSort, summaryIndexMap, effectiveReleaseByTag]);

  // Final paginated / sliced results for DOM performance
  const globalSearchResults = useMemo((): GlobalSearchResult[] => {
    return sortedGlobalAllMatches.slice(0, globalDisplayLimit);
  }, [sortedGlobalAllMatches, globalDisplayLimit]);

  // Auto-reset episode tag filter if it's no longer present in matching episodes
  useEffect(() => {
    if (selectedGlobalTag !== 'ALL' && globalResultEpisodeCounts.length > 0 && !globalResultEpisodeCounts.some(e => e.tag === selectedGlobalTag)) {
      setSelectedGlobalTag('ALL');
    }
  }, [globalResultEpisodeCounts, selectedGlobalTag]);

  const handlePlayGlobalResult = (res: GlobalSearchResult) => {
    const rel = effectiveReleases.find(r => r.tag_name === res.release_tag || (res.release_id > 0 && r.id === res.release_id));
    const parts = rel ? getReleaseParts(rel) : [];
    const hitPart = parts.length > 1 ? resolvePartForGlobalSec(parts, res.segment.start) : undefined;
    const baseAudioUrl = hitPart?.mp3Asset?.browser_download_url || res.audio_url;
    if (!baseAudioUrl) return;
    const partOffset = hitPart?.partStartSec ?? 0;
    const startSec = Math.max(0, res.segment.start - partOffset);
    const rawEnd = res.segment.end !== null ? Math.max(0, res.segment.end - partOffset) : startSec + 12;
    const endSec = rawEnd > startSec ? rawEnd : startSec + 12;
    const isCloudMedia = isSameOriginCloudMediaUrl(baseAudioUrl);

    if (isCloudMedia) {
      const globalSec = Math.max(0, res.segment.start);
      const relStitchedParts: StitchedAudioPart[] | undefined = parts.length > 1
        ? parts.filter(p => Boolean(p.mp3Asset?.browser_download_url)).map(p => ({
            partNumber: p.partNumber,
            label: p.label,
            audioUrl: p.mp3Asset!.browser_download_url,
            startSec: p.partStartSec ?? 0,
            endSec: p.partEndSec ?? null,
            durationSec: p.durationSec,
          }))
        : undefined;
      const nowPlaying: NowPlayingEpisode = {
        id: res.release_id,
        baseTitle: res.title,
        title: parts.length > 1 && hitPart ? `${res.title} (${hitPart.label})` : res.title,
        audioUrl: baseAudioUrl,
        parts: relStitchedParts && relStitchedParts.length > 1 ? relStitchedParts : undefined,
      };
      play(nowPlaying, globalSec);
      return;
    }

    const sliceId = `slice_${res.release_tag}_p${hitPart?.partNumber || 1}_${startSec.toFixed(1)}_${endSec.toFixed(1)}`;
    const sliceUrl = toSliceableUrl(baseAudioUrl, startSec, endSec);

    const isCurrentSlice = current?.id === sliceId || current?.audioUrl === sliceUrl;
    if (isCurrentSlice) {
      togglePlay();
      return;
    }

    const nowPlaying: NowPlayingEpisode = {
      id: sliceId,
      title: `🎙️ ${res.segment.speaker}: "${res.segment.text.slice(0, 45).trim()}…"`,
      audioUrl: sliceUrl,
      durationLabel: formatSeconds(endSec - startSec),
    };
    play(nowPlaying, 0);
  };

  const handleOpenInFullTranscript = (res: GlobalSearchResult) => {
    const rel = effectiveReleases.find(r => r.tag_name === res.release_tag || (res.release_id > 0 && r.id === res.release_id));
    const parts = rel ? getReleaseParts(rel) : [];
    const hitPart = parts.length > 1 ? resolvePartForGlobalSec(parts, res.segment.start) : undefined;
    const relStitchedParts: StitchedAudioPart[] | undefined = parts.length > 1
      ? parts.filter(p => Boolean(p.mp3Asset?.browser_download_url)).map(p => ({
          partNumber: p.partNumber,
          label: p.label,
          audioUrl: p.mp3Asset!.browser_download_url,
          startSec: p.partStartSec ?? 0,
          endSec: p.partEndSec ?? null,
          durationSec: p.durationSec,
        }))
      : undefined;
    const globalSec = Math.max(0, res.segment.start);
    const targetAudioUrl = hitPart?.mp3Asset?.browser_download_url || res.audio_url;

    let targetOffset = res.release_id === selectedId ? audioSeekOffsetSec : 0;
    if (res.release_id !== selectedId) {
      try {
        const pNum = hitPart?.partNumber ?? 1;
        const saved = localStorage.getItem(`spk_seek_offset_${res.release_id}_p${pNum}`)
          || localStorage.getItem(`spk_seek_offset_${res.release_id}`)
          || (res.release_tag ? localStorage.getItem(`spk_seek_offset_${res.release_tag}_p${pNum}`) : null)
          || (res.release_tag ? localStorage.getItem(`spk_seek_offset_${res.release_tag}`) : null);
        const parsedOffset = saved !== null ? Number.parseFloat(saved) : 0;
        if (Number.isFinite(parsedOffset)) targetOffset = parsedOffset;
      } catch { targetOffset = 0; }
    }

    targetScrollRef.current = { releaseId: res.release_id, tag: res.release_tag, sec: globalSec };
    targetScrollSecRef.current = globalSec;
    if (rel) {
      currentLoadedIdRef.current = rel.id;
      setSelectedId(rel.id);
      loadTranscript(rel, hitPart?.transcriptAsset, hitPart?.partNumber);
    }
    setSearchScope('current');
    if (targetAudioUrl) {
      const nowPlaying: NowPlayingEpisode = {
        id: res.release_id,
        baseTitle: res.title,
        title: parts.length > 1 && hitPart ? `${res.title} (${hitPart.label})` : res.title,
        audioUrl: targetAudioUrl,
        parts: relStitchedParts && relStitchedParts.length > 1 ? relStitchedParts : undefined,
      };
      const targetSeekSec = Math.max(0, globalSec + targetOffset);
      play(nowPlaying, targetSeekSec);
    }
  };

  // Binary search — O(log n) active utterance lookup isolated via selector so React only updates on turn change
  const activeUtteranceIndex = usePlayerTimeSelector((t) => {
    if (!isSelectedPartAudioActive || !utterances.length) return -1;
    return findUtteranceIndexAtTime(utterances, t.currentTime - audioSeekOffsetSec);
  });

  // ID-based comparison is filter-safe (index comparison would break under search/filter)
  const activeUtteranceId = activeUtteranceIndex >= 0 ? utterances[activeUtteranceIndex]?.id ?? null : null;

  useEffect(() => {
    if (!autoScroll || !activeUtteranceId || lastAutoScrolledUtteranceRef.current === activeUtteranceId) return;
    const fIdx = filteredUtterances.findIndex(u => u.id === activeUtteranceId);
    if (fIdx >= 0) {
      lastAutoScrolledUtteranceRef.current = activeUtteranceId;
      rowVirtualizer.scrollToIndex(fIdx, { align: 'center', behavior: 'smooth' });
    }
  }, [autoScroll, activeUtteranceId, filteredUtterances, rowVirtualizer]);

  const handlePlayUtterance = (startSec: number) => {
    if (!selectedRelease) return;
    const partForTime = episodeParts.length > 1 ? resolvePartForGlobalSec(episodeParts, startSec) : activePart;
    const targetMp3Url = partForTime?.mp3Asset?.browser_download_url || mp3Asset?.browser_download_url;
    if (!targetMp3Url) return;

    const targetIdx = filteredUtterances.findIndex(u => u.startSec >= startSec || (u.endSec !== null && u.endSec >= startSec));
    if (targetIdx >= 0) {
      rowVirtualizer.scrollToIndex(targetIdx, { align: 'center' });
    }
    if (partForTime && partForTime.partNumber !== selectedPartNum) {
      setSelectedPartNum(partForTime.partNumber);
    }
    const baseName = selectedRelease.name || selectedRelease.tag_name;
    const titleWithPart = episodeParts.length > 1 && partForTime
      ? `${baseName} (${partForTime.label})`
      : baseName;
    const nowPlaying: NowPlayingEpisode = {
      id: selectedRelease.id,
      baseTitle: baseName,
      title: titleWithPart,
      audioUrl: targetMp3Url,
      parts: stitchedParts,
    };
    const targetSeekSec = Math.max(0, startSec + audioSeekOffsetSec);
    if (current?.id !== selectedRelease.id || (!stitchedParts && current?.audioUrl !== targetMp3Url)) {
      play(nowPlaying, targetSeekSec);
    } else if (stitchedParts) {
      play(nowPlaying, targetSeekSec);
    } else {
      seek(targetSeekSec);
      if (!isPlaying) togglePlay();
    }
  };

  const handlePlayEpisodeToggle = () => {
    if (!selectedRelease || !mp3Asset) return;
    if (current?.id === selectedRelease.id && (stitchedParts || current?.audioUrl === mp3Asset.browser_download_url)) {
      togglePlay();
      return;
    }
    const baseName = selectedRelease.name || selectedRelease.tag_name;
    const titleWithPart = episodeParts.length > 1 && activePart
      ? `${baseName} (${activePart.label})`
      : baseName;
    const nowPlaying: NowPlayingEpisode = {
      id: selectedRelease.id,
      baseTitle: baseName,
      title: titleWithPart,
      audioUrl: mp3Asset.browser_download_url,
      parts: stitchedParts,
    };
    play(nowPlaying, activePart?.partStartSec ?? 0);
  };

  const handleCopyTranscript = async () => {
    if (!utterances.length) return;
    const formatted = utterances.map(u => `[${u.startLabel}${u.endLabel ? ` - ${u.endLabel}` : ''}] ${u.speaker}:\n${u.text}`).join('\n\n');
    try {
      await navigator.clipboard.writeText(formatted);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (e) { setTranscriptError(`Could not copy: ${(e as Error).message}`); }
  };

  const handleDownloadTranscript = (format: TranscriptExportFormat) => {
    if (!utterances.length || !selectedRelease) return;
    const durationMatch = selectedRelease.body?.match(/METADATA::DURATION::(\d+:\d{2}:\d{2})/);
    const durationLabel = durationMatch?.[1]
      || (transcriptMetadata.audioDurationSec && transcriptMetadata.audioDurationSec > 0
        ? formatSeconds(transcriptMetadata.audioDurationSec)
        : undefined);
    const exportFile = buildTranscriptExportFile(format, {
      episode: selectedRelease.name || selectedRelease.tag_name,
      tag: selectedRelease.tag_name,
      published_at: selectedRelease.published_at,
      utterances,
      speakerMap,
      speakerAssignments,
      turnSpeakerAssignments,
      metadata: transcriptMetadata,
      exportMeta: {
        title: selectedRelease.name || selectedRelease.tag_name,
        hostHandle: selectedHost || undefined,
        recordedDate: getEpisodeRecordedDate(selectedRelease).displayDate,
        durationLabel,
        sourceUrl: selectedRelease.html_url || undefined,
      },
    });
    triggerBlobDownload(new Blob([exportFile.content], { type: exportFile.mimeType }), exportFile.filename);
  };

  const handleDownloadSpeakerZip = useCallback(async (targetSpeaker?: string) => {
    const spk = (targetSpeaker || selectedGlobalSpeaker).trim();
    if (!spk || spk === 'ALL') return;

    setSpeakerZipLoading(true);
    setSpeakerZipError(null);
    setSpeakerZipSuccess(null);
    setSpeakerZipProgress({
      current: 0,
      total: 0,
      currentTitle: `Locating all spaces featuring ${spk}…`,
      percent: 5,
    });

    try {
      const speakerLower = spk.toLowerCase();
      let matchedEps: { release_tag: string; title: string; published_at?: string; audio_url?: string }[] = [];

      if (summaryIndex && summaryIndex.length > 0) {
        matchedEps = summaryIndex
          .filter(ep => ep.speakers && ep.speakers.some(s => isNormalizedSpeakerMatch(s, spk)))
          .map(ep => ({
            release_tag: ep.release_tag,
            title: ep.title,
            published_at: ep.published_at,
            audio_url: ep.audio_url,
          }));
      }

      if (matchedEps.length === 0 && globalIndex && globalIndex.length > 0) {
        matchedEps = globalIndex
          .filter(ep => ep.segments && ep.segments.some(seg => isNormalizedSpeakerMatch(seg.speaker, spk)))
          .map(ep => ({
            release_tag: ep.release_tag,
            title: ep.title,
            published_at: ep.published_at,
            audio_url: ep.audio_url,
          }));
      }

      if (matchedEps.length === 0) {
        throw new Error(`No recorded spaces found featuring speaker "${spk}".`);
      }

      const totalCount = matchedEps.length;
      const zipFiles: Record<string, string | Uint8Array> = {};
      const folderName = `Transcripts_${spk.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

      const allQuotes: string[] = [
        `================================================================================`,
        `ALL DIALOGUE SPOKEN BY: ${spk.toUpperCase()}`,
        `Extracted from ${totalCount} Twitter Space Episodes`,
        `Export Date: ${new Date().toLocaleString()}`,
        `================================================================================\n`,
      ];

      const indexTable: string[] = [
        `================================================================================`,
        `INDEX OF SPACES FEATURING ${spk.toUpperCase()}`,
        `Total Episodes: ${totalCount}`,
        `Generated: ${new Date().toLocaleString()}`,
        `================================================================================\n`,
      ];

      for (let i = 0; i < totalCount; i++) {
        const ep = matchedEps[i];
        const progressPct = 10 + Math.round((i / totalCount) * 80);
        setSpeakerZipProgress({
          current: i + 1,
          total: totalCount,
          currentTitle: `[${i + 1}/${totalCount}] Processing "${ep.title}"…`,
          percent: progressPct,
        });

        // 1. Get segments
        let segments: SearchIndexSegment[] = [];
        if (EPISODE_SEGMENTS_CACHE.has(ep.release_tag)) {
          segments = EPISODE_SEGMENTS_CACHE.get(ep.release_tag)!;
        } else {
          const rawText = await fetchSingleEpisodeTranscript(ep.release_tag, owner, repo);
          if (rawText) {
            try {
              const parsed = JSON.parse(rawText);
              segments = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.segments) ? parsed.segments : []);
              zipFiles[`${folderName}/raw_json/${ep.release_tag}.json`] = rawText;
            } catch {}
          }
        }

        let formattedTranscript = '';
        let speakerTurnCount = 0;

        if (segments.length > 0) {
          const header = [
            `================================================================================`,
            `Title: ${ep.title}`,
            `Release Tag: ${ep.release_tag}`,
            ep.published_at ? `Date: ${new Date(ep.published_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}` : '',
            ep.audio_url ? `Audio URL: ${ep.audio_url}` : '',
            `Featuring Speaker: ${spk}`,
            `Total Spoken Turns: ${segments.length}`,
            `================================================================================\n`,
          ].filter(Boolean).join('\n');

          const bodyLines: string[] = [];
          for (const seg of segments) {
            const timeLabel = formatSeconds(seg.start);
            const isTarget = isNormalizedSpeakerMatch(seg.speaker, spk);
            if (isTarget) speakerTurnCount++;

            bodyLines.push(`[${timeLabel}] ${seg.speaker || 'Unknown'}:`);
            bodyLines.push(`${seg.text}\n`);

            if (isTarget) {
              allQuotes.push(`[${ep.title}] [${timeLabel}]:\n${seg.text}\n`);
            }
          }

          formattedTranscript = `${header}\n${bodyLines.join('\n')}`;
          indexTable.push(`${i + 1}. [${ep.release_tag}] ${ep.title} — ${speakerTurnCount} turns by ${spk} (${segments.length} total turns)`);
        } else {
          const rel = releases.find(r => r.tag_name === ep.release_tag);
          if (rel) {
            const asset = pickTranscriptAsset(rel);
            if (asset) {
              try {
                formattedTranscript = await fetchReleaseAssetText(config.githubToken, asset, owner, repo, ep.release_tag);
              } catch {}
            }
          }
          if (!formattedTranscript) {
            formattedTranscript = `Title: ${ep.title}\nRelease: ${ep.release_tag}\nNote: Transcript could not be retrieved.\n`;
          }
          indexTable.push(`${i + 1}. [${ep.release_tag}] ${ep.title}`);
        }

        const safeTitle = (ep.title || ep.release_tag)
          .replace(/[^a-zA-Z0-9_\- ]/g, '')
          .trim()
          .replace(/\s+/g, '_')
          .slice(0, 80);
        zipFiles[`${folderName}/${ep.release_tag}_${safeTitle}.txt`] = formattedTranscript;
      }

      zipFiles[`${folderName}/00_INDEX_ALL_${spk.toUpperCase()}_SPACES.txt`] = indexTable.join('\n');
      zipFiles[`${folderName}/00_ALL_${spk.toUpperCase()}_DIALOGUE.txt`] = allQuotes.join('\n');

      setSpeakerZipProgress({
        current: totalCount,
        total: totalCount,
        currentTitle: `Generating and compressing ZIP archive…`,
        percent: 92,
      });

      const zipBlob = await createZipBlob(zipFiles);
      const zipFileName = `Transcripts_${spk.replace(/[^a-zA-Z0-9_-]/g, '_')}_(${totalCount}_Spaces).zip`;
      triggerBlobDownload(zipBlob, zipFileName);

      setSpeakerZipSuccess(`Downloaded ${zipFileName} containing all ${totalCount} transcripts!`);
      setSpeakerZipProgress(null);
    } catch (err: unknown) {
      console.error('Error generating speaker ZIP:', err);
      setSpeakerZipError(getErrorMessage(err, 'Failed to download zip file'));
      setSpeakerZipProgress(null);
    } finally {
      setSpeakerZipLoading(false);
    }
  }, [selectedGlobalSpeaker, summaryIndex, globalIndex, owner, repo, releases, config.githubToken]);

  // Load extracted audio clips manifest on mount (local studio only)
  useEffect(() => {
    if (__PUBLIC_BUILD__) return;
    const controller = new AbortController();
    fetchJsonCandidates<ExtractedClip[]>(
      [
        './clips/angela/manifest.json',
        '/clips/angela/manifest.json',
        ...(owner && repo ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/clips/angela/manifest.json`] : []),
      ],
      { signal: controller.signal, validate: d => Array.isArray(d) }
    )
      .then(hit => {
        if (!controller.signal.aborted && hit?.data) {
          setExtractedAudioClips(hit.data);
        }
      })
      .catch(err => {
        if (err?.name !== 'AbortError') {
          console.warn('Could not load audio clips manifest:', err);
        }
      });
    return () => controller.abort();
  }, [owner, repo]);

  const handleDownloadSingleClip = useCallback((clip: ExtractedClip) => {
    const downloadAnchor = document.createElement('a');
    downloadAnchor.href = `./${clip.url}`;
    downloadAnchor.download = clip.filename;
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    document.body.removeChild(downloadAnchor);
  }, []);

  const handlePlayClipAudio = useCallback((clip: ExtractedClip) => {
    const clipNum = parseInt(clip.id.replace(/\D/g, ''), 10) || 1;
    const nowPlaying: NowPlayingEpisode = {
      id: 999000 + clipNum,
      title: `⭐ [Audio Clip] ${clip.title}`,
      audioUrl: `./${clip.url}`,
    };
    play(nowPlaying, 0);
  }, [play]);

  const handleDownloadSpeakerAudioZip = useCallback(async (targetSpeaker?: string) => {
    const spk = (targetSpeaker || selectedGlobalSpeaker || (__PUBLIC_BUILD__ ? '' : 'Angela')).trim();
    setAudioZipLoading(true);
    setAudioZipError(null);
    setAudioZipSuccess(null);
    setAudioZipProgress({
      current: 1,
      total: Math.max(1, extractedAudioClips.length),
      currentTitle: __PUBLIC_BUILD__
        ? `Preparing speaker audio clips archive…`
        : `Preparing Angela audio clips archive (47 clips: 35 .wav cuts + 12 quotes)...`,
      percent: 25,
    });

    try {
      if (!__PUBLIC_BUILD__) {
        const staticZipUrl = './clips/Angela_All_Audio_Clips.zip';
        const headCheck = await fetch(staticZipUrl, { method: 'HEAD' });
        if (headCheck.ok) {
          setAudioZipProgress({
            current: 47,
            total: 47,
            currentTitle: 'Starting direct download: Angela_All_Audio_Clips_(47_Clips).zip (38.6 MB)...',
            percent: 95,
          });

          const downloadAnchor = document.createElement('a');
          downloadAnchor.href = staticZipUrl;
          downloadAnchor.download = `Angela_All_Audio_Clips_(47_Clips).zip`;
          document.body.appendChild(downloadAnchor);
          downloadAnchor.click();
          document.body.removeChild(downloadAnchor);

          setAudioZipSuccess(`Downloaded Angela_All_Audio_Clips_(47_Clips).zip containing all 47 master audio clips (38.6 MB)!`);
          setTimeout(() => setAudioZipProgress(null), 3000);
          return;
        }
      }

      // Fallback: Dynamic zip generation via fflate
      const folderName = `Audio_Clips_${spk.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const clipsToDownload = extractedAudioClips.length > 0 ? extractedAudioClips : [];
      const audioZipFiles: Record<string, string | Uint8Array> = {};

      let done = 0;
      for (const clip of clipsToDownload) {
        done++;
        setAudioZipProgress({
          current: done,
          total: clipsToDownload.length,
          currentTitle: `[${done}/${clipsToDownload.length}] Adding "${clip.filename}"...`,
          percent: 15 + Math.round((done / clipsToDownload.length) * 70),
        });
        try {
          const fileRes = await fetch(`./${clip.url}`);
          if (fileRes.ok) {
            const blobData = await fileRes.blob();
            const u8 = new Uint8Array(await blobData.arrayBuffer());
            audioZipFiles[`${folderName}/${clip.filename}`] = u8;
          }
        } catch (fErr) {
          console.warn(`Failed to add clip ${clip.filename}:`, fErr);
        }
      }

      setAudioZipProgress({
        current: clipsToDownload.length,
        total: clipsToDownload.length,
        currentTitle: 'Compressing archive…',
        percent: 90,
      });

      const zipBlob = await createZipBlob(audioZipFiles);
      const zipFileName = `Audio_Clips_${spk}_(${clipsToDownload.length}_Clips).zip`;
      triggerBlobDownload(zipBlob, zipFileName);

      setAudioZipSuccess(`Downloaded Audio_Clips_${spk} (${clipsToDownload.length} clips)!`);
      setTimeout(() => setAudioZipProgress(null), 3000);
    } catch (err: unknown) {
      console.error('Error downloading audio clips ZIP:', err);
      setAudioZipError(getErrorMessage(err, 'Failed to download audio clips'));
      setAudioZipProgress(null);
    } finally {
      setAudioZipLoading(false);
    }
  }, [selectedGlobalSpeaker, extractedAudioClips]);

  const clipMatcher = useMemo(() => buildClipMatcher(extractedAudioClips), [extractedAudioClips]);
  const getMatchingExtractedClip = useCallback(
    (res: GlobalSearchResult): ExtractedClip | null => clipMatcher.match(res.release_tag, res.segment.text),
    [clipMatcher],
  );

  const persistTranscriptList = async (sourceList: ParsedUtterance[]) => {
    if (!selectedRelease || !hasCredentials || !sourceList.length) return;
    setSavingGitHub(true);
    setSaveGitHubSuccess('');
    setSaveGitHubError('');
    try {
      const text = formatTranscriptPlainText(sourceList);
      const jsonData = JSON.stringify(
        buildTranscriptExportPayload({
          episode: selectedRelease.name || selectedRelease.tag_name,
          tag: selectedRelease.tag_name,
          published_at: selectedRelease.published_at,
          utterances: sourceList,
          speakerMap,
          speakerAssignments,
          turnSpeakerAssignments,
          metadata: transcriptMetadata,
        }),
        null,
        2,
      );
      await updateReleaseTranscriptAssets(config.githubToken, owner, repo, selectedRelease, text, jsonData);
      const syncResult = await syncSavedEpisodeTranscript({
        releaseTag: selectedRelease.tag_name,
        jsonText: jsonData,
        githubToken: config.githubToken,
      });
      // Offset is now baked into saved timestamps — clear both id and tag keys to prevent double-apply on reload
      try {
        localStorage.removeItem(`spk_offset_${selectedRelease.id}`);
        if (selectedRelease.tag_name) localStorage.removeItem(`spk_offset_${selectedRelease.tag_name}`);
      } catch {}
      setTimeOffsetSec(0);
      const syncNote = syncResult.r2Synced
        ? ' GitHub Releases and R2 edge cache are both updated immediately.'
        : (syncResult.warning ? ` (${syncResult.warning})` : '');
      setSaveGitHubSuccess(`Saved permanently to GitHub Release assets!${syncNote} All devices, downloads, and apps will now see these updates.`);
      setTimeout(() => setSaveGitHubSuccess(''), 6000);
    } catch (e: unknown) {
      setSaveGitHubError(`Failed to save to GitHub: ${getErrorMessage(e)}`);
    } finally {
      setSavingGitHub(false);
    }
  };

  const handleSaveToGitHub = async () => {
    const saveSource = partSlice.sliced ? parsedUtterances : utterances;
    if (!selectedRelease || !hasCredentials || !saveSource.length) return;
    const saveList = partSlice.sliced
      ? parsedUtterances.map(u => {
          const adjStart = Math.max(0, u.rawStartSec + timeOffsetSec);
          const adjEnd = u.rawEndSec !== null ? Math.max(0, u.rawEndSec + timeOffsetSec) : null;
          const turnKey = makeTurnOverrideKey(u.rawStartSec, u.rawEndSec, u.rawSpeaker);
          const turnOv = turnSpeakerAssignments[turnKey];
          const resolvedTurnOv = turnOv ? { ...turnOv, name: resolveSpeakerName(voiceProfiles, turnOv.name, turnOv.profileId) } : undefined;
          return {
            ...u,
            startSec: adjStart,
            endSec: adjEnd,
            startLabel: formatSeconds(adjStart),
            endLabel: adjEnd !== null ? formatSeconds(adjEnd) : '',
            speaker: resolveUtteranceSpeaker({
              turnOverride: resolvedTurnOv,
              clusterOverride: effectiveSpeakerMap[u.rawSpeaker],
              defaultName: resolveSpeakerName(
                voiceProfiles, u.speaker, typeof u.attribution?.profile_id === 'string' ? u.attribution.profile_id : undefined,
              ),
            }),
          };
        })
      : utterances;
    await persistTranscriptList(saveList);
  };

  const openFixOverlap = (utterance: ParsedUtterance) => {
    const slice = resolveTurnAudioSlice(utterance.startSec, utterance.endSec);
    if (!slice.audioUrl) return;
    const idx = utterances.findIndex(u => u.id === utterance.id);
    const contextBefore = idx > 0
      ? utterances.slice(Math.max(0, idx - 2), idx).map(u => ({ speaker: u.speaker, text: u.text }))
      : [];
    const contextAfter = idx >= 0 && idx < utterances.length - 1
      ? utterances.slice(idx + 1, idx + 3).map(u => ({ speaker: u.speaker, text: u.text }))
      : [];
    const summaryEntry = selectedRelease?.tag_name ? summaryIndexMap.get(selectedRelease.tag_name) : undefined;
    const accurateDurationSec =
      (summaryEntry?.duration_sec && summaryEntry.duration_sec > 60 ? summaryEntry.duration_sec : undefined) ||
      (transcriptMetadata.audioDurationSec && transcriptMetadata.audioDurationSec > 60 ? transcriptMetadata.audioDurationSec : undefined);
    setOverlapTarget({
      utterance,
      audioUrl: slice.audioUrl,
      startSec: slice.startSec,
      endSec: slice.endSec,
      episodeDurationSec: accurateDurationSec,
      hostHandle: selectedHost || undefined,
      contextBefore,
      contextAfter,
    });
  };

  const handleApplyOverlapFix = async (
    target: FixOverlapTarget,
    mappedTurns: MappedOverlapTurn[],
    alsoSaveToGitHub: boolean,
  ) => {
    if (!selectedRelease || !transcript.payload || transcript.releaseId !== selectedRelease.id) return;
    const previousPayload = transcript.payload;
    const targetIdx = previousPayload.utterances.findIndex(u => u.id === target.utterance.id);
    if (targetIdx < 0) return;

    // Preserve every untouched turn's sourceIndex so sidecarWords karaoke highlighting stays 100% aligned
    const replacementUtterances: ParsedUtterance[] = mappedTurns.map((mt, idx) => ({
      id: `overlap-${target.utterance.id}-${idx}-${Math.round(mt.startSec * 1000)}`,
      startSec: mt.startSec,
      endSec: mt.endSec,
      rawStartSec: mt.startSec,
      rawEndSec: mt.endSec,
      startLabel: formatSeconds(mt.startSec),
      endLabel: formatSeconds(mt.endSec),
      speaker: mt.speaker,
      rawSpeaker: mt.speaker,
      speakerVerified: true,
      sourceIndex: undefined,
      words: undefined,
      text: mt.text,
      raw: `[${formatSeconds(mt.startSec)} - ${formatSeconds(mt.endSec)}] ${mt.speaker}: ${mt.text}`,
      wordCount: mt.text.split(/\s+/).filter(Boolean).length,
    }));

    const nextUtterances = [
      ...previousPayload.utterances.slice(0, targetIdx),
      ...replacementUtterances,
      ...previousPayload.utterances.slice(targetIdx + 1),
    ];
    const nextPayload: ParsedTranscriptPayload = {
      ...previousPayload,
      utterances: nextUtterances,
    };

    setUndoOverlap({
      releaseId: selectedRelease.id,
      previousPayload,
      turnCountDiff: replacementUtterances.length - 1,
    });
    setTranscript({ releaseId: selectedRelease.id, payload: nextPayload });
    setOverlapTarget(null);

    if (alsoSaveToGitHub && hasCredentials) {
      await persistTranscriptList(nextUtterances);
    }
  };

  const stitchedTotalDuration = useMemo(() => {
    if (!stitchedParts || stitchedParts.length <= 1) return 0;
    return stitchedParts.reduce((sum, p) => {
      if (p.durationSec && p.durationSec > 0) return sum + p.durationSec;
      if (p.endSec !== null && p.endSec > p.startSec) return sum + (p.endSec - p.startSec);
      return sum;
    }, 0);
  }, [stitchedParts]);

  const episodeDuration = (stitchedTotalDuration > 0
    ? stitchedTotalDuration
    : transcriptMetadata.audioDurationSec) ||
    utterances[utterances.length - 1]?.endSec ||
    utterances[utterances.length - 1]?.startSec || 0;
  const episodeTags = selectedRelease ? (customTags[selectedRelease.tag_name] || []) : [];
  const addTag = async () => {
    if (!selectedRelease) return;
    const raw = await appDialog.prompt({
      title: 'Add Episode Tag',
      message: 'New tag for this episode:',
      placeholder: 'e.g. key-contradiction',
    });
    const tag = raw?.trim().slice(0, 40);
    if (!tag) return;
    setCustomTags(prev => ({
      ...prev,
      [selectedRelease.tag_name]: Array.from(new Set([...(prev[selectedRelease.tag_name] || []), tag]))
    }));
  };
  const askEpisodeCopilot = (instruction: string) => {
    if (!selectedRelease || !utterances.length) return;
    // Sample evenly across the entire transcript so multi-hour Spaces aren't truncated to the first 150 turns
    const maxSample = 300;
    const picked =
      utterances.length <= maxSample
        ? utterances
        : Array.from({ length: maxSample }, (_, i) =>
            utterances[Math.min(utterances.length - 1, Math.floor((i * utterances.length) / maxSample))]
          );
    const sample = picked.map(u => ({
      speaker: u.speaker, text: u.text, start: u.startSec, end: u.endSec ?? u.startSec + 5
    }));
    const context = {
      activeTab: 'transcripts' as const,
      currentEpisode: {
        releaseId: selectedRelease.id, releaseTag: selectedRelease.tag_name,
        title: selectedRelease.name || selectedRelease.tag_name,
        audioUrl: mp3Asset?.browser_download_url, speakers: uniqueDisplaySpeakers,
        segmentsSample: sample.slice(0, 40), allSegments: sample, totalTurns: utterances.length,
        durationSec: episodeDuration
      }
    };
    copilot.setContextPayload(prev => ({ ...prev, ...context }));
    void copilot.sendMessage(instruction + ' Ground your response strictly in the supplied episode transcript, label uncertainty, and cite timestamps.', context);
    copilot.activePanelNavHandler?.('ai-copilot');
  };

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="sp-approved h-full overflow-hidden flex flex-col bg-slate-950">

      {/* ── Top Header ── */}
      <div className="sp-page-heading px-4 py-3 md:px-6 border-b border-slate-800 flex items-center justify-between gap-4 flex-shrink-0 bg-slate-900/40">
        <div className="flex items-center gap-3 min-w-0">
          <h2 className="text-xl font-bold text-white tracking-tight">Transcripts</h2>
          {/* Diagnostic sync readout — only shown while playing */}
          {isPlaying && (
            <LiveSyncDiagnostic
              utterances={utterances}
              activeUtteranceIndex={activeUtteranceIndex}
              timeOffsetSec={timeOffsetSec}
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          {searchScope === 'current' && selectedRelease && (
            <div className="relative" ref={layoutMenuRef}>
              <button
                type="button"
                onClick={() => setLayoutMenuOpen(prev => !prev)}
                aria-expanded={layoutMenuOpen}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg transition-colors border border-slate-700 cursor-pointer"
                title="Toggle panels and workspace layout presets"
              >
                <Layers size={13} className="text-indigo-400" />
                <span>Layout</span>
                <ChevronDown size={12} className={`text-slate-400 transition-transform duration-150 ${layoutMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              {layoutMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-52 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl py-1.5 z-50">
                  <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">Panels</div>
                  <button
                    type="button"
                    onClick={() => updateLayout({ episodeOpen: !layout.episodeOpen })}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <span className="flex items-center gap-2"><FileText size={12} className="text-slate-400" /> Episodes Sidebar</span>
                    <span className={`text-[11px] font-semibold ${layout.episodeOpen ? 'text-indigo-400' : 'text-slate-500'}`}>{layout.episodeOpen ? 'On' : 'Off'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => updateLayout({ inspectorOpen: !layout.inspectorOpen })}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <span className="flex items-center gap-2"><PanelRightOpen size={12} className="text-slate-400" /> Inspector Panel</span>
                    <span className={`text-[11px] font-semibold ${layout.inspectorOpen ? 'text-indigo-400' : 'text-slate-500'}`}>{layout.inspectorOpen ? 'On' : 'Off'}</span>
                  </button>
                  <div className="border-t border-slate-800 my-1" />
                  <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">Presets</div>
                  {([
                    ['full', 'Full workspace'],
                    ['compact', 'Compact navigation'],
                    ['no-episodes', 'Hide episode list'],
                    ['no-inspector', 'Hide inspector'],
                    ['minimal', 'Minimal / focus'],
                  ] as Array<[TranscriptLayoutPreset, string]>).map(([presetId, label]) => (
                    <button
                      key={presetId}
                      type="button"
                      onClick={() => { applyPreset(presetId); setLayoutMenuOpen(false); }}
                      className="w-full text-left px-3 py-1.5 text-xs text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      {label}
                    </button>
                  ))}
                  <div className="border-t border-slate-800 my-1" />
                  <button
                    type="button"
                    onClick={() => { resetLayout(); setLayoutMenuOpen(false); }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <RotateCcw size={12} /> Reset Layout
                  </button>
                </div>
              )}
            </div>
          )}

          {!demoMode && (
            <button
              type="button"
              onClick={() => {
                if (selectedRelease) {
                  copilot.setContextPayload(prev => ({
                    ...prev,
                    activeTab: 'transcripts',
                    currentEpisode: {
                      releaseId: selectedRelease.id,
                      releaseTag: selectedRelease.tag_name,
                      title: selectedRelease.name || selectedRelease.tag_name,
                      audioUrl: mp3Asset?.browser_download_url,
                      speakers: Array.from(new Set(utterances.map(u => u.speaker))),
                      segmentsSample: utterances.slice(0, 30).map(u => ({
                        speaker: u.speaker,
                        text: u.text,
                        start: u.startSec,
                        end: u.endSec || u.startSec + 5,
                      })),
                      allSegments: utterances.slice(0, 150).map(u => ({
                        speaker: u.speaker,
                        text: u.text,
                        start: u.startSec,
                        end: u.endSec || u.startSec + 5,
                      })),
                      totalTurns: utterances.length,
                      durationSec: utterances[utterances.length - 1]?.endSec || utterances[utterances.length - 1]?.startSec || 0,
                    },
                  }));
                }
                if (copilot.activePanelNavHandler) {
                  copilot.activePanelNavHandler('ai-copilot');
                }
              }}
              className="flex items-center gap-2 px-3.5 py-2 text-xs font-semibold bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white rounded-lg transition-all shadow-md shadow-indigo-600/20 cursor-pointer"
              title="Ask AI Copilot about this transcript and extract soundbites"
            >
              <Bot size={14} />
              <span>Ask Copilot</span>
            </button>
          )}

          <button onClick={() => fetchReleases(true)} disabled={loading || !canFetchReleases}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 rounded-lg transition-colors border border-slate-700 cursor-pointer">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {!hasCredentials && (
        <div className="hidden sm:flex mx-4 md:mx-10 my-2 px-3.5 py-2 bg-indigo-950/40 border border-indigo-500/30 rounded-lg items-center justify-between gap-3 text-xs text-indigo-300 flex-shrink-0">
          <div className="flex items-center gap-2">
            <Globe size={14} className="text-indigo-400 flex-shrink-0" />
            <span>Showing {effectiveReleases.length} episodes{loaded ? ' (synced with GitHub Releases)' : ' from transcript archive'}. Add a GitHub Token in settings to rename speakers or dispatch jobs.</span>
          </div>
        </div>
      )}

      {canFetchReleases && error && (
        <div className="mx-4 md:mx-10 my-2 flex items-center gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs flex-shrink-0">
          <AlertCircle size={14} className="text-rose-400 flex-shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => fetchReleases(true)} disabled={loading} className="text-xs text-rose-200 underline hover:text-white disabled:opacity-50 cursor-pointer">
            {loading ? 'Retrying…' : 'Retry'}
          </button>
          <button type="button" onClick={() => setError('')} aria-label="Dismiss error" className="p-0.5 text-rose-300/70 hover:text-white cursor-pointer">
            <X size={13} />
          </button>
        </div>
      )}

      {(summaryLoading || (globalIndexLoading && !summaryIndex)) && effectiveReleases.length === 0 && (
        <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-slate-400">
          <Loader size={28} className="animate-spin text-indigo-400 mb-3" />
          <p className="text-sm font-medium text-slate-300">Loading transcript database…</p>
        </div>
      )}

      {effectiveReleases.length === 0 && !summaryLoading && !globalIndexLoading && (
        <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
          <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl mb-4"><FileText size={28} className="text-slate-400" /></div>
          <p className="text-slate-300 text-sm font-medium">
            {cloudUser ? 'No Cloud Spaces Yet' : 'No Transcripts or Episodes Found'}
          </p>
          <p className="text-slate-400 text-xs mt-1 max-w-sm">
            {cloudUser
              ? 'Paste an X Space link or upload audio in Ingest—new Spaces automatically transcribe on parallel GPUs with speaker labels.'
              : 'Sign in with Google to transcribe your own Spaces, or ensure transcripts_summary_index.json is loaded.'}
          </p>
        </div>
      )}

      {effectiveReleases.length > 0 && (
        <div className="sp-shell flex-1 flex min-h-0">
          {!layout.episodeOpen && <button type="button" className="sp-reopen" onClick={() => updateLayout({episodeOpen:true})} title="Show episode browser" aria-label="Show episode browser"><PanelLeftOpen size={15}/></button>}
          {/* ── Sidebar ── */}
          {layout.episodeOpen && <div className="sp-rail" style={{width:layout.episodeWidth}}>
              <div className="sp-rail-head">
                <div className="sp-rail-headline">
                  <span>Episodes</span>
                  <button type="button" title="Hide episode browser" onClick={() => updateLayout({episodeOpen:false})} className="text-slate-400 hover:text-white cursor-pointer"><PanelLeftClose size={16}/></button>
                </div>
                <label className="sp-rail-search">
                  <Search size={14}/>
                  <input
                    aria-label="Filter episodes or host"
                    placeholder="Filter episodes or @host..."
                    value={episodeQuery}
                    onChange={e => {setEpisodeQuery(e.target.value);setSidebarDisplayLimit(50);}}
                  />
                  {episodeQuery && (
                    <button type="button" onClick={() => setEpisodeQuery('')} className="text-slate-400 hover:text-white cursor-pointer" aria-label="Clear episode filter">
                      <X size={12}/>
                    </button>
                  )}
                </label>
                <div className="sp-filter-pills" role="group" aria-label="Episode status filter">
                  <button
                    type="button"
                    className={episodeFilter==='all'?'active':''}
                    onClick={() => {setEpisodeFilter('all');setSidebarDisplayLimit(50);}}
                    title={`All episodes (${effectiveReleases.length})`}
                  >
                    All <span className="opacity-70">{effectiveReleases.length}</span>
                  </button>
                  <button
                    type="button"
                    className={episodeFilter==='ready'?'active':''}
                    onClick={() => {setEpisodeFilter('ready');setSidebarDisplayLimit(50);}}
                    title={`Transcript ready (${readyCount})`}
                  >
                    Ready <span className="opacity-70">{readyCount}</span>
                  </button>
                  <button
                    type="button"
                    className={episodeFilter==='audio'?'active':''}
                    onClick={() => {setEpisodeFilter('audio');setSidebarDisplayLimit(50);}}
                    title={`Audio only (${effectiveReleases.length - readyCount})`}
                  >
                    Audio <span className="opacity-70">{effectiveReleases.length - readyCount}</span>
                  </button>
                </div>

                <div className="sp-filter-people" role="group" aria-label="Filter episodes by host or speaker">
                  <button
                    type="button"
                    className={sidebarDrawer === 'hosts' || selectedSidebarHost !== 'ALL' ? 'active' : ''}
                    onClick={() => setSidebarDrawer(prev => prev === 'hosts' ? 'none' : 'hosts')}
                    aria-expanded={sidebarDrawer === 'hosts'}
                    title="Filter episodes by Space host"
                  >
                    <User size={11} className="flex-shrink-0" />
                    <span className="truncate">{selectedSidebarHost !== 'ALL' ? formatHostLabel(selectedSidebarHost) : 'Hosts'}</span>
                  </button>
                  <button
                    type="button"
                    className={sidebarDrawer === 'speaker' || selectedSidebarSpeaker !== 'ALL' ? 'active-speaker' : ''}
                    onClick={() => setSidebarDrawer(prev => prev === 'speaker' ? 'none' : 'speaker')}
                    aria-expanded={sidebarDrawer === 'speaker'}
                    title="Filter transcripts by speaker appearing in them"
                  >
                    <Users size={11} className="flex-shrink-0" />
                    <span className="truncate">{selectedSidebarSpeaker !== 'ALL' ? selectedSidebarSpeaker : 'Speaker'}</span>
                  </button>
                </div>

                <div className="sp-sort-row" role="group" aria-label="Sort transcripts by date">
                  <button
                    type="button"
                    className={episodeSortBy === 'aired' ? 'active' : ''}
                    aria-pressed={episodeSortBy === 'aired'}
                    onClick={() => { setEpisodeSortBy('aired'); setSidebarDisplayLimit(50); }}
                    title="Sort by the date each episode originally aired"
                  >
                    Date Aired
                  </button>
                  <button
                    type="button"
                    className={episodeSortBy === 'downloaded' ? 'active' : ''}
                    aria-pressed={episodeSortBy === 'downloaded'}
                    onClick={() => { setEpisodeSortBy('downloaded'); setSidebarDisplayLimit(50); }}
                    title="Sort by the date each episode was downloaded into the app"
                  >
                    Downloaded
                  </button>
                  <button
                    type="button"
                    className="sp-sort-dir"
                    onClick={() => { setEpisodeSortOrder(prev => prev === 'desc' ? 'asc' : 'desc'); setSidebarDisplayLimit(50); }}
                    title={episodeSortOrder === 'desc' ? 'Newest first (click for oldest first)' : 'Oldest first (click for newest first)'}
                    aria-label={episodeSortOrder === 'desc' ? 'Newest first, switch to oldest first' : 'Oldest first, switch to newest first'}
                  >
                    {episodeSortOrder === 'desc' ? <ArrowDown size={12} /> : <ArrowUp size={12} />}
                  </button>
                </div>

                {/* Active Host Pill */}
                {selectedSidebarHost !== 'ALL' && (
                  <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-indigo-950/60 border border-indigo-500/40 text-xs">
                    <span className="flex items-center gap-1.5 min-w-0 text-indigo-200 font-medium truncate">
                      <User size={12} className="text-indigo-400 flex-shrink-0" />
                      <span className="truncate">{formatHostLabel(selectedSidebarHost)}</span>
                    </span>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedGlobalHost(selectedSidebarHost);
                          setSearchScope('all');
                          loadGlobalIndex();
                        }}
                        className="px-1.5 py-0.5 text-[10px] font-semibold bg-indigo-600/40 hover:bg-indigo-600 text-indigo-100 rounded transition-colors cursor-pointer"
                        title={`Search transcripts across all Spaces hosted by @${selectedSidebarHost}`}
                      >
                        Search
                      </button>
                      <button
                        type="button"
                        onClick={() => { setSelectedSidebarHost('ALL'); setSidebarDisplayLimit(50); }}
                        className="p-0.5 text-slate-400 hover:text-white rounded cursor-pointer"
                        title="Clear host filter"
                        aria-label="Clear host filter"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                )}

                {/* Active Speaker Pill */}
                {selectedSidebarSpeaker !== 'ALL' && (
                  <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-950/50 border border-emerald-500/40 text-xs">
                    <span className="flex items-center gap-1.5 min-w-0 text-emerald-200 font-medium truncate">
                      <Users size={12} className="text-emerald-400 flex-shrink-0" />
                      <span className="truncate">{selectedSidebarSpeaker}</span>
                    </span>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedGlobalSpeaker(selectedSidebarSpeaker);
                          setSearchScope('all');
                          loadGlobalIndex();
                        }}
                        className="px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-600/40 hover:bg-emerald-600 text-emerald-100 rounded transition-colors cursor-pointer"
                        title={`Search all spoken turns by ${selectedSidebarSpeaker}`}
                      >
                        Search
                      </button>
                      <button
                        type="button"
                        onClick={() => { setSelectedSidebarSpeaker('ALL'); setSidebarDisplayLimit(50); }}
                        className="p-0.5 text-slate-400 hover:text-white rounded cursor-pointer"
                        title="Clear speaker filter"
                        aria-label="Clear speaker filter"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Host Picker Drawer */}
                {sidebarDrawer === 'hosts' && (
                  <div className="min-w-0 w-full overflow-hidden bg-slate-950/90 border border-slate-800 rounded-lg p-2 space-y-2">
                    <div className="relative">
                      <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                      <input
                        type="text"
                        aria-label="Find a host"
                        placeholder={`Find host (${sidebarHosts.length})...`}
                        value={sidebarHostQuery}
                        onChange={e => setSidebarHostQuery(e.target.value)}
                        className="w-full pl-7 pr-6 py-1 bg-slate-900 border border-slate-800 rounded text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                      />
                      {sidebarHostQuery && (
                        <button
                          type="button"
                          onClick={() => setSidebarHostQuery('')}
                          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                          aria-label="Clear host search"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    <div className="max-h-48 overflow-y-auto space-y-0.5 pr-0.5">
                      <button
                        type="button"
                        onClick={() => { setSelectedSidebarHost('ALL'); setSidebarDrawer('none'); setSidebarDisplayLimit(50); }}
                        className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs transition-colors cursor-pointer ${
                          selectedSidebarHost === 'ALL'
                            ? 'bg-indigo-600/30 text-white font-semibold'
                            : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                        }`}
                      >
                        <span>All Hosts</span>
                        <span className="text-[11px] text-slate-400">{effectiveReleases.length}</span>
                      </button>
                      {sidebarHosts
                        .filter(h => matchesHostQuery(h.handle, sidebarHostQuery))
                        .map(h => {
                          const isPicked = selectedSidebarHost.toLowerCase() === h.handle.toLowerCase();
                          const knownName = resolveHostDisplayName(h.handle);
                          return (
                            <button
                              type="button"
                              key={h.handle}
                              onClick={() => {
                                setSelectedSidebarHost(isPicked ? 'ALL' : h.handle);
                                setSidebarDrawer('none');
                                setSidebarDisplayLimit(50);
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded text-xs transition-colors cursor-pointer ${
                                isPicked
                                  ? 'bg-indigo-600 text-white font-semibold'
                                  : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                              }`}
                            >
                              <span className="truncate min-w-0 flex items-center gap-1.5">
                                <span className="truncate">@{h.handle}</span>
                                {knownName && knownName.toLowerCase() !== h.handle.toLowerCase() && (
                                  <span className={`text-[10px] px-1.5 py-0.5 rounded flex-shrink-0 ${isPicked ? 'bg-indigo-500/50 text-white' : 'bg-slate-800 text-slate-400'}`}>
                                    {knownName}
                                  </span>
                                )}
                              </span>
                              <span className={`text-[11px] flex-shrink-0 ${isPicked ? 'text-indigo-100' : 'text-slate-400'}`}>
                                {h.totalCount}
                              </span>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}

                {/* Inline Speaker Picker Drawer */}
                {sidebarDrawer === 'speaker' && (
                  <div className="min-w-0 w-full overflow-hidden bg-slate-950/90 border border-emerald-500/30 rounded-lg p-2 space-y-2">
                    <div className="relative">
                      <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                      <input
                        type="text"
                        aria-label="Find a speaker"
                        placeholder={`Find speaker (${sidebarSpeakers.length})...`}
                        value={sidebarSpeakerQuery}
                        onChange={e => setSidebarSpeakerQuery(e.target.value)}
                        className="w-full pl-7 pr-6 py-1 bg-slate-900 border border-slate-800 rounded text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                      {sidebarSpeakerQuery && (
                        <button
                          type="button"
                          onClick={() => setSidebarSpeakerQuery('')}
                          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                          aria-label="Clear speaker search"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    <div className="max-h-48 overflow-y-auto space-y-0.5 pr-0.5">
                      <button
                        type="button"
                        onClick={() => { setSelectedSidebarSpeaker('ALL'); setSidebarDrawer('none'); setSidebarDisplayLimit(50); }}
                        className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs transition-colors cursor-pointer ${
                          selectedSidebarSpeaker === 'ALL'
                            ? 'bg-emerald-600/30 text-white font-semibold'
                            : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                        }`}
                      >
                        <span>All Speakers</span>
                        <span className="text-[11px] text-slate-400">{readyCount}</span>
                      </button>
                      {sidebarSpeakers
                        .filter(s => !sidebarSpeakerQuery.trim() || s.name.toLowerCase().includes(sidebarSpeakerQuery.trim().toLowerCase()))
                        .slice(0, 120)
                        .map(s => {
                          const isPicked = selectedSidebarSpeaker.toLowerCase() === s.name.toLowerCase();
                          return (
                            <button
                              type="button"
                              key={s.name}
                              onClick={() => {
                                setSelectedSidebarSpeaker(isPicked ? 'ALL' : s.name);
                                setSidebarDrawer('none');
                                setSidebarDisplayLimit(50);
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded text-xs transition-colors cursor-pointer ${
                                isPicked
                                  ? 'bg-emerald-600 text-white font-semibold'
                                  : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                              }`}
                            >
                              <span className="truncate">{s.name}</span>
                              <span className={`text-[11px] flex-shrink-0 ${isPicked ? 'text-emerald-100' : 'text-slate-400'}`}>
                                {s.episodeCount}
                              </span>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}
              </div>
              <div className="sp-rail-scroll">
            {/* Compact Global Search shortcut */}
            <div className="px-2.5 py-2 bg-slate-900/60 border-b border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setSearchScope('all');
                  loadGlobalIndex();
                  if (typeof window !== 'undefined' && window.innerWidth < 640) {
                    updateLayout({ episodeOpen: false, inspectorOpen: false });
                  }
                }}
                className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors flex items-center justify-between gap-2 cursor-pointer border ${
                  searchScope === 'all'
                    ? 'bg-indigo-600/20 border-indigo-500/60 text-white'
                    : 'bg-slate-900/90 hover:bg-slate-800/90 border-slate-800 text-slate-300 hover:text-white'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Globe size={14} className={searchScope === 'all' ? 'text-indigo-300 flex-shrink-0' : 'text-indigo-400 flex-shrink-0'} />
                  <span className="text-xs font-semibold truncate">Search All Transcripts</span>
                </span>
                <ArrowRight size={13} className={searchScope === 'all' ? 'text-indigo-300 flex-shrink-0' : 'text-slate-500 flex-shrink-0'} />
              </button>
            </div>

            <div className="px-3 py-2 bg-slate-900/50 border-b border-slate-800 flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider truncate">
                {[
                  selectedSidebarHost !== 'ALL' ? `@${selectedSidebarHost}` : null,
                  selectedSidebarSpeaker !== 'ALL' ? selectedSidebarSpeaker : null,
                ].filter(Boolean).join(' · ') || 'Episodes'} ({shownEpisodes.length})
              </span>
            </div>
            {shownEpisodes.slice(0, sidebarDisplayLimit).map(release => {
              const hasTxt = transcriptAvailable(release);
              const isSelected = searchScope === 'current' && selectedId === release.id;
              const isPlayingThis = current?.id === release.id && isPlaying;
              const epProgress = getEpisodeWorkProgress(release);
              return (
                <button key={release.tag_name || release.id} onClick={() => {
                  setSearchScope('current');
                  if (typeof window !== 'undefined' && window.innerWidth < 640) {
                    updateLayout({ episodeOpen: false, inspectorOpen: false });
                  }
                  if (selectedId === release.id && (transcriptLoading || (transcript.releaseId === release.id && parsedUtterances.length > 0))) return;
                  loadTranscript(release);
                }}
                  onPointerEnter={() => scheduleSidebarPrefetch(release)}
                  onFocus={() => scheduleSidebarPrefetch(release)}
                  onPointerLeave={cancelSidebarPrefetch}
                  className={`sp-rail-card w-full text-left p-3.5 transition-all flex items-start gap-3 group relative cursor-pointer ${isSelected ? 'bg-indigo-600/15 border-l-4 border-l-indigo-500 text-white' : 'hover:bg-slate-900/80 text-slate-300'}`}>
                  <div className={`mt-0.5 w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${
                    epProgress
                      ? epProgress.phase === 'downloading'
                        ? 'bg-sky-500/15 text-sky-400'
                        : 'bg-emerald-500/15 text-emerald-400'
                      : isPlayingThis
                        ? 'bg-indigo-500 text-white animate-pulse'
                        : isSelected
                          ? 'bg-indigo-500/20 text-indigo-400'
                          : 'bg-slate-800 text-slate-400 group-hover:text-slate-300'
                  }`}>
                    {epProgress ? (
                      <Loader size={13} className="animate-spin" />
                    ) : isPlayingThis ? (
                      <Volume2 size={13} />
                    ) : (
                      <FileText size={13} />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-semibold truncate ${isSelected ? 'text-white font-bold' : 'text-slate-300'}`}>{release.name || release.tag_name}</p>
                    <div className="sp-rail-meta flex items-center gap-2 mt-1 flex-wrap">
                      {(() => {
                        const airedDate = getEpisodeRecordedDate(release);
                        const downloadedDate = getEpisodeDownloadedDate(release);
                        const isDownloadedSort = episodeSortBy === 'downloaded';
                        return (
                          <span
                            className="text-[11px] text-slate-400"
                            title={`Originally aired ${airedDate.displayDate} · Downloaded ${downloadedDate.displayDate}`}
                          >
                            {isDownloadedSort ? `Added ${downloadedDate.displayDate}` : airedDate.displayDate}
                          </span>
                        );
                      })()}
                      {(() => {
                        const host = getEpisodeHost(release);
                        return host ? (
                          <span className="inline-flex items-center gap-0.5 text-[11px] font-medium text-slate-300 truncate max-w-[130px]" title={`Host: @${host}`}>
                            <span className="text-slate-500 font-normal">by</span>
                            <span className="text-indigo-300 font-semibold truncate">@{host}</span>
                          </span>
                        ) : null;
                      })()}
                      {!epProgress && (
                        hasTxt
                          ? <span className="px-1.5 py-0.5 bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded text-[11px] font-medium">Transcript Ready</span>
                          : <span className="px-1.5 py-0.5 bg-slate-800 text-slate-400 rounded text-[11px]">Audio Only</span>
                      )}
                    </div>
                    {epProgress && (
                      <EpisodeProgressBar
                        progress={epProgress}
                        episodeTitle={release.name || release.tag_name}
                        variant="compact"
                      />
                    )}
                  </div>
                </button>
              );
            })}
            {shownEpisodes.length > sidebarDisplayLimit && (
              <div className="p-3 bg-slate-900/60 border-t border-slate-800 text-center">
                <button
                  type="button"
                  onClick={() => setSidebarDisplayLimit(prev => Math.min(shownEpisodes.length, prev + 50))}
                  className="w-full py-2 px-3 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 hover:text-white rounded-lg border border-slate-700 transition-colors cursor-pointer"
                >
                  Show More Episodes ({shownEpisodes.length - sidebarDisplayLimit} remaining)
                </button>
              </div>
            )}
            {shownEpisodes.length === 0 && <div className="sp-empty">No episodes match your filters.</div>}
              </div>
          </div>}
          {layout.episodeOpen && <div className="sp-resizer" role="separator" tabIndex={0} aria-label="Resize episode browser" aria-orientation="vertical" aria-valuemin={220} aria-valuemax={440} aria-valuenow={layout.episodeWidth} onPointerDown={e => startPanelResize('episode',e)} onKeyDown={e => onResizeKeyboard('episode',e)} />}

          {/* ── Main View ── */}
          <div className="sp-main flex-1 flex flex-col min-w-0 bg-slate-950">
            {searchScope === 'all' ? (
              <div className="flex-1 flex flex-col min-h-0 bg-slate-950">
                <div className="sm:hidden flex items-center justify-between gap-2 px-2.5 py-2 bg-slate-900/95 border-b border-slate-800/90 shrink-0">
                  <button
                    type="button"
                    onClick={() => updateLayout({ episodeOpen: true, inspectorOpen: false })}
                    className="inline-flex items-center gap-1.5 px-2.5 min-h-[36px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 cursor-pointer shrink-0"
                  >
                    <PanelLeftOpen size={14} className="text-indigo-400" />
                    <span>Episodes</span>
                  </button>
                  <span className="text-xs font-semibold text-slate-300 truncate">
                    {globalSearchBarCollapsed && search.trim()
                      ? `"${search.trim()}" (${globalAllMatches.length.toLocaleString()})`
                      : 'Search All Transcripts'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setGlobalSearchBarCollapsed(prev => !prev)}
                    aria-expanded={!globalSearchBarCollapsed}
                    className={`inline-flex items-center gap-1 px-2.5 min-h-[36px] rounded-lg text-xs font-semibold border cursor-pointer shrink-0 transition-colors ${
                      globalSearchBarCollapsed
                        ? 'bg-indigo-600/25 border-indigo-500/50 text-indigo-200 hover:bg-indigo-600/35'
                        : 'bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700'
                    }`}
                  >
                    <span>{globalSearchBarCollapsed ? 'Show bar' : 'Hide bar'}</span>
                    {globalSearchBarCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                  </button>
                </div>
                {/* Global Search Header / Filter Bar */}
                <TranscriptSearchBar
                  search={search}
                  setSearch={setSearch}
                  searchScope={searchScope}
                  setSearchScope={setSearchScope}
                  loadGlobalIndex={loadGlobalIndex}
                  selectedRelease={selectedRelease || null}
                  summaryIndex={summaryIndex}
                  globalIndex={globalIndex}
                  totalGlobalSegments={totalGlobalSegments}
                  globalIndexLoading={globalIndexLoading}
                  isGlobalFilteringActive={isGlobalFilteringActive}
                  matchCount={globalAllMatches.length}
                  episodeMatchCount={globalResultEpisodeCounts.length}
                  serverSearching={serverSearching}
                  workerSearching={workerSearching}
                  searchEngineMode={searchEngineMode}
                  setSearchEngineMode={setSearchEngineMode}
                  searchFallbackNotice={searchFallbackNotice}
                  setSearchFallbackNotice={setSearchFallbackNotice}
                  selectedGlobalHost={selectedGlobalHost}
                  setSelectedGlobalHost={setSelectedGlobalHost}
                  allArchiveHosts={allArchiveHosts}
                  filteredGlobalEpisodes={filteredGlobalEpisodes}
                  selectedGlobalTag={selectedGlobalTag}
                  setSelectedGlobalTag={setSelectedGlobalTag}
                  selectedGlobalSpeaker={selectedGlobalSpeaker}
                  setSelectedGlobalSpeaker={setSelectedGlobalSpeaker}
                  allArchiveSpeakers={allArchiveSpeakers}
                  selectedMentionTarget={selectedMentionTarget}
                  setSelectedMentionTarget={setSelectedMentionTarget}
                  selectedCategory={selectedCategory}
                  setSelectedCategory={setSelectedCategory}
                  selectedSpeakerEpisodeCount={selectedSpeakerEpisodeCount}
                  speakerZipLoading={speakerZipLoading}
                  audioZipLoading={audioZipLoading}
                  handleDownloadSpeakerZip={handleDownloadSpeakerZip}
                  handleDownloadSpeakerAudioZip={handleDownloadSpeakerAudioZip}
                  onClearAllFilters={clearAllGlobalFilters}
                  resultSort={globalResultSort}
                  setResultSort={setGlobalResultSort}
                  collapsed={globalSearchBarCollapsed}
                  onToggleCollapse={() => setGlobalSearchBarCollapsed(prev => !prev)}
                  isCloudUser={Boolean(activeCloudUserId)}
                />

                {!globalSearchBarCollapsed && (
                  (!__PUBLIC_BUILD__ && search.trim().toLowerCase().includes('angela') && selectedGlobalSpeaker !== 'Angela') ||
                  speakerZipProgress || speakerZipSuccess || speakerZipError ||
                  audioZipProgress || audioZipSuccess || audioZipError ||
                  (!__PUBLIC_BUILD__ && selectedGlobalSpeaker.toLowerCase() === 'angela' && extractedAudioClips.length > 0) ||
                  (isGlobalFilteringActive && activeResultsView === 'turns' && (globalResultEpisodeCounts.length > 1 || selectedGlobalTag !== 'ALL'))
                ) && (
                <div className="px-4 md:px-6 py-2 bg-slate-900/90 border-b border-slate-800/80 space-y-2.5 flex-shrink-0">

                  {/* Smart Banner if searching for 'angela' while not filtered to Angela */}
                  {!__PUBLIC_BUILD__ && search.trim().toLowerCase().includes('angela') && selectedGlobalSpeaker !== 'Angela' && (
                    <div className="flex items-center justify-between p-2.5 px-3.5 bg-emerald-950/40 border border-emerald-500/30 rounded-xl text-xs text-emerald-200 shadow-sm gap-2">
                      <div className="flex items-center gap-2">
                        <Users size={13} className="text-emerald-400 flex-shrink-0" />
                        <span>Looking for <strong>Angela</strong>? Filter all {angelaEpisodeCount} spaces featuring her and download transcripts or audio clips.</span>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <button
                          onClick={() => {
                            setSelectedGlobalSpeaker('Angela');
                            if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
                          }}
                          className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold rounded-lg text-xs cursor-pointer transition-colors"
                        >
                          Select Angela
                        </button>
                        <button
                          onClick={() => handleDownloadSpeakerZip('Angela')}
                          disabled={speakerZipLoading}
                          className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded-lg text-xs cursor-pointer transition-colors flex items-center gap-1 border border-slate-700"
                        >
                          <FileText size={11} className="text-emerald-400" />
                          Transcripts .zip
                        </button>
                        <button
                          onClick={() => handleDownloadSpeakerAudioZip('Angela')}
                          disabled={audioZipLoading}
                          className="px-2.5 py-1 bg-emerald-700 hover:bg-emerald-600 text-white font-semibold rounded-lg text-xs cursor-pointer transition-colors flex items-center gap-1 shadow-sm"
                        >
                          <Headphones size={11} />
                          Audio Clips .zip
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Speaker and Audio ZIP Progress & Status Banners */}
                  <TranscriptExportBar
                    speakerZipProgress={speakerZipProgress}
                    speakerZipSuccess={speakerZipSuccess}
                    setSpeakerZipSuccess={setSpeakerZipSuccess}
                    speakerZipError={speakerZipError}
                    setSpeakerZipError={setSpeakerZipError}
                    audioZipProgress={audioZipProgress}
                    audioZipSuccess={audioZipSuccess}
                    setAudioZipSuccess={setAudioZipSuccess}
                    audioZipError={audioZipError}
                    setAudioZipError={setAudioZipError}
                  />

                  {/* Results View Mode Toggle (All Spoken Turns vs Master Audio Clips Archive) */}
                  {!__PUBLIC_BUILD__ && selectedGlobalSpeaker.toLowerCase() === 'angela' && extractedAudioClips.length > 0 && (
                    <div className="flex items-center justify-between gap-3 p-2 bg-slate-950/80 border border-emerald-500/30 rounded-xl flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1">
                          <Layers size={11} className="text-emerald-400" /> Mode:
                        </span>
                        <button
                          onClick={() => setActiveResultsView('turns')}
                          className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                            activeResultsView === 'turns'
                              ? 'bg-slate-800 border border-slate-700 text-white shadow-sm ring-1 ring-slate-600'
                              : 'bg-slate-900/60 border border-slate-800 text-slate-400 hover:text-white'
                          }`}
                        >
                          <FileText size={11} />
                          <span>All Spoken Turns ({globalAllMatches.length.toLocaleString()})</span>
                        </button>
                        <button
                          onClick={() => setActiveResultsView('clips')}
                          className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                            activeResultsView === 'clips'
                              ? 'bg-emerald-600 border border-emerald-500 text-white shadow-md ring-1 ring-emerald-400'
                              : 'bg-emerald-950/40 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-900/50 hover:text-white'
                          }`}
                        >
                          <Headphones size={11} className="text-emerald-300" />
                          <span>Angela Audio Clips Archive ({extractedAudioClips.length} Master Cuts)</span>
                          <span className="px-1.5 py-0.2 bg-emerald-950/80 text-[11px] rounded-full text-emerald-200 font-mono">
                            38.6 MB
                          </span>
                        </button>
                      </div>

                      <button
                        onClick={() => handleDownloadSpeakerAudioZip('Angela')}
                        disabled={audioZipLoading}
                        className="flex items-center gap-1.5 px-3 py-1 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white rounded-lg text-xs font-semibold shadow-sm transition-all cursor-pointer whitespace-nowrap ml-auto"
                        title="Download all 47 master audio clips of Angela as a single ZIP archive (.wav & .mp3, 38.6 MB)"
                      >
                        <Download size={11} className={audioZipLoading ? 'animate-bounce' : ''} />
                        <span>Download All Audio Clips (.zip)</span>
                      </button>
                    </div>
                  )}

                  {/* Episode Match Pills (if multiple episodes have results) */}
                  {isGlobalFilteringActive && activeResultsView === 'turns' && (globalResultEpisodeCounts.length > 1 || selectedGlobalTag !== 'ALL') && (
                    <div className="flex items-center gap-2 overflow-x-auto pb-1 pt-0.5 text-xs">
                      <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex-shrink-0">
                        Episodes ({globalResultEpisodeCounts.length}):
                      </span>
                      <button
                        onClick={() => setSelectedGlobalTag('ALL')}
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex-shrink-0 transition-colors cursor-pointer ${
                          selectedGlobalTag === 'ALL'
                            ? 'bg-indigo-600 text-white shadow-sm'
                            : 'bg-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        All ({globalAllMatches.length})
                      </button>
                      {globalResultEpisodeCounts.map(ep => (
                        <button
                          key={ep.tag}
                          onClick={() => setSelectedGlobalTag(ep.tag)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-medium flex-shrink-0 transition-colors cursor-pointer border ${
                            selectedGlobalTag === ep.tag
                              ? 'bg-indigo-600/30 border-indigo-500/60 text-white shadow-sm'
                              : 'bg-slate-900/80 border-slate-800 text-slate-400 hover:text-white hover:border-slate-700'
                          }`}
                        >
                          <span className="font-semibold">{ep.title}</span>
                          <span className="ml-1 text-slate-400 opacity-80">({ep.count})</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                )}

                {/* Global Feed Content */}
                <div className="flex-1 overflow-y-auto p-4 md:p-6 bg-slate-950">
                  {globalIndexError && (
                    <div className="max-w-2xl mx-auto p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs shadow-lg space-y-2">
                      <p className="font-semibold flex items-center gap-2"><AlertCircle size={15} className="text-rose-400" /> Could not load search index</p>
                      <p className="opacity-90 pl-6">{globalIndexError}</p>
                      <div className="pl-6 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setGlobalIndex(null);
                            globalIndexAttemptedKeyRef.current = null;
                            void loadGlobalIndex(true);
                          }}
                          className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-xs font-semibold cursor-pointer transition-colors"
                        >
                          Retry Loading Index
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Empty Search State: Discovery & Topics */}
                  {!isGlobalFilteringActive && (
                    <div className="max-w-5xl mx-auto space-y-6 py-2">
                      {/* Browse by Space Host */}
                      {allArchiveHosts.length > 0 && (
                        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-4 space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-xs font-bold text-slate-300 uppercase tracking-wider">
                              <User size={13} className="text-indigo-400" />
                              <span>Top Space Hosts</span>
                            </div>
                            <span className="text-[11px] text-slate-400">
                              Click a host to search or browse their Spaces
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {allArchiveHosts.slice(0, 12).map(h => {
                              const knownName = resolveHostDisplayName(h.handle);
                              return (
                                <button
                                  type="button"
                                  key={h.handle}
                                  onClick={() => {
                                    setSelectedGlobalHost(h.handle);
                                    if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
                                  }}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-950 hover:bg-indigo-600/20 border border-slate-800 hover:border-indigo-500/50 rounded-lg text-xs text-slate-200 hover:text-white transition-colors cursor-pointer"
                                >
                                  <span className="text-indigo-300 font-semibold">@{h.handle}</span>
                                  {knownName && knownName.toLowerCase() !== h.handle.toLowerCase() && (
                                    <span className="text-[11px] text-slate-400">· {knownName}</span>
                                  )}
                                  <span className="text-[11px] text-slate-500">{h.indexedCount}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Popular topics (hidden in Cloud mode so users only see their own library) */}
                      {!activeCloudUserId && (
                        <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-4 space-y-2.5">
                          <div className="flex items-center gap-2 text-xs font-bold text-slate-300 uppercase tracking-wider">
                            <Sparkles size={13} className="text-amber-400" />
                            <span>Suggested Searches</span>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {POPULAR_SEARCH_TOPICS.map(topic => (
                              <button
                                type="button"
                                key={topic}
                                onClick={() => setSearch(topic)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-950 hover:bg-indigo-600/20 border border-slate-800 hover:border-indigo-500/40 rounded-lg text-xs text-slate-300 hover:text-white transition-colors cursor-pointer"
                              >
                                <Search size={11} className="text-slate-500" />
                                <span>{topic}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Featured Speaker Archive & Bulk Downloads */}
                      {(!activeCloudUserId || allArchiveSpeakers.length > 0) && (
                      <div className="bg-slate-900/60 border border-emerald-500/25 rounded-xl p-4 space-y-3">
                        <div className="flex items-center justify-between text-xs font-bold text-slate-300 uppercase tracking-wider flex-wrap gap-2">
                          <div className="flex items-center gap-2">
                            <Users size={14} className="text-emerald-400" />
                            <span>{activeCloudUserId ? 'Top Speakers in Your Spaces' : 'Featured Speaker Archives'}</span>
                          </div>
                          <span className="text-[11px] text-slate-400 normal-case font-normal">
                            {activeCloudUserId ? 'Jump directly to any speaker across your library' : 'Browse speaker turns or download complete ZIP archives'}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                          {/* Angela Highlight Card (Local Studio Only) */}
                          {!__PUBLIC_BUILD__ && !demoMode && (
                            <div className="p-3.5 bg-slate-900 border border-emerald-500/40 rounded-xl space-y-2.5 hover:border-emerald-400 transition-colors">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold text-emerald-100 text-sm flex items-center gap-1.5">
                                  <Star size={13} className="text-amber-400 fill-amber-400/30" />
                                  <span>Angela</span>
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[11px] font-semibold px-2 py-0.5 bg-emerald-500/20 text-emerald-300 rounded-md">
                                    {angelaEpisodeCount} {angelaEpisodeCount === 1 ? 'space' : 'spaces'}
                                  </span>
                                  <span className="text-[11px] font-semibold px-2 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-md flex items-center gap-1">
                                    <Headphones size={10} /> 47 clips
                                  </span>
                                </div>
                              </div>
                              <p className="text-[11px] text-slate-400">
                                Browse all dialogue featuring Angela, export {angelaEpisodeCount} transcripts, or download all 47 audio clips.
                              </p>
                              <div className="flex items-center gap-2 pt-1 flex-wrap">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedGlobalSpeaker('Angela');
                                    if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
                                  }}
                                  className="flex-1 min-w-[70px] py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-xs font-semibold text-center cursor-pointer transition-colors"
                                >
                                  View Turns
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDownloadSpeakerZip('Angela')}
                                  disabled={speakerZipLoading}
                                  className="flex-1 min-w-[85px] py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-lg text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors"
                                  title="Download all text transcripts in one ZIP"
                                >
                                  <FileText size={11} className="text-emerald-400" />
                                  <span>Transcripts</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDownloadSpeakerAudioZip('Angela')}
                                  disabled={audioZipLoading}
                                  className="flex-1 min-w-[95px] py-1.5 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors"
                                  title="Download all 47 master audio clips of Angela in one ZIP"
                                >
                                  <Headphones size={11} />
                                  <span>Audio Clips</span>
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Top Other Speakers — sorted by episode count descending */}
                          {[...allArchiveSpeakers]
                            .filter(s =>
                              (__PUBLIC_BUILD__ || demoMode || s.name.toLowerCase() !== 'angela') &&
                              !isGenericSpeakerLabel(s.name) &&
                              s.name.trim().length > 2
                            )
                            .sort((a, b) => b.episodeCount - a.episodeCount || b.count - a.count)
                            .slice(0, demoMode ? 3 : 2)
                            .map(spk => (
                            <div key={spk.name} className="p-3.5 bg-slate-950/60 border border-slate-800 rounded-xl space-y-2 hover:border-slate-700 transition-colors flex flex-col justify-between">
                              <div className="space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-bold text-slate-200 text-sm truncate">{spk.name}</span>
                                  <span className="text-[11px] font-semibold px-2 py-0.5 bg-slate-800 text-slate-300 rounded-md flex-shrink-0">
                                    {spk.episodeCount} {spk.episodeCount === 1 ? 'space' : 'spaces'}
                                  </span>
                                </div>
                                <p className="text-[11px] text-slate-400">
                                  Spoken turns across {spk.episodeCount} archived {spk.episodeCount === 1 ? 'space' : 'spaces'}.
                                </p>
                              </div>
                              <div className="flex items-center gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedGlobalSpeaker(spk.name);
                                    if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
                                  }}
                                  className="flex-1 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-xs font-semibold text-center cursor-pointer transition-colors"
                                >
                                  View Turns
                                </button>
                                {!activeCloudUserId && (
                                  <button
                                    type="button"
                                    onClick={() => handleDownloadSpeakerZip(spk.name)}
                                    disabled={speakerZipLoading}
                                    className="flex-1 py-1.5 bg-slate-800 hover:bg-emerald-600 text-slate-300 hover:text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors"
                                  >
                                    <Download size={11} />
                                    <span>Download .zip</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                      )}

                      {/* Episode Directory Overview */}
                      <div className="space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
                            Indexed Space Library ({summaryIndex?.length || globalIndex?.length || 0} Episodes)
                          </span>
                          <span className="text-[11px] text-slate-400">
                            {totalGlobalSegments.toLocaleString()} total spoken turns
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {(summaryIndex || globalIndex || []).map(ep => {
                            const epHost = getIndexEpisodeHost(ep);
                            return (
                              <div
                                key={ep.release_tag}
                                onClick={() => {
                                  const rel = effectiveReleases.find(r => r.tag_name === ep.release_tag || (ep.release_id > 0 && r.id === ep.release_id));
                                  if (rel) {
                                    setSelectedId(rel.id);
                                    loadTranscript(rel);
                                    setSearchScope('current');
                                  }
                                }}
                                className="sp-directory-card p-3.5 rounded-xl bg-slate-900/40 border border-slate-800/80 hover:bg-slate-900 hover:border-indigo-500/40 transition-colors cursor-pointer group flex items-start justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <h4 className="text-xs font-bold text-slate-200 group-hover:text-white truncate">
                                    {ep.title || ep.release_tag}
                                  </h4>
                                  <p className="text-[11px] text-slate-400 mt-1 flex items-center gap-2 flex-wrap">
                                    <span>{getEpisodeRecordedDate({ tag_name: ep.release_tag, name: ep.title, published_at: ep.published_at }).displayDate}</span>
                                    {epHost && (
                                      <>
                                        <span>•</span>
                                        <span className="text-indigo-300 font-medium">@{epHost}</span>
                                      </>
                                    )}
                                    <span>•</span>
                                    <span className="text-slate-300 font-medium">{(ep.segment_count || ep.segments?.length || 0).toLocaleString()} turns</span>
                                  </p>
                                </div>
                                <ArrowRight size={13} className="text-slate-500 group-hover:text-indigo-400 transition-colors flex-shrink-0 mt-1" />
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Loading State when globalIndex or Cloud search is fetching */}
                  {isGlobalFilteringActive && (globalIndexLoading || (activeCloudUserId && serverSearching && globalSearchResults.length === 0)) && (
                    <div className="flex flex-col items-center justify-center py-20 text-center max-w-md mx-auto space-y-3">
                      <Loader size={32} className="animate-spin text-indigo-400" />
                      <p className="text-sm font-semibold text-slate-200">
                        Loading dialogue segments…
                      </p>
                      <p className="text-xs text-slate-400">
                        Searching across recorded Twitter Spaces
                        {selectedGlobalHost !== 'ALL' ? ` hosted by @${selectedGlobalHost}` : ''}
                        {selectedGlobalSpeaker !== 'ALL' ? ` for "${selectedGlobalSpeaker}"` : ''}…
                      </p>
                    </div>
                  )}

                  {/* Active Filtering: 0 matches */}
                  {isGlobalFilteringActive && !globalIndexLoading && !(activeCloudUserId && serverSearching) && globalSearchResults.length === 0 && (
                    <div className="flex flex-col items-center justify-center py-24 text-center text-slate-400 max-w-md mx-auto">
                      <Search size={36} className="mb-3 text-slate-500" />
                      <p className="text-sm font-semibold text-slate-300">
                        {selectedGlobalHost !== 'ALL' && search.trim()
                          ? `No turns match "${search}" in Spaces hosted by @${selectedGlobalHost}.`
                          : selectedGlobalHost !== 'ALL'
                          ? `No indexed turns loaded yet for Spaces hosted by @${selectedGlobalHost}.`
                          : selectedGlobalSpeaker !== 'ALL' && search.trim()
                          ? `No turns match "${search}" spoken by ${selectedGlobalSpeaker}.`
                          : selectedGlobalSpeaker !== 'ALL'
                          ? `No turns found for speaker "${selectedGlobalSpeaker}".`
                          : `No turns match "${search}" across all ${summaryIndex?.length || globalIndex?.length || 0} transcripts.`}
                      </p>
                      <p className="text-xs text-slate-400 mt-1.5">
                        Try clearing one of your active filters or checking spelling.
                      </p>
                      <div className="flex items-center gap-2 mt-4 flex-wrap justify-center">
                        {search && (
                          <button
                            type="button"
                            onClick={() => setSearch('')}
                            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                          >
                            Clear Search Term
                          </button>
                        )}
                        {selectedGlobalHost !== 'ALL' && (
                          <button
                            type="button"
                            onClick={() => setSelectedGlobalHost('ALL')}
                            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                          >
                            Reset Host Filter
                          </button>
                        )}
                        {selectedGlobalSpeaker !== 'ALL' && (
                          <button
                            type="button"
                            onClick={() => setSelectedGlobalSpeaker('ALL')}
                            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                          >
                            Reset Speaker Filter
                          </button>
                        )}
                        {selectedGlobalTag !== 'ALL' && (
                          <button
                            type="button"
                            onClick={() => setSelectedGlobalTag('ALL')}
                            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                          >
                            All Episodes
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Active Filtering: Results List */}
                  {isGlobalFilteringActive && globalSearchResults.length > 0 && (
                    <div className="max-w-4xl mx-auto space-y-3.5 pb-24">
                      {/* Summary Banner */}
                      <div className="flex items-center justify-between p-3.5 bg-indigo-950/40 border border-indigo-500/20 rounded-xl text-xs text-indigo-200 flex-wrap gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-white">
                            Showing {globalSearchResults.length.toLocaleString()} of {globalAllMatches.length.toLocaleString()} spoken turns
                          </span>
                          {selectedGlobalHost !== 'ALL' && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-200 border border-indigo-500/40 text-[11px] font-medium">
                              <User size={10} /> @{selectedGlobalHost}
                            </span>
                          )}
                          {selectedGlobalSpeaker !== 'ALL' && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[11px] font-medium">
                              <Users size={10} /> {selectedGlobalSpeaker}
                            </span>
                          )}
                          {search.trim() && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 text-[11px] font-medium">
                              <Search size={10} /> "{search.trim()}"
                            </span>
                          )}
                          {selectedGlobalTag !== 'ALL' ? (
                            <span className="text-slate-400">in selected episode</span>
                          ) : (
                            <span className="text-slate-400">
                              across {globalResultEpisodeCounts.length} episode{globalResultEpisodeCounts.length !== 1 ? 's' : ''}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 ml-auto flex-shrink-0 flex-wrap">
                          <label className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900/90 border border-slate-700/80 text-[11px] text-slate-300">
                            <ArrowUpDown size={11} className="text-indigo-400 flex-shrink-0" />
                            <select
                              aria-label="Sort results by original episode air date"
                              value={globalResultSort}
                              onChange={e => setGlobalResultSort(e.target.value as GlobalSearchSortMode)}
                              className="bg-transparent text-[11px] text-slate-200 focus:outline-none cursor-pointer"
                            >
                              <option value="relevance" className="bg-slate-900 text-white">Relevance</option>
                              <option value="air-date-desc" className="bg-slate-900 text-white">Air Date: Newest</option>
                              <option value="air-date-asc" className="bg-slate-900 text-white">Air Date: Oldest</option>
                            </select>
                          </label>
                          <button
                            type="button"
                            onClick={clearAllGlobalFilters}
                            className="text-xs text-indigo-400 hover:text-white underline cursor-pointer"
                          >
                            Clear all filters
                          </button>
                        </div>
                      </div>

                      {!__PUBLIC_BUILD__ && activeResultsView === 'clips' && selectedGlobalSpeaker.toLowerCase() === 'angela' ? (
                        <div className="space-y-3">
                          <div className="p-4 bg-slate-900 border border-emerald-500/40 rounded-xl shadow-lg flex items-center justify-between flex-wrap gap-3">
                            <div className="space-y-1">
                              <div className="flex items-center gap-2">
                                <span className="p-1.5 bg-emerald-500/20 text-emerald-300 rounded-lg">
                                  <Headphones size={18} />
                                </span>
                                <h3 className="font-bold text-white text-base">Angela Maggard — Master Audio Clips Archive</h3>
                                <span className="px-2 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-xs font-semibold rounded-full">
                                  {filteredClips.length} Clips
                                </span>
                              </div>
                              <p className="text-xs text-slate-300 max-w-2xl">
                                Extracted high-fidelity audio cuts ({filteredClips.filter(c => c.format === 'wav').length} lossless WAV space cuts + {filteredClips.filter(c => c.format === 'mp3').length} producer MP3 quote drops). Total archive size: 38.6 MB.
                              </p>
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <button
                                onClick={() => handleDownloadSpeakerAudioZip('Angela')}
                                disabled={audioZipLoading}
                                className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-semibold rounded-lg text-xs flex items-center gap-2 shadow-md cursor-pointer transition-all"
                                title="Download complete zip of all 47 audio clips"
                              >
                                <Download size={14} className={audioZipLoading ? 'animate-bounce' : ''} />
                                <span>{audioZipLoading ? 'Downloading…' : 'Download All Clips (.zip)'}</span>
                              </button>
                              <button
                                onClick={() => handleDownloadSpeakerZip('Angela')}
                                disabled={speakerZipLoading}
                                className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold rounded-lg text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
                                title="Download complete zip of all 19 text transcripts"
                              >
                                <FileText size={13} className="text-emerald-400" />
                                <span>Download Transcripts (.zip)</span>
                              </button>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 gap-3">
                            {filteredClips.map((clip, cIdx) => {
                              const isPlayingThisClip = current?.audioUrl === `./${clip.url}` && isPlaying;
                              return (
                                <div
                                  key={clip.id}
                                  className={`p-4 rounded-xl border transition-all ${
                                    isPlayingThisClip
                                      ? 'bg-emerald-950/40 border-emerald-500/80 shadow-xl ring-1 ring-emerald-500/40'
                                      : 'bg-slate-900/60 border-slate-800 hover:border-emerald-500/40 hover:bg-slate-900'
                                  }`}
                                >
                                  <div className="flex items-start justify-between gap-3 mb-2 flex-wrap">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 font-mono text-[11px] font-bold border border-emerald-500/30">
                                        #{String(cIdx + 1).padStart(2, '0')}
                                      </span>
                                      <span className="font-semibold text-slate-200 text-xs truncate max-w-md">
                                        {clip.title}
                                      </span>
                                      <span className="px-2 py-0.5 rounded-md bg-slate-800 text-slate-400 text-[11px] font-bold uppercase">
                                        {clip.format} • {Math.round((clip.size_bytes || 0) / 1024)} KB
                                      </span>
                                      {clip.timestamp && (
                                        <span className="text-[11px] text-slate-400 font-mono">
                                          ⏱ {clip.timestamp}
                                        </span>
                                      )}
                                    </div>

                                    <div className="flex items-center gap-1.5 ml-auto">
                                      <button
                                        onClick={() => handlePlayClipAudio(clip)}
                                        className={`flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                                          isPlayingThisClip
                                            ? 'bg-emerald-500 text-white shadow'
                                            : 'bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30'
                                        }`}
                                      >
                                        {isPlayingThisClip ? <Pause size={11} /> : <Play size={11} className="translate-x-0.5" />}
                                        <span>{isPlayingThisClip ? 'Pause' : 'Play'}</span>
                                      </button>
                                      <button
                                        onClick={() => handleDownloadSingleClip(clip)}
                                        className="flex items-center gap-1 px-3 py-1 bg-slate-800 hover:bg-emerald-600 text-slate-300 hover:text-white rounded-lg text-xs font-semibold transition-colors border border-slate-700 cursor-pointer shadow-sm"
                                        title={`Download ${clip.filename}`}
                                      >
                                        <Download size={11} />
                                        <span>Download .{clip.format}</span>
                                      </button>
                                      {!demoMode && (
                                        <button
                                          onClick={() => {
                                            addClip({
                                              title: clip.title,
                                              quote: clip.quote || clip.title,
                                              speaker: 'Angela',
                                              sourceTitle: clip.space_title || 'Angela Space Audio Clip',
                                              sourceTag: clip.space_tag,
                                              audioUrl: `./${clip.url}`,
                                              startSec: 0,
                                              endSec: 30,
                                              category: 'threat',
                                              severity: 9,
                                            });
                                          }}
                                          className="flex items-center gap-1 px-3 py-1 bg-indigo-500/20 hover:bg-indigo-600 text-indigo-300 hover:text-white rounded-lg text-xs font-semibold transition-colors border border-indigo-500/40 cursor-pointer shadow-sm"
                                          title="Add clip into Montage Reel"
                                        >
                                          <Film size={11} className="text-indigo-400" />
                                          <span>+ Reel</span>
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  <p className="text-sm text-slate-100 font-medium italic leading-relaxed pl-2 border-l-2 border-emerald-500/60 my-2">
                                    "{clip.quote}"
                                  </p>

                                  {clip.space_title && (
                                    <div className="text-[11px] text-slate-400 flex items-center gap-1.5 mt-2">
                                      <Radio size={11} className="text-emerald-400" />
                                      <span>From Space: <strong className="text-slate-300">{clip.space_title}</strong></span>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <>
                          {globalSearchResults.map((res, idx) => {
                          const theme = getSpeakerTheme(res.segment.speaker, effectiveSavedSpeakers);
                          const matchedClip = getMatchingExtractedClip(res);
                          const startSec = Math.max(0, res.segment.start);
                          const endSec = res.segment.end !== null && res.segment.end > startSec ? res.segment.end : startSec + 12;
                          const sliceId = `slice_${res.release_tag}_p1_${startSec.toFixed(1)}_${endSec.toFixed(1)}`;
                          const isSlicePlaying = current?.id === sliceId || (typeof current?.id === 'string' && current.id.startsWith(`slice_${res.release_tag}_`) && current.id.includes(`_${startSec.toFixed(1)}_`));
                          const isTrackCandidate = isPlaying && (
                            (matchedClip && current?.audioUrl === `./${matchedClip.url}`) ||
                            isSlicePlaying ||
                            current?.id === res.release_id
                          );
                          const isPlayingThis = isTrackCandidate;
                          const initialChar = res.segment.speaker.replace(/^Speaker\s+/i, '').trim().charAt(0).toUpperCase() || 'S';

                          return (
                            <div
                              key={`${res.release_tag}-${res.segmentIndex}-${idx}`}
                              style={{ contentVisibility: 'auto', containIntrinsicSize: '120px' }}
                              className={`group flex items-start gap-3.5 p-4 rounded-xl border transition-all relative ${
                                isPlayingThis
                                  ? 'bg-indigo-950/40 border-indigo-500/80 shadow-xl ring-1 ring-indigo-500/40'
                                  : 'bg-slate-900/50 border-slate-800/80 hover:bg-slate-900 hover:border-slate-700/80 hover:shadow-md'
                              }`}
                            >
                              {/* Speaker Avatar */}
                              <div
                                className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs flex-shrink-0 shadow-sm mt-0.5 ${theme.avatar}`}
                                title={res.segment.speaker}
                              >
                                {theme.avatarUrl ? (
                                  <img src={theme.avatarUrl} alt={res.segment.speaker} className="w-full h-full object-cover rounded-xl" onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }} />
                                ) : theme.emoji ? (
                                  <span className="text-base select-none">{theme.emoji}</span>
                                ) : (
                                  <span>{initialChar}</span>
                                )}
                              </div>

                              {/* Content */}
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    {/* Episode badge + original air date */}
                                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-800/90 text-slate-300 text-[11px] font-semibold border border-slate-700/60 max-w-xs truncate">
                                      <Radio size={10} className="text-indigo-400 flex-shrink-0" />
                                      <span className="truncate">{res.title}</span>
                                    </span>
                                    <span
                                      className="text-[11px] text-slate-400 font-medium"
                                      title="Original episode air date"
                                    >
                                      {getGlobalResultAirDate(res, summaryIndexMap, effectiveReleaseByTag).displayDate}
                                    </span>

                                    {/* Speaker pill */}
                                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-xs font-semibold ${theme.badge}`}>
                                      {theme.emoji ? <span className="text-xs">{theme.emoji}</span> : <span className={`w-1.5 h-1.5 rounded-full ${theme.dot}`} />}
                                      <span>{res.segment.speaker}</span>
                                    </span>

                                    {/* Rerank 5 / Match Type Pill */}
                                    {res.segment.matchType === 'rerank' && (
                                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/30 text-[10px] font-mono text-amber-300 shadow-sm" title="Reranked with Cohere Rerank 5">
                                        <Sparkles size={9} className="text-amber-400" />
                                        <span>Rerank 5</span>
                                        {res.segment.relevantSpans && res.segment.relevantSpans.length > 0 && (
                                          <span className="text-amber-400/80 font-normal">· Focus</span>
                                        )}
                                        {res.segment.relevanceScore !== undefined && (
                                          <span className="text-slate-400 font-normal">({res.segment.relevanceScore.toFixed(3)})</span>
                                        )}
                                      </span>
                                    )}
                                    {res.segment.matchType && res.segment.matchType !== 'rerank' && (
                                      <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-slate-800 text-slate-400 text-[10px] font-mono capitalize">
                                        {res.segment.matchType}
                                      </span>
                                    )}

                                    {/* Verified Audio Clip Badge */}
                                    {matchedClip && (
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-950/90 border border-emerald-500/50 text-[11px] font-bold text-emerald-300 shadow-sm" title={`Verified extracted audio clip: ${matchedClip.filename}`}>
                                        <Sparkles size={9} className="text-emerald-400" />
                                        <span>Audio Clip ({matchedClip.format?.toUpperCase()})</span>
                                      </span>
                                    )}

                                    {/* Timestamp seek button */}
                                    <button
                                      onClick={() => handlePlayGlobalResult(res)}
                                      className="inline-flex items-center gap-1 text-[11px] font-mono font-medium px-2 py-0.5 rounded-md bg-slate-800/80 hover:bg-indigo-500/20 text-slate-400 hover:text-indigo-300 border border-slate-700/60 transition-colors cursor-pointer"
                                      title="Seek to timestamp"
                                    >
                                      <Play size={9} className="text-indigo-400 fill-indigo-400/40" />
                                      <span>{formatSeconds(res.segment.start)}</span>
                                      {res.segment.end !== null && <span className="text-slate-400 font-normal"> – {formatSeconds(res.segment.end)}</span>}
                                    </button>
                                  </div>

                                  {/* Action buttons */}
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {matchedClip && (
                                      <button
                                        onClick={() => handleDownloadSingleClip(matchedClip)}
                                        className="flex items-center gap-1 px-2.5 py-1 bg-emerald-950/60 hover:bg-emerald-900/80 text-emerald-300 hover:text-white rounded-lg text-xs font-semibold transition-colors border border-emerald-500/40 cursor-pointer shadow-sm"
                                        title={`Download extracted audio clip: ${matchedClip.filename}`}
                                      >
                                        <Download size={11} className="text-emerald-400" />
                                        <span>Download Clip ({matchedClip.format?.toUpperCase()})</span>
                                      </button>
                                    )}

                                    <button
                                      onClick={() => {
                                        if (matchedClip) {
                                          handlePlayClipAudio(matchedClip);
                                        } else {
                                          handlePlayGlobalResult(res);
                                        }
                                      }}
                                      className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                                        isPlayingThis
                                          ? 'bg-indigo-500 text-white shadow'
                                          : 'bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30'
                                      }`}
                                      title={matchedClip ? `Listen to isolated audio clip: ${matchedClip.title}` : "Listen to this moment"}
                                    >
                                      {isPlayingThis ? <Pause size={11} /> : <Play size={11} className="translate-x-0.5" />}
                                      <span>{isPlayingThis ? 'Pause' : 'Play'}</span>
                                    </button>

                                    <button
                                      onClick={() => handleOpenInFullTranscript(res)}
                                      className="flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white rounded-lg text-xs font-medium transition-colors border border-slate-700 cursor-pointer"
                                      title="Open this episode's full transcript at this moment"
                                    >
                                      <FileText size={11} />
                                      <span>Open Transcript</span>
                                    </button>

                                    <button
                                      onClick={() => openQuickSlicer({
                                        speaker: res.segment.speaker,
                                        quote: res.segment.text,
                                        sourceTitle: res.title,
                                        sourceTag: res.release_tag,
                                        audioUrl: res.audio_url,
                                        startSec: res.segment.start,
                                        endSec: res.segment.end !== null && res.segment.end > res.segment.start ? res.segment.end : res.segment.start + 15,
                                        words: res.segment.words,
                                      })}
                                      className="flex items-center gap-1 px-2.5 py-1 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 hover:text-white rounded-lg text-xs font-medium transition-colors border border-amber-500/30 cursor-pointer"
                                      title="Fine-tune boundaries and slice audio clip"
                                    >
                                      <Scissors size={11} className="text-amber-400" />
                                      <span>Slice</span>
                                    </button>

                                    {!demoMode && (
                                      <button
                                        onClick={() => handleAddTurnToMontage(
                                          res.segment.speaker,
                                          res.segment.text,
                                          res.segment.start,
                                          res.segment.end,
                                          res.audio_url,
                                          res.title,
                                          res.release_tag
                                        )}
                                        className="flex items-center gap-1 px-2.5 py-1 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 hover:text-white rounded-lg text-xs font-medium transition-colors border border-indigo-500/30 cursor-pointer"
                                        title="Add turn directly to Montage Reel Builder"
                                      >
                                        <Film size={11} className="text-indigo-400" />
                                        <span>+ Reel</span>
                                      </button>
                                    )}
                                  </div>
                                </div>

                              {/* Highlighted text */}
                              <GlobalSearchLiveText
                                res={res}
                                isTrackCandidate={Boolean(isTrackCandidate)}
                                isSlicePlaying={isSlicePlaying}
                                isPlaying={isPlaying}
                                audioSeekOffsetSec={audioSeekOffsetSec}
                                search={search}
                                onSeekSlice={(relSec) => {
                                  seek(relSec);
                                  if (!isPlaying) togglePlay();
                                }}
                                onPlayResult={handlePlayGlobalResult}
                              />
                            </div>
                          </div>
                        );
                      })}

                      {/* Load More Button */}
                      {globalAllMatches.length > globalSearchResults.length && (
                        <div className="pt-4 pb-12 flex flex-col items-center justify-center gap-2">
                          <p className="text-xs text-slate-400">
                            Showing {globalSearchResults.length.toLocaleString()} of {globalAllMatches.length.toLocaleString()} turns
                          </p>
                          <button
                            onClick={() => setGlobalDisplayLimit(prev => prev + 200)}
                            className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-bold transition-all shadow-lg hover:scale-105 cursor-pointer flex items-center gap-2"
                          >
                            <span>Load More Turns (+200)</span>
                            <ChevronDown size={14} />
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
                </div>
              </div>
            ) : (
              !selectedRelease ? (
                hasCredentials && shownEpisodes.length === 0 && !loading ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-6 sm:p-10">
                    <div className="max-w-lg w-full p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-4 text-left">
                      <div className="space-y-1">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                          Optional Level-Up · Free Cloud AI
                        </span>
                        <h3 className="text-base font-bold text-white">
                          Turn on automatic searchable transcripts (2 min)
                        </h3>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          No episodes or transcripts are in <span className="font-mono text-slate-200">{owner}/{repo}</span> yet. Once you archive your first Space in Command Center, SpacePipe can automatically transcribe and label speakers for free using Kaggle or Hugging Face.
                        </p>
                      </div>
                      <ol className="text-xs text-slate-300 space-y-1.5 list-decimal pl-4 leading-relaxed">
                        <li>
                          Open your repository&apos;s <strong className="text-white">Actions Secrets</strong> page on GitHub below.
                        </li>
                        <li>
                          Add free <code className="bg-slate-800 px-1 rounded text-indigo-300">KAGGLE_USERNAME</code> &amp; <code className="bg-slate-800 px-1 rounded text-indigo-300">KAGGLE_KEY</code> (recommended), or <code className="bg-slate-800 px-1 rounded text-indigo-300">HF_TOKEN</code>.
                        </li>
                        <li>
                          Archive any Space — its clickable, searchable transcript appears right here automatically.
                        </li>
                      </ol>
                      <div className="flex flex-wrap items-center gap-2.5 pt-1">
                        <a
                          href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/secrets/actions/new`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors"
                        >
                          <span>Add Free AI Secret on GitHub</span>
                          <ExternalLink size={13} />
                        </a>
                        <button
                          type="button"
                          onClick={() => { setSearchScope('all'); loadGlobalIndex(); }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium transition-colors cursor-pointer"
                        >
                          <Globe size={13} />
                          <span>Search All Transcripts</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
                    <ChevronDown size={28} className="text-slate-500 mb-3 rotate-90" />
                    <p className="text-slate-400 text-sm mb-3">Select an episode from the sidebar to view its transcript</p>
                    <button
                      onClick={() => { setSearchScope('all'); loadGlobalIndex(); }}
                      className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-lg cursor-pointer transition-all hover:scale-105"
                    >
                      <Globe size={13} /> Or Search All Transcripts
                    </button>
                  </div>
                )
              ) : (
                <>
                  {/* Compact Mobile Episode Bar (gives phones ~80% vertical space for reading) */}
                  <div className="sm:hidden flex items-center gap-1.5 px-2.5 py-2 bg-slate-900/95 border-b border-slate-800/90 shrink-0">
                    <button
                      type="button"
                      onClick={() => updateLayout({ episodeOpen: true, inspectorOpen: false })}
                      className="inline-flex items-center gap-1 px-2.5 min-h-[38px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 shrink-0 cursor-pointer"
                      aria-label="Browse episodes"
                    >
                      <PanelLeftOpen size={14} className="text-indigo-400" />
                      <span>Episodes</span>
                    </button>
                    {mp3Asset && (
                      <button
                        type="button"
                        onClick={handlePlayEpisodeToggle}
                        className="inline-flex items-center justify-center w-[38px] h-[38px] rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white shrink-0 cursor-pointer"
                        aria-label={isCurrentEpisodePlaying ? 'Pause audio' : 'Play audio'}
                      >
                        {isCurrentEpisodePlaying ? <Pause size={15} /> : <Play size={15} className="translate-x-0.5" />}
                      </button>
                    )}
                    <div className="min-w-0 flex-1 px-0.5">
                      <p className="text-xs font-bold text-white truncate leading-tight">
                        {selectedRelease.name || selectedRelease.tag_name}
                      </p>
                      <p className="text-[11px] text-slate-400 truncate leading-tight mt-0.5">
                        {getEpisodeRecordedDate(selectedRelease).displayDate}
                        {utterances.length > 0 ? ` · ${utterances.length} turns` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setMobileToolsOpen(v => !v)}
                      aria-expanded={mobileToolsOpen}
                      aria-label="Toggle search and transcript tools"
                      className={`inline-flex items-center justify-center w-[38px] h-[38px] rounded-lg border shrink-0 cursor-pointer transition-colors ${
                        mobileToolsOpen || search.trim() || speakerFilter !== 'ALL'
                          ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-200'
                          : 'bg-slate-800 border-slate-700 text-slate-300'
                      }`}
                    >
                      <Search size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => updateLayout({ inspectorOpen: true, episodeOpen: false })}
                      aria-label="Episode details and speakers"
                      className="inline-flex items-center justify-center w-[38px] h-[38px] rounded-lg bg-slate-800 border border-slate-700 text-slate-300 shrink-0 cursor-pointer"
                    >
                      <SlidersHorizontal size={15} />
                    </button>
                  </div>

                  {/* Episode Player Header (always visible on desktop; collapsible on phones) */}
                  <div className={`sp-main-header py-2.5 px-4 md:px-6 bg-slate-900/90 border-b border-slate-800/80 ${mobileToolsOpen ? 'flex' : 'hidden sm:flex'} flex-wrap items-center justify-between gap-3`}>
                    <div className="flex items-center gap-3 min-w-0">
                      {mp3Asset && (
                        <button onClick={handlePlayEpisodeToggle}
                          className={`w-9 h-9 shrink-0 rounded-xl flex items-center justify-center shadow-md transition-all cursor-pointer ${isCurrentEpisodePlaying ? 'bg-indigo-500 text-white' : 'bg-indigo-600 hover:bg-indigo-500 text-white hover:scale-105'}`}
                          title={isCurrentEpisodePlaying ? 'Pause Audio' : 'Play Episode Audio'}>
                          {isCurrentEpisodePlaying ? <Pause size={15} /> : <Play size={15} className="translate-x-0.5" />}
                        </button>
                      )}
                      <div className="min-w-0">
                        <h3 className="text-sm font-bold text-white truncate max-w-md">{selectedRelease.name || selectedRelease.tag_name}</h3>
                        <p className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5 flex-wrap">
                          <span className="text-slate-300 font-medium">{getEpisodeRecordedDate(selectedRelease).displayDate}</span>
                          {selectedHost && (
                            <>
                              <span>•</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedSidebarHost(selectedHost);
                                  setEpisodeFilter('all');
                                  updateLayout({ episodeOpen: true });
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 hover:text-indigo-200 border border-indigo-500/30 transition-colors cursor-pointer"
                                title={`Filter episodes hosted by @${selectedHost}`}
                              >
                                <User size={11} className="text-indigo-400" />
                                <span>@{selectedHost}</span>
                              </button>
                            </>
                          )}
                          {utterances.length > 0 && <><span>•</span><span className="text-indigo-400 font-medium">{utterances.length} turns</span></>}
                          {speakerStats.length > 0 && <><span>•</span><span className="text-emerald-400">{speakerStats.length} speaker{speakerStats.length > 1 ? 's' : ''}</span></>}
                          {transcriptMetadata.language && <><span>•</span><span className="text-slate-400 uppercase">{transcriptMetadata.language}</span></>}
                        </p>
                      </div>
                    </div>

                    <div className="sp-main-actions flex items-center gap-2 flex-wrap">
                      {mp3Asset && (
                        <button
                          onClick={handleToggleCacheCurrentAudio}
                          disabled={isCachingCurrentAudio}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all border cursor-pointer shadow-sm ${
                            isCurrentAudioCached
                              ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-300 hover:bg-rose-950/40 hover:text-rose-300 hover:border-rose-500/40'
                              : 'bg-indigo-600/20 border-indigo-500/30 text-indigo-300 hover:bg-indigo-600/30 hover:text-white'
                          }`}
                          title={
                            isCurrentAudioCached
                              ? (__PUBLIC_BUILD__
                                  ? 'Audio saved offline in your browser for instant scrubbing. Click to clear.'
                                  : 'Audio cached in browser storage (0ms seek latency). Click to purge cache.')
                              : (__PUBLIC_BUILD__
                                  ? 'Save audio in your browser for instant scrubbing and offline playback'
                                  : 'Cache full MP3 into browser CacheStorage for instant offline scrubbing')
                          }
                        >
                          {isCachingCurrentAudio ? (
                            <>
                              <Loader size={12} className="animate-spin text-indigo-400" />
                              <span>{__PUBLIC_BUILD__ ? `Saving ${currentAudioCachePct}%…` : `Caching ${currentAudioCachePct}%…`}</span>
                            </>
                          ) : isCurrentAudioCached ? (
                            <>
                              <CheckCircle2 size={12} className="text-emerald-400" />
                              <span>{__PUBLIC_BUILD__ ? 'Saved Offline' : 'Audio Cached (0ms)'}</span>
                            </>
                          ) : (
                            <>
                              <HardDriveDownload size={12} className="text-indigo-400" />
                              <span>{__PUBLIC_BUILD__ ? 'Save Offline' : 'Cache Audio'}</span>
                            </>
                          )}
                        </button>
                      )}

                      {/* Consolidated Speakers Dropdown */}
                      <div className="relative" ref={speakersMenuRef}>
                        <button
                          type="button"
                          onClick={() => setSpeakersMenuOpen(prev => !prev)}
                          aria-expanded={speakersMenuOpen}
                          className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition-colors border border-slate-700 cursor-pointer"
                          title="Manage speaker names, saved profiles, or cloud re-diarization"
                        >
                          <Users size={12} className="text-indigo-400" />
                          <span>Speakers</span>
                          <ChevronDown size={12} className={`text-slate-400 transition-transform duration-150 ${speakersMenuOpen ? 'rotate-180' : ''}`} />
                        </button>

                        {speakersMenuOpen && (
                          <div className="absolute right-0 mt-1.5 w-56 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl py-1.5 z-50">
                            {speakerStats.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSpeakersMenuOpen(false);
                                  openQuickRename(speakerStats[0].rawSpeaker, speakerStats[0].displayName);
                                }}
                                className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-slate-200 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                              >
                                <Pencil size={13} className="text-indigo-400" />
                                <span>Rename Speakers</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setSpeakersMenuOpen(false);
                                setShowSavedSpeakersModal(true);
                              }}
                              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-left text-slate-200 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <span className="flex items-center gap-2">
                                <Star size={13} className="text-amber-400" />
                                <span>Saved Speakers</span>
                              </span>
                              <span className="text-[11px] text-slate-400">{effectiveSavedSpeakers.length}</span>
                            </button>
                            {utterances.length > 0 && mp3Asset && !(__PUBLIC_BUILD__ && (cloudUser || !config.githubToken)) && (
                              <>
                                <div className="border-t border-slate-800 my-1" />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSpeakersMenuOpen(false);
                                    handleCloudRediarize();
                                  }}
                                  disabled={rediarizing || !hasCredentials}
                                  title={hasCredentials ? 'Re-run SpeechBrain diarization & voiceprint matching in GitHub Cloud (preserves human-verified speakers)' : 'Add GitHub Token in Settings to run cloud re-diarization'}
                                  className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-purple-200 hover:text-white hover:bg-purple-950/50 disabled:opacity-45 transition-colors cursor-pointer"
                                >
                                  {rediarizing ? <Loader size={13} className="animate-spin text-purple-300" /> : <Sparkles size={13} className="text-purple-300" />}
                                  <span>{rediarizing ? 'Dispatching…' : 'Re-Diarize (Cloud)'}</span>
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Consolidated Export Dropdown */}
                      <div className="relative" ref={exportMenuRef}>
                        <button
                          type="button"
                          onClick={() => setExportDropdownOpen(prev => !prev)}
                          className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition-colors border border-slate-700 cursor-pointer shadow-sm"
                          title="Export or save transcript"
                          aria-expanded={exportDropdownOpen}
                        >
                          <Download size={12} className="text-slate-400" />
                          <span>Export</span>
                          <ChevronDown size={12} className={`text-slate-400 transition-transform ${exportDropdownOpen ? 'rotate-180' : ''}`} />
                        </button>

                        {exportDropdownOpen && (
                          <div role="menu" className="absolute right-0 mt-1.5 w-60 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl py-1.5 z-50 animate-in fade-in zoom-in-95 duration-150">
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => { handleCopyTranscript(); setExportDropdownOpen(false); }}
                              disabled={!utterances.length}
                              className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-40 transition-colors cursor-pointer"
                            >
                              {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                              <span>{copied ? 'Copied to Clipboard!' : 'Copy Plaintext'}</span>
                            </button>
                            <div className="border-t border-slate-800 my-1" />
                            {TRANSCRIPT_EXPORT_OPTIONS.map(opt => (
                              <button
                                key={opt.format}
                                type="button"
                                role="menuitem"
                                onClick={() => { handleDownloadTranscript(opt.format); setExportDropdownOpen(false); }}
                                disabled={!utterances.length}
                                title={opt.hint}
                                className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-40 transition-colors cursor-pointer"
                              >
                                <Download size={13} className="flex-shrink-0 text-slate-400" />
                                <span className="flex-1 font-medium">{opt.label}</span>
                                <span className="text-[10px] text-slate-500 whitespace-nowrap">{opt.hint}</span>
                              </button>
                            ))}

                            {speakerStats.length > 0 && !selectedCloudSpaceId && (
                              <>
                                <div className="border-t border-slate-800 my-1" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => { handleSaveToGitHub(); setExportDropdownOpen(false); }}
                                  disabled={savingGitHub || (!Object.keys(speakerMap).length && !Object.keys(effectiveSpeakerMap).length && !Object.keys(turnSpeakerAssignments).length && timeOffsetSec === 0)}
                                  className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-emerald-300 hover:text-emerald-200 hover:bg-emerald-950/40 disabled:opacity-40 transition-colors font-medium cursor-pointer"
                                >
                                  {savingGitHub ? <Loader size={13} className="animate-spin text-emerald-400" /> : <Save size={13} />}
                                  <span>{savingGitHub ? 'Saving…' : 'Save to GitHub'}</span>
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      {selectedRelease.html_url && (
                        <a href={selectedRelease.html_url} target="_blank" rel="noopener noreferrer"
                          className="p-1.5 text-slate-400 hover:text-slate-300 hover:bg-slate-800 rounded-lg transition-colors border border-slate-800"
                          title={selectedCloudSpaceId ? 'Open original Space link' : 'View release on GitHub'}>
                          <ExternalLink size={13} />
                        </a>
                      )}
                    </div>
                  </div>

                  {transcribeSuccess && utterances.length > 0 && (
                    <div className="mx-4 md:mx-6 mt-3 flex items-center gap-2 p-3 bg-purple-500/10 border border-purple-500/30 rounded-xl text-purple-200 text-xs">
                      <Sparkles size={15} className="text-purple-300 flex-shrink-0" /><span>{transcribeSuccess}</span>
                    </div>
                  )}
                  {undoOverlap && undoOverlap.releaseId === selectedRelease?.id && (
                    <div className="mx-4 md:mx-6 mt-3 flex items-center justify-between gap-3 p-2.5 px-3.5 bg-indigo-500/10 border border-indigo-500/30 rounded-xl text-indigo-200 text-xs">
                      <div className="flex items-center gap-2">
                        <Split size={14} className="text-indigo-300 flex-shrink-0" />
                        <span>
                          Overlap separated ({undoOverlap.turnCountDiff >= 0 ? `+${undoOverlap.turnCountDiff}` : undoOverlap.turnCountDiff} turns).
                          {hasCredentials ? ' Click Save in the header to persist permanently.' : ''}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            if (selectedRelease) {
                              setTranscript({ releaseId: selectedRelease.id, payload: undoOverlap.previousPayload });
                            }
                            setUndoOverlap(null);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-white border border-slate-600 cursor-pointer font-medium"
                        >
                          <RotateCcw size={11} />
                          Undo
                        </button>
                        <button
                          type="button"
                          onClick={() => setUndoOverlap(null)}
                          aria-label="Dismiss overlap notice"
                          className="p-1 rounded text-slate-400 hover:text-white cursor-pointer"
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                  )}
                  {saveGitHubSuccess && (
                    <div className="mx-4 md:mx-6 mt-3 flex items-center gap-2 p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs">
                      <CheckCircle2 size={15} className="text-emerald-400 flex-shrink-0" /><span>{saveGitHubSuccess}</span>
                    </div>
                  )}
                  {saveGitHubError && (
                    <div className="mx-4 md:mx-6 mt-3 flex items-center gap-2 p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs">
                      <AlertCircle size={15} className="text-rose-400 flex-shrink-0" /><span>{saveGitHubError}</span>
                    </div>
                  )}

                  {selectedCloudSpaceId && hasLoadedTranscript && (cloudSummary || cloudSummaryAiConfigured !== false || cloudSummaryGenerating || cloudSummaryError) && (
                    <div className="shrink-0 mx-3 sm:mx-4 md:mx-6 mt-2.5 rounded-xl border border-slate-800 bg-slate-900/75 overflow-hidden">
                      <div className="flex items-center justify-between gap-2 px-3 py-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            if (cloudSummary) {
                              setCloudSummaryOpen(prev => !prev);
                            } else if (!cloudSummaryGenerating) {
                              void handleGenerateCloudSummary(false);
                            }
                          }}
                          aria-expanded={cloudSummaryOpen}
                          className="flex items-center gap-2 text-xs font-semibold text-slate-200 hover:text-white transition-colors cursor-pointer min-w-0"
                        >
                          {cloudSummaryGenerating
                            ? <Loader size={13} className="animate-spin text-indigo-400 flex-shrink-0" />
                            : <Sparkles size={13} className={cloudSummary ? 'text-indigo-400 flex-shrink-0' : 'text-amber-400 flex-shrink-0'} />}
                          <span className="truncate">
                            {cloudSummaryGenerating
                              ? 'Generating summary & chapters…'
                              : cloudSummary
                                ? `AI Summary${cloudSummary.chapters.length > 0 ? ` · ${cloudSummary.chapters.length} chapters` : ''}`
                                : 'Generate AI Summary & Chapters'}
                          </span>
                          {cloudSummary && (
                            <ChevronDown size={13} className={`text-slate-400 transition-transform flex-shrink-0 ${cloudSummaryOpen ? 'rotate-180' : ''}`} />
                          )}
                        </button>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <button
                            type="button"
                            onClick={() => setCloudBestClipsOpen(prev => !prev)}
                            aria-expanded={cloudBestClipsOpen}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 sm:py-1 min-h-[34px] sm:min-h-0 text-[11px] font-medium rounded-md border transition-colors cursor-pointer ${
                              cloudBestClipsOpen
                                ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                                : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                            }`}
                            title="Find standout highlight moments and cut straight to clips.xml"
                          >
                            <Scissors size={11} className="text-amber-400" />
                            <span>Best Clips</span>
                          </button>
                          {cloudSummary && (
                            <button
                              type="button"
                              disabled={cloudSummaryGenerating}
                              onClick={() => void handleGenerateCloudSummary(true)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-1 min-h-[34px] sm:min-h-0 text-[11px] rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
                              title="Regenerate summary and chapters"
                            >
                              <RefreshCw size={10} className={cloudSummaryGenerating ? 'animate-spin' : ''} />
                              <span>Refresh</span>
                            </button>
                          )}
                        </div>
                      </div>
                      {cloudSummary && !cloudSummaryOpen && (
                        <p className="px-3 pb-2.5 text-xs text-slate-400 leading-relaxed truncate">
                          {cloudSummary.summary}
                        </p>
                      )}
                      {cloudSummaryError && (
                        <div className="px-3 pb-2.5 text-xs text-rose-400 flex items-center gap-1.5">
                          <AlertCircle size={12} className="flex-shrink-0" />
                          <span>{cloudSummaryError}</span>
                        </div>
                      )}
                      {cloudSummary && cloudSummaryOpen && (
                        <div className="px-3 pb-3 pt-1 border-t border-slate-800/80 space-y-2.5">
                          <p className="text-xs text-slate-200 leading-relaxed">{cloudSummary.summary}</p>
                          {cloudSummary.suggestedTitle && cloudSummary.suggestedTitle !== (selectedRelease.name || '').trim() && (
                            <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/70 flex-wrap">
                              <span className="text-[11px] text-slate-400">
                                <span className="text-slate-500 mr-1.5">Suggested title:</span>
                                <span className="text-slate-200 font-medium">{cloudSummary.suggestedTitle}</span>
                              </span>
                              <button
                                type="button"
                                disabled={cloudSummaryApplyingTitle}
                                onClick={() => void handleApplyCloudSuggestedTitle(cloudSummary.suggestedTitle)}
                                className="px-2 py-1 text-[11px] font-medium rounded-md bg-indigo-600/30 hover:bg-indigo-600 text-indigo-200 hover:text-white border border-indigo-500/40 transition-colors cursor-pointer disabled:opacity-50"
                              >
                                {cloudSummaryApplyingTitle ? 'Saving…' : 'Use Title'}
                              </button>
                            </div>
                          )}
                          {cloudSummary.chapters.length > 0 && (
                            <div className="pt-2 border-t border-slate-800/70">
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                                {cloudSummary.chapters.map((ch, idx) => (
                                  <button
                                    key={`${ch.startSec}-${idx}`}
                                    type="button"
                                    onClick={() => handlePlayUtterance(ch.startSec)}
                                    className="flex items-start gap-2 text-left px-2.5 py-1.5 rounded-lg bg-slate-950/80 hover:bg-slate-800 border border-slate-800 transition-colors cursor-pointer"
                                    title={ch.summary || `Jump to ${formatChapterTimestamp(ch.startSec)}`}
                                  >
                                    <span className="font-mono text-[11px] text-indigo-300 flex-shrink-0 mt-0.5">
                                      {formatChapterTimestamp(ch.startSec)}
                                    </span>
                                    <span className="text-xs text-slate-200 truncate">{ch.title}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedCloudSpaceId && hasLoadedTranscript && cloudBestClipsOpen && (
                    <div className="mx-3 sm:mx-4 md:mx-6 mt-2.5">
                      <CloudBestClipsCard
                        spaceId={selectedCloudSpaceId}
                        autoFindIfMissing
                        hasAudio={Boolean(mp3Asset) && !/METADATA::AUDIO_CLEARED::1/.test(selectedRelease.body || '')}
                        parts={(() => {
                          const mapped = episodeParts
                            .filter(p => Boolean(p.mp3Asset?.browser_download_url))
                            .map(p => ({
                              audioUrl: p.mp3Asset!.browser_download_url,
                              startSec: p.partStartSec ?? 0,
                              endSec: p.partEndSec ?? null,
                              durationSec: p.durationSec ?? 0,
                            }));
                          if (mapped.length > 0) return mapped;
                          return mp3Asset ? [{ audioUrl: mp3Asset.browser_download_url, startSec: 0, endSec: episodeDuration || null, durationSec: episodeDuration || 0 }] : [];
                        })()}
                        onJumpToSec={handlePlayUtterance}
                        onClose={() => setCloudBestClipsOpen(false)}
                      />
                    </div>
                  )}

                  {mp3Asset && (
                    <div className={`sp-wave ${mobileToolsOpen ? 'block' : 'hidden sm:block'}`} aria-label="Audio timeline">
                      <div className="sp-wave-caption"><span>EPISODE TIMELINE · {utterances.length} turns</span><span>{isCurrentEpisodePlaying ? 'PLAYING' : 'READY'}</span></div>
                      <div className="sp-wave-bars">
                        {conversationHeatmap.length ? conversationHeatmap.map(bucket => (
                          <button type="button" key={bucket.index} title={'Seek to '+bucket.label} aria-label={'Seek to '+bucket.label} className={bucket.isHot?'hot':''}
                            style={{height:(14+bucket.density*85)+'%'}} onClick={() => handlePlayUtterance(bucket.startSec)} />
                        )) : <span className="sp-inspector-note">Timeline appears when transcription is available.</span>}
                      </div>
                      <div className="sp-transport">
                        <button type="button" className="primary" onClick={handlePlayEpisodeToggle}>{isCurrentEpisodePlaying?<Pause size={14}/>:<Play size={14}/>}</button>
                        <button type="button" disabled={!isSelectedPartAudioActive} onClick={() => seek(Math.max(0, getTime().currentTime - 15))}>−15s</button>
                        <button type="button" disabled={!isSelectedPartAudioActive} onClick={() => seek(getTime().currentTime + 15)}>+15s</button>
                        <EpisodeTransportTime isSelectedEpisode={isSelectedPartAudioActive} episodeDuration={episodeDuration} />
                        <span className="sp-inspector-note hidden sm:inline" title="Click any transcript turn below to jump audio playback to that moment">Click turn to seek</span>
                      </div>
                    </div>
                  )}

                  {/* Filter & Sync Toolbar (always visible on desktop; toggled via Search icon on phones) */}
                  <div className={`px-3 sm:px-4 py-2.5 md:px-6 bg-slate-900/60 border-b border-slate-800/80 ${mobileToolsOpen ? 'flex' : 'hidden sm:flex'} flex-wrap items-center justify-between gap-2.5`}>
                    <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[200px]">
                      {/* Scope Toggle */}
                      <div className="flex items-center bg-slate-950 p-0.5 rounded-lg border border-slate-800 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => { setSearchScope('all'); loadGlobalIndex(); }}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-white cursor-pointer transition-colors whitespace-nowrap"
                          title="Search across all episodes"
                        >
                          <Globe size={12} className="text-indigo-400" /> All ({summaryIndex?.length || globalIndex?.length || 0})
                        </button>
                        <button
                          type="button"
                          onClick={() => setSearchScope('current')}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-indigo-600 text-white cursor-pointer transition-colors whitespace-nowrap"
                        >
                          <FileText size={12} /> This Episode
                        </button>
                      </div>

                      <div className="relative flex-1 min-w-[160px] w-full sm:w-auto max-w-md">
                        <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                        <input
                          type="text"
                          aria-label="Search this episode"
                          placeholder="Search text or speaker…"
                          value={search}
                          onChange={e => setSearch(e.target.value)}
                          className="w-full pl-8 pr-7 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
                        />
                        {search && (
                          <button
                            type="button"
                            onClick={() => setSearch('')}
                            aria-label="Clear episode search"
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white p-0.5 cursor-pointer"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>
                      {search && <span className="text-xs text-amber-400 font-medium whitespace-nowrap">{matchCount} match{matchCount !== 1 ? 'es' : ''}</span>}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {uniqueDisplaySpeakers.length > 1 && (
                        <div className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2 py-1">
                          <Users size={12} className="text-emerald-400 flex-shrink-0" />
                          <select
                            aria-label="Filter turns by speaker"
                            value={speakerFilter}
                            onChange={e => setSpeakerFilter(e.target.value)}
                            className="bg-transparent text-xs text-slate-300 focus:outline-none cursor-pointer max-w-[150px] truncate"
                          >
                            <option value="ALL" className="bg-slate-900 text-white">All Speakers ({uniqueDisplaySpeakers.length})</option>
                            {uniqueDisplaySpeakers.map(spk => (
                              <option key={spk} value={spk} className="bg-slate-900 text-white">{spk}</option>
                            ))}
                          </select>
                        </div>
                      )}

                      {/* Consolidated Audio Seek & Sync Popover */}
                      <div className="relative" ref={syncMenuRef}>
                        <button
                          type="button"
                          onClick={() => setSyncMenuOpen(prev => !prev)}
                          aria-expanded={syncMenuOpen}
                          className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors border cursor-pointer whitespace-nowrap ${
                            audioSeekOffsetSec !== 0 || timeOffsetSec !== 0
                              ? 'bg-indigo-600/20 text-indigo-200 border-indigo-500/50 font-semibold'
                              : 'bg-slate-950 text-slate-300 hover:text-white border-slate-800 hover:border-slate-700'
                          }`}
                          title="Adjust audio seek compensation and transcript timestamp sync"
                        >
                          <Clock size={12} className={audioSeekOffsetSec !== 0 || timeOffsetSec !== 0 ? 'text-indigo-300' : 'text-slate-400'} />
                          <span>
                            {audioSeekOffsetSec !== 0 || timeOffsetSec !== 0
                              ? `Sync (${audioSeekOffsetSec !== 0 ? `Seek ${audioSeekOffsetSec > 0 ? '+' : ''}${audioSeekOffsetSec}s` : ''}${audioSeekOffsetSec !== 0 && timeOffsetSec !== 0 ? ' · ' : ''}${timeOffsetSec !== 0 ? `${timeOffsetSec > 0 ? '+' : ''}${timeOffsetSec}s` : ''})`
                              : 'Audio Sync'}
                          </span>
                          <ChevronDown size={11} className={`text-slate-400 transition-transform duration-150 ${syncMenuOpen ? 'rotate-180' : ''}`} />
                        </button>

                        {syncMenuOpen && (
                          <div className="absolute right-0 mt-1.5 w-72 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl p-3.5 z-50 space-y-3">
                            {/* Audio Playback Seek Sync */}
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                                  <Headphones size={12} className="text-indigo-400" />
                                  Audio Seek Offset
                                </span>
                                <span className="text-[10px] text-slate-400">VBR seek lag fix</span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="number"
                                  value={audioSeekOffsetSec}
                                  step="0.5"
                                  onChange={e => { const n = Number.parseFloat(e.target.value); setAndSaveAudioSeekOffset(Number.isFinite(n) ? n : 0); }}
                                  className="w-16 px-1.5 py-1 text-center text-xs font-mono font-bold bg-slate-950 border border-slate-700 rounded text-indigo-300 focus:outline-none focus:border-indigo-500"
                                  title="Audio seek compensation offset in seconds"
                                />
                                <span className="text-[11px] text-slate-400 font-mono">s</span>
                                <div className="flex items-center gap-1 ml-auto">
                                  <button type="button" onClick={() => setAndSaveAudioSeekOffset(0)}
                                    className={`px-2 py-1 text-[11px] font-semibold rounded transition-colors cursor-pointer ${audioSeekOffsetSec === 0 ? 'bg-indigo-600 text-white' : 'text-slate-300 bg-slate-800 hover:bg-slate-700'}`}>0s</button>
                                  <button type="button" onClick={() => setAndSaveAudioSeekOffset(15)}
                                    className={`px-2 py-1 text-[11px] font-semibold rounded transition-colors cursor-pointer ${audioSeekOffsetSec === 15 ? 'bg-indigo-600 text-white' : 'text-amber-300 bg-indigo-950/60 border border-indigo-500/40 hover:bg-indigo-900'}`}>+15s</button>
                                  <button type="button" onClick={() => setAndSaveAudioSeekOffset(p => Number((p - 1).toFixed(1)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">-1s</button>
                                  <button type="button" onClick={() => setAndSaveAudioSeekOffset(p => Number((p + 1).toFixed(1)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">+1s</button>
                                </div>
                              </div>
                            </div>

                            <div className="border-t border-slate-800" />

                            {/* Transcript Timestamp Sync */}
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                                  <Clock size={12} className="text-indigo-400" />
                                  Transcript Sync
                                </span>
                                {timeOffsetSec !== 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setAndSaveTimeOffset(0)}
                                    className="text-[10px] font-medium text-amber-400 hover:text-amber-300 cursor-pointer"
                                  >
                                    Reset
                                  </button>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="number"
                                  value={timeOffsetSec}
                                  step="0.1"
                                  onChange={e => { const n = Number.parseFloat(e.target.value); setAndSaveTimeOffset(Number.isFinite(n) ? n : 0); }}
                                  className="w-16 px-1.5 py-1 text-center text-xs font-mono font-bold bg-slate-950 border border-slate-700 rounded text-white focus:outline-none focus:border-indigo-500"
                                  title="Offset in seconds (decimals supported, e.g. -21.35)"
                                />
                                <span className="text-[11px] text-slate-400 font-mono">s</span>
                                <div className="flex items-center gap-1 ml-auto">
                                  <button type="button" onClick={() => setAndSaveTimeOffset(p => Number((p - 1).toFixed(3)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">-1s</button>
                                  <button type="button" onClick={() => setAndSaveTimeOffset(p => Number((p - 0.1).toFixed(3)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">-0.1</button>
                                  <button type="button" onClick={() => setAndSaveTimeOffset(p => Number((p + 0.1).toFixed(3)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">+0.1</button>
                                  <button type="button" onClick={() => setAndSaveTimeOffset(p => Number((p + 1).toFixed(3)))}
                                    className="px-1.5 py-1 text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded cursor-pointer">+1s</button>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => setAutoScroll(!autoScroll)}
                        className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors border cursor-pointer whitespace-nowrap ${
                          autoScroll
                            ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40 font-medium'
                            : 'bg-slate-950 text-slate-400 hover:text-white border-slate-800'
                        }`}
                      >
                        <ArrowDownCircle size={12} /> Auto-Scroll {autoScroll ? 'ON' : 'OFF'}
                      </button>
                    </div>
                  </div>

                  {/* Multi-Part Continuous Jump Bar */}
                  {episodeParts.length > 1 && (
                    <div className="px-4 md:px-6 py-2 bg-slate-900/80 border-b border-slate-800 flex items-center justify-between gap-2 overflow-x-auto">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider shrink-0">Jump:</span>
                        <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 overflow-x-auto">
                          {episodeParts.map(part => {
                            const isSelected = selectedPartNum === part.partNumber;
                            const isThisPartPlaying = Boolean(part.mp3Asset && current?.id === selectedRelease.id && current?.audioUrl === part.mp3Asset.browser_download_url && isPlaying);
                            const sliceCount = partTurnCounts.get(part.partNumber);
                            const hitCount = partSearchHitCounts.get(part.partNumber) || 0;
                            const hasTranscript = (sliceCount !== undefined && sliceCount > 0) || !!part.transcriptAsset || hasLoadedTranscript;
                            const partStartLabel = formatSeconds(part.partStartSec ?? 0);
                            return (
                              <button
                                key={part.partNumber}
                                type="button"
                                onClick={() => {
                                  const partStart = part.partStartSec ?? 0;
                                  setSelectedPartNum(part.partNumber);
                                  // Switch the active player to the clicked part when this episode is loaded
                                  if (isSelectedEpisodeInPlayer && part.mp3Asset) {
                                    if (isContinuousStitched) {
                                      seek(partStart);
                                    } else {
                                      const baseName = selectedRelease.name || selectedRelease.tag_name;
                                      play(
                                        {
                                          id: selectedRelease.id,
                                          baseTitle: baseName,
                                          title: `${baseName} (${part.label})`,
                                          audioUrl: part.mp3Asset.browser_download_url,
                                          parts: stitchedParts,
                                        },
                                        partStart,
                                      );
                                    }
                                  }
                                  const loadedContinuous = hasLoadedTranscript && (partSlice.sliced || part.isCombinedTranscript || part.transcriptAsset?.id === activePart?.transcriptAsset?.id || !part.transcriptAsset);
                                  if (loadedContinuous) {
                                    const partEnd = part.partNumber === episodeParts[episodeParts.length - 1]?.partNumber
                                      ? Number.POSITIVE_INFINITY
                                      : (part.partEndSec ?? (partStart + (part.durationSec || 36000)));
                                    const jumpIdx = filteredUtterances.findIndex(u => {
                                      const inWin = (part.partNumber === episodeParts[0]?.partNumber || u.rawStartSec >= partStart) && u.rawStartSec < partEnd;
                                      if (!inWin) return false;
                                      if (hasActiveSearch && hitCount > 0) {
                                        return evaluateTurnMatch(`${u.speaker}: ${u.text}`, searchAst, { startSec: u.startSec, endSec: u.endSec ?? undefined });
                                      }
                                      return true;
                                    });
                                    if (jumpIdx >= 0) {
                                      rowVirtualizer.scrollToIndex(jumpIdx, { align: 'start', behavior: 'smooth' });
                                    }
                                    return;
                                  }
                                  if (part.transcriptAsset) {
                                    loadTranscript(selectedRelease, part.transcriptAsset, part.partNumber);
                                  } else {
                                    loadTranscript(selectedRelease, undefined, part.partNumber);
                                  }
                                }}
                                className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer shrink-0 ${
                                  isSelected
                                    ? 'bg-indigo-600 text-white shadow-md'
                                    : 'text-slate-400 hover:text-white hover:bg-slate-800/80'
                                }`}
                                title={`Jump to ${part.label} (${partStartLabel})`}
                              >
                                {isThisPartPlaying && <Volume2 size={11} className="text-emerald-300 animate-pulse" />}
                                <span>{part.label}</span>
                                <span className={`text-[10px] font-mono ${isSelected ? 'text-indigo-200' : 'text-slate-500'}`}>
                                  {partStartLabel}
                                </span>
                                {hasActiveSearch && hitCount > 0 ? (
                                  <span className="text-[11px] px-1.5 py-0.5 rounded font-mono bg-amber-500/20 text-amber-300 border border-amber-500/40">
                                    {hitCount} hit{hitCount !== 1 ? 's' : ''}
                                  </span>
                                ) : hasTranscript ? (
                                  <span className={`text-[11px] px-1.5 py-0.5 rounded font-mono ${isSelected ? 'bg-indigo-700/80 text-white' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'}`}>
                                    {sliceCount !== undefined ? `${sliceCount.toLocaleString()}` : 'Transcript'}
                                  </span>
                                ) : (
                                  <span className={`text-[11px] px-1.5 py-0.5 rounded font-mono ${isSelected ? 'bg-indigo-700/80 text-white' : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'}`}>
                                    Audio Only
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-slate-400 shrink-0">
                        {playingPart ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-300 border border-emerald-500/25 font-mono text-[11px]">
                            <Volume2 size={11} className={isPlaying ? 'animate-pulse' : ''} />
                            <span>{playingPart.label} · Seamless {formatSeconds(episodeDuration)}</span>
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] text-slate-400">
                            {episodeParts.length} parts · Seamless {formatSeconds(episodeDuration)}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Transcript Feed */}
                  <div ref={feedScrollRef} className="sp-feed flex-1 overflow-y-auto p-4 md:p-8 bg-slate-950">
                    {transcriptLoading && (
                      <div className="flex flex-col items-center justify-center py-24 text-slate-400 gap-3">
                        <Loader size={26} className="animate-spin text-indigo-400" />
                        <span className="text-xs font-medium tracking-wide">Loading transcript…</span>
                      </div>
                    )}

                    {transcriptError && (
                      <div className="max-w-2xl mx-auto p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-300 text-xs shadow-lg">
                        <p className="font-semibold flex items-center gap-2"><AlertCircle size={15} className="text-rose-400" /> Could not load transcript</p>
                        <p className="mt-1 opacity-90 pl-6">{transcriptError}</p>
                      </div>
                    )}

                    {!transcriptLoading && !transcriptError && !hasLoadedTranscript && (() => {
                      const body = selectedRelease?.body || '';
                      const selectedProgress = getEpisodeWorkProgress(
                        selectedRelease,
                        (transcribing || Boolean(transcribeSuccess)) && selectedRelease
                          ? { optimisticTranscribingIds: new Set([selectedRelease.id]) }
                          : undefined
                      );
                      const isWorkingLive = Boolean(selectedProgress);
                      const autoFailedErr = body.match(/METADATA::TRANSCRIBE_ERROR::([^\r\n]+)/)?.[1]?.trim() || '';
                      return (
                      <div className="flex-1 flex flex-col items-center justify-center text-center p-8 max-w-lg mx-auto py-16">
                        <div className={`w-14 h-14 rounded-xl flex items-center justify-center mb-4 shadow-xl border ${
                          selectedProgress?.liveWait
                            ? 'bg-amber-500/10 border-amber-500/25 text-amber-400'
                            : 'bg-indigo-500/10 border-indigo-500/20 text-indigo-400'
                        }`}>
                          {selectedProgress?.liveWait ? (
                            <Radio size={26} className="text-amber-400" />
                          ) : isWorkingLive ? (
                            <Loader
                              size={26}
                              className={`animate-spin ${
                                selectedProgress?.phase === 'downloading'
                                  ? 'text-sky-400'
                                  : 'text-emerald-400'
                              }`}
                            />
                          ) : activePart?.mp3Asset ? (
                            <Headphones size={26} />
                          ) : (
                            <Sparkles size={26} />
                          )}
                        </div>
                        <h4 className="text-base font-bold text-white mb-1.5">
                          {selectedProgress
                            ? selectedProgress.liveWait
                              ? 'Waiting for Live Space to End'
                              : selectedProgress.phase === 'downloading'
                                ? 'Downloading Space Audio'
                                : 'Transcribing on Parallel GPUs'
                            : episodeParts.length > 1 && activePart
                              ? `Queued for Auto-Transcription (${activePart.label})`
                              : 'Queued for Automatic Transcription'}
                        </h4>
                        <p className="text-slate-400 text-xs mb-5 leading-relaxed max-w-md">
                          {selectedProgress
                            ? selectedProgress.liveWait
                              ? 'This Space is still live on X. SpacePipe checks automatically and will download and transcribe the finished replay right after it ends.'
                              : selectedProgress.phase === 'downloading'
                                ? 'Saving high-speed audio to your cloud archive now. Parallel GPU speaker transcription starts automatically right after download.'
                                : 'This page refreshes automatically and opens your speaker-labeled transcript as soon as it finishes.'
                            : cloudUser
                              ? (autoFailedErr
                                  ? `Last transcription attempt hit an issue (${autoFailedErr}). Tap below to retry immediately.`
                                  : 'Audio is ready to play. New Spaces auto-transcribe on parallel cloud GPUs with Speaker 1 / Speaker 2 labels, or tap below to start transcribing right now.')
                              : episodeParts.length > 1 && activePart
                                ? `Audio for ${activePart.label} is available to play. It is queued in the automatic transcription pipeline (newest to oldest). You can also prioritize it right now.`
                                : 'This episode has audio published and is queued in the automatic transcription pipeline. You can also prioritize it right now to process it immediately.'}
                        </p>

                        {selectedProgress && (
                          <EpisodeProgressBar
                            progress={selectedProgress}
                            episodeTitle={selectedRelease?.name || selectedRelease?.tag_name}
                            variant="hero"
                            className="mb-5"
                          />
                        )}

                        {transcribeSuccess && !selectedProgress ? (
                          <div className="p-4 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs mb-4 text-left w-full shadow-lg">
                            <p className="font-semibold flex items-center gap-1.5"><Check size={14} /> {cloudUser ? 'Transcription Started' : 'Job Dispatched'}</p>
                            <p className="mt-1 opacity-90">{transcribeSuccess}</p>
                          </div>
                        ) : (
                          <div className="flex flex-col sm:flex-row items-center gap-3">
                            {activePart?.mp3Asset && (
                              <button
                                onClick={handlePlayEpisodeToggle}
                                className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-lg transition-all cursor-pointer"
                              >
                                {isCurrentEpisodePlaying ? <Pause size={14} /> : <Play size={14} />}
                                {isCurrentEpisodePlaying ? `Pause ${activePart.label}` : `Play ${activePart.label} Audio`}
                              </button>
                            )}
                            {!isWorkingLive && (
                              <button onClick={handleGenerateTranscript} disabled={transcribing}
                                className="flex items-center gap-2 px-5 py-2.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg border border-slate-700 shadow-md transition-all cursor-pointer">
                                {transcribing ? <Loader size={14} className="animate-spin text-amber-400" /> : <Sparkles size={14} className="text-amber-400" />}
                                {cloudUser
                                  ? (transcribing ? 'Starting Transcription…' : (autoFailedErr ? 'Retry Transcription' : 'Transcribe Episode'))
                                  : (transcribing ? 'Dispatching Kaggle GPU…' : (episodeParts.length > 1 && activePart ? `Transcribe on Kaggle GPU (${activePart.label})` : 'Transcribe on Kaggle GPU'))}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      );
                    })()}

                    {!transcriptLoading && !transcriptError && hasLoadedTranscript && filteredUtterances.length === 0 && (
                      <div className="flex flex-col items-center justify-center py-24 text-center text-slate-400 max-w-md mx-auto">
                        <Search size={32} className="mb-3 text-slate-500" />
                        <p className="text-sm font-medium text-slate-300">
                          {search ? `No speaker turns match "${search}" in this episode.` : 'No speaker turns match your filters.'}
                        </p>
                        {search ? (
                          <div className="flex items-center gap-3 mt-4">
                            <button
                              onClick={() => { setSearchScope('all'); loadGlobalIndex(); }}
                              className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-lg cursor-pointer transition-all hover:scale-105"
                            >
                              <Globe size={13} /> Search All {summaryIndex?.length || globalIndex?.length || 241} Transcripts for "{search}"
                            </button>
                            <button onClick={() => { setSearch(''); setSpeakerFilter('ALL'); }}
                              className="text-xs text-slate-400 hover:text-slate-300 underline cursor-pointer">
                              Clear search
                            </button>
                          </div>
                        ) : (
                          <button onClick={() => { setSearch(''); setSpeakerFilter('ALL'); }}
                            className="mt-3 text-xs text-indigo-400 hover:text-indigo-300 underline cursor-pointer">
                            Reset filters
                          </button>
                        )}
                      </div>
                    )}

                    {!transcriptLoading && !transcriptError && filteredUtterances.length > 0 && (
                      <div className="sp-turn-list max-w-3xl mx-auto pb-24">
                        <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
                        {rowVirtualizer.getVirtualItems().map((vItem) => {
                          const utterance = filteredUtterances[vItem.index];
                          if (!utterance) return null;
                          const isPlayingThisUtterance = activeUtteranceId === utterance.id;
                          const isEven = vItem.index % 2 === 1;
                          const theme = getSpeakerTheme(utterance.speaker, effectiveSavedSpeakers);
                          const initialChar = utterance.speaker.replace(/^Speaker\s+/i, '').trim().charAt(0).toUpperCase() || 'S';
                          const turnPart = partSlice.sliced ? resolvePartForGlobalSec(episodeParts, utterance.rawStartSec) : undefined;
                          const prevUtterance = vItem.index > 0 ? filteredUtterances[vItem.index - 1] : null;
                          const prevTurnPart = partSlice.sliced && prevUtterance ? resolvePartForGlobalSec(episodeParts, prevUtterance.rawStartSec) : undefined;
                          const showPartDivider = Boolean(turnPart && (!prevTurnPart || prevTurnPart.partNumber !== turnPart.partNumber));

                          return (
                            <div
                              key={vItem.key}
                              data-index={vItem.index}
                              ref={rowVirtualizer.measureElement}
                              style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                width: '100%',
                                transform: `translateY(${vItem.start}px)`,
                                paddingBottom: '14px',
                              }}
                            >
                            {showPartDivider && turnPart && (
                              <div className="mb-2.5 flex items-center gap-3 text-[11px] font-mono text-indigo-300/90 uppercase tracking-wider select-none">
                                <span className="px-2.5 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/35 font-bold">
                                  {turnPart.label} · {formatSeconds(turnPart.partStartSec ?? 0)}
                                  {turnPart.partEndSec ? ` – ${formatSeconds(turnPart.partEndSec)}` : ''}
                                </span>
                                <span className="flex-1 h-px bg-slate-800" />
                              </div>
                            )}
                            <div
                              id={`utterance-card-${utterance.id}`}
                              onClick={() => handlePlayUtterance(utterance.startSec)}
                              className={`sp-turn group flex items-start gap-3.5 p-4 rounded-xl border transition-all cursor-pointer relative ${
                                isPlayingThisUtterance
                                  ? 'sp-turn-active bg-indigo-950/40 border-indigo-500/80 shadow-xl ring-1 ring-indigo-500/40'
                                  : `${isEven ? 'sp-turn-even ' : ''}bg-slate-900/50 border-slate-800/80 hover:bg-slate-900 hover:border-slate-700/80 hover:shadow-md`
                              }`}
                            >
                              {/* Avatar */}
                              <div
                                onClick={e => { e.stopPropagation(); openQuickRename(utterance.rawSpeaker, utterance.speaker, { rawStartSec: utterance.rawStartSec, rawEndSec: utterance.rawEndSec, startLabel: utterance.startLabel, text: utterance.text, speakerOverride: utterance.speakerOverride }); }}
                                className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs flex-shrink-0 shadow-sm mt-0.5 transition-transform group-hover:scale-105 ${theme.avatar} cursor-pointer hover:ring-2 hover:ring-indigo-400`}
                                title={`Click to rename ${utterance.speaker}`}>
                                {theme.avatarUrl ? (
                                  <img src={theme.avatarUrl} alt={utterance.speaker} className="w-full h-full object-cover rounded-xl" onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }} />
                                ) : theme.emoji ? (
                                  <span className="text-base select-none">{theme.emoji}</span>
                                ) : (
                                  <span>{initialChar}</span>
                                )}
                              </div>

                              {/* Body */}
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                                  <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap relative min-w-0">

                                    {/* Speaker Tag */}
                                    <button
                                      type="button"
                                      onClick={e => { e.stopPropagation(); openQuickRename(utterance.rawSpeaker, utterance.speaker, { rawStartSec: utterance.rawStartSec, rawEndSec: utterance.rawEndSec, startLabel: utterance.startLabel, text: utterance.text, speakerOverride: utterance.speakerOverride }); }}
                                      className={`inline-flex items-center gap-1.5 min-h-[32px] sm:min-h-0 px-2.5 py-1 sm:py-0.5 rounded-lg border text-xs font-bold whitespace-nowrap max-w-full ${theme.badge} hover:ring-2 hover:ring-indigo-400/60 hover:brightness-110 transition-all cursor-pointer group/tag shadow-sm`}
                                      title={`Click to rename ${utterance.speaker} across this episode`}
                                    >
                                      {theme.emoji ? <span className="text-xs shrink-0">{theme.emoji}</span> : <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${theme.dot}`} />}
                                      <span className="truncate">{utterance.speaker}</span>
                                      <Pencil size={10} className="opacity-50 group-hover/tag:opacity-100 transition-opacity ml-0.5 text-slate-200 shrink-0" />
                                    </button>

                                    {/* Timestamp seek button */}
                                    <button onClick={e => { e.stopPropagation(); handlePlayUtterance(utterance.startSec); }}
                                      className="inline-flex items-center gap-1 min-h-[32px] sm:min-h-0 text-[11px] font-mono font-medium whitespace-nowrap px-2 py-1 sm:py-0.5 rounded-md bg-slate-800/80 hover:bg-indigo-500/20 text-slate-400 hover:text-indigo-300 border border-slate-700/60 transition-colors cursor-pointer shrink-0"
                                      title="Seek global player to this turn">
                                      <Play size={9} className="text-indigo-400 fill-indigo-400/40 shrink-0" />
                                      <span>{utterance.startLabel}</span>
                                      {utterance.endLabel && <span className="text-slate-400 font-normal">– {utterance.endLabel}</span>}
                                    </button>

                                    {/* Instant Solo Turn Audition via Edge Slicer */}
                                    {mp3Asset?.browser_download_url && (
                                      <button
                                        type="button"
                                        onClick={e => {
                                          e.stopPropagation();
                                          const slice = resolveTurnAudioSlice(utterance.startSec, utterance.endSec);
                                          auditionSoloClip({
                                            id: `turn_${utterance.id}`,
                                            title: `${utterance.speaker}: ${utterance.text.slice(0, 30)}...`,
                                            quote: utterance.text,
                                            speaker: utterance.speaker,
                                            sourceTitle: selectedRelease?.name || 'Space Episode',
                                            sourceTag: selectedRelease?.tag_name || '',
                                            audioUrl: slice.audioUrl,
                                            startSec: slice.startSec,
                                            endSec: slice.endSec,
                                            sourceDurationSec: slice.partDurationSec,
                                            category: 'Highlights',
                                          });
                                        }}
                                        className="opacity-0 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 cursor-pointer"
                                        title="Instant edge slice preview of this turn (<50ms)"
                                      >
                                        <Play size={8} className="fill-current" />
                                        <span>Solo</span>
                                      </button>
                                    )}

                                    {/* 1-click audio seek sync calibration */}
                                    {isPlaying && (
                                      <button onClick={e => {
                                          e.stopPropagation();
                                          const diff = Math.round((getTime().currentTime - utterance.startSec) * 10) / 10;
                                          setAndSaveAudioSeekOffset(diff);
                                        }}
                                        className="opacity-0 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-indigo-500/15 hover:bg-indigo-500/30 text-indigo-300 border border-indigo-500/30 cursor-pointer"
                                        title="Align audio playback seek offset to this turn">
                                        <Clock size={10} className="text-indigo-400" />
                                        Sync audio
                                      </button>
                                    )}
                                  </div>

                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <button
                                      type="button"
                                      onClick={e => {
                                        e.stopPropagation();
                                        const slice = resolveTurnAudioSlice(utterance.startSec, utterance.endSec);
                                        openQuickSlicer({
                                          speaker: utterance.speaker,
                                          quote: utterance.text,
                                          sourceTitle: selectedRelease?.name || 'Space Episode',
                                          sourceTag: selectedRelease?.tag_name || '',
                                          audioUrl: slice.audioUrl,
                                          startSec: slice.startSec,
                                          endSec: slice.endSec > slice.startSec ? slice.endSec : slice.startSec + 15,
                                          words: utterance.words,
                                        });
                                      }}
                                      className="opacity-70 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 hover:text-white border border-amber-500/30 cursor-pointer"
                                      title="Fine-tune boundaries and slice audio clip"
                                    >
                                      <Scissors size={10} className="text-amber-400" />
                                      <span>Slice</span>
                                    </button>

                                    {!__PUBLIC_BUILD__ && (mp3Asset?.browser_download_url || episodeParts.length > 0) && (
                                      <button
                                        type="button"
                                        onClick={e => {
                                          e.stopPropagation();
                                          openFixOverlap(utterance);
                                        }}
                                        className="opacity-70 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 hover:text-white border border-sky-500/30 cursor-pointer"
                                        title="Separate overlapping speakers with Gemini Audio"
                                      >
                                        <Split size={10} className="text-sky-400" />
                                        <span>Fix Overlap</span>
                                      </button>
                                    )}

                                    {!demoMode && (
                                      <button
                                        type="button"
                                        onClick={e => {
                                          e.stopPropagation();
                                          const slice = resolveTurnAudioSlice(utterance.startSec, utterance.endSec);
                                          handleAddTurnToMontage(
                                            utterance.speaker,
                                            utterance.text,
                                            slice.startSec,
                                            slice.endSec,
                                            slice.audioUrl,
                                            selectedRelease?.name,
                                            selectedRelease?.tag_name
                                          );
                                        }}
                                        className="opacity-70 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 hover:text-white border border-indigo-500/30 cursor-pointer"
                                        title="Add turn to Montage Reel Builder"
                                      >
                                        <Film size={10} className="text-indigo-400" />
                                        <span>+ Reel</span>
                                      </button>
                                    )}

                                    {typeof utterance.confidence === 'number' && (
                                      <span className={`text-[11px] font-mono ${utterance.confidence >= 0.9 ? 'text-emerald-500' : utterance.confidence >= 0.75 ? 'text-amber-500' : 'text-rose-400'}`}
                                        title="Confidence score">{(utterance.confidence * 100).toFixed(0)}%</span>
                                    )}
                                    {isPlayingThisUtterance && (
                                      <span className="flex items-center gap-1.5 text-[11px] font-bold text-indigo-400 uppercase tracking-wider bg-indigo-500/15 px-2.5 py-0.5 rounded-full border border-indigo-500/30 animate-pulse">
                                        <Volume2 size={11} /> Speaking Now
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {isPlayingThisUtterance ? (
                                  <ActiveUtteranceWordParagraph
                                    utterance={utterance}
                                    lazyWords={utterance.sourceIndex !== undefined && sidecarWords.releaseId === selectedRelease?.id ? sidecarWords.words?.[utterance.sourceIndex] : undefined}
                                    timeOffsetSec={timeOffsetSec}
                                    audioSeekOffsetSec={audioSeekOffsetSec}
                                    search={search}
                                    onPlayWord={handlePlayUtterance}
                                  />
                                ) : (
                                  <p
                                    data-turn-text="true"
                                    className="text-[15px] leading-relaxed transition-colors select-text text-slate-100"
                                  >
                                    {supportsHighlightApi ? utterance.text : highlightMatch(utterance.text, search)}
                                  </p>
                                )}
                              </div>
                            </div>
                            </div>
                          );
                        })}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )
            )}
          </div>
          {searchScope === 'current' && selectedRelease && (
            layout.inspectorOpen ? (
              <>
              <div className="sp-resizer" role="separator" tabIndex={0} aria-label="Resize inspector" aria-orientation="vertical" aria-valuemin={240} aria-valuemax={460} aria-valuenow={layout.inspectorWidth} onPointerDown={e => startPanelResize('inspector',e)} onKeyDown={e => onResizeKeyboard('inspector',e)} />
              <aside className="sp-inspector" style={{width:layout.inspectorWidth}} aria-label="Episode inspector">
                <div className="sm:hidden flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 bg-slate-900/95 shrink-0">
                  <span className="text-xs font-bold text-white">Episode Details</span>
                  <button
                    type="button"
                    onClick={() => updateLayout({ inspectorOpen: false })}
                    aria-label="Close episode details"
                    className="inline-flex items-center justify-center gap-1 px-2.5 min-h-[36px] rounded-lg bg-slate-800 text-slate-200 text-xs font-semibold border border-slate-700 cursor-pointer"
                  >
                    <X size={14} />
                    <span>Done</span>
                  </button>
                </div>
                <div className="sp-inspector-tabs" role="tablist" aria-label="Inspector tabs">
                  {(['details','speakers','chapters','clips'] as const).map(tab => (
                    <button type="button" role="tab" key={tab} aria-selected={layout.inspectorTab===tab} className={layout.inspectorTab===tab?'active':''} onClick={() => updateLayout({inspectorTab:tab})}>{tab[0].toUpperCase()+tab.slice(1)}</button>
                  ))}
                </div>
                <div className="sp-inspector-body">
                  {layout.inspectorTab==='details' && (
                    <>
                      <section className="sp-module">
                        <button className="sp-module-h" onClick={() => toggleSection('details')} aria-expanded={layout.sections.details}>Episode Details <ChevronDown size={15}/></button>
                        {layout.sections.details && <div className="sp-module-content">
                          <strong className="text-sm">{selectedRelease.name || selectedRelease.tag_name}</strong>
                          {(() => {
                            const inspProg = getEpisodeWorkProgress(selectedRelease);
                            if (inspProg) {
                              return (
                                <EpisodeProgressBar
                                  progress={inspProg}
                                  episodeTitle={selectedRelease.name || selectedRelease.tag_name}
                                  variant="compact"
                                  className="mb-2.5"
                                />
                              );
                            }
                            return (
                              <div className={`${hasLoadedTranscript ? 'text-emerald-400' : 'text-amber-300'} text-xs mt-1 mb-2`}>
                                {hasLoadedTranscript ? 'Transcript Ready' : 'Pending Transcription'}
                              </div>
                            );
                          })()}
                          <dl>
                            <div className="sp-meta-row"><dt>Date</dt><dd>{getEpisodeRecordedDate(selectedRelease).displayDate}</dd></div>
                            <div className="sp-meta-row"><dt>Source</dt><dd>{selectedHost?'@'+selectedHost:'Unknown'}</dd></div>
                            <div className="sp-meta-row"><dt>Turns</dt><dd>{utterances.length}</dd></div>
                            <div className="sp-meta-row"><dt>Speakers</dt><dd>{speakerStats.length}</dd></div>
                            <div className="sp-meta-row"><dt>Language</dt><dd>{transcriptMetadata.language || 'Unspecified'}</dd></div>
                            <div className="sp-meta-row"><dt>Duration</dt><dd>{formatSeconds(episodeDuration)}</dd></div>
                          </dl>
                          <a className="sp-module-action" href={selectedRelease.html_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={13}/> View source <ArrowRight size={13}/></a>
                        </div>}
                      </section>
                      {selectedCloudSpaceId && hasLoadedTranscript && (
                        <section className="sp-module">
                          <button className="sp-module-h" onClick={() => toggleSection('actions')} aria-expanded={layout.sections.actions}>AI Summary <ChevronDown size={15}/></button>
                          {layout.sections.actions && <div className="sp-module-content space-y-2">
                            {cloudSummary ? (
                              <>
                                <p className="text-xs text-slate-300 leading-relaxed">{cloudSummary.summary}</p>
                                {cloudSummary.suggestedTitle && cloudSummary.suggestedTitle !== (selectedRelease.name || '').trim() && (
                                  <button
                                    type="button"
                                    disabled={cloudSummaryApplyingTitle}
                                    className="sp-module-action"
                                    onClick={() => void handleApplyCloudSuggestedTitle(cloudSummary.suggestedTitle)}
                                  >
                                    <Pencil size={12} />
                                    <span className="truncate flex-1">Use "{cloudSummary.suggestedTitle}"</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={cloudSummaryGenerating}
                                  className="sp-small-btn"
                                  onClick={() => void handleGenerateCloudSummary(true)}
                                >
                                  <RefreshCw size={11} className={cloudSummaryGenerating ? 'animate-spin' : ''} />
                                  {cloudSummaryGenerating ? 'Refreshing…' : 'Refresh summary'}
                                </button>
                              </>
                            ) : cloudSummaryAiConfigured === false ? (
                              <p className="sp-inspector-note">AI summaries are not configured on this server yet.</p>
                            ) : (
                              <button
                                type="button"
                                disabled={!utterances.length || cloudSummaryGenerating}
                                className="sp-module-action"
                                onClick={() => void handleGenerateCloudSummary(false)}
                              >
                                {cloudSummaryGenerating ? <Loader size={13} className="animate-spin" /> : <Sparkles size={13} />}
                                <span>{cloudSummaryGenerating ? 'Generating…' : 'Generate Summary & Chapters'}</span>
                                <ArrowRight size={13} />
                              </button>
                            )}
                          </div>}
                        </section>
                      )}
                      {!demoMode && !selectedCloudSpaceId && (
                        <section className="sp-module">
                          <button className="sp-module-h" onClick={() => toggleSection('actions')} aria-expanded={layout.sections.actions}>Quick Actions <ChevronDown size={15}/></button>
                          {layout.sections.actions && <div className="sp-module-content">
                            <button className="sp-module-action" disabled={!utterances.length||copilot.loading} onClick={() => askEpisodeCopilot('Summarize this recording, distinguishing fact from speaker claims.')}><Sparkles size={14}/> Generate Summary <ArrowRight size={13}/></button>
                            <button className="sp-module-action" disabled={!utterances.length||copilot.loading} onClick={() => askEpisodeCopilot('Identify the key topics and their timestamps in this recording.')}><Tag size={14}/> Detect Topics <ArrowRight size={13}/></button>
                            <button className="sp-module-action" disabled={!utterances.length||copilot.loading} onClick={() => askEpisodeCopilot('Find notable and revealing moments in this recording and give exact timestamps and quotes.')}><Bookmark size={14}/> Find Key Moments <ArrowRight size={13}/></button>
                            <button className="sp-module-action" disabled={!utterances.length||copilot.loading} onClick={() => askEpisodeCopilot('Generate a chronological outline of suggested chapters with timestamps, using only supported transcript content.')}><BookOpen size={14}/> Generate Chapters <ArrowRight size={13}/></button>
                          </div>}
                        </section>
                      )}
                      <section className="sp-module">
                        <button className="sp-module-h" onClick={() => toggleSection('tags')} aria-expanded={layout.sections.tags}>Tags <ChevronDown size={15}/></button>
                        {layout.sections.tags && <div className="sp-module-content">
                          <div className="sp-tags">{episodeTags.map(tag => <button className="sp-tag" key={tag} title={'Remove tag '+tag} onClick={() => setCustomTags(prev => ({...prev,[selectedRelease.tag_name]:(prev[selectedRelease.tag_name]||[]).filter(t => t!==tag)}))}>{tag} ×</button>)}</div>
                          <button className="sp-small-btn mt-2" onClick={addTag}><Plus size={12}/> Add tag</button>
                        </div>}
                      </section>
                    </>
                  )}
                  {layout.inspectorTab==='speakers' && (
                    <div className="sp-module"><div className="sp-module-content">
                      <div className="text-xs text-slate-400 mb-2">{speakerStats.length} speaker{speakerStats.length === 1 ? '' : 's'} · click any name to edit</div>
                      {[...speakerStats].sort((a,b)=>b.count-a.count).map(stat => (
                        <button className="sp-module-action" key={stat.rawSpeaker} onClick={() => openQuickRename(stat.rawSpeaker,stat.displayName)}><User size={13}/><span className="truncate flex-1">{stat.displayName}</span><span>{stat.count}</span><Pencil size={12}/></button>
                      ))}
                      <button className="sp-small-btn mt-2" onClick={() => setShowSavedSpeakersModal(true)}>Saved speakers ({effectiveSavedSpeakers.length})</button>
                    </div></div>
                  )}
                  {layout.inspectorTab==='chapters' && <div className="sp-module"><div className="sp-module-content">
                    {selectedCloudSpaceId ? (
                      <>
                        {cloudSummary && cloudSummary.chapters.length > 0 ? (
                          <div className="space-y-1">
                            {cloudSummary.chapters.map((ch, idx) => (
                              <button
                                key={`${ch.startSec}-${idx}`}
                                type="button"
                                className="sp-module-action"
                                onClick={() => handlePlayUtterance(ch.startSec)}
                                title={ch.summary || ch.title}
                              >
                                <span className="font-mono text-[11px] text-indigo-300 flex-shrink-0">{formatChapterTimestamp(ch.startSec)}</span>
                                <span className="truncate flex-1">{ch.title}</span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <p className="sp-inspector-note">
                            {cloudSummaryAiConfigured === false
                              ? 'Jump straight to high-activity moments in the timeline.'
                              : 'Generate timestamped chapters from this transcript to jump right to each topic.'}
                          </p>
                        )}
                        {cloudSummaryAiConfigured !== false && (
                          <button
                            type="button"
                            className="sp-module-action mt-2"
                            disabled={!utterances.length || cloudSummaryGenerating}
                            onClick={() => void handleGenerateCloudSummary(Boolean(cloudSummary))}
                          >
                            {cloudSummaryGenerating ? <Loader size={13} className="animate-spin" /> : <BookOpen size={13} />}
                            <span>{cloudSummaryGenerating ? 'Generating…' : cloudSummary ? 'Regenerate chapters' : 'Generate chapters'}</span>
                            <ArrowRight size={13} />
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <p className="sp-inspector-note">{demoMode ? 'Jump straight to high-activity moments in the transcript timeline.' : 'Use AI Copilot to generate a source-linked chapter outline, or jump to a location in the transcript timeline.'}</p>
                        {!demoMode && (
                          <button className="sp-module-action" disabled={!utterances.length||copilot.loading} onClick={() => askEpisodeCopilot('Build a chronological chapter outline with accurate timestamps for this transcript.')}><BookOpen size={13}/> Generate chapters <ArrowRight size={13}/></button>
                        )}
                      </>
                    )}
                    {conversationHeatmap.filter(bucket=>bucket.isHot).slice(0,12).map(bucket=><button key={bucket.index} className="sp-module-action" onClick={()=>handlePlayUtterance(bucket.startSec)}><Clock size={13}/>{bucket.label}<span className="text-slate-400 ml-auto">{bucket.count} turns</span></button>)}
                  </div></div>}
                  {layout.inspectorTab==='clips' && <div className="sp-module"><div className="sp-module-content">
                    <p className="sp-inspector-note mb-2">{demoMode ? 'Select any transcript turn and click Slice to clip and download its audio.' : 'Select a transcript turn and use Slice or + Reel to create a clip. The original timeline is preserved.'}</p>
                    {utterances.slice(0,8).map(u=><button key={u.id} className="sp-module-action" onClick={()=>handlePlayUtterance(u.startSec)}><Play size={12}/><span className="truncate">{u.text}</span><span className="text-slate-400">{u.startLabel}</span></button>)}
                  </div></div>}
                </div>
              </aside>
              </>
            ) : <button className="sp-reopen" title="Show inspector" aria-label="Show inspector" onClick={()=>updateLayout({inspectorOpen:true})}><PanelRightOpen size={15}/></button>
          )}
        </div>
      )}

      {/* ── Modals: Rename, Saved Speakers, Audio Slicer ── */}
      <TranscriptModals
        quickRenameTarget={quickRenameTarget}
        onCloseRenameModal={() => setQuickRenameTarget(null)}
        onApplyRename={(rawSpeaker: string, newName: string, color: string, emoji: string, addToSaved: boolean, profileId?: string, scope?: RenameScope, turnKey?: string) => {
          const themeMeta = { color, avatarEmoji: emoji };
          if (scope === 'turn' && turnKey) {
            saveTurnSpeakerRename(turnKey, newName, profileId, themeMeta);
          } else {
            saveSpeakerRename(rawSpeaker, newName, profileId, themeMeta);
          }
          if (addToSaved && !activeCloudUserId) {
            addOrUpdatePermanentSpeaker({
              id: newName.toLowerCase().replace(/\s+/g, '-'),
              name: newName,
              avatarEmoji: emoji,
              color: color,
              role: 'Speaker',
            });
          }
          setQuickRenameTarget(null);
        }}
        onResetRename={(rawSpeaker: string, scope?: RenameScope, turnKey?: string) => {
          if (scope === 'turn' && turnKey) {
            saveTurnSpeakerRename(turnKey, '');
          } else {
            saveSpeakerRename(rawSpeaker, '');
          }
        }}
        savedSpeakers={effectiveSavedSpeakers}
        suggestedHostSpeakers={suggestedHostSpeakers}
        spaceHostHandle={selectedHost || undefined}
        isCloudMode={Boolean(activeCloudUserId)}
        showSavedSpeakersModal={showSavedSpeakersModal}
        setShowSavedSpeakersModal={setShowSavedSpeakersModal}
        onDeletePermanentSpeaker={(idOrName: string) => deletePermanentSpeaker(idOrName)}
        onAddPermanentSpeaker={(speaker: SavedSpeaker) => addOrUpdatePermanentSpeaker(speaker)}
        getSpeakerTheme={getSpeakerTheme}
        isSlicerOpen={isSlicerOpen}
        setIsSlicerOpen={setIsSlicerOpen}
        slicerTarget={slicerTarget}
      />

      {/* Separate Overlapping Speakers Modal (Gemini Audio) */}
      <FixOverlapModal
        target={overlapTarget}
        episodeSpeakers={speakerStats.map(s => s.displayName)}
        savedSpeakers={effectiveSavedSpeakers}
        hasCredentials={hasCredentials}
        githubToken={config.githubToken}
        onPlaySec={sec => {
          const offset = overlapTarget ? (overlapTarget.utterance.startSec - overlapTarget.startSec) : 0;
          handlePlayUtterance(Math.max(0, sec + offset));
        }}
        onApply={handleApplyOverlapFix}
        onClose={() => setOverlapTarget(null)}
      />
    </div>
  );
};

export default TranscriptPanel;
