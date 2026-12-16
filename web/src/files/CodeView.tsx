import { language } from "@codemirror/language";
import { getChunks, unifiedMergeView } from "@codemirror/merge";
import { closeSearchPanel, openSearchPanel } from "@codemirror/search";
import { Compartment, EditorState, Text, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useLayoutEffect, useRef, useState } from "react";
import { comparison, editable, loadLanguage, mode, readOnly, viewerExtensions } from "./codemirror";
import type { Editor, Snapshot } from "./useFileEditor";

type Props = {
  saved: Snapshot;
  line: number;
  path: string;
  onReady: (editor: Editor) => void;
  onChange: (doc: Text) => void;
};

// The viewer hides a final line terminator. The editor must include it, so
// adding/removing it (or deleting the entire file contents) works normally.
function displayDoc(doc: Text): Text {
  return doc.lines > 1 && doc.line(doc.lines).length === 0 ? doc.slice(0, doc.length - 1) : doc;
}

function position(state: EditorState) {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  return `Ln ${line.number}, Col ${head - line.from + 1}`;
}

export default function CodeView({ saved, line, path, onReady, onChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [initial] = useState(saved.doc);
  const [cursor, setCursor] = useState("");
  const [languageName, setLanguageName] = useState("Plain text");

  useLayoutEffect(() => {
    const grammar = new Compartment();
    let state = EditorState.create({
      doc: displayDoc(initial),
      extensions: [
        viewerExtensions(line, path),
        grammar.of([]),
        EditorView.updateListener.of((update) => {
          if (update.state.readOnly) return;
          if (update.docChanged) onChange(update.state.doc);
          if (update.selectionSet || update.docChanged) setCursor(position(update.state));
        }),
      ],
    });
    const at = line > 0 && line <= state.doc.lines ? state.doc.line(line).from : -1;
    if (at >= 0) state = state.update({ selection: { anchor: at } }).state;
    const view = new EditorView({
      state,
      parent: hostRef.current!,
      scrollTo: at >= 0 ? EditorView.scrollIntoView(at, { y: "center" }) : undefined,
    });
    let live = true;
    void loadLanguage(path.slice(path.lastIndexOf("/") + 1))
      .then((support) => {
        if (!live || !support) return;
        view.dispatch({ effects: grammar.reconfigure(support) });
        setLanguageName(view.state.facet(language)?.name || "Plain text");
      })
      // A grammar that fails to load leaves the file as plain text.
      .catch(() => {});

    onReady({
      focus: () => view.focus(),
      find: () => openSearchPanel(view),
      edit(source) {
        closeSearchPanel(view);
        view.dispatch({
          effects: mode.reconfigure(editable),
          changes: source.length > view.state.doc.length ? { from: view.state.doc.length, insert: "\n" } : undefined,
          annotations: Transaction.addToHistory.of(false),
        });
        setCursor(position(view.state));
        // An empty file's editor starts hidden behind the empty-state message.
        hostRef.current!.hidden = false;
        view.focus();
        return view.state.doc;
      },
      reset(source) {
        const shown = displayDoc(source);
        closeSearchPanel(view);
        view.dispatch({
          effects: [mode.reconfigure(readOnly(line)), comparison.reconfigure([])],
          changes: { from: 0, to: view.state.doc.length, insert: shown },
          selection: { anchor: Math.min(view.state.selection.main.head, shown.length) },
        });
        setCursor("");
      },
      compare(original) {
        view.dispatch({
          effects: comparison.reconfigure(
            original
              ? unifiedMergeView({
                  original,
                  mergeControls: false,
                  diffConfig: { scanLimit: 500, timeout: 100 },
                })
              : [],
          ),
        });
        const first = getChunks(view.state)?.chunks[0];
        if (first) view.dispatch({ effects: EditorView.scrollIntoView(first.fromB, { y: "center" }) });
      },
    });
    return () => {
      live = false;
      view.destroy();
    };
  }, [initial, path, line, onReady, onChange]);

  const empty = !cursor && saved.doc.length === 0;
  return (
    <>
      {empty && (
        <div className="pane-text-loading">
          <p>Empty file</p>
        </div>
      )}
      <div ref={hostRef} className="file-viewer-text" data-testid="file-text" hidden={empty} />
      {cursor && (
        <footer className="file-editor-footer">
          <span>{languageName}</span>
          <span>{cursor}</span>
          <span>{saved.format}</span>
        </footer>
      )}
    </>
  );
}
