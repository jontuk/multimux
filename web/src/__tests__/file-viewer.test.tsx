import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

let scrollIntoView: ReturnType<typeof vi.fn>;
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;

beforeEach(() => {
  scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView;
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

test("text: lines shown, line 3 marked and scrolled, numbers not in text", async () => {
  serve("a\nb\nc\nd");
  view(target({ line: 3 }));
  const text = await screen.findByTestId("file-text");
  expect(text.textContent).toBe("a\nb\nc\nd");
  const current = text.querySelector('[aria-current="true"]');
  expect(current).toHaveTextContent("c");
  expect(current).toHaveAttribute("data-line", "3");
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
});

function numberedLines(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `l${i + 1}`);
}

test("text: block boundaries add no newline and line numbers stay out of the text", async () => {
  const lines = numberedLines(1030);
  serve(lines.join("\n") + "\n");
  view(target({ line: null, size: 5000 }));
  const text = await screen.findByTestId("file-text");
  const blocks = text.querySelectorAll(".file-viewer-block");
  expect(blocks).toHaveLength(3);
  // The browser adds the newline between blocks when copying, so a block must
  // not end with one of its own.
  const parts = [...blocks].map((b) => b.querySelector("pre")!.textContent!);
  expect(parts.some((p) => p.endsWith("\n"))).toBe(false);
  expect(parts.join("\n")).toBe(lines.join("\n"));
  expect(blocks[1].getAttribute("data-gutter")!.split("\n")[0]).toBe("513");
  expect(text.textContent).not.toMatch(/\d\n\d|^\d/);
});

test("text: highlight works for a line in a later block", async () => {
  const lines = numberedLines(1030);
  serve(lines.join("\n"));
  view(target({ line: 1025, size: 5000 }));
  const text = await screen.findByTestId("file-text");
  const current = text.querySelector('[aria-current="true"]');
  expect(current).toHaveTextContent(/^l1025$/);
  expect(current).toHaveAttribute("data-line", "1025");
  const parts = [...text.querySelectorAll(".file-viewer-block pre")].map((p) => p.textContent);
  expect(parts.join("\n")).toBe(lines.join("\n"));
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});

test.each([0, 99])("text: out-of-range line %i highlights nothing", async (line) => {
  serve("a\nb");
  view(target({ line }));
  const text = await screen.findByTestId("file-text");
  expect(text.querySelector("[aria-current]")).toBeNull();
  expect(scrollIntoView).not.toHaveBeenCalled();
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
