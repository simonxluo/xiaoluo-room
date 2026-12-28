import {deliver} from '../feishu.mjs';
import {requireThat} from '../utils.mjs';

// One in-flight delivery per lane. Never retry an uncertain provider response.
export function deliveryService({q,matches=()=>true,signal,options,roots,pace,link,send,split}) {
  const deliveries=new Set();
  const lanes=split?['text','file']:['any'];
  async function dispatchJob(job) {
    let stage='preflight';
    const ids=job.deliveryIds??[job.id];
    let lost=false;
    const valid=chat=>{
      if(!ids.every(id=>matches(id,chat)))lost=true;
      return !lost;
    };
    const dispatch=message=>{
      requireThat(typeof send==='function' && valid());
      // Opaque senders may already have submitted the message on error.
      stage='message';
      return send({...message,valid,onStage:next=>{stage=next}});
    };
    try {
      if (JSON.parse(job.result).artifact) q.jobs.keepWindow(job.id,options().downloadDays);
      const receipt = await deliver(job,{root:roots(job.id),local:q.files?.local(job.id),pace,link,send:dispatch,days:q.fileDays(job.id)});
      q.settle(ids,receipt);
    } catch (err) {
      // Only the typed sender can prove that no message POST has begun.
      if(stage!=='message' && (lost || !valid())){
        q.deferDelivery(ids);
        return 'deferred';
      }
      const issue=stage==='message'?(err?.providerRejected?'rejected':null):
        stage==='preflight' && err?.code==='ENOENT'?'missing':stage;
      q.settle(ids,null,issue);
    }
  }
  function pump() {
    for(const lane of lanes) {
      if(deliveries.has(lane))continue;
      const job=q.reserveDelivery(lane,matches);
      if(!job)continue;
      deliveries.add(lane);
      void dispatchJob(job).catch(()=>console.warn('[room] delivery settlement unavailable'))
        .then(result=>{
          deliveries.delete(lane);
          // A mismatched recipient must not create a hot retry loop.
          if(result!=='deferred')signal();
        });
    }
  }
  return {pump};
}
