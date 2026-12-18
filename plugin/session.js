import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync,renameSync,unlinkSync,lstatSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'

// Persist a receive watermark, never message bodies, credentials, hosts or SSH aliases.
export function checkpoint(dir, url, role) {
  if (!dir) return {read:()=>0,write:()=>false}
  const file=join(dir,createHash('sha256').update(JSON.stringify([url,role])).digest('hex')+'.json')
  function privateDir(){
    mkdirSync(dir,{recursive:true,mode:0o700})
    const d=lstatSync(dir)
    if(!d.isDirectory() || realpathSync(dir)!==resolve(dir) ||
      (process.getuid && (d.uid!==process.getuid() || d.mode & 0o077))) throw Error('private state directory required')
  }
  return {
    read(){
      try {
        privateDir()
        const info=lstatSync(file)
        if (!info.isFile() || info.size>128) return 0
        const id=JSON.parse(readFileSync(file,'utf8')).cursor
        return Number.isSafeInteger(id)&&id>0?id:0
      } catch { return 0 }
    },
    write(cursor){
      const tmp=file+'.'+randomUUID()
      try {
        privateDir()
        writeFileSync(tmp,JSON.stringify({cursor}),{flag:'wx',mode:0o600,flush:true})
        renameSync(tmp,file)
        return true
      } catch { try { unlinkSync(tmp) } catch {} return false }
    }
  }
}
export const steps=[2000,5000,15000,30000,60000]
export function retryMs(attempt,random=Math.random) {
  const ms=steps[Math.min(steps.length-1,attempt)]
  return Math.min(60000,Math.round(ms*(0.9+0.2*random())))
}
export function message(m,legacy=false) {
  if(!m || !Number.isSafeInteger(m.id)||m.id<1 || !Number.isSafeInteger(m.t) ||
     typeof m.text!=='string' || typeof m.who!=='string' ||
     Buffer.byteLength(m.text)>16384) return null
  const known=['mac','server','server-lead'].includes(m.who)
  if(!known&&!legacy)return null
  return {id:m.id,t:m.t,who:known?m.who:'other',text:m.text,nonce:typeof m.nonce==='string'?m.nonce.slice(0,36):''}
}
// Hold only the most recent display window while the handshake/replay is uncommitted.
export function windowOfMessages() {
  const list=[]
  let first=0, last=0, skipped=false
  return {
    add(m){
      if(m.id<=last) return
      if(!first) first=m.id
      else if(m.id!==last+1) skipped=true
      last=m.id
      list.push(m)
      if(list.length>100) list.shift()
    },
    get first(){return first},
    get last(){return last},
    get skipped(){return skipped},
    list
  }
}
