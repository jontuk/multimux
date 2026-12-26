import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import type { FileTarget } from "../api";
import type { StatLookup } from "../files/statCache";
import { readBlock, urlSpans } from "./links";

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
  let urlIndex = 0;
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
    // Tokens and URL spans are both ordered. Walk the spans once, even
    // when the Text view passes in a full scrollback of HTTP logs.
    while (urlIndex < urls.length && urls[urlIndex][1] <= start) urlIndex++;
    if (urlIndex < urls.length && urls[urlIndex][0] < end) continue;
    out.push({ start, end, path, line, col });
  }
  return out;
}

// Underlines the candidates the daemon confirms exist. y is 1-based, as xterm
// hands it to a link provider. dispose() drops a tooltip left on screen when
// the terminal goes away mid-hover.
export function fileLinkProvider(
  term: Terminal,
  lookup: StatLookup,
  onOpen: (target: FileTarget) => void,
): ILinkProvider & { dispose(): void } {
  let tooltip: HTMLDivElement | null = null;
  const hideTooltip = () => {
    tooltip?.remove();
    tooltip = null;
  };
  const showTooltip = (event: MouseEvent, resolved: string) => {
    hideTooltip();
    const tip = document.createElement("div");
    tip.className = "file-link-tooltip";
    tip.textContent = resolved;
    tip.style.left = `${event.clientX + 12}px`;
    tip.style.top = `${event.clientY + 16}px`;
    document.body.appendChild(tip);
    // Keep it on screen: flip above the pointer near the bottom, clamp at the right.
    const rect = tip.getBoundingClientRect();
    if (rect.bottom > window.innerHeight) {
      tip.style.top = `${Math.max(0, event.clientY - 8 - rect.height)}px`;
    }
    if (rect.right > window.innerWidth) {
      tip.style.left = `${Math.max(0, window.innerWidth - rect.width)}px`;
    }
    tooltip = tip;
  };

  return {
    provideLinks(y, callback) {
      const { text, map } = readBlock(term, y - 1);
      const candidates = extractFileCandidates(text);
      if (candidates.length === 0) {
        callback(undefined);
        return;
      }
      lookup([...new Set(candidates.map((c) => c.path))]).then(
        (stats) => {
          const links: ILink[] = [];
          for (const c of candidates) {
            const stat = stats.get(c.path);
            const start = map[c.start];
            const end = map[c.end - 1];
            if (!stat || !start || !end) continue;
            links.push({
              text: text.slice(c.start, c.end),
              range: {
                start: { x: start.x + 1, y: start.y + 1 },
                end: { x: end.x + 1, y: end.y + 1 },
              },
              // The viewer covers the terminal, so xterm never sends leave.
              activate: () => {
                hideTooltip();
                onOpen({ ...stat, line: c.line });
              },
              hover: (event) => showTooltip(event, stat.resolved),
              leave: hideTooltip,
              dispose: hideTooltip,
            });
          }
          callback(links.length > 0 ? links : undefined);
        },
        () => callback(undefined),
      );
    },
    dispose: hideTooltip,
  };
}
