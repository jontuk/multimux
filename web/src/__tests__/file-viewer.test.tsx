import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { language } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { vi } from "vitest";
import type { FileTarget } from "../api";
import FileViewer from "../files/FileViewer";
import { rasterizeSvg } from "../files/rasterize";
import type { Server } from "../servers";

vi.mock("../files/rasterize");

const local: Server = { id: "local", origin: "https://local.test", name: "local" };
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function target(over: Partial<FileTarget> = {}): FileTarget {
  return { path: "x.txt", resolved: "/work/x.txt", kind: "text", size: 7, line: null, ...over };
}

let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;

beforeEach(() => {
  let n = 0;
  createObjectURL = vi.fn(() => `blob:test/${++n}`);
  revokeObjectURL = vi.fn();
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
});

function serve(body: BodyInit | null, init?: ResponseInit) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, init));
}

// Bytes plus a Content-Type, not a Blob: jsdom's Blob has no stream(), and
// Node 22's Response calls stream() on anything Blob-like it is handed.
function serveBytes(text: string, type = "application/octet-stream") {
  return serve(text, { headers: { "Content-Type": type } });
}

function view(file: FileTarget, onClose = vi.fn()) {
  return { onClose, ...render(<FileViewer server={local} sessionId={7} file={file} onClose={onClose} />) };
}

function codeView(): EditorView {
  return EditorView.findFromDOM(screen.getByTestId("file-text"))!;
}

test("text: lines shown, line 3 marked with the caret on it, numbers not in text", async () => {
  serve("a\nb\nc\nd");
  view(target({ line: 3 }));
  const text = await screen.findByTestId("file-text");
  const cm = codeView();
  expect(cm.state.doc.toString()).toBe("a\nb\nc\nd");
  const current = text.querySelector('[aria-current="true"]');
  expect(current).toHaveTextContent(/^c$/);
  expect(current).toHaveAttribute("data-line", "3");
  expect(cm.state.selection.main.head).toBe(cm.state.doc.line(3).from);
  // Line numbers live in the gutter, outside the selectable content.
  expect(text.querySelector(".cm-content")!.textContent).toBe("abcd");
  expect(text.querySelector(".cm-gutters")).toHaveTextContent("1234");
});

test("text: the code view is read-only and keeps a long file whole", async () => {
  const lines = Array.from({ length: 1030 }, (_, i) => `l${i + 1}`);
  serve(lines.join("\n") + "\n");
  view(target({ line: 1025, size: 5000 }));
  await screen.findByTestId("file-text");
  const cm = codeView();
  // The final newline is the file's terminator, not an extra empty line.
  expect(cm.state.doc.toString()).toBe(lines.join("\n"));
  expect(cm.state.readOnly).toBe(true);
  expect(cm.state.selection.main.head).toBe(cm.state.doc.line(1025).from);
});

test.each([0, 99])("text: out-of-range line %i highlights nothing", async (line) => {
  serve("a\nb");
  view(target({ line }));
  const text = await screen.findByTestId("file-text");
  expect(text.querySelector("[aria-current]")).toBeNull();
  expect(codeView().state.selection.main.head).toBe(0);
});

test("text: the language comes from the file name", async () => {
  serve("const x: number = 1;");
  view(target({ resolved: "/work/a.ts", size: 20 }));
  await screen.findByTestId("file-text");
  await waitFor(() => expect(codeView().state.facet(language)?.name).toBe("typescript"));
});

test("text: an unknown extension stays plain text", async () => {
  serve("hello");
  view(target({ resolved: "/work/notes.zzz", size: 5 }));
  await screen.findByTestId("file-text");
  await new Promise((r) => setTimeout(r, 20));
  expect(codeView().state.facet(language)).toBeNull();
});

test("text: Escape closes the search panel first, then the viewer", async () => {
  serve("alpha\nbeta");
  const { onClose } = view(target());
  await screen.findByTestId("file-text");
  const cm = codeView();
  cm.focus();
  fireEvent.keyDown(cm.contentDOM, { key: "f", code: "KeyF", keyCode: 70, ctrlKey: true });
  const field = await screen.findByRole("textbox", { name: /find/i });
  fireEvent.keyDown(field, { key: "Escape", code: "Escape", keyCode: 27 });
  expect(screen.queryByRole("textbox", { name: /find/i })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  // A selection (left by a search, say) does not take an Escape of its own.
  cm.dispatch({ selection: { anchor: 0, head: 5 } });
  fireEvent.keyDown(cm.contentDOM, { key: "Escape", code: "Escape", keyCode: 27 });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("text: empty file says Empty file", async () => {
  serve("");
  view(target({ size: 0 }));
  expect(await screen.findByText("Empty file")).toBeInTheDocument();
});

test("image: blob shown in img, URL revoked on close", async () => {
  serveBytes("png", "image/png");
  const { unmount } = view(target({ kind: "image", resolved: "/work/a.png" }));
  const img = await screen.findByRole("img");
  expect(img).toHaveAttribute("src", "blob:test/1");
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:test/1");
});

test("image: clicking toggles 1:1", async () => {
  serveBytes("png", "image/png");
  view(target({ kind: "image", resolved: "/work/a.png" }));
  const toggle = await screen.findByRole("button", { name: /actual size|fit/i });
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
});

test("svg: img shows the rasterized PNG, never the svg blob", async () => {
  const png = new Blob(["png"], { type: "image/png" });
  serveBytes("<svg/>", "image/svg+xml");
  vi.mocked(rasterizeSvg).mockResolvedValue(png);
  view(target({ kind: "image", resolved: "/work/a.svg" }));
  const img = await screen.findByRole("img");
  expect(rasterizeSvg).toHaveBeenCalledTimes(1);
  // The fetched bytes, by shape: Response.blob() returns Node's Blob, which is
  // not an instance of jsdom's global Blob on every Node version.
  expect(vi.mocked(rasterizeSvg).mock.calls[0][0]).toMatchObject({ size: 6, type: "image/svg+xml" });
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(createObjectURL).toHaveBeenCalledWith(png);
  expect(img).toHaveAttribute("src", "blob:test/1");
});

test("svg: failed rasterization keeps Download enabled", async () => {
  serveBytes("<svg/>", "image/svg+xml");
  vi.mocked(rasterizeSvg).mockRejectedValue(new Error("bad svg"));
  view(target({ kind: "image", resolved: "/work/a.svg" }));
  expect(await screen.findByText("bad svg")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
});

test("header: one byte is singular and the filename has its own element", async () => {
  serve("x");
  view(target({ size: 1 }));
  await screen.findByTestId("file-text");
  expect(screen.getByText("1 byte")).toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: "/work/x.txt" })).toBeInTheDocument();
  expect(document.querySelector(".file-viewer-base")).toHaveTextContent("x.txt");
});

test("binary: shows size and Download", async () => {
  serveBytes("xx");
  view(target({ kind: "binary", size: 1234 }));
  expect(await screen.findByText("Binary file, 1,234 bytes")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
});

test("413: says too large, Download disabled", async () => {
  serve('{"error":"too large"}', { status: 413 });
  view(target({ size: 5_000_000 }));
  expect(await screen.findByText("File is 4.8 MB — too large to view")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();
});

test("404: says the file no longer exists", async () => {
  serve('{"error":"not found"}', { status: 404 });
  view(target());
  expect(await screen.findByText("File no longer exists")).toBeInTheDocument();
});

test("other errors use errorText", async () => {
  serve("boom", { status: 500 });
  view(target());
  expect(await screen.findByText(/The daemon returned an error \(500\)/)).toBeInTheDocument();
});

test("download blob is application/octet-stream", async () => {
  serveBytes("<svg/>", "image/svg+xml");
  vi.mocked(rasterizeSvg).mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  const clicked: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  view(target({ kind: "image", resolved: "/work/dir/a.svg" }));
  await screen.findByRole("img");
  createObjectURL.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  const blob = createObjectURL.mock.calls[0][0] as Blob;
  expect(blob.type).toBe("application/octet-stream");
  expect(clicked).toHaveLength(1);
  expect(clicked[0].download).toBe("a.svg");
  expect(revokeObjectURL).toHaveBeenCalled();
});

test("Escape closes, focus returns to the element focused before opening", async () => {
  serve("text");
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const outer = vi.fn();
  document.addEventListener("keydown", outer);
  const { onClose, unmount } = view(target());
  await screen.findByTestId("file-text");
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(outer).not.toHaveBeenCalled();
  unmount();
  expect(opener).toHaveFocus();
  document.removeEventListener("keydown", outer);
  opener.remove();
});

test("header shows resolved path; Copy path writes it to the clipboard", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  serve("text");
  view(target());
  expect(screen.getByRole("dialog", { name: "/work/x.txt" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Copy path" }));
  expect(writeText).toHaveBeenCalledWith("/work/x.txt");
  await waitFor(() => expect(screen.getByText("Copied path.")).toBeInTheDocument());
});

test("unmount aborts the fetch", async () => {
  let signal: AbortSignal | null | undefined;
  vi.spyOn(globalThis, "fetch").mockImplementation((_i, init) => {
    signal = init?.signal;
    return new Promise<Response>(() => {});
  });
  const { unmount } = view(target());
  unmount();
  expect(signal?.aborted).toBe(true);
});
