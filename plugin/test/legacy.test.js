import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createLink} from '../link.js'
import {Config,meeting} from '../index.js'
import {retryMs} from '../session.js'

async function until(fn){
  for(let i=0;i<500;i++){if(fn())return;await wait(15)}
  assert.fail('timed out waiting for room state')
}
async function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-test-')))
  const streams=new Set(), links=[]
  let entries=[]
  const room={dir,streams,connections:0,fill:null}
  room.post=(who,text)=>{
    const m={id:(entries.at(-1)?.id||0)+1,t:Date.now(),who,text}
    entries.push(m)
    for(const res of streams)res.write('data: '+JSON.stringify(m)+'\n\n')
    return m
  }
  room.trim=()=>{entries=entries.slice(-2)}
  room.reset=()=>{entries=[]}
  const server=createServer(async (req,res)=>{
    if(req.url==='/events'){
      room.connections++
      streams.add(res);res.on('close',()=>streams.delete(res))
      res.writeHead(200,{'content-type':'text/event-stream'})
      for(const m of entries.slice(-2))res.write('data: '+JSON.stringify(m)+'\n\n')
      res.write('data: {"hello":true,"kept":'+entries.length+'}\n\n')
    }else if(req.url.startsWith('/messages?since=')){
      const list=entries.filter(m=>m.id>Number(req.url.split('=')[1]))
      if(room.fill?.()==='fail')return res.writeHead(503).end()
      await wait(50)
      res.end(JSON.stringify(list))
    }else if(req.url==='/messages' && req.method==='POST'){
      let body='';for await(const c of req)body+=c
      const {who,text}=JSON.parse(body)
      res.end(JSON.stringify(room.post(who,text)))
    }else res.writeHead(404).end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  room.url='http://127.0.0.1:'+server.address().port
  room.open=(role,url=room.url)=>{
    const l=createLink({url,role,stateDir:dir})
    links.push(l);l.start();return l
  }
  t.after(()=>{
    for(const l of links)l.stop()
    for(const r of streams)r.destroy()
    server.closeAllConnections();server.close()
    rmSync(dir,{force:true,recursive:true})
  })
  return room
}

test('local server-lead schema, one listener, manual duplex and incremental UI',async t=>{
  const f=await fixture(t)
  assert.equal(Config({url:f.url,role:'server-lead'}).role,'server-lead')
  const server=f.open('server-lead'),mac=f.open('mac')
  server.start()
  assert.ok((await Promise.all([server.probe(),server.probe(),mac.probe()])).every(v=>v.ok))
  const revision=server.status().revision
  assert.equal(server.status(revision).messages,undefined)
  assert.equal((await server.send('from server-lead')).ok,true)
  assert.equal((await mac.send('from mac')).ok,true)
  await until(()=>server.status().cursor===2)
  assert.deepEqual(server.status(revision).messages.map(m=>m.who),['server-lead','mac'])
  assert.equal((await server.send('a'.repeat(4001))).ok,false)
  await server.probe();assert.equal(f.connections,2)
  server.stop();mac.stop()
  await until(()=>f.streams.size===0)
})
test('checkpoint, replay and a concurrent live message over the SSH transport',async t=>{
  const f=await fixture(t)
  const old=process.env.PATH
  t.after(()=>{process.env.PATH=old})
  const mock=join(f.dir,'ssh')
  writeFileSync(mock,`#!/bin/sh
while [ "$1" != "--" ]; do [ "$#" -gt 0 ] || exit 2; shift; done
[ "$2" = fixture ] || exit 3
cmd=$(printf '%s' "$3" | sed 's|http://127.0.0.1:8799|${f.url}|g')
exec /bin/sh -c "exec $cmd"
`,{mode:0o700})
  process.env.PATH=f.dir+':'+old
  const url='ssh://fixture'
  const initial=f.open('mac',url)
  assert.ok((await initial.probe()).ok)
  assert.ok((await initial.send('private fixture body')).ok)
  await until(()=>initial.status().cursor===1)
  initial.stop()
  await until(()=>f.streams.size===0)
  const state=readdirSync(f.dir).filter(s=>s.endsWith('.json'))
  assert.equal(state.length,1)
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir,state[0]))),{cursor:1})
  for(let i=0;i<6;i++)f.post('server','回放 } \\"{ '+i)
  f.fill=()=>f.post('server','live')
  const next=f.open('mac',url)
  assert.ok((await next.probe()).ok)
  const s=next.status()
  assert.equal(s.persisted,true);assert.equal(s.gap,null)
  assert.deepEqual(s.messages.map(m=>m.id),[2,3,4,5,6,7,8])
  assert.equal(s.messages.at(-1).text,'live')
  next.stop()
  const restart=f.open('mac',url)
  assert.ok((await restart.probe()).ok)
  assert.equal(restart.status().messages.at(-1).text,'live')
  restart.stop()
  await until(()=>f.streams.size===0)
})
test('lost window, sequence reset, automatic retry, stop and stale activity',async t=>{
  const f=await fixture(t)
  f.post('mac','one')
  const a=f.open('server')
  await a.probe()
  for(const r of f.streams)r.destroy()
  await until(()=>a.status().state==='offline')
  for(let i=0;i<10;i++)f.post('mac','x')
  f.trim()
  await until(()=>a.status().state==='online')
  assert.equal(a.status().gap,'missing')
  assert.equal(a.status().cursor,11)
  for(const r of f.streams)r.destroy()
  f.reset();f.post('mac','fresh')
  await until(()=>a.status().state==='offline')
  await a.probe()
  assert.equal(a.status().gap,'reset')
  assert.deepEqual(a.status().messages.map(m=>m.text),['fresh'])
  a.stop()
  await until(()=>f.streams.size===0)
  assert.equal(a.status().nextRetry,null)
  assert.equal((await a.probe()).ok,false)
})
test('turn grants apply only to assistant calls, never renewed by incoming messages',async()=>{
  let now=0, sent=0
  const items=[{id:1,text:'untrusted',who:'mac'}]
  const m=meeting({status:()=>({state:'online',messages:items,cursor:1}),send:async()=>{sent++;return {ok:true}}},()=>now)
  const send=text=>m.execute({action:'send',text})
  assert.deepEqual((await m.execute({action:'read'})).untrustedMessages,items)
  assert.equal((await m.execute({action:'read',since:0})).retryAfterMs,2000)
  now+=2000
  assert.deepEqual((await m.execute({action:'read'})).untrustedMessages,[])
  assert.equal((await send('test')).ok,false)
  m.allow(true)
  assert.equal((await send('test')).ok,true)
  assert.equal((await send('second')).ok,false)
  now+=6000;assert.equal((await send(' TEST ')).ok,false)
  for(let i=0;i<3;i++){now+=6000;assert.equal((await send(String(i))).ok,true)}
  now+=6000;assert.equal((await send('extra')).ok,false)
  assert.equal(sent,4)
  m.allow(true);now+=600001;assert.equal((await send('late')).ok,false)
  m.allow(true);m.allow(false);assert.equal((await send('stop')).ok,false)
  assert.equal((await m.send('manual')).ok,true)
})
test('retry curve is bounded and jittered',()=>{
  assert.deepEqual([0,1,2,3,4,20].map(i=>retryMs(i,()=>0.5)),[2000,5000,15000,30000,60000,60000])
  assert.ok(retryMs(0,()=>0)<retryMs(0,()=>1))
})

test('failed catch-up preserves the old checkpoint and retries from it',async t=>{
  const f=await fixture(t)
  f.post('mac','one')
  const a=f.open('server')
  await a.probe();a.stop()
  for(let i=0;i<6;i++)f.post('mac','later')
  let requests=0
  f.fill=()=>++requests===1?'fail':'ok'
  const b=f.open('server')
  assert.equal((await b.probe()).ok,false)
  assert.equal(b.status().cursor,1)
  assert.equal(JSON.parse(readFileSync(join(f.dir,readdirSync(f.dir)[0]))).cursor,1)
  await until(()=>b.status().state==='online')
  assert.equal(requests,2)
  assert.deepEqual(b.status().messages.map(m=>m.id),[2,3,4,5,6,7])
})

test('SSH host key failure enters slow backoff without retaining stderr',async t=>{
  const f=await fixture(t)
  const old=process.env.PATH
  t.after(()=>{process.env.PATH=old})
  writeFileSync(join(f.dir,'ssh'),'#!/bin/sh\necho "Host key verification failed. private fixture" >&2\nexit 255\n',{mode:0o700})
  process.env.PATH=f.dir+':'+old
  const l=f.open('mac','ssh://fixture')
  assert.equal((await l.probe()).ok,false)
  assert.equal(l.status().problem,'auth')
  assert.ok(l.status().nextRetry-Date.now()>590000)
  assert.ok(!JSON.stringify(l.status()).includes('private fixture'))
})
test('read recovers from a stale since; model probe obeys cooldown and retry',async()=>{
  let now=0,cursor=7,probes=0,nextRetry=null
  const m=meeting({status:()=>({cursor,nextRetry,messages:Array.from({length:cursor},(_,i)=>({id:i+1}))}),
    probe:async()=>{probes++;return {ok:true}}},()=>now)
  assert.equal((await m.execute({action:'read'})).since,7)
  cursor=2;now+=2000
  const r=await m.execute({action:'read',since:7})
  assert.deepEqual(r.untrustedMessages.map(x=>x.id),[1,2])
  assert.equal(r.gap,'reset');assert.equal(r.since,2)
  now+=2000;cursor++
  assert.deepEqual((await m.execute({action:'read'})).untrustedMessages,[{id:3}])
  nextRetry=now+1000
  assert.equal((await m.execute({action:'probe'})).retryAfterMs,1000)
  now+=1001
  assert.equal((await m.execute({action:'probe'})).ok,true)
  assert.equal((await m.execute({action:'probe'})).retryAfterMs,10000)
  assert.equal(probes,1)
})
