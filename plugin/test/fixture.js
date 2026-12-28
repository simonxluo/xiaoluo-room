import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createLink} from '../link.js'
import {meetingWindow} from '../src/conversation/meeting-facts.mjs'

export async function until(fn){
  for(let i=0;i<500;i++){if(fn())return;await wait(5)}
  assert.fail('timed out waiting for room state')
}

// Deterministic polling peer. No process, port, remote credentials or network.
export function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-test-')))
  const waiting=new Set(),links=[]
  let entries=[],epoch=randomUUID()
  const room={dir,waiting,requests:[]}
  const cursor=()=>entries.at(-1)?.id??0
  const resume=err=>{for(const fn of waiting)fn(err)}
  room.post=(who,text,nonce=randomUUID())=>{
    const m={id:cursor()+1,t:Date.now(),who,text,nonce}
    entries.push(m)
    resume()
    return m
  }
  room.trim=()=>{entries=entries.slice(-2)}
  room.reset=()=>{epoch=randomUUID();entries=[];resume()}
  room.disconnect=()=>resume(Error('lost connection'))
  room.call=role=>async (data,signal)=>{
    signal.throwIfAborted()
    room.requests.push({role,...data})
    if(data.op==='chatSend')return room.post(role,data.text,data.nonce)
    assert.equal(data.op,'chatPoll')
    const {since}=data
    if(data.wait!==false && data.epoch===epoch && since===cursor()){
      await new Promise((resolve,reject)=>{
        const abort=()=>done(signal.reason)
        function done(error){
          waiting.delete(done)
          signal.removeEventListener('abort',abort)
          if(error)reject(error)
          else resolve()
        }
        waiting.add(done)
        signal.addEventListener('abort',abort,{once:true})
      })
    }
    const reset=!!data.epoch && data.epoch!==epoch || since>cursor()
    const rows=entries.filter(m=>reset || m.id>since)
    const messages=reset || !data.epoch ? rows.slice(-meetingWindow) : rows.slice(0,meetingWindow)
    return {epoch,cursor:messages.at(-1)?.id??cursor(),messages,gap:reset || messages[0]?.id>since+1}
  }
  room.open=(role,call=room.call(role))=>{
    const link=createLink({role,call,stateDir:dir})
    links.push(link)
    link.start()
    return link
  }
  t.after(()=>{
    for(const link of links)link.stop()
    rmSync(dir,{force:true,recursive:true})
  })
  return room
}
