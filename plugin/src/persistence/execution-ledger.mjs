import {setTimeout as delay} from 'node:timers/promises';
import {openDatabase} from './database.mjs';

export function openLedger(path) {
  const db=openDatabase(path,'ledger');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS executed(mark TEXT PRIMARY KEY,at INTEGER) WITHOUT ROWID');
    return db;
  } catch (err) { db.close(); throw err; }
}

export function executed(db,mark) {
  return db?.prepare('SELECT 1 FROM executed WHERE mark=?').get(mark);
}

export function recordExecution(db,mark) {
  db?.prepare('INSERT INTO executed VALUES (?,?)').run(mark,Date.now());
}

export async function withReceiverLock(path,signal,run) {
  // An OS-managed lock dies with the receiver. A stale PID file cannot prevent reconnect.
  const lock=openDatabase(path,'lock');
  try {
    // A legacy receiver releases this SQLite lock asynchronously on HMR.
    // Never block the event loop that still has to finish its disposal.
    for (let i=0;;i++) {
      signal?.throwIfAborted();
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (e) {
        if (e.errcode!==5 || i>=40) throw e;
        await delay(250,undefined,{signal});
      }
    }
    return await run();
  } finally { lock.close(); }
}
