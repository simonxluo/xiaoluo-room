import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {createLink} from '../link.js'

export async function until(fn){
  for(let i=0;i<500;i++){if(fn())return;await wait(15)}
  assert.fail('timed out waiting for room state')
}
export async function fixture(t) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-test-')))
  const streams=new Set(), links=[]
  let entries=[]
  const room={dir,streams,connections:0,fill:null}
  room.post=(who,text)=>{
    const m={id:(entries.at(-1)?.id||0)+1,t:Date.now(),who,text}
    entries.push(m)
    for(const res of streams)res.write('data: '+JSON.stringify(m)+'\n\n')
    return m
  }
  room.trim=()=>{entries=entries.slice(-2)}
  room.reset=()=>{entries=[]}
  const server=createServer(async (req,res)=>{
    if(req.url==='/events'){
      room.connections++
      streams.add(res);res.on('close',()=>streams.delete(res))
      res.writeHead(200,{'content-type':'text/event-stream'})
      for(const m of entries.slice(-2))res.write('data: '+JSON.stringify(m)+'\n\n')
      res.write('data: {"hello":true,"kept":'+entries.length+'}\n\n')
    }else if(req.url.startsWith('/messages?since=')){
      const list=entries.filter(m=>m.id>Number(req.url.split('=')[1]))
      if(room.fill?.()==='fail')return res.writeHead(503).end()
      await wait(50)
      res.end(JSON.stringify(list))
    }else if(req.url==='/messages' && req.method==='POST'){
      let body='';for await(const c of req)body+=c
      const {who,text}=JSON.parse(body)
      res.end(JSON.stringify(room.post(who,text)))
    }else res.writeHead(404).end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  room.url='http://127.0.0.1:'+server.address().port
  room.open=(role,url=room.url)=>{
    const l=createLink({url,role,stateDir:dir})
    links.push(l);l.start();return l
  }
  t.after(()=>{
    for(const l of links)l.stop()
    for(const r of streams)r.destroy()
    server.closeAllConnections();server.close()
    rmSync(dir,{force:true,recursive:true})
  })
  return room
}
