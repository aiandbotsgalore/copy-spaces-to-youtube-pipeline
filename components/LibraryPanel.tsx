import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Library, RefreshCw, ExternalLink, Download, Play, AlertCircle,
  CheckCircle, Loader, Music, FileText, RotateCcw, Copy, Trash2, X, Sparkles
} from 'lucide-react';
import { Release, EnhancedConfig } from '../types';
import { getReleases, dispatchWorkflow, deleteRelease, getReleaseParts, pickFullEpisodeMp3Asset, mergeReleasesWithSummaryIndex } from '../utils/github';
import { fetchSummaryIndex } from '../utils/transcriptData';
import { usePlayerControls } from '../contexts/PlayerContext';
import { getEpisodeRecordedDate, sortReleasesByRecordedDate } from '../utils/dates';
import { createMachine } from '../utils/stateMachine';
import { fetchJsonCandidates } from '../utils/safeFetch';

export type LibraryStatus = 'idle' | 'loading' | 'success' | 'error';
type LibraryEvent = 'FETCH_START' | 'FETCH_SUCCESS' | 'FETCH_ERROR';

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

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatSize(bytes: number): string {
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
  const [dispatchMsg, setDispatchMsg] = useState<Record<number, string>>({});
  const [search, setSearch] = useState('');
  const [confirmRerun, setConfirmRerun] = useState<number | null>(null);

  const machineRef = useRef(
    createMachine<LibraryStatus, LibraryEvent>(
      {
        id: 'library-panel',
        initial: 'idle',
        states: {
          idle: { FETCH_START: 'loading' },
          loading: { FETCH_SUCCESS: 'success', FETCH_ERROR: 'error' },
          success: { FETCH_START: 'loading' },
          error: { FETCH_START: 'loading' },
        },
        onTransition: (_from, to) => setStatus(to),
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

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const hasCredentials = !!(owner && repo);
  const canLoadDemo = __PUBLIC_BUILD__ && !hasCredentials;

  const fetchLibrary = useCallback(async () => {
    if (!hasCredentials && !canLoadDemo) return;
    machineRef.current.send('FETCH_START');
    setError('');
    try {
      if (canLoadDemo) {
        const summaryIndex = await fetchSummaryIndex('', '').catch(() => []);
        const merged = mergeReleasesWithSummaryIndex([], summaryIndex, '', '');
        setReleases(merged);
      } else {
        const [liveReleases, summaryIndex] = await Promise.all([
          getReleases(config.githubToken, owner, repo),
          fetchSummaryIndex(owner, repo).catch(() => []),
        ]);
        const merged = mergeReleasesWithSummaryIndex(liveReleases, summaryIndex, owner, repo);
        setReleases(merged);
      }
      setLoaded(true);
      setDupMode(false);
      setSelected(new Set());
      machineRef.current.send('FETCH_SUCCESS');
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      machineRef.current.send('FETCH_ERROR');
    }
  }, [config.githubToken, owner, repo, hasCredentials, canLoadDemo]);

  const loading = status === 'loading';

  useEffect(() => {
    if ((hasCredentials || canLoadDemo) && !loaded && status === 'idle') {
      fetchLibrary();
    }
  }, [hasCredentials, canLoadDemo, loaded, status, fetchLibrary]);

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
    if (selected.size === 0) return;
    setDeleting(true);
    setDeleteError('');
    setDeleteProgress({ done: 0, total: selected.size });
    const ids = [...selected];
    let done = 0;
    const errors: string[] = [];
      for (const id of ids) {
        try {
          await deleteRelease(config.githubToken, owner, repo, id);
          done++;
        setDeleteProgress({ done, total: ids.length });
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    setDeleting(false);
    if (errors.length) {
      setDeleteError(`${errors.length} deletion(s) failed: ${errors[0]}`);
    }
    await fetchLibrary();
  };

  const handleRerun = async (release: Release) => {
    const mp3Asset = pickFullEpisodeMp3Asset(release.assets);
    if (!mp3Asset) {
      setDispatchMsg(m => ({ ...m, [release.id]: 'No audio asset found to re-run.' }));
      return;
    }
    const body = release.body || '';
    const explicitSpaceUrl = body.match(/https?:\/\/(?:x\.com|twitter\.com)\/i\/spaces\/[A-Za-z0-9]+/i)?.[0];
    const sourceId = parseSourceId(body);
    const spaceUrl =
      explicitSpaceUrl ||
      (sourceId && !sourceId.startsWith('local_') ? `https://x.com/i/spaces/${sourceId}` : '');

    if (!spaceUrl) {
      setConfirmRerun(null);
      setDispatchMsg(m => ({
        ...m,
        [release.id]: 'No original X Space URL/ID in release metadata (cannot re-ingest from GitHub Release URL).',
      }));
      return;
    }

    setConfirmRerun(null);
    setDispatching(release.id);
    setDispatchMsg(m => ({ ...m, [release.id]: '' }));
    try {
      await dispatchWorkflow(
        config.githubToken,
        config.ownerName,
        config.repoName,
        'ingest.yml',
        { space_url: spaceUrl }
      );
      setDispatchMsg(m => ({ ...m, [release.id]: 'Workflow dispatched — check Run History.' }));
    } catch (e) {
      setDispatchMsg(m => ({ ...m, [release.id]: (e as Error).message }));
    } finally {
      setDispatching(null);
    }
  };

  const handleTranscribe = async (release: Release) => {
    setDispatching(release.id);
    setDispatchMsg(m => ({ ...m, [release.id]: '' }));
    try {
      await dispatchWorkflow(
        config.githubToken,
        config.ownerName,
        config.repoName,
        'transcribe_episode.yml',
        { release_tag: release.tag_name, engine: 'kaggle' }
      );
      setDispatchMsg(m => ({ ...m, [release.id]: 'Transcription dispatched!' }));
    } catch (e) {
      setDispatchMsg(m => ({ ...m, [release.id]: (e as Error).message }));
    } finally {
      setDispatching(null);
    }
  };

  const [transcriptionStatus, setTranscriptionStatus] = useState<any>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);

  const loadStatusManifest = useCallback(async (signal?: AbortSignal) => {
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
  }, [owner, repo]);

  useEffect(() => {
    const controller = new AbortController();
    loadStatusManifest(controller.signal);
    return () => controller.abort();
  }, [loadStatusManifest]);

  function durationToSecs(body: string | null): number {
    const dur = parseDuration(body);
    if (!dur) return -1;
    const [h, m, s] = dur.split(':').map(Number);
    return h * 3600 + m * 60 + s;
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
    const mp3s = releases.reduce((n, r) => n + r.assets.filter(a => isEpisodeAudio(a.name)).length, 0);
    const txts = releases.reduce((n, r) => n + (r.assets.some(a => a.name.endsWith('.txt') || (a.name.endsWith('.json') && !a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json')) ? 1 : 0), 0);
    const untranscribed = releases.filter(r =>
      r.assets.some(a => isEpisodeAudio(a.name)) &&
      !r.assets.some(a => (a.name.endsWith('.txt') || a.name.endsWith('.json')) && !a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json')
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
      className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-28 max-w-4xl mx-auto w-full"
    >
      <div className="mb-6 flex flex-col sm:flex-row sm:items-start justify-between gap-3 sm:gap-4">
        <div className="min-w-0">
          <h2 className="text-xl sm:text-2xl font-bold text-white mb-1.5 sm:mb-2">Episode Library</h2>
          <p className="text-slate-400 text-xs sm:text-sm break-words">
            All archived episodes from{' '}
            <code className="text-slate-300 bg-slate-800 px-1 rounded text-xs">{config.ownerName}/{config.repoName}</code>
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
          {loaded && dupCount > 0 && !dupMode && (
            <button
              onClick={enterDupMode}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-amber-500/20 hover:bg-amber-500/30 text-amber-400 border border-amber-500/30 rounded-lg transition-colors"
            >
              <Copy size={14} />
              {dupCount} Duplicate{dupCount !== 1 ? 's' : ''}
            </button>
          )}
          {dupMode && (
            <button
              onClick={exitDupMode}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors"
            >
              <X size={14} />
              Exit
            </button>
          )}
          <button
            onClick={fetchLibrary}
            disabled={loading || (!hasCredentials && !canLoadDemo) || deleting}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            {loading ? 'Loading…' : loaded ? 'Refresh' : 'Load Library'}
          </button>
        </div>
      </div>

      {!hasCredentials && !canLoadDemo && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><AlertCircle size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">GitHub connection required</p>
          <p className="text-slate-500 text-xs mt-1">Connect your account and configure the repo to browse your library.</p>
        </div>
      )}

      {canLoadDemo && (
        <div className="flex items-center justify-between gap-3 p-3.5 mb-5 bg-indigo-500/10 border border-indigo-500/25 rounded-xl text-xs text-indigo-200">
          <span>Browsing built-in Demo Spaces. Connect your GitHub repository anytime in Setup &amp; Settings to load your own archive.</span>
        </div>
      )}

      {hasCredentials && !loaded && loading && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <Loader size={28} className="text-slate-400 animate-spin mb-4" />
          <p className="text-slate-400 text-sm">Fetching releases…</p>
        </div>
      )}

      {hasCredentials && !loaded && !loading && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><Library size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">Click "Load Library" to fetch your episodes</p>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl mb-4">
          <AlertCircle size={16} className="text-rose-400 flex-shrink-0" />
          <p className="text-sm text-rose-400">{error}</p>
        </div>
      )}

      {loaded && releases.length === 0 && !error && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4"><Music size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">No episodes yet</p>
          <p className="text-slate-500 text-xs mt-1">Episodes appear here after your first successful ingest run.</p>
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
            <div className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl">
              <AlertCircle size={16} className="text-rose-400 flex-shrink-0" />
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
                    onClick={() => selectAllInGroup(group)}
                    className="text-[11px] text-amber-400/80 hover:text-amber-300 underline"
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
                        className="p-1.5 text-slate-500 hover:text-slate-400 hover:bg-slate-800 rounded-lg transition-colors flex-shrink-0"
                      >
                        <ExternalLink size={13} />
                      </a>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Delete bar */}
          <div className="sticky bottom-20 z-20 bg-slate-950/95 backdrop-blur border border-slate-800 rounded-xl p-4 flex items-center justify-between gap-4 shadow-2xl">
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
                  onClick={handleBulkDelete}
                  disabled={selected.size === 0}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-lg transition-colors"
                >
                  <Trash2 size={14} />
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
                  <h4 className="text-sm font-bold text-white flex items-center gap-2">
                    Transcription Pipeline
                    <span className="text-[11px] px-2 py-0.5 rounded-full font-mono font-medium bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                      ON-DEMAND &amp; NEW SPACES
                    </span>
                  </h4>
                  <p className="text-xs text-slate-400 mt-0.5">
                    New spaces are transcribed automatically upon ingestion. Archive backlog episodes remain preserved and can be transcribed individually on demand to protect your API budget.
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
                  style={{ width: `${releases.length > 0 ? Math.min(100, Math.max(2, (txtCount / releases.length) * 100)) : 0}%` }}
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
                {transcriptionStatus.next_in_queue.length > 3 && (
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
              placeholder="Search episodes…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="flex-1 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500 transition-colors"
            />
            <div className="grid grid-cols-4 sm:flex items-center gap-1 bg-slate-900 border border-slate-800 rounded-lg p-1 flex-shrink-0">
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
                  onClick={() => setSort(opt.value)}
                  className={`px-2 sm:px-2.5 py-2 sm:py-1 min-h-[38px] sm:min-h-0 text-xs rounded-md font-medium transition-colors cursor-pointer ${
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

          <div
            style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }}
          >
            {rowVirtualizer.getVirtualItems().map(virtualRow => {
              const release = filtered[virtualRow.index];
              const parts = getReleaseParts(release);
              const isMultiPart = parts.length > 1;
              const mp3 = isMultiPart ? parts[0]?.mp3Asset : pickFullEpisodeMp3Asset(release.assets);
              const txt = isMultiPart ? parts[0]?.transcriptAsset : release.assets.find(a => (a.name.endsWith('.txt') || a.name.endsWith('.json')) && !a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json' && !a.name.endsWith('_catalog.json'));
              const duration = parseDuration(release.body);
              const sourceId = parseSourceId(release.body);
              const epDate = episodeDateDisplay(release);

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
                  }}
                >
                <div className="p-4 bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-xl transition-all">
                  <div className="flex items-start gap-3">
                    <button
                      onClick={() => mp3 && play({ id: release.id, title: isMultiPart ? `${release.name || release.tag_name} (Part 1)` : (release.name || release.tag_name), audioUrl: mp3.browser_download_url })}
                      disabled={!mp3}
                      className="flex-shrink-0 w-9 h-9 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/20 disabled:opacity-40 disabled:cursor-not-allowed rounded-full mt-0.5 transition-colors cursor-pointer"
                      title={mp3 ? (isMultiPart ? 'Play Part 1' : 'Play episode') : 'No audio file on this release'}
                    >
                      {isCurrent && isPlaying
                        ? <Music size={14} className="text-indigo-400 animate-pulse" />
                        : <Play size={14} className="text-indigo-400 translate-x-0.5" />}
                    </button>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-white truncate">{release.name || release.tag_name}</p>
                          <div className="flex items-center gap-2 flex-wrap mt-0.5">
                            {epDate && <span className="text-xs text-slate-400">{epDate}</span>}
                            {duration && <span className="text-xs text-slate-400">· {duration}</span>}
                            {mp3 && !isMultiPart && <span className="text-xs text-slate-500">· {formatSize(mp3.size)}</span>}
                            {txt && (
                              <button
                                onClick={() => onOpenTranscript?.(release.id)}
                                className="flex items-center gap-1 text-[11px] px-2 py-0.5 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 border border-amber-500/30 rounded font-medium transition-colors cursor-pointer"
                                title="Open interactive transcript and sync audio"
                              >
                                <FileText size={10} /> View Transcript{isMultiPart ? ` (${parts.length} Parts)` : ''}
                              </button>
                            )}
                            {(() => {
                              const ytMatch = release.body ? /METADATA::YOUTUBE(?:_STATUS)?::([A-Za-z0-9_-]+)/i.exec(release.body) : null;
                              const isApproved = ytMatch && ytMatch[1].toUpperCase() === 'APPROVED';
                              const isUnlisted = ytMatch && ['UNLISTED', 'DRAFT', 'PENDING', 'NO'].includes(ytMatch[1].toUpperCase());
                              return isApproved ? (
                                <span className="flex items-center gap-1 text-[11px] px-2 py-0.5 bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 rounded font-medium" title="Approved for YouTube feed (podcast.xml)">
                                  YouTube: Approved
                                </span>
                              ) : isUnlisted ? (
                                <a
                                  href={`https://github.com/${owner}/${repo}/actions/workflows/manage_youtube_approval.yml`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flex items-center gap-1 text-[11px] px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-amber-400/90 border border-amber-500/30 rounded font-medium transition-colors"
                                  title="Unlisted (held back from YouTube). Click to approve in GitHub Actions."
                                >
                                  YouTube: Unlisted <ExternalLink size={9} />
                                </a>
                              ) : null;
                            })()}
                          </div>
                          {sourceId && (
                            <p className="text-[11px] text-slate-500 mt-0.5 font-mono truncate">ID: {sourceId}</p>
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
                                    disabled={!p.mp3Asset}
                                    onClick={() => p.mp3Asset && play({
                                      id: release.id,
                                      baseTitle: release.name || release.tag_name,
                                      title: `${release.name || release.tag_name} (${p.label})`,
                                      audioUrl: p.mp3Asset.browser_download_url,
                                      parts: stitchedParts.length > 1 ? stitchedParts : undefined,
                                    }, p.partStartSec ?? 0)}
                                    className={`flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-lg transition-all border cursor-pointer ${
                                      isThisPartPlaying
                                        ? 'bg-indigo-600 text-white border-indigo-500 shadow-md'
                                        : 'bg-slate-800/90 hover:bg-indigo-600/20 text-indigo-300 border-slate-700 hover:border-indigo-500/40'
                                    }`}
                                    title={p.mp3Asset ? `Play ${p.label}` : `No audio file for ${p.label}`}
                                  >
                                    {isThisPartPlaying ? <Music size={11} className="animate-pulse text-white" /> : <Play size={11} />}
                                    <span className="font-semibold">{p.label}</span>
                                    {p.mp3Asset && <span className="text-[11px] opacity-75 font-mono">({formatSize(p.mp3Asset.size)})</span>}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <a
                            href={release.html_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-1.5 text-slate-400 hover:text-slate-300 hover:bg-slate-800 rounded-lg transition-colors"
                            title="View release on GitHub"
                          >
                            <ExternalLink size={13} />
                          </a>
                          {mp3 && (
                            <a
                              href={mp3.browser_download_url}
                              className="p-1.5 text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-lg transition-colors"
                              title={mp3.name.toLowerCase().endsWith('.m4a') ? 'Download M4A' : 'Download MP3'}
                            >
                              <Download size={13} />
                            </a>
                          )}
                        </div>
                      </div>

                      <div className="mt-2 flex items-center gap-2 flex-wrap">
                        {confirmRerun === release.id ? (
                          <>
                            <span className="text-xs text-amber-400">Re-ingest this episode?</span>
                            <button
                              onClick={() => handleRerun(release)}
                              className="px-2 py-0.5 text-xs bg-amber-500/20 text-amber-400 rounded hover:bg-amber-500/30 transition-colors"
                            >
                              Confirm
                            </button>
                            <button
                              onClick={() => setConfirmRerun(null)}
                              className="px-2 py-0.5 text-xs bg-slate-800 text-slate-400 rounded hover:bg-slate-700 transition-colors"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            onClick={() => setConfirmRerun(release.id)}
                            disabled={dispatching === release.id}
                            className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-slate-400 hover:text-slate-300 hover:bg-slate-800 rounded transition-colors disabled:opacity-50"
                          >
                            {dispatching === release.id
                              ? <Loader size={9} className="animate-spin" />
                              : <RotateCcw size={9} />}
                            Re-ingest
                          </button>
                        )}
                        {!txt && mp3 && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-amber-400/90 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded font-medium">
                              Queued for Auto-Transcription
                            </span>
                            <button
                              onClick={() => handleTranscribe(release)}
                              disabled={dispatching === release.id}
                              className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-indigo-300 hover:text-white bg-indigo-600/30 hover:bg-indigo-600 border border-indigo-500/30 rounded transition-colors disabled:opacity-50 cursor-pointer"
                              title="Prioritize this episode immediately out of order"
                            >
                              {dispatching === release.id
                                ? <Loader size={9} className="animate-spin" />
                                : <Sparkles size={9} className="text-amber-400" />}
                              Prioritize Now
                            </button>
                          </div>
                        )}
                        {dispatchMsg[release.id] && (
                          <span className={`text-[11px] ${dispatchMsg[release.id].includes('dispatched') ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {dispatchMsg[release.id].includes('dispatched')
                              ? <CheckCircle size={9} className="inline mr-1" />
                              : null}
                            {dispatchMsg[release.id]}
                          </span>
                        )}
                      </div>
                    </div>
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
