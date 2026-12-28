import {isModelResult} from '../domain/results.mjs';
import {schema} from '../room-config.mjs';
import {env} from '../env.mjs';
import {requireThat} from '../utils.mjs';
import {runUntil} from '../protocol.mjs';
import {approvalClock} from '../execution/approval-clock.mjs';

export function schedulerService({q,signal,ready,options,prefs,approvals,approvalStandby,
  receiver,delivery,server,capacity,ownerReview}) {
  let running=0,closed=false,scheduled;
  // One spare session while a human is reviewing. Both sessions may
  // resume together, so the physical concurrency caps remain absolute.
  q.limit=target=>{
    const mac=target==='mac';
    if(mac && !receiver.features().pool)return 1;
    const base=mac?options().macWorkers:options().serverWorkers;
    return approvalStandby && base<schema[mac?'macWorkers':'serverWorkers'].max && approvals.waiting(target) &&
      (mac || !capacity().pauseBackground) ? base+1 : base;
  };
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
      requireThat(isModelResult(response.op) && !response.filename);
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
      delivery.pump();
    } catch { console.warn('[room] queue unavailable'); }
  }
  // Progress and intervention states are pulled by the panel and status commands.
  // Only a completed payload or a new live approval triggers a notification.
  const timer = setInterval(()=>{
    try { q.sweep(); approvals.sweep(); prefs.syncLocal(); void pump(); } catch { console.warn('[room] maintenance unavailable'); }
  },env.timing.sweepMs);
  timer.unref();
  return {
    signal() {
      if (!closed && !scheduled) scheduled=setImmediate(()=>{scheduled=null; void pump();});
    },
    close() {
      closed=true;
      clearInterval(timer);
      clearImmediate(scheduled);
    }
  };
}
