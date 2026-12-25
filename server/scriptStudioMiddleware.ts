/**
 * Script Studio API, mounted at /api/script inside the Vite dev/preview server (like the Director).
 *
 *   GET  /status                 provider health (real available() checks) and store location
 *   GET  /episodes               transcripts on disk
 *   GET  /projects               saved projects
 *   POST /project                create a project for one recording, or several (releaseTags[]) for thematic and investigative episodes
 *   GET  /project?id=            project, versions, runs, cached analysis, speaker stats
 *   POST /project/update         format, runtime, thesis, charter, speaker renames, clip removals, title, add or remove source recordings, refresh catalog clips
 *   POST /project/add-clip       add a clip cut from transcript utterances
 *   POST /analyze                chunked episode analysis (cached by transcript hash + prompt version), then clip tags
 *   POST /tag-clips              narrative-function tags for the project's clips (Logan's own tags are kept)
 *   POST /outline                beat outline -> new version
 *   POST /draft                  draft every segment -> new version, with code-gate results
 *   POST /version                save Logan's edit (rejected unless its parent is the current head)
 *   POST /head                   move the head version (rollback)
 *   POST /evidence-check         explicit semantic evidence review (never implicit in save/draft)
 *   POST /refine                 start a detached refinement run -> 202 { runId }
 *   GET  /events?projectId&runId SSE: replays saved events, then streams live ones
 *   GET  /run?projectId&runId    run record with its candidates and diffs
 *   POST /cancel                 cancel a run
 *   POST /resume                 resume a paused or interrupted run (optionally switching one role)
 *   POST /decide                 Logan accepts or rejects a candidate
 *   GET  /export?projectId       one JSON with project, versions, runs and memory
 *   POST /import                 restore an exported project
 *   GET  /log?runId              the call log of a run
 *   GET  /logs                   every call log with a summary (calls, failures, time, cost)
 *   GET  /quality                judge vs Logan's decisions, judge order consistency, prompt version comparisons
 *   POST /preview                speak the narration (whole script or one scene) in Logan's Vox voice -> 202 { job }
 *   GET  /preview?projectId      progress of the latest preview job
 *   POST /preview/cancel         stop a preview job after the take in progress
 *   POST /render                 the manifest of a finished episode render (before its audio)
 *   PUT  /render/audio?projectId&versionId   the rendered WAV (raw body), saved under the project's renders/
 *   GET  /render/audio?projectId&versionId   the saved WAV, with byte ranges for the player
 *   GET  /render/manifest?projectId&versionId
 *   GET  /renders?projectId      saved renders of a project
 *   GET  /clip-audio?projectId&clipId   a transcript cut as WAV (ffmpeg reads only that window of the episode)
 *   GET  /related?projectId&q    recordings related to the thesis: PaperTrail bridge hybrid search when available, else code search (BM25)
 *   GET  /papertrail/status      PaperTrail bridge state (configured, running, last error) and the manuscript file it reads
 *   GET  /manuscript?projectId   the designated working master and recording manuscript, with locked-passage counts
 *   POST /manuscript/import      import a manuscript file from the project folder as the working master, locking verbatim passages
 *   POST /manuscript/designate   set the working master, or (confirm: true) the fully approved recording manuscript
 *   GET  /review?projectId       the review loop: intro lock, runs, defaults (finish line: both reviewers 90+ on the same revised draft)
 *   GET  /review/boundaries?projectId&file   lines where the body could start, to lock the intro explicitly
 *   POST /review/intro           lock the intro: everything before one exact line of a manuscript file
 *   POST /review/start           start a review loop from a manuscript file (or an earlier run's result) -> 202 { run }
 *   GET  /review/run?projectId&runId     a review run with its rounds, reviews, revisions and result
 *   GET  /review/text?projectId&runId&hash   a draft of a run as text (default: its result, else its current draft)
 *   POST /review/cancel          stop a review run (its strongest draft is kept)
 *   POST /review/resume          continue an unfinished run, optionally with a higher limit
 *   GET  /paper-trail?projectId  Logan's curated quotes and contradiction pairs that touch the project's recordings
 *   GET  /library?projectId      every AQ quote (live corpus record, library link, WAV); imports the corpus into the library first
 *   POST /library/speaker        confirm (or clear) who is speaking in a quote, once for every project
 *   GET  /library/audio?ref&mode usable quote audio cut from the episode; mode=window plays the located transcript window
 *   GET  /board?projectId        the project's Evidence Board (null until first used)
 *   POST /board/item             star, exclude or note one quote ref on the project's board
 *   POST /board/source           pin an exact excerpt of an uploaded document as a citable Source (or remove: true, sourceId)
 *   GET  /style                  the style card, its coverage and freshness, learned rules, distill status
 *   POST /style/build            rebuild the style card from all of Logan's speech and his narration examples -> 202
 *   POST /style/rules            add or remove one of Logan's explicit rules, or remove a learned one
 *   POST /style/passage          save one narration passage as a voice example (only Logan's explicit saves become examples)
 *   POST /style/distill          distil learned rules from Logan's decisions now (also automatic every 10 decisions)
 *   POST /handoff/export         pack.json for an optional Grok Bot deep pass (refine, factcheck, storyline); nothing is pushed
 *   GET  /handoffs?projectId     exported packs and what was imported from them
 *   POST /handoff/import         a returned result.json, checked in code; candidates wait for Logan's decision
 *
 * Loopback only unless DIRECTOR_ALLOW_REMOTE=1. Nothing here publishes anything; the only outside call
 * besides the model CLIs is Vox synthesis on Logan's own Hugging Face Space.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractDirective } from './scriptReviewPrompts';
import type { IncomingMessage, ServerResponse } from 'http';
import type { DistillStatus, EpisodeAnalysis, EpisodeFormat, RoleMap, ScriptProject, ScriptVersion, Segment, StudioClip } from '../utils/scriptTypes';
import { EPISODE_FORMATS, NARRATIVE_FUNCTIONS } from '../utils/scriptTypes';
import { formatChecks } from '../utils/scriptFormats';
import { findExcerpt } from '../utils/directorValidate';
import { changedBlockIds, codeGates, diffVersions, estimateRuntime } from '../utils/scriptGates';
import { isLoopback } from './directorMiddleware';
import { catalogClipsForRelease, clipFromUtterances, legacyRemovedCatalogClips, mergeCatalogClipsInto, removedClipRecord, resolveEpisodeAudio, isSafeTag, listEpisodes, readTranscript, speakerStats } from './scriptData';
import { createEngine, StepError, withCharter, type Engine } from './scriptEngine';
import { boundaryCandidates, createReviewLoop, factSheet, DEFAULT_CONFIG as REVIEW_DEFAULTS, PASS_SCORE, type SourceHit } from './scriptReviewLoop';
import { rerankWithCohere } from './transcriptSearchService';
import { createProviderRegistry, DEFAULT_ROLE_MAP, FALLBACK_ROLE_MAP, COHERE_ROLE_MAP, INCEPTION_ROLE_MAP, parseRoleSpec, roleMapNeedsBudget, verifyCrossFamily, type ProcessRunner, type ResolvedBinary } from './scriptProviders';
import { createScriptStore, isSafeId, newId, StoreError, type ScriptStore } from './scriptStore';
import { addExplicitRule, distillRules, dueForDistill, DISTILL_EVERY, recordDecision, removeRule, saveApprovedPassage } from './scriptMemory';
import { assignSourceKeys, buildCorpus, combineAnalyses, namesForTag, scopeNamesToTag } from './scriptCorpus';
import { buildStyleCard, cardFreshness, draftStyle, loganRecordingTags, readCard, readNarrationExamples, scanCorpus, type CorpusScan, type Renames } from './scriptStyle';
import { queryTerms, searchRecordings } from './scriptSearch';
import { createPaperTrailBridge, groupPassagesByRecording, type PaperTrailBridge } from './paperTrailBridge';
import { lockVerbatimPassages, renderManuscript, type ManuscriptRole, type VerbatimLockReport } from '../utils/scriptManuscript';
import { loadPaperTrail, paperTrailFor } from './scriptPaperTrail';
import { createQuoteLibrary, type ReadModelCaller } from './quoteLibrary';
import { loadAqCorpus } from './quoteCorpus';
import { addBoardSource, removeBoardSource, setBoardItem } from './evidenceBoard';
import { alignQuoteAudio, reviewQuoteAudio } from './quoteAlign';
import { dateOfTag } from '../utils/scriptFormats';
import {
  buildPack, checkFactchecks, checkRecordings, checkResultHeader, HANDOFF_KINDS, packHash,
  type HandoffKind, type HandoffRecord, type ImportSummary,
} from './scriptHandoff';
import { factcheckPrompt, PROMPT_VERSIONS } from './scriptPrompts';
import { attachTakes } from '../utils/scriptAudio';
import { parseUploadedScript, parseTimeToSeconds, extractScriptMetadata, scanScriptForSources } from '../utils/scriptUpload';
import { fetchGoogleDriveEvidence } from './googleDriveService';
import { createAudioService, type AudioService, type FfmpegRunner } from './scriptAudioService';
import type { AsyncSynth } from './voxSynthesize';
import { callStats, collectPairs, promptOutcomes, qualityReport, summarizeLog, type LogEntry } from '../utils/scriptQuality';
import { pairEvidenceAndTape } from '../utils/evidencePairing';

export interface ScriptStudioOptions {
  root: string;
  /** Test seam: a PaperTrail bridge client to use instead of starting Logan's local bridge. */
  paperTrailBridge?: PaperTrailBridge;
  getEnv: () => Record<string, string | undefined>;
  runner?: ProcessRunner;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  resolveOverride?: (name: 'claude' | 'codex' | 'agy') => Promise<ResolvedBinary>;
  now?: () => number;
  /** Vox synthesis and duration probe (defaults: the HF Space script and ffprobe). */
  synth?: AsyncSynth;
  probe?: (fullPath: string) => Promise<number | null>;
  ffmpeg?: FfmpegRunner;
}

const BODY_LIMIT = 8_000_000;

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(new StepError('TOO_LARGE', 'Request body too large.')); req.destroy(); return; }
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new StepError('BAD_JSON', 'Request body is not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

const STATUS_FOR_CODE: Record<string, number> = {
  BAD_REQUEST: 400, BAD_JSON: 400, TOO_LARGE: 413, NOT_FOUND: 404, CONFLICT: 409, CROSS_FAMILY: 400, NO_BUDGET: 400,
  NO_TRANSCRIPT: 404, INVENTED_CLIP: 422, BAD_OUTPUT: 502, UPSTREAM: 502, TIMEOUT: 504, RATE_LIMIT: 429, USAGE_LIMIT: 429,
  NOT_SIGNED_IN: 401, NOT_INSTALLED: 503, NO_KEY: 503, BUDGET_EXCEEDED: 402, ANALYSIS_FAILED: 502, ABORTED: 499, NOT_ALLOWED: 400,
  NO_SCRIPT: 409, NO_ROLE: 400, NO_VERSION: 404, NO_TAKES: 409, VOX_UNAVAILABLE: 502, NO_EPISODE_AUDIO: 502, NO_FFMPEG: 503,
  NO_LOGAN_SPEECH: 409, STYLE_FAILED: 502, SOURCE_IN_USE: 409, BAD_RESULT: 422,
};

export const MAX_SOURCES = 12;
/** The project rule sheet is sent with every writing prompt, so it is kept to a size that fits beside the evidence (~8k tokens). */
export const MAX_CHARTER_CHARS = 32_000;

export function resolveRoleMap(body: any): { roleMap: RoleMap; mode: 'subscription' | 'fallback' | 'inception' | 'cohere'; maxUsd: number } {
  const mode = (body?.mode === 'fallback' || body?.mode === 'inception' || body?.mode === 'cohere' || body?.mode === 'subscription') ? body.mode : 'subscription';
  const base = mode === 'cohere' ? COHERE_ROLE_MAP : mode === 'inception' ? INCEPTION_ROLE_MAP : mode === 'fallback' ? FALLBACK_ROLE_MAP : DEFAULT_ROLE_MAP;
  const roleMap: RoleMap = { ...base };
  const req = body?.roleMap && typeof body.roleMap === 'object' ? body.roleMap : {};
  for (const r of ['analyst', 'critic', 'reviser', 'judge', 'factcheck', 'polish'] as const) {
    if (typeof req[r] === 'string') {
      if (!parseRoleSpec(req[r])) throw new StepError('BAD_REQUEST', `Unknown provider "${req[r]}" for ${r}.`);
      roleMap[r] = req[r];
    }
  }
  if (mode === 'subscription') delete roleMap.polish;
  const cross = verifyCrossFamily(roleMap);
  if (cross.ok === false) throw new StepError('CROSS_FAMILY', cross.reason);
  const maxUsd = roleMapNeedsBudget(roleMap) ? Math.max(0, Number(body?.maxUsd) || 0) : 0;
  return { roleMap, mode, maxUsd };
}

export function createScriptStudioMiddleware(opts: ScriptStudioOptions) {
  const store: ScriptStore = createScriptStore(opts.root);
  const registry = createProviderRegistry({ env: opts.getEnv, runner: opts.runner, fetchImpl: opts.fetchImpl, platform: opts.platform, resolveOverride: opts.resolveOverride });
  const engine: Engine = createEngine({ root: opts.root, store, registry, now: opts.now });
  const now = opts.now ?? Date.now;
  const audio: AudioService = createAudioService({ root: opts.root, store, getEnv: opts.getEnv, synth: opts.synth, probe: opts.probe, ffmpeg: opts.ffmpeg, now });
  const withTakes = (segments: Segment[]) => attachTakes(segments, store.getTakes());
  const library = createQuoteLibrary(opts.root, store, { now });

  /* Manuscript states and the PaperTrail bridge ------------------------------------------------- */

  const legacyManuscriptDir = path.join(store.base, 'manuscript');
  const activeManuscriptPointer = path.join(legacyManuscriptDir, 'active.json');
  const projectManuscriptDir = (projectId: string) => path.join(store.projectDir(projectId), 'manuscript');
  const manuscriptFile = (projectId: string, role: ManuscriptRole) =>
    path.join(projectManuscriptDir(projectId), role === 'working' ? 'working-master.md' : 'recording-manuscript.md');

  function activeWorkingManuscriptFile(): string | undefined {
    const ptr = store.readJson<{ projectId?: string; workingFile?: string }>(activeManuscriptPointer);
    if (ptr?.workingFile && fs.existsSync(ptr.workingFile)) return ptr.workingFile;
    const legacy = path.join(legacyManuscriptDir, 'working-master.md');
    return fs.existsSync(legacy) ? legacy : undefined;
  }

  function writeTextAtomic(file: string, text: string) {
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text, 'utf8');
      try {
        fs.renameSync(tmp, file);
      } catch (err: any) {
        if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EEXIST') {
          fs.copyFileSync(tmp, file);
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          return;
        }
        throw err;
      }
    } catch (e: any) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw new StoreError(file, e?.message || String(e));
    }
  }

  // The bridge reads the active project's designated working master, so research tools, writers and reviewers see the same text.
  const bridge: PaperTrailBridge = opts.paperTrailBridge ?? createPaperTrailBridge({
    manuscriptPath: activeWorkingManuscriptFile,
  });

  /** Writes a designated version as plain manuscript text (status-headed, locked passages marked), scoped per project. */
  function writeManuscriptFile(p: ScriptProject, role: ManuscriptRole): string {
    const d = role === 'working' ? p.manuscript?.working : p.manuscript?.recording;
    if (!d) throw new StepError('BAD_REQUEST', `No ${role === 'working' ? 'working master' : 'recording manuscript'} is designated.`);
    const v = getVersion(p, d.versionId);
    const file = manuscriptFile(p.id, role);
    const text = renderManuscript(v.segments, { title: p.title, role, versionId: v.id, designatedAt: d.designatedAt, source: role === 'working' ? p.manuscript?.working?.source : undefined });
    writeTextAtomic(file, text);
    store.writeJson(path.join(projectManuscriptDir(p.id), 'designation.json'), { projectId: p.id, ...p.manuscript });
    if (role === 'working') {
      store.writeJson(activeManuscriptPointer, { projectId: p.id, workingFile: file, updatedAt: now() });
    }
    return file;
  }

  /** A text file directly in the repository root (no folders), for importing Logan's manuscripts. */
  function rootTextFile(name: unknown): { name: string; text: string } {
    const n = String(name || '');
    if (!/^[\w .()-]+\.(md|txt)$/i.test(n) || n.includes('..')) throw new StepError('BAD_REQUEST', `Not a manuscript file name: ${JSON.stringify(name)}.`);
    const file = path.join(opts.root, n);
    if (!fs.existsSync(file)) throw new StepError('NOT_FOUND', `${n} is not in the project folder.`);
    return { name: n, text: fs.readFileSync(file, 'utf8') };
  }

  /** Recording search: the PaperTrail bridge's hybrid search when it is available, otherwise Studio's keyword search. */
  async function findRelated(query: string, opt: { exclude?: string[]; limit: number }) {
    const terms = queryTerms(query);
    const r = await bridge.request('hybrid_search', { query, limit: 50, max_chars: 300 });
    if (r.ok && Array.isArray(r.result?.items)) {
      const known = new Set(listEpisodes(opts.root).map(e => e.releaseTag));
      const grouped = groupPassagesByRecording(r.result.items, { exclude: opt.exclude, limit: 200 });
      const hits = grouped.hits.filter(h => known.has(h.releaseTag)).slice(0, opt.limit);
      const elsewhere = grouped.hits.length - grouped.hits.filter(h => known.has(h.releaseTag)).length;
      if (hits.length) {
        return { terms, hits, scanned: r.result.items.length, retrieval: 'papertrail-hybrid' as const,
          note: `PaperTrail hybrid search over the research catalog.${elsewhere ? ` ${elsewhere} matching recording(s) have no Studio transcript yet.` : ''}${grouped.documents.length ? ` ${grouped.documents.length} matching document passage(s) are not recordings.` : ''}` };
      }
    }
    const kw = searchRecordings(opts.root, query, { exclude: opt.exclude, limit: opt.limit });
    return { ...kw, retrieval: 'keyword' as const, note: r.ok ? 'PaperTrail found no matching recordings with Studio transcripts; showing keyword search.' : `PaperTrail bridge unavailable (${r.reason}); showing keyword search.` };
  }
  let interruptedAtStart = 0;
  try { interruptedAtStart = engine.markInterrupted(); } catch { interruptedAtStart = 0; }

  const getProject = (id: unknown): ScriptProject => {
    if (typeof id !== 'string' || !isSafeId(id)) throw new StepError('BAD_REQUEST', 'Missing or invalid project id.');
    const p = store.getProject(id);
    if (!p) throw new StepError('NOT_FOUND', `Project ${id} not found.`);
    return p;
  };
  const getVersion = (p: ScriptProject, id: unknown): ScriptVersion => {
    if (typeof id !== 'string' || !isSafeId(id)) throw new StepError('BAD_REQUEST', 'Missing or invalid version id.');
    const v = store.getVersion(p.id, id);
    if (!v) throw new StepError('NOT_FOUND', `Version ${id} not found.`);
    return v;
  };
  const touch = (p: ScriptProject) => { p.updatedAt = now(); store.saveProject(p); };

  /* Review loop (text only): research for material and source checks, the brief, and saving results ---- */

  async function researchSearch(query: string, limit: number): Promise<{ ok: true; items: SourceHit[] } | { ok: false; reason: string }> {
    const r = await bridge.request('hybrid_search', { query, limit: Math.min(50, limit), max_chars: 3000 });
    if (r.ok) {
      return { ok: true, items: ((r.result as any)?.items || []).map((i: any) => ({ ref: String(i.passage_id || i.source_id || ''), text: String(i.text || ''), speaker: i.speaker ? String(i.speaker) : undefined, recording: i.recording_id ? String(i.recording_id) : undefined })) };
    }
    const kw = searchRecordings(opts.root, query, { limit: Math.min(10, limit) });
    const items = kw.hits.flatMap(h => h.samples.map(x => ({ ref: `${h.releaseTag}@${Math.round(x.start)}s`, text: x.text, speaker: x.speaker, recording: h.releaseTag })));
    return items.length ? { ok: true, items } : { ok: false, reason: `PaperTrail bridge unavailable (${r.reason}) and keyword search found nothing` };
  }
  async function researchRerank(query: string, hits: SourceHit[], topN: number, model: string): Promise<{ ok: true; items: SourceHit[] } | { ok: false; reason: string }> {
    const key = String(opts.getEnv().COHERE_API_KEY || '').trim();
    if (!key) return { ok: false, reason: 'no COHERE_API_KEY' };
    const cands = hits.map((h, i) => ({ text: h.text, ri: i })) as any[];
    const out = await rerankWithCohere(query, cands, { apiKey: key, model: model as any, topN, fetchImpl: opts.fetchImpl });
    if (!out.length || (out[0] as any).matchType !== 'rerank') return { ok: false, reason: 'Cohere Rerank did not answer' };
    return { ok: true, items: out.map((o: any) => hits[o.ri]).filter(Boolean) };
  }
  // Logan's narrative focus directive, read verbatim from AGENTS.md on every run so an approved edit there applies at once.
  function narrativeDirective(): string {
    try { return extractDirective(fs.readFileSync(path.join(opts.root, 'AGENTS.md'), 'utf8')); } catch { return ''; }
  }
  // A compact fact sheet, not the raw board, excerpts and documents; the final source check pulls exact passages.
  function reviewSupporting(p: ScriptProject): string {
    const board = store.getBoard(p.id);
    return factSheet({ claims: board?.claims, sources: board?.sources, docs: p.evidenceDocs });
  }
  const reviewLoop = createReviewLoop({
    base: store.base,
    registry,
    research: { search: researchSearch, rerank: researchRerank },
    context: projectId => {
      const p = store.getProject(projectId);
      const memory = store.getMemory();
      return { brief: withCharter(p, memory.styleRules.map(x => `- ${x.rule}`).join('\n')), supporting: p ? reviewSupporting(p) : '', directive: narrativeDirective() };
    },
    // The result is saved as a version for Logan to read and edit; it re-locks the intro from intro-lock.json
    // (and any verbatim reference file), stamps author='loop', and never moves head or mutates project.json.
    saveResult: (projectId, text, label) => {
      const lock = reviewLoop.getIntroLock(projectId);
      let refText: string | null = null;
      if (lock?.reference?.file) {
        try { refText = rootTextFile(lock.reference.file).text; } catch { refText = null; }
      }
      const lockTransform = lock
        ? (segs: Segment[]) => {
            let out = lockVerbatimPassages(segs, lock.text).segments;
            if (refText) out = lockVerbatimPassages(out, refText).segments;
            return out;
          }
        : undefined;
      const { v } = importScriptText(
        { projectId, scriptText: text, label },
        lockTransform,
        { author: 'loop', moveHead: false, mutateProject: false },
      );
      return v.id;
    },
    appendLog: (runId, e) => store.appendLog(runId, e),
    now,
  });
  try { reviewLoop.markInterrupted(store.listProjects().map(p => p.id)); } catch { /* nothing to mark */ }
  const allPairs = () => collectPairs(store.listProjects().flatMap(pr => store.listVersions(pr.id)));
  const interactiveCtx = (body: any, label: string) => {
    const { roleMap, maxUsd } = resolveRoleMap(body);
    return { roleMap, budget: { maxUsd, spentUsd: 0 }, signal: new AbortController().signal, label };
  };

  /* Sources ------------------------------------------------------------------------------------ */

  function loadSource(tag: unknown) {
    const t = String(tag || '');
    if (!isSafeTag(t)) throw new StepError('BAD_REQUEST', `Missing or invalid release tag ${JSON.stringify(tag)}.`);
    const tr = readTranscript(opts.root, t);
    if (!tr) throw new StepError('NO_TRANSCRIPT', `No transcript yet for ${t}.`);
    return tr;
  }

  function addSources(p: ScriptProject, tags: unknown[]) {
    const fresh = [...new Set(tags.map(String))].filter(t => !p.sourceTags.includes(t));
    if (p.sourceTags.length + fresh.length > MAX_SOURCES) throw new StepError('BAD_REQUEST', `A project can draw on at most ${MAX_SOURCES} recordings.`);
    const loaded = fresh.map(loadSource);
    if (!loaded.length) return;
    if (p.sourceTags.length === 1) p.speakerNames = scopeNamesToTag(p.speakerNames, p.sourceTags[0]);
    for (const t of loaded) {
      p.sourceTags.push(t.releaseTag);
      p.transcriptHashes[t.releaseTag] = t.hash;
      mergeCatalogClips(p, t.releaseTag);
    }
    p.clipTagsKey = undefined;
    assignSourceKeys(p);
  }

  /** Adds a recording's highlight-catalog clips the project does not have yet (see mergeCatalogClipsInto). */
  function mergeCatalogClips(p: ScriptProject, tag: string): number {
    const { clips, excluded } = catalogClipsForRelease(opts.root, tag);
    return mergeCatalogClipsInto(p, clips, excluded);
  }

  function removeSources(p: ScriptProject, tags: unknown[]) {
    const rm = new Set(tags.map(String).filter(t => p.sourceTags.includes(t)));
    if (!rm.size) return;
    if (rm.size >= p.sourceTags.length) throw new StepError('BAD_REQUEST', 'A project needs at least one recording.');
    const head = p.headVersionId ? store.getVersion(p.id, p.headVersionId) : null;
    if (head) {
      const clipTag = new Map(p.clips.map(c => [c.clipId, c.releaseTag]));
      for (const b of head.segments.flatMap(sg => sg.scenes.flatMap(sc => sc.blocks))) {
        const tag = b.kind === 'clip' ? clipTag.get(b.clipId) : b.kind === 'narration' ? b.claims.find(c => rm.has(c.releaseTag))?.releaseTag : undefined;
        if (tag && rm.has(tag)) throw new StepError('SOURCE_IN_USE', `The current script still uses ${tag} (block ${b.id}). Remove those blocks first.`);
      }
    }
    p.sourceTags = p.sourceTags.filter(t => !rm.has(t));
    for (const t of rm) delete p.transcriptHashes[t];
    p.clips = p.clips.filter((c: StudioClip) => !rm.has(c.releaseTag));
    p.speakerNames = Object.fromEntries(Object.entries(p.speakerNames || {}).filter(([k]) => ![...rm].some(t => k.startsWith(`${t}::`))));
    p.clipTagsKey = undefined;
  }

  /** The analysis of every recording, combined; with `required`, every recording must be analysed. */
  function projectAnalysis(p: ScriptProject, required: boolean): EpisodeAnalysis | null {
    const analyses: Record<string, EpisodeAnalysis> = {};
    const missing: string[] = [];
    for (const tag of p.sourceTags) {
      const a = store.getAnalysis(tag, PROMPT_VERSIONS.analysis, engine.transcript(tag).hash);
      if (a) analyses[tag] = a; else missing.push(tag);
    }
    if (required && missing.length) throw new StepError('BAD_REQUEST', p.sourceTags.length === 1 ? 'Run the episode analysis first.' : `Run the analysis first; not analysed yet: ${missing.join(', ')}.`);
    return combineAnalyses(buildCorpus(p, engine.transcript), analyses);
  }

  /* Style card ---------------------------------------------------------------------------------- */

  const style: {
    building: Promise<unknown> | null; progress: string; lastError: { code: string; message: string; at: number } | null;
    scan: CorpusScan | null; scanKey: string; tags: string[]; tagsKey: string; distilling: Promise<DistillStatus> | null;
  } = { building: null, progress: '', lastError: null, scan: null, scanKey: '', tags: [], tagsKey: '', distilling: null };

  /** Logan's renames from every project, plus the transcript viewer's (sent by the browser). */
  function allRenames(body: any): Renames {
    const out: Renames = {};
    for (const pr of store.listProjects()) for (const tag of pr.sourceTags) out[tag] = { ...(out[tag] || {}), ...namesForTag(pr.speakerNames, tag) };
    const extra = body?.renames && typeof body.renames === 'object' ? body.renames : {};
    for (const [tag, names] of Object.entries<any>(extra)) if (isSafeTag(tag)) out[tag] = { ...(out[tag] || {}), ...sanitizeNames(names) };
    return out;
  }

  function archiveKey(renames: Renames): string {
    const dir = path.join(opts.root, 'public', 'transcripts', 'episodes');
    let key = JSON.stringify(renames);
    try {
      for (const f of fs.readdirSync(dir).sort()) { if (!f.endsWith('.json')) continue; const st = fs.statSync(path.join(dir, f)); key += `|${f}:${st.size}:${st.mtimeMs}`; }
    } catch { /* no transcripts */ }
    return key;
  }

  /** The full measurement of Logan's speech (every segment), cached until a transcript or rename changes. */
  async function corpusScan(body: any): Promise<CorpusScan> {
    const renames = allRenames(body);
    const key = archiveKey(renames);
    if (style.scan && style.scanKey === key) return style.scan;
    style.scan = await scanCorpus(opts.root, renames);
    style.scanKey = key;
    return style.scan;
  }

  /** Quick check of which recordings have Logan in them, for the card's freshness. */
  function loganTags(body: any): { recordingTags: string[] } {
    const renames = allRenames(body);
    const key = archiveKey(renames);
    if (style.tagsKey !== key) { style.tags = style.scanKey === key && style.scan ? style.scan.recordingTags : loganRecordingTags(opts.root, renames); style.tagsKey = key; }
    return { recordingTags: style.tags };
  }

  function startStyleBuild(body: any): Promise<unknown> {
    if (style.building) return style.building;
    const ctx = interactiveCtx(body, 'style card');
    style.lastError = null;
    style.progress = 'Measuring every segment Logan speaks in the archive';
    style.building = corpusScan(body).then(scan => buildStyleCard({
      root: opts.root, store, now,
      call: (role, prompt, label) => engine.call(role, prompt, { ...ctx, label }),
      scan,
      onProgress: m => { style.progress = m; },
    })).catch((e: any) => {
      style.lastError = { code: e?.code || 'STYLE_FAILED', message: e?.message || String(e), at: now() };
      throw e;
    }).finally(() => { style.building = null; style.progress = ''; });
    style.building.catch(() => undefined);
    return style.building;
  }

  /** Built automatically: when there is no card, or the archive or examples changed, the draft builds one first. */
  async function ensureStyleCard(body: any): Promise<{ built: boolean; warning?: string }> {
    const fr = cardFreshness(readCard(store), loganTags(body), readNarrationExamples(opts.root).hash);
    if (fr.fresh) return { built: false };
    try {
      await startStyleBuild(body);
      return { built: true };
    } catch (e: any) {
      const card = readCard(store);
      return { built: false, warning: `${card ? 'Drafted with the previous style card' : 'Drafted without a style card'}: ${e?.message || e}` };
    }
  }

  function startDistill(body: any): Promise<DistillStatus> {
    if (style.distilling) return style.distilling;
    const ctx = interactiveCtx(body, 'distill rules');
    style.distilling = distillRules(store, (prompt, label) => engine.call('critic', prompt, { ...ctx, label }), now)
      .catch((e: any) => {
        const st: DistillStatus = { at: now(), ok: false, message: `Rules not updated: ${e?.message || e}`, decisions: store.getMemory().decisionsSinceDistill || 0, promptVersion: PROMPT_VERSIONS.distill };
        const mem = store.getMemory(); mem.lastDistill = st; store.saveMemory(mem);
        return st;
      })
      .finally(() => { style.distilling = null; });
    return style.distilling;
  }

  function styleState(body: any) {
    const card = readCard(store);
    const tags = loganTags(body);
    const mem = store.getMemory();
    const fresh = cardFreshness(card, tags, readNarrationExamples(opts.root).hash);
    return {
      card: card ? { ...card, coverage: { ...card.coverage, recordingTags: undefined } } : null,
      freshness: fresh, recordingsWithLogan: tags.recordingTags.length, building: !!style.building, progress: style.progress, lastError: style.lastError,
      narrationFiles: readNarrationExamples(opts.root).files,
      rules: mem.styleRules, lastDistill: mem.lastDistill || null, decisionsSinceDistill: mem.decisionsSinceDistill || 0, distillEvery: DISTILL_EVERY,
      distilling: !!style.distilling, removedRules: mem.removedRules || [],
    };
  }

  /* Grok Bot handoff (files only) ------------------------------------------------------------------ */

  const handoffPath = (projectId: string, requestId: string) => path.join(store.base, 'projects', projectId, 'handoffs', `${requestId}.json`);
  function listHandoffs(projectId: string): HandoffRecord[] {
    const dir = path.join(store.base, 'projects', projectId, 'handoffs');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => store.readJson<HandoffRecord>(path.join(dir, f))).filter((x): x is HandoffRecord => !!x).sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Imports manuscript text as a new version (of an existing project, or of a new project), exactly as the
   * script upload does. `transform` may adjust the parsed segments before they are saved (for example to lock
   * verbatim passages). Returns the project, the saved version and whether the project is new.
   */
  function importScriptText(
    body: any,
    transform?: (segments: Segment[]) => Segment[],
    importOpts?: { author?: ScriptVersion['author']; moveHead?: boolean; mutateProject?: boolean },
  ): { p: ScriptProject; v: ScriptVersion; segments: Segment[]; isNew: boolean } {
    const moveHead = importOpts?.moveHead !== false;
    const mutateProject = importOpts?.mutateProject !== false;
    const author: ScriptVersion['author'] = importOpts?.author ?? 'logan';
    const scriptText = String(body?.scriptText || '').trim();
    if (!scriptText) throw new StepError('BAD_REQUEST', 'scriptText is required.');

    let p: ScriptProject;
    let isNew = false;
    if (body?.projectId) {
      p = getProject(body.projectId);
    } else {
      isNew = true;
      const availableEpisodes = listEpisodes(opts.root);
      let tags: unknown[] = Array.isArray(body?.releaseTags) && body.releaseTags.length
        ? body.releaseTags
        : (body?.releaseTag ? [body.releaseTag] : []);
      if (!tags.length) {
        const autoMatched = scanScriptForSources(scriptText, availableEpisodes);
        if (autoMatched.length) {
          tags = autoMatched;
        } else if (availableEpisodes[0]?.releaseTag) {
          tags = [availableEpisodes[0].releaseTag];
        }
      }
      if (tags.length > MAX_SOURCES) throw new StepError('BAD_REQUEST', `A project can draw on at most ${MAX_SOURCES} recordings.`);
      if (!tags.length) throw new StepError('BAD_REQUEST', 'No available episode recordings found to associate with project.');
      const t = loadSource(tags[0]);
      const tag = t.releaseTag;
      const { clips, excluded } = catalogClipsForRelease(opts.root, tag);
      const meta = extractScriptMetadata(scriptText);
      p = {
        id: newId('prj'),
        title: String(body?.title && body.title !== 'Uploaded Script' ? body.title : (meta.title || (body?.filename ? body.filename.replace(/\.[^/.]+$/, '') : 'Uploaded Script'))).slice(0, 200),
        createdAt: now(),
        updatedAt: now(),
        format: EPISODE_FORMATS.includes(body?.format) ? body.format : (meta.format || 'narrative_doc'),
        sourceTags: [tag],
        targetRuntimeSec: Math.max(30, Number(body?.targetRuntimeSec) || 900),
        transcriptHashes: { [tag]: t.hash },
        speakerNames: sanitizeNames(body?.speakerNames),
        clips,
        excludedClips: excluded,
        headVersionId: null,
        evidenceDocs: [],
      };
      if (typeof body?.thesis === 'string' && body.thesis.trim()) p.thesis = body.thesis.trim().slice(0, 500);
      if (typeof body?.googleDriveFolderUrl === 'string' && body.googleDriveFolderUrl.trim()) {
        p.googleDriveFolderUrl = body.googleDriveFolderUrl.trim();
      }
      if (tags.length > 1) addSources(p, tags.slice(1));
    }

    if (!isNew && typeof body?.googleDriveFolderUrl === 'string') {
      p.googleDriveFolderUrl = body.googleDriveFolderUrl.trim() || undefined;
    }
    if (!isNew && !p.format) {
      const meta = extractScriptMetadata(scriptText);
      if (meta.format) p.format = meta.format;
    }

    if (Array.isArray(body?.evidenceDocs) && body.evidenceDocs.length) {
      p.evidenceDocs = p.evidenceDocs || [];
      for (const doc of body.evidenceDocs) {
        if (doc?.content && typeof doc.content === 'string') {
          p.evidenceDocs.push({
            id: newId('doc'),
            name: String(doc.name || 'Evidence Document').slice(0, 100),
            type: String(doc.type || 'text') as any,
            content: String(doc.content).slice(0, 500_000),
            addedAt: now(),
            sizeBytes: Buffer.byteLength(doc.content, 'utf8'),
            sourceUrl: typeof doc.sourceUrl === 'string' ? doc.sourceUrl : undefined,
            source: doc.source || (doc.sourceUrl?.includes('drive.google.com') ? 'google_drive' : 'upload'),
          });
        }
      }
    }

    const parsed = parseUploadedScript(scriptText, { idGenerator: newId, defaultTitle: p.title });

    // Auto-adjust targetRuntimeSec if not explicitly specified and estimated runtime exceeds default by >100% (>1800s / 30m)
    const estSec = estimateRuntime(parsed).sec;
    const explicitTarget = Number(body?.targetRuntimeSec);
    if (mutateProject && !explicitTarget && estSec > (p.targetRuntimeSec || 900) * 2) {
      p.targetRuntimeSec = Math.round(estSec / 60) * 60;
    }

    // Automatically register any archival clips found in the parsed script into the project's Clip Bin (p.clips)
    const validationProject: ScriptProject = mutateProject ? p : { ...p, clips: [...p.clips] };
    const existingClips = new Map(validationProject.clips.map(c => [c.clipId, c]));
    for (const seg of parsed) {
      for (const sc of seg.scenes) {
        for (const b of sc.blocks) {
          if (b.kind === 'clip' && (b.type === 'ARCHIVAL_CLIP' || b.clipNumber)) {
            if (!existingClips.has(b.clipId)) {
              const newClip: StudioClip = {
                clipId: b.clipId,
                title: b.spaceTitle ? `${b.spaceTitle} (#${b.clipNumber || b.clipId.replace(/^clip_/, '')})` : (b.speaker && b.time ? `${b.speaker} (${b.time})` : `Clip ${b.clipId}`),
                speaker: b.speaker || 'Tape',
                releaseTag: b.releaseTag || p.sourceTags[0] || 'catalog',
                audioUrl: '',
                durationSec: Math.max(1.5, b.outSec - b.inSec || 5),
                text: b.keptText || '',
                episodeStartSec: b.time ? parseTimeToSeconds(b.time) : undefined,
                fn: 'evidence',
                fnRationale: 'Parsed from uploaded script',
              };
              validationProject.clips.push(newClip);
              existingClips.set(b.clipId, newClip);
            }
          }
        }
      }
    }

    const segments = withTakes(validateSegments(transform ? transform(parsed) : parsed, validationProject));
    const v: ScriptVersion = {
      id: newId('v'),
      parentId: p.headVersionId,
      projectId: p.id,
      createdAt: now(),
      author,
      label: String(body?.label || (body?.filename ? `Uploaded: ${body.filename}` : 'Uploaded script')).slice(0, 80),
      segments,
    };
    store.saveVersion(v);
    if (moveHead) {
      p.headVersionId = v.id;
      touch(p);
    } else if (isNew || mutateProject) {
      touch(p);
    }
    return { p, v, segments, isNew };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', 'http://local');
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const q = (k: string) => url.searchParams.get(k);
    const method = req.method || 'GET';

    if (route === '/status' && method === 'GET') {
      return send(res, 200, {
        ok: true,
        providers: await registry.health(),
        storeDir: store.base,
        interruptedAtStart,
        promptVersions: PROMPT_VERSIONS,
        defaults: {
          subscription: DEFAULT_ROLE_MAP,
          fallback: FALLBACK_ROLE_MAP,
          inception: INCEPTION_ROLE_MAP,
          cohere: COHERE_ROLE_MAP,
        },
      });
    }
    if (route === '/episodes' && method === 'GET') return send(res, 200, { ok: true, episodes: listEpisodes(opts.root) });
    if (route === '/projects' && method === 'GET') return send(res, 200, { ok: true, projects: store.listProjects() });

    if ((route === '/project' && method === 'DELETE') || (route === '/project/delete' && (method === 'POST' || method === 'DELETE'))) {
      let id = q('id');
      if (!id && method === 'POST') {
        const body = await readBody(req);
        id = body?.id || body?.projectId;
      }
      if (!id || typeof id !== 'string' || !isSafeId(id)) {
        throw new StepError('BAD_REQUEST', 'Missing or invalid project id.');
      }
      const runs = store.listRuns(id);
      for (const r of runs) {
        if (engine.isActive(r.id)) {
          try { engine.cancel(id, r.id); } catch { /* ignore */ }
        }
      }
      const deleted = store.deleteProject(id);
      return send(res, 200, { ok: true, deleted, id });
    }

    if ((route === '/project/reset-script' || route === '/project/clear-script') && method === 'POST') {
      const body = await readBody(req);
      const id = body?.projectId || body?.id || q('id');
      const p = getProject(id);
      p.headVersionId = null;
      touch(p);
      return send(res, 200, { ok: true, project: p });
    }

    if (route === '/project' && method === 'POST') {
      const body = await readBody(req);
      const tags: unknown[] = Array.isArray(body?.releaseTags) && body.releaseTags.length ? body.releaseTags : [body?.releaseTag];
      if (tags.length > MAX_SOURCES) throw new StepError('BAD_REQUEST', `A project can draw on at most ${MAX_SOURCES} recordings.`);
      const t = loadSource(tags[0]);
      const tag = t.releaseTag;
      const { clips, excluded } = catalogClipsForRelease(opts.root, tag);
      const p: ScriptProject = {
        id: newId('prj'), title: String(body?.title || t.title).slice(0, 200), createdAt: now(), updatedAt: now(),
        format: null, sourceTags: [tag], targetRuntimeSec: Math.max(30, Number(body?.targetRuntimeSec) || 900),
        transcriptHashes: { [tag]: t.hash }, speakerNames: sanitizeNames(body?.speakerNames), clips, excludedClips: excluded, headVersionId: null,
      };
      if (typeof body?.thesis === 'string' && body.thesis.trim()) p.thesis = body.thesis.trim().slice(0, 500);
      if (EPISODE_FORMATS.includes(body?.format)) p.format = body.format;
      if (tags.length > 1) addSources(p, tags.slice(1));
      store.saveProject(p);
      return send(res, 201, { ok: true, project: p });
    }

    if (route === '/project' && method === 'GET') {
      const p = getProject(q('id'));
      const versions = store.listVersions(p.id).map(v => ({ id: v.id, parentId: v.parentId, createdAt: v.createdAt, author: v.author, label: v.label, decision: v.decision }));
      const runs = store.listRuns(p.id).map(r => ({ ...r, events: undefined, eventCount: r.events.length, active: engine.isActive(r.id) }));
      const stored = p.headVersionId ? store.getVersion(p.id, p.headVersionId) : null;
      const head = stored ? { ...stored, segments: withTakes(stored.segments) } : null;
      const stats: Record<string, unknown> = {};
      const analyses: Record<string, unknown> = {};
      const transcriptChanged: string[] = [];
      for (const tag of p.sourceTags) {
        const t = readTranscript(opts.root, tag);
        if (!t) continue;
        stats[tag] = speakerStats(t.utterances, namesForTag(p.speakerNames, tag));
        analyses[tag] = store.getAnalysis(tag, PROMPT_VERSIONS.analysis, t.hash);
        if (p.transcriptHashes[tag] && p.transcriptHashes[tag] !== t.hash) transcriptChanged.push(tag);
      }
      const gates = head ? codeGates(head.segments, { ...engine.gateContext(p, head.segments), changedBlockIds: undefined }) : null;
      const format = head ? formatChecks(head.segments, p.format, { clipTags: Object.fromEntries(p.clips.map(c => [c.clipId, c.releaseTag])), sourceCount: p.sourceTags.length }) : null;
      const corpus = buildCorpus(p, engine.transcript);
      const recordings = p.sourceTags.map(tag => {
        const r = corpus.byTag(tag);
        return { releaseTag: tag, key: r?.key || '', date: dateOfTag(tag), title: r?.t.title || tag, clips: p.clips.filter(c => c.releaseTag === tag).length, analysed: !!analyses[tag] };
      });
      return send(res, 200, { ok: true, project: p, versions, runs, head, speakerStats: stats, analyses, transcriptChanged, gates, formatChecks: format, recordings });
    }

    if (route === '/project/update' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.id);
      let catalogRefresh: { added: number; legacyRemovals: number } | null = null;
      if (body.format !== undefined) {
        if (body.format !== null && !EPISODE_FORMATS.includes(body.format)) throw new StepError('BAD_REQUEST', `Unknown format ${body.format}.`);
        p.format = body.format as EpisodeFormat | null;
      }
      if (body.targetRuntimeSec !== undefined) p.targetRuntimeSec = Math.max(30, Math.min(4 * 3600, Number(body.targetRuntimeSec) || p.targetRuntimeSec));
      if (body.runtimeTolerance !== undefined) {
        const tol = Number(body.runtimeTolerance);
        p.runtimeTolerance = Number.isFinite(tol) && tol >= 0 ? Math.min(2.0, tol) : undefined;
      }
      if (body.speakerNames !== undefined) p.speakerNames = sanitizeNames(body.speakerNames);
      if (typeof body.title === 'string') p.title = body.title.slice(0, 200);
      if (typeof body.thesis === 'string') p.thesis = body.thesis.trim().slice(0, 500) || undefined;
      if (typeof body.charter === 'string') {
        if (body.charter.length > MAX_CHARTER_CHARS) throw new StepError('BAD_REQUEST', `The rule sheet can be at most ${MAX_CHARTER_CHARS.toLocaleString()} characters.`);
        p.charter = body.charter.trim() || undefined;
      }
      if (typeof body.googleDriveFolderUrl === 'string') p.googleDriveFolderUrl = body.googleDriveFolderUrl.trim() || undefined;
      if (Array.isArray(body.addSourceTags)) addSources(p, body.addSourceTags);
      if (body.refreshCatalogClips === true) {
        let added = 0;
        for (const tag of p.sourceTags) added += mergeCatalogClips(p, tag);
        if (added) p.clipTagsKey = undefined;
        catalogRefresh = { added, legacyRemovals: legacyRemovedCatalogClips(p) };
      }
      if (Array.isArray(body.removeSourceTags)) removeSources(p, body.removeSourceTags);
      if (Array.isArray(body.removeClipIds)) {
        const rm = new Set(body.removeClipIds.map(String));
        for (const c of p.clips) if (rm.has(c.clipId)) p.excludedClips.push(removedClipRecord(c));
        p.clips = p.clips.filter(c => !rm.has(c.clipId));
      }
      if (Array.isArray(body.clips)) {
        if (!Array.isArray(p.clips)) p.clips = [];
        const existingMap = new Map(p.clips.map(c => [c.clipId || (c as any).id, c]));
        for (const c of body.clips) {
          if (!c) continue;
          const cid = String(c.clipId || c.id || '');
          if (!cid) continue;
          c.clipId = cid;
          c.id = cid;
          const existing = existingMap.get(cid);
          if (existing) {
            Object.assign(existing, c);
          } else {
            p.clips.push(c);
            existingMap.set(cid, c);
          }
        }
      }
      if (Array.isArray(body.retagClips)) {
        for (const t of body.retagClips) {
          const c = p.clips.find(x => x.clipId === t?.clipId);
          if (!c) continue;
          if (t.fn === null) { c.fn = undefined; c.fnRationale = undefined; } // back to untagged; the next tagging may set it
          else if (NARRATIVE_FUNCTIONS.includes(t.fn)) { c.fn = t.fn; c.fnRationale = 'Set by Logan.'; }
          else throw new StepError('BAD_REQUEST', `Unknown narrative function ${t.fn}.`);
        }
      }
      touch(p);
      return send(res, 200, { ok: true, project: p, ...(catalogRefresh ? { catalogRefresh } : {}) });
    }

    if (route === '/project/add-clip' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.id);
      const tag = String(body?.releaseTag || p.sourceTags[0]);
      if (!p.sourceTags.includes(tag)) throw new StepError('BAD_REQUEST', `${tag} is not a source of this project.`);
      const t = engine.transcript(tag);
      let audioUrl = typeof body?.audioUrl === 'string' && /^https:\/\/github\.com\//.test(body.audioUrl) ? body.audioUrl : undefined;
      if (!audioUrl) {
        // Transcript times are episode times, so the cut must point into the full recording, not a clip file.
        const env = opts.getEnv();
        const r = await resolveEpisodeAudio(t, opts.fetchImpl ?? fetch, env.GITHUB_TOKEN);
        if (r.ok === false) throw new StepError('NO_EPISODE_AUDIO', `Could not cut a clip: ${r.reason}`);
        audioUrl = r.url;
      }
      const clip = clipFromUtterances(t, String(body?.fromId), String(body?.toId || body?.fromId), namesForTag(p.speakerNames, tag), audioUrl);
      if (!clip) throw new StepError('BAD_REQUEST', 'Could not cut a clip: unknown utterance ids, or the episode has no audio URL.');
      if (!p.clips.some(c => c.clipId === clip.clipId)) p.clips.push(clip);
      touch(p);
      return send(res, 200, { ok: true, clip, project: p });
    }

    if (route === '/project/upload-script' && method === 'POST') {
      const body = await readBody(req);
      const { p, v, segments, isNew } = importScriptText(body);
      return send(res, isNew ? 201 : 200, { ok: true, project: p, version: v, gates: codeGates(segments, { ...engine.gateContext(p, segments), changedBlockIds: undefined }) });
    }

    if (route === '/project/evidence' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      p.evidenceDocs = p.evidenceDocs || [];
      if (typeof body?.googleDriveFolderUrl === 'string') {
        p.googleDriveFolderUrl = body.googleDriveFolderUrl.trim() || undefined;
      }
      const docs = Array.isArray(body?.documents) ? body.documents : (body?.document ? [body.document] : []);
      if (!docs.length) throw new StepError('BAD_REQUEST', 'No documents provided.');
      for (const d of docs) {
        if (!d?.content || typeof d.content !== 'string') continue;
        p.evidenceDocs.push({
          id: newId('doc'),
          name: String(d.name || 'Evidence Document').slice(0, 100),
          type: String(d.type || 'text') as any,
          content: String(d.content).slice(0, 500_000),
          addedAt: now(),
          sizeBytes: Buffer.byteLength(d.content, 'utf8'),
          sourceUrl: typeof d.sourceUrl === 'string' ? d.sourceUrl : undefined,
          source: d.source || (d.sourceUrl?.includes('drive.google.com') ? 'google_drive' : 'manual'),
        });
      }
      touch(p);
      return send(res, 200, { ok: true, project: p });
    }

    if (route === '/project/evidence/remove' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const docId = String(body?.documentId || '');
      p.evidenceDocs = (p.evidenceDocs || []).filter(d => d.id !== docId);
      touch(p);
      return send(res, 200, { ok: true, project: p });
    }

    if (route === '/google-drive/fetch' && method === 'POST') {
      const body = await readBody(req);
      const url = String(body?.url || body?.folderUrl || '').trim();
      if (!url) throw new StepError('BAD_REQUEST', 'Google Drive folder or document URL is required.');
      const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : undefined;
      const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : undefined;
      const result = await fetchGoogleDriveEvidence({
        urlOrId: url,
        apiKey,
        accessToken,
        env: opts.getEnv(),
        fetchImpl: opts.fetchImpl ?? fetch,
      });
      return send(res, 200, result);
    }

    if (route === '/analyze' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const ctx = interactiveCtx(body, 'analysis');
      const out: Record<string, unknown> = {};
      for (const tag of p.sourceTags) out[tag] = await engine.analyze(p, tag, ctx, !!body?.force);
      // Clip tags follow the analysis; a tagging failure is reported, never hidden, and does not lose the analysis.
      let tagging: { tagged: number; cached: boolean } | { error: string; code: string };
      try {
        const r = await engine.tagClips(p, projectAnalysis(p, true)!, ctx);
        tagging = { tagged: r.tagged, cached: r.cached };
      } catch (e: any) {
        tagging = { error: e?.message || String(e), code: e?.code || 'INTERNAL' };
      }
      return send(res, 200, { ok: true, analyses: out, tagging, spentUsd: ctx.budget.spentUsd });
    }

    if (route === '/tag-clips' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const ctx = interactiveCtx(body, 'clip tags');
      const analysis = projectAnalysis(p, true)!;
      const r = await engine.tagClips(p, analysis, ctx, !!body?.force);
      return send(res, 200, { ok: true, project: r.project, tagged: r.tagged, cached: r.cached, spentUsd: ctx.budget.spentUsd });
    }

    if (route === '/outline' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const ctx = interactiveCtx(body, 'outline');
      const analysis = projectAnalysis(p, true)!;
      const v = await engine.outline(p, analysis, ctx);
      p.headVersionId = v.id;
      touch(p);
      return send(res, 200, { ok: true, version: v, spentUsd: ctx.budget.spentUsd });
    }

    if (route === '/draft' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const base = getVersion(p, body?.versionId || p.headVersionId);
      const ctx = interactiveCtx(body, 'draft');
      const analysis = projectAnalysis(p, false);
      const styleStatus = await ensureStyleCard(body);
      const styleIn = draftStyle(store, opts.root);
      const out = await engine.draft(p, base, analysis, ctx, styleIn.styleCard, styleIn.approvedPassages);
      const board = store.getBoard(p.id);
      const isBoardProject = !!(board && board.items && board.items.length > 0);
      const shouldPromote = body?.promote === true || (!isBoardProject && body?.promote !== false);
      if (shouldPromote && out.gates.ok) {
        p.headVersionId = out.version.id;
        touch(p);
      }
      return send(res, 200, { ok: true, version: out.version, gates: out.gates, candidate: true, headMoved: shouldPromote && out.gates.ok, spentUsd: ctx.budget.spentUsd, style: styleStatus });
    }

    if (route === '/scene/rewrite' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const base = getVersion(p, body?.versionId || p.headVersionId);
      const sceneId = String(body?.sceneId || '');
      const instruction = body?.instruction ? String(body.instruction) : undefined;
      const ctx = interactiveCtx(body, 'rewrite');
      const styleIn = draftStyle(store, opts.root);
      const out = await engine.rewriteScene(p, base, sceneId, instruction, ctx, styleIn.styleCard, styleIn.approvedPassages);
      const shouldPromote = body?.promote === true;
      if (shouldPromote && out.gates.ok) {
        p.headVersionId = out.version.id;
        touch(p);
      }
      return send(res, 200, { ok: true, version: out.version, gates: out.gates, candidate: true, headMoved: shouldPromote && out.gates.ok, spentUsd: ctx.budget.spentUsd });
    }

    if (route === '/board/tape-balance' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const board = store.getBoard(p.id);
      if (!board) return send(res, 404, { ok: false, error: 'No board found for project' });
      const balance = body?.tapeBalance;
      if (balance !== 'tape_led' && balance !== 'balanced' && balance !== 'narration_led') {
        return send(res, 400, { ok: false, error: 'Invalid tapeBalance' });
      }
      board.tapeBalance = balance;
      store.saveBoard(p.id, board);
      return send(res, 200, { ok: true, board });
    }

    if (route === '/version' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      if ((body?.parentId ?? null) !== p.headVersionId) throw new StepError('CONFLICT', 'This edit is based on an older version than the current head. Reload the project before saving.');
      const segments = withTakes(validateSegments(body?.segments, p)); // take fields come only from the take index
      // Checks run against the current head before it moves. Only blocks this edit changed are checked,
      // so an old failure elsewhere never blocks a save. A failing edit is still saved as a version.
      const head = p.headVersionId ? store.getVersion(p.id, p.headVersionId) : null;
      const baseline = head ? head.segments : [];
      const gates = codeGates(segments, { ...engine.gateContext(p, baseline, segments), changedBlockIds: changedBlockIds(baseline, segments) });
      const v: ScriptVersion = { id: newId('v'), parentId: p.headVersionId, projectId: p.id, createdAt: now(), author: 'logan', label: String(body?.label || 'Edit').slice(0, 80), segments };
      store.saveVersion(v);
      if (gates.ok) { p.headVersionId = v.id; touch(p); }
      return send(res, 200, { ok: true, version: v, gates, headMoved: gates.ok });
    }

    if (route === '/head' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const v = getVersion(p, body?.versionId);
      const head = p.headVersionId ? store.getVersion(p.id, p.headVersionId) : null;
      const gates = codeGates(v.segments, { ...engine.gateContext(p, head?.segments || [], v.segments), changedBlockIds: undefined });
      // Only this explicit history/rollback route permits an intentional force override.
      if (!gates.ok && body?.force !== true) {
        return send(res, 422, { ok: false, code: 'BLOCKED_BY_GATES',
          message: 'This version fails technical checks; use explicit rollback confirmation to restore it.',
          failures: gates.failures, warnings: gates.warnings, gates });
      }
      p.headVersionId = v.id;
      touch(p);
      return send(res, 200, { ok: true, project: p, gates, forced: !gates.ok && body?.force === true });
    }

    if (route === '/evidence-check' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const version = body?.versionId ? getVersion(p, body.versionId) : (p.headVersionId ? getVersion(p, p.headVersionId) : null);
      if (!version) throw new StepError('NO_VERSION', 'A versionId or current project head is required.');
      const libraries: Record<string, any> = {};
      for (const tag of p.sourceTags) { const lib = store.getLibrary(tag); if (lib) libraries[tag] = lib; }
      const pairings = pairEvidenceAndTape({ project: p, segments: version.segments, board: store.getBoard(p.id), libraries, clipsById: Object.fromEntries(p.clips.map(c => [c.clipId, c])) });
      const reviewItems = pairings.pairings.map((pair, index) => ({
        index, narrationBlockId: pair.narrationBlockId, narration: pair.narrationText,
        claims: pair.claims, tape: pair.tapeBlock, pairingStatus: pair.pairingStatus, pairingNote: pair.pairingNote,
      }));
      // No supporting pairings means there is nothing useful to send to a model.
      if (!reviewItems.length) return send(res, 200, {
        ok: true, versionId: version.id, findings: [], pairings: [], warnings: pairings.warnings, spentUsd: 0,
      });
      const ctx = interactiveCtx(body, 'semantic evidence check');
      const prompt = factcheckPrompt({ claims: JSON.stringify(reviewItems) });
      // The shared factcheck prompt defaults to 600 output tokens, which can
      // silently truncate whole-script reviews containing many paired claims.
      prompt.maxTokens = Math.min(4096, Math.max(prompt.maxTokens, reviewItems.length * 100));
      let result: Awaited<ReturnType<typeof engine.call>>;
      try {
        result = await engine.call('factcheck', prompt, ctx);
      } catch (error) {
        // Provider adapters can throw before returning a structured failure.
        // Evidence review is advisory: preserve the script and report uncertainty.
        const message = error instanceof Error ? error.message : String(error);
        return send(res, 200, {
          ok: true, versionId: version.id,
          findings: [{ index: -1, status: 'uncertain', rationale: `Semantic review unavailable: ${message}` }],
          error: { code: 'REVIEW_UNAVAILABLE', message },
          pairings: pairings.pairings, warnings: pairings.warnings, spentUsd: ctx.budget.spentUsd,
        });
      }
      if (!result.ok) {
        return send(res, 200, { ok: true, versionId: version.id, findings: [{ index: -1, status: 'uncertain', rationale: `Semantic review unavailable: ${result.code}: ${result.message}` }], error: { code: result.code, message: result.message }, pairings: pairings.pairings, warnings: pairings.warnings, spentUsd: ctx.budget.spentUsd });
      }
      const rawFindings = Array.isArray((result.json as any)?.claims) ? (result.json as any).claims : [];
      const findings: { index: number; status: string; rationale: string }[] = rawFindings.map((f: any) => {
        const index = Number(f?.index);
        const hasValidIndex = Number.isInteger(index) && index >= 0 && index < reviewItems.length;
        const hasValidStatus = ['supported', 'overstated', 'misattributed', 'unsupported', 'uncertain'].includes(f?.label);
        return {
          index: hasValidIndex ? index : -1,
          status: hasValidIndex && hasValidStatus ? f.label : 'uncertain',
          rationale: typeof f?.note === 'string' && f.note.trim() ? f.note.trim() : 'Provider returned an incomplete finding; treat this as uncertain.',
        };
      });
      const covered = new Set(findings.map(f => f.index).filter(i => i >= 0));
      for (const item of reviewItems) if (!covered.has(item.index)) findings.push({
        index: item.index, status: 'uncertain', rationale: 'The semantic provider did not return a finding for this evidence pairing.',
      });
      if (!rawFindings.length) findings.push({ index: -1, status: 'uncertain', rationale: 'Semantic provider returned no structured findings.' });
      return send(res, 200, { ok: true, versionId: version.id, findings, pairings: pairings.pairings, warnings: pairings.warnings, spentUsd: ctx.budget.spentUsd, provider: result.provider, model: result.model });
    }

    if (route === '/version' && method === 'GET') {
      const p = getProject(q('projectId'));
      const v = getVersion(p, q('id'));
      const parent = v.parentId ? store.getVersion(p.id, v.parentId) : null;
      return send(res, 200, { ok: true, version: v, diff: parent ? diffVersions(parent.segments, v.segments) : [] });
    }

    if (route === '/refine' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const { roleMap, mode, maxUsd } = resolveRoleMap(body);
      const spoken = !!body?.spoken;
      const options = { critiqueOnly: !!body?.critiqueOnly, episodePass: spoken ? body?.episodePass === true : body?.episodePass !== false, polish: !!body?.polish, spoken };
      const run = engine.createRun(p, { roleMap, mode, maxUsd, targetSceneIds: Array.isArray(body?.targetSceneIds) ? body.targetSceneIds.map(String) : undefined, maxRounds: Number(body?.maxRounds) || undefined, options });
      engine.start(run);
      return send(res, 202, { ok: true, runId: run.id });
    }

    if (route === '/events' && method === 'GET') {
      const p = getProject(q('projectId'));
      const runId = String(q('runId') || '');
      const run = isSafeId(runId) ? store.getRun(p.id, runId) : null;
      if (!run) throw new StepError('NOT_FOUND', 'Run not found.');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      const after = Number(q('after') || 0);
      for (const ev of run.events) if (ev.seq > after) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
      if (!engine.isActive(run.id)) { res.write(`event: idle\ndata: ${JSON.stringify({ status: run.status })}\n\n`); res.end(); return; }
      const onEv = (ev: any) => {
        res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
        if (ev.type === 'finished' || (ev.type === 'status' && /^Paused/.test(ev.message))) { cleanup(); res.end(); }
      };
      const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
      const cleanup = () => { clearInterval(ping); engine.bus.off(run.id, onEv); };
      engine.bus.on(run.id, onEv);
      req.on('close', cleanup); // closing the stream never stops the run
      return;
    }

    if (route === '/run' && method === 'GET') {
      const p = getProject(q('projectId'));
      const runId = String(q('runId') || '');
      const run = isSafeId(runId) ? store.getRun(p.id, runId) : null;
      if (!run) throw new StepError('NOT_FOUND', 'Run not found.');
      const base = store.getVersion(p.id, run.baseVersionId);
      const candidates = run.candidateIds.map(id => store.getVersion(p.id, id)).filter((v): v is ScriptVersion => !!v).map(v => {
        const parent = v.parentId ? store.getVersion(p.id, v.parentId) : null;
        return { id: v.id, parentId: v.parentId, decision: v.decision, diff: parent ? diffVersions(parent.segments, v.segments) : [] };
      });
      const best = store.getVersion(p.id, run.bestVersionId);
      return send(res, 200, { ok: true, run: { ...run, active: engine.isActive(run.id) }, candidates, diffFromBase: base && best ? diffVersions(base.segments, best.segments) : [] });
    }

    if (route === '/cancel' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      return send(res, 200, { ok: engine.cancel(p.id, String(body?.runId || '')) });
    }

    if (route === '/resume' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const run = store.getRun(p.id, String(body?.runId || ''));
      if (!run) throw new StepError('NOT_FOUND', 'Run not found.');
      if (engine.isActive(run.id)) throw new StepError('CONFLICT', 'The run is already running.');
      if (!['paused_limit', 'interrupted'].includes(run.status)) throw new StepError('CONFLICT', `A ${run.status} run cannot be resumed.`);
      if (body?.switchRole && typeof body.switchRole === 'object') {
        const role = String(body.switchRole.role) as keyof RoleMap;
        const spec = String(body.switchRole.spec);
        if (!parseRoleSpec(spec)) throw new StepError('BAD_REQUEST', `Unknown provider ${spec}.`);
        const next = { ...run.roleMap, [role]: spec } as RoleMap;
        const cross = verifyCrossFamily(next);
        if (cross.ok === false) throw new StepError('CROSS_FAMILY', cross.reason);
        run.roleMap = next;
        if (roleMapNeedsBudget(next)) {
          run.mode = 'fallback';
          run.maxUsd = Math.max(run.maxUsd, Number(body?.maxUsd) || 0);
          if (!(run.maxUsd > 0)) throw new StepError('NO_BUDGET', 'Switching to a fallback model needs a dollar cap above $0.');
        }
      }
      store.saveRun(run);
      engine.start(run);
      return send(res, 202, { ok: true, runId: run.id });
    }

    if (route === '/decide' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const cand = getVersion(p, body?.candidateId);
      const decision = body?.decision === 'accept' ? 'accept' : body?.decision === 'reject' ? 'reject' : null;
      if (!decision) throw new StepError('BAD_REQUEST', 'decision must be accept or reject.');
      if (decision === 'accept') {
        if (cand.decision?.linkedIssue) {
          // A linked proposal may build on earlier loop wins, but must not overwrite a divergent edit.
          const ancestors = new Set<string>();
          let ancestor: ScriptVersion | null = cand;
          while (ancestor && !ancestors.has(ancestor.id)) {
            ancestors.add(ancestor.id);
            ancestor = ancestor.parentId ? store.getVersion(p.id, ancestor.parentId) : null;
          }
          if (!p.headVersionId || !ancestors.has(p.headVersionId)) throw new StepError('CONFLICT', 'The current script changed outside this linked revision. Refine the current version before accepting the group.');
        }
        const currentHead = p.headVersionId ? store.getVersion(p.id, p.headVersionId) : null;
        const gates = codeGates(cand.segments, { ...engine.gateContext(p, currentHead?.segments || [], cand.segments), changedBlockIds: undefined });
        if (!gates.ok) {
          return send(res, 422, { ok: false, code: 'BLOCKED_BY_GATES', message: 'This candidate fails the full promotion checks.', failures: gates.failures, warnings: gates.warnings, gates });
        }
      }
      if (!cand.decision) cand.decision = { candidateId: cand.id, baselineId: cand.parentId || '', round: -1, promptVersion: 'manual', gates: { factual: 'pass', faithful: 'pass', locksIntact: true, clipBoundsOk: true, runtimeOk: true, failures: [], warnings: [] }, loopAccepted: false };
      cand.decision.loganDecision = decision;
      store.saveVersion(cand);
      const parent = cand.parentId ? store.getVersion(p.id, cand.parentId) : null;
      const mem = recordDecision(store, p, parent, cand, decision, String(body?.reason || ''));
      // Every 10 decisions the critic distils learned rules in the background; Logan's explicit rules are never touched.
      let distill: 'started' | 'running' | null = null;
      if (dueForDistill(mem)) {
        distill = style.distilling ? 'running' : 'started';
        try { void startDistill(body); } catch { distill = null; /* a bad role map leaves the counter for the next decision */ }
      }
      if (decision === 'accept') { p.headVersionId = cand.id; touch(p); }
      // Quality history: recomputed after every decision, so the judge check needs nothing set up.
      if (cand.decision.judge) {
        try {
          const o = qualityReport(allPairs()).overall;
          store.appendQualityHistory({ at: now(), candidateId: cand.id, decision, pairs: o.pairs, conclusive: o.conclusive, agreementRate: o.agreementRate, kappa: o.kappa });
        } catch { /* the decision itself is saved; history is best effort and recomputed on read */ }
      }
      return send(res, 200, { ok: true, project: p, version: cand, distill });
    }

    /* ---------------- evidence library and project Evidence Board (no model calls) ---------------- */

    if (route === '/library' && method === 'GET') {
      const sync = library.syncAq();
      const pid = q('projectId');
      return send(res, 200, { ok: true, sync, entries: library.entries(), board: pid ? store.getBoard(getProject(pid).id) : null });
    }

    if (route === '/library/speaker' && method === 'POST') {
      const body = await readBody(req);
      try { return send(res, 200, { ok: true, link: library.confirmSpeaker(String(body?.ref || ''), typeof body?.name === 'string' ? body.name : null) }); }
      catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
    }

    if (route === '/library/audio' && (method === 'GET' || method === 'HEAD')) {
      const ref = String(q('ref') || '');
      const info = library.getQuoteAudioInfo(ref);
      if (!info) throw new StepError('NOT_FOUND', `Unknown quote ${ref}.`);
      const a = info.audio;
      // Usable audio (corpus cut, manual, or aligned boundaries) by default; the transcript window only when asked,
      // for listening while reviewing, never as the quote's audio.
      let start: number, end: number, label: string;
      if (q('mode') === 'window') {
        if (info.segStart === undefined || info.segEnd === undefined) throw new StepError('CONFLICT', `${ref} has no located transcript window.`);
        start = info.segStart; end = info.segEnd; label = `${ref} transcript window`;
      } else {
        if ((a.status !== 'verified' && a.status !== 'aligned') || a.startSec === undefined || a.endSec === undefined) {
          throw new StepError('CONFLICT', `${ref} has no usable audio yet (${a.reason || a.status}).`);
        }
        start = a.startSec; end = a.endSec; label = `${ref} audio`;
      }
      const t = library.transcript(info.releaseTag);
      if (!t) throw new StepError('NO_TRANSCRIPT', `No transcript for ${info.releaseTag}.`);
      const env = opts.getEnv();
      const src = await resolveEpisodeAudio(t, opts.fetchImpl ?? fetch, env.GITHUB_TOKEN);
      if (src.ok === false) throw new StepError('NO_EPISODE_AUDIO', src.reason);
      return audio.serveWindow(req, res, src.url, start, Math.round((end - start) * 1000) / 1000, label);
    }

    if (route === '/align' && method === 'POST') {
      const body = await readBody(req);
      const ref = String(body?.ref || '');
      if (!ref) throw new StepError('BAD_REQUEST', 'Quote ref is required.');
      const info = library.getQuoteAudioInfo(ref);
      if (!info) throw new StepError('NOT_FOUND', `Quote ${ref} not found.`);
      const t = library.transcript(info.releaseTag);
      if (!t) throw new StepError('NO_TRANSCRIPT', `No transcript for ${info.releaseTag}.`);
      const env = opts.getEnv();
      const src = await resolveEpisodeAudio(t, opts.fetchImpl ?? fetch, env.GITHUB_TOKEN);
      if (src.ok === false) throw new StepError('NO_EPISODE_AUDIO', src.reason);

      const boundary = await alignQuoteAudio(
        {
          releaseTag: info.releaseTag,
          verbatim: info.verbatim,
          segStart: info.segStart,
          segEnd: info.segEnd,
          audioUrl: src.url,
        },
        { root: opts.root }
      );
      library.updateAudio(ref, boundary);
      return send(res, 200, { ok: true, audio: boundary });
    }

    if (route === '/quote/review-audio' && method === 'POST') {
      const body = await readBody(req);
      const ref = String(body?.ref || '');
      if (!ref) throw new StepError('BAD_REQUEST', 'Quote ref is required.');
      const info = library.getQuoteAudioInfo(ref);
      if (!info) throw new StepError('NOT_FOUND', `Quote ${ref} not found.`);

      const action = body?.action as 'approve' | 'nudge' | 'set_range';
      if (!['approve', 'nudge', 'set_range'].includes(action)) {
        throw new StepError('BAD_REQUEST', `Unknown review action: ${action}`);
      }

      const updated = reviewQuoteAudio(info.audio, {
        action,
        startSec: typeof body?.startSec === 'number' ? body.startSec : undefined,
        endSec: typeof body?.endSec === 'number' ? body.endSec : undefined,
        deltaStartSec: typeof body?.deltaStartSec === 'number' ? body.deltaStartSec : undefined,
        deltaEndSec: typeof body?.deltaEndSec === 'number' ? body.deltaEndSec : undefined,
      });
      library.updateAudio(ref, updated);
      return send(res, 200, { ok: true, audio: updated });
    }

    if (route === '/board' && method === 'GET') {
      const p = getProject(q('projectId'));
      return send(res, 200, { ok: true, board: store.getBoard(p.id) });
    }

    if (route === '/board/item' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const patch = {
        ...(typeof body?.starred === 'boolean' ? { starred: body.starred } : {}),
        ...(typeof body?.excluded === 'boolean' ? { excluded: body.excluded } : {}),
        ...(typeof body?.note === 'string' ? { note: body.note } : {}),
      };
      try { return send(res, 200, { ok: true, board: setBoardItem(store, p, String(body?.ref || ''), patch, library.hasRef, now) }); }
      catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
    }

    if (route === '/board/source' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      try {
        const board = body?.remove === true
          ? removeBoardSource(store, p, String(body?.sourceId || ''))
          : addBoardSource(store, p, { docId: String(body?.docId || ''), excerpt: String(body?.excerpt || ''), label: typeof body?.label === 'string' ? body.label : undefined }, () => newId('src'));
        return send(res, 200, { ok: true, board });
      } catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
    }

    if (route === '/papertrail/status' && method === 'GET') {
      return send(res, 200, { ok: true, bridge: bridge.status(), manuscript: activeWorkingManuscriptFile() ?? null });
    }

    if (route === '/manuscript' && method === 'GET') {
      const p = getProject(q('projectId'));
      const describe = (d?: { versionId: string; designatedAt: number; source?: string }) => {
        if (!d) return null;
        const v = store.getVersion(p.id, d.versionId);
        const blocks = v ? v.segments.flatMap(s => s.scenes.flatMap(sc => sc.blocks)) : [];
        return { ...d, label: v?.label || null, missing: !v, blocks: blocks.length, lockedBlocks: blocks.filter(b => b.locked).length };
      };
      const workingPath = manuscriptFile(p.id, 'working');
      const recordingPath = manuscriptFile(p.id, 'recording');
      return send(res, 200, { ok: true, working: describe(p.manuscript?.working), recording: describe(p.manuscript?.recording), headVersionId: p.headVersionId,
        files: { working: fs.existsSync(workingPath) ? workingPath : null, recording: fs.existsSync(recordingPath) ? recordingPath : null } });
    }

    if (route === '/manuscript/import' && method === 'POST') {
      // Imports a manuscript file from the project folder as a new version, locks any passages that match a
      // verbatim reference file word for word, and designates the new version as the working master. It never
      // marks the manuscript approved for recording.
      const body = await readBody(req);
      const file = rootTextFile(body?.file);
      const lockRef = body?.lockFile ? rootTextFile(body.lockFile) : null;
      let lock: VerbatimLockReport | null = null;
      const { p, v, isNew } = importScriptText(
        { ...body, scriptText: file.text, filename: file.name, label: String(body?.label || `Working master: ${file.name}`) },
        lockRef ? segs => { const r = lockVerbatimPassages(segs, lockRef.text); lock = r.report; return r.segments; } : undefined,
      );
      p.manuscript = { ...p.manuscript, working: { versionId: v.id, designatedAt: now(), source: file.name } };
      touch(p);
      const written = writeManuscriptFile(p, 'working');
      bridge.restart(); // reload the bridge whenever the working master is imported/updated
      return send(res, isNew ? 201 : 200, { ok: true, project: p, version: v, lock, manuscriptFile: written });
    }

    if (route === '/manuscript/designate' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const role: ManuscriptRole = body?.role === 'recording' ? 'recording' : 'working';
      if (body?.clear === true) {
        if (role === 'working') throw new StepError('BAD_REQUEST', 'The working master can be replaced, not cleared.');
        if (p.manuscript?.recording) { const { recording: _r, ...rest } = p.manuscript; p.manuscript = rest; }
        try { fs.rmSync(manuscriptFile(p.id, 'recording'), { force: true }); } catch { /* already gone */ }
        store.writeJson(path.join(projectManuscriptDir(p.id), 'designation.json'), { projectId: p.id, ...p.manuscript });
        touch(p);
        return send(res, 200, { ok: true, project: p });
      }
      const v = getVersion(p, body?.versionId);
      if (role === 'recording' && body?.confirm !== true) throw new StepError('BAD_REQUEST', 'Approving the whole manuscript for recording needs explicit confirmation.');
      p.manuscript = { ...p.manuscript, [role]: { versionId: v.id, designatedAt: now() } };
      touch(p);
      const written = writeManuscriptFile(p, role);
      if (role === 'working') bridge.restart();
      return send(res, 200, { ok: true, project: p, manuscriptFile: written });
    }

    /* Review loop ------------------------------------------------------------------------------- */
    if (route === '/review' && method === 'GET') {
      const p = getProject(q('projectId'));
      const lock = reviewLoop.getIntroLock(p.id);
      const runs = reviewLoop.listRuns(p.id).map(r => ({ id: r.id, status: r.status, stopReason: r.stopReason, message: r.message, createdAt: r.createdAt, updatedAt: r.updatedAt, rounds: r.rounds.length, calls: r.calls, spentUsd: r.spentUsd, usage: r.usage, config: r.config, result: r.result, active: reviewLoop.isActive(r.id) }));
      return send(res, 200, { ok: true, threshold: PASS_SCORE, defaults: REVIEW_DEFAULTS, lock: lock ? { ...lock, text: undefined, preview: lock.text.slice(-400) } : null, runs });
    }
    if (route === '/review/boundaries' && method === 'GET') {
      const file = rootTextFile(q('file'));
      return send(res, 200, { ok: true, file: file.name, candidates: boundaryCandidates(file.text) });
    }
    if (route === '/review/intro' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const file = rootTextFile(body?.file);
      const ref = body?.referenceFile ? rootTextFile(body.referenceFile) : undefined;
      try {
        const lock = reviewLoop.setIntroLock(
          p.id,
          file.text,
          String(body?.bodyStartLine || ''),
          file.name,
          ref ? { file: ref.name, text: ref.text } : undefined,
          { force: body?.force === true },
        );
        return send(res, 200, { ok: true, lock: { ...lock, text: undefined, preview: lock.text.slice(-400) } });
      } catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
    }
    if (route === '/review/start' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      let text: string;
      let file: string | undefined;
      if (body?.fromRunId) {
        const prev = reviewLoop.getRun(p.id, String(body.fromRunId));
        if (!prev?.result?.hash) throw new StepError('BAD_REQUEST', 'That run has no saved result to start from.');
        text = reviewLoop.draftText(prev, prev.result.hash);
      } else {
        const f = rootTextFile(body?.file || reviewLoop.getIntroLock(p.id)?.sourceFile);
        text = f.text;
        file = f.name;
      }
      const limits = { maxUsd: body?.maxUsd, maxCalls: body?.maxCalls, maxRounds: body?.maxRounds };
      let run;
      try { run = reviewLoop.createRun(p.id, text, { ...limits, file, fromRunId: body?.fromRunId ? String(body.fromRunId) : undefined }); }
      catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
      reviewLoop.start(run);
      return send(res, 202, { ok: true, run });
    }
    if (route === '/review/run' && method === 'GET') {
      const p = getProject(q('projectId'));
      const run = reviewLoop.getRun(p.id, String(q('runId') || ''));
      if (!run) throw new StepError('NOT_FOUND', 'Review run not found.');
      return send(res, 200, { ok: true, run, active: reviewLoop.isActive(run.id) });
    }
    if (route === '/review/text' && method === 'GET') {
      const p = getProject(q('projectId'));
      const run = reviewLoop.getRun(p.id, String(q('runId') || ''));
      if (!run) throw new StepError('NOT_FOUND', 'Review run not found.');
      const hash = String(q('hash') || run.result?.hash || run.currentHash);
      let text: string;
      try { text = reviewLoop.draftText(run, hash); } catch (e: any) { throw new StepError('NOT_FOUND', e?.message || String(e)); }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      return res.end(text);
    }
    if (route === '/review/cancel' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      return send(res, 200, { ok: true, cancelled: reviewLoop.cancel(p.id, String(body?.runId || '')) });
    }
    if (route === '/review/resume' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      let run;
      try { run = reviewLoop.resume(p.id, String(body?.runId || ''), { maxUsd: body?.maxUsd, maxCalls: body?.maxCalls, maxRounds: body?.maxRounds }); }
      catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
      reviewLoop.start(run);
      return send(res, 202, { ok: true, run });
    }

    if (route === '/related' && method === 'GET') {
      const p = getProject(q('projectId'));
      const query = String(q('q') || p.thesis || p.title).slice(0, 300);
      const r = await findRelated(query, { exclude: p.sourceTags, limit: 10 });
      return send(res, 200, { ok: true, query, ...r });
    }

    if (route === '/discover' && method === 'GET') {
      const p = getProject(q('projectId'));
      const query = String(q('q') || p.thesis || p.title).slice(0, 300);
      const r = await findRelated(query, { limit: 20 });
      const board = store.getBoard(p.id);
      const corpus = loadAqCorpus(opts.root);
      const hits = r.hits.map(hit => {
        const lib = store.getLibrary(hit.releaseTag);
        const aqCount = corpus.quotes.filter(aq => aq.release_tag === hit.releaseTag).length;
        const boardRec = board?.recordings.find(b => b.releaseTag === hit.releaseTag);
        return {
          ...hit,
          libraryQuotesCount: lib?.quotes.length ?? 0,
          aqQuotesCount: aqCount,
          readCount: lib?.reads.length ?? 0,
          boardStatus: boardRec?.status ?? (p.sourceTags.includes(hit.releaseTag) ? 'candidate' : undefined),
        };
      });
      return send(res, 200, { ok: true, query, terms: r.terms, hits, scanned: r.scanned, retrieval: r.retrieval, note: r.note });
    }

    if (route === '/read' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const tag = String(body?.releaseTag || '');
      if (!tag || !isSafeTag(tag)) throw new StepError('BAD_REQUEST', 'Missing or invalid releaseTag.');
      const question = String(body?.question || p.thesis || p.title || '').trim();
      if (!question) throw new StepError('BAD_REQUEST', 'Missing question to read for.');
      const ctx = interactiveCtx(body, `read ${tag} for question`);
      const callAnalyst: ReadModelCaller = async (prompt) => {
        const r = await engine.call('analyst', prompt, ctx);
        if (!r.ok) throw new StepError(r.code, `Analyst model failed: ${r.message}`, r.rawOutput);
        return { ok: true, json: r.json as any, model: `${r.provider}:${r.model}` };
      };
      const result = await library.readForQuestion(tag, question, callAnalyst, { force: Boolean(body?.force) });
      const board = store.getBoard(p.id);
      if (board) {
        const recIdx = board.recordings.findIndex(r => r.releaseTag === tag);
        if (recIdx >= 0) {
          board.recordings[recIdx].status = 'read';
        } else {
          board.recordings.push({ releaseTag: tag, status: 'read' });
        }
        store.saveBoard(p.id, board);
      }
      return send(res, 200, { ok: true, result, spentUsd: ctx.budget.spentUsd });
    }

    if (route === '/paper-trail' && method === 'GET') {
      const p = getProject(q('projectId'));
      const pt = paperTrailFor(loadPaperTrail(opts.root), p.sourceTags);
      const onDisk = new Set(listEpisodes(opts.root).map(e => e.releaseTag));
      return send(res, 200, { ok: true, quotes: pt.quotes, pairs: pt.pairs.map(x => ({ ...x, missingTranscripts: x.missingTags.filter(t => !onDisk.has(t)) })) });
    }

    if (route === '/style' && method === 'GET') return send(res, 200, { ok: true, ...styleState({}) });

    if (route === '/style/build' && method === 'POST') {
      const body = await readBody(req);
      void startStyleBuild(body).catch(() => undefined);
      return send(res, 202, { ok: true, ...styleState(body) });
    }

    if (route === '/style/rules' && method === 'POST') {
      const body = await readBody(req);
      try {
        if (typeof body?.add === 'string') addExplicitRule(store, body.add, now);
        if (typeof body?.remove === 'string') removeRule(store, body.remove);
      } catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
      return send(res, 200, { ok: true, ...styleState(body) });
    }

    if (route === '/style/passage' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      try { saveApprovedPassage(store, p.id, String(body?.text ?? '')); } catch (e: any) { throw new StepError('BAD_REQUEST', e?.message || String(e)); }
      return send(res, 200, { ok: true, ...styleState(body) });
    }

    if (route === '/style/distill' && method === 'POST') {
      const body = await readBody(req);
      const status = await startDistill(body);
      return send(res, 200, { ok: true, status, ...styleState(body) });
    }

    if (route === '/handoff/export' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const kind = String(body?.kind) as HandoffKind;
      if (!HANDOFF_KINDS.includes(kind)) throw new StepError('BAD_REQUEST', `kind must be one of ${HANDOFF_KINDS.join(', ')}.`);
      const id = body?.versionId || p.headVersionId;
      if (!id) throw new StepError('NO_SCRIPT', 'There is no script version to hand off yet. Outline or draft first.');
      const base = getVersion(p, id);
      if (kind === 'factcheck' && !base.segments.some(sg => sg.scenes.some(sc => sc.blocks.some(b => b.kind === 'narration')))) throw new StepError('NO_SCRIPT', 'This version has no narration to fact-check.');
      const requestId = newId('ho');
      const mem = store.getMemory();
      const corpus = engine.corpusFor(p);
      const pack = buildPack({
        kind, requestId, createdAt: now(), project: p, base, corpus, analysis: projectAnalysis(p, false),
        clips: p.clips, styleCard: draftStyle(store, opts.root).styleCard,
        rules: mem.styleRules.map(r => r.rule), approvedPassages: mem.approvedPassages.slice(-5).map(x => x.text),
      });
      const json = JSON.stringify(pack, null, 1);
      const rec: HandoffRecord = {
        requestId, projectId: p.id, kind, baseVersionId: base.id, createdAt: now(), promptVersion: PROMPT_VERSIONS.handoff,
        packHash: packHash(json), packBytes: Buffer.byteLength(json), note: String(body?.note || '').slice(0, 300), status: 'exported', imports: [],
      };
      store.writeJson(handoffPath(p.id, requestId), rec);
      res.setHeader('Content-Disposition', `attachment; filename="spacepipe-pack-${requestId}.json"`);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Request-Id', requestId);
      res.end(json);
      return;
    }

    if (route === '/handoffs' && method === 'GET') {
      const p = getProject(q('projectId'));
      // Each imported candidate with Logan's decision so far and its changes against the version it was exported from.
      const handoffs = listHandoffs(p.id).map(h => {
        const baseV = store.getVersion(p.id, h.baseVersionId);
        return {
          ...h,
          candidates: h.imports.flatMap(im => im.candidates.filter(c => c.versionId).map(c => {
            const v = store.getVersion(p.id, c.versionId!);
            return { versionId: c.versionId!, label: c.label, loganDecision: v?.decision?.loganDecision || null, diff: baseV && v ? diffVersions(baseV.segments, v.segments) : [] };
          })),
        };
      });
      return send(res, 200, { ok: true, handoffs });
    }

    if (route === '/handoff/import' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const raw = body?.result;
      const requestId = String(raw?.requestId || '');
      const rec = isSafeId(requestId) ? store.readJson<HandoffRecord>(handoffPath(p.id, requestId)) : null;
      if (!rec) throw new StepError('NOT_FOUND', `No exported pack ${requestId || '(missing requestId)'} for this project. Import the result into the project it was exported from.`);
      const bad = checkResultHeader(raw, rec);
      if (bad) throw new StepError('BAD_RESULT', bad);
      const base = getVersion(p, rec.baseVersionId);
      const warnings: string[] = [];
      const cache = new Map();
      const summary: ImportSummary = { at: now(), report: String(raw.report || '').slice(0, 20_000), warnings, candidates: [], factchecks: [], recordings: [] };
      if (rec.kind !== 'refine' && raw.candidates?.length) warnings.push(`A ${rec.kind} pass should not return candidates; ${raw.candidates.length} ignored.`);
      if (rec.kind === 'refine') {
        for (const c of (raw.candidates || []).slice(0, 5)) {
          const label = `Grok Bot: ${String(c?.label || 'candidate')}`;
          const r = await engine.importCandidate(p, base, Array.isArray(c?.scenes) ? c.scenes : [], { label, promptVersion: `${PROMPT_VERSIONS.handoff}:${rec.kind}` });
          summary.candidates.push(r.ok
            ? { label, summary: String(c?.summary || '').slice(0, 1000), versionId: r.version.id, gatesOk: r.gates.ok, failures: r.gates.failures, warnings: r.gates.warnings }
            : { label, summary: String(c?.summary || '').slice(0, 1000), error: r.reason });
        }
      }
      if (rec.kind === 'factcheck') summary.factchecks = checkFactchecks(opts.root, raw.factchecks, base, cache, warnings);
      if (rec.kind === 'storyline') summary.recordings = checkRecordings(opts.root, raw.recordings, p, cache, warnings);
      rec.imports.push(summary);
      rec.status = 'imported';
      store.writeJson(handoffPath(p.id, rec.requestId), rec);
      return send(res, 200, { ok: true, handoff: rec, summary });
    }

    if (route === '/export' && method === 'GET') {
      const p = getProject(q('projectId'));
      res.setHeader('Content-Disposition', `attachment; filename="script-project-${p.id}.json"`);
      return send(res, 200, { kind: 'spacepipe-script-project', exportedAt: now(), project: p, versions: store.listVersions(p.id), runs: store.listRuns(p.id), memory: store.getMemory() });
    }

    if (route === '/import' && method === 'POST') {
      const body = await readBody(req);
      if (body?.kind !== 'spacepipe-script-project' || !body.project?.id || !isSafeId(body.project.id)) throw new StepError('BAD_REQUEST', 'Not a Script Studio project export.');
      if (store.getProject(body.project.id) && !body.overwrite) throw new StepError('CONFLICT', `Project ${body.project.id} already exists. Import with overwrite to replace it.`);
      store.saveProject(body.project);
      for (const v of body.versions || []) if (v?.id && isSafeId(v.id) && v.projectId === body.project.id) store.saveVersion(v);
      for (const r of body.runs || []) if (r?.id && isSafeId(r.id) && r.projectId === body.project.id) store.saveRun({ ...r, status: r.status === 'running' ? 'interrupted' : r.status });
      if (body.importMemory && body.memory) store.saveMemory(body.memory);
      return send(res, 200, { ok: true, project: body.project });
    }

    if (route === '/log' && method === 'GET') {
      const runId = String(q('runId') || '');
      if (!isSafeId(runId)) throw new StepError('BAD_REQUEST', 'Invalid run id.');
      return send(res, 200, { ok: true, entries: store.readLog(runId) });
    }

    if (route === '/logs' && method === 'GET') {
      const runProject = new Map(store.allRuns().map(r => [r.id, r.projectId]));
      const logs = store.listLogIds().map(id => summarizeLog(id, runProject.get(id) ?? null, store.readLog(id) as LogEntry[]))
        .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
      return send(res, 200, { ok: true, logs });
    }

    if (route === '/quality' && method === 'GET') {
      const versions = store.listProjects().flatMap(pr => store.listVersions(pr.id));
      const entries = store.listLogIds().flatMap(id => store.readLog(id) as LogEntry[]);
      return send(res, 200, {
        ok: true, report: qualityReport(collectPairs(versions)), prompts: promptOutcomes(versions), calls: callStats(entries),
        history: store.readQualityHistory().slice(-200), currentPromptVersions: PROMPT_VERSIONS,
      });
    }

    /* ------------------------------------ audio ------------------------------------ */

    if (route === '/preview' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const stored = getVersion(p, body?.versionId || p.headVersionId);
      const sceneId = typeof body?.sceneId === 'string' && body.sceneId ? body.sceneId : null;
      const job = audio.startPreview(p, stored, sceneId);
      return send(res, 202, { ok: true, job });
    }
    if (route === '/preview' && method === 'GET') {
      const p = getProject(q('projectId'));
      return send(res, 200, { ok: true, job: audio.previewJob(p.id) });
    }
    if (route === '/preview/events' && method === 'GET') {
      const p = getProject(q('projectId'));
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      const current = audio.previewJob(p.id);
      if (current) res.write(`data: ${JSON.stringify(current)}\n\n`);
      const onJob = (job: any) => {
        res.write(`data: ${JSON.stringify(job)}\n\n`);
        if (job.state !== 'running') {
          cleanup();
          res.end();
        }
      };
      const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
      const cleanup = () => {
        clearInterval(ping);
        audio.bus.off(p.id, onJob);
      };
      audio.bus.on(p.id, onJob);
      req.on('close', cleanup);
      return;
    }
    if (route === '/preview/cancel' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      return send(res, 200, { ok: true, cancelled: audio.cancelPreview(p.id) });
    }
    if (route === '/render' && method === 'POST') {
      const body = await readBody(req);
      const p = getProject(body?.projectId);
      const v = getVersion(p, body?.versionId);
      return send(res, 200, { ok: true, render: audio.saveManifest(p, v, body?.manifest) });
    }
    if (route === '/render/audio' && (method === 'PUT' || method === 'POST')) {
      const p = getProject(q('projectId'));
      const v = getVersion(p, q('versionId'));
      const ct = String(req.headers['content-type'] || '');
      if (!/^audio\/(wav|x-wav|wave)\b/.test(ct)) throw new StepError('BAD_REQUEST', 'Send the render as audio/wav.');
      return send(res, 200, { ok: true, render: await audio.receiveWav(req, p, v.id) });
    }
    if (route === '/render/audio' && (method === 'GET' || method === 'HEAD')) {
      const p = getProject(q('projectId'));
      const versionId = String(q('versionId') || '');
      if (!isSafeId(versionId)) throw new StepError('BAD_REQUEST', 'Invalid version id.');
      return audio.serveWav(req, res, p.id, versionId);
    }
    if (route === '/render/manifest' && method === 'GET') {
      const p = getProject(q('projectId'));
      const versionId = String(q('versionId') || '');
      if (!isSafeId(versionId)) throw new StepError('BAD_REQUEST', 'Invalid version id.');
      const r = audio.readRender(p.id, versionId);
      if (!r) throw new StepError('NOT_FOUND', 'No saved render for this version.');
      res.setHeader('Content-Disposition', `attachment; filename="render-${p.id}-${versionId}.json"`);
      return send(res, 200, r.manifest);
    }
    if (route === '/clip-audio' && (method === 'GET' || method === 'HEAD')) {
      const p = getProject(q('projectId'));
      return audio.serveClipCut(req, res, p, String(q('clipId') || ''));
    }
    if (route === '/renders' && method === 'GET') {
      const p = getProject(q('projectId'));
      return send(res, 200, { ok: true, renders: audio.listRenders(p.id).map(r => ({ ...r, manifest: undefined, measured: r.manifest.measured ?? null, items: r.manifest.items.length, musicMarkers: r.manifest.musicMarkers.length })) });
    }

    return send(res, 404, { ok: false, code: 'NOT_FOUND', message: `No route ${method} ${route}.` });
  }

  const middleware = async function scriptStudio(req: IncomingMessage, res: ServerResponse) {
    try {
      if (opts.getEnv().DIRECTOR_ALLOW_REMOTE !== '1' && !isLoopback(req.socket?.remoteAddress)) {
        return send(res, 403, { ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Script Studio only accepts requests from this computer.' });
      }
      await handle(req, res);
    } catch (e: any) {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      if (e instanceof StepError) return send(res, STATUS_FOR_CODE[e.code] || 500, { ok: false, code: e.code, message: e.message, raw: e.rawOutput ? e.rawOutput.slice(0, 8000) : undefined, ...e.extra });
      if (e instanceof StoreError) return send(res, 500, { ok: false, code: 'DISK', message: e.message, path: e.filePath });
      return send(res, 500, { ok: false, code: 'INTERNAL', message: e?.message || String(e) });
    }
  };
  return Object.assign(middleware, { engine, store, registry, audio });
}

function sanitizeNames(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object') for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim() && k.length < 200) out[k] = val.trim().slice(0, 100);
  }
  return out;
}

/** Shape-checks an edited script and resolves nothing: clip times stay as code computed them. */
export function validateSegments(raw: unknown, p: ScriptProject): Segment[] {
  if (!Array.isArray(raw)) throw new StepError('BAD_REQUEST', 'segments must be an array.');
  const clips = new Map(p.clips.map(c => [c.clipId, c]));
  const ids = new Set<string>();
  const checkId = (id: unknown) => {
    if (typeof id !== 'string' || !isSafeId(id) || ids.has(id)) throw new StepError('BAD_REQUEST', `Invalid or duplicate id ${String(id)}.`);
    ids.add(id);
  };
  for (const seg of raw as any[]) {
    checkId(seg?.id);
    if (!Array.isArray(seg?.scenes)) throw new StepError('BAD_REQUEST', `Segment ${seg?.id} has no scenes array.`);
    for (const sc of seg.scenes) {
      checkId(sc?.id);
      if (!Array.isArray(sc?.blocks)) throw new StepError('BAD_REQUEST', `Scene ${sc?.id} has no blocks array.`);
      for (const b of sc.blocks) {
        checkId(b?.id);
        if (!['narration', 'clip', 'pause', 'music', 'heading', 'cue'].includes(b?.kind)) throw new StepError('BAD_REQUEST', `Block ${b?.id} has unknown kind ${b?.kind}.`);
        if (b.kind === 'clip') {
          const clip = clips.get(b.clipId);
          if (!clip) {
            if (b.type === 'ARCHIVAL_CLIP' || b.spaceTitle || b.clipNumber) {
              continue;
            }
            throw new StepError('BAD_REQUEST', `Block ${b.id} names unknown clip ${b.clipId}.`);
          }
          if (typeof b.keptText !== 'string' || !b.keptText.trim() || !findExcerpt(clip.text, b.keptText)) {
            throw new StepError('BAD_REQUEST', `Clip block ${b.id}: the kept words are not a contiguous excerpt of clip ${b.clipId}.`);
          }
          if (!(Number.isFinite(b.inSec) && Number.isFinite(b.outSec) && b.inSec >= 0 && b.inSec < b.outSec && b.outSec <= clip.durationSec + 1e-6)) {
            throw new StepError('BAD_REQUEST', `Clip block ${b.id}: ${b.inSec}s to ${b.outSec}s is outside 0 to ${clip.durationSec}s.`);
          }
          if (!['segment', 'silence', 'estimated', 'full'].includes(b.trimBasis)) throw new StepError('BAD_REQUEST', `Clip block ${b.id}: unknown trim basis ${b.trimBasis}.`);
          if (!NARRATIVE_FUNCTIONS.includes(b.fn)) throw new StepError('BAD_REQUEST', `Clip block ${b.id}: unknown narrative function ${b.fn}.`);
        }
        if (b.kind === 'pause' && !(Number.isFinite(b.sec) && b.sec >= 0 && b.sec <= 30)) throw new StepError('BAD_REQUEST', `Pause ${b.id} must be 0 to 30 seconds.`);
        if (b.kind === 'music' && !['sting', 'bed_in', 'bed_out', 'transition'].includes(b.cue)) throw new StepError('BAD_REQUEST', `Music marker ${b.id} has unknown cue ${b.cue}.`);
        if (b.kind === 'narration' && (typeof b.text !== 'string' || !Array.isArray(b.claims))) throw new StepError('BAD_REQUEST', `Narration ${b.id} needs text and claims.`);
        if (b.kind === 'cue' && b.sec !== undefined && !(Number.isFinite(b.sec) && b.sec >= 0 && b.sec <= 30)) throw new StepError('BAD_REQUEST', `Cue ${b.id} pause duration must be 0 to 30 seconds.`);
        if (b.kind === 'heading' && typeof b.text !== 'string') throw new StepError('BAD_REQUEST', `Heading ${b.id} needs text.`);
      }
    }
  }
  return raw as Segment[];
}

export { draftStyle };
