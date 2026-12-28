import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {host} from '../src/host.mjs';
import {hello} from '../src/protocol.mjs';
import {Queue,hash} from '../src/persistence/queue.mjs';

test('receipt survives pruning and restart without treating blocked roots as accepted',t=>{
  const dir=mkdtempSync(join(tmpdir(),'submission-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=join(dir,'room.sqlite');
  const opts={db,principal:()=>'test',capacity:()=>({pauseBackground:true}),waitMs:0};
  const data={op:'new',target:'server',value:'run once',minutes:50,id:randomUUID()};
  const key=id=>hash(id).slice(0,32);
  const first=host(opts);
  first.owner(data);first.close();
  let now=Date.now();
  const q=new Queue(db,()=>now);
  const id=key(data.id);
  q.control(id,0,'cancel');
  const blocker=key(randomUUID());
  q.create({id:blocker,target:'server',goal:'review'});
  q.transition('server',{op:'claim',step:0,id:blocker});
  q.submit('server',{op:'uncertain',step:0,id:blocker});
  const rejected=randomUUID();
  assert.throws(()=>q.create({id:key(rejected),target:'server',goal:data.value,minutes:data.minutes},{rejectUnresolved:true}),{code:'EXECUTION_UNRESOLVED'});
  q.control(blocker,0,'cancel');now+=8*86400000;q.sweep();q.close();
  const second=host(opts);
  t.after(()=>second.close());
  assert.equal(second.requestMinutes(data.id,data.target),50);
  assert.match(second.owner(data),/已归档/);
  assert.throws(()=>second.owner({...data,minutes:40}),/conflict/);
  assert.throws(()=>second.owner({...data,id:rejected}),/refused/);
  assert.equal(second.state().jobs.length,0);
});

test('a rejected Feishu assignment or offline quick question cannot start after pairing or restart',async t=>{
  const {generateKeyPairSync}=await import('node:crypto');
  const {envelope}=await import('../src/auth.mjs');
  const {command}=await import('../src/control.mjs');
  const dir=mkdtempSync(join(tmpdir(),'submission-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const opts={db:join(dir,'room.sqlite'),principal:()=>'test',capacity:()=>({pauseBackground:true}),waitMs:0};
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  let room=host(opts);
  t.after(()=>room.close());
  const replies=[];
  async function send(id,text){
    command({sender:{sender_type:'user',sender_id:{open_id:'owner'}},message:{
      message_id:'om_'+id,message_type:'text',chat_type:'p2p',chat_id:'chat',
      create_time:String(Date.now()),content:JSON.stringify({text})}},
      {owner:'owner',allowed:true,natural:true,chat:()=> 'chat',room,report:r=>replies.push(r.content.text)});
    await Promise.resolve();
  }
  await send('one','Mac 检查磁盘');
  assert.match(replies[0],/配对/);
  room.owner({op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')});
  await send('two','Mac 快问：测试');
  assert.match(replies[1],/快问需要/);
  assert.throws(()=>room.create({id:'bad',target:'mac',goal:'',quick:true}));
  room.close();room=host(opts);
  const {job}=await room.device(envelope(privateKey,{op:'poll',text:hello('host',true)}));
  assert.equal(job,null);
  await send('two','Mac 快问：测试');
  assert.equal(room.state().jobs.length,0);
  await send('one','Mac 检查磁盘');
  assert.equal(room.state().jobs.length,0);
  await send('three','Mac 快问：测试');
  await send('four','Mac 检查磁盘');
  assert.equal(room.state().jobs.length,2);
  assert.ok(room.create({id:'bad',target:'mac',goal:'valid',quick:true}).first);
});

test('Feishu distinguishes a definite rate refusal from a missing save receipt',async t=>{
  const {command}=await import('../src/control.mjs');
  const room=host({db:':memory:',principal:()=>'test',capacity:()=>({pauseBackground:true}),waitMs:0});
  t.after(()=>room.close());
  for(let i=0;i<room.options().jobsPerMinute;i++)room.create({id:randomUUID(),target:'server',goal:'test'});
  const replies=[];
  const send=async (api=room)=>{
    command({sender:{sender_type:'user',sender_id:{open_id:'owner'}},message:{
      message_id:'om_limit',message_type:'text',chat_type:'p2p',chat_id:'chat',
      create_time:String(Date.now()),content:JSON.stringify({text:'/协作 server 检查磁盘'})}},
      {owner:'owner',allowed:true,chat:()=> 'chat',room:api,report:r=>replies.push(r.content.text)});
    await Promise.resolve();
  };
  await send();
  await send();
  assert.equal(replies.length,1);
  assert.match(replies[0],/每分钟.*未排队/);
  await send({create(){throw Error('unrelated write error')}});
  assert.match(replies[1],/未确认任务已保存/);
});

for(const reason of ['queue full','rate limited','diagnostic pending']){
  test(reason+' refuses the submission permanently only when requested by the host',t=>{
    let now=1_000_000;
    const q=new Queue(':memory:',()=>now);
    t.after(()=>q.close());
    const defaults=q.options();
    q.options=()=>({...defaults,maxJobs:reason==='queue full'?1:12,jobsPerMinute:reason==='rate limited'?1:6});
    const task=()=>({id:randomUUID().replaceAll('-',''),target:'mac',goal:reason==='diagnostic pending'?'连接检查':'test',diagnostic:reason==='diagnostic pending'});
    const first=q.create(task()),direct=task(),hosted=task();
    const submit=data=>q.create(data,{rejectUnresolved:true});
    assert.throws(()=>q.create(direct),new RegExp(reason));
    assert.throws(()=>submit(hosted),{message:reason,submissionHint:/未排队/});
    if(!first.diagnostic){
      const invalid={...task(),after:'f'.repeat(32)};
      assert.throws(()=>submit(invalid),/prerequisite/);
      assert.equal(q.one('SELECT 1 FROM roots WHERE id=?',invalid.id),undefined);
    }
    q.control(first.id,0,'cancel');now+=61000;
    assert.equal(submit(hosted).state,'archived');
    assert.equal(q.get(hosted.id),undefined);
    assert.equal(q.one('SELECT accepted FROM submissions WHERE id=?',hosted.id).accepted,0);
    assert.throws(()=>submit({...hosted,goal:'different'}),/conflict/);
    assert.equal(q.create(direct).state,'queued');
    q.control(direct.id,0,'cancel');now+=61000;
    assert.equal(submit(task()).state,'queued');
  });
}
