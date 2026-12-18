import { createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RefObject } from "react";
import { afterEach, vi } from "vitest";
import MobileKeyBar from "../grid/MobileKeyBar";
import type { TerminalHandle } from "../term/TerminalTile";

function terminalRef(input = vi.fn(() => true)): {
  ref: RefObject<TerminalHandle | null>;
  input: ReturnType<typeof vi.fn>;
} {
  return {
    ref: {
      current: {
        input,
        paste: () => true,
        focus() {},
        setFontSize() {},
        fit() {},
      },
    },
    input,
  };
}

test("a tap sends each key once except the protected interrupt", async () => {
  const terminal = terminalRef();
  render(<MobileKeyBar terminalRef={terminal.ref} />);

  const keyBar = screen.getByRole("group", { name: "Terminal keys" });
  const buttons = within(keyBar).getAllByRole("button");
  expect(buttons.map((button) => button.textContent)).toEqual(["^CHold", "Esc", "Tab", "↑", "↓", "←", "→", "Enter"]);
  expect(within(keyBar).getByRole("button", { name: "Left" })).toHaveTextContent("←");
  expect(within(keyBar).getByRole("button", { name: "Up" })).toHaveTextContent("↑");
  expect(within(keyBar).getByRole("button", { name: "Down" })).toHaveTextContent("↓");
  expect(within(keyBar).getByRole("button", { name: "Right" })).toHaveTextContent("→");

  for (const button of buttons) await userEvent.click(button);

  expect(terminal.input).toHaveBeenCalledTimes(7);
  expect(terminal.input.mock.calls).toEqual([["\x1b"], ["\t"], ["\x1b[A"], ["\x1b[B"], ["\x1b[D"], ["\x1b[C"], ["\r"]]);
});

test("pointer activation preserves the current focus and sends one operation", () => {
  const terminal = terminalRef();
  render(
    <>
      <textarea aria-label="Compose terminal input" defaultValue="keep this draft" />
      <MobileKeyBar terminalRef={terminal.ref} />
    </>,
  );
  const editor = screen.getByRole("textbox", { name: "Compose terminal input" });
  const escape = screen.getByRole("button", { name: "Esc" });
  editor.focus();

  expect(fireEvent.pointerDown(escape)).toBe(false);
  expect(editor).toHaveFocus();
  fireEvent.click(escape);

  expect(editor).toHaveFocus();
  expect(editor).toHaveValue("keep this draft");
  expect(terminal.input).toHaveBeenCalledTimes(1);
  expect(terminal.input).toHaveBeenCalledWith("\x1b");
});

afterEach(() => {
  vi.useRealTimers();
});

function press(name: string) {
  vi.useFakeTimers();
  const terminal = terminalRef();
  const view = render(<MobileKeyBar terminalRef={terminal.ref} />);
  const button = screen.getByRole("button", { name });
  button.setPointerCapture = vi.fn();
  const pointer = { pointerId: 1, clientX: 100, clientY: 20 };
  fireEvent.pointerDown(button, pointer);
  expect(button.setPointerCapture).toHaveBeenCalledWith(1);
  return { ...view, ...terminal, button, pointer };
}

test.each(["Left", "Right", "Up", "Down"])("%s repeats faster over time and stops without a trailing click", (name) => {
  const { input, button, pointer } = press(name);
  vi.advanceTimersByTime(299);
  expect(input).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(input).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(500);
  const slow = input.mock.calls.length - 1;
  vi.advanceTimersByTime(300);
  input.mockClear();
  vi.advanceTimersByTime(500);
  const medium = input.mock.calls.length;
  vi.advanceTimersByTime(500);
  input.mockClear();
  vi.advanceTimersByTime(500);
  expect(medium).toBeGreaterThan(slow);
  expect(input.mock.calls.length).toBeGreaterThan(medium);
  input.mockClear();
  fireEvent.pointerUp(button, pointer);
  fireEvent.click(button, { detail: 1 });
  vi.advanceTimersByTime(1000);
  expect(input).not.toHaveBeenCalled();
});

test("dragging across the pad reverses direction and suppresses tap and repeat", () => {
  const { input, button, pointer } = press("Right");
  function move(clientX: number, timeStamp: number) {
    const event = createEvent.pointerMove(button, { ...pointer, clientX });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    fireEvent(button, event);
  }
  const now = Date.now();
  move(97, now);
  expect(input).not.toHaveBeenCalled();
  move(57, now + 200);
  move(84, now + 216);
  expect(input.mock.calls).toEqual([["\x1b[D".repeat(3)], ["\x1b[C".repeat(9)]]);
  input.mockClear();
  vi.advanceTimersByTime(1000);
  fireEvent.pointerUp(button, pointer);
  fireEvent.click(button, { detail: 1 });
  expect(input).not.toHaveBeenCalled();
});

test("a tap that rolls sideways still sends the arrow that was tapped", () => {
  const { input, button, pointer } = press("Left");
  fireEvent.pointerMove(button, { ...pointer, clientX: 110 });
  fireEvent.pointerUp(button, { ...pointer, clientX: 110 });
  expect(input.mock.calls).toEqual([["\x1b[D"]]);
});

test("a held arrow keeps repeating through thumb drift until a deliberate slide", () => {
  const { input, button, pointer } = press("Left");
  vi.advanceTimersByTime(350);
  input.mockClear();
  fireEvent.pointerMove(button, { ...pointer, clientX: 120 });
  vi.advanceTimersByTime(500);
  expect(input).toHaveBeenCalled();
  expect(input.mock.calls.flat().join("").replaceAll("\x1b[D", "")).toBe("");
  input.mockClear();
  fireEvent.pointerMove(button, { ...pointer, clientX: 145 });
  vi.advanceTimersByTime(500);
  expect(input).toHaveBeenCalled();
  expect(input.mock.calls.flat().join("").replaceAll("\x1b[C", "")).toBe("");
});

test("releasing after an early repeat timer still sends the tap", () => {
  const { input, button, pointer } = press("Left");
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 299);
  try {
    vi.advanceTimersByTime(300);
    expect(input).not.toHaveBeenCalled();
    fireEvent.pointerUp(button, pointer);
  } finally {
    clock.mockRestore();
  }
  expect(input.mock.calls).toEqual([["\x1b[D"]]);
});

test("interrupt requires a continuous 400ms hold and fires only once", () => {
  const { input, button, pointer } = press("Ctrl-C");
  vi.advanceTimersByTime(399);
  expect(input).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(input).toHaveBeenCalledWith("\x03");
  vi.advanceTimersByTime(2000);
  fireEvent.pointerUp(button, pointer);
  fireEvent.click(button);
  expect(input).toHaveBeenCalledTimes(1);
});

test.each(["Ctrl-C", "Up"])("moving off %s cancels the hold", (name) => {
  const { input, button, pointer } = press(name);
  fireEvent.pointerMove(button, { ...pointer, clientY: 80 });
  vi.advanceTimersByTime(500);
  fireEvent.pointerUp(button, pointer);
  expect(input).not.toHaveBeenCalled();
});

test.each(["pointercancel", "lostpointercapture", "blur", "unmount"])("%s stops a held key", (reason) => {
  const { input, button, pointer, unmount } = press("Left");
  vi.advanceTimersByTime(350);
  input.mockClear();
  if (reason === "unmount") unmount();
  else if (reason === "blur") fireEvent.blur(window);
  else fireEvent(button, new PointerEvent(reason, { ...pointer, bubbles: true }));
  vi.advanceTimersByTime(500);
  expect(input).not.toHaveBeenCalled();
});
