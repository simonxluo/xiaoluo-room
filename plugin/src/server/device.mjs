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

export function deviceService({q,ready,chat,readFacts,options,prefs,settings,access,approvals,versions,signal,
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
  async function device(raw,requestSignal) {
    requireThat(Buffer.byteLength(raw) <= 24000);
    const data = authenticate(q,raw);
    const paired = q.setting('mac');
    requireThat(ready());
    if(data?.op==='chatPoll' || data?.op==='chatSend')return chat.mac(data,requestSignal);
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
    const handshake=data?.op==='poll' || data?.op==='status';
    requireThat(data?.protocol===protocol || (handshake && data.protocol===undefined));
    if (data.op==='approvalCapabilities') {
      requireThat(Object.keys(data).length===3 && online());
      worker.approvalCapabilities=checkReceiverApprovals(worker,data.capabilities);
      lastContact=q.now();
      return {protocol,accepted:true};
    }
    if (data.op==='approval') {
      const response=approvals.device(data);
      lastContact=q.now();
      return response;
    }
    if (data.op === 'settings') {
      const response = settings.report(data,worker);
      lastContact=q.now();
      return response;
    }
    const terminal=isTerminal(data.op);
    requireThat(data && (['poll','status','claim','progress'].includes(data.op) || terminal));
    requireThat(Object.keys(data).every(k=>['op','id','step','text','artifact'].includes(k) ||
      (k==='protocol' || data.op==='claim' && (k==='capabilities' || k==='fileV1' && q.files && storage.receive && data.fileV1===1))));
    if (handshake) {
      if (data.op==='status' && data.text===reconcileMessage) {
        requireThat(/^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
        const j=q.get(data.id);
        return {protocol,closed:!!j && j.target==='mac' && j.step===data.step && ['cancelled','done'].includes(j.state)};
      }
      const caps = capabilities(data.text);
      const negotiated=receiverFeatures(caps);
      requireThat(!data.artifact && negotiated.known,'unsupported receiver');
      const extension={settingsVersion};
      if(negotiated.meeting)extension.meeting=prefs.meeting();
      if (data.op === 'status') {
        requireThat(typeof data.id==='string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
        lastContact=q.now();
        const j = q.get(data.id);
        const active = j?.target==='mac' && j.step===data.step && j.state==='running' && j.expires>lastContact;
        // A running step echoes the advertisement captured at claim. After a
        // Host restart retain enough information for settings and diagnostics
        // until the first poll, without claiming that the executor is ready.
        if (active && !lastPollAt && !worker) worker={...caps,executorReady:false};
        if (active) q.heartbeat(data.id,data.step);
        if (active && j.diagnostic && root) extension.probeVisible=await seesProbe(root,j.id);
        return {active,protocol,...extension,closed:j?.target==='mac' && j.step===data.step &&
          ['done','cancelled'].includes(j.state),probe:q.offer('mac','diagnostic')};
      }
      requestSignal?.throwIfAborted();
      requireThat(!wake,'only one listener');
      const freshPoll=fresh(lastPollAt);
      const negotiate=!freshPoll || worker?.mode!==caps.mode || worker.version!==caps.version;
      if (negotiated.reports) {
        if (!negotiate && worker.approvalCapabilities)
          caps.approvalCapabilities=worker.approvalCapabilities;
        extension.approvalCapabilities=1;
        extension.reportedPolicy=caps.approvalCapabilities?.policy??null;
      }
      lastContact=lastPollAt=q.now();
      worker=caps;
      versions.observe(caps);
      const next = () => versions.locked()?null: q.offer('mac','diagnostic') ||
        (caps.executorReady ? (negotiated.pool&&q.offer('mac','quick')) || q.offer('mac','work') : null);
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
          const t = setTimeout(finish,negotiate ? Math.min(timeout,env.timing.firstPollMs) : timeout);
          function finish() {
            if (wake!==finish) return;
            clearTimeout(t);
            requestSignal?.removeEventListener('abort',finish);
            wake=null;
            resolve();
          }
          wake=finish;
          requestSignal?.addEventListener('abort',finish,{once:true});
        });
        // A disconnect can follow a normal wake before this poll resumes.
        requestSignal?.throwIfAborted();
      }
      requireThat(!closed && paired === q.setting('mac') && ready());
      if (extension.meeting) extension.meeting=prefs.meeting();
      if(storage){
        if(storage.receive && q.files)extension.fileV1=1;
        if(storage.progressMs!=null)extension.progressMs=storage.progressMs;
      }
      if(cancellation.size){extension.cancelled=[...cancellation.values()];cancellation.clear();}
      if (negotiated.pool) extension.workers=q.limit('mac');
      return {job:next(),protocol,...extension};
    }
    requireThat(typeof data.id === 'string' && /^[0-9a-f]{32}$/.test(data.id) && Number.isSafeInteger(data.step));
    if (data.artifact !== undefined) { requireThat(data.op === 'finish'); validate(data.artifact); }
    requireThat(paired === q.setting('mac'));
    // A cancelled step acknowledges disposal, never success. No state transition or delivery.
    if (terminal && q.jobs.cancelled(data.id,data.step,'mac'))
      return {protocol,state:'cancelled'};
    const lane=data.op!=='claim'?'any':q.get(data.id)?.diagnostic?'diagnostic':
      features().pool && q.quick(data.id)?'quick':'work';
    if(data.op==='claim')requireThat(features().known,'receiver must poll before claim');
    const report=Object.hasOwn(data,'capabilities')?checkReceiverApprovals(worker,data.capabilities):null;
    if(data.op==='claim' && q.jobs.relay(data.id))requireThat(features().relay && report,'relay requires a capable Host');
    const state = terminal ? q.submit('mac',data) : q.transition('mac',{...data,lane});
    if (report) worker.approvalCapabilities=report;
    lastContact=q.now();
    if (data.op !== 'progress') signal();
    // Only advertise a layout identifier. Never send or accept a remote path.
    const layout=data.fileV1===1 ? {fileV1:1,hasInputs:!!storage.inputs} : data.op==='claim' && root && basename(resolve(root))==='room-media' &&
      basename(dirname(resolve(root)))==='agent' ? {mediaLayout:'agent-room-media'} : {};
    if (lane==='work' && features().approvals) {
      const windowMs=options().approvalMinutes*60000,reserve=options().waitWindows*windowMs;
      const requested=access.state();
      const policy=q.policyFor(data.id,requested);
      // A status report is informative. Only this signed claim can opt in.
      const {tiered:available,pool}=receiverFeatures({...worker,approvalCapabilities:report});
      const tiered=policy.mode!=='ask' && available;
      const channel=approvals.start(q.get(data.id),windowMs,reserve,tiered,
        {...policy,requested:requested.mode,native:worker.mode==='local',routine:tiered});
      return {state,protocol,...layout,approvalVersion,approvalLease:channel.lease,
        ...(report?{stepPolicy:channel.policy()}:{}),
        ...(pool?{approvalDetails:1}:{}),
        ...(ownerReview && pool?{ownerReview:1}:{}),
        ...(tiered?{reviewPolicy:1}:{}),
        approvalWindowMs:windowMs,approvalBudgetMs:reserve,media:pick(mediaKeys,options())};
    }
    if (terminal) approvals.sweep();
    return {state,protocol,...layout};
  }
  return {
    device,online,features,presence,
    get worker(){return advertised();},
    get lastPoll(){return lastContact;},
    current:()=>online()?advertised():null,
    wake:()=>wake?.(),
    cancel(id,step) {
      if(cancellation.size>=32)cancellation.delete(cancellation.keys().next().value);
      cancellation.set(id,{id,step});
    },
    reset(){chat?.resetMac();lastContact=lastPollAt=0; worker=undefined; cancellation.clear();},
    close(){closed=true; wake?.();}
  };
}
