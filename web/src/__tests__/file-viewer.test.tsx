import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { redo, undo, undoDepth } from "@codemirror/commands";
import { getOriginalDoc } from "@codemirror/merge";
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

function version(text: string, tag = "v1") {
  return new Response(text, { headers: { ETag: `"${tag}"`, "X-File-Kind": "text" } });
}

function saved(tag = "v2") {
  return new Response(null, { status: 204, headers: { ETag: `"${tag}"` } });
}

function button(name: string) {
  return screen.getByRole("button", { name });
}

async function startEdit(text: string, file = target()) {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(version(text));
  const mounted = view(file);
  await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const cm = codeView();
  expect(cm.state.readOnly).toBe(false);
  expect(cm.contentDOM).not.toHaveAttribute("inputmode", "none");
  expect(button("Save")).toBeDisabled();
  return { ...mounted, cm, fetch };
}

function insert(cm: EditorView, text: string) {
  act(() => cm.dispatch({ changes: { from: cm.state.selection.main.head, insert: text } }));
}

test("editing keeps the selected line, supports undo, redo and replace, and Escape returns to viewing", async () => {
  const { cm, onClose } = await startEdit("a\nb\nc\n", target({ line: 2 }));
  expect(cm.state.selection.main.head).toBe(2);
  expect(cm.contentDOM).toHaveFocus();
  expect(undoDepth(cm.state)).toBe(0);
  insert(cm, "x");
  expect(cm.state.doc.toString()).toBe("a\nxb\nc\n");
  expect(button("Save")).toBeEnabled();
  act(() => {
    undo(cm);
  });
  expect(button("Save")).toBeDisabled();
  act(() => {
    redo(cm);
  });
  expect(button("Save")).toBeEnabled();
  await userEvent.click(button("Find"));
  const replace = await screen.findByRole("textbox", { name: /replace/i });
  fireEvent.keyDown(replace, { key: "Escape", code: "Escape", keyCode: 27 });
  expect(cm.state.readOnly).toBe(false);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  await userEvent.click(button("Close"));
  expect(onClose).not.toHaveBeenCalled();
  await userEvent.click(button("Cancel"));
  expect(cm.state.readOnly).toBe(false);
  confirm.mockReturnValue(true);
  fireEvent.keyDown(cm.contentDOM, { key: "Escape" });
  expect(codeView()).toBe(cm);
  expect(cm.state.readOnly).toBe(true);
  expect(cm.state.doc.toString()).toBe("a\nb\nc");
  expect(cm.contentDOM).toHaveAttribute("inputmode", "none");
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});

test("saving preserves BOM and CRLF, stays in edit mode and updates the version, size and download", async () => {
  const { fetch, cm } = await startEdit("\uFEFFa\r\nb\r\n");
  fetch.mockResolvedValueOnce(saved()).mockResolvedValueOnce(saved("v3"));
  insert(cm, "π");
  expect(fireEvent.keyDown(cm.contentDOM, { key: "s", ctrlKey: true })).toBe(false);
  await screen.findByText("Saved");
  expect(fetch.mock.calls[1][1]).toMatchObject({
    method: "PUT",
    credentials: "same-origin",
    headers: { "If-Match": '"v1"' },
    body: "\uFEFFπa\r\nb\r\n",
  });
  expect(codeView()).toBe(cm);
  expect(cm.state.readOnly).toBe(false);
  act(() => {
    undo(cm);
  });
  expect(fireEvent.keyDown(cm.contentDOM, { key: "s", metaKey: true })).toBe(false);
  await screen.findByText("Done");
  expect(fetch.mock.calls[2][1]).toMatchObject({ headers: { "If-Match": '"v2"' }, body: "\uFEFFa\r\nb\r\n" });
  await userEvent.click(button("Done"));
  expect(screen.getByText("9 bytes")).toBeInTheDocument();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await userEvent.click(button("Download"));
  expect(createObjectURL.mock.calls[0][0]).toHaveProperty("size", 9);
});

test("edits during a save remain dirty, even for a previously empty file", async () => {
  const { cm, fetch, onClose } = await startEdit("", target({ size: 0 }));
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  insert(cm, "first");
  await userEvent.click(button("Save"));
  expect(fetch.mock.calls[1][1]?.body).toBe("first");
  expect(button("Close")).toBeDisabled();
  fireEvent.keyDown(cm.contentDOM, { key: "Escape" });
  fireEvent.keyDown(cm.contentDOM, { key: "s", ctrlKey: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  insert(cm, "second");
  await act(async () => finish(saved()));
  expect(button("Save")).toBeEnabled();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  await userEvent.click(button("Cancel"));
  expect(cm.state.doc.toString()).toBe("first");
});

test("a conflict compares the draft with disk and requires a fresh version on every overwrite", async () => {
  const { cm, fetch } = await startEdit("original");
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(version("theirs", "v2"))
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(version("newer", "v3"))
    .mockResolvedValueOnce(saved("v4"));
  insert(cm, "my ");
  await userEvent.click(button("Save"));
  await screen.findByText("File changed on disk.");
  await userEvent.click(button("Compare changes"));
  expect(getOriginalDoc(cm.state).toString()).toBe("theirs");
  expect(cm.state.doc.toString()).toBe("my original");
  fireEvent.keyDown(cm.contentDOM, { key: "s", metaKey: true });
  expect(fetch).toHaveBeenCalledTimes(3);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  await userEvent.click(button("Overwrite"));
  expect(fetch.mock.calls[3][1]?.headers).toMatchObject({ "If-Match": '"v2"' });
  await userEvent.click(await screen.findByText("Compare changes"));
  expect(getOriginalDoc(cm.state).toString()).toBe("newer");
  await userEvent.click(button("Overwrite"));
  expect(fetch.mock.calls[5][1]).toMatchObject({ body: "my original", headers: { "If-Match": '"v3"' } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(button("Save")).toBeDisabled();
});

test("reload discards only on confirmation, resets history, and adopts changed line endings", async () => {
  const { cm, fetch } = await startEdit("old\n");
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(version("new\r\n", "v2"))
    .mockResolvedValueOnce(saved("v3"));
  insert(cm, "my ");
  await userEvent.click(button("Save"));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(await screen.findByRole("alert")).toHaveTextContent(/Disk format: UTF-8 · CRLF/);
  await userEvent.click(button("Reload"));
  expect(cm.state.doc.toString()).toBe("my old\n");
  confirm.mockReturnValue(true);
  await userEvent.click(button("Reload"));
  expect(cm.state.doc.toString()).toBe("new\n");
  expect(undoDepth(cm.state)).toBe(0);
  expect(button("Save")).toBeDisabled();
  insert(cm, "my ");
  await userEvent.click(button("Save"));
  expect(fetch.mock.calls[3][1]).toMatchObject({ body: "my new\r\n", headers: { "If-Match": '"v2"' } });
});

test("a signed-out save keeps the draft; a remote server reconnects and the next save uses the new token", async () => {
  const remote: Server = { id: "box", origin: "https://box.test", name: "box", token: "old" };
  localStorage.setItem("multimux.servers", JSON.stringify([remote]));
  try {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(version("text"));
    render(<FileViewer server={remote} sessionId={7} file={target()} onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const cm = codeView();
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(saved());
    insert(cm, "my ");
    await userEvent.click(button("Save"));
    expect(await screen.findByText(/needs reconnecting/)).toBeInTheDocument();
    expect(cm.state.doc.toString()).toBe("my text");
    const open = vi.spyOn(window, "open").mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
    await userEvent.click(button("Reconnect"));
    expect(String(open.mock.calls[0][0])).toContain("https://box.test/#/connect");
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { origin: "https://box.test", data: { type: "multimux-token", token: "fresh" } }),
      );
    });
    expect(await screen.findByText("Reconnected. Save again.")).toBeInTheDocument();
    await userEvent.click(button("Save"));
    await screen.findByText("Saved");
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ Authorization: "Bearer old" });
    expect(fetch.mock.calls[2][1]).toMatchObject({ body: "my text", headers: { Authorization: "Bearer fresh" } });
  } finally {
    localStorage.removeItem("multimux.servers");
  }
});

test("a signed-out local save points at another tab rather than a reload", async () => {
  const { cm, fetch } = await startEdit("text");
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  insert(cm, "my ");
  await userEvent.click(button("Save"));
  expect(await screen.findByText(/Sign in again in another tab/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  expect(button("Save")).toBeEnabled();
});

test("save failure leaves the draft available for retry, including saving zero bytes", async () => {
  const { cm, fetch } = await startEdit("clear me\n");
  fetch.mockResolvedValueOnce(new Response(null, { status: 413 })).mockResolvedValueOnce(saved());
  act(() => cm.dispatch({ changes: { from: 0, to: cm.state.doc.length } }));
  await userEvent.click(button("Save"));
  expect(await screen.findByText(/cannot exceed 4 MiB/)).toBeInTheDocument();
  expect(button("Save")).toBeEnabled();
  await userEvent.click(button("Save"));
  expect(fetch.mock.calls[2][1]).toMatchObject({ body: "", headers: { "If-Match": '"v1"' } });
  await userEvent.click(button("Done"));
  expect(screen.getByText("Empty file")).toBeInTheDocument();
});

test.each([new Response("legacy"), version("mixed\r\nendings\n")])(
  "unversioned and mixed-ending files remain read-only",
  async (response) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    view(target());
    await screen.findByTestId("file-text");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  },
);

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
