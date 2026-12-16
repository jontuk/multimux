import { lazy, Suspense, useEffect, useState } from "react";
import { ApiError, errorText, getFileContent, type FileTarget } from "../api";
import type { Server } from "../servers";
import FileDialog from "./FileDialog";
import { rasterizeSvg } from "./rasterize";
import { readText, useFileEditor } from "./useFileEditor";

// CodeMirror and its grammars load only when a text file is first opened.
const CodeView = lazy(() => import("./CodeView"));

type Props = { server: Server; sessionId: number; file: FileTarget; onClose: () => void };

type Body =
  | { type: "loading"; blob?: never }
  | { type: "error"; message: string; blob?: Blob }
  | { type: "image"; url: string; blob: Blob }
  | { type: "text"; blob?: never }
  | { type: "binary"; blob: Blob };

function loadError(err: unknown, size: number): string {
  if (err instanceof ApiError && err.status === 413) {
    return `File is ${(size / (1024 * 1024)).toFixed(1)} MB — too large to view`;
  }
  if (err instanceof ApiError && err.status === 404) return "File no longer exists";
  return errorText(err);
}

export default function FileViewer(props: Props) {
  return <Viewer key={JSON.stringify([props.server.origin, props.sessionId, props.file.resolved])} {...props} />;
}

function Viewer(props: Props) {
  // A rerender with fresh props for the same link must not replace the base
  // version under a live draft. A different target remounts this component.
  const [{ server, sessionId, file }] = useState(props);
  const { onClose } = props;
  const { saved, setSaved, setEditor, setDraft, editing, onEdit, feedback, conflictBar } = useFileEditor(
    server,
    sessionId,
    file.resolved,
  );
  const [body, setBody] = useState<Body>({ type: "loading" });
  const [actualSize, setActualSize] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";
    void (async () => {
      let blob: Blob | undefined;
      try {
        const content = await getFileContent(server, sessionId, file.resolved, { signal: controller.signal });
        if (controller.signal.aborted) return;
        blob = content.blob;
        // The file may have changed since the link was checked.
        const kind = content.kind ?? file.kind;
        if (kind === "image") {
          const shown = file.resolved.toLowerCase().endsWith(".svg") ? await rasterizeSvg(blob) : blob;
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(shown);
          setBody({ type: "image", url: objectUrl, blob });
        } else if (kind === "text") {
          const source = await readText(content);
          if (controller.signal.aborted) return;
          setSaved(source);
          setBody({ type: "text" });
        } else {
          setBody({ type: "binary", blob });
        }
      } catch (err) {
        // A failed rasterization still leaves the fetched bytes to download.
        if (!controller.signal.aborted) setBody({ type: "error", message: loadError(err, file.size), blob });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [server, sessionId, file, setSaved]);

  const loading = (
    <div className="pane-text-loading" role="status">
      Loading file…
    </div>
  );
  return (
    <FileDialog
      path={file.resolved}
      size={saved?.blob.size ?? file.size}
      onClose={onClose}
      blob={saved?.blob ?? body.blob}
      onEdit={onEdit}
      editing={editing}
      feedback={feedback}
    >
      {body.type === "loading" && loading}
      {body.type === "text" && saved && (
        <Suspense fallback={loading}>
          {conflictBar}
          <CodeView saved={saved} line={file.line ?? 0} path={file.resolved} onReady={setEditor} onChange={setDraft} />
        </Suspense>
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
              onError={() => setBody({ type: "error", message: "Can't display this image.", blob: body.blob })}
            />
          </button>
        </div>
      )}
    </FileDialog>
  );
}
