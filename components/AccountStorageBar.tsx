import React, { useState } from 'react';
import { Check, Copy, HardDrive, LogOut, Trash2 } from 'lucide-react';
import { CloudFeeds, CloudUser, formatStorageBytes } from '../utils/cloudApi';

interface AccountStorageBarProps {
  user: CloudUser;
  feeds: CloudFeeds | null;
  onLogout: () => void;
  onDeleteAccount?: () => Promise<void>;
  compact?: boolean;
}

export const AccountStorageBar: React.FC<AccountStorageBarProps> = ({
  user,
  feeds,
  onLogout,
  onDeleteAccount,
  compact = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const used = Math.max(0, user.storageUsedBytes || 0);
  const reserved = Math.max(0, user.storageReservedBytes || 0);

  const handleCopyRss = () => {
    if (!feeds?.podcast) return;
    navigator.clipboard.writeText(feeds.podcast).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  const handleConfirmDelete = async () => {
    if (!onDeleteAccount) return;
    setDeleting(true);
    try {
      await onDeleteAccount();
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  if (compact) {
    return (
      <div className="rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium truncate">
            <HardDrive size={12} className="text-indigo-400 shrink-0" />
            <span className="truncate">{user.displayName || user.email}</span>
          </span>
          <button
            type="button"
            onClick={onLogout}
            title="Sign out"
            className="text-slate-400 hover:text-rose-300 cursor-pointer shrink-0"
          >
            <LogOut size={12} />
          </button>
        </div>
        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span>
            {formatStorageBytes(used + reserved)} saved · Unlimited
          </span>
          {feeds?.podcast && (
            <button
              type="button"
              onClick={handleCopyRss}
              className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 cursor-pointer"
            >
              {copied ? <Check size={10} /> : <Copy size={10} />}
              <span>{copied ? 'Copied' : 'RSS'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0">
          {user.avatarUrl ? (
            <img src={user.avatarUrl} alt={user.displayName} className="w-9 h-9 rounded-full ring-1 ring-slate-700 shrink-0" />
          ) : (
            <div className="w-9 h-9 rounded-full bg-indigo-500/20 text-indigo-300 flex items-center justify-center text-sm font-bold shrink-0">
              {(user.displayName || user.email).slice(0, 1).toUpperCase()}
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
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors"
        >
          <LogOut size={13} />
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
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 text-xs font-semibold cursor-pointer transition-colors"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? 'Podcast RSS Copied' : 'Copy Podcast RSS Link'}</span>
          </button>
        ) : <span />}

        {onDeleteAccount && (
          confirmDelete ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
              >
                {deleting ? 'Deleting…' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="px-2 py-1 rounded-lg text-slate-400 hover:text-white text-xs cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-rose-300 cursor-pointer transition-colors"
            >
              <Trash2 size={12} />
              <span>Delete account &amp; data</span>
            </button>
          )
        )}
      </div>
    </div>
  );
};
