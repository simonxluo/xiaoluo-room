import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once,transport} from '../src/mac.mjs';
import {protocol} from '../src/protocol.mjs';
import {openLedger} from '../src/persistence/execution-ledger.mjs';
import {flushReports} from '../src/worker/reports.mjs';
import {env} from '../src/env.mjs';

const id='b'.repeat(32),step=2;
const lost=()=>new TypeError('fetch failed',{cause:Object.assign(Error('socket closed'),{code:'UND_ERR_SOCKET'})});
async function receiver(t,status,uncertain) {
  const state=await realpath(await mkdtemp(join(tmpdir(),'room-media-')));
  const ledger=openLedger(':memory:');
  t.after(async()=>{ledger.close();await rm(state,{force:true,recursive:true});});
  const job={id,step,target:'mac',expires:Date.now()+60000};
  const call=transport('https://room.example/',generateKeyPairSync('ed25519').privateKey);
  const ops=[],queries=[],activeSteps=new Map();
  // Keep transport's envelope, HTTP errors, response parsing and cancellation intact.
  t.mock.method(globalThis,'fetch',async(url,{headers,body,signal})=>{
    const file=headers['x-room-envelope'];
    const packet=JSON.parse(file?Buffer.from(file,'base64url'):body);
    const data=JSON.parse(packet.body);
    if(data.op!=='progress')ops.push(data.op);
    switch(data.op){
      case 'poll':return Response.json({protocol,job,fileV1:1});
      case 'claim':return Response.json({protocol,state:'running',fileV1:1});
      case 'status':
        queries.push(packet);
        return status(queries.length,signal);
      case 'offset':return Response.json({offset:0});
      case 'put':
        assert.equal(body.toString(),'document');
        return Response.json({offset:body.length});
      case 'uncertain':uncertain?.();break;
      case 'finish':assert.equal(data.artifact.original.size,8);break;
      case 'progress':break;
      default:assert.fail(data.op);
    }
    return Response.json({protocol,state:data.op==='uncertain'?'unknown':'ready'});
  });
  const ask=async(j,out)=>{
    ops.push('ask');
    await writeFile(join(out,'done.pdf'),'document');
    return {op:'finish',filename:'done.pdf',text:'ready'};
  };
  return {mac:{state,call,ledger,ask,activeSteps},ops,queries};
}

test('a dropped media status is signed again before one upload and one finish',async t=>{
  const {mac,ops,queries}=await receiver(t,n=>{
    if(n===1)throw lost();
    return Response.json({protocol,active:true});
  });
  assert.equal(await once(mac),true);
  await flushReports(mac.state,mac.call);
  assert.deepEqual(ops,['poll','claim','ask','status','status','offset','put','finish']);
  assert.equal(queries[0].body,queries[1].body);
  assert.notEqual(queries[0].nonce,queries[1].nonce);
  await assert.rejects(once(mac),/already executed/);
  assert.deepEqual(ops.slice(8),['poll']);
});

test('the retry shares the original device request deadline',async t=>{
  const {mac,ops}=await receiver(t,n=>{
    if(n===1)throw lost();
    return Response.json({protocol,active:true});
  });
  const signals=[],send=mac.call;
  mac.call=Object.assign((data,signal)=>{
    if(data.op==='status')signals.push(signal);
    return send(data,signal);
  },send);
  assert.equal(env.timing.deviceRequestMs,40000);
  await once(mac);
  assert.equal(signals.length,2);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0],signals[1]);
  assert.equal(ops.at(-1),'finish');
});

test('an inactive, invalid or rejected status never authorizes media or a retry',async t=>{
  for(const [reason,reply] of [
    ['cancelled',()=>Response.json({protocol,active:false})],
    ['wrong protocol',()=>Response.json({protocol:protocol-1,active:true})],
    ['invalid',()=>Response.json({protocol,active:'false'})],
    ['malformed',()=>new Response('broken')],
    ['certificate',()=>{throw new TypeError('fetch failed',{cause:{code:'CERT_HAS_EXPIRED'}});}],
    ...[401,403,409,429].map(status=>[String(status),()=>new Response(null,{status})])
  ])await t.test(reason,async t=>{
    const {mac,ops}=await receiver(t,reply);
    await assert.rejects(once(mac));
    assert.deepEqual(ops,['poll','claim','ask','status','uncertain']);
    assert.ok(!(await readdir(mac.state)).includes('outgoing'));
  });
});

test('a deadline during backoff stops the next status request',async t=>{
  const deadline=new AbortController();
  const {mac,ops}=await receiver(t,()=>{
    setImmediate(()=>deadline.abort(new DOMException('expired','TimeoutError')));
    throw lost();
  });
  await assert.rejects(once({...mac,signal:deadline.signal}),{name:'AbortError'});
  assert.deepEqual(ops,['poll','claim','ask','status','uncertain']);
});

test('cancellation during the retry discards even a late active reply',async t=>{
  const {mac,ops}=await receiver(t,(n,signal)=>{
    if(n===1)return new Response(null,{status:503});
    mac.activeSteps.get(id+'-'+step).abort();
    assert.equal(signal.aborted,true);
    return Response.json({protocol,active:true});
  });
  await assert.rejects(once(mac),{name:'AbortError'});
  assert.deepEqual(ops,['poll','claim','ask','status','status','uncertain']);
  assert.equal(mac.activeSteps.size,0);
});

test('persistent loss leaves only an uncertain report to replay and keeps the execution fence',async t=>{
  let offline=true;
  const {mac,ops}=await receiver(t,()=>{throw new DOMException('network timeout','TimeoutError');},
    ()=>{if(offline)throw lost();});
  await assert.rejects(once(mac),{name:'TimeoutError'});
  assert.deepEqual(ops,['poll','claim','ask','status','status','uncertain']);
  const pending=JSON.parse(await readFile(join(mac.state,'pending-'+id+'-'+step+'.json')));
  assert.deepEqual(pending.event,{id,step,protocol,op:'uncertain'});
  offline=false;
  await flushReports(mac.state,mac.call);
  await flushReports(mac.state,mac.call);
  await assert.rejects(once(mac),/already recorded/);
  assert.deepEqual(ops.slice(6),['uncertain','poll']);
});
