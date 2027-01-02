import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Star, X, Trash2, UserPlus, Plus } from 'lucide-react';
import type { SpeakerTheme } from '../../utils/transcriptData';

export interface SavedSpeaker {
  id: string;
  voiceProfileId?: string;
  name: string;
  role?: string;
  color?: string;
  avatarEmoji?: string;
  hostHandles?: string[];
  useCount?: number;
  hostMatch?: boolean;
}

/** Sort saved speakers alphabetically by display name (case-insensitive, natural numbers). */
export function sortSavedSpeakersAlphabetically(speakers: SavedSpeaker[]): SavedSpeaker[] {
  return [...speakers].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
  );
}

interface SavedSpeakersModalProps {
  isOpen: boolean;
  onClose: () => void;
  savedSpeakers: SavedSpeaker[];
  onDeleteSpeaker: (idOrName: string) => void;
  onAddSpeaker: (speaker: SavedSpeaker) => void;
  getSpeakerTheme: (name: string, savedSpeakers?: SavedSpeaker[]) => SpeakerTheme;
}

export const SavedSpeakersModal: React.FC<SavedSpeakersModalProps> = ({
  isOpen,
  onClose,
  savedSpeakers,
  onDeleteSpeaker,
  onAddSpeaker,
  getSpeakerTheme,
}) => {
  const [newSpeakerName, setNewSpeakerName] = useState('');
  const [newSpeakerRole, setNewSpeakerRole] = useState('Speaker');
  const [newSpeakerColor, setNewSpeakerColor] = useState('indigo');
  const [newSpeakerEmoji, setNewSpeakerEmoji] = useState('🎙️');
  const backdropPressRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const sortedSavedSpeakers = useMemo(() => sortSavedSpeakersAlphabetically(savedSpeakers), [savedSpeakers]);

  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleAdd = () => {
    const cleanName = newSpeakerName.trim();
    if (!cleanName) return;
    onAddSpeaker({
      id: cleanName.toLowerCase().replace(/\s+/g, '-'),
      name: cleanName,
      avatarEmoji: newSpeakerEmoji,
      color: newSpeakerColor,
      role: newSpeakerRole,
    });
    setNewSpeakerName('');
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => { backdropPressRef.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="saved-speakers-title"
        className="bg-slate-900 border border-slate-800 rounded-xl max-w-lg w-full p-5 sm:p-6 max-h-[calc(100dvh-2rem)] overflow-y-auto shadow-2xl space-y-5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20 shrink-0">
              <Star size={18} className="fill-amber-400/40" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 id="saved-speakers-title" className="text-base font-bold text-white">Permanent Saved Speakers</h3>
              <p className="text-xs text-slate-400">These profiles appear as quick-pick options on every space</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close saved speakers modal"
            onClick={onClose}
            className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
          {sortedSavedSpeakers.length === 0 ? (
            <div className="p-4 text-center rounded-xl bg-slate-950/60 border border-dashed border-slate-800 text-xs text-slate-400">
              No saved speakers yet. Rename any speaker in a transcript and it will be remembered here automatically.
            </div>
          ) : (
            sortedSavedSpeakers.map((s) => {
              const theme = getSpeakerTheme(s.name, savedSpeakers);
              return (
                <div key={s.id || s.name} className="flex items-center justify-between gap-2 p-3 bg-slate-950 border border-slate-800 rounded-xl">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center text-lg shadow-sm shrink-0 ${theme.avatar}`} aria-hidden="true">
                      {s.avatarEmoji || '🎙️'}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-white truncate">{s.name}</span>
                        {s.role && (
                          <span className="px-2 py-0.5 text-[11px] rounded-full bg-slate-800 text-slate-300 font-medium border border-slate-700">
                            {s.role}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-slate-400 capitalize">
                        {s.color || 'indigo'} theme
                        {typeof s.useCount === 'number' && s.useCount > 1 ? ` · used ${s.useCount}×` : ''}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ${s.name}`}
                    onClick={() => onDeleteSpeaker(s.id || s.name)}
                    className="inline-flex items-center justify-center min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-3">
          <label htmlFor="saved-speaker-name" className="text-xs font-bold text-slate-300 flex items-center gap-1.5">
            <UserPlus size={13} className="text-indigo-400" aria-hidden="true" /> Add New Permanent Speaker
          </label>
          <div className="grid grid-cols-2 gap-2">
            <input
              id="saved-speaker-name"
              type="text"
              autoComplete="off"
              placeholder={__PUBLIC_BUILD__ ? 'Speaker Name (e.g. Jordan Reyes)' : 'Speaker Name (e.g. Rick)'}
              value={newSpeakerName}
              onChange={(e) => setNewSpeakerName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && newSpeakerName.trim()) {
                  e.preventDefault();
                  handleAdd();
                }
              }}
              className="col-span-2 px-3 py-2 sm:py-1.5 text-xs bg-slate-900 border border-slate-700 rounded-lg text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-400/50"
            />
            <select
              aria-label="Speaker role"
              value={newSpeakerRole}
              onChange={(e) => setNewSpeakerRole(e.target.value)}
              className="px-2.5 py-2 sm:py-1.5 text-xs bg-slate-900 border border-slate-700 rounded-lg text-slate-300 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-400/50 cursor-pointer"
            >
              <option value="Host">Host</option>
              <option value="Co-Host">Co-Host</option>
              <option value="Special Guest">Special Guest</option>
              <option value="Speaker">Speaker</option>
            </select>
            <select
              aria-label="Speaker theme color"
              value={newSpeakerColor}
              onChange={(e) => setNewSpeakerColor(e.target.value)}
              className="px-2.5 py-2 sm:py-1.5 text-xs bg-slate-900 border border-slate-700 rounded-lg text-slate-300 focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-400/50 cursor-pointer"
            >
              <option value="indigo">Indigo</option>
              <option value="purple">Purple</option>
              <option value="emerald">Emerald</option>
              <option value="sky">Sky Blue</option>
              <option value="amber">Amber</option>
              <option value="rose">Rose</option>
              <option value="cyan">Cyan</option>
              <option value="teal">Teal</option>
              <option value="orange">Orange</option>
              <option value="fuchsia">Fuchsia</option>
              <option value="pink">Pink</option>
              <option value="lime">Lime</option>
              <option value="violet">Violet</option>
              <option value="yellow">Yellow</option>
              <option value="blue">Blue</option>
              <option value="red">Red</option>
            </select>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap pt-1">
            <span className="text-[11px] text-slate-400 font-medium">Emoji:</span>
            {['🎙️', '🌹', '⚡', '🛸', '✨', '🧠', '👁️', '💫', '🎧', '👩‍🎨', '🌸', '👑', '👽', '🤖', '🔥', '⭐', '💡', '💬', '🕵️', '🧸', '🌟'].map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-label={`Select emoji ${emoji}`}
                aria-pressed={newSpeakerEmoji === emoji}
                onClick={() => setNewSpeakerEmoji(emoji)}
                className={`w-8 h-8 sm:w-7 sm:h-7 rounded-lg flex items-center justify-center text-sm transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
                  newSpeakerEmoji === emoji ? 'bg-indigo-600 text-white scale-105 sm:scale-110 shadow' : 'bg-slate-900 hover:bg-slate-800'
                }`}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleAdd}
            disabled={!newSpeakerName.trim()}
            className="w-full py-2 min-h-[40px] sm:min-h-0 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold rounded-lg transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            <Plus size={13} aria-hidden="true" /> Add to Permanent Directory
          </button>
        </div>

        <div className="flex justify-end pt-2 border-t border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 min-h-[40px] sm:min-h-0 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

export default SavedSpeakersModal;
