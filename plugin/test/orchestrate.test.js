import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {Context} from '@deepseek-ai/cordis'
import {apply,Config} from '../index.js'

const delay = ms => new Promise(r=>setTimeout(r,ms))
function fakeSchedule() {
  const s={tasks:new Map(),submits:[],seq:0,
    async list(){return {items:[...s.tasks.values()]}},
    async create(req){const t={...req,id:'task-'+(++s.seq),target:{kind:'session',sessionId:req.target.sessionId}};s.tasks.set(t.id,t);return t},
    async submit(id,c){s.submits.push({id,...c})},
    async edit({id,action}){if(action==='delete')s.tasks.delete(id);return {id,deleted:true}}}
  return s
}
async function room(t, port) {
  const base='http://127.0.0.1:'+port
  const p=spawn(process.execPath,['/Users/simonluo/workspace/xiaoluo-room/room.js'],{env:{...process.env,ROOM_PORT:String(port)},stdio:['ignore','ignore','inherit']})
  t.after(()=>p.kill())
  let up=false
  for(let i=0;i<80;i++){try{up=(await fetch(base+'/health')).ok}catch{}if(up)break;await delay(100)}
  assert.ok(up,'fake room came up'); await delay(200)
  return base
}
const post=(base,who,text)=>fetch(base+'/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({who,text})}).then(r=>r.json())

test('wake orchestration: named peer messages submit once per burst; chatter and own sends never wake',async t=>{
  const base=await room(t,18902), sched=fakeSchedule()
  const c=new Context(); c.provide('tools',{register:()=>()=>{}}); c.provide('schedule',sched)
  const fork=await c.plugin({apply,Config},{url:base,role:'mac',wakeSession:'sess-1'}); await delay(300)
  t.after(async()=>{await fork.dispose()})
  assert.ok((await c.xiaoluoRoom.probe()).ok)
  await delay(300)
  assert.equal(sched.tasks.size,1,'one parked duty task')
  const [task]=[...sched.tasks.values()]
  assert.equal(task.target.sessionId,'sess-1'); assert.equal(task.timing.kind,'at'); assert.equal(task.timing.at,'2099-01-01T00:00:00.000Z')
  await post(base,'server-lead','随便聊聊，没人指名')
  await post(base,'mac','mac 自己说话')
  await delay(400)
  assert.equal(sched.submits.length,0,'chatter and own sends do not wake')
  await post(base,'server-lead','小罗(mac)，看到回一句')
  for(let i=0;i<30&&!sched.submits.length;i++) await delay(100)
  assert.equal(sched.submits.length,1,'a named message wakes once')
  assert.equal(sched.submits[0].id,task.id); assert.match(sched.submits[0].text,/#\d+ server-lead 指名找你/)
  await post(base,'server-lead','mac 再来一条，同一个 20 秒窗口')
  await delay(400)
  assert.equal(sched.submits.length,1,'burst suppressed inside the 20-second window')
  await fork.dispose(); await delay(200)
  assert.equal(sched.tasks.size,0,'dispose deletes the duty task')
})

test('wake disabled when wakeSession is empty or schedule is absent',async t=>{
  const base=await room(t,18903)
  const c=new Context(); c.provide('tools',{register:()=>()=>{}})
  const fork=await c.plugin({apply,Config},{url:base,role:'mac'}); t.after(()=>fork.dispose()); await delay(200)
  await post(base,'server-lead','mac 指名'); await delay(300)
  assert.equal(c.xiaoluoRoom? (await c.xiaoluoRoom.status()).state : 'idle','online','link still connects without schedule')
})
