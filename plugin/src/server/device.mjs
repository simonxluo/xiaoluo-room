import {meetingDefaults,mediaKeys,pick} from '../room-config.mjs';
import {isTerminal} from '../domain/results.mjs';
import {env} from '../env.mjs';
import {basename,dirname,resolve} from 'node:path';
import {open,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {hash,requireThat} from '../utils.mjs';
import {authenticate} from '../auth.mjs';
import {validate} from '../files.mjs';
import {protocol,capabilities,settingsVersion,receiverFeatures,checkReceiverApprovals} from '../protocol.mjs';
import {effectiveMinutes} from './preferences.mjs';
import {approvalVersion,reconcileMessage} from '../features.mjs';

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

export function deviceService({q,ready,readFacts,options,prefs,settings,access,approvals,versions,signal,
  storage,root,send,waitMs,ownerReview}) {
  let lastContact=0,lastPollAt=0,worker,wake,closed=false;
  const cancellation=new Map();
  const fresh=at=>{
    const age=q.now()-at;
    return !!at && age>=0 && age<options().offlineSeconds*1000;
  };
  const online=()=>fresh(lastContact);
  const presence=()=>({lastContact,lastPollAt,pollFresh:fresh(lastPollAt),pollOpen:!!wake});
  const advertised=()=>worker?.executorReady && !fresh(lastPollAt) ? {...worker,executorReady:false} : worker;
  const features=()=>receiverFeatures(worker);
  // A v2 receiver does not poll during an approval. After it reconnects
  // allow an explicit diagnostic past an unresolved job, never another job.
  const legacyProbe = () => !q.jobs.macRunning() &&
    q.offer('mac','diagnostic') || null;
  async function device(raw) {
    requireThat(Buffer.byteLength(raw) <= 24000);
    const data = authenticate(q,raw);
    const paired = q.setting('mac');
    requireThat(ready());
    if (data?.op==='roomFacts')return readFacts(data);
    if (data?.op==='archived' && q.files) {
      requireThat(/^[0-9a-f]{32}$/.test(data.id)&&Number.isSafeInteger(data.step));
      return {files:q.jobs.archived(data.id,data.step,hash(paired))};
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
      const {hourlyLimit:limit,pauseMinutes:pause}=prefs.state(worker).meetingMac?options():meetingDefaults;
      if (last&&at-last<pause*60000) return {notified:false,suppressed:true};
      q.set(key,String(at));
      const receipt=await send({id:hash('mac-room-limit:'+at).slice(0,32),msg_type:'text',content:{text:'⚠️ Mac 房间助手：过去一小时已尝试发言 '+limit+' 次，第 '+(limit+1)+' 次被拦截。已暂停自动发言和点名唤醒 '+pause+' 分钟。手动聊天和签名任务不受影响。'}});
      return {notified:!!receipt};
    }
    const v3 = data?.protocol === protocol;
    if (v3 && data.op==='approvalCapabilities') {
      requireThat(Object.keys(data).length===3 && online());
      worker.approvalCapabilities=checkReceiverApprovals(worker,data.capabilities);
      lastContact=q.now();
      return {protocol,accepted:true};
    }
    if (v3 && data.op==='approval') {
      const response=approvals.device(data);
      lastContact=q.now();
      return response;
    }
    if (v3 && data.op === 'settings') {
      const response = settings.report(data,worker);
      lastContact=q.now();
      return response;
    }
    const terminal=isTerminal(data?.op,v3);
    requireThat(data && (['poll','status','claim','progress'].includes(data.op) || terminal));
    requireThat(Object.keys(data).every(k=>['op','id','step','text','artifact'].includes(k) ||
      (v3 && (k==='protocol' || data.op==='claim' && (k==='capabilities' || k==='fileV1' && q.files && storage.receive && data.fileV1===1)))));
    if (data.op === 'poll' || data.op === 'status') {
      if (data.op==='status' && data.text===reconcileMessage) {
        requireThat(/^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
        const j=q.get(data.id);
        return {protocol,closed:!!j && j.target==='mac' && j.step===data.step && ['cancelled','done'].includes(j.state)};
      }
      const caps = capabilities(data.text);
      requireThat(!data.artifact && (data.text===undefined || caps));
      const negotiated=receiverFeatures(caps);
      const extension = negotiated.settings ? {settingsVersion} : {};
      if (negotiated.meeting) extension.meeting=prefs.meeting();
      if (data.op === 'status') {
        requireThat(typeof data.id==='string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
        lastContact=q.now();
        const j = q.get(data.id);
        const active = j?.target==='mac' && j.step===data.step && j.state==='running' && j.expires>lastContact;
        if (!caps) return {active};
        // A running step echoes the advertisement captured at claim. After a
        // Host restart retain enough information for settings and diagnostics
        // until the first poll, without claiming that the executor is ready.
        if (active && !lastPollAt && !worker) worker={...caps,executorReady:false};
        if (active) q.heartbeat(data.id,data.step);
        if (active && j.diagnostic && root) extension.probeVisible=await seesProbe(root,j.id);
        return {active,protocol,...extension,closed:j?.target==='mac' && j.step===data.step &&
          ['done','cancelled'].includes(j.state),probe:q.offer('mac','diagnostic')};
      }
      requireThat(!wake,'only one listener');
      const freshPoll=fresh(lastPollAt);
      const negotiate = extension.settingsVersion && (!freshPoll || !features().settings || worker.mode!==caps.mode);
      if (negotiated.reports) {
        if (freshPoll && worker?.version===caps.version && worker.mode===caps.mode && worker.approvalCapabilities)
          caps.approvalCapabilities=worker.approvalCapabilities;
        extension.approvalCapabilities=1;
        extension.reportedPolicy=caps.approvalCapabilities?.policy??null;
      }
      lastContact=lastPollAt=q.now();
      worker=caps;
      versions.observe(caps);
      const next = () => versions.locked()?null:caps ? q.offer('mac','diagnostic') ||
        (caps.executorReady ? (negotiated.pool&&q.offer('mac','quick')) || q.offer('mac','work') : null) : q.offer('mac') || legacyProbe();
      // If work is already queued, a waiting Host should check DSH again
      // promptly. Leave healthy and idle long polls at their configured length.
      const retry=versions.locked() || (negotiated.pool && !caps.executorReady &&
        (q.offer('mac','quick') || q.offer('mac','work')));
      const timeout=retry ? Math.min(waitMs??env.timing.updatePollMs,env.timing.updatePollMs)
        : waitMs??options().longPollSeconds*1000;
      if (!next() && !cancellation.size && timeout > 0) {
        await new Promise(resolve => {
          // Register the first poll like any other, but advertise the new
          // capability promptly even when there is no work to dispatch.
          const t = setTimeout(()=>wake?.(),negotiate ? Math.min(timeout,env.timing.firstPollMs) : timeout);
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
      if (negotiated.pool) extension.workers=q.limit('mac');
      return caps ? {job:next(),protocol,...extension} : {job:next()};
    }
    requireThat(typeof data.id === 'string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
    if (data.artifact !== undefined) { requireThat(data.op === 'finish'); validate(data.artifact); }
    requireThat(paired === q.setting('mac'));
    // A cancelled step acknowledges disposal, never success. No state transition or delivery.
    if (v3 && terminal && q.jobs.cancelled(data.id,data.step,'mac'))
      return {protocol,state:'cancelled'};
    const lane = data.op!=='claim' ? 'any' : v3 ?
      (q.get(data.id)?.diagnostic ? 'diagnostic':features().pool&&q.quick(data.id)?'quick':'work') :
      (legacyProbe()?.id===data.id ? 'diagnostic':'any');
    const report=Object.hasOwn(data,'capabilities')?checkReceiverApprovals(worker,data.capabilities):null;
    if(data.op==='claim' && q.jobs.relay(data.id))requireThat(v3 && features().relay && report,'relay requires a capable Host');
    const state = v3 && terminal ? q.submit('mac',data) : q.transition('mac',{...data,lane});
    if (report) worker.approvalCapabilities=report;
    lastContact=q.now();
    if (data.op !== 'progress') signal();
    // Only advertise a layout identifier. Never send or accept a remote path.
    const layout=data.fileV1===1 ? {fileV1:1,hasInputs:!!storage.inputs} : v3 && data.op==='claim' && root && basename(resolve(root))==='room-media' &&
      basename(dirname(resolve(root)))==='agent' ? {mediaLayout:'agent-room-media'} : {};
    if (v3 && lane==='work' && features().approvals) {
      // Never advertise extra execution time to a receiver with a fixed clock.
      const minutes=effectiveMinutes(worker,options().approvalMinutes);
      const windowMs=minutes*60000, reserve=minutes>=30?options().waitWindows*windowMs:0;
      const requested=access.state();
      const policy=q.policyFor(data.id,requested);
      // A status report is informative. Only this signed claim can opt in.
      const {tiered:available,pool}=receiverFeatures({...worker,approvalCapabilities:report});
      const tiered=policy.mode!=='ask' && available;
      const channel=approvals.start(q.get(data.id),windowMs,reserve,tiered,
        {...policy,requested:requested.mode,native:worker.mode==='local',routine:tiered && !report?null:tiered});
      return {state,protocol,...layout,approvalVersion,approvalLease:channel.lease,
        ...(report?{stepPolicy:channel.policy()}:{}),
        ...(pool?{approvalDetails:1}:{}),
        ...(ownerReview && pool?{ownerReview:1}:{}),
        ...(tiered?{reviewPolicy:1}:{}),
        ...(minutes>5?{approvalWindowMs:windowMs}:{}),
        ...(reserve?{approvalBudgetMs:reserve,media:pick(mediaKeys,options())}:{})};
    }
    if (terminal) approvals.sweep();
    return v3 ? {state,protocol,...layout} : {state};
  }
  return {
    device,online,features,presence,
    get worker(){return advertised();},
    get lastPoll(){return lastContact;}, // Legacy owner views use this for lastContact.
    current:()=>online()?advertised():null,
    wake:()=>wake?.(),
    cancel(id,step) {
      if(cancellation.size>=32)cancellation.delete(cancellation.keys().next().value);
      cancellation.set(id,{id,step});
    },
    reset(){lastContact=lastPollAt=0; worker=undefined; cancellation.clear();},
    close(){closed=true; wake?.();}
  };
}
