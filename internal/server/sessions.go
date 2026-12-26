package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/jontuk/multimux/internal/gitinfo"
	"github.com/jontuk/multimux/internal/store"
	"github.com/jontuk/multimux/internal/tmuxmgr"
)

// sessionJSON is a store.Session enriched with data derived from the session's
// directory at read time.
type sessionJSON struct {
	store.Session
	RepoURL  string `json:"repoUrl,omitempty"`
	Branch   string `json:"branch,omitempty"`
	GitState string `json:"gitState,omitempty"`
	// Ahead/Behind count commits against the upstream branch; NoUpstream
	// marks a branch that has never been pushed anywhere.
	Ahead      int  `json:"ahead,omitempty"`
	Behind     int  `json:"behind,omitempty"`
	NoUpstream bool `json:"noUpstream,omitempty"`
	// GitAdvice is set when git status is costly in the session's dir and
	// the repo is not using the git settings that would make it cheap.
	GitAdvice *gitAdvice `json:"gitAdvice,omitempty"`
}

// gitAdvice tells a client why a dir's git state is refreshed slowly and what
// would fix it.
type gitAdvice struct {
	// CostMs is what the last git status in the dir cost, the larger of its
	// elapsed and CPU time.
	CostMs int64 `json:"costMs"`
	// EveryMs is the wait between inspections that cost has earned the dir.
	EveryMs int64 `json:"everyMs"`
	// Settings are the git config keys worth setting to true in the repo.
	Settings []string `json:"settings"`
}

// dirGitInfo is the per-directory git data resolved while listing sessions. It
// must stay comparable — CheckGitInfo diffs values with != to decide whether
// to broadcast.
type dirGitInfo struct {
	url string
	gitinfo.Status
	// missing is which git settings would make status cheap here but are not
	// on. Looked up only for a repo whose status was costly, so it is zero
	// for every dir that is inspected at the tick rate.
	missing gitinfo.Speedups
}

const (
	// gitCheckInterval is how often CheckGitInfo runs, and so the fastest any
	// dir's git state is refreshed.
	gitCheckInterval = 5 * time.Second
	// gitMaxInterval caps the wait a costly dir earns (see gitBackoff), which
	// bounds how stale a tile's git state can get however big the repo is.
	gitMaxInterval = 5 * time.Minute
	// gitURLTTL is how long a dir's origin lookup is trusted. Remotes rarely
	// change, so re-reading one every tick is waste, but a session can
	// `git init` and add a remote after it starts, so even a negative result
	// has to be retried eventually.
	gitURLTTL = time.Minute
	// gitConcurrency bounds the git processes one resolution pass runs at
	// once: enough that one slow repo doesn't hold up the rest, few enough
	// that a grid full of large repos doesn't thrash the disk.
	gitConcurrency = 4
)

// urlLookup is one cached origin lookup. url is "" for a dir that is not a
// repo or has no GitHub origin — the entry's presence is what records that
// the lookup ran.
type urlLookup struct {
	url string
	at  time.Time
}

// gitCheck is one inspection of a dir: what it found and what running git
// status there cost.
type gitCheck struct {
	info dirGitInfo
	cost time.Duration
}

// gitPace is the pacing of a dir whose inspection is costly.
type gitPace struct {
	cost time.Duration // what its last inspection cost
	wait time.Duration // the wait that earned it
	due  time.Time     // when the wait ends and the dir may be inspected again
}

// gitBackoff is how long a dir is left alone after an inspection that cost
// cost. git status walks the whole work tree, so on a monorepo one run is
// seconds of CPU, and repeating it every tick keeps a core or more busy for as
// long as a session is open there — on a laptop, that is the battery. Waiting
// gitCostFactor times the cost holds git to 1/gitCostFactor of one core per
// dir whatever the repo's size (until gitMaxInterval caps the wait), and backs
// off the same way from a repo that only ever runs into the git timeout. A dir
// cheap enough to fit that budget at the tick rate gets no wait and is
// inspected every tick.
func (s *Server) gitBackoff(cost time.Duration) time.Duration {
	factor := time.Duration(s.gitCostFactor)
	switch {
	case cost <= gitCheckInterval/factor:
		return 0
	case cost >= gitMaxInterval/factor:
		return gitMaxInterval
	}
	return cost * factor
}

// resolveGit inspects dirs, at most gitConcurrency at a time, reusing each
// dir's cached origin URL while it is younger than gitURLTTL.
func (s *Server) resolveGit(dirs []string) map[string]gitCheck {
	now := time.Now()
	s.gitMu.RLock()
	cached := make(map[string]urlLookup, len(dirs))
	for _, dir := range dirs {
		if u, ok := s.gitURLs[dir]; ok && now.Sub(u.at) < gitURLTTL {
			cached[dir] = u
		}
	}
	s.gitMu.RUnlock()

	var (
		mu     sync.Mutex
		wg     sync.WaitGroup
		out    = make(map[string]gitCheck, len(dirs))
		looked = map[string]urlLookup{}
		sem    = make(chan struct{}, gitConcurrency)
	)
	for _, dir := range dirs {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			u, fresh := cached[dir]
			if !fresh {
				u = urlLookup{url: gitinfo.RepoWebURL(dir), at: now}
			}
			status, cost := gitinfo.BranchStatus(dir)
			info := dirGitInfo{url: u.url, Status: status}
			if status.State != "" && s.gitBackoff(cost) > 0 {
				info.missing = gitinfo.MissingSpeedups(dir)
			}
			mu.Lock()
			defer mu.Unlock()
			out[dir] = gitCheck{info: info, cost: cost}
			if !fresh {
				looked[dir] = u
			}
		})
	}
	wg.Wait()

	if len(looked) > 0 {
		s.gitMu.Lock()
		if s.gitURLs == nil {
			s.gitURLs = make(map[string]urlLookup)
		}
		for dir, u := range looked {
			s.gitURLs[dir] = u
		}
		s.gitMu.Unlock()
	}
	return out
}

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	sessions, err := s.cfg.Store.ListSessions()
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	out := make([]sessionJSON, 0, len(sessions))

	// Collect directories backing at least one running session.
	// Directories that back no live session are skipped entirely.
	liveDirs := make(map[string]bool)
	for _, sess := range sessions {
		if sess.Status == "running" {
			liveDirs[sess.Dir] = true
		}
	}

	// Git state comes only from the CheckGitInfo cache. Resolving a missing
	// dir here would put git processes on the request path, and every tile
	// asks at once after a daemon restart; a dir the cache hasn't seen yet
	// (cold start, a just-launched session) is filled in by the next tick,
	// whose git_changed prompts clients to refetch.
	s.gitMu.RLock()
	infos := make(map[string]dirGitInfo, len(liveDirs))
	advice := map[string]*gitAdvice{}
	for dir := range liveDirs {
		info := s.gitSeen[dir]
		infos[dir] = info
		// Settings are only ever missing for a dir that is being paced, so
		// its pace is there to say how slow the dir is.
		if settings := info.missing.Settings(); len(settings) > 0 {
			pace := s.gitPaces[dir]
			advice[dir] = &gitAdvice{
				CostMs:   pace.cost.Milliseconds(),
				EveryMs:  pace.wait.Milliseconds(),
				Settings: settings,
			}
		}
	}
	s.gitMu.RUnlock()

	for _, sess := range sessions {
		var info dirGitInfo
		if liveDirs[sess.Dir] {
			info = infos[sess.Dir]
		}
		out = append(out, sessionJSON{
			Session:    sess,
			RepoURL:    info.url,
			Branch:     info.Branch,
			GitState:   info.State,
			Ahead:      info.Ahead,
			Behind:     info.Behind,
			NoUpstream: info.NoUpstream,
			GitAdvice:  advice[sess.Dir],
		})
	}
	writeJSON(w, 200, out)
}

func (s *Server) handleSessionText(w http.ResponseWriter, r *http.Request) {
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
	if sess.Status != "running" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "session is no longer available"})
		return
	}
	text, width, err := s.cfg.PaneText.CapturePaneText(sess.TmuxName)
	if errors.Is(err, tmuxmgr.ErrSessionUnavailable) {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "session is no longer available"})
		return
	}
	if err != nil {
		slog.Error("pane text capture failed", "session_id", sess.ID, "tmux_name", sess.TmuxName, "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not capture pane text"})
		return
	}
	// The width only refines how the text is displayed, so losing it must not
	// cost the capture: without the header the browser shows the rows as they are.
	if width <= 0 {
		slog.Warn("pane width unknown", "session_id", sess.ID, "tmux_name", sess.TmuxName)
	} else {
		w.Header().Set("X-Pane-Width", strconv.Itoa(width))
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(text)
}

func (s *Server) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ToolID, DirID int64
		Subdir        string
	}
	if err := readJSON(r, &in); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad body"})
		return
	}
	tools, err := s.cfg.Store.ListTools()
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	dirs, err := s.cfg.Store.ListDirs()
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	var tool *store.Tool
	for i := range tools {
		if tools[i].ID == in.ToolID {
			tool = &tools[i]
		}
	}
	var dir *store.Dir
	for i := range dirs {
		if dirs[i].ID == in.DirID {
			dir = &dirs[i]
		}
	}
	if tool == nil || dir == nil {
		writeJSON(w, 400, map[string]string{"error": "unknown tool or dir"})
		return
	}
	workdir, err := resolveSubdir(dir.Path, in.Subdir)
	if err != nil {
		// The message names no path: the client supplied the subdir, and the
		// configured dir's location is not something the response should leak.
		writeJSON(w, 400, map[string]string{"error": err.Error()})
		return
	}
	// A tool is a group when its command carries the separator: one launch,
	// one session per command. An ordinary tool yields a single command and
	// takes exactly the path it always did.
	commands := store.SplitCommand(tool.Command)
	created := make([]store.Session, 0, len(commands))
	// A group is all-or-nothing. Anything already started is undone before the
	// error is returned, so a failure halfway through never leaves the user
	// with half a group to clean up.
	rollback := func() {
		for _, sess := range created {
			_ = s.cfg.Tmux.KillSession(sess.TmuxName)
			_ = s.cfg.Store.DeleteSession(sess.ID)
		}
	}
	for _, command := range commands {
		sess, err := s.createSessionRow(tool.ID, workdir)
		if err != nil {
			rollback()
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		// Sessions record a tool, not a command, so every tile of a group would
		// otherwise read the same. A single-command tool is left unlabelled:
		// there is nothing to tell apart, and the label belongs to the user.
		if len(commands) > 1 {
			label := store.CommandLabel(command)
			if err := s.cfg.Store.SetSessionLabel(sess.ID, label); err != nil {
				_ = s.cfg.Store.DeleteSession(sess.ID)
				rollback()
				writeJSON(w, 500, map[string]string{"error": err.Error()})
				return
			}
			sess.Label = label
		}
		if err := s.cfg.Tmux.CreateSession(sess.TmuxName, workdir, command); err != nil {
			// No orphan rows: roll the DB back when tmux fails.
			_ = s.cfg.Store.DeleteSession(sess.ID)
			rollback()
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		created = append(created, sess)
	}
	// Recorded only here, once tmux has really started: resolveSubdir rejects
	// bad subdirs above and a tmux failure rolls the rows back, so anything that
	// reaches this line is a subdir worth suggesting again. A failed history
	// write is logged and dropped — the sessions exist and the response is
	// already a success.
	if err := s.cfg.Store.RecordSubdir(dir.ID, in.Subdir); err != nil {
		slog.Warn("subdir history not recorded", "directory_id", dir.ID, "error", err)
	}
	for _, sess := range created {
		slog.Info("session created",
			"session_id", sess.ID,
			"tmux_name", sess.TmuxName,
			"tool_id", tool.ID,
			"directory_id", dir.ID)
		s.broadcast("session_created", sess)
	}
	writeJSON(w, 201, created)
}

// createSessionRow inserts a session row whose tmux name is free. A live tmux
// session may already hold the name with no row behind it: IDs restart at 1
// when the database is moved aside, and a failed kill leaves one too. No row
// only means multimux lost track of it, not that the process is junk, so it is
// left running and the row gives way. AUTOINCREMENT never reissues a deleted ID,
// so each attempt gets a new name and the loop ends once past the live sessions.
func (s *Server) createSessionRow(toolID int64, workdir string) (store.Session, error) {
	for {
		sess, err := s.cfg.Store.CreateSession(toolID, workdir)
		if err != nil {
			return store.Session{}, err
		}
		if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
			return sess, nil
		}
		slog.Warn("tmux session with no database row left running, skipping its name", "tmux_name", sess.TmuxName)
		if err := s.cfg.Store.DeleteSession(sess.ID); err != nil {
			return store.Session{}, err
		}
	}
}

// resolveSubdir extends a configured directory with a client-supplied relative
// path. The configured dirs are the whole allow-list for where sessions may
// start, so the result must stay inside base: the subdir is checked after
// cleaning and after resolving symlinks, which stops both `../..` and a symlink
// inside base pointing out of it. The directory must already exist — a launch
// never creates one.
//
// The returned path stays in the configured directory's namespace rather than
// adopting whatever realBase evaluated to: if base is a symlink alias, the
// session's directory must match the configured dir's path so history, recents,
// and the current-directory view agree on what the directory is called.
func resolveSubdir(base, subdir string) (string, error) {
	subdir = strings.TrimSpace(subdir)
	if filepath.IsAbs(subdir) {
		return "", errors.New("subdirectory must be relative")
	}
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		return "", errors.New("directory is unavailable")
	}
	full, err := filepath.EvalSymlinks(filepath.Join(realBase, subdir))
	if err != nil {
		return "", errors.New("subdirectory does not exist")
	}
	if full != realBase && !strings.HasPrefix(full, realBase+string(filepath.Separator)) {
		return "", errors.New("subdirectory must stay inside the selected directory")
	}
	// Even a configured root can have disappeared or lost search permission.
	// tmux can silently run the command in HOME when it can't enter the dir.
	if info, err := os.Stat(full); err != nil || !info.IsDir() || unix.Access(full, unix.X_OK) != nil {
		return "", errors.New("directory is unavailable")
	}
	return filepath.Clean(filepath.Join(base, subdir)), nil
}

func (s *Server) handleKillSession(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad id"})
		return
	}
	sess, err := s.cfg.Store.GetSession(id)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, 404, map[string]string{"error": "not found"})
		return
	}
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	// An already-gone session (reboot) counts as success inside KillSession;
	// any error here is real, and marking the row dead anyway would orphan a
	// live tmux session with no UI handle to it.
	if err := s.cfg.Tmux.KillSession(sess.TmuxName); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	if err := s.cfg.Store.SetSessionStatus(id, "dead"); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	sess.Status = "dead"
	slog.Info("session killed", "session_id", sess.ID, "tmux_name", sess.TmuxName)
	s.broadcast("session_killed", sess)
	w.WriteHeader(204)
}

func (s *Server) handleDismissSession(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad id"})
		return
	}
	sess, err := s.cfg.Store.GetSession(id)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, 404, map[string]string{"error": "not found"})
		return
	}
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	if sess.Status == "running" {
		writeJSON(w, 409, map[string]string{"error": "session is running — kill it first"})
		return
	}
	if err := s.cfg.Store.DeleteSession(id); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	slog.Info("session dismissed", "session_id", sess.ID, "tmux_name", sess.TmuxName)
	s.broadcast("session_dismissed", sess)
	w.WriteHeader(204)
}

// maxSessionLabel caps a session's display label. Tile headers are narrow;
// past this the label crowds out the directory and branch.
const maxSessionLabel = 64

// handleRenameSession sets a session's display label ("" clears it). The label
// is cosmetic: tmux_name stays mm-{id}, so attach, Reconcile, and the
// held-name check in createSessionRow are all unaffected. Dead sessions
// are renameable too — their tiles stay on screen until dismissed.
func (s *Server) handleRenameSession(w http.ResponseWriter, r *http.Request) {
	id, err := pathID(r)
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad id"})
		return
	}
	var in struct{ Label string }
	if err := readJSON(r, &in); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad body"})
		return
	}
	label := strings.TrimSpace(in.Label)
	for _, c := range label {
		if unicode.IsControl(c) {
			writeJSON(w, 400, map[string]string{"error": "label must not contain control characters"})
			return
		}
	}
	if utf8.RuneCountInString(label) > maxSessionLabel {
		writeJSON(w, 400, map[string]string{
			"error": fmt.Sprintf("label must be %d characters or fewer", maxSessionLabel),
		})
		return
	}
	err = s.cfg.Store.SetSessionLabel(id, label)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, 404, map[string]string{"error": "not found"})
		return
	}
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	sess, err := s.cfg.Store.GetSession(id)
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	// The label is user text, like a directory path: log that it changed, not
	// what it says.
	slog.Info("session renamed", "session_id", sess.ID, "labelled", label != "")
	s.broadcast("session_renamed", sess)
	writeJSON(w, 200, sess)
}

func (s *Server) handleGetLayout(w http.ResponseWriter, r *http.Request) {
	data, err := s.cfg.Store.GetLayout()
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	if data == "" {
		data = "{}"
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(data))
}

func (s *Server) handlePutLayout(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil || len(body) == 0 {
		writeJSON(w, 400, map[string]string{"error": "bad body"})
		return
	}
	// The document is opaque to the daemon but is served back with a JSON
	// content type, so reject bodies that aren't JSON (including ones the
	// 64KB limit truncated mid-document).
	if !json.Valid(body) {
		writeJSON(w, 400, map[string]string{"error": "layout must be valid JSON"})
		return
	}
	if err := s.cfg.Store.SetLayout(string(body)); err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	slog.Info("layout changed")
	s.broadcast("layout_changed", nil)
	w.WriteHeader(204)
}

// Reconcile marks DB-running sessions whose tmux session no longer exists as
// dead. Called at startup and periodically (Task 17). Each pass takes one
// tmux listing and checks the DB rows against it — foreign sessions in that
// listing are never touched, only membership of multimux-owned names is
// consulted. A listing error (unlike "no server running", which ListSessions
// maps to an empty list) confirms nothing, so the pass aborts before marking
// anything dead: one transient tmux failure must not kill live rows.
func (s *Server) Reconcile() ([]store.Session, error) {
	sessions, err := s.cfg.Store.ListRunningSessions()
	if err != nil {
		return nil, err
	}
	names, err := s.cfg.Tmux.ListSessions()
	if err != nil {
		return nil, err
	}
	alive := make(map[string]bool, len(names))
	for _, name := range names {
		alive[name] = true
	}
	// Window-size ownership outlives a session's connections, so this listing —
	// the one place that knows tmux has genuinely forgotten a session — is what
	// ends the record.
	s.cfg.Arbiter.Prune(alive)
	var newlyDead []store.Session
	now := time.Now()
	for _, sess := range sessions {
		if alive[sess.TmuxName] {
			continue
		}
		// The DB row is inserted before the tmux session exists (the tmux name
		// derives from the row ID), so a tick landing in that window would
		// otherwise declare a session dead while it is still being created.
		if now.Sub(sess.CreatedAt) < s.reconcileGrace {
			continue
		}
		if err := s.cfg.Store.SetSessionStatus(sess.ID, "dead"); err != nil {
			return newlyDead, err
		}
		sess.Status = "dead"
		newlyDead = append(newlyDead, sess)
		slog.Info("session died", "session_id", sess.ID, "tmux_name", sess.TmuxName)
		s.broadcast("session_died", sess)
	}
	return newlyDead, nil
}

// CheckGitInfo recomputes branch and working-tree state for the dirs of
// running sessions and broadcasts git_changed when any of it differs from the
// previous check — a dir seen for the first time included, since the session
// list serves only this cache — prompting clients to refetch the session list.
// A dir still serving out the wait its last inspection earned (see gitBackoff)
// is skipped and keeps the state that inspection found.
func (s *Server) CheckGitInfo() error {
	sessions, err := s.cfg.Store.ListRunningSessions()
	if err != nil {
		return err
	}
	now := time.Now()
	var dirs []string
	live := map[string]bool{}
	s.gitMu.RLock()
	for _, sess := range sessions {
		if live[sess.Dir] {
			continue
		}
		live[sess.Dir] = true
		if !now.Before(s.gitPaces[sess.Dir].due) {
			dirs = append(dirs, sess.Dir)
		}
	}
	s.gitMu.RUnlock()
	checked := s.resolveGit(dirs)
	done := time.Now()
	changed := false
	// seen and paces are rebuilt from the live dirs and the URL lookups
	// pruned to them, so all of it shares the lifetime of a dir's running
	// sessions: a dir that comes back later is looked up and inspected afresh.
	seen := make(map[string]dirGitInfo, len(live))
	paces := map[string]gitPace{}
	s.gitMu.Lock()
	for dir := range s.gitURLs {
		if !live[dir] {
			delete(s.gitURLs, dir)
		}
	}
	for dir := range live {
		check, ok := checked[dir]
		if !ok {
			// Not due: only a dir inspected before has a wait to serve, so
			// both entries exist.
			seen[dir], paces[dir] = s.gitSeen[dir], s.gitPaces[dir]
			continue
		}
		if prev, ok := s.gitSeen[dir]; !ok || prev != check.info {
			changed = true
		}
		seen[dir] = check.info
		if wait := s.gitBackoff(check.cost); wait > 0 {
			paces[dir] = gitPace{cost: check.cost, wait: wait, due: done.Add(wait)}
		}
	}
	s.gitSeen, s.gitPaces = seen, paces
	s.gitMu.Unlock()
	if changed {
		s.broadcast("git_changed", nil)
	}
	return nil
}

// broadcast fans a session/layout event out to every connected /ws/events
// subscriber via the hub.
func (s *Server) broadcast(eventType string, payload any) {
	s.hub.Broadcast(eventType, payload)
}
