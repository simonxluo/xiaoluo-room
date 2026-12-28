// Trusted local helper, independent of the room transport. Never accepts chat events.
// Usage: node update-room.mjs stage|activate|auto DIR [verified-main-sha]
import {execFileSync} from 'node:child_process'
import {lstatSync,realpathSync,readFileSync,readlinkSync,renameSync,symlinkSync,
  mkdirSync,mkdtempSync,rmSync,unlinkSync,readdirSync,writeFileSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'

const repo='simonxluo/xiaoluo-room', workflow='.github/workflows/room.yml'
const commit=/^[0-9a-f]{40}$/
function ensure(ok,msg='Update refused'){if(!ok)throw Error(msg)}
function run(bin,args,cwd) {
  return execFileSync(bin,args,{encoding:'utf8',cwd,timeout:120000,stdio:['ignore','pipe','pipe'],
    env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}}).trim()
}
function pathExists(path){
  try {lstatSync(path);return true}catch(e){if(e.code==='ENOENT')return false;throw e}
}
function owned(path){
  const info=lstatSync(path)
  ensure(info.uid===process.getuid() && !info.isSymbolicLink() && !(info.mode&0o022))
  return info
}
function verifyDir(dir){
  ensure(isAbsolute(dir)&&realpathSync(dir)===dir&&owned(dir).isDirectory())
}
// The trusted operator owns DIR. Keep a receipt outside each plugin tree,
// binding the attested commit to the exact installed files, including npm deps.
function digest(folder,sha){
  verifyDir(folder)
  const h=createHash('sha256').update(sha)
  function visit(dir){
    for(const name of readdirSync(dir).sort()){
      const file=join(dir,name),info=owned(file)
      ensure(info.isDirectory()||info.isFile())
      h.update(JSON.stringify([file.slice(folder.length),info.isDirectory(),info.mode&0o777]))
      if(info.isDirectory())visit(file)
      else h.update(createHash('sha256').update(readFileSync(file)).digest())
    }
  }
  visit(folder)
  const pkg=JSON.parse(readFileSync(join(folder,'package.json'),'utf8'))
  ensure(pkg.name==='dsh-xiaoluo-room')
  return h.digest('hex')
}
function staged(dir,sha){
  ensure(commit.test(sha))
  const folder=join(dir,sha),receipt=join(dir,'.verified-'+sha)
  ensure(owned(receipt).isFile() && readFileSync(receipt,'utf8')===digest(folder,sha),'Release integrity check failed')
  return folder
}
// The helper is copied outside the package, so keep the layout check self-contained.
// Accept legacy flat sources and one module directory below src.
const maxArchiveEntries=256
export function validPluginArchive(names){
  if(!names.length || names.length>maxArchiveEntries || new Set(names).size!==names.length)return false
  return names.every(name=>{
    const parts=name.split('/')
    const file=parts.pop()
    if(parts.length && parts[0]!=='src' && parts[0]!=='locale')return false
    if(parts.length>(parts[0]==='src'?2:1))return false
    if(parts.length===2 && !/^[a-z][a-z0-9-]*$/.test(parts[1]))return false
    return file==='' ? parts.length>0 : /^[\w-][\w.-]*$/.test(file)
  })
}
function stage(dir,sha) {
  ensure(commit.test(sha))
  if(pathExists(join(dir,sha)))return staged(dir,sha)
  const runs=JSON.parse(run('gh',['api','repos/'+repo+'/actions/workflows/room.yml/runs?branch=main&event=push&status=success&head_sha='+sha+'&per_page=5']))
  const id=runs.workflow_runs.find(r=>r.head_sha===sha&&r.head_branch==='main'&&r.event==='push'&&r.conclusion==='success')?.id
  ensure(Number.isSafeInteger(id),'No successful build at this commit')
  const scratch=mkdtempSync(join(dir,'.stage-'))
  try {
    run('gh',['run','download',String(id),'-R',repo,'-n','room-plugin','-D',scratch])
    const archive=join(scratch,'room-plugin.tar.gz')
    run('gh',['attestation','verify',archive,'-R',repo,'--source-ref','refs/heads/main','--source-digest',sha,
      '--signer-workflow',repo+'/'+workflow,'--deny-self-hosted-runners'])
    const folder=join(scratch,sha)
    mkdirSync(folder,{mode:0o700})
    const names=run('tar',['-tzf',archive]).split('\n')
    ensure(validPluginArchive(names),'Unexpected plugin archive layout')
    run('tar',['--no-same-owner','--no-same-permissions','-xzf',archive,'-C',folder])
    for(const name of names)ensure(name.endsWith('/')?owned(join(folder,name)).isDirectory():owned(join(folder,name)).isFile())
    digest(folder,sha)
    run('npm',['ci','--no-bin-links','--ignore-scripts','--no-audit','--no-fund'],folder)
    run(process.execPath,['--input-type=module','-e',"import './index.js'"],folder)
    const receipt='.verified-'+sha
    writeFileSync(join(scratch,receipt),digest(folder,sha),{flag:'wx',mode:0o600,flush:true})
    renameSync(join(scratch,receipt),join(dir,receipt))
    renameSync(folder,join(dir,sha))
  } finally { rmSync(scratch,{recursive:true,force:true}) }
  return staged(dir,sha)
}
function swap(dir,sha){
  const tmp=join(dir,'.switch-'+randomUUID())
  symlinkSync(sha,tmp)
  try{renameSync(tmp,join(dir,'current'))}
  finally{if(pathExists(tmp))unlinkSync(tmp)}
}
export function activate(dir,sha) {
  verifyDir(dir)
  staged(dir,sha)
  const path=join(dir,'current')
  if(!pathExists(path)){swap(dir,sha);return 'First install staged. Register current in DSH while idle.'}
  const old=readlinkSync(path)
  staged(dir,old)
  if(old===sha)return 'Already current'
  const hook=join(dir,'control')
  ensure(owned(hook).isFile(),'Local DSH control hook required')
  // Only the local operator chooses how to check idleness and restart this specific profile.
  const check=(task,id)=>run(hook,[task,id],dir)==='ok'
  if(!check('idle',old))return 'Deferred until DSH is idle'
  staged(dir,sha)
  swap(dir,sha)
  try{
    ensure(check('restart',sha)&&check('health',sha))
    return 'Updated and verified'
  }catch{
    staged(dir,old)
    swap(dir,old)
    ensure(check('restart',old)&&check('health',old),'Rollback selected, verify DSH manually')
    throw Error('Update failed, previous release restored')
  }
}
function main([action,dir,pin]){
  process.umask(0o077)
  ensure(['stage','activate','auto'].includes(action)&&dir&&isAbsolute(dir))
  mkdirSync(dir,{recursive:true,mode:0o700})
  verifyDir(dir)
  const lock=join(dir,'.updating')
  mkdirSync(lock)
  try{
    const sha=action==='auto'?run('gh',['api','repos/'+repo+'/commits/main','--jq','.sha']):pin
    ensure(commit.test(sha))
    if(action!=='activate')stage(dir,sha)
    console.log(action==='stage'?'Verified '+sha:activate(dir,sha))
  }finally{rmSync(lock,{recursive:true,force:true})}
}
if(process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{main(process.argv.slice(2))}
  catch(e){console.error(e.code||e.message?.split('\n')[0]?.slice(0,110)||'Update failed');process.exitCode=1}
}
