import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  CheckCircle2,
  Copy,
  Globe,
  HardDrive,
  Laptop,
  Loader2,
  RefreshCw,
  Send,
  Users,
} from 'lucide-react';
import type { SiteAnalyticsResponse } from '../server/siteAnalyticsMiddleware';

function formatBytes(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatShortDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function formatRelativeTime(iso: string): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

const SiteAnalyticsPanel: React.FC = () => {
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [data, setData] = useState<SiteAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sendingDigest, setSendingDigest] = useState(false);
  const [digestFeedback, setDigestFeedback] = useState<{ text: string; isError?: boolean } | null>(null);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const [retryingKey, setRetryingKey] = useState<string | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<{ text: string; isError?: boolean } | null>(null);

  const loadAnalytics = useCallback(async (windowDays: 1 | 7 | 30) => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/admin/site-analytics?days=${windowDays}`, { cache: 'no-store' });
      const json = (await res.json()) as SiteAnalyticsResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
    } catch (err) {
      setError((err as Error).message || 'Could not load site analytics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAnalytics(days);
  }, [days, loadAnalytics]);

  const handleSendDigest = async () => {
    setSendingDigest(true);
    setDigestFeedback(null);
    try {
      const res = await fetch('/api/admin/site-analytics/send-digest', { method: 'POST' });
      const json = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      setDigestFeedback({
        text: json.message || json.error || (json.ok ? 'Daily digest sent!' : 'Digest not configured.'),
        isError: !json.ok,
      });
    } catch (err) {
      setDigestFeedback({ text: (err as Error).message, isError: true });
    } finally {
      setSendingDigest(false);
    }
  };

  const handleCopyDigest = async () => {
    if (!data?.digestPreview) return;
    try {
      await navigator.clipboard.writeText(data.digestPreview);
      setCopiedDigest(true);
      window.setTimeout(() => setCopiedDigest(false), 1800);
    } catch {}
  };

  const handleRetryFailed = async (spaceId?: string) => {
    const key = spaceId || 'all';
    setRetryingKey(key);
    setRetryFeedback(null);
    try {
      const res = await fetch('/api/admin/site-analytics/retry-failed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spaceId ? { spaceId } : {}),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        retried?: number;
        results?: Array<{ ok: boolean; title: string; detail: string }>;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setRetryFeedback({ text: json.error || `Retry failed (HTTP ${res.status})`, isError: true });
      } else {
        const okCount = (json.results || []).filter(r => r.ok).length;
        setRetryFeedback({
          text: okCount > 0 ? `Queued ${okCount} Space${okCount === 1 ? '' : 's'} for automatic recovery.` : 'No eligible failed jobs to retry.',
        });
        void loadAnalytics(days);
      }
    } catch (err) {
      setRetryFeedback({ text: (err as Error).message, isError: true });
    } finally {
      setRetryingKey(null);
    }
  };

  const maxDailyVisits = useMemo(() => {
    if (!data?.traffic.daily.length) return 1;
    return Math.max(1, ...data.traffic.daily.map(d => d.visits));
  }, [data]);

  const rangeLabel = days === 1 ? 'Last 24h' : `Last ${days} days`;

  return (
    <div className="h-full overflow-y-auto bg-slate-950 text-slate-100">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800/80 pb-5">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400">
                <BarChart3 size={18} />
              </div>
              <h2 className="text-xl font-bold text-white tracking-tight">spacepipe.app Analytics</h2>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-400">
                Local Admin Only
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1.5">
              Live visitor traffic from Cloudflare Web Analytics and account activity from your public cloud database.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex items-center bg-slate-900 border border-slate-800 rounded-lg p-1">
              {([
                { value: 1 as const, label: '24h' },
                { value: 7 as const, label: '7d' },
                { value: 30 as const, label: '30d' },
              ]).map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setDays(opt.value)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    days === opt.value
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void loadAnalytics(days)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              Refresh
            </button>
          </div>
        </div>

        {error && (
          <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-sm flex items-start gap-2.5">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {loading && !data ? (
          <div className="py-20 flex flex-col items-center justify-center gap-3 text-slate-400">
            <Loader2 size={24} className="animate-spin text-indigo-400" />
            <p className="text-sm">Loading live numbers from Cloudflare…</p>
          </div>
        ) : data ? (
          <>
            {(data.rumError || data.d1Error) && (
              <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs space-y-1">
                {data.rumError && <p>Traffic notice: {data.rumError}</p>}
                {data.d1Error && <p>Database notice: {data.d1Error}</p>}
              </div>
            )}

            {/* Primary KPI Row */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>Visits ({rangeLabel})</span>
                  <Globe size={14} className="text-indigo-400" />
                </div>
                <p className="text-2xl font-bold text-white mt-2 font-mono">
                  {data.traffic.visits.toLocaleString()}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  {data.traffic.pageViews.toLocaleString()} page views
                </p>
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>Signed-Up Users</span>
                  <Users size={14} className="text-emerald-400" />
                </div>
                <p className="text-2xl font-bold text-white mt-2 font-mono">
                  {data.cloud.totalUsers.toLocaleString()}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  +{data.cloud.newUsers} new · {data.cloud.activeUsers7d} active (7d)
                </p>
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>Saved Spaces</span>
                  <HardDrive size={14} className="text-sky-400" />
                </div>
                <p className="text-2xl font-bold text-white mt-2 font-mono">
                  {data.cloud.totalSpaces.toLocaleString()}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  +{data.cloud.newSpaces} new · {formatBytes(data.cloud.totalStorageBytes)} stored
                </p>
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>Pipeline Health</span>
                  <Activity
                    size={14}
                    className={data.cloud.failedJobsWindow > 0 ? 'text-amber-400' : 'text-emerald-400'}
                  />
                </div>
                <p className="text-2xl font-bold text-white mt-2 font-mono">
                  {data.cloud.failedJobsWindow}
                  <span className="text-sm font-normal text-slate-400 ml-1.5">failed</span>
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  {data.cloud.transcriptionsCompleted} transcribed · {data.cloud.inFlightJobs} running
                </p>
              </div>
            </div>

            {/* Daily Traffic Chart + Daily Digest Card */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div className="lg:col-span-2 p-5 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-sm font-semibold text-white">Daily Visits ({rangeLabel})</h3>
                  <span className="text-xs text-slate-400">Updated {formatRelativeTime(data.generatedAt)}</span>
                </div>

                {data.traffic.daily.length === 0 ? (
                  <p className="text-xs text-slate-500 py-10 text-center">No visit events recorded in this period yet.</p>
                ) : (
                  <div className="flex items-end gap-1.5 h-40 pt-4">
                    {data.traffic.daily.map(day => {
                      const heightPct = Math.max(8, Math.round((day.visits / maxDailyVisits) * 100));
                      return (
                        <div
                          key={day.date}
                          className="flex-1 min-w-[14px] flex flex-col items-center gap-1.5 h-full justify-end group"
                          title={`${day.date}: ${day.visits} visits, ${day.pageViews} page views`}
                        >
                          <span className="text-[10px] font-mono text-slate-400 opacity-0 group-hover:opacity-100 transition-opacity">
                            {day.visits}
                          </span>
                          <div
                            className="w-full max-w-[36px] rounded-t-md bg-indigo-500/80 group-hover:bg-indigo-400 transition-colors"
                            style={{ height: `${heightPct}%` }}
                          />
                          <span className="text-[10px] text-slate-500 truncate max-w-full">
                            {day.date.slice(5)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Daily Morning Summary & Alerts */}
              <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 flex flex-col justify-between gap-4">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                      <Bell size={14} className="text-amber-400" />
                      Daily Digest &amp; Alerts
                    </h3>
                    <span
                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${
                        data.alertsConfigured.discord || data.alertsConfigured.email
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                      }`}
                    >
                      {data.alertsConfigured.discord || data.alertsConfigured.email ? 'Connected' : 'Ready to Connect'}
                    </span>
                  </div>

                  <pre className="mt-2 p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] leading-relaxed text-slate-300 font-mono whitespace-pre-wrap">
                    {data.digestPreview}
                  </pre>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleSendDigest}
                      disabled={sendingDigest}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {sendingDigest ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                      Send Digest Now
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyDigest}
                      className="inline-flex items-center gap-1 px-3 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer"
                    >
                      {copiedDigest ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />}
                      {copiedDigest ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  {digestFeedback && (
                    <p className={`text-[11px] ${digestFeedback.isError ? 'text-amber-300' : 'text-emerald-300'}`}>
                      {digestFeedback.text}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Traffic Breakdown Row */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-3">Top Pages</h3>
                {data.traffic.topPaths.length === 0 ? (
                  <p className="text-xs text-slate-500">No page data yet.</p>
                ) : (
                  <div className="space-y-2">
                    {data.traffic.topPaths.slice(0, 6).map(item => (
                      <div key={item.path} className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono text-slate-200 truncate">{item.path}</span>
                        <span className="font-mono text-indigo-300 shrink-0">{item.visits}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-3 flex items-center gap-1.5">
                  <Laptop size={12} /> Devices &amp; Referrers
                </h3>
                <div className="space-y-2">
                  {data.traffic.devices.map(d => (
                    <div key={d.device} className="flex items-center justify-between gap-2 text-xs">
                      <span className="capitalize text-slate-200">{d.device}</span>
                      <span className="font-mono text-emerald-300">{d.visits}</span>
                    </div>
                  ))}
                  {data.traffic.referrers.length > 0 && (
                    <div className="pt-2 mt-2 border-t border-slate-800 space-y-1.5">
                      {data.traffic.referrers.slice(0, 4).map(r => (
                        <div key={r.host} className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-slate-400 truncate">{r.host}</span>
                          <span className="font-mono text-slate-300 shrink-0">{r.visits}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-3">Top Countries</h3>
                {data.traffic.topCountries.length === 0 ? (
                  <p className="text-xs text-slate-500">No country data yet.</p>
                ) : (
                  <div className="space-y-2">
                    {data.traffic.topCountries.slice(0, 6).map(c => (
                      <div key={c.country} className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-slate-200 truncate">{c.country}</span>
                        <span className="font-mono text-sky-300 shrink-0">{c.visits}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Users & Failed Jobs */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <h3 className="text-sm font-semibold text-white mb-3">
                  Signed-Up Accounts ({data.cloud.totalUsers})
                </h3>
                {data.cloud.recentUsers.length === 0 ? (
                  <p className="text-xs text-slate-500">No signed-up users yet.</p>
                ) : (
                  <div className="divide-y divide-slate-800/80">
                    {data.cloud.recentUsers.map(u => (
                      <div key={u.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0">
                          <p className="font-medium text-slate-100 truncate">{u.displayName}</p>
                          <p className="text-slate-400 truncate">{u.email}</p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="font-mono text-slate-200">
                            {u.spaceCount} {u.spaceCount === 1 ? 'Space' : 'Spaces'} · {formatBytes(u.storageBytes)}
                          </p>
                          <p className="text-slate-500">
                            Seen {formatRelativeTime(u.lastLoginAt)} · Joined {formatShortDate(u.createdAt)}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
                <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      Recent Failed Jobs ({data.cloud.totalFailedJobs} all-time)
                    </h3>
                    {(data.cloud.pendingRetriesCount > 0 || data.cloud.liveWaitCount > 0) && (
                      <p className="text-[11px] text-sky-300 mt-0.5">
                        {data.cloud.pendingRetriesCount > 0 ? `${data.cloud.pendingRetriesCount} auto-retrying` : ''}
                        {data.cloud.pendingRetriesCount > 0 && data.cloud.liveWaitCount > 0 ? ' · ' : ''}
                        {data.cloud.liveWaitCount > 0 ? `${data.cloud.liveWaitCount} waiting for live Space` : ''}
                      </p>
                    )}
                  </div>
                  {data.cloud.recentFailedJobs.some(j => j.retryable) && (
                    <button
                      type="button"
                      onClick={() => void handleRetryFailed()}
                      disabled={retryingKey !== null}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {retryingKey === 'all' ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                      Retry All Failed
                    </button>
                  )}
                </div>
                {retryFeedback && (
                  <p className={`text-[11px] mb-2.5 ${retryFeedback.isError ? 'text-rose-300' : 'text-emerald-300'}`}>
                    {retryFeedback.text}
                  </p>
                )}
                {data.cloud.recentFailedJobs.length === 0 ? (
                  <p className="text-xs text-emerald-400 py-4">Zero failed jobs — everything is clean.</p>
                ) : (
                  <div className="divide-y divide-slate-800/80 max-h-72 overflow-y-auto pr-1">
                    {data.cloud.recentFailedJobs.map(j => (
                      <div key={j.id} className="py-2.5 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono uppercase text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 shrink-0">
                              {j.jobType}
                            </span>
                            <span className="text-slate-300 font-medium truncate">{j.spaceTitle}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-slate-500">{formatRelativeTime(j.createdAt)}</span>
                            {j.retryable && (
                              <button
                                type="button"
                                onClick={() => void handleRetryFailed(j.spaceId)}
                                disabled={retryingKey !== null}
                                className="px-2 py-0.5 text-[10px] font-semibold rounded bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white border border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
                              >
                                {retryingKey === j.spaceId ? 'Retrying…' : 'Retry'}
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="text-slate-400 break-words">{j.errorMessage}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};

export default SiteAnalyticsPanel;
