#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDatabase} from '../src/persistence/database.mjs';
import {currentChatSchema} from '../src/persistence/chat-repository.mjs';
import {approvalColumns,assertQueueSchema,createQueueTables,limitTarget,occupiedSchema} from '../src/persistence/queue-schema.mjs';
import {inspectStorage,trackTable} from '../src/persistence/storage.mjs';
import {protectTable} from '../src/persistence/write-fence.mjs';
import {accessPolicy} from '../src/domain/access.mjs';
import {maintenanceEnv} from '../src/env.mjs';
import {requireThat} from '../src/utils.mjs';

const has=(db,name)=>!!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
const columns=(db,table)=>new Set(db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name));
const count=(db,table)=>has(db,table)?db.prepare('SELECT count(*) n FROM '+table).get().n:0;
const keys=Object.keys(approvalColumns);

// Include rowid, which is the receipt pagination tie breaker. Missing optional
// columns have the same null representation before and after ALTER TABLE.
function fingerprint(db,table,projection='*'){
  const hash=createHash('sha256');
  let count=0;
  if(has(db,table)){
    const query=db.prepare('SELECT rowid,'+projection+' FROM '+table+' ORDER BY rowid');
    query.setReturnArrays(true);
    for(const row of query.iterate()){
      hash.update(JSON.stringify(row)+'\n');
      count++;
    }
  }
  return {count,sha256:hash.digest('hex')};
}
function inventory(db){
  const approval=columns(db,'approval_log');
  const jobs=fingerprint(db,'jobs');
  const approvals=fingerprint(db,'approval_log',keys.map(name=>approval.has(name)?name:'NULL').join(','));
  const access=fingerprint(db,'job_access');
  const states=Object.fromEntries(db.prepare('SELECT state,count(*) n FROM jobs GROUP BY state ORDER BY state').all().map(r=>[r.state,r.n]));
  const missingLimits=has(db,'job_limits')?db.prepare(
    'SELECT count(*) n FROM jobs j WHERE NOT EXISTS (SELECT 1 FROM job_limits l WHERE l.id=j.id)').get().n:jobs.count;
  const guards=db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'room_guard_*'").get().n;
  const chatCurrent=currentChatSchema(db);
  let queueCurrent=true;
  try{assertQueueSchema(db);}catch{queueCurrent=false;}
  return {current:queueCurrent && chatCurrent,queueCurrent,chatCurrent,jobs,states,approvals,access,
    limits:count(db,'job_limits'),missingLimits,
    relayJobs:count(db,'relay_jobs'),guards,writeScope:count(db,'room_write_scope'),changes:count(db,'room_changes')};
}

function convert(db,setting){
  const approval=columns(db,'approval_log');
  if(approval.size){
    requireThat(keys.slice(0,8).every(k=>approval.has(k)) && [...approval].every(k=>keys.includes(k)),
      'unrecognized approval schema');
    for(const name of keys)if(!approval.has(name))
      db.exec('ALTER TABLE approval_log ADD COLUMN '+name+' '+approvalColumns[name]);
  }
  createQueueTables(db);
  const policy=accessPolicy({setting}).state();
  if(policy.mode==='full')requireThat(!db.prepare(
    "SELECT 1 FROM jobs j WHERE state NOT IN ('done','cancelled') AND created>? AND diagnostic=0 AND NOT EXISTS "+
    '(SELECT 1 FROM job_access WHERE job=j.id) AND NOT EXISTS (SELECT 1 FROM quick_jobs WHERE id=j.id) LIMIT 1'
  ).get(policy.since),'unfinished job has no recorded access snapshot; reconcile before migration');
  if(!columns(db,'job_limits').has('origin_target')){
    db.exec('ALTER TABLE job_limits ADD COLUMN '+limitTarget);
    // Only an existing immutable budget proves how many transfers occurred.
    // Expiry can advance the step counter without changing the target.
    db.exec("UPDATE job_limits AS l SET origin_target=CASE WHEN j.step=0 THEN j.target "+
      "WHEN l.handoffs-j.left_count BETWEEN 0 AND j.step THEN CASE WHEN (l.handoffs-j.left_count)%2=0 "+
      "THEN j.target WHEN j.target='server' THEN 'mac' ELSE 'server' END END FROM jobs AS j WHERE j.id=l.id");
  }
  // Cap each unrecorded budget at its actual remaining count. A closed task
  // stays closed, and no extension can restore a spent transfer.
  db.exec("INSERT INTO job_limits(id,handoffs,origin_target) SELECT id,left_count,CASE WHEN step=0 THEN target END "+
    "FROM jobs j WHERE NOT EXISTS (SELECT 1 FROM job_limits l WHERE l.id=j.id)");
  const old=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='occupied'").get();
  if(old?.sql!==occupiedSchema){
    if(old){
      requireThat(/^CREATE UNIQUE INDEX occupied ON jobs\(target(?:,diagnostic)?\) WHERE state='running'$/.test(old.sql),
        'unrecognized occupied index');
      db.exec('DROP INDEX occupied');
    }
    db.exec(occupiedSchema);
  }
  const feed=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='room_ins_approval_log'").get();
  if(feed && !feed.sql.includes('NEW.audit')){
    db.exec('DROP TRIGGER room_ins_approval_log; DROP TRIGGER IF EXISTS room_up_approval_log');
    trackTable(db,'approval_log',false);
  }
}

// Stop admission and take a verified snapshot first. Never instantiate Queue:
// it owns execution recovery and may sweep tasks or settle open approval waits.
export function migrateQueue(path,{check=false,witness=maintenanceEnv().witness}={}){
  const file=lstatSync(path);
  requireThat(file.isFile() && file.nlink===1,'regular SQLite file required');
  if(!check){
    const dir=lstatSync(dirname(resolve(path)));
    requireThat(dir.isDirectory() && !(dir.mode&0o077) && dir.uid===process.getuid() &&
      file.uid===process.getuid(),'private queue directory required');
  }
  const db=openDatabase(path,check?'snapshot':'queue');
  try{
    db.exec(check?'BEGIN':'BEGIN IMMEDIATE');
    requireThat(has(db,'jobs') && has(db,'settings'),'expected an existing Room queue');
    const setting=k=>db.prepare('SELECT v FROM settings WHERE k=?').get(k)?.v;
    const before=inventory(db);
    if(check)return before;
    requireThat(!setting('room-frozen') && !before.writeScope,'queue is not ready for offline conversion');
    if(setting('room-source'))inspectStorage(path,witness);
    const fenced=has(db,'room_guard_jobs_INSERT');
    if(fenced)db.exec('INSERT INTO room_write_scope VALUES(1)');
    convert(db,setting);
    if(fenced){
      protectTable(db,'job_limits');
      protectTable(db,'room_read_context');
      db.exec('DELETE FROM room_write_scope');
    }
    assertQueueSchema(db);
    const after=inventory(db);
    for(const key of ['jobs','approvals','access','relayJobs','changes','writeScope'])
      requireThat(JSON.stringify(before[key])===JSON.stringify(after[key]),'unexpected change in '+key);
    requireThat(after.guards>=before.guards && after.limits===before.limits+before.missingLimits &&
      db.prepare('PRAGMA quick_check').get().quick_check==='ok','queue integrity check failed');
    db.exec('COMMIT');
    return {before,after};
  }finally{
    if(db.isTransaction)db.exec('ROLLBACK');
    db.close();
  }
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  const [db,flag,...rest]=process.argv.slice(2);
  requireThat(db && (flag===undefined || flag==='--check') && !rest.length,
    'usage: node maintenance/migrate-queue.mjs <existing room.sqlite> [--check]');
  console.log(JSON.stringify(migrateQueue(db,{check:flag==='--check'})));
}
