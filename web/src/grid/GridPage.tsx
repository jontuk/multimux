import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { del, dismissSession, getJSON, putJSON, type FileTarget } from "../api";
import { connectServer, listServers, localServer, removeServer, type Server } from "../servers";
import {
  addTile,
  adoptSizes,
  emptyLayout,
  normalize,
  removeTile,
  removeTilesWhere,
  setCols,
  swapTiles,
  tileKey,
  type Layout,
  type Tile,
} from "./model";
import { tileRect } from "./sizes";
import ColumnStepper from "./ColumnStepper";
import GridDividers from "./GridDividers";
import HeaderLauncher, { type VisibleDir } from "./HeaderLauncher";
import TerminalTile from "../term/TerminalTile";
import { useEvents, type EventsStatus } from "../useEvents";
import { MOBILE_VIEW_QUERY, useMediaQuery } from "../useMediaQuery";
import MobileSessionView from "./MobileSessionView";
import type { GitAdviceTarget } from "./gitAdvice";
import GitAdviceDialog from "./GitAdviceDialog";
import GitAdviceMark from "./GitAdviceMark";
import PaneTextReader from "./PaneTextReader";
import RefreshTerminalButton from "./RefreshTerminalButton";
import FileViewer from "../files/FileViewer";
import { orderMobileSessions } from "./mobileModel";
import type { Session, Tool } from "./types";
import { gitStateTitles, sessionTitle, TrackingMarks } from "./SessionMetadata";
import { dirTintStyle } from "./dirColor";
import DirFilterBar from "./DirFilterBar";
import { cycleSolo, dirButtons, effectiveDirs, filterLayout, selectedDirs, setSelectedDirs } from "./dirFilter";
import { endedTileKeys } from "./endedSessions";
import { applyOverlay, orderOf, seedOverlay, setViewOverlay, swapOrder, viewOverlay, type Overlay } from "./viewLayout";

type OpenFile = { server: Server; sessionId: number; file: FileTarget };

type PaneTextTarget = {
  server: Server;
  sessionId: number;
  title: string;
  trigger: HTMLButtonElement;
};

function isLayout(v: unknown): v is Layout {
  return !!v && typeof v === "object" && "shape" in v && "tiles" in v;
}

// Hooks can't be called in a loop, so each distinct server gets its own bridge component.
function EventsBridge({
  server,
  onEvent,
  onStatus,
}: {
  server: Server;
  onEvent: (server: Server, type: string) => void;
  onStatus: (s: EventsStatus) => void;
}) {
  useEvents(server, (type) => onEvent(server, type), onStatus);
  return null;
}

const statusMessages: Record<Exclude<EventsStatus, "open">, string> = {
  "auth-expired": "not logged in — your session is stale (daemon restarted or data dir changed). Reload to log in.",
  forbidden: "daemon refused access — setup may still be pending on that machine.",
  "ws-blocked": "API reachable but WebSockets are blocked — the daemon does not allow this page's origin.",
  unreachable: "daemon unreachable — retrying.",
};

// GitHub octicon "mark-github" (MIT-licensed by GitHub).
function GitHubIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

// The tile title, double-click-to-rename. The tile header's own double-click
// maximizes the tile, so the handlers here stop propagation; the input also
// tells the page to drop `draggable` on the tile, or the browser's drag
// intercepts text selection inside it.
function TileTitle({
  sessionId,
  text,
  label,
  onEditingChange,
  onRename,
}: {
  sessionId: number;
  text: string;
  label: string;
  onEditingChange: (editing: boolean) => void;
  onRename: (label: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  const stop = (draftValue: string | null) => {
    setDraft(null);
    onEditingChange(false);
    if (draftValue !== null && draftValue.trim() !== label) onRename(draftValue.trim());
  };

  if (draft === null) {
    return (
      <span
        className="tile-title"
        title="double-click to rename"
        onDoubleClick={(e) => {
          e.stopPropagation();
          setDraft(label);
          onEditingChange(true);
        }}
      >
        #{sessionId} · {text}
      </span>
    );
  }
  return (
    <input
      className="tile-title tile-title-input"
      aria-label={`rename session ${sessionId}`}
      autoFocus
      // 64 UTF-16 code units, conservative against the server's 64-*rune* cap
      // (astral-plane characters, e.g. emoji, are 2 code units here but 1
      // rune server-side) — the UI can only be stricter, never send a label
      // the server would reject for length.
      maxLength={64}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onDoubleClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => stop(draft)}
      onKeyDown={(e) => {
        if (e.key === "Enter") stop(draft);
        else if (e.key === "Escape") stop(null);
      }}
    />
  );
}

export default function GridPage({
  active = true,
  headerSlot = null,
  confirmTerminate = false,
  hostLabel,
  accentColor,
}: {
  // False while another route (Settings) is showing over a grid that stays
  // mounted: the page is display:none, its header controls are unmounted, and
  // its window-level shortcuts are off.
  active?: boolean;
  headerSlot?: HTMLElement | null;
  // Off by default: terminating is one click unless the user opts in.
  confirmTerminate?: boolean;
  hostLabel?: string;
  accentColor?: string;
}) {
  const [layout, setLayout] = useState<Layout>(emptyLayout());
  const [sessionsByServer, setSessionsByServer] = useState<Record<string, Session[]>>({});
  const [toolsByServer, setToolsByServer] = useState<Record<string, Tool[]>>({});
  const [statusByServer, setStatusByServer] = useState<Record<string, EventsStatus>>({});
  const [layoutSettled, setLayoutSettled] = useState(false);
  const [settledSessionServers, setSettledSessionServers] = useState<Set<string>>(() => new Set());
  const [loadedSessionServers, setLoadedSessionServers] = useState<Set<string>>(() => new Set());
  // Per server, the session-list request in flight, if any. A refresh asked
  // for while one is out is folded into a single follow-up (queued, settling
  // the initial load if any folded caller asked to), so a burst of events
  // costs at most two requests and responses can never land out of order.
  const sessionFetches = useRef<Record<string, { queued: boolean; settle: boolean }>>({});
  // Ephemeral: which tile fills the viewport (tile key), or null for grid view.
  const [maximizedKey, setMaximizedKey] = useState<string | null>(null);
  // Changing only the terminal's key gives it a fresh xterm and tmux attach,
  // just like removing and reopening the tile, without touching the layout.
  const [terminalVersions, setTerminalVersions] = useState<Record<string, number>>({});
  // Focus a newly launched or refreshed terminal so the user can type
  // immediately. Only the freshly mounted terminal reads this.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  // Tile key of the session the user is working in — last tile to take focus,
  // and it stays after focus leaves the grid entirely (clicking the launcher
  // must not un-answer "which session am I in?"). Feeds the launcher, so
  // "+ New" opens where the user already is.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  // Tile key whose title is being renamed; the tile drops `draggable` while it
  // is, so the drag doesn't eat text selection in the input.
  const [editingKey, setEditingKey] = useState<string | null>(null);
  // State (not a per-render listServers() call) so the array identity is
  // stable across re-renders and the events sockets don't churn; refreshed
  // explicitly after reconnect/remove changes the stored list.
  const [servers, setServers] = useState(() => listServers());
  const [paneTextTarget, setPaneTextTarget] = useState<PaneTextTarget | null>(null);
  const [fileTarget, setFileTarget] = useState<OpenFile | null>(null);
  const [gitAdviceTarget, setGitAdviceTarget] = useState<GitAdviceTarget | null>(null);

  // Leaving for Settings and coming back no longer remounts this page, so what
  // Settings can change has to be picked up here. The server list lives in
  // localStorage and nothing announces a change to it; re-reading it also
  // re-runs the per-server effect below, which refetches each daemon's tools
  // (no hub event covers those) and sessions. A removed server loses its
  // events socket and its tiles' terminals, an added one gains them. Tool and
  // dir lists in the launcher are refetched because the header controls remount
  // (see the render). Sockets are keyed on URL strings, so servers that did not
  // change keep theirs. On the way out, a modal left open would come back
  // with focus nowhere inside it, so it is closed. Coming back focuses nothing,
  // as a fresh mount did not — and focusing a terminal from here would claim
  // the shared window size with nobody having touched it.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (active) setServers(listServers());
    else {
      setPaneTextTarget(null);
      setFileTarget(null);
      setGitAdviceTarget(null);
    }
  }

  // Browser-local view filter: the directory (or directories) shown on their
  // own, or null for all of them. Not persisted server-side and never written
  // into the layout.
  const [selected, setSelected] = useState<string[] | null>(() => selectedDirs());

  // The soloed directory's own arrangement — columns, splitter sizes and tile
  // order. Mirrors localStorage so a re-render does not re-read it; null means
  // no solo is in effect, or the soloed directory has not been arranged yet
  // and renders exactly as the stored layout does.
  const [overlay, setOverlay] = useState<Overlay | null>(null);

  // A click on an unselected directory solos that directory; a click on an
  // already soloed directory when multiple are selected solos it; a click
  // on the sole selected directory returns to showing every directory.
  const toggleDir = useCallback((path: string) => {
    setSelected((prev) => (prev?.length === 1 && prev[0] === path ? null : [path]));
  }, []);

  // Add a directory to the currently selected directories.
  const addDir = useCallback((path: string) => {
    setSelected((prev) => (prev ? (prev.includes(path) ? prev : [...prev, path]) : [path]));
  }, []);

  // Show a directory that is not selected, by clearing the selection rather
  // than moving it: attaching or launching from an empty tile asks for that
  // tile to be visible, not for everything else on screen to silently change.
  // Written as a state updater — the only place allowed to decide — so a stale
  // read of `selected` in a handler's closure cannot re-solo something.
  const showDir = useCallback((path: string) => {
    setSelected((prev) => (prev === null || prev.includes(path) ? prev : null));
  }, []);

  // The updaters above stay pure — StrictMode runs them twice — so the side
  // effect of a changed selection lives here: persist the selection. The
  // overlay is loaded from `activeSolo` below, not here, because a stored path
  // whose directory has no button is not in effect and must not load an
  // arrangement.
  useEffect(() => {
    setSelectedDirs(selected);
  }, [selected]);

  // Mirrors `layout` so edits always build on the newest state, not the state
  // captured when a handler's closure was created.
  const layoutRef = useRef(layout);
  // The `.grid` container: divider drags read its box to convert pixel deltas
  // into fractions.
  const gridRef = useRef<HTMLDivElement>(null);

  // A maximized tile that leaves the layout (removed, terminated, server-side
  // layout change) must not leave the page stuck fullscreen — or re-maximize
  // if the same session is later re-added.
  const adoptLayout = useCallback((l: Layout) => {
    layoutRef.current = l;
    setLayout(l);
    setMaximizedKey((k) => (k && !l.tiles.some((t) => t && tileKey(t) === k) ? null : k));
  }, []);

  // At most one layout PUT in flight; edits made during a write coalesce into
  // `pendingWrite` so the newest layout is always the last one persisted.
  const pendingWrite = useRef<Layout | null>(null);
  const writeInFlight = useRef(false);
  const flushLayout = useCallback(function flush() {
    if (writeInFlight.current || pendingWrite.current === null) return;
    const l = pendingWrite.current;
    pendingWrite.current = null;
    writeInFlight.current = true;
    putJSON(localServer(), "/api/layout", l)
      .catch(() => {})
      .then(() => {
        writeInFlight.current = false;
        flush();
      });
  }, []);

  // Bumped by every local edit, so a layout fetch can tell whether one landed
  // while it was out.
  const layoutEditSerial = useRef(0);

  const persist = useCallback(
    (update: (prev: Layout) => Layout) => {
      const next = update(layoutRef.current);
      layoutEditSerial.current++;
      adoptLayout(next);
      pendingWrite.current = next;
      flushLayout();
    },
    [adoptLayout, flushLayout],
  );

  // The follow-up must use the server as it is when it goes out — a reconnect
  // may have replaced the token since the first request left.
  const serversRef = useRef(servers);
  useEffect(() => {
    serversRef.current = servers;
  });

  const fetchSessions = useCallback((server: Server, settleInitial: boolean) => {
    const inFlight = sessionFetches.current[server.id];
    if (inFlight) {
      inFlight.queued = true;
      inFlight.settle ||= settleInitial;
      return;
    }
    sessionFetches.current[server.id] = { queued: false, settle: false };
    getJSON<Session[]>(server, "/api/sessions")
      .then((sessions) => {
        setSessionsByServer((prev) => ({ ...prev, [server.id]: sessions }));
        setLoadedSessionServers((prev) => {
          if (prev.has(server.id)) return prev;
          const next = new Set(prev);
          next.add(server.id);
          return next;
        });
      })
      // A failed poll is not "this daemon has no sessions". Dropping the
      // list would take the dir buttons, the quick-add buttons and (since
      // a solo with no button is not in effect) the user's filter with it
      // — and nothing refetches until the next socket event, so a single
      // hiccup while the tab slept used to persist until a reload. Keep
      // the last known list; the status banner is what reports the daemon
      // being out of touch.
      .catch(() => {})
      .finally(() => {
        if (settleInitial) {
          setSettledSessionServers((prev) => {
            const next = new Set(prev);
            next.add(server.id);
            return next;
          });
        }
        const { queued, settle } = sessionFetches.current[server.id];
        delete sessionFetches.current[server.id];
        const latest = serversRef.current.find((s) => s.id === server.id);
        if (queued && latest) fetchSessions(latest, settle);
      });
  }, []);

  // Refetch one server's session list, or every server's when none is named.
  const refreshSessions = useCallback(
    (settleInitial = false, only?: Server) => {
      for (const server of only ? [only] : servers) fetchSessions(server, settleInitial);
    },
    [servers, fetchSessions],
  );

  const renameSession = useCallback(
    (server: Server, sessionId: number, label: string) => {
      // The response and the session_renamed broadcast both land as a refresh;
      // a failure just leaves the old title in place.
      putJSON(server, `/api/sessions/${sessionId}/label`, { label }).then(
        () => refreshSessions(false, server),
        () => refreshSessions(false, server),
      );
    },
    [refreshSessions],
  );

  // An ended session's row outlives it only so a tile can say what ended. Once
  // that tile leaves the grid nothing shows the row again, so it is deleted
  // here rather than left for the daemon's week-long sweep. Safe to call on a
  // guess: the daemon refuses to dismiss a session that is still running.
  const dismissSessions = useCallback(
    (server: Server, sessionIds: number[]) => {
      if (sessionIds.length === 0) return;
      Promise.all(sessionIds.map((id) => dismissSession(server, id))).then(() => refreshSessions(false, server));
    },
    [refreshSessions],
  );

  const refreshLayout = useCallback(
    (settleInitial = false) => {
      const editSerial = layoutEditSerial.current;
      const writing = () => writeInFlight.current || pendingWrite.current !== null;
      const writingAtIssue = writing();
      getJSON<unknown>(localServer(), "/api/layout")
        .then((v) => {
          // An answer can predate a local edit — the edit landed after the
          // request went out, or its PUT had not committed when the daemon
          // answered. Adopting it would undo the edit on screen, and the next
          // edit would build on the stale layout and lose it for good. Our own
          // PUT's layout_changed broadcast brings a fresh fetch afterwards.
          if (writingAtIssue || writing() || editSerial !== layoutEditSerial.current) return;
          // Normalize so layouts persisted before rows were derived still load cleanly.
          if (isLayout(v)) adoptLayout(normalize(v.tiles, v.shape.cols, v.rowSizes, v.colSizes));
        })
        .catch(() => {})
        .finally(() => {
          if (settleInitial) setLayoutSettled(true);
        });
    },
    [adoptLayout],
  );

  const onServerEvent = useCallback(
    (server: Server, type: string) => {
      // "hello" arrives on every (re)connect; the hub drops events for slow
      // subscribers, so a reconnected socket must resync everything. Session
      // events describe only the daemon that sent them, so only it is asked.
      if (type.startsWith("session_") || type === "git_changed" || type === "hello") refreshSessions(false, server);
      if (type === "layout_changed" || type === "hello") refreshLayout();
    },
    [refreshSessions, refreshLayout],
  );

  useEffect(() => {
    refreshLayout(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Refetch per-server data whenever the server list changes (mount, and after
  // a reconnect replaces a token or a dead server is removed).
  useEffect(() => {
    refreshSessions(true);
    for (const server of servers) {
      getJSON<Tool[]>(server, "/api/tools")
        .then((t) => setToolsByServer((prev) => ({ ...prev, [server.id]: t })))
        .catch(() => {});
    }
  }, [servers, refreshSessions]);

  // Events missed while the tab was hidden are never redelivered — the hub
  // drops events for subscribers it can't reach, and a socket that died in the
  // background reconnects on its own schedule. Coming back is the moment the
  // user is looking at the grid, so resync then rather than waiting for the
  // next event to happen to arrive.
  useEffect(() => {
    const resync = () => {
      if (document.visibilityState === "hidden") return;
      refreshSessions();
      refreshLayout();
    };
    document.addEventListener("visibilitychange", resync);
    window.addEventListener("online", resync);
    return () => {
      document.removeEventListener("visibilitychange", resync);
      window.removeEventListener("online", resync);
    };
  }, [refreshSessions, refreshLayout]);

  // Listener only exists while maximized; Escape also reaches the focused
  // terminal (same trade-off as cheep).
  useEffect(() => {
    if (!maximizedKey || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMaximizedKey(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [maximizedKey, active]);

  // Sessions already placed in a tile; each session may only be open once.
  const placed = useMemo(
    () => new Set(layout.tiles.filter((t): t is NonNullable<Tile> => t !== null).map(tileKey)),
    [layout],
  );
  const endedByServer = useMemo(
    () =>
      servers.flatMap((server) => {
        if (!loadedSessionServers.has(server.id)) return [];
        const status = statusByServer[server.id];
        if (status && status !== "open") return [];
        const keys = endedTileKeys(layout, server.id, sessionsByServer[server.id] ?? []);
        return keys.size === 0 ? [] : [{ server, keys }];
      }),
    [layout, loadedSessionServers, servers, sessionsByServer, statusByServer],
  );
  function attachSession(server: Server, sessionId: number) {
    if (placed.has(`${server.id}:${sessionId}`)) return;
    // Attaching a session outside the solo — from the empty-tile dropdown or
    // a quick-add button — would otherwise land the tile and immediately
    // filter it back out, with no sign anything happened.
    const session = (sessionsByServer[server.id] ?? []).find((s) => s.id === sessionId);
    if (session) showDir(session.dir);
    persist((l) => addTile(l, { serverId: server.id, sessionId }));
  }

  function placeSession(server: Server, session: Session) {
    // Launching outside the solo would look like nothing happened.
    showDir(session.dir);
    persist((l) => addTile(l, { serverId: server.id, sessionId: session.id }));
    setFocusKey(`${server.id}:${session.id}`);
    // The terminal's autoFocus raises this too, but only once it has mounted;
    // setting it here means the launcher is already aimed at the new session.
    setActiveKey(`${server.id}:${session.id}`);
    refreshSessions(false, server);
  }

  const sessionFor = useCallback(
    (tile: NonNullable<Tile>) => (sessionsByServer[tile.serverId] ?? []).find((s) => s.id === tile.sessionId),
    [sessionsByServer],
  );

  const dirs = useMemo(() => dirButtons(servers, sessionsByServer), [servers, sessionsByServer]);
  // The directories actually in effect for this render. A stored path whose
  // directory has no button is not in effect this render, so the grid is
  // unfiltered rather than filtered by something the user cannot see. The
  // stored value stays put and comes back when its button does.
  const activeDirs = useMemo(() => effectiveDirs(selected, dirs), [selected, dirs]);
  const activeSet = useMemo(() => (activeDirs ? new Set(activeDirs) : null), [activeDirs]);
  const activeSolo = activeDirs && activeDirs.length === 1 ? activeDirs[0] : null;

  // Load the arrangement for whichever directory is soloed. A directory with
  // no stored overlay reads null and renders as the stored layout does.
  useEffect(() => {
    setOverlay(activeSolo === null ? null : viewOverlay(activeSolo));
  }, [activeSolo]);

  // Where "+ New" should aim. The server dropdown defaults to the focused
  // tile's server, since an identical path on another daemon is a different
  // machine's directory.
  const activeTile = useMemo(
    () => layout.tiles.find((t): t is NonNullable<Tile> => t !== null && tileKey(t) === activeKey),
    [layout, activeKey],
  );
  const targetServerId = activeTile ? activeTile.serverId : null;

  // Ctrl+Alt+←/→ rotates the solo through the filter bar, Ctrl+Alt+0 clears it.
  // Ctrl+Alt is the one modifier pair left free: plain Alt+arrow is browser
  // back/forward, Cmd+arrow is line-start/end in the shell, and both reach the
  // terminal. Listened for in the capture phase at the window and stopped
  // there, so a focused xterm.js never also sees the keypress (same trick as
  // TerminalTile's Shift+Enter interception, one layer up). Digit0 is read off
  // `code`: with Alt held, macOS reports `key` as "º". Off while the page is
  // hidden behind Settings: the capture-phase stop would otherwise swallow the
  // keypress from whatever Settings field has focus.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (paneTextTarget || gitAdviceTarget || fileTarget) return;
      if (!e.ctrlKey || !e.altKey || e.metaKey || e.shiftKey) return;
      let next: string | null;
      if (e.key === "ArrowRight") next = cycleSolo(activeSolo, dirs, 1);
      else if (e.key === "ArrowLeft") next = cycleSolo(activeSolo, dirs, -1);
      else if (e.code === "Digit0") next = null;
      else return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      setSelected(next ? [next] : null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, activeSolo, dirs, fileTarget, gitAdviceTarget, paneTextTarget]);

  // With a dir filter in effect a tile shows iff its session's directory is
  // in the selection, whatever the session's status — an ended session in a
  // selected directory still needs its dismiss button. A tile whose session is
  // unknown (server removed, sessions not loaded yet) has no directory to match
  // and so hides; the selected directory has a button on screen by
  // construction, so the way back is always one click.
  const { view: packed, map: packedMap } = useMemo(
    () =>
      filterLayout(layout, (tile) => {
        if (activeSet === null) return true;
        const dir = sessionFor(tile)?.dir;
        return dir !== undefined && activeSet.has(dir);
      }),
    [layout, activeSet, sessionFor],
  );
  // A soloed directory renders through its overlay: tiles reordered, columns
  // and sizes taken from the overlay, and `map` rebuilt to follow the tiles.
  // normalize (inside applyOverlay) drops any track array whose count no
  // longer matches, so a session arriving or leaving heals the sizes.
  const { view, map } = useMemo(() => applyOverlay(packed, packedMap, overlay), [packed, packedMap, overlay]);
  // Index in the stored layout for a slot on screen. Empty view slots have no
  // counterpart while soloed, so drops onto them are ignored below.
  const realIndex = (i: number): number | undefined => (activeDirs !== null ? map[i] : i);

  // The tiles the solo filtered out, with their index in the stored layout.
  // They are still rendered below, just hidden: unmounting one disposes its
  // xterm and kills the session's `tmux attach-session`, so every solo switch —
  // and every Ctrl+Alt+arrow step through the ring — would respawn and redraw
  // whatever it landed on. They carry the same tileKey as when visible, so
  // React moves the existing node back into place instead of rebuilding it.
  const offscreen = useMemo(() => {
    if (activeDirs === null) return [];
    const shown = new Set(view.tiles.filter((t): t is NonNullable<Tile> => t !== null).map(tileKey));
    return layout.tiles
      .map((tile, real) => ({ tile, real }))
      .filter((e): e is { tile: NonNullable<Tile>; real: number } => e.tile !== null && !shown.has(tileKey(e.tile)));
  }, [layout, view, activeDirs]);

  // Presentation edits made under a solo belong to that directory, not to the
  // stored layout — that is what keeps the unfiltered grid from being
  // rearranged by an edit the user made inside a filtered view. The first such
  // edit seeds an overlay from what is on screen. `persist` is false for a
  // drag in progress: only the committed value is worth writing to storage.
  const editOverlay = (update: (o: Overlay) => Overlay, persistEdit = true) => {
    if (activeSolo === null) return;
    const next = update(overlay ?? seedOverlay(view));
    if (persistEdit) setViewOverlay(activeSolo, next);
    setOverlay(next);
  };

  async function terminateSession(server: Server, sessionId: number, tileIndex: number) {
    if (confirmTerminate && !window.confirm(`Terminate session #${sessionId}?`)) return;
    try {
      await del(server, `/api/sessions/${sessionId}`);
    } catch {
      // Session may already be gone; drop the tile either way.
    }
    persist((l) => removeTile(l, tileIndex));
    dismissSessions(server, [sessionId]);
  }

  // Drop a tile whose session has ended, and the session's row with it.
  function dismissTile(server: Server, sessionId: number, tileIndex: number) {
    persist((l) => removeTile(l, tileIndex));
    dismissSessions(server, [sessionId]);
  }

  // "−" only takes a session off the grid: a running one stays attachable from
  // the unplaced list, so its row is kept. An ended one has nowhere else to
  // show, which makes this the same as dismissing it.
  function removeFromGrid(server: Server, session: Session | undefined, tileIndex: number) {
    if (session && session.status !== "running") dismissTile(server, session.id, tileIndex);
    else persist((l) => removeTile(l, tileIndex));
  }

  // Close a whole directory: every running session in it, on every server,
  // whether or not it has a tile. The pill's count is what the user is acting
  // on, and that count is over running sessions — a dead one is not something
  // to terminate.
  async function closeDir(path: string) {
    const doomed = servers.flatMap((server) =>
      (sessionsByServer[server.id] ?? [])
        .filter((sess) => sess.status === "running" && sess.dir === path)
        .map((sess) => ({ server, id: sess.id })),
    );
    if (doomed.length === 0) return;
    if (confirmTerminate && !window.confirm(`Terminate ${doomed.length} session(s) in ${path}?`)) return;
    // A session may already be gone; drop its tile either way. Each row goes
    // with its session — see dismissSessions.
    await Promise.all(
      doomed.map(({ server, id }) =>
        del(server, `/api/sessions/${id}`)
          .catch(() => {})
          .then(() => dismissSession(server, id)),
      ),
    );
    const keys = new Set(doomed.map(({ server, id }) => tileKey({ serverId: server.id, sessionId: id })));
    // One layout write for the batch, not one per session.
    persist((l) => removeTilesWhere(l, (t) => keys.has(tileKey(t))));
    // The directory is about to lose its button, and a selection with no button
    // is not in effect anyway — remove it rather than leave it in storage to
    // reappear if the directory ever comes back.
    setSelected((prev) => {
      if (!prev) return null;
      const next = prev.filter((p) => p !== path);
      return next.length > 0 ? next : null;
    });
    refreshSessions();
  }

  // Sessions running on some server but not shown in any tile. Dead sessions
  // stay in /api/sessions until dismissed — offering those would attach a tile
  // to a tmux session that no longer exists.
  const unplaced = servers.flatMap((server) =>
    (sessionsByServer[server.id] ?? [])
      .filter(
        (sess) =>
          sess.status === "running" &&
          !placed.has(`${server.id}:${sess.id}`) &&
          (activeSet === null || activeSet.has(sess.dir)),
      )
      .map((sess) => ({ server, sess })),
  );

  // Currently visible directories on the grid, offered under the "Current"
  // section in "+ New". Under a dir filter, the filtered directories on every
  // server that has a running session there; otherwise, the directories of
  // all visible tiles. Each is tagged with its server: the launcher keeps only
  // those on the daemon it is aimed at.
  const visibleDirs = useMemo((): VisibleDir[] => {
    const seen = new Set<string>();
    const out: VisibleDir[] = [];
    const add = (serverId: string, dir: string | undefined) => {
      if (!dir || seen.has(`${serverId}\0${dir}`)) return;
      seen.add(`${serverId}\0${dir}`);
      out.push({ serverId, dir });
    };
    if (activeSet !== null) {
      for (const server of servers) {
        for (const sess of sessionsByServer[server.id] ?? []) {
          if (sess.status === "running" && activeSet.has(sess.dir)) add(server.id, sess.dir);
        }
      }
    } else {
      for (const tile of view.tiles) {
        if (tile) add(tile.serverId, sessionFor(tile)?.dir);
      }
    }
    return out;
  }, [activeSet, view.tiles, sessionFor, servers, sessionsByServer]);

  const headerControls = (
    <div className="header-controls">
      <HeaderLauncher
        servers={servers}
        visibleDirs={visibleDirs}
        targetServerId={targetServerId}
        onLaunched={placeSession}
      />
      {/* Shows the grid on screen, so under a dir filter it counts the visible
          tiles. Under a solo the count belongs to that directory's overlay;
          otherwise it is a property of the stored layout. */}
      <ColumnStepper
        cols={view.shape.cols}
        rows={view.shape.rows}
        onChange={(c) =>
          activeSolo !== null ? editOverlay((o) => ({ ...o, cols: c })) : persist((l) => setCols(l, c))
        }
      />
      <DirFilterBar dirs={dirs} selected={activeDirs} onSolo={toggleDir} onAdd={addDir} onClose={closeDir} />
      {unplaced.length > 0 && (
        <div className="unplaced-sessions">
          {unplaced.map(({ server, sess }) => (
            <button
              key={`${server.id}:${sess.id}`}
              className="unplaced-session"
              // Prefixed with the visible text rather than replacing it, so
              // the id and title are still announced and voice control can
              // act on the label the user can see (WCAG 2.5.3).
              aria-label={`#${sess.id} ${sessionTitle(toolsByServer[server.id], sess)} — add to grid — ${sess.dir}${
                servers.length > 1 ? ` on ${server.name}` : ""
              }`}
              title={`add to grid — ${sess.dir}${servers.length > 1 ? ` on ${server.name}` : ""}`}
              onClick={() => attachSession(server, sess.id)}
            >
              + #{sess.id} {sessionTitle(toolsByServer[server.id], sess)}
              <span className="unplaced-session-dir">{sess.dir}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const narrow = useMediaQuery(MOBILE_VIEW_QUERY);
  const mobileSessions = useMemo(
    () => orderMobileSessions(layout, servers, sessionsByServer),
    [layout, servers, sessionsByServer],
  );
  const initialLoading = !layoutSettled || servers.some((server) => !settledSessionServers.has(server.id));
  // One tile. Visible ones are positioned from the view; the ones a solo
  // filtered out are parked with display:none, still mounted. `i` is the slot
  // in the view (what the drag handlers trade in), `real` the index in the
  // stored layout that every mutation must use.
  const renderTile = (tile: Tile, i: number, real: number, hidden: boolean) => {
    // view.rowSizes / view.colSizes are non-null on anything normalize()
    // returned, and every layout in GridPage comes from normalize — hence the
    // `!`.
    const rect = hidden ? null : tileRect(view.shape, view.rowSizes!, view.colSizes!, i);
    const maximized = tile !== null && tileKey(tile) === maximizedKey;
    return (
      <div
        // Identity keys: swapping tiles moves the DOM nodes instead of
        // re-rendering each position with a different session, which would
        // rebuild xterm and reconnect the WebSocket for both tiles. A hidden
        // tile carries the same key, so coming back into view moves the node
        // rather than remounting it.
        key={tile ? tileKey(tile) : `empty-${i}`}
        data-tile-index={hidden ? undefined : i}
        className={`tile${maximized ? " tile-maximized" : ""}`}
        style={
          hidden
            ? { display: "none" }
            : maximized
              ? undefined
              : {
                  position: "absolute",
                  left: `calc(${rect!.left}% + var(--tile-gap) / 2)`,
                  top: `calc(${rect!.top}% + var(--tile-gap) / 2)`,
                  width: `calc(${rect!.width}% - var(--tile-gap))`,
                  height: `calc(${rect!.height}% - var(--tile-gap))`,
                }
        }
        // React's onFocus is focusin, so this catches focus landing anywhere
        // inside the tile — xterm's textarea included.
        onFocus={() => tile && setActiveKey(tileKey(tile))}
        draggable={!hidden && tile !== null && tileKey(tile) !== editingKey}
        onDragStart={(e) => e.dataTransfer.setData("text/tile-index", String(i))}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("text/tile-index")) e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          // Only our own drags: foreign drops yield "" and Number("")
          // is 0, which would silently swap with tile zero.
          const raw = e.dataTransfer.getData("text/tile-index");
          if (!/^\d+$/.test(raw)) return;
          const rawFrom = Number(raw);
          if (rawFrom >= view.tiles.length) return;
          // Under a solo the drag reorders that directory's overlay
          // and the stored layout is left alone; the two views hold
          // their own arrangements. Empty slots are not draggable
          // targets either way.
          if (activeSolo !== null) {
            const keys = orderOf(view);
            if (rawFrom >= keys.length || i >= keys.length || rawFrom === i) return;
            editOverlay((o) => ({ ...o, order: swapOrder(keys, rawFrom, i) }));
            return;
          }
          const from = realIndex(rawFrom);
          const to = realIndex(i);
          // A drop onto an empty slot while filtering has no index in
          // the stored layout; there is nothing to swap with.
          if (from === undefined || to === undefined || from === to) return;
          persist((l) => swapTiles(l, from, to));
        }}
      >
        {tile ? (
          (() => {
            const server = servers.find((s) => s.id === tile.serverId);
            // Never fall back to another server: attaching or terminating
            // would target that server's session with the same id.
            if (!server) {
              return (
                <div className="tile-cell">
                  <div className="tile-header">
                    <span className="tile-title">#{tile.sessionId} · server removed</span>
                    <span className="tile-actions">
                      <button
                        aria-label={`remove session ${tile.sessionId} from grid`}
                        title="remove from grid"
                        onClick={() => persist((l) => removeTile(l, real))}
                      >
                        −
                      </button>
                    </span>
                  </div>
                  <div className="tile-body empty-tile-hint">
                    This session's server was removed. Re-add the server in Settings or remove this tile.
                  </div>
                </div>
              );
            }
            const session = (sessionsByServer[tile.serverId] ?? []).find((s) => s.id === tile.sessionId);
            const key = tileKey(tile);
            return (
              <div className="tile-cell">
                <div
                  className="tile-header"
                  style={session ? dirTintStyle(session.dir) : undefined}
                  onDoubleClick={() => setMaximizedKey((k) => (k === key ? null : key))}
                >
                  <TileTitle
                    sessionId={tile.sessionId}
                    text={sessionTitle(toolsByServer[tile.serverId], session)}
                    label={session?.label ?? ""}
                    onEditingChange={(editing) => setEditingKey(editing ? key : null)}
                    onRename={(label) => renameSession(server, tile.sessionId, label)}
                  />
                  {session && (
                    <span className="tile-dir" title={session.dir}>
                      {session.dir}
                    </span>
                  )}
                  {session?.gitState && (
                    <span className="tile-branch">
                      <span
                        className={`git-dot git-dot-${session.gitState}`}
                        title={gitStateTitles[session.gitState]}
                      />
                      <span className="tile-branch-name">{session.branch}</span>
                      <TrackingMarks session={session} />
                    </span>
                  )}
                  {session && <GitAdviceMark serverId={tile.serverId} session={session} onOpen={setGitAdviceTarget} />}
                  {session?.repoUrl && (
                    <a
                      className="tile-repo-link"
                      href={session.repoUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label="open repository on GitHub"
                      title={session.repoUrl}
                    >
                      <GitHubIcon />
                    </a>
                  )}
                  <span className="tile-actions">
                    {session?.status === "running" && (
                      <button
                        type="button"
                        aria-label={`Read text from session ${session.id}`}
                        title="open pane text"
                        onClick={(event) => {
                          setPaneTextTarget({
                            server,
                            sessionId: session.id,
                            title: `#${session.id} · ${sessionTitle(toolsByServer[tile.serverId], session)}`,
                            trigger: event.currentTarget,
                          });
                        }}
                      >
                        Text
                      </button>
                    )}
                    {session?.status === "running" && (
                      <RefreshTerminalButton
                        sessionId={session.id}
                        onRefresh={() => {
                          setFocusKey(key);
                          setTerminalVersions((versions) => ({ ...versions, [key]: (versions[key] ?? 0) + 1 }));
                        }}
                      />
                    )}
                    <button
                      aria-label={`remove session ${tile.sessionId} from grid`}
                      title="remove from grid"
                      onClick={() => removeFromGrid(server, session, real)}
                    >
                      −
                    </button>
                    <button
                      className="danger"
                      aria-label={`terminate session ${tile.sessionId}`}
                      title="terminate session"
                      onClick={() => terminateSession(server, tile.sessionId, real)}
                    >
                      ✕
                    </button>
                  </span>
                </div>
                {session && session.status !== "running" ? (
                  // Dead sessions must not mount a terminal: the daemon
                  // rejects the attach and the tile would retry forever.
                  <div className="tile-body empty-tile-hint">
                    session ended <button onClick={() => dismissTile(server, tile.sessionId, real)}>dismiss</button>
                  </div>
                ) : (
                  <div className="tile-body">
                    <TerminalTile
                      key={terminalVersions[key] ?? 0}
                      server={server}
                      sessionId={tile.sessionId}
                      autoFocus={key === focusKey}
                      // The terminal only offers its dismiss once the daemon
                      // has said the session ended or has no row at all.
                      onClose={() => dismissTile(server, tile.sessionId, real)}
                      onOpenFile={(file) => setFileTarget({ server, sessionId: tile.sessionId, file })}
                    />
                  </div>
                )}
              </div>
            );
          })()
        ) : (
          <EmptyTile servers={servers} sessionsByServer={sessionsByServer} placed={placed} onAttach={attachSession} />
        )}
      </div>
    );
  };

  return (
    // display:none while inactive, like a tile the dir filter has hidden: out
    // of the tab order and the accessibility tree, and each terminal sees its
    // box go and gives up its WebGL context until the box returns.
    <div className="grid-page" style={active ? undefined : { display: "none" }}>
      {servers.map((s) => (
        <EventsBridge
          key={s.id}
          server={s}
          onEvent={onServerEvent}
          onStatus={(st) => setStatusByServer((prev) => ({ ...prev, [s.id]: st }))}
        />
      ))}
      {servers
        .filter((s) => statusByServer[s.id] && statusByServer[s.id] !== "open")
        .map((s) => (
          <div key={s.id} className="error server-status-banner">
            <b>{s.name}</b>: {statusMessages[statusByServer[s.id] as Exclude<EventsStatus, "open">]}{" "}
            {statusByServer[s.id] === "auth-expired" &&
              (s.id === "local" ? (
                <button onClick={() => window.location.reload()}>Reload</button>
              ) : (
                // A remote server's stored token is dead; reloading would reuse
                // it forever. Offer a fresh token or removing the server.
                <>
                  <button className="primary" onClick={() => connectServer(s, () => setServers(listServers()))}>
                    Reconnect
                  </button>
                  <button
                    className="danger"
                    onClick={() => {
                      removeServer(s.id);
                      setServers(listServers());
                    }}
                  >
                    Remove server
                  </button>
                </>
              ))}
          </div>
        ))}
      {endedByServer.map(({ server, keys }) => {
        const count = keys.size;
        const noun = count === 1 ? "session" : "sessions";
        return (
          <div key={server.id} className="ended-sessions-banner" role="status">
            <span>
              <b>{server.name}</b>: {count} {noun} ended
            </span>
            <button
              className="primary"
              aria-label={`Dismiss all ${count} ended ${noun} on ${server.name}`}
              onClick={() => {
                persist((current) => removeTilesWhere(current, (tile) => keys.has(tileKey(tile))));
                // A tile also counts as ended when its session has no row at
                // all; there is nothing left to dismiss for those.
                dismissSessions(
                  server,
                  (sessionsByServer[server.id] ?? [])
                    .filter(
                      (s) => s.status !== "running" && keys.has(tileKey({ serverId: server.id, sessionId: s.id })),
                    )
                    .map((s) => s.id),
                );
              }}
            >
              Dismiss all
            </button>
          </div>
        );
      })}
      {narrow ? (
        <MobileSessionView
          servers={servers}
          sessions={mobileSessions}
          toolsByServer={toolsByServer}
          active={active}
          initialLoading={initialLoading}
          onRefresh={refreshSessions}
          hostLabel={hostLabel}
          accentColor={accentColor}
        />
      ) : (
        <>
          {/* The header is outside this page's hidden root, so its controls
              are unmounted while inactive. Remounting them on return is also
              what refetches the launcher's tools and dirs after Settings. */}
          {active && (headerSlot ? createPortal(headerControls, headerSlot) : headerControls)}
          <div
            ref={gridRef}
            className="grid"
            style={{
              // Tiles are absolutely positioned rather than laid out by CSS
              // grid: column widths differ per row, which a single grid cannot
              // express, and a row-element-per-row would reparent tiles — which
              // unmounts xterm and reconnects the PTY (see the key comment
              // below).
              position: "relative",
              height: "calc(100vh - 60px)",
            }}
          >
            {/* Visible tiles and the solo's hidden ones are one keyed array,
                not two: React reconciles keys per child slot, so a tile moving
                between two arrays would remount — exactly the teardown the
                hidden tiles exist to avoid. */}
            {[
              ...view.tiles.map((tile: Tile, i: number) => renderTile(tile, i, realIndex(i) ?? i, false)),
              ...offscreen.map(({ tile, real }) => renderTile(tile, real, real, true)),
            ]}
            {/* The dividers hand back the on-screen view with new sizes. Under
                a solo those belong to the overlay; otherwise only the sizes are
                taken — the view is the filtered grid, so adopting it whole
                would drop every hidden tile from the stored layout. */}
            <GridDividers
              layout={view}
              containerRef={gridRef}
              onPreview={(next) =>
                activeSolo !== null
                  ? editOverlay((o) => ({ ...o, rowSizes: next.rowSizes!, colSizes: next.colSizes! }), false)
                  : adoptLayout(adoptSizes(layoutRef.current, next))
              }
              onCommit={(next) =>
                activeSolo !== null
                  ? editOverlay((o) => ({ ...o, rowSizes: next.rowSizes!, colSizes: next.colSizes! }))
                  : persist((l) => adoptSizes(l, next))
              }
            />
          </div>
        </>
      )}
      {gitAdviceTarget && <GitAdviceDialog target={gitAdviceTarget} onClose={() => setGitAdviceTarget(null)} />}
      {paneTextTarget && (
        <PaneTextReader
          server={paneTextTarget.server}
          sessionId={paneTextTarget.sessionId}
          title={paneTextTarget.title}
          open
          onClose={() => setPaneTextTarget(null)}
          trigger={paneTextTarget.trigger}
        />
      )}
      {fileTarget && (
        <FileViewer
          server={fileTarget.server}
          sessionId={fileTarget.sessionId}
          file={fileTarget.file}
          onClose={() => setFileTarget(null)}
        />
      )}
    </div>
  );
}

function EmptyTile({
  servers,
  sessionsByServer,
  placed,
  onAttach,
}: {
  servers: Server[];
  sessionsByServer: Record<string, Session[]>;
  placed: Set<string>;
  onAttach: (server: Server, sessionId: number) => void;
}) {
  const attachable = servers
    .map((s) => ({
      server: s,
      sessions: (sessionsByServer[s.id] ?? []).filter(
        (sess) => sess.status === "running" && !placed.has(`${s.id}:${sess.id}`),
      ),
    }))
    .filter(({ sessions }) => sessions.length > 0);

  if (attachable.length === 0) {
    return <div className="empty-tile empty-tile-hint">＋ New in the header to launch a session</div>;
  }

  return (
    <div className="empty-tile">
      {attachable.map(({ server, sessions }) => (
        <select
          key={server.id}
          className="empty-tile-attach"
          value=""
          onChange={(e) => {
            const id = Number(e.target.value);
            if (id) onAttach(server, id);
          }}
        >
          <option value="" disabled>
            attach session on {server.name}…
          </option>
          {sessions.map((sess) => (
            <option key={sess.id} value={sess.id}>
              {sess.label || sess.tmuxName}
            </option>
          ))}
        </select>
      ))}
    </div>
  );
}
