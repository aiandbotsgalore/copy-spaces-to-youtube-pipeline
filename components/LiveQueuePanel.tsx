import React, { useState, useCallback, useEffect, useRef } from 'react';
import { List, RefreshCw, AlertCircle, Globe, Youtube, Mic2, Linkedin } from 'lucide-react';
import { EnhancedConfig } from '../types';
import { getRepositoryDefaultBranch, readRepositoryTextFile } from '../utils/github';
import { createMachine } from '../utils/stateMachine';

interface Props {
  config: EnhancedConfig;
}

export type LiveQueueStatus = 'idle' | 'loading' | 'success' | 'error';
type LiveQueueEvent = 'FETCH_START' | 'FETCH_SUCCESS' | 'FETCH_ERROR' | 'RESET';

function detectPlatform(url: string): { label: string; icon: React.ReactNode; color: string } {
  const u = url.toLowerCase();
  if (u.includes('twitter.com') || u.includes('x.com'))
    return { label: 'Twitter/X', icon: <span className="font-bold text-xs">𝕏</span>, color: 'text-sky-400' };
  if (u.includes('youtube.com') || u.includes('youtu.be'))
    return { label: 'YouTube', icon: <Youtube size={13} />, color: 'text-red-400' };
  if (u.includes('clubhouse.com'))
    return { label: 'Clubhouse', icon: <Mic2 size={13} />, color: 'text-green-400' };
  if (u.includes('linkedin.com'))
    return { label: 'LinkedIn', icon: <Linkedin size={13} />, color: 'text-blue-400' };
  return { label: 'URL', icon: <Globe size={13} />, color: 'text-slate-400' };
}

const LiveQueuePanel: React.FC<Props> = ({ config }) => {
  const [urls, setUrls] = useState<string[]>([]);
  const [status, setStatus] = useState<LiveQueueStatus>('idle');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const machineRef = useRef(
    createMachine<LiveQueueStatus, LiveQueueEvent>(
      {
        id: 'live-queue',
        initial: 'idle',
        states: {
          idle: { FETCH_START: 'loading' },
          loading: { FETCH_SUCCESS: 'success', FETCH_ERROR: 'error', RESET: 'idle' },
          success: { FETCH_START: 'loading', RESET: 'idle' },
          error: { FETCH_START: 'loading', RESET: 'idle' },
        },
        onTransition: (_from, to) => setStatus(to),
      },
      {}
    )
  );

  const hasCredentials = !!(config.githubToken && config.ownerName && config.repoName);

  const fetchQueue = useCallback(async () => {
    if (!hasCredentials || inFlightRef.current) return;
    inFlightRef.current = true;
    const reqId = ++requestSeqRef.current;
    machineRef.current.send('FETCH_START');
    setError('');
    try {
      const branch = await getRepositoryDefaultBranch(config.githubToken, config.ownerName.trim(), config.repoName.trim());
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      const file = await readRepositoryTextFile(
        config.githubToken,
        config.ownerName.trim(),
        config.repoName.trim(),
        'batch_queue.txt',
        branch
      );
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      const lines = (file?.content || '')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);
      setUrls(lines);
      setLoaded(true);
      machineRef.current.send('FETCH_SUCCESS');
    } catch (e) {
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      const msg = (e as Error).message;
      setError(msg);
      machineRef.current.send('FETCH_ERROR');
    } finally {
      if (reqId === requestSeqRef.current) {
        inFlightRef.current = false;
      }
    }
  }, [config.githubToken, config.ownerName, config.repoName, hasCredentials]);

  const loading = status === 'loading';

  useEffect(() => {
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    setLoaded(false);
    setUrls([]);
    if (hasCredentials) {
      machineRef.current.send('RESET');
      void fetchQueue();
    } else {
      setError('');
      machineRef.current.send('RESET');
    }
  }, [hasCredentials, config.ownerName, config.repoName, config.githubToken, fetchQueue]);

  return (
    <div
      data-component="live-queue-panel"
      data-state={status}
      className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-40 md:pb-24 max-w-3xl mx-auto w-full"
    >
      <div className="mb-6 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-slate-500/15 border border-slate-500/20 rounded-xl" aria-hidden="true">
              <List size={18} className="text-slate-300" />
            </div>
            <h2 className="text-2xl font-bold text-white">Batch Queue</h2>
          </div>
          <p className="text-slate-400 text-sm">
            Live contents of <code className="text-slate-300 bg-slate-800 px-1 rounded text-xs">batch_queue.txt</code> in your repo —
            processed in order, top to bottom, by the scheduled monitor workflow.
          </p>
        </div>
        <button
          type="button"
          onClick={fetchQueue}
          disabled={loading || !hasCredentials}
          className="flex items-center justify-center gap-2 px-4 py-2 min-h-[40px] sm:min-h-0 text-sm font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg transition-colors flex-shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {!hasCredentials && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4" aria-hidden="true"><AlertCircle size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">GitHub connection required</p>
          <p className="text-slate-500 text-xs mt-1">Connect your account and configure your repo to view the live queue.</p>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl mb-4">
          <AlertCircle size={16} className="text-rose-400 flex-shrink-0" aria-hidden="true" />
          <p className="text-sm text-rose-400 min-w-0 break-words">{error}</p>
        </div>
      )}

      {loading && urls.length === 0 && !error && (
        <div role="status" className="flex items-center justify-center gap-2.5 py-16 text-sm text-slate-400">
          <RefreshCw size={16} className="animate-spin text-indigo-400" aria-hidden="true" />
          <span>Loading queue…</span>
        </div>
      )}

      {loaded && urls.length === 0 && !error && (
        <div className="flex flex-col items-center justify-center py-20 text-center">
          <div className="p-4 bg-slate-800 rounded-xl mb-4" aria-hidden="true"><List size={28} className="text-slate-400" /></div>
          <p className="text-slate-400 text-sm font-medium">Queue is empty</p>
          <p className="text-slate-500 text-xs mt-1">Use "Add to Queue" from Command Center or Submit New Space.</p>
        </div>
      )}

      {urls.length > 0 && (
        <ol aria-label="Batch queue URLs" className="space-y-2">
          {urls.map((url, i) => {
            const platform = detectPlatform(url);
            return (
              <li key={`${url}-${i}`} className="flex items-center gap-3 p-3.5 bg-slate-900 border border-slate-800 rounded-xl">
                <span className="flex-shrink-0 w-6 h-6 flex items-center justify-center bg-slate-800 rounded-full text-[11px] font-bold text-slate-400">
                  {i + 1}
                </span>
                <span className={`flex-shrink-0 flex items-center gap-1 text-[11px] font-medium ${platform.color}`}>
                  <span aria-hidden="true" className="inline-flex items-center">{platform.icon}</span> {platform.label}
                </span>
                <span title={url} className="flex-1 min-w-0 text-sm text-slate-300 font-mono truncate">{url}</span>
              </li>
            );
          })}
        </ol>
      )}

      <p className="mt-6 text-[11px] text-slate-500">
        Reordering or removing individual entries isn't supported yet — edit{' '}
        <code className="text-slate-400">batch_queue.txt</code> directly on GitHub for now.
      </p>
    </div>
  );
};

export default LiveQueuePanel;
