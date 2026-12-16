package server

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/jontuk/multimux/internal/store"
)

// imageTypes maps a lower-cased file extension to the content type served for
// it. An extension here makes a file an image regardless of its bytes.
var imageTypes = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".ico":  "image/x-icon",
	".svg":  "image/svg+xml",
}

const (
	// classifyBytes is how much of a file's head decides text versus binary.
	classifyBytes = 8 << 10
	// maxTextBytes caps how much of a text file is returned.
	maxTextBytes = 4 << 20
)

// resolveFile finds the file a user-supplied path names. "~" and "~/..." expand
// to the home directory, absolute paths are cleaned, and relative paths are
// tried against each non-empty base in order. The first candidate that stats
// (following symlinks) wins; directories count as existing, so callers must
// reject them.
func resolveFile(p string, bases []string) (string, bool) {
	if p == "" {
		return "", false
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", false
		}
		p = filepath.Join(home, p[1:])
	}
	if filepath.IsAbs(p) {
		p = filepath.Clean(p)
		if _, err := os.Stat(p); err != nil {
			return "", false
		}
		return p, true
	}
	for _, base := range bases {
		if base == "" {
			continue
		}
		cand := filepath.Join(base, p)
		if _, err := os.Stat(cand); err == nil {
			return cand, true
		}
	}
	return "", false
}

// openRegular opens path for reading without ever blocking on it. O_NONBLOCK
// makes a FIFO or device open return at once, and the mode is checked on the
// opened descriptor rather than a prior stat, so the file cannot be swapped
// for a special one in between. Anything that is not a regular file is
// reported as fs.ErrNotExist.
func openRegular(path string) (*os.File, os.FileInfo, error) {
	return openRegularFile(path, os.O_RDONLY)
}

func openRegularFile(path string, flags int) (*os.File, os.FileInfo, error) {
	// Device nodes are refused before opening: even a non-blocking open of a
	// tty or tape can have side effects.
	if pre, err := os.Stat(path); err != nil {
		return nil, nil, err
	} else if !pre.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%s: not a regular file: %w", path, fs.ErrNotExist)
	}
	f, err := os.OpenFile(path, flags|syscall.O_NONBLOCK|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		f.Close()
		return nil, nil, fmt.Errorf("%s: not a regular file: %w", path, fs.ErrNotExist)
	}
	return f, info, nil
}

// readHead reads up to classifyBytes from the start of f.
func readHead(f *os.File) ([]byte, error) {
	buf := make([]byte, classifyBytes)
	n, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return buf[:n], nil
}

func imageType(name string) string {
	return imageTypes[strings.ToLower(filepath.Ext(name))]
}

// classifyFile returns "image", "text" or "binary" for a file called name
// whose first bytes are head. A full-size head may end mid-rune, so up to
// three bytes of an incomplete trailing rune are ignored.
func classifyFile(name string, head []byte) string {
	if imageType(name) != "" {
		return "image"
	}
	if bytes.IndexByte(head, 0) >= 0 {
		return "binary"
	}
	if len(head) == classifyBytes {
		for k := 1; k <= 3 && k <= len(head); k++ {
			if utf8.RuneStart(head[len(head)-k]) {
				if !utf8.FullRune(head[len(head)-k:]) {
					head = head[:len(head)-k]
				}
				break
			}
		}
	}
	if !utf8.Valid(head) {
		return "binary"
	}
	return "text"
}

// maxStatPaths bounds one batch so a request cannot fan out into unbounded
// filesystem work.
const maxStatPaths = 32

// fileBases lists the directories relative paths are tried against: the
// pane's current directory first, then the session's launch directory. Tmux is
// only asked for a running session, and a failure there is not an error: the
// launch directory still resolves most paths.
func (s *Server) fileBases(sess store.Session) []string {
	if sess.Status != "running" {
		return []string{sess.Dir}
	}
	cwd, err := s.cfg.PanePath.PaneCurrentPath(sess.TmuxName)
	if err != nil {
		slog.Debug("pane path unavailable", "session_id", sess.ID, "tmux_name", sess.TmuxName, "error", err)
		return []string{sess.Dir}
	}
	return []string{cwd, sess.Dir}
}

type fileStat struct {
	Path     string `json:"path"`
	Resolved string `json:"resolved"`
	Kind     string `json:"kind"`
	Size     int64  `json:"size"`
}

// statFile describes the regular file p names, or nil when there is none.
func statFile(p string, bases []string) *fileStat {
	resolved, ok := resolveFile(p, bases)
	if !ok {
		return nil
	}
	f, info, err := openRegular(resolved)
	if err != nil {
		return nil
	}
	defer f.Close()
	head, err := readHead(f)
	if err != nil {
		return nil
	}
	return &fileStat{Path: p, Resolved: resolved, Kind: classifyFile(resolved, head), Size: info.Size()}
}

// fileSession loads the session named by the request path, writing the error
// response itself when there is none.
func (s *Server) fileSession(w http.ResponseWriter, r *http.Request) (store.Session, bool) {
	id, err := pathID(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad id"})
		return store.Session{}, false
	}
	sess, err := s.cfg.Store.GetSession(id)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return store.Session{}, false
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not load session"})
		return store.Session{}, false
	}
	return sess, true
}

func (s *Server) handleFileStat(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	sess, ok := s.fileSession(w, r)
	if !ok {
		return
	}
	paths := r.URL.Query()["p"]
	if len(paths) > maxStatPaths {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "too many paths"})
		return
	}
	results := make([]*fileStat, len(paths))
	if len(paths) > 0 {
		bases := s.fileBases(sess)
		for i, p := range paths {
			results[i] = statFile(p, bases)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

// handleFileContent serves a file's bytes for the viewer. The content is
// untrusted and must never run on the daemon origin, so every response carries
// nosniff, a sandboxing CSP and an attachment disposition, and is never cached.
func (s *Server) handleFileContent(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	// Error responses carry it too; the success path adds the filename.
	h.Set("Content-Disposition", "attachment")
	sess, ok := s.fileSession(w, r)
	if !ok {
		return
	}
	p := r.URL.Query().Get("p")
	if p == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing path"})
		return
	}
	resolved, ok := resolveFile(p, s.fileBases(sess))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	f, info, err := openRegular(resolved)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	defer f.Close()
	head, err := readHead(f)
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not read file"})
		return
	}
	kind := classifyFile(resolved, head)
	limit := int64(maxTextBytes)
	ctype := "application/octet-stream"
	switch kind {
	case "image":
		limit = maxUploadBytes
		ctype = imageType(resolved)
	case "text":
		ctype = "text/plain; charset=utf-8"
	}
	if info.Size() > limit {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "file too large", "size": info.Size()})
		return
	}
	body := io.LimitReader(f, limit)
	if kind == "text" {
		// Hash exactly the bytes served, even if the file changes mid-request.
		data, err := io.ReadAll(io.LimitReader(f, limit+1))
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not read file"})
			return
		}
		if int64(len(data)) > limit {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "file too large", "size": len(data)})
			return
		}
		if tag := editableETag(resolved, info, data); tag != "" {
			h.Set("ETag", tag)
		}
		body = bytes.NewReader(data)
	}
	disp := mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(resolved)})
	if disp == "" {
		disp = "attachment"
	}
	h.Set("Content-Type", ctype)
	h.Set("Content-Disposition", disp)
	h.Set("X-Resolved-Path", url.PathEscape(resolved))
	h.Set("X-File-Kind", kind)
	w.WriteHeader(http.StatusOK)
	if _, err := io.Copy(w, body); err != nil {
		slog.Debug("file content copy failed", "error", err)
	}
}
