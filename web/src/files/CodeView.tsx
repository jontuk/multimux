import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useLayoutEffect, useRef } from "react";
import { loadLanguage, viewerExtensions } from "./codemirror";

type Props = {
  text: string;
  /** File name, for picking the language. */
  name: string;
  /** Line to mark and centre (1-based); 0 for none. */
  line: number;
  label: string;
};

/**
 * Read-only CodeMirror view of a text file. Loaded lazily, so CodeMirror stays
 * out of the main bundle; each language's grammar is a chunk of its own too.
 */
export default function CodeView({ text, name, line, label }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const language = new Compartment();
    let state = EditorState.create({ doc: text, extensions: [viewerExtensions(line, label), language.of([])] });
    // The caret starts on the marked line, so keyboard scrolling starts there.
    const at = line > 0 ? state.doc.line(line).from : -1;
    if (at >= 0) state = state.update({ selection: { anchor: at } }).state;
    const view = new EditorView({
      state,
      parent: hostRef.current!,
      scrollTo: at >= 0 ? EditorView.scrollIntoView(at, { y: "center" }) : undefined,
    });
    let live = true;
    void loadLanguage(name)
      .then((support) => {
        if (live && support) view.dispatch({ effects: language.reconfigure(support) });
      })
      // A grammar that fails to load leaves the file as plain text.
      .catch(() => {});
    return () => {
      live = false;
      view.destroy();
    };
  }, [text, name, line, label]);

  return <div ref={hostRef} className="file-viewer-text" data-testid="file-text" />;
}
