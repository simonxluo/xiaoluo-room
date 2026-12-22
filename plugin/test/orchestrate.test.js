import test from 'node:test'
import assert from 'node:assert/strict'
import {Config,meeting,waker} from '../index.js'
import {fixture,until} from './fixture.js'

// Keep DSH's request and catalog shapes distinct. No real host or session is used.
function fakeSchedule() {
  const tasks=new Map(), submits=[]
  let sequence=0
  return {
    tasks,submits,
    async list(){return {items:[...tasks.values()],total:tasks.size}},
    async create({title,target,timing,prompt}){
      const task={id:'task-'+(++sequence),title,target,prompt,status:'active',updatedAt:'v1',
        kind:timing.kind,scheduledAt:timing.at}
      tasks.set(task.id,task)
      return task
    },
    async view({id}){return tasks.get(id)},
    async submit(id,c){submits.push({id,...c})},
    async edit({id,action,expectedUpdatedAt}){
      if(action==='delete' && tasks.get(id)?.updatedAt===expectedUpdatedAt) tasks.delete(id)
    }
  }
}

async function setup(t,{config={},schedule=fakeSchedule()}={}) {
  const f=await fixture(t)
  f.post('server-lead','@mac history')
  const settings=Config({url:f.url,role:'mac',wakeSession:'sess-1',...config})
  const link=f.open(settings.role)
  let time=0, cleanup
  const room=meeting(link,()=>time)
  const ctx={get:key=>key==='schedule'?schedule:undefined,effect:fn=>{cleanup=fn()}}
  const dispose=async()=>{const fn=cleanup;cleanup=null;await fn?.()}
  t.after(dispose)
  await waker(ctx,link,settings,room)
  assert.ok((await link.probe()).ok)
  const post=async(text,who='server-lead')=>{
    const {id}=f.post(who,text)
    await until(()=>link.status().cursor===id)
  }
  return {link,room,schedule,post,dispose,advance:ms=>{time+=ms}}
}

test('standing wake for direct address with a 5-second cooldown',async t=>{
  const {room,schedule,post,advance,dispose}=await setup(t)
  assert.equal(schedule.tasks.size,1)
  const [task]=schedule.tasks.values()
  assert.equal(task.target.sessionId,'sess-1')
  assert.equal(task.kind,'at')
  assert.equal(task.scheduledAt,'2099-01-01T00:00:00.000Z')
  for(const text of ['普通闲聊','machine learning','Mac 在忙','@machine','@macOS','someone@mac','提到 @mac','请 @mac 看看'])
    await post(text)
  await post('@mac 自己说话','mac')
  await post('@mac 无法识别的旧身份','unknown')
  assert.equal(schedule.submits.length,0)
  await post('小罗(mac)，看到回一句')
  assert.equal(schedule.submits.length,1)
  assert.equal(schedule.submits[0].id,task.id)
  assert.match(schedule.submits[0].text,/#\d+ server-lead 指名找你/)
  assert.doesNotMatch(schedule.submits[0].text,/看到回一句/)
  advance(4999)
  await post('@mac 还在同一窗口')
  assert.equal(schedule.submits.length,1)
  advance(1)
  await post('  ＠MAC：你好','server')
  assert.equal(schedule.submits.length,2)
  advance(60000)
  room.allow(false)
  await post('@mac after revoke')
  room.allow(true)
  advance(600000)
  await post('mac：继续')
  assert.equal(schedule.submits.length,3)
  await dispose()
  assert.equal(schedule.tasks.size,0,'only a new, unchanged plugin reminder is removed')
  room.allow(true)
  await post('@mac after dispose')
  assert.equal(schedule.submits.length,3)
})

test('wake is opt-in and missing schedule does not break the room',async t=>{
  assert.equal(Config({}).wakeSession,'')
  for(const options of [{config:{wakeSession:''}}, {config:{wakeSession:'  '}}, {schedule:null}]){
    const {link,room,post,schedule}=await setup(t,options)
    room.allow(true)
    await post('@mac hello')
    assert.equal(link.status().state,'online')
    assert.equal(room.status().waking,false)
    assert.equal(schedule?.tasks.size??0,0)
  }
})

test('custom aliases are literal, anchored and remain enabled even if the assistant never replies',async t=>{
  const {room,schedule,post,advance}=await setup(t,{config:{role:'server-lead',wakeNames:'小云, srv.1'}})
  room.allow(true)
  await post('@srvX1 hello','mac')
  await post('@server-lead hello','mac')
  await post('@小云 hello','server')
  assert.equal(schedule.submits.length,0)
  for(const text of ['@小云 看看','@srv.1 hi','小罗（小云），请回复','@小云','@小云 加一次']){
    await post(text,'mac')
    advance(60000)
  }
  assert.equal(schedule.submits.length,5)
  assert.equal(room.status().turns,60)
})

test('a revoked grant cannot submit after an asynchronous lookup, even if renewed',async t=>{
  const {room,schedule,post}=await setup(t)
  const view=schedule.view
  const {promise,resolve}=Promise.withResolvers()
  schedule.view=async params=>{await promise;return view(params)}
  room.allow(true)
  await post('@mac 等待')
  room.allow(false)
  room.allow(true)
  resolve()
  await new Promise(setImmediate)
  assert.equal(schedule.submits.length,0)
})

test('preserve old duty tasks, reused reminders and reminders modified by their owner',async t=>{
  const schedule=fakeSchedule()
  const legacy=await schedule.create({title:'xiaoluo-room 值班',prompt:'existing',target:{kind:'session',sessionId:'sess-1'},
    timing:{kind:'at',at:'2099-01-01T00:00:00.000Z'}})
  const first=await setup(t,{schedule})
  const owned=[...schedule.tasks.values()].find(task=>task.id!==legacy.id)
  const second=await setup(t,{schedule})
  assert.equal(schedule.tasks.size,2)
  await second.dispose()
  assert.equal(schedule.tasks.get(owned.id),owned)
  owned.target={kind:'session',sessionId:'another-session'}
  first.room.allow(true)
  await first.post('@mac hello')
  assert.equal(schedule.submits.length,0)
  await first.dispose()
  assert.deepEqual([...schedule.tasks.values()],[legacy,owned])
})

test('opt-in group notices retry busy inboxes without forwarding the body or duplicating a notice',async t=>{
  const schedule=fakeSchedule(),submit=schedule.submit
  let count=0
  schedule.submit=async(...args)=>{
    if(!count++)throw Object.assign(Error('busy'),{code:'SOURCE_TASK_BUSY'})
    return submit(...args)
  }
  const {post}=await setup(t,{config:{groupWake:true},schedule})
  await post('group text')
  await until(()=>schedule.submits.length===1)
  assert.equal(count,2)
  assert.match(schedule.submits[0].text,/仅通知/)
  assert.doesNotMatch(schedule.submits[0].text,/group text/)
})
