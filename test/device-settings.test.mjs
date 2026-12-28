import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { envelope } from '../src/auth.mjs';
import { host } from '../src/host.mjs';
import { Queue } from '../src/persistence/queue.mjs';
import { deviceSettings } from '../src/server/device-settings.mjs';
import { capabilities, hello, protocol, settingsVersion, validateMacSettings, validateSelection, workerVersion } from '../src/protocol.mjs';

const a = {provider:'demo',model:'family/fast',reasoningEffort:'low'};
const b = {provider:'demo',model:'other'};
const models = [{provider:a.provider,model:a.model,efforts:['low','high']},{...b,efforts:[]}];
const snapshot = (extra={}) => ({
  version:settingsVersion,deviceRevision:0,values:{selection:null},supported:['selection'],models,current:null,...extra
});
const report = extra => ({protocol,op:'settings',settings:snapshot(extra)});
const proposal = (extra={}) => ({
  id:randomUUID(),op:'configureMac',check:true,step:0,value:{selection:a},...extra
});
const reply = (id,state='applied') => ({id,state});
const saved = id => ({deviceRevision:1,values:{selection:a},ack:reply(id)});
const poll = (mode='host',ready=true) => ({op:'poll',text:hello(mode,ready)});
function setup(t,waitMs=0) {
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const paired = publicKey.export({format:'der',type:'spki'}).toString('base64url');
  let sideEffects = 0;
  const room = host({db:':memory:',waitMs,principal:()=> 'fixture',capacity:()=>({pauseBackground:false}),
    send:async()=>{sideEffects++;return 'receipt'},server:async()=>{sideEffects++;return {op:'finish',text:'test'}}});
  t.after(()=>room.close());
  room.owner({op:'pair',value:paired});
  const call = data=>room.device(envelope(privateKey,data));
  return {room,privateKey,paired,call,view:()=>room.state().macSettings,effects:()=>sideEffects};
}

test('only bounded identifiers, catalog entries and revisioned session observations are accepted',()=>{
  assert.deepEqual(validateSelection(a),a);
  assert.equal(validateSelection(null),null);
  for (const value of [{...a,command:'demo'},{...a,reasoningEffort:'not valid'},{...a,path:'file'},
    ...['/tmp/demo','../demo','a/../b','https://example.invalid','a:/demo','a:b@host','a@example.invalid',
      'a\nb','sk-'+'a'.repeat(30),'a'.repeat(151)].map(model=>({...a,model}))]) {
    assert.throws(()=>validateSelection(value));
  }
  const valid = snapshot({current:a,currentRevision:0});
  const clean = validateMacSettings(valid);
  assert.deepEqual(clean,valid);
  assert.notEqual(clean.current,valid.current);
  assert.notEqual(clean.models[0].efforts,valid.models[0].efforts);
  for (const bad of [
    {version:settingsVersion+1},{deviceRevision:-1},{deviceRevision:1.1},{credentials:'demo'},
    {supported:['approvalPolicy']},{values:{selection:a,apiKey:'demo'}},
    {current:a},{current:a,currentRevision:1},{currentRevision:0},{ack:reply('invalid')},
    {models:[...models,models[0]]},{models:[{...models[0],url:'https://example.invalid'}]},
    {models:[{...models[0],efforts:['low','low']}]},
    {models:Array.from({length:65},(_,i)=>({provider:'demo',model:'m'+i,efforts:[]}))},
    {models:Array.from({length:50},(_,i)=>({provider:'demo',model:'m'.repeat(140)+i,efforts:[]}))}
  ]) assert.throws(()=>validateMacSettings(snapshot(bad)));
});

test('unsupported polls cannot enable settings or invalidate a current snapshot',async t=>{
  const {room,call,view}=setup(t);
  for (const text of [undefined,'xl2/'+workerVersion+'/host/ready','xl'+protocol+'/2.15.99/host/ready'])
    await assert.rejects(call({op:'poll',text}),/unsupported receiver/);
  await assert.rejects(call(report()));
  assert.equal(view(),null);
  assert.throws(()=>room.owner(proposal()));
  const {meeting,...rest}=await call(poll());
  assert.equal(meeting.policy.hourlyLimit,60);
  assert.deepEqual(rest,{job:null,protocol,settingsVersion,workers:2,approvalCapabilities:1,reportedPolicy:null});
  await call(report());
  assert.equal(view().fresh,true);
  const before=view();
  await assert.rejects(call({op:'poll'}),/unsupported receiver/);
  assert.deepEqual(view(),before);
  await call(poll('local'));
  assert.equal(view().fresh,false);
  assert.throws(()=>room.owner(proposal()));
});

test('settings require the paired signature and cannot outlive a device pairing',async t=>{
  const {room,privateKey,paired,call,view}=setup(t);
  await call(poll());
  const raw=envelope(privateKey,report());
  await assert.rejects(room.device(envelope(generateKeyPairSync('ed25519').privateKey,report())));
  await assert.rejects(call({...report(),text:'unexpected'}));
  await assert.rejects(call({...report(),protocol:2}));
  await assert.rejects(call(report({models:[{...b,efforts:[],secret:'demo'}]})));
  assert.equal(view(),null);
  await room.device(raw);
  await assert.rejects(room.device(raw));
  room.owner(proposal());
  room.owner({op:'unpair'});
  assert.equal(view(),null);
  await assert.rejects(call(report()));
  room.owner({op:'pair',value:paired});
  await call(poll());
  assert.equal((await call(report())).change,null);
});

test('an idle poll wakes for settings, only a matching durable ACK confirms the proposed revision',{timeout:2500},async t=>{
  const {room,call,view,effects}=setup(t,5000);
  await call(poll());
  await call(report());
  const waiting=call(poll());
  for (const bad of [{check:false},{step:99},{value:{selection:a,command:'other'}},{command:'other'},{target:'mac'},
    {value:{selection:null}},{value:{selection:{...a,model:'missing'}}},
    {value:{selection:{...a,reasoningEffort:'max'}}}]) assert.throws(()=>room.owner(proposal(bad)));
  const request=proposal();
  room.owner(request);
  assert.equal((await waiting).settingsVersion,settingsVersion);
  const {id}=view().change;
  assert.equal(view().change.state,'pending');
  assert.equal(view().values.selection,null);
  assert.throws(()=>room.owner(proposal()));
  assert.throws(()=>room.owner({...request,value:{selection:b}}));
  room.owner(request);
  const {change}=await call(report());
  assert.deepEqual(change,{id,baseRevision:0,expires:view().change.expires,patch:request.value});
  assert.deepEqual((await call(report())).change,change);
  await assert.rejects(call(report({ack:reply(id)})));
  await assert.rejects(call(report({deviceRevision:1,values:{selection:b},ack:reply(id)})));
  assert.equal(view().change.state,'pending');
  const withoutAck={deviceRevision:1,values:{selection:a}};
  assert.equal((await call(report(withoutAck))).change,null);
  assert.equal(view().change.state,'pending');
  await call(report(saved(id)));
  assert.equal(view().change.state,'applied');
  assert.equal(view().current,null);
  assert.equal(view().currentRevision,null);
  await call(report({...saved(id),current:a,currentRevision:1}));
  assert.deepEqual(view().current,a);
  assert.equal(view().currentRevision,1);
  await assert.rejects(call(report()));
  await assert.rejects(call(report({deviceRevision:1,values:{selection:b}})));
  assert.throws(()=>room.owner(proposal({value:{selection:b}})));
  room.owner(proposal({step:1,value:{selection:null}}));
  const reset=(await call(report(saved(id)))).change;
  assert.equal(reset.patch.selection,null);
  await call(report({deviceRevision:2,ack:reply(reset.id)}));
  assert.equal(view().change.state,'applied');
  assert.equal(view().values.selection,null);
  assert.deepEqual(room.state().jobs,[]);
  await tick();
  assert.equal(effects(),0);
});

test('a busy or unavailable executor can refresh settings without changing the task',async t=>{
  const {room,call,view,effects}=setup(t);
  const {id}=room.create({id:'fixture',target:'mac',goal:'test'});
  assert.equal((await call(poll('local'))).job.id,id);
  await call({op:'claim',protocol,id,step:0});
  const status=await call({op:'status',text:hello('local',false),id,step:0});
  assert.equal(status.settingsVersion,settingsVersion);
  assert.equal(status.active,true);
  const before=room.state().jobs;
  await call(report());
  room.owner(proposal());
  const change=(await call(report())).change;
  await call(report({ack:reply(change.id,'deferred')}));
  assert.equal(view().change.state,'deferred');
  assert.deepEqual((await call(report())).change,change);
  await call(report({ack:reply(change.id,'rejected')}));
  assert.equal(view().change.state,'rejected');
  assert.deepEqual(room.state().jobs,before);
  await tick();
  assert.equal(effects(),0);
});

test('headless mode cannot advertise editable settings or receive a pending selection',async t=>{
  const {room,call,view}=setup(t);
  await call(poll()); await call(report());
  room.owner(proposal());
  await call(poll('headless'));
  await assert.rejects(call(report()));
  assert.equal((await call(report({models:[],supported:[]}))).change,null);
  assert.equal(view().change.state,'deferred');
  assert.throws(()=>room.owner(proposal()));
  await call(poll());
  assert.equal((await call(report({models:[models[1]]}))).change,null);
  assert.equal(view().change.state,'conflict');
});

test('stale snapshots cannot authorize writes, an expired offer never becomes confirmed by a late ACK',t=>{
  let now=1000;
  const q=new Queue(':memory:',()=>now);
  t.after(()=>q.close());
  q.set('mac','fixture');
  const worker=capabilities(hello('host',true));
  let settings=deviceSettings(q);
  settings.report(report(),worker);
  now+=90001;
  assert.equal(settings.state(worker).fresh,false);
  assert.throws(()=>settings.configure(proposal(),worker));
  settings.report(report(),worker);
  settings.configure(proposal(),worker);
  const {change}=settings.report(report(),worker);
  settings=deviceSettings(q);
  assert.deepEqual(settings.report(report(),worker).change,change);
  now=change.expires;
  assert.equal(settings.state(worker).change.state,'expired');
  assert.equal(settings.report(report(saved(change.id)),worker).change,null);
  assert.equal(settings.state(worker).change.state,'expired');
  assert.equal(settings.state(worker).deviceRevision,1);
  assert.equal(q.recent().length,0);
});
