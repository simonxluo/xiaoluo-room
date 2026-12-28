import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {approvalsFor} from '../src/execution/approval-client.mjs';

const token=()=>randomUUID().replaceAll('-','');
function fixture(t){
  const q=new Queue(':memory:'),id=token(),sent=[];
  const j=q.create({id,target:'mac',goal:'test'});
  q.transition('mac',{id,step:0,op:'claim'});
  const hub=approvalHub(q,{ready:()=>true,notify:async a=>{sent.push(a);return 'ack'}});
  const {lease}=hub.start(j);
  const exchange=request=>hub.device({id,step:0,protocol:3,op:'approval',lease,request});
  const decide=(key,choice='allow-step')=>hub.decide({id:token(),op:'decide',check:true,step:0,value:{job:id,key,choice}});
  const open=()=>exchange({kind:'open',key:token(),deadline:Date.now()+30000,tool:'job_list',args:'{}'});
  t.after(()=>{hub.close();q.close()});
  return {q,hub,exchange,decide,open,sent};
}

async function run(t,send,{interrupt=false,windowMs=60000}={}){
  const f=fixture(t),receipts=[],native=[],first=Promise.withResolvers();
  const stop=new AbortController();
  const client=approvalsFor({session:'s',signal:stop.signal,job:{expires:Date.now()+120000},interval:1,windowMs,
    exchange:async (r,signal)=>{
      if (r.kind==='end'){
        receipts.push(r);
        first.resolve();
        return send(f,r,receipts.length,signal);
      }
      const ack=f.exchange(r);
      if (r.kind==='open')f.decide(r.key);
      return ack;
    }});
  const interactionId=token();
  client.onInteraction({sessionId:'s',kind:'approval',interactionId,rpcId:token(),
    payload:{type:'approval/requested',approvalId:interactionId,sessionId:'s',callId:'a',toolName:'job_list'},
    toolCall:{callId:'a',name:'job_list',arguments:{}},
    respond:async r=>{native.push(r.value.outcome);return {accepted:true}}});
  await first.promise;
  if (interrupt)stop.abort();
  client.close();
  await client.drain();
  assert.deepEqual(native,['allowed-once']);
  assert.deepEqual(Object.keys(receipts[0]).sort(),['key','kind','outcome']);
  assert.ok(receipts.every(r=>r===receipts[0]&&Object.isFrozen(r)));
  return {...f,receipts};
}

for (const mode of ['before','after','timeout']){
  test('recover a lost '+mode+' confirmation with one native response and one logged receipt',async t=>{
    const f=await run(t,async({exchange},r,n,signal)=>{
      if(n===1){
        if(mode==='after')exchange(r);
        if(mode==='timeout')await wait(4000,undefined,{signal});
        throw Error('lost response');
      }
      return exchange(r);
    });
    assert.equal(f.receipts.length,2);
    assert.equal(f.hub.history().approvalHistory.length,1);
    assert.equal(f.hub.history().taskGrants[0].active,true);
    const next=f.open();
    assert.equal(next.choice,'allowed-once');
    const end={kind:'end',key:next.key,outcome:'allowed-once'};
    f.exchange(end);f.exchange(end);
    assert.equal(f.hub.history().taskGrants[0].confirmed,1);
  });
}

test('bounded reporting stops at cancellation, permanent errors, exhausted retries or deadline',async t=>{
  const fail=()=>{throw Object.assign(Error('temporary'),{status:502})};
  assert.equal((await run(t,fail)).receipts.length,3);
  assert.equal((await run(t,fail,{interrupt:true})).receipts.length,1);
  assert.equal((await run(t,fail,{windowMs:90})).receipts.length,1);
  assert.equal((await run(t,()=>{throw Object.assign(Error('stale'),{status:409})})).receipts.length,1);
  assert.equal((await run(t,()=>({key:token(),closed:true}))).receipts.length,1);
});

test('conflicting terminal reports are auditable after restart and stop automatic approval',async t=>{
  const f=await run(t,({exchange},r)=>exchange(r));
  const [first]=f.receipts;
  const next=f.open();
  assert.equal(next.choice,'allowed-once');
  assert.throws(()=>f.exchange({...first,outcome:'invalid'}));
  assert.equal(f.exchange({...first,outcome:'cancelled'}).conflict,true);
  f.exchange({...first,outcome:'rejected'});
  f.exchange(first);
  assert.equal(f.hub.history().taskGrants.length,0);
  assert.equal(f.exchange({kind:'poll',key:next.key}).choice,'rejected');
  f.exchange({kind:'end',key:next.key,outcome:'rejected'});
  const pending=f.open();
  assert.equal(pending.choice,null);
  assert.throws(()=>f.decide(pending.key));
  assert.equal(f.hub.state()[0].stepGoal,undefined);
  f.hub.close();
  assert.throws(()=>f.exchange(first));
  const recovered=approvalHub(f.q,{ready:()=>true});
  const conflict=recovered.history().approvalHistory.find(a=>a.conflictAt);
  assert.equal(conflict.outcome,'unconfirmed');
  assert.equal(conflict.firstOutcome,'allowed-once');
  assert.equal(conflict.secondOutcome,'cancelled');
  assert.equal(recovered.history().taskGrants.length,0);
  recovered.close();
});

test('withdrawing the grant during retransmission blocks activation',async t=>{
  const f=await run(t,({exchange,decide,hub},r,n)=>{
    if(n===1){
      decide(hub.history().taskGrants[0].key,'revoke-task');
      throw Error('interrupted');
    }
    return exchange(r);
  });
  assert.equal(f.receipts.length,2);
  assert.equal(f.hub.history().taskGrants.length,0);
  assert.equal(f.open().choice,null);
});

test('receipt activation suppresses a concurrent reminder even before the next device poll',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
  const f=fixture(t);
  const first=f.open();
  await Promise.resolve();
  f.decide(first.key);
  f.exchange({kind:'poll',key:first.key});
  const parallel=f.open();
  await Promise.resolve();
  t.mock.timers.tick(2900);
  await Promise.resolve();
  assert.equal(f.sent.length,1);
  f.exchange({kind:'end',key:first.key,outcome:'allowed-once'});
  t.mock.timers.tick(4000);
  await Promise.resolve();
  assert.equal(f.sent.length,1);
  assert.equal(f.exchange({kind:'poll',key:parallel.key}).choice,'allowed-once');
});
