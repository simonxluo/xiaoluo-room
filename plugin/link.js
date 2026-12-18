import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

// No discovery scans or default destination. A configured endpoint is the only peer.
export function endpoint(value) {
  if (!value) return null
  if (/^ssh:\/\/[a-zA-Z0-9][\w.-]{0,126}$/.test(value)) return value
  const u = new URL(value)
  // Loopback plain HTTP is the legacy SSE room on this same machine: no ssh, configured role.
  if (u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname) && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/') return u.href
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/ws' ||
      !(u.protocol === 'wss:' || (u.protocol === 'ws:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)))) throw Error('Invalid room URL')
  return u.href
}
function credential(path) {
  if (!isAbsolute(path)) throw Error('Missing token file')
  const info = statSync(path)
  if (!info.isFile() || info.size > 512 || (process.platform !== 'win32' && (info.mode & 0o077))) throw Error('Private file required')
  const token = readFileSync(path,'utf8').trim()
  if (!/^[!-~]{32,256}$/.test(token)) throw Error('Invalid token')
  return token
}
// `base` is the room's loopback origin on whichever machine curl runs: the configured origin for a
// same-machine legacy room, the fixed remote port for the ssh form.
function ssh(host, base, route, body) {
  const cmd = 'curl -q -fsSN --noproxy "*" ' + (body ? '-m 10 -H "Content-Type: application/json" --data-binary @- ' : '') + "'" + base + "/" + route + "'"
  const proc = host
    ? spawn('ssh',['-T','-S','none','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=10','-o','ClearAllForwardings=yes','--',host,cmd], {stdio:['pipe','pipe','ignore']})
    : spawn('sh',['-c',cmd], {stdio:['pipe','pipe','ignore']})
  proc.stdin.on('error',()=>{}); proc.stdin.end(body)
  return proc
}
export function createLink(config) {
  let url = null, state = 'idle', nextRetry = null, cursor = 0, active, retry, stopped = false
  try { url = endpoint(config.url) } catch { state = 'offline' }
  const legacy = url?.startsWith('ssh://') || url?.startsWith('http://'), local = url?.startsWith('http://')
  const role = url?.startsWith('ssh://') ? 'mac' : config.role
  const messages = [], pending = new Map(), children = new Set()
  function status() { return {state,url:url || '',role,nextRetry,messages:messages.slice()} }
  function accept(m) {
    if (!Number.isSafeInteger(m.id) || m.id < 1 || !Number.isSafeInteger(m.t) || typeof m.text !== 'string' || !['mac','server','server-lead'].includes(m.who)) return
    if (m.who === role) pending.get(m.nonce)?.(true)
    if (m.id <= cursor) return
    cursor = m.id
    messages.push({id:m.id,t:m.t,who:m.who,text:m.text.slice(0,8192),nonce:String(m.nonce || '').slice(0,36)})
    if (messages.length > 100) messages.shift()
  }
  function close() {
    const old = active; active = null
    clearTimeout(retry); nextRetry = null
    old?.dispose()
    for (const finish of pending.values()) finish(false)
    for (const proc of children) proc.kill()
  }
  function connect() {
    if (stopped || !url) return
    close(); state = 'connecting'
    let socket, proc, timer
    const ctx = active = {dispose(){clearTimeout(timer); socket?.terminate(); proc?.kill()}}
    function fail() {
      if (active !== ctx) return
      close(); state = 'offline'; nextRetry = Date.now()+600000
      retry = setTimeout(connect,600000); retry.unref()
    }
    function watch(ms) { clearTimeout(timer); timer = setTimeout(fail,ms); timer.unref() }
    function ready() { state = 'online'; watch(90000) }
    watch(20000)
    try {
      if (legacy) {
        proc = ssh(local ? '' : url.slice(6), local ? url.slice(0, -1) : 'http://127.0.0.1:8799', 'events')
        proc.on('error',fail).on('close',fail)
        let buf = ''
        proc.stdout.setEncoding('utf8').on('data',chunk=>{
          if (active !== ctx) return
          buf += chunk
          const lines = buf.split('\n'); buf = lines.pop()
          if (buf.length > 131072) return fail()
          for (const line of lines) {
            if (line.startsWith(': ping') && state === 'online') watch(90000)
            if (!line.startsWith('data: ')) continue
            try {
              const m = JSON.parse(line.slice(6))
              if (m.hello === true) ready(); else accept(m)
            } catch { return fail() }
          }
        })
        return
      }
      const token = credential(config.tokenFile)
      socket = new WebSocket(url+'?since='+cursor,{headers:{Authorization:'Bearer '+token},handshakeTimeout:12000,maxPayload:65536,perMessageDeflate:false,followRedirects:false})
      ctx.socket = socket
      socket.on('error',fail).on('close',fail).on('ping',()=>{if(active===ctx && state==='online') watch(90000)})
      socket.on('message',data=>{
        if (active !== ctx) return
        try {
          const m = JSON.parse(data.toString())
          if (m.type === 'ready' && Number.isSafeInteger(m.seq)) { cursor = m.seq; ready() }
          else if (m.type === 'message') accept(m)
          else fail()
        } catch { fail() }
      })
    } catch { fail() }
  }
  async function probe() {
    if (!url || stopped) return {ok:false}
    if (state !== 'connecting') connect()
    const until = Date.now()+21000
    while (!stopped && state === 'connecting' && Date.now()<until) await new Promise(r=>setTimeout(r,100))
    return {ok:state==='online'}
  }
  async function send(text) {
    if (state !== 'online' || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>8192 || pending.size+children.size>=4) return {ok:false}
    return new Promise(resolve=>{
      const nonce = randomUUID(), ctx = active
      let proc
      const finish = ok=>{clearTimeout(timer); pending.delete(nonce); if(proc){children.delete(proc);proc.kill()} resolve({ok})}
      const timer = setTimeout(()=>finish(false),15000)
      if (legacy) {
        proc = ssh(local ? '' : url.slice(6), local ? url.slice(0, -1) : 'http://127.0.0.1:8799', 'messages', JSON.stringify({who:role,text})); children.add(proc)
        let buf = ''
        proc.stdout.setEncoding('utf8').on('data',d=>{if(buf.length<65536) buf+=d})
        proc.on('error',()=>finish(false)).on('close',code=>{
          try { const m = JSON.parse(buf); finish(ctx===active && code===0 && m.who===role && m.text===text && Number.isSafeInteger(m.id)) } catch {finish(false)}
        })
      } else {
        pending.set(nonce,finish)
        ctx.socket.send(JSON.stringify({type:'send',nonce,text}),err=>{if(err) finish(false)})
      }
    })
  }
  return {status,probe,send,start:connect,stop(){stopped=true;close();state='idle'}}
}
