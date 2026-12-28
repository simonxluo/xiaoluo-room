import {randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync,renameSync,unlinkSync,lstatSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {meetingWindow} from './src/conversation/meeting-facts.mjs'
import {validChatMessage} from './src/domain/chat-message.mjs'

const position=p=>typeof p?.epoch==='string' && p.epoch.length>0 && p.epoch.length<=128 &&
  Number.isSafeInteger(p.cursor) && p.cursor>=0

// Only the server's opaque epoch and receive watermark survive a restart.
// A session's reply authority, local generation and message text never do.
export function checkpoint(dir,role) {
  if(!dir)return {read:()=>null,write:()=>false}
  const file=join(dir,'chat-v1-'+role+'.json')
  function privateDir(){
    mkdirSync(dir,{recursive:true,mode:0o700})
    const d=lstatSync(dir)
    if(!d.isDirectory() || realpathSync(dir)!==resolve(dir) ||
      (process.getuid && (d.uid!==process.getuid() || d.mode & 0o077)))throw Error('private state directory required')
  }
  return {
    read(){
      try {
        privateDir()
        const info=lstatSync(file)
        if(!info.isFile() || info.size>256 || info.nlink!==1 ||
          (process.getuid && (info.uid!==process.getuid() || info.mode & 0o077)))return null
        const data=JSON.parse(readFileSync(file,'utf8'))
        return position(data)?{epoch:data.epoch,cursor:data.cursor}:null
      }catch{return null}
    },
    write(epoch,cursor){
      const tmp=file+'.'+randomUUID()
      try {
        privateDir()
        writeFileSync(tmp,JSON.stringify({epoch,cursor}),{flag:'wx',mode:0o600,flush:true})
        renameSync(tmp,file)
        return true
      }catch{try{unlinkSync(tmp)}catch{}return false}
    }
  }
}

const steps=[2000,5000,15000,30000,60000]
export function retryMs(attempt,random=Math.random) {
  const ms=steps[Math.min(steps.length-1,attempt)]
  return Math.min(60000,Math.round(ms*(0.9+0.2*random())))
}

export function message(m) {
  if(!validChatMessage(m))return null
  return Object.freeze({id:m.id,t:m.t,who:m.who,text:m.text,nonce:m.nonce})
}

// Validate the complete page before publishing it. Never let a send receipt
// advance the receive cursor past another participant's message.
export function page(data,since) {
  if(!position(data) || typeof data.gap!=='boolean' || !Array.isArray(data.messages) ||
      data.messages.length>meetingWindow)return null
  const rows=data.messages.map(message)
  if(rows.some((m,i)=>!m || i>0 && m.id<=rows[i-1].id))return null
  if((rows.at(-1)?.id??since)!==data.cursor)return null
  return {epoch:data.epoch,cursor:data.cursor,rows,gap:data.gap}
}

export function replaced(previous,rows) {
  const byId=new Map(previous.map(m=>[m.id,m]))
  return rows.some(m=>{
    const old=byId.get(m.id)
    return old && (old.t!==m.t || old.who!==m.who || old.text!==m.text || old.nonce!==m.nonce)
  })
}
