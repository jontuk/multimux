import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { apiFetch, errorText, statFiles, wsURL, type FileTarget } from "../api";
import { createStatCache } from "../files/statCache";
import type { Server } from "../servers";
import type { Session } from "../grid/types";
import { clientId } from "../clientId";
import { encodeResize, parseServerText, type ResizeMode } from "./protocol";
import { mobileKeyboard } from "./mobileKeyboard";
import { isReflowHeld, onReflowRelease } from "./reflowGate";
import { fileLinkProvider } from "./fileLinks";
import { wrapAwareLinkProvider } from "./links";
import { installAndroidInput } from "./androidInput";
import { installTerminalMouse } from "./mouse";
import { installTouchScroll } from "./touchScroll";
import { selectedText } from "./wrap";
import CopyClean from "./CopyClean";
import { dragHasFiles, imageFiles, quotePath, uploadImage } from "./upload";

export type TerminalSizePolicy = "follow-input" | "passive";

export type TerminalHandle = {
  input(data: string): boolean;
  paste(data: string): boolean;
  focus(): void;
  setFontSize(size: number): void;
  fit(): void;
};

const inertTerminalOperations: TerminalHandle = {
  input: () => false,
  paste: () => false,
  focus: () => {},
  setFontSize: () => {},
  fit: () => {},
};

type Props = {
  server: Server;
  sessionId: number;
  onClose: () => void;
  autoFocus?: boolean;
  sizePolicy?: TerminalSizePolicy;
  controlsSlot?: HTMLElement | null;
  touchScrollback?: boolean;
  onOpenFile?: (target: FileTarget) => void;
};

// "offline" retries automatically; "exited", "missing", and "auth" are
// terminal — the loop stops and the overlay offers dismiss/reconnect.
type ConnState = "connecting" | "open" | "offline" | "exited" | "missing" | "auth";

// Gestures arrive far faster than the daemon needs to hear of them: a key held
// down or a trackpad scroll would otherwise send a claim per event. Repeats of a
// claim the daemon already has are dropped for this long. It must stay far
// below the Arbiter's presenceWindow (5 minutes, internal/tmuxmgr/arbiter.go),
// which each claim that does go out renews; a second also bounds how long
// typing here could leave the window with another client that claimed it in
// between.
const CLAIM_REPEAT_MS = 1000;

type SessionsLookup = { kind: "auth" | "retry" } | { kind: "ok"; sessions: Session[] };

// A daemon restart closes every tile's socket at once. Tiles on one server
// share the lookup already in flight rather than each sending their own.
const sessionsLookups = new Map<string, Promise<SessionsLookup>>();

function lookupSessions(server: Server): Promise<SessionsLookup> {
  const key = `${server.id}\n${server.token ?? ""}`;
  let lookup = sessionsLookups.get(key);
  if (!lookup) {
    lookup = (async (): Promise<SessionsLookup> => {
      try {
        const res = await apiFetch(server, "/api/sessions");
        if (res.status === 401 || res.status === 403) return { kind: "auth" };
        if (!res.ok) return { kind: "retry" };
        return { kind: "ok", sessions: (await res.json()) as Session[] };
      } catch {
        return { kind: "retry" }; // daemon unreachable — transient
      }
    })().finally(() => sessionsLookups.delete(key));
    sessionsLookups.set(key, lookup);
  }
  return lookup;
}

// The DOM renderer rebuilds a row's spans on every change, which in a grid of
// busy terminals is the bulk of the page's CPU. WebGL draws from a glyph atlas
// instead. Browsers cap live WebGL contexts (Chrome at 16) and take one away
// past that, and a GPU reset takes them all, so a tile holds a context only
// while it has a box to draw in (see syncRenderer in the effect below) and
// asks for a new one when the browser takes its own. A context lost within
// WEBGL_STABLE_MS of being acquired, or one that could not be created at all,
// is a strike; at WEBGL_MAX_STRIKES the tile stays on the DOM renderer, so
// tiles competing for too few contexts settle instead of evicting each other
// in turn.
const WEBGL_RETRY_MS = 1000;
const WEBGL_STABLE_MS = 60_000;
const WEBGL_MAX_STRIKES = 3;

// Disposing the addon only drops the canvas; its context stays counted
// against the browser's cap until the canvas is garbage collected, whenever
// that is. Losing it explicitly gives the slot back now. `canvases` must be
// collected before the addon is disposed, which detaches them. Asking a canvas
// for the kind of context it already has returns that context; xterm's 2D
// link-layer canvas answers null.
function loseWebglContexts(canvases: HTMLCanvasElement[]) {
  for (const canvas of canvases) {
    try {
      canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      /* already lost, or no WebGL2 */
    }
  }
}

// The browser WS API hides the HTTP status of a failed upgrade, so ask the
// sessions API which failure this is (same trick as useEvents' classify).
async function classifyClose(server: Server, sessionId: number): Promise<"retry" | "exited" | "missing" | "auth"> {
  const lookup = await lookupSessions(server);
  if (lookup.kind !== "ok") return lookup.kind;
  const sess = lookup.sessions.find((s) => s.id === sessionId);
  if (!sess) return "missing";
  return sess.status === "running" ? "retry" : "exited";
}

const TerminalTile = forwardRef<TerminalHandle, Props>(function TerminalTile(
  {
    server,
    sessionId,
    onClose,
    autoFocus,
    sizePolicy = "follow-input",
    controlsSlot,
    touchScrollback = false,
    onOpenFile,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fitSharedSizeRef = useRef<() => void>(() => {});
  const fontSizeRef = useRef(13);
  const operationsRef = useRef<TerminalHandle>(inertTerminalOperations);
  useImperativeHandle(
    ref,
    () => ({
      input: (data) => operationsRef.current.input(data),
      paste: (data) => operationsRef.current.paste(data),
      focus: () => operationsRef.current.focus(),
      setFontSize: (size) => operationsRef.current.setFontSize(size),
      fit: () => operationsRef.current.fit(),
    }),
    [],
  );
  const pendingFocus = useRef(autoFocus);
  const [state, setState] = useState<ConnState>("connecting");
  // Bumped by the auth overlay's reconnect button to restart the effect.
  const [retryNonce, setRetryNonce] = useState(0);
  // Progress or failure of an image paste/drop upload (see upload.ts).
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [selection, setSelection] = useState("");

  // Only an uninterrupted first attach gets focus. If typing began while
  // connecting, focusing now could send just the tail of a command to tmux.
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    if (state !== "connecting") {
      if (state === "open" && !document.hidden) operationsRef.current.focus();
      pendingFocus.current = false;
      return;
    }
    const controller = new AbortController();
    const cancel = () => {
      pendingFocus.current = false;
    };
    for (const type of ["keydown", "paste", "pointerdown", "focusin", "blur"]) {
      window.addEventListener(type, cancel, { capture: true, signal: controller.signal });
    }
    return () => controller.abort();
  }, [state]);

  // Depend on the URL string, not the server object: listServers() returns
  // fresh objects each render, but the string only changes when it matters.
  // client= keys window-size ownership to this browser, so our reconnects don't
  // hand the shared tmux window to another machine's next passive resize.
  const url = wsURL(server, `/ws/pty/${sessionId}`, {
    client: clientId(),
    ...(sizePolicy === "passive" ? { size: "passive" } : {}),
  });
  const serverRef = useRef(server);
  useEffect(() => {
    serverRef.current = server;
  });
  // Read through a ref so a new callback identity never remounts the terminal.
  const onOpenFileRef = useRef(onOpenFile);
  useEffect(() => {
    onOpenFileRef.current = onOpenFile;
  });

  useEffect(() => {
    const term = new Terminal({
      scrollback: 0, // tmux owns scrollback (mouse mode)
      fontSize: fontSizeRef.current,
      // On Mac, xterm.js only bypasses app mouse-mode for Option+drag (never
      // Shift — that's hardcoded Linux/Windows-only in SelectionService).
      // installTerminalMouse drives that flag, so this must stay on.
      macOptionClickForcesSelection: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new ClipboardAddon()); // OSC 52: tmux copy-mode yank → system clipboard
    // Our own provider, not WebLinksAddon: it joins rows the way tmux wraps
    // them, which the addon can't see (see wrap.ts).
    const linkProvider = term.registerLinkProvider(wrapAwareLinkProvider(term));
    // Paths the daemon confirms exist, resolved against the pane's directory.
    const fileLinks = fileLinkProvider(
      term,
      createStatCache((p) => statFiles(serverRef.current, sessionId, p)),
      (target) => onOpenFileRef.current?.(target),
    );
    const fileLinkRegistration = term.registerLinkProvider(fileLinks);
    term.open(containerRef.current!);
    const disposeAndroidInput = installAndroidInput(term);

    // The WebGL renderer, held only while this tile has a box. A tile the dir
    // filter has hidden stays mounted for its socket and its buffer, neither
    // of which needs a renderer: xterm parses output into the buffer whatever
    // draws it, and pauses drawing while off screen. An addon cannot be
    // reused after dispose(), so each acquisition is a new one, loaded after
    // open().
    let webgl: WebglAddon | null = null;
    let webglAcquiredAt = 0;
    let webglStrikes = 0;
    let webglRetryId: ReturnType<typeof setTimeout> | null = null;

    function hasBox() {
      const el = containerRef.current;
      return !!el && el.clientWidth > 0 && el.clientHeight > 0;
    }

    function releaseWebgl() {
      const addon = webgl;
      if (!addon) return;
      webgl = null;
      const canvases = Array.from(term.element?.querySelectorAll("canvas") ?? []);
      addon.dispose(); // xterm goes back to its DOM renderer
      loseWebglContexts(canvases);
    }

    function acquireWebgl() {
      if (webgl || webglStrikes >= WEBGL_MAX_STRIKES) return;
      let addon: WebglAddon | null = null;
      try {
        const loading = (addon = new WebglAddon());
        loading.onContextLoss(() => {
          if (webgl !== loading) return;
          // Past the browser's cap, or a GPU reset. A context that had lasted
          // clears the tile's strikes; one that had not adds to them.
          const elapsed = Date.now() - webglAcquiredAt;
          webglStrikes = elapsed >= 0 && elapsed < WEBGL_STABLE_MS ? webglStrikes + 1 : 0;
          releaseWebgl();
          if (webglRetryId) clearTimeout(webglRetryId);
          webglRetryId = setTimeout(() => {
            webglRetryId = null;
            syncRenderer();
          }, WEBGL_RETRY_MS);
        });
        term.loadAddon(loading);
        webgl = loading;
        webglAcquiredAt = Date.now();
      } catch {
        // No WebGL2, or no context to be had: the DOM renderer stays.
        webglStrikes++;
        try {
          addon?.dispose();
        } catch {
          /* never activated */
        }
      }
    }

    // Called at mount, from the ResizeObserver — which is what reports the box
    // going away and coming back — and after a lost context.
    function syncRenderer() {
      if (hasBox()) acquireWebgl();
      else releaseWebgl();
    }
    syncRenderer();
    const disposeTouchScroll = touchScrollback
      ? installTouchScroll(term.element!, () => term.modes.mouseTrackingMode !== "none")
      : () => {};
    const encoder = new TextEncoder();

    let ws: WebSocket | null = null;
    let closed = false;
    let backoff = 500;
    let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;

    // active claims ownership of the shared tmux window size (see Arbiter), so
    // only real interaction with THIS terminal may set it. Document-level focus
    // is not enough: a dormant machine's PWA still reports visible+focused, and
    // every reconnect there would re-claim the window and shrink it under the
    // person actually typing. Passive resizes still size our own attach PTY,
    // and are applied to the window when we already own it.
    // The last active resize this socket carried, for claimForInteraction.
    let claimed: { cols: number; rows: number; at: number } | null = null;

    const keyboard = sizePolicy === "passive" ? mobileKeyboard(containerRef.current!) : null;

    function sendResize(mode: ResizeMode = "normal") {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(encodeResize(term.cols, term.rows, mode));
        // A passive resize means the box, the tab's focus, or the socket just
        // changed, so the next gesture claims afresh rather than being counted
        // a repeat.
        claimed = mode === "active" ? { cols: term.cols, rows: term.rows, at: Date.now() } : null;
      }
    }

    // Skips a claim identical to one sent within CLAIM_REPEAT_MS. Date.now, not
    // performance.now: a machine that slept must not wake inside the interval.
    // A clock stepped backwards counts as expired, not as a long silence.
    function claimForInteraction() {
      if (sizePolicy !== "follow-input") return;
      if (claimed && claimed.cols === term.cols && claimed.rows === term.rows) {
        const elapsed = Date.now() - claimed.at;
        if (elapsed >= 0 && elapsed < CLAIM_REPEAT_MS) return;
      }
      sendResize("active");
    }

    // A tile the dir filter has hidden is display:none, so it has no box to
    // measure. Fitting to it would size the terminal — and, through
    // sendResize, this connection's PTY — to nothing, and that size would
    // still be there when the tile came back. The ResizeObserver fires again
    // the moment it does, which is when the refit belongs.
    function fitToBox() {
      if (!hasBox()) return;
      fit.fit();
    }

    let pasteAccepted: boolean | null = null;

    function sendInput(data: string) {
      if (ws?.readyState !== WebSocket.OPEN) {
        if (pasteAccepted !== null) pasteAccepted = false;
        return false;
      }
      try {
        ws.send(encoder.encode(data));
        return true;
      } catch {
        if (pasteAccepted !== null) pasteAccepted = false;
        return false;
      }
    }

    operationsRef.current = {
      input(data) {
        if (ws?.readyState !== WebSocket.OPEN) return false;
        claimForInteraction();
        return sendInput(data);
      },
      paste(data) {
        if (ws?.readyState !== WebSocket.OPEN) return false;
        claimForInteraction();
        pasteAccepted = true;
        try {
          // xterm adds bracketed-paste markers only when the foreground app
          // enabled that mode. Without it, embedded newlines remain live input.
          term.paste(data);
          return pasteAccepted;
        } catch {
          return false;
        } finally {
          pasteAccepted = null;
        }
      },
      focus: () => term.focus(),
      setFontSize(size) {
        fontSizeRef.current = size;
        term.options.fontSize = size;
        fitToBox();
        sendResize();
      },
      fit() {
        fitToBox();
        sendResize();
      },
    };

    fitSharedSizeRef.current = () => {
      fitToBox();
      sendResize("active");
    };

    function connect() {
      if (closed) return;
      setState("connecting");
      claimed = null; // a new socket has sent nothing
      try {
        ws = new WebSocket(url);
      } catch {
        // The constructor throws on a URL it will not even try, where every
        // other failure is a `close`; uncaught, that unmounts the whole app.
        // Treated as a daemon that cannot be reached, on the same backoff.
        ws = null;
        setState("offline");
        reconnectTimeoutId = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 10000);
        return;
      }
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        setState("open");
        backoff = 500;
        fitToBox();
        sendResize();
      };
      ws.onmessage = (ev) => {
        if (closed) return;
        if (ev.data instanceof ArrayBuffer) {
          term.write(new Uint8Array(ev.data));
        } else if (parseServerText(ev.data)?.type === "exit") {
          setState("exited");
          closed = true;
          ws?.close();
        }
      };
      ws.onclose = async () => {
        if (closed) return;
        keyboard?.reset();
        term.textarea?.blur();
        setState("offline");
        const kind = await classifyClose(serverRef.current, sessionId);
        if (closed) return;
        if (kind === "retry") {
          reconnectTimeoutId = setTimeout(connect, backoff);
          backoff = Math.min(backoff * 2, 10000);
        } else {
          closed = true;
          setState(kind);
        }
      };
    }
    connect();

    // Shift+Enter: xterm.js has no CSI-u encoder, so it emits a bare \r that is
    // indistinguishable from Enter. Intercept at the DOM capture phase — before
    // the event reaches xterm.js's textarea — and send the extended-key
    // sequence ourselves. tmux forwards it via terminal-features xterm*:extkeys.
    let suppressNextCR = false;
    const captureContainer = containerRef.current!;
    const shiftEnterCapture = (e: KeyboardEvent) => {
      claimForInteraction();
      if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        // Belt-and-braces: if the keypress still produces onData, drop that \r.
        suppressNextCR = true;
        setTimeout(() => {
          suppressNextCR = false;
        }, 0);
        if (ws?.readyState === WebSocket.OPEN) ws.send(encoder.encode("\x1b[13;2u"));
      }
    };
    captureContainer.addEventListener("keydown", shiftEnterCapture, true);

    // Browser gestures are the evidence of a human at this tile. xterm's
    // onData cannot provide that evidence because it also carries automatic
    // terminal-protocol replies generated while parsing server output.
    const claimInteractionCapture = () => claimForInteraction();
    captureContainer.addEventListener("paste", claimInteractionCapture, true);
    const pointerDown = keyboard?.pointerDown ?? claimInteractionCapture;
    captureContainer.addEventListener("pointerdown", pointerDown, true);
    captureContainer.addEventListener("wheel", claimInteractionCapture, true);

    // Image paste/drop: upload to this tile's daemon and paste the saved path
    // (see upload.ts). Registered after the claim listener so stopping
    // propagation here still lets the paste count as interaction. Uploads
    // chain so several images land in the order they were given.
    let disposed = false;
    let uploadChain = Promise.resolve();
    let noteTimeoutId: ReturnType<typeof setTimeout> | null = null;
    function showNote(note: string | null, clearAfterMs?: number) {
      if (disposed) return;
      if (noteTimeoutId) clearTimeout(noteTimeoutId);
      noteTimeoutId = clearAfterMs ? setTimeout(() => !disposed && setUploadNote(null), clearAfterMs) : null;
      setUploadNote(note);
    }
    function insertImages(files: File[]) {
      uploadChain = uploadChain.then(async () => {
        showNote(files.length > 1 ? `uploading ${files.length} images…` : "uploading image…");
        try {
          const paths: string[] = [];
          for (const file of files) paths.push(await uploadImage(serverRef.current, file));
          if (disposed) return;
          // One paste per path: path-accepting programs recognise a paste
          // that is exactly one file path.
          let ok = true;
          paths.forEach((path, i) => {
            if (i > 0) ok = operationsRef.current.paste(" ") && ok;
            ok = operationsRef.current.paste(quotePath(path)) && ok;
          });
          showNote(ok ? null : "terminal not connected — image not pasted", ok ? undefined : 5000);
        } catch (e) {
          showNote(`image upload failed: ${errorText(e)}`, 5000);
        }
      });
    }
    const imagePasteCapture = (e: ClipboardEvent) => {
      const files = imageFiles(e.clipboardData);
      if (files.length === 0) return; // text paste: xterm handles it
      e.preventDefault();
      e.stopImmediatePropagation();
      insertImages(files);
    };
    captureContainer.addEventListener("paste", imagePasteCapture, true);
    const fileDragOver = (e: DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault(); // allow the drop; otherwise the browser opens the file
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const fileDrop = (e: DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      claimForInteraction();
      const files = imageFiles(e.dataTransfer);
      if (files.length === 0) {
        showNote("only png, jpeg, gif, or webp images can be dropped", 5000);
        return;
      }
      // A drop doesn't move focus, but the path lands here — so must the
      // keystrokes that follow it, not whichever tile had focus before.
      term.focus();
      insertImages(files);
    };
    captureContainer.addEventListener("dragover", fileDragOver, true);
    captureContainer.addEventListener("drop", fileDrop, true);

    const disposeMouse = installTerminalMouse(term);

    // Copy-on-select, so a drag is the whole gesture — no Cmd/Ctrl+C. Deferred
    // to the end of the drag: onSelectionChange fires per mousemove, and each
    // write would race the last. Empty selections are skipped so clearing one
    // doesn't wipe the clipboard.
    let copyTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const selectionSub = term.onSelectionChange(() => {
      if (copyTimeoutId) clearTimeout(copyTimeoutId);
      setSelection("");
      copyTimeoutId = setTimeout(() => {
        const text = selectedText(term);
        setSelection(text);
        // Insecure contexts (plain-http dev on a phone) have no clipboard API.
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
      }, 150);
    });

    // Cmd/Ctrl+C copies xterm's own serialization of the selection, which
    // breaks a tmux-wrapped line at every row edge. Same rewrite as above,
    // applied before the browser reads the clipboard.
    const copyCapture = (e: ClipboardEvent) => {
      const text = selectedText(term);
      if (!text) return;
      e.clipboardData?.setData("text/plain", text);
      e.preventDefault();
      e.stopPropagation(); // xterm's own copy listener would overwrite text/plain
    };
    captureContainer.addEventListener("copy", copyCapture, true);

    // Focusing this terminal claims the window size at our dims — the cheap way
    // to reclaim a window some other client shrank, without having to type.
    // Deliberate input gestures claim it through claimForInteraction too.
    // Only a focus the user caused counts: a machine waking with this tab
    // frontmost re-fires focus on the element that already had it, and a claim
    // from there resizes the window under whoever is really typing. Browsers
    // without userActivation (and jsdom) keep the unconditional behaviour.
    const claimOnFocus = () => {
      if (sizePolicy !== "follow-input" || pendingFocus.current) return;
      const activation = navigator.userActivation as UserActivation | undefined;
      if (activation && !activation.isActive) return;
      sendResize("active");
    };
    captureContainer.addEventListener("focusin", claimOnFocus);
    // Whatever happens while focus is elsewhere, the first gesture back claims.
    const forgetClaim = () => {
      claimed = null;
    };
    captureContainer.addEventListener("focusout", forgetClaim);
    window.addEventListener("blur", forgetClaim);

    const dataSub = term.onData((data) => {
      if (suppressNextCR && data === "\r") {
        suppressNextCR = false;
        return;
      }
      sendInput(data);
    });
    // A splitter drag moves this tile's box every frame; defer to one refit on
    // release instead of reflowing xterm and resizing the PTY per frame.
    // Only a phone keyboard opening after a tap can claim during reflow.
    let reflowPending = false;
    const reflow = () => {
      fitToBox();
      sendResize(keyboard?.reflow());
    };
    const ro = new ResizeObserver(() => {
      // Before the refit, so a tile coming back is fitted with the renderer it
      // will be drawn by. Swapping renderers sends nothing to the daemon.
      syncRenderer();
      if (isReflowHeld()) {
        reflowPending = true;
        return;
      }
      reflow();
    });
    ro.observe(containerRef.current!);
    const unsubscribeReflow = onReflowRelease(() => {
      if (!reflowPending) return;
      reflowPending = false;
      reflow();
    });
    // Re-sync dims after the tab comes back without claiming ownership.
    const resyncSize = () => sendResize();
    // Not when the tab is the one going away: another tab of this browser is
    // the same client to the Arbiter, so a resize from here would be the
    // owner's and put the shared window at the dims of a tab nobody can see.
    // The claim is still forgotten, as for any other loss of focus.
    const resyncOnVisible = () => {
      if (document.visibilityState === "hidden") {
        keyboard?.reset();
        forgetClaim();
      } else resyncSize();
    };
    window.addEventListener("focus", resyncSize);
    document.addEventListener("visibilitychange", resyncOnVisible);

    return () => {
      operationsRef.current = inertTerminalOperations;
      closed = true;
      if (reconnectTimeoutId) clearTimeout(reconnectTimeoutId);
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.close();
      }
      captureContainer.removeEventListener("keydown", shiftEnterCapture, true);
      captureContainer.removeEventListener("paste", claimInteractionCapture, true);
      captureContainer.removeEventListener("pointerdown", pointerDown, true);
      captureContainer.removeEventListener("wheel", claimInteractionCapture, true);
      disposed = true;
      if (noteTimeoutId) clearTimeout(noteTimeoutId);
      captureContainer.removeEventListener("paste", imagePasteCapture, true);
      captureContainer.removeEventListener("dragover", fileDragOver, true);
      captureContainer.removeEventListener("drop", fileDrop, true);
      disposeMouse();
      if (copyTimeoutId) clearTimeout(copyTimeoutId);
      selectionSub.dispose();
      linkProvider?.dispose();
      fileLinkRegistration.dispose();
      fileLinks.dispose();
      captureContainer.removeEventListener("copy", copyCapture, true);
      captureContainer.removeEventListener("focusin", claimOnFocus);
      captureContainer.removeEventListener("focusout", forgetClaim);
      window.removeEventListener("blur", forgetClaim);
      dataSub.dispose();
      ro.disconnect();
      unsubscribeReflow();
      window.removeEventListener("focus", resyncSize);
      document.removeEventListener("visibilitychange", resyncOnVisible);
      fitSharedSizeRef.current = () => {};
      disposeAndroidInput();
      disposeTouchScroll();
      if (webglRetryId) clearTimeout(webglRetryId);
      // term.dispose() takes the addon with it; only the context needs help.
      const canvases = Array.from(term.element?.querySelectorAll("canvas") ?? []);
      term.dispose();
      if (webgl) loseWebglContexts(canvases);
    };
  }, [url, sessionId, retryNonce, sizePolicy, touchScrollback]);

  const fitButton = sizePolicy === "passive" && (
    <button
      className="fit-session-button"
      aria-label="Fit session to phone"
      disabled={state !== "open"}
      onClick={() => {
        fitSharedSizeRef.current();
      }}
    >
      Fit
    </button>
  );

  return (
    <div className="terminal-tile" style={{ position: "relative", height: "100%" }}>
      <div
        ref={containerRef}
        inert={state !== "open"}
        className={touchScrollback ? "touch-scrollback" : undefined}
        style={{ height: "100%" }}
      />
      {controlsSlot && fitButton ? createPortal(fitButton, controlsSlot) : fitButton}
      {selection && state === "open" && <CopyClean selection={selection} onlyIfChanged />}
      {uploadNote && (
        <div className="upload-note" role="status">
          {uploadNote}
        </div>
      )}
      {state === "connecting" && <div className="overlay">connecting…</div>}
      {state === "offline" && <div className="overlay">daemon unreachable — retrying…</div>}
      {state === "exited" && (
        <div className="overlay">
          session ended <button onClick={onClose}>dismiss</button>
        </div>
      )}
      {state === "missing" && (
        <div className="overlay">
          session not found on this daemon <button onClick={onClose}>dismiss</button>
        </div>
      )}
      {state === "auth" && (
        <div className="overlay">
          not logged in — log in, then <button onClick={() => setRetryNonce((n) => n + 1)}>reconnect</button>
        </div>
      )}
    </div>
  );
});

export default TerminalTile;
