import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {chmodSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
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
  t.after(subscribe('server-lead',server));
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

test('only 2.16+ protocol 3 Hosts support relay and it grants no approval by itself',()=>{
  const caps=(version,mode='host',wire=protocol)=>receiverFeatures({version,mode,protocol:wire});
  for(const version of ['2.16.0','2.100.0']){
    assert.equal(caps(version).relay,true);
    assert.equal(caps(version).tiered,false);
    for(const mode of ['local','headless','unknown'])assert.equal(caps(version,mode).relay,false);
    assert.equal(caps(version,'host',2).relay,false);
  }
  for(const version of ['0.4.1','2.15.99','2.16','3.16.0',null])assert.equal(caps(version).relay,false);
  assert.equal(caps('2.3.0').fixedMinutes,5);
  assert.equal(caps('2.3.1').fixedMinutes,15);
  assert.equal(caps('2.3.1').meeting,false);
  assert.equal(caps('2.4.0').meeting,true);
  assert.equal(caps('2.7.9').legacyApprovalLimit,true);
  assert.equal(caps('2.8.0').legacyApprovalLimit,false);
});

test('a limit notice uses the shared authenticated envelope and excludes meeting content',async t=>{
  const root=mkdtempSync(join(tmpdir(),'meeting216-'));
  const home=process.env.HOME;
  t.after(()=>{
    if(home===undefined)delete process.env.HOME;
    else process.env.HOME=home;
    rmSync(root,{recursive:true,force:true});
  });
  process.env.HOME=root;
  assert.equal(homedir(),root);
  const dir=join(root,'Library','Application Support','XiaoluoRoom');
  const key=join(dir,'device.pem');
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(key,privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.set('mac',publicKey.export({type:'spki',format:'der'}).toString('base64url'));
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({url,options});
    return Response.json({notified:true});
  });
  const at=Date.now(),endpoint='https://example.invalid/console/';
  assert.equal(await notify(at,endpoint),true);
  const {url,options}=requests[0];
  assert.equal(url.href,endpoint+'device');
  assert.equal(options.redirect,'error');
  assert.deepEqual(authenticate(q,options.body),{op:'room_limit',at});
  assert.throws(()=>authenticate(q,options.body));
  chmodSync(key,0o644);
  await assert.rejects(notify(at,endpoint),/unsafe device key/);
  assert.equal(requests.length,1);
});
