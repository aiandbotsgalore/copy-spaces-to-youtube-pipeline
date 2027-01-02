import React, { Activity, useState, useEffect, useCallback, useMemo, useRef, Suspense, Component } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as Sentry from '@sentry/react';
import {
  Terminal, Settings, FolderGit2, FileText, Zap,
  Github, Eye, History, Rocket, ChevronRight, ChevronDown,
  Mic2, BookOpen, FlaskConical, Clock, Library, FileSearch, PlusCircle, LayoutDashboard, Flame, AudioWaveform,
  Film, Loader2, Archive, Bookmark, AlertCircle, CheckCircle2, Bot, Scale, Video, UserSearch,
  PanelLeftClose, PanelLeftOpen, Search, HelpCircle, Compass, X, BarChart3, Rss
} from 'lucide-react';
import PlayerBar from './components/PlayerBar';
import { PlayerProvider } from './contexts/PlayerContext';
import { MontageProvider } from './contexts/MontageContext';
import { CopilotProvider, useCopilot } from './contexts/CopilotContext';
import { ConfigProvider, useConfig, DEFAULT_CONFIG } from './contexts/ConfigContext';
import { AuthProvider, useCloudAuth } from './contexts/AuthContext';
import { DialogProvider, useDialog } from './contexts/DialogContext';
import { OverlayErrorBoundary } from './components/OverlayErrorBoundary';
import {
  isChunkReloadInProgress,
  isStaleChunkError,
  tryReloadForStaleChunk,
} from './utils/chunkRecovery';
import { CopilotCommandPalette } from './components/copilot/CopilotCommandPalette';
import { GlobalTooltipProvider, useTooltipSettings } from './components/GlobalTooltipLayer';
import { WelcomeSetupModal, WELCOME_DISMISSED_KEY } from './components/WelcomeSetupModal';
import { CloudAuthModal } from './components/CloudAuthModal';
import { AccountStorageBar } from './components/AccountStorageBar';
import { LegalModal, type LegalTab } from './components/LegalModal';
import { PAGE_TOOLTIPS, RichTooltipInfo } from './utils/tooltipCatalog';
import { isPublicDemoMode, isPanelVisibleInCurrentMode } from './utils/demoMode';
import {
  getPanelDisplayLabel,
  getSidebarBrandSubtitle,
  isSelfHostSectionPanel,
  shouldShowSelfHostGenerator,
} from './utils/publicNav';
import { shouldShowPublicLanding } from './utils/publicLanding';
import { EnhancedConfig, GitHubUser, PipelineFile } from './types';
import {
  loadStoredToken,
  saveToken,
  isTokenExpiringSoon,
  refreshGitHubSessionToken,
} from './utils/storage';
import { validateToken } from './utils/github';
import { exportPipelineZip } from './utils/exportZip';
import { getActivePanelFromHash, syncHashWithPanel } from './components/registry/studios';
import { confirmLeaveAsync, hasUnsavedChanges } from './utils/unsavedGuard';
import { recordActiveOperationDispatch } from './hooks/useActiveOperations';

// Code-split / Lazy-loaded Panels
// Excluded studio/personal panels are dead-code eliminated at compile time when __PUBLIC_BUILD__ is true.
const NullPanel: React.FC<any> = () => null;
const DashboardOverview = React.lazy(() => import('./components/DashboardOverview'));
const SubmitSpacePanel = React.lazy(() => import('./components/SubmitSpacePanel'));
const LibraryPanel = React.lazy(() => import('./components/LibraryPanel'));
const TranscriptPanel = React.lazy(() => import('./components/TranscriptPanel'));
const ClipsPanel = React.lazy(() => import('./components/ClipsPanel').then(m => ({ default: m.ClipsPanel })));
const InvestigativeRadar = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/InvestigativeRadar').then(m => ({ default: m.InvestigativeRadar })));
const LoganMentionsPanel = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/LoganMentionsPanel').then(m => ({ default: m.LoganMentionsPanel })));
const MontageStudio = React.lazy(() => import('./components/MontageStudio'));
const ScriptStudio = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/ScriptStudio'));
const VoiceProfileLibrary = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/VoiceProfileLibrary'));
const VoxStudio = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/VoxStudio'));
const AvatarStudio = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/AvatarStudio'));
const RunHistory = React.lazy(() => import('./components/RunHistory'));
const RSSPreview = React.lazy(() => import('./components/RSSPreview'));
const LiveQueuePanel = React.lazy(() => import('./components/LiveQueuePanel'));
const GitHubConnect = React.lazy(() => import('./components/GitHubConnect'));
const DeployWizard = React.lazy(() => import('./components/DeployWizard'));
const FeaturePanel = React.lazy(() => import('./components/FeaturePanel'));
const BatchUrlEditor = React.lazy(() => import('./components/BatchUrlEditor'));
const ConfigurationPanel = React.lazy(() => import('./components/ConfigurationPanel'));
const FileViewer = React.lazy(() => import('./components/FileViewer'));
const PublicLandingPage = React.lazy(() => import('./components/PublicLandingPage'));
const AICopilotPanel = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/AICopilotPanel').then(m => ({ default: m.AICopilotPanel })));
const MontageReelDrawer = React.lazy(() => import('./components/MontageReelDrawer').then(m => ({ default: m.MontageReelDrawer })));
const FloatingCopilotWidget = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/FloatingCopilotWidget').then(m => ({ default: m.FloatingCopilotWidget })));
const SiteAnalyticsPanel = __PUBLIC_BUILD__
  ? NullPanel
  : React.lazy(() => import('./components/SiteAnalyticsPanel'));
import {
  generateIngestYaml,
  generateIngestScript,
  generateReadme,
  generateQueueFile,
  generateTestAudioYaml,
  generateMonitorYaml,
  generateAutoDetectYaml,
  generateAutoDetectScript,
  generateWatchedHostsJson,
} from './utils/templates';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  activePanel?: string;
  fullScreen?: boolean;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  autoReloading: boolean;
}

class PanelErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null, autoReloading: false };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      error,
      autoReloading: isStaleChunkError(error) && isChunkReloadInProgress(),
    };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    const staleChunk = isStaleChunkError(error);
    if (staleChunk && (isChunkReloadInProgress() || tryReloadForStaleChunk())) {
      this.setState({ autoReloading: true });
      return;
    }
    console.error('PanelErrorBoundary caught error:', error, errorInfo);
    Sentry.captureException(error, {
      tags: {
        boundary: 'panel',
        panel: this.props.activePanel || 'unknown',
        stale_chunk: String(staleChunk),
      },
      extra: {
        componentStack: errorInfo.componentStack,
      },
    });
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.activePanel !== this.props.activePanel && this.state.hasError) {
      this.setState({ hasError: false, error: null, autoReloading: false });
    }
  }

  reset = () => {
    this.setState({ hasError: false, error: null, autoReloading: false });
    if (this.props.onReset) this.props.onReset();
  };

  render() {
    if (this.state.hasError) {
      const staleChunk = isStaleChunkError(this.state.error);
      const containerClass = this.props.fullScreen
        ? 'min-h-screen flex flex-col items-center justify-center p-8 text-center bg-[#020617] text-slate-200'
        : 'flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-950 text-slate-200';
      if (this.state.autoReloading) {
        return (
          <div
            role="status"
            aria-live="polite"
            className={containerClass}
          >
            <Loader2 className="w-8 h-8 text-indigo-400 animate-spin mb-3" aria-hidden="true" />
            <h2 className="text-lg font-bold text-white mb-1">Updating SpacePipe...</h2>
            <p className="text-sm text-slate-400 max-w-md">
              A newer version was just deployed. Refreshing this view automatically.
            </p>
          </div>
        );
      }
      return (
        <div
          role="alert"
          className={containerClass}
        >
          <div className="w-16 h-16 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400 mb-4">
            <Flame size={28} aria-hidden="true" />
          </div>
          <h2 className="text-xl font-bold text-white mb-2">
            {staleChunk ? 'Update Available' : 'Panel Error'}
          </h2>
          <p className="text-sm text-slate-400 max-w-md mb-6">
            {staleChunk
              ? 'A newer version of SpacePipe is ready. Refresh the page to load this view.'
              : this.state.error?.message || 'An unexpected error occurred while loading this view.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            {!staleChunk && (
              <button
                type="button"
                onClick={this.reset}
                className="min-h-[44px] sm:min-h-0 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-lg transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                Try Again
              </button>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={`min-h-[44px] sm:min-h-0 px-4 py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 ${
                staleChunk
                  ? 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg focus-visible:ring-indigo-400'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 focus-visible:ring-slate-400'
              }`}
            >
              {staleChunk ? 'Refresh Page' : 'Reload Application'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const STATIC_FILES: PipelineFile[] = [
  {
    path: '.github/workflows/ingest.yml',
    name: 'Workflow',
    language: 'yaml',
    content: generateIngestYaml,
    description: 'Main GitHub Action: download, release, RSS, notifications',
  },
  {
    path: 'scripts/ingest.sh',
    name: 'Ingest Script',
    language: 'bash',
    content: generateIngestScript,
    description: 'Multi-platform download script powered by yt-dlp',
  },
  {
    path: 'batch_queue.txt',
    name: 'batch_queue.txt',
    language: 'text',
    content: generateQueueFile,
    description: 'Multi-URL queue file — one URL per line',
  },
  {
    path: 'README.md',
    name: 'Documentation',
    language: 'markdown',
    content: generateReadme,
    description: 'Full usage documentation for your repository',
  },
  {
    path: '.github/workflows/test_audio.yml',
    name: 'Test Workflow',
    language: 'yaml',
    content: generateTestAudioYaml,
    description: 'Verify runner has ffmpeg and yt-dlp installed',
  },
];

type Panel =
  | 'dashboard'
  | 'github'
  | 'config'
  | 'features'
  | 'batch'
  | 'submit-space'
  | 'rss-preview'
  | 'run-history'
  | 'live-queue'
  | 'deploy'
  | 'library'
  | 'transcripts'
  | 'logan'
  | 'investigative-radar'
  | 'clips'
  | 'montage'
  | 'script-studio'
  | 'voice-profiles'
  | 'vox-studio'
  | 'avatar-studio'
  | 'ai-copilot'
  | 'site-analytics'
  | `file:${string}`;

interface NavItemProps {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
  badge?: string;
  badgeColor?: string;
  collapsed?: boolean;
  tooltip?: RichTooltipInfo;
}

const NavItem: React.FC<NavItemProps> = ({ icon, label, active, onClick, badge, badgeColor, collapsed, tooltip }) => (
  <button
    type="button"
    onClick={onClick}
    title={tooltip ? undefined : label}
    aria-label={label}
    data-tip-title={tooltip?.title || label}
    data-tip={tooltip?.description}
    data-tip-how={tooltip?.how}
    data-tip-shortcut={tooltip?.shortcut}
    className={`w-full flex items-center ${collapsed ? 'justify-center p-2.5' : 'justify-between px-3 py-2.5 md:py-2 min-h-[44px] md:min-h-0'} group text-sm font-medium rounded-lg transition-all cursor-pointer ${
      active
        ? 'bg-indigo-500/15 text-indigo-300'
        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
    }`}
  >
    <div className={`flex items-center ${collapsed ? 'justify-center' : 'gap-3 min-w-0'}`}>
      <span className={active ? 'text-indigo-400' : 'text-slate-500 group-hover:text-slate-400'}>{icon}</span>
      {!collapsed && <span className="truncate">{label}</span>}
    </div>
    {!collapsed && (
      <div className="flex items-center gap-1.5 flex-shrink-0">
        {badge && (
          <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold shrink-0 ${badgeColor || 'bg-slate-700 text-slate-400'}`}>
            {badge}
          </span>
        )}
        {active && <ChevronRight size={12} className="opacity-50" />}
      </div>
    )}
  </button>
);

const CopilotAppBridge: React.FC<{
  setActivePanel: (panel: Panel) => void;
  setSelectedTranscriptId: (
    id: number | string | null,
    seconds?: number,
    partNumber?: number,
    autoplay?: boolean,
  ) => void;
  activePanel: Panel;
}> = ({ setActivePanel, setSelectedTranscriptId, activePanel }) => {
  const { setActivePanelNavHandler, setLoadEpisodeHandler, setContextPayload } = useCopilot();

  useEffect(() => {
    setActivePanelNavHandler((panel: string) => {
      setActivePanel(panel as Panel);
    });
    setLoadEpisodeHandler((tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => {
      setSelectedTranscriptId(tag, startSec, partNumber, autoplay);
      setActivePanel('transcripts');
    });
  }, [setActivePanelNavHandler, setLoadEpisodeHandler, setActivePanel, setSelectedTranscriptId]);

  useEffect(() => {
    setContextPayload(prev => ({
      ...prev,
      activeTab: activePanel,
    }));
  }, [activePanel, setContextPayload]);

  return null;
};

function AppContent() {
  const {
    config,
    updateConfig,
  } = useConfig();
  const dialog = useDialog();
  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const [currentHash, setCurrentHash] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.hash : ''
  );
  const [landingDismissed, setLandingDismissed] = useState(false);
  const [activePanel, setActivePanelState] = useState<Panel>(() => {
    const initial = getActivePanelFromHash() as Panel;
    return isPanelVisibleInCurrentMode(initial, isPublicDemoMode()) ? initial : 'dashboard';
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia('(min-width: 768px)').matches;
  });
  const sidebarRef = useRef<HTMLElement | null>(null);
  const mobileNavTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerHidden = !isDesktop && !mobileNavOpen;
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const syncViewport = () => {
      setIsDesktop(mq.matches);
      if (mq.matches) setMobileNavOpen(false);
    };
    syncViewport();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', syncViewport);
      return () => mq.removeEventListener('change', syncViewport);
    }
    mq.addListener(syncViewport);
    return () => mq.removeListener(syncViewport);
  }, []);
  const closeMobileNav = useCallback(() => {
    const focusWasInside = Boolean(sidebarRef.current?.contains(document.activeElement));
    setMobileNavOpen(false);
    if (focusWasInside && mobileNavTriggerRef.current?.isConnected) {
      mobileNavTriggerRef.current.focus();
    }
  }, []);
  useEffect(() => {
    if (isDesktop || !mobileNavOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      closeMobileNav();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isDesktop, mobileNavOpen, closeMobileNav]);
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  // A panel with unsaved edits (Script Studio) is unmounted on switch, so ask before leaving it.
  const setActivePanel = useCallback((panel: Panel) => {
    const nextPanel: Panel = isPanelVisibleInCurrentMode(panel, demoMode) ? panel : 'dashboard';
    if (nextPanel === activePanelRef.current) {
      setMobileNavOpen(false);
      return;
    }
    if (hasUnsavedChanges()) {
      void confirmLeaveAsync((msg) =>
        dialog.confirm({ title: 'Unsaved Changes', message: msg, confirmLabel: 'Leave & Discard', destructive: true })
      ).then((ok) => {
        if (!ok) return;
        setActivePanelState(nextPanel);
        syncHashWithPanel(nextPanel);
        setCurrentHash(`#${nextPanel}`);
        setLandingDismissed(true);
        setMobileNavOpen(false);
      });
      return;
    }
    setActivePanelState(nextPanel);
    syncHashWithPanel(nextPanel);
    setCurrentHash(`#${nextPanel}`);
    setLandingDismissed(true);
    setMobileNavOpen(false);
  }, [dialog, demoMode]);

  useEffect(() => {
    const handleHashChange = () => {
      const latestHash = window.location.hash;
      setCurrentHash(latestHash);
      const rawHash = latestHash.replace(/^#\/?/, '').trim();
      const lower = rawHash.toLowerCase();
      if (demoMode && (lower === '' || lower === 'landing' || lower === 'welcome')) {
        setLandingDismissed(false);
        return;
      }
      if (demoMode && (lower === 'top' || lower === 'demo' || lower === 'workflow' || lower === 'beta')) {
        return;
      }
      const raw = getActivePanelFromHash() as Panel;
      const p: Panel = isPanelVisibleInCurrentMode(raw, demoMode) ? raw : 'dashboard';
      if (rawHash && p !== rawHash) {
        syncHashWithPanel(p);
        setCurrentHash(`#${p}`);
      }
      setLandingDismissed(true);
      if (p === activePanelRef.current) return;
      if (hasUnsavedChanges()) {
        syncHashWithPanel(activePanelRef.current);
        setCurrentHash(`#${activePanelRef.current}`);
        void confirmLeaveAsync((msg) =>
          dialog.confirm({ title: 'Unsaved Changes', message: msg, confirmLabel: 'Leave & Discard', destructive: true })
        ).then((ok) => {
          if (!ok) return;
          setActivePanelState(p);
          syncHashWithPanel(p);
          setCurrentHash(`#${p}`);
        });
        return;
      }
      setActivePanelState(p);
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [dialog, demoMode]);
  const [transcriptSelection, setTranscriptSelection] = useState<{
    id: number | string | null;
    seconds?: number;
    partNumber?: number;
    autoplay?: boolean;
    nonce: number;
  }>({ id: null, nonce: 0 });
  const setSelectedTranscriptId = useCallback(
    (id: number | string | null, seconds?: number, partNumber?: number, autoplay?: boolean) =>
      setTranscriptSelection(prev => ({ id, seconds, partNumber, autoplay, nonce: prev.nonce + 1 })),
    []
  );
  const [preRenderTranscripts, setPreRenderTranscripts] = useState(false);
  const [githubUser, setGithubUser] = useState<GitHubUser | null>(null);
  const {
    cloudUser,
    cloudFeeds,
    cloudAuthConfigured,
    cloudSessionChecked,
    cloudAuthError,
    clearCloudAuthError,
    authModalOpen,
    openAuthModal,
    closeAuthModal,
    advancedGitHubEnabled,
    setAdvancedGitHubEnabled,
    logoutCloud,
  } = useCloudAuth();
  const showLandingCandidate = shouldShowPublicLanding({
    demoMode,
    hasCloudUser: Boolean(cloudUser),
    hasGitHubUser: Boolean(githubUser),
    hash: currentHash,
    landingDismissed,
  });
  const returnToLanding = useCallback(() => {
    setLandingDismissed(false);
    setMobileNavOpen(false);
    setCurrentHash('');
    if (typeof window !== 'undefined' && window.location.hash) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  }, []);
  const handleEnterWorkspaceFromLanding = useCallback((panel: 'dashboard' | 'transcripts' | 'rss-preview' | 'clips') => {
    setLandingDismissed(true);
    setActivePanelState(panel);
    syncHashWithPanel(panel);
    setCurrentHash(`#${panel}`);
  }, []);
  useEffect(() => {
    if (showLandingCandidate) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(() => setPreRenderTranscripts(true), { timeout: 1500 });
      return () => win.cancelIdleCallback?.(idleId);
    }
    const timerId = window.setTimeout(() => setPreRenderTranscripts(true), 250);
    return () => window.clearTimeout(timerId);
  }, [showLandingCandidate]);
  const showAdvancedGitHub = shouldShowSelfHostGenerator(demoMode, advancedGitHubEnabled, Boolean(githubUser));
  const [settingsExpanded, setSettingsExpanded] = useState(false);
  const [legalModalState, setLegalModalState] = useState<{ open: boolean; tab: LegalTab }>({ open: false, tab: 'terms' });
  const { hintsEnabled, toggleHints } = useTooltipSettings();
  const [showWelcome, setShowWelcome] = useState<boolean>(() => {
    try {
      // On the public cloud site (`spacepipe.app`), let visitors land straight on the hero banner.
      if (isPublicDemoMode() || __PUBLIC_BUILD__) return false;
      const dismissed = localStorage.getItem(WELCOME_DISMISSED_KEY) === 'true';
      const hasToken = Boolean(loadStoredToken());
      return !dismissed && !hasToken;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    const openWelcome = () => setShowWelcome(true);
    window.addEventListener('spacepipe:open-welcome', openWelcome);
    return () => window.removeEventListener('spacepipe:open-welcome', openWelcome);
  }, []);
  const handleCloseWelcome = useCallback((dontShowAgain: boolean) => {
    if (dontShowAgain) {
      try { localStorage.setItem(WELCOME_DISMISSED_KEY, 'true'); } catch {}
    }
    setShowWelcome(false);
  }, []);
  const openQuickJump = useCallback(() => {
    window.dispatchEvent(new CustomEvent('spacepipe:open-command-palette'));
  }, []);
  const activePageLabel = (() => {
    if (activePanel.startsWith('file:')) {
      const p = activePanel.slice(5);
      return p.split('/').pop() || 'Code File';
    }
    if (activePanel === 'batch') return 'Batch Submit';
    if (activePanel === 'live-queue') return demoMode ? 'Queue' : 'Ingest Queue';
    if (activePanel === 'site-analytics') return 'Site Analytics';
    const fallback = PAGE_TOOLTIPS[activePanel]?.title || 'Command Center';
    return getPanelDisplayLabel(activePanel, demoMode, Boolean(cloudUser), fallback);
  })();
  const [studioSidebarCollapsed, setStudioSidebarCollapsed] = useState(true);
  const [navSidebarCollapsed, setNavSidebarCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('spacepipe:nav:collapsed:v1') === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('spacepipe:nav:collapsed:v1', String(navSidebarCollapsed)); } catch {}
  }, [navSidebarCollapsed]);
  const [isExportingZip, setIsExportingZip] = useState(false);

  const [transcriptNavCollapsed, setTranscriptNavCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('spacepipe:transcripts:nav-collapsed:v1') === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('spacepipe:transcripts:nav-collapsed:v1', String(transcriptNavCollapsed)); } catch {}
  }, [transcriptNavCollapsed]);
  useEffect(() => {
    const handlePreset = (event: Event) => {
      const preset = (event as CustomEvent<{ preset?: string }>).detail?.preset;
      if (preset === 'full') setTranscriptNavCollapsed(false);
      if (preset === 'compact' || preset === 'minimal') setTranscriptNavCollapsed(true);
    };
    window.addEventListener('spacepipe:transcript-layout', handlePreset);
    return () => window.removeEventListener('spacepipe:transcript-layout', handlePreset);
  }, []);
  const isSidebarRail = (activePanel === 'script-studio' && studioSidebarCollapsed) ||
    (activePanel === 'transcripts' && transcriptNavCollapsed) ||
    (activePanel !== 'script-studio' && activePanel !== 'transcripts' && navSidebarCollapsed);

  // Expand the collapsible settings / Advanced / Self-Host group when its active item is selected.
  useEffect(() => {
    if (isSelfHostSectionPanel(activePanel, demoMode)) {
      setSettingsExpanded(true);
    }
  }, [activePanel, demoMode]);

  // Auto-restore, validate, and silently refresh GitHub App tokens before they expire
  useEffect(() => {
    let cancelled = false;

    const restoreSession = async () => {
      let activeToken = loadStoredToken();

      // Avoid firing unauthenticated POST /api/auth/github/refresh (503) for public visitors
      // who have never connected GitHub — only refresh when a stored GitHub token exists
      // (or on local non-public builds).
      const shouldTrySilentRefresh = activeToken
        ? isTokenExpiringSoon()
        : !demoMode && !__PUBLIC_BUILD__;

      if (shouldTrySilentRefresh) {
        const refreshed = await refreshGitHubSessionToken();
        if (refreshed?.token) {
          activeToken = refreshed.token;
        }
      }

      if (!activeToken || cancelled) return;

      try {
        const u = await validateToken(activeToken);
        if (cancelled) return;
        setGithubUser(u);
        updateConfig({
          githubToken: activeToken,
          ownerName: config.ownerName || u.login,
        });
      } catch (err) {
        // Token may have expired while the browser was closed — try one silent refresh
        const refreshed = await refreshGitHubSessionToken();
        if (!refreshed?.token || cancelled) {
          console.warn('Stored GitHub token could not be verified on mount:', err);
          return;
        }
        try {
          const u = await validateToken(refreshed.token);
          if (cancelled) return;
          setGithubUser(u);
          updateConfig({
            githubToken: refreshed.token,
            ownerName: config.ownerName || u.login,
          });
        } catch (refreshErr) {
          console.warn('Refreshed GitHub token could not be verified:', refreshErr);
        }
      }
    };

    void restoreSession();

    const intervalId = window.setInterval(async () => {
      if (!isTokenExpiringSoon()) return;
      const refreshed = await refreshGitHubSessionToken();
      if (refreshed?.token && !cancelled) {
        updateConfig({ githubToken: refreshed.token });
      }
    }, 15 * 60 * 1000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);


  const monitorFile: PipelineFile = {
    path: '.github/workflows/monitor.yml',
    name: 'Monitor Workflow',
    language: 'yaml',
    content: generateMonitorYaml,
    description: 'Scheduled batch queue processor',
  };

  const autoWatchFiles: PipelineFile[] = config.enableAutoWatch !== false
    ? [
        {
          path: '.github/workflows/auto_detect_spaces.yml',
          name: 'Auto-Watch Workflow',
          language: 'yaml',
          content: generateAutoDetectYaml,
          description: 'Hourly scanner that finds new Spaces from watched X accounts',
        },
        {
          path: 'scripts/auto_detect_spaces.mjs',
          name: 'Auto-Watch Script',
          language: 'javascript',
          content: generateAutoDetectScript,
          description: 'Node.js scanner that checks watched handles and triggers ingest.yml',
        },
        {
          path: 'config/watched_hosts.json',
          name: 'Watched Accounts JSON',
          language: 'json',
          content: generateWatchedHostsJson,
          description: 'List of X accounts monitored automatically for new Spaces',
        },
      ]
    : [];

  const allFiles = [
    ...STATIC_FILES,
    ...autoWatchFiles,
    ...(config.enableScheduledMonitoring ? [monitorFile] : []),
  ];

  const handleExportZip = async () => {
    try {
      setIsExportingZip(true);
      await exportPipelineZip(allFiles, config);
    } catch (err) {
      console.error('Failed to export zip:', err);
    } finally {
      setIsExportingZip(false);
    }
  };

  const activeFile = activePanel.startsWith('file:')
    ? allFiles.find(f => `file:${f.path}` === activePanel)
    : null;

  const fileIcon = (name: string) => {
    if (name.includes('Workflow') || name.includes('Monitor')) return <FolderGit2 size={15} />;
    if (name === 'batch_queue.txt' || name === 'Documentation') return <FileText size={15} />;
    if (name === 'Test Workflow') return <FlaskConical size={15} />;
    return <Terminal size={15} />;
  };

  const featuresOn = [
    config.enableTranscription,
    config.enableAutoWatch !== false,
    config.enableSlackWebhook,
    config.enableDiscordWebhook,
    config.enableScheduledMonitoring,
  ].filter(Boolean).length;

  if (showLandingCandidate) {
    if (!cloudSessionChecked) {
      return (
        <div className="min-h-screen bg-[#020617] text-slate-200 flex items-center justify-center">
          <div className="flex items-center gap-3 text-slate-400">
            <span className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400">
              <Mic2 size={18} className="motion-safe:animate-pulse" />
            </span>
            <span className="text-sm font-semibold tracking-tight text-slate-200">SpacePipe</span>
          </div>
        </div>
      );
    }
    return (
      <>
        <PanelErrorBoundary activePanel="landing" fullScreen>
          <Suspense
            fallback={
              <div className="min-h-screen bg-[#020617] flex items-center justify-center">
                <Loader2 className="w-7 h-7 text-indigo-400 animate-spin" />
              </div>
            }
          >
            <PublicLandingPage
              cloudAuthConfigured={cloudAuthConfigured}
              onOpenAuthModal={openAuthModal}
              onEnterWorkspace={handleEnterWorkspaceFromLanding}
              onOpenSelfHost={() => {
                setAdvancedGitHubEnabled(true);
                setSettingsExpanded(true);
                setLandingDismissed(true);
                setActivePanelState('github');
                syncHashWithPanel('github');
                setCurrentHash('#github');
              }}
              onOpenLegal={(tab) => setLegalModalState({ open: true, tab })}
            />
          </Suspense>
        </PanelErrorBoundary>
        <CloudAuthModal
          isOpen={authModalOpen}
          configured={cloudAuthConfigured}
          error={cloudAuthError}
          onClearError={clearCloudAuthError}
          onClose={closeAuthModal}
          onEnableAdvancedGitHub={() => {
            setAdvancedGitHubEnabled(true);
            setSettingsExpanded(true);
            setLandingDismissed(true);
            setActivePanelState('github');
            syncHashWithPanel('github');
            setCurrentHash('#github');
          }}
        />
        <LegalModal
          isOpen={legalModalState.open}
          initialTab={legalModalState.tab}
          onClose={() => setLegalModalState(prev => ({ ...prev, open: false }))}
        />
      </>
    );
  }

  return (
    <PlayerProvider>
      <MontageProvider storageScope={demoMode ? (cloudUser?.id ? `user:${cloudUser.id}` : 'guest') : undefined}>
        <CopilotProvider>
          <CopilotAppBridge
            setActivePanel={setActivePanel}
            setSelectedTranscriptId={setSelectedTranscriptId}
            activePanel={activePanel}
          />
        <div className="min-h-screen bg-slate-950 text-slate-200 flex flex-col md:flex-row font-sans">
      {/* Mobile navigation backdrop */}
      {mobileNavOpen && (
        <button
          type="button"
          aria-label="Close navigation"
          className="fixed inset-0 z-30 bg-slate-950/70 md:hidden"
          onClick={closeMobileNav}
        />
      )}
      {/* ── Sidebar ── */}
      <aside
        ref={sidebarRef}
        inert={mobileDrawerHidden}
        aria-hidden={mobileDrawerHidden || undefined}
        className={`fixed inset-y-0 left-0 z-50 w-[min(86vw,20rem)] flex-shrink-0 border-r border-slate-800/80 bg-slate-950 flex flex-col h-dvh transition-transform duration-200 md:z-40 md:relative md:sticky md:top-0 md:translate-x-0 ${isSidebarRail ? 'md:w-14' : 'md:w-[15.5rem]'} ${mobileNavOpen ? 'translate-x-0' : '-translate-x-full'}`}
      >
        {/* Logo & Collapse button */}
        <div className={`border-b border-slate-800/80 ${isSidebarRail ? 'p-2.5 flex flex-col items-center gap-2' : 'px-4 pb-4 pt-[max(1rem,env(safe-area-inset-top))] md:p-5'}`}>
          <div className="flex items-center justify-between w-full">
            {demoMode && !cloudUser && !githubUser ? (
              <button
                type="button"
                onClick={returnToLanding}
                aria-label="Back to SpacePipe overview"
                title="Back to SpacePipe overview"
                className="flex items-center gap-3 min-w-0 text-left rounded-xl hover:opacity-90 transition-opacity cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                <div className="p-2 bg-indigo-500/15 rounded-xl border border-indigo-500/20 shrink-0">
                  <Mic2 className="text-indigo-400" size={isSidebarRail ? 16 : 20} />
                </div>
                {!isSidebarRail && (
                  <div className="min-w-0">
                    <h1 className="font-bold text-base tracking-tight text-white leading-none truncate">SpacePipe Studio</h1>
                    <p className="text-[11px] text-slate-500 mt-0.5 truncate">{getSidebarBrandSubtitle(demoMode)}</p>
                  </div>
                )}
              </button>
            ) : (
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2 bg-indigo-500/15 rounded-xl border border-indigo-500/20 shrink-0">
                  <Mic2 className="text-indigo-400" size={isSidebarRail ? 16 : 20} />
                </div>
                {!isSidebarRail && (
                  <div className="min-w-0">
                    <h1 className="font-bold text-base tracking-tight text-white leading-none truncate">SpacePipe Studio</h1>
                    <p className="text-[11px] text-slate-500 mt-0.5 truncate">{getSidebarBrandSubtitle(demoMode)}</p>
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              onClick={closeMobileNav}
              className="md:hidden inline-flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
              aria-label="Close menu"
            >
              <X size={20} />
            </button>
            <button
              type="button"
              onClick={() => activePanel === 'transcripts'
                ? setTranscriptNavCollapsed(c => !c)
                : activePanel === 'script-studio'
                  ? setStudioSidebarCollapsed(c => !c)
                  : setNavSidebarCollapsed(c => !c)}
              className="hidden md:inline-flex p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
              aria-label={isSidebarRail ? 'Expand Sidebar' : 'Collapse Sidebar to Rail'}
              data-tip-title={isSidebarRail ? 'Expand Sidebar' : 'Collapse Sidebar'}
              data-tip={isSidebarRail ? 'Show full page names and section labels in the sidebar.' : 'Shrink the sidebar to an icon rail to give your workspace more room.'}
            >
              {isSidebarRail ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </button>
          </div>

          {/* Quick Jump trigger */}
          {isSidebarRail ? (
            <button
              type="button"
              onClick={openQuickJump}
              aria-label="Quick Jump"
              data-tip-title="Quick Jump"
              data-tip="Search and jump straight to any page, setting, or audio action."
              data-tip-how="Click here or press Ctrl+K anywhere in the app."
              data-tip-shortcut="Ctrl+K"
              className="w-9 h-9 flex items-center justify-center rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
            >
              <Search size={15} />
            </button>
          ) : (
            <button
              type="button"
              onClick={openQuickJump}
              data-tip-title="Quick Jump"
              data-tip="Search and jump straight to any page, setting, or audio action."
              data-tip-how="Click here or press Ctrl+K anywhere, type a page name, and hit Enter."
              data-tip-shortcut="Ctrl+K"
              className="mt-3 w-full flex items-center justify-between gap-2 px-2.5 py-2 md:py-1.5 min-h-[40px] md:min-h-0 rounded-lg bg-slate-900 hover:bg-slate-800/90 border border-slate-800 hover:border-slate-700 text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 min-w-0">
                <Search size={13} className="text-slate-500 shrink-0" />
                <span className="truncate">Jump to page…</span>
              </span>
              <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-950 border border-slate-800 text-slate-400 shrink-0">
                Ctrl+K
              </kbd>
            </button>
          )}
        </div>

        {/* Nav */}
        <nav className={`flex-1 overflow-y-auto ${isSidebarRail ? 'py-3 px-1.5 space-y-2.5' : 'py-3.5 px-3 space-y-4'}`}>

          {/* GROUP 1 — LISTEN & BROWSE */}
          <div>
            {!isSidebarRail ? (
              <p className="px-3 mb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-500">Listen &amp; Browse</p>
            ) : (
              <div className="border-b border-slate-800/60 mb-2 mx-1" />
            )}
            <div className="space-y-0.5">
              <NavItem
                icon={<LayoutDashboard size={15} />}
                label={getPanelDisplayLabel('dashboard', demoMode, Boolean(cloudUser), 'Command Center')}
                active={activePanel === 'dashboard'}
                onClick={() => setActivePanel('dashboard')}
                collapsed={isSidebarRail}
                tooltip={demoMode ? {
                  title: 'Home',
                  description: 'Save a new X Space, check active downloads, and jump back into recent episodes.',
                } : PAGE_TOOLTIPS.dashboard}
              />
              <NavItem
                icon={<Library size={15} />}
                label={getPanelDisplayLabel('library', demoMode, Boolean(cloudUser), 'Episode Library')}
                active={activePanel === 'library'}
                onClick={() => setActivePanel('library')}
                collapsed={isSidebarRail}
                tooltip={PAGE_TOOLTIPS.library}
              />
              <NavItem
                icon={<FileSearch size={15} />}
                label="Transcripts"
                active={activePanel === 'transcripts'}
                onClick={() => setActivePanel('transcripts')}
                collapsed={isSidebarRail}
                tooltip={PAGE_TOOLTIPS.transcripts}
              />
              <NavItem
                icon={<Flame size={15} />}
                label={getPanelDisplayLabel('clips', demoMode, Boolean(cloudUser), 'Best Clips')}
                active={activePanel === 'clips'}
                onClick={() => setActivePanel('clips')}
                collapsed={isSidebarRail}
                tooltip={PAGE_TOOLTIPS.clips}
              />
            </div>
          </div>

          {/* GROUP 2 — INVESTIGATE (Local Studio Only) */}
          {!__PUBLIC_BUILD__ && !demoMode && (
            <div>
              {!isSidebarRail ? (
                <p className="px-3 mb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-500">Investigate</p>
              ) : (
                <div className="border-b border-slate-800/60 mb-2 mx-1" />
              )}
              <div className="space-y-0.5">
                <NavItem
                  icon={<Scale size={15} />}
                  label="Investigative Radar"
                  active={activePanel === 'investigative-radar'}
                  onClick={() => setActivePanel('investigative-radar')}
                  badge="GraphRAG"
                  badgeColor="bg-amber-500/20 text-amber-400 border border-amber-500/30"
                  collapsed={isSidebarRail}
                  tooltip={PAGE_TOOLTIPS['investigative-radar']}
                />
                <NavItem
                  icon={<UserSearch size={15} />}
                  label="Logan Timeline"
                  active={activePanel === 'logan'}
                  onClick={() => setActivePanel('logan')}
                  badge="Timeline"
                  badgeColor="bg-sky-500/20 text-sky-300 border border-sky-500/30"
                  collapsed={isSidebarRail}
                  tooltip={PAGE_TOOLTIPS.logan}
                />
                <NavItem
                  icon={<AudioWaveform size={15} />}
                  label="Voice Profiles"
                  active={activePanel === 'voice-profiles'}
                  onClick={() => setActivePanel('voice-profiles')}
                  collapsed={isSidebarRail}
                  tooltip={PAGE_TOOLTIPS['voice-profiles']}
                />
                <NavItem
                  icon={<Bot size={15} />}
                  label="AI Copilot"
                  active={activePanel === 'ai-copilot'}
                  onClick={() => setActivePanel('ai-copilot')}
                  collapsed={isSidebarRail}
                  tooltip={PAGE_TOOLTIPS['ai-copilot']}
                />
              </div>
            </div>
          )}

          {/* GROUP 3 — CREATE & PUBLISH (Archive & Publish in public demo) */}
          <div>
            {!isSidebarRail ? (
              <p className="px-3 mb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-500">
                {demoMode ? 'Capture & Publish' : 'Create & Publish'}
              </p>
            ) : (
              <div className="border-b border-slate-800/60 mb-2 mx-1" />
            )}
            <div className="space-y-0.5">
              <NavItem
                icon={<PlusCircle size={15} />}
                label={getPanelDisplayLabel('submit-space', demoMode, Boolean(cloudUser), 'Ingest')}
                active={activePanel === 'submit-space' || activePanel === 'batch' || activePanel === 'live-queue'}
                onClick={() => setActivePanel('submit-space')}
                collapsed={isSidebarRail}
                tooltip={demoMode ? {
                  title: 'Ingest & Auto-Watch',
                  description: 'Paste X Space links, batch submit URLs, or auto-watch X @usernames for finished replays.',
                } : PAGE_TOOLTIPS['submit-space']}
              />
              <NavItem
                icon={<Film size={15} />}
                label="Montage Studio"
                active={activePanel === 'montage'}
                onClick={() => setActivePanel('montage')}
                collapsed={isSidebarRail}
                tooltip={PAGE_TOOLTIPS.montage}
              />
              {demoMode && (
                <NavItem
                  icon={<Rss size={15} />}
                  label="Podcast Feeds"
                  active={activePanel === 'rss-preview'}
                  onClick={() => setActivePanel('rss-preview')}
                  collapsed={isSidebarRail}
                  tooltip={{
                    title: 'Podcast Feeds',
                    description: 'Copy your YouTube-safe podcast.xml, highlight clips.xml, and full archive RSS URLs with live health checks.',
                  }}
                />
              )}
              {!__PUBLIC_BUILD__ && !demoMode && (
                <>
                  <NavItem
                    icon={<FileText size={15} />}
                    label="Script Studio"
                    active={activePanel === 'script-studio'}
                    onClick={() => setActivePanel('script-studio')}
                    collapsed={isSidebarRail}
                    tooltip={PAGE_TOOLTIPS['script-studio']}
                  />
                  <NavItem
                    icon={<Mic2 size={15} />}
                    label="Vox Studio"
                    active={activePanel === 'vox-studio'}
                    onClick={() => setActivePanel('vox-studio')}
                    badge="VoxCPM-2"
                    badgeColor="bg-violet-500/20 text-violet-300 border border-violet-500/30"
                    collapsed={isSidebarRail}
                    tooltip={PAGE_TOOLTIPS['vox-studio']}
                  />
                  <NavItem
                    icon={<Video size={15} />}
                    label="Avatar Studio"
                    active={activePanel === 'avatar-studio'}
                    onClick={() => setActivePanel('avatar-studio')}
                    badge="LivePortrait"
                    badgeColor="bg-cyan-500/20 text-cyan-300 border border-cyan-500/30"
                    collapsed={isSidebarRail}
                    tooltip={PAGE_TOOLTIPS['avatar-studio']}
                  />
                  <NavItem
                    icon={<BarChart3 size={15} />}
                    label="Site Analytics"
                    active={activePanel === 'site-analytics'}
                    onClick={() => setActivePanel('site-analytics')}
                    collapsed={isSidebarRail}
                    tooltip={{
                      title: 'Site Analytics',
                      description: 'Live spacepipe.app visitors, signups, storage used, and daily report.',
                      how: 'Visible only in your local Studio — never shown on the public website.',
                    }}
                  />
                </>
              )}
            </div>
          </div>

          {/* GROUP 4 — SETUP & SETTINGS (LOCAL) / ADVANCED & SELF-HOST (PUBLIC) */}
          <div>
            {isSidebarRail ? (
              <div className="pt-2 border-t border-slate-800/60">
                <NavItem
                  icon={<Settings size={15} />}
                  label={demoMode ? 'Advanced / Self-Host' : 'Setup & Settings'}
                  active={settingsExpanded}
                  onClick={() => { setStudioSidebarCollapsed(false); setTranscriptNavCollapsed(false); setNavSidebarCollapsed(false); setSettingsExpanded(true); }}
                  collapsed={true}
                  tooltip={demoMode ? {
                    title: 'Advanced / Self-Host',
                    description: 'Account settings, download activity, and optional GitHub Actions self-hosted pipeline generator.',
                    how: 'Click to expand the sidebar and open Advanced / Self-Host.',
                  } : {
                    title: 'Setup & Settings',
                    description: 'Connect GitHub, configure your podcast, deploy workflows, and view run logs.',
                    how: 'Click to expand the sidebar and open the Setup & Settings section.',
                  }}
                />
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setSettingsExpanded(e => !e)}
                  aria-expanded={settingsExpanded}
                  data-tip-title={demoMode ? 'Advanced / Self-Host' : 'Setup & Settings'}
                  data-tip={demoMode
                    ? 'Account settings, download activity, and the optional self-hosted GitHub Actions generator.'
                    : 'Show or hide GitHub Connection, Deploy Wizard, Configuration, Feature Toggles, Run History, and generated code files.'}
                  className="w-full flex items-center justify-between px-3 py-2 md:py-0 min-h-[36px] md:min-h-0 mb-1.5 text-[10px] font-bold uppercase tracking-widest text-slate-400 md:text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
                >
                  <span>{demoMode ? 'Advanced / Self-Host' : 'Setup & Settings'}</span>
                  <ChevronDown size={12} className={`transition-transform ${settingsExpanded ? 'rotate-180' : ''}`} />
                </button>
                {settingsExpanded && (
                  <div className="space-y-0.5">
                    {demoMode ? (
                      <>
                        <NavItem
                          icon={<History size={15} />}
                          label={getPanelDisplayLabel('run-history', true, Boolean(cloudUser), 'Run History')}
                          active={activePanel === 'run-history'}
                          onClick={() => setActivePanel('run-history')}
                          tooltip={{
                            title: cloudUser ? 'Download Activity' : 'Run History',
                            description: cloudUser
                              ? 'Track Space downloads, transcription jobs, and auto-watcher activity.'
                              : 'View recent download and workflow logs.',
                          }}
                        />
                        <NavItem
                          icon={<Settings size={15} />}
                          label="Account & Settings"
                          active={activePanel === 'config'}
                          onClick={() => setActivePanel('config')}
                          tooltip={{
                            title: 'Account & Settings',
                            description: 'Manage your SpacePipe Cloud account, custom feed slug, or optional GitHub self-hosting.',
                          }}
                        />
                        <p className="px-3 mt-2 pt-2.5 pb-1 border-t border-slate-800/70 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Self-Host Generator
                        </p>
                        <NavItem
                          icon={<Zap size={15} />}
                          label="Self-Host Features"
                          active={activePanel === 'features'}
                          onClick={() => setActivePanel('features')}
                          badge={featuresOn > 0 ? `${featuresOn} on` : undefined}
                          badgeColor="bg-slate-800 text-slate-400"
                          tooltip={{
                            title: 'Self-Host Features',
                            description: 'Customize optional GitHub Actions workflows if you choose to self-host.',
                          }}
                        />
                        {showAdvancedGitHub ? (
                          <>
                            <NavItem
                              icon={<Github size={15} />}
                              label="GitHub Connection"
                              active={activePanel === 'github'}
                              onClick={() => setActivePanel('github')}
                              badge={githubUser ? githubUser.login.slice(0, 10) : 'Connect'}
                              badgeColor={githubUser ? 'bg-emerald-500/20 text-emerald-400' : 'bg-slate-800 text-slate-400'}
                              tooltip={PAGE_TOOLTIPS.github}
                            />
                            <NavItem
                              icon={<Rocket size={15} />}
                              label="Deploy Wizard"
                              active={activePanel === 'deploy'}
                              onClick={() => setActivePanel('deploy')}
                              badge={githubUser ? 'Ready' : undefined}
                              badgeColor="bg-emerald-500/20 text-emerald-400"
                              tooltip={PAGE_TOOLTIPS.deploy}
                            />
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setAdvancedGitHubEnabled(true);
                              setActivePanel('github');
                            }}
                            className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium text-slate-400 hover:text-indigo-300 hover:bg-slate-900 rounded-lg transition-colors cursor-pointer"
                          >
                            <Rocket size={14} className="text-slate-500 shrink-0" />
                            <span className="truncate">Enable GitHub Self-Host</span>
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {showAdvancedGitHub && (
                          <NavItem
                            icon={<Github size={15} />}
                            label="GitHub Connection"
                            active={activePanel === 'github'}
                            onClick={() => setActivePanel('github')}
                            badge={githubUser ? githubUser.login.slice(0, 10) : 'Connect'}
                            badgeColor={githubUser ? 'bg-emerald-500/20 text-emerald-400' : 'bg-slate-800 text-slate-400'}
                            tooltip={PAGE_TOOLTIPS.github}
                          />
                        )}
                        <NavItem
                          icon={<Settings size={15} />}
                          label="Configuration"
                          active={activePanel === 'config'}
                          onClick={() => setActivePanel('config')}
                          tooltip={PAGE_TOOLTIPS.config}
                        />
                        <NavItem
                          icon={<Zap size={15} />}
                          label="Feature Toggles"
                          active={activePanel === 'features'}
                          onClick={() => setActivePanel('features')}
                          badge={featuresOn > 0 ? `${featuresOn} on` : undefined}
                          badgeColor="bg-indigo-500/20 text-indigo-400"
                          tooltip={PAGE_TOOLTIPS.features}
                        />
                        {showAdvancedGitHub && (
                          <NavItem
                            icon={<Rocket size={15} />}
                            label="Deploy to GitHub"
                            active={activePanel === 'deploy'}
                            onClick={() => setActivePanel('deploy')}
                            badge={githubUser ? 'Ready' : undefined}
                            badgeColor="bg-emerald-500/20 text-emerald-400"
                            tooltip={PAGE_TOOLTIPS.deploy}
                          />
                        )}
                        <NavItem
                          icon={<History size={15} />}
                          label="Run History"
                          active={activePanel === 'run-history'}
                          onClick={() => setActivePanel('run-history')}
                          tooltip={PAGE_TOOLTIPS['run-history']}
                        />
                        <NavItem
                          icon={<Eye size={15} />}
                          label="RSS Feed Preview"
                          active={activePanel === 'rss-preview'}
                          onClick={() => setActivePanel('rss-preview')}
                          tooltip={PAGE_TOOLTIPS['rss-preview']}
                        />

                        <div className="flex items-center justify-between px-3 pt-3 pb-1">
                          <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Generated Code Files</p>
                          <button
                            type="button"
                            onClick={handleExportZip}
                            disabled={isExportingZip}
                            className="flex items-center gap-1 text-[11px] font-semibold text-indigo-400 hover:text-indigo-300 disabled:opacity-50 transition-colors cursor-pointer"
                            data-tip-title="Download Pipeline ZIP"
                            data-tip="Downloads every generated GitHub Actions workflow and ingest script in one ZIP archive."
                          >
                            <Archive size={12} />
                            {isExportingZip ? 'Zipping...' : '.ZIP'}
                          </button>
                        </div>
                        {allFiles.map(file => (
                          <NavItem
                            key={file.path}
                            icon={fileIcon(file.name)}
                            label={file.name}
                            active={activePanel === `file:${file.path}`}
                            onClick={() => setActivePanel(`file:${file.path}`)}
                            tooltip={{
                              title: file.name,
                              description: file.description,
                              how: `Click to inspect or copy ${file.path} before deploying to GitHub.`,
                            }}
                          />
                        ))}
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </nav>

        {/* Sidebar Footer: Cloud Account + Welcome Guide + Hover Hints Toggle */}
        <div className={`border-t border-slate-800/80 bg-slate-950/90 ${isSidebarRail ? 'p-1.5 flex flex-col items-center gap-1.5' : 'p-2.5 space-y-1.5'}`}>
          {demoMode && !isSidebarRail && (
            cloudUser ? (
              <AccountStorageBar
                user={cloudUser}
                feeds={cloudFeeds}
                onLogout={() => {
                  void logoutCloud().then(() => returnToLanding());
                }}
                onOpenSettings={() => setActivePanel('config')}
                compact
              />
            ) : (
              <button
                type="button"
                onClick={openAuthModal}
                className="w-full flex items-center justify-center gap-2 px-2.5 py-2 rounded-lg text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors cursor-pointer"
              >
                <span>Sign in with Google</span>
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => { setShowWelcome(true); setMobileNavOpen(false); }}
            aria-label="Welcome & Setup Guide"
            data-tip-title="Welcome & Setup Guide"
            data-tip={demoMode
              ? 'Reopen the quick-start guide for saving Spaces, searching transcripts, and sharing podcast feeds.'
              : 'Reopen the quick-start tour and 3-step GitHub setup checklist anytime.'}
            className={`w-full flex items-center ${isSidebarRail ? 'justify-center p-2' : 'gap-2 px-2.5 py-2 md:py-1.5 min-h-[40px] md:min-h-0'} rounded-lg text-xs font-medium text-slate-300 hover:text-white bg-slate-900/70 hover:bg-indigo-500/15 border border-slate-800 hover:border-indigo-500/30 transition-colors cursor-pointer`}
          >
            <Compass size={14} className="text-indigo-400 shrink-0" />
            {!isSidebarRail && <span className="truncate">Welcome &amp; Setup</span>}
          </button>
          <button
            type="button"
            onClick={toggleHints}
            aria-label={`Hover Hints: ${hintsEnabled ? 'ON' : 'OFF'}`}
            data-tip-title={`Hover Hints (${hintsEnabled ? 'ON' : 'OFF'})`}
            data-tip="Shows plain-English explanations when hovering over buttons, tabs, or icons."
            data-tip-how="Click to toggle hover popups on or off across the whole app."
            className={`w-full flex items-center ${isSidebarRail ? 'justify-center p-2' : 'justify-between gap-2 px-2.5 py-2 md:py-1.5 min-h-[40px] md:min-h-0'} rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
              hintsEnabled
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                : 'bg-slate-900/60 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <span className="flex items-center gap-2 min-w-0">
              <HelpCircle size={14} className={hintsEnabled ? 'text-emerald-400 shrink-0' : 'text-slate-500 shrink-0'} />
              {!isSidebarRail && <span className="truncate">Hover Hints</span>}
            </span>
            {!isSidebarRail && (
              <span className={`text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded ${hintsEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                {hintsEnabled ? 'ON' : 'OFF'}
              </span>
            )}
          </button>
          {(demoMode || __PUBLIC_BUILD__) && !isSidebarRail && (
            <div className="pt-1 flex items-center justify-center gap-1.5 text-[10px] text-slate-400">
              <button
                type="button"
                onClick={() => setLegalModalState({ open: true, tab: 'terms' })}
                className="inline-flex items-center min-h-[34px] md:min-h-0 px-1.5 md:px-0.5 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Terms
              </button>
              <span className="text-slate-600">·</span>
              <button
                type="button"
                onClick={() => setLegalModalState({ open: true, tab: 'privacy' })}
                className="inline-flex items-center min-h-[34px] md:min-h-0 px-1.5 md:px-0.5 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Privacy
              </button>
              <span className="text-slate-600">·</span>
              <button
                type="button"
                onClick={() => setLegalModalState({ open: true, tab: 'takedown' })}
                className="inline-flex items-center min-h-[34px] md:min-h-0 px-1.5 md:px-0.5 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Takedown
              </button>
            </div>
          )}
        </div>

      </aside>

      {/* ── Main Content ── */}
      <main className="flex-1 min-w-0 flex flex-col h-dvh overflow-hidden pb-[calc(4rem+env(safe-area-inset-bottom))] md:pb-0">
        <header className="md:hidden shrink-0 pt-[env(safe-area-inset-top)] border-b border-slate-800/80 bg-slate-950/95 backdrop-blur-md">
          <div className="flex items-center justify-between gap-2 h-12 px-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              ref={mobileNavTriggerRef}
              type="button"
              aria-label="Open navigation"
              aria-expanded={mobileNavOpen}
              onClick={() => {
                if (!demoMode) setSettingsExpanded(true);
                setMobileNavOpen(true);
              }}
              className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xl text-slate-300 hover:text-white hover:bg-slate-800 active:bg-slate-800 cursor-pointer shrink-0"
            >
              <PanelLeftOpen size={20} />
            </button>
            <div className="min-w-0 flex flex-col leading-tight">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 truncate">SpacePipe</span>
              <span className="text-sm font-bold text-white truncate">{activePageLabel}</span>
            </div>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={openQuickJump}
              aria-label="Quick Jump"
              className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xl text-slate-300 hover:text-white hover:bg-slate-800 active:bg-slate-800 cursor-pointer"
            >
              <Search size={18} />
            </button>
            <button
              type="button"
              onClick={() => setShowWelcome(true)}
              aria-label="Welcome & Setup Guide"
              className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xl text-indigo-300 hover:text-white hover:bg-slate-800 active:bg-slate-800 cursor-pointer"
            >
              <HelpCircle size={18} />
            </button>
          </div>
          </div>
        </header>
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <PanelErrorBoundary activePanel={activePanel}>
          <Suspense fallback={
            <div className="flex-1 flex flex-col items-center justify-center h-full p-12 bg-slate-950">
              <Loader2 className="w-8 h-8 text-indigo-400 animate-spin mb-3" />
              <span className="text-xs text-slate-400 font-medium tracking-wide">Loading workspace view...</span>
            </div>
          }>

        {activePanel === 'dashboard' && (
          <DashboardOverview
            config={config}
            githubUser={githubUser}
            onNavigate={panel => setActivePanel(panel as Panel)}
            onOpenTranscript={(id, seconds) => {
              setSelectedTranscriptId(id, seconds);
              setActivePanel('transcripts');
            }}
          />
        )}

        {activePanel === 'github' && (
          <GitHubConnect
            config={config}
            token={config.githubToken}
            user={githubUser}
            onTokenChange={token => {
              saveToken(token);
              updateConfig({ githubToken: token });
            }}
            onUserChange={user => {
              setGithubUser(user);
              if (user) updateConfig({ ownerName: user.login });
            }}
            onUpdateConfig={updateConfig}
            onNavigate={panel => setActivePanel(panel as Panel)}
          />
        )}

        {activePanel === 'config' && (
          <ConfigurationPanel
            githubUser={githubUser}
            onNavigate={(panel) => setActivePanel(panel as Panel)}
            onExportZip={handleExportZip}
            isExportingZip={isExportingZip}
          />
        )}
        {activePanel === 'features' && (
          <FeaturePanel
            config={config}
            onChange={updateConfig}
            onNavigate={panel => setActivePanel(panel as Panel)}
          />
        )}

        {activePanel.startsWith('file:') && activeFile && (
          <div className="flex-1 flex flex-col h-full overflow-hidden">
            <header className="px-6 py-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-bold text-white">{activeFile.name}</h2>
                <p className="text-xs text-slate-400 mt-0.5">{activeFile.path}</p>
              </div>
            </header>
            <div className="flex-1 p-4 md:p-6 overflow-hidden">
              <FileViewer file={activeFile} config={config} />
            </div>
          </div>
        )}

        {activePanel === 'rss-preview' && (
          <RSSPreview config={config} />
        )}

        {activePanel === 'run-history' && (
          <RunHistory config={config} onNavigate={panel => setActivePanel(panel as Panel)} />
        )}

        {(activePanel === 'submit-space' || activePanel === 'batch' || activePanel === 'live-queue') && (
          <div className="flex-1 min-h-0 flex flex-col">
            <div role="tablist" aria-label="Ingest" className="flex-shrink-0 flex items-center gap-1 px-3 sm:px-6 md:px-12 pt-2 md:pt-4 border-b border-slate-800/80 overflow-x-auto">
              {([
                ['submit-space', 'Submit a Space'],
                ['batch', 'Batch Submit'],
                ['live-queue', 'Queue'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  role="tab"
                  aria-selected={activePanel === id}
                  onClick={() => setActivePanel(id)}
                  className={`px-3.5 sm:px-4 py-2.5 md:py-2 min-h-[44px] md:min-h-0 whitespace-nowrap text-xs font-semibold rounded-t-lg border-b-2 -mb-px transition-colors cursor-pointer ${
                    activePanel === id
                      ? 'text-indigo-300 border-indigo-400'
                      : 'text-slate-400 border-transparent hover:text-slate-300'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              {activePanel === 'submit-space' ? (
                <SubmitSpacePanel
                  config={config}
                  githubUser={githubUser}
                  onViewRunHistory={() => setActivePanel('run-history')}
                  onDispatched={recordActiveOperationDispatch}
                  onNavigate={panel => setActivePanel(panel as Panel)}
                  onNavigateBatch={() => setActivePanel('batch')}
                  onNavigateVoiceProfiles={demoMode ? undefined : () => setActivePanel('voice-profiles')}
                  onUpdateWatchedHosts={hosts => updateConfig({ watchedHosts: hosts })}
                />
              ) : activePanel === 'batch' ? (
                <React.Suspense fallback={<div className="p-8 text-slate-400 text-sm">Loading Batch Submit…</div>}>
                  <BatchUrlEditor
                    config={config}
                    githubUser={githubUser}
                    onChange={updateConfig}
                    onNavigate={panel => setActivePanel(panel as Panel)}
                    onViewRunHistory={() => setActivePanel('run-history')}
                    onViewQueue={() => setActivePanel('live-queue')}
                  />
                </React.Suspense>
              ) : (
                <LiveQueuePanel config={config} />
              )}
            </div>
          </div>
        )}

        {activePanel === 'deploy' && (
          <DeployWizard
            config={config}
            githubUser={githubUser}
            onUpdateConfig={updateConfig}
            onNavigate={panel => setActivePanel(panel as Panel)}
          />
        )}

        {activePanel === 'library' && (
          <LibraryPanel
            config={config}
            onOpenTranscript={(id) => {
              setSelectedTranscriptId(id);
              setActivePanel('transcripts');
            }}
          />
        )}

        {(activePanel === 'transcripts' || preRenderTranscripts) && (
          <Activity mode={activePanel === 'transcripts' ? 'visible' : 'hidden'}>
            <TranscriptPanel
              config={config}
              initialReleaseId={transcriptSelection.id}
              initialStartSec={transcriptSelection.seconds}
              initialPartNumber={transcriptSelection.partNumber}
              initialAutoplay={transcriptSelection.autoplay}
              initialJumpNonce={transcriptSelection.nonce}
            />
          </Activity>
        )}

        {activePanel === 'clips' && (
          <ClipsPanel config={config} />
        )}

        {activePanel === 'montage' && (
          <MontageStudio config={config} />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'script-studio' && (
          <ScriptStudio onOpenMontage={() => setActivePanel('montage')} />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'logan' && (
          <LoganMentionsPanel
            config={config}
            onOpenTranscript={(id, seconds) => {
              setSelectedTranscriptId(id, seconds);
              setActivePanel('transcripts');
            }}
          />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'investigative-radar' && (
          <InvestigativeRadar
            config={config}
            onOpenTranscript={(id, seconds) => {
              setSelectedTranscriptId(id, seconds);
              setActivePanel('transcripts');
            }}
          />
        )}

        {!__PUBLIC_BUILD__ && !demoMode && activePanel === 'site-analytics' && (
          <SiteAnalyticsPanel />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'voice-profiles' && (
          <VoiceProfileLibrary
            config={config}
            onOpenTranscript={(id, seconds) => {
              setSelectedTranscriptId(id, seconds);
              setActivePanel('transcripts');
            }}
          />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'vox-studio' && (
          <VoxStudio config={config} />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'avatar-studio' && (
          <AvatarStudio config={config} />
        )}

        {!__PUBLIC_BUILD__ && activePanel === 'ai-copilot' && (
          <AICopilotPanel />
        )}
        </Suspense>
        </PanelErrorBoundary>
        </div>
      </main>
      {/* Mobile Thumb-Friendly Bottom Navigation Bar */}
      <nav
        aria-label="Primary mobile navigation"
        data-component="mobile-bottom-nav"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-slate-950/95 backdrop-blur-md border-t border-slate-800/90 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-5 h-16 px-1">
          {([
            { id: 'dashboard', label: 'Home', icon: LayoutDashboard, active: activePanel === 'dashboard' },
            { id: 'library', label: 'Library', icon: Library, active: activePanel === 'library' },
            { id: 'transcripts', label: 'Transcripts', icon: FileSearch, active: activePanel === 'transcripts' },
            { id: 'clips', label: 'Clips', icon: Flame, active: activePanel === 'clips' },
            {
              id: 'submit-space',
              label: demoMode ? 'Save' : 'Ingest',
              icon: PlusCircle,
              active: activePanel === 'submit-space' || activePanel === 'batch' || activePanel === 'live-queue',
            },
          ] as const).map(item => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActivePanel(item.id)}
                aria-current={item.active ? 'page' : undefined}
                className={`flex flex-col items-center justify-center gap-0.5 rounded-xl transition-colors cursor-pointer min-w-[44px] min-h-[44px] ${
                  item.active
                    ? 'text-indigo-400'
                    : 'text-slate-400 hover:text-slate-200 active:text-white'
                }`}
              >
                <span className={`px-3 py-1 rounded-full transition-colors ${item.active ? 'bg-indigo-500/20' : ''}`}>
                  <Icon size={18} />
                </span>
                <span className={`text-[10px] leading-tight pb-0.5 truncate max-w-full px-0.5 ${item.active ? 'font-bold text-indigo-300' : 'font-medium'}`}>
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
      <OverlayErrorBoundary name="PlayerBar">
        <PlayerBar />
      </OverlayErrorBoundary>
      {!__PUBLIC_BUILD__ && !demoMode && (
        <OverlayErrorBoundary name="MontageReelDrawer">
          <Suspense fallback={null}>
            <MontageReelDrawer isHidden={activePanel === 'montage'} />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      <OverlayErrorBoundary name="CopilotCommandPalette">
        <CopilotCommandPalette />
      </OverlayErrorBoundary>
      {!__PUBLIC_BUILD__ && !demoMode && (
        <OverlayErrorBoundary name="FloatingCopilotWidget">
          <Suspense fallback={null}>
            <FloatingCopilotWidget activeTab={activePanel} />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      <WelcomeSetupModal
        isOpen={showWelcome}
        config={config}
        githubUser={githubUser}
        onUpdateConfig={updateConfig}
        onNavigate={panel => setActivePanel(panel as Panel)}
        onOpenQuickJump={openQuickJump}
        onClose={handleCloseWelcome}
      />
      <CloudAuthModal
        isOpen={authModalOpen}
        configured={cloudAuthConfigured}
        error={cloudAuthError}
        onClearError={clearCloudAuthError}
        onClose={closeAuthModal}
        onEnableAdvancedGitHub={() => {
          setAdvancedGitHubEnabled(true);
          setSettingsExpanded(true);
          setActivePanel('github');
        }}
      />
      <LegalModal
        isOpen={legalModalState.open}
        initialTab={legalModalState.tab}
        onClose={() => setLegalModalState(prev => ({ ...prev, open: false }))}
      />
    </div>
    </CopilotProvider>
    </MontageProvider>
    </PlayerProvider>
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 minutes
      gcTime: 1000 * 60 * 30, // 30 minutes
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <ConfigProvider>
          <AuthProvider>
            <GlobalTooltipProvider>
              <AppContent />
            </GlobalTooltipProvider>
          </AuthProvider>
        </ConfigProvider>
      </DialogProvider>
    </QueryClientProvider>
  );
}
