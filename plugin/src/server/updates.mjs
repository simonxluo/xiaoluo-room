import {env} from '../env.mjs';
import {randomUUID} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {hash,requireThat as check} from '../utils.mjs'
import {newer,official,versionOK} from '../update-release.mjs'

export function catalog(root){
  if(!root)return null
  const file=sha=>join(root,sha+'.tgz')
  return {
    current(){
      const r=official(JSON.parse(readFileSync(join(root,'current.json'),'utf8')))
      check(statSync(file(r.sha256)).size===r.size)
      return r
    },
    bundle(r){
      const bytes=readFileSync(file(official(r).sha256))
      check(bytes.length===r.size&&hash(bytes)===r.sha256)
      return bytes.toString('base64')
    }
  }
}
// This interface is separate from owner(data), room tools, chat and job grants.
// A signed manager check-in never makes a disconnected receiver appear online.
export function updates(q,source,receiver){
  const key='desktop-update-v1'
  let manager=null
  const connected=()=>manager&&q.now()-manager.at<env.timing.managerFreshMs
  const busy=q.jobs.busyForUpdate
  const save=x=>q.set(key,JSON.stringify(x))
  const device=()=>hash(q.setting('mac')||'').slice(0,12)
  const pending=r=>r&&['waiting','installing','checking'].includes(r.state)
  const ready=(w,r)=>w?.mode==='host' && w.executorReady===true && w.version===r.release.version
  function current(){
    const r=JSON.parse(q.setting(key)||'null')
    if(!r||r.device!==device())return null
    if(pending(r)&&q.now()>=r.until){
      r.state=r.state==='waiting'?'expired':'unknown'
      save(r)
    }
    return r
  }
  function published(){
    try{return source?.current()}catch{return null}
  }
  function info(release=published()){
    const r=current(),w=receiver()
    return {server:env.version,mac:w?.version||null,executor:!!w?.executorReady,
      paired:!!q.setting('mac'),device:device(),manager:connected()?manager.version:null,
      installed:connected()?manager.installed:null,busy:busy(),latest:release?.version||null,sha256:release?.sha256||null,
      canUpdate:!!(connected()&&w?.mode==='host'&&w.version===manager.installed&&
        newer(release?.version,w.version)&&!pending(r)&&r?.state!=='unknown'),
      request:r?{id:r.id,version:r.release.version,state:r.state,until:r.until}:null}
  }
  function request(data){
    const release=data?.op==='installUpdate'?published():null
    return q.tx(()=>{
      const r=current()
      check(data?.check===true&&data.device===device())
      if(data.op==='cancelUpdate'){
        check(r?.state==='waiting'&&data.request===r.id)
        save({...r,state:'cancelled'})
        return '已取消升级'
      }
      const state=info(release)
      check(data.op==='installUpdate'&&state.canUpdate&&data.from===state.mac&&data.version===state.latest&&
        data.sha256===state.sha256&&data.previous===(r?.id??null))
      save({id:randomUUID(),state:'waiting',device:device(),release,from:data.from,until:q.now()+env.timing.upgradeWaitMs})
      return '已提交，等待 Mac 空闲'
    })
  }
  function exchange(d){
    check(source&&d.op==='desktopUpdate')
    if(d.action==='claim'){
      const release=source.current()
      // File verification is outside the lock. Recheck idleness, device and
      // the exact outstanding release before taking the upgrade lock.
      return q.tx(()=>{
        const r=current()
        check(r?.id===d.id && r?.state==='waiting' && connected() &&
          d.sha256===r.release.sha256 && release.sha256===d.sha256 && release.version===r.release.version &&
          manager.installed===r.from && receiver()?.version===r.from && !busy())
        save({...r,state:'installing',until:q.now()+env.timing.installMs})
        return {accepted:r.id}
      })
    }
    const r=current()
    if(d.action==='check'){
      check(versionOK(d.version)&&versionOK(d.installed))
      manager={version:d.version,installed:d.installed,at:q.now()}
      if(r?.state!=='waiting'||busy())return {idle:true}
      if(d.installed!==r.from||receiver()?.version!==r.from)return {idle:true}
      return {id:r.id,release:r.release}
    }
    check(r&&r.id===d.id)
    if(d.action==='bundle'){
      check(r.state==='waiting')
      return {archive:source.bundle(r.release)}
    }
    if(d.action==='result'){
      check(['failed','restored','unknown','verified','busy'].includes(d.result))
      if(r.state==='waiting')check(d.result==='failed')
      else if(r.state!=='installing'&&r.state!=='unknown')return {closed:true}
      const w=receiver()
      const state=d.result==='verified' && !ready(w,r)?'checking':d.result
      save(state==='checking'?{...r,state,until:q.now()+env.timing.managerFreshMs,confirmed:true}:{...r,state})
      return {closed:true}
    }
    throw Error('Invalid update request')
  }
  return {info,request,exchange,
    observe(w){
      if(!q.setting(key))return
      const r=current()
      // A poll alone cannot prove installation. Keep the signed manager receipt across a timeout.
      if((r?.state==='checking' || (r?.state==='unknown' && r.confirmed)) && ready(w,r))save({...r,state:'verified'})
    },
    locked:()=>['installing','checking'].includes(current()?.state),
    clear(){manager=null;save(null)}
  }
}
