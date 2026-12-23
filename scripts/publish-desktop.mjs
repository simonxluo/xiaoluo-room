// Local release-maintainer tool. Only sign assets fetched from the fixed
// repository after checking the official build, commit, tag and market pin.
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {mkdtempSync,lstatSync,readFileSync,writeFileSync} from 'node:fs'
import {createPrivateKey,sign,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {releaseFrom} from '../plugin/src/release.mjs'
import {official,releaseBytes} from '../plugin/src/update-release.mjs'
const repo='simonxluo/xiaoluo-room'
const cli=(file,...args)=>execFileSync(file,args,{encoding:'utf8',timeout:120000}).trim()
const gh=(...args)=>cli('gh',...args,'-R',repo)
const {version,commit}=releaseFrom(JSON.parse(readFileSync('market/index.json')))
const tag='v'+version
const info=JSON.parse(gh('release','view',tag,'--json','tagName,isDraft,isPrerelease'))
assert.equal(info.tagName,tag)
assert.ok(!info.isDraft&&!info.isPrerelease)
assert.equal(cli('git','ls-remote','https://github.com/'+repo+'.git','refs/tags/'+tag).split(/\s/)[0],commit)
const dir=mkdtempSync(join(process.argv[2],'publication-'))
gh('release','download',tag,'-D',dir)
const asset=join(dir,'room-desktop.tar.gz')
for(const file of [asset,join(dir,'install.sh')]){
  gh('attestation','verify',file,'--source-digest',commit,'--source-ref','refs/heads/main',
     '--signer-workflow',repo+'/.github/workflows/room.yml','--deny-self-hosted-runners')
}
assert.equal(cli('tar','-xOzf',asset,'commit.txt'),commit)
const pkg=JSON.parse(cli('tar','-xOzf',asset,'plugin/package.json'))
assert.equal(pkg.name,'dsh-xiaoluo-room')
assert.equal(pkg.version,version)
const bytes=readFileSync(asset)
const r={version,commit,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
assert.ok(readFileSync(join(dir,'install.sh'),'utf8').includes("expected='"+r.sha256+"'"))
const file=join(homedir(),'.config/xiaoluo-room-publisher/release.pem')
const st=lstatSync(file)
assert.ok(st.isFile()&&st.nlink===1&&!(st.mode&0o077)&&st.uid===process.getuid())
r.signature=sign(null,releaseBytes(r),createPrivateKey(readFileSync(file))).toString('base64url')
writeFileSync(join(dir,'current.json'),JSON.stringify(official(r))+'\n',{flag:'wx'})
console.log(dir)
