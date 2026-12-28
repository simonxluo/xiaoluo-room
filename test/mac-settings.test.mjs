import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { host } from '../src/host.mjs';
import { init, once, pollReceiver, transport } from '../src/mac.mjs';
import { dsh } from '../src/agent.mjs';
import { catalog, macSettings } from '../src/worker/mac-settings.mjs';

const negotiated={protocol:3,settingsVersion:1};
const choice={provider:'demo',model:'test/alpha',reasoningEffort:'high'};
const defaults={provider:'demo',model:'base'};
const listing={groups:[{id:'demo',name:'private-name',models:[
  {id:'base',name:'Base'},
  {id:'test/alpha',name:'Alpha',description:'private-detail',
    reasoning:{efforts:[{id:'low',name:'Low'},{id:'high',name:'High'}]}}
]}],failures:[{id:'broken',message:'private-detail'}]};
const change=(selection=choice)=>({id:'1'.repeat(32),baseRevision:0,expires:Date.now()+60000,patch:{selection}});
const job=()=>({id:'f'.repeat(32),goal:'example',target:'mac',left_count:0,expires:Date.now()+60000});
async function directory(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'room-config-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
function harness() {
  const events=[], models=new Map();
  let n=0;
  return {
    events, listModels:async()=>listing,
    async createSession() { const id='session-'+(++n);events.push(['open',id]);return id; },
    async selectSessionModel(id,input) {
      events.push(['select',id,input]);models.set(id,input);
      return {selected:{...input,ignored:'private-detail'}};
    },
    async getSessionModels(id) {
      events.push(['read',id]);return {current:models.get(id)??defaults,routable:true};
    },
    async ask(id) { events.push(['ask',id]);return '{"op":"finish","text":"ok"}'; }
  };
}
async function fixture(t,service=harness()) {
  const state=await directory(t), reports=[];
  let offer=null;
  const call=async({op,settings})=>{
    assert.equal(op,'settings');
    reports.push(settings);
    if (call.drop && settings.ack) throw Error('lost');
    return {...negotiated,change:offer};
  };
  call.binding='3'.repeat(64);
  const start=()=>macSettings({state,call,client:()=>service});
  return {state,reports,service,call,start,settings:await start(),set:c=>{offer=c;}};
}

async function paired(t) {
  const state=await directory(t), service=harness(), wire=[], failures=[];
  const room=host({db:join(state,'room.sqlite'),root:state,waitMs:0,principal:()=> 'owner',
    capacity:()=>({pauseBackground:false}),send:async()=> 'ok'});
  t.after(()=>room.close());
  room.owner({op:'pair',value:(await init(state)).publicKey});
  const call=transport('https://room.invalid/',await readFile(join(state,'device.pem')));
  t.mock.method(globalThis,'fetch',async (url,{body})=>{
    const data=JSON.parse(JSON.parse(body).body);
    wire.push(data);
    if (data.op==='settings' && call.offline) return new Response(null,{status:503});
    try { return Response.json(await room.device(body)); }
    catch (err) {
      if (data.op!=='settings') throw err;
      failures.push(data.settings.deviceRevision);
      return new Response(null,{status:403});
    }
  });
  const start=(mode='host',client=()=>service)=>macSettings({state,call,client,mode});
  const snapshot=()=>room.state().macSettings;
  function select(selection) {
    const step=snapshot().deviceRevision;
    room.owner({op:'configureMac',id:String(step).repeat(32),step,check:true,value:{selection}});
  }
  return {state,room,call,start,wire,service,failures,snapshot,select,settings:await start()};
}

test('catalog shares only bounded identifiers and refuses provider metadata, paths and credentials',()=>{
  const models=catalog({...listing,groups:[...listing.groups,
    {id:'mailto@example.org',models:[{id:'private'}]},
    {id:'demo',models:[{id:'file:///private'},{id:'sk-'+'x'.repeat(30)},{id:'base'}]},
    {id:'many',models:Array.from({length:200},(_,i)=>({id:'a'.repeat(140)+i}))}]});
  assert.deepEqual(models.slice(0,2),[{...defaults,efforts:[]},
    {provider:'demo',model:'test/alpha',efforts:['low','high']}]);
  assert.ok(models.length<=64 && Buffer.byteLength(JSON.stringify(models))<=6144);
  assert.doesNotMatch(JSON.stringify(models),/private|sk-|mailto|broken/);
});

test('no negotiation, no settings exchange. A runner without model APIs advertises no controls',async t=>{
  const {settings,reports,set}=await fixture(t,{});
  await settings.sync({});
  await settings.sync({protocol:3});
  await settings.sync({protocol:2,settingsVersion:1});
  assert.equal(reports.length,0);
  assert.equal(settings.ready(),false);
  assert.equal(await settings.prepare()('unconfirmed'),false);
  set(change());
  await settings.sync(negotiated);
  assert.deepEqual(reports[0].supported,[]);
  assert.deepEqual(reports[0].models,[]);
  assert.equal(reports.at(-1).ack.state,'rejected');
  assert.equal(reports.at(-1).deviceRevision,0);
  set(null);
  await settings.sync(negotiated);
  assert.equal(settings.ready(),false);
  assert.equal(await settings.prepare()('unsupported'),false);
});

test('reject stale, expired, unavailable or extra fields without persisting or running anything',async t=>{
  const {state,settings,set,reports,service}=await fixture(t);
  for (const c of [{...change(),baseRevision:1},{...change(),expires:Date.now()-1},
    {...change(),command:'private'},change({...choice,permissions:'allow'}),
    change({...choice,model:'absent'}),change({...choice,reasoningEffort:'absent'}),
    {...change(),patch:{selection:choice,home:'/private'}}]) {
    set(c);await settings.sync(negotiated);
    assert.equal(reports.at(-1).ack.state,'rejected');
    assert.equal(reports.at(-1).deviceRevision,0);
  }
  assert.deepEqual(service.events,[]);
  assert.deepEqual(await readdir(state),[]);
  assert.doesNotMatch(JSON.stringify(reports),/private|permissions|command/);
});

test('a poll or malformed settings reply cannot confirm a local revision',async t=>{
  const state=await directory(t), service=harness();
  let reply;
  const call=async()=>reply;
  call.binding='1'.repeat(64);
  const settings=await macSettings({state,call,client:()=>service});
  for (reply of [null,negotiated,{...negotiated,change:{}},{...negotiated,settingsVersion:2,change:null}]) {
    await settings.sync(negotiated);
    assert.equal(settings.ready(),false);
    assert.equal(await settings.prepare()('blocked'),false);
  }
  assert.deepEqual(service.events,[]);
  reply={...negotiated,change:null};
  await settings.sync(negotiated);
  assert.equal(settings.ready(),true);
  await settings.sync({protocol:3});
  assert.equal(settings.ready(),false);
});

test('lost settings ack survives restart, duplicate offers do not reapply, saved differs from session-confirmed',async t=>{
  const {state,start,set,settings,call,reports,service}=await fixture(t);
  set(change());call.drop=true;
  await Promise.all([settings.sync(negotiated),settings.sync(negotiated)]);
  assert.equal(reports.length,2);
  assert.equal(settings.ready(),false);
  assert.equal(await settings.prepare()('lost-ack'),false);
  const [name]=await readdir(state);
  const path=join(state,name);
  assert.equal((await stat(path)).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(await readFile(path)).values.selection,choice);
  call.drop=false;
  const reboot=await start();
  assert.equal(reboot.ready(),false);
  await reboot.sync(negotiated);
  assert.equal(reboot.ready(),true);
  assert.equal(reports.length,3);
  assert.deepEqual(reports.at(-1).ack,{id:change().id,state:'applied'});
  assert.equal(reports.at(-1).deviceRevision,1);
  assert.equal(reports.at(-1).current,null);
  assert.deepEqual(service.events,[]);
  const run=()=>dsh(service,state,undefined,undefined,{prepare:reboot.prepare()})(job());
  assert.equal((await run()).op,'finish');
  assert.deepEqual(service.events,[['open','session-1'],['select','session-1',choice],['read','session-1'],['ask','session-1']]);
  set({...change(null),id:'2'.repeat(32),baseRevision:1});
  await reboot.sync(negotiated);
  assert.equal(reports.at(-1).deviceRevision,2);
  assert.equal(reports.at(-1).currentRevision,1);
  assert.deepEqual(reports.at(-1).current,choice);
  assert.equal(reports.at(-1).values.selection,null);
  await run();
  await reboot.sync(negotiated);
  assert.deepEqual(service.events.slice(4),[['open','session-2'],['read','session-2'],['ask','session-2']]);
  assert.equal(reports.at(-1).currentRevision,2);
  assert.deepEqual(reports.at(-1).current,defaults);
  assert.doesNotMatch(JSON.stringify(reports),/private|session-/);
  call.binding='4'.repeat(64);set(null);
  await (await start()).sync(negotiated);
  assert.equal(reports.at(-1).deviceRevision,0);
  call.binding='3'.repeat(64);
  await writeFile(path,'broken');
  const broken=await start();
  assert.equal(broken.ready(),false);
  assert.equal(await broken.prepare()('session-3'),false);
});

test('inconsistent selection, unroutable model or readback error stops before any prompt',async t=>{
  const {state,service,set,settings,reports}=await fixture(t);
  set(change());await settings.sync(negotiated);
  for (const read of [()=>({current:defaults,routable:true}),()=>({current:choice,routable:false}),
    ()=>({current:{...choice,reasoningEffort:'low'},routable:true}),()=>{throw Error('private-detail');}]) {
    service.getSessionModels=read;
    const result=await dsh(service,state,undefined,undefined,{prepare:settings.prepare()})(job());
    assert.equal(result.op,'failed');
    assert.doesNotMatch(result.text,/private/);
    await settings.sync(negotiated);
    assert.equal(reports.at(-1).current,null);
  }
  assert.equal(service.events.some(([kind])=>kind==='ask'),false);
});

test('fresh and explicitly restored defaults both require a routable session readback',async t=>{
  const {settings,set,state,service}=await fixture(t);
  const read=service.getSessionModels;
  const run=()=>dsh(service,state,undefined,undefined,{prepare:settings.prepare()})(job());
  await settings.sync(negotiated);
  for (const reset of [false,true]) {
    if (reset) {
      set(change()); await settings.sync(negotiated);
      set({...change(null),id:'2'.repeat(32),baseRevision:1}); await settings.sync(negotiated);
    }
    assert.equal(settings.ready(),true);
    for (const fail of [()=>({current:defaults,routable:false}),()=>({current:null,routable:true}),
      ()=>{throw Error('unavailable')},undefined]) {
      service.getSessionModels=fail;
      assert.equal((await run()).op,'failed');
    }
    service.getSessionModels=read;
    assert.equal((await run()).op,'finish');
  }
  assert.equal(service.events.filter(([kind])=>kind==='ask').length,2);
});

test('waiting polls initialize the Harness and recover after an opaque settings failure',async t=>{
  const {state,service,start,call,wire}=await paired(t);
  const stop=new AbortController();
  let checks=0;
  const runner={async check(){
    if (++checks>3) stop.abort();
    call.offline=checks===1;
    runner.harness=service;
    return true;
  }};
  const settings=await start('host',()=>runner.harness);
  assert.equal(settings.ready(),false);
  await pollReceiver({state,output:state,root:state},stop.signal,
    {mode:'host',runner,call,settings,onReady:()=>stop.abort()});
  assert.equal(checks,3);
  assert.deepEqual(wire.filter(d=>d.op==='poll').map(d=>d.text.split('/').at(-1)),['waiting','waiting','ready']);
  assert.equal(settings.ready(),true);
  assert.equal(await settings.prepare()('new'),true);
});

test('missing and rolled-back files on the same pairing cannot claim or run after HTTP rejection',async t=>{
  const {room,call,state,settings,service,wire,failures,snapshot,start,select}=await paired(t);
  const mac={call,state,settings,root:state,output:state,ask:()=>assert.fail('unexpected prompt')};
  await once(mac);
  select(choice); await once(mac);
  const path=join(state,'mac-settings-'+call.binding+'.local.json');
  const first=await readFile(path);
  select(defaults); await once(mac);
  const latest=await readFile(path);
  assert.equal(snapshot().deviceRevision,2);
  room.create({target:'mac',goal:'blocked',id:'blocked'});
  for (const stale of [null,first]) {
    if (stale) await writeFile(path,stale,{mode:0o600});
    else await rm(path);
    const reboot=await start();
    assert.equal(reboot.ready(),false);
    const stop=new AbortController(), rejected=failures.length;
    const work=once({...mac,settings:reboot,signal:stop.signal});
    await until(()=>failures.length>rejected);
    stop.abort(); // Skip only the receiver's post-refusal delay.
    await assert.rejects(work,{name:'AbortError'});
    assert.equal(reboot.ready(),false);
    assert.equal(await reboot.prepare()('blocked'),false);
    assert.equal(snapshot().deviceRevision,2);
  }
  assert.deepEqual(failures,[0,1]);
  assert.equal(wire.some(d=>d.op==='claim'),false);
  assert.deepEqual(service.events,[]);
  await writeFile(path,latest);
  const restored=await start();
  await restored.sync(negotiated);
  assert.equal(await restored.prepare()('restored'),true);
  assert.deepEqual(service.events[0],['select','restored',defaults]);
});

test('a catalog timeout defers a pending switch and retries without losing the verified override',async t=>{
  const {state,settings,call,service,select,snapshot,start}=await paired(t);
  const mac={state,settings,call};
  await once(mac);
  select(choice); await once(mac);
  const next={...choice,reasoningEffort:'low'};
  select(next);
  const reboot=await start();
  const list=service.listModels;
  service.listModels=async()=>{throw new DOMException('timeout','TimeoutError')};
  await reboot.sync(negotiated);
  assert.equal(snapshot().change.state,'deferred');
  assert.deepEqual(snapshot().values.selection,choice);
  assert.equal(await reboot.prepare()('before'),true);
  service.listModels=list;
  await reboot.sync(negotiated);
  assert.equal(snapshot().change.state,'applied');
  assert.equal(snapshot().deviceRevision,2);
  assert.equal(await reboot.prepare()('after'),true);
  assert.deepEqual(service.events.filter(([op])=>op==='select'),
    [['select','before',choice],['select','after',next]]);
  const captured=reboot.prepare();
  call.offline=true;
  await reboot.sync(negotiated);
  assert.equal(reboot.ready(),false);
  assert.equal(await reboot.prepare()('blocked'),false);
  assert.equal(await captured('captured'),true);
  call.offline=false;
  await reboot.sync(negotiated);
  assert.equal(reboot.ready(),true);
});

test('a late settings acknowledgement cannot undo a negotiation failure',async t=>{
  const {settings}=await fixture(t);
  await settings.sync(negotiated);
  const pending=settings.sync(negotiated);
  settings.sync({...negotiated,settingsVersion:0});
  await pending;
  assert.equal(settings.ready(),false);
  await settings.sync(negotiated);
  assert.equal(settings.ready(),true);
});

test('a headless task with no override runs without a Desktop model callback',async t=>{
  const {room,state,call,start,wire}=await paired(t);
  const settings=await start('headless',()=>undefined);
  const opts={mode:'headless',state,settings,call,output:state,root:state};
  await once(opts);
  const {id}=room.create({id:'headless',target:'mac',goal:'test'});
  await once({...opts,async ask(job,out,signal,update,prepare){
    assert.equal(prepare,undefined);
    assert.equal(job.id,id);
    return {op:'finish',text:'ok'};
  }});
  assert.equal(wire.filter(d=>d.op==='finish' && d.id===id).length,1);
});

test('headless can use its own default but cannot ignore a paired override',async t=>{
  const {state,settings,call,start,select}=await paired(t);
  const standalone=async()=>{
    const settings=await start('headless',()=>undefined);
    await once({mode:'headless',state,settings,call});
    return settings.ready();
  };
  assert.equal(await standalone(),true);
  await once({state,settings,call});
  select(choice); await once({state,settings,call});
  assert.equal(await standalone(),false);
});

test('a local settings repair cannot be overwritten by a pending remote update',async t=>{
  const {settings,set,state,reports}=await fixture(t);
  set(change());await settings.sync(negotiated);
  const path=join(state,(await readdir(state))[0]);
  const restored=JSON.parse(await readFile(path));
  restored.values.selection=defaults;
  await writeFile(path,JSON.stringify(restored));
  set({...change(null),id:'e'.repeat(32),baseRevision:1});
  await settings.sync(negotiated);
  assert.equal(settings.ready(),false);
  assert.equal(reports.at(-1).ack.state,'rejected');
  assert.deepEqual(JSON.parse(await readFile(path)),restored);
});

async function until(fn) {
  for (let i=0;i<200;i++) { if (fn()) return; await delay(10); }
  assert.fail('timed out');
}
test('slow progress preserves approval order, retries after reconnect and cannot stall heartbeats or completion',async t=>{
  const state=await directory(t);
  const start=Promise.withResolvers(), resume=Promise.withResolvers(), finish=Promise.withResolvers();
  let heartbeats=0, attempts=0;
  const progress=[];
  const call=async data=>{
    if (data.op==='poll') return {protocol:3,job:{...job(),step:0}};
    if (data.op==='status') { heartbeats++; return {protocol:3,active:true}; }
    if (data.op==='progress') {
      if (data.text==='已启动本机任务') await start.promise;
      if (data.text==='等待 Mac 工具审批' && !attempts++) throw Error('lost notice');
      progress.push(data.text);
      if (data.text==='审批已结束，任务执行中') await finish.promise;
      return {protocol:3,state:'running'};
    }
    return {protocol:3,state:data.op==='claim'?'running':'done'};
  };
  const work=once({state,call,output:state,heartbeatMs:15,ask:async(j,out,signal,update)=>{
    update('approval');await resume.promise;
    update('resumed');return {op:'finish',text:'ok'};
  }});
  await until(()=>heartbeats>=2);
  assert.equal(attempts,0);
  start.resolve();
  await until(()=>progress.includes('等待 Mac 工具审批'));
  assert.deepEqual(progress,['已启动本机任务','等待 Mac 工具审批']);
  assert.equal(attempts,2);
  resume.resolve();
  assert.equal(await work,true);
  assert.equal(progress.at(-1),'审批已结束，任务执行中');
  finish.resolve();
});

test('abort removes a passive approval observer without waiting for a DSH error',async()=>{
  const cancel=new AbortController(), started=Promise.withResolvers();
  let disposed=0;
  const scope={on(){return ()=>disposed++;}};
  const service=harness();
  service.ask=async(id,prompt,{signal})=>{started.resolve();await delay(3000,null,{signal});};
  const work=dsh(service,'/tmp',cancel.signal,()=>{},{scope})(job());
  await started.promise;
  cancel.abort();
  assert.equal(disposed,1);
  await assert.rejects(work);
  assert.equal(disposed,1);
});

test('signed changes during a local approval reach only the next session. No approval data is relayed',async t=>{
  const {state,room,call,wire,service,settings,snapshot}=await paired(t);
  const release=Promise.withResolvers();
  let listener,disposed=0;
  const scope={on(type,cb){
    assert.equal(type,'session/event');listener=cb;
    return ()=>{listener=null;disposed++;};
  }};
  const notify=(id,type,approval)=>listener({id},{type,data:{id:approval,tool:'private-tool'}});
  service.ask=async(id,prompt,options)=>{
    assert.ok(!options.onInteraction);
    if (id==='session-1') {
      notify('other','approval/asked','private-other');
      notify(id,'approval/asked','private-a');
      notify(id,'approval/asked','private-b');
      notify(id,'approval/decided','private-a');
      options.onUpdate('private-detail');
      await release.promise;
    }
    return '{"op":"finish","text":"ok"}';
  };
  const mac={settings,call,root:state,state,output:state,heartbeatMs:20,
    ask:(j,out,signal,update,prepare)=>dsh(service,state,signal,update,{scope,prepare})(j,out)};
  await once(mac);
  assert.deepEqual(snapshot().supported,['selection']);
  const first=room.create({target:'mac',goal:'first',id:'first'});
  const work=once(mac);
  const progress=()=>room.state().jobs.find(j=>j.id===first.id).progress;
  await until(()=>progress()==='等待 Mac 工具审批');
  room.owner({op:'configureMac',id:'a'.repeat(32),step:0,check:true,value:{selection:choice}});
  await until(()=>snapshot().change?.state==='applied');
  assert.equal(progress(),'等待 Mac 工具审批');
  assert.deepEqual(snapshot().current,defaults);
  assert.equal(snapshot().currentRevision,0);
  assert.deepEqual(service.events,[['open','session-1'],['read','session-1']]);
  notify('session-1','approval/decided','private-b');
  await until(()=>progress()==='审批已结束，任务执行中');
  release.resolve();await work;
  assert.equal(disposed,1);
  room.create({target:'mac',goal:'second',id:'second'});
  await once(mac);
  await once(mac);
  assert.equal(disposed,2);
  assert.equal(listener,null);
  assert.deepEqual(service.events.slice(2),[['open','session-2'],['select','session-2',choice],['read','session-2']]);
  assert.deepEqual(snapshot().current,choice);
  assert.equal(snapshot().currentRevision,1);
  assert.doesNotMatch(JSON.stringify(wire),/private-|session-/);
});
