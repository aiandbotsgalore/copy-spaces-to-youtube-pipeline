import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Cloud, Github, ShieldCheck, X } from 'lucide-react';

interface CloudAuthModalProps {
  isOpen: boolean;
  configured: boolean;
  error?: string;
  onClearError?: () => void;
  onClose: () => void;
  onEnableAdvancedGitHub?: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export const CloudAuthModal: React.FC<CloudAuthModalProps> = ({
  isOpen,
  configured,
  error,
  onClearError,
  onClose,
  onEnableAdvancedGitHub,
}) => {
  const [redirecting, setRedirecting] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const backdropMouseDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) {
      setRedirecting(false);
      return;
    }

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;

      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter(el => el.offsetParent !== null || el === document.activeElement);

      if (focusables.length === 0) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || active === dialogRef.current || !dialogRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRedirecting(false);
    };

    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pageshow', handlePageShow);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (error) setRedirecting(false);
  }, [error]);

  if (!isOpen) return null;

  const handleGoogleSignIn = () => {
    if (!configured || redirecting) return;
    setRedirecting(true);
    onClearError?.();
    window.location.href = '/api/auth/google/login';
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cloud-auth-title"
      onMouseDown={e => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={e => {
        const startedOnBackdrop = backdropMouseDownRef.current;
        backdropMouseDownRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl bg-[#0c1425] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100 outline-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-800 bg-[#09101f]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
              <Cloud size={18} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="cloud-auth-title" className="text-base font-bold text-white leading-tight">
                Sign in to SpacePipe
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                No GitHub account required.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign-in dialog"
            className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] -my-1 -mr-1 sm:my-0 sm:mr-0 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer transition-colors shrink-0"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200"
            >
              <AlertCircle size={15} className="text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <p className="text-sm text-slate-300 leading-relaxed">
            Save your Spaces, get your own YouTube-ready podcast RSS feed, and find everything waiting the next time you log in.
          </p>

          <ul className="space-y-2 text-xs text-slate-300">
            <li className="flex items-center gap-2">
              <CheckCircle2 size={14} className="text-emerald-400 shrink-0" aria-hidden="true" />
              <span>Unlimited cloud audio storage &amp; parallel GPU transcription</span>
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 size={14} className="text-emerald-400 shrink-0" aria-hidden="true" />
              <span>Kept while active (cleared only after 60 days inactive)</span>
            </li>
            <li className="flex items-center gap-2">
              <CheckCircle2 size={14} className="text-emerald-400 shrink-0" aria-hidden="true" />
              <span>Transcripts stay saved forever — delete anytime</span>
            </li>
          </ul>

          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={!configured || redirecting}
            aria-busy={redirecting}
            className="w-full min-h-[46px] inline-flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-xl bg-white hover:bg-slate-100 disabled:bg-slate-800 disabled:text-slate-400 text-slate-900 text-sm font-semibold shadow-sm cursor-pointer disabled:cursor-not-allowed transition-colors"
          >
            <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
              <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/>
              <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/>
              <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/>
              <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/>
            </svg>
            <span>{redirecting ? 'Redirecting to Google…' : 'Continue with Google'}</span>
          </button>

          {!configured && (
            <p className="text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2 leading-relaxed">
              Google Sign-In is finishing setup on this deployment. Once Google OAuth keys and public storage are connected in Cloudflare, this button activates immediately.
            </p>
          )}

          <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck size={13} className="text-slate-500" aria-hidden="true" />
              Email verified only
            </span>
            {onEnableAdvancedGitHub && (
              <button
                type="button"
                onClick={() => {
                  onEnableAdvancedGitHub();
                  onClose();
                }}
                className="inline-flex items-center gap-1 min-h-[40px] sm:min-h-0 px-2 sm:px-0 -mr-2 sm:mr-0 text-slate-400 hover:text-indigo-300 transition-colors cursor-pointer"
              >
                <Github size={12} aria-hidden="true" />
                <span>Self-host on GitHub</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
