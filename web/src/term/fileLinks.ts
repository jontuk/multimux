import { urlSpans } from "./links";

export type FileCandidate = { start: number; end: number; path: string; line: number | null; col: number | null };

// Whitespace-delimited token; enclosing punctuation is trimmed off afterwards.
const token = /\S+/gu;
const leading = /^["'`([{<]+/u;
const trailing = /["'`)\]}>.,;:]+$/u;
const suffix = /:(\d+)(?::(\d+))?$/u;
// name.ext with no slash: ext is 1-10 letters/digits and must contain a letter,
// which keeps version numbers like 1.2.3 out.
const bareName = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.([\p{L}\p{N}]{1,10})$/u;

function isPath(path: string): boolean {
  if (path.includes("/")) return /[^/]/u.test(path);
  const m = bareName.exec(path);
  return !!m && /\p{L}/u.test(m[1]);
}

export function extractFileCandidates(text: string): FileCandidate[] {
  const urls = urlSpans(text);
  const out: FileCandidate[] = [];
  for (const m of text.matchAll(token)) {
    const raw = m[0];
    const lead = leading.exec(raw)?.[0].length ?? 0;
    let body = raw.slice(lead);
    body = body.replace(trailing, "");
    let line: number | null = null;
    let col: number | null = null;
    let path = body;
    const s = suffix.exec(body);
    if (s) {
      path = body.slice(0, s.index);
      line = Number(s[1]);
      col = s[2] === undefined ? null : Number(s[2]);
    }
    if (!isPath(path)) continue;
    const start = m.index + lead;
    const end = start + body.length;
    if (urls.some(([from, to]) => start < to && end > from)) continue;
    out.push({ start, end, path, line, col });
  }
  return out;
}
