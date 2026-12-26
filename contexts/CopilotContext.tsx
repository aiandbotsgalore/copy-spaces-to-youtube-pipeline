import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { DEFAULT_COPILOT_MODEL, normalizeCopilotModel } from '../utils/copilotModels';
import type {
  CopilotAction,
  CopilotMessage,
  CopilotContextPayload,
  CopilotRequestBody,
  CopilotAttachment,
  ActionTier,
  ActionExecutionStatus,
} from '../utils/copilotTypes';
import { sendCopilotMessage } from '../utils/copilotClient';
import { executeCopilotAction, revertCopilotAction, resetTurnActionLimits, type CopilotExecutionContext, type ExecutionResult } from '../utils/copilotExecutor';
import { resolveActionTier } from '../utils/contracts/copilotActions';
import { buildCompactStateSummary } from '../utils/copilotState';
import {
  type CopilotSession,
  type PinnedContextItem,
  loadAllSessions,
  saveSession,
  deleteSessionFromDB,
  exportSessionToMarkdown,
  ACTIVE_SESSION_ID_KEY,
  WIDGET_SESSION_ID,
  DEFAULT_SESSION_ID,
  INITIAL_WELCOME_MESSAGE,
} from '../utils/copilotStorage';
import { triggerBlobDownload } from '../utils/zipUtils';
import { useConfig } from './ConfigContext';
import { useMontageClips } from './MontageContext';
import { usePlayerControls } from './PlayerContext';
import { createMachine } from '../utils/stateMachine';

const COPILOT_MODEL_KEY = 'spacepipe_copilot_model_v1';

export type CopilotMachineStatus = 'idle' | 'thinking' | 'executing_action' | 'error';

export interface CopilotContextType {
  sessions: CopilotSession[];
  activeSessionId: string;
  setActiveSessionId: (id: string) => void;
  createSession: (title?: string, isWidget?: boolean) => Promise<string>;
  deleteSession: (id: string) => Promise<void>;
  renameSession: (id: string, newTitle: string) => Promise<void>;
  exportSessionMarkdown: (id?: string) => void;
  pinnedContexts: PinnedContextItem[];
  addPinnedContext: (item: PinnedContextItem) => void;
  removePinnedContext: (id: string) => void;
  messages: CopilotMessage[];
  status: CopilotMachineStatus;
  loading: boolean;
  error: string | null;
  model: string;
  setModel: (m: string) => void;
  autoApply: boolean;
  setAutoApply: (v: boolean) => void;
  actionHistory: CopilotAction[];
  contextPayload: CopilotContextPayload;
  setContextPayload: React.Dispatch<React.SetStateAction<CopilotContextPayload>>;
  sendMessage: (
    content: string,
    override?: Partial<CopilotContextPayload>,
    options?: { targetSessionId?: string; liveContext?: string; attachments?: CopilotAttachment[] }
  ) => Promise<void>;
  retryLastMessage: (targetSessionId?: string) => Promise<void>;
  applyAction: (
    action: CopilotAction,
    options?: { confirmed?: boolean; triggerSource?: 'user' | 'auto_apply' | 'palette' | 'chain' }
  ) => Promise<boolean>;
  applyActionDetailed: (
    action: CopilotAction,
    options?: { confirmed?: boolean; triggerSource?: 'user' | 'auto_apply' | 'palette' | 'chain' }
  ) => Promise<{ ok: boolean; updatedAction: CopilotAction; result: ExecutionResult }>;
  revertAction: (action: CopilotAction) => Promise<boolean>;
  analyzeActionResults?: (action: CopilotAction) => Promise<void>;
  clearMessages: (sessionId?: string) => void;
  activePanelNavHandler?: (panel: string) => void;
  setActivePanelNavHandler: (fn: (panel: string) => void) => void;
  loadEpisodeHandler?: (tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => void;
  setLoadEpisodeHandler: (fn: (tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => void) => void;
  widgetSessionId: string;
  updateSessionData?: (sessionId: string, updater: (prev: CopilotSession) => CopilotSession) => void;
}

const CopilotContext = createContext<CopilotContextType | null>(null);

export const CopilotProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { config, updateConfig } = useConfig();
  const montage = useMontageClips();
  const player = usePlayerControls();

  const [sessions, setSessions] = useState<CopilotSession[]>([]);
  const [activeSessionId, setActiveSessionIdState] = useState<string>(() => {
    try {
      return localStorage.getItem(ACTIVE_SESSION_ID_KEY) || DEFAULT_SESSION_ID;
    } catch {
      return DEFAULT_SESSION_ID;
    }
  });

  const [model, setModelState] = useState<string>(() => {
    try {
      return normalizeCopilotModel(localStorage.getItem(COPILOT_MODEL_KEY));
    } catch {
      return DEFAULT_COPILOT_MODEL;
    }
  });

  const [autoApply, setAutoApply] = useState(true);
  const [status, setStatus] = useState<CopilotMachineStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [contextPayload, setContextPayload] = useState<CopilotContextPayload>({});
  const navHandlerRef = useRef<((panel: string) => void) | undefined>(undefined);
  const loadEpisodeHandlerRef = useRef<((tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => void) | undefined>(undefined);
  const isSendingRef = useRef(false);
  const sessionsRef = useRef<CopilotSession[]>(sessions);
  sessionsRef.current = sessions;

  const copilotMachineRef = useRef(
    createMachine<CopilotMachineStatus, 'SEND' | 'RECEIVE' | 'EXECUTE_ACTIONS' | 'FINISH' | 'ERROR'>(
      {
        id: 'copilot',
        initial: 'idle',
        states: {
          idle: { SEND: 'thinking' },
          thinking: {
            EXECUTE_ACTIONS: 'executing_action',
            FINISH: 'idle',
            ERROR: 'error',
          },
          executing_action: {
            FINISH: 'idle',
            ERROR: 'error',
          },
          error: {
            SEND: 'thinking',
            FINISH: 'idle',
          },
        },
        onTransition: (_from, to) => setStatus(to),
      },
      {}
    )
  );

  // Initialize sessions from IndexedDB on startup
  useEffect(() => {
    let isMounted = true;
    loadAllSessions().then((loaded) => {
      if (!isMounted) return;
      setSessions(loaded);
      if (loaded.length > 0 && !loaded.some(s => s.id === activeSessionId)) {
        const nextId = loaded.find(s => s.id !== WIDGET_SESSION_ID)?.id || loaded[0].id;
        setActiveSessionIdState(nextId);
      }
    });
    return () => {
      isMounted = false;
    };
  }, []);

  const setActiveSessionId = useCallback((id: string) => {
    setActiveSessionIdState(id);
    try {
      localStorage.setItem(ACTIVE_SESSION_ID_KEY, id);
    } catch {}
  }, []);

  const currentSession = sessions.find(s => s.id === activeSessionId) || sessions[0] || {
    id: DEFAULT_SESSION_ID,
    title: 'Session 1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [INITIAL_WELCOME_MESSAGE],
    actionHistory: [],
    pinnedContexts: [],
  };

  const messages = currentSession.messages || [];
  const actionHistory = currentSession.actionHistory || [];
  const pinnedContexts = currentSession.pinnedContexts || [];

  const updateSessionData = useCallback((sessionId: string, updater: (prev: CopilotSession) => CopilotSession) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === sessionId);
      if (idx === -1) return prev;
      const updated = updater(prev[idx]);
      const next = [...prev];
      next[idx] = updated;
      saveSession(updated);
      return next;
    });
  }, []);

  const createSession = useCallback(async (title?: string, isWidget = false): Promise<string> => {
    const newId = `session_${Date.now()}`;
    const newSession: CopilotSession = {
      id: newId,
      title: title || `Session ${sessions.filter(s => !s.isWidgetSession).length + 1}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [INITIAL_WELCOME_MESSAGE],
      actionHistory: [],
      pinnedContexts: [],
      isWidgetSession: isWidget,
    };

    await saveSession(newSession);
    setSessions((prev) => [...prev, newSession]);
    setActiveSessionId(newId);
    return newId;
  }, [sessions, setActiveSessionId]);

  const deleteSession = useCallback(async (id: string) => {
    if (id === WIDGET_SESSION_ID) return; // Prevent deleting designated widget session
    await deleteSessionFromDB(id);
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (activeSessionId === id && remaining.length > 0) {
        const fallback = remaining.find((s) => s.id !== WIDGET_SESSION_ID) || remaining[0];
        setActiveSessionId(fallback.id);
      }
      return remaining;
    });
  }, [activeSessionId, setActiveSessionId]);

  const renameSession = useCallback(async (id: string, newTitle: string) => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    updateSessionData(id, (prev) => ({
      ...prev,
      title: trimmed,
      updatedAt: Date.now(),
    }));
  }, [updateSessionData]);

  const clearMessages = useCallback((sessionId?: string) => {
    const targetId = sessionId || activeSessionId;
    updateSessionData(targetId, (prev) => ({
      ...prev,
      messages: [INITIAL_WELCOME_MESSAGE],
      actionHistory: [],
      updatedAt: Date.now(),
    }));
  }, [activeSessionId, updateSessionData]);

  const addPinnedContext = useCallback((item: PinnedContextItem) => {
    updateSessionData(activeSessionId, (prev) => {
      const existing = prev.pinnedContexts || [];
      if (existing.some((c) => c.id === item.id)) return prev;
      return {
        ...prev,
        pinnedContexts: [...existing, { ...item, addedAt: Date.now() }],
        updatedAt: Date.now(),
      };
    });
  }, [activeSessionId, updateSessionData]);

  const removePinnedContext = useCallback((id: string) => {
    updateSessionData(activeSessionId, (prev) => ({
      ...prev,
      pinnedContexts: (prev.pinnedContexts || []).filter((c) => c.id !== id),
      updatedAt: Date.now(),
    }));
  }, [activeSessionId, updateSessionData]);

  const exportSessionMarkdown = useCallback((id?: string) => {
    const target = sessions.find((s) => s.id === (id || activeSessionId)) || currentSession;
    const md = exportSessionToMarkdown(target);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const filename = `Copilot_${target.title.replace(/[^a-zA-Z0-9_-]/g, '_')}_${new Date().toISOString().slice(0, 10)}.md`;
    triggerBlobDownload(blob, filename);
  }, [sessions, activeSessionId, currentSession]);

  const setActivePanelNavHandler = useCallback((fn: (panel: string) => void) => {
    navHandlerRef.current = fn;
  }, []);
  const activePanelNavHandler = useCallback((panel: string) => {
    navHandlerRef.current?.(panel);
  }, []);

  const setLoadEpisodeHandler = useCallback((fn: (tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => void) => {
    loadEpisodeHandlerRef.current = fn;
  }, []);
  const loadEpisodeHandler = useCallback((tag: string, startSec?: number, partNumber?: number, autoplay?: boolean) => {
    loadEpisodeHandlerRef.current?.(tag, startSec, partNumber, autoplay);
  }, []);

  const setModel = (m: string) => {
    setModelState(m);
    try {
      localStorage.setItem(COPILOT_MODEL_KEY, m);
    } catch {}
  };

  const applyActionDetailed = useCallback(
    async (
      action: CopilotAction,
      options?: { confirmed?: boolean; triggerSource?: 'user' | 'auto_apply' | 'palette' | 'chain' }
    ): Promise<{ ok: boolean; updatedAction: CopilotAction; result: ExecutionResult }> => {
      const startTime = Date.now();
      const runningAction: CopilotAction = {
        ...action,
        status: 'running',
        appliedAt: new Date().toISOString(),
        triggerSource: options?.triggerSource || action.triggerSource || 'user',
      };

      updateSessionData(activeSessionId, (prev) => ({
        ...prev,
        messages: prev.messages.map((m) => {
          if (!m.actions) return m;
          return {
            ...m,
            actions: m.actions.map((a) => (a.id === action.id ? runningAction : a)),
          };
        }),
      }));

      const ctx: CopilotExecutionContext = {
        config,
        updateConfig,
        montage,
        player: {
          play: player.play,
          seek: player.seek,
          isPlaying: player.isPlaying,
          pause: () => {
            if (player.isPlaying) player.togglePlay();
          },
          togglePlay: player.togglePlay,
        },
        contextPayload,
        navHandler: navHandlerRef.current,
        loadEpisodeHandler: loadEpisodeHandlerRef.current,
      };

      const res = await executeCopilotAction(action, ctx, options);
      const executionDurationMs = Date.now() - startTime;

      const updatedAction: CopilotAction = {
        ...action,
        tier: action.tier ?? resolveActionTier(action.action, action.params),
        applied: res.ok,
        appliedAt: new Date().toISOString(),
        executionDurationMs,
        status: res.status,
        snapshot: res.snapshot || action.snapshot,
        resultData: res.resultData || action.resultData,
        errorMessage: res.errorMessage,
        triggerSource: options?.triggerSource || action.triggerSource || 'user',
      };

      updateSessionData(activeSessionId, (prev) => ({
        ...prev,
        actionHistory: [updatedAction, ...(prev.actionHistory || []).filter((a) => a.id !== action.id)],
        messages: prev.messages.map((m) => {
          if (!m.actions) return m;
          const hasThisAction = m.actions.some((a) => a.id === action.id);
          let newGeneratedImages = m.generatedImages;
          if (hasThisAction && action.action === 'GENERATE_IMAGE' && res.ok && res.resultData?.image_url) {
            const imgData = {
              image_url: res.resultData.image_url,
              filename: res.resultData.filename,
              prompt_used: res.resultData.prompt_used || action.params.prompt,
              model_used: res.resultData.model_used,
              cost: res.resultData.cost,
            };
            const existing = m.generatedImages || [];
            if (!existing.some((img) => img.filename === imgData.filename)) {
              newGeneratedImages = [...existing, imgData];
            }
          }
          return {
            ...m,
            actions: m.actions.map((a) => (a.id === action.id ? updatedAction : a)),
            generatedImages: newGeneratedImages,
          };
        }),
      }));

      return { ok: res.ok, updatedAction, result: res };
    },
    [activeSessionId, config, updateConfig, montage, player, contextPayload, updateSessionData]
  );

  const applyAction = useCallback(
    async (
      action: CopilotAction,
      options?: { confirmed?: boolean; triggerSource?: 'user' | 'auto_apply' | 'palette' | 'chain' }
    ): Promise<boolean> => {
      const { ok } = await applyActionDetailed(action, options);
      return ok;
    },
    [applyActionDetailed]
  );

  const revertAction = useCallback(
    async (action: CopilotAction): Promise<boolean> => {
      const ctx: CopilotExecutionContext = {
        config,
        updateConfig,
        montage,
        player: {
          play: player.play,
          seek: player.seek,
          isPlaying: player.isPlaying,
          pause: () => {
            if (player.isPlaying) player.togglePlay();
          },
          togglePlay: player.togglePlay,
        },
        contextPayload,
        navHandler: navHandlerRef.current,
        loadEpisodeHandler: loadEpisodeHandlerRef.current,
      };

      const reverted = await revertCopilotAction(action, ctx);
      if (reverted) {
        const updatedAction: CopilotAction = {
          ...action,
          applied: false,
          reverted: true,
          status: 'pending',
        };

        updateSessionData(activeSessionId, (prev) => ({
          ...prev,
          actionHistory: (prev.actionHistory || []).map((a) => (a.id === action.id ? updatedAction : a)),
          messages: prev.messages.map((m) => {
            if (!m.actions) return m;
            return {
              ...m,
              actions: m.actions.map((a) => (a.id === action.id ? updatedAction : a)),
            };
          }),
        }));
      }
      return reverted;
    },
    [activeSessionId, config, updateConfig, montage, player, contextPayload, updateSessionData]
  );

  const isBusy = status === 'thinking' || status === 'executing_action';

  const dispatchCopilotTurn = useCallback(
    async (
      targetId: string,
      conversationMessages: CopilotMessage[],
      targetPinnedContexts: PinnedContextItem[],
      override?: Partial<CopilotContextPayload>,
      liveContext?: string
    ) => {
      copilotMachineRef.current.send('SEND');
      setError(null);

      const pinnedText = targetPinnedContexts.length > 0
        ? `PINNED GROUNDING CONTEXTS:\n${targetPinnedContexts.map((c) => `- [${c.type.toUpperCase()}] ${c.title}: ${c.detail || ''}`).join('\n')}`
        : '';

      const liveContextSummary = liveContext ? `LIVE VIEW STATE: ${liveContext}` : '';

      const dynamicContext: CopilotContextPayload = {
        ...contextPayload,
        ...override,
        activeMontageClips: override && 'activeMontageClips' in override
          ? override.activeMontageClips
          : montage.clips.map((c) => ({
              id: c.id,
              title: c.title,
              quote: c.quote,
              speaker: c.speaker,
              startSec: c.startSec,
              endSec: c.endSec,
              category: c.category,
              tensionScore: c.tensionScore,
            })),
        configSummary: {
          enableTranscription: config.enableTranscription,
          enableScheduledMonitoring: config.enableScheduledMonitoring,
          scheduledCron: config.scheduledCron,
          enableDiscordWebhook: config.enableDiscordWebhook,
          enableSlackWebhook: config.enableSlackWebhook,
          ownerName: config.ownerName,
          repoName: config.repoName,
          podcastTitle: config.podcastTitle,
        },
        compactStateSummary: [
          liveContextSummary,
          pinnedText,
          buildCompactStateSummary({
            activePanel: contextPayload.activeTab,
            player: {
              isPlaying: player.isPlaying,
              current: (player as any).current,
              currentTime: player.getTime().currentTime,
              duration: player.getTime().duration,
            },
            montage: {
              clipCount: montage.clips.length,
              totalDurationSec: montage.clips.reduce((acc, c) => acc + Math.max(0, c.endSec - c.startSec), 0),
              targetDurationSec: montage.targetDurationSec,
              isAuditioning: montage.isAuditioning,
            },
            config: {
              enableTranscription: config.enableTranscription,
              enableScheduledMonitoring: config.enableScheduledMonitoring,
              enableDiscordWebhook: config.enableDiscordWebhook,
              enableSlackWebhook: config.enableSlackWebhook,
              hasGithubToken: Boolean(config.githubToken),
              targetRepo: config.repoName ? `${config.ownerName}/${config.repoName}` : undefined,
            },
          }),
        ].filter(Boolean).join('\n\n'),
      };

      try {
        const req: CopilotRequestBody = {
          messages: conversationMessages.map((m) => ({
            role: m.role,
            content: m.content,
            attachments: m.attachments,
          })),
          model,
          context: {
            ...dynamicContext,
            ownerName: config.ownerName,
            repoName: config.repoName,
          },
        };

        const res = await sendCopilotMessage({
          req,
          githubToken: config.githubToken,
        });

        if (res.inspectedRuns && Object.keys(res.inspectedRuns).length > 0) {
          setContextPayload((prev) => ({
            ...prev,
            inspectedRuns: {
              ...(prev.inspectedRuns || {}),
              ...res.inspectedRuns,
            },
          }));
        }

        const enrichedActions: CopilotAction[] = (res.actions || []).map((a) => {
          const tier = a.tier ?? resolveActionTier(a.action, a.params);
          const preservedStatus = a.status || (a.action === 'SEARCH_TRANSCRIPTS' ? 'completed' : 'pending');
          return {
            ...a,
            tier,
            status: preservedStatus,
            applied: preservedStatus === 'completed' || a.applied,
          };
        });

        const assistantMsg: CopilotMessage = {
          id: `asst_${Date.now()}`,
          role: 'assistant',
          content: res.text,
          timestamp: Date.now(),
          actions: enrichedActions,
          matches: res.matches,
          model: res.model,
          usage: res.usage,
        };

        updateSessionData(targetId, (prev) => ({
          ...prev,
          messages: [...prev.messages, assistantMsg],
          updatedAt: Date.now(),
        }));

        if (enrichedActions.length > 0) {
          const actionsToRun = enrichedActions.filter((action) => {
            if (action.status === 'completed' || action.status === 'no_matches' || action.status === 'failed') return false;
            if (action.action === 'SEARCH_TRANSCRIPTS') return false;
            if (action.tier === 0) return true; // Tier 0 read-only/inspection/navigation always executes immediately
            return autoApply && action.tier !== undefined && action.tier < 2;
          });
          if (actionsToRun.length > 0) {
            copilotMachineRef.current.send('EXECUTE_ACTIONS');
            for (const action of actionsToRun) {
              await applyActionDetailed(action, { triggerSource: 'auto_apply' });
            }
          }
        }
        copilotMachineRef.current.send('FINISH');
      } catch (err: any) {
        const msg = err?.message || 'Error communicating with AI service';
        setError(msg);
        copilotMachineRef.current.send('ERROR');
      }
    },
    [
      contextPayload,
      montage.clips,
      montage.targetDurationSec,
      montage.isAuditioning,
      config,
      player,
      model,
      autoApply,
      applyAction,
      updateSessionData,
    ]
  );

  const sendMessage = useCallback(
    async (
      content: string,
      override?: Partial<CopilotContextPayload>,
      options?: { targetSessionId?: string; liveContext?: string; attachments?: CopilotAttachment[] }
    ) => {
      const trimmed = content.trim();
      const attachments = options?.attachments || [];
      if ((!trimmed && attachments.length === 0) || isSendingRef.current || isBusy) return;
      isSendingRef.current = true;
      resetTurnActionLimits();

      try {
        const targetId = options?.targetSessionId || activeSessionId;
        const targetSession = sessionsRef.current.find((s) => s.id === targetId) || currentSession;

        const userMsg: CopilotMessage = {
          id: `user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: 'user',
          content: trimmed || (attachments.length > 0 ? 'Please analyze the attached file(s).' : ''),
          timestamp: Date.now(),
          attachments: attachments.length > 0 ? attachments : undefined,
        };

        const existingMessages = targetSession.messages || [];
        const updatedMessages = [...existingMessages, userMsg];

        // Functional update avoids dropping concurrent state updates
        updateSessionData(targetId, (prev) => ({
          ...prev,
          messages: [...(prev.messages || []), userMsg],
          updatedAt: Date.now(),
        }));

        await dispatchCopilotTurn(
          targetId,
          updatedMessages,
          targetSession.pinnedContexts || [],
          override,
          options?.liveContext
        );
      } finally {
        isSendingRef.current = false;
      }
    },
    [isBusy, activeSessionId, currentSession, updateSessionData, dispatchCopilotTurn]
  );

  const retryLastMessage = useCallback(
    async (targetSessionId?: string) => {
      if (isSendingRef.current || isBusy) return;
      const targetId = targetSessionId || activeSessionId;
      const targetSession = sessionsRef.current.find((s) => s.id === targetId) || currentSession;
      const msgs = targetSession.messages || [];
      if (msgs.length === 0) return;

      isSendingRef.current = true;
      resetTurnActionLimits();
      try {
        await dispatchCopilotTurn(targetId, msgs, targetSession.pinnedContexts || []);
      } finally {
        isSendingRef.current = false;
      }
    },
    [isBusy, activeSessionId, currentSession, dispatchCopilotTurn]
  );

  const analyzeActionResults = useCallback(
    async (action: CopilotAction) => {
      const summary = `[ACTION RESULT TELEMETRY] Action "${action.action}" finished with status=${action.status}. Result: ${JSON.stringify(
        action.resultData || { error: action.errorMessage || null }
      ).slice(0, 1200)}`;
      await sendMessage(summary);
    },
    [sendMessage]
  );

  const loading = isBusy;

  return (
    <CopilotContext.Provider
      value={{
        sessions,
        activeSessionId,
        setActiveSessionId,
        createSession,
        deleteSession,
        renameSession,
        exportSessionMarkdown,
        pinnedContexts,
        addPinnedContext,
        removePinnedContext,
        messages,
        status,
        loading,
        error,
        model,
        setModel,
        autoApply,
        setAutoApply,
        actionHistory,
        contextPayload,
        setContextPayload,
        sendMessage,
        retryLastMessage,
        applyAction,
        applyActionDetailed,
        revertAction,
        analyzeActionResults,
        clearMessages,
        activePanelNavHandler,
        setActivePanelNavHandler,
        loadEpisodeHandler,
        setLoadEpisodeHandler,
        widgetSessionId: WIDGET_SESSION_ID,
        updateSessionData,
      }}
    >
      {children}
    </CopilotContext.Provider>
  );
};

export const useCopilot = (): CopilotContextType => {
  const context = useContext(CopilotContext);
  if (!context) {
    console.warn('[useCopilot] Called outside of CopilotProvider; returning safe fallback');
    return {
      sessions: [],
      activeSessionId: '',
      setActiveSessionId: () => {},
      createSession: async () => '',
      deleteSession: async () => {},
      renameSession: async () => {},
      exportSessionMarkdown: () => {},
      pinnedContexts: [],
      addPinnedContext: () => {},
      removePinnedContext: () => {},
      messages: [],
      status: 'idle',
      loading: false,
      error: null,
      model: 'default',
      setModel: () => {},
      autoApply: false,
      setAutoApply: () => {},
      actionHistory: [],
      contextPayload: {},
      setContextPayload: () => {},
      sendMessage: async () => {},
      retryLastMessage: async () => {},
      applyAction: async () => false,
      applyActionDetailed: async (a) => ({ ok: false, updatedAction: a, result: { ok: false, status: 'failed' } }),
      revertAction: async () => false,
      analyzeActionResults: async () => {},
      clearMessages: () => {},
      setActivePanelNavHandler: () => {},
      setLoadEpisodeHandler: () => {},
      widgetSessionId: '',
    };
  }
  return context;
};
