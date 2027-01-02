import React, { useState, useRef, useEffect } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle,
  Clock,
  FileAudio,
  FileText,
  History,
  Link2,
  ListPlus,
  Loader,
  Play,
  Radio,
  RefreshCw,
  Sparkles,
  Tag,
  Trash2,
  UploadCloud,
  UserPlus,
  Users,
} from 'lucide-react';
import { EnhancedConfig, GitHubUser } from '../types';
import { useConfig } from '../contexts/ConfigContext';
import { useCloudAuth } from '../contexts/AuthContext';
import {
  FailedWatcherHandle,
  createCloudWatcher,
  ingestCloudSpaceUrl,
  uploadCloudAudioDirect,
} from '../utils/cloudApi';
import TrackedProfilesPanel from './TrackedProfilesPanel';
import { CloudWatchersPanel } from './CloudWatchersPanel';
import { SetupNeededBanner } from './SetupProgressBar';
import { SetupPanelTarget } from '../utils/onboarding';
import { useTrackedProfiles } from '../hooks/useTrackedProfiles';
import {
  extractProfileHandleFromUrl,
  parseXProfileHandles,
} from '../utils/trackedProfiles';
import {
  appendLineToRepositoryTextFile,
  createOrUpdateRelease,
  dispatchWorkflow,
  uploadReleaseAsset,
} from '../utils/github';
import {
  buildLocalReleasePayload,
  friendlyGitHubError,
  LocalAudioMetadata,
  probeBrowserAudioDuration,
  SubmitAction,
  validateLocalUpload,
  validateSubmission,
} from '../utils/submitSpace';

interface Props {
  config: EnhancedConfig;
  githubUser?: GitHubUser | null;
  onViewRunHistory: () => void;
  onDispatched?: (url: string) => void;
  onNavigate?: (panel: SetupPanelTarget) => void;
  onNavigateBatch?: () => void;
  onNavigateVoiceProfiles?: () => void;
  onUpdateWatchedHosts?: (hosts: string[]) => void;
}

type Action = SubmitAction;
type Notice = {
  kind: 'success' | 'warning' | 'error';
  message: string;
  action?: Action;
  failedHandles?: FailedWatcherHandle[];
} | null;
type IngestMode = 'url' | 'file' | 'track';

const KNOWN_SPEAKER_CHIPS = __PUBLIC_BUILD__
  ? ['Host', 'Co-Host', 'Guest Speaker', 'Moderator']
  : ['Logan Black', 'Angela', 'Oor', 'Eric Hecker', 'Mary', 'Shane', 'Rick Doty'];

function formatTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatFileSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function cleanTitleFromFilename(filename: string): string {
  return filename
    .replace(/\.[^/.]+$/, '')
    .replace(/^\d{8}_[A-Za-z0-9_-]+_/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SubmitSpacePanel: React.FC<Props> = ({
  config,
  githubUser,
  onViewRunHistory,
  onDispatched,
  onNavigate,
  onNavigateBatch,
  onNavigateVoiceProfiles,
  onUpdateWatchedHosts,
}) => {
  const { updateConfig } = useConfig();
  const { cloudUser, refreshSession } = useCloudAuth();
  const [mode, setMode] = useState<IngestMode>('url');

  const tracked = useTrackedProfiles(
    config,
    onUpdateWatchedHosts || (hosts => updateConfig({ watchedHosts: hosts }))
  );

  // URL mode state
  const [url, setUrl] = useState('');
  const [recordLive, setRecordLive] = useState(false);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  // Track Profile mode state
  const [trackInput, setTrackInput] = useState('');
  const [trackDisplayName, setTrackDisplayName] = useState('');
  const [trackRole, setTrackRole] = useState('');
  const [trackPriority, setTrackPriority] = useState(false);
  const trackInputRef = useRef<HTMLTextAreaElement | null>(null);

  // Local file upload state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [probingDuration, setProbingDuration] = useState(false);
  const [uploadStepText, setUploadStepText] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [meta, setMeta] = useState<LocalAudioMetadata>({
    title: '',
    speakers: config.authorName || (__PUBLIC_BUILD__ ? '' : 'Logan Black'),
    recordedDate: formatTodayIso(),
    description: '',
    durationFormatted: '00:00:00',
  });

  const [activeAction, setActiveAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const focusTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const probeSeqRef = useRef(0);
  const submittingRef = useRef(false);
  const accountEpochRef = useRef(0);
  const prevCloudUserIdRef = useRef<string | null>(cloudUser?.id ?? null);

  const scheduleFocus = (ref: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>) => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      ref.current?.focus();
    }, 30);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const nextId = cloudUser?.id ?? null;
    if (prevCloudUserIdRef.current !== nextId) {
      prevCloudUserIdRef.current = nextId;
      accountEpochRef.current += 1;
      probeSeqRef.current += 1;
      submittingRef.current = false;
      setNotice(null);
      setActiveAction(null);
      setUploadStepText('');
      setUrl('');
      setRecordLive(false);
      setTrackInput('');
      setTrackDisplayName('');
      setTrackRole('');
      setTrackPriority(false);
      setProbingDuration(false);
      setSelectedFile(null);
      setPreviewAudioUrl(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setMeta({
        title: '',
        speakers: config.authorName || (__PUBLIC_BUILD__ ? '' : 'Logan Black'),
        recordedDate: formatTodayIso(),
        description: '',
        durationFormatted: '00:00:00',
      });
    }
  }, [cloudUser?.id]);

  useEffect(() => {
    return () => {
      if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
    };
  }, [previewAudioUrl]);

  const handleSelectFile = async (file: File | null) => {
    if (!file) return;
    setSelectedFile(file);
    if (notice) setNotice(null);

    if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
    const objUrl = URL.createObjectURL(file);
    setPreviewAudioUrl(objUrl);

    // Derive default title and date from file if not edited yet
    const inferredTitle = cleanTitleFromFilename(file.name);
    let inferredDate = meta.recordedDate || formatTodayIso();
    if (file.lastModified) {
      const d = new Date(file.lastModified);
      if (!isNaN(d.getTime())) {
        inferredDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      }
    }

    setMeta(prev => ({
      ...prev,
      title: prev.title.trim() ? prev.title : inferredTitle,
      recordedDate: inferredDate,
      speakers: prev.speakers.trim() ? prev.speakers : (config.authorName || (__PUBLIC_BUILD__ ? '' : 'Logan Black')),
    }));

    const seq = ++probeSeqRef.current;
    setProbingDuration(true);
    try {
      const dur = await probeBrowserAudioDuration(file);
      if (mountedRef.current && probeSeqRef.current === seq) {
        setMeta(prev => ({ ...prev, durationFormatted: dur }));
      }
    } finally {
      if (mountedRef.current && probeSeqRef.current === seq) {
        setProbingDuration(false);
      }
    }
  };

  const handleClearFile = () => {
    probeSeqRef.current += 1;
    setProbingDuration(false);
    setSelectedFile(null);
    if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
    setPreviewAudioUrl(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    setMeta(prev => ({ ...prev, durationFormatted: '00:00:00' }));
  };

  const toggleSpeakerChip = (speaker: string) => {
    const currentList = meta.speakers
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const exists = currentList.some(s => s.toLowerCase() === speaker.toLowerCase());
    const nextList = exists
      ? currentList.filter(s => s.toLowerCase() !== speaker.toLowerCase())
      : [...currentList, speaker];
    setMeta(prev => ({ ...prev, speakers: nextList.join(', ') }));
  };

  const submitUrl = async (action: Action) => {
    if (submittingRef.current) return;
    const trimmedUrl = url.trim();
    const epoch = accountEpochRef.current;
    if (cloudUser) {
      if (!trimmedUrl) {
        setNotice({ kind: 'error', message: 'Please paste a Space or audio link.', action });
        return;
      }
      submittingRef.current = true;
      setActiveAction(action);
      setNotice(null);
      try {
        const res = await ingestCloudSpaceUrl(trimmedUrl);
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({
          kind: res.liveWait ? 'warning' : 'success',
          message: res.duplicate
            ? 'This Space is already in your cloud archive.'
            : res.cloned
              ? res.message || 'Ready instantly in your library!'
              : res.liveWait
                ? res.message || 'Space is still live — auto-retrying when it ends.'
                : res.message || 'Download started in SpacePipe Cloud! Check Run History or Library in a moment.',
          action,
        });
        setUrl('');
        setRecordLive(false);
        void refreshSession();
      } catch (error) {
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({ kind: 'error', message: (error as Error).message, action });
      } finally {
        if (accountEpochRef.current === epoch) {
          submittingRef.current = false;
          if (mountedRef.current) setActiveAction(null);
        }
      }
      return;
    }
    const validationError = validateSubmission(trimmedUrl, config);
    if (validationError) {
      setNotice({ kind: 'error', message: validationError, action });
      return;
    }

    submittingRef.current = true;
    setActiveAction(action);
    setNotice(null);
    try {
      if (action === 'run') {
        await dispatchWorkflow(
          config.githubToken,
          config.ownerName,
          config.repoName,
          'ingest.yml',
          {
            space_url: trimmedUrl,
            ...(recordLive ? { record_live: 'true' } : {}),
          }
        );
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        onDispatched?.(trimmedUrl);
        setNotice({
          kind: 'success',
          message: recordLive
            ? 'Workflow dispatched: capturing active live stream.'
            : 'Workflow started successfully.',
          action,
        });
      } else {
        await appendLineToRepositoryTextFile(
          config.githubToken,
          config.ownerName,
          config.repoName,
          'batch_queue.txt',
          trimmedUrl,
          'chore(queue): enqueue space'
        );
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({ kind: 'success', message: 'Space added to the queue.', action });
      }
      setUrl('');
      setRecordLive(false);
    } catch (error) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({ kind: 'error', message: friendlyGitHubError(error, action), action });
    } finally {
      if (accountEpochRef.current === epoch) {
        submittingRef.current = false;
        if (mountedRef.current) setActiveAction(null);
      }
    }
  };

  const submitLocalUpload = async () => {
    if (submittingRef.current) return;
    const epoch = accountEpochRef.current;
    if (cloudUser) {
      if (!selectedFile) {
        setNotice({ kind: 'error', message: 'Select an .mp3 or .m4a audio file first.', action: 'upload' });
        return;
      }
      const lowerName = selectedFile.name.toLowerCase();
      const rawMime = (selectedFile.type || '').split(';')[0].trim().toLowerCase();
      const isSupported =
        rawMime === 'audio/mpeg' ||
        rawMime === 'audio/mp4' ||
        rawMime === 'audio/x-m4a' ||
        (!rawMime && (lowerName.endsWith('.mp3') || lowerName.endsWith('.m4a')));
      if (!isSupported) {
        setNotice({
          kind: 'error',
          message: 'Only .mp3 and .m4a audio files are supported for cloud podcast feeds.',
          action: 'upload',
        });
        return;
      }
      submittingRef.current = true;
      setActiveAction('upload');
      setNotice(null);
      try {
        const durParts = (meta.durationFormatted || '00:00:00').split(':').map(Number);
        const rawDurationSec =
          durParts.length === 3 && durParts.every(Number.isFinite)
            ? durParts[0] * 3600 + durParts[1] * 60 + durParts[2]
            : 0;
        const durationSec = Number.isFinite(rawDurationSec) ? Math.max(0, rawDurationSec) : 0;
        await uploadCloudAudioDirect({
          file: selectedFile,
          title: meta.title.trim() || cleanTitleFromFilename(selectedFile.name),
          description: meta.description.trim(),
          recordedAt: meta.recordedDate || formatTodayIso(),
          durationSec,
          onProgress: label => {
            if (mountedRef.current && accountEpochRef.current === epoch) {
              setUploadStepText(label);
            }
          },
        });
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({
          kind: 'success',
          message: 'Uploaded directly to your cloud archive and added to your podcast RSS feed.',
          action: 'upload',
        });
        handleClearFile();
        setMeta(prev => ({
          ...prev,
          title: '',
          description: '',
          durationFormatted: '00:00:00',
        }));
        void refreshSession();
      } catch (error) {
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        setNotice({ kind: 'error', message: (error as Error).message, action: 'upload' });
      } finally {
        if (accountEpochRef.current === epoch) {
          submittingRef.current = false;
          if (mountedRef.current) {
            setActiveAction(null);
            setUploadStepText('');
          }
        }
      }
      return;
    }
    const validationError = validateLocalUpload(selectedFile, meta, config);
    if (validationError || !selectedFile) {
      setNotice({ kind: 'error', message: validationError || 'Select an audio file first.', action: 'upload' });
      return;
    }

    submittingRef.current = true;
    setActiveAction('upload');
    setNotice(null);
    const owner = config.ownerName.trim();
    const repo = config.repoName.trim();

    try {
      const payload = buildLocalReleasePayload(selectedFile, meta);

      // 1. Stage GitHub Release with structured metadata body
      setUploadStepText(`Staging GitHub Release (${payload.releaseTag})…`);
      const release = await createOrUpdateRelease(config.githubToken, owner, repo, {
        tag_name: payload.releaseTag,
        name: payload.releaseName,
        body: payload.releaseBody,
        draft: false,
        prerelease: false,
      });

      // 2. Upload binary audio file to the staged Release
      setUploadStepText(`Uploading ${selectedFile.name} (${formatFileSize(selectedFile.size)}) to Release…`);
      await uploadReleaseAsset(
        config.githubToken,
        owner,
        repo,
        release.id,
        payload.assetName,
        selectedFile,
        payload.contentType,
        release.assets
      );

      // 3. Dispatch ingest.yml with release_tag so it runs through the exact same pipeline
      setUploadStepText(`Dispatching processing pipeline for ${payload.releaseTag}…`);
      await dispatchWorkflow(
        config.githubToken,
        owner,
        repo,
        'ingest.yml',
        {
          release_tag: payload.releaseTag,
        }
      );

      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      onDispatched?.(payload.releaseTag);
      setNotice({
        kind: 'success',
        message: `Uploaded "${payload.releaseName}" (${payload.releaseTag}) and started the processing pipeline (audio normalization, cloud GPU transcription, clip extraction, and RSS feed update).`,
        action: 'upload',
      });

      handleClearFile();
      setMeta(prev => ({
        ...prev,
        title: '',
        description: '',
        durationFormatted: '00:00:00',
      }));
    } catch (error) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({ kind: 'error', message: friendlyGitHubError(error, 'upload'), action: 'upload' });
    } finally {
      if (accountEpochRef.current === epoch) {
        submittingRef.current = false;
        if (mountedRef.current) {
          setActiveAction(null);
          setUploadStepText('');
        }
      }
    }
  };

  const parsedTrackHandles = parseXProfileHandles(trackInput);
  const detectedProfileUrlHandle = extractProfileHandleFromUrl(url);

  const submitTrackProfiles = async (overrideHandles?: string[]) => {
    if (submittingRef.current) return;
    const handles = overrideHandles ?? parsedTrackHandles.valid;
    if (handles.length === 0) {
      setNotice({
        kind: 'error',
        action: 'track',
        message: parsedTrackHandles.invalid.length > 0
          ? `Could not recognize: ${parsedTrackHandles.invalid.slice(0, 3).join(', ')}. Enter an X handle (like @host_handle) or profile URL.`
          : 'Enter at least one X handle or profile URL to track.',
      });
      return;
    }

    const epoch = accountEpochRef.current;
    if (cloudUser) {
      submittingRef.current = true;
      setActiveAction('track');
      setNotice(null);
      try {
        const res = await createCloudWatcher({ handles: handles.join(',') });
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        const added = res.addedHandles || [];
        const already = res.alreadyTrackedHandles || [];
        const failed = res.failedHandles || [];
        if (failed.length > 0 && added.length === 0 && already.length === 0) {
          setNotice({
            kind: 'error',
            message: failed[0].error || 'Could not watch that X account right now.',
            action: 'track',
            failedHandles: failed,
          });
        } else {
          const parts: string[] = [];
          if (added.length > 0) {
            parts.push(`Now watching ${added.map(h => `@${h}`).join(', ')} in SpacePipe Cloud.`);
          }
          if (already.length > 0) {
            parts.push(
              `${already.map(h => `@${h}`).join(', ')} ${already.length === 1 ? 'is' : 'are'} already in your Cloud watch list.`
            );
          }
          if (failed.length > 0) {
            parts.push(`${failed.length} account${failed.length === 1 ? '' : 's'} could not be added:`);
          }
          const message = parts.length > 0 ? parts.join(' ') : 'Added to your Cloud watch list.';
          setNotice({
            kind: failed.length > 0 ? 'warning' : 'success',
            message,
            action: 'track',
            failedHandles: failed.length > 0 ? failed : undefined,
          });
          if (overrideHandles && failed.length === 0) {
            setUrl('');
          }
          void refreshSession();
        }
      } catch (error) {
        if (!mountedRef.current || accountEpochRef.current !== epoch) return;
        const typedErr = error as Error & { failedHandles?: FailedWatcherHandle[] };
        setNotice({
          kind: 'error',
          message: typedErr.message,
          action: 'track',
          failedHandles: Array.isArray(typedErr.failedHandles) ? typedErr.failedHandles : undefined,
        });
      } finally {
        if (accountEpochRef.current === epoch) {
          submittingRef.current = false;
          if (mountedRef.current) setActiveAction(null);
        }
      }
      return;
    }

    submittingRef.current = true;
    setActiveAction('track');
    setNotice(null);
    try {
      const isSingle = handles.length === 1 && !overrideHandles;
      const result = await tracked.addProfiles(
        handles.map(handle => ({
          handle,
          ...(isSingle && trackDisplayName.trim() ? { displayName: trackDisplayName.trim() } : {}),
          ...(isSingle && trackRole.trim() ? { role: trackRole.trim() } : {}),
          ...(isSingle && trackPriority ? { priority: true } : {}),
        }))
      );
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({
        kind: result.notice.kind,
        message: result.notice.message,
        action: 'track',
      });
      if (result.ok) {
        if (overrideHandles) {
          setUrl('');
        } else {
          setTrackInput(parsedTrackHandles.invalid.join('\n'));
          setTrackDisplayName('');
          setTrackRole('');
          setTrackPriority(false);
        }
      }
    } finally {
      if (accountEpochRef.current === epoch) {
        submittingRef.current = false;
        if (mountedRef.current) setActiveAction(null);
      }
    }
  };

  const triggerQuickScan = async () => {
    if (!tracked.hasCredentials || submittingRef.current) return;
    const epoch = accountEpochRef.current;
    submittingRef.current = true;
    setActiveAction('scan');
    setNotice(null);
    try {
      const allHandles = tracked.profilesList.map(p => p.handle).join(',');
      await dispatchWorkflow(
        config.githubToken,
        tracked.owner,
        tracked.repo,
        'auto_detect_spaces.yml',
        { x_handles: allHandles }
      );
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({
        kind: 'success',
        action: 'scan',
        message: `Auto-detection scan dispatched for ${tracked.profilesList.length} tracked account(s).`,
      });
    } catch (error) {
      if (!mountedRef.current || accountEpochRef.current !== epoch) return;
      setNotice({
        kind: 'error',
        action: 'scan',
        message: friendlyGitHubError(error, 'dispatch'),
      });
    } finally {
      if (accountEpochRef.current === epoch) {
        submittingRef.current = false;
        if (mountedRef.current) setActiveAction(null);
      }
    }
  };

  const isLoading = activeAction !== null || tracked.syncingGithub;
  const showLegacyTrackedSidebar = !cloudUser && (!__PUBLIC_BUILD__ || tracked.hasCredentials);
  const stagedPreview = selectedFile && meta.title.trim() && /^\d{4}-\d{2}-\d{2}$/.test(meta.recordedDate)
    ? buildLocalReleasePayload(selectedFile, meta)
    : null;

  return (
    <div className="h-full overflow-y-auto p-4 md:p-8 xl:p-10 max-w-7xl mx-auto w-full pb-48 md:pb-24">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 mb-1.5">
            <div className="p-2 bg-indigo-500/15 border border-indigo-500/20 rounded-xl">
              <Radio size={18} className="text-indigo-400" aria-hidden="true" />
            </div>
            <h2 className="text-2xl font-bold text-white">Submit New Episode</h2>
          </div>
          <p className="text-slate-400 text-sm">
            Ingest a Space or audio link, upload local recordings, and track monitored accounts for automatic background ingestion.
          </p>
        </div>

        <button
          type="button"
          onClick={onViewRunHistory}
          className="flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] sm:min-h-0 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-semibold rounded-lg border border-slate-800 transition-colors cursor-pointer shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <History size={14} aria-hidden="true" className="text-indigo-400" />
          Run History
        </button>
      </div>

      <SetupNeededBanner
        config={config}
        githubUser={githubUser}
        onNavigate={onNavigate}
        featureLabel="Submit Space"
        className="mb-6"
      />

      {/* 2-Column Responsive Layout for Local/GitHub Studio; Single Centered Column for Cloud Users */}
      <div className={showLegacyTrackedSidebar ? 'grid grid-cols-1 lg:grid-cols-12 gap-6 xl:gap-8 items-start' : 'max-w-3xl mx-auto w-full'}>
        {showLegacyTrackedSidebar && (
          /* Left Column: Monitored & Tracked Profiles (Below form on phones so Paste URL appears first) */
          <div className="order-2 lg:order-1 lg:col-span-5 xl:col-span-5">
            <TrackedProfilesPanel
              config={config}
              profilesList={tracked.profilesList}
              syncingGithub={tracked.syncingGithub}
              hasCredentials={tracked.hasCredentials}
              isOriginDemoRepo={tracked.isOriginDemoRepo}
              owner={tracked.owner}
              repo={tracked.repo}
              cron={tracked.cron}
              onAddProfiles={tracked.addProfiles}
              onRemoveProfile={tracked.removeProfile}
              onNavigateVoiceProfiles={onNavigateVoiceProfiles}
              onSelectHandleForIngest={handle => {
                setMode('url');
                setUrl('');
                setNotice({
                  kind: 'success',
                  message: `Selected @${handle} — paste a specific Space URL (https://x.com/i/spaces/...) below or run Scan on their profile.`,
                });
                scheduleFocus(urlInputRef);
              }}
              onOpenTrackTab={() => {
                setMode('track');
                if (notice) setNotice(null);
                scheduleFocus(trackInputRef);
              }}
            />
          </div>
        )}

        {/* Right Column: Ingest Mode Selector & Submission Form (First on phones) */}
        <div className={showLegacyTrackedSidebar ? 'order-1 lg:order-2 lg:col-span-7 xl:col-span-7 space-y-5' : 'space-y-5'}>
          {/* Mode Switcher Tabs */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1.5 bg-slate-900/90 border border-slate-800 rounded-xl">
            <button
              type="button"
              aria-pressed={mode === 'url'}
              onClick={() => {
                setMode('url');
                if (notice) setNotice(null);
              }}
              disabled={isLoading}
              className={`flex items-center justify-center gap-1.5 py-2.5 px-2.5 min-h-[40px] sm:min-h-0 rounded-lg text-xs font-semibold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                mode === 'url'
                  ? 'bg-indigo-600 text-white shadow-lg'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <Link2 size={14} aria-hidden="true" />
              Single URL
            </button>
            <button
              type="button"
              onClick={() => {
                if (onNavigateBatch) {
                  onNavigateBatch();
                }
              }}
              disabled={isLoading}
              className="flex items-center justify-center gap-1.5 py-2.5 px-2.5 min-h-[40px] sm:min-h-0 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <ListPlus size={14} aria-hidden="true" />
              Batch Submit
            </button>
            <button
              type="button"
              aria-pressed={mode === 'file'}
              onClick={() => {
                setMode('file');
                if (notice) setNotice(null);
              }}
              disabled={isLoading}
              className={`flex items-center justify-center gap-1.5 py-2.5 px-2.5 min-h-[40px] sm:min-h-0 rounded-lg text-xs font-semibold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                mode === 'file'
                  ? 'bg-indigo-600 text-white shadow-lg'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <UploadCloud size={14} aria-hidden="true" />
              Upload File
            </button>
            <button
              type="button"
              aria-pressed={mode === 'track'}
              onClick={() => {
                setMode('track');
                if (notice) setNotice(null);
                scheduleFocus(trackInputRef);
              }}
              disabled={isLoading}
              className={`flex items-center justify-center gap-1.5 py-2.5 px-2.5 min-h-[40px] sm:min-h-0 rounded-lg text-xs font-semibold transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                mode === 'track'
                  ? 'bg-indigo-600 text-white shadow-lg'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
              }`}
            >
              <UserPlus size={14} aria-hidden="true" />
              Track Profile
            </button>
          </div>

          <div className="space-y-5">
        {mode === 'url' ? (
          <>
            <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 mb-2">
                  <label htmlFor="space-url" className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                    Space or audio URL
                  </label>
                  {onNavigateBatch && (
                    <button
                      type="button"
                      onClick={onNavigateBatch}
                      className="text-xs text-indigo-400 hover:text-indigo-300 inline-flex items-center gap-1 min-h-[32px] sm:min-h-0 rounded cursor-pointer font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      <ListPlus size={12} aria-hidden="true" />
                      Batch submit multiple URLs →
                    </button>
                  )}
                </div>
                <input
                  ref={urlInputRef}
                  id="space-url"
                  type="url"
                  value={url}
                  onChange={event => {
                    setUrl(event.target.value);
                    if (notice) setNotice(null);
                  }}
                  onPaste={event => {
                    const text = event.clipboardData.getData('text');
                    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                    if (lines.length > 1 && onNavigateBatch) {
                      event.preventDefault();
                      const existing = config.batchUrls || [];
                      updateConfig({ batchUrls: [...existing, ...lines] });
                      onNavigateBatch();
                    }
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && !isLoading) {
                      void submitUrl('run');
                    }
                  }}
                  placeholder="https://x.com/i/spaces/..."
                  disabled={isLoading}
                  autoComplete="url"
                  spellCheck={false}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 transition-colors"
                />
                <p className="mt-2 text-[11px] text-slate-400">
                  {cloudUser
                    ? 'Supports X Spaces, YouTube, SoundCloud, Clubhouse, and LinkedIn Audio links. Pasting multiple lines opens Batch Submit.'
                    : 'Supports X Spaces and other audio URLs handled by your ingest workflow. Pasting multiple lines will automatically open Batch Submit.'}
                </p>
                {detectedProfileUrlHandle && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 p-3 rounded-lg bg-indigo-500/10 border border-indigo-500/30">
                    <span className="text-xs text-indigo-200">
                      That looks like an X profile link for <strong className="font-mono text-white">@{detectedProfileUrlHandle}</strong>.
                    </span>
                    <button
                      type="button"
                      disabled={isLoading}
                      onClick={() => void submitTrackProfiles([detectedProfileUrlHandle])}
                      className="inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 min-h-[36px] sm:min-h-0 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                    >
                      {activeAction === 'track'
                        ? <Loader size={13} className="animate-spin" aria-hidden="true" />
                        : <UserPlus size={13} aria-hidden="true" />}
                      {activeAction === 'track' ? 'Tracking…' : `Track @${detectedProfileUrlHandle}`}
                    </button>
                  </div>
                )}
              </div>

              {!cloudUser && (
                <div className={`p-3.5 rounded-lg border transition-all ${
                  recordLive
                    ? 'bg-rose-500/10 border-rose-500/30 ring-1 ring-rose-500/20'
                    : 'bg-slate-950/60 border-slate-800/80 hover:border-slate-700'
                }`}>
                  <label className="flex items-start gap-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={recordLive}
                      onChange={e => setRecordLive(e.target.checked)}
                      disabled={isLoading}
                      className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-rose-500 focus:ring-rose-500/20 focus:ring-offset-0 cursor-pointer"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <Radio size={14} className={recordLive ? 'text-rose-400 animate-pulse' : 'text-slate-400'} />
                        <span className={`text-xs font-semibold ${recordLive ? 'text-rose-300' : 'text-slate-300'}`}>
                          Record Live Broadcast (Space currently in progress)
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                        Automated pipelines only ingest completed replays. Check this option only if the Space is actively broadcasting right now and you want to manually record it live.
                      </p>
                    </div>
                  </label>
                </div>
              )}
            </section>

            {cloudUser ? (
              <section className="flex flex-col p-5 border rounded-xl bg-indigo-500/[0.07] border-indigo-500/25">
                <div className="flex items-center gap-2 mb-2">
                  <Play size={16} className="text-indigo-400" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-white">Download to SpacePipe Cloud</h3>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed mb-5">
                  Downloads this finished Space or supported audio link directly into your cloud archive and podcast RSS feed.
                </p>
                <button
                  type="button"
                  onClick={() => void submitUrl('run')}
                  disabled={isLoading}
                  aria-busy={activeAction === 'run'}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-0 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {activeAction === 'run' ? <Loader size={16} className="animate-spin" aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
                  {activeAction === 'run' ? 'Starting…' : 'Start Cloud Ingest'}
                </button>
              </section>
            ) : (
            <div className="grid md:grid-cols-2 gap-3">
              <section className={`flex flex-col p-5 border rounded-xl transition-all ${
                recordLive
                  ? 'bg-rose-500/[0.08] border-rose-500/30'
                  : 'bg-indigo-500/[0.07] border-indigo-500/25'
              }`}>
                <div className="flex items-center gap-2 mb-2">
                  {recordLive ? <Radio size={16} className="text-rose-400 animate-pulse" aria-hidden="true" /> : <Play size={16} className="text-indigo-400" aria-hidden="true" />}
                  <h3 className="text-sm font-semibold text-white">
                    {recordLive ? 'Record Live Stream Now' : 'Run Now'}
                  </h3>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed mb-5 flex-1">
                  {recordLive
                    ? 'Hooks into the active live stream on GitHub Actions and records until the broadcast concludes.'
                    : 'Starts this Space immediately by dispatching the ingest workflow. The queue is not changed.'}
                </p>
                <button
                  type="button"
                  onClick={() => void submitUrl('run')}
                  disabled={isLoading}
                  aria-busy={activeAction === 'run'}
                  className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-0 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:opacity-50 disabled:cursor-not-allowed ${
                    recordLive
                      ? 'bg-rose-600 hover:bg-rose-500 focus-visible:ring-rose-400'
                      : 'bg-indigo-600 hover:bg-indigo-500 focus-visible:ring-indigo-400'
                  }`}
                >
                  {activeAction === 'run' ? (
                    <Loader size={16} className="animate-spin" aria-hidden="true" />
                  ) : recordLive ? (
                    <Radio size={16} className="animate-pulse" aria-hidden="true" />
                  ) : (
                    <Play size={16} aria-hidden="true" />
                  )}
                  {activeAction === 'run'
                    ? (recordLive ? 'Connecting to Stream…' : 'Starting…')
                    : (recordLive ? 'Record Live Now' : 'Run Now')}
                </button>
              </section>

              <section className={`flex flex-col p-5 border rounded-xl transition-all ${
                recordLive
                  ? 'bg-slate-900/40 border-slate-800 opacity-60'
                  : 'bg-slate-500/[0.05] border-slate-500/20'
              }`}>
                <div className="flex items-center gap-2 mb-2">
                  <ListPlus size={16} className="text-slate-300" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-white">Add to Queue</h3>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed mb-4 flex-1">
                  Adds this Space to the bottom of <code className="text-slate-300">batch_queue.txt</code> without removing existing URLs.
                </p>
                {recordLive && (
                  <p className="text-[11px] text-amber-400/90 mb-3">
                    ⚠️ Live streams must be captured immediately and cannot be queued for batch processing.
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => void submitUrl('queue')}
                  disabled={isLoading || recordLive}
                  aria-busy={activeAction === 'queue'}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-0 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 text-sm font-medium rounded-lg transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
                >
                  {activeAction === 'queue' ? <Loader size={16} className="animate-spin" aria-hidden="true" /> : <ListPlus size={16} aria-hidden="true" />}
                  {activeAction === 'queue' ? 'Adding…' : 'Add to Queue'}
                </button>
              </section>
            </div>
            )}
          </>
        ) : mode === 'track' ? (
          cloudUser ? (
            <CloudWatchersPanel key={cloudUser.id} onSpacesQueued={() => { void refreshSession(); }} />
          ) : (
          <>
            <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-5">
              <div className="space-y-2">
                <label
                  htmlFor="track-profile-input"
                  className="block text-xs font-semibold text-slate-300 uppercase tracking-wider"
                >
                  X Handle or Profile URL
                </label>
                <textarea
                  ref={trackInputRef}
                  id="track-profile-input"
                  rows={3}
                  value={trackInput}
                  onChange={e => {
                    setTrackInput(e.target.value);
                    if (notice) setNotice(null);
                  }}
                  onKeyDown={e => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isLoading) {
                      e.preventDefault();
                      void submitTrackProfiles();
                    }
                  }}
                  placeholder={'@host_handle\nhttps://x.com/another_host'}
                  disabled={isLoading}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-4 py-3 text-sm text-white font-mono placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 transition-colors resize-y"
                />
                <p className="text-[11px] text-slate-400">
                  Enter one or more handles or X profile URLs separated by new lines or commas. Space URLs belong in Single URL.
                </p>

                {(parsedTrackHandles.valid.length > 0 || parsedTrackHandles.invalid.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {parsedTrackHandles.valid.map(handle => (
                      <span
                        key={handle.toLowerCase()}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-mono bg-emerald-500/10 text-emerald-300 border border-emerald-500/25"
                      >
                        @{handle}
                      </span>
                    ))}
                    {parsedTrackHandles.invalid.map((bad, idx) => (
                      <span
                        key={`${bad}-${idx}`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-mono bg-rose-500/10 text-rose-300 border border-rose-500/25"
                      >
                        {bad}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {parsedTrackHandles.valid.length <= 1 && (
                <div className="pt-3 border-t border-slate-800/80 space-y-4">
                  <div className="grid sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label htmlFor="track-display-name" className="block text-xs font-semibold text-slate-300">
                        Display Name <span className="text-slate-500 font-normal">(Optional)</span>
                      </label>
                      <input
                        id="track-display-name"
                        type="text"
                        value={trackDisplayName}
                        onChange={e => setTrackDisplayName(e.target.value)}
                        placeholder="Defaults to @handle"
                        disabled={isLoading}
                        className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="track-role" className="block text-xs font-semibold text-slate-300">
                        Role <span className="text-slate-500 font-normal">(Optional)</span>
                      </label>
                      <input
                        id="track-role"
                        type="text"
                        value={trackRole}
                        onChange={e => setTrackRole(e.target.value)}
                        placeholder="Watched Space Host"
                        disabled={isLoading}
                        className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors"
                      />
                    </div>
                  </div>

                  <label className="flex items-center gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={trackPriority}
                      onChange={e => setTrackPriority(e.target.checked)}
                      disabled={isLoading}
                      className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-500 focus:ring-indigo-500/20 focus:ring-offset-0 cursor-pointer"
                    />
                    <span className="text-xs text-slate-300">
                      Mark as priority host in auto-detection
                    </span>
                  </label>
                </div>
              )}
            </section>

            <section className="p-5 border bg-indigo-500/[0.07] border-indigo-500/25 rounded-xl space-y-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <UserPlus size={16} className="text-indigo-400" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-white">Add to Tracked Profiles</h3>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {tracked.hasCredentials
                    ? (
                      <>
                        Saves directly to <code className="text-indigo-300">config/watched_hosts.json</code> in{' '}
                        <span className="text-slate-300 font-mono">{tracked.owner}/{tracked.repo}</span> so new Spaces are picked up automatically on schedule ({tracked.cron}).
                      </>
                    )
                    : 'Saves to your browser watchlist now. Connect GitHub in Settings to sync to your repository for automatic scheduled downloads.'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => void submitTrackProfiles()}
                disabled={isLoading || parsedTrackHandles.valid.length === 0}
                aria-busy={activeAction === 'track' || tracked.syncingGithub}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] sm:min-h-0 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg shadow-lg transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {activeAction === 'track' || tracked.syncingGithub ? (
                  <Loader size={16} className="animate-spin" aria-hidden="true" />
                ) : (
                  <UserPlus size={16} aria-hidden="true" />
                )}
                {activeAction === 'track' || tracked.syncingGithub
                  ? 'Saving to Watchlist…'
                  : parsedTrackHandles.valid.length > 1
                    ? `Track ${parsedTrackHandles.valid.length} Profiles`
                    : 'Track Profile'}
              </button>
            </section>
          </>
          )
        ) : (
          <>
            {/* Local Audio File Selection */}
            <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-5">
              <div>
                <h3 className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-2">
                  1. Select Local Audio File
                </h3>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={cloudUser ? '.mp3,.m4a,audio/mpeg,audio/mp4,audio/x-m4a' : 'audio/*,.mp3,.m4a,.wav,.flac,.ogg,.aac,.mp4,.webm'}
                  onChange={e => {
                    const f = e.target.files?.[0] || null;
                    void handleSelectFile(f);
                  }}
                  disabled={isLoading}
                  className="hidden"
                />

                {!selectedFile ? (
                  <div
                    role="button"
                    tabIndex={isLoading ? -1 : 0}
                    aria-disabled={isLoading}
                    aria-label="Browse or drop a local audio file"
                    onDragOver={e => {
                      e.preventDefault();
                      if (!isLoading) setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={e => {
                      e.preventDefault();
                      setDragOver(false);
                      if (isLoading) return;
                      const f = e.dataTransfer.files?.[0] || null;
                      void handleSelectFile(f);
                    }}
                    onClick={() => {
                      if (!isLoading) fileInputRef.current?.click();
                    }}
                    onKeyDown={e => {
                      if (isLoading) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    className={`flex flex-col items-center justify-center p-8 border-2 border-dashed rounded-xl transition-all focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:ring-offset-2 focus:ring-offset-slate-900 ${
                      isLoading ? 'opacity-60 cursor-not-allowed border-slate-800 bg-slate-950/40' : 'cursor-pointer'
                    } ${
                      dragOver
                        ? 'border-indigo-400 bg-indigo-500/10'
                        : 'border-slate-700/80 bg-slate-950/60 hover:border-indigo-500/50 hover:bg-slate-950'
                    }`}
                  >
                    <div className="p-3 bg-indigo-500/10 border border-indigo-500/20 rounded-xl mb-3 text-indigo-400">
                      <UploadCloud size={26} aria-hidden="true" />
                    </div>
                    <p className="text-sm font-semibold text-slate-200 mb-1">
                      Click to browse or drag and drop an audio file
                    </p>
                    <p className="text-xs text-slate-400">
                      {cloudUser
                        ? 'Supports MP3 and M4A audio uploaded directly to SpacePipe Cloud'
                        : 'Supports MP3, M4A, WAV, FLAC, OGG, AAC, MP4 (up to 2 GB via GitHub Releases)'}
                    </p>
                  </div>
                ) : (
                  <div className="p-4 bg-slate-950 border border-indigo-500/30 rounded-xl space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="p-2.5 bg-indigo-500/15 border border-indigo-500/25 rounded-xl text-indigo-400 flex-shrink-0">
                          <FileAudio size={20} aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                          <p title={selectedFile.name} className="text-sm font-semibold text-white truncate">{selectedFile.name}</p>
                          <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] text-slate-400">
                            <span>{formatFileSize(selectedFile.size)}</span>
                            <span>•</span>
                            <span className="inline-flex items-center gap-1 text-indigo-300 font-mono">
                              <Clock size={11} aria-hidden="true" />
                              {probingDuration ? 'Reading duration…' : meta.durationFormatted || '00:00:00'}
                            </span>
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleClearFile}
                        disabled={isLoading}
                        aria-label="Remove selected audio file"
                        className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-2 sm:p-1.5 text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                        title="Remove file"
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    </div>

                    {previewAudioUrl && (
                      <audio
                        controls
                        aria-label="Preview selected audio file"
                        src={previewAudioUrl}
                        className="w-full h-9 rounded-lg"
                      />
                    )}
                  </div>
                )}
              </div>

              {/* Metadata Form */}
              <div className="pt-2 border-t border-slate-800/80 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <h3 className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
                    2. Episode Metadata
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    {cloudUser
                      ? 'Used for your library and podcast RSS feed'
                      : 'Required for RSS feed, Library sorting & AI Speaker Diarization'}
                  </span>
                </div>

                <div className="grid md:grid-cols-3 gap-4">
                  <div className="md:col-span-2 space-y-1.5">
                    <label htmlFor="local-title" className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
                      <FileText size={13} className="text-indigo-400" aria-hidden="true" />
                      Episode Title <span className="text-rose-400">*</span>
                    </label>
                    <input
                      id="local-title"
                      type="text"
                      value={meta.title}
                      onChange={e => {
                        setMeta(prev => ({ ...prev, title: e.target.value }));
                        if (notice) setNotice(null);
                      }}
                      placeholder="e.g. Late Night Debrief on Space Operations"
                      disabled={isLoading}
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="local-date" className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
                      <Calendar size={13} className="text-indigo-400" aria-hidden="true" />
                      Recording Date <span className="text-rose-400">*</span>
                    </label>
                    <input
                      id="local-date"
                      type="date"
                      value={meta.recordedDate}
                      onChange={e => {
                        setMeta(prev => ({ ...prev, recordedDate: e.target.value }));
                        if (notice) setNotice(null);
                      }}
                      disabled={isLoading}
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors"
                    />
                  </div>
                </div>

                {!cloudUser && (
                <div className="space-y-2">
                  <label htmlFor="local-speakers" className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
                    <Users size={13} className="text-indigo-400" aria-hidden="true" />
                    Host / Speakers <span className="text-rose-400">*</span>
                  </label>
                  <input
                    id="local-speakers"
                    type="text"
                    value={meta.speakers}
                    onChange={e => {
                      setMeta(prev => ({ ...prev, speakers: e.target.value }));
                      if (notice) setNotice(null);
                    }}
                    placeholder={__PUBLIC_BUILD__ ? 'e.g. Maya Lin, Marcus Vance, Elena Rostova' : 'e.g. Logan Black, Angela, Rick Doty'}
                    disabled={isLoading}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors"
                  />
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[11px] text-slate-400 mr-1">Quick toggle:</span>
                    {KNOWN_SPEAKER_CHIPS.map(spk => {
                      const active = meta.speakers
                        .split(',')
                        .map(s => s.trim().toLowerCase())
                        .includes(spk.toLowerCase());
                      return (
                        <button
                          key={spk}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleSpeakerChip(spk)}
                          disabled={isLoading}
                          className={`px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[34px] sm:min-h-0 rounded-md text-[11px] font-medium border transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                            active
                              ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                              : 'bg-slate-950 text-slate-400 border-slate-800 hover:border-slate-700 hover:text-slate-300'
                          }`}
                        >
                          {active ? `✓ ${spk}` : `+ ${spk}`}
                        </button>
                      );
                    })}
                  </div>
                </div>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="local-desc" className="block text-xs font-semibold text-slate-300">
                    Description / Episode Notes <span className="text-slate-400 font-normal">(Optional)</span>
                  </label>
                  <textarea
                    id="local-desc"
                    rows={3}
                    value={meta.description}
                    onChange={e => setMeta(prev => ({ ...prev, description: e.target.value }))}
                    placeholder="Add context, topics discussed, or show notes for the podcast RSS feed..."
                    disabled={isLoading}
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/30 transition-colors resize-y"
                  />
                </div>

                {!cloudUser && stagedPreview && (
                  <div className="p-3.5 bg-slate-950/90 border border-slate-800 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-slate-400">
                      <Tag size={13} className="text-indigo-400 flex-shrink-0" aria-hidden="true" />
                      <span>Release Tag:</span>
                      <code className="text-indigo-300 font-mono bg-indigo-500/10 px-2 py-0.5 rounded">
                        {stagedPreview.releaseTag}
                      </code>
                    </div>
                    <div className="text-[11px] text-slate-400 font-mono truncate max-w-xs">
                      {stagedPreview.assetName}
                    </div>
                  </div>
                )}
              </div>
            </section>

            {/* Upload Action Card */}
            <section className="p-5 border bg-indigo-500/[0.07] border-indigo-500/25 rounded-xl space-y-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2 mb-1.5">
                    <Sparkles size={16} className="text-indigo-400" aria-hidden="true" />
                    <h3 className="text-sm font-semibold text-white">
                      {cloudUser ? 'Upload to SpacePipe Cloud' : 'Stage Release & Run Full Processing Pipeline'}
                    </h3>
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    {cloudUser ? (
                      'Uploads your .mp3 or .m4a file directly to your SpacePipe Cloud archive and adds it to your podcast RSS feed.'
                    ) : (
                      <>
                        Uploads your audio file to a new GitHub Release with structured metadata, then triggers{' '}
                        <code className="text-indigo-300">ingest.yml</code> to package fast-start M4A audio, run neural speaker diarization &amp; transcription, extract highlight clips, and update your RSS feeds.
                      </>
                    )}
                  </p>
                </div>
              </div>

              {isLoading && uploadStepText && (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center gap-2.5 px-3.5 py-2.5 bg-slate-950/80 border border-indigo-500/30 rounded-lg text-xs text-indigo-300"
                >
                  <Loader size={14} className="animate-spin flex-shrink-0 text-indigo-400" aria-hidden="true" />
                  <span className="min-w-0 break-words">{uploadStepText}</span>
                </div>
              )}

              <button
                type="button"
                onClick={() => void submitLocalUpload()}
                disabled={isLoading || !selectedFile}
                aria-busy={activeAction === 'upload'}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] sm:min-h-0 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg shadow-lg transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {activeAction === 'upload' ? (
                  <Loader size={16} className="animate-spin" aria-hidden="true" />
                ) : (
                  <UploadCloud size={16} aria-hidden="true" />
                )}
                {activeAction === 'upload'
                  ? (cloudUser ? 'Uploading to Cloud…' : 'Uploading & Dispatching Pipeline…')
                  : (cloudUser ? 'Upload to Cloud Archive' : 'Upload Audio & Start Pipeline')}
              </button>
            </section>
          </>
        )}

        {notice && (() => {
          const failedList = notice.failedHandles || [];
          const retryableHandles = failedList.filter(f => f.retryable);
          const showFailedList =
            notice.kind === 'warning' ? failedList.length > 0 : failedList.length > 1;
          const wrapClass =
            notice.kind === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30'
              : notice.kind === 'warning'
                ? 'bg-amber-500/10 border-amber-500/30'
                : 'bg-rose-500/10 border-rose-500/30';
          const textClass =
            notice.kind === 'success'
              ? 'text-emerald-300'
              : notice.kind === 'warning'
                ? 'text-amber-200'
                : 'text-rose-300';
          return (
            <div
              role={notice.kind === 'error' ? 'alert' : 'status'}
              aria-live={notice.kind === 'error' ? 'assertive' : 'polite'}
              className={`flex items-start gap-3 p-4 border rounded-xl ${wrapClass}`}
            >
              {notice.kind === 'success'
                ? <CheckCircle size={17} aria-hidden="true" className="text-emerald-400 flex-shrink-0 mt-0.5" />
                : <AlertCircle size={17} aria-hidden="true" className={`${notice.kind === 'warning' ? 'text-amber-400' : 'text-rose-400'} flex-shrink-0 mt-0.5`} />}
              <div className="flex-1 min-w-0 space-y-2">
                <p className={`text-sm break-words ${textClass}`}>
                  {notice.message}
                </p>
                {showFailedList && (
                  <ul className={`pl-4 list-disc space-y-1 text-xs ${textClass} opacity-95`}>
                    {failedList.map(item => (
                      <li key={item.handle} className="break-words">
                        <span className="font-mono font-semibold">@{item.handle}</span>
                        <span> — {item.error || item.code}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {retryableHandles.length > 0 && notice.action === 'track' && cloudUser && (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => void submitTrackProfiles(retryableHandles.map(f => f.handle))}
                    className="inline-flex items-center gap-1.5 px-3 py-2 sm:px-2.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold text-slate-100 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  >
                    <RefreshCw size={12} aria-hidden="true" className={activeAction === 'track' ? 'animate-spin' : ''} />
                    Retry failed ({retryableHandles.length})
                  </button>
                )}
                {(notice.kind === 'success' || notice.kind === 'warning') &&
                  (notice.action === 'run' || notice.action === 'upload' || notice.action === 'scan') && (
                  <button
                    type="button"
                    onClick={onViewRunHistory}
                    className={`mt-1 flex items-center gap-1.5 min-h-[32px] sm:min-h-0 rounded text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 cursor-pointer ${
                      notice.kind === 'warning'
                        ? 'text-amber-300 hover:text-amber-200'
                        : 'text-emerald-400 hover:text-emerald-300'
                    }`}
                  >
                    <History size={13} aria-hidden="true" />
                    View Run History
                  </button>
                )}
                {notice.kind === 'success' && notice.action === 'track' && !cloudUser && tracked.hasCredentials && (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => void triggerQuickScan()}
                    className="mt-1 flex items-center gap-1.5 min-h-[32px] sm:min-h-0 rounded text-xs font-medium text-emerald-400 hover:text-emerald-300 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 cursor-pointer"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    Scan Tracked Profiles Now
                  </button>
                )}
              </div>
            </div>
          );
        })()}
          </div>
        </div>
      </div>
    </div>
  );
};

export default SubmitSpacePanel;
