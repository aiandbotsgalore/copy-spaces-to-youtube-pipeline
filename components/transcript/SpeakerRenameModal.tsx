import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Pencil, X, Star, RotateCcw, Check, Sparkles } from 'lucide-react';
import { SavedSpeaker, sortSavedSpeakersAlphabetically } from './SavedSpeakersModal';
import { RenameScope } from './turnOverrides';
import type { SpeakerTheme } from '../../utils/transcriptData';

export interface RenameTarget {
  rawSpeaker: string;
  currentName: string;
  turnCount?: number;
  profileId?: string;
  turnKey?: string;
  turnTimeLabel?: string;
  turnPreview?: string;
  hasTurnOverride?: boolean;
}

interface SpeakerRenameModalProps {
  target: RenameTarget | null;
  onClose: () => void;
  onApply: (
    rawSpeaker: string,
    newName: string,
    color: string,
    emoji: string,
    addToSaved: boolean,
    profileId?: string,
    scope?: RenameScope,
    turnKey?: string,
  ) => void;
  onReset: (rawSpeaker: string, scope?: RenameScope, turnKey?: string) => void;
  onOpenSavedModal: () => void;
  savedSpeakers: SavedSpeaker[];
  suggestedHostSpeakers?: SavedSpeaker[];
  spaceHostHandle?: string;
  isCloudMode?: boolean;
  defaultSavedSpeakers: SavedSpeaker[];
  speakerColorMap: Record<string, { bg: string; text: string; border: string; badge: string; dot: string; avatar: string }>;
  dynamicColorOrder: string[];
  getSpeakerTheme: (name: string, savedSpeakers?: SavedSpeaker[]) => SpeakerTheme;
  getAutoSpeakerColor: (name: string) => string;
  getAutoSpeakerEmoji: (name: string) => string;
}

export const SpeakerRenameModal: React.FC<SpeakerRenameModalProps> = ({
  target,
  onClose,
  onApply,
  onReset,
  onOpenSavedModal,
  savedSpeakers,
  suggestedHostSpeakers = [],
  spaceHostHandle,
  isCloudMode = false,
  defaultSavedSpeakers,
  speakerColorMap,
  dynamicColorOrder,
  getSpeakerTheme,
  getAutoSpeakerColor,
  getAutoSpeakerEmoji,
}) => {
  const [quickRenameVal, setQuickRenameVal] = useState('');
  const [profileId, setProfileId] = useState<string>();
  const [quickRenameColor, setQuickRenameColor] = useState('indigo');
  const [quickRenameEmoji, setQuickRenameEmoji] = useState('🎙️');
  const [quickRenameAddToSaved, setQuickRenameAddToSaved] = useState(false);
  const [renameScope, setRenameScope] = useState<RenameScope>('all');
  const backdropPressRef = useRef(false);
  const sortedSavedSpeakers = useMemo(() => sortSavedSpeakersAlphabetically(savedSpeakers), [savedSpeakers]);
  const suggestedNames = useMemo(
    () => new Set(suggestedHostSpeakers.map((s) => s.name.toLowerCase())),
    [suggestedHostSpeakers]
  );
  const remainingSavedSpeakers = useMemo(
    () => (suggestedHostSpeakers.length > 0
      ? sortedSavedSpeakers.filter((s) => !suggestedNames.has(s.name.toLowerCase()))
      : sortedSavedSpeakers),
    [sortedSavedSpeakers, suggestedHostSpeakers.length, suggestedNames]
  );

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, onClose]);

  useEffect(() => {
    if (target) {
      setQuickRenameVal(target.currentName);
      setProfileId(target.profileId);
      setRenameScope(target.turnKey && target.hasTurnOverride ? 'turn' : 'all');
      const clean = target.currentName.trim();
      const def = defaultSavedSpeakers.find((s) => s.name.toLowerCase() === clean.toLowerCase());
      const existing = savedSpeakers.find((s) => s.name.toLowerCase() === clean.toLowerCase());
      const initialColor = def?.color || existing?.color || (clean ? getAutoSpeakerColor(clean) : 'indigo');
      const initialEmoji = def?.avatarEmoji || existing?.avatarEmoji || (clean ? getAutoSpeakerEmoji(clean) : '🎙️');
      setQuickRenameColor(initialColor);
      setQuickRenameEmoji(initialEmoji);
      setQuickRenameAddToSaved(false);
    }
  }, [target]);

  if (!target) return null;

  const activeScope: RenameScope = target.turnKey ? renameScope : 'all';

  const handleApply = () => {
    if (!quickRenameVal.trim()) return;
    onApply(
      target.rawSpeaker,
      quickRenameVal.trim(),
      quickRenameColor,
      quickRenameEmoji,
      quickRenameAddToSaved,
      profileId,
      activeScope,
      activeScope === 'turn' ? target.turnKey : undefined,
    );
  };

  const displayName = quickRenameVal.trim() || target.rawSpeaker;
  const activeColor = quickRenameColor && speakerColorMap[quickRenameColor] ? quickRenameColor : getAutoSpeakerColor(displayName);
  const theme = speakerColorMap[activeColor] || speakerColorMap.indigo;
  const activeEmoji = quickRenameEmoji || getAutoSpeakerEmoji(displayName);

  const handleQuickPickApply = (speaker: SavedSpeaker) => {
    const color = speaker.color && speakerColorMap[speaker.color] ? speaker.color : getAutoSpeakerColor(speaker.name);
    const emoji = speaker.avatarEmoji || getAutoSpeakerEmoji(speaker.name);
    onApply(
      target.rawSpeaker,
      speaker.name,
      color,
      emoji,
      false,
      speaker.voiceProfileId,
      activeScope,
      activeScope === 'turn' ? target.turnKey : undefined,
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => { backdropPressRef.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Rename Speaker"
        className="bg-slate-900 border border-slate-700/80 rounded-xl max-w-md w-full p-6 max-h-[calc(100dvh-2rem)] overflow-y-auto shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-150"
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2.5 rounded-xl bg-indigo-500/15 text-indigo-400 border border-indigo-500/30">
              <Pencil size={18} />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Rename Speaker</h3>
              <p className="text-xs text-slate-400">
                Voice tag: <span className="font-mono text-slate-200 font-bold">{target.rawSpeaker}</span>
                {target.turnCount !== undefined ? ` • ${target.turnCount} turns in this episode` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>

        {/* Input and preview */}
        <div className="space-y-3">
          {target.turnKey && (
            <div className="space-y-1.5">
              <span className="block text-[11px] font-bold text-slate-400 uppercase tracking-wider">Apply Rename To:</span>
              <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-xl">
                <button
                  type="button"
                  onClick={() => setRenameScope('all')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    activeScope === 'all'
                      ? 'bg-indigo-600 text-white shadow'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800/80'
                  }`}
                >
                  All turns{target.turnCount !== undefined ? ` (${target.turnCount})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => setRenameScope('turn')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    activeScope === 'turn'
                      ? 'bg-emerald-600 text-white shadow'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800/80'
                  }`}
                >
                  Only this turn{target.turnTimeLabel ? ` (${target.turnTimeLabel})` : ''}
                </button>
              </div>
            </div>
          )}

          <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider">
            Speaker Display Name:
          </label>
          <div className="relative">
            <input
              type="text"
              autoFocus
              value={quickRenameVal}
              onChange={(e) => {
                const newVal = e.target.value;
                setQuickRenameVal(newVal);
                setProfileId(undefined);
                const clean = newVal.trim();
                const def = defaultSavedSpeakers.find((s) => s.name.toLowerCase() === clean.toLowerCase());
                const existing = savedSpeakers.find((s) => s.name.toLowerCase() === clean.toLowerCase());
                if (def?.color || existing?.color) {
                  setQuickRenameColor(def?.color || existing?.color || 'indigo');
                } else if (clean) {
                  setQuickRenameColor(getAutoSpeakerColor(clean));
                }
                if (def?.avatarEmoji || existing?.avatarEmoji) {
                  setQuickRenameEmoji(def?.avatarEmoji || existing?.avatarEmoji || '🎙️');
                } else if (clean) {
                  setQuickRenameEmoji(getAutoSpeakerEmoji(clean));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleApply();
                if (e.key === 'Escape') onClose();
              }}
              placeholder={__PUBLIC_BUILD__ ? 'e.g. Maya Lin, Marcus Vance, Guest…' : 'e.g. Angela, Logan, Rick Doty…'}
              className="w-full px-4 py-2.5 text-sm font-bold bg-slate-950 border-2 border-indigo-500 rounded-lg text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-400/50 shadow-inner"
            />
            {quickRenameVal && (
              <button
                type="button"
                onClick={() => { setQuickRenameVal(''); setProfileId(undefined); }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white p-1"
              >
                <X size={14} />
              </button>
            )}
          </div>
          {profileId && <p className="text-xs text-indigo-300">Linked to the {displayName} voice profile.</p>}
          {activeScope === 'turn' ? (
            <div className="text-[11px] text-emerald-300/90 space-y-1">
              <p>
                Renaming will update <strong>only this turn</strong>
                {target.turnTimeLabel ? ` (${target.turnTimeLabel})` : ''}, leaving all other turns by{' '}
                <strong className="text-indigo-300">{target.rawSpeaker}</strong> unchanged.
              </p>
              {target.turnPreview && (
                <p className="text-slate-400 italic truncate">"{target.turnPreview}"</p>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-slate-400">
              Renaming will immediately update all turns by <strong className="text-indigo-300">{target.rawSpeaker}</strong> across this entire episode.
            </p>
          )}

          {/* Live Badge Preview & Custom Color/Emoji */}
          <div className="p-3 bg-slate-950/70 border border-slate-800 rounded-xl space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Badge Preview:</span>
              <div className="flex items-center gap-2">
                <div className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs font-bold ${theme.avatar}`}>
                  {activeEmoji}
                </div>
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-xs font-bold ${theme.badge}`}>
                  <span>{activeEmoji}</span>
                  <span>{displayName}</span>
                </span>
              </div>
            </div>

            {/* Color selection row */}
            <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-slate-800/80">
              <span className="text-[10px] text-slate-400 uppercase font-bold mr-1">Color:</span>
              {dynamicColorOrder.map((c) => {
                const cTheme = speakerColorMap[c] || speakerColorMap.indigo;
                const isPicked = activeColor === c;
                return (
                  <button
                    key={c}
                    type="button"
                    title={`Set theme to ${c}`}
                    onClick={() => setQuickRenameColor(c)}
                    className={`w-5 h-5 rounded-full transition-transform cursor-pointer ${cTheme.dot} ${
                      isPicked ? 'scale-125 ring-2 ring-white shadow-md' : 'opacity-60 hover:opacity-100 hover:scale-110'
                    }`}
                  />
                );
              })}
            </div>

            {/* Quick emoji selection row */}
            <div className="flex items-center gap-1 flex-wrap pt-1">
              <span className="text-[10px] text-slate-400 uppercase font-bold mr-1">Emoji:</span>
              {['🎙️', '🎧', '⚙️', '🧠', '👁️', '⚡', '🌹', '🌸', '🛸', '✨', '💫', '👑', '👽', '🤖', '🔥', '⭐'].map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => setQuickRenameEmoji(em)}
                  className={`w-6 h-6 rounded-md flex items-center justify-center text-xs transition-all cursor-pointer ${
                    activeEmoji === em ? 'bg-indigo-600 ring-2 ring-white scale-110' : 'bg-slate-900 hover:bg-slate-800 text-slate-300'
                  }`}
                >
                  {em}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* One-click Host Suggestions & Saved Speakers Quick Pick */}
        {savedSpeakers.length > 0 && (
          <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl space-y-3">
            {suggestedHostSpeakers.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-indigo-300 uppercase tracking-wider flex items-center gap-1.5">
                    <Sparkles size={12} className="text-indigo-400" />
                    {spaceHostHandle ? `Suggested for @${spaceHostHandle.replace(/^@+/, '')}` : 'Suggested Speakers'}
                  </span>
                  <span className="text-[11px] text-slate-400">1 click applies</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {suggestedHostSpeakers.map((s) => {
                    const isSelected = s.voiceProfileId ? profileId === s.voiceProfileId : !profileId && quickRenameVal.trim().toLowerCase() === s.name.toLowerCase();
                    const sTheme = getSpeakerTheme(s.name, savedSpeakers);
                    return (
                      <button
                        key={`sug-${s.id || s.name}`}
                        type="button"
                        title={`Rename to ${s.name} in one click`}
                        onClick={() => handleQuickPickApply(s)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                          isSelected
                            ? `${sTheme.badge} ring-2 ring-white scale-105 shadow-lg brightness-110`
                            : `${sTheme.badge} hover:ring-2 hover:ring-indigo-400/70 hover:brightness-110`
                        }`}
                      >
                        <span className="text-sm">{s.avatarEmoji || sTheme.emoji || '🎙️'}</span>
                        <span>{s.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className={suggestedHostSpeakers.length > 0 ? 'pt-2.5 border-t border-slate-800/80 space-y-2' : 'space-y-2.5'}>
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
                  <Star size={12} className="text-amber-400 fill-amber-400" />
                  {suggestedHostSpeakers.length > 0 ? 'Other Saved Speakers' : 'Quick-Pick Saved Speaker'}
                </span>
                <button
                  type="button"
                  onClick={onOpenSavedModal}
                  className="text-[11px] text-indigo-400 hover:text-indigo-300 underline cursor-pointer"
                >
                  Manage List
                </button>
              </div>
              {remainingSavedSpeakers.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {remainingSavedSpeakers.map((s) => {
                    const isSelected = s.voiceProfileId ? profileId === s.voiceProfileId : !profileId && quickRenameVal.trim().toLowerCase() === s.name.toLowerCase();
                    const sTheme = getSpeakerTheme(s.name, savedSpeakers);
                    return (
                      <button
                        key={s.id || s.name}
                        type="button"
                        title={`Rename to ${s.name} in one click`}
                        onClick={() => handleQuickPickApply(s)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                          isSelected
                            ? `${sTheme.badge} ring-2 ring-white scale-105 shadow-lg brightness-110`
                            : `${sTheme.badge} opacity-85 hover:opacity-100 hover:ring-2 hover:ring-indigo-400/60`
                        }`}
                      >
                        <span className="text-sm">{s.avatarEmoji || sTheme.emoji || '🎙️'}</span>
                        <span>{s.name}</span>
                        {s.role && s.role !== 'Speaker' && <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-800/80 text-slate-300 font-normal">{s.role}</span>}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[11px] text-slate-400">All saved speakers are shown above.</p>
              )}
            </div>
          </div>
        )}

        {/* Permanent directory notice or local checkbox */}
        {quickRenameVal.trim() && !savedSpeakers.some((s) => s.name.toLowerCase() === quickRenameVal.trim().toLowerCase()) && (
          isCloudMode ? (
            <p className="text-[11px] text-emerald-300/90 px-2.5 py-2 rounded-xl bg-emerald-950/30 border border-emerald-500/20">
              Saves to this Space and remembers <strong className="text-white font-semibold">&ldquo;{quickRenameVal.trim()}&rdquo;</strong> privately in your account for future Spaces.
            </p>
          ) : (
            <label className="flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer p-2 rounded-xl bg-slate-950/50 border border-slate-800 hover:border-slate-700 transition-colors">
              <input
                type="checkbox"
                checked={quickRenameAddToSaved}
                onChange={(e) => setQuickRenameAddToSaved(e.target.checked)}
                className="w-4 h-4 rounded border-slate-700 text-indigo-600 focus:ring-indigo-500 bg-slate-900 cursor-pointer"
              />
              <span>Also add <strong className="text-white font-bold">"{quickRenameVal.trim()}"</strong> to Permanent Saved Speakers</span>
            </label>
          )
        )}

        {/* Actions */}
        <div className="flex items-center justify-between pt-3 border-t border-slate-800">
          {(activeScope === 'turn' ? target.hasTurnOverride : target.currentName !== target.rawSpeaker) ? (
            <button
              type="button"
              onClick={() => {
                onReset(target.rawSpeaker, activeScope, activeScope === 'turn' ? target.turnKey : undefined);
                onClose();
              }}
              className="flex items-center gap-1.5 text-xs font-semibold text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
            >
              <RotateCcw size={12} /> {activeScope === 'turn' ? 'Reset This Turn' : 'Reset to Original'}
            </button>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={!quickRenameVal.trim()}
              className="flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold rounded-lg transition-all shadow-lg cursor-pointer hover:scale-105"
            >
              <Check size={14} /> {activeScope === 'turn' ? 'Update This Turn' : 'Update All Turns'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SpeakerRenameModal;
