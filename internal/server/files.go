package server

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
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
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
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

// classifyFile returns "image", "text" or "binary" for a file called name
// whose first bytes are head. A full-size head may end mid-rune, so up to
// three bytes of an incomplete trailing rune are ignored.
func classifyFile(name string, head []byte) string {
	if _, ok := imageTypes[strings.ToLower(filepath.Ext(name))]; ok {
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

func (s *Server) handleFileStat(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id, err := pathID(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad id"})
		return
	}
	sess, err := s.cfg.Store.GetSession(id)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not load session"})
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
