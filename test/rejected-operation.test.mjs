import test from 'node:test';
import assert from 'node:assert/strict';
import {approvalsFor} from '../src/execution/approval-client.mjs';
import {receiptStatus} from '../src/console-view.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function bridge(t,exchange){
  const answers=[],wire=[],session='s';
  const client=approvalsFor({session,workspace:'/project',details:true,ownerReview:true,interval:1,
    signal:new AbortController().signal,job:{expires:Date.now()+90000},
    exchange:r=>{
      wire.push(r);
      if(exchange)return exchange(r);
      if(r.kind==='end')return {key:r.key,closed:true};
      return {key:r.key,deadline:r.deadline,choice:r.reason?'rejected':'allowed-once'};
    }});
  t.after(async()=>{client.close();await client.drain()});
  function send(id,args,callId=id,toolName='bash',respond=()=>({accepted:true})){
    client.onInteraction({kind:'approval',sessionId:session,interactionId:id,rpcId:'rpc'+id,
      toolCall:{callId,name:toolName,arguments:JSON.stringify(args)},
      payload:{type:'approval/requested',sessionId:session,approvalId:id,callId,toolName},
      respond:({value})=>{answers.push([id,value.outcome]);return respond()}});
  }
  const resolved=(id,outcome)=>client.onInteractionResolved({sessionId:session,kind:'approval',interactionId:id,outcome});
  return {client,send,answers,wire,resolved,opens:()=>wire.filter(x=>x.kind==='open')};
}
const secret={command:'cat .env',cwd:'dir',nested:{one:1,two:[2,3]}};
test('new native callbacks cannot replay a declined operation by changing IDs, field order or sandbox justification',async t=>{
  const {send,client,opens,wire,answers}=bridge(t);
  send('a',secret);await tick();
  assert.equal(client.canContinue(),true);
  send('b',{nested:{two:[2,3],one:1},cwd:'dir',command:secret.command,justification:'why',sandbox_permissions:'require_escalated'});
  send('c',{command:'pwd'},'a');
  send('d',{command:'date'});
  await tick();
  assert.deepEqual(answers,[['a','rejected'],['b','rejected'],['c','rejected'],['d','allowed-once']]);
  assert.deepEqual(opens().map(r=>r.reason),['protected','repeat','repeat',undefined]);
  for (const r of opens().slice(1,3)) {
    assert.equal(r.args,null);assert.equal(r.tool,null);
    assert.deepEqual(Object.keys(r).sort(),['args','deadline','key','kind','reason','tool']);
  }
  assert.ok(!JSON.stringify(wire).includes('.env'));
  assert.equal(client.canContinue(),true);
  const next=bridge(t);
  next.send('a',{command:'pwd'});await tick();
  assert.deepEqual(next.answers,[['a','allowed-once']]);
});
test('a middle callback ending early cannot let a third duplicate overtake a pending refusal',async t=>{
  const first=Promise.withResolvers();
  const {client,send,resolved,answers,opens}=bridge(t,r=>{
    if(r.kind==='end')return {key:r.key,closed:true};
    if(r.args?.includes('notes.md'))return first.promise;
    return {key:r.key,deadline:r.deadline,choice:r.reason?'rejected':'allowed-once'};
  });
  const args={file_path:'notes.md'};
  for (const id of ['a','b','c'])send(id,args,id,'read');
  assert.equal(client.requiresReview({name:'read',arguments:args,callId:'four'}),true);
  resolved('b','cancelled');
  send('d',{command:'date'});await tick();
  assert.deepEqual(answers,[['d','allowed-once']]);
  assert.equal(opens().length,2);
  const [a]=opens();
  first.resolve({key:a.key,deadline:a.deadline,choice:'rejected'});
  await tick();
  assert.deepEqual(answers.slice(1),[['a','rejected'],['c','rejected']]);
  assert.equal(opens().at(-1).reason,'repeat');
  assert.equal(client.requiresReview({name:'read',arguments:args,callId:'four'}),true);
  for(const file_path of ['./notes.md','/project/notes.md','assets/../notes.md'])
    assert.equal(client.requiresReview({name:'read',arguments:{file_path},callId:'alias'}),true);
  assert.equal(client.requiresReview({name:'read',arguments:{file_path:'other.md'},callId:'five'}),false);
  assert.equal(client.canContinue(),false); // cancelled callback
});
test('a refusal resolved on-device also suppresses a duplicate, even before polling',async t=>{
  const {send,client,resolved,answers,opens}=bridge(t);
  send('1',{command:'pwd'});resolved('1','rejected');
  send('2',{command:'pwd'});await tick();
  assert.equal(opens()[1].reason,'repeat');
  assert.deepEqual(answers,[['2','rejected']]);
  assert.equal(client.canContinue(),true);
});
test('a lost native response never permits auto-continuation or a second execution',async t=>{
  const {send,client,answers,opens}=bridge(t);
  send('a',secret,'a','bash',()=>{throw Error('lost')});await tick();
  send('b',secret);await tick();
  assert.equal(answers.length,2);
  assert.equal(opens()[1].reason,'repeat');
  assert.equal(client.canContinue(),false);
});
test('real queue, owner, receiver, audit: protected refusal, duplicate, then automatic Full Access',async t=>{
  const q=new Queue(':memory:');
  const hub=approvalHub(q,{ready:()=>true,ownerReview:true,automationSince:1});
  t.after(()=>{hub.close();q.close()});
  const job=q.create({id:'a'.repeat(32),target:'mac',goal:'check'});
  q.transition('mac',{op:'claim',id:job.id,step:0});
  const lane=hub.start(job,undefined,0,true,{mode:'full',since:1,device:'test',eligible:true});
  const {send,answers,opens,client}=bridge(t,lane.exchange);
  send('a',secret);
  const [{key}]=hub.state();
  hub.decide({id:'f'.repeat(32),op:'decide',step:0,check:true,value:{job:job.id,key,choice:'rejected'}});
  for(let n=0;!answers.length && n<100;n++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(answers,[['a','rejected']]);
  send('b',secret);await tick();
  send('c',{command:'pwd'});await tick();
  await client.drain();
  assert.deepEqual(answers.slice(1),[['b','rejected'],['c','allowed-once']]);
  assert.equal(opens()[1].reason,'repeat');
  const rows=hub.history().approvalHistory;
  assert.equal(rows.length,3);
  const status=d=>receiptStatus(rows.find(x=>x.decision===d));
  assert.match(status('reject'),/控制台拒绝本次操作/);
  assert.match(status('blocked-repeat'),/本步拦截重复申请/);
  assert.match(status('full'),/Full Access 自动批准/);
  assert.equal(lane.policy().grant,'full');
  assert.equal(hub.history().taskGrants[0].confirmed,1);
  assert.ok(!JSON.stringify(rows).includes('.env'));
  assert.equal(hub.state().length,0);
});
test('an unknown result of an allowance prevents a concurrent duplicate from executing',async t=>{
  const {send,answers,opens,client}=bridge(t);
  send('one',{command:'pwd'},'one','bash',async()=>{await tick();throw Error('response unknown')});
  send('two',{command:'pwd'});
  await tick();await tick();
  assert.deepEqual(answers,[['one','allowed-once'],['two','rejected']]);
  assert.equal(opens()[1].reason,'repeat');
  assert.equal(client.canContinue(),false);
});
test('a local rejection of an invalid event cannot clear the interruption guard',async t=>{
  const {send,client,resolved}=bridge(t);
  send('invalid',[]);
  resolved('invalid','rejected');
  await tick();
  assert.equal(client.canContinue(),false);
});
test('an empty argument object has an identity, a missing native payload cannot be allowed',async t=>{
  const {client,send,resolved,answers,opens}=bridge(t);
  send('a',{});resolved('a','rejected');
  send('b',{});send('c',undefined);await tick();
  assert.deepEqual(answers,[['b','rejected'],['c','rejected']]);
  assert.deepEqual(opens().slice(1).map(r=>r.reason),['repeat','unverified']);
  assert.equal(client.canContinue(),false);
});
