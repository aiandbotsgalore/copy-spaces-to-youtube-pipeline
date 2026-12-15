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
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, 0);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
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
