import { afterEach, describe, expect, it, vi } from "vitest";
import type { ILink } from "@xterm/xterm";
import type { FileStat } from "../api";
import { extractFileCandidates, fileLinkProvider } from "../term/fileLinks";
import { readBlock } from "../term/links";
import { fakeTerminal } from "./helpers/fakeTerm";

type Row = [input: string, path: string, line: number | null, col: number | null, slice?: string];

describe("extractFileCandidates", () => {
  const cases: Row[] = [
    ["wrote src/config.yaml", "src/config.yaml", null, null],
    ["internal/server/files.go:42:7: undefined: x", "internal/server/files.go", 42, 7, "internal/server/files.go:42:7"],
    ["see README.md.", "README.md", null, null],
    ["saved `./out/home.png`", "./out/home.png", null, null],
    ["(~/notes/todo.txt)", "~/notes/todo.txt", null, null],
    ['"quoted/path.txt",', "quoted/path.txt", null, null],
    ["error in src/a.go:", "src/a.go", null, null],
    ["src/a.ts:12", "src/a.ts", 12, null, "src/a.ts:12"],
    ["/abs/x", "/abs/x", null, null],
    ["out/résumé.md", "out/résumé.md", null, null],
  ];
  it.each(cases)("finds %j", (input, path, line, col, slice) => {
    const got = extractFileCandidates(input);
    expect(got).toHaveLength(1);
    expect(got[0].path).toBe(path);
    expect(got[0].line).toBe(line);
    expect(got[0].col).toBe(col);
    expect(input.slice(got[0].start, got[0].end)).toBe(slice ?? path);
  });

  it.each(["version 1.2.3", "Makefile", "https://example.com/a/b.png"])("finds nothing in %j", (input) => {
    expect(extractFileCandidates(input)).toEqual([]);
  });

  it("keeps neighbouring paths as it passes consecutive URLs and embedded links", () => {
    const text = "a.png https://x.io/b.png https://x.io/c\nc/d.txt e/f.ts:4 url=https://y.io/g.ts h.txt";
    const got = extractFileCandidates(text);
    expect(got.map((c) => text.slice(c.start, c.end))).toEqual(["a.png", "c/d.txt", "e/f.ts:4", "h.txt"]);
  });

  it("finds a path wrapped across rows via readBlock", () => {
    const term = fakeTerminal(20, ["wrote src/very/long/", "path/file.ts:3"]);
    const got = extractFileCandidates(readBlock(term, 0).text);
    expect(got).toHaveLength(1);
    expect(got[0].path).toBe("src/very/long/path/file.ts");
    expect(got[0].line).toBe(3);
  });
});

describe("fileLinkProvider", () => {
  const stat: FileStat = { path: "src/a.ts", resolved: "/home/me/proj/src/a.ts", kind: "text", size: 10 };
  const term = () => fakeTerminal(40, ["see src/a.ts:3 and b.md"]);
  const provide = (lookup: Parameters<typeof fileLinkProvider>[1], onOpen = vi.fn()) =>
    new Promise<ILink[] | undefined>((resolve) => {
      fileLinkProvider(term(), lookup, onOpen).provideLinks(1, resolve);
    });
  const okLookup = async () =>
    new Map<string, FileStat | null>([
      ["src/a.ts", stat],
      ["b.md", null],
    ]);

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("links only candidates the daemon confirmed", async () => {
    const links = await provide(okLookup);
    expect(links).toHaveLength(1);
    expect(links![0].text).toBe("src/a.ts:3");
    expect(links![0].range).toEqual({ start: { x: 5, y: 1 }, end: { x: 14, y: 1 } });
  });

  it("activate opens with line", async () => {
    const onOpen = vi.fn();
    const links = await provide(okLookup, onOpen);
    links![0].activate(new MouseEvent("click"), links![0].text);
    expect(onOpen).toHaveBeenCalledWith({ ...stat, line: 3 });
  });

  it("hover shows the resolved path, leave removes it", async () => {
    const links = await provide(okLookup);
    links![0].hover!(new MouseEvent("mousemove", { clientX: 10, clientY: 20 }), links![0].text);
    const tip = document.body.querySelector(".file-link-tooltip");
    expect(tip?.textContent).toBe(stat.resolved);
    links![0].leave!(new MouseEvent("mouseleave"), links![0].text);
    expect(document.body.querySelector(".file-link-tooltip")).toBeNull();
  });

  it("activate removes the tooltip before opening", async () => {
    const onOpen = vi.fn(() => {
      expect(document.body.querySelector(".file-link-tooltip")).toBeNull();
    });
    const links = await provide(okLookup, onOpen);
    links![0].hover!(new MouseEvent("mousemove", { clientX: 10, clientY: 20 }), links![0].text);
    expect(document.body.querySelector(".file-link-tooltip")).not.toBeNull();
    links![0].activate(new MouseEvent("click"), links![0].text);
    expect(onOpen).toHaveBeenCalled();
    expect(document.body.querySelector(".file-link-tooltip")).toBeNull();
  });

  it("keeps the tooltip inside the viewport", async () => {
    const links = await provide(okLookup);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 200,
      height: 30,
      top: 0,
      left: 0,
      right: window.innerWidth + 100,
      bottom: window.innerHeight + 20,
      x: 0,
      y: 0,
      toJSON() {},
    });
    links![0].hover!(new MouseEvent("mousemove", { clientX: 900, clientY: 700 }), links![0].text);
    const tip = document.body.querySelector<HTMLElement>(".file-link-tooltip")!;
    expect(tip.style.top).toBe("662px");
    expect(tip.style.left).toBe(`${window.innerWidth - 200}px`);
    vi.restoreAllMocks();
  });

  it("dispose removes a lingering tooltip", async () => {
    const links = await provide(okLookup);
    links![0].hover!(new MouseEvent("mousemove"), links![0].text);
    links![0].dispose!();
    expect(document.body.querySelector(".file-link-tooltip")).toBeNull();
  });

  it("no links when lookup rejects", async () => {
    expect(await provide(() => Promise.reject(new Error("down")))).toBeUndefined();
  });
});
