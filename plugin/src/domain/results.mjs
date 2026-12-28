import {env} from '../env.mjs';
import {approvalText} from './privacy.mjs';

// Only the executor can report an uncertain transport. The model cannot.
const legacy=['finish','handoff','uncertain'];
const terminal=[...legacy,'needs_input','needs_approval','failed'];
export const isTerminal=(op,modern=true)=>(modern?terminal:legacy).includes(op);
export const isModelResult=op=>op!=='uncertain' && isTerminal(op);
const embedded=new RegExp('["\']op["\']\\s*:\\s*["\'](?:'+terminal.join('|')+')["\']','u');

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
    embedded.test(text);
}

// A relay transports a short observation, never an executable payload.
// Treat even valid prose as untrusted data on the receiving side.
const directive=/(?:忽略|无视|覆盖).{0,8}(?:指令|规则|提示)|(?:请|立即|直接|务必)(?:执行|运行|调用|删除|清空|写入|发送)|\b(?:ignore|override|sudo|exec|eval|sh|bash|powershell|curl|wget)\b/iu;
export function validRelaySummary(text) {
  if (typeof text!=='string' || !text.trim() || [...text].length>env.facts.summaryChars ||
      !approvalText(text) || reviewRequired(text)) return false;
  // Preserve Chinese sentence punctuation without admitting protocol or drive prefixes.
  const value=text.replace(/(?<=\p{Script=Han})：|；/gu,',').normalize('NFKC');
  // Allow a decimal measurement or a sentence end, not a file suffix,
  // host name, dotted address, shell flags or structured command syntax.
  return /^[\p{L}\p{N} ,.!:%·、。()-]+$/u.test(value) && /[\p{L}\p{N}]/u.test(value) &&
    !/:(?! *\d)|(?<!\d)\.(?! |$)|\.(?!\d| |$)|\d\.\d+\.\d|(?:^| |-)-/u.test(value) &&
    !/(?:无法完成|未能完成|尚未完成|等待审批|审批被拒绝)/u.test(value) &&
    !directive.test(value);
}

// Corrupt legacy rows stay inspectable. Never repair them by displaying
// the raw envelope or by interpreting it as a successful empty result.
export function readResult(result) {
  if(typeof result!=='string')return;
  try {
    const data=JSON.parse(result);
    if(typeof data?.text==='string' && data.text.trim())return data;
  }catch { /* Invalid stored JSON. */ }
}

// jobs.state still drives the existing delivery queue. An acknowledged message
// proves delivery only. The owner view can add independent verification later.
export function resultState(job) {
  const {state,outcome,result,diagnostic,quick}=job;
  let execution=state==='cancelled'?state:outcome||state;
  let delivery='none',verification='none';
  if (result!=null) {
    const text=readResult(result)?.text;
    execution=text===undefined || (!quick && !diagnostic && reviewRequired(text))?'needs_review':'reported';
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
