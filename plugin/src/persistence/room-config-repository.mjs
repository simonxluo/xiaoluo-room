import {openSync,closeSync,writeFileSync,readFileSync,renameSync,unlinkSync,fsyncSync,
  fstatSync,constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {requireThat} from '../utils.mjs';
import {validatePatch,roomDefaults} from '../room-config.mjs';

const key='room-preferences-v1';
function readPrivate(file) {
  let fd;
  try {
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    requireThat(stat.isFile() && stat.uid===process.getuid() && !(stat.mode&0o077) &&
      stat.nlink===1 && stat.size<=65536,'invalid room settings file');
    const value=JSON.parse(readFileSync(fd,'utf8'));
    requireThat(value && typeof value==='object','invalid room settings file');
    return value;
  } catch(err) {
    if(err.code!=='ENOENT')throw err;
  } finally {if(fd!==undefined)closeSync(fd)}
}
function replace(file,record) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  const fd=openSync(tmp,'wx',0o600);
  try {
    try {
      writeFileSync(fd,JSON.stringify(record,null,2)+'\n');
      fsyncSync(fd);
    }finally{closeSync(fd)}
    renameSync(tmp,file);
  }catch(error){
    try{unlinkSync(tmp)}catch{/* Preserve the original write error. */}
    throw error;
  }
  const dir=openSync(dirname(file),'r');
  try{fsyncSync(dir)}finally{closeSync(dir)}
}

// A room has one private, owner-bound file beside its queue. The old SQLite
// row is a compatibility mirror. BEGIN IMMEDIATE serializes all Room writers.
// A crash after rename or an edit by an older host leaves the newer revision
// in just one place. Reconcile it before accepting another edit.
export function roomConfigRepository(q,db,handoffs) {
  const initial=roomDefaults(handoffs);
  const file=db && db!==':memory:' ? db+'.room.json' : null;
  const owner=q.setting('principal');
  requireThat(!file || (typeof owner==='string' && owner.length>0),'missing room owner');
  function decode({revision,values}){
    requireThat(Number.isSafeInteger(revision)&&revision>=0,'invalid settings revision');
    validatePatch(values);
    return {revision,values:Object.freeze({...initial,...values})};
  }
  function current(){
    const raw=q.setting(key);
    const mirror=raw?decode(JSON.parse(raw)):null;
    const disk=file?readPrivate(file):null;
    if(disk)
      requireThat(disk.format===1 && disk.owner===owner,'room settings owner mismatch');
    const saved=disk?decode(disk):null;
    if(saved && mirror && saved.revision===mirror.revision)
      requireThat(JSON.stringify(saved.values)===JSON.stringify(mirror.values),'conflicting room settings');
    const latest=mirror && (!saved||mirror.revision>saved.revision) ? mirror :
      saved??{revision:0,values:initial};
    return {latest,saved,mirror};
  }
  function persist(patch,expected){
    return q.tx(()=>{
      const {latest,saved,mirror}=current();
      let next=latest;
      if(expected!==undefined){
        requireThat(expected===latest.revision && expected<Number.MAX_SAFE_INTEGER,'stale revision');
        validatePatch(patch);
        next={revision:expected+1,values:Object.freeze({...latest.values,...patch})};
      }
      if(next.revision>0 && mirror?.revision!==next.revision)q.set(key,JSON.stringify(next));
      if(file && saved?.revision!==next.revision)replace(file,{format:1,owner,...next});
      return next;
    });
  }
  return {initial,load:()=>persist(),save:(revision,patch)=>persist(patch,revision)};
}
