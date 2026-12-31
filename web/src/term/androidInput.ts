import type { Terminal } from "@xterm/xterm";

// Android keyboards can replace the last word rather than append a character.
// Erase just the changed suffix, counting a surrogate pair as one backspace.
function editBytes(before: string, after: string): string {
  if (after.startsWith(before)) return after.slice(before.length);
  const oldChars = Array.from(before);
  const newChars = Array.from(after);
  let common = 0;
  while (common < oldChars.length && oldChars[common] === newChars[common]) common++;
  return "\x7f".repeat(oldChars.length - common) + newChars.slice(common).join("");
}

// xterm 6 checks the textarea in a timer for each IME keydown (229). Several
// edits can land before any timer runs, so their diffs overlap. For an
// equal-length replacement it even sends the whole textarea. Read each edit
// synchronously instead, leaving real composition and ordinary keys to xterm.
export function installAndroidInput(term: Terminal): () => void {
  const { element, textarea } = term;
  if (!/Android/i.test(navigator.userAgent) || !element || !textarea) return () => {};

  const controller = new AbortController();
  const { signal } = controller;
  let before: string | null = null;
  let composing = false;
  let commitTimer: number | undefined;

  function resetEdit() {
    before = null;
  }

  const onKeyDown = (event: KeyboardEvent) => {
    resetEdit();
    // Match xterm's exact trigger: event.key can be Unidentified or Process.
    if (event.target !== textarea || event.keyCode !== 229 || composing) return;
    event.stopPropagation(); // skip xterm's timer, not the browser's edit
    before = textarea.value;
  };

  const onInput = (event: Event) => {
    if (event.target !== textarea || (!composing && before === null)) return;
    event.stopPropagation(); // don't also send insertText through xterm
    if (before === null) return; // xterm owns the whole composition
    const bytes = editBytes(before, textarea.value);
    before = textarea.value;
    if (bytes) term.input(bytes);
  };

  function startComposition() {
    resetEdit();
    window.clearTimeout(commitTimer);
    composing = true;
  }

  // xterm's compositionend listener runs first and schedules a read that
  // includes any trailing input (e.g. a space). Leave it in charge until then.
  function endComposition() {
    commitTimer = window.setTimeout(() => {
      composing = false;
    }, 0);
  }

  element.addEventListener("keydown", onKeyDown, { capture: true, signal });
  element.addEventListener("input", onInput, { capture: true, signal });
  textarea.addEventListener("keyup", resetEdit, { signal });
  textarea.addEventListener("blur", resetEdit, { signal });
  textarea.addEventListener("compositionstart", startComposition, { signal });
  textarea.addEventListener("compositionend", endComposition, { signal });
  return () => {
    controller.abort();
    window.clearTimeout(commitTimer);
  };
}
