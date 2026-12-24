// Run at repo root after committing a tested release. The index is a separate commit.
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {repository,packageName,releaseFrom} from '../plugin/src/release.mjs'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const sha=git('rev-parse','HEAD')
const load=path=>git('show',sha+':plugin/'+path)
const pkg=JSON.parse(load('package.json'))
assert.equal(pkg.name,packageName)
assert.equal(pkg.version,JSON.parse(load('src/runtime.config.json')).version)
assert.equal(pkg.repository.directory,'plugin')
assert.match(load('src/protocol.mjs'),new RegExp("workerVersion = '"+pkg.version.replaceAll('.','\\.')+"'"))
const file='market/index.json'
const prior=existsSync(file)?JSON.parse(readFileSync(file,'utf8')).plugins[0].versions:[]
const entry={version:pkg.version,publishTimestamp:Number(git('show','-s','--format=%ct',sha)),
  engines:{dsh:pkg.engines.dsh},source:{type:'git',url:repository,commit:sha,path:'plugin'}}
const compare=(a,b)=>a.localeCompare(b,'en',{numeric:true})
if(prior.length)assert.ok(compare(entry.version,prior[0].version)>0 ||
  (entry.version===prior[0].version && sha===prior[0].source.commit),'Do not repoint a published version')
const plugin={name:pkg.name,author:pkg.author,homepage:repository,repository:{url:repository,directory:'plugin'},
  icon:'data:image/svg+xml;base64,'+Buffer.from(load('icon.svg')).toString('base64'),title:{},description:{},
  versions:[entry,...prior.filter(v=>v.version!==pkg.version)].slice(0,30)}
for(const locale of ['zh','en']){
  const {meta}=JSON.parse(load('locale/'+locale+'.json'))
  plugin.title[locale]=meta.title
  plugin.description[locale]=meta.description
}
const index={format:1,title:{en:'Xiaoluo Room',zh:'小罗的房间 · 项目索引'},plugins:[plugin]}
assert.equal(releaseFrom(index).commit,sha)
mkdirSync('market',{recursive:true})
writeFileSync(file,JSON.stringify(index,null,2)+'\n')
console.log(pkg.name,entry.version,sha)
