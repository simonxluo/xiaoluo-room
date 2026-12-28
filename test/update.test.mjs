import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {cpSync,mkdtempSync,readlinkSync,mkdirSync,writeFileSync,realpathSync,rmSync,copyFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {activate,validPluginArchive} from '../scripts/update-room.mjs'

test('verified staging, idle gate, rollback, and tamper detection',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'update-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40)
  const script=(name,body)=>writeFileSync(join(root,name),'#!/bin/sh\nset -eu\n'+body,{mode:0o700})
  const write=body=>script('control',body)
  // No network, dependency install, credentials or genuine attestation in this test.
  script('gh',`case "$1" in
  api) printf '{"workflow_runs":[{"id":1,"event":"push","conclusion":"success","head_branch":"main","head_sha":"%s"}]}' "$PIN" ;;
  run) for arg in "$@"; do dest=$arg; done; cp "$ROOT/fixture.tgz" "$dest/room-plugin.tar.gz" ;;
  attestation) case "$*" in *"--source-digest $PIN "*) test "$PIN" != "${c}" ;; *) exit 1;; esac ;;
  *) exit 1 ;;
  esac`)
  script('npm','mkdir node_modules; echo checked > node_modules/fixture')
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'dsh-xiaoluo-room',type:'module'}))
  writeFileSync(join(root,'index.js'),'export const test=true')
  cpSync(fileURLToPath(new URL('../plugin/src',import.meta.url)),join(root,'src'),{recursive:true})
  execFileSync('tar',['-czf','fixture.tgz','package.json','index.js','src'],{cwd:root,env:{...process.env,COPYFILE_DISABLE:'1'}})
  const stage=sha=>execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/update-room.mjs',import.meta.url)),'stage',root,sha],
    {env:{...process.env,PATH:root+':'+process.env.PATH,ROOT:root,PIN:sha},stdio:'pipe'})
  assert.throws(()=>stage(c))
  mkdirSync(join(root,c))
  copyFileSync(join(root,'package.json'),join(root,c,'package.json'))
  assert.throws(()=>stage(c))
  assert.throws(()=>activate(root,c))
  stage(a);stage(b);stage(a)
  activate(root,a)
  const current=()=>readlinkSync(join(root,'current'))
  assert.equal(current(),a)
  assert.throws(()=>activate(root,'../evil'))
  write('echo busy')
  assert.match(activate(root,b),/Deferred/)
  assert.equal(current(),a)
  write('if [ "$1" = health ] && [ "$2" = '+b+' ]; then echo unhealthy; else echo ok; fi')
  assert.throws(()=>activate(root,b),/restored/)
  assert.equal(current(),a)
  write('echo ok')
  activate(root,b)
  assert.equal(current(),b)
  writeFileSync(join(root,a,'node_modules','fixture'),'changed')
  assert.throws(()=>activate(root,a),/integrity/)
  assert.throws(()=>stage(a))
  assert.equal(current(),b)
})

test('local updater accepts both source layouts within the package',()=>{
  assert.ok(validPluginArchive(['index.js','locale/','locale/zh.json','src/','src/plugin.mjs']))
  assert.ok(validPluginArchive(['src/','src/domain/','src/domain/binding.mjs']))
  for(const entry of ['','/','/src/a.mjs','../bad','src/../x','src//x','src/.hidden/x','src/a/b/x','other/x','locale/a/b'])
    assert.equal(validPluginArchive([entry]),false,entry)
  assert.equal(validPluginArchive(['index.js','index.js']),false)
})
