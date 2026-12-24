import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import config from '../plugin/src/runtime.config.json' with {type:'json'};

const {version}=config;
assert.match(version,/^\d{1,3}\.\d{1,3}\.\d{1,3}$/);
const write=process.argv[2]==='--write';
function sync(file,project){
  const url=new URL('../'+file,import.meta.url);
  const source=readFileSync(url,'utf8'),next=project(source);
  if(source===next)return;
  if(!write)throw Error('Version mismatch in '+file+'. Run node scripts/sync-version.mjs --write');
  writeFileSync(url,next);
}
for(const file of ['plugin/package.json','plugin/package-lock.json']){
  sync(file,source=>{
    const pkg=JSON.parse(source);
    if(pkg.version===version && (!pkg.packages||pkg.packages[''].version===version))return source;
    pkg.version=version;
    if(pkg.packages)pkg.packages[''].version=version;
    return JSON.stringify(pkg,null,2)+'\n';
  });
}
function generated(file,pattern,value){
  sync(file,source=>{
    assert.equal(source.match(pattern)?.length,1,file);
    return source.replace(pattern,value);
  });
}
generated('plugin/src/protocol.mjs',/export const workerVersion = '[\d.]+';/g,"export const workerVersion = '"+version+"';");
generated('install.sh',/local tag='v[\d.]+'/g,"local tag='v"+version+"'");
