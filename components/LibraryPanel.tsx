import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Library, RefreshCw, ExternalLink, Download, Play, AlertCircle,
  CheckCircle, Loader, Music, FileText, RotateCcw, Copy, Trash2, X, Sparkles, ChevronDown, Scissors
} from 'lucide-react';
import { Release, EnhancedConfig } from '../types';
import { getReleases, dispatchWorkflow, deleteRelease, getReleaseParts, pickFullEpisodeMp3Asset, mergeReleasesWithSummaryIndex } from '../utils/github';
import { fetchSummaryIndex, formatSeconds, parseTranscriptPayload } from '../utils/transcriptData';
import { usePlayerControls } from '../contexts/PlayerContext';
import { useCloudAuth } from '../contexts/AuthContext';
import {
  cloudSpaceToRelease,
  deleteCloudSpace,
  extractCloudSpaceIdFromRelease,
  fetchCloudTranscriptText,
  formatChapterTimestamp,
  generateCloudSpaceSummary,
  ingestCloudSpaceUrl,
  listCloudSpaces,
  retryCloudSpace,
  triggerCloudTranscribe,
  updateCloudSpace,
  type CloudEpisodeSummary,
} from '../utils/cloudApi';
import { triggerBlobDownload } from '../utils/zipUtils';
import {
  buildTranscriptExportFile,
  TRANSCRIPT_EXPORT_OPTIONS,
  type TranscriptExportFormat,
} from './transcript/transcriptHelpers';
import { getEpisodeRecordedDate, sortReleasesByRecordedDate } from '../utils/dates';
import { createMachine } from '../utils/stateMachine';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { useWorkflowRuns, isActiveRun } from '../hooks/useWorkflowRuns';
import {
  getEpisodeWorkProgress,
  getRunWorkProgress,
  hasAnyActiveEpisodeWork,
} from '../utils/episodeProgress';
import EpisodeProgressBar from './EpisodeProgressBar';
import { CloudBestClipsCard } from './CloudBestClipsCard';

export type LibraryStatus = 'idle' | 'loading' | 'success' | 'error';
type LibraryEvent = 'FETCH_START' | 'FETCH_SUCCESS' | 'FETCH_ERROR' | 'RESET';

interface Props {
  config: EnhancedConfig;
  onOpenTranscript?: (releaseId: number) => void;
}

interface DuplicateGroup {
  key: string;
  releases: Release[];
}

function episodeDateDisplay(release: Release): string {
  return getEpisodeRecordedDate(release).displayDate;
}

function episodeDateMs(release: Release): number {
  return getEpisodeRecordedDate(release).timestampMs;
}

function parseDuration(body: string | null): string {
  if (!body) return '';
  const m = body.match(/METADATA::DURATION::(\d+:\d{2}:\d{2})/);
  return m ? m[1] : '';
}

function parseSourceId(body: string | null): string {
  if (!body) return '';
  const m = body.match(/METADATA::SOURCE_ID::(\S+)/);
  return m ? m[1] : '';
}

function parseCloudTranscribeState(body: string | null): {
  status: 'ready' | 'transcribing' | 'failed' | null;
  stage: string;
  pct: number;
  error: string;
  cloudStatus: string;
  cloudError: string;
} {
  if (!body) return { status: null, stage: '', pct: 0, error: '', cloudStatus: '', cloudError: '' };
  const st = body.match(/METADATA::TRANSCRIBE_STATUS::(\S+)/)?.[1] as
    | 'ready'
    | 'transcribing'
    | 'failed'
    | undefined;
  const stage = body.match(/METADATA::TRANSCRIBE_STAGE::([^\r\n]+)/)?.[1]?.trim() || '';
  const pct = Number(body.match(/METADATA::TRANSCRIBE_PCT::(\d+)/)?.[1] || 0);
  const error = body.match(/METADATA::TRANSCRIBE_ERROR::([^\r\n]+)/)?.[1]?.trim() || '';
  const cloudStatus = body.match(/METADATA::CLOUD_STATUS::(\S+)/)?.[1] || '';
  const cloudError = body.match(/METADATA::CLOUD_ERROR::([^\r\n]+)/)?.[1]?.trim() || '';
  return {
    status: st || null,
    stage,
    pct: Number.isFinite(pct) ? pct : 0,
    error,
    cloudStatus,
    cloudError,
  };
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function findDuplicates(releases: Release[]): DuplicateGroup[] {
  const groups = new Map<string, Release[]>();
  for (const r of releases) {
    const sourceId = parseSourceId(r.body);
    const key = sourceId || r.name || r.tag_name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  return Array.from(groups.entries())
    .filter(([, g]) => g.length > 1)
    .map(([key, g]) => ({
      key,
      releases: sortReleasesByRecordedDate(g, 'desc'),
    }));
}

const LibraryPanel: React.FC<Props> = ({ config, onOpenTranscript }) => {
  const [releases, setReleases] = useState<Release[]>([]);
  const [status, setStatus] = useState<LibraryStatus>('idle');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [dispatching, setDispatching] = useState<number | null>(null);
  const [dispatchMsg, setDispatchMsg] = useState<Record<number, { text: string; isError?: boolean }>>({});
  const [activeCloudJobs, setActiveCloudJobs] = useState<Set<number>>(new Set());
  const [activeDownloadJobs, setActiveDownloadJobs] = useState<Set<number>>(new Set());
  const [search, setSearch] = useState('');
  const [confirmRerun, setConfirmRerun] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [exportMenuId, setExportMenuId] = useState<number | null>(null);
  const [exportingId, setExportingId] = useState<number | null>(null);
  const [summariesBySpaceId, setSummariesBySpaceId] = useState<Record<string, CloudEpisodeSummary>>({});
  const [expandedSummaryId, setExpandedSummaryId] = useState<number | null>(null);
  const [expandedBestClipsId, setExpandedBestClipsId] = useState<number | null>(null);
  const [summaryBusySpaceId, setSummaryBusySpaceId] = useState<string | null>(null);
  const [applyingTitleSpaceId, setApplyingTitleSpaceId] = useState<string | null>(null);
  const exportMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const exportTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const userEpochRef = useRef(0);
  const dispatchingRef = useRef(false);
  const deletingRef = useRef(false);
  const summaryBusyRef = useRef(false);
  const applyingTitleRef = useRef(false);
  const exportingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
      userEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (exportMenuId === null) return;
    const firstItem = exportMenuContainerRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    firstItem?.focus();
    const onMouseDown = (e: MouseEvent) => {
      if (exportMenuContainerRef.current && !exportMenuContainerRef.current.contains(e.target as Node)) {
        setExportMenuId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setExportMenuId(null);
        const trigger = exportTriggerRef.current;
        if (trigger && document.contains(trigger)) trigger.focus();
      } else if (e.key === 'Tab') {
        setExportMenuId(null);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [exportMenuId]);

  const handleExportMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    );
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = -1;
    if (e.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    else if (e.key === 'ArrowUp') nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = items.length - 1;
    if (nextIndex === -1) return;
    e.preventDefault();
    items[nextIndex]?.focus();
  };

  const handleGenerateSummary = async (release: Release, force = false) => {
    const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
    if (!cloudSpaceId || summaryBusyRef.current) return;
    const epoch = userEpochRef.current;
    summaryBusyRef.current = true;
    setExpandedSummaryId(release.id);
    setSummaryBusySpaceId(cloudSpaceId);
    setDispatchMsg(m => {
      const next = { ...m };
      delete next[release.id];
      return next;
    });
    try {
      const res = await generateCloudSpaceSummary(cloudSpaceId, { force });
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setSummariesBySpaceId(prev => ({ ...prev, [cloudSpaceId]: res.summary }));
      setDispatchMsg(m => ({
        ...m,
        [release.id]: { text: force ? 'Summary & chapters updated.' : 'Summary & chapters ready.' },
      }));
    } catch (err) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({
        ...m,
        [release.id]: { text: (err as Error).message || 'Could not generate summary right now.', isError: true },
      }));
    } finally {
      if (epoch === userEpochRef.current) {
        summaryBusyRef.current = false;
        if (mountedRef.current) setSummaryBusySpaceId(null);
      }
    }
  };

  const handleApplySuggestedTitle = async (release: Release, suggestedTitle: string) => {
    const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
    const trimmed = suggestedTitle.trim();
    if (!cloudSpaceId || !trimmed || applyingTitleRef.current) return;
    const epoch = userEpochRef.current;
    applyingTitleRef.current = true;
    setApplyingTitleSpaceId(cloudSpaceId);
    try {
      await updateCloudSpace(cloudSpaceId, { title: trimmed });
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setReleases(prev => prev.map(r => (r.id === release.id ? { ...r, name: trimmed } : r)));
      setDispatchMsg(m => ({ ...m, [release.id]: { text: 'Episode title updated.' } }));
    } catch (err) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({
        ...m,
        [release.id]: { text: (err as Error).message || 'Could not update title.', isError: true },
      }));
    } finally {
      if (epoch === userEpochRef.current) {
        applyingTitleRef.current = false;
        if (mountedRef.current) setApplyingTitleSpaceId(null);
      }
    }
  };

  const handleExportCloudTranscript = async (release: Release, format: TranscriptExportFormat) => {
    const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
    if (!cloudSpaceId || exportingRef.current) return;
    const epoch = userEpochRef.current;
    exportingRef.current = true;
    const trigger = exportTriggerRef.current;
    setExportMenuId(null);
    if (trigger && document.contains(trigger)) trigger.focus();
    setExportingId(release.id);
    setDispatchMsg(m => {
      const next = { ...m };
      delete next[release.id];
      return next;
    });
    try {
      const rawText = await fetchCloudTranscriptText(cloudSpaceId);
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      if (!rawText) throw new Error('Transcript is not available yet.');
      const parsed = parseTranscriptPayload(rawText);
      if (!parsed.utterances.length) throw new Error('This transcript has no speech turns to export.');
      const hostMatch = release.body?.match(/METADATA::HOST::@?([A-Za-z0-9_.\-]+)/);
      const durationMatch = release.body?.match(/METADATA::DURATION::(\d+:\d{2}:\d{2})/);
      const durationLabel = durationMatch?.[1]
        || (parsed.metadata.audioDurationSec && parsed.metadata.audioDurationSec > 0
          ? formatSeconds(parsed.metadata.audioDurationSec)
          : undefined);
      const file = buildTranscriptExportFile(format, {
        episode: release.name || release.tag_name,
        tag: release.tag_name,
        published_at: release.published_at,
        utterances: parsed.utterances,
        metadata: parsed.metadata,
        exportMeta: {
          title: release.name || release.tag_name,
          hostHandle: hostMatch?.[1] || undefined,
          recordedDate: episodeDateDisplay(release),
          durationLabel,
          sourceUrl: release.html_url || undefined,
        },
      });
      triggerBlobDownload(new Blob([file.content], { type: file.mimeType }), file.filename);
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({ ...m, [release.id]: { text: `Downloaded .${format} transcript.` } }));
    } catch (err) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({
        ...m,
        [release.id]: { text: (err as Error).message || 'Could not export transcript.', isError: true },
      }));
    } finally {
      if (epoch === userEpochRef.current) {
        exportingRef.current = false;
        if (mountedRef.current) setExportingId(null);
      }
    }
  };

  const machineRef = useRef(
    createMachine<LibraryStatus, LibraryEvent>(
      {
        id: 'library-panel',
        initial: 'idle',
        states: {
          idle: { FETCH_START: 'loading' },
          loading: { FETCH_SUCCESS: 'success', FETCH_ERROR: 'error', RESET: 'idle' },
          success: { FETCH_START: 'loading', RESET: 'idle' },
          error: { FETCH_START: 'loading', RESET: 'idle' },
        },
        onTransition: (_from, to) => {
          if (mountedRef.current) setStatus(to);
        },
      },
      {}
    )
  );

  const [sort, setSort] = useState<'date-desc' | 'date-asc' | 'dur-desc' | 'dur-asc'>('date-desc');

  const [dupMode, setDupMode] = useState(false);
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState({ done: 0, total: 0 });
  const [deleteError, setDeleteError] = useState('');

  const { play, current, isPlaying } = usePlayerControls();
  const { cloudUser, refreshSession } = useCloudAuth();

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = !!(owner && repo);
  const canLoadDemo = __PUBLIC_BUILD__ && !hasCredentials && !cloudUser;
  const { runs: workflowRuns } = useWorkflowRuns(config, !cloudUser && hasCredentials, null);
  const activeWorkflowRuns = useMemo(
    () => (cloudUser ? [] : workflowRuns.filter(isActiveRun)),
    [cloudUser, workflowRuns]
  );

  const fetchLibrary = useCallback(async () => {
    if (!cloudUser && !hasCredentials && !canLoadDemo) return;
    const seq = ++fetchSeqRef.current;
    machineRef.current.send('FETCH_START');
    setError('');
    try {
      if (cloudUser) {
        const cloudSpaces = await listCloudSpaces();
        if (!mountedRef.current || seq !== fetchSeqRef.current) return;
        const visibleSpaces = cloudSpaces.filter(s => !(s.status === 'failed' && (!s.parts || s.parts.length === 0)));
        const nextSummaries: Record<string, CloudEpisodeSummary> = {};
        for (const s of visibleSpaces) {
          if (s.summary) nextSummaries[s.id] = s.summary;
        }
        setSummariesBySpaceId(nextSummaries);
        const mapped = sortReleasesByRecordedDate(visibleSpaces.map(cloudSpaceToRelease), 'desc');
        setReleases(mapped);
      } else if (canLoadDemo) {
        const summaryIndex = await fetchSummaryIndex('', '').catch(() => []);
        if (!mountedRef.current || seq !== fetchSeqRef.current) return;
        const merged = mergeReleasesWithSummaryIndex([], summaryIndex, '', '');
        setReleases(merged);
      } else {
        const [liveReleases, summaryIndex] = await Promise.all([
          getReleases(config.githubToken, owner, repo),
          fetchSummaryIndex(owner, repo).catch(() => []),
        ]);
        if (!mountedRef.current || seq !== fetchSeqRef.current) return;
        const merged = mergeReleasesWithSummaryIndex(liveReleases, summaryIndex, owner, repo);
        setReleases(merged);
      }
      setLoaded(true);
      setDupMode(false);
      setSelected(new Set());
      machineRef.current.send('FETCH_SUCCESS');
    } catch (e) {
      if (!mountedRef.current || seq !== fetchSeqRef.current) return;
      const msg = (e as Error).message;
      setError(msg);
      machineRef.current.send('FETCH_ERROR');
    }
  }, [cloudUser, config.githubToken, owner, repo, hasCredentials, canLoadDemo]);

  const loading = status === 'loading';
  const prevCloudUserIdRef = useRef<string | null>(cloudUser?.id ?? null);

  useEffect(() => {
    const nextId = cloudUser?.id ?? null;
    if (prevCloudUserIdRef.current !== nextId) {
      prevCloudUserIdRef.current = nextId;
      userEpochRef.current += 1;
      fetchSeqRef.current += 1;
      dispatchingRef.current = false;
      deletingRef.current = false;
      summaryBusyRef.current = false;
      applyingTitleRef.current = false;
      exportingRef.current = false;
      setReleases([]);
      setSummariesBySpaceId({});
      setLoaded(false);
      setError('');
      setDispatching(null);
      setDispatchMsg({});
      setActiveCloudJobs(new Set());
      setActiveDownloadJobs(new Set());
      setSearch('');
      setConfirmRerun(null);
      setConfirmDeleteId(null);
      setExportMenuId(null);
      setExportingId(null);
      setExpandedSummaryId(null);
      setExpandedBestClipsId(null);
      setSummaryBusySpaceId(null);
      setApplyingTitleSpaceId(null);
      setDupMode(false);
      setDupGroups([]);
      setSelected(new Set());
      setDeleting(false);
      setDeleteProgress({ done: 0, total: 0 });
      setDeleteError('');
      machineRef.current.send('RESET');
      void fetchLibrary();
    }
  }, [cloudUser?.id, fetchLibrary]);

  useEffect(() => {
    if ((cloudUser || hasCredentials || canLoadDemo) && !loaded && status === 'idle') {
      fetchLibrary();
    }
  }, [cloudUser, hasCredentials, canLoadDemo, loaded, status, fetchLibrary]);

  const progressOptions = useMemo(
    () => ({
      optimisticTranscribingIds: activeCloudJobs,
      optimisticDownloadingIds: activeDownloadJobs,
      activeRuns: activeWorkflowRuns,
    }),
    [activeCloudJobs, activeDownloadJobs, activeWorkflowRuns]
  );

  const activeWorkCount = useMemo(
    () => releases.filter(r => getEpisodeWorkProgress(r, progressOptions) !== null).length,
    [releases, progressOptions]
  );

  const unmatchedIngestRuns = useMemo(() => {
    if (cloudUser || activeWorkflowRuns.length === 0) return [];
    return activeWorkflowRuns.filter(run => {
      const wfLower = `${run.name || ''} ${run.path || ''}`.toLowerCase();
      if (wfLower.includes('transcribe') || wfLower.includes('diarize') || wfLower.includes('kaggle')) {
        return false;
      }
      if (!wfLower.includes('ingest') && !wfLower.includes('space')) return false;
      const hay = `${run.name || ''} ${run.display_title || ''} ${run.head_commit?.message || ''}`.toLowerCase();
      return !releases.some(rel => {
        const tag = (rel.tag_name || '').trim().toLowerCase();
        const sid = parseSourceId(rel.body).replace(/^xspace:/i, '').trim().toLowerCase();
        return (tag && tag.length >= 4 && hay.includes(tag)) || (sid && sid.length >= 6 && hay.includes(sid));
      });
    });
  }, [cloudUser, activeWorkflowRuns, releases]);

  const hasInFlightCloudWork = useMemo(() => {
    if (!cloudUser) return false;
    if (activeCloudJobs.size > 0 || activeDownloadJobs.size > 0) return true;
    return hasAnyActiveEpisodeWork(releases, progressOptions);
  }, [cloudUser, activeCloudJobs, activeDownloadJobs, releases, progressOptions]);

  // Auto-refresh GitHub library when active GitHub Actions runs finish
  const prevActiveRunCountRef = useRef(activeWorkflowRuns.length);
  useEffect(() => {
    if (cloudUser) return;
    const prev = prevActiveRunCountRef.current;
    prevActiveRunCountRef.current = activeWorkflowRuns.length;
    if (prev > 0 && activeWorkflowRuns.length < prev) {
      void fetchLibrary();
    }
  }, [cloudUser, activeWorkflowRuns.length, fetchLibrary]);

  // Silently refresh Cloud library every 3s while any cloud download or auto-transcription job is in flight
  useEffect(() => {
    if (!cloudUser || !hasInFlightCloudWork) return;
    let cancelled = false;
    const epoch = userEpochRef.current;
    const timer = window.setInterval(async () => {
      try {
        const cloudSpaces = await listCloudSpaces();
        if (cancelled || !mountedRef.current || epoch !== userEpochRef.current) return;
        const visibleSpaces = cloudSpaces.filter(s => !(s.status === 'failed' && (!s.parts || s.parts.length === 0)));
        const nextSummaries: Record<string, CloudEpisodeSummary> = {};
        for (const s of visibleSpaces) {
          if (s.summary) nextSummaries[s.id] = s.summary;
        }
        setSummariesBySpaceId(nextSummaries);
        const mapped = sortReleasesByRecordedDate(visibleSpaces.map(cloudSpaceToRelease), 'desc');
        setReleases(mapped);
        const completedTrIds = new Set<number>();
        const completedDlIds = new Set<number>();
        for (const r of mapped) {
          if (activeCloudJobs.has(r.id) && r.assets.some(a => a.name.endsWith('.json') || a.name.endsWith('.txt'))) {
            completedTrIds.add(r.id);
          }
          const st = parseCloudTranscribeState(r.body).cloudStatus;
          if (activeDownloadJobs.has(r.id) && st === 'ready') {
            completedDlIds.add(r.id);
          }
        }
        if (completedDlIds.size > 0) {
          setActiveDownloadJobs(prev => {
            const next = new Set(prev);
            completedDlIds.forEach(id => next.delete(id));
            return next;
          });
        }
        if (completedTrIds.size > 0) {
          setActiveCloudJobs(prev => {
            const next = new Set(prev);
            completedTrIds.forEach(id => next.delete(id));
            return next;
          });
          setDispatchMsg(prev => {
            const next = { ...prev };
            completedTrIds.forEach(id => {
              next[id] = { text: 'Transcript ready!' };
            });
            return next;
          });
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [cloudUser, hasInFlightCloudWork, activeCloudJobs, activeDownloadJobs]);

  const enterDupMode = () => {
    const groups = findDuplicates(releases);
    setDupGroups(groups);
    const preSelected = new Set<number>();
    for (const g of groups) {
      g.releases.slice(1).forEach(r => preSelected.add(r.id));
    }
    setSelected(preSelected);
    setDupMode(true);
    setDeleteError('');
  };

  const exitDupMode = () => {
    setDupMode(false);
    setSelected(new Set());
    setDeleteError('');
  };

  const toggleSelect = (id: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectAllInGroup = (group: DuplicateGroup) => {
    setSelected(prev => {
      const next = new Set(prev);
      group.releases.slice(1).forEach(r => next.add(r.id));
      return next;
    });
  };

  const handleBulkDelete = async () => {
    if (deletingRef.current || deleting || selected.size === 0) return;
    const epoch = userEpochRef.current;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteError('');
    setDeleteProgress({ done: 0, total: selected.size });
    const ids = [...selected];
    let done = 0;
    const errors: string[] = [];
    for (const id of ids) {
      if (!mountedRef.current || epoch !== userEpochRef.current) break;
      try {
        if (cloudUser) {
          const rel = releases.find(r => r.id === id);
          const cloudIdMatch = rel?.body?.match(/METADATA::CLOUD_ID::([^\s]+)/);
          if (!cloudIdMatch) throw new Error('Missing cloud Space ID.');
          await deleteCloudSpace(cloudIdMatch[1]);
        } else {
          await deleteRelease(config.githubToken, owner, repo, id);
        }
        done++;
        if (mountedRef.current && epoch === userEpochRef.current) {
          setDeleteProgress({ done, total: ids.length });
        }
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    if (epoch !== userEpochRef.current) return;
    deletingRef.current = false;
    if (!mountedRef.current) return;
    setDeleting(false);
    if (errors.length) {
      setDeleteError(`${errors.length} deletion(s) failed: ${errors[0]}`);
    }
    await fetchLibrary();
    if (cloudUser && mountedRef.current && epoch === userEpochRef.current) {
      void refreshSession();
    }
  };

  const handleRerun = async (release: Release) => {
    if (dispatchingRef.current) return;
    const body = release.body || '';
    const explicitSpaceUrl =
      (release.html_url && /https?:\/\/(?:x\.com|twitter\.com)\/i\/spaces\/[A-Za-z0-9]+/i.test(release.html_url)
        ? release.html_url
        : '') ||
      body.match(/https?:\/\/(?:x\.com|twitter\.com)\/i\/spaces\/[A-Za-z0-9]+/i)?.[0];
    const rawSourceId = parseSourceId(body);
    const cleanSourceId = rawSourceId.replace(/^xspace:/i, '');
    const spaceUrl =
      explicitSpaceUrl ||
      (cleanSourceId && !cleanSourceId.startsWith('local_') ? `https://x.com/i/spaces/${cleanSourceId}` : '');

    if (!spaceUrl) {
      setConfirmRerun(null);
      setDispatchMsg(m => ({
        ...m,
        [release.id]: {
          text: 'No original X Space URL/ID found in metadata (cannot re-ingest).',
          isError: true,
        },
      }));
      return;
    }

    const epoch = userEpochRef.current;
    dispatchingRef.current = true;
    setConfirmRerun(null);
    setDispatching(release.id);
    setDispatchMsg(m => {
      const next = { ...m };
      delete next[release.id];
      return next;
    });
    try {
      if (cloudUser) {
        const cloudMeta = parseCloudTranscribeState(body);
        const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
        const res =
          cloudMeta.cloudStatus === 'failed' && cloudSpaceId
            ? await retryCloudSpace(cloudSpaceId, 'url_ingest')
            : await ingestCloudSpaceUrl(spaceUrl);
        if (!mountedRef.current || epoch !== userEpochRef.current) return;
        setActiveDownloadJobs(prev => {
          const next = new Set(prev);
          next.add(release.id);
          return next;
        });
        setDispatchMsg(m => ({
          ...m,
          [release.id]: {
            text: res.liveWait
              ? res.message || 'Space is still live — auto-retrying when it ends.'
              : res.message || 'Space queued for cloud download.',
          },
        }));
        void fetchLibrary();
      } else {
        const mp3Asset = pickFullEpisodeMp3Asset(release.assets);
        if (!mp3Asset) {
          setDispatchMsg(m => ({ ...m, [release.id]: { text: 'No audio asset found to re-run.', isError: true } }));
          return;
        }
        await dispatchWorkflow(
          config.githubToken,
          config.ownerName,
          config.repoName,
          'ingest.yml',
          { space_url: spaceUrl }
        );
        if (!mountedRef.current || epoch !== userEpochRef.current) return;
        setDispatchMsg(m => ({ ...m, [release.id]: { text: 'Workflow dispatched — check Run History.' } }));
      }
    } catch (e) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({ ...m, [release.id]: { text: (e as Error).message, isError: true } }));
    } finally {
      if (epoch === userEpochRef.current) {
        dispatchingRef.current = false;
        if (mountedRef.current) setDispatching(null);
      }
    }
  };

  const handleTranscribe = async (release: Release) => {
    if (dispatchingRef.current) return;
    const epoch = userEpochRef.current;
    dispatchingRef.current = true;
    setDispatching(release.id);
    setDispatchMsg(m => {
      const next = { ...m };
      delete next[release.id];
      return next;
    });
    try {
      if (cloudUser) {
        const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
        if (!cloudSpaceId) {
          throw new Error('Could not identify this cloud Space.');
        }
        const res = await triggerCloudTranscribe(cloudSpaceId);
        if (!mountedRef.current || epoch !== userEpochRef.current) return;
        setDispatchMsg(m => ({
          ...m,
          [release.id]: {
            text: res.message || 'Transcription started (usually takes 1–3 minutes).',
          },
        }));
        if (res.alreadyTranscribed) {
          void fetchLibrary();
        } else {
          setActiveCloudJobs(prev => {
            const next = new Set(prev);
            next.add(release.id);
            return next;
          });
        }
      } else {
        await dispatchWorkflow(
          config.githubToken,
          config.ownerName,
          config.repoName,
          'transcribe_episode.yml',
          { release_tag: release.tag_name, engine: 'kaggle' }
        );
        if (!mountedRef.current || epoch !== userEpochRef.current) return;
        setActiveCloudJobs(prev => {
          const next = new Set(prev);
          next.add(release.id);
          return next;
        });
        setDispatchMsg(m => ({ ...m, [release.id]: { text: 'Transcription started!' } }));
      }
    } catch (e) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({ ...m, [release.id]: { text: (e as Error).message, isError: true } }));
    } finally {
      if (epoch === userEpochRef.current) {
        dispatchingRef.current = false;
        if (mountedRef.current) setDispatching(null);
      }
    }
  };

  const handleDeleteCloudRelease = async (release: Release) => {
    const cloudSpaceId = extractCloudSpaceIdFromRelease(release);
    if (!cloudSpaceId || dispatchingRef.current) return;
    const epoch = userEpochRef.current;
    dispatchingRef.current = true;
    setConfirmDeleteId(null);
    setDispatching(release.id);
    try {
      await deleteCloudSpace(cloudSpaceId);
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setReleases(prev => prev.filter(r => r.id !== release.id));
      void refreshSession();
    } catch (e) {
      if (!mountedRef.current || epoch !== userEpochRef.current) return;
      setDispatchMsg(m => ({ ...m, [release.id]: { text: (e as Error).message, isError: true } }));
    } finally {
      if (epoch === userEpochRef.current) {
        dispatchingRef.current = false;
        if (mountedRef.current) setDispatching(null);
      }
    }
  };

  const [transcriptionStatus, setTranscriptionStatus] = useState<any>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);

  const loadStatusManifest = useCallback(async (signal?: AbortSignal) => {
    if (cloudUser) return;
    try {
      const candidates = [
        ...(owner && repo ? [`https://raw.githubusercontent.com/${owner}/${repo}/master/public/transcripts/transcription_status.json`] : []),
        `/transcripts/transcription_status.json`,
        `./transcripts/transcription_status.json`,
      ];
      const hit = await fetchJsonCandidates<any>(candidates, { signal });
      if (hit?.data && !signal?.aborted) {
        setTranscriptionStatus(hit.data);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        // Manifest optional
      }
    }
  }, [cloudUser, owner, repo]);

  useEffect(() => {
    const controller = new AbortController();
    loadStatusManifest(controller.signal);
    return () => controller.abort();
  }, [loadStatusManifest]);

  function durationToSecs(body: string | null): number {
    const dur = parseDuration(body);
    if (!dur) return -1;
    const [h, m, s] = dur.split(':').map(Number);
    const total = h * 3600 + m * 60 + s;
    return Number.isFinite(total) ? total : -1;
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return releases
      .filter(r => !q || (r.name || r.tag_name || '').toLowerCase().includes(q))
      .sort((a, b) => {
        if (sort === 'date-desc') {
          const diff = episodeDateMs(b) - episodeDateMs(a);
          if (diff !== 0) return diff;
          return new Date(b.published_at || (b as any).created_at || 0).getTime() - new Date(a.published_at || (a as any).created_at || 0).getTime();
        }
        if (sort === 'date-asc') {
          const diff = episodeDateMs(a) - episodeDateMs(b);
          if (diff !== 0) return diff;
          return new Date(a.published_at || (a as any).created_at || 0).getTime() - new Date(b.published_at || (b as any).created_at || 0).getTime();
        }
        if (sort === 'dur-desc') return durationToSecs(b.body) - durationToSecs(a.body);
        if (sort === 'dur-asc') return durationToSecs(a.body) - durationToSecs(b.body);
        return 0;
      });
  }, [releases, search, sort]);

  const { mp3Count, txtCount, untranscribedCount, dupCount } = useMemo(() => {
    const isEpisodeAudio = (name: string) => {
      const lower = name.toLowerCase();
      return lower.endsWith('.m4a') || lower.endsWith('.mp3');
    };
    const isTranscriptAsset = (name: string) =>
      (name.endsWith('.txt') || name.endsWith('.json')) &&
      !name.endsWith('_clips.json') &&
      name !== 'clips_catalog.json' &&
      !name.endsWith('_catalog.json');
    const mp3s = releases.reduce((n, r) => n + r.assets.filter(a => isEpisodeAudio(a.name)).length, 0);
    const txts = releases.reduce((n, r) => n + (r.assets.some(a => isTranscriptAsset(a.name)) ? 1 : 0), 0);
    const untranscribed = releases.filter(r =>
      r.assets.some(a => isEpisodeAudio(a.name)) &&
      !r.assets.some(a => isTranscriptAsset(a.name))
    ).length;
    const dups = findDuplicates(releases).length;
    return { mp3Count: mp3s, txtCount: txts, untranscribedCount: untranscribed, dupCount: dups };
  }, [releases]);

  const rowVirtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 136,
    overscan: 8,
  });

  return (
    <div
      ref={scrollParentRef}
      data-component="library-panel"
      data-state={status}
      className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-48 md:pb-28 max-w-4xl mx-auto w-full"
    >
      <div className="mb-6 flex flex-col sm:flex-row sm:items-start justify-between gap-3 sm:gap-4">
        <div className="min-w-0">
          <h2 className="text-xl sm:text-2xl font-bold text-white mb-1.5 sm:mb-2">Episode Library</h2>
          <p className="text-slate-400 text-xs sm:text-sm break-words">
            {cloudUser ? (
              'Your private SpacePipe Cloud library'
            ) : canLoadDemo ? (
              'Built-in Demo Spaces archive'
            ) : (
              <>
                All archived episodes from{' '}
                <code className="text-slate-300 bg-slate-800 px-1 rounded text-xs">{config.ownerName}/{config.repoName}</code>
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
          {loaded && dupCount > 0 && !dupMode && (
            <button
              type="button"
              onClick={enterDupMode}
              className="flex items-center gap-2 min-h-[40px] sm:min-h-0 px-4 py-2 text-sm font-medium bg-amber-500/20 hover:bg-amber-500/30 text-amber-400 border border-amber-500/30 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <Copy size={14} aria-hidden="true" />
              {dupCount} Duplicate{dupCount !== 1 ? 's' : ''}
            </button>
          )}
          {dupMode && (
            <button
              type="button"
              onClick={exitDupMode}
              className="flex items-center gap-2 min-h-[40px] sm:min-h-0 px-4 py-2 text-sm font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <X size={14} aria-hidden="true" />
              Exit
            </button>
          )}
          <button
            type="button"
            onClick={fetchLibrary}
            disabled={loading || (!cloudUser && !hasCredentials && !canLoadDemo) || deleting}
            className="flex items-center gap-2 min-h-[40px] sm:min-h-0 px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
            {loading ? 'Loading…' : loaded ? 'Refresh' : 'Load Library'}
          </button>
        </div>
      </div>

      {!cloudUser && !hasCredentials && !canLoadDemo && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><AlertCircle size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">GitHub connection required</p>
          <p className="text-slate-500 text-xs mt-1">Connect your account and configure the repo to browse your library.</p>
        </div>
      )}

      {canLoadDemo && (
        <div className="flex items-center justify-between gap-3 p-3.5 mb-5 bg-indigo-500/10 border border-indigo-500/25 rounded-xl text-xs text-indigo-200">
          <span>Browsing built-in Demo Spaces. Sign in free with Google anytime to save your own Spaces and get a personal podcast feed.</span>
        </div>
      )}

      {(cloudUser || hasCredentials) && !loaded && loading && (
        <div role="status" className="flex flex-col items-center justify-center py-20 text-center">
          <Loader size={28} aria-hidden="true" className="text-slate-400 animate-spin mb-4" />
          <p className="text-slate-400 text-sm">{cloudUser ? 'Loading your cloud library…' : 'Fetching releases…'}</p>
        </div>
      )}

      {(cloudUser || hasCredentials) && !loaded && !loading && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><Library size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">Click "Load Library" to fetch your episodes</p>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl mb-4">
          <AlertCircle size={16} aria-hidden="true" className="text-rose-400 flex-shrink-0" />
          <p className="text-sm text-rose-400">{error}</p>
        </div>
      )}

      {loaded && releases.length === 0 && unmatchedIngestRuns.length === 0 && !error && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><Music size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">No episodes yet</p>
          <p className="text-slate-500 text-xs mt-1">Episodes appear here after your first successful ingest run.</p>
        </div>
      )}

      {loaded && releases.length === 0 && unmatchedIngestRuns.length > 0 && !error && (
        <div className="space-y-3 mb-4">
          {unmatchedIngestRuns.map(run => {
            const runProg = getRunWorkProgress(run);
            return (
              <div key={run.id} className="p-4 bg-slate-900 border border-sky-500/30 rounded-xl">
                <p className="text-sm font-semibold text-white truncate">
                  {run.display_title || run.name}
                </p>
                {runProg && (
                  <EpisodeProgressBar
                    progress={runProg}
                    episodeTitle={run.display_title || run.name}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── Duplicate mode ──────────────────────────────────────────────── */}
      {dupMode && (
        <div className="space-y-5">
          <div className="p-4 bg-amber-500/10 border border-amber-500/20 rounded-xl">
            <p className="text-sm text-amber-300 font-medium mb-1">
              Found {dupGroups.length} duplicate group{dupGroups.length !== 1 ? 's' : ''} ({dupGroups.reduce((n, g) => n + g.releases.length - 1, 0)} extra releases)
            </p>
            <p className="text-xs text-amber-400/70">
              The newest release in each group is pre-selected to keep. Tick any release to mark it for deletion.
            </p>
          </div>

          {deleteError && (
            <div role="alert" className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl">
              <AlertCircle size={16} aria-hidden="true" className="text-rose-400 flex-shrink-0" />
              <p className="text-sm text-rose-400">{deleteError}</p>
            </div>
          )}

          {dupGroups.map(group => (
            <div key={group.key} className="border border-amber-500/20 rounded-xl overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2.5 bg-amber-500/10">
                <p className="text-xs font-medium text-amber-300 truncate max-w-xs" title={group.key}>
                  {group.key}
                </p>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-amber-400/60">{group.releases.length} copies</span>
                  <button
                    type="button"
                    onClick={() => selectAllInGroup(group)}
                    className="min-h-[36px] sm:min-h-0 text-[11px] text-amber-400/80 hover:text-amber-300 underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
                  >
                    select all older
                  </button>
                </div>
              </div>
              <div className="divide-y divide-slate-800">
                {group.releases.map((release, idx) => {
                  const isNewest = idx === 0;
                  const isChecked = selected.has(release.id);
                  const mp3 = pickFullEpisodeMp3Asset(release.assets);
                  return (
                    <div
                      key={release.id}
                      className={`flex items-center gap-3 px-4 py-3 transition-colors ${isChecked ? 'bg-rose-500/5' : 'bg-slate-900'}`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelect(release.id)}
                        disabled={deleting}
                        aria-label={`Select ${release.name || release.tag_name} for deletion`}
                        className="w-4 h-4 rounded accent-rose-500 cursor-pointer flex-shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm text-white truncate">{release.name || release.tag_name}</span>
                          {isNewest && (
                            <span className="text-[11px] px-1.5 py-0.5 bg-emerald-500/20 text-emerald-400 rounded font-medium">newest · keep</span>
                          )}
                          {isChecked && (
                            <span className="text-[11px] px-1.5 py-0.5 bg-rose-500/20 text-rose-400 rounded font-medium">marked for deletion</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                          {episodeDateDisplay(release) && (
                            <span className="text-xs text-slate-400">{episodeDateDisplay(release)}</span>
                          )}
                          {mp3 && <span className="text-xs text-slate-500">· {formatSize(mp3.size)}</span>}
                        </div>
                      </div>
                      <a
                        href={release.html_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={cloudUser ? 'Open original Space link' : 'View release on GitHub'}
                        aria-label={cloudUser ? `Open original Space link for ${release.name || release.tag_name}` : `View ${release.name || release.tag_name} on GitHub`}
                        className="p-2 sm:p-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition-colors flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                      </a>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Delete bar */}
          <div className="sticky bottom-20 z-20 bg-slate-950/95 backdrop-blur border border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 sm:gap-4 shadow-2xl">
            {deleting ? (
              <div className="flex items-center gap-3 flex-1">
                <Loader size={16} className="text-rose-400 animate-spin flex-shrink-0" />
                <div className="flex-1">
                  <p className="text-sm text-rose-400 font-medium">Deleting… {deleteProgress.done}/{deleteProgress.total}</p>
                  <div className="mt-1.5 h-1.5 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-rose-500 rounded-full transition-all"
                      style={{ width: `${deleteProgress.total ? (deleteProgress.done / deleteProgress.total) * 100 : 0}%` }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <>
                <p className="text-sm text-slate-400">
                  <span className="text-white font-semibold">{selected.size}</span> release{selected.size !== 1 ? 's' : ''} selected for deletion
                </p>
                <button
                  type="button"
                  onClick={handleBulkDelete}
                  disabled={selected.size === 0}
                  className="flex items-center gap-2 min-h-[40px] sm:min-h-0 px-4 py-2 text-sm font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Delete {selected.size > 0 ? selected.size : ''} Release{selected.size !== 1 ? 's' : ''}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── Normal library view ─────────────────────────────────────────── */}
      {!dupMode && loaded && releases.length > 0 && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: 'Episodes', value: releases.length, color: 'text-indigo-400' },
              { label: 'Audio files', value: mp3Count, color: 'text-emerald-400' },
              { label: 'Transcribed', value: txtCount, color: 'text-amber-400' },
              { label: 'Untranscribed', value: untranscribedCount, color: 'text-rose-400' },
            ].map(s => (
              <div key={s.label} className="p-3 bg-slate-900 border border-slate-800 rounded-xl text-center">
                <p className={`text-xl font-bold ${s.color}`}>{s.value}</p>
                <p className="text-[11px] text-slate-400 uppercase tracking-wide mt-0.5">{s.label}</p>
              </div>
            ))}
          </div>

          {/* Autonomous Transcription Pipeline Status Banner */}
          <div className="p-4 bg-slate-900 border border-indigo-500/30 rounded-xl">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
              <div className="flex items-center gap-2.5">
                <span className="relative flex h-3 w-3">
                  {untranscribedCount > 0 && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>}
                  <span className={`relative inline-flex rounded-full h-3 w-3 ${untranscribedCount > 0 ? 'bg-emerald-500' : 'bg-indigo-400'}`}></span>
                </span>
                <div>
                  <h4 className="text-sm font-bold text-white flex items-center gap-2 flex-wrap">
                    Transcription Pipeline
                    <span className="text-[11px] px-2 py-0.5 rounded-full font-mono font-medium bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                      {cloudUser ? 'AUTO-TRANSCRIPTION' : canLoadDemo ? 'DEMO ARCHIVE' : 'ON-DEMAND & NEW SPACES'}
                    </span>
                    {(activeWorkCount + unmatchedIngestRuns.length) > 0 && (
                      <span className="inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        <Loader size={10} className="animate-spin text-emerald-400" />
                        {activeWorkCount + unmatchedIngestRuns.length} active right now
                      </span>
                    )}
                  </h4>
                  <p className="text-xs text-slate-400 mt-0.5">
                    {cloudUser
                      ? 'New Spaces are transcribed automatically with labeled speakers. Click Transcribe Now on any episode anytime.'
                      : canLoadDemo
                        ? 'Explore sample transcribed Spaces with word-synced playback and speaker labels, or sign in free with Google to save your own.'
                        : 'New spaces are transcribed automatically upon ingestion. Archive backlog episodes remain preserved and can be transcribed individually on demand.'}
                  </p>
                </div>
              </div>
            </div>

            {/* Visual Progress Bar */}
            <div className="space-y-1.5 mt-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">
                  <span className="text-white font-semibold">{txtCount}</span> of <span className="text-white font-semibold">{releases.length}</span> episodes transcribed
                </span>
                <span className="font-mono text-xs font-semibold text-emerald-400">
                  {releases.length > 0 ? ((txtCount / releases.length) * 100).toFixed(1) : 0}%
                </span>
              </div>
              <div className="w-full bg-slate-800 rounded-full h-2 overflow-hidden border border-slate-700/50">
                <div
                  className="bg-indigo-500 h-2 rounded-full transition-all duration-500"
                  style={{ width: `${releases.length > 0 && txtCount > 0 ? Math.min(100, Math.max(2, (txtCount / releases.length) * 100)) : 0}%` }}
                />
              </div>
            </div>

            {untranscribedCount > 0 && transcriptionStatus?.next_in_queue && transcriptionStatus.next_in_queue.length > 0 && (
              <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex items-center gap-2 text-[11px] text-slate-400 overflow-x-auto">
                <span className="text-slate-400 uppercase tracking-wider text-[11px] font-bold flex-shrink-0">Next in Queue:</span>
                {transcriptionStatus.next_in_queue.slice(0, 3).map((item: any, i: number) => (
                  <span key={item.tag} className="bg-slate-800/80 border border-slate-700/50 px-2 py-0.5 rounded text-slate-300 truncate max-w-[180px]" title={`${item.name} (${item.date})`}>
                    #{i + 1} {item.name}
                  </span>
                ))}
                {transcriptionStatus.next_in_queue.length > 3 && untranscribedCount > 3 && (
                  <span className="text-slate-400 text-[11px] flex-shrink-0">+{untranscribedCount - 3} more</span>
                )}
              </div>
            )}

            {transcriptionStatus?.fatal_error && (
              <div className="mt-3 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg flex items-start gap-2.5">
                <AlertCircle size={15} className="text-rose-400 flex-shrink-0 mt-0.5" />
                <div className="flex-1">
                  <p className="text-xs font-semibold text-rose-300">Cloud Transcription Notice</p>
                  <p className="text-xs text-rose-400/90 mt-0.5">
                    {transcriptionStatus.fatal_error}
                  </p>
                  {transcriptionStatus.fatal_error.toLowerCase().includes('kaggle') && (
                    <a
                      href="https://www.kaggle.com"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:text-rose-200 underline mt-1.5 font-medium"
                    >
                      Open Kaggle Dashboard <ExternalLink size={11} />
                    </a>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              aria-label="Search episodes"
              placeholder="Search episodes…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="flex-1 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
            />
            <div role="group" aria-label="Sort episodes" className="grid grid-cols-4 sm:flex items-center gap-1 bg-slate-900 border border-slate-800 rounded-lg p-1 flex-shrink-0">
              {(
                [
                  { value: 'date-desc', label: 'Newest' },
                  { value: 'date-asc',  label: 'Oldest' },
                  { value: 'dur-desc',  label: 'Longest' },
                  { value: 'dur-asc',   label: 'Shortest' },
                ] as const
              ).map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={sort === opt.value}
                  onClick={() => setSort(opt.value)}
                  className={`px-2 sm:px-2.5 py-2 sm:py-1 min-h-[38px] sm:min-h-0 text-xs rounded-md font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                    sort === opt.value
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-slate-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {unmatchedIngestRuns.length > 0 && (
            <div className="space-y-2">
              {unmatchedIngestRuns.map(run => {
                const runProg = getRunWorkProgress(run);
                return (
                  <div key={run.id} className="p-4 bg-slate-900 border border-sky-500/30 rounded-xl">
                    <p className="text-sm font-semibold text-white truncate">
                      {run.display_title || run.name}
                    </p>
                    {runProg && (
                      <EpisodeProgressBar
                        progress={runProg}
                        episodeTitle={run.display_title || run.name}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div
            style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}
          >
            {rowVirtualizer.getVirtualItems().map(virtualRow => {
              const release = filtered[virtualRow.index];
              if (!release) return null;
              const parts = getReleaseParts(release);
              const isMultiPart = parts.length > 1;
              const mp3 = isMultiPart ? parts[0]?.mp3Asset : pickFullEpisodeMp3Asset(release.assets);
              const txt = isMultiPart ? parts[0]?.transcriptAsset : release.assets.find(a => (a.name.endsWith('.txt') || a.name.endsWith('.json')) && !a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json' && !a.name.endsWith('_catalog.json'));
              const duration = parseDuration(release.body);
              const sourceId = parseSourceId(release.body);
              const epDate = episodeDateDisplay(release);
              const workProgress = getEpisodeWorkProgress(release, progressOptions);
              const cloudSpaceId = cloudUser ? extractCloudSpaceIdFromRelease(release) : null;
              const epSummary = cloudSpaceId ? summariesBySpaceId[cloudSpaceId] || null : null;
              const isSummaryOpen = expandedSummaryId === release.id;
              const isBestClipsOpen = expandedBestClipsId === release.id;
              const isSummaryBusy = Boolean(cloudSpaceId && summaryBusySpaceId === cloudSpaceId);

              const isCurrent = current?.id === release.id;
              return (
                <div
                  key={release.id}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                    paddingBottom: '8px',
                    zIndex: exportMenuId === release.id ? 40 : undefined,
                  }}
                >
                <div
                  className={`p-4 bg-slate-900 border rounded-xl transition-all ${
                    workProgress
                      ? workProgress.phase === 'downloading'
                        ? 'border-sky-500/35 hover:border-sky-400/50'
                        : 'border-emerald-500/35 hover:border-emerald-400/50'
                      : 'border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      onClick={() => mp3 && play({ id: release.id, title: isMultiPart ? `${release.name || release.tag_name} (Part 1)` : (release.name || release.tag_name), audioUrl: mp3.browser_download_url })}
                      disabled={!mp3}
                      aria-label={
                        mp3
                          ? `Play ${release.name || release.tag_name}${isMultiPart ? ' (Part 1)' : ''}`
                          : workProgress?.phase === 'downloading'
                            ? `Downloading ${release.name || release.tag_name}`
                            : `No audio available for ${release.name || release.tag_name}`
                      }
                      className="flex-shrink-0 w-10 h-10 sm:w-9 sm:h-9 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/20 disabled:opacity-40 disabled:cursor-not-allowed rounded-full mt-0.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                      title={
                        mp3
                          ? (isMultiPart ? 'Play Part 1' : 'Play episode')
                          : workProgress?.phase === 'downloading'
                            ? 'Downloading audio…'
                            : 'No audio file on this release'
                      }
                    >
                      {!mp3 && workProgress?.phase === 'downloading' ? (
                        <Loader size={14} aria-hidden="true" className="text-sky-400 animate-spin" />
                      ) : isCurrent && isPlaying ? (
                        <Music size={14} aria-hidden="true" className="text-indigo-400 animate-pulse" />
                      ) : (
                        <Play size={14} aria-hidden="true" className="text-indigo-400 translate-x-0.5" />
                      )}
                    </button>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-white truncate">{release.name || release.tag_name}</p>
                      <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap mt-0.5">
                        {epDate && <span className="text-xs text-slate-400">{epDate}</span>}
                        {duration && <span className="text-xs text-slate-400">· {duration}</span>}
                        {mp3 && !isMultiPart && mp3.size > 0 && <span className="text-xs text-slate-500">· {formatSize(mp3.size)}</span>}
                      </div>
                      {!cloudUser && sourceId && (
                        <p className="text-[11px] text-slate-500 mt-0.5 font-mono truncate">ID: {sourceId}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 sm:gap-1.5 flex-shrink-0">
                      {release.html_url && (
                        <a
                          href={release.html_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={cloudUser ? `Open original Space link for ${release.name || release.tag_name}` : `View ${release.name || release.tag_name} on GitHub`}
                          className="p-2 sm:p-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-slate-400 hover:text-slate-300 hover:bg-slate-800 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title={cloudUser ? 'Open original Space link' : 'View release on GitHub'}
                        >
                          <ExternalLink size={14} aria-hidden="true" />
                        </a>
                      )}
                      {mp3 && (
                        <a
                          href={mp3.browser_download_url}
                          aria-label={`Download ${release.name || release.tag_name} audio`}
                          className="p-2 sm:p-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                          title={mp3.name.toLowerCase().endsWith('.m4a') ? 'Download M4A' : 'Download MP3'}
                        >
                          <Download size={14} aria-hidden="true" />
                        </a>
                      )}
                      {cloudUser && (
                        confirmDeleteId === release.id ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleDeleteCloudRelease(release)}
                              className="px-2.5 py-1.5 sm:px-2 sm:py-1 min-h-[36px] sm:min-h-0 text-[11px] font-medium bg-rose-600 hover:bg-rose-500 text-white rounded-md cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2.5 py-1.5 sm:px-2 sm:py-1 min-h-[36px] sm:min-h-0 text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(release.id)}
                            disabled={dispatching === release.id}
                            aria-label={`Delete ${release.name || release.tag_name}`}
                            className="p-2 sm:p-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-slate-400 sm:text-slate-500 hover:text-rose-400 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                            title="Delete this Space from your cloud storage"
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        )
                      )}
                    </div>
                  </div>
                  <div className="mt-2.5 sm:pl-12">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                            {txt && (
                              <button
                                type="button"
                                onClick={() => onOpenTranscript?.(release.id)}
                                className="flex items-center gap-1 text-[11px] px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-0.5 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 border border-amber-500/30 rounded font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                                title="Open interactive transcript and sync audio"
                              >
                                <FileText size={10} aria-hidden="true" /> View Transcript{isMultiPart ? ` (${parts.length} Parts)` : ''}
                              </button>
                            )}
                            {cloudUser && txt && (
                              <button
                                type="button"
                                disabled={isSummaryBusy}
                                onClick={() => {
                                  if (epSummary) {
                                    setExpandedSummaryId(prev => (prev === release.id ? null : release.id));
                                  } else {
                                    void handleGenerateSummary(release, false);
                                  }
                                }}
                                aria-expanded={isSummaryOpen}
                                className={`flex items-center gap-1 text-[11px] px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-0.5 border rounded font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                  epSummary
                                    ? 'bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border-indigo-500/30'
                                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                                }`}
                                title={epSummary ? 'View AI summary, suggested title, and chapters' : 'Generate AI summary, suggested title, and chapters'}
                              >
                                {isSummaryBusy
                                  ? <Loader size={10} aria-hidden="true" className="animate-spin text-indigo-300" />
                                  : <Sparkles size={10} aria-hidden="true" className={epSummary ? 'text-indigo-300' : 'text-amber-400'} />}
                                <span>
                                  {isSummaryBusy
                                    ? 'Summarizing…'
                                    : epSummary
                                      ? `Summary${epSummary.chapters.length > 0 ? ` · ${epSummary.chapters.length}` : ''}`
                                      : 'Summary'}
                                </span>
                              </button>
                            )}
                            {cloudUser && txt && (
                              <button
                                type="button"
                                onClick={() => setExpandedBestClipsId(prev => (prev === release.id ? null : release.id))}
                                aria-expanded={isBestClipsOpen}
                                className={`flex items-center gap-1 text-[11px] px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-0.5 border rounded font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                                  isBestClipsOpen
                                    ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                                }`}
                                title="Find standout highlight moments and cut straight to clips.xml"
                              >
                                <Scissors size={10} aria-hidden="true" className="text-amber-400" />
                                <span>Best Clips</span>
                              </button>
                            )}
                            {cloudUser && txt && (
                              <div
                                className="relative"
                                ref={exportMenuId === release.id ? exportMenuContainerRef : undefined}
                              >
                                <button
                                  ref={exportMenuId === release.id ? exportTriggerRef : undefined}
                                  type="button"
                                  disabled={exportingId === release.id}
                                  onClick={() => setExportMenuId(prev => (prev === release.id ? null : release.id))}
                                  aria-haspopup="menu"
                                  aria-expanded={exportMenuId === release.id}
                                  className="flex items-center gap-1 text-[11px] px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                  title="Download transcript as .txt, .srt, .vtt, .md, or .json"
                                >
                                  {exportingId === release.id
                                    ? <Loader size={10} aria-hidden="true" className="animate-spin text-indigo-300" />
                                    : <Download size={10} aria-hidden="true" className="text-slate-400" />}
                                  <span>{exportingId === release.id ? 'Exporting…' : 'Export'}</span>
                                  <ChevronDown size={10} aria-hidden="true" className={`text-slate-400 transition-transform ${exportMenuId === release.id ? 'rotate-180' : ''}`} />
                                </button>
                                {exportMenuId === release.id && (
                                  <div
                                    role="menu"
                                    aria-label={`Export transcript for ${release.name || release.tag_name}`}
                                    onKeyDown={handleExportMenuKeyDown}
                                    className="absolute left-0 top-full mt-1 w-56 max-w-[calc(100vw-3rem)] bg-slate-900 border border-slate-700 rounded-xl shadow-2xl py-1 z-50"
                                  >
                                    {TRANSCRIPT_EXPORT_OPTIONS.map(opt => (
                                      <button
                                        key={opt.format}
                                        type="button"
                                        role="menuitem"
                                        onClick={() => void handleExportCloudTranscript(release, opt.format)}
                                        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-left text-slate-200 hover:text-white hover:bg-slate-800 focus-visible:bg-slate-800 focus-visible:outline-none transition-colors cursor-pointer"
                                      >
                                        <Download size={12} aria-hidden="true" className="flex-shrink-0 text-slate-400" />
                                        <span className="flex-1 font-medium">{opt.label}</span>
                                        <span className="text-[10px] text-slate-500 whitespace-nowrap">{opt.hint}</span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                            {(() => {
                              const ytMatch = release.body ? /METADATA::YOUTUBE(?:_STATUS)?::([A-Za-z0-9_-]+)/i.exec(release.body) : null;
                              const isApproved = ytMatch && ytMatch[1].toUpperCase() === 'APPROVED';
                              const isUnlisted = ytMatch && ['UNLISTED', 'DRAFT', 'PENDING', 'NO'].includes(ytMatch[1].toUpperCase());
                              return isApproved ? (
                                <span className="flex items-center gap-1 text-[11px] px-2 py-0.5 bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 rounded font-medium" title="Approved for YouTube feed (podcast.xml)">
                                  YouTube: Approved
                                </span>
                              ) : isUnlisted && owner && repo ? (
                                <a
                                  href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/manage_youtube_approval.yml`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flex items-center gap-1 text-[11px] px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-amber-400/90 border border-amber-500/30 rounded font-medium transition-colors"
                                  title="Unlisted (held back from YouTube). Click to approve in GitHub Actions."
                                >
                                  YouTube: Unlisted <ExternalLink size={9} aria-hidden="true" />
                                </a>
                              ) : null;
                            })()}
                          </div>
                          {cloudUser && epSummary && !isSummaryOpen && (
                            <p className="text-xs text-slate-400 mt-1.5 line-clamp-2 leading-relaxed">
                              {epSummary.summary}
                            </p>
                          )}
                          {cloudUser && isSummaryOpen && (
                            <div className="mt-2.5 p-3 bg-slate-950/70 border border-slate-800 rounded-lg space-y-2.5">
                              {isSummaryBusy && !epSummary ? (
                                <div className="flex items-center gap-2 text-xs text-slate-400">
                                  <Loader size={12} className="animate-spin text-indigo-400" />
                                  <span>Generating summary, title idea, and chapters…</span>
                                </div>
                              ) : epSummary ? (
                                <>
                                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                                    <p className="text-xs text-slate-200 leading-relaxed min-w-0">{epSummary.summary}</p>
                                    <button
                                      type="button"
                                      onClick={() => void handleGenerateSummary(release, true)}
                                      disabled={isSummaryBusy}
                                      className="self-start flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-1 text-[11px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                      title="Regenerate summary and chapters"
                                    >
                                      <RefreshCw size={10} aria-hidden="true" className={isSummaryBusy ? 'animate-spin' : ''} />
                                      <span>Refresh</span>
                                    </button>
                                  </div>
                                  {epSummary.suggestedTitle && epSummary.suggestedTitle !== (release.name || '').trim() && (
                                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 flex-wrap">
                                      <div className="min-w-0 text-[11px] text-slate-400">
                                        <span className="text-slate-500 mr-1.5">Suggested title:</span>
                                        <span className="text-slate-200 font-medium">{epSummary.suggestedTitle}</span>
                                      </div>
                                      <button
                                        type="button"
                                        disabled={Boolean(cloudSpaceId && applyingTitleSpaceId === cloudSpaceId)}
                                        onClick={() => void handleApplySuggestedTitle(release, epSummary.suggestedTitle)}
                                        className="flex-shrink-0 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 sm:px-2 sm:py-1 text-[11px] font-medium bg-indigo-600/30 hover:bg-indigo-600 text-indigo-200 hover:text-white border border-indigo-500/40 rounded transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                      >
                                        {cloudSpaceId && applyingTitleSpaceId === cloudSpaceId ? 'Saving…' : 'Use Title'}
                                      </button>
                                    </div>
                                  )}
                                  {epSummary.chapters.length > 0 && (
                                    <div className="pt-2 border-t border-slate-800/80">
                                      <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
                                        Chapters ({epSummary.chapters.length})
                                      </p>
                                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                        {epSummary.chapters.map((ch, idx) => {
                                          const stitched = isMultiPart
                                            ? parts
                                                .filter(item => Boolean(item.mp3Asset?.browser_download_url))
                                                .map(item => ({
                                                  partNumber: item.partNumber,
                                                  label: item.label,
                                                  audioUrl: item.mp3Asset!.browser_download_url,
                                                  startSec: item.partStartSec ?? 0,
                                                  endSec: item.partEndSec ?? null,
                                                  durationSec: item.durationSec,
                                                }))
                                            : undefined;
                                          return (
                                            <button
                                              key={`${ch.startSec}-${idx}`}
                                              type="button"
                                              disabled={!mp3}
                                              onClick={() => mp3 && play({
                                                id: release.id,
                                                baseTitle: release.name || release.tag_name,
                                                title: isMultiPart ? `${release.name || release.tag_name} (Part 1)` : (release.name || release.tag_name),
                                                audioUrl: mp3.browser_download_url,
                                                parts: stitched && stitched.length > 1 ? stitched : undefined,
                                              }, ch.startSec)}
                                              className="flex items-start gap-2 text-left px-2.5 py-2 sm:px-2 sm:py-1.5 min-h-[40px] sm:min-h-0 rounded-md bg-slate-900/90 hover:bg-slate-800 border border-slate-800/90 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                            >
                                              <span className="font-mono text-[11px] text-indigo-300 flex-shrink-0 mt-0.5">
                                                {formatChapterTimestamp(ch.startSec)}
                                              </span>
                                              <span className="text-xs text-slate-200 line-clamp-2 sm:truncate">{ch.title}</span>
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  )}
                                </>
                              ) : null}
                            </div>
                          )}
                          {cloudUser && cloudSpaceId && isBestClipsOpen && (
                            <div className="mt-2.5">
                              <CloudBestClipsCard
                                spaceId={cloudSpaceId}
                                autoFindIfMissing
                                hasAudio={Boolean(mp3) && !/METADATA::AUDIO_CLEARED::1/.test(release.body || '')}
                                parts={(() => {
                                  const mapped = parts
                                    .filter(item => Boolean(item.mp3Asset?.browser_download_url))
                                    .map(item => ({
                                      audioUrl: item.mp3Asset!.browser_download_url,
                                      startSec: item.partStartSec ?? 0,
                                      endSec: item.partEndSec ?? null,
                                      durationSec: item.durationSec ?? 0,
                                    }));
                                  if (mapped.length > 0) return mapped;
                                  return mp3 ? [{ audioUrl: mp3.browser_download_url, startSec: 0, endSec: null, durationSec: 0 }] : [];
                                })()}
                                onClose={() => setExpandedBestClipsId(null)}
                              />
                            </div>
                          )}
                          {isMultiPart && (
                            <div className="flex items-center gap-1.5 flex-wrap mt-2.5 pt-2 border-t border-slate-800/60">
                              <span className="text-[11px] uppercase font-bold text-slate-400 tracking-wider">Parts:</span>
                              {parts.map(p => {
                                const isThisPartPlaying = current?.id === release.id && current?.audioUrl === p.mp3Asset?.browser_download_url && isPlaying;
                                const stitchedParts = parts
                                  .filter(item => Boolean(item.mp3Asset?.browser_download_url))
                                  .map(item => ({
                                    partNumber: item.partNumber,
                                    label: item.label,
                                    audioUrl: item.mp3Asset!.browser_download_url,
                                    startSec: item.partStartSec ?? 0,
                                    endSec: item.partEndSec ?? null,
                                    durationSec: item.durationSec,
                                  }));
                                return (
                                  <button
                                    key={p.partNumber}
                                    type="button"
                                    disabled={!p.mp3Asset}
                                    onClick={() => p.mp3Asset && play({
                                      id: release.id,
                                      baseTitle: release.name || release.tag_name,
                                      title: `${release.name || release.tag_name} (${p.label})`,
                                      audioUrl: p.mp3Asset.browser_download_url,
                                      parts: stitchedParts.length > 1 ? stitchedParts : undefined,
                                    }, p.partStartSec ?? 0)}
                                    className={`flex items-center gap-1.5 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 text-xs rounded-lg transition-all border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                      isThisPartPlaying
                                        ? 'bg-indigo-600 text-white border-indigo-500 shadow-md'
                                        : 'bg-slate-800/90 hover:bg-indigo-600/20 text-indigo-300 border-slate-700 hover:border-indigo-500/40'
                                    }`}
                                    title={p.mp3Asset ? `Play ${p.label}` : `No audio file for ${p.label}`}
                                  >
                                    {isThisPartPlaying ? <Music size={11} aria-hidden="true" className="animate-pulse text-white" /> : <Play size={11} aria-hidden="true" />}
                                    <span className="font-semibold">{p.label}</span>
                                    {p.mp3Asset && <span className="text-[11px] opacity-75 font-mono">({formatSize(p.mp3Asset.size)})</span>}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>

                      {workProgress && (
                        <EpisodeProgressBar
                          progress={workProgress}
                          episodeTitle={release.name || release.tag_name}
                        />
                      )}

                      {!canLoadDemo && (
                      <div className="mt-2 flex items-center gap-2 flex-wrap">
                        {confirmRerun === release.id ? (
                          <>
                            <span className="text-xs text-amber-400">{cloudUser ? 'Re-download this episode?' : 'Re-ingest this episode?'}</span>
                            <button
                              type="button"
                              onClick={() => handleRerun(release)}
                              className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[36px] sm:min-h-0 text-xs bg-amber-500/20 text-amber-400 rounded hover:bg-amber-500/30 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRerun(null)}
                              className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[36px] sm:min-h-0 text-xs bg-slate-800 text-slate-400 rounded hover:bg-slate-700 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                            >
                              Cancel
                            </button>
                          </>
                        ) : !workProgress ? (
                          (() => {
                            const cloudMeta = cloudUser ? parseCloudTranscribeState(release.body) : null;
                            const isCloudFailed = cloudMeta?.cloudStatus === 'failed';
                            return (
                              <>
                                <button
                                  type="button"
                                  onClick={() => (isCloudFailed ? void handleRerun(release) : setConfirmRerun(release.id))}
                                  disabled={dispatching === release.id}
                                  className={`flex items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[36px] sm:min-h-0 text-[11px] rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                                    isCloudFailed
                                      ? 'bg-indigo-600/35 hover:bg-indigo-600 text-indigo-100 border border-indigo-500/40 font-medium px-2.5 py-1'
                                      : 'text-slate-400 hover:text-slate-300 hover:bg-slate-800'
                                  }`}
                                >
                                  {dispatching === release.id
                                    ? <Loader size={9} aria-hidden="true" className="animate-spin" />
                                    : <RotateCcw size={9} aria-hidden="true" />}
                                  {cloudUser ? (isCloudFailed ? 'Retry Download' : 'Re-download') : 'Re-ingest'}
                                </button>
                                {isCloudFailed && cloudMeta?.cloudError && !dispatchMsg[release.id] && (
                                  <span role="alert" className="text-[11px] text-rose-400 break-words">{cloudMeta.cloudError}</span>
                                )}
                              </>
                            );
                          })()
                        ) : null}
                        {!txt && mp3 && !workProgress && (() => {
                          const cloudTr = parseCloudTranscribeState(release.body);
                          return (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {!cloudUser && (
                                <span className="text-[11px] text-amber-400/90 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded font-medium">
                                  Queued for Auto-Transcription
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleTranscribe(release)}
                                disabled={dispatching === release.id}
                                className="flex items-center gap-1 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 text-[11px] text-indigo-200 hover:text-white bg-indigo-600/40 hover:bg-indigo-600 border border-indigo-500/40 rounded transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                                title={cloudUser ? 'Generate a searchable transcript with speaker labels' : 'Prioritize this episode immediately out of order'}
                              >
                                {dispatching === release.id
                                  ? <Loader size={10} aria-hidden="true" className="animate-spin" />
                                  : <Sparkles size={10} aria-hidden="true" className="text-amber-400" />}
                                {cloudUser
                                  ? (cloudTr.status === 'failed' ? 'Retry Transcribe' : 'Transcribe Now')
                                  : 'Prioritize Now'}
                              </button>
                              {cloudUser && cloudTr.status === 'failed' && cloudTr.error && !dispatchMsg[release.id] && (
                                <span role="alert" className="text-[11px] text-rose-400 break-words">
                                  {cloudTr.error}
                                </span>
                              )}
                            </div>
                          );
                        })()}
                        {dispatchMsg[release.id] && !workProgress && (
                          <span
                            role={dispatchMsg[release.id].isError ? 'alert' : 'status'}
                            className={`text-[11px] break-words ${dispatchMsg[release.id].isError ? 'text-rose-400' : 'text-emerald-400'}`}
                          >
                            {!dispatchMsg[release.id].isError
                              ? <CheckCircle size={9} aria-hidden="true" className="inline mr-1" />
                              : null}
                            {dispatchMsg[release.id].text}
                          </span>
                        )}
                      </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {filtered.length === 0 && search && (
            <p className="text-center text-slate-500 text-sm py-8">No episodes match "{search}"</p>
          )}
        </div>
      )}
    </div>
  );
};

export default LibraryPanel;
