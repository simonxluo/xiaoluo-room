import {constants} from 'node:fs';
import {open,statfs,lstat,mkdir,readdir,rename,unlink,copyFile,utimes} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {envelope} from '../auth.mjs';
import {requireThat,hash} from '../utils.mjs';
import {digest,name,validate} from '../files.mjs';

export function binaryTransport(origin,key,shutdown){
  const url=new URL('file',origin);
  return async(data,body,signal)=>{
    const res=await fetch(url,{method:'POST',redirect:'error',body,
      signal:AbortSignal.any([shutdown,signal,AbortSignal.timeout(120000)].filter(Boolean)),
      headers:{'x-room-envelope':Buffer.from(envelope(key,data)).toString('base64url'),'content-type':'application/octet-stream'}});
    if(!res.ok)throw Object.assign(Error('file exchange failed'),{status:res.status});
    return data.op==='get'?Buffer.from(await res.arrayBuffer()):res.json();
  };
}
export const spool=state=>join(state,'outgoing');
export async function upload(state,call,{id,step,artifact},signal){
  for(const [role,f] of Object.entries(artifact)){
    const info={id,step,role,f};
    let {offset}=await call.file({...info,op:'offset'},undefined,signal);
    requireThat(Number.isSafeInteger(offset)&&offset>=0&&offset<=f.size);
    if(offset===f.size)continue;
    const h=await open(join(spool(state),name(id,f)),constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const st=await h.stat();
      requireThat(st.isFile() && st.nlink===1 && st.size===f.size);
      const buf=Buffer.alloc(Math.min(1024**2,f.size));
      while(offset<f.size){
        const {bytesRead}=await h.read(buf,0,Math.min(buf.length,f.size-offset),offset);
        requireThat(bytesRead>0);
        const b=buf.subarray(0,bytesRead);
        const r=await call.file({...info,op:'put',offset,bytes:bytesRead,digest:hash(b)},b,signal);
        requireThat(r.offset===offset+bytesRead);
        offset=r.offset;
      }
    }finally{await h.close();}
  }
}
const inUse=new Map();
async function prune(dir,budget){
  const files=[];
  for(const key of await readdir(dir)) {
    if(/^[a-f0-9]{64}\.[a-f0-9-]+\.part$/.test(key)){
      const p=join(dir,key),st=await lstat(p).catch(()=>null);
      if(st && Date.now()-st.mtimeMs>86400000 && !inUse.has(join(dir,key.slice(0,64))))await unlink(p).catch(()=>{});
    }
    if(!/^[a-f0-9]{64}$/.test(key))continue;
    const path=join(dir,key), st=await lstat(path).catch(()=>null);
    if(st)files.push({path,at:st.mtimeMs,size:st.size});
  }
  let total=files.reduce((n,f)=>n+f.size,0);
  for(const f of files.sort((a,b)=>a.at-b.at)){
    if(total<=budget)break;
    if(inUse.has(f.path))continue;
    try{await unlink(f.path);total-=f.size;}catch(e){if(e.code!=='ENOENT')throw e;}
  }
}
async function pull(call,job,index,f,dest,signal){
  const tmp=dest+'.'+randomUUID()+'.part';
  const h=await open(tmp,'wx+',0o600);
  try{
    for(let offset=0;offset<f.size;){
      const b=await call.file({...job,op:'get',index,sha:f.sha,version:f.version,offset},undefined,signal);
      requireThat(b.length>0 && offset+b.length<=f.size);
      await h.writeFile(b);offset+=b.length;
    }
    requireThat(await digest(h.createReadStream({autoClose:false,start:0}))===f.sha);
    await h.sync();await rename(tmp,dest);
  }finally{await h.close();await unlink(tmp).catch(()=>{});}
}
async function cached(call,job,index,f,path,signal){
  const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(h){
    try{
      const st=await h.stat();
      if(st.isFile() && st.nlink===1 && st.size===f.size && await digest(h.createReadStream({autoClose:false}))===f.sha){
        await utimes(path,new Date(),new Date());return;
      }
    }finally{await h.close();}
  }
  await pull(call,job,index,f,path,signal);
}
export async function materialize(state,call,job,out,signal,budget=2*1024**3){
  const {files}=await call.file({...job,op:'list'},undefined,signal);
  requireThat(Array.isArray(files) && files.length<=32 && call.binding);
  if(!files.length)return [];
  const dir=join(state,'cache',hash(call.binding));
  await mkdir(dir,{recursive:true,mode:0o700});
  const result=[];
  let cursor=0;
  async function worker(){
    while(cursor<files.length){
      const i=cursor++,f=files[i], {sha,size,ext}=f;
      validate({original:{sha,size,ext}});
      const dest=join(out,'input-'+i+'.'+ext);
      const fs=await statfs(out);
      requireThat(fs.bsize*fs.bavail>=size+128*1024**2,'not enough local space');
      if(size>Math.min(budget,128*1024**2)) await pull(call,job,i,f,dest,signal);
      else{
        const path=join(dir,sha);
        let entry=inUse.get(path);
        if(!entry){
          const controller=new AbortController();
          entry={controller,read:cached(call,job,i,f,path,controller.signal),refs:0,owner:job,size};
          inUse.set(path,entry);
          // Promise.race already observes rejections. Don't let new readers
          // join a failed download while older waiters finish unwinding.
          entry.read.catch(()=>{if(inUse.get(path)===entry)inUse.delete(path);});
        }
        entry.refs++;
        try{
          requireThat(entry.size===size);
          let cancel;
          const abort=new Promise((_,reject)=>{
            cancel=()=>reject(signal.reason);
            if(signal?.aborted)cancel();
            else signal?.addEventListener('abort',cancel,{once:true});
          });
          try{await Promise.race([abort,entry.read]);}
          catch(e){
            if(entry.owner===job || signal?.aborted)throw e;
            // The owner may have lost its authorization. Re-fetch under our own grant.
            await cached(call,job,i,f,path,signal);
          }finally{signal?.removeEventListener('abort',cancel);}
          signal?.throwIfAborted();
          await copyFile(path,dest,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
        }finally{if(!--entry.refs){entry.controller.abort();if(inUse.get(path)===entry)inUse.delete(path);}}
      }
      result[i]=dest;
    }
  }
  const work=await Promise.allSettled(Array.from({length:Math.min(files.length,4)},worker));
  await prune(dir,budget);
  for(const w of work)if(w.status==='rejected')throw w.reason;
  return result;
}
