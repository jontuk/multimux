package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/jontuk/multimux/internal/tmuxmgr"
)

func TestPTYSizePolicy(t *testing.T) {
	tests := []struct {
		name string
		url  string
		want tmuxmgr.SizePolicy
	}{
		{name: "missing defaults to desktop", url: "/ws/pty/1", want: tmuxmgr.SizePolicyFollowInput},
		{name: "passive capability", url: "/ws/pty/1?size=passive", want: tmuxmgr.SizePolicyPassive},
		{name: "unknown defaults to desktop", url: "/ws/pty/1?size=future", want: tmuxmgr.SizePolicyFollowInput},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tt.url, nil)
			if got := ptySizePolicy(r); got != tt.want {
				t.Fatalf("ptySizePolicy() = %v, want %v", got, tt.want)
			}
		})
	}
}

func dialPTY(t *testing.T, ts *httptest.Server, sessionID int64, token string) *websocket.Conn {
	t.Helper()
	return dialPTYAs(t, ts, sessionID, token, "")
}

func dialPTYAs(t *testing.T, ts *httptest.Server, sessionID int64, token, client string) *websocket.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + fmt.Sprintf("/ws/pty/%d?token=%s", sessionID, token)
	if client != "" {
		url += "&client=" + client
	}
	conn, resp, err := websocket.DefaultDialer.Dial(url, http.Header{"Origin": []string{"https://evil.example"}})
	if err != nil {
		body := ""
		if resp != nil {
			body = fmt.Sprint(resp.StatusCode)
		}
		t.Fatalf("dial: %v (%s)", err, body)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func readPTYUntil(t *testing.T, conn *websocket.Conn, marker string) {
	t.Helper()
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var got strings.Builder
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("marker %q not seen; read err %v; got %q", marker, err, got.String())
		}
		if mt == websocket.BinaryMessage {
			got.Write(data)
			if strings.Contains(got.String(), marker) {
				return
			}
		}
	}
}

func hasWindowClaim(logged, client, why string) bool {
	for _, line := range strings.Split(logged, "\n") {
		var event map[string]any
		if json.Unmarshal([]byte(line), &event) == nil &&
			event["msg"] == "tmux window claimed" &&
			event["client"] == client && event["why"] == why {
			return true
		}
	}
	return false
}

func TestPTYBinaryDataDoesNotClaimWindow(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	logs := captureLogs(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	owner := dialPTYAs(t, ts, sess.ID, token, "owner")
	owner.WriteJSON(map[string]any{"type": "resize", "cols": 160, "rows": 80, "active": true})
	owner.WriteMessage(websocket.BinaryMessage, []byte("echo MMWS_OWNER_READY\r"))
	readPTYUntil(t, owner, "MMWS_OWNER_READY")

	responder := dialPTYAs(t, ts, sess.ID, token, "responder")
	responder.WriteJSON(map[string]any{"type": "resize", "cols": 107, "rows": 58, "active": false})
	responder.WriteMessage(websocket.BinaryMessage, []byte("echo MMWS_BINARY_READY\r"))
	readPTYUntil(t, responder, "MMWS_BINARY_READY")

	logged := logs.String()
	if hasWindowClaim(logged, "c:responder", "input") {
		t.Fatalf("binary PTY data claimed the shared window: %s", logged)
	}

	responder.WriteJSON(map[string]any{"type": "resize", "cols": 107, "rows": 58, "active": true})
	responder.WriteMessage(websocket.BinaryMessage, []byte("echo MMWS_ACTIVE_READY\r"))
	readPTYUntil(t, responder, "MMWS_ACTIVE_READY")
	logged = logs.String()
	if !hasWindowClaim(logged, "c:responder", "active resize") {
		t.Fatalf("explicit active resize did not claim the shared window: %s", logged)
	}
}

func TestPTYMobileKeyboardResize(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	url := "ws" + strings.TrimPrefix(ts.URL, "http") + fmt.Sprintf("/ws/pty/%d?token=%s&size=passive&client=phone", sess.ID, token)
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// tmux can update the pane PTY asynchronously after resize-window.
	// Observe it from a running program inside tmux, not the attach PTY.
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"resize","cols":60,"rows":15,"active":true}`)); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("while :; do stty size; sleep 0.1; done\r")); err != nil {
		t.Fatal(err)
	}
	readPTYUntil(t, conn, "15 60")
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"resize","cols":60,"rows":35,"active":false,"ifOwner":true}`)); err != nil {
		t.Fatal(err)
	}
	readPTYUntil(t, conn, "35 60")
}

func TestPTYBridgeEcho(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	conn := dialPTY(t, ts, sess.ID, token) // token auth → any Origin OK
	resize, _ := json.Marshal(map[string]any{"type": "resize", "cols": 100, "rows": 30})
	conn.WriteMessage(websocket.TextMessage, resize)
	conn.WriteMessage(websocket.BinaryMessage, []byte("echo MMWS_MARKER\r"))

	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var got strings.Builder
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("marker not seen; read err %v; got %q", err, got.String())
		}
		if mt == websocket.BinaryMessage {
			got.Write(data)
			if strings.Contains(got.String(), "MMWS_MARKER") {
				return
			}
		}
	}
}

// TestPTYClosesOnSessionExit proves that when the PTY hits EOF (the tmux
// session is killed under the attach), the server closes the websocket from
// its end rather than leaving a client that never closes its socket blocked
// forever. Without the fix, the handler goroutine, pty fd, and arbiter
// registration would leak because nothing ever unblocks the client's
// conn.ReadMessage() — this test's own ReadMessage would hang until its
// deadline and then report a deadline-exceeded error instead of a clean
// server-initiated close.
func TestPTYClosesOnSessionExit(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	conn := dialPTY(t, ts, sess.ID, token)
	// Deliberately never call conn.Close() ourselves: we want to observe the
	// server closing its end, not us closing ours.

	// Kill the underlying tmux session out from under the live attach; this
	// makes `tmux attach-session`'s pty hit EOF, which is what the PTY→WS
	// goroutine must react to by closing the websocket.
	if w := do(t, s, "DELETE", fmt.Sprintf("/api/sessions/%d", sess.ID), token); w.Code != 204 {
		t.Fatalf("kill session = %d", w.Code)
	}

	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	sawExit := false
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			if !sawExit {
				t.Fatalf("connection closed/errored before an exit frame was seen: %v", err)
			}
			if strings.Contains(err.Error(), "i/o timeout") {
				t.Fatalf("read timed out waiting for server to close the socket after exit; leaked handler? err: %v", err)
			}
			return // server closed its end after the exit frame — fix confirmed.
		}
		if mt == websocket.TextMessage && strings.Contains(string(data), `"type":"exit"`) {
			sawExit = true
		}
	}
}

// TestPTYAttachEndWithLiveSessionIsNotExit covers the attach ending while the
// tmux session lives on — a detach, or an attach client that died. "exit" is
// final to the browser (the tile shows "session ended" and stops retrying), so
// it must only be sent for a session that is really gone. Here the socket must
// close without one, leaving the tile to reconnect.
func TestPTYAttachEndWithLiveSessionIsNotExit(t *testing.T) {
	s, st, token := newTmuxTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	conn := dialPTY(t, ts, sess.ID, token)
	conn.WriteJSON(map[string]any{"type": "resize", "cols": 100, "rows": 30})
	conn.WriteMessage(websocket.BinaryMessage, []byte("echo MMWS_READY\r"))
	readPTYUntil(t, conn, "MMWS_READY")
	// Run from inside the pane, $TMUX points at the test's private server, so
	// this detaches exactly this connection's attach client.
	conn.WriteMessage(websocket.BinaryMessage, []byte("tmux detach-client\r"))

	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			if strings.Contains(err.Error(), "i/o timeout") {
				t.Fatalf("server never closed the socket after the attach ended: %v", err)
			}
			break
		}
		if mt == websocket.TextMessage && strings.Contains(string(data), `"type":"exit"`) {
			t.Fatal("sent exit for a session that is still alive")
		}
	}
	if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
		t.Fatal("detach killed the session; test premise broken")
	}
}

// TestPTYDropsPeerThatStopsReading covers a tab that stops reading mid-output
// — a laptop asleep under a busy session. Once the socket buffers fill, the
// PTY→WS write blocks; without a write deadline it stays blocked, holding the
// PTY read and the attach behind it, until the next keepalive ping gives up on
// the socket (pingInterval, far beyond this test's patience). With one, the
// write fails after writeWait and the handler tears down.
func TestPTYDropsPeerThatStopsReading(t *testing.T) {
	old := writeWait
	writeWait = 200 * time.Millisecond
	t.Cleanup(func() { writeWait = old })

	s, st, token := newTmuxTestServer(t)
	h := s.Handler()
	returned := make(chan struct{})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, r)
		close(returned) // the PTY upgrade is this server's only request
	}))
	defer ts.Close()

	tool, _ := st.CreateTool("sh", "sh")
	dir, _ := st.CreateDir("tmp", t.TempDir())
	w := do(t, s, "POST", "/api/sessions", token, fmt.Sprintf(`{"toolId":%d,"dirId":%d}`, tool.ID, dir.ID))
	sess := onlySession(t, w)

	conn := dialPTY(t, ts, sess.ID, token)
	conn.WriteJSON(map[string]any{"type": "resize", "cols": 200, "rows": 60, "active": true})
	// Endless output, and deliberately never a read: the kernel's buffers are
	// all that stands between the pump and a blocked write.
	conn.WriteMessage(websocket.BinaryMessage, []byte("yes MMWS_FLOOD\r"))

	select {
	case <-returned:
	case <-time.After(15 * time.Second):
		t.Fatal("handler still running: a write to a peer that stopped reading never timed out")
	}
}

func TestPTYRejectsUnknownSession(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/pty/999?token=" + token
	_, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if err == nil {
		t.Fatal("dial to unknown session succeeded")
	}
	if resp == nil || resp.StatusCode != 404 {
		t.Fatalf("status = %v, want 404", resp)
	}
}

// Regression for the multi-daemon grid on a shared tailnet: two daemons on
// the same site (a.<tailnet>.ts.net / b.<tailnet>.ts.net) exchange cookies on
// every WS upgrade because browsers have no credentials:omit for WebSockets.
// A cross-daemon tile therefore arrives with daemon A's Origin, daemon B's
// cookie, AND a valid ?token= — the token must win and the upgrade succeed.
func TestPTYValidTokenWithCookieFromForeignOrigin(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	cookieToken, _ := am.CreateSession("UA2")
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	// Session 999 doesn't exist: a 404 proves the request cleared both the
	// auth gate and the origin check; today it dies at 403 before either.
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/pty/999?token=" + token
	hdr := http.Header{
		"Origin": []string{"https://evil.example"},
		"Cookie": []string{"mm_session=" + cookieToken},
	}
	_, resp, err := websocket.DefaultDialer.Dial(url, hdr)
	if err == nil {
		t.Fatal("dial to unknown session succeeded")
	}
	if resp == nil || resp.StatusCode != 404 {
		t.Fatalf("status = %v, want 404 (valid token must beat the cookie-origin check)", resp)
	}
}

// The flip side: skipping the origin check for token-carrying upgrades must
// not let a garbage token ride a valid cookie past authentication — that
// would reopen the CSWSH hole the origin check exists to close.
func TestPTYGarbageTokenDoesNotRideCookie(t *testing.T) {
	s, _, am := newTestServer(t, true)
	cookieToken, _ := am.CreateSession("UA")
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/pty/1?token=garbage"
	hdr := http.Header{
		"Origin": []string{"https://evil.example"},
		"Cookie": []string{"mm_session=" + cookieToken},
	}
	_, resp, err := websocket.DefaultDialer.Dial(url, hdr)
	if err == nil {
		t.Fatal("garbage token + valid cookie from foreign origin succeeded")
	}
	if resp == nil || resp.StatusCode != 401 {
		t.Fatalf("status = %v, want 401 (garbage token must be rejected, not fall back to cookie)", resp)
	}
}

func TestPTYRejectsCookieAuthFromForeignOrigin(t *testing.T) {
	s, _, am := newTestServer(t, true)
	token, _ := am.CreateSession("UA")
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws/pty/1"
	hdr := http.Header{
		"Origin": []string{"https://evil.example"},
		"Cookie": []string{"mm_session=" + token},
	}
	_, resp, err := websocket.DefaultDialer.Dial(url, hdr)
	if err == nil {
		t.Fatal("cookie-auth WS from foreign origin succeeded (CSWSH)")
	}
	if resp == nil || resp.StatusCode != 403 {
		t.Fatalf("status = %v, want 403", resp)
	}
}
