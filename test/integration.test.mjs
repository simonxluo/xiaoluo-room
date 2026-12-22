import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPrivateKey, generateKeyPairSync} from 'node:crypto';
import {mkdtemp,readFile,realpath,writeFile,rm,symlink,unlink} from 'node:fs/promises';
import {host} from '../src/host.mjs';
import {envelope} from '../src/auth.mjs';
import {init,once} from '../src/mac.mjs';
import {name,verified} from '../src/files.mjs';
import {feishu,deliver} from '../src/feishu.mjs';
import {command} from '../src/control.mjs';
import {hash} from '../src/queue.mjs';
import {answer,dsh} from '../src/agent.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const link='https://console.example.org/xiaoluo/';
async function setup(t,opts={}) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'room-test-')));
  const room=host({capacity:()=>({pauseBackground:false}),principal:()=> 'test-owner',db:join(dir,'queue.sqlite'),root:dir,link,waitMs:0,...opts});
  t.after(async()=>{room.close();await rm(dir,{force:true,recursive:true})});
  const {publicKey}=await init(dir);
  room.owner({op:'pair',value:publicKey});
  const key=createPrivateKey(await readFile(join(dir,'device.pem')));
  const call=data=>room.device(envelope(key,data));
  return {room,dir,key,call,mac:{state:dir,root:dir,output:dir,call}};
}
async function until(f) {
  for(let i=0;i<100;i++){if(f())return;await delay(12)}
  assert.fail('timed out');
}
test('signature, expiry, replay, fake sender, stale step, no creation via device',async t=>{
  const {room,call,key}=await setup(t);
  const p=envelope(key,{op:'poll'});
  assert.deepEqual(await room.device(p),{job:null});
  await assert.rejects(room.device(p));
  await assert.rejects(room.device(envelope(key,{op:'poll'},Date.now()-61000)));
  await assert.rejects(room.device(envelope(generateKeyPairSync('ed25519').privateKey,{op:'poll'})));
  await assert.rejects(call({op:'create',target:'mac',who:'owner'}));
  assert.equal(room.state().jobs.length,0);
  room.create({id:'sample',target:'server',goal:'server job'});
  await assert.rejects(call({op:'claim',who:'server',id:room.state().jobs[0].id,step:0}));
});
test('Mac -> server -> Mac -> single Feishu post, receipts never call a model',async t=>{
  let requests=0, sent=0,asked=0;
  const send=feishu({appId:'fake',secret:()=>'',recipient:()=> 'oc_demo',request:async(url,p)=>{
    requests++;
    const ok=data=>Response.json({code:0,...data});
    if(url.endsWith('internal'))return ok({tenant_access_token:'test'});
    if(url.endsWith('images')){
      const bytes=[];for await(const chunk of p.body)bytes.push(chunk);
      assert.equal(Buffer.concat(bytes).length,Number(p.headers['Content-Length']));
      assert.match(Buffer.concat(bytes).toString(),/fixture-image/);
      return ok({data:{image_key:'image-only'}});
    }
    const data=JSON.parse(p.body);sent++;
    assert.equal(data.receive_id,'oc_demo');assert.equal(data.msg_type,'post');
    assert.match(data.content,/image-only/);assert.doesNotMatch(data.content,/fixture-image/);
    return ok({data:{message_id:'receipt'}});
  }});
  const server=async j=>{asked++;assert.equal(j.note,'export');return {op:'handoff',text:'make image'}};
  const {room,mac}=await setup(t,{server,send,handoffs:4});
  const job=room.create({target:'mac',id:'test',goal:'start'});
  const ask=async(j,out)=>{
    asked++;
    if(!j.step)return {op:'handoff',text:'export'};
    await writeFile(join(out,'photo.png'),'fixture-image');
    return {op:'finish',text:'done',filename:'photo.png'};
  };
  await once({...mac,ask});
  await until(()=>room.state().jobs[0].step===2);
  await once({...mac,ask});
  await until(()=>room.state().jobs[0].state==='done');
  assert.equal(await once({...mac,ask}),false);
  await assert.rejects(mac.call({op:'finish',id:job.id,step:2,text:'repeat'}));
  assert.deepEqual([asked,requests,sent],[3,3,1]);
});
test('diagnostic long poll wakes without DSH or message',async t=>{
  let extra=0;
  const {mac,room}=await setup(t,{waitMs:1000,send:()=>extra++});
  const worker=once({...mac,ask:()=>extra++});
  room.owner({op:'probe',id:'probe',target:'mac'});
  await worker;
  assert.equal(room.state().jobs[0].state,'done');assert.equal(extra,0);
});
test('Feishu command must be a fresh owner DM and deduplicates',async t=>{
  const {room}=await setup(t);
  const event={sender:{sender_type:'user',sender_id:{open_id:'user'}},
    message:{message_id:'om_1',message_type:'text',chat_type:'p2p',chat_id:'chat',content:JSON.stringify({text:'/协作 mac 60m video'}),create_time:String(Date.now())}};
  const ack=[];
  const opts={owner:'user',room,chat:()=> 'chat',allowed:true,report:m=>ack.push(m.content.text)};
  assert.equal(command({...event,sender:{sender_type:'app'}},opts),false);
  command(event,{...opts,owner:'someone'});
  assert.equal(room.state().jobs.length,0);
  command(event,opts);command(event,opts);
  await delay(1);assert.equal(ack.length,1);assert.match(ack[0],/Mac 任务 [0-9a-f]{8} 已保存/);
  assert.equal(room.state().jobs.length,1);assert.equal(room.state().jobs[0].goal,'video');
});
test('failed provider call is uncertain and never auto-resends',async t=>{
  let sent=0;
  const {room,mac}=await setup(t,{send:async()=>{sent++;throw Error('lost receipt')}});
  room.create({id:'1',goal:'create',target:'mac'});
  await once({...mac,ask:async()=>({op:'finish',text:'done'})});
  await until(()=>room.state().jobs[0].state==='unknown');
  assert.equal(sent,1);
});
test('symlink and hash mismatch must fail closed, large originals are never uploaded to IM',async t=>{
  const {dir}=await setup(t);
  const id='f'.repeat(32),f={sha:hash('ok'),size:2,ext:'zip'};
  const path=join(dir,name(id,f));
  await symlink(join(dir,'device.pem'),path);await assert.rejects(verified(dir,id,f));
  await unlink(path);await writeFile(path,'no');await assert.rejects(verified(dir,id,f));
  assert.throws(()=>name(id,{...f,ext:'../../foo'}));
  const original={sha:hash('MOV'),size:3,ext:'mov'},preview={sha:hash('MP4'),size:3,ext:'mp4',duration:2000};
  await writeFile(join(dir,name(id,original)),'MOV');await writeFile(join(dir,name(id,preview)),'MP4');
  const result=JSON.stringify({text:'video',artifact:{original,preview}});
  await deliver({id,result},{root:dir,link,send:async({content,upload})=>{
    assert.equal(upload.f.sha,preview.sha);
    for await(const chunk of upload.stream)assert.equal(chunk.toString(),'MP4');
    content(upload,'key');
    assert.equal(content().zh_cn.content[2][0].href,link+'files/'+id);
  }});
});
test('DSH uses an isolated session, embedded commands never finish or hand off',async()=>{
  const ask=dsh({createSession:async()=> 'dedicated',workspaceSession:s=>({ask:async(prompt,opts)=>{
    assert.equal(s,'dedicated');assert.equal(opts.finalAnswerOnly,true);assert.match(prompt,/goal/);
    return '{"op":"handoff","text":"move"}';
  }})},'/workspace');
  assert.equal((await ask({id:'1',target:'server',expires:Date.now()+5000,goal:'start'})).op,'handoff');
  assert.equal(answer('some {"op":"handoff"}').op,'needs_input');
  assert.equal(answer('{"op":"create","text":"x"}').op,'needs_input');
});
