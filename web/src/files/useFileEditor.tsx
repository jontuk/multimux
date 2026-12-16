import type { Text } from "@codemirror/state";
import { useState } from "react";
import { ApiError, errorText, getFileContent, isUnauthorized, saveFileContent, type FileContent } from "../api";
import { connectServer, currentServer, type Server } from "../servers";

export type Editor = {
  focus(): void;
  find(): void;
  edit(doc: Text): Text;
  reset(doc: Text): void;
  compare(original: Text | null): void;
};

// CodeMirror uses a single line separator. Preserve the original convention
// and BOM when serializing; never silently normalize a mixed-ending file.
export async function readText({ blob, etag }: FileContent) {
  const [{ Text }, bytes] = await Promise.all([import("@codemirror/state"), blob.arrayBuffer()]);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = text.match(/\r\n?|\n/)?.[0] ?? "\n";
  const lines = text.slice(bom.length).split(eol);
  const mixed = lines.some((line) => /[\r\n]/.test(line));
  const doc = Text.of(mixed ? text.slice(bom.length).split(/\r\n?|\n/) : lines);
  const format = `UTF-8${bom && " BOM"} · ${eol === "\r\n" ? "CRLF" : eol === "\r" ? "CR" : "LF"}`;
  return { doc, bom, eol, mixed, format, etag, blob };
}

export type Snapshot = Awaited<ReturnType<typeof readText>>;

async function loadConflict(server: Server, sessionId: number, path: string) {
  const latest = await getFileContent(currentServer(server), sessionId, path);
  if (!latest.etag || latest.kind === "binary" || latest.kind === "image") {
    throw new Error("The file on disk is no longer editable text.");
  }
  const disk = await readText(latest);
  if (disk.mixed) throw new Error("The file on disk now has mixed line endings.");
  return disk;
}

export function useFileEditor(server: Server, sessionId: number, path: string) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saved, setSaved] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<Text | null>(null);
  const [saving, setSaving] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const [conflict, setConflict] = useState<Snapshot | null>(null);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState("");
  // Signed out mid-edit: reloading would lose the draft, so a remote server
  // is reconnected from here. Local sign-in is a cookie any other tab renews.
  const [reconnecting, setReconnecting] = useState(false);
  const [notice, setNotice] = useState("");
  const dirty = draft !== null && saved !== null && !draft.eq(saved.doc);

  function reset(reload: boolean) {
    const source = conflict ?? saved;
    if (!editor || !source) return;
    if (reload && dirty && !window.confirm("Discard your edits and reload the version from disk?")) return;
    editor.reset(source.doc);
    setSaved(source);
    setHasSaved(false);
    setDraft(reload ? editor.edit(source.doc) : null);
    setConflict(null);
    setComparing(false);
    setError("");
  }

  function compare() {
    if (!conflict || !editor) return;
    editor.compare(comparing ? null : conflict.doc);
    setComparing(!comparing);
  }

  async function save(overwrite = false) {
    if (!saved || !draft || saving || !dirty || Boolean(conflict) !== overwrite) return;
    const etag = (conflict ?? saved).etag;
    if (!etag) return;
    if (overwrite && !window.confirm("Overwrite the changes on disk with your edits?")) return;
    if (comparing) compare();
    editor?.focus();
    setSaving(true);
    setError("");
    setReconnecting(false);
    setNotice("");
    try {
      // Keep the immutable snapshot sent with this request. Edits made while
      // the daemon is responding must remain in the editor and stay dirty.
      const text = saved.bom + draft.sliceString(0, draft.length, saved.eol);
      const next = await saveFileContent(currentServer(server), sessionId, path, etag, text);
      setSaved({ ...saved, doc: draft, blob: new Blob([text]), etag: next });
      setHasSaved(true);
      setConflict(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        // Overwrite is itself conditional on the version shown for comparison.
        // Another external write, even during review, must conflict again.
        setConflict(null);
        try {
          setConflict(await loadConflict(server, sessionId, path));
        } catch (readError) {
          setError(`File changed on disk. ${errorText(readError)}`);
        }
      } else if (isUnauthorized(err)) {
        setReconnecting(server.id !== "local");
        setError(
          server.id === "local"
            ? "Signed out. Sign in again in another tab, then save."
            : "This server needs reconnecting before you can save.",
        );
      } else {
        setError(err instanceof ApiError && err.status === 413 ? "Text files cannot exceed 4 MiB." : errorText(err));
      }
    } finally {
      setSaving(false);
    }
  }

  function reconnect() {
    connectServer(currentServer(server), () => {
      setReconnecting(false);
      setError("");
      setNotice("Reconnected. Save again.");
    });
  }

  const conflictBar = conflict && (
    <div className="file-conflict">
      <span role="alert">
        File changed on disk.{comparing && " Red: on disk. Green: your edits."}
        {conflict.format !== saved?.format && ` Disk format: ${conflict.format}.`}
      </span>
      <div className="pane-text-actions">
        <button type="button" onClick={compare} disabled={saving}>
          {comparing ? "Hide changes" : "Compare changes"}
        </button>
        <button type="button" disabled={saving} onClick={() => reset(true)}>
          Reload
        </button>
        <button type="button" disabled={saving || !dirty} onClick={() => void save(true)}>
          Overwrite
        </button>
      </div>
    </div>
  );

  return {
    saved,
    setSaved,
    setEditor,
    setDraft,
    conflictBar,
    onEdit: editor && saved?.etag && !saved.mixed ? () => setDraft(editor.edit(saved.doc)) : undefined,
    editing:
      draft && editor
        ? {
            dirty,
            saving,
            hasSaved,
            conflict: !!conflict,
            onFind: editor.find,
            onSave: () => void save(),
            onCancel: () => reset(false),
          }
        : undefined,
    feedback: error ? (
      <span className="error">
        {error}
        {reconnecting && (
          <>
            {" "}
            <button type="button" onClick={reconnect}>
              Reconnect
            </button>
          </>
        )}
      </span>
    ) : notice ? (
      notice
    ) : saved?.mixed ? (
      "Read-only: mixed line endings."
    ) : undefined,
  };
}
