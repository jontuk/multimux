import { vi } from "vitest";
import { ApiError, getFileBlob, statFiles } from "../api";
import type { Server } from "../servers";

const local: Server = { id: "local", origin: "https://box:8686", name: "local", token: "tok" };

afterEach(() => vi.restoreAllMocks());

test("statFiles sends every path as p and returns results in order", async () => {
  const stat = { path: "b c.md", resolved: "/w/b c.md", kind: "text", size: 3 };
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(JSON.stringify({ results: [null, stat] }), { status: 200 }));
  const signal = new AbortController().signal;
  await expect(statFiles(local, 7, ["src/a.ts", "b c.md"], { signal })).resolves.toEqual([null, stat]);
  const [url, init] = spy.mock.calls[0];
  expect(String(url)).toMatch(/\/api\/sessions\/7\/files\/stat\?p=src%2Fa\.ts&p=b%20c\.md$/);
  expect(init!.signal).toBe(signal);
});

test("getFileBlob returns the body for the resolved path", async () => {
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("hello", { status: 200 }));
  const blob = await getFileBlob(local, 7, "/w/a b.txt");
  expect(await blob.text()).toBe("hello");
  expect(String(spy.mock.calls[0][0])).toMatch(/\/api\/sessions\/7\/files\/content\?p=%2Fw%2Fa%20b\.txt$/);
});

test("getFileBlob throws ApiError carrying 413", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ error: "too large", size: 9 }), { status: 413 }),
  );
  const err = await getFileBlob(local, 7, "/w/big").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(413);
});
