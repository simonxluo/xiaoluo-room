import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {transport} from '../src/mac.mjs';
import {limiter,notify,subscribe} from '../plugin/rate.js';
import {authenticate} from '../src/auth.mjs';
import {protocol,receiverFeatures} from '../src/features.mjs';
import {preferences} from '../src/server/preferences.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {meetingKeys,meetingDefaults,meetingPolicy,schema,validMeetingPolicy} from '../src/room-config.mjs';

test('the original v1 meeting tag and field order survive unrelated owner edits',t=>{
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const prefs=preferences(q);
  const server=limiter(Date.now),mac=limiter(Date.now);
  t.after(subscribe('server',server));
  t.after(subscribe('mac',mac));
  const before=prefs.meeting();
  assert.equal(before.tag,'478fe2e68048a66bfa725a77');
  assert.deepEqual(before.policy,meetingDefaults);
  const edit=(step,value)=>prefs.commit({op:'configureRoom',check:true,id:randomUUID(),step,value});
  edit(0,{approvalMinutes:45});
  assert.deepEqual(prefs.meeting(),before);
  edit(1,{mentions:false,hourlyLimit:7});
  assert.deepEqual(server.policy(),{...before.policy,mentions:false,hourlyLimit:7});
  assert.deepEqual(mac.policy(),before.policy);
  assert.equal(prefs.acknowledge(before.tag).ok,false);
  assert.equal(prefs.state().meetingMac,false);
  assert.deepEqual(meetingPolicy(Object.fromEntries(Object.entries(prefs.values()).reverse())),server.policy());
});

test('a policy is the exact owner-editable meeting subset with the same bounds at both ends',()=>{
  const rate=limiter(Date.now);
  for(const key of meetingKeys){
    const {min,max,value}=schema[key];
    const flag=typeof value==='boolean';
    for(const v of flag?[true,false]:[min,max])
      assert.equal(rate.configure({...meetingDefaults,[key]:v}),true);
    const previous=rate.policy();
    for(const v of flag?[1,'true',null]:[min-1,max+1,1.5,String(min),true])
      assert.equal(rate.configure({...meetingDefaults,[key]:v}),false);
    assert.equal(rate.policy(),previous);
  }
  const {assistantReplies,...rest}=meetingDefaults;
  const inherited=Object.assign(Object.create({assistantReplies}),rest,{approvalMinutes:60});
  for(const policy of [null,[],rest,inherited,{...meetingDefaults,wakeSession:'other'},
    {...meetingDefaults,approvalMode:'tiered'},{...meetingDefaults,role:'server'}])
    assert.equal(validMeetingPolicy(policy),false);
});

test('only eligible protocol 3 Hosts support relay and it grants no approval by itself',()=>{
  const caps=(version,mode='host',wire=protocol)=>receiverFeatures({version,mode,protocol:wire});
  for(const version of ['2.17.1','2.17.20','2.18.0','2.100.0']){
    assert.equal(caps(version).relay,true);
    assert.equal(caps(version).tiered,false);
    for(const mode of ['local','headless','unknown'])assert.equal(caps(version,mode).relay,false);
    assert.equal(caps(version,'host',2).relay,false);
  }
  for(const version of ['0.4.1','2.15.99','2.16','3.16.0',null])assert.equal(caps(version).relay,false);
  for(const v of ['2.16.99','2.17.0','2.15.99','2.3.0','2.4.0'])assert.equal(caps(v).known,false);
});

test('a limit notice uses the shared authenticated envelope and excludes meeting content',async t=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.set('mac',publicKey.export({type:'spki',format:'der'}).toString('base64url'));
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({url,options});
    return Response.json({notified:true});
  });
  const at=Date.now(),endpoint='https://example.invalid/console/';
  const call=transport(endpoint,privateKey);
  assert.equal(await notify(at,call),true);
  const {url,options}=requests[0];
  assert.equal(url.href,endpoint+'device');
  assert.equal(options.redirect,'error');
  assert.deepEqual(authenticate(q,options.body),{op:'room_limit',at});
  assert.throws(()=>authenticate(q,options.body));
  await assert.rejects(notify(at,async()=>{throw Error('receiver unavailable')}),/receiver unavailable/);
  assert.equal(requests.length,1);
});
