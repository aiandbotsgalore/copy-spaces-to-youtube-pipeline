import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  ListChecks,
  Loader,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  CloudWatcher,
  createCloudWatcher,
  deleteCloudWatcher,
  listCloudWatchers,
  scanCloudWatchersNow,
  updateCloudWatcher,
} from '../utils/cloudApi';

interface CloudWatchersPanelProps {
  onSpacesQueued?: () => void;
}

function formatTimeAgo(iso: string | null): string {
  if (!iso) return 'Not checked yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const CloudWatchersPanel: React.FC<CloudWatchersPanelProps> = ({ onSpacesQueued }) => {
  const [watchers, setWatchers] = useState<CloudWatcher[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [listUrl, setListUrl] = useState('');
  const [label, setLabel] = useState('');
  const [filterHandles, setFilterHandles] = useState('');
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await listCloudWatchers();
      setWatchers(data.watchers || []);
    } catch (e) {
      setNotice({ kind: 'error', text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!listUrl.trim()) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await createCloudWatcher({
        listUrl: listUrl.trim(),
        label: label.trim() || undefined,
        filterHandles: filterHandles.trim() || undefined,
      });
      setListUrl('');
      setLabel('');
      setFilterHandles('');
      setNotice({
        kind: 'success',
        text: `Watcher added! Verified public X List (${res.discoveredOnCheck} recent Space${res.discoveredOnCheck === 1 ? '' : 's'} visible). Auto-checks every 10 minutes with zero X cookies.`,
      });
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (w: CloudWatcher) => {
    setNotice(null);
    try {
      await updateCloudWatcher(w.id, { enabled: !w.enabled });
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    }
  };

  const handleDelete = async (w: CloudWatcher) => {
    setNotice(null);
    try {
      await deleteCloudWatcher(w.id);
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    }
  };

  const handleScanNow = async () => {
    setScanning(true);
    setNotice(null);
    try {
      const summary = await scanCloudWatchersNow();
      setNotice({
        kind: 'success',
        text:
          summary.spacesQueued > 0
            ? `Queued ${summary.spacesQueued} new Space${summary.spacesQueued === 1 ? '' : 's'} for download!`
            : `Checked ${summary.listsFetched} list${summary.listsFetched === 1 ? '' : 's'} (${summary.spacesDiscovered} Space${summary.spacesDiscovered === 1 ? '' : 's'} seen) — no new finished replays to download yet.`,
      });
      if (summary.spacesQueued > 0) {
        onSpacesQueued?.();
      }
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-5">
      <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <div className="flex items-center gap-2">
              <Radio size={15} className="text-emerald-400" />
              <h3 className="text-sm font-bold text-white">Zero-Cookie Auto-Watch (Public X Lists)</h3>
            </div>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              Add any <strong>Public X List</strong> containing the accounts you want to follow. SpacePipe checks every 10 minutes with <strong>no X login or cookies</strong> and downloads finished Spaces straight into your Library and podcast RSS feed.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleScanNow()}
            disabled={scanning || watchers.filter(w => w.enabled).length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-200 border border-slate-700 cursor-pointer disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
            <span>{scanning ? 'Scanning…' : 'Scan Now'}</span>
          </button>
        </div>

        <form onSubmit={handleAdd} className="space-y-3 pt-1">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2 space-y-1">
              <label htmlFor="cloud-watcher-url" className="block text-[11px] font-semibold text-slate-300">
                Public X List Link or ID <span className="text-rose-400">*</span>
              </label>
              <input
                id="cloud-watcher-url"
                type="text"
                value={listUrl}
                onChange={e => setListUrl(e.target.value)}
                placeholder="https://x.com/i/lists/1234567890"
                disabled={saving}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="cloud-watcher-label" className="block text-[11px] font-semibold text-slate-300">
                Nickname (optional)
              </label>
              <input
                id="cloud-watcher-label"
                type="text"
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder="Favorite Hosts"
                disabled={saving}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="cloud-watcher-handles" className="block text-[11px] font-semibold text-slate-300">
              Only specific @handles (optional — leave blank to download every Space posted in the List)
            </label>
            <input
              id="cloud-watcher-handles"
              type="text"
              value={filterHandles}
              onChange={e => setFilterHandles(e.target.value)}
              placeholder="@host1, @host2"
              disabled={saving}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
            />
          </div>

          <button
            type="submit"
            disabled={saving || !listUrl.trim()}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer disabled:cursor-not-allowed transition-colors"
          >
            {saving ? <Loader size={14} className="animate-spin" /> : <Plus size={14} />}
            <span>
              {saving ? 'Verifying Public X List…' : 'Add Zero-Cookie Watcher'}
            </span>
          </button>
        </form>

        {notice && (
          <div
            className={`flex items-start gap-2.5 p-3 rounded-lg border text-xs ${
              notice.kind === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
            }`}
          >
            {notice.kind === 'success' ? (
              <CheckCircle2 size={14} className="text-emerald-400 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle size={14} className="text-rose-400 shrink-0 mt-0.5" />
            )}
            <span>{notice.text}</span>
          </div>
        )}
      </section>

      <section className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 inline-flex items-center gap-1.5">
            <ListChecks size={13} className="text-indigo-400" />
            <span>Your Watchers ({watchers.length})</span>
          </h4>
        </div>

        {loading ? (
          <div className="py-6 flex items-center justify-center text-xs text-slate-400 gap-2">
            <Loader size={14} className="animate-spin" />
            <span>Loading watchers…</span>
          </div>
        ) : watchers.length === 0 ? (
          <p className="text-xs text-slate-400 py-3">
            No watchers yet. Create a free Public List on X, add the hosts you follow, and paste the List URL above.
          </p>
        ) : (
          <div className="space-y-2.5">
            {watchers.map(w => (
              <div
                key={w.id}
                className="flex items-start justify-between gap-3 p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 flex-wrap"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-white truncate">{w.label}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        w.enabled
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-slate-800 text-slate-400 border border-slate-700'
                      }`}
                    >
                      {w.enabled ? 'Active · Every 10m' : 'Paused'}
                    </span>
                    <a
                      href={w.listUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200 font-mono"
                    >
                      <span>list/{w.listId}</span>
                      <ExternalLink size={10} />
                    </a>
                  </div>
                  <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
                    <span>Last check: {formatTimeAgo(w.lastCheckedAt)}</span>
                    <span>·</span>
                    <span>{w.spacesQueuedCount} Space{w.spacesQueuedCount === 1 ? '' : 's'} queued</span>
                    {w.filterHandles.length > 0 && (
                      <>
                        <span>·</span>
                        <span className="text-slate-300">
                          Filter: {w.filterHandles.map(h => `@${h}`).join(', ')}
                        </span>
                      </>
                    )}
                  </div>
                  {w.lastError && (
                    <p className="text-[11px] text-rose-300">{w.lastError}</p>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleToggle(w)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors"
                  >
                    {w.enabled ? <Pause size={12} /> : <Play size={12} />}
                    <span>{w.enabled ? 'Pause' : 'Resume'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(w)}
                    aria-label={`Remove ${w.label}`}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer transition-colors"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
