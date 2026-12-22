import { open, rename, readFile, readdir, lstat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireThat } from './queue.mjs';
import { safeText } from './privacy.mjs';
import { validate } from './files.mjs';

// Only signed, idempotent terminal reports are retryable. Never replay work or a claim.
const terminal = new Set(['finish','handoff','uncertain','needs_input','needs_approval','failed']);
const suffix = event => event.id+'-'+event.step;
const file = event => 'pending-'+suffix(event)+'.json';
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
  const path=resolve(state,file(event));
  requireThat(!sending.has(path),'report in flight');
  await requireMissing(path);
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
    && Number.isSafeInteger(event.step) && event.step>=0 && event.protocol===3);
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
async function send(state,call,event) {
  const reply = await call(checked(event));
  requireThat(reply.protocol===3 && typeof reply.state==='string');
  if (reply.state==='unknown') await rename(join(state,file(event)),join(state,file(event))+'.review');
  else await unlink(join(state,file(event)));
  await unlink(join(state,suffix(event)+'.json')).catch(()=>{});
}
export async function report(state,call,event) {
  const snapshot=JSON.parse(JSON.stringify(checked(event)));
  const path=resolve(state,file(snapshot));
  requireThat(!sending.has(path),'report in flight');
  sending.add(path);
  try {
    await requireMissing(path);
    await save(path,{event:snapshot,created:Date.now(),binding:call.binding});
    await send(state,call,snapshot);
  } finally { sending.delete(path); }
}
const offsets=new Map();
export async function flushReports(state,call) {
  let left = 4;
  const names=(await readdir(state)).filter(n=>/^pending-[a-f0-9]{32}-\d+\.json$/.test(n)).sort();
  if (!names.length) return;
  const start=(offsets.get(state)||0)%names.length;
  for (let i=0;i<names.length;i++) {
    const name=names[(start+i)%names.length];
    const path=resolve(state,name);
    if (sending.has(path)) continue;
    if (!left--) break;
    offsets.set(state,(start+i+1)%names.length);
    sending.add(path);
    try {
      const info=await lstat(path);
      requireThat(info.isFile() && info.uid===process.getuid() && !(info.mode&0o077) && info.nlink===1 && info.size<16384);
      const {event,created,binding}=JSON.parse(await readFile(path,'utf8'));
      requireThat(binding===call.binding && Number.isSafeInteger(created) && file(checked(event))===name);
      if (Date.now()-created>=7*86400000) { await unlink(path); continue; }

      await send(state,call,event);
    } catch (err) {
      // A stale report must never prevent polling, or be retried as new work.
      if (err.status===403 || err.status===409) continue;
      if (err.status || err.name==='TimeoutError' || err.name==='AbortError') break;
    } finally { sending.delete(path); }
  }
}

// Reconcile only closed, expired journals from the same signed owner and device.
// The old protocol proves neither completion nor cancellation. Keep those records.
let cursor=0;
export async function reconcile(state,call) {
  const now=Date.now();
  const entries=await readdir(state);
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
      const r=await call({op:'status',id,step,text:'xl3:reconcile'});
      if (r.protocol===3 && r.closed===true) await rename(path,path+'.closed');
    } catch { /* A missing or unconfirmed record remains outside automatic execution. */ }
  }
}
