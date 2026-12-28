import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import {checkpoint,message,windowOfMessages,retryMs} from './session.js'
import {meetingWindow} from './src/conversation/meeting-facts.mjs'
import {request,backfill} from './legacy.js'
import { readFileSync, lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'

// No discovery scans or default destination. A configured endpoint is the only peer.
export function endpoint(value) {
  if (!value) return null
  if (/^ssh:\/\/[a-zA-Z0-9][\w.-]{0,126}$/.test(value)) return value
  const u = new URL(value)
  // Loopback plain HTTP is the legacy SSE room on this same machine: no ssh, configured role.
  if (u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname) && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/') return u.href
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/ws' ||
      !(u.protocol === 'wss:' || (u.protocol === 'ws:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)))) throw Error('Invalid room URL')
  return u.href
}
function credential(path) {
  if (!isAbsolute(path)) throw Error('Missing token file')
  const info = lstatSync(path)
  if (!info.isFile() || info.size > 514 || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) throw Error('Private file required')
  const token = readFileSync(path,'utf8').trim()
  if (!/^[!-~]{32,512}$/.test(token)) throw Error('Invalid token')
  return token
}

const {version}=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'))
export function createLink(config) {
  let url=null, state='idle', nextRetry=null, active, retry, stopped=false, attempts=0
  try { url=endpoint(config.url) } catch { state='offline' }
  const local=url?.startsWith('http://'), legacy=!!(local||url?.startsWith('ssh://'))
  const role=legacy && !local?'mac':(config.role??'mac')
  if(url && !['server','mac',...(local?['server-lead']:[])].includes(role)){
    state='offline';url=null
  }
  const saved=checkpoint(config.stateDir,url,role)
  let cursor=url?saved.read():0, persisted=false, dirty=false, saveTimer, gap=null, problem=null
  let stableNonce=false
  let protocol=legacy?'sse/1':'ws/1', messages=[], revision=randomUUID()
  // Local continuity token, distinct from the UI revision. Never persist it
  // across a process restart or reuse it for a rebuilt room.
  let generation=randomUUID()
  function reset(){
    generation=randomUUID()
    cursor=0;messages=[];gap='reset'
  }
  const pending=new Map()
  // Observers fire only for live peer frames after the handshake: staged replay, history
  // backfill and this device's own sends never notify, so a reconnect cannot wake anyone.
  const listeners=new Set()
  function onMessage(fn){ listeners.add(fn); return () => listeners.delete(fn) }
  function status(known){
    return {state,url:url||'',role,nextRetry,revision,generation,version,protocol,cursor,persisted,gap,problem,
      ...(known===revision?{}:{messages:messages.slice()})}
  }
  function flush(){
    clearTimeout(saveTimer);saveTimer=null
    if(dirty){ persisted=saved.write(cursor);dirty=!persisted }
  }
  function changed(){
    revision=randomUUID();dirty=true
    if(!saveTimer){ saveTimer=setTimeout(flush,300);saveTimer.unref() }
  }
  function accept(m) {
    if(!legacy && m.who===role) pending.get(m.nonce)?.ack(m)
    if(m.id<=cursor) return
    if(cursor && m.id!==cursor+1) gap='missing'
    else if(gap==='reset') gap=null
    cursor=m.id;messages.push(m)
    if(messages.length>meetingWindow) messages.shift()
    if(gap==='missing' && messages.length===meetingWindow &&
       cursor-messages[0].id===meetingWindow-1)gap=null
    changed()
    if(m.who!==role) for(const fn of listeners){ try{ fn(m) }catch{} }
  }
  function close(){
    const old=active;active=null
    clearTimeout(retry);retry=null;nextRetry=null
    old?.dispose()
    for(const {finish} of pending.values()) finish(false)
    flush()
  }
  function connect(){
    if(stopped || !url || active) return
    clearTimeout(retry);retry=null;nextRetry=null;state='connecting';problem=null
    let socket,proc,watchdog,stable,cancelBackfill,resolve,handshake=false
    const stage=windowOfMessages()
    const readyResult=new Promise(r=>{resolve=r})
    // An invitation belongs to one live connection. The history generation,
    // unlike this private identity, can survive a clean reconnect.
    const ctx=active={connection:Symbol(),readyResult,dispose(){
      clearTimeout(watchdog);clearTimeout(stable);cancelBackfill?.()
      socket?.terminate();proc?.kill();resolve({ok:false})
    }}
    function fail(reason='network'){
      if(active!==ctx)return
      close();state='offline';problem=reason
      const wait=reason==='network'?retryMs(attempts++):600000
      nextRetry=Date.now()+wait
      retry=setTimeout(connect,wait);retry.unref()
    }
    function watch(ms){
      clearTimeout(watchdog);watchdog=setTimeout(()=>fail(),ms);watchdog.unref()
    }
    function replaced(rows) {
      const cached=new Map(messages.map(m=>[m.id,m]))
      return rows.some(m=>{
        const old=cached.get(m.id)
        return old && (old.t!==m.t || old.who!==m.who || old.text!==m.text || old.nonce!==m.nonce)
      })
    }
    function commit(seq,history){
      if(active!==ctx||state!=='connecting')return
      if(seq<cursor || replaced(stage.list) || (history&&replaced(history.list)))reset()
      const first=history?.first||stage.first
      // Never splice cached rows from one room into an unrelated replay
      // when the overlap has already been lost.
      if(messages.length && first>cursor){
        reset()
        gap='missing'
      }
      const all=new Map()
      for(const m of [...messages,...(history?.list||[]),...stage.list]) all.set(m.id,m)
      if(stage.skipped || history?.skipped || (cursor && first>cursor+1) ||
        (history?.last && stage.first>history.last+1) || (seq>cursor && !stage.last)) gap='missing'
      messages=[...all.values()].sort((a,b)=>a.id-b.id).slice(-meetingWindow)
      cursor=Math.max(seq,stage.last,history?.last||0)
      stage.list.length=0
      changed();flush()
      state='online';watch(90000)
      stable=setTimeout(()=>{attempts=0},30000);stable.unref()
      resolve({ok:true})
      if(config.onOnline) config.onOnline({version,protocol,role})
    }
    watch(22000)
    if(legacy){
      proc=request(url,'events')
      proc.on('error',()=>fail()).on('close',()=>fail(proc.authFailed?'auth':'network'))
      let buf=''
      proc.stdout.setEncoding('utf8').on('data',chunk=>{
        if(active!==ctx)return
        const lines=(buf+chunk).split('\n');buf=lines.pop()
        if(buf.length>131072)return fail()
        for(const line of lines){
          if(active!==ctx)return
          if(line.startsWith(': ping') && state==='online') watch(90000)
          if(!line.startsWith('data: ')) continue
          try {
            const frame=JSON.parse(line.slice(6))
            if(frame.hello===true){
              if(handshake) return fail()
              handshake=true
              stableNonce=frame.stableNonce===true
              if(cursor && stage.first>cursor+(messages.length?0:1)){
                watch(75000)
                cancelBackfill=backfill(url,messages.length?cursor-1:cursor,(history,reason)=>{
                  if(active!==ctx)return
                  // A failed catch-up must not acknowledge a newer replay.
                  if(!history?.first || history.last<stage.first-1)return fail(reason)
                  commit(stage.last,history)
                })
              } else commit(stage.last)
            }else{
              const m=message(frame,true)
              if(!m){gap='missing';continue}
              if(state==='connecting'){stage.add(m);if(!handshake)watch(22000)}
              else {watch(90000);accept(m)}
            }
          }catch{return fail()}
        }
      })
      return
    }
    try{
      const token=credential(config.tokenFile)
      // Include a single overlap on reconnect to detect reused sequence IDs.
      const since=Math.max(0,cursor-(messages.length?1:meetingWindow))
      socket=new WebSocket(url+'?since='+since,{
        headers:{Authorization:'Bearer '+token,'X-Room-Protocol':'2','X-Room-Window':String(meetingWindow)},
        handshakeTimeout:12000,maxPayload:65536,perMessageDeflate:false,followRedirects:false
      })
      ctx.socket=socket
      socket.on('unexpected-response',(_req,res)=>{
        res.resume();fail([401,403].includes(res.statusCode)?'auth':'network')
      })
      socket.on('error',()=>fail()).on('close',()=>fail()).on('ping',()=>{
        if(active===ctx&&state==='online')watch(90000)
      })
      socket.on('message',data=>{
        if(active!==ctx)return
        try{
          const frame=JSON.parse(data.toString())
          if(frame.type==='ready' && !handshake && Number.isSafeInteger(frame.seq) && frame.seq>=0){
            handshake=true
            if(frame.role!==undefined && frame.role!==role) return fail('identity')
            if(frame.protocol!==undefined && (frame.protocol!==2 || frame.role!==role))return fail('protocol')
            protocol=frame.protocol===2?'ws/2':'ws/1'
            if(stage.last>frame.seq) return fail('protocol')
            // Even when a cold snapshot includes the tail, a lower sequence
            // means the old since may have hidden the start of a rebuilt room.
            if((frame.seq<cursor || replaced(stage.list)) && since>0){
              reset();changed();return fail()
            }
            commit(frame.seq)
          }else if(frame.type==='message'){
            const m=message(frame)
            if(!m)return fail('protocol')
            if(handshake){accept(m);watch(90000)}
            else if(m.id>stage.last){stage.add(m);watch(22000)}
          }else fail()
        }catch{fail()}
      })
    }catch{fail('config')}
  }

  function probe(){
    if(!url || stopped)return Promise.resolve({ok:false})
    if(state==='online')return Promise.resolve({ok:true})
    if(!active){
      if(problem && problem!=='network' && nextRetry>Date.now())return Promise.resolve({ok:false})
      connect()
    }
    return active?.readyResult||Promise.resolve({ok:false})
  }
  async function send(text,onConfirmed){
    if(state!=='online'||typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>8192||
       (legacy&&text.trim().length>4000)||pending.size>=4) return {ok:false}
    text=text.trim()
    return new Promise(resolve=>{
      const nonce=randomUUID(), ctx=active
      let child
      const finish=(ok,m)=>{
        if(!pending.delete(nonce))return
        clearTimeout(timer);child?.kill();resolve({ok})
        if(ok && m)onConfirmed?.(m)
      }
      const timer=setTimeout(()=>finish(false),15000)
      pending.set(nonce,{finish,ack:m=>finish(m.text===text,m)})
      try{
        if(legacy){
          child=request(url,'messages',JSON.stringify({who:role,text,...(stableNonce?{nonce}:{})}))
          let buf=''
          child.stdout.setEncoding('utf8').on('data',d=>{if(buf.length<65536)buf+=d})
          child.on('error',()=>finish(false)).on('close',code=>{
            try{const m=message(JSON.parse(buf));finish(ctx===active&&code===0&&m?.who===role&&m.text===text,m)}
            catch{finish(false)}
          })
        }else ctx.socket.send(JSON.stringify({type:'send',nonce,text}),err=>{if(err)finish(false)})
      }catch{finish(false)}
    })
  }
  return {status,probe,send,onMessage,get connection(){return active?.connection},
    start(){if(!retry)connect()},stop(){stopped=true;close();state='idle'}}
}
