import React, { useEffect, useRef, useState } from 'react';
import { formatSeconds } from '../../utils/transcriptData';
import { usePlayerTime } from '../../contexts/PlayerContext';

export interface LaneTurn {
  id: string;
  startSec: number;
  endSec: number | null;
  speaker: string;
}

export interface LaneBand {
  startSec: number;
  endSec: number;
  score: number;
}

export interface SpeakerLaneProps {
  turns: LaneTurn[];
  duration: number;
  /** null when this episode is not the one loaded in the player; omit to subscribe directly to active player time */
  currentTime?: number | null;
  isCurrentEpisode?: boolean;
  speakerFilter: string;
  getDotClass: (speaker: string) => string;
  hotMarks?: number[];
  bands?: LaneBand[];
  onBandClick?: (band: LaneBand) => void;
  onSeek: (sec: number) => void;
}

const TAILWIND_HEX: Array<[RegExp, string]> = [
  [/\bindigo\b|-indigo-/, '#818cf8'],
  [/\bpurple\b|-purple-/, '#c084fc'],
  [/\bemerald\b|-emerald-/, '#34d399'],
  [/\bsky\b|-sky-/, '#38bdf8'],
  [/\bamber\b|-amber-/, '#fbbf24'],
  [/\brose\b|-rose-/, '#fb7185'],
  [/\bcyan\b|-cyan-/, '#22d3ee'],
  [/\bfuchsia\b|-fuchsia-/, '#e879f9'],
  [/\bteal\b|-teal-/, '#2dd4bf'],
  [/\borange\b|-orange-/, '#fb923c'],
  [/\bpink\b|-pink-/, '#f472b6'],
  [/\blime\b|-lime-/, '#a3e635'],
  [/\bviolet\b|-violet-/, '#a78bfa'],
  [/\byellow\b|-yellow-/, '#facc15'],
  [/\bblue\b|-blue-/, '#60a5fa'],
  [/\bred\b|-red-/, '#f87171'],
  [/\ba0\b|-a0/, '#a78bfa'],
  [/\ba1\b|-a1/, '#7557ff'],
];

function resolveDotColorHex(dotClass: string): string {
  for (const [pattern, hex] of TAILWIND_HEX) {
    if (pattern.test(dotClass)) return hex;
  }
  return '#94a3b8';
}

export function paintSpeakerTimeline(
  canvas: HTMLCanvasElement,
  turns: LaneTurn[],
  durationSec: number,
  speakerFilter: string,
  getDotClass: (speaker: string) => string,
  hotMarks?: number[],
  bands?: LaneBand[]
): Int32Array {
  const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
  const cssW = Math.max(1, canvas.clientWidth);
  const cssH = Math.max(1, canvas.clientHeight);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx || durationSec <= 0) return new Int32Array(0);
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  // Draw highlight clip bands behind turn bars
  if (bands && bands.length > 0) {
    for (const b of bands) {
      const x1 = Math.max(0, Math.floor((b.startSec / durationSec) * cssW));
      const w = Math.max(3, Math.ceil(((b.endSec - b.startSec) / durationSec) * cssW));
      const alpha = 0.12 + Math.min(1, Math.max(0, b.score / 100)) * 0.38;
      ctx.fillStyle = `rgba(167, 139, 250, ${alpha.toFixed(3)})`;
      ctx.fillRect(x1, 0, w, cssH);
    }
  }

  const pixelToTurn = new Int32Array(cssW).fill(-1);
  const pathsByStyle = new Map<string, Array<[number, number]>>();
  const colorCache = new Map<string, string>();
  const topY = Math.round(cssH * 0.21);
  const barH = Math.max(4, cssH - topY * 2);

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const end = t.endSec !== null && t.endSec > t.startSec ? t.endSec : t.startSec + 2;
    const x1 = Math.max(0, Math.floor((t.startSec / durationSec) * cssW));
    const x2 = Math.min(cssW, Math.max(x1 + 2, Math.ceil((end / durationSec) * cssW)));
    let hex = colorCache.get(t.speaker);
    if (!hex) {
      hex = resolveDotColorHex(getDotClass(t.speaker));
      colorCache.set(t.speaker, hex);
    }
    const dimmed = speakerFilter !== 'ALL' && t.speaker !== speakerFilter;
    const styleKey = `${hex}|${dimmed ? '0.15' : '0.9'}`;
    let spans = pathsByStyle.get(styleKey);
    if (!spans) {
      spans = [];
      pathsByStyle.set(styleKey, spans);
    }
    const prev = spans[spans.length - 1];
    if (prev && x1 <= prev[1]) {
      prev[1] = Math.max(prev[1], x2);
    } else {
      spans.push([x1, x2]);
    }
    for (let px = x1; px < x2; px++) pixelToTurn[px] = i;
  }

  for (const [styleKey, spans] of pathsByStyle) {
    const [hex, alphaStr] = styleKey.split('|');
    ctx.globalAlpha = Number(alphaStr);
    ctx.fillStyle = hex;
    ctx.beginPath();
    for (const [x1, x2] of spans) {
      ctx.rect(x1, topY, x2 - x1, barH);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  if (hotMarks && hotMarks.length > 0) {
    ctx.fillStyle = '#f43f5e';
    ctx.beginPath();
    const markW = Math.max(3, Math.ceil(cssW * 0.012));
    for (const s of hotMarks) {
      const x1 = Math.max(0, Math.floor((s / durationSec) * cssW));
      ctx.rect(x1, cssH - 4, markW, 4);
    }
    ctx.fill();
  }

  return pixelToTurn;
}

const SpeakerLaneLivePlayhead: React.FC<{ total: number }> = ({ total }) => {
  const { currentTime } = usePlayerTime();
  return (
    <div
      className="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_6px_rgba(255,255,255,0.7)] pointer-events-none z-[2]"
      style={{ left: `${Math.min(100, (currentTime / total) * 100)}%` }}
    />
  );
};

/** Canvas-rendered LOD speaker timeline. Click anywhere to seek, hover for speaker turn tooltip. */
export const SpeakerLane: React.FC<SpeakerLaneProps> = ({
  turns, duration, currentTime, isCurrentEpisode, speakerFilter, getDotClass, hotMarks, bands, onBandClick, onSeek,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pixelToTurnRef = useRef<Int32Array>(new Int32Array(0));
  const [hoverTitle, setHoverTitle] = useState<string>('');
  const [resizeTick, setResizeTick] = useState(0);
  const total = Math.max(1, duration);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick(t => t + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    pixelToTurnRef.current = paintSpeakerTimeline(canvas, turns, total, speakerFilter, getDotClass, hotMarks, bands);
  }, [turns, total, speakerFilter, getDotClass, hotMarks, bands, resizeTick]);

  const handleMouseMove = (e: React.MouseEvent) => {
    const el = ref.current;
    const map = pixelToTurnRef.current;
    if (!el || !map.length) return;
    const rect = el.getBoundingClientRect();
    const px = Math.min(map.length - 1, Math.max(0, Math.floor(e.clientX - rect.left)));
    const idx = map[px];
    if (idx >= 0 && idx < turns.length) {
      const t = turns[idx];
      const nextTitle = `${t.speaker} • ${formatSeconds(t.startSec)}`;
      if (nextTitle !== hoverTitle) setHoverTitle(nextTitle);
    } else if (hoverTitle) {
      setHoverTitle('');
    }
  };

  const seekFromEvent = (e: React.MouseEvent) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const sec = frac * total;
    if (bands && onBandClick) {
      const hitBand = bands.find(b => sec >= b.startSec && sec <= b.endSec);
      if (hitBand) {
        onBandClick(hitBand);
        return;
      }
    }
    onSeek(sec);
  };

  return (
    <div className="px-4 md:px-6 pt-3 bg-bg flex-shrink-0">
      <div
        ref={ref}
        onClick={seekFromEvent}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => hoverTitle && setHoverTitle('')}
        title={hoverTitle}
        className="relative h-14 rounded-lg border border-line bg-row overflow-hidden cursor-pointer"
        role="slider"
        aria-label="Episode timeline"
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(currentTime ?? 0)}
        tabIndex={0}
      >
        <canvas
          ref={canvasRef}
          className="absolute inset-0 w-full h-full block pointer-events-none"
          aria-hidden="true"
        />

        {currentTime !== undefined ? (
          currentTime !== null && (
            <div
              className="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_6px_rgba(255,255,255,0.7)] pointer-events-none z-[2]"
              style={{ left: `${Math.min(100, (currentTime / total) * 100)}%` }}
            />
          )
        ) : (
          isCurrentEpisode && <SpeakerLaneLivePlayhead total={total} />
        )}
      </div>
    </div>
  );
};
