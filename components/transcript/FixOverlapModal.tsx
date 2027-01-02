import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Expand,
  Loader,
  Play,
  RotateCcw,
  Split,
  Users,
  X,
} from 'lucide-react';
import { ParsedUtterance, SavedSpeaker, formatSeconds } from '../../utils/transcriptData';
import {
  FixOverlapResponse,
  OverlapContextTurn,
  OverlapTurnResult,
  requestOverlapFix,
} from '../../utils/overlapFixApi';
import {
  applySafeTranscriptNameFixes,
  buildSpeakerHintsForOverlap,
  resolveHostDisplayName,
} from '../../utils/speakerDirectory';

export interface FixOverlapTarget {
  utterance: ParsedUtterance;
  audioUrl: string;
  startSec: number;
  endSec: number;
  episodeDurationSec?: number;
  hostHandle?: string;
  contextBefore: OverlapContextTurn[];
  contextAfter: OverlapContextTurn[];
}

export interface MappedOverlapTurn {
  speaker: string;
  startSec: number;
  endSec: number;
  text: string;
  overlapsPrevious: boolean;
  voiceProfile: string;
}

interface FixOverlapModalProps {
  target: FixOverlapTarget | null;
  episodeSpeakers: string[];
  savedSpeakers: SavedSpeaker[];
  hasCredentials: boolean;
  githubToken?: string;
  onPlaySec: (sec: number) => void;
  onApply: (target: FixOverlapTarget, turns: MappedOverlapTurn[], alsoSaveToGitHub: boolean) => Promise<void> | void;
  onClose: () => void;
}

export const FixOverlapModal: React.FC<FixOverlapModalProps> = ({
  target,
  episodeSpeakers,
  savedSpeakers,
  hasCredentials,
  githubToken,
  onPlaySec,
  onApply,
  onClose,
}) => {
  const [padSec, setPadSec] = useState(2.5);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<FixOverlapResponse | null>(null);
  const [voiceMap, setVoiceMap] = useState<Record<string, string>>({});
  const abortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const savingRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const speakerSuggestions = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (name: string) => {
      const clean = name.trim();
      if (!clean || seen.has(clean.toLowerCase())) return;
      seen.add(clean.toLowerCase());
      out.push(clean);
    };
    if (target?.utterance.speaker) add(target.utterance.speaker);
    const resolvedHost = resolveHostDisplayName(target?.hostHandle);
    if (resolvedHost) add(resolvedHost);
    episodeSpeakers.forEach(add);
    savedSpeakers.forEach(s => add(s.name));
    return out;
  }, [target, episodeSpeakers, savedSpeakers]);

  const runAnalysis = async (nextPad: number) => {
    if (!target) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError('');
    try {
      const speakerHints = buildSpeakerHintsForOverlap(target.hostHandle, episodeSpeakers);
      const data = await requestOverlapFix({
        audioUrl: target.audioUrl,
        startSec: target.startSec,
        endSec: target.endSec,
        padSec: nextPad,
        episodeDurationSec: target.episodeDurationSec,
        contextBefore: target.contextBefore,
        contextAfter: target.contextAfter,
        speakerHints,
        githubToken,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      setResult(data);
      const distinctVoices: string[] = Array.from(
        new Set((data.turns || []).map((t: OverlapTurnResult) => t.speaker))
      );
      setVoiceMap(prev => {
        const next: Record<string, string> = {};
        distinctVoices.forEach(v => {
          next[v] = prev[v] || v;
        });
        return next;
      });
    } catch (err: any) {
      if (ctrl.signal.aborted || err?.name === 'AbortError' || !isMountedRef.current) return;
      setError(err?.message || 'Failed to separate overlapping speakers');
    } finally {
      if (!ctrl.signal.aborted && isMountedRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!target) {
      abortRef.current?.abort();
      setResult(null);
      setError('');
      setVoiceMap({});
      setPadSec(2.5);
      if (previousFocusRef.current) {
        const el = previousFocusRef.current;
        previousFocusRef.current = null;
        if (el.isConnected) el.focus();
      }
      return;
    }
    if (!previousFocusRef.current && document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement;
    }
    setResult(null);
    setError('');
    setVoiceMap({});
    setPadSec(2.5);
    runAnalysis(2.5);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingRef.current) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const detectedVoices = useMemo(() => {
    const map = new Map<string, { voice: string; profile: string; count: number }>();
    for (const t of result?.turns || []) {
      const cur = map.get(t.speaker);
      if (!cur) {
        map.set(t.speaker, { voice: t.speaker, profile: t.voice_profile || '', count: 1 });
      } else {
        cur.count += 1;
        if (!cur.profile && t.voice_profile) cur.profile = t.voice_profile;
      }
    }
    return Array.from(map.values());
  }, [result]);

  if (!target) return null;

  const buildMappedTurns = (): MappedOverlapTurn[] => {
    if (!result?.turns?.length) return [];
    const rawDeltaRaw = target.utterance.rawStartSec - target.startSec;
    const rawDelta = Number.isFinite(rawDeltaRaw) ? rawDeltaRaw : 0;
    const fallbackStart = Number.isFinite(target.utterance.rawStartSec) ? Math.max(0, target.utterance.rawStartSec) : 0;
    return result.turns.map(t => {
      const mappedName = (voiceMap[t.speaker] || t.speaker).trim() || t.speaker;
      const absStart = Number.isFinite(t.abs_start_sec) ? t.abs_start_sec + rawDelta : fallbackStart;
      const absEnd = Number.isFinite(t.abs_end_sec) ? t.abs_end_sec + rawDelta : absStart + 0.2;
      const startSec = Math.max(0, Math.round(absStart * 100) / 100);
      const endSec = Math.max(startSec + 0.2, Math.round(absEnd * 100) / 100);
      return {
        speaker: mappedName,
        startSec,
        endSec,
        text: applySafeTranscriptNameFixes(t.text),
        overlapsPrevious: t.overlaps_previous,
        voiceProfile: t.voice_profile || '',
      };
    });
  };

  const handleApplyClick = async (alsoSaveToGitHub: boolean) => {
    if (savingRef.current) return;
    const mapped = buildMappedTurns();
    if (!mapped.length) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onApply(target, mapped, alsoSaveToGitHub);
    } finally {
      savingRef.current = false;
      if (isMountedRef.current) setSaving(false);
    }
  };

  const datalistId = 'sp-fix-overlap-speakers';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fix-overlap-modal-title"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="w-full max-w-3xl max-h-[90dvh] flex flex-col rounded-2xl bg-[#0e1729] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2.5 sm:gap-3 flex-wrap sm:flex-nowrap px-4 sm:px-5 py-3.5 sm:py-4 border-b border-slate-800 bg-[#0b1220] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-300 flex-shrink-0">
              <Split size={16} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 id="fix-overlap-modal-title" className="text-sm font-bold text-white truncate">
                Separate Overlapping Speakers (Gemini Audio)
              </h3>
              <p className="text-[11px] text-slate-400 font-mono truncate">
                {target.utterance.startLabel} – {target.utterance.endLabel || formatSeconds(target.endSec)} · Window ±{padSec}s
                {result?.model ? ` · ${result.model}` : ''}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
            <button
              type="button"
              disabled={loading || saving || padSec >= 10}
              onClick={() => {
                const nextPad = Math.min(10, padSec + 2.5);
                setPadSec(nextPad);
                runAnalysis(nextPad);
              }}
              className="min-h-[38px] sm:min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 border border-slate-700 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              title="Widen audio window by 5 seconds and re-run Gemini"
            >
              <Expand size={12} aria-hidden="true" />
              <span>Expand ±2.5s</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              aria-label="Close modal"
              className="min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 flex items-center justify-center p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-4">
          {/* Original Tangled Block */}
          <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3.5">
            <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Original Turn ({target.utterance.speaker})
              </span>
              <button
                type="button"
                onClick={() => onPlaySec(target.utterance.startSec)}
                className="min-h-[36px] sm:min-h-0 inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 hover:bg-indigo-500/20 text-slate-300 hover:text-indigo-200 border border-slate-700 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
              >
                <Play size={10} className="fill-current" aria-hidden="true" />
                Play Original
              </button>
            </div>
            <p className="text-xs leading-relaxed text-slate-300 break-words">{target.utterance.text}</p>
          </div>

          {loading && (
            <div role="status" className="flex flex-col items-center justify-center py-12 text-slate-300 gap-3 rounded-xl border border-slate-800/80 bg-slate-900/40">
              <Loader size={24} className="animate-spin text-indigo-400" aria-hidden="true" />
              <div className="text-xs font-medium text-center px-3">Listening to the raw MP3 slice with Gemini Audio…</div>
              <div className="text-[11px] text-slate-400 text-center px-3">Separating voices, fixing misheard words, and timing overlaps</div>
            </div>
          )}

          {!loading && error && (
            <div role="alert" className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-4 text-xs text-rose-200 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-rose-300">
                <AlertCircle size={15} aria-hidden="true" />
                <span>Could not analyze this audio slice</span>
              </div>
              <p className="text-rose-200/90 leading-relaxed break-words [overflow-wrap:anywhere]">{error}</p>
              <button
                type="button"
                onClick={() => runAnalysis(padSec)}
                className="min-h-[38px] sm:min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-100 border border-rose-500/40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                <RotateCcw size={12} aria-hidden="true" />
                Retry
              </button>
            </div>
          )}

          {!loading && !error && result && (
            <>
              {/* Detected Voice Mapping Bar */}
              {detectedVoices.length > 0 && (
                <div className="rounded-xl bg-indigo-950/25 border border-indigo-500/25 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 text-xs font-semibold text-indigo-200">
                      <Users size={14} className="text-indigo-400 shrink-0" aria-hidden="true" />
                      <span>
                        Assign Detected Voices ({detectedVoices.length} speakers · {result.turns.length} turns)
                      </span>
                    </div>
                    {result.overlap_summary && (
                      <span className="text-[11px] text-slate-400 break-words">{result.overlap_summary}</span>
                    )}
                  </div>
                  <datalist id={datalistId}>
                    {speakerSuggestions.map(name => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {detectedVoices.map(dv => (
                      <div
                        key={dv.voice}
                        className="flex items-center gap-2 rounded-lg bg-slate-900/80 border border-slate-800 px-2.5 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold text-white truncate">
                            {dv.voice} <span className="text-slate-400 font-normal">({dv.count})</span>
                          </div>
                          {dv.profile && (
                            <div className="text-[10px] text-slate-400 truncate" title={dv.profile}>
                              {dv.profile}
                            </div>
                          )}
                        </div>
                        <input
                          type="text"
                          autoComplete="off"
                          list={datalistId}
                          aria-label={`Assign speaker name for ${dv.voice}`}
                          value={voiceMap[dv.voice] ?? dv.voice}
                          onChange={e => setVoiceMap(prev => ({ ...prev, [dv.voice]: e.target.value }))}
                          placeholder={dv.voice}
                          className="w-32 sm:w-36 min-h-[36px] sm:min-h-0 px-2 py-1 text-xs rounded-md bg-slate-950 border border-slate-700 text-slate-100 focus:outline-none focus:border-indigo-400 focus-visible:ring-2 focus-visible:ring-indigo-400/50"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Separated Turns Preview */}
              <div className="space-y-2">
                {result.turns.map((turn, idx) => {
                  const assignedName = (voiceMap[turn.speaker] || turn.speaker).trim() || turn.speaker;
                  return (
                    <div
                      key={`${turn.speaker}-${idx}-${turn.abs_start_sec}`}
                      className="rounded-xl bg-slate-900/60 border border-slate-800 hover:border-slate-700 p-3 transition-colors"
                    >
                      <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold text-indigo-300">{assignedName}</span>
                          {assignedName !== turn.speaker && (
                            <span className="text-[10px] text-slate-500">({turn.speaker})</span>
                          )}
                          <span className="text-[11px] font-mono text-slate-400">
                            {turn.abs_start_hms} – {turn.abs_end_hms}
                          </span>
                          {turn.overlaps_previous && (
                            <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              Overlap
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => onPlaySec(turn.abs_start_sec)}
                          aria-label={`Play ${assignedName} turn from ${turn.abs_start_hms}`}
                          className="min-h-[34px] sm:min-h-0 inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 hover:bg-indigo-500/25 text-slate-300 hover:text-white border border-slate-700 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          title={`Play from ${turn.abs_start_hms}`}
                        >
                          <Play size={10} className="fill-current text-indigo-400" aria-hidden="true" />
                          Play
                        </button>
                      </div>
                      <p className="text-[13px] leading-relaxed text-slate-100 break-words">{turn.text}</p>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between gap-2.5 sm:gap-3 px-4 sm:px-5 py-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))] sm:pb-3.5 border-t border-slate-800 bg-[#0b1220] flex-wrap shrink-0">
          <span className="text-[11px] text-slate-400">
            Replaces this single block in place while keeping every other turn synced.
          </span>
          <div className="flex items-center gap-2 ml-auto flex-wrap">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="min-h-[40px] sm:min-h-0 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 border border-slate-700 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={loading || saving || !result?.turns?.length}
              onClick={() => handleApplyClick(false)}
              className="min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300"
            >
              <Check size={13} aria-hidden="true" />
              Apply to Transcript
            </button>
            {hasCredentials && (
              <button
                type="button"
                disabled={loading || saving || !result?.turns?.length}
                onClick={() => handleApplyClick(true)}
                className="min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
                title="Apply separated turns and push immediately to GitHub Releases & Cloudflare R2"
              >
                {saving ? <Loader size={13} className="animate-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
                Apply & Save
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
