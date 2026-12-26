import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildCopilotSystemPrompt } from '../../server/copilotPrompt';
import { ACTION_SCHEMAS, resolveActionTier, validateActionParams } from '../contracts/copilotActions';
import { executeCopilotAction, revertCopilotAction, type CopilotExecutionContext } from '../copilotExecutor';
import { setCachedSummaryIndex, resolveMultiPartClipWindow, sanitizeMontageClip } from '../audioResolver';
import { resolveMarathonPartTarget } from '../../server/audioProxy';
import { createAscensionApiMiddleware } from '../../server/ascensionApi';
import { DEFAULT_CONFIG } from '../../contexts/ConfigContext';
import type { EpisodeSummary } from '../transcriptData';

const MARATHON_EP: EpisodeSummary = {
  release_tag: '20260602_1RJZzzvXwaoJB',
  release_id: 999001,
  title: 'PROPAGANDIZATION STATION',
  published_at: '2026-06-02T00:00:00Z',
  duration_sec: 181854,
  audio_url: 'https://github.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/download/20260602_1RJZzzvXwaoJB/ep_Part1.mp3',
  audio_parts: [
    {
      part: 1,
      label: 'Part 1',
      audio_url: 'https://github.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/download/20260602_1RJZzzvXwaoJB/ep_Part1.mp3',
      start_sec: 0,
      end_sec: 36000,
      duration_sec: 36000,
    },
    {
      part: 2,
      label: 'Part 2',
      audio_url: 'https://github.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/download/20260602_1RJZzzvXwaoJB/ep_Part2.mp3',
      start_sec: 36000,
      end_sec: 72000,
      duration_sec: 36000,
    },
  ],
  speakers: ['Logan', 'Speaker 37', 'Speaker 23'],
  segment_count: 5000,
};

function makeCtx(overrides: Partial<CopilotExecutionContext> = {}): CopilotExecutionContext {
  const clips: any[] = [
    {
      id: 'clip_existing',
      title: 'Existing Clip',
      quote: 'Quote',
      speaker: 'Logan',
      audioUrl: 'https://github.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/download/tag/ep.mp3',
      startSec: 10,
      endSec: 25,
    },
  ];
  return {
    config: { ...DEFAULT_CONFIG },
    updateConfig: vi.fn(),
    montage: {
      clips,
      addClip: vi.fn((c) => clips.push(c)),
      updateClip: vi.fn((id, patch) => {
        const t = clips.find((c) => c.id === id);
        if (t) Object.assign(t, patch);
      }),
      replaceClips: vi.fn((next) => {
        clips.length = 0;
        clips.push(...next);
      }),
      startAudition: vi.fn(),
      stopAudition: vi.fn(),
      exportStitchedWav: vi.fn().mockResolvedValue(undefined),
    },
    player: {
      play: vi.fn(),
      pause: vi.fn(),
      seek: vi.fn(),
      togglePlay: vi.fn(),
      isPlaying: false,
    },
    contextPayload: {
      currentEpisode: {
        releaseId: MARATHON_EP.release_id,
        releaseTag: MARATHON_EP.release_tag,
        title: MARATHON_EP.title,
        audioUrl: MARATHON_EP.audio_url ?? undefined,
        durationSec: MARATHON_EP.duration_sec ?? undefined,
      },
    },
    navHandler: vi.fn(),
    loadEpisodeHandler: vi.fn(),
    ...overrides,
  };
}

describe('Copilot Prompt <-> Schema <-> Executor Parity', () => {
  beforeEach(() => {
    setCachedSummaryIndex([MARATHON_EP]);
  });

  it('documents every major schema action in copilotPrompt.ts', () => {
    const prompt = buildCopilotSystemPrompt({});
    const mustDocument = [
      'PAUSE_AUDIO',
      'SEEK_AUDIO',
      'REJECT_SPEAKER',
      'GET_TRANSCRIPT_GAPS',
      'DISPATCH_TRANSCRIPT_BACKFILL',
      'CREATE_PROJECT',
      'RENDER_AVATAR',
      'GET_RUN_JOBS',
      'script-studio',
      'vox-studio',
      'avatar-studio',
      'investigative-radar',
    ];
    for (const token of mustDocument) {
      expect(prompt).toContain(token);
    }
    expect(Object.keys(ACTION_SCHEMAS).length).toBeGreaterThanOrEqual(53);
  });

  it('accepts all prompt-documented parameter aliases without Zod crashes', () => {
    // CREATE_PROJECT with sourceEpisodeTags + title
    const cp = validateActionParams('CREATE_PROJECT', {
      title: 'My Documentary',
      sourceEpisodeTags: ['20260602_1RJZzzvXwaoJB'],
    });
    expect(cp.ok).toBe(true);
    if (cp.ok) {
      expect(cp.data.releaseTags).toEqual(['20260602_1RJZzzvXwaoJB']);
      expect(cp.data.title).toBe('My Documentary');
    }

    // RENDER_AVATAR with audioUrl + avatarId
    const ra = validateActionParams('RENDER_AVATAR', {
      audioUrl: '/output/vox/take_1.mp3',
      avatarId: 'logan',
    });
    expect(ra.ok).toBe(true);

    // GET_RUN_JOBS with runIds array
    const grj = validateActionParams('GET_RUN_JOBS', {
      runIds: [101, 102, 103],
    });
    expect(grj.ok).toBe(true);
    if (grj.ok) {
      expect(grj.data.runId).toBe(101);
      expect(grj.data.runIds).toEqual([101, 102, 103]);
    }

    // GET_QUEUE with queueType alias
    const gq = validateActionParams('GET_QUEUE', { queueType: 'batch' });
    expect(gq.ok).toBe(true);
    if (gq.ok) expect(gq.data.queue).toBe('batch_queue.txt');

    // INSPECT_KNOWLEDGE_GRAPH with episodeTag only
    const kg = validateActionParams('INSPECT_KNOWLEDGE_GRAPH', { episodeTag: '20260602_1RJZzzvXwaoJB' });
    expect(kg.ok).toBe(true);
    if (kg.ok) expect(kg.data.episodeTag).toBe('20260602_1RJZzzvXwaoJB');

    // SYNTHESIZE_VOX with speed and voiceId -> speaker mapping
    const vox = validateActionParams('SYNTHESIZE_VOX', { text: 'Hello world', voiceId: 'Logan', speed: 1.1 });
    expect(vox.ok).toBe(true);
    if (vox.ok) {
      expect(vox.data.speaker).toBe('Logan');
      expect(vox.data.speed).toBe(1.1);
    }
  });

  it('defaults RELABEL_SPEAKER / APPROVE_SPEAKER to segment scope when timestamps or segmentIdx exist, while allowing explicit episode scope', () => {
    const narrowed = validateActionParams('RELABEL_SPEAKER', {
      episodeId: '20260602_1RJZzzvXwaoJB',
      rawSpeaker: 'Speaker 37',
      resolvedName: 'VC Smart',
      startSec: 39872,
      endSec: 39938,
    });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) expect(narrowed.data.scope).toBe('segment');

    const explicitEpisode = validateActionParams('RELABEL_SPEAKER', {
      episodeId: '20260602_1RJZzzvXwaoJB',
      rawSpeaker: 'Speaker 37',
      resolvedName: 'VC Smart',
      scope: 'episode',
    });
    expect(explicitEpisode.ok).toBe(true);
    if (explicitEpisode.ok) expect(explicitEpisode.data.scope).toBe('episode');
  });

  it('maps multi-part marathon audio correctly across PLAY_AUDIO, CREATE_CLIP, sanitizeMontageClip, and audioProxy', async () => {
    const ctx = makeCtx();

    // 1. PLAY_AUDIO passes stitched parts to PlayerContext
    const playRes = await executeCopilotAction(
      {
        id: 'act_play_mp',
        action: 'PLAY_AUDIO',
        params: {
          episodeTag: MARATHON_EP.release_tag,
          timestampSec: 39872,
          title: 'PROPAGANDIZATION STATION',
        },
        explanation: 'Play Part 2 at 11:04:32',
      },
      ctx
    );
    expect(playRes.ok).toBe(true);
    expect(playRes.resultData?.multiPart).toBe(true);
    expect(ctx.player.play).toHaveBeenCalledWith(
      expect.objectContaining({
        audioUrl: MARATHON_EP.audio_url,
        parts: expect.arrayContaining([
          expect.objectContaining({ partNumber: 1, startSec: 0, endSec: 36000 }),
          expect.objectContaining({ partNumber: 2, startSec: 36000, endSec: 72000 }),
        ]),
      }),
      39872
    );

    // 2. CREATE_CLIP on Part 2 resolves Part2.mp3 + part-local seconds (39872 -> 3872)
    const clipRes = await executeCopilotAction(
      {
        id: 'act_clip_mp',
        action: 'CREATE_CLIP',
        params: {
          episodeTag: MARATHON_EP.release_tag,
          title: 'Neutrino Q&A',
          quote: 'What about neutrinos?',
          speaker: 'VC Smart',
          startSec: 39872,
          endSec: 39938,
        },
        explanation: 'Clip Part 2 neutrino discussion',
      },
      ctx
    );
    expect(clipRes.ok).toBe(true);
    expect(ctx.montage.addClip).toHaveBeenCalledWith(
      expect.objectContaining({
        audioUrl: MARATHON_EP.audio_parts![1].audio_url,
        startSec: 3872,
        endSec: 3938,
        sourceDurationSec: 36000,
      })
    );

    // 3. sanitizeMontageClip upgrades Part1 + global 39872 -> Part2 + local 3872
    const sanitized = sanitizeMontageClip(
      {
        sourceTag: MARATHON_EP.release_tag,
        audioUrl: MARATHON_EP.audio_url,
        startSec: 39872,
        endSec: 39938,
      },
      [MARATHON_EP]
    );
    expect(sanitized.audioUrl).toBe(MARATHON_EP.audio_parts![1].audio_url);
    expect(sanitized.startSec).toBe(3872);
    expect(sanitized.endSec).toBe(3938);

    // 4. resolveMultiPartClipWindow helper
    const mapped = resolveMultiPartClipWindow(MARATHON_EP, 39872, 39938);
    expect(mapped?.partNumber).toBe(2);
    expect(mapped?.startSec).toBe(3872);

    // 5. Server resolveMarathonPartTarget uses real non-36000s index boundaries (e.g. 20261218_1XyqKAqqovKQPO Part 1 = 15,540s, non-_Part1 filename)
    const nonStandardPart1 =
      'https://github.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/download/20261218_1XyqKAqqovKQPO/20261218_1XyqKAqqovKQPO_Get_Jolly_2026-12-18_17_44.m4a';
    const proxied = resolveMarathonPartTarget(nonStandardPart1, 16000);
    expect(proxied.url).toContain('Jolly_Salted_Dolphin_Meat_2026-12-18_23_05.m4a');
    expect(proxied.startSec).toBe(460);
  });

  it('rejects hallucinated episodeTag in LOAD_EPISODE when index is loaded', async () => {
    const ctx = makeCtx();
    const res = await executeCopilotAction(
      {
        id: 'act_load_bad',
        action: 'LOAD_EPISODE',
        params: { episodeTag: '20990101_DOES_NOT_EXIST' },
        explanation: 'Load fake tag',
      },
      ctx
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(ctx.loadEpisodeHandler).not.toHaveBeenCalled();
  });

  it('rejects RENDER_MONTAGE mp4 requests and SELECT_CLIP_FILE unknown clipIds cleanly', async () => {
    const ctx = makeCtx();

    const mp4Res = await executeCopilotAction(
      {
        id: 'act_mp4',
        action: 'RENDER_MONTAGE',
        params: { format: 'mp4' },
        explanation: 'Render mp4',
      },
      ctx
    );
    expect(mp4Res.ok).toBe(false);
    expect(mp4Res.errorMessage).toMatch(/MP4/i);

    const badClipRes = await executeCopilotAction(
      {
        id: 'act_bad_clip',
        action: 'SELECT_CLIP_FILE',
        params: { clipId: 'does_not_exist', audioUrl: 'https://github.com/org/repo/releases/download/t/a.mp3' },
        explanation: 'Bind unknown clip',
      },
      ctx
    );
    expect(badClipRes.ok).toBe(false);
  });

  it('enforces Tier 2 on WRITE_FILE, SEND_DISCORD_MESSAGE, SEND_SLACK_MESSAGE and captures speaker undo snapshots', async () => {
    const ctx = makeCtx();
    for (const act of ['WRITE_FILE', 'SEND_DISCORD_MESSAGE', 'SEND_SLACK_MESSAGE'] as const) {
      expect(resolveActionTier(act, {})).toBe(2);
      const unconfirmed = await executeCopilotAction(
        {
          id: `t2_${act}`,
          action: act,
          params: act === 'WRITE_FILE' ? { path: 'data/test.txt', content: 'hi' } : { message: 'hello' },
          explanation: 'Test tier 2 guard',
        },
        ctx,
        { confirmed: false }
      );
      expect(unconfirmed.ok).toBe(false);
      expect(unconfirmed.status).toBe('pending');
    }

    // Speaker undo round-trip via mocked fetch (fresh Response per call)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      )
    );
    const relabel = await executeCopilotAction(
      {
        id: 'act_relabel',
        action: 'RELABEL_SPEAKER',
        params: { episodeId: MARATHON_EP.release_tag, rawSpeaker: 'Speaker 37', resolvedName: 'VC Smart', segmentIdx: 12 },
        explanation: 'Relabel segment 12',
      },
      ctx
    );
    expect(relabel.ok).toBe(true);
    expect(relabel.snapshot).toBeDefined();
    const reverted = await revertCopilotAction(
      {
        id: 'act_relabel',
        action: 'RELABEL_SPEAKER',
        params: {},
        explanation: 'Relabel segment 12',
        snapshot: relabel.snapshot,
      },
      ctx
    );
    expect(reverted).toBe(true);
    fetchSpy.mockRestore();
  });

  it('reads real contradiction_pairings in Ascension GraphRAG routes and returns HTTP 400 for unconfigured webhooks', async () => {
    const mw = createAscensionApiMiddleware({
      rootDir: path.resolve(process.cwd()),
      getEnv: () => ({}),
    });

    const invoke = async (urlPath: string, body: Record<string, unknown>) => {
      const req: any = Readable.from([JSON.stringify(body)]);
      req.method = 'POST';
      req.url = urlPath;
      req.headers = { host: 'localhost:5000', 'content-type': 'application/json' };
      req.socket = { remoteAddress: '127.0.0.1' };
      let statusCode = 200;
      let raw = '';
      const res: any = {
        setHeader: () => {},
        end: (chunk?: string) => { if (chunk) raw += chunk; },
        get statusCode() { return statusCode; },
        set statusCode(v: number) { statusCode = v; },
      };
      await mw(req, res);
      return { statusCode, json: JSON.parse(raw || '{}') };
    };

    const introspect = await invoke('/api/ascension/graph/introspect', { query: '' });
    expect(introspect.statusCode).toBe(200);
    expect(introspect.json.stats.totalPairings).toBeGreaterThan(0);

    const embeddings = await invoke('/api/ascension/graph/query-embeddings', { text: 'Angela', topK: 5 });
    expect(embeddings.statusCode).toBe(200);
    expect(embeddings.json.matches.length).toBeGreaterThan(0);

    const discord = await invoke('/api/ascension/notify/discord', { message: 'Test alert' });
    expect(discord.statusCode).toBe(400);
    expect(discord.json.ok).toBe(false);
    expect(discord.json.configured).toBe(false);
  });
});
