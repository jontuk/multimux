import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { vi } from "vitest";
import PaneTextReader from "../grid/PaneTextReader";
import type { Server } from "../servers";

const local: Server = { id: "local", origin: "https://local.test", name: "local" };
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function Harness() {
  const [open, setOpen] = useState(false);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        onClick={(event) => {
          setTrigger(event.currentTarget);
          setOpen(true);
        }}
      >
        Open pane text
      </button>
      {open && (
        <PaneTextReader
          server={local}
          sessionId={7}
          title="#7 · claude"
          open
          onClose={() => setOpen(false)}
          trigger={trigger}
        />
      )}
    </>
  );
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => (resolve = done));
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
});

test("opens immediately, loads escaped text, and scrolls to newest output", async () => {
  const pending = deferredResponse();
  vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(640);
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  const dialog = screen.getByRole("dialog", { name: "Pane text for #7 · claude" });
  expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(within(dialog).getByText("Loading pane text…")).toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "Close" })).toHaveFocus();
  await act(async () => pending.resolve(new Response("first\n<script>safe</script>\n")));
  const text = await within(dialog).findByTestId("pane-text-content");
  expect(text.textContent).toBe("first\n<script>safe</script>\n");
  expect(text).toHaveTextContent("<script>safe</script>");
  expect(text.innerHTML).toContain("&lt;script&gt;");
  expect(text.scrollTop).toBe(640);
});

const WRAPPED = "They also never get marked stale. Any tick clears the \n resubscribed flag.";
const WRAPPED_APP = "They also never get marked stale. Any tick clears the \nresubscribed flag.";
const UNWRAPPED = "They also never get marked stale. Any tick clears the resubscribed flag.";

async function openReader(body: string, cols?: string) {
  const headers = cols ? { "X-Pane-Width": cols } : undefined;
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { headers }));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  return await screen.findByTestId("pane-text-content");
}

test("shows application-wrapped rows joined, and the original under Raw", async () => {
  const text = await openReader(WRAPPED_APP, "60");
  expect(text.textContent).toBe(UNWRAPPED);
  const raw = screen.getByRole("button", { name: "Raw" });
  expect(raw).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(raw);
  expect(raw).toHaveAttribute("aria-pressed", "true");
  expect(text.textContent).toBe(WRAPPED_APP);
});

test("Copy all copies whichever view is showing", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  await openReader(WRAPPED_APP, "60");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(writeText).toHaveBeenLastCalledWith(UNWRAPPED);
  await userEvent.click(screen.getByRole("button", { name: "Raw" }));
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(writeText).toHaveBeenLastCalledWith(WRAPPED_APP);
});

test("Raw is disabled when nothing was unwrapped", async () => {
  await openReader("short\nlines", "60");
  expect(screen.getByRole("button", { name: "Raw" })).toBeDisabled();
});

test("a daemon that reports no pane width shows the text as captured", async () => {
  const text = await openReader(WRAPPED);
  expect(text.textContent).toBe(WRAPPED);
  expect(screen.getByRole("button", { name: "Raw" })).toBeDisabled();
});

test("an empty snapshot succeeds but disables Copy all", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(""));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await screen.findByTestId("pane-text-content");
  expect(screen.getByRole("button", { name: "Copy all" })).toBeDisabled();
  expect(screen.queryByText("Loading pane text…")).not.toBeInTheDocument();
});

test("initial failure offers Retry and Close", async () => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response('{"error":"session is no longer available"}', { status: 409 }))
    .mockResolvedValueOnce(new Response("recovered"));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  expect(await screen.findByText(/session is no longer available/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByTestId("pane-text-content")).toHaveTextContent("recovered");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("refresh retains the old snapshot and leaves it after failure", async () => {
  const refresh = deferredResponse();
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("old snapshot"))
    .mockReturnValueOnce(refresh.promise);
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  const content = await screen.findByTestId("pane-text-content");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(content).toHaveTextContent("old snapshot");
  expect(screen.getByText("Refreshing…")).toBeInTheDocument();
  await act(async () => refresh.resolve(new Response('{"error":"session is no longer available"}', { status: 409 })));
  expect(content).toHaveTextContent("old snapshot");
  expect(await screen.findByText(/session is no longer available/)).toBeInTheDocument();
});

test("successful refresh replaces text and scrolls to the new bottom", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("old"))
    .mockResolvedValueOnce(new Response("newest"));
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(720);
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  const content = await screen.findByTestId("pane-text-content");
  content.scrollTop = 0;
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(content).toHaveTextContent("newest"));
  expect(content.scrollTop).toBe(720);
});

test("a slow older generation cannot overwrite a newer one", async () => {
  const first = deferredResponse();
  const second = deferredResponse();
  vi.spyOn(globalThis, "fetch").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await act(async () => second.resolve(new Response("new generation")));
  expect(await screen.findByTestId("pane-text-content")).toHaveTextContent("new generation");
  await act(async () => first.resolve(new Response("stale generation")));
  expect(screen.getByTestId("pane-text-content")).toHaveTextContent("new generation");
});

test("Copy all announces success and preserves text on rejection", async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("copy me"));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await screen.findByText("copy me");
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(writeText).toHaveBeenCalledWith("copy me");
  expect(screen.getByText("Copied pane text.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(screen.getByTestId("pane-text-content")).toHaveTextContent("copy me");
  expect(screen.getByText(/select the text and copy it manually/i)).toBeInTheDocument();
});

test("missing Clipboard API gives manual-copy guidance", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("copy me"));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await screen.findByText("copy me");
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(screen.getByText(/select the text and copy it manually/i)).toBeInTheDocument();
});

test("close aborts, discards the snapshot, and restores trigger focus", async () => {
  let signal: AbortSignal | null | undefined;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    signal = init?.signal;
    return Promise.resolve(new Response("secret snapshot"));
  });
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Open pane text" });
  await userEvent.click(trigger);
  await screen.findByText("secret snapshot");
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  const reopened = deferredResponse();
  fetchMock.mockReturnValueOnce(reopened.promise);
  await userEvent.click(trigger);
  expect(screen.getByText("Loading pane text…")).toBeInTheDocument();
  await act(async () => reopened.resolve(new Response("fresh snapshot")));
  expect(await screen.findByText("fresh snapshot")).toBeInTheDocument();
});

test("a result that resolves after close stays inert", async () => {
  const pending = deferredResponse();
  vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Open pane text" });
  await userEvent.click(trigger);
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  await act(async () => pending.resolve(new Response("late secret")));
  expect(screen.queryByText("late secret")).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("Escape closes and Tab wraps inside the modal", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("text"));
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Open pane text" });
  await userEvent.click(trigger);
  await screen.findByText("text");
  const dialog = screen.getByRole("dialog");
  const buttons = within(dialog).getAllByRole("button");
  const content = screen.getByTestId("pane-text-content");
  content.focus();
  fireEvent.keyDown(dialog, { key: "Tab" });
  expect(buttons[0]).toHaveFocus();
  buttons[0].focus();
  fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
  expect(content).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

function routeFetch(text: string, stat: (paths: string[]) => (unknown | null)[]) {
  const statUrls: string[] = [];
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/files/stat")) {
      statUrls.push(url);
      const paths = new URL(url).searchParams.getAll("p");
      return new Response(JSON.stringify({ results: stat(paths) }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/files/content")) return new Response("file body", { headers: { "X-File-Kind": "text" } });
    return new Response(text);
  });
  return { mock, statUrls };
}

const aStat = (path: string) => ({ path, resolved: `/proj/${path}`, kind: "text", size: 9 });

test("links only validated paths, text content unchanged", async () => {
  const snapshot = "wrote src/a.ts:3 and b.md";
  routeFetch(snapshot, (paths) => paths.map((p) => (p === "src/a.ts" ? aStat(p) : null)));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  const content = await screen.findByTestId("pane-text-content");
  const link = await within(content).findByRole("link", { name: "src/a.ts:3" });
  expect(within(content).getAllByRole("link")).toHaveLength(1);
  expect(link).toHaveClass("pane-text-file-link");
  expect(content.textContent).toBe(snapshot);
});

test("asks about at most 256 unique paths, 32 per request", async () => {
  const snapshot = Array.from({ length: 300 }, (_, i) => `f${i}.txt`).join("\n");
  const { statUrls } = routeFetch(snapshot, (paths) => paths.map(() => null));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await waitFor(() => expect(statUrls).toHaveLength(8));
  const asked = statUrls.flatMap((u) => new URL(u).searchParams.getAll("p"));
  expect(asked).toHaveLength(256);
  expect(asked).toContain("f299.txt");
  expect(asked).not.toContain("f0.txt");
});

test("tapping a link stacks the viewer; Escape closes only the viewer", async () => {
  routeFetch("see src/a.ts:3 now", (paths) => paths.map(aStat));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  const link = await screen.findByRole("link", { name: "src/a.ts:3" });
  await userEvent.click(link);
  await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(2));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
  expect(screen.getByRole("dialog", { name: "Pane text for #7 · claude" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "src/a.ts:3" })).toHaveFocus();
});

test("Copy clean only uses the reader selection, including text across links", async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const snapshot = "before\n  cat src/a.ts\n    echo 'a  b'\nafter";
  routeFetch(snapshot, (paths) => paths.map(aStat));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await screen.findByRole("link", { name: "src/a.ts" });
  const content = screen.getByTestId("pane-text-content");
  const selection = document.getSelection()!;
  const range = document.createRange();
  range.setStart(content.firstChild!, "before\n".length);
  range.setEnd(content.lastChild!, content.lastChild!.textContent!.indexOf("after"));
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event("selectionchange"));
  const button = screen.getByRole("button", { name: "Copy clean" });
  await userEvent.click(button);
  expect(writeText).toHaveBeenCalledWith("cat src/a.ts\necho 'a  b'");
  expect(content.textContent).toBe(snapshot);
  await userEvent.click(button);
  expect(button).toHaveTextContent("Copy failed");
  selection.removeAllRanges();
  fireEvent(document, new Event("selectionchange"));
  expect(button).not.toBeInTheDocument();
});

test("Copy all copies the same text with links present", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const snapshot = "see src/a.ts:3 now";
  routeFetch(snapshot, (paths) => paths.map(aStat));
  render(<Harness />);
  await userEvent.click(screen.getByRole("button", { name: "Open pane text" }));
  await screen.findByRole("link", { name: "src/a.ts:3" });
  await userEvent.click(screen.getByRole("button", { name: "Copy all" }));
  expect(writeText).toHaveBeenCalledWith(snapshot);
});
