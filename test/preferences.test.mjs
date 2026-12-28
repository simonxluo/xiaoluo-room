import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {envelope} from '../src/auth.mjs';
import {host} from '../src/host.mjs';
import {hello,protocol} from '../src/protocol.mjs';
import {dsh} from '../src/agent.mjs';
import {approvalClock} from '../src/execution/approval-clock.mjs';
import {schema,defaults,valid} from '../src/server/preferences.mjs';
import {createCapacity} from '../src/server/capacity.mjs';
import {once} from '../src/mac.mjs';
const edit=(value,step=0)=>({id:randomUUID(),op:'configureRoom',check:true,step,value});
const key=()=>randomUUID().replaceAll('-','');
function setup(t,opts={}){
  const room=host({db:':memory:',principal:()=>'fixture',waitMs:0,send:async()=>true,
    capacity:()=>({pauseBackground:true}),...opts});
  t.after(()=>room.close());
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  if(!room.state().paired)room.owner({op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')});
  return {room,call:data=>room.device(envelope(privateKey,data))};
}

test('owner changes persist, validate atomically and reject stale, unsigned and device writes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'prefs-')),db=join(dir,'jobs.sqlite');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {room,call}=setup(t,{db});
  for (const [k,s] of Object.entries(schema)) {
    assert.ok(valid(k,s.value));
    for(const v of [null,[],{},'true','30',NaN,Infinity,1.3,s.min-1,s.max+1])assert.ok(!valid(k,v));
  }
  const change=edit({approvalMinutes:45,macMinutes:125,handoffs:0,maxJobs:1});
  for(const value of [{approvalMinutes:29},{...change.value,shell:'something'},{},{enabled:true},
      JSON.parse('{"__proto__":{"approvalMinutes":50}}')])assert.throws(()=>room.owner(edit(value)));
  assert.throws(()=>room.owner({...change,check:false}));
  await assert.rejects(call(change));
  await assert.rejects(call({...change,protocol}));
  assert.equal(room.preferences().revision,0);
  room.owner(change);
  assert.throws(()=>room.owner(change));
  assert.equal(room.preferences().revision,1);
  assert.equal(room.approvalState().approvalMinutes.server,45);
  const job=room.create({target:'mac',goal:'first',id:'1'});
  assert.equal(job.expires-job.created,125*60000);assert.equal(job.left_count,0);
  assert.throws(()=>room.create({target:'mac',goal:'second',id:'2'}));
  const reopened=setup(t,{db}).room;
  assert.deepEqual(reopened.preferences().values,{...defaults,...change.value});
  assert.equal(reopened.state().jobs[0].id,job.id);
});
test('Host claims freeze owner policy and return unused wait time, even with overlapping approvals',async t=>{
  const start=Date.now();
  t.mock.timers.enable({apis:['Date'],now:start});
  const {room,call}=setup(t);
  room.owner(edit({approvalMinutes:45,waitWindows:2}));
  const job=room.create({id:'first',target:'mac',goal:'short',minutes:10});
  const poll=await call({op:'poll',text:hello('host',true)});
  assert.equal(poll.job.id,job.id);
  assert.equal(poll.meeting.policy.hourlyLimit,60);
  assert.equal(room.preferences().meetingMac,false);
  await call({op:'meeting_ack',tag:poll.meeting.tag});
  assert.equal(room.preferences().meetingMac,true);
  const ref={id:job.id,step:0,protocol};
  const grant=await call({...ref,op:'claim'});
  assert.equal(grant.approvalWindowMs,45*60000);assert.equal(grant.approvalBudgetMs,90*60000);
  const exchange=request=>call({...ref,op:'approval',lease:grant.approvalLease,request});
  const ask=()=>({kind:'open',key:key(),deadline:Date.now()+45*60000,tool:'test',args:'{}'});
  const finish=key=>exchange({kind:'end',key,outcome:'rejected'});
  t.mock.timers.tick(8*60000);
  const first=ask();await exchange(first);
  room.owner(edit({approvalMinutes:30,hourlyLimit:10},1));
  assert.equal(room.preferences().meetingMac,false);
  t.mock.timers.tick(14*60000);
  const second=ask();await exchange(second);await exchange(second);
  t.mock.timers.tick(17*60000);
  assert.equal(room.approvalState().approvals[0].deadline,first.deadline);
  await finish(first.key);t.mock.timers.tick(60000);await finish(second.key);
  const after=room.state().jobs[0];
  assert.equal(after.approvalTiming.waitMs,32*60000);
  assert.equal(after.expires,job.expires+32*60000);
  await call({...ref,op:'handoff',text:'next step'});
  assert.equal(room.state().jobs[0].expires,after.expires);
});
test('only waiting freezes active time and ceiling cannot be extended by more waits',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const clock=approvalClock(Date.now()+10000,60000);
  t.mock.timers.tick(5000);clock.waiting(true);t.mock.timers.tick(30000);
  clock.waiting(true);clock.waiting(false);t.mock.timers.tick(4999);
  assert.ok(!clock.signal.aborted);
  t.mock.timers.tick(1);assert.ok(clock.signal.aborted);clock.close();
  const bounded=approvalClock(Date.now()+1000,5000);
  bounded.waiting(true);t.mock.timers.tick(6000);assert.ok(bounded.signal.aborted);bounded.close();
});
function action(reply) {
  return {kind:'approval',sessionId:'s',interactionId:'one',rpcId:'rpc',
    payload:{type:'approval/requested',sessionId:'s',approvalId:'one',callId:'call',toolName:'test'},
    toolCall:{name:'test',callId:'call',arguments:'{}'},respond:r=>{reply(r.value.outcome);return {accepted:true}}};
}
for(const target of ['mac','server'])test(target+' 10-minute task accepts a live owner decision after 31 minutes',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'clock-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  let reply;
  const harness={createSession:async()=>'s',ask:async(id,prompt,opts)=>{
    assert.ok(opts.timeoutMs>3600000);
    return new Promise(resolve=>opts.onInteraction(action(x=>{reply=x;resolve(JSON.stringify({op:'finish',text:x}))})));
  }};
  let room;
  const ask=(job,out,signal,update,prepare,base,approvalWindowMs)=>dsh(harness,root,signal,update,{
    approvalWindowMs,approval:async(req,signal)=>{
      const r=await base(req,signal);
      if(req.kind!=='open')return r;
      assert.equal(r.deadline,Date.now()+60*60000);
      t.mock.timers.tick(31*60000);
      await base({kind:'poll',key:req.key},signal);
      room.owner({id:randomUUID(),op:'decide',check:true,step:0,value:{key:req.key,job:job.id,choice:'allowed-once'}});
      return base({kind:'poll',key:req.key},signal);
    }})(job,out);
  const fixture=setup(t,{capacity:()=>({pauseBackground:false}),server:(job,base)=>ask(job,null,null,null,null,base)});
  room=fixture.room;
  room.create({id:'first',goal:'check',target,minutes:10});
  if(target==='mac')await once({state:root,root,output:root,call:fixture.call,ask});
  for(let i=0;i<50&&room.state().jobs[0].state!=='done';i++)await new Promise(setImmediate);
  assert.equal(reply,'allowed-once');
  assert.equal(room.state().jobs[0].state,'done');
  assert.equal(room.approvalState().approvalHistory[0].outcome,'allowed-once');
});
test('configured memory threshold and recovery gate future dispatch',()=>{
  let t=0,mem=480;
  const capacity=createCapacity({sample:()=>({availableMiB:mem}),cacheMs:0,now:()=>t,policy:()=>({...defaults,reserveMiB:512,recoverySeconds:60})});
  assert.equal(capacity().pauseBackground,true);
  mem=600; t=1000;capacity();t=32000;assert.equal(capacity().pauseBackground,true);
  t=61001;assert.equal(capacity().pauseBackground,false);
});
