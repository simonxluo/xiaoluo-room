import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Queue} from '../src/persistence/queue.mjs';
import {dsh} from '../src/agent.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';
import {receiptStatus} from '../src/console-view.mjs';

const tick=()=>new Promise(r=>setImmediate(r));
async function scenario(t,work,mode='full'){
  const q=new Queue(':memory:'),notifications=[],hooks=new Map(),opens=[],answers=[];
  const hub=approvalHub(q,{ready:()=>true,notify:async r=>{notifications.push(r);return 'ok'}});
  t.after(()=>{hub.close();q.close()});
  const job=q.create({id:'a'.repeat(32),target:'mac',goal:'demo'});
  q.transition('mac',{op:'claim',id:job.id,step:0});
  const {exchange}=hub.start(job,undefined,0,true,{mode,device:'mock',since:1,eligible:true});
  const scope={on(name,fn){hooks.set(name,fn);return ()=>hooks.delete(name)}};
  const approval=r=>{
    const result=exchange(r);
    if(r.kind==='open') opens.push({...r,choice:result.choice});
    return result;
  };
  const ask=async(sessionId,_,opts)=>{
    const callId='same-call',name='bash',args=Object.freeze({command:'true',justification:'fixture'});
    const exec={agent:{session:{id:sessionId}},callId,name,arguments:args,signal:opts.signal};
    const prepare=()=>hooks.get('tools/pre-execute')(exec,()=>({kind:'allow'}));
    assert.equal((await prepare()).kind,'ask');
    async function request(id,observed){
      opts.onInteraction({kind:'approval',sessionId,interactionId:id,rpcId:'rpc-'+id,
        payload:{sessionId,callId,approvalId:id,type:'approval/requested',toolName:name},
        toolCall:observed?{callId,name,arguments:JSON.stringify(observed)}:undefined,
        respond:({value})=>{answers.push([value.approvalId,value.outcome]);return {accepted:true}}});
      await tick();
    }
    await work({request,hub,opens,answers,hooks,exec,prepare,args,notifications});
    return '{"op":"finish","text":"done"}';
  };
  const run=dsh({createSession:async()=>'session',ask},'/tmp',undefined,undefined,
    {scope,approval,requireToolApproval:true});
  await run({...job,approvalDetails:1});
  assert.equal(hooks.size,0);
}
test('one live execution supports independent tool and DSH sandbox approvals',t=>scenario(t,async s=>{
  await s.request('tool',s.args);
  await s.request('tool',s.args);
  await s.request('sandbox');
  assert.deepEqual(s.answers,[['tool','allowed-once'],['sandbox','allowed-once']]);
  assert.equal(s.opens.length,2);
  assert.equal(s.opens[1].args,JSON.stringify(s.args));
  assert.notEqual(s.opens[0].key,s.opens[1].key);
  assert.deepEqual(s.hub.history().approvalHistory.map(r=>r.decision),['full','full']);
  assert.deepEqual(s.notifications,[]);
}));
test('changing the policy before the second phase does not reuse a prior approval',t=>scenario(t,async s=>{
  await s.request('tool');
  s.hub.changeMode();
  await s.request('sandbox',s.args);
  assert.equal(s.opens[1].tool,'bash');
  assert.equal(s.opens[1].choice,null);
  assert.deepEqual(s.answers,[['tool','allowed-once']]);
}));
for(const reason of ['completed','reused','conflict']){
  test(reason+' call cannot spend a grant or wait for an impossible confirmation',t=>scenario(t,async s=>{
    await s.request('tool');
    if(reason==='completed')s.hooks.get('tools/result')(s.exec,{});
    if(reason==='reused')await s.prepare();
    await s.request('second',reason==='conflict'?{command:'different'}:s.args);
    assert.equal(s.opens[1].reason,'unverified');
    assert.deepEqual(s.answers,[['tool','allowed-once'],['second','rejected']]);
    assert.equal(s.hub.state().length,0);
    assert.deepEqual(s.notifications,[]);
    assert.match(receiptStatus(s.hub.history().approvalHistory[0]),/无法核对.*系统拒绝/);
  }));
}

test('a pending permission cannot complete after the underlying tool has finished',async()=>{
  const hooks=new Map(),ready=Promise.withResolvers(),result=Promise.withResolvers();
  const scope={on(name,fn){hooks.set(name,fn);return ()=>hooks.delete(name)}};
  const ask=async(sessionId,_,opts)=>{
    const exec={agent:{id:sessionId},name:'bash',arguments:Object.freeze({command:'true'}),callId:'id'};
    await hooks.get('tools/pre-execute')(exec,()=>({kind:'ask'}));
    opts.onInteraction({kind:'approval',sessionId,interactionId:'a',rpcId:'rpc',
      payload:{type:'approval/requested',sessionId,approvalId:'a',toolName:'bash',callId:'id'},
      respond:({value})=>{result.resolve(value.outcome);return {accepted:true}}});
    hooks.get('tools/result')(exec,{});
    ready.resolve();
    assert.equal(await result.promise,'rejected');
    return '{"op":"finish","text":"done"}';
  };
  const approval=async r=>{await ready.promise;return {...r,choice:'allowed-once'}};
  await dsh({createSession:async()=>'s',ask},'/tmp',null,null,{scope,approval,requireToolApproval:true})(
    {goal:'fixture',id:'test',expires:Date.now()+60000,target:'mac'});
  assert.equal(hooks.size,0);
});
