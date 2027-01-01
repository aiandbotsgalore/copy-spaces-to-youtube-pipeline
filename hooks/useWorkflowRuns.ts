import { useState, useCallback, useEffect, useRef } from 'react';
import { WorkflowRun, EnhancedConfig } from '../types';
import { getWorkflowRuns } from '../utils/github';
import { cloudJobToWorkflowRun, listCloudJobs } from '../utils/cloudApi';
import { createMachine } from '../utils/stateMachine';

// 15s while a run is active, matching the Active Operations Tracker decision.
export const RUN_POLL_INTERVAL_MS = 15000;

export function isActiveRun(run: WorkflowRun): boolean {
  return (
    run.status === 'in_progress' ||
    run.status === 'queued' ||
    run.status === 'waiting' ||
    run.status === 'pending' ||
    run.status === 'requested'
  );
}

export type WorkflowRunsStatus = 'idle' | 'loading' | 'polling' | 'settled' | 'error';

type WorkflowEvent = 'START_FETCH' | 'FETCH_SUCCESS' | 'START_POLL' | 'STOP_POLL' | 'FETCH_ERROR' | 'RESET';

interface UseWorkflowRunsResult {
  runs: WorkflowRun[];
  status: WorkflowRunsStatus;
  loading: boolean;
  error: string;
  loaded: boolean;
  isLive: boolean;
  refresh: (silent?: boolean) => Promise<WorkflowRun[] | undefined>;
}

/**
 * Fetches and auto-polls GitHub Actions workflow runs for the configured repo.
 * Polling starts automatically whenever any run is active and stops once
 * everything settles, backed by an explicit state machine with Agent Bridge support.
 */
export function useWorkflowRuns(
  config: EnhancedConfig,
  autoLoad = true,
  cloudUserId?: string | null
): UseWorkflowRunsResult {
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [status, setStatus] = useState<WorkflowRunsStatus>('idle');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);

  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();
  const sourceKey = cloudUserId ? `cloud:${cloudUserId}` : `gh:${owner}/${repo}`;
  const sourceKeyRef = useRef(sourceKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      inFlightRef.current = false;
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, []);

  const machineRef = useRef(
    createMachine<WorkflowRunsStatus, WorkflowEvent>(
      {
        id: 'workflow-runs',
        initial: 'idle',
        states: {
          idle: { START_FETCH: 'loading', FETCH_ERROR: 'error', RESET: 'idle' },
          loading: {
            FETCH_SUCCESS: 'settled',
            START_POLL: 'polling',
            FETCH_ERROR: 'error',
            RESET: 'idle',
          },
          settled: {
            START_FETCH: 'loading',
            START_POLL: 'polling',
            FETCH_ERROR: 'error',
            RESET: 'idle',
          },
          polling: {
            STOP_POLL: 'settled',
            START_FETCH: 'polling',
            FETCH_ERROR: 'error',
            RESET: 'idle',
          },
          error: {
            START_FETCH: 'loading',
            RESET: 'idle',
          },
        },
        onTransition: (_from, to) => {
          if (mountedRef.current) {
            setStatus(to);
          }
        },
      },
      {}
    )
  );

  const hasRepo = !!(owner && repo);
  const canFetch = Boolean(cloudUserId) || hasRepo;

  // Reset loaded state cleanly if the active Cloud user or GitHub repo changes while mounted.
  useEffect(() => {
    if (sourceKeyRef.current === sourceKey) return;
    sourceKeyRef.current = sourceKey;
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    setRuns([]);
    setError('');
    setLoaded(false);
    machineRef.current.send('RESET');
  }, [sourceKey]);

  const fetchRuns = useCallback(async (silent = false) => {
    if (!canFetch) return undefined;
    if (silent && inFlightRef.current) return undefined;
    const seq = ++requestSeqRef.current;
    inFlightRef.current = true;
    if (!silent) {
      machineRef.current.send('START_FETCH');
    }
    setError('');
    try {
      const data = cloudUserId
        ? (await listCloudJobs()).map(cloudJobToWorkflowRun)
        : await getWorkflowRuns(config.githubToken || '', owner, repo);
      if (!mountedRef.current || seq !== requestSeqRef.current) return undefined;
      setRuns(data);
      setLoaded(true);
      const hasActive = data.some(isActiveRun);
      if (hasActive) {
        machineRef.current.send('START_POLL');
      } else {
        machineRef.current.send(machineRef.current.getState() === 'polling' ? 'STOP_POLL' : 'FETCH_SUCCESS');
      }
      return data;
    } catch (e) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return undefined;
      const msg = (e as Error).message || 'Failed to fetch workflow runs';
      if (!silent) {
        setError(msg);
        machineRef.current.send('FETCH_ERROR');
      }
      return undefined;
    } finally {
      if (seq === requestSeqRef.current) {
        inFlightRef.current = false;
      }
    }
  }, [config.githubToken, owner, repo, canFetch, cloudUserId]);

  useEffect(() => {
    if (autoLoad && canFetch && !loaded && status === 'idle') {
      fetchRuns();
    }
  }, [autoLoad, canFetch, loaded, status, fetchRuns]);

  // Auto-poll while any run is active; stop as soon as everything settles.
  useEffect(() => {
    if (!loaded) return;
    const hasActive = runs.some(isActiveRun);
    const pollMs = cloudUserId ? 3500 : RUN_POLL_INTERVAL_MS;

    if (hasActive && !pollRef.current) {
      machineRef.current.send('START_POLL');
      pollRef.current = setInterval(async () => {
        const updated = await fetchRuns(true);
        if (!mountedRef.current) return;
        if (updated && !updated.some(isActiveRun)) {
          if (pollRef.current) {
            clearInterval(pollRef.current);
            pollRef.current = null;
          }
          machineRef.current.send('STOP_POLL');
        }
      }, pollMs);
    } else if (!hasActive && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
      machineRef.current.send('STOP_POLL');
    }

    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [loaded, runs, fetchRuns, cloudUserId]);

  const loading = status === 'loading';
  const isLive = status === 'polling';

  return { runs, status, loading, error, loaded, isLive, refresh: fetchRuns };
}
