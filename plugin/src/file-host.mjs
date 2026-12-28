import {constants,statfsSync,lstatSync,realpathSync} from 'node:fs';
import {open,rename,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {hash,requireThat} from './utils.mjs';
import {authenticate} from './auth.mjs';
import {validate,name,digest} from './files.mjs';

const max=1024*1024;
const mode=constants.O_NOFOLLOW|constants.O_NONBLOCK;
export function privateRoot(path){
  const st=lstatSync(path);
  requireThat(st.isDirectory() && !(st.mode&0o077) && st.uid===process.getuid() && realpathSync(path)===resolve(path),
    'private local media directory required');
  return path;
}
// Only the server bridge may grant files. No device-provided paths.
export function fileHost(q,{media,inputs=()=>[],reserveBytes=8*1024**3},ready,pace) {
  privateRoot(media);
  const locks=new Set();
  const claim=(id,step)=>q.one('SELECT device FROM room_claims WHERE id=? AND step=?',id,step);
  const active=(id,step,device)=>{
    const j=q.get(id);
    requireThat(ready() && j?.state==='running' && j.target==='mac' && j.step===step && j.expires>q.now()
      && hash(q.setting('mac'))===device && claim(id,step)?.device===device,'inactive transfer');
    return j;
  };
  const locate=(id,step,role)=>q.one('SELECT * FROM room_assets WHERE id=? AND step=? AND role=?',id,step,role);
  const same=(a,b)=>a && a.sha===b.sha && a.size===b.size && a.ext===b.ext;
  const catalogue=j=>{
    if(q.jobs.relay(j.id))return [];
    const files=inputs(j);
    requireThat(Array.isArray(files) && files.length<=32);
    return files.map(({path,sha,size,ext,version})=>{
      validate({original:{sha,size,ext}});
      requireThat(typeof path==='string' && resolve(path)===path && typeof version==='string' && version.length<=128);
      return {path,sha,size,ext,version};
    });
  };
  async function exchange(raw,stream) {
    requireThat(typeof raw==='string' && Buffer.byteLength(raw)<4096);
    const d=authenticate(q,raw), {id,step,op,f,role,offset}=d, device=hash(q.setting('mac'));
    requireThat(/^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(step));
    const job=active(id,step,device);
    if(op==='probe'){
      requireThat(job.diagnostic);
      const path=join(media,'probe-'+id);
      const h=await open(path,'wx+',0o600);
      try{await h.writeFile(id);await h.sync();const b=Buffer.alloc(32);await h.read(b,0,32,0);return {ok:b.toString()===id};}
      finally{await h.close();await unlink(path);}
    }
    requireThat(!job.diagnostic && !q.quick(id));
    if(op==='list')return {files:catalogue(job).map(({path,...f})=>f)};
    if(op==='get'){
      const a=catalogue(job).find(f=>f.sha===d.sha && f.version===d.version);
      requireThat(a && a.sha===d.sha && a.version===d.version && Number.isSafeInteger(offset) && offset>=0 && offset<a.size);
      const fd=await open(a.path,mode|constants.O_RDONLY);
      try{
        const st=await fd.stat();
        requireThat(st.isFile() && st.size===a.size);
        const b=Buffer.alloc(Math.min(max,a.size-offset));
        const {bytesRead}=await fd.read(b,0,b.length,offset);
        active(id,step,device);
        requireThat(bytesRead===b.length);
        if(pace && a.size>128*1024){
          for await(const _ of pace([b]))active(id,step,device);
        }
        return b;
      }finally{await fd.close();}
    }
    requireThat(['offset','put'].includes(op) && ['original','preview'].includes(role));
    validate({original:f,...(role==='preview'?{preview:f}:{})});
    const lock=[id,step,role].join('/');
    requireThat(!locks.has(lock));
    locks.add(lock);
    try{
      const a=q.tx(()=>{
        const prior=locate(id,step,role);
        if(prior){requireThat(same(prior,f));return prior;}
        requireThat(op==='offset');
        const fs=statfsSync(media);
        const {n}=q.one(`SELECT coalesce(sum(a.size-a.committed),0) n FROM room_assets a
          JOIN jobs j ON j.id=a.id AND j.step=a.step WHERE j.state='running' AND a.committed<a.size`);
        requireThat(fs.bavail*fs.bsize-n-reserveBytes>=f.size,'disk budget exhausted');
        q.run('INSERT INTO room_assets(id,step,role,sha,ext,size) VALUES(?,?,?,?,?,?)',id,step,role,f.sha,f.ext,f.size);
        return locate(id,step,role);
      });
      if(a.committed===a.size)return {offset:a.size};
      const final=join(media,name(id,f)),temp=final+'.'+step+'-'+role+'.part';
      if(op==='offset'){
        // Recover rename-before-index crashes without uploading the bytes again.
        const done=await open(final,mode|constants.O_RDONLY).catch(e=>{if(e.code!=='ENOENT')throw e;});
        if(done){
          try{requireThat((await done.stat()).size===f.size && await digest(done.createReadStream({autoClose:false}))===f.sha);}
          finally{await done.close();}
          active(id,step,device);
          q.run('UPDATE room_assets SET committed=size WHERE id=? AND step=? AND role=?',id,step,role);
          return {offset:f.size};
        }
        return {offset:a.committed};
      }
      requireThat(offset===a.committed && Number.isSafeInteger(d.bytes) && d.bytes>0 && d.bytes<=max && offset+d.bytes<=a.size);
      let length=0;
      const chunks=[];
      for await(const b of stream){length+=b.length;requireThat(length<=d.bytes);chunks.push(b);}
      const data=Buffer.concat(chunks);
      requireThat(length===d.bytes && hash(data)===d.digest);
      active(id,step,device);
      const file=await open(temp,mode|constants.O_RDWR|(offset===0?constants.O_CREAT:0),0o600);
      const end=offset+length;
      try{
        const st=await file.stat();
        requireThat(st.nlink===1 && st.isFile() && st.size>=offset);
        requireThat((await file.write(data,0,length,offset)).bytesWritten===length);
        await file.truncate(end);await file.sync();
        if(end===f.size){
          if(await digest(file.createReadStream({start:0,autoClose:false}))!==f.sha){
            q.run('UPDATE room_assets SET committed=0 WHERE id=? AND step=? AND role=?',id,step,role);
            throw Error('checksum mismatch');
          }
          active(id,step,device);
          await rename(temp,final);
          const dir=await open(media,'r');
          try{await dir.sync();}finally{await dir.close();}
        }
      }finally{await file.close();}
      active(id,step,device);
      q.run('UPDATE room_assets SET committed=? WHERE id=? AND step=? AND role=?',end,id,step,role);
      return {offset:end};
    }finally{locks.delete(lock);}
  }
  return {exchange,
    bind(id,step){q.run('INSERT INTO room_claims VALUES(?,?,?)',id,step,hash(q.setting('mac')));},
    publish(id,step,artifact){
      if(!claim(id,step))return;
      active(id,step,hash(q.setting('mac')));
      for(const [role,f] of Object.entries(artifact)){
        const a=locate(id,step,role);
        requireThat(same(a,f) && a.committed===a.size,'incomplete media');
        q.run('UPDATE room_assets SET published=? WHERE id=? AND step=? AND role=?',q.now(),id,step,role);
      }
    },
    local(id){return !!q.one('SELECT 1 FROM room_assets WHERE id=? AND published IS NOT NULL',id);}
  };
}

// Mount at POST file next to POST device, before JSON middleware.
export async function fileRoute(room,req,res) {
  try{
    requireThat(req.method==='POST' && req.headers['x-room-envelope'] && Number(req.headers['content-length']||0)<=max);
    const result=await room.file(Buffer.from(req.headers['x-room-envelope'],'base64url').toString(),req);
    const binary=Buffer.isBuffer(result);
    res.writeHead(200,{'content-type':binary?'application/octet-stream':'application/json','cache-control':'private, no-store'});
    res.end(binary?result:JSON.stringify(result));
  }catch{res.writeHead(403);res.end();}
}
