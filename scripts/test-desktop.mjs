// macOS integration test for the packaged installer. A disposable HOME and
// in-memory scheduler exercise the real receiver without a live DSH account.
import assert from 'node:assert/strict'
import {realpathSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync,
  existsSync,unlinkSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {init} from '../plugin/src/mac.mjs'
import {workerVersion} from '../plugin/src/protocol.mjs'
import {host} from '../plugin/src/host.mjs'

const local=createRequire(new URL('../installer/package.json',import.meta.url))
const {parse}=local('yaml')
const {Loader}=await import(pathToFileURL(local.resolve('@deepseek-ai/cordis-plugin-loader')))
const {Context}=await import(pathToFileURL(local.resolve('@deepseek-ai/cordis')))
assert.equal(process.platform,'darwin')
const home=realpathSync(mkdtempSync(join(tmpdir(),'test Desktop ')))
const profile=join(home,'.dsh/profiles/desktop'),state=join(home,'Library/Application Support/XiaoluoRoom')
const bin=join(home,'bin'),old=join(home,'prior/src/plugin.mjs')
const im=join(home,'im'),client=join(im,'src/channels/shared/harness-client.mjs')
const overlay=join(profile,'cordis.patch.yml'),releases=join(home,'.dsh/xiaoluo-releases')
const write=(path,text)=>writeFileSync(path,text,{mode:0o600})
const read=p=>readFileSync(p,'utf8')
const id=()=>randomUUID().replaceAll('-','')
async function until(fn){for(let n=0;n<200;n++){if(fn())return;await wait(125)}throw Error('deadline')}
let stop,room
try{
  for(const d of [profile,bin,state,join(home,'prior/src'),join(im,'src/channels/shared'),join(im,'plugin-src/host')])
    mkdirSync(d,{recursive:true,mode:0o700})
  const job=id(), journal=join(state,job+'-0.json')
  const config={root:home,state,output:home,workspace:home,client,endpoint:'https://example.org/room/'}
  const initial=JSON.stringify([{insert:[{id:'xiaoluo-room',name:old,config}]}])
  write(overlay,initial)
  write(old,'export const old=true')
  write(join(profile,'package.json'),'{}')
  write(join(profile,'pnpm-lock.yaml'),'unchanged')
  write(client,`export class HarnessClient {
    async ensureRunning(){} async createSession(){} async ask(){}
    async listModels(){return {groups:[]}} async selectSessionModel(){} async getSessionModels(){}
  }`)
  write(join(im,'plugin-src/host/harness-connection.mjs'),'export function harnessConnection(){return {}}')
  write(journal,JSON.stringify({id:job,step:0,phase:'started',expires:Date.now()+60000}))
  writeFileSync(join(bin,'curl'),'#!/bin/bash\ncp "$ASSETS/${!#}" "${!#}"\n',{mode:0o700})
  const cmd=(...args)=>execFileSync('/bin/bash',['dist/install.sh',...args],{timeout:30000,encoding:'utf8',
    env:{HOME:home,PATH:bin+':'+process.env.PATH,ASSETS:resolve('dist')}})
  const {publicKey}=await init(state)
  room=host({db:':memory:',principal:()=> 'test',waitMs:100,send:async()=> 'receipt'})
  room.owner({op:'pair',value:publicKey})
  globalThis.fetch=async(url,{body})=>{
    assert.equal(url.href,config.endpoint+'device')
    return Response.json(await room.device(body))
  }
  const loader=new Loader(new Context(),{baseUrl:import.meta.url})
  let released=false
  loader.import=async name=>{
    if(name===old)return {name:'xiaoluo-room',apply(ctx){
      const db=new DatabaseSync(join(state,'receiver.sqlite'))
      db.exec('BEGIN IMMEDIATE')
      ctx.effect(()=>()=>{setTimeout(()=>{db.close();released=true},400)})
    }}
    const {apply}=await import(name)
    return {name:'xiaoluo-room',apply}
  }
  await wait(100)
  await loader.root.update(parse(initial)[0].insert)
  await loader.store['xiaoluo-room'].fiber.await()
  stop=async()=>{await loader.root.update([]);await wait(250)}
  assert.match(cmd('--archive',resolve('dist/room-desktop.tar.gz'),'--after-job',job),/Backup verified/)
  await wait(1100)
  assert.equal(read(overlay),initial)
  unlinkSync(journal)
  await until(()=>read(overlay)!==initial)
  const entry=parse(read(overlay))[0].insert[0]
  assert.deepEqual(entry.config,config)
  await loader.root.update([entry])
  await loader.store[entry.id].fiber.await()
  const folder=join(releases,readdirSync(releases)[0])
  await until(()=>read(join(folder,'upgrade.log')).includes('verified'))
  assert(released)
  assert.equal(room.approvalState().worker.version,workerVersion)
  const {id:probe}=room.create({id:id(),target:'mac',goal:'连接检查',diagnostic:true})
  await until(()=>room.state().jobs.some(j=>j.id===probe&&j.state==='done'))
  assert(room.state().jobs.find(j=>j.id===probe).text.includes(workerVersion))
  assert.match(cmd(),/already selected/)
  console.log('Mac: detached guard, self-drain, configuration, new Host, signed poll and probe, duplicate install passed')
} finally {
  await stop?.()
  room?.close()
  rmSync(home,{recursive:true,force:true})
}
