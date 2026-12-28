import test from 'node:test'
import assert from 'node:assert/strict'
import {meeting,waker} from '../index.js'

const settle=()=>new Promise(setImmediate)

async function setup(t,{paused=false}={}) {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000})
  let listener,changed,dispose,views=0,creates=0,task
  const sent=[],messages=[]
  const link={
    status:()=>({state:'online',role:'mac',protocol:'room/1',generation:'one',cursor:messages.at(-1)?.id??0,messages}),
    onMessage(fn){listener=fn;return ()=>{listener=null}}
  }
  const room=meeting(link)
  const schedule={
    async list(){return {items:task?[task]:[],total:task?1:0}},
    async create({title,target,timing,prompt}){
      creates++
      return task={id:'1',title,target,prompt,kind:timing.kind,scheduledAt:timing.at,status:'active'}
    },
    async view({id}){assert.equal(id,'1');views++;return {...task}},
    async submit(id,{text}){assert.equal(id,'1');sent.push(text)},
    async edit(){}
  }
  const ctx={
    get:()=>schedule,effect:fn=>{dispose=fn()},
    on(name,fn){assert.equal(name,'schedule/changed');changed=fn;return ()=>{changed=null}}
  }
  async function start(){await waker(ctx,link,{wakeSession:'sess',groupWake:true},room)}
  await start()
  if(paused){
    task.status='paused'
    await dispose()
    await start()
  }
  t.after(async()=>{await dispose?.()})
  return {
    room,schedule,task,sent,views:()=>views,creates:()=>creates,
    async stop(){await dispose();dispose=null},
    ids:()=>sent.map(text=>Number(text.match(/#(\d+) /)[1])),
    evict:()=>messages.splice(0),
    post(id,text='ordinary'){
      const m={id,who:'server',text,nonce:'message-'+id,t:Date.now()}
      messages.push(m)
      listener(m)
    },
    async change(status){task.status=status;changed?.();await settle()},
    async tick(ms){t.mock.timers.tick(ms);await settle()}
  }
}

test('full busy queue admits a direct invitation before notices without bypassing cooldown',async t=>{
  const {task,post,tick,ids,sent}=await setup(t)
  task.executionActive=true
  for(let i=1;i<=16;i++)post(i)
  post(17,'@mac private body')
  post(18,'@mac still cooling down')
  post(19)
  await settle()
  assert.deepEqual(ids(),[])
  task.executionActive=false
  await tick(1000)
  assert.deepEqual(ids(),[17,...Array.from({length:15},(_,i)=>i+2)])
  assert.match(sent[0],/#17 server 指名找你/)
  assert.doesNotMatch(sent[0],/private body/)
})

test('queue replacement never removes a submission awaiting acknowledgement',async t=>{
  const {schedule,post,ids}=await setup(t)
  const gate=Promise.withResolvers(),submit=schedule.submit
  schedule.submit=async(...args)=>{await submit(...args);await gate.promise}
  post(1)
  await settle()
  for(let i=2;i<=16;i++)post(i)
  post(17,'@mac hello')
  gate.resolve()
  await settle()
  assert.deepEqual(ids(),[1,17,...Array.from({length:14},(_,i)=>i+3)])
})

test('paused task discovered at startup recovers without recreation or replay',async t=>{
  const {room,change,post,ids,creates,views,tick}=await setup(t,{paused:true})
  assert.equal(room.status().waking,false)
  post(1)
  await settle()
  const before=views()
  await tick(59000)
  assert.equal(views(),before)
  await change('active')
  assert.equal(room.status().waking,true)
  assert.equal(creates(),1)
  post(2)
  await settle()
  assert.deepEqual(ids(),[2])
  await change('paused')
  assert.equal(room.status().waking,false)
})

for(const message of ['@mac while paused','ordinary'])
test('a paused message cannot cross a slow lookup or consume the next active cooldown: '+message,async t=>{
  const {room,schedule,change,post,ids,tick}=await setup(t)
  await change('paused')
  assert.equal(room.status().waking,false)
  const gate=Promise.withResolvers(),view=schedule.view
  schedule.view=async args=>{await gate.promise;return view(args)}
  post(1,message)
  await change('active')
  gate.resolve()
  await settle()
  assert.equal(room.status().waking,true)
  post(2,'@mac after resume')
  await settle()
  assert.deepEqual(ids(),[2])
  await tick(4999)
  post(3,'@mac still cooling down')
  await settle()
  assert.deepEqual(ids(),[2])
  await tick(1)
  post(4,'@mac next window')
  await settle()
  assert.deepEqual(ids(),[2,4])
})

test('an invitation at a paused startup does not spend the first active cooldown',async t=>{
  const {room,change,post,ids}=await setup(t,{paused:true})
  post(1,'@mac while paused')
  await settle()
  assert.equal(room.status().waking,false)
  await change('active')
  post(2,'@mac after resume')
  await settle()
  assert.deepEqual(ids(),[2])
})

test('missed events, lookup failures and edited targets disable waking until verified',async t=>{
  const {room,schedule,task,post,tick,ids,change}=await setup(t)
  task.status='paused'
  post(1)
  await settle()
  assert.equal(room.status().waking,false)
  task.status='active'
  await tick(60000)
  assert.equal(room.status().waking,true)
  const view=schedule.view
  schedule.view=async()=>{throw Error('offline')}
  post(2)
  await settle()
  assert.equal(room.status().waking,false)
  schedule.view=view
  task.target.sessionId='elsewhere'
  await change('active')
  assert.equal(room.status().waking,false)
  task.target.sessionId='sess'
  await change('active')
  post(3)
  await settle()
  assert.equal(room.status().waking,true)
  assert.deepEqual(ids(),[3])
})

test('a disabled reminder ignores live traffic without consuming a cooldown or checking each event',async t=>{
  const {room,schedule,change,post,ids,views}=await setup(t)
  const submit=schedule.submit
  schedule.submit=async()=>{throw Object.assign(Error('inactive'),{code:'SOURCE_TASK_INACTIVE'})}
  post(1)
  await settle()
  assert.equal(room.status().waking,false)
  const before=views()
  schedule.submit=submit
  for(let i=2;i<=12;i++)post(i,'@mac while unavailable')
  await settle()
  assert.equal(views(),before)
  assert.deepEqual(ids(),[])
  await change('active')
  post(13,'@mac just resumed')
  await settle()
  assert.deepEqual(ids(),[13])
})

test('a notice that fell out of the readable window while busy is discarded',async t=>{
  const {task,post,tick,evict,ids}=await setup(t)
  task.executionActive=true
  post(1)
  await settle()
  evict()
  task.executionActive=false
  post(2)
  await tick(1000)
  assert.deepEqual(ids(),[2])
})

test('an expired invitation cannot be submitted after a slow lookup',async t=>{
  const {schedule,post,tick,ids}=await setup(t)
  const gate=Promise.withResolvers(),view=schedule.view
  schedule.view=async args=>{await gate.promise;return view(args)}
  post(1,'@mac hi')
  await tick(60000)
  gate.resolve()
  await settle()
  assert.deepEqual(ids(),[])
})

test('a pause while busy drops old notices even if resumed before the retry',async t=>{
  const {room,task,change,post,ids,tick}=await setup(t)
  task.executionActive=true
  post(1)
  await settle()
  await change('paused')
  assert.equal(room.status().waking,false)
  task.executionActive=false
  await change('active')
  assert.equal(room.status().waking,true)
  post(2)
  await tick(1000)
  assert.deepEqual(ids(),[2])
})

test('a pause during lookup invalidates the snapshot and discards queued notices',async t=>{
  const {room,schedule,change,post,ids}=await setup(t)
  const gate=Promise.withResolvers(),view=schedule.view
  schedule.view=async args=>{const snapshot=await view(args);await gate.promise;return snapshot}
  post(1)
  post(2)
  await change('paused')
  gate.resolve()
  await settle()
  assert.equal(room.status().waking,false)
  await change('active')
  post(3)
  await settle()
  assert.deepEqual(ids(),[3])
})

test('an inactive submission disables waking and unknown outcomes are never retried',async t=>{
  const {room,schedule,post,change,ids,tick}=await setup(t)
  const submit=schedule.submit
  schedule.submit=async()=>{throw Object.assign(Error('paused'),{code:'SOURCE_TASK_INACTIVE'})}
  post(1)
  await settle()
  assert.equal(room.status().waking,false)
  await change('active')
  schedule.submit=async(...args)=>{await submit(...args);throw Error('receipt lost')}
  post(2)
  await settle()
  schedule.submit=submit
  await tick(60000)
  post(3)
  await settle()
  assert.deepEqual(ids(),[2,3])
})

test('shutdown during lookup cancels queued work and stops background checks',async t=>{
  const {room,schedule,post,stop,ids,views,tick,change}=await setup(t)
  const gate=Promise.withResolvers(),view=schedule.view
  schedule.view=async args=>{await gate.promise;return view(args)}
  post(1)
  const stopped=stop()
  gate.resolve()
  await stopped
  const before=views()
  await change('active')
  await tick(120000)
  assert.equal(room.status().waking,false)
  assert.deepEqual(ids(),[])
  assert.equal(views(),before)
})
