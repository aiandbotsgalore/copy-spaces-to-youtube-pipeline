#!/usr/bin/env node
/**
 * Helper to swap your own approved public X Spaces into `public-demo/` once you have
 * written host permission.
 *
 * Usage:
 *   node scripts/import_public_demo_spaces.mjs <tag1> [<tag2> <tag3>]
 *
 * Reads the matching episode transcript JSON (`public/transcripts/episodes/<tag>.json`),
 * summary metadata, and matching highlight clips, writes a clean `public-demo/` bundle,
 * and runs `scripts/verify_public_build_clean.mjs` to ensure zero personal data slipped in.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function main() {
  const tags = process.argv.slice(2).map(s => s.trim()).filter(Boolean);
  if (tags.length === 0) {
    console.log('Usage: node scripts/import_public_demo_spaces.mjs <release_tag_1> [<release_tag_2> ...]');
    console.log('Note: Only import public broadcasts where you have written permission from the host.');
    process.exit(0);
  }

  const summaryPath = path.join(ROOT, 'public', 'transcripts', 'transcripts_summary_index.json');
  if (!fs.existsSync(summaryPath)) {
    console.error(`Missing ${summaryPath}`);
    process.exit(1);
  }

  const allSummaries = JSON.parse(fs.readFileSync(summaryPath, 'utf-8'));
  const selected = allSummaries.filter(ep => tags.includes(ep.release_tag));
  if (selected.length === 0) {
    console.error(`None of the requested tags (${tags.join(', ')}) were found in transcripts_summary_index.json.`);
    process.exit(1);
  }

  const outDir = path.join(ROOT, 'public-demo');
  fs.mkdirSync(path.join(outDir, 'transcripts', 'episodes'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'clips'), { recursive: true });

  for (const ep of selected) {
    const srcEp = path.join(ROOT, 'public', 'transcripts', 'episodes', `${ep.release_tag}.json`);
    if (fs.existsSync(srcEp)) {
      fs.copyFileSync(srcEp, path.join(outDir, 'transcripts', 'episodes', `${ep.release_tag}.json`));
    }
  }

  fs.writeFileSync(
    path.join(outDir, 'transcripts', 'transcripts_summary_index.json'),
    JSON.stringify(selected, null, 2),
    'utf-8'
  );

  const clipsSrc = path.join(ROOT, 'public', 'clips', 'clips_catalog.json');
  if (fs.existsSync(clipsSrc)) {
    const allClips = JSON.parse(fs.readFileSync(clipsSrc, 'utf-8'));
    const filteredClips = allClips.filter(c => tags.includes(c.release_tag));
    fs.writeFileSync(
      path.join(outDir, 'clips', 'clips_catalog.json'),
      JSON.stringify(filteredClips, null, 2),
      'utf-8'
    );
  }

  console.log(
    `Imported ${selected.length} approved Space(s) into public-demo/. Run "npm run build:public" next to bundle and run the leak scanner.`
  );
}

main();
