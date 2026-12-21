/**
 * Minimal public-build stub for utils/copilotExecutor.ts (AI Copilot is omitted from
 * the public website v1 launch, eliminating internal script/montage dependencies).
 */
import type { CopilotAction, ActionExecutionStatus, ActionSnapshot } from './copilotTypes';
import type { EnhancedConfig } from '../types';

export interface CopilotExecutionContext {
  config: EnhancedConfig;
  updateConfig: (updates: Partial<EnhancedConfig>) => void;
  montage: Record<string, unknown>;
  player: Record<string, unknown>;
  navigateToPanel?: (panel: string) => void;
  loadEpisodeInTranscript?: (tag: string) => void;
}

export interface ExecutionResult {
  ok: boolean;
  status: ActionExecutionStatus;
  resultData?: unknown;
  errorMessage?: string;
  snapshot?: ActionSnapshot;
}

export function resetTurnActionLimits(): void {}

export async function executeCopilotAction(
  _action: CopilotAction,
  _ctx: CopilotExecutionContext,
  _options?: { confirmed?: boolean }
): Promise<ExecutionResult> {
  return {
    ok: false,
    status: 'failed',
    errorMessage: 'AI Copilot is disabled on the public web edition.',
  };
}

export async function revertCopilotAction(
  _action: CopilotAction,
  _ctx: CopilotExecutionContext
): Promise<{ ok: boolean; error?: string }> {
  return { ok: false, error: 'AI Copilot is disabled on the public web edition.' };
}
