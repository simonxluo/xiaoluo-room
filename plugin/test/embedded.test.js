import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {hasMeetingTransport,meetingTransport,provideMeetingTransport} from '../src/conversation/meeting-transport.mjs'
import {host} from '../src/host.mjs'
import {init,listen} from '../src/mac.mjs'
import {createLink} from '../link.js'
import {notify} from '../rate.js'
import {until} from './fixture.js'

const poll={op:'chatPoll',since:0,wait:false}
test('a separately loaded panel can only use its local, unique meeting provider',async t=>{
  const panel=await import('../src/conversation/meeting-transport.mjs?desktop-panel')
  const mac=panel.meetingTransport('mac'),server=panel.meetingTransport('server')
  assert.equal(panel.hasMeetingTransport('mac'),false)
  assert.throws(()=>panel.hasMeetingTransport('guest'),/Invalid meeting role/)
  await assert.rejects(panel.meetingTransport('guest')(poll),/Invalid meeting role/)
  await assert.rejects(mac(poll),/unavailable/)
  const calls=[]
  t.after(provideMeetingTransport('mac',data=>{calls.push(data);return data.op}))
  assert.equal(await mac(poll),'chatPoll')
  await assert.rejects(server(poll),/unavailable/)
  for(const data of [{op:'claim'},{op:'finish'},{op:'roomFacts'},{op:'settings'},
    {op:'chatSend',nonce:randomUUID(),text:'a',who:'server'},
    {...poll,role:'server'},{op:'room_limit',text:'a',at:Date.now()}])
    await assert.rejects(mac(data),/Invalid meeting/)
  const detach=provideMeetingTransport('mac',()=>assert.fail('ambiguous provider'))
  try {
    assert.throws(()=>panel.hasMeetingTransport('mac'),/ambiguous/)
    await assert.rejects(mac(poll),/ambiguous/)
    await assert.rejects(mac({op:'chatSend',text:'ambiguous',nonce:randomUUID()}),/ambiguous/)
  } finally {detach()}
  assert.equal(panel.hasMeetingTransport('mac'),true)
  assert.deepEqual(calls,[poll])
  assert.equal(await mac(poll),'chatPoll')
  t.after(provideMeetingTransport('server',data=>assert.equal(data.op,'chatPoll')))
  await server(poll)
  await assert.rejects(notify(Date.now(),server),/Invalid meeting/)
})

test('receiver rechecks the provider after asynchronous startup and cannot start a second task poll',async t=>{
  const state=realpathSync(mkdtempSync(join(tmpdir(),'room-provider-')))
  t.after(()=>rmSync(state,{recursive:true,force:true}))
  await init(state)
  const controller=new AbortController()
  const network=t.mock.method(globalThis,'fetch',()=>{controller.abort();throw Error('unexpected task poll')})
  const worker=listen({state,endpoint:'https://example.invalid/room/'},controller.signal,{})
  t.after(provideMeetingTransport('mac',()=>true))
  await assert.rejects(worker,/already active/)
  assert.equal(network.mock.callCount(),0)
  assert.equal(await meetingTransport('mac')(poll),true)
})

test('discard a late poll after worker reload and cancel a poll on panel shutdown',async t=>{
  const mac=meetingTransport('mac')
  const wait=Promise.withResolvers()
  let active
  const detach=provideMeetingTransport('mac',(_,signal)=>{active=signal;return wait.promise})
  const pending=mac(poll)
  detach()
  assert.ok(active.aborted)
  t.after(provideMeetingTransport('mac',(_,signal)=>{active=signal;return 'new'}))
  wait.resolve('old')
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(await mac(poll),'new')
  const controller=new AbortController()
  const cancelled=mac(poll,controller.signal)
  controller.abort()
  await assert.rejects(cancelled,{name:'AbortError'})
  assert.ok(active.aborted)
})

test('a new provider cannot inherit a pending send or poll before a fresh snapshot',async t=>{
  const call=meetingTransport('mac'),next=[]
  const detach=provideMeetingTransport('mac',()=>true)
  try {await call(poll)} finally {detach()}
  t.after(provideMeetingTransport('mac',data=>next.push(data)))
  const send={op:'chatSend',nonce:randomUUID(),text:'new'}
  for(const data of [send,{op:'chatPoll',since:42,epoch:'then'},{op:'room_limit',at:Date.now()}])
    await assert.rejects(call(data),/provider changed/)
  assert.deepEqual(next,[])
  await call(poll)
  await call(send)
  assert.deepEqual(next,[poll,send])
})

test('meeting shares a single paired listener, signed requests and the in-process server',async t=>{
  const state=realpathSync(mkdtempSync(join(tmpdir(),'room-embedded-')))
  const receiver=new AbortController(),alerts=[],traffic=[]
  const room=host({db:':memory:',principal:()=> 'test',send:async m=>alerts.push(m)})
  const endpoint='https://example.invalid/room/'
  const call=meetingTransport('mac')
  const mac=createLink({role:'mac',call,stateDir:state})
  const server=createLink({role:'server',call:meetingTransport('server'),stateDir:state})
  let worker
  t.after(async()=>{
    mac.stop()
    server.stop()
    receiver.abort()
    try {await worker} finally {room.close();rmSync(state,{recursive:true,force:true})}
    assert.equal(hasMeetingTransport('mac'),false)
    assert.equal(hasMeetingTransport('server'),false)
  })
  const {publicKey}=await init(state)
  room.owner({op:'pair',value:publicKey})
  // All HTTPS requests terminate in this process. Hold the task poll open
  // while the two meeting panels exchange messages independently.
  t.mock.method(globalThis,'fetch',async (url,{body,signal,redirect})=>{
    assert.equal(url.href,endpoint+'device')
    assert.equal(redirect,'error')
    const {op}=JSON.parse(JSON.parse(body).body)
    traffic.push(op)
    if(op==='poll'){
      signal.throwIfAborted()
      await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    }
    return Response.json(await room.device(body,signal))
  })
  worker=listen({state,endpoint,client:join(state,'no-adapter.mjs')},receiver.signal,{})
  await until(()=>traffic.includes('poll'))
  await Promise.all([server.probe(),mac.probe()])
  assert.ok((await server.send('hello')).ok)
  await until(()=>mac.status().cursor===1)
  assert.ok((await mac.send('world')).ok)
  await until(()=>server.status().cursor===2)
  assert.deepEqual(server.status().messages.map(m=>[m.who,m.text]),[['server','hello'],['mac','world']])
  assert.equal(traffic.filter(op=>op==='chatSend').length,1)
  assert.equal(traffic.filter(op=>op==='poll').length,1)
  assert.equal(alerts.length,0)
  const now=Date.now()
  assert.equal(await notify(now,call),true)
  assert.equal(await notify(now,call),'suppressed')
  assert.equal(alerts.length,1)
  assert.doesNotMatch(JSON.stringify(alerts),/hello|world/)
})
