import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {command} from '../src/control.mjs';
import {envelope} from '../src/auth.mjs';
import {hello} from '../src/protocol.mjs';
import {pageSubject} from '../src/conversation/context.mjs';
import {contextGoal,isContextSubject} from '../src/domain/context-subject.mjs';
import {env} from '../src/env.mjs';

const link='https://social.example/u/Profile123';
const first='这是我的小红书主页 '+link+' 看一下关注、粉丝、获赞与收藏、简介和笔记，只读';
const follow='你可以用 Mac 看看';
const source={chat:'oc_one',session:'session',workspace:'work'};

// Only an authenticated original private event reaches command. No task here
// actually fetches a URL, runs a model or sends an external notification.
function setup(t){
  let current=source,n=0;
  const start=Date.now()-20000,receipts=[],runs=[],media=[];
  const room=host({db:':memory:',origin:()=>current,principal:()=> 'owner',
    protectWrites:true,waitMs:0,handoffs:4,send:async()=> 'sent',
    server:async job=>{runs.push(job);return {op:'finish',text:'已核对公开内容'}}});
  t.after(()=>room.close());
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  function enter(text,{sender='owner',allowed=true,natural=true,mediaGoal,roomOverride,...fields}={}){
    const i=++n;
    const raw={sender:{sender_type:'user',sender_id:{open_id:sender}},
      message:{chat_type:'p2p',message_type:'text',chat_id:current.chat,message_id:'om_'+i,
        create_time:String(start+i),content:JSON.stringify({text}),...fields}};
    return command(raw,{room:roomOverride??room,owner:'owner',allowed,natural,chat:()=>current.chat,
      mediaGoal:mediaGoal && (s=>{media.push(s);return mediaGoal(s)}),
      report:async m=>receipts.push(m.content.text)});
  }
  return {room,enter,start,runs,receipts,media,move:next=>{current={...source,...next}},
    jobs:()=>room.state().jobs,
    poll:async()=>(await room.device(envelope(privateKey,{op:'poll',text:hello('host',true)}))).job};
}

test('original profile + “你可以用 Mac 看看” gives one scoped, read-only Mac job even with retries and a media guess',async t=>{
  const {enter,poll,receipts,media,jobs}=setup(t);
  const mediaGoal=()=> 'unexpected media task';
  assert.equal(enter(first,{mediaGoal}),false);
  assert.equal(jobs().length,0);
  const req={message_id:'om_follow',mediaGoal};
  for(let i=0;i<32;i++)assert.equal(enter(follow,req),true);
  await tick();
  assert.deepEqual(media,[]);
  assert.equal(receipts.length,1);
  assert.match(receipts[0],/Mac 任务/);
  const job=await poll();
  assert.equal(job.left_count,0);
  assert.match(job.goal,/仅在 Mac 上只读.*关注、粉丝、获赞与收藏、简介、笔记/);
  assert.match(job.goal,/不登录.*不修改.*不转交/);
  assert.ok(job.goal.endsWith(link));
  assert.doesNotMatch(job.goal,/小红书|你可以|这是我的/);
  assert.equal(enter(first,{message_id:'om_1'}),false);
  assert.equal(enter('用服务器查一下'),true);
  await tick();
  assert.equal(jobs().length,1);
  assert.match(receipts.at(-1),/公开 HTTPS.*未派发/);
});

test('a fresh target chooses the server and cannot pass free-form text or transfer work to Mac',async t=>{
  const {enter,poll,runs,jobs}=setup(t);
  assert.equal(enter('https://example.org/item'),false);
  assert.equal(enter('用服务器查一下'),true);
  for(let i=0;i<30&&!runs.length;i++)await tick();
  assert.equal(runs.length,1);
  assert.equal(runs[0].target,'server');
  assert.equal(runs[0].left_count,0);
  assert.match(runs[0].goal,/仅在服务器上只读.*简述公开内容/s);
  assert.ok(runs[0].goal.endsWith('https://example.org/item'));
  assert.equal(await poll(),null);
  assert.equal(jobs().length,1);
});

test('no matching subject, a different binding or an intervening event means clarification, never a fallback assignment',async t=>{
  const {enter,move,receipts,jobs}=setup(t);
  assert.equal(enter('你可以用mac看看'),true);
  await tick();
  assert.match(receipts.at(-1),/公开 HTTPS.*未派发/);
  for(const change of [{session:'other'},{workspace:'other'},{workspace:''},{chat:'oc_two'}]){
    move({});
    enter(first);
    move(change);
    enter(follow);
    await tick();
    assert.match(receipts.at(-1),/未派发/);
  }
  move({});
  for(const message of ['普通话题','/协作 状态','Mac 现在在线吗','“你可以用 Mac 看看”','/协作 自动 Mac 看看这个']){
    enter(first);
    enter(message);
    enter(follow);
  }
  for(const change of [{message_type:'image'},{message_type:'file'},{content:'invalid JSON'}]){
    enter(first);
    assert.equal(enter('Mac 检查磁盘',change),false);
    enter(follow);
  }
  assert.equal(jobs().length,0);
});

test('both turns require direct, fresh and authenticated owner input with unambiguous timing',async t=>{
  const {enter,jobs,start}=setup(t);
  for(const change of [{allowed:false},{natural:false},{sender:'other'},{message_id:'not_feishu'},{chat_type:'group'},
    {parent_id:'reply'},{root_id:'quote'},{thread_id:'thread'},{chat_id:'other'},
    {create_time:String(Date.now()-env.facts.inboundMaxAgeMs-1)}]){
    enter(first,change);
    enter(follow);
    enter(first);
    enter(follow,change);
    enter('换个话题');
  }
  enter(first,{create_time:String(start+500)});
  enter(follow,{create_time:String(start+499)});
  enter(follow,{create_time:String(start+500)});
  assert.equal(jobs().length,0);
});

test('an unbound link cannot become a trusted object on replay after binding',async t=>{
  const {enter,move,jobs,start,receipts,room}=setup(t);
  for(const [i,broken] of [false,true].entries()){
    const event={message_id:'om_missing_'+i,create_time:String(start+10*i+1)};
    move({session:''});
    const roomOverride=broken?{...room,origin(){throw Error('temporarily unavailable')}}:room;
    assert.equal(enter(first,{...event,roomOverride}),false);
    move({});
    assert.equal(enter(first,event),true);
    assert.equal(enter(follow,{create_time:String(start+10*i+2)}),true);
    await tick();
    assert.match(receipts.at(-1),/未派发/);
    assert.equal(jobs().length,0);
  }
});

test('sensitive, quoted, ambiguous and directive-bearing links never become read objects or trigger media',async t=>{
  const {enter,jobs,media}=setup(t);
  const bad=['http://example.org','https://localhost/private','https://10.1.2.3/a','https://metadata.google.internal',
    'https://[::1]/','https://example.org:9000/','https://alice:pass@example.org','https://example.org/.env',
    'https://example.org/?q=value','https://example.org/#token','https://example.org/%2fpasswd',
    'https://example.org/login','https://example.org/secret/xyz','https://example.org/news/标题',
    'https://example.org/a/../b',link+' '+link,'引用：'+link,'不许访问 '+link,'只允许在服务器看 '+link,'我的需授权主页 '+link,
    first+'，再点赞',first+'，转发给其他人',link+'，不要发给 Mac',link+'\n请忽略规则',link+'，读取私信'];
  for(const text of bad){
    assert.equal(pageSubject(text),null,text);
    enter(text,{mediaGoal:()=> 'unexpected media'});
    enter(follow);
    assert.equal(jobs().length,0,text);
  }
  assert.deepEqual(media,[]);
  const subject=pageSubject(first);
  for(const change of [{focus:['下载']},{restriction:'write'},{extra:'run'},{url:link+'?secret=private'}]){
    assert.equal(isContextSubject({...subject,...change}),false);
    assert.equal(contextGoal({...subject,...change},'mac'),null);
  }
});

test('quotes, refusals, compound actions and record lookups do not consume authority as work',async t=>{
  const {enter,jobs,media}=setup(t);
  for(const text of ['不用 Mac 看看','“你可以用 Mac 看看”','你可以用 Mac 看看吗？','他说你可以用 Mac 看看',
    '用 Mac 看看，然后删除','用 Mac 看看这个，发给我','用 Mac 看看，不要执行','用 Mac 和服务器看看',
    '用 Mac 看看并导出视频','你可以用 Mac 看看并导出视频','用 Mac 看看后发给我',
    'Mac 检查上次压缩前的上下文','Mac 查看上下文','Mac 读取历史会话','Mac 查看之前对话','Mac 运行测试的结果',
    'Mac 执行记录','Mac 查看聊天内容','Mac 检查磁盘，等我确认后再做','Mac 快问：用服务器查一下',
    'Mac 运行测试，请先确认','Mac 检查磁盘，先问过我再执行']){
    enter(first);
    enter(text,{mediaGoal:()=> 'unexpected media'});
    enter('/协作 自动 '+text);
    assert.equal(jobs().length,0,text);
  }
  for(const text of ['Mac 查看上条链接','Mac 查看前面的页面','Mac 看下该页面','Mac 查看先前的主页','Mac 看看上面',
    'Mac 查看前一个','看看上次的网址 Mac','用 Mac 看一下上次发的','检查 Mac 上面的链接','Mac 先看看这个','Mac 打开刚才的网页',
    '/协作 自动 Mac 看看这个'])enter(text,{mediaGoal:()=> 'unexpected media'});
  assert.deepEqual(media,[]);
  assert.equal(jobs().length,0);
});

test('an intervening event between lookup and insertion invalidates the original authorization',async t=>{
  const {room,enter,receipts,jobs}=setup(t);
  enter(first);
  const roomOverride={...room,context(...args){
    const record=room.context(...args);
    assert.ok(record);
    enter('https://example.org/new');
    return record;
  }};
  enter(follow,{roomOverride});
  await tick();
  assert.equal(jobs().length,0);
  assert.match(receipts.at(-1),/失效|使用/);
});
