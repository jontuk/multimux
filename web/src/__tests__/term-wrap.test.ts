import { describe, expect, it } from "vitest";
import { isContinued, selectedText, selectionToText } from "../term/wrap";
import { fakeTerminal } from "./helpers/fakeTerm";

describe("isContinued", () => {
  it("treats a row whose last cell is filled as continued by the next row", () => {
    const term = fakeTerminal(10, ["abcdefghij", "klm"]);
    expect(isContinued(term, 0)).toBe(true);
  });

  it("does not continue a row that ends in a blank cell", () => {
    const term = fakeTerminal(10, ["abcdefgh", "klm"]);
    expect(isContinued(term, 0)).toBe(false);
  });

  it("continues a row wrapped at a space in the last cell", () => {
    const term = fakeTerminal(10, ["abcdefghi", "klm"]);
    expect(isContinued(term, 0)).toBe(true);
  });

  it("does not treat an indented next row as wrapped at a space", () => {
    const term = fakeTerminal(10, ["abcdefghi", " klm"]);
    expect(isContinued(term, 0)).toBe(false);
  });

  it("does not treat a padded table border as wrapped at a space", () => {
    const term = fakeTerminal(10, ["│ abcde │", "│ klm   │"]);
    expect(isContinued(term, 0)).toBe(false);
  });

  it("does not continue into a blank row", () => {
    const term = fakeTerminal(10, ["abcdefghij", ""]);
    expect(isContinued(term, 0)).toBe(false);
  });

  it("does not continue past the last row", () => {
    const term = fakeTerminal(10, ["abcdefghij"]);
    expect(isContinued(term, 0)).toBe(false);
  });

  it("honours a real isWrapped flag even when the row is short", () => {
    const term = fakeTerminal(10, ["abc", "def"]);
    (term.buffer.active.getLine(1) as { isWrapped: boolean }).isWrapped = true;
    expect(isContinued(term, 0)).toBe(true);
  });
});

describe("selectionToText", () => {
  it("joins a tmux-wrapped row to the next with no newline", () => {
    const term = fakeTerminal(10, ["https://ex", "ample.com"]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 9, y: 1 } });
    expect(text).toBe("https://example.com");
  });

  it("ignores a shared tmux fill margin before judging wraps, even for partial selections", () => {
    const rows = ["   kubectl get secret \\", "     -o jsonpath=... | pbcopy"].map((s) => s.padEnd(40) + "······");
    const term = fakeTerminal(46, rows);
    expect(selectionToText(term, { start: { x: 3, y: 0 }, end: { x: 16, y: 1 } })).toBe(
      "kubectl get secret \\\n     -o jsonpath",
    );
    expect(selectionToText(term, { start: { x: 0, y: 1 }, end: { x: 46, y: 1 } })).toBe(
      "     -o jsonpath=... | pbcopy",
    );
  });

  it("keeps a shell continuation at the very edge of a pane", () => {
    const term = fakeTerminal(8, ["mytool \\", "  --flag"]);
    expect(selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 8, y: 1 } })).toBe("mytool \\\n  --flag");
  });

  it("still joins genuine wraps at the shared window edge", () => {
    const term = fakeTerminal(14, ["https://ex····", "ample.com ····"]);
    expect(selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 14, y: 1 } })).toBe("https://example.com");
  });

  it("keeps an isolated run of literal middle dots", () => {
    const term = fakeTerminal(8, ["dots····", "next"]);
    expect(selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 8, y: 0 } })).toBe("dots····");
  });

  it("keeps the newline between unrelated rows", () => {
    const term = fakeTerminal(10, ["one", "two"]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 3, y: 1 } });
    expect(text).toBe("one\ntwo");
  });

  it("trims trailing blanks on rows that end the line", () => {
    const term = fakeTerminal(10, ["one", "two"]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 10, y: 1 } });
    expect(text).toBe("one\ntwo");
  });

  it("honours the selection's start and end columns", () => {
    const term = fakeTerminal(10, ["abcdefghij", "klmnop"]);
    const text = selectionToText(term, { start: { x: 2, y: 0 }, end: { x: 3, y: 1 } });
    expect(text).toBe("cdefghijklm");
  });

  it("keeps the space when a tmux wrap lands on one", () => {
    const term = fakeTerminal(10, ["abcde fgh ", "ijk"]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 3, y: 1 } });
    expect(text).toBe("abcde fgh ijk");
  });

  it("joins rows an application wrapped", () => {
    const term = fakeTerminal(60, ["⏺ They also never get marked stale. Any tick clears the ", "  resubscribed flag."]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 20, y: 1 } });
    expect(text).toBe("⏺ They also never get marked stale. Any tick clears the resubscribed flag.");
  });

  it("judges an application wrap from whole rows, not the selected part", () => {
    const term = fakeTerminal(60, ["⏺ They also never get marked stale. Any tick clears the ", "  resubscribed flag."]);
    const text = selectionToText(term, { start: { x: 49, y: 0 }, end: { x: 14, y: 1 } });
    expect(text).toBe("rs the resubscribed");
  });

  it("returns a single row unchanged", () => {
    const term = fakeTerminal(10, ["hello"]);
    const text = selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 5, y: 0 } });
    expect(text).toBe("hello");
  });
});

describe("selectedText", () => {
  it("falls back to xterm's own selection when there is no range", () => {
    const term = fakeTerminal(10, ["hello"]);
    Object.assign(term, { getSelection: () => "raw", getSelectionPosition: () => undefined });
    expect(selectedText(term)).toBe("raw");
  });

  it("rebuilds the selection from the buffer when a range exists", () => {
    const term = fakeTerminal(10, ["https://ex", "ample.com"]);
    Object.assign(term, {
      getSelection: () => "https://ex\nample.com",
      getSelectionPosition: () => ({ start: { x: 0, y: 0 }, end: { x: 9, y: 1 } }),
    });
    expect(selectedText(term)).toBe("https://example.com");
  });
});

// After a resize, xterm can hand back lines whose length still reflects the
// old width, with stale text in the cells past the current one.
describe("stale-width rows", () => {
  it("ignores columns past the terminal width", () => {
    const term = fakeTerminal(10, ["https://exSTALE", "ample.com"], 15);
    expect(selectionToText(term, { start: { x: 0, y: 0 }, end: { x: 9, y: 1 } })).toBe("https://example.com");
  });
});
