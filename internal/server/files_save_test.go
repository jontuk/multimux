package server

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func putFile(s *Server, u, token, body string, tags ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("PUT", u, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Origin", "https://otherhost:8686")
	r.Header.Set("Content-Type", "text/plain; charset=utf-8")
	for _, tag := range tags {
		r.Header.Add("If-Match", tag)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func assertFileError(t *testing.T, w *httptest.ResponseRecorder, code int) {
	t.Helper()
	var body struct{ Error string }
	if w.Code != code || json.Unmarshal(w.Body.Bytes(), &body) != nil || body.Error == "" {
		t.Fatalf("got %d %s, want %d with JSON error", w.Code, w.Body, code)
	}
}

func TestPutFileContentRoundTrip(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "résumé.txt")
	writeFile(t, path, "")
	if err := os.Chmod(path, 0o751); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	get := do(t, s, "GET", contentURL(sess.ID, filepath.Base(path)), token)
	tag := get.Header().Get("ETag")
	if len(tag) != 66 || tag[0] != '"' || tag[65] != '"' {
		t.Fatalf("empty file tag = %q", tag)
	}
	u := contentURL(sess.ID, path)
	const body = "\ufeffHello, 世界\r\n\r\n"
	w := putFile(s, u, token, body, tag)
	newTag := w.Header().Get("ETag")
	if w.Code != 204 || w.Body.Len() != 0 || newTag == "" || newTag == tag {
		t.Fatalf("save = %d %v %s", w.Code, w.Header(), w.Body)
	}
	after, err := os.Stat(path)
	if err != nil || os.SameFile(before, after) || before.Mode() != after.Mode() {
		t.Fatalf("expected replacement preserving mode: before %v after %v err %v", before, after, err)
	}
	get = do(t, s, "GET", u, token)
	if get.Code != 200 || get.Body.String() != body || get.Header().Get("ETag") != newTag {
		t.Fatalf("readback = %d %v %q", get.Code, get.Header(), get.Body)
	}
	if w := putFile(s, u, token, "", newTag); w.Code != 204 || w.Header().Get("ETag") != tag {
		t.Fatalf("clear = %d %v %s", w.Code, w.Header(), w.Body)
	}
}

func TestPutFileContentPreconditions(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "one")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	assertFileError(t, putFile(s, u, token, "bad"), 428)
	for _, tags := range [][]string{{"*"}, {"W/" + tag}, {tag + ", " + tag}, {tag, tag}} {
		assertFileError(t, putFile(s, u, token, "bad", tags...), 400)
	}
	for _, p := range []string{"", "a.txt", "~/a.txt", sess.Dir + "/./a.txt"} {
		assertFileError(t, putFile(s, contentURL(sess.ID, p), token, "bad", tag), 400)
	}
	assertFileError(t, putFile(s, contentURL(9999, path), token, "bad", tag), 404)
	if b, err := os.ReadFile(path); err != nil || string(b) != "one" {
		t.Fatalf("rejected save changed file: %q %v", b, err)
	}
	// The conflict must depend on bytes, not just size or modification time.
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, path, "two")
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	assertFileError(t, putFile(s, u, token, "mine", tag), 412)
	get := do(t, s, "GET", u, token)
	if get.Body.String() != "two" {
		t.Fatalf("conflict overwrote %q", get.Body)
	}
	if w := putFile(s, u, token, "mine", get.Header().Get("ETag")); w.Code != 204 {
		t.Fatalf("retry = %d %s", w.Code, w.Body)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	assertFileError(t, putFile(s, u, token, "bad", tag), 404)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("missing file recreated: %v", err)
	}
}

func TestPutFileContentConcurrent(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "old")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	start := make(chan struct{})
	results := make(chan *httptest.ResponseRecorder, 2)
	for _, body := range []string{"first", "second"} {
		go func() {
			<-start
			results <- putFile(s, u, token, body, tag)
		}()
	}
	close(start)
	a, b := <-results, <-results
	if a.Code == 412 {
		a, b = b, a
	}
	if a.Code != 204 || b.Code != 412 {
		t.Fatalf("concurrent saves: %d %s, %d %s", a.Code, a.Body, b.Code, b.Body)
	}
	if got := do(t, s, "GET", u, token).Header().Get("ETag"); got != a.Header().Get("ETag") {
		t.Fatalf("winner's file changed: %q", got)
	}
}

func TestPutFileContentSize(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "old")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	limit := strings.Repeat("a", maxTextBytes)
	assertFileError(t, putFile(s, u, token, limit+"x", tag), 413)
	w := putFile(s, u, token, limit, tag)
	if w.Code != 204 {
		t.Fatalf("4 MiB save = %d %s", w.Code, w.Body)
	}
	get := do(t, s, "GET", u, token)
	if get.Body.String() != limit || get.Header().Get("ETag") != w.Header().Get("ETag") {
		t.Fatal("4 MiB readback mismatch")
	}
	writeFile(t, path, limit+"x")
	assertFileError(t, putFile(s, u, token, "bad", w.Header().Get("ETag")), 413)
}

func TestPutFileContentOnlyText(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	u := contentURL(sess.ID, path)
	for _, suffix := range []string{"\x00", "\xff", "\xc3"} {
		writeFile(t, path, "old")
		tag := do(t, s, "GET", u, token).Header().Get("ETag")
		bad := strings.Repeat("a", classifyBytes) + suffix
		assertFileError(t, putFile(s, u, token, bad, tag), 422)
		writeFile(t, path, bad)
		get := do(t, s, "GET", u, token)
		if get.Header().Get("ETag") != "" || get.Header().Get("X-File-Kind") != "text" || get.Body.String() != bad {
			t.Fatalf("invalid tail: %d %v", get.Code, get.Header())
		}
		target, err := filepath.EvalSymlinks(path)
		if err != nil {
			t.Fatal(err)
		}
		assertFileError(t, putFile(s, u, token, "bad", fileETag(target, []byte(bad))), 422)
	}
	svg := filepath.Join(sess.Dir, "file.svg")
	writeFile(t, svg, "<svg/>")
	assertFileError(t, putFile(s, contentURL(sess.ID, svg), token, "bad", `"tag"`), 422)
}

func TestPutFileContentRefusesUnsafeTargets(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	path := filepath.Join(sess.Dir, "a.txt")
	writeFile(t, path, "old")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	pipe := filepath.Join(sess.Dir, "pipe")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{pipe, sess.Dir} {
		assertFileError(t, putFile(s, contentURL(sess.ID, p), token, "bad", tag), 404)
	}
	if err := os.Chmod(path, 0o444); err != nil {
		t.Fatal(err)
	}
	assertFileError(t, putFile(s, u, token, "bad", tag), 422)
	if got := do(t, s, "GET", u, token).Header().Get("ETag"); got != "" {
		t.Fatalf("read-only edit tag = %q", got)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(path, filepath.Join(sess.Dir, "also.txt")); err != nil {
		t.Fatal(err)
	}
	assertFileError(t, putFile(s, u, token, "bad", tag), 422)
	if got := do(t, s, "GET", u, token); got.Header().Get("ETag") != "" || got.Body.String() != "old" {
		t.Fatalf("hard link: %v %s", got.Header(), got.Body)
	}
}

func TestReplaceFileRechecksTargetBeforeRename(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "target")
	writeFile(t, path, "old")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceFile(path, path, info, []byte("bad")); err != errFileChanged {
		t.Fatalf("replaced target: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Type() != os.ModeNamedPipe {
		t.Fatalf("lost FIFO or leaked temporary file: %v %v", entries, err)
	}
}

func TestPutFileContentSymlink(t *testing.T) {
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	link := filepath.Join(sess.Dir, "link")
	u := contentURL(sess.ID, link)
	writeFile(t, filepath.Join(sess.Dir, "a"), "old")
	writeFile(t, filepath.Join(sess.Dir, "b"), "old")
	if err := os.Symlink("a", link); err != nil {
		t.Fatal(err)
	}
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("b", link); err != nil {
		t.Fatal(err)
	}
	assertFileError(t, putFile(s, u, token, "bad", tag), 412)
	tag = do(t, s, "GET", u, token).Header().Get("ETag")
	if w := putFile(s, u, token, "new", tag); w.Code != 204 {
		t.Fatalf("save through link: %d %s", w.Code, w.Body)
	}
	if name, err := os.Readlink(link); err != nil || name != "b" {
		t.Fatalf("link changed: %q %v", name, err)
	}
	if b, err := os.ReadFile(link); err != nil || string(b) != "new" {
		t.Fatalf("target: %q %v", b, err)
	}
}

// A file the user can write but cannot replace must not be offered for editing:
// the save needs to create and rename in its directory.
func TestPutFileContentNeedsWritableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory permissions")
	}
	s, st, token := newFilesTestServer(t, &stubPanePath{})
	sess := runningSession(t, st)
	dir := filepath.Join(sess.Dir, "locked")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "a.txt")
	writeFile(t, path, "old")
	u := contentURL(sess.ID, path)
	tag := do(t, s, "GET", u, token).Header().Get("ETag")
	if tag == "" {
		t.Fatal("writable file has no edit tag")
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o755) })
	if got := do(t, s, "GET", u, token); got.Code != 200 || got.Header().Get("ETag") != "" {
		t.Fatalf("read-only directory: %d %v", got.Code, got.Header())
	}
	assertFileError(t, putFile(s, u, token, "new", tag), 422)
	if b, err := os.ReadFile(path); err != nil || string(b) != "old" {
		t.Fatalf("refused save changed file: %q %v", b, err)
	}
}

func TestCanKeepGroup(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root may chown to any group")
	}
	dir, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !canKeepGroup(newFileGid(dir), dir) || !canKeepGroup(uint32(os.Getegid()), dir) {
		t.Fatal("refused a group the replacement starts with or the process has")
	}
	const stranger = 1<<31 - 7
	if canKeepGroup(stranger, dir) {
		t.Fatal("accepted a group the process is not in")
	}
}
