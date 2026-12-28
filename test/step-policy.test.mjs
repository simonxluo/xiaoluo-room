import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {host} from '../src/host.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {once} from '../src/mac.mjs';
import {instruction} from '../src/agent.mjs';

const key=()=>randomUUID().replaceAll('-','');
function fixture(t,options={}){
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const room=host({db:':memory:',principal:()=> 'owner',waitMs:0,send:async()=> 'receipt',
    capacity:()=>({pauseBackground:true}),...options});
  t.after(()=>room.close());
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const state=()=>room.approvalState();
  const create=()=>room.create({id:key(),target:'mac',goal:'test'});
  const call=data=>room.device(envelope(privateKey,data));
  const set=mode=>{
    const {revision,device}=state().access;
    return room.owner({id:key(),op:'configureAccess',step:revision,check:true,
      value:{device,mode,confirm:mode==='full'?'grant-future-mac-approvals':'change-mode'}});
  };
  const poll=(text=hello('host',true))=>call({op:'poll',text});
  const claim=(id,capabilities)=>call({op:'claim',protocol,id,step:0,capabilities});
  return {state,create,call,set,poll,claim,room};
}
async function tmp(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'step-policies-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return {root,state:root,output:root};
}

test('idle receiver reports local policy once per negotiated change, never sets owner access',async t=>{
  const f=fixture(t),ops=[];
  const call=d=>{ops.push(d.op);return f.call(d)};
  const opts={call,approvalMode:'strict'};
  assert.equal(await once(opts),false);
  await once(opts);
  assert.deepEqual(ops,['poll','approvalCapabilities','poll']);
  assert.deepEqual(f.state().worker.approvalCapabilities,{policy:'strict',maxPending:8,maxTotal:null,detailsBytes:98304});
  await once({...opts,approvalMode:'tiered'});
  assert.equal(f.state().worker.approvalCapabilities.policy,'tiered');
  assert.equal(f.state().access.mode,'auto');
  await f.poll(hello('local',true));
  assert.equal(f.state().worker.approvalCapabilities,undefined);
  await once({call,mode:'local'});
  assert.deepEqual(f.state().worker.approvalCapabilities,{policy:'native',maxPending:8,maxTotal:null,detailsBytes:3000});
  const {id}=f.create();
  const local=await f.claim(id,receiverApprovals('local'));
  assert.equal(local.stepPolicy.native,true);
  assert.equal(local.stepPolicy.routine,null);
  f.room.owner({op:'cancel',value:id,step:0});
  await once({call,mode:'headless'});
  assert.equal(f.state().worker.approvalCapabilities.policy,'none');
});

test('an idle tiered report cannot enable routine approvals on a claim without capabilities',async t=>{
  const f=fixture(t);
  await once({call:f.call,approvalMode:'tiered'});
  const {id}=f.create();
  const ops=[];
  const call=async data=>{
    ops.push(data.op);
    assert.ok(!Object.hasOwn(data,'capabilities'));
    const reply=await f.call(data);
    if(data.op==='poll'){
      assert.equal(reply.job.id,id);
      assert.equal(reply.reportedPolicy,'tiered');
      delete reply.approvalCapabilities;
    }
    return reply;
  };
  await once({...await tmp(t),call,ask:async job=>{
    assert.equal(job.stepPolicy,undefined);
    assert.equal(job.reviewPolicy,undefined);
    assert.equal(f.state().stepPolicies[0].routine,false);
    return {op:'finish',text:'ok'};
  }});
  assert.ok(ops.includes('finish'));
  assert.deepEqual(f.state().stepPolicies,[]);
});

test('a rejected poll cannot establish approval capabilities or a step policy',async t=>{
  const f=fixture(t),{id}=f.create();
  const capabilities=receiverApprovals('host','tiered');
  await assert.rejects(f.poll('xl'+protocol+'/2.15.99/host/ready'),/unsupported receiver/);
  await assert.rejects(f.call({op:'approvalCapabilities',protocol,capabilities}));
  await assert.rejects(f.claim(id,capabilities),/receiver must poll/);
  assert.equal(f.state().worker,null);
  assert.deepEqual(f.state().stepPolicies,[]);
  assert.deepEqual(f.state().taskGrants,[]);
  assert.equal((await f.poll()).job.id,id);
  assert.equal((await f.claim(id,capabilities)).reviewPolicy,1);
});

test('invalid capability reports leave the job claimable and do not alter access',async t=>{
  const f=fixture(t),{id}=f.create();
  assert.equal((await f.poll()).approvalCapabilities,1);
  const caps=receiverApprovals('host','tiered');
  for(const extra of [{mode:'full'},{policy:'full'},{maxPending:10},{maxTotal:24},{detailsBytes:0}]){
    await assert.rejects(f.claim(id,{...caps,...extra}));
    await assert.rejects(f.call({op:'approvalCapabilities',protocol,capabilities:{...caps,...extra}}));
    assert.equal(f.state().access.mode,'auto');
    assert.deepEqual(f.state().stepPolicies,[]);
  }
  assert.equal((await f.claim(id,caps)).reviewPolicy,1);
});

test('active claim reflects the receiver setting and mode, not suggested prompt text',async t=>{
  for(const mode of ['auto','ask','full'])for(const approvalMode of ['strict','tiered']){
    const f=fixture(t);
    if(mode!=='auto')f.set(mode);
    const {id}=f.create();
    const routine=mode!=='ask' && approvalMode==='tiered';
    let observed;
    await once({...await tmp(t),call:f.call,approvalMode,ask:async job=>{
      observed={job,policy:f.state().stepPolicies[0]};
      return {op:'finish',text:'ok'};
    }});
    const {job,policy}=observed;
    assert.equal(job.reviewPolicy,routine?1:undefined);
    assert.deepEqual(policy,job.stepPolicy);
    assert.deepEqual(policy,{job:id,step:0,target:'mac',mode,routine,grant:mode==='full'?'full':null,active:mode==='full',reason:null});
    const prompt=instruction({...job,tiered:routine},undefined,true);
    assert.equal(prompt.includes('Full Access'),mode==='full');
    assert.doesNotMatch(prompt,/需单独确认/);
    assert.deepEqual(f.state().stepPolicies,[]);
  }
});

test('earlier task stays outside Full Access and live step changes are visible',async t=>{
  const f=fixture(t);
  const early=f.create();
  f.set('full');
  await f.poll();
  const caps=receiverApprovals('host','tiered');
  const old=await f.claim(early.id,caps);
  assert.equal(old.stepPolicy.reason,'before-mode');
  assert.equal(old.stepPolicy.grant,null);
  f.room.owner({op:'cancel',value:early.id,step:0});
  for(const scenario of ['unconfirmed','changed','revoked']){
    const {id}=f.create();
    await f.poll();
    const {approvalLease:lease}=await f.claim(id,caps);
    const exchange=request=>f.call({id,step:0,lease,op:'approval',protocol,request});
    const grant=f.state().taskGrants[0];
    assert.equal(grant.scope,'full');
    if(scenario==='changed')f.set('ask');
    else if(scenario==='revoked')f.room.owner({id:key(),op:'decide',step:0,check:true,
      value:{job:id,key:grant.key,choice:'revoke-task'}});
    else{
      const r=await exchange({kind:'open',key:key(),tool:'job_list',args:'{}',deadline:Date.now()+30000});
      assert.equal(r.choice,'allowed-once');
      await exchange({kind:'end',key:r.key,outcome:'unconfirmed'});
    }
    const [p]=f.state().stepPolicies;
    assert.equal(p.reason,scenario);
    assert.equal(p.grant,null);
    assert.equal(p.active,false);
    assert.equal(p.mode,'full');
    assert.equal(f.state().access.mode,scenario==='changed'?'ask':'full');
    f.room.owner({op:'cancel',value:id,step:0});
    if(scenario==='changed')f.set('full');
  }
});

test('only acknowledged system protection isolates a refusal under Full Access',async t=>{
  const f=fixture(t);
  f.set('full');
  for (const [reason,outcome,keep] of [['protected','rejected',true],['protected','unconfirmed',false],
      ['protected','allowed-once',false],['unverified','rejected',false],[null,'rejected',false]]) {
    const {id}=f.create();
    await f.poll();
    const {approvalLease:lease}=await f.claim(id,receiverApprovals('host','tiered'));
    const send=request=>f.call({id,step:0,lease,op:'approval',protocol,request});
    const open=opts=>send({kind:'open',key:key(),deadline:Date.now()+60000,tool:'job_list',args:'{}',...opts});
    const r=await open(reason?{reason,tool:null,args:null}:{});
    assert.equal(r.choice,reason?'rejected':'allowed-once');
    const next=reason?await open():null;
    if(reason) assert.equal(next.choice,null);
    await send({kind:'end',key:r.key,outcome});
    const after=next?await send({kind:'poll',key:next.key}):await open();
    assert.equal(after.choice,keep?'allowed-once':null);
    if(keep){
      assert.equal(f.state().taskGrants[0].confirmed,0);
      await send({kind:'end',key:r.key,outcome:'allowed-once'});
      assert.equal(f.state().stepPolicies[0].active,false);
    }
    f.room.owner({op:'cancel',value:id,step:0});
  }
});

test('protected and large requests require individual review even with Full Access',async t=>{
  const f=fixture(t,{ownerReview:true});
  f.set('full');
  const {id}=f.create();
  await f.poll();
  const claim=await f.claim(id,receiverApprovals('host','tiered'));
  assert.equal(claim.ownerReview,1);
  const send=request=>f.call({op:'approval',id,step:0,protocol,lease:claim.approvalLease,request});
  const decide=(k,choice)=>f.room.owner({op:'decide',id:key(),check:true,step:0,value:{job:id,key:k,choice}});
  for(const reason of ['protected','oversize']){
    const k=key(),open={kind:'open',key:k,deadline:Date.now()+40000,tool:null,args:null,
      reason,review:'write',bytes:reason==='oversize'?100000:100};
    assert.equal((await send(open)).choice,null);
    assert.equal(f.state().approvals[0].review,'write');
    await assert.rejects(send({...open,bytes:open.bytes+1}));
    for(const choice of ['allowed-once','allow-step','allow-task'])assert.throws(()=>decide(k,choice));
    const other=key();
    assert.equal((await send({kind:'open',key:other,tool:'read',args:'{}',deadline:open.deadline})).choice,'allowed-once');
    await send({kind:'end',key:other,outcome:'allowed-once'});
    decide(k,'allow-reviewed');
    assert.throws(()=>decide(k,'allow-reviewed'));
    const r=await send({kind:'poll',key:k});
    assert.equal(r.choice,'allowed-once');assert.equal(r.reviewed,true);
    await send({kind:'end',key:k,outcome:'allowed-once'});
    assert.ok(f.state().approvalHistory.some(x=>x.decision==='reviewed'));
    assert.equal(f.state().taskGrants[0].scope,'full');
  }
});

test('locally verified private requests require a new Full Access job and stop after withdrawal',async t=>{
  for(const [mode,since,auto] of [['full',1,true],['full',Date.now()+100000,false],['ask',1,false]]){
    const f=fixture(t,{ownerReview:true,automationSince:since});
    f.set(mode);
    const {id}=f.create();
    await f.poll();
    const {approvalLease:lease}=await f.claim(id,receiverApprovals('host','tiered'));
    const send=request=>f.call({op:'approval',id,step:0,protocol,lease,request});
    const request={kind:'open',key:key(),deadline:Date.now()+40000,tool:null,args:null,
      reason:'oversize',review:'write',bytes:100000,verified:true};
    const answer=await send(request);
    assert.equal(answer.choice,auto?'allowed-once':null);
    if(!auto)continue;
    assert.equal(answer.reviewed,true);
    await send({kind:'end',key:request.key,outcome:'allowed-once'});
    const entry=f.state().approvalHistory[0];
    assert.equal(entry.decision,'full');
    assert.equal(entry.audit.action,'写入文件');
    assert.equal(entry.audit.request,'test');
    assert.equal(entry.audit.hidden,true);
    assert.ok(entry.decidedAt>=entry.opened);
    f.set('ask');
    assert.equal((await send({...request,key:key()})).choice,null);
  }
});
