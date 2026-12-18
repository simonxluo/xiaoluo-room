package main

import (
	"context"
	"database/sql"
	"net/url"
	"path/filepath"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const historySize = 2000

type message struct {
	Type  string `json:"type"`
	ID    int64  `json:"id"`
	Who   string `json:"who"`
	Text  string `json:"text"`
	T     int64  `json:"t"`
	Nonce string `json:"nonce"`
}

func openDB(path string) (*sql.DB, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: "_busy_timeout=3000&_journal_mode=WAL&_synchronous=FULL"}
	db, err := sql.Open("sqlite3", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(9) // one ordered writer plus up to eight short-lived replay snapshots
	db.SetMaxIdleConns(1)
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		who TEXT NOT NULL, text TEXT NOT NULL, t INTEGER NOT NULL,
		nonce TEXT NOT NULL COLLATE NOCASE, UNIQUE(who,nonce)
	)`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

type replayReader struct {
	tx   *sql.Tx
	rows *sql.Rows
}

func replay(ctx context.Context, db *sql.DB, since int64) (*replayReader, int64, error) {
	return replayWindow(ctx, db, since, 0)
}

func replayWindow(ctx context.Context, db *sql.DB, since, window int64) (*replayReader, int64, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, 0, err
	}
	var seq int64
	if err = tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(id),0) FROM messages").Scan(&seq); err != nil {
		tx.Rollback()
		return nil, 0, err
	}
	if window > 0 && since < seq-window {
		since = seq - window
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,who,text,t,nonce FROM messages WHERE id>? ORDER BY id", since)
	if err != nil {
		tx.Rollback()
		return nil, 0, err
	}
	return &replayReader{tx, rows}, seq, nil
}
func (rr *replayReader) stream(send func(any) error) error {
	defer rr.tx.Rollback()
	defer rr.rows.Close()
	for rr.rows.Next() {
		m := message{Type: "message"}
		if err := rr.rows.Scan(&m.ID, &m.Who, &m.Text, &m.T, &m.Nonce); err != nil {
			return err
		}
		if err := send(m); err != nil {
			return err
		}
	}
	return rr.rows.Err()
}

func save(db *sql.DB, who, text, nonce string) (message, bool, error) {
	m := message{Type: "message", Who: who, Text: text, Nonce: nonce, T: time.Now().UnixMilli()}
	tx, err := db.Begin()
	if err != nil {
		return m, false, err
	}
	defer tx.Rollback()
	err = tx.QueryRow(`SELECT id,text,t,nonce FROM messages WHERE who=? AND nonce=?`, who, nonce).Scan(&m.ID, &m.Text, &m.T, &m.Nonce)
	if err != sql.ErrNoRows {
		return m, false, err
	}
	res, err := tx.Exec(`INSERT INTO messages(who,text,t,nonce) VALUES(?,?,?,?)`, who, text, m.T, nonce)
	if err != nil {
		return m, false, err
	}
	m.ID, err = res.LastInsertId()
	if err != nil {
		return m, false, err
	}
	if _, err = tx.Exec(`DELETE FROM messages WHERE id<=?`, m.ID-historySize); err != nil {
		return m, false, err
	}
	return m, true, tx.Commit()
}
