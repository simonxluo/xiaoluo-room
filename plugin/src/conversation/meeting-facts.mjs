import {channel} from 'node:diagnostics_channel'
import {safeText} from '../domain/privacy.mjs'
import {env} from '../env.mjs'

// The chat snapshot and in-memory display share the same bound.
export const meetingProtocol='room/1'
export const meetingWindow=env.facts.meetingWindow
const bus=channel('xiaoluo-room.meeting-facts.v1')
const meta=({id,who,t})=>({id,who,t})
const entry=m=>({...meta(m),text:m.text})
const toolEntry=m=>({...meta(m),text:safeText(m.text)?m.text:'[敏感内容已隐藏]'})
const offset=value=>Number.isSafeInteger(value)&&value>=0
export const meetingSession=exec=>exec?.agent?.session?.id??exec?.agent?.id

// Only an explicit address at the start is an invitation. A mention in prose,
// an email address or a partial name (e.g. "machine") is not an invitation.
export function invitations(config,role) {
  const normalize = text => text.normalize('NFKC').toLowerCase().trim()
  const names = normalize(config.wakeNames || role).split(',').map(n=>n.trim().replace(/^@/,'')).filter(Boolean)
  const prefixes = names.flatMap(n=>['@'+n,'小罗('+n+')'])
  return text => {
    const s = normalize(text)
    return names.some(n=>s.startsWith(n+":")) || prefixes.some(p=>s.startsWith(p) && (s.length===p.length || /[\s,:!?。、]/u.test(s[p.length])))
  }
}

export function meetingGap({messages,cursor,gap}) {
  if(gap)return gap
  if((messages.at(-1)?.id??0)!==cursor || messages.some((m,i)=>i&&m.id!==messages[i-1].id+1))return 'missing'
  return messages[0]?.id>1?'window':null
}

// No probe, message send, subscription to peer traffic or tool/session cursor.
// The private in-process adapter opts into a bounded copy of untrusted text.
export function meetingFacts(role='server',{includeMessages=false,since,limit,id}={}) {
  const packet={role,includeMessages,since,limit,id,facts:null}
  bus.publish(packet)
  return packet.facts?.protocol===meetingProtocol && packet.facts.role===role ? packet.facts : null
}

export function exposeMeetingFacts(link) {
  const role=link.status().role
  function answer(packet) {
    if(packet?.role!==role)return
    if(packet.facts || packet.ambiguous) {
      packet.ambiguous=true
      packet.facts=null
      return
    }
    const snapshot=link.status()
    const {state,protocol,generation,cursor,messages}=snapshot
    const last=messages.at(-1)
    const facts={role,state,protocol,generation,cursor,count:messages.length,firstId:messages[0]?.id??null,
      latest:last?meta(last):null,gap:meetingGap(snapshot),observedAt:Date.now()}
    if(packet.includeMessages===true) {
      const {id,since,limit=meetingWindow}=packet
      if(!offset(limit)||!limit||limit>meetingWindow || since!==undefined&&!offset(since) ||
        id!==undefined&&(!offset(id)||!id||since!==undefined))return
      if(id!==undefined) {
        const item=messages.find(m=>m.id===id)
        facts.messages=item?[entry(item)]:[]
      }else{
        const start=since===undefined?Math.max(0,messages.length-limit):messages.findIndex(m=>m.id>since)
        facts.messages=start<0?[]:messages.slice(start,start+limit).map(entry)
      }
    }
    packet.facts=facts
  }
  bus.subscribe(answer)
  return ()=>bus.unsubscribe(answer)
}

// tools.execute passes the Agent in the second argument. No identity from
// model-controlled arguments is ever used. Anonymous calls are stateless.
export function meetingReader() {
  const readers=new Map()
  return function read(snapshot,{id,since,generation},exec,size) {
    const {messages,cursor}=snapshot
    const key=meetingSession(exec)
    const session=typeof key==='string'&&key.length>0
    const previous=session?readers.get(key):undefined
    const base={generation:snapshot.generation,cursor,firstId:messages[0]?.id??null}
    const empty=(reason,gap)=>({...base,ok:false,reason,gap,untrustedMessages:[],more:false})
    if(generation!==undefined && generation!==snapshot.generation)return empty('generation-changed','reset')
    if(id!==undefined) {
      if(!offset(id)||!id||since!==undefined)return empty('invalid-range',null)
      const item=messages.find(m=>m.id===id)
      if(!item)return empty(id>cursor?'not-observed':'unavailable',id<base.firstId?'window':'missing')
      return {...base,untrustedMessages:[toolEntry(item)],more:false,gap:meetingGap(snapshot)}
    }
    if(since!==undefined&&!offset(since))return empty('invalid-range',null)
    const changed=previous && (previous.generation!==snapshot.generation || previous.since>cursor)
    const reset=changed || since>cursor
    const after=since>cursor?0:since??(changed?0:previous?.since??0)
    // First read shows the latest page. Positive offsets page forward.
    const start=after?messages.findIndex(m=>m.id>after):Math.max(0,messages.length-size)
    const batch=start<0?[]:messages.slice(start,start+size)
    const last=batch.at(-1)?.id??after
    const more=start>=0 && start+batch.length<messages.length
    if(session && batch.length) {
      readers.delete(key)
      readers.set(key,{generation:snapshot.generation,since:Math.max(last,changed?0:previous?.since??0)})
      // Idle sessions evicted from this small cache resume from the recent page.
      if(readers.size>meetingWindow)readers.delete(readers.keys().next().value)
    }
    return {...base,untrustedMessages:batch.map(toolEntry),since:last,more,gap:reset?'reset':meetingGap(snapshot)}
  }
}
