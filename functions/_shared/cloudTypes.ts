/**
 * Shared TypeScript types for SpacePipe Public Cloud Pages Functions.
 * Uses minimal ambient D1/R2 interfaces so Functions compile cleanly
 * without pulling `@cloudflare/workers-types` into the root app.
 */

export interface D1Meta {
  changes?: number;
  last_row_id?: number;
  duration?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface R2HttpMetadata {
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  etag?: string;
  httpEtag?: string;
  httpMetadata?: R2HttpMetadata;
  body?: ReadableStream<Uint8Array> | null;
}

export interface R2ListedObjectsLike {
  objects: Array<{ key: string; size: number }>;
  truncated: boolean;
  cursor?: string;
}

export interface R2GetOptionsLike {
  range?: { offset?: number; length?: number; suffix?: number } | Headers;
}

export interface R2PutOptionsLike {
  httpMetadata?: R2HttpMetadata;
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string, options?: R2GetOptionsLike): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: R2PutOptionsLike
  ): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListedObjectsLike>;
}

export interface CloudEnv {
  CLOUD_DB?: D1DatabaseLike;
  CLOUD_R2?: R2BucketLike;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SESSION_SIGNING_SECRET?: string;
  INGEST_WORKER_URL?: string;
  INGEST_WORKER_SECRET?: string;
  PUBLIC_R2_ACCESS_KEY?: string;
  PUBLIC_R2_SECRET_KEY?: string;
  PUBLIC_R2_ENDPOINT?: string;
  PUBLIC_R2_BUCKET?: string;
  GLOBAL_STORAGE_SOFT_CAP_BYTES?: string;
  ALERT_DISCORD_WEBHOOK_URL?: string;
  RESEND_API_KEY?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
  CF_ROLLBACK_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_PAGES_PROJECT?: string;
  GITHUB_AUTO_HEAL_TOKEN?: string;
  GITHUB_AUTO_HEAL_REPO?: string;
  DIRECTOR_API_KEY?: string;
  INCEPTION_API_KEY?: string;
  DIRECTOR_BASE_URL?: string;
  INCEPTION_BASE_URL?: string;
  DIRECTOR_MODEL?: string;
  DIRECTOR_DAILY_USER_LIMIT?: string;
  DIRECTOR_DAILY_GLOBAL_LIMIT?: string;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  X_SERVICE_AUTH_TOKEN?: string;
  X_SERVICE_CT0?: string;
  X_SERVICE_LIST_ID?: string;
  X_SERVICE_LIST_ADD_QUERY_ID?: string;
}

export interface PagesEventContext<E = CloudEnv, P = Record<string, string>> {
  request: Request;
  env: E;
  params: P;
  waitUntil(promise: Promise<unknown>): void;
}

export type StoredAudioMime = 'audio/mp4' | 'audio/mpeg';

export interface CloudUserRow {
  id: string;
  email: string;
  email_verified: number;
  display_name: string;
  avatar_url: string;
  feed_slug: string;
  podcast_title: string;
  podcast_description: string;
  podcast_author: string;
  artwork_r2_key: string | null;
  storage_bytes_used: number;
  storage_bytes_reserved: number;
  storage_quota_bytes: number;
  status: 'active' | 'deleting';
  created_at: string;
  last_login_at: string;
}

export interface CloudSpaceRow {
  id: string;
  user_id: string;
  source_url: string | null;
  source_id: string | null;
  title: string;
  host_handle: string;
  description: string;
  recorded_at: string;
  duration_sec: number;
  status: 'queued' | 'downloading' | 'splitting' | 'transcribing' | 'ready' | 'failed' | 'deleting';
  error_message: string | null;
  internal_error?: string | null;
  live_wait_until?: string | null;
  youtube_status: 'approved' | 'unlisted';
  transcript_r2_key: string | null;
  audio_cleared_at: string | null;
  total_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface CloudSpacePartRow {
  id: string;
  space_id: string;
  part_number: number;
  label: string;
  part_token: string;
  r2_key: string;
  mime_type: StoredAudioMime;
  size_bytes: number;
  etag: string | null;
  duration_sec: number;
  start_sec: number;
  end_sec: number | null;
  is_archive_only: number;
}

export interface CloudClipRow {
  id: string;
  user_id: string;
  space_id: string | null;
  title: string;
  start_sec: number;
  end_sec: number;
  part_token: string;
  r2_key: string;
  mime_type: StoredAudioMime;
  size_bytes: number;
  audio_cleared_at: string | null;
  created_at: string;
}

export interface CloudIngestJobRow {
  id: string;
  user_id: string;
  space_id: string;
  job_type: 'url_ingest' | 'local_upload' | 'transcribe';
  status: 'queued' | 'downloading' | 'splitting' | 'ready' | 'failed';
  stage_label: string;
  progress_pct: number;
  reserved_bytes: number;
  completion_id: string | null;
  attempts: number;
  max_attempts?: number;
  next_retry_at?: string | null;
  failure_category?: string | null;
  error_message: string | null;
  internal_error?: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface CloudPendingUploadRow {
  id: string;
  user_id: string;
  r2_key: string;
  expected_size_bytes: number;
  content_type: string;
  title: string;
  description: string;
  recorded_at: string;
  duration_sec: number;
  status: 'pending' | 'completed' | 'expired';
  expires_at: string;
  created_at: string;
}

export interface CloudWatcherRow {
  id: string;
  user_id: string;
  list_id: string;
  label: string;
  filter_handles: string;
  enabled: number;
  last_checked_at: string | null;
  last_dispatched_at: string | null;
  last_error: string | null;
  spaces_queued_count: number;
  created_at: string;
}

export interface CloudSpaceSummaryRow {
  space_id: string;
  user_id: string;
  summary: string;
  suggested_title: string;
  chapters_json: string;
  model: string;
  updated_at: string;
}

export interface CloudSpaceClipSuggestionsRow {
  space_id: string;
  user_id: string;
  suggestions_json: string;
  model: string;
  updated_at: string;
}
