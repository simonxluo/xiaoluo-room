import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from '../src/mac.mjs';
import {dsh} from '../src/agent.mjs';
import {approvalsFor} from '../src/execution/approval-client.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {approvalVersion} from '../src/features.mjs';

function interaction(respond) {
  return {kind:'approval',sessionId:'local',interactionId:'request',rpcId:'rpc',respond,
    payload:{type:'approval/requested',sessionId:'local',approvalId:'request',callId:'call',toolName:'write'},
    toolCall:{name:'write',callId:'call',arguments:'{"path":"sample.txt"}'}};
}
const harness={
  createSession:async()=>'local',
  async ask(id,prompt,opts) {
    if (!opts.onInteraction) return '{"op":"finish","text":"No approval channel"}';
    const answer=Promise.withResolvers();
    opts.onInteraction(interaction(r=>{
      answer.resolve(JSON.stringify({op:'finish',text:r.value.outcome}));
      return {accepted:true};
    }));
    return answer.promise;
  }
};
async function run(t,offer,{mode='host',version=approvalVersion,budget,lease='d'.repeat(32),minutes=60,answerAfter}={}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'window-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const expires=Date.now()+minutes*60000;
  const job={id:'a'.repeat(32),step:0,target:'mac',goal:'test',expires,
    approvalWindowMs:60*60000}; // A field in the offer is never a grant.
  const opened=[];
  let result;
  const call=async e=>{
    if (e.op==='poll') {
      assert.equal(e.text,hello(mode,true));
      return {protocol,job,approvalCapabilities:1};
    }
    assert.equal(e.protocol,protocol);
    if (e.op==='claim') {
      assert.deepEqual(e.capabilities,receiverApprovals(mode));
      return {protocol,state:'running',approvalVersion:version,
        approvalLease:lease,approvalWindowMs:offer,approvalBudgetMs:budget};
    }
    if (e.op==='approval') {
      if (e.request.kind==='open') {
        opened.push(e.request.deadline);
        if (answerAfter) {
          t.mock.timers.tick(answerAfter);
          return {...e.request,choice:'allowed-once'};
        }
      }
      return {...e.request,choice:'rejected'};
    }
    if (e.op==='finish') result=e.text;
    return {state:'done',protocol};
  };
  const start=Date.now();
  await once({call,root,state:root,output:root,mode,
    ask:(job,out,signal,update,prepare,approval,approvalWindowMs)=>
      dsh(harness,root,signal,update,{prepare,approval,approvalWindowMs})(job,out)});
  return {start,end:Date.now(),expires,opened,result};
}
function checkWindow({start,end,opened,result},ms) {
  assert.equal(result,'rejected');
  assert.equal(opened.length,1);
  assert.ok(opened[0]>=start+ms && opened[0]<=end+ms);
}

test('interactive Mac requires a valid per-claim budget for configurable approval windows',async t=>{
  for (const [minutes,count] of [[30,1],[240,6]]) {
    const ms=minutes*60000;
    checkWindow(await run(t,ms,{budget:ms*count}),ms);
  }
  const windowMs=45*60000;
  for (const mode of ['local','host']) checkWindow(await run(t,windowMs,{mode,budget:windowMs*2}),windowMs);
  for (const budget of [undefined,0,windowMs-1,windowMs*7,String(windowMs)])
    checkWindow(await run(t,windowMs,{budget}),300000);
});

test('interactive Mac keeps its short timer for invalid windows with or without a budget',async t=>{
  for (const mode of ['local','host']) {
    checkWindow(await run(t,15*60000,{mode}),300000);
    for (const offer of [15*60000,29*60000,241*60000,'1800000'])
      checkWindow(await run(t,offer,{mode,budget:offer*2}),300000);
  }
  for (const offer of [undefined,0,3600000])
    checkWindow(await run(t,offer),300000);
});

test('approval hub rejects a fifteen minute Mac window with or without a budget',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const hub=approvalHub(q,{ready:()=>true});
  const job=q.create({id:'a'.repeat(32),target:'mac',goal:'test'});
  assert.throws(()=>hub.start(job,15*60000));
  assert.throws(()=>hub.start(job,15*60000,30*60000));
});

test('an offered window cannot replace an interactive approval lease',async t=>{
  for (const opts of [{mode:'headless'},{lease:''},{version:2}]) {
    const {opened,result}=await run(t,30*60000,{...opts,budget:30*60000});
    assert.deepEqual(opened,[]);
    assert.equal(result,'No approval channel');
  }
});

test('short jobs still reserve execution and terminal report time',async t=>{
  const {opened,expires}=await run(t,undefined,{minutes:4});
  assert.deepEqual(opened,[expires-45000-10000]);
});

test('a late reply requires a negotiated window and fails at its deadline',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
  const windowMs=30*60000;
  assert.equal((await run(t,15*60000,{answerAfter:360000})).result,'rejected');
  assert.equal((await run(t,windowMs,{budget:windowMs,answerAfter:360000})).result,'allowed-once');
  assert.equal((await run(t,windowMs,{budget:windowMs,answerAfter:windowMs})).result,'rejected');
});

test('local server approvals keep their original five minute window',async()=>{
  const opened=[];
  const start=Date.now();
  await dsh(harness,'/tmp',undefined,undefined,{approvalWindowMs:30*60000,approval:request=>{
    if (request.kind==='open') opened.push(request.deadline);
    return {...request,choice:'rejected'};
  }})({target:'server',id:'b'.repeat(32),goal:'test',expires:start+3600000});
  assert.equal(opened.length,1);
  assert.ok(opened[0]>=start+300000 && opened[0]<=Date.now()+300000);
});

test('shortened deadline rejects locally even if the next poll never returns',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
  const answers=[],signal=new AbortController().signal;
  const client=approvalsFor({session:'local',job:{expires:Date.now()+3600000},signal,
    windowMs:30*60000,interval:60000,exchange:req=>({key:req.key,deadline:Date.now()+5000,choice:null})});
  client.onInteraction(interaction(r=>{answers.push(r.value.outcome);return {accepted:true}}));
  await Promise.resolve();
  t.mock.timers.tick(4999);
  assert.deepEqual(answers,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(answers,['rejected']);
  client.close();
  await client.drain();
});
