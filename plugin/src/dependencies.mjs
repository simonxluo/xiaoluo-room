import {hash, requireThat} from './queue.mjs';
import {resultState} from './results.mjs';

// Only an explicit owner acceptance releases the direct children. A parent
// must predate its children, and edges are immutable, so cycles cannot form.
export const dependencySchema=`
  CREATE TABLE IF NOT EXISTS job_dependencies (job TEXT PRIMARY KEY, parent TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS job_children ON job_dependencies(parent);
  CREATE TABLE IF NOT EXISTS job_acceptance (
    job TEXT PRIMARY KEY, step INTEGER NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS protect_dependencies BEFORE UPDATE OF state ON jobs
    WHEN NEW.state='running' AND EXISTS (
      SELECT 1 FROM job_dependencies d WHERE d.job=OLD.id
        AND NOT EXISTS (SELECT 1 FROM job_acceptance a WHERE a.job=d.parent)
    )
    BEGIN SELECT RAISE(ABORT, 'waiting for acceptance'); END;
`;

// Used by both offer and the transactional claim. Skip waiting children
// rather than reserving workers or making unrelated jobs wait behind them.
export const dependencyReady=`NOT EXISTS (
  SELECT 1 FROM job_dependencies d WHERE d.job=jobs.id
    AND NOT EXISTS (SELECT 1 FROM job_acceptance a WHERE a.job=d.parent)
)`;

// Walk only outstanding dependencies. An accepted ancestor may legitimately
// have been closed or pruned after acceptance.
function impossible(q,parent){
  const visited=new Set();
  while(parent){
    if(visited.has(parent))return true;
    visited.add(parent);
    if(q.one('SELECT 1 FROM job_acceptance WHERE job=?',parent))return false;
    const j=q.get(parent);
    if(!j||j.state==='cancelled')return true;
    if(j.result)return !receipt(q,j);
    if(j.state==='unknown'||(['expired','paused'].includes(j.state)&&!q.canExtend(j)))return true;
    parent=q.one('SELECT parent FROM job_dependencies WHERE job=?',parent)?.parent;
  }
  return false;
}
export function blockedByParent(q,id){
  return impossible(q,q.one('SELECT parent FROM job_dependencies WHERE job=?',id)?.parent);
}

export function checkDependency(q,job,parent){
  const j=q.get(parent);
  requireThat(j && parent!==job && !j.diagnostic && !q.quick(parent) && j.state!=='cancelled' &&
    !q.one('SELECT 1 FROM step_reports WHERE id=? AND step=? AND outcome IS NOT NULL',parent,j.step),
    'invalid prerequisite');
  // Legacy deliveries and mixed outputs may lack a usable execution receipt.
  if(j.result)requireThat(receipt(q,j),'no verifiable result');
  requireThat(!q.one('SELECT 1 FROM job_acceptance WHERE job=?',parent)&&!impossible(q,parent),'invalid prerequisite');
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
  const report=q.one(`SELECT step FROM step_reports WHERE id=? AND step<=? AND digest=?
    AND late_at IS NULL AND outcome IS NULL ORDER BY step DESC LIMIT 1`,j.id,j.step,digest);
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
      q.one(`SELECT 1 FROM job_dependencies d JOIN jobs c ON c.id=d.job
        WHERE d.parent=? AND c.state IN ('queued','expired') AND c.result IS NULL`,j.id),
      'stale prerequisite');
    q.run('INSERT INTO job_acceptance(job,step,digest,at) VALUES (?,?,?,?)',j.id,step,report.digest,q.now());
  });
}

// Fetch parents outside the display window too. Only waiting children need
// the full text for an informed decision. Never expose it on a worker offer.
export function dependencyView(q,parent,verified,job){
  if(job.result && !job.quick && !job.diagnostic && !verified && !receipt(q,job))job.verifiable=false;
  if(verified)Object.assign(job,{accepted:true,verification:'accepted'});
  if(parent){
    const j=q.get(parent);
    const accepted=!!q.one('SELECT 1 FROM job_acceptance WHERE job=?',parent);
    const blocked=!accepted && ['queued','expired'].includes(job.state) && impossible(q,parent);
    if(blocked)job.canExtend=false;
    const report=!accepted && ['queued','expired'].includes(job.state) && !job.result && receipt(q,j);
    job.dependency={id:parent,step:j?.step,state:j?.state??'archived',goal:j?.goal??'',
      accepted,blocked,canAccept:!!report,...(report||{})};
  }
  return job;
}
