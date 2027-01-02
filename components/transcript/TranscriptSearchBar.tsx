import React, { useState } from 'react';
import {
  Search, SlidersHorizontal, AlertCircle, X, Loader, Globe, FileText,
  Layers, Radio, Users, ShieldAlert, Headphones, Tag, User, AtSign,
  ChevronDown, ChevronUp, ArrowUpDown, Crosshair, Scale, AlertTriangle, Network, Shield, ListFilter
} from 'lucide-react';
import { Release } from '../../types';
import type { GlobalSearchSortMode } from '../../utils/globalSearchSort';
import {
  THEMATIC_CATEGORIES,
  MENTION_TARGETS,
  type ThematicCategory,
  type MentionTarget,
} from '../../utils/transcriptData';
import {
  SearchEngineMode,
  SearchIndexEpisode,
  EpisodeSummary,
} from './useTranscriptSession';
import { isPublicDemoMode } from '../../utils/demoMode';
import { formatHostLabel } from '../../utils/speakerDirectory';

export { THEMATIC_CATEGORIES, MENTION_TARGETS };
export type { ThematicCategory, MentionTarget };

export interface ArchiveHostSummary {
  handle: string;
  episodeCount: number;
  indexedCount: number;
}

export interface TranscriptSearchBarProps {
  search: string;
  setSearch: (val: string) => void;
  searchScope: 'current' | 'all';
  setSearchScope: (scope: 'current' | 'all') => void;
  loadGlobalIndex: () => void;
  selectedRelease: Release | null | undefined;
  summaryIndex: EpisodeSummary[] | null;
  globalIndex: SearchIndexEpisode[] | null;
  totalGlobalSegments: number;
  globalIndexLoading: boolean;
  isGlobalFilteringActive: boolean;
  matchCount: number;
  episodeMatchCount: number;
  serverSearching: boolean;
  workerSearching: boolean;
  searchEngineMode: SearchEngineMode;
  setSearchEngineMode: (mode: SearchEngineMode) => void;
  searchFallbackNotice: string | null;
  setSearchFallbackNotice: (notice: string | null) => void;
  selectedGlobalHost: string;
  setSelectedGlobalHost: (host: string) => void;
  allArchiveHosts: ArchiveHostSummary[];
  filteredGlobalEpisodes: Array<{ release_tag: string; title?: string }>;
  selectedGlobalTag: string;
  setSelectedGlobalTag: (tag: string) => void;
  selectedGlobalSpeaker: string;
  setSelectedGlobalSpeaker: (speaker: string) => void;
  allArchiveSpeakers: Array<{ name: string; episodeCount: number; count: number }>;
  selectedMentionTarget: string;
  setSelectedMentionTarget: (target: string) => void;
  selectedCategory: string;
  setSelectedCategory: (cat: string) => void;
  selectedSpeakerEpisodeCount: number;
  speakerZipLoading: boolean;
  audioZipLoading: boolean;
  handleDownloadSpeakerZip: (speaker: string) => void;
  handleDownloadSpeakerAudioZip: (speaker: string) => void;
  onClearAllFilters: () => void;
  resultSort?: GlobalSearchSortMode;
  setResultSort?: (mode: GlobalSearchSortMode) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  isCloudUser?: boolean;
}

function getThemeIcon(categoryId: string) {
  if (__PUBLIC_BUILD__) {
    switch (categoryId) {
      case 'ARCHITECTURE':
        return <SlidersHorizontal size={12} />;
      case 'AI_AUDIO':
        return <Headphones size={12} />;
      case 'CREATOR_OPS':
        return <Radio size={12} />;
      default:
        return <ListFilter size={12} />;
    }
  }
  switch (categoryId) {
    case 'DOXXING':
      return <Crosshair size={12} />;
    case 'LEGAL':
      return <Scale size={12} />;
    case 'AUTHORITIES':
      return <ShieldAlert size={12} />;
    case 'SEXUAL_AI':
      return <AlertTriangle size={12} />;
    case 'HAREM_CULT':
      return <Network size={12} />;
    case 'MILITARY_CIA':
      return <Shield size={12} />;
    default:
      return <ListFilter size={12} />;
  }
}

export const TranscriptSearchBar: React.FC<TranscriptSearchBarProps> = ({
  search,
  setSearch,
  searchScope,
  setSearchScope,
  loadGlobalIndex,
  selectedRelease,
  summaryIndex,
  globalIndex,
  totalGlobalSegments,
  globalIndexLoading,
  isGlobalFilteringActive,
  matchCount,
  episodeMatchCount,
  serverSearching,
  workerSearching,
  searchEngineMode,
  setSearchEngineMode,
  searchFallbackNotice,
  setSearchFallbackNotice,
  selectedGlobalHost,
  setSelectedGlobalHost,
  allArchiveHosts,
  filteredGlobalEpisodes,
  selectedGlobalTag,
  setSelectedGlobalTag,
  selectedGlobalSpeaker,
  setSelectedGlobalSpeaker,
  allArchiveSpeakers,
  selectedMentionTarget,
  setSelectedMentionTarget,
  selectedCategory,
  setSelectedCategory,
  selectedSpeakerEpisodeCount,
  speakerZipLoading,
  audioZipLoading,
  handleDownloadSpeakerZip,
  handleDownloadSpeakerAudioZip,
  onClearAllFilters,
  resultSort = 'relevance',
  setResultSort,
  collapsed = false,
  onToggleCollapse,
  isCloudUser = false,
}) => {
  const [themesExpanded, setThemesExpanded] = useState(false);
  const demoMode = isPublicDemoMode();

  const totalIndexedEpisodes = summaryIndex?.length || globalIndex?.length || 0;
  const activeFilterCount =
    (selectedGlobalHost !== 'ALL' ? 1 : 0) +
    (selectedGlobalSpeaker !== 'ALL' ? 1 : 0) +
    (selectedGlobalTag !== 'ALL' ? 1 : 0) +
    (selectedMentionTarget !== 'ALL' ? 1 : 0) +
    (selectedCategory !== 'ALL' ? 1 : 0);

  const activeCategoryObj = selectedCategory !== 'ALL'
    ? THEMATIC_CATEGORIES.find(c => c.id === selectedCategory)
    : null;

  if (collapsed) {
    return (
      <div
        data-testid="global-search-bar-collapsed"
        className="hidden sm:flex px-4 py-2 md:px-6 bg-slate-900/95 border-b border-slate-800/80 items-center justify-between gap-2 flex-shrink-0"
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/90 hover:bg-slate-800 border border-slate-800 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          aria-expanded={false}
          title="Expand search and filter controls"
        >
          <Search size={13} aria-hidden="true" className="text-indigo-400 flex-shrink-0" />
          <span className="text-xs text-white font-medium truncate">
            {search.trim() ? `"${search.trim()}"` : `All Transcripts (${totalIndexedEpisodes})`}
          </span>
          {isGlobalFilteringActive && !globalIndexLoading && (
            <span className="text-[11px] text-amber-300 font-medium flex-shrink-0">
              · {matchCount.toLocaleString()} match{matchCount !== 1 ? 'es' : ''}
            </span>
          )}
          {activeFilterCount > 0 && (
            <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10.5px] font-medium flex-shrink-0">
              {activeFilterCount} filter{activeFilterCount !== 1 ? 's' : ''}
            </span>
          )}
        </button>
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-expanded={false}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-200 hover:text-white text-xs font-semibold transition-colors cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            title="Show search & filter bar"
          >
            <span>Show bar</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="global-search-bar-expanded"
      className="px-3 py-2.5 sm:px-4 md:px-6 sm:py-3 bg-slate-900/95 border-b border-slate-800/80 space-y-2 sm:space-y-2.5 flex-shrink-0"
    >
      {/* Row 1: Scope Switcher & Live Status */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div className="inline-flex items-center bg-slate-950 p-0.5 rounded-lg border border-slate-800 max-w-full">
            <button
              type="button"
              aria-pressed={searchScope === 'all'}
              onClick={() => { setSearchScope('all'); loadGlobalIndex(); }}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                searchScope === 'all'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Globe size={13} aria-hidden="true" />
              <span>All Transcripts</span>
              <span className="px-1.5 py-0.5 bg-white/15 rounded-full text-[11px] font-medium">
                {totalIndexedEpisodes}
              </span>
            </button>
            {selectedRelease && (
              <button
                type="button"
                aria-pressed={searchScope === 'current'}
                onClick={() => setSearchScope('current')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md text-xs font-medium transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                  searchScope === 'current'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <FileText size={13} aria-hidden="true" className="flex-shrink-0" />
                <span className="truncate max-w-[130px] sm:max-w-[180px]">{selectedRelease.name || selectedRelease.tag_name}</span>
              </button>
            )}
          </div>

          <div className="hidden sm:flex items-center gap-1.5 text-xs text-slate-400">
            <Layers size={12} aria-hidden="true" className="text-indigo-400" />
            <span className="font-medium text-slate-200">
              {totalGlobalSegments > 0 ? totalGlobalSegments.toLocaleString() : '—'}
            </span>
            <span>turns</span>
          </div>
        </div>

        {/* Right status + Hide bar button */}
        <div className="flex items-center gap-2 ml-auto">
          {globalIndexLoading && (
            <span role="status" className="flex items-center gap-1.5 text-xs text-indigo-400 font-medium">
              <Loader size={12} aria-hidden="true" className="animate-spin" /> Loading index…
            </span>
          )}
          {isGlobalFilteringActive && !globalIndexLoading && (
            <span role="status" className="text-xs text-amber-300 font-medium px-2 py-1 bg-amber-500/10 border border-amber-500/30 rounded-lg inline-flex items-center gap-1.5">
              <span>
                {matchCount.toLocaleString()} match{matchCount !== 1 ? 'es' : ''}
                {episodeMatchCount > 0 && ` in ${episodeMatchCount} space${episodeMatchCount !== 1 ? 's' : ''}`}
              </span>
              {serverSearching && (
                <Loader size={11} aria-hidden="true" className="animate-spin text-indigo-400" />
              )}
            </span>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-expanded={true}
              className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1 min-h-[30px] rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Hide search & filter bar to see more results"
            >
              <span>Hide bar</span>
              <ChevronUp size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Fallback Notice Banner */}
      {searchFallbackNotice && (
        <div
          role="alert"
          aria-live="polite"
          className="flex items-center justify-between px-3 py-2 bg-amber-500/10 border border-amber-500/30 rounded-lg text-xs text-amber-200 gap-2"
        >
          <span className="flex items-center gap-2 min-w-0">
            <AlertCircle size={13} aria-hidden="true" className="text-amber-400 flex-shrink-0" />
            <span>{searchFallbackNotice}</span>
          </span>
          <button
            type="button"
            onClick={() => setSearchFallbackNotice(null)}
            className="inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-amber-400 hover:text-white p-1.5 sm:p-0.5 rounded cursor-pointer flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            aria-label="Dismiss notice"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Row 2: Primary Search Input + Retrieval Mode + Sort */}
      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search size={15} aria-hidden="true" className="absolute left-3.5 top-1/2 -translate-y-1/2 text-indigo-400 pointer-events-none" />
          <input
            type="text"
            autoFocus
            aria-label="Search all transcripts"
            placeholder={
              isCloudUser
                ? `Search across ${totalIndexedEpisodes || 'your'} Space transcripts (e.g. speaker:Host, "exact phrase", -word)…`
                : __PUBLIC_BUILD__
                  ? `Search across ${totalIndexedEpisodes || 'all'} transcripts (e.g. Whisper, speaker:Maya, "exact phrase")…`
                  : `Search across ${totalIndexedEpisodes || 'all'} transcripts (e.g. aliens, speaker:Angela, "exact phrase")…`
            }
            value={search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && typeof window !== 'undefined' && window.innerWidth < 640) {
                e.currentTarget.blur();
              }
            }}
            className="w-full pl-10 pr-24 py-2 bg-slate-950 border border-slate-700/80 focus:border-indigo-500 rounded-lg text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 transition-colors"
          />
          {(workerSearching || serverSearching) && (
            <div className="absolute right-8 top-1/2 -translate-y-1/2 flex items-center gap-1 px-1.5 py-0.5 bg-indigo-950/90 border border-indigo-500/40 rounded text-[11px] text-indigo-300 font-mono pointer-events-none">
              <Loader size={10} aria-hidden="true" className="animate-spin text-indigo-400" />
              <span>{serverSearching ? 'rerank' : 'search'}</span>
            </div>
          )}
          {search && !workerSearching && !serverSearching && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 text-slate-400 hover:text-white p-1.5 sm:p-1 rounded hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Clear search"
              aria-label="Clear search"
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        {/* Search Engine Retrieval Mode (hidden in Cloud mode where search runs exact/boolean matching) */}
        {!isCloudUser && (
          <div
            className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 hover:border-slate-700 focus-within:border-indigo-500 focus-within:ring-1 focus-within:ring-indigo-500/30 rounded-lg px-2.5 py-2 min-h-[38px] sm:min-h-0 transition-colors"
            title="Search retrieval algorithm"
          >
            <SlidersHorizontal size={13} aria-hidden="true" className={searchEngineMode === 'rerank' ? 'text-amber-400' : 'text-slate-400'} />
            <select
              aria-label="Search mode"
              value={searchEngineMode}
              onChange={e => setSearchEngineMode(e.target.value as SearchEngineMode)}
              className="bg-transparent text-xs text-slate-300 focus:outline-none cursor-pointer"
            >
              <option value="hybrid" className="bg-slate-900 text-white">Hybrid Search</option>
              <option value="rerank" className="bg-slate-900 text-white">Deep Rerank</option>
              <option value="lexical" className="bg-slate-900 text-white">Keyword Only</option>
              <option value="vector" className="bg-slate-900 text-white">Semantic Only</option>
            </select>
          </div>
        )}

        {/* Result Sort by Original Episode Air Date */}
        {setResultSort && (
          <div
            className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 min-h-[38px] sm:min-h-0 border focus-within:ring-1 focus-within:ring-indigo-500/30 transition-colors ${
              resultSort !== 'relevance'
                ? 'bg-indigo-950/60 border-indigo-500/60 focus-within:border-indigo-400 text-white'
                : 'bg-slate-950 border-slate-800 hover:border-slate-700 focus-within:border-indigo-500 text-slate-300'
            }`}
            title="Sort search results by relevance or original episode air date"
          >
            <ArrowUpDown size={13} aria-hidden="true" className={resultSort !== 'relevance' ? 'text-indigo-300' : 'text-slate-400'} />
            <select
              aria-label="Sort search results"
              value={resultSort}
              onChange={e => setResultSort(e.target.value as GlobalSearchSortMode)}
              className="bg-transparent text-xs focus:outline-none cursor-pointer"
            >
              <option value="relevance" className="bg-slate-900 text-white">Sort: Relevance</option>
              <option value="air-date-desc" className="bg-slate-900 text-white">Air Date: Newest</option>
              <option value="air-date-asc" className="bg-slate-900 text-white">Air Date: Oldest</option>
            </select>
          </div>
        )}
      </div>

      {/* Row 3: Unified Filter Rail (2-column compact grid on mobile, flex-wrap on desktop) */}
      <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-1.5 sm:gap-2">
        {/* Host Filter */}
        <div
          className={`flex items-center gap-1.5 min-w-0 rounded-lg px-2.5 py-2 sm:py-1.5 min-h-[38px] sm:min-h-0 border focus-within:ring-1 focus-within:ring-indigo-500/30 transition-colors ${
            selectedGlobalHost !== 'ALL'
              ? 'bg-indigo-950/60 border-indigo-500/60 focus-within:border-indigo-400 text-white'
              : 'bg-slate-950 border-slate-800 hover:border-slate-700 focus-within:border-indigo-500 text-slate-300'
          }`}
        >
          <User size={12} aria-hidden="true" className={selectedGlobalHost !== 'ALL' ? 'text-indigo-300 flex-shrink-0' : 'text-indigo-400 flex-shrink-0'} />
          <select
            aria-label="Filter by Space host"
            value={selectedGlobalHost}
            onChange={e => {
              setSelectedGlobalHost(e.target.value);
              if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
            }}
            className="w-full min-w-0 sm:w-auto bg-transparent text-xs focus:outline-none cursor-pointer sm:max-w-[175px] truncate"
            title="Filter by who hosted the Space"
          >
            <option value="ALL" className="bg-slate-900 text-white">
              All Hosts ({allArchiveHosts.length})
            </option>
            {allArchiveHosts.map(h => (
              <option key={h.handle} value={h.handle} className="bg-slate-900 text-white">
                {formatHostLabel(h.handle)} ({h.indexedCount} {h.indexedCount === 1 ? 'space' : 'spaces'})
              </option>
            ))}
          </select>
        </div>

        {/* Speaker Filter */}
        <div
          className={`flex items-center gap-1.5 min-w-0 rounded-lg px-2.5 py-2 sm:py-1.5 min-h-[38px] sm:min-h-0 border focus-within:ring-1 focus-within:ring-emerald-500/30 transition-colors ${
            selectedGlobalSpeaker !== 'ALL'
              ? 'bg-emerald-950/50 border-emerald-500/60 focus-within:border-emerald-400 text-white'
              : 'bg-slate-950 border-slate-800 hover:border-slate-700 focus-within:border-emerald-500 text-slate-300'
          }`}
        >
          <Users size={12} aria-hidden="true" className="text-emerald-400 flex-shrink-0" />
          <select
            aria-label="Filter by speaker"
            value={selectedGlobalSpeaker}
            onChange={e => {
              setSelectedGlobalSpeaker(e.target.value);
              if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
            }}
            className="w-full min-w-0 sm:w-auto bg-transparent text-xs focus:outline-none cursor-pointer sm:max-w-[175px] truncate"
            title="Filter by speaker across episodes"
          >
            <option value="ALL" className="bg-slate-900 text-white">
              All Speakers {allArchiveSpeakers.length > 0 ? `(${allArchiveSpeakers.length})` : ''}
            </option>
            {allArchiveSpeakers.map(spk => (
              <option key={spk.name} value={spk.name} className="bg-slate-900 text-white">
                {spk.name} ({spk.episodeCount} {spk.episodeCount === 1 ? 'space' : 'spaces'})
              </option>
            ))}
          </select>
        </div>

        {/* Episode Filter (cascades with selected Host) */}
        {filteredGlobalEpisodes.length > 0 && (
          <div
            className={`flex items-center gap-1.5 min-w-0 rounded-lg px-2.5 py-2 sm:py-1.5 min-h-[38px] sm:min-h-0 border focus-within:ring-1 focus-within:ring-indigo-500/30 transition-colors ${
              selectedGlobalTag !== 'ALL'
                ? 'bg-indigo-950/60 border-indigo-500/60 focus-within:border-indigo-400 text-white'
                : 'bg-slate-950 border-slate-800 hover:border-slate-700 focus-within:border-indigo-500 text-slate-300'
            }`}
          >
            <Radio size={12} aria-hidden="true" className="text-indigo-400 flex-shrink-0" />
            <select
              aria-label="Filter by episode"
              value={selectedGlobalTag}
              onChange={e => setSelectedGlobalTag(e.target.value)}
              className="w-full min-w-0 sm:w-auto bg-transparent text-xs focus:outline-none cursor-pointer sm:max-w-[180px] truncate"
              title="Filter by specific Space"
            >
              <option value="ALL" className="bg-slate-900 text-white">
                {selectedGlobalHost !== 'ALL'
                  ? `Host Spaces (${filteredGlobalEpisodes.length})`
                  : `All Episodes (${filteredGlobalEpisodes.length})`}
              </option>
              {filteredGlobalEpisodes.map(ep => (
                <option key={ep.release_tag} value={ep.release_tag} className="bg-slate-900 text-white">
                  {ep.title || ep.release_tag}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Mentions Filter (Local Studio Only) */}
        {!__PUBLIC_BUILD__ && !demoMode && (
          <div
            className={`flex items-center gap-1.5 min-w-0 rounded-lg px-2.5 py-1.5 border transition-colors ${
              selectedMentionTarget !== 'ALL'
                ? 'bg-amber-950/50 border-amber-500/60 text-amber-200'
                : 'bg-slate-950 border-slate-800 hover:border-slate-700 text-slate-300'
            }`}
          >
            <AtSign size={12} className="text-amber-400 flex-shrink-0" />
            <select
              aria-label="Filter by mentioned person or subject"
              value={selectedMentionTarget}
              onChange={e => {
                setSelectedMentionTarget(e.target.value);
                if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
              }}
              className="w-full min-w-0 sm:w-auto bg-transparent text-xs focus:outline-none cursor-pointer sm:max-w-[165px] truncate"
              title="Filter turns mentioning a specific person or topic"
            >
              {MENTION_TARGETS.map(m => (
                <option key={m.id} value={m.id} className="bg-slate-900 text-white">
                  {m.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Collapsible Dossier Themes Toggle (Local Studio Only) */}
        {!__PUBLIC_BUILD__ && !demoMode && (
          <button
            type="button"
            onClick={() => setThemesExpanded(prev => !prev)}
            aria-expanded={themesExpanded}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
              selectedCategory !== 'ALL'
                ? 'bg-indigo-600/25 border-indigo-500/70 text-indigo-200'
                : themesExpanded
                ? 'bg-slate-800 border-slate-700 text-white'
                : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700 hover:text-white'
            }`}
            title="Filter by investigative dossier themes"
          >
            <Tag size={12} className="text-indigo-400" />
            <span>{activeCategoryObj ? activeCategoryObj.name : 'Themes'}</span>
            <ChevronDown size={12} className={`text-slate-400 transition-transform duration-150 ${themesExpanded ? 'rotate-180' : ''}`} />
          </button>
        )}

        {/* Contextual Speaker ZIP Actions (Local/GitHub archive mode only) */}
        {!isCloudUser && selectedGlobalSpeaker !== 'ALL' && (
          <div className="flex items-center gap-1.5 ml-auto">
            <button
              type="button"
              onClick={() => handleDownloadSpeakerZip(selectedGlobalSpeaker)}
              disabled={speakerZipLoading}
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
              title={`Download all transcripts featuring ${selectedGlobalSpeaker} as a ZIP`}
            >
              <FileText size={12} className="text-emerald-400" />
              <span>{speakerZipLoading ? 'Zipping…' : `Transcripts (${selectedSpeakerEpisodeCount})`}</span>
            </button>
            {!__PUBLIC_BUILD__ && !demoMode && selectedGlobalSpeaker.toLowerCase() === 'angela' && (
              <button
                type="button"
                onClick={() => handleDownloadSpeakerAudioZip('Angela')}
                disabled={audioZipLoading}
                className="flex items-center gap-1.5 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
                title="Download all 47 master audio clips of Angela (.zip)"
              >
                <Headphones size={12} />
                <span>{audioZipLoading ? 'Downloading…' : 'Audio Clips (47)'}</span>
              </button>
            )}
          </div>
        )}

        {/* Single Clear Filters button */}
        {activeFilterCount > 0 && (
          <button
            type="button"
            onClick={onClearAllFilters}
            className={`flex items-center gap-1 px-2.5 py-2 sm:px-2 sm:py-1.5 min-h-[36px] sm:min-h-0 text-xs text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              selectedGlobalSpeaker === 'ALL' ? 'ml-auto' : ''
            }`}
            title="Clear all active search filters"
          >
            <X size={12} aria-hidden="true" />
            <span>Clear ({activeFilterCount})</span>
          </button>
        )}
      </div>

      {/* Expandable Dossier Themes Drawer (only shown when expanded or toggled) */}
      {!demoMode && themesExpanded && (
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-800/70">
          {THEMATIC_CATEGORIES.map(cat => {
            const isSelected = selectedCategory === cat.id;
            return (
              <button
                type="button"
                key={cat.id}
                onClick={() => {
                  setSelectedCategory(isSelected ? 'ALL' : cat.id);
                  if (!globalIndex && !globalIndexLoading) loadGlobalIndex();
                }}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer border ${
                  isSelected
                    ? 'bg-indigo-600 border-indigo-400 text-white'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700 hover:text-white'
                }`}
                title={cat.description}
              >
                <span className={isSelected ? 'text-white' : 'text-indigo-400'}>{getThemeIcon(cat.id)}</span>
                <span>{cat.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
