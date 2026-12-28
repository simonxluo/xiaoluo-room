import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {protocol} from '../src/protocol.mjs';

const token=()=>randomUUID().replaceAll('-','');
const hidden={tool:null,args:null};
const review={...hidden,reason:'protected',review:'command',bytes:120};
const edit={tool:'write',editRoot:'/work',args:'{"file_path":"note.md","content":"ok"}'};
const read={tool:'read',args:'{"file_path":"report.md"}'};

function fixture(t,scope) {
  let now=1800000000000;
  const q=new Queue(':memory:',()=>now);
  const hub=approvalHub(q,{ready:()=>true,ownerReview:true,automationSince:1});
  t.after(()=>{hub.close();q.close()});
  const job=q.create({id:token(),target:'mac',goal:'review files'});
  const {id,step}=job;
  q.transition('mac',{id,step,op:'claim'});
  const policy=scope==='full'?{mode:'full',device:'paired',since:1,eligible:true}:null;
  const {lease}=hub.start(job,undefined,0,true,policy);
  const send=request=>hub.device({id,step,lease,protocol,op:'approval',request});
  const open=(fields=scope==='edits'?edit:read)=>send({kind:'open',key:token(),deadline:now+120000,...fields});
  const decide=({key},choice)=>hub.decide({id:token(),op:'decide',step,check:true,value:{job:id,key,choice}});
  const poll=({key})=>send({kind:'poll',key});
  const end=({key},outcome)=>send({kind:'end',key,outcome});
  const grant=()=>hub.history().taskGrants[0];
  if(scope && scope!=='full'){
    const origin=open(edit);
    assert.equal(origin.choice,null);
    decide(origin,scope==='edits'?'allow-task':'allow-step');
    assert.equal(poll(origin).choice,'allowed-once');
    end(origin,'allowed-once');
  }
  assert.equal(grant()?.scope,scope);
  if(scope)assert.equal(grant().active,true);
  return {q,hub,id,send,open,decide,poll,end,grant,tick:ms=>now+=ms};
}

for(const scope of ['full','step','edits']){
  test(scope+' keeps the same grant when the owner declines a private callback',t=>{
    const {hub,open,decide,poll,end,grant}=fixture(t,scope);
    const before=grant();
    const other=open();
    assert.equal(other.choice,'allowed-once');
    const declined=open(review);
    assert.equal(declined.choice,null);
    decide(declined,'rejected');
    assert.deepEqual(grant(),before);
    assert.equal(poll(other).choice,'allowed-once');
    const parallel=open();
    assert.equal(parallel.choice,null);
    assert.equal(poll(declined).choice,'rejected');
    assert.equal(poll(parallel).choice,null);
    end(declined,'rejected');
    assert.equal(poll(parallel).choice,'allowed-once');
    assert.deepEqual(grant(),before);
    const [receipt]=hub.history().approvalHistory;
    assert.equal(receipt.decision,'reject');
    assert.equal(receipt.outcome,'rejected');
    end(other,'allowed-once');
    end(parallel,'allowed-once');
    assert.equal(grant().confirmed,2);
    assert.equal(open().choice,'allowed-once');
    assert.equal(open(review).choice,null);
    if(scope==='edits'){
      assert.equal(open(read).choice,null);
      assert.equal(open({...edit,editRoot:'/other'}).choice,null);
    }
  });

  test(scope+' isolates a device refusal when no allowance has reached it',t=>{
    const {open,decide,end,grant}=fixture(t,scope);
    const before=grant();
    for(const choice of [null,'rejected','allow-reviewed']){
      const r=open(review);
      if(choice)decide(r,choice);
      end(r,'rejected'); // No poll. The original client answered independently.
      assert.deepEqual(grant(),before);
      assert.equal(open().choice,'allowed-once');
    }
  });

  test(scope+' blocks a repeat reported by the receiver without consuming a grant',t=>{
    const {hub,open,decide,poll,end,grant}=fixture(t,scope);
    const before=grant();
    const declined=open(review);
    decide(declined,'rejected');
    assert.equal(poll(declined).choice,'rejected');
    end(declined,'rejected');
    assert.throws(()=>open({...review,reason:'repeat',verified:true}));
    assert.throws(()=>open({...read,reason:'repeat'}));
    const repeated=open({...hidden,reason:'repeat'});
    assert.equal(repeated.choice,'rejected');
    assert.throws(()=>decide(repeated,'allow-reviewed'));
    assert.equal(poll(repeated).choice,'rejected');
    end(repeated,'rejected');
    assert.deepEqual(grant(),before);
    const [receipt]=hub.history().approvalHistory;
    assert.equal(receipt.decision,'blocked-repeat');
    assert.equal(receipt.outcome,'rejected');
    assert.equal(open().choice,'allowed-once');
  });
}

test('declining another request cannot activate or erase a pending step grant',t=>{
  for(const outcome of ['allowed-once','rejected']){
    const {open,decide,poll,end,grant}=fixture(t);
    const origin=open(edit);
    decide(origin,'allow-step');
    const before=grant();
    const declined=open(read);
    const waiting=open(edit);
    assert.equal(before.active,false);
    decide(declined,'rejected');
    assert.equal(poll(declined).choice,'rejected');
    end(declined,'rejected');
    assert.deepEqual(grant(),before);
    assert.equal(poll(waiting).choice,null);
    if(outcome==='allowed-once')assert.equal(poll(origin).choice,'allowed-once');
    end(origin,outcome);
    assert.equal(poll(waiting).choice,outcome==='allowed-once'?'allowed-once':null);
    assert.equal(grant()?.active,outcome==='allowed-once'?true:undefined);
  }
});

test('system protection holds a preselected step approval until all refusals are confirmed',t=>{
  const {hub,open,decide,poll,end,grant}=fixture(t);
  const origin=open(edit);
  decide(origin,'allow-step');
  assert.equal(poll(origin).choice,'allowed-once');
  const waiting=open(read);
  assert.equal(waiting.choice,null);
  end(origin,'allowed-once');
  assert.equal(hub.state().find(r=>r.key===waiting.key).decision,'auto');
  const blocked=()=>open({...hidden,reason:'protected'});
  const first=blocked(),second=blocked();
  assert.equal(first.choice,'rejected');
  assert.equal(second.choice,'rejected');
  assert.equal(poll(waiting).choice,null);
  end(second,'rejected');
  assert.equal(poll(waiting).choice,null);
  end(first,'rejected');
  assert.equal(grant().confirmed,0);
  assert.equal(poll(waiting).choice,'allowed-once');
  end(waiting,'allowed-once');
  assert.equal(grant().confirmed,1);
});

test('a rejected key cannot be rebound, approved or reopened through a replay',t=>{
  const {open,send,decide,poll,end,hub,grant}=fixture(t,'full');
  const a=open(hidden);
  assert.equal(a.choice,null);
  assert.throws(()=>decide(a,'allowed-once'));
  decide(a,'rejected');
  const duplicate={kind:'open',key:a.key,deadline:a.deadline,...hidden};
  assert.equal(send(duplicate).choice,'rejected');
  assert.throws(()=>send({...duplicate,...read}));
  assert.throws(()=>decide(a,'allowed-once'));
  assert.equal(poll(a).choice,'rejected');
  end(a,'rejected');
  for(const reply of [end(a,'rejected'),poll(a),send(duplicate),send({...duplicate,...read})])
    assert.deepEqual(reply,{key:a.key,closed:true});
  assert.equal(hub.history().approvalHistory.length,1);
  assert.equal(grant().confirmed,0);
  assert.equal(open().choice,'allowed-once');
});

test('a refusal never overrides explicit withdrawal or a Full Access downgrade',t=>{
  for(const action of ['revoke-task','change-mode']){
    const {hub,open,decide,poll,end,grant}=fixture(t,'full');
    const before=grant();
    const a=open(review);
    decide(a,'rejected');
    assert.equal(poll(a).choice,'rejected');
    const pending=open();
    assert.equal(pending.choice,null);
    if(action==='revoke-task')decide(before,action);
    else hub.changeMode();
    assert.equal(poll(pending).choice,null);
    end(a,'rejected');
    assert.equal(grant(),undefined);
    assert.equal(open().choice,null);
    assert.throws(()=>decide(before,'revoke-task'));
  }
});

test('missing, late or inconsistent rejection receipts halt automatic approval',t=>{
  for(const scenario of ['timeout','receipt-timeout','unconfirmed','cancelled','unavailable','allowed-once','conflict']){
    const {hub,open,decide,poll,end,grant,tick}=fixture(t,'full');
    const a=open(review);
    decide(a,'rejected');
    if(scenario!=='timeout')assert.equal(poll(a).choice,'rejected');
    if(scenario==='timeout'||scenario==='receipt-timeout'){
      tick(scenario==='timeout'?120000:60000);
      end(a,'rejected');
      const [r]=hub.history().approvalHistory;
      assert.equal(r.expired,true);
      assert.ok(r.lateAt);
    }else if(scenario==='conflict'){
      end(a,'rejected');
      assert.ok(grant().active);
      assert.equal(end(a,'allowed-once').conflict,true);
      const [r]=hub.history().approvalHistory;
      assert.equal(r.firstOutcome,'rejected');
      assert.equal(r.secondOutcome,'allowed-once');
      assert.equal(r.outcome,'unconfirmed');
    }else end(a,scenario);
    assert.equal(grant(),undefined,scenario);
    assert.equal(open().choice,null,scenario);
  }
});

test('a repeat never excuses an inconsistent receipt or an unverifiable request',t=>{
  for(const reason of ['repeat','invalid','unverified']){
    const {open,end,grant}=fixture(t,'full');
    const a=open({...hidden,reason});
    assert.equal(a.choice,'rejected');
    end(a,reason==='repeat'?'allowed-once':'rejected');
    assert.equal(grant(),undefined,reason);
    assert.equal(open().choice,null,reason);
  }
});

test('an allowance followed by a negative receipt remains an inconsistency',t=>{
  for(const scope of ['full','step','edits']){
    const {open,end,grant}=fixture(t,scope);
    const a=open();
    assert.equal(a.choice,'allowed-once');
    end(a,'rejected');
    assert.equal(grant(),undefined,scope);
    assert.equal(open().choice,null,scope);
  }
});

test('neither a retained grant nor a late Mac rejection follows a handoff',t=>{
  const {q,hub,id,open,decide,poll,end}=fixture(t,'step');
  const a=open(review);
  decide(a,'rejected');
  assert.equal(poll(a).choice,'rejected');
  assert.equal(open().choice,null);
  q.transition('mac',{op:'handoff',id,step:0,text:'continue on server'});
  const job=q.get(id);
  q.transition('server',{op:'claim',id,step:job.step});
  const {exchange}=hub.start(job);
  assert.throws(()=>end(a,'rejected'));
  assert.deepEqual(hub.history().taskGrants,[]);
  assert.equal(exchange({kind:'open',key:token(),deadline:q.now()+60000,...read}).choice,null);
});

test('withdrawing while an automatic decision is held never releases the preselection',t=>{
  const {open,decide,poll,end,grant}=fixture(t);
  const origin=open(edit);
  decide(origin,'allow-step');
  assert.equal(poll(origin).choice,'allowed-once');
  const waiting=open(read);
  end(origin,'allowed-once');
  const hiddenRequest=open(review);
  decide(hiddenRequest,'rejected');
  assert.equal(poll(waiting).choice,null);
  decide(grant(),'revoke-task');
  assert.equal(poll(hiddenRequest).choice,'rejected');
  end(hiddenRequest,'rejected');
  assert.equal(grant(),undefined);
  assert.equal(poll(waiting).choice,'rejected');
  assert.equal(open(read).choice,null);
});
