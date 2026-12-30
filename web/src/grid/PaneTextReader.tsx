import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { errorText, getPaneText, statFiles, type FileStat, type FileTarget } from "../api";
import FileViewer from "../files/FileViewer";
import { createStatCache } from "../files/statCache";
import type { Server } from "../servers";
import { extractFileCandidates, type FileCandidate } from "../term/fileLinks";
import { unwrapText } from "../term/unwrap";
import CopyClean from "../term/CopyClean";
import { trapTab } from "./focusTrap";

type Props = {
  server: Server;
  sessionId: number;
  title: string;
  open: boolean;
  onClose: () => void;
  trigger: HTMLElement | null;
};

export const READER_CANDIDATE_LIMIT = 256;

// Unique paths ordered by last occurrence; newest output wins the cap.
// eslint-disable-next-line react-refresh/only-export-components
export function readerCandidatePaths(candidates: FileCandidate[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = candidates.length - 1; i >= 0; i--) {
    const path = candidates[i].path;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out.slice(0, READER_CANDIDATE_LIMIT).reverse();
}

export default function PaneTextReader({ server, sessionId, title, open, onClose, trigger }: Props) {
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const [cols, setCols] = useState<number | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [requestError, setRequestError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [selection, setSelection] = useState("");
  const [stats, setStats] = useState<Map<string, FileStat>>(() => new Map());
  const [viewing, setViewing] = useState<FileTarget | null>(null);
  const [scrollGeneration, setScrollGeneration] = useState(0);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLPreElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const snapshotRef = useRef<string | null>(null);

  const invalidateRequests = useCallback((clearController = false) => {
    ++generationRef.current;
    abortRef.current?.abort();
    if (clearController) abortRef.current = null;
  }, []);

  const load = useCallback(async () => {
    const generation = ++generationRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const hadSnapshot = snapshotRef.current !== null;
    setRefreshing(hadSnapshot);
    setRequestError("");
    setCopyStatus("");
    try {
      const { text, cols } = await getPaneText(server, sessionId, { signal: controller.signal });
      if (controller.signal.aborted || generation !== generationRef.current) return;
      snapshotRef.current = text;
      setSelection("");
      setSnapshot(text);
      setCols(cols);
      setScrollGeneration((value) => value + 1);
    } catch (err) {
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setRequestError(errorText(err));
    } finally {
      if (!controller.signal.aborted && generation === generationRef.current) setRefreshing(false);
    }
  }, [server, sessionId]);

  useEffect(() => {
    if (!open) return;
    void load();
    closeRef.current?.focus();
    return () => {
      invalidateRequests(true);
      snapshotRef.current = null;
      trigger?.focus();
    };
  }, [invalidateRequests, load, open, trigger]);

  useEffect(() => {
    if (!open) return;
    function selectionChanged() {
      const content = contentRef.current;
      const selection = document.getSelection();
      // A range can cross file links, but must stay inside this snapshot.
      if (
        selection &&
        !selection.isCollapsed &&
        content?.contains(selection.anchorNode) &&
        content.contains(selection.focusNode)
      ) {
        setSelection(selection.getRangeAt(0).toString());
        setCopyStatus("");
      } else {
        setSelection("");
      }
    }
    document.addEventListener("selectionchange", selectionChanged);
    return () => document.removeEventListener("selectionchange", selectionChanged);
  }, [open]);

  const unwrapped = useMemo(() => (snapshot === null ? null : unwrapText(snapshot, cols)), [snapshot, cols]);
  const shown = showRaw ? snapshot : unwrapped;

  const lookup = useMemo(
    () => createStatCache((paths) => statFiles(server, sessionId, paths)),
    // A fresh cache for each time the reader opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [server, sessionId, open],
  );
  const candidates = useMemo(() => (shown ? extractFileCandidates(shown) : []), [shown]);

  useEffect(() => {
    if (candidates.length === 0) return;
    let stale = false;
    lookup(readerCandidatePaths(candidates)).then(
      (found) => {
        if (stale) return;
        const next = new Map<string, FileStat>();
        for (const [path, stat] of found) if (stat) next.set(path, stat);
        setStats(next);
      },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [candidates, lookup]);

  const content = useMemo(() => {
    if (!shown) return shown;
    const parts: (string | ReactElement)[] = [];
    let at = 0;
    for (const c of candidates) {
      const stat = stats.get(c.path);
      if (!stat || c.start < at) continue;
      if (c.start > at) parts.push(shown.slice(at, c.start));
      const text = shown.slice(c.start, c.end);
      parts.push(
        <a
          key={c.start}
          href="#"
          className="pane-text-file-link"
          onClick={(event) => {
            event.preventDefault();
            setViewing({ ...stat, line: c.line });
          }}
        >
          {text}
        </a>,
      );
      at = c.end;
    }
    if (at < shown.length) parts.push(shown.slice(at));
    return parts;
  }, [shown, candidates, stats]);

  useLayoutEffect(() => {
    if (scrollGeneration > 0 && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight;
    }
  }, [scrollGeneration]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") trapTab(event, dialogRef.current);
  }

  async function copyAll() {
    if (!snapshotRef.current || !shown) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(shown);
      setCopyStatus("Copied pane text.");
    } catch {
      setCopyStatus("Clipboard unavailable. Select the text and copy it manually.");
    }
  }

  function close() {
    invalidateRequests();
    snapshotRef.current = null;
    setSnapshot(null);
    setCols(null);
    setShowRaw(false);
    setSelection("");
    setRequestError("");
    setCopyStatus("");
    setStats(new Map());
    setViewing(null);
    onClose();
  }

  if (!open) return null;
  const loading = snapshot === null && requestError === "";
  const initialFailure = snapshot === null && requestError !== "";
  return (
    <>
      <div className="pane-text-backdrop">
        <div
          ref={dialogRef}
          className="pane-text-reader"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onKeyDown={onKeyDown}
        >
          <header className="pane-text-header">
            <h1 id={titleId}>Pane text for {title}</h1>
            <div className="pane-text-actions">
              <button type="button" onClick={() => void load()} disabled={refreshing}>
                Refresh
              </button>
              <button
                type="button"
                aria-pressed={showRaw}
                disabled={unwrapped === snapshot}
                title="Show line breaks exactly as captured"
                onClick={() => {
                  setShowRaw((value) => !value);
                  setSelection("");
                  setCopyStatus("");
                }}
              >
                Raw
              </button>
              <button
                type="button"
                onClick={() => void copyAll()}
                disabled={snapshot === null || snapshot.length === 0}
              >
                Copy all
              </button>
              <button ref={closeRef} type="button" onClick={close}>
                Close
              </button>
            </div>
          </header>
          <div className="pane-text-feedback pane-selection" aria-live="polite">
            {selection && <CopyClean selection={selection} />}
            {refreshing && <span>Refreshing…</span>}
            {copyStatus && <span>{copyStatus}</span>}
            {snapshot !== null && requestError && <span className="error">{requestError}</span>}
          </div>
          {loading ? (
            <div className="pane-text-loading" role="status">
              Loading pane text…
            </div>
          ) : initialFailure ? (
            <div className="pane-text-initial-error">
              <p className="error">{requestError}</p>
              <div>
                <button type="button" onClick={() => void load()}>
                  Retry
                </button>
                <button type="button" onClick={close}>
                  Close
                </button>
              </div>
            </div>
          ) : (
            <pre ref={contentRef} className="pane-text-content" data-testid="pane-text-content" tabIndex={0}>
              {content}
            </pre>
          )}
        </div>
      </div>
      {viewing && <FileViewer server={server} sessionId={sessionId} file={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}
