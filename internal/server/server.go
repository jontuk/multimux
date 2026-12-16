// Package server wires multimux's HTTP surface: static SPA, REST API, and
// WebSockets, behind auth and setup-pending gates.
package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jontuk/multimux/internal/auth"
	"github.com/jontuk/multimux/internal/store"
	"github.com/jontuk/multimux/internal/tmuxmgr"
)

// PaneTextCapturer reads a pane's text and its width in columns; width 0
// means the width is unknown.
type PaneTextCapturer interface {
	CapturePaneText(name string) (text []byte, width int, err error)
}

// PanePathReader reports the directory a session's active pane is in.
type PanePathReader interface {
	PaneCurrentPath(name string) (string, error)
}

type Config struct {
	Store    *store.Store
	Auth     *auth.Manager
	Tmux     *tmuxmgr.Manager
	PaneText PaneTextCapturer
	PanePath PanePathReader
	Arbiter  *tmuxmgr.Arbiter
	WebFS    fs.FS
	Origins  []string // this daemon's own origins (cookie-auth WS origin check)
	// NoAuth disables authentication entirely: every route is served to every
	// caller. Set ONLY by `serve --dev`, which refuses to run against a data
	// dir holding passkeys or against the default install directory. A daemon
	// with this set is an unauthenticated shell server on every interface.
	NoAuth  bool
	Version string
	ReadCA  func() ([]byte, error) // reads the current public CA; never a key
	// UploadDir is where pasted/dropped images are saved (see uploads.go).
	// Empty disables uploads.
	UploadDir string
}

type Server struct {
	cfg Config
	mux *http.ServeMux
	hub *Hub

	// reconcileGrace is how old a running session row must be before Reconcile
	// may declare it dead — creation inserts the row before the tmux session
	// exists, and a reconcile tick in that window must not race it.
	reconcileGrace time.Duration

	// fileSaveMu serializes If-Match checks and replacements, even across sessions.
	fileSaveMu sync.Mutex

	// gitMu guards gitSeen, gitPaces and gitURLs.
	gitMu sync.RWMutex

	// gitSeen is the per-dir git state as of each live dir's last inspection,
	// and the only source of the session list's git fields. Guarded by gitMu.
	gitSeen map[string]dirGitInfo

	// gitPaces holds the live dirs whose last inspection was costly enough
	// to earn a wait (see gitBackoff). A dir with no entry is inspected every
	// tick. Guarded by gitMu.
	gitPaces map[string]gitPace

	// gitCostFactor is how many times its own cost an inspection is followed
	// by before the dir is inspected again; see gitBackoff.
	gitCostFactor int

	// gitURLs caches each live dir's origin lookup, negative results
	// included, for gitURLTTL. Guarded by gitMu.
	gitURLs map[string]urlLookup

	buildIDOnce  sync.Once
	buildIDValue string
}

func New(cfg Config) *Server {
	if cfg.PaneText == nil {
		cfg.PaneText = cfg.Tmux
	}
	if cfg.PanePath == nil {
		cfg.PanePath = cfg.Tmux
	}
	s := &Server{cfg: cfg, mux: http.NewServeMux(), hub: NewHub(), reconcileGrace: 10 * time.Second, gitCostFactor: 20}
	s.routes()
	return s
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /manifest.webmanifest", s.handleManifest)
	s.mux.HandleFunc("GET /icon.svg", s.handleIconSVG)
	s.mux.HandleFunc("GET /ca.crt", s.handleCADownload)
	s.mux.HandleFunc("GET /ca/info", s.handleCAInfo)
	// Auth ceremonies (open — they ARE the login): Task 15.
	s.mux.HandleFunc("POST /api/auth/setup/begin", s.handleSetupBegin)
	s.mux.HandleFunc("POST /api/auth/setup/finish", s.handleSetupFinish)
	s.mux.HandleFunc("POST /api/auth/login/begin", s.handleLoginBegin)
	s.mux.HandleFunc("POST /api/auth/login/finish", s.handleLoginFinish)
	s.mux.HandleFunc("GET /api/auth/me", s.handleMe)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	s.mux.HandleFunc("POST /api/auth/register/begin", s.handleRegisterBegin)
	s.mux.HandleFunc("POST /api/auth/register/finish", s.handleRegisterFinish)
	s.mux.HandleFunc("GET /api/auth/credentials", s.handleListCredentials)
	s.mux.HandleFunc("DELETE /api/auth/credentials/{id}", s.handleDeleteCredential)
	s.mux.HandleFunc("GET /api/auth/sessions", s.handleListAuthSessions)
	s.mux.HandleFunc("DELETE /api/auth/sessions/{hash}", s.handleDeleteAuthSession)
	s.mux.HandleFunc("POST /api/auth/token", s.handleMintToken)
	// REST API: Tasks 13-14. WS: Tasks 16-17.
	s.mux.HandleFunc("GET /api/tools", s.handleListTools)
	s.mux.HandleFunc("POST /api/tools", s.handleCreateTool)
	s.mux.HandleFunc("PUT /api/tools/order", s.handleReorderTools)
	s.mux.HandleFunc("PUT /api/tools/{id}", s.handleUpdateTool)
	s.mux.HandleFunc("DELETE /api/tools/{id}", s.handleDeleteTool)
	s.mux.HandleFunc("GET /api/dirs", s.handleListDirs)
	s.mux.HandleFunc("POST /api/dirs", s.handleCreateDir)
	s.mux.HandleFunc("PUT /api/dirs/order", s.handleReorderDirs)
	s.mux.HandleFunc("DELETE /api/dirs/{id}", s.handleDeleteDir)
	s.mux.HandleFunc("GET /api/dirs/{id}/subdirs", s.handleListSubdirs)
	s.mux.HandleFunc("DELETE /api/dirs/{id}/subdirs", s.handleDeleteSubdir)
	s.mux.HandleFunc("GET /api/dirs/{id}/children", s.handleListChildDirs)
	s.mux.HandleFunc("GET /api/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/settings", s.handlePutSettings)
	s.mux.HandleFunc("GET /api/settings/appearance", s.handleGetAppearance)
	s.mux.HandleFunc("PUT /api/settings/appearance", s.handlePutAppearance)
	s.mux.HandleFunc("GET /api/settings/preferences", s.handleGetPreferences)
	s.mux.HandleFunc("PUT /api/settings/preferences", s.handlePutPreferences)
	s.mux.HandleFunc("GET /api/sessions", s.handleListSessions)
	s.mux.HandleFunc("POST /api/sessions", s.handleCreateSession)
	s.mux.HandleFunc("GET /api/sessions/{id}/text", s.handleSessionText)
	s.mux.HandleFunc("GET /api/sessions/{id}/files/stat", s.handleFileStat)
	s.mux.HandleFunc("GET /api/sessions/{id}/files/content", s.handleFileContent)
	s.mux.HandleFunc("PUT /api/sessions/{id}/files/content", s.handlePutFileContent)
	s.mux.HandleFunc("DELETE /api/sessions/{id}", s.handleKillSession)
	s.mux.HandleFunc("POST /api/sessions/{id}/dismiss", s.handleDismissSession)
	s.mux.HandleFunc("PUT /api/sessions/{id}/label", s.handleRenameSession)
	s.mux.HandleFunc("POST "+uploadsPath, s.handleUpload)
	s.mux.HandleFunc("GET /api/layout", s.handleGetLayout)
	s.mux.HandleFunc("PUT /api/layout", s.handlePutLayout)
	s.mux.HandleFunc("GET /ws/pty/{id}", s.handlePTY)
	s.mux.HandleFunc("GET /ws/events", s.handleEvents)
	s.mux.Handle("/", s.staticHandler())
}

// Handler wraps the mux in (outermost first) pane-text no-store → logging →
// CORS → setup gate → CSRF gate → auth → body cap. Static assets and /healthz
// and /api/auth/{login,setup} bypass auth.
func (s *Server) Handler() http.Handler {
	var h http.Handler = s.mux
	h = limitBody(h)
	h = s.authGate(h)
	h = s.csrfGate(h)
	h = s.setupGate(h)
	h = s.cors(h)
	h = logRequests(h)
	h = noStorePaneText(h)
	return h
}

func noStorePaneText(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
			strings.HasPrefix(r.URL.Path, "/api/sessions/") && strings.HasSuffix(r.URL.Path, "/text") {
			w.Header().Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

// csrfGate blocks cross-origin cookie-carrying API mutations. CORS only stops
// the response being read — a same-site sibling origin (a/b.<tailnet>.ts.net
// share a site, so SameSite=Strict still attaches the cookie) can fire a
// no-cors POST whose side effects execute regardless. Two rules for unsafe
// /api/ methods: cookie-authenticated requests must present one of our own
// exact origins (the SPA always sends Origin on non-GET fetches), and any
// request body must be application/json, which a cross-origin caller cannot
// send without a credentialed CORS request that ACAO:* already forbids. The
// image upload route also takes raw image bodies, which are equally
// non-safelisted (isUploadContentType). File saves accept text/plain only
// on a PUT route: PUT itself requires a preflight, as does If-Match.
// Explicit bearer tokens skip the origin check — the token is attached
// deliberately, which is how cross-daemon calls work; auth then uses that
// token, never the cookie (TokenFromRequest is explicit-first), mirroring
// checkWSOrigin.
//
// Under Config.NoAuth (serve --dev) a request never carries our cookie — there
// is no login to have set one — so it always takes the no-cookie path through
// this gate: the origin rule above is never triggered, and there is no
// credential requirement downstream (authGate is a no-op) to constrain a
// cross-origin caller either. Combined with the ACAO:* below, any website can
// issue mutating API calls to a --dev daemon. Accepted for the same reason as
// checkWSOrigin: --dev is for a network you control and is already an
// unauthenticated shell server.
// allowedOrigin reports whether an Origin header names one of this daemon's
// own origins. Config.Origins is built from canonicalized hostnames
// (identity.CanonicalHost), and a browser lowercases the host when it
// serializes an Origin — so folding here is what makes the two comparable,
// and it also covers an origin list built before canonicalization landed.
func (s *Server) allowedOrigin(origin string) bool {
	origin = strings.ToLower(origin)
	return slices.ContainsFunc(s.cfg.Origins, func(o string) bool {
		return strings.ToLower(o) == origin
	})
}

func (s *Server) csrfGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case !strings.HasPrefix(r.URL.Path, "/api/"),
			r.Method == http.MethodGet, r.Method == http.MethodHead, r.Method == http.MethodOptions:
			next.ServeHTTP(w, r)
			return
		}
		if auth.ExplicitToken(r) == "" {
			if c, err := r.Cookie(auth.CookieName); err == nil && c.Value != "" {
				if !s.allowedOrigin(r.Header.Get("Origin")) {
					writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden origin"})
					return
				}
			}
		}
		if r.ContentLength != 0 { // includes -1 (unknown length): body may exist
			ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			expected := "application/json"
			if isFilePut(r) {
				expected = "text/plain"
			}
			if ct != expected && !isUploadContentType(r.URL.Path, ct) {
				writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "expected " + expected})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func isFilePut(r *http.Request) bool {
	if r.Method != http.MethodPut {
		return false
	}
	matched, _ := path.Match("/api/sessions/*/files/content", r.URL.Path)
	return matched
}

// limitBody caps request bodies so unauthenticated endpoints (the WebAuthn
// ceremonies) cannot be fed unbounded JSON. Only authenticated image uploads
// and file saves need larger bodies (authGate runs first).
func limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Body != nil {
			limit := int64(1 << 20)
			switch {
			case r.URL.Path == uploadsPath:
				limit = maxUploadBytes
			case isFilePut(r):
				limit = maxTextBytes
			}
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}
		next.ServeHTTP(w, r)
	})
}

func isProtected(path string) bool {
	if !strings.HasPrefix(path, "/api/") && !strings.HasPrefix(path, "/ws/") {
		return false
	}
	// Login and setup ceremonies must be reachable unauthenticated.
	for _, open := range []string{"/api/auth/login/", "/api/auth/setup/"} {
		if strings.HasPrefix(path, open) {
			return false
		}
	}
	return true
}

func (s *Server) authGate(next http.Handler) http.Handler {
	if s.cfg.NoAuth {
		return next
	}
	protected := s.cfg.Auth.Middleware(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isProtected(r.URL.Path) {
			protected.ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// setupGate 403s everything except healthz, the login and setup ceremonies,
// and static assets while no passkey is registered yet. Under NoAuth there
// will never be a passkey, so the gate would otherwise 403 the whole API
// forever.
//
// An unprotected path passes whatever the answer is, so it is let through
// before the question is asked: the store has a single connection, and a page
// load's worth of asset requests should not each queue on it. The answer is
// read fresh for every protected request, never cached — a passkey can be
// added or removed by another process writing the same database.
func (s *Server) setupGate(next http.Handler) http.Handler {
	if s.cfg.NoAuth {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isProtected(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		pending, err := s.cfg.Auth.SetupPending()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal"})
			return
		}
		if pending {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "setup pending"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// cors: /api/ is callable from any origin WITHOUT credentials — cross-origin
// callers authenticate with bearer tokens, never cookies, so reflecting * is
// safe (see design decision on multi-host auth). Under Config.NoAuth
// (serve --dev) that safety argument doesn't apply the same way: there is no
// cookie to protect, but there is also no credential requirement of any kind
// behind this ACAO:*, so any website can call the API cross-origin (see the
// NoAuth note on csrfGate). Accepted as a property of dev mode.
func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, If-Match")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE")
			w.Header().Set("Access-Control-Expose-Headers", "X-Pane-Width, X-Resolved-Path, X-File-Kind, ETag")
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// buildID identifies the embedded frontend build: the first 12 hex digits of
// the SHA-256 of index.html. Vite content-hashes its asset filenames, so
// index.html changes exactly when the frontend build changes — unlike
// cfg.Version, which is "dev" for every local `go build`. A bare checkout
// embeds only web/dist/.gitkeep; with no index.html there is no build to
// identify, so the ID is empty and clients skip the staleness check.
//
// The FS is embedded, so the answer cannot change within a process.
func (s *Server) buildID() string {
	s.buildIDOnce.Do(func() {
		index, err := fs.ReadFile(s.cfg.WebFS, "index.html")
		if err != nil {
			return
		}
		sum := sha256.Sum256(index)
		s.buildIDValue = hex.EncodeToString(sum[:])[:12]
	})
	return s.buildIDValue
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	// Under NoAuth there is no passkey and never will be; reporting pending
	// would make the SPA render the setup page instead of the app.
	pending := false
	if !s.cfg.NoAuth {
		pending, _ = s.cfg.Auth.SetupPending()
	}
	accent, _ := s.cfg.Store.GetSetting("accent_color")
	writeJSON(w, http.StatusOK, map[string]any{
		"status":       "ok",
		"version":      s.cfg.Version,
		"tmux":         s.cfg.Tmux.Available() == nil,
		"setupPending": pending,
		"hostLabel":    s.hostLabel(),
		"accentColor":  accent,
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	if status >= http.StatusInternalServerError {
		if body, ok := v.(map[string]string); ok {
			if recorder, ok := w.(interface{ recordError(string) }); ok {
				recorder.recordError(body["error"])
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error {
	defer io.Copy(io.Discard, r.Body)
	return json.NewDecoder(r.Body).Decode(v)
}
