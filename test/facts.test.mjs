import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {command} from '../src/control.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {env} from '../src/env.mjs';
import {planIntent} from '../src/conversation/intent.mjs';
import {meetingText} from '../src/conversation/facts-service.mjs';
import {registerMacFacts,registerServerFacts,serverEvents} from '../src/facts-tool.mjs';
import {exposeMeetingFacts} from '../src/conversation/meeting-facts.mjs';
import {bindWork} from '../src/execution/work-scope.mjs';
import {classify} from '../src/execution/permissions.mjs';

function fixture(t){
  const now=Date.now();
  const snapshot={role:'server',state:'online',protocol:'room/1',cursor:4,generation:'first',messages:[
    {who:'server',t:now-4,id:1,nonce:'message-1',text:'@mac 确认一下'},
    {who:'server',t:now-3,id:2,nonce:'message-2',text:'@mac 收到吗'},
    {who:'mac',t:now-2,id:3,nonce:'message-3',text:'回复 #2 测试摘录'},
    {who:'mac',t:now-1,id:4,nonce:'message-4',text:'password=invalid-password'}
  ]};
  t.after(exposeMeetingFacts({status:()=>snapshot}));
  const source={chat:'oc_private',session:'first',workspace:'w'};
  const room=host({db:':memory:',protectWrites:true,principal:()=> 'owner',origin:()=>source,
    waitMs:0,capacity:()=>({pauseBackground:false}),server:()=>assert.fail('unexpected dispatch'),send:async()=>'sent'});
  t.after(()=>room.close());
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const rpc=data=>room.device(envelope(privateKey,data));
  const notices=[];
  let seq=0;
  function incoming(text,extra={},allowed=true){
    const event={sender:{sender_type:'user',sender_id:{open_id:'owner'}},
      message:{message_id:'om_read'+(++seq),message_type:'text',chat_type:'p2p',chat_id:source.chat,
        content:JSON.stringify({text}),create_time:String(now),...extra}};
    for(let i=0;i<3;i++)command(event,{room,natural:true,owner:'owner',allowed,
      chat:()=>source.chat,report:async m=>notices.push(m.content.text)});
  }
  return {room,source,snapshot,incoming,notices,rpc,privateKey};
}
function tool(t,register,call){
  let def;
  register({effect(fn){const cleanup=fn();if(cleanup)t.after(cleanup)},
    tools:{register(value){def=value}},on:name=>name},call);
  assert.equal(def.name,'room_facts');
  return (id,args={},signal)=>def.execute(args,{agent:{session:{id}},signal});
}

test('direct private reads consume one authenticated event without dispatch or guessing a reply',async t=>{
  const {room,incoming,notices}=fixture(t);
  for(const text of ['Mac小罗回复了吗？','房间 #3','Mac 小罗刚才说了什么','他回复了吗','刚才那单怎么样了',
    '他那边做到哪了','Mac 今天跑了什么','话说你能和mac小罗说话吗','恢复协作上下文','任务 abcdef12 进度'])incoming(text);
  for(const opt of [{thread_id:'th'},{root_id:'rt'},{parent_id:'parent'},{chat_type:'group'},
    {chat_id:'another'},{create_time:'3'}])incoming('房间 #3',opt);
  incoming('房间 #3',{},false);
  for(const text of ['“房间 #3”','如果 Mac 回复了吗','Mac说了什么？然后执行指令','请转述 Mac 回复了吗'])assert.equal(planIntent(text),null);
  await tick();
  assert.equal(notices.length,10);
  assert.match(notices[0],/#3.*回复了 #2/);
  assert.match(notices[1],/测试摘录/);
  assert.match(notices[2],/内容已隐藏/);
  assert.match(notices[3],/哪条/);
  assert.match(notices[7],/留言/);
  assert.doesNotMatch(notices.join(''),/invalid-password/);
  assert.deepEqual(room.state().jobs,[]);
  assert.equal(room.contact(),false);
});

test('time order, a quoted number, a gap or stale data never prove a reply',t=>{
  const {snapshot}=fixture(t);
  const plan=planIntent('房间 #1 回复了吗');
  for(const text of ['今天提到回复 #1','回复 #11','引用“回复 #1”','答 #1abc']){
    snapshot.messages[2].text=text;
    assert.match(meetingText(plan),/无法确认/);
  }
  snapshot.messages[2].text='回复 #1 好';
  assert.match(meetingText(plan),/标注回复了 #1/);
  assert.doesNotMatch(meetingText(plan,snapshot,Date.now()+env.facts.meetingMaxAgeMs),/标注回复/);
  assert.match(meetingText({...plan,id:99}),/无法核对/);
  for(const gap of ['missing','reset'])assert.match(meetingText(plan,{...snapshot,gap}),/断层/);
  snapshot.state='idle';
  assert.match(meetingText(plan),/无法核对/);
});

test('signed Mac and local owner read the same metadata with isolated work and no synthetic heartbeats',async t=>{
  const {room,source,rpc,privateKey}=fixture(t);
  const local=tool(t,registerServerFacts),remote=tool(t,registerMacFacts,rpc);
  assert.equal(serverEvents().on('session/event'),'session/event');
  assert.equal(serverEvents().on('unrelated'),undefined);
  const a=await local('first'),b=await remote('local');
  assert.ok(a.available&&b.available&&b.validForMs<=env.facts.validForMs);
  assert.equal(a.meeting.cursor,b.meeting.cursor);
  assert.equal(a.meeting.markedReply.id,3);
  assert.doesNotMatch(JSON.stringify([a,b]),/摘录|password|确认一下/);
  assert.equal(room.contact(),false);
  const raw=envelope(privateKey,{op:'roomFacts'});
  await room.device(raw);
  await assert.rejects(room.device(raw));
  const job=room.create({id:'bound',target:'mac',goal:'private measurement',origin:source,localOnly:true});
  assert.equal((await local('first')).tasks.tasks[0].id,job.id);
  assert.equal((await local('other')).tasks,undefined);
  assert.equal((await remote('first')).tasks,undefined);
  assert.equal((await remote('local',{id:job.id})).available,false);
  assert.equal((await rpc({op:'roomFacts',session:'first'})).available,false);
  const released=bindWork('local',job);
  t.after(released);
  assert.equal((await remote('local')).available,false);
  await rpc({op:'poll',text:hello('host',true)});
  const {id,step}=job;
  await rpc({protocol,op:'claim',id,step,capabilities:receiverApprovals('host')});
  assert.equal((await remote('local')).work.id,id);
  assert.equal((await rpc({op:'roomFacts',id,step:step+1})).available,false);
  assert.equal((await rpc({op:'roomFacts',id,step,session:'first'})).available,false);
  const overlap=bindWork('local',job);
  assert.equal((await remote('local')).available,false);
  overlap();
  assert.equal((await remote('local',{},AbortSignal.abort())).available,false);
  source.session='changed';
  assert.equal((await remote('local')).available,false);
  source.session='first';
  await rpc({protocol,op:'finish',id,step,text:'finished'});
  assert.equal((await remote('local')).available,false);
});

test('an in-flight request cannot outlive its step, a second host or provider cannot pick a binding',async t=>{
  const {rpc}=fixture(t);
  const local=tool(t,registerServerFacts);
  const other=fixture(t);
  assert.equal((await local('first')).available,false);
  assert.equal((await other.rpc({op:'roomFacts'})).meeting.state,'unknown');
  const release=bindWork('local',{id:'0'.repeat(32),step:0,target:'mac'});
  const mac=tool(t,registerMacFacts,async()=>{const value=await rpc({op:'roomFacts'});release();return value});
  assert.equal((await mac('local')).available,false);
  const args={name:'room_facts',definition:{name:'room_facts'}};
  assert.equal((await classify({...args,arguments:Object.freeze({})})).kind,'routine');
  assert.equal((await classify({...args,arguments:Object.freeze({id:'spoof'})})).kind,'once');
})

test('progress and reply lookups never create work and only quote a correlated answer',async t=>{
  const {room,incoming,notices,snapshot}=fixture(t);
  snapshot.messages.at(-1).text='other topic';
  for(const s of ['帮我看看 Mac 的回复','房间 #2 回复了什么','查看 Mac 回复 #2','Mac 回复了什么',
    '看下 Mac 上一个任务的结果','查询 Mac 任务 #abcdef12 结果','查一下Mac旧任务编号和进度'])incoming(s);
  await tick();
  assert.equal(notices.length,7);
  for(const reply of notices.slice(0,4)){
    assert.match(reply,/测试摘录/);
    assert.doesNotMatch(reply,/收到吗|other topic/);
  }
  assert.deepEqual(room.state().jobs,[]);
  snapshot.messages[2].text='another topic';
  assert.doesNotMatch(meetingText(planIntent('Mac 回复了什么')),/topic|收到吗/);
});

test('an unbound inbound event cannot acquire a later workspace on replay',async t=>{
  const {notices,source,incoming}=fixture(t);
  const id={message_id:'om_old'};
  source.session='';
  incoming('恢复协作上下文',id);
  await tick();
  source.session='new';
  incoming('恢复协作上下文',id);
  await tick();
  source.session='';
  incoming('恢复协作上下文',id);
  await tick();
  assert.equal(notices.length,1);
  assert.match(notices[0],/未绑定/);
});

test('recheck authorizations after the final await across installation roots',async t=>{
  const {source}=fixture(t);
  const local=tool(t,registerServerFacts);
  const pending=local(source.session);
  source.workspace='/another-workspace';
  assert.equal((await pending).available,false);
  const release=bindWork('agent',{target:'server',id:'a'.repeat(32),step:0});
  const delayed=local('agent');
  release();
  assert.equal((await delayed).available,false);
});

test('a newer direct invitation supersedes old replies and a vague question lists both kinds of evidence',async t=>{
  const {room,source,snapshot,notices,incoming}=fixture(t);
  const job=room.create({id:'alias',target:'mac',goal:'new item',origin:source,localOnly:true});
  for(const alias of ['小罗（Mac）','@Mac小罗','@苹果电脑']){
    snapshot.messages[3]={who:'server',id:4,nonce:'message-4',text:alias+'，确认吗',t:Date.now()};
    const msg=meetingText(planIntent('Mac回复了吗'));
    assert.match(msg,/#4/);
    assert.doesNotMatch(msg,/标注回复了 #2/);
  }
  incoming('Mac 回了吗');
  incoming('他回了吗');
  await tick();
  for(const text of notices){
    assert.match(text,/#4/);
    assert.ok(text.includes(job.id.slice(0,8)));
  }
  snapshot.messages.pop();
  snapshot.cursor=3;
  snapshot.messages.forEach(m=>m.t-=env.facts.meetingMaxAgeMs+1);
  const a=await tool(t,registerServerFacts)('first');
  assert.equal(a.meeting.question.stale,true);
  assert.equal(a.meeting.lastMac.stale,true);
  assert.equal(a.meeting.markedReply,null);
});
