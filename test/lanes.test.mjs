import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue } from '../src/persistence/queue.mjs';

const id = n => n.toString(16).padStart(32,'0');
const job = (n,opts={}) => ({id:id(n),target:'mac',goal:'fixture',...opts});
const probe = n => job(n,{diagnostic:true,goal:'连接检查'});
const event = (n,op,opts={}) => ({id:id(n),step:0,op,...opts});
const claim = (n,lane) => event(n,'claim',{lane});
const finish = n => event(n,'finish',{text:'complete'});
const row = (q,n) => q.recent().find(j=>j.id===id(n));
function memory(t) {
  const clock = {now:1000};
  const q = new Queue(':memory:',()=>clock.now);
  t.after(()=>q.close());
  return {q,clock};
}
function file(t) {
  const dir = mkdtempSync(join(tmpdir(),'room-lanes-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  return join(dir,'queue.sqlite');
}

test('legacy index migrates without touching a live claim or losing owner and request history',t=>{
  const path=file(t), clock=()=>1000;
  let q=new Queue(path,clock);
  q.create(job(1)); q.transition('mac',claim(1));
  q.create(probe(2));
  q.set('principal','fixture');
  q.db.exec(`DROP TRIGGER protect_outcomes; DROP TRIGGER protect_budget; DROP TABLE job_limits;
    DROP TABLE worker_contact; DROP TABLE step_reports; DROP INDEX occupied;
    CREATE UNIQUE INDEX occupied ON jobs(target) WHERE state='running'`);
  const before=q.get(id(1));
  q.close();

  q=new Queue(path,clock);
  assert.deepEqual(q.create(job(1)),before);
  assert.equal(q.setting('principal'),'fixture');
  assert.equal(q.offer('mac'),null);
  q.transition('mac',claim(2,'diagnostic'));
  assert.equal(q.heartbeat(id(1),0),true);
  q.submit('mac',finish(1));
  q.close();
  q=new Queue(path,clock);
  t.after(()=>q.close());
  q.recover();
  assert.equal(row(q,1).heartbeatAt,1000);
  assert.equal(q.submit('mac',finish(1)),'ready');
  assert.equal(q.get(id(2)).state,'running');
  // A rolled-back host uses exactly this statement and rechecks the running rows itself.
  q.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS occupied ON jobs(target) WHERE state='running'");
  assert.deepEqual(q.db.prepare('PRAGMA index_info(occupied)').all().map(c=>c.name),['target','diagnostic']);
});

test('a conflicting old database aborts the whole migration without discarding jobs',t=>{
  const path=file(t), q=new Queue(path);
  q.create(job(1)); q.create(job(2));
  q.db.exec(`DROP TRIGGER protect_outcomes; DROP TRIGGER protect_budget; DROP TABLE job_limits;
    DROP TABLE worker_contact; DROP TABLE step_reports; DROP INDEX occupied;
    UPDATE jobs SET state='running'`);
  q.close();
  assert.throws(()=>new Queue(path),/UNIQUE/);
  const db=new DatabaseSync(path,{readOnly:true});
  t.after(()=>db.close());
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE state='running'").get().n,2);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('worker_contact','step_reports')").get().n,0);
});

test('only explicit diagnostics pass an occupied work lane and never turn into work',t=>{
  const {q,clock}=memory(t);
  q.create(job(1)); q.create(job(2,{minutes:60})); q.create(probe(3));
  assert.throws(()=>q.offer('mac','invalid'));
  assert.equal(q.offer('mac','work').id,id(1));
  assert.throws(()=>q.transition('mac',claim(1,'diagnostic')));
  q.transition('mac',claim(1));
  assert.equal(q.offer('mac'),null);
  assert.equal(q.offer('mac','work'),null);
  assert.equal(q.offer('mac','diagnostic').id,id(3));
  assert.throws(()=>q.transition('mac',claim(3)));
  assert.throws(()=>q.transition('mac',claim(2,'diagnostic')));
  assert.throws(()=>q.transition('mac',claim(2,'work')));
  q.transition('mac',claim(3,'diagnostic'));
  assert.throws(()=>q.create(probe(4)),/diagnostic pending/);
  assert.throws(()=>q.submit('mac',event(3,'handoff',{text:'task'})));
  assert.throws(()=>q.submit('mac',{...finish(3),artifact:{}}));
  assert.equal(q.submit('mac',finish(3)),'done');
  assert.equal(q.reserveDelivery(),undefined);
  assert.equal(q.get(id(1)).state,'running');

  clock.now+=601000; q.sweep();
  q.create(probe(4));
  assert.equal(q.offer('mac'),null);
  assert.equal(q.offer('mac','work'),null);
  assert.equal(q.offer('mac','diagnostic').id,id(4));
  assert.equal(q.transition('mac',claim(4,'diagnostic')),'running');
  q.control(id(1),0,'cancel');
  assert.equal(q.offer('mac').id,id(2));
  q.transition('mac',claim(2,'work'));
  clock.now+=601000; q.sweep();
  assert.equal(q.get(id(4)).state,'cancelled');
  assert.equal(q.get(id(2)).state,'running');
});

test('heartbeats do not advance progress, transfer across steps or extend deadlines',t=>{
  const {q,clock}=memory(t);
  q.create(job(1));
  assert.equal(q.heartbeat(id(1),0),false);
  q.transition('mac',claim(1));
  q.transition('mac',event(1,'progress',{text:'working'}));
  const before=q.get(id(1));
  clock.now+=30000;
  assert.equal(q.heartbeat(id(1),1),false);
  assert.equal(row(q,1).heartbeatAt,null);
  assert.equal(q.heartbeat(id(1),0),true);
  assert.deepEqual(q.get(id(1)),before);
  assert.equal(row(q,1).heartbeatAt,clock.now);
  q.submit('mac',event(1,'handoff',{text:'next'}));
  q.transition('server',{...claim(1),step:1});
  assert.equal(row(q,1).heartbeatAt,null);
  assert.equal(q.heartbeat(id(1),0),false);
  assert.equal(q.heartbeat(id(1),1),false);
  q.create(job(2)); q.transition('mac',claim(2));
  clock.now=q.get(id(2)).expires;
  assert.equal(q.heartbeat(id(2),0),false);
  q.control(id(2),0,'cancel');
  assert.equal(q.heartbeat(id(2),0),false);
});

test('lost acknowledgements never repeat a handoff or start another delivery',t=>{
  const {q}=memory(t);
  q.create(job(1)); q.transition('mac',claim(1));
  assert.throws(()=>q.submit('mac',claim(1)));
  const report=event(1,'handoff',{text:'next'});
  assert.equal(q.submit('mac',report),'queued');
  assert.equal(row(q,1).outcomeNote,null);
  assert.equal('note' in row(q,1),false);
  q.transition('server',{...claim(1),step:1});
  const before=q.get(id(1));
  assert.equal(q.submit('mac',report),'running');
  assert.throws(()=>q.submit('mac',{...report,text:'changed'}),/conflict/);
  assert.throws(()=>q.submit('server',report));
  assert.deepEqual(q.get(id(1)),before);
  const result={...finish(1),step:1};
  assert.equal(q.submit('server',result),'ready');
  assert.equal(q.reserveDelivery().id,id(1));
  assert.equal(q.submit('server',result),'sending');
  q.settle(id(1),'receipt');
  assert.equal(q.submit('server',result),'done');
  assert.equal(q.get(id(1)).receipt,'receipt');
  assert.equal(q.reserveDelivery(),undefined);
});

test('unknown delivery stays quarantined but does not block another execution',t=>{
  const {q}=memory(t);
  for(const n of [1,2]) {
    q.create(job(n)); q.transition('mac',claim(n));
    q.submit('mac',finish(n));
    assert.equal(q.reserveDelivery().id,id(n));
    if(n===1) q.settle(id(n),null);
    else q.recover();
    assert.equal(row(q,n).deliveryUnknown,true);
    assert.equal(q.submit('mac',finish(n)),'unknown');
    assert.equal(q.reserveDelivery(),undefined);
    assert.throws(()=>q.control(id(n),0,'extend'));
    assert.throws(()=>q.settle(id(n),'stale receipt'));
  }
  q.create(job(3)); q.transition('mac',claim(3));
  const report=event(3,'uncertain');
  assert.equal(q.submit('mac',report),'unknown');
  assert.equal(q.submit('mac',report),'unknown');
  assert.equal(row(q,3).deliveryUnknown,false);
  q.create(job(4));
  assert.equal(q.offer('mac','work'),null);
});

test('late reports keep only evidence and never complete, reroute, redeliver or unlock a job',t=>{
  const {q,clock}=memory(t);
  for(const n of [1,2]) {
    q.create(job(n)); q.transition('mac',claim(n)); q.heartbeat(id(n),0);
    clock.now=q.get(id(n)).expires;
    if(n===2) q.sweep();
    const report=n===1 ? finish(n) : event(n,'handoff',{text:'old note'});
    assert.throws(()=>q.submit('mac',{...report,text:'password=fixture'}));
    assert.equal(row(q,n).lateEvidenceAt,null);
    assert.throws(()=>q.transition('mac',report));
    assert.equal(q.submit('mac',report),'unknown');
    const first=clock.now;
    clock.now+=1000;
    assert.equal(q.submit('mac',report),'unknown');
    assert.equal(row(q,n).lateEvidenceAt,first);
    assert.equal(row(q,n).deliveryUnknown,false);
    assert.equal(q.get(id(n)).result,null);
    assert.equal(q.get(id(n)).note,'');
    assert.equal(q.offer('server'),null);
    assert.equal(q.reserveDelivery(),undefined);
    q.create(job(n+10));
    assert.equal(q.offer('mac','work'),null);
    q.control(id(n),0,'cancel');
    assert.throws(()=>q.submit('mac',report));
    assert.equal(q.offer('mac','work').id,id(n+10));
    q.control(id(n+10),0,'cancel');
  }
  clock.now+=8*86400000; q.sweep();
  assert.equal(q.one('SELECT count(*) n FROM worker_contact').n,0);
  assert.equal(q.one('SELECT count(*) n FROM step_reports').n,0);
  assert.equal(q.create(job(1)).state,'archived');
});

test('expired history does not consume active capacity and extending cannot overbook it',t=>{
  const {q,clock}=memory(t);
  for(let n=1;n<=12;n++) { q.create(job(n)); clock.now+=11000; }
  clock.now+=601000; q.sweep();
  assert.equal(q.one("SELECT count(*) n FROM jobs WHERE state='expired'").n,12);
  for(let n=13;n<=24;n++) { q.create(job(n,{target:'server'})); clock.now+=11000; }
  assert.throws(()=>q.create(job(25)),/queue full/);
  assert.throws(()=>q.control(id(1),0,'extend'),/queue full/);
  q.create(probe(26));
  assert.equal(q.offer('mac','diagnostic').id,id(26));
  assert.ok(row(q,26));
  q.transition('mac',claim(26,'diagnostic')); q.submit('mac',finish(26));
  assert.equal(row(q,26).state,'done');
  q.control(id(13),0,'cancel');
  q.control(id(1),0,'extend');
  assert.equal(q.offer('mac','work').step,1);
  assert.throws(()=>q.submit('mac',finish(1)));
});

test('interventions pause only the reported job and cannot be resumed as handoffs',t=>{
  const {q}=memory(t);
  for (const [i,op] of ['needs_input','needs_approval','failed'].entries()) {
    const n=i+1;
    q.create(job(n)); q.transition('mac',claim(n));
    const report=event(n,op,{text:'details'});
    assert.throws(()=>q.transition('mac',report));
    assert.throws(()=>q.submit('mac',{...report,artifact:{}}));
    assert.throws(()=>q.submit('mac',{...report,text:'password=fixture'}));
    assert.equal(q.submit('mac',report),'paused');
    assert.equal(q.submit('mac',report),'paused');
    assert.equal(q.get(id(n)).note,report.text);
    assert.equal(row(q,n).outcome,op);
    assert.equal(row(q,n).outcomeNote,report.text);
    assert.equal(row(q,n).canExtend,false);
    assert.ok(row(q,n).progress);
    assert.equal(q.offer('server'),null);
    assert.equal(q.reserveDelivery(),undefined);
    assert.throws(()=>q.control(id(n),0,'extend'),/close and resubmit/);
    // A pre-upgrade host still considers all paused tasks eligible for extension.
    assert.throws(()=>q.run("UPDATE jobs SET state='queued',target='server' WHERE id=?",id(n)),/close and resubmit/);
  }
  q.control(id(1),0,'cancel');
  assert.throws(()=>q.submit('mac',event(1,'needs_input',{text:'details'})));
  q.create(probe(4)); q.transition('mac',claim(4));
  assert.throws(()=>q.submit('mac',event(4,'failed',{text:'details'})));
  assert.throws(()=>q.submit('mac',event(4,'constructor',{text:'details'})));
});

test('bounded grants survive retries and renewal without enabling another round trip',t=>{
  const {q,clock}=memory(t);
  for (const handoffs of [-1,1.5,5]) assert.throws(()=>q.create(job(1,{handoffs})));
  q.create(job(1,{handoffs:1}));
  assert.equal(q.create(job(1)).left_count,1);
  clock.now+=601000; q.sweep();
  assert.equal(row(q,1).canExtend,true);
  q.control(id(1),0,'extend');
  assert.equal(q.offer('mac').left_count,1);
  q.transition('mac',{...claim(1),step:1});
  assert.equal(q.submit('mac',event(1,'handoff',{step:1,text:'next'})),'queued');
  assert.equal(q.offer('server').left_count,0);
  clock.now+=601000;
  q.control(id(1),2,'extend');
  assert.equal(q.offer('server').left_count,0);
  q.transition('server',{...claim(1),step:3});
  assert.equal(q.submit('server',event(1,'handoff',{step:3,text:'back'})),'paused');
  assert.equal(row(q,1).canExtend,false);
  assert.throws(()=>q.control(id(1),3,'extend'),/limit/);
  assert.throws(()=>q.run("UPDATE jobs SET state='queued',left_count=4 WHERE id=?",id(1)),/limit/);
  assert.equal(q.offer('mac'),null);
  q.control(id(1),3,'cancel');
  q.create(job(2));
  assert.equal(q.create(job(2,{handoffs:1})).left_count,4);
  q.create(job(3,{handoffs:0}));
  assert.equal(q.get(id(3)).left_count,0);
});

test('direct requests respect the execution fence at the deadline, before maintenance',t=>{
  const {q,clock}=memory(t);
  const direct=n=>q.create(job(n),{rejectUnresolved:true});
  direct(1);q.transition('mac',claim(1));
  direct(2);
  q.create(job(3,{minutes:60}));
  assert.deepEqual(q.dispatch('mac','offline'),{status:'running',blockerId:id(1),queued:2});
  clock.now=q.get(id(1)).expires;
  assert.deepEqual(q.dispatch('mac','offline'),{status:'review',blockerId:id(1),queued:1});
  assert.throws(()=>direct(4),{code:'EXECUTION_UNRESOLVED'});
  assert.equal(q.get(id(4)),undefined);
  assert.equal(q.get(id(1)).state,'unknown');
  assert.throws(()=>q.control(id(2),0,'extend'),{code:'EXECUTION_UNRESOLVED'});
  assert.equal(q.get(id(2)).state,'expired');
  assert.equal(q.offer('mac','work'),null);
  q.control(id(1),0,'cancel');
  assert.equal(direct(4).state,'archived');
  assert.equal(q.get(id(4)),undefined);
  assert.equal(q.offer('mac','work').id,id(3));
  assert.deepEqual(q.dispatch('mac','legacy'),{status:'legacy',blockerId:null,queued:1});
});

test('delivery uncertainty and active diagnostics do not gate a fresh direct request',t=>{
  const {q}=memory(t);
  q.create(job(1));q.transition('mac',claim(1));q.submit('mac',finish(1));
  q.reserveDelivery();q.settle(id(1),null);
  q.create(probe(2));q.transition('mac',claim(2,'diagnostic'));
  assert.deepEqual(q.dispatch('mac','ready'),{status:'ready',blockerId:null,queued:0});
  assert.equal(q.create(job(3),{rejectUnresolved:true}).state,'queued');
  assert.equal(q.offer('mac','work').id,id(3));
  assert.equal(q.reserveDelivery(),undefined);
});

test('newer failed probe and previous self-check survive a full active window',t=>{
  const {q,clock}=memory(t);
  const options=q.options();q.options=()=>({...options,taskHistory:1});
  q.create(probe(1));q.transition('mac',claim(1,'diagnostic'));
  q.submit('mac',finish(1));clock.now++;
  q.create(probe(2));clock.now+=610000;q.sweep();
  q.create(job(3));const jobs=q.recent().filter(j=>j.diagnostic);
  assert.deepEqual(jobs.map(x=>x.state),['cancelled','done']);
});
