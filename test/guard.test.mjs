import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {accessPolicy} from '../src/domain/access.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {command} from '../src/control.mjs';
import {feishu} from '../src/feishu.mjs';
import {host} from '../src/host.mjs';
import {Queue} from '../src/persistence/queue.mjs';

const mac={id:'a'.repeat(32),target:'mac',goal:'first measurement',restricted:true,handoffs:0,minutes:180};
const server={...mac,id:'b'.repeat(32),target:'server',goal:'second measurement'};
const binding='0'.repeat(64);
const policy={rejectUnresolved:true};
const source={chat:'oc_A',session:'first',workspace:'w1'};
const options={
  db:':memory:',principal:()=> 'owner1',origin:()=>source,protectWrites:true,
  capacity:()=>({pauseBackground:false}),server:async()=>({op:'finish',text:'fixture result'}),
  send:async()=> 'sent',waitMs:0
};
const bound={id:'bound',target:'server',goal:'bound',origin:source,localOnly:true};

function fixtureFile(t) {
  const dir=mkdtempSync(join(tmpdir(),'room-guard-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'queue.sqlite');
}
function queue(t,clock) {
  const q=new Queue(':memory:',clock);
  t.after(()=>q.close());
  q.protectWrites();
  return q;
}
function finish(q,job) {
  const {target,id,goal}=job;
  q.transition(target,{id,step:0,op:'claim'});
  q.submit(target,{id,step:0,op:'finish',text:goal});
}
function ownerEvent(text) {
  return {
    sender:{sender_type:'user',sender_id:{open_id:'owner'}},
    message:{message_id:'om_fixture',message_type:'text',chat_type:'p2p',chat_id:source.chat,
      content:JSON.stringify({text}),create_time:String(Date.now())}
  };
}
const route={owner:'owner',chat:()=>source.chat,allowed:true,natural:true,report:async()=>{}};

test('the SQL fence blocks direct writes without blocking native approval clocks',t=>{
  const q=queue(t);
  q.create(mac);
  q.transition('mac',{id:mac.id,step:0,op:'claim'});
  assert.throws(()=>q.run("UPDATE jobs SET state='cancelled' WHERE id=?",mac.id),/Room scheduler/);
  assert.ok(q.heartbeat(mac.id,0));
  q.jobs.keepWindow(mac.id,3);
  assert.equal(q.fileDays(mac.id),3);
  const hub=approvalHub(q,{ready:()=>true,notify:async()=>true});
  try {
    const channel=hub.start(q.get(mac.id),3600000,10800000);
    const reply=channel.exchange({kind:'open',key:'f'.repeat(32),deadline:Date.now()+3500000,
      tool:'read',args:'{"path":"test.txt"}'});
    assert.equal(reply.choice,null);
  } finally {hub.close();}
  assert.equal(q.get(mac.id).state,'running');
});

test('a refused second placement leaves neither job runnable and consumes the request',t=>{
  const q=queue(t);
  const blocker={id:'d'.repeat(32),step:0};
  q.create({...server,id:blocker.id});
  q.transition('server',{...blocker,op:'claim'});
  q.submit('server',{...blocker,op:'uncertain'});
  assert.throws(()=>q.route([mac,server],binding,policy),{code:'EXECUTION_UNRESOLVED'});
  assert.equal(q.get(mac.id),undefined);
  assert.equal(q.get(server.id),undefined);
  assert.ok(q.requests.identify(mac.id,binding));
  q.control(blocker.id,0,'cancel');
  assert.throws(()=>q.route([mac,server],binding,policy));
  assert.equal(q.offer('mac','work'),null);
  assert.equal(q.offer('server','work'),null);
});

test('restricted placements do not inherit Full Access, ordinary jobs still can',t=>{
  const q=queue(t);
  q.set('mac','fixture-device');
  const access=accessPolicy(q);
  const {device}=access.state();
  const full=access.configure({op:'configureAccess',id:'x'.repeat(24),step:0,check:true,
    value:{device,mode:'full',confirm:'grant-future-mac-approvals'}});
  q.route([mac,server],binding,policy);
  assert.notEqual(q.policyFor(mac.id,full).mode,'full');
  const ordinary={...mac,id:'c'.repeat(32),restricted:false};
  q.create(ordinary);
  assert.equal(q.policyFor(ordinary.id,full).mode,'full');
});

test('startup under another principal cannot install a persistent fence',t=>{
  const db=fixtureFile(t);
  host({...options,db,protectWrites:false}).close();
  assert.throws(()=>host({...options,db,principal:()=> 'other'}),/different owner/);
  const q=new Queue(db);
  try {assert.equal(q.fenced,false);} finally {q.close();}
});

test('without an origin after restart only legacy work can run',async t=>{
  const db=fixtureFile(t);
  const first=host({...options,db,capacity:()=>({pauseBackground:true})});
  try {
    first.create(bound);
    first.create({id:'legacy',target:'server',goal:'legacy'});
  } finally {first.close();}
  const ran=[];
  const room=host({...options,db,origin:undefined,server:async job=>{
    ran.push(job.goal);
    return {op:'finish',text:'done'};
  }});
  try {
    await tick();
    await tick();
    assert.deepEqual(ran,['legacy']);
    assert.equal(room.state().jobs.find(j=>j.goal==='bound')?.state,'queued');
  } finally {room.close();}
});

test('changing session and workspace prevents dispatch and inspection of prior work',async()=>{
  let current=source;
  const ran=[],replies=[];
  const room=host({...options,origin:()=>current,server:async job=>{
    ran.push(job.goal);
    return {op:'finish',text:'fixture result A'};
  }});
  try {
    const first=room.create(bound);
    await tick();
    await tick();
    assert.equal(room.state().jobs.find(j=>j.id===first.id)?.state,'done');
    room.create({...bound,id:'second',goal:'old'});
    current={...source,session:'second',workspace:'w2'};
    const event=ownerEvent('/协作 校验 '+first.id.slice(0,8));
    assert.equal(command(event,{...route,room,report:r=>replies.push(r.content.text)}),true);
    await tick();
    assert.deepEqual(ran,['bound']);
    assert.equal(replies.length,1);
    assert.doesNotMatch(replies[0],/fixture result A/);
  } finally {room.close();}
});

test('an aged replay cannot fall through to ordinary chat when natural routing is disabled',async t=>{
  const room=host({...options,capacity:()=>({pauseBackground:true})});
  try {
    const event=ownerEvent('服务器检查磁盘');
    assert.equal(command(event,{...route,room}),true);
    await tick();
    assert.equal(room.state().jobs.length,1);
    const later=Number(event.message.create_time)+310000;
    t.mock.method(Date,'now',()=>later);
    assert.equal(command(event,{...route,room,natural:false}),true);
    assert.equal(room.state().jobs.length,1);
  } finally {room.close();}
});

test('the actual Feishu recipient must match the bound chat before posting',async()=>{
  const posts=[];
  const send=feishu({recipient:()=> 'oc_B',appId:'fixture',secret:()=> 'fixture',
    request:async(url,{body})=>{
      if(url.includes('im/v1/messages')) posts.push(JSON.parse(body).receive_id);
      return {ok:true,json:async()=>({code:0,tenant_access_token:'fixture',data:{message_id:'om_fixture'}})};
    }});
  const room=host({...options,send});
  try {
    room.create(bound);
    await tick();
    await tick();
    assert.deepEqual(posts,[]);
    assert.notEqual(room.state().jobs[0]?.state,'done');
  } finally {room.close();}
});

test('a missing combined receipt leaves both deliveries unknown without retry',t=>{
  const q=queue(t);
  q.route([mac,server],binding,policy);
  finish(q,server);
  finish(q,mac);
  const result=q.reserveDelivery();
  assert.deepEqual(new Set(result.deliveryIds),new Set([mac.id,server.id]));
  q.settle(result.deliveryIds,null);
  assert.equal(q.get(mac.id).state,'unknown');
  assert.equal(q.get(server.id).state,'unknown');
  assert.ok(!q.reserveDelivery());
});

test('a slow peer receives a separate delivery after the configured wait',t=>{
  let now=Date.now();
  const q=queue(t,()=>now);
  q.route([mac,server],binding,policy);
  finish(q,server);
  assert.ok(!q.reserveDelivery());
  now+=q.options().compareWaitSeconds*1000+1000;
  const result=q.reserveDelivery();
  assert.deepEqual(result.deliveryIds,[server.id]);
  q.settle(result.deliveryIds,'r1');
  finish(q,mac);
  assert.deepEqual(q.reserveDelivery()?.deliveryIds,[mac.id]);
});

test('a broken binding never consumes unrelated chat or delegates an owned replay',t=>{
  let failed=false;
  const room=host({...options,origin:()=>{if(failed)throw Error('offline');return source}});
  t.after(()=>room.close());
  const work=ownerEvent('服务器检查磁盘');
  assert.ok(command(work,{...route,room}));
  failed=true;
  assert.ok(command(work,{...route,room,natural:false}));
  const ordinary=ownerEvent('今天聊点别的');
  ordinary.message.message_id='om_other';
  assert.equal(command(ordinary,{...route,room}),false);
});

test('switch during token exchange defers the result and resumes only for the original session',async t=>{
  let current=source,auth=0,posts=0;
  const send=feishu({appId:'test',secret:()=> 'test',recipient:()=>source.chat,request:async url=>{
    if(url.includes('auth/')){
      if(!auth++)current={...source,session:'second'};
    }else posts++;
    return {ok:true,json:async()=>({code:0,tenant_access_token:'fixture',data:{message_id:'sent'}})};
  }});
  const room=host({...options,origin:()=>current,send});
  t.after(()=>room.close());
  room.create(bound);
  for(let i=0;i<6;i++)await tick();
  assert.equal(posts,0);
  assert.equal(room.state().jobs[0].state,'ready');
  current=source;
  room.owner({op:'probe',target:'server',id:'trigger'});
  for(let i=0;i<6;i++)await tick();
  assert.equal(posts,1);
  assert.equal(room.state().jobs.find(j=>!j.diagnostic).state,'done');
});

test('unbound work remains visible to the owner without carrying private content into a new chat',t=>{
  const room=host({...options,capacity:()=>({pauseBackground:true})});
  t.after(()=>room.close());
  const old=room.create({id:'legacy',target:'server',goal:'sensitive'});
  const visible=room.scopedState(source).jobs;
  assert.equal(visible[0].id,old.id);
  assert.equal(visible[0].goal,undefined);
  assert.match(room.inspect(old.id,source),/控制台/);
  assert.equal(room.latest(source,'server'),undefined);
});
