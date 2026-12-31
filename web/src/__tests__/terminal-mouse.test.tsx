import { act, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import TerminalTile from "../term/TerminalTile";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Use real xterm so the test covers both selection and the bytes tmux gets.
// Give jsdom's character measurement span an 8x16 cell.
function renderTerminal(autoFocus = false, touchScrollback = false) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return (this.textContent?.length ?? 0) * 8;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(16);
  vi.stubGlobal("matchMedia", () => ({ addListener() {}, removeListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const input: string[] = [];
  class Socket {
    static OPEN = 1;
    static instance: Socket;
    readyState = 0;
    onopen!: () => void;
    onclose!: () => void;
    onmessage!: (e: { data: ArrayBuffer }) => void;
    constructor() {
      Socket.instance = this;
    }
    open() {
      this.readyState = Socket.OPEN;
      act(() => this.onopen());
    }
    send(data: Uint8Array | string) {
      if (typeof data !== "string") input.push(new TextDecoder().decode(data));
    }
    close() {}
  }
  vi.stubGlobal("WebSocket", Socket);
  const server = { id: "local", origin: "http://daemon.test", name: "local" };
  const onOpenFile = vi.fn();
  const { container } = render(
    <TerminalTile
      server={server}
      sessionId={7}
      autoFocus={autoFocus}
      onOpenFile={onOpenFile}
      onClose={() => {}}
      touchScrollback={touchScrollback}
    />,
  );
  const screen = container.querySelector<HTMLElement>(".xterm-screen")!;
  screen.style.padding = "0px";
  return { screen, input, onOpenFile, Socket, container, textarea: container.querySelector("textarea")! };
}

async function setup(text = "per-attempt measurements", touchScrollback = false) {
  const { screen, input, onOpenFile, Socket } = renderTerminal(false, touchScrollback);
  Socket.instance.open();
  // tmux enables button tracking and SGR mouse encoding on the attached PTY.
  const data = Uint8Array.from(new TextEncoder().encode("\x1b[?1002h\x1b[?1006h" + text));
  Socket.instance.onmessage({ data: data.buffer });
  await waitFor(() => expect(screen.closest(".xterm")).toHaveClass("enable-mouse-events"));
  return { screen, input, onOpenFile };
}

function androidTerminal() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 14)");
  const { Socket, input, textarea } = renderTerminal(false, true);
  Socket.instance.open();
  textarea.focus();
  function edit(value: string, data: string | null, inputType = "insertText") {
    fireEvent.keyDown(textarea, { key: "Unidentified", keyCode: 229 });
    textarea.value = value;
    fireEvent.input(textarea, { inputType, data, composed: true });
    fireEvent.keyUp(textarea, { key: "Unidentified", keyCode: 229 });
  }
  return { textarea, input, edit };
}

// xterm checks the textarea in a timer after keyCode 229. Let those timers
// run before asserting on the bytes sent to the PTY.
const afterInput = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("Android edits in the same turn send each letter once, including intentional repeats", async () => {
  const { edit, input } = androidTerminal();
  edit("b", "b");
  edit("bo", "o");
  edit("boo", "o");
  await afterInput();
  expect(input.join("")).toBe("boo");
});

test("Android replacing a word does not resend the entire command", async () => {
  const { edit, input } = androidTerminal();
  edit("echo cat", "echo cat");
  await afterInput();
  edit("echo car", "car", "insertReplacementText");
  await afterInput();
  expect(input.join("")).toBe("echo cat\x7fr");
});

test("Android handles backspace and leaves physical keys to xterm", async () => {
  const { textarea, input, edit } = androidTerminal();
  edit("a🙂", "a🙂");
  edit("a", null, "deleteContentBackward");
  await userEvent.keyboard("b");
  fireEvent.keyDown(textarea, { key: "Enter", keyCode: 13 });
  await afterInput();
  expect(input.join("")).toBe("a🙂\x7fb\r");
  expect(textarea.value).toBe("");
});

test("Android committing a composition and a space together sends both just once", async () => {
  const { textarea, input, edit } = androidTerminal();
  fireEvent.keyDown(textarea, { key: "Unidentified", keyCode: 229 });
  fireEvent.compositionStart(textarea);
  fireEvent.compositionUpdate(textarea, { data: "猫" });
  textarea.value = "猫";
  fireEvent.input(textarea, { inputType: "insertCompositionText", data: "猫", isComposing: true, composed: true });
  expect(input).toEqual([]);
  fireEvent.compositionEnd(textarea, { data: "猫" });
  textarea.value = "猫 ";
  fireEvent.input(textarea, { inputType: "insertText", data: " ", composed: true });
  fireEvent.keyUp(textarea, { key: "Unidentified", keyCode: 229 });
  await afterInput();
  expect(input.join("")).toBe("猫 ");
  edit("猫 a", "a");
  edit("猫 ab", "b");
  await afterInput();
  expect(input.join("")).toBe("猫 ab");
});

test("typing while a new terminal connects cannot send the tail of a command", async () => {
  const { Socket, input, textarea } = renderTerminal(true);
  await userEvent.keyboard("echo ");
  Socket.instance.open();
  await userEvent.keyboard("date{Enter}");
  expect(input.join("")).toBe("");
  textarea.focus();
  await userEvent.keyboard("echo date{Enter}");
  expect(input.join("")).toBe("echo date\r");
});

test("initial focus waits for the connection and does not return after a disconnect", async () => {
  vi.stubGlobal("fetch", async () => Response.json([{ id: 7, status: "running" }]));
  const { Socket, input, textarea, container } = renderTerminal(true);
  const first = Socket.instance;
  expect(textarea).not.toHaveFocus();
  expect(container).toHaveTextContent(/connecting/i);
  first.open();
  expect(textarea).toHaveFocus();
  await userEvent.keyboard("echo ");

  first.readyState = 3;
  await act(async () => first.onclose());
  expect(textarea).not.toHaveFocus();
  await waitFor(() => expect(Socket.instance).not.toBe(first));
  Socket.instance.open();
  await userEvent.keyboard("date{Enter}");
  expect(input.join("")).toBe("echo ");
});

test("a slow attach never takes focus back from another control", () => {
  const { Socket } = renderTerminal(true);
  const { getByRole } = render(<input />);
  const field = getByRole("textbox", { name: "" });
  field.focus();
  Socket.instance.open();
  expect(field).toHaveFocus();
});

const point = { clientX: 20, clientY: 8, detail: 1 };

test("each vertical wheel tick sends two reports at the pointed cell", async () => {
  const { screen, input } = await setup();
  fireEvent.wheel(screen, { ...point, deltaY: -100 });
  fireEvent.wheel(screen, { ...point, deltaY: 100 });
  fireEvent.wheel(screen, { ...point, deltaX: 100 });
  expect(input).toEqual(["\x1b[<64;3;1M", "\x1b[<64;3;1M", "\x1b[<65;3;1M", "\x1b[<65;3;1M"]);
});

test("a 16-pixel finger drag sends four wheel reports in each direction", async () => {
  const { screen, input } = await setup("", true);
  const touch = { ...point, pointerId: 1, pointerType: "touch", isPrimary: true };
  fireEvent.pointerDown(screen, touch);
  fireEvent.pointerMove(screen, { ...touch, clientY: 24 });
  // The screen loses implicit capture when the xterm root takes over the drag.
  fireEvent.lostPointerCapture(screen, touch);
  fireEvent.pointerMove(screen, touch);
  fireEvent.pointerUp(screen, touch);
  expect(input).toEqual([...Array(4).fill("\x1b[<64;3;2M"), ...Array(4).fill("\x1b[<65;3;1M")]);
});

test("a plain click sends one unmodified press and release at the clicked cell", async () => {
  const { screen, input } = await setup();
  fireEvent.mouseDown(screen, { ...point, buttons: 1 });
  expect(input).toEqual([]);
  fireEvent.mouseUp(screen, point);
  expect(input).toEqual(["\x1b[<0;3;1M", "\x1b[<0;3;1m"]);
});

test("a drag stays local, including when the pointer returns to its starting point", async () => {
  const { screen, input } = await setup();
  fireEvent.mouseDown(screen, { ...point, buttons: 1 });
  fireEvent.mouseMove(screen, { ...point, buttons: 1, clientX: 100 });
  fireEvent.mouseMove(screen, { ...point, buttons: 1 });
  fireEvent.mouseUp(screen, point);
  expect(input).toEqual([]);
});

test("dragging selects and copies without sending mouse reports", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { screen, input } = await setup();
  fireEvent.mouseDown(screen, { ...point, clientX: 1, buttons: 1 });
  fireEvent.mouseMove(screen, { ...point, clientX: 88, buttons: 1 });
  fireEvent.mouseUp(screen, { ...point, clientX: 88 });
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("per-attempt"));
  expect(input).toEqual([]);
});

test("Shift+drag reports the press immediately and never replays it", async () => {
  const { screen, input } = await setup();
  const shifted = { ...point, shiftKey: true };
  fireEvent.mouseDown(screen, { ...shifted, buttons: 1 });
  expect(input).toHaveLength(1);
  fireEvent.mouseMove(screen, { ...shifted, buttons: 1, clientX: 44 });
  fireEvent.mouseUp(screen, { ...shifted, clientX: 44 });
  expect(input).toEqual(["\x1b[<0;3;1M", "\x1b[<36;6;1M", "\x1b[<4;6;1m"]);
});

test("a link handled by the file viewer does not click through to the app", async () => {
  const file = { resolved: "/tmp/report.csv", kind: "text" };
  vi.stubGlobal("fetch", async () => Response.json({ results: [file] }));
  const { screen, input, onOpenFile } = await setup("report.csv");
  fireEvent.mouseMove(screen, point);
  await waitFor(() => expect(screen).toHaveClass("xterm-cursor-pointer"));
  fireEvent.mouseDown(screen, { ...point, buttons: 1 });
  fireEvent.mouseUp(screen, point);
  expect(onOpenFile).toHaveBeenCalledWith({ ...file, line: null });
  expect(input).toEqual([]);
});

test("a web link opens once without also sending a terminal click", async () => {
  const win = { location: { href: "" } };
  const open = vi.fn(() => win);
  vi.stubGlobal("open", open);
  const { screen, input } = await setup("https://example.org");
  fireEvent.mouseMove(screen, point);
  fireEvent.mouseDown(screen, { ...point, buttons: 1 });
  fireEvent.mouseUp(screen, point);
  expect(open).toHaveBeenCalledTimes(1);
  expect(win.location.href).toBe("https://example.org");
  expect(input).toEqual([]);
});

test("tiny pointer movement can still select a character and must not click through", async () => {
  const { screen, input } = await setup();
  fireEvent.mouseDown(screen, { ...point, clientX: 19, buttons: 1 });
  fireEvent.mouseMove(screen, { ...point, clientX: 21, buttons: 1 });
  fireEvent.mouseUp(screen, { ...point, clientX: 21 });
  expect(input).toEqual([]);
});

test("a cancelled press cannot turn into a click on release", async () => {
  const { screen, input } = await setup();
  fireEvent.mouseDown(screen, { ...point, buttons: 1 });
  fireEvent.pointerCancel(screen);
  fireEvent.mouseUp(screen, point);
  expect(input).toEqual([]);
});
