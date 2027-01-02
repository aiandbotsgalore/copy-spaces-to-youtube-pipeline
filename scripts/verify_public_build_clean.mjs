#!/usr/bin/env node
/**
 * Automated Security & Privacy Gate for `dist-public/`.
 *
 * Blocks any public deployment if:
 *   1. Any personal username, email, repo name, documentary cast handle, personal R2 bucket,
 *      or personal D1 worker URL appears anywhere in `dist-public/`.
 *   2. Any excluded studio panel chunk ships in `dist-public/assets/`.
 *   3. Any file exceeds Cloudflare Pages' 25 MiB static asset limit.
 *   4. Required demo/security files (`_headers`, `podcast.xml`, `clips.xml`, demo indexes) are missing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_PUBLIC = path.join(ROOT, 'dist-public');

const MAX_CF_PAGES_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB

const FORBIDDEN_PATTERNS = [
  { label: 'Personal GitHub username', re: /aiandbotsgalore/i },
  { label: 'Personal repo name', re: /copy-spaces-to-youtube-pipeline/i },
  { label: 'Personal name / handle', re: /logan\s*black|loganblack0?|\blogan\b/i },
  { label: 'Personal timeline label / directory', re: /logan_mentions|Logan\s+Timeline/i },
  { label: 'Documentary subject name', re: /angela[\s_-]*maggard|angelamaggard3?|\bmaggard\b|\bangela\b/i },
  { label: 'Private documentary episode / quote ID', re: /logansavdeaconangelaargue|AQ-0269/i },
  { label: 'Private search topic leaks', re: /conscious\s*culprit/i },
  { label: 'Personal watched handles', re: /sweetnsavvvy|tupacabra|ufokimball|turtleoftime12|txrrxstrxxl|felonytalk|studentomystery|delorescannoned|delta_waverider|highearthorbit|nofairuse|yoimsteve/i },
  { label: 'Personal R2 bucket ID', re: /b492226ab4ed45d692e9f14794366106/i },
  { label: 'Personal Cloudflare D1 worker', re: /edge-slicer\.workers\.dev/i },
  { label: 'Documentary manuscript markers', re: /papertrail|paper_trail|masterpapertrai/i },
  { label: 'Personal speaker chips', re: /rick\s+doty|eric\s+hecker/i },
  { label: 'Private editorial charter phrase', re: /defended\s+him\s+relentlessly|her\s+own\s+standards|angela_editorial_charter/i },
  { label: 'Private montage manifest paths', re: /cue_sheet_audit_results|clips\/angela|investigative_knowledge_graph/i },
  { label: 'Private ops ledger / cost report', re: /spacepipe_full_ledger|generate_ops_ledger/i },
  { label: 'Private documentary example quotes', re: /fantasizing\s+about\s+different\s+ways\s+to\s+murder\s+me|bash\s+my\s+skull\s+in/i },
  { label: 'Private investigative category IDs or keywords', re: /HAREM_CULT|SEXUAL_AI|MILITARY_CIA|AI\s+Harem|AI\s+Deepfakes|\bharem\b|triangulat|severity\s+ratings|angelaEpisodeCount|\bdeepfake\b|\bic3\b/i },
  { label: 'Private editorial/archive UI copy', re: /Editorial\s+Charter|MANDATORY\s+EXCLUSION|Archival\s+Quote/i },
  { label: 'Private investigative UI copy', re: /investigative\s+dossier|Investigative\s+Audio\s+Montage|Open\s+Investigative\s+Radar|Investigative\s+Green|investigative-radar/i },
  { label: 'Local-only avatar workflow marker', re: /echomimic|generate_avatar_short/i },
];

const FORBIDDEN_CHUNK_NAMES = [
  /^ScriptStudio/i,
  /^VoxStudio/i,
  /^AvatarStudio/i,
  /^InvestigativeRadar/i,
  /^LoganMentionsPanel/i,
  /^VoiceProfileLibrary/i,
  /^AICopilotPanel/i,
  /^FloatingCopilotWidget/i,
  /^SiteAnalyticsPanel/i,
];

const TEXT_EXTS = new Set(['.html', '.js', '.mjs', '.cjs', '.css', '.json', '.xml', '.txt', '.svg', '.map']);

const REQUIRED_FILES = [
  'index.html',
  '_headers',
  'podcast.xml',
  'podcast_archive.xml',
  'clips.xml',
  'clips/clips_catalog.json',
  'transcripts/transcripts_summary_index.json',
];

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function main() {
  if (!fs.existsSync(DIST_PUBLIC)) {
    console.error(`[leak-scan] FAIL: ${DIST_PUBLIC} does not exist. Run npm run build:public first.`);
    process.exit(1);
  }

  const failures = [];

  for (const reqRel of REQUIRED_FILES) {
    const full = path.join(DIST_PUBLIC, reqRel);
    if (!fs.existsSync(full)) {
      failures.push(`Missing required public artifact: ${reqRel}`);
    }
  }

  const assetsDir = path.join(DIST_PUBLIC, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const file of fs.readdirSync(assetsDir)) {
      for (const badChunk of FORBIDDEN_CHUNK_NAMES) {
        if (badChunk.test(file)) {
          failures.push(`Excluded studio chunk shipped in dist-public/assets: ${file}`);
        }
      }
    }
  }

  const allFiles = walkFiles(DIST_PUBLIC);
  let scannedTextFiles = 0;

  for (const fullPath of allFiles) {
    const rel = path.relative(DIST_PUBLIC, fullPath).replace(/\\/g, '/');
    const stat = fs.statSync(fullPath);

    if (stat.size > MAX_CF_PAGES_FILE_BYTES) {
      failures.push(`File exceeds Cloudflare Pages 25 MiB limit (${(stat.size / 1048576).toFixed(2)} MiB): ${rel}`);
    }

    for (const { label, re } of FORBIDDEN_PATTERNS) {
      if (re.test(rel)) {
        failures.push(`${label} leaked in filename: ${rel}`);
      }
    }

    const ext = path.extname(fullPath).toLowerCase();
    if (TEXT_EXTS.has(ext) || path.basename(fullPath) === '_headers') {
      scannedTextFiles++;
      const text = fs.readFileSync(fullPath, 'utf-8');
      for (const { label, re } of FORBIDDEN_PATTERNS) {
        const match = text.match(re);
        if (match) {
          const idx = match.index ?? 0;
          const excerpt = text
            .slice(Math.max(0, idx - 35), Math.min(text.length, idx + match[0].length + 35))
            .replace(/\s+/g, ' ');
          failures.push(`${label} ("${match[0]}") found in ${rel}: ...${excerpt}...`);
        }
      }
    }
  }

  if (failures.length > 0) {
    console.error(`\n[leak-scan] FAILED with ${failures.length} issue(s):`);
    for (const f of failures) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }

  console.log(
    `[leak-scan] PASS: Scanned ${allFiles.length} total files (${scannedTextFiles} text/code files) in dist-public/ — 0 personal leaks, 0 excluded studio chunks, all files < 25 MiB.`
  );
}

main();
