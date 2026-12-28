import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Queue} from '../src/persistence/queue.mjs';
import {accessPolicy} from '../src/domain/access.mjs';
import {host} from '../src/host.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol} from '../src/protocol.mjs';
import {acceptParent} from '../src/domain/dependencies.mjs';

const id=()=>randomUUID().replaceAll('-','');
const task=(props={})=>({id:id(),target:'mac',goal:'ordinary',...props});
const claim=(q,j)=>q.transition(j.target,{op:'claim',id:j.id,step:j.step,lane:'work'});
const end=(q,j,op='finish',text='all steps completed')=>q.submit(j.target,{id:j.id,step:j.step,op,text});
const request=d=>({id:randomUUID(),op:'accept',check:true,step:d.step,value:{job:d.id,digest:d.digest}});
const dep=(q,child)=>q.recent().find(x=>x.id===child.id).dependency;

test('waiting work skips running, failed, paused, cancelled and mixed predecessors across lanes',()=>{
  for(const op of ['failed','needs_approval','needs_input','mixed','cancel']){
    const q=new Queue(':memory:');q.limit=()=>2;
    const a=q.create(task()), b=q.create(task({after:a.id}));
    const c=q.create(task({after:a.id,target:'server'})), d=q.create(task());
    claim(q,a);
    assert.equal(q.offer('mac','work').id,d.id);
    assert.equal(q.offer('server'),null);
    assert.throws(()=>claim(q,b));
    if(op==='cancel')q.control(a.id,0,'cancel');
    else if(op==='mixed')end(q,a,'finish','还有问题\n{"op":"needs_approval","text":"blocked"}');
    else end(q,a,op);
    assert.throws(()=>claim(q,b));
    assert.throws(()=>claim(q,c));
    assert.throws(()=>q.run("UPDATE jobs SET state='running' WHERE id=?",b.id),/waiting for acceptance/);
    assert.equal(dep(q,b).canAccept,false);
    assert.equal(q.offer('mac').id,d.id);
    assert.equal(q.running('mac'),0);
    q.close();
  }
});

test('only a new explicit dependency is gated; immutable edges, valid roots, no quick or probe',()=>{
  const q=new Queue(':memory:');
  const a=q.create(task()), probe=q.create(task({diagnostic:true,goal:'连接检查'})), quick=q.create(task({quick:true,handoffs:0}));
  const child=task({after:a.id});
  for(const after of [null,'',id(),a.id.slice(0,8),child.id,probe.id,quick.id])
    assert.throws(()=>q.create({...child,after}));
  assert.throws(()=>q.create({...child,diagnostic:true}));
  assert.throws(()=>q.create({...child,quick:true,handoffs:0}));
  q.create(child);
  assert.equal(q.create(child).id,child.id);
  assert.throws(()=>q.create({...child,after:undefined}),/id conflict/);
  assert.throws(()=>q.create(task({id:a.id,after:child.id})),/id conflict/);
  claim(q,a);end(q,a);q.reserveDelivery();q.settle(a.id,'delivered');
  assert.equal(q.offer('mac','work'),null);
  assert.equal(dep(q,child).canAccept,true);
  assert.equal(q.offer('mac','diagnostic').id,probe.id);
  assert.equal(q.offer('mac','quick').id,quick.id);
  q.close();
});

test('acceptance survives restart, delivery uncertainty and pruning; stage is independent of display window',t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-after-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'queue.db');
  let now=50000;
  let q=new Queue(file,()=>now);
  const a=q.create(task({target:'server'}));
  claim(q,a);end(q,a);q.reserveDelivery();q.settle(a.id,null);
  now++;
  const child=q.create(task({after:a.id}));
  const opts=q.options();q.options=()=>({...opts,taskHistory:1});
  const d=dep(q,child);
  assert.equal(d.state,'unknown');
  assert.equal(d.canAccept,true);
  assert.equal(d.text,'all steps completed');
  assert.equal(q.offer('mac'),null);
  for(const req of [{...request(d),check:false},{...request(d),step:1},request({...d,digest:'c'.repeat(64)})])
    assert.throws(()=>acceptParent(q,req));
  assert.equal(q.offer('mac'),null);
  acceptParent(q,request(d));
  assert.throws(()=>acceptParent(q,request(d)));
  q.control(a.id,0,'cancel'); // close only uncertain delivery after acceptance
  q.close();q=new Queue(file,()=>now);q.recover();
  assert.equal(q.offer('mac').id,child.id);
  assert.equal(dep(q,child).accepted,true);
  now+=8*86400000;q.sweep();
  assert.equal(q.get(a.id).state,'cancelled');
  assert.equal(dep(q,child).accepted,true);
  q.control(child.id,0,'extend');
  assert.equal(q.offer('mac').id,child.id);
  q.control(child.id,1,'cancel');
  now+=8*86400000;q.sweep();
  for(const table of ['job_access','job_dependencies','job_acceptance'])assert.equal(q.one('SELECT COUNT(*) n FROM '+table).n,0);
  q.close();
});

test('existing jobs without an execution receipt cannot be used for automatic success',()=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now);
  const a=q.create(task()), b=q.create(task({after:a.id,minutes:60}));
  claim(q,a);
  q.transition('mac',{id:a.id,step:0,op:'finish',text:'legacy'});
  assert.equal(dep(q,b).canAccept,false);
  assert.throws(()=>q.create(task({after:a.id})));
  now+=600001;q.sweep();
  assert.equal(q.offer('mac'),null);
  q.close();
});

test('delivery renewal keeps the initial execution receipt for approval, not the new delivery step',()=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now);
  const a=q.create(task()), b=q.create(task({after:a.id,minutes:60}));
  claim(q,a);end(q,a);
  now+=600001;q.sweep();q.control(a.id,0,'extend');
  assert.equal(q.get(a.id).step,1);
  const d=dep(q,b);
  assert.equal(d.step,0);
  acceptParent(q,request(d));
  assert.equal(q.offer('mac').id,b.id);
  q.close();
});

test('control surface uses the original owner result and releases all direct children, never their successors',async t=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const room=host({db:':memory:',principal:()=>'one',waitMs:0,capacity:()=>({pauseBackground:true}),send:async()=> 'sent'});
  t.after(()=>room.close());
  room.owner({op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')});
  const call=data=>room.device(envelope(privateKey,{protocol,...data}));
  const poll=async()=> (await call({op:'poll',text:hello('host',true)})).job;
  const parent=room.create(task());
  assert.equal(room.state().dependenciesVersion,1);
  const msg={op:'newAfter',target:'mac',after:parent.id,value:'new child',id:randomUUID()};
  assert.throws(()=>room.owner({...msg,op:'new'}));
  assert.throws(()=>room.owner({...msg,after:undefined}));
  room.owner(msg);
  const c=room.state().jobs.find(j=>j.goal===msg.value);
  const sibling=room.create(task({after:parent.id}));
  const leaf=room.create(task({after:c.id,target:'server'}));
  assert.equal((await poll()).id,parent.id);
  await call({op:'claim',step:0,id:parent.id});
  assert.equal(await poll(),null);
  await call({op:'finish',step:0,id:parent.id,text:'evidence '.repeat(80)});
  const d=room.state().jobs.find(j=>j.id===c.id).dependency;
  assert.equal(d.text.length,720);
  await assert.rejects(call(request(d)));
  assert.equal(await poll(),null);
  room.owner(request(d));
  assert.equal((await poll()).id,c.id);
  const jobs=room.state().jobs;
  assert.equal(jobs.find(j=>j.id===parent.id).verification,'accepted');
  assert.equal(jobs.find(j=>j.id===sibling.id).dependency.accepted,true);
  assert.equal(jobs.find(j=>j.id===leaf.id).dependency.accepted,false);
});

test('Full Access is tied to the creation transaction even within one tick or after reordering',()=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now), access=accessPolicy(q);
  q.set('mac','paired-device');
  const configure=mode=>access.configure({op:'configureAccess',id:randomUUID(),check:true,step:access.state().revision,
    value:{mode,device:access.state().device,confirm:mode==='full'?'grant-future-mac-approvals':'change-mode'}});
  const before=q.create(task());
  configure('full');
  const created=q.create(task({target:'server'}));
  assert.equal(q.policyFor(before.id,access.state()).mode,'auto');
  assert.equal(q.policyFor(created.id,access.state()).eligible,true);
  claim(q,created);end(q,created,'handoff','use Mac');
  assert.equal(q.policyFor(created.id,access.state()).eligible,true);
  configure('ask');configure('full');
  assert.equal(q.policyFor(created.id,access.state()).mode,'auto');
  const next=q.create(task());
  q.run('UPDATE jobs SET created=1 WHERE id=?',next.id);
  assert.equal(q.policyFor(next.id,access.state()).eligible,true);
  q.set('mac','different-device');configure('full');
  assert.equal(q.policyFor(next.id,access.state()).mode,'auto');
  // No timestamp can substitute for an explicit access snapshot.
  now++;const legacy=q.create(task());
  q.run('DELETE FROM job_access');
  assert.equal(q.policyFor(legacy.id,access.state()).mode,'auto');
  assert.equal(q.policyFor(before.id,access.state()).mode,'auto');
  q.close();
});

test('a waiting renewable child keeps the unverified parent available beyond the normal history limit',()=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now);
  const a=q.create(task()), b=q.create(task({after:a.id}));
  claim(q,a);end(q,a);q.reserveDelivery();q.settle(a.id,'delivered');
  now+=8*86400000;q.sweep();
  assert.equal(q.get(a.id).state,'done');
  assert.equal(q.get(b.id).state,'expired');
  assert.equal(dep(q,b).canAccept,true);
  acceptParent(q,request(dep(q,b)));
  assert.equal(q.offer('mac'),null);
  q.control(b.id,0,'extend');
  assert.equal(q.offer('mac').id,b.id);
  q.close();
});

test('same-tick Full Access applies only to newly created work on the actual Host approval path',async t=>{
  const tick=Date.now();
  t.mock.method(Date,'now',()=>tick);
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const room=host({db:':memory:',principal:()=>'owner',waitMs:0,capacity:()=>({pauseBackground:true}),send:async()=> 'sent'});
  t.after(()=>room.close());
  room.owner({op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')});
  const call=data=>room.device(envelope(privateKey,{protocol,...data}));
  const prior=room.approvalState().access;
  const old=room.create(task());
  room.owner({id:randomUUID(),op:'configureAccess',step:prior.revision,check:true,
    value:{mode:'full',device:prior.device,confirm:'grant-future-mac-approvals'}});
  const current=room.create(task());
  assert.equal(old.created,current.created);
  assert.equal(current.created,room.approvalState().access.since);
  for (const job of [old,current]) {
    const poll=await call({op:'poll',text:hello('host',true)});
    assert.equal(poll.job.id,job.id);
    await call({op:'claim',id:job.id,step:0});
    const grant=room.approvalState().taskGrants.find(g=>g.job===job.id);
    assert.equal(grant?.scope,job===old?undefined:'full');
    room.owner({op:'cancel',value:job.id,step:0});
  }
});

test('an impossible ancestor stops descendants and cannot attract new children or renewals',()=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now);
  try{
    const parent=q.create(task({handoffs:0})),child=q.create(task({after:parent.id})),leaf=q.create(task({after:child.id}));
    claim(q,parent);end(q,parent,'handoff','carry over');
    for(const j of [parent,child,leaf])assert.throws(()=>q.create(task({after:j.id})),/prerequisite/);
    assert.equal(dep(q,child).blocked,true);
    q.control(parent.id,0,'cancel');
    assert.equal(dep(q,leaf).blocked,true);
    now+=610000;q.sweep();
    assert.throws(()=>q.control(child.id,0,'extend'),/prerequisite/);
    assert.equal(q.recent().find(r=>r.id===child.id).canExtend,false);
    q.control(leaf.id,0,'cancel');q.control(child.id,0,'cancel');
  }finally{q.close()}
});

test('both lane blockers remain reachable outside the history window',()=>{
  const q=new Queue(':memory:');
  try{
    const opts=q.options();q.options=()=>({...opts,taskHistory:1});
    for(const target of ['mac','server']){
      const j=q.create(task({target}));
      claim(q,j);q.submit(target,{op:'uncertain',step:0,id:j.id});
    }
    q.create(task());
    const ids=q.recent().map(j=>j.id);
    for(const target of ['mac','server'])assert.ok(ids.includes(q.dispatch(target,'offline').blockerId));
  }finally{q.close()}
});
