import type { Terminal } from "@xterm/xterm";

// Match xterm's Platform.isMac: SelectionService checks Option on Mac and
// Shift everywhere else when an application has enabled mouse reporting.
const isMac = ["Macintosh", "MacIntel", "MacPPC", "Mac68K"].includes(navigator.platform);
const selectionModifier = isMac ? "altKey" : "shiftKey";
const clickSlop = 3; // CSS pixels of pointer jitter

export function installTerminalMouse(term: Terminal): () => void {
  const element = term.element!;
  const screen = element.querySelector<HTMLElement>(".xterm-screen")!;
  let start: { x: number; y: number } | null = null;
  let wheelReplay: WheelEvent | null = null;

  function onWheel(e: WheelEvent) {
    if (e === wheelReplay || e.deltaY === 0 || term.modes.mouseTrackingMode === "none") return;
    // In mouse mode xterm sends at most one report per event, even with
    // scrollSensitivity set to 2. Replay both wheel and touch steps once.
    wheelReplay = new WheelEvent("wheel", e);
    element.dispatchEvent(wheelReplay);
    wheelReplay = null;
  }

  function cancelClick() {
    start = null;
  }

  function canForward(e: MouseEvent) {
    // xterm's linkifier owns hovered links, including URLs and confirmed
    // file paths. A click on one must not also act on the app underneath.
    return (
      e.button === 0 &&
      e.detail <= 1 &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      term.modes.mouseTrackingMode !== "none" &&
      !screen.classList.contains("xterm-cursor-pointer")
    );
  }

  function onDown(e: MouseEvent) {
    start = canForward(e) ? { x: e.clientX, y: e.clientY } : null;
    if (e.button !== 0) return;
    // Let xterm start selecting immediately. Shift+drag goes straight to tmux.
    Object.defineProperty(e, selectionModifier, { value: !e.shiftKey, configurable: true });
  }

  function onMove(e: MouseEvent) {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > clickSlop) cancelClick();
  }

  function onUp(e: MouseEvent) {
    onMove(e);
    if (!start) return;
    cancelClick();
    if (!canForward(e) || term.hasSelection()) return;

    // Replay just the press on xterm's root, bypassing the screen's selection
    // and link handlers. xterm encodes it in the negotiated mouse protocol and
    // registers its document listener in time for the real mouseup to reach it.
    element.dispatchEvent(new MouseEvent("mousedown", { clientX: e.clientX, clientY: e.clientY, buttons: 1 }));
  }

  element.addEventListener("wheel", onWheel, true);
  screen.addEventListener("mousedown", onDown, true);
  screen.addEventListener("mousemove", onMove);
  screen.addEventListener("mouseup", onUp);
  screen.addEventListener("mouseleave", cancelClick);
  screen.addEventListener("pointercancel", cancelClick);
  window.addEventListener("blur", cancelClick);

  return () => {
    element.removeEventListener("wheel", onWheel, true);
    screen.removeEventListener("mousedown", onDown, true);
    screen.removeEventListener("mousemove", onMove);
    screen.removeEventListener("mouseup", onUp);
    screen.removeEventListener("mouseleave", cancelClick);
    screen.removeEventListener("pointercancel", cancelClick);
    window.removeEventListener("blur", cancelClick);
  };
}
