import {embeddedChat} from './chat.mjs';
import {track,witness} from './storage.mjs';
import {fileHost,fileRoute} from './file-host.mjs';
import { basename, dirname, resolve } from 'node:path';
import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import {updates,catalog} from './updates.mjs';
import { Queue, hash, requireThat } from './queue.mjs';
import { authenticate, publicKey } from './auth.mjs';
import { download, validate, bandwidth } from './files.mjs';
import { createCapacity } from './capacity.mjs';
import { poolCapable, protocol, capabilities, runUntil, settingsCapable, settingsVersion, approvalCapable,
  canReportApprovals, checkReceiverApprovals } from './protocol.mjs';
import { preferences, effectiveMinutes, mediaKeys, pick } from './preferences.mjs';
import { approvalClock } from './approval-clock.mjs';
import { deviceSettings } from './device-settings.mjs';
import { deliver } from './feishu.mjs';
import {accessPolicy} from './access.mjs';
import {acceptParent, dependencyView, matchedReceipt} from './dependencies.mjs';
import {dependencyLabel,deliveryLabel} from './console-view.mjs';
import { approvalHub, approvalVersion } from './approval-hub.mjs';
import { resultState } from './results.mjs';

function approvalPage(link) {
  if (!link) return '';
  const url=new URL('?page=approvals',link);
  requireThat(url.protocol==='https:' && !url.username && !url.password);
  return '\n'+url.href;
}

// Check a fixed, disposable probe, never a device-supplied path.
async function seesProbe(root,id) {
  let file;
  try {
    if(await realpath(root)!==resolve(root)) return false;
    file=await open(resolve(root,'.probe-'+id),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await file.stat();
    if(!stat.isFile() || stat.size!==id.length || stat.nlink!==1) return false;
    const bytes=Buffer.alloc(id.length);
    return (await file.read(bytes)).bytesRead===bytes.length && bytes.toString()===id;
  } catch {return false;}
  finally {await file?.close();}
}

export function host({ storage, ownerReview=false, automationSince=0, approvalStandby=false, releaseRoot, db, root, link, server, send, principal, ready: connected = () => true, waitMs, capacity, handoffs = 1 }) {
  // Bind the local queue to one authenticated app + owner, including across restarts.
  const identity = () => {
    const value = principal();
    requireThat(typeof value === 'string' && value.trim().length > 0);
    return hash(value);
  };
  const bound = identity();
  const ready = () => connected() && identity() === bound;
  const pace=storage?.receive?bandwidth():undefined;
  const q = new Queue(db);
  q.macPaired=()=>!!q.setting('mac');
  try {
    q.tx(() => {
      const previous = q.setting('principal');
      if (!previous) {
        requireThat(!q.setting('mac') && !q.one('SELECT 1 FROM jobs LIMIT 1'), 'old database needs owner verification');
        q.set('principal',bound);
      } else requireThat(previous === bound, 'different owner');
    });
    if(storage || q.setting('room-source')){
      requireThat(storage?.witness && !q.setting('room-frozen'),'storage configuration required or recovery pending');
      q.guard=witness(q,storage.witness);
      if(storage.receive || q.one('SELECT 1 FROM room_claims LIMIT 1'))requireThat(storage.media,'keep media reader through rollback');
      if(storage.media){
        requireThat(!root || resolve(root)!==resolve(storage.media),'media must be outside shared mount');
        q.files=fileHost(q,storage,ready,pace);
      }
    }
    q.recover();
  } catch (err) { q.close(); throw err; }
  const access=accessPolicy(q);
  const prefs=preferences(q,handoffs);
  const options=q.options=prefs.values;
  capacity??=createCapacity({policy:options});
  prefs.syncLocal();
  const settings = deviceSettings(q);
  const approvals = approvalHub(q,{ownerReview,automationSince,onWait:approvalStandby?()=>signal():null,ready,notify:({id,target,job,deadline,needed,signal})=>{
    const time=new Date(deadline).toLocaleTimeString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
    return send({id,msg_type:'text',needed,signal,content:{
      text:(target==='mac'?'Mac':'服务器')+' 任务 '+job.slice(0,8)+' 需要审批。请在北京时间 '+time+
        ' 前打开审批页核对操作。'+approvalPage(link)
    }});
  }});
  let lastPoll = 0, worker, wake, running = 0, closed = false;
  if(storage)track(q);
  const chat=storage?.chat ? embeddedChat(q,ready) : null;
  const deliveries=new Set();
  const roots=id=>q.files?.local(id)?storage.media:root;
  const cancellation=new Map();
  const online = () => !!lastPoll && Date.now()-lastPoll < options().offlineSeconds*1000;
  const versions=updates(q,catalog(releaseRoot),()=>online()?worker:null);
  // One spare session while a human is reviewing. Both sessions may
  // resume together, so the physical concurrency caps remain absolute.
  q.limit=target=>{
    const mac=target==='mac';
    if(mac && !poolCapable(worker))return 1;
    const base=mac?options().macWorkers:options().serverWorkers;
    return approvalStandby && base<(mac?4:2) && approvals.waiting(target) &&
      (mac || !capacity().pauseBackground) ? base+1 : base;
  };
  const signal = () => { wake?.(); if (!closed) setImmediate(pump); };
  const run = async job => {
    const identity = { id:job.id, step:job.step };
    q.transition('server',{...identity,op:'claim',lane:job.diagnostic?'diagnostic':'work'});
    const windowMs=options().approvalMinutes*60000,reserve=options().waitWindows*windowMs;
    const channel=job.diagnostic?null:approvals.start(job,windowMs,reserve);
    const expires=runUntil(job.expires);
    const clock=channel?approvalClock(expires,reserve):null;
    try {
      const response = job.diagnostic ? {op:'finish',text:'服务器收件正常'} :
        await server({...job,expires,clock,approvalDetails:1,ownerReview,approvalWindowMs:windowMs},channel.exchange);
      requireThat(['handoff','finish','failed','needs_input','needs_approval'].includes(response.op) && !response.filename);
      q.submit('server',{...identity, op:response.op, text:response.text});
    } catch {
      try { q.submit('server',{...identity,op:'uncertain'}); } catch {}
    } finally { clock?.close(); channel?.close(); }
  };
  async function pump() {
    if (closed) return;
    try {
      if (!ready()) return;
      // Probes are bounded and never start a model or consume the compute slot.
      const probe = q.offer('server','diagnostic');
      if (probe) await run(probe);
      if (closed || !ready()) return;
      while (running<q.limit('server') && !capacity().pauseBackground) {
        const job = q.offer('server','work');
        if (!job) break;
        running++;
        void run(job).catch(()=>console.warn('[room] server dispatch unavailable')).finally(()=>{
          running--; signal();
        });
      }
      for(const lane of storage?.splitDelivery?['text','file']:['any']){
        if(deliveries.has(lane))continue;
        const job = q.reserveDelivery(lane);
        if (job) {
          deliveries.add(lane);
          void (async()=>{
            let stage='preflight';
            const dispatch=message=>{
              requireThat(typeof send==='function');
              // Opaque senders may already have submitted the message on error.
              stage='message';
              return send({...message,onStage:next=>{stage=next}});
            };
            try {
              if (JSON.parse(job.result).artifact) q.run('INSERT OR IGNORE INTO file_windows VALUES (?,?)',job.id,options().downloadDays);
              const receipt = await deliver(job,{root:roots(job.id),local:q.files?.local(job.id),pace,link,send:dispatch,days:q.fileDays(job.id)});
              q.settle(job.id,receipt);
            } catch (err) {
              const issue=stage==='message'?(err?.providerRejected?'rejected':null):
                stage==='preflight' && err?.code==='ENOENT'?'missing':stage;
              q.settle(job.id,null,issue);
            }
            finally { deliveries.delete(lane); signal(); }
          })().catch(()=>{if(!closed)console.warn('[room] delivery settlement unavailable');});
        }
      }
    } catch { console.warn('[room] queue unavailable'); }
  }
  // Progress and intervention states are pulled by the panel and status commands.
  // Only a completed payload or a new live approval triggers a notification.
  const timer = setInterval(()=>{
    try { q.sweep(); approvals.sweep(); prefs.syncLocal(); void pump(); } catch { console.warn('[room] maintenance unavailable'); }
  },30000);
  timer.unref();
  signal();

  function create({id, target, goal, minutes, diagnostic, quick=false, after}) {
    requireThat(ready());
    const key=hash(id).slice(0,32);
    const first=!q.one('SELECT 1 FROM roots WHERE id=?',key);
    if(!first && minutes==null)minutes=q.one('SELECT minutes FROM submissions WHERE id=?',key)?.minutes;
    const job = q.create({id:key, target, goal,after,
      quick,minutes:diagnostic||quick?10:minutes??options()[target+'Minutes'], diagnostic, handoffs:quick?0:options().handoffs},
      {rejectUnresolved:true,quickAvailable:!quick || (online() && poolCapable(worker) && worker.executorReady)});
    if (job.state==='archived') return job;
    signal();
    return {...job,first};
  }
  // A v2 receiver does not poll during an approval. After it reconnects
  // allow an explicit diagnostic past an unresolved job, never another job.
  const legacyProbe = () => !q.one("SELECT 1 FROM jobs WHERE target='mac' AND state='running'") &&
    q.offer('mac','diagnostic') || null;
  async function device(raw) {
    requireThat(Buffer.byteLength(raw) <= 24000);
    const data = authenticate(q,raw);
    const paired = q.setting('mac');
    requireThat(ready());
    if (data?.op==='archived' && q.files) {
      requireThat(/^[0-9a-f]{32}$/.test(data.id)&&Number.isSafeInteger(data.step));
      const rows=q.db.prepare(`SELECT role,sha,size,ext,archived FROM room_assets JOIN room_claims USING(id,step)
        WHERE id=? AND step=? AND device=? AND published IS NOT NULL`).all(data.id,data.step,hash(paired));
      return {files:rows.filter(a=>a.archived===a.size).map(({role,sha,ext,size})=>({role,sha,ext,size}))};
    }
    if (data?.op==='desktopUpdate') return versions.exchange(data);
    if (data?.op==='claim') requireThat(!versions.locked());
    if (data?.op==='meeting_ack') {
      requireThat(Object.keys(data).length===2);
      return prefs.acknowledge(data.tag);
    }
    if (data?.op==='room_limit') {
      const now=Date.now(),at=data.at;
      requireThat(Object.keys(data).length===2 && Number.isSafeInteger(at) && Math.abs(now-at)<60000);
      const key='mac-room-limit-v1';
      const last=Number(q.setting(key)||0);
      const policy=prefs.state(worker);
      const limit=policy.meetingMac?options().hourlyLimit:60;
      const pause=policy.meetingMac?options().pauseMinutes:5;
      if (last&&at-last<pause*60000) return {notified:false,suppressed:true};
      q.set(key,String(at));
      const receipt=await send({id:hash('mac-room-limit:'+at).slice(0,32),msg_type:'text',content:{text:'⚠️ Mac 房间助手：过去一小时已尝试发言 '+limit+' 次，第 '+(limit+1)+' 次被拦截。已暂停自动发言和点名唤醒 '+pause+' 分钟。手动聊天和签名任务不受影响。'}});
      return {notified:!!receipt};
    }
    const v3 = data?.protocol === protocol;
    if (v3 && data.op==='approvalCapabilities') {
      requireThat(Object.keys(data).length===3 && online());
      worker.approvalCapabilities=checkReceiverApprovals(worker,data.capabilities);
      return {protocol,accepted:true};
    }
    if (v3 && data.op==='approval') {
      const response=approvals.device(data);
      lastPoll=Date.now();
      return response;
    }
    if (v3 && data.op === 'settings') {
      const response = settings.report(data,worker);
      lastPoll = Date.now();
      return response;
    }
    const terminal = ['finish','handoff','uncertain','needs_input','needs_approval','failed'];
    requireThat(data && (['poll','status','claim','progress','handoff','finish','uncertain'].includes(data.op)
      || (v3 && terminal.includes(data.op))));
    requireThat(Object.keys(data).every(k=>['op','id','step','text','artifact'].includes(k) ||
      (v3 && (k==='protocol' || data.op==='claim' && (k==='capabilities' || k==='fileV1' && q.files && storage.receive && data.fileV1===1)))));
    if (data.op === 'poll' || data.op === 'status') {
      if (data.op==='status' && data.text==='xl3:reconcile') {
        requireThat(/^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
        const j=q.get(data.id);
        return {protocol,closed:!!j && j.target==='mac' && j.step===data.step && ['cancelled','done'].includes(j.state)};
      }
      const caps = capabilities(data.text);
      requireThat(!data.artifact && (data.text===undefined || caps));
      const extension = settingsCapable(caps) ? {settingsVersion} : {};
      if (canReportApprovals(caps)) {
        if (online() && worker?.version===caps.version && worker.mode===caps.mode && worker.approvalCapabilities)
          caps.approvalCapabilities=worker.approvalCapabilities;
        if (data.op==='poll') {
          extension.approvalCapabilities=1;
          extension.reportedPolicy=caps.approvalCapabilities?.policy??null;
        }
      }
      if (caps && Number(caps.version.split('.')[1])>=4 && approvalCapable(caps)) extension.meeting=prefs.meeting();
      const negotiate = extension.settingsVersion && (!online() || !settingsCapable(worker) || worker.mode!==caps.mode);
      if (data.op==='poll') requireThat(!wake,'only one listener');
      else requireThat(typeof data.id==='string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
      lastPoll = Date.now();
      worker = caps;
      versions.observe(caps);
      if (data.op === 'status') {
        const j = q.get(data.id);
        const active = j?.target==='mac' && j.step===data.step && j.state==='running' && j.expires>Date.now();
        if (!caps) return {active};
        if (active) q.heartbeat(data.id,data.step);
        if (active && j.diagnostic && root) extension.probeVisible=await seesProbe(root,j.id);
        return {active,protocol,...extension,closed:j?.target==='mac' && j.step===data.step &&
          ['done','cancelled'].includes(j.state),probe:q.offer('mac','diagnostic')};
      }
      const next = () => versions.locked()?null:caps ? q.offer('mac','diagnostic') ||
        (caps.executorReady ? (poolCapable(caps)&&q.offer('mac','quick')) || q.offer('mac','work') : null) : q.offer('mac') || legacyProbe();
      const timeout=versions.locked()?Math.min(waitMs??2000,2000):(waitMs??options().longPollSeconds*1000);
      if (!next() && !cancellation.size && timeout > 0) {
        await new Promise(resolve => {
          // Register the first poll like any other, but advertise the new
          // capability promptly even when there is no work to dispatch.
          const t = setTimeout(()=>wake?.(),negotiate ? Math.min(timeout,250) : timeout);
          wake = () => { clearTimeout(t); wake = null; resolve(); };
        });
      }
      requireThat(!closed && paired === q.setting('mac') && ready());
      if (extension.meeting) extension.meeting=prefs.meeting();
      if(caps && storage){
        if(storage.receive && q.files)extension.fileV1=1;
        if(storage.progressMs!=null)extension.progressMs=storage.progressMs;
        if(cancellation.size){extension.cancelled=[...cancellation.values()];cancellation.clear();}
      }
      if (poolCapable(caps)) extension.workers=q.limit('mac');
      return caps ? {job:next(),protocol,...extension} : {job:next()};
    }
    requireThat(typeof data.id === 'string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
    if (data.artifact !== undefined) { requireThat(data.op === 'finish'); validate(data.artifact); }
    requireThat(paired === q.setting('mac'));
    // A cancelled step acknowledges disposal, never success. No state transition or delivery.
    if (v3 && terminal.includes(data.op) && q.one("SELECT 1 FROM jobs WHERE id=? AND step=? AND target='mac' AND state='cancelled'",data.id,data.step))
      return {protocol,state:'cancelled'};
    const lane = data.op!=='claim' ? 'any' : v3 ?
      (q.get(data.id)?.diagnostic ? 'diagnostic':poolCapable(worker)&&q.quick(data.id)?'quick':'work') :
      (legacyProbe()?.id===data.id ? 'diagnostic':'any');
    const report=Object.hasOwn(data,'capabilities')?checkReceiverApprovals(worker,data.capabilities):null;
    const state = v3 && terminal.includes(data.op) ? q.submit('mac',data) : q.transition('mac',{...data,lane});
    if (report) worker.approvalCapabilities=report;
    lastPoll = Date.now();
    if (data.op !== 'progress') signal();
    // Only advertise a layout identifier. Never send or accept a remote path.
    const layout=data.fileV1===1 ? {fileV1:1,hasInputs:!!storage.inputs} : v3 && data.op==='claim' && root && basename(resolve(root))==='room-media' &&
      basename(dirname(resolve(root)))==='agent' ? {mediaLayout:'agent-room-media'} : {};
    if (v3 && lane==='work' && approvalCapable(worker)) {
      // Never advertise extra execution time to a receiver with a fixed clock.
      const minutes=effectiveMinutes(worker,options().approvalMinutes);
      const windowMs=minutes*60000, reserve=minutes>=30?options().waitWindows*windowMs:0;
      const requested=access.state();
      const policy=q.policyFor(data.id,requested);
      const tiered=policy.mode!=='ask' && poolCapable(worker) && Number(worker.version.split('.')[1])>=8 &&
        (report?report.policy==='tiered':!canReportApprovals(worker));
      const channel=approvals.start(q.get(data.id),windowMs,reserve,tiered,
        {...policy,requested:requested.mode,native:worker.mode==='local',routine:tiered && !report?null:tiered});
      return {state,protocol,...layout,approvalVersion,approvalLease:channel.lease,
        ...(report?{stepPolicy:channel.policy()}:{}),
        ...(poolCapable(worker)?{approvalDetails:1}:{}),
        ...(ownerReview && poolCapable(worker)?{ownerReview:1}:{}),
        ...(tiered?{reviewPolicy:1}:{}),
        ...(minutes>5?{approvalWindowMs:windowMs}:{}),
        ...(reserve?{approvalBudgetMs:reserve,media:pick(mediaKeys,options())}:{})};
    }
    if (terminal.includes(data.op)) approvals.sweep();
    return v3 ? {state,protocol,...layout} : {state};
  }
  function owner(data) {
    const {op,id,value,step} = data;
    requireThat(ready());
    if (op==='configureRoom') {
      const message=prefs.commit(data);
      signal();
      return message;
    }
    if (op==='configureAccess') {
      const next=access.configure(data);
      approvals.changeMode();
      return next.mode==='full'?'Full Access 已开启，仅用于此后创建的 Mac 任务。':'已保存 Mac 协作权限。';
    }
    if (op==='decide') return approvals.decide(data);
    if (op==='configureMac') {
      const message = settings.configure(data,worker);
      wake?.();
      return message;
    }
    if (op === 'pair' || op === 'unpair') {
      requireThat(!versions.locked());
      q.tx(()=>{
        requireThat(!q.one("SELECT 1 FROM jobs WHERE state NOT IN ('cancelled','done')"),
          '请先完成或关闭未结束的任务，再变更 Mac 配对。');
        const next=op==='pair' ? (publicKey(value),value) : '';
        if(q.setting('mac')!==next){
          q.run("INSERT OR IGNORE INTO retired_probes SELECT id FROM jobs WHERE diagnostic=1 AND target='mac'");
        }
        q.set('mac',next);
        versions.clear(); settings.clear(); prefs.clear(); access.reset();
      });
      lastPoll=0; worker=undefined; signal();
      return op==='pair' ? 'Mac 公钥已绑定。' : '已解除配对。';
    }
    if(op==='accept'){
      acceptParent(q,data);
      signal();
      return '前项已验收，后续任务将按可用资源调度。';
    }
    // A separate operation ensures an older server cannot silently omit
    // the dependency and dispatch the child as ordinary independent work.
    if (op==='new' || op==='newAfter' || op==='probe') {
      requireThat(op==='newAfter'?typeof data.after==='string':data.after===undefined);
      const diagnostic = op === 'probe';
      const job = create({id,target:data.target,goal:diagnostic?'连接检查':value,minutes:data.minutes,diagnostic,quick:data.quick,after:data.after});
      if(job.state==='archived'){
        const record=q.one('SELECT accepted FROM submissions WHERE id=?',job.id);
        requireThat(record?.accepted===1,'request refused or unknown');
        return '原提交已受理，任务已归档。';
      }
      return diagnostic ? '已提交连接检查，不会调用模型或发送消息。' : '已保存，进度见双机协作。';
    }
    q.control(value,step,op);
    if(storage && op==='cancel' && q.get(value)?.target==='mac'){
      if(cancellation.size>=32)cancellation.delete(cancellation.keys().next().value);
      cancellation.set(value,{id:value,step});
    }
    approvals.sweep();
    signal();
    return op === 'cancel' ? '已关闭后续交接和投递。已开始的外部操作请另行核对。' : '已续期 '+options().extendMinutes+' 分钟。';
  }
  function approvalState(jobs) {
    requireThat(ready());
    const key=q.setting('mac'), contact=online();
    return {access:access.state(),reviewPolicy:1,now:Date.now(),paired:key?hash(key).slice(0,12):'',online:contact,lastContact:lastPoll,
      approvalMinutes:{server:options().approvalMinutes,mac:contact?effectiveMinutes(worker,options().approvalMinutes):null},
      worker:contact?worker||{protocol:2}:null,approvals:approvals.state(jobs),...approvals.history()};
  }
  return {
    owner,device,create,options,chat:chat?.handle,
    file:(raw,stream)=>q.files.exchange(raw,stream),
    handleFile:q.files ? (req,res)=>fileRoute({file:q.files.exchange},req,res) : undefined,
    requestUpdate(data){ requireThat(ready()); return versions.request(data); },
    requestMinutes(id,target){
      requireThat(ready());
      return q.one('SELECT minutes FROM submissions WHERE id=?',hash(id).slice(0,32))?.minutes??options()[target+'Minutes'];
    },
    preferences(){
      requireThat(ready());
      return {...prefs.state(online()?worker:null),versions:versions.info(),online:online(),paired:!!q.setting('mac'),
        worker:online()?worker:null};
    },
    inspect(prefix){
      requireThat(ready() && typeof prefix==='string' && /^[a-f0-9]{8,32}$/.test(prefix));
      const matches=q.db.prepare("SELECT * FROM jobs WHERE diagnostic=0 AND id LIKE ? LIMIT 2").all(prefix+'%');
      if (matches.length!==1) return '未找到唯一任务，请从控制台核对编号。';
      const j=matches[0], head=j.id.slice(0,8)+' · '+(j.target==='mac'?'Mac':'服务器');
      const issue=q.pairingIssue(j);
      if (issue) return head+' · '+issue+'。';
      if (j.state==='queued') {
        const parent=q.one('SELECT parent FROM job_dependencies WHERE job=?',j.id)?.parent;
        const waiting=dependencyLabel(dependencyView(q,parent,false,j));
        if (waiting) return head+' · '+waiting+' '+j.dependency.id.slice(0,8)+'，尚未领取。';
      }
      if (!j.result) return head+' · '+({running:j.progress||'执行中',queued:'等待领取',cancelled:'已关闭',
        paused:j.progress||'已暂停',expired:'已到期',unknown:'执行结果待核对'}[j.state]||'暂无结果')+'，尚无可校验的结果。';
      const {text}=JSON.parse(j.result);
      const deliveryIssue=q.one('SELECT reason FROM delivery_failures WHERE id=?',j.id)?.reason;
      const result=resultState({...j,quick:q.quick(j.id),deliveryIssue});
      const delivery=deliveryLabel({...result,state:j.state,deliveryIssue});
      if (result.execution==='needs_review')
        return head+' · 结果待核对，'+delivery+
          '。请核对原设备记录，未自动重跑。\n'+text.slice(0,400);
      const step=matchedReceipt(q,j);
      if (!step)
        return head+' · 缺少匹配的执行回执，无法校验。'+delivery+'。';
      const accepted=q.one('SELECT 1 FROM job_acceptance WHERE job=? AND step=? AND digest=?',j.id,step.step,step.digest);
      const detail=accepted?'前项已验收。':result.delivery==='unsent'?'系统不会自动重发。':'仅核对回执，内容正确性仍需核对。';
      return head+' · 结果与执行回执一致，'+delivery+'。'+detail+'\n'+text.slice(0,400)+(text.length>400?'…':'');
    },
    approvalState:()=>approvalState(),
    approvalHistoryFor(query){
      requireThat(ready());
      return approvals.historyFor(query);
    },
    download:(id,res,method)=>{
      requireThat(ready());
      return download(roots(id),q.get(id),res,method,q.fileDays(id),pace,q.files?.local(id));
    },
    state(pin=null) {
      requireThat(ready());
      requireThat(pin===null||typeof pin==='string'&&/^[a-f0-9]{32}$/.test(pin));
      const key = q.setting('mac');
      const contact = online(), resources = capacity();
      const dispatch = {
        mac:q.dispatch('mac',!key?'unpaired':!contact?'offline':!worker?'legacy':
          worker.executorReady?'ready':'waiting'),
        server:q.dispatch('server',resources.pauseBackground?'pressure':'ready')
      };
      const jobs=q.recent(pin).map(({result,...j})=>{
        const output = result && JSON.parse(result);
        const assets=output?.artifact && q.files && q.one(
          'SELECT min(archived=size) complete FROM room_assets WHERE id=? AND published IS NOT NULL',j.id);
        const storageState=assets && assets.complete!=null ? (assets.complete?'archived':'received') : null;
        return {...j,...(storageState?{storageState}:{}),goal:j.goal.slice(0,96),text:output?.text?.slice(0,400),
          file:!!output?.artifact && j.state==='done' && Date.now()-j.updated < q.fileDays(j.id)*86400000};
      });
      return {...approvalState(jobs),preferences:prefs.state(contact?worker:null),macSettings:settings.state(worker),capacity:resources,dispatch,jobs,dependenciesVersion:1};
    },
    close() {
      closed=true; chat?.close(); clearInterval(timer); wake?.(); approvals.close(); q.close();
    }
  };
}
