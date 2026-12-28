import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {command} from '../src/control.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';

const check='让 Mac 做个四项自查：网络、磁盘、CPU、内存';
const compare='对比 Mac 和服务器的CPU、内存';

async function until(done) {
  for(let i=0;i<30&&!done();i++) await tick();
  assert.ok(done(),'the local scheduler did not reach the expected state');
}

function fixture(t) {
  let source={chat:'oc_room',session:'first',workspace:'/project'},seq=0;
  const notices=[],sent=[],executed=[];
  const room=host({
    db:':memory:',protectWrites:true,origin:()=>source,principal:()=> 'owner',
    waitMs:0,capacity:()=>({pauseBackground:false}),
    server:async job=>{
      executed.push(job);
      return {op:'finish',text:'服务器记录 2 GiB'};
    },
    send:async msg=>{
      sent.push({text:msg.content.text,valid:msg.valid(source.chat),source});
      return 'provider-receipt';
    }
  });
  t.after(()=>room.close());
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const rpc=data=>room.device(envelope(privateKey,data));
  const poll=async ()=>(await rpc({op:'poll',text:hello('host',true)})).job;
  const claim=({id,step})=>rpc({protocol,op:'claim',id,step,capabilities:receiverApprovals('host')});
  const finish=({id,step},text)=>rpc({protocol,op:'finish',id,step,text});
  function incoming(text,count=1) {
    const raw={
      sender:{sender_type:'user',sender_id:{open_id:'owner'}},
      message:{chat_type:'p2p',chat_id:source.chat,message_id:'om_'+(++seq),message_type:'text',
        create_time:String(Date.now()),content:JSON.stringify({text})}
    };
    for(let i=0;i<count;i++)assert.equal(command(raw,{
      owner:'owner',chat:()=>source.chat,allowed:true,natural:true,room,
      report:async msg=>{notices.push(msg.content.text);}
    }),true,text);
  }
  return {room,notices,sent,executed,incoming,poll,claim,finish,
    switchTo:fields=>source={...source,...fields},jobs:()=>room.state().jobs};
}

test('32 identical Feishu events admit one real Mac check and only one signed claim',async t=>{
  const {incoming,poll,claim,finish,jobs,notices,sent,executed}=fixture(t);
  incoming(check,32);
  const job=await poll();
  assert.equal(job.goal,check);
  assert.equal(job.diagnostic,0);
  assert.equal(jobs().length,1);
  assert.equal(notices.length,1);
  assert.match(notices[0],/已保存/);
  const claims=await Promise.allSettled(Array.from({length:32},()=>claim(job)));
  assert.deepEqual(claims.filter(x=>x.status==='fulfilled').map(x=>x.value.state),['running']);
  assert.equal(await poll(),null);
  await finish(job,'四项已核对');
  await finish(job,'四项已核对');
  await until(()=>jobs()[0].state==='done');
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/四项已核对/);
  assert.equal(sent[0].valid,true);
  assert.equal(executed.length,0);
});

test('a replayed comparison joins a local server result and a signed Mac result in one delivery',async t=>{
  const {incoming,poll,claim,finish,jobs,notices,sent,executed}=fixture(t);
  incoming(compare,32);
  const job=await poll();
  await claim(job);
  await until(()=>jobs().some(j=>j.target==='server'&&j.state==='ready'));
  assert.equal(jobs().length,2);
  assert.equal(executed.length,1);
  assert.equal(notices.length,1);
  for(const item of [job,executed[0]]){
    assert.match(item.goal,/只读.*cpu、内存/i);
    assert.doesNotMatch(item.goal,item.target==='mac'?/服务器/:/mac/i);
    assert.equal(item.left_count,0);
  }
  assert.equal(sent.length,0);
  await finish(job,'本机记录 8 GiB');
  await until(()=>jobs().every(j=>j.state==='done'));
  assert.equal(sent.length,1);
  assert.equal(sent[0].valid,true);
  assert.match(sent[0].text,/Mac · 本机记录 8 GiB/);
  assert.match(sent[0].text,/服务器 · 服务器记录 2 GiB/);
});

test('status replays read only the bound snapshot without queuing a probe or model task',async t=>{
  const {incoming,poll,jobs,notices,sent,executed}=fixture(t);
  const questions=['Mac 现在是不是在线？','和mac聊聊，问下他啥情况',
    '问下他那边最新的任务怎么样了，我这边离开家了，不在mac身边','/协作 状态','/协作 资源'];
  for(const question of questions)incoming(question,32);
  await tick();
  assert.equal(notices.length,questions.length);
  assert.match(notices[0],/本会话没有匹配/);
  assert.equal(await poll(),null);
  assert.deepEqual(jobs(),[]);
  assert.equal(executed.length+sent.length,0);
});

for(const field of ['session','workspace','chat']){
  test('changing '+field+' invalidates the old offer, server dispatch and status lookup',async t=>{
    const {incoming,poll,claim,room,switchTo,notices,sent,executed}=fixture(t);
    incoming(compare);
    const old=await poll();
    const source=switchTo({[field]:'other'});
    await assert.rejects(claim(old));
    assert.equal(await poll(),null);
    incoming('Mac 任务进度怎么样？');
    await tick();
    assert.match(notices.at(-1),/本会话没有匹配/);
    assert.ok(!notices.at(-1).includes(old.id.slice(0,8)));
    assert.match(room.inspect(old.id,source),/未找到/);
    assert.equal(executed.length+sent.length,0);
    incoming(check);
    const current=await poll();
    assert.notEqual(current.id,old.id);
    assert.equal(current.id,room.latest(source,'mac'));
    assert.equal((await claim(current)).state,'running');
  });
}

test('a switch before the acceptance or after claim cannot leak receipts into another session',async t=>{
  const {incoming,poll,claim,finish,switchTo,jobs,notices,sent}=fixture(t);
  incoming(check);
  switchTo({session:'other'});
  await tick();
  assert.equal(notices.length,0);
  switchTo({session:'first'});
  const job=await poll();
  await claim(job);
  switchTo({session:'other'});
  await finish(job,'第一会话的私有内容');
  await tick();
  assert.equal(jobs()[0].state,'ready');
  assert.equal(sent.length,0);
  assert.equal(notices.length,0);
});

test('diagnostic accepts only a fixed connectivity probe, never an arbitrary model prompt',async t=>{
  const {room,poll,claim,finish,jobs,sent,executed}=fixture(t);
  assert.throws(()=>room.create({id:'bad',target:'mac',goal:check,diagnostic:true}),/diagnostic/);
  const probe={op:'probe',id:'probe',target:'mac'};
  for(const extra of [{goal:check},{value:check},{quick:true}])
    assert.throws(()=>room.owner({...probe,...extra}));
  assert.deepEqual(jobs(),[]);
  room.owner(probe);
  const job=await poll();
  assert.equal(job.goal,'连接检查');
  assert.equal(job.diagnostic,1);
  await claim(job);
  await finish(job,'连接正常');
  await tick();
  assert.equal(sent.length+executed.length,0);
});
