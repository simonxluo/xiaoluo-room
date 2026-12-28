import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {Queue} from '../src/persistence/queue.mjs';
import {once,pollReceiver} from '../src/mac.mjs';
import {report,flushReports,save} from '../src/worker/reports.mjs';

const id='a'.repeat(32);
const finish={id,step:0,protocol:3,op:'finish',text:'ready'};
const pending='pending-'+id+'-0.json';
const settings={ready:()=>true,prepare(){},async sync(){},async drain(){}};
async function setup(t) {
  const state=await realpath(await mkdtemp(join(tmpdir(),'mac-reports-')));
  const q=new Queue(':memory:',()=>Date.now());
  t.after(async()=>{q.close();await rm(state,{recursive:true,force:true})});
  return {state,output:state,root:state,q};
}
async function until(check) {
  for (let i=0;i<300;i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('timed out');
}

test('busy worker and blocked poll do not starve a lost sibling result',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
  const config=await setup(t);
  const {q,state}=config;
  q.limit=()=>2;
  const long=q.create({id:'b'.repeat(32),target:'mac',goal:'long',minutes:180});
  const short=q.create({id,target:'mac',goal:'short',minutes:10});
  const stop=new AbortController(),release=Promise.withResolvers();
  const claims=[],turns=[],attempts=[],delivered=[];
  let polls=0;
  const runner={check:async()=>true,ask:async job=>{
    turns.push(job.id);
    if (job.id===long.id) await release.promise;
    return {op:'finish',text:'ready'};
  }};
  const call=async data=>{
    if (data.op==='poll') {
      if (++polls===3) await release.promise;
      return {protocol:3,workers:2,job:q.offer('mac','work')};
    }
    if (data.op==='status') return {protocol:3,active:true};
    if (data.op==='claim') claims.push(data.id);
    if (data.op!=='finish') return {protocol:3,state:q.transition('mac',data)};
    if (data.id===short.id) {
      attempts.push(data);
      if (attempts.length===1) throw Error('lost before delivery');
    }
    const state=q.submit('mac',data);
    const job=q.reserveDelivery();
    if (job) { delivered.push(job.id);q.settle(job.id,'receipt'); }
    return {protocol:3,state};
  };
  call.binding='same-device';
  const loop=pollReceiver(config,stop.signal,{mode:'host',runner,settings,call});
  try {
    await until(()=>polls===3 && attempts.length===1);
    t.mock.timers.tick(15000);
    await until(async()=>q.get(id).state==='done' && !(await readdir(state)).includes(pending));
    assert.ok(Date.now()<short.expires);
    t.mock.timers.tick(610000);
    q.sweep();
    assert.equal(q.get(long.id).state,'running');
    assert.equal(q.get(id).state,'done');
    assert.equal(q.dispatch('mac','ready').status,'ready');
    assert.deepEqual(delivered,[id]);
    assert.deepEqual(attempts,[finish,finish]);
    assert.deepEqual(claims,[long.id,id]);
    assert.deepEqual(turns.sort(),[id,long.id]);
  } finally { stop.abort();release.resolve();await loop; }
});

test('first send and concurrent scans reserve only their own report and preserve the original',async t=>{
  const {state}=await setup(t);
  const gate=Promise.withResolvers(),sent=[];
  const call=async data=>{
    sent.push(data);
    if (data.id===id) await gate.promise;
    return {protocol:3,state:'ready'};
  };
  const other={...finish,id:'b'.repeat(32)};
  const offline=async()=>{throw Error('offline')};
  await assert.rejects(report(state,offline,other),/offline/);
  const event={...finish};
  const first=report(state,call,event);
  event.text='changed';
  try {
    await until(()=>sent.length===1);
    await assert.rejects(report(state,call,event),/in flight/);
    await Promise.all([flushReports(state,call),flushReports(state,call)]);
    assert.deepEqual(sent,[finish,other]);
    assert.deepEqual((await readdir(state)),[pending]);
  } finally {gate.resolve();await first}
  assert.deepEqual(await readdir(state),[]);
});

test('restart replays a bound report only, ignores offered journals and drains before releasing the receiver',async t=>{
  const config=await setup(t);
  const {state}=config;
  const journal='b'.repeat(32)+'-0.json';
  await save(join(state,journal),{phase:'offered',id:'b'.repeat(32),step:0,expires:Date.now()+60000});
  const offline=async()=>{throw Error('offline')};
  offline.binding='original';
  await assert.rejects(report(state,offline,finish),/offline/);
  await assert.rejects(report(state,offline,{...finish,text:'replacement'}),/already recorded/);
  const sent=[];
  const other=async data=>sent.push(data);
  other.binding='new-site';
  await flushReports(state,other);
  const job={id,target:'mac',step:0,expires:Date.now()+60000};
  await assert.rejects(once({...config,call:async d=>d.op==='poll'?{protocol:3,job}:other(d)}),/already recorded/);
  assert.deepEqual(sent,[]);
  const stop=new AbortController(),gate=Promise.withResolvers();
  const call=async data=>{
    if (data.op==='poll') {stop.abort();return {protocol:3,job:null}}
    sent.push(data);
    await gate.promise;
    return {protocol:3,state:'done'};
  };
  call.binding='original';
  const runner={check:async()=>true,ask:()=>assert.fail()};
  let stopped=false;
  const loop=pollReceiver(config,stop.signal,{mode:'host',runner,settings,call}).finally(()=>{stopped=true});
  try {
    await until(()=>sent.length===1 && stop.signal.aborted);
    assert.equal(stopped,false);
    assert.deepEqual(sent,[finish]);
  } finally {gate.resolve();await loop}
  assert.deepEqual(await readdir(state),[journal]);
});

test('late reports leave the execution fence intact and are never automatically submitted again',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {q,state}=await setup(t);
  q.create({id,target:'mac',goal:'late',minutes:10});
  q.transition('mac',{id,step:0,op:'claim'});
  await assert.rejects(report(state,async()=>{throw Error('offline')},finish),/offline/);
  t.mock.timers.tick(625000);
  q.sweep();
  let attempts=0;
  const call=async data=>{attempts++;return {protocol:3,state:q.submit('mac',data)}};
  await flushReports(state,call);
  await flushReports(state,call);
  assert.equal(attempts,1);
  assert.equal(q.dispatch('mac','ready').status,'review');
  assert.equal(q.get(id).state,'unknown');
  assert.equal(q.get(id).result,null);
  assert.ok(q.recent()[0].lateEvidenceAt);
  assert.deepEqual(JSON.parse(await readFile(join(state,pending+'.review'))).event,finish);
});

test('timeout unlocks a retry, while expired records and nonterminal files are never sent',async t=>{
  const {state}=await setup(t);
  const created=Date.now(),binding='same-device';
  const queued={event:finish,created,binding};
  const stale={...finish,id:'b'.repeat(32)};
  const claim={...finish,id:'c'.repeat(32),op:'claim'};
  await save(join(state,pending),queued);
  await save(join(state,'pending-'+stale.id+'-0.json'),{event:stale,created:created-7*86400000,binding});
  await save(join(state,'pending-'+claim.id+'-0.json'),{event:claim,created,binding});
  const sent=[];
  const call=async data=>{
    sent.push(data);
    if (sent.length===1) throw new DOMException('timeout','TimeoutError');
    return {protocol:3,state:'ready'};
  };
  call.binding=binding;
  await flushReports(state,call);
  assert.deepEqual(JSON.parse(await readFile(join(state,pending))),queued);
  await flushReports(state,call);
  assert.deepEqual(sent,[finish,finish]);
  assert.deepEqual(await readdir(state),['pending-'+claim.id+'-0.json']);
});
