import {hash, requireThat} from '../utils.mjs';
import {resultState} from './results.mjs';

// Walk only outstanding dependencies. An accepted ancestor may legitimately
// have been closed or pruned after acceptance.
function impossible(q,parent){
  const visited=new Set();
  while(parent){
    if(visited.has(parent))return true;
    visited.add(parent);
    if(q.dependencies.accepted(parent))return false;
    const j=q.get(parent);
    if(!j||j.state==='cancelled')return true;
    if(j.result)return !receipt(q,j);
    if(j.state==='unknown'||(['expired','paused'].includes(j.state)&&!q.canExtend(j)))return true;
    parent=q.dependencies.parent(parent);
  }
  return false;
}
export function blockedByParent(q,id){
  return impossible(q,q.dependencies.parent(id));
}

export function checkDependency(q,job,parent){
  const j=q.get(parent);
  requireThat(j && parent!==job && !j.diagnostic && !q.quick(parent) && j.state!=='cancelled' &&
    !q.dependencies.hasOutcome(parent,j.step),
    'invalid prerequisite');
  // Legacy deliveries and mixed outputs may lack a usable execution receipt.
  if(j.result)requireThat(receipt(q,j),'no verifiable result');
  requireThat(!q.dependencies.accepted(parent)&&!impossible(q,parent),'invalid prerequisite');
}

function receipt(q,j){
  if(!j?.result || j.state==='cancelled' || resultState(j).execution!=='reported')return;
  return matchedReceipt(q,j);
}

export function matchedReceipt(q,j){
  if(!j?.result)return;
  const {text,artifact}=JSON.parse(j.result);
  const digest=hash(JSON.stringify([j.target,'finish',text,artifact]));
  // Renewing *delivery* can advance jobs.step without re-executing the tool.
  const report=q.dependencies.receipt(j.id,j.step,digest);
  if(report)return {step:report.step,digest,text};
}

export function acceptParent(q,data){
  const {value,step}=data;
  requireThat(data.op==='accept' && data.check===true && typeof data.id==='string' &&
    /^[-a-z0-9]{20,64}$/i.test(data.id) && Number.isSafeInteger(step) &&
    typeof value?.job==='string' && /^[a-f0-9]{32}$/.test(value.job) &&
    typeof value.digest==='string' && /^[a-f0-9]{64}$/.test(value.digest));
  q.tx(()=>{
    const j=q.get(value.job), report=receipt(q,j);
    requireThat(report && report.step===step && report.digest===value.digest &&
      q.dependencies.hasWaitingChild(j.id),
      'stale prerequisite');
    q.dependencies.accept(j.id,step,report.digest);
  });
}

// Fetch parents outside the display window too. Only waiting children need
// the full text for an informed decision. Never expose it on a worker offer.
export function dependencyView(q,parent,verified,job){
  if(job.result && !job.quick && !job.diagnostic && !verified && !receipt(q,job))job.verifiable=false;
  if(verified)Object.assign(job,{accepted:true,verification:'accepted'});
  if(parent){
    const j=q.get(parent);
    const accepted=q.dependencies.accepted(parent);
    const blocked=!accepted && ['queued','expired'].includes(job.state) && impossible(q,parent);
    if(blocked)job.canExtend=false;
    const report=!accepted && ['queued','expired'].includes(job.state) && !job.result && receipt(q,j);
    job.dependency={id:parent,step:j?.step,state:j?.state??'archived',goal:j?.goal??'',
      accepted,blocked,canAccept:!!report,...(report||{})};
  }
  return job;
}
