import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {WebSocketServer} from 'ws'
import {setTimeout as delay} from 'node:timers/promises'
import {createLink,endpoint} from '../link.js'
import {checkpoint} from '../session.js'
import {until} from './fixture.js'

test('no default target; refuse unsafe URLs',()=>{
  for(const u of ['ssh://-oProxyCommand','ssh://foo bar','ws://example.org/ws','wss://secret@example.org/ws','wss://example.org/ws?t=x']) assert.throws(()=>endpoint(u))
  const l=createLink({url:''});l.start();assert.equal(l.status().state,'idle');l.stop()
})
test('failed authentication setup schedules ten-minute retry',()=>{
  const l=createLink({url:'wss://example.org/ws',tokenFile:''});l.start()
  assert.equal(l.status().state,'offline');assert.ok(Math.abs(l.status().nextRetry-Date.now()-600000)<1000);l.stop();assert.equal(l.status().nextRetry,null)
})
test('live relay: both directions, manual probe and replay',{skip:!process.env.TEST_RELAY,timeout:20000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-fixture-'))
  const mac=randomBytes(32).toString('hex'), server=randomBytes(32).toString('hex')
  const port=createServer()
  port.listen(0,'127.0.0.1')
  await once(port,'listening')
  const addr='127.0.0.1:'+port.address().port
  await new Promise(resolve=>port.close(resolve))
  const child=spawn(process.env.TEST_RELAY,[],{cwd:dir,env:{ROOM_ADDR:addr,ROOM_MAC_TOKEN:mac,ROOM_SERVER_TOKEN:server}})
  const links=[]
  t.after(async()=>{for(const l of links)l.stop();if(child.exitCode===null && !child.signalCode){const done=once(child,'exit');child.kill();await done}rmSync(dir,{recursive:true,force:true})})
  function open(role,token){const tokenFile=join(dir,role); writeFileSync(tokenFile,token,{mode:0o600});const l=createLink({role,tokenFile,url:'ws://'+addr+'/ws'});links.push(l);l.start();return l}
  for(let i=0;i<60;i++) {
    assert.equal(child.exitCode,null)
    try { if ((await fetch('http://'+addr+'/ws')).status===401) break } catch {}
    await delay(100)
  }
  assert.equal(child.exitCode,null)
  const a=open('mac',mac), b=open('server',server)
  assert.ok((await a.probe()).ok && (await b.probe()).ok)
  assert.ok((await a.send('你好')).ok);assert.ok((await b.send('hello')).ok)
  assert.equal(a.status().protocol,'ws/2')
  // Probing a live link must not force a replay. Allow both peer frames to arrive.
  for(let i=0;i<100&&a.status().messages.length<2;i++)await delay(10)
  assert.ok((await a.probe()).ok);assert.deepEqual(a.status().messages.map(m=>m.text),['你好','hello'])
  assert.equal(b.status().messages.length,2);assert.ok(!JSON.stringify(a.status()).includes(mac))
  assert.equal((await b.send('大'.repeat(3000))).ok,false)
})
test('WS identity mismatch never commits buffered data or watermark, old relay still works',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-protocol-'))
  const tokenFile=join(dir,'key')
  writeFileSync(tokenFile,randomBytes(32).toString('hex'),{mode:0o600})
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const links=[]
  t.after(()=>{for(const link of links)link.stop();server.close();rmSync(dir,{recursive:true,force:true})})
  let compatible=false
  server.on('connection',ws=>{
    ws.send(JSON.stringify({type:'message',who:'server',id:1,t:123,text:'private fixture'}))
    ws.send(JSON.stringify({type:'ready',seq:1,...(compatible?{}:{role:'server',protocol:2})}))
  })
  const start=()=>{const link=createLink({url:'ws://127.0.0.1:'+server.address().port+'/ws',role:'mac',tokenFile})
    links.push(link);link.start();return link}
  const a=start();assert.equal((await a.probe()).ok,false)
  assert.equal(a.status().problem,'identity')
  assert.equal(a.status().cursor,0);assert.deepEqual(a.status().messages,[])
  a.stop();compatible=true
  const b=start();assert.equal((await b.probe()).ok,true)
  assert.equal(b.status().protocol,'ws/1')
  assert.equal(b.status().cursor,1)
})

test('a rebuilt WS room starts at zero even when old cold-start since equals the new seq',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-reset-')))
  const tokenFile=join(dir,'key')
  writeFileSync(tokenFile,randomBytes(32).toString('hex'),{mode:0o600})
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const url='ws://127.0.0.1:'+server.address().port+'/ws'
  assert.ok(checkpoint(dir,url,'mac').write(102))
  const link=createLink({url,stateDir:dir,role:'mac',tokenFile})
  t.after(()=>{link.stop();server.close();rmSync(dir,{recursive:true,force:true})})
  const offsets=[]
  server.on('connection',(ws,req)=>{
    const since=Number(new URL(req.url,url).searchParams.get('since'))
    offsets.push(since)
    for(let id=since+1;id<=2;id++)ws.send(JSON.stringify({type:'message',who:'server',id,t:123,text:'new'}))
    ws.send(JSON.stringify({type:'ready',seq:2,role:'mac',protocol:2}))
  })
  link.start()
  assert.equal((await link.probe()).ok,false)
  assert.ok((await link.probe()).ok)
  assert.equal(link.status().gap,'reset')
  assert.deepEqual(offsets,[2,0])
  assert.deepEqual(link.status().messages.map(m=>m.id),[1,2])
})

test('WS reconnect verifies one overlapping row before trusting reused message IDs',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-reuse-')))
  const tokenFile=join(dir,'key')
  writeFileSync(tokenFile,randomBytes(32).toString('hex'),{mode:0o600})
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const link=createLink({url:'ws://127.0.0.1:'+server.address().port+'/ws',role:'mac',tokenFile})
  t.after(()=>{link.stop();server.close();rmSync(dir,{recursive:true,force:true})})
  const offsets=[]
  let text='old'
  server.on('connection',(ws,req)=>{
    const since=Number(new URL(req.url,'ws://127.0.0.1').searchParams.get('since'))
    offsets.push(since)
    for(let id=since+1;id<=2;id++)ws.send(JSON.stringify({type:'message',who:'server',id,t:id,text}))
    ws.send(JSON.stringify({type:'ready',seq:2,role:'mac',protocol:2}))
  })
  assert.equal((await link.probe()).ok,true)
  const original=link.status().generation
  for(const socket of server.clients)socket.terminate()
  await until(()=>link.status().state==='offline')
  text='new'
  assert.equal((await link.probe()).ok,false)
  assert.deepEqual(link.status().messages,[])
  assert.equal((await link.probe()).ok,true)
  assert.notEqual(link.status().generation,original)
  assert.equal(link.status().gap,'reset')
  assert.deepEqual(link.status().messages.map(m=>m.text),['new','new'])
  assert.deepEqual(offsets,[0,1,0])
})
