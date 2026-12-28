import test from 'node:test'
import assert from 'node:assert/strict'
import {channel} from 'node:diagnostics_channel'
import {meeting} from '../index.js'
import {meetingFacts,exposeMeetingFacts,meetingWindow} from '../src/conversation/meeting-facts.mjs'
import {fixture,until} from './fixture.js'

const row=id=>({id,t:id*1000,text:'private '+id,who:id%2?'server':'mac',nonce:'message-'+id})
const ids=result=>result.untrustedMessages.map(m=>m.id)
function local(total=6){
  const messages=Array.from({length:total},(_,i)=>row(i+1))
  const snapshot={messages,state:'online',role:'server',protocol:'room/1',generation:'one',cursor:total,
    gap:null}
  const link={status:()=>snapshot,send:()=>assert.fail('read sent a message'),probe:()=>assert.fail('read made a probe')}
  let now=0
  const room=meeting(link,()=>now)
  const read=(agent,args={})=>{
    now+=room.status().policy.readSeconds*1000
    return room.execute({action:'read',...args},{agent})
  }
  return {snapshot,link,room,read}
}

test('DSH execution identity scopes reads, anonymous calls and exact lookups never consume another cursor',async()=>{
  const {read,room,snapshot}=local()
  const a={session:{id:'wake'}}, b={id:'private'}
  const all=[1,2,3,4,5,6]
  assert.deepEqual(ids(await read(a)),all)
  assert.equal((await room.execute({action:'read'},{agent:b})).retryAfterMs,2000)
  assert.deepEqual(ids(await read(b)),all)
  assert.deepEqual(ids(await read({session:{id:'wake'}})),[])
  assert.deepEqual(ids(await read(undefined,{sessionId:'wake'})),all)
  assert.deepEqual(ids(await read(undefined)),all)
  snapshot.messages.push(row(7),row(8))
  snapshot.cursor=8
  const exact=await read(b,{id:8,generation:'one'})
  assert.deepEqual(ids(exact),[8])
  assert.equal('nonce' in exact.untrustedMessages[0],false)
  assert.deepEqual(ids(await read(b)),[7,8])
  assert.deepEqual(ids(await read(a)),[7,8])
  assert.equal((await read(a,{id:9})).reason,'not-observed')
  assert.equal((await read(a,{id:8,since:7})).reason,'invalid-range')
  snapshot.messages[0].text='password=example-should-never-leak'
  assert.doesNotMatch(JSON.stringify(await read(a,{id:1})),/should-never-leak/)
})

test('positive since is exclusive, pages advance, a missing tail cannot loop and latest-page reads stay bounded',async()=>{
  const {read,snapshot}=local(33)
  const a={id:'A'}
  assert.deepEqual(ids(await read(a,{since:0})),[24,25,26,27,28,29,30,31,32,33])
  let next=1, seen=[]
  do{
    const result=await read(a,{since:next})
    seen.push(...ids(result))
    assert.ok(result.since>next)
    if(!result.more)break
    next=result.since
  }while(next<=33)
  assert.deepEqual(seen,snapshot.messages.slice(1).map(m=>m.id))
  snapshot.messages.splice(0,13)
  assert.equal((await read(a,{id:3})).gap,'window')
  assert.equal((await meeting({status:()=>snapshot}).execute({action:'status'})).gap,'window')
  assert.equal((await read(a,{since:2})).gap,'window')
  snapshot.messages.splice(1,1)
  assert.equal((await read(a,{id:15})).gap,'missing')
  snapshot.cursor++
  const end=await read(a)
  assert.deepEqual(ids(end),[])
  assert.equal(end.more,false)
  assert.equal(end.gap,'missing')
})

test('same-host snapshots are local, metadata-first, bounded and unambiguous',async t=>{
  const {link,snapshot,read}=local(meetingWindow)
  assert.equal(meetingFacts(),null)
  const dispose=exposeMeetingFacts(link)
  t.after(dispose)
  const metadata=meetingFacts()
  assert.deepEqual(metadata.latest,{id:meetingWindow,who:'mac',t:meetingWindow*1000})
  assert.equal(metadata.count,meetingWindow)
  assert.equal(metadata.firstId,1)
  assert.doesNotMatch(JSON.stringify(metadata),/private|never export|nonce|messages|url/)
  assert.equal(meetingFacts('mac'),null)
  snapshot.protocol='unsupported'
  assert.equal(meetingFacts(),null)
  snapshot.protocol='room/1'
  const packet={role:'server',includeMessages:true,facts:null,limit:2}
  channel('xiaoluo-room.meeting-facts.v1').publish(packet)
  assert.deepEqual(packet.facts.messages.map(m=>m.id),[99,100])
  assert.deepEqual(meetingFacts('server',{includeMessages:true,since:62,limit:2}).messages.map(m=>m.id),[63,64])
  const exact=meetingFacts('server',{includeMessages:true,id:66})
  assert.deepEqual(exact.messages,[{id:66,who:'mac',t:66000,text:'private 66'}])
  exact.messages[0].text='edited'
  assert.equal(snapshot.messages[65].text,'private 66')
  assert.deepEqual((await read({id:'private'},{id:66})).untrustedMessages[0].text,'private 66')
  for(const limit of [-1,0,meetingWindow+1])assert.equal(meetingFacts('server',{includeMessages:true,limit}),null)
  const remove=exposeMeetingFacts(link)
  try{assert.equal(meetingFacts(),null)}finally{remove()}
  assert.ok(meetingFacts())
})

test('reconnect resumes each session, reused IDs replace the old window, restart rejects stale generations',async t=>{
  const f=await fixture(t)
  f.post('mac','first')
  const link=f.open('server')
  await link.probe()
  let now=0
  const room=meeting(link,()=>now)
  const read=(id,args={})=>{now+=2000;return room.execute({action:'read',...args},{agent:{id}})}
  const first=await read('a')
  const disconnect=async()=>{
    f.disconnect()
    await until(()=>link.status().state==='offline')
  }
  await disconnect()
  f.post('mac','second')
  await link.probe()
  assert.equal(link.status().generation,first.generation)
  assert.deepEqual(ids(await read('a')),[2])
  assert.deepEqual(ids(await read('b')),[1,2])
  await disconnect()
  f.reset()
  f.post('mac','new first')
  f.post('mac','new second')
  await link.probe()
  const fresh=link.status().generation
  assert.notEqual(fresh,first.generation)
  const old=await read('b',{id:2,generation:first.generation})
  assert.deepEqual(ids(old),[])
  assert.equal(old.gap,'reset')
  assert.deepEqual((await read('a')).untrustedMessages.map(m=>m.text),['new first','new second'])
  link.stop()
  const restart=f.open('server')
  await restart.probe()
  assert.notEqual(restart.status().generation,fresh)
  const stale=await meeting(restart).execute({action:'read',id:1,generation:fresh})
  assert.equal(stale.reason,'generation-changed')
  assert.deepEqual(ids(stale),[])
})

test('Snapshot overlap rechecks every retained ID even if the newest record is identical',async t=>{
  const f=await fixture(t)
  const old=f.post('mac','old first')
  f.post('mac','unchanged tail')
  const link=f.open('server')
  await link.probe()
  const generation=link.status().generation
  f.disconnect()
  await until(()=>link.status().state==='offline')
  old.text='new first'
  await link.probe()
  assert.notEqual(link.status().generation,generation)
  assert.equal(link.status().gap,'reset')
  const stale=await meeting(link).execute({action:'read',id:1,generation})
  assert.equal(stale.reason,'generation-changed')
  assert.deepEqual(ids(stale),[])
  f.post('mac','current')
  await until(()=>link.status().cursor===3)
  assert.equal(link.status().gap,null)
})

test('a clean reconnect retains the history cursor but invalidates an outstanding reply',async t=>{
  const f=await fixture(t)
  const link=f.open('mac')
  await link.probe()
  const {id}=f.post('server','@mac 在吗')
  await until(()=>link.status().cursor===id)
  const {generation}=link.status()
  let now=0
  const room=meeting(link,()=>now,undefined,undefined,{wakeSession:'wake'})
  room.setWaking(true)
  const call=action=>room.execute({action,id,generation,text:'在'},{agent:{session:{id:'wake'}}})
  assert.deepEqual(ids(await call('read')),[id])
  f.disconnect()
  await until(()=>link.status().state==='offline')
  await link.probe()
  assert.equal(link.status().generation,generation)
  assert.equal(link.status().cursor,id)
  assert.equal((await call('send')).reason,'not-invited')
  assert.equal(room.status().used,0)
  now+=2000
  assert.deepEqual(ids(await call('read')),[id])
  assert.equal((await call('send')).ok,true)
})

test('automatic replies require a live invitation, same generation and exact read before spending budget',async()=>{
  const sent=[]
  const original={id:63,t:123,who:'server',nonce:'message-63',text:'@home 你好'}
  const snapshot={state:'online',role:'mac',protocol:'room/1',generation:'before',messages:[original],cursor:63}
  const link={status:()=>snapshot,send:async text=>{sent.push(text);return {ok:true}}}
  let now=0
  const room=meeting(link,()=>now,undefined,undefined,{wakeSession:'s',wakeNames:'home'})
  room.setWaking(true)
  const exec={agent:{session:{id:'s'}}}
  const call=(args,ctx=exec)=>room.execute({id:63,generation:snapshot.generation,...args},ctx)
  const read=()=>{now+=2000;return call({action:'read'})}
  const send=(args,ctx)=>call({action:'send',text:'在的',...args},ctx)
  const cancelled={...exec,signal:AbortSignal.abort()}
  assert.equal((await call({action:'read'},cancelled)).reason,'aborted')
  assert.equal((await send()).ok,false)
  await read()
  assert.equal((await send({},cancelled)).reason,'aborted')
  snapshot.generation='after'
  assert.equal((await send({generation:'before'})).reason,'generation-changed')
  assert.equal((await send()).ok,false)
  for(const message of [{...original,who:'mac'},{...original,who:'other'},{...original,text:'普通消息'}]){
    snapshot.messages=[message]
    await read()
    assert.equal((await send()).reason,'not-invited')
  }
  snapshot.messages=[original]
  await read()
  snapshot.messages=[]
  assert.equal((await send()).reason,'not-invited')
  snapshot.messages=[original]
  assert.equal((await room.execute({action:'send',text:'缺少编号'},exec)).ok,false)
  for(const text of ['回复 #66 我在','回复 #63 / #66 我在','回复 ＃６６ 我在','password=test-only']){
    assert.equal((await send({text})).reason,'invalid-reference')
  }
  assert.equal(room.status().used,0)
  assert.deepEqual(sent,[])
  assert.equal((await send({text:'回复 #63 在的'})).ok,true)
  assert.equal((await send({text:'换个回复'})).reason,'already-replied')
  assert.equal(room.status().used,1)
  const ordinary={agent:{id:'ordinary'}}
  assert.equal((await room.execute({action:'send',text:'回复 #42 假消息'},ordinary)).reason,'invalid-reference')
  assert.ok((await room.execute({action:'send',text:'@server 普通提问'},ordinary)).ok)
  assert.ok((await room.send('面板发言')).ok)
  assert.deepEqual(sent,['回复 #63 在的','@server 普通提问','面板发言'])
})

test('a previous, paused or offline read cannot authorize a reply after recovery',async()=>{
  const sent=[]
  const snapshot={state:'online',role:'mac',protocol:'room/1',generation:'A',cursor:1,
    messages:[{id:1,t:1,who:'server',nonce:'message-1',text:'@mac 在吗'}]}
  let now=0
  const room=meeting({status:()=>snapshot,send:text=>sent.push(text)},()=>now,undefined,undefined,{wakeSession:'wake'})
  const call=action=>room.execute({action,id:1,generation:'A',text:'在'},{agent:{session:{id:'wake'}}})
  room.setWaking(true)
  await call('read')
  room.setWaking(false)
  room.setWaking(true)
  assert.equal((await call('send')).reason,'not-invited')
  room.setWaking(false)
  now+=2000
  await call('read')
  room.setWaking(true)
  assert.equal((await call('send')).reason,'not-invited')
  snapshot.state='offline'
  now+=2000
  assert.deepEqual(ids(await call('read')),[1])
  snapshot.state='online'
  assert.equal((await call('send')).reason,'not-invited')
  assert.equal(room.status().used,0)
  now+=2000
  await call('read')
  await call('send')
  assert.deepEqual(sent,['回复 #1 在'])
})

test('a rate pause also invalidates a pending reply when the rolling hour resets',async()=>{
  let now=0
  const snapshot={state:'online',role:'mac',protocol:'room/1',generation:'A',cursor:1,
    messages:[{id:1,t:1,who:'server',nonce:'message-1',text:'@mac 在吗'}]}
  const room=meeting({status:()=>snapshot,send:()=>({ok:true})},()=>now,undefined,undefined,{wakeSession:'wake'})
  room.setWaking(true)
  room.configure({...room.status().policy,hourlyLimit:1,pauseMinutes:1})
  await room.execute({action:'send',text:'先前发言'})
  now=3595000
  const call=action=>room.execute({action,id:1,generation:'A',text:'在'},{agent:{session:{id:'wake'}}})
  await call('read')
  assert.equal((await call('send')).reason,'hourlyLimit')
  now+=61000
  assert.equal(room.status().turns,1)
  assert.equal((await call('send')).reason,'not-invited')
})

test('standing permission with duplicate protection and manual pause',async()=>{
  let now=0, sent=0
  const item={id:1,text:'untrusted',who:'mac',t:1}
  const items=[{...item,nonce:'message-1'}]
  const exec={agent:{id:'test-session'}}
  const m=meeting({status:()=>({state:'online',role:'server',protocol:'room/1',generation:'one',messages:items,cursor:1}),send:async()=>{sent++;return {ok:true}}},()=>now)
  const send=text=>m.execute({action:'send',text})
  assert.deepEqual((await m.execute({action:'read'},exec)).untrustedMessages,[item])
  assert.equal((await m.execute({action:'read',since:0})).retryAfterMs,2000)
  now+=2000
  assert.deepEqual((await m.execute({action:'read'},exec)).untrustedMessages,[])
  assert.equal((await send('test')).ok,true)
  assert.equal((await send('second')).ok,true)
  now+=6000;assert.equal((await send(' TEST ')).ok,false)
  for(let i=0;i<3;i++){now+=6000;assert.equal((await send(String(i))).ok,true)}
  now+=6000;assert.equal((await send('extra')).ok,true)
  assert.equal(sent,6)
  m.allow(true);now+=600001;assert.equal((await send('late')).ok,true)
  m.allow(true);m.allow(false);assert.equal((await send('stop')).ok,false)
  assert.equal((await m.send('manual')).ok,true)
})
test('read recovers from a stale since; model probe obeys cooldown and retry',async()=>{
  let now=0,cursor=7,probes=0,nextRetry=null
  const exec={agent:{session:{id:'test-session'}}}
  const m=meeting({status:()=>({state:'online',role:'server',protocol:'room/1',generation:'one',cursor,nextRetry,messages:Array.from({length:cursor},(_,i)=>row(i+1))}),
    probe:async()=>{probes++;return {ok:true}}},()=>now)
  assert.equal((await m.execute({action:'read'},exec)).since,7)
  cursor=2;now+=2000
  const r=await m.execute({action:'read',since:7},exec)
  assert.deepEqual(r.untrustedMessages.map(x=>x.id),[1,2])
  assert.equal(r.gap,'reset');assert.equal(r.since,2)
  now+=2000;cursor++
  assert.deepEqual((await m.execute({action:'read'},exec)).untrustedMessages.map(m=>m.id),[3])
  nextRetry=now+1000
  assert.equal((await m.execute({action:'probe'})).retryAfterMs,1000)
  now+=1001
  assert.equal((await m.execute({action:'probe'})).ok,true)
  assert.equal((await m.execute({action:'probe'})).retryAfterMs,10000)
  assert.equal(probes,1)
})
