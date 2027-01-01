import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HelpCircle } from 'lucide-react';
import { lookupControlTooltip, RichTooltipInfo } from '../utils/tooltipCatalog';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const STORAGE_KEY = 'spacepipe:hover-hints:v1';

interface TooltipSettingsValue {
  hintsEnabled: boolean;
  setHintsEnabled: (enabled: boolean) => void;
  toggleHints: () => void;
}

const TooltipSettingsContext = createContext<TooltipSettingsValue>({
  hintsEnabled: true,
  setHintsEnabled: () => {},
  toggleHints: () => {},
});

export function useTooltipSettings(): TooltipSettingsValue {
  return useContext(TooltipSettingsContext);
}

interface ActiveTip {
  info: RichTooltipInfo;
  rect: DOMRect;
}

const INTERACTIVE_SELECTOR = [
  '[data-tip]',
  '[data-tip-title]',
  '[title]',
  '[data-sp-orig-title]',
  'button',
  'a[href]',
  '[role="tab"]',
  '[role="button"]',
  'select',
  'input[type="checkbox"]',
  'input[type="radio"]',
].join(',');

function extractTooltipFromElement(el: HTMLElement): RichTooltipInfo | null {
  const dataTitle = el.getAttribute('data-tip-title')?.trim();
  const dataTip = el.getAttribute('data-tip')?.trim();
  const dataHow = el.getAttribute('data-tip-how')?.trim();
  const dataShortcut = el.getAttribute('data-tip-shortcut')?.trim();

  if (dataTitle || dataTip) {
    return {
      title: dataTitle || el.getAttribute('aria-label')?.trim() || el.textContent?.trim().slice(0, 48) || 'Tip',
      description: dataTip || '',
      how: dataHow || undefined,
      shortcut: dataShortcut || undefined,
    };
  }

  const rawTitle = (el.getAttribute('title') || el.getAttribute('data-sp-orig-title') || '').trim();
  const ariaLabel = (el.getAttribute('aria-label') || '').trim();
  const textLabel = (el.textContent || '').replace(/\s+/g, ' ').trim();

  // Check curated plain-English catalog first so known controls get rich "what + how" help
  const catalogMatch =
    (textLabel.length > 0 && textLabel.length <= 36 ? lookupControlTooltip(textLabel) : null) ||
    lookupControlTooltip(ariaLabel);
  if (catalogMatch) return catalogMatch;

  // Automatically upgrade any existing native title="..." across the entire app
  if (rawTitle) {
    const cleanText = textLabel.length > 0 && textLabel.length <= 42 ? textLabel : '';
    const heading =
      cleanText && cleanText.toLowerCase() !== rawTitle.toLowerCase()
        ? cleanText
        : (ariaLabel && ariaLabel.toLowerCase() !== rawTitle.toLowerCase() ? ariaLabel : '');
    if (heading) {
      return { title: heading, description: rawTitle };
    }
    return { title: rawTitle, description: '' };
  }

  // Fallback for icon-only buttons that only set aria-label
  if (ariaLabel && !textLabel) {
    return { title: ariaLabel, description: '' };
  }

  return null;
}

export const GlobalTooltipProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [hintsEnabled, setHintsEnabledState] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved === null ? true : saved !== 'false';
    } catch {
      return true;
    }
  });

  const setHintsEnabled = useCallback((enabled: boolean) => {
    setHintsEnabledState(enabled);
    try {
      localStorage.setItem(STORAGE_KEY, String(enabled));
    } catch {}
  }, []);

  const toggleHints = useCallback(() => {
    setHintsEnabledState(prev => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_KEY, String(next));
      } catch {}
      return next;
    });
  }, []);

  const [activeTip, setActiveTip] = useState<ActiveTip | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({ left: 0, top: 0, ready: false });
  const tipRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLElement | null>(null);
  const shownForElRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastClosedAtRef = useRef<number>(0);

  const restoreNativeTitle = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const orig = el.getAttribute('data-sp-orig-title');
    if (orig !== null) {
      el.setAttribute('title', orig);
      el.removeAttribute('data-sp-orig-title');
    }
  }, []);

  const clearTip = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    restoreNativeTitle(targetRef.current);
    targetRef.current = null;
    shownForElRef.current = null;
    setActiveTip(prev => {
      if (prev) lastClosedAtRef.current = Date.now();
      return null;
    });
    setCoords(prev => (prev.ready ? { ...prev, ready: false } : prev));
  }, [restoreNativeTitle]);

  useEffect(() => {
    if (!hintsEnabled) {
      clearTip();
      return;
    }

    const scheduleShow = (el: HTMLElement, info: RichTooltipInfo) => {
      if (shownForElRef.current === el) return;
      restoreNativeTitle(targetRef.current);
      targetRef.current = el;

      // Suppress native grey browser tooltip while our rich card is active
      const origTitle = el.getAttribute('title');
      if (origTitle !== null) {
        el.setAttribute('data-sp-orig-title', origTitle);
        el.removeAttribute('title');
      }

      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      const recentlyActive = Date.now() - lastClosedAtRef.current < 300;
      const delay = recentlyActive ? 75 : 240;

      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (targetRef.current !== el || !document.contains(el)) {
          if (targetRef.current === el) clearTip();
          return;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        shownForElRef.current = el;
        setActiveTip({ info, rect });
      }, delay);
    };

    const handlePointerOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (!(e.target instanceof Element)) return;
      if (e.target.closest('[data-sp-tooltip-layer="true"]')) return;

      // Walk up through matching ancestors until we find one with tooltip info
      let cur = e.target.closest(INTERACTIVE_SELECTOR);
      let depth = 0;
      while (cur && depth < 4) {
        if (cur instanceof HTMLElement) {
          if (cur.hasAttribute('data-tip-ignore')) return;
          const info = extractTooltipFromElement(cur);
          if (info) {
            scheduleShow(cur, info);
            return;
          }
        }
        cur = cur.parentElement?.closest(INTERACTIVE_SELECTOR) ?? null;
        depth++;
      }
      clearTip();
    };

    const handlePointerOut = (e: PointerEvent) => {
      const currentEl = targetRef.current;
      if (!currentEl) return;
      const related = e.relatedTarget as Node | null;
      if (related && currentEl.contains(related)) return;
      clearTip();
    };

    const handleFocusIn = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement)) return;
      if (!e.target.matches(':focus-visible')) return;
      const info = extractTooltipFromElement(e.target);
      if (info) scheduleShow(e.target, info);
    };

    const handleDismiss = () => clearTip();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter') clearTip();
    };

    document.addEventListener('pointerover', handlePointerOver, true);
    document.addEventListener('pointerout', handlePointerOut, true);
    document.addEventListener('focusin', handleFocusIn, true);
    document.addEventListener('focusout', handleDismiss, true);
    document.addEventListener('pointerdown', handleDismiss, true);
    document.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleDismiss);
    window.addEventListener('resize', handleDismiss);

    return () => {
      document.removeEventListener('pointerover', handlePointerOver, true);
      document.removeEventListener('pointerout', handlePointerOut, true);
      document.removeEventListener('focusin', handleFocusIn, true);
      document.removeEventListener('focusout', handleDismiss, true);
      document.removeEventListener('pointerdown', handleDismiss, true);
      document.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleDismiss);
      window.removeEventListener('resize', handleDismiss);
      clearTip();
    };
  }, [hintsEnabled, clearTip, restoreNativeTitle]);

  // Measure and clamp tooltip position synchronously before paint so transitions never jump
  useIsomorphicLayoutEffect(() => {
    if (!activeTip || !tipRef.current) return;
    const tipRect = tipRef.current.getBoundingClientRect();
    const { rect } = activeTip;
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Prefer placing to the right for narrow left-sidebar / rail controls
    const isNearLeftRail = rect.left < 270 && rect.width < 260 && rect.right + margin + tipRect.width <= vw - margin;
    let left: number;
    let top: number;

    if (isNearLeftRail) {
      left = rect.right + margin;
      top = rect.top + rect.height / 2 - tipRect.height / 2;
    } else {
      left = rect.left + rect.width / 2 - tipRect.width / 2;
      // Prefer above the element, flip below if near top edge
      if (rect.top - margin - tipRect.height >= margin) {
        top = rect.top - margin - tipRect.height;
      } else {
        top = rect.bottom + margin;
      }
    }

    left = Math.max(margin, Math.min(vw - tipRect.width - margin, left));
    top = Math.max(margin, Math.min(vh - tipRect.height - margin, top));
    setCoords({ left: Math.round(left), top: Math.round(top), ready: true });
  }, [activeTip]);

  return (
    <TooltipSettingsContext.Provider value={{ hintsEnabled, setHintsEnabled, toggleHints }}>
      {children}
      {hintsEnabled && activeTip && (
        <div
          ref={tipRef}
          data-sp-tooltip-layer="true"
          role="tooltip"
          style={{
            position: 'fixed',
            left: coords.left,
            top: coords.top,
            opacity: coords.ready ? 1 : 0,
          }}
          className="z-[95] pointer-events-none max-w-[min(295px,calc(100vw-20px))] rounded-xl bg-[#0c1426]/95 border border-indigo-400/35 shadow-2xl shadow-black/60 backdrop-blur-md px-3.5 py-2.5 text-left transition-opacity duration-150"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <HelpCircle size={12} aria-hidden="true" className="text-indigo-400 shrink-0" />
              <span className="text-xs font-semibold text-white leading-snug">
                {activeTip.info.title}
              </span>
            </div>
            {activeTip.info.shortcut && (
              <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 border border-slate-700 text-indigo-300 shrink-0">
                {activeTip.info.shortcut}
              </kbd>
            )}
          </div>
          {activeTip.info.description && (
            <p className="mt-1 text-[11.5px] leading-relaxed text-slate-300">
              {activeTip.info.description}
            </p>
          )}
          {activeTip.info.how && (
            <p className="mt-1.5 pt-1.5 border-t border-slate-800/90 text-[11px] leading-relaxed text-indigo-200/90">
              <span className="font-semibold text-indigo-300">How it works: </span>
              {activeTip.info.how}
            </p>
          )}
        </div>
      )}
    </TooltipSettingsContext.Provider>
  );
};
