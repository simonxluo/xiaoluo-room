import test from 'node:test';
import assert from 'node:assert/strict';
import {approvalsFor} from '../src/execution/approval-client.mjs';
test('immediate rejection tombstones the ninth approval through replay',async()=>{
const session='local'; const answers=[], opens=[];
const bridge=approvalsFor({session,job:{expires:Date.now()+60000},signal:new AbortController().signal,exchange:req=>{
if(req.kind==='open')opens.push(req.args);
return req.kind==='end'?{key:req.key,closed:true}:{key:req.key,choice:null,deadline:req.deadline};
}});
function evt(id) {
  return {kind:'approval',sessionId:session,interactionId:id,rpcId:'rpc-'+id,
    payload:{type:'approval/requested',sessionId:session,approvalId:id,callId:'call-'+id,toolName:'read'},
    toolCall:{name:'read',callId:'call-'+id,arguments:JSON.stringify({id})},
    respond:async result=>{answers.push([id,result.value.outcome]);return {accepted:true}}};
}
const tick=()=>new Promise(r=>setImmediate(r));
for(let i=1;i<=9;i++)bridge.onInteraction(evt(''+i));
await tick();
assert.equal(opens.length,8);
bridge.onInteractionResolved({kind:'approval',sessionId:session,interactionId:'1',outcome:'cancelled'});
bridge.onInteraction(evt('9'));
await tick();assert.equal(opens.length,8);
bridge.close();await bridge.drain();assert.deepEqual(answers.filter(a=>a[0]==='9'),[['9','rejected']]);
});

import {describe} from '../src/control.mjs';
test('the status summary and task agree on who needs to act',()=>{
  const job='c'.repeat(32),base={job,target:'mac',step:1,deadline:300,connected:true};
  const state={paired:true,now:200,online:true,dispatch:{mac:{status:'running',blockerId:job},server:{status:'ready'}},
    jobs:[{id:job,step:1,state:'running',target:'mac',progress:'等待审批'}]};
  for(const [patch,label] of [[{choice:'allowed-once'},'审批决定等待设备确认'],[{connected:false},'审批等待设备重连'],[{deadline:199},'审批已超时'],[{},'待审批']]){
    const text=describe({...state,approvals:[{...base,...patch}]});
    assert.equal(text.split(label+' 1 项').length,3);
    assert.doesNotMatch(text,/等待审批/);
  }
});
