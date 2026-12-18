import { spawn } from 'node:child_process'
import { message, windowOfMessages } from './session.js'

// Only fixed routes and validated numeric offsets are permitted. The SSH alias is a
// separate argv item. Neither the text nor anything received from a peer is shell code.
export function request(url,route,body) {
  const ssh=url.startsWith('ssh://')
  const base=ssh?'http://127.0.0.1:8799':url.slice(0,-1)
  if (!/^(events|messages(?:\?since=[0-9]+)?)$/.test(route)) throw Error('unknown route')
  const args=['-q','-fsSN','--noproxy','*','--connect-timeout','10']
  if(route!=='events') args.push('--max-time',body?'12':'60')
  if(body) args.push('-H','Content-Type: application/json','--data-binary','@-')
  args.push(base+'/'+route)
  const child=ssh
    ? spawn('ssh',['-T','-S','none','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
      '-o','ConnectTimeout=10','-o','ClearAllForwardings=yes','-o','ServerAliveInterval=30',
      '-o','ServerAliveCountMax=2','--',url.slice(6),'curl '+args.map(s=>"'"+s+"'").join(' ')],
      {stdio:['pipe','pipe','pipe'],env:{...process.env,LC_ALL:'C'}})
    : spawn('curl',args,{stdio:['pipe','pipe','ignore']})
  // Classify SSH errors locally. Never surface stderr or credential details.
  if(ssh){
    let tail=''
    child.stderr.setEncoding('utf8').on('data',chunk=>{
      const part=tail+chunk
      if(/permission denied|host key verification failed|host identification has changed|no matching host key|bad owner or permissions/i.test(part))child.authFailed=true
      tail=part.slice(-80)
    })
  }
  child.stdin.on('error',()=>{})
  child.stdin.end(body)
  return child
}

// The old server returns one JSON array. Decode one flat message at a time so that
// a 2,000-message catch-up cannot occupy an entire string on the DSH heap.
export function backfill(url,since,done) {
  const child=request(url,'messages?since='+since)
  const win=windowOfMessages()
  let ended=false, state='array',quoted=false,escaped=false,buf=''
  const timer=setTimeout(()=>finish(false),72000)
  timer.unref()
  function finish(ok){
    if(ended) return
    ended=true;clearTimeout(timer)
    if(!ok) child.kill()
    done(ok?win:null,child.authFailed?'auth':'network')
  }
  child.on('error',()=>finish(false)).on('close',code=>finish(code===0 && state==='end'))
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    if(ended)return
    try {
      for(const c of chunk){
        if(state==='object'){
          buf+=c
          if(buf.length>65536) throw Error()
          if(escaped) escaped=false
          else if(quoted && c==='\\') escaped=true
          else if(c==='"') quoted=!quoted
          else if(!quoted && c==='}'){
            const m=message(JSON.parse(buf),true)
            if(!m) throw Error()
            win.add(m);state='separator';buf=''
          }
        }else if(/\s/.test(c)) continue
        else if(state==='array' && c==='[') state='item'
        else if(state==='item' && c==='{'){state='object';buf=c}
        else if(state==='separator' && c===',') state='item'
        else if((state==='item'||state==='separator') && c===']') state='end'
        else throw Error()
      }
    } catch {finish(false)}
  })
  return ()=>{ended=true;clearTimeout(timer);child.kill()}
}
