import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  LanguageDescription,
  syntaxHighlighting,
  type LanguageSupport,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

// Ayu-dark-like colours; the app accent (#ffb454) is Ayu's function colour.
const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.moduleKeyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword], color: "#ff8f40" },
  { tag: [t.string, t.special(t.string), t.character], color: "#aad94c" },
  { tag: [t.regexp, t.escape], color: "#95e6cb" },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name), t.standard(t.name)], color: "#d2a6ff" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "#ffb454" },
  { tag: [t.typeName, t.className, t.namespace], color: "#59c2ff" },
  { tag: [t.tagName, t.angleBracket], color: "#39bae6" },
  { tag: [t.attributeName], color: "#ffb454" },
  { tag: [t.propertyName], color: "#f07178" },
  { tag: [t.operator, t.derefOperator], color: "#f29668" },
  { tag: [t.comment, t.meta], color: "#6c7480", fontStyle: "italic" },
  { tag: t.heading, color: "#ffb454", fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: "#39bae6", textDecoration: "underline" },
  { tag: [t.inserted], color: "#aad94c" },
  { tag: [t.deleted], color: "#f26d78" },
  { tag: t.invalid, color: "#ff6369" },
]);

const theme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--ink)", fontSize: "0.85rem" },
    "&.cm-focused": { outline: "none" },
    // A whole-pixel line height: past ~7M px of document CodeMirror scales
    // positions, and a fractional height then drifts the gutter off its lines.
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "20px" },
    ".cm-content": { padding: "0.75rem 0" },
    ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--muted)", border: "none" },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 1.5ch 0 1rem" },
    ".cm-line": { padding: "0 1rem 0 0" },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "rgb(255 180 84 / 28%) !important",
    },
    ".cm-selectionMatch": { backgroundColor: "rgb(255 255 255 / 10%)" },
    ".cm-searchMatch": { backgroundColor: "rgb(255 180 84 / 25%)", outline: "1px solid rgb(255 180 84 / 50%)" },
    ".cm-searchMatch-selected": { backgroundColor: "rgb(255 180 84 / 55%)" },
    ".file-viewer-current, .cm-activeLine": { backgroundColor: "rgb(255 210 80 / 18%)" },
    ".cm-matchingBracket": { outline: "1px solid var(--accent)" },
    ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--ink)" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
    ".cm-panel.cm-search": { fontFamily: "var(--mono)", padding: "0.4rem 0.8rem" },
    ".cm-panel.cm-search input, .cm-panel.cm-search button": {
      border: "1px solid var(--border)",
      borderRadius: "4px",
      backgroundColor: "var(--bg)",
      backgroundImage: "none",
      color: "var(--ink)",
      font: "0.8rem var(--mono)",
    },
    ".cm-panel.cm-search label": { fontSize: "0.8rem" },
  },
  { dark: true },
);

/** The marked line (1-based), as a line decoration; 0 marks nothing. */
function currentLine(state: EditorState, line: number): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (line >= 1 && line <= state.doc.lines) {
    const deco = Decoration.line({
      class: "file-viewer-current",
      attributes: { "aria-current": "true", "data-line": String(line) },
    });
    builder.add(state.doc.line(line).from, state.doc.line(line).from, deco);
  }
  return builder.finish();
}

// Reconfigure the existing editor rather than rebuilding its DOM, syntax
// tree, selection and scroll position on Edit or when comparing changes.
export const mode = new Compartment();
export const comparison = new Compartment();

export function readOnly(line: number): Extension {
  return [
    EditorState.readOnly.of(true),
    // Keep keyboard navigation and search, but don't raise the phone keyboard.
    EditorView.contentAttributes.of({ inputmode: "none" }),
    EditorView.decorations.of((view) => currentLine(view.state, line)),
  ];
}

export const editable: Extension = [
  history(),
  closeBrackets(),
  bracketMatching(),
  indentOnInput(),
  highlightActiveLine(),
  keymap.of([...closeBracketsKeymap, ...historyKeymap]),
];

export function viewerExtensions(line: number, label: string): Extension[] {
  return [
    mode.of(readOnly(line)),
    comparison.of([]),
    EditorView.contentAttributes.of({ tabindex: "0", "aria-label": label, autocapitalize: "off", autocorrect: "off" }),
    lineNumbers(),
    highlightSpecialChars(),
    drawSelection(),
    search({ top: true }),
    highlightSelectionMatches(),
    // Escape only closes the search panel here; otherwise it closes the viewer,
    // rather than first collapsing a selection as an editor would.
    keymap.of([...searchKeymap, ...defaultKeymap.filter((binding) => binding.key !== "Escape")]),
    syntaxHighlighting(highlightStyle),
    theme,
  ];
}

/** The language for a file name, loaded on demand; null for plain text. */
export async function loadLanguage(filename: string): Promise<LanguageSupport | null> {
  const desc = LanguageDescription.matchFilename(languages, filename);
  return desc ? desc.load() : null;
}
