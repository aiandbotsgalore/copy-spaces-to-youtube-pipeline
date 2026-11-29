import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Flame,
  Play,
  Pause,
  Download,
  Copy,
  Check,
  Search,
  Volume2,
  VolumeX,
  Sparkles,
  Film,
  Clock,
  User,
  RefreshCw,
  Radio,
  ArrowUpDown,
  RotateCcw,
  RotateCw,
  Gauge,
  LayoutGrid,
  LayoutList,
  Layers,
  ChevronDown,
  ChevronRight,
  SkipForward,
  SkipBack,
  SlidersHorizontal,
  Star,
  Repeat,
  X,
  Share2,
  Video,
  Upload,
  Camera,
  Image as ImageIcon,
  ExternalLink
} from 'lucide-react';
import { writeRepositoryBinaryFile, getReleases, fetchReleaseAssetText } from '../utils/github';
import { usePlayerControls } from '../contexts/PlayerContext';
import { getClipRecordedDate } from '../utils/dates';
import { EnhancedConfig } from '../types';
import { fetchJsonCandidates } from '../utils/safeFetch';
import { buildClipsCatalogCandidates, normalizeClipCatalogItems } from '../hooks/useClipsCatalog';
import { resizeImageToDataUrl } from '../utils/imageResize';
import { getEpisodeSegments, fetchSummaryIndex, type SearchIndexSegment } from '../utils/transcriptData';
import { cleanClipSpeakers, MAX_STAGE_SPEAKERS, planAvatarStage, resolveClipReleaseTag } from '../utils/avatarStage';
import { canonicalizeSpeakerName, normalizeClipSpeakers, normalizeViralScore } from '../utils/clipScore';
import { annotateJunkSuspects } from '../utils/junkSuspect';
import { enrichPlaceholderClipMetadata, hasPlaceholderClipMetadata } from '../utils/clipMetadata';

import { ClipItem } from "../utils/contracts/clipCatalog";
import {
  formatEpisodeTitle,
  normalizeCategory,
  CANONICAL_CATEGORY_ORDER,
  getCategoryColor,
  getAudioUrl,
} from "./clips/clipUtils";
import { ClipCard } from "./clips/ClipCard";
import { ClipFilterBar } from "./clips/ClipFilterBar";
import { AvatarModal } from "./clips/AvatarModal";
import { AvatarCropModal } from './AvatarCropModal';
import { SocialShortModal } from './SocialShortModal';

export type { ClipItem };

export interface ClipsPanelProps {
  config?: EnhancedConfig;
}

export const ClipsPanel: React.FC<ClipsPanelProps> = ({ config }) => {
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Search & Filter state
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [selectedEpisode, setSelectedEpisode] = useState<string>('ALL');
  const [selectedSpeaker, setSelectedSpeaker] = useState<string>('ALL');
  const [onlyTopRated, setOnlyTopRated] = useState(false);
  const [sortBy, setSortBy] = useState<'newest' | 'viral' | 'oldest' | 'episode-az' | 'duration-desc' | 'duration-asc'>('newest');
  const [viewMode, setViewMode] = useState<'grouped' | 'grid' | 'list'>('grouped');
  const [expandedEpisodes, setExpandedEpisodes] = useState<Record<string, boolean>>({});
  const [expandedAllClips, setExpandedAllClips] = useState<Record<string, boolean>>({});
  const [visibleLimit, setVisibleLimit] = useState(36);

  // Audio Playback state
  const [activeClip, setActiveClip] = useState<ClipItem | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [clipSpeed, setClipSpeed] = useState(1);
  const [volume, setVolume] = useState(1.0);
  const [isMuted, setIsMuted] = useState(false);
  const [autoNext, setAutoNext] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedRss, setCopiedRss] = useState(false);

  // EchoMimicV3 Cloud Talking Avatar Modal state
  const [avatarModalClip, setAvatarModalClip] = useState<ClipItem | null>(null);
  const [shortModalClip, setShortModalClip] = useState<ClipItem | null>(null);
  const [speakerAvatarMap, setSpeakerAvatarMap] = useState<Record<string, string>>({});
  const [avatarLayoutMode, setAvatarLayoutMode] = useState<'stage_grid' | 'split_screen' | 'solo'>('stage_grid');
  const [avatarRatio, setAvatarRatio] = useState<'9:16' | '1:1' | '16:9'>('9:16');
  const [avatarDispatchStatus, setAvatarDispatchStatus] = useState<string | null>(null);
  const [isDispatchingAvatar, setIsDispatchingAvatar] = useState(false);
  const [uploadingSpeakerAvatar, setUploadingSpeakerAvatar] = useState<string | null>(null);
  const [avatarCrop, setAvatarCrop] = useState<{ speaker: string; file: File | Blob } | null>(null);

  const getDefaultSpeakerAvatarUrl = (name: string): string => {
    const clean = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean === 'logan' || clean === 'loganblack') return 'https://unavatar.io/twitter/LoganBlack';
    if (clean === 'angela' || clean === 'angelamaggard' || clean === 'angelamaggard3') return 'https://unavatar.io/twitter/AngelaMaggard3';
    if (clean === 'teejay' || clean === 'felony' || clean === 'felonytalk') return 'https://unavatar.io/twitter/felonytalk';
    if (clean === 'consciousculprit' || clean === 'mystery' || clean === 'studentomystery') return 'https://unavatar.io/twitter/studentomystery';
    return `https://unavatar.io/twitter/${clean || 'twitter'}`;
  };

  // Sync avatarModalClip speakers with Voice Profile Library
  useEffect(() => {
    if (!avatarModalClip) return;
    // Clip catalogs are not schema validated, so speaker lists can be missing, out of shape or
    // full of placeholders; cleanClipSpeakers gives the same stage list the worker will use.
    const spks = cleanClipSpeakers(avatarModalClip.speakers);
    const stageSpeakers = (spks.length ? spks : ['Logan', 'Guest']).slice(0, MAX_STAGE_SPEAKERS);
    let profiles: Record<string, { avatar_url?: string }> = {};
    try {
      const saved = localStorage.getItem('spacepipe_voice_profiles_catalog');
      const parsed = saved ? JSON.parse(saved) : null;
      profiles = parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object'
        ? parsed.profiles
        : {};
    } catch (err) {
      console.warn('Saved voice profile catalog is unreadable; using default avatar photos:', err);
    }
    const initialMap: Record<string, string> = {};
    for (const speaker of stageSpeakers) {
      const savedAvatar = profiles[speaker]?.avatar_url;
      initialMap[speaker] = typeof savedAvatar === 'string' && savedAvatar ? savedAvatar : getDefaultSpeakerAvatarUrl(speaker);
    }
    setSpeakerAvatarMap(initialMap);
  }, [avatarModalClip]);

  const handleUploadPhotoForSpeaker = async (speaker: string, file?: File | null) => {
    if (!file) return;
    setAvatarCrop({ speaker, file });
  };

  const savePhotoForSpeaker = async (speaker: string, file: Blob) => {
    setUploadingSpeakerAvatar(speaker);
    try {
      const { dataUrl, base64 } = await resizeImageToDataUrl(file, 512, 0.85);
      setSpeakerAvatarMap(prev => ({ ...prev, [speaker]: dataUrl }));
      try {
        const saved = localStorage.getItem('spacepipe_voice_profiles_catalog');
        const catalog = saved ? JSON.parse(saved) : { version: '2.0-neural', profiles: {} };
        catalog.profiles = catalog.profiles || {};
        catalog.profiles[speaker] = { ...(catalog.profiles[speaker] || {}), name: speaker, avatar_url: dataUrl, last_updated: new Date().toISOString() };
        localStorage.setItem('spacepipe_voice_profiles_catalog', JSON.stringify(catalog));
      } catch (persistErr) {
        console.warn('Could not persist speaker avatar locally:', persistErr);
      }

      // If GitHub token is present, upload optimized binary image to public/avatars/{slug}.jpg
      if (token) {
        try {
          const slug = speaker.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const fileName = `public/avatars/${slug}.jpg`;
          await writeRepositoryBinaryFile(
            token,
            owner,
            repo,
            fileName,
            base64,
            `chore(avatar): upload optimized talking avatar photo for ${speaker}`,
            'master'
          );
          const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/master/${fileName}`;
          setSpeakerAvatarMap(prev => ({ ...prev, [speaker]: rawUrl }));
        } catch (uploadErr) {
          console.warn('GitHub avatar image upload failed, using local data URL:', uploadErr);
        }
      }
    } catch (err) {
      console.warn('Failed to process avatar image:', err);
    } finally {
      setUploadingSpeakerAvatar(null);
    }
  };

  const globalPlayer = usePlayerControls();
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const owner = config?.ownerName || 'aiandbotsgalore';
  const repo = config?.repoName || 'copy-spaces-to-youtube-pipeline';
  const token = config?.githubToken || '';

  // Auto-pause clips player if global episode player starts playing
  useEffect(() => {
    if (globalPlayer.isPlaying && isPlaying) {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      setIsPlaying(false);
    }
  }, [globalPlayer.isPlaying, isPlaying]);

  // The worker downloads avatars by URL, so a locally cropped data URL cannot be sent.
  const resolveDispatchAvatarUrl = (speaker: string): string => {
    const configured = speakerAvatarMap[speaker];
    if (configured && /^https?:\/\//i.test(configured)) return configured;
    return getDefaultSpeakerAvatarUrl(speaker);
  };

  const handleDispatchAvatar = async (clip: ClipItem) => {
    setIsDispatchingAvatar(true);
    setAvatarDispatchStatus(null);
    try {
      const audioUrl = getAudioUrl(clip);
      if (!/^https?:\/\//i.test(audioUrl)) {
        setAvatarDispatchStatus(
          `error: This clip has no public audio URL (${audioUrl || 'none'}), so the cloud worker cannot download it.`
        );
        return;
      }

      // The clip catalog only stores speaker names, often stale ones. Find the
      // source episode (by tag, Space ID, title or audio file name) and let its
      // transcript decide who talks when, so the worker animates only the person
      // speaking and keeps everyone else on stage as a quiet listener.
      let releaseTag = resolveClipReleaseTag(clip, []);
      if (!releaseTag) {
        try {
          releaseTag = resolveClipReleaseTag(clip, await fetchSummaryIndex(owner, repo));
        } catch (indexErr) {
          console.warn('Could not load the transcript index to find the clip episode:', indexErr);
        }
      }
      let sourceSegments: Awaited<ReturnType<typeof getEpisodeSegments>> = [];
      if (releaseTag) {
        try {
          sourceSegments = await getEpisodeSegments(releaseTag, owner, repo);
        } catch (segmentErr) {
          console.warn('Could not resolve speaker timing for avatar render:', segmentErr);
        }
      }
      const { speakers: speakersList, segments: speakerSegments } = planAvatarStage(clip, sourceSegments);
      const dispatchNotes: string[] = [];
      if (!speakerSegments.length) {
        console.warn(`No transcript turns for "${clip.title}" (episode ${releaseTag || 'not found'}); the worker will detect speech and give it to ${speakersList[0]} only.`);
        dispatchNotes.push(
          `there is no transcript timing for this clip, so ${speakersList[0]} will get all detected speech`
        );
      }
      // Every speaker on stage needs a URL the worker can fetch; otherwise the whole stage falls
      // back to the single primary portrait and everyone looks like the same person.
      const dispatchAvatars: Record<string, string> = {};
      let unhostedPhotos = 0;
      for (const speaker of speakersList) {
        dispatchAvatars[speaker] = resolveDispatchAvatarUrl(speaker);
        if (speakerAvatarMap[speaker] && speakerAvatarMap[speaker] !== dispatchAvatars[speaker]) unhostedPhotos += 1;
      }
      if (unhostedPhotos) {
        dispatchNotes.push(
          `${unhostedPhotos} locally cropped photo${unhostedPhotos === 1 ? '' : 's'} could not be sent to the cloud worker; the public profile photo is used instead`
        );
      }
      const primaryAvatar = dispatchAvatars[speakersList[0]] || getDefaultSpeakerAvatarUrl(speakersList[0]);

      const headers: Record<string, string> = {
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json'
      };
      if (token) {
        headers['Authorization'] = `token ${token}`;
      }

      const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/workflows/generate_avatar_short.yml/dispatches`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ref: 'master',
          inputs: {
            audio_url: audioUrl,
            avatar_image: primaryAvatar,
            aspect_ratio: avatarRatio,
            layout: avatarLayoutMode,
            speakers_json: JSON.stringify(speakersList),
            speaker_avatars_json: JSON.stringify(dispatchAvatars),
            speaker_segments_json: JSON.stringify(speakerSegments),
            prompt: `Twitter Spaces ${avatarLayoutMode} audio presentation for: ${clip.title}`
          }
        })
      });

      if (res.ok || res.status === 204) {
        setAvatarDispatchStatus(dispatchNotes.length ? `success: ${dispatchNotes.join('; ')}` : 'success');
      } else {
        const errData = (await res.json().catch(() => null)) as { message?: string } | null;
        const reason = errData?.message || res.statusText || 'GitHub did not accept the workflow dispatch';
        const hint = res.status === 401 || res.status === 403
          ? ' (the saved GitHub token needs workflow / actions:write access)'
          : res.status === 404
          ? ' (check the repo name and that generate_avatar_short.yml exists on master)'
          : '';
        setAvatarDispatchStatus(`error: ${reason}${hint}`);
      }
    } catch (e) {
      setAvatarDispatchStatus(`error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setIsDispatchingAvatar(false);
    }
  };

  const loadClips = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      let combinedClips: ClipItem[] = [];

      // 1. Fetch static/raw catalog with content-type guard (prevents Vite HTML SyntaxErrors)
      const catHit = await fetchJsonCandidates<any[]>(buildClipsCatalogCandidates(owner, repo), {
        cache: 'no-store',
        signal,
        validate: d => Array.isArray(d) && d.length > 0,
      });
      if (catHit?.data) {
        combinedClips = normalizeClipCatalogItems(catHit.data);
        const fastClips = annotateJunkSuspects(combinedClips.map(clip => enrichPlaceholderClipMetadata(clip)));
        setClips(fastClips);
        const fastExpanded: Record<string, boolean> = {};
        const fastEps = Array.from(new Set(fastClips.map(c => c.episode).filter(Boolean)));
        if (fastEps[0]) fastExpanded[fastEps[0]] = true;
        if (fastEps[1]) fastExpanded[fastEps[1]] = true;
        setExpandedEpisodes(fastExpanded);
        setLoading(false);
      }

      if (signal?.aborted) return;

      // 2. Build O(1) deduplication indexes
      const indexByFilename = new Map<string, number>();
      const indexByTitleBucket = new Map<string, number>();
      const registerIndex = (clip: ClipItem, idx: number) => {
        const fname = (clip.file_path || '').split(/[\\/]/).pop()?.toLowerCase();
        if (fname && !indexByFilename.has(fname)) indexByFilename.set(fname, idx);
        const bucketKey = `${(clip.title || '').toLowerCase()}::${Math.round((clip.start_seconds || 0) / 10)}`;
        if (!indexByTitleBucket.has(bucketKey)) indexByTitleBucket.set(bucketKey, idx);
      };
      combinedClips.forEach(registerIndex);

      // 3. Fetch live clips directly from paginated GitHub Releases (throttled asset reads)
      try {
        const releases = await getReleases(token, owner, repo);
        if (signal?.aborted) return;

        const seenFiles = new Set(
          combinedClips.map(c => (c.file_path ? c.file_path.split(/[\\/]/).pop()?.toLowerCase() : '')).filter(Boolean)
        );
        const r2Base = 'https://pub-b492226ab4ed45d692e9f14794366106.r2.dev';

        // Pre-fetch *_clips.json metadata with bounded concurrency (max 6)
        const releasesWithJson = releases
          .map(r => ({
            release: r,
            clipsJsonAsset: (r.assets || []).find((a: any) =>
              a.name && a.name.endsWith('_clips.json') && a.name !== 'clips_catalog.json'
            ),
          }))
          .filter(x => Boolean(x.clipsJsonAsset));

        const parsedMetaByTag = new Map<string, any[]>();
        const CONCURRENCY = 6;
        for (let i = 0; i < releasesWithJson.length; i += CONCURRENCY) {
          if (signal?.aborted) return;
          const batch = releasesWithJson.slice(i, i + CONCURRENCY);
          await Promise.all(
            batch.map(async ({ release: r, clipsJsonAsset }) => {
              if (!clipsJsonAsset) return;
              try {
                const text = await fetchReleaseAssetText(token, clipsJsonAsset, owner, repo, r.tag_name).catch(() => null);
                if (!text || text.trim().startsWith('<')) return;
                const metaClips = JSON.parse(text);
                if (Array.isArray(metaClips)) parsedMetaByTag.set(r.tag_name, metaClips);
              } catch {
                // ignore malformed release clip JSON
              }
            })
          );
        }

        for (const r of releases) {
          if (signal?.aborted) return;
          const relTitle = r.name || r.tag_name || 'Space Episode';
          const assets: any[] = r.assets || [];
          const metaClips = parsedMetaByTag.get(r.tag_name);

          if (metaClips) {
            for (const mc of metaClips) {
              const mcStart = Math.round(mc.start_seconds || 0);
              const matchingMp3 = assets.find((a: any) => {
                const aname = (a.name || '').toLowerCase();
                if (!aname.includes('m') || !aname.includes('s')) return false;
                const cBase = (mc.file_path || '').split(/[\\/]/).pop()?.toLowerCase() || '';
                if (cBase && aname === cBase) return true;
                const m = aname.match(/^(?:(\d+)h)?(\d+)m(\d+)s/);
                if (m) {
                  const h = parseInt(m[1] || '0', 10);
                  const mi = parseInt(m[2] || '0', 10);
                  const s = parseInt(m[3] || '0', 10);
                  const aStart = h * 3600 + mi * 60 + s;
                  return Math.abs(aStart - mcStart) <= 5;
                }
                return false;
              });

              const ghUrl = matchingMp3 ? matchingMp3.browser_download_url : (mc.file_path || '');
              const cleanGhUrl = decodeURIComponent(ghUrl).replace(/\\/g, '/');
              const fileName = cleanGhUrl.split('/').pop()?.split('?')[0]?.trim() || '';
              const audioUrl = fileName && (fileName.toLowerCase().endsWith('.mp3') || fileName.toLowerCase().endsWith('.wav'))
                ? `${r2Base}/${encodeURIComponent(fileName)}`
                : ghUrl;

              const matchFname = matchingMp3?.name.toLowerCase();
              const bucketKey = `${(mc.title || '').toLowerCase()}::${Math.round(mcStart / 10)}`;
              const existingIdx =
                (matchFname ? indexByFilename.get(matchFname) : undefined) ??
                indexByTitleBucket.get(bucketKey);

              if (existingIdx !== undefined) {
                combinedClips[existingIdx] = {
                  ...combinedClips[existingIdx],
                  ...mc,
                  viral_score: normalizeViralScore(mc.viral_score ?? combinedClips[existingIdx].viral_score),
                  speakers: normalizeClipSpeakers(mc.speakers ?? combinedClips[existingIdx].speakers),
                  category: normalizeCategory(mc.category || combinedClips[existingIdx].category),
                  episode: mc.episode || relTitle,
                  file_path: combinedClips[existingIdx].file_path?.startsWith(r2Base)
                    ? combinedClips[existingIdx].file_path
                    : (audioUrl || combinedClips[existingIdx].file_path),
                  download_url: combinedClips[existingIdx].download_url?.startsWith(r2Base)
                    ? combinedClips[existingIdx].download_url
                    : (audioUrl || combinedClips[existingIdx].download_url),
                };
              } else {
                const nextClip: ClipItem = {
                  ...mc,
                  viral_score: normalizeViralScore(mc.viral_score),
                  speakers: normalizeClipSpeakers(mc.speakers),
                  category: normalizeCategory(mc.category),
                  episode: mc.episode || relTitle,
                  file_path: audioUrl,
                  download_url: audioUrl,
                };
                const idx = combinedClips.length;
                combinedClips.push(nextClip);
                registerIndex(nextClip, idx);
              }

              if (matchingMp3) seenFiles.add(matchingMp3.name.toLowerCase());
            }
          }

          // Standalone clip MP3s
          for (const a of assets) {
            const fname: string = a.name || '';
            if (fname.endsWith('.mp3')) {
              const stem = fname.replace(/\.mp3$/, '');
              const match = stem.match(/^(?:(\d+)h)?(\d+)m(\d+)s_(.*)$/);
              if (!match) continue;

              const baseName = fname.toLowerCase();
              if (!seenFiles.has(baseName)) {
                seenFiles.add(baseName);
                const h = parseInt(match[1] || '0', 10);
                const m = parseInt(match[2] || '0', 10);
                const s = parseInt(match[3] || '0', 10);
                const startSec = h * 3600 + m * 60 + s;
                const title = match[4].replace(/_/g, ' ').replace(/\./g, "'").trim();
                const r2Url = `${r2Base}/${encodeURIComponent(fname)}`;
                const standalone: ClipItem = {
                  title,
                  category: 'Highlights',
                  start_seconds: startSec,
                  end_seconds: startSec + 60,
                  duration: 60,
                  speakers: ['Speaker'],
                  viral_score: 9,
                  reason: `${title} is a 60-second highlight beginning at ${formatSec(startSec)}.`,
                  transcript_snippet: `${title} (${formatSec(startSec)}–${formatSec(startSec + 60)})`,
                  episode: relTitle,
                  file_path: r2Url,
                  download_url: r2Url,
                };
                const idx = combinedClips.length;
                combinedClips.push(standalone);
                registerIndex(standalone, idx);
              }
            }
          }
        }
      } catch (err) {
        if ((err as any)?.name === 'AbortError') return;
        console.warn('Could not fetch live GitHub release clips:', err);
      }

      if (signal?.aborted) return;

      const placeholderClips = combinedClips.filter(hasPlaceholderClipMetadata);
      let displayClips = combinedClips.map(clip => enrichPlaceholderClipMetadata(clip));
      if (placeholderClips.length) {
        try {
          const summaries = await fetchSummaryIndex(owner, repo);
          const releaseTags = Array.from(new Set(
            placeholderClips
              .map(clip => resolveClipReleaseTag(clip, summaries))
              .filter(Boolean)
          ));
          const segmentEntries: Array<readonly [string, SearchIndexSegment[]]> = [];
          const SEG_CONCURRENCY = 6;
          for (let i = 0; i < releaseTags.length; i += SEG_CONCURRENCY) {
            if (signal?.aborted) return;
            const chunk = releaseTags.slice(i, i + SEG_CONCURRENCY);
            const resolved = await Promise.all(
              chunk.map(async tag => {
                try {
                  return [tag, await getEpisodeSegments(tag, owner, repo)] as const;
                } catch {
                  return [tag, [] as SearchIndexSegment[]] as const;
                }
              })
            );
            segmentEntries.push(...resolved);
          }
          const segmentsByTag = new Map(segmentEntries);
          displayClips = displayClips.map((clip, index) => {
            const sourceClip = combinedClips[index];
            if (!sourceClip || !hasPlaceholderClipMetadata(sourceClip)) return clip;
            const tag = resolveClipReleaseTag(sourceClip, summaries);
            return enrichPlaceholderClipMetadata(sourceClip, segmentsByTag.get(tag) || []);
          });
        } catch (metadataErr) {
          console.warn('Could not load transcript details for placeholder clips; using title-specific metadata:', metadataErr);
        }
      }

      if (signal?.aborted) return;
      setClips(annotateJunkSuspects(displayClips));
      const initialExpanded: Record<string, boolean> = {};
      const distinctEps = Array.from(new Set(displayClips.map(c => c.episode).filter(Boolean)));
      if (distinctEps[0]) initialExpanded[distinctEps[0]] = true;
      if (distinctEps[1]) initialExpanded[distinctEps[1]] = true;
      setExpandedEpisodes(initialExpanded);
    } catch (err: any) {
      if (err?.name !== 'AbortError') setClips([]);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    loadClips(controller.signal);
    return () => controller.abort();
  }, [owner, repo]);

  // Filter Categories & Counts
  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { ALL: clips.length };
    clips.forEach(c => {
      const cat = normalizeCategory(c.category);
      counts[cat] = (counts[cat] || 0) + 1;
    });
    return counts;
  }, [clips]);

  const categories = useMemo(() => {
    const found = new Set(clips.map(c => normalizeCategory(c.category)));
    const ordered = CANONICAL_CATEGORY_ORDER.filter(cat => cat === 'ALL' || found.has(cat));
    found.forEach(cat => {
      if (!ordered.includes(cat as any)) ordered.push(cat as any);
    });
    return ordered;
  }, [clips]);

  // Unique Episodes list with clip count (sorted chronologically by true air date)
  const episodeList = useMemo(() => {
    const epMap: Record<string, { count: number; sampleClip: ClipItem }> = {};
    clips.forEach(c => {
      const ep = c.episode || 'Unknown Space';
      if (!epMap[ep]) {
        epMap[ep] = { count: 0, sampleClip: c };
      }
      epMap[ep].count += 1;
    });
    return Object.entries(epMap)
      .sort(([, aData], [, bData]) => {
        const tA = getClipRecordedDate(aData.sampleClip).timestampMs;
        const tB = getClipRecordedDate(bData.sampleClip).timestampMs;
        return tB - tA;
      })
      .map(([name, { count }]) => ({ name, count }));
  }, [clips]);

  // Memoized speaker counts and junk suspect count (avoids O(speakers * clips) work on 4Hz audio ticks)
  const { speakerList, speakerOptions, junkSuspectCount } = useMemo(() => {
    const displayName = (speaker: string) => {
      const canonical = canonicalizeSpeakerName(speaker);
      return (/^[A-Za-z]$/.test(canonical) || /^speaker[_ ]\d+$/i.test(canonical) ? 'Unverified / unmapped' : canonical);
    };
    const counts = new Map<string, number>();
    let junkCount = 0;
    clips.forEach(c => {
      if (c.junk_suspect) junkCount++;
      const clipSpeakers = new Set<string>();
      (c.speakers || []).forEach(s => {
        const tokens = String(s ?? '').split(/[,;&|/]+/);
        tokens.forEach(tok => {
          const norm = canonicalizeSpeakerName(tok);
          if (norm && norm !== 'Speaker') {
            clipSpeakers.add(displayName(norm));
          }
        });
      });
      clipSpeakers.forEach(sp => counts.set(sp, (counts.get(sp) || 0) + 1));
    });
    const list = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));
    return {
      speakerList: list,
      speakerOptions: list.map(name => ({ name, count: counts.get(name) || 0 })),
      junkSuspectCount: junkCount,
    };
  }, [clips]);

  // Filtered and Sorted Clips
  useEffect(() => {
    setVisibleLimit(36);
  }, [search, selectedCategory, selectedEpisode, selectedSpeaker, onlyTopRated, sortBy]);

  const filteredClips = useMemo(() => {
    return clips
      .filter(c => {
        const matchesCategory = selectedCategory === 'ALL' || normalizeCategory(c.category) === normalizeCategory(selectedCategory);
        const matchesEpisode = selectedEpisode === 'ALL' || c.episode === selectedEpisode;
        const matchesSpeaker = selectedSpeaker === 'ALL' || (c.speakers && c.speakers.some(s => {
          const tokens = String(s ?? '').split(/[,;&|/]+/);
          return tokens.some(tok => {
            const canonical = canonicalizeSpeakerName(tok);
            const mapped = /^[A-Za-z]$/.test(canonical) || /^speaker[_ ]\d+$/i.test(canonical)
              ? 'Unverified / unmapped'
              : canonical;
            return mapped === selectedSpeaker;
          });
        }));
        const matchesTopRated = !onlyTopRated || (c.viral_score >= 9);

        const query = search.toLowerCase().trim();
        if (!query) return matchesCategory && matchesEpisode && matchesSpeaker && matchesTopRated;

        const epTitle = formatEpisodeTitle(c.episode).toLowerCase();
        const matchesSearch =
          c.title.toLowerCase().includes(query) ||
          (c.reason && c.reason.toLowerCase().includes(query)) ||
          (c.transcript_snippet && c.transcript_snippet.toLowerCase().includes(query)) ||
          (c.speakers && c.speakers.some(s => {
            const tokens = String(s ?? '').split(/[,;&|/]+/);
            return tokens.some(tok => canonicalizeSpeakerName(tok).toLowerCase().includes(query));
          })) ||
          (c.episode && c.episode.toLowerCase().includes(query)) ||
          epTitle.includes(query);

        return matchesCategory && matchesEpisode && matchesSpeaker && matchesTopRated && matchesSearch;
      })
      .sort((a, b) => {
        if (sortBy === 'newest') {
          const tA = getClipRecordedDate(a).timestampMs;
          const tB = getClipRecordedDate(b).timestampMs;
          if (tA !== tB) return tB - tA;
          return (a.start_seconds || 0) - (b.start_seconds || 0);
        }
        if (sortBy === 'oldest') {
          const tA = getClipRecordedDate(a).timestampMs;
          const tB = getClipRecordedDate(b).timestampMs;
          if (tA !== tB) return tA - tB;
          return (a.start_seconds || 0) - (b.start_seconds || 0);
        }
        if (sortBy === 'viral') {
          return (b.viral_score || 0) - (a.viral_score || 0);
        }
        if (sortBy === 'episode-az') {
          const epA = formatEpisodeTitle(a.episode).toLowerCase();
          const epB = formatEpisodeTitle(b.episode).toLowerCase();
          const epCmp = epA.localeCompare(epB);
          if (epCmp !== 0) return epCmp;
          return (a.start_seconds || 0) - (b.start_seconds || 0);
        }
        if (sortBy === 'duration-desc') {
          return (b.duration || 0) - (a.duration || 0);
        }
        if (sortBy === 'duration-asc') {
          return (a.duration || 0) - (b.duration || 0);
        }
        return 0;
      });
  }, [clips, selectedCategory, selectedEpisode, selectedSpeaker, onlyTopRated, search, sortBy]);

  // Grouped by Episode (sorted chronologically by true air date)
  const groupedClips = useMemo((): Record<string, ClipItem[]> => {
    const groups: Record<string, ClipItem[]> = {};
    filteredClips.forEach(c => {
      const epKey = c.episode || 'Unknown Space';
      if (!groups[epKey]) groups[epKey] = [];
      groups[epKey].push(c);
    });
    const sortedEntries = Object.entries(groups).sort(([, clipsA], [, clipsB]) => {
      const tA = clipsA.length > 0 ? getClipRecordedDate(clipsA[0]).timestampMs : 0;
      const tB = clipsB.length > 0 ? getClipRecordedDate(clipsB[0]).timestampMs : 0;
      return tB - tA;
    });
    return Object.fromEntries(sortedEntries) as Record<string, ClipItem[]>;
  }, [filteredClips]);

  const handlePlayClip = (clip: ClipItem) => {
    if (activeClip && activeClip.title === clip.title && audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause();
        setIsPlaying(false);
      } else {
        if (globalPlayer.isPlaying) {
          globalPlayer.close();
        }
        audioRef.current.play().catch(err => {
          console.warn('Clip playback prevented or stalled:', err);
          setIsPlaying(false);
        });
        setIsPlaying(true);
      }
      return;
    }

    if (globalPlayer.isPlaying) {
      globalPlayer.close();
    }

    setActiveClip(clip);
    const url = getAudioUrl(clip);
    if (audioRef.current) {
      audioRef.current.src = url;
      audioRef.current.load();
      audioRef.current.playbackRate = clipSpeed;
      audioRef.current.volume = isMuted ? 0 : volume;
      audioRef.current.play().catch(err => {
        console.warn('Clip playback prevented or stalled:', err);
        setIsPlaying(false);
      });
      setIsPlaying(true);
    }
  };

  const handleNextClip = () => {
    if (!activeClip || filteredClips.length === 0) return;
    const currIdx = filteredClips.findIndex(c => c.title === activeClip.title);
    const nextIdx = (currIdx + 1) % filteredClips.length;
    handlePlayClip(filteredClips[nextIdx]);
  };

  const handlePrevClip = () => {
    if (!activeClip || filteredClips.length === 0) return;
    const currIdx = filteredClips.findIndex(c => c.title === activeClip.title);
    const prevIdx = (currIdx - 1 + filteredClips.length) % filteredClips.length;
    handlePlayClip(filteredClips[prevIdx]);
  };

  const handleSkipClip = (deltaSeconds: number) => {
    if (audioRef.current) {
      const maxDur = audioRef.current.duration || duration || Infinity;
      const target = Math.max(0, Math.min(audioRef.current.currentTime + deltaSeconds, maxDur));
      audioRef.current.currentTime = target;
      setCurrentTime(target);
    }
  };

  const handleCycleClipSpeed = () => {
    const speeds = [1.0, 1.25, 1.5, 2.0];
    const nextIdx = (speeds.indexOf(clipSpeed) + 1) % speeds.length;
    const nextSpeed = speeds[nextIdx];
    setClipSpeed(nextSpeed);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextSpeed;
    }
  };

  const handleToggleMute = () => {
    if (audioRef.current) {
      const newMuted = !isMuted;
      setIsMuted(newMuted);
      audioRef.current.volume = newMuted ? 0 : volume;
    }
  };

  const handleVolumeChange = (newVol: number) => {
    setVolume(newVol);
    setIsMuted(newVol === 0);
    if (audioRef.current) {
      audioRef.current.volume = newVol;
    }
  };

  const handleCopyQuote = (clipTitle: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(clipTitle);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const toggleEpisodeExpand = (ep: string) => {
    setExpandedEpisodes(prev => ({
      ...prev,
      [ep]: !prev[ep]
    }));
  };

  const toggleExpandAll = () => {
    const allExpanded = Object.values(expandedEpisodes).every(Boolean);
    const next: Record<string, boolean> = {};
    Object.keys(groupedClips).forEach(k => {
      next[k] = !allExpanded;
    });
    setExpandedEpisodes(next);
  };

  const formatSec = (s: number) => {
    const mins = Math.floor(s / 60);
    const secs = Math.floor(s % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-8 pb-40 max-w-7xl mx-auto w-full space-y-6">
      {/* Hidden audio element */}
      <audio
        ref={audioRef}
        crossOrigin="anonymous"
        preload="metadata"
        onError={() => {
          const err = audioRef.current?.error;
          console.warn('Clip audio element error:', err?.code, err?.message);
          setIsPlaying(false);
        }}
        onTimeUpdate={() => {
          if (audioRef.current) {
            setCurrentTime(audioRef.current.currentTime);
            setDuration(audioRef.current.duration || 0);
          }
        }}
        onEnded={() => {
          setIsPlaying(false);
          if (autoNext) {
            handleNextClip();
          }
        }}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
      />

      {/* Header Banner */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-slate-900/60 p-5 rounded-xl border border-slate-800">
        <div>
          <div className="flex items-center gap-3 mb-1.5 flex-wrap">
            <div className="p-2 bg-amber-500/20 border border-amber-500/30 rounded-xl text-amber-400">
              <Flame size={22} className="animate-pulse" />
            </div>
            <h1 className="text-2xl font-bold text-white tracking-tight">Best Saved Clips & Highlights</h1>
            <span className="px-2.5 py-0.5 text-xs font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded-full flex items-center gap-1">
              <Sparkles size={11} /> {clips.length} Curated Moments
            </span>
            <span className="px-2.5 py-0.5 text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full">
              {episodeList.length} Spaces
            </span>
          </div>
          <p className="text-slate-400 text-xs sm:text-sm max-w-3xl">
            Viral punchlines, wild stories, passionate rants, and golden moments curated by Gemini 2.5 Flash from your Space archives.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start md:self-auto flex-shrink-0">
          <button
            onClick={() => {
              const url = `https://${owner}.github.io/${repo}/clips.xml`;
              navigator.clipboard.writeText(url);
              setCopiedRss(true);
              setTimeout(() => setCopiedRss(false), 2500);
            }}
            className="flex items-center gap-2 px-3.5 py-2 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-300 hover:text-amber-200 text-xs font-semibold rounded-lg transition-all cursor-pointer shadow-sm"
            title="Copy dedicated Clips RSS feed URL for YouTube Studio Podcasts"
          >
            {copiedRss ? <Check size={14} className="text-emerald-400" /> : <Radio size={14} className="text-amber-400" />}
            <span>{copiedRss ? 'Copied clips.xml URL!' : 'Clips RSS Feed (YouTube)'}</span>
          </button>
          <button
            onClick={() => void loadClips()}
            disabled={loading}
            className="flex items-center gap-2 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 hover:text-white text-xs font-medium rounded-lg transition-all cursor-pointer shadow-sm"
            title="Refresh clip library from GitHub Releases"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin text-indigo-400' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Search, Filter & View Controls Bar */}
      <ClipFilterBar
        search={search}
        setSearch={setSearch}
        viewMode={viewMode}
        setViewMode={setViewMode}
        sortBy={sortBy}
        setSortBy={setSortBy}
        categories={categories}
        categoryCounts={categoryCounts}
        selectedCategory={selectedCategory}
        setSelectedCategory={setSelectedCategory}
        episodes={episodeList.map(e => e.name)}
        selectedEpisode={selectedEpisode}
        setSelectedEpisode={setSelectedEpisode}
        speakers={speakerOptions}
        selectedSpeaker={selectedSpeaker}
        setSelectedSpeaker={setSelectedSpeaker}
        onlyTopRated={onlyTopRated}
        setOnlyTopRated={setOnlyTopRated}
        totalFilteredCount={filteredClips.length}
        onResetFilters={() => {
          setSearch("");
          setSelectedCategory("ALL");
          setSelectedEpisode("ALL");
          setSelectedSpeaker("ALL");
          setOnlyTopRated(false);
        }}
      />
      {/* Results Count Bar */}
      <div className="flex items-center justify-between text-xs text-slate-400 px-1">
        <span>
          Showing <strong className="text-white">{filteredClips.length}</strong> of {clips.length} highlight moments
          {selectedEpisode !== 'ALL' && ` in "${formatEpisodeTitle(selectedEpisode)}"`}
          {selectedCategory !== 'ALL' && ` • ${selectedCategory}`}
        </span>
        <span className="text-amber-300" title="Reviewable only; suspected clips remain searchable">Junk suspects: {junkSuspectCount}</span>
        {activeClip && (
          <span className="flex items-center gap-1.5 text-indigo-400">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
            <span>Now Playing: <strong>{activeClip.title}</strong></span>
          </span>
        )}
      </div>

      {/* Loading State */}
      {loading && (
        <div className="text-center py-24 bg-slate-900/30 border border-slate-800/80 rounded-xl">
          <RefreshCw size={28} className="animate-spin text-amber-400 mx-auto mb-3" />
          <h3 className="text-sm font-semibold text-white mb-1">Loading Highlight Clips...</h3>
          <p className="text-xs text-slate-400">Aggregating curated moments from GitHub Releases and local catalog</p>
        </div>
      )}

      {/* Empty State */}
      {!loading && filteredClips.length === 0 && (
        <div className="text-center py-20 bg-slate-900/40 border border-slate-800 rounded-xl p-8 max-w-md mx-auto">
          <Sparkles size={36} className="text-amber-400/70 mx-auto mb-3" />
          <h3 className="text-base font-bold text-white mb-1">No Moments Found</h3>
          <p className="text-xs text-slate-400 mb-4 leading-relaxed">
            {search || selectedCategory !== 'ALL' || selectedEpisode !== 'ALL'
              ? 'No clips match your active filters. Try clearing your search or resetting category filters.'
              : 'No highlight clips have been generated yet. Process an episode to create your first highlights.'}
          </p>
          {(search || selectedCategory !== 'ALL' || selectedEpisode !== 'ALL' || onlyTopRated) && (
            <button
              onClick={() => {
                setSearch('');
                setSelectedCategory('ALL');
                setSelectedEpisode('ALL');
                setSelectedSpeaker('ALL');
                setOnlyTopRated(false);
              }}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-all shadow-md cursor-pointer"
            >
              Reset All Filters
            </button>
          )}
        </div>
      )}

      {/* VIEW MODE 1: Grouped by Space Episode (Accordion) */}
      {!loading && viewMode === 'grouped' && (
        <div className="space-y-4">
          {(Object.entries(groupedClips) as [string, ClipItem[]][]).map(([epName, epClips], epIdx) => {
            const isExpanded = expandedEpisodes[epName] ?? (epIdx < 2);
            const isPlayingThisEpisode = activeClip && activeClip.episode === epName && isPlaying;

            return (
              <div
                key={epName}
                className="bg-slate-900/50 border border-slate-800/90 rounded-xl overflow-hidden transition-all shadow-sm"
              >
                {/* Episode Accordion Header */}
                <div className="flex items-center justify-between p-4 bg-slate-900/80 hover:bg-slate-850/90 transition-colors border-b border-slate-800/60 flex-wrap sm:flex-nowrap gap-3">
                  <div
                    onClick={() => toggleEpisodeExpand(epName)}
                    className="flex items-center gap-3 cursor-pointer flex-1 min-w-0"
                  >
                    <button
                      className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
                      title={isExpanded ? 'Collapse Space' : 'Expand Space'}
                    >
                      {isExpanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                    </button>
                    <div className="p-2 bg-slate-500/10 border border-slate-500/20 rounded-xl text-slate-300 flex-shrink-0">
                      <Radio size={16} />
                    </div>
                    <div className="min-w-0">
                      <h2 className="text-sm sm:text-base font-bold text-white truncate flex items-center gap-2">
                        <span>{formatEpisodeTitle(epName)}</span>
                        {isPlayingThisEpisode && (
                          <span className="flex items-center gap-1 text-[11px] text-emerald-400 font-semibold bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
                            <Volume2 size={11} className="animate-bounce" /> Playing
                          </span>
                        )}
                      </h2>
                      <p className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5">
                        {epClips.length > 0 && (
                          <>
                            <span className="text-amber-400 font-medium">📅 {getClipRecordedDate(epClips[0]).displayDate}</span>
                            <span>•</span>
                          </>
                        )}
                        <span className="font-semibold text-indigo-300">{epClips.length} {epClips.length === 1 ? 'Highlight' : 'Highlights'}</span>
                        <span>•</span>
                        <span>Avg Rating: {(epClips.reduce((acc, c) => acc + (c.viral_score || 8), 0) / epClips.length).toFixed(1)}/10</span>
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                      onClick={() => {
                        if (epClips.length > 0) {
                          handlePlayClip(epClips[0]);
                        }
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600/90 hover:bg-indigo-600 text-white rounded-lg text-xs font-semibold transition-all shadow-sm cursor-pointer"
                      title="Play all clips from this Space sequentially"
                    >
                      <Play size={12} className="translate-x-0.2" />
                      <span>Play Space Highlights</span>
                    </button>
                  </div>
                </div>

                {/* Episode Clips Grid */}
                {isExpanded && (
                  <div className="p-4 bg-slate-950/30 space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {(expandedAllClips[epName] ? epClips : epClips.slice(0, 16)).map((clip, idx) => (
                        <ClipCard
                          key={`${clip.title}-${idx}`}
                          clip={clip}
                          idx={idx}
                          isThisPlaying={Boolean(activeClip && activeClip.title === clip.title && isPlaying)}
                          viewMode={viewMode}
                          copiedId={copiedId}
                          onPlay={handlePlayClip}
                          onCopyQuote={handleCopyQuote}
                          onOpenAvatarModal={c => {
                            setAvatarModalClip(c);
                            setAvatarDispatchStatus(null);
                          }}
                          onOpenShortModal={c => setShortModalClip(c)}
                        />
                      ))}
                    </div>
                    {epClips.length > 16 && !expandedAllClips[epName] && (
                      <div className="text-center pt-2">
                        <button
                          onClick={() => setExpandedAllClips(prev => ({ ...prev, [epName]: true }))}
                          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                        >
                          Show all {epClips.length} clips (+{epClips.length - 16} more)
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* VIEW MODE 2: Standard Grid View */}
      {!loading && viewMode === 'grid' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredClips.slice(0, visibleLimit).map((clip, idx) => (
              <ClipCard
                key={`${clip.title}-${idx}`}
                clip={clip}
                idx={idx}
                isThisPlaying={Boolean(activeClip && activeClip.title === clip.title && isPlaying)}
                viewMode={viewMode}
                copiedId={copiedId}
                onPlay={handlePlayClip}
                onCopyQuote={handleCopyQuote}
                onOpenAvatarModal={c => {
                  setAvatarModalClip(c);
                  setAvatarDispatchStatus(null);
                }}
                onOpenShortModal={c => setShortModalClip(c)}
              />
            ))}
          </div>
          {filteredClips.length > visibleLimit && (
            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                onClick={() => setVisibleLimit(prev => prev + 36)}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-xl shadow-lg transition-all cursor-pointer"
              >
                Load More ({Math.min(36, filteredClips.length - visibleLimit)} more)
              </button>
              <button
                onClick={() => setVisibleLimit(filteredClips.length)}
                className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl transition-all cursor-pointer"
              >
                Show All ({filteredClips.length})
              </button>
            </div>
          )}
        </div>
      )}

      {/* VIEW MODE 3: Compact Tracklist / Table View */}
      {!loading && viewMode === 'list' && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="bg-slate-950 text-slate-400 uppercase text-[11px] tracking-wider border-b border-slate-800">
                <tr>
                  <th className="py-3 px-4 w-12 text-center">#</th>
                  <th className="py-3 px-4">Highlight Moment</th>
                  <th className="py-3 px-4 hidden md:table-cell">Space Episode</th>
                  <th className="py-3 px-4 hidden sm:table-cell">Category</th>
                  <th className="py-3 px-4 hidden lg:table-cell">Speakers</th>
                  <th className="py-3 px-4 text-center w-20">Duration</th>
                  <th className="py-3 px-4 text-center w-24">Viral</th>
                  <th className="py-3 px-4 text-right w-24">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredClips.slice(0, visibleLimit).map((clip, idx) => {
                  const isThisPlaying = activeClip && activeClip.title === clip.title && isPlaying;
                  const catColor = getCategoryColor(clip.category);
                  const starsCount = Math.min(5, Math.max(1, Math.round((clip.viral_score || 8) / 2)));

                  return (
                    <tr
                      key={idx}
                      className={`hover:bg-slate-850/70 transition-colors group ${
                        isThisPlaying ? 'bg-indigo-950/40 text-white font-medium' : ''
                      }`}
                    >
                      {/* Play / Index */}
                      <td className="py-3 px-4 text-center">
                        <button
                          onClick={() => handlePlayClip(clip)}
                          className={`w-8 h-8 rounded-lg flex items-center justify-center transition-all cursor-pointer ${
                            isThisPlaying
                              ? 'bg-amber-500 text-slate-950 shadow-md'
                              : 'bg-slate-800 group-hover:bg-indigo-600 text-slate-300 group-hover:text-white'
                          }`}
                          title={isThisPlaying ? 'Pause' : 'Play'}
                        >
                          {isThisPlaying ? <Pause size={13} /> : <Play size={13} className="translate-x-0.2" />}
                        </button>
                      </td>

                      {/* Title & Quote */}
                      <td className="py-3 px-4 max-w-sm">
                        <div className="font-semibold text-white text-xs mb-0.5 group-hover:text-indigo-300 transition-colors">
                          {clip.title}
                        </div>
                        <p className="text-[11px] text-slate-400 italic line-clamp-1">
                          "{clip.transcript_snippet}"
                        </p>
                      </td>

                      {/* Episode */}
                      <td className="py-3 px-4 hidden md:table-cell max-w-xs truncate">
                        <span className="truncate block font-medium text-slate-300" title={formatEpisodeTitle(clip.episode)}>
                          {formatEpisodeTitle(clip.episode)}
                        </span>
                        <span className="text-[11px] text-amber-400/80 block">
                          📅 {getClipRecordedDate(clip).displayDate}
                        </span>
                      </td>

                      {/* Category */}
                      <td className="py-3 px-4 hidden sm:table-cell whitespace-nowrap">
                        <span className={`px-2 py-0.5 text-[11px] font-semibold rounded-md border ${catColor.badge}`}>
                          <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle ${catColor.dot}`} aria-hidden="true" />{normalizeCategory(clip.category)}
                        </span>
                      </td>

                      {/* Speakers */}
                      <td className="py-3 px-4 hidden lg:table-cell text-slate-400 max-w-[140px] truncate">
                        {clip.speakers && clip.speakers.length > 0 ? clip.speakers.join(', ') : 'Speakers'}
                      </td>

                      {/* Duration */}
                      <td className="py-3 px-4 text-center font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        {clip.duration ? `${clip.duration.toFixed(0)}s` : '60s'}
                      </td>

                      {/* Viral Score */}
                      <td className="py-3 px-4 text-center whitespace-nowrap">
                        <span className="text-amber-400 text-xs font-bold flex items-center justify-center gap-1" title={`${clip.viral_score}/10`}>
                          <Flame size={12} className="text-amber-400" />
                          <span>{clip.viral_score}</span>
                        </span>
                      </td>

                      {/* Actions */}
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => handleCopyQuote(clip.title, clip.transcript_snippet)}
                            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                            title="Copy Quote"
                          >
                            {copiedId === clip.title ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                          </button>
                          <a
                            href={getAudioUrl(clip)}
                            download
                            className="p-1.5 text-slate-400 hover:text-emerald-400 hover:bg-slate-800 rounded-lg transition-colors"
                            title="Download MP3"
                          >
                            <Download size={13} />
                          </a>
                          <button
                            onClick={() => {
                              setAvatarModalClip(clip);
                              setAvatarDispatchStatus(null);
                            }}
                            className="p-1.5 text-slate-400 hover:text-purple-400 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                            title="Animate Talking Avatar (EchoMimicV3 Cloud GPU)"
                          >
                            <Video size={13} />
                          </button>
                          <button
                            onClick={() => setShortModalClip(clip)}
                            className="p-1.5 text-slate-400 hover:text-indigo-400 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                            title="Create 9:16 Social Video Short (Audiogram)"
                          >
                            <Film size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {filteredClips.length > visibleLimit && (
            <div className="p-4 bg-slate-950/60 border-t border-slate-800/80 flex items-center justify-center gap-3">
              <button
                onClick={() => setVisibleLimit(prev => prev + 36)}
                className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-xl shadow-md transition-all cursor-pointer"
              >
                Load More ({Math.min(36, filteredClips.length - visibleLimit)} more)
              </button>
              <button
                onClick={() => setVisibleLimit(filteredClips.length)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl transition-all cursor-pointer"
              >
                Show All ({filteredClips.length})
              </button>
            </div>
          )}
        </div>
      )}

      {/* PERSISTENT PRO AUDIO DOCK (Docked inside layout above global bottom overlays) */}
      {activeClip && (
        <div className="sticky bottom-4 max-w-5xl mx-auto z-30 animate-in fade-in slide-in-from-bottom-5 duration-300">
          <div className="p-3.5 sm:p-4 bg-slate-950/95 border border-indigo-500/40 rounded-xl shadow-2xl shadow-black/80 backdrop-blur-xl flex flex-col md:flex-row items-center justify-between gap-3 sm:gap-4">
            {/* Left: Info & Soundwave */}
            <div className="flex items-center gap-3 min-w-0 w-full md:w-auto">
              <div className="relative">
                <button
                  onClick={() => handlePlayClip(activeClip)}
                  className="w-11 h-11 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center flex-shrink-0 shadow-lg cursor-pointer transition-all hover:scale-105 active:scale-95"
                  title={isPlaying ? 'Pause' : 'Play'}
                >
                  {isPlaying ? <Pause size={20} /> : <Play size={20} className="translate-x-0.5" />}
                </button>
                {isPlaying && (
                  <span className="absolute -top-1 -right-1 w-3 h-3 bg-emerald-500 rounded-full border-2 border-slate-950 animate-pulse" />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h4 className="text-xs sm:text-sm font-bold text-white truncate max-w-[280px]">
                    {activeClip.title}
                  </h4>
                  <span className={`hidden sm:inline-block px-2 py-0.2 text-[11px] font-bold uppercase rounded-md border ${getCategoryColor(activeClip.category).badge}`}>
                    {normalizeCategory(activeClip.category)}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 truncate flex items-center gap-1.5 mt-0.5">
                  <span className="text-slate-300 font-medium">{formatEpisodeTitle(activeClip.episode)}</span>
                  <span>•</span>
                  <span className="font-mono text-slate-300">
                    {formatSec(currentTime)} / {formatSec(duration || activeClip.duration || 0)}
                  </span>
                </p>
              </div>
            </div>

            {/* Middle: Controls & Timeline */}
            <div className="flex flex-col items-center gap-2 w-full md:w-1/2">
              <div className="flex items-center gap-3">
                {/* Prev */}
                <button
                  onClick={handlePrevClip}
                  className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-900 rounded-lg transition-colors cursor-pointer"
                  title="Previous Clip"
                >
                  <SkipBack size={16} />
                </button>

                {/* Back 15s */}
                <button
                  onClick={() => handleSkipClip(-15)}
                  className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-900 rounded-lg transition-colors cursor-pointer relative"
                  title="Skip back 15s"
                >
                  <RotateCcw size={15} />
                  <span className="text-[11px] font-bold absolute -bottom-1 -right-0.5 text-indigo-300">15</span>
                </button>

                {/* Ahead 15s */}
                <button
                  onClick={() => handleSkipClip(15)}
                  className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-900 rounded-lg transition-colors cursor-pointer relative"
                  title="Skip ahead 15s"
                >
                  <RotateCw size={15} />
                  <span className="text-[11px] font-bold absolute -bottom-1 -right-0.5 text-indigo-300">15</span>
                </button>

                {/* Next */}
                <button
                  onClick={handleNextClip}
                  className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-900 rounded-lg transition-colors cursor-pointer"
                  title="Next Clip"
                >
                  <SkipForward size={16} />
                </button>

                {/* Speed toggle */}
                <button
                  onClick={handleCycleClipSpeed}
                  className="px-2 py-0.5 bg-slate-900 hover:bg-slate-850 text-indigo-300 border border-slate-800 rounded-lg text-[11px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                  title="Cycle Playback Speed"
                >
                  <Gauge size={10} />
                  <span>{clipSpeed}x</span>
                </button>
              </div>

              {/* Progress Bar */}
              <div className="w-full flex items-center gap-2">
                <span className="text-[11px] font-mono text-slate-400 min-w-[32px] text-right">
                  {formatSec(currentTime)}
                </span>
                <input
                  type="range"
                  min="0"
                  max={duration || 100}
                  value={currentTime}
                  onChange={e => {
                    const val = parseFloat(e.target.value);
                    setCurrentTime(val);
                    if (audioRef.current) audioRef.current.currentTime = val;
                  }}
                  className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                />
                <span className="text-[11px] font-mono text-slate-400 min-w-[32px]">
                  {formatSec(duration || activeClip.duration || 0)}
                </span>
              </div>
            </div>

            {/* Right: Volume & Download */}
            <div className="flex items-center gap-3 self-end md:self-auto flex-shrink-0">
              {/* Volume Slider */}
              <div className="hidden sm:flex items-center gap-2">
                <button
                  onClick={handleToggleMute}
                  className="text-slate-400 hover:text-white p-1 rounded cursor-pointer"
                  title={isMuted ? 'Unmute' : 'Mute'}
                >
                  {isMuted || volume === 0 ? <VolumeX size={15} className="text-rose-400" /> : <Volume2 size={15} />}
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={e => handleVolumeChange(parseFloat(e.target.value))}
                  className="w-16 accent-indigo-500 cursor-pointer h-1 bg-slate-800 rounded-lg"
                  title={`Volume: ${Math.round(volume * 100)}%`}
                />
              </div>

              {/* Social Short / Video Generator */}
              <button
                onClick={() => setShortModalClip(activeClip)}
                className="p-2 bg-slate-900 hover:bg-slate-850 text-slate-300 hover:text-pink-400 border border-slate-800 rounded-xl transition-colors cursor-pointer"
                title="Create 9:16 Social Short Video"
                aria-label="Create 9:16 Social Short Video"
              >
                <Film size={15} />
              </button>

              <a
                href={getAudioUrl(activeClip)}
                download
                className="p-2 bg-slate-900 hover:bg-slate-850 text-slate-300 hover:text-emerald-400 border border-slate-800 rounded-xl transition-colors cursor-pointer"
                title="Download MP3"
              >
                <Download size={15} />
              </a>

              <button
                onClick={() => handleCopyQuote(activeClip.title, activeClip.transcript_snippet)}
                className="p-2 bg-slate-900 hover:bg-slate-850 text-slate-300 hover:text-indigo-400 border border-slate-800 rounded-xl transition-colors cursor-pointer"
                title="Copy Quote Snippet"
              >
                {copiedId === activeClip.title ? <Check size={15} className="text-emerald-400" /> : <Copy size={15} />}
              </button>
            </div>
          </div>
        </div>
      )}
      <AvatarCropModal
        file={avatarCrop?.file || null}
        speakerName={avatarCrop?.speaker || ''}
        onCancel={() => setAvatarCrop(null)}
        onConfirm={blob => {
          const speaker = avatarCrop?.speaker;
          setAvatarCrop(null);
          if (speaker) void savePhotoForSpeaker(speaker, blob);
        }}
      />
            {/* EchoMimicV3 Cloud Talking Avatar Modal */}
      <AvatarModal
        clip={avatarModalClip}
        onClose={() => {
          setAvatarModalClip(null);
          setAvatarDispatchStatus(null);
        }}
        speakerAvatarMap={speakerAvatarMap}
        onUploadPhotoForSpeaker={handleUploadPhotoForSpeaker}
        uploadingSpeakerAvatar={uploadingSpeakerAvatar}
        avatarLayoutMode={avatarLayoutMode}
        setAvatarLayoutMode={setAvatarLayoutMode}
        avatarRatio={avatarRatio}
        setAvatarRatio={setAvatarRatio}
        avatarDispatchStatus={avatarDispatchStatus}
        isDispatchingAvatar={isDispatchingAvatar}
        onDispatchAvatar={handleDispatchAvatar}
        owner={owner}
        repo={repo}
      />
      {shortModalClip && (
        <SocialShortModal
          clip={shortModalClip}
          isOpen={Boolean(shortModalClip)}
          onClose={() => setShortModalClip(null)}
        />
      )}
    </div>
  );
};
