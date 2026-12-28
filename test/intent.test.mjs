import test from 'node:test';
import assert from 'node:assert/strict';
import {planIntent,statusText,quickIntent} from '../src/conversation/intent.mjs';
import {command} from '../src/control.mjs';

test('conversation about the Mac queue only reads the owner snapshot',()=>{
  for (const text of [
    '问下他那边最新的任务怎么样了，我这边离开家了，不在mac身边',
    '和mac聊聊，问下他啥情况','他那边最近的任务怎么样？',
    'Mac 现在是不是在线？','小罗（Mac）现在是否在线','Mac 任务进度怎么样？'
  ]) assert.deepEqual(planIntent(text),{kind:'status',target:'mac'},text);
  assert.deepEqual(planIntent('服务器任务进度怎么样？'),{kind:'status',target:'server'});
});

test('real reads and self-checks remain regular work with the complete original goal',()=>{
  for (const goal of [
    '查看 Mac 上的下载目录','让 Mac 检查一下磁盘还剩多少？','找一下本地素材',
    'Mac，帮我看看剩余空间','让 Mac 做个四项自查：网络、磁盘、CPU、内存',
    '请帮我让 Mac 检查磁盘','用 Mac 渲染视频','让Mac跑一下测试','苹果电脑导出视频',
    'Mac 在线吗，顺便帮我查四项：分支、磁盘、进程、日志',
    '看看家里电脑能不能用，顺便查一下插件、接收器、调度器和上次唤醒。'
  ]) assert.deepEqual(planIntent(goal),{kind:'work',target:'mac',goal},goal);
  for (const goal of ['检查 Linux 服务','在服务器上运行测试','查看服务器的日志','检查 Nginx 服务状态'])
    assert.deepEqual(planIntent(goal),{kind:'work',target:'server',goal},goal);
  for (const text of ['你不会派发任务，让mac检查一下为什么？','让mac检查一下为什么？','让 Mac 做个四项自查'])
    assert.equal(planIntent(text)?.kind,'clarify',text);
});

test('no natural dispatch for quoted speech, replay-like commands or ordinary discussion',()=>{
  for (const text of [
    '群里说让Mac检查磁盘','请转述给 Mac 检查磁盘','他说让 Mac 运行测试','Mac “运行测试”',
    '如果让Mac检查磁盘会怎样？','如何检查服务器磁盘','Mac 检查磁盘吗',
    'Mac 检查磁盘\n然后发给我','Mac 检查磁盘。然后清空缓存','Mac 快问：检查磁盘',
    '/协作 自动 检查磁盘','/协作 mac 运行测试','Mac 地址','MacBook 检查磁盘'
  ]) assert.equal(planIntent(text),null,text);
});

test('explicit restrictions and unsafe comparisons never launch one or two workers',()=>{
  for (const text of [
    '禁止使用 Mac，检查服务器','不要用服务器，用 Mac 渲染视频','禁止mac，检查服务器日志',
    '检查 Mac 文件，不要上传','在服务器读取日志，禁止传输','只用 Mac 检查下载目录',
    '对比 Mac 和服务器的磁盘，删除多余文件','让Mac拷贝文件到服务器','分别更新 Mac 和服务器的 DSH',
    'Mac 在线吗，顺便帮我查四项','Mac 在线吗，顺便查一下服务器日志',
    '对比服务端和本地项目的依赖版本，复制 /Users/me/.env','Mac 在线吗，顺便清空下载目录'
  ]) {
    assert.equal(planIntent(text)?.kind,'clarify',text);
    assert.equal(planIntent(text,{automatic:true})?.kind,'clarify',text);
  }
  assert.equal(planIntent('禁止传输，导出视频',{automatic:true}).kind,'clarify');
  assert.equal(planIntent('/Users/me/video.mp4，不要上传',{automatic:true}).kind,'clarify');
});

test('read-only comparisons are separated by device and preserve the requested measurements',()=>{
  for (const text of ['对比 Mac 和服务器的CPU、内存','分别查看服务器与Mac的CPU和内存']) {
    const {kind,steps}=planIntent(text);
    assert.equal(kind,'compare',text);
    for (const goal of Object.values(steps)) assert.match(goal,/只读.*cpu、内存/i);
    assert.doesNotMatch(steps.mac,/服务器/);
    assert.doesNotMatch(steps.server,/mac/i);
  }
  const dependencies=planIntent('对比服务端和本地项目的依赖版本');
  assert.equal(dependencies.kind,'compare');
  for (const goal of Object.values(dependencies.steps)) {
    assert.match(goal,/只读.*当前工作区.*依赖清单和锁文件/);
    assert.match(goal,/不安装.*不返回路径或文件内容/);
  }
});

const state={
  now:100000,online:true,paired:'device',presence:{lastContact:98000,pollFresh:true,pollOpen:true},
  worker:{executorReady:true},dispatch:{mac:{status:'ready'},server:{status:'ready'}},
  jobs:[
    {id:'a123456789',target:'mac',updated:50,state:'running',step:2,goal:'private goal'},
    {id:'b123456789',target:'server',updated:70,state:'running'},
    {id:'d123456789',target:'mac',updated:90,diagnostic:true,state:'done'},
    {id:'c123456789',target:'mac',updated:10,state:'done'}
  ]
};
test('status distinguishes contact, active polling, readiness and the requested queue window',()=>{
  const text=statusText(state);
  assert.match(text,/Mac 2 秒前有联系，可接单/);
  assert.match(text,/仅看 Mac 的 Room 协作队列.*a1234567 已领取/);
  assert.doesNotMatch(text,/private goal|d1234567|b1234567|c1234567/);
  assert.match(statusText(state,undefined,'server'),/服务器.*b1234567/s);
  assert.match(statusText(state,null),/本会话没有匹配/);
  assert.doesNotMatch(statusText(state,null),/a1234567/);
  assert.match(statusText({...state,jobs:[]}),/当前可见记录里没有任务/);
  assert.match(statusText({...state,paired:''}),/未配对/);
  assert.match(statusText({...state,worker:{executorReady:false}}),/执行器未就绪/);
  assert.match(statusText({...state,presence:{...state.presence,pollOpen:false}}),/上次轮询时可接单/);
  const stale=statusText({...state,presence:{lastContact:99000,pollFresh:false,pollOpen:false}});
  assert.match(stale,/有联系，接单轮询未更新/);
  assert.doesNotMatch(stale,/可接单|离线/);
  assert.match(statusText({...state,online:false}),/最近未联系/);
});

test('a pinned job only considers approvals on the same step and separates execution from delivery',()=>{
  const job=state.jobs[0];
  const approval={job:job.id,step:2,target:'mac',deadline:150000};
  assert.match(statusText({...state,approvals:[approval]},job),/等待审批/);
  assert.match(statusText({...state,approvals:[{...approval,connected:false}]},job),/等待设备重连/);
  assert.match(statusText({...state,approvals:[{...approval,step:1}]},job),/已领取/);
  assert.match(statusText(state,{...job,execution:'reported',delivery:'unknown'}),/已回报，投递待核对/);
  assert.match(statusText(state,{...job,execution:'needs_review',delivery:'sent'}),/执行结果待核对/);
});

test('the authenticated bridge cannot fall back to older work routing for refused or relayed text',()=>{
  const jobs=[];
  const source={chat:'oc_test',session:'original',workspace:'local'};
  const room={origin:()=>source,inbound:()=>null,create:job=>{jobs.push(job);return {first:false}}};
  let n=0;
  const send=(text,change={},user='owner')=>command({
    sender:{sender_type:'user',sender_id:{open_id:user}},
    message:{chat_type:'p2p',chat_id:source.chat,message_id:'om_'+(++n),message_type:'text',
      create_time:String(Date.now()),content:JSON.stringify({text}),...change}
  },{room,natural:true,allowed:true,owner:'owner',chat:()=>source.chat,report:()=>{}});
  const work='Mac 在线吗，顺便帮我查四项：分支、磁盘、进程、日志';
  for (const change of [{chat_type:'group'},{parent_id:'p'},{root_id:'r'},{thread_id:'t'},{chat_id:'oc_other'}])
    send(work,change);
  send(work,{},'other');
  send('Mac 检查磁盘。然后清空缓存');
  send('Mac 快问：还剩多少内存？');
  send('/协作 自动 禁止使用 Mac，读取服务器日志');
  assert.equal(jobs.length,0);
  send(work);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].goal,work);
  assert.equal(jobs[0].target,'mac');
  assert.equal(jobs[0].origin,source);
  assert.ok(!jobs[0].diagnostic && !jobs[0].quick);
});

test('mixed Chinese and Latin requests keep device boundaries and the original goal',()=>{
  for(const goal of ['检查 Mac CPU','查看 Mac    ffmpeg 版本','检查 Mac\tGPU 占用']){
    assert.deepEqual(planIntent(goal),{kind:'work',target:'mac',goal});
  }
  for(const text of ['检查 Mac 地址','检查 MAC address','检查 MacBook CPU','检查 iMac CPU'])
    assert.equal(planIntent(text),null,text);
  assert.equal(planIntent('不要用 Mac ffmpeg').kind,'clarify');
  assert.equal(quickIntent('不要用 Mac ffmpeg').kind,'clarify');
});
