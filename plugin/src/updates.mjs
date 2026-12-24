import {randomUUID} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {hash,requireThat as check} from './utils.mjs'
import {workerVersion} from './protocol.mjs'
import {newer,official,versionOK} from './update-release.mjs'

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
  const connected=()=>manager&&q.now()-manager.at<155000
  const busy=()=>!!(q.one("SELECT 1 FROM jobs WHERE target='mac' AND (state IN ('queued','running') OR (state='unknown' AND result IS NULL)) LIMIT 1")||
    q.one("SELECT 1 FROM approval_log WHERE target='mac' AND ended IS NULL LIMIT 1"))
  const save=x=>q.set(key,JSON.stringify(x))
  const device=()=>hash(q.setting('mac')||'').slice(0,12)
  const pending=r=>r&&['waiting','installing','checking'].includes(r.state)
  function current(){
    const r=JSON.parse(q.setting(key)||'null')
    if(!r||r.device!==device())return null
    if(pending(r)&&q.now()>=r.until){
      r.state=r.state==='waiting'?'expired':'unknown'
      save(r)
    }
    return r
  }
  function info(){
    let release
    try{release=source?.current()}catch{}
    const r=current(),w=receiver()
    return {server:workerVersion,mac:w?.version||null,executor:!!w?.executorReady,
      paired:!!q.setting('mac'),device:device(),manager:connected()?manager.version:null,
      installed:connected()?manager.installed:null,busy:busy(),latest:release?.version||null,sha256:release?.sha256||null,
      canUpdate:!!(connected()&&w?.mode==='host'&&w.version===manager.installed&&
        newer(release?.version,w.version)&&!pending(r)&&r?.state!=='unknown'),
      request:r?{id:r.id,version:r.release.version,state:r.state,until:r.until}:null}
  }
  function request(data){
    return q.tx(()=>{
      const r=current()
      check(data?.check===true&&data.device===device())
      if(data.op==='cancelUpdate'){
        check(r?.state==='waiting'&&data.request===r.id)
        save({...r,state:'cancelled'})
        return '已取消升级'
      }
      const state=info()
      check(data.op==='installUpdate'&&state.canUpdate&&data.from===state.mac&&data.version===state.latest&&
        data.sha256===state.sha256&&data.previous===(r?.id??null))
      const release=source.current()
      check(release.sha256===data.sha256&&release.version===data.version)
      save({id:randomUUID(),state:'waiting',device:device(),release,from:data.from,until:q.now()+1800000})
      return '已提交，等待 Mac 空闲'
    })
  }
  function exchange(d){
    check(source&&d.op==='desktopUpdate')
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
    if(d.action==='claim'){
      check(r.state==='waiting'&&d.sha256===r.release.sha256&&connected()&&manager.installed===r.from&&
        receiver()?.version===r.from&&!busy()&&source.current().sha256===d.sha256)
      save({...r,state:'installing',until:q.now()+600000})
      return {accepted:r.id}
    }
    if(d.action==='result'){
      check(['failed','restored','unknown','verified','busy'].includes(d.result))
      if(r.state==='waiting')check(d.result==='failed')
      else if(r.state!=='installing'&&r.state!=='unknown')return {closed:true}
      const w=receiver()
      const state=d.result==='verified'?(w?.version===r.release.version&&w?.executorReady?'verified':'checking'):d.result
      save({...r,state})
      return {closed:true}
    }
    throw Error('Invalid update request')
  }
  return {info,request,exchange,
    observe(w){
      if(!q.setting(key))return
      const r=current()
      if(r?.state==='checking'&&w?.mode==='host'&&w.executorReady&&w.version===r.release.version)save({...r,state:'verified'})
    },
    locked:()=>['installing','checking'].includes(current()?.state),
    clear(){manager=null;save(null)}
  }
}
