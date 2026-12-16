import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { trapTab } from "../grid/focusTrap";

type Editing = {
  dirty: boolean;
  saving: boolean;
  hasSaved: boolean;
  conflict: boolean;
  onFind: () => void;
  onSave: () => void;
  onCancel: () => void;
};

function editStatus(editing: Editing) {
  if (editing.saving) return "Saving…";
  if (editing.dirty) return "● Unsaved changes";
  return editing.hasSaved && !editing.conflict ? "Saved" : "Editing";
}

type Props = {
  path: string;
  size: number;
  blob?: Blob;
  onClose: () => void;
  onEdit?: () => void;
  editing?: Editing;
  feedback?: ReactNode;
  children: ReactNode;
};

export default function FileDialog({ path, size, blob, onClose, onEdit, editing, feedback, children }: Props) {
  const [status, setStatus] = useState("");
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const slash = path.lastIndexOf("/") + 1;
  const unsaved = editing?.dirty || editing?.saving;

  useLayoutEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  function leave(close: boolean) {
    if (editing?.saving || (editing?.dirty && !window.confirm("Discard unsaved changes?"))) return;
    if (close || !editing) onClose();
    else {
      editing.onCancel();
      closeRef.current?.focus();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    // Let CodeMirror dismiss its own search panel first.
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      leave(false);
    } else if (editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!event.repeat) editing.onSave();
    } else if (event.key === "Tab") trapTab(event, dialogRef.current);
  }

  async function copyPath() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(path);
      setStatus("Copied path.");
    } catch {
      setStatus("Clipboard unavailable. Select the path and copy it manually.");
    }
  }

  function download() {
    if (!blob) return;
    // Re-typed so the browser can never treat the saved bytes as a document.
    const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = path.slice(slash) || "download";
    a.click();
    URL.revokeObjectURL(url);
  }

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
          <h1 id={titleId} title={path}>
            <span className="file-viewer-dir">{path.slice(0, slash)}</span>
            <span className="file-viewer-base">{path.slice(slash)}</span>
          </h1>
          {editing ? (
            <span className="file-editor-status" role="status">
              {editStatus(editing)}
            </span>
          ) : (
            <span className="file-viewer-size">
              {size.toLocaleString("en-US")} {size === 1 ? "byte" : "bytes"}
            </span>
          )}
          <div className="pane-text-actions">
            {editing ? (
              <>
                <button type="button" onClick={editing.onFind} title="Find and replace (Ctrl/Cmd+F)">
                  Find
                </button>
                <button type="button" onClick={() => leave(false)} disabled={editing.saving}>
                  {editing.dirty ? "Cancel" : "Done"}
                </button>
                <button
                  type="button"
                  className="file-editor-save"
                  onClick={editing.onSave}
                  disabled={!editing.dirty || editing.saving || editing.conflict}
                  title="Save (Ctrl/Cmd+S)"
                >
                  Save
                </button>
              </>
            ) : (
              <>
                {onEdit && (
                  <button
                    type="button"
                    onClick={() => {
                      setStatus("");
                      onEdit();
                    }}
                  >
                    Edit
                  </button>
                )}
                <button type="button" onClick={() => void copyPath()}>
                  Copy path
                </button>
                <button type="button" onClick={download} disabled={!blob}>
                  Download
                </button>
              </>
            )}
            <button ref={closeRef} type="button" onClick={() => leave(true)} disabled={editing?.saving}>
              Close
            </button>
          </div>
        </header>
        <div className="pane-text-feedback" aria-live="polite">
          {feedback ?? status}
        </div>
        {children}
      </div>
    </div>
  );
}
