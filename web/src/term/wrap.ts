import type { IBufferCell, IBufferLine, IBufferRange, Terminal } from "@xterm/xterm";
import { mayJoin, softBreak, type Join } from "./unwrap";

// tmux never sets xterm's isWrapped flag: it repaints every row with absolute
// cursor positioning, so a line that spilled over the right edge arrives as two
// unrelated rows. Everything that has to see the original line again — link
// detection, copying — asks here instead of trusting isWrapped.
//
// The tell is a filled last cell: tmux only writes into the final column when
// the text kept going. A wrap can also land on a space, which leaves that cell
// blank, so a row ending one short of the edge counts too when the next row
// starts hard against the left. A real line that happens to end at either
// column is indistinguishable and joins too; that is the price of the missing
// flag.

// A resize can leave stale cells past term.cols. In the other direction, a
// client wider than the shared window sees tmux's · fill right up to the
// last cell. It isn't content or evidence of a wrap. Require the same margin
// on a neighbouring row so a lone run of dots in the output survives.
function fillStart(line: IBufferLine | undefined, width: number): number {
  if (!line) return width;
  let x = width;
  while (x > 0 && line.getCell(x - 1)?.getChars() === "·") x--;
  return x;
}

export function rowWidth(term: Terminal, line: IBufferLine, y: number): number {
  const width = Math.min(line.length, term.cols);
  const end = fillStart(line, width);
  if (width - end < 3) return width;
  const buf = term.buffer.active;
  return fillStart(buf.getLine(y + 1), width) === end || (y > 0 && fillStart(buf.getLine(y - 1), width) === end)
    ? end
    : width;
}

function isFilled(cell: IBufferCell | undefined): boolean {
  if (!cell) return false;
  const chars = cell.getChars();
  // A wide char leaves an empty cell of width 0 beside it, and one that did not
  // fit leaves the last cell that way: both still count as written.
  if (chars === "") return cell.getWidth() === 0;
  return chars !== " ";
}

function readRow(term: Terminal, y: number) {
  const line = term.buffer.active.getLine(y);
  if (!line) return;
  const width = rowWidth(term, line, y);
  return {
    line,
    width,
    y,
    text(trim = true, from = 0, to = width) {
      const text = line.translateToString(trim, from, to);
      // xterm trims against the whole buffer line, including any fill.
      return trim && width < term.cols && to === width ? text.trimEnd() : text;
    },
  };
}

type Row = NonNullable<ReturnType<typeof readRow>>;

export function isContinued(term: Terminal, row: number): boolean {
  const current = readRow(term, row);
  return current !== undefined && rowBreak(term, current, false) === "wrapped";
}

// What joins a row to the next: a terminal wrap keeps the row's cells exactly,
// while an application's wrap replaces its padding and indent.
function rowBreak(term: Terminal, row: Row, allowSoft: boolean): "wrapped" | Join {
  const { line, y, width } = row;
  const next = readRow(term, y + 1);
  if (!next || !width) return "none";
  if (next.line.isWrapped) return "wrapped";
  const nextText = next.text();
  if (!nextText) return "none";
  const last = line.getCell(width - 1);
  // A shell continuation still needs its newline even at the right edge.
  if (last?.getChars() === "\\" && nextText.startsWith(" ")) return "none";
  if (isFilled(last)) return "wrapped";
  const atSpace = width > 1 && isFilled(line.getCell(width - 2)) && isFilled(next.line.getCell(0));
  if (atSpace && mayJoin(row.text(), nextText)) return "wrapped";
  return allowSoft ? softBreak(row.text(), nextText, width) : "none";
}

// Rebuilds the selected text the way xterm would, except that rows belonging to
// one line are joined instead of separated by a newline. Breaks are judged from
// whole rows, so a partial selection copies the same way as a full one.
// range.end.x is exclusive, matching Terminal.getSelectionPosition().
export function selectionToText(term: Terminal, range: IBufferRange): string {
  let out = "";
  let stripIndent = false;
  for (let y = range.start.y; y <= range.end.y; y++) {
    const row = readRow(term, y);
    if (!row) continue;
    const from = y === range.start.y ? range.start.x : 0;
    const to = y === range.end.y ? Math.min(range.end.x, row.width) : row.width;
    const sep = y < range.end.y ? rowBreak(term, row, true) : "none";
    // Only a terminal wrap keeps its padding — trimming that row would eat
    // spaces that belong inside the line.
    const text = row.text(sep !== "wrapped", from, to);
    const start = stripIndent ? text.trimStart() : text;
    // An application's wrap often leaves a space it wrote itself, which xterm
    // counts as content and does not trim.
    stripIndent = sep === "space" || sep === "glue";
    out += stripIndent ? start.trimEnd() : start;
    if (y < range.end.y && sep === "none") out += "\n";
    else if (sep === "space") out += " ";
  }
  return out;
}

// What the terminal's current selection should land on the clipboard as.
// Falls back to xterm's own serializer when there is no selection range.
export function selectedText(term: Terminal): string {
  const range = term.getSelectionPosition?.();
  return range ? selectionToText(term, range) : term.getSelection();
}
