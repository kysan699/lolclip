/** localStorage en memoire pour les tests ; `full` simule un stockage refuse. */
export const mem = new Map<string, string>();
export const disk = { full: false };
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { if (disk.full) throw new Error("QuotaExceeded"); mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
