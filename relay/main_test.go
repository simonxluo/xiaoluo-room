package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

var macKey, serverKey = strings.Repeat("a", 32), strings.Repeat("b", 32)

const nonce = "f66b04ad-de77-4dd3-a83f-3c66e2adc639"

func database(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func serve(t *testing.T) string {
	t.Helper()
	r, err := newRoom(database(t, filepath.Join(t.TempDir(), "room.db")), macKey, serverKey)
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(r)
	t.Cleanup(s.Close)
	return "ws" + strings.TrimPrefix(s.URL, "http") + "/ws"
}

func connect(t *testing.T, addr, key string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(addr, http.Header{"Authorization": {"Bearer " + key}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func receive[T any](t *testing.T, c *websocket.Conn) T {
	t.Helper()
	var v T
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := c.ReadJSON(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func send(t *testing.T, c *websocket.Conn, text string) {
	t.Helper()
	if err := c.WriteJSON(map[string]string{"type": "send", "text": text, "nonce": nonce}); err != nil {
		t.Fatal(err)
	}
}

func TestAuthentication(t *testing.T) {
	for _, key := range []string{"", "weak", macKey} {
		if _, err := newRoom(nil, macKey, key); err == nil {
			t.Fatal("accepted unsafe token")
		}
	}
	addr := serve(t)
	for _, tc := range []struct {
		query, auth, origin string
		status              int
	}{
		{"", "", "", 401}, {"?token=" + macKey, "Bearer wrong", "", 401}, {"", macKey, "", 401}, {"", "Bearer " + macKey, "https://example.org", 403},
		{"?since=-1", "Bearer " + macKey, "", 400}, {"?since=0&since=2", "Bearer " + macKey, "", 400}, {"?since=9223372036854775808", "Bearer " + macKey, "", 400},
	} {
		h := http.Header{"Authorization": {tc.auth}}
		if tc.origin != "" {
			h.Set("Origin", tc.origin)
		}
		c, res, err := websocket.DefaultDialer.Dial(addr+tc.query, h)
		if err == nil {
			c.Close()
			t.Fatal("unexpected upgrade")
		}
		if res == nil || res.StatusCode != tc.status {
			t.Fatalf("want %d, got %v", tc.status, res)
		}
		res.Body.Close()
	}
}

func TestBroadcastRetryAndReplay(t *testing.T) {
	addr := serve(t)
	a, b := connect(t, addr, macKey), connect(t, addr+"?since=0", serverKey)
	for _, c := range []*websocket.Conn{a, b} {
		if receive[ready](t, c) != (ready{"ready", 0}) {
			t.Fatal("initial cursor")
		}
	}
	send(t, a, strings.Repeat("界", 2731))
	if receive[failure](t, a) != (failure{"error", "invalid_text"}) {
		t.Fatal("byte limit")
	}
	text := strings.Repeat("界", 2730) + "ok"
	send(t, a, text)
	m := receive[message](t, a)
	if m.Type != "message" || m.ID != 1 || m.Who != "mac" || m.Nonce != nonce || m.Text != text || m.T < 1e12 || receive[message](t, b) != m {
		t.Fatal("first broadcast")
	}
	send(t, a, "retry")
	if receive[message](t, a) != m {
		t.Fatal("retry not idempotent")
	}
	send(t, b, "reply")
	reply := receive[message](t, b)
	if reply.Who != "server" || reply.ID != 2 || reply.Text != "reply" || receive[message](t, a) != reply {
		t.Fatal("duplicate broadcast or wrong identity")
	}
	c := connect(t, addr+"?since=1", macKey)
	send(t, b, "retry")
	if receive[message](t, c) != reply || receive[ready](t, c) != (ready{"ready", 2}) {
		t.Fatal("replay order")
	}
}

func TestValidation(t *testing.T) {
	for _, bad := range []string{`{}`, `{"type":"send","text":"x","nonce":"bad"}`, `{"type":"send","text":"x","who":"server","nonce":"` + nonce + `"}`, `{"type":"send","text":"` + string([]byte{255}) + `","nonce":"` + nonce + `"}`} {
		if _, _, code := parse(websocket.TextMessage, []byte(bad)); code == "" {
			t.Fatal("accepted invalid payload")
		}
	}
	if _, _, code := parse(websocket.BinaryMessage, json.RawMessage(`{}`)); code == "" {
		t.Fatal("accepted binary")
	}
}

func TestRetentionAndRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	db := database(t, path)
	for i := 1; i <= historySize+2; i++ {
		_, fresh, err := save(db, "mac", "test", fmt.Sprintf("%08x%s", i, nonce[8:]))
		if err != nil || !fresh {
			t.Fatal(i, err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = database(t, path)
	rd, seq, err := replayWindow(context.Background(), db, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	var history []message
	err = rd.stream(func(v any) error { history = append(history, v.(message)); return nil })
	if err != nil || len(history) != 2000 || seq != 2002 {
		t.Fatal(len(history), seq, err)
	}
	for i, m := range history {
		if m.ID != int64(i+3) {
			t.Fatal("history gap")
		}
	}
	if m, fresh, err := save(db, "mac", "changed", history[0].Nonce); err != nil || fresh || m != history[0] {
		t.Fatal("lost dedup after restart")
	}
}

func TestReadersSeeOneSnapshotDuringTrimming(t *testing.T) {
	db := database(t, filepath.Join(t.TempDir(), "snapshot.db"))
	text := strings.Repeat("x", maxText)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < historySize; i++ {
		if _, err := tx.Exec("INSERT INTO messages(who,text,t,nonce) VALUES ('server',?,0,?)", text, fmt.Sprint(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	readers := make([]*replayReader, 8)
	for i := range readers {
		var high int64
		readers[i], high, err = replayWindow(context.Background(), db, 0, 0)
		if err != nil || high != historySize {
			t.Fatalf("snapshot %d %v", high, err)
		}
	}
	if _, fresh, err := save(db, "mac", "new", nonce); err != nil || !fresh {
		t.Fatal(err)
	}
	done := make(chan error, 8)
	for _, rr := range readers {
		go func() {
			n := 0
			err := rr.stream(func(v any) error {
				n++
				if v.(message).ID != int64(n) {
					return fmt.Errorf("mixed epochs at %d", n)
				}
				return nil
			})
			if err == nil && n != historySize {
				err = fmt.Errorf("only %d messages", n)
			}
			done <- err
		}()
	}
	for range readers {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
}
func TestNegotiatedIdentity(t *testing.T) {
	addr := serve(t)
	c, _, err := websocket.DefaultDialer.Dial(addr, http.Header{"Authorization": {"Bearer " + macKey}, "X-Room-Protocol": {"2"}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	r := receive[readyV2](t, c)
	if r.Role != "mac" || r.Protocol != 2 || r.Type != "ready" {
		t.Fatal("invalid handshake")
	}
}

func TestReplayWindow(t *testing.T) {
	db := database(t, filepath.Join(t.TempDir(), "window.db"))
	for i := 0; i < 120; i++ {
		if _, _, err := save(db, "mac", "hi", fmt.Sprint(i)); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct{ since, window, first int64 }{{0, 100, 21}, {101, 100, 102}, {0, 0, 1}} {
		rd, high, err := replayWindow(context.Background(), db, tc.since, tc.window)
		if err != nil || high != 120 {
			t.Fatal(high, err)
		}
		want := tc.first
		err = rd.stream(func(v any) error {
			if v.(message).ID != want {
				return fmt.Errorf("expected %d", want)
			}
			want++
			return nil
		})
		if err != nil || want != 121 {
			t.Fatal(want, err)
		}
	}
}
