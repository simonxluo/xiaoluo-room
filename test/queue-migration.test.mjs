import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Queue} from '../src/persistence/queue.mjs';
import {chatRepository} from '../src/persistence/chat-repository.mjs';
import {openDatabase} from '../src/persistence/database.mjs';
import {enroll,track} from '../src/persistence/storage.mjs';
import {migrateQueue} from '../maintenance/migrate-queue.mjs';

const id=n=>n.toString(16).padStart(32,'0');
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'room-conversion-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=join(dir,'queue.sqlite'),witness=join(dir,'witness.sqlite');
  return {db,witness,q:new Queue(db)};
}
const inspect=db=>migrateQueue(db,{check:true});

for(const first of ['queue','chat'])test('a partial offline conversion cannot start the scheduler ('+first+' first)',t=>{
  const {q,db}=fixture(t);
  assert.equal(inspect(db).current,true);
  q.db.exec('ALTER TABLE job_limits DROP COLUMN origin_target');
  q.protectWrites();
  q.db.exec('DROP TABLE room_chat; DROP TRIGGER replace_read_context; DROP TRIGGER reset_read_context; DROP TABLE room_read_context');
  q.close();
  const before=inspect(db);
  assert.equal(before.guards,24);
  assert.equal(before.queueCurrent,false);
  assert.equal(before.chatCurrent,false);
  assert.equal(before.current,false);
  const log=db+'.log',cli=fileURLToPath(new URL('../maintenance/import-chat.mjs',import.meta.url));
  const rows=Array.from({length:67},(_,i)=>({id:i+1,t:1000+i,who:['server-lead','server','mac'][i%3],text:'message '+i}));
  writeFileSync(log,rows.map(row=>JSON.stringify(row)).join('\n'));
  const chat=()=>{
    const result=spawnSync(process.execPath,[cli,db,log],{encoding:'utf8',env:{...process.env,ROOM_WITNESS:''}});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).inserted,rows.length);
  };
  if(first==='queue')assert.equal(migrateQueue(db).after.current,false);
  else chat();
  const partial=inspect(db);
  assert.equal(partial.queueCurrent,first==='queue');
  assert.equal(partial.chatCurrent,first==='chat');
  assert.equal(partial.current,false);
  assert.throws(()=>new Queue(db),first==='queue'?/import-chat\.mjs/:/migrate-queue\.mjs/);
  assert.deepEqual(inspect(db),partial);
  if(first==='queue')chat();
  else assert.equal(migrateQueue(db).after.current,true);
  const complete=inspect(db);
  assert.equal(complete.current,true);
  assert.equal(complete.guards,30);
  const next=new Queue(db);
  t.after(()=>next.close());
  const messages=chatRepository(next);
  assert.equal(messages.append('mac','after cutover','cutover-1').row.id,68);
  assert.equal(next.one('SELECT text FROM room_chat WHERE id=1').text,rows[0].text);
});

test('offline conversion of a 2.16.1 queue preserves every job and audit slot, fences and uncertain outcomes',t=>{
  const {q,db}=fixture(t);
  q.db.exec('ALTER TABLE job_limits DROP COLUMN origin_target');
  q.tx(()=>{
    for(let n=1;n<=95;n++){
      const step=n===95?0:2;
      q.run("INSERT INTO jobs(id,origin,target,goal,created,expires,updated,diagnostic,left_count,step,state,result,receipt) "+
        "VALUES(?,'digest','mac','private fixture',1,2,3,0,1,?,?,?,?)",
        id(n),step,n<=43?'cancelled':'done',n===1?'invalid-json':'{"text":"raw result"}',n===2?null:'private receipt');
      if(n<=78)q.run('INSERT INTO job_limits VALUES(?,2)',id(n));
    }
    for(let n=1;n<=1063;n++){
      q.run("INSERT INTO approval_log(key,job,step,started,opened,ended,outcome,finished,decision,audit) "+
        "VALUES(?,?,0,1,2,3,'unconfirmed',4,?,?)",id(n),id(n%95+1),n%2?'once':null,'{"hint":"unmodified audit"}');
    }
  });
  q.protectWrites();
  for(const table of ['room_chat','room_read_context'])for(const op of ['INSERT','UPDATE','DELETE'])
    q.db.exec('DROP TRIGGER room_guard_'+table+'_'+op);
  q.close();
  const before=inspect(db);
  assert.equal(before.current,false);
  assert.equal(before.missingLimits,17);
  assert.equal(before.guards,24);
  assert.equal(before.approvals.count,1063);
  assert.deepEqual(before.states,{cancelled:43,done:52});
  assert.throws(()=>new Queue(db),/offline queue conversion/);
  assert.deepEqual(inspect(db),before);
  const cli=fileURLToPath(new URL('../maintenance/migrate-queue.mjs',import.meta.url));
  const run=(...args)=>{
    const r=spawnSync(process.execPath,[cli,db,...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.doesNotMatch(r.stdout,/private fixture|raw result|private receipt|unmodified audit/);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(run('--check'),before);
  const migrated=run();
  assert.deepEqual(migrated.before,before);
  const after=run('--check');
  assert.deepEqual(after,migrated.after);
  assert.equal(after.current,true);
  for(const key of ['jobs','approvals','access','states','writeScope','changes'])assert.deepEqual(after[key],before[key]);
  assert.equal(after.missingLimits,0);
  assert.equal(after.limits,95);
  assert.deepEqual(run(),{before:after,after});
  const next=new Queue(db);
  t.after(()=>next.close());
  assert.equal(next.one('SELECT origin_target FROM job_limits WHERE id=?',id(1)).origin_target,'server');
  assert.equal(next.one('SELECT origin_target FROM job_limits WHERE id=?',id(79)).origin_target,null);
  assert.equal(next.one('SELECT origin_target FROM job_limits WHERE id=?',id(95)).origin_target,'mac');
  assert.equal(next.one('SELECT handoffs FROM job_limits WHERE id=?',id(79)).handoffs,1);
  assert.throws(()=>next.run('UPDATE job_limits SET handoffs=4'),/Room scheduler/);
  assert.throws(()=>next.tx(()=>next.run('UPDATE jobs SET left_count=4')),/limit/);
  assert.equal(next.one('SELECT count(*) n FROM room_write_scope').n,0);
});

test('a missing budget cannot replenish transfers, and a short audit schema acquires only null fields',t=>{
  const {q,db}=fixture(t);
  const j=q.create({id:id(1),target:'mac',goal:'fixture',handoffs:0});
  q.transition('mac',{id:j.id,step:0,op:'claim'});
  q.transition('mac',{id:j.id,step:0,op:'handoff',text:'no budget'});
  q.db.exec("DELETE FROM job_limits; DROP TABLE approval_log; CREATE TABLE approval_log "+
    "(key TEXT PRIMARY KEY,job TEXT NOT NULL,step INTEGER NOT NULL,started INTEGER NOT NULL,opened INTEGER NOT NULL,ended INTEGER,outcome TEXT,finished INTEGER)");
  q.run("INSERT INTO approval_log VALUES(?,?,0,1,2,3,'unconfirmed',4)",id(2),j.id);
  q.close();
  const {before,after}=migrateQueue(db);
  assert.deepEqual(before.approvals,after.approvals);
  const next=new Queue(db);
  t.after(()=>next.close());
  assert.equal(next.get(j.id).state,'paused');
  assert.equal(next.recent()[0].canExtend,false);
  assert.throws(()=>next.control(j.id,0,'extend'),/limit|resubmit/);
  const audit=next.one('SELECT * FROM approval_log');
  for(const k of ['deadline','target','decision','ended_by','decided_at','audit'])assert.equal(audit[k],null);
  assert.equal(next.one('SELECT handoffs FROM job_limits WHERE id=?',j.id).handoffs,0);
});

test('verified enrolled queue keeps its existing change feed and no approval is exported twice',t=>{
  const {q,db,witness}=fixture(t);
  q.create({id:id(1),target:'mac',goal:'fixture'});
  q.run("INSERT INTO approval_log(key,job,step,started,opened,ended) VALUES('a',?,0,1,2,3)",id(1));
  q.db.exec('ALTER TABLE job_limits DROP COLUMN origin_target');
  enroll(q,witness);
  track(q);
  q.db.exec('DROP TRIGGER room_ins_approval_log; DROP TRIGGER room_up_approval_log; '+
    "CREATE TRIGGER room_ins_approval_log AFTER INSERT ON approval_log BEGIN SELECT NEW.job; END");
  q.protectWrites();
  q.close();
  assert.throws(()=>migrateQueue(db,{witness:witness+'.absent'}),/WITNESS/);
  const {before,after}=migrateQueue(db,{witness});
  assert.equal(before.changes,after.changes);
  const next=new Queue(db);
  t.after(()=>next.close());
  assert.equal(next.one("SELECT count(*) n FROM room_changes WHERE kind='approval_log'").n,1);
  next.run("UPDATE approval_log SET audit='{}'");
  assert.equal(next.one("SELECT count(*) n FROM room_changes WHERE kind='approval_log'").n,2);
});

test('a trigger that changes a historical task aborts the whole conversion and leaves no write capability',t=>{
  const {q,db}=fixture(t);
  q.create({id:id(1),target:'server',goal:'demo'});
  q.db.exec("DELETE FROM job_limits; ALTER TABLE job_limits DROP COLUMN origin_target; "+
    "CREATE TRIGGER side_effect AFTER INSERT ON job_limits BEGIN UPDATE jobs SET progress='rewritten'; END");
  q.protectWrites();q.close();
  const before=inspect(db);
  assert.throws(()=>migrateQueue(db),/unexpected change in jobs/);
  assert.deepEqual(inspect(db),before);
  const raw=openDatabase(db,'snapshot');
  t.after(()=>raw.close());
  assert.ok(!raw.prepare('PRAGMA table_info(job_limits)').all().some(r=>r.name==='origin_target'));
  assert.equal(raw.prepare('SELECT count(*) n FROM room_write_scope').get().n,0);
});
