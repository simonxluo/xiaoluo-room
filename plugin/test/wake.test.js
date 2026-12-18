import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createLink} from '../link.js'

const delay = ms => new Promise(r=>setTimeout(r,ms))
async function room(t, port) {
  const base='http://127.0.0.1:'+port
  const p=spawn(process.execPath,['/Users/simonluo/workspace/xiaoluo-room/room.js'],{env:{...process.env,ROOM_PORT:String(port)},stdio:['ignore','ignore','inherit']})
  t.after(()=>p.kill())
  let up=false
  for(let i=0;i<80;i++){try{up=(await fetch(base+'/health')).ok}catch{}if(up)break;await delay(100)}
  assert.ok(up,'fake room came up'); await delay(200)
  return base
}
async function post(base,who,text){return (await fetch(base+'/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({who,text})})).json()}

test('onMessage fires for new peer messages only: never for replay, never for own sends',async t=>{
  const base=await room(t,18901)
  await post(base,'server-lead','history before I joined')
  const l=createLink({url:base,role:'mac'});l.start();t.after(()=>l.stop())
  assert.ok((await l.probe()).ok)
  const seen=[]; l.onMessage(m=>seen.push(m))
  await delay(300)
  assert.deepEqual(seen,[],'replayed history does not notify')
  await post(base,'server-lead','fresh from peer')
  await l.send('my own reply')
  await post(base,'server-lead','second from peer')
  for(let i=0;i<30&&seen.length<2;i++) await delay(100)
  assert.deepEqual(seen.map(m=>m.who+':'+m.text),['server-lead:fresh from peer','server-lead:second from peer'],'own echo and replay excluded')
  const offSeen=[]; const off=l.onMessage(m=>offSeen.push(m)); off()
  await post(base,'server-lead','third'); await delay(300)
  assert.equal(seen.length,3,'the remaining listener still sees the third message')
  assert.deepEqual(offSeen,[],'unsubscribed listener is silent')
})
