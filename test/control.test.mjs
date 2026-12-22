import test from 'node:test';
import assert from 'node:assert/strict';
import {command} from '../src/control.mjs';

async function send(text, {message={}, options={}, natural=true, unavailable=false, requestMinutes}={}) {
  const jobs=[], replies=[];
  const room={
    options:()=>options,requestMinutes,
    state:()=>({paired:true,online:false,jobs:[],dispatch:{mac:{status:'offline'},server:{status:'ready'}}}),
    create:job=>{
      jobs.push(job);
      if (unavailable) throw Error('quick unavailable');
    }
  };
  const handled=command({
    sender:{sender_type:'user',sender_id:{open_id:'owner'}},
    message:{message_id:'om_1',message_type:'text',chat_type:'p2p',chat_id:'chat',
      content:JSON.stringify({text}),create_time:String(Date.now()),...message}
  },{owner:'owner',chat:()=> 'chat',allowed:true,natural,room,report:r=>replies.push(r.content.text)});
  await Promise.resolve();
  return {handled,jobs,replies};
}

test('natural Mac status requests return the local snapshot without creating a job',async()=>{
  for (const text of ['Mac 在线吗？','Mac 现在是不是在线？','Mac 任务进度怎么样？','小罗（Mac）现在是否在线']) {
    const {handled,jobs,replies}=await send(text);
    assert.equal(handled,true,text);
    assert.deepEqual(jobs,[],text);
    assert.match(replies[0],/Mac 最近未联系/,text);
  }
});

test('ambiguous, negative and quoted speech stays in chat even when Mac routing is enabled',async()=>{
  for (const text of [
    'Mac 先不升级，解释一下会有什么影响？','Mac 暂停，先别执行','Mac 的插件是几号更新的',
    'Mac 怎么安装','Mac 先不升级，给个建议','Mac 升级需要多久','Mac 检查磁盘吗',
    'Mac 升级好了没','Mac 执行完没','Mac 运行测试还要几分钟','Mac 检查磁盘时请勿修复',
    'Mac 运行测试中','Mac 安装出错','Mac 升级插件进度','Mac 升级后会怎样','Mac 升级合适么','Mac 安装到哪里','Mac 检查完没有',
    'Mac 升级插件？','Mac 现在在忙','Mac 检查磁盘，先别执行','请让 Mac 不要升级','Mac 运行正常',
    'Mac “运行测试”','Mac 地址','MacBook 检查磁盘','Mac','Mac 快问','Mac 快问：',
    'Mac 快问，请解释','Mac 快问请解释','Mac 快问 : ？','Mac 检查磁盘\n然后发给我'
  ]) assert.deepEqual(await send(text),{handled:false,jobs:[],replies:[]},text);
});

test('clear natural Mac requests and explicit assignments keep their goal and duration',async()=>{
  for (const text of ['Mac 检查磁盘','请帮我让 Mac 检查磁盘','Mac，帮我看看剩余空间',
    '让Mac跑一下测试','查看 Mac 上的下载目录','在 Mac 上运行测试','苹果电脑导出视频']) {
    const {jobs}=await send(text,{options:{macMinutes:45}});
    assert.deepEqual(jobs,[{id:'feishu-om_1',target:'mac',minutes:45,goal:text}],text);
  }
  const {jobs}=await send('/协作 mac 60m 分析升级会有什么影响？',{natural:false});
  assert.deepEqual(jobs,[{id:'feishu-om_1',target:'mac',minutes:60,goal:'分析升级会有什么影响？'}]);
});

test('replayed messages use the original duration unless the command contains one',async()=>{
  const requests=[];
  const params={options:{macMinutes:90},requestMinutes:(id,target)=>{requests.push([id,target]);return 40}};
  assert.equal((await send('Mac 检查磁盘',params)).jobs[0].minutes,40);
  assert.equal((await send('/协作 mac 60m 检查磁盘',params)).jobs[0].minutes,60);
  assert.deepEqual(requests,[['feishu-om_1','mac']]);
});

test('quick questions accept a space or colon and never retry as regular jobs',async()=>{
  for (const text of ['Mac 快问 请解释？','Mac 快问：请解释？','MAC快问 : 请解释？','/协作 快问：请解释？']) {
    const {jobs,replies}=await send(text,{unavailable:true});
    assert.deepEqual(jobs,[{id:'feishu-om_1',target:'mac',goal:'请解释？',quick:true}],text);
    assert.match(replies[0],/快问需要/,text);
  }
});

test('natural requests require a direct message and enabled routing',async()=>{
  for (const params of [{message:{parent_id:'p'}},{message:{root_id:'r'}},{message:{thread_id:'t'}},
    {natural:false},{options:{naturalMac:false}}]) {
    assert.deepEqual(await send('Mac 检查磁盘',params),{handled:false,jobs:[],replies:[]});
  }
});
