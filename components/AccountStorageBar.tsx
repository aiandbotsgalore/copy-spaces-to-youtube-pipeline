import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, HardDrive, LogOut, Settings, Trash2 } from 'lucide-react';
import { CloudFeeds, CloudUser, formatStorageBytes } from '../utils/cloudApi';

interface AccountStorageBarProps {
  user: CloudUser;
  feeds: CloudFeeds | null;
  onLogout: () => void;
  onOpenSettings?: () => void;
  onDeleteAccount?: () => Promise<void>;
  compact?: boolean;
}

function safeByteCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export const AccountStorageBar: React.FC<AccountStorageBarProps> = ({
  user,
  feeds,
  onLogout,
  onOpenSettings,
  onDeleteAccount,
  compact = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const copyTimerRef = useRef<number | null>(null);
  const deletingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setCopied(false);
    setCopyError('');
    setConfirmDelete(false);
    setDeleteError('');
    setDeleting(false);
    deletingRef.current = false;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [user.id]);

  const used = safeByteCount(user.storageUsedBytes);
  const reserved = safeByteCount(user.storageReservedBytes);

  const handleCopyRss = () => {
    if (!feeds?.podcast) return;
    setCopyError('');
    if (!navigator.clipboard?.writeText) {
      setCopyError('Clipboard unavailable. Copy your RSS link from Podcast Feeds.');
      return;
    }
    navigator.clipboard.writeText(feeds.podcast).then(
      () => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
          copyTimerRef.current = null;
        }, 1800);
      },
      () => {
        if (!mountedRef.current) return;
        setCopied(false);
        setCopyError('Could not copy RSS link. Please allow clipboard access and try again.');
      }
    );
  };

  const handleConfirmDelete = async () => {
    if (!onDeleteAccount || deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteError('');
    try {
      await onDeleteAccount();
      if (!mountedRef.current) return;
      setConfirmDelete(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setDeleteError((err as Error)?.message || 'Could not delete account right now. Please try again.');
    } finally {
      deletingRef.current = false;
      if (mountedRef.current) {
        setDeleting(false);
      }
    }
  };

  if (compact) {
    return (
      <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium truncate">
            <HardDrive size={12} className="text-indigo-400 shrink-0" aria-hidden="true" />
            <span className="truncate">{user.displayName || user.email}</span>
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                title="Account & Settings"
                aria-label="Account & Settings"
                className="inline-flex items-center justify-center w-8 h-8 md:w-6 md:h-6 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                <Settings size={14} className="md:w-3 md:h-3" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={onLogout}
              title="Sign out"
              aria-label="Sign out"
              className="inline-flex items-center justify-center w-8 h-8 md:w-6 md:h-6 rounded-md text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <LogOut size={14} className="md:w-3 md:h-3" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span>
            {formatStorageBytes(used + reserved)} saved · Unlimited
          </span>
          {feeds?.podcast && (
            <button
              type="button"
              onClick={handleCopyRss}
              className="inline-flex items-center gap-1 px-2 py-1 md:px-0 md:py-0 min-h-[36px] md:min-h-0 rounded text-indigo-300 hover:text-indigo-200 hover:bg-indigo-500/10 md:hover:bg-transparent transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              {copied ? <Check size={10} aria-hidden="true" /> : <Copy size={10} aria-hidden="true" />}
              <span>{copied ? 'Copied' : 'RSS'}</span>
            </button>
          )}
        </div>
        {copyError && (
          <p role="alert" className="text-[10px] text-amber-300 leading-snug">
            {copyError}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0">
          {user.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={user.displayName || user.email}
              referrerPolicy="no-referrer"
              className="w-9 h-9 rounded-full ring-1 ring-slate-700 shrink-0"
            />
          ) : (
            <div className="w-9 h-9 rounded-full bg-indigo-500/20 text-indigo-300 flex items-center justify-center text-sm font-bold shrink-0">
              {(user.displayName || user.email || '?').slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <p className="text-sm font-semibold text-white truncate">{user.displayName || user.email}</p>
            <p className="text-xs text-slate-400 truncate">{user.email}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <LogOut size={13} aria-hidden="true" />
          <span>Sign out</span>
        </button>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-slate-300 font-medium">
            {formatStorageBytes(used)} saved
            {reserved > 0 ? ` · ${formatStorageBytes(reserved)} active` : ''}
          </span>
          <span className="text-emerald-400 font-medium">Unlimited storage &amp; GPU transcription</span>
        </div>
        <p className="text-[11px] text-slate-400">
          Audio stays saved as long as you sign in every 60 days. Transcripts stay forever.
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/80 flex-wrap">
        {feeds?.podcast ? (
          <button
            type="button"
            onClick={handleCopyRss}
            className="min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 text-xs font-semibold cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copied ? 'Podcast RSS Copied' : 'Copy Podcast RSS Link'}</span>
          </button>
        ) : <span />}

        {onDeleteAccount && (
          confirmDelete ? (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="min-h-[40px] sm:min-h-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                {deleting ? 'Deleting…' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                onClick={() => { setConfirmDelete(false); setDeleteError(''); }}
                disabled={deleting}
                className="min-h-[40px] sm:min-h-0 px-3 py-1.5 sm:px-2 sm:py-1 rounded-lg text-slate-400 hover:text-white disabled:opacity-50 text-xs cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => { setConfirmDelete(true); setDeleteError(''); }}
              className="min-h-[36px] sm:min-h-0 px-2 py-1 sm:px-0 sm:py-0 rounded inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-rose-300 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
            >
              <Trash2 size={12} aria-hidden="true" />
              <span>Delete account &amp; data</span>
            </button>
          )
        )}
      </div>
      {(copyError || deleteError) && (
        <p role="alert" className="text-xs text-rose-300 leading-snug">
          {deleteError || copyError}
        </p>
      )}
    </div>
  );
};
