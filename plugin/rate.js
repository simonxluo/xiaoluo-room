import {channel} from 'node:diagnostics_channel'
import {mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {meetingKeys,meetingDefaults,validMeetingPolicy} from './src/room-config.mjs'
export const file=join(homedir(),'.dsh','room-state','mac-rate-v1.json')
export async function notify(at,call){
  const reply=await call({op:'room_limit',at})
  return reply.notified===true ? true : reply.suppressed===true ? 'suppressed' : false
}
export function subscribe(role,room){
  const bus=channel('xiaoluo-room.meeting.v1')
  function sync(event){
    if(event.role!==role)return
    try{if(room.configure(event.policy))event.applied=true}
    catch{console.warn('[room] policy unavailable')}
  }
  bus.subscribe(sync)
  return ()=>bus.unsubscribe(sync)
}
export function limiter(now,store,alert){
  let s={times:[],paused:0,manual:false,last:0,notice:'',seen:[]}
  if(store){
    mkdirSync(dirname(store),{recursive:true,mode:0o700})
    try{s=JSON.parse(readFileSync(store,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
    if(!Array.isArray(s.times)||!Array.isArray(s.seen)||!s.times.every(Number.isSafeInteger)||!Number.isSafeInteger(s.paused)||typeof s.manual!=='boolean')throw Error('invalid rate history')
  }
  // An old process can no longer finish an outstanding notification.
  if(s.notice==='pending')s.notice='unconfirmed'
  const save=()=>{if(store){const tmp=store+'.'+randomUUID();writeFileSync(tmp,JSON.stringify(s),{flag:'wx',mode:0o600});renameSync(tmp,store)}}
  let policy=validMeetingPolicy(s.policy)?Object.freeze(s.policy):meetingDefaults
  function configure(next){
    if(!validMeetingPolicy(next))return false
    if(meetingKeys.every(k=>policy[k]===next[k]))return true
    const previous=s.policy
    s.policy=Object.freeze({...next})
    try{save()}catch(e){s.policy=previous;throw e}
    policy=s.policy
    return true
  }
  function state(){
    const t=now();s.times=s.times.filter(v=>v>t-3600000);s.seen=s.seen.filter(([_,v])=>v>t-policy.duplicateSeconds*1000)
    const pausedUntil=s.paused>t?s.paused:0
    return {policy,manual:s.manual,pausedUntil,used:s.times.length,turns:pausedUntil||s.manual||!policy.assistantReplies?0:Math.max(0,policy.hourlyLimit-s.times.length),lastAlert:s.last,notification:s.notice}
  }
  function reserve(key){
    const st=state(), t=now()
    if(!policy.assistantReplies)return {ok:false,reason:"disabled"}
    if(st.manual||st.pausedUntil)return {ok:false,reason:st.manual?'manual':'paused',pausedUntil:st.pausedUntil}
    if(s.seen.some(([k])=>k===key))return {ok:false,reason:'duplicate'}
    if(!st.turns){
      s.paused=t+policy.pauseMinutes*60000;s.last=t;s.notice=alert?'pending':'local';save()
      if(alert)Promise.resolve().then(()=>alert(t)).catch(()=>'alertUnavailable').then(result=>{
        if(s.last!==t)return
        s.notice=result===true?'sent':['local','suppressed','alertUnavailable'].includes(result)?result:'unconfirmed'
        save()
      }).catch(()=>console.warn('[room] alert state unavailable'))
      return {ok:false,reason:'hourlyLimit',pausedUntil:s.paused}
    }
    // Reserve before I/O. An unconfirmed message may already be stored.
    s.times.push(t);s.seen.push([key,t]);save();return null
  }
  return {state,reserve,configure,policy:()=>policy,manual(value){s.manual=value;save()}}
}
