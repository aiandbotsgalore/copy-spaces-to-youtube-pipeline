export function yieldToMain(): Promise<void> {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof s?.yield === 'function') {
    return s.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}
