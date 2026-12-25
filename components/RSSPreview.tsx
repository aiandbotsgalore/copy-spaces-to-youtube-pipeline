import React, { useState, useEffect, useCallback } from 'react';
import { Rss, Copy, Check, Play, ExternalLink, Music, RefreshCw, CheckCircle, AlertCircle, Loader } from 'lucide-react';
import { EnhancedConfig } from '../types';
import { fetchRssXml } from '../utils/github';
import { usePlayerControls } from '../contexts/PlayerContext';
import { useCloudAuth } from '../contexts/AuthContext';

interface Props {
  config: EnhancedConfig;
}

type FeedKey = 'podcast.xml' | 'clips.xml' | 'podcast_archive.xml';

const FEED_OPTIONS: Array<{ file: FeedKey; label: string; hint: string }> = [
  { file: 'podcast.xml', label: 'Main Podcast', hint: 'YouTube-safe episodes (auto-split under 12 hours)' },
  { file: 'clips.xml', label: 'Highlight Clips', hint: 'Curated soundbites and best clips' },
  { file: 'podcast_archive.xml', label: 'Full Archive', hint: 'Uncut marathon recordings' },
];

interface LiveEpisode {
  title: string;
  duration: string;
  pubDate: string;
  url: string;
  size: string;
  guid: string;
}

interface ParsedFeedMeta {
  title: string;
  author: string;
  description: string;
  imageUrl: string;
}

function parseRssFeed(xml: string): { episodes: LiveEpisode[]; meta: ParsedFeedMeta } {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'text/xml');
    const channel = doc.querySelector('channel');

    const title = channel?.querySelector(':scope > title')?.textContent?.trim() || '';
    const description = channel?.querySelector(':scope > description')?.textContent?.trim() || '';
    const author =
      channel?.getElementsByTagName('itunes:author')[0]?.textContent?.trim() ||
      channel?.getElementsByTagName('itunes:name')[0]?.textContent?.trim() ||
      '';
    const itunesImg = channel?.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || '';
    const stdImg = channel?.querySelector(':scope > image > url')?.textContent?.trim() || '';
    const imageUrl = itunesImg || stdImg;

    const items = Array.from(doc.querySelectorAll('item'));
    const parsed = items.map(item => {
      const enc = item.querySelector('enclosure');
      const dur = item.getElementsByTagName('itunes:duration')[0] || item.querySelector('duration');
      return {
        title: item.querySelector('title')?.textContent?.trim() || 'Untitled',
        duration: dur?.textContent?.trim() || '',
        pubDate: item.querySelector('pubDate')?.textContent?.trim() || '',
        url: enc?.getAttribute('url') || '',
        size: enc ? formatBytes(Number(enc.getAttribute('length') || 0)) : '',
        guid: item.querySelector('guid')?.textContent?.trim() || '',
      };
    });
    parsed.sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());

    return {
      episodes: parsed,
      meta: { title, author, description, imageUrl },
    };
  } catch {
    return {
      episodes: [],
      meta: { title: '', author: '', description: '', imageUrl: '' },
    };
  }
}

function formatBytes(b: number): string {
  if (!b) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPubDate(d: string): string {
  if (!d) return '';
  try {
    return new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return d;
  }
}

const SAMPLE_EPISODES: LiveEpisode[] = [
  { title: 'Your archived Spaces appear here automatically', duration: '1:12:34', pubDate: 'Dec 15, 2026', url: '', size: '98.2 MB', guid: 'sample-1' },
  { title: 'Long Spaces over 10 hours auto-split into Part 1 / Part 2', duration: '9:58:10', pubDate: 'Dec 14, 2026', url: '', size: '412.0 MB', guid: 'sample-2' },
];

const PAGE_SIZE = 20;

const RSSPreview: React.FC<Props> = ({ config }) => {
  const { play } = usePlayerControls();
  const { cloudFeeds } = useCloudAuth();
  const [selectedFeed, setSelectedFeed] = useState<FeedKey>('podcast.xml');
  const [copied, setCopied] = useState(false);
  const [liveEpisodes, setLiveEpisodes] = useState<LiveEpisode[]>([]);
  const [liveMeta, setLiveMeta] = useState<ParsedFeedMeta | null>(null);
  const [fetchState, setFetchState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [fetchError, setFetchError] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const cloudFeedUrl =
    cloudFeeds
      ? selectedFeed === 'clips.xml'
        ? cloudFeeds.clips
        : selectedFeed === 'podcast_archive.xml'
          ? cloudFeeds.archive
          : cloudFeeds.podcast
      : '';
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const demoFeedUrl =
    __PUBLIC_BUILD__ && (!owner || !repo)
      ? typeof window !== 'undefined'
        ? new URL(`./${selectedFeed}`, window.location.href).toString()
        : `./${selectedFeed}`
      : '';
  const rssUrl = cloudFeedUrl || (owner && repo ? `https://${owner}.github.io/${repo}/${selectedFeed}` : demoFeedUrl);
  const activeFeedOption = FEED_OPTIONS.find(f => f.file === selectedFeed) || FEED_OPTIONS[0];

  const copyRss = () => {
    if (!rssUrl) return;
    navigator.clipboard.writeText(rssUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const validateLiveFeed = useCallback(async () => {
    const targetUrl =
      cloudFeedUrl ||
      (owner && repo
        ? `https://${owner}.github.io/${repo}/${selectedFeed}`
        : __PUBLIC_BUILD__
          ? `./${selectedFeed}`
          : '');
    if (!targetUrl) {
      setFetchError('Sign in with Google or configure a GitHub repository first.');
      setFetchState('error');
      return;
    }
    setFetchState('loading');
    setFetchError('');
    setVisibleCount(PAGE_SIZE);

    try {
      const xml = await fetchRssXml(targetUrl);
      if (!xml.includes('<rss')) {
        throw new Error('Response does not appear to be a valid RSS feed.');
      }
      const { episodes, meta } = parseRssFeed(xml);
      setLiveEpisodes(episodes);
      setLiveMeta(meta);
      setFetchState('ok');
    } catch (e) {
      const msg = (e as Error).message;
      const friendly = msg === 'Failed to fetch'
        ? `Could not reach ${selectedFeed} on GitHub Pages yet — it activates automatically after your first deployed run.`
        : msg;
      setFetchError(friendly);
      setLiveEpisodes([]);
      setLiveMeta(null);
      setFetchState('error');
    }
  }, [cloudFeedUrl, owner, repo, selectedFeed]);

  // Auto-load the live RSS feed whenever the repo or selected feed changes
  useEffect(() => {
    if (cloudFeedUrl || (owner && repo) || __PUBLIC_BUILD__) {
      void validateLiveFeed();
    }
  }, [cloudFeedUrl, owner, repo, selectedFeed, validateLiveFeed]);

  const isLiveMode = fetchState === 'ok';
  const allEpisodes = isLiveMode ? liveEpisodes : SAMPLE_EPISODES;
  const visibleEpisodes = allEpisodes.slice(0, visibleCount);
  const artwork = config.artworkDataUrl || liveMeta?.imageUrl || config.imageUrl || null;
  const displayTitle = liveMeta?.title || config.podcastTitle || 'Your Podcast Title';
  const displayAuthor = liveMeta?.author || config.authorName || (__PUBLIC_BUILD__ ? 'SpacePipe Demo' : 'Logan Black');
  const displayDescription = liveMeta?.description || config.podcastDescription || 'Your podcast description will appear here.';

  return (
    <div className="h-full overflow-y-auto p-6 md:p-12 pb-24 max-w-3xl mx-auto w-full">
      <div className="mb-6">
        <h2 className="text-2xl font-bold text-white mb-2">RSS Feed Preview</h2>
        <p className="text-slate-400 text-sm">
          Copy, validate, and listen to your live podcast feeds for YouTube Podcasts, Apple Podcasts, and Spotify.
        </p>
      </div>

      <div className="space-y-6">
        {/* Feed Selector */}
        <div className="flex flex-wrap items-center gap-2">
          {FEED_OPTIONS.map(opt => {
            const active = selectedFeed === opt.file;
            return (
              <button
                key={opt.file}
                type="button"
                onClick={() => setSelectedFeed(opt.file)}
                data-tip-title={opt.label}
                data-tip={opt.hint}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  active
                    ? 'bg-indigo-600/20 border-indigo-500/50 text-indigo-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {/* RSS URL Card */}
        <div className="p-4 bg-slate-900 border border-slate-800 rounded-xl">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2">
              <Rss size={14} className="text-amber-400" />
              <span className="text-xs font-semibold text-slate-300 uppercase tracking-wide">{activeFeedOption.label} URL</span>
            </div>
            <span className="text-[11px] text-slate-500">{activeFeedOption.hint}</span>
          </div>
          <div className="flex items-center gap-2 mb-3">
            <code className="flex-1 min-w-0 text-xs font-mono text-slate-300 bg-slate-950 px-3 py-2 rounded-lg border border-slate-800 truncate">
              {rssUrl || 'Configure your GitHub repo first'}
            </code>
            <button
              type="button"
              onClick={copyRss}
              disabled={!rssUrl}
              className="flex-shrink-0 flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-300 rounded-lg transition-colors cursor-pointer"
            >
              {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>

          {/* Live validation */}
          <div className="flex items-center gap-3 flex-wrap">
            <button
              type="button"
              onClick={validateLiveFeed}
              disabled={fetchState === 'loading' || !owner || !repo}
              className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors cursor-pointer"
            >
              {fetchState === 'loading' ? <Loader size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              {fetchState === 'loading' ? 'Checking…' : 'Refresh Live Feed'}
            </button>

            {fetchState === 'ok' && (
              <span className="flex items-center gap-1.5 text-xs text-emerald-400">
                <CheckCircle size={12} />
                Live feed valid · {liveEpisodes.length.toLocaleString()} item{liveEpisodes.length !== 1 ? 's' : ''}
              </span>
            )}

            {fetchState === 'error' && (
              <span className="flex items-center gap-1.5 text-xs text-amber-300">
                <AlertCircle size={12} className="shrink-0" />
                {fetchError}
              </span>
            )}
          </div>
        </div>

        {/* Podcast Player Card */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
          <div className="flex items-start gap-4 p-5">
            <div className="flex-shrink-0 w-20 h-20 rounded-xl overflow-hidden bg-slate-800 ring-1 ring-slate-700">
              {artwork ? (
                <img src={artwork} alt="Podcast artwork" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  <Music size={28} className="text-slate-500" />
                </div>
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-400">{activeFeedOption.label}</p>
                {isLiveMode && (
                  <span className="text-[11px] px-1.5 py-0.5 bg-emerald-500/15 text-emerald-400 rounded font-bold">LIVE</span>
                )}
              </div>
              <h3 className="text-lg font-bold text-white leading-tight truncate">
                {displayTitle}
              </h3>
              <p className="text-sm text-slate-400 mt-0.5 truncate">
                {displayAuthor}
              </p>
              <p className="text-xs text-slate-500 mt-1 line-clamp-2 leading-relaxed">
                {displayDescription}
              </p>
            </div>
          </div>

          {/* Episode list */}
          <div className="border-t border-slate-800">
            <div className="px-5 py-3 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Episodes</span>
              <span className="text-[11px] text-slate-500">
                {isLiveMode
                  ? `Showing ${visibleEpisodes.length} of ${liveEpisodes.length.toLocaleString()} live items`
                  : fetchState === 'loading'
                    ? 'Loading live feed…'
                    : 'Preview'}
              </span>
            </div>
            <div className="divide-y divide-slate-800/50">
              {visibleEpisodes.length === 0 && isLiveMode && (
                <p className="px-5 py-6 text-xs text-slate-500 text-center italic">No episodes in this feed yet.</p>
              )}
              {visibleEpisodes.map((ep, i) => (
                <div key={ep.guid || i} className="flex items-center gap-4 px-5 py-3.5 hover:bg-slate-800/30 transition-colors group">
                  <button
                    type="button"
                    disabled={!ep.url}
                    onClick={() => {
                      if (!ep.url) return;
                      play({
                        id: ep.guid || `rss-${i}`,
                        title: ep.title,
                        audioUrl: ep.url,
                        durationLabel: ep.duration || undefined,
                      });
                    }}
                    title={ep.url ? `Play ${ep.title}` : 'Sample item'}
                    className="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-indigo-500/10 hover:bg-indigo-500/25 disabled:opacity-40 rounded-full transition-colors cursor-pointer"
                  >
                    <Play size={12} className="text-indigo-400 translate-x-0.5" />
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-white truncate">{ep.title}</p>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {formatPubDate(ep.pubDate)}
                      {ep.duration && ` · ${ep.duration}`}
                      {ep.size && ` · ${ep.size}`}
                    </p>
                  </div>
                  {ep.url && (
                    <a
                      href={ep.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="p-1.5 text-slate-500 hover:text-slate-300 transition-colors"
                      title="Open direct audio file"
                    >
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              ))}
            </div>

            {isLiveMode && visibleCount < liveEpisodes.length && (
              <div className="px-5 py-3 border-t border-slate-800/50 text-center">
                <button
                  type="button"
                  onClick={() => setVisibleCount(c => c + PAGE_SIZE)}
                  className="px-4 py-1.5 text-xs font-semibold text-indigo-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-lg border border-slate-700 transition-colors cursor-pointer"
                >
                  Show more ({(liveEpisodes.length - visibleCount).toLocaleString()} remaining)
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Platform submission links */}
        <div className="p-5 bg-slate-900 border border-slate-800 rounded-xl">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-3">Submit your feed</p>
          <div className="grid sm:grid-cols-2 gap-2">
            {[
              { name: 'YouTube Podcasts', url: 'https://studio.youtube.com/' },
              { name: 'Apple Podcasts', url: 'https://podcastsconnect.apple.com/' },
              { name: 'Spotify for Creators', url: 'https://creators.spotify.com/' },
              { name: 'Amazon Music / Audible', url: 'https://podcasters.amazon.com/' },
            ].map(p => (
              <a
                key={p.name}
                href={p.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between px-3 py-2.5 bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors group"
              >
                <span className="text-xs font-medium text-slate-300 group-hover:text-white transition-colors">{p.name}</span>
                <ExternalLink size={11} className="text-slate-500 group-hover:text-slate-400 transition-colors" />
              </a>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export default RSSPreview;
