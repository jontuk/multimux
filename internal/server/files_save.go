package server

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

func validFileText(data []byte) bool {
	return bytes.IndexByte(data, 0) < 0 && utf8.Valid(data)
}

// Bind the bytes to the symlink target too: retargeting a link to a different
// file with identical content must not silently redirect a save.
func fileETag(target string, data []byte) string {
	h := sha256.New()
	io.WriteString(h, target+"\x00")
	h.Write(data)
	return fmt.Sprintf(`"%x"`, h.Sum(nil))
}

var (
	errFileChanged  = errors.New("file changed since it was opened")
	errFileTooLarge = errors.New("file larger than 4 MiB")
	errNotText      = errors.New("only UTF-8 text files without NUL bytes can be edited")
	errHardLinked   = errors.New("cannot replace a file with multiple hard links")
	errFileMode     = errors.New("cannot replace a file with special permission bits")
	errFileGroup    = errors.New("cannot keep the file's group")
)

// Atomic replacement needs directory write access but by itself would bypass
// file permissions, split hard links, and potentially change ownership.
func checkReplaceable(info os.FileInfo) error {
	stat := info.Sys().(*syscall.Stat_t)
	switch {
	case stat.Nlink != 1:
		return errHardLinked
	case int(stat.Uid) != os.Geteuid() || info.Mode().Perm()&0o200 == 0:
		return fs.ErrPermission
	case info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0:
		return errFileMode
	}
	return nil
}

// checkWritable refuses, before anyone starts editing, a save that could only
// fail: access(2) honours ACLs and read-only mounts, the directory must allow
// creating the temporary file and renaming it over target, and that file must
// be able to take the original's group.
func checkWritable(target string, info os.FileInfo) error {
	if err := unix.Access(target, unix.W_OK); err != nil {
		return err
	}
	dir := filepath.Dir(target)
	if err := unix.Access(dir, unix.W_OK|unix.X_OK); err != nil {
		return err
	}
	dirInfo, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !canKeepGroup(info.Sys().(*syscall.Stat_t).Gid, dirInfo) {
		return errFileGroup
	}
	return nil
}

// newFileGid is the group a file created in dir starts with: the directory's
// on macOS (BSD semantics) and under a setgid directory on Linux, otherwise
// the process's effective group.
func newFileGid(dir os.FileInfo) uint32 {
	if runtime.GOOS == "darwin" || dir.Mode()&os.ModeSetgid != 0 {
		return dir.Sys().(*syscall.Stat_t).Gid
	}
	return uint32(os.Getegid())
}

// canKeepGroup reports whether the replacement can end up with group gid:
// either it starts with it, or chown(2) to it is allowed, which needs
// membership. macOS may list only some groups here; missing one just keeps
// that file read-only.
func canKeepGroup(gid uint32, dir os.FileInfo) bool {
	if newFileGid(dir) == gid || os.Geteuid() == 0 || int(gid) == os.Getegid() {
		return true
	}
	groups, err := os.Getgroups()
	return err == nil && slices.Contains(groups, int(gid))
}

func editableETag(path string, info os.FileInfo, data []byte) string {
	if !validFileText(data) || checkReplaceable(info) != nil {
		return ""
	}
	target, err := filepath.EvalSymlinks(path)
	if err != nil || imageType(target) != "" || checkWritable(target, info) != nil {
		return ""
	}
	current, err := os.Lstat(target)
	if err != nil || !os.SameFile(info, current) {
		return ""
	}
	return fileETag(target, data)
}

func (s *Server) handlePutFileContent(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if _, ok := s.fileSession(w, r); !ok {
		return
	}
	paths := r.URL.Query()["p"]
	if len(paths) != 1 || !filepath.IsAbs(paths[0]) || filepath.Clean(paths[0]) != paths[0] {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected one absolute resolved path"})
		return
	}
	matches := r.Header.Values("If-Match")
	if len(matches) == 0 {
		writeJSON(w, http.StatusPreconditionRequired, map[string]string{"error": "If-Match required"})
		return
	}
	match := matches[0]
	if len(matches) != 1 || !strings.HasPrefix(match, `"`) || !strings.HasSuffix(match, `"`) || strings.Count(match, `"`) != 2 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected a single strong file ETag"})
		return
	}
	data, err := io.ReadAll(r.Body)
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": errFileTooLarge.Error()})
		return
	case err != nil:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "could not read body"})
		return
	case !validFileText(data):
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": errNotText.Error()})
		return
	}
	tag, err := s.saveFile(paths[0], match, data)
	switch {
	case err == nil:
		w.Header().Set("ETag", tag)
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "file not found"})
	case errors.Is(err, fs.ErrPermission), errors.Is(err, syscall.EROFS):
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": "file or directory is not writable"})
	case err == errFileChanged:
		writeJSON(w, http.StatusPreconditionFailed, map[string]string{"error": err.Error()})
	case err == errFileTooLarge:
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": err.Error()})
	case err == errNotText, err == errHardLinked, err == errFileMode, err == errFileGroup:
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not save file"})
	}
}

func (s *Server) saveFile(path, match string, data []byte) (string, error) {
	s.fileSaveMu.Lock()
	defer s.fileSaveMu.Unlock()

	target, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	// Require actual write access (including ACLs) without truncating anything.
	f, info, err := openRegularFile(target, os.O_RDWR|syscall.O_NOFOLLOW)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if err := checkReplaceable(info); err != nil {
		return "", err
	}
	if err := checkWritable(target, info); err != nil {
		return "", err
	}
	if imageType(path) != "" || imageType(target) != "" {
		return "", errNotText
	}
	if info.Size() > maxTextBytes {
		return "", errFileTooLarge
	}
	current, err := io.ReadAll(io.LimitReader(f, maxTextBytes+1))
	if err != nil {
		return "", err
	}
	if len(current) > maxTextBytes {
		return "", errFileTooLarge
	}
	if fileETag(target, current) != match {
		return "", errFileChanged
	}
	if !validFileText(current) {
		return "", errNotText
	}
	if err := replaceFile(path, target, info, data); err != nil {
		return "", err
	}
	return fileETag(target, data), nil
}

// Pin the destination directory for staging, cleanup and rename. The original
// file is never written through, even if writing or closing the temp fails.
func replaceFile(path, target string, info os.FileInfo, data []byte) error {
	dir, err := os.OpenRoot(filepath.Dir(target))
	if err != nil {
		return err
	}
	defer dir.Close()
	tmp := ".multimux-" + rand.Text()
	f, err := dir.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer dir.Remove(tmp)
	if err := writeReplacement(f, info, data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}

	// Catch outside edits during the write, including link changes. Unix has
	// no atomic compare-and-rename: keep the final check next to the rename.
	requested, err := os.Stat(path)
	if err != nil {
		return err
	}
	name := filepath.Base(target)
	now, err := dir.Lstat(name)
	if err != nil {
		return err
	}
	if !os.SameFile(info, requested) || !os.SameFile(info, now) || checkReplaceable(now) != nil ||
		now.Sys().(*syscall.Stat_t).Gid != info.Sys().(*syscall.Stat_t).Gid ||
		now.Size() != info.Size() || now.Mode() != info.Mode() || !now.ModTime().Equal(info.ModTime()) {
		return errFileChanged
	}
	return dir.Rename(tmp, name)
}

func writeReplacement(f *os.File, info os.FileInfo, data []byte) error {
	if _, err := f.Write(data); err != nil {
		return err
	}
	gid := info.Sys().(*syscall.Stat_t).Gid
	tmp, err := f.Stat()
	if err != nil {
		return err
	}
	if tmp.Sys().(*syscall.Stat_t).Gid != gid {
		if err := f.Chown(-1, int(gid)); err != nil {
			return err
		}
	}
	if err := f.Chmod(info.Mode().Perm()); err != nil {
		return err
	}
	return f.Sync()
}
