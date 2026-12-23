import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile, mkdir, lstat, realpath, unlink } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { requireThat, hash } from './queue.mjs';
import { envelope } from './auth.mjs';
import { dsh } from './agent.mjs';
import {channel} from 'node:diagnostics_channel';
import {valid,mediaKeys} from './preferences.mjs';
import {approvalClock} from './approval-clock.mjs';
import { extendedApprovalWindow } from './approval-hub.mjs';
import { macSettings } from './mac-settings.mjs';
import { hello, runUntil, workerVersion, receiverApprovals } from './protocol.mjs';
import { checked, report, flushReports, reconcile, requireNoReport, save } from './reports.mjs';
import { prepare } from './media.mjs';

export async function privateKey(dir) {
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
  const send = async (data,requestSignal) => {
    const r = await fetch(endpoint,{
      method:'POST',headers:{'Content-Type':'application/json'},body:envelope(key,data),
      redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(40000),signal,requestSignal].filter(Boolean))
    });
    if (!r.ok) throw Object.assign(Error('device unavailable'),{status:r.status});
    return r.json();
  };
  const device=createPublicKey(key).export({format:'der',type:'spki'}).toString('base64url');
  send.binding=hash(JSON.stringify([endpoint.href,device]));
  return send;
}
// The meeting plugin may share this Host. Only confirm a policy after the
// plugin accepts it. Polling remains independent if it is absent or outdated.
const applied=new WeakMap();
function syncMeeting(call,packet) {
  if (!packet || !/^[a-f0-9]{24}$/.test(packet.tag)) return;
  const payload={policy:packet.policy,tag:packet.tag,role:'mac',applied:false};
  channel('xiaoluo-room.meeting.v1').publish(payload);
  const prev=applied.get(call);
  if (!payload.applied || (prev?.tag===packet.tag && Date.now()-prev.at<60000)) return;
  applied.set(call,{tag:packet.tag,at:Date.now()});
  void Promise.resolve().then(()=>call({op:'meeting_ack',tag:packet.tag})).then(r=>{
    if(!r?.ok)applied.delete(call);
  }).catch(()=>applied.delete(call));
}
// A single poller serializes acceptance, not execution. Never start another
// poll until the previous claim is acknowledged. A lost claim is not retried.
export function executionPool() {
  const active=new Set(),foreground=new Set();
  let limit=1,probe;
  return {
    get idle(){return !active.size && !foreground.size && !probe},
    async ready(){while (active.size>=limit) await Promise.race(active)},
    async drain(){await Promise.all([...active,...foreground,probe])},
    diagnostic(run){
      if (!probe) probe=run().finally(()=>{probe=undefined});
      return probe;
    },
    async accept(workers,run,quick=false){
      if (!valid('macWorkers',workers)) {await this.drain();return run()}
      limit=workers;
      const lane=quick?foreground:active;
      if (quick) await Promise.all(foreground);
      else await this.ready();
      const accepted=Promise.withResolvers();
      const task=run(accepted.resolve).then(accepted.resolve,err=>{
        accepted.reject(err);
        console.warn('[room] worker stopped, check task status');
      }).finally(()=>lane.delete(task));
      lane.add(task);
      await accepted.promise;
      return true;
    }
  };
}
// A free receiver has exactly one long poll. During work a separate, short
// signed contact can carry a probe even when the model has no output.
export async function once(opts) {
  const {call,mode='host',available=true}=opts;
  const reply=await call({op:'poll',text:hello(mode,available)});
  const {job,protocol}=reply;
  syncMeeting(call,reply.meeting);
  const sync=opts.settings?.sync(reply);
  if (!job?.diagnostic) await sync;
  if (protocol===3 && reply.approvalCapabilities===1) {
    const capabilities=receiverApprovals(mode,opts.approvalMode);
    // Old hosts require the original poll/claim vocabulary. Only reply to
    // an explicit capability offer. Idle polls report changes just once.
    if (!job && reply.reportedPolicy!==capabilities.policy)
      await call({protocol,op:'approvalCapabilities',capabilities},AbortSignal.timeout(3500));
    opts={...opts,capabilities};
  }
  // A new Desktop receiver must complete a real authenticated round trip
  // before its local installer commits. No job is claimed for this check.
  if (available && protocol===3 && mode==='host') await opts.onReady?.();
  if (!job) return false;
  if ((!available || opts.settings?.ready()===false) && !job.diagnostic) {
    // An unupgraded server ignores capabilities. Do not claim a job we cannot run.
    await delay(5000,undefined,{signal:opts.signal});
    return false;
  }
  if (opts.pool && job.diagnostic)
    return opts.pool.diagnostic(()=>execute(opts,job,protocol===3));
  if (opts.pool && mode==='host' && protocol===3)
    return opts.pool.accept(reply.workers,accepted=>execute(opts,job,true,accepted),!!job.quick);
  return execute(opts,job,protocol===3);
}

async function execute(opts,job,modern,accepted) {
  const {call,state,ask,output,signal,mode='host',available=true,heartbeatMs=25000}=opts;
  const {id,step}=job;
  requireThat(/^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(step) && step>=0 &&
    job.target==='mac' && Number.isSafeInteger(job.expires) && job.expires>Date.now());
  const path=join(state,id+'-'+step+'.json');
  const journal=phase=>save(path,{id,step,phase,expires:job.expires});
  const wrap=data=>({...data,id,step,...(modern?{protocol:3}:{})});
  const event=data=>call(wrap(data));
  await requireNoReport(state,job);
  await journal('offered');
  const claimed=await event({op:'claim',...(opts.capabilities?{capabilities:opts.capabilities}:{})});
  requireThat(claimed.state==='running');
  // The original installer stored the mount root in this layout. Only map
  // that exact local relationship. Preserve explicitly configured media roots.
  const root=claimed.mediaLayout==='agent-room-media' && opts.workspace && opts.root &&
    resolve(opts.workspace)===resolve(opts.root,'agent') ? resolve(opts.workspace,'room-media') : opts.root;
  accepted?.();
  const approval=modern && !job.diagnostic && mode!=='headless' && claimed.approvalVersion===1 &&
    /^[a-f0-9]{32}$/.test(claimed.approvalLease) ?
    (request,signal)=>call(wrap({op:'approval',lease:claimed.approvalLease,request}),signal) : undefined;
  // Only an explicit offer on this claim can extend the local timer. A 2.3.0
  // host rejects approval/open requests with deadlines beyond its 5 min window.
  const negotiated=approval && valid('approvalMinutes',claimed.approvalWindowMs/60000) &&
    Number.isSafeInteger(claimed.approvalWindowMs) && Number.isSafeInteger(claimed.approvalBudgetMs) &&
    valid('waitWindows',claimed.approvalBudgetMs/claimed.approvalWindowMs);
  const media=negotiated && mediaKeys.every(k=>valid(k,claimed.media?.[k])) ? claimed.media : undefined;
  const approvalWindowMs=negotiated?claimed.approvalWindowMs:approval && claimed.approvalWindowMs===extendedApprovalWindow
    ? extendedApprovalWindow : undefined;
  const cancel=new AbortController();
  const until=runUntil(job.expires);
  const clock=negotiated?approvalClock(until,claimed.approvalBudgetMs):undefined;
  const timeout=clock?.signal??AbortSignal.timeout(Math.max(1,until-Date.now()));
  const active=AbortSignal.any([cancel.signal,timeout,...(signal?[signal]:[])]);
  let stopped=false, polling=false, checking=false, timer, lastProgress=0;
  // A slow "started" request must not overwrite an approval notice. Coalesce
  // newer progress while one is in flight and retry a lost notice on contact.
  let sending=false, latest;
  async function flushProgress() {
    if (sending || stopped || active.aborted || !latest) return;
    sending=true;
    try {
      while (latest && !stopped && !active.aborted) {
        const text=latest;
        latest=undefined;
        try { await event({op:'progress',text}); }
        catch { if (!latest) { latest=text; break; } }
      }
    } finally { sending=false; }
  }
  const progress=text=>{
    if (stopped || active.aborted) return;
    lastProgress=Date.now();
    latest=text;
    void flushProgress();
  };
  async function contact() {
    if (polling || stopped || active.aborted) return;
    polling=true;
    try {
      const r=await call({op:'status',id,step,text:hello(mode,available)});
      if (stopped || active.aborted) return;
      syncMeeting(call,r.meeting);
      void opts.settings?.sync(r);
      if (r.active===false) cancel.abort();
      else void flushProgress();
      if (!checking && r.protocol===3 && r.probe?.diagnostic && r.probe.id!==id) {
        checking=true;
        const run=()=>execute(opts,r.probe,true);
        void (opts.pool?opts.pool.diagnostic(run):run()).catch(()=>{}).finally(()=>{checking=false});
      }
    } catch { /* A missed connection is not permission to run another copy. */ }
    finally { polling=false; }
  }
  let result;
  try {
    await journal('claimed');
    active.throwIfAborted();
    if (job.diagnostic) {
      const probe=join(root,'.probe-'+id);
      const budget=AbortSignal.any([active,AbortSignal.timeout(8000)]);
      let verified=false;
      const io=async()=>{
        requireThat(await realpath(root)===resolve(root));
        budget.throwIfAborted();
        await writeFile(probe,id,{flag:'wx',mode:0o600});
        try {
          if (claimed.mediaLayout==='agent-room-media') {
            for(const backoff of [0,250,750,1500,2500]) {
              if(backoff) await delay(backoff,undefined,{signal:budget});
              budget.throwIfAborted();
              const status=await call(wrap({op:'status',text:hello(mode,available)}),budget);
              requireThat(status.active);
              if(status.probeVisible===true){verified=true;break;}
            }
          }
        } finally {await unlink(probe);}
      };
      await Promise.race([io(),new Promise((_,reject)=>{
        budget.addEventListener('abort',()=>reject(budget.reason),{once:true});
      })]);
      const storage=verified?'媒体目录已验证 Mac 写入、服务器读取':claimed.mediaLayout==='agent-room-media'?
        'Mac 可写，服务器未读到探针，请核对媒体目录':'共享目录可写';
      const tracking=mode==='host' && opts.tracking!==undefined ? (opts.tracking?' · 后台作业可跟踪':' · 无后台作业接口') : '';
      result={op:'finish',text:'Mac 接收器 '+workerVersion+' · '+mode+' · '+storage+' · '+(available?'执行器自检通过':'执行器未就绪')+tracking};
    } else {
      timer=setInterval(contact,heartbeatMs);
      timer.unref();
      const out=join(output,id+'-'+step);
      await mkdir(out,{recursive:true,mode:0o700});
      requireThat(await realpath(out)===resolve(out));
      active.throwIfAborted();
      await journal('started');
      progress(job.quick?'Mac 子代理正在分析':'已启动本机任务');
      result=await ask({...job,expires:until,clock,reviewPolicy:claimed.reviewPolicy,approvalDetails:claimed.approvalDetails,
        stepPolicy:claimed.stepPolicy,approvalWindowMs},out,active,kind=>{
        if (kind==='approval') progress('等待 Mac 工具审批');
        else if (kind==='sandbox') progress('本机沙箱拦截了命令，正在核对权限');
        else if (kind==='background') progress('DSH 后台作业运行中');
        else if (kind==='collecting') progress('后台作业已结束，正在核验产物');
        else if (kind==='resumed') progress('审批已结束，等待 DSH');
        else if (Date.now()-lastProgress>=30000) progress('DSH 有新输出');
      },opts.settings?.prepare(),approval,approvalWindowMs);
      active.throwIfAborted();
      if (result.filename) {
        requireThat(result.op==='finish');
        const r=await event({op:'status',text:hello(mode,available)});
        requireThat(r.active);
        void opts.settings?.sync(r);
        progress('正在校验媒体');
        result.artifact=await prepare({root,out,filename:result.filename,id,signal:active,media});
      }
    }
    if (!modern && ['failed','needs_input','needs_approval'].includes(result.op)) {
      result={op:'finish',text:'未完成，请核对。'+result.text};
    }
    checked({id,step,protocol:3,op:result.op,text:result.text,artifact:result.artifact});
  } catch (err) {
    await journal('uncertain').catch(()=>{});
    if (modern) await report(state,call,wrap({op:'uncertain'})).catch(()=>{});
    else await event({op:'uncertain'}).catch(()=>{});
    throw err;
  } finally { clock?.close(); stopped=true; clearInterval(timer); }
  // A lost response must never cause the model or an external action to run again.
  const terminal=wrap({op:result.op,text:result.text,artifact:result.artifact});
  if (modern) await report(state,call,terminal);
  else {
    await call(terminal);
    await unlink(path);
  }
  return true;
}

function localHarness(config,connection) {
  let harness;
  return {
    get harness() { return harness; },
    get tracking() {
      try {return typeof connection?.interactionScope?.get?.('jobs')?.list==='function';}
      catch {return false;}
    },
    async check(signal) {
      if (!harness) {
        const {HarnessClient}=await import(pathToFileURL(config.client));
        harness=new HarnessClient({...(connection||{baseUrl:config.baseUrl}),workspace:config.workspace,
          autostart:false,rpcIdPrefix:'room',competitiveApprovals:true});
      }
      await harness.ensureRunning({signal});
      return true;
    },
    ask(job,out,signal,update,prepare,approval,approvalWindowMs) {
      return dsh(harness,config.workspace,signal,update,{prepare,scope:connection?.interactionScope,requireToolApproval:!!connection,
        approval,approvalWindowMs})(config.approvalMode==='strict'?{...job,reviewPolicy:0}:job,out);
    }
  };
}

export async function listen(config,signal,connection,onReady) {
  const key=await privateKey(config.state);
  // An OS-managed lock dies with the receiver. A stale PID file cannot prevent reconnect.
  const lock=new DatabaseSync(join(config.state,'receiver.sqlite'));
  try {
    // A legacy receiver releases this SQLite lock asynchronously on HMR.
    // Never block the event loop that still has to finish its disposal.
    for (let i=0;;i++) {
      signal?.throwIfAborted();
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (e) {
        if (e.errcode!==5 || i>=40) throw e;
        await delay(250,undefined,{signal});
      }
    }
    await receive(config,signal,connection,key,onReady);
  } finally { lock.close(); }
}
async function receive(config,signal,connection,key,onReady) {
  const {state,endpoint,baseUrl}=config;
  const mode=config.runner==='headless'?'headless':connection?'host':'local';
  if (mode==='local') requireThat(['127.0.0.1','[::1]'].includes(new URL(baseUrl).hostname));
  const runner=mode==='headless' ? (await import('./standalone.mjs')).standalone(config) : localHarness(config,connection);
  const call=transport(endpoint,key,signal);
  const settings=await macSettings({state,call,client:()=>runner.harness,signal});
  await pollReceiver(config,signal,{mode,runner,call,settings,onReady});
}

export async function pollReceiver(config,signal,{mode,runner,call,settings,onReady}) {
  const {state,output,root}=config;
  const pool=executionPool();
  let backoff=1000,lastFlush=-Infinity,flushing,reviewAt=0,reviewing;
  // Retry within the usual 45 s result reserve, even during a long poll,
  // connection backoff or a serial worker's model turn. Only replay reports.
  const interval=15000;
  function retryReports() {
    const now=Date.now();
    if (signal?.aborted || flushing || (now>=lastFlush && now-lastFlush<interval)) return;
    lastFlush=now;
    flushing=flushReports(state,call).catch(()=>{}).finally(()=>{flushing=undefined});
  }
  const timer=setInterval(retryReports,interval);
  timer.unref();
  while (!signal?.aborted) {
    try {
      retryReports();
      if (pool.idle && !reviewing && Date.now()>=reviewAt) {
        reviewAt=Date.now()+15*60000;
        reviewing=reconcile(state,call).catch(()=>{}).finally(()=>{reviewing=undefined});
      }
      const deadline=AbortSignal.timeout(mode==='headless'?22000:6000);
      const available=settings.ready() && await runner.check(signal?AbortSignal.any([deadline,signal]):deadline).catch(()=>false);
      if (signal?.aborted) break;
      // Even when all work slots are busy the single poll remains open for
      // a foreground question or probe. The server enforces the work cap.
      await once({pool,call,state,workspace:config.workspace,tracking:runner.tracking,onReady,ask:runner.ask,output,root,available,mode,signal,settings,approvalMode:config.approvalMode});
      backoff=1000;
    } catch {
      if (signal?.aborted) break;
      if (backoff===1000) console.warn('[room] contact interrupted, retrying');
      await delay(backoff+Math.floor(Math.random()*500),undefined,{signal}).catch(()=>{});
      backoff=Math.min(60000,backoff*2);
    }
  }
  clearInterval(timer);
  await Promise.all([flushing,reviewing]);
  await pool.drain();
  await settings.drain();
}

if (import.meta.main) {
  const [cmd,path]=process.argv.slice(2);
  if (cmd==='init' && path) console.log(await init(resolve(path)));
  else if (cmd==='listen' && path) {
    const config=basename(path)==='worker.local.json' ? await (await import('./standalone.mjs')).readWorkerConfig(resolve(path))
      : JSON.parse(await readFile(path,'utf8'));
    requireThat(config.runner===undefined || (config.runner==='headless' && basename(path)==='worker.local.json'));
    const controller=new AbortController();
    for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>controller.abort());
    await listen(config,controller.signal);
  } else throw Error('usage: node src/mac.mjs init STATE_DIR | listen CONFIG_FILE');
}
