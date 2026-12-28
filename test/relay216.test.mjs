import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {host} from '../src/host.mjs';
import {command,describe} from '../src/control.mjs';
import {envelope} from '../src/auth.mjs';
import {hello,protocol,receiverApprovals} from '../src/protocol.mjs';
import {checkRollback} from '../src/persistence/job-repository.mjs';
import {bindingOf} from '../src/persistence/request-repository.mjs';
import {Queue} from '../src/persistence/queue.mjs';

const source={chat:'oc_one',session:'one',workspace:'/one'};
const unsupported='xl'+protocol+'/2.15.99/host/ready';
async function until(fn){
  for(let i=0;i<40&&!fn();i++)await tick();
  assert.ok(fn());
}
async function fixture(t,options={}){
  let current=source;
  const sent=[],runs=[],notices=[];
  const room=host({db:':memory:',protectWrites:true,principal:()=> 'owner',origin:()=>current,
    handoffs:4,waitMs:0,capacity:()=>({pauseBackground:false}),
    server:async j=>{
      runs.push(j);
      return j.left_count?{op:'handoff',text:'已核对清单共两条'}:{op:'finish',text:'两条均符合'};
    },send:async msg=>{
      assert.ok(msg.valid(source.chat));
      sent.push(msg.content.text);
      return 'receipt';
    },...options});
  t.after(()=>room.close());
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')});
  const {device,revision}=room.approvalState().access;
  room.owner({id:randomUUID(),op:'configureAccess',step:revision,check:true,
    value:{device,mode:'full',confirm:'grant-future-mac-approvals'}});
  const rpc=data=>room.device(envelope(privateKey,data));
  const poll=async(text=hello('host',true))=>(await rpc({op:'poll',text})).job;
  const report=({id,step},op,text)=>rpc({protocol,id,step,op,text});
  const claim=({id,step})=>rpc({protocol,id,step,op:'claim',capabilities:receiverApprovals('host')});
  function enter(text='/协作 接力 mac server 核对清单并汇总',message_id='om_one'){
    const raw={sender:{sender_type:'user',sender_id:{open_id:'owner'}},
      message:{chat_type:'p2p',chat_id:current.chat,message_id,message_type:'text',
        create_time:String(Date.now()),content:JSON.stringify({text})}};
    assert.equal(command(raw,{owner:'owner',chat:()=>current.chat,allowed:true,natural:true,room,
      report:async msg=>notices.push(msg.content.text)}),true);
  }
  await poll();
  return {sent,runs,room,poll,claim,report,enter,rpc,notices,jobs:()=>room.state().jobs,
    switchTo:s=>current=s};
}

for(const start of ['mac','server']){
  test('bound '+start+' relay keeps one ID, one transfer, independent permission and one receipt',async t=>{
    const {enter,room,poll,claim,report,runs,sent,jobs,notices}=await fixture(t);
    const direction=start==='mac'?'mac server':'server mac';
    for(let i=0;i<24;i++)enter('/协作 接力 '+direction+' 核对清单并汇总');
    await tick();
    assert.equal(notices.length,1);
    assert.match(notices[0],/接力任务/);
    if(start==='server')await until(()=>jobs()[0]?.target==='mac');
    const job=await poll();
    assert.equal(job.relay,true);
    assert.equal(job.left_count,+(start==='mac'));
    if(start==='server')assert.equal(job.note,'已核对清单共两条');
    const {stepPolicy}=await claim(job);
    assert.equal(stepPolicy.grant,null);
    assert.equal(stepPolicy.reason,'scoped');
    const args=start==='mac'?['handoff','清单共两条']:['finish','两条均符合'];
    await report(job,...args);
    await report(job,...args);
    await until(()=>jobs()[0].state==='done');
    assert.equal(jobs().length,1);
    assert.equal(runs.length,1);
    assert.equal(runs[0].relay,true);
    assert.equal(runs[0].id,job.id);
    assert.equal(runs[0].left_count,+(start==='server'));
    assert.equal(sent.length,1);
    assert.match(sent[0],/两条均符合/);
    const fact=room.taskFacts(source).tasks[0].steps[0];
    assert.equal(fact.verifiedReceipt,true);
    assert.equal(fact.relayStage,2);
    assert.match(room.inspect(job.id,source),/接力 2\/2/);
    assert.equal(fact.reportStep,1);
    assert.equal(fact.originTarget,start);
    assert.equal(fact.delivery,'sent');
    assert.equal(await poll(),null);
  });
}

test('relay requires a supported Host poll and a policy on the signed claim',async t=>{
  const {enter,room,poll,claim,rpc,jobs}=await fixture(t);
  await poll(hello('local',true));
  await assert.rejects(poll(unsupported),/unsupported receiver/);
  assert.equal(room.relayEnabled(),false);
  enter();
  assert.equal(jobs().length,0);
  await poll();
  enter(); // no retroactive admission after capability changes
  assert.equal(jobs().length,0);
  enter(undefined,'om_new');
  const job=await poll();
  const {id,step}=job;
  assert.equal(await poll(hello('local',true)),null);
  await assert.rejects(poll(unsupported),/unsupported receiver/);
  await assert.rejects(claim(job),/invalid approval capabilities/);
  await assert.rejects(rpc({protocol,op:'claim',id,step,capabilities:receiverApprovals('local')}),/relay requires a capable Host/);
  await poll();
  await assert.rejects(()=>rpc({protocol,op:'claim',id,step}),/relay requires a capable Host/);
  await assert.rejects(()=>rpc({op:'claim',id,step}));
  await assert.rejects(()=>rpc({op:'claim',id,step,capabilities:receiverApprovals('host')}));
  await assert.rejects(()=>rpc({protocol:2,op:'claim',id,step,capabilities:receiverApprovals('host')}));
  assert.equal(jobs()[0].state,'queued');
  assert.equal((await claim(job)).state,'running');
  assert.equal(room.approvalState().access.mode,'full');
});

for(const [op,text] of [['finish','已完成'],['handoff','打开 /tmp/report'],['handoff','请执行清理'],['handoff','https://example.org']]){
  test('premature or invalid relay stops without dispatch or redelivery '+text,async t=>{
    const {enter,poll,claim,report,runs,sent,jobs,room}=await fixture(t);
    enter();
    const job=await poll();
    await claim(job);
    await report(job,op,text);
    await tick();
    const [j]=jobs();
    assert.equal(j.state,'paused');
    assert.equal(j.outcome,'needs_review');
    assert.equal(j.canExtend,false);
    assert.equal(j.outcomeNote,'');
    assert.throws(()=>room.owner({op:'extend',value:j.id,step:0}));
    assert.equal(sent.length+runs.length,0);
  });
}

test('a switch between steps prevents pickup and scoped snapshots cannot disclose another source',async t=>{
  const {enter,room,poll,switchTo,sent}=await fixture(t);
  enter('/协作 接力 server mac 核对清单并汇总');
  await until(()=>room.state().jobs[0].target==='mac');
  const other={...source,workspace:'/two'};
  switchTo(other);
  const view=room.scopedState(other);
  assert.equal(view.dispatch.mac.queued,0);
  assert.deepEqual(view.jobs,[]);
  assert.equal(view.access,undefined);
  assert.equal(view.history,undefined);
  assert.equal(await poll(),null);
  assert.throws(()=>room.scopedState(source));
  switchTo(source);
  const job=await poll();
  assert.equal(job.step,1);
  assert.equal(sent.length,0);
});

test('full device lanes report busy without disclosing another session, even on rejection',async t=>{
  const {enter,room,poll,switchTo,claim,report,notices}=await fixture(t);
  enter();
  const job=await poll();
  await claim(job);
  await report(job,'uncertain');
  const other={...source,session:'second'};
  switchTo(other);
  const view=room.scopedState(other);
  assert.equal(view.dispatch.mac.status,'review');
  assert.equal(view.dispatch.mac.blockerId,null);
  enter('/协作 mac 核对本地项目','om_two');
  await tick();
  assert.doesNotMatch(describe(view)+notices.at(-1),new RegExp(job.id.slice(0,8)));
  assert.match(notices.at(-1),/未排队/);
});

test('disabled budget, restricted goal, unbound and non-explicit callers cannot start a relay',async t=>{
  const {room,enter,jobs}=await fixture(t,{handoffs:0});
  enter();
  const task={id:'relay',target:'mac',goal:'核对',relay:true};
  assert.throws(()=>room.create(task));
  assert.throws(()=>room.create({...task,origin:source,localOnly:true}));
  assert.equal(jobs().length,0);
  const other=await fixture(t);
  assert.throws(()=>other.room.create({...task,origin:source}));
  assert.throws(()=>other.room.create({...task,origin:source,localOnly:true,goal:'查看 .ssh'}));
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  assert.throws(()=>q.create({...task,id:'a'.repeat(32)}),/conversation/);
});

test('rollback rejects every open relay, including renewable or unresolved ones',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const id='a'.repeat(32);
  q.route([{id,target:'server',goal:'核对',relay:true,handoffs:1,restricted:true}],bindingOf(source),{});
  for(const state of ['queued','running','unknown','expired','paused','ready','sending']){
    q.run('UPDATE jobs SET state=?',state);
    assert.throws(()=>checkRollback(q.db),/unfinished relay/);
  }
  for(const state of ['done','cancelled']){
    q.run('UPDATE jobs SET state=?',state);
    assert.doesNotThrow(()=>checkRollback(q.db));
  }
  q.db.exec('DROP TABLE relay_jobs');
  assert.doesNotThrow(()=>checkRollback(q.db));
});
