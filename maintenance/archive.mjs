import {createHash,randomUUID} from 'node:crypto';
import {open,link,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {name} from '../src/files.mjs';
import {requireThat} from '../src/queue.mjs';

const block=512, pad=n=>Math.ceil(n/block)*block, cap=4*1024**3;
export const objectKey=batch=>'room-archive/v1/'+batch+'.tar';
function header(filename,size) {
  const h=Buffer.alloc(block);
  const oct=(n,i,width)=>h.write(n.toString(8).padStart(width-1,'0')+'\0',i);
  h.write(filename);oct(0o600,100,8);oct(0,108,8);oct(0,116,8);oct(size,124,12);oct(0,136,12);
  h.fill(32,148,156);h.write('0',156);h.write('ustar\u000000',257);
  oct(h.reduce((a,b)=>a+b,0),148,7);
  return h;
}
async function* source(root,a){
  const f=await open(join(root,name(a.id,{sha:a.sha,size:a.size,ext:a.ext})),constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const st=await f.stat();
    requireThat(st.nlink===1 && st.isFile() && st.size===a.size);
    yield* f.createReadStream({start:a.offset,end:a.offset+a.bytes-1,autoClose:false,highWaterMark:256*1024});
  } finally {await f.close();}
}
async function checksum(stream,alg='sha256'){
  const h=createHash(alg);
  for await(const b of stream)h.update(b);
  return h.digest(alg==='md5'?'base64':'hex');
}
export async function planVolume(q,root,max=cap,cutoff=Date.now()) {
  requireThat(max<=cap && max>=4096 && max%block===0);
  const rows=q.db.prepare(`SELECT id,step,role,ext,sha,size,archived AS offset FROM room_assets
    WHERE published<=? AND archived<size ORDER BY published,id,step,role LIMIT 256`).all(cutoff);
  if(!rows.length)return null;
  const manifest=rows.length===1?1024:Math.min(pad(rows.length*512+512),Math.floor(max/2048)*512);
  const plan={format:1,batch:randomUUID(),manifest,parts:[],length:block+manifest+1024};
  const seen=new Map();
  for(const row of rows){
    const k=row.sha+':'+row.offset;
    const prev=seen.get(k);
    if(prev){plan.parts.push({...prev,...row});continue;}
    const bytes=Math.min(max-plan.length-block,row.size-row.offset);
    if(bytes<=0)break;
    const a={...row,bytes,start:plan.length-1024+block,last:row.offset+bytes===row.size};
    a.digest=await checksum(source(root,a));
    if(a.bytes===a.size)requireThat(a.digest===a.sha,'local file changed');
    plan.length+=block+pad(bytes);
    plan.parts.push(a);seen.set(k,a);
    if(!a.last)break;
  }
  requireThat(plan.parts.length && Buffer.byteLength(JSON.stringify(plan))<=manifest);
  return plan;
}
export async function* tar(root,plan) {
  const index=Buffer.alloc(plan.manifest,32);
  requireThat(index.write(JSON.stringify(plan))===Buffer.byteLength(JSON.stringify(plan)));
  yield header('manifest.json',index.length); yield index;
  let written=512+index.length;
  for(const a of plan.parts){
    if(a.start<written)continue; // same payload, multiple logical references
    requireThat(a.start===written+block);
    yield header('data/'+a.sha+'-'+a.offset,a.bytes);
    const h=createHash('sha256');
    for await(const chunk of source(root,a)){h.update(chunk);yield chunk;}
    requireThat(h.digest('hex')===a.digest,'immutable segment changed');
    if(a.bytes%block)yield Buffer.alloc(pad(a.bytes)-a.bytes);
    written+=block+pad(a.bytes);
  }
  requireThat(written+1024===plan.length);
  yield Buffer.alloc(1024);
}
export function archive(q,guard,root,storage,options) {
  return guard.single('archive',()=>run(q,guard,root,storage,options));
}
async function run(q,guard,root,storage,{now=Date.now,max=cap}={}) {
  guard.check();
  requireThat(!q.setting('room-frozen'));
  const hour=()=>Math.floor(now()/3600000);
  const taken=h=>guard.db.prepare('SELECT 1 FROM hours WHERE hour=?').get(h);
  let pending=q.one("SELECT * FROM room_volumes WHERE status!='done' LIMIT 1");
  if(!pending) {
    if(taken(hour()))return 'used';
    const plan=await planVolume(q,root,max,now());
    if(!plan)return 'empty';
    const digest=await checksum(tar(root,plan),'md5');
    pending={batch:plan.batch,plan:JSON.stringify(plan),digest,status:'prepared'};
    q.tx(()=>{
      guard.check();
      requireThat(!q.one("SELECT 1 FROM room_volumes WHERE status!='done'"));
      q.run("INSERT INTO room_volumes VALUES(?,?,?,'prepared',NULL)",pending.batch,pending.plan,digest);
      guard.beforeAction();
    });
  }
  const {batch,digest}=pending,plan=JSON.parse(pending.plan),key=objectKey(batch);
  let receipt;
  if(pending.status==='sending')receipt=await storage.inspect(key,plan.length,digest);
  if(!receipt){
    const h=hour();
    if(taken(h))return 'used';
    q.tx(()=>{
      guard.check();
      requireThat(q.run("UPDATE room_volumes SET status='sending' WHERE batch=? AND status!='done'",batch)===1);
      guard.beforeAction();
    });
    if(!guard.db.prepare('INSERT OR IGNORE INTO hours VALUES(?,?)').run(h,batch).changes || hour()!==h)return 'used';
    await storage.put(key,Readable.from(tar(root,plan),{objectMode:false}),plan.length,digest);
    receipt=await storage.inspect(key,plan.length,digest);
  }
  requireThat(receipt?.verified,'unconfirmed archive');
  q.tx(()=>{
    guard.check();
    for(const a of plan.parts)requireThat(q.run(`UPDATE room_assets SET archived=archived+?
      WHERE id=? AND step=? AND role=? AND sha=? AND archived=? AND published IS NOT NULL`,
      a.bytes,a.id,a.step,a.role,a.sha,a.offset)===1);
    requireThat(q.run("UPDATE room_volumes SET status='done',version=? WHERE batch=? AND status='sending'",receipt.version||null,batch)===1);
    guard.beforeAction();
  });
  return 'confirmed';
}

// Restore only a requested asset to a new file. Never unpack remote TAR paths.
async function verifyParts(plans,asset,read,output) {
  const parts=plans.flatMap(p=>p.parts.filter(a=>a.id===asset.id && a.step===asset.step && a.role===asset.role)
    .map(a=>({...a,batch:p.batch}))).sort((a,b)=>a.offset-b.offset);
  const first=parts[0];
  requireThat(first && parts.at(-1).last && first.sha===asset.sha,'missing or mismatched asset');

  const all=createHash('sha256');
  let pos=0;
  for(const a of parts){
    requireThat(a.sha===first.sha && a.size===first.size && a.offset===pos && a.bytes>0,'gap or duplicate');
    const piece=createHash('sha256');
    for await(const b of await read(objectKey(a.batch),a.start,a.bytes)){
      requireThat(pos+b.length<=a.offset+a.bytes);
      piece.update(b);all.update(b);
      if(output)await output.writeFile(b);pos+=b.length;
    }
    requireThat(pos===a.offset+a.bytes && piece.digest('hex')===a.digest,'corrupt segment');
  }
  requireThat(pos===first.size && all.digest('hex')===first.sha,'bad asset checksum');
}
export async function restore(plans,asset,dest,read) {
  const temp=dest+'.'+randomUUID()+'.part', out=await open(temp,'wx',0o600);
  try{
    await verifyParts(plans,asset,read,out);
    await out.sync();await link(temp,dest);
  }finally{await out.close();await unlink(temp);}
}
export function plansFor(q,id){
  return q.db.prepare(`SELECT plan FROM room_volumes WHERE status='done' AND EXISTS(
    SELECT 1 FROM json_each(plan,'$.parts') WHERE json_extract(value,'$.id')=?)`).all(id).map(r=>JSON.parse(r.plan));
}
// Opt-in, never called before the original delivery window and job retention end.
// Read back only the archived bytes, not a second full copy on the server disk.
export async function collect(q,guard,root,read) {
  const rows=q.db.prepare(`SELECT a.* FROM room_assets a WHERE published IS NOT NULL
    AND archived=size AND NOT EXISTS(SELECT 1 FROM jobs WHERE id=a.id)
    AND NOT EXISTS(SELECT 1 FROM room_retired r WHERE r.id=a.id AND r.step=a.step AND r.role=a.role)
    ORDER BY published LIMIT 8`).all();
  let removed=0;
  for(const a of rows){
    guard.check();requireThat(!q.setting('room-frozen'));
    await verifyParts(plansFor(q,a.id),a,read);
    guard.check();
    requireThat(!q.one('SELECT 1 FROM jobs WHERE id=?',a.id));
    await unlink(join(root,name(a.id,{sha:a.sha,ext:a.ext,size:a.size}))).catch(e=>{if(e.code!=='ENOENT')throw e;});
    q.run('INSERT OR IGNORE INTO room_retired VALUES(?,?,?)',a.id,a.step,a.role);
    removed++;
  }
  return removed;
}

// Usable even after losing the SQLite catalogue. Never interpret member names as paths.
export async function readManifest(read,batch) {
  requireThat(/^[0-9a-f-]{36}$/.test(batch));
  const fetch=async(offset,n)=>{
    const chunks=[];
    let size=0;
    for await(const b of await read(objectKey(batch),offset,n)){
      size+=b.length;requireThat(size<=n);chunks.push(b);
    }
    requireThat(size===n);
    return Buffer.concat(chunks);
  };
  const head=await fetch(0,512);
  const n=parseInt(head.subarray(124,135).toString(),8);
  requireThat(n>=512 && n<=256*1024 && header('manifest.json',n).equals(head));
  const plan=JSON.parse((await fetch(512,n)).toString());
  requireThat(plan.format===1 && plan.batch===batch && plan.manifest===n && plan.length<=cap);
  for(const a of plan.parts){
    requireThat([a.start,a.bytes,a.offset,a.size].every(Number.isSafeInteger) && a.offset>=0 &&
      a.start>=n+1024 && a.start+a.bytes<=plan.length && a.bytes>0 && a.size<=20*1024**3);
  }
  return plan;
}
