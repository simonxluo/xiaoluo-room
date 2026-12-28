import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { host } from '../src/host.mjs';
import { Queue } from '../src/persistence/queue.mjs';
import { answer } from '../src/agent.mjs';
import { init } from '../src/mac.mjs';
import { validate } from '../src/files.mjs';
import { envelope } from '../src/auth.mjs';

function local(t) {
  const dir = mkdtempSync(join(tmpdir(),'privacy-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('a new owner cannot inherit the previous queue or device across restart',t=>{
  const db=join(local(t),'q.sqlite');
  let owner='first';
  const opts={db,principal:()=>owner,server:async()=>({op:'finish',text:'ok'})};
  const service=host(opts);
  service.create({id:'single',target:'server',goal:'fixture'});
  owner='next';
  assert.throws(()=>service.state());
  assert.throws(()=>service.owner({op:'probe',id:'two',target:'server'}));
  assert.throws(()=>service.download('old',{},'GET'));
  service.close();
  assert.throws(()=>host(opts),/different owner/);
  owner='first';
  const original=host(opts);
  assert.equal(original.state().jobs.length,1);original.close();
  assert.equal(statSync(db).mode & 0o777,0o600);
});
test('an unbound nonempty database must not be silently adopted',t=>{
  const db=join(local(t),'previous.sqlite');
  const old=new Queue(db);
  old.create({id:'1'.repeat(32),target:'mac',goal:'fixture'});old.close();
  assert.throws(()=>host({db,principal:()=> 'other'}),/verification/);
});
test('sensitive text cannot be stored as goals, progress, handoffs or results',()=>{
  const q=new Queue(':memory:');
  const item={id:'7'.repeat(32),target:'mac'};
  const secret=['Bearer','x'.repeat(22)].join(' ');
  assert.throws(()=>q.create({...item,goal:secret}));
  assert.throws(()=>answer(JSON.stringify({op:'handoff',text:secret})));
  q.create({...item,goal:'process an image'});
  q.transition('mac',{...item,step:0,op:'claim'});
  for(const op of ['progress','handoff','finish']) {
    assert.throws(()=>q.transition('mac',{...item,step:0,op,text:secret}));
  }
  assert.equal(q.get(item.id).state,'running');
  assert.ok(!JSON.stringify(q.get(item.id)).includes(secret));q.close();
});
test('device events and file descriptors have no arbitrary metadata channel',async t=>{
  const dir=local(t);
  const {publicKey}=await init(dir);
  const service=host({principal:()=> 'test',db:join(dir,'queue.sqlite'),waitMs:0});
  service.owner({op:'pair',value:publicKey});
  const key=readFileSync(join(dir,'device.pem'));
  await assert.rejects(service.device(envelope(key,{op:'poll',who:'server'})));
  assert.throws(()=>validate({original:{sha:'f'.repeat(64),size:5,ext:'png',path:'/ignored'}}));
  service.close();
  chmodSync(join(dir,'device.pem'),0o644);
  await assert.rejects(init(dir));
});
