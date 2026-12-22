// The wire format predates review. A v3 host will safely pause needs_input
// even before it understands why the result needs checking.
const reviewPrefix='结果格式待核对，请先检查设备记录。';
export function reviewResult(text) {
  return {op:'needs_input',text:reviewPrefix+'\n'+text.slice(0,2600)};
}

// Older receivers sometimes wrapped a raw answer or an intervention in finish.
// Detect conflicting signals only. Never parse instructions embedded in prose.
export function reviewRequired(text) {
  return typeof text!=='string' || !text.trim() ||
    text.trimStart().startsWith(reviewPrefix) || text.trimStart().startsWith('未完成，请核对。') ||
    /["']op["']\s*:\s*["'](?:finish|handoff|needs_approval|needs_input|failed|uncertain)["']/u.test(text);
}

// jobs.state still drives the existing delivery queue. An acknowledged message
// proves delivery only. The owner view can add independent verification later.
export function resultState(job) {
  const {state,outcome,result,diagnostic,quick}=job;
  let execution=state==='cancelled'?state:outcome||state;
  let delivery='none',verification='none';
  if (result) {
    const {text}=JSON.parse(result);
    execution=!quick && !diagnostic && reviewRequired(text)?'needs_review':'reported';
    if (!diagnostic) {
      // Closing a task does not settle an earlier message attempt. With no
      // record of a definite failure, legacy closed results stay uncertain.
      // Legacy owner projections omit receipt entirely. A full database row
      // with an explicitly empty receipt does not prove delivery.
      if (state==='done') delivery=job.receipt===undefined || job.receipt?'sent':'unknown';
      else delivery=job.deliveryIssue?'unsent':state==='cancelled'?'unknown':state;
    }
    if (!diagnostic && !quick && execution==='reported') verification='pending';
  }
  return {execution,delivery,verification,deliveryUnknown:delivery==='unknown'};
}
