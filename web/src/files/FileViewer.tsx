import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ApiError, errorText, getFileBlob, type FileTarget } from "../api";
import { trapTab } from "../grid/focusTrap";
import type { Server } from "../servers";
import { rasterizeSvg } from "./rasterize";

type Props = { server: Server; sessionId: number; file: FileTarget; onClose: () => void };

type Body =
  | { type: "loading" }
  | { type: "error"; message: string; canDownload: boolean }
  | { type: "image"; url: string }
  | { type: "text"; lines: string[] }
  | { type: "binary" };

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || "download";
}

function isSvg(file: FileTarget): boolean {
  return file.resolved.toLowerCase().endsWith(".svg");
}

export default function FileViewer({ server, sessionId, file, onClose }: Props) {
  const [body, setBody] = useState<Body>({ type: "loading" });
  const [actualSize, setActualSize] = useState(false);
  const [status, setStatus] = useState("");
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const currentLineRef = useRef<HTMLDivElement>(null);
  const blobRef = useRef<Blob | null>(null);

  useLayoutEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";
    blobRef.current = null;
    void (async () => {
      try {
        const blob = await getFileBlob(server, sessionId, file.resolved, { signal: controller.signal });
        blobRef.current = blob;
        if (file.kind === "image") {
          const shown = isSvg(file) ? await rasterizeSvg(blob) : blob;
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(shown);
          setBody({ type: "image", url: objectUrl });
        } else if (file.kind === "text") {
          const text = new TextDecoder("utf-8").decode(await blob.arrayBuffer());
          if (controller.signal.aborted) return;
          const lines = text === "" ? [] : text.split("\n");
          if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
          setBody({ type: "text", lines });
        } else {
          setBody({ type: "binary" });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 413) {
          setBody({
            type: "error",
            message: `File is ${megabytes(file.size)} — too large to view`,
            canDownload: false,
          });
        } else if (err instanceof ApiError && err.status === 404) {
          setBody({ type: "error", message: "File no longer exists", canDownload: false });
        } else {
          setBody({ type: "error", message: errorText(err), canDownload: false });
        }
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [server, sessionId, file]);

  // Highlight only a line that exists; a stale or bogus line number marks nothing.
  const line =
    body.type === "text" && file.line !== null && file.line >= 1 && file.line <= body.lines.length ? file.line : 0;
  useLayoutEffect(() => {
    if (line > 0) currentLineRef.current?.scrollIntoView({ block: "center" });
  }, [body, line]);

  const lineEls = useMemo(
    () =>
      body.type === "text"
        ? body.lines.map((text, i) => (
            <div
              key={i}
              className="file-viewer-line"
              data-line={i + 1}
              aria-current={i + 1 === line ? "true" : undefined}
              ref={i + 1 === line ? currentLineRef : undefined}
            >
              {text}
            </div>
          ))
        : null,
    [body, line],
  );

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "Tab") trapTab(event, dialogRef.current);
  }

  async function copyPath() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(file.resolved);
      setStatus("Copied path.");
    } catch {
      setStatus("Clipboard unavailable. Select the path and copy it manually.");
    }
  }

  function download() {
    const blob = blobRef.current;
    if (!blob) return;
    // Re-typed so the browser can never treat the saved bytes as a document.
    const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = basename(file.resolved);
    a.click();
    URL.revokeObjectURL(url);
  }

  const downloadable = body.type === "error" ? body.canDownload : body.type !== "loading";
  return (
    <div className="pane-text-backdrop file-viewer-backdrop">
      <div
        ref={dialogRef}
        className="pane-text-reader file-viewer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
      >
        <header className="pane-text-header">
          <h1 id={titleId} title={file.resolved}>
            {file.resolved}
          </h1>
          <span className="file-viewer-size">{file.size.toLocaleString("en-US")} bytes</span>
          <div className="pane-text-actions">
            <button type="button" onClick={() => void copyPath()}>
              Copy path
            </button>
            <button type="button" onClick={download} disabled={!downloadable}>
              Download
            </button>
            <button ref={closeRef} type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>
        <div className="pane-text-feedback" aria-live="polite">
          {status && <span>{status}</span>}
        </div>
        {body.type === "loading" && (
          <div className="pane-text-loading" role="status">
            Loading file…
          </div>
        )}
        {body.type === "error" && (
          <div className="pane-text-loading">
            <p className="error">{body.message}</p>
          </div>
        )}
        {body.type === "binary" && (
          <div className="pane-text-loading">
            <p>Binary file, {file.size.toLocaleString("en-US")} bytes</p>
          </div>
        )}
        {body.type === "image" && (
          <div className={`file-viewer-image${actualSize ? " actual" : ""}`}>
            <button
              type="button"
              aria-pressed={actualSize}
              aria-label={actualSize ? "Fit to window" : "Show actual size"}
              onClick={() => setActualSize((v) => !v)}
            >
              <img
                src={body.url}
                alt={file.resolved}
                onError={() => setBody({ type: "error", message: "Can't display this image.", canDownload: true })}
              />
            </button>
          </div>
        )}
        {body.type === "text" &&
          (body.lines.length === 0 ? (
            <div className="pane-text-loading">
              <p>Empty file</p>
            </div>
          ) : (
            <div className="pane-text-content file-viewer-text" data-testid="file-text" tabIndex={0}>
              {lineEls}
            </div>
          ))}
      </div>
    </div>
  );
}
