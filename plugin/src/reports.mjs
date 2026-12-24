import {protocol,reconcileMessage} from './features.mjs';
import { upload,spool } from './file-mac.mjs';
import { open, rename, readFile, readdir, lstat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireThat } from './utils.mjs';
import { safeText } from './privacy.mjs';
import { validate,name as mediaName } from './files.mjs';

// Only signed, idempotent terminal reports are retryable. Never replay work or a claim.
const terminal = new Set(['finish','handoff','uncertain','needs_input','needs_approval','failed']);
const suffix = event => event.id+'-'+event.step;
const file = (event,media=false) => (media?'upload-':'pending-')+suffix(event)+'.json';
// listen() holds the device lock across restarts. Within that receiver, reserve
// a path before publishing or reading it and through acknowledgement/cleanup.
const sending=new Set();

async function requireMissing(path) {
  for (const name of [path,path+'.review']) {
    try { await lstat(name); }
    catch (err) { if (err.code==='ENOENT') continue; throw err; }
    throw Error('report already recorded');
  }
}
export async function requireNoReport(state,event) {
  for(const media of [false,true]){
    const path=resolve(state,file(event,media));
    requireThat(!sending.has(path),'report in flight');
    await requireMissing(path);
  }
}

export async function save(path, value) {
  const tmp = path+'.'+randomUUID()+'.tmp';
  const handle = await open(tmp,'wx',0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(tmp,path);
  } finally { await unlink(tmp).catch(()=>{}); }
}
export function checked(event) {
  requireThat(event && terminal.has(event.op) && /^[0-9a-f]{32}$/.test(event.id)
    && Number.isSafeInteger(event.step) && event.step>=0 && event.protocol===protocol);
  requireThat(Object.keys(event).every(k=>['id','step','op','protocol','text','artifact'].includes(k)));
  if (event.op !== 'uncertain')
    requireThat(safeText(event.text) && event.text.trim() && event.text.length <= (event.op==='finish'?4000:2800));
  else requireThat(event.text===undefined);
  if (event.artifact!==undefined) {
    requireThat(event.op==='finish');
    validate(event.artifact);
  }
  requireThat(Buffer.byteLength(JSON.stringify(event))<15500);
  return event;
}
async function send(state,call,event,transfer,signal,path) {
  if(transfer){
    try{
      await upload(state,call,event,signal);
      await save(join(state,'archiving-'+suffix(event)+'.json'),{id:event.id,step:event.step,binding:call.binding,artifact:event.artifact});
      await save(path,{event,created:Date.now(),binding:call.binding});
    }catch(e){
      // The authenticated terminal operation alone decides whether this is
      // late, cancelled or already accepted. Running jobs require complete bytes.
      if(e.status!==403)throw e;
    }
  }
  const reply = await call(checked(event));
  requireThat(reply.protocol===protocol && typeof reply.state==='string');
  if (reply.state==='unknown') await rename(path,path+'.review');
  else await unlink(path);
  await unlink(join(state,suffix(event)+'.json')).catch(()=>{});
}
export async function report(state,call,event,transfer=false,signal) {
  const snapshot=JSON.parse(JSON.stringify(checked(event)));
  const path=resolve(state,file(snapshot,transfer));
  requireThat(!sending.has(path),'report in flight');
  sending.add(path);
  try {
    await requireMissing(path);
    await requireMissing(resolve(state,file(snapshot,!transfer)));
    await save(path,{event:snapshot,created:Date.now(),binding:call.binding,transfer});
    await send(state,call,snapshot,transfer,signal,path);
  } finally { sending.delete(path); }
}
const offsets=new Map();
export async function flushReports(state,call,lane='all',signal) {
  let left = 4;
  const names=(await readdir(state)).filter(n=>/^(pending|upload)-[a-f0-9]{32}-\d+\.json$/.test(n)).sort();
  if (!names.length) return;
  const bucket=state+'#'+lane;
  const start=(offsets.get(bucket)||0)%names.length;
  for (let i=0;i<names.length;i++) {
    const name=names[(start+i)%names.length];
    const path=resolve(state,name);
    if(lane!=='all' && (lane==='file')!==name.startsWith('upload-'))continue;
    if (sending.has(path)) continue;
    if (!left || (lane==='file' && signal?.aborted)) break;
    sending.add(path);
    try {
      const info=await lstat(path);
      requireThat(info.isFile() && info.uid===process.getuid() && !(info.mode&0o077) && info.nlink===1 && info.size<16384);
      const {event,created,binding,transfer}=JSON.parse(await readFile(path,'utf8'));
      requireThat(!transfer || name.startsWith('upload-'));
      left--;
      offsets.set(bucket,(start+i+1)%names.length);
      requireThat(binding===call.binding && Number.isSafeInteger(created) && file(checked(event),name.startsWith('upload-'))===name);
      if (Date.now()-created>=7*86400000) { if(transfer)await rename(path,path+'.review');else await unlink(path); continue; }

      await send(state,call,event,transfer,signal,path);
    } catch (err) {
      // A stale report must never prevent polling, or be retried as new work.
      if (err.status===403 || err.status===409) continue;
      if (err.status || err.name==='TimeoutError' || err.name==='AbortError') break;
    } finally { sending.delete(path); }
  }
}

// Reconcile only closed, expired journals from the same signed owner and device.
// The old protocol proves neither completion nor cancellation. Keep those records.
let cursor=0,archiveCursor=0;
export async function reconcile(state,call) {
  const now=Date.now();
  const entries=await readdir(state);
  const waiting=entries.filter(n=>/^archiving-[a-f0-9]{32}-[0-9]+\.json$/.test(n));
  for(let count=0;count<Math.min(8,waiting.length);count++){
    const filename=waiting[archiveCursor++%waiting.length],path=join(state,filename);
    try{
      const {binding,id,step,artifact}=JSON.parse(await readFile(path,'utf8'));
      if(binding!==call.binding || filename!=='archiving-'+id+'-'+step+'.json')continue;
      const {files}=await call({op:'archived',id,step});
      if(!Object.entries(validate(artifact)).every(([role,f])=>files?.some(x=>x.role===role && x.sha===f.sha)))continue;
      for(const {sha,size,ext} of files){
        await unlink(join(spool(state),mediaName(id,{sha,size,ext}))).catch(e=>{if(e.code!=='ENOENT')throw e;});
      }
      await unlink(path);
    }catch{/* Retain the staging copy until an authenticated confirmation. */}
  }
  for (const name of entries.filter(n=>/^pending-[a-f0-9]{32}-[0-9]+\.json\.review$/.test(n))) {
    const path=join(state,name);
    const info=await lstat(path).catch(()=>null);
    if (info?.isFile() && info.uid===process.getuid() && now-info.mtimeMs>7*86400000) await unlink(path).catch(()=>{});
  }
  const files=entries.filter(n=>/^[a-f0-9]{32}-[0-9]+\.json$/.test(n)).sort();
  for (let count=0;count<Math.min(3,files.length);count++) {
    const name=files[cursor++%files.length];
    const path=join(state,name);
    try {
      const st=await lstat(path);
      if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid() || (st.mode&0o077) || st.size>512) continue;
      const {id,step,expires}=JSON.parse(await readFile(path,'utf8'));
      if (name!==id+'-'+step+'.json' || !Number.isSafeInteger(expires) || expires>=now) continue;
      const r=await call({op:'status',id,step,text:reconcileMessage});
      if (r.protocol===protocol && r.closed===true) await rename(path,path+'.closed');
    } catch { /* A missing or unconfirmed record remains outside automatic execution. */ }
  }
}
