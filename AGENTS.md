# AGENTS.md

Guidance for agents working on multimux.

## Build & Validation

- Fix errors and warnings as they appear (compiler, lint, test, build output). Do not leave them for later or present work as complete while any remain.
- CI runs `./verify.sh` on macOS and Linux. It checks gofmt, runs `go vet` and `go test ./...`, installs web dependencies, runs `pnpm lint`, `pnpm test` and `pnpm build`, builds the Go binary, then runs `scripts/release_test.sh` and `scripts/smoke.sh`. Vite writes to `web/dist` and the Go binary goes in a temporary directory.
- For individual web commands on a fresh checkout, run `(cd web && pnpm install --frozen-lockfile)` first.

```bash
go test ./internal/server/                      # one package
go test ./internal/server/ -run '^TestPTYRejectsCookieAuthFromForeignOrigin$'
(cd web && pnpm test src/__tests__/api.test.ts) # one web test file
(cd web && pnpm lint)                           # ESLint and Prettier checks
(cd web && pnpm format)                         # rewrite with Prettier
```

**Build order matters.** `main.go` does `//go:embed all:web/dist`, so `go build` picks up whatever is in `web/dist` at that moment. Run `(cd web && pnpm build) && go build .` from the repo root. `web/dist/.gitkeep` is committed so a bare checkout still compiles — but then `/` answers 501 "web assets missing". That failure mode is exactly what `scripts/smoke.sh` catches, which is why `verify.sh` runs it after the real build.

Requires tmux on PATH — the daemon refuses to start without it, and tmux-touching tests need it too.

## Architecture

Single Go binary (`multimux`) that serves a browser-based tmux terminal grid over HTTPS. No server-side rendering, no external services, no daemon-to-daemon traffic — a multi-host grid is assembled entirely in the browser.

`cmd/serve.go` wires the pieces. In `internal/server/server.go`, `(*Server).Handler` wraps a single `http.ServeMux` in this order, outermost first — pane-text no-store → logging → CORS → setup gate → CSRF gate → auth → body cap.

While setup is pending, protected `/api/` and `/ws/` requests return 403. Setup and login ceremonies are public, and CORS answers API preflights before the gates. Paths outside those prefixes are public too, including the SPA, `/healthz`, `/ca.crt` and `/ca/info`.

Packages, by role:

| Package | Role |
| --- | --- |
| `cmd` | `cmd.Execute` dispatches `serve`, `service`, `ca`, `auth`, `config`, help and version. Each subcommand handles its own arguments and usage. |
| `internal/store` | SQLite via `modernc.org/sqlite` (pure Go, no cgo). Tables include settings, tools, dirs, dir_subdirs, sessions, layout, credentials and auth_sessions. |
| `internal/tmuxmgr` | Owns tmux. `Manager` runs `tmux` subcommands, `attach.go` opens a PTY per connection, `Arbiter` decides who may resize the shared window. |
| `internal/server` | HTTP/WS surface, plus `Hub` (fan-out of session/layout events to every open tab) and the background reconcile tickers. |
| `internal/auth` | WebAuthn passkeys, first-run setup codes, server-side session tokens. |
| `internal/pki` | Self-generated, name-constrained CA + auto-rotating leaf. |
| `internal/identity` | The one validated write path for hostname / extra SANs / port. |
| `internal/config` | Shared definitions for `multimux config` and the preferences API. |
| `internal/svc` | launchd LaunchAgent (macOS) / systemd user unit (Linux) install. |
| `internal/gitinfo` | Repo/branch/dirty state shown per session tile. |
| `web/` | React 19 + Vite + xterm.js SPA, embedded into the binary. |

Each daemon needs its own `MULTIMUX_DATA_DIR` (default `~/.local/share/multimux`). It holds `multimux.db`, certificates and keys in `pki/`, and pasted or dropped images in `uploads/`. A non-default data dir gets its own tmux socket derived from its absolute path. Always use a scratch directory for development.

### Invariants worth knowing before you edit

- **`store.migrations` is append-only.** `PRAGMA user_version` tracks progress; editing a shipped entry breaks existing installs. Timestamps are stored as RFC3339 UTC text so they round-trip regardless of driver scan behaviour.
- **Validate configured DNS names with `identity.ValidateName`.** `x509.CreateCertificate` can sign constraints that `x509.ParseCertificate` rejects. Keep the parse check in `createCA` before writing so a bad replacement cannot destroy a trusted CA.
- **User-supplied hostname changes go through `identity.Apply`.** With credentials present, changing the WebAuthn RP ID returns `*identity.RPChangeError` unless the settings API passes explicit confirmation. The CLI directs users to reset auth first. Explicit hostnames must contain a dot or be `localhost`. Startup also handles OS and legacy names — `hostnames()` seeds and canonicalises the stored name, and `identity.RPIDForHost` adds `.local` to a bare name such as `macmini` for login.
- **New preferences shared by the CLI and API go in `internal/config`.** Keys are stored underscored (`confirm-terminate` → `confirm_terminate`). Identity settings go through `internal/identity` and appearance has its own handlers in `internal/server/api.go`.
- **Terminal resize is arbitrated, not free.** All connections to a session share one tmux window. For follow-input tiles, the browser reports deliberate keyboard, paste, pointer, wheel, or imperative input with an `active` resize; `Arbiter` gives size ownership to that client. The tile drops repeats of an identical claim for `CLAIM_REPEAT_MS` (1s, `web/src/term/TerminalTile.tsx`), so that interval must stay far below `presenceWindow`; a reconnect, a reflow, a blur, or a changed size makes the next gesture claim at once. Raw binary PTY data never proves human presence because xterm also emits automatic terminal-protocol replies through `onData`. Non-owners resize only their own attach PTY. Passing `resizeWindow: true` from a non-owner is a bug. Ownership is keyed on the `client=` id the tile puts on the PTY WebSocket (`web/src/clientId.ts`, stable per browser) and outlives that client's connections — and the session's last connection too, until `Arbiter.Prune` (reconcile tick) sees tmux has forgotten the session. An emptied session must not be up for grabs: a laptop that wakes for half a minute every hour on macOS dark wake reconnects with nobody at it, and its ordinary resize would otherwise claim the window and shrink every tile to the dormant machine's dims. Inheriting an *absent* owner's window therefore needs both `ownerGrace` and `presenceWindow` — a recent active resize from deliberate interaction, proving a human is at the claiming machine.
- **Mobile tiles use passive sizing.** Ordinary input and resizes leave the shared window alone. **Fit** and opening the keyboard by tapping the terminal send an active resize to claim the window at the phone's dimensions. Keyboard dismissal sends `ifOwner` to expand the window only if the phone still owns it, never to claim it.
- **Token auth and cookie auth are deliberately different.** Cross-daemon tiles use an explicit bearer token minted via `POST /api/auth/token`. An explicit token skips the cookie origin checks, so `TokenFromRequest` must prefer it even when a cookie accompanies it. A bad token must fail. `csrfGate` still checks body content types for token requests. Read the comment above `checkWSOrigin` before touching either.
- **A tmux session with no row is never killed.** `createSessionRow` skips to the next ID instead, relying on `AUTOINCREMENT` never reissuing one. No row means multimux lost track of it (a database moved aside restarts IDs at 1), not that the process is junk.
- **Sessions are reconciled, not trusted.** A row is written before its tmux session exists, so `Reconcile` (every 5s, plus at startup) honours `reconcileGrace` before declaring a running row dead. `CheckGitInfo` runs on its own 5s loop so a slow repo cannot delay it; auth-session sweeping runs hourly. The same hourly loop deletes dead rows `deadSessionRetention` (7 days) after `ended_at`; the browser dismisses a dead row sooner, when its tile leaves the grid (`dismissSession` in `web/src/api.ts`).
- **Git polling is paced by what it costs.** `git status` walks the whole work tree, so on a monorepo one run is seconds of CPU; at a fixed 5s that pins a core for as long as a session is open there. `gitinfo.BranchStatus` reports each run's cost (the larger of elapsed and CPU time) and `Server.gitBackoff` leaves the dir alone for 20× that, capped at `gitMaxInterval`. Small repos fit the budget and are still checked every tick. Anything new that runs git on a timer must go through the same pacing.
- **A paced repo gets advice, and the advice ends with a plain `git status`.** When a paced repo has `core.fsmonitor` or `core.untrackedCache` off (`gitinfo.MissingSpeedups`; fsmonitor is only advised when the installed git ships the daemon), the session list carries `gitAdvice` and the tile shows a mark whose dialog gives the commands. The dialog's last step is not decoration: polls run with `--no-optional-locks`, so they can never write the index, which is where git keeps what those settings let it learn. Measured on a 250k-file repo: with both settings on, the polled status stayed at seconds of CPU until one plain `git status` ran, then dropped to 30ms. The daemon's settings list is filtered in the browser through `SETTING_NOTES` (`web/src/grid/gitAdvice.ts`) because the text ends up pasted into a shell — a setting added to `gitinfo.Speedups` needs an entry there or it is silently dropped. Dismissals are browser-local (`localStorage`), keyed by server and dir.
- **`pki.Ensure` compares hostname slices for equality** (the CA's ignoring repeated names, which CAs from before `hostnames()` de-duplicated still carry), so `hostnames()` must return a deterministic order (hostname first, then sorted extra SANs) or the CA regenerates spuriously — which forces the user to re-trust it.
- **Frontend/backend duplicated constants**: the default theme color lives in `internal/server/pwa.go`, `web/src/App.tsx`, and `web/index.html`; the app icon SVG is templated in `pwa.go` and mirrored in `web/public/icon.svg`. Change them together.
- **Static caching relies on Vite's hashed filenames.** `internal/server/static.go` marks `assets/*` immutable and everything else `no-cache` with a content ETag. `web/precompress.ts` writes the `.br`/`.gz` siblings at build time; the daemon never compresses at runtime.
- **Grid layout has a canonical form** (`web/src/grid/model.ts`): occupied tiles packed to the front row-major, rows derived from count, trailing nulls, cols clamped 1–4. `normalize` also carries `rowSizes`/`colSizes`, keeping tracks whose count survived and resetting the rest to equal. Always round-trip through `normalize` — sessions are never dropped, the grid grows instead.
- `web/src/servers.ts` keeps remote server addresses, names and bearer tokens in `localStorage`. The local daemon persists the grid layout, including remote tiles' `serverId` and `sessionId`. Per-directory layouts stay in the browser (`web/src/grid/viewLayout.ts`).

## Dev loops

Always use a throwaway data dir — never the real install (it holds real passkeys, sessions, and the trusted CA):

```bash
export MULTIMUX_DATA_DIR
MULTIMUX_DATA_DIR=$(mktemp -d) && (cd web && pnpm build) && go run . serve --port 8790
```

For frontend hot reload, run these in separate terminals from the repo root.

```bash
# Terminal 1
export MULTIMUX_DATA_DIR
MULTIMUX_DATA_DIR=$(mktemp -d) && go run . serve --dev --port 8787

# Terminal 2
cd web && MULTIMUX_DEV_TARGET=https://localhost:8787 pnpm dev   # proxies /api, /healthz, /ws
```

`--dev` **disables authentication entirely**. Anyone who can reach the daemon or Vite proxy can get a shell as your user. Use it only on a network you control. It requires an explicit, non-default `MULTIMUX_DATA_DIR` without passkeys, forces the RP ID to `localhost` and allows `http://localhost:5173`. `SeedDefaults` normally adds the home directory first. Dev mode adds the working directory only if the list is still empty.

**Testing on a phone.** Vite binds all interfaces, so open `http://<your-lan-host>:5173` on the phone. Hot reload and live terminals work without CA trust or passkey login in dev mode.

For passkey and first-run setup tests, use the daemon's own `https://` URL **without** `--dev` and trust the scratch CA on the test client (see [Trusting the CA](README.md#trusting-the-ca)). For backend-only changes, restart `go run . serve` in the same shell to reuse the scratch directory and saved port.

Run these checks only in the shell with the scratch directory set. The fake credential exercises presence checks and prevents `--dev` from starting against that directory.

```bash
sqlite3 "$MULTIMUX_DATA_DIR/multimux.db" "select * from settings;"
# Simulate a registered passkey for credential count checks.
sqlite3 "$MULTIMUX_DATA_DIR/multimux.db" \
  "insert into credentials (id,name,data,created_at,last_used_at) values ('x','k','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');"
```

The daemon reads `MULTIMUX_DATA_DIR` and `MULTIMUX_HOSTNAME` (default for `--hostname`). Vite reads `MULTIMUX_DEV_TARGET`. The installer reads `MULTIMUX_INSTALL_DIR` and `MULTIMUX_VERSION`.

## Project context

- macOS and Linux only; single-user by design (no accounts, roles, or permissions). Contributions are not accepted — don't add contributor-facing scaffolding.
- Meant to be reachable only over a network the user controls (LAN, VPN, Tailscale), not the public internet. The security model and its explicit non-goals are documented in README.md — read that section before changing anything in `auth`, `pki`, or the middleware stack.
- Releases: push a `v*` tag; goreleaser builds the archives. `version` is injected via `-ldflags -X main.version=…`.
- The weekly `audit` workflow runs `govulncheck` (fails on any finding — it does reachability analysis) and `pnpm audit --prod --audit-level high`.
