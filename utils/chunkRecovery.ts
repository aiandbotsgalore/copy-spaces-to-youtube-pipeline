export const STALE_CHUNK_RELOAD_KEY = 'spacepipe_chunk_reload_at';
export const STALE_CHUNK_RELOAD_COOLDOWN_MS = 60_000;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STALE_CHUNK_PATTERNS: RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /unable to preload css/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
  /strict mime type checking is enforced for module scripts/i,
  /expected a javascript(?:-or-wasm)? module script/i,
  /mime type of ["']?text\/html["']?/i,
];

function getErrorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown };
    const name = typeof record.name === 'string' ? record.name : '';
    const message = typeof record.message === 'string' ? record.message : '';
    return `${name} ${message}`.trim();
  }
  return String(error);
}

/**
 * Returns true when an error indicates a missing/stale lazy-loaded JS or CSS chunk
 * (commonly seen while an open browser tab spans a deploy or during edge rollout).
 */
export function isStaleChunkError(error: unknown): boolean {
  const text = getErrorText(error);
  if (!text) return false;
  return STALE_CHUNK_PATTERNS.some(pattern => pattern.test(text));
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function canAttemptChunkReload(
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now(),
  cooldownMs: number = STALE_CHUNK_RELOAD_COOLDOWN_MS
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(STALE_CHUNK_RELOAD_KEY);
    if (!raw) return true;
    const lastAttempt = Number(raw);
    if (!Number.isFinite(lastAttempt) || lastAttempt <= 0) return true;
    return now - lastAttempt >= cooldownMs;
  } catch {
    return false;
  }
}

let chunkReloadInProgress = false;

/**
 * Returns true if this page execution has already triggered an automatic reload
 * for a stale chunk error (so error boundaries stay quiet while the browser unloads).
 */
export function isChunkReloadInProgress(): boolean {
  return chunkReloadInProgress;
}

export function resetChunkReloadInProgressForTest(): void {
  chunkReloadInProgress = false;
}

/**
 * Triggers at most one automatic page reload per cooldown window for stale chunk errors.
 * Fails closed when sessionStorage is unavailable so it can never cause a reload loop.
 */
export function tryReloadForStaleChunk(options?: {
  storage?: StorageLike | null;
  reload?: () => void;
  now?: number;
  cooldownMs?: number;
}): boolean {
  const storage = options?.storage !== undefined ? options.storage : getDefaultStorage();
  const now = options?.now ?? Date.now();
  const cooldownMs = options?.cooldownMs ?? STALE_CHUNK_RELOAD_COOLDOWN_MS;
  const reload =
    options?.reload ??
    (typeof window !== 'undefined' ? () => window.location.reload() : undefined);

  if (!storage || !reload) return false;
  if (!canAttemptChunkReload(storage, now, cooldownMs)) return false;

  try {
    storage.setItem(STALE_CHUNK_RELOAD_KEY, String(now));
  } catch {
    return false;
  }

  chunkReloadInProgress = true;
  try {
    reload();
  } catch {
    chunkReloadInProgress = false;
    return false;
  }
  return true;
}
