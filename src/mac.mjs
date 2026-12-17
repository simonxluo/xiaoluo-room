import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile, mkdir, open, lstat, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { requireThat, hash } from './queue.mjs';
import { envelope } from './auth.mjs';
import { dsh } from './agent.mjs';
import { prepare } from './media.mjs';

async function privateKey(dir) {
  const st = await lstat(dir);
  requireThat(st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid());
  const path = join(dir,'device.pem');
  const entry = await lstat(path);
  requireThat(entry.isFile() && entry.nlink === 1 && !(entry.mode & 0o077) && entry.uid === process.getuid());
  const key = createPrivateKey(await readFile(path));
  requireThat(key.asymmetricKeyType === 'ed25519');
  return key;
}
export async function init(dir) {
  const path = join(dir,'device.pem');
  await mkdir(dir,{recursive:true,mode:0o700});
  const st = await lstat(dir);
  requireThat(st.isDirectory() && !(st.mode & 0o077), 'use a private device directory');
  try {
    const pair = generateKeyPairSync('ed25519');
    await writeFile(path,pair.privateKey.export({format:'pem',type:'pkcs8'}),{flag:'wx',mode:0o600});
  } catch (err) { if (err.code !== 'EEXIST') throw err; }
  const key = createPublicKey(await privateKey(dir)).export({type:'spki',format:'der'}).toString('base64url');
  return {publicKey:key, fingerprint:hash(key).slice(0,12)};
}

export function transport(url,key,signal) {
  const origin = new URL(url);
  requireThat(!origin.search && !origin.hash && origin.pathname.endsWith('/'));
  const endpoint = new URL('device',origin);
  requireThat(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password);
  return async data => {
    const r = await fetch(endpoint,{
      method:'POST',headers:{'Content-Type':'application/json'},body:envelope(key,data),
      redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(40000),...(signal ? [signal] : [])])
    });
    requireThat(r.ok);
    return r.json();
  };
}
export async function once({call, state, root, ask, output}) {
  const {job} = await call({op:'poll'});
  if (!job) return false;
  const {id,step} = job;
  requireThat(/^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(step) && step>=0 &&
    job.target === 'mac' && job.expires > Date.now());
  const path = join(state,id+'-'+step+'.json');
  const journal = await open(path,'w',0o600);
  try {
    await journal.writeFile(JSON.stringify({id,step,expires:job.expires}));
    await journal.sync();
  } finally { await journal.close(); }
  const event = data => call({...data,id,step});
  const claimed = await event({op:'claim'});
  requireThat(claimed.state==='running');
  let result;
  try {
    const out = join(output,id+'-'+step);
    if (job.diagnostic) {
      requireThat(await realpath(root) === resolve(root));
      const probe = join(root,'.probe-'+id);
      await writeFile(probe,id,{flag:'wx',mode:0o600});
      await unlink(probe);
      result = {op:'finish',text:'Mac 已领单，共享目录可写。'};
    } else {
      await mkdir(out,{recursive:true,mode:0o700});
      requireThat(await realpath(out) === resolve(out));
      result = await ask(job,out);
      requireThat(['finish','handoff'].includes(result.op));
      if (result.filename) {
        requireThat(result.op==='finish' && (await event({op:'status'})).active);
        await event({op:'progress',text:'正在处理媒体'});
        result.artifact = await prepare({root,out,filename:result.filename,id,
          signal:AbortSignal.timeout(Math.max(1,job.expires-Date.now()))});
      }
    }
    await event({op:result.op,text:result.text,artifact:result.artifact});
    await unlink(path);
    return true;
  } catch (err) {
    // Never ask DSH again on a lost receipt. A committed result makes this transition stale.
    await event({op:'uncertain'}).catch(()=>{});
    throw err;
  }
}
export async function listen(config,signal,connection) {
  const {state,client,endpoint,workspace,baseUrl,output,root} = config;
  if (!connection) requireThat(['127.0.0.1','[::1]'].includes(new URL(baseUrl).hostname));
  const {HarnessClient} = await import(pathToFileURL(client));
  const h = new HarnessClient({...(connection || {baseUrl}),workspace,autostart:false,rpcIdPrefix:'room'});
  const call = transport(endpoint,await privateKey(state),signal);
  const ask = dsh(h,workspace,signal);
  let backoff = 1000;
  while (!signal?.aborted) {
    try {
      await h.ensureRunning({signal:AbortSignal.timeout(6000)});
      if (signal?.aborted) return;
      await once({call,state,ask,output,root});
      backoff = 1000;
    } catch {
      if (backoff === 1000) console.warn('[room] device unavailable, backing off');
      await delay(backoff+Math.floor(Math.random()*500),undefined,{signal});
      backoff = Math.min(60000,backoff*2);
    }
  }
}
if (import.meta.main) {
  const [cmd,path] = process.argv.slice(2);
  if (cmd==='init' && path) console.log(await init(resolve(path)));
  else if (cmd==='listen' && path) await listen(JSON.parse(await readFile(path,'utf8')));
  else throw Error('usage: node src/mac.mjs init STATE_DIR | listen CONFIG_FILE');
}
