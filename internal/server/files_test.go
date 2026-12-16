package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jontuk/multimux/internal/auth"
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

func contentURL(id int64, p string) string {
	return fmt.Sprintf("/api/sessions/%d/files/content?%s", id, url.Values{"p": {p}}.Encode())
}

func TestFileContentServesTextWithSafetyHeaders(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "hello\n")
	w := do(t, s, "GET", contentURL(sess.ID, "a.txt"), token)
	if w.Code != 200 || w.Body.String() != "hello\n" {
		t.Fatalf("got %d %q", w.Code, w.Body)
	}
	want := map[string]string{
		"Content-Type":            "text/plain; charset=utf-8",
		"X-Content-Type-Options":  "nosniff",
		"Content-Security-Policy": "sandbox; default-src 'none'",
		"Cache-Control":           "no-store",
		"X-File-Kind":             "text",
	}
	for k, v := range want {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	if got := w.Header().Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Errorf("Content-Disposition = %q", got)
	}
	if got, err := url.PathUnescape(w.Header().Get("X-Resolved-Path")); err != nil || got != path {
		t.Errorf("X-Resolved-Path = %q (%v), want %q", got, err, path)
	}
}

func TestFileContentImageAndSVGTypes(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	for name, ctype := range map[string]string{"x.png": "image/png", "x.svg": "image/svg+xml"} {
		writeFile(t, filepath.Join(sess.Dir, name), "<svg/>")
		w := do(t, s, "GET", contentURL(sess.ID, name), token)
		if w.Code != 200 || w.Header().Get("Content-Type") != ctype || w.Header().Get("X-File-Kind") != "image" {
			t.Errorf("%s: %d %v", name, w.Code, w.Header())
		}
		if tag := w.Header().Get("ETag"); tag != "" {
			t.Errorf("image %s has edit tag %q", name, tag)
		}
		if !strings.HasPrefix(w.Header().Get("Content-Disposition"), "attachment") ||
			w.Header().Get("Content-Security-Policy") != "sandbox; default-src 'none'" {
			t.Errorf("%s: unsafe headers %v", name, w.Header())
		}
	}
}

func TestFileContentBinaryType(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	writeFile(t, filepath.Join(sess.Dir, "a.bin"), "a\x00b")
	w := do(t, s, "GET", contentURL(sess.ID, "a.bin"), token)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/octet-stream" || w.Header().Get("X-File-Kind") != "binary" || w.Header().Get("ETag") != "" {
		t.Fatalf("%d %v", w.Code, w.Header())
	}
}

func TestFileContentNonASCIIPath(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "résumé.md")
	writeFile(t, path, "hi")
	w := do(t, s, "GET", contentURL(sess.ID, "résumé.md"), token)
	if w.Code != 200 {
		t.Fatalf("code = %d", w.Code)
	}
	rp := w.Header().Get("X-Resolved-Path")
	for i := 0; i < len(rp); i++ {
		if rp[i] >= 0x80 {
			t.Fatalf("X-Resolved-Path has non-ASCII byte: %q", rp)
		}
	}
	if got, _ := url.PathUnescape(rp); got != path {
		t.Errorf("unescaped = %q, want %q", got, path)
	}
	if cd := w.Header().Get("Content-Disposition"); !strings.Contains(cd, "filename*=") {
		t.Errorf("Content-Disposition = %q", cd)
	}
}

func TestFileContentSizeCaps(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	mk := func(name string, size int64) {
		p := filepath.Join(sess.Dir, name)
		writeFile(t, p, "")
		if err := os.Truncate(p, size); err != nil {
			t.Fatal(err)
		}
	}
	mk("big.txt", 4<<20+1)
	mk("ok.png", 4<<20+1)
	mk("big.png", 32<<20+1)
	w := do(t, s, "GET", contentURL(sess.ID, "big.txt"), token)
	var body struct {
		Error string `json:"error"`
		Size  int64  `json:"size"`
	}
	if w.Code != 413 || json.Unmarshal(w.Body.Bytes(), &body) != nil || body.Size != 4<<20+1 || body.Error != "file too large" {
		t.Fatalf("big.txt: %d %s", w.Code, w.Body)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("413 Cache-Control = %q", w.Header().Get("Cache-Control"))
	}
	if w := do(t, s, "GET", contentURL(sess.ID, "ok.png"), token); w.Code != 200 || w.Body.Len() != 4<<20+1 {
		t.Fatalf("ok.png: %d len %d", w.Code, w.Body.Len())
	}
	if w := do(t, s, "GET", contentURL(sess.ID, "big.png"), token); w.Code != 413 {
		t.Fatalf("big.png: %d", w.Code)
	}
}

func TestFileContentRefusesFIFOAndDirectory(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	if err := os.Mkdir(filepath.Join(sess.Dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(sess.Dir, "pipe"), 0o644); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for _, p := range []string{"sub", "pipe"} {
			if w := do(t, s, "GET", contentURL(sess.ID, p), token); w.Code != 404 {
				t.Errorf("%s: code = %d", p, w.Code)
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("request blocked")
	}
}

func TestFileContentMissing(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	if w := do(t, s, "GET", contentURL(sess.ID, "nope.txt"), token); w.Code != 404 {
		t.Errorf("missing file: %d", w.Code)
	}
	if w := do(t, s, "GET", fmt.Sprintf("/api/sessions/%d/files/content", sess.ID), token); w.Code != 400 {
		t.Errorf("no p: %d", w.Code)
	}
	w := do(t, s, "GET", contentURL(99999, "a.txt"), token)
	if w.Code != 404 || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("unknown session: %d %v", w.Code, w.Header())
	}
	if got := w.Header().Get("Content-Disposition"); got != "attachment" {
		t.Errorf("error Content-Disposition = %q", got)
	}
}

func TestFileDeviceIsNotRegular(t *testing.T) {
	if _, err := os.Stat("/dev/null"); err != nil {
		t.Skip("no /dev/null")
	}
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	w := do(t, s, "GET", statURL(sess.ID, "/dev/null"), token)
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"results":[null]}` {
		t.Errorf("stat /dev/null = %d %s", w.Code, w.Body)
	}
	if w := do(t, s, "GET", contentURL(sess.ID, "/dev/null"), token); w.Code != 404 {
		t.Errorf("content /dev/null = %d", w.Code)
	}
	if _, _, err := openRegular("/dev/null"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("openRegular(/dev/null) = %v", err)
	}
}

func TestCORSExposesFileHeaders(t *testing.T) {
	s, _, token := newFilesTestServer(t, &stubPanePath{})
	w := do(t, s, "GET", "/api/sessions", token)
	got := w.Header().Get("Access-Control-Expose-Headers")
	for _, h := range []string{"X-Pane-Width", "X-Resolved-Path", "X-File-Kind", "ETag"} {
		if !strings.Contains(got, h) {
			t.Errorf("Access-Control-Expose-Headers = %q, missing %s", got, h)
		}
	}
}

func TestPutFileContentAuth(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "original")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	for _, tc := range []struct {
		origin string
		cookie bool
		want   int
	}{
		{"", false, 401},
		{"", true, 403},
		{"https://otherhost:8686", true, 403},
		{"https://localhost:8686", true, 204},
	} {
		r := httptest.NewRequest("PUT", u, strings.NewReader("saved"))
		r.Header.Set("Content-Type", "text/plain; charset=utf-8")
		r.Header.Set("If-Match", tag)
		r.Header.Set("Origin", tc.origin)
		if tc.cookie {
			r.AddCookie(&http.Cookie{Name: auth.CookieName, Value: token})
		}
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("origin %q cookie %t: %d %s", tc.origin, tc.cookie, w.Code, w.Body)
		}
	}
}
