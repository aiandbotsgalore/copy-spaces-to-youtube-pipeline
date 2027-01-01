export interface PipelineFile {
  path: string;
  name: string;
  language: 'yaml' | 'bash' | 'text' | 'markdown' | 'json' | 'javascript';
  content: (config: EnhancedConfig) => string;
  description: string;
}

export interface PipelineConfig {
  repoName: string;
  ownerName: string;
  podcastTitle: string;
  podcastDescription: string;
  authorName: string;
  email: string;
  imageUrl: string;
  githubToken: string;
  artworkDataUrl: string;
  platforms: string[];
  batchUrls: string[];
  enableTranscription: boolean;
  enableSlackWebhook: boolean;
  slackWebhookUrl: string;
  enableDiscordWebhook: boolean;
  discordWebhookUrl: string;
  enableScheduledMonitoring: boolean;
  scheduledCron: string;
  enableAutoWatch?: boolean;
  autoWatchCron?: string;
  publicListId?: string;
  branchName?: string;
  // Pipeline Settings (all optional; defaults live in DEFAULT_CONFIG)
  clipMinScore?: number;
  clipMaxLengthSec?: number;
  autoSuggestClips?: boolean;
  watchedHosts?: string[];
  ingestConcurrency?: number;
  audioFormat?: 'mp3' | 'm4a' | 'opus';
  strictMode?: boolean;
  transcriptionModel?: string;
  transcriptionLanguage?: string;
  keepRawRecordings?: boolean;
  cacheRetentionDays?: number; // 0 = keep forever
}

export type EnhancedConfig = PipelineConfig;

export interface ConfigProfile {
  id: string;
  name: string;
  config: EnhancedConfig;
  updatedAt: number;
}

export interface GitHubUser {
  login: string;
  name: string;
  avatar_url: string;
}

export interface WorkflowRun {
  id: number;
  name: string;
  display_title?: string;
  event?: string;
  head_branch?: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  path: string;
  head_commit: { message: string } | null;
  progress_pct?: number;
  stage_label?: string;
  space_id?: string;
  job_type?: string;
  failure_category?: string | null;
  next_retry_at?: string | null;
  live_wait_until?: string | null;
  error_message?: string | null;
  can_retry?: boolean;
  attempts?: number;
  max_attempts?: number;
}

export interface ReleaseAsset {
  id: number;
  name: string;
  url?: string;
  browser_download_url: string;
  size: number;
  content_type: string;
}

export interface Release {
  id: number;
  tag_name: string;
  name: string;
  body: string | null;
  published_at: string;
  created_at?: string;
  html_url: string;
  assets: ReleaseAsset[];
  draft: boolean;
  prerelease: boolean;
  episode_date?: string;
}

export interface EpisodePart {
  partNumber: number;
  label: string;
  mp3Asset: ReleaseAsset | null;
  transcriptAsset: ReleaseAsset | null;
  isCombinedTranscript?: boolean;
  partStartSec?: number;
  partEndSec?: number | null;
  durationSec?: number;
}

export interface DeployStep {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'error';
  message?: string;
}

export interface VoiceSample {
  id: string;
  audio_url: string;
  url?: string;
  source?: 'episode' | 'upload' | 'link' | 'legacy';
  label?: string;
  release_id?: number;
  release_tag?: string;
  start_sec?: number;
  end_sec?: number;
  created_at?: string;
  verified?: boolean;
}

export interface VoiceProfile {
  name: string;
  role?: string;
  sample_count?: number;
  embedding?: number[];
  last_updated?: string;
  avatar_emoji?: string;
  avatar_url?: string;
  color?: string;
  notes?: string;
  sample_audio_url?: string;
  samples?: VoiceSample[];
  identity_verified?: boolean;
  embedding_model?: string;
  suggestions_paused?: boolean;
  enrolled_sample_id?: string;
  traits?: string[];
  aliases?: string[];
}

export interface DeadLetterJob {
  id: string;
  workflow: string;
  runId?: number;
  speakerName?: string;
  audioUrl?: string;
  failedAt: number;
  attempts: number;
  rootCause: string;
  logUrl?: string;
  diagnosticDetails?: string;
  status: 'quarantined' | 'retrying' | 'resolved';
}

export interface WorkflowDiagnostic {
  runId: number;
  workflowName: string;
  status: 'running' | 'healed' | 'quarantined' | 'failed' | 'success';
  healAttempts?: number;
  healedAt?: number;
  reason?: string;
  logUrl?: string;
}

export interface VoiceProfilesCatalog {
  version: string;
  updated_at: string;
  embedding_model: string;
  embedding_dim: number;
  profiles: Record<string, VoiceProfile>;
  removed_profiles?: Record<string, string>;
  dlq?: DeadLetterJob[];
}

/**
 * Universal Clip Definitions
 * Unifies the divergent interfaces across clips_catalog.json, release manifests,
 * cue sheets, TranscriptPanel, and MontageStudio.
 */

export interface CanonicalClip {
  id?: string;
  schema_version?: number;
  release_tag?: string;
  episode_date?: string;
  part_index?: number;
  part_offset_sec?: number;
  pre_roll_seconds?: number;
  clip_start_seconds?: number;
  clip_end_seconds?: number;
  source_release_url?: string;
  needs_regeneration?: boolean;
  title: string;
  category: string;
  start_seconds: number;
  end_seconds: number;
  duration?: number;
  speakers: string[];
  viral_score: number;
  reason?: string;
  transcript_snippet: string;
  quote?: string;
  episode?: string;
  file_path?: string;
  download_url?: string;
  url?: string;
  junk_suspect?: boolean;
  junk_score?: number;
  junk_reason?: string;
  source_duration_sec?: number;
}

export interface ManifestClip {
  id: string;
  filename: string;
  title: string;
  quote: string;
  space_tag?: string;
  space_title?: string;
  timestamp?: string;
  size_bytes?: number;
  format?: string;
  url?: string;
  speaker?: string;
  quote_id?: string;
  category?: string;
  duration?: number;
}

export type ExtractedClip = ManifestClip;
export type RawCatalogClip = CanonicalClip;
export type RawManifestClip = ManifestClip;

