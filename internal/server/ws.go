package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/gorilla/websocket"

	"github.com/jontuk/multimux/internal/auth"
	"github.com/jontuk/multimux/internal/store"
	"github.com/jontuk/multimux/internal/tmuxmgr"
)

// pingInterval keeps otherwise-idle WebSockets alive through proxies and NAT
// (an idle terminal produces no traffic at all).
const pingInterval = 30 * time.Second

// pongWait is how long a PTY socket may go without a pong before the daemon
// gives up on it. A laptop that sleeps mid-connection leaves a socket TCP will
// not fail for hours — the log has had 30- and 138-hour ones — and every one of
// those holds a tmux attach, a PTY, and an arbiter registration that makes a
// dead browser look like a client still sitting on the session. 2.5× the ping
// interval, so one dropped or late pong is not enough to cut a healthy tab
// (the same margin the events socket's staleAfter uses).
const pongWait = 75 * time.Second

// writeWait bounds a single frame write. A peer that stops reading fills the
// socket buffer and would otherwise block the writing goroutine forever. A var
// only so tests need not wait out a real one; production never changes it.
var writeWait = 5 * time.Second

// writeFrame sends one data frame under writeWait. gorilla applies no deadline
// to a data write unless one is set, and allows one data writer at a time:
// each connection's frames must all come from a single goroutine.
func writeFrame(conn *websocket.Conn, messageType int, data []byte) error {
	if err := conn.SetWriteDeadline(time.Now().Add(writeWait)); err != nil {
		return err
	}
	return conn.WriteMessage(messageType, data)
}

// checkWSOrigin defends against cross-site WebSocket hijacking: a browser can
// be tricked into opening a WS with the victim's cookie, so cookie-authenticated
// upgrades must come from our own origins. Token-authenticated upgrades carry
// the secret explicitly, so any origin is fine (that is how cross-daemon
// tiles connect). A cookie may accompany the token — browsers attach cookies
// to WebSockets unconditionally, and same-site daemons (a/b.<tailnet>.ts.net)
// exchange them on every upgrade — so the token's presence, not the cookie's
// absence, decides which rule applies. Auth then uses that token, never the
// cookie (TokenFromRequest is explicit-first), so a garbage token cannot ride
// a valid cookie through this skipped check.
//
// Under Config.NoAuth (serve --dev) there is no auth gate behind any of this:
// authGate is a no-op, so a credential-less upgrade — the "no credentials at
// all" branch below — is not rejected downstream the way it is in the normal
// cookie-auth case. Any origin can open /ws/events and then /ws/pty/{id}, and
// WebSockets are exempt from CORS regardless. This is an accepted property of
// dev mode, not an oversight: --dev is documented as for use only on a
// network you control, and it is already an unauthenticated shell server.
func (s *Server) checkWSOrigin(r *http.Request) bool {
	if auth.ExplicitToken(r) != "" {
		return true // token-authenticated
	}
	if c, err := r.Cookie(auth.CookieName); err != nil || c.Value == "" {
		return true // no credentials at all — the auth gate rejects these anyway (except under NoAuth, see above)
	}
	origin := r.Header.Get("Origin")
	return origin == "" || s.allowedOrigin(origin)
}

func (s *Server) wsUpgrader() websocket.Upgrader {
	return websocket.Upgrader{
		ReadBufferSize: 4096, WriteBufferSize: 4096,
		CheckOrigin: s.checkWSOrigin,
	}
}

// clientID identifies the browser behind a PTY connection so window-size
// ownership can survive its reconnects (see tmuxmgr.Arbiter). It is a client-
// supplied opaque string with no authority of its own — it only picks which
// already-authenticated connections count as "the same client" — so it is
// merely bounded, not trusted. A client that sends none (or a bogus one) gets a
// fresh random id, which degrades ownership to per-connection: the old
// behaviour, never someone else's ownership.
func clientID(r *http.Request) string {
	id := r.URL.Query().Get("client")
	if id != "" && len(id) <= 64 {
		return "c:" + id
	}
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "anon:" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return "anon:" + hex.EncodeToString(b[:])
}

func ptySizePolicy(r *http.Request) tmuxmgr.SizePolicy {
	if r.URL.Query().Get("size") == "passive" {
		return tmuxmgr.SizePolicyPassive
	}
	return tmuxmgr.SizePolicyFollowInput
}

type resizeMsg struct {
	Type    string `json:"type"`
	Cols    uint16 `json:"cols"`
	Rows    uint16 `json:"rows"`
	Active  bool   `json:"active"`
	IfOwner bool   `json:"ifOwner"`
}

func (m resizeMsg) mode() tmuxmgr.ResizeMode {
	if m.IfOwner {
		return tmuxmgr.ResizeIfOwner
	}
	if m.Active {
		return tmuxmgr.ResizeActive
	}
	return tmuxmgr.ResizeNormal
}

func (s *Server) handlePTY(w http.ResponseWriter, r *http.Request) {
	// CSWSH guard runs before we reveal anything about session existence.
	if !s.checkWSOrigin(r) {
		writeJSON(w, 403, map[string]string{"error": "forbidden origin"})
		return
	}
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
	if sess.Status != "running" {
		writeJSON(w, 409, map[string]string{"error": "session is dead"})
		return
	}
	up := s.wsUpgrader()
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade wrote the response (403 on origin failure)
	}
	defer conn.Close()

	client := clientID(r)
	policy := ptySizePolicy(r)
	arb := s.cfg.Arbiter.Register(sess.TmuxName, client, policy)
	defer arb.Unregister()
	// Which browser is on which session is what turns a window that came back
	// the wrong size into a client id the arbiter's own logs can be read with.
	slog.Info("pty attached", "session_id", sess.ID, "tmux", sess.TmuxName,
		"client", client, "remote", r.RemoteAddr, "passive", policy == tmuxmgr.SizePolicyPassive)

	// A socket that stops answering is a dead client; ping it and require the
	// browser's automatic pong back inside pongWait.
	conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	// Keepalive pings; WriteControl is safe alongside the PTY→WS writer.
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		ping := time.NewTicker(pingInterval)
		defer ping.Stop()
		for {
			select {
			case <-ping.C:
				deadline := time.Now().Add(writeWait)
				if conn.WriteControl(websocket.PingMessage, nil, deadline) != nil {
					// The peer is unreachable, and the read loop below would
					// otherwise sit on it until its deadline: close now so the
					// handler tears down its PTY and registration.
					conn.Close()
					return
				}
			case <-stopPing:
				return
			}
		}
	}()

	// "exit" is final to the browser: the tile reports the session ended and
	// stops reconnecting. Only a session tmux no longer has earns it. An attach
	// that failed or ended while the session lives on (a detach, a dead attach
	// client) just closes, and the tile's reconnect finds the session running.
	// It writes a data frame, so it is only ever called by the one goroutine
	// writing at the time: this one until the pump starts, the pump after.
	sendExitIfGone := func() {
		if !s.cfg.Tmux.IsAlive(sess.TmuxName) {
			writeText(conn, []byte(`{"type":"exit"}`))
		}
	}

	ptyConn, err := s.cfg.Tmux.Attach(sess.TmuxName)
	if err != nil {
		sendExitIfGone()
		return
	}
	defer ptyConn.Close()

	// PTY → WS. Every write is bounded by writeWait: a peer that stopped
	// reading would otherwise hold this goroutine in the write, and with it the
	// PTY read that tmux's attach client is blocked behind.
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 16384)
		for {
			n, err := ptyConn.Read(buf)
			if n > 0 {
				if werr := writeFrame(conn, websocket.BinaryMessage, buf[:n]); werr != nil {
					conn.Close()
					return
				}
			}
			if err != nil {
				sendExitIfGone()
				// The client's readLoop below may be blocked in conn.ReadMessage()
				// forever if the client never closes its end. Send a close frame
				// and close the conn from here so that read unblocks and the
				// handler can tear down (ptyConn.Close, arb.Unregister via defers).
				// Close is safe to call concurrently with a blocked reader.
				_ = conn.WriteControl(websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
					time.Now().Add(time.Second))
				conn.Close()
				return
			}
		}
	}()

	// WS → PTY. Note the label: a bare `break` inside the switch would only
	// exit the switch, not the read loop.
readLoop:
	for {
		mt, data, err := conn.ReadMessage()
		if err != nil {
			break
		}
		// Traffic proves liveness as well as a pong does, and gorilla only
		// extends the deadline from the pong handler.
		conn.SetReadDeadline(time.Now().Add(pongWait))
		switch mt {
		case websocket.BinaryMessage:
			// Binary data is transport, not proof of human input: xterm's
			// onData also carries automatic replies to terminal queries. The
			// browser reports deliberate interaction separately with an active
			// resize before sending its bytes.
			if _, err := ptyConn.Write(data); err != nil {
				break readLoop
			}
		case websocket.TextMessage:
			var msg resizeMsg
			if json.Unmarshal(data, &msg) == nil && msg.Type == "resize" && msg.Cols > 0 && msg.Rows > 0 {
				if err := arb.Resize(msg.Cols, msg.Rows, msg.mode(), func(resizeWindow bool) error {
					return ptyConn.Resize(msg.Cols, msg.Rows, resizeWindow)
				}); err != nil {
					slog.Debug("resize", "err", err)
				}
			}
		}
	}
	ptyConn.Close()
	<-done
}
