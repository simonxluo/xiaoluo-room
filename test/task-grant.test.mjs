import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';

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
    const {lease,exchange}=hub.start(job,undefined,0,true);
    const send=request=>target==='mac'?hub.device({protocol:3,op:'approval',lease,id,step,request}):exchange(request);
    const open=(tool='write',args='{"file_path":"example.md","content":"draft"}',ttl=60000,
        editRoot=target==='mac' && tool==='write'?'/work':null)=>
      send({kind:'open',key:token(),tool,args,deadline:now+ttl,...(editRoot?{editRoot}:{})});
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
  for(let i=0;i<6;i++){
    const r=m.open('edit',JSON.stringify({file_path:'example.md',old_string:'old',new_string:'new'}),60000,'/work');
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

test('one-shot remains one-shot and refusing a hidden request preserves the edit grant',t=>{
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
  assert.deepEqual(hub.history().taskGrants,[grant]);
  assert.equal(m.poll(hidden).choice,'rejected');
  m.end(hidden,'rejected');
  assert.deepEqual(hub.history().taskGrants,[grant]);
  assert.equal(m.open().choice,'allowed-once');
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

test('task grant never applies to native asks, other roots, shell, deletion, external tools or process control',t=>{
  const {start}=fixture(t),m=start();
  m.grant();
  for(const tool of ['read','edit','apply_patch','job_kill','bash','plugin_manager','external.extension']){
    const req=m.open(tool,'{}');
    assert.equal(req.choice,null);
    assert.throws(()=>m.decide(req));
    m.decide(req,'allowed-once');m.end(req);
  }
  assert.equal(m.open('write',undefined,60000,'/elsewhere').choice,null);
  assert.equal(m.open('write',undefined,60000,null).choice,null);
  assert.throws(()=>m.open('bash','{}',60000,'/work'));
  assert.throws(()=>m.open('write','{"file_path":"../outside.md","content":"x"}'));
  assert.throws(()=>m.open('write','{"file_path":"safe.md","content":"x","sandbox_permissions":"danger-full-access"}'));
  const s=start('server'),r=s.open();
  assert.throws(()=>s.decide(r));
});

test('80 approvals per step, one owner confirmation, still eight concurrent, still bounded displayed history',t=>{
  const {start,hub}=fixture(t),m=start();
  m.grant();
  for(let i=1;i<80;i++){
    const r=m.open();
    assert.equal(r.choice,'allowed-once');m.end(r);
  }
  assert.equal(hub.history().taskGrants[0].confirmed,79);
  assert.equal(hub.history().approvalHistory.length,24);
  for(let i=0;i<8;i++)m.open('bash','{}');
  assert.throws(()=>m.open('bash','{}'));
});

test('hub independently limits workspace grants to eligible paths and fields',t=>{
  const {start}=fixture(t),m=start();
  for(const file_path of ['../other.md','.ssh/key.txt','AGENTS.md','nested/credentials.txt','/other/out.md','a.json'])
    assert.throws(()=>m.open('write',JSON.stringify({file_path,content:'x'})));
  assert.throws(()=>m.open('write',JSON.stringify({file_path:'file.md',content:'x',sandbox_permissions:'unexpected'})));
});
