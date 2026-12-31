import type { ResizeMode } from "./protocol";

// The viewport meta tag asks Chrome to resize the layout for the keyboard,
// so innerHeight - visualViewport.height can be zero even with the IME open.
// Measure the change since the tap instead. Require the tile to have moved
// too: its key bar appears immediately, before the settled viewport reflow.
const KEYBOARD_PX = 120;
const TAP_WINDOW_MS = 2000;
const SETTLE_MS = 500;

function measure(host: HTMLElement) {
  const viewport = window.visualViewport;
  return {
    width: window.innerWidth,
    height: viewport?.height ?? window.innerHeight,
    scale: viewport?.scale ?? 1,
    tile: host.clientHeight,
  };
}

type Size = ReturnType<typeof measure>;
type State = { size: Size; phase: "tapped" | "open" | "closing"; at: number };

function keyboardSized(full: Size, reduced: Size) {
  return full.height - reduced.height >= KEYBOARD_PX && full.tile - reduced.tile >= KEYBOARD_PX;
}

function expired(state: State, now: Size) {
  const { size, phase, at } = state;
  if (document.hidden || !now.tile || now.width !== size.width || now.scale !== size.scale) return true;
  if (phase === "open") return false;
  const elapsed = Date.now() - at;
  return elapsed < 0 || elapsed > (phase === "tapped" ? TAP_WINDOW_MS : SETTLE_MS);
}

// The key bar and viewport may finish moving on separate frames. Follow
// only continued movement in the same direction, without claiming.
function settling(state: State, now: Size) {
  const elapsed = Date.now() - state.at;
  if (elapsed < 0 || elapsed > SETTLE_MS) return false;
  return state.phase === "open" ? now.tile < state.size.tile : now.tile > state.size.tile;
}

export function mobileKeyboard(host: HTMLElement) {
  let state: State | null = null;

  function reset() {
    state = null;
  }

  function pointerDown() {
    if (state?.phase !== "open") state = { phase: "tapped", size: measure(host), at: Date.now() };
  }

  function reflow(): ResizeMode {
    if (!state) return "normal";
    const now = measure(host);
    if (expired(state, now)) {
      reset();
      return "normal";
    }
    if (state.phase === "tapped") {
      if (keyboardSized(state.size, now) && host.contains(document.activeElement)) {
        state = { phase: "open", size: now, at: Date.now() };
        return "active";
      }
      return "normal";
    }
    // Android Back can leave the textarea focused, or blur it first.
    if (state.phase === "open" && keyboardSized(now, state.size)) {
      state = { phase: "closing", size: now, at: Date.now() };
      return "if-owner";
    }
    if (settling(state, now)) {
      state.size = now;
      return "if-owner";
    }
    return "normal";
  }

  return { pointerDown, reflow, reset };
}
