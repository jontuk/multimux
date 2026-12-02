package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jontuk/multimux/internal/store"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveFileOrder(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	one, two := t.TempDir(), t.TempDir()
	writeFile(t, filepath.Join(home, "x.txt"), "x")
	writeFile(t, filepath.Join(two, "a.txt"), "a")
	writeFile(t, filepath.Join(two, "only2.txt"), "b")
	writeFile(t, filepath.Join(one, "a.txt"), "a")
	writeFile(t, filepath.Join(one, "a2.txt"), "a")

	abs := filepath.Join(one, "a.txt")
	cases := []struct {
		name  string
		p     string
		bases []string
		want  string
		ok    bool
	}{
		{"absolute", abs, nil, abs, true},
		{"home", "~/x.txt", nil, filepath.Join(home, "x.txt"), true},
		{"second base only", "only2.txt", []string{one, two}, filepath.Join(two, "only2.txt"), true},
		{"first wins", "a.txt", []string{one, two}, filepath.Join(one, "a.txt"), true},
		{"skips empty base", "a.txt", []string{"", one}, filepath.Join(one, "a.txt"), true},
		{"missing", "nope.txt", []string{one, two}, "", false},
		{"empty", "", []string{one}, "", false},
		{"relative no bases", "a.txt", nil, "", false},
		{"cleaned", "./sub/../a.txt", []string{one}, filepath.Join(one, "a.txt"), true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, ok := resolveFile(c.p, c.bases)
			if ok != c.ok || got != c.want {
				t.Fatalf("resolveFile(%q) = %q, %v; want %q, %v", c.p, got, ok, c.want, c.ok)
			}
		})
	}
}

func TestOpenRegularRefusesFIFOWithoutBlocking(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pipe")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		f, _, err := openRegular(path)
		if f != nil {
			f.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("err = %v, want fs.ErrNotExist", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("openRegular blocked on a FIFO")
	}
}

func TestOpenRegularRefusesDirectory(t *testing.T) {
	f, _, err := openRegular(t.TempDir())
	if f != nil {
		f.Close()
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("err = %v, want fs.ErrNotExist", err)
	}
}

func TestOpenRegularOpensFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f.txt")
	writeFile(t, path, "hello")
	f, info, err := openRegular(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if info.Size() != 5 {
		t.Fatalf("size = %d", info.Size())
	}
	head, err := readHead(f)
	if err != nil || string(head) != "hello" {
		t.Fatalf("readHead = %q, %v", head, err)
	}
}

func TestClassifyFile(t *testing.T) {
	cases := []struct {
		name, head, want string
	}{
		{"shot.PNG", "\x00\x01", "image"},
		{"icon.svg", "<svg/>", "image"},
		{"a.go", "package a\n", "text"},
		{"empty", "", "text"},
		{"a.bin", "ab\x00cd", "binary"},
		{"latin1.txt", "caf\xe9", "binary"},
		{"cut.txt", strings.Repeat("a", classifyBytes-1) + "\xc3", "text"},
		{"short.txt", "a\xc3", "binary"},
	}
	for _, c := range cases {
		if got := classifyFile(c.name, []byte(c.head)); got != c.want {
			t.Errorf("classifyFile(%q) = %q, want %q", c.name, got, c.want)
		}
	}
}

type stubPanePath struct {
	dir   string
	err   error
	calls int
}

func (p *stubPanePath) PaneCurrentPath(string) (string, error) {
	p.calls++
	return p.dir, p.err
}

func newFilesTestServer(t *testing.T, pane *stubPanePath) (*Server, *store.Store, string) {
	t.Helper()
	cfg, st, am := newTestServerCfg(t, true)
	cfg.PanePath = pane
	token, err := am.CreateSession("UA")
	if err != nil {
		t.Fatal(err)
	}
	return New(cfg), st, token
}

type statResp struct {
	Results []*struct {
		Path     string `json:"path"`
		Resolved string `json:"resolved"`
		Kind     string `json:"kind"`
		Size     int64  `json:"size"`
	} `json:"results"`
}

func statURL(id int64, paths ...string) string {
	q := url.Values{"p": paths}
	return fmt.Sprintf("/api/sessions/%d/files/stat?%s", id, q.Encode())
}

func TestFileStatResolvesAgainstPaneCwdThenLaunchDir(t *testing.T) {
	cwdDir := t.TempDir()
	writeFile(t, filepath.Join(cwdDir, "cwd.png"), "12345")
	pane := &stubPanePath{dir: cwdDir}
	s, st, token := newFilesTestServer(t, pane)
	sess := runningSession(t, st)
	writeFile(t, filepath.Join(sess.Dir, "README.md"), "hello")
	w := do(t, s, "GET", statURL(sess.ID, "cwd.png", "README.md", "nope.txt"), token)
	if w.Code != 200 {
		t.Fatalf("code = %d %s", w.Code, w.Body)
	}
	var resp statResp
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 3 || resp.Results[0] == nil || resp.Results[1] == nil || resp.Results[2] != nil {
		t.Fatalf("results = %s", w.Body)
	}
	if r := resp.Results[0]; r.Path != "cwd.png" || r.Resolved != filepath.Join(cwdDir, "cwd.png") || r.Kind != "image" || r.Size != 5 {
		t.Fatalf("results[0] = %+v", r)
	}
	if r := resp.Results[1]; r.Resolved != filepath.Join(sess.Dir, "README.md") || r.Kind != "text" {
		t.Fatalf("results[1] = %+v", r)
	}
	if pane.calls != 1 {
		t.Fatalf("PaneCurrentPath calls = %d, want 1", pane.calls)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q", got)
	}
}

func TestFileStatNullForDirectoryAndFIFO(t *testing.T) {
	pane := &stubPanePath{}
	s, st, token := newFilesTestServer(t, pane)
	sess := runningSession(t, st)
	if err := os.Mkdir(filepath.Join(sess.Dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(sess.Dir, "pipe"), 0o644); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- do(t, s, "GET", statURL(sess.ID, "sub", "pipe"), token) }()
	select {
	case w := <-done:
		if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"results":[null,null]}` {
			t.Fatalf("response = %d %s", w.Code, w.Body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("request blocked")
	}
}

func TestFileStatRejectsMoreThan32Paths(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	many := make([]string, 33)
	for i := range many {
		many[i] = fmt.Sprintf("f%d", i)
	}
	if w := do(t, s, "GET", statURL(sess.ID, many...), token); w.Code != 400 {
		t.Fatalf("33 paths code = %d", w.Code)
	}
	w := do(t, s, "GET", statURL(sess.ID), token)
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"results":[]}` {
		t.Fatalf("0 paths = %d %s", w.Code, w.Body)
	}
}

func TestFileStatFallsBackWhenTmuxFails(t *testing.T) {
	pane := &stubPanePath{err: errors.New("boom")}
	s, st, token := newFilesTestServer(t, pane)
	sess := runningSession(t, st)
	writeFile(t, filepath.Join(sess.Dir, "a.txt"), "a")
	w := do(t, s, "GET", statURL(sess.ID, "a.txt"), token)
	var resp statResp
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || w.Code != 200 {
		t.Fatalf("response = %d %s", w.Code, w.Body)
	}
	if len(resp.Results) != 1 || resp.Results[0] == nil || resp.Results[0].Resolved != filepath.Join(sess.Dir, "a.txt") {
		t.Fatalf("results = %s", w.Body)
	}
}

func TestFileStatEndedSessionSkipsTmux(t *testing.T) {
	pane := &stubPanePath{dir: t.TempDir()}
	s, st, token := newFilesTestServer(t, pane)
	sess := runningSession(t, st)
	writeFile(t, filepath.Join(sess.Dir, "a.txt"), "a")
	if err := st.SetSessionStatus(sess.ID, "dead"); err != nil {
		t.Fatal(err)
	}
	w := do(t, s, "GET", statURL(sess.ID, "a.txt"), token)
	var resp statResp
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || w.Code != 200 {
		t.Fatalf("response = %d %s", w.Code, w.Body)
	}
	if len(resp.Results) != 1 || resp.Results[0] == nil || resp.Results[0].Resolved != filepath.Join(sess.Dir, "a.txt") {
		t.Fatalf("results = %s", w.Body)
	}
	if pane.calls != 0 {
		t.Fatalf("PaneCurrentPath calls = %d, want 0", pane.calls)
	}
}

func TestFileStatUnknownSession(t *testing.T) {
	s, _, token := newFilesTestServer(t, &stubPanePath{})
	if w := do(t, s, "GET", statURL(999, "a"), token); w.Code != 404 {
		t.Fatalf("unknown id code = %d", w.Code)
	}
	if w := do(t, s, "GET", "/api/sessions/abc/files/stat?p=a", token); w.Code != 400 {
		t.Fatalf("bad id code = %d", w.Code)
	}
}

func TestFileStatRequiresAuth(t *testing.T) {
	s, st, _ := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	if w := do(t, s, "GET", statURL(sess.ID, "a"), ""); w.Code != 401 {
		t.Fatalf("code = %d", w.Code)
	}
}
