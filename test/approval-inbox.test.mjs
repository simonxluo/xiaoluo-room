import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {host} from '../src/host.mjs';
import {feishu} from '../src/feishu.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {defaults} from '../src/room-config.mjs';
import {Queue} from '../src/persistence/queue.mjs';

const token=()=>randomUUID().replaceAll('-','');
const open=deadline=>({kind:'open',key:token(),deadline,tool:'read',args:'{"file":"private.md"}'});
const tick=()=>new Promise(r=>setImmediate(r));
async function signedClaim(call,id,approvalMode){
  const poll=await call({op:'poll',text:hello('host',true)});
  assert.equal(poll.protocol,protocol);
  assert.equal(poll.approvalCapabilities,1);
  assert.equal(poll.job.id,id);
  const ref={id,step:poll.job.step};
  const claim=await call({...ref,op:'claim',capabilities:receiverApprovals('host',approvalMode)});
  assert.equal(claim.state,'running');
  assert.equal(claim.stepPolicy.job,id);
  assert.match(claim.approvalLease,/^[a-f0-9]{32}$/);
  return {claim,exchange:request=>call({...ref,op:'approval',lease:claim.approvalLease,request}),
    submit:op=>call({...ref,op,text:'private note'})};
}
function fixture(t){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const sent=[];
  let ready=true;
  const room=host({db:':memory:',principal:()=>'test',ready:()=>ready,waitMs:0,
    link:'https://example.org/panel/?other=remove#frag',
    capacity:()=>({pauseBackground:true}),
    send:async msg=>{sent.push(msg);return 'ok'}});
  t.after(()=>room.close());
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const {id}=room.create({id:'first',target:'mac',goal:'private task',minutes:60});
  const call=data=>room.device(envelope(privateKey,{protocol,...data}));
  return {room,sent,id,offline:()=>{ready=false},claim:mode=>signedClaim(call,id,mode)};
}

test('signed claim, safe direct reminder, isolated view, history and device binding after handoff',async t=>{
  const {room,sent,claim,offline,id}=fixture(t);
  const {claim:offer,exchange,submit}=await claim();
  assert.equal(offer.approvalWindowMs,defaults.approvalMinutes*60000);
  assert.equal(offer.approvalBudgetMs,offer.approvalWindowMs*defaults.waitWindows);
  assert.equal(offer.reviewPolicy,1);
  assert.equal(offer.stepPolicy.routine,true);
  const request=open(Date.now()+offer.approvalWindowMs);
  await exchange(request);await exchange(request);await tick();
  assert.equal(sent.length,1);
  assert.match(sent[0].content.text,/北京时间 .*\nhttps:\/\/example.org\/panel\/\?page=approvals$/);
  assert.doesNotMatch(JSON.stringify(sent),/private|other=|read|frag/);
  assert.ok(!JSON.stringify(sent).includes(request.key));
  const s=room.approvalState();
  assert.equal(s.approvals[0].reminder,'sent');
  assert.equal(s.approvals[0].args,request.args);
  assert.equal(s.approvals[0].deadline,request.deadline);
  assert.ok(!('jobs' in s||'capacity' in s||'macSettings' in s));
  const decision={id:randomUUID(),op:'decide',step:0,check:true,value:{job:id,key:request.key,choice:'allowed-once'}};
  room.owner(decision);
  assert.equal((await exchange({kind:'poll',key:request.key})).choice,'allowed-once');
  await exchange({kind:'end',key:request.key,outcome:'allowed-once'});
  await submit('handoff');
  const next=room.approvalState();
  assert.deepEqual(next.approvals,[]);
  assert.equal(next.approvalHistory.length,1);
  const [r]=next.approvalHistory;
  assert.equal(r.target,'mac');assert.equal(r.step,0);assert.equal(r.outcome,'allowed-once');
  assert.ok(!JSON.stringify(next).includes(request.key));assert.doesNotMatch(JSON.stringify(next),/private|args|tool|lease/i);
  assert.throws(()=>room.owner(decision));
  offline();assert.throws(()=>room.approvalState());
});

test('owner cancellation of a hidden signed Mac request has one non-actionable receipt in both views',async t=>{
  const {room,claim,id}=fixture(t);
  const {exchange}=await claim();
  const request={...open(Date.now()+60000),tool:null,args:null};
  await exchange(request);
  room.owner({op:'cancel',value:id,step:0});
  const inbox=room.approvalState();
  assert.deepEqual(inbox.approvals,[]);
  assert.equal(inbox.approvalHistory.length,1);
  assert.equal(inbox.approvalHistory[0].closure,'cancelled-before-decision');
  assert.equal(room.state().jobs[0].approvalTiming.closure,'cancelled-before-decision');
  await assert.rejects(exchange({kind:'poll',key:request.key}));
});

test('signed Mac cannot extend the owner window, paused text is not an approval',async t=>{
  const {room,claim,id}=fixture(t);
  room.owner({id:randomUUID(),op:'configureRoom',step:0,check:true,value:{approvalMinutes:30,waitWindows:2}});
  const {claim:offer,exchange,submit}=await claim();
  assert.equal(offer.approvalWindowMs,30*60000);
  assert.equal(offer.approvalBudgetMs,60*60000);
  await assert.rejects(exchange(open(Date.now()+offer.approvalBudgetMs)));
  assert.deepEqual(room.approvalState().approvals,[]);
  const r=open(Date.now()+offer.approvalWindowMs+30000);
  const reply=await exchange(r);
  assert.ok(reply.deadline<r.deadline && reply.deadline<=Date.now()+offer.approvalWindowMs);
  await exchange({kind:'end',key:r.key,outcome:'rejected'});
  await submit('needs_approval');
  const s=room.approvalState();
  assert.deepEqual(s.approvals,[]);
  assert.equal(s.blockedApprovals.length,1);assert.equal(s.blockedApprovals[0].job,id);
  assert.doesNotMatch(JSON.stringify(s),/private/);
  room.owner({op:'cancel',value:id,step:0});
  assert.deepEqual(room.approvalState().blockedApprovals,[]);
});

test('unattributed receipts, end before sweep, and safe history across restart',t=>{
  let now=Date.now();
  const q=new Queue(':memory:',()=>now);
  t.after(()=>q.close());
  const job=q.create({id:token(),target:'mac',goal:'test'});
  q.transition('mac',{op:'claim',id:job.id,step:0});
  q.run('INSERT INTO approval_log(key,job,step,started,opened,ended,outcome,finished) VALUES(?,?,?,?,?,?,?,?)',token(),job.id,0,now-300000,now-299937,now,'rejected',null);
  const opts={ready:()=>true};
  const hub=approvalHub(q,opts);
  const [legacy]=hub.history().approvalHistory;
  assert.equal(legacy.nearDeadline,false);assert.equal(legacy.expired,false);assert.equal(legacy.target,null);
  assert.equal(legacy.reminder,'unknown');
  const ch=hub.start(job);
  const r=open(now+20000);
  ch.exchange(r);
  now+=20100;
  ch.exchange({kind:'end',key:r.key,outcome:'rejected'});
  assert.equal(hub.history().approvalHistory[0].expired,true);
  for(let n=0;n<23;n++){
    now+=5;
    const another=open(now+30000);
    ch.exchange(another);
    ch.exchange({kind:'end',key:another.key,outcome:'rejected'});
  }
  hub.close();
  const after=approvalHub(q,opts);
  assert.equal(after.history().approvalHistory.length,24);
  assert.equal(after.state().length,0);
  assert.doesNotMatch(JSON.stringify(q.db.prepare('select * from approval_log').all()),/private/);
  after.close();
});

test('one failed reminder may retry with the same UUID, never after resolution',async t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const job=q.create({id:token(),target:'mac',goal:'test'});
  q.transition('mac',{op:'claim',id:job.id,step:0});
  const attempts=[];
  const hub=approvalHub(q,{ready:()=>true,retryMs:5,notify:async ({id})=>{
    attempts.push(id);if(attempts.length!==2)throw Error('lost');return 'receipt';
  }});
  const ch=hub.start(job);
  ch.exchange(open(Date.now()+30000));
  await delay(30);
  assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);
  assert.equal(hub.state()[0].reminder,'sent');
  const next=open(Date.now()+30000);
  ch.exchange(next);await tick();
  ch.exchange({kind:'end',key:next.key,outcome:'cancelled'});
  await delay(30);
  assert.equal(attempts.length,3);
  assert.equal(hub.history().approvalHistory[0].reminder,'failed');
  hub.close();
});

test('a reminder resolved during provider authentication is not sent',async()=>{
  const signal=AbortSignal.timeout(5000);
  let calls=0;
  const send=feishu({appId:'fixture',recipient:()=>'oc_test',secret:()=>'test',request:async (url,opts)=>{
    calls++;
    assert.equal(opts.signal,signal);
    return {ok:true,json:async()=>({code:0,tenant_access_token:'test'})};
  }});
  await assert.rejects(send({id:token(),signal,needed:()=>false,msg_type:'text',content:{text:'notice'}}));
  assert.equal(calls,1);
});

const accessCommand=({device,revision},mode)=>({id:randomUUID(),op:'configureAccess',step:revision,check:true,
  value:{mode,device,confirm:mode==='full'?'grant-future-mac-approvals':'change-mode'}});

test('approval mode is owner-only, versioned and bound to the paired device',async t=>{
  const {room,claim}=fixture(t);
  const prior=room.approvalState().access;
  assert.equal(prior.mode,'auto');
  const full=accessCommand(prior,'full');
  for(const patch of [{check:false},{value:{...full.value,confirm:'change-mode'}},
    {value:{...full.value,mode:'other'}},{value:{...full.value,device:'other'}},{extra:true}]){
    assert.throws(()=>room.owner({...full,...patch}));
  }
  room.owner(accessCommand(prior,'ask'));
  assert.throws(()=>room.owner(full));
  assert.equal(room.approvalState().access.mode,'ask');
  const {claim:offer}=await claim('tiered');
  assert.equal(offer.reviewPolicy,undefined);
  assert.equal(offer.stepPolicy.mode,'ask');
  assert.equal(offer.stepPolicy.routine,false);
});

test('Full Access excludes existing jobs and existing callbacks on switch',async t=>{
  const {room,claim}=fixture(t);
  room.owner(accessCommand(room.approvalState().access,'full'));
  const {exchange,claim:offer}=await claim();
  assert.equal(offer.stepPolicy.reason,'before-mode');
  assert.equal(offer.stepPolicy.grant,null);
  const r=open(Date.now()+60000);
  assert.equal((await exchange(r)).choice,null);
  assert.equal(room.approvalState().taskGrants.length,0);
  for (const mode of ['auto','full'])room.owner(accessCommand(room.approvalState().access,mode));
  assert.equal((await exchange({kind:'poll',key:r.key})).choice,null);
});

test('strict Mac requires an explicit step grant and its receipt before automatic replies',async t=>{
  const {room,id,claim}=fixture(t);
  const {exchange,claim:offer}=await claim('strict');
  assert.equal(offer.stepPolicy.routine,false);
  assert.equal(offer.reviewPolicy,undefined);
  const r=open(Date.now()+60000);
  await exchange(r);
  const item=room.approvalState().approvals[0];
  assert.equal(item.stepGoal,'private task');
  assert.equal(item.taskGoal,undefined);
  assert.throws(()=>room.owner({id:randomUUID(),op:'decide',step:0,check:true,value:{job:id,key:r.key,choice:'allow-task'}}));
  room.owner({id:randomUUID(),op:'decide',step:0,check:true,value:{job:id,key:r.key,choice:'allow-step'}});
  assert.equal((await exchange({kind:'poll',key:r.key})).choice,'allowed-once');
  const shell={...open(Date.now()+60000),tool:'bash',args:'{"command":"pwd"}'};
  assert.equal((await exchange(shell)).choice,null);
  await exchange({kind:'end',key:r.key,outcome:'allowed-once'});
  assert.equal((await exchange({kind:'poll',key:shell.key})).choice,'allowed-once');
  const grant=room.approvalState().taskGrants[0];
  assert.equal(grant.scope,'step');
  room.owner({id:randomUUID(),op:'decide',step:0,check:true,value:{job:id,key:grant.key,choice:'revoke-task'}});
  assert.equal((await exchange({kind:'poll',key:shell.key})).choice,'rejected');
});

test('Full Access survives restart for same owner and pair, stops on downgrade or re-pair',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const dir=mkdtempSync(tmpdir()+'/room-modes-');
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const make=()=>host({db:dir+'/queue.sqlite',principal:()=>'owner',waitMs:0,capacity:()=>({pauseBackground:true}),send:async()=> 'ok'});
  let room=make();
  t.after(()=>{room.close();rmSync(dir,{recursive:true,force:true})});
  const pair={op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')};
  room.owner(pair);
  const command=accessCommand(room.approvalState().access,'full');
  const call=data=>room.device(envelope(privateKey,{protocol,...data}));
  await assert.rejects(call(command));
  room.owner(command);room.close();room=make();
  assert.equal(room.approvalState().access.mode,'full');
  await delay(10);
  const {id}=room.create({id:randomUUID(),target:'mac',goal:'【逐项审批】text cannot set policy'});
  const {claim,exchange}=await signedClaim(call,id);
  assert.equal(claim.stepPolicy.grant,'full');
  assert.equal(claim.stepPolicy.active,true);
  const req={...open(Date.now()+60000),tool:'job_kill',args:'{"job_id":"demo"}'};
  assert.equal((await exchange(req)).choice,'allowed-once');
  await exchange({kind:'end',key:req.key,outcome:'allowed-once'});
  assert.equal(room.approvalState().approvalHistory[0].decision,'full');
  const hidden={...open(Date.now()+60000),tool:null,args:null};
  assert.equal((await exchange(hidden)).choice,null);
  room.owner(accessCommand(room.approvalState().access,'ask'));
  assert.equal(room.approvalState().taskGrants.length,0);
  assert.equal((await exchange(open(Date.now()+60000))).choice,null);
  room.owner({op:'cancel',value:id,step:0,check:true});
  room.owner(accessCommand(room.approvalState().access,'full'));
  room.owner({op:'unpair'});room.owner(pair);
  assert.equal(room.approvalState().access.mode,'auto');
  assert.throws(()=>room.owner(command));
});
