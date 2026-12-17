/**
 * SpacePipe Studio — Cloudflare Worker + Multi-Shard D1 FTS5 Global Search API
 *
 * Queries all bound D1 shards (DB, DB2, DB3, DB4) in parallel so the archive
 * scales past 500 MB per DB (up to 5 GB / 10 shards on Cloudflare's Free Tier).
 */

interface Env {
  DB: D1Database;
  DB2?: D1Database;
  DB3?: D1Database;
  DB4?: D1Database;
  GEMINI_API_KEY?: string;
  TRANSCRIPTS_BUCKET?: R2Bucket;
  GITHUB_REPO?: string;
}

type CompactTurn = [string, number, number | null, string];

interface BlockRow {
  release_tag: string;
  block_index: number;
  turns_json: string;
  release_id: number;
  title: string;
  host_handle: string;
  published_at: string;
  audio_url: string;
  rank: number;
}

function getShards(env: Env): D1Database[] {
  return [env.DB, env.DB2, env.DB3, env.DB4].filter((d): d is D1Database => Boolean(d));
}

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  DOXXING: ['dox', 'doxx', 'doxed', 'doxxing', 'front door', 'address', 'phone number', 'personal info', 'infiltrat', 'second device', 'screenshot'],
  LEGAL: ['lawsuit', 'bankrupt', 'sue', 'court', 'attorney', 'cease and desist', 'damages', 'out of pocket', 'slap them with', 'powerpoint'],
  AUTHORITIES: ['police', 'cop', 'ic3', 'cps', 'well check', 'investigat', 'federal', 'fbi', 'report', 'vital records'],
  SEXUAL_AI: ['predator', 'ai porn', 'deepfake', 'pedophile', 'nudes', 'minor', 'porn', 'fucking porn', 'sexual'],
  HAREM_CULT: ['harem', 'triangulat', 'impressionable', 'cult', 'manipulat', 'validation', 'back channels', 'proxy', 'psychological operations'],
  MILITARY_CIA: ['cia', 'fort bragg', 'green beret', 'maggard', 'trafficking', 'military', 'kidnapped', 'vital records', 'rockefeller', 'secret forces'],
};

const MENTION_KEYWORDS: Record<string, string[]> = {
  ANGELA: ['angela', 'maggard'],
  LOGAN: ['logan', 'logan black', 'black', 'logey'],
  SAV: ['sav', 'savannah'],
  SHANE: ['shane'],
  CARLOS_GABE: ['carlos', 'gabe'],
  AUTHORITIES: ['police', 'cop', 'lawsuit', 'ic3', 'cps', 'bankrupt'],
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonResponse(body: unknown, status = 200, cacheSeconds = 30): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
  });
}

function normalizeSpeaker(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function speakerMatches(turnSpeaker: string, filter: string): boolean {
  const a = normalizeSpeaker(turnSpeaker);
  const b = normalizeSpeaker(filter);
  if (!b) return true;
  if (a === b) return true;
  if (a.startsWith(b + ' ') || b.startsWith(a + ' ')) return true;
  return false;
}

interface ParsedUserQuery {
  phrases: string[];
  positiveTerms: string[];
  excludedTerms: string[];
  ftsQuery: string;
}

function escapeFtsToken(tok: string): string {
  const clean = tok.replace(/["'*^():{}\[\]\\]/g, ' ').trim();
  if (!clean) return '';
  return `"${clean}"`;
}

function parseUserQuery(raw: string): ParsedUserQuery {
  const phrases: string[] = [];
  const positiveTerms: string[] = [];
  const excludedTerms: string[] = [];
  const ftsParts: string[] = [];

  let rest = raw.trim();
  rest = rest.replace(/"([^"]+)"/g, (_, inner: string) => {
    const p = inner.trim();
    if (p) {
      phrases.push(p.toLowerCase());
      const esc = escapeFtsToken(p);
      if (esc) ftsParts.push(esc);
    }
    return ' ';
  });

  const tokens = rest.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok.toUpperCase() === 'AND' || tok.toUpperCase() === 'OR') continue;
    if (tok.startsWith('-') && tok.length > 1) {
      const neg = tok.slice(1).trim().toLowerCase();
      if (neg) excludedTerms.push(neg);
      continue;
    }
    const clean = tok.replace(/^[^a-zA-Z0-9_@]+|[^a-zA-Z0-9_@]+$/g, '');
    if (!clean) continue;
    positiveTerms.push(clean.toLowerCase());
    const esc = escapeFtsToken(clean);
    if (esc) ftsParts.push(esc);
  }

  return {
    phrases,
    positiveTerms,
    excludedTerms,
    ftsQuery: ftsParts.join(' '),
  };
}

function buildKeywordsOrFts(keywords: string[]): string {
  const parts = keywords
    .map(kw => kw.trim())
    .filter(Boolean)
    .map(kw => {
      const clean = kw.replace(/["'*^():{}\[\]\\]/g, ' ').trim();
      if (!clean) return '';
      return /\s/.test(clean) ? `"${clean}"` : `"${clean}"*`;
    })
    .filter(Boolean);
  if (!parts.length) return '';
  return `(${parts.join(' OR ')})`;
}

function turnMatchesQuery(textLower: string, speakerLower: string, parsed: ParsedUserQuery): boolean {
  const combined = `${speakerLower}: ${textLower}`;
  for (const p of parsed.phrases) {
    if (!combined.includes(p)) return false;
  }
  for (const t of parsed.positiveTerms) {
    if (!combined.includes(t)) return false;
  }
  for (const neg of parsed.excludedTerms) {
    if (combined.includes(neg)) return false;
  }
  return true;
}

const DEFAULT_GITHUB_REPO = 'aiandbotsgalore/copy-spaces-to-youtube-pipeline';
const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
const tokenPushCache = new Map<string, { allowed: boolean; expiresAt: number }>();

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyRepoPushToken(request: Request, env: Env): Promise<{ ok: boolean; status: number; error?: string }> {
  const authHeader = request.headers.get('Authorization') || '';
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : '';
  if (!token) {
    return { ok: false, status: 401, error: 'Missing GitHub Bearer token' };
  }
  const repoSlug = (env.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim();
  const key = `${repoSlug}:${await hashToken(token)}`;
  const cached = tokenPushCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.allowed
      ? { ok: true, status: 200 }
      : { ok: false, status: 403, error: `GitHub token does not have push access to ${repoSlug}` };
  }

  const ghRes = await fetch(`https://api.github.com/repos/${repoSlug}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'SpacePipe-Worker/1.0',
    },
  });
  if (ghRes.status === 401) {
    tokenPushCache.set(key, { allowed: false, expiresAt: Date.now() + 60_000 });
    return { ok: false, status: 401, error: 'Invalid or expired GitHub token' };
  }
  if (!ghRes.ok) {
    return { ok: false, status: 403, error: `Unable to verify repository permissions (HTTP ${ghRes.status})` };
  }
  const repoData = (await ghRes.json()) as { permissions?: { push?: boolean; admin?: boolean; maintain?: boolean } };
  const allowed = Boolean(repoData?.permissions?.push || repoData?.permissions?.admin || repoData?.permissions?.maintain);
  tokenPushCache.set(key, { allowed, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
  if (!allowed) {
    return { ok: false, status: 403, error: `GitHub token does not have push access to ${repoSlug}` };
  }
  return { ok: true, status: 200 };
}

function isAllowedAudioUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    return (
      h === 'github.com' ||
      h === 'githubusercontent.com' ||
      h.endsWith('.githubusercontent.com') ||
      h === 'r2.dev' ||
      h.endsWith('.r2.dev')
    );
  } catch {
    return false;
  }
}

function parseId3v2Size(bytes: Uint8Array): number {
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    return size + 10;
  }
  return 0;
}

interface MpegHeaderInfo {
  bitRate: number;
  sampleRate: number;
  frameLength: number;
}

function parseMpegHeader(bytes: Uint8Array, offset: number): MpegHeaderInfo | null {
  if (offset + 4 > bytes.length) return null;
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const ver = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  const bri = (b2 >> 4) & 15;
  const sri = (b2 >> 2) & 3;
  const pad = (b2 >> 1) & 1;
  if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null;

  const brMpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const brMpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const srTable: Record<number, number[]> = {
    3: [44100, 48000, 32000],
    2: [22050, 24000, 16000],
    0: [11025, 12000, 8000],
  };
  const bitRate = (ver === 3 ? brMpeg1[bri] : brMpeg2[bri]) * 1000;
  const sampleRate = srTable[ver]?.[sri];
  if (!bitRate || !sampleRate) return null;
  const frameLength = ver === 3 ? Math.floor((144 * bitRate) / sampleRate) + pad : Math.floor((72 * bitRate) / sampleRate) + pad;
  return { bitRate, sampleRate, frameLength };
}

function findFirstSyncOffset(bytes: Uint8Array, startOffset = 0): { offset: number; header: MpegHeaderInfo | null } {
  const maxScan = Math.min(bytes.length - 8, startOffset + 32768);
  for (let i = Math.max(0, startOffset); i < maxScan; i++) {
    const hdr = parseMpegHeader(bytes, i);
    if (hdr && i + hdr.frameLength + 4 <= bytes.length && parseMpegHeader(bytes, i + hdr.frameLength)) {
      return { offset: i, header: hdr };
    }
  }
  return { offset: 0, header: null };
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode.apply(null, Array.from(slice)));
  }
  return btoa(parts.join(''));
}

async function gzipText(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

function formatHms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

interface ContextTurnInput {
  speaker?: string;
  text?: string;
}

async function handleFixOverlap(request: Request, env: Env): Promise<Response> {
  const auth = await verifyRepoPushToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error || 'Unauthorized' }, auth.status, 0);
  }
  const apiKey = (env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return jsonResponse({ ok: false, error: 'GEMINI_API_KEY secret is not configured on Worker' }, 500, 0);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400, 0);
  }

  const audioUrl = String(body?.audioUrl || '').trim();
  const startSec = Number(body?.startSec);
  const endSec = Number(body?.endSec);
  const rawPad = body?.padSec !== undefined ? Number(body.padSec) : 2.5;
  const padSec = Number.isFinite(rawPad) ? Math.min(10, Math.max(0, rawPad)) : 2.5;
  const episodeDurationSec = Number(body?.episodeDurationSec);

  if (!audioUrl || !isAllowedAudioUrl(audioUrl)) {
    return jsonResponse({ ok: false, error: 'Invalid or disallowed audioUrl (must be HTTPS GitHub or R2 URL)' }, 400, 0);
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    return jsonResponse({ ok: false, error: 'Invalid startSec / endSec range' }, 400, 0);
  }
  if (endSec - startSec > 90) {
    return jsonResponse({ ok: false, error: 'Clip window too long (max 90 seconds per overlap fix)' }, 400, 0);
  }

  const clipStart = Math.max(0, startSec - padSec);
  const clipEnd = Math.max(clipStart + 1, endSec + padSec);
  const clipDur = clipEnd - clipStart;

  // Follow redirects manually to keep our allowed-host policy tight
  let resolvedUrl = audioUrl;
  let contentLength = 0;
  let acceptRanges = '';
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedAudioUrl(resolvedUrl)) {
      return jsonResponse({ ok: false, error: 'Audio redirect pointed to disallowed host' }, 403, 0);
    }
    const headRes = await fetch(resolvedUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'SpacePipe-Worker/1.0', 'Accept-Encoding': 'identity' },
    });
    if (headRes.status >= 300 && headRes.status < 400) {
      const loc = headRes.headers.get('location');
      if (!loc) break;
      resolvedUrl = new URL(loc, resolvedUrl).toString();
      continue;
    }
    contentLength = Number.parseInt(headRes.headers.get('content-length') || '0', 10) || 0;
    acceptRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase();
    break;
  }

  if (contentLength <= 65536 || !acceptRanges.includes('bytes')) {
    return jsonResponse({ ok: false, error: 'Remote audio host does not expose Content-Length + byte ranges' }, 422, 0);
  }

  const headRangeRes = await fetch(resolvedUrl, {
    headers: { 'User-Agent': 'SpacePipe-Worker/1.0', Range: 'bytes=0-65535' },
  });
  if (headRangeRes.status !== 200 && headRangeRes.status !== 206) {
    return jsonResponse({ ok: false, error: `Failed to read audio header (HTTP ${headRangeRes.status})` }, 502, 0);
  }
  const headBytes = new Uint8Array(await headRangeRes.arrayBuffer());
  const id3Size = parseId3v2Size(headBytes);

  let headerInfo: MpegHeaderInfo | null = null;
  if (id3Size + 16384 <= headBytes.length) {
    headerInfo = findFirstSyncOffset(headBytes, id3Size).header;
  } else {
    const postId3End = Math.min(contentLength - 1, id3Size + 32767);
    const postId3Res = await fetch(resolvedUrl, {
      headers: { 'User-Agent': 'SpacePipe-Worker/1.0', Range: `bytes=${id3Size}-${postId3End}` },
    });
    if (postId3Res.ok) {
      const postBytes = new Uint8Array(await postId3Res.arrayBuffer());
      headerInfo = findFirstSyncOffset(postBytes, 0).header;
    }
  }

  const cbrBps = headerInfo && headerInfo.bitRate >= 32000 && headerInfo.bitRate <= 320000 ? headerInfo.bitRate / 8 : null;
  const avgBps =
    Number.isFinite(episodeDurationSec) && episodeDurationSec > 60 && contentLength > id3Size
      ? (contentLength - id3Size) / episodeDurationSec
      : null;
  // Prefer the MPEG frame header CBR bitrate; only fall back to duration estimate if header parsing failed.
  const bytesPerSec = cbrBps || avgBps || 16000;

  const byteStart = Math.max(id3Size, Math.min(contentLength - 4096, id3Size + Math.floor(clipStart * bytesPerSec)));
  const byteEnd = Math.min(contentLength - 1, Math.max(byteStart + 4096, id3Size + Math.ceil(clipEnd * bytesPerSec) + 2048));
  if (byteEnd - byteStart > 4 * 1024 * 1024) {
    return jsonResponse({ ok: false, error: 'Audio slice exceeded 4 MB safety limit' }, 400, 0);
  }

  const sliceRes = await fetch(resolvedUrl, {
    headers: { 'User-Agent': 'SpacePipe-Worker/1.0', Range: `bytes=${byteStart}-${byteEnd}` },
  });
  if (sliceRes.status !== 200 && sliceRes.status !== 206) {
    return jsonResponse({ ok: false, error: `Failed to fetch MP3 byte slice (HTTP ${sliceRes.status})` }, 502, 0);
  }
  const rawSlice = new Uint8Array(await sliceRes.arrayBuffer());
  const { offset: snapOffset } = findFirstSyncOffset(rawSlice, 0);
  const alignedSlice = snapOffset > 0 && snapOffset < rawSlice.length - 1024 ? rawSlice.subarray(snapOffset) : rawSlice;
  const audioBase64 = uint8ToBase64(alignedSlice);

  const ctxBefore: ContextTurnInput[] = Array.isArray(body?.contextBefore) ? body.contextBefore.slice(-2) : [];
  const ctxAfter: ContextTurnInput[] = Array.isArray(body?.contextAfter) ? body.contextAfter.slice(0, 2) : [];
  const speakerHints: string[] = Array.isArray(body?.speakerHints)
    ? body.speakerHints
        .filter((h: unknown): h is string => typeof h === 'string' && h.trim().length > 0)
        .map((h: string) => h.trim().slice(0, 240))
        .slice(0, 12)
    : [];
  const formatCtx = (label: string, items: ContextTurnInput[]) =>
    items.length
      ? `${label}:\n` + items.map(it => `- ${String(it?.speaker || 'Speaker')}: "${String(it?.text || '').slice(0, 220)}"`).join('\n')
      : '';
  const hintsBlock = speakerHints.length
    ? `Known speakers & spelling reference:\n` + speakerHints.map(h => `- ${h}`).join('\n')
    : '';
  const contextBlock = [
    formatCtx('Context immediately BEFORE this clip', ctxBefore),
    formatCtx('Context immediately AFTER this clip', ctxAfter),
    hintsBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  const prompt = `You are an expert forensic audio transcriber and speaker diarizer analyzing a ${clipDur.toFixed(1)}-second clip (${formatHms(clipStart)} to ${formatHms(clipEnd)}) from a live Twitter Space conversation where multiple people interrupt or talk over each other.
${contextBlock ? `\n${contextBlock}\n` : ''}
Instructions:
1. Listen carefully to vocal timbre, pitch, cadence, and conversational turn-taking. Distinguish EVERY distinct speaker consistently across the entire clip as "Voice A", "Voice B", "Voice C", etc. If a voice clearly matches a speaker named in the surrounding context above, note it in "voice_profile".
2. When two or more people speak at the same time or interrupt mid-sentence, DO NOT merge them into one turn and DO NOT drop the interrupter's words. Emit a separate turn for each speaker with accurate start/end offsets (in seconds from 0.0 to ${clipDur.toFixed(1)}) and set "overlaps_previous": true when they jump in over the previous speaker.
3. Transcribe every spoken word verbatim (including slang, profanity, false starts, and quick 1-3 word interjections). Never summarize or skip content.

Return strictly valid JSON matching this schema:
{
  "speakers_detected": <integer>,
  "overlap_summary": "<brief 1-sentence note on who interrupted whom>",
  "turns": [
    {
      "speaker": "Voice A",
      "voice_profile": "<short vocal description, e.g. calm male mid-register>",
      "start_offset_sec": <float>,
      "end_offset_sec": <float>,
      "overlaps_previous": <boolean>,
      "text": "<exact verbatim words>"
    }
  ]
}`;

  const models = ['gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite'];
  let lastErr = 'Unknown Gemini error';
  for (const model of models) {
    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } },
                { text: prompt },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
      }
    );

    if (!gemRes.ok) {
      const errText = await gemRes.text();
      lastErr = `${model}: HTTP ${gemRes.status} ${errText.slice(0, 240)}`;
      if (gemRes.status === 404 || gemRes.status === 400) continue;
      return jsonResponse({ ok: false, error: lastErr }, 502, 0);
    }

    const gemData = (await gemRes.json()) as any;
    const rawText = gemData?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      lastErr = `${model}: empty Gemini response`;
      continue;
    }

    let parsed: any;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      lastErr = `${model}: invalid JSON returned by Gemini`;
      continue;
    }

    const rawTurns: any[] = Array.isArray(parsed?.turns) ? parsed.turns : [];
    const turns = rawTurns.map(t => {
      const sOff = Number(t?.start_offset_sec) || 0;
      const eOffRaw = Number(t?.end_offset_sec);
      const eOff = Number.isFinite(eOffRaw) && eOffRaw >= sOff ? eOffRaw : sOff + 1;
      const absStart = Math.round((clipStart + sOff) * 100) / 100;
      const absEnd = Math.round((clipStart + eOff) * 100) / 100;
      return {
        speaker: String(t?.speaker || 'Voice A'),
        voice_profile: String(t?.voice_profile || ''),
        start_offset_sec: sOff,
        end_offset_sec: eOff,
        abs_start_sec: absStart,
        abs_end_sec: absEnd,
        abs_start_hms: formatHms(absStart),
        abs_end_hms: formatHms(absEnd),
        overlaps_previous: Boolean(t?.overlaps_previous),
        text: String(t?.text || '').trim(),
      };
    }).filter(t => t.text.length > 0);

    return jsonResponse({
      ok: true,
      model,
      speakers_detected: Number(parsed?.speakers_detected) || 0,
      overlap_summary: String(parsed?.overlap_summary || ''),
      clip_start_sec: Math.round(clipStart * 100) / 100,
      clip_end_sec: Math.round(clipEnd * 100) / 100,
      slice_bytes: alignedSlice.length,
      turns,
    }, 200, 0);
  }

  return jsonResponse({ ok: false, error: `All Gemini models failed: ${lastErr}` }, 502, 0);
}

async function handleSyncEpisodeR2(request: Request, env: Env): Promise<Response> {
  const auth = await verifyRepoPushToken(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error || 'Unauthorized' }, auth.status, 0);
  }
  if (!env.TRANSCRIPTS_BUCKET) {
    return jsonResponse({ ok: false, error: 'TRANSCRIPTS_BUCKET R2 binding is not configured' }, 500, 0);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400, 0);
  }

  const releaseTag = String(body?.releaseTag || '').trim();
  const jsonText = typeof body?.jsonText === 'string' ? body.jsonText : '';
  if (!releaseTag || !/^[A-Za-z0-9._-]+$/.test(releaseTag)) {
    return jsonResponse({ ok: false, error: 'Invalid releaseTag' }, 400, 0);
  }
  if (!jsonText || jsonText.length > 25 * 1024 * 1024) {
    return jsonResponse({ ok: false, error: 'Missing or oversized jsonText payload' }, 400, 0);
  }

  // Validate JSON before writing so malformed text never lands in R2
  try {
    JSON.parse(jsonText);
  } catch {
    return jsonResponse({ ok: false, error: 'jsonText is not valid JSON' }, 400, 0);
  }

  const key = `transcripts/episodes/${releaseTag}.json`;
  const gzBuf = await gzipText(jsonText);
  await env.TRANSCRIPTS_BUCKET.put(key, gzBuf, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
      contentEncoding: 'gzip',
      cacheControl: 'public, max-age=300',
    },
  });

  return jsonResponse({ ok: true, key, gzipBytes: gzBuf.byteLength }, 200, 0);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'POST') {
      if (path === '/api/fix-overlap') {
        try {
          return await handleFixOverlap(request, env);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || 'Overlap fix failed' }, 500, 0);
        }
      }
      if (path === '/api/sync-episode-r2') {
        try {
          return await handleSyncEpisodeR2(request, env);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || 'R2 sync failed' }, 500, 0);
        }
      }
      return jsonResponse({ ok: false, error: 'Not found' }, 404, 0);
    }

    if (request.method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, 0);
    }

    const shards = getShards(env);

    if (path === '/' || path === '/health') {
      try {
        const statsList = await Promise.all(
          shards.map(db =>
            db
              .prepare(
                `SELECT
                   (SELECT COUNT(*) FROM episodes) AS episodes,
                   (SELECT COUNT(*) FROM transcript_blocks) AS blocks,
                   (SELECT COALESCE(SUM(segment_count), 0) FROM episodes) AS turns`
              )
              .first<{ episodes: number; blocks: number; turns: number }>()
              .catch(() => ({ episodes: 0, blocks: 0, turns: 0 }))
          )
        );
        const totals = statsList.reduce(
          (acc, s) => ({
            episodes: acc.episodes + (s?.episodes ?? 0),
            blocks: acc.blocks + (s?.blocks ?? 0),
            turns: acc.turns + (s?.turns ?? 0),
          }),
          { episodes: 0, blocks: 0, turns: 0 }
        );
        return jsonResponse({
          ok: true,
          service: 'spacepipe-search-d1',
          shards: shards.length,
          ...totals,
        }, 200, 60);
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err?.message || 'Database unavailable' }, 500, 0);
      }
    }

    if (path === '/search') {
      try {
        const rawQ = (url.searchParams.get('q') || '').trim();
        const hostParam = (url.searchParams.get('host') || '').trim().replace(/^@/, '').toLowerCase();
        const speakerParam = (url.searchParams.get('speaker') || '').trim();
        const tagParam = (url.searchParams.get('tag') || '').trim();
        const categoryParam = (url.searchParams.get('category') || '').trim().toUpperCase();
        const mentionParam = (url.searchParams.get('mention') || '').trim().toUpperCase();
        const limitRaw = Number.parseInt(url.searchParams.get('limit') || '150', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 300) : 150;

        let effectiveQuery = rawQ;
        let effectiveSpeaker = speakerParam && speakerParam !== 'ALL' ? speakerParam : '';
        const prefixMatch = effectiveQuery.match(/^(?:speaker|from):(?:"([^"]+)"|(\S+))\s*(.*)$/i);
        if (prefixMatch) {
          if (!effectiveSpeaker) {
            effectiveSpeaker = (prefixMatch[1] || prefixMatch[2] || '').trim();
          }
          effectiveQuery = (prefixMatch[3] || '').trim();
        }

        const catKeywords = categoryParam && categoryParam !== 'ALL' ? (CATEGORY_KEYWORDS[categoryParam] || []) : [];
        const mentionKeywords = mentionParam && mentionParam !== 'ALL' ? (MENTION_KEYWORDS[mentionParam] || []) : [];
        const parsedQuery = parseUserQuery(effectiveQuery);

        const hasHost = Boolean(hostParam && hostParam !== 'all');
        const hasSpeaker = Boolean(effectiveSpeaker);
        const hasTag = Boolean(tagParam && tagParam !== 'ALL');
        const hasTextQuery = Boolean(parsedQuery.phrases.length || parsedQuery.positiveTerms.length || parsedQuery.excludedTerms.length);
        const hasCat = catKeywords.length > 0;
        const hasMention = mentionKeywords.length > 0;

        if (!hasTextQuery && !hasHost && !hasSpeaker && !hasTag && !hasCat && !hasMention) {
          return jsonResponse({ ok: true, engine: 'd1-fts5', shards: shards.length, results: [] }, 200, 60);
        }

        const ftsClauses: string[] = [];
        if (parsedQuery.ftsQuery) ftsClauses.push(parsedQuery.ftsQuery);
        if (hasCat) {
          const catFts = buildKeywordsOrFts(catKeywords);
          if (catFts) ftsClauses.push(catFts);
        }
        if (hasMention) {
          const mentionFts = buildKeywordsOrFts(mentionKeywords);
          if (mentionFts) ftsClauses.push(mentionFts);
        }
        const combinedFts = ftsClauses.join(' AND ');

        const whereParts: string[] = [];
        const binds: unknown[] = [];

        if (hasTag) {
          whereParts.push('b.release_tag = ?');
          binds.push(tagParam);
        }
        if (hasHost) {
          whereParts.push('e.host_handle_lower = ?');
          binds.push(hostParam);
        }
        if (hasSpeaker) {
          whereParts.push('b.speakers_csv LIKE ?');
          binds.push(`%|${normalizeSpeaker(effectiveSpeaker)}|%`);
        }

        const perShardBlockLimit = Math.min(180, Math.max(50, Math.ceil(limit / Math.max(1, shards.length)) + 40));
        let sql: string;
        if (combinedFts) {
          const whereSql = whereParts.length ? `AND ${whereParts.join(' AND ')}` : '';
          sql = `
            SELECT
              b.release_tag,
              b.block_index,
              b.turns_json,
              e.release_id,
              e.title,
              e.host_handle,
              e.published_at,
              e.audio_url,
              bm25(blocks_fts) AS rank
            FROM blocks_fts
            JOIN transcript_blocks b ON b.id = blocks_fts.rowid
            JOIN episodes e ON e.release_tag = b.release_tag
            WHERE blocks_fts MATCH ?
            ${whereSql}
            ORDER BY rank ASC, e.published_at DESC
            LIMIT ?
          `;
          binds.unshift(combinedFts);
          binds.push(perShardBlockLimit);
        } else {
          const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
          sql = `
            SELECT
              b.release_tag,
              b.block_index,
              b.turns_json,
              e.release_id,
              e.title,
              e.host_handle,
              e.published_at,
              e.audio_url,
              0 AS rank
            FROM transcript_blocks b
            JOIN episodes e ON e.release_tag = b.release_tag
            ${whereSql}
            ORDER BY e.published_at DESC, b.block_index ASC
            LIMIT ?
          `;
          binds.push(perShardBlockLimit);
        }

        const shardResponses = await Promise.all(
          shards.map(db =>
            db
              .prepare(sql)
              .bind(...binds)
              .all<BlockRow>()
              .then(r => r.results || [])
              .catch(() => [] as BlockRow[])
          )
        );

        const blockRows = shardResponses.flat();
        if (combinedFts) {
          blockRows.sort((a, b) => (a.rank - b.rank) || b.published_at.localeCompare(a.published_at));
        } else {
          blockRows.sort((a, b) => b.published_at.localeCompare(a.published_at) || (a.block_index - b.block_index));
        }

        const hits: Array<{
          releaseId: number;
          releaseTag: string;
          episodeTitle: string;
          hostHandle: string;
          publishedAt: string;
          audioUrl: string;
          startSec: number;
          endSec: number | null;
          speaker: string;
          text: string;
          matchType: string;
        }> = [];

        for (const row of blockRows) {
          let turns: CompactTurn[];
          try {
            turns = JSON.parse(row.turns_json);
          } catch {
            continue;
          }
          if (!Array.isArray(turns)) continue;

          for (const turn of turns) {
            const [spk, startSec, endSec, text] = turn;
            const speakerStr = String(spk || 'Speaker');
            const textStr = String(text || '');
            if (!textStr) continue;

            if (hasSpeaker && !speakerMatches(speakerStr, effectiveSpeaker)) continue;

            const textLower = textStr.toLowerCase();
            const speakerLower = speakerStr.toLowerCase();

            if (hasTextQuery && !turnMatchesQuery(textLower, speakerLower, parsedQuery)) continue;

            if (hasCat && !catKeywords.some(kw => textLower.includes(kw))) continue;

            if (hasMention) {
              const isDirectArgue = row.release_tag.includes('loganSavDeaconAngelaArgue');
              const matchesMention =
                mentionKeywords.some(kw => textLower.includes(kw)) ||
                (mentionParam === 'LOGAN' && isDirectArgue && speakerLower === 'angela');
              if (!matchesMention) continue;
            }

            hits.push({
              releaseId: row.release_id || 0,
              releaseTag: row.release_tag,
              episodeTitle: row.title || row.release_tag,
              hostHandle: row.host_handle || '',
              publishedAt: row.published_at || '',
              audioUrl: row.audio_url || '',
              startSec: Number(startSec) || 0,
              endSec: endSec !== null && endSec !== undefined ? Number(endSec) : null,
              speaker: speakerStr,
              text: textStr,
              matchType: 'd1-fts5',
            });

            if (hits.length >= limit) break;
          }
          if (hits.length >= limit) break;
        }

        return jsonResponse({
          ok: true,
          engine: 'd1-fts5',
          shards: shards.length,
          blocksScanned: blockRows.length,
          results: hits,
        }, 200, 30);
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err?.message || 'Search query failed' }, 500, 0);
      }
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404, 0);
  },
};
