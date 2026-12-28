export interface RichTooltipInfo {
  title: string;
  description: string;
  how?: string;
  shortcut?: string;
}

/**
 * Plain-English catalog of SpacePipe Studio pages and common controls.
 * Used by both sidebar navigation items and the GlobalTooltipLayer auto-matcher.
 */
export const PAGE_TOOLTIPS: Record<string, RichTooltipInfo> = {
  dashboard: {
    title: 'Command Center',
    description: 'Your home dashboard showing recent episodes, pipeline health, and quick Space submission.',
    how: 'Paste a Twitter/X Space link here to archive it immediately, or click any recent episode to listen or read.',
  },
  library: {
    title: 'Episode Library',
    description: 'Browse, filter, play, and download all archived Twitter/X Space recordings.',
    how: 'Click Play on any episode to stream audio, or open its diarized transcript in one click.',
  },
  transcripts: {
    title: 'Transcripts',
    description: 'Search every spoken word across all Spaces, rename speakers, fix overlaps, and slice audio clips.',
    how: 'Click any paragraph to jump the audio player to that exact word, or use Global Search to search the whole archive.',
  },
  clips: {
    title: 'Best Clips',
    description: 'Curated highlight soundbites and viral moments extracted from recorded Spaces.',
    how: 'Preview clips instantly, filter by speaker or topic, or send clips straight into Montage Studio.',
  },
  ...(__PUBLIC_BUILD__
    ? {}
    : {
        'investigative-radar': {
          title: 'Investigative Radar',
          description: 'Cross-episode timeline and entity tracker for spotting recurring claims and contradictions.',
          how: 'Select a person or theme to trace every mention and jump straight to the underlying recording.',
        },
        logan: {
          title: 'Logan Timeline',
          description: 'Chronological feed of every time Logan is mentioned across archived Twitter/X Spaces.',
          how: 'Click any timestamped mention to open the full transcript and hear the original audio.',
        },
        'voice-profiles': {
          title: 'Voice Profiles',
          description: 'Saved voice fingerprints that help the transcriber recognize recurring speakers automatically.',
          how: 'Enroll clean voice samples here so future episodes label known speakers by name instead of "Speaker 1".',
        },
        'ai-copilot': {
          title: 'AI Copilot',
          description: 'Built-in assistant that searches your transcripts, builds outlines, and helps run pipeline tasks.',
          how: 'Ask questions in plain English—like "find every Space where X was discussed"—and click any cited clip.',
        },
      }),
  'submit-space': {
    title: 'Ingest',
    description: 'Download new Twitter/X Spaces, submit batches of URLs, or monitor the live ingest queue.',
    how: 'Paste a Space URL to download audio, publish a GitHub Release, update your RSS feed, and auto-transcribe.',
  },
  montage: {
    title: 'Montage Studio',
    description: 'Assemble multiple audio clips into a polished documentary sequence or highlight reel.',
    how: 'Add turns from Transcripts or Best Clips, reorder them on the timeline, trim edges, and export audio.',
  },
  ...(__PUBLIC_BUILD__
    ? {}
    : {
        'script-studio': {
          title: 'Script Studio',
          description: 'Draft, review, and refine documentary narration scripts linked directly to real archival audio.',
          how: 'Write or iterate on script scenes while keeping every archival quote anchored to its source timestamp.',
        },
        'vox-studio': {
          title: 'Vox Studio',
          description: 'Generate voice narration and pickup lines using neural voice synthesis (VoxCPM-2).',
          how: 'Choose a voice profile, enter narration text, audition takes, and save clean audio files.',
        },
        'avatar-studio': {
          title: 'Avatar Studio',
          description: 'Animate talking-head video clips synced to your audio recordings (LivePortrait).',
          how: 'Pair a portrait image with any sliced audio clip to render lip-synced video shorts.',
        },
      }),
  github: {
    title: 'GitHub Connection',
    description: 'Connect your GitHub Personal Access Token so the studio can save edits and run workflows.',
    how: 'Paste a token with "repo" and "workflow" access—it stays saved locally in your browser only.',
  },
  deploy: {
    title: 'Deploy to GitHub',
    description: 'Push all generated SpacePipe workflow and script files straight to your own GitHub repository.',
    how: 'Connect GitHub first, review your Configuration, then click Deploy to launch your own automated pipeline.',
  },
  config: {
    title: 'Configuration',
    description: 'Set your GitHub repository name, podcast title, author details, and transcription preferences.',
    how: 'Changes here automatically update the generated workflows, RSS podcast metadata, and archive source.',
  },
  features: {
    title: 'Feature Toggles',
    description: 'Turn automated transcription, Discord/Slack alerts, and scheduled monitoring on or off.',
    how: 'Toggle features to customize which automation jobs are included in your GitHub Actions pipeline.',
  },
  'run-history': {
    title: 'Run History',
    description: 'Watch live GitHub Actions downloads, transcriptions, and RSS updates with status logs.',
    how: 'Check here whenever you submit a Space to see progress or inspect errors if a job fails.',
  },
  'rss-preview': {
    title: 'RSS Feed Preview',
    description: 'Inspect your YouTube Podcasts-compatible RSS XML feeds before sharing or subscribing.',
    how: 'Copy the live podcast.xml URL into YouTube Studio or any podcast app to sync new episodes automatically.',
  },
};

/**
 * Fallback dictionary matched by normalized button text or aria-label so common
 * controls across panels automatically get friendly "what + how" tooltips.
 */
const CONTROL_TOOLTIP_MAP: Record<string, RichTooltipInfo> = {
  'fix overlap': {
    title: 'Fix Overlapping Speakers (Gemini Audio)',
    description: 'Untangles crosstalk blocks where multiple people talked over each other under one speaker label.',
    how: 'Slices just this clip’s audio, separates every voice with Gemini Audio, fixes misheard words, and lets you preview before replacing.',
  },
  slice: {
    title: 'Audio Slicer',
    description: 'Open a precision trimmer for this exact speaker turn.',
    how: 'Fine-tune the start and end boundaries, audition the clip, and download an MP3/WAV highlight.',
  },
  '+ reel': {
    title: 'Add to Montage Reel',
    description: 'Queue this speaker turn into your active Montage Studio reel.',
    how: 'Collect multiple turns across episodes, then open Montage Studio to sequence and export them together.',
  },
  solo: {
    title: 'Solo Turn Preview',
    description: 'Play only this single turn cleanly from start to finish.',
    how: 'Streams an instant slice of just this turn so you can verify the speaker and quote fast.',
  },
  'ask copilot': {
    title: 'Ask AI Copilot',
    description: 'Open the AI assistant with your current screen and episode context loaded.',
    how: 'Ask it to summarize the episode, locate quotes, or answer questions about what was said.',
  },
  refresh: {
    title: 'Refresh Data',
    description: 'Re-fetch the latest episodes, releases, and transcripts from GitHub and Cloudflare.',
    how: 'Click after ingesting a new Space or saving edits on another device to pull fresh updates.',
  },
  'cache audio': {
    title: 'Cache Audio Offline',
    description: 'Save this episode’s MP3 in your browser storage for instant scrubbing.',
    how: 'Makes jumping between timestamps instant even on slow connections; you can clear it anytime.',
  },
  'hover hints': {
    title: 'Hover Hints',
    description: 'Shows plain-English explanations whenever you hover over buttons, tabs, or icons.',
    how: 'Toggle this off anytime if you already know your way around SpacePipe Studio.',
  },
  'welcome & setup': {
    title: 'Welcome & Setup Guide',
    description: 'Reopen the first-time tour and 3-step setup checklist.',
    how: 'Use this anytime to explore demo shortcuts or configure your own GitHub repository.',
  },
  'quick jump': {
    title: 'Quick Jump',
    description: 'Search and jump straight to any SpacePipe Studio page, setting, or player action.',
    how: 'Click here or press Ctrl+K anywhere in the app, type a page name, and hit Enter.',
    shortcut: 'Ctrl+K',
  },
  'save to github': {
    title: 'Save Permanently',
    description: 'Saves your renamed speakers, timestamp fixes, and overlap edits permanently.',
    how: 'Updates both your GitHub Release transcript and the Cloudflare R2 CDN so every device sees the changes immediately.',
  },
  'auto-scroll on': {
    title: 'Auto-Scroll Active',
    description: 'Automatically scrolls the transcript to follow along as audio plays.',
    how: 'Click to turn OFF if you want to read ahead without the page jumping back to the current speaker.',
  },
  'auto-scroll off': {
    title: 'Auto-Scroll Paused',
    description: 'Keeps your scroll position locked while audio plays in the background.',
    how: 'Click to turn ON so the transcript follows the live audio word by word.',
  },
};

export function lookupControlTooltip(label?: string | null): RichTooltipInfo | null {
  if (!label) return null;
  const clean = label.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!clean) return null;
  if (CONTROL_TOOLTIP_MAP[clean]) return CONTROL_TOOLTIP_MAP[clean];
  // Match page labels too (e.g. "Episode Library", "Script Studio")
  for (const info of Object.values(PAGE_TOOLTIPS)) {
    if (info.title.toLowerCase() === clean) return info;
  }
  return null;
}
