import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {envelope} from '../src/auth.mjs';
import {host} from '../src/host.mjs';
import {once,init} from '../src/mac.mjs';
import {dsh} from '../src/agent.mjs';
import {describe} from '../src/control.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {approvalHub,displayable} from '../src/server/approval-hub.mjs';
import {approvalsFor} from '../src/execution/approval-client.mjs';
import {Queue} from '../src/persistence/queue.mjs';

const token=()=>randomUUID().replaceAll('-','');
const decision=(a,choice='allowed-once')=>({op:'decide',id:randomUUID(),check:true,step:a.step,
  value:{job:a.job,key:a.key,choice}});
const open=()=>({kind:'open',key:token(),tool:'files.write',args:'{"path":"report.md"}',deadline:Date.now()+30000});
function interaction(sessionId,respond,id=token()) {
  return {sessionId,kind:'approval',interactionId:id,rpcId:token(),respond,
    payload:{type:'approval/requested',sessionId,approvalId:id,toolName:'files.write',callId:'call-1'},
    toolCall:{name:'files.write',callId:'call-1',arguments:'{"path":"report.md"}'}};
}
async function until(fn) {
  for (let n=0;n<500;n++) {if(fn())return;await wait(10);}
  assert.fail('timed out');
}
async function fixture(t,server) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'approval-')));
  const pair=await init(root), key=await readFile(join(root,'device.pem'));
  const sent=[];
  const room=host({db:join(root,'test.sqlite'),waitMs:0,root,principal:()=> 'test',
    capacity:()=>({pauseBackground:false}),server,send:async msg=>{sent.push(msg);return 'ack';}});
  room.owner({op:'pair',value:pair.publicKey});
  const call=body=>room.device(envelope(key,body));
  t.after(async()=>{room.close();await rm(root,{recursive:true,force:true})});
  return {root,room,sent,call};
}

test('owner decisions stay bound to simultaneous server and signed Mac sessions',async t=>{
  const accepted=[],requests=[];
  function run(target,job,approval,signal) {
    const session=target+'-session';
    const adapter={createSession:async()=>session,
      async ask(id,prompt,opts){
        const answer=Promise.withResolvers();
        const e=interaction(id,async result=>{
          accepted.push(result.value);
          setImmediate(()=>answer.resolve('{"op":"finish","text":"completed"}'));
          return {accepted:true};
        });
        requests.push(e);
        opts.onInteraction(e);
        opts.onInteraction({...e,recovered:true});
        return answer.promise;
      }};
    return dsh(adapter,'/tmp',signal,undefined,{approval})(job);
  }
  const {root,room,call,sent}=await fixture(t,(job,exchange)=>run('server',job,exchange));
  room.create({id:'mac',goal:'first',target:'mac'});
  room.create({id:'server',goal:'second',target:'server'});
  const work=once({call,root,state:root,output:root,heartbeatMs:100,
    ask:(job,out,signal,update,prepare,exchange)=>run('mac',job,exchange,signal)});
  await until(()=>room.state().approvals.length===2&&sent.length===2);
  const state=room.state();
  assert.ok(state.jobs.every(j=>j.state==='running'));
  assert.match(describe(state),/待审批 2 项/);
  assert.doesNotMatch(JSON.stringify(sent)+describe(state),/report\.md|files\.write/);
  for (const e of requests) assert.ok(!JSON.stringify(state).includes(e.interactionId));
  const mac=state.approvals.find(a=>a.target==='mac'),server=state.approvals.find(a=>a.target==='server');
  assert.equal(mac.args,'{"path":"report.md"}');
  assert.throws(()=>room.owner({...decision(mac),check:false}));
  assert.throws(()=>room.owner(decision({...mac,key:server.key})));
  assert.throws(()=>room.owner({...decision(mac),step:1}));
  assert.throws(()=>room.owner(decision(mac,'allow-always')));
  assert.match(room.owner(decision(mac)),/等待/);
  assert.throws(()=>room.owner(decision(mac,'rejected')));
  assert.equal(accepted.length,0);
  room.owner(decision(server,'rejected'));
  await work;
  await until(()=>room.state().jobs.every(j=>j.state==='done'));
  assert.equal(sent.length,4);
  assert.deepEqual(accepted.map(v=>[v.sessionId,v.outcome]).sort(),[
    ['mac-session','allowed-once'],['server-session','rejected']]);
  for(const a of accepted) assert.ok(requests.some(e=>e.sessionId===a.sessionId&&e.interactionId===a.approvalId));
  assert.deepEqual(room.state().approvals,[]);
  assert.ok(room.state().jobs.every(j=>j.approvalTiming.waitMs>0 &&
    j.approvalTiming.outcome===(j.target==='mac'?'allowed-once':'rejected')));
  assert.throws(()=>room.owner(decision(mac)));
});

test('unsupported receivers cannot subscribe or claim a queued approval session',async t=>{
  const {room,call}=await fixture(t);
  const {id}=room.create({id:'queued',target:'mac',goal:'work'});
  const claim={op:'claim',protocol,id,step:0,capabilities:receiverApprovals('host')};
  for(const text of ['xl2/2.16.0/host/ready','xl3/2.2.0/host/ready','xl3/2.15.99/host/ready','xl3/2.17.0/host/ready']){
    await assert.rejects(call({op:'poll',text}),/unsupported receiver/);
    await assert.rejects(call(claim),/receiver must poll before claim/);
    assert.deepEqual(room.approvalState().stepPolicies,[]);
  }
  const poll=await call({op:'poll',text:hello('host',true)});
  assert.equal(poll.job.id,id);
  await assert.rejects(call({...claim,protocol:2}));
  const current=await call(claim);
  assert.equal(current.stepPolicy.routine,true);
  assert.match(current.approvalLease,/^[a-f0-9]{32}$/);
});

test('headless and diagnostic claims never receive interactive leases',async t=>{
  const {room,call}=await fixture(t);
  for(const mode of ['headless','host']){
    const diagnostic=mode==='host';
    const {id}=room.create({id:'job-'+mode,target:'mac',goal:diagnostic?'连接检查':'status',diagnostic});
    const poll=await call({op:'poll',text:hello(mode,true)});
    assert.equal(poll.job.id,id);
    const claim=await call({protocol,op:'claim',id,step:0,capabilities:receiverApprovals(mode)});
    assert.equal(claim.state,'running');
    assert.equal(claim.approvalLease,undefined);
    assert.equal(claim.stepPolicy,undefined);
    await assert.rejects(call({protocol,op:'approval',id,step:0,lease:token(),request:open()}));
    room.owner({op:'cancel',value:id,step:0});
  }
});

test('immutable approval, duplicate transport, scope, cancellation, no owner decision via device',async t=>{
  const {room,call,sent}=await fixture(t);
  const {id}=room.create({id:'job',target:'mac',goal:'work'});
  await call({op:'poll',text:hello('host',true)});
  const ref={protocol,id,step:0};
  const {approvalLease:lease}=await call({...ref,op:'claim',capabilities:receiverApprovals('host')});
  const request=open(), data={...ref,op:'approval',lease,request};
  await assert.rejects(call({...data,protocol:2}));
  await assert.rejects(call({...data,lease:token()}));
  await assert.rejects(call({...data,step:1}));
  await assert.rejects(call({...data,request:{...request,choice:'allowed-once'}}));
  const opened=await call(data);
  assert.equal(opened.choice,null);
  assert.deepEqual(await call(data),opened);
  await assert.rejects(call({...data,request:{...request,args:'{}'}}));
  const [a]=room.state().approvals;
  await assert.rejects(call({...decision(a),protocol}));
  assert.equal(sent.length,1);
  room.owner(decision(a));
  room.owner({op:'cancel',value:id,step:0});
  await assert.rejects(call(data));
  assert.deepEqual(room.state().approvals,[]);
  assert.equal(room.state().jobs[0].state,'cancelled');
});

test('deadline rejects even a queued allowance, overlapping wait is counted once and restart cannot replay it',t=>{
  let now=Date.now();
  const q=new Queue(':memory:',()=>now);
  t.after(()=>q.close());
  const j=q.create({id:token(),goal:'work',target:'mac'});
  q.transition('mac',{id:j.id,step:0,op:'claim'});
  const opts={ready:()=>true};
  const hub=approvalHub(q,opts), channel=hub.start(j);
  const a={...open(),deadline:now+5000}, b={...open(),deadline:now+6000};
  now+=1000;channel.exchange(a);
  now+=1000;channel.exchange(b);
  const items=hub.state(q.recent());
  hub.decide(decision(items[0]));
  now+=3000;
  assert.equal(channel.exchange({kind:'poll',key:a.key}).choice,'rejected');
  assert.throws(()=>hub.decide(decision(items[0])));
  channel.exchange({kind:'end',key:a.key,outcome:'rejected'});
  assert.equal(channel.exchange(a).closed,true);
  const jobs=q.recent();hub.state(jobs);
  assert.equal(jobs[0].approvalTiming.waitMs,4000);
  assert.equal(jobs[0].approvalTiming.activeMs,1000);
  hub.decide(decision(items[1]));
  hub.close();
  const restarted=approvalHub(q,opts);
  assert.deepEqual(restarted.state(q.recent()),[]);
  assert.throws(()=>restarted.decide(decision(items[1])));
  assert.equal(q.get(j.id).state,'running');
  assert.ok(!JSON.stringify(q.db.prepare('SELECT * FROM approval_log').all()).includes('report.md'));
});

test('sensitive or mismatched operations never cross the wire and cannot be approved',async()=>{
  assert.equal(displayable('files.write','{"path":"report.md"}'),true);
  for (const text of ['{"path":".env"}','{"secret":"test"}','{"a":"\\u202e"}','{"path":"'+ 'x'.repeat(3400)+'"}','[1]'])
    assert.equal(displayable('files.write',text),false);
  const wire=[],answers=[];
  const c=approvalsFor({session:'s',signal:new AbortController().signal,job:{expires:Date.now()+100000},
    exchange:e=>{wire.push(e);return {...e,choice:'allowed-once'}}});
  const e=interaction('s',r=>{answers.push(r.value.outcome);return {accepted:true}});
  e.toolCall.callId='unrelated';
  c.onInteraction(e);await until(()=>answers.length>0);
  assert.equal(wire[0].tool,null);assert.equal(wire[0].args,null);
  assert.deepEqual(answers,['rejected']);
  c.close();
});

test('lost contact forces a single local rejection, never a late grant',async()=>{
  const blocked=Promise.withResolvers(),answers=[];
  const c=approvalsFor({session:'s',signal:new AbortController().signal,job:{expires:Date.now()+100000},
    windowMs:50,exchange:data=>data.kind==='open'?blocked.promise:undefined});
  const e=interaction('s',r=>{answers.push(r.value.outcome);return {accepted:true}});
  c.onInteraction(e);
  await until(()=>answers.length===1);
  blocked.resolve({choice:'allowed-once'});
  c.onInteraction(e);
  await wait(20);c.close();
  assert.deepEqual(answers,['rejected']);
});

test('native resolution wins the race with a pending remote allowance',async()=>{
  const sent=[],answers=[],gate=Promise.withResolvers();
  const c=approvalsFor({session:'s',signal:new AbortController().signal,job:{expires:Date.now()+100000},
    exchange:r=>{sent.push(r);return r.kind==='open'?gate.promise:null}});
  const e=interaction('s',r=>answers.push(r));
  c.onInteraction({...e,sessionId:'other'});
  assert.equal(sent.length,0);
  c.onInteraction(e);
  c.onInteractionResolved({...e,outcome:'rejected'});
  gate.resolve({...sent[0],choice:'allowed-once'});
  await c.drain();c.close();
  assert.deepEqual(answers,[]);
  assert.equal(sent.at(-1).outcome,'rejected');
});

test('a turn ending before its receipt does not manufacture an uncertain outcome',async()=>{
  const receipt=Promise.withResolvers(),calls=[];
  const c=approvalsFor({session:'s',signal:new AbortController().signal,job:{expires:Date.now()+100000},
    exchange:r=>{calls.push(r);return {...r,choice:'allowed-once'}}});
  const e=interaction('s',()=>receipt.promise);
  c.onInteraction(e);
  await wait(5);c.close();
  const finished=c.drain();
  receipt.resolve({accepted:true});
  await finished;
  assert.equal(calls.at(-1).outcome,'allowed-once');
});
test('missing receipt cannot authorize a retry or change a previous outcome',async()=>{
  const calls=[],results=[];
  const c=approvalsFor({session:'s',signal:new AbortController().signal,job:{expires:Date.now()+100000},
    exchange:r=>{calls.push(r);return {...r,choice:'allowed-once'}}});
  const e=interaction('s',r=>{results.push(r.value.outcome);throw Error('connection lost')});
  c.onInteraction(e);
  await until(()=>calls.length===2);
  c.onInteraction(e);
  c.close();await c.drain();
  assert.deepEqual(results,['allowed-once']);
  assert.equal(calls.at(-1).outcome,'unconfirmed');
});
test('a hidden action can be rejected only, and a stale endpoint cannot be approved',t=>{
  let now=Date.now();
  const q=new Queue(':memory:',()=>now);
  t.after(()=>q.close());
  const j=q.create({id:token(),goal:'work',target:'mac'});
  q.transition('mac',{id:j.id,step:0,op:'claim'});
  const hub=approvalHub(q,{ready:()=>true}), channel=hub.start(j);
  const hidden={...open(),tool:null,args:null};
  channel.exchange(hidden);
  const [item]=hub.state(q.recent());
  assert.throws(()=>hub.decide(decision(item)));
  hub.decide(decision(item,'rejected'));
  const a=open();
  channel.exchange(a);
  now+=16000;
  const stale=hub.state(q.recent())[1];
  assert.equal(stale.connected,false);
  assert.throws(()=>hub.decide(decision(stale)));
  channel.exchange({kind:'poll',key:a.key});
  assert.ok(hub.decide(decision(stale)));
  hub.close();
});

test('extended details are visible only after all signed parts and retry safely across UTF-8 boundaries',async t=>{
  const {room,call}=await fixture(t);
  const {id}=room.create({id:'long',target:'mac',goal:'long test'});
  await call({op:'poll',text:hello('host',true)});
  const ref={protocol,id,step:0};
  const {approvalLease:lease,approvalDetails}=await call({...ref,op:'claim',capabilities:receiverApprovals('host')});
  assert.equal(approvalDetails,1);
  const requests=[],replies=[];
  let retried=false,opened=false;
  const exchange=async request=>{
    const send=r=>call({...ref,op:'approval',lease,request:r});
    requests.push(request.kind);
    const response=await send(request);
    if(request.kind==='part'){
      assert.equal(room.state().approvals.length,0);
      if(request.index===0 && !retried){
        const {key,digest}=request;
        await assert.rejects(send({...request,chunk:Buffer.alloc(12288,1).toString('base64')}));
        await assert.rejects(send({kind:'details',key,digest,tool:'read',deadline:Date.now()+9000}));
        retried=true;
        throw Error('lost chunk acknowledgement');
      }
    }
    if(request.kind==='details'&&!opened){
      opened=true;
      await assert.rejects(send({...request,tool:'other'}));
      throw Error('lost final acknowledgement');
    }
    return response;
  };
  const c=approvalsFor({session:'s',job:{expires:Date.now()+120000},signal:new AbortController().signal,
    interval:5,exchange,details:true});
  t.after(()=>c.close());
  const e=interaction('s',r=>{replies.push(r.value.outcome);return {accepted:true}});
  const args=JSON.stringify({path:'长文件',content:'😀文\\'.repeat(10200)+'END'});
  e.toolCall.arguments=args;
  c.onInteraction(e);
  await until(()=>room.state().approvals.length===1 && requests.filter(s=>s==='details').length===2);
  const [a]=room.state().approvals;
  assert.equal(a.args,args);
  assert.equal(replies.length,0);
  assert.equal(requests.filter(s=>s==='part').length,Math.ceil(Buffer.byteLength(args)/12288)+1);
  room.owner(decision(a));
  await until(()=>replies.length===1);
  await c.drain();
  assert.deepEqual(replies,['allowed-once']);
  assert.equal(room.approvalState().approvals.length,0);
  assert.ok(!JSON.stringify(room.approvalState()).includes('长文件'));
});
test('hidden reason codes do not carry raw arguments and never allow a positive reply',async()=>{
  for(const [raw,reason] of [
    [undefined,'unverified'],['{','invalid'],[JSON.stringify({x:'z'.repeat(98304)}),'oversize'],
    [JSON.stringify({path:'.env',x:'z'.repeat(4096)}),'protected']
  ]){
    const sent=[],accepted=[];
    const c=approvalsFor({session:'s',job:{expires:Date.now()+120000},signal:new AbortController().signal,details:true,
      exchange:r=>{sent.push(r);return {...r,choice:'allowed-once'}}});
    const e=interaction('s',r=>{accepted.push(r.value.outcome);return {accepted:true}});
    e.toolCall.arguments=raw;
    c.onInteraction(e);
    await until(()=>accepted.length===1);
    c.close();await c.drain();
    assert.deepEqual(accepted,['rejected']);
    assert.equal(sent[0].kind,'open');
    assert.equal(sent[0].reason,reason);
    assert.equal(sent[0].tool,null);assert.equal(sent[0].args,null);
    assert.ok(!JSON.stringify(sent).includes('zzzz'));
  }
});

test('a path outside routine edits is still a fully visible single operation',()=>{
  for (const file_path of ['~/.dsh/skills/sample/SKILL.md','backup/settings.md','.local/share/readme.md'])
    assert.ok(displayable('write',JSON.stringify({file_path,content:'revision'})));
});
test('private decisions require a matching explicit receipt and an unchanged original',async()=>{
  for (const scenario of ['approved','ordinary','changed','invalid','native','cancel','tooLarge']){
    const answers=[],wire=[],abort=new AbortController();
    const c=approvalsFor({session:'s',job:{expires:Date.now()+60000},signal:abort.signal,
      details:true,ownerReview:true,interval:10,exchange:data=>{
        wire.push(data);
        if(data.kind==='end')return {key:data.key,closed:true};
        return {key:data.key,deadline:started+10000,choice:data.kind==='open'?null:'allowed-once',
          reviewed:scenario!=='ordinary'};
      }});
    const started=Date.now(),e=interaction('s',reply=>{answers.push(reply.value.outcome);return {accepted:true}});
    e.toolCall.arguments=scenario==='invalid'?'[':JSON.stringify({secret:'private-canary',data:scenario==='tooLarge'?'q'.repeat(100000):''});
    c.onInteraction(e);
    if(scenario==='changed')e.toolCall.arguments='{}';
    if(scenario==='cancel')abort.abort();
    if(scenario==='native')c.onInteractionResolved({sessionId:'s',kind:'approval',interactionId:e.interactionId,outcome:'allowed-once'});
    await until(()=>wire.some(v=>v.kind==='end'));
    c.close();await c.drain();
    assert.equal(wire[0].review,scenario==='invalid'?undefined:'write');
    assert.equal(wire[0].args,null);
    assert.ok(!JSON.stringify(wire).includes('private-canary'));
    assert.deepEqual(answers,scenario==='native'?[]:[['approved','tooLarge'].includes(scenario)?'allowed-once':'rejected']);
  }
});

test('local automation only flags live immutable calls, never sends protected arguments',async()=>{
  for(const [args,eligible] of [
    [{file_path:'backup/guide.md',content:'About token counts'},true],
    [{file_path:'doc.md',content:'draft '.repeat(20000)},true],
    [{file_path:'.env',content:'confidential'},false],
    [{secret:'private-canary'},false],[{content:'api_key=private-canary'},false],
    [{content:'x\u202e'},false]
  ]){
    const wire=[],answers=[];
    const capture={live:true,name:'files.write',args:Object.freeze(args)};
    const c=approvalsFor({session:'s',job:{expires:Date.now()+60000},signal:new AbortController().signal,
      details:true,ownerReview:true,calls:new Map([['call-1',capture]]),
      exchange:d=>{wire.push(d);return {key:d.key,deadline:d.deadline,choice:'rejected',closed:d.kind==='end'}}});
    const e=interaction('s',reply=>{answers.push(reply.value.outcome);return {accepted:true}});
    e.toolCall.arguments=JSON.stringify(args);
    c.onInteraction(e);
    await until(()=>answers.length===1);
    c.close();await c.drain();
    assert.equal(!!wire[0].verified,eligible);
    assert.equal(wire[0].args,null);
    assert.equal(wire[0].tool,null);
    assert.deepEqual(answers,['rejected']);
  }
});

test('bounded audit records retain operation and receipt without document bodies or local identifiers',async t=>{
  const q=new Queue(':memory:');
  const hub=approvalHub(q,{ready:()=>true,ownerReview:true});
  t.after(()=>{hub.close();q.close()});
  const j=q.create({id:token(),goal:'补全说明',target:'mac'}),id=j.id;
  q.transition('mac',{id,step:0,op:'claim'});
  const channel=hub.start(q.get(id));
  const o={...open(),tool:'write',args:JSON.stringify({file_path:'backup/guide.md',content:'body-canary'})};
  channel.exchange(o);
  hub.decide(decision(hub.state()[0]));
  channel.exchange({kind:'poll',key:o.key});
  channel.exchange({kind:'end',key:o.key,outcome:'allowed-once'});
  const r=hub.historyFor({job:id,step:0,target:'mac'}).rows[0];
  assert.equal(r.audit.request,'补全说明');
  assert.equal(r.audit.action,'write');
  assert.match(r.audit.summary,/backup\/guide.md/);
  assert.equal(r.decision,'once');
  assert.ok(r.decidedAt>=r.opened && r.decidedAt<=r.ended);
  assert.ok(!JSON.stringify(q.one('SELECT audit FROM approval_log')).includes('body-canary'));
  assert.ok(!JSON.stringify(r).includes(o.key));
});

test('one privacy classifier for keyword documentation, protected values and CRLF audit text',async()=>{
  const {locallyVerifiable}=await import('../src/domain/privacy.mjs');
  const {auditSnapshot}=await import('../src/domain/approval-audit.mjs');
  for(const content of ['private_key=demo','credential=sample','run --api-key fixture','--private-key test','secret: abc']){
    assert.equal(locallyVerifiable('write',JSON.stringify({content})),false);
    assert.equal(displayable('write',JSON.stringify({content})),false);
  }
  const goal='check\r\n8c31dce6-53d9-44aa-9593-22f18792899c';
  const record=auditSnapshot(goal,{tool:'bash',args:'{"command":"echo user-input"}'});
  assert.equal(record.request,goal.replace('\r\n',' '));
  assert.doesNotMatch(record.summary,/user-input/);
});
