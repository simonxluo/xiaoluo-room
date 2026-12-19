import {mkdirSync,readFileSync,writeFileSync,renameSync,lstatSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {createPrivateKey,randomUUID,sign} from 'node:crypto'
export const file=join(homedir(),'.dsh','room-state','mac-rate-v1.json')
export async function notify(at,endpoint){
  if(!endpoint)return false
  const url=new URL(endpoint)
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('/'))throw Error('invalid alert endpoint')
  const dir=join(homedir(),'Library','Application Support','XiaoluoRoom'), key=join(dir,'device.pem')
  const a=lstatSync(dir),b=lstatSync(key)
  if(!a.isDirectory()||!b.isFile()||b.nlink!==1||[a,b].some(s=>s.uid!==process.getuid()||(s.mode&0o077)))throw Error('unsafe device key')
  const time=Date.now(),nonce=randomUUID(),body=JSON.stringify({op:'room_limit',at})
  const sig=sign(null,Buffer.from(`xiaoluo-room-v2:mac:${time}:${nonce}:${body}`),createPrivateKey(readFileSync(key))).toString('base64url')
  const res=await fetch(new URL('device',url),{method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
    signal:AbortSignal.timeout(40000),body:JSON.stringify({time,nonce,body,sig})})
  return res.ok && (await res.json()).notified===true
}
export function limiter(now,store,alert){
  let s={times:[],paused:0,manual:false,last:0,notice:'',seen:[]}
  if(store){
    mkdirSync(dirname(store),{recursive:true,mode:0o700})
    try{s=JSON.parse(readFileSync(store,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
    if(!Array.isArray(s.times)||!Array.isArray(s.seen)||!s.times.every(Number.isSafeInteger)||!Number.isSafeInteger(s.paused)||typeof s.manual!=='boolean')throw Error('invalid rate history')
  }
  const save=()=>{if(store){const tmp=store+'.'+randomUUID();writeFileSync(tmp,JSON.stringify(s),{flag:'wx',mode:0o600});renameSync(tmp,store)}}
  function state(){
    const t=now();s.times=s.times.filter(v=>v>t-3600000);s.seen=s.seen.filter(([_,v])=>v>t-60000)
    const pausedUntil=s.paused>t?s.paused:0
    return {manual:s.manual,pausedUntil,used:s.times.length,turns:pausedUntil||s.manual?0:60-s.times.length,lastAlert:s.last,notification:s.notice}
  }
  function reserve(key){
    const st=state(), t=now()
    if(st.manual||st.pausedUntil)return {ok:false,reason:st.manual?'manual':'paused',pausedUntil:st.pausedUntil}
    if(s.seen.some(([k])=>k===key))return {ok:false,reason:'duplicate'}
    if(!st.turns){
      s.paused=t+300000;s.last=t;s.notice='pending';save()
      Promise.resolve().then(()=>alert(t)).catch(()=>false).then(ok=>{if(s.last===t){s.notice=ok?'sent':'unconfirmed';save()}}).catch(()=>console.warn('[room] alert state unavailable'))
      return {ok:false,reason:'hourlyLimit',pausedUntil:s.paused}
    }
    // Reserve before I/O. An unknown delivery may have reached the relay.
    s.times.push(t);s.seen.push([key,t]);save();return null
  }
  return {state,reserve,manual(value){s.manual=value;save()}}
}
