// Standalone, user-enabled macOS version checker. No shell, model, job queue,
// inbound port, arbitrary URL, plugin name, executable or remote arguments.
import {execFileSync} from 'node:child_process'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {existsSync,lstatSync,readFileSync,writeFileSync,realpathSync,mkdtempSync,
  mkdirSync,renameSync,unlinkSync,rmSync} from 'node:fs'
import {hash,requireThat as check} from '../plugin/src/queue.mjs'
import {workerVersion} from '../plugin/src/protocol.mjs'
import {versionOK,newer,official} from '../plugin/src/update-release.mjs'
import {privateKey,transport} from '../plugin/src/mac.mjs'
import {busy,migrate,switchWhenIdle} from './desktop.mjs'

const self=fileURLToPath(import.meta.url),root=dirname(dirname(self))
const label='io.github.simonxluo.xiaoluo-updates'
const read=p=>readFileSync(p,'utf8')
const save=(p,data)=>writeFileSync(p,data,{mode:0o600,flag:'wx',flush:true})
function local(path,dir=false){
  const st=lstatSync(path)
  check(st.uid===process.getuid()&&!(st.mode&0o022)&&realpathSync(path)===path&&
    (dir?st.isDirectory():st.isFile()&&st.nlink===1),'Unsafe location')
}
export function agentPlist(node,file){
  const xml=v=>v.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(file)}</string><string>--check</string></array>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>\n`
}
function inspect(profile,state){
  const file=join(profile,'cordis.patch.yml')
  local(profile,true);local(file)
  const {original,config}=migrate(read(file),join(root,'plugin/src/plugin.mjs'))
  check(config.state===state)
  local(original)
  const source=join(dirname(original),'protocol.mjs')
  local(source)
  const installed=/export const workerVersion\s*=\s*['"]([0-9.]+)['"]/.exec(read(source))?.[1]
  check(versionOK(installed))
  return {installed,original,endpoint:config.endpoint}
}
export function unpack(base,release,archive){
  official(release)
  check(typeof archive==='string'&&archive.length===4*Math.ceil(release.size/3))
  const bytes=Buffer.from(archive,'base64')
  check(bytes.length===release.size&&hash(bytes)===release.sha256)
  local(base,true)
  const dest=mkdtempSync(join(base,'v'+release.version+'.'))
  try{
    const file=join(dest,'room-desktop.tar.gz')
    save(file,bytes)
    execFileSync('/usr/bin/tar',['-xzf',file],{cwd:dest,timeout:30000,stdio:'ignore'})
    const entry=join(dest,'plugin/src/plugin.mjs')
    local(entry)
    const pkg=JSON.parse(read(join(dest,'plugin/package.json')))
    check(read(join(dest,'commit.txt')).trim()===release.commit&&pkg.name==='dsh-xiaoluo-room'&&pkg.version===release.version)
    return {dest,entry}
  }catch(e){rmSync(dest,{recursive:true,force:true});throw e}
}
export async function cycle({call,profile,state,base,inspectLocal=inspect}){
  const rpc=(action,options={})=>call({op:'desktopUpdate',action,...options})
  const journal=join(state,'version-manager.json')
  async function flush(){
    local(journal)
    const report=JSON.parse(read(journal))
    const ack=await rpc('result',{id:report.id,result:report.result})
    check(ack.closed===true)
    unlinkSync(journal)
  }
  if(existsSync(journal)){await flush();return}
  const before=inspectLocal(profile,state)
  const {id,release}=await rpc('check',{version:workerVersion,installed:before.installed})
  if(!id||busy(state))return
  check(typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id))
  let staged
  try{
    official(release)
    check(newer(release.version,before.installed))
    const {archive}=await rpc('bundle',{id})
    staged=unpack(base,release,archive)
  }catch{
    await rpc('result',{id,result:'failed'})
    return
  }
  const stillCurrent=()=>{
    const c=inspectLocal(profile,state)
    return c.installed===before.installed&&c.original===before.original&&c.endpoint===before.endpoint&&!busy(state)
  }
  try{
    if(!stillCurrent())return
    const ack=await rpc('claim',{id,sha256:release.sha256})
    check(ack.accepted===id)
    save(journal,JSON.stringify({id,result:'unknown'}))
  }finally{
    if(!existsSync(journal))rmSync(staged.dest,{recursive:true,force:true})
  }
  let result='unknown'
  try{
    if(!stillCurrent())result='busy'
    else{
      const backup=mkdtempSync(join(staged.dest,'backup-'))
      const outcome=await switchWhenIdle({profile,state,backup,entry:staged.entry,version:release.version,idleChecks:20})
      if(['verified','restored'].includes(outcome))result=outcome
      if(outcome==='deferred-busy')result='busy'
    }
  }catch{ /* ambiguous local state must never trigger another switch */ }
  const tmp=join(staged.dest,'result.json')
  save(tmp,JSON.stringify({id,result}))
  renameSync(tmp,journal)
  await flush()
}
export async function manager(action){
  process.umask(0o077)
  check(process.platform==='darwin'&&process.getuid()!==0&&Number(process.versions.node.split('.')[0])>=24)
  const home=homedir(),base=join(home,'.dsh/xiaoluo-releases'),profile=join(home,'.dsh/profiles/desktop')
  const state=join(home,'Library/Application Support/XiaoluoRoom')
  const agents=join(home,'Library/LaunchAgents'),plist=join(agents,label+'.plist'),domain='gui/'+process.getuid()
  const control=(...args)=>execFileSync('/bin/launchctl',args,{stdio:'ignore',timeout:15000})
  const pin=join(root,'paired.binding')
  local(base,true);local(root,true);local(state,true)
  check(dirname(root)===base)
  if(action==='--disable-manager'){
    local(plist)
    check(!existsSync(join(state,'version-manager.json'))&&read(plist)===agentPlist(process.execPath,self))
    control('bootout',domain,plist)
    unlinkSync(plist)
    return
  }
  const {endpoint}=inspect(profile,state)
  const call=transport(endpoint,await privateKey(state))
  if(action==='--enable-manager'){
    mkdirSync(agents,{recursive:true,mode:0o700})
    local(agents,true)
    check(!existsSync(plist),'Manager already registered')
    save(pin,call.binding)
    save(plist,agentPlist(process.execPath,self))
    try{control('bootstrap',domain,plist)}catch(e){unlinkSync(plist);throw e}
    console.log('Version manager enabled. Use Room settings to approve a Desktop release.')
    console.log('Manager path:',self)
    return
  }
  check(action==='--check')
  local(pin)
  check(read(pin)===call.binding)
  await cycle({call,profile,state,base})
}
if(process.argv[1]&&realpathSync(process.argv[1])===self)
  manager(process.argv[2]).catch(()=>{console.error('Version check unavailable. Verify the pairing and Desktop profile.');process.exitCode=1})
