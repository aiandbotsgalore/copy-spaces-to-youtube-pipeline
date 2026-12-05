export type RenameScope = 'all' | 'turn';

export interface SpeakerOverrideEntry {
  name: string;
  profileId?: string;
}

export function makeTurnOverrideKey(
  rawStartSec: number,
  rawEndSec: number | null,
  rawSpeaker: string,
): string {
  const start = Number.isFinite(rawStartSec) ? rawStartSec.toFixed(2) : '0.00';
  const end = rawEndSec !== null && Number.isFinite(rawEndSec) ? rawEndSec.toFixed(2) : '';
  return `${start}_${end}_${rawSpeaker}`;
}

export function resolveUtteranceSpeaker(args: {
  turnOverride?: SpeakerOverrideEntry;
  clusterOverride?: string;
  defaultName: string;
}): string {
  const turnName = args.turnOverride?.name?.trim();
  if (turnName) return turnName;
  const clusterName = args.clusterOverride?.trim();
  if (clusterName) return clusterName;
  return args.defaultName;
}
