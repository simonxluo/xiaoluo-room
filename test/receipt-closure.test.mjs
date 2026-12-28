import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';

const token=()=>randomUUID().replaceAll('-','');
const opts={ready:()=>true};
function fixture(t,full=false) {
  let now=1800000000000;
  const q=new Queue(':memory:',()=>now);
  const job=q.create({id:token(),target:'mac',goal:'test'});
  const {id,step}=job;
  q.transition('mac',{op:'claim',id,step});
  const hub=approvalHub(q,opts);
  t.after(()=>{hub.close();q.close()});
  const {exchange}=hub.start(job,undefined,0,true,full?{mode:'full',device:'mac',since:1}:null);
  const open=(hidden=false)=>exchange({kind:'open',key:token(),deadline:now+30000,
    tool:hidden?null:'job_list',args:hidden?null:'{}'});
  const decide=({key},choice)=>hub.decide({id:token(),op:'decide',check:true,step,value:{job:id,key,choice}});
  const end=({key},outcome)=>exchange({kind:'end',key,outcome});
  const cancel=()=>q.control(id,step,'cancel');
  const advance=ms=>{now+=ms};
  function snapshot(service=hub) {
    const {approvalHistory:[first]}=service.history();
    const jobs=q.recent();
    assert.deepEqual(service.state(jobs),[]);
    const {waitMs,activeMs,...timing}=jobs[0].approvalTiming;
    const {job,step,target,opened,ended,deadline,reminder,...history}=first;
    assert.deepEqual(timing,history);
    return first;
  }
  return {id,q,hub,exchange,open,decide,end,cancel,advance,snapshot};
}

test('cancel before any choice closes even a hidden callback and keeps the raw audit record',t=>{
  const {q,hub,open,cancel,advance,snapshot}=fixture(t);
  const r=open(true);
  advance(10);cancel();advance(2500);
  const result=snapshot();
  assert.equal(result.closure,'cancelled-before-decision');
  assert.equal(result.decision,null);
  assert.equal(result.outcome,'unconfirmed');
  assert.ok(!JSON.stringify(result).includes(r.key));
  hub.close();
  const before=q.one('SELECT * FROM approval_log');
  const restored=approvalHub(q,opts);
  assert.deepEqual(snapshot(restored),result);
  assert.deepEqual(q.one('SELECT * FROM approval_log'),before);
  restored.close();
});

test('an explicit choice is recorded before any poll and cannot be reclassified on cancellation or restart',t=>{
  for (const [choice,decision] of [['allowed-once','once'],['rejected','reject'],['allow-step','step'],['full','full']]) {
    for (const crash of [false,true]) {
      const {q,hub,open,decide,cancel,snapshot}=fixture(t,choice==='full');
      const row=open();
      if (choice!=='full') decide(row,choice);
      const stored=q.one('SELECT decision,ended FROM approval_log');
      assert.equal(stored.decision,decision);
      assert.equal(stored.ended,null);
      cancel();
      // Without a graceful stop, the recovering hub has no in-memory choices.
      const service=crash?approvalHub(q,opts):hub;
      const result=snapshot(service);
      assert.equal(result.decision,decision);
      assert.equal(result.outcome,'unconfirmed');
      assert.equal(result.closure,undefined);
      assert.deepEqual(service.history().taskGrants,[]);
      service.close();
    }
  }
});

test('legacy single choices were not recorded, and cancellation must match step, device and time',t=>{
  for(const [patch,expected] of [
    ['','cancelled-legacy'],[", target='server'"],[', step=1'],[', ended=ended-100'],
    [", decision='step'"],[', conflict_at=ended'],[', deadline=ended']
  ]) {
    const {q,hub,open,cancel,advance}=fixture(t);
    open();advance(100);cancel();advance(10);hub.sweep();
    q.run('UPDATE approval_log SET ended_by=NULL'+patch);
    const before=q.one('SELECT * FROM approval_log');
    const [r]=hub.history().approvalHistory;
    assert.equal(r.closure,expected,patch);
    assert.deepEqual(q.one('SELECT * FROM approval_log'),before);
  }
});

test('a restart, actual device report or conflicting reports are not task cancellation',t=>{
  for(const kind of ['restart','device','conflict','opposite']) {
    const {q,hub,open,decide,end,cancel,snapshot}=fixture(t);
    const row=open();
    if(kind==='opposite') decide(row,'rejected');
    if(kind!=='restart') end(row,kind==='device'?'unconfirmed':'allowed-once');
    if(kind==='conflict') end(row,'rejected');
    cancel();
    const service=kind==='restart'?approvalHub(q,opts):hub;
    const result=snapshot(service);
    assert.equal(result.closure,undefined);
    if(kind==='conflict'){
      assert.ok(result.conflictAt);
      assert.equal(result.firstOutcome,'allowed-once');
      assert.equal(result.secondOutcome,'rejected');
    }
    if(kind==='opposite'){
      assert.equal(result.decision,'reject');
      assert.equal(result.outcome,'allowed-once');
    } else assert.equal(result.outcome,'unconfirmed');
    service.close();
  }
});

test('an expired callback cannot deliver a stale decision after the receipt grace period',t=>{
  const {open,decide,advance,exchange,snapshot,cancel}=fixture(t);
  const row=open();
  decide(row,'allowed-once');
  advance(45000);
  assert.deepEqual(exchange({kind:'poll',key:row.key}),{key:row.key,closed:true});
  cancel();
  const result=snapshot();
  assert.equal(result.decision,'once');
  assert.equal(result.expired,true);
  assert.equal(result.closure,undefined);
});

test('an audit write failure cannot release a positive answer',t=>{
  const {q,open,decide,exchange}=fixture(t);
  const row=open();
  q.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF decision ON approval_log BEGIN SELECT RAISE(ABORT, 'offline'); END");
  assert.throws(()=>decide(row,'allowed-once'),/offline/);
  assert.equal(exchange({kind:'poll',key:row.key}).choice,null);
});

test('a native answer before polling a preselected grant is not attributed to automatic approval',t=>{
  const {q,hub,open,decide,end,exchange,advance}=fixture(t);
  const first=open();
  decide(first,'allow-step');
  exchange({kind:'poll',key:first.key});
  const parallel=open();
  end(first,'allowed-once');
  assert.equal(hub.state()[0].decision,'auto');
  advance(10);
  end(parallel,'allowed-once');
  assert.equal(hub.history().approvalHistory[0].decision,null);
  assert.equal(hub.history().taskGrants[0].confirmed,0);
  const next=open();
  assert.equal(next.choice,'allowed-once');
  assert.equal(q.one('SELECT decision FROM approval_log WHERE key=?',next.key).decision,'auto');
  assert.equal(exchange({kind:'poll',key:next.key}).choice,'allowed-once');
});
