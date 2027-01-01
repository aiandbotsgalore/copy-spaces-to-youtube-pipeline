import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AtSign,
  CheckCircle2,
  ExternalLink,
  List,
  ListChecks,
  Loader,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  CloudWatcher,
  FailedWatcherHandle,
  createCloudWatcher,
  deleteCloudWatcher,
  listCloudWatchers,
  scanCloudWatchersNow,
  updateCloudWatcher,
} from '../utils/cloudApi';

interface CloudWatchersPanelProps {
  onSpacesQueued?: () => void;
}

type WatcherInputMode = 'username' | 'list';

function formatTimeAgo(iso: string | null): string {
  if (!iso) return 'Not checked yet';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Not checked yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const CloudWatchersPanel: React.FC<CloudWatchersPanelProps> = ({ onSpacesQueued }) => {
  const [watchers, setWatchers] = useState<CloudWatcher[]>([]);
  const [usernameWatchEnabled, setUsernameWatchEnabled] = useState<boolean>(true);
  const [inputMode, setInputMode] = useState<WatcherInputMode>('username');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [removingHandleKey, setRemovingHandleKey] = useState<string | null>(null);
  const [busyWatcherId, setBusyWatcherId] = useState<string | null>(null);

  const [usernameInput, setUsernameInput] = useState('');
  const [listUrl, setListUrl] = useState('');
  const [label, setLabel] = useState('');
  const [filterHandles, setFilterHandles] = useState('');
  const [notice, setNotice] = useState<{
    kind: 'success' | 'warning' | 'error';
    text: string;
    failedHandles?: FailedWatcherHandle[];
    suggestListFallback?: boolean;
  } | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const load = useCallback(async (opts?: { preserveNotice?: boolean }) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const data = await listCloudWatchers();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setWatchers(data.watchers || []);
      if (typeof data.usernameWatchEnabled === 'boolean') {
        setUsernameWatchEnabled(data.usernameWatchEnabled);
      }
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!opts?.preserveNotice) {
        setNotice({ kind: 'error', text: (e as Error).message });
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  const isListFallbackCode = (code?: string) =>
    code === 'service_not_configured' || code === 'service_cookie_expired' || code === 'list_full';

  const isWatcherBusy = (id: string) =>
    busyWatcherId === id || Boolean(removingHandleKey?.startsWith(`${id}:`));

  const mergeHandleInputs = (groups: string[]): string => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rawItem of groups) {
      const clean = rawItem.trim().replace(/^@+/, '').trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key)) continue;
      seen.add(key);
      out.push(`@${clean}`);
    }
    return out.join(', ');
  };

  const submitHandles = async (rawInput: string, preserveHandles: string[] = []) => {
    const raw = rawInput.trim();
    if (!raw || saving) return;
    setSaving(true);
    setNotice(null);
    let preserveNotice = false;
    try {
      const res = await createCloudWatcher({ handles: raw });
      preserveNotice = true;
      if (res.mode === 'list') {
        setUsernameInput('');
        setNotice({
          kind: 'success',
          text: `Public X List watcher added! (${res.discoveredOnCheck} recent Space${res.discoveredOnCheck === 1 ? '' : 's'} visible). Auto-checks every 10 minutes with zero X cookies.`,
        });
      } else {
        const added = res.addedHandles || [];
        const already = res.alreadyTrackedHandles || [];
        const failed = res.failedHandles || [];
        const successPrefix = added.length > 0
          ? `Now watching ${added.map(h => `@${h}`).join(', ')}`
          : already.length > 0
            ? `${already.map(h => `@${h}`).join(', ')} ${already.length === 1 ? 'is' : 'are'} already in your watch list`
            : 'Watcher updated';

        if (failed.length > 0) {
          // Keep failed handles (plus any unretried handles from a previous batch) so the user can fix typos or retry cleanly.
          setUsernameInput(mergeHandleInputs([...preserveHandles, ...failed.map(f => f.handle)]));
          setNotice({
            kind: 'warning',
            text: `${successPrefix} — ${failed.length} account${failed.length === 1 ? '' : 's'} could not be added:`,
            failedHandles: failed,
            suggestListFallback: failed.some(f => isListFallbackCode(f.code)),
          });
        } else {
          setUsernameInput(mergeHandleInputs(preserveHandles));
          setNotice({
            kind: 'success',
            text: `${successPrefix}. SpacePipe checks every 10 minutes with zero X cookies and downloads finished Spaces straight into your Library.`,
          });
        }
      }
      await load({ preserveNotice });
    } catch (err) {
      const typedErr = err as Error & { code?: string; failedHandles?: FailedWatcherHandle[] };
      const failed = Array.isArray(typedErr.failedHandles) ? typedErr.failedHandles : undefined;
      if (preserveHandles.length > 0 && failed) {
        setUsernameInput(mergeHandleInputs([...preserveHandles, ...failed.map(f => f.handle)]));
      }
      const suggestListFallback =
        isListFallbackCode(typedErr.code) || Boolean(failed?.some(f => isListFallbackCode(f.code)));
      setNotice({
        kind: 'error',
        text: typedErr.message,
        failedHandles: failed && failed.length > 1 ? failed : failed?.length === 1 && failed[0].retryable ? failed : undefined,
        suggestListFallback,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleAddUsername = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitHandles(usernameInput);
  };

  const handleAddList = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!listUrl.trim() || saving) return;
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
        text: `Public X List watcher added! Verified (${res.discoveredOnCheck} recent Space${res.discoveredOnCheck === 1 ? '' : 's'} visible). Auto-checks every 10 minutes with zero X cookies.`,
      });
      await load({ preserveNotice: true });
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (w: CloudWatcher) => {
    if (isWatcherBusy(w.id)) return;
    setBusyWatcherId(w.id);
    setNotice(null);
    try {
      await updateCloudWatcher(w.id, { enabled: !w.enabled });
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusyWatcherId(null);
    }
  };

  const handleDelete = async (w: CloudWatcher) => {
    if (isWatcherBusy(w.id)) return;
    setBusyWatcherId(w.id);
    setNotice(null);
    try {
      await deleteCloudWatcher(w.id);
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusyWatcherId(null);
    }
  };

  const handleRemoveSingleHandle = async (w: CloudWatcher, handleToRemove: string) => {
    if (isWatcherBusy(w.id)) return;
    const key = `${w.id}:${handleToRemove}`;
    setRemovingHandleKey(key);
    setNotice(null);
    try {
      const remaining = w.filterHandles.filter(h => h.toLowerCase() !== handleToRemove.toLowerCase());
      if (remaining.length === 0) {
        await deleteCloudWatcher(w.id);
      } else {
        await updateCloudWatcher(w.id, { filterHandles: remaining.join(',') });
      }
      await load();
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setRemovingHandleKey(null);
    }
  };

  const handleScanNow = async () => {
    if (scanning) return;
    setScanning(true);
    setNotice(null);
    try {
      const summary = await scanCloudWatchersNow();
      setNotice({
        kind: 'success',
        text:
          summary.spacesQueued > 0
            ? `Queued ${summary.spacesQueued} new Space${summary.spacesQueued === 1 ? '' : 's'} for download!`
            : `Checked your watchers (${summary.spacesDiscovered} Space${summary.spacesDiscovered === 1 ? '' : 's'} seen) — no new finished replays to download yet.`,
      });
      if (summary.spacesQueued > 0) {
        onSpacesQueued?.();
      }
      await load({ preserveNotice: true });
    } catch (err) {
      setNotice({ kind: 'error', text: (err as Error).message });
    } finally {
      setScanning(false);
    }
  };

  const managedWatchers = watchers.filter(w => w.isManagedList);
  const customListWatchers = watchers.filter(w => !w.isManagedList);
  const totalTrackedCount =
    managedWatchers.reduce((sum, w) => sum + w.filterHandles.length, 0) + customListWatchers.length;

  return (
    <div className="space-y-5">
      <section className="p-5 md:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
        <div className="flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Radio size={15} className="text-emerald-400 shrink-0" />
              <h3 className="text-sm font-bold text-white">Auto-Watch X Accounts</h3>
            </div>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              Track public X accounts or Public X Lists with <strong>no X login or cookies</strong>. SpacePipe checks every 10 minutes and automatically saves finished Spaces to your Library and RSS feed.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleScanNow()}
            disabled={scanning || watchers.filter(w => w.enabled).length === 0}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] sm:min-h-0 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-200 border border-slate-700 cursor-pointer disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
            <span>{scanning ? 'Scanning…' : 'Scan Now'}</span>
          </button>
        </div>

        {/* Mode toggle: @Username (primary) vs Public X List (fallback) */}
        <div
          role="tablist"
          aria-label="Auto-watch source type"
          className="grid grid-cols-2 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-lg"
        >
          <button
            id="cloud-watcher-tab-username"
            type="button"
            role="tab"
            aria-selected={inputMode === 'username'}
            aria-controls="cloud-watcher-panel-username"
            onClick={() => {
              setInputMode('username');
              setNotice(null);
            }}
            className={`flex items-center justify-center gap-1.5 py-2.5 sm:py-2 px-3 min-h-[40px] sm:min-h-0 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              inputMode === 'username'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <AtSign size={13} />
            <span>Track @Username</span>
          </button>
          <button
            id="cloud-watcher-tab-list"
            type="button"
            role="tab"
            aria-selected={inputMode === 'list'}
            aria-controls="cloud-watcher-panel-list"
            onClick={() => {
              setInputMode('list');
              setNotice(null);
            }}
            className={`flex items-center justify-center gap-1.5 py-2.5 sm:py-2 px-3 min-h-[40px] sm:min-h-0 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              inputMode === 'list'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <List size={13} />
            <span>Public X List</span>
          </button>
        </div>

        {inputMode === 'username' ? (
          <form
            id="cloud-watcher-panel-username"
            role="tabpanel"
            aria-labelledby="cloud-watcher-tab-username"
            onSubmit={handleAddUsername}
            className="space-y-3 pt-1"
          >
            {!loading && !usernameWatchEnabled && (
              <div className="flex items-start justify-between gap-3 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
                <div className="flex items-start gap-2">
                  <AlertCircle size={14} className="text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    Direct <strong>@username</strong> watching is being connected right now. You can use a <strong>Public X List</strong> immediately with zero cookies.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInputMode('list');
                    setNotice(null);
                  }}
                  className="shrink-0 px-3 py-2 sm:px-2.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md bg-amber-500/20 hover:bg-amber-500/30 text-amber-100 font-semibold transition-colors cursor-pointer"
                >
                  Use Public List →
                </button>
              </div>
            )}

            <div className="space-y-1">
              <label htmlFor="cloud-watcher-username" className="block text-[11px] font-semibold text-slate-300">
                X Username or Profile Link <span className="text-rose-400">*</span>
              </label>
              <input
                id="cloud-watcher-username"
                type="text"
                autoComplete="off"
                aria-describedby="cloud-watcher-username-help"
                value={usernameInput}
                onChange={e => {
                  setUsernameInput(e.target.value);
                  if (notice) setNotice(null);
                }}
                placeholder="@host1, @host2 or https://x.com/username"
                disabled={saving}
                className="w-full px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white font-mono placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
              />
              <p id="cloud-watcher-username-help" className="text-[11px] text-slate-400">
                Separate multiple handles with commas or spaces (up to 10 at once). Works for any public X account.
              </p>
            </div>

            <button
              type="submit"
              disabled={saving || !usernameInput.trim()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer disabled:cursor-not-allowed transition-colors"
            >
              {saving ? <Loader size={14} className="animate-spin" /> : <Plus size={14} />}
              <span>{saving ? 'Adding X Account…' : 'Add @Username Watcher'}</span>
            </button>
          </form>
        ) : (
          <form
            id="cloud-watcher-panel-list"
            role="tabpanel"
            aria-labelledby="cloud-watcher-tab-list"
            onSubmit={handleAddList}
            className="space-y-3 pt-1"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <p className="text-[11px] text-slate-400">
                Paste any Public X List to watch everyone in it with zero X login or cookies.
              </p>
              <a
                href="https://x.com/i/lists/create"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-300 hover:text-indigo-200 transition-colors"
              >
                <span>Create a Public List on X</span>
                <ExternalLink size={11} />
              </a>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2 space-y-1">
                <label htmlFor="cloud-watcher-url" className="block text-[11px] font-semibold text-slate-300">
                  Public X List Link or ID <span className="text-rose-400">*</span>
                </label>
                <input
                  id="cloud-watcher-url"
                  type="text"
                  autoComplete="off"
                  value={listUrl}
                  onChange={e => {
                    setListUrl(e.target.value);
                    if (notice) setNotice(null);
                  }}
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
                  onChange={e => {
                    setLabel(e.target.value);
                    if (notice) setNotice(null);
                  }}
                  placeholder="Favorite Hosts"
                  disabled={saving}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="cloud-watcher-handles" className="block text-[11px] font-semibold text-slate-300">
                Only specific @handles (optional — leave blank to download every Space in the List)
              </label>
              <input
                id="cloud-watcher-handles"
                type="text"
                value={filterHandles}
                onChange={e => {
                  setFilterHandles(e.target.value);
                  if (notice) setNotice(null);
                }}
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
              <span>{saving ? 'Verifying Public X List…' : 'Add Public X List Watcher'}</span>
            </button>
          </form>
        )}

        {notice && (() => {
          const failedList = notice.failedHandles || [];
          const retryableHandles = failedList.filter(f => f.retryable);
          const showDetailedList =
            notice.kind === 'warning' ? failedList.length > 0 : failedList.length > 1;
          const colorClasses =
            notice.kind === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
              : notice.kind === 'warning'
                ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200';
          return (
            <div
              role="status"
              aria-live="polite"
              className={`space-y-2.5 p-3 rounded-lg border text-xs ${colorClasses}`}
            >
              <div className="flex items-start justify-between gap-2.5 flex-wrap">
                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                  {notice.kind === 'success' ? (
                    <CheckCircle2 size={14} className="text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle
                      size={14}
                      className={`${notice.kind === 'warning' ? 'text-amber-400' : 'text-rose-400'} shrink-0 mt-0.5`}
                    />
                  )}
                  <span className="break-words">{notice.text}</span>
                </div>
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  {retryableHandles.length > 0 && inputMode === 'username' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        const unretried = failedList.filter(f => !f.retryable).map(f => f.handle);
                        void submitHandles(
                          retryableHandles.map(f => `@${f.handle}`).join(', '),
                          unretried
                        );
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 sm:px-2.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-100 font-semibold transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <RefreshCw size={11} className={saving ? 'animate-spin' : ''} />
                      <span>
                        Retry failed ({retryableHandles.length})
                      </span>
                    </button>
                  )}
                  {notice.suggestListFallback && inputMode === 'username' && (
                    <button
                      type="button"
                      onClick={() => {
                        setInputMode('list');
                        setNotice(null);
                      }}
                      className="px-3 py-2 sm:px-2.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 font-semibold transition-colors cursor-pointer"
                    >
                      Switch to Public X List →
                    </button>
                  )}
                </div>
              </div>
              {showDetailedList && (
                <ul className="pl-6 space-y-1 text-[11px] opacity-95">
                  {failedList.map(item => (
                    <li key={item.handle} className="break-words">
                      <span className="font-mono font-semibold">@{item.handle}</span>
                      <span> — {item.error}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })()}
      </section>

      <section className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 inline-flex items-center gap-1.5">
            <ListChecks size={13} className="text-indigo-400" />
            <span>Your Watchers ({totalTrackedCount})</span>
          </h4>
        </div>

        {loading ? (
          <div className="py-6 flex items-center justify-center text-xs text-slate-400 gap-2">
            <Loader size={14} className="animate-spin" />
            <span>Loading watchers…</span>
          </div>
        ) : totalTrackedCount === 0 ? (
          <p className="text-xs text-slate-400 py-3">
            No watchers yet. Enter an X <strong>@username</strong> above (or paste a Public X List) to automatically save finished Spaces every 10 minutes.
          </p>
        ) : (
          <div className="space-y-3">
            {managedWatchers.map(w => (
              <div
                key={w.id}
                className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-white">Tracked X Accounts</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        w.enabled
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-slate-800 text-slate-400 border border-slate-700'
                      }`}
                    >
                      {w.enabled ? 'Active · Every 10m' : 'Paused'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isWatcherBusy(w.id)}
                      onClick={() => void handleToggle(w)}
                      className="inline-flex items-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[38px] sm:min-h-0 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-medium cursor-pointer disabled:cursor-not-allowed transition-colors"
                    >
                      {w.enabled ? <Pause size={12} /> : <Play size={12} />}
                      <span>{w.enabled ? 'Pause' : 'Resume'}</span>
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {w.filterHandles.map(handle => {
                    const removing = removingHandleKey === `${w.id}:${handle}`;
                    return (
                      <span
                        key={handle}
                        className="inline-flex items-center gap-1 pl-3 pr-1 py-1 sm:pl-2.5 sm:pr-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                      >
                        <a
                          href={`https://x.com/${handle}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="py-1 sm:py-0 hover:text-indigo-300 transition-colors"
                        >
                          @{handle}
                        </a>
                        <button
                          type="button"
                          disabled={isWatcherBusy(w.id)}
                          onClick={() => void handleRemoveSingleHandle(w, handle)}
                          aria-label={`Remove @${handle}`}
                          className="inline-flex items-center justify-center min-w-[30px] min-h-[30px] sm:min-w-0 sm:min-h-0 p-1 sm:p-0.5 rounded-md text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                          {removing ? <Loader size={12} className="animate-spin" /> : <X size={13} />}
                        </button>
                      </span>
                    );
                  })}
                </div>

                <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
                  <span>Last check: {formatTimeAgo(w.lastCheckedAt)}</span>
                  <span>·</span>
                  <span>{w.spacesQueuedCount} Space{w.spacesQueuedCount === 1 ? '' : 's'} queued</span>
                </div>
                {w.lastError && <p className="text-[11px] text-rose-300">{w.lastError}</p>}
              </div>
            ))}

            {customListWatchers.map(w => (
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
                    {w.listUrl && /^https?:\/\//i.test(w.listUrl) && (
                      <a
                        href={w.listUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200 font-mono"
                      >
                        <span>list/{w.listId}</span>
                        <ExternalLink size={10} />
                      </a>
                    )}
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
                  {w.lastError && <p className="text-[11px] text-rose-300">{w.lastError}</p>}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={isWatcherBusy(w.id)}
                    onClick={() => void handleToggle(w)}
                    className="inline-flex items-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[38px] sm:min-h-0 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-medium cursor-pointer disabled:cursor-not-allowed transition-colors"
                  >
                    {w.enabled ? <Pause size={12} /> : <Play size={12} />}
                    <span>{w.enabled ? 'Pause' : 'Resume'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isWatcherBusy(w.id)}
                    onClick={() => void handleDelete(w)}
                    aria-label={`Remove ${w.label}`}
                    className="inline-flex items-center justify-center min-w-[38px] min-h-[38px] sm:min-w-0 sm:min-h-0 p-2 sm:p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed transition-colors"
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
