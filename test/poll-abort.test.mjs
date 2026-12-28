import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {getEventListeners} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {envelope} from '../src/auth.mjs';
import {env} from '../src/env.mjs';
import {host} from '../src/host.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {enroll} from '../src/persistence/storage.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {deviceService} from '../src/server/device.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'room-poll-'));
  const db=join(dir,'tasks.sqlite'),witness=join(dir,'guard.sqlite');
  const q=new Queue(db);
  try { enroll(q,witness); } finally { q.close(); }
  const room=host({db,storage:{witness},principal:()=> 'owner',waitMs:10000});
  t.after(()=>{room.close();rmSync(dir,{recursive:true,force:true});});
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const call=(data,signal)=>room.device(envelope(privateKey,{protocol,...data}),signal);
  const poll=signal=>call({op:'poll',text:hello('host',true)},signal);
  return {room,poll,call};
}

test('a disconnected signed poll releases its slot synchronously and cannot wake its replacement',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {room,poll,call}=fixture(t);
  const old=new AbortController(),live=new AbortController();
  const pending=poll(old.signal);
  assert.equal(room.state().presence.pollOpen,true);
  old.abort();
  assert.equal(room.state().presence.pollOpen,false);
  const replacement=poll(live.signal);
  await assert.rejects(pending,{name:'AbortError'});
  t.mock.timers.tick(env.timing.firstPollMs);
  await assert.rejects(poll(),/only one listener/);
  const {id}=room.create({id:'once',target:'mac',goal:'work'});
  assert.equal((await replacement).job.id,id);
  assert.equal(getEventListeners(live.signal,'abort').length,0);
  const claim={op:'claim',id,step:0};
  assert.equal((await call(claim)).state,'running');
  await assert.rejects(call(claim),/unavailable/);
});

test('a disconnect during cancellation leaves the notice for the next live poll',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {room,poll,call}=fixture(t);
  const {id}=room.create({id:'stop',target:'mac',goal:'work'});
  await poll();
  await call({op:'claim',id,step:0});
  const controller=new AbortController();
  const pending=poll(controller.signal);
  room.owner({op:'cancel',value:id,step:0});
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await assert.rejects(poll(controller.signal),{name:'AbortError'});
  assert.deepEqual((await poll()).cancelled,[{id,step:0}]);
  const idle=poll();
  t.mock.timers.tick(10000);
  assert.equal((await idle).cancelled,undefined);
});

test('a version change in the same mode promptly renegotiates approval capabilities',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {room,poll,call}=fixture(t);
  const old=call({op:'poll',text:'xl'+protocol+'/2.100.0/host/ready'});
  t.mock.timers.tick(env.timing.firstPollMs);
  await old;
  await call({op:'approvalCapabilities',capabilities:receiverApprovals('host','strict')});
  const controller=new AbortController();
  const changed=poll(controller.signal);
  t.mock.timers.tick(env.timing.firstPollMs);
  assert.equal(room.state().presence.pollOpen,false);
  assert.equal((await changed).reportedPolicy,null);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
});

test('pending cancellations drain once even without file storage',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const q=new Queue(':memory:');
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  q.set('mac',publicKey.export({type:'spki',format:'der'}).toString('base64url'));
  const receiver=deviceService({q,ready:()=>true,waitMs:100,options:()=>({offlineSeconds:60}),
    versions:{locked:()=>false,observe(){}}});
  t.after(()=>{receiver.close();q.close();});
  const poll=()=>receiver.device(envelope(privateKey,{op:'poll',text:hello('headless',true)}));
  const id='a'.repeat(32);
  receiver.cancel(id,0);
  assert.deepEqual((await poll()).cancelled,[{id,step:0}]);
  const idle=poll();
  assert.equal(receiver.presence().pollOpen,true);
  t.mock.timers.tick(100);
  assert.equal((await idle).cancelled,undefined);
});
