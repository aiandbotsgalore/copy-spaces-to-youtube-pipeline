import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Search,
  Bot,
  Play,
  Layers,
  Sparkles,
  Scissors,
  Flame,
  Activity,
  FileText,
  Mic2,
  Settings,
  FolderGit2,
  History,
  X,
  CornerDownLeft,
  ChevronRight,
  Radio,
  FileSearch,
  LayoutDashboard,
  Library,
  PlusCircle,
  Scale,
  UserSearch,
  Video,
  Github,
  Rocket,
  Zap,
  Eye,
  Rss,
  Compass,
} from 'lucide-react';
import { useCopilot } from '../../contexts/CopilotContext';
import { useMontage } from '../../contexts/MontageContext';
import { usePlayerControls } from '../../contexts/PlayerContext';
import { useOptionalCloudAuth } from '../../contexts/AuthContext';
import { isPublicDemoMode, isPanelVisibleInCurrentMode } from '../../utils/demoMode';

interface PaletteItem {
  id: string;
  panelId?: string;
  localOnly?: boolean;
  title: string;
  subtitle?: string;
  category: 'Navigation' | 'Transport' | 'Copilot' | 'Pipeline' | 'Self-Host';
  icon: React.ReactNode;
  onSelect: () => void;
  keywords?: string[];
}

export const CopilotCommandPalette: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  const {
    sendMessage,
    activePanelNavHandler,
    contextPayload,
  } = useCopilot();

  const montage = useMontage();
  const player = usePlayerControls();
  const cloudAuth = useOptionalCloudAuth();
  const inputRef = useRef<HTMLInputElement>(null);
  const demoMode = useMemo(() => isPublicDemoMode(), []);

  // Global keydown listener for Ctrl+K / Cmd+K and custom sidebar Quick Jump event
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setIsOpen(prev => !prev);
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault();
        setIsOpen(false);
      }
    };
    const handleOpenEvent = () => setIsOpen(true);

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('spacepipe:open-command-palette', handleOpenEvent);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('spacepipe:open-command-palette', handleOpenEvent);
    };
  }, [isOpen]);

  // Focus input when opened
  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen]);

  const navigateTo = (panel: string) => {
    activePanelNavHandler?.(panel);
    setIsOpen(false);
  };

  const baseItems: PaletteItem[] = useMemo(() => {
    const items: PaletteItem[] = [
      {
        id: 'nav_welcome',
        title: 'Welcome & Setup Guide',
        subtitle: 'First-time tour, demo shortcuts, and 3-step GitHub setup checklist',
        category: 'Pipeline',
        icon: <Compass size={15} className="text-indigo-400" />,
        onSelect: () => {
          setIsOpen(false);
          window.dispatchEvent(new CustomEvent('spacepipe:open-welcome'));
        },
        keywords: ['welcome', 'setup', 'guide', 'start', 'help', 'onboarding', 'tour'],
      },
      {
        id: 'nav_dashboard',
        title: demoMode ? 'Home' : 'Command Center',
        subtitle: demoMode
          ? 'Save a Space, check active downloads, and jump into recent episodes'
          : 'Home dashboard, recent episodes, and quick Space submission',
        category: 'Navigation',
        icon: <LayoutDashboard size={15} className="text-indigo-300" />,
        onSelect: () => navigateTo('dashboard'),
        keywords: ['home', 'dashboard', 'command', 'center', 'overview'],
      },
      {
        id: 'nav_library',
        title: demoMode ? 'Library' : 'Episode Library',
        subtitle: 'Browse, play, and download all archived Twitter/X Spaces',
        category: 'Navigation',
        icon: <Library size={15} className="text-sky-400" />,
        onSelect: () => navigateTo('library'),
        keywords: ['library', 'episodes', 'audio', 'download', 'mp3', 'spaces'],
      },
      {
        id: 'nav_submit_space',
        title: demoMode ? 'Ingest & Auto-Watch' : 'Ingest / Submit a Space',
        subtitle: demoMode
          ? 'Paste X Space links, batch submit URLs, or auto-watch @usernames'
          : 'Download a new Twitter/X Space or submit a batch of URLs',
        category: demoMode ? 'Navigation' : 'Pipeline',
        icon: <PlusCircle size={15} className="text-emerald-400" />,
        onSelect: () => navigateTo('submit-space'),
        keywords: ['ingest', 'submit', 'upload', 'download', 'new', 'space', 'url', 'watch', 'auto-watch'],
      },
      ...(demoMode
        ? [
            {
              id: 'nav_rss_preview_primary',
              title: 'Podcast Feeds',
              subtitle: 'Copy podcast.xml, clips.xml, and podcast_archive.xml with live health checks',
              category: 'Navigation' as const,
              icon: <Rss size={15} className="text-sky-300" />,
              onSelect: () => navigateTo('rss-preview'),
              keywords: ['rss', 'podcast', 'youtube', 'spotify', 'apple', 'xml', 'feed', 'feeds'],
            },
          ]
        : []),
      ...(__PUBLIC_BUILD__
        ? []
        : [
            {
              id: 'nav_ai_copilot',
              panelId: 'ai-copilot',
              title: 'SpacePipe AI Copilot',
              subtitle: 'Executive Audio Producer & Pipeline Automation chat',
              category: 'Copilot' as const,
              icon: <Bot size={15} className="text-indigo-400" />,
              onSelect: () => navigateTo('ai-copilot'),
              keywords: ['copilot', 'ai', 'chat', 'assistant', 'prompt'],
            },
            {
              id: 'nav_investigative_radar',
              panelId: 'investigative-radar',
              title: 'Investigative Radar',
              subtitle: 'Cross-episode entity timeline, claims, and contradiction tracker',
              category: 'Navigation' as const,
              icon: <Scale size={15} className="text-amber-400" />,
              onSelect: () => navigateTo('investigative-radar'),
              keywords: ['radar', 'investigative', 'graphrag', 'timeline', 'contradictions'],
            },
            {
              id: 'nav_logan',
              panelId: 'logan',
              title: 'Logan Timeline',
              subtitle: 'Chronological archive of every mention of Logan across Spaces',
              category: 'Navigation' as const,
              icon: <UserSearch size={15} className="text-sky-300" />,
              onSelect: () => navigateTo('logan'),
              keywords: ['logan', 'mentions', 'timeline', 'chronological'],
            },
            {
              id: 'nav_vox_studio',
              panelId: 'vox-studio',
              title: 'Vox Studio',
              subtitle: 'Neural voice synthesis and pickup narration (VoxCPM-2)',
              category: 'Navigation' as const,
              icon: <Mic2 size={15} className="text-violet-400" />,
              onSelect: () => navigateTo('vox-studio'),
              keywords: ['vox', 'tts', 'voice', 'clone', 'narration', 'speech'],
            },
            {
              id: 'nav_avatar_studio',
              panelId: 'avatar-studio',
              title: 'Avatar Studio',
              subtitle: 'Talking-head video animation and neural lip-sync rendering',
              category: 'Navigation' as const,
              icon: <Video size={15} className="text-cyan-400" />,
              onSelect: () => navigateTo('avatar-studio'),
              keywords: ['avatar', 'video', 'liveportrait', 'lipsync', 'talking'],
            },
          ]),
      {
        id: 'nav_github',
        title: 'GitHub Connection',
        subtitle: demoMode
          ? 'Advanced: Connect GitHub for optional self-hosted archiving'
          : 'Connect your GitHub Personal Access Token for saving & deploying',
        category: demoMode ? 'Self-Host' : 'Pipeline',
        icon: <Github size={15} className="text-slate-200" />,
        onSelect: () => {
          if (demoMode) cloudAuth?.setAdvancedGitHubEnabled(true);
          navigateTo('github');
        },
        keywords: ['github', 'token', 'connect', 'auth', 'login', 'account', 'self-host'],
      },
      {
        id: 'nav_deploy',
        title: demoMode ? 'Deploy Wizard (Self-Host)' : 'Deploy to GitHub',
        subtitle: demoMode
          ? 'Advanced: Push generated GitHub Actions workflows to your own repo'
          : 'Push all generated SpacePipe workflows to your GitHub repository',
        category: demoMode ? 'Self-Host' : 'Pipeline',
        icon: <Rocket size={15} className="text-emerald-400" />,
        onSelect: () => {
          if (demoMode) cloudAuth?.setAdvancedGitHubEnabled(true);
          navigateTo('deploy');
        },
        keywords: ['deploy', 'wizard', 'push', 'install', 'setup', 'publish', 'self-host'],
      },
      {
        id: 'nav_features',
        title: demoMode ? 'Self-Host Features' : 'Feature Toggles',
        subtitle: demoMode
          ? 'Advanced: Customize optional GitHub Actions workflow steps'
          : 'Enable or disable auto-transcription, alerts, and scheduled checks',
        category: demoMode ? 'Self-Host' : 'Pipeline',
        icon: <Zap size={15} className="text-indigo-400" />,
        onSelect: () => navigateTo('features'),
        keywords: ['features', 'toggles', 'transcription', 'webhooks', 'monitoring', 'self-host'],
      },
      ...(!demoMode
        ? [
            {
              id: 'nav_rss_preview',
              title: 'RSS Feed Preview',
              subtitle: 'Preview YouTube Podcasts-compatible RSS XML feeds',
              category: 'Pipeline' as const,
              icon: <Eye size={15} className="text-sky-300" />,
              onSelect: () => navigateTo('rss-preview'),
              keywords: ['rss', 'podcast', 'youtube', 'xml', 'feed'],
            },
          ]
        : []),
      {
        id: 'nav_montage',
        panelId: 'montage',
        title: 'Montage Studio',
        subtitle: 'Multi-clip narrative sequencing, trimming, and broadcast loudness',
        category: 'Navigation',
        icon: <Layers size={15} className="text-pink-400" />,
        onSelect: () => navigateTo('montage'),
        keywords: ['montage', 'reel', 'sequence', 'audio', 'timeline'],
      },
      {
        id: 'nav_transcripts',
        title: 'Transcripts & Diarization',
        subtitle: 'Diarized speaker turns with synchronized waveform audio playback',
        category: 'Navigation',
        icon: <FileSearch size={15} className="text-blue-400" />,
        onSelect: () => navigateTo('transcripts'),
        keywords: ['transcripts', 'turns', 'speakers', 'whisper', 'diarization'],
      },
      {
        id: 'nav_clips',
        title: 'Best Clips Catalog',
        subtitle: 'Extracted viral soundbites, quotes, and severity ratings',
        category: 'Navigation',
        icon: <Flame size={15} className="text-amber-400" />,
        onSelect: () => navigateTo('clips'),
        keywords: ['clips', 'catalog', 'viral', 'quotes', 'soundbites'],
      },
      ...(__PUBLIC_BUILD__
        ? []
        : [
            {
              id: 'nav_script_studio',
              panelId: 'script-studio',
              title: 'Script Studio',
              subtitle: 'Multi-agent script writing, scene distillation, and polish',
              category: 'Navigation' as const,
              icon: <FileText size={15} className="text-cyan-400" />,
              onSelect: () => navigateTo('script-studio'),
              keywords: ['script', 'studio', 'writer', 'agent', 'scenes'],
            },
            {
              id: 'nav_voice_profiles',
              panelId: 'voice-profiles',
              title: 'Voice Profiles Library',
              subtitle: 'Recurring speaker registry and vocal signature models',
              category: 'Navigation' as const,
              icon: <Mic2 size={15} className="text-purple-400" />,
              onSelect: () => navigateTo('voice-profiles'),
              keywords: ['voice', 'profiles', 'speakers', 'registry'],
            },
          ]),
      {
        id: 'nav_live_queue',
        title: 'Live Ingest Queue',
        subtitle: 'Spaces pending download and transcription by GitHub Actions runner',
        category: 'Pipeline',
        icon: <Radio size={15} className="text-emerald-400" />,
        onSelect: () => navigateTo('live-queue'),
        keywords: ['queue', 'batch', 'priority', 'ingest', 'live'],
      },
      {
        id: 'nav_run_history',
        title: demoMode ? (cloudAuth?.cloudUser ? 'Download Activity' : 'Run History') : 'Workflow Run History',
        subtitle: demoMode
          ? 'Track recent downloads, transcription jobs, and watcher scans'
          : 'Live status and logs for GitHub Actions runners',
        category: demoMode ? 'Self-Host' : 'Pipeline',
        icon: <History size={15} className="text-violet-400" />,
        onSelect: () => navigateTo('run-history'),
        keywords: ['runs', 'actions', 'github', 'history', 'logs', 'activity', 'downloads'],
      },
      {
        id: 'nav_config',
        title: demoMode ? 'Account & Settings' : 'Pipeline Configuration',
        subtitle: demoMode
          ? 'Cloud account, custom feed slug, or optional GitHub self-hosting'
          : 'Repository targets, cron schedule, and webhook notifications',
        category: demoMode ? 'Self-Host' : 'Pipeline',
        icon: <Settings size={15} className="text-slate-400" />,
        onSelect: () => navigateTo('config'),
        keywords: ['config', 'settings', 'account', 'slug', 'self-host', 'cron', 'webhooks', 'discord'],
      },
      {
        id: 'transport_audition',
        localOnly: true,
        title: montage.isAuditioning ? 'Stop Auditioning Montage' : 'Audition Active Montage Reel',
        subtitle: `${montage.clips.length} clips queued (${montage.clips.reduce((a, c) => a + (c.endSec - c.startSec), 0).toFixed(1)}s)`,
        category: 'Transport',
        icon: <Play size={15} className="text-emerald-400 fill-current" />,
        onSelect: () => {
          if (montage.isAuditioning) {
            montage.stopAudition();
          } else {
            montage.startAudition();
          }
          setIsOpen(false);
        },
        keywords: ['audition', 'play', 'montage', 'reel', 'listen'],
      },
      {
        id: 'transport_play_pause',
        title: player.isPlaying ? 'Pause Audio Player' : 'Play Audio Player',
        subtitle: player.current?.title || 'No active track loaded',
        category: 'Transport',
        icon: <Play size={15} className="text-cyan-400" />,
        onSelect: () => {
          player.togglePlay();
          setIsOpen(false);
        },
        keywords: ['play', 'pause', 'audio', 'player', 'toggle'],
      },
    ];
    return items.filter(item => {
      if (demoMode && item.localOnly) return false;
      if (item.panelId && !isPanelVisibleInCurrentMode(item.panelId, demoMode)) return false;
      return true;
    });
  }, [montage, player, cloudAuth, activePanelNavHandler, demoMode]);

  const filteredItems: PaletteItem[] = useMemo(() => {
    const q = query.trim().toLowerCase();
    const results: PaletteItem[] = [];

    // If query exists, add dynamic "Ask Copilot" action at the top (local studio only)
    if (q && !demoMode) {
      results.push({
        id: 'copilot_dynamic_prompt',
        title: `Ask Copilot: "${query}"`,
        subtitle: 'Send prompt directly to SpacePipe Executive Audio Producer',
        category: 'Copilot',
        icon: <Sparkles size={15} className="text-amber-400" />,
        onSelect: () => {
          sendMessage(query);
          navigateTo('ai-copilot');
        },
      });
    }

    if (!q) return baseItems;

    const matches = baseItems.filter(item => {
      const matchTitle = item.title.toLowerCase().includes(q);
      const matchSub = item.subtitle?.toLowerCase().includes(q) || false;
      const matchKey = item.keywords?.some(k => k.toLowerCase().includes(q)) || false;
      return matchTitle || matchSub || matchKey;
    });

    return [...results, ...matches];
  }, [query, baseItems, sendMessage, demoMode]);

  // Adjust selectedIndex boundary
  useEffect(() => {
    if (selectedIndex >= filteredItems.length) {
      setSelectedIndex(Math.max(0, filteredItems.length - 1));
    }
  }, [filteredItems.length, selectedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(prev => (prev + 1) % Math.max(1, filteredItems.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(prev => (prev - 1 + filteredItems.length) % Math.max(1, filteredItems.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (filteredItems[selectedIndex]) {
        filteredItems[selectedIndex].onSelect();
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-20 p-4 bg-slate-950/80 backdrop-blur-md transition-all">
      <div
        className="w-full max-w-2xl bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl shadow-indigo-950/50 flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
        onKeyDown={handleKeyDown}
      >
        {/* Input Bar */}
        <div className="p-3.5 border-b border-slate-800 flex items-center gap-3 bg-slate-950/60">
          <Search size={18} className="text-slate-400 flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder={demoMode ? "Jump to any page or setting (e.g. 'Transcripts', 'Podcast Feeds', 'Library')..." : "Type a command or ask Copilot (e.g. 'Hunt soundbites', 'Montage', 'Diagnose')..."}
            className="flex-1 bg-transparent text-sm text-white placeholder-slate-500 focus:outline-none"
          />
          <button
            onClick={() => setIsOpen(false)}
            className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        {/* Results List */}
        <div className="max-h-96 overflow-y-auto p-2 space-y-1">
          {filteredItems.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No matching commands found.
            </div>
          ) : (
            filteredItems.map((item, idx) => {
              const isSelected = idx === selectedIndex;
              return (
                <div
                  key={item.id}
                  onClick={() => item.onSelect()}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`px-3 py-2.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-indigo-600/20 text-white border border-indigo-500/30'
                      : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="p-1.5 rounded-lg bg-slate-800/80 border border-slate-700/50 flex-shrink-0">
                      {item.icon}
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{item.title}</p>
                      {item.subtitle && (
                        <p className="text-[11px] text-slate-400 truncate mt-0.5">{item.subtitle}</p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-800 text-slate-400 border border-slate-700/60">
                      {item.category}
                    </span>
                    {isSelected && (
                      <CornerDownLeft size={12} className="text-indigo-400 opacity-80" />
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer shortcuts */}
        <div className="px-4 py-2 border-t border-slate-800/80 bg-slate-950/80 flex items-center justify-between text-[11px] text-slate-500">
          <div className="flex items-center gap-3">
            <span><kbd className="px-1.5 py-0.5 bg-slate-800 rounded text-[10px] text-slate-400">↑↓</kbd> Navigate</span>
            <span><kbd className="px-1.5 py-0.5 bg-slate-800 rounded text-[10px] text-slate-400">↵</kbd> Select</span>
            <span><kbd className="px-1.5 py-0.5 bg-slate-800 rounded text-[10px] text-slate-400">Esc</kbd> Close</span>
          </div>
          <span className="text-indigo-400 font-medium">Ctrl+K / ⌘K</span>
        </div>
      </div>
    </div>
  );
};
