import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requireThat } from './utils.mjs';

export const limit = ext => ['jpg','png','webp','gif'].includes(ext) ? 9_900_000 : 29_900_000;
export const extensions = ['jpg','png','webp','gif','mp4','mov','m4v','mkv','webm','wav','mp3','zip','pdf'];
export function validate(a) {
  requireThat(a && typeof a === 'object' && Object.keys(a).every(k=>['original','preview'].includes(k)));
  for (const f of [a.original, ...(a.preview ? [a.preview] : [])]) {
    requireThat(f && Object.keys(f).every(k=>['sha','ext','size','duration'].includes(k)));
    requireThat(f && extensions.includes(f.ext) && Number.isSafeInteger(f.size) && f.size > 0 &&
      f.size <= 20 * 1024 ** 3 && typeof f.sha === 'string' && /^[a-f0-9]{64}$/.test(f.sha));
    requireThat(f.duration === undefined || (Number.isSafeInteger(f.duration) && f.duration > 0 && f.duration < 2147483647));
  }
  if (a.preview) requireThat(['mp4','jpg'].includes(a.preview.ext) && a.preview.size <= limit(a.preview.ext));
  return a;
}
export const name = (id,f) => {
  requireThat(/^[a-f0-9]{32}$/.test(id));
  validate({original:f});
  return id + '-' + f.sha + '.' + f.ext;
};
export async function digest(stream) {
  const h = createHash('sha256');
  for await (const part of stream) h.update(part);
  return h.digest('hex');
}
// The mount and its parent must be managed by the operator. Files are flat, never user paths.
async function checkedFile(root, id, f, full) {
  requireThat(await realpath(root) === resolve(root));
  const dir = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  let h;
  try {
    // On Linux pin the directory descriptor rather than walking a mutable path twice.
    const base = process.platform === 'linux' ? '/proc/self/fd/' + dir.fd : root;
    requireThat(await realpath(base) === resolve(root));
    h = await open(join(base, name(id,f)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } finally { await dir.close(); }
  try {
    const st = await h.stat();
    requireThat(st.isFile() && st.size === f.size && st.nlink === 1);
    if(full)requireThat(await digest(h.createReadStream({ autoClose:false, start:0 })) === f.sha, 'checksum mismatch');
    return h;
  } catch (err) { await h.close(); throw err; }
}
export const verified=(root,id,f)=>checkedFile(root,id,f,true);
// Only private SSD assets verified at commit use a metadata-only preflight.
export const preflight=(root,id,f)=>checkedFile(root,id,f,false);
export function bandwidth(bytesPerSecond=375000) {
  // Reserve at most one 64 KiB slice ahead. Feishu's bounded upload has
  // priority over bulk downloads and cannot time out behind a movie.
  const fast=[],bulk=[];
  let timer;
  function release(){
    timer=null;
    while(fast.length || bulk.length){
      const request=(fast.length?fast:bulk).shift();
      request.signal?.removeEventListener('abort',request.abort);
      request.resolve();
      if(request.signal?.aborted)continue;
      timer=setTimeout(release,Math.ceil(1000*request.bytes/bytesPerSecond));
      if(!fast.length && !bulk.length)timer.unref();
      break;
    }
  }
  return async function* paced(stream,priority=false,signal){
    for await(const b of stream){
      for(let i=0;i<b.length;i+=65536){
        const part=b.subarray(i,i+65536);
        signal?.throwIfAborted();
        await new Promise(resolve=>{
          const queue=priority?fast:bulk;
          const request={resolve,bytes:part.length,signal,abort(){
            const index=queue.indexOf(request);
            if(index!==-1)queue.splice(index,1);
            resolve();
          }};
          signal?.addEventListener('abort',request.abort,{once:true});
          queue.push(request);
          if(timer)timer.ref();
          else release();
        });
        signal?.throwIfAborted();
        yield part;
      }
    }
  };
}
export async function download(root, job, res, method = 'GET', days=7, pace=s=>s, local=false) {
  requireThat(job?.state === 'done' && job.result && job.updated > Date.now() - days * 86400000);
  const f = validate(JSON.parse(job.result).artifact).original;
  const h = await (local?preflight:verified)(root, job.id, f);
  const stop=new AbortController();
  const abort=()=>stop.abort();
  res.once?.('close',abort);
  try {
    res.writeHead(200, {
      'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
      'Content-Type':'application/octet-stream', 'Content-Length': f.size,
      'Content-Disposition':'attachment; filename="xiaoluo-' + job.id.slice(0,8) + '.' + f.ext + '"',
      'X-Accel-Buffering':'no'
    });
    if (method === 'HEAD') res.end();
    else await pipeline(pace(h.createReadStream({start:0,autoClose:false}),false,stop.signal), res);
  } finally { res.off?.('close',abort);await h.close(); }
}
