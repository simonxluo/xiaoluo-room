import {env} from '../env.mjs';
import {approvalText} from '../domain/privacy.mjs';
import {resultState} from '../domain/results.mjs';
import {matchedReceipt} from '../domain/dependencies.mjs';
import {deliveryLabel} from '../console-view.mjs';
import {requireThat} from '../utils.mjs';

const devices={mac:'Mac',server:'服务器'};
const approvalLabels={
  pending:'等待本人审批',submitted:'审批已提交，等待设备确认',expired:'审批已超时',
  'allowed-once':'已允许一次',rejected:'审批未通过',cancelled:'审批已取消',
  unavailable:'审批通道不可用',unconfirmed:'审批回执待核对'
};

export function excerpt(value,limit=env.facts.summaryChars) {
  // Check the whole value before shortening it. Keep user and tool text on a
  // single line so it cannot introduce another apparent task or status.
  if(!approvalText(value))return '内容已隐藏';
  const text=value.trim().replace(/\s+/gu,' ');
  const chars=Array.from(text);
  return chars.length<=limit?text:chars.slice(0,limit-1).join('')+'…';
}

// A numbered lookup may keep the verified report's own line breaks. Redact
// before clipping and mark the omission so a partial report never looks whole.
export function quote(value,limit=env.facts.detailChars) {
  if(!approvalText(value))return '内容已隐藏';
  const text=value.replace(/\r\n?/gu,'\n').replace(/\t/gu,' ').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/gu,'')
    .split('\n').map(line=>line.trimEnd()).join('\n').replace(/\n{3,}/gu,'\n\n').trim();
  const chars=Array.from(text);
  return chars.length<=limit?text:chars.slice(0,limit).join('')+'…（已截断，完整内容见控制台）';
}

function approvalPhase(row,state,now) {
  if(!row)return 'none';
  if(row.ended!=null)return Object.hasOwn(approvalLabels,row.outcome)?row.outcome:'unconfirmed';
  if(state!=='running')return 'unconfirmed';
  if(row.due!=null && row.due<=now)return 'expired';
  return row.decided?'submitted':'pending';
}

function phase(j,approval) {
  if(j.state==='cancelled')return '已关闭';
  if(j.execution==='reported')return '设备已回报';
  if(j.execution==='needs_review')return '结果待核对';
  if(j.execution==='unknown')return j.lateEvidenceAt!=null?'已收到迟到回执，执行待核对':'执行待核对';
  if(j.state==='running' && ['pending','submitted','expired'].includes(approval))return approvalLabels[approval];
  if(j.state==='queued' && j.waiting)return '等待前项验收';
  return ({
    queued:'排队中',running:'已领取',paused:'已暂停',expired:'已过期',
    needs_input:'需要补充信息',needs_approval:'已暂停，需核对权限',failed:'执行失败',unpaired:'未配对，交接暂停'
  })[j.execution] || '状态待核对';
}

function stepFact(q,binding,{id,originTarget},now,detail=false) {
  const j=q.jobs.fact(binding,id);
  // A read must not sweep the queue, move an approval deadline, or create
  // a delivery. Reflect the same expiry boundary as the scheduler.
  if(j.expires<=now && ['queued','running','ready'].includes(j.state))
    j.state=j.state==='running'?'unknown':'expired';
  const approval=approvalPhase(q.jobs.approval(j),j.state,now);
  const state=resultState(j);
  if(j.result==null && ['ready','sending','done'].includes(j.state)){
    state.execution='needs_review';
    state.delivery=j.receipt?'sent':j.deliveryIssue?'unsent':'unknown';
  }
  const receipt=state.execution==='reported' && matchedReceipt(q,j);
  const accepted=!!receipt && q.dependencies.acceptedReceipt(id,receipt.step,receipt.digest);
  return {
    id,shortId:q.requests.shortId(binding,id),originTarget,target:j.target,
    relayStage:j.relayStage,step:j.step,reportStep:receipt?.step??null,state:j.state,created:j.created,updated:j.updated,
    goal:excerpt(j.goal,96),phase:phase({...j,...state},approval),approval,
    execution:state.execution,delivery:state.delivery,deliveryIssue:j.deliveryIssue,
    verifiedReceipt:!!receipt,accepted,lateEvidenceAt:j.lateEvidenceAt,
    progress:j.state==='running' && j.progress?excerpt(j.progress):null,
    summary:receipt?(detail?quote(receipt.text):excerpt(receipt.text)):null
  };
}

// The bridge provides the previously authenticated binding. Choose candidates
// inside this scope, before limiting or resolving a prefix. A pair consumes one
// list slot, even when its two reports arrive far apart.
export function taskFacts(q,binding,{prefix,target,today=false,limit=env.facts.taskLimit}={}) {
  requireThat(Number.isInteger(limit) && limit>=1 && limit<=8);
  requireThat(target==null || target==='mac' || target==='server');
  if(prefix!=null){
    requireThat(typeof prefix==='string' && /^[a-f0-9]{8,32}$/i.test(prefix));
    prefix=prefix.toLowerCase();
  }
  const rows=q.requests.candidates(binding,{prefix,target,limit:prefix?2:limit*2+1});
  if(prefix && rows.length>1)return {status:'ambiguous',tasks:[],more:false};
  const tasks=[],seen=new Set(),now=q.now();
  const day=today?new Intl.DateTimeFormat('en-CA',{timeZone:env.facts.timeZone}):null;
  for(const row of rows){
    // Candidates arrive in descending original submission order.
    if(day && day.format(row.at)!==day.format(now))break;
    if(seen.has(row.id))continue;
    if(tasks.length===limit)return {status:'many',tasks,more:true};
    const members=[row];
    if(row.peer && row.peer!==row.id){
      const peer=q.requests.candidates(binding,{prefix:row.peer,limit:1})[0];
      if(peer?.peer===row.id)members.push(peer);
    }
    // A comparison is always created with the Mac task as its primary ID.
    if(members.length===2 && members[1].originTarget==='mac')members.reverse();
    for(const item of members)seen.add(item.id);
    // Only an explicit task number returns the longer multi-line report.
    // Lists and agent facts keep the short single-line summary.
    tasks.push({id:members[0].id,comparison:!!row.peer,steps:members.map(item=>stepFact(q,binding,item,now,prefix!=null))});
  }
  return {status:tasks.length>1?'many':tasks.length?'one':'none',tasks,more:false};
}

function describeStep(j,comparison,compact){
  const target=devices[j.target];
  const route=j.originTarget===j.target?target:(devices[j.originTarget]||'初始设备未知')+' → '+target;
  const renewed=j.reportStep!=null && j.reportStep!==j.step;
  const parts=[(comparison?j.shortId+' · ':'')+route+' · 第 '+((j.reportStep??j.step)+1)+' 步',j.phase];
  if(j.relayStage)parts.push('接力 '+j.relayStage+'/2');
  const approval=approvalLabels[j.approval];
  if(approval && approval!==j.phase)parts.push(approval);
  if(!compact && j.progress && j.approval==='none')parts.push(j.progress);
  if(j.state==='cancelled')parts.push(j.execution==='reported'?'设备已回报':'执行结果未确认');
  if(j.state==='cancelled' && j.lateEvidenceAt!=null)parts.push('有迟到回执');
  if(j.execution==='reported' && !j.verifiedReceipt)parts.push('执行回执待核对');
  if(renewed)parts.push('第 '+(j.step+1)+' 步仅续期投递');
  const delivery=deliveryLabel({delivery:j.delivery,deliveryIssue:j.deliveryIssue,accepted:j.accepted});
  if(delivery)parts.push(delivery);
  if(!compact && j.summary && !j.summary.includes('\n'))parts.push('摘要「'+j.summary+'」');
  return parts.join(' · ');
}

export function taskFactsText({status,tasks,more},{brief=false}={}) {
  if(status==='none')return '本会话没有匹配的协作任务。';
  if(status==='ambiguous')return '这个短编号对应多个任务，请补充更多位编号。';
  const compact=brief||status==='many';
  const lines=[];
  if(status==='many')lines.push('本会话有多项任务，请发“任务 编号”查看详情。');
  for(const {comparison,steps} of tasks){
    const {shortId,goal}=steps[0];
    lines.push(shortId+' · '+(comparison?'双端对比 · ':'')+(compact?excerpt(goal,48):goal));
    for(const step of steps){
      lines.push(describeStep(step,comparison,compact));
      if(!compact && step.summary?.includes('\n'))lines.push('摘要「\n'+step.summary.split('\n').map(line=>'│ '+line).join('\n')+'\n」');
    }
    if(comparison && steps.length===1)lines.push('另一端暂无可核对的记录。');
  }
  if(more)lines.push('还有更早的任务，可按编号查询。');
  return lines.join('\n');
}
