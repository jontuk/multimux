import { describe, expect, it } from "vitest";
import { extractFileCandidates } from "../term/fileLinks";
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

  it("skips URLs but keeps neighbouring paths", () => {
    const got = extractFileCandidates("a.png https://x.io/b.png c/d.txt");
    expect(got.map((c) => c.path)).toEqual(["a.png", "c/d.txt"]);
  });

  it("finds a path wrapped across rows via readBlock", () => {
    const term = fakeTerminal(20, ["wrote src/very/long/", "path/file.ts:3"]);
    const got = extractFileCandidates(readBlock(term, 0).text);
    expect(got).toHaveLength(1);
    expect(got[0].path).toBe("src/very/long/path/file.ts");
    expect(got[0].line).toBe(3);
  });
});
