import { vi } from "vitest";
import { ApiError, getFileContent, saveFileContent, statFiles } from "../api";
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

test("getFileContent pairs the body with the version of the resolved path", async () => {
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("hello", { headers: { ETag: '"one"', "X-File-Kind": "text" } }));
  const { blob, etag, kind } = await getFileContent(local, 7, "/w/a b.txt");
  expect(await blob.text()).toBe("hello");
  expect(etag).toBe('"one"');
  expect(kind).toBe("text");
  expect(String(spy.mock.calls[0][0])).toMatch(/\/api\/sessions\/7\/files\/content\?p=%2Fw%2Fa%20b\.txt$/);
});

test("getFileContent throws ApiError carrying 413", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ error: "too large", size: 9 }), { status: 413 }),
  );
  const err = await getFileContent(local, 7, "/w/big").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(413);
});

test("saveFileContent sends an authenticated conditional PUT to the tile's daemon", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 204, headers: { ETag: '"two"' } }));
  await expect(saveFileContent(local, 7, "/w/a b.txt", '"one"', "π\r\n")).resolves.toBe('"two"');
  expect(fetch).toHaveBeenCalledWith("https://box:8686/api/sessions/7/files/content?p=%2Fw%2Fa%20b.txt", {
    method: "PUT",
    credentials: "omit",
    headers: { Authorization: "Bearer tok", "Content-Type": "text/plain; charset=utf-8", "If-Match": '"one"' },
    body: "π\r\n",
  });
});
