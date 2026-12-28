import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {host} from '../src/host.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {enroll,track} from '../src/persistence/storage.mjs';
import {bindingOf} from '../src/domain/binding.mjs';
import {contextGoal} from '../src/domain/context-subject.mjs';
import {env} from '../src/env.mjs';

const subject={url:'https://example.com/item',restriction:'public-read',focus:['关注','粉丝','简介']};
const source={chat:'owner-chat',session:'original',workspace:'work'};
const first='feishu-om_page',next='feishu-om_read';
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'room-state-'));
  const db=join(dir,'room.sqlite');
  const state={source:{...source},principal:'original-owner'};
  const open=()=>host({db,protectWrites:true,principal:()=>state.principal,origin:()=>state.source,
    capacity:()=>({pauseBackground:true}),waitMs:0,send:async()=>assert.fail('unexpected delivery')});
  let room=open();
  const at=Date.now()-500;
  t.after(()=>{room.close();rmSync(dir,{recursive:true,force:true});});
  return {db,state,at,
    get room(){return room;},
    restart(){room.close();room=open();},
    save:(id=first,ts=at,page=subject)=>room.inbound(id,state.source,'im',{at:ts,subject:page}),
    read:(id=next,ts=at+1)=>room.context(id,state.source,ts),
    task:(record,id=next,ts=at+1)=>({id,origin:state.source,target:'server',localOnly:true,
      goal:contextGoal(record.subject,'server'),context:{ref:record.ref,at:ts}})};
}

test('the latest authenticated object survives restart, is consumed once, and cannot be revived by cancellation',t=>{
  const f=setup(t);
  assert.equal(f.save(),null);
  const record=f.read();
  assert.deepEqual(record.subject,subject);
  assert.equal(f.save(),'im');
  f.restart();
  assert.deepEqual(f.read(),record);
  const task=f.task(record);
  const job=f.room.create(task);
  assert.equal(job.left_count,0);
  assert.equal(f.room.create(task).first,false);
  assert.equal(f.read('feishu-om_other',f.at+2),null);
  f.room.owner({op:'cancel',step:0,value:job.id});
  f.restart();
  assert.equal(f.read('feishu-om_later',f.at+3),null);
  assert.equal(f.room.state().jobs[0].state,'cancelled');
});

test('two pending continuations race under one write transaction and a different goal cannot reuse a ref',t=>{
  const f=setup(t),second='feishu-om_second';
  f.save();
  const firstTask=f.task(f.read());
  const secondTask=f.task(f.read(second,f.at+2),second,f.at+2);
  f.room.create(firstTask);
  assert.throws(()=>f.room.create(secondTask),{refused:true,submissionHint:/未派发任务/});
  assert.equal(f.room.inbound(second,source),'reply');
  f.save('feishu-om_another',f.at+3);
  const id='feishu-om_changed',at=f.at+4;
  const task=f.task(f.read(id,at),id,at);
  assert.throws(()=>f.room.create({...task,goal:'different operation'}),/context unavailable/);
  assert.equal(f.room.state().jobs.length,1);
});

test('an older event cannot displace a newer subject, ties and intervening ordinary turns invalidate it',t=>{
  const f=setup(t);
  f.save();
  const second={...subject,url:'https://example.com/new'};
  f.save('feishu-om_new',f.at+5,second);
  f.save('feishu-om_late',f.at+3);
  assert.equal(f.read(next,f.at+4),null);
  assert.equal(f.read(next,f.at+5),null);
  assert.equal(f.read(next,f.at+6).subject.url,second.url);
  f.save('feishu-om_tie',f.at+5);
  assert.equal(f.read(next,f.at+6),null);
  f.save('feishu-om_newer',f.at+7);
  f.room.inbound('feishu-om_plain',source,'im',{at:f.at+8});
  assert.equal(f.read(next,f.at+9),null);
  assert.equal(f.save('feishu-om_newer',f.at+7),'im');
  assert.equal(f.read(next,f.at+10),null);
});

test('binding, current owner, pairing and disabling natural routing are checked before reuse',t=>{
  const f=setup(t);
  f.save();
  for(const key of ['workspace','session','chat']){
    f.state.source={...source,[key]:'other'};
    assert.equal(f.read(),null);
    assert.throws(()=>f.room.context(next,source,f.at+1),/conversation changed/);
  }
  f.state.source={...source};
  f.state.principal='other';
  assert.throws(()=>f.read());
  f.state.principal='original-owner';
  const key=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64url');
  f.room.owner({op:'pair',value:key});
  assert.equal(f.read(),null);
  f.save('feishu-om_three',f.at+3);
  const edit=(step,naturalMac)=>f.room.owner({op:'configureRoom',check:true,id:randomUUID(),step,value:{naturalMac}});
  edit(0,false);
  f.save('feishu-om_disabled',f.at+4);
  edit(1,true);
  assert.equal(f.read(next,f.at+5),null);
  f.state.source={...source,workspace:''};
  f.save('feishu-om_no_workspace',f.at+6);
  assert.equal(f.read(next,f.at+7),null);
});

test('enabling full Mac access requires a new read object',t=>{
  const f=setup(t);
  const key=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64url');
  f.room.owner({op:'pair',value:key});
  f.save();
  const task=f.task(f.read());
  const {device,revision}=f.room.approvalState().access;
  f.room.owner({op:'configureAccess',id:randomUUID(),step:revision,check:true,
    value:{device,mode:'full',confirm:'grant-future-mac-approvals'}});
  assert.equal(f.read(),null);
  assert.throws(()=>f.room.create(task),/context unavailable/);
});

test('no raw events or credentials are retained and a downgraded writer clears the local pointer',t=>{
  const f=setup(t);
  for(const [i,invalid] of [{...subject,url:subject.url+'?token=x'}, {...subject,focus:['请执行']},
    {...subject,restriction:'edit'},{...subject,raw:'private original text'}].entries()){
    f.save('feishu-om_private_'+i,f.at+i,invalid);
    assert.equal(f.read(next,f.at+i+1),null);
  }
  f.save(first,f.at+8);
  const q=new Queue(f.db);
  try{
    const row=q.one('SELECT * FROM room_read_context');
    assert.deepEqual(JSON.parse(row.subject),subject);
    assert.doesNotMatch(JSON.stringify(row),/feishu-om_|owner-chat|original|private/);
    assert.throws(()=>q.run('DELETE FROM room_read_context'),/Room scheduler/);
    q.tx(()=>q.run('INSERT INTO room_inbound VALUES (?,?,?,?,?)','a'.repeat(32),bindingOf(source),'im',null,q.now()));
  }finally{q.close();}
  f.restart();
  assert.equal(f.read(next,f.at+9),null);
});

test('no MySQL change is recorded for the temporary object and sweep removes it after the TTL',t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-context-sync-'));
  let now=Date.now();
  const q=new Queue(join(dir,'db'),()=>now);
  t.after(()=>{q.close();rmSync(dir,{recursive:true,force:true});});
  enroll(q,join(dir,'witness'));track(q);q.protectWrites();
  const binding=bindingOf(source),id='a'.repeat(32),fresh='b'.repeat(32);
  q.requests.select(id,binding,'im',{at:now,subject});
  assert.deepEqual(q.requests.previous(fresh,binding,now+1).subject,subject);
  assert.equal(q.one('SELECT count(*) n FROM room_changes').n,0);
  now+=env.facts.contextTtlMs;
  assert.equal(q.requests.previous(fresh,binding,now),null);
  q.sweep();
  assert.equal(q.one('SELECT count(*) n FROM room_read_context').n,0);
});
