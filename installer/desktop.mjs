// One-shot Desktop migration. No server, incoming command listener or scheduled restart.
import {existsSync,lstatSync,realpathSync,readFileSync,writeFileSync,renameSync,
  readdirSync,unlinkSync,chmodSync,mkdirSync,mkdtempSync,openSync,closeSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,join,resolve,isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
import {spawn,execFileSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {parseDocument,isScalar,isSeq} from 'yaml'
import {workerVersion} from '../plugin/src/protocol.mjs'
import {isDeepStrictEqual} from 'node:util'

const self=fileURLToPath(import.meta.url)
const idPattern=/^[a-f0-9]{32}$/
const fresh=()=>randomBytes(16).toString('hex')
const read=p=>readFileSync(p,'utf8')
function check(ok,message){if(!ok)throw Object.assign(Error(message),{safe:true})}
function local(p,dir=false) {
  const st=lstatSync(p)
  check(st.uid===process.getuid() && !(st.mode&0o022) && realpathSync(p)===p &&
    (dir?st.isDirectory():st.isFile() && st.nlink===1),'unsafe local file or directory')
  return st
}
function save(p,body) { writeFileSync(p,body,{flag:'wx',mode:0o600,flush:true}) }
function yaml(text) {
  const doc=parseDocument(text,{logLevel:'silent',strict:true})
  check(isSeq(doc.contents)&&!doc.errors.length,'invalid profile YAML')
  return doc
}
// Cordis reconciles live entries by id. Changing only the module path
// retains the old fiber. Swap ids in the SAME row so removal precedes
// activation, including on rollback. Configuration and pairing are stable.
const slots=['xiaoluo-room','xiaoluo-room-next']
function receiver(doc) {
  const rows=[]
  for(const patch of doc.contents.items){
    check(!slots.includes(patch?.get?.('id')),'ambiguous receiver override')
    const inserts=patch?.get?.('insert')
    if(isSeq(inserts)) for(const row of inserts.items)
      if(slots.includes(row?.get?.('id')))rows.push(row)
  }
  check(rows.length===1 && !rows[0].get('disabled'),'expected one enabled standalone Desktop receiver')
  return rows[0]
}
// Only replace the id and name scalars. Preserve comments, !!js expressions, permissions,
// the actual active IM adapter and all private settings, even on JSON profiles.
export function migrate(text,entry) {
  const doc=yaml(text), row=receiver(doc), name=row.get('name',true)
  check(isScalar(name)&&isAbsolute(name.value)&&name.value.endsWith('/src/plugin.mjs') &&
    ['PLAIN','QUOTE_DOUBLE','QUOTE_SINGLE'].includes(name.type),'unrecognized receiver entry')
  const config=row.get('config')?.toJSON()
  check(config && ['state','root','workspace','output','client'].every(k=>typeof config[k]==='string' && isAbsolute(config[k])) &&
    typeof config.endpoint==='string' && config.endpoint.startsWith('https://'),'incomplete receiver settings')
  const id=row.get('id',true), original=name.value
  check(isScalar(id) && !id.anchor && !name.anchor &&
    ['PLAIN','QUOTE_DOUBLE','QUOTE_SINGLE'].includes(id.type),'ambiguous receiver id')
  const next=slots.find(slot=>slot!==id.value)
  let updated=text
  const fields=[[id,next],[name,entry]].sort(([a],[b])=>b.range[0]-a.range[0])
  for(const [field,value] of fields){
    const [start,end]=field.range
    updated=updated.slice(0,start)+JSON.stringify(value)+updated.slice(end)
    field.value=value
  }
  const after=yaml(updated)
  check(receiver(after).get('id')===next && receiver(after).get('name')===entry && isDeepStrictEqual(doc.toJS(),after.toJS()),'unrelated profile changes')
  return {updated,original,config}
}

export function busy(state) {
  return readdirSync(state).some(n=>/^(?:pending-)?[a-f0-9]{32}-\d+\.json$/.test(n))
}
function atomic(file,expected,text,mode) {
  const tmp=file+'.room-'+fresh()
  save(tmp,text)
  try {
    chmodSync(tmp,mode)
    local(file)
    check(read(file)===expected,'profile changed concurrently, refusing overwrite')
    renameSync(tmp,file)
  } finally {if(existsSync(tmp))unlinkSync(tmp)}
}
function locked(files,fn) {
  const paths=[]
  try{
    for(const file of files){
      save(file+'.lock',process.pid+'\n')
      paths.push(file+'.lock')
    }
    return fn()
  }finally{for(const p of paths.reverse())unlinkSync(p)}
}
function snapshot(profile,backup) {
  const sources=['package.json','cordis.patch.yml','pnpm-lock.yaml'].map(n=>[n,join(profile,n)])
  const pkg=join(profile,'node_modules','dsh-xiaoluo-room')
  if(existsSync(pkg)) {
    const base=realpathSync(pkg)
    sources.push(['meeting.yml',join(base,'cordis.patch.yml')])
  }
  for(const [key,path] of sources){
    local(path)
    save(join(backup,key),readFileSync(path))
  }
  return ()=>sources.every(([k,p])=>readFileSync(join(backup,k)).equals(readFileSync(p)))
}
function sameReceiver(a,b) {
  if(a===b)return true
  if(!existsSync(a)||!existsSync(b))return false
  const files=readdirSync(dirname(b)).filter(k=>k.endsWith('.mjs'))
  return files.includes('plugin.mjs') && files.every(k=>{
    const old=join(dirname(a),k)
    return existsSync(old) && readFileSync(old).equals(readFileSync(join(dirname(b),k)))
  })
}
export async function switchWhenIdle({profile,state,entry,backup,job,armed=()=>{},wait=sleep,
                                      version=workerVersion,idleChecks=360,quiet=8,healthChecks=105}) {
  const file=join(profile,'cordis.patch.yml'), mode=local(file).mode&0o777
  const lockFiles=[join(profile,'package.json'),file]
  const before=read(file),{updated,original,config}=migrate(before,entry)
  check(config.state===state,'state directory mismatch')
  if(sameReceiver(original,entry))return 'already-selected'
  const marker=join(state,'desktop-upgrade.pending'), nonce=fresh()
  const ready=join(state,'desktop-ready-'+nonce)
  const healthy=()=>{
    try { return existsSync(ready) && read(ready)===version && read(file)===updated }
    catch { return false }
  }
  const current=job && join(state,job+'-0.json')
  if(job) {
    check(idPattern.test(job),'invalid job')
    local(current)
    const record=JSON.parse(read(current))
    check(record.id===job && record.step===0 && record.phase==='started' && record.expires>Date.now(),'installation job not active')
  }
  const unchanged=snapshot(profile,backup)
  save(join(backup,'next.yml'),updated)
  save(marker,nonce)
  try {
    armed()
    let silence=0
    for(let i=0;i<idleChecks;i++) {
      if(!busy(state)){ if(++silence>=quiet) break }
      else silence=0
      await wait(1000)
    }
    if(silence<quiet)return 'deferred-busy'
    if(job)check(!existsSync(join(state,'pending-'+job+'-0.json.review')),'unconfirmed installation task')
    locked(lockFiles,()=>{
      check(unchanged() && !busy(state),'busy or profile changed')
      atomic(file,before,updated,mode)
    })
    for(let i=0;i<healthChecks;i++) {
      await wait(1000)
      if(healthy())return 'verified'
    }
    // Never roll back over someone else's edit, or through a new running job.
    for(let i=0;i<60;i++){
      if(healthy())return 'verified'
      if(!busy(state)){
        try{
          locked(lockFiles,()=>{
            check(!busy(state),'new work active')
            atomic(file,updated,before,mode)
          })
          return 'restored'
        }catch(e){if(e.code!=='EEXIST')throw e}
      }
      await wait(1000)
    }
    return 'manual-review'
  } finally {
    if(existsSync(marker)&&read(marker)===nonce)unlinkSync(marker)
    if(existsSync(ready))unlinkSync(ready)
  }
}

// Only for a first install. Never run a package manager over a linked
// bundle or an old standalone receiver during a remote self-upgrade.
export function freshTarget(profile,source) {
  check(/^[a-f0-9]{40}$/.test(source),'missing pinned release commit')
  const pkg=JSON.parse(read(join(profile,'package.json')))
  const bundle='dsh-xiaoluo-room'
  check(!pkg.dependencies?.[bundle] && !pkg.devDependencies?.[bundle] &&
    !pkg.dsh?.profile?.bundles?.includes(bundle) && !existsSync(join(profile,'node_modules',bundle)) &&
    !read(join(profile,'cordis.patch.yml')).includes('xiaoluo-room'),'existing installation detected')
  return 'git+https://github.com/simonxluo/xiaoluo-room.git#'+source+'&path:/plugin'
}

async function main(args) {
  process.umask(0o077)
  check(process.platform==='darwin' && process.getuid()!==0,'run as the macOS Desktop user')
  const home=homedir(),base=resolve(process.env.DSH_HOME||join(home,'.dsh'))
  const profile=join(base,'profiles','desktop')
  const state=join(home,'Library','Application Support','XiaoluoRoom')
  const root=dirname(dirname(self)), entry=join(root,'plugin','src','plugin.mjs')
  for(const dir of [base,profile,root])local(dir,true)
  if(args.length===1 && args[0]==='--fresh') {
    check(!existsSync(join(state,'receiver.sqlite')),'existing receiver detected')
    const spec=freshTarget(profile,read(join(root,'commit.txt')).trim())
    execFileSync('dsh',['plugin','--profile','desktop','add',spec,'--ignore-scripts'],{stdio:'inherit'})
    const manifest=JSON.parse(read(join(profile,'node_modules','dsh-xiaoluo-room','package.json')))
    check(manifest.version===workerVersion && manifest.name==='dsh-xiaoluo-room','installation requires verification')
    console.log('Package installed. Pairing and task execution remain disabled by default.')
    return
  }
  local(state,true)
  check(!(lstatSync(state).mode&0o077),'pairing directory must be private')
  if(args.length===1&&args[0]==='--enable-manager'){
    check(base===join(home,'.dsh'),'default Desktop home required')
    return (await import('./manager.mjs')).manager(args[0])
  }
  const [action,job]=args
  check(!args.length || args.length===2 && ['--after-job','--guard'].includes(action)&&idPattern.test(job),'invalid installer arguments')
  const {config,original}=migrate(read(join(profile,'cordis.patch.yml')),entry)
  check(config.state===state && existsSync(config.client) && existsSync(config.root) &&
    existsSync(resolve(dirname(config.client),'../../../plugin-src/host/harness-connection.mjs')),'check active pairing and IM adapter')
  local(original)
  local(entry)
  check(JSON.parse(read(join(root,'plugin','package.json'))).version===workerVersion,'version mismatch')
  await import('../plugin/src/plugin.mjs')
  if(sameReceiver(original,entry)){
    console.log('Same receiver already selected. Verify running version via the server.')
    return
  }
  if(action==='--after-job'){
    // Independent, bounded rollback monitor must be armed BEFORE returning
    // control to the task whose own journal prevents the switch.
    const log=openSync(join(root,'upgrade.log'),'ax',0o600)
    const child=spawn(process.execPath,[self,'--guard',job],{detached:true,cwd:root,stdio:['ignore',log,log,'ipc']})
    closeSync(log)
    await new Promise((resolve,reject)=>{
      child.once('error',reject)
      child.once('exit',()=>reject(Object.assign(Error('monitor stopped before backup, see upgrade.log'),{safe:true})))
      child.once('message',msg=>msg==='armed'?resolve():reject(Error('invalid guard response')))
    })
    child.disconnect()
    child.unref()
    console.log('Backup verified. Waiting for the task receipt and an idle receiver. Check signed version separately.')
    return
  }
  const backup=mkdtempSync(join(root,'backup-'))
  const result=await switchWhenIdle({profile,state,entry,backup,job,armed(){
    if(action==='--guard')process.send('armed')
  }})
  console.log(workerVersion,result)
  if(!['already-selected','verified'].includes(result))process.exitCode=1
}

if(process.argv[1]&&realpathSync(process.argv[1])===self)
  main(process.argv.slice(2)).catch(e=>{
    console.error('Desktop update stopped:',e.safe?e.message:e.code||'check local installation')
    process.exitCode=1
  })
