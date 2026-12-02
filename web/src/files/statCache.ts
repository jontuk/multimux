import type { FileStat } from "../api";

export const STAT_BATCH = 32;
export const STAT_TTL_MS = 10_000;

export type StatLookup = (paths: string[]) => Promise<Map<string, FileStat | null>>;

type Entry = { value: FileStat | null; at: number };

// Batching, de-duplicating cache in front of statFiles. Positive and negative
// results live STAT_TTL_MS; failures are never cached.
export function createStatCache(
  fetchStats: (paths: string[]) => Promise<(FileStat | null)[]>,
  now: () => number = Date.now,
): StatLookup {
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<FileStat | null>>();

  return async (paths) => {
    const out = new Map<string, FileStat | null>();
    const waits: Promise<void>[] = [];
    const fresh: string[] = [];

    for (const p of new Set(paths)) {
      const hit = cache.get(p);
      if (hit && now() - hit.at <= STAT_TTL_MS) {
        out.set(p, hit.value);
        continue;
      }
      const pending = inflight.get(p);
      if (pending) {
        waits.push(pending.then((v) => void out.set(p, v)));
      } else {
        fresh.push(p);
      }
    }

    for (let i = 0; i < fresh.length; i += STAT_BATCH) {
      const chunk = fresh.slice(i, i + STAT_BATCH);
      const request = fetchStats(chunk).then(
        (results) => {
          // A malformed body counts as a failure: nothing cached, retried next time.
          if (!Array.isArray(results)) return null;
          const at = now();
          chunk.forEach((p, j) => cache.set(p, { value: results[j] ?? null, at }));
          return results;
        },
        // A failed chunk maps to null and caches nothing, so the next lookup retries.
        () => null,
      );
      chunk.forEach((p, j) => {
        const one = request.then((results) => results?.[j] ?? null);
        inflight.set(p, one);
        void one.finally(() => {
          if (inflight.get(p) === one) inflight.delete(p);
        });
        waits.push(one.then((v) => void out.set(p, v)));
      });
    }

    await Promise.all(waits);
    return out;
  };
}
