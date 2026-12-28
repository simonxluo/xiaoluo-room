import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {readFileSync,readdirSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {createLink} from '../link.js'
import {message,retryMs} from '../session.js'
import {host} from '../src/host.mjs'
import {transport} from '../src/mac.mjs'
import {meetingTransport,provideMeetingTransport} from '../src/conversation/meeting-transport.mjs'
import {fixture,until} from './fixture.js'

test('real Mac transport signs chat for the paired device, server talks locally, both share one ordered history',async t=>{
  const room=host({db:':memory:',principal:()=> 'owner',send:async()=> 'sent',waitMs:0})
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  await room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')})
  const requests=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.href,'https://example.invalid/room/device')
    assert.equal(options.method,'POST')
    requests.push(options.body)
    return Response.json(await room.device(options.body,options.signal))
  })
  const release=provideMeetingTransport('mac',transport('https://example.invalid/room/',privateKey))
  const link=role=>createLink({role,call:meetingTransport(role)})
  const mac=link('mac'),server=link('server')
  t.after(()=>{mac.stop();server.stop();release();room.close()})
  const heard=[]
  mac.onMessage(m=>heard.push(m.text))
  assert.ok((await server.probe()).ok)
  assert.equal(requests.length,0)
  assert.ok((await mac.probe()).ok)
  assert.equal(requests.length,2)
  await assert.rejects(room.device(requests[0]))
  const rev=server.status().revision
  assert.equal(server.status(rev).messages,undefined)
  const confirmed=[]
  assert.ok((await server.send('from server')).ok)
  assert.ok((await mac.send(' Mac 回复 ',row=>confirmed.push(row.id))).ok)
  await until(()=>server.status().cursor===2&&mac.status().cursor===2)
  assert.deepEqual(server.status(rev).messages.map(m=>[m.id,m.who,m.text]),[[1,'server','from server'],[2,'mac','Mac 回复']])
  assert.deepEqual(mac.status().messages,server.status().messages)
  assert.deepEqual(heard,['from server'])
  assert.deepEqual(confirmed,[2])
  assert.equal(mac.status().protocol,'room/1')
  assert.equal(room.contact(),false,'chat activity cannot make a worker ready')
})

test('one poll per link, cold history is silent, fresh messages wake peers, stop cancels work',async t=>{
  const f=fixture(t)
  for(let i=0;i<105;i++)f.post('mac','old')
  const a=f.open('server'),b=f.open('mac'),seen=[]
  for(const link of [a,b])link.onMessage(m=>seen.push(m.id))
  a.start()
  assert.ok((await Promise.all([a.probe(),a.probe(),b.probe()])).every(v=>v.ok))
  assert.equal(f.waiting.size,2)
  assert.equal(f.requests.length,4)
  assert.deepEqual(f.requests[0],{role:'server',op:'chatPoll',since:0,wait:false})
  assert.equal(a.status().messages.length,100)
  assert.equal(a.status().messages[0].id,6)
  assert.equal(a.status().gap,null)
  f.post('server','@mac fresh')
  f.post('mac','fresh')
  await until(()=>a.status().cursor===107&&b.status().cursor===107)
  assert.deepEqual(seen.toSorted(),[106,107])
  assert.equal(f.waiting.size,2)
  assert.equal((await a.send('你'.repeat(2731))).ok,false)
  assert.equal((await b.send('   ')).ok,false)
  a.stop();b.stop()
  assert.equal(f.waiting.size,0)
  assert.equal((await a.probe()).ok,false)
  assert.equal(a.status().nextRetry,null)
})

test('only complete room/1 messages enter the readable window',()=>{
  const row={who:'mac',text:'消息',nonce:'valid-001',t:1,id:1}
  assert.deepEqual(message(row),row)
  const {nonce,...missing}=row
  assert.equal(message(missing),null)
  for(const invalid of [{nonce:null},{nonce:'short'},{type:'other'},{who:'unknown'},{t:0},
    {text:'x'.repeat(8193)},{text:'in\0valid'},{text:'\ud800'}])
    assert.equal(message({...row,...invalid}),null)
})

test('checkpoints contain no text or nonce, reject a corrupt batch atomically, then reconnect without a wake',async t=>{
  const f=fixture(t)
  const a=f.open('mac')
  await a.probe()
  assert.ok((await a.send('private body')).ok)
  await until(()=>a.status().cursor===1)
  a.stop()
  const state=readdirSync(f.dir)
  assert.equal(state.length,1)
  const file=join(f.dir,state[0]),saved=JSON.parse(readFileSync(file))
  assert.deepEqual(saved,{epoch:f.requests[1].epoch,cursor:1})
  assert.equal(statSync(file).mode&0o077,0)
  f.post('server','@mac while offline')
  const call=f.call('mac')
  let corrupt=true
  const b=f.open('mac',async(data,signal)=>{
    const packet=await call(data,signal)
    if(corrupt)packet.messages[1]={...packet.messages[1],who:'other'}
    return packet
  })
  const seen=[]
  b.onMessage(m=>seen.push(m.id))
  assert.equal((await b.probe()).ok,false)
  assert.equal(b.status().problem,'protocol')
  assert.deepEqual(JSON.parse(readFileSync(file)),saved)
  assert.equal(b.status().cursor,1)
  assert.deepEqual(b.status().messages,[])
  corrupt=false
  assert.ok((await b.probe()).ok)
  assert.equal(b.status().cursor,2)
  assert.deepEqual(seen,[])
  f.post('server','new')
  await until(()=>seen.length===1)
  assert.deepEqual(seen,[3])
})

test('a lost window or an epoch change invalidates reply authority, contiguous live traffic resumes',async t=>{
  const f=fixture(t)
  f.post('mac','first')
  const link=f.open('server'),seen=[]
  link.onMessage(m=>seen.push(m.id))
  await link.probe()
  const generation=link.status().generation
  f.disconnect()
  await until(()=>link.status().state==='offline')
  for(let i=0;i<10;i++)f.post('mac','missed')
  f.trim()
  assert.ok((await link.probe()).ok)
  assert.equal(link.status().gap,'missing')
  assert.notEqual(link.status().generation,generation)
  assert.deepEqual(link.status().messages.map(m=>m.id),[10,11])
  f.reset()
  f.post('mac','new first')
  await until(()=>link.status().cursor===1)
  assert.equal(link.status().gap,'reset')
  assert.deepEqual(link.status().messages.map(m=>m.text),['new first'])
  assert.deepEqual(seen,[])
  f.post('mac','new second')
  await until(()=>seen.length===1)
  assert.deepEqual(seen,[2])
})

test('only exact receipts can confirm a send, the poll alone advances the cursor, ambiguous sends never retry',async t=>{
  const f=fixture(t),poll=f.call('server'),receipt=Promise.withResolvers()
  let answer,n=0
  const link=f.open('server',async(d,s)=>{
    if(d.op==='chatPoll'){
      const packet=await poll(d,s)
      if(d.wait!==false)await receipt.promise
      return packet
    }
    n++
    assert.deepEqual(Object.keys(d).sort(),['nonce','op','text'])
    const row=f.post('server',d.text,d.nonce)
    if(!answer)throw Error('receipt lost')
    return {...row,...answer}
  })
  const confirmations=[],heard=[]
  link.onMessage(m=>heard.push(m.text))
  await link.probe()
  f.post('mac','prior message')
  const send=()=>link.send('hello',m=>confirmations.push(link.status().messages.find(row=>row.id===m.id)?.id))
  for(answer of [null,{who:'mac'},{nonce:'wrong_nonce'},{id:0},{text:'different'}]){
    assert.equal((await send()).ok,false)
  }
  answer={}
  assert.ok((await send()).ok)
  assert.equal(link.status().cursor,0)
  assert.deepEqual(confirmations,[],'the ID is not visible to read yet')
  receipt.resolve()
  await until(()=>link.status().cursor===7)
  assert.deepEqual(confirmations,[7])
  assert.equal(n,6)
  assert.deepEqual(heard,['prior message'])
})

test('a poll may win the receipt race, but a stale receipt cannot replay a notice after disconnection',async t=>{
  const f=fixture(t),base=f.call('mac'),notices=[]
  let hold=Promise.withResolvers()
  const link=f.open('mac',async(d,s)=>{
    const row=await base(d,s)
    if(d.op==='chatSend')await hold.promise
    return row
  })
  await link.probe()
  const send=()=>link.send('panel',row=>notices.push(row.id))
  const first=send()
  await until(()=>link.status().cursor===1)
  assert.deepEqual(notices,[])
  hold.resolve()
  assert.equal((await first).ok,true)
  assert.deepEqual(notices,[1])
  hold=Promise.withResolvers()
  const second=send()
  await until(()=>link.status().cursor===2)
  f.disconnect()
  await until(()=>link.status().state==='offline')
  await link.probe()
  hold.resolve()
  assert.equal((await second).ok,false)
  assert.deepEqual(notices,[1])
})

test('late registration supports manual probe, hot reload aborts pending polls and stale sends',async t=>{
  const f=fixture(t),link=f.open('mac',meetingTransport('mac'))
  assert.equal((await link.probe()).ok,false)
  assert.equal(link.status().state,'offline')
  const sent=Promise.withResolvers(),base=f.call('mac')
  const remove=provideMeetingTransport('mac',async(d,s)=>{
    const row=await base(d,s)
    if(d.op==='chatSend')await sent.promise
    return row
  })
  t.after(remove)
  assert.ok((await link.probe()).ok)
  const connection=link.connection
  let confirmed=false
  const pending=link.send('once',()=>{confirmed=true})
  remove()
  sent.resolve()
  assert.equal((await pending).ok,false)
  assert.equal(confirmed,false)
  await until(()=>link.status().state==='offline')
  assert.equal(f.waiting.size,0)
  t.after(provideMeetingTransport('mac',base))
  assert.ok((await link.probe()).ok)
  assert.notEqual(link.connection,connection)
  assert.equal(link.status().messages.length,1)
})

test('retry curve is bounded and jittered',()=>{
  assert.deepEqual([0,1,2,3,4,20].map(i=>retryMs(i,()=>0.5)),[2000,5000,15000,30000,60000,60000])
  assert.ok(retryMs(0,()=>0)<retryMs(0,()=>1))
})
