import test from 'node:test'
import assert from 'node:assert/strict'
import {fixture,until} from './fixture.js'

test('onMessage emits live peer messages only and supports unsubscribing',async t=>{
  const f=await fixture(t)
  f.post('server-lead','history before I joined')
  const link=f.open('mac'), seen=[]
  link.onMessage(m=>seen.push(m))
  assert.ok((await link.probe()).ok)
  assert.equal(link.status().cursor,1)
  assert.deepEqual(seen,[],'replayed history does not notify')
  f.post('server-lead','fresh from peer')
  assert.ok((await link.send('my own reply')).ok)
  const message=f.post('server-lead','second from peer')
  await until(()=>link.status().cursor===message.id)
  assert.deepEqual(seen.map(m=>m.who+':'+m.text),['server-lead:fresh from peer','server-lead:second from peer'])
  const offSeen=[]
  const off=link.onMessage(m=>offSeen.push(m))
  off()
  f.post('server-lead','third')
  await until(()=>seen.length===3)
  assert.deepEqual(offSeen,[])
})

test('a reconnect fills the visible history without triggering notifications',async t=>{
  const f=await fixture(t)
  const link=f.open('mac'), seen=[]
  link.onMessage(m=>seen.push(m))
  assert.ok((await link.probe()).ok)
  f.post('server','first')
  await until(()=>seen.length===1)
  for(const res of f.streams) res.destroy()
  await until(()=>link.status().state==='offline')
  for(let i=0;i<6;i++) f.post('server','@mac catch-up '+i)
  assert.ok((await link.probe()).ok)
  assert.equal(link.status().cursor,7)
  assert.equal(link.status().messages.length,7)
  assert.deepEqual(seen.map(m=>m.id),[1])
  f.post('server','@mac live')
  await until(()=>seen.length===2)
  assert.deepEqual(seen.map(m=>m.id),[1,8])
})
