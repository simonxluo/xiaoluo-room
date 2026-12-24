import {deliver} from './feishu.mjs';
import {requireThat} from './utils.mjs';

// One in-flight delivery per lane. Never retry an uncertain provider response.
export function deliveryService({q,signal,options,roots,pace,link,send,split}) {
  const deliveries=new Set();
  const lanes=split?['text','file']:['any'];
  async function dispatchJob(job) {
    let stage='preflight';
    const dispatch=message=>{
      requireThat(typeof send==='function');
      // Opaque senders may already have submitted the message on error.
      stage='message';
      return send({...message,onStage:next=>{stage=next}});
    };
    try {
      if (JSON.parse(job.result).artifact) q.jobs.keepWindow(job.id,options().downloadDays);
      const receipt = await deliver(job,{root:roots(job.id),local:q.files?.local(job.id),pace,link,send:dispatch,days:q.fileDays(job.id)});
      q.settle(job.id,receipt);
    } catch (err) {
      const issue=stage==='message'?(err?.providerRejected?'rejected':null):
        stage==='preflight' && err?.code==='ENOENT'?'missing':stage;
      q.settle(job.id,null,issue);
    }
  }
  function pump() {
    for(const lane of lanes) {
      if(deliveries.has(lane))continue;
      const job=q.reserveDelivery(lane);
      if(!job)continue;
      deliveries.add(lane);
      void dispatchJob(job).catch(()=>console.warn('[room] delivery settlement unavailable'))
        .finally(()=>{deliveries.delete(lane); signal();});
    }
  }
  return {pump};
}
