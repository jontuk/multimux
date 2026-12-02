package server

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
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
