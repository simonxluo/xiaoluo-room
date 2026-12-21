import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Queue} from '../src/queue.mjs';
import {approvalHub} from '../src/approval-hub.mjs';

const token=()=>randomUUID().replaceAll('-','');
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t) {
  let now=Date.now();
  const q=new Queue(':memory:',()=>now),sent=[];
  const hub=approvalHub(q,{ready:()=>true,notify:async msg=>{sent.push(msg.job);return 'ack'}});
  t.after(()=>{hub.close();q.close()});
  function start(target='mac',prior){
    const job=prior||q.create({id:token(),target,goal:'install demo'});
    const {id,step}=job;
    q.transition(target,{id,step,op:'claim'});
    const {lease,exchange}=hub.start(job);
    const send=request=>target==='mac'?hub.device({protocol:3,op:'approval',lease,id,step,request}):exchange(request);
    const open=(tool='read',args='{"path":"example.md"}',ttl=60000)=>send({kind:'open',key:token(),tool,args,deadline:now+ttl});
    const decide=(r,choice='allow-task')=>hub.decide({op:'decide',id:randomUUID(),check:true,step,value:{job:id,key:r.key,choice}});
    const poll=r=>send({kind:'poll',key:r.key});
    const end=(r,outcome='allowed-once')=>send({kind:'end',key:r.key,outcome});
    function grant(){
      const a=open();
      assert.equal(a.choice,null);
      decide(a);assert.equal(poll(a).choice,'allowed-once');end(a);
      return hub.history().taskGrants.find(x=>x.job===id);
    }
    return {id,step,open,decide,poll,end,grant};
  }
  return {q,hub,sent,start,advance:ms=>{now+=ms}};
}

test('task grant activates on native receipt, covers concurrent and later tools and suppresses follow-up reminders',async t=>{
  const {start,hub,sent,q}=fixture(t);
  const m=start(),s=start('server');
  const a=m.open();
  await tick();
  assert.equal(hub.state()[0].taskGoal,'install demo');
  m.decide(a);
  const parallel=m.open('write');
  assert.equal(parallel.choice,null);
  assert.equal(hub.history().taskGrants[0].active,false);
  assert.throws(()=>m.decide(parallel));
  assert.equal(m.poll(a).choice,'allowed-once');
  assert.equal(m.poll(parallel).choice,null);
  m.end(a);
  assert.equal(m.poll(parallel).choice,'allowed-once');
  m.end(parallel);
  for(const name of ['read','write','edit','apply_patch','bash','job_kill']){
    const r=m.open(name);
    assert.equal(r.choice,'allowed-once');
    assert.equal(m.poll(r).choice,'allowed-once');
    m.end(r);assert.equal(m.poll(r).closed,true);
  }
  const grant=hub.history().taskGrants[0];
  assert.equal(grant.confirmed,7);
  assert.equal(grant.active,true);
  assert.equal(s.open().choice,null);
  await tick();assert.deepEqual(sent,[m.id,s.id]);
  assert.throws(()=>s.decide(grant,'revoke-task'));
  const pending=m.open();
  m.decide(grant,'revoke-task');
  assert.throws(()=>m.decide(grant,'revoke-task'));
  assert.equal(m.poll(pending).choice,'rejected');
  m.end(pending,'rejected');
  assert.equal(m.open().choice,null);
  assert.deepEqual(hub.history().taskGrants,[]);
  const meta=hub.history().approvalHistory;
  assert.equal(meta.filter(r=>r.decision==='task').length,1);
  assert.equal(meta.filter(r=>r.decision==='auto'&&r.outcome==='allowed-once').length,7);
  assert.ok(!JSON.stringify(q.db.prepare('select * from approval_log').all()).includes(grant.key));
  assert.doesNotMatch(JSON.stringify(meta),/example.md|install demo/);
});

test('one-shot remains one-shot, hidden arguments never get approved and a refusal ends the grant',t=>{
  const {start,hub}=fixture(t),m=start();
  const a=m.open();
  m.decide(a,'allowed-once');m.poll(a);m.end(a);
  const grant=m.grant();
  assert.ok(grant.active);
  const hidden=m.open(null,null);
  assert.equal(hidden.choice,null);
  assert.throws(()=>m.decide(hidden,'allowed-once'));
  assert.throws(()=>m.decide(hidden));
  assert.throws(()=>m.open('write','{"file":".env"}'));
  m.decide(hidden,'rejected');
  assert.deepEqual(hub.history().taskGrants,[]);
  m.end(hidden,'rejected');
  assert.equal(m.open().choice,null);
});

test('missing or adverse receipt, expiry and withdrawal cannot activate a grant',t=>{
  const {start,hub,advance}=fixture(t),m=start();
  for(const failure of ['no-poll','rejected','cancelled','unavailable','unconfirmed','expiry','withdraw']){
    const a=m.open();assert.equal(a.choice,null);m.decide(a);
    if(failure!=='no-poll')m.poll(a);
    if(failure==='withdraw')m.decide(hub.history().taskGrants[0],'revoke-task');
    if(failure==='expiry')advance(61000);
    m.end(a,['no-poll','expiry','withdraw'].includes(failure)?'allowed-once':failure);
    assert.deepEqual(hub.history().taskGrants,[]);
  }
  const stale=m.open();advance(15000);assert.throws(()=>m.decide(stale));
});

test('handoff, cancellation, the next task and restart isolate grants',t=>{
  const {start,q,hub}=fixture(t);
  const m=start(),grant=m.grant();
  q.transition('mac',{id:m.id,step:0,op:'handoff',text:'continue elsewhere'});
  hub.sweep();
  assert.deepEqual(hub.history().taskGrants,[]);
  const s=start('server',q.get(m.id));
  assert.equal(s.open().choice,null);
  assert.throws(()=>m.decide(grant,'revoke-task'));
  const next=start();next.grant();
  q.control(next.id,0,'cancel');hub.sweep();
  assert.deepEqual(hub.history().taskGrants,[]);
  const other=start();other.grant();
  hub.close();
  const restored=approvalHub(q,{ready:()=>true});
  assert.deepEqual(restored.history().taskGrants,[]);
  restored.close();
});
