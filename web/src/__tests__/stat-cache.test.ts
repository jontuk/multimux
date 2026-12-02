import { vi } from "vitest";
import type { FileStat } from "../api";
import { createStatCache, STAT_BATCH, STAT_TTL_MS } from "../files/statCache";

const stat = (p: string): FileStat => ({ path: p, resolved: `/w/${p}`, kind: "text", size: 1 });

test("one request for duplicate and concurrent lookups", async () => {
  const fetchStats = vi.fn(async (ps: string[]) => ps.map(stat));
  const lookup = createStatCache(fetchStats);
  const [a, b] = await Promise.all([lookup(["a", "a"]), lookup(["a"])]);
  expect(fetchStats).toHaveBeenCalledTimes(1);
  expect(fetchStats).toHaveBeenCalledWith(["a"]);
  expect(a.get("a")).toEqual(stat("a"));
  expect(b.get("a")).toEqual(stat("a"));
});

test("serves cached positive and negative results within 10 s, refetches after", async () => {
  expect(STAT_TTL_MS).toBe(10_000);
  let t = 1000;
  const fetchStats = vi.fn(async (ps: string[]) => ps.map((p) => (p === "yes" ? stat(p) : null)));
  const lookup = createStatCache(fetchStats, () => t);
  await lookup(["yes", "no"]);
  expect(fetchStats).toHaveBeenCalledTimes(1);
  t += 9_999;
  const hit = await lookup(["yes", "no"]);
  expect(fetchStats).toHaveBeenCalledTimes(1);
  expect(hit.get("yes")).toEqual(stat("yes"));
  expect(hit.get("no")).toBeNull();
  t += 2;
  await lookup(["yes", "no"]);
  expect(fetchStats).toHaveBeenCalledTimes(2);
});

test("splits 70 paths into batches of 32, 32, 6", async () => {
  expect(STAT_BATCH).toBe(32);
  const fetchStats = vi.fn(async (ps: string[]) => ps.map(stat));
  const lookup = createStatCache(fetchStats);
  const paths = Array.from({ length: 70 }, (_, i) => `f${i}`);
  const out = await lookup(paths);
  expect(fetchStats.mock.calls.map((c) => c[0].length)).toEqual([32, 32, 6]);
  expect(out.size).toBe(70);
});

test("a failed batch yields nulls and is retried next lookup", async () => {
  const fetchStats = vi.fn(async (ps: string[]) => ps.map(stat));
  fetchStats.mockRejectedValueOnce(new Error("boom"));
  const lookup = createStatCache(fetchStats);
  const first = await lookup(["a"]);
  expect(first.get("a")).toBeNull();
  const second = await lookup(["a"]);
  expect(fetchStats).toHaveBeenCalledTimes(2);
  expect(second.get("a")).toEqual(stat("a"));
});
