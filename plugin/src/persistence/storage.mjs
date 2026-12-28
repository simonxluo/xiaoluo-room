import {openDatabase} from './database.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { requireThat } from '../utils.mjs';

// This witness lives outside the queue backup set. A crash between the two
// commits leaves the witness ahead. No external action is released in that case.
export function enroll(q,path) {
  requireThat(!q.setting('room-source') && !existsSync(path),'already enrolled');
  const epoch=randomUUID();
  closeSync(openSync(path,'wx',0o600));
  const guard=openDatabase(path,'witness');
  try {
    guard.exec(`CREATE TABLE witness(source TEXT PRIMARY KEY, mark INTEGER NOT NULL, sync_high INTEGER NOT NULL);
      CREATE TABLE hours(hour INTEGER PRIMARY KEY, batch TEXT NOT NULL);`);
    guard.prepare('INSERT INTO witness VALUES(?,0,0)').run(epoch);
    q.tx(()=>{q.set('room-source',epoch);q.set('room-mark','0');schema(q);});
  } finally {guard.close();}
}
function schema(q) {
  q.db.exec(`
    CREATE TABLE IF NOT EXISTS room_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, item TEXT NOT NULL, payload TEXT);
    CREATE TABLE IF NOT EXISTS room_retired(id TEXT,step INTEGER,role TEXT,PRIMARY KEY(id,step,role));
    CREATE TABLE IF NOT EXISTS room_claims(id TEXT, step INTEGER, device TEXT NOT NULL, PRIMARY KEY(id,step));
    CREATE TABLE IF NOT EXISTS room_assets(id TEXT, step INTEGER, role TEXT, sha TEXT NOT NULL,
      ext TEXT NOT NULL, size INTEGER NOT NULL, committed INTEGER DEFAULT 0, published INTEGER,
      archived INTEGER DEFAULT 0, PRIMARY KEY(id,step,role));
    CREATE INDEX IF NOT EXISTS room_backlog ON room_assets(published) WHERE archived<size;
    CREATE TABLE IF NOT EXISTS room_volumes(batch TEXT PRIMARY KEY, plan TEXT NOT NULL, digest TEXT NOT NULL,
      status TEXT NOT NULL, version TEXT);
    CREATE TABLE IF NOT EXISTS room_chat(id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT NOT NULL, text TEXT NOT NULL,
      time INTEGER NOT NULL, nonce TEXT, UNIQUE(who,nonce));
    CREATE TABLE IF NOT EXISTS room_sources(name TEXT, item TEXT, digest TEXT NOT NULL, PRIMARY KEY(name,item));
  `);
}
// Only business transitions generate history. Retention sweeps are not user deletes.
const feeds={
  jobs:['id','id,origin,goal,target,note,step,state,created,result,receipt','NEW.diagnostic=0'],
  step_reports:['id,step','id,step,outcome,late_at','EXISTS(SELECT 1 FROM jobs WHERE id=NEW.id AND diagnostic=0)'],
  job_dependencies:['job','job,parent'],
  job_acceptance:['job','job,step,at'],
  approval_log:['job,step,key','job,step,opened,ended,decision,outcome,finished'],
  room_assets:['id,step,role','id,step,role,sha,size,ext,published,archived','NEW.published IS NOT NULL'],
  room_volumes:['batch','batch,plan,digest,status,version',"NEW.status='done'"],
  room_chat:['id','id,who,text,time']
};
export function track(q) {
  q.tx(()=>{
    for (const [table,[keys,list,when='1']] of Object.entries(feeds)) {
      if(!q.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table))continue;
      const existing=q.one("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",'room_ins_'+table);
      const fields=list.split(',');
      if(table==='approval_log' && q.one("SELECT 1 FROM pragma_table_info('approval_log') WHERE name='audit'")){
        fields.push('audit','decided_at','target','ended_by','late_at','late_outcome');
        if(existing && !existing.sql.includes('NEW.audit')) {
          // Replace both triggers atomically without replaying the entire log.
          q.db.exec('DROP TRIGGER room_ins_approval_log; DROP TRIGGER IF EXISTS room_up_approval_log');
        } else if(existing) continue;
      } else if(existing) continue;
      // Hash opaque approval identifiers before export. Never copy tokens or pairing settings.
      const id=keys.split(',').map(k=>'NEW.'+k).join("||':'||");
      const payload="json_object("+fields.map(f=>"'"+f+"',NEW."+f).join(',')+")";
      const insert=`INSERT INTO room_changes(kind,item,payload) SELECT '${table}',${id},${payload}`;
      q.db.exec(`CREATE TRIGGER room_ins_${table} AFTER INSERT ON ${table} WHEN ${when}
        BEGIN ${insert}; END;
        CREATE TRIGGER room_up_${table} AFTER UPDATE OF ${fields.join(',')} ON ${table} WHEN (${when})
        AND (${fields.map(f=>'NEW.'+f+' IS NOT OLD.'+f).join(' OR ')})
        BEGIN ${insert}; END;
        ${existing?'':insert+' FROM '+table+' AS NEW WHERE '+when+';'}`);
    }
  });
}
function highWater(db){
  return db.prepare("SELECT seq FROM sqlite_sequence WHERE name='room_changes'").get()?.seq||0;
}
function verifyProgress(db,source,mark,high){
  const row=db.prepare('SELECT mark,sync_high FROM witness WHERE source=?').get(source);
  requireThat(row && row.mark===Number(mark) && row.sync_high<=high,
    'queue rollback detected; reconcile before dispatch');
}

export function storageStatus(db){
  const setting=k=>db.prepare('SELECT v FROM settings WHERE k=?').get(k)?.v;
  const source=setting('room-source'),holding=!!setting('room-frozen');
  if(!source)return {enrolled:false,holding};
  return {enrolled:true,source,holding,high:highWater(db),ack:Number(setting('ack-'+source)||0),
    changes:db.prepare('SELECT count(*) n FROM room_changes').get().n,
    unsettled:db.prepare("SELECT count(*) n FROM room_volumes WHERE status!='done'").get().n,
    ...db.prepare(`SELECT count(*) files,coalesce(sum(size-archived),0) bytes,min(published) oldest
      FROM room_assets WHERE published IS NOT NULL AND archived<size`).get()};
}

// Do not construct a Queue for status. Its constructor migrates schemas and chmods the file.
export function inspectStorage(path,guard){
  const db=openDatabase(path,'snapshot');
  try {
    db.exec('BEGIN');
    const state=storageStatus(db);
    if(!state.enrolled){
      // A pre-enrollment backup can reappear beside a live witness.
      requireThat(!(guard && existsSync(guard)) &&
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_changes'").get(),
        'storage state mismatch; reconcile before enrollment');
      return state;
    }
    requireThat(guard && existsSync(guard),'external ROOM_WITNESS required');
    const external=openDatabase(guard,'snapshot');
    try {
      const mark=db.prepare("SELECT v FROM settings WHERE k='room-mark'").get()?.v;
      verifyProgress(external,state.source,mark,state.high);
    } finally {external.close();}
    return state;
  } finally {db.close();}
}

export function witness(q,path) {
  const source=q.setting('room-source');
  requireThat(source && path && existsSync(path),'enroll offline or reconcile restored queue');
  const db=openDatabase(resolve(path),'witness');
  function check(){
    requireThat(q.setting('room-source')===source,'queue rollback detected; reconcile before dispatch');
    verifyProgress(db,source,q.setting('room-mark'),highWater(q.db));
  }
  try {q.tx(check);} catch(e){db.close();throw e;}
  return {
    source,db,check,
    // A separate, nonblocking SQLite lock per command also covers manual
    // invocations. No queue or witness write transaction spans network I/O.
    async single(command,work){
      const lock=openDatabase(resolve(path)+'.'+command+'.lock','lock');
      try{
        try{lock.exec('BEGIN IMMEDIATE');}
        catch(e){if(e.errcode===5)return 'busy';throw e;}
        return await work();
      }finally{lock.close();}
    },
    beforeSync(){
      check();
      db.prepare('UPDATE witness SET sync_high=max(sync_high,?) WHERE source=?').run(highWater(q.db),source);
    },
    beforeAction(){
      const mark=Number(q.setting('room-mark'));
      requireThat(db.prepare('UPDATE witness SET mark=mark+1 WHERE source=? AND mark=?').run(source,mark).changes===1,
        'queue rollback detected');
      q.set('room-mark',String(mark+1));
    },
    close:()=>db.close()
  };
}
// Explicit offline recovery only. A fresh generation never re-exports a stale
// baseline. Keep all old evidence, and retire every executable old step.
export function quarantine(q,path,expected,now=Date.now()) {
  requireThat(expected && expected===q.setting('room-source') && existsSync(path),'source mismatch');
  const g=openDatabase(path,'witness');
  const next=randomUUID();
  try {
    q.tx(()=>{
      q.db.exec(`CREATE TABLE IF NOT EXISTS room_quarantine AS SELECT * FROM jobs WHERE 0;
        INSERT INTO room_quarantine SELECT * FROM jobs WHERE state NOT IN ('cancelled','done');
        UPDATE jobs SET state='cancelled' WHERE state NOT IN ('cancelled','done');
        CREATE TABLE IF NOT EXISTS room_recovery_changes AS SELECT * FROM room_changes WHERE 0;
        INSERT INTO room_recovery_changes SELECT * FROM room_changes;
        DELETE FROM room_changes;
        DELETE FROM room_sources;`);
      q.set('room-source',next); q.set('room-mark','0');
      q.set('room-frozen','1');
      g.exec('BEGIN IMMEDIATE');
      try {
        requireThat(g.prepare('UPDATE witness SET source=?,mark=0,sync_high=0 WHERE source=?').run(next,expected).changes===1);
        g.prepare("INSERT OR IGNORE INTO hours VALUES(?, 'recovery')").run(Math.floor(now/3600000));
        g.exec('COMMIT');
      } catch(e){g.exec('ROLLBACK');throw e;}
    });
  } finally {g.close();}
  return next;
}
export function tombstone(q,kind,item) {
  requireThat(Object.hasOwn(feeds,kind));
  q.run('INSERT INTO room_changes(kind,item,payload) VALUES(?,?,NULL)',kind,item);
}
