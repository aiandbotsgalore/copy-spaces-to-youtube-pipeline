import React, { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { attachAudioSource } from '../utils/hlsPlayer';
import { toFetchableUrl } from '../utils/audioUrl';
import { ensureR2StreamsLoaded, resolveR2StreamUrl } from '../utils/r2AudioStreams';
import { createMachine } from '../utils/stateMachine';

export interface StitchedAudioPart {
  partNumber: number;
  label: string;
  audioUrl: string;
  startSec: number;
  endSec: number | null;
  durationSec?: number;
}

export interface NowPlayingEpisode {
  id: number | string;
  title: string;
  audioUrl: string;
  durationLabel?: string;
  baseTitle?: string;
  parts?: StitchedAudioPart[];
}

export function resolveStitchedPartIndex(
  parts: StitchedAudioPart[],
  globalSec: number
): { index: number; localSec: number; part: StitchedAudioPart } {
  const sec = Math.max(0, Number.isFinite(globalSec) ? globalSec : 0);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const isLast = i === parts.length - 1;
    const end = isLast ? Number.POSITIVE_INFINITY : (p.endSec ?? Number.POSITIVE_INFINITY);
    if (sec >= p.startSec && sec < end) {
      return { index: i, localSec: Math.max(0, sec - p.startSec), part: p };
    }
  }
  const first = parts[0];
  return { index: 0, localSec: Math.max(0, sec - first.startSec), part: first };
}

export type AudioPlaybackState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'buffering'
  | 'paused'
  | 'ended'
  | 'error';

export interface PlayerControlsValue {
  current: NowPlayingEpisode | null;
  isPlaying: boolean;
  playbackState: AudioPlaybackState;
  playerError: string | null;
  playbackRate: number;
  volume: number;
  isMuted: boolean;
  getTime: () => { currentTime: number; duration: number };
  play: (episode: NowPlayingEpisode, startTime?: number) => void;
  togglePlay: () => void;
  seek: (time: number) => void;
  skip: (seconds: number) => void;
  setPlaybackRate: (rate: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  close: () => void;
}

export interface PlayerTimeValue {
  currentTime: number;
  duration: number;
}

export interface PlayerContextValue extends PlayerControlsValue, PlayerTimeValue {}

export interface PlayerTimeStore {
  getSnapshot: () => PlayerTimeValue;
  subscribe: (listener: () => void) => () => void;
  set: (currentTime?: number, duration?: number) => void;
}

export function createPlayerTimeStore(): PlayerTimeStore {
  let snapshot: PlayerTimeValue = { currentTime: 0, duration: 0 };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (nextTime, nextDuration) => {
      const resolvedTime = nextTime !== undefined && Number.isFinite(nextTime) ? nextTime : snapshot.currentTime;
      const resolvedDur = nextDuration !== undefined && Number.isFinite(nextDuration) ? nextDuration : snapshot.duration;
      if (resolvedTime === snapshot.currentTime && resolvedDur === snapshot.duration) return;
      snapshot = { currentTime: resolvedTime, duration: resolvedDur };
      listeners.forEach(fn => fn());
    },
  };
}

const PlayerControlsContext = createContext<PlayerControlsValue | null>(null);
const PlayerTimeStoreContext = createContext<PlayerTimeStore | null>(null);

type AudioPlayerEvent =
  | 'ATTACH_SOURCE'
  | 'METADATA_LOADED'
  | 'CAN_PLAY'
  | 'PLAYING'
  | 'WAITING'
  | 'PAUSE'
  | 'ENDED'
  | 'ERROR'
  | 'CLOSE';

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [current, setCurrent] = useState<NowPlayingEpisode | null>(null);
  const [playbackState, setPlaybackState] = useState<AudioPlaybackState>('idle');
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [playbackRate, setPlaybackRateState] = useState(1);
  const [volume, setVolumeState] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  useEffect(() => {
    void ensureR2StreamsLoaded();
  }, []);

  const prevVolumeRef = useRef(1);

  const timeStoreRef = useRef<PlayerTimeStore | null>(null);
  if (!timeStoreRef.current) {
    timeStoreRef.current = createPlayerTimeStore();
  }
  const timeStore = timeStoreRef.current;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const hlsCleanupRef = useRef<(() => void) | null>(null);
  const isHlsActiveRef = useRef<boolean>(false);
  const playGenRef = useRef<number>(0);
  const activePartsRef = useRef<StitchedAudioPart[] | null>(null);
  const activePartIndexRef = useRef<number>(0);
  const partDurationsRef = useRef<number[]>([]);
  const activeBaseEpisodeRef = useRef<NowPlayingEpisode | null>(null);
  const playbackStateRef = useRef<AudioPlaybackState>('idle');
  const playbackRateRef = useRef<number>(1);
  const volumeRef = useRef<number>(1);
  const isMutedRef = useRef<boolean>(false);
  playbackStateRef.current = playbackState;
  playbackRateRef.current = playbackRate;
  volumeRef.current = volume;
  isMutedRef.current = isMuted;

  // Initialize Audio Player State Machine for Agent Introspection (AX)
  const playerMachineRef = useRef(
    createMachine<AudioPlaybackState, AudioPlayerEvent>(
      {
        id: 'audio-player',
        initial: 'idle',
        states: {
          idle: { ATTACH_SOURCE: 'loading' },
          loading: {
            METADATA_LOADED: 'ready',
            CAN_PLAY: 'ready',
            PLAYING: 'playing',
            ERROR: 'error',
            CLOSE: 'idle',
          },
          ready: {
            PLAYING: 'playing',
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
          playing: {
            PAUSE: 'paused',
            WAITING: 'buffering',
            ENDED: 'ended',
            ERROR: 'error',
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
          buffering: {
            PLAYING: 'playing',
            PAUSE: 'paused',
            ERROR: 'error',
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
          paused: {
            PLAYING: 'playing',
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
          ended: {
            PLAYING: 'playing',
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
          error: {
            ATTACH_SOURCE: 'loading',
            CLOSE: 'idle',
          },
        },
        onTransition: (_from, to) => {
          setPlaybackState(to);
        },
      },
      { current: null }
    )
  );

  const dispatchEvent = useCallback((event: AudioPlayerEvent, errorMsg?: string) => {
    if (errorMsg !== undefined) {
      setPlayerError(errorMsg);
    } else if (event !== 'ERROR') {
      setPlayerError(null);
    }
    playerMachineRef.current.send(event);
  }, []);

  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'metadata';
    audioRef.current = audio;
    audio.playbackRate = playbackRate;
    audio.volume = volume;
    audio.muted = isMuted;

    const computeTotalStitchedDuration = () => {
      const parts = activePartsRef.current;
      if (!parts || !parts.length) return 0;
      let total = 0;
      for (let i = 0; i < parts.length; i++) {
        const measured = partDurationsRef.current[i];
        if (Number.isFinite(measured) && measured > 0) {
          total += measured;
        } else if (parts[i].durationSec && parts[i].durationSec! > 0) {
          total += parts[i].durationSec!;
        } else if (parts[i].endSec !== null && parts[i].endSec! > parts[i].startSec) {
          total += parts[i].endSec! - parts[i].startSec;
        }
      }
      return total;
    };

    const applyPendingSeek = () => {
      if (pendingSeekRef.current !== null && audio.duration) {
        const targetLocal = Math.max(0, Math.min(pendingSeekRef.current, audio.duration));
        audio.currentTime = targetLocal;
        const parts = activePartsRef.current;
        const partStart = parts ? (parts[activePartIndexRef.current]?.startSec || 0) : 0;
        const totalDur = parts ? computeTotalStitchedDuration() : (Number.isFinite(audio.duration) ? audio.duration : undefined);
        timeStore.set(partStart + targetLocal, totalDur);
        pendingSeekRef.current = null;
      }
    };

    const onTime = () => {
      if (pendingSeekRef.current === null) {
        const parts = activePartsRef.current;
        const partStart = parts ? (parts[activePartIndexRef.current]?.startSec || 0) : 0;
        const totalDur = parts ? computeTotalStitchedDuration() : undefined;
        timeStore.set(partStart + audio.currentTime, totalDur && totalDur > 0 ? totalDur : undefined);
      }
    };
    const onLoaded = () => {
      const parts = activePartsRef.current;
      if (parts && Number.isFinite(audio.duration) && audio.duration > 0) {
        partDurationsRef.current[activePartIndexRef.current] = audio.duration;
        const totalDur = computeTotalStitchedDuration();
        timeStore.set(undefined, totalDur > 0 ? totalDur : audio.duration);
      } else {
        timeStore.set(undefined, Number.isFinite(audio.duration) ? audio.duration : 0);
      }
      applyPendingSeek();
      dispatchEvent('METADATA_LOADED');
    };
    const onCanPlay = () => {
      applyPendingSeek();
      dispatchEvent('CAN_PLAY');
    };
    const onPlaying = () => dispatchEvent('PLAYING');
    const onWaiting = () => dispatchEvent('WAITING');
    const onPause = () => {
      if (audio.currentTime < audio.duration) {
        dispatchEvent('PAUSE');
      }
    };
    const onEnded = () => {
      const parts = activePartsRef.current;
      const baseEp = activeBaseEpisodeRef.current;
      const nextIdx = activePartIndexRef.current + 1;
      if (parts && baseEp && nextIdx < parts.length) {
        const nextPart = parts[nextIdx];
        const gen = ++playGenRef.current;
        activePartIndexRef.current = nextIdx;
        pendingSeekRef.current = 0;
        if (isHlsActiveRef.current) {
          hlsCleanupRef.current?.();
        }
        audio.preload = 'metadata';
        const streamUrl = resolveR2StreamUrl(nextPart.audioUrl) ?? toFetchableUrl(nextPart.audioUrl);
        dispatchEvent('ATTACH_SOURCE');
        const { isHls, destroy } = attachAudioSource(audio, streamUrl);
        isHlsActiveRef.current = isHls;
        hlsCleanupRef.current = destroy;
        audio.playbackRate = playbackRateRef.current;
        audio.volume = volumeRef.current;
        audio.muted = isMutedRef.current;
        const baseName = baseEp.baseTitle || baseEp.title;
        setCurrent({
          ...baseEp,
          title: `${baseName} (${nextPart.label})`,
          audioUrl: nextPart.audioUrl,
        });
        const totalDur = computeTotalStitchedDuration();
        timeStore.set(nextPart.startSec, totalDur > 0 ? totalDur : undefined);
        audio.play().catch((err: Error) => {
          if (gen !== playGenRef.current) return;
          const msg = err?.message || '';
          if (err?.name === 'AbortError' || /interrupted by a new load request/i.test(msg)) return;
          dispatchEvent('ERROR', msg || 'Playback failed');
        });
        return;
      }
      dispatchEvent('ENDED');
    };
    const onError = () => {
      if (!audio.getAttribute('src') && !audio.src) return;
      const msg = audio.error?.message || 'Error occurred during audio playback';
      dispatchEvent('ERROR', msg);
    };

    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('loadedmetadata', onLoaded);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    return () => {
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('loadedmetadata', onLoaded);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.pause();
      hlsCleanupRef.current?.();
      hlsCleanupRef.current = null;
    };
  }, [dispatchEvent, timeStore]);

  const setPlaybackRate = useCallback((rate: number) => {
    setPlaybackRateState(rate);
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setVolumeState(clamped);
    if (audioRef.current) {
      audioRef.current.volume = clamped;
      if (clamped > 0 && isMuted) {
        audioRef.current.muted = false;
        setIsMuted(false);
      }
    }
  }, [isMuted]);

  const toggleMute = useCallback(() => {
    if (!audioRef.current) return;
    if (isMuted) {
      audioRef.current.muted = false;
      setIsMuted(false);
      if (volume === 0) {
        setVolume(prevVolumeRef.current || 0.8);
      }
    } else {
      prevVolumeRef.current = volume;
      audioRef.current.muted = true;
      setIsMuted(true);
    }
  }, [isMuted, volume, setVolume]);

  const switchStitchedPart = useCallback((targetIdx: number, localSec: number, shouldPlay: boolean) => {
    const audio = audioRef.current;
    const parts = activePartsRef.current;
    const baseEp = activeBaseEpisodeRef.current;
    if (!audio || !parts || !baseEp || targetIdx < 0 || targetIdx >= parts.length) return;
    const targetPart = parts[targetIdx];
    const gen = ++playGenRef.current;
    activePartIndexRef.current = targetIdx;
    pendingSeekRef.current = localSec;
    if (isHlsActiveRef.current) {
      hlsCleanupRef.current?.();
    }
    audio.preload = 'metadata';
    const streamUrl = resolveR2StreamUrl(targetPart.audioUrl) ?? toFetchableUrl(targetPart.audioUrl);
    dispatchEvent('ATTACH_SOURCE');
    const { isHls, destroy } = attachAudioSource(audio, streamUrl);
    isHlsActiveRef.current = isHls;
    hlsCleanupRef.current = destroy;
    audio.playbackRate = playbackRateRef.current;
    audio.volume = volumeRef.current;
    audio.muted = isMutedRef.current;
    const baseName = baseEp.baseTitle || baseEp.title;
    setCurrent({
      ...baseEp,
      title: parts.length > 1 ? `${baseName} (${targetPart.label})` : baseName,
      audioUrl: targetPart.audioUrl,
    });
    const totalDur = partDurationsRef.current.reduce((sum, d, i) => {
      if (Number.isFinite(d) && d > 0) return sum + d;
      const p = parts[i];
      if (p.durationSec && p.durationSec > 0) return sum + p.durationSec;
      if (p.endSec !== null && p.endSec > p.startSec) return sum + (p.endSec - p.startSec);
      return sum;
    }, 0);
    timeStore.set(targetPart.startSec + localSec, totalDur > 0 ? totalDur : 0);
    if (shouldPlay) {
      audio.play().catch((err: Error) => {
        if (gen !== playGenRef.current) return;
        const msg = err?.message || '';
        if (err?.name === 'AbortError' || /interrupted by a new load request/i.test(msg)) return;
        dispatchEvent('ERROR', msg || 'Playback failed');
      });
    }
  }, [dispatchEvent, timeStore]);

  const seek = useCallback((time: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const parts = activePartsRef.current;
    if (parts && parts.length > 1) {
      const { index, localSec, part } = resolveStitchedPartIndex(parts, time);
      if (index !== activePartIndexRef.current) {
        const shouldResume = playbackStateRef.current === 'playing' || playbackStateRef.current === 'buffering' || !audio.paused;
        switchStitchedPart(index, localSec, shouldResume);
        return;
      }
      if (audio.readyState >= 1) {
        audio.currentTime = localSec;
        timeStore.set(part.startSec + localSec);
        pendingSeekRef.current = null;
      } else {
        pendingSeekRef.current = localSec;
        timeStore.set(part.startSec + localSec);
      }
      return;
    }
    if (audio.readyState >= 1) {
      audio.currentTime = time;
      timeStore.set(time);
      pendingSeekRef.current = null;
    } else {
      pendingSeekRef.current = time;
      timeStore.set(time);
    }
  }, [timeStore, switchStitchedPart]);

  const skip = useCallback((deltaSeconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const parts = activePartsRef.current;
    const snap = timeStore.getSnapshot();
    const knownDuration = snap.duration;
    const maxDuration = (parts && parts.length > 1
      ? knownDuration
      : (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : knownDuration)) || Infinity;
    const currentGlobal = parts && parts.length > 1
      ? ((parts[activePartIndexRef.current]?.startSec || 0) + audio.currentTime)
      : audio.currentTime;
    const target = Math.max(0, Math.min(currentGlobal + deltaSeconds, maxDuration));
    seek(target);
  }, [timeStore, seek]);

  const play = useCallback((episode: NowPlayingEpisode, startTime?: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const gen = ++playGenRef.current;
    const parts = episode.parts && episode.parts.length > 1 ? episode.parts : null;

    if (parts) {
      const globalTarget = startTime !== undefined && startTime !== null ? Math.max(0, startTime) : 0;
      const { index, localSec, part } = resolveStitchedPartIndex(parts, globalTarget);
      const isSameStitchedEpisode =
        current?.id === episode.id &&
        activePartsRef.current?.length === parts.length &&
        activePartsRef.current.every((p, i) => p.audioUrl === parts[i].audioUrl);

      if (isSameStitchedEpisode && index === activePartIndexRef.current) {
        if (startTime !== undefined && startTime !== null) {
          if (audio.readyState >= 1) {
            audio.currentTime = localSec;
            timeStore.set(part.startSec + localSec);
            pendingSeekRef.current = null;
          } else {
            pendingSeekRef.current = localSec;
            timeStore.set(part.startSec + localSec);
          }
        }
        audio.play().catch((err: Error) => {
          if (gen !== playGenRef.current) return;
          const msg = err?.message || '';
          if (err?.name === 'AbortError' || /interrupted by a new load request/i.test(msg)) return;
          dispatchEvent('ERROR', msg || 'Playback failed');
        });
        return;
      }

      if (!isSameStitchedEpisode) {
        activePartsRef.current = parts;
        partDurationsRef.current = parts.map(p => p.durationSec || 0);
      }
      activeBaseEpisodeRef.current = episode;
      switchStitchedPart(index, localSec, true);
      return;
    }

    activePartsRef.current = null;
    activePartIndexRef.current = 0;
    partDurationsRef.current = [];
    activeBaseEpisodeRef.current = null;

    if (startTime !== undefined && startTime !== null) {
      pendingSeekRef.current = startTime;
    }

    if (current?.id !== episode.id || current?.audioUrl !== episode.audioUrl) {
      if (isHlsActiveRef.current) {
        hlsCleanupRef.current?.();
      }
      audio.preload = 'metadata';
      const streamUrl = resolveR2StreamUrl(episode.audioUrl) ?? toFetchableUrl(episode.audioUrl);
      dispatchEvent('ATTACH_SOURCE');
      const { isHls, destroy } = attachAudioSource(audio, streamUrl);
      isHlsActiveRef.current = isHls;
      hlsCleanupRef.current = destroy;
      audio.playbackRate = playbackRate;
      audio.volume = volume;
      audio.muted = isMuted;
      setCurrent(episode);
      timeStore.set(startTime || 0, 0);
      if (startTime !== undefined && startTime !== null && audio.readyState >= 1) {
        audio.currentTime = startTime;
      }
    } else if (startTime !== undefined && startTime !== null) {
      if (audio.readyState >= 1) {
        audio.currentTime = startTime;
        timeStore.set(startTime);
        pendingSeekRef.current = null;
      } else {
        pendingSeekRef.current = startTime;
      }
    }

    audio.play().catch((err: Error) => {
      if (gen !== playGenRef.current) return;
      const msg = err?.message || '';
      if (err?.name === 'AbortError' || /interrupted by a new load request/i.test(msg)) return;
      dispatchEvent('ERROR', msg || 'Playback failed');
    });
  }, [current, playbackRate, volume, isMuted, dispatchEvent, timeStore, switchStitchedPart]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !current) return;
    if (playbackState === 'playing' || playbackState === 'buffering') {
      audio.pause();
    } else {
      const gen = ++playGenRef.current;
      audio.play().catch((err: Error) => {
        if (gen !== playGenRef.current) return;
        const msg = err?.message || '';
        if (err?.name === 'AbortError' || /interrupted by a new load request/i.test(msg)) return;
        dispatchEvent('ERROR', msg || 'Playback failed');
      });
    }
  }, [current, playbackState, dispatchEvent]);

  const close = useCallback(() => {
    const audio = audioRef.current;
    if (audio) audio.pause();
    hlsCleanupRef.current?.();
    hlsCleanupRef.current = null;
    isHlsActiveRef.current = false;
    activePartsRef.current = null;
    activePartIndexRef.current = 0;
    partDurationsRef.current = [];
    activeBaseEpisodeRef.current = null;
    if (audio) {
      if (typeof audio.removeAttribute === 'function') {
        audio.removeAttribute('src');
      } else {
        audio.src = '';
      }
      if (typeof audio.load === 'function') {
        audio.load();
      }
    }
    dispatchEvent('CLOSE');
    setCurrent(null);
    timeStore.set(0, 0);
    pendingSeekRef.current = null;
  }, [dispatchEvent, timeStore]);

  // Backward compatible isPlaying boolean
  const isPlaying = playbackState === 'playing' || playbackState === 'buffering';

  // Global Keyboard Shortcuts for audio controls (Space, ←/→ = 1s, Shift+←/→ = 15s, M)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't intercept when user is typing in form fields
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target as HTMLElement)?.isContentEditable) {
        return;
      }

      // Yield Space / ArrowLeft / ArrowRight when Montage Studio is mounted (it owns transport hotkeys)
      if (
        (e.code === 'Space' || e.code === 'ArrowLeft' || e.code === 'ArrowRight') &&
        document.querySelector('[data-component="montage-studio"]')
      ) {
        return;
      }

      if (e.code === 'Space' && current) {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft' && current) {
        e.preventDefault();
        skip(e.shiftKey ? -15 : -1);
      } else if (e.code === 'ArrowRight' && current) {
        e.preventDefault();
        skip(e.shiftKey ? 15 : 1);
      } else if ((e.key === 'm' || e.key === 'M') && current) {
        e.preventDefault();
        toggleMute();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [current, togglePlay, skip, toggleMute]);

  const getTime = useCallback(() => timeStore.getSnapshot(), [timeStore]);

  const controlsValue = useMemo<PlayerControlsValue>(
    () => ({
      current,
      isPlaying,
      playbackState,
      playerError,
      playbackRate,
      volume,
      isMuted,
      getTime,
      play,
      togglePlay,
      seek,
      skip,
      setPlaybackRate,
      setVolume,
      toggleMute,
      close,
    }),
    [
      current,
      isPlaying,
      playbackState,
      playerError,
      playbackRate,
      volume,
      isMuted,
      getTime,
      play,
      togglePlay,
      seek,
      skip,
      setPlaybackRate,
      setVolume,
      toggleMute,
      close,
    ]
  );

  return (
    <PlayerControlsContext.Provider value={controlsValue}>
      <PlayerTimeStoreContext.Provider value={timeStore}>
        {children}
      </PlayerTimeStoreContext.Provider>
    </PlayerControlsContext.Provider>
  );
};

export function usePlayerControls(): PlayerControlsValue {
  const ctx = useContext(PlayerControlsContext);
  if (!ctx) throw new Error('usePlayerControls must be used within a PlayerProvider');
  return ctx;
}

export function usePlayerTimeSelector<T>(
  selector: (time: PlayerTimeValue) => T,
  isEqual: (a: T, b: T) => boolean = Object.is
): T {
  const store = useContext(PlayerTimeStoreContext);
  if (!store) throw new Error('usePlayerTimeSelector must be used within a PlayerProvider');
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  const cachedRef = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as unknown as T });

  const getSelectedSnapshot = useCallback(() => {
    const next = selectorRef.current(store.getSnapshot());
    if (cachedRef.current.has && isEqualRef.current(cachedRef.current.value, next)) {
      return cachedRef.current.value;
    }
    cachedRef.current = { has: true, value: next };
    return next;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSelectedSnapshot, getSelectedSnapshot);
}

export function usePlayerTime(): PlayerTimeValue {
  const store = useContext(PlayerTimeStoreContext);
  if (!store) throw new Error('usePlayerTime must be used within a PlayerProvider');
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function usePlayer(): PlayerContextValue {
  const controls = usePlayerControls();
  const time = usePlayerTime();
  return useMemo(() => ({ ...controls, ...time }), [controls, time]);
}
