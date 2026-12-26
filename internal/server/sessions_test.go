package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jontuk/multimux/internal/gitinfo"
	"github.com/jontuk/multimux/internal/store"
	"github.com/jontuk/multimux/internal/tmuxmgr"
)

type stubPaneTextCapturer struct {
	text  []byte
	err   error
	name  string
	width int
}

func (s *stubPaneTextCapturer) CapturePaneText(name string) ([]byte, int, error) {
	s.name = name
	return append([]byte(nil), s.text...), s.width, s.err
}

func newPaneTextTestServer(t *testing.T, text []byte, captureErr error) (*Server, *store.Store, *stubPaneTextCapturer, string) {
	t.Helper()
	cfg, st, am := newTestServerCfg(t, true)
	capture := &stubPaneTextCapturer{text: text, err: captureErr}
	cfg.PaneText = capture
	token, err := am.CreateSession("UA")
	if err != nil {
		t.Fatal(err)
	}
	return New(cfg), st, capture, token
}

func runningSession(t *testing.T, st *store.Store) store.Session {
	t.Helper()
	tool, err := st.CreateTool("shell", "sh")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := st.CreateSession(tool.ID, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return sess
}

func TestSessionTextSuccessUsesStoredTmuxName(t *testing.T) {
	s, st, capture, token := newPaneTextTestServer(t, []byte("oldest\nβ newest\n"), nil)
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text?tmuxName=attacker", sess.ID), token)
	if w.Code != http.StatusOK || w.Body.String() != "oldest\nβ newest\n" {
		t.Fatalf("response = %d %q", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Content-Type"); got != "text/plain; charset=utf-8" {
		t.Fatalf("Content-Type = %q", got)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
	if capture.name != sess.TmuxName {
		t.Fatalf("capture name = %q, want stored %q", capture.name, sess.TmuxName)
	}
}

func TestSessionTextAllowsEmptySnapshot(t *testing.T) {
	s, st, _, token := newPaneTextTestServer(t, nil, nil)
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token)
	if w.Code != http.StatusOK || w.Body.Len() != 0 {
		t.Fatalf("empty capture = %d %q", w.Code, w.Body.String())
	}
}

func TestSessionTextReportsPaneWidth(t *testing.T) {
	s, st, capture, token := newPaneTextTestServer(t, []byte("alpha"), nil)
	capture.width = 132
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token)
	if got := w.Header().Get("X-Pane-Width"); got != "132" {
		t.Fatalf("X-Pane-Width = %q, want 132", got)
	}
	if got := w.Header().Get("Access-Control-Expose-Headers"); got != "X-Pane-Width, X-Resolved-Path, X-File-Kind, ETag" {
		t.Fatalf("Access-Control-Expose-Headers = %q: a remote tile could not read the width", got)
	}
}

func TestSessionTextSurvivesUnknownPaneWidth(t *testing.T) {
	s, st, capture, token := newPaneTextTestServer(t, []byte("alpha"), nil)
	capture.width = 0
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token)
	if w.Code != http.StatusOK || w.Body.String() != "alpha" {
		t.Fatalf("capture = %d %q", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Pane-Width"); got != "" {
		t.Fatalf("X-Pane-Width = %q, want none", got)
	}
}

func TestSessionTextRequiresAuth(t *testing.T) {
	s, st, capture, _ := newPaneTextTestServer(t, []byte("secret"), nil)
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), "")
	if w.Code != http.StatusUnauthorized || capture.name != "" {
		t.Fatalf("unauthenticated capture = %d, name %q", w.Code, capture.name)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("unauthenticated Cache-Control = %q", got)
	}
}

func TestSessionTextHeadAuthFailureIsNotCached(t *testing.T) {
	s, st, capture, _ := newPaneTextTestServer(t, []byte("secret"), nil)
	sess := runningSession(t, st)
	w := do(t, s, "HEAD", fmt.Sprintf("/api/sessions/%d/text", sess.ID), "")
	if w.Code != http.StatusUnauthorized || capture.name != "" {
		t.Fatalf("unauthenticated HEAD capture = %d, name %q", w.Code, capture.name)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("unauthenticated HEAD Cache-Control = %q", got)
	}
}

func TestSessionTextRejectsBadMissingAndEndedRows(t *testing.T) {
	s, st, capture, token := newPaneTextTestServer(t, []byte("unused"), nil)
	if w := do(t, s, "GET", "/api/sessions/not-a-number/text", token); w.Code != http.StatusBadRequest {
		t.Fatalf("bad id = %d", w.Code)
	}
	if w := do(t, s, "GET", "/api/sessions/999/text", token); w.Code != http.StatusNotFound {
		t.Fatalf("missing id = %d", w.Code)
	}
	sess := runningSession(t, st)
	if err := st.SetSessionStatus(sess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	if w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token); w.Code != http.StatusConflict {
		t.Fatalf("ended session = %d", w.Code)
	}
	if capture.name != "" {
		t.Fatalf("capture called for rejected row: %q", capture.name)
	}
}

func TestSessionTextMapsTmuxDisappearanceToConflict(t *testing.T) {
	s, st, _, token := newPaneTextTestServer(t, nil, tmuxmgr.ErrSessionUnavailable)
	sess := runningSession(t, st)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "no longer available") {
		t.Fatalf("disappeared capture = %d %q", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("conflict Cache-Control = %q", got)
	}
}

func TestSessionTextInternalFailureIsContentSafe(t *testing.T) {
	s, st, _, token := newPaneTextTestServer(t, nil, errors.New("capture command failed"))
	sess := runningSession(t, st)
	logs := captureLogs(t)
	w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/text", sess.ID), token)
	if w.Code != http.StatusInternalServerError || strings.Contains(w.Body.String(), "command failed") {
		t.Fatalf("internal capture = %d %q", w.Code, w.Body.String())
	}
	logged := logs.String()
	if !strings.Contains(logged, `"msg":"pane text capture failed"`) || !strings.Contains(logged, `"session_id":`) {
		t.Fatalf("diagnostic context missing: %s", logged)
	}
}

// newTmuxTestServer swaps in a Manager on an isolated tmux socket.
func newTmuxTestServer(t *testing.T) (*Server, *store.Store, string) {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not installed")
	}
	s, st, am := newTestServer(t, true)
	socket := fmt.Sprintf("mmtest-%d", time.Now().UnixNano())
	s.cfg.Tmux = tmuxmgr.New("mm", socket)
	t.Cleanup(func() { exec.Command("tmux", "-L", socket, "kill-server").Run() })
	token, _ := am.CreateSession("UA")
	return s, st, token
}

func TestSessionCreateKillDismiss(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	buf := captureLogs(t)

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	sess := onlySession(t, w)
	if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
		t.Fatal("tmux session not created")
	}

	// Dismiss while running → 409.
	if w = do(t, s, "POST", fmt.Sprintf("/api/sessions/%d/dismiss", sess.ID), token); w.Code != 409 {
		t.Fatalf("dismiss running = %d, want 409", w.Code)
	}

	// Kill → dead row kept.
	if w = do(t, s, "DELETE", fmt.Sprintf("/api/sessions/%d", sess.ID), token); w.Code != 204 {
		t.Fatalf("kill = %d", w.Code)
	}
	got, _ := st.GetSession(sess.ID)
	if got.Status != "dead" {
		t.Fatalf("status = %s, want dead", got.Status)
	}
	if s.cfg.Tmux.IsAlive(sess.TmuxName) {
		t.Fatal("tmux session survived kill")
	}

	// Dismiss now works.
	if w = do(t, s, "POST", fmt.Sprintf("/api/sessions/%d/dismiss", sess.ID), token); w.Code != 204 {
		t.Fatalf("dismiss dead = %d", w.Code)
	}

	logged := buf.String()
	for _, want := range []string{
		`"msg":"session created"`,
		`"msg":"session killed"`,
		`"msg":"session dismissed"`,
		`"session_id":`,
		`"tmux_name":`,
		`"tool_id":`,
		`"directory_id":`,
	} {
		if !strings.Contains(logged, want) {
			t.Fatalf("session log missing %q: %s", want, logged)
		}
	}
	if strings.Contains(logged, dir.Path) {
		t.Fatalf("session log exposed directory path: %s", logged)
	}
}

func TestCreateSessionSubdir(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	base := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, "web", "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir, _ := st.CreateDir("tmp", base)

	w := do(t, s, "POST", "/api/sessions", token,
		fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":"web/src"}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	sess := onlySession(t, w)
	if want := filepath.Join(base, "web", "src"); sess.Dir != want {
		t.Fatalf("session dir = %q, want %q", sess.Dir, want)
	}
	if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
		t.Fatal("tmux session not created")
	}

	// When base is a symlink alias, the session's dir stays in the configured
	// directory's namespace rather than adopting the target it resolves to.
	linkDir := t.TempDir()
	symlinkBase := filepath.Join(linkDir, "alias")
	if err := os.Symlink(base, symlinkBase); err != nil {
		t.Fatal(err)
	}
	dir2, _ := st.CreateDir("alias", symlinkBase)
	w2 := do(t, s, "POST", "/api/sessions", token,
		fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":"web/src"}`, tool.ID, dir2.ID))
	if w2.Code != 201 {
		t.Fatalf("create with symlink base = %d: %s", w2.Code, w2.Body.String())
	}
	sess2 := onlySession(t, w2)
	if want := filepath.Join(symlinkBase, "web", "src"); sess2.Dir != want {
		t.Fatalf("session dir = %q, want %q", sess2.Dir, want)
	}
}

// resolveSubdir returns the lexical join, not the symlink-resolved path. That
// is only safe because Join cleans `..` before any symlink is followed: a
// symlink inside base pointing deeper into base must not let `link/../..`
// pass the resolved-path check while the lexical join lands outside base.
func TestResolveSubdirLexicalEscape(t *testing.T) {
	parent := t.TempDir()
	base := filepath.Join(parent, "base")
	if err := os.MkdirAll(filepath.Join(base, "x", "y"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(parent, "z"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "z"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(base, "x", "y"), filepath.Join(base, "link")); err != nil {
		t.Fatal(err)
	}
	for _, subdir := range []string{"link/../../z", "link/../../../z", "x/y/../../../z"} {
		if got, err := resolveSubdir(base, subdir); err == nil {
			t.Errorf("resolveSubdir(%q) = %q, want error", subdir, got)
		}
	}
	// Dot-dot that stays inside is still fine, as is descending through the link.
	for subdir, want := range map[string]string{
		"x/y/..": filepath.Join(base, "x"),
		"link":   filepath.Join(base, "link"),
		"./z":    filepath.Join(base, "z"),
		"x/../z": filepath.Join(base, "z"),
	} {
		got, err := resolveSubdir(base, subdir)
		if err != nil || got != want {
			t.Errorf("resolveSubdir(%q) = %q, %v; want %q", subdir, got, err, want)
		}
	}
}

// tmux can silently fall back to HOME if it can't enter a place that was
// valid when configured. Reject it before creating any rows or sessions.
func TestCreateSessionUnavailablePlace(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, err := st.CreateTool("sh", "sleep 60")
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	dir, err := st.CreateDir("project", base)
	if err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID)
	check := func() {
		t.Helper()
		if w := do(t, s, "POST", "/api/sessions", token, body); w.Code != 400 {
			t.Errorf("launch = %d, want 400: %s", w.Code, w.Body.String())
		}
	}
	if os.Geteuid() != 0 {
		if err := os.Chmod(base, 0o600); err != nil {
			t.Fatal(err)
		}
		check()
	}
	if err := os.Remove(base); err != nil {
		t.Fatal(err)
	}
	check()
	if err := os.WriteFile(base, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	check()
	if sessions, err := st.ListSessions(); err != nil || len(sessions) != 0 {
		t.Fatalf("sessions = %v, err = %v, want none", sessions, err)
	}
}

// The configured dirs are the whole allow-list of launch locations: a subdir
// must not reach outside one, and must not create anything.
func TestCreateSessionSubdirRejected(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	base := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(base, "escape")); err != nil {
		t.Fatal(err)
	}
	dir, _ := st.CreateDir("tmp", base)

	for _, subdir := range []string{"..", "../..", "web/../..", "escape", "/etc", "missing"} {
		body := fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":%q}`, tool.ID, dir.ID, subdir)
		if w := do(t, s, "POST", "/api/sessions", token, body); w.Code != 400 {
			t.Fatalf("subdir %q = %d, want 400: %s", subdir, w.Code, w.Body.String())
		}
	}
	if _, err := os.Stat(filepath.Join(base, "missing")); !os.IsNotExist(err) {
		t.Fatalf("a rejected launch created the subdirectory: %v", err)
	}
	sessions, _ := st.ListSessions()
	if len(sessions) != 0 {
		t.Fatalf("rejected launches left rows: %+v", sessions)
	}
}

// A tmux session bearing the name the next row would get has no DB row: the
// database was moved aside, say, so IDs restarted at 1. Nothing proves it is
// junk, and it may be running the user's work, so create must leave it alone.
func TestCreateSessionSkipsNameHeldByLiveTmuxSession(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())

	held := s.cfg.Tmux.SessionName(1) // fresh DB: the next session row gets ID 1
	if err := s.cfg.Tmux.CreateSession(held, t.TempDir(), "sleep 60"); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	sess := onlySession(t, w)
	if sess.TmuxName == held {
		t.Fatalf("new session took the held name %q", held)
	}
	if got := fmt.Sprintf("mm-%d", sess.ID); sess.TmuxName != got {
		t.Fatalf("tmux name = %q, want %q: attach and Reconcile assume mm-{id}", sess.TmuxName, got)
	}
	if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
		t.Fatal("tmux session not created")
	}
	if !s.cfg.Tmux.IsAlive(held) {
		t.Fatal("held session was killed")
	}
	rows, err := st.ListSessions()
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].ID != sess.ID {
		t.Fatalf("rows = %+v, want only the new session: a skipped ID must leave no row", rows)
	}
}

// The skip applies per command, and a held name in the middle of a group must
// not split it.
func TestGroupLaunchSkipsHeldNameMidway(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("pair", "sleep 60 ;; sleep 61")
	dir, _ := st.CreateDir("tmp", t.TempDir())

	held := s.cfg.Tmux.SessionName(2)
	if err := s.cfg.Tmux.CreateSession(held, t.TempDir(), "sleep 60"); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	var created []store.Session
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if len(created) != 2 || created[0].TmuxName != "mm-1" || created[1].TmuxName != "mm-3" {
		t.Fatalf("created = %+v, want mm-1 and mm-3", created)
	}
	if !s.cfg.Tmux.IsAlive(held) {
		t.Fatal("held session was killed")
	}
}

// Rollback undoes what this launch started, and only that.
func TestFailedCreateLeavesHeldSessionRunning(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("oversized", strings.Repeat("x", 2<<20))
	dir, _ := st.CreateDir("tmp", t.TempDir())

	held := s.cfg.Tmux.SessionName(1)
	if err := s.cfg.Tmux.CreateSession(held, t.TempDir(), "sleep 60"); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "POST", "/api/sessions", token,
		fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("create with oversized command = %d: %s", w.Code, w.Body.String())
	}
	if !s.cfg.Tmux.IsAlive(held) {
		t.Fatal("failed launch killed the held session")
	}
	if rows, _ := st.ListSessions(); len(rows) != 0 {
		t.Fatalf("failed launch left rows: %+v", rows)
	}
}

func TestCreateSessionBadTool(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	if w := do(t, s, "POST", "/api/sessions", token, `{"toolId":999,"dirId":999}`); w.Code != 400 {
		t.Fatalf("bad refs = %d, want 400", w.Code)
	}
}

func TestReconcileMarksDead(t *testing.T) {
	s, st, _ := newTmuxTestServer(t)
	s.reconcileGrace = 0 // the row below is brand new; skip the create-race grace
	tool, _ := st.CreateTool("sh", "sleep 60")
	// DB row without a live tmux session (simulates daemon restart after reboot).
	sess, _ := st.CreateSession(tool.ID, "/tmp")
	buf := captureLogs(t)
	dead, err := s.Reconcile()
	if err != nil {
		t.Fatal(err)
	}
	if len(dead) != 1 || dead[0].ID != sess.ID {
		t.Fatalf("dead = %+v", dead)
	}
	got, _ := st.GetSession(sess.ID)
	if got.Status != "dead" {
		t.Fatalf("status = %s", got.Status)
	}
	logged := buf.String()
	if !strings.Contains(logged, `"msg":"session died"`) ||
		!strings.Contains(logged, fmt.Sprintf(`"session_id":%d`, sess.ID)) {
		t.Fatalf("reconciled death not logged: %s", logged)
	}
}

// Reconcile acts on running rows only: a row already dead is not declared
// dead a second time, however long it waits to be dismissed.
func TestReconcileLeavesDeadRowsAlone(t *testing.T) {
	s, st, _ := newTmuxTestServer(t)
	s.reconcileGrace = 0
	tool, _ := st.CreateTool("sh", "sleep 60")
	already, _ := st.CreateSession(tool.ID, "/tmp")
	if err := st.SetSessionStatus(already.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	gone, _ := st.CreateSession(tool.ID, "/tmp")
	dead, err := s.Reconcile()
	if err != nil {
		t.Fatal(err)
	}
	if len(dead) != 1 || dead[0].ID != gone.ID || dead[0].Status != "dead" {
		t.Fatalf("dead = %+v, want only session %d", dead, gone.ID)
	}
	if dead, err = s.Reconcile(); err != nil || len(dead) != 0 {
		t.Fatalf("second pass = %+v, %v; want nothing newly dead", dead, err)
	}
	for _, id := range []int64{already.ID, gone.ID} {
		if got, err := st.GetSession(id); err != nil || got.Status != "dead" {
			t.Fatalf("session %d = %+v, %v; want a dead row still present", id, got, err)
		}
	}
}

// A freshly-inserted row whose tmux session does not exist yet (creation in
// flight) must survive a reconcile tick.
func TestReconcileSparesFreshSessions(t *testing.T) {
	s, st, _ := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	sess, _ := st.CreateSession(tool.ID, "/tmp")
	buf := captureLogs(t)
	dead, err := s.Reconcile()
	if err != nil {
		t.Fatal(err)
	}
	if len(dead) != 0 {
		t.Fatalf("dead = %+v, want none within the grace period", dead)
	}
	got, _ := st.GetSession(sess.ID)
	if got.Status != "running" {
		t.Fatalf("status = %s, want running", got.Status)
	}
	if strings.Contains(buf.String(), `"msg":"session died"`) {
		t.Fatalf("no-op reconcile logged a death: %s", buf.String())
	}
}

// fakeTmux puts a shell script named tmux first on PATH and returns the file
// its invocations are logged to (one line of args per call).
func fakeTmux(t *testing.T, script string) string {
	t.Helper()
	dir := t.TempDir()
	log := dir + "/calls.log"
	body := "#!/bin/sh\necho \"$@\" >> \"" + log + "\"\n" + script
	if err := os.WriteFile(dir+"/tmux", []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	return log
}

// One reconcile pass must issue a single tmux listing — not one has-session
// per row — and only sessions confirmed absent from it may be marked dead.
func TestReconcileUsesOneListing(t *testing.T) {
	s, st, _ := newTestServer(t, true)
	s.cfg.Tmux = tmuxmgr.New("mm", "unused")
	s.reconcileGrace = 0
	tool, _ := st.CreateTool("sh", "sleep 60")
	a, _ := st.CreateSession(tool.ID, "/tmp") // mm-1: absent → dead
	b, _ := st.CreateSession(tool.ID, "/tmp") // mm-2: listed → stays running
	c, _ := st.CreateSession(tool.ID, "/tmp") // mm-3: absent → dead

	log := fakeTmux(t, "echo mm-2\n")
	dead, err := s.Reconcile()
	if err != nil {
		t.Fatal(err)
	}
	if len(dead) != 2 || dead[0].ID != a.ID || dead[1].ID != c.ID {
		t.Fatalf("dead = %+v, want sessions %d and %d", dead, a.ID, c.ID)
	}
	if got, _ := st.GetSession(b.ID); got.Status != "running" {
		t.Fatalf("listed session status = %s, want running", got.Status)
	}
	calls, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(calls)), "\n")
	if len(lines) != 1 || !strings.Contains(lines[0], "list-sessions") {
		t.Fatalf("tmux calls = %q, want exactly one list-sessions", lines)
	}
}

// A tmux command error (as opposed to "no server running") confirms nothing:
// live rows must survive the pass untouched.
func TestReconcileSparesLiveRowsOnTmuxError(t *testing.T) {
	s, st, _ := newTestServer(t, true)
	s.cfg.Tmux = tmuxmgr.New("mm", "unused")
	s.reconcileGrace = 0
	tool, _ := st.CreateTool("sh", "sleep 60")
	sess, _ := st.CreateSession(tool.ID, "/tmp")

	fakeTmux(t, "echo 'lost server' >&2\nexit 2\n")
	dead, err := s.Reconcile()
	if err == nil {
		t.Fatal("Reconcile() = nil error, want the tmux failure surfaced")
	}
	if len(dead) != 0 {
		t.Fatalf("dead = %+v, want none on a failed listing", dead)
	}
	if got, _ := st.GetSession(sess.ID); got.Status != "running" {
		t.Fatalf("status = %s, want running after transient tmux error", got.Status)
	}
}

// A kill that fails for a real reason (not "already gone") must preserve the
// running row and surface the error — marking it dead would orphan a live
// tmux session with no UI handle to it.
func TestKillFailurePreservesRunningRow(t *testing.T) {
	s, st, token := func() (*Server, *store.Store, string) {
		s, st, am := newTestServer(t, true)
		s.cfg.Tmux = tmuxmgr.New("mm", "unused")
		token, _ := am.CreateSession("UA")
		return s, st, token
	}()
	tool, _ := st.CreateTool("sh", "sleep 60")
	sess, _ := st.CreateSession(tool.ID, "/tmp")

	fakeTmux(t, "echo 'lost server' >&2\nexit 2\n")
	if w := do(t, s, "DELETE", fmt.Sprintf("/api/sessions/%d", sess.ID), token); w.Code != 500 {
		t.Fatalf("kill with failing tmux = %d, want 500", w.Code)
	}
	if got, _ := st.GetSession(sess.ID); got.Status != "running" {
		t.Fatalf("status = %s, want running preserved on kill failure", got.Status)
	}
}

// Killing a session whose tmux server is gone (reboot) still succeeds: the
// session is already absent, so the row is marked dead and 204 returned.
func TestKillAfterRebootMarksDead(t *testing.T) {
	s, st, am := newTestServer(t, true)
	s.cfg.Tmux = tmuxmgr.New("mm", "unused")
	token, _ := am.CreateSession("UA")
	tool, _ := st.CreateTool("sh", "sleep 60")
	sess, _ := st.CreateSession(tool.ID, "/tmp")

	fakeTmux(t, "echo 'no server running on /tmp/x' >&2\nexit 1\n")
	if w := do(t, s, "DELETE", fmt.Sprintf("/api/sessions/%d", sess.ID), token); w.Code != 204 {
		t.Fatalf("kill after reboot = %d, want 204", w.Code)
	}
	if got, _ := st.GetSession(sess.ID); got.Status != "dead" {
		t.Fatalf("status = %s, want dead", got.Status)
	}
}

func TestLayoutAPI(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	if w := do(t, s, "GET", "/api/layout", token); w.Code != 200 || w.Body.String() != "{}\n" && w.Body.String() != "{}" {
		t.Fatalf("empty layout = %d %q", w.Code, w.Body.String())
	}
	doc := `{"shape":{"rows":2,"cols":2},"tiles":[null,null,null,null]}`
	buf := captureLogs(t)
	if w := do(t, s, "PUT", "/api/layout", token, doc); w.Code != 204 {
		t.Fatalf("put layout = %d", w.Code)
	}
	if logged := buf.String(); !strings.Contains(logged, `"msg":"layout changed"`) {
		t.Fatalf("layout change not logged: %s", logged)
	}
	w := do(t, s, "GET", "/api/layout", token)
	var got, want map[string]any
	json.Unmarshal(w.Body.Bytes(), &got)
	json.Unmarshal([]byte(doc), &want)
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("layout = %v", got)
	}
}

func TestLayoutRejectsNonJSON(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	if w := do(t, s, "PUT", "/api/layout", token, "{not json"); w.Code != 400 {
		t.Fatalf("put garbage layout = %d, want 400", w.Code)
	}
}

func TestListSessionsIncludesRepoURL(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	repo := t.TempDir()
	for _, args := range [][]string{
		{"-C", repo, "init"},
		{"-C", repo, "remote", "add", "origin", "git@github.com:org/repo.git"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)
	st.CreateSession(tool.ID, t.TempDir()) // no repo → no repoUrl
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "GET", "/api/sessions", token)
	if w.Code != 200 {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var got []struct {
		Dir     string `json:"dir"`
		RepoURL string `json:"repoUrl"`
	}
	json.Unmarshal(w.Body.Bytes(), &got)
	if len(got) != 2 {
		t.Fatalf("len = %d, want 2", len(got))
	}
	if got[0].RepoURL != "https://github.com/org/repo" {
		t.Errorf("repo session repoUrl = %q", got[0].RepoURL)
	}
	if got[1].RepoURL != "" {
		t.Errorf("non-repo session repoUrl = %q", got[1].RepoURL)
	}
}

func TestListSessionsIncludesBranchAndGitState(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	repo := t.TempDir()
	for _, args := range [][]string{
		{"-C", repo, "init"},
		{"-C", repo, "checkout", "-b", "feat"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	// A commit with no remote makes the branch never-pushed; a.txt stays
	// untracked on top of it.
	for _, args := range [][]string{
		{"-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=test", "commit", "--allow-empty", "-m", "init"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if err := os.WriteFile(repo+"/a.txt", []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)
	st.CreateSession(tool.ID, t.TempDir()) // no repo → no branch/state
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "GET", "/api/sessions", token)
	if w.Code != 200 {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var got []struct {
		Branch     string `json:"branch"`
		GitState   string `json:"gitState"`
		NoUpstream bool   `json:"noUpstream"`
	}
	json.Unmarshal(w.Body.Bytes(), &got)
	if len(got) != 2 {
		t.Fatalf("len = %d, want 2", len(got))
	}
	if got[0].Branch != "feat" || got[0].GitState != "untracked" {
		t.Errorf("repo session = (%q, %q), want (feat, untracked)", got[0].Branch, got[0].GitState)
	}
	if !got[0].NoUpstream {
		t.Error("repo session noUpstream = false, want true (committed, no remote)")
	}
	if got[1].Branch != "" || got[1].GitState != "" || got[1].NoUpstream {
		t.Errorf("non-repo session = (%q, %q, %v), want empty", got[1].Branch, got[1].GitState, got[1].NoUpstream)
	}
}

func TestCheckGitInfoBroadcastsOnChange(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, _ := newTestServer(t, true)

	repo := t.TempDir()
	if out, err := exec.Command("git", "-C", repo, "init").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)

	ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(ch)
	drain := func() []string {
		var events []string
		for {
			select {
			case raw := <-ch:
				var ev struct {
					Type string `json:"type"`
				}
				json.Unmarshal(raw, &ev)
				events = append(events, ev.Type)
			default:
				return events
			}
		}
	}

	// First sighting of the dir: the session list only serves this cache,
	// so clients must be told to refetch.
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if evs := drain(); len(evs) != 1 || evs[0] != "git_changed" {
		t.Fatalf("first tick broadcast %v, want [git_changed]", evs)
	}

	// No change → still no broadcast.
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if evs := drain(); len(evs) != 0 {
		t.Fatalf("unchanged tick broadcast %v, want none", evs)
	}

	// New untracked file → one git_changed.
	if err := os.WriteFile(repo+"/a.txt", []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if evs := drain(); len(evs) != 1 || evs[0] != "git_changed" {
		t.Fatalf("changed tick broadcast %v, want [git_changed]", evs)
	}
}

func TestGitBackoff(t *testing.T) {
	cfg, _, _ := newTestServerCfg(t, true)
	s := New(cfg) // the pacing a real daemon runs with, not newTestServer's
	if s.gitCostFactor != 20 {
		t.Fatalf("gitCostFactor = %d, want 20 (the cases below assume it)", s.gitCostFactor)
	}
	cases := []struct {
		cost, want time.Duration
	}{
		// Cheap enough to fit the budget at the tick rate: checked every tick.
		{20 * time.Millisecond, 0},
		{gitCheckInterval / 20, 0},
		// Past that, the wait scales with the cost...
		{time.Second, 20 * time.Second},
		{5 * time.Second, 100 * time.Second},
		// ...up to the cap that bounds how stale a tile's git state can get.
		{time.Minute, gitMaxInterval},
	}
	for _, c := range cases {
		if got := s.gitBackoff(c.cost); got != c.want {
			t.Errorf("gitBackoff(%v) = %v, want %v", c.cost, got, c.want)
		}
	}
}

func TestCheckGitInfoBacksOffCostlyDirs(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, _ := newTestServer(t, true)
	// Make any real git run count as costly, standing in for a monorepo
	// where one status takes seconds.
	s.gitCostFactor = 1_000_000_000

	repo := t.TempDir()
	if out, err := exec.Command("git", "-C", repo, "init").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	sess, _ := st.CreateSession(tool.ID, repo)

	ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(ch)
	events := func() int {
		n := 0
		for {
			select {
			case <-ch:
				n++
			default:
				return n
			}
		}
	}
	state := func() (string, bool) {
		s.gitMu.RLock()
		defer s.gitMu.RUnlock()
		info, ok := s.gitSeen[repo]
		return info.State, ok
	}
	check := func() {
		t.Helper()
		if err := s.CheckGitInfo(); err != nil {
			t.Fatal(err)
		}
	}

	check()
	if n := events(); n != 1 {
		t.Fatalf("first check broadcast %d events, want 1", n)
	}

	// The dir changes, but its last check was costly: the next tick leaves it
	// alone and keeps serving what that check found.
	if err := os.WriteFile(repo+"/a.txt", []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	check()
	if n := events(); n != 0 {
		t.Fatalf("backed-off check broadcast %d events, want none", n)
	}
	if got, ok := state(); !ok || got != "clean" {
		t.Fatalf("backed-off dir state = %q, %v; want the earlier clean result kept", got, ok)
	}

	// Once the wait has passed the dir is inspected again.
	makeGitDue(s, repo)
	check()
	if n := events(); n != 1 {
		t.Fatalf("due check broadcast %d events, want 1", n)
	}
	if got, _ := state(); got != "untracked" {
		t.Fatalf("due dir state = %q, want untracked", got)
	}

	// The wait dies with the dir's last running session, so a dir that comes
	// back later is inspected straight away.
	if err := st.SetSessionStatus(sess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	check()
	s.gitMu.RLock()
	_, waiting := s.gitPaces[repo]
	s.gitMu.RUnlock()
	if waiting {
		t.Error("dead dir kept its back-off")
	}
}

// makeGitDue ends the wait a costly dir is serving, as time passing would.
func makeGitDue(s *Server, dir string) {
	s.gitMu.Lock()
	defer s.gitMu.Unlock()
	pace := s.gitPaces[dir]
	pace.due = time.Now().Add(-time.Second)
	s.gitPaces[dir] = pace
}

func TestListSessionsAdvisesSpeedupsOnlyForCostlyRepos(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	// Keep the machine's own git config out of what the repo is seen to lack.
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	repo := t.TempDir()
	if out, err := exec.Command("git", "-C", repo, "init").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)
	st.CreateSession(tool.ID, t.TempDir()) // not a repo: nothing to advise, however slow

	type advice struct {
		CostMs   *int64   `json:"costMs"`
		EveryMs  int64    `json:"everyMs"`
		Settings []string `json:"settings"`
	}
	list := func() []*advice {
		t.Helper()
		if err := s.CheckGitInfo(); err != nil {
			t.Fatal(err)
		}
		w := do(t, s, "GET", "/api/sessions", token)
		if w.Code != 200 {
			t.Fatalf("list = %d: %s", w.Code, w.Body.String())
		}
		var got []struct {
			GitAdvice *advice `json:"gitAdvice"`
		}
		json.Unmarshal(w.Body.Bytes(), &got)
		if len(got) != 2 {
			t.Fatalf("len = %d, want 2", len(got))
		}
		return []*advice{got[0].GitAdvice, got[1].GitAdvice}
	}

	// A repo whose status is cheap is left alone: the settings would buy nothing.
	if got := list(); got[0] != nil || got[1] != nil {
		t.Fatalf("cheap dirs advised: %+v, %+v", got[0], got[1])
	}

	// Make any real git run count as costly, standing in for a monorepo.
	s.gitCostFactor = 1_000_000_000
	got := list()
	if got[0] == nil {
		t.Fatal("costly repo with neither setting on got no advice")
	}
	if !slices.Contains(got[0].Settings, "core.untrackedCache") {
		t.Errorf("advised settings = %v, want core.untrackedCache among them", got[0].Settings)
	}
	if got[0].CostMs == nil {
		t.Error("advice carries no cost")
	}
	if want := gitMaxInterval.Milliseconds(); got[0].EveryMs != want {
		t.Errorf("advice everyMs = %d, want %d (the wait the dir is serving)", got[0].EveryMs, want)
	}
	if got[1] != nil {
		t.Errorf("non-repo dir advised: %+v", got[1])
	}

	// Turning a setting on drops it from the advice at the dir's next
	// inspection, and clients are told so the mark can go.
	if out, err := exec.Command("git", "-C", repo, "config", "core.untrackedCache", "true").CombinedOutput(); err != nil {
		t.Fatalf("git config: %v\n%s", err, out)
	}
	makeGitDue(s, repo)
	ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(ch)
	got = list()
	if got[0] != nil && slices.Contains(got[0].Settings, "core.untrackedCache") {
		t.Errorf("advice still names core.untrackedCache after it was turned on: %v", got[0].Settings)
	}
	select {
	case <-ch:
	default:
		t.Error("changed advice broadcast nothing")
	}
}

func TestCheckGitInfoCachesURLLookups(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, _ := newTestServer(t, true)

	repo := t.TempDir()
	for _, args := range [][]string{
		{"-C", repo, "init"},
		{"-C", repo, "remote", "add", "origin", "git@github.com:org/repo.git"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	plain := t.TempDir() // not a repo: its lookup is negative
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)
	plainSess, _ := st.CreateSession(tool.ID, plain)

	lookup := func(dir string) (urlLookup, bool) {
		t.Helper()
		s.gitMu.RLock()
		defer s.gitMu.RUnlock()
		u, ok := s.gitURLs[dir]
		return u, ok
	}

	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if u, ok := lookup(repo); !ok || u.url != "https://github.com/org/repo" {
		t.Fatalf("repo lookup = %+v, %v; want cached github url", u, ok)
	}
	if u, ok := lookup(plain); !ok || u.url != "" {
		t.Fatalf("plain lookup = %+v, %v; want cached negative", u, ok)
	}

	// A fresh entry is served as-is: a planted value surviving the tick
	// proves git config did not run again.
	s.gitMu.Lock()
	s.gitURLs[plain] = urlLookup{url: "https://github.com/planted/fresh", at: time.Now()}
	s.gitURLs[repo] = urlLookup{url: "https://github.com/planted/stale", at: time.Now().Add(-2 * gitURLTTL)}
	s.gitMu.Unlock()
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if u, _ := lookup(plain); u.url != "https://github.com/planted/fresh" {
		t.Errorf("fresh entry re-looked-up: %+v", u)
	}
	// An expired entry is looked up again.
	if u, _ := lookup(repo); u.url != "https://github.com/org/repo" {
		t.Errorf("stale entry not refreshed: %+v", u)
	}

	// Once no running session uses the dir, its lookup is dropped.
	if err := st.SetSessionStatus(plainSess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	if u, ok := lookup(plain); ok {
		t.Errorf("dead dir lookup kept: %+v", u)
	}
}

func TestListSessionsSkipsDeadDirs(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	// Set up two distinct git repos.
	deadRepo := t.TempDir()
	liveRepo := t.TempDir()
	for _, repo := range []string{deadRepo, liveRepo} {
		for _, args := range [][]string{
			{"-C", repo, "init"},
			{"-C", repo, "remote", "add", "origin", "git@github.com:org/repo.git"},
			{"-C", repo, "checkout", "-b", "main"},
		} {
			if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
		}
	}

	tool, _ := st.CreateTool("sh", "sleep 60")
	deadSess, _ := st.CreateSession(tool.ID, deadRepo)
	if err := st.SetSessionStatus(deadSess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	liveSess, _ := st.CreateSession(tool.ID, liveRepo)

	// Also add a dead session sharing the live directory.
	sharedDeadSess, _ := st.CreateSession(tool.ID, liveRepo)
	if err := st.SetSessionStatus(sharedDeadSess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}

	w := do(t, s, "GET", "/api/sessions", token)
	if w.Code != 200 {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var got []struct {
		ID      int64  `json:"id"`
		Dir     string `json:"dir"`
		Status  string `json:"status"`
		RepoURL string `json:"repoUrl"`
		Branch  string `json:"branch"`
	}
	json.Unmarshal(w.Body.Bytes(), &got)
	if len(got) != 3 {
		t.Fatalf("len = %d, want 3", len(got))
	}

	// deadRepo has no running session: git resolution must be skipped.
	if got[0].ID != deadSess.ID || got[0].RepoURL != "" || got[0].Branch != "" {
		t.Errorf("dead-only repo session = (%q, %q), want empty", got[0].RepoURL, got[0].Branch)
	}
	// liveRepo has a running session: git resolution runs.
	if got[1].ID != liveSess.ID || got[1].RepoURL != "https://github.com/org/repo" || got[1].Branch != "main" {
		t.Errorf("live repo session = (%q, %q), want github/main", got[1].RepoURL, got[1].Branch)
	}
	// sharedDeadSess shares liveRepo: receives resolved info from the live directory.
	if got[2].ID != sharedDeadSess.ID || got[2].RepoURL != "https://github.com/org/repo" || got[2].Branch != "main" {
		t.Errorf("shared dead repo session = (%q, %q), want github/main", got[2].RepoURL, got[2].Branch)
	}

	// Ensure deadRepo was never cached in gitSeen.
	s.gitMu.RLock()
	defer s.gitMu.RUnlock()
	if _, ok := s.gitSeen[deadRepo]; ok {
		t.Errorf("deadRepo was cached in gitSeen, want skipped")
	}
	if _, ok := s.gitSeen[liveRepo]; !ok {
		t.Errorf("liveRepo missing from gitSeen cache")
	}
}

func TestListSessionsServesFromCache(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	repo := t.TempDir()
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)

	// Pre-populate the cache with custom info.
	s.gitMu.Lock()
	s.gitSeen = map[string]dirGitInfo{
		repo: {
			url: "https://github.com/custom/cache",
			Status: gitinfo.Status{
				Branch: "cached-branch",
				State:  "clean",
			},
		},
	}
	s.gitMu.Unlock()

	// GET /api/sessions should serve directly from the cache without running git.
	w := do(t, s, "GET", "/api/sessions", token)
	if w.Code != 200 {
		t.Fatalf("list = %d: %s", w.Code, w.Body.String())
	}
	var got []struct {
		RepoURL  string `json:"repoUrl"`
		Branch   string `json:"branch"`
		GitState string `json:"gitState"`
	}
	json.Unmarshal(w.Body.Bytes(), &got)
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1", len(got))
	}
	if got[0].RepoURL != "https://github.com/custom/cache" || got[0].Branch != "cached-branch" || got[0].GitState != "clean" {
		t.Errorf("got cached values (%q, %q, %q), want custom cache values",
			got[0].RepoURL, got[0].Branch, got[0].GitState)
	}
}

func TestListSessionsLeavesUncachedDirsToTick(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	s, st, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")

	repo := t.TempDir()
	for _, args := range [][]string{
		{"-C", repo, "init"},
		{"-C", repo, "checkout", "-b", "main"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	tool, _ := st.CreateTool("sh", "sleep 60")
	st.CreateSession(tool.ID, repo)

	branches := func() []string {
		t.Helper()
		w := do(t, s, "GET", "/api/sessions", token)
		if w.Code != 200 {
			t.Fatalf("list = %d: %s", w.Code, w.Body.String())
		}
		var got []struct {
			Branch string `json:"branch"`
		}
		json.Unmarshal(w.Body.Bytes(), &got)
		var out []string
		for _, g := range got {
			out = append(out, g.Branch)
		}
		return out
	}

	// Cold cache: the request must not run git, and must not fill the cache.
	if got := branches(); len(got) != 1 || got[0] != "" {
		t.Fatalf("cold list branches = %v, want [\"\"]", got)
	}
	s.gitMu.RLock()
	_, cached := s.gitSeen[repo]
	s.gitMu.RUnlock()
	if cached {
		t.Fatal("list request resolved git into the cache")
	}

	ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(ch)
	if err := s.CheckGitInfo(); err != nil {
		t.Fatal(err)
	}
	select {
	case raw := <-ch:
		var ev struct {
			Type string `json:"type"`
		}
		json.Unmarshal(raw, &ev)
		if ev.Type != "git_changed" {
			t.Fatalf("tick broadcast %q, want git_changed", ev.Type)
		}
	default:
		t.Fatal("tick that filled the cache did not broadcast")
	}
	if got := branches(); len(got) != 1 || got[0] != "main" {
		t.Fatalf("warm list branches = %v, want [main]", got)
	}
}

func TestSessionRename(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	buf := captureLogs(t)

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	sess := onlySession(t, w)
	path := fmt.Sprintf("/api/sessions/%d/label", sess.ID)

	// Rename → 200 with the updated session, and the list agrees.
	w = do(t, s, "PUT", path, token, `{"label":"  api refactor  "}`)
	if w.Code != 200 {
		t.Fatalf("rename = %d: %s", w.Code, w.Body.String())
	}
	var got store.Session
	json.Unmarshal(w.Body.Bytes(), &got)
	if got.Label != "api refactor" {
		t.Fatalf("label = %q, want trimmed %q", got.Label, "api refactor")
	}
	w = do(t, s, "GET", "/api/sessions", token)
	if !strings.Contains(w.Body.String(), `"label":"api refactor"`) {
		t.Fatalf("list missing label: %s", w.Body.String())
	}

	// Empty clears.
	if w = do(t, s, "PUT", path, token, `{"label":""}`); w.Code != 200 {
		t.Fatalf("clear = %d: %s", w.Code, w.Body.String())
	}
	if stored, _ := st.GetSession(sess.ID); stored.Label != "" {
		t.Fatalf("label after clear = %q", stored.Label)
	}

	// The label is user text: it must not reach the logs.
	if w = do(t, s, "PUT", path, token, `{"label":"secret-label-must-not-leak"}`); w.Code != 200 {
		t.Fatalf("rename = %d", w.Code)
	}
	logged := buf.String()
	if !strings.Contains(logged, `"msg":"session renamed"`) {
		t.Fatalf("rename not logged: %s", logged)
	}
	if strings.Contains(logged, "secret-label-must-not-leak") {
		t.Fatalf("rename log exposed the label: %s", logged)
	}
}

func TestSessionRenameValidation(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)
	path := fmt.Sprintf("/api/sessions/%d/label", sess.ID)

	// 64 runes of a multi-byte character: the cap counts runes, not bytes.
	ok := strings.Repeat("é", 64)
	if w = do(t, s, "PUT", path, token, fmt.Sprintf(`{"label":%q}`, ok)); w.Code != 200 {
		t.Fatalf("64 runes = %d: %s", w.Code, w.Body.String())
	}
	tooLong := strings.Repeat("é", 65)
	if w = do(t, s, "PUT", path, token, fmt.Sprintf(`{"label":%q}`, tooLong)); w.Code != 400 {
		t.Fatalf("65 runes = %d, want 400", w.Code)
	}
	//  is BEL: valid JSON, invalid label.
	if w = do(t, s, "PUT", path, token, `{"label":"badbell"}`); w.Code != 400 {
		t.Fatalf("control char = %d, want 400", w.Code)
	}
	if w = do(t, s, "PUT", path, token, `not json`); w.Code != 400 {
		t.Fatalf("bad body = %d, want 400", w.Code)
	}

	// Unknown id → 404, and the earlier valid label is untouched.
	if w = do(t, s, "PUT", "/api/sessions/9999/label", token, `{"label":"x"}`); w.Code != 404 {
		t.Fatalf("unknown id = %d, want 404", w.Code)
	}
	if stored, _ := st.GetSession(sess.ID); stored.Label != ok {
		t.Fatalf("label = %q, want the 64-rune value", stored.Label)
	}

	// A dead session can still be renamed — its tile stays on screen.
	if w = do(t, s, "DELETE", fmt.Sprintf("/api/sessions/%d", sess.ID), token); w.Code != 204 {
		t.Fatalf("kill = %d", w.Code)
	}
	if w = do(t, s, "PUT", path, token, `{"label":"post mortem"}`); w.Code != 200 {
		t.Fatalf("rename dead = %d: %s", w.Code, w.Body.String())
	}
}

func TestSessionRenameBroadcasts(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	ch := s.hub.Subscribe()
	defer s.hub.Unsubscribe(ch)
	if w = do(t, s, "PUT", fmt.Sprintf("/api/sessions/%d/label", sess.ID), token, `{"label":"watched"}`); w.Code != 200 {
		t.Fatalf("rename = %d", w.Code)
	}
	select {
	case raw := <-ch:
		var ev struct {
			Type    string        `json:"type"`
			Payload store.Session `json:"payload"`
		}
		if err := json.Unmarshal(raw, &ev); err != nil {
			t.Fatalf("event %s: %v", raw, err)
		}
		if ev.Type != "session_renamed" || ev.Payload.Label != "watched" {
			t.Fatalf("event = %s", raw)
		}
	case <-time.After(time.Second):
		t.Fatal("no session_renamed event")
	}
}

func TestCreateSessionRecordsSubdirHistory(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	base := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, "web", "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir, _ := st.CreateDir("tmp", base)

	body := fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":"web/src"}`, tool.ID, dir.ID)
	if w := do(t, s, "POST", "/api/sessions", token, body); w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	got, err := st.ListSubdirs(dir.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0] != "web/src" {
		t.Fatalf("history = %v, want [web/src]", got)
	}
}

// History is a list of subdirs that worked. A rejected subdir is a typo, and
// offering a typo back as a suggestion is worse than forgetting it.
func TestRejectedAndEmptySubdirsAreNotRecorded(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	base := t.TempDir()
	dir, _ := st.CreateDir("tmp", base)

	for _, subdir := range []string{"..", "missing", "/etc"} {
		body := fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":%q}`, tool.ID, dir.ID, subdir)
		if w := do(t, s, "POST", "/api/sessions", token, body); w.Code != 400 {
			t.Fatalf("subdir %q = %d, want 400", subdir, w.Code)
		}
	}
	body := fmt.Sprintf(`{"toolId":%d,"dirId":%d,"subdir":""}`, tool.ID, dir.ID)
	if w := do(t, s, "POST", "/api/sessions", token, body); w.Code != 201 {
		t.Fatalf("create with no subdir = %d: %s", w.Code, w.Body.String())
	}
	if got, _ := st.ListSubdirs(dir.ID); len(got) != 0 {
		t.Fatalf("history = %v, want empty", got)
	}
}

// A tool whose command carries the group separator launches one session per
// command, each labelled with the program it runs — sessions record a tool,
// not a command, so without the label every tile in the group reads the same.
func TestSessionGroupLaunch(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("dev", "sleep 60 ;; cat")
	dir, _ := st.CreateDir("tmp", t.TempDir())

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	var sessions []store.Session
	if err := json.Unmarshal(w.Body.Bytes(), &sessions); err != nil {
		t.Fatalf("decode: %v (body %s)", err, w.Body.String())
	}
	if len(sessions) != 2 {
		t.Fatalf("got %d sessions, want 2: %+v", len(sessions), sessions)
	}
	wantLabels := []string{"sleep", "cat"}
	for i, sess := range sessions {
		if sess.Label != wantLabels[i] {
			t.Fatalf("session %d label = %q, want %q", i, sess.Label, wantLabels[i])
		}
		if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
			t.Fatalf("tmux session %s not created", sess.TmuxName)
		}
	}
	if sessions[0].ID == sessions[1].ID {
		t.Fatal("group returned the same session twice")
	}
	rows, _ := st.ListSessions()
	if len(rows) != 2 {
		t.Fatalf("stored %d rows, want 2", len(rows))
	}
}

// An ordinary tool is still one session, and it keeps an empty label so the
// user's own name for it is the only one a tile ever shows.
func TestSessionSingleLaunchIsUnlabelled(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	tool, _ := st.CreateTool("sh", "sleep 60")
	dir, _ := st.CreateDir("tmp", t.TempDir())

	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	if w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	var sessions []store.Session
	json.Unmarshal(w.Body.Bytes(), &sessions)
	if len(sessions) != 1 {
		t.Fatalf("got %d sessions, want 1", len(sessions))
	}
	if sessions[0].Label != "" {
		t.Fatalf("label = %q, want empty for a single-command tool", sessions[0].Label)
	}
}

// Each session of a group must run its own command, not the group's text.
func TestSessionGroupRunsEachCommand(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	workdir := t.TempDir()
	tool, _ := st.CreateTool("dev", "touch one; sleep 60 ;; touch two; sleep 60")
	dir, _ := st.CreateDir("tmp", workdir)

	if w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID)); w.Code != 201 {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for _, name := range []string{"one", "two"} {
		for {
			if _, err := os.Stat(filepath.Join(workdir, name)); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s never created: command did not run in its own session", name)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}

// A group is all-or-nothing: a session that fails halfway through takes the
// ones already started with it, so the user never has to clean up half a
// group by hand.
func TestSessionGroupRollsBackOnFailure(t *testing.T) {
	s, st, am := newTestServer(t, true)
	s.cfg.Tmux = tmuxmgr.New("mm", "unused")
	token, _ := am.CreateSession("UA")
	tool, _ := st.CreateTool("dev", "sleep 60 ;; sleep 61")
	dir, _ := st.CreateDir("tmp", t.TempDir())

	log := fakeTmux(t, `case "$*" in
  *"new-session -d -s mm-2"*) echo 'boom' >&2; exit 2 ;;
  *has-session*) exit 1 ;;
  *) exit 0 ;;
esac
`)
	if w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID)); w.Code != 500 {
		t.Fatalf("create with failing tmux = %d, want 500", w.Code)
	}
	rows, _ := st.ListSessions()
	if len(rows) != 0 {
		t.Fatalf("rows = %+v, want none after a rolled-back group", rows)
	}
	calls, _ := os.ReadFile(log)
	if !strings.Contains(string(calls), "kill-session") {
		t.Fatalf("the session that did start was not killed; tmux calls:\n%s", calls)
	}
}

// onlySession decodes a launch that was expected to start exactly one session.
// Every launch answers with a list, because a tool may be a group.
func onlySession(t *testing.T, w *httptest.ResponseRecorder) store.Session {
	t.Helper()
	var sessions []store.Session
	if err := json.Unmarshal(w.Body.Bytes(), &sessions); err != nil {
		t.Fatalf("decode sessions: %v (body %s)", err, w.Body.String())
	}
	if len(sessions) != 1 {
		t.Fatalf("got %d sessions, want 1: %+v", len(sessions), sessions)
	}
	return sessions[0]
}
