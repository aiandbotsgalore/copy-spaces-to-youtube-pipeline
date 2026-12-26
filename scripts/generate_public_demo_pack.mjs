#!/usr/bin/env node
/**
 * Generates the self-contained `public-demo/` directory for the SpacePipe Studio
 * public web edition (`npm run build:public`).
 *
 * Includes:
 *   - `_headers` (COOP/COEP + security headers for Cloudflare Pages & SQLite/WebWorkers)
 *   - App icons (`app-icon.png`, `favicon.ico`)
 *   - 3 playable sample Demo Spaces (audio, speaker-labeled transcripts with word timings,
 *     summary index, 6 curated highlight clips, and valid podcast/archive/clips RSS feeds)
 *   - Zero personal data, usernames, R2 links, or documentary files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public-demo');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Generates a pleasant, non-harsh warm ambient speech-cadence tone sequence as a 16-bit PCM WAV buffer,
 * and converts it to MP3 if `ffmpeg` is available so both streaming and file downloads work seamlessly.
 */
function writeSynthesizedAudio(targetMp3Path, durationSec, baseFreqHz = 220) {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  // WAV header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  const chordRatios = [1, 1.25, 1.5, 1.875];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const phraseIdx = Math.floor(t / 4) % chordRatios.length;
    const f = baseFreqHz * chordRatios[phraseIdx];
    // Natural conversational syllable envelope with gentle pauses between turns
    const turnPos = t % 6;
    const turnGate = turnPos < 5.3 ? Math.min(1, turnPos * 4) * Math.min(1, (5.3 - turnPos) * 4) : 0.04;
    const syllableEnv = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.2 * t);
    const fadeEdge = Math.min(1, t * 3) * Math.min(1, (durationSec - t) * 3);
    const wave =
      0.55 * Math.sin(2 * Math.PI * f * t) +
      0.28 * Math.sin(2 * Math.PI * (f * 1.5) * t) +
      0.17 * Math.sin(2 * Math.PI * (f * 2) * t);
    const sample = Math.max(-1, Math.min(1, wave * 0.22 * syllableEnv * turnGate * fadeEdge));
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }

  const tmpWav = targetMp3Path.replace(/\.mp3$/i, '.tmp.wav');
  fs.writeFileSync(tmpWav, buf);

  const ff = spawnSync(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-i', tmpWav, '-codec:a', 'libmp3lame', '-b:a', '48k', '-ar', '22050', targetMp3Path],
    { stdio: 'ignore' }
  );

  if (ff.status === 0 && fs.existsSync(targetMp3Path)) {
    fs.unlinkSync(tmpWav);
    return fs.statSync(targetMp3Path).size;
  }

  // Fallback if ffmpeg is unavailable: write valid WAV bytes (playable in all HTML5 <audio> tags)
  fs.renameSync(tmpWav, targetMp3Path);
  return fs.statSync(targetMp3Path).size;
}

function buildWords(text, startSec, endSec, speaker) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const span = Math.max(0.5, endSec - startSec);
  const step = span / Math.max(1, tokens.length);
  return tokens.map((word, idx) => ({
    word,
    start: Number((startSec + idx * step).toFixed(2)),
    end: Number((startSec + (idx + 0.92) * step).toFixed(2)),
    confidence: 0.98,
    speaker,
  }));
}

const DEMO_EPISODES = [
  {
    release_id: 901001,
    release_tag: '20261214_demo_realtime_whisper_diarization',
    title: 'Real-Time Whisper v3 & Multi-Speaker Diarization at the Edge',
    published_at: '2026-12-14T19:30:00Z',
    episode_date: '2026-12-14',
    host_handle: 'mayalin_dev',
    duration_sec: 36,
    base_freq: 220,
    audio_file: '20261214_demo_realtime_whisper_diarization.mp3',
    description:
      'Open engineering Space covering low-latency speech transcription, speaker turn alignment, and word-level search indexing.',
    turns: [
      {
        start: 0.4,
        end: 7.2,
        speaker: 'Maya Lin',
        text: 'Welcome everyone to our weekly audio systems Space. Today we are unpacking how word-level timestamps make three-hour recordings instantly searchable.',
      },
      {
        start: 7.6,
        end: 15.4,
        speaker: 'Marcus Vance',
        text: 'The biggest unlock for listeners is clicking any sentence in a transcript and jumping straight to that exact second without buffering the entire file.',
      },
      {
        start: 15.9,
        end: 24.8,
        speaker: 'Elena Rostova',
        text: 'Combining Whisper large-v3 with clean speaker diarization also lets creators pull highlight clips and chapter markers automatically right after a broadcast wraps.',
      },
      {
        start: 25.2,
        end: 35.4,
        speaker: 'Maya Lin',
        text: 'And because everything exports as standard JSON and podcast RSS feeds, your archive stays portable across every podcast player and web browser.',
      },
    ],
    clips: [
      {
        id: 'demo_clip_01',
        file: 'clip_01_instant_word_level_jump.mp3',
        title: 'Why Word-Level Timestamps Change Long-Form Audio',
        category: 'Golden Quotes',
        start_seconds: 7.6,
        end_seconds: 15.4,
        speakers: ['Marcus Vance'],
        viral_score: 9.2,
        reason: 'Clear product takeaway explaining instant timestamp scrubbing on long broadcasts.',
        transcript_snippet:
          'The biggest unlock for listeners is clicking any sentence in a transcript and jumping straight to that exact second without buffering the entire file.',
      },
      {
        id: 'demo_clip_02',
        file: 'clip_02_whisper_diarization_pipeline.mp3',
        title: 'Automated Speaker Diarization & Highlight Extraction',
        category: 'Highlights',
        start_seconds: 15.9,
        end_seconds: 24.8,
        speakers: ['Elena Rostova'],
        viral_score: 8.8,
        reason: 'Concise breakdown of Whisper v3 + speaker separation for automated clips.',
        transcript_snippet:
          'Combining Whisper large-v3 with clean speaker diarization also lets creators pull highlight clips and chapter markers automatically right after a broadcast wraps.',
      },
    ],
  },
  {
    release_id: 901002,
    release_tag: '20261209_demo_independent_podcast_rss',
    title: 'Owning Your Audio Archive: Open RSS Feeds & Marathon Slicing',
    published_at: '2026-12-09T21:00:00Z',
    episode_date: '2026-12-09',
    host_handle: 'devonbrooks_fm',
    duration_sec: 34,
    base_freq: 196,
    audio_file: '20261209_demo_independent_podcast_rss.mp3',
    description:
      'Creators and podcasters discuss keeping full ownership of live audio discussions, splitting marathon recordings, and publishing clean RSS feeds.',
    turns: [
      {
        start: 0.5,
        end: 8.5,
        speaker: 'Devon Brooks',
        text: 'Live audio rooms disappear fast unless you have an automated archive pipeline turning your hosted sessions into an evergreen podcast feed.',
      },
      {
        start: 9.0,
        end: 17.6,
        speaker: 'Priya Patel',
        text: 'One detail people always forget is YouTube Podcasts enforcing a strict twelve-hour limit, so splitting marathon sessions into clean sequential parts saves hours of manual editing.',
      },
      {
        start: 18.1,
        end: 26.4,
        speaker: 'Marcus Vance',
        text: 'Keeping short highlight clips in a dedicated clips feed while full episodes stay in your main podcast XML keeps subscribers happy on every app.',
      },
      {
        start: 26.9,
        end: 33.5,
        speaker: 'Devon Brooks',
        text: 'Best of all, running the workflow inside your own repository means you control your files, your feed, and your show metadata.',
      },
    ],
    clips: [
      {
        id: 'demo_clip_03',
        file: 'clip_03_marathon_twelve_hour_slicing.mp3',
        title: 'Solving the 12-Hour Marathon Upload Limit Automatically',
        category: 'Wild Stories',
        start_seconds: 9.0,
        end_seconds: 17.6,
        speakers: ['Priya Patel'],
        viral_score: 9.0,
        reason: 'Explains why marathon live discussions must be sliced cleanly for YouTube Podcasts.',
        transcript_snippet:
          'One detail people always forget is YouTube Podcasts enforcing a strict twelve-hour limit, so splitting marathon sessions into clean sequential parts saves hours of manual editing.',
      },
      {
        id: 'demo_clip_04',
        file: 'clip_04_tri_feed_rss_architecture.mp3',
        title: 'Keeping Highlight Clips Separate From Main Podcast Feeds',
        category: 'Golden Quotes',
        start_seconds: 18.1,
        end_seconds: 26.4,
        speakers: ['Marcus Vance'],
        viral_score: 8.6,
        reason: 'Practical RSS architecture advice for separating full episodes and short clips.',
        transcript_snippet:
          'Keeping short highlight clips in a dedicated clips feed while full episodes stay in your main podcast XML keeps subscribers happy on every app.',
      },
    ],
  },
  {
    release_id: 901003,
    release_tag: '20261203_demo_browser_sqlite_audio_search',
    title: 'Zero-Server Search: Running Full-Text Transcripts in the Browser',
    published_at: '2026-12-03T18:15:00Z',
    episode_date: '2026-12-03',
    host_handle: 'elena_oss',
    duration_sec: 32,
    base_freq: 246.94,
    audio_file: '20261203_demo_browser_sqlite_audio_search.mp3',
    description:
      'Deep dive into Web Workers, streaming byte-range audio players, and fast client-side transcript search without expensive backend servers.',
    turns: [
      {
        start: 0.4,
        end: 8.1,
        speaker: 'Elena Rostova',
        text: 'When you offload transcript indexing into a background Web Worker, typing a search query across thousands of spoken lines stays locked at sixty frames per second.',
      },
      {
        start: 8.6,
        end: 16.5,
        speaker: 'Maya Lin',
        text: 'Pair that with HTTP byte-range streaming and a mobile listener on cellular data only downloads the exact ten seconds of audio they actually tapped.',
      },
      {
        start: 17.0,
        end: 24.7,
        speaker: 'Priya Patel',
        text: 'It also keeps hosting costs near zero because static JSON indexes and edge-cached audio scale to thousands of listeners without a database bill.',
      },
      {
        start: 25.1,
        end: 31.6,
        speaker: 'Elena Rostova',
        text: 'Try typing any keyword like Whisper, RSS, or Web Worker in the search bar above to test instant cross-episode matching right now.',
      },
    ],
    clips: [
      {
        id: 'demo_clip_05',
        file: 'clip_05_sixty_fps_web_worker_search.mp3',
        title: '60 FPS Cross-Episode Search With Web Workers',
        category: 'Humor & Banter',
        start_seconds: 0.4,
        end_seconds: 8.1,
        speakers: ['Elena Rostova'],
        viral_score: 8.9,
        reason: 'Explains how client-side Web Workers keep transcript search instant.',
        transcript_snippet:
          'When you offload transcript indexing into a background Web Worker, typing a search query across thousands of spoken lines stays locked at sixty frames per second.',
      },
      {
        id: 'demo_clip_06',
        file: 'clip_06_zero_database_bill_scaling.mp3',
        title: 'Scaling Audio Archives With Near-Zero Hosting Cost',
        category: 'Highlights',
        start_seconds: 17.0,
        end_seconds: 24.7,
        speakers: ['Priya Patel'],
        viral_score: 9.1,
        reason: 'Highlights why static indexes + edge storage eliminate recurring server costs.',
        transcript_snippet:
          'It also keeps hosting costs near zero because static JSON indexes and edge-cached audio scale to thousands of listeners without a database bill.',
      },
    ],
  },
];

function formatDurationHMS(sec) {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildRssXml({ title, description, author, items }) {
  const itemsXml = items
    .map(
      item => `    <item>
      <title>${escapeXml(item.title)}</title>
      <description>${escapeXml(item.description)}</description>
      <pubDate>${new Date(item.pubDate).toUTCString()}</pubDate>
      <guid isPermaLink="false">${escapeXml(item.guid)}</guid>
      <enclosure url="${escapeXml(item.audioUrl)}" length="${item.byteSize}" type="audio/mpeg" />
      <itunes:duration>${formatDurationHMS(item.durationSec)}</itunes:duration>
      <itunes:author>${escapeXml(author)}</itunes:author>
    </item>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(title)}</title>
    <description>${escapeXml(description)}</description>
    <language>en-us</language>
    <itunes:author>${escapeXml(author)}</itunes:author>
    <itunes:image href="./app-icon.png" />
${itemsXml}
  </channel>
</rss>
`;
}

function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  ensureDir(OUT);
  ensureDir(path.join(OUT, 'demo-audio'));
  ensureDir(path.join(OUT, 'transcripts', 'episodes'));
  ensureDir(path.join(OUT, 'clips'));

  // 1. Copy safe static icons
  for (const icon of ['app-icon.png', 'favicon.ico']) {
    const src = path.join(ROOT, 'public', icon);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(OUT, icon));
    }
  }

  // 2. Write Cloudflare Pages `_headers` (COOP/COEP for SQLite-WASM/Workers + security headers)
  fs.writeFileSync(
    path.join(OUT, '_headers'),
    `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
`,
    'utf-8'
  );

  const summaryIndex = [];
  const transcriptionStatus = { updated_at: new Date().toISOString(), episodes: {} };
  const clipsCatalog = [];
  const episodeRssItems = [];
  const clipRssItems = [];

  for (const ep of DEMO_EPISODES) {
    const audioDiskPath = path.join(OUT, 'demo-audio', ep.audio_file);
    const byteSize = writeSynthesizedAudio(audioDiskPath, ep.duration_sec, ep.base_freq);
    const audioRelUrl = `./demo-audio/${ep.audio_file}`;

    const segments = ep.turns.map(t => ({
      start: t.start,
      end: t.end,
      speaker: t.speaker,
      text: t.text,
      words: buildWords(t.text, t.start, t.end, t.speaker),
    }));

    const speakers = Array.from(new Set(ep.turns.map(t => t.speaker)));
    const episodePayload = {
      id: ep.release_tag,
      speech_model: 'whisper-large-v3-demo',
      language_code: 'en',
      audio_duration: ep.duration_sec,
      segments,
    };

    fs.writeFileSync(
      path.join(OUT, 'transcripts', 'episodes', `${ep.release_tag}.json`),
      JSON.stringify(episodePayload, null, 2),
      'utf-8'
    );

    const body = `${ep.description}\n\nMETADATA::DURATION::${formatDurationHMS(ep.duration_sec)}\nMETADATA::HOST::@${ep.host_handle}\nMETADATA::RECORDED_DATE::${ep.episode_date}`;

    summaryIndex.push({
      release_id: ep.release_id,
      release_tag: ep.release_tag,
      title: ep.title,
      published_at: ep.published_at,
      episode_date: ep.episode_date,
      audio_url: audioRelUrl,
      audio_size_bytes: byteSize,
      segment_count: segments.length,
      body,
      duration_sec: ep.duration_sec,
      host_handle: ep.host_handle,
      speakers,
      segments,
    });

    transcriptionStatus.episodes[ep.release_tag] = {
      status: 'completed',
      segments: segments.length,
      duration_sec: ep.duration_sec,
      updated_at: ep.published_at,
    };

    episodeRssItems.push({
      guid: ep.release_tag,
      title: ep.title,
      description: ep.description,
      pubDate: ep.published_at,
      audioUrl: audioRelUrl,
      byteSize,
      durationSec: ep.duration_sec,
    });

    for (const c of ep.clips) {
      const clipDur = Number((c.end_seconds - c.start_seconds).toFixed(1));
      const clipDiskPath = path.join(OUT, 'demo-audio', c.file);
      const clipBytes = writeSynthesizedAudio(clipDiskPath, clipDur, ep.base_freq * 1.125);
      const clipUrl = `./demo-audio/${c.file}`;

      clipsCatalog.push({
        id: c.id,
        schema_version: 2,
        release_tag: ep.release_tag,
        episode: ep.title,
        episode_date: ep.episode_date,
        title: c.title,
        category: c.category,
        start_seconds: c.start_seconds,
        end_seconds: c.end_seconds,
        duration: clipDur,
        speakers: c.speakers,
        viral_score: c.viral_score,
        reason: c.reason,
        transcript_snippet: c.transcript_snippet,
        quote: c.transcript_snippet,
        file_path: clipUrl,
        download_url: clipUrl,
        source_duration_sec: ep.duration_sec,
      });

      clipRssItems.push({
        guid: c.id,
        title: `${c.title} — ${ep.title}`,
        description: c.transcript_snippet,
        pubDate: ep.published_at,
        audioUrl: clipUrl,
        byteSize: clipBytes,
        durationSec: clipDur,
      });
    }
  }

  fs.writeFileSync(
    path.join(OUT, 'transcripts', 'transcripts_summary_index.json'),
    JSON.stringify(summaryIndex, null, 2),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(OUT, 'transcripts', 'transcription_status.json'),
    JSON.stringify(transcriptionStatus, null, 2),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(OUT, 'clips', 'clips_catalog.json'),
    JSON.stringify(clipsCatalog, null, 2),
    'utf-8'
  );

  const podcastXml = buildRssXml({
    title: 'SpacePipe Studio — Demo Spaces Feed',
    description: 'Sample archived live audio discussions demonstrating SpacePipe Studio transcripts, chapters, and podcast RSS generation.',
    author: 'SpacePipe Studio Demo',
    items: episodeRssItems,
  });
  const clipsXml = buildRssXml({
    title: 'SpacePipe Studio — Highlight Clips Feed',
    description: 'Curated short highlight moments generated from sample Demo Spaces.',
    author: 'SpacePipe Studio Demo',
    items: clipRssItems,
  });

  fs.writeFileSync(path.join(OUT, 'podcast.xml'), podcastXml, 'utf-8');
  fs.writeFileSync(path.join(OUT, 'podcast_archive.xml'), podcastXml, 'utf-8');
  fs.writeFileSync(path.join(OUT, 'clips.xml'), clipsXml, 'utf-8');

  console.log(
    `[demo-pack] Generated ${DEMO_EPISODES.length} playable demo Spaces and ${clipsCatalog.length} clips in public-demo/`
  );
}

main();
