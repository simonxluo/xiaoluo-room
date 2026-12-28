import test from 'node:test';
import assert from 'node:assert/strict';
import {answer,dsh} from '../src/agent.mjs';
import {reviewRequired} from '../src/domain/results.mjs';
import {deliveryRoot} from '../src/mac.mjs';

const finish='{"op":"finish","text":"已完成"}';
const notice='本轮处理已结束，没有文本回复。';
function fixture(work,{early=false,registry=true}={}){
  const hooks=new Map(),messages=[],updates=[],abort=new AbortController(),jobs=[];
  const scope={
    get:k=>registry && k==='jobs'?{list:()=>jobs}:undefined,
    on(k,fn){assert.ok(!hooks.has(k));hooks.set(k,fn);return ()=>hooks.delete(k)}
  };
  const agent={session:{id:'owned'}};
  const harness={createSession:async()=>'owned',async ask(id,prompt,opts){
    messages.push(prompt);
    const turn=messages.length;
    const emit=(type,data,who=id)=>hooks.get('session/event')?.({id:who},{type,data});
    emit('turn/start',{turn});
    const user=text=>emit('user/message',{role:'user',source:{kind:'user',rpcId:'room-abc'},content:[{type:'text',text}]});
    if(!early)user(prompt);
    const compact=({who=id,t=turn,error,end='c'}={})=>{
      emit('compaction/start',{turn:t,compactionId:'c'},who);
      emit('user/message',{source:{kind:'compaction'},content:[]},who);
      emit('compaction/end',{turn:t,compactionId:end,...(error?{error}:{})},who);
    };
    const step=(next,a=agent)=>hooks.get('agent/pre-step')({agent:a,turn,signal:opts.signal},async()=>{
      next?.();return {kind:'enter',messages:[]};
    });
    const close=(kind='completed')=>emit('turn/end',{turn,reason:{kind}});
    return work({agent,emit,turn,opts,step,hooks,compact,close,user,jobs,abort,prompt});
  }};
  const call=dsh(harness,'/project',abort.signal,k=>updates.push(k),
    {scope,requireToolApproval:true,approval:async r=>({key:r.key,choice:'rejected',deadline:r.deadline})});
  const run=()=>call({target:'mac',goal:'核对已生成的样品',id:'job1',expires:Date.now()+5000,left_count:0},'/output');
  return {run,updates,messages,hooks};
}
test('pressure compaction injects the remaining goal once in the same turn and disposes listeners',async()=>{
  const f=fixture(async({step,compact,close})=>{
    const {messages}=await step(compact);
    assert.equal(messages.length,1);
    const [m]=messages;
    assert.equal(m.role,'user');assert.equal(m.source.kind,'xiaoluo-room');
    assert.ok(Object.isFrozen(m.content[0]));
    assert.match(m.content[0].text,/核对已生成的样品/);
    assert.match(m.content[0].text,/不要重跑/);
    assert.equal((await step()).messages.length,0);
    close();return finish;
  });
  assert.equal((await f.run()).op,'finish');assert.equal(f.messages.length,1);
  assert.deepEqual(f.updates,['compacting','compacted']);assert.equal(f.hooks.size,0);
});
test('overflow recovery waits for a real completed turn and checks exactly once',async()=>{
  for(const raw of [notice,'自动压缩完成。','',new Error('empty')]){
    const f=fixture(async({compact,close,turn,prompt})=>{
      if(turn===2){assert.match(prompt,/不要重跑/);close();return finish}
      compact();close();
      if(raw instanceof Error)throw Object.assign(raw,{code:'model-empty-response'});
      return raw;
    });
    assert.equal((await f.run()).op,'finish');
    assert.equal(f.messages.length,2);
    assert.equal(f.hooks.size,0);
  }
});
test('an empty model response after same-turn injection is reviewable without another ask',async()=>{
  for(const mode of ['plain','job','again'])for(const throws of [false,true]){
    const f=fixture(async({compact,step,close,jobs,emit,turn})=>{
      assert.equal((await step(compact)).messages.length,1);
      if(mode==='job')jobs.push({id:'done',owner:'owned',status:'completed',exitCode:0});
      if(mode==='again')for(const type of ['compaction/start','compaction/end'])
        emit(type,{turn,compactionId:'next'});
      close();
      if(throws)throw Object.assign(Error('PRIVATE'),{code:'model-empty-response'});
      return '';
    });
    const result=await f.run();
    assert.equal(result.op,'needs_input');
    assert.ok(reviewRequired(result.text));
    assert.deepEqual(result,answer(''));
    assert.equal(f.messages.length,1);
    assert.equal(f.hooks.size,0);
  }
});
test('model-empty-response cannot conceal an unrelated, unfinished or tool-using turn',async()=>{
  for(const fault of ['unrelated','unfinished','tool','changed']){
    const f=fixture(async({compact,step,close,emit,turn,user})=>{
      if(fault!=='unrelated')await step(compact);
      if(fault==='changed')user('另一条请求');
      if(fault==='tool')emit('tool/call',{turn,callId:'x',name:'write'});
      if(fault!=='unfinished')close();
      throw Object.assign(Error('empty'),{code:'model-empty-response'});
    });
    await assert.rejects(f.run(),{code:'model-empty-response'});
    assert.equal(f.messages.length,1);
  }
});
test('native compaction with repeated empty results is bounded',async()=>{
  const f=fixture(({compact,close})=>{compact();close();return notice});
  assert.equal((await f.run()).op,'needs_input');assert.equal(f.messages.length,2);
});
test('manual, failed, mismatched, foreign, interrupted and superseded events cannot trigger another ask',async()=>{
  for(const key of ['manual','error','wrong-end','foreign','no-end','aborted','blocked','max-tokens','no-event','user','different-turn']){
    const f=fixture(async({compact,close,user})=>{
      if(key!=='no-event')compact(({manual:{t:null},error:{error:'failed'},'wrong-end':{end:'other'},
        foreign:{who:'other'},'different-turn':{t:11}})[key]);
      if(key==='user')user('新的指令');
      if(key!=='no-end')close(['aborted','blocked','max-tokens'].includes(key)?key:undefined);
      return notice;
    });
    assert.equal((await f.run()).op,'needs_input',key);assert.equal(f.messages.length,1,key);
  }
});
test('a follow-up cannot replace a valid result, question, refusal or uncertain transport',async()=>{
  for(const raw of [finish,'{"op":"needs_approval","text":"请核对"}','{"op":"failed","text":"操作失败"}','是否继续？','随意的总结文字','timeout']){
    const f=fixture(({compact,close})=>{
      compact();close();if(raw==='timeout')throw Error(raw);return raw;
    });
    if(raw==='timeout')await assert.rejects(f.run(),/timeout/);
    else await f.run();
    assert.equal(f.messages.length,1);
  }
});
test('a cancelled request never gets a post-compaction hint',async()=>{
  const f=fixture(async({compact,abort,step,close})=>{
    const result=await step(()=>{compact();abort.abort()});
    assert.equal(result.messages.length,0);close();return notice;
  });
  await assert.rejects(f.run(),{name:'AbortError'});assert.equal(f.hooks.size,0);assert.equal(f.messages.length,1);
});
test('native background work is collected and not restarted after compaction',async()=>{
  const f=fixture(({compact,close,jobs,turn,prompt})=>{
    if(turn===2){assert.match(prompt,/禁止重跑/);assert.doesNotMatch(prompt,/样品/);close();return finish}
    jobs.push({id:'one',owner:'owned',status:'completed',exitCode:0});
    compact();close();return notice;
  });
  assert.equal((await f.run()).op,'finish');assert.equal(f.messages.length,2);
});
test('paired media directory remains independent of local development workspace',()=>{
  const root='/mount', workspace='/local/project',mediaRoot='/mount/agent/room-media';
  assert.equal(deliveryRoot({root,workspace,mediaRoot},'agent-room-media'),mediaRoot);
  assert.equal(deliveryRoot({root,workspace:root+'/agent'},'agent-room-media'),mediaRoot);
  assert.equal(deliveryRoot({root,workspace},'/untrusted'),root);
});
test('compaction before user/message binds to claimed input, even without a job service',async()=>{
  const f=fixture(async({turn,agent,compact,close,user,hooks,prompt})=>{
    if(turn===2){user(prompt);close();return finish}
    user('an earlier message');
    const messages=[{source:{kind:'user'},content:[{type:'text',text:prompt}]}];
    const admitted=await hooks.get('agent/pre-step')({agent,turn,messages},async()=>{
      compact();return {kind:'enter',messages};
    });
    assert.equal(admitted.messages.length,1);
    user(prompt);close();return '';
  },{early:true,registry:false});
  assert.equal((await f.run()).op,'finish');
  assert.equal(f.messages.length,2);
});
test('an injected reminder or tool-only result cannot trigger a second prompt',async()=>{
  for(const kind of ['injected','tool']){
    const f=fixture(async({turn,emit,compact,step,close})=>{
      compact();
      if(kind==='injected')assert.equal((await step()).messages.length,1);
      else emit('assistant/message',{turn,message:{content:[{type:'tool-call'}]}});
      close();return notice;
    });
    assert.equal((await f.run()).op,'needs_input');assert.equal(f.messages.length,1);
  }
});
