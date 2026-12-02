# File Viewer Design

## Problem

During coding tasks, the programs running in a tile (Claude Code, compilers,
test runners, build tools) print the paths of files they produced or touched:
`wrote src/config.yaml`, `screenshot saved to out/home.png`,
`internal/server/files.go:42:7: undefined: x`. Today the only way to see one is
to leave the program and `cat`/`open` it in another shell — and for a tile on a
remote daemon, an image cannot be seen at all without copying it off the host.

Multimux already turns `http(s)://` URLs into clickable links
(`web/src/term/links.ts`). This feature does the same for file paths: click a
path in terminal output, see the file — images rendered, text shown with the
referenced line in view.

## Goals

- Paths printed in a tile become clickable when, and only when, they name an
  existing regular file on the tile's daemon.
- Relative paths resolve against where the program printing them is running.
- Clicking opens a modal viewer over the grid: images rendered, text as plain
  monospace with line numbers, scrolled to and highlighting `:line` when the
  path carried one.
- Works identically for local and remote (cross-daemon) tiles.
- On touch devices, file links are reached through the existing **Text**
  reader (`PaneTextReader`), where they are validated up front and open on a
  single tap (see Touch below).

## Non-goals (this round)

- Directory listing / mini file browser. The endpoint and viewer are shaped so
  a listing column can be added to the same overlay later.
- Viewing a file in a grid split or tile (the "4c" option). The viewer is a
  self-contained component so a later tile can host it unchanged.
- Syntax highlighting, Markdown rendering, image zoom/pan beyond fit vs. 1:1.
- Editing, live refresh/tailing, OSC 8 `file://` hyperlinks.
- Rendering HTML or PDF.

## Anti-goals

- **A viewed file's content must never execute on the daemon's origin.** An
  `.html` or `.svg` served inline would run script with the user's session.
  Content is only ever fetched and rendered as data (blob → `<img>`, text →
  `<pre>` text node). Never navigated to, never `innerHTML`.
- **Hover must not hammer the daemon.** Every validation request costs a tmux
  invocation; the browser caches and batches.
- **A read must never hang.** Pointing at a FIFO or device (`/dev/zero`, a named
  pipe a process wrote) must fail fast, not block a handler goroutine.
- No confinement to a "project root". The authenticated user already has a
  shell as this user; a boundary adds friction without adding security
  (README → Security model).

## Approaches considered

**Detection.** (a) Underline every path-shaped token, error on click — cheap,
but terminal output is full of path-shaped noise (`a/b` in prose, `1.2.3`,
`foo.bar` method calls). (b) Ask the daemon which candidates exist before
underlining. **Chosen: (b).** xterm's link provider is async, so one batched
check per hovered row fits naturally.

**Viewer placement.** (a) Modal overlay over the grid. (b) New browser tab —
fails for remote daemons, which authenticate with a bearer token a new tab
cannot carry, and would navigate to the content (violates the first anti-goal).
(c) A split/tile in the grid — better for code alongside the terminal, but
substantial grid-model work (`normalize`, layout sync). **Chosen: (a)**, built
so (c) can reuse the viewer later.

**Listing.** Including a sibling-file column now vs. plain viewer first.
**Chosen: plain viewer first** (user's call).

## Design

### Backend

**Pane working directory.** New `tmuxmgr.Manager.PaneCurrentPath(name string)
(string, error)` running `display-message -p -t <ExactTarget> '#{pane_current_path}'`,
returning `ErrSessionUnavailable` the same way `CapturePaneText` does. tmux
reports the cwd of the pane's foreground process, which is what a program like
Claude Code prints paths relative to.

**Resolution** (shared by both routes), given a requested path `p` and session
row `sess`:

1. `~` or `~/…` → expand against the daemon user's home.
2. Absolute → used as-is, `filepath.Clean`ed.
3. Relative → joined to the pane's current path; if the pane cwd cannot be
   obtained (session not running, tmux error) or the joined path does not
   exist, try `sess.Dir` (the launch dir). First existing wins.

Symlinks are followed. Paths arrive without any `:line:col` suffix; the browser
strips it.

**`GET /api/sessions/{id}/files/stat?p=<path>&p=<path>…`** — batch existence
check for link detection. At most 32 `p` values (400 beyond). One
`PaneCurrentPath` call per request, not per path. Response:

```json
{ "results": [
  { "path": "src/a.png", "resolved": "/home/u/app/src/a.png", "kind": "image", "size": 48213 },
  null
] }
```

`results[i]` corresponds to `p[i]`; `null` means "not an existing regular file"
(missing, directory, device, FIFO, permission denied — the browser does not
need to distinguish). `kind` is `image` | `text` | `binary` (classification
below). `Cache-Control: no-store`.

**`GET /api/sessions/{id}/files/content?p=<path>`** — the file's bytes.

- Open with `O_RDONLY|O_NONBLOCK`, then `fstat` the opened descriptor and
  refuse anything not `IsRegular()` (404 as for missing — no TOCTOU between a
  stat and the open). Directories → 404 too.
- Size caps: images 32 MiB (matches `maxUploadBytes`), text/binary 4 MiB.
  Over the cap → 413 with JSON `{ "error", "size" }` so the viewer can say how
  big it is.
- Headers, always: `X-Content-Type-Options: nosniff`,
  `Content-Disposition: attachment; filename*=…`,
  `Content-Security-Policy: sandbox; default-src 'none'`,
  `Cache-Control: no-store`, plus `X-Resolved-Path` and `X-File-Kind`. Both new
  headers are added to `Access-Control-Expose-Headers` next to `X-Pane-Width`
  (server.go) or cross-daemon tiles cannot read them.
- `Content-Type`: image types from an extension allowlist (png, jpg/jpeg, gif,
  webp, avif, bmp, ico → their `image/*`; svg → `image/svg+xml`, see the SVG
  note under Viewer); text →
  `text/plain; charset=utf-8`; everything else `application/octet-stream`.

**Classification**, used by both routes: extension in the image allowlist →
`image`. Otherwise read up to the first 8 KiB: no NUL byte and valid UTF-8
(allowing a multibyte sequence cut at the 8 KiB boundary) → `text`, else
`binary`. Empty file → `text`.

Both routes sit behind the normal auth stack; they are GETs, so the CSRF gate
does not apply, and cookie auth is `SameSite=Strict`. No new `config` setting.

### Frontend

**Path detection — `web/src/term/fileLinks.ts`**, a second link provider
registered beside `wrapAwareLinkProvider` in `TerminalTile`, reusing
`readBlock` (export it from `links.ts`) so wrapped paths join the same way URLs
do.

Candidates in a row block's text:

- Tokens containing `/` (`/abs/x`, `./x`, `../x`, `~/x`, `src/x.ts`), or bare
  `name.ext` where `ext` is 1–10 chars and contains a letter (`README.md`,
  `Makefile` excluded — acceptable miss; `1.2.3` excluded).
- Optional `:line` or `:line:col` suffix captured separately.
- Trimmed of enclosing quotes/backticks/brackets and trailing `.,;:)`.
- Spans overlapping a URL match are skipped (the URL provider owns those).

For each block, send the unseen candidates to `files/stat` in one request;
only candidates with a non-null result become links. Results are cached per
tile, keyed by the raw candidate string, for 10 s (positive and negative), and
a request already in flight for a candidate is reused rather than repeated. If
the request fails, the row simply has no file links.

Each link's `hover` shows the resolved absolute path (a small tooltip, as
`title` would), and the viewer header leads with it *(builder-check call)*.
Resolution uses the pane's cwd *now*, not when the line was printed, so after a
`cd` a common name (`README.md`) can resolve to a different file; showing the
resolved path makes that visible rather than suppressing such links. Multimux
sessions are single-pane, so "active pane" is the printing pane.

Activation is the same gesture as URL links (click). It calls a new
`onOpenFile({ path, resolved, kind, line })` prop on `TerminalTile`.

**Viewer — `web/src/files/FileViewer.tsx`**, modal, following
`PaneTextReader`'s patterns: focus trap (`grid/focusTrap.ts`), Escape closes,
focus returns to the terminal, the tile stays mounted and connected behind it.
Props are `server`, `sessionId`, and the clicked file; it knows nothing about
the grid, so a later split-tile view can host it unchanged.

- Header: resolved path, size, **Copy path**, **Download** (from the already
  fetched blob, `download` attribute), **Close**.
- `image`: fetch via `apiFetch` → blob → object URL in an `<img>`, fit to the
  viewport; click toggles 1:1 with scrolling. Object URL revoked on close.
- SVG *(builder-check call)*: never shown from an SVG-typed object URL. A
  `blob:` URL carries the daemon's origin, and "Open image in new tab" on it
  would load the SVG as a document whose scripts run there; the response's CSP
  and `Content-Disposition` do not travel with a blob. Instead the SVG blob is
  loaded into an off-DOM `Image` (script never runs in image context), drawn to
  a canvas at its natural size (capped, e.g. 4096 px on the long side), and the
  canvas's PNG is what the `<img>` shows. Download still offers the original
  bytes, as an attachment.
- `text`: fetch → `TextDecoder` → lines in a monospace `<pre>`-style view with a
  line-number gutter that is not selected/copied with the text. When `line` is
  set, scroll it into view (centred) and highlight it; `col` is ignored.
- `binary`: "Binary file, N bytes" and Download.
- 413 → "File is N MB — too large to view" with Download disabled. 404 →
  "File no longer exists". Other errors via `errorText`.

**Hosting.** `GridPage` and `MobileSessionView` hold `{ server, sessionId,
file } | null` state and render one `FileViewer`, exactly as they host
`PaneTextReader` today.

### Touch: file links in the Text reader

xterm only asks link providers for links on `mousemove`, and only activates a
link that already existed at `mousedown` (`Linkifier._mouseDownLink`). A tap
delivers move/down/up/click within milliseconds, before the async stat can
answer, so in a terminal the first tap on a path does nothing. Rather than
fight that, touch users use the Text reader, which already exists on mobile
for logical copying *(user's call)*.

- When the reader loads (or refreshes) a snapshot, it extracts candidates from
  the snapshot with the same extraction function as the terminal provider,
  de-duplicates them, and stats them in `files/stat` batches of 32 — at most
  the last 256 unique candidates in the text (newest output is what matters),
  so a huge scrollback costs at most 8 requests.
- Validated candidates render as inline link elements inside the reader's
  text. They contribute exactly their own characters, so selection, Copy all,
  Cmd/Ctrl+C and browser Find see the same string as before.
- Activation (tap or click) opens `FileViewer` stacked above the reader;
  closing the viewer returns to the reader, not the terminal.
- This applies on desktop too: the reader is the same component, and the
  links are useful there as well.
- The terminal provider stays registered on mobile tiles. It is harmless
  there (a second tap within the cache window opens the file), but no work is
  done to make it reliable on touch.

### Testing

- Go: `PaneCurrentPath` against a real tmux session (as `manager_test.go`
  does); resolution order (abs, `~`, relative via pane cwd, fallback to
  `sess.Dir`); FIFO and directory refused without blocking; size caps;
  classification (image ext, UTF-8 text, NUL → binary, boundary-cut UTF-8);
  stat batch cap and `null` entries; response security headers present;
  expose-headers includes the new headers.
- Web: candidate extraction table test (wrapped rows, `:line:col`, punctuation
  trimming, URL overlap, `1.2.3` rejected); provider only emits links for
  non-null stat results and caches/dedupes requests; `FileViewer` renders
  image/text/binary/413/404 states, scrolls to and marks `line`, revokes the
  object URL on close, restores focus. `PaneTextReader`: links appear only for
  validated candidates, copied/selected text is unchanged by them, the 256 cap
  and 32-per-request batching hold, the viewer stacks above and returns to the
  reader.

## Left to the builder

- Exact regex(es) for candidate extraction, within the rules above.
- Rendering strategy for large text (single `<pre>` vs. per-line elements) as
  long as a 4 MiB file stays responsive and the highlight works.
- Visual styling, consistent with `PaneTextReader`.
- Whether the stat cache lives in the provider closure or a small module.
