import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {generateKeyPairSync} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {envelope} from '../src/auth.mjs';
import {Queue} from '../src/persistence/queue.mjs';
const id = 'a'.repeat(32);
const task = {id,target:'mac',goal:'demo'};
const at = (step, op, text) => ({id,step,op,text});
function dir(t) {
  const d = mkdtempSync(join(tmpdir(),'room-test-'));
  t.after(()=>rmSync(d,{force:true,recursive:true}));
  return d;
}
test('root requests deduplicate, forbid mutation and ignore non-task events',()=>{
  const q = new Queue(':memory:');
  assert.equal(q.create(task).id,q.create(task).id);
  assert.throws(()=>q.create({...task,goal:'other'}));
  assert.throws(()=>q.transition('server',at(0,'claim')));
  q.transition('mac',at(0,'claim'));
  for(let i=0;i<10000;i++) {
    assert.throws(()=>q.transition('mac',at(0,['message','ack','result','create','heartbeat'][i%5])));
  }
  assert.equal(q.offer('server'),null);
  assert.equal(q.get(id).step,0);
  q.close();
});
test('legacy four handoffs and owner-only renewal, duplicate work pauses early',t=>{
  const file=join(dir(t),'legacy.sqlite');
  const old=new Queue(file);
  old.create(task);
  old.db.exec('DROP TRIGGER protect_budget; DROP TABLE job_limits');
  old.close();
  const q=new Queue(file);
  for(let i=0;i<=4;i++) {
    const device=i%2?'server':'mac';
    q.transition(device,at(i,'claim'));
    q.transition(device,at(i,'handoff','note '+i));
    assert.throws(()=>q.transition(device,at(i,'finish','stale result')));
  }
  assert.equal(q.get(id).state,'paused');
  assert.throws(()=>q.transition('mac',at(4,'extend')));
  assert.deepEqual(q.recent()[0].renewal,{before:0,after:4,legacy:true});
  q.control(id,4,'extend');
  assert.equal(q.get(id).left_count,4);
  q.transition('server',at(5,'claim'));
  q.transition('server',at(5,'handoff',' D EMO '));
  assert.equal(q.get(id).state,'paused');
  q.close();
});
test('configured four transfers survive expiry, restart and replay without replenishment',t=>{
  const file=join(dir(t),'current.sqlite');
  let now=1000;
  const first=new Queue(file,()=>now);
  first.create({...task,handoffs:4});
  first.transition('mac',at(0,'claim'));
  first.submit('mac',at(0,'handoff','one'));
  first.close();
  now+=600001;
  const q=new Queue(file,()=>now);
  t.after(()=>q.close());
  q.recover();
  assert.equal(q.create({...task,handoffs:1}).left_count,3);
  assert.deepEqual(q.recent()[0].renewal,{before:3,after:3,legacy:false});
  q.control(id,1,'extend');
  assert.equal(q.offer('server').left_count,3);
  assert.throws(()=>q.run('UPDATE jobs SET left_count=4 WHERE id=?',id),/limit/);
  q.transition('server',at(2,'claim'));
  q.submit('server',at(2,'handoff',' D EMO '));
  assert.deepEqual(q.recent()[0].renewal,{before:3,after:2,legacy:false});
  q.control(id,2,'extend');
  assert.equal(q.offer('mac').left_count,2);
  for(let i=3;i<=5;i++) {
    const device=i%2?'mac':'server';
    q.transition(device,at(i,'claim'));
    q.submit(device,at(i,'handoff','note '+i));
  }
  assert.equal(q.get(id).state,'paused');
  assert.equal(q.get(id).left_count,0);
  assert.equal(q.recent()[0].canExtend,false);
  assert.throws(()=>q.control(id,5,'extend'),/limit/);
});
test('an unpaired server handoff stays on its original step until closed and never reaches the next Mac',async t=>{
  const room=host({db:':memory:',principal:()=>'fixture',waitMs:0,capacity:()=>({pauseBackground:false}),
    server:async()=>({op:'handoff',text:'continue on Mac'})});
  t.after(()=>room.close());
  const request={...task,target:'server'};
  const job=room.create(request);
  await tick();
  const state=room.state(), [paused]=state.jobs;
  assert.equal(paused.state,'paused');
  assert.equal(paused.target,'server');
  assert.equal(paused.step,0);
  assert.equal(paused.outcome,'unpaired');
  assert.equal(paused.canExtend,false);
  assert.equal(state.dispatch.mac.queued,0);
  assert.match(room.inspect(job.id),/未配对.*关闭/);
  assert.throws(()=>room.owner({op:'extend',value:job.id,step:0}),/未配对/);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const pair={op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')};
  assert.throws(()=>room.owner(pair),/关闭/);
  room.owner({op:'cancel',value:job.id,step:0});
  room.owner(pair);
  assert.equal(room.create(request).state,'cancelled');
  const poll=()=>room.device(envelope(privateKey,{op:'poll'}));
  assert.equal((await poll()).job,null);
  const fresh=room.create({...request,id:'fresh'});
  await tick();
  assert.equal((await poll()).job.id,fresh.id);
});
test('old unpaired Mac jobs cannot be offered, claimed or renewed on the host',t=>{
  const db=join(dir(t),'old-mac.sqlite');
  const options={db,principal:()=>'fixture',waitMs:0,capacity:()=>({pauseBackground:true})};
  host(options).close();
  const old=new Queue(db,()=>Date.now()-601000);
  old.create(task);
  const waiting=old.create({...task,id:'b'.repeat(32),minutes:60});
  old.close();
  const room=host(options);
  t.after(()=>room.close());
  const expired=room.state().jobs.find(j=>j.id===id);
  assert.equal(expired.state,'expired');
  assert.equal(expired.canExtend,false);
  assert.match(expired.progress,/未配对/);
  assert.match(room.inspect(waiting.id),/未配对/);
  assert.match(room.inspect(id),/未配对/);
  assert.throws(()=>room.owner({op:'extend',value:id,step:0}),/未配对/);
  room.owner({op:'cancel',value:id,step:0});
  room.owner({op:'cancel',value:waiting.id,step:0});
});
test('a paused unpaired handoff stays visible for closure beyond the history window',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.macPaired=()=>false;
  const options=q.options();
  q.options=()=>({...options,taskHistory:1});
  q.create({...task,target:'server'});
  q.transition('server',at(0,'claim'));
  const report=at(0,'handoff','please continue');
  assert.equal(q.submit('server',report),'paused');
  assert.equal(q.submit('server',report),'paused');
  assert.equal(q.get(id).left_count,4);
  q.create({...task,id:'b'.repeat(32),target:'server'});
  assert.equal(q.recent().find(j=>j.id===id).outcome,'unpaired');
  assert.throws(()=>q.run("UPDATE jobs SET state='queued' WHERE id=?",id),/close and resubmit/);
  q.control(id,0,'cancel');
  assert.equal(q.recent().length,1);
});
test('a pairing change invalidates an offer before claim',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.create(task);
  assert.equal(q.offer('mac').id,id);
  q.macPaired=()=>false;
  assert.equal(q.offer('mac'),null);
  assert.throws(()=>q.transition('mac',at(0,'claim')),/unavailable/);
  assert.throws(()=>q.create({...task,id:'b'.repeat(32)}),/配对/);
});
test('two SQLite clients racing 1000 claims win exactly once',async t=>{
  const file=join(dir(t),'q.sqlite'),q=new Queue(file);q.create(task);
  const run=()=>new Promise((resolve,reject)=>{
    const w=new Worker(`
      const {parentPort,workerData} = require('node:worker_threads');
      import(workerData.url).then(({Queue})=>{
        const q=new Queue(workerData.file);let wins=0;
        for(let i=0;i<500;i++)try{q.transition('mac',{id:workerData.id,op:'claim',step:0});wins++}catch{}
        q.close();parentPort.postMessage(wins);
      })`,{eval:true,workerData:{url:new URL('../src/persistence/queue.mjs',import.meta.url).href,file,id}});
    w.once('error',reject);w.once('message',resolve);
  });
  const wins=await Promise.all([run(),run()]);
  assert.equal(wins[0]+wins[1],1);
  q.close();
});
test('offline, restart, late results and uncertain delivery never replay',t=>{
  const file=join(dir(t),'q.sqlite');let now=1000;
  let q=new Queue(file,()=>now);
  q.create(task);q.close();q=new Queue(file,()=>now);q.recover();
  assert.equal(q.offer('mac').id,id);
  now+=600001;q.sweep();assert.equal(q.get(id).state,'expired');
  q.control(id,0,'extend');
  q.transition('mac',at(1,'claim'));q.close();q=new Queue(file,()=>now);q.recover();
  assert.equal(q.offer('mac'),null);
  q.transition('mac',at(1,'finish','ok'));
  assert.equal(q.reserveDelivery().id,id);q.close();
  q=new Queue(file,()=>now);q.recover();
  assert.equal(q.get(id).state,'unknown');
  assert.equal(q.reserveDelivery(),undefined);
  assert.throws(()=>q.control(id,1,'extend'));
  q.control(id,1,'cancel');
  now+=8*86400000;q.sweep();
  assert.equal(q.create(task).state,'archived');q.close();
});
test('late claim blocks its lane until owner checks it',()=>{
  let now=0;const q=new Queue(':memory:',()=>now);
  q.create(task);q.transition('mac',at(0,'claim'));
  q.create({...task,id:'b'.repeat(32),minutes:60});
  now+=601000;q.sweep();
  assert.equal(q.get(id).state,'unknown');assert.equal(q.offer('mac'),null);
  assert.throws(()=>q.transition('mac',at(0,'finish','late')));
  q.control(id,0,'cancel');assert.ok(q.offer('mac'));q.close();
});
