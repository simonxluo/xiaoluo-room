import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createLink,endpoint} from '../link.js'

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
  const addr='127.0.0.1:39874'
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
  assert.ok((await a.probe()).ok);assert.deepEqual(a.status().messages.map(m=>m.text),['你好','hello'])
  assert.equal(b.status().messages.length,2);assert.ok(!JSON.stringify(a.status()).includes(mac))
  assert.equal((await b.send('大'.repeat(3000))).ok,false)
})
