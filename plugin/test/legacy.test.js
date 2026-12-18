import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createLink} from '../link.js'

// Loopback legacy mode: same-machine SSE room, configured role, no ssh.
test('loopback legacy room: local curl, server-lead role, both directions',{timeout:20000},async t=>{
  const port=18899, base='http://127.0.0.1:'+port
  const room=spawn(process.execPath,['/Users/simonluo/workspace/xiaoluo-room/room.js'],{env:{...process.env,ROOM_PORT:String(port)},stdio:['ignore','ignore','inherit']})
  t.after(()=>room.kill())
  let up=false
  for(let i=0;i<80;i++){try{up=(await fetch(base+'/health')).ok}catch{}if(up)break;await new Promise(r=>setTimeout(r,100))}
  assert.ok(up,'fake room came up')
  // the room's own health confirms it is listening; give the log loader a beat
  await new Promise(r=>setTimeout(r,200))
  const l=createLink({url:base,role:'server-lead'});l.start();t.after(()=>l.stop())
  assert.ok((await l.probe()).ok,'probe connects')
  assert.ok((await l.send('from server-lead')).ok,'send confirmed')
  const mac=createLink({url:base,role:'mac'});mac.start();t.after(()=>mac.stop())
  assert.ok((await mac.probe()).ok)
  assert.ok((await mac.send('from mac')).ok)
  await new Promise(r=>setTimeout(r,400))
  const s=l.status()
  assert.equal(s.role,'server-lead')
  assert.deepEqual(s.messages.map(m=>m.who),['server-lead','mac'],'server sees both in order')
  assert.ok(s.messages.every(m=>m.nonce===''),'legacy messages carry an empty nonce')
})
