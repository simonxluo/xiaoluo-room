import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {checkpoint,message,page,replaced,retryMs} from './session.js'
import {meetingProtocol as protocol,meetingWindow} from './src/conversation/meeting-facts.mjs'
import {env} from './src/env.mjs'

const version=env.version
const invalidPage=Error('invalid chat snapshot')

// The configured bridge supplies the authenticated call. Neither authorship
// nor transport credentials come from the panel or model.
export function createLink({role,call,stateDir,onOnline}) {
  if(!['mac','server'].includes(role) || typeof call!=='function')throw Error('invalid chat binding')
  const saved=checkpoint(stateDir,role)
  let {epoch,cursor}=saved.read()??{epoch:null,cursor:0}
  let state='idle',problem=null,nextRetry=null,active,retry,stopped=false,attempts=0
  let messages=[],revision=randomUUID(),generation=randomUUID(),gap=null
  let persisted=!!epoch,saveTimer,pending=0
  const listeners=new Set(),receipts=new Map()
  // A local group notice references a readable ID. Either the ordered poll
  // or the signed receipt may arrive first. Never notify on only one of them.
  function afterReceipt(row,notify){
    const publish=m=>{
      if(m?.who!==role || m.nonce!==row.nonce || m.text!==row.text || m.t!==row.t)return
      try{notify(m)}catch{/* The write already succeeded. */}
    }
    if(row.id<=cursor)return publish(messages.find(m=>m.id===row.id))
    receipts.set(row.id,publish)
    if(receipts.size>meetingWindow)receipts.delete(receipts.keys().next().value)
  }
  function onMessage(fn){listeners.add(fn);return ()=>listeners.delete(fn)}
  function status(known){
    return {state,role,nextRetry,revision,generation,version,protocol,cursor,persisted,gap,problem,
      ...(known===revision?{}:{messages:messages.slice()})}
  }
  function flush(){
    clearTimeout(saveTimer);saveTimer=null
    if(epoch && !persisted)persisted=saved.write(epoch,cursor)
  }

  // Every new connection starts with a bounded snapshot. Only a contiguous
  // increment on the same live connection is allowed to wake a participant.
  function commit(data,initial){
    const restart=!!epoch && (data?.epoch!==epoch || data.cursor<cursor)
    const packet=page(data,initial||restart?0:cursor)
    if(!packet)throw invalidPage
    const {rows}=packet
    const reset=restart || replaced(messages,rows)
    const changed=initial || reset || packet.cursor!==cursor
    if(!changed)return false
    const added=rows.filter(m=>m.id>cursor)
    const missing=rows.some((m,i)=>i>0 && m.id!==rows[i-1].id+1) ||
      (cursor>0 && added.length>0 && added[0].id>cursor+1) ||
      (packet.gap && (!initial || rows.length<meetingWindow))
    const live=!initial && !reset && !missing
    if(reset || missing)generation=randomUUID()
    messages=live?messages.concat(added).slice(-meetingWindow):rows
    gap=reset?'reset':missing?'missing':null
    if(epoch!==packet.epoch || cursor!==packet.cursor)persisted=false
    epoch=packet.epoch;cursor=packet.cursor
    revision=randomUUID()
    if(initial)flush()
    else if(!saveTimer){saveTimer=setTimeout(flush,300);saveTimer.unref()}
    if(!live)receipts.clear()
    else for(const m of added){
      const publish=receipts.get(m.id)
      if(publish){receipts.delete(m.id);publish(m)}
      if(m.who===role)continue
      for(const fn of listeners){try{fn(m)}catch{/* A failed observer cannot replay the batch. */}}
    }
    return true
  }

  function close(){
    const old=active;active=null
    receipts.clear()
    clearTimeout(retry);retry=null;nextRetry=null
    old?.controller.abort()
    old?.ready.resolve({ok:false})
    flush()
  }
  async function poll(ctx){
    const {signal}=ctx.controller
    for(let initial=true;active===ctx;initial=false){
      const request=initial?{op:'chatPoll',since:0,wait:false}:{op:'chatPoll',since:cursor,epoch}
      const start=performance.now()
      const data=await call(request,signal)
      if(active!==ctx)return
      const changed=commit(data,initial)
      if(initial){
        state='online'
        ctx.ready.resolve({ok:true})
        onOnline?.({version,protocol,role})
      }else{
        attempts=0
        // A bridge replacing a poll can return early. Avoid a tight idle loop.
        const remaining=env.timing.firstPollMs-(performance.now()-start)
        if(!changed && remaining>0)await delay(remaining,undefined,{signal,ref:false})
      }
    }
  }
  function connect(){
    if(stopped || active)return
    clearTimeout(retry);retry=null;nextRetry=null;state='connecting';problem=null
    const ctx=active={connection:Symbol(),controller:new AbortController(),ready:Promise.withResolvers()}
    void poll(ctx).catch(error=>{
      if(active!==ctx)return
      close();state='offline'
      problem=error===invalidPage?'protocol':[401,403].includes(error?.status)?'auth':'network'
      const wait=retryMs(attempts++)
      nextRetry=Date.now()+wait
      retry=setTimeout(connect,wait);retry.unref()
    })
  }
  async function probe(){
    if(stopped)return {ok:false}
    if(state==='online')return {ok:true}
    connect()
    return active.ready.promise
  }
  async function send(text,onConfirmed){
    if(state!=='online' || typeof text!=='string' || !text.trim() ||
        Buffer.byteLength(text)>8192 || pending>=4)return {ok:false}
    const ctx=active,round=generation,nonce=randomUUID(),before=cursor
    const signal=AbortSignal.any([ctx.controller.signal,AbortSignal.timeout(15000)])
    pending++
    try{
      text=text.trim()
      // Never retry an ambiguous send. Display comes from the ordered poll,
      // while the sender's receipt must match this exact authenticated write.
      const row=message(await call({op:'chatSend',nonce,text},signal))
      if(signal.aborted || ctx!==active || round!==generation || row?.who!==role ||
          row.id<=before || row.nonce!==nonce || row.text!==text)return {ok:false}
      if(onConfirmed)afterReceipt(row,onConfirmed)
      return {ok:true}
    }catch{return {ok:false}}
    finally{pending--}
  }
  return {status,probe,send,onMessage,get connection(){return active?.connection},
    start(){if(!retry)connect()},stop(){stopped=true;close();state='idle'}}
}
