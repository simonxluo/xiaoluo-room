import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {Queue} from '../src/queue.mjs';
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
test('four handoffs and owner-only renewal, duplicate work pauses early',()=>{
  const q=new Queue(':memory:');q.create(task);
  for(let i=0;i<=4;i++) {
    const device=i%2?'server':'mac';
    q.transition(device,at(i,'claim'));
    q.transition(device,at(i,'handoff','note '+i));
    assert.throws(()=>q.transition(device,at(i,'finish','stale result')));
  }
  assert.equal(q.get(id).state,'paused');
  assert.throws(()=>q.transition('mac',at(4,'extend')));
  q.control(id,4,'extend');
  q.transition('server',at(5,'claim'));
  q.transition('server',at(5,'handoff',' D EMO '));
  assert.equal(q.get(id).state,'paused');
  q.close();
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
      })`,{eval:true,workerData:{url:new URL('../src/queue.mjs',import.meta.url).href,file,id}});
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
