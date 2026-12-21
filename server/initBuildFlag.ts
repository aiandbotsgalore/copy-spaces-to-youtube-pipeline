(globalThis as Record<string, unknown>).__PUBLIC_BUILD__ =
  process.env.VITE_PUBLIC_BUILD === '1';
export {};
