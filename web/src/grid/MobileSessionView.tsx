import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { del, dismissSession, type FileTarget } from "../api";
import type { Server } from "../servers";
import TerminalTile, { type TerminalHandle } from "../term/TerminalTile";
import MobileCompose from "./MobileCompose";
import MobileFontSizeControl from "./MobileFontSizeControl";
import MobileKeyBar from "./MobileKeyBar";
import MobileSessionCreator from "./MobileSessionCreator";
import type { GitAdviceTarget } from "./gitAdvice";
import GitAdviceDialog from "./GitAdviceDialog";
import GitAdviceMark from "./GitAdviceMark";
import PaneTextReader from "./PaneTextReader";
import RefreshTerminalButton from "./RefreshTerminalButton";
import FileViewer from "../files/FileViewer";
import { dirTintStyle } from "./dirColor";
import { readMobileFontSize, writeMobileFontSize, type MobileFontSize as MobileFontSizeValue } from "./mobileFontSize";
import type { MobileSession, MobileSelection } from "./mobileModel";
import { reconcileMobileSelection } from "./mobileModel";
import { gitStateTitles, sessionTitle, TrackingMarks } from "./SessionMetadata";
import type { Session, Tool } from "./types";

type OpenFile = { server: Server; sessionId: number; file: FileTarget };

type PaneTextTarget = {
  server: Server;
  sessionId: number;
  title: string;
  trigger: HTMLButtonElement;
};

export default function MobileSessionView({
  servers,
  sessions,
  toolsByServer,
  active = true,
  initialLoading,
  onRefresh,
  hostLabel,
  accentColor,
}: {
  // False while the grid page is mounted but hidden behind Settings.
  active?: boolean;
  servers: Server[];
  sessions: MobileSession[];
  toolsByServer: Record<string, Tool[]>;
  initialLoading: boolean;
  onRefresh: () => void;
  hostLabel?: string;
  accentColor?: string;
}) {
  const [selection, setSelection] = useState<MobileSelection>({ key: null, index: 0 });
  const [fitSlot, setFitSlot] = useState<HTMLElement | null>(null);
  const [controlsSlot, setControlsSlot] = useState<HTMLElement | null>(null);
  const [terminalVersion, setTerminalVersion] = useState(0);
  const [fontSize, setFontSize] = useState(readMobileFontSize);
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [pendingSelectionKey, setPendingSelectionKey] = useState<string | null>(null);
  const [paneTextTarget, setPaneTextTarget] = useState<PaneTextTarget | null>(null);
  const [fileTarget, setFileTarget] = useState<OpenFile | null>(null);
  const [gitAdviceTarget, setGitAdviceTarget] = useState<GitAdviceTarget | null>(null);
  const [terminating, setTerminating] = useState(false);
  const pointerStart = useRef<{ id: number; x: number; y: number } | null>(null);
  const terminalRef = useRef<TerminalHandle | null>(null);
  const newSessionRef = useRef<HTMLButtonElement>(null);
  const restoreNewSessionFocus = useRef(false);

  // Hidden behind Settings, nothing modal stays open: the creator listens for
  // Escape on the window, and a dialog would come back with focus outside it.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) {
      setCreatorOpen(false);
      setPaneTextTarget(null);
      setFileTarget(null);
      setGitAdviceTarget(null);
    }
  }

  useEffect(() => {
    const pendingIndex = pendingSelectionKey ? sessions.findIndex((item) => item.key === pendingSelectionKey) : -1;
    if (pendingIndex >= 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSelection({ key: pendingSelectionKey, index: pendingIndex });
      setPendingSelectionKey(null);
      return;
    }
    // Selection must follow asynchronous session-list changes while retaining
    // the current key when it is still present.
    setSelection((current) => reconcileMobileSelection(current, sessions));
  }, [sessions, pendingSelectionKey]);

  useEffect(() => {
    if (!creatorOpen && restoreNewSessionFocus.current) {
      restoreNewSessionFocus.current = false;
      newSessionRef.current?.focus();
    }
  }, [creatorOpen]);

  function closeCreator() {
    restoreNewSessionFocus.current = true;
    setCreatorOpen(false);
  }

  function created(server: Server, started: Session[]) {
    const first = started[0];
    if (first) setPendingSelectionKey(`${server.id}:${first.id}`);
    closeCreator();
    onRefresh();
  }

  // Mobile always confirms: the terminate control sits a thumb-width from the
  // other header actions, and a mistap here kills a session for good. The
  // desktop `confirmTerminate` preference does not gate it.
  async function terminateSelected(server: Server, sessionId: number) {
    if (!window.confirm(`Terminate session #${sessionId}?`)) return;
    setTerminating(true);
    try {
      await del(server, `/api/sessions/${sessionId}`);
    } catch {
      // Session may already be gone; refresh either way.
    }
    // This view lists running sessions only, so the dead row would never be
    // shown here again; delete it rather than leave it to the daemon's sweep.
    await dismissSession(server, sessionId);
    setTerminating(false);
    onRefresh();
  }

  function onPointerDown(e: PointerEvent) {
    if (!e.isPrimary || pointerStart.current) return;
    if (e.target instanceof Element && e.target.closest("a, button, input, select, textarea")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointerStart.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  }

  function clearPointer(e: PointerEvent, releaseCapture: boolean) {
    const start = pointerStart.current;
    if (!start || start.id !== e.pointerId) return null;
    pointerStart.current = null;
    if (releaseCapture && e.currentTarget.hasPointerCapture?.(start.id)) {
      e.currentTarget.releasePointerCapture?.(start.id);
    }
    return start;
  }

  function moveSelection(offset: number) {
    setSelection((current) => {
      const resolved = reconcileMobileSelection(current, sessions);
      const index = Math.max(0, Math.min(sessions.length - 1, resolved.index + offset));
      return { key: sessions[index]?.key ?? null, index };
    });
  }

  function onPointerUp(e: PointerEvent) {
    const start = clearPointer(e, true);
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy)) return;
    moveSelection(dx < 0 ? 1 : -1);
  }

  function onKeyDown(e: KeyboardEvent) {
    const offsets: Record<string, number> = {
      ArrowDown: -1,
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: 1,
      End: sessions.length,
      Home: -sessions.length,
    };
    const offset = offsets[e.key];
    if (offset === undefined) return;
    e.preventDefault();
    moveSelection(offset);
  }

  const resolvedSelection = reconcileMobileSelection(selection, sessions);
  const selected = sessions[resolvedSelection.index];
  const selectedKey = selected?.key;

  useEffect(() => {
    terminalRef.current?.setFontSize(fontSize);
  }, [fontSize, selectedKey, terminalVersion]);

  function changeFontSize(size: MobileFontSizeValue) {
    setFontSize(size);
    writeMobileFontSize(size);
  }

  const selectedTitle = selected
    ? `#${selected.session.id} · ${sessionTitle(toolsByServer[selected.server.id], selected.session)}`
    : "";
  const headerStyle =
    selected || accentColor
      ? ({
          ...(selected ? dirTintStyle(selected.session.dir) : {}),
          ...(accentColor ? { "--host-accent": accentColor } : {}),
        } as CSSProperties)
      : undefined;

  return (
    <div className="mobile-session-view">
      <div className="mobile-session-browser" hidden={creatorOpen}>
        <div
          className={`mobile-session-header${accentColor ? " host-accented" : ""}`}
          style={headerStyle}
          onPointerDown={selected ? onPointerDown : undefined}
          onPointerUp={selected ? onPointerUp : undefined}
          onPointerCancel={selected ? (event) => clearPointer(event, true) : undefined}
          onLostPointerCapture={
            selected
              ? (event) => {
                  if (pointerStart.current?.id === event.pointerId) pointerStart.current = null;
                }
              : undefined
          }
        >
          <div
            className="mobile-session-selector"
            role={selected ? "slider" : undefined}
            tabIndex={selected ? 0 : undefined}
            aria-label={selected ? "Active session" : undefined}
            aria-valuemin={selected ? 1 : undefined}
            aria-valuemax={selected ? sessions.length : undefined}
            aria-valuenow={selected ? resolvedSelection.index + 1 : undefined}
            aria-valuetext={
              selected ? `Session ${resolvedSelection.index + 1} of ${sessions.length}: ${selectedTitle}` : undefined
            }
            onKeyDown={selected ? onKeyDown : undefined}
          >
            {hostLabel && <span className="mobile-host-label">@{hostLabel}</span>}
            {selected && (
              <>
                <span className="mobile-session-title">{selectedTitle}</span>
                <span className="mobile-session-context">
                  {selected.session.gitState && (
                    <span className="mobile-session-branch">
                      <span
                        className={`git-dot git-dot-${selected.session.gitState}`}
                        title={gitStateTitles[selected.session.gitState]}
                      />
                      <span className="tile-branch-name">{selected.session.branch}</span>
                      <TrackingMarks session={selected.session} />
                    </span>
                  )}
                  <span className="mobile-session-dir" title={selected.session.dir}>
                    {selected.session.dir}
                  </span>
                </span>
                <span className="mobile-session-position">
                  {resolvedSelection.index + 1}/{sessions.length}
                </span>
              </>
            )}
          </div>
          <div className="mobile-session-actions">
            <button
              ref={newSessionRef}
              className="mobile-new-session"
              type="button"
              aria-label="New session"
              onClick={() => setCreatorOpen(true)}
            >
              +
            </button>
            {selected && (
              <GitAdviceMark serverId={selected.server.id} session={selected.session} onOpen={setGitAdviceTarget} />
            )}
            {selected && (
              <button
                type="button"
                aria-label={`Read text from session ${selected.session.id}`}
                onClick={(event) => {
                  setPaneTextTarget({
                    server: selected.server,
                    sessionId: selected.session.id,
                    title: selectedTitle,
                    trigger: event.currentTarget,
                  });
                }}
              >
                Text
              </button>
            )}
            {selected && !initialLoading && (
              <RefreshTerminalButton
                sessionId={selected.session.id}
                onRefresh={() => setTerminalVersion((version) => version + 1)}
              />
            )}
            {/* Fit remounts with the terminal. A separate slot keeps it ahead of Compose on refresh. */}
            <span className="mobile-terminal-controls" ref={setFitSlot} />
            <span className="mobile-terminal-controls" ref={setControlsSlot} />
            {selected && (
              <button
                className="danger"
                type="button"
                disabled={terminating}
                aria-label={`terminate session ${selected.session.id}`}
                title="terminate session"
                onClick={() => terminateSelected(selected.server, selected.session.id)}
              >
                ✕
              </button>
            )}
            <a className="mobile-settings-link" href="#/settings" aria-label="Settings">
              <span aria-hidden="true">⚙</span>
            </a>
          </div>
        </div>
        {initialLoading ? (
          <div className="mobile-session-empty">Loading sessions…</div>
        ) : !selected ? (
          <div className="mobile-session-empty">
            <span>No sessions are running.</span>
          </div>
        ) : (
          <div className="mobile-terminal">
            <TerminalTile
              ref={terminalRef}
              key={`terminal:${selected.key}:${terminalVersion}`}
              server={selected.server}
              sessionId={selected.session.id}
              // Offered once the session has ended or lost its row; the
              // refresh then drops it from this view, so its row goes too.
              onClose={() => {
                dismissSession(selected.server, selected.session.id).then(() => onRefresh());
              }}
              onOpenFile={(file) => setFileTarget({ server: selected.server, sessionId: selected.session.id, file })}
              sizePolicy="passive"
              controlsSlot={fitSlot}
              touchScrollback
            />
            <MobileCompose key={`compose:${selected.key}`} terminalRef={terminalRef} controlsSlot={controlsSlot} />
            <MobileFontSizeControl controlsSlot={controlsSlot} value={fontSize} onChange={changeFontSize} />
            <MobileKeyBar key={selected.key} terminalRef={terminalRef} />
          </div>
        )}
      </div>
      {creatorOpen && (
        <MobileSessionCreator
          servers={servers}
          initialServerId={selected?.server.id}
          targetServerId={selected?.server.id}
          targetDir={selected?.session.dir ?? null}
          onCancel={closeCreator}
          onLaunched={created}
        />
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
