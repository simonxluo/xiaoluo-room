// Signed, local task loop. Each group has independent queues and device keys.
import {realpath,mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createPrivateKey} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {strict as assert} from 'node:assert';
import {pathToFileURL} from 'node:url';
import {enroll} from '../src/persistence/storage.mjs';
import {Queue} from '../src/persistence/queue.mjs';
import {envelope} from '../src/auth.mjs';
import {host} from '../src/host.mjs';
import {once,init} from '../src/mac.mjs';
const base=process.env.ROOM_BASE;
const prior=base?{host:(await import(pathToFileURL(resolve(base,'host.mjs')))).host,
  once:(await import(pathToFileURL(resolve(base,'mac.mjs')))).once}:{host,once};
function metrics(samples){
  const sorted=samples.toSorted((a,b)=>a-b);
  const pct=p=>Number(sorted[Math.ceil(p*sorted.length)-1].toFixed(3));
  return {n:sorted.length,p50:pct(.5),p95:pct(.95),p99:pct(.99)};
}
async function trial(pilot,rtt,stats) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'room-bench-')));
  const db=join(dir,'tasks.sqlite'),witness=join(dir,'witness'),media=join(dir,'disk');
  await mkdir(media,{mode:0o700});
  if(pilot){const q=new Queue(db);enroll(q,witness);q.close();}
  const transport=pilot?{host,once}:prior;
  const receipts=[];
  const room=transport.host({db,root:dir,principal:()=> 'synthetic',capacity:()=>({pauseBackground:false}),waitMs:0,
    send:async m=>{receipts.push(m.id);return 'ack';},link:'https://example.org/',
    storage:pilot?{witness,media,receive:true,splitDelivery:true,progressMs:100}:undefined});
  try{
    const {publicKey}=await init(dir);
    room.owner({op:'pair',value:publicKey});
    const key=createPrivateKey(await readFile(join(dir,'device.pem')));
    const call=async data=>{
      if(rtt)await delay(rtt/2);
      const reply=await room.device(envelope(key,data));
      if(rtt)await delay(rtt/2);
      return reply;
    };
    call.binding='bench';
    call.file=(d,b)=>room.file(envelope(key,d),b?[b]:[]);
    for(let i=0;i<5;i++){
      const start=performance.now();
      const job=room.create({id:'bench'+i,goal:'hello '+i,target:'mac'});
      await transport.once({call,state:dir,output:dir,root:dir,ask:async()=>{
        stats.claim.push(performance.now()-start);
        return {op:'finish',text:'ok'};
      }});
      for(let n=0;n<100&&!receipts.includes(job.id);n++)await delay(1);
      assert.equal(receipts[i],job.id);
      stats.total.push(performance.now()-start);
    }
    assert.equal(new Set(receipts).size,5);
  }finally{room.close();await rm(dir,{recursive:true,force:true});}
}
for(const rtt of [0,40]){
  const samples=[{claim:[],total:[]},{claim:[],total:[]}];
  for(let n=0;n<12;n++){
    for(const i of [n%2,1-n%2])await trial(i,rtt,samples[i]);
  }
  const result=samples.map(a=>({claim:metrics(a.claim),total:metrics(a.total)}));
  console.log(JSON.stringify({rtt,reference:base?'original':'flags-off',baseline:result[0],pilot:result[1],
    p95Ratio:Number((result[1].total.p95/result[0].total.p95).toFixed(3))}));
}
