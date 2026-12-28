import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {accessPolicy} from '../src/domain/access.mjs';
import {envelope} from '../src/auth.mjs';
import {deviceSettings} from '../src/server/device-settings.mjs';
import {deviceService} from '../src/server/device.mjs';
import {env} from '../src/env.mjs';
import {host} from '../src/host.mjs';
import {hello,protocol,receiverApprovals,settingsVersion} from '../src/protocol.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {defaults,preferences} from '../src/server/preferences.mjs';

const key=()=>randomUUID().replaceAll('-','');
function fixture(t,{long=false}={}) {
  let now=Date.now();
  const q=new Queue(':memory:',()=>now);
  const prefs=preferences(q,undefined,':memory:');
  q.options=prefs.values;
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  q.set('mac',publicKey.export({type:'spki',format:'der'}).toString('base64url'));
  const ready=()=>true,observed=[];
  const approvals=approvalHub(q,{ready});
  const receiver=deviceService({q,ready,options:q.options,prefs,settings:deviceSettings(q),
    access:accessPolicy(q),approvals,signal:()=>receiver.wake(),waitMs:long?undefined:0,
    versions:{locked:()=>false,observe:w=>observed.push(w?.executorReady)}});
  t.after(()=>{receiver.close();approvals.close();q.close();});
  const call=data=>receiver.device(envelope(privateKey,data,now));
  const poll=ready=>call({op:'poll',text:hello('host',ready)});
  const status=(id,ready=true)=>call({op:'status',id,step:0,text:hello('host',ready)});
  const create=()=>q.create({id:key(),target:'mac',goal:'work'});
  return {q,call,poll,status,create,receiver,observed,advance:ms=>now+=ms};
}

test('only a signed poll changes readiness, even during a long step and a mode change',async t=>{
  const {receiver:r,q,create,poll,call,status,observed,advance}=fixture(t);
  const {id}=create();
  assert.equal((await poll(true)).job.id,id);
  const claim=await call({op:'claim',protocol,id,step:0,capabilities:receiverApprovals('host','strict')});
  assert.ok(claim.approvalLease);
  await poll(false);
  const before=r.presence();
  advance(500);
  assert.ok((await status(id)).active);
  assert.equal(r.worker.executorReady,false);
  assert.equal(r.current().approvalCapabilities.policy,'strict');
  const after=r.presence();
  assert.equal(after.lastPollAt,before.lastPollAt);
  assert.equal(after.lastContact,before.lastContact+500);
  assert.equal(q.one('SELECT at FROM worker_contact WHERE id=?',id).at,after.lastContact);
  await poll(true);
  await status(id,false);
  await call({op:'status',id,step:0,text:hello('local',false)});
  assert.equal(r.worker.mode,'host');
  assert.equal(r.worker.executorReady,true);
  assert.deepEqual(observed,[true,false,true]);
  assert.equal((await call({op:'finish',protocol,id,step:0,text:'ok'})).state,'ready');
});

test('step traffic preserves contact but never extends a readiness snapshot',async t=>{
  const {receiver:r,poll,call,status,advance,create}=fixture(t);
  const {id}=create();
  await poll(true);
  await call({op:'claim',protocol,id,step:0});
  const ttl=defaults.offlineSeconds*1000;
  advance(ttl-1);
  assert.equal(r.current().executorReady,true);
  await status(id);
  advance(1);
  assert.equal(r.online(),true);
  assert.equal(r.presence().pollFresh,false);
  assert.equal(r.current().executorReady,false);
  assert.equal(r.worker.executorReady,false);
  advance(ttl);
  assert.equal(r.current(),null);
  await status(id);
  assert.equal(r.current().executorReady,false);
  await poll(true);
  assert.equal(r.current().executorReady,true);
  r.reset();
  assert.deepEqual(r.presence(),{lastContact:0,lastPollAt:0,pollFresh:false,pollOpen:false});
  assert.equal(r.current(),null);
});

test('post-restart status enables settings and diagnostics without confirming an upgrade',async t=>{
  const {q,receiver:r,observed,create,call,status,poll}=fixture(t);
  assert.equal((await status(key())).active,false);
  assert.equal(r.worker,undefined);
  const {id}=create();
  q.transition('mac',{op:'claim',id,step:0});
  const probe=q.create({id:key(),target:'mac',goal:'连接检查',diagnostic:true});
  const reply=await status(id);
  assert.equal(reply.settingsVersion,settingsVersion);
  assert.equal(reply.probe.id,probe.id);
  assert.equal(r.current().executorReady,false);
  assert.equal(r.presence().lastPollAt,0);
  assert.ok((await call({protocol,op:'claim',id:probe.id,step:0,capabilities:receiverApprovals('host')})).state);
  assert.deepEqual(observed,[]);
  await poll(true);
  assert.deepEqual(observed,[true]);
});

test('one pending poll, prompt recovery when queued, ordinary idle duration otherwise',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {receiver:r,poll,call,create,status,advance}=fixture(t,{long:true});
  const first=poll(false);
  t.mock.timers.tick(env.timing.firstPollMs);
  await first;
  const idle=poll(false);
  assert.equal(r.presence().pollOpen,true);
  advance(1);
  await assert.rejects(poll(true),/only one listener/);
  assert.equal(r.worker.executorReady,false);
  await status(key(),true);
  t.mock.timers.tick(env.timing.updatePollMs);
  assert.equal(r.presence().pollOpen,true);
  const {id}=create();
  r.wake();
  assert.equal((await idle).job,null);
  const waiting=poll(false);
  t.mock.timers.tick(env.timing.updatePollMs);
  assert.equal(r.presence().pollOpen,false);
  assert.equal((await waiting).job,null);
  assert.equal((await poll(true)).job.id,id);
  const before=r.presence();
  await assert.rejects(r.device('{}'));
  await assert.rejects(call({op:'status',id:'invalid',step:0,text:hello('host',false)}));
  assert.deepEqual(r.presence(),before);
});

test('a stale heartbeat cannot make an unavailable executor eligible for a quick question',async t=>{
  const room=host({db:':memory:',waitMs:0,principal:()=> 'owner',capacity:()=>({pauseBackground:true})});
  t.after(()=>room.close());
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const call=data=>room.device(envelope(privateKey,data));
  const {id}=room.create({target:'mac',id:key(),goal:'work'});
  await call({op:'poll',text:hello('host',true)});
  await call({op:'claim',protocol,id,step:0});
  await call({op:'poll',text:hello('host',false)});
  await call({op:'status',id,step:0,text:hello('host',true)});
  const {presence,lastContact,dispatch}=room.state();
  assert.equal(dispatch.mac.status,'waiting');
  assert.equal(presence.lastContact,lastContact);
  assert.equal(presence.pollFresh,true);
  assert.deepEqual(room.preferences().presence,presence);
  assert.throws(()=>room.create({target:'mac',id:key(),goal:'text',quick:true}),/quick unavailable/);
  assert.equal(room.state().jobs.find(j=>j.id===id).state,'running');
});
