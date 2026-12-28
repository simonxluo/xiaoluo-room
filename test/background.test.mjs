import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dsh} from '../src/agent.mjs';

function fixture(work,ttl=90000) {
  const jobs=[{id:'old',owner:'own',status:'running'},{id:'foreign',owner:'other',status:'running'}];
  const hooks=new Map(),prompts=[],events=[],abort=new AbortController();
  const scope={get:name=>name==='jobs'?{list:id=>{assert.equal(id,'own');return jobs}}:null,
    on(k,fn){hooks.set(k,fn);return ()=>hooks.delete(k)}};
  const harness={createSession:async()=>'own',workspaceSession(id){
    assert.equal(id,'own');
    return {ask:(prompt,opts)=>{
      prompts.push(prompt);
      return work({jobs,hooks,opts,prompt,turn:prompts.length,abort});
    }};
  }};
  const ask=dsh(harness,'/tmp',abort.signal,k=>events.push(k),
    {scope,approval:async r=>r.kind==='end'?{key:r.key,closed:true}:{key:r.key,choice:'rejected',deadline:r.deadline},requireToolApproval:true});
  const run=()=>ask({id:'task',target:'mac',goal:'render',expires:Date.now()+ttl,
    stepPolicy:{grant:'full',active:true}},'/tmp/output');
  return {run,events,prompts,hooks};
}
const progress='开始采样。三张串行出图预计数分钟，等完成通知后做预览、独立评审和打包。';
const finish='{"op":"finish","text":"checked","filename":"delivery.zip"}';
test('waits for this turn only, then collects without replaying the initial goal',async()=>{
  const f=fixture(({jobs,turn,prompt})=>{
    if(turn===2){
      assert.equal(jobs.at(-1).status,'completed');
      assert.match(prompt,/禁止重跑/);
      assert.doesNotMatch(prompt,/render/);
      return finish;
    }
    const j={id:'render',owner:'own',status:'running'};
    jobs.push(j);
    setTimeout(()=>Object.assign(j,{status:'completed',exitCode:0}),20);
    return progress;
  });
  assert.equal((await f.run()).filename,'delivery.zip');
  assert.deepEqual(f.events,['background','collecting']);
  assert.equal(f.hooks.size,0);
  assert.equal(f.prompts.length,2);
});
test('never turns a progress claim, missing job or failed exit into success',async()=>{
  for (const j of [null,{owner:'other'},{},{owner:'own',exitCode:1},{owner:'own',status:'killed'}]) {
    const f=fixture(({jobs})=>{
      if(j) jobs.push({id:'new',status:'completed',...j});
      return progress;
    });
    assert.equal((await f.run()).op,'needs_input');
    assert.equal(f.prompts.length,1);
  }
});
test('completed job plus explicit progress resumes, missing envelopes and refusals do not',async()=>{
  for (const raw of ['{"op":"progress","text":"waiting"}','{"op":"needs_approval","text":"blocked"}','后台，需要确认吗？','{"op":"progress",','后台失败']) {
    const f=fixture(({jobs,turn})=>{
      if(turn===2)return finish;
      jobs.push({id:'new',owner:'own',status:'completed',exitCode:0});
      return raw;
    });
    const result=await f.run();
    assert.equal(result.op==='finish',raw.endsWith('waiting"}'));
  }
});
test('aborting while waiting retires hooks without another turn',async()=>{
  const f=fixture(({jobs,abort})=>{
    jobs.push({id:'new',owner:'own',status:'running'});
    setTimeout(()=>abort.abort(),10);
    return finish;
  });
  await assert.rejects(f.run(),{name:'AbortError'});
  assert.equal(f.hooks.size,0);
  assert.equal(f.prompts.length,1);
});
test('only canonical sandbox denial is labelled, never a command printing an error',async()=>{
  for(const denied of [true,false]){
    const f=fixture(async({hooks,prompt})=>{
      assert.match(prompt,/sandbox_permissions 和 justification/);
      const exec={agent:{id:'own'},callId:'id',name:'bash',arguments:Object.freeze({command:'true'})};
      assert.equal((await hooks.get('tools/pre-execute')(exec,()=>({kind:'allow'}))).kind,'ask');
      hooks.get('tools/result')(exec,{isError:false,value:{kind:'foreground',sandbox:{denied},stdout:{text:'EPERM'}}});
      return '{"op":"needs_approval","text":"blocked"}';
    });
    assert.equal((await f.run()).text.startsWith('DSH 本机沙箱'),denied);
    assert.equal(f.prompts.length,1);
  }
});
test('a confirmed refusal permits independent collection but cannot excuse other failures',async()=>{
  for(const fault of [null,'expired','unconfirmed','missing','malformed','conflict','reused','duplicate','other']){
    const f=fixture(async({jobs,opts,hooks,turn,prompt})=>{
      if(turn===2)return finish;
      jobs.push({id:'new',owner:'own',status:'completed',exitCode:0});
      const exec={agent:{id:'own'},callId:'x',name:'bash',arguments:Object.freeze({command:'true'})};
      const start=e=>hooks.get('tools/pre-execute')(e,()=>({kind:'allow'}));
      const result=hooks.get('tools/result');
      const emit=(type,data)=>hooks.get('session/event')({id:'own'},{type,data:{turn,...data}});
      emit('turn/start');
      emit('user/message',{source:{kind:'user'},content:[{type:'text',text:prompt}]});
      assert.equal((await start(exec)).kind,'ask');
      const payload={callId:'x',sessionId:'own',approvalId:'a',type:'approval/requested',toolName:'bash'};
      const received=Promise.withResolvers();
      opts.onInteraction({kind:'approval',sessionId:'own',interactionId:'a',rpcId:'r',payload,
        toolCall:{callId:'x',name:'bash',arguments:'{"command":"true"}'},
        respond:({value})=>{received.resolve(value.outcome);return {accepted:fault!=='unconfirmed'}}});
      assert.equal(await received.promise,'rejected');
      await new Promise(resolve=>setImmediate(resolve));
      if(fault!=='missing'){
        result(exec,fault==='malformed'?{}:{isError:true});
        emit('tool/result',{message:{toolCallId:'x',isError:fault!=='conflict'}});
      }
      if(fault==='duplicate')result(exec,{isError:true});
      if(fault==='reused'||fault==='other'){
        const next={...exec,callId:fault==='other'?'y':'x'};
        await start(next);
        result(next,{isError:true});
      }
      emit('turn/end',{reason:'completed'});
      return progress;
    },fault==='expired'?5000:90000);
    assert.equal((await f.run()).op,fault?'needs_input':'finish',fault);
    assert.equal(f.prompts.length,fault?1:2,fault);
  }
});

test('reports a native background start during ask only for a new job owned by this session',async()=>{
  const f=fixture(async({jobs,hooks})=>{
    const j={id:'mine',owner:'own',status:'running'};
    jobs.push(j);
    for (const jobId of ['foreign','old','missing','mine']){
      const exec={agent:{id:'own'},callId:jobId,name:'bash',arguments:Object.freeze({command:'true'})};
      await hooks.get('tools/pre-execute')(exec,()=>({kind:'ask'}));
      hooks.get('tools/result')(exec,{isError:false,value:{kind:'background',jobId}});
    }
    assert.deepEqual(f.events,['background']);
    j.status='completed';
    return finish;
  });
  assert.equal((await f.run()).op,'finish');
});

test('only a matching successful sandbox retry can proceed to verification',async()=>{
  for(const scenario of ['retry','other','exit','cwd','ordinary','pending','parallel']){
    const f=fixture(async({jobs,hooks,turn})=>{
      if(turn===2)return finish;
      for (const retry of [false,true]){
        const id=retry?'second':'first';
        const args={command:retry&&scenario==='other'?'different':'render'};
        if(retry && scenario!=='pending')Object.assign(args,{sandbox_permissions:'danger-full-access',justification:'lock'});
        const exec={agent:{id:'own'},name:'bash',callId:id,arguments:Object.freeze(args)};
        await hooks.get('tools/pre-execute')(exec,()=>({kind:'ask'}));
        jobs.push({id,owner:'own',status:'completed',startedAt:retry&&scenario!=='parallel'?3:1,
          finishedAt:retry?4:2,exitCode:retry&&scenario!=='exit'?0:1,
          detail:retry||scenario==='ordinary'?'':'exit code: 1; [sandbox: file access denied under workspace-write mode]'});
        hooks.get('tools/result')(exec,{isError:false,value:{jobId:id,kind:retry?'promoted':'background',
          cwd:retry&&scenario==='cwd'?'/other':'/work'}});
      }
      return progress;
    });
    assert.equal((await f.run()).op,scenario==='retry'?'finish':'needs_input',scenario);
    assert.equal(f.prompts.length,scenario==='retry'?2:1);
  }
});
