import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from "react";
import type { TerminalHandle } from "../term/TerminalTile";

const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const INTERRUPT = "\x03";
const HOLD_MS = 400;
const STEP_PX = 9;
// Starting a slide takes more travel than one step, so a thumb that rolls
// during a tap or drifts during a hold doesn't turn into a cursor move.
const DRAG_START_PX = 16;
const REPEAT_DRAG_START_PX = 32;

type Press = {
  id: number | "keyboard";
  input: string;
  x: number;
  y: number;
  time: number;
  remainder: number;
  mode: "pending" | "repeating" | "dragging";
  timer: number;
  frame: number;
};

function clearTimers(press: Press) {
  window.clearTimeout(press.timer);
  window.cancelAnimationFrame(press.frame);
}

export default function MobileKeyBar({ terminalRef }: { terminalRef: RefObject<TerminalHandle | null> }) {
  const active = useRef<Press | null>(null);
  const [holding, setHolding] = useState(false);

  function cancel() {
    const press = active.current;
    if (!press) return;
    clearTimers(press);
    active.current = null;
    if (press.input === INTERRUPT) setHolding(false);
  }

  useEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      cancel();
    };
  }, []);

  function start(input: string, event?: PointerEvent<HTMLButtonElement>) {
    if (active.current) return;
    if (event) {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    const press: Press = {
      id: event?.pointerId ?? "keyboard",
      input,
      x: event?.clientX ?? 0,
      y: event?.clientY ?? 0,
      time: event?.timeStamp ?? 0,
      remainder: 0,
      mode: "pending",
      timer: 0,
      frame: 0,
    };
    active.current = press;

    if (input === INTERRUPT) {
      setHolding(true);
      press.timer = window.setTimeout(() => {
        if (terminalRef.current?.input(INTERRUPT)) navigator.vibrate?.(20);
      }, HOLD_MS);
      return;
    }

    const started = performance.now();
    // Schedule against elapsed time so timer coalescing doesn't slow a
    // long hold. Limit catch-up after a stalled frame to two steps.
    let next = 300;
    function repeat() {
      const elapsed = performance.now() - started;
      if (elapsed >= next) {
        // Only once a key is due: until then a release still counts as a tap.
        press.mode = "repeating";
        const rate = elapsed >= 2000 ? 30 : elapsed >= 1000 ? 15 : 8;
        const interval = 1000 / rate;
        const count = Math.min(2, 1 + Math.floor((elapsed - next) / interval));
        if (!terminalRef.current?.input(input.repeat(count))) return cancel();
        next = Math.max(next + count * interval, elapsed);
      }
      press.frame = window.requestAnimationFrame(repeat);
    }
    press.timer = window.setTimeout(repeat, 300);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const press = active.current;
    if (!press || press.id !== event.pointerId) return;
    let dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (press.input !== LEFT && press.input !== RIGHT) {
      if (Math.hypot(dx, dy) >= 12) cancel();
      return;
    }

    if (press.mode !== "dragging") {
      if (Math.abs(dy) >= 16 && Math.abs(dy) > Math.abs(dx)) return cancel();
      const threshold = press.mode === "repeating" ? REPEAT_DRAG_START_PX : DRAG_START_PX;
      if (Math.abs(dx) < threshold) return;
      clearTimers(press);
      press.mode = "dragging";
      // Count only the travel past the threshold, so the cursor doesn't jump.
      dx -= Math.sign(dx) * threshold;
    }

    // Keep fractional steps for slow edits. A quick swipe covers up to
    // three times the distance, with no inertia after the finger stops.
    const speed = Math.abs(dx) / Math.max(1, event.timeStamp - press.time);
    const gain = Math.min(3, Math.max(1, speed * 3));
    press.x = event.clientX;
    press.time = event.timeStamp;
    press.remainder += dx * gain;
    const steps = Math.trunc(press.remainder / STEP_PX);
    press.remainder -= steps * STEP_PX;
    if (steps && !terminalRef.current?.input((steps > 0 ? RIGHT : LEFT).repeat(Math.abs(steps)))) cancel();
  }

  function end(event: PointerEvent<HTMLButtonElement>) {
    const press = active.current;
    if (!press || press.id !== event.pointerId) return;
    cancel();
    if (event.type === "pointerup" && press.mode === "pending" && press.input !== INTERRUPT) {
      terminalRef.current?.input(press.input);
    }
  }

  const gesture = {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event.currentTarget.value, event),
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    // Pointer taps are handled on release. Keep keyboard and assistive
    // clicks working without sending a second arrow after a gesture.
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const input = event.currentTarget.value;
      if (event.detail === 0 && input !== INTERRUPT) terminalRef.current?.input(input);
    },
  };

  return (
    <div
      className="mobile-key-bar"
      role="group"
      aria-label="Terminal keys"
      onPointerDown={(event) => event.preventDefault()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="interrupt"
        aria-label="Ctrl-C"
        aria-description="Hold to interrupt"
        data-holding={holding}
        style={{ animationDuration: HOLD_MS + "ms" }}
        value={INTERRUPT}
        {...gesture}
        onKeyDown={(event) => {
          if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat) start(INTERRUPT);
          }
        }}
        onKeyUp={() => {
          if (active.current?.id === "keyboard") cancel();
        }}
        onBlur={cancel}
      >
        ^C<small>Hold</small>
      </button>
      <button type="button" onClick={() => terminalRef.current?.input("\x1b")}>
        Esc
      </button>
      <button type="button" onClick={() => terminalRef.current?.input("\t")}>
        Tab
      </button>
      <button type="button" aria-label="Up" value={"\x1b[A"} {...gesture}>
        ↑
      </button>
      <button type="button" aria-label="Down" value={"\x1b[B"} {...gesture}>
        ↓
      </button>
      <span className="cursor-pad">
        <button
          type="button"
          aria-label="Left"
          aria-description="Hold to repeat or slide to move"
          value={LEFT}
          {...gesture}
        >
          ←
        </button>
        <button
          type="button"
          aria-label="Right"
          aria-description="Hold to repeat or slide to move"
          value={RIGHT}
          {...gesture}
        >
          →
        </button>
      </span>
      <button type="button" onClick={() => terminalRef.current?.input("\r")}>
        Enter
      </button>
    </div>
  );
}
