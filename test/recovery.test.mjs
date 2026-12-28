import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dsh} from '../src/agent.mjs';
import {currentWork} from '../src/execution/work-scope.mjs';
import {env} from '../src/env.mjs';

const job={target:'mac',id:'ab'.repeat(16),step:2,goal:'核验样片',note:'上一步已导出，尚待核验',left_count:0};
const finish='{"op":"finish","text":"核验完成"}';
const empty='本轮处理已结束，没有文本回复。';

function fixture(work,{server=false,legacy=false}={}){
  const hooks=new Map(),prompts=[],updates=[],jobs=[
    {id:'prior',owner:'same',status:'running'},
    {id:'foreign',owner:'other',status:'running'}
  ];
  const scope={
    on(k,f){hooks.set(k,f);return ()=>hooks.delete(k)},
    get:k=>k==='jobs'?{list:()=>jobs}:undefined
  };
  let seq=0,rpc=0;
  const harness={
    createSession:async()=>'same',
    ...(!legacy?{newPromptRpcId:()=> 'rpc-'+(++rpc)}:{}),
    async ask(session,prompt,opts){
      const turn=prompts.push(prompt);
      if(!legacy)assert.equal(opts.promptRpcId,'rpc-'+turn);
      const active=currentWork(session);
      assert.equal(active.id,job.id);
      assert.equal(active.signal,opts.signal);
      const emit=(type,data={},n=++seq)=>hooks.get('session/event')({id:session},{type,data:data===null?null:{turn,...data},seq:n});
      emit('turn/start');
      const message=(rpcId=opts.promptRpcId)=>({
        source:{kind:'user',rpcId},content:[{type:'text',text:prompt}]
      });
      const user=rpcId=>emit('user/message',message(rpcId));
      const compact=(compactionId='one')=>{
        emit('compaction/start',{compactionId});
        emit('user/message',{source:{kind:'compact-checkpoint',compactionId},content:[]});
        emit('compaction/end',{compactionId});
      };
      const step=async (fn,entering=false)=>{
        const messages=entering?[message()]:[];
        const result=await hooks.get('agent/pre-step')({agent:{session:{id:session}},turn,signal:opts.signal,messages},
          async()=>{fn?.();return {kind:'enter',messages}});
        return result.messages.map(m=>m.content[0].text);
      };
      const close=()=>emit('turn/end',{reason:{kind:'completed'}});
      return work({prompt,turn,user,compact,step,close,emit,jobs,active,hooks,skip:()=>seq++});
    }
  };
  const ask=dsh(harness,'/work',null,k=>updates.push(k),
    {scope,...(!server?{requireToolApproval:true,approval:async()=>assert.fail('unexpected approval')}:{})});
  const run=overrides=>ask({...job,target:server?'server':'mac',expires:Date.now()+5000,...overrides},
    server?undefined:'/out');
  return {run,updates,prompts,hooks};
}

test('the same step survives compaction once and only summarizes observed local facts',async()=>{
  const f=fixture(async({user,step,compact,emit,prompt,close,jobs,active})=>{
    assert.equal(active.step,2);
    user();
    const tool={type:'tool-call',name:'bash',id:'opaque',arguments:'PRIVATE-ARG'};
    emit('assistant/message',{message:{content:[tool]}});
    emit('tool/call',{callId:tool.id,name:tool.name,arguments:tool.arguments});
    emit('tool/result',{message:{toolCallId:tool.id,isError:false,content:[{type:'text',text:'PRIVATE-OUTPUT'}]}});
    emit('tool/result',{message:{toolCallId:tool.id,isError:false}});
    emit('tool/call',{callId:'other-call',name:'PRIVATE-TOOL'});
    emit('tool/result',{message:{toolCallId:'other-call',isError:false}});
    jobs.push({id:'PRIVATE-JOB',owner:'same',status:'running'});
    const [hint]=await step(()=>compact());
    for(const text of [prompt,hint]){
      assert.match(text,/abababab，第 3 步，本机是 Mac/);
      assert.match(text,/不得移交/);
      assert.match(text,/"previous":"上一步已导出，尚待核验"/);
      assert.match(text,/不授予权限/);
      assert.match(text,/"goal":"核验样片"/);
      assert.doesNotMatch(text,/PRIVATE|opaque|other-call/);
    }
    assert.match(hint,/命令 1 次、其他 1 次/);
    assert.match(hint,/后台作业 1 项，其中运行或停止中 1 项/);
    assert.deepEqual(await step(()=>compact()),[]);
    jobs.at(-1).status='completed';
    close();return finish;
  });
  assert.equal((await f.run()).op,'finish');
  assert.deepEqual(f.updates,['compacting','compacted']);
  assert.equal(currentWork('same'),null);
  assert.equal(f.hooks.size,0);
});

test('server can inject a same-turn reminder without granting it a new model turn',async()=>{
  for(const inject of [true,false]){
    const f=fixture(async({user,compact,step,close,jobs})=>{
      user();compact();
      if(inject){
        const [hint]=await step();
        assert.match(hint,/本机是服务器/);
        assert.doesNotMatch(hint,/交付目录|上一步已导出/);
      }else jobs.push({id:'only-job',owner:'same',status:'completed',exitCode:0});
      close();return empty;
    },{server:true});
    assert.equal((await f.run({note:'',step:0})).op,'needs_input');
    assert.equal(f.prompts.length,1);
  }
});

test('a different RPC, skipped events, conflicting completion or an unpaired tool never reopens work',async()=>{
  for(const fault of ['different','superseded','gap','conflict','pending','missing-end','manual','native-only']){
    const f=fixture(async({user,emit,skip,compact,close,hooks})=>{
      user(fault==='different'?'another-client':undefined);
      if(fault==='gap')skip();
      if(fault==='pending')emit('tool/call',{name:'edit',callId:'pending'});
      if(fault==='native-only')await hooks.get('tools/pre-execute')(
        {agent:{id:'same'},name:'bash',callId:'local'},async()=>({kind:'ask'}));
      if(fault==='manual'){
        for(const type of ['compaction/start','compaction/end'])
          emit(type,{compactionId:'manual',sourceCommandId:'other'});
      }else compact();
      if(fault==='conflict')emit('compaction/end',{compactionId:'one',error:'failure'});
      if(fault==='missing-end')emit('compaction/start',{compactionId:'next'});
      if(fault==='superseded')user('another-client');
      close();return empty;
    });
    assert.equal((await f.run()).op,'needs_input',fault);
    assert.equal(f.prompts.length,1,fault);
  }
});

test('unresolved tools prohibit auto-collection even with a completed local background job',async()=>{
  for(const failed of [true,false]){
    const f=fixture(async({user,emit,step,compact,close,jobs})=>{
      user();
      emit('tool/call',{name:'edit',callId:'x'});
      if(failed)emit('tool/result',{message:{toolCallId:'x',isError:true}});
      const [hint]=await step(()=>compact());
      assert.match(hint,/停止执行，返回 needs_input/);
      jobs.push({id:'job',owner:'same',status:'completed',exitCode:0});
      close();return '{"op":"progress","text":"waiting"}';
    });
    assert.equal((await f.run()).op,'needs_input');
    assert.equal(f.prompts.length,1);
  }
});

test('a later matching read can resolve a confirmed read error in a relay or compacted step',async()=>{
  for(const server of [true,false])for(const relay of [true,false]){
    const f=fixture(async({user,emit,step,compact,close,hooks})=>{
      user();
      for(const isError of [true,false]){
        const args=isError?{file_path:'PRIVATE',limit:2}:{limit:2,file_path:'PRIVATE'};
        const exec={agent:{id:'same'},name:'read',callId:isError?'missing':'ok',arguments:Object.freeze(args)};
        if(server && !relay)emit('assistant/message',{message:{content:[
          {type:'tool-call',id:exec.callId,name:'read',arguments:JSON.stringify(args)}
        ]}});
        else if(relay)emit('tool/call',{...exec,arguments:JSON.stringify(args)});
        if(!server){
          await hooks.get('tools/pre-execute')(exec,async()=>({kind:'ask'}));
          hooks.get('tools/result')(exec,{isError});
        }
        if(server || relay)emit('tool/result',{message:{toolCallId:exec.callId,isError,content:'PRIVATE'}});
      }
      if(!relay){
        const [hint]=await step(compact);
        assert.match(hint,/读取 1 次/);
        assert.doesNotMatch(hint,/停止执行|PRIVATE/);
      }
      close();return finish;
    },{server});
    assert.equal((await f.run({relay})).op,'finish');
    assert.equal(f.prompts.length,1);
  }
});

test('a successful read cannot resolve different, missing, conflicting or potentially mutating calls',async()=>{
  for(const fault of ['write','bash','custom.read','missing','unknown','conflict','duplicate','renamed','parallel','alone',
    'different-file','different-limit','no-args','malformed','changed-args','wrong-id','wrong-name','foreign']){
    const f=fixture(async({user,emit,close,hooks})=>{
      user();
      const name=['write','bash','custom.read'].includes(fault)?fault:'read';
      const args={file_path:'PRIVATE',limit:2};
      const read=()=>emit('tool/call',{callId:'second',name:'read',arguments:{
        file_path:fault==='different-file'?'other':args.file_path,limit:fault==='different-limit'?3:2}});
      emit('tool/call',{callId:'first',name,arguments:fault==='no-args'?undefined:fault==='malformed'?'{':args});
      if(fault==='foreign')await hooks.get('tools/pre-execute')(
        {agent:{id:'same'},callId:'first',name,arguments:args,host:'remote'},async()=>({kind:'ask'}));
      if(fault==='changed-args')emit('tool/call',{callId:'first',name,arguments:{file_path:'other'}});
      if(fault==='renamed')emit('tool/call',{callId:'first',name:'edit'});
      if(fault==='parallel')read();
      if(fault!=='missing')emit('tool/result',{message:{toolCallId:'first',isError:fault==='unknown'?null:true,
        source:fault==='wrong-id'?{callId:'other'}:undefined,toolName:fault==='wrong-name'?'edit':name}});
      if(['duplicate','conflict'].includes(fault))
        emit('tool/result',{message:{toolCallId:'first',isError:fault==='duplicate'}});
      if(fault!=='alone'){
        if(fault!=='parallel')read();
        emit('tool/result',{message:{toolCallId:'second',isError:false}});
      }
      close();return finish;
    });
    assert.equal((await f.run({relay:true})).op,'needs_input',fault);
    assert.equal(f.prompts.length,1);
  }
});

test('legacy text binding keeps a single check, distinct steps do not inherit tool history or handoff notes',async()=>{
  const f=fixture(async({user,emit,step,compact,close,active})=>{
    user();
    if(active.step===2){
      emit('tool/call',{name:'write',callId:'w'});
      emit('tool/result',{message:{toolCallId:'w',isError:false}});
      const [hint]=await step(()=>compact());
      assert.match(hint,/写入 1 次/);
    }else{
      compact();
      close();return empty;
    }
    close();return finish;
  },{legacy:true});
  assert.equal((await f.run()).op,'finish');
  assert.equal((await f.run({step:4,note:'仅核对最终时长'})).op,'needs_input');
  assert.equal(f.prompts.length,3);
  assert.match(f.prompts[2],/第 5 步.*本机是 Mac/s);
  assert.match(f.prompts[2],/仅核对最终时长/);
  assert.doesNotMatch(f.prompts[2],/写入 1 次|上一步已导出/);
  assert.equal(currentWork('same'),null);
});

test('transport errors never leave a live job identity or trigger a second ask',async()=>{
  const f=fixture(({user,compact,close})=>{user();compact();close();throw Error('transport')});
  await assert.rejects(f.run(),/transport/);
  assert.equal(f.prompts.length,1);
  assert.equal(f.hooks.size,0);
  assert.equal(currentWork('same'),null);
});

test('neither recovery nor a finish or handoff can skip a conflicting or incomplete step',async()=>{
  const progress='{"op":"progress","text":"waiting"}';
  const handoff='{"op":"handoff","text":"下一步由服务器核验"}';
  for(const fault of ['prior','later','unfinished','native','write','orphan-result','failed-job']){
    for(const raw of [empty,progress,finish,handoff]){
      const f=fixture(async({user,compact,emit,close,hooks,jobs})=>{
        if(fault==='prior')user('another-client');
        user();
        if(fault==='native')await hooks.get('tools/pre-execute')(
          {agent:{id:'same'},name:'bash',callId:'local'},async()=>({kind:'ask'}));
        if(fault==='orphan-result')emit('tool/result',{message:{toolCallId:'orphan',isError:false}});
        if(fault==='write')emit('tool/call',{name:'write',callId:'unresolved'});
        compact();
        if(fault==='later')user('another-client');
        if(fault==='unfinished')emit('compaction/start',{compactionId:'next'});
        if(fault!=='prior'||raw!==empty)
          jobs.push({id:'new',owner:'same',status:'completed',exitCode:fault==='failed-job'?1:0});
        close();return raw;
      });
      assert.equal((await f.run({left_count:1})).op,'needs_input',fault+' '+raw);
      assert.equal(f.prompts.length,1,fault+' '+raw);
    }
  }
});

test('a native tool receipt and the session log count the same call once',async()=>{
  const f=fixture(async({user,step,compact,hooks,emit,close})=>{
    user();
    const exec={agent:{id:'same'},name:'write',callId:'one',arguments:Object.freeze({path:'PRIVATE'})};
    emit('tool/call',{name:exec.name,callId:exec.callId});
    await hooks.get('tools/pre-execute')(exec,async()=>({kind:'ask'}));
    hooks.get('tools/result')(exec,{isError:false,value:'PRIVATE'});
    emit('tool/result',{message:{toolCallId:exec.callId,isError:false}});
    const [hint]=await step(()=>compact());
    assert.match(hint,/写入 1 次/);
    assert.doesNotMatch(hint,/PRIVATE|停止执行/);
    close();return finish;
  });
  assert.equal((await f.run()).op,'finish');
});

test('the configured call and compaction limits bound memory and disallow unverifiable recovery',async()=>{
  for(const cap of ['maxTools','maxCompactions']){
    for(const overflow of [0,1]){
      const f=fixture(({user,compact,close,emit})=>{
        user();
        for(let i=0;i<env.facts[cap]+overflow;i++){
          if(cap==='maxCompactions')compact('c'+i);
          else{
            emit('tool/call',{name:'read',callId:'t'+i});
            emit('tool/result',{message:{toolCallId:'t'+i,isError:false}});
          }
        }
        if(cap==='maxTools')compact();
        close();return finish;
      });
      assert.equal((await f.run()).op,overflow?'needs_input':'finish',cap);
      assert.equal(f.prompts.length,1);
    }
  }
});

test('model activity consumes only a pre-admission compaction, never a later in-turn one',async()=>{
  for(const kind of ['assistant','tool','native']){
    for(const later of [false,true]){
      const f=fixture(async({prompt,user,compact,step,emit,hooks,close})=>{
        assert.deepEqual(await step(()=>compact('admission'),true),[prompt]);
        user();
        if(later)compact('in-turn');
        if(kind==='assistant')emit('assistant/message',{message:{content:[{type:'text',text:'检查中'}]}});
        else if(kind==='tool'){
          emit('tool/call',{name:'read',callId:'x'});
          emit('tool/result',{message:{toolCallId:'x',isError:false}});
        }else{
          const exec={agent:{id:'same'},name:'read',callId:'x'};
          await hooks.get('tools/pre-execute')(exec,async()=>({kind:'ask'}));
          hooks.get('tools/result')(exec,{isError:false});
        }
        assert.equal((await step()).length,later?1:0,kind);
        assert.deepEqual(await step(),[]);
        close();return finish;
      });
      assert.equal((await f.run()).op,'finish');
      assert.equal(f.prompts.length,1);
    }
  }
});

test('a sequenced event with no payload preserves the cursor for later compaction',async()=>{
  const f=fixture(async({user,compact,step,emit,close})=>{
    user();
    emit('extension/pulse',null);
    compact();
    assert.equal((await step()).length,1);
    close();return finish;
  });
  assert.equal((await f.run()).op,'finish');
  assert.equal(f.prompts.length,1);
});
