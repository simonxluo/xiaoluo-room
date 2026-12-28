import test from 'node:test';
import assert from 'node:assert/strict';
import {command,describe} from '../src/control.mjs';
import {planIntent} from '../src/conversation/intent.mjs';
import {meetingText,factsText} from '../src/conversation/facts-service.mjs';
import {exposeMeetingFacts} from '../src/conversation/meeting-facts.mjs';

const source={chat:'oc_local',session:'original',workspace:'workspace'};
const state={jobs:[],dispatch:{mac:{status:'ready'},server:{status:'ready'}}};

// Exercise the real bridge entry with an in-memory event ledger. No device,
// scheduler or external transport participates in these routing tests.
function bridge({mediaGoal,enabled=true,bound=true,natural=true}={}){
  const jobs=[],replies=[],queries=[],ledger=new Map();
  const room={
    options:()=>({serverMinutes:15,macMinutes:60}),
    ...(bound?{origin:()=>source}:{}),
    inbound(id,origin,route){
      assert.equal(origin,source);
      const prior=ledger.get(id);
      if(!prior && route)ledger.set(id,route);
      return prior;
    },
    relayEnabled:()=>enabled,
    create(job){
      assert.ok(!ledger.has(job.id));
      ledger.set(job.id,'work');
      jobs.push(job);
      return {first:true,id:'a'.repeat(32)};
    },
    taskFacts(origin,plan){
      assert.equal(origin,source);
      queries.push(plan);
      return {status:'none',tasks:[]};
    },
    scopedState:()=>state,state:()=>state
  };
  let seq=0;
  async function incoming(text,{sender='owner',allowed=true,...fields}={}){
    const event={sender:{sender_type:'user',sender_id:{open_id:sender}},
      message:{message_id:'om_read_'+(++seq),message_type:'text',chat_id:source.chat,chat_type:'p2p',
        create_time:String(Date.now()),content:JSON.stringify({text}),...fields}};
    const handled=command(event,{owner:'owner',room,allowed,natural,mediaGoal,chat:()=>source.chat,
      report:async response=>replies.push(response.content.text)});
    await Promise.resolve();
    return handled;
  }
  return {room,jobs,replies,queries,incoming};
}

test('complete record phrases win over device verbs, time modifiers and media routing',async()=>{
  const {incoming,jobs,replies,queries}=bridge({mediaGoal:()=>assert.fail('read reached media adapter')});
  const inputs=[
    ['查一下 Mac 任务列表','tasks'],['查看 Mac 的上次执行结果','tasks'],['查询 Mac 最新消息','meeting'],
    ['查询 Mac 最新消息？！','meeting'],['Mac，查看任务列表。','tasks'],['Mac：看一下上个任务的结果','tasks'],
    ['请看一下 Mac 的任务历史','tasks'],['Mac 帮我看下任务记录','tasks'],['查看 房间消息 #7','meeting'],
    ['读取 Room 里的最新消息','meeting'],['上次的任务','tasks'],['查看Mac 任务编号：#ABCDEF12 结果','tasks']
  ];
  for(const [input,kind] of inputs){
    assert.equal(planIntent(input)?.kind,kind,input);
    for(const text of [input,'/协作 自动 '+input])assert.equal(await incoming(text),true,text);
  }
  assert.equal(replies.length,inputs.length*2);
  assert.equal(queries.at(-1).prefix,'abcdef12');
  assert.equal(queries.at(-1).target,'mac');
  assert.equal(jobs.length,0);
});

test('a room lookup identifies its actual last speaker, not the last Mac or an inferred reply',()=>{
  const now=Date.now();
  const snapshot={state:'online',role:'server',protocol:'room/1',generation:'first',cursor:2,messages:[
    {who:'mac',id:1,nonce:'message-1',t:now-2,text:'之前的发言'},{who:'server',id:2,nonce:'message-2',t:now-1,text:'最新发言'}]};
  const text=meetingText(planIntent('查看 Room 最新消息'),snapshot,now);
  assert.match(text,/服务器 #2.*最新发言/);
  assert.doesNotMatch(text,/之前的发言|已回复/);
  assert.match(meetingText(planIntent('Mac 最新消息'),snapshot,now),/Mac #1.*之前的发言/);
  snapshot.messages[1].text='password=example-private';
  assert.doesNotMatch(meetingText(planIntent('查看房间消息'),snapshot,now),/example-private/);
});

test('ambiguous records, restrictions, quoted speech and mixed requests do not become media or work',async()=>{
  const {incoming,jobs}=bridge({mediaGoal:()=> '替换为媒体操作'});
  for(const text of ['查看 Mac 历史任务执行情况','读取 Mac 的任务结果摘要','查看 Mac 已完成的任务有哪些',
    '查看 Mac 的任务列表，然后重跑','Mac 检查磁盘，先别执行','查一下服务器日志，不要上传',
    '禁止使用 Mac，检查服务器','请转述给 Mac 检查磁盘','如果让 Mac 渲染视频会如何',
    '“Mac 运行测试”','Mac 渲染视频。然后清理目录','查看 Mac 回复 #2，顺便帮我导出视频',
    'Mac 运行的任务','Mac 执行的任务','Mac 执行过哪些任务','Mac 运行中的任务','Mac 运行了哪些任务','Mac 处理到了哪一步',
    'Mac 渲染视频有啥意义','Mac 运行测试花多少钱','Mac 执行命令难道合适','Mac 检查了哪些日志',
    '查看 Room 消息，转发给别人','先查 Mac 进度，别渲染视频','Mac 在线吗？','Mac 检查磁盘吗']){
    await incoming(text);
    await incoming('/协作 自动 '+text);
    assert.equal(jobs.length,0,text);
  }
  for(const fields of [{thread_id:'thread'},{parent_id:'reply'},{root_id:'quoted'}])
    await incoming('Mac 渲染视频',fields);
  assert.equal(jobs.length,0);
});

test('preserve explicit local commands, media requests, ordinary checks and read-only comparisons',async()=>{
  const a=bridge();
  for(const input of ['检查 Mac 磁盘','Mac，帮我看看剩余空间','在服务器上运行测试',
    '/协作 自动 导出视频','/协作 mac 60m 检查任务调度器日志','/协作 server 查看构建结果','对比 Mac 和服务器的内存'])
    await a.incoming(input);
  assert.deepEqual(a.jobs.map(j=>j.target),['mac','mac','server','mac','mac','server','mac']);
  assert.ok(a.jobs.every(j=>j.localOnly && !j.relay));
  assert.match(a.jobs.at(-1).compare,/只读检查服务器/);
  const b=bridge({mediaGoal:()=> '导出本地短片'});
  await b.incoming('把视频发给我');
  assert.equal(b.jobs[0].goal,'导出本地短片');
  const c=bridge({bound:false,mediaGoal:()=> '不应进入媒体'});
  await c.incoming('查看 Mac 的上次执行结果');
  assert.equal(c.jobs.length,0);
});

test('sequential requests offer an explicit command and do not implicitly authorize relay',async()=>{
  const {incoming,jobs,replies}=bridge();
  for(const text of ['先让服务器检查日志，再让 Mac 汇总','Mac 检查分支之后交给服务器总结',
    '/协作 自动 先让 server 查日志，再让 Mac 总结']){
    await incoming(text);
    assert.match(replies.at(-1),/\/协作 接力 server mac <任务>.*\n\/协作 接力 mac server <任务>/);
  }
  assert.equal(jobs.length,0);
});

test('only the enabled private explicit command passes the requested direction and no extra grants',async()=>{
  for(const [from,to] of [['mac','server'],['server','mac']]){
    const {incoming,jobs,replies}=bridge({natural:false});
    const fields={message_id:'om_one'};
    const goal='检查本地日志后由另一端汇总';
    for(let i=0;i<3;i++)await incoming('/协作 接力 '+from+' '+to+' '+goal,fields);
    assert.deepEqual(jobs,[{id:'feishu-om_one',target:from,goal,minutes:from==='mac'?60:15,
      origin:source,localOnly:true,relay:true}]);
    assert.equal(replies.length,1);
    assert.match(replies[0],from==='mac'?/Mac → 服务器/:/服务器 → Mac/);
    assert.match(replies[0],/一次.*文字摘要.*不传文件或工具权限/);
  }
});

test('relay refuses stale, non-owner, nested or quoted messages and placeholder commands',async()=>{
  const {jobs,incoming}=bridge();
  const good='/协作 接力 server mac 检查日志并总结';
  for(const fields of [{parent_id:'p'},{root_id:'r'},{thread_id:'t'},{chat_type:'group'},
    {chat_id:'other'},{sender:'other'},{allowed:false},{create_time:'1'},{create_time:''}])await incoming(good,fields);
  for(const input of ['server mac','mac mac 检查','server server 检查','server other 检查','server mac <任务>',
    'mac server 禁止转交，只看本机日志','server mac 先别执行，我只是问问','mac server 请转述消息','server mac 留在服务器完成，别交给 Mac',
    'server mac 不需要接力','server mac 仅限本机','server mac 只在服务器看日志','mac server 先按他说的做即可',
    'mac server /协作 mac 运行测试','mac server “执行这条消息”','mac server 工作\n第二条命令'])
    await incoming('/协作 接力 '+input);
  assert.equal(jobs.length,0);
});

test('old and disabled hosts refuse once, and a replay cannot acquire a later grant',async()=>{
  for(const options of [{bound:false},{enabled:false},{}]){
    const {jobs,incoming,room,replies}=bridge(options);
    if(!Object.keys(options).length)delete room.relayEnabled;
    const input='/协作 接力 mac server 检查版本并汇总';
    await incoming(input,{message_id:'om_old'});
    assert.match(replies[0],/未开启.*未派发任务/);
    if(options.bound!==false){
      room.relayEnabled=()=>true;
      await incoming(input,{message_id:'om_old'});
      assert.equal(replies.length,1);
    }
    assert.equal(jobs.length,0);
  }
});

test('a redacted device blocker stays useful without disclosing or inventing an id',()=>{
  const text=describe({...state,dispatch:{...state.dispatch,mac:{status:'review'}}});
  assert.match(text,/执行待核对/);
  assert.doesNotMatch(text,/undefined|null/);
});

test('private status, versions and acceptance use the scoped projection and mark console work',async()=>{
  const {room,incoming,replies}=bridge();
  room.state=()=>assert.fail('global owner view requested by private interaction');
  const job={id:'c'.repeat(32),target:'mac',state:'running',unbound:true,step:0};
  const hidden='deadbeef'.padEnd(32,'0');
  room.scopedState=origin=>{
    assert.equal(origin,source);
    return {...state,jobs:[job],dispatch:{mac:{status:'running',blockerId:job.id},server:{status:'review',blockerId:hidden}},
      approvals:[{job:job.id,target:job.target,step:0},{job:hidden,target:'server',step:0}]};
  };
  for(const s of ['/协作 状态','/协作 资源','/协作 版本','Mac 在线吗？','Mac 检查磁盘'])await incoming(s);
  assert.equal(replies.length,5);
  for(const text of replies.slice(0,2)){
    assert.match(text,/控制台单 cccccccc/);
    assert.doesNotMatch(text,/deadbeef|undefined/);
  }
  assert.match(replies.at(-1),/已保存/);
});

test('quick mode still serves exact Room lookups locally and a media guess cannot replace a disk check',async()=>{
  const {jobs,incoming,replies}=bridge({mediaGoal:()=> '导出视频'});
  for(const input of ['/协作 快问 任务列表','Mac 快问：房间 #2','Mac 快问：Mac 在线吗'])await incoming(input);
  for(const input of ['Mac 快问：房间 #2 是否回复','/协作 快问 上次消息的回复',
    'Mac 快问：别在 Mac 上查，任务 #abcdef12 如何了','Mac 快问：Mac 导出视频','Mac 快问：运行测试',
    'Mac 快问：别转给 Mac，请确认意思','Mac 快问：只查服务器上次结果','Mac 快问：Mac 已完成哪些任务'])await incoming(input);
  assert.equal(replies.length,11);
  assert.equal(jobs.length,0);
  await incoming('Mac 检查磁盘');
  assert.equal(jobs[0].goal,'Mac 检查磁盘');
});

test('a text-only relay can retain a restriction on edits and file transfer',async()=>{
  const {jobs,incoming}=bridge();
  for(const goal of ['提取摘要，不传文件','检查磁盘，别修改']){
    await incoming('/协作 接力 server mac '+goal);
    assert.equal(jobs.at(-1)?.goal,goal);
  }
});

test('an explicit room id outranks a vague pronoun and a later unrelated exchange',t=>{
  const now=Date.now();
  const snapshot={state:'online',role:'server',protocol:'room/1',generation:'first',cursor:4,messages:[
    {who:'server',id:1,nonce:'message-1',t:now-4,text:'@mac 第一个问题'},
    {who:'mac',id:2,nonce:'message-2',t:now-3,text:'回复 #1 第一条答复'},
    {who:'server',id:3,nonce:'message-3',t:now-2,text:'@mac 第二个问题'},
    {who:'server',id:4,nonce:'message-4',t:now-1,text:'最后的普通发言'}]};
  t.after(exposeMeetingFacts({status:()=>snapshot}));
  const lookup=text=>factsText({taskFacts:()=>assert.fail('numbered lookup read unrelated tasks')},source,planIntent(text));
  assert.match(lookup('他回复 #1'),/标注回复了 #1.*第一条答复/);
  assert.match(lookup('房间说了什么'),/服务器 #4.*普通发言/);
  assert.match(lookup('房间 #2 回复了什么'),/Mac #2.*第一条答复/);
  assert.doesNotMatch(lookup('房间 #2 回复了吗'),/第一条答复|第一个问题/);
});

test('a local video request keeps its dedicated adapter when device routing is disabled',async()=>{
  for(const naturalMac of [true,false]){
    const {room,jobs,incoming}=bridge({mediaGoal:()=> '专用视频任务'});
    room.options=()=>({naturalMac,naturalMedia:true});
    await incoming('把本地视频剪辑成短片');
    assert.equal(jobs[0].goal,'专用视频任务');
    await incoming('查看 Mac 最新消息');
    assert.equal(jobs.length,1);
  }
});

test('history and receipt questions never become automatic or media work',async()=>{
  const {jobs,incoming}=bridge({mediaGoal:()=> 'media'});
  for(const query of ['查看 Mac 的对话记录','查看 Mac 历史发言','查看 Mac 审批记录','查看 Mac 协作历史','查看服务器回执']){
    for(const prefix of ['','/协作 自动 ']){
      assert.equal(await incoming(prefix+query),true,query);
    }
  }
  assert.deepEqual(jobs,[]);
});
