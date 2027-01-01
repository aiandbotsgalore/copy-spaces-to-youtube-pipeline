import React, { useEffect, useRef, useState } from 'react';
import { ShieldCheck, FileText, Scale, X, ExternalLink } from 'lucide-react';

export type LegalTab = 'terms' | 'privacy' | 'takedown';

interface LegalModalProps {
  isOpen: boolean;
  initialTab?: LegalTab;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LEGAL_TABS: ReadonlyArray<{ id: LegalTab; label: string; icon: React.ReactNode }> = [
  { id: 'terms', label: 'Terms of Use', icon: <FileText size={13} aria-hidden="true" /> },
  { id: 'privacy', label: 'Privacy Notice', icon: <ShieldCheck size={13} aria-hidden="true" /> },
  { id: 'takedown', label: 'Copyright & Takedowns', icon: <Scale size={13} aria-hidden="true" /> },
];

export const LegalModal: React.FC<LegalModalProps> = ({
  isOpen,
  initialTab = 'terms',
  onClose,
}) => {
  const [tab, setTab] = useState<LegalTab>(initialTab);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<LegalTab, HTMLButtonElement | null>>>({});
  const backdropMouseDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % LEGAL_TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + LEGAL_TABS.length) % LEGAL_TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = LEGAL_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = LEGAL_TABS[nextIndex].id;
    setTab(nextTab);
    tabButtonRefs.current[nextTab]?.focus();
  };

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;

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

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="legal-modal-title"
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
        className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl bg-[#0c1425] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100 outline-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-4 border-b border-slate-800 bg-[#09101f]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 shrink-0">
              <ShieldCheck size={18} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="legal-modal-title" className="text-base font-bold text-white leading-tight">
                Legal, Privacy &amp; Copyright Policy
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                SpacePipe Studio · Published by SpacePipe
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close legal policy modal"
            className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-[36px] sm:min-h-[36px] rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Legal policy sections"
          className="flex items-center gap-1 px-4 sm:px-5 pt-2.5 border-b border-slate-800/80 bg-[#0a1222] overflow-x-auto"
        >
          {LEGAL_TABS.map((item, index) => (
            <button
              key={item.id}
              ref={el => {
                tabButtonRefs.current[item.id] = el;
              }}
              id={`legal-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              aria-controls={`legal-tabpanel-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => setTab(item.id)}
              onKeyDown={e => handleTabKeyDown(e, index)}
              className={`inline-flex items-center gap-1.5 px-3 py-2.5 sm:py-2 min-h-[40px] sm:min-h-0 text-xs font-semibold border-b-2 -mb-px transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 ${
                tab === item.id
                  ? 'border-indigo-400 text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>

        <div
          id={`legal-tabpanel-${tab}`}
          role="tabpanel"
          aria-labelledby={`legal-tab-${tab}`}
          tabIndex={0}
          className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs text-slate-300 leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400"
        >
          {tab === 'terms' && (
            <>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">1. Bring-Your-Own-Infrastructure Tool</h3>
                <p>
                  SpacePipe Studio is a client-side configuration generator and archive browser operated by SpacePipe.
                  When you deploy a pipeline, all workflows, recordings, transcripts, and RSS feeds run inside and are hosted by your own GitHub account—not on SpacePipe servers.
                </p>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">2. Authorized Recording &amp; Third-Party Rules</h3>
                <p>
                  You are solely responsible for ensuring you own the rights or have explicit permission from broadcast hosts and speakers before recording, transcribing, or redistributing any audio.
                  Automated downloading from third-party platforms (including X/Twitter) using session cookies may violate those platforms&apos; Terms of Service and can result in account restrictions. Use local file uploads or authorized feeds whenever possible.
                </p>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">3. No Warranty</h3>
                <p>
                  SpacePipe Studio is provided &ldquo;as is&rdquo; without warranties of any kind. SpacePipe is not liable for lost recordings, third-party account actions, API charges, or downstream distribution issues.
                </p>
              </div>
            </>
          )}

          {tab === 'privacy' && (
            <>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">1. Cloud Accounts (Google Sign-In)</h3>
                <p>
                  When you sign in with Google on spacepipe.app, we store only your verified email address, display name, profile avatar, and the Spaces or audio clips you choose to save. Your audio stays saved as long as you sign in at least once every 60 days; after 60 days of inactivity, raw audio files are cleared automatically while text transcripts stay saved forever. You can delete any Space or permanently wipe your entire account and all stored files in one click from your account settings.
                </p>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">2. Optional Self-Hosted GitHub Mode</h3>
                <p>
                  If you opt into Advanced GitHub self-hosting, your repository configuration and GitHub access tokens stay in your own browser (<code className="font-mono text-[11px] text-slate-200">localStorage</code>), and recordings run inside your own GitHub account.
                </p>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">3. No Biometric Voiceprint Collection</h3>
                <p>
                  This public web edition does not extract, collect, or store biometric voiceprints or speaker embeddings.
                </p>
              </div>
            </>
          )}

          {tab === 'takedown' && (
            <>
              <div>
                <h3 className="text-sm font-semibold text-white mb-1">Copyright &amp; Removal Requests</h3>
                <p>
                  Demo episodes included on this site are synthetic/open demonstration recordings or hosted with creator permission.
                  If you believe any demonstration material hosted directly on this website infringes your copyright or includes your broadcast without authorization, submit a removal notice and we will promptly remove it.
                </p>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                <p className="font-semibold text-white">How to report an issue or takedown request:</p>
                <p className="text-slate-400">
                  Include the URL of the item in question, proof of ownership or host identity, and your contact information via the SpacePipe organization page:
                </p>
                <a
                  href="https://github.com/SpacePipe"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 text-indigo-400 hover:text-indigo-300 font-semibold rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                >
                  <span>github.com/SpacePipe</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-800 bg-[#09101f] text-[11px] text-slate-400">
          <span>&copy; {new Date().getFullYear()} SpacePipe. All rights reserved.</span>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] sm:min-h-0 px-4 py-2 sm:px-3.5 sm:py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
