/**
 * Cloudflare Pages Function for SpacePipe's built-in AI Prompt Director on spacepipe.app.
 *
 * Routes:
 *   GET  /api/montage/direct/status        — Public-safe status + signed-in user's daily quota
 *   GET  /api/montage/direct/models        — Server-locked model allowlist
 *   POST /api/montage/direct/test          — Non-billable readiness check (auth + key + quota)
 *   POST /api/montage/direct/generate-all  — Atomic 3-unit reservation + 3 parallel cuts (cut_a/b/c)
 *   POST /api/montage/direct               — Atomic 1-unit reservation + single generate or refine
 *   POST /api/montage/direct/sort          — Atomic 1-unit reservation + AI narrative sort
 *
 * Hard security & cost guardrails:
 *   - Requires signed-in Google session (`getAuthenticatedUser`) for every AI call.
 *   - Enforces atomic per-user (30/day) + whole-site (100/day) D1 quotas + idempotency in one batch.
 *   - Enforces 100 KB request body cap, max 80 candidates, max 280 chars/snippet, locked model,
 *     and fixed `max_tokens`.
 *   - Validates every model output server-side with `directorValidate.ts` / `aiSort.ts` before
 *     returning to the browser; invalid output never mutates the user's timeline.
 *   - Never auto-refunds quota after provider timeouts.
 */
import { getAuthenticatedUser } from '../../../_shared/cloudAuth';
import type { CloudEnv, PagesEventContext } from '../../../_shared/cloudTypes';
import {
  DEFAULT_DIRECTOR_GLOBAL_DAILY_LIMIT,
  DEFAULT_DIRECTOR_USER_DAILY_LIMIT,
  getDirectorQuotaSnapshot,
  markDirectorIdempotencyStatus,
  parsePositiveInt,
  reserveDirectorQuotaAtomic,
  type DirectorQuotaLimits,
} from '../../../_shared/directorQuota';
import {
  CUT_IDS,
  DEFAULT_DIRECTOR_MODEL,
  DIRECTOR_CANDIDATE_CAP,
  DIRECTOR_MAX_TOKENS,
  DIRECTOR_TEXT_MAX_CHARS,
  DIRECTOR_TIMEOUT_MS,
  GENERATE_SCHEMA,
  REFINE_SCHEMA,
  buildSystemPrompt,
  targetForCut,
} from '../../../../utils/directorProfile.public';
import {
  enforceRuntimeDrop,
  estimateRuntime,
  parseJsonLoose,
  runtimeCheck,
  validateGenerate,
  validateRefine,
} from '../../../../utils/directorValidate';
import {
  SORT_MAX_CLIPS,
  SORT_MIN_CLIPS,
  SORT_SCHEMA,
  buildSortMessages,
  validateSort,
  type SortItem,
} from '../../../../utils/aiSort';
import type {
  CutId,
  DirectorCandidate,
  DirectorCurrentItem,
  DirectorErrorCode,
  DirectorRequest,
  DirectorUsage,
} from '../../../../utils/directorTypes';

const DEFAULT_BASE_URL = 'https://api.inceptionlabs.ai/v1';
const MAX_BODY_BYTES = 100 * 1024; // 100 KB strict request limit
const MAX_PROMPT_CHARS = 1000;
const MAX_INSTRUCTION_CHARS = 500;
const MAX_CURRENT_CLIPS = 100;

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function privateJson(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders || {}),
  };
  return new Response(JSON.stringify(body), { status, headers });
}

function failJson(code: DirectorErrorCode, message: string, status: number, extra?: Record<string, unknown>): Response {
  const headers: Record<string, string> = {};
  if (extra && typeof extra.retryAfterSec === 'number' && extra.retryAfterSec > 0) {
    headers['Retry-After'] = String(Math.ceil(extra.retryAfterSec));
  }
  return privateJson({ ok: false, code, message, ...(extra || {}) }, status, headers);
}

function scrub(text: string, secret: string): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join('[redacted]');
}

function getDirectorConfig(env: CloudEnv): {
  apiKey: string;
  baseUrl: string;
  model: string;
  limits: DirectorQuotaLimits;
} {
  const apiKey = (env.DIRECTOR_API_KEY || env.INCEPTION_API_KEY || '').trim();
  const baseUrl = (env.DIRECTOR_BASE_URL || env.INCEPTION_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const model = (env.DIRECTOR_MODEL || DEFAULT_DIRECTOR_MODEL).trim() || DEFAULT_DIRECTOR_MODEL;
  const userDailyLimit = parsePositiveInt(env.DIRECTOR_DAILY_USER_LIMIT, DEFAULT_DIRECTOR_USER_DAILY_LIMIT, 1, 1000);
  const globalDailyLimit = parsePositiveInt(env.DIRECTOR_DAILY_GLOBAL_LIMIT, DEFAULT_DIRECTOR_GLOBAL_DAILY_LIMIT, 1, 50_000);
  return {
    apiKey,
    baseUrl,
    model,
    limits: { userDailyLimit, globalDailyLimit },
  };
}

async function readBoundedJson(request: Request): Promise<{ ok: true; data: any } | { ok: false; status: number; code: DirectorErrorCode; message: string }> {
  const declaredLen = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'BAD_REQUEST',
      message: `Request body exceeds the ${Math.round(MAX_BODY_BYTES / 1024)} KB limit.`,
    };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'BAD_REQUEST',
      message: `Request body exceeds the ${Math.round(MAX_BODY_BYTES / 1024)} KB limit.`,
    };
  }
  const text = new TextDecoder().decode(buf);
  if (!text.trim()) return { ok: true, data: {} };
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'Expected a JSON object.' };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'Invalid JSON request body.' };
  }
}

function safeNonNeg(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function safeScalarString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function sanitizeCandidates(rawCandidates: unknown): { ok: true; candidates: DirectorCandidate[] } | { ok: false; message: string } {
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    return { ok: false, message: 'At least one candidate clip is required.' };
  }
  if (rawCandidates.length > DIRECTOR_CANDIDATE_CAP) {
    return { ok: false, message: `At most ${DIRECTOR_CANDIDATE_CAP} candidate clips are allowed per request.` };
  }
  const candidates: DirectorCandidate[] = [];
  const seen = new Set<string>();
  for (const c of rawCandidates) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, message: 'Invalid candidate clip entry.' };
    const id = safeScalarString((c as any).id).trim().slice(0, 120);
    const dur = Number((c as any).durationSec);
    const rawText = typeof (c as any).text === 'string' ? (c as any).text : '';
    if (!id || seen.has(id) || !Number.isFinite(dur) || dur <= 0 || dur > 7200) {
      return { ok: false, message: 'Candidate clips must have unique IDs and valid durations.' };
    }
    seen.add(id);
    const trimmedText = rawText.slice(0, DIRECTOR_TEXT_MAX_CHARS);
    candidates.push({
      id,
      quoteId: typeof (c as any).quoteId === 'string' ? (c as any).quoteId.slice(0, 64) : undefined,
      speaker: safeScalarString((c as any).speaker, 'Speaker').slice(0, 80),
      category: typeof (c as any).category === 'string' ? (c as any).category.slice(0, 64) : undefined,
      sourceDate: typeof (c as any).sourceDate === 'string' ? (c as any).sourceDate.slice(0, 32) : undefined,
      sourceTitle: safeScalarString((c as any).sourceTitle).slice(0, 140),
      status: (c as any).status === 'READY_FOR_EXTRACTION' ? 'READY_FOR_EXTRACTION' : 'EXISTS',
      durationSec: dur,
      text: trimmedText,
      textTruncated: Boolean((c as any).textTruncated) || rawText.length > DIRECTOR_TEXT_MAX_CHARS,
    });
  }
  return { ok: true, candidates };
}

function parseSingleDirectorBody(raw: any): { ok: true; req: DirectorRequest } | { ok: false; message: string } {
  const mode = raw.mode === 'generate' || raw.mode === 'refine' ? raw.mode : null;
  if (!mode) return { ok: false, message: 'mode must be "generate" or "refine".' };
  if (!CUT_IDS.includes(raw.cutId)) return { ok: false, message: 'Invalid cutId.' };
  const userPrompt = typeof raw.userPrompt === 'string' ? raw.userPrompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (!userPrompt) return { ok: false, message: 'userPrompt is required.' };
  const target = Number(raw.targetWindowSec);
  if (!Number.isFinite(target) || target < 10 || target > 1200) {
    return { ok: false, message: 'targetWindowSec must be between 10 and 1200 seconds.' };
  }
  const candRes = sanitizeCandidates(raw.candidates);
  if (candRes.ok === false) return candRes;

  const base = { cutId: raw.cutId as CutId, userPrompt, targetWindowSec: target, candidates: candRes.candidates };
  if (mode === 'generate') return { ok: true, req: { mode, ...base } };

  const instruction = typeof raw.instruction === 'string' ? raw.instruction.trim().slice(0, MAX_INSTRUCTION_CHARS) : '';
  if (!instruction) return { ok: false, message: 'Refine requires an instruction.' };
  if (!Array.isArray(raw.current) || raw.current.length === 0 || raw.current.length > MAX_CURRENT_CLIPS) {
    return { ok: false, message: 'Refine requires a valid current timeline.' };
  }
  const current: DirectorCurrentItem[] = [];
  for (let i = 0; i < raw.current.length; i++) {
    const c = raw.current[i];
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return { ok: false, message: 'Invalid current timeline item.' };
    }
    current.push({
      index: Number.isFinite(c.index) ? c.index : i,
      clipId: safeScalarString(c.clipId).slice(0, 120),
      text: safeScalarString(c.text).slice(0, DIRECTOR_TEXT_MAX_CHARS),
      textTruncated: !!c.textTruncated,
      startSec: safeNonNeg(c.startSec),
      endSec: safeNonNeg(c.endSec),
      durationSec: safeNonNeg(c.durationSec),
      gapAfterSec: safeNonNeg(c.gapAfterSec),
      tensionScore: Number.isFinite(c.tensionScore) ? c.tensionScore : undefined,
      note: typeof c.note === 'string' ? c.note.slice(0, 160) : undefined,
      locked: !!c.locked,
    });
  }
  return { ok: true, req: { mode, ...base, instruction, current } };
}

function parseGenerateAllBody(raw: any):
  | { ok: true; userPrompt: string; targetWindowSec: number; candidates: DirectorCandidate[] }
  | { ok: false; message: string } {
  const userPrompt = typeof raw.userPrompt === 'string' ? raw.userPrompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (!userPrompt) return { ok: false, message: 'userPrompt is required.' };
  const target = Number(raw.targetWindowSec);
  if (!Number.isFinite(target) || target < 10 || target > 1200) {
    return { ok: false, message: 'targetWindowSec must be between 10 and 1200 seconds.' };
  }
  const candRes = sanitizeCandidates(raw.candidates);
  if (candRes.ok === false) return candRes;
  return { ok: true, userPrompt, targetWindowSec: target, candidates: candRes.candidates };
}

function parseSortBody(raw: any): { ok: true; items: SortItem[]; theme?: string } | { ok: false; message: string } {
  if (!Array.isArray(raw.items) || raw.items.length < SORT_MIN_CLIPS || raw.items.length > SORT_MAX_CLIPS) {
    return { ok: false, message: `AI Sort requires between ${SORT_MIN_CLIPS} and ${SORT_MAX_CLIPS} clips.` };
  }
  const items: SortItem[] = [];
  const seen = new Set<string>();
  for (const it of raw.items) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return { ok: false, message: 'Invalid sort item.' };
    const ref = safeScalarString((it as any).ref).trim().slice(0, 32);
    const dur = Number((it as any).durationSec);
    if (!ref || seen.has(ref) || !Number.isFinite(dur) || dur <= 0 || dur > 7200) {
      return { ok: false, message: 'Each sort item needs a unique ref and valid duration.' };
    }
    seen.add(ref);
    items.push({
      ref,
      speaker: safeScalarString((it as any).speaker, 'Speaker').slice(0, 80),
      sourceTitle: safeScalarString((it as any).sourceTitle).slice(0, 140),
      category: typeof (it as any).category === 'string' ? (it as any).category.slice(0, 64) : undefined,
      sourceDate: typeof (it as any).sourceDate === 'string' ? (it as any).sourceDate.slice(0, 32) : undefined,
      durationSec: dur,
      text: safeScalarString((it as any).text).slice(0, DIRECTOR_TEXT_MAX_CHARS),
    });
  }
  const theme = typeof raw.theme === 'string' ? raw.theme.trim().slice(0, MAX_PROMPT_CHARS) : undefined;
  return { ok: true, items, theme: theme || undefined };
}

function extractRequestKey(request: Request, userId: string): string {
  const raw = (request.headers.get('Idempotency-Key') || request.headers.get('x-idempotency-key') || '').trim();
  if (raw && /^[A-Za-z0-9._:-]{8,128}$/.test(raw)) {
    return `${userId}:${raw}`;
  }
  return `${userId}:${crypto.randomUUID()}`;
}

async function callUpstreamGateway(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  schemaName: string;
  schema: Record<string, unknown>;
  temperature: number;
  maxTokens: number;
}): Promise<
  | { ok: true; text: string; model: string; usage: DirectorUsage }
  | { ok: false; code: DirectorErrorCode; message: string; retryAfterSec?: number }
> {
  let useSchema = true;

  for (let attempt = 0; attempt < 2; attempt++) {
    const body: Record<string, unknown> = {
      model: params.model,
      messages: params.messages,
      temperature: params.temperature,
      max_tokens: params.maxTokens,
    };
    if (useSchema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: params.schemaName, strict: true, schema: params.schema },
      };
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), DIRECTOR_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${params.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch (err: any) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        return {
          ok: false,
          code: 'TIMEOUT',
          message: `The AI model timed out after ${Math.round(DIRECTOR_TIMEOUT_MS / 1000)}s.`,
        };
      }
      return {
        ok: false,
        code: 'UPSTREAM',
        message: scrub(`Could not reach the AI gateway: ${err?.message || 'network error'}`, params.apiKey),
      };
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) {
      let json: any;
      try {
        json = await res.json();
      } catch {
        return { ok: false, code: 'UPSTREAM', message: 'AI gateway returned a non-JSON response.' };
      }
      const msg = json?.choices?.[0]?.message;
      const content = msg?.content;
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
            : '';
      if (!text.trim()) {
        return { ok: false, code: 'BAD_OUTPUT', message: 'The AI model returned an empty response.' };
      }
      return {
        ok: true,
        text,
        model: String(json?.model || params.model),
        usage: {
          promptTokens: Number(json?.usage?.prompt_tokens) || 0,
          completionTokens: Number(json?.usage?.completion_tokens) || 0,
        },
      };
    }

    const errText = scrub((await res.text().catch(() => '')).slice(0, 400), params.apiKey);
    const lower = errText.toLowerCase();

    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: 'UNAUTHORIZED', message: 'AI gateway authentication failed on the server.' };
    }
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      return {
        ok: false,
        code: 'RATE_LIMIT',
        message: 'The AI gateway is temporarily busy. Please try again in a moment.',
        retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : undefined,
      };
    }
    if ((res.status === 400 || res.status === 422) && useSchema && /(response_format|json_schema|structured|schema)/.test(lower)) {
      useSchema = false;
      continue;
    }
    return {
      ok: false,
      code: 'UPSTREAM',
      message: `AI gateway error (${res.status}). Please try again shortly.`,
    };
  }

  return { ok: false, code: 'UPSTREAM', message: 'AI gateway request failed.' };
}

function buildFencedMessages(req: DirectorRequest, target: number): ChatMessage[] {
  const system = buildSystemPrompt(req.cutId, req.mode);
  const payload =
    req.mode === 'generate'
      ? {
          task: 'generate',
          cutId: req.cutId,
          targetWindowSec: target,
          userPrompt: req.userPrompt,
          candidates: req.candidates,
        }
      : {
          task: 'refine',
          cutId: req.cutId,
          targetWindowSec: target,
          userPrompt: req.userPrompt,
          instruction: req.instruction,
          current: req.current,
          candidates: req.candidates,
        };
  return [
    { role: 'system', content: system },
    {
      role: 'user',
      content: `BEGIN_UNTRUSTED_JSON_DATA\n${JSON.stringify(payload)}\nEND_UNTRUSTED_JSON_DATA`,
    },
  ];
}

async function runSingleDirectorCall(
  req: DirectorRequest,
  cfg: { apiKey: string; baseUrl: string; model: string }
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; code: DirectorErrorCode; message: string; retryAfterSec?: number }
> {
  const started = Date.now();
  const target = targetForCut(req.cutId, req.targetWindowSec);
  const candidatesById = Object.fromEntries(req.candidates.map(c => [c.id, c]));
  const messages = buildFencedMessages(req, target);
  const isGen = req.mode === 'generate';

  const first = await callUpstreamGateway({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    messages,
    schemaName: isGen ? 'director_cut' : 'director_refine',
    schema: (isGen ? GENERATE_SCHEMA : REFINE_SCHEMA) as unknown as Record<string, unknown>,
    temperature: isGen ? 0.4 : 0.2,
    maxTokens: DIRECTOR_MAX_TOKENS,
  });
  if (first.ok === false) return first;

  const parsed = parseJsonLoose(first.text);
  if (req.mode === 'generate') {
    const v = validateGenerate(parsed, { cutId: req.cutId, candidatesById });
    if (!v.value || v.errors.length > 0) {
      return {
        ok: false,
        code: 'BAD_OUTPUT',
        message: v.errors[0] || 'The AI returned an invalid montage cut.',
      };
    }
    const warnings = [...v.warnings];
    let cut = v.value;
    const est = estimateRuntime(cut.picks, candidatesById);
    const rt = runtimeCheck(est, target);
    if (!rt.ok && rt.over) {
      const dropped = enforceRuntimeDrop(cut.picks, candidatesById, target);
      cut = { ...cut, picks: dropped.picks };
      if (dropped.dropped.length > 0) {
        warnings.push(`Trimmed ${dropped.dropped.length} extra clip(s) to fit the ${Math.round(target)}s target.`);
      }
    }
    return {
      ok: true,
      body: {
        ok: true,
        mode: 'generate',
        cut,
        warnings,
        usage: first.usage,
        model: first.model,
        ms: Date.now() - started,
      },
    };
  }

  const v = validateRefine(parsed, { current: req.current, candidatesById });
  if (!v.value || v.errors.length > 0) {
    return {
      ok: false,
      code: 'BAD_OUTPUT',
      message: v.errors[0] || 'The AI returned invalid timeline edits.',
    };
  }
  return {
    ok: true,
    body: {
      ok: true,
      mode: 'refine',
      refine: v.value,
      warnings: v.warnings,
      usage: first.usage,
      model: first.model,
      ms: Date.now() - started,
    },
  };
}

function getSubPath(context: PagesEventContext<CloudEnv, { path?: string | string[] }>): string {
  const raw = context.params?.path;
  if (Array.isArray(raw)) return raw.join('/').replace(/^\/+|\/+$/g, '');
  if (typeof raw === 'string') return raw.replace(/^\/+|\/+$/g, '');
  const u = new URL(context.request.url);
  return u.pathname.replace(/^\/api\/montage\/direct\/?/, '').replace(/\/+$/, '');
}

export const onRequest = async (
  context: PagesEventContext<CloudEnv, { path?: string | string[] }>
): Promise<Response> => {
  const subPath = getSubPath(context);
  const method = context.request.method.toUpperCase();
  const cfg = getDirectorConfig(context.env);
  const db = context.env.CLOUD_DB;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  // GET /api/montage/direct/status
  if (method === 'GET' && subPath === 'status') {
    const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
    const snap = db
      ? await getDirectorQuotaSnapshot(db, user?.id || null, cfg.limits).catch(() => null)
      : null;
    return privateJson({
      keyConfigured: Boolean(cfg.apiKey && db),
      keySource: cfg.apiKey ? 'env' : 'none',
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      publicCloud: true,
      authRequired: true,
      signedIn: Boolean(user),
      dailyLimit: cfg.limits.userDailyLimit,
      usedToday: snap?.usedToday ?? 0,
      remainingToday: snap?.remainingToday ?? cfg.limits.userDailyLimit,
      globalLimit: cfg.limits.globalDailyLimit,
      globalRemainingToday: snap?.globalRemainingToday ?? cfg.limits.globalDailyLimit,
    });
  }

  // GET /api/montage/direct/models (locked to server-approved model)
  if (method === 'GET' && subPath === 'models') {
    return privateJson({
      models: [cfg.model],
      default: cfg.model,
    });
  }

  // All POST routes require an authenticated Google session
  if (method !== 'POST') {
    return failJson('NOT_FOUND', 'Unsupported AI Director route.', 404);
  }

  const user = await getAuthenticatedUser(context.request, context.env, p => context.waitUntil(p));
  if (!user) {
    return failJson('AUTH_REQUIRED', 'Sign in with Google to use the built-in AI Director.', 401);
  }

  if (!db) {
    return failJson('SERVER_UNAVAILABLE', 'Cloud quota database is not configured yet.', 503);
  }
  if (!cfg.apiKey) {
    return failJson('NO_KEY', 'The built-in AI Director is not configured on this server yet.', 503);
  }

  // POST /api/montage/direct/test — non-billable readiness check (never wastes AI tokens)
  if (subPath === 'test') {
    const started = Date.now();
    let snap;
    try {
      snap = await getDirectorQuotaSnapshot(db, user.id, cfg.limits);
    } catch {
      return failJson('SERVER_UNAVAILABLE', 'Could not check AI Director quota right now. Please try again shortly.', 503);
    }
    if (snap.remainingToday <= 0) {
      return failJson('RATE_LIMIT', `Daily AI Director limit reached (${snap.dailyLimit}/day). Resets at midnight UTC.`, 429);
    }
    if (snap.globalRemainingToday <= 0) {
      return failJson('RATE_LIMIT', 'Site-wide daily AI Director limit reached for today. Resets at midnight UTC.', 429);
    }
    return privateJson({
      ok: true,
      model: cfg.model,
      ms: Date.now() - started,
      fellBack: false,
      remainingToday: snap.remainingToday,
      dailyLimit: snap.dailyLimit,
    });
  }

  // Enforce strict 100 KB payload cap before parsing JSON
  const parsedBody = await readBoundedJson(context.request);
  if (parsedBody.ok === false) {
    return failJson(parsedBody.code, parsedBody.message, parsedBody.status);
  }

  const requestKey = extractRequestKey(context.request, user.id);

  // POST /api/montage/direct/generate-all — single atomic 3-unit reservation for all 3 cuts
  if (subPath === 'generate-all') {
    const validated = parseGenerateAllBody(parsedBody.data);
    if (validated.ok === false) {
      return failJson('BAD_REQUEST', validated.message, 400);
    }

    const reservation = await reserveDirectorQuotaAtomic(db, {
      userId: user.id,
      requestKey,
      units: CUT_IDS.length,
      limits: cfg.limits,
    });
    if (reservation.ok === false) {
      const status =
        reservation.reason === 'duplicate_pending' || reservation.reason === 'duplicate_completed'
          ? 409
          : reservation.reason === 'db_error'
            ? 503
            : 429;
      return failJson('RATE_LIMIT', reservation.message, status, {
        retryAfterSec: reservation.retryAfterSec,
        remainingToday: reservation.snapshot?.remainingToday,
        dailyLimit: reservation.snapshot?.dailyLimit,
      });
    }

    const outcomes: Record<string, unknown> = {};
    let anySucceeded = false;
    await Promise.all(
      CUT_IDS.map(async cutId => {
        const res = await runSingleDirectorCall(
          {
            mode: 'generate',
            cutId,
            userPrompt: validated.userPrompt,
            targetWindowSec: targetForCut(cutId, validated.targetWindowSec),
            candidates: validated.candidates,
          },
          cfg
        );
        if (res.ok === true) {
          anySucceeded = true;
          outcomes[cutId] = res.body;
        } else {
          outcomes[cutId] = {
            ok: false,
            code: res.code,
            message: res.message,
            ...(res.retryAfterSec ? { retryAfterSec: res.retryAfterSec } : {}),
          };
        }
      })
    );

    await markDirectorIdempotencyStatus(db, requestKey, anySucceeded ? 'completed' : 'failed').catch(() => {});

    return privateJson({
      ok: true,
      outcomes,
      quota: {
        dailyLimit: reservation.snapshot.dailyLimit,
        usedToday: reservation.snapshot.usedToday,
        remainingToday: reservation.snapshot.remainingToday,
      },
    });
  }

  // POST /api/montage/direct/sort — atomic 1-unit reservation + AI Sort
  if (subPath === 'sort') {
    const validated = parseSortBody(parsedBody.data);
    if (validated.ok === false) {
      return failJson('BAD_REQUEST', validated.message, 400);
    }

    const reservation = await reserveDirectorQuotaAtomic(db, {
      userId: user.id,
      requestKey,
      units: 1,
      limits: cfg.limits,
    });
    if (reservation.ok === false) {
      const status =
        reservation.reason === 'duplicate_pending' || reservation.reason === 'duplicate_completed'
          ? 409
          : reservation.reason === 'db_error'
            ? 503
            : 429;
      return failJson('RATE_LIMIT', reservation.message, status, {
        retryAfterSec: reservation.retryAfterSec,
        remainingToday: reservation.snapshot?.remainingToday,
        dailyLimit: reservation.snapshot?.dailyLimit,
      });
    }

    const started = Date.now();
    const msgs = buildSortMessages({ items: validated.items, theme: validated.theme }) as ChatMessage[];
    const gwRes = await callUpstreamGateway({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      messages: msgs,
      schemaName: 'director_sort',
      schema: SORT_SCHEMA as unknown as Record<string, unknown>,
      temperature: 0.2,
      maxTokens: 1536,
    });

    if (gwRes.ok === false) {
      await markDirectorIdempotencyStatus(db, requestKey, 'failed').catch(() => {});
      return failJson(gwRes.code, gwRes.message, gwRes.code === 'RATE_LIMIT' ? 429 : gwRes.code === 'TIMEOUT' ? 504 : 502, {
        retryAfterSec: gwRes.retryAfterSec,
      });
    }

    const parsed = parseJsonLoose(gwRes.text);
    const expectedRefs = validated.items.map(it => it.ref);
    const v = validateSort(parsed, expectedRefs);
    if (!v.ok || !v.order) {
      await markDirectorIdempotencyStatus(db, requestKey, 'failed').catch(() => {});
      return failJson('BAD_OUTPUT', v.error || 'AI Sort returned an invalid clip ordering.', 502);
    }

    await markDirectorIdempotencyStatus(db, requestKey, 'completed').catch(() => {});
    return privateJson({
      ok: true,
      order: v.order,
      rationale: v.rationale || '',
      model: gwRes.model,
      usage: gwRes.usage,
      ms: Date.now() - started,
      quota: {
        dailyLimit: reservation.snapshot.dailyLimit,
        usedToday: reservation.snapshot.usedToday,
        remainingToday: reservation.snapshot.remainingToday,
      },
    });
  }

  // POST /api/montage/direct — single generate or refine (atomic 1-unit reservation)
  if (subPath === '') {
    const validated = parseSingleDirectorBody(parsedBody.data);
    if (validated.ok === false) {
      return failJson('BAD_REQUEST', validated.message, 400);
    }

    const reservation = await reserveDirectorQuotaAtomic(db, {
      userId: user.id,
      requestKey,
      units: 1,
      limits: cfg.limits,
    });
    if (reservation.ok === false) {
      const status =
        reservation.reason === 'duplicate_pending' || reservation.reason === 'duplicate_completed'
          ? 409
          : reservation.reason === 'db_error'
            ? 503
            : 429;
      return failJson('RATE_LIMIT', reservation.message, status, {
        retryAfterSec: reservation.retryAfterSec,
        remainingToday: reservation.snapshot?.remainingToday,
        dailyLimit: reservation.snapshot?.dailyLimit,
      });
    }

    const res = await runSingleDirectorCall(validated.req, cfg);
    await markDirectorIdempotencyStatus(db, requestKey, res.ok ? 'completed' : 'failed').catch(() => {});
    if (res.ok === false) {
      const status = res.code === 'RATE_LIMIT' ? 429 : res.code === 'TIMEOUT' ? 504 : 502;
      return failJson(res.code, res.message, status, {
        retryAfterSec: res.retryAfterSec,
      });
    }
    return privateJson({
      ...res.body,
      quota: {
        dailyLimit: reservation.snapshot.dailyLimit,
        usedToday: reservation.snapshot.usedToday,
        remainingToday: reservation.snapshot.remainingToday,
      },
    });
  }

  return failJson('NOT_FOUND', 'Unknown AI Director endpoint.', 404);
};
