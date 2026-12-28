import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,writeFile,symlink,link,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dsh} from '../src/agent.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';

async function run(t,work,opts={}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'room-tiers-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'notes.md'),'notes');
  let gate,seq=0;
  const session={id:'s'};
  const cwd={get:()=>root,host:()=>undefined};
  const scope={get:key=>key==='workingDirectory'?cwd:undefined,on:(key,fn)=>{if(key==='tools/pre-execute')gate=fn;return ()=>{}}};
  const q=new Queue(':memory:');
  const hub=approvalHub(q,{ready:()=>true});
  t.after(()=>{hub.close();q.close()});
  const job=q.create({id:'a'.repeat(32),target:'mac',goal:opts.goal||'test'});
  q.transition('mac',{id:job.id,step:0,op:'claim'});
  const {exchange}=hub.start(job,undefined,0,opts.reviewPolicy!==0);
  const ask=async(sid,prompt,callbacks)=>{
    const execute=async(name,args,kind='allow',extra={})=>{
      const callId='call-'+(++seq);
      const exec={agent:{session},callId,arguments:Object.freeze(args),name,
        definition:{name,host:name==='job_list'?'independent':'bound'},...extra};
      const result=await gate(exec,()=>({kind}));
      return {...result,callId,name};
    };
    const approve=async({callId,name},expected='allowed-once')=>{
      const response=Promise.withResolvers();
      callbacks.onInteraction({kind:'approval',rpcId:'rpc'+callId,sessionId:sid,interactionId:callId,
        payload:{type:'approval/requested',approvalId:callId,sessionId:sid,toolName:name,callId},
        respond:({value})=>{response.resolve(value.outcome);return {accepted:true}}});
      assert.equal(await response.promise,expected);
      await new Promise(setImmediate);
    };
    await work({root,cwd,execute,approve,prompt,hub});
    return '{"op":"finish","text":"done"}';
  };
  const approval=async request=>{
    const reply=exchange(request);
    if(request.kind==='open'||request.kind==='details'){
      const row=hub.state().find(r=>r.key===request.key);
      if(!reply.choice){
        const choice=opts.declineRead && row.tool==='read'?'rejected':row.taskGoal?'allow-task':'allowed-once';
        hub.decide({op:'decide',id:'b'.repeat(32),value:{key:request.key,job:job.id,choice},step:0,check:true});
        return exchange({kind:'poll',key:request.key});
      }
    }
    return reply;
  };
  const result=await dsh({createSession:async()=>session.id,ask},root,undefined,undefined,
    {scope,requireToolApproval:true,approval})({...job,reviewPolicy:1,approvalDetails:1,...opts});
  assert.equal(result.op,'finish');
}
test('routine reads follow DSH, not commands, sensitive files, other hosts, symlinks or alternate workspaces',async t=>{
  await run(t,async({root,execute,cwd,hub})=>{
    const path={file_path:'notes.md'};
    for(let i=0;i<35;i++)assert.equal((await execute('read',path)).kind,'allow');
    assert.equal((await execute('grep',{path:'notes.md',pattern:'abc'})).kind,'allow');
    assert.equal((await execute('job_list',{})).kind,'allow');
    assert.equal((await execute('xiaoluo_room',{action:'status'})).kind,'allow');
    for(const kind of ['deny','ask','cancel'])assert.equal((await execute('read',path,kind)).kind,kind);
    await symlink(join(root,'notes.md'),join(root,'alias.md'));
    await mkdir(join(root,'d'));await symlink(join(root,'d'),join(root,'alias'));
    for(const p of ['PERSONAL.md','AGENTS.md','notes.local.md','private.md','package.json.bak','.env.txt','id_rsa.txt'])
      await writeFile(join(root,p),'example');
    for(const file_path of ['../notes.md','alias.md','.env.txt','AGENTS.md','notes.local.md','PERSONAL.md','private.md','id_rsa.txt'])
      assert.equal((await execute('read',{file_path})).kind,'ask');
    for(const [name,args] of [['read',{...path,sandbox_permissions:'danger-full-access'}],['bash',{command:'ls'}],
        ['plugin_manager',{action:'install_bundle'}],['job_kill',{}],['xiaoluo_room',{action:'send'}],
        ['job_list',{unexpected:true}],['grep',{pattern:'test'}],['unknown',{}]])
      assert.equal((await execute(name,args)).kind,'ask');
    for(const extra of [{host:{id:'remote'}},{parent:{}},{definition:undefined},{arguments:{...path}}])
      assert.equal((await execute('read',path,'allow',extra)).kind,'ask');
    cwd.get=()=>'/elsewhere';
    assert.equal((await execute('read',path)).kind,'ask');
    cwd.get=()=>root;
    await link(join(root,'notes.md'),join(root,'linked.md'));
    assert.equal((await execute('read',path)).kind,'ask');
    assert.equal(hub.state().length,0);
  });
});
test('one grant, 40 native receipts including chunked requests, no implicit shell, overwrite, delete or native ask',async t=>{
  await run(t,async({root,execute,approve,hub})=>{
    for(let i=0;i<40;i++){
      const req=await execute('write',{file_path:'new'+i+'.md',content:i%2?'draft':'a'.repeat(5000)});
      assert.equal(req.kind,'ask');
      await approve(req);
    }
    assert.equal(hub.history().taskGrants[0].confirmed,39);
    assert.equal(hub.history().taskGrants[0].editRoot,root);
    for(const [name,args,kind] of [['edit',{file_path:'notes.md',old_string:'a',new_string:''}],
      ['write',{file_path:'notes.md',content:'overwrite'}],['write',{file_path:'new.md',content:'ok'},'ask'],
      ['bash',{command:'pwd'}],['apply_patch',{input:'test'}],['job_kill',{}]]){
      await approve(await execute(name,args,kind));
      assert.equal(hub.history().approvalHistory[0].decision,'once');
    }
    assert.equal(hub.history().taskGrants[0].confirmed,39);
  });
});
test('goal text cannot select a permission mode',async t=>{
  await run(t,async({execute})=>{
    assert.equal((await execute('job_list',{})).kind,'allow');
  },{goal:'【逐项审批】maintenance'});
});
test('an explicit request policy and a legacy host do not opt in',async t=>{
  for(const opts of [{reviewPolicy:0},{reviewPolicy:undefined}])
    await run(t,async({execute,prompt,approve,hub})=>{
      assert.match(prompt,/按控制台当前授权模式/);
      assert.equal((await execute('job_list',{})).kind,'ask');
      await approve(await execute('write',{file_path:'a.md',content:'test'}));
      assert.equal(hub.history().taskGrants.length,0);
    },opts);
});

test('a native refusal takes precedence over routine workspace reads of the same file',async t=>{
  await run(t,async({root,execute,approve,hub})=>{
    const original=await execute('read',{file_path:'notes.md'},'ask');
    await approve(original,'rejected');
    for(const file_path of ['./notes.md',join(root,'notes.md'),'assets/../notes.md']){
      const retried=await execute('read',{file_path});
      assert.equal(retried.kind,'ask');
      await approve(retried,'rejected');
    }
    await writeFile(join(root,'other.md'),'independent');
    assert.equal((await execute('read',{file_path:'other.md'})).kind,'allow');
    const rows=hub.history().approvalHistory;
    assert.equal(rows.filter(r=>r.decision==='blocked-repeat').length,3);
  },{declineRead:true});
});
