import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,readdir,rm,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {once,init} from '../src/mac.mjs';
import {envelope} from '../src/auth.mjs';
import {flushReports} from '../src/worker/reports.mjs';
import {command,placement} from '../src/control.mjs';
import {hello,protocol,workerVersion} from '../src/protocol.mjs';
import {answer,dsh} from '../src/agent.mjs';

async function until(fn) {
  for (let n=0;n<250;n++) {if (fn()) return;await delay(10);}
  assert.fail('timed out');
}
async function setup(t,opts={}) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'pools-')));
  const sent=[];
  // Server settings live next to the queue. Keep the receiver's JSON
  // journal checks independent of files owned by the server.
  const queue=join(dir,'queue');
  await mkdir(queue,{mode:0o700});
  const room=host({db:join(queue,'isolated.sqlite'),root:dir,waitMs:0,principal:()=> 'single-owner',
    capacity:()=>({pauseBackground:false}),send:async m=>{sent.push(m);return 'ok'},...opts});
  t.after(async()=>{room.close();await rm(dir,{recursive:true,force:true})});
  const key=await init(dir);
  room.owner({op:'pair',value:key.publicKey});
  const privateKey=await readFile(join(dir,'device.pem'));
  const call=data=>room.device(envelope(privateKey,data));
  const poll=(mode='host',ready=true)=>call({op:'poll',text:hello(mode,ready)});
  const mac={call,state:dir,root:dir,output:dir,heartbeatMs:25};
  const create=(id,goal='test')=>room.create({id,goal,target:'mac'});
  const probe=(id,target='mac')=>room.owner({op:'probe',target,id});
  const jobs=()=>room.state().jobs;
  return {room,mac,call,poll,sent,create,probe,jobs};
}
test('the Mac requires the current protocol before claiming a probe or running a job',async t=>{
  const {mac,create,probe,call,jobs,sent}=await setup(t);
  const rejectDowngrade=async()=>{
    for(const version of [undefined,2]){
      await assert.rejects(once({...mac,onReady:()=>assert.fail(),ask:()=>assert.fail(),call:async data=>{
        assert.equal(data.op,'poll');
        assert.equal(data.text,hello('host',true));
        const reply=await call(data);
        assert.ok(reply.job);
        return {...reply,protocol:version};
      }}),/unsupported Room protocol/);
    }
  };
  probe('before');
  await rejectDowngrade();
  assert.equal(jobs()[0].state,'queued');
  await once(mac);
  assert.ok(jobs()[0].text.includes(workerVersion));
  const job=create('work');
  await rejectDowngrade();
  assert.equal(jobs().find(j=>j.id===job.id).state,'queued');
  await once({...mac,ask:async()=>({op:'finish',text:'ok'})});
  await until(()=>sent.length===1);
  assert.ok(jobs().every(j=>j.state==='done'));
});
test('signed requests cannot skip negotiation or downgrade an active step',async t=>{
  const {call,poll,create,room,jobs,sent}=await setup(t);
  const {id,step}=create('work');
  const ref={id,step,protocol};
  for(const text of [undefined,[hello('host',true)],'xl2/'+workerVersion+'/host/ready','xl'+protocol+'/2.15.99/host/ready']){
    await assert.rejects(call({op:'poll',text}),/unsupported receiver/);
    await assert.rejects(call({op:'status',id,step,text}),/unsupported receiver/);
  }
  await assert.rejects(call({op:'poll',protocol:2,text:hello('host',true)}));
  await assert.rejects(call({...ref,op:'claim'}),/receiver must poll/);
  assert.equal(room.state().online,false);
  assert.equal((await poll()).job.id,id);
  assert.equal(room.state().worker.protocol,protocol);
  for(const wire of [undefined,2])await assert.rejects(call({op:'claim',id,step,protocol:wire}));
  assert.equal(jobs()[0].state,'queued');
  await call({...ref,op:'claim'});
  const status=await call({...ref,op:'status',text:hello('host',true)});
  assert.equal(status.active,true);
  assert.equal(status.protocol,protocol);
  await call({...ref,op:'progress',text:'in progress'});
  for(const wire of [undefined,2])for(const op of ['progress','finish'])
    await assert.rejects(call({op,id,step,protocol:wire,text:'invalid'}));
  assert.equal(jobs()[0].progress,'in progress');
  assert.equal(jobs()[0].state,'running');
  assert.equal(sent.length,0);
  await call({...ref,op:'finish',text:'ok'});
  await until(()=>jobs()[0].state==='done');
  assert.equal(sent.length,1);
});
test('a long model turn still reports contact, runs probes independently and notices cancellation',async t=>{
  const {room,mac,create,probe,jobs,sent}=await setup(t);
  const {id}=create('work');
  let turns=0;
  const started=Promise.withResolvers();
  const work=once({...mac,ask:async(job,out,signal)=>{
    turns++;started.resolve();
    await delay(3000,null,{signal});return {op:'finish',text:'never'};
  }});
  await started.promise;
  probe('concurrent');
  await until(()=>jobs().some(j=>j.diagnostic&&j.state==='done'));
  const j=jobs().find(j=>j.id===id);
  assert.ok(j.heartbeatAt);
  assert.equal(j.state,'running');
  room.owner({op:'cancel',value:id,step:0});
  await assert.rejects(work);
  assert.equal(jobs().find(j=>j.id===id).state,'cancelled');
  assert.deepEqual([turns,sent.length],[1,0]);
  assert.ok(!(await readdir(mac.state)).some(f=>f.endsWith('.json')));
});
test('DSH unavailable does not block paired read/write probe, normal jobs wait',async t=>{
  const {mac,room,create,probe,jobs}=await setup(t);
  create('ordinary');probe('availability');
  const device={...mac,available:false,mode:'headless',ask:()=>assert.fail()};
  await once(device);
  assert.equal(room.state().worker.executorReady,false);
  assert.ok(jobs().find(j=>j.diagnostic).text.includes('未就绪'));
  assert.equal(await once(device),false);
  assert.equal(jobs().find(j=>!j.diagnostic).state,'queued');
});
test('an interrupted report is resent without running the model or sending twice',async t=>{
  const {mac,call,create,jobs,sent}=await setup(t);
  let turns=0;
  create('retry');
  await assert.rejects(once({...mac,ask:async()=>{turns++;return {op:'finish',text:'ok'}},
    call:async d=>{const r=await call(d);if(d.op==='finish') throw Error('lost response');return r}}));
  await until(()=>jobs()[0].state==='done');
  assert.ok((await readdir(mac.state)).some(f=>f.startsWith('pending-')));
  await flushReports(mac.state,call);
  assert.ok(!(await readdir(mac.state)).some(f=>f.endsWith('.json')));
  assert.deepEqual([turns,sent.length],[1,1]);
});
test('high pressure holds only new server compute, queries and approvals stay separate',async t=>{
  let pause=true,turns=0;
  const {mac,room,create,jobs,probe,sent}=await setup(t,{
    capacity:()=>({pauseBackground:pause}),server:async()=>{turns++;return {op:'finish',text:'ok'}}});
  room.create({id:'server',target:'server',goal:'do later'});
  probe('cpu','server');
  create('ask');
  await once({...mac,ask:async()=>answer('需要哪份材料？')});
  await until(()=>jobs().some(j=>j.diagnostic&&j.state==='done'));
  const j=jobs().find(j=>j.outcome==='needs_input');
  assert.equal(j.state,'paused');
  assert.equal(j.canExtend,false);
  assert.equal(turns+sent.length,0);
  pause=false;probe('resume','server');
  await until(()=>sent.length===1);
  assert.equal(turns,1);
});
test('owner status and resource queries do not wake a model; auto respects data locality',async t=>{
  const {room,jobs}=await setup(t);
  const replies=[];
  function send(text,id='x',sender='owner'){
    return command({message:{message_id:'om_'+id,message_type:'text',chat_id:'chat',chat_type:'p2p',
      create_time:String(Date.now()),content:JSON.stringify({text})},sender:{sender_type:'user',sender_id:{open_id:sender}}},
      {owner:'owner',chat:()=> 'chat',allowed:true,natural:true,room,report:async v=>replies.push(v.content.text)});
  }
  send('/协作 资源','1');send('/协作 状态','2');send('Mac 在线吗','3');send('/协作 状态','4','other');
  await delay(5);
  assert.equal(replies.length,3);assert.equal(jobs().length,0);
  send('/协作 自动 导出这个视频');send('/协作 自动 导出这个视频');
  assert.equal(jobs().length,1);assert.equal(jobs()[0].target,'mac');
  assert.equal(placement('检查服务器视频目录'),'server');
});
test('a slow diagnostic exchange does not interrupt contact with the running task',async t=>{
  const {mac,call,probe,create,jobs}=await setup(t);
  const {id}=create('independent');
  let beats=0;
  const release=Promise.withResolvers(),checking=Promise.withResolvers();
  const run=once({...mac,call:async d=>{
    if(d.op==='status') beats++;
    if(d.op==='claim'&&d.id!==id) {checking.resolve();await release.promise;}
    return call(d);
  },ask:async()=>{probe('slow');await release.promise;return {op:'finish',text:'ok'}}});
  await Promise.race([checking.promise,delay(1500,undefined,{ref:false})]);
  try { await until(()=>beats>=3); } finally { release.resolve(); }
  await run;
  await until(()=>jobs().every(j=>j.state==='done'));
});

test('maintenance stays silent during long work, queueing, approval, and expiry',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
  const {room,create,call,poll,sent,jobs}=await setup(t);
  const {id}=create('approval-silent');
  await poll();
  await call({op:'claim',protocol,id,step:0});
  room.create({id:'queue-silent',target:'mac',goal:'test',minutes:10});
  t.mock.timers.tick(151000);
  await delay(5);
  assert.equal(sent.length,0);
  await call({op:'needs_approval',protocol,id,step:0,text:'等待设备授权'});
  t.mock.timers.tick(31000);
  assert.equal(jobs().find(j=>j.id===id).state,'paused');
  t.mock.timers.tick(610000);
  await delay(5);
  assert.equal(jobs().find(j=>j.id!==id).state,'expired');
  assert.equal(sent.length,0);
});
function quotaHarness(fault,server=false) {
  const hooks=new Map(),jobs=[];
  const scope={
    on(name,fn){hooks.set(name,fn);return ()=>hooks.delete(name)},
    get:name=>name==='jobs'?{list(){
      if(fault==='registry' && attempts)throw Error('registry unavailable');
      return jobs;
    }}:undefined
  };
  let attempts=0;
  const harness={
    createSession:async()=>'owned',newPromptRpcId:()=>'room-test',
    async ask(sessionId,prompt,{promptRpcId}){
      assert.equal(++attempts,1,'must not retry the prompt');
      let seq=0;
      const turn=2;
      const emit=(type,data={})=>hooks.get('session/event')({id:sessionId},
        {seq:++seq,type,data:{turn,...data}});
      const reason={kind:'error',error:{code:'ACCOUNT_QUOTA'}};
      emit('turn/start');
      emit('user/message',{source:{kind:'user',rpcId:promptRpcId},content:[{type:'text',text:prompt}]});
      if(fault==='gap')seq++;
      if(fault==='tool')emit('tool/call',{callId:'x',name:'write'});
      if(fault==='native')await hooks.get('tools/pre-execute')({agent:{id:sessionId},callId:'x',name:'write'},()=>({kind:'deny'}));
      if(fault==='dispatch')emit('tool/ptc-dispatch-start');
      if(fault==='approval')emit('approval/asked',{id:'a'});
      if(fault==='background')jobs.push({id:'new',owner:sessionId,status:'running'});
      if(fault!=='missing')emit('turn/end',{reason:fault==='conflict'?{kind:'completed'}:reason});
      const details={sessionId,turn,promptRpcId:fault==='foreign'?'another':promptRpcId};
      throw Object.assign(Error('ACCOUNT_QUOTA private detail'),{code:'harness-turn-failed',
        providerCode:fault==='text'?'OTHER':'ACCOUNT_QUOTA',reason,details});
    }
  };
  return dsh(harness,'/work',null,null,{scope,requireToolApproval:!server,approval:async()=>assert.fail()});
}

test('confirmed quota denial pauses just this job and the next Mac task can run',async t=>{
  const {mac,create,jobs,room}=await setup(t);
  const first=create('quota'),second=create('next');
  await once({...mac,ask:quotaHarness()});
  const stopped=jobs().find(j=>j.id===first.id);
  assert.equal(stopped.state,'paused');
  assert.equal(stopped.outcome,'failed');
  assert.match(stopped.outcomeNote,/额度不足/);
  assert.doesNotMatch(JSON.stringify(stopped),/private detail/);
  assert.equal(room.state().dispatch.mac.status,'ready');
  await once({...mac,ask:async j=>{
    assert.equal(j.id,second.id);
    return {op:'finish',text:'ok'};
  }});
  await until(()=>jobs().some(j=>j.id===second.id && j.state==='done'));
});

test('quota needs a matching terminal receipt before any tool, approval or background work',async()=>{
  for(const server of [true,false]){
    const job={id:'f'.repeat(32),goal:'test',target:server?'server':'mac',expires:Date.now()+10000};
    assert.equal((await quotaHarness(null,server)(job)).op,'failed');
    for(const fault of ['gap','missing','foreign','conflict','text','tool','dispatch','approval','background','registry',...(server?[]:['native'])])
      await assert.rejects(quotaHarness(fault,server)(job),/private detail/,fault);
  }
});

test('a returning Host can diagnose an unresolved job without taking more work',async t=>{
  const {create,call,poll,probe,jobs,sent}=await setup(t);
  const {id}=create('old-work');
  await poll('local');
  await call({op:'claim',protocol,id,step:0});
  const next=create('more');
  assert.equal((await poll('local')).job,null);
  await call({op:'uncertain',protocol,id,step:0});
  probe('probe-after-return');
  const {job}=await poll();
  assert.equal(job.diagnostic,1);
  await call({op:'claim',protocol,id:job.id,step:0});
  await call({op:'finish',protocol,id:job.id,step:0,text:'OK'});
  assert.equal((await poll()).job,null);
  assert.equal(jobs().find(j=>j.id===next.id).state,'queued');
  assert.equal(jobs().find(j=>j.id===id).state,'unknown');
  assert.equal(sent.length,0);
});

test('contact, readiness, workload and server pressure are independent',async t=>{
  const {room,call,poll,create,probe}=await setup(t,{capacity:()=>({pauseBackground:true})});
  assert.equal(room.state().dispatch.mac.status,'offline');
  assert.equal(room.state().dispatch.server.status,'pressure');
  await assert.rejects(call({op:'poll'}),/unsupported receiver/);
  assert.equal(room.state().dispatch.mac.status,'offline');
  await poll('local',false);
  assert.equal(room.state().dispatch.mac.status,'waiting');
  await poll('local');
  assert.equal(room.state().dispatch.mac.status,'ready');
  const {id}=create('mac-work');
  await call({op:'claim',protocol,step:0,id});
  create('already-saved');probe('check');
  assert.deepEqual(room.state().dispatch.mac,{status:'running',blockerId:id,queued:1});
  await call({op:'uncertain',protocol,step:0,id});
  assert.equal(room.state().online,true);
  assert.deepEqual(room.state().dispatch.mac,{status:'review',blockerId:id,queued:1});
  assert.throws(()=>room.owner({op:'new',id:'manual',target:'mac',value:'new request'}),{code:'EXECUTION_UNRESOLVED'});
  assert.equal(room.state().jobs.length,3);
  assert.equal((await poll()).job.diagnostic,1);
});

test('a blocked Feishu request is refused once, never replayed or routed to the other pool',async t=>{
  const {room,call,poll,create,jobs,probe,sent}=await setup(t,{server:async()=>({op:'finish',text:'ok'})});
  const {id}=create('unclear');
  await poll();await call({op:'claim',protocol,id,step:0});
  await call({op:'uncertain',protocol,id,step:0});
  const replies=[];
  const send=(text,n)=>command({message:{message_id:'om_'+n,chat_id:'chat',chat_type:'p2p',
    message_type:'text',create_time:String(Date.now()),content:JSON.stringify({text})},
    sender:{sender_type:'user',sender_id:{open_id:'owner'}}},
    {owner:'owner',chat:()=> 'chat',allowed:true,natural:true,room,report:async v=>replies.push(v.content.text)});
  const request=()=>send('/协作 自动 导出这个视频','work');
  request();request();
  await delay(5);
  assert.equal(replies.length,1);
  assert.match(replies[0],/未排队/);
  assert.equal(jobs().length,1);
  assert.equal(sent.length,0);
  probe('read-only');
  const {job}=await poll();
  assert.equal(job.diagnostic,1);
  await call({op:'claim',protocol,id:job.id,step:0});
  await call({op:'finish',protocol,id:job.id,step:0,text:'ok'});
  send('/协作 server 计算','srv');
  await until(()=>sent.length===1);
  send('Mac 在线吗','q');send('/协作 状态','s');send('/协作 资源','r');
  await delay(5);
  assert.equal(replies.length,4);
  for (const message of replies) {
    assert.ok(message.includes(id.slice(0,8)));
    assert.doesNotMatch(message,/导出这个视频|计算结果/);
  }
  assert.equal(room.state().dispatch.mac.status,'review');
  assert.equal((await poll()).job,null);
  room.owner({op:'cancel',value:id,step:0});
  request();
  await delay(5);
  assert.equal(replies.length,4);
  assert.equal((await poll()).job,null);
  assert.equal(jobs().length,3);
});

test('one signed poller fills two slots, a pending approval does not block a sibling',async t=>{
  const {executionPool}=await import('../src/mac.mjs');
  const {room,mac,create,poll}=await setup(t);
  const pool=executionPool(), requests=[], gates=[];
  const ask=async(job,out,signal,update,prepare,approval)=>{
    const key=job.id, gate=Promise.withResolvers();
    gates.push(gate);
    assert.equal(job.reviewPolicy,1);
    await approval({kind:'open',key,tool:'write',editRoot:'/work',
      args:JSON.stringify({file_path:key+'.md',content:'draft'}),deadline:Date.now()+45000});
    requests.push({key,approval});
    await gate.promise;
    return {op:'finish',text:'complete'};
  };
  try {
    const first=create('first'),second=create('second'),third=create('third');
    await once({...mac,pool,ask});
    await until(()=>requests.length===1);
    await once({...mac,pool,ask});
    await until(()=>requests.length===2);
    assert.deepEqual(room.state().dispatch.mac,{running:2,limit:2,queued:1,status:'running',blockerId:first.id});
    assert.equal((await poll()).job,null);
    assert.equal(room.approvalState().approvals.length,2);
    room.owner({id:'a'.repeat(32),op:'decide',step:0,check:true,value:{job:second.id,key:second.id,choice:'allow-task'}});
    assert.equal((await requests[0].approval({kind:'poll',key:first.id})).choice,null);
    assert.equal((await requests[1].approval({kind:'poll',key:second.id})).choice,'allowed-once');
    await requests[1].approval({kind:'end',key:second.id,outcome:'allowed-once'});
    gates[1].resolve();
    await pool.ready();
    await once({...mac,pool,ask});
    await until(()=>requests.length===3);
    assert.equal(requests[2].key,third.id);
    assert.equal((await requests[2].approval({kind:'poll',key:third.id})).choice,null);
    assert.equal(room.approvalState().approvals.length,2);
    assert.equal(room.approvalState().taskGrants.length,0);
  } finally {
    gates.forEach(g=>g.resolve());
    await pool.drain();
  }
});
test('headless and local stay serial, review freezes new work even with free slots',async t=>{
  const {room,create,call,poll}=await setup(t);
  const a=create('first'),b=create('second');
  const base={protocol,id:a.id,step:0};
  assert.equal((await poll('headless')).job.id,a.id);
  await call({...base,op:'claim'});
  for(const mode of ['headless','local']){
    assert.equal((await poll(mode)).job,null);
    await assert.rejects(call({op:'claim',protocol,id:b.id,step:0}),/unavailable/);
  }
  assert.equal((await poll()).job.id,b.id);
  await call({...base,op:'uncertain'});
  assert.equal((await poll()).job,null);
  await assert.rejects(call({op:'claim',protocol,id:b.id,step:0}),/unavailable/);
  assert.equal(room.state().dispatch.mac.status,'review');
});
test('server concurrency is configurable, bounded, and obeys pressure',async t=>{
  let pause=true;
  const gate=Promise.withResolvers(), started=[];
  const {room}=await setup(t,{capacity:()=>({pauseBackground:pause}),server:async job=>{
    started.push(job.id);
    await gate.promise;
    return {op:'finish',text:'test'};
  }});
  try {
    room.owner({id:'c'.repeat(32),op:'configureRoom',step:0,check:true,value:{serverWorkers:2}});
    for (let i=0;i<3;i++) room.create({id:'work'+i,target:'server',goal:'independent'});
    await delay(20);
    assert.equal(started.length,0);
    pause=false;
    room.owner({op:'probe',id:'wake',target:'server'});
    await until(()=>started.length===2);
    assert.equal(room.state().dispatch.server.queued,1);
    gate.resolve();
    await until(()=>started.length===3 && room.state().dispatch.server.running===0);
  } finally { gate.resolve(); }
});

test('quick text has its own Host slot at saturation and cannot run tools',async t=>{
  const {dsh}=await import('../src/agent.mjs');
  const {executionPool}=await import('../src/mac.mjs');
  const {room,call,poll,mac,create,jobs}=await setup(t);
  const pool=executionPool(), busy=Promise.withResolvers();
  const ask=async job=>{
    if (!job.quick) {await busy.promise;return {op:'finish',text:'work'};}
    const parent={id:'parent'};
    let gate,stopped=0;
    const scope={
      on:(kind,fn)=>{assert.equal(kind,'tools/pre-execute');gate=fn;return ()=>{gate=null}},
      get:n=>n==='agents'?{get:()=>parent}:{
        getProvider:()=>({continuable:true,inheritsParentContext:false}),resolveMaxDepth:()=>1,
        async startActivation(spec){
          assert.equal(spec.parent,parent);assert.equal(spec.delivery,'caller');
          assert.equal(spec.provider,'spawn');assert.equal(spec.maxDepth,1);
          assert.equal((await gate({agent:{id:spec.childId}},()=>assert.fail())).kind,'deny');
          assert.equal(await gate({agent:parent},()=>true),true);
          return {childId:spec.childId,dispose:async()=>{stopped++},
            result:Promise.resolve({stopReason:'completed',output:[{type:'text',text:'quick result'}]})};
        }
      }
    };
    const result=await dsh({createSession:async()=>parent.id},'.',null,null,{scope})(job);
    assert.equal(stopped,1);assert.equal(gate,null);
    return result;
  };
  try {
    create('first');create('second');create('third');
    await once({...mac,ask,pool});await once({...mac,ask,pool});
    const job=room.create({id:'fast',goal:'short question',target:'mac',quick:true});
    await assert.rejects(call({op:'poll',text:'xl'+protocol+'/2.15.99/host/ready'}),/unsupported receiver/);
    for(const mode of ['local','headless']){
      assert.equal((await poll(mode)).job,null);
      await assert.rejects(call({op:'claim',protocol,id:job.id,step:0}),/unavailable/);
    }
    await once({...mac,ask,pool});
    await until(()=>jobs().some(j=>j.id===job.id&&j.state==='done'));
    assert.match(room.inspect(job.id.slice(0,8)),/回执一致.*已投递.*\nquick result/);
    assert.equal(room.state().dispatch.mac.running,2);
    assert.equal(room.state().dispatch.mac.queued,1);
  } finally {busy.resolve();await pool.drain()}
});

test('one Mac standby on a real review, independent of server pressure, released on decision',async t=>{
  let limited=false;
  const {room,create,call,poll}=await setup(t,{ownerReview:true,approvalStandby:true,capacity:()=>({pauseBackground:limited})});
  const claim=id=>call({op:'claim',protocol,id,step:0});
  const tasks=['A','B','C','D'].map(s=>create(s));
  const id=tasks[0].id;
  const {job}=await poll();
  assert.equal(job.id,id);
  const {approvalLease:lease}=await claim(id);
  await claim((await poll()).job.id);
  assert.equal((await poll()).job,null);
  const request={kind:'open',key:id,args:null,tool:null,reason:'protected',review:'command',bytes:100,deadline:Date.now()+30000};
  await call({op:'approval',protocol,id,step:0,lease,request});
  limited=true;
  const spare=await poll();
  assert.equal(spare.workers,3);
  assert.equal(spare.job.id,tasks[2].id);
  await claim(spare.job.id);
  assert.equal((await poll()).job,null);
  room.owner({op:'decide',id:'a'.repeat(32),check:true,step:0,value:{job:id,key:id,choice:'rejected'}});
  assert.equal((await poll()).workers,2);
  assert.equal((await poll()).job,null);
});
