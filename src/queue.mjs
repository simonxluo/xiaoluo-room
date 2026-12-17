import { safeText } from './privacy.mjs';
import { chmodSync, openSync, closeSync, constants, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const hash = x => createHash('sha256').update(x).digest('hex');
export function requireThat(ok, reason = 'invalid request') {
  if (!ok) throw new Error(reason);
}
const validText = (s, max = 2800) => typeof s === 'string' && s.trim() && s.length <= max && safeText(s);
const device = s => ['server', 'mac'].includes(s);
const fingerprint = (target, text) => hash(target + ':' + text.normalize('NFKC').toLowerCase().replace(/\s+/g, ''));
const day = 86400000;
const pending = "('queued','running','ready','sending','paused','expired','unknown')";

export class Queue {
  constructor(path, clock = Date.now) {
    this.now = clock;
    if (path !== ':memory:') {
      const dir = statSync(dirname(path));
      requireThat(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid(), 'private database directory required');
      const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      closeSync(fd);
      const st = statSync(path);
      requireThat(st.isFile() && st.nlink === 1 && st.uid === process.getuid(), 'private database required');
      chmodSync(path,0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=1000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      PRAGMA trusted_schema=OFF;
      PRAGMA cache_size=-512;
      PRAGMA wal_autocheckpoint=128;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, goal TEXT NOT NULL,
        target TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', step INTEGER NOT NULL DEFAULT 0,
        left_count INTEGER NOT NULL DEFAULT 4, state TEXT NOT NULL DEFAULT 'queued',
        created INTEGER NOT NULL, expires INTEGER NOT NULL, updated INTEGER NOT NULL,
        progress TEXT NOT NULL DEFAULT '', result TEXT, receipt TEXT, diagnostic INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbox ON jobs(state,target,created);
      CREATE UNIQUE INDEX IF NOT EXISTS occupied ON jobs(target) WHERE state='running';
      CREATE TABLE IF NOT EXISTS seen (id TEXT, mark TEXT, PRIMARY KEY(id,mark));
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, until_ms INTEGER);
      CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY,v TEXT);
      CREATE TABLE IF NOT EXISTS roots (id TEXT PRIMARY KEY, origin TEXT);
    `);
  }
  close() { this.db.close(); }
  run(sql, ...values) { return this.db.prepare(sql).run(...values).changes; }
  one(sql, ...values) { return this.db.prepare(sql).get(...values); }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  get(id) { return this.one('SELECT * FROM jobs WHERE id=?', id); }
  setting(k) { return this.one('SELECT v FROM settings WHERE k=?', k)?.v; }
  set(k, v) { this.run('INSERT OR REPLACE INTO settings VALUES (?,?)', k, v); }
  sweep() {
    const now = this.now();
    this.run(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'unknown' ELSE 'expired' END,
      updated=? WHERE state IN ('running','queued','ready') AND expires<=?`, now, now);
    this.run('DELETE FROM nonces WHERE until_ms<?', now);
    this.run("DELETE FROM jobs WHERE state IN ('done','cancelled') AND updated<?", now - 7 * day);
    this.run('DELETE FROM seen WHERE id NOT IN (SELECT id FROM jobs)');
  }
  // Only the single server host calls this at startup. A submitted action may have succeeded.
  recover() {
    this.run("UPDATE jobs SET state='unknown',updated=? WHERE state='sending' OR (target='server' AND state='running')", this.now());
    this.sweep();
  }
  create({ id, target, goal, minutes = 10, diagnostic = false }) {
    requireThat(typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && device(target) && validText(goal));
    requireThat([10, 60, 180].includes(minutes) && typeof diagnostic === 'boolean');
    const origin = hash(JSON.stringify([target, goal, minutes, diagnostic]));
    return this.tx(() => {
      const old = this.one('SELECT origin FROM roots WHERE id=?', id);
      if (old) {
        requireThat(old.origin === origin, 'id conflict');
        return this.get(id) || { id, state: 'archived' };
      }
      const now = this.now();
      this.sweep();
      requireThat(this.one(`SELECT count(*) n FROM jobs WHERE state IN ${pending}`).n < 12, 'queue full');
      requireThat(this.one('SELECT count(*) n FROM jobs WHERE created>?', now - 60000).n < 6, 'rate limited');
      this.run('INSERT INTO roots VALUES (?,?)', id, origin);
      this.run(`INSERT INTO jobs(id,origin,target,goal,created,expires,updated,diagnostic)
        VALUES(?,?,?,?,?,?,?,?)`, id, origin, target, goal, now, now + minutes * 60000, now, +diagnostic);
      this.run('INSERT INTO seen VALUES (?,?)', id, fingerprint(target, goal));
      return this.get(id);
    });
  }
  // Peek does not consume a job. A worker persists the offer locally before claim.
  offer(target) {
    requireThat(device(target));
    const now = this.now();
    if (this.one("SELECT 1 FROM jobs WHERE target=? AND state IN ('running','unknown')", target)) return null;
    return this.one(`SELECT id,goal,target,note,step,left_count,expires,diagnostic FROM jobs
      WHERE target=? AND state='queued' AND expires>? ORDER BY created,rowid LIMIT 1`, target, now) ?? null;
  }
  transition(target, { id, step, op, text, artifact }) {
    requireThat(device(target) && Number.isSafeInteger(step));
    return this.tx(() => {
      const j = this.get(id), now = this.now();
      requireThat(j && j.target === target && j.step === step && now < j.expires, 'stale');
      if (op === 'claim') {
        requireThat(j.state === 'queued' && this.offer(target)?.id === id, 'unavailable');
        this.run("UPDATE jobs SET state='running',updated=?,progress='' WHERE id=?", now, id);
      } else {
        requireThat(j.state === 'running', 'not running');
        if (op === 'progress') {
          requireThat(validText(text, 160));
          this.run('UPDATE jobs SET progress=?,updated=? WHERE id=?', text, now, id);
        } else if (op === 'handoff') {
          requireThat(!j.diagnostic && validText(text) && !artifact);
          const next = target === 'mac' ? 'server' : 'mac';
          const mark = fingerprint(next, text);
          const repeated = this.one('SELECT 1 FROM seen WHERE id=? AND mark=?', id, mark);
          if (!j.left_count || repeated) {
            this.run("UPDATE jobs SET state='paused',progress=?,note=?,updated=? WHERE id=?",
              repeated ? '重复交接' : '交接次数已用完', text, now, id);
          } else {
            this.run('INSERT INTO seen VALUES (?,?)', id, mark);
            this.run(`UPDATE jobs SET target=?,note=?,step=step+1,left_count=left_count-1,
              state='queued',progress='',updated=? WHERE id=?`, next, text, now, id);
          }
        } else if (op === 'finish') {
          requireThat(validText(text, 4000) && (!artifact || (!j.diagnostic && target === 'mac')));
          const result = JSON.stringify({ text, artifact });
          requireThat(Buffer.byteLength(result) <= 15000);
          this.run("UPDATE jobs SET state=?,result=?,progress='',updated=? WHERE id=?",
            j.diagnostic ? 'done' : 'ready', result, now, id);
        } else if (op === 'uncertain') {
          this.run("UPDATE jobs SET state='unknown',progress='请核对设备和回执',updated=? WHERE id=?", now, id);
        } else throw Error('invalid operation');
      }
      return this.get(id).state;
    });
  }
  control(id, step, op) {
    return this.tx(() => {
      this.sweep();
      const j = this.get(id);
      requireThat(j && j.step === step && !['sending','done','cancelled'].includes(j.state));
      if (op === 'cancel') {
        this.run("UPDATE jobs SET state='cancelled',updated=? WHERE id=?", this.now(), id);
      } else {
        requireThat(op === 'extend' && ['expired','paused'].includes(j.state));
        const target = j.state === 'expired' ? j.target : j.target === 'mac' ? 'server' : 'mac';
        this.run(`UPDATE jobs SET state=?,target=?,step=step+1,left_count=4,progress='',
          expires=?,updated=? WHERE id=?`, j.result ? 'ready' : 'queued', target, this.now()+600000, this.now(), id);
      }
    });
  }
  reserveDelivery() {
    return this.tx(() => {
      const now = this.now();
      const j = this.one("SELECT * FROM jobs WHERE state='ready' AND expires>? ORDER BY updated LIMIT 1", now);
      if (j) this.run("UPDATE jobs SET state='sending',updated=? WHERE id=?", now, j.id);
      return j;
    });
  }
  settle(id, receipt) {
    requireThat(this.run("UPDATE jobs SET state=?,receipt=?,updated=? WHERE id=? AND state='sending'",
      receipt ? 'done' : 'unknown', receipt || null, this.now(), id) === 1);
  }
  recent() {
    return this.db.prepare(`SELECT id,step,target,goal,state,progress,expires,updated,diagnostic,result
      FROM jobs ORDER BY state IN ${pending} DESC,updated DESC LIMIT 16`).all();
  }
}
