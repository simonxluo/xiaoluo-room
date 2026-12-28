import test from 'node:test'
import assert from 'node:assert/strict'
import {meeting} from '../index.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {host} from '../../src/host.mjs'
import {envelope} from '../../src/auth.mjs'
import {generateKeyPairSync} from 'node:crypto'
test('60 per rolling hour, exactly one signed owner alert, survives restart',async t=>{
 const root=mkdtempSync(join(tmpdir(),'xl-rate-')), sent=[],messages=[]
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 const h=host({root,db:join(root,'db'),principal:()=> 'test',send:async m=>{messages.push(m);return 'receipt'},waitMs:0})
 t.after(()=>h.close())
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');h.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')})
 const call=data=>h.device(envelope(privateKey,data))
 let now=Date.now();const alert=at=>notify(at,call)
 const make=()=>meeting({status:()=>({state:'online',role:'mac',protocol:'room/1',generation:'one',cursor:0,messages:[]}),send:async text=>{sent.push(text);return {ok:true}}},()=>now,join(root,'rate.json'),alert)
 let m=make();const send=text=>m.execute({action:'send',text})
 for(let i=0;i<60;i++) assert.ok((await send('test'+i)).ok)
 m=make();m.setWaking(true);assert.equal((await send('61')).reason,'hourlyLimit');assert.equal(m.reserveWake(),undefined)
 await new Promise(setImmediate);assert.equal(messages.length,1);assert.equal(sent.length,60);assert.equal(m.status().notification,'sent')
 assert.equal((await call({op:'room_limit',at:now})).notified,false)
 await assert.rejects(call({op:'room_limit',at:now,text:'untrusted'}));assert.equal(messages.length,1)
 m=make();m.allow(true);now+=299999;assert.equal((await send('too early')).reason,'paused');now++;assert.equal(m.status().pausedUntil,0);assert.equal(m.status().turns,0)
 now+=3300000;assert.ok((await send('new')).ok);m.allow(false);assert.equal(make().status().manual,true)
})

import {subscribe,notify} from '../rate.js'
import {randomUUID} from 'node:crypto'
import {once} from '../../src/mac.mjs'
test('live owner settings reach the correct role, signed acknowledgement and local pause survive',async t=>{
  let now=Date.now()
  const link={status:()=>({state:'online',role:'mac',protocol:'room/1',generation:'one',cursor:0,messages:[]}),send:async()=>({ok:true})}
  const server=meeting({...link,status:()=>({...link.status(),role:'server'})},()=>now),mac=meeting(link,()=>now)
  for (const [role,room] of [['server',server],['mac',mac]])t.after(subscribe(role,room))
  const h=host({db:':memory:',principal:()=> 'test',send:async()=>true,waitMs:0})
  t.after(()=>h.close())
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  h.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')})
  const call=data=>h.device(envelope(privateKey,data))
  const edit=(value,step=0)=>h.owner({op:'configureRoom',step,value,id:randomUUID(),check:true})
  const send=text=>server.execute({action:'send',text})
  assert.ok((await send('a')).ok)
  mac.allow(false)
  edit({hourlyLimit:1,pauseMinutes:12,mentions:false})
  assert.ok(h.preferences().meetingServer);assert.ok(!h.preferences().meetingMac)
  assert.equal(mac.status().policy.hourlyLimit,60)
  assert.equal((await send('b')).pausedUntil,now+720000)
  await once({call});await new Promise(setImmediate)
  assert.equal(mac.status().policy.hourlyLimit,1);assert.ok(h.preferences().meetingMac)
  assert.equal(mac.status().manual,true)
  edit({hourlyLimit:4},1)
  assert.equal(server.status().pausedUntil,now+720000);assert.ok(!h.preferences().meetingMac)
  now+=720000
  assert.equal(server.status().turns,3)
  edit({assistantReplies:false},2)
  assert.equal((await send('c')).reason,'disabled')
  assert.ok((await server.send('human')).ok)
  assert.equal(mac.configure({...mac.status().policy,hourlyLimit:100000}),false)
})

test('a local rate notice never claims a Feishu attempt',async()=>{
  const link={status:()=>({state:'online',role:'mac',protocol:'room/1',generation:'one',cursor:0,messages:[]}),send:async()=>({ok:true})}
  for(const [alert,expected] of [
    [undefined,'local'],[async()=>false,'unconfirmed'],[async()=>true,'sent'],
    [async()=>'suppressed','suppressed'],[async()=>{throw Error('setup')},'alertUnavailable']
  ]){
    const room=meeting(link,Date.now,undefined,alert)
    room.configure({...room.status().policy,hourlyLimit:1})
    assert.ok((await room.execute({action:'send',text:'first'})).ok)
    assert.equal((await room.execute({action:'send',text:'second'})).reason,'hourlyLimit')
    if(!alert)assert.equal(room.status().notification,'local')
    await new Promise(setImmediate)
    assert.equal(room.status().notification,expected)
    assert.equal((await room.execute({action:'send',text:'third'})).reason,'paused')
  }
})
