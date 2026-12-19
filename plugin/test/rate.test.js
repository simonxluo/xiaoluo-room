import test from 'node:test'
import assert from 'node:assert/strict'
import {meeting} from '../index.js'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {host} from '../../src/host.mjs'
import {envelope} from '../../src/auth.mjs'
import {generateKeyPairSync} from 'node:crypto'
test('60 per rolling hour, exactly one signed owner alert, survives restart',async t=>{
 const root=mkdtempSync(join(tmpdir(),'xl-rate-')), sent=[],messages=[]
 const h=host({root,db:join(root,'db'),principal:()=> 'test',send:async m=>{messages.push(m);return 'receipt'},waitMs:0})
 t.after(()=>h.close())
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');h.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')})
 const call=data=>h.device(envelope(privateKey,data))
 let now=Date.now();const alert=async at=>(await call({op:'room_limit',at})).notified
 const make=()=>meeting({status:()=>({state:'online',messages:[]}),send:async text=>{sent.push(text);return {ok:true}}},()=>now,join(root,'rate.json'),alert)
 let m=make();const send=text=>m.execute({action:'send',text})
 for(let i=0;i<60;i++) assert.ok((await send('test'+i)).ok)
 m=make();m.setWaking(true);assert.equal((await send('61')).reason,'hourlyLimit');assert.equal(m.reserveWake(),undefined)
 await new Promise(setImmediate);assert.equal(messages.length,1);assert.equal(sent.length,60);assert.equal(m.status().notification,'sent')
 assert.equal((await call({op:'room_limit',at:now})).notified,false)
 await assert.rejects(call({op:'room_limit',at:now,text:'untrusted'}));assert.equal(messages.length,1)
 m=make();m.allow(true);now+=299999;assert.equal((await send('too early')).reason,'paused');now++;assert.equal(m.status().pausedUntil,0);assert.equal(m.status().turns,0)
 now+=3300000;assert.ok((await send('new')).ok);m.allow(false);assert.equal(make().status().manual,true)
})
