# multimux

**A browser-based grid of live tmux terminals, served by a single Go binary.**

Run the daemon on a Mac or Linux box and open your sessions from a browser
with passkey support on your private network. Sessions run in tmux, so they
survive browser disconnects and daemon restarts while the tmux server is running.

<img width="1706" height="875" alt="multimux grid of terminal tiles" src="https://github.com/user-attachments/assets/f76b818b-55e1-407a-b630-b4239542a546" />

## Highlights

- **Single binary** — Go daemon with an embedded React 19 + xterm.js PWA and a
  pure-Go SQLite store. No runtime dependencies beyond tmux.
- **Passkey-only auth** — WebAuthn login, no passwords; server-side sessions
  stored as hashes.
- **Built-in HTTPS** — the daemon creates a local CA with DNS name constraints
  and rotates its server certificate automatically. Trust the CA on each client.
- **Multi-host grid** — tiles from several daemons in one tab, coordinated
  entirely in the browser via bearer tokens; daemons never talk to each other.
- **Shared-window sizing** — the window follows input in the desktop grid.
  On mobile, tap the terminal to fit the window above the on-screen keyboard.
  Dismissing the keyboard expands it again unless another device has taken
  over. Tap **Fit** to resize manually.
- **Git-aware tiles** — branch, dirty state, and GitHub link per session, with
  colour-coding by working directory. A monorepo where `git status` is slow is
  checked less often rather than pinning a core, and its tile offers the git
  settings that make it fast again.
- **Files and images** — open paths printed in a tile to view images or edit
  text files on that host. Images pasted or dropped onto a tile reach tools
  running on the remote host.
- **Mobile view** — one-session switcher for phones with swipe navigation, a
  compose box for dictation, and an Esc/Tab/Ctrl-C/arrow key row.

## Install

macOS or Linux (`amd64`/`arm64`). Requires **tmux**.

```sh
curl -fsSL https://raw.githubusercontent.com/jontuk/multimux/main/install.sh | sh
```

## Quick start

```sh
# 1. Pick a hostname, trust the CA on this machine and print a setup URL
multimux serve --hostname your-machine.example.com --trust-ca

# 2. Trust the CA on the browsing device, then open the setup URL and register a passkey

# 3. Ctrl-C, then run it as a background service (launchd / systemd user unit)
multimux service install
```

The daemon listens on all interfaces on port **8686** by default. It saves
`--port` and `--hostname` in `~/.local/share/multimux/multimux.db`.
Set `MULTIMUX_DATA_DIR` to change the data directory.

**Choose a stable hostname** that resolves from every client, such as a
Tailscale MagicDNS name (`box.tailnet.ts.net`) or an internal DNS name.
`--hostname` must contain a dot or be `localhost`. The daemon uses
`MULTIMUX_HOSTNAME` if the flag is absent, then the saved name, then the OS
hostname. For a bare OS name such as `box`, the login URL uses `box.local`.

The primary hostname determines the WebAuthn relying party ID (RP ID).
Changing the RP ID invalidates existing passkeys. While passkeys exist, the
CLI refuses that change and Settings → Daemon asks for confirmation. Extra
certificate names (SANs) take effect after restart. For passkey login, use
the RP ID or a configured subdomain of it.

## Trusting the CA

Every client that opens the UI must trust the daemon's CA — browsers refuse
passkeys on untrusted certificates.

```sh
multimux ca trust                           # this machine's own daemon
multimux ca trust --remote user@daemon-host # a remote daemon's CA, fetched over SSH
```

- **macOS** — added to the login keychain.
- **Linux** — added to the system store on Debian/Ubuntu and Fedora/RHEL
  (needs `sudo`). The installer uses a single destination, so trusting another
  daemon this way replaces the previous multimux anchor. If the browser still
  rejects the certificate, import the daemon's public `pki/ca.pem` in Firefox
  or follow [Chromium's Linux certificate instructions](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/cert_management.md)
  for the active NSS database. For a remote daemon, fetch the public certificate
  over SSH. `--remote` removes its temporary copy after installation.
- **Android** — see [docs/android.md](docs/android.md).

If the configured names change or the CA nears expiry, the daemon generates
a new CA. Trust it on each client and remove the old one.

## Using it

- **+ New** opens a directory picker (recent dirs, then configured places,
  browsable with the arrow keys) and launches the selected tool there.
- **Drag** tiles to move them and boundaries to resize; **double-click** a
  header to maximise, a title to rename, a boundary to reset sizes.
- **↻** beside **Text** reconnects that terminal to redraw a garbled display.
  Your session keeps running and the layout stays in place.
- **−** removes a tile but leaves the session running; **✕** kills it.
- **Directory filter** buttons solo one directory's sessions, each with its own
  remembered layout (`Ctrl+Alt+←/→` to cycle, `Ctrl+Alt+0` for all). A pill's
  **+** shows another directory as well; its **×** closes that directory's
  sessions.
- **Click** to interact with a terminal app that supports the mouse. For example,
  click a file link in Codex to open it in the sidebar. Multimux handles visible
  URLs and recognised file paths itself.
- **Drag** to select and copy text. Hold **Shift** to send the drag to tmux.
  Copy-mode yanks reach the clipboard via OSC 52. Lines the terminal or a
  tool such as Claude Code wrapped are rejoined when copied. That is a guess, so
  a full-width line can occasionally join the next; the **Text** view's **Raw**
  button shows and copies the original line breaks.
- **Copy clean** appears after a drag when cleanup would change the text, or
  when you select text in **Text** view. Hover over the button to preview the
  result, then click to copy plain text. It trims each line and removes a
  surrounding pair of Markdown code fences. Select just the command or the
  fenced block. Shell continuations and line breaks stay intact; use ordinary
  copy for code where indentation matters.
- **Pasting or dropping an image** (PNG, JPEG, GIF, WebP, up to 32 MiB) onto a
  tile uploads it to that tile's daemon and pastes the saved file's path, so
  image-aware tools like Claude Code can read it even when the session is on
  another machine. At startup and hourly, the daemon removes pasted images
  at least 24 hours old from `uploads/` in its data directory.
- **File paths** printed in a tile (`src/app.ts:42`, `out/shot.png`) become
  links once the daemon confirms the file exists; click one to view the image
  or text (syntax-highlighted, scrolled to the line; **Ctrl/Cmd+F** searches
  it). On a phone, open the **Text** view and tap the path there. You can also
  copy the path or download the file.
- **Edit** works on UTF-8 text files up to 4 MiB. You must own the file and
  its owner write bit must be set. **Save** or **Ctrl/Cmd+S** writes to the
  tile's host and keeps the editor open. If the file changed on disk, compare
  your edits with that version, reload it, or explicitly overwrite it.
  **Esc** returns to viewing.
  Files with mixed line endings, multiple hard links or special permission
  bits stay read-only. Saving requires write and search access to the folder
  and the ability to preserve the file's group. Atomic replacement preserves
  Unix mode bits but can lose custom ACLs and extended attributes.
- **Several daemons** — add them under Settings → Servers and click **Connect**.
  Each browser stores its own server list and bearer tokens in local storage.
- **Install as an app** from Chrome; give each daemon its own label and accent
  colour under Settings → Appearance to tell them apart.
- The mobile session switcher appears on screens **≤ 560px** wide or on
  devices with a coarse pointer and no hover. Its **✕** kills the current
  session and always asks first.
- On mobile, tap an arrow for one step or hold it to repeat with increasing
  speed. Slide across **← →** to move the cursor in either direction. Slide
  slowly for fine adjustments or quickly to cover more text. Hold **^C** for
  400 ms to send Ctrl-C.

## Commands

```
multimux serve [--hostname H] [--port N] [--trust-ca]   run in the foreground
multimux service install|uninstall|upgrade|status|logs  manage the background service
multimux ca trust [--remote HOST]                       trust a daemon's CA
multimux config list|get|set                            user settings (also in the UI)
multimux auth reset --yes                               wipe passkeys and login sessions
multimux help [command]                                 full flags for a command
```

`service upgrade` installs the latest release and restarts the service if
installed. On Linux, run `sudo loginctl enable-linger "$USER"` once so the
service outlives your login. `service install` captures `MULTIMUX_DATA_DIR`
and `MULTIMUX_HOSTNAME` from your shell. Reinstalls and upgrades keep previous
values for variables left unset. To clear one, uninstall the service and
install it again with that variable unset.

## Security model

multimux is a **single-user tool for a network you control** (LAN, VPN,
Tailscale). Do not expose it to the public internet. Anyone with shell access to
the host already controls it; sessions run as your user with no sandboxing.

- **First-run setup code** — printed to the console, ~30 bits, expires in 15
  minutes and is invalidated after 5 failures. Restart for a fresh code.
  Until a passkey exists, protected API and WebSocket requests return `403`.
  The web app, `/healthz`, `/ca.crt`, `/ca/info`, setup and login remain public.
- **Passkeys + server-side sessions** — a 256-bit token in an `HttpOnly`,
  `Secure`, `SameSite=Strict` cookie; only its SHA-256 hash is stored. 30-day
  sliding expiry, revocable under Settings → Sessions.
- **Name-constrained CA** — the CA lists the daemon's DNS names as permitted
  domains. [DNS constraints also cover subdomains](https://www.rfc-editor.org/rfc/rfc5280.html#section-4.2.1.10),
  and [clients may ignore constraints on a trusted root](https://www.rfc-editor.org/rfc/rfc5280.html#section-6.2).
  Only trust a CA from a host you control. Protect its `pki/ca.key`.
- **Cross-origin access** — cross-daemon tiles authenticate with explicit
  bearer tokens, which take precedence over cookies. Cookie-authenticated
  API mutations require an allowed `Origin`. Cookie-authenticated WebSocket
  upgrades reject foreign origins but accept an absent `Origin` header.

**Non-goals:** multi-user accounts, Windows, daemon-to-daemon traffic, a native
phone app. This is a personal project shared as-is; contributions aren't
accepted.

## Troubleshooting

- **Setup URL doesn't resolve** — restart with a `--hostname` your browser can
  reach.
- **Certificate refused / passkey registration fails** — check that the client
  trusts the current CA and that you're using a printed login or setup URL.
- **Lost every passkey** — `multimux auth reset --yes` on the host, restart, and
  open the new setup URL.
- **Corrupt database** — stop the daemon and back up the data directory.
  Restore a known-good backup if available. To start fresh, move `multimux.db`
  and any `multimux.db-wal` and `multimux.db-shm` files aside together before
  restarting. [SQLite may keep committed data in the WAL](https://www.sqlite.org/wal.html#the_wal_file).
  A fresh database resets settings, tools, directories and history, layout,
  passkeys, login sessions and tmux session records. The CA lives separately
  in `pki/`, but a change in hostnames or SANs can regenerate it. Running tmux
  sessions stay alive outside the new grid. Find them as described below.
- **Daemon won't start: "stored hostname is unusable"** — run
  `multimux serve --hostname <name>` once to replace it.
- **Finding the tmux sessions** — they live on a private server:
  `tmux -L multimux ls` (named `mm-<id>`). A daemon with a non-default
  `MULTIMUX_DATA_DIR` has a server of its own, named `multimux-<hash>`; look for
  it with `ls "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)"`.

## Developing

Use the Go version in [go.mod](go.mod) and install tmux. CI uses Node 22 and
pnpm 9. From the repo root, run `(cd web && pnpm install --frozen-lockfile)`
on a fresh checkout. Always use a throwaway data directory.

**`--dev` disables authentication entirely.** Anyone who can reach the daemon
or Vite proxy gets a shell as you. Use this only on a network you control.
Dev mode requires an explicit, non-default data directory without passkeys.

```bash
# Terminal 1
export MULTIMUX_DATA_DIR
MULTIMUX_DATA_DIR=$(mktemp -d) && go run . serve --dev --port 8787

# Terminal 2
cd web && MULTIMUX_DEV_TARGET=https://localhost:8787 pnpm dev
```

Open `http://localhost:5173` (or `http://<lan-host>:5173` on a phone).

The binary embeds `web/dist`. Build from the repo root with
`(cd web && pnpm build) && go build .`. To test passkey or setup flows, stop
the dev servers and run `./multimux serve --port 8790` in terminal 1 with the
same scratch directory. [Trust the scratch CA](#trusting-the-ca) on the test
client and use the daemon's printed `https://` URL.

CI runs `./verify.sh` on macOS and Linux. Pushing a `v*` tag triggers a release.

## License

[MIT](LICENSE). © 2026 Jon Turner.
