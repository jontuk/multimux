// Explicit opt-in: indentation can be significant. Keep internal whitespace,
// blank lines and shell continuations; in particular, never turn several
// commands into a single line or append a newline that could execute one.
export function cleanText(text: string): string {
  // Plain snapshots don't have buffer cells to identify a tmux gutter.
  const lines = text.split("\n").map((line) =>
    line
      .trimEnd()
      .replace(/(?:^|[ \t])·{3,}$/, "")
      .trim(),
  );
  const start = lines.findIndex(Boolean);
  const end = lines.findLastIndex(Boolean);
  if (start < 0) return "";
  const fence = /^(`{3,}|~{3,})[^`~]*$/.exec(lines[start])?.[1];
  if (fence && lines.indexOf(fence, start + 1) === end) {
    return lines
      .slice(start + 1, end)
      .join("\n")
      .trim();
  }
  return lines.slice(start, end + 1).join("\n");
}
