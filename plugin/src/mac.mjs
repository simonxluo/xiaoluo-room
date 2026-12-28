import {hasMeetingTransport,provideMeetingTransport} from './conversation/meeting-transport.mjs';
import {protocol as wireVersion,approvalVersion} from './features.mjs';
import {env} from './env.mjs';
import { binaryTransport,materialize,spool } from './worker/file-mac.mjs';
import { progressBuffer } from './worker/progress.mjs';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile, mkdir, lstat, realpath, unlink } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import {openLedger,executed,recordExecution,withReceiverLock} from './persistence/execution-ledger.mjs';
import {loadHarnessClient} from './execution/im-adapter.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { requireThat, hash } from './utils.mjs';
import { envelope } from './auth.mjs';
import { dsh } from './agent.mjs';
import {channel} from 'node:diagnostics_channel';
import {valid,mediaKeys} from './room-config.mjs';
import {approvalClock} from './execution/approval-clock.mjs';
import { macSettings } from './worker/mac-settings.mjs';
import { hello, runUntil, workerVersion, receiverApprovals } from './protocol.mjs';
import { checked, report, flushReports, reconcile, requireNoReport, save } from './worker/reports.mjs';
import { prepare } from './worker/media.mjs';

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
      redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(env.timing.deviceRequestMs),signal,requestSignal].filter(Boolean))
    });
    if (!r.ok) throw Object.assign(Error('device unavailable'),{status:r.status});
    return r.json();
  };
  const device=createPublicKey(key).export({format:'der',type:'spki'}).toString('base64url');
  send.file=binaryTransport(origin,key,signal);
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
  requireThat(protocol===wireVersion,'unsupported Room protocol');
  for(const entry of reply.cancelled||[])opts.activeSteps?.get(entry.id+'-'+entry.step)?.abort();
  opts={...opts,fileV1:mode==='host' && reply.fileV1===1 && !!call.file && !!call.binding && !job?.quick,
    progressMs:[0,100].includes(reply.progressMs)?reply.progressMs:0};
  syncMeeting(call,reply.meeting);
  const sync=opts.settings?.sync(reply);
  if (!job?.diagnostic) await sync;
  if (reply.approvalCapabilities===1) {
    const capabilities=receiverApprovals(mode,opts.approvalMode);
    // Idle polls report changes just once.
    if (!job && reply.reportedPolicy!==capabilities.policy)
      await call({protocol,op:'approvalCapabilities',capabilities},AbortSignal.timeout(3500));
    opts={...opts,capabilities};
  }
  // A new Desktop receiver must complete a real authenticated round trip
  // before its local installer commits. No job is claimed for this check.
  if (available && mode==='host' && opts.settings?.ready()!==false) await opts.onReady?.();
  if (!job) return false;
  if ((!available || opts.settings?.ready()===false) && !job.diagnostic) {
    await delay(5000,undefined,{signal:opts.signal});
    return false;
  }
  if (opts.pool && job.diagnostic)
    return opts.pool.diagnostic(()=>execute(opts,job));
  if (opts.pool && mode==='host')
    return opts.pool.accept(reply.workers,accepted=>execute(opts,job,accepted),!!job.quick);
  return execute(opts,job);
}

// Only the paired device chooses local paths. The negotiated media directory must
// survive moving the development workspace off the shared mount.
export function deliveryRoot({root,workspace,mediaRoot},layout){
  if(mediaRoot)return mediaRoot;
  if(layout==='agent-room-media' && root && workspace && resolve(workspace)===resolve(root,'agent'))
    return resolve(root,'agent','room-media');
  return root;
}

function transientContact(err) {
  if (err?.name==='AbortError') return false;
  if (err?.status!==undefined) return [502,503,504].includes(err.status);
  // Node fetch wraps socket and DNS failures in a TypeError with a cause.
  return err?.name==='TimeoutError' || [
    'UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT',
    'ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','EAI_AGAIN','ENOTFOUND','ENETDOWN','ENETUNREACH','EHOSTUNREACH'
  ].includes(err?.cause?.code??err?.code);
}

// Only repeat the signed status query. The model has finished and no file has been staged yet.
async function mediaStatus(call,{id,step},text,active) {
  const signal=AbortSignal.any([active,AbortSignal.timeout(env.timing.deviceRequestMs)]);
  const check=async()=>{
    signal.throwIfAborted();
    const reply=await call({op:'status',text,id,step,protocol:wireVersion},signal);
    signal.throwIfAborted();
    return reply;
  };
  try {return await check();}
  catch (err) {
    signal.throwIfAborted();
    if (!transientContact(err)) throw err;
  }
  await delay(env.timing.mediaRetryMs,undefined,{signal});
  return check();
}

async function execute(opts,job,accepted) {
  const {call,state,ask,output,signal,mode='host',available=true,heartbeatMs=25000}=opts;
  if (!job.diagnostic && opts.settings?.ready()===false) return false;
  // Keep the approved selection for this offer through claim and input download.
  const prepareModel=job.diagnostic || mode==='headless' ? undefined : opts.settings?.prepare();
  const {id,step}=job;
  requireThat(/^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(step) && step>=0 &&
    job.target==='mac' && Number.isSafeInteger(job.expires) && job.expires>Date.now());
  const path=join(state,id+'-'+step+'.json');
  const journal=phase=>save(path,{id,step,phase,expires:job.expires});
  const wrap=data=>({...data,id,step,protocol:wireVersion});
  const event=data=>call(wrap(data));
  await requireNoReport(state,job);
  const mark=call.binding && !job.diagnostic?hash(JSON.stringify([call.binding,id,step])):null;
  if(mark && executed(opts.ledger,mark))throw Error('step already executed');
  await journal('offered');
  const claimed=await event({op:'claim',...(opts.fileV1?{fileV1:1}:{}),...(opts.capabilities?{capabilities:opts.capabilities}:{})});
  requireThat(claimed.state==='running');
  const direct=opts.fileV1 && claimed.fileV1===1;
  const root=direct?spool(state):deliveryRoot(opts,claimed.mediaLayout);
  accepted?.();
  const approval=!job.diagnostic && mode!=='headless' && claimed.approvalVersion===approvalVersion &&
    /^[a-f0-9]{32}$/.test(claimed.approvalLease) ?
    (request,signal)=>call(wrap({op:'approval',lease:claimed.approvalLease,request}),signal) : undefined;
  // Only a valid window and budget on this claim can extend the local timer.
  const negotiated=approval && valid('approvalMinutes',claimed.approvalWindowMs/60000) &&
    Number.isSafeInteger(claimed.approvalWindowMs) && Number.isSafeInteger(claimed.approvalBudgetMs) &&
    valid('waitWindows',claimed.approvalBudgetMs/claimed.approvalWindowMs);
  const media=negotiated && mediaKeys.every(k=>valid(k,claimed.media?.[k])) ? claimed.media : undefined;
  const approvalWindowMs=negotiated?claimed.approvalWindowMs:undefined;
  const cancel=new AbortController();
  opts.activeSteps?.set(id+'-'+step,cancel);
  const until=runUntil(job.expires);
  const clock=negotiated?approvalClock(until,claimed.approvalBudgetMs):undefined;
  const timeout=clock?.signal??AbortSignal.timeout(Math.max(1,until-Date.now()));
  const active=AbortSignal.any([cancel.signal,timeout,...(signal?[signal]:[])]);
  let mediaSignal;
  const finishStep=()=>{
    clock?.close();stopped=true;clearInterval(timer);
    opts.activeSteps?.delete(id+'-'+step);
  };
  let stopped=false, polling=false, checking=false, timer, lastProgress=0;
  // A slow "started" request must not overwrite an approval notice. Coalesce
  // newer progress while one is in flight and retry a lost notice on contact.
  const buffer=progressBuffer((text,s)=>call(wrap({op:'progress',text}),s),opts.progressMs);
  const progress=text=>{
    if(stopped || active.aborted)return;
    lastProgress=Date.now();
    buffer.push(text);
  };
  async function contact() {
    if (polling || stopped || (mediaSignal??active).aborted) return;
    polling=true;
    try {
      const r=await call({op:'status',id,step,text:hello(mode,available)});
      if (stopped || (mediaSignal??active).aborted) return;
      syncMeeting(call,r.meeting);
      void opts.settings?.sync(r);
      if (r.active===false) cancel.abort();
      else void buffer.flush();
      if (!checking && r.protocol===wireVersion && r.probe?.diagnostic && r.probe.id!==id) {
        checking=true;
        const run=()=>execute(opts,r.probe);
        void (opts.pool?opts.pool.diagnostic(run):run()).catch(()=>{}).finally(()=>{checking=false});
      }
    } catch { /* A missed connection is not permission to run another copy. */ }
    finally { polling=false; }
  }
  let result,transfer=false;
  try {
    await journal('claimed');
    active.throwIfAborted();
    if (job.diagnostic && direct){
      const reply=await call.file({op:'probe',id,step},undefined,active);
      requireThat(reply.ok);
      result={op:'finish',text:'Mac 接收器 '+workerVersion+' · '+mode+' · 已验证服务器本地收件 · '+(available?'执行器自检通过':'执行器未就绪')};
    }else if (job.diagnostic) {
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
      const out=join(direct?join(state,'work'):output,id+'-'+step);
      if (!job.quick) {
        await mkdir(out,{recursive:true,mode:0o700});
        requireThat(await realpath(out)===resolve(out));
      }
      active.throwIfAborted();
      if(direct && claimed.hasInputs)job.inputs=await materialize(state,call,{id,step},out,active);
      if(mark)recordExecution(opts.ledger,mark);
      await journal('started');
      progress(job.quick?'Mac 子代理正在分析':'已启动本机任务');
      result=await ask({...job,expires:until,clock,reviewPolicy:claimed.reviewPolicy,approvalDetails:claimed.approvalDetails,
        ownerReview:claimed.ownerReview===1,stepPolicy:claimed.stepPolicy,approvalWindowMs},out,active,kind=>{
        if (kind==='approval') buffer.urgent('等待 Mac 工具审批');
        else if (kind==='compacting') progress('正在压缩任务上下文');
        else if (kind==='compacted') progress('上下文已压缩，正在继续原任务');
        else if (kind==='compact-failed') progress('上下文压缩未成功，等待 DSH 回执');
        else if (kind==='checking') progress('正在核对压缩后的任务进度');
        else if (kind==='sandbox') progress('本机沙箱拦截了命令，正在核对权限');
        else if (kind==='background') progress('DSH 后台作业运行中');
        else if (kind==='collecting') progress('后台作业已结束，正在核验产物');
        else if (kind==='resumed') buffer.urgent('审批已结束，任务执行中');
        else if (Date.now()-lastProgress>=30000) progress('DSH 有新输出');
      },prepareModel,approval,approvalWindowMs);
      active.throwIfAborted();
      if (result.filename) {
        requireThat(result.op==='finish');
        const r=await mediaStatus(call,job,hello(mode,available),active);
        active.throwIfAborted();
        requireThat(r?.protocol===wireVersion && r.active===true);
        void opts.settings?.sync(r);
        progress('正在校验媒体');
        if(direct){
          const remaining=job.expires+(clock?.deadline??until)-until-Date.now();
          requireThat(remaining>0,'expired media');
          mediaSignal=AbortSignal.any([cancel.signal,AbortSignal.timeout(remaining),...(signal?[signal]:[])]);
          await mkdir(root,{recursive:true,mode:0o700});
        }
        const delivery=mediaSignal??active;
        result.artifact=await prepare({root,out,filename:result.filename,id,signal:delivery,media});
        delivery.throwIfAborted();
      }
    }
    checked({id,step,protocol:wireVersion,op:result.op,text:result.text,artifact:result.artifact});
    transfer=direct && !!result.artifact;
  } catch (err) {
    await journal('uncertain').catch(()=>{});
    await report(state,call,wrap({op:'uncertain'})).catch(()=>{});
    throw err;
  } finally {
    buffer.close();
    if(!transfer)finishStep();
  }
  // A lost response must never cause the model or an external action to run again.
  const terminal=wrap({op:result.op,text:result.text,artifact:result.artifact});
  if(transfer){
    try {await report(state,call,terminal,true,mediaSignal);}
    finally{finishStep();}
  }
  else await report(state,call,terminal);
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
        const HarnessClient=await loadHarnessClient(config.client);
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
  return withReceiverLock(join(config.state,'receiver.sqlite'),signal,
    ()=>receive(config,signal,connection,key,onReady));
}
async function receive(config,signal,connection,key,onReady) {
  const {state,endpoint,baseUrl}=config;
  const mode=config.runner==='headless'?'headless':connection?'host':'local';
  if (mode==='local') requireThat(['127.0.0.1','[::1]'].includes(new URL(baseUrl).hostname));
  const runner=mode==='headless' ? (await import('./worker/standalone.mjs')).standalone(config) : localHarness(config,connection);
  const call=transport(endpoint,key,signal);
  const settings=await macSettings({state,call,client:()=>runner.harness,signal,mode});
  // A different state directory may have completed startup during the awaits.
  requireThat(!hasMeetingTransport('mac'),'Mac receiver already active');
  const ledger=openLedger(join(state,'executed.sqlite'));
  // Only this lock holder may lend the paired transport to a local panel.
  const detach=provideMeetingTransport('mac',call);
  try{await pollReceiver(config,signal,{mode,runner,call,settings,onReady,ledger});}
  finally{detach();ledger.close();}
}

export async function pollReceiver(config,signal,{mode,runner,call,settings,onReady,ledger}) {
  const {state,output,root}=config;
  const pool=executionPool(), activeSteps=new Map();
  let backoff=1000,lastFlush=-Infinity,flushing,transferring,reviewAt=0,reviewing;
  // Retry within the usual 45 s result reserve, even during a long poll,
  // connection backoff or a serial worker's model turn. Only replay reports.
  const interval=15000;
  function retryReports() {
    const now=Date.now();
    if (signal?.aborted || (now>=lastFlush && now-lastFlush<interval)) return;
    lastFlush=now;
    flushing??=flushReports(state,call,'text',signal).catch(()=>{}).finally(()=>{flushing=undefined});
    transferring??=flushReports(state,call,'file',signal).catch(()=>{}).finally(()=>{transferring=undefined});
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
      // A waiting receiver still needs the Harness to verify its model on the next poll.
      const available=await runner.check(signal?AbortSignal.any([deadline,signal]):deadline).catch(()=>false) && settings.ready();
      if (signal?.aborted) break;
      // Even when all work slots are busy the single poll remains open for
      // a foreground question or probe. The server enforces the work cap.
      await once({pool,activeSteps,ledger,call,state,workspace:config.workspace,mediaRoot:config.mediaRoot,tracking:runner.tracking,onReady,ask:runner.ask,output,root,available,mode,signal,settings,approvalMode:config.approvalMode});
      backoff=1000;
    } catch {
      if (signal?.aborted) break;
      if (backoff===1000) console.warn('[room] contact interrupted, retrying');
      await delay(backoff+Math.floor(Math.random()*500),undefined,{signal}).catch(()=>{});
      backoff=Math.min(60000,backoff*2);
    }
  }
  clearInterval(timer);
  await Promise.all([flushing,transferring,reviewing]);
  await pool.drain();
  await settings.drain();
}

if (import.meta.main) {
  const [cmd,path]=process.argv.slice(2);
  if (cmd==='init' && path) console.log(await init(resolve(path)));
  else if (cmd==='listen' && path) {
    const config=basename(path)==='worker.local.json' ? await (await import('./worker/standalone.mjs')).readWorkerConfig(resolve(path))
      : JSON.parse(await readFile(path,'utf8'));
    requireThat(config.runner===undefined || (config.runner==='headless' && basename(path)==='worker.local.json'));
    const controller=new AbortController();
    for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>controller.abort());
    await listen(config,controller.signal);
  } else throw Error('usage: node src/mac.mjs init STATE_DIR | listen CONFIG_FILE');
}
