package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

const maxText = 8192
const writeWait = 10 * time.Second

var uuid = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var token = regexp.MustCompile(`^[!-~]{32,512}$`)

type room struct {
	db          *sql.DB
	mac, server [32]byte
	slots       chan struct{}
	mu          sync.Mutex // orders registration, commit, and broadcast; never wait for a writer here
	clients     map[*client]struct{}
}

type client struct {
	conn *websocket.Conn
	who  string
	out  chan any
	done chan struct{}
}

type failure struct {
	Type string `json:"type"`
	Code string `json:"code"`
}

type readyV2 struct {
	ready
	Protocol int    `json:"protocol"`
	Role     string `json:"role"`
}

type ready struct {
	Type string `json:"type"`
	Seq  int64  `json:"seq"`
}

func newRoom(db *sql.DB, mac, server string) (*room, error) {
	if mac == server || !token.MatchString(mac) || !token.MatchString(server) {
		return nil, errors.New("ROOM_MAC_TOKEN and ROOM_SERVER_TOKEN must be distinct random tokens (32-512 visible ASCII characters)")
	}
	return &room{db: db, mac: sha256.Sum256([]byte(mac)), server: sha256.Sum256([]byte(server)), slots: make(chan struct{}, 8), clients: make(map[*client]struct{})}, nil
}

func (r *room) identity(h http.Header) string {
	vals := h.Values("Authorization")
	if len(vals) != 1 {
		return ""
	}
	scheme, key, ok := strings.Cut(vals[0], " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	hash := sha256.Sum256([]byte(key))
	mac := subtle.ConstantTimeCompare(hash[:], r.mac[:])
	server := subtle.ConstantTimeCompare(hash[:], r.server[:])
	if mac == 1 {
		return "mac"
	}
	if server == 1 {
		return "server"
	}
	return ""
}

func (r *room) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/ws" {
		http.NotFound(w, req)
		return
	}
	who := r.identity(req.Header)
	if who == "" {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", 401)
		return
	}
	q, err := url.ParseQuery(req.URL.RawQuery)
	var since uint64
	if err == nil && len(q) > 0 {
		since, err = strconv.ParseUint(q.Get("since"), 10, 63)
	}
	if err != nil || len(q) > 1 || len(q["since"]) > 1 {
		http.Error(w, "invalid since", 400)
		return
	}
	select {
	case r.slots <- struct{}{}:
		defer func() { <-r.slots }()
	default:
		http.Error(w, "busy", 503)
		return
	}
	up := websocket.Upgrader{HandshakeTimeout: 5 * time.Second, CheckOrigin: func(req *http.Request) bool { return len(req.Header.Values("Origin")) == 0 }}
	conn, err := up.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	c := &client{conn: conn, who: who, out: make(chan any, 64), done: make(chan struct{})}
	r.mu.Lock()
	// Pin a read transaction before registering the connection. WAL allows
	// broadcasts to continue while the writer streams its bounded replay.
	ctx, cancel := context.WithTimeout(req.Context(), 30*time.Second)
	defer cancel()
	v2 := req.Header.Get("X-Room-Protocol") == "2"
	var window int64
	if v2 && req.Header.Get("X-Room-Window") == "100" {
		window = 100
	}
	history, seq, err := replayWindow(ctx, r.db, int64(since), window)
	if err == nil {
		r.clients[c] = struct{}{}
	}
	r.mu.Unlock()
	if err != nil {
		c.write(failure{"error", "storage"})
		return
	}
	defer func() { r.mu.Lock(); delete(r.clients, c); r.mu.Unlock(); close(c.done) }()
	go c.writer(history, seq, v2)
	conn.SetReadLimit(maxText*6 + 1024)
	extend := func(string) error { return conn.SetReadDeadline(time.Now().Add(75 * time.Second)) }
	conn.SetPongHandler(extend)
	_ = extend("")
	start, count := time.Now(), 0
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if time.Since(start) >= time.Second {
			start, count = time.Now(), 0
		}
		count++
		if count > 32 {
			return
		}
		text, nonce, code := parse(kind, data)
		r.mu.Lock()
		if code != "" {
			r.enqueue(c, failure{"error", code})
		} else {
			r.publish(c, text, nonce)
		}
		r.mu.Unlock()
	}
}

func parse(kind int, data []byte) (string, string, string) {
	var in struct{ Type, Text, Nonce string }
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if kind != websocket.TextMessage || !utf8.Valid(data) || !json.Valid(data) || dec.Decode(&in) != nil || in.Type != "send" {
		return "", "", "invalid_message"
	}
	if !uuid.MatchString(in.Nonce) {
		return "", "", "invalid_nonce"
	}
	if len(in.Text) > maxText || strings.TrimSpace(in.Text) == "" {
		return "", "", "invalid_text"
	}
	return in.Text, in.Nonce, ""
}

func (r *room) enqueue(c *client, v any) {
	select {
	case c.out <- v:
	default:
		delete(r.clients, c)
		_ = c.conn.Close()
	}
}

func (r *room) publish(c *client, text, nonce string) {
	m, fresh, err := save(r.db, c.who, text, nonce)
	if err != nil {
		r.enqueue(c, failure{"error", "storage"})
		return
	}
	if !fresh {
		r.enqueue(c, m)
		return
	}
	for peer := range r.clients {
		r.enqueue(peer, m)
	}
}

func (c *client) write(v any) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
	return c.conn.WriteJSON(v)
}

func (c *client) writer(history *replayReader, seq int64, v2 bool) {
	defer c.conn.Close()
	if err := history.stream(c.write); err != nil {
		return
	}
	var handshake any = ready{"ready", seq}
	if v2 {
		handshake = readyV2{ready{"ready", seq}, 2, c.who}
	}
	if c.write(handshake) != nil {
		return
	}
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-c.done:
			return
		case v := <-c.out:
			if c.write(v) != nil {
				return
			}
		case <-ping.C:
			if c.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWait)) != nil {
				return
			}
		}
	}
}

func main() {
	syscall.Umask(0077)
	addr := os.Getenv("ROOM_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8799"
	}
	path := os.Getenv("ROOM_DB")
	if path == "" {
		path = "room.db"
	}
	r, err := newRoom(nil, os.Getenv("ROOM_MAC_TOKEN"), os.Getenv("ROOM_SERVER_TOKEN"))
	if err != nil {
		log.Fatal(err)
	}
	r.db, err = openDB(path)
	if err != nil {
		log.Fatal(err)
	}
	s := http.Server{Addr: addr, Handler: r, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	log.Printf("relay listening on %s", addr)
	log.Fatal(s.ListenAndServe())
}
