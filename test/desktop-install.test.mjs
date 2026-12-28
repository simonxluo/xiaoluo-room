import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {generateKeyPairSync,randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,unlinkSync,rmSync,statSync,symlinkSync} from 'node:fs'
import {host} from '../src/host.mjs'
import {once} from '../src/mac.mjs'
import {readiness} from '../src/plugin.mjs'
import {workerVersion} from '../src/protocol.mjs'
import {envelope} from '../src/auth.mjs'
import {freshTarget,migrate,busy,switchWhenIdle} from '../installer/desktop.mjs'

const read=p=>readFileSync(p,'utf8')
const write=(p,v)=>writeFileSync(p,v,{mode:0o600})
const id=()=>randomUUID().replaceAll('-','')
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desktop ')))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  const profile=join(dir,'desktop'),state=join(dir,'Application Support'),backup=join(dir,'backup')
  const meeting=join(profile,'node_modules','dsh-xiaoluo-room')
  for(const d of [state,profile,backup,meeting])mkdirSync(d,{recursive:true,mode:0o700})
  const file=join(profile,'cordis.patch.yml'), original=join(dir,'old/src/plugin.mjs'),entry=join(dir,'new/src/plugin.mjs')
  const config={state,client:join(dir,'im/client.mjs'),workspace:dir,output:dir,root:dir,endpoint:'https://example.org/room/',approvalMode:'strict'}
  const source=['# keep comments','- id: other','  disabled: !!js "true"','- insert:','    - id: xiaoluo-room',
    '      name: '+original+' # preserve','      config: '+JSON.stringify(config),''].join('\n')
  write(file,source)
  write(join(profile,'package.json'),'{}')
  write(join(profile,'pnpm-lock.yaml'),'lock')
  write(join(meeting,'cordis.patch.yml'),'meeting settings')
  const job=id(), journal=join(state,job+'-0.json')
  write(journal,JSON.stringify({id:job,step:0,phase:'started',expires:Date.now()+60000}))
  write(join(state,'pending-'+id()+'-0.json.review'),'archived')
  const run=opts=>switchWhenIdle({profile,state,backup,entry,job,quiet:2,idleChecks:6,healthChecks:3,wait:async()=>{},...opts})
  return {profile,meeting,dir,file,state,backup,entry,original,source,job,journal,run,config}
}
test('upgrade rotates the live entry with identical effective settings and preserves JSON or YAML',t=>{
  const f=fixture(t), change=migrate(f.source,f.entry)
  assert.equal(change.updated,f.source.replace(f.original,JSON.stringify(f.entry)).replace('id: xiaoluo-room','id: "xiaoluo-room-next"'))
  assert.deepEqual(change.config,f.config)
  const json=JSON.stringify([{insert:[{id:'xiaoluo-room',name:f.original,config:f.config}]}])
  assert.equal(migrate(json,f.entry).updated,json.replace(f.original,f.entry).replace('xiaoluo-room','xiaoluo-room-next'))
  for(const bad of [f.source+f.source,f.source+'- id: xiaoluo-room\n  disabled: true\n','[]',f.source.replace('plugin.mjs','unknown')])
    assert.throws(()=>migrate(bad,f.entry))
})
test('a signed ready poll follows owner job completion and the last concurrent task',async t=>{
  const f=fixture(t),{privateKey,publicKey}=generateKeyPairSync('ed25519')
  const room=host({db:':memory:',principal:()=> 'owner',waitMs:0,send:async()=> 'ok',capacity:()=>({pauseBackground:true})})
  t.after(()=>room.close())
  room.owner({op:'pair',value:publicKey.export({type:'spki',format:'der'}).toString('base64url')})
  const call=data=>room.device(envelope(privateKey,data))
  const extra=join(f.state,id()+'-1.json')
  let tick=0,armed=false
  const result=await f.run({armed(){armed=true},wait:async()=>{
    tick++
    assert(armed)
    if(tick<=4)assert.equal(read(f.file),f.source)
    if(tick===1){write(extra,'busy');unlinkSync(f.journal)}
    if(tick===3)unlinkSync(extra)
    if(tick===5){
      assert.equal(read(f.file),migrate(f.source,f.entry).updated)
      const onReady=await readiness(f.state)
      await once({call,available:false,onReady})
      await once({call,available:true,onReady})
    }
  }})
  assert.equal(result,'verified')
  assert.equal(room.approvalState().worker.version,workerVersion)
  assert.equal(read(join(f.backup,'cordis.patch.yml')),f.source)
  assert.equal(read(join(f.backup,'meeting.yml')),'meeting settings')
  assert.equal(statSync(f.file).mode&0o777,0o600)
  assert.equal(await readiness(f.state),undefined)
  assert.equal(busy(f.state),false)
  assert.equal(await f.run({job:undefined}),'already-selected')
})
test('busy receiver, pending delivery or unrelated job prevents hot reload',async t=>{
  const f=fixture(t)
  assert.equal(await f.run({wait:async()=>{
    write(join(f.state,'pending-'+f.job+'-0.json'),'pending')
    rmSync(f.journal,{force:true})
  }}),'deferred-busy')
  assert.equal(read(f.file),f.source)
})
test('HMR timeout or incorrect worker version restores exact previous entry',async t=>{
  const f=fixture(t)
  let switched=false
  assert.equal(await f.run({wait:async()=>{
    rmSync(f.journal,{force:true})
    if(read(f.file)!==f.source) {
      switched=true
      write(join(f.state,'desktop-ready-'+read(join(f.state,'desktop-upgrade.pending'))),'0.0.0')
    }
  }}),'restored')
  assert(switched)
  assert.equal(read(f.file),f.source)
})
test('no rollback across concurrent work or external edits',async t=>{
  const f=fixture(t)
  assert.equal(await f.run({wait:async()=>{
    rmSync(f.journal,{force:true})
    if(read(f.file)!==f.source)write(join(f.state,id()+'-0.json'),'busy')
  }}),'manual-review')
  assert(read(f.file).includes(f.entry))
})
for(const kind of ['concurrent','link','lock','wrong job','review']){
  test('unchanged on '+kind,async t=>{
    const f=fixture(t)
    if(kind==='link'){unlinkSync(f.file);symlinkSync(join(f.profile,'package.json'),f.file)}
    if(kind==='lock')write(f.file+'.lock','busy')
    await assert.rejects(f.run({job:kind==='wrong job'?id():f.job,wait:async()=>{
      rmSync(f.journal,{force:true})
      if(kind==='concurrent')write(join(f.profile,'pnpm-lock.yaml'),'user update')
      if(kind==='review')write(join(f.state,'pending-'+f.job+'-0.json.review'),'hold')
    }}))
    if(kind!=='link')assert.equal(read(f.file),f.source)
    if(kind==='lock')assert.equal(read(f.file+'.lock'),'busy')
  })
}

test('fresh Git install targets the pinned plugin only and refuses existing installations',t=>{
  const f=fixture(t), sha=id()+'abcdef01'
  assert.throws(()=>freshTarget(f.profile,sha))
  rmSync(f.meeting,{recursive:true})
  assert.throws(()=>freshTarget(f.profile,sha))
  write(f.file,'[]')
  assert.throws(()=>freshTarget(f.profile,'main'))
  assert.equal(freshTarget(f.profile,sha),'git+https://github.com/simonxluo/xiaoluo-room.git#'+sha+'&path:/plugin')
})

test('real Cordis keeps an old fiber on path-only writes, remounts on upgrade and rollback',async t=>{
  const {createRequire}=await import('node:module')
  const {pathToFileURL}=await import('node:url')
  const local=createRequire(new URL('../installer/package.json',import.meta.url))
  const {Context}=await import(pathToFileURL(local.resolve('@deepseek-ai/cordis')))
  const {Loader}=await import(pathToFileURL(local.resolve('@deepseek-ai/cordis-plugin-loader')))
  const f=fixture(t),events=[]
  const loader=new Loader(new Context(),{baseUrl:import.meta.url})
  loader.import=async name=>({name:'xiaoluo-room',apply(ctx){
    events.push(['start',name])
    ctx.effect(()=>()=>events.push(['stop',name]))
  }})
  const {parse}=local('yaml')
  const set=async text=>{
    const [row]=parse(text,{logLevel:'silent'})[1].insert
    await loader.root.update([row])
    await loader.store[row.id].fiber.await()
  }
  await new Promise(resolve=>setTimeout(resolve,50))
  await set(f.source)
  await set(f.source.replace(f.original,f.entry))
  assert.deepEqual(events,[['start',f.original]])
  const {updated}=migrate(f.source,f.entry)
  await set(updated)
  assert.deepEqual(events.slice(1),[['stop',f.original],['start',f.entry]])
  await set(f.source)
  assert.deepEqual(events.slice(3),[['stop',f.entry],['start',f.original]])
  await loader.root.update([])
  assert.throws(()=>migrate(f.source+'- id: xiaoluo-room-next\n  disabled: true\n',f.entry))
  assert.equal(parse(migrate(updated,f.original).updated,{logLevel:'silent'})[1].insert[0].id,'xiaoluo-room')
})

for(const path of ['worker/reports.mjs','runtime.config.json']){
  test('receiver comparison includes '+path, async t=>{
    const f=fixture(t);
    for(const entry of [f.original,f.entry]){
      const dir=join(entry,'..');
      mkdirSync(join(dir,'worker'),{recursive:true});
      write(entry,'same plugin bootstrap');
      write(join(dir,path),'same');
    }
    assert.equal(await f.run({}),'already-selected');
    write(join(f.entry,'..',path),'changed');
    assert.equal(await f.run({}),'deferred-busy');
  });
}
