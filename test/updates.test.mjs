import {env} from '../src/env.mjs'
import {approvalHub} from '../src/server/approval-hub.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Queue} from '../src/persistence/queue.mjs'
import {updates} from '../src/server/updates.mjs'
import {official,newer} from '../src/update-release.mjs'
import {agentPlist,cycle} from '../installer/manager.mjs'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {host} from '../src/host.mjs'
import {envelope} from '../src/auth.mjs'
import {generateKeyPairSync} from 'node:crypto'
const from='2.10.2',version='2.11.0'
const release={version,sha256:'b'.repeat(64),commit:'a'.repeat(40),size:20,signature:'Z'.repeat(86)}
const check={op:'desktopUpdate',action:'check',installed:from,version}
function setup(t){
  let now=1000
  const q=new Queue(':memory:',()=>now)
  const a=approvalHub(q,{ready:()=>true});t.after(()=>{a.close();q.close()})
  q.set('mac','paired')
  const w={mode:'host',version:from,executorReady:true}
  const u=updates(q,{current:()=>{assert.equal(q.db.isTransaction,false);return release},bundle:()=>''},()=>w)
  const req={op:'installUpdate',device:u.info().device,check:true,from,version,sha256:release.sha256,previous:null}
  const send=(action,extra={})=>u.exchange({op:'desktopUpdate',action,id:u.info().request?.id,...extra})
  return {q,u,req,w,send,tick:ms=>{now+=ms}}
}
test('update approval is device and release bound, one-shot and separate from jobs',t=>{
  const {q,u,req,w,send}=setup(t)
  assert.throws(()=>u.request(req))
  assert.deepEqual(u.exchange(check),{idle:true})
  for(const patch of [{check:false},{device:'other'},{sha256:'f'.repeat(64)},{from:version},{version:from}])
    assert.throws(()=>u.request({...req,...patch}))
  u.request(req)
  assert.throws(()=>u.request(req))
  const {id}=u.exchange(check)
  assert.ok(id)
  assert.throws(()=>send('claim',{sha256:'bad'}))
  assert.deepEqual(send('claim',{sha256:release.sha256}),{accepted:id})
  assert.ok(u.locked())
  assert.throws(()=>send('claim',{sha256:release.sha256}))
  assert.throws(()=>u.request({...req,op:'cancelUpdate',request:id}))
  send('result',{result:'verified'})
  assert.equal(u.info().request.state,'checking')
  w.version=version;w.executorReady=false;u.observe(w)
  assert.equal(u.info().request.state,'checking')
  w.executorReady=true;u.observe(w)
  assert.equal(u.info().request.state,'verified')
  assert.equal(u.info().canUpdate,false)
  assert.equal(u.locked(),false)
  assert.equal(q.one('select count(*) n from jobs').n,0)
})
test('cancel and expiry invalidate stale delivery, waiting for existing work does not lock',t=>{
  const {q,u,req,tick}=setup(t)
  u.exchange(check);u.request(req)
  const j=q.create({id:'b'.repeat(32),target:'mac',goal:'连接检查',diagnostic:true,minutes:10,handoffs:0})
  assert.equal(j.state,'queued')
  assert.deepEqual(u.exchange(check),{idle:true})
  assert.equal(u.locked(),false)
  const request=u.info().request.id
  u.request({...req,op:'cancelUpdate',request})
  assert.throws(()=>u.request(req))
  u.request({...req,previous:request})
  tick(1800001)
  assert.equal(u.info().request.state,'expired')
  assert.equal(u.info().manager,null)
  u.clear()
  assert.equal(u.info().request,null)
})
test('lost result never replays installation, late rollback report can reconcile',t=>{
  const {u,req,tick,send}=setup(t)
  u.exchange(check);u.request(req)
  send('claim',{sha256:release.sha256})
  tick(600001)
  assert.equal(u.locked(),false)
  assert.deepEqual(u.exchange(check),{idle:true})
  assert.equal(u.info().request.state,'unknown')
  assert.equal(u.info().canUpdate,false)
  send('result',{result:'restored'})
  assert.equal(u.info().request.state,'restored')
})
test('manager refuses unsigned releases, version regressions and arbitrary instructions',async t=>{
  assert.equal(newer('2.11.0','2.9.1'),true)
  for(const v of ['1.0.0','2.10.2','2.12.0/','03.1.1',null])assert.equal(newer(v,from),false)
  assert.throws(()=>official(release))
  assert.throws(()=>official({...release,command:'false'}))
  const dir=mkdtempSync(join(tmpdir(),'manager-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const calls=[]
  await cycle({state:dir,inspectLocal:()=>({installed:from}),call:async d=>{
    calls.push(d.action)
    if(d.action==='check')return {release,id:randomUUID()}
    assert.equal(d.result,'failed');return {closed:true}
  }})
  assert.deepEqual(calls,['check','result'])
  const plist=agentPlist('/usr/local/node','/a & b/manager.mjs')
  assert.match(plist,/a &amp; b/)
  assert.doesNotMatch(plist,/KeepAlive|\/bin\/sh/)
})
test('device channel is signed, cannot approve via chat, no false online from manager',async t=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const room=host({db:':memory:',principal:()=>'test',waitMs:0,releaseRoot:'/invalid'})
  t.after(()=>room.close())
  room.owner({op:'pair',value:publicKey.export({format:'der',type:'spki'}).toString('base64url')})
  await assert.rejects(room.device(JSON.stringify(check)))
  assert.deepEqual(await room.device(envelope(privateKey,check)),{idle:true})
  assert.equal(room.preferences().online,false)
  assert.equal(room.preferences().versions.manager,version)
  assert.throws(()=>room.owner({op:'installUpdate',check:true}))
  assert.equal(room.preferences().versions.canUpdate,false)
})

test('a late signed install result gets a fresh readiness window and survives a delayed poll',t=>{
  const {u,req,w,tick,send}=setup(t)
  u.exchange(check);u.request(req)
  send('claim',{sha256:release.sha256})
  tick(env.timing.installMs+1)
  const ready={...w,version}
  u.observe(ready)
  assert.equal(u.info().request.state,'unknown')
  send('result',{result:'verified'})
  assert.equal(u.info().request.state,'checking')
  tick(env.timing.managerFreshMs+1)
  assert.equal(u.info().request.state,'unknown')
  for(const wrong of [w,{...ready,mode:'local'},{...ready,executorReady:false}])u.observe(wrong)
  assert.equal(u.info().request.state,'unknown')
  u.observe(ready)
  assert.equal(u.info().request.state,'verified')
  assert.equal(u.locked(),false)
})
