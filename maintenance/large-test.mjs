// Opt-in; only a local sparse fixture. Hash full streams, retain no large objects.
import {mkdtemp,open,rm} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {Queue} from '../src/persistence/queue.mjs';
import {enroll,witness,track} from '../src/persistence/storage.mjs';
import {name} from '../src/files.mjs';
import {archive} from './archive.mjs';
const dir=realpathSync(await mkdtemp(join(tmpdir(),'room-large-')));
const id='c'.repeat(32),size=20*1024**3;
const q=new Queue(join(dir,'queue.sqlite'));
const timer=monitorEventLoopDelay({resolution:10});
try{
  enroll(q,join(dir,'witness'));
  q.guard=witness(q,join(dir,'witness'));
  track(q);timer.enable();
  const sum=createHash('sha256'),blank=Buffer.alloc(1024**2);
  for(let n=0;n<size;n+=blank.length){
    sum.update(blank);
    if(n%(16*1024**2)===0)await new Promise(setImmediate);
  }
  const f={ext:'zip',sha:sum.digest('hex'),size};
  const fd=await open(join(dir,name(id,f)),'wx');
  await fd.truncate(size);await fd.close();
  q.run("INSERT INTO room_assets VALUES(?,0,'original',?,?,?,?,1,0)",id,f.sha,f.ext,size,size);
  const whole=createHash('sha256');
  let count=0,total=0;
  const mock={
    async put(key,stream,length,digest){
      assert(length<=4*1024**3);
      const md5=createHash('md5');
      let pos=0,header=Buffer.alloc(0),part;
      for await(const b of stream){
        md5.update(b);
        if(!part){
          header=Buffer.concat([header,b]);
          if(header.length>=1536)part=JSON.parse(header.subarray(512,1536).toString()).parts[0];
        }
        if(part){
          const l=Math.max(0,part.start-pos),r=Math.min(b.length,part.start+part.bytes-pos);
          if(r>l)whole.update(b.subarray(l,r));
        }
        pos+=b.length;
      }
      assert.equal(md5.digest('base64'),digest);assert.equal(pos,length);
      assert.equal(part.offset,total);total+=part.bytes;
      console.log('volume',++count,length,'bytes',Math.round(process.memoryUsage().rss/1024**2),'MiB RSS');
    },
    async inspect(){return {verified:true};}
  };
  const start=performance.now();
  for(let n=1;n<=6;n++)assert.equal(await archive(q,q.guard,dir,mock,{now:()=>n*3600000}),'confirmed');
  assert.equal(count,6);assert.equal(total,size);assert.equal(whole.digest('hex'),f.sha);
  console.log(JSON.stringify({size,count,seconds:(performance.now()-start)/1000,
    eventLoopP99ms:timer.percentile(99)/1e6,maxRSSMiB:process.resourceUsage().maxRSS/1024}));
} finally{timer.disable();q.close();await rm(dir,{recursive:true,force:true});}
