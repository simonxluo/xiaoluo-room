import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Config} from '../index.js'
import {hasMeetingTransport,meetingTransport} from '../src/conversation/meeting-transport.mjs'
import {startRuntime,bindServer,receiverConfig} from '../runtime.js'
import {workerVersion} from '../src/protocol.mjs'
import {checkRelease,releaseFrom,indexUrl,packageName,repository} from '../src/release.mjs'
import {command} from '../src/control.mjs'

test('one install, one version, no device side effects by default',async()=>{
  const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)))
  assert.equal(manifest.name,packageName)
  assert.equal(workerVersion,manifest.version)
  const lock=JSON.parse(readFileSync(new URL('../package-lock.json',import.meta.url)))
  assert.equal(lock.version,manifest.version)
  assert.equal(lock.packages[''].version,manifest.version)
  assert.equal(manifest.repository.directory,'plugin')
  assert.equal(Config({}).execution,'meeting')
  assert.equal(Config({}).groupWake,false)
  assert.equal(Config({}).role,'mac')
  assert.equal(Config({}).notifyOwner,false)
  for(const key of ['url','tokenFile','alertEndpoint'])assert.ok(!Object.hasOwn(Config.dict,key))
  assert.throws(()=>Config({role:'guest'}))
  startRuntime({},Config({}))
  assert.throws(()=>startRuntime({},Config({execution:'server'})))
  let names
  startRuntime({inject:k=>{names=k}},Config({execution:'server',role:'server'}))
  assert.deepEqual(names,['xiaoluoBridge'])
  for(const sub of ['host','mac','agent','control','feishu','console-view','protocol'])
    await import(packageName+'/'+sub)
})

test('Desktop reads only pairing data, ignores executable paths, rejects loose permissions',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'xl-market-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const im=join(dir,'node_modules/@xmanrui/dsh-im')
  mkdirSync(im,{recursive:true})
  writeFileSync(join(im,'package.json'),JSON.stringify({name:'@xmanrui/dsh-im',version:'5.14.1'}))
  const config={state:dir,root:'/share',workspace:'/work',output:'/out',client:'/invalid',runner:'headless',endpoint:'https://example.org/'}
  const file=join(dir,'room.patch.yml')
  const save=()=>writeFileSync(file,JSON.stringify([{insert:[{id:'xiaoluo-room',name:'/old/plugin.mjs',config}]}]),{mode:0o600})
  save()
  const loaded=await receiverConfig(dir,dir)
  assert.equal(loaded.runner,undefined)
  assert.equal(loaded.client,join(im,'src/channels/shared/harness-client.mjs'))
  config.mediaRoot='/share/agent/room-media'
  save()
  assert.equal((await receiverConfig(dir,dir)).mediaRoot,config.mediaRoot)
  config.mediaRoot='/other'
  save()
  await assert.rejects(receiverConfig(dir,dir),/media directory/)
  delete config.mediaRoot
  config.endpoint='http://example.org/'
  save()
  await assert.rejects(receiverConfig(dir,dir))
  config.endpoint='https://example.org/'
  save()
  const {chmodSync}=await import('node:fs')
  chmodSync(file,0o644)
  await assert.rejects(receiverConfig(dir,dir))
})

test('scheduler requires a ready local bridge and detaches before shutdown',async()=>{
  let stop,detached=false
  const ctx={effect:fn=>{stop=fn()}}
  await assert.rejects(bindServer(ctx,{options:()=>({ready:()=>false})}))
  await bindServer(ctx,{
    options:()=>({principal:()=> 'test',ready:()=>true,db:':memory:',send:async()=>{},server:async()=>{}}),
    attach:({room,command,handleChat})=>{
      assert.equal(handleChat,undefined)
      assert.equal(typeof command,'function')
      assert.equal(room.state().online,false)
      return ()=>{assert.equal(room.state().online,false);detached=true}
    }
  })
  try {
    const snapshot=await meetingTransport('server')({op:'chatPoll',since:0,wait:false})
    assert.deepEqual(snapshot.messages,[])
    startRuntime({inject:(_,fn)=>fn({get:()=>assert.fail('should reuse host')})},Config({execution:'server',role:'server'}))
  } finally {await stop()}
  assert.equal(hasMeetingTransport('server'),false)
  assert.equal(detached,true)
})

test('release information is pinned to this project without installing anything',async()=>{
  const source={type:'git',url:repository,path:'plugin',commit:'a'.repeat(40)}
  const release={version:workerVersion,source}
  const index={format:1,plugins:[{name:packageName,versions:[release]}]}
  const info=await checkRelease(async(url,opt)=>{
    assert.equal(url,indexUrl)
    assert.equal(opt.redirect,'error')
    return Response.json(index)
  })
  assert.equal(info.version,workerVersion)
  for(const change of [{url:'https://example.org'},{path:'other'},{commit:'main'}]){
    release.source={...source,...change}
    assert.throws(()=>releaseFrom(index))
  }
  await assert.rejects(checkRelease(async()=>new Response('a'.repeat(131073))))
})

test('owner version command does not dispatch tasks or rely on a model',async()=>{
  const replies=[]
  const params={owner:'alice',allowed:true,chat:()=> 'c',room:{state:()=>({online:true,worker:{version:'2.5.0'}})},
    report:async msg=>replies.push(msg.content.text)}
  const event={sender:{sender_type:'user',sender_id:{open_id:'alice'}},message:{chat_id:'c',chat_type:'p2p',
    message_type:'text',message_id:'om_1',create_time:String(Date.now()),content:JSON.stringify({text:'/协作 版本'})}}
  command(event,params)
  command(event,{...params,owner:'bob'})
  await new Promise(setImmediate)
  assert.deepEqual(replies,['服务器 '+workerVersion+' · Mac 2.5.0'])
})
