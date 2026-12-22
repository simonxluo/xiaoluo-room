import test from 'node:test';
import assert from 'node:assert/strict';
import {dsh} from '../src/agent.mjs';

const job={target:'mac',id:'unit-test',goal:'核对文件',expires:Date.now()+90000,left_count:0};
function fixture(ask) {
  let gate;
  const scope={on(name,fn,options) {
    assert.equal(name,'tools/pre-execute');
    assert.deepEqual(options,{global:true,prepend:true});
    gate=fn;
    return ()=>{gate=null;};
  }};
  const run=({approval=()=>assert.fail('unexpected request'),...opts}={})=>dsh({
    createSession:async()=>'paired-session',
    ask:(session,prompt,callbacks)=>ask(gate,session,prompt,callbacks)
  },'/tmp',undefined,undefined,{scope,approval,requireToolApproval:true,...opts})(job);
  return {run,installed:()=>!!gate};
}
test('paired Mac Host requires one native ask per tool, without replacing existing restrictions',async()=>{
  const {run,installed}=fixture(async(gate,id,prompt)=>{
    assert.match(prompt,/按控制台当前授权模式/);
    const call={agent:{session:{id}},callId:'first',signal:new AbortController().signal};
    for(const name of ['read','read_image','glob','grep','write','edit','str_replace_editor','apply_patch',
      'bash','pwsh','job_list','job_output','job_kill','external.extension']){
      let delegated=0;
      const exec=Object.freeze({...call,name});
      const decision=await gate(exec,async()=>{delegated++;return {kind:'allow'}});
      assert.equal(decision.kind,'ask',name);
      assert.equal(delegated,1);
      for(const kind of ['ask','deny','cancel']){
        const prior={kind,reason:'original policy'};
        assert.equal(await gate(exec,()=>prior),prior);
      }
    }
    const allow=()=>({kind:'allow'});
    assert.equal((await gate({...call,name:'read',agent:{id}},allow)).kind,'ask');
    assert.equal((await gate({...call,name:'bash',callId:null},allow)).kind,'deny');
    assert.equal((await gate({...call,name:'ask_user'},allow)).kind,'deny');
    assert.equal((await gate({...call,name:'edit',signal:AbortSignal.abort()},allow)).kind,'cancel');
    for(const agent of [undefined,{session:{id:'ordinary-desktop'}}]){
      assert.equal((await gate({...call,name:'bash',agent},allow)).kind,'allow');
    }
    return '{"op":"finish","text":"done"}';
  });
  assert.equal((await run()).op,'finish');
  assert.equal(installed(),false);
});
test('missing exchange or Host registration never starts a guarded turn',async()=>{
  const {run,installed}=fixture(()=>assert.fail('must not start'));
  for(const opts of [{approval:null},{scope:null},{scope:{on(){throw Error()}}},{scope:{on(){}}}]){
    assert.equal((await run(opts)).op,'failed');
    assert.equal(installed(),false);
  }
});
test('listeners are retired on turn failures and optional for non-Host clients',async()=>{
  const {run,installed}=fixture(()=>{throw Error('lost connection')});
  await assert.rejects(run(),/lost connection/);
  assert.equal(installed(),false);
  const client=fixture(async(gate,id,prompt)=>{
    assert.equal(gate,undefined);
    assert.doesNotMatch(prompt,/按控制台当前授权模式/);
    return '{"op":"finish","text":"done"}';
  });
  assert.equal((await client.run({requireToolApproval:false})).op,'finish');
});
test('verified empty DSH executions survive missing IM arguments without guessing an unknown approval',async()=>{
  const opens=[],replies=[];
  const rows=[
    [{},undefined,true],
    [{},{arguments:''},true],
    [{},{arguments:null},true],
    [undefined,{arguments:'{}'},true],
    [undefined,undefined,false],
    [{},{arguments:'{"path":"unrelated"}'},false],
    [{},{callId:'other',arguments:'{}'},false],
    [{},{name:'other',arguments:'{}'},false],
    [{path:'real'},undefined,true],
    [{path:'.env'},undefined,false],
  ];
  const {run}=fixture(async(gate,id,prompt,{onInteraction})=>{
    for(const [i,[args,record,expected]] of rows.entries()){
      const callId='call-'+i,name='job_list';
      if(args) await gate({agent:{session:{id}},name,callId,arguments:Object.freeze(args)},()=>({kind:'allow'}));
      const finished=Promise.withResolvers();
      const approvalId='test-'+i;
      onInteraction({kind:'approval',rpcId:'rpc'+i,sessionId:id,interactionId:approvalId,
        payload:{type:'approval/requested',sessionId:id,toolName:name,approvalId,callId},
        toolCall:record?{name,callId,...record}:undefined,
        respond:({value})=>{replies.push(value.outcome);finished.resolve();return {accepted:true}}});
      await finished.promise;
      assert.equal(opens[i].args,expected?JSON.stringify(args??{}):null);
      assert.equal(replies[i],expected?'allowed-once':'rejected');
    }
    return '{"op":"finish","text":"done"}';
  });
  await run({approval:r=>{
    if(r.kind==='open')opens.push(r);
    return {...r,choice:'allowed-once'};
  }});
});
